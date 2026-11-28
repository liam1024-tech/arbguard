/**
 * Probe: does the testnet RPC support eth_call/eth_estimateGas state overrides, and which
 * storage slots hold token balances/allowances? Read-only (no transactions). Prints address prefix only.
 */
import { encodeAbiParameters, keccak256, pad, toHex, encodeFunctionData, decodeFunctionResult, type Address, type Hex } from "viem";
import { getPublicClient, getAccount } from "../src/chain/clients.js";
import { TOKENS, ADDRESSES } from "../src/config/addresses.js";
import { erc20Abi } from "../src/config/abis.js";

const c = getPublicClient();
const me = getAccount().address;
const mapKey = (k: Address, slot: bigint): Hex => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [k, slot]));
const nestedKey = (owner: Address, spender: Address, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [spender, mapKey(owner, slot)]));
const word = (v: bigint): Hex => pad(toHex(v), { size: 32 });

async function findSlot(token: Address, fn: "balanceOf" | "allowance", keyFor: (s: bigint) => Hex): Promise<bigint | null> {
  for (let slot = 0n; slot < 20n; slot++) {
    const args = fn === "balanceOf" ? ([me] as const) : ([me, ADDRESSES.swapRouter02] as const);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: fn, args: args as never });
    const r = await c.call({ to: token, data, stateOverride: [{ address: token, stateDiff: [{ slot: keyFor(slot), value: word(777n) }] }] });
    if (decodeFunctionResult({ abi: erc20Abi, functionName: fn, data: r.data! }) === 777n) return slot;
  }
  return null;
}

console.log("chainId", await c.getChainId(), "gasPrice", await c.getGasPrice(), "wallet", `${me.slice(0, 6)}...${me.slice(-4)}`);
console.log("native balance", await c.getBalance({ address: me }));
for (const [sym, t] of Object.entries(TOKENS)) {
  const bal = await findSlot(t.address, "balanceOf", (s) => mapKey(me, s));
  const alw = await findSlot(t.address, "allowance", (s) => nestedKey(me, ADDRESSES.swapRouter02, s));
  console.log(sym, "balanceSlot", bal, "allowanceSlot", alw);
}
