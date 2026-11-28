/**
 * Controller selection. ARBGUARD_CONTROLLER=mock (default) uses the DEMO DATA replay;
 * ARBGUARD_CONTROLLER=real builds the real agent via createAgent() from src/agent (testnet guard runs there,
 * dry-run unless ARBGUARD_LIVE=1) and starts its loop.
 */
import type { AgentController } from "../agent/types.js";
import { MockAgentController } from "./mock/mockController.js";
import { resolveServerSecurity } from "./security.js";

export interface ControllerHandle {
  controller: AgentController;
  demo: boolean;
  stop(): void | Promise<void>;
}

export async function createController(env: NodeJS.ProcessEnv = process.env): Promise<ControllerHandle> {
  const kind = (env.ARBGUARD_CONTROLLER?.trim() || "mock").toLowerCase();
  if (kind === "mock") {
    const mock = new MockAgentController({
      logPath: env.MOCK_SPREAD_LOG || "data/spread-log.jsonl",
      tickMs: Number(env.MOCK_TICK_MS || 2000),
    });
    return { controller: mock, demo: true, stop: () => mock.stop() };
  }
  if (kind === "real") {
    // Defense in depth: never build a real agent for a non-loopback bind without an API token (throws).
    resolveServerSecurity(env);
    const { createAgent } = await import("../agent/index.js");
    const { agent, mode } = await createAgent({ env, ...(env.ARBGUARD_DATA_DIR ? { dataDir: env.ARBGUARD_DATA_DIR } : {}) });
    console.log(`[server] real agent created (mode ${mode}); starting loop`);
    agent.start().catch((err: unknown) => console.error("[server] agent loop stopped:", err instanceof Error ? err.message : err));
    return { controller: agent, demo: false, stop: () => agent.stop() };
  }
  throw new Error(`ARBGUARD_CONTROLLER must be "mock" or "real", got "${kind}"`);
}
