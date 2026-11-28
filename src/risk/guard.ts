/**
 * Risk guard: PURE pre-execution check, independent of the signal engine.
 * It recomputes everything it needs from raw amounts (does not trust signal-side USDT figures).
 */
import type { LoopDirection, RiskConfig } from "../agent/types.js";
import { HSK_TESTNET_CHAIN_ID } from "../config/chain.js";
import { fromUnits, toUnits } from "../lib/math.js";

export const MAX_QUOTE_AGE_MS = 30_000;
const DEC = 18;

export interface LegBounds {
  /** Fresh quoted output of the leg (base units). */
  readonly expectedOut: bigint;
  /** amountOutMinimum that will be sent. */
  readonly minOut: bigint;
}

export interface TradeProposal {
  readonly direction: LoopDirection;
  /** Start token amount (WHSK for WHSK_FIRST, USDT for USDT_FIRST), base units. */
  readonly amountIn: bigint;
  readonly legs: readonly [LegBounds, LegBounds];
  /** Estimated total gas cost for the loop in native wei (incl. wrap/approvals). */
  readonly gasCostWei: bigint;
  /** Conservative (highest) USDT per WHSK mid, used to value WHSK. */
  readonly usdtPerWhskMax: number;
  readonly quoteTimestampMs: number;
  readonly chainId: number;
}

export interface RiskState {
  readonly nowMs: number;
  readonly balances: { readonly hsk: bigint; readonly whsk: bigint; readonly usdt: bigint };
  /** Realized net loss today (positive = loss), USDT. */
  readonly dailyLossUsdt: number;
  /** Realized PnL since session start (negative = loss), USDT. */
  readonly sessionPnlUsdt: number;
  readonly tradesToday: number;
  readonly lastTradeAtMs: number | null;
  /** A previous loop left unresolved inventory (leg 2 failed, not unwound). */
  readonly pendingInventory: boolean;
}

export type RiskRule =
  | "INVALID_INPUT"
  | "KILL_SWITCH"
  | "CHAIN"
  | "PENDING_INVENTORY"
  | "STOP_LOSS"
  | "DAILY_LOSS"
  | "DAILY_LOSS_HEADROOM"
  | "MAX_POSITION"
  | "SLIPPAGE_CAP"
  | "COOLDOWN"
  | "MAX_TRADES"
  | "STALE_QUOTE"
  | "BALANCE_START"
  | "BALANCE_GAS";

export interface RiskViolation {
  readonly rule: RiskRule;
  readonly message: string;
}

export interface RiskVerdict {
  readonly approved: boolean;
  readonly violations: readonly RiskViolation[];
  /** True if the stop-loss is breached: the caller must latch the kill switch. */
  readonly stopLossTriggered: boolean;
  /** Native HSK that must be wrapped first (WHSK_FIRST only), base units. */
  readonly wrapAmount: bigint;
  readonly sizeUsdt: number;
  readonly worstCaseLossUsdt: number;
}

const num = (x: bigint) => Number(fromUnits(x, DEC));

function toUsdt(amount: bigint, direction: LoopDirection, px: number): number {
  return direction === "USDT_FIRST" ? num(amount) : num(amount) * px;
}

