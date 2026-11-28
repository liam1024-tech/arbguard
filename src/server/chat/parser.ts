/**
 * Deterministic chat command parser. Pure: text in, Intent (or an error message) out.
 */
import type { AssetSymbol, RiskAppetite } from "../../agent/types.js";
import type { Intent } from "./intents.js";

export type ParseResult = { ok: true; intent: Intent } | { ok: false; error: string };

const NUM = String.raw`(-?\d+(?:\.\d+)?)`;

/** Parse a duration like "30", "30s", "2m", "2 min", "1h" into seconds. */
export function parseDurationSec(text: string): number | undefined {
  const m = text.match(new RegExp(`${NUM}\\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)?\\b`, "i"));
  if (!m) return undefined;
  const v = Number(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "ms") return v / 1000;
  if (unit.startsWith("h")) return v * 3600;
  if (unit.startsWith("m")) return v * 60;
  return v;
}

/** Parse "50 bps", "0.5%", "50" (bps) into bps. */
export function parseBps(text: string): number | undefined {
  const m = text.match(new RegExp(`${NUM}\\s*(%|percent|bps|bp|basis points?)?`, "i"));
  if (!m) return undefined;
  const v = Number(m[1]);
  const unit = (m[2] ?? "bps").toLowerCase();
  return unit === "%" || unit === "percent" ? Math.round(v * 100 * 1e6) / 1e6 : v;
}

function firstNumber(text: string): number | undefined {
  const m = text.match(new RegExp(NUM));
  return m ? Number(m[1]) : undefined;
}

function afterKeyword(text: string, re: RegExp): string {
  const m = re.exec(text);
  return m ? text.slice(m.index + m[0].length) : text;
}

function parseCount(text: string, dflt: number): number {
  const n = firstNumber(text);
  return n !== undefined && n > 0 ? Math.min(50, Math.floor(n)) : dflt;
}

const ASSET_ALIASES: Record<string, AssetSymbol> = { hsk: "HSK", whsk: "WHSK", usdt: "USDT" };

