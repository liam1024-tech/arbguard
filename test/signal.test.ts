import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DecisionLog, evaluateSignal, thresholdsFor, type SignalConfig } from "../src/signal/index.js";
import { combinedFeeBps } from "../src/lib/loop.js";
import { makeLoopQuote, makeSearch, makeSnapshot } from "./fixtures/loops.js";

const CFG: SignalConfig = {
  slippageAllowanceBps: 100,
  safetyMarginBps: 50,
  minSizeUsdt: 1,
  maxSizeUsdt: 100,
  allowedDirections: ["WHSK_FIRST", "USDT_FIRST"],
};

describe("evaluateSignal", () => {
  it("fires on a large edge and picks the most profitable passing size", () => {
    const qs = [makeLoopQuote("WHSK_FIRST", "0.1", 1.4), makeLoopQuote("WHSK_FIRST", "1", 1.35), makeLoopQuote("WHSK_FIRST", "1.4", 1.3)];
    const { record, chosen } = evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", qs)]), { ...CFG, maxSizeUsdt: 120 });
    expect(record.verdict).toBe("FIRE");
    expect(chosen?.edge.amountIn).toBe(qs[2]!.edge.amountIn); // 1.4 WHSK -> 109.2 USDT on leg 1 (within 120 cap)
    // with a 100 cap the 1.4 size is excluded by its leg-1 USDT exposure
    expect(evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", qs)]), CFG).chosen?.edge.amountIn).toBe(qs[1]!.edge.amountIn);
    expect(record.inputs.chosen?.direction).toBe("WHSK_FIRST");
    expect(record.thresholds.requiredBps).toBeCloseTo(combinedFeeBps(500, 3000) + 150, 1);
    expect(record.block).toBe("100");
  });

  it("skips when the edge is below fees + slippage + gas + margin", () => {
    // ratio 1.01 -> preFee ~ 135 bps < 34.8 + 100 + 0 + 50
    const { record, chosen } = evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "1", 1.01)])]), CFG);
    expect(record.verdict).toBe("SKIP");
    expect(chosen).toBeUndefined();
    expect(record.reason).toMatch(/required/);
  });

  it("threshold boundary: edge exactly equal to required does not fire", () => {
    const q = makeLoopQuote("USDT_FIRST", "10", 1.02);
    const t = thresholdsFor(q, { ...CFG, safetyMarginBps: 0, slippageAllowanceBps: 0 });
    const cfg = { ...CFG, slippageAllowanceBps: 0, safetyMarginBps: Math.round((q.edge.preFeeBps - t.requiredBps) * 100) / 100 };
    const { record } = evaluateSignal(makeSnapshot([makeSearch("USDT_FIRST", [q])]), cfg);
    expect(record.verdict).toBe("SKIP");
  });

  it("gas cost raises the bar: small size skipped when gas dominates", () => {
    const tiny = makeLoopQuote("USDT_FIRST", "1", 1.02, { gasStart: 10n ** 17n }); // 0.1 USDT gas on 1 USDT = 1000 bps
    const { record } = evaluateSignal(makeSnapshot([makeSearch("USDT_FIRST", [tiny])]), { ...CFG, slippageAllowanceBps: 0, safetyMarginBps: 0 });
    expect(record.verdict).toBe("SKIP");
    expect(record.thresholds.gasBps).toBeGreaterThan(900);
  });

  it("respects the size cap and minimum size", () => {
    const big = makeLoopQuote("USDT_FIRST", "500", 1.3);
    const small = makeLoopQuote("USDT_FIRST", "0.5", 1.3);
    const { record } = evaluateSignal(makeSnapshot([makeSearch("USDT_FIRST", [small, big])]), CFG);
    expect(record.verdict).toBe("SKIP");
    expect(record.reason).toMatch(/size/);
  });

  it("ignores disallowed directions", () => {
    const { record } = evaluateSignal(makeSnapshot([makeSearch("USDT_FIRST", [makeLoopQuote("USDT_FIRST", "10", 1.4)])]), {
      ...CFG,
      allowedDirections: ["WHSK_FIRST"],
    });
    expect(record.verdict).toBe("SKIP");
    expect(record.reason).toMatch(/no allowed direction/);
  });

  it("skips with no quotes", () => {
    const { record } = evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", [])]), CFG);
    expect(record.verdict).toBe("SKIP");
    expect(record.reason).toMatch(/no quotes/);
  });

  it("chooses across directions by USDT-terms profit", () => {
    const w = makeLoopQuote("WHSK_FIRST", "1", 1.3); // ~0.3 WHSK * 66 = 19.8 USDT
    const u = makeLoopQuote("USDT_FIRST", "50", 1.3); // 15 USDT
    const { record } = evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", [w]), makeSearch("USDT_FIRST", [u])]), CFG);
    expect(record.inputs.chosen?.direction).toBe("WHSK_FIRST");
    expect(record.inputs.candidates.length).toBe(2);
  });

  it("is pure: same input -> identical record, JSON-serializable", () => {
    const snap = makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "1", 1.3)])]);
    const a = evaluateSignal(snap, CFG).record;
    const b = evaluateSignal(snap, CFG).record;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
  });

  it("negative edge never fires even with zero thresholds", () => {
    const { record } = evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "1", 0.9)])]), {
      ...CFG,
      slippageAllowanceBps: 0,
      safetyMarginBps: 0,
    });
    expect(record.verdict).toBe("SKIP");
  });
});

describe("DecisionLog", () => {
  it("appends every decision and tails, skipping corrupt lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-"));
    const log = new DecisionLog(join(dir, "decisions.jsonl"));
    const snap = makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "1", 1.3)])]);
    log.append(evaluateSignal(snap, CFG).record);
    writeFileSync(log.path, readFileSync(log.path, "utf8") + "{corrupt\n");
    log.append(evaluateSignal(makeSnapshot([makeSearch("WHSK_FIRST", [])], 101n), CFG).record);
    const tail = log.tail(10);
    expect(tail.map((d) => d.verdict)).toEqual(["FIRE", "SKIP"]);
  });
});
