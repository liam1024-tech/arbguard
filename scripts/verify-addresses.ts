/** Read-only on-chain verification of the configured HSKSwap testnet addresses. */
import { zeroAddress, type Address } from "viem";
import { assertTestnet, getPublicClient } from "../src/chain/clients.js";
import { ADDRESSES, TOKENS, POOLS, erc20Abi, factoryAbi, poolAbi } from "../src/config/index.js";

const client = getPublicClient();
await assertTestnet(client);
console.log(`chainId ${await client.getChainId()} block ${await client.getBlockNumber()}`);

const all: Record<string, Address> = { ...ADDRESSES, WHSK: TOKENS.WHSK.address, USDT: TOKENS.USDT.address };
for (const [name, addr] of Object.entries(all)) {
  const code = await client.getCode({ address: addr });
  const size = code ? (code.length - 2) / 2 : 0;
  console.log(`${size > 0 ? "OK  " : "MISSING"} ${name.padEnd(28)} ${addr} codeSize=${size}`);
}

for (const [key, t] of Object.entries(TOKENS)) {
  const [symbol, decimals, name, supply] = await Promise.all([
    client.readContract({ address: t.address, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address: t.address, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address: t.address, abi: erc20Abi, functionName: "name" }),
    client.readContract({ address: t.address, abi: erc20Abi, functionName: "totalSupply" }),
  ]);
  const flag = symbol === t.symbol && decimals === t.decimals ? "OK" : "DISCREPANCY";
  console.log(`${flag} token ${key}: name="${name}" symbol=${symbol} decimals=${decimals} (config ${t.decimals}) totalSupply=${supply}`);
}

for (const fee of [100, 500, 3000, 10000]) {
  const pool = await client.readContract({
    address: ADDRESSES.factory,
    abi: factoryAbi,
    functionName: "getPool",
    args: [TOKENS.WHSK.address, TOKENS.USDT.address, fee],
  });
  if (pool === zeroAddress) {
    console.log(`fee ${fee}: no pool`);
    continue;
  }
  const [token0, token1, pfee, spacing, liquidity, slot0] = await Promise.all([
    client.readContract({ address: pool, abi: poolAbi, functionName: "token0" }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "token1" }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "fee" }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "tickSpacing" }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "liquidity" }),
    client.readContract({ address: pool, abi: poolAbi, functionName: "slot0" }),
  ]);
  const cfg = (POOLS as Record<number, Address>)[fee];
  const match = cfg && cfg.toLowerCase() === pool.toLowerCase() ? "matches config" : `config=${cfg ?? "n/a"}`;
  console.log(
    `fee ${fee}: pool ${pool} (${match}) token0=${token0} token1=${token1} fee=${pfee} tickSpacing=${spacing} liquidity=${liquidity} sqrtPriceX96=${slot0[0]} tick=${slot0[1]}`,
  );
}
