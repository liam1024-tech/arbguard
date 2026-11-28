/**
 * Pure two-leg loop math for BOTH directions (start token is also the end token).
 *
 *   USDT_FIRST: USDT --(firstFee)--> WHSK --(secondFee)--> USDT    profit in USDT
 *   WHSK_FIRST: WHSK --(firstFee)--> USDT --(secondFee)--> WHSK    profit in WHSK
 *
 * Quoter outputs already include LP fees and price impact. Gas is converted into the start token.
 * `usdtPerWhsk` is a mid price used only to express sizes/profits in USDT terms (display, caps).
 */
import type { FeeTier } from "../config/addresses.js";
import { edgeBps, fromUnits, toUnits } from "./math.js";

export type LoopDirection = "USDT_FIRST" | "WHSK_FIRST";

export interface LoopLegs {
  readonly direction: LoopDirection;
  readonly firstFee: FeeTier;
  readonly secondFee: FeeTier;
  /** Start token spent on leg 1 (base units). */
  readonly amountIn: bigint;
  /** Intermediate token received on leg 1 and spent on leg 2. */
  readonly midAmount: bigint;
  /** Start token received on leg 2. */
  readonly amountOut: bigint;
  /** Sum of quoter gas estimates (gas units) for both swaps. */
  readonly gasEstimate: bigint;
  readonly ticksCrossed: number;
}

export interface LoopEdge extends LoopLegs {
  readonly grossProfit: bigint;
  readonly gasCost: bigint;
  readonly netProfit: bigint;
  readonly grossBps: number;
  readonly netBps: number;
  /** Edge with LP fees added back (price edge incl. impact, before fees), bps. */
  readonly preFeeBps: number;
  /** Combined LP fee of both legs, bps: 1 - (1-f1)(1-f2). */
  readonly poolFeesBps: number;
  /** Gas cost relative to size, bps. */
  readonly gasBps: number;
  readonly sizeUsdt: number;
  readonly netProfitUsdt: number;
  readonly profitable: boolean;
}

/** Combined LP fee of two exact-input legs in bps (500 + 3000 -> 34.825). */
export function combinedFeeBps(feeA: number, feeB: number): number {
  return (1 - (1 - feeA / 1e6) * (1 - feeB / 1e6)) * 1e4;
}

export function startTokenOf(direction: LoopDirection): "USDT" | "WHSK" {
  return direction === "USDT_FIRST" ? "USDT" : "WHSK";
}

/** Convert a USDT gas cost into the start token (WHSK = USDT / mid). */
export function toStartToken(amountUsdt: bigint, direction: LoopDirection, usdtPerWhsk: number): bigint {
  if (direction === "USDT_FIRST") return amountUsdt;
  if (!(usdtPerWhsk > 0)) throw new Error("usdtPerWhsk must be positive");
  const p = toUnits(usdtPerWhsk.toFixed(12), 12);
  return (amountUsdt * 10n ** 12n) / p;
}

/** Start-token units -> USDT number (lossy, for caps/display). Both tokens are 18 dec on testnet. */
export function startAmountToUsdt(amount: bigint, direction: LoopDirection, usdtPerWhsk: number, decimals = 18): number {
  const n = Number(fromUnits(amount, decimals));
  return direction === "USDT_FIRST" ? n : n * usdtPerWhsk;
}

export function computeLoopEdge(legs: LoopLegs, gasCostStart: bigint, usdtPerWhsk: number, decimals = 18): LoopEdge {
  if (legs.amountIn <= 0n) throw new Error("amountIn must be positive");
  if (legs.firstFee === legs.secondFee) throw new Error("legs must use different pools");
  const grossProfit = legs.amountOut - legs.amountIn;
  const netProfit = grossProfit - gasCostStart;
  const poolFeesBps = combinedFeeBps(legs.firstFee, legs.secondFee);
  const keep = 1 - poolFeesBps / 1e4;
  const ratio = Number(legs.amountOut) / Number(legs.amountIn);
  return {
    ...legs,
    grossProfit,
    gasCost: gasCostStart,
    netProfit,
    grossBps: edgeBps(legs.amountIn, legs.amountOut),
    netBps: edgeBps(legs.amountIn, legs.amountIn + netProfit),
    preFeeBps: (ratio / keep - 1) * 1e4,
    poolFeesBps,
    gasBps: edgeBps(legs.amountIn, legs.amountIn + gasCostStart),
    // USDT exposure: USDT spent (USDT_FIRST) or USDT received on leg 1 (WHSK_FIRST); no mid-price estimate.
    sizeUsdt: Number(fromUnits(legs.direction === "USDT_FIRST" ? legs.amountIn : legs.midAmount, decimals)),
    netProfitUsdt: legs.direction === "USDT_FIRST"
      ? Number(fromUnits(netProfit, decimals))
      : Number(fromUnits(netProfit, decimals)) * usdtPerWhsk,
    profitable: netProfit > 0n,
  };
}

/** Geometric size grid between min and max (inclusive), `steps` points, as base units. */
export function geometricGrid(min: bigint, max: bigint, steps: number): bigint[] {
  if (min <= 0n || max < min) throw new Error("invalid grid bounds");
  if (steps < 2 || min === max) return [min];
  const lo = Number(min);
  const hi = Number(max);
  const out = new Set<bigint>();
  for (let i = 0; i < steps; i++) {
    const v = i === steps - 1 ? max : BigInt(Math.floor(lo * (hi / lo) ** (i / (steps - 1))));
    out.add(v < min ? min : v > max ? max : v);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Best by absolute net profit (ties -> smaller size). */
export function bestLoop<T extends LoopEdge>(edges: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const e of edges) {
    if (!best || e.netProfitUsdt > best.netProfitUsdt || (e.netProfitUsdt === best.netProfitUsdt && e.amountIn < best.amountIn)) best = e;
  }
  return best;
}
