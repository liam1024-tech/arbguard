/**
 * Agent controller: watch -> signal -> risk guard -> execute -> record.
 *
 * - Every NEW block observed yields exactly one DecisionRecord (FIRE or SKIP) appended to data/decisions.jsonl,
 *   annotated with the risk verdict when the signal fired. Ticks never overlap (a concurrent tick() joins the one in
 *   flight, start() is idempotent) and a snapshot at a block that was already decided is dropped, so the trail has
 *   one row per block even when the loop is woken early (setTargets) or the RPC returns a stale block.
 * - The risk guard runs on every FIRE, independent of the signal, before anything reaches the executor.
 * - Dry-run trades a VIRTUAL portfolio (default: 1 HSK, what the user plans to fund) so the full loop,
 *   sizing, cooldowns and PnL can be exercised with an unfunded wallet. Live mode reads real balances.
 */
import type {
  AgentController,
  AgentEvent,
  AgentEventHandler,
  AgentStatus,
  AssetSymbol,
  DecisionRecord,
  LoopDirection,
  Position,
  RiskAppetite,
  RiskConfig,
  RiskConfigChange,
  SetResult,
  SpreadPoint,
  Targets,
  TargetsInput,
  TradeRecord,
} from "./types.js";
import { HARD_LIMITS } from "../risk/config.js";
import { DEFAULT_TARGETS, validateTargets } from "./targets.js";

export { DEFAULT_TARGETS, TARGET_INTERVAL_BOUNDS, validateTargets } from "./targets.js";
import { checkTrade, minOutFor, type RiskVerdict } from "../risk/guard.js";
import type { RiskConfigStore } from "../risk/store.js";
import { evaluateSignal, type SignalConfig } from "../signal/engine.js";
import { appendJsonl, readJsonlTail, type DecisionLog } from "../signal/log.js";
import type { Executor } from "../executor/executor.js";
import type { TradeLog } from "../executor/log.js";
import type { ChainPort, Mode } from "../executor/port.js";
import { FALLBACK_GAS } from "../executor/executor.js";
import { fromUnits } from "../lib/math.js";
import type { LoopSnapshot, LoopSnapshotOptions } from "../watcher/loops.js";
import { PnlTracker, utcDay, type PortfolioUnits } from "./pnl.js";

export const APPETITE_MARGIN_MULTIPLIER: Readonly<Record<RiskAppetite, number>> = { low: 2, medium: 1, high: 0.5 };
const HISTORY_MAX = 2000;

export interface AgentDeps {
  readonly port: ChainPort;
  readonly executor: Executor;
  readonly mode: Mode;
  readonly riskStore: RiskConfigStore;
  readonly snapshot: (opts: LoopSnapshotOptions) => Promise<LoopSnapshot>;
  readonly decisionLog?: DecisionLog;
  readonly tradeLog?: TradeLog;
  readonly spreadLogPath?: string;
  /** Dry-run portfolio (ignored live). */
  readonly virtualStart?: PortfolioUnits;
  readonly targets?: TargetsInput;
  readonly minSizeUsdt?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const fmt = (x: bigint) => fromUnits(x, 18);
const r6 = (x: number) => (Number.isFinite(x) ? x.toFixed(6) : "0");

export function directionsFor(assets: readonly AssetSymbol[]): LoopDirection[] {
  const d: LoopDirection[] = [];
  if (assets.includes("HSK") || assets.includes("WHSK")) d.push("WHSK_FIRST");
  if (assets.includes("USDT")) d.push("USDT_FIRST");
  return d;
}

export class Agent implements AgentController {
  private readonly d: AgentDeps;
  private readonly now: () => number;
  private readonly handlers = new Set<AgentEventHandler>();
  private readonly spreads: SpreadPoint[] = [];
  private readonly decisions: DecisionRecord[] = [];
  private readonly trades: TradeRecord[] = [];
  private targets: Targets;
  private running = false;
  private paused = false;
  private stopRequested = false;
  private wake: (() => void) | undefined;
  private loop: Promise<void> | null = null;
  private inflight: Promise<DecisionRecord | null> | null = null;
  /** Highest block that produced a decision (restored from the decision log on startup). */
  private lastDecidedBlock: bigint | null = null;
  private balances: PortfolioUnits = { hsk: 0n, whsk: 0n, usdt: 0n };
  private mid = 0;
  private lastBlock: string | null = null;
  private lastUpdate: string | null = null;
  private lastError: string | null = null;
  private lastTradeAtMs: number | null = null;
  private pendingInventory: { token: "WHSK" | "USDT"; amount: bigint } | null = null;
  private pnl: PnlTracker | null = null;
  private chainId = 0;
  private wallet: string;
  private readonly priorEntries: { ts: string; profitUsdt: number; profitHsk: number }[] = [];

