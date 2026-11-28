import { describe, expect, it } from "vitest";
import { parseBps, parseCommand, parseDurationSec } from "../../src/server/chat/parser.js";
import type { Intent } from "../../src/server/chat/intents.js";

function intent(text: string): Intent {
  const r = parseCommand(text);
  if (!r.ok) throw new Error(`expected intent for "${text}", got error: ${r.error}`);
  return r.intent;
}

describe("parseDurationSec / parseBps", () => {
  it("parses durations", () => {
    expect(parseDurationSec("30")).toBe(30);
    expect(parseDurationSec("30s")).toBe(30);
    expect(parseDurationSec("2m")).toBe(120);
    expect(parseDurationSec("2 minutes")).toBe(120);
    expect(parseDurationSec("1h")).toBe(3600);
    expect(parseDurationSec("none")).toBeUndefined();
  });
  it("parses bps and percents", () => {
    expect(parseBps("50 bps")).toBe(50);
    expect(parseBps("0.5%")).toBe(50);
    expect(parseBps("0.3 percent")).toBe(30);
    expect(parseBps("25")).toBe(25);
  });
});

describe("parseCommand: queries", () => {
  it.each([
    ["show positions", { kind: "positions" }],
    ["what are my balances?", { kind: "positions" }],
    ["show PnL", { kind: "pnl" }],
    ["show P&L", { kind: "pnl" }],
    ["how much profit", { kind: "pnl" }],
    ["show last decisions", { kind: "decisions", n: 5 }],
    ["show last 3 decisions", { kind: "decisions", n: 3 }],
    ["show last 10 trades", { kind: "trades", n: 10 }],
    ["show risk limits", { kind: "risk" }],
    ["status", { kind: "status" }],
    ["help", { kind: "help" }],
  ] as const)("%s", (text, expected) => {
    expect(intent(text)).toEqual(expected);
  });

  it("explains trades and skips", () => {
    expect(intent("why did you trade?")).toEqual({ kind: "why", verdict: "FIRE" });
    expect(intent("Why did you skip that one")).toEqual({ kind: "why", verdict: "SKIP" });
    expect(intent("why didn't you trade")).toEqual({ kind: "why", verdict: "SKIP" });
    expect(intent("why?")).toEqual({ kind: "why", verdict: "LAST" });
  });
});

describe("parseCommand: setters", () => {
  it.each([
    ["set position size to 50", { kind: "setTargets", targets: { sizeUsdt: 50 } }],
    ["set trade size to 25.5 USDT", { kind: "setTargets", targets: { sizeUsdt: 25.5 } }],
    ["set max position to 200", { kind: "setRisk", patch: { maxPositionUsdt: 200 } }],
    ["set max daily loss to 20", { kind: "setRisk", patch: { maxDailyLossUsdt: 20 } }],
    ["set daily loss limit = 15", { kind: "setRisk", patch: { maxDailyLossUsdt: 15 } }],
    ["set stop-loss to 40", { kind: "setRisk", patch: { stopLossUsdt: 40 } }],
    ["set stop loss to 40", { kind: "setRisk", patch: { stopLossUsdt: 40 } }],
    ["set slippage cap to 30 bps", { kind: "setRisk", patch: { slippageCapBps: 30 } }],
    ["set slippage cap to 0.5%", { kind: "setRisk", patch: { slippageCapBps: 50 } }],
    ["set cooldown to 2m", { kind: "setRisk", patch: { cooldownSec: 120 } }],
    ["set cooldown to 45", { kind: "setRisk", patch: { cooldownSec: 45 } }],
    ["set safety margin to 15 bps", { kind: "setRisk", patch: { safetyMarginBps: 15 } }],
    ["set trade frequency to 30s", { kind: "setTargets", targets: { tradeIntervalSec: 30 } }],
    ["trade every 2 minutes", { kind: "setTargets", targets: { tradeIntervalSec: 120 } }],
    ["risk appetite low", { kind: "setTargets", targets: { riskAppetite: "low" } }],
    ["set risk appetite to HIGH", { kind: "setTargets", targets: { riskAppetite: "high" } }],
    ["be more conservative", { kind: "setTargets", targets: { riskAppetite: "low" } }],
    ["target assets WHSK, USDT", { kind: "setTargets", targets: { assets: ["WHSK", "USDT"] } }],
  ] as const)("%s", (text, expected) => {
    expect(intent(text)).toEqual(expected);
  });

  it("rejects setters without a value", () => {
    const r = parseCommand("set max daily loss");
    expect(r.ok).toBe(false);
  });

  it("keeps negative numbers so the controller can reject them", () => {
    expect(intent("set stop-loss to -5")).toEqual({ kind: "setRisk", patch: { stopLossUsdt: -5 } });
  });
});

describe("parseCommand: controls", () => {
  it.each([
    ["pause", { kind: "pause" }],
    ["pause trading", { kind: "pause" }],
    ["stop", { kind: "pause" }],
    ["resume", { kind: "resume" }],
    ["unpause", { kind: "resume" }],
    ["kill switch on", { kind: "killSwitch", on: true }],
    ["KILL", { kind: "killSwitch", on: true }],
    ["emergency stop", { kind: "killSwitch", on: true }],
    ["kill switch off", { kind: "killSwitch", on: false }],
    ["disable the kill-switch", { kind: "killSwitch", on: false }],
  ] as const)("%s", (text, expected) => {
    expect(intent(text)).toEqual(expected);
  });

  it("does not read stop-loss as pause", () => {
    expect(intent("stop-loss 30").kind).not.toBe("pause");
  });

  it("returns a helpful error for gibberish", () => {
    const r = parseCommand("make me a sandwich");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/help/);
  });
});
