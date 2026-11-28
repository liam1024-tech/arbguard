/**
 * PnL accounting in USDT and HSK terms (HSK == WHSK 1:1), mark-to-market at the average pool mid.
 *
 *   realized    = sum of per-loop profits net of gas (USDT at trade-time mid; HSK likewise)
 *   total       = portfolioValue(now, midNow) - portfolioValue(start, midStart)
 *   unrealized  = total - realized   (inventory revaluation: HSK price drift, held inventory)
 *   dailyLoss   = max(0, -sum of today's (UTC) realized profits), in USDT
 * Pure apart from its own in-memory state; no I/O.
 */
import { fromUnits } from "../lib/math.js";

export interface PortfolioUnits {
  readonly hsk: bigint;
  readonly whsk: bigint;
  readonly usdt: bigint;
}

export interface RealizedEntry {
  readonly ts: string;
  readonly profitUsdt: number;
  readonly profitHsk: number;
  /** Entries restored from a previous session count for daily limits but not session PnL. */
  readonly prior?: boolean;
}

export interface PnlSnapshot {
  readonly realizedUsdt: number;
  readonly realizedHsk: number;
  readonly unrealizedUsdt: number;
  readonly unrealizedHsk: number;
  readonly totalUsdt: number;
  readonly totalHsk: number;
  readonly valueUsdt: number;
  readonly valueHsk: number;
  readonly dailyLossUsdt: number;
}

const n = (x: bigint) => Number(fromUnits(x, 18));

export function portfolioValueUsdt(p: PortfolioUnits, usdtPerHsk: number): number {
  return (n(p.hsk) + n(p.whsk)) * usdtPerHsk + n(p.usdt);
}

export const utcDay = (iso: string | number) => new Date(iso).toISOString().slice(0, 10);

export class PnlTracker {
  private readonly entries: RealizedEntry[] = [];
  private startValueUsdt: number;
  private startValueHsk: number;

  constructor(start: PortfolioUnits, startMid: number) {
    if (!(startMid > 0)) throw new Error("startMid must be positive");
    this.startValueUsdt = portfolioValueUsdt(start, startMid);
    this.startValueHsk = this.startValueUsdt / startMid;
  }

  /** Re-base the starting portfolio (e.g. after the first real balance read). */
  rebase(start: PortfolioUnits, mid: number): void {
    this.startValueUsdt = portfolioValueUsdt(start, mid);
    this.startValueHsk = this.startValueUsdt / mid;
  }

  record(e: RealizedEntry): void {
    if (!Number.isFinite(e.profitUsdt) || !Number.isFinite(e.profitHsk)) throw new Error("non-finite PnL entry");
    this.entries.push(e);
  }

  sessionRealized(): { usdt: number; hsk: number } {
    let usdt = 0;
    let hsk = 0;
    for (const e of this.entries) if (!e.prior) {
      usdt += e.profitUsdt;
      hsk += e.profitHsk;
    }
    return { usdt, hsk };
  }

  dailyLossUsdt(nowMs: number): number {
    const day = utcDay(nowMs);
    const sum = this.entries.filter((e) => utcDay(e.ts) === day).reduce((s, e) => s + e.profitUsdt, 0);
    return Math.max(0, -sum);
  }

  tradesOn(nowMs: number): number {
    const day = utcDay(nowMs);
    return this.entries.filter((e) => utcDay(e.ts) === day).length;
  }

  snapshot(current: PortfolioUnits, mid: number, nowMs: number): PnlSnapshot {
    const r = this.sessionRealized();
    const valueUsdt = portfolioValueUsdt(current, mid);
    const valueHsk = mid > 0 ? valueUsdt / mid : 0;
    const totalUsdt = valueUsdt - this.startValueUsdt;
    const totalHsk = valueHsk - this.startValueHsk;
    return {
      realizedUsdt: r.usdt,
      realizedHsk: r.hsk,
      unrealizedUsdt: totalUsdt - r.usdt,
      unrealizedHsk: totalHsk - r.hsk,
      totalUsdt,
      totalHsk,
      valueUsdt,
      valueHsk,
      dailyLossUsdt: this.dailyLossUsdt(nowMs),
    };
  }
}
