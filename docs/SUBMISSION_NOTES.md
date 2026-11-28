# Hackathon submission: draft text

Draft copy for the submission form. Fields marked `TODO` must be filled in by the submitter. Every factual statement
below matches the code and the testnet explorer as of 2026-11-28. Re-check anything you edit against the README.

---

**Project name:** ArbGuard

**One-liner:** A risk-first autonomous arbitrage agent for HSKSwap. It writes down why it trades, and an independent
risk guard with hard limits decides whether it may.

**Track:** `TODO: pick the hackathon track` (best fit: AI agents / DeFi tooling on HashKey Chain)

**Repository:** `TODO: repo URL`

**Demo video:** `TODO: video URL` (script: `docs/DEMO_SCRIPT.md`)

**Live demo / deployed dashboard:** `TODO: URL, or "local only"` (if hosted per `docs/DEPLOY.md`, state which mode it
runs: the mock DEMO DATA controller or the real agent in dry-run; either way it never sends transactions)

---

## Description

ArbGuard watches the two HSKSwap WHSK/USDT pools (0.05% and 0.30% fee tiers) on HashKey Chain testnet. The two pools
have drifted about 44% apart. ArbGuard quotes full two-leg round trips through HSKSwap's QuoterV2 at several sizes on
every block. A pure signal engine fires only when the quoted edge beats pool fees + slippage allowance + gas + a
safety margin.

What makes it different is what happens around that signal:

- **Decision trail.** Every evaluated block produces a `DecisionRecord` (FIRE or SKIP). It holds the inputs (pool
  mids, gas price, every candidate size with per-leg quotes), the threshold build-up, a plain-English reason and,
  for a FIRE, the risk guard's verdict with each rule that blocked it. Records are appended to a JSONL log and
  streamed to a dashboard, so "why did it trade?" and "why didn't it?" always have a written answer.
- **Risk guard.** A separate pure function re-checks every FIRE before execution and does not trust the signal's
  numbers. It checks the kill switch, chain id 133, unresolved inventory from a failed leg, stop-loss (which latches
  the kill switch), daily loss and worst-case headroom, max position, slippage cap, cooldown, trades per day, quote
  staleness, and balances with a gas reserve. It reports every violated rule.
- **Hard ceilings.** The limits are compile-time constants (for example max position 200 USDT, max daily loss 25,
  slippage 200 bps). Chat, the dashboard, the API and the config file cannot exceed them. A corrupt or out-of-bounds
  config file loads defaults **with the kill switch engaged**. Every change attempt, accepted or rejected, is
  audit-logged with the actor.
- **Chat operator.** A deterministic parser, plus an optional Claude tool-calling layer, lets the operator ask
  "why did you skip?" or say "set slippage cap to 30 bps". Both paths call the same validated controller methods, so
  the LLM cannot bypass the guard. Chat can engage the kill switch but never release it.
- **Simulated-first execution.** Each leg is re-quoted just before it is sent. `amountOutMinimum` comes from the
  slippage cap, approvals are exact (never unlimited), and every step is simulated with `eth_call` before it is
  broadcast. Dry-run is the default and uses state overrides, so the whole loop runs against live pool state without
  sending anything. Live mode needs `ARBGUARD_LIVE=1` **and** chain id 133.

It ran one real loop on testnet: five confirmed transactions that turned 0.0384 WHSK into 0.0551 WHSK
(+0.0163 HSK-equivalent net of gas). The guard then blocked every repeat (cooldown, daily trade cap, kill switch).

## How it uses HSKSwap

- **QuoterV2** (`quoteExactInputSingle`): quotes every leg and every candidate size, pinned to one block, and
  re-quotes before each live swap.
- **Pool contracts** (`slot0`, `liquidity`; addresses checked with `Factory.getPool`): pool mids and the cross-pool spread.
- **SwapRouter02** (`multicall(deadline, [exactInputSingle])`): the two swaps of each loop, one on each fee tier.
- **WHSK** (`deposit`, `approve`): wraps native HSK and grants exact approvals to the router.
- Address set from `@hskswap/sdk-core@1.0.3` (HashKey testnet), all re-verified on-chain by
  `npm run verify:addresses`.

## Tech stack

