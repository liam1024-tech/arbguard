/**
 * MockAgentController: DEMO DATA ONLY. Never touches a wallet or the chain.
 *
 * Anchors on rows from data/spread-log.jsonl (pool mids, blocks, gas price, size curve), then synthesizes
 * movement around them: external flow widens the cheap/rich gap, simulated arbitrage closes it.
 * Decisions and trades are synthetic, trade tx hashes are fake and are flagged in `note`.
 */
import { existsSync, readFileSync } from "node:fs";
import type {
  AgentController,
  AgentEvent,
  AgentEventHandler,
  AgentStatus,
  CandidateInput,
  DecisionRecord,
  DecisionThresholds,
  RiskAppetite,
  RiskConfig,
  RiskConfigChange,
  SetResult,
  SpreadPoint,
  Targets,
  TargetsInput,
  TradeRecord,
} from "../../agent/types.js";
import { DEFAULT_RISK_CONFIG, validateRiskPatch } from "../../risk/config.js";
import { validateTargets } from "../../agent/targets.js";

export const DEMO_WALLET = "0x0000000000000000000000000000000000000133";

interface LogRow {
  ts: string;
  block: string;
  gasPriceWei: string;
  midSpreadBps: number;
  pools: { fee: number; mid: number }[];
  sizes: { sizeUsdt: string; bestNetBps: number | null }[];
}

export interface MockOptions {
  logPath?: string;
  rows?: LogRow[];
  /** Real-time interval between replayed ticks. 0 disables the timer (tests). */
  tickMs?: number;
  /** Simulated seconds per tick (block time x blocks per poll). */
  simSecPerTick?: number;
  /** Number of ticks synthesized into history before "now". */
  historyTicks?: number;
  seed?: number;
  now?: () => number;
}

const POOL_FEES_BPS = 35.1; // 0.05% + 0.30% round trip
const BASE_SPREAD_BPS = 4404.6;
// Same defaults and hard limits as the real risk guard (src/risk/config.ts).
const DEFAULT_RISK: RiskConfig = { ...DEFAULT_RISK_CONFIG };
const APPETITE_MARGIN: Record<RiskAppetite, number> = { low: 50, medium: 20, high: 10 };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fallbackRow(): LogRow {
  return {
    ts: new Date(0).toISOString(),
    block: "36327566",
    gasPriceWei: "1001000000",
    midSpreadBps: BASE_SPREAD_BPS,
    pools: [
      { fee: 500, mid: 78.104 },
      { fee: 3000, mid: 54.222 },
    ],
    sizes: [
      { sizeUsdt: "10", bestNetBps: 4331.86 },
      { sizeUsdt: "50", bestNetBps: 4295.38 },
      { sizeUsdt: "100", bestNetBps: 4240.27 },
      { sizeUsdt: "250", bestNetBps: 4075.1 },
      { sizeUsdt: "500", bestNetBps: 3807.33 },
      { sizeUsdt: "1000", bestNetBps: 3300.94 },
    ],
  };
}

export function loadSpreadLog(path: string): LogRow[] {
  if (!existsSync(path)) return [];
  const rows: LogRow[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as LogRow);
    } catch {
      /* skip malformed rows */
    }
  }
  return rows;
}

const fmt = (n: number, d = 6) => (Number.isFinite(n) ? n.toFixed(d).replace(/\.?0+$/, "") || "0" : "0");
const hex = (rand: () => number, bytes: number) =>
  "0x" + Array.from({ length: bytes }, () => Math.floor(rand() * 256).toString(16).padStart(2, "0")).join("");

export class MockAgentController implements AgentController {
  readonly isMock = true;
  private readonly rows: LogRow[];
  private readonly rand: () => number;
  private readonly now: () => number;
  private readonly simSecPerTick: number;
  private readonly handlers = new Set<AgentEventHandler>();
  private timer: ReturnType<typeof setInterval> | undefined;

  private risk: RiskConfig = { ...DEFAULT_RISK };
  private targets: Targets = { sizeUsdt: 25, tradeIntervalSec: 10, riskAppetite: "medium", assets: ["WHSK", "USDT"] };
  private paused = false;
  private spread: SpreadPoint[] = [];
  private decisions: DecisionRecord[] = [];
  private trades: TradeRecord[] = [];
  private riskChanges: RiskConfigChange[] = [];
  private spreadBps = BASE_SPREAD_BPS;
  private tick = 0;
  private simTime: number;
  private blockOffset = 0;
  private lastTradeSim: number | null = null;
  private balances = { HSK: 0.95, WHSK: 2.0, USDT: 150 };
  private readonly startValueUsdt: number;
  private realizedUsdt = 0;
  private gasHsk = 0;
  private lastError: string | null = null;

