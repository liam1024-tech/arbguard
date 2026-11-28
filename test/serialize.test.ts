import { describe, expect, it } from "vitest";
import { toJsonLine, toJsonSafe } from "../src/watcher/serialize.js";

describe("serialize", () => {
  it("encodes bigints as decimal strings", () => {
    expect(toJsonSafe({ a: 10n ** 30n, b: [1n] })).toEqual({ a: "1000000000000000000000000000000", b: ["1"] });
    expect(toJsonLine({ x: 1n })).toBe('{"x":"1"}\n');
  });
});
