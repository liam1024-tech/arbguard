import type { AgentEvent, AgentStatus, DecisionRecord, RiskConfig, RiskConfigChange, SpreadPoint, TradeRecord } from "../../src/agent/types";
import { LineChart } from "./chart";
import { escapeHtml, fmtNum, fmtSigned, fmtTime, shortHash, txUrl } from "./format";
import "./style.css";

interface Meta {
  demo: boolean;
  chainId: number;
  network: string;
  explorerTxUrl: string;
  llm: boolean;
  authRequired: boolean;
  readOnly?: boolean;
}
interface ChatAction {
  kind: string;
  requested: string;
  ok: boolean;
  errors: string[];
}
interface ChatReply {
  reply: string;
  source: "parser" | "llm";
  actions: ChatAction[];
  ts: string;
  note?: string;
}

const C = {
  blue: "#3987e5",
  orange: "#d95926",
  muted: "#898781",
  good: "#0ca30c",
};

const state = {
  meta: null as Meta | null,
  status: null as AgentStatus | null,
  risk: null as RiskConfig | null,
  spread: [] as SpreadPoint[],
  decisions: [] as DecisionRecord[],
  trades: [] as TradeRecord[],
  riskChanges: [] as RiskConfigChange[],
  /** null = not verified yet; false = server rejected the stored token. */
  tokenOk: null as boolean | null,
  window: 180,
  verdictFilter: "ALL" as "ALL" | "FIRE" | "SKIP",
  expanded: new Set<string>(),
  lastChange: null as { ok: boolean; text: string; ts: string } | null,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function token(): string | null {
  return localStorage.getItem("arbguard.token");
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const t = token();
  if (t && body !== undefined) headers.authorization = `Bearer ${t}`;
  const res = await fetch(path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  const json = (await res.json()) as T & { error?: string };
  if (body !== undefined && res.status === 401) {
    state.tokenOk = false;
    renderOperator();
    throw new Error("operator token required: enter ARBGUARD_API_TOKEN in the Risk guard panel");
  }
  if (body !== undefined && res.ok && t) state.tokenOk = true;
  if (!res.ok && res.status !== 422) throw new Error(json.error ?? res.statusText);
  return json;
}

/** Operator actions possible from this browser? (read-only servers: never; token servers: only with a token.) */
function canOperate(): boolean {
  const m = state.meta;
  if (!m || m.readOnly) return false;
  if (!m.authRequired) return true;
  return token() !== null && state.tokenOk !== false;
}

async function operatorAction(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    state.lastChange = { ok: false, text: err instanceof Error ? err.message : String(err), ts: new Date().toISOString() };
    renderRisk();
  }
}

function renderOperator(): void {
  const m = state.meta;
  const el = $("operator-state");
  const form = $("token-form");
  const t = token();
  if (!m) return;
  if (m.readOnly) {
    el.innerHTML = `operator access: <b class="warn">read-only public view</b>. Pause, kill switch, limit changes and chat are disabled on this server.`;
    form.hidden = true;
  } else if (!m.authRequired) {
    el.innerHTML = `operator access: <b class="ok">open</b> (local server, no token configured)`;
    form.hidden = true;
  } else {
    form.hidden = false;
    el.innerHTML = !t
      ? `operator access: <b class="warn">locked</b>. Enter the API token to pause, kill or change limits.`
      : state.tokenOk === false
        ? `operator access: <b class="bad">token rejected</b>. Check ARBGUARD_API_TOKEN.`
        : `operator access: <b class="ok">token set</b>${state.tokenOk ? " (verified)" : " (verified on first action)"}`;
  }
  const can = canOperate();
  for (const id of ["btn-pause", "btn-kill"]) {
    const b = $<HTMLButtonElement>(id);
    b.disabled = !can;
    b.title = can ? "" : m.readOnly ? "Read-only public view" : "Enter the operator API token first";
  }
  const chatBtn = $("chat-form").querySelector("button");
  const chatIn = $<HTMLInputElement>("chat-input");
  if (chatBtn) (chatBtn as HTMLButtonElement).disabled = !can;
  chatIn.disabled = !can;
  chatIn.placeholder = can ? "e.g. set slippage cap to 30 bps" : m.readOnly ? "chat disabled: read-only public view" : "chat needs the operator API token";
}

function renderRiskChanges(): void {
  const rows = state.riskChanges.slice(-20).reverse();
  $("risk-changes").innerHTML =
    rows
      .map((c) => {
        const patch = Object.entries(c.changes)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(", ");
        return `<li><span class="${c.ok ? "ok" : "bad"}">${c.ok ? "✓ accepted" : "✕ rejected"}</span><span class="mono">${escapeHtml(patch || "(empty)")} <span class="who">by ${escapeHtml(c.who)}</span></span><time>${fmtTime(c.ts)}</time>${
          c.errors.length ? `<span class="errs">${escapeHtml(c.errors.join("; "))}</span>` : ""
        }</li>`;
      })
      .join("") || `<li><span class="empty">No changes recorded yet.</span></li>`;
}

// ---------- header & KPIs ----------

function renderHeader(): void {
  const s = state.status;
  const m = state.meta;
  if (m) {
    $("chain-id").textContent = String(m.chainId);
    $("badge-demo").hidden = !m.demo;
    $("demo-banner").hidden = !m.demo;
    $("chat-mode").textContent = m.llm ? "Claude + command fallback" : "command parser";
  }
  if (!s) return;
  $("badge-mode").textContent = s.mode;
  const st = $("badge-state");
  st.className = "badge badge-state " + (s.killSwitch ? "st-critical" : s.paused ? "st-warning" : "st-good");
  st.innerHTML = s.killSwitch ? "■ KILL SWITCH ON" : s.paused ? "❚❚ paused" : "● running";
  $("last-block").textContent = s.lastBlock ?? "–";
  $("last-update").textContent = fmtTime(s.lastUpdate);
  $("wallet").textContent = s.wallet ? `${s.wallet.slice(0, 8)}…${s.wallet.slice(-4)}` : "–";
  $("wallet").title = s.wallet;
}

function kpi(label: string, value: string, sub: string, tone = ""): string {
  return `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value ${tone}">${value}</div><div class="kpi-sub">${sub}</div></div>`;
}

function renderKpis(): void {
  const s = state.status;
  const r = state.risk;
  if (!s) return;
  const last = state.spread.at(-1);
  const realized = Number(s.pnl.realized.usdt);
  const unreal = Number(s.pnl.unrealized.usdt);
  const loss = Number(s.pnl.dailyLoss);
  const lossPct = r && r.maxDailyLossUsdt > 0 ? Math.min(100, (loss / r.maxDailyLossUsdt) * 100) : 0;
  const lastDecision = state.decisions.at(-1);
  $("kpis").innerHTML = [
    kpi("Realized PnL", `${fmtSigned(realized, 2)} <small>USDT</small>`, `${fmtSigned(s.pnl.realized.hsk, 4)} HSK · net of gas`, realized >= 0 ? "pos" : "neg"),
    kpi("Unrealized PnL", `${fmtSigned(unreal, 2)} <small>USDT</small>`, "mark-to-market drift", unreal >= 0 ? "pos" : "neg"),
    `<div class="kpi"><div class="kpi-label">Daily loss</div><div class="kpi-value">${fmtNum(loss, 2)} <small>/ ${fmtNum(r?.maxDailyLossUsdt ?? 0, 0)} USDT</small></div>
      <div class="meter" role="meter" aria-valuenow="${lossPct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${lossPct}%" class="${lossPct > 80 ? "hot" : ""}"></i></div></div>`,
    kpi("Mid spread", last ? `${fmtNum(last.midSpreadBps, 1)} <small>bps</small>` : "–", lastDecision ? `required ${fmtNum(lastDecision.thresholds.requiredBps, 1)} bps` : "–"),
    kpi("Trades today", String(s.tradesToday), s.lastTradeAt ? `last at ${fmtTime(s.lastTradeAt)} UTC` : "none yet"),
  ].join("");
}

// ---------- chart ----------

const priceChart = new LineChart($("chart-prices"));
const spreadChart = new LineChart($("chart-spread"));
priceChart.onHover((i) => spreadChart.setHover(i));
spreadChart.onHover((i) => priceChart.setHover(i));

function legend(id: string, items: { name: string; color: string; kind?: "line" | "dash" | "dot" }[]): void {
  $(id).innerHTML = items
    .map((it) => `<span class="lg"><i class="lg-${it.kind ?? "line"}" style="--c:${it.color}"></i>${escapeHtml(it.name)}</span>`)
    .join("");
}

function renderChart(): void {
  legend("legend-prices", [
    { name: "0.05% pool mid (USDT/WHSK)", color: C.blue },
    { name: "0.30% pool mid (USDT/WHSK)", color: C.orange },
  ]);
  legend("legend-spread", [
    { name: "Mid spread (bps)", color: C.blue },
    { name: "Required edge", color: C.muted, kind: "dash" },
    { name: "Trade fired", color: C.good, kind: "dot" },
  ]);
  const pts = state.spread.slice(-state.window);
  const xs = pts.map((p) => Date.parse(p.ts));
  const mid = (p: SpreadPoint, fee: number) => p.pools.find((x) => x.fee === fee)?.mid ?? null;
  priceChart.update({
    xs,
    series: [
      { name: "0.05% pool", color: C.blue, values: pts.map((p) => mid(p, 500)) },
      { name: "0.30% pool", color: C.orange, values: pts.map((p) => mid(p, 3000)) },
    ],
    yFormat: (v) => v.toFixed(2),
    scale: "linear",
    directLabels: false,
  });
  const byBlock = new Map(state.decisions.map((d) => [d.block, d]));
  const markers = pts
    .map((p, index) => ({ index, d: byBlock.get(p.block) }))
    .filter((x) => x.d?.verdict === "FIRE" && x.d.risk?.approved !== false)
    .map((x) => ({ index: x.index, label: `Trade fired: ${x.d!.inputs.chosen?.sizeUsdt ?? "?"} USDT` }));
  spreadChart.update({
    xs,
    series: [
      { name: "mid spread", color: C.blue, values: pts.map((p) => p.midSpreadBps) },
      { name: "required", color: C.muted, values: pts.map((p) => byBlock.get(p.block)?.thresholds.requiredBps ?? null), dashed: true, reference: true },
    ],
    markers,
    markerColor: C.good,
    directLabels: false,
    yFormat: (v) => `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} bps`,
    scale: "auto",
  });
}

// ---------- positions & risk ----------

function renderPositions(): void {
  const s = state.status;
  if (!s) return;
  const total = s.positions.reduce((a, p) => a + Number(p.valueUsdt), 0);
  $("positions").innerHTML =
    s.positions
      .map((p) => `<tr><td><span class="asset">${p.asset}</span></td><td class="r mono">${fmtNum(p.amount, p.asset === "USDT" ? 2 : 4)}</td><td class="r mono">${fmtNum(p.valueUsdt, 2)}</td></tr>`)
      .join("") + `<tr class="total"><td>Total</td><td></td><td class="r mono">${fmtNum(total, 2)}</td></tr>`;
}

const LIMITS: [keyof RiskConfig, string, string][] = [
  ["maxPositionUsdt", "Max position", "USDT"],
  ["maxDailyLossUsdt", "Max daily loss", "USDT"],
  ["stopLossUsdt", "Stop-loss", "USDT"],
  ["slippageCapBps", "Slippage cap", "bps"],
  ["cooldownSec", "Cooldown", "s"],
  ["safetyMarginBps", "Safety margin", "bps"],
  ["minHskReserve", "Min HSK reserve", "HSK"],
  ["maxTradesPerDay", "Max trades / day", ""],
];

function renderRisk(): void {
  const r = state.risk;
  const s = state.status;
  if (!r || !s) return;
  $("limits").innerHTML = LIMITS.map(([k, label, unit]) => `<div><dt>${label}</dt><dd class="mono">${fmtNum(r[k] as number, Number.isInteger(r[k]) ? 0 : 2)} <span>${unit}</span></dd></div>`).join("") +
    `<div><dt>Target size</dt><dd class="mono">${fmtNum(s.targets.sizeUsdt, 0)} <span>USDT</span></dd></div>` +
    `<div><dt>Trade interval</dt><dd class="mono">${s.targets.tradeIntervalSec} <span>s</span></dd></div>` +
    `<div><dt>Risk appetite</dt><dd>${s.targets.riskAppetite}</dd></div>` +
    `<div><dt>Assets</dt><dd>${s.targets.assets.join(", ")}</dd></div>`;
  const ks = $("kill-state");
  ks.className = "kill-state " + (r.killSwitch ? "on" : s.paused ? "paused" : "off");
  ks.innerHTML = r.killSwitch
    ? "<b>■ Kill switch ON</b><span>All trading halted. Turn off to allow trades again.</span>"
    : s.paused
      ? "<b>❚❚ Paused</b><span>Watching the market, not trading.</span>"
      : "<b>● Armed</b><span>Trades fire only when edge clears every limit below.</span>";
  const kb = $<HTMLButtonElement>("btn-kill");
  kb.textContent = r.killSwitch ? "Release kill switch" : "Kill switch";
  kb.className = r.killSwitch ? "btn" : "btn btn-danger";
  $("btn-pause").textContent = s.paused ? "Resume" : "Pause";
  renderRiskChanges();
  renderOperator();
  const lc = state.lastChange;
  $("last-change").innerHTML = lc ? `<span class="${lc.ok ? "ok" : "bad"}">${lc.ok ? "✓" : "✕"}</span> ${escapeHtml(lc.text)} <time>${fmtTime(lc.ts)}</time>` : "";
}

// ---------- decisions & trades ----------

function verdictPill(d: DecisionRecord): string {
  if (d.verdict === "FIRE" && d.risk && !d.risk.approved) return `<span class="pill pill-blocked">✕ BLOCKED</span>`;
  return d.verdict === "FIRE" ? `<span class="pill pill-fire">▲ FIRE</span>` : `<span class="pill pill-skip">– SKIP</span>`;
}

function decisionDetail(d: DecisionRecord): string {
  const t = d.thresholds;
  const cands = d.inputs.candidates
    .map(
      (c) =>
        `<tr class="${c === d.inputs.chosen || c.sizeUsdt === d.inputs.chosen?.sizeUsdt ? "chosen" : ""}"><td>${c.direction}</td><td class="r mono">${fmtNum(c.sizeUsdt, 0)}</td><td class="r mono">${fmtNum(c.grossBps, 1)}</td><td class="r mono">${fmtNum(c.netBps, 1)}</td><td class="r mono">${fmtSigned(c.netProfit, 4)}</td></tr>`,
    )
    .join("");
  const pools = d.inputs.pools.map((p) => `${p.fee === 500 ? "0.05%" : "0.30%"}: ${p.mid.toFixed(4)}`).join(" · ");
  return `<div class="detail">
    <div class="detail-col">
      <h4>Threshold build-up</h4>
      <div class="stack">
        <span>pool fees <b>${fmtNum(t.poolFeesBps, 1)}</b></span><span>+ slippage <b>${fmtNum(t.slippageBps, 1)}</b></span>
        <span>+ gas <b>${fmtNum(t.gasBps, 2)}</b></span><span>+ margin <b>${fmtNum(t.safetyMarginBps, 1)}</b></span>
        <span>= required <b>${fmtNum(t.requiredBps, 1)} bps</b></span>
      </div>
      <h4>Market inputs</h4>
      <p class="mono small">mid spread ${fmtNum(d.inputs.midSpreadBps, 2)} bps · ${pools} · gas ${(Number(d.inputs.gasPriceWei) / 1e9).toFixed(3)} gwei</p>
      ${d.risk ? `<h4>Risk guard</h4><p class="small">${d.risk.approved ? "approved" : "blocked: " + escapeHtml(d.risk.violations.join("; "))}</p>` : ""}
    </div>
    <div class="detail-col">
      <h4>Candidates (size search)</h4>
      <table class="tbl mini"><thead><tr><th>Direction</th><th class="r">Size</th><th class="r">Gross bps</th><th class="r">Net bps</th><th class="r">Net profit</th></tr></thead><tbody>${cands}</tbody></table>
    </div>
  </div>`;
}

function renderDecisions(): void {
  const rows = state.decisions
    .filter((d) => state.verdictFilter === "ALL" || d.verdict === state.verdictFilter)
    .slice(-60)
    .reverse();
  $("decisions").innerHTML = rows
    .map((d) => {
      const c = d.inputs.chosen;
      const open = state.expanded.has(d.id);
      return `<tr class="drow ${open ? "open" : ""}" data-id="${d.id}">
        <td class="mono">${fmtTime(d.ts)}</td><td class="mono muted">${d.block}</td><td>${verdictPill(d)}</td>
        <td class="r mono">${fmtNum(d.inputs.midSpreadBps, 1)}</td><td class="r mono muted">${fmtNum(d.thresholds.requiredBps, 1)}</td>
        <td class="r mono">${c ? fmtNum(c.netBps, 1) : "–"}</td><td class="r mono">${c ? fmtNum(c.sizeUsdt, 0) : "–"}</td>
        <td class="reason"><span class="caret">${open ? "▾" : "▸"}</span>${escapeHtml(d.reason)}</td></tr>` + (open ? `<tr class="dexp"><td colspan="8">${decisionDetail(d)}</td></tr>` : "");
    })
    .join("");
}

function legsCell(trade: TradeRecord): string {
  const demo = trade.note?.startsWith("DEMO") ?? false;
  const items = trade.legs.map((leg) => {
    const url = txUrl(leg.txHash);
    const title = demo ? "DEMO: synthetic hash, not on chain" : "Open in HSK testnet explorer";
    const hash = leg.txHash
      ? url
        ? `<a href="${url}" target="_blank" rel="noopener noreferrer" title="${title}">${shortHash(leg.txHash)} ↗</a>`
        : escapeHtml(shortHash(leg.txHash))
      : `<span class="muted">no tx</span>`;
    const st = leg.status === "confirmed" || leg.status === "simulated" ? "" : ` <span class="leg-bad">${escapeHtml(leg.status)}</span>`;
    return `<li><span class="leg-step">${escapeHtml(leg.step)}</span>${hash}${demo && leg.txHash ? `<span class="tag">demo</span>` : ""}${st}</li>`;
  });
  return items.length ? `<ul class="legs">${items.join("")}</ul>` : "–";
}

function renderTrades(): void {
  const rows = state.trades.slice(-40).reverse();
  $("trades").innerHTML =
    rows
      .map((t) => {
        const p = Number(t.profitUsdt);
        const unit = t.direction === "USDT_FIRST" ? "USDT" : "WHSK";
        return `<tr><td class="mono">${fmtTime(t.ts)}</td><td>${t.direction === "USDT_FIRST" ? "USDT → WHSK → USDT" : "WHSK → USDT → WHSK"}<div class="muted small">${escapeHtml(t.mode)}</div></td>
        <td class="r mono">${fmtNum(t.size, unit === "USDT" ? 2 : 4)} <span class="muted">${unit}</span></td>
        <td class="r mono">${t.sizeUsdt !== null && t.sizeUsdt !== undefined ? fmtNum(t.sizeUsdt, 2) : "–"}</td><td><span class="pill pill-${t.status}">${t.status}</span></td>
        <td class="r mono ${p >= 0 ? "pos" : "neg"}">${fmtSigned(p, 4)}</td><td class="r mono muted">${fmtNum(t.gasCostHsk, 5)}</td>
        <td>${legsCell(t)}</td></tr>`;
      })
      .join("") || `<tr><td colspan="8" class="empty">No trades yet.</td></tr>`;
}

// ---------- chat ----------

function addChat(role: "user" | "agent", html: string, extra = ""): void {
  const log = $("chat-log");
  const div = document.createElement("div");
  div.className = `msg msg-${role} ${extra}`;
  div.innerHTML = html;
  log.append(div);
  log.scrollTop = log.scrollHeight;
}

function renderReply(r: ChatReply): void {
  const actions = r.actions
    .map(
      (a) =>
        `<div class="echo ${a.ok ? "ok" : "bad"}"><b>${a.ok ? "✓ APPLIED" : "✕ REJECTED"}</b> ${escapeHtml(a.requested)}${a.errors.length ? `<ul>${a.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>` : ""}</div>`,
    )
    .join("");
  const src = `<span class="src">${r.source === "llm" ? "Claude" : "parser"}</span>`;
  addChat("agent", `${src}<pre>${escapeHtml(r.reply)}</pre>${actions}${r.note ? `<div class="note">${escapeHtml(r.note)}</div>` : ""}`);
  const last = r.actions.at(-1);
  if (last) {
    state.lastChange = { ok: last.ok, text: last.requested + (last.ok ? "" : ` (${last.errors[0] ?? "rejected"})`), ts: r.ts };
    renderRisk();
  }
}

async function sendChat(message: string): Promise<void> {
  addChat("user", escapeHtml(message));
  try {
    renderReply(await api<ChatReply>("/api/chat", { message }));
  } catch (err) {
    addChat("agent", `<pre>Error: ${escapeHtml(err instanceof Error ? err.message : String(err))}</pre>`, "err");
  }
}

const CHIPS = ["show pnl", "why did you skip?", "why did you trade?", "show last 3 decisions", "set slippage cap to 30 bps", "set max daily loss to 500"];

function setupChat(): void {
  $("chips").innerHTML = CHIPS.map((c) => `<button type="button" class="chip">${escapeHtml(c)}</button>`).join("");
  $("chips").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (b) void sendChat(b.textContent ?? "");
  });
  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("chat-input");
    const v = input.value.trim();
    if (!v) return;
    input.value = "";
    void sendChat(v);
  });
  addChat("agent", `<pre>Hi. I control the ArbGuard agent on HSK testnet (chain 133). Ask "help" for commands. Every change I make is checked against the risk guard and echoed back.</pre>`);
}

