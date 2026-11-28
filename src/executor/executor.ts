/**
 * Loop executor: [wrap] -> approve(exact) -> leg 1 swap -> approve(exact) -> leg 2 swap.
 *
 * Every step is simulated (eth_call) before sending. In DRY-RUN (default) nothing is ever sent: steps are
 * simulated with eth_call state overrides that give the wallet the balances/allowances the plan needs,
 * so the full loop is exercised against live pool state even with an unfunded wallet. If the RPC does not
 * support overrides, dry-run falls back to quote-only legs (status "simulated", noted in the record).
 *
 * Leg-2 failure policy (inventory risk): re-quote and retry up to `maxLeg2Retries`; if still failing,
 * unwind the intermediate token back to the start token on the leg-1 pool when the quoted unwind loss is
 * <= `unwindMaxLossBps`; otherwise hold the inventory, mark the trade "partial" and report
 * `pendingInventory` (the risk guard then blocks new loops until it is resolved).
 */
import { decodeFunctionResult, encodeFunctionData, type Address, type Hash } from "viem";
import { erc20Abi } from "../config/abis.js";
import { TOKENS, type FeeTier } from "../config/addresses.js";
import { HSK_TESTNET_CHAIN_ID } from "../config/chain.js";
import type { LoopDirection, TradeLegRecord, TradeRecord, TradeStatus } from "../agent/types.js";
import { fromUnits } from "../lib/math.js";
import { minOutFor } from "../risk/guard.js";
import type { Direction } from "../watcher/quotes.js";
import type { ChainPort, Mode } from "./port.js";
import {
  buildApproveTx,
  buildStateOverride,
  buildSwapTx,
  buildUnwrapTx,
  buildWrapTx,
  decodeSwapCallResult,
  sumTransfersTo,
  type StateOverrideEntry,
  type TxRequest,
} from "./tx.js";
import { deriveSizeUsdt, type TradeLog } from "./log.js";

const E18 = 10n ** 18n;
/** Gas assumed per step when it cannot be estimated (quote-only dry-run). */
export const FALLBACK_GAS = { wrap: 50_000n, approve: 50_000n, swap: 160_000n } as const;

export interface LoopPlan {
  readonly decisionId: string;
  readonly direction: LoopDirection;
  readonly firstFee: FeeTier;
  readonly secondFee: FeeTier;
  /** Start-token amount, base units. */
  readonly amountIn: bigint;
  /** Native HSK to wrap before leg 1 (WHSK_FIRST only). */
  readonly wrapAmount: bigint;
  /** Per-leg slippage tolerance vs fresh quote, bps (must be <= risk cap; the guard already checked). */
  readonly slippageBps: number;
  readonly usdtPerWhsk: number;
  readonly deadlineSec?: number;
  readonly maxLeg2Retries?: number;
  readonly unwindMaxLossBps?: number;
}

export interface BalanceDeltas {
  hsk: bigint;
  whsk: bigint;
  usdt: bigint;
}

export interface LoopResult {
  readonly record: TradeRecord;
  readonly deltas: BalanceDeltas;
  readonly pendingInventory: { readonly token: "WHSK" | "USDT"; readonly amount: bigint } | null;
  readonly gasCostWei: bigint;
}

export interface ExecutorOptions {
  readonly port: ChainPort;
  readonly mode: Mode;
  /** Whether eth_call state overrides work on this RPC (see probeStateOverride). */
  readonly stateOverride: boolean;
  readonly tradeLog?: TradeLog;
  readonly now?: () => number;
  /** Native balance injected in dry-run simulations (default 10 HSK). */
  readonly dryRunNativeBalance?: bigint;
  /** Gas limit = estimate * (100 + pct) / 100. */
  readonly gasBufferPct?: number;
}

interface StepOutcome {
  readonly ok: boolean;
  readonly txHash: Hash | null;
  readonly realizedOut: bigint | null;
  readonly gasUsed: bigint;
  readonly gasCostWei: bigint;
  readonly status: TradeLegRecord["status"];
  readonly error?: string;
}

