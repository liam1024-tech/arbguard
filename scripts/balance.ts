import { formatUnits } from "viem";
import { assertTestnet, getAccount, getPublicClient } from "../src/chain/clients.js";
import { TOKENS, erc20Abi } from "../src/config/index.js";

const client = getPublicClient();
await assertTestnet(client);
const { address } = getAccount();
const native = await client.getBalance({ address });
console.log(`address ${address}`);
console.log(`HSK  ${formatUnits(native, 18)}`);
for (const t of Object.values(TOKENS)) {
  const bal = await client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  console.log(`${t.symbol.padEnd(4)} ${formatUnits(bal, t.decimals)}`);
}
