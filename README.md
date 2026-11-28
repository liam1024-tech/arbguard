# ArbGuard

Risk-first autonomous arbitrage agent for HSKSwap (Uniswap V3 fork). **HSK Chain TESTNET only (chain id 133).**

Phase 1 (this repo state): config, read-only market watcher, pure edge math, tests.
Coming next: signal engine, risk guard, executor, dashboard (see `docs/INTERFACES.md`).

## Safety

- Testnet only. `assertTestnet()` refuses any RPC whose chain id is not 133; known mainnet RPC hosts are rejected.
- The only wallet is a fresh, testnet-only key generated locally into `.env` (gitignored). Never commit or print it.
- The public RPC returns 403 for non-browser user agents; `makeTransport()` sets a browser-like `User-Agent`.

## Setup

```bash
npm install
cp .env.example .env        # or: npm run wallet:new  (creates .env with a fresh key, prints address only)
npm run verify:addresses    # on-chain check: code, ERC20 metadata, Factory.getPool
npm run wallet:balance
```

Funding: the faucet at https://faucet.hsk.xyz (redirects to faucet.hskchain.net) gives 1 HSK per address per
24h and requires a Google reCAPTCHA v2. Fund manually in a browser. The other path is bridging from Sepolia.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run watch` | `tsc --watch` type-check loop |
| `npm test` | Unit tests (pure math, fixtures; no network) |
| `npm run test:watch` | vitest in watch mode |
| `npm run test:live` | Read-only live tests against testnet (`LIVE_TESTS=1`) |
| `npm run watcher` | Market watcher poll loop -> `data/spread-log.jsonl` |
| `npm run analyze` | Summarise the JSONL log (min/median/max bps per size) |
| `npm run verify:addresses` | Re-verify configured addresses on-chain |
| `npm run activity` | Recent Swap events; flags txs hitting both pools (competing arbitrage) |
| `npm run wallet:new` / `wallet:balance` | Create fresh testnet wallet / show balances |
| `npm run agent:dry` | Agent loop, simulation only, live testnet quotes (`AGENT_DURATION_SEC`, default 180) |
| `npm run agent` | Agent loop; live only if `ARBGUARD_LIVE=1` and chain id 133, else dry-run |
| `npm run loops` | Both loop directions with best-size search at the latest block |
| `npm run executor:dry` | One simulated loop via state overrides (`DIRECTION`, `SIZE`) |
| `npm run probe:rpc` | Check state-override support and token storage slots |

Watcher env vars: `WATCH_INTERVAL_MS` (default 10000), `WATCH_SIZES_USDT` (default `1,10,100,1000`),
`WATCH_LOG_PATH` (default `data/spread-log.jsonl`), `WATCH_MAX_ITERATIONS` (optional).

## Layout

```
src/config   chain definition, verified addresses, ABIs
src/chain    viem clients (UA header, testnet guard, wallet from .env)
src/lib      pure math: units/decimals, sqrtPrice, bps, edge computation, stats
src/watcher  QuoterV2 quotes, pool state, snapshots, poll loop, CLI
scripts      verify-addresses, wallet, balance, analyze-log
test         unit tests + fixtures; test/live gated by LIVE_TESTS=1
docs         INTERFACES.md for downstream components
```

## Dashboard, API and chat (`src/server`, `web/`)

```bash
npm run dashboard          # build web/ and serve UI + API on http://127.0.0.1:8787 (mock controller)
npm run web:dev            # Vite dev server on :5173, proxies /api to :8787 (run `npm run server` too)
npm run screenshots        # headless Chrome -> docs/screenshots/*.png (uses the mock controller)
```

| Env var | Default | Meaning |
| --- | --- | --- |
| `ARBGUARD_CONTROLLER` | `mock` | `mock` = DEMO DATA replay of `data/spread-log.jsonl`; `real` = `createAgentController()` from `src/agent/index.ts` |
| `ARBGUARD_DATA_DIR` | `data` | real controller only: where the agent writes its decision/trade/risk logs |
| `ARBGUARD_HOST` / `ARBGUARD_PORT` | `127.0.0.1` / `8787` | bind address (localhost only by default) |
| `ARBGUARD_API_TOKEN` | unset | if set, POST routes require `Authorization: Bearer <token>` |
| `MOCK_TICK_MS` / `MOCK_SPREAD_LOG` | `2000` / `data/spread-log.jsonl` | mock replay speed / source |
| `ANTHROPIC_API_KEY` | unset | enables the Claude (`claude-sonnet-5-5`) chat layer; without it the deterministic parser is used |

API: `GET /api/{meta,status,spread?n,decisions?n,trades?n,risk,snapshot}`, `GET /api/events` (SSE stream of
`AgentEvent`s), `POST /api/{risk,targets,pause,resume,kill-switch,chat}`. Cross-origin POSTs are refused.

Chat: a deterministic parser (`src/server/chat/parser.ts`) maps commands such as `show pnl`, `why did you skip?`,
`set slippage cap to 0.3%`, `set cooldown to 2m`, `risk appetite low`, `kill switch on` onto intents. The optional LLM
layer exposes the same intents as tools; both paths call the same `AgentController` methods, so risk ceilings from
`src/risk/config.ts` always apply, and every change is echoed with its validation result. Chat can engage the kill
switch but not release it (dashboard button / `POST /api/kill-switch` only).

![dashboard (mock, DEMO DATA)](docs/screenshots/dashboard.png)

Real agent in dry-run against testnet: `docs/screenshots/dashboard-real-dryrun.png`.
Real agent LIVE on testnet (one confirmed loop, kill switch engaged afterwards): `docs/screenshots/live-dashboard.png`, `docs/screenshots/live-trade-log.png`.
