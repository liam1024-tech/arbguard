/**
 * Targets validation shared by the real Agent and the MockAgentController (so the demo accepts and rejects
 * exactly what the real agent does). Pure, no I/O.
 */
import { HARD_LIMITS } from "../risk/config.js";
import type { AssetSymbol, Targets } from "./types.js";

export const DEFAULT_TARGETS: Targets = Object.freeze({
  sizeUsdt: 50,
  tradeIntervalSec: 15,
  riskAppetite: "medium",
  assets: Object.freeze(["HSK", "WHSK"]) as readonly AssetSymbol[],
});

export const TARGET_INTERVAL_BOUNDS = Object.freeze({ min: 5, max: 3600 });

export function validateTargets(t: unknown, cur: Targets): { ok: boolean; errors: string[]; value?: Targets } {
  const errors: string[] = [];
  if (t === null || typeof t !== "object" || Array.isArray(t)) return { ok: false, errors: ["targets must be an object"] };
  const out: { -readonly [K in keyof Targets]: Targets[K] } = { ...cur };
  for (const [k, v] of Object.entries(t)) {
    switch (k) {
      case "sizeUsdt":
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) errors.push("sizeUsdt: must be a positive number");
        else if (v > HARD_LIMITS.maxPositionUsdt.max) errors.push(`sizeUsdt: exceeds hard ceiling ${HARD_LIMITS.maxPositionUsdt.max}`);
        else out.sizeUsdt = v;
        break;
      case "tradeIntervalSec":
        if (typeof v !== "number" || !Number.isInteger(v) || v < TARGET_INTERVAL_BOUNDS.min || v > TARGET_INTERVAL_BOUNDS.max) {
          errors.push(`tradeIntervalSec: integer in [${TARGET_INTERVAL_BOUNDS.min}, ${TARGET_INTERVAL_BOUNDS.max}]`);
        } else out.tradeIntervalSec = v;
        break;
      case "riskAppetite":
        if (v !== "low" && v !== "medium" && v !== "high") errors.push("riskAppetite: low|medium|high");
        else out.riskAppetite = v;
        break;
      case "assets":
        if (!Array.isArray(v) || v.length === 0 || v.some((a) => a !== "HSK" && a !== "WHSK" && a !== "USDT")) {
          errors.push("assets: non-empty subset of HSK, WHSK, USDT");
        } else out.assets = [...new Set(v as AssetSymbol[])];
        break;
      default:
        errors.push(`unknown field: ${k}`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [], value: out };
}
