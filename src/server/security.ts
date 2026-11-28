/**
 * Bind/auth rules for the dashboard server (pure, unit tested).
 *
 * - Bind host comes from ARBGUARD_HOST (default 127.0.0.1). The container image sets 0.0.0.0.
 * - Loopback bind without ARBGUARD_API_TOKEN: local operator mode, POSTs open (same-origin check still applies).
 * - Any bind with ARBGUARD_API_TOKEN: every POST needs "Authorization: Bearer <token>"; GETs stay open.
 * - Non-loopback bind WITHOUT a token: public read-only mode. Every POST is refused (no pause/kill/limits/chat),
 *   and the REAL controller refuses to start at all (only the mock demo may be exposed tokenless).
 * - ARBGUARD_READ_ONLY=1 forces read-only mode: every POST is refused even with a valid token.
 */
import { timingSafeEqual } from "node:crypto";

export type ControllerKind = "mock" | "real";

export interface ServerSecurity {
  readonly host: string;
  readonly port: number;
  readonly controller: ControllerKind;
  readonly loopback: boolean;
  /** Bearer token required for POSTs, if set. */
  readonly apiToken: string | undefined;
  /** No POST is accepted at all (public viewer). */
  readonly readOnly: boolean;
  readonly warnings: readonly string[];
}

export const MIN_TOKEN_LENGTH = 16;

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice(7) : h;
  return /^127(\.\d{1,3}){3}$/.test(v4);
}

const truthy = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());

/** Resolve and validate the server's bind/auth settings from env. Throws on an unsafe or invalid combination. */
export function resolveServerSecurity(env: Record<string, string | undefined>): ServerSecurity {
  const host = env.ARBGUARD_HOST?.trim() || "127.0.0.1";
  const portRaw = env.ARBGUARD_PORT?.trim() || "8787";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`ARBGUARD_PORT must be an integer in [1, 65535], got "${portRaw}"`);
  const kind = (env.ARBGUARD_CONTROLLER?.trim() || "mock").toLowerCase();
  if (kind !== "mock" && kind !== "real") throw new Error(`ARBGUARD_CONTROLLER must be "mock" or "real", got "${kind}"`);
  const token = env.ARBGUARD_API_TOKEN?.trim() || undefined;
  if (token !== undefined && token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`ARBGUARD_API_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (use e.g. \`openssl rand -hex 32\`)`);
  }
  const loopback = isLoopbackHost(host);
  const warnings: string[] = [];
  if (!loopback && !token) {
    if (kind === "real") {
      throw new Error(
        `refusing to start the real controller on non-loopback host ${host} without ARBGUARD_API_TOKEN ` +
          `(set a token, or bind ARBGUARD_HOST=127.0.0.1, or use ARBGUARD_CONTROLLER=mock for a public demo)`,
      );
    }
    warnings.push(`bound to ${host} without ARBGUARD_API_TOKEN: public read-only mode, all POST routes are refused`);
  }
  const forcedReadOnly = truthy(env.ARBGUARD_READ_ONLY);
  const readOnly = forcedReadOnly || (!loopback && !token);
  if (forcedReadOnly) warnings.push("ARBGUARD_READ_ONLY=1: all POST routes are refused, even with a token");
  return { host, port, controller: kind, loopback, apiToken: token, readOnly, warnings };
}

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type MutationCheck = { readonly ok: true } | { readonly ok: false; readonly status: 401 | 403; readonly error: string };

/** Decide whether a POST may proceed. */
export function checkMutationAuth(opts: { readOnly: boolean; apiToken: string | undefined }, authorization: string | undefined): MutationCheck {
  if (opts.readOnly) return { ok: false, status: 403, error: "read-only public mode: operator actions are disabled on this server" };
  if (opts.apiToken && !tokenMatches(authorization, opts.apiToken)) return { ok: false, status: 401, error: "missing or bad API token" };
  return { ok: true };
}