const tok = (s: "WHSK" | "USDT") => TOKENS[s];
const errMsg = (e: unknown) => ((e as Error)?.message ?? String(e)).split("\n")[0]!.slice(0, 300);

export class Executor {
  readonly mode: Mode;
  private readonly port: ChainPort;
  private readonly overrideOk: boolean;
  private readonly now: () => number;
  private readonly nativeDry: bigint;
  private readonly gasBuffer: bigint;
  private readonly log: TradeLog | undefined;

  constructor(opts: ExecutorOptions) {
    this.port = opts.port;
    this.mode = opts.mode;
    this.overrideOk = opts.stateOverride;
    this.now = opts.now ?? Date.now;
    this.nativeDry = opts.dryRunNativeBalance ?? 10n * E18;
    this.gasBuffer = BigInt(opts.gasBufferPct ?? 20);
    this.log = opts.tradeLog;
    if (this.mode === "live" && (!this.port.send || !this.port.waitReceipt)) {
      throw new Error("live mode requires a wallet-enabled ChainPort");
    }
  }

  private async assertChain(): Promise<void> {
    const id = await this.port.chainId();
    if (id !== HSK_TESTNET_CHAIN_ID) throw new Error(`refusing to execute: chain id ${id} != ${HSK_TESTNET_CHAIN_ID}`);
  }

  /**
   * Simulate then (live only) send one tx.
   * `override` is used only in dry-run. `swapOut` decodes the output token for swaps.
   */
  private async step(tx: TxRequest, override: StateOverrideEntry[] | undefined, kind: keyof typeof FALLBACK_GAS, swapOut?: Address): Promise<StepOutcome> {
    const gasPrice = await this.port.gasPrice();
    if (this.mode === "dry-run") {
      if (!this.overrideOk) {
        const gas = FALLBACK_GAS[kind];
        return { ok: true, txHash: null, realizedOut: null, gasUsed: gas, gasCostWei: gas * gasPrice, status: "simulated" };
      }
      try {
        const data = await this.port.call(tx, override);
        const gas = await this.port.estimateGas(tx, override);
        const out = swapOut ? decodeSwapCallResult(data) : null;
        return { ok: true, txHash: null, realizedOut: out, gasUsed: gas, gasCostWei: gas * gasPrice, status: "simulated" };
      } catch (e) {
        return { ok: false, txHash: null, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "reverted", error: `simulation: ${errMsg(e)}` };
      }
    }
    // LIVE
    let gas: bigint;
    try {
      await this.assertChain();
      await this.port.call(tx);
      gas = await this.port.estimateGas(tx);
    } catch (e) {
      return { ok: false, txHash: null, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "reverted", error: `simulation: ${errMsg(e)}` };
    }
    let hash: Hash;
    try {
      hash = await this.port.send!({ ...tx, gas: (gas * (100n + this.gasBuffer)) / 100n });
    } catch (e) {
      return { ok: false, txHash: null, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "error", error: `send: ${errMsg(e)}` };
    }
    try {
      const r = await this.port.waitReceipt!(hash);
      const cost = r.gasUsed * r.effectiveGasPrice + (r.l1Fee ?? 0n);
      if (r.status !== "success") return { ok: false, txHash: hash, realizedOut: null, gasUsed: r.gasUsed, gasCostWei: cost, status: "reverted", error: "tx reverted" };
      const out = swapOut ? sumTransfersTo(r.logs, swapOut, this.port.account) : null;
      return { ok: true, txHash: hash, realizedOut: out, gasUsed: r.gasUsed, gasCostWei: cost, status: "confirmed" };
    } catch (e) {
      return { ok: false, txHash: hash, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "error", error: `receipt: ${errMsg(e)}` };
    }
  }

  private deadline(sec: number): bigint {
    return BigInt(Math.floor(this.now() / 1000) + sec);
  }

  private overrideFor(token: "WHSK" | "USDT", amount: bigint): StateOverrideEntry[] {
    return buildStateOverride(this.port.account, this.nativeDry, [{ token: tok(token).address, balance: amount, allowance: amount }]);
  }

