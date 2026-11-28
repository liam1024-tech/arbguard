import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  pad,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import { ADDRESSES, TOKENS, type FeeTier } from "../src/config/addresses.js";
import { erc20Abi } from "../src/config/abis.js";
import {
  buildStateOverride,
  buildSwapTx,
  Executor,
  probeStateOverride,
  parseL1Fee,
  resolveMode,
  sumTransfersTo,
  swapRouter02Abi,
  TradeLog,
  transferEventAbi,
  wethAbi,
  type ChainPort,
  type LoopPlan,
  type ReceiptLike,
  type StateOverrideEntry,
  type TxRequest,
} from "../src/executor/index.js";
import type { Direction } from "../src/watcher/quotes.js";

const E18 = 10n ** 18n;
const ME: Address = "0x00000000000000000000000000000000000000aa";
const NOW = 1_800_000_000_000;

interface Sent {
  kind: string;
  tx: TxRequest;
  override?: readonly StateOverrideEntry[] | undefined;
}

interface MockOpts {
  chainId?: number;
  /** Quote multiplier per (direction, fee). */
  rate?: (d: Direction, fee: FeeTier) => number;
  /** Return true to make the swap simulation revert for this attempt index (per pool). */
  failSwap?: (fee: FeeTier, tokenIn: Address, n: number) => boolean;
  /** Realized fill vs quote (live receipts). */
  fill?: number;
  allowance?: bigint;
  live?: boolean;
  overrides?: boolean;
  /** OP-stack L1 data fee per receipt (wei). */
  l1Fee?: bigint;
}

function classify(tx: TxRequest): { kind: string; args?: unknown } {
  if (tx.to === ADDRESSES.swapRouter02) {
    const mc = decodeFunctionData({ abi: swapRouter02Abi, data: tx.data });
    const inner = decodeFunctionData({ abi: swapRouter02Abi, data: (mc.args as [bigint, Hex[]])[1][0]! });
    return { kind: "swap", args: { deadline: (mc.args as unknown as [bigint])[0], p: (inner.args as unknown as [Record<string, unknown>])[0] } };
  }
  if (tx.to === TOKENS.WHSK.address && tx.value > 0n) return { kind: "wrap" };
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    return { kind: d.functionName, args: d.args };
  } catch {
    const d = decodeFunctionData({ abi: wethAbi, data: tx.data });
    return { kind: d.functionName, args: d.args };
  }
}

function mockPort(o: MockOpts = {}) {
  const calls: Sent[] = [];
  const sends: Sent[] = [];
  const swapAttempts = new Map<string, number>();
  const rate = o.rate ?? ((d: Direction, fee: FeeTier) => (d === "WHSK->USDT" ? (fee === 500 ? 78 : 54) : fee === 500 ? 1 / 78 : 1 / 54));
  const q = (d: Direction, fee: FeeTier, amt: bigint) => (amt * BigInt(Math.round(rate(d, fee) * 1e9))) / 1_000_000_000n;
  const swapOut = (tx: TxRequest) => {
    const { p } = classify(tx).args as { p: { tokenIn: Address; fee: FeeTier; amountIn: bigint; amountOutMinimum: bigint } };
    const d: Direction = p.tokenIn === TOKENS.WHSK.address ? "WHSK->USDT" : "USDT->WHSK";
    return { p, out: q(d, p.fee, p.amountIn) };
  };
  const receipts = new Map<Hex, ReceiptLike>();
  const port: ChainPort = {
    account: ME,
    chainId: async () => o.chainId ?? 133,
    gasPrice: async () => 1_000_000_000n,
    balances: async () => ({ hsk: E18, whsk: 0n, usdt: 0n }),
    allowance: async () => o.allowance ?? 0n,
    quote: async (d, fee, amt) => q(d, fee, amt),
    async call(tx, override) {
      const c = classify(tx);
      calls.push({ kind: c.kind, tx, override });
      if (c.kind === "balanceOf") {
        if (o.overrides === false) return encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result: 0n });
        return encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result: 123_456_789n });
      }
      if (c.kind !== "swap") return "0x";
      const { p, out } = swapOut(tx);
      const key = `${p.fee}-${p.tokenIn}`;
      const n = swapAttempts.get(key) ?? 0;
      swapAttempts.set(key, n + 1);
      if (o.failSwap?.(p.fee, p.tokenIn, n)) throw new Error("execution reverted: Too little received");
      if (out < p.amountOutMinimum) throw new Error("execution reverted: Too little received");
      return encodeFunctionResult({ abi: swapRouter02Abi, functionName: "multicall", result: [encodeAbiParameters([{ type: "uint256" }], [out])] });
    },
    estimateGas: async (tx) => (classify(tx).kind === "swap" ? 140_000n : 50_000n),
  };
  if (o.live) {
    port.send = async (tx) => {
      const c = classify(tx);
      sends.push({ kind: c.kind, tx });
      const hash = pad(toHex(sends.length), { size: 32 });
      const logs = [];
      if (c.kind === "swap") {
        const { p, out } = swapOut(tx);
        const tokenOut = p.tokenIn === TOKENS.WHSK.address ? TOKENS.USDT.address : TOKENS.WHSK.address;
        const realized = (out * BigInt(Math.round((o.fill ?? 1) * 1e6))) / 1_000_000n;
        logs.push({
          address: tokenOut,
          topics: encodeEventTopics({ abi: transferEventAbi, eventName: "Transfer", args: { from: ADDRESSES.swapRouter02, to: ME } }) as Hex[],
          data: encodeAbiParameters([{ type: "uint256" }], [realized]),
        });
      }
      receipts.set(hash, { status: "success", gasUsed: 100_000n, effectiveGasPrice: 1_000_000_000n, ...(o.l1Fee !== undefined ? { l1Fee: o.l1Fee } : {}), logs });
      return hash;
    };
    port.waitReceipt = async (h) => receipts.get(h)!;
  }
  return { port, calls, sends };
}

