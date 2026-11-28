import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../../src/agent/types.js";
import { validateTargets } from "../../src/agent/targets.js";
import { MockAgentController } from "../../src/server/mock/mockController.js";
import { escapeHtml, fmtSigned, niceTicks, shortHash, txUrl } from "../../web/src/format.js";

describe("MockAgentController", () => {
  const make = () => new MockAgentController({ rows: [], historyTicks: 120, seed: 11, now: () => Date.UTC(2026, 10, 28, 12) });

  it("synthesizes history with both verdicts and simulated trades", () => {
    const m = make();
    expect(m.getSpreadHistory(1000)).toHaveLength(120);
    const ds = m.getDecisions(1000);
    expect(ds.some((d) => d.verdict === "FIRE")).toBe(true);
    expect(ds.some((d) => d.verdict === "SKIP")).toBe(true);
    const trades = m.getTrades(100);
    expect(trades.length).toBeGreaterThan(0);
    for (const t of trades) {
      expect(t.mode).toBe("dry-run");
      expect(t.note).toMatch(/DEMO/);
    }
    expect(m.getStatus().chainId).toBe(133);
  });

  it("is deterministic for a seed", () => {
    expect(make().getDecisions(5)).toEqual(make().getDecisions(5));
  });

  it("enforces ceilings and applies nothing on rejection", () => {
    const m = make();
    const before = m.getRiskConfig();
    const r = m.setRiskConfig({ slippageCapBps: 20, maxPositionUsdt: 99_999 });
    expect(r.ok).toBe(false);
    expect(m.getRiskConfig()).toEqual(before);
    expect(m.setTargets({ sizeUsdt: 1e9 }).ok).toBe(false);
    // rejected attempts are kept in the change history with their errors
    const last = m.getRiskChanges(1)[0]!;
    expect(last.ok).toBe(false);
    expect(last.errors.length).toBeGreaterThan(0);
  });

  it("validates targets with exactly the real agent's validateTargets", () => {
    const m = make();
    const cur = m.getStatus().targets;
    const cases: unknown[] = [
      { sizeUsdt: 1e9 },
      { sizeUsdt: -1 },
      { tradeIntervalSec: 1 },
      { tradeIntervalSec: 7.5 },
      { riskAppetite: "yolo" },
      { assets: [] },
      { assets: ["BTC"] },
      { foo: 1 },
      { sizeUsdt: 30, assets: ["USDT", "USDT"] },
      { riskAppetite: "low" },
    ];
    for (const c of cases) {
      const expected = validateTargets(c, cur);
      const got = m.setTargets(c as never);
      expect(got).toEqual({ ok: expected.ok, errors: expected.errors });
      if (got.ok) {
        expect(m.getStatus().targets).toEqual({ ...expected.value, riskAppetite: expected.value!.riskAppetite });
        // restore
        m.setTargets(cur);
      }
    }
  });

  it("trades carry a USDT-valued size", () => {
    for (const t of make().getTrades(20)) expect(Number(t.sizeUsdt)).toBeGreaterThan(0);
  });

  it("never fires while the kill switch is on or paused", () => {
    const m = make();
    m.killSwitch(true);
    for (let i = 0; i < 30; i++) m.advance();
    expect(m.getDecisions(30).every((d) => d.verdict === "SKIP")).toBe(true);
    m.killSwitch(false);
    m.pause();
    for (let i = 0; i < 30; i++) m.advance();
    expect(m.getDecisions(30).every((d) => d.verdict === "SKIP" && /paused/.test(d.reason))).toBe(true);
  });

  it("emits events to subscribers and supports unsubscribe", () => {
    const m = make();
    const seen: AgentEvent["type"][] = [];
    const off = m.subscribe((e) => seen.push(e.type));
    m.advance();
    off();
    m.advance();
    expect(seen).toContain("spread");
    expect(seen).toContain("decision");
    expect(seen).toContain("status");
    const n = seen.length;
    m.advance();
    expect(seen.length).toBe(n);
  });
});

describe("web format helpers", () => {
  const hash = "0x" + "ab".repeat(32);
  it("links only well-formed tx hashes to the testnet explorer", () => {
    expect(txUrl(hash)).toBe(`https://testnet-explorer.hskchain.net/tx/${hash}`);
    expect(txUrl(null)).toBeNull();
    expect(txUrl("0x1234")).toBeNull();
    expect(txUrl(`${hash}"><script>`)).toBeNull();
  });
  it("formats", () => {
    expect(shortHash(hash)).toBe("0xababab…abab");
    expect(fmtSigned(1.5)).toBe("+1.50");
    expect(fmtSigned("-0.25")).toBe("−0.25");
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
    expect(niceTicks(0, 100, 4)).toEqual([0, 25, 50, 75, 100]);
  });
});
