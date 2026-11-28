import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentEvent, DecisionRecord, RiskConfig, SpreadPoint } from "../../src/agent/types.js";
import { ChatService } from "../../src/server/chat/index.js";
import { createDashboardServer } from "../../src/server/http.js";
import { MockAgentController } from "../../src/server/mock/mockController.js";

let ctrl: MockAgentController;
let server: Server;
let base: string;

async function start(opts: { apiToken?: string; readOnly?: boolean } = {}): Promise<void> {
  ctrl = new MockAgentController({ rows: [], historyTicks: 40, seed: 7 });
  server = createDashboardServer({ controller: ctrl, chat: new ChatService(ctrl), demo: true, heartbeatMs: 50, ...opts });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(): Promise<void> {
  ctrl.stop();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}

const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as any };
};
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};

describe("dashboard server routes", () => {
  beforeEach(() => start());
  afterEach(() => stop());

  it("GET /api/meta reports demo + testnet chain", async () => {
    const { status, body } = await get("/api/meta");
    expect(status).toBe(200);
    expect(body).toMatchObject({ demo: true, chainId: 133, explorerTxUrl: "https://testnet-explorer.hskchain.net/tx/", llm: false });
  });

  it("GET /api/status matches AgentStatus shape", async () => {
    const { body } = await get("/api/status");
    expect(body.chainId).toBe(133);
    expect(body.mode).toBe("dry-run");
    expect(body.balances).toHaveProperty("HSK");
    expect(body.pnl).toHaveProperty("realized.usdt");
    expect(body.pnl).toHaveProperty("dailyLoss");
    expect(Array.isArray(body.positions)).toBe(true);
  });

  it("GET history routes honour n and validate it", async () => {
    const spread = await get("/api/spread?n=10");
    expect(spread.body).toHaveLength(10);
    const p = spread.body[0] as SpreadPoint;
    expect(p.pools.map((x) => x.fee).sort((a, b) => a - b)).toEqual([500, 3000]);
    const ds = await get("/api/decisions?n=5");
    expect(ds.body).toHaveLength(5);
    expect(["FIRE", "SKIP"]).toContain((ds.body[0] as DecisionRecord).verdict);
    expect((await get("/api/trades?n=3")).status).toBe(200);
    expect((await get("/api/spread?n=-1")).status).toBe(400);
    expect((await get("/api/spread?n=abc")).status).toBe(400);
  });

  it("POST /api/risk applies valid changes and rejects ceiling violations atomically", async () => {
    const ok = await post("/api/risk", { slippageCapBps: 25, cooldownSec: 60 });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.config).toMatchObject({ slippageCapBps: 25, cooldownSec: 60 });

    const bad = await post("/api/risk", { slippageCapBps: 10, maxDailyLossUsdt: 1e6 });
    expect(bad.status).toBe(422);
    expect(bad.body.ok).toBe(false);
    expect(bad.body.errors.join(" ")).toMatch(/maxDailyLossUsdt/);
    const risk = (await get("/api/risk")).body as RiskConfig;
    expect(risk.slippageCapBps).toBe(25); // nothing applied from the rejected patch
  });

  it("POST /api/targets validates", async () => {
    expect((await post("/api/targets", { sizeUsdt: 20, riskAppetite: "low" })).body.ok).toBe(true);
    const bad = await post("/api/targets", { riskAppetite: "yolo" });
    expect(bad.status).toBe(422);
  });

  it("pause / resume / kill switch", async () => {
    expect((await post("/api/pause", {})).body.paused).toBe(true);
    expect((await post("/api/resume", {})).body.paused).toBe(false);
    expect((await post("/api/kill-switch", { on: true })).body.killSwitch).toBe(true);
    expect((await get("/api/status")).body.killSwitch).toBe(true);
    expect((await post("/api/kill-switch", { on: "yes" })).status).toBe(400);
  });

  it("POST /api/chat runs the parser and echoes validation", async () => {
    const ok = await post("/api/chat", { message: "set cooldown to 2m" });
    expect(ok.status).toBe(200);
    expect(ok.body.source).toBe("parser");
    expect(ok.body.actions).toEqual([{ kind: "setRisk", requested: expect.stringContaining("cooldown"), ok: true, errors: [] }]);
    expect(ctrl.getRiskConfig().cooldownSec).toBe(120);

    const rejected = await post("/api/chat", { message: "set max daily loss to 5000" });
    expect(rejected.body.actions[0].ok).toBe(false);
    expect(rejected.body.reply).toMatch(/REJECTED/);
    expect(ctrl.getRiskConfig().maxDailyLossUsdt).not.toBe(5000);

    const q = await post("/api/chat", { message: "show pnl" });
    expect(q.body.reply).toMatch(/realized/);
    expect(q.body.actions).toEqual([]);
  });

  it("chat kill switch is reflected in status", async () => {
    await post("/api/chat", { message: "kill switch on" });
    expect(ctrl.getStatus().killSwitch).toBe(true);
    const r = await post("/api/chat", { message: "resume" });
    expect(r.body.reply).toMatch(/kill switch is still ON/);
  });

  it("chat can engage but not release the kill switch; the dashboard route can release it", async () => {
    await post("/api/chat", { message: "kill switch on" });
    const off = await post("/api/chat", { message: "kill switch off" });
    expect(off.body.actions[0]).toMatchObject({ kind: "killSwitch", ok: false });
    expect(off.body.actions[0].errors[0]).toMatch(/chat may not release/);
    expect(ctrl.getRiskConfig().killSwitch).toBe(true);
    expect((await post("/api/kill-switch", { on: false })).body.killSwitch).toBe(false);
  });

  it("rejects bad bodies, unknown routes and cross-origin posts", async () => {
    expect((await post("/api/chat", "{not json")).status).toBe(400);
    expect((await post("/api/chat", { message: "" })).status).toBe(400);
    expect((await post("/api/risk", [1, 2])).status).toBe(400);
    expect((await get("/api/nope")).status).toBe(404);
    expect((await post("/api/pause", {}, { origin: "http://evil.example" })).status).toBe(403);
    expect(ctrl.getStatus().paused).toBe(false);
  });

  it("GET /api/events streams controller events over SSE", async () => {
    const ac = new AbortController();
    const res = await fetch(base + "/api/events", { signal: ac.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    ctrl.advance();
    const deadline = Date.now() + 2000;
    while (!buf.includes("event: decision") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    ac.abort();
    expect(buf).toContain("event: hello");
    expect(buf).toContain("event: spread");
    const frame = buf.split("event: decision\ndata: ")[1]!.split("\n")[0]!;
    expect((JSON.parse(frame) as AgentEvent).type).toBe("decision");
  });

  it("GET /healthz reports liveness without auth", async () => {
    const { status, body } = await get("/healthz");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, demo: true, chainId: 133, mode: "dry-run", readOnly: false });
    expect((await fetch(base + "/healthz", { method: "POST" })).status).toBe(405);
  });

  it("GET /api/risk/changes lists accepted and rejected attempts, oldest first", async () => {
    await post("/api/risk", { slippageCapBps: 25 });
    await post("/api/risk", { maxDailyLossUsdt: 1e6 });
    await post("/api/kill-switch", { on: true });
    const { status, body } = await get("/api/risk/changes?n=3");
    expect(status).toBe(200);
    expect(body.map((c: { ok: boolean; who: string }) => [c.who, c.ok])).toEqual([
      ["dashboard", true],
      ["dashboard", false],
      ["dashboard", true],
    ]);
    expect(body[1].errors.join()).toMatch(/maxDailyLossUsdt/);
    expect((await get("/api/risk/changes?n=1")).body).toHaveLength(1);
    expect((await get("/api/snapshot")).body.riskChanges).toHaveLength(3);
  });

  it("serves a placeholder when the web build is missing", async () => {
    const res = await fetch(base + "/");
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/web:build/);
  });
});

