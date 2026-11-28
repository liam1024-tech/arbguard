/** Append-only JSONL decision log (data/decisions.jsonl). Every decision, FIRE or SKIP, is written. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DecisionRecord } from "../agent/types.js";

export const DEFAULT_DECISIONS_PATH = "data/decisions.jsonl";

export function appendJsonl(path: string, row: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(row, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
}

/** Read the last `n` JSON rows of a JSONL file; malformed lines are skipped. */
export function readJsonlTail<T>(path: string, n: number): T[] {
  if (!existsSync(path) || n <= 0) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).slice(-n);
  const out: T[] = [];
  for (const l of lines) {
    try {
      out.push(JSON.parse(l) as T);
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

export class DecisionLog {
  constructor(readonly path: string = DEFAULT_DECISIONS_PATH) {}
  append(d: DecisionRecord): void {
    appendJsonl(this.path, d);
  }
  tail(n: number): DecisionRecord[] {
    return readJsonlTail<DecisionRecord>(this.path, n);
  }
}
