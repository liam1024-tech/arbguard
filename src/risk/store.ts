/**
 * Runtime-adjustable RiskConfig store persisted to data/risk-config.json.
 * Every change attempt (accepted or rejected) is logged with who/when to data/risk-config-changes.jsonl.
 * Fail-safe: a missing file -> defaults; a corrupt/out-of-bounds file -> defaults WITH the kill switch engaged.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RiskConfig, RiskConfigChange, SetResult } from "../agent/types.js";
import { appendJsonl, readJsonlTail } from "../signal/log.js";
import { DEFAULT_RISK_CONFIG, validateFullConfig, validateRiskPatch } from "./config.js";

export const DEFAULT_RISK_CONFIG_PATH = "data/risk-config.json";
export const DEFAULT_RISK_CHANGES_PATH = "data/risk-config-changes.jsonl";

export interface RiskConfigStoreOptions {
  readonly path?: string;
  readonly changesPath?: string;
  /** Disable disk persistence (tests). */
  readonly persist?: boolean;
  readonly now?: () => Date;
}

export type RiskChangeListener = (config: RiskConfig, change: RiskConfigChange) => void;

export class RiskConfigStore {
  readonly path: string;
  readonly changesPath: string;
  readonly loadErrors: string[] = [];
  private config: RiskConfig;
  private readonly persist: boolean;
  private readonly now: () => Date;
  private readonly listeners = new Set<RiskChangeListener>();
  private readonly attemptListeners = new Set<RiskChangeListener>();

  constructor(opts: RiskConfigStoreOptions = {}) {
    this.path = opts.path ?? DEFAULT_RISK_CONFIG_PATH;
    this.changesPath = opts.changesPath ?? DEFAULT_RISK_CHANGES_PATH;
    this.persist = opts.persist ?? true;
    this.now = opts.now ?? (() => new Date());
    this.config = this.load();
  }

  private load(): RiskConfig {
    if (!this.persist || !existsSync(this.path)) return { ...DEFAULT_RISK_CONFIG };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as { config?: unknown };
      const v = validateFullConfig(raw.config);
      if (v.ok) return { ...DEFAULT_RISK_CONFIG, ...v.value } as RiskConfig;
      this.loadErrors.push(...v.errors);
    } catch (e) {
      this.loadErrors.push(`unreadable risk config: ${(e as Error).message}`);
    }
    // Fail safe.
    return { ...DEFAULT_RISK_CONFIG, killSwitch: true };
  }

  get(): RiskConfig {
    return { ...this.config };
  }

  onChange(l: RiskChangeListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Notified on EVERY attempt, accepted or rejected (change.ok tells which); config is the current config. */
  onAttempt(l: RiskChangeListener): () => void {
    this.attemptListeners.add(l);
    return () => this.attemptListeners.delete(l);
  }

  /** Validated, all-or-nothing update. `who` identifies the actor ("chat:<user>", "dashboard", "operator", "agent"). */
  set(patch: unknown, who: string): SetResult {
    const actor = typeof who === "string" && who.trim() ? who.trim().slice(0, 64) : "unknown";
    const v = validateRiskPatch(patch, this.config, actor);
    const change: RiskConfigChange = {
      ts: this.now().toISOString(),
      who: actor,
      changes: v.ok ? v.value! : safeEcho(patch),
      ok: v.ok,
      errors: v.errors,
    };
    if (v.ok) {
      this.config = { ...this.config, ...v.value };
      this.save(change);
    }
    if (this.persist) appendJsonl(this.changesPath, change);
    if (v.ok) for (const l of this.listeners) l(this.get(), change);
    for (const l of this.attemptListeners) l(this.get(), change);
    return { ok: v.ok, errors: v.errors };
  }

  history(n = 50): RiskConfigChange[] {
    return this.persist ? readJsonlTail<RiskConfigChange>(this.changesPath, n) : [];
  }

  private save(change: RiskConfigChange): void {
    if (!this.persist) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, config: this.config, updatedAt: change.ts, updatedBy: change.who }, null, 2) + "\n");
    renameSync(tmp, this.path);
  }
}

/** Echo a rejected patch for the audit log without trusting it (primitives only, bounded size). */
function safeEcho(patch: unknown): Partial<RiskConfig> {
  if (patch === null || typeof patch !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch).slice(0, 20)) {
    if (["number", "boolean"].includes(typeof v)) out[k.slice(0, 40)] = v;
    else if (typeof v === "string") out[k.slice(0, 40)] = v.slice(0, 40);
    else out[k.slice(0, 40)] = `<${typeof v}>`;
  }
  return out as Partial<RiskConfig>;
}