  constructor(deps: AgentDeps) {
    this.d = deps;
    this.now = deps.now ?? Date.now;
    this.wallet = deps.port.account;
    const v = validateTargets(deps.targets ?? {}, DEFAULT_TARGETS);
    if (!v.ok) throw new Error(`invalid targets: ${v.errors.join("; ")}`);
    this.targets = v.value!;
    if (deps.mode === "dry-run") this.balances = deps.virtualStart ?? { hsk: 10n ** 18n, whsk: 0n, usdt: 0n };
    // Restore history; today's trades of the same mode count toward daily limits (and cooldown).
    if (deps.decisionLog) this.decisions.push(...deps.decisionLog.tail(200));
    for (const d of this.decisions) {
      try {
        const b = BigInt(d.block);
        if (this.lastDecidedBlock === null || b > this.lastDecidedBlock) this.lastDecidedBlock = b;
      } catch {
        /* malformed legacy row */
      }
    }
    if (deps.tradeLog) {
      const past = deps.tradeLog.tail(500);
      this.trades.push(...past.slice(-200));
      const today = utcDay(this.now());
      for (const t of past) {
        if (t.mode !== deps.mode || t.status === "failed" && Number(t.profitUsdt) === 0) continue;
        if (utcDay(t.ts) === today) {
          const px = this.pxFromTrade(t);
          this.priorEntries.push({ ts: t.ts, profitUsdt: Number(t.profitUsdt), profitHsk: px > 0 ? Number(t.profitUsdt) / px : 0 });
          this.lastTradeAtMs = Math.max(this.lastTradeAtMs ?? 0, Date.parse(t.ts));
        }
      }
      const last = [...past].reverse().find((t) => t.mode === deps.mode);
      if (deps.mode === "live" && last?.status === "partial") {
        this.lastError = `pending inventory from trade ${last.id}; resolve manually then call resolveInventory()`;
        this.pendingInventory = { token: last.direction === "WHSK_FIRST" ? "USDT" : "WHSK", amount: 0n };
      }
    }
    if (deps.spreadLogPath) this.spreads.push(...readJsonlTail<SpreadPoint>(deps.spreadLogPath, 500));
    // Every attempt (accepted or rejected) is pushed to subscribers so the dashboard's change history stays live.
    deps.riskStore.onAttempt((config, change) => this.emit({ type: "risk-config", ts: change.ts, config, change }));
  }

  private pxFromTrade(t: TradeRecord): number {
    // profit is in start token; profitUsdt in USDT -> implied price for WHSK_FIRST.
    const p = Number(t.profit);
    return t.direction === "WHSK_FIRST" && p !== 0 ? Number(t.profitUsdt) / p : this.mid || 0;
  }

  // ---------------- AgentController ----------------

  getStatus(): AgentStatus {
    const risk = this.d.riskStore.get();
    const nowMs = this.now();
    const snap = this.pnl && this.mid > 0 ? this.pnl.snapshot(this.balances, this.mid, nowMs) : null;
    const pos = (asset: AssetSymbol, amt: bigint, usdt: boolean): Position => ({
      asset,
      amount: fmt(amt),
      valueUsdt: r6(Number(fmt(amt)) * (usdt ? 1 : this.mid)),
    });
    return {
      running: this.running,
      paused: this.paused,
      killSwitch: risk.killSwitch,
      mode: this.d.mode,
      chainId: this.chainId,
      wallet: this.wallet,
      balances: { HSK: fmt(this.balances.hsk), WHSK: fmt(this.balances.whsk), USDT: fmt(this.balances.usdt) },
      positions: [pos("HSK", this.balances.hsk, false), pos("WHSK", this.balances.whsk, false), pos("USDT", this.balances.usdt, true)],
      pnl: {
        realized: { usdt: r6(snap?.realizedUsdt ?? 0), hsk: r6(snap?.realizedHsk ?? 0) },
        unrealized: { usdt: r6(snap?.unrealizedUsdt ?? 0), hsk: r6(snap?.unrealizedHsk ?? 0) },
        dailyLoss: r6(this.dailyLoss(nowMs)),
      },
      lastBlock: this.lastBlock,
      lastUpdate: this.lastUpdate,
      targets: { ...this.targets, assets: [...this.targets.assets] },
      tradesToday: this.tradesToday(nowMs),
      lastTradeAt: this.lastTradeAtMs !== null ? new Date(this.lastTradeAtMs).toISOString() : null,
      lastError: this.lastError,
    };
  }

