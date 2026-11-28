import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { DRY_RUN_PLACEHOLDER_ADDRESS, dryRunAddress } from "../src/chain/clients.js";

describe("dryRunAddress (no private key needed for dry-run)", () => {
  it("uses a placeholder when nothing is configured", () => {
    expect(dryRunAddress({})).toBe(DRY_RUN_PLACEHOLDER_ADDRESS);
    expect(dryRunAddress({ PRIVATE_KEY: "  " })).toBe(DRY_RUN_PLACEHOLDER_ADDRESS);
  });
  it("prefers the key's address, then ARBGUARD_DRY_RUN_ADDRESS", () => {
    const pk = generatePrivateKey(); // throwaway, generated in-memory for this test only
    expect(dryRunAddress({ PRIVATE_KEY: pk, ARBGUARD_DRY_RUN_ADDRESS: "0x" + "11".repeat(20) })).toBe(privateKeyToAccount(pk).address);
    expect(dryRunAddress({ ARBGUARD_DRY_RUN_ADDRESS: "0x" + "11".repeat(20) })).toBe("0x" + "11".repeat(20));
  });
  it("still rejects malformed values", () => {
    expect(() => dryRunAddress({ PRIVATE_KEY: "0x1234" })).toThrow(/malformed/);
    expect(() => dryRunAddress({ ARBGUARD_DRY_RUN_ADDRESS: "nope" })).toThrow(/malformed/);
  });
});
