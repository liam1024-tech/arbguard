/**
 * Chat intents: the single path by which chat (deterministic parser or LLM tool calls) reads or changes
 * agent state. Every mutation goes through AgentController.setRiskConfig/setTargets/pause/resume/killSwitch,
 * so controller-side validation and hard ceilings always apply.
 */
import type {
  AgentController,
  AssetSymbol,
  DecisionRecord,
  RiskAppetite,
  RiskConfig,
  SetResult,
  TargetsInput,
} from "../../agent/types.js";

export type RiskField = Exclude<keyof RiskConfig, "killSwitch">;

export type Intent =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "positions" }
  | { kind: "pnl" }
  | { kind: "decisions"; n: number }
  | { kind: "trades"; n: number }
  | { kind: "why"; verdict: "FIRE" | "SKIP" | "LAST" }
  | { kind: "risk" }
  | { kind: "setRisk"; patch: Partial<Record<RiskField, number>> }
  | { kind: "setTargets"; targets: TargetsInput }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "killSwitch"; on: boolean };

export interface ChatAction {
  readonly kind: string;
  /** Human summary of what was requested. */
  readonly requested: string;
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface IntentResult {
  readonly text: string;
  readonly action?: ChatAction;
  /** Structured data for the UI or LLM (status, decisions, ...). */
  readonly data?: unknown;
}

export const RISK_FIELD_LABELS: Record<RiskField, string> = {
  maxPositionUsdt: "max position (USDT)",
  maxDailyLossUsdt: "max daily loss (USDT)",
  stopLossUsdt: "stop-loss (USDT)",
  slippageCapBps: "slippage cap (bps)",
  cooldownSec: "cooldown (s)",
  minHskReserve: "min HSK gas reserve",
  maxTradesPerDay: "max trades per day",
  safetyMarginBps: "safety margin (bps)",
};

export const HELP_TEXT = [
  "Commands:",
  "  show positions | show balances | show pnl | status | show risk",
  "  show last 5 decisions | show last trades",
  "  why did you trade? | why did you skip?",
  "  set position size to 50       (target loop size, USDT)",
  "  set max position to 200       (risk ceiling, USDT)",
  "  set max daily loss to 20 | set stop-loss to 40",
  "  set slippage cap to 30 bps (or 0.3%) | set cooldown to 60s (or 2m)",
  "  risk appetite low|medium|high | set trade frequency to 30s",
  "  target assets WHSK, USDT | pause | resume | kill switch on|off",
].join("\n");

function describePatch(patch: Record<string, unknown>): string {
  return Object.entries(patch)
    .map(([k, v]) => `${RISK_FIELD_LABELS[k as RiskField] ?? k} = ${Array.isArray(v) ? v.join(", ") : String(v)}`)
    .join(", ");
}

function echo(kind: string, requested: string, res: SetResult): IntentResult {
  const text = res.ok ? `OK: ${requested}. Applied.` : `REJECTED: ${requested}.\n- ${res.errors.join("\n- ")}`;
  return { text, action: { kind, requested, ok: res.ok, errors: res.errors } };
}

export function formatDecision(d: DecisionRecord): string {
  const c = d.inputs.chosen;
  const base = `[${d.ts.slice(11, 19)} blk ${d.block}] ${d.verdict}: ${d.reason}`;
  const extra = c ? ` (size ${c.sizeUsdt} USDT, gross ${c.grossBps} bps, net ${c.netBps} bps, spread ${d.inputs.midSpreadBps} bps)` : "";
  const risk = d.risk && !d.risk.approved ? ` Risk blocked: ${d.risk.violations.join("; ")}` : "";
  return base + extra + risk;
}

export function executeIntent(ctrl: AgentController, intent: Intent, who = "chat"): IntentResult {
  switch (intent.kind) {
    case "help":
      return { text: HELP_TEXT };
    case "status": {
      const s = ctrl.getStatus();
      const state = s.killSwitch ? "KILL SWITCH ON" : s.paused ? "paused" : s.running ? "running" : "stopped";
      return {
        text: `Agent ${state} (${s.mode}, chain ${s.chainId}). Last block ${s.lastBlock ?? "n/a"}. Trades today: ${s.tradesToday}. Target size ${s.targets.sizeUsdt} USDT every ${s.targets.tradeIntervalSec}s, appetite ${s.targets.riskAppetite}.`,
        data: s,
      };
    }
    case "positions": {
      const s = ctrl.getStatus();
      const lines = s.positions.map((p) => `  ${p.asset.padEnd(5)} ${p.amount}  (~${p.valueUsdt} USDT)`);
      return { text: `Positions (wallet ${s.wallet}):\n${lines.join("\n")}`, data: { positions: s.positions, balances: s.balances } };
    }
    case "pnl": {
      const p = ctrl.getStatus().pnl;
      return {
        text: `PnL: realized ${p.realized.usdt} USDT (${p.realized.hsk} HSK), unrealized ${p.unrealized.usdt} USDT. Daily loss so far: ${p.dailyLoss} USDT.`,
        data: p,
      };
    }
    case "decisions": {
      const ds = ctrl.getDecisions(intent.n);
      if (ds.length === 0) return { text: "No decisions yet." };
      return { text: `Last ${ds.length} decisions:\n${ds.map(formatDecision).join("\n")}`, data: ds };
    }
    case "trades": {
      const ts = ctrl.getTrades(intent.n);
      if (ts.length === 0) return { text: "No trades yet." };
      const lines = ts.map((t) => `[${t.ts.slice(11, 19)}] ${t.status} ${t.direction} size ${t.size} profit ${t.profitUsdt} USDT`);
      return { text: `Last ${ts.length} trades:\n${lines.join("\n")}`, data: ts };
    }
    case "why": {
      const ds = ctrl.getDecisions(500);
      const match = intent.verdict === "LAST" ? ds.at(-1) : [...ds].reverse().find((d) => d.verdict === intent.verdict);
      if (!match) return { text: intent.verdict === "FIRE" ? "I have not fired any trade in the recent window." : "No matching decision found." };
      const t = match.thresholds;
      return {
        text: `${formatDecision(match)}\nThresholds: fees ${t.poolFeesBps} + slippage ${t.slippageBps} + gas ${t.gasBps} + margin ${t.safetyMarginBps} = required ${t.requiredBps} bps.`,
        data: match,
      };
    }
    case "risk": {
      const r = ctrl.getRiskConfig();
      const lines = (Object.keys(RISK_FIELD_LABELS) as RiskField[]).map((k) => `  ${RISK_FIELD_LABELS[k]}: ${r[k]}`);
      return { text: `Risk limits (kill switch ${r.killSwitch ? "ON" : "off"}):\n${lines.join("\n")}`, data: r };
    }
    case "setRisk":
      return echo("setRisk", `set ${describePatch(intent.patch)}`, ctrl.setRiskConfig(intent.patch, who));
    case "setTargets": {
      const parts = Object.entries(intent.targets).map(([k, v]) => `${k} = ${Array.isArray(v) ? v.join(", ") : String(v)}`);
      return echo("setTargets", `set target ${parts.join(", ")}`, ctrl.setTargets(intent.targets, who));
    }
    case "pause":
      ctrl.pause();
      return echo("pause", "pause trading", { ok: ctrl.getStatus().paused, errors: ctrl.getStatus().paused ? [] : ["controller did not pause"] });
    case "resume": {
      ctrl.resume();
      const s = ctrl.getStatus();
      const res = echo("resume", "resume trading", { ok: !s.paused, errors: s.paused ? ["controller is still paused"] : [] });
      return s.killSwitch ? { ...res, text: res.text + " Note: kill switch is still ON, so no trades will fire." } : res;
    }
    case "killSwitch": {
      ctrl.killSwitch(intent.on, who);
      const on = ctrl.getRiskConfig().killSwitch;
      const ok = on === intent.on;
      const why = !intent.on && on ? "chat may not release the kill switch; use the Release button on the dashboard (or POST /api/kill-switch)" : `kill switch is ${on ? "ON" : "OFF"}`;
      return echo("killSwitch", `kill switch ${intent.on ? "ON" : "OFF"}`, { ok, errors: ok ? [] : [why] });
    }
  }
}

export type { AssetSymbol, RiskAppetite };