  getSpreadHistory(n: number): SpreadPoint[] {
    return tail(this.spreads, n);
  }
  getDecisions(n: number): DecisionRecord[] {
    return tail(this.decisions, n);
  }
  getTrades(n: number): TradeRecord[] {
    return tail(this.trades, n);
  }
  getRiskConfig(): RiskConfig {
    return this.d.riskStore.get();
  }
  getRiskChanges(n: number): RiskConfigChange[] {
    if (!Number.isFinite(n) || n <= 0) return [];
    return this.d.riskStore.history(Math.floor(n));
  }
  setRiskConfig(partial: Partial<RiskConfig>, who = "dashboard"): SetResult {
    const r = this.d.riskStore.set(partial, who);
    if (r.ok) this.emitStatus();
    return r;
  }
  setTargets(t: TargetsInput, who = "dashboard"): SetResult {
    const v = validateTargets(t, this.targets);
    if (v.ok) {
      this.targets = v.value!;
      this.wake?.();
      this.emitStatus();
    } else this.emit({ type: "error", ts: new Date(this.now()).toISOString(), message: `setTargets by ${who} rejected: ${v.errors.join("; ")}` });
    return { ok: v.ok, errors: v.errors };
  }
  pause(): void {
    this.paused = true;
    this.emitStatus();
  }
  resume(): void {
    this.paused = false;
    this.emitStatus();
  }
  killSwitch(on: boolean, who = "dashboard"): SetResult {
    const r = this.d.riskStore.set({ killSwitch: on }, who);
    this.emitStatus();
    return r;
  }
  subscribe(handler: AgentEventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Operator acknowledges that held inventory from a failed leg was resolved. */
  resolveInventory(): void {
    this.pendingInventory = null;
    this.lastError = null;
    this.emitStatus();
  }

  // ---------------- loop ----------------

  async init(): Promise<void> {
    this.chainId = await this.d.port.chainId();
    if (this.d.mode === "live") this.balances = await this.d.port.balances();
  }

  /** Idempotent: a second start() while the loop runs returns the same promise instead of starting a second loop. */
  start(maxDurationMs?: number): Promise<void> {
    if (this.loop) return this.loop;
    this.loop = this.runLoop(maxDurationMs).finally(() => {
      this.loop = null;
    });
    return this.loop;
  }

  private async runLoop(maxDurationMs?: number): Promise<void> {
    this.running = true;
    this.stopRequested = false;
    try {
      await this.init();
    } catch (e) {
      this.running = false;
      throw e;
    }
    const until = maxDurationMs !== undefined ? this.now() + maxDurationMs : Infinity;
    this.emitStatus();
    try {
      while (!this.stopRequested && this.now() < until) {
        await this.tick();
        const ms = Math.min(this.targets.tradeIntervalSec * 1000, Math.max(0, until - this.now()));
        if (ms > 0 && !this.stopRequested) await this.sleep(ms);
      }
    } finally {
      this.running = false;
      this.emitStatus();
    }
  }

  stop(): void {
    this.stopRequested = true;
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    if (this.d.sleep) return this.d.sleep(ms);
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      this.wake = () => {
        clearTimeout(t);
        res();
      };
    });
  }

  private signalConfig(risk: RiskConfig, maxSize: number): SignalConfig {
    return {
      slippageAllowanceBps: 2 * risk.slippageCapBps,
      safetyMarginBps: Math.max(HARD_LIMITS.safetyMarginBps.min, risk.safetyMarginBps * APPETITE_MARGIN_MULTIPLIER[this.targets.riskAppetite]),
      minSizeUsdt: Math.min(this.d.minSizeUsdt ?? 1, maxSize),
      maxSizeUsdt: maxSize,
      allowedDirections: directionsFor(this.targets.assets),
    };
  }

