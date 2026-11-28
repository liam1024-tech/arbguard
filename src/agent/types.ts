/**
 * AgentController contract used by the dashboard (src/server, web/) and chat.
 *
 * All types are plain JSON-serializable: no bigint, no Date, no class instances.
 * Token amounts are human decimal strings (e.g. "12.5") unless the field name ends in `Wei`/`Units`
 * (base-unit integer strings). Timestamps are ISO-8601 strings. Block numbers are decimal strings.
 * HSK Chain TESTNET only (chain id 133).
 */

export type FeeTierId = 500 | 3000;
export type RiskAppetite = "low" | "medium" | "high";
export type AssetSymbol = "HSK" | "WHSK" | "USDT";

/** Which token the round trip starts (and ends) in. */
export type LoopDirection =
  /** USDT -> WHSK on buy pool, WHSK -> USDT on sell pool. Profit in USDT. */
  | "USDT_FIRST"
  /** WHSK -> USDT on sell (rich) pool, USDT -> WHSK on buy (cheap) pool. Profit in WHSK. */
  | "WHSK_FIRST";

export type Verdict = "FIRE" | "SKIP";

export interface Balances {
  /** Native HSK (gas token). */
  readonly HSK: string;
  readonly WHSK: string;
  readonly USDT: string;
}

export interface Position {
  readonly asset: AssetSymbol;
  readonly amount: string;
  /** Mark-to-market value in USDT at the current mid price. */
  readonly valueUsdt: string;
}

export interface PnlFigure {
  readonly usdt: string;
  readonly hsk: string;
}

export interface Pnl {
  /** Sum of closed-loop profits net of gas. */
  readonly realized: PnlFigure;
  /** Current portfolio value vs starting portfolio value, minus realized (mark-to-market drift). */
  readonly unrealized: PnlFigure;
  /** Realized losses (positive number = loss) in the current UTC day, in USDT. */
  readonly dailyLoss: string;
}

export interface AgentStatus {
  readonly running: boolean;
  readonly paused: boolean;
  readonly killSwitch: boolean;
  /** "dry-run" unless ARBGUARD_LIVE=1 and the chain guard passed. */
  readonly mode: "dry-run" | "live";
  readonly chainId: number;
  readonly wallet: string;
  readonly balances: Balances;
  readonly positions: readonly Position[];
  readonly pnl: Pnl;
  /** Last block the watcher observed, or null before the first snapshot. */
  readonly lastBlock: string | null;
  readonly lastUpdate: string | null;
  readonly targets: Targets;
  readonly tradesToday: number;
  readonly lastTradeAt: string | null;
  readonly lastError: string | null;
}

export interface PoolPoint {
  readonly fee: FeeTierId;
  /** USDT per WHSK, mid price. */
  readonly mid: number;
}

export interface SpreadPoint {
  readonly ts: string;
  readonly block: string;
  readonly midSpreadBps: number;
  readonly pools: readonly PoolPoint[];
  readonly cheapFee: FeeTierId;
  readonly richFee: FeeTierId;
  /** Best net edge over all sizes and both directions, bps (after quoter fees/impact and gas). */
  readonly bestNetBps: number | null;
  readonly bestDirection: LoopDirection | null;
  /** Best size in the starting token's human units. */
  readonly bestSize: string | null;
}

export interface QuoteLeg {
  readonly pool: FeeTierId;
  readonly tokenIn: "WHSK" | "USDT";
  readonly tokenOut: "WHSK" | "USDT";
  readonly amountIn: string;
  readonly amountOut: string;
  readonly ticksCrossed: number;
  readonly gas: string;
}

export interface CandidateInput {
  readonly direction: LoopDirection;
  /** Size in the starting token (USDT for USDT_FIRST, WHSK for WHSK_FIRST). */
  readonly size: string;
  readonly sizeUsdt: string;
  readonly legs: readonly QuoteLeg[];
  readonly grossBps: number;
  readonly netBps: number;
  readonly netProfit: string;
}

export interface DecisionThresholds {
  readonly poolFeesBps: number;
  readonly slippageBps: number;
  readonly gasBps: number;
  readonly safetyMarginBps: number;
  /** Required net edge (sum of components above), bps. */
  readonly requiredBps: number;
}

export interface DecisionRecord {
  readonly id: string;
  readonly ts: string;
  readonly block: string;
  readonly inputs: {
    readonly midSpreadBps: number;
    readonly pools: readonly PoolPoint[];
    readonly gasPriceWei: string;
    readonly candidates: readonly CandidateInput[];
    readonly chosen: CandidateInput | null;
  };
  readonly thresholds: DecisionThresholds;
  readonly verdict: Verdict;
  readonly reason: string;
  /** Filled after the risk guard runs on a FIRE: approved, or the rule(s) that blocked it. */
  readonly risk?: { readonly approved: boolean; readonly violations: readonly string[] };
}

