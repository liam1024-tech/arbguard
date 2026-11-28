import type { AgentController } from "../../agent/types.js";
import { executeIntent, type ChatAction } from "./intents.js";
import { runLlmChat, type MessagesClient } from "./llm.js";
import { parseCommand } from "./parser.js";

export * from "./intents.js";
export { parseCommand, parseBps, parseDurationSec } from "./parser.js";
export { CHAT_TOOLS, LLM_MODEL, runLlmChat, toolToIntent } from "./llm.js";

export interface ChatReply {
  readonly reply: string;
  readonly source: "parser" | "llm";
  /** Every state change the message caused, with the controller's validation result. */
  readonly actions: readonly ChatAction[];
  readonly ts: string;
  readonly note?: string;
}

export class ChatService {
  constructor(
    private readonly ctrl: AgentController,
    private readonly llm?: MessagesClient,
  ) {}

  get llmEnabled(): boolean {
    return this.llm !== undefined;
  }

  async handle(message: string): Promise<ChatReply> {
    const ts = new Date().toISOString();
    const text = message.slice(0, 2000);
    if (this.llm) {
      try {
        const r = await runLlmChat(this.llm, this.ctrl, text);
        return { reply: r.reply, source: "llm", actions: r.actions, ts };
      } catch (err) {
        const reply = this.handleDeterministic(text);
        return { ...reply, note: `LLM unavailable (${err instanceof Error ? err.message.slice(0, 120) : "error"}); used command parser.` };
      }
    }
    return this.handleDeterministic(text);
  }

  handleDeterministic(message: string): ChatReply {
    const ts = new Date().toISOString();
    const parsed = parseCommand(message);
    if (!parsed.ok) return { reply: parsed.error, source: "parser", actions: [], ts };
    const res = executeIntent(this.ctrl, parsed.intent, "chat");
    return { reply: res.text, source: "parser", actions: res.action ? [res.action] : [], ts };
  }
}