  private dailyLoss(nowMs: number): number {
    if (this.pnl) return this.pnl.dailyLossUsdt(nowMs);
    const day = utcDay(nowMs);
    return Math.max(0, -this.priorEntries.filter((e) => utcDay(e.ts) === day).reduce((s, e) => s + e.profitUsdt, 0));
  }

  private tradesToday(nowMs: number): number {
    if (this.pnl) return this.pnl.tradesOn(nowMs);
    return this.priorEntries.filter((e) => utcDay(e.ts) === utcDay(nowMs)).length;
  }

  /**
   * One watch -> signal -> risk -> execute -> record iteration. Calls never overlap: while a tick is in flight,
   * further calls return its promise. Returns null on watcher error or when the block was already decided.
   */
  tick(): Promise<DecisionRecord | null> {
    if (this.inflight) return this.inflight;
    this.inflight = this.tickOnce().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async tickOnce(): Promise<DecisionRecord | null> {
    const risk = this.d.riskStore.get();
    const maxSize = Math.min(this.targets.sizeUsdt, risk.maxPositionUsdt);
    const scfg = this.signalConfig(risk, maxSize);
    let snap: LoopSnapshot;
    try {
      snap = await this.d.snapshot({ minSizeUsdt: scfg.minSizeUsdt, maxSizeUsdt: maxSize, directions: scfg.allowedDirections });
    } catch (e) {
      this.lastError = `watcher: ${(e as Error).message.split("\n")[0]}`;
      this.emit({ type: "error", ts: new Date(this.now()).toISOString(), message: this.lastError });
      return null;
    }
    this.mid = snap.usdtPerWhsk;
    this.lastUpdate = snap.timestamp;
    if (this.lastDecidedBlock !== null && snap.blockNumber <= this.lastDecidedBlock) {
      // Same (or older, e.g. lagging RPC node) block as the last decision: nothing new to decide on.
      return null;
    }
    this.lastDecidedBlock = snap.blockNumber;
    this.lastBlock = snap.blockNumber.toString();
    if (!this.pnl) {
      this.pnl = new PnlTracker(this.balances, snap.usdtPerWhsk);
      for (const e of this.priorEntries) this.pnl.record({ ...e, prior: true });
    }
    if (this.d.mode === "live") {
      try {
        this.balances = await this.d.port.balances();
      } catch (e) {
        this.lastError = `balances: ${(e as Error).message.split("\n")[0]}`;
      }
    }

    const { record, chosen } = evaluateSignal(snap, scfg);
    this.pushSpread(snap);
    let decision: DecisionRecord = record;

    if (record.verdict === "FIRE" && chosen) {
      const nowMs = this.now();
      let verdict: RiskVerdict | null = null;
      const violations: string[] = [];
      if (this.paused) violations.push("PAUSED: agent is paused");
      const e = chosen.edge;
      const pxMax = Math.max(...snap.pools.map((p) => p.midPriceUsdtPerWhsk));
      const wrapGas = e.direction === "WHSK_FIRST" && this.balances.whsk < e.amountIn ? FALLBACK_GAS.wrap : 0n;
      try {
        verdict = checkTrade(
          {
            direction: e.direction,
            amountIn: e.amountIn,
            legs: [
              { expectedOut: e.midAmount, minOut: minOutFor(e.midAmount, risk.slippageCapBps) },
              { expectedOut: e.amountOut, minOut: minOutFor(e.amountOut, risk.slippageCapBps) },
            ],
            gasCostWei: (e.gasEstimate + wrapGas) * snap.gasPriceWei,
            usdtPerWhskMax: pxMax,
            quoteTimestampMs: Date.parse(snap.timestamp),
            chainId: this.chainId,
          },
          {
            nowMs,
            balances: this.balances,
            dailyLossUsdt: this.dailyLoss(nowMs),
            sessionPnlUsdt: this.pnl.sessionRealized().usdt,
            tradesToday: this.tradesToday(nowMs),
            lastTradeAtMs: this.lastTradeAtMs,
            pendingInventory: this.pendingInventory !== null,
          },
          risk,
        );
        violations.push(...verdict.violations.map((v) => `${v.rule}: ${v.message}`));
      } catch (err) {
        violations.push(`INVALID_INPUT: ${(err as Error).message}`);
      }
      if (verdict?.stopLossTriggered && !risk.killSwitch) this.d.riskStore.set({ killSwitch: true }, "agent:stop-loss");
      const approved = violations.length === 0 && verdict?.approved === true;
      decision = { ...record, risk: { approved, violations } };
      this.recordDecision(decision);
      if (approved && verdict) await this.execute(decision, chosen.edge, verdict, risk, snap);
      return decision;
    }
    this.recordDecision(decision);
    return decision;
  }

  private async execute(
    decision: DecisionRecord,
    e: LoopSnapshot["searches"][number]["evaluated"][number]["edge"],
    verdict: RiskVerdict,
    risk: RiskConfig,
    snap: LoopSnapshot,
  ): Promise<void> {
    try {
      const res = await this.d.executor.runLoop({
        decisionId: decision.id,
        direction: e.direction,
        firstFee: e.firstFee,
        secondFee: e.secondFee,
        amountIn: e.amountIn,
        wrapAmount: verdict.wrapAmount,
        slippageBps: risk.slippageCapBps,
        usdtPerWhsk: snap.usdtPerWhsk,
      });
      const t = res.record; // the executor appends it to data/trades.jsonl
      this.trades.push(t);
      trim(this.trades);
      this.lastTradeAtMs = this.now();
      this.pendingInventory = res.pendingInventory;
      if (this.d.mode === "dry-run") {
        this.balances = {
          hsk: this.balances.hsk + res.deltas.hsk,
          whsk: this.balances.whsk + res.deltas.whsk,
          usdt: this.balances.usdt + res.deltas.usdt,
        };
      } else {
        this.balances = await this.d.port.balances();
      }
      const profitUsdt = Number(t.profitUsdt);
      this.pnl!.record({ ts: t.ts, profitUsdt, profitHsk: profitUsdt / snap.usdtPerWhsk });
      if (res.pendingInventory) this.lastError = `pending inventory: ${fmt(res.pendingInventory.amount)} ${res.pendingInventory.token} (trade ${t.id})`;
      this.emit({ type: "trade", ts: t.ts, trade: t });
      this.emitStatus();
    } catch (err) {
      this.lastError = `executor: ${(err as Error).message.split("\n")[0]}`;
      this.emit({ type: "error", ts: new Date(this.now()).toISOString(), message: this.lastError });
    }
  }

  private pushSpread(snap: LoopSnapshot): void {
    const bests = snap.searches.map((s) => s.best).filter((b) => b !== undefined);
    const best = bests.reduce<(typeof bests)[number] | undefined>((b, q) => (!b || q.edge.netBps > b.edge.netBps ? q : b), undefined);
    const p: SpreadPoint = {
      ts: snap.timestamp,
      block: snap.blockNumber.toString(),
      midSpreadBps: Math.round(snap.midSpreadBps * 100) / 100,
      pools: snap.pools.map((x) => ({ fee: x.fee, mid: x.midPriceUsdtPerWhsk })),
      cheapFee: snap.cheapFee,
      richFee: snap.richFee,
      bestNetBps: best ? Math.round(best.edge.netBps * 100) / 100 : null,
      bestDirection: best?.edge.direction ?? null,
      bestSize: best ? fmt(best.edge.amountIn) : null,
    };
    this.spreads.push(p);
    trim(this.spreads);
    if (this.d.spreadLogPath) appendJsonl(this.d.spreadLogPath, p);
    this.emit({ type: "spread", ts: p.ts, point: p });
  }

  private recordDecision(d: DecisionRecord): void {
    this.decisions.push(d);
    trim(this.decisions);
    this.d.decisionLog?.append(d);
    this.emit({ type: "decision", ts: d.ts, decision: d });
  }

  private emitStatus(): void {
    this.emit({ type: "status", ts: new Date(this.now()).toISOString(), status: this.getStatus() });
  }

  private emit(ev: AgentEvent): void {
    for (const h of this.handlers) {
      try {
        h(ev);
      } catch {
        /* a faulty subscriber must not break the loop */
      }
    }
  }
}

function tail<T>(arr: readonly T[], n: number): T[] {
  if (!Number.isFinite(n) || n <= 0) return [];
  return arr.slice(-Math.floor(n));
}

function trim<T>(arr: T[]): void {
  if (arr.length > HISTORY_MAX) arr.splice(0, arr.length - HISTORY_MAX);
}
