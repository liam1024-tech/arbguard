/** Summarise data/spread-log.jsonl: per-size best-direction net bps stats + mid spread stability. */
import { readFileSync } from "node:fs";
import { summarize, type SummaryStats } from "../src/lib/math.js";

interface Row {
  ts: string;
  block: string;
  midSpreadBps: number;
  pools: { fee: number; mid: number }[];
  sizes: { sizeUsdt: string; edges: { buy: number; sell: number; grossBps: number; netBps: number; netUsdt: string }[] }[];
}

const path = process.argv[2] ?? "data/spread-log.jsonl";
const rows: Row[] = readFileSync(path, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Row);
if (rows.length === 0) throw new Error(`no rows in ${path}`);

const fmt = (s: SummaryStats) =>
  `min ${s.min.toFixed(1)} | median ${s.median.toFixed(1)} | max ${s.max.toFixed(1)} | stddev ${s.stddev.toFixed(2)}`;

const blocks = rows.map((r) => Number(r.block));
console.log(`${rows.length} snapshots, ${rows[0]!.ts} -> ${rows.at(-1)!.ts}, blocks ${Math.min(...blocks)}..${Math.max(...blocks)}`);
console.log(`mid spread bps: ${fmt(summarize(rows.map((r) => r.midSpreadBps)))}`);
for (const fee of [500, 3000]) {
  const mids = rows.map((r) => r.pools.find((p) => p.fee === fee)!.mid);
  console.log(`pool ${fee} mid USDT/WHSK: ${fmt(summarize(mids))}`);
}
const sizes = rows[0]!.sizes.map((s) => s.sizeUsdt);
console.log("\nper size, best direction (net of LP fees, price impact and gas):");
for (const size of sizes) {
  const best = rows.map((r) => {
    const s = r.sizes.find((x) => x.sizeUsdt === size)!;
    return s.edges.reduce((a, b) => (b.netBps > a.netBps ? b : a));
  });
  const dirs = [...new Set(best.map((e) => `${e.buy}->${e.sell}`))].join(",");
  const net = summarize(best.map((e) => e.netBps));
  const usdt = summarize(best.map((e) => Number(e.netUsdt)));
  const positive = best.filter((e) => e.netBps > 0).length;
  console.log(
    `  ${size.padStart(5)} USDT [${dirs}] netBps ${fmt(net)} | net USDT median ${usdt.median.toFixed(4)} | positive ${positive}/${best.length}`,
  );
}
