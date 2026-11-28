/**
 * Start the ArbGuard server: dashboard (web/dist) + JSON/SSE API + agent, on ONE port. Configured only via env:
 *   ARBGUARD_HOST (default 127.0.0.1; the container sets 0.0.0.0), ARBGUARD_PORT (default 8787)
 *   ARBGUARD_CONTROLLER=mock|real (default mock), MOCK_TICK_MS, MOCK_SPREAD_LOG, ARBGUARD_DATA_DIR, ARBGUARD_WEB_DIR
 *   ARBGUARD_API_TOKEN (bearer token for every POST; REQUIRED for the real controller on a non-loopback host)
 *   ARBGUARD_READ_ONLY=1 (refuse every POST), ANTHROPIC_API_KEY (optional LLM chat layer)
 * See src/server/security.ts for the bind/auth rules and docs/DEPLOY.md for hosting.
 */
import "dotenv/config";
import { ChatService } from "./chat/index.js";
import { makeAnthropicClient } from "./chat/llm.js";
import { createController } from "./controller.js";
import { createDashboardServer } from "./http.js";
import { resolveServerSecurity } from "./security.js";

let sec;
try {
  sec = resolveServerSecurity(process.env);
} catch (e) {
  console.error(`[server] ${(e as Error).message}`);
  process.exit(1);
}
for (const w of sec.warnings) console.warn(`[server] WARNING: ${w}`);

const handle = await createController(process.env);
const chat = new ChatService(handle.controller, process.env.ANTHROPIC_API_KEY ? makeAnthropicClient() : undefined);
const server = createDashboardServer({
  controller: handle.controller,
  chat,
  demo: handle.demo,
  staticDir: process.env.ARBGUARD_WEB_DIR || "web/dist",
  readOnly: sec.readOnly,
  ...(sec.apiToken ? { apiToken: sec.apiToken } : {}),
});

server.listen(sec.port, sec.host, () => {
  console.log(`[server] ArbGuard dashboard + API on http://${sec.host}:${sec.port}  (chain 133 TESTNET)`);
  console.log(
    `[server] controller: ${handle.demo ? "MOCK (DEMO DATA)" : "real agent"}; operator actions: ${sec.readOnly ? "DISABLED (read-only)" : sec.apiToken ? "token required" : "open (loopback only)"}; chat: ${chat.llmEnabled ? "LLM + parser fallback" : "deterministic parser"}`,
  );
});

const shutdown = async () => {
  server.closeAllConnections();
  server.close();
  await handle.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