  /** Approve exactly `amount` if current allowance is lower (live), or simulate the approval (dry-run). */
  private async ensureApproval(token: "WHSK" | "USDT", amount: bigint, legs: TradeLegRecord[]): Promise<StepOutcome | null> {
    if (this.mode === "live") {
      const cur = await this.port.allowance(tok(token).address);
      if (cur >= amount) return null;
    }
    const s = await this.step(buildApproveTx(tok(token).address, amount), buildStateOverride(this.port.account, this.nativeDry, []), "approve");
    legs.push(legRec(`approve ${token}`, undefined, s, amount, 0n, 0n));
    return s;
  }

  /** Fresh quote -> minOut -> approve -> simulate -> send one swap. */
  private async swap(
    name: string,
    tokenIn: "WHSK" | "USDT",
    fee: FeeTier,
    amountIn: bigint,
    slippageBps: number,
    deadlineSec: number,
    legs: TradeLegRecord[],
  ): Promise<{ s: StepOutcome; gas: bigint; out: bigint }> {
    const tokenOut = tokenIn === "WHSK" ? "USDT" : "WHSK";
    const dir: Direction = tokenIn === "WHSK" ? "WHSK->USDT" : "USDT->WHSK";
    let gas = 0n;
    const ap = await this.ensureApproval(tokenIn, amountIn, legs);
    if (ap) {
      gas += ap.gasCostWei;
      if (!ap.ok) return { s: ap, gas, out: 0n };
    }
    let expected: bigint;
    try {
      expected = await this.port.quote(dir, fee, amountIn);
    } catch (e) {
      const s: StepOutcome = { ok: false, txHash: null, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "error", error: `quote: ${errMsg(e)}` };
      legs.push(legRec(name, fee, s, amountIn, 0n, 0n));
      return { s, gas, out: 0n };
    }
    const minOut = minOutFor(expected, slippageBps);
    if (minOut <= 0n) {
      const s: StepOutcome = { ok: false, txHash: null, realizedOut: null, gasUsed: 0n, gasCostWei: 0n, status: "skipped", error: "quote too small" };
      legs.push(legRec(name, fee, s, amountIn, expected, minOut));
      return { s, gas, out: 0n };
    }
    const tx = buildSwapTx({
      tokenIn: tok(tokenIn).address,
      tokenOut: tok(tokenOut).address,
      fee,
      recipient: this.port.account,
      amountIn,
      amountOutMinimum: minOut,
      deadline: this.deadline(deadlineSec),
    });
    const s = await this.step(tx, this.overrideFor(tokenIn, amountIn), "swap", tok(tokenOut).address);
    // Quote-only dry-run: realized = quoted.
    const out = s.ok ? (s.realizedOut ?? expected) : 0n;
    const final = s.ok && out < minOut ? { ...s, ok: false, status: "error" as const, error: `realized ${out} < minOut ${minOut}` } : s;
    legs.push(legRec(name, fee, final, amountIn, expected, minOut, out));
    return { s: final, gas: gas + s.gasCostWei, out: final.ok ? out : 0n };
  }

