import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DecisionLog } from "../src/signal/log.js";
import { Agent, validateTargets, DEFAULT_TARGETS } from "../src/agent/controller.js";
import type { AgentEvent, TradeRecord } from "../src/agent/types.js";
import type { Executor, LoopPlan, LoopResult } from "../src/executor/executor.js";
import type { ChainPort } from "../src/executor/port.js";
import { RiskConfigStore } from "../src/risk/store.js";
import type { LoopSnapshotOptions } from "../src/watcher/loops.js";
import { makeLoopQuote, makeSearch, makeSnapshot } from "./fixtures/loops.js";

const E18 = 10n ** 18n;
const T0 = Date.parse("2026-11-28T12:00:00Z");

function setup(opts: { ratio?: number; sameBlock?: boolean; snapDelayMs?: number; result?: (p: LoopPlan) => Partial<LoopResult> & { profitUsdt?: string; status?: TradeRecord["status"] } } = {}) {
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
        sizeUsdt: "39",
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
  let block = 100n;
  const agent = new Agent({
    port,
    executor,
    mode: "dry-run",
    riskStore,
    now: () => now,
    virtualStart: { hsk: E18, whsk: 0n, usdt: 0n },
    snapshot: async (o) => {
      snapCalls.push(o);
      if (opts.snapDelayMs) await new Promise((r) => setTimeout(r, opts.snapDelayMs));
      const s = makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "0.5", opts.ratio ?? 1.4)])], block);
      if (!opts.sameBlock) block += 1n;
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
    expect(agent.getTrades(1)[0]!.sizeUsdt).toBe("39");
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
    // rejected attempts are pushed to subscribers too, flagged ok=false
    const rc = events.filter((e) => e.type === "risk-config");
    expect(rc.map((e) => (e.type === "risk-config" ? e.change.ok : null))).toEqual([false, true]);
  });

  it("getRiskChanges reads the change log: accepted and rejected, oldest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "risk-ch-"));
    const riskStore = new RiskConfigStore({ path: join(dir, "risk-config.json"), changesPath: join(dir, "risk-config-changes.jsonl") });
    const port = { account: "0x00000000000000000000000000000000000000aa", chainId: async () => 133 } as unknown as ChainPort;
    const agent = new Agent({ port, executor: {} as Executor, mode: "dry-run", riskStore, snapshot: async () => { throw new Error("unused"); } });
    agent.setRiskConfig({ slippageCapBps: 30 }, "dashboard");
    agent.setRiskConfig({ maxDailyLossUsdt: 500 }, "chat");
    agent.killSwitch(true, "operator");
    const ch = agent.getRiskChanges(10);
    expect(ch.map((c) => [c.who, c.ok])).toEqual([["dashboard", true], ["chat", false], ["operator", true]]);
    expect(ch[1]!.errors.join()).toMatch(/hard ceiling/);
    expect(ch[1]!.changes).toEqual({ maxDailyLossUsdt: 500 });
    expect(agent.getRiskChanges(1)).toHaveLength(1);
    expect(agent.getRiskChanges(0)).toEqual([]);
  });

  describe("one decision row per block (duplicate-row regression)", () => {
    it("concurrent tick() calls share one snapshot and record one decision", async () => {
      const { agent, snapCalls } = setup({ snapDelayMs: 5 });
      await agent.init();
      const [a, b] = await Promise.all([agent.tick(), agent.tick()]);
      expect(a).toBe(b);
      expect(snapCalls).toHaveLength(1);
      expect(agent.getDecisions(10)).toHaveLength(1);
    });

    it("a snapshot at an already-decided (or older) block records nothing", async () => {
      const { agent, events, advance } = setup({ sameBlock: true });
      await agent.init();
      expect(await agent.tick()).not.toBeNull();
      advance(120_000); // e.g. setTargets woke the loop early, or the RPC node lags
      expect(await agent.tick()).toBeNull();
      expect(agent.getDecisions(10)).toHaveLength(1);
      expect(events.filter((e) => e.type === "decision")).toHaveLength(1);
      expect(agent.getSpreadHistory(10)).toHaveLength(1);
    });

    it("start() is idempotent: a second call joins the running loop instead of starting another", async () => {
      const { agent, snapCalls } = setup();
      const p1 = agent.start();
      const p2 = agent.start();
      expect(p2).toBe(p1);
      await vi.waitFor(() => expect(agent.getDecisions(10)).toHaveLength(1));
      agent.stop(); // wakes the (15 s) sleep; the loop exits
      await p1;
      // one loop -> one tick before stop; two loops would each have taken a snapshot
      expect(snapCalls).toHaveLength(1);
      expect(agent.getStatus().running).toBe(false);
      const blocks = agent.getDecisions(10).map((d) => d.block);
      expect(new Set(blocks).size).toBe(blocks.length);
    });

    it("restored decisions seed the last decided block (restart within the same block)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dec-"));
      const decisionLog = new DecisionLog(join(dir, "decisions.jsonl"));
      const a = setup({ sameBlock: true });
      await a.agent.init();
      const d = await a.agent.tick();
      decisionLog.append(d!);
      const port = { account: "0x00000000000000000000000000000000000000aa", chainId: async () => 133 } as unknown as ChainPort;
      const b = new Agent({
        port,
        executor: {} as Executor,
        mode: "dry-run",
        riskStore: new RiskConfigStore({ persist: false }),
        decisionLog,
        snapshot: async () => makeSnapshot([makeSearch("WHSK_FIRST", [makeLoopQuote("WHSK_FIRST", "0.5", 1.001)])], 100n),
      });
      await b.init();
      expect(await b.tick()).toBeNull();
      expect(decisionLog.tail(10)).toHaveLength(1);
    });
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
