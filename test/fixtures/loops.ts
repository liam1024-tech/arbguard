import type { FeeTier } from "../../src/config/addresses.js";
import { TOKENS } from "../../src/config/addresses.js";
import { computeLoopEdge, type LoopDirection } from "../../src/lib/loop.js";
import { toUnits } from "../../src/lib/math.js";
import type { LoopQuote, LoopSnapshot, SizeSearch } from "../../src/watcher/loops.js";
import type { Quote } from "../../src/watcher/quotes.js";

export const MID = 66; // USDT per WHSK (avg)

export function makeLoopQuote(
  direction: LoopDirection,
  amountIn: string,
  /** Output multiplier vs input (1.4 = +40%). */
  ratio: number,
  opts: { gasStart?: bigint; firstFee?: FeeTier; secondFee?: FeeTier; mid?: number } = {},
): LoopQuote {
  const firstFee = opts.firstFee ?? (direction === "WHSK_FIRST" ? 500 : 3000);
  const secondFee = opts.secondFee ?? (firstFee === 500 ? 3000 : 500);
  const mid = opts.mid ?? MID;
  const ai = toUnits(amountIn, 18);
  const ao = (ai * BigInt(Math.round(ratio * 1e6))) / 1_000_000n;
  const midAmt = direction === "WHSK_FIRST" ? ai * 78n : ai / 54n;
  const [d1, d2] = direction === "USDT_FIRST" ? (["USDT->WHSK", "WHSK->USDT"] as const) : (["WHSK->USDT", "USDT->WHSK"] as const);
  const leg = (d: Quote["direction"], fee: FeeTier, i: bigint, o: bigint): Quote => ({
    fee,
    direction: d,
    tokenIn: d === "USDT->WHSK" ? TOKENS.USDT.address : TOKENS.WHSK.address,
    tokenOut: d === "USDT->WHSK" ? TOKENS.WHSK.address : TOKENS.USDT.address,
    amountIn: i,
    amountOut: o,
    sqrtPriceX96After: 1n,
    initializedTicksCrossed: 0,
    gasEstimate: 80_000n,
  });
  const edge = computeLoopEdge(
    { direction, firstFee, secondFee, amountIn: ai, midAmount: midAmt, amountOut: ao, gasEstimate: 300_000n, ticksCrossed: 0 },
    opts.gasStart ?? 0n,
    mid,
  );
  return { edge, legs: [leg(d1, firstFee, ai, midAmt), leg(d2, secondFee, midAmt, ao)] };
}

export function makeSearch(direction: LoopDirection, quotes: LoopQuote[]): SizeSearch {
  const best = quotes.reduce<LoopQuote | undefined>((b, q) => (!b || q.edge.netProfitUsdt > b.edge.netProfitUsdt ? q : b), undefined);
  return {
    direction,
    firstFee: quotes[0]?.edge.firstFee ?? 500,
    secondFee: quotes[0]?.edge.secondFee ?? 3000,
    evaluated: quotes,
    best,
    errors: [],
  };
}

export function makeSnapshot(searches: SizeSearch[], block = 100n): LoopSnapshot {
  return {
    timestamp: "2026-11-28T00:00:00.000Z",
    blockNumber: block,
    gasPriceWei: 1_000_000_000n,
    pools: [
      { fee: 500, address: "0x0000000000000000000000000000000000000500", sqrtPriceX96: 1n, tick: 0, liquidity: 1n, midPriceUsdtPerWhsk: 78 },
      { fee: 3000, address: "0x0000000000000000000000000000000000003000", sqrtPriceX96: 1n, tick: 0, liquidity: 1n, midPriceUsdtPerWhsk: 54 },
    ],
    midSpreadBps: 4400,
    cheapFee: 3000,
    richFee: 500,
    usdtPerWhsk: MID,
    searches,
  };
}
