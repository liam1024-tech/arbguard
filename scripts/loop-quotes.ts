/** Read-only: print best loop size and edge for both directions at the latest block. */
import { getPublicClient, assertTestnet } from "../src/chain/clients.js";
import { getLoopSnapshot } from "../src/watcher/loops.js";
import { fromUnits } from "../src/lib/math.js";

const client = getPublicClient();
await assertTestnet(client);
const max = Number(process.env.MAX_SIZE_USDT ?? 5000);
const s = await getLoopSnapshot(client, { minSizeUsdt: Number(process.env.MIN_SIZE_USDT ?? 1), maxSizeUsdt: max });
console.log(`block ${s.blockNumber} mids ${s.pools.map((p) => `${p.fee}:${p.midPriceUsdtPerWhsk.toFixed(3)}`).join(" ")} spread ${s.midSpreadBps.toFixed(1)}bps`);
for (const r of s.searches) {
  console.log(`\n${r.direction} ${r.firstFee}->${r.secondFee} errors=${r.errors.length}`);
  for (const q of r.evaluated) {
    const e = q.edge;
    console.log(`  in ${fromUnits(e.amountIn, 18).slice(0, 12).padEnd(12)} (~${e.sizeUsdt.toFixed(2)} USDT) out ${fromUnits(e.amountOut, 18).slice(0, 12).padEnd(12)} net ${e.netBps.toFixed(1)}bps preFee ${e.preFeeBps.toFixed(1)} profit ~${e.netProfitUsdt.toFixed(3)} USDT ticks ${e.ticksCrossed}`);
  }
  if (r.best) console.log(`  BEST ~${r.best.edge.sizeUsdt.toFixed(2)} USDT net ${r.best.edge.netBps.toFixed(1)}bps profit ~${r.best.edge.netProfitUsdt.toFixed(3)} USDT`);
}
