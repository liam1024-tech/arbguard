import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatService } from "../../src/server/chat/index.js";
import { CHAT_TOOLS, LLM_MODEL, runLlmChat, toolToIntent, type MessagesClient } from "../../src/server/chat/llm.js";
import { MockAgentController } from "../../src/server/mock/mockController.js";

type Msg = Anthropic.Beta.BetaMessage;

function message(content: unknown[], stop_reason: Msg["stop_reason"]): Msg {
  return { id: "msg", type: "message", role: "assistant", model: LLM_MODEL, content, stop_reason, stop_sequence: null, usage: {} } as unknown as Msg;
}

/** Fake client that replays a scripted sequence of responses and records requests. */
function scripted(responses: Msg[]): MessagesClient & { calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] } {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  return {
    calls,
    beta: {
      messages: {
        async create(params) {
          calls.push(structuredClone(params));
          const r = responses.shift();
          if (!r) throw new Error("no more scripted responses");
          return r;
        },
      },
    },
  };
}

const ctrlFactory = () => new MockAgentController({ rows: [], historyTicks: 20, seed: 3 });

describe("toolToIntent", () => {
  it("maps every declared tool", () => {
    const samples: Record<string, unknown> = {
      explain_decision: { verdict: "SKIP" },
      set_risk_config: { slippageCapBps: 20 },
      set_targets: { sizeUsdt: 10 },
      set_kill_switch: { on: true },
    };
    for (const t of CHAT_TOOLS) expect(typeof toolToIntent(t.name, samples[t.name] ?? {})).toBe("object");
  });
  it("rejects bad input instead of guessing", () => {
    expect(toolToIntent("set_risk_config", { killSwitch: false })).toMatch(/unknown/);
    expect(toolToIntent("set_risk_config", { slippageCapBps: "lots" })).toMatch(/number/);
    expect(toolToIntent("set_kill_switch", {})).toMatch(/boolean/);
    expect(toolToIntent("transfer_funds", {})).toMatch(/unknown tool/);
  });
});

describe("runLlmChat", () => {
  it("routes tool calls through the controller and cannot bypass ceilings", async () => {
    const ctrl = ctrlFactory();
    const before = ctrl.getRiskConfig();
    const client = scripted([
      message([{ type: "tool_use", id: "t1", name: "set_risk_config", input: { maxPositionUsdt: 1_000_000 } }], "tool_use"),
      message([{ type: "text", text: "That was rejected: above the ceiling." }], "end_turn"),
    ]);
    const r = await runLlmChat(client, ctrl, "set max position to a million");
    expect(r.reply).toMatch(/rejected/);
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]!.ok).toBe(false);
    expect(ctrl.getRiskConfig()).toEqual(before);
    // the tool result fed back to the model carries the rejection
    const second = client.calls[1]!;
    const lastUser = second.messages.at(-1)!;
    expect(JSON.stringify(lastUser.content)).toMatch(/REJECTED/);
    expect(client.calls[0]!.model).toBe("claude-sonnet-5-5");
  });

  it("applies a valid change", async () => {
    const ctrl = ctrlFactory();
    const client = scripted([
      message([{ type: "tool_use", id: "t1", name: "set_targets", input: { riskAppetite: "low" } }], "tool_use"),
      message([{ type: "text", text: "Risk appetite set to low." }], "end_turn"),
    ]);
    const r = await runLlmChat(client, ctrl, "be careful");
    expect(r.actions[0]).toMatchObject({ kind: "setTargets", ok: true });
    expect(ctrl.getStatus().targets.riskAppetite).toBe("low");
  });

  it("returns invalid tool input as an error result", async () => {
    const ctrl = ctrlFactory();
    const client = scripted([
      message([{ type: "tool_use", id: "t1", name: "set_kill_switch", input: { on: "maybe" } }], "tool_use"),
      message([{ type: "text", text: "ok" }], "end_turn"),
    ]);
    await runLlmChat(client, ctrl, "kill?");
    const result = (client.calls[1]!.messages.at(-1)!.content as Anthropic.Beta.BetaToolResultBlockParam[])[0]!;
    expect(result.is_error).toBe(true);
    expect(ctrl.getRiskConfig().killSwitch).toBe(false);
  });

  it("handles refusals", async () => {
    const r = await runLlmChat(scripted([message([], "refusal")]), ctrlFactory(), "x");
    expect(r.reply).toMatch(/declined/);
  });
});

describe("ChatService", () => {
  it("falls back to the deterministic parser when the LLM call fails", async () => {
    const ctrl = ctrlFactory();
    const svc = new ChatService(ctrl, scripted([]));
    const r = await svc.handle("set cooldown to 90s");
    expect(r.source).toBe("parser");
    expect(r.note).toMatch(/LLM unavailable/);
    expect(ctrl.getRiskConfig().cooldownSec).toBe(90);
  });
  it("uses the parser when no LLM client is configured", async () => {
    const svc = new ChatService(ctrlFactory());
    expect(svc.llmEnabled).toBe(false);
    expect((await svc.handle("show positions")).reply).toMatch(/Positions/);
  });
});
