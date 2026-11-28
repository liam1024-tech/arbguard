# ArbGuard interfaces (phase 1)

For the next components: signal engine, risk guard, executor, dashboard.
All amounts are `bigint` base units unless a field says "human". **Both WHSK and USDT have 18 decimals on testnet.**
Always take decimals from `TOKENS.*.decimals`; never hardcode 6 for USDT.

## `src/config`

```ts
HSK_TESTNET_CHAIN_ID = 133; HSK_MAINNET_CHAIN_ID = 177 /* refuse */
DEFAULT_RPC_URL = "https://testnet.hsk.xyz"; BROWSER_USER_AGENT: string
hskTestnet: Chain

ADDRESSES = { factory, swapRouter02, quoterV2, multicall, nonfungiblePositionManager, tickLens }
TOKENS = { WHSK: TokenInfo, USDT: TokenInfo }       // TokenInfo { address, symbol, decimals }
type FeeTier = 500 | 3000;  FEE_TIERS: readonly FeeTier[]
POOLS: Record<FeeTier, Address>                      // WHSK/USDT pools
POOL_TOKEN0 = TOKENS.USDT; POOL_TOKEN1 = TOKENS.WHSK // in both pools
factoryAbi, quoterV2Abi, poolAbi, erc20Abi
```

Verified on-chain (block ~36.33M):

| Name | Address |
| --- | --- |
| Factory | 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0 |
| SwapRouter02 | 0xa6914E66690c6794244B5f66a09eAEbf66254237 |
| QuoterV2 | 0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC |
| WHSK (18) | 0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6 |
| USDT (18) | 0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F (not in sdk-core) |
| Pool 500 | 0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab |
| Pool 3000 | 0xc076FB478b77633736738579c7f48D2539604a50 |
| Pool 10000 | 0xEcb84943b34b31A0eAD637D073Bf6AB891c277Fc (exists, liquidity 0, not used) |

## `src/chain`

```ts
getRpcUrl(): string                    // HSK_RPC_URL or default; throws on known mainnet hosts
makeTransport(url?): HttpTransport     // browser UA, retries, 15s timeout
getPublicClient(): PublicClient        // cached singleton
assertTestnet(client?): Promise<void>  // throws unless chainId === 133. Call at startup.
getAccount(): Account                  // from PRIVATE_KEY in .env
getWalletClient(): WalletClient        // executor only
```

## `src/lib` (pure, no I/O, fully unit tested)

```ts
toUnits(value: string | number, decimals): bigint      // exact
fromUnits(units: bigint, decimals): string             // exact
unitsToNumber(units, decimals): number                 // lossy, display only
sqrtPriceX96ToPrice(sqrtP, d0, d1): number             // token1 per token0
sqrtPriceX96ToInversePrice(sqrtP, d0, d1): number      // token0 per token1 (= USDT per WHSK here)
edgeBps(amountIn, amountOut): number                   // signed, 1e-4 bps precision
priceSpreadBps(a, b): number                           // (hi/lo - 1) * 1e4
feeTierToBps(fee); breakEvenSpreadBps(feeA, feeB)      // 500+3000 -> ~35.1 bps
gasCostInQuote(gasUnits, gasPriceWei, quotePerNative, quoteDecimals): bigint
summarize(values): SummaryStats                        // count/min/median/mean/max/stddev

interface RoundTripLegs { buyFee; sellFee; amountIn; baseOut; quoteOut; gasEstimate }
interface CrossPoolEdge {
  buyFee; sellFee; amountIn; baseOut; quoteOut;
  grossProfit; netProfit; gasCostQuote;   // USDT base units
  grossBps; netBps;                        // numbers
  grossProfitHuman; netProfitHuman;        // USDT strings
  profitable: boolean                      // netProfit > 0
}
computeCrossPoolEdge(legs, quoteDecimals, gasCostQuote = 0n): CrossPoolEdge
bestEdge(edges): CrossPoolEdge | undefined
```

Edge semantics: leg 1 spends `amountIn` USDT for WHSK on `buyFee` pool, leg 2 sells exactly that WHSK on
`sellFee` pool. LP fees and price impact are inside the QuoterV2 outputs; gas is subtracted for `net*`.
Not included: slippage between quote and execution, MEV, approval tx gas, failed-tx gas.

## `src/watcher`

