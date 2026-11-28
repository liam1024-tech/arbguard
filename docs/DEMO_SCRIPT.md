# ArbGuard: 2-minute demo video script

Target length: about 2:00. Everything shown is HSK Chain **testnet** (chain id 133). Two rules for the narration:
no mainnet claims, and no claim that this would make money on a liquid market.

Every number in the narration comes from the real local logs (`data/decisions.jsonl`, `data/trades.jsonl`,
`data/risk-config-changes.jsonl`) and was re-checked against the explorer. If a live number on screen differs on the
day (the mid spread moves a little between blocks), read what is on screen.

---

## Pre-recording checklist

### 0. Prepare

- [ ] `npm install && npm run web:build` (the server serves `web/dist`).
- [ ] Stop any ArbGuard server already running on this data dir. There is one agent per data dir (`data/agent.lock`),
      so a second one on `data/` refuses to start.
- [ ] Check that the persisted risk config has the **kill switch ON**:
      `python3 -c "import json;print(json.load(open('data/risk-config.json'))['config'])"` should show
      `'killSwitch': True` (also `maxPositionUsdt 3`, `cooldownSec 3600`, `maxTradesPerDay 1` from the live run).
      **Do not continue if it is off.**
- [ ] Browser: dark theme, 1600×1000 window, zoom 100%, bookmarks bar hidden. Close unrelated tabs.

### 1. Tab A: real agent, live wallet, read-only (`http://127.0.0.1:8787`)

Shows the real wallet, realized PnL and the trade log with the five real tx links.

```bash
ARBGUARD_CONTROLLER=real ARBGUARD_LIVE=1 ARBGUARD_READ_ONLY=1 npm run server
```

- Two independent locks stop this instance from trading. `ARBGUARD_READ_ONLY=1` refuses every POST, so nobody can
  release the kill switch, resume or change limits from the browser. The persisted kill switch makes the risk
  guard block every FIRE (`KILL_SWITCH`).
- Check the startup line: `operator actions: DISABLED (read-only)`.
- Check the header: `TESTNET · chain 133`, `live`, `KILL SWITCH ON`.
- Check the panels: positions HSK 0.0612 / WHSK 0.0551 / USDT 0, and one `confirmed` row in the trade log with five
  tx links.
- The paused state is not persisted. After a restart the agent shows as running, not paused. The kill switch still
  blocks everything, and new rows show `BLOCKED` with `KILL_SWITCH` (plus `MAX_POSITION`).

### 2. Tab B: same real logs, dry-run instance for decision-trail and chat shots (`http://127.0.0.1:8788`)

Tab A shows only the last 60 decisions, so the original FIRE and the first COOLDOWN blocks have scrolled off. Tab B
replays a copy of the real logs, trimmed to the first six decision rows (the real FIRE at 05:52:47 and the five
BLOCKED repeats after it). It runs in dry-run, so chat edits only touch the copy.

```bash
mkdir -p /tmp/arbguard-demo
cp data/trades.jsonl data/risk-config.json data/risk-config-changes.jsonl data/agent-spreads.jsonl /tmp/arbguard-demo/
head -n 6 data/decisions.jsonl > /tmp/arbguard-demo/decisions.jsonl
ARBGUARD_CONTROLLER=real ARBGUARD_LIVE=0 ARBGUARD_DATA_DIR=/tmp/arbguard-demo ARBGUARD_PORT=8788 npm run server
```

- Header shows `dry-run` and `KILL SWITCH ON`. Positions are the virtual 1 HSK. Do not show the positions panel in
  this tab.
- The six real rows stay visible for about 15 minutes. After that, new BLOCKED rows push them past the 60-row
  window, so record the Tab B shots first, or recreate the copy.
- Clear the chat box before recording.

### 3. Tab C, D, E: explorer

- C: leg 1: https://testnet-explorer.hskchain.net/tx/0x304c49cc87d4819c27e14e9e11d3a31a83ee2b2ea8a06e62725ca8e5c9ac4dd9
- D: leg 2: https://testnet-explorer.hskchain.net/tx/0x7c0d6f8d5faad56fc4166d20db70677cebcec6155b2fc82a6d66f4ce0c7cbee9
- E: wallet: https://testnet-explorer.hskchain.net/address/0xF037Cbe61F783673A381E2eE65089a62Ef8E4D66
- Optional extras: wrap `0x3d2cfbfe…b544`, approvals `0x7274727f…8706` and `0x1a686eb7…aab4` (full hashes in the
  README Live proof).

### 4. Terminal (optional cutaway for shot 4)

Large font, repo root:

```bash
python3 -c "import json;d=next(d for d in map(json.loads,open('data/decisions.jsonl')) if any(v.startswith('COOLDOWN') for v in d.get('risk',{}).get('violations',[])));print(json.dumps({k:d[k] for k in ('ts','block','verdict','reason','risk')},indent=1))"
```

This prints the real 05:53:27 row: FIRE verdict, `approved: false`,
`COOLDOWN: cooldown: 18.9s since last trade < 3600s`.

### 5. After recording

- Stop both servers (Ctrl-C), then `rm -rf /tmp/arbguard-demo`.

---

## Shot list

