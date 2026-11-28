/**
 * Pure transaction builders/decoders for the executor (no I/O).
 * SwapRouter02's exactInputSingle has no deadline field; deadlines go through multicall(uint256,bytes[]).
 */
import {
  decodeAbiParameters,
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  pad,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { ADDRESSES, TOKENS, type FeeTier } from "../config/addresses.js";
import { erc20Abi } from "../config/abis.js";

export const swapRouter02Abi = [
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
  {
    type: "function",
    name: "multicall",
    stateMutability: "payable",
    inputs: [
      { name: "deadline", type: "uint256" },
      { name: "data", type: "bytes[]" },
    ],
    outputs: [{ name: "results", type: "bytes[]" }],
  },
] as const;

export const wethAbi = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "wad", type: "uint256" }], outputs: [] },
] as const;

export const transferEventAbi = [
  {
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

export interface TxRequest {
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
}

export function buildWrapTx(amount: bigint): TxRequest {
  if (amount <= 0n) throw new Error("wrap amount must be positive");
  return { to: TOKENS.WHSK.address, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: amount };
}

export function buildUnwrapTx(amount: bigint): TxRequest {
  if (amount <= 0n) throw new Error("unwrap amount must be positive");
  return { to: TOKENS.WHSK.address, data: encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [amount] }), value: 0n };
}

/** Exact-amount approval to SwapRouter02 (never unlimited). */
export function buildApproveTx(token: Address, amount: bigint, spender: Address = ADDRESSES.swapRouter02): TxRequest {
  if (amount < 0n) throw new Error("approve amount must be >= 0");
  return { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }), value: 0n };
}

export interface SwapParams {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly fee: FeeTier;
  readonly recipient: Address;
  readonly amountIn: bigint;
  readonly amountOutMinimum: bigint;
  /** Unix seconds. */
  readonly deadline: bigint;
}

export function buildSwapTx(p: SwapParams): TxRequest {
  if (p.amountIn <= 0n) throw new Error("amountIn must be positive");
  if (p.amountOutMinimum <= 0n) throw new Error("amountOutMinimum must be positive (no unprotected swaps)");
  if (p.deadline <= 0n) throw new Error("deadline required");
  const inner = encodeFunctionData({
    abi: swapRouter02Abi,
    functionName: "exactInputSingle",
    args: [{ ...p, sqrtPriceLimitX96: 0n }],
  });
  return {
    to: ADDRESSES.swapRouter02,
    data: encodeFunctionData({ abi: swapRouter02Abi, functionName: "multicall", args: [p.deadline, [inner]] }),
    value: 0n,
  };
}

/** Decode eth_call return of multicall([exactInputSingle]) -> amountOut. */
export function decodeSwapCallResult(data: Hex): bigint {
  const results = decodeFunctionResult({ abi: swapRouter02Abi, functionName: "multicall", data });
  const first = results[0];
  if (!first) throw new Error("empty multicall result");
  return decodeAbiParameters([{ type: "uint256" }], first)[0];
}

export interface LogLike {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

/** Sum of ERC20 Transfer(value) of `token` to `to` in a receipt's logs. */
export function sumTransfersTo(logs: readonly LogLike[], token: Address, to: Address): bigint {
  let total = 0n;
  for (const l of logs) {
    if (l.address.toLowerCase() !== token.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: transferEventAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.args.to.toLowerCase() === to.toLowerCase()) total += ev.args.value;
    } catch {
      /* not a Transfer */
    }
  }
  return total;
}

/** Storage layout of the testnet tokens (found by scripts/probe-rpc.ts). */
export const TOKEN_SLOTS: Readonly<Record<string, { balance: bigint; allowance: bigint }>> = {
  [TOKENS.WHSK.address.toLowerCase()]: { balance: 0n, allowance: 1n },
  [TOKENS.USDT.address.toLowerCase()]: { balance: 4n, allowance: 5n },
};

const mapKey = (k: Address, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [k, slot]));
const nestedKey = (owner: Address, spender: Address, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [spender, mapKey(owner, slot)]));
const word = (v: bigint): Hex => pad(toHex(v), { size: 32 });

export interface StateOverrideEntry {
  readonly address: Address;
  readonly balance?: bigint;
  readonly stateDiff?: { slot: Hex; value: Hex }[];
}

/**
 * eth_call state overrides that give `account` a native balance and token balances/allowances to the router.
 * Used ONLY for dry-run simulation; never affects real state.
 */
export function buildStateOverride(
  account: Address,
  nativeBalance: bigint | undefined,
  tokens: readonly { token: Address; balance: bigint; allowance: bigint }[],
): StateOverrideEntry[] {
  const out: StateOverrideEntry[] = [];
  if (nativeBalance !== undefined) out.push({ address: account, balance: nativeBalance });
  for (const t of tokens) {
    const s = TOKEN_SLOTS[t.token.toLowerCase()];
    if (!s) throw new Error(`no storage layout for token ${t.token}`);
    out.push({
      address: t.token,
      stateDiff: [
        { slot: mapKey(account, s.balance), value: word(t.balance) },
        { slot: nestedKey(account, ADDRESSES.swapRouter02, s.allowance), value: word(t.allowance) },
      ],
    });
  }
  return out;
}
