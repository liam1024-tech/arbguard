/**
 * Two-direction loop quoting + size search (read-only, eth_call via QuoterV2).
 *
 * For each direction the pool orientation follows mid prices:
 *   USDT_FIRST: buy WHSK on the cheap pool, sell it on the rich pool.
 *   WHSK_FIRST: sell WHSK on the rich pool, buy it back on the cheap pool (HSK-only wallets).
 * Size search: geometric grid within [min, max] then a ternary refinement around the best grid point,
 * maximising absolute net profit (USDT terms). All reads pinned to one block.
 */
import type { FeeTier } from "../config/addresses.js";
import { TOKENS } from "../config/addresses.js";
import { gasCostInQuote, priceSpreadBps, toUnits } from "../lib/math.js";
import { bestLoop, computeLoopEdge, geometricGrid, toStartToken, type LoopDirection, type LoopEdge } from "../lib/loop.js";
import { getPoolStates, quoteExactInputSingle, type Client, type PoolState, type Quote } from "./quotes.js";

/** Gas not covered by quoter estimates: 2x intrinsic 21k + 2 exact-amount approvals (~46k each). */
export const DEFAULT_EXTRA_GAS_UNITS = 2n * 21_000n + 2n * 46_000n;

export interface LoopQuote {
  readonly edge: LoopEdge;
  readonly legs: readonly [Quote, Quote];
}

export interface SizeSearch {
  readonly direction: LoopDirection;
  readonly firstFee: FeeTier;
  readonly secondFee: FeeTier;
  readonly evaluated: readonly LoopQuote[];
  readonly best: LoopQuote | undefined;
  readonly errors: readonly string[];
}

export interface LoopSnapshot {
  readonly timestamp: string;
  readonly blockNumber: bigint;
  readonly gasPriceWei: bigint;
  readonly pools: readonly PoolState[];
  readonly midSpreadBps: number;
  readonly cheapFee: FeeTier;
  readonly richFee: FeeTier;
  /** Average mid, USDT per WHSK (HSK ~= WHSK 1:1). */
  readonly usdtPerWhsk: number;
  readonly searches: readonly SizeSearch[];
}

export interface LoopQuoteOptions {
  readonly blockNumber?: bigint;
  readonly gasPriceWei: bigint;
  readonly usdtPerWhsk: number;
  readonly extraGasUnits?: bigint;
}

export interface SearchOptions extends LoopQuoteOptions {
  /** Bounds in USDT terms; converted to WHSK for WHSK_FIRST using usdtPerWhsk. */
  readonly minSizeUsdt: number;
  readonly maxSizeUsdt: number;
  readonly gridSteps?: number;
  readonly refineIterations?: number;
  /** Price used to convert USDT bounds to WHSK sizes (default usdtPerWhsk). Use the leg-1 pool mid. */
  readonly sizePriceUsdtPerWhsk?: number;
}

export interface LoopSnapshotOptions {
  readonly minSizeUsdt: number;
  readonly maxSizeUsdt: number;
  readonly directions?: readonly LoopDirection[];
  readonly gridSteps?: number;
  readonly refineIterations?: number;
  readonly extraGasUnits?: bigint;
}

/** Orientation implied by mid prices. */
export function orientation(direction: LoopDirection, cheapFee: FeeTier, richFee: FeeTier): [FeeTier, FeeTier] {
  return direction === "USDT_FIRST" ? [cheapFee, richFee] : [richFee, cheapFee];
}

export async function quoteLoop(
  client: Client,
  direction: LoopDirection,
  firstFee: FeeTier,
  secondFee: FeeTier,
  amountIn: bigint,
  opts: LoopQuoteOptions,
): Promise<LoopQuote> {
  const bn = opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {};
  const [d1, d2] = direction === "USDT_FIRST" ? (["USDT->WHSK", "WHSK->USDT"] as const) : (["WHSK->USDT", "USDT->WHSK"] as const);
  const q1 = await quoteExactInputSingle(client, d1, firstFee, amountIn, bn);
  const q2 = await quoteExactInputSingle(client, d2, secondFee, q1.amountOut, bn);
  const gasUnits = q1.gasEstimate + q2.gasEstimate + (opts.extraGasUnits ?? DEFAULT_EXTRA_GAS_UNITS);
  const gasUsdt = gasCostInQuote(gasUnits, opts.gasPriceWei, opts.usdtPerWhsk, TOKENS.USDT.decimals);
  const edge = computeLoopEdge(
    {
      direction,
      firstFee,
      secondFee,
      amountIn,
      midAmount: q1.amountOut,
      amountOut: q2.amountOut,
      gasEstimate: gasUnits,
      ticksCrossed: q1.initializedTicksCrossed + q2.initializedTicksCrossed,
    },
    toStartToken(gasUsdt, direction, opts.usdtPerWhsk),
    opts.usdtPerWhsk,
  );
  return { edge, legs: [q1, q2] };
}

