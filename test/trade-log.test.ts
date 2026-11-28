import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TradeLegRecord, TradeRecord } from "../src/agent/types.js";
import { deriveSizeUsdt, normalizeTrade, TradeLog } from "../src/executor/log.js";

const leg = (step: string, amountIn: string, expectedOut: string, realizedOut: string | null): TradeLegRecord => ({
  step,
  txHash: null,
  amountIn,
  expectedOut,
  minOut: "0",
  realizedOut,
  gasUsed: null,
  status: realizedOut ? "confirmed" : "error",
});

// Shape of a record written before sizeUsdt existed (amounts from the first live testnet loop).
const legacy = {
  id: "t-1",
  ts: "2026-11-28T05:52:47.665Z",
  decisionId: "d-1",
  mode: "live",
  direction: "WHSK_FIRST",
  size: "0.038412431721",
  legs: [
    leg("wrap HSK->WHSK", "0.038412431721", "0.038412431721", "0.038412431721"),
    leg("approve WHSK", "0.038412431721", "0", null),
    leg("leg1 WHSK->USDT", "0.038412431721", "2.998266545231221952", "2.998266545231221952"),
    leg("leg2 USDT->WHSK", "2.998266545231221952", "0.055128570578020527", "0.055128570578020527"),
  ],
  status: "confirmed",
  profit: "0.016323014125020525",
  profitUsdt: "1.079902",
  gasCostHsk: "0.000393124732",
} as unknown as TradeRecord;

describe("trade sizeUsdt", () => {
  it("derives the USDT notional from recorded leg amounts", () => {
    expect(deriveSizeUsdt(legacy)).toBe("2.998266545231221952");
    // leg 1 failed: fall back to its quoted output
    const failed = { ...legacy, legs: [leg("leg1 WHSK->USDT", "0.5", "39.1", null)] };
    expect(deriveSizeUsdt(failed)).toBe("39.1");
    expect(deriveSizeUsdt({ direction: "USDT_FIRST", size: "25", legs: [] })).toBe("25");
    expect(deriveSizeUsdt({ direction: "WHSK_FIRST", size: "1", legs: [] })).toBeNull();
  });

  it("keeps an executor-written sizeUsdt and fills legacy rows on read without rewriting the file", () => {
    const withSize = { ...legacy, sizeUsdt: "3" } as TradeRecord;
    expect(normalizeTrade(withSize).sizeUsdt).toBe("3");
    const dir = mkdtempSync(join(tmpdir(), "trades-"));
    const path = join(dir, "trades.jsonl");
    const raw = JSON.stringify(legacy) + "\n" + JSON.stringify(withSize) + "\n";
    writeFileSync(path, raw);
    const rows = new TradeLog(path).tail(10);
    expect(rows.map((r) => r.sizeUsdt)).toEqual(["2.998266545231221952", "3"]);
    expect(readFileSync(path, "utf8")).toBe(raw);
  });
});