describe("read-only public mode", () => {
  beforeEach(() => start({ readOnly: true }));
  afterEach(() => stop());

  it("serves every GET but refuses every POST (even with a token header)", async () => {
    for (const path of ["/api/status", "/api/risk", "/api/risk/changes", "/api/decisions", "/api/trades", "/api/snapshot", "/healthz"]) {
      expect((await get(path)).status).toBe(200);
    }
    expect((await get("/api/meta")).body).toMatchObject({ readOnly: true });
    const before = ctrl.getRiskConfig();
    for (const [path, body] of [
      ["/api/pause", {}],
      ["/api/resume", {}],
      ["/api/kill-switch", { on: true }],
      ["/api/risk", { slippageCapBps: 20 }],
      ["/api/targets", { sizeUsdt: 10 }],
      ["/api/chat", { message: "kill switch on" }],
    ] as const) {
      const r = await post(path, body, { authorization: "Bearer whatever-token-123" });
      expect(r.status).toBe(403);
      expect(r.body.error).toMatch(/read-only/);
    }
    expect(ctrl.getRiskConfig()).toEqual(before);
    expect(ctrl.getStatus().paused).toBe(false);
    expect(ctrl.getRiskChanges(10)).toEqual([]);
  });
});

describe("API token", () => {
  beforeEach(() => start({ apiToken: "s3cret" }));
  afterEach(() => stop());

  it("requires the bearer token on mutating routes only", async () => {
    expect((await get("/api/status")).status).toBe(200);
    expect((await post("/api/pause", {})).status).toBe(401);
    expect((await post("/api/pause", {}, { authorization: "Bearer s3cret" })).status).toBe(200);
    expect((await post("/api/pause", {}, { authorization: "Bearer s3cret-but-longer" })).status).toBe(401);
    expect((await post("/api/pause", {}, { authorization: "s3cret" })).status).toBe(401);
    expect((await post("/api/chat", { message: "kill switch on" })).status).toBe(401);
    expect(ctrl.getStatus().killSwitch).toBe(false);
    expect((await get("/api/meta")).body).toMatchObject({ authRequired: true, readOnly: false });
  });
});
