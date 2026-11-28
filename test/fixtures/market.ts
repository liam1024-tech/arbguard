/**
 * Fixtures captured from HSK testnet (block ~36327465) plus synthetic quote values.
 * token0 = USDT (18 dec), token1 = WHSK (18 dec).
 */
export const SLOT0_FIXTURE = {
  500: { sqrtPriceX96: 8964842764232231706397415366n, tick: -43583, liquidity: 4357594644943231824550n },
  3000: { sqrtPriceX96: 10759517537637057066431178073n, tick: -39933, liquidity: 3231210257071971233662n },
} as const;

const E18 = 10n ** 18n;

/** Synthetic round-trip: buy on 3000 (cheap WHSK), sell on 500 (rich WHSK). */
export const PROFITABLE_LEGS = {
  buyFee: 3000,
  sellFee: 500,
  amountIn: 100n * E18, // 100 USDT
  baseOut: 1_840_000_000_000_000_000n, // 1.84 WHSK
  quoteOut: 143_500_000_000_000_000_000n, // 143.5 USDT
  gasEstimate: 250_000n,
} as const;

/** Synthetic loss-making round-trip (prices equal, fees eat the edge). */
export const LOSING_LEGS = {
  buyFee: 500,
  sellFee: 3000,
  amountIn: 10n * E18,
  baseOut: 127_000_000_000_000_000n,
  quoteOut: 9_965_000_000_000_000_000n, // 9.965 USDT -> -35 bps
  gasEstimate: 250_000n,
} as const;