export type TradeStatus = "simulated" | "confirmed" | "failed" | "unwound" | "partial";

export interface TradeLegRecord {
  readonly step: string;
  readonly pool?: FeeTierId;
  readonly txHash: string | null;
  readonly amountIn: string;
  readonly expectedOut: string;
  readonly minOut: string;
  readonly realizedOut: string | null;
  readonly gasUsed: string | null;
  readonly status: "simulated" | "confirmed" | "reverted" | "error" | "skipped";
  readonly error?: string;
}

export interface TradeRecord {
  readonly id: string;
  readonly ts: string;
  readonly decisionId: string;
  readonly mode: "dry-run" | "live";
  readonly direction: LoopDirection;
  /** Size in the starting token (WHSK for WHSK_FIRST, USDT for USDT_FIRST), human. */
  readonly size: string;
  /**
   * USDT-valued notional of the loop, human: USDT spent (USDT_FIRST) or USDT received on leg 1 (WHSK_FIRST),
   * realized amount when known, else the quoted amount. Written by the executor for new trades; derived on read
   * from the recorded leg amounts for older records (the log file is never rewritten). null only when a legacy
   * record has no leg-1 amounts to derive it from.
   */
  readonly sizeUsdt: string | null;
  readonly legs: readonly TradeLegRecord[];
  readonly status: TradeStatus;
  /** Realized profit in the starting token, net of gas (human). */
  readonly profit: string;
  readonly profitUsdt: string;
  readonly gasCostHsk: string;
  readonly note?: string;
}

export interface RiskConfig {
  /** Max size of one loop in USDT terms. */
  readonly maxPositionUsdt: number;
  /** Stop trading for the UTC day once realized loss exceeds this (USDT). */
  readonly maxDailyLossUsdt: number;
  /** Halt (kill switch) when cumulative PnL from session start drops below -stopLossUsdt. */
  readonly stopLossUsdt: number;
  /** Max allowed slippage per leg vs fresh quote, bps (sets amountOutMinimum). */
  readonly slippageCapBps: number;
  /** Minimum seconds between trades. */
  readonly cooldownSec: number;
  /** Keep at least this much native HSK for gas. */
  readonly minHskReserve: number;
  /** Max trades per UTC day. */
  readonly maxTradesPerDay: number;
  /** Signal safety margin on top of fees/slippage/gas, bps. */
  readonly safetyMarginBps: number;
  readonly killSwitch: boolean;
}

/** One risk-config change attempt, as logged to data/risk-config-changes.jsonl (accepted AND rejected). */
export interface RiskConfigChange {
  readonly ts: string;
  /** Actor: "dashboard", "chat", "operator:...", "agent:stop-loss", ... */
  readonly who: string;
  /** The applied patch when ok; a sanitized echo of the requested patch when rejected. */
  readonly changes: Partial<RiskConfig>;
  /** true = accepted and applied; false = rejected, nothing applied. */
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface SetResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface Targets {
  /** Preferred loop size in USDT terms (upper bound for the size search, still capped by risk). */
  readonly sizeUsdt: number;
  /** Seconds between watcher polls. */
  readonly tradeIntervalSec: number;
  readonly riskAppetite: RiskAppetite;
  readonly assets: readonly AssetSymbol[];
}

export type TargetsInput = Partial<Targets>;

export type AgentEvent =
  | { readonly type: "status"; readonly ts: string; readonly status: AgentStatus }
  | { readonly type: "spread"; readonly ts: string; readonly point: SpreadPoint }
  | { readonly type: "decision"; readonly ts: string; readonly decision: DecisionRecord }
  | { readonly type: "trade"; readonly ts: string; readonly trade: TradeRecord }
  | { readonly type: "risk-config"; readonly ts: string; readonly config: RiskConfig; readonly change: RiskConfigChange }
  | { readonly type: "error"; readonly ts: string; readonly message: string };

export type AgentEventHandler = (event: AgentEvent) => void;

export interface AgentController {
  getStatus(): AgentStatus;
  /** Most recent n spread points, oldest first. */
  getSpreadHistory(n: number): SpreadPoint[];
  /** Most recent n decisions, oldest first. */
  getDecisions(n: number): DecisionRecord[];
  /** Most recent n trades, oldest first. */
  getTrades(n: number): TradeRecord[];
  getRiskConfig(): RiskConfig;
  /** Most recent n risk-config change attempts (accepted and rejected), oldest first. */
  getRiskChanges(n: number): RiskConfigChange[];
  /** Validated against hard ceilings; rejected fields are listed in errors and nothing is applied when !ok. */
  setRiskConfig(partial: Partial<RiskConfig>, who?: string): SetResult;
  setTargets(targets: TargetsInput, who?: string): SetResult;
  pause(): void;
  resume(): void;
  killSwitch(on: boolean, who?: string): void;
  /** Returns an unsubscribe function. */
  subscribe(handler: AgentEventHandler): () => void;
}
