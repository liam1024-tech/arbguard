/**
 * Single-instance lock per data dir: two agents on one wallet would bypass cooldown/position limits
 * (each process has its own in-memory state). A stale lock (dead pid) is taken over.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireAgentLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), { flag: "wx" });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          if (JSON.parse(readFileSync(path, "utf8")).pid === process.pid) unlinkSync(path);
        } catch {
          /* already gone */
        }
      };
      process.once("exit", release);
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = NaN;
      try {
        pid = Number(JSON.parse(readFileSync(path, "utf8")).pid);
      } catch {
        /* corrupt lock -> stale */
      }
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
        throw new Error(`another ArbGuard agent (pid ${pid}) holds ${path}; stop it or use a different AGENT_DATA_DIR`);
      }
      unlinkSync(path);
    }
  }
  throw new Error(`could not acquire ${path}`);
}
