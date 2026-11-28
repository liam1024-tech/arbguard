/**
 * RiskConfig defaults, HARD ceilings/floors and validation.
 * Hard limits are compile-time constants: no runtime path (chat, dashboard, file) can exceed them.
 */
import type { RiskConfig } from "../agent/types.js";

export type { RiskConfig } from "../agent/types.js";

export const DEFAULT_RISK_CONFIG: RiskConfig = Object.freeze({
  maxPositionUsdt: 50,
  maxDailyLossUsdt: 5,
  stopLossUsdt: 10,
  slippageCapBps: 50,
  cooldownSec: 60,
  minHskReserve: 0.05,
  maxTradesPerDay: 50,
  safetyMarginBps: 50,
  killSwitch: false,
});

interface Bound {
  readonly min: number;
  readonly max: number;
  readonly integer?: boolean;
  /** Strictly greater than min. */
  readonly exclusiveMin?: boolean;
}

/** Hard limits. Testnet-sized on purpose. */
export const HARD_LIMITS: Readonly<Record<Exclude<keyof RiskConfig, "killSwitch">, Bound>> = Object.freeze({
  maxPositionUsdt: { min: 0, max: 200, exclusiveMin: true },
  maxDailyLossUsdt: { min: 0, max: 25 },
  stopLossUsdt: { min: 0, max: 50 },
  slippageCapBps: { min: 1, max: 200 },
  cooldownSec: { min: 10, max: 86_400 },
  minHskReserve: { min: 0.01, max: 10 },
  maxTradesPerDay: { min: 1, max: 200, integer: true },
  safetyMarginBps: { min: 10, max: 5_000 },
});

export const RISK_KEYS = Object.freeze(Object.keys(DEFAULT_RISK_CONFIG) as (keyof RiskConfig)[]);

/** Actors whose id starts with "chat" may engage but never release the kill switch. */
export function isChatActor(who: string): boolean {
  return /^chat/i.test(who.trim());
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: string[];
  /** Sanitised partial (only present when ok). */
  readonly value?: Partial<RiskConfig>;
}

/**
 * Validate an untrusted partial update. All-or-nothing: any error rejects the whole update.
 * `current` is used for the kill-switch release rule and cross-field checks.
 */
export function validateRiskPatch(patch: unknown, current: RiskConfig, who: string): ValidationResult {
  const errors: string[] = [];
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: ["patch must be a plain object"] };
  }
  const proto = Object.getPrototypeOf(patch);
  if (proto !== Object.prototype && proto !== null) return { ok: false, errors: ["patch must be a plain object"] };
  const out: Record<string, number | boolean> = {};
  for (const key of Reflect.ownKeys(patch)) {
    if (typeof key !== "string" || !(RISK_KEYS as readonly string[]).includes(key)) {
      errors.push(`unknown field: ${String(key)}`);
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(patch, key);
    if (!desc || !("value" in desc)) {
      errors.push(`${key}: accessors not allowed`);
      continue;
    }
    const v: unknown = desc.value;
    if (key === "killSwitch") {
      if (typeof v !== "boolean") errors.push("killSwitch: must be boolean");
      else if (v === false && current.killSwitch && isChatActor(who)) errors.push("killSwitch: chat may not release the kill switch");
      else out[key] = v;
      continue;
    }
    const b = HARD_LIMITS[key as keyof typeof HARD_LIMITS];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      errors.push(`${key}: must be a finite number`);
      continue;
    }
    if (b.integer && !Number.isInteger(v)) errors.push(`${key}: must be an integer`);
    else if (b.exclusiveMin ? v <= b.min : v < b.min) errors.push(`${key}: ${v} below hard floor ${b.min}${b.exclusiveMin ? " (exclusive)" : ""}`);
    else if (v > b.max) errors.push(`${key}: ${v} exceeds hard ceiling ${b.max}`);
    else out[key] = v;
  }
  if (errors.length === 0) {
    const merged = { ...current, ...out } as RiskConfig;
    if (merged.maxDailyLossUsdt > merged.stopLossUsdt) {
      errors.push(`maxDailyLossUsdt (${merged.maxDailyLossUsdt}) must be <= stopLossUsdt (${merged.stopLossUsdt})`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [], value: out as Partial<RiskConfig> };
}

/** Validate a full config (e.g. loaded from disk). */
export function validateFullConfig(cfg: unknown): ValidationResult {
  if (cfg === null || typeof cfg !== "object") return { ok: false, errors: ["config must be an object"] };
  const missing = RISK_KEYS.filter((k) => !(k in cfg));
  if (missing.length) return { ok: false, errors: missing.map((k) => `missing field: ${k}`) };
  // Validate as an operator patch against defaults with the kill switch engaged (so releasing is allowed).
  return validateRiskPatch(cfg, { ...DEFAULT_RISK_CONFIG, killSwitch: true }, "file");
}