TypeScript (Node 22+), viem, vitest (over 200 unit tests), a Vite dashboard without a
framework, a Node HTTP + Server-Sent Events API, the Anthropic SDK for the optional chat layer, and Docker / Compose
(non-root, read-only filesystem, health check) for a hosted viewer.

## What is real vs simulated

| Real | Simulated / demo |
| --- | --- |
| Pool prices, quotes and gas price: live HSK Chain testnet reads | Mock controller (`ARBGUARD_CONTROLLER=mock`, the default): replays a recorded spread log with synthetic decisions and trades, labeled **DEMO DATA** in the UI |
| One live loop: 5 confirmed testnet txs (below) | Dry-run mode: trades a virtual portfolio; steps run as `eth_call` with state overrides, nothing is sent |
| Decision trail and risk-config audit log from the real agent | Dry-run profit is overstated, because simulations do not move pool prices between loops |
| Risk guard blocks after the live loop (COOLDOWN, MAX_TRADES, KILL_SWITCH) | Leg-2 retry, unwind and pending-inventory paths: unit-tested against a mock chain, not exercised on-chain |

**Honest limitations:** testnet only. The ~4,400 bps gap exists because the pools are thin and barely traded. Another
bot already arbitrages them (18 cross-pool txs in 100k blocks). The live trade was tiny (about 3 USDT notional). This
is not evidence of a mainnet edge. The USDT profit figure on the dashboard is a unit conversion, since testnet USDT
has no value.

## Deployment / address list (HSK Chain testnet, chain id 133)

ArbGuard deploys **no contracts of its own**. It interacts with these existing contracts:

| Contract | Address |
| --- | --- |
| HSKSwap Factory | `0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0` |
| HSKSwap SwapRouter02 | `0xa6914E66690c6794244B5f66a09eAEbf66254237` |
| HSKSwap QuoterV2 | `0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC` |
| WHSK | `0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6` |
| USDT (18 decimals on testnet) | `0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F` |
| WHSK/USDT pool 0.05% (fee 500) | `0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab` |
| WHSK/USDT pool 0.30% (fee 3000) | `0xc076FB478b77633736738579c7f48D2539604a50` |
| Agent wallet (testnet-only) | `0xF037Cbe61F783673A381E2eE65089a62Ef8E4D66` |

Live loop transactions (explorer: `https://testnet-explorer.hskchain.net/tx/<hash>`):

| Step | Tx hash |
| --- | --- |
| Wrap 0.038412431721 HSK → WHSK | `0x3d2cfbfe3d414b80472c977808d06f689fb92f4aa3515389d8f91e17fb00b544` |
| Approve WHSK (exact) | `0x7274727fd85ea9551e879ad6f95d6a48a9d1e8dcca501f3ea2b4fbc3521f8706` |
| Leg 1: 0.038412431721 WHSK → 2.998266545231221952 USDT (0.05% pool) | `0x304c49cc87d4819c27e14e9e11d3a31a83ee2b2ea8a06e62725ca8e5c9ac4dd9` |
| Approve USDT (exact) | `0x1a686eb756752963a867f391a97096f34e9a1ff383a58dbc9738ced9142faab4` |
| Leg 2: 2.998266545231221952 USDT → 0.055128570578020527 WHSK (0.30% pool) | `0x7c0d6f8d5faad56fc4166d20db70677cebcec6155b2fc82a6d66f4ce0c7cbee9` |

Result: wallet 0.1 HSK / 0 WHSK / 0 USDT → 0.061194411248223166 HSK / 0.055128570578020527 WHSK / 0 USDT. Gas
0.000393157 HSK (including the L1 data fee). Net about +0.016323 HSK-equivalent.

## Short version (if the form has a character limit)

> ArbGuard is a risk-first autonomous arbitrage agent for HSKSwap on HashKey Chain testnet. It quotes WHSK/USDT round
> trips across the 0.05% and 0.30% pools and logs an auditable decision for every block: inputs, thresholds and the
> reason. An independent risk guard with hard-coded ceilings, a kill switch, cooldowns, loss limits and an
> unresolved-inventory block gates every trade, and neither chat nor an LLM can override it. It completed one real
> on-chain loop (5 testnet txs, +0.0163 HSK net) and then blocked every repeat. Testnet only. Not a claim of
> mainnet profitability.
