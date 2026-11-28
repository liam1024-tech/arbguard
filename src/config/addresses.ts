import type { Address } from "viem";

/**
 * HSKSwap (Uniswap V3 fork) deployment on HSK Chain TESTNET (133).
 * Source: @hskswap/sdk-core@1.0.3 HASHKEY_TESTNET_ADDRESSES + WETH9[133].
 * USDT is NOT listed in sdk-core; its address/decimals were verified on-chain.
 * Re-verify with `npm run verify:addresses`.
 */
export const ADDRESSES = {
  factory: "0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0",
  swapRouter02: "0xa6914E66690c6794244B5f66a09eAEbf66254237",
  quoterV2: "0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC",
  multicall: "0x47F625Ec29637445AA1570d7008Cf78692CdA096",
  nonfungiblePositionManager: "0x73dEc6bfa6751509b08480bd97f54b874E3b20e8",
  tickLens: "0x73942976823088508a2C6c8055DF71107DB1d8db",
} as const satisfies Record<string, Address>;

export interface TokenInfo {
  readonly address: Address;
  readonly symbol: string;
  readonly decimals: number;
}

export const TOKENS = {
  WHSK: { address: "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6", symbol: "WHSK", decimals: 18 },
  /** NOTE: 18 decimals on testnet (not 6 like most USDT deployments). */
  USDT: { address: "0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F", symbol: "USDT", decimals: 18 },
} as const satisfies Record<string, TokenInfo>;

export type FeeTier = 500 | 3000;
/**
 * Active fee tiers for WHSK/USDT. A 10000 pool exists
 * (0xEcb84943b34b31A0eAD637D073Bf6AB891c277Fc) but has zero in-range liquidity; 100 has no pool.
 */
export const FEE_TIERS: readonly FeeTier[] = [500, 3000] as const;

/**
 * WHSK/USDT pool addresses as returned by Factory.getPool on testnet (verified on-chain).
 * In both pools token0 = USDT, token1 = WHSK (USDT address sorts lower).
 */
export const POOLS: Readonly<Record<FeeTier, Address>> = {
  500: "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab",
  3000: "0xc076FB478b77633736738579c7f48D2539604a50",
};

export const POOL_TOKEN0 = TOKENS.USDT;
export const POOL_TOKEN1 = TOKENS.WHSK;
