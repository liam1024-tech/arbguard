/**
 * Read-only: list recent Swap events on the WHSK/USDT pools and flag txs that touch both pools
 * (i.e. someone else arbitraging the cross-pool spread). RPC caps eth_getLogs at 5000 blocks.
 * Usage: tsx scripts/pool-activity.ts [lookbackBlocks=100000]
 */
import { parseAbiItem, type Hash } from "viem";
import { assertTestnet, getPublicClient } from "../src/chain/clients.js";
import { FEE_TIERS, POOLS } from "../src/config/index.js";

const MAX_RANGE = 5_000n;
const lookback = BigInt(process.argv[2] ?? "100000");
const swapEvent = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
);

const client = getPublicClient();
await assertTestnet(client);
const head = await client.getBlockNumber();
const txPools = new Map<Hash, Set<number>>();
for (const fee of FEE_TIERS) {
  let count = 0;
  for (let from = head - lookback; from <= head; from += MAX_RANGE) {
    const to = from + MAX_RANGE - 1n > head ? head : from + MAX_RANGE - 1n;
    const logs = await client.getLogs({ address: POOLS[fee], event: swapEvent, fromBlock: from, toBlock: to });
    for (const l of logs) {
      count++;
      const set = txPools.get(l.transactionHash) ?? new Set<number>();
      set.add(fee);
      txPools.set(l.transactionHash, set);
    }
  }
  console.log(`pool ${fee}: ${count} swaps in last ${lookback} blocks (head ${head})`);
}
const cross = [...txPools.entries()].filter(([, s]) => s.size > 1).map(([h]) => h);
console.log(`${cross.length} txs touched both pools (cross-pool arbitrage by others)`);
for (const h of cross.slice(-5)) {
  const tx = await client.getTransaction({ hash: h });
  console.log(`  ${h} from ${tx.from} to ${tx.to} block ${tx.blockNumber}`);
}
