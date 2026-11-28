# ArbGuard

**A risk-first autonomous arbitrage agent for HSKSwap. It writes down why it trades, and a separate risk guard decides whether it may.**

ArbGuard watches the two HSKSwap WHSK/USDT pools (0.05% and 0.30% fee tiers) on **HSK Chain TESTNET (chain id 133)**
and quotes a two-leg round trip between them. Two things set it apart from a plain arbitrage bot:

1. **Decision trail.** Every block the agent evaluates produces one `DecisionRecord` (FIRE or SKIP). The record holds the
   inputs (pool mids, gas price, every candidate size with per-leg quotes), the threshold build-up (pool fees +
   slippage + gas + safety margin = required edge), a plain-English reason, and, for a FIRE, the risk guard's verdict
   with each rule that blocked it. Records are appended to `data/decisions.jsonl` and streamed to the dashboard.
2. **Risk guard.** Before anything reaches the executor, a pure function (`checkTrade` in `src/risk/guard.ts`)
   re-checks the proposal against hard limits, independently of the signal. Hard ceilings are compile-time constants,
   so chat, dashboard, API and config file cannot raise them. Chat can engage the kill switch but cannot release it.
   A corrupt config file fails safe with the kill switch engaged. Unresolved inventory from a failed leg blocks all
   new loops.