export function checkTrade(p: TradeProposal, s: RiskState, c: RiskConfig): RiskVerdict {
  const v: RiskViolation[] = [];
  const add = (rule: RiskRule, message: string) => v.push({ rule, message });
  const fail = (rule: RiskRule, message: string): RiskVerdict => ({
    approved: false,
    violations: [...v, { rule, message }],
    stopLossTriggered: false,
    wrapAmount: 0n,
    sizeUsdt: NaN,
    worstCaseLossUsdt: NaN,
  });

  // --- input sanity (adversarial / corrupted proposals) ---
  if (p.direction !== "USDT_FIRST" && p.direction !== "WHSK_FIRST") return fail("INVALID_INPUT", `unknown direction ${String(p.direction)}`);
  if (typeof p.amountIn !== "bigint" || p.amountIn <= 0n) return fail("INVALID_INPUT", "amountIn must be a positive bigint");
  if (!Array.isArray(p.legs) || p.legs.length !== 2) return fail("INVALID_INPUT", "exactly two legs required");
  for (const [i, l] of p.legs.entries()) {
    if (typeof l.expectedOut !== "bigint" || typeof l.minOut !== "bigint" || l.expectedOut <= 0n || l.minOut <= 0n) {
      return fail("INVALID_INPUT", `leg ${i + 1}: expectedOut/minOut must be positive bigints`);
    }
    if (l.minOut > l.expectedOut) return fail("INVALID_INPUT", `leg ${i + 1}: minOut > expectedOut`);
  }
  if (typeof p.gasCostWei !== "bigint" || p.gasCostWei < 0n) return fail("INVALID_INPUT", "gasCostWei must be a non-negative bigint");
  if (!Number.isFinite(p.usdtPerWhskMax) || p.usdtPerWhskMax <= 0) return fail("INVALID_INPUT", "usdtPerWhskMax must be positive");
  if (!Number.isFinite(p.quoteTimestampMs) || !Number.isFinite(s.nowMs)) return fail("INVALID_INPUT", "timestamps must be finite");
  for (const [k, b] of Object.entries(s.balances)) if (typeof b !== "bigint" || b < 0n) return fail("INVALID_INPUT", `balance ${k} invalid`);
  if (!Number.isFinite(s.dailyLossUsdt) || !Number.isFinite(s.sessionPnlUsdt) || !Number.isFinite(s.tradesToday)) {
    return fail("INVALID_INPUT", "risk state numbers must be finite");
  }

  const px = p.usdtPerWhskMax;
  // Exposure in USDT: USDT spent (USDT_FIRST) or USDT received on leg 1 (WHSK_FIRST), never below the
  // conservative-price value of the WHSK sold.
  const sizeUsdt =
    p.direction === "USDT_FIRST" ? num(p.amountIn) : Math.max(num(p.legs[0].expectedOut), toUsdt(p.amountIn, p.direction, px));
  // Worst case: final leg fills at exactly minOut.
  const worstLossStart = p.amountIn - p.legs[1].minOut;
  const gasUsdt = num(p.gasCostWei) * px;
  const worstCaseLossUsdt = Math.max(0, toUsdt(worstLossStart, p.direction, px)) + gasUsdt;

  // --- hard stops ---
  if (c.killSwitch) add("KILL_SWITCH", "kill switch is engaged");
  if (p.chainId !== HSK_TESTNET_CHAIN_ID) add("CHAIN", `chain id ${p.chainId} is not testnet ${HSK_TESTNET_CHAIN_ID}`);
  if (s.pendingInventory) add("PENDING_INVENTORY", "unresolved inventory from a failed leg; resolve before new trades");
  const stopLossTriggered = s.sessionPnlUsdt <= -c.stopLossUsdt;
  if (stopLossTriggered) add("STOP_LOSS", `session PnL ${s.sessionPnlUsdt.toFixed(4)} <= -${c.stopLossUsdt} USDT`);
  if (s.dailyLossUsdt >= c.maxDailyLossUsdt) add("DAILY_LOSS", `daily loss ${s.dailyLossUsdt.toFixed(4)} >= max ${c.maxDailyLossUsdt} USDT`);
  else if (s.dailyLossUsdt + worstCaseLossUsdt > c.maxDailyLossUsdt) {
    add("DAILY_LOSS_HEADROOM", `worst-case loss ${worstCaseLossUsdt.toFixed(4)} + daily ${s.dailyLossUsdt.toFixed(4)} > max ${c.maxDailyLossUsdt} USDT`);
  }

  // --- sizing / execution bounds ---
  if (sizeUsdt > c.maxPositionUsdt) add("MAX_POSITION", `size ${sizeUsdt.toFixed(4)} USDT > max ${c.maxPositionUsdt}`);
  const capBps = BigInt(Math.floor(c.slippageCapBps * 100)); // 1e-2 bps precision
  for (const [i, l] of p.legs.entries()) {
    const floor = (l.expectedOut * (1_000_000n - capBps)) / 1_000_000n;
    if (l.minOut < floor) add("SLIPPAGE_CAP", `leg ${i + 1}: minOut implies slippage > cap ${c.slippageCapBps}bps`);
  }
  if (s.lastTradeAtMs !== null && s.nowMs - s.lastTradeAtMs < c.cooldownSec * 1000) {
    add("COOLDOWN", `cooldown: ${((s.nowMs - s.lastTradeAtMs) / 1000).toFixed(1)}s since last trade < ${c.cooldownSec}s`);
  }
  if (s.tradesToday >= c.maxTradesPerDay) add("MAX_TRADES", `trades today ${s.tradesToday} >= max ${c.maxTradesPerDay}`);
  const age = s.nowMs - p.quoteTimestampMs;
  if (age > MAX_QUOTE_AGE_MS || age < -5_000) add("STALE_QUOTE", `quote age ${(age / 1000).toFixed(1)}s outside [0, ${MAX_QUOTE_AGE_MS / 1000}]s`);

  // --- balances ---
  const reserve = toUnits(c.minHskReserve.toFixed(18), DEC);
  let wrapAmount = 0n;
  let hskAfter = s.balances.hsk;
  if (p.direction === "WHSK_FIRST") {
    if (s.balances.whsk < p.amountIn) wrapAmount = p.amountIn - s.balances.whsk;
    hskAfter -= wrapAmount;
    if (s.balances.whsk + s.balances.hsk < p.amountIn) {
      add("BALANCE_START", `need ${fromUnits(p.amountIn, DEC)} WHSK; have ${fromUnits(s.balances.whsk, DEC)} WHSK + ${fromUnits(s.balances.hsk, DEC)} HSK`);
    }
  } else if (s.balances.usdt < p.amountIn) {
    add("BALANCE_START", `need ${fromUnits(p.amountIn, DEC)} USDT; have ${fromUnits(s.balances.usdt, DEC)}`);
  }
  if (hskAfter < reserve + p.gasCostWei) {
    add("BALANCE_GAS", `HSK after wrap ${fromUnits(hskAfter, DEC)} < reserve ${c.minHskReserve} + gas ${fromUnits(p.gasCostWei, DEC)}`);
  }

  return { approved: v.length === 0, violations: v, stopLossTriggered, wrapAmount, sizeUsdt, worstCaseLossUsdt };
}

/** amountOutMinimum for an expected output under a slippage tolerance (bps, 1e-2 precision). */
export function minOutFor(expectedOut: bigint, slippageBps: number): bigint {
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error("invalid slippage");
  return (expectedOut * (1_000_000n - BigInt(Math.floor(slippageBps * 100)))) / 1_000_000n;
}
