import { describe, expect, it } from "vitest";
import { bestEdge, computeCrossPoolEdge } from "../src/lib/edge.js";
import { LOSING_LEGS, PROFITABLE_LEGS } from "./fixtures/market.js";

describe("computeCrossPoolEdge", () => {
  it("computes gross/net profit and bps for a profitable round trip", () => {
    const gas = 5n * 10n ** 16n; // 0.05 USDT
    const e = computeCrossPoolEdge(PROFITABLE_LEGS, 18, gas);
    expect(e.grossProfit).toBe(43_500_000_000_000_000_000n);
    expect(e.grossProfitHuman).toBe("43.5");
    expect(e.grossBps).toBe(4350);
    expect(e.netProfit).toBe(43_450_000_000_000_000_000n);
    expect(e.netProfitHuman).toBe("43.45");
    expect(e.netBps).toBe(4345);
    expect(e.profitable).toBe(true);
  });

  it("flags a fee-eaten round trip as unprofitable", () => {
    const e = computeCrossPoolEdge(LOSING_LEGS, 18);
    expect(e.grossBps).toBe(-35);
    expect(e.grossProfitHuman).toBe("-0.035");
    expect(e.profitable).toBe(false);
  });

  it("gas can flip a marginal trade to unprofitable", () => {
    const legs = { ...LOSING_LEGS, quoteOut: LOSING_LEGS.amountIn + 1000n };
    expect(computeCrossPoolEdge(legs, 18).profitable).toBe(true);
    expect(computeCrossPoolEdge(legs, 18, 1001n).profitable).toBe(false);
  });

  it("decimals only affect human strings, not bps", () => {
    const e18 = computeCrossPoolEdge(PROFITABLE_LEGS, 18);
    const e6 = computeCrossPoolEdge(
      { ...PROFITABLE_LEGS, amountIn: 100_000_000n, quoteOut: 143_500_000n },
      6,
    );
    expect(e6.grossBps).toBe(e18.grossBps);
    expect(e6.grossProfitHuman).toBe(e18.grossProfitHuman);
  });

  it("rejects invalid input", () => {
    expect(() => computeCrossPoolEdge({ ...PROFITABLE_LEGS, amountIn: 0n }, 18)).toThrow();
    expect(() => computeCrossPoolEdge({ ...PROFITABLE_LEGS, sellFee: 3000 }, 18)).toThrow();
  });

  it("bestEdge picks the highest net profit", () => {
    const a = computeCrossPoolEdge(PROFITABLE_LEGS, 18);
    const b = computeCrossPoolEdge(LOSING_LEGS, 18);
    expect(bestEdge([b, a])).toBe(a);
    expect(bestEdge([])).toBeUndefined();
  });
});