  async runLoop(plan: LoopPlan): Promise<LoopResult> {
    if (plan.amountIn <= 0n) throw new Error("amountIn must be positive");
    if (plan.firstFee === plan.secondFee) throw new Error("legs must use different pools");
    await this.assertChain();
    const startTs = new Date(this.now()).toISOString();
    const deadlineSec = plan.deadlineSec ?? 120;
    const start: "WHSK" | "USDT" = plan.direction === "WHSK_FIRST" ? "WHSK" : "USDT";
    const mid: "WHSK" | "USDT" = start === "WHSK" ? "USDT" : "WHSK";
    const legs: TradeLegRecord[] = [];
    const d: BalanceDeltas = { hsk: 0n, whsk: 0n, usdt: 0n };
    const add = (t: "WHSK" | "USDT", v: bigint) => (t === "WHSK" ? (d.whsk += v) : (d.usdt += v));
    let gas = 0n;
    let status: TradeStatus;
    let note: string | undefined;
    let pending: LoopResult["pendingInventory"] = null;
    let finalOut = 0n;

    // 0. wrap
    if (plan.wrapAmount > 0n) {
      if (start !== "WHSK") throw new Error("wrapAmount only valid for WHSK_FIRST");
      const s = await this.step(buildWrapTx(plan.wrapAmount), buildStateOverride(this.port.account, this.nativeDry + plan.wrapAmount, []), "wrap");
      legs.push(legRec("wrap HSK->WHSK", undefined, s, plan.wrapAmount, plan.wrapAmount, plan.wrapAmount, s.ok ? plan.wrapAmount : null));
      gas += s.gasCostWei;
      if (!s.ok) return this.finish(plan, startTs, legs, "failed", gas, d, null, 0n, `wrap failed: ${s.error}`);
      d.hsk -= plan.wrapAmount;
      d.whsk += plan.wrapAmount;
    }

    // 1. leg 1
    const l1 = await this.swap(`leg1 ${start}->${mid}`, start, plan.firstFee, plan.amountIn, plan.slippageBps, deadlineSec, legs);
    gas += l1.gas;
    if (!l1.s.ok) return this.finish(plan, startTs, legs, "failed", gas, d, null, 0n, `leg1 failed: ${l1.s.error}`);
    add(start, -plan.amountIn);
    add(mid, l1.out);

    // 2. leg 2 with retries
    const retries = plan.maxLeg2Retries ?? 2;
    let l2 = await this.swap(`leg2 ${mid}->${start}`, mid, plan.secondFee, l1.out, plan.slippageBps, deadlineSec, legs);
    gas += l2.gas;
    for (let i = 0; !l2.s.ok && i < retries; i++) {
      l2 = await this.swap(`leg2 retry ${i + 1}`, mid, plan.secondFee, l1.out, plan.slippageBps, deadlineSec, legs);
      gas += l2.gas;
    }
    if (l2.s.ok) {
      add(mid, -l1.out);
      add(start, l2.out);
      finalOut = l2.out;
      status = this.mode === "live" ? "confirmed" : "simulated";
    } else {
      // 3. unwind on the leg-1 pool if the loss is acceptable, else hold inventory.
      const maxLoss = plan.unwindMaxLossBps ?? 300;
      let quoted = 0n;
      try {
        quoted = await this.port.quote(mid === "WHSK" ? "WHSK->USDT" : "USDT->WHSK", plan.firstFee, l1.out);
      } catch {
        quoted = 0n;
      }
      const lossBps = quoted > 0n ? Number(((plan.amountIn - quoted) * 1_000_000n) / plan.amountIn) / 100 : Infinity;
      if (quoted > 0n && lossBps <= maxLoss) {
        const u = await this.swap(`unwind ${mid}->${start}`, mid, plan.firstFee, l1.out, plan.slippageBps, deadlineSec, legs);
        gas += u.gas;
        if (u.s.ok) {
          add(mid, -l1.out);
          add(start, u.out);
          finalOut = u.out;
          status = "unwound";
          note = `leg2 failed after ${retries} retries (${l2.s.error}); unwound on ${plan.firstFee} pool, loss ~${lossBps.toFixed(1)}bps`;
        } else {
          status = "partial";
          pending = { token: mid, amount: l1.out };
          note = `leg2 and unwind failed (${u.s.error}); holding ${fromUnits(l1.out, 18)} ${mid}`;
        }
      } else {
        status = "partial";
        pending = { token: mid, amount: l1.out };
        note = `leg2 failed (${l2.s.error}); unwind loss ${Number.isFinite(lossBps) ? lossBps.toFixed(1) : "n/a"}bps > ${maxLoss}bps, holding ${fromUnits(l1.out, 18)} ${mid}`;
      }
    }
    return this.finish(plan, startTs, legs, status, gas, d, pending, finalOut, note);
  }

