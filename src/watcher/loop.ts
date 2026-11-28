import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getMarketSnapshot, type Client, type MarketSnapshot } from "./quotes.js";
import { toJsonLine } from "./serialize.js";

export interface WatcherOptions {
  readonly client: Client;
  readonly sizesUsdt: readonly string[];
  readonly intervalMs: number;
  /** JSONL output path; omit to disable file logging. */
  readonly logPath?: string;
  /** Stop after N successful snapshots (default: run until stop()). */
  readonly maxIterations?: number;
  readonly onSnapshot?: (s: MarketSnapshot) => void | Promise<void>;
  readonly onError?: (err: unknown) => void;
}

export interface WatcherHandle {
  stop(): void;
  /** Resolves when the loop exits. */
  readonly done: Promise<void>;
}

/** Compact row written to the JSONL log (one per snapshot). */
export function snapshotToLogRow(s: MarketSnapshot): Record<string, unknown> {
  return {
    ts: s.timestamp,
    block: s.blockNumber,
    gasPriceWei: s.gasPriceWei,
    midSpreadBps: s.midSpreadBps,
    cheapFee: s.cheapFee,
    richFee: s.richFee,
    pools: s.pools.map((p) => ({
      fee: p.fee,
      mid: p.midPriceUsdtPerWhsk,
      tick: p.tick,
      liquidity: p.liquidity,
      sqrtPriceX96: p.sqrtPriceX96,
    })),
    sizes: s.sizes.map((r) => ({
      sizeUsdt: r.sizeUsdt,
      quotes: [...r.buys, ...r.sells].map((q) => ({
        fee: q.fee,
        dir: q.direction,
        in: q.amountIn,
        out: q.amountOut,
        ticksCrossed: q.initializedTicksCrossed,
        gas: q.gasEstimate,
      })),
      edges: r.edges.map((e) => ({
        buy: e.buyFee,
        sell: e.sellFee,
        grossBps: e.grossBps,
        netBps: e.netBps,
        grossUsdt: e.grossProfitHuman,
        netUsdt: e.netProfitHuman,
      })),
      bestNetBps: r.best?.netBps,
    })),
  };
}

export function startWatcher(opts: WatcherOptions): WatcherHandle {
  let stopped = false;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    wake?.();
  };
  const done = (async () => {
    if (opts.logPath) await mkdir(dirname(opts.logPath), { recursive: true });
    let n = 0;
    while (!stopped) {
      const started = Date.now();
      try {
        const snap = await getMarketSnapshot(opts.client, opts.sizesUsdt);
        if (opts.logPath) await appendFile(opts.logPath, toJsonLine(snapshotToLogRow(snap)));
        await opts.onSnapshot?.(snap);
        n++;
        if (opts.maxIterations !== undefined && n >= opts.maxIterations) break;
      } catch (err) {
        opts.onError?.(err);
      }
      const wait = Math.max(0, opts.intervalMs - (Date.now() - started));
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  })();
  return { stop, done };
}
