/**
 * Optional LLM chat layer (Claude API, tool calling). Enabled only when ANTHROPIC_API_KEY is set.
 * Every tool maps onto an Intent executed by executeIntent(), so the model goes through exactly the same
 * controller methods and validation as the deterministic parser and cannot bypass risk ceilings.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { AgentController, AssetSymbol, RiskAppetite } from "../../agent/types.js";
import { executeIntent, type ChatAction, type Intent, type RiskField } from "./intents.js";

export const LLM_MODEL = "claude-sonnet-5-5";

const RISK_NUMBER_FIELDS: Record<RiskField, string> = {
  maxPositionUsdt: "Max size of one loop in USDT.",
  maxDailyLossUsdt: "Stop trading for the UTC day once realized loss exceeds this (USDT).",
  stopLossUsdt: "Engage kill switch when session PnL drops below -stopLossUsdt (USDT).",
  slippageCapBps: "Max slippage per leg vs fresh quote, in basis points (1% = 100 bps).",
  cooldownSec: "Minimum seconds between trades.",
  minHskReserve: "Native HSK kept for gas.",
  maxTradesPerDay: "Max trades per UTC day.",
  safetyMarginBps: "Signal safety margin on top of fees/slippage/gas, bps.",
};

const noArgs = { type: "object" as const, properties: {}, additionalProperties: false };

export const CHAT_TOOLS: Anthropic.Beta.BetaTool[] = [
  { name: "get_status", description: "Agent run state, mode, last block, targets, trades today.", input_schema: noArgs },
  { name: "get_positions", description: "Wallet balances and positions with USDT value.", input_schema: noArgs },
  { name: "get_pnl", description: "Realized and unrealized PnL and today's realized loss.", input_schema: noArgs },
  { name: "get_risk_config", description: "Current risk limits and kill switch state.", input_schema: noArgs },
  {
    name: "get_decisions",
    description: "Most recent signal decisions (FIRE/SKIP) with reasons.",
    input_schema: { type: "object", properties: { n: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: "get_trades",
    description: "Most recent trades with profit.",
    input_schema: { type: "object", properties: { n: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: "explain_decision",
    description: "Explain the most recent decision of a kind: FIRE (why it traded), SKIP (why it skipped) or LAST.",
    input_schema: { type: "object", properties: { verdict: { type: "string", enum: ["FIRE", "SKIP", "LAST"] } }, required: ["verdict"], additionalProperties: false },
  },
  {
    name: "set_risk_config",
    description:
      "Change one or more risk limits. The agent validates against hard ceilings and rejects the whole change if any value is out of range; report the result verbatim.",
    input_schema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(RISK_NUMBER_FIELDS).map(([k, d]) => [k, { type: "number", description: d }])),
      additionalProperties: false,
    },
  },
  {
    name: "set_targets",
    description: "Change trading targets: loop size (USDT), trade interval (seconds), risk appetite, target assets.",
    input_schema: {
      type: "object",
      properties: {
        sizeUsdt: { type: "number" },
        tradeIntervalSec: { type: "number" },
        riskAppetite: { type: "string", enum: ["low", "medium", "high"] },
        assets: { type: "array", items: { type: "string", enum: ["HSK", "WHSK", "USDT"] } },
      },
      additionalProperties: false,
    },
  },
  { name: "pause", description: "Pause trading (watcher keeps running).", input_schema: noArgs },
  { name: "resume", description: "Resume trading.", input_schema: noArgs },
  {
    name: "set_kill_switch",
    description: "Turn the kill switch on (halt all trading) or off.",
    input_schema: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"], additionalProperties: false },
  },
];

const SYSTEM_PROMPT = `You are the operator console for ArbGuard, a risk-first arbitrage agent on HSK Chain TESTNET (chain id 133). Two HSKSwap WHSK/USDT pools (0.05% and 0.30% fee) are compared and the agent trades the spread.
Use the tools to answer questions and to change settings. Only change settings the operator explicitly asks for. Every change is validated by the agent against hard risk ceilings; if a tool reports REJECTED, say so plainly and quote the reason; never retry with a different value unless the operator asked. You cannot override ceilings, and you must not claim a change was applied unless the tool said OK.
Keep answers short (a few lines), use plain text, and include concrete numbers from tool results.`;

/** Turns a tool call into an Intent; returns an error string if the input is invalid. */
export function toolToIntent(name: string, input: unknown): Intent | string {
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const n = () => (typeof obj.n === "number" && obj.n >= 1 ? Math.min(50, Math.floor(obj.n)) : 5);
  switch (name) {
    case "get_status":
      return { kind: "status" };
    case "get_positions":
      return { kind: "positions" };
    case "get_pnl":
      return { kind: "pnl" };
    case "get_risk_config":
      return { kind: "risk" };
    case "get_decisions":
      return { kind: "decisions", n: n() };
    case "get_trades":
      return { kind: "trades", n: n() };
    case "explain_decision":
      if (obj.verdict !== "FIRE" && obj.verdict !== "SKIP" && obj.verdict !== "LAST") return "verdict must be FIRE, SKIP or LAST";
      return { kind: "why", verdict: obj.verdict };
    case "set_risk_config": {
      const patch: Partial<Record<RiskField, number>> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (!(k in RISK_NUMBER_FIELDS)) return `unknown risk field ${k}`;
        if (typeof v !== "number" || !Number.isFinite(v)) return `${k} must be a number`;
        patch[k as RiskField] = v;
      }
      if (Object.keys(patch).length === 0) return "no fields given";
      return { kind: "setRisk", patch };
    }
    case "set_targets": {
      const t: { sizeUsdt?: number; tradeIntervalSec?: number; riskAppetite?: RiskAppetite; assets?: AssetSymbol[] } = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "sizeUsdt" || k === "tradeIntervalSec") {
          if (typeof v !== "number" || !Number.isFinite(v)) return `${k} must be a number`;
          t[k] = v;
        } else if (k === "riskAppetite") {
          if (v !== "low" && v !== "medium" && v !== "high") return "riskAppetite must be low, medium or high";
          t.riskAppetite = v;
        } else if (k === "assets") {
          if (!Array.isArray(v) || !v.every((a) => a === "HSK" || a === "WHSK" || a === "USDT")) return "assets must be a list of HSK/WHSK/USDT";
          t.assets = v as AssetSymbol[];
        } else return `unknown target field ${k}`;
      }
      if (Object.keys(t).length === 0) return "no fields given";
      return { kind: "setTargets", targets: t };
    }
    case "pause":
      return { kind: "pause" };
    case "resume":
      return { kind: "resume" };
    case "set_kill_switch":
      if (typeof obj.on !== "boolean") return "on must be boolean";
      return { kind: "killSwitch", on: obj.on };
    default:
      return `unknown tool ${name}`;
  }
}