  private finish(
    plan: LoopPlan,
    ts: string,
    legs: TradeLegRecord[],
    status: TradeStatus,
    gasWei: bigint,
    d: BalanceDeltas,
    pending: LoopResult["pendingInventory"],
    finalOut: bigint,
    note?: string,
  ): LoopResult {
    d.hsk -= gasWei;
    const px = plan.usdtPerWhsk;
    const gasHsk = Number(fromUnits(gasWei, 18));
    let profitStart: number;
    if (status === "failed") profitStart = 0;
    else if (pending) {
      // Mark-to-market the held intermediate token in start-token terms.
      const midVal = Number(fromUnits(pending.amount, 18));
      const inStart = plan.direction === "WHSK_FIRST" ? midVal / px : midVal * px;
      profitStart = inStart - Number(fromUnits(plan.amountIn, 18));
    } else profitStart = Number(fromUnits(finalOut - plan.amountIn, 18));
    // Net of gas, in start-token terms (HSK ~= WHSK 1:1).
    const gasInStart = plan.direction === "WHSK_FIRST" ? gasHsk : gasHsk * px;
    const net = profitStart - gasInStart;
    const profitUsdt = plan.direction === "WHSK_FIRST" ? net * px : net;
    const record: TradeRecord = {
      id: `t-${this.now()}-${plan.decisionId.slice(-6)}`,
      ts,
      decisionId: plan.decisionId,
      mode: this.mode,
      direction: plan.direction,
      size: fromUnits(plan.amountIn, 18),
      sizeUsdt: deriveSizeUsdt({ direction: plan.direction, size: fromUnits(plan.amountIn, 18), legs }) ??
        (plan.direction === "USDT_FIRST" ? fromUnits(plan.amountIn, 18) : (Number(fromUnits(plan.amountIn, 18)) * px).toFixed(6)),
      legs,
      status,
      profit: net.toFixed(18).replace(/\.?0+$/, "") || "0",
      profitUsdt: profitUsdt.toFixed(6),
      gasCostHsk: fromUnits(gasWei, 18),
      ...(note ? { note } : {}),
      ...(!this.overrideOk && this.mode === "dry-run" ? { note: `${note ? `${note}; ` : ""}quote-only dry-run (no state override support)` } : {}),
    };
    this.log?.append(record);
    return { record, deltas: d, pendingInventory: pending, gasCostWei: gasWei };
  }

  /** Standalone wrap/unwrap (inventory management, e.g. return to HSK). */
  async wrap(amount: bigint): Promise<TradeLegRecord> {
    await this.assertChain();
    const s = await this.step(buildWrapTx(amount), buildStateOverride(this.port.account, this.nativeDry + amount, []), "wrap");
    return legRec("wrap HSK->WHSK", undefined, s, amount, amount, amount, s.ok ? amount : null);
  }

  async unwrap(amount: bigint): Promise<TradeLegRecord> {
    await this.assertChain();
    const s = await this.step(buildUnwrapTx(amount), this.overrideFor("WHSK", amount), "wrap");
    return legRec("unwrap WHSK->HSK", undefined, s, amount, amount, amount, s.ok ? amount : null);
  }
}

function legRec(
  step: string,
  pool: FeeTier | undefined,
  s: StepOutcome,
  amountIn: bigint,
  expectedOut: bigint,
  minOut: bigint,
  realized: bigint | null = s.realizedOut,
): TradeLegRecord {
  return {
    step,
    ...(pool !== undefined ? { pool } : {}),
    txHash: s.txHash,
    amountIn: fromUnits(amountIn, 18),
    expectedOut: fromUnits(expectedOut, 18),
    minOut: fromUnits(minOut, 18),
    realizedOut: s.ok && realized !== null ? fromUnits(realized, 18) : null,
    gasUsed: s.gasUsed ? s.gasUsed.toString() : null,
    status: s.status,
    ...(s.error ? { error: s.error } : {}),
  };
}

/** Does eth_call honour state overrides on this RPC? Reads balanceOf with an overridden balance slot. */
export async function probeStateOverride(port: ChainPort): Promise<boolean> {
  const magic = 123_456_789n;
  try {
    const data = await port.call(
      { to: TOKENS.WHSK.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [port.account] }), value: 0n },
      buildStateOverride(port.account, undefined, [{ token: TOKENS.WHSK.address, balance: magic, allowance: 0n }]),
    );
    return decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data }) === magic;
  } catch {
    return false;
  }
}
