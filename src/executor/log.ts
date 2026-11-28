/** Append-only trade log (data/trades.jsonl): tx hashes, expected/min/realized amounts per step. */
import type { TradeRecord } from "../agent/types.js";
import { appendJsonl, readJsonlTail } from "../signal/log.js";

export const DEFAULT_TRADES_PATH = "data/trades.jsonl";

const isAmount = (s: unknown): s is string => typeof s === "string" && s.trim() !== "" && Number.isFinite(Number(s));

/**
 * USDT-valued notional of a loop from its recorded legs: USDT_FIRST -> the USDT size spent;
 * WHSK_FIRST -> USDT out of leg 1 (realized when known, else quoted). null if the legs do not say.
 */
export function deriveSizeUsdt(t: Pick<TradeRecord, "direction" | "size" | "legs">): string | null {
  const leg1 = t.legs.find((l) => /^leg1\b/.test(l.step));
  if (t.direction === "USDT_FIRST") return isAmount(t.size) ? t.size : isAmount(leg1?.amountIn) ? leg1!.amountIn : null;
  if (!leg1) return null;
  if (isAmount(leg1.realizedOut)) return leg1.realizedOut;
  return isAmount(leg1.expectedOut) && Number(leg1.expectedOut) > 0 ? leg1.expectedOut : null;
}

/** Fill in sizeUsdt for records written before the field existed (read path only). */
export function normalizeTrade(t: TradeRecord): TradeRecord {
  const raw = t as TradeRecord & { sizeUsdt?: string | null };
  if (typeof raw.sizeUsdt === "string") return t;
  return { ...t, sizeUsdt: deriveSizeUsdt(t) };
}

export class TradeLog {
  constructor(readonly path: string = DEFAULT_TRADES_PATH) {}
  append(t: TradeRecord): void {
    appendJsonl(this.path, t);
  }
  /** Last n records, oldest first; legacy rows get a derived sizeUsdt (the file itself is not modified). */
  tail(n: number): TradeRecord[] {
    return readJsonlTail<TradeRecord>(this.path, n).map(normalizeTrade);
  }
}
