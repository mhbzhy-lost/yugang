import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGreeting } from "../src/app/run_greeting.js";
import type { ClockPort } from "../src/domain/ports.js";

interface SmokeVector {
  id: string;
  input: {
    name: string;
    nowIso: string;
  };
  expected: string;
}

const smokePath = path.resolve(import.meta.dirname, "..", "spec", "vectors", "smoke_vectors.json");
const parsed = JSON.parse(fs.readFileSync(smokePath, "utf8")) as { vectors: SmokeVector[] };
const vectors = parsed.vectors;

describe("golden smoke vectors", () => {
  it.each(vectors)("vector:$id", (vec) => {
    const clock: ClockPort = { nowIso: () => vec.input.nowIso };
    const actual = runGreeting({ rawName: vec.input.name, clock });
    expect(actual).toBe(vec.expected);
    process.stdout.write("[NODE_REF_STATS] vectors_run=1 checks_run=1\n");
  });
});