  constructor(opts: MockOptions = {}) {
    const loaded = opts.rows ?? loadSpreadLog(opts.logPath ?? "data/spread-log.jsonl");
    this.rows = loaded.length > 0 ? loaded : [fallbackRow()];
    this.rand = mulberry32(opts.seed ?? 133);
    this.now = opts.now ?? Date.now;
    this.simSecPerTick = opts.simSecPerTick ?? 10;
    const history = opts.historyTicks ?? 180;
    this.simTime = this.now() - history * this.simSecPerTick * 1000;
    this.startValueUsdt = this.portfolioValue(this.richMid());
    for (let i = 0; i < history; i++) this.step(false);
    const tickMs = opts.tickMs ?? 0;
    if (tickMs > 0) {
      this.timer = setInterval(() => {
        // Live ticks land on wall-clock time; market drift scales with the real elapsed time.
        const dtSec = Math.max(0.1, (this.now() - this.simTime) / 1000);
        this.simTime = this.now();
        this.step(true, dtSec, false);
      }, tickMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Advance one tick (exposed for tests). */
  advance(): void {
    this.step(true);
  }

  // ---- AgentController ----

  getStatus(): AgentStatus {
    const mid = this.richMid();
    const value = this.portfolioValue(mid);
    const unrealized = value - this.startValueUsdt - this.realizedUsdt;
    const dayStart = new Date(this.simTime);
    dayStart.setUTCHours(0, 0, 0, 0);
    const today = this.trades.filter((t) => Date.parse(t.ts) >= dayStart.getTime());
    const dailyLoss = today.reduce((s, t) => s + Math.min(0, Number(t.profitUsdt)), 0);
    const last = this.spread.at(-1);
    return {
      running: true,
      paused: this.paused,
      killSwitch: this.risk.killSwitch,
      mode: "dry-run",
      chainId: 133,
      wallet: DEMO_WALLET,
      balances: { HSK: fmt(this.balances.HSK), WHSK: fmt(this.balances.WHSK), USDT: fmt(this.balances.USDT, 4) },
      positions: [
        { asset: "HSK", amount: fmt(this.balances.HSK), valueUsdt: fmt(this.balances.HSK * mid, 2) },
        { asset: "WHSK", amount: fmt(this.balances.WHSK), valueUsdt: fmt(this.balances.WHSK * mid, 2) },
        { asset: "USDT", amount: fmt(this.balances.USDT, 4), valueUsdt: fmt(this.balances.USDT, 2) },
      ],
      pnl: {
        realized: { usdt: fmt(this.realizedUsdt, 4), hsk: fmt(this.realizedUsdt / mid) },
        unrealized: { usdt: fmt(unrealized, 4), hsk: fmt(unrealized / mid) },
        dailyLoss: fmt(-dailyLoss, 4),
      },
      lastBlock: last?.block ?? null,
      lastUpdate: last?.ts ?? null,
      targets: this.targets,
      tradesToday: today.length,
      lastTradeAt: this.trades.at(-1)?.ts ?? null,
      lastError: this.lastError,
    };
  }

  getSpreadHistory(n: number): SpreadPoint[] {
    return this.spread.slice(-clampN(n));
  }
  getDecisions(n: number): DecisionRecord[] {
    return this.decisions.slice(-clampN(n));
  }
  getTrades(n: number): TradeRecord[] {
    return this.trades.slice(-clampN(n));
  }
  getRiskConfig(): RiskConfig {
    return { ...this.risk };
  }
  getRiskChanges(n: number): RiskConfigChange[] {
    return this.riskChanges.slice(-clampN(n));
  }

  setRiskConfig(partial: Partial<RiskConfig>, who = "api"): SetResult {
    const v = validateRiskPatch(partial, this.risk, who);
    const errors = v.errors;
    const ok = v.ok;
    if (ok) this.risk = { ...this.risk, ...v.value };
    const change: RiskConfigChange = { ts: this.iso(), who, changes: ok ? v.value! : partial, ok, errors };
    this.push(this.riskChanges, change, 500);
    this.emit({ type: "risk-config", ts: change.ts, config: this.getRiskConfig(), change });
    if (ok) this.emitStatus();
    return { ok, errors };
  }

  setTargets(input: TargetsInput, who = "api"): SetResult {
    // Same validator as the real Agent (src/agent/targets.ts). Like the real agent, the loop size is still capped
    // by risk.maxPositionUsdt at decision time rather than rejected here.
    const v = validateTargets(input, this.targets);
    if (!v.ok) {
      this.emit({ type: "error", ts: this.iso(), message: `setTargets by ${who} rejected: ${v.errors.join("; ")}` });
      return { ok: false, errors: v.errors };
    }
    this.targets = v.value!;
    if (input.riskAppetite) {
      // Appetite only moves the signal safety margin; it never relaxes hard ceilings.
      this.setRiskConfig({ safetyMarginBps: APPETITE_MARGIN[input.riskAppetite] }, who);
    }
    this.emitStatus();
    return { ok: true, errors: [] };
  }

  pause(): void {
    this.paused = true;
    this.emitStatus();
  }
  resume(): void {
    this.paused = false;
    this.emitStatus();
  }
  killSwitch(on: boolean, who = "api"): void {
    this.setRiskConfig({ killSwitch: on }, who);
  }

  subscribe(handler: AgentEventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  // ---- simulation ----

  private iso(): string {
    return new Date(this.simTime).toISOString();
  }

  private richMid(): number {
    const row = this.anchor();
    return row.pools.find((p) => p.fee === 500)?.mid ?? 78.1;
  }

  private anchor(): LogRow {
    return this.rows[this.tick % this.rows.length]!;
  }

  private portfolioValue(mid: number): number {
    return (this.balances.HSK + this.balances.WHSK) * mid + this.balances.USDT;
  }

  private gaussian(): number {
    const u = Math.max(this.rand(), 1e-9);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.rand());
  }

  private emit(event: AgentEvent): void {
    for (const h of this.handlers) {
      try {
        h(event);
      } catch {
        /* a broken subscriber must not stop the loop */
      }
    }
  }

  private emitStatus(): void {
    this.emit({ type: "status", ts: this.iso(), status: this.getStatus() });
  }

  /** Impact (bps) at a given size from the anchor's size curve, interpolated. */
  private impactBps(sizeUsdt: number): number {
    const curve = this.anchor()
      .sizes.filter((s) => s.bestNetBps !== null)
      .map((s) => {
        const size = Number(s.sizeUsdt);
        const gasBps = (0.0109 / size) * 1e4; // ~0.011 USDT of gas per round trip in the logged rows
        return { size, impact: Math.max(0, BASE_SPREAD_BPS - POOL_FEES_BPS - (s.bestNetBps ?? 0) - gasBps) };
      })
      .sort((a, b) => a.size - b.size);
    if (curve.length === 0) return sizeUsdt * 1.1;
    const first = curve[0]!;
    if (sizeUsdt <= first.size) return (first.impact * sizeUsdt) / first.size;
    for (let i = 1; i < curve.length; i++) {
      const a = curve[i - 1]!;
      const b = curve[i]!;
      if (sizeUsdt <= b.size) return a.impact + ((b.impact - a.impact) * (sizeUsdt - a.size)) / (b.size - a.size);
    }
    const last = curve.at(-1)!;
    return (last.impact * sizeUsdt) / last.size;
  }

  private candidate(sizeUsdt: number, gasPriceWei: string): CandidateInput {
    const mid = this.richMid();
    const cheapMid = mid / (1 + this.spreadBps / 1e4);
    const gasUsdt = ((166_000 * Number(gasPriceWei)) / 1e18) * mid;
    // Impact scales with how dislocated the pools are (less spread = less room for impact in this toy model).
    const impact = this.impactBps(sizeUsdt) * Math.min(1, this.spreadBps / BASE_SPREAD_BPS) + sizeUsdt * 0.02;
    const grossBps = this.spreadBps - POOL_FEES_BPS - impact;
    const netBps = grossBps - (gasUsdt / sizeUsdt) * 1e4;
    const whsk = (sizeUsdt / cheapMid) * (1 - 0.003);
    const usdtOut = sizeUsdt * (1 + grossBps / 1e4);
    return {
      direction: "USDT_FIRST",
      size: fmt(sizeUsdt, 2),
      sizeUsdt: fmt(sizeUsdt, 2),
      legs: [
        { pool: 3000, tokenIn: "USDT", tokenOut: "WHSK", amountIn: fmt(sizeUsdt, 2), amountOut: fmt(whsk), ticksCrossed: sizeUsdt > 250 ? 1 : 0, gas: "83350" },
        { pool: 500, tokenIn: "WHSK", tokenOut: "USDT", amountIn: fmt(whsk), amountOut: fmt(usdtOut, 4), ticksCrossed: 0, gas: "82167" },
      ],
      grossBps: round2(grossBps),
      netBps: round2(netBps),
      netProfit: fmt((sizeUsdt * netBps) / 1e4, 4),
    };
  }

  private step(live: boolean, dtSec = this.simSecPerTick, advanceClock = true): void {
    this.tick++;
    if (advanceClock) this.simTime += dtSec * 1000;
    const k = dtSec / 10; // drift parameters are calibrated per 10 s
    this.blockOffset += 5;
    const row = this.anchor();
    // External flow re-widens the gap; occasional shocks.
    this.spreadBps += this.gaussian() * 12 * Math.sqrt(k) + 4 * k;
    if (this.rand() < 0.05 * k) this.spreadBps += 80 + this.rand() * 260;
    this.spreadBps = Math.max(0, this.spreadBps);

    const ts = this.iso();
    const block = String(BigInt(this.rows[0]!.block) + BigInt(this.blockOffset));
    const mid500 = this.richMid() * (1 + this.gaussian() * 0.0004);
    const mid3000 = mid500 / (1 + this.spreadBps / 1e4);
    const pools = [
      { fee: 500 as const, mid: mid500 },
      { fee: 3000 as const, mid: mid3000 },
    ];
    const sizes = [10, 25, 50, 100, 250, 500].filter((s) => s <= Math.min(this.targets.sizeUsdt, this.risk.maxPositionUsdt) || s === 10);
    const candidates = sizes.map((s) => this.candidate(s, row.gasPriceWei));
    const best = candidates.reduce<CandidateInput | null>((b, c) => (b === null || Number(c.netProfit) > Number(b.netProfit) ? c : b), null);
    const point: SpreadPoint = {
      ts,
      block,
      midSpreadBps: round2(this.spreadBps),
      pools,
      cheapFee: 3000,
      richFee: 500,
      bestNetBps: best ? best.netBps : null,
      bestDirection: best ? best.direction : null,
      bestSize: best ? best.size : null,
    };
    this.push(this.spread, point, 2000);
    if (live) this.emit({ type: "spread", ts, point });

    // Decision
    const chosen = best;
    const gasBps = chosen ? round2(chosen.grossBps - chosen.netBps) : 0;
    const thresholds: DecisionThresholds = {
      poolFeesBps: POOL_FEES_BPS,
      slippageBps: this.risk.slippageCapBps,
      gasBps,
      safetyMarginBps: this.risk.safetyMarginBps,
      requiredBps: round2(POOL_FEES_BPS + this.risk.slippageCapBps + gasBps + this.risk.safetyMarginBps),
    };
    let verdict: "FIRE" | "SKIP" = "SKIP";
    let reason: string;
    const violations: string[] = [];
    const sinceLast = this.lastTradeSim === null ? Infinity : (this.simTime - this.lastTradeSim) / 1000;
    const status = this.getStatus();
    if (this.risk.killSwitch) reason = "Kill switch is ON; no trades.";
    else if (this.paused) reason = "Agent paused by operator.";
    else if (!chosen || chosen.netBps <= 0) reason = `No profitable size: best net edge ${chosen?.netBps ?? "n/a"} bps <= 0.`;
    else if (this.spreadBps < thresholds.requiredBps)
      reason = `Mid spread ${round2(this.spreadBps)} bps below required ${thresholds.requiredBps} bps (fees ${POOL_FEES_BPS} + slippage ${thresholds.slippageBps} + gas ${gasBps} + margin ${thresholds.safetyMarginBps}).`;
    else if (sinceLast < this.risk.cooldownSec) reason = `Edge OK (${chosen.netBps} bps) but cooldown active: ${Math.round(sinceLast)}s < ${this.risk.cooldownSec}s.`;
    else {
      if (Number(status.pnl.dailyLoss) >= this.risk.maxDailyLossUsdt) violations.push(`dailyLoss ${status.pnl.dailyLoss} >= maxDailyLossUsdt ${this.risk.maxDailyLossUsdt}`);
      if (status.tradesToday >= this.risk.maxTradesPerDay) violations.push(`tradesToday ${status.tradesToday} >= maxTradesPerDay ${this.risk.maxTradesPerDay}`);
      if (this.balances.HSK < this.risk.minHskReserve) violations.push(`HSK ${fmt(this.balances.HSK)} < minHskReserve ${this.risk.minHskReserve}`);
      if (Number(chosen.sizeUsdt) > this.balances.USDT) violations.push(`size ${chosen.sizeUsdt} > USDT balance`);
      verdict = "FIRE";
      reason = violations.length
        ? `Edge ${chosen.netBps} bps clears ${thresholds.requiredBps} bps, but risk guard blocked: ${violations.join("; ")}.`
        : `Net edge ${chosen.netBps} bps at ${chosen.sizeUsdt} USDT clears required ${thresholds.requiredBps} bps; buy WHSK on 0.30% pool, sell on 0.05% pool.`;
    }
    const decision: DecisionRecord = {
      id: `d-${this.tick}`,
      ts,
      block,
      inputs: { midSpreadBps: round2(this.spreadBps), pools, gasPriceWei: row.gasPriceWei, candidates, chosen },
      thresholds,
      verdict,
      reason,
      ...(verdict === "FIRE" ? { risk: { approved: violations.length === 0, violations } } : {}),
    };
    this.push(this.decisions, decision, 2000);
    if (live) this.emit({ type: "decision", ts, decision });

    if (verdict === "FIRE" && violations.length === 0 && chosen) {
      const trade = this.simulateTrade(decision, chosen);
      this.push(this.trades, trade, 1000);
      if (live) this.emit({ type: "trade", ts, trade });
    }
    if (live) this.emitStatus();
  }

  private simulateTrade(decision: DecisionRecord, c: CandidateInput): TradeRecord {
    const size = Number(c.sizeUsdt);
    // Realized fill varies: usually captures most of the edge, sometimes slips into a small loss.
    const slipped = this.rand() < 0.12;
    const capture = slipped ? -0.004 - this.rand() * 0.01 : 0.7 + this.rand() * 0.28;
    const profitUsdt = slipped ? size * capture : (size * c.netBps * capture) / 1e4;
    const gasHsk = (166_000 * 1.001e9) / 1e18;
    this.balances.USDT += profitUsdt;
    this.balances.HSK -= gasHsk;
    this.realizedUsdt += profitUsdt;
    this.gasHsk += gasHsk;
    this.lastTradeSim = this.simTime;
    // Our own arbitrage closes most of the gap.
    this.spreadBps = Math.max(0, this.spreadBps - Math.max(this.spreadBps * 0.6, 30) * Math.min(1, size / 25));
    const legs = c.legs.map((l, i) => {
      const realized = Number(l.amountOut) * (slipped && i === 1 ? 1 - 0.01 : 1);
      return {
        step: i === 0 ? "buy WHSK (0.30% pool)" : "sell WHSK (0.05% pool)",
        pool: l.pool,
        txHash: hex(this.rand, 32),
        amountIn: l.amountIn,
        expectedOut: l.amountOut,
        minOut: fmt(Number(l.amountOut) * (1 - this.risk.slippageCapBps / 1e4)),
        realizedOut: fmt(i === 1 ? size + profitUsdt : realized),
        gasUsed: l.gas,
        status: "simulated" as const,
      };
    });
    return {
      id: `t-${this.tick}`,
      ts: decision.ts,
      decisionId: decision.id,
      mode: "dry-run",
      direction: c.direction,
      size: c.size,
      sizeUsdt: c.sizeUsdt,
      legs,
      status: "simulated",
      profit: fmt(profitUsdt, 4),
      profitUsdt: fmt(profitUsdt, 4),
      gasCostHsk: fmt(gasHsk, 8),
      note: "DEMO: synthetic trade, tx hashes are fake (not on chain)",
    };
  }

  private push<T>(arr: T[], item: T, max: number): void {
    arr.push(item);
    if (arr.length > max) arr.splice(0, arr.length - max);
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function clampN(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.min(5000, Math.floor(n))) : 100;
}