const PLAN: LoopPlan = {
  decisionId: "d-1-abc123",
  direction: "WHSK_FIRST",
  firstFee: 500,
  secondFee: 3000,
  amountIn: E18 / 2n,
  wrapAmount: E18 / 2n,
  slippageBps: 50,
  usdtPerWhsk: 66,
};

describe("tx builders", () => {
  it("swap tx carries deadline via multicall and refuses unprotected swaps", () => {
    const tx = buildSwapTx({ tokenIn: TOKENS.WHSK.address, tokenOut: TOKENS.USDT.address, fee: 500, recipient: ME, amountIn: 1n, amountOutMinimum: 1n, deadline: 99n });
    expect(classify(tx).kind).toBe("swap");
    expect((classify(tx).args as { deadline: bigint }).deadline).toBe(99n);
    expect(() => buildSwapTx({ tokenIn: TOKENS.WHSK.address, tokenOut: TOKENS.USDT.address, fee: 500, recipient: ME, amountIn: 1n, amountOutMinimum: 0n, deadline: 99n })).toThrow();
  });
  it("state override sets balance + router allowance slots", () => {
    const o = buildStateOverride(ME, 5n, [{ token: TOKENS.USDT.address, balance: 7n, allowance: 7n }]);
    expect(o[0]).toEqual({ address: ME, balance: 5n });
    expect(o[1]!.stateDiff).toHaveLength(2);
    expect(() => buildStateOverride(ME, 0n, [{ token: ME, balance: 1n, allowance: 1n }])).toThrow(/storage layout/);
  });
  it("sumTransfersTo only counts the right token and recipient", () => {
    const mk = (token: Address, to: Address, v: bigint) => ({
      address: token,
      topics: encodeEventTopics({ abi: transferEventAbi, eventName: "Transfer", args: { from: ME, to } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [v]),
    });
    const logs = [mk(TOKENS.USDT.address, ME, 5n), mk(TOKENS.USDT.address, ADDRESSES.swapRouter02, 9n), mk(TOKENS.WHSK.address, ME, 7n), mk(TOKENS.USDT.address, ME, 1n)];
    expect(sumTransfersTo(logs, TOKENS.USDT.address, ME)).toBe(6n);
  });
});

describe("resolveMode", () => {
  it("is live only with ARBGUARD_LIVE=1 and chain 133", () => {
    expect(resolveMode({}, 133)).toBe("dry-run");
    expect(resolveMode({ ARBGUARD_LIVE: "true" }, 133)).toBe("dry-run");
    expect(resolveMode({ ARBGUARD_LIVE: "1" }, 177)).toBe("dry-run");
    expect(resolveMode({ ARBGUARD_LIVE: "1" }, 1)).toBe("dry-run");
    expect(resolveMode({ ARBGUARD_LIVE: "1" }, 133)).toBe("live");
  });
});

describe("Executor dry-run", () => {
  it("simulates wrap -> approve -> leg1 -> approve -> leg2 with overrides, never sends, logs the trade", async () => {
    const { port, calls } = mockPort();
    const log = new TradeLog(join(mkdtempSync(join(tmpdir(), "ex-")), "trades.jsonl"));
    const ex = new Executor({ port, mode: "dry-run", stateOverride: true, tradeLog: log, now: () => NOW });
    const r = await ex.runLoop(PLAN);
    expect(r.record.status).toBe("simulated");
    expect(r.record.legs.map((l) => l.step)).toEqual(["wrap HSK->WHSK", "approve WHSK", "leg1 WHSK->USDT", "approve USDT", "leg2 USDT->WHSK"]);
    expect(port.send).toBeUndefined();
    // exact approvals
    const approves = calls.filter((c) => c.kind === "approve").map((c) => decodeFunctionData({ abi: erc20Abi, data: c.tx.data }).args as [Address, bigint]);
    expect(approves[0]).toEqual([ADDRESSES.swapRouter02, PLAN.amountIn]);
    expect(approves[1]![1]).toBe(39n * E18); // 0.5 * 78
    // swaps: minOut = quote * (1 - 50bps), deadline = now + 120
    const swaps = calls.filter((c) => c.kind === "swap").map((c) => classify(c.tx).args as { deadline: bigint; p: { amountOutMinimum: bigint } });
    expect(swaps[0]!.p.amountOutMinimum).toBe((39n * E18 * 9950n) / 10000n);
    expect(swaps[0]!.deadline).toBe(BigInt(NOW / 1000 + 120));
    // overrides supplied for the swap simulation
    expect(calls.find((c) => c.kind === "swap")!.override!.some((e) => e.address === TOKENS.WHSK.address)).toBe(true);
    // deltas: HSK spent on wrap + gas; WHSK net positive
    expect(r.deltas.hsk).toBeLessThan(-PLAN.wrapAmount);
    expect(r.deltas.usdt).toBe(0n);
    expect(r.deltas.whsk).toBeGreaterThan(PLAN.wrapAmount); // 0.5 wrapped -> 0.722 back
    expect(Number(r.record.profit)).toBeGreaterThan(0.2);
    expect(r.record.sizeUsdt).toBe("39"); // USDT out of leg 1 (0.5 WHSK * 78)
    expect(log.tail(5)).toHaveLength(1);
    expect(log.tail(5)[0]!.sizeUsdt).toBe("39");
  });

  it("falls back to quote-only when state overrides are unsupported", async () => {
    const { port } = mockPort({ overrides: false });
    expect(await probeStateOverride(port)).toBe(false);
    const ex = new Executor({ port, mode: "dry-run", stateOverride: false, now: () => NOW });
    const r = await ex.runLoop(PLAN);
    expect(r.record.status).toBe("simulated");
    expect(r.record.note).toMatch(/quote-only/);
  });

  it("refuses to run on a non-testnet chain", async () => {
    const { port } = mockPort({ chainId: 177 });
    await expect(new Executor({ port, mode: "dry-run", stateOverride: true }).runLoop(PLAN)).rejects.toThrow(/chain id 177/);
  });

  it("rejects invalid plans", async () => {
    const { port } = mockPort();
    const ex = new Executor({ port, mode: "dry-run", stateOverride: true });
    await expect(ex.runLoop({ ...PLAN, amountIn: 0n })).rejects.toThrow();
    await expect(ex.runLoop({ ...PLAN, secondFee: 500 })).rejects.toThrow();
    await expect(ex.runLoop({ ...PLAN, direction: "USDT_FIRST", firstFee: 3000, secondFee: 500 })).rejects.toThrow(/wrapAmount/);
  });
});

describe("Executor leg failures (inventory risk)", () => {
  it("leg1 revert -> failed, no inventory", async () => {
    const { port } = mockPort({ failSwap: (fee) => fee === 500 });
    const r = await new Executor({ port, mode: "dry-run", stateOverride: true }).runLoop(PLAN);
    expect(r.record.status).toBe("failed");
    expect(r.pendingInventory).toBeNull();
    expect(r.deltas.usdt).toBe(0n);
  });

  it("leg2 retry succeeds", async () => {
    const { port } = mockPort({ failSwap: (fee, _t, n) => fee === 3000 && n === 0 });
    const r = await new Executor({ port, mode: "dry-run", stateOverride: true }).runLoop(PLAN);
    expect(r.record.status).toBe("simulated");
    expect(r.record.legs.some((l) => l.step === "leg2 retry 1" && l.status === "simulated")).toBe(true);
  });

  it("leg2 keeps failing -> unwind on leg1 pool when loss is within limit", async () => {
    // Leg-1 pool round trip is symmetric here (78 and 1/78) minus nothing -> ~0 loss.
    const { port } = mockPort({ failSwap: (fee, tokenIn) => fee === 3000 && tokenIn === TOKENS.USDT.address });
    const r = await new Executor({ port, mode: "dry-run", stateOverride: true }).runLoop({ ...PLAN, maxLeg2Retries: 2 });
    expect(r.record.status).toBe("unwound");
    expect(r.record.legs.filter((l) => l.step.startsWith("leg2")).length).toBe(3);
    expect(r.record.note).toMatch(/unwound on 500 pool/);
    expect(r.pendingInventory).toBeNull();
    expect(r.deltas.usdt).toBe(0n);
  });

  it("leg2 fails and unwind too costly -> partial, hold inventory", async () => {
    const { port } = mockPort({
      failSwap: (fee, tokenIn) => fee === 3000 && tokenIn === TOKENS.USDT.address,
      rate: (d, fee) => (d === "WHSK->USDT" ? (fee === 500 ? 78 : 54) : fee === 500 ? 1 / 90 : 1 / 54), // unwind returns 78/90 -> -13%
    });
    const r = await new Executor({ port, mode: "dry-run", stateOverride: true }).runLoop({ ...PLAN, unwindMaxLossBps: 300 });
    expect(r.record.status).toBe("partial");
    expect(r.pendingInventory).toEqual({ token: "USDT", amount: 39n * E18 });
    expect(r.record.note).toMatch(/holding 39 USDT/);
  });
});

describe("Executor live (mock wallet)", () => {
  it("requires a wallet-enabled port", () => {
    const { port } = mockPort();
    expect(() => new Executor({ port, mode: "live", stateOverride: true })).toThrow(/wallet/);
  });

  it("simulates before each send, records tx hashes and realized amounts from Transfer logs", async () => {
    const { port, calls, sends } = mockPort({ live: true, fill: 0.999 });
    const r = await new Executor({ port, mode: "live", stateOverride: true, now: () => NOW }).runLoop(PLAN);
    expect(r.record.status).toBe("confirmed");
    expect(sends.map((s) => s.kind)).toEqual(["wrap", "approve", "swap", "approve", "swap"]);
    // every send was preceded by a simulation of the same tx without overrides
    for (const s of sends) expect(calls.some((c) => c.tx.data === s.tx.data && c.override === undefined)).toBe(true);
    for (const l of r.record.legs) expect(l.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const leg1 = r.record.legs.find((l) => l.step.startsWith("leg1"))!;
    expect(leg1.realizedOut).toBe("38.961"); // 39 * 0.999
    // leg2 spends the realized (not quoted) leg1 output
    expect(r.record.legs.find((l) => l.step.startsWith("leg2"))!.amountIn).toBe("38.961");
    expect(r.record.gasCostHsk).toBe("0.0005");
  });

  it("includes the OP-stack L1 data fee from receipts in the gas cost", async () => {
    const { port } = mockPort({ live: true, l1Fee: 1_000_000_000n });
    const r = await new Executor({ port, mode: "live", stateOverride: true, now: () => NOW }).runLoop(PLAN);
    expect(r.record.status).toBe("confirmed");
    expect(r.record.gasCostHsk).toBe("0.000500005"); // 5 * (100k gas * 1 gwei + 1 gwei L1 fee)
    expect(r.gasCostWei).toBe(5n * (100_000n * 1_000_000_000n + 1_000_000_000n));
  });

  it("parseL1Fee accepts hex/bigint receipts and ignores junk", () => {
    expect(parseL1Fee({ l1Fee: "0x10cb8dd1f" })).toBe(4508409119n);
    expect(parseL1Fee({ l1Fee: 7n })).toBe(7n);
    expect(parseL1Fee({})).toBe(0n);
    expect(parseL1Fee({ l1Fee: "nope" })).toBe(0n);
    expect(parseL1Fee(null)).toBe(0n);
  });

  it("skips approval when allowance already covers the amount", async () => {
    const { port, sends } = mockPort({ live: true, allowance: 10n ** 30n });
    await new Executor({ port, mode: "live", stateOverride: true }).runLoop({ ...PLAN, wrapAmount: 0n });
    expect(sends.map((s) => s.kind)).toEqual(["swap", "swap"]);
  });

  it("never sends when the simulation reverts", async () => {
    const { port, sends } = mockPort({ live: true, failSwap: (fee) => fee === 500 });
    const r = await new Executor({ port, mode: "live", stateOverride: true }).runLoop({ ...PLAN, wrapAmount: 0n });
    expect(r.record.status).toBe("failed");
    expect(sends.map((s) => s.kind)).toEqual(["approve"]);
  });

  it("realized output below minOut is treated as a failed leg", async () => {
    const { port } = mockPort({ live: true, fill: 0.9 });
    const r = await new Executor({ port, mode: "live", stateOverride: true }).runLoop({ ...PLAN, wrapAmount: 0n });
    expect(r.record.status).toBe("failed");
    expect(r.record.legs.find((l) => l.step.startsWith("leg1"))!.error).toMatch(/< minOut/);
  });
});
