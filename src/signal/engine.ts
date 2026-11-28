/**
 * Signal engine: a PURE function from a loop snapshot + thresholds to a DecisionRecord.
 *
 * Fire rule (per candidate size):
 *   preFeeBps > poolFeesBps + slippageAllowanceBps + gasBps + safetyMarginBps
 * where preFeeBps is the quote-implied loop edge with LP fees added back (so price impact is included,
 * fees are charged exactly once by the threshold). Equivalent to: quoted net bps after fees and gas
 * > slippage allowance + safety margin. Additionally netProfit must be > 0 and the size within caps.
 * Among passing sizes the one with the highest absolute net profit (USDT terms) is chosen.
 */
import type { CandidateInput, DecisionRecord, DecisionThresholds, LoopDirection, QuoteLeg } from "../agent/types.js";
import { fromUnits } from "../lib/math.js";
import type { LoopQuote, LoopSnapshot } from "../watcher/loops.js";

export interface SignalConfig {
  /** Total slippage allowance over both legs, bps (typically 2 x per-leg slippage cap). */
  readonly slippageAllowanceBps: number;
  readonly safetyMarginBps: number;
  readonly minSizeUsdt: number;
  readonly maxSizeUsdt: number;
  readonly allowedDirections: readonly LoopDirection[];
  /** Absolute minimum net profit in USDT terms (default 0). */
  readonly minProfitUsdt?: number;
}

