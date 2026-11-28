/** Generates a FRESH testnet-only wallet and writes the key to .env. Prints only the address. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const envPath = new URL("../.env", import.meta.url);
const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
if (/^PRIVATE_KEY=0x[0-9a-fA-F]{64}/m.test(existing) && !process.argv.includes("--force")) {
  console.error("A PRIVATE_KEY already exists in .env; refusing to overwrite (use --force).");
  process.exit(1);
}
const pk = generatePrivateKey();
const address = privateKeyToAccount(pk).address;
const base = existsSync(new URL("../.env.example", import.meta.url))
  ? readFileSync(new URL("../.env.example", import.meta.url), "utf8")
  : "HSK_RPC_URL=https://testnet.hsk.xyz\nPRIVATE_KEY=\n";
const body = base.replace(/^PRIVATE_KEY=.*$/m, `PRIVATE_KEY=${pk}\nWALLET_ADDRESS=${address}`);
writeFileSync(envPath, body, { mode: 0o600 });
console.log(`New testnet wallet address: ${address}`);
