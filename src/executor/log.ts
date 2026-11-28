/** Append-only trade log (data/trades.jsonl): tx hashes, expected/min/realized amounts per step. */
import type { TradeRecord } from "../agent/types.js";
import { appendJsonl, readJsonlTail } from "../signal/log.js";

export const DEFAULT_TRADES_PATH = "data/trades.jsonl";

export class TradeLog {
  constructor(readonly path: string = DEFAULT_TRADES_PATH) {}
  append(t: TradeRecord): void {
    appendJsonl(this.path, t);
  }
  tail(n: number): TradeRecord[] {
    return readJsonlTail<TradeRecord>(this.path, n);
  }
}