function usdtToStartUnits(usdt: number, direction: LoopDirection, usdtPerWhsk: number): bigint {
  const human = direction === "USDT_FIRST" ? usdt : usdt / usdtPerWhsk;
  return toUnits(human.toFixed(12), 18);
}

export async function searchBestSize(
  client: Client,
  direction: LoopDirection,
  firstFee: FeeTier,
  secondFee: FeeTier,
  opts: SearchOptions,
): Promise<SizeSearch> {
  const evaluated: LoopQuote[] = [];
  const errors: string[] = [];
  const cache = new Map<bigint, LoopQuote | null>();
  const evalAt = async (amt: bigint): Promise<LoopQuote | null> => {
    if (cache.has(amt)) return cache.get(amt)!;
    try {
      const q = await quoteLoop(client, direction, firstFee, secondFee, amt, opts);
      cache.set(amt, q);
      evaluated.push(q);
      return q;
    } catch (e) {
      cache.set(amt, null);
      errors.push(`size ${amt}: ${(e as Error).message.split("\n")[0]}`);
      return null;
    }
  };
  const px = opts.sizePriceUsdtPerWhsk ?? opts.usdtPerWhsk;
  const min = usdtToStartUnits(opts.minSizeUsdt, direction, px);
  const max = usdtToStartUnits(Math.max(opts.maxSizeUsdt, opts.minSizeUsdt), direction, px);
  const grid = geometricGrid(min, max, opts.gridSteps ?? 7);
  const results = await Promise.all(grid.map(evalAt));
  const profit = (q: LoopQuote | null) => (q ? q.edge.netProfitUsdt : -Infinity);
  let bi = 0;
  results.forEach((r, i) => {
    if (profit(r) > profit(results[bi] ?? null)) bi = i;
  });
  // Ternary refinement between neighbours of the best grid point.
  let lo = grid[Math.max(0, bi - 1)]!;
  let hi = grid[Math.min(grid.length - 1, bi + 1)]!;
  for (let it = 0; it < (opts.refineIterations ?? 3) && hi - lo > 2n; it++) {
    const m1 = lo + (hi - lo) / 3n;
    const m2 = hi - (hi - lo) / 3n;
    const [a, b] = await Promise.all([evalAt(m1), evalAt(m2)]);
    if (profit(a) < profit(b)) lo = m1;
    else hi = m2;
  }
  evaluated.sort((x, y) => (x.edge.amountIn < y.edge.amountIn ? -1 : 1));
  const bestEdge = bestLoop(evaluated.map((q) => q.edge));
  return { direction, firstFee, secondFee, evaluated, best: evaluated.find((q) => q.edge === bestEdge), errors };
}

export async function getLoopSnapshot(client: Client, opts: LoopSnapshotOptions): Promise<LoopSnapshot> {
  const [blockNumber, gasPriceWei] = await Promise.all([client.getBlockNumber(), client.getGasPrice()]);
  const pools = await getPoolStates(client, { blockNumber });
  const [p0, p1] = pools as [PoolState, PoolState];
  const cheap = p0.midPriceUsdtPerWhsk <= p1.midPriceUsdtPerWhsk ? p0 : p1;
  const rich = cheap === p0 ? p1 : p0;
  const usdtPerWhsk = (p0.midPriceUsdtPerWhsk + p1.midPriceUsdtPerWhsk) / 2;
  const directions = opts.directions ?? (["WHSK_FIRST", "USDT_FIRST"] as const);
  const searches = await Promise.all(
    directions.map((d) => {
      const [f1, f2] = orientation(d, cheap.fee, rich.fee);
      return searchBestSize(client, d, f1, f2, {
        blockNumber,
        gasPriceWei,
        usdtPerWhsk,
        // WHSK_FIRST sells on the rich pool first: size the grid by that pool's price.
        sizePriceUsdtPerWhsk: d === "WHSK_FIRST" ? rich.midPriceUsdtPerWhsk : usdtPerWhsk,
        minSizeUsdt: opts.minSizeUsdt,
        maxSizeUsdt: opts.maxSizeUsdt,
        ...(opts.gridSteps !== undefined ? { gridSteps: opts.gridSteps } : {}),
        ...(opts.refineIterations !== undefined ? { refineIterations: opts.refineIterations } : {}),
        ...(opts.extraGasUnits !== undefined ? { extraGasUnits: opts.extraGasUnits } : {}),
      });
    }),
  );
  return {
    timestamp: new Date().toISOString(),
    blockNumber,
    gasPriceWei,
    pools,
    midSpreadBps: priceSpreadBps(p0.midPriceUsdtPerWhsk, p1.midPriceUsdtPerWhsk),
    cheapFee: cheap.fee,
    richFee: rich.fee,
    usdtPerWhsk,
    searches,
  };
}
