# Deploying ArbGuard on your own server

ArbGuard ships as a single container. One port serves the dashboard, the JSON/SSE API and the agent loop.
It is **HSK Chain testnet only (chain id 133)**. The chain-id guard cannot be configured away.

Nothing in this repository deploys anything. These are the steps for you to run on a host you control.

## 1. Modes at a glance

| Mode | `ARBGUARD_CONTROLLER` | `ARBGUARD_LIVE` | `PRIVATE_KEY` | What happens |
| --- | --- | --- | --- | --- |
| **Demo** (default) | `mock` | `0` | not needed | Replays `data/spread-log.jsonl` (or a built-in row) with synthesized movement. Every decision, trade and tx hash is fake and labelled DEMO. No RPC writes. |
| **Real dry-run** | `real` | `0` | optional | Real agent on live testnet quotes. It records decisions and simulates trades (`eth_call` with state overrides) against a virtual portfolio. Nothing is ever sent. If no key is set, it simulates from `ARBGUARD_DRY_RUN_ADDRESS` or a placeholder address. |
| **Live (testnet)** | `real` | `1` | **required** (funded throwaway testnet key) | Sends real testnet transactions within the risk limits. Use this only on purpose. |

Live mode needs `ARBGUARD_LIVE=1`, a valid `PRIVATE_KEY` and an RPC that reports chain id 133. If any of these is missing, the agent runs in dry-run or refuses to start.

## 2. Prerequisites

- A Linux host with Docker Engine 24+ and the Compose plugin (`docker compose version`).
- For public access: a domain name and a TLS reverse proxy (Caddy, nginx or Traefik). The container speaks plain HTTP only.
- Outbound HTTPS to the testnet RPC (`HSK_RPC_URL`, default `https://testnet.hsk.xyz`), for real dry-run and live modes.

## 3. Step by step

```bash
# 1. Get the code onto the server (scp/rsync a checkout or a release tarball; this repo is not published).
cd /opt/arbguard

# 2. Configure. Every variable is documented in .env.example.
cp .env.example .env
chmod 600 .env
# Edit .env. For anything reachable from another machine, set a token first:
#   ARBGUARD_API_TOKEN=$(openssl rand -hex 32)

# 3. Build and start.
docker compose up -d --build

# 4. Check it.
docker compose ps                       # STATUS should become "healthy"
curl -s http://127.0.0.1:8787/healthz   # {"ok":true,"demo":true,"chainId":133,"mode":"dry-run",...}
curl -s http://127.0.0.1:8787/api/status | head -c 300
docker compose logs -f arbguard         # startup banner shows controller, operator access mode

# Stop / update
docker compose down                     # keeps the data volume
git pull   # or copy the new version
docker compose up -d --build
```

By default, compose publishes the container on the host's loopback only (`127.0.0.1:8787`). To serve it publicly, choose one of these:

- **Recommended:** keep the loopback publish and put a TLS reverse proxy in front. Caddy example:
  ```
  arbguard.example.com {
      reverse_proxy 127.0.0.1:8787
  }
  ```
  SSE (`/api/events`) works through Caddy as-is. With nginx, set `proxy_set_header Host $host;` (POSTs are checked
  for same-origin: the `Origin` host must equal the `Host` header the app sees). For `/api/events`, also set
  `proxy_buffering off;` and `proxy_read_timeout 1h;`.
- Set `ARBGUARD_PUBLISH_ADDR=0.0.0.0` in `.env` to publish on all interfaces. This is plain HTTP, so the token travels in clear text. Do this only on a private network.

### Choosing a mode

Set these in `.env` and run `docker compose up -d` again:

```bash
# Public demo, read-only (nobody can change anything):
ARBGUARD_CONTROLLER=mock
ARBGUARD_API_TOKEN=            # empty -> public read-only mode (POSTs 403)

# Public demo, operator can still use pause/kill/chat with the token:
ARBGUARD_CONTROLLER=mock
ARBGUARD_API_TOKEN=<openssl rand -hex 32>

# Real agent, dry-run (live testnet data, nothing sent). The token is REQUIRED: the container binds 0.0.0.0.
ARBGUARD_CONTROLLER=real
ARBGUARD_API_TOKEN=<openssl rand -hex 32>
ARBGUARD_LIVE=0

# Live testnet trading (deliberate opt-in): all of the above plus
PRIVATE_KEY=<fresh testnet-only key, small balance>
ARBGUARD_LIVE=1
```

Without Docker (same rules): `npm ci && npm run build:server && npm run web:build && npm start`. You can also use `npm run server` (tsx) in development. Both bind to `127.0.0.1:8787` by default.

## 4. Environment variables

