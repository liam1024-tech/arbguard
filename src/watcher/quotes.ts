/**
 * Read-only market data: QuoterV2 quotes and pool state for WHSK/USDT on HSKSwap testnet.
 * Every read in one snapshot is pinned to the same block number for consistency.
 */
import type { Address, Chain, HttpTransport, PublicClient } from "viem";
import { ADDRESSES, FEE_TIERS, POOLS, TOKENS, type FeeTier, type TokenInfo } from "../config/addresses.js";
import { poolAbi, quoterV2Abi } from "../config/abis.js";
import { computeCrossPoolEdge, bestEdge, type CrossPoolEdge } from "../lib/edge.js";
import { gasCostInQuote, priceSpreadBps, sqrtPriceX96ToInversePrice, toUnits } from "../lib/math.js";

export type Client = PublicClient<HttpTransport, Chain>;
export type Direction = "USDT->WHSK" | "WHSK->USDT";

export interface Quote {
  readonly fee: FeeTier;
  readonly direction: Direction;
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly sqrtPriceX96After: bigint;
  readonly initializedTicksCrossed: number;
  readonly gasEstimate: bigint;
}

export interface PoolState {
  readonly fee: FeeTier;
  readonly address: Address;
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  readonly liquidity: bigint;
  /** Mid price: USDT per 1 WHSK (human units). */
  readonly midPriceUsdtPerWhsk: number;
}

export interface SizeResult {
  /** Trade size in USDT (human string, e.g. "100"). */
  readonly sizeUsdt: string;
  readonly amountInUsdt: bigint;
  /** Single-leg buys: USDT -> WHSK on each tier for amountInUsdt. */
  readonly buys: readonly Quote[];
  /** Single-leg sells: WHSK -> USDT on each tier, for the WHSK amount bought on the *other* tier. */
  readonly sells: readonly Quote[];
  /** Both round-trip directions (buy on A, sell on B). */
  readonly edges: readonly CrossPoolEdge[];
  readonly best: CrossPoolEdge | undefined;
}

export interface MarketSnapshot {
  readonly timestamp: string;
  readonly blockNumber: bigint;
  readonly gasPriceWei: bigint;
  readonly pools: readonly PoolState[];
  /** Mid-price spread between the two pools, bps (no fees, no impact). */
  readonly midSpreadBps: number;
  /** Tier where WHSK is cheaper (buy side) by mid price. */
  readonly cheapFee: FeeTier;
  readonly richFee: FeeTier;
  readonly sizes: readonly SizeResult[];
}

export interface QuoteOptions {
  readonly blockNumber?: bigint;
}

function tokensFor(direction: Direction): { tokenIn: TokenInfo; tokenOut: TokenInfo } {
  return direction === "USDT->WHSK"
    ? { tokenIn: TOKENS.USDT, tokenOut: TOKENS.WHSK }
    : { tokenIn: TOKENS.WHSK, tokenOut: TOKENS.USDT };
}

/** QuoterV2.quoteExactInputSingle via eth_call (no state change, no gas spent). */
export async function quoteExactInputSingle(
  client: Client,
  direction: Direction,
  fee: FeeTier,
  amountIn: bigint,
  opts: QuoteOptions = {},
): Promise<Quote> {
  const { tokenIn, tokenOut } = tokensFor(direction);
  const { result } = await client.simulateContract({
    address: ADDRESSES.quoterV2,
    abi: quoterV2Abi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn, fee, sqrtPriceLimitX96: 0n }],
    ...(opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {}),
  });
  const [amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate] = result;
  return {
    fee,
    direction,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
    amountIn,
    amountOut,
    sqrtPriceX96After,
    initializedTicksCrossed,
    gasEstimate,
  };
}

export async function getPoolState(client: Client, fee: FeeTier, opts: QuoteOptions = {}): Promise<PoolState> {
  const address = POOLS[fee];
  const bn = opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {};
  const [slot0, liquidity] = await Promise.all([
    client.readContract({ address, abi: poolAbi, functionName: "slot0", ...bn }),
    client.readContract({ address, abi: poolAbi, functionName: "liquidity", ...bn }),
  ]);
  const sqrtPriceX96 = slot0[0];
  return {
    fee,
    address,
    sqrtPriceX96,
    tick: slot0[1],
    liquidity,
    // token0 = USDT, token1 = WHSK -> inverse price = USDT per WHSK
    midPriceUsdtPerWhsk: sqrtPriceX96ToInversePrice(sqrtPriceX96, TOKENS.USDT.decimals, TOKENS.WHSK.decimals),
  };
}

