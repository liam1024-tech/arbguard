/**
 * Live, read-only integration tests against HSK testnet (chain 133).
 * Skipped unless LIVE_TESTS=1 (run with `npm run test:live`).
 */
import { describe, expect, it } from "vitest";
import { zeroAddress } from "viem";
import { assertTestnet, getPublicClient } from "../../src/chain/clients.js";
import { ADDRESSES, FEE_TIERS, POOLS, TOKENS, erc20Abi, factoryAbi } from "../../src/config/index.js";
import { getMarketSnapshot, quoteExactInputSingle } from "../../src/watcher/quotes.js";
import { toUnits } from "../../src/lib/math.js";

const live = process.env.LIVE_TESTS === "1";

describe.skipIf(!live)("live HSK testnet", () => {
  const client = getPublicClient();

  it("is connected to chain 133", async () => {
    await assertTestnet(client);
    expect(await client.getChainId()).toBe(133);
  });

  it("has code at every configured address", async () => {
    for (const addr of [...Object.values(ADDRESSES), TOKENS.WHSK.address, TOKENS.USDT.address]) {
      const code = await client.getCode({ address: addr });
      expect(code && code.length > 2, addr).toBe(true);
    }
  });

  it("token decimals match config (USDT is 18 on testnet)", async () => {
    for (const t of Object.values(TOKENS)) {
      const d = await client.readContract({ address: t.address, abi: erc20Abi, functionName: "decimals" });
      expect(d).toBe(t.decimals);
    }
  });

  it("Factory.getPool matches configured pools", async () => {
    for (const fee of FEE_TIERS) {
      const pool = await client.readContract({
        address: ADDRESSES.factory,
        abi: factoryAbi,
        functionName: "getPool",
        args: [TOKENS.WHSK.address, TOKENS.USDT.address, fee],
      });
      expect(pool).not.toBe(zeroAddress);
      expect(pool.toLowerCase()).toBe(POOLS[fee].toLowerCase());
    }
  });

  it("returns non-zero quotes", async () => {
    const q = await quoteExactInputSingle(client, "USDT->WHSK", 500, toUnits("1", 18));
    expect(q.amountOut > 0n).toBe(true);
  });

  it("produces a consistent market snapshot", async () => {
    const s = await getMarketSnapshot(client, ["1", "10"]);
    expect(s.pools).toHaveLength(2);
    expect(s.sizes).toHaveLength(2);
    expect(s.sizes[0]!.edges).toHaveLength(2);
    expect(Number.isFinite(s.midSpreadBps)).toBe(true);
  });
});