The server and agent read these variables. `.env.example` also lists the CLI and dev-script variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ARBGUARD_CONTROLLER` | `mock` | `mock` (DEMO DATA) or `real` (real agent). |
| `ARBGUARD_LIVE` | `0` | `1` lets the real controller send testnet txs (needs `PRIVATE_KEY`, chain 133). |
| `ARBGUARD_HOST` | `127.0.0.1` (image: `0.0.0.0`) | Bind address inside the process/container. |
| `ARBGUARD_PORT` | `8787` | The one port for dashboard + API + SSE. |
| `ARBGUARD_API_TOKEN` | empty | Bearer token for every POST, at least 16 characters. Required for `real` on a non-loopback bind. |
| `ARBGUARD_READ_ONLY` | `0` | `1` refuses every POST, even with the token. |
| `ARBGUARD_DATA_DIR` | `data` (image: `/app/data`) | Decisions, trades, spreads, risk config, change log, lock. |
| `ARBGUARD_WEB_DIR` | `web/dist` (image: `/app/web/dist`) | Built dashboard. |
| `ARBGUARD_DRY_RUN_ADDRESS` | placeholder `0x…0133` | Dry-run "from" address when no `PRIVATE_KEY`. Never signs. |
| `HSK_RPC_URL` | `https://testnet.hsk.xyz` | Testnet RPC. Known mainnet hosts are refused, and the chain id must be 133. |
| `PRIVATE_KEY` | empty | Testnet-only key. Needed only for live mode. |
| `MOCK_SPREAD_LOG` | `data/spread-log.jsonl` (image: `/app/data/spread-log.jsonl`) | Rows the mock replays. Falls back to a built-in row. |
| `MOCK_TICK_MS` | `2000` | Mock tick interval. |
| `ANTHROPIC_API_KEY` | empty | Optional Claude tool-calling chat. The parser works without it. |
| `ARBGUARD_PUBLISH_ADDR` / `ARBGUARD_PUBLISH_PORT` | `127.0.0.1` / `8787` | Compose only: host address and port to publish on. |

Agent CLI, watcher and dev-script variables (`AGENT_*`, `DRY_START_*`, `WATCH_*`, `MIN/MAX_SIZE_USDT`, `DIRECTION`,
`SIZE`, `SLIPPAGE_BPS`, `CHROME_PATH`, `LIVE_TESTS`) are listed in `.env.example`. The server does not use them.

## 5. Access rules (what a visitor can do)

| Bind | Token set? | GET (dashboard, API, SSE, `/healthz`) | POST (pause, resume, kill switch, limits, targets, chat) | Real controller |
| --- | --- | --- | --- | --- |
| loopback | no | open | open (same-origin only) | allowed |
| any | yes | open | needs `Authorization: Bearer <token>` (401 otherwise) | allowed |
| non-loopback | no | open | **refused, 403** (public read-only mode) | **refuses to start** |
| any | `ARBGUARD_READ_ONLY=1` | open | **refused, 403** | (as above) |

The dashboard shows the access state in the Risk guard panel:

- **read-only public view:** controls disabled.
- **locked:** enter the token.
- **token set / verified:** operator actions are available.
- **token rejected.**

The token is stored only in the browser's `localStorage`. It is sent only on POST requests.

GET endpoints are public by design. They expose the status, balances of the configured or placeholder wallet address, decisions, trades, risk limits and change history. They never expose keys or tokens.

## 6. Data, volume and backups

Compose stores the data directory in the named volume `arbguard-data`, mounted at `/app/data`. The image's non-root user (uid 1000) owns it. The volume holds:

- `decisions.jsonl`
- `trades.jsonl`
- `agent-spreads.jsonl`
- `risk-config.json`
- `risk-config-changes.jsonl`
- `agent.lock`

The JSONL files are append-only. The app never rewrites them.

```bash
# Backup (safe while running; files are append-only)
docker run --rm -v arbguard_arbguard-data:/data:ro -v "$PWD":/backup busybox \
  tar czf /backup/arbguard-data-$(date -u +%Y%m%dT%H%M%SZ).tgz -C /data .

# Restore into a stopped stack
docker compose down
docker run --rm -v arbguard_arbguard-data:/data -v "$PWD":/backup busybox \
  sh -c 'tar xzf /backup/arbguard-data-XXXX.tgz -C /data && chown -R 1000:1000 /data'
docker compose up -d

# Seed the volume with an existing local data/ directory (e.g. a spread log for the demo)
docker run --rm -v arbguard_arbguard-data:/data -v "$PWD/data":/src:ro busybox \
  sh -c 'cp -a /src/. /data/ && rm -f /data/agent.lock && chown -R 1000:1000 /data'
```

The volume name is `<project>_arbguard-data`, where the project is the directory name by default. Run `docker volume ls` to see it.

`docker compose down -v` **deletes** the volume. Back it up first.

Only one agent may use a data directory at a time, enforced by `agent.lock`. Do not run the CLI agent against the same volume while the container is up.

## 7. Security checklist

- [ ] Testnet only: `HSK_RPC_URL` points at a testnet RPC. `/healthz` reports `"chainId":133`.
- [ ] `.env` is `chmod 600`, owned by the deploy user, and never committed or copied into the image. `.dockerignore` excludes `.env*`, `data/` and keys.
- [ ] `ARBGUARD_API_TOKEN` is set (from `openssl rand -hex 32`) for any deployment reachable from another machine. Otherwise the server stays read-only on purpose.
- [ ] TLS terminates at a reverse proxy, and the container is published on `127.0.0.1` only. The token is never sent over plain HTTP on the internet.
- [ ] `ARBGUARD_LIVE` is `0` unless you deliberately want live testnet trades. If live, `PRIVATE_KEY` is a fresh throwaway testnet key with a small balance that is not used anywhere else.
- [ ] Risk limits reviewed (`GET /api/risk`). The hard ceilings in `src/risk/config.ts` cannot be raised at runtime.
- [ ] The container runs as non-root (uid 1000) with a read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`. The data volume is the only writable path.
- [ ] The host firewall allows only 80/443 (proxy) and SSH. Port 8787 is not exposed directly.
- [ ] `ANTHROPIC_API_KEY`, if set, has a spend limit. Chat is a POST, so it is token-gated as well.
- [ ] Backups of the data volume are scheduled (section 6). Logs are rotated (compose: 3 × 10 MB).
- [ ] After every update, check that `docker compose ps` shows `healthy` and the startup log shows the expected controller and operator-access mode.
- [ ] Emergency stop: use the dashboard kill switch (token), `curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"on":true}' https://<host>/api/kill-switch`, or `docker compose stop`.
