import "dotenv/config";
import {
  createPublicClient,
  createWalletClient,
  http,
  type HttpTransport,
  type PublicClient,
  type Chain,
  type WalletClient,
  type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BROWSER_USER_AGENT, DEFAULT_RPC_URL, HSK_MAINNET_CHAIN_ID, HSK_TESTNET_CHAIN_ID, hskTestnet } from "../config/chain.js";

/** Known mainnet RPC hosts that must never be used. */
const FORBIDDEN_RPC_PATTERNS = [/mainnet\.hsk\.xyz/i, /^https?:\/\/hsk\.xyz/i];

export function getRpcUrl(): string {
  const url = process.env.HSK_RPC_URL?.trim() || DEFAULT_RPC_URL;
  if (FORBIDDEN_RPC_PATTERNS.some((re) => re.test(url))) {
    throw new Error(`Refusing non-testnet RPC URL: ${url}`);
  }
  return url;
}

export function makeTransport(url: string = getRpcUrl()): HttpTransport {
  return http(url, {
    fetchOptions: { headers: { "User-Agent": BROWSER_USER_AGENT } },
    retryCount: 3,
    timeout: 15_000,
  });
}

let cachedPublic: PublicClient<HttpTransport, Chain> | undefined;

export function getPublicClient(): PublicClient<HttpTransport, Chain> {
  cachedPublic ??= createPublicClient({ chain: hskTestnet, transport: makeTransport() });
  return cachedPublic;
}

/** Throws unless the connected RPC reports chain id 133. Call once at startup. */
export async function assertTestnet(client: PublicClient = getPublicClient()): Promise<void> {
  const id = await client.getChainId();
  if (id === HSK_MAINNET_CHAIN_ID || id !== HSK_TESTNET_CHAIN_ID) {
    throw new Error(`Refusing to run: RPC chain id ${id}, expected testnet ${HSK_TESTNET_CHAIN_ID}`);
  }
}

export function getAccount(): Account {
  const pk = process.env.PRIVATE_KEY?.trim();
  if (!pk || !/^0x[0-9a-fA-F]{64}$/.test(pk)) {
    throw new Error("PRIVATE_KEY missing or malformed in .env (run `npm run wallet:new`)");
  }
  return privateKeyToAccount(pk as `0x${string}`);
}

export function getWalletClient(): WalletClient<HttpTransport, Chain, Account> {
  return createWalletClient({ account: getAccount(), chain: hskTestnet, transport: makeTransport() });
}