// ---------- wiring ----------

let pending = false;
function scheduleRender(): void {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    renderAll();
  });
}

function renderAll(): void {
  renderHeader();
  renderKpis();
  renderChart();
  renderPositions();
  renderRisk();
  renderDecisions();
  renderTrades();
}

function cap<T>(arr: T[], max: number): void {
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function onEvent(ev: AgentEvent): void {
  switch (ev.type) {
    case "status":
      state.status = ev.status;
      break;
    case "spread":
      state.spread.push(ev.point);
      cap(state.spread, 2000);
      break;
    case "decision":
      state.decisions.push(ev.decision);
      cap(state.decisions, 600);
      break;
    case "trade":
      state.trades.push(ev.trade);
      cap(state.trades, 300);
      break;
    case "risk-config":
      state.risk = ev.config;
      if (!state.riskChanges.some((c) => c.ts === ev.change.ts && c.who === ev.change.who && JSON.stringify(c.changes) === JSON.stringify(ev.change.changes))) {
        state.riskChanges.push(ev.change);
        cap(state.riskChanges, 200);
      }
      break;
    case "error":
      console.warn("[agent]", ev.message);
      break;
  }
  scheduleRender();
}

function setConn(ok: boolean): void {
  const c = $("conn");
  c.className = "conn " + (ok ? "live" : "");
  c.querySelector("span")!.textContent = ok ? "live" : "reconnecting";
}

async function loadSnapshot(): Promise<void> {
  const snap = await api<{ meta: Meta; status: AgentStatus; risk: RiskConfig; spread: SpreadPoint[]; decisions: DecisionRecord[]; trades: TradeRecord[] }>("/api/snapshot?n=2000");
  state.meta = snap.meta;
  state.riskChanges = await api<RiskConfigChange[]>("/api/risk/changes?n=100");
  state.status = snap.status;
  state.risk = snap.risk;
  state.spread = snap.spread;
  state.decisions = (await api<DecisionRecord[]>("/api/decisions?n=600"));
  state.trades = (await api<TradeRecord[]>("/api/trades?n=300"));
  renderAll();
}

function connect(): void {
  const es = new EventSource("/api/events");
  es.onopen = () => {
    setConn(true);
    void loadSnapshot();
  };
  es.onerror = () => setConn(false);
  for (const t of ["status", "spread", "decision", "trade", "risk-config", "error"]) {
    es.addEventListener(t, (e) => onEvent(JSON.parse((e as MessageEvent<string>).data) as AgentEvent));
  }
}

function setupControls(): void {
  $("window-seg").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    state.window = Number(b.dataset.n);
    for (const x of $("window-seg").querySelectorAll("button")) x.classList.toggle("on", x === b);
    renderChart();
  });
  $("verdict-seg").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    state.verdictFilter = b.dataset.v as typeof state.verdictFilter;
    for (const x of $("verdict-seg").querySelectorAll("button")) x.classList.toggle("on", x === b);
    renderDecisions();
  });
  $("decisions").addEventListener("click", (e) => {
    const tr = (e.target as HTMLElement).closest("tr.drow") as HTMLElement | null;
    if (!tr?.dataset.id) return;
    const id = tr.dataset.id;
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
    renderDecisions();
  });
  $("btn-kill").addEventListener("click", () =>
    operatorAction(async () => {
      const on = !state.risk?.killSwitch;
      if (!on && !confirm("Release the kill switch and allow trading again?")) return;
      const r = await api<{ ok: boolean; killSwitch: boolean }>("/api/kill-switch", { on });
      state.lastChange = { ok: r.ok, text: `kill switch ${on ? "ON" : "OFF"} (dashboard)`, ts: new Date().toISOString() };
      if (state.risk) state.risk = { ...state.risk, killSwitch: r.killSwitch };
      renderAll();
    }),
  );
  $("btn-pause").addEventListener("click", () =>
    operatorAction(async () => {
      await api(state.status?.paused ? "/api/resume" : "/api/pause", {});
      state.status = await api<AgentStatus>("/api/status");
      renderAll();
    }),
  );
  $("token-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("token-input");
    const v = input.value.trim();
    input.value = "";
    if (v) localStorage.setItem("arbguard.token", v);
    state.tokenOk = null;
    renderOperator();
  });
  $("token-clear").addEventListener("click", () => {
    localStorage.removeItem("arbguard.token");
    state.tokenOk = null;
    renderOperator();
  });
}

setupChat();
setupControls();
void loadSnapshot().catch(() => setConn(false));
connect();

// Expose for headless screenshots / debugging.
(window as unknown as { arbguard: unknown }).arbguard = { state, renderAll, sendChat };