```ts
type Client = PublicClient<HttpTransport, Chain>
type Direction = "USDT->WHSK" | "WHSK->USDT"
interface Quote { fee; direction; tokenIn; tokenOut; amountIn; amountOut; sqrtPriceX96After; initializedTicksCrossed; gasEstimate }
interface PoolState { fee; address; sqrtPriceX96; tick; liquidity; midPriceUsdtPerWhsk: number }
interface SizeResult { sizeUsdt: string; amountInUsdt; buys: Quote[]; sells: Quote[]; edges: CrossPoolEdge[]; best?: CrossPoolEdge }
interface MarketSnapshot { timestamp; blockNumber; gasPriceWei; pools: PoolState[]; midSpreadBps; cheapFee; richFee; sizes: SizeResult[] }

quoteExactInputSingle(client, direction, fee, amountIn, { blockNumber? }): Promise<Quote>   // eth_call, no gas
getPoolState(client, fee, opts?) / getPoolStates(client, opts?): Promise<PoolState[]>
quoteRoundTrips(client, sizeUsdt, { blockNumber?, gasPriceWei?, usdtPerHsk? }): Promise<SizeResult>
getQuotes(client, sizeUsdt, opts?): Promise<Quote[]>          // single legs, both tiers/directions
getMarketSnapshot(client, sizesUsdt): Promise<MarketSnapshot> // all reads pinned to one block

startWatcher({ client, sizesUsdt, intervalMs, logPath?, maxIterations?, onSnapshot?, onError? }): { stop(), done }
snapshotToLogRow(snapshot): Record<string, unknown>          // JSONL row shape
toJsonLine(value) / toJsonSafe(value)                         // bigint -> string
```

### JSONL row (`data/spread-log.jsonl`)

```json
{"ts":"ISO","block":"36327591","gasPriceWei":"1001000000","midSpreadBps":4404.6,"cheapFee":3000,"richFee":500,
 "pools":[{"fee":500,"mid":78.10,"tick":-43583,"liquidity":"...","sqrtPriceX96":"..."}],
 "sizes":[{"sizeUsdt":"100",
   "quotes":[{"fee":500,"dir":"USDT->WHSK","in":"...","out":"...","ticksCrossed":0,"gas":"83016"}],
   "edges":[{"buy":3000,"sell":500,"grossBps":4241.4,"netBps":4240.3,"grossUsdt":"42.41","netUsdt":"42.40"}],
   "bestNetBps":4240.3}]}
```

## Notes for next agents

- Signal engine: consume `MarketSnapshot`; size search should be over `quoteRoundTrips` (edge is strongly size-dependent,
  goes negative past ~2.5k USDT at current liquidity). Equivalent WHSK-denominated cycle (sell WHSK on rich pool,
  buy back on cheap pool) lets a wallet funded only with faucet HSK (wrapped to WHSK) trade without USDT.
- Risk guard: re-quote at the latest block right before sending; enforce `amountOutMinimum` from the quote minus a
  tolerance; cap size by `initializedTicksCrossed` and pool liquidity; call `assertTestnet()`.
- Executor: SwapRouter02 `exactInputSingle` (no `deadline` field in the struct for SwapRouter02; use `multicall(deadline, data)`).
  Approve USDT/WHSK to SwapRouter02 first.

# Phase 2: signal, risk, executor, agent

## `src/agent/types.ts` (dashboard/chat contract, plain JSON)

`AgentController { getStatus(); getSpreadHistory(n); getDecisions(n); getTrades(n); getRiskConfig(); getRiskChanges(n);
setRiskConfig(partial, who?) -> {ok, errors[]}; setTargets({sizeUsdt?, tradeIntervalSec?, riskAppetite?, assets?}, who?);
pause(); resume(); killSwitch(on, who?); subscribe(handler) -> unsubscribe }`. Amounts are human decimal strings.
Real implementation: `createAgent({ forceDryRun? })` in `src/agent/index.ts` -> `{ agent, mode, stateOverride, release }`
(`agent.start(ms?)`, `agent.stop()`, `agent.tick()`, `agent.resolveInventory()`). One agent per data dir (`data/agent.lock`).
`who` strings starting with `chat` may engage but never release the kill switch.

## Loops (`src/lib/loop.ts`, `src/watcher/loops.ts`)

`LoopDirection = "USDT_FIRST" | "WHSK_FIRST"`. WHSK_FIRST sells WHSK on the rich pool and buys it back on the cheap pool
(works with HSK-only funding). `getLoopSnapshot(client, {minSizeUsdt, maxSizeUsdt, directions?})` -> per direction a
geometric-grid + ternary size search maximising net profit. `LoopEdge.sizeUsdt` = USDT spent (USDT_FIRST) or USDT
received on leg 1 (WHSK_FIRST). Gas includes 2x21k intrinsic + 2 approvals (`DEFAULT_EXTRA_GAS_UNITS`).

## Signal (`src/signal`)

`evaluateSignal(snapshot, cfg) -> { record: DecisionRecord, chosen? }` (pure). FIRE iff, for some size within caps,
`preFeeBps > poolFeesBps + slippageAllowanceBps + gasBps + safetyMarginBps` and net profit > 0; picks max profit.
`preFeeBps` = quoted loop edge with LP fees added back, so fees are charged once. Every decision -> `data/decisions.jsonl`.

## Risk (`src/risk`)