export async function getPoolStates(client: Client, opts: QuoteOptions = {}): Promise<PoolState[]> {
  return Promise.all(FEE_TIERS.map((fee) => getPoolState(client, fee, opts)));
}

/**
 * Quote a full round trip for one USDT size, both directions:
 *   buy WHSK on tier A with `amountInUsdt`, then sell exactly that WHSK on tier B.
 */
export async function quoteRoundTrips(
  client: Client,
  sizeUsdt: string,
  opts: QuoteOptions & { gasPriceWei?: bigint; usdtPerHsk?: number } = {},
): Promise<SizeResult> {
  const amountInUsdt = toUnits(sizeUsdt, TOKENS.USDT.decimals);
  const [feeA, feeB] = FEE_TIERS as readonly [FeeTier, FeeTier];
  const buys = await Promise.all(
    FEE_TIERS.map((fee) => quoteExactInputSingle(client, "USDT->WHSK", fee, amountInUsdt, opts)),
  );
  const pairs: Array<[Quote, FeeTier]> = [
    [buys[0]!, feeB],
    [buys[1]!, feeA],
  ];
  const sells = await Promise.all(
    pairs.map(([buy, sellFee]) => quoteExactInputSingle(client, "WHSK->USDT", sellFee, buy.amountOut, opts)),
  );
  const edges = pairs.map(([buy, sellFee], i) => {
    const sell = sells[i]!;
    const gasEstimate = buy.gasEstimate + sell.gasEstimate;
    const gasCost =
      opts.gasPriceWei !== undefined && opts.usdtPerHsk !== undefined
        ? gasCostInQuote(gasEstimate, opts.gasPriceWei, opts.usdtPerHsk, TOKENS.USDT.decimals)
        : 0n;
    return computeCrossPoolEdge(
      { buyFee: buy.fee, sellFee, amountIn: amountInUsdt, baseOut: buy.amountOut, quoteOut: sell.amountOut, gasEstimate },
      TOKENS.USDT.decimals,
      gasCost,
    );
  });
  return { sizeUsdt, amountInUsdt, buys, sells, edges, best: bestEdge(edges) };
}

/** Simple quotes API: single-leg quotes for every tier/direction at one USDT size. */
export async function getQuotes(client: Client, sizeUsdt: string, opts: QuoteOptions = {}): Promise<Quote[]> {
  const r = await quoteRoundTrips(client, sizeUsdt, opts);
  return [...r.buys, ...r.sells];
}

/** One consistent snapshot of pools + round-trip edges for all sizes, pinned to the latest block. */
export async function getMarketSnapshot(client: Client, sizesUsdt: readonly string[]): Promise<MarketSnapshot> {
  const [blockNumber, gasPriceWei] = await Promise.all([client.getBlockNumber(), client.getGasPrice()]);
  const pools = await getPoolStates(client, { blockNumber });
  const [p0, p1] = pools as [PoolState, PoolState];
  const cheap = p0.midPriceUsdtPerWhsk <= p1.midPriceUsdtPerWhsk ? p0 : p1;
  const rich = cheap === p0 ? p1 : p0;
  // HSK ~= WHSK 1:1; use the average mid as a USDT/HSK gas conversion rate.
  const usdtPerHsk = (p0.midPriceUsdtPerWhsk + p1.midPriceUsdtPerWhsk) / 2;
  const sizes: SizeResult[] = [];
  for (const s of sizesUsdt) {
    sizes.push(await quoteRoundTrips(client, s, { blockNumber, gasPriceWei, usdtPerHsk }));
  }
  return {
    timestamp: new Date().toISOString(),
    blockNumber,
    gasPriceWei,
    pools,
    midSpreadBps: priceSpreadBps(p0.midPriceUsdtPerWhsk, p1.midPriceUsdtPerWhsk),
    cheapFee: cheap.fee,
    richFee: rich.fee,
    sizes,
  };
}
