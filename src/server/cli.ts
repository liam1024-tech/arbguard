/**
 * Start the ArbGuard dashboard server.
 *   ARBGUARD_HOST (default 127.0.0.1), ARBGUARD_PORT (default 8787)
 *   ARBGUARD_CONTROLLER=mock|real (default mock), MOCK_TICK_MS, MOCK_SPREAD_LOG
 *   ARBGUARD_API_TOKEN (optional bearer token for mutating routes)
 *   ANTHROPIC_API_KEY (optional; enables the LLM chat layer)
 */
import "dotenv/config";
import { ChatService } from "./chat/index.js";
import { makeAnthropicClient } from "./chat/llm.js";
import { createController } from "./controller.js";
import { createDashboardServer } from "./http.js";

const host = process.env.ARBGUARD_HOST ?? "127.0.0.1";
const port = Number(process.env.ARBGUARD_PORT ?? 8787);

const handle = await createController();
const chat = new ChatService(handle.controller, process.env.ANTHROPIC_API_KEY ? makeAnthropicClient() : undefined);
const server = createDashboardServer({
  controller: handle.controller,
  chat,
  demo: handle.demo,
  staticDir: process.env.ARBGUARD_WEB_DIR ?? "web/dist",
  ...(process.env.ARBGUARD_API_TOKEN ? { apiToken: process.env.ARBGUARD_API_TOKEN } : {}),
});

if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && !process.env.ARBGUARD_API_TOKEN) {
  console.warn(`[server] WARNING: binding to ${host} without ARBGUARD_API_TOKEN; anyone on the network can change risk settings.`);
}

server.listen(port, host, () => {
  console.log(`[server] ArbGuard dashboard on http://${host}:${port}  (chain 133 TESTNET)`);
  console.log(`[server] controller: ${handle.demo ? "MOCK (DEMO DATA)" : "real agent"}; chat: ${chat.llmEnabled ? "LLM + parser fallback" : "deterministic parser"}`);
});

const shutdown = async () => {
  server.closeAllConnections();
  server.close();
  await handle.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
