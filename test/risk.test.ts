import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrade,
  DEFAULT_RISK_CONFIG,
  HARD_LIMITS,
  minOutFor,
  RiskConfigStore,
  validateRiskPatch,
  type RiskState,
  type TradeProposal,
} from "../src/risk/index.js";
import type { RiskConfig } from "../src/agent/types.js";

const E18 = 10n ** 18n;
const NOW = 1_800_000_000_000;
const CFG: RiskConfig = { ...DEFAULT_RISK_CONFIG };

function proposal(over: Partial<TradeProposal> = {}): TradeProposal {
  // 0.5 WHSK -> 39 USDT -> 0.71 WHSK
  const exp1 = 39n * E18;
  const exp2 = 71n * 10n ** 16n;
  return {
    direction: "WHSK_FIRST",
    amountIn: 5n * 10n ** 17n,
    legs: [
      { expectedOut: exp1, minOut: minOutFor(exp1, 50) },
      { expectedOut: exp2, minOut: minOutFor(exp2, 50) },
    ],
    gasCostWei: 400_000n * 10n ** 9n,
    usdtPerWhskMax: 78,
    quoteTimestampMs: NOW - 1000,
    chainId: 133,
    ...over,
  };
}

function state(over: Partial<RiskState> = {}): RiskState {
  return {
    nowMs: NOW,
    balances: { hsk: 1n * E18, whsk: 0n, usdt: 0n },
    dailyLossUsdt: 0,
    sessionPnlUsdt: 0,
    tradesToday: 0,
    lastTradeAtMs: null,
    pendingInventory: false,
    ...over,
  };
}

const rules = (v: ReturnType<typeof checkTrade>) => v.violations.map((x) => x.rule);