/** The subset of the SDK client the LLM layer uses (lets tests inject a fake). */
export interface MessagesClient {
  beta: { messages: { create(params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> } };
}

export interface LlmChatResult {
  reply: string;
  actions: ChatAction[];
  toolCalls: number;
}

export async function runLlmChat(
  client: MessagesClient,
  ctrl: AgentController,
  userMessage: string,
  history: Anthropic.Beta.BetaMessageParam[] = [],
  maxIterations = 6,
): Promise<LlmChatResult> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [...history, { role: "user", content: userMessage }];
  const actions: ChatAction[] = [];
  let toolCalls = 0;
  for (let i = 0; i < maxIterations; i++) {
    const response = await client.beta.messages.create({
      model: LLM_MODEL,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      tools: CHAT_TOOLS,
      messages,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (response.stop_reason === "refusal") {
      return { reply: "The model declined this request. Try the plain commands (type help).", actions, toolCalls };
    }
    messages.push({ role: "assistant", content: response.content });
    const uses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (response.stop_reason !== "tool_use" || uses.length === 0) {
      const reply = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return { reply: reply || "(no reply)", actions, toolCalls };
    }
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = uses.map((u) => {
      toolCalls++;
      const intent = toolToIntent(u.name, u.input);
      if (typeof intent === "string") return { type: "tool_result", tool_use_id: u.id, content: `INVALID INPUT: ${intent}`, is_error: true };
      const res = executeIntent(ctrl, intent, "chat-llm");
      if (res.action) actions.push(res.action);
      return { type: "tool_result", tool_use_id: u.id, content: res.text };
    });
    messages.push({ role: "user", content: results });
  }
  return { reply: "Stopped after too many tool calls.", actions, toolCalls };
}

export function makeAnthropicClient(): MessagesClient {
  return new Anthropic();
}
