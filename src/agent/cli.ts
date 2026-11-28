/**
 * Run the agent loop. `npm run agent:dry` forces DRY-RUN (simulation only, never sends).
 * `npm run agent` is live only if ARBGUARD_LIVE=1 and chain id 133; otherwise dry-run too.
 *
 * Env: AGENT_DURATION_SEC (default 180; 0 = until Ctrl-C), AGENT_INTERVAL_SEC (15), AGENT_SIZE_USDT (50),
 *      DRY_START_HSK (1), DRY_START_WHSK (0), DRY_START_USDT (0), AGENT_DATA_DIR (data).
 */
import { createAgent } from "./index.js";
import type { DecisionRecord, TradeRecord } from "./types.js";

const forceDry = process.argv.includes("--dry");
const durationSec = Number(process.env.AGENT_DURATION_SEC ?? 180);
const { agent, mode, stateOverride } = await createAgent({
  forceDryRun: forceDry,
  ...(process.env.AGENT_DATA_DIR ? { dataDir: process.env.AGENT_DATA_DIR } : {}),
  targets: {
    tradeIntervalSec: Number(process.env.AGENT_INTERVAL_SEC ?? 15),
    sizeUsdt: Number(process.env.AGENT_SIZE_USDT ?? 50),
  },
  virtualStart: {
    hsk: process.env.DRY_START_HSK ?? "1",
    whsk: process.env.DRY_START_WHSK ?? "0",
    usdt: process.env.DRY_START_USDT ?? "0",
  },
});

const st = agent.getStatus();
console.log(`ArbGuard agent  mode=${mode}  chain=${st.chainId}  wallet=${st.wallet.slice(0, 6)}...${st.wallet.slice(-4)}  stateOverride=${stateOverride}`);
console.log(`risk: ${JSON.stringify(agent.getRiskConfig())}`);
if (mode === "dry-run") console.log(`virtual portfolio: ${JSON.stringify(st.balances)}`);

const decisions: DecisionRecord[] = [];
const trades: TradeRecord[] = [];
agent.subscribe((e) => {
  if (e.type === "decision") {
    decisions.push(e.decision);
    const d = e.decision;
    const risk = d.risk ? (d.risk.approved ? " risk=APPROVED" : ` risk=BLOCKED[${d.risk.violations.map((v) => v.split(":")[0]).join(",")}]`) : "";
    console.log(`[${d.ts}] block ${d.block} ${d.verdict}${risk} :: ${d.reason}`);
  } else if (e.type === "trade") {
    trades.push(e.trade);
    const t = e.trade;
    console.log(`  TRADE ${t.status} ${t.direction} size ${t.size} profit ${t.profit} (~${t.profitUsdt} USDT) gas ${t.gasCostHsk} HSK${t.note ? ` note: ${t.note}` : ""}`);
    for (const l of t.legs) console.log(`    - ${l.step}${l.pool ? ` @${l.pool}` : ""}: in ${l.amountIn} exp ${l.expectedOut} min ${l.minOut} got ${l.realizedOut ?? "-"} gas ${l.gasUsed ?? "-"} ${l.status}${l.error ? ` (${l.error})` : ""}${l.txHash ? ` tx ${l.txHash}` : ""}`);
  } else if (e.type === "error") console.log(`  ERROR ${e.message}`);
});

const stop = () => agent.stop();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await agent.start(durationSec > 0 ? durationSec * 1000 : undefined);

// ---- summary ----
const fired = decisions.filter((d) => d.verdict === "FIRE");
const approved = fired.filter((d) => d.risk?.approved);
const group = (xs: string[]) => Object.entries(xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]);
const skipReasons = group(decisions.filter((d) => d.verdict === "SKIP").map((d) => d.reason.replace(/[\d.]+/g, "#")));
const blocks = group(fired.flatMap((d) => (d.risk && !d.risk.approved ? d.risk.violations.map((v) => v.split(":")[0]!) : [])));
const end = agent.getStatus();
console.log("\n===== decision trail summary =====");
console.log(`decisions: ${decisions.length}  FIRE: ${fired.length} (risk-approved ${approved.length}, blocked ${fired.length - approved.length})  SKIP: ${decisions.length - fired.length}`);
for (const [r, n] of skipReasons) console.log(`  SKIP x${n}: ${r}`);
for (const [r, n] of blocks) console.log(`  BLOCKED x${n}: ${r}`);
const edges = fired.map((d) => d.inputs.chosen?.netBps ?? 0);
if (edges.length) console.log(`chosen net edge bps: min ${Math.min(...edges)} max ${Math.max(...edges)}; sizes: ${[...new Set(fired.map((d) => `${d.inputs.chosen?.size} ${d.inputs.chosen?.direction === "WHSK_FIRST" ? "WHSK" : "USDT"}`))].join(", ")}`);
console.log(`trades: ${trades.length} (${group(trades.map((t) => t.status)).map(([s, n]) => `${s}:${n}`).join(", ")})`);
console.log(`final ${mode === "dry-run" ? "virtual " : ""}balances: ${JSON.stringify(end.balances)}`);
console.log(`pnl: ${JSON.stringify(end.pnl)}`);
process.exit(0);