describe("checkTrade", () => {
  it("approves a sane WHSK-first loop from HSK only and computes the wrap amount", () => {
    const v = checkTrade(proposal(), state(), CFG);
    expect(v.violations).toEqual([]);
    expect(v.approved).toBe(true);
    expect(v.wrapAmount).toBe(5n * 10n ** 17n);
    expect(v.sizeUsdt).toBeCloseTo(39, 6);
    expect(v.worstCaseLossUsdt).toBeCloseTo(0.0312, 6); // only gas (0.0004 HSK * 78): loop is profitable at minOut
  });

  it("kill switch blocks everything", () => {
    expect(rules(checkTrade(proposal(), state(), { ...CFG, killSwitch: true }))).toContain("KILL_SWITCH");
  });

  it("refuses non-testnet chain ids (mainnet 177)", () => {
    expect(rules(checkTrade(proposal({ chainId: 177 }), state(), CFG))).toContain("CHAIN");
  });

  it("max position is valued at the conservative price", () => {
    const v = checkTrade(proposal({ amountIn: 1n * E18 / 1n }), state({ balances: { hsk: 2n * E18, whsk: 0n, usdt: 0n } }), CFG);
    expect(rules(v)).toContain("MAX_POSITION"); // 1 WHSK * 78 = 78 > 50
  });

  it("daily loss limit and headroom", () => {
    expect(rules(checkTrade(proposal(), state({ dailyLossUsdt: 5 }), CFG))).toContain("DAILY_LOSS");
    // Worst case loss large: leg2 minOut far below amountIn (but within slippage cap of a bad quote).
    const exp2 = 4n * 10n ** 17n; // 0.4 WHSK back for 0.5 in -> 0.1 WHSK * 78 = 7.8 USDT loss
    const p = proposal({ legs: [proposal().legs[0], { expectedOut: exp2, minOut: minOutFor(exp2, 50) }] });
    expect(rules(checkTrade(p, state({ dailyLossUsdt: 0 }), CFG))).toContain("DAILY_LOSS_HEADROOM");
  });

  it("stop-loss triggers and asks to latch the kill switch", () => {
    const v = checkTrade(proposal(), state({ sessionPnlUsdt: -10 }), CFG);
    expect(rules(v)).toContain("STOP_LOSS");
    expect(v.stopLossTriggered).toBe(true);
  });

  it("slippage cap: minOut looser than the cap is rejected", () => {
    const p = proposal();
    const loose = { ...p.legs[0], minOut: minOutFor(p.legs[0].expectedOut, 51) };
    expect(rules(checkTrade({ ...p, legs: [loose, p.legs[1]] }, state(), CFG))).toContain("SLIPPAGE_CAP");
    // exactly at cap passes
    const exact = { ...p.legs[0], minOut: minOutFor(p.legs[0].expectedOut, 50) };
    expect(rules(checkTrade({ ...p, legs: [exact, p.legs[1]] }, state(), CFG))).not.toContain("SLIPPAGE_CAP");
  });

  it("cooldown and max trades per day", () => {
    expect(rules(checkTrade(proposal(), state({ lastTradeAtMs: NOW - 59_000 }), CFG))).toContain("COOLDOWN");
    expect(rules(checkTrade(proposal(), state({ lastTradeAtMs: NOW - 60_000 }), CFG))).not.toContain("COOLDOWN");
    expect(rules(checkTrade(proposal(), state({ tradesToday: 50 }), CFG))).toContain("MAX_TRADES");
  });

  it("stale or future-dated quotes are rejected", () => {
    expect(rules(checkTrade(proposal({ quoteTimestampMs: NOW - 31_000 }), state(), CFG))).toContain("STALE_QUOTE");
    expect(rules(checkTrade(proposal({ quoteTimestampMs: NOW + 60_000 }), state(), CFG))).toContain("STALE_QUOTE");
  });

  it("balance checks: start token and gas reserve after wrapping", () => {
    expect(rules(checkTrade(proposal(), state({ balances: { hsk: 4n * 10n ** 17n, whsk: 0n, usdt: 0n } }), CFG))).toContain("BALANCE_START");
    // 0.52 HSK: can wrap 0.5 but leaves 0.02 < 0.05 reserve
    expect(rules(checkTrade(proposal(), state({ balances: { hsk: 52n * 10n ** 16n, whsk: 0n, usdt: 0n } }), CFG))).toContain("BALANCE_GAS");
    // Using existing WHSK, no wrap needed
    const v = checkTrade(proposal(), state({ balances: { hsk: 6n * 10n ** 16n, whsk: 1n * E18, usdt: 0n } }), CFG);
    expect(v.approved).toBe(true);
    expect(v.wrapAmount).toBe(0n);
    // USDT-first with no USDT
    const u = proposal({ direction: "USDT_FIRST", amountIn: 10n * E18 });
    expect(rules(checkTrade(u, state(), CFG))).toContain("BALANCE_START");
  });

  it("pending inventory blocks new loops", () => {
    expect(rules(checkTrade(proposal(), state({ pendingInventory: true }), CFG))).toContain("PENDING_INVENTORY");
  });

  describe("adversarial inputs", () => {
    const bad: Array<[string, Partial<TradeProposal>]> = [
      ["zero amount", { amountIn: 0n }],
      ["negative amount", { amountIn: -1n }],
      ["number amount", { amountIn: 5 as unknown as bigint }],
      ["one leg", { legs: [proposal().legs[0]] as unknown as TradeProposal["legs"] }],
      ["minOut > expected", { legs: [{ expectedOut: 1n, minOut: 2n }, proposal().legs[1]] }],
      ["zero minOut", { legs: [{ expectedOut: 1n, minOut: 0n }, proposal().legs[1]] }],
      ["NaN price", { usdtPerWhskMax: NaN }],
      ["negative price", { usdtPerWhskMax: -1 }],
      ["negative gas", { gasCostWei: -1n }],
      ["bad direction", { direction: "HSK_FIRST" as unknown as TradeProposal["direction"] }],
      ["NaN timestamp", { quoteTimestampMs: NaN }],
    ];
    for (const [name, over] of bad) {
      it(`rejects ${name}`, () => {
        const v = checkTrade(proposal(over), state(), CFG);
        expect(v.approved).toBe(false);
        expect(rules(v)).toContain("INVALID_INPUT");
      });
    }
    it("rejects NaN risk state (cannot bypass loss limits with NaN)", () => {
      expect(checkTrade(proposal(), state({ dailyLossUsdt: NaN }), CFG).approved).toBe(false);
      expect(checkTrade(proposal(), state({ sessionPnlUsdt: NaN }), CFG).approved).toBe(false);
    });
    it("rejects negative balances", () => {
      expect(checkTrade(proposal(), state({ balances: { hsk: -1n, whsk: 0n, usdt: 0n } }), CFG).approved).toBe(false);
    });
    it("cannot hide size by claiming a tiny WHSK price below the real one: price is part of proposal and validated > 0 only", () => {
      // Guard uses the price it is given; the controller passes the MAX mid. Document via test:
      const v = checkTrade(proposal({ amountIn: 2n * E18 }), state({ balances: { hsk: 3n * E18, whsk: 0n, usdt: 0n } }), CFG);
      expect(rules(v)).toContain("MAX_POSITION");
    });
  });
});

