import { describe, expect, it } from "vitest";
import { PnlTracker, portfolioValueUsdt } from "../src/agent/pnl.js";

const E18 = 10n ** 18n;
const T = Date.parse("2026-11-28T12:00:00Z");

describe("PnlTracker", () => {
  it("values the portfolio in USDT and HSK", () => {
    expect(portfolioValueUsdt({ hsk: E18, whsk: E18 / 2n, usdt: 10n * E18 }, 66)).toBeCloseTo(109, 9);
  });

  it("realized loop profit with no price move -> unrealized ~0", () => {
    const p = new PnlTracker({ hsk: E18, whsk: 0n, usdt: 0n }, 66);
    // loop: +0.2 WHSK net of gas
    p.record({ ts: "2026-11-28T12:00:00Z", profitUsdt: 0.2 * 66, profitHsk: 0.2 });
    const s = p.snapshot({ hsk: 5n * 10n ** 17n, whsk: 7n * 10n ** 17n, usdt: 0n }, 66, T);
    expect(s.realizedHsk).toBeCloseTo(0.2, 9);
    expect(s.realizedUsdt).toBeCloseTo(13.2, 9);
    expect(s.totalHsk).toBeCloseTo(0.2, 9);
    expect(s.unrealizedUsdt).toBeCloseTo(0, 9);
    expect(s.unrealizedHsk).toBeCloseTo(0, 9);
    expect(s.dailyLossUsdt).toBe(0);
  });

  it("price drift shows up as unrealized (USDT terms) but not in HSK terms for an all-HSK book", () => {
    const p = new PnlTracker({ hsk: E18, whsk: 0n, usdt: 0n }, 66);
    const s = p.snapshot({ hsk: E18, whsk: 0n, usdt: 0n }, 60, T);
    expect(s.unrealizedUsdt).toBeCloseTo(-6, 9);
    expect(s.unrealizedHsk).toBeCloseTo(0, 9);
  });

  it("held USDT inventory is marked to market", () => {
    const p = new PnlTracker({ hsk: E18, whsk: 0n, usdt: 0n }, 66);
    // sold 0.5 WHSK for 39 USDT, leg2 pending; mid falls to 50 -> USDT holding gains in HSK terms
    const s = p.snapshot({ hsk: 5n * 10n ** 17n, whsk: 0n, usdt: 39n * E18 }, 50, T);
    expect(s.valueUsdt).toBeCloseTo(64, 9);
    expect(s.unrealizedHsk).toBeCloseTo(64 / 50 - 1, 9);
  });

  it("daily loss counts only today's net realized losses, including restored entries", () => {
    const p = new PnlTracker({ hsk: E18, whsk: 0n, usdt: 0n }, 66);
    p.record({ ts: "2026-11-27T23:59:59Z", profitUsdt: -100, profitHsk: -1.5, prior: true });
    p.record({ ts: "2026-11-28T01:00:00Z", profitUsdt: -3, profitHsk: -0.05, prior: true });
    p.record({ ts: "2026-11-28T02:00:00Z", profitUsdt: 1, profitHsk: 0.015 });
    expect(p.dailyLossUsdt(T)).toBeCloseTo(2, 9);
    expect(p.tradesOn(T)).toBe(2);
    expect(p.sessionRealized().usdt).toBeCloseTo(1, 9); // prior entries excluded from session
    p.record({ ts: "2026-11-28T03:00:00Z", profitUsdt: 5, profitHsk: 0.07 });
    expect(p.dailyLossUsdt(T)).toBe(0);
  });

  it("rejects non-finite entries and bad start mid", () => {
    const p = new PnlTracker({ hsk: 0n, whsk: 0n, usdt: 0n }, 1);
    expect(() => p.record({ ts: "2026-11-28T00:00:00Z", profitUsdt: NaN, profitHsk: 0 })).toThrow();
    expect(() => new PnlTracker({ hsk: 0n, whsk: 0n, usdt: 0n }, 0)).toThrow();
  });
});
