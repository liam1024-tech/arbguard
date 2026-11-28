import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireAgentLock } from "../src/agent/lock.js";

describe("acquireAgentLock", () => {
  it("is exclusive while held, released on demand, and takes over stale locks", () => {
    const p = join(mkdtempSync(join(tmpdir(), "lock-")), "agent.lock");
    const release = acquireAgentLock(p);
    // our own pid is alive -> second acquire fails
    expect(() => acquireAgentLock(p)).toThrow(/holds/);
    release();
    expect(existsSync(p)).toBe(false);
    writeFileSync(p, JSON.stringify({ pid: 2 ** 22 + 12345 })); // almost certainly dead
    const r2 = acquireAgentLock(p);
    r2();
    writeFileSync(p, "garbage");
    acquireAgentLock(p)();
  });
});
