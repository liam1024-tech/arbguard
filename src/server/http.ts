/**
 * Dashboard HTTP API + Server-Sent Events + static dashboard, all on one port. Bind/auth rules live in
 * ./security.ts: GETs are always open; POSTs need "Authorization: Bearer <token>" when a token is set and are
 * refused outright in read-only (public) mode. GET /healthz is a cheap liveness/readiness probe.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import type { AgentController, AgentEvent, RiskConfig, TargetsInput } from "../agent/types.js";
import { ChatService } from "./chat/index.js";
import { checkMutationAuth } from "./security.js";

export const EXPLORER_TX_URL = "https://testnet-explorer.hskchain.net/tx/";

export interface ServerOptions {
  controller: AgentController;
  chat?: ChatService;
  demo: boolean;
  staticDir?: string;
  apiToken?: string;
  /** Refuse every POST (public viewer). */
  readOnly?: boolean;
  heartbeatMs?: number;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(json);
}

async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function asObject(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "expected a JSON object");
  return v as Record<string, unknown>;
}

function count(url: URL, dflt: number): number {
  const raw = url.searchParams.get("n");
  if (raw === null) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, "n must be a non-negative integer");
  return Math.min(n, 5000);
}

export function createDashboardServer(opts: ServerOptions): Server {
  const ctrl = opts.controller;
  const chat = opts.chat ?? new ChatService(ctrl);
  const staticDir = opts.staticDir ? resolve(opts.staticDir) : undefined;
  const clients = new Set<ServerResponse>();

  const unsubscribe = ctrl.subscribe((event: AgentEvent) => {
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const c of clients) c.write(frame);
  });
  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(`: ping\n\n`);
  }, opts.heartbeatMs ?? 15_000);
  heartbeat.unref();

  function checkMutation(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin) {
      let host: string;
      try {
        host = new URL(origin).host;
      } catch {
        throw new HttpError(403, "bad origin");
      }
      if (host !== req.headers.host) throw new HttpError(403, "cross-origin request refused");
    }
    const auth = checkMutationAuth({ readOnly: opts.readOnly ?? false, apiToken: opts.apiToken }, req.headers.authorization);
    if (!auth.ok) throw new HttpError(auth.status, auth.error);
  }

  function meta() {
    return {
      demo: opts.demo,
      chainId: 133,
      network: "HSK Chain Testnet",
      explorerTxUrl: EXPLORER_TX_URL,
      llm: chat.llmEnabled,
      authRequired: Boolean(opts.apiToken),
      readOnly: opts.readOnly ?? false,
    };
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = `${req.method} ${url.pathname}`;
    if (req.method === "POST") checkMutation(req);
    switch (route) {
      case "GET /api/health":
        return send(res, 200, { ok: true });
      case "GET /api/meta":
        return send(res, 200, meta());
      case "GET /api/status":
        return send(res, 200, ctrl.getStatus());
      case "GET /api/spread":
        return send(res, 200, ctrl.getSpreadHistory(count(url, 300)));
      case "GET /api/decisions":
        return send(res, 200, ctrl.getDecisions(count(url, 50)));
      case "GET /api/trades":
        return send(res, 200, ctrl.getTrades(count(url, 50)));
      case "GET /api/risk":
        return send(res, 200, ctrl.getRiskConfig());
      case "GET /api/risk/changes":
        return send(res, 200, ctrl.getRiskChanges(count(url, 50)));
      case "GET /api/snapshot":
        return send(res, 200, {
          meta: meta(),
          status: ctrl.getStatus(),
          risk: ctrl.getRiskConfig(),
          spread: ctrl.getSpreadHistory(count(url, 300)),
          decisions: ctrl.getDecisions(50),
          trades: ctrl.getTrades(50),
          riskChanges: ctrl.getRiskChanges(50),
        });
      case "POST /api/risk": {
        const body = asObject(await readJson(req));
        const result = ctrl.setRiskConfig(body as Partial<RiskConfig>, "dashboard");
        return send(res, result.ok ? 200 : 422, { ...result, config: ctrl.getRiskConfig() });
      }
      case "POST /api/targets": {
        const body = asObject(await readJson(req));
        const result = ctrl.setTargets(body as TargetsInput, "dashboard");
        return send(res, result.ok ? 200 : 422, { ...result, targets: ctrl.getStatus().targets });
      }
      case "POST /api/pause":
        ctrl.pause();
        return send(res, 200, { ok: true, paused: ctrl.getStatus().paused });
      case "POST /api/resume":
        ctrl.resume();
        return send(res, 200, { ok: true, paused: ctrl.getStatus().paused });
      case "POST /api/kill-switch": {
        const body = asObject(await readJson(req));
        if (typeof body.on !== "boolean") throw new HttpError(400, "on must be boolean");
        ctrl.killSwitch(body.on, "dashboard");
        return send(res, 200, { ok: ctrl.getRiskConfig().killSwitch === body.on, killSwitch: ctrl.getRiskConfig().killSwitch });
      }
      case "POST /api/chat": {
        const body = asObject(await readJson(req));
        if (typeof body.message !== "string" || !body.message.trim()) throw new HttpError(400, "message must be a non-empty string");
        return send(res, 200, await chat.handle(body.message));
      }
      case "GET /api/events": {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`retry: 3000\n\n`);
        res.write(`event: hello\ndata: ${JSON.stringify({ meta: meta() })}\n\n`);
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      default:
        throw new HttpError(404, `no route ${route}`);
    }
  }

  function serveStatic(res: ServerResponse, url: URL): void {
    if (!staticDir || !existsSync(staticDir)) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ArbGuard API is running. Build the dashboard with `npm run web:build` (or use `npm run web:dev`).\n");
      return;
    }
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
    let file = join(staticDir, path);
    if (!file.startsWith(staticDir)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      path = "index.html";
      file = join(staticDir, path);
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  }

  function healthz(res: ServerResponse): void {
    try {
      const s = ctrl.getStatus();
      // Only coarse, non-sensitive fields: this endpoint is meant for load balancers and docker healthchecks.
      send(res, 200, { ok: true, demo: opts.demo, chainId: s.chainId || 133, mode: s.mode, running: s.running, lastUpdate: s.lastUpdate, readOnly: opts.readOnly ?? false });
    } catch {
      send(res, 503, { ok: false });
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
      return healthz(res);
    }
    if (!url.pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
      return serveStatic(res, url);
    }
    api(req, res, url).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof HttpError ? err.message : "internal error";
      if (!(err instanceof HttpError)) console.error("[server]", err);
      if (!res.headersSent) send(res, status, { error: message });
      else res.end();
    });
  });
  server.on("close", () => {
    unsubscribe();
    clearInterval(heartbeat);
    for (const c of clients) c.end();
    clients.clear();
  });
  return server;
}
