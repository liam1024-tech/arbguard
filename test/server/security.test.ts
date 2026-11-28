import { describe, expect, it } from "vitest";
import { createController } from "../../src/server/controller.js";
import { checkMutationAuth, isLoopbackHost, MIN_TOKEN_LENGTH, resolveServerSecurity, tokenMatches } from "../../src/server/security.js";

const TOKEN = "t".repeat(MIN_TOKEN_LENGTH);

describe("isLoopbackHost", () => {
  it("recognises loopback forms only", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]", "::ffff:127.0.0.1"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "example.com", "128.0.0.1", "127.0.0.1.evil.com", ""]) expect(isLoopbackHost(h)).toBe(false);
  });
});

describe("resolveServerSecurity (bind/auth rules)", () => {
  it("defaults are safe: loopback, port 8787, mock controller, no token, writable locally", () => {
    expect(resolveServerSecurity({})).toMatchObject({ host: "127.0.0.1", port: 8787, controller: "mock", loopback: true, apiToken: undefined, readOnly: false, warnings: [] });
  });

  it("non-loopback without a token: mock becomes public read-only; real refuses to start", () => {
    const m = resolveServerSecurity({ ARBGUARD_HOST: "0.0.0.0" });
    expect(m.readOnly).toBe(true);
    expect(m.warnings.join()).toMatch(/read-only/);
    expect(() => resolveServerSecurity({ ARBGUARD_HOST: "0.0.0.0", ARBGUARD_CONTROLLER: "real" })).toThrow(/refusing to start the real controller/);
    expect(() => resolveServerSecurity({ ARBGUARD_HOST: "0.0.0.0", ARBGUARD_CONTROLLER: "real", ARBGUARD_READ_ONLY: "1" })).toThrow(/ARBGUARD_API_TOKEN/);
  });

  it("non-loopback with a token: real may start, POSTs need the token", () => {
    const s = resolveServerSecurity({ ARBGUARD_HOST: "0.0.0.0", ARBGUARD_CONTROLLER: "real", ARBGUARD_API_TOKEN: TOKEN });
    expect(s).toMatchObject({ loopback: false, readOnly: false, apiToken: TOKEN, controller: "real" });
  });

  it("loopback real controller needs no token", () => {
    expect(resolveServerSecurity({ ARBGUARD_CONTROLLER: "real" })).toMatchObject({ readOnly: false, apiToken: undefined });
  });

  it("ARBGUARD_READ_ONLY forces read-only even with a token", () => {
    expect(resolveServerSecurity({ ARBGUARD_API_TOKEN: TOKEN, ARBGUARD_READ_ONLY: "1" }).readOnly).toBe(true);
    expect(resolveServerSecurity({ ARBGUARD_READ_ONLY: "0" }).readOnly).toBe(false);
  });

  it("rejects short tokens, bad ports and unknown controllers", () => {
    expect(() => resolveServerSecurity({ ARBGUARD_API_TOKEN: "short" })).toThrow(/at least/);
    expect(() => resolveServerSecurity({ ARBGUARD_PORT: "0" })).toThrow(/ARBGUARD_PORT/);
    expect(() => resolveServerSecurity({ ARBGUARD_PORT: "abc" })).toThrow(/ARBGUARD_PORT/);
    expect(() => resolveServerSecurity({ ARBGUARD_CONTROLLER: "live" })).toThrow(/mock" or "real/);
  });

  it("empty values (as in .env.example) fall back to the safe defaults", async () => {
    expect(resolveServerSecurity({ ARBGUARD_HOST: "", ARBGUARD_PORT: "", ARBGUARD_CONTROLLER: "", ARBGUARD_API_TOKEN: "", ARBGUARD_READ_ONLY: "0" })).toMatchObject({
      host: "127.0.0.1",
      port: 8787,
      controller: "mock",
      apiToken: undefined,
      readOnly: false,
    });
    const h = await createController({ ARBGUARD_CONTROLLER: "", MOCK_SPREAD_LOG: "", MOCK_TICK_MS: "" });
    expect(h.demo).toBe(true);
    await h.stop();
  });

  it("createController refuses the real agent on a public bind without a token (before touching RPC)", async () => {
    await expect(createController({ ARBGUARD_CONTROLLER: "real", ARBGUARD_HOST: "0.0.0.0" })).rejects.toThrow(/refusing/);
  });
});

describe("checkMutationAuth", () => {
  it("read-only refuses everything with 403", () => {
    expect(checkMutationAuth({ readOnly: true, apiToken: TOKEN }, `Bearer ${TOKEN}`)).toMatchObject({ ok: false, status: 403 });
  });
  it("token mode demands an exact bearer token", () => {
    const o = { readOnly: false, apiToken: TOKEN };
    expect(checkMutationAuth(o, `Bearer ${TOKEN}`).ok).toBe(true);
    expect(checkMutationAuth(o, undefined)).toMatchObject({ ok: false, status: 401 });
    expect(checkMutationAuth(o, TOKEN)).toMatchObject({ ok: false, status: 401 });
    expect(checkMutationAuth(o, `Bearer ${TOKEN}x`)).toMatchObject({ ok: false, status: 401 });
  });
  it("open local mode allows POSTs", () => {
    expect(checkMutationAuth({ readOnly: false, apiToken: undefined }, undefined).ok).toBe(true);
  });
  it("tokenMatches is length-safe", () => {
    expect(tokenMatches("Bearer ", TOKEN)).toBe(false);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(false);
  });
});