`checkTrade(proposal, state, config) -> { approved, violations[{rule,message}], stopLossTriggered, wrapAmount }` (pure).
Rules: INVALID_INPUT, KILL_SWITCH, CHAIN (!=133), PENDING_INVENTORY, STOP_LOSS, DAILY_LOSS, DAILY_LOSS_HEADROOM (worst case
at minOut + gas), MAX_POSITION, SLIPPAGE_CAP (per-leg minOut), COOLDOWN, MAX_TRADES, STALE_QUOTE (>30s), BALANCE_START,
BALANCE_GAS (HSK reserve after wrap). `RiskConfigStore` validates against `HARD_LIMITS` (all-or-nothing), persists
`data/risk-config.json`, logs every attempt to `data/risk-config-changes.jsonl`; a tampered file loads defaults with the
kill switch ON.

## Executor (`src/executor`)

`Executor.runLoop(plan)`: [wrap] -> approve(exact) -> leg 1 -> approve(exact) -> leg 2, each step `eth_call`-simulated
before sending; `amountOutMinimum` from a fresh quote and the slippage cap; deadline via `multicall(deadline, data)`.
Leg-2 failure: retry with fresh quotes, then unwind on the leg-1 pool if the loss is <= `unwindMaxLossBps` (300), else
status `partial` + `pendingInventory`. Dry-run (default) never sends and uses `eth_call` state overrides (WHSK
balance/allowance slots 0/1, USDT 4/5; the testnet RPC supports them), else quote-only. Live only if `ARBGUARD_LIVE=1` and
chain id 133. Trades -> `data/trades.jsonl`. `ChainPort` abstracts the chain (mocked in tests).

# Phase 3: interface fixes and server security

## Contract additions (`src/agent/types.ts`)

- `AgentController.getRiskChanges(n): RiskConfigChange[]`: last n risk-config change attempts, oldest first, read from
  `data/risk-config-changes.jsonl`. `RiskConfigChange { ts, who /* actor */, changes /* patch: applied when ok, sanitized
  echo when rejected */, ok /* accepted? */, errors[] }`. Rejected attempts are included and are also pushed to
  subscribers as `risk-config` events (`change.ok === false`, `config` unchanged) via `RiskConfigStore.onAttempt`.
  The mock keeps the same history in memory.
- `TradeRecord.sizeUsdt: string | null`: USDT-valued notional. USDT_FIRST: the USDT size spent. WHSK_FIRST: USDT out of
  leg 1 (`realizedOut`, else `expectedOut`), same definition as `LoopEdge.sizeUsdt`. Written by the executor for new
  trades; `TradeLog.tail()` derives it for older rows with `deriveSizeUsdt()` (`src/executor/log.ts`) without rewriting
  the file. `null` only when a legacy row has no leg-1 amounts.
- `validateTargets(input, current)` and `DEFAULT_TARGETS` live in `src/agent/targets.ts` (re-exported from
  `src/agent/controller.ts`); the real agent and the mock both use it. Size is capped by `maxPositionUsdt` at decision
  time, not rejected at `setTargets`.

## Decision trail: one row per block

`Agent.start()` is idempotent (a second call returns the running loop's promise); concurrent `Agent.tick()` calls share
the in-flight tick; a snapshot at a block `<=` the last decided block records nothing and `tick()` returns `null`. The
last decided block is restored from `decisions.jsonl` on startup. The duplicate rows in
`data/archive-20261128T055236Z/decisions.jsonl` (block 36328266) came from two agent loops writing to one data dir
(independent cooldown clocks: 18.4 s vs 18.0 s); the per-dir lock (`data/agent.lock`) plus the guards above prevent it.

## HTTP API additions (`src/server`)

| Route | Auth | Notes |
| --- | --- | --- |
| `GET /healthz` | open | `{ ok, demo, chainId, mode, running, lastUpdate, readOnly }`, for docker/LB probes |
| `GET /api/risk/changes?n=50` | open | `RiskConfigChange[]`, oldest first |
| `GET /api/snapshot` | open | now also has `riskChanges` (last 50) |
| `GET /api/meta` | open | now also has `readOnly` |
| every `POST /api/*` | see below | pause, resume, kill-switch, risk, targets, chat |

Bind/auth rules (`src/server/security.ts`, `resolveServerSecurity(env)`):

- `ARBGUARD_HOST` (default `127.0.0.1`), `ARBGUARD_PORT` (default 8787). Dashboard, API, SSE and the agent share one port.
- Loopback, no `ARBGUARD_API_TOKEN`: POSTs open (same-origin check still applies).
- `ARBGUARD_API_TOKEN` set (>= 16 chars): every POST needs `Authorization: Bearer <token>` (timing-safe compare) -> 401.
- Non-loopback, no token: public read-only mode, every POST -> 403; `ARBGUARD_CONTROLLER=real` refuses to start
  (also enforced inside `createController`).
- `ARBGUARD_READ_ONLY=1`: every POST -> 403 even with a token.

