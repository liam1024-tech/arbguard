/**
 * Pure cross-pool round-trip edge computation.
 *
 * Round trip (quote token = USDT, base token = WHSK):
 *   leg 1: USDT --(buy pool)--> WHSK      amountIn  -> baseOut
 *   leg 2: WHSK --(sell pool)--> USDT     baseOut   -> quoteOut
 *   gross profit = quoteOut - amountIn   (pool fees + price impact already in the quotes)
 *   net profit   = gross - gas cost (converted to USDT)
 */
import type { FeeTier } from "../config/addresses.js";
import { edgeBps, fromUnits } from "./math.js";

export interface RoundTripLegs {
  readonly buyFee: FeeTier;
  readonly sellFee: FeeTier;
  /** USDT spent on leg 1 (base units). */
  readonly amountIn: bigint;
  /** WHSK received on leg 1 == WHSK sold on leg 2 (base units). */
  readonly baseOut: bigint;
  /** USDT received on leg 2 (base units). */
  readonly quoteOut: bigint;
  /** Sum of quoter gas estimates for both legs (gas units). */
  readonly gasEstimate: bigint;
}

export interface CrossPoolEdge {
  readonly buyFee: FeeTier;
  readonly sellFee: FeeTier;
  readonly amountIn: bigint;
  readonly baseOut: bigint;
  readonly quoteOut: bigint;
  /** quoteOut - amountIn (USDT base units). Fees and price impact included. */
  readonly grossProfit: bigint;
  /** grossProfit - gasCostQuote. */
  readonly netProfit: bigint;
  readonly gasCostQuote: bigint;
  readonly grossBps: number;
  readonly netBps: number;
  /** Human-readable USDT strings. */
  readonly grossProfitHuman: string;
  readonly netProfitHuman: string;
  readonly profitable: boolean;
}

export function computeCrossPoolEdge(
  legs: RoundTripLegs,
  quoteDecimals: number,
  gasCostQuote: bigint = 0n,
): CrossPoolEdge {
  if (legs.amountIn <= 0n) throw new Error("amountIn must be positive");
  if (legs.buyFee === legs.sellFee) throw new Error("buy and sell pools must differ");
  const grossProfit = legs.quoteOut - legs.amountIn;
  const netProfit = grossProfit - gasCostQuote;
  return {
    buyFee: legs.buyFee,
    sellFee: legs.sellFee,
    amountIn: legs.amountIn,
    baseOut: legs.baseOut,
    quoteOut: legs.quoteOut,
    grossProfit,
    netProfit,
    gasCostQuote,
    grossBps: edgeBps(legs.amountIn, legs.quoteOut),
    netBps: edgeBps(legs.amountIn, legs.amountIn + netProfit),
    grossProfitHuman: fromUnits(grossProfit, quoteDecimals),
    netProfitHuman: fromUnits(netProfit, quoteDecimals),
    profitable: netProfit > 0n,
  };
}

/** Pick the better of the two directions (or undefined if list is empty). */
export function bestEdge(edges: readonly CrossPoolEdge[]): CrossPoolEdge | undefined {
  let best: CrossPoolEdge | undefined;
  for (const e of edges) if (!best || e.netProfit > best.netProfit) best = e;
  return best;
}
