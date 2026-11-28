/**
 * Agent factory: wires the real watcher, risk store, executor and logs.
 * Mode is dry-run unless ARBGUARD_LIVE=1 AND the RPC chain id is 133 (and forceDryRun is not set).
 */
import { assertTestnet, dryRunAddress, getAccount, getPublicClient, getWalletClient } from "../chain/clients.js";
import { Executor, probeStateOverride } from "../executor/executor.js";
import { DEFAULT_TRADES_PATH, TradeLog } from "../executor/log.js";
import { resolveMode, viemChainPort, type Mode } from "../executor/port.js";
import { toUnits } from "../lib/math.js";
import { RiskConfigStore } from "../risk/store.js";
import { DecisionLog, DEFAULT_DECISIONS_PATH } from "../signal/log.js";
import { getLoopSnapshot } from "../watcher/loops.js";
import { Agent } from "./controller.js";
import { acquireAgentLock } from "./lock.js";
import type { TargetsInput } from "./types.js";

export * from "./types.js";
export * from "./controller.js";
export * from "./pnl.js";
export * from "./lock.js";

export interface CreateAgentOptions {
  readonly forceDryRun?: boolean;
  readonly targets?: TargetsInput;
  readonly dataDir?: string;
  /** Dry-run virtual portfolio (human units). Default 1 HSK, 0 WHSK, 0 USDT. */
  readonly virtualStart?: { hsk?: string; whsk?: string; usdt?: string };
  readonly env?: Record<string, string | undefined>;
}

export interface CreatedAgent {
  readonly agent: Agent;
  readonly mode: Mode;
  readonly stateOverride: boolean;
  /** Releases the single-instance lock (also released on process exit). */
  readonly release: () => void;
}

export async function createAgent(opts: CreateAgentOptions = {}): Promise<CreatedAgent> {
  const env = opts.env ?? process.env;
  const client = getPublicClient();
  await assertTestnet(client);
  const chainId = await client.getChainId();
  const mode: Mode = opts.forceDryRun ? "dry-run" : resolveMode(env, chainId);
  // Live needs the key; dry-run (default) runs without one (see dryRunAddress).
  const account = mode === "live" ? getAccount().address : dryRunAddress(env);
  const port = viemChainPort(client, account, mode === "live" ? getWalletClient() : undefined);
  const stateOverride = await probeStateOverride(port);
  const dir = opts.dataDir ?? "data";
  const release = acquireAgentLock(`${dir}/agent.lock`);
  const tradeLog = new TradeLog(dir === "data" ? DEFAULT_TRADES_PATH : `${dir}/trades.jsonl`);
  const decisionLog = new DecisionLog(dir === "data" ? DEFAULT_DECISIONS_PATH : `${dir}/decisions.jsonl`);
  const riskStore = new RiskConfigStore({ path: `${dir}/risk-config.json`, changesPath: `${dir}/risk-config-changes.jsonl` });
  const executor = new Executor({ port, mode, stateOverride, tradeLog });
  const v = opts.virtualStart ?? {};
  const agent = new Agent({
    port,
    executor,
    mode,
    riskStore,
    decisionLog,
    tradeLog,
    spreadLogPath: `${dir}/agent-spreads.jsonl`,
    snapshot: (o) => getLoopSnapshot(client, o),
    virtualStart: { hsk: toUnits(v.hsk ?? "1", 18), whsk: toUnits(v.whsk ?? "0", 18), usdt: toUnits(v.usdt ?? "0", 18) },
    ...(opts.targets ? { targets: opts.targets } : {}),
  });
  await agent.init();
  return { agent, mode, stateOverride, release };
}
