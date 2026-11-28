import { defineChain, type Chain } from "viem";

/** HSK Chain TESTNET. ArbGuard is testnet-only by design. */
export const HSK_TESTNET_CHAIN_ID = 133 as const;
/** Mainnet chain id, kept only so guards can refuse it explicitly. */
export const HSK_MAINNET_CHAIN_ID = 177 as const;

export const DEFAULT_RPC_URL = "https://testnet.hsk.xyz";

/**
 * The public RPC returns HTTP 403 for non-browser user agents,
 * so every HTTP transport must send a browser-like UA.
 */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export const hskTestnet: Chain = defineChain({
  id: HSK_TESTNET_CHAIN_ID,
  name: "HashKey Chain Testnet",
  nativeCurrency: { name: "HashKey Platform Token", symbol: "HSK", decimals: 18 },
  rpcUrls: { default: { http: [DEFAULT_RPC_URL] } },
  blockExplorers: {
    default: { name: "HashKey Testnet Explorer", url: "https://testnet-explorer.hsk.xyz" },
  },
  testnet: true,
});
