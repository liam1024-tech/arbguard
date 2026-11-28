/** Market watcher CLI. Read-only; no wallet needed. */
import "dotenv/config";
import { assertTestnet, getPublicClient } from "../chain/clients.js";
import { startWatcher } from "./loop.js";

const intervalMs = Number(process.env.WATCH_INTERVAL_MS ?? 10_000);
const sizesUsdt = (process.env.WATCH_SIZES_USDT ?? "1,10,100,1000")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const logPath = process.env.WATCH_LOG_PATH ?? "data/spread-log.jsonl";
const maxIterations = process.env.WATCH_MAX_ITERATIONS ? Number(process.env.WATCH_MAX_ITERATIONS) : undefined;

const client = getPublicClient();
await assertTestnet(client);
console.log(`ArbGuard watcher: chain 133, every ${intervalMs}ms, sizes [${sizesUsdt.join(", ")}] USDT -> ${logPath}`);

const handle = startWatcher({
  client,
  sizesUsdt,
  intervalMs,
  logPath,
  ...(maxIterations !== undefined ? { maxIterations } : {}),
  onSnapshot: (s) => {
    const mids = s.pools.map((p) => `${p.fee}:${p.midPriceUsdtPerWhsk.toFixed(4)}`).join(" ");
    const edges = s.sizes
      .map((r) => `${r.sizeUsdt}=>${r.best ? `${r.best.netBps.toFixed(1)}bps(${r.best.buyFee}->${r.best.sellFee})` : "n/a"}`)
      .join(" ");
    console.log(`${s.timestamp} #${s.blockNumber} mid ${mids} spread ${s.midSpreadBps.toFixed(1)}bps | best net ${edges}`);
  },
  onError: (err) => console.error(`[watcher] ${err instanceof Error ? err.message : String(err)}`),
});

const shutdown = () => handle.stop();
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await handle.done;