export function parseCommand(raw: string): ParseResult {
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!text) return { ok: false, error: "Empty message." };

  // --- safety controls first (most important to get right) ---
  if (/\bkill[- ]?switch\b|\bkill\b|\bemergency stop\b|\bhalt\b/.test(text)) {
    if (/\b(off|disable|deactivate|release|reset|clear)\b/.test(text)) return { ok: true, intent: { kind: "killSwitch", on: false } };
    if (/\b(status|state)\b|\?$/.test(text) && !/\b(on|enable|activate|engage)\b/.test(text)) return { ok: true, intent: { kind: "risk" } };
    return { ok: true, intent: { kind: "killSwitch", on: true } };
  }
  if (/^(pause|stop trading|hold|stop(?![- ]?loss))\b/.test(text) || /\bpause (the )?(agent|trading|bot)\b/.test(text)) return { ok: true, intent: { kind: "pause" } };
  if (/^(resume|unpause|continue|start trading|restart)\b/.test(text) || /\bresume (the )?(agent|trading|bot)\b/.test(text)) return { ok: true, intent: { kind: "resume" } };

  // --- explanations ---
  if (/\bwhy\b/.test(text)) {
    if (/\b(skip|skipped|skipping|hold|held)\b/.test(text) || /\b(didn'?t|did not|not|no|never)\b.*\btrad/.test(text)) return { ok: true, intent: { kind: "why", verdict: "SKIP" } };
    if (/\b(trade|traded|fire|fired|buy|bought|sell|sold|execute)\b/.test(text)) return { ok: true, intent: { kind: "why", verdict: "FIRE" } };
    return { ok: true, intent: { kind: "why", verdict: "LAST" } };
  }

  // --- setters (check before "show" so "set ... position" is not read as a query) ---
  const isSet =
    /^(set|change|update|make|use|limit|cap|put|raise|lower|increase|decrease)\b|\bto\b|=/.test(text) ||
    (/\d/.test(text) && !/^(show|list|why|what|how|get|display|last)\b/.test(text));

  if (/\b(risk )?appetite\b|\brisk (level|mode|profile)\b|^(be )?(more )?(conservative|aggressive)\b/.test(text)) {
    const a: RiskAppetite | undefined = /\b(low|conservative|safe)\b/.test(text)
      ? "low"
      : /\b(high|aggressive)\b/.test(text)
        ? "high"
        : /\b(medium|mid|normal|moderate|default)\b/.test(text)
          ? "medium"
          : undefined;
    if (!a) return { ok: false, error: "Risk appetite must be low, medium or high." };
    return { ok: true, intent: { kind: "setTargets", targets: { riskAppetite: a } } };
  }

  if (/\b(target )?assets?\b|\btrade only\b|\btokens\b/.test(text) && /\b(hsk|whsk|usdt)\b/.test(text)) {
    const found = [...text.matchAll(/\b(whsk|usdt|hsk)\b/g)].map((m) => ASSET_ALIASES[m[1]!]!);
    const assets = [...new Set(found)];
    return { ok: true, intent: { kind: "setTargets", targets: { assets } } };
  }

  if (isSet) {
    if (/\bdaily loss\b|\bmax(imum)? loss\b|\bloss limit\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /loss( limit)?/));
      return v === undefined ? need("max daily loss") : setRisk({ maxDailyLossUsdt: v });
    }
    if (/\bstop[- ]?loss\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /stop[- ]?loss/));
      return v === undefined ? need("stop-loss") : setRisk({ stopLossUsdt: v });
    }
    if (/\bslippage\b/.test(text)) {
      const v = parseBps(afterKeyword(text, /slippage( cap| tolerance| limit)?/));
      return v === undefined ? need("slippage cap") : setRisk({ slippageCapBps: v });
    }
    if (/\bcool ?down\b/.test(text)) {
      const v = parseDurationSec(afterKeyword(text, /cool ?down/));
      return v === undefined ? need("cooldown") : setRisk({ cooldownSec: v });
    }
    if (/\bsafety margin\b|\bmargin\b/.test(text)) {
      const v = parseBps(afterKeyword(text, /margin/));
      return v === undefined ? need("safety margin") : setRisk({ safetyMarginBps: v });
    }
    if (/\b(gas )?reserve\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /reserve/));
      return v === undefined ? need("HSK reserve") : setRisk({ minHskReserve: v });
    }
    if (/\b(max )?trades (per|a) day\b|\bdaily trades\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /day|daily trades/));
      return v === undefined ? need("max trades per day") : setRisk({ maxTradesPerDay: v });
    }
    if (/\bmax(imum)? position\b|\bposition (limit|cap|ceiling)\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /position( limit| cap| ceiling)?/));
      return v === undefined ? need("max position") : setRisk({ maxPositionUsdt: v });
    }
    if (/\b(position|trade|loop|order)? ?size\b/.test(text)) {
      const v = firstNumber(afterKeyword(text, /size/));
      return v === undefined ? need("position size") : { ok: true, intent: { kind: "setTargets", targets: { sizeUsdt: v } } };
    }
    if (/\b(trade )?(frequency|interval)\b|\bpoll\b|\btrade every\b|\bcheck every\b/.test(text)) {
      const v = parseDurationSec(afterKeyword(text, /frequency|interval|every|poll/));
      return v === undefined ? need("trade frequency") : { ok: true, intent: { kind: "setTargets", targets: { tradeIntervalSec: v } } };
    }
  }
  if (/^(trade|check|poll) every\b/.test(text)) {
    const v = parseDurationSec(afterKeyword(text, /every/));
    if (v !== undefined) return { ok: true, intent: { kind: "setTargets", targets: { tradeIntervalSec: v } } };
  }

  // --- queries ---
  if (/\bhelp\b|^\?$|\bcommands\b|what can you do/.test(text)) return { ok: true, intent: { kind: "help" } };
  if (/\bp(&|n)l\b|\bprofit\b|\bpnl\b|\bp and l\b|\bearn(ed|ings)?\b/.test(text)) return { ok: true, intent: { kind: "pnl" } };
  if (/\bpositions?\b|\bbalances?\b|\bholdings\b|\bwallet\b|\bportfolio\b/.test(text)) return { ok: true, intent: { kind: "positions" } };
  if (/\bdecisions?\b|\bverdicts?\b|\bsignals?\b/.test(text)) return { ok: true, intent: { kind: "decisions", n: parseCount(text, 5) } };
  if (/\btrades?\b|\bfills?\b|\bhistory\b/.test(text)) return { ok: true, intent: { kind: "trades", n: parseCount(text, 5) } };
  if (/\b(risk|limits?|config|settings|ceilings?)\b/.test(text)) return { ok: true, intent: { kind: "risk" } };
  if (/\bstatus\b|\bhow are (you|things)\b|\bstate\b/.test(text)) return { ok: true, intent: { kind: "status" } };

  return { ok: false, error: `Sorry, I did not understand "${raw.trim()}". Type "help" for the list of commands.` };
}

function setRisk(patch: Record<string, number>): ParseResult {
  return { ok: true, intent: { kind: "setRisk", patch } };
}
function need(what: string): ParseResult {
  return { ok: false, error: `Please give a value for ${what}, e.g. "set ${what} to 20".` };
}
