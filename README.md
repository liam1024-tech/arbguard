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
