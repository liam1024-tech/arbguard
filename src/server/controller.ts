/**
 * Controller selection. ARBGUARD_CONTROLLER=mock (default) uses the demo replay; ARBGUARD_CONTROLLER=real
 * loads the real agent from src/agent (module must export `createAgentController()` or a default factory).
 */
import type { AgentController } from "../agent/types.js";
import { MockAgentController } from "./mock/mockController.js";

export interface ControllerHandle {
  controller: AgentController;
  demo: boolean;
  stop(): void | Promise<void>;
}

type Factory = (opts?: Record<string, unknown>) => AgentController | Promise<AgentController>;

export async function createController(env: NodeJS.ProcessEnv = process.env): Promise<ControllerHandle> {
  const kind = (env.ARBGUARD_CONTROLLER ?? "mock").toLowerCase();
  if (kind === "mock") {
    const mock = new MockAgentController({
      logPath: env.MOCK_SPREAD_LOG ?? "data/spread-log.jsonl",
      tickMs: Number(env.MOCK_TICK_MS ?? 2000),
    });
    return { controller: mock, demo: true, stop: () => mock.stop() };
  }
  if (kind === "real") {
    const modPath = env.ARBGUARD_AGENT_MODULE ?? "../agent/index.js";
    const mod = (await import(modPath)) as { createAgentController?: Factory; default?: Factory };
    const factory = mod.createAgentController ?? mod.default;
    if (typeof factory !== "function") throw new Error(`${modPath} does not export createAgentController()`);
    const controller = await factory();
    const maybeStop = (controller as unknown as { stop?: () => void | Promise<void> }).stop;
    return { controller, demo: false, stop: () => maybeStop?.call(controller) };
  }
  throw new Error(`ARBGUARD_CONTROLLER must be "mock" or "real", got "${kind}"`);
}
