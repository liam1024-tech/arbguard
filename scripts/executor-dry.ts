/**
 * One dry-run loop against live testnet state using eth_call state overrides (never sends).
 * Env: DIRECTION (WHSK_FIRST|USDT_FIRST, default WHSK_FIRST), SIZE (start token, default 0.5), SLIPPAGE_BPS (50).
 */
import { assertTestnet, getAccount, getPublicClient } from "../src/chain/clients.js";
import { getPoolStates } from "../src/watcher/quotes.js";
import { Executor, probeStateOverride, viemChainPort } from "../src/executor/index.js";
import { toUnits } from "../src/lib/math.js";

const client = getPublicClient();
await assertTestnet(client);
const port = viemChainPort(client, getAccount().address);
const overrides = await probeStateOverride(port);
const direction = (process.env.DIRECTION ?? "WHSK_FIRST") as "WHSK_FIRST" | "USDT_FIRST";
const pools = await getPoolStates(client);
const cheap = pools[0]!.midPriceUsdtPerWhsk <= pools[1]!.midPriceUsdtPerWhsk ? pools[0]! : pools[1]!;
const rich = cheap === pools[0] ? pools[1]! : pools[0]!;
const [firstFee, secondFee] = direction === "WHSK_FIRST" ? [rich.fee, cheap.fee] : [cheap.fee, rich.fee];
const amountIn = toUnits(process.env.SIZE ?? "0.5", 18);
const ex = new Executor({ port, mode: "dry-run", stateOverride: overrides });
const r = await ex.runLoop({
  decisionId: "manual-dry",
  direction,
  firstFee,
  secondFee,
  amountIn,
  wrapAmount: direction === "WHSK_FIRST" ? amountIn : 0n,
  slippageBps: Number(process.env.SLIPPAGE_BPS ?? 50),
  usdtPerWhsk: (cheap.midPriceUsdtPerWhsk + rich.midPriceUsdtPerWhsk) / 2,
});
console.log(JSON.stringify({ stateOverrideSupported: overrides, ...r.record }, null, 2));
