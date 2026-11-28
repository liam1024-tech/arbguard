/**
 * Pure, deterministic math helpers. No I/O. All on-chain amounts are bigint base units.
 * Both WHSK and USDT use 18 decimals on HSK testnet, but nothing here assumes that:
 * every function takes explicit decimals so a 6-decimal USDT would also work.
 */

export const Q96 = 2n ** 96n;
export const BPS_DENOMINATOR = 10_000n;

/** Parse a human decimal string ("12.5") into base units, exact (no float). */
export function toUnits(value: string | number, decimals: number): bigint {
  const str = typeof value === "number" ? numberToPlainString(value) : value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) throw new Error(`Invalid decimal amount: "${value}"`);
  const negative = str.startsWith("-");
  const [intPart = "0", fracRaw = ""] = str.replace("-", "").split(".");
  if (fracRaw.length > decimals && /[1-9]/.test(fracRaw.slice(decimals))) {
    throw new Error(`Amount "${value}" has more than ${decimals} decimals`);
  }
  const frac = fracRaw.slice(0, decimals).padEnd(decimals, "0");
  const units = BigInt(intPart) * 10n ** BigInt(decimals) + (decimals > 0 ? BigInt(frac) : 0n);
  return negative ? -units : units;
}

/** Format base units into an exact human decimal string (trailing zeros trimmed). */
export function fromUnits(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const int = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

/** Lossy conversion to JS number, for display/statistics only. */
export function unitsToNumber(units: bigint, decimals: number): number {
  return Number(fromUnits(units, decimals));
}

function numberToPlainString(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Non-finite amount: ${n}`);
  // Avoid exponent notation for small/large numbers.
  return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
}

/**
 * Uniswap V3 slot0 sqrtPriceX96 -> price of token0 denominated in token1 (human units),
 * i.e. how many token1 one whole token0 buys, adjusting for decimals.
 */
export function sqrtPriceX96ToPrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  if (sqrtPriceX96 <= 0n) throw new Error("sqrtPriceX96 must be positive");
  // Scale to keep precision: price = sqrtP^2 / 2^192 * 10^(d0-d1)
  const SCALE = 10n ** 36n;
  const raw = (sqrtPriceX96 * sqrtPriceX96 * SCALE) / (Q96 * Q96);
  return (Number(raw) / 1e36) * 10 ** (decimals0 - decimals1);
}

/** Price of token1 denominated in token0 (inverse of sqrtPriceX96ToPrice). */
export function sqrtPriceX96ToInversePrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  return 1 / sqrtPriceX96ToPrice(sqrtPriceX96, decimals0, decimals1);
}

/** Signed basis points of (out - in) / in, computed in bigint then converted. Precision: 1e-4 bps. */
export function edgeBps(amountIn: bigint, amountOut: bigint): number {
  if (amountIn <= 0n) throw new Error("amountIn must be positive");
  const scaled = ((amountOut - amountIn) * BPS_DENOMINATOR * 10_000n) / amountIn;
  return Number(scaled) / 10_000;
}

/** Relative spread between two prices in bps: (high/low - 1) * 1e4. Always >= 0. */
export function priceSpreadBps(priceA: number, priceB: number): number {
  if (priceA <= 0 || priceB <= 0) throw new Error("prices must be positive");
  const hi = Math.max(priceA, priceB);
  const lo = Math.min(priceA, priceB);
  return (hi / lo - 1) * 10_000;
}

/** Uniswap V3 fee tier (hundredths of a bip) -> bps. 500 -> 5, 3000 -> 30. */
export function feeTierToBps(fee: number): number {
  return fee / 100;
}

/**
 * Minimum mid-price spread (bps) a round trip through two pools must exceed to break even
 * on LP fees alone (ignoring price impact and gas): 1 - (1-f1)(1-f2).
 */
export function breakEvenSpreadBps(feeA: number, feeB: number): number {
  const fa = feeA / 1_000_000;
  const fb = feeB / 1_000_000;
  const keep = (1 - fa) * (1 - fb);
  return (1 / keep - 1) * 10_000;
}

/** Native gas cost (wei) converted into quote-token base units via a human price (quote per native). */
export function gasCostInQuote(
  gasUnits: bigint,
  gasPriceWei: bigint,
  quotePerNative: number,
  quoteDecimals: number,
): bigint {
  const costWei = gasUnits * gasPriceWei;
  if (costWei === 0n || quotePerNative === 0) return 0n;
  // quotePerNative as a fixed-point with 18 decimals.
  const PRICE_DECIMALS = 18;
  const priceFixed = toUnits(quotePerNative.toFixed(PRICE_DECIMALS), PRICE_DECIMALS);
  // costWei (18 dec native) * price (18 dec) -> quote units
  return (costWei * priceFixed * 10n ** BigInt(quoteDecimals)) / (10n ** 18n * 10n ** BigInt(PRICE_DECIMALS));
}

export interface SummaryStats {
  readonly count: number;
  readonly min: number;
  readonly median: number;
  readonly mean: number;
  readonly max: number;
  readonly stddev: number;
}

export function summarize(values: readonly number[]): SummaryStats {
  if (values.length === 0) return { count: 0, min: NaN, median: NaN, mean: NaN, max: NaN, stddev: NaN };
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const mean = sorted.reduce((s, v) => s + v, 0) / n;
  const variance = sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  return { count: n, min: sorted[0]!, median, mean, max: sorted[n - 1]!, stddev: Math.sqrt(variance) };
}
