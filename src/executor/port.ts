/**
 * ChainPort: the executor's only window onto the chain. Real implementation wraps viem;
 * tests inject a mock. Sending is impossible unless a wallet client is provided AND live mode passed the guard.
 */
import type { Account, Address, Chain, Hash, HttpTransport, PublicClient, WalletClient } from "viem";
import { ADDRESSES, TOKENS, type FeeTier } from "../config/addresses.js";
import { erc20Abi } from "../config/abis.js";
import { HSK_TESTNET_CHAIN_ID } from "../config/chain.js";
import { quoteExactInputSingle, type Direction } from "../watcher/quotes.js";
import type { LogLike, StateOverrideEntry, TxRequest } from "./tx.js";

export interface ReceiptLike {
  readonly status: "success" | "reverted";
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  /** OP-stack L1 data fee (wei), charged on top of gasUsed * effectiveGasPrice. */
  readonly l1Fee?: bigint;
  readonly logs: readonly LogLike[];
}

export interface ChainPort {
  readonly account: Address;
  chainId(): Promise<number>;
  gasPrice(): Promise<bigint>;
  balances(): Promise<{ hsk: bigint; whsk: bigint; usdt: bigint }>;
  allowance(token: Address): Promise<bigint>;
  quote(direction: Direction, fee: FeeTier, amountIn: bigint): Promise<bigint>;
  /** eth_call; throws on revert. */
  call(tx: TxRequest, stateOverride?: readonly StateOverrideEntry[]): Promise<`0x${string}`>;
  estimateGas(tx: TxRequest, stateOverride?: readonly StateOverrideEntry[]): Promise<bigint>;
  /** Live only. */
  send?(tx: TxRequest & { gas: bigint }): Promise<Hash>;
  waitReceipt?(hash: Hash): Promise<ReceiptLike>;
}

export type Mode = "dry-run" | "live";

/** Live only when ARBGUARD_LIVE=1 AND the RPC reports chain id 133. Anything else is dry-run. */
export function resolveMode(env: Record<string, string | undefined>, chainId: number): Mode {
  return env.ARBGUARD_LIVE === "1" && chainId === HSK_TESTNET_CHAIN_ID ? "live" : "dry-run";
}

type PC = PublicClient<HttpTransport, Chain>;
type WC = WalletClient<HttpTransport, Chain, Account>;

export function viemChainPort(client: PC, account: Address, wallet?: WC): ChainPort {
  const port: ChainPort = {
    account,
    chainId: () => client.getChainId(),
    gasPrice: () => client.getGasPrice(),
    async balances() {
      const bal = (token: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] });
      const [hsk, whsk, usdt] = await Promise.all([client.getBalance({ address: account }), bal(TOKENS.WHSK.address), bal(TOKENS.USDT.address)]);
      return { hsk, whsk, usdt };
    },
    allowance: (token) =>
      client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, ADDRESSES.swapRouter02] }),
    async quote(direction, fee, amountIn) {
      return (await quoteExactInputSingle(client, direction, fee, amountIn)).amountOut;
    },
    async call(tx, stateOverride) {
      const r = await client.call({
        account,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        ...(stateOverride ? { stateOverride: stateOverride as never } : {}),
      });
      return r.data ?? "0x";
    },
    estimateGas: (tx, stateOverride) =>
      client.estimateGas({
        account,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        ...(stateOverride ? { stateOverride: stateOverride as never } : {}),
      }),
  };
  if (wallet) {
    port.send = async (tx) => {
      const id = await wallet.getChainId();
      if (id !== HSK_TESTNET_CHAIN_ID) throw new Error(`refusing to send: wallet chain ${id}`);
      return wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value, gas: tx.gas, chain: wallet.chain, account: wallet.account });
    };
    port.waitReceipt = async (hash) => {
      const r = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, l1Fee: parseL1Fee(r), logs: r.logs };
    };
  }
  return port;
}

/**
 * HSK Chain is OP-stack: receipts carry an `l1Fee` (hex string; viem's default formatter leaves it raw).
 * The wallet pays it on top of gasUsed * effectiveGasPrice, so it must be part of the realised gas cost.
 */
export function parseL1Fee(receipt: unknown): bigint {
  const v = (receipt as { l1Fee?: unknown } | null)?.l1Fee;
  if (typeof v === "bigint") return v >= 0n ? v : 0n;
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return 0n;
}
