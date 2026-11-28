import { describe, expect, it, vi } from "vitest";
import { Agent, validateTargets, DEFAULT_TARGETS } from "../src/agent/controller.js";
import type { AgentEvent, TradeRecord } from "../src/agent/types.js";
import type { Executor, LoopPlan, LoopResult } from "../src/executor/executor.js";
import type { ChainPort } from "../src/executor/port.js";
import { RiskConfigStore } from "../src/risk/store.js";
import type { LoopSnapshotOptions } from "../src/watcher/loops.js";
import { makeLoopQuote, makeSearch, makeSnapshot } from "./fixtures/loops.js";

const E18 = 10n ** 18n;
const T0 = Date.parse("2026-11-28T12:00:00Z");

function setup(opts: { ratio?: number; result?: (p: LoopPlan) => Partial<LoopResult> & { profitUsdt?: string; status?: TradeRecord["status"] } } = {}) {
  let now = T0;
  const port = { account: "0x00000000000000000000000000000000000000aa", chainId: async () => 133 } as unknown as ChainPort;
  const runLoop = vi.fn(async (p: LoopPlan): Promise<LoopResult> => {
    const o = opts.result?.(p) ?? {};
    const out = (p.amountIn * 14n) / 10n;
    return {
      record: {
        id: `t-${now}`,
        ts: new Date(now).toISOString(),
        decisionId: p.decisionId,
        mode: "dry-run",
        direction: p.direction,
        size: "0.5",
        legs: [],
        status: o.status ?? "simulated",
        profit: "0.2",
        profitUsdt: o.profitUsdt ?? "13.2",
        gasCostHsk: "0.0004",
      },
      deltas: o.deltas ?? { hsk: -p.wrapAmount - 4n * 10n ** 14n, whsk: p.wrapAmount - p.amountIn + out, usdt: 0n },
      pendingInventory: o.pendingInventory ?? null,
      gasCostWei: 4n * 10n ** 14n,
    };
  });
  const executor = { runLoop, mode: "dry-run" } as unknown as Executor;
  const riskStore = new RiskConfigStore({ persist: false });
  const snapCalls: LoopSnapshotOptions[] = [];
  const agent = new Agent({
    port,
    executor,
    mode: "dry-run",
    riskStore,
    now: () => now,
    virtualStart: { hsk: E18, whsk: 0n, usdt: 0n },
    snapshot: async (o) => {
      snapCalls.push(o);
      const s = makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "0.5", opts.ratio ?? 1.4)])]);
      return { ...s, timestamp: new Date(now).toISOString() };
    },
  });
  const events: AgentEvent[] = [];
  agent.subscribe((e) => events.push(e));
  return { agent, runLoop, riskStore, events, snapCalls, advance: (ms: number) => (now += ms) };
}

