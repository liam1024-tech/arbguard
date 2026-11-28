/**
 * Hard ceilings used by the MockAgentController. The real controller (src/agent) enforces its own
 * ceilings from the risk guard; these mirror them so the demo UI and chat behave the same way.
 */
import type { AssetSymbol, RiskConfig, Targets, TargetsInput } from "../../agent/types.js";

export interface Range {
  readonly min: number;
  readonly max: number;
  readonly unit: string;
}

export const RISK_CEILINGS: Readonly<Record<Exclude<keyof RiskConfig, "killSwitch">, Range>> = {
  maxPositionUsdt: { min: 1, max: 1000, unit: "USDT" },
  maxDailyLossUsdt: { min: 0, max: 100, unit: "USDT" },
  stopLossUsdt: { min: 0, max: 200, unit: "USDT" },
  slippageCapBps: { min: 1, max: 200, unit: "bps" },
  cooldownSec: { min: 5, max: 86_400, unit: "s" },
  minHskReserve: { min: 0.05, max: 100, unit: "HSK" },
  maxTradesPerDay: { min: 0, max: 500, unit: "trades" },
  safetyMarginBps: { min: 0, max: 1000, unit: "bps" },
};

export const TARGET_CEILINGS = {
  sizeUsdt: { min: 1, max: 1000, unit: "USDT" },
  tradeIntervalSec: { min: 5, max: 3600, unit: "s" },
} as const satisfies Record<string, Range>;

export const VALID_ASSETS: readonly AssetSymbol[] = ["HSK", "WHSK", "USDT"];

function checkRange(name: string, value: unknown, range: Range, errors: string[]): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push(`${name}: must be a finite number`);
    return;
  }
  if (value < range.min || value > range.max) {
    errors.push(`${name}: ${value} ${range.unit} is outside the allowed range [${range.min}, ${range.max}] ${range.unit}`);
  }
}

export function validateRiskPatch(patch: Partial<RiskConfig>): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key === "killSwitch") {
      if (typeof value !== "boolean") errors.push("killSwitch: must be boolean");
      continue;
    }
    const range = (RISK_CEILINGS as Record<string, Range | undefined>)[key];
    if (!range) {
      errors.push(`${key}: unknown risk parameter`);
      continue;
    }
    checkRange(key, value, range, errors);
  }
  if (Object.keys(patch).length === 0) errors.push("no changes given");
  return errors;
}

export function validateTargets(input: TargetsInput, current: Targets, risk: RiskConfig): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case "sizeUsdt":
        checkRange(key, value, TARGET_CEILINGS.sizeUsdt, errors);
        if (typeof value === "number" && value > risk.maxPositionUsdt) {
          errors.push(`sizeUsdt: ${value} USDT exceeds risk maxPositionUsdt (${risk.maxPositionUsdt} USDT)`);
        }
        break;
      case "tradeIntervalSec":
        checkRange(key, value, TARGET_CEILINGS.tradeIntervalSec, errors);
        break;
      case "riskAppetite":
        if (value !== "low" && value !== "medium" && value !== "high") errors.push("riskAppetite: must be low, medium or high");
        break;
      case "assets":
        if (!Array.isArray(value) || value.length === 0) errors.push("assets: must be a non-empty list");
        else {
          for (const a of value) if (!VALID_ASSETS.includes(a as AssetSymbol)) errors.push(`assets: unsupported asset ${String(a)}`);
          if (!value.includes("WHSK") && !value.includes("USDT")) errors.push("assets: must include WHSK or USDT");
        }
        break;
      default:
        errors.push(`${key}: unknown target`);
    }
  }
  if (Object.keys(input).length === 0) errors.push("no changes given");
  void current;
  return errors;
}