describe("validateRiskPatch", () => {
  const ok = (p: unknown, who = "dashboard", cur = CFG) => validateRiskPatch(p, cur, who);

  it("accepts in-range values", () => {
    const r = ok({ maxPositionUsdt: 100, cooldownSec: 30 });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ maxPositionUsdt: 100, cooldownSec: 30 });
  });

  it("enforces hard ceilings and floors for every field", () => {
    for (const [k, b] of Object.entries(HARD_LIMITS)) {
      expect(ok({ [k]: b.max + 1 }).ok, `${k} above max`).toBe(false);
      expect(ok({ [k]: b.min - 1 }).ok, `${k} below min`).toBe(false);
    }
    expect(ok({ maxPositionUsdt: 0 }).ok).toBe(false); // exclusive min
  });

  it("rejects wrong types, NaN, Infinity, numeric strings, exponent abuse", () => {
    for (const v of [NaN, Infinity, -Infinity, "10", "1e9", null, {}, [], true]) {
      expect(ok({ maxPositionUsdt: v }).ok, String(v)).toBe(false);
    }
    expect(ok({ maxPositionUsdt: 1e9 }).ok).toBe(false);
    expect(ok({ maxTradesPerDay: 10.5 }).ok).toBe(false);
    expect(ok({ killSwitch: "false" }).ok).toBe(false);
  });

  it("rejects unknown keys and prototype pollution", () => {
    expect(ok({ maxPositionUsdt: 10, bogus: 1 }).ok).toBe(false);
    expect(ok(JSON.parse('{"__proto__": {"killSwitch": false}}')).ok).toBe(false);
    expect(ok({ constructor: 1 }).ok).toBe(false);
    expect(({} as Record<string, unknown>).killSwitch).toBeUndefined();
  });

  it("rejects non-objects, arrays, class instances, accessors", () => {
    for (const p of [null, undefined, 5, "x", [1], new Date()]) expect(ok(p).ok).toBe(false);
    const withGetter = {};
    Object.defineProperty(withGetter, "maxPositionUsdt", { get: () => 10, enumerable: true });
    expect(ok(withGetter).ok).toBe(false);
  });

  it("is all-or-nothing", () => {
    const r = ok({ maxPositionUsdt: 10, slippageCapBps: 9999 });
    expect(r.ok).toBe(false);
    expect(r.value).toBeUndefined();
  });

  it("chat may engage but not release the kill switch", () => {
    const on = { ...CFG, killSwitch: true };
    expect(ok({ killSwitch: true }, "chat:alice").ok).toBe(true);
    expect(ok({ killSwitch: false }, "chat:alice", on).ok).toBe(false);
    expect(ok({ killSwitch: false }, "  Chat-bot", on).ok).toBe(false);
    expect(ok({ killSwitch: false }, "operator", on).ok).toBe(true);
  });

  it("cross-field: daily loss must not exceed stop-loss", () => {
    expect(ok({ maxDailyLossUsdt: 20 }).ok).toBe(false); // stopLoss default 10
    expect(ok({ maxDailyLossUsdt: 20, stopLossUsdt: 30 }).ok).toBe(true);
  });
});