export interface SignalResult {
  readonly record: DecisionRecord;
  /** The quote to execute when verdict === "FIRE". */
  readonly chosen: LoopQuote | undefined;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function thresholdsFor(q: LoopQuote, cfg: SignalConfig): DecisionThresholds {
  const e = q.edge;
  const requiredBps = e.poolFeesBps + cfg.slippageAllowanceBps + e.gasBps + cfg.safetyMarginBps;
  return {
    poolFeesBps: r2(e.poolFeesBps),
    slippageBps: r2(cfg.slippageAllowanceBps),
    gasBps: r2(e.gasBps),
    safetyMarginBps: r2(cfg.safetyMarginBps),
    requiredBps: r2(requiredBps),
  };
}

export function toCandidateInput(q: LoopQuote): CandidateInput {
  const e = q.edge;
  const sym = (addrIsUsdtFirstLeg: boolean): ["USDT" | "WHSK", "USDT" | "WHSK"] =>
    addrIsUsdtFirstLeg ? ["USDT", "WHSK"] : ["WHSK", "USDT"];
  const legs: QuoteLeg[] = q.legs.map((l) => {
    const [tokenIn, tokenOut] = sym(l.direction === "USDT->WHSK");
    return {
      pool: l.fee,
      tokenIn,
      tokenOut,
      amountIn: fromUnits(l.amountIn, 18),
      amountOut: fromUnits(l.amountOut, 18),
      ticksCrossed: l.initializedTicksCrossed,
      gas: l.gasEstimate.toString(),
    };
  });
  return {
    direction: e.direction,
    size: fromUnits(e.amountIn, 18),
    sizeUsdt: e.sizeUsdt.toFixed(4),
    legs,
    grossBps: r2(e.grossBps),
    netBps: r2(e.netBps),
    netProfit: fromUnits(e.netProfit, 18),
  };
}

interface Judged {
  readonly q: LoopQuote;
  readonly t: DecisionThresholds;
  readonly pass: boolean;
  readonly why: string;
}

function judge(q: LoopQuote, cfg: SignalConfig): Judged {
  const e = q.edge;
  const t = thresholdsFor(q, cfg);
  const nums = [e.preFeeBps, e.netBps, e.gasBps, e.sizeUsdt, e.netProfitUsdt];
  if (nums.some((n) => !Number.isFinite(n))) return { q, t, pass: false, why: "non-finite quote values" };
  if (e.sizeUsdt > cfg.maxSizeUsdt + 1e-9) return { q, t, pass: false, why: `size ${e.sizeUsdt.toFixed(2)} > max ${cfg.maxSizeUsdt}` };
  if (e.sizeUsdt < cfg.minSizeUsdt - 1e-9) return { q, t, pass: false, why: `size ${e.sizeUsdt.toFixed(2)} < min ${cfg.minSizeUsdt}` };
  if (!(e.preFeeBps > t.requiredBps)) {
    return {
      q,
      t,
      pass: false,
      why: `edge ${r2(e.preFeeBps)}bps <= required ${t.requiredBps}bps (fees ${t.poolFeesBps} + slippage ${t.slippageBps} + gas ${t.gasBps} + margin ${t.safetyMarginBps})`,
    };
  }
  if (!(e.netProfit > 0n) || e.netProfitUsdt <= (cfg.minProfitUsdt ?? 0)) {
    return { q, t, pass: false, why: `net profit ${e.netProfitUsdt.toFixed(4)} USDT <= min ${cfg.minProfitUsdt ?? 0}` };
  }
  return { q, t, pass: true, why: "pass" };
}

const ZERO_T = (cfg: SignalConfig): DecisionThresholds => ({
  poolFeesBps: 0,
  slippageBps: cfg.slippageAllowanceBps,
  gasBps: 0,
  safetyMarginBps: cfg.safetyMarginBps,
  requiredBps: cfg.slippageAllowanceBps + cfg.safetyMarginBps,
});

export function evaluateSignal(snap: LoopSnapshot, cfg: SignalConfig): SignalResult {
  const base = {
    id: `d-${snap.blockNumber}-${Date.parse(snap.timestamp) || 0}`,
    ts: snap.timestamp,
    block: snap.blockNumber.toString(),
  };
  const inputsBase = {
    midSpreadBps: r2(snap.midSpreadBps),
    pools: snap.pools.map((p) => ({ fee: p.fee, mid: p.midPriceUsdtPerWhsk })),
    gasPriceWei: snap.gasPriceWei.toString(),
  };

  const candidates: LoopQuote[] = [];
  const judged: Judged[] = [];
  const disallowed: string[] = [];
  for (const s of snap.searches) {
    if (!cfg.allowedDirections.includes(s.direction)) {
      disallowed.push(s.direction);
      continue;
    }
    const js = s.evaluated.map((q) => judge(q, cfg));
    judged.push(...js);
    const passing = js.filter((j) => j.pass);
    const bestPass = passing.reduce<Judged | undefined>((b, j) => (!b || j.q.edge.netProfitUsdt > b.q.edge.netProfitUsdt ? j : b), undefined);
    const bestAny = js.reduce<Judged | undefined>((b, j) => (!b || j.q.edge.netProfitUsdt > b.q.edge.netProfitUsdt ? j : b), undefined);
    for (const j of [bestPass, bestAny]) if (j && !candidates.includes(j.q)) candidates.push(j.q);
  }

  const passing = judged.filter((j) => j.pass);
  const chosen = passing.reduce<Judged | undefined>((b, j) => (!b || j.q.edge.netProfitUsdt > b.q.edge.netProfitUsdt ? j : b), undefined);
  const candInputs = candidates.map(toCandidateInput);

  if (chosen) {
    const e = chosen.q.edge;
    return {
      chosen: chosen.q,
      record: {
        ...base,
        inputs: { ...inputsBase, candidates: candInputs, chosen: toCandidateInput(chosen.q) },
        thresholds: chosen.t,
        verdict: "FIRE",
        reason: `${e.direction} ${e.firstFee}->${e.secondFee} size ~${e.sizeUsdt.toFixed(2)} USDT: edge ${r2(e.preFeeBps)}bps > required ${chosen.t.requiredBps}bps, net ~${e.netProfitUsdt.toFixed(4)} USDT`,
      },
    };
  }

  let reason: string;
  let thresholds = ZERO_T(cfg);
  if (judged.length === 0) {
    const errs = snap.searches.flatMap((s) => s.errors);
    reason =
      disallowed.length && snap.searches.every((s) => disallowed.includes(s.direction))
        ? `no allowed direction (disallowed: ${disallowed.join(",")})`
        : `no quotes${errs.length ? `: ${errs[0]}` : ""}`;
  } else {
    // Report the closest miss: the candidate with the smallest shortfall vs its required edge.
    // Prefer sizes inside the caps so the reason names the binding threshold, not the cap.
    const inCap = judged.filter((j) => !j.why.startsWith("size "));
    const pool = inCap.length ? inCap : judged;
    const near = pool.reduce((b, j) =>
      j.q.edge.preFeeBps - j.t.requiredBps > b.q.edge.preFeeBps - b.t.requiredBps ? j : b,
    );
    thresholds = near.t;
    reason = `no size passes; closest ${near.q.edge.direction} ~${near.q.edge.sizeUsdt.toFixed(2)} USDT: ${near.why}`;
  }
  return {
    chosen: undefined,
    record: { ...base, inputs: { ...inputsBase, candidates: candInputs, chosen: null }, thresholds, verdict: "SKIP", reason },
  };
}