It has run one real loop on testnet: five confirmed transactions, ending with more WHSK than it started with
([Live proof](#live-proof)). It is a testnet project. The edge it found comes from thin, barely-traded pools and does not
show that a mainnet edge exists ([Honest limitations](#honest-limitations)).

![ArbGuard live dashboard after the real testnet loop, kill switch engaged](docs/screenshots/live-dashboard.png)

*Real agent in live mode on testnet after its one loop: realized PnL, the five tx links in the trade log, the kill
switch latched, and every later FIRE shown as BLOCKED.*

---

## Contents

- [Why risk-first](#why-risk-first)
- [Architecture](#architecture)
- [How the signal decides](#how-the-signal-decides)
- [How the risk guard works](#how-the-risk-guard-works)
- [Chat interface](#chat-interface)
- [Live proof](#live-proof)
- [Testnet addresses](#testnet-addresses)
- [How to run](#how-to-run)
- [Tests](#tests)
- [Honest limitations](#honest-limitations)
- [Reference: scripts, env vars, layout, API](#reference)

## Why risk-first

An autonomous agent that holds keys should be judged by what it refuses to do as much as by what it earns. On a
thin AMM pool the dangerous cases are easy to list: a stale quote, a leg that reverts and leaves the agent holding the
wrong token, a repeat trade into a pool the first trade already moved, a loss streak, or an operator (or an LLM)
loosening limits mid-session. ArbGuard handles these in the order of the pipeline:

- The **signal** only says "this looks profitable after costs". It never sends anything.
- The **risk guard** is a separate pure function that does not trust the signal's USDT figures. It recomputes size
  and worst-case loss from the raw amounts and reports every rule that fails, not just the first one.
- The **executor** runs only on an approved verdict. It re-quotes each leg just before sending, sets
  `amountOutMinimum` from the slippage cap, approves exact amounts (no unlimited approvals), and simulates each step
  with `eth_call` before broadcasting.
- **Every decision is logged**, so "why did it trade?" and "why didn't it?" can be answered after the fact from
  `data/decisions.jsonl`, not from memory.

## Architecture

![ArbGuard architecture](docs/architecture.png)

Rendered from [`docs/architecture.mmd`](docs/architecture.mmd) (also available as [SVG](docs/architecture.svg)).
Mermaid source:

```mermaid
flowchart TB
    POOLS[("HSKSwap WHSK/USDT pools<br/>0.05% and 0.30% · QuoterV2<br/>HSK Chain TESTNET, chain id 133")]
    W["Watcher<br/>pool mids + two-leg loop quotes<br/>several sizes, both directions"]
    S["Signal engine (pure function)<br/>FIRE only if edge &gt; fees + slippage + gas + margin"]
    G{{"RISK GUARD (pure, independent of the signal)<br/>kill switch · chain 133 · pending inventory · stop-loss<br/>daily loss · max position · slippage cap · cooldown<br/>trades/day · stale quote · balances + HSK reserve"}}
    X["Executor<br/>eth_call-simulate every step, then send<br/>wrap → approve → leg 1 → approve → leg 2"]
    R[("HSKSwap SwapRouter02<br/>(live only: ARBGUARD_LIVE=1 and chain 133)")]
    B["BLOCKED<br/>violated rules recorded · nothing sent"]

    DL[("data/decisions.jsonl<br/>every FIRE / SKIP with inputs,<br/>thresholds, reason, risk verdict")]
    TL[("data/trades.jsonl<br/>every leg: tx hash, minOut,<br/>expected / realized out, gas")]
    RC[("data/risk-config.json<br/>validated against HARD_LIMITS<br/>+ risk-config-changes.jsonl audit")]
    UI["Dashboard + chat (HTTP API, SSE)<br/>parser or LLM → same controller methods"]

    POOLS --> W --> S
    S -- "FIRE" --> G
    S -- "SKIP" --> DL
    G -- "approved" --> X
    G -- "any violation" --> B
    B --> DL
    G -- "approved" --> DL
    X --> R
    X --> TL
    RC -. "limits" .-> G
    UI -- "set limits · pause · kill switch" --> RC
    DL --> UI
    TL --> UI

    classDef guard fill:#7f1d1d,stroke:#f87171,stroke-width:4px,color:#ffffff;
    classDef block fill:#fee2e2,stroke:#b91c1c,stroke-width:2px,color:#7f1d1d;
    classDef log fill:#e2e8f0,stroke:#475569,color:#0f172a;
    classDef chain fill:#d1fae5,stroke:#047857,color:#064e3b;
    classDef step fill:#ffffff,stroke:#334155,color:#0f172a;
    class G guard;
    class B block;
    class DL,TL,RC log;
    class POOLS,R chain;
    class W,S,X,UI step;
```

| Component | Code | Role |
| --- | --- | --- |
| Watcher | `src/watcher/` | Reads both pools' state and quotes full loops through QuoterV2, all pinned to one block. Searches sizes with a geometric grid plus ternary refinement. |
| Signal engine | `src/signal/engine.ts` | Pure function `evaluateSignal(snapshot, cfg)`: returns a `DecisionRecord` (FIRE/SKIP) and the chosen quote. |
| Risk guard | `src/risk/guard.ts`, `src/risk/config.ts`, `src/risk/store.ts` | Pure function `checkTrade(proposal, state, config)` plus the hard-limited, persisted config store. |
| Executor | `src/executor/` | Runs [wrap] → approve → leg 1 → approve → leg 2. Dry-run simulates with `eth_call` state overrides and never sends. |
| Agent controller | `src/agent/controller.ts` | One watch → signal → guard → execute → record iteration per tick. Tracks PnL, cooldown, daily counters, pending inventory. |
| Dashboard / API / chat | `src/server/`, `web/` | Localhost HTTP API + SSE, dark dashboard, deterministic chat parser, optional Claude tool-calling layer. |

## How the signal decides

For each allowed direction the watcher quotes a loop at several sizes up to
`min(target size, maxPositionUsdt)`:

- `WHSK_FIRST`: sell WHSK on the rich pool, buy it back on the cheap pool. Profit is in WHSK.
- `USDT_FIRST`: the mirror image. Profit is in USDT. It is only enabled when USDT is among the target assets.

The fire rule (`src/signal/engine.ts`), per candidate size:

```
preFeeBps  >  poolFeesBps + slippageAllowanceBps + gasBps + safetyMarginBps      (= requiredBps)
and netProfit > 0 (USDT terms) and size within [min, max]
```

- `preFeeBps` is the quote-implied loop edge with LP fees added back, so price impact is included and fees are
  charged exactly once, by the threshold.
- `slippageAllowanceBps` = 2 × `slippageCapBps` (one allowance per leg).
- `safetyMarginBps` = `safetyMarginBps` × risk-appetite multiplier (low ×2, medium ×1, high ×0.5), never below
  the hard floor of 10 bps.
- `gasBps` = the estimated gas for both swaps, valued in the start token, as bps of size.

Among passing sizes the one with the highest net profit wins. If none passes, the SKIP record names the closest
miss and the threshold it failed.

The real FIRE that led to the live loop (`data/decisions.jsonl`, block 36329254):

```
WHSK_FIRST 500->3000 size ~3.00 USDT: edge 4402.14bps > required 262.79bps, net ~1.0861 USDT
thresholds: fees 34.98 + slippage 100 + gas 77.81 + margin 50 = 262.79 bps
inputs: 0.05% pool mid 78.10 USDT/WHSK, 0.30% pool mid 54.22 USDT/WHSK (mid spread 4405.07 bps), gas price 1.001 gwei
```

## How the risk guard works

`checkTrade()` runs on every FIRE before the executor is called. It is pure (no I/O) and recomputes the trade size in
USDT and the worst-case loss (final leg filling at exactly `minOut`, plus gas valued at the highest pool mid) from raw
base-unit amounts. It evaluates every rule and returns all violations, so a blocked row shows each reason at once.
The controller adds one more check, `PAUSED`, when the operator has paused the agent. The resulting
`risk: { approved, violations }` is stored in the decision record.

| Rule | Blocks when |
| --- | --- |
| `INVALID_INPUT` | The proposal is malformed: unknown direction, non-positive amounts, `minOut > expectedOut`, non-finite numbers, negative balances. |
| `KILL_SWITCH` | The kill switch is engaged. |
| `CHAIN` | The chain id is not 133. |
| `PENDING_INVENTORY` | A previous loop's leg 2 failed and its inventory was not unwound. It also applies after a restart in live mode if the last live trade is `partial`. |
| `STOP_LOSS` | Session realized PnL ≤ −`stopLossUsdt`. The controller then **latches the kill switch** (`agent:stop-loss`). |
| `DAILY_LOSS` / `DAILY_LOSS_HEADROOM` | Today's realized loss ≥ the max, or today's loss + this trade's worst case would exceed it. |
| `MAX_POSITION` | Size in USDT > `maxPositionUsdt`. For `WHSK_FIRST`, size is the larger of the leg-1 USDT out and the WHSK valued at the highest pool mid. |
| `SLIPPAGE_CAP` | A leg's `minOut` implies more slippage than `slippageCapBps`. |
| `COOLDOWN` | Less than `cooldownSec` since the last trade. |
| `MAX_TRADES` | Trades today ≥ `maxTradesPerDay`. |
| `STALE_QUOTE` | Quote older than 30 s (or more than 5 s in the future). |
| `BALANCE_START` / `BALANCE_GAS` | Not enough start token (WHSK + wrappable HSK), or native HSK after wrapping would fall below `minHskReserve` + gas. |

### Limits, defaults and hard ceilings

From `src/risk/config.ts`. `DEFAULT_RISK_CONFIG` holds the defaults and `HARD_LIMITS` the bounds. The bounds are
frozen constants. No runtime path can move them.

| Limit | Default | Hard floor | Hard ceiling | Meaning |
| --- | --- | --- | --- | --- |
| `maxPositionUsdt` | 50 | > 0 | **200** | Max size of one loop, USDT |
| `maxDailyLossUsdt` | 5 | 0 | **25** | Realized loss per UTC day before trading stops |
| `stopLossUsdt` | 10 | 0 | **50** | Session loss that latches the kill switch |
| `slippageCapBps` | 50 | 1 | **200** | Per-leg slippage vs fresh quote (sets `amountOutMinimum`) |
| `cooldownSec` | 60 | 10 | 86,400 | Minimum seconds between trades |
| `minHskReserve` | 0.05 | 0.01 | 10 | Native HSK always kept for gas |
| `maxTradesPerDay` | 50 | 1 | **200** (integer) | Trades per UTC day |
| `safetyMarginBps` | 50 | 10 | 5,000 | Extra edge required on top of costs |
| `killSwitch` | false | | | Chat may engage it but never release it |

Cross-field rule: `maxDailyLossUsdt` ≤ `stopLossUsdt`. The target loop size set through chat or the dashboard is
capped at the same 200 USDT ceiling, and the poll interval is bounded to 5–3600 s.

### Making the config tamper-safe

`RiskConfigStore` (`src/risk/store.ts`):

- **All-or-nothing validation.** One bad field rejects the whole patch. Unknown keys, accessors, non-plain objects
  and non-finite numbers are rejected too.
- **Every attempt is audited.** Accepted and rejected attempts both go to `data/risk-config-changes.jsonl` with actor
  and timestamp. A real example from the dry-run session:
  `{"who":"chat","changes":{"maxDailyLossUsdt":500},"ok":false,"errors":["maxDailyLossUsdt: 500 exceeds hard ceiling 25"]}`.
- **Fails safe on load.** If `data/risk-config.json` is missing, the defaults load. If it is unreadable or out of
  bounds, the defaults load **with the kill switch engaged**.
- **Atomic writes.** Changes are written to a temp file and then renamed.
- **Single instance.** One agent process per data directory (`data/agent.lock`), because two processes on one wallet
  would each keep their own cooldown and position counters.

## Chat interface

The dashboard has an operator chat. By default a deterministic parser (`src/server/chat/parser.ts`) maps text to
intents. If `ANTHROPIC_API_KEY` is set, an optional Claude tool-calling layer (`claude-sonnet-5-5`,
`src/server/chat/llm.ts`) exposes the same intents as tools. If the LLM call fails, the parser handles the message.

```
show positions | show balances | show pnl | status | show risk
show last 5 decisions | show last trades
why did you trade? | why did you skip?
set position size to 50          (target loop size, USDT)
set max position to 200          (risk ceiling, USDT)
set max daily loss to 20 | set stop-loss to 40
set slippage cap to 30 bps (or 0.3%) | set cooldown to 60s (or 2m)
risk appetite low|medium|high | set trade frequency to 30s
target assets WHSK, USDT | pause | resume | kill switch on|off
```

**The LLM layer cannot get around the guard.** Both the parser and the LLM tools go through `executeIntent()`, which
calls the same `AgentController` methods (`setRiskConfig`, `setTargets`, `pause`, `resume`, `killSwitch`) as the
dashboard. There is no tool that sends a transaction or edits the config file directly. Every change is validated
against `HARD_LIMITS` and echoed back as `OK` or `REJECTED` with the validator's reason. The chat actors (`chat`,
`chat-llm`) are allowed to engage the kill switch but not release it. Only the dashboard's Release button
(`POST /api/kill-switch`) can do that.

![Chat rejecting an over-ceiling command (mock controller, DEMO DATA)](docs/screenshots/chat-risk-panel.png)

*`set max daily loss to 500` is rejected because it exceeds the hard ceiling of 25. The screenshot was taken against
the mock controller (DEMO DATA).*

## Live proof

One real loop on HSK Chain testnet. The run was deliberately tiny: the operator set `maxPositionUsdt` to 3,
`maxTradesPerDay` to 1 and `cooldownSec` to 3600 before it (`operator:live-run-setup` in the risk-config audit log),
and engaged the kill switch from the dashboard right after.

Wallet (fresh, testnet-only): [`0xF037Cbe61F783673A381E2eE65089a62Ef8E4D66`](https://testnet-explorer.hskchain.net/address/0xF037Cbe61F783673A381E2eE65089a62Ef8E4D66)

| # | Step | Tx | Block | Amounts |
| --- | --- | --- | --- | --- |
| 1 | Wrap HSK → WHSK | [`0x3d2cfbfe…b544`](https://testnet-explorer.hskchain.net/tx/0x3d2cfbfe3d414b80472c977808d06f689fb92f4aa3515389d8f91e17fb00b544) | 36329258 | 0.038412431721 HSK → 0.038412431721 WHSK |
| 2 | Approve WHSK (exact) | [`0x7274727f…8706`](https://testnet-explorer.hskchain.net/tx/0x7274727fd85ea9551e879ad6f95d6a48a9d1e8dcca501f3ea2b4fbc3521f8706) | 36329260 | 0.038412431721 WHSK to SwapRouter02 |
| 3 | Leg 1: WHSK → USDT, 0.05% pool | [`0x304c49cc…4dd9`](https://testnet-explorer.hskchain.net/tx/0x304c49cc87d4819c27e14e9e11d3a31a83ee2b2ea8a06e62725ca8e5c9ac4dd9) | 36329262 | 0.038412431721 WHSK in → 2.998266545231221952 USDT out |
| 4 | Approve USDT (exact) | [`0x1a686eb7…aab4`](https://testnet-explorer.hskchain.net/tx/0x1a686eb756752963a867f391a97096f34e9a1ff383a58dbc9738ced9142faab4) | 36329264 | 2.998266545231221952 USDT to SwapRouter02 |
| 5 | Leg 2: USDT → WHSK, 0.30% pool | [`0x7c0d6f8d…bee9`](https://testnet-explorer.hskchain.net/tx/0x7c0d6f8d5faad56fc4166d20db70677cebcec6155b2fc82a6d66f4ce0c7cbee9) | 36329266 | 2.998266545231221952 USDT in → 0.055128570578020527 WHSK out |

| Wallet | HSK | WHSK | USDT |
| --- | --- | --- | --- |
| Before (block 36329257) | 0.1 | 0 | 0 |
| After | 0.061194411248223166 | 0.055128570578020527 | 0 |

- **Gross:** 0.055128570578020527 − 0.038412431721 = **+0.016716 WHSK** (about +4,352 bps on the start amount).
- **Gas:** 0.000393157 HSK across the five txs (`gasUsed × price` plus the OP-stack L1 data fee).
- **Net:** about **+0.016323 HSK-equivalent** (WHSK wraps 1:1 to HSK). Total holdings went from 0.1 to
  0.116322981826 HSK + WHSK.
- **Leg minimums:** leg 1 `amountOutMinimum` 2.983275 USDT, leg 2 `amountOutMinimum` 0.054852928 WHSK. Both legs
  filled exactly at the fresh quote.
- **Afterwards:** every later FIRE in `data/decisions.jsonl` was blocked. The first ones by `PAUSED`, `KILL_SWITCH`,
  `COOLDOWN (18.9s since last trade < 3600s)` and `MAX_TRADES (1 >= 1)`, later ones also by `MAX_POSITION`.

All of the above was re-checked against the explorer API (`/api/v2/transactions/<hash>`: status, token transfers,
fees including `l1_fee`) and against the RPC (`eth_getBalance` and `balanceOf` before and after).

Notes on the recorded numbers:

- The trade record in `data/trades.jsonl` lists gas as 0.000393124732 HSK. It was written before the L1-data-fee fix
  in commit `f370711`, which is about 3.2e-8 HSK short. The explorer figure above is authoritative.
- The dashboard's "+1.08 USDT" values the WHSK profit at the average of the two pool mids (about 66 USDT/WHSK). Testnet
  USDT has no real-world value, so read that figure as a unit conversion, not money.

![Trade log with the five explorer links](docs/screenshots/live-trade-log.png)

## Testnet addresses

All on HSK Chain testnet (chain id 133). Each address was verified on-chain with `npm run verify:addresses` (code
present, ERC-20 metadata, `Factory.getPool`). The HSKSwap core addresses come from `@hskswap/sdk-core@1.0.3`. USDT is
not in the SDK, so its address and decimals were verified on-chain.

| Contract | Address |
| --- | --- |
| HSKSwap Factory (Uniswap V3) | [`0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0`](https://testnet-explorer.hskchain.net/address/0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0) |
| SwapRouter02 | [`0xa6914E66690c6794244B5f66a09eAEbf66254237`](https://testnet-explorer.hskchain.net/address/0xa6914E66690c6794244B5f66a09eAEbf66254237) |
| QuoterV2 | [`0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC`](https://testnet-explorer.hskchain.net/address/0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC) |
| Multicall | `0x47F625Ec29637445AA1570d7008Cf78692CdA096` |
| NonfungiblePositionManager | `0x73dEc6bfa6751509b08480bd97f54b874E3b20e8` |
| TickLens | `0x73942976823088508a2C6c8055DF71107DB1d8db` |
| WHSK (Wrapped HSK, 18 dec) | [`0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6`](https://testnet-explorer.hskchain.net/address/0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6) |
| USDT (**18 decimals** on testnet) | [`0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F`](https://testnet-explorer.hskchain.net/address/0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F) |
| WHSK/USDT pool, 0.05% (fee 500) | [`0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab`](https://testnet-explorer.hskchain.net/address/0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab) |
| WHSK/USDT pool, 0.30% (fee 3000) | [`0xc076FB478b77633736738579c7f48D2539604a50`](https://testnet-explorer.hskchain.net/address/0xc076FB478b77633736738579c7f48D2539604a50) |
| WHSK/USDT pool, 1% (fee 10000) | `0xEcb84943b34b31A0eAD637D073Bf6AB891c277Fc` (exists, zero in-range liquidity, not used) |

In both pools token0 = USDT and token1 = WHSK. No fee-100 pool exists. ArbGuard deploys no contracts of its own.

## How to run

Requirements: Node 22+ and npm. Install with `npm install`.

**Safety rails in every mode.** `assertTestnet()` refuses any RPC whose chain id is not 133, and known mainnet RPC
hosts are rejected outright. The only key is a fresh, testnet-only key in `.env`, which is gitignored and never
printed. The public RPC returns HTTP 403 to non-browser user agents, so the transport sends a browser-like
`User-Agent`.

### 1. Mock demo (no key, no network writes)

```bash
npm run dashboard            # builds web/ and serves UI + API on http://127.0.0.1:8787
```

The default controller is `mock`, a replay of `data/spread-log.jsonl` with synthetic decisions and trades. The UI
labels it **DEMO DATA**, and its tx hashes are marked as synthetic.

### 2. Real agent, dry-run (live testnet quotes, nothing sent)

```bash
npm run agent:dry            # CLI loop for AGENT_DURATION_SEC (default 180 s) + decision-trail summary
# or with the dashboard:
ARBGUARD_CONTROLLER=real npm run dashboard
```

Dry-run needs no private key. It simulates from the `PRIVATE_KEY` address if one is set, otherwise from
`ARBGUARD_DRY_RUN_ADDRESS`, otherwise from a placeholder address. It trades a virtual portfolio (default 1 HSK). Every step is simulated with `eth_call` state overrides against
live pool state, and no wallet client is ever created. The risk config persists per data directory, so if
`data/risk-config.json` has the kill switch engaged, every FIRE will show as BLOCKED. Use `ARBGUARD_DATA_DIR`
(dashboard) or `AGENT_DATA_DIR` (CLI) to point at a fresh directory.

### 3. Live on testnet (sends real testnet transactions)

```bash
npm run wallet:new           # creates .env with a fresh testnet key (prints the address only)
npm run wallet:balance       # fund the address first: https://faucet.hsk.xyz (1 HSK / 24h, reCAPTCHA)
ARBGUARD_LIVE=1 npm run agent
# or: ARBGUARD_CONTROLLER=real ARBGUARD_LIVE=1 npm run dashboard
```

The agent goes live only if `ARBGUARD_LIVE=1` **and** the RPC reports chain id 133. Anything else falls back to
dry-run. Before sending, the executor checks the chain id again. Tighten the limits first (dashboard or chat), as was
done for the live proof.

### 4. Docker / hosted demo

```bash
cp .env.example .env         # optional; defaults are the mock controller, dry-run, no key
docker compose up -d --build # dashboard + API + agent on one port, published on 127.0.0.1:8787
```

The image runs as a non-root user with a read-only filesystem, keeps its logs in a named volume, and has a
`/healthz` health check. The safe defaults are the mock controller, dry-run, and no private key. Set
`ARBGUARD_CONTROLLER=real` to watch live testnet quotes (still dry-run unless `ARBGUARD_LIVE=1`). On a non-loopback
bind without `ARBGUARD_API_TOKEN` (at least 16 characters), the server becomes a read-only public viewer that refuses
every POST, and the real controller refuses to start. The rules live in `src/server/security.ts`. Hosting, TLS and
backups are covered in [docs/DEPLOY.md](docs/DEPLOY.md).

## Tests

```bash
npm test                     # vitest unit tests: no network
npm run typecheck            # tsc --noEmit
npm run test:live            # read-only live tests against testnet (LIVE_TESTS=1)
```

At the time of writing, `npm test` reports 210 passing tests, with 6 skipped (the live suite). Coverage includes edge
math, the signal engine, every risk rule (including adversarial and corrupted proposals, ceilings, the
chat-cannot-release rule and fail-safe config loading), the executor with a mock chain (leg-2 retry, unwind, partial
inventory), PnL, the agent loop, the lock, the chat parser, the LLM tool mapping and the HTTP routes.

## Honest limitations

- **Testnet only, by design.** Chain id 133 is enforced at startup, before execution, and in the guard.
- **The ~4,400 bps gap exists because the pools are thin and barely traded.** The 0.05% pool sits near 78 USDT/WHSK
  and the 0.30% pool near 54. `npm run activity` counted 33 and 27 swaps on them over the last 100,000 blocks.
  Testnet USDT and WHSK have no real-world value, so nothing pulls the prices together.
- **Another bot already trades them.** In that same window, 18 transactions swapped through both pools in a single
  tx, which is cross-pool arbitrage by someone else. All five that the script samples come from one sender
  (`0x1c7892f2…81ff`) calling one contract (`0x998f3eaa…951a`), spaced about 5,400 blocks apart. ArbGuard's own decision log, which runs from
  block 36329254 onward, spans one of those trades (block 36331058). The mid spread stayed between 4,397 and
  4,405 bps the whole time.
- **Tiny size.** The live loop was 0.0384 WHSK (about 3 USDT notional), capped on purpose. Quotes go negative at
  much larger sizes because these pools have so little liquidity.
- **This is not evidence of a mainnet edge.** It shows that the pipeline works end to end (signal → guard →
  simulate → send → record) and that the guard blocks what it should. It says nothing about profitability on a
  liquid market.
- **Dry-run profit is overstated.** Simulation does not move pool prices, so repeated dry-run loops keep "earning"
  the full gap (for example, about +18.2 USDT per 50 USDT loop in the archived dry-run session). A real trade moves
  the thin pool, and the next loop would see a smaller edge.
- **One live loop.** The trade log holds a single confirmed live trade. The leg-2 retry, unwind and pending-inventory
  paths are covered by unit tests with a mock chain, not exercised on-chain.

---

## Reference

### Scripts

| Script | What it does |
| --- | --- |
| `npm run build` / `typecheck` / `watch` | Compile / type-check / type-check loop |
| `npm test` / `test:watch` / `test:live` | Unit tests / watch mode / read-only live tests |
| `npm run watcher` | Market watcher poll loop → `data/spread-log.jsonl` |
| `npm run analyze` | Summarise the spread log (min/median/max bps per size) |
| `npm run loops` | Both loop directions with best-size search at the latest block |
| `npm run activity` | Recent Swap events; flags txs that hit both pools (competing arbitrage) |
| `npm run verify:addresses` | Re-verify configured addresses on-chain |
| `npm run wallet:new` / `wallet:balance` | Create a fresh testnet wallet / show balances |
| `npm run executor:dry` | One simulated loop via state overrides (`DIRECTION`, `SIZE`) |
| `npm run agent:dry` | Agent loop, simulation only (`AGENT_DURATION_SEC`, default 180; `0` = until Ctrl-C) |
| `npm run agent` | Agent loop; live only if `ARBGUARD_LIVE=1` and chain id 133, else dry-run |
| `npm run probe:rpc` | Check state-override support and token storage slots |
| `npm run server` / `dashboard` | API + UI server / build web and serve |
| `npm run web:dev` | Vite dev server on :5173, proxies `/api` to :8787 |
| `npm run screenshots` | Headless Chrome → `docs/screenshots/*.png` (mock controller) |

Agent CLI env: `AGENT_INTERVAL_SEC` (15), `AGENT_SIZE_USDT` (50), `DRY_START_HSK` (1), `DRY_START_WHSK` (0),
`DRY_START_USDT` (0), `AGENT_DATA_DIR` (`data`). Watcher env: `WATCH_INTERVAL_MS` (10000), `WATCH_SIZES_USDT`
(`1,10,100,1000`), `WATCH_LOG_PATH`, `WATCH_MAX_ITERATIONS`.

### Server env vars

| Env var | Default | Meaning |
| --- | --- | --- |
| `ARBGUARD_CONTROLLER` | `mock` | `mock` = DEMO DATA replay; `real` = the real agent (dry-run unless `ARBGUARD_LIVE=1`) |
| `ARBGUARD_LIVE` | unset | `1` lets the real controller send testnet transactions (chain 133 enforced) |
| `ARBGUARD_DATA_DIR` | `data` | Real controller: where decision/trade/risk logs live |
| `ARBGUARD_DRY_RUN_ADDRESS` | unset | Dry-run "from" address when no `PRIVATE_KEY` is set |
| `ARBGUARD_HOST` / `ARBGUARD_PORT` | `127.0.0.1` / `8787` | Bind address (localhost by default) |
| `ARBGUARD_API_TOKEN` | unset | If set (≥ 16 chars), every POST requires `Authorization: Bearer <token>` |
| `ARBGUARD_READ_ONLY` | unset | `1` refuses every POST (pure viewer), even with a token |
| `MOCK_TICK_MS` / `MOCK_SPREAD_LOG` | `2000` / `data/spread-log.jsonl` | Mock replay speed / source |
| `ANTHROPIC_API_KEY` | unset | Enables the Claude chat layer; without it the deterministic parser is used |

### HTTP API

`GET /healthz`, `GET /api/{health,meta,status,spread?n,decisions?n,trades?n,risk,risk/changes,snapshot}`,
`GET /api/events` (SSE stream of `AgentEvent`s), `POST /api/{risk,targets,pause,resume,kill-switch,chat}`.
Cross-origin POSTs are refused. Full contracts are in [docs/INTERFACES.md](docs/INTERFACES.md).

### Layout

```
src/config    chain definition, verified addresses, ABIs
src/chain     viem clients (browser UA, testnet guard, wallet from .env)
src/lib       pure math: units, sqrtPrice, bps, edge computation, stats
src/watcher   QuoterV2 quotes, pool state, loop snapshots + size search, poll loop
src/signal    pure signal engine -> DecisionRecord; JSONL decision log
src/risk      RiskConfig defaults + HARD_LIMITS, pure guard, persisted store
src/executor  simulated-first loop executor, tx builders, trade log
src/agent     controller loop, PnL tracker, single-instance lock, CLI
src/server    HTTP API + SSE, mock controller, chat parser / intents / LLM layer
web/          dashboard (Vite, no framework)
scripts/      verify-addresses, wallet, balance, analyze, activity, probes
test/         unit tests + fixtures; test/live gated by LIVE_TESTS=1
docs/         INTERFACES.md, DEPLOY.md, DEMO_SCRIPT.md, SUBMISSION_NOTES.md, architecture, screenshots
```

### More screenshots

- `docs/screenshots/dashboard-real-dryrun.png`: the real agent in dry-run against live testnet quotes (virtual portfolio).
- `docs/screenshots/dashboard.png`, `decision-trail.png`, `kill-switch-on.png`, `mobile.png`: the mock controller (DEMO DATA).