describe("RiskConfigStore", () => {
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "risk-"));
    return { path: join(dir, "risk-config.json"), changesPath: join(dir, "changes.jsonl") };
  };
  const clock = () => new Date("2026-11-28T00:00:00Z");

  it("persists accepted changes, logs who/when for accepted and rejected attempts", () => {
    const p = tmp();
    const s = new RiskConfigStore({ ...p, now: clock });
    expect(s.set({ maxPositionUsdt: 20 }, "dashboard").ok).toBe(true);
    const r = s.set({ maxPositionUsdt: 1_000_000 }, "chat:mallory");
    expect(r.ok).toBe(false);
    expect(s.get().maxPositionUsdt).toBe(20);
    const file = JSON.parse(readFileSync(p.path, "utf8"));
    expect(file.config.maxPositionUsdt).toBe(20);
    expect(file.updatedBy).toBe("dashboard");
    const hist = s.history();
    expect(hist.map((h) => [h.who, h.ok])).toEqual([["dashboard", true], ["chat:mallory", false]]);
    expect(hist[0]!.ts).toBe("2026-11-28T00:00:00.000Z");
    // reload
    expect(new RiskConfigStore(p).get().maxPositionUsdt).toBe(20);
  });

  it("missing file -> defaults; tampered file over ceiling -> defaults with kill switch ON", () => {
    const p = tmp();
    expect(new RiskConfigStore(p).get()).toEqual(DEFAULT_RISK_CONFIG);
    expect(existsSync(p.path)).toBe(false);
    writeFileSync(p.path, JSON.stringify({ config: { ...DEFAULT_RISK_CONFIG, maxPositionUsdt: 1e9 } }));
    const s = new RiskConfigStore(p);
    expect(s.get().killSwitch).toBe(true);
    expect(s.get().maxPositionUsdt).toBe(DEFAULT_RISK_CONFIG.maxPositionUsdt);
    expect(s.loadErrors.length).toBeGreaterThan(0);
    writeFileSync(p.path, "{not json");
    expect(new RiskConfigStore(p).get().killSwitch).toBe(true);
  });

  it("notifies listeners only on accepted changes; returned config is a copy", () => {
    const s = new RiskConfigStore({ persist: false });
    const seen: number[] = [];
    s.onChange((c) => seen.push(c.maxPositionUsdt));
    s.set({ maxPositionUsdt: 30 }, "operator");
    s.set({ maxPositionUsdt: -1 }, "operator");
    expect(seen).toEqual([30]);
    const c = s.get() as { maxPositionUsdt: number };
    c.maxPositionUsdt = 1e9;
    expect(s.get().maxPositionUsdt).toBe(30);
  });

  it("sanitises the actor id", () => {
    const s = new RiskConfigStore({ persist: false });
    expect(s.set({ cooldownSec: 20 }, "" as string).ok).toBe(true);
  });
});

describe("checkTrade exposure", () => {
  it("WHSK-first exposure is the USDT received on leg 1 when that exceeds the conservative value", () => {
    const p = proposal({ usdtPerWhskMax: 1 }); // a lying low price cannot shrink exposure below leg-1 output
    const exp1 = 60n * E18;
    const v = checkTrade({ ...p, legs: [{ expectedOut: exp1, minOut: minOutFor(exp1, 50) }, p.legs[1]] }, state(), CFG);
    expect(v.sizeUsdt).toBe(60);
    expect(rules(v)).toContain("MAX_POSITION");
  });
});
