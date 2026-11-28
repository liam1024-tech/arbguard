import { describe, expect, it } from "vitest";
import {
  breakEvenSpreadBps,
  edgeBps,
  feeTierToBps,
  fromUnits,
  gasCostInQuote,
  priceSpreadBps,
  sqrtPriceX96ToInversePrice,
  sqrtPriceX96ToPrice,
  summarize,
  toUnits,
  Q96,
} from "../src/lib/math.js";
import { SLOT0_FIXTURE } from "./fixtures/market.js";

describe("toUnits / fromUnits (18-decimal USDT and WHSK)", () => {
  it("parses whole and fractional amounts exactly at 18 decimals", () => {
    expect(toUnits("1", 18)).toBe(10n ** 18n);
    expect(toUnits("0.000000000000000001", 18)).toBe(1n);
    expect(toUnits("1234.5", 18)).toBe(1_234_500_000_000_000_000_000n);
    expect(toUnits(100, 18)).toBe(100n * 10n ** 18n);
  });

  it("supports 6 decimals too (guards against assuming USDT = 6)", () => {
    expect(toUnits("1", 6)).toBe(1_000_000n);
    expect(toUnits("1", 18)).not.toBe(toUnits("1", 6));
  });

  it("rejects too many decimals and garbage", () => {
    expect(() => toUnits("0.0000001", 6)).toThrow();
    expect(() => toUnits("abc", 18)).toThrow();
    expect(() => toUnits("1e5", 18)).toThrow();
  });

  it("round-trips through fromUnits", () => {
    for (const v of ["0", "1", "0.5", "1000000", "3.141592653589793238"]) {
      expect(fromUnits(toUnits(v, 18), 18)).toBe(v);
    }
    expect(fromUnits(-1_500_000_000_000_000_000n, 18)).toBe("-1.5");
  });
});

describe("sqrtPriceX96 conversions", () => {
  it("sqrtPriceX96 = 2^96 means price 1 for equal decimals", () => {
    expect(sqrtPriceX96ToPrice(Q96, 18, 18)).toBeCloseTo(1, 12);
  });

  it("applies decimal adjustment", () => {
    // raw price 1 with token0 6 dec, token1 18 dec -> 1e-12 human
    expect(sqrtPriceX96ToPrice(Q96, 18, 6)).toBeCloseTo(1e12, 0);
  });

  it("fixture pools give WHSK prices in USDT consistent with ticks", () => {
    const p500 = sqrtPriceX96ToInversePrice(SLOT0_FIXTURE[500].sqrtPriceX96, 18, 18);
    const p3000 = sqrtPriceX96ToInversePrice(SLOT0_FIXTURE[3000].sqrtPriceX96, 18, 18);
    // price(token1 per token0) lies in [1.0001^tick, 1.0001^(tick+1)) since tick is floored
    for (const [p, tick] of [
      [p500, SLOT0_FIXTURE[500].tick],
      [p3000, SLOT0_FIXTURE[3000].tick],
    ] as const) {
      expect(1 / p).toBeGreaterThanOrEqual(1.0001 ** tick);
      expect(1 / p).toBeLessThan(1.0001 ** (tick + 1));
    }
    expect(p500).toBeGreaterThan(70);
    expect(p3000).toBeLessThan(60);
  });
});

describe("bps helpers", () => {
  it("edgeBps is signed and exact to 1e-4 bps", () => {
    expect(edgeBps(10_000n, 10_001n)).toBe(1);
    expect(edgeBps(10n ** 18n, 10n ** 18n)).toBe(0);
    expect(edgeBps(10n * 10n ** 18n, 9_965n * 10n ** 15n)).toBe(-35);
    expect(() => edgeBps(0n, 1n)).toThrow();
  });

  it("priceSpreadBps is symmetric", () => {
    expect(priceSpreadBps(100, 101)).toBeCloseTo(100, 8);
    expect(priceSpreadBps(101, 100)).toBeCloseTo(100, 8);
  });

  it("fee tier conversions and break-even", () => {
    expect(feeTierToBps(500)).toBe(5);
    expect(feeTierToBps(3000)).toBe(30);
    // 1/((1-0.0005)(1-0.003)) - 1 ~= 35.1 bps
    expect(breakEvenSpreadBps(500, 3000)).toBeCloseTo(35.12, 1);
  });
});

describe("gasCostInQuote", () => {
  it("converts native wei cost to 18-decimal USDT units", () => {
    // 200k gas * 1 gwei = 2e14 wei = 0.0002 HSK; at 50 USDT/HSK = 0.01 USDT
    expect(gasCostInQuote(200_000n, 10n ** 9n, 50, 18)).toBe(10n ** 16n);
  });
  it("handles 6-decimal quote tokens", () => {
    expect(gasCostInQuote(200_000n, 10n ** 9n, 50, 6)).toBe(10_000n);
  });
  it("is zero when gas price is zero", () => {
    expect(gasCostInQuote(200_000n, 0n, 50, 18)).toBe(0n);
  });
});

describe("summarize", () => {
  it("computes order statistics", () => {
    const s = summarize([3, 1, 2, 4]);
    expect(s).toMatchObject({ count: 4, min: 1, median: 2.5, mean: 2.5, max: 4 });
    expect(s.stddev).toBeCloseTo(Math.sqrt(1.25), 10);
  });
  it("handles empty input", () => {
    expect(summarize([]).count).toBe(0);
  });
});
