import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type RawOneBotMessage, normalizeInboundMessage } from "../src/domain/message_normalize.js";
import { parseSessionKey } from "../src/domain/session_key.js";

interface SessionKeyVector {
  id: string;
  kind: "session_key";
  input: { raw: string };
  expected: {
    kind: "group" | "private";
    id: string;
    persona?: string;
    baseKey: string;
    fullKey: string;
  };
}

interface NormalizeVector {
  id: string;
  kind: "normalize";
  input: {
    selfId: string;
    message: RawOneBotMessage;
  };
  expected: {
    dropped: false;
    mentioned: boolean;
    isBareAt: boolean;
    gateText: string;
  };
}

type SmokeVector = SessionKeyVector | NormalizeVector;

const smokePath = path.resolve(import.meta.dirname, "..", "spec", "vectors", "smoke_vectors.json");
const parsed = JSON.parse(fs.readFileSync(smokePath, "utf8")) as { vectors: SmokeVector[] };
const vectors = parsed.vectors;

describe("golden smoke vectors", () => {
  it.each(vectors)("vector:$id", (vec) => {
    if (vec.kind === "session_key") {
      const actual = parseSessionKey(vec.input.raw);
      expect(actual).toEqual(vec.expected);
    } else {
      const actual = normalizeInboundMessage(vec.input.message, vec.input.selfId);
      expect(actual.dropped).toBe(false);
      if (!actual.dropped) {
        expect(actual.message.mentioned).toBe(vec.expected.mentioned);
        expect(actual.message.isBareAt).toBe(vec.expected.isBareAt);
        expect(actual.message.gateText).toBe(vec.expected.gateText);
      }
    }
    process.stdout.write("[NODE_REF_STATS] vectors_run=1 checks_run=1\n");
  });
});