describe("Agent controller", () => {
  it("watch -> signal FIRE -> risk approve -> execute -> record + PnL", async () => {
    const { agent, runLoop, events } = setup();
    await agent.init();
    const d = await agent.tick();
    expect(d?.verdict).toBe("FIRE");
    expect(d?.risk).toEqual({ approved: true, violations: [] });
    expect(runLoop).toHaveBeenCalledOnce();
    const plan = runLoop.mock.calls[0]![0];
    expect(plan.wrapAmount).toBe(E18 / 2n);
    expect(plan.slippageBps).toBe(50);
    const s = agent.getStatus();
    expect(s.balances.WHSK).toBe("0.7");
    expect(Number(s.pnl.realized.usdt)).toBeCloseTo(13.2, 6);
    expect(s.tradesToday).toBe(1);
    expect(s.lastBlock).toBe("100");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["spread", "decision", "trade", "status"]));
    expect(agent.getTrades(10)).toHaveLength(1);
    expect(agent.getDecisions(10)).toHaveLength(1);
    expect(agent.getSpreadHistory(10)[0]!.bestDirection).toBe("WHSK_FIRST");
    expect(JSON.parse(JSON.stringify(s))).toEqual(s); // plain JSON
  });

  it("cooldown blocks the next FIRE; decision still recorded with violations", async () => {
    const { agent, runLoop, advance } = setup();
    await agent.init();
    await agent.tick();
    advance(15_000);
    const d = await agent.tick();
    expect(d?.verdict).toBe("FIRE");
    expect(d?.risk?.approved).toBe(false);
    expect(d?.risk?.violations.join()).toMatch(/COOLDOWN/);
    expect(runLoop).toHaveBeenCalledOnce();
    advance(60_000);
    expect((await agent.tick())?.risk?.approved).toBe(true);
  });

  it("SKIP decisions are recorded without touching the executor", async () => {
    const { agent, runLoop } = setup({ ratio: 1.001 });
    await agent.init();
    const d = await agent.tick();
    expect(d?.verdict).toBe("SKIP");
    expect(d?.risk).toBeUndefined();
    expect(runLoop).not.toHaveBeenCalled();
    expect(agent.getDecisions(5)).toHaveLength(1);
  });

  it("pause and kill switch block execution; chat cannot release the kill switch", async () => {
    const { agent, runLoop } = setup();
    await agent.init();
    agent.pause();
    expect((await agent.tick())?.risk?.violations.join()).toMatch(/PAUSED/);
    agent.resume();
    agent.killSwitch(true, "chat:alice");
    expect(agent.getStatus().killSwitch).toBe(true);
    expect((await agent.tick())?.risk?.violations.join()).toMatch(/KILL_SWITCH/);
    expect(agent.killSwitch(false, "chat:alice").ok).toBe(false);
    expect(agent.getStatus().killSwitch).toBe(true);
    expect(agent.killSwitch(false, "operator").ok).toBe(true);
    expect(runLoop).not.toHaveBeenCalled();
    expect((await agent.tick())?.risk?.approved).toBe(true);
  });

  it("stop-loss latches the kill switch", async () => {
    const { agent, riskStore, advance } = setup({ result: () => ({ profitUsdt: "-10.5", status: "simulated" }) });
    await agent.init();
    await agent.tick(); // loses 10.5 > stopLoss 10 (daily loss 10.5 >= 5 too)
    advance(120_000);
    const d = await agent.tick();
    expect(d?.risk?.violations.join()).toMatch(/STOP_LOSS/);
    expect(riskStore.get().killSwitch).toBe(true);
    expect(riskStore.history()).toEqual([]); // non-persistent store in tests
  });

  it("partial inventory from leg-2 failure blocks new loops until resolved", async () => {
    const { agent, runLoop, advance } = setup({
      result: (p) => ({ status: "partial", pendingInventory: { token: "USDT", amount: 39n * E18 }, deltas: { hsk: -p.wrapAmount, whsk: p.wrapAmount - p.amountIn, usdt: 39n * E18 } }),
    });
    await agent.init();
    await agent.tick();
    advance(120_000);
    expect((await agent.tick())?.risk?.violations.join()).toMatch(/PENDING_INVENTORY/);
    expect(agent.getStatus().lastError).toMatch(/pending inventory/);
    agent.resolveInventory();
    advance(120_000);
    expect((await agent.tick())?.risk?.violations.join() ?? "").not.toMatch(/PENDING_INVENTORY/);
    expect(runLoop).toHaveBeenCalledTimes(1);
  });

  it("targets: validated; assets select directions; size capped by maxPosition", async () => {
    const { agent, snapCalls } = setup();
    await agent.init();
    expect(agent.setTargets({ sizeUsdt: 1e9 }).ok).toBe(false);
    expect(agent.setTargets({ tradeIntervalSec: 1 }).ok).toBe(false);
    expect(agent.setTargets({ riskAppetite: "yolo" as never }).ok).toBe(false);
    expect(agent.setTargets({ assets: [] }).ok).toBe(false);
    expect(agent.setTargets({ assets: ["USDT"], sizeUsdt: 150 }).ok).toBe(true);
    await agent.tick();
    expect(snapCalls.at(-1)).toMatchObject({ directions: ["USDT_FIRST"], maxSizeUsdt: 50 });
    expect(agent.getStatus().targets.assets).toEqual(["USDT"]);
  });

  it("risk config changes go through the validated store", () => {
    const { agent, events } = setup();
    expect(agent.setRiskConfig({ maxPositionUsdt: 1e6 }, "chat:x").ok).toBe(false);
    expect(agent.setRiskConfig({ maxPositionUsdt: 20 }, "chat:x").ok).toBe(true);
    expect(agent.getRiskConfig().maxPositionUsdt).toBe(20);
    expect(events.some((e) => e.type === "risk-config")).toBe(true);
  });

  it("a throwing subscriber does not break the loop; unsubscribe works", async () => {
    const { agent } = setup();
    const off = agent.subscribe(() => {
      throw new Error("boom");
    });
    await agent.init();
    await expect(agent.tick()).resolves.toBeTruthy();
    off();
  });

  it("watcher errors are surfaced, not thrown", async () => {
    const { agent } = setup();
    (agent as unknown as { d: { snapshot: () => Promise<never> } }).d.snapshot = async () => {
      throw new Error("rpc down");
    };
    await agent.init();
    expect(await agent.tick()).toBeNull();
    expect(agent.getStatus().lastError).toMatch(/rpc down/);
  });
});

describe("validateTargets", () => {
  it("rejects unknown fields and dedupes assets", () => {
    expect(validateTargets({ foo: 1 }, DEFAULT_TARGETS).ok).toBe(false);
    expect(validateTargets({ assets: ["HSK", "HSK"] }, DEFAULT_TARGETS).value?.assets).toEqual(["HSK"]);
  });
});