| # | Time | On screen | Narration (exact line) |
| --- | --- | --- | --- |
| 1 | 0:00–0:10 | Tab A, top of page. Zoom into the pool price chart: two flat lines, about 78 and about 54 USDT per WHSK. The MID SPREAD tile reads about 4,399 bps. | "On HSK Chain testnet, the two HSKSwap WHSK/USDT pools disagree by about 44 percent. That looks like free money. ArbGuard's job is to decide whether it's safe to take." |
| 2 | 0:10–0:22 | Tab A, spread chart: blue mid-spread line far above the dashed required-edge line (about 263 bps). Hover the tile `required 263.0 bps`. | "The watcher quotes a full round trip through both pools on every block, at several sizes, using HSKSwap's QuoterV2. Here the edge is about 4,400 basis points against 263 required." |
| 3 | 0:22–0:42 | Tab B, Decision trail. Click the 05:52:47 `FIRE` row to expand it: threshold build-up `fees 34.98 + slippage 100 + gas 77.81 + margin 50 = 262.79`, market inputs (both mids, gas 1.001 gwei), candidate WHSK_FIRST 0.0384 WHSK, net profit, "Risk guard: approved". | "Every decision is written down. This is the one that fired: the inputs it saw, each cost it charged, fees, slippage, gas and a safety margin, the required edge, and the reason. Then a separate risk guard approved it." |
| 4 | 0:42–0:58 | Tab B: expand the 05:53:27 `BLOCKED` row and show "blocked: PAUSED … KILL_SWITCH … COOLDOWN: 18.9s since last trade < 3600s; MAX_TRADES: trades today 1 >= max 1". Optional 3-second cutaway to the terminal JSON. | "Forty seconds later the signal fired again, same gap. The risk guard said no. It runs independently of the signal, checks hard limits before anything is sent, and lists every rule that failed. Here that's the cooldown, the daily trade cap, and the kill switch." |
| 5 | 0:58–1:18 | Tab B, Operator chat. Type `set slippage cap to 30 bps`, which answers `OK … Applied`. Type `set max daily loss to 500`, which answers `REJECTED … 500 exceeds hard ceiling 25`. Type `kill switch off`, which answers `REJECTED … chat may not release the kill switch`. Show the risk panel's change history with the rejected entry. | "You can steer it in plain English. Tightening slippage is applied. Asking for a 500-dollar daily loss is rejected, because the ceiling is 25 and it's a constant in the code. Chat can pull the kill switch but can never release it, and that includes the optional LLM, which calls the same validated methods." |
| 6 | 1:18–1:40 | Tab A, Trade log: the `confirmed` row with five links. Click the leg 1 link (Tab C): success, 0.038412 WHSK in, 2.998 USDT out on the 0.05% pool. Switch to Tab D: 2.998 USDT in, 0.055129 WHSK out on the 0.30% pool. | "And it really trades. One live loop on testnet: wrap, exact approval, sell 0.0384 WHSK on the cheap-fee pool for 2.998 USDT, approve, buy back 0.0551 WHSK on the other pool. Five confirmed transactions, each simulated before it was sent." |
| 7 | 1:40–1:50 | Tab A, PnL tiles: `+0.0163 HSK · net of gas`. Then Tab E, wallet page: 0.0612 HSK + 0.0551 WHSK. | "Net of 0.0004 HSK in gas, the wallet went from 0.1 to about 0.1163 HSK-equivalent. After that the kill switch went on, and every repeat since has been blocked." |
| 8 | 1:50–2:00 | Tab A, full page. Overlay text: "Testnet only · thin pools · tiny size · not a mainnet edge". End card: ArbGuard + repo URL. | "To be clear: this is testnet. The gap exists because these pools are thin and barely traded, another bot already works them, and the trade was tiny. What ArbGuard shows is the discipline: every decision explained, every trade gated. That's ArbGuard." |

## Timing table

| Segment | Start | End | Duration | Tab |
| --- | --- | --- | --- | --- |
| 1 Hook: 44% gap | 0:00 | 0:10 | 10 s | A |
| 2 Watcher spots it | 0:10 | 0:22 | 12 s | A |
| 3 Decision trail: FIRE expanded | 0:22 | 0:42 | 20 s | B |
| 4 Risk guard blocks the repeat (COOLDOWN) | 0:42 | 0:58 | 16 s | B (+ terminal) |
| 5 Chat: applied, rejected over ceiling, cannot release kill switch | 0:58 | 1:18 | 20 s | B |
| 6 Real loop on-chain | 1:18 | 1:40 | 22 s | A → C → D |
| 7 PnL | 1:40 | 1:50 | 10 s | A → E |
| 8 Honest limitations + close | 1:50 | 2:00 | 10 s | A |
| **Total** | | | **2:00** | |

## Facts behind the narration (for fact-checking the cut)

| Claim | Source |
| --- | --- |
| "about 44 percent" gap | `midSpreadBps` 4405.07 at the FIRE (mids 78.10 vs 54.22). Later rows stay between 4,397 and 4,405 bps. |
| required 262.79 bps = 34.98 + 100 + 77.81 + 50 | `thresholds` of decision `d-36329254-1795845167140` |
| Blocked 40 s later on COOLDOWN, MAX_TRADES, KILL_SWITCH (and PAUSED) | decision at 05:53:27.643Z, `risk.violations` |
| Ceiling 25 for max daily loss | `HARD_LIMITS.maxDailyLossUsdt.max` in `src/risk/config.ts` |
| Chat cannot release the kill switch | `validateRiskPatch` + `isChatActor` in `src/risk/config.ts`. The LLM acts as `chat-llm`, which also matches. |
| Leg amounts, 5 confirmed txs, gas 0.000393157 HSK | explorer API, see README "Live proof" |
| 0.1 → 0.116323 HSK + WHSK | RPC balances at block 36329257 and after the loop |
| "another bot already works them" | `npm run activity`: 18 cross-pool txs in the last 100k blocks |

Do **not** say: "profitable strategy", "would work on mainnet", "risk-free", or any USD figure for the profit
(testnet USDT has no value; the dashboard's +1.08 USDT is a unit conversion at the average pool mid).
