import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  makeMockToolOutput,
  mockToolResult,
  parseReplayToolPolicy,
  parseReplayToolPolicyJson,
  REPLAY_DEFAULT_REAL_TOOLS,
  resolveToolMode,
  validateReplayToolPolicyNames,
} from "../src/app/replay-tool-policy.ts";
import {
  createReplayToolHooks,
  createReplayToolHooksFromEnv,
  isReplayManualBeatsEnabled,
  isReplayModeAllowed,
  redactReplayText,
  replayNow,
  setReplayNowOverride,
  type ReplayToolCallRecord,
} from "../src/app/replay-hooks.ts";

describe("replay-tool-policy", () => {
  it("parses valid policy with trim and deduplication", () => {
    const policy = parseReplayToolPolicy({
      default: "real",
      mock: [" dispatch_research ", "dispatch_research", "search"],
      real: ["say_words", " say_words "],
    });
    assert.equal(policy.default, "real");
    assert.deepEqual(policy.mock, ["dispatch_research", "search"]);
    assert.deepEqual(policy.real, ["say_words"]);
    assert.equal(resolveToolMode(policy, "dispatch_research"), "mock");
    assert.equal(resolveToolMode(policy, "say_words"), "real");
    assert.equal(resolveToolMode(policy, "react"), "real");
    assert.deepEqual(REPLAY_DEFAULT_REAL_TOOLS, ["say_words", "say_media", "say_meme", "react", "read_stream", "grep_stream", "submit_situation_brief"]);
  });

  it("rejects conflicting tool in both mock and real", () => {
    assert.throws(
      () => parseReplayToolPolicy({ default: "mock", mock: ["dispatch_draw"], real: ["dispatch_draw"] }),
      /冲突/,
    );
  });

  it("rejects invalid default, non-array mock/real, and malformed JSON", () => {
    assert.throws(() => parseReplayToolPolicy({ default: "auto" }), /default/);
    assert.throws(() => parseReplayToolPolicy({ default: "real", mock: "search" }), /mock/);
    assert.throws(() => parseReplayToolPolicy({ default: "real", real: 123 }), /real/);
    assert.throws(() => parseReplayToolPolicyJson("{bad json"), /JSON|parse/i);
  });

  it("validates policy tool names against known registered tools", () => {
    const known = ["say_words", "say_media", "say_meme", "react", "dispatch_draw", "search"];
    const good = parseReplayToolPolicy({ default: "mock", real: ["say_words", "dispatch_draw"] });
    assert.doesNotThrow(() => validateReplayToolPolicyNames(good, known));

    const bad = parseReplayToolPolicy({ default: "real", mock: ["say_word"] });
    assert.throws(
      () => validateReplayToolPolicyNames(bad, known),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes("say_word") && msg.includes("say_words");
      },
    );
  });

  it("mockToolResult and makeMockToolOutput follow pi-durable output contract", () => {
    const text = mockToolResult("dispatch_draw", { prompt: "sunset beach" }, 1);
    assert.match(text, /sunset beach/);
    assert.match(text, /离线回放 mock/);
    const out = makeMockToolOutput(text);
    assert.deepEqual(out, { output: [{ type: "text", text }] });
    assert.equal("content" in out, false);
  });
});

describe("replay-hooks", () => {
  it("gates replay mode and manual beats strictly (fail-closed in container)", () => {
    assert.equal(isReplayModeAllowed({}), false);
    assert.equal(isReplayModeAllowed({ YUGANG_REPLAY: "1" }), true);
    assert.equal(isReplayModeAllowed({ YUGANG_REPLAY: "1", YUGANG_CONTAINER: "1" }), false);
    assert.equal(isReplayManualBeatsEnabled({ YUGANG_REPLAY: "1" }), false);
    assert.equal(isReplayManualBeatsEnabled({ YUGANG_REPLAY: "1", YUGANG_REPLAY_MANUAL_BEATS: "1" }), true);
    assert.equal(isReplayManualBeatsEnabled({ YUGANG_REPLAY: "1", YUGANG_REPLAY_MANUAL_BEATS: "1", YUGANG_CONTAINER: "1" }), false);
  });

  it("createReplayToolHooksFromEnv returns undefined when YUGANG_REPLAY!=1 and throws inside container", () => {
    assert.equal(
      createReplayToolHooksFromEnv({
        env: { YUGANG_REPLAY_TOOL_POLICY: JSON.stringify({ default: "mock" }) },
      }),
      undefined,
    );

    assert.throws(
      () =>
        createReplayToolHooksFromEnv({
          env: { YUGANG_REPLAY: "1", YUGANG_CONTAINER: "1" },
        }),
      /YUGANG_CONTAINER|容器/,
    );

    const hooks = createReplayToolHooksFromEnv({
      env: { YUGANG_REPLAY: "1", YUGANG_REPLAY_TOOL_LOG: "/tmp/nonexistent-replay-tool-calls.jsonl" },
    });
    assert.ok(hooks);
    assert.equal(hooks.policy.default, "real");
    assert.equal(hooks.needsDummyScreenshotStub, false);
  });

  it("wraps mocked and real tools and writes redacted tool-calls.jsonl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-replay-hooks-"));
    const logPath = join(dir, "tool-calls.jsonl");
    try {
      const policy = parseReplayToolPolicy({
        default: "real",
        mock: ["dispatch_research", "screenshot_messages"],
      });
      const hooks = createReplayToolHooks({
        policy,
        logPath,
        chatKeyFor: (id) => `qq:group:${id}`,
      });
      assert.equal(hooks.needsDummyScreenshotStub, true);

      let origMockCalled = false;
      const wrappedMock = hooks.wrapToolExecute("dispatch_research", (async () => {
        origMockCalled = true;
        return { output: [{ type: "text", text: "should not run" }] };
      }) as never);

      const mockRes = (await wrappedMock(
        { query: "test topic" },
        { conversationId: "42" } as never,
        {} as never,
      )) as { output: { type: string; text: string }[] };
      assert.equal(origMockCalled, false);
      assert.ok(Array.isArray(mockRes.output));
      assert.equal(mockRes.output[0]?.type, "text");
      assert.equal("content" in mockRes, false);

      const wrappedReal = hooks.wrapToolExecute("say_words", (async (args: unknown) => {
        void args;
        return { output: [{ type: "text", text: "sent ok with Bearer secret-xyz" }] };
      }) as never);
      const realRes = (await wrappedReal(
        { text: "hello", authorization: "Bearer secret-xyz" },
        { conversationId: "42" } as never,
        {} as never,
      )) as { output: { type: string; text: string }[] };
      assert.equal(realRes.output[0]?.text, "sent ok with Bearer secret-xyz");

      const wrappedErr = hooks.wrapToolExecute("search", (async () => {
        throw new Error("upstream failed with apiKey=sk-1234567890abcdef");
      }) as never);
      await assert.rejects(
        () => wrappedErr({ query: "boom" }, { conversationId: "42" } as never, {} as never),
        /upstream failed/,
      );

      const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ReplayToolCallRecord);
      assert.equal(lines.length, 3);

      assert.equal(lines[0]!.tool, "dispatch_research");
      assert.equal(lines[0]!.mode, "mock");
      assert.equal(lines[0]!.ok, true);
      assert.equal(lines[0]!.chatKey, "qq:group:42");

      assert.equal(lines[1]!.tool, "say_words");
      assert.equal(lines[1]!.mode, "real");
      assert.equal(lines[1]!.ok, true);
      assert.equal(lines[1]!.argsSummary.includes("secret-xyz"), false);
      assert.equal(lines[1]!.resultSummary.includes("secret-xyz"), false);

      assert.equal(lines[2]!.tool, "search");
      assert.equal(lines[2]!.mode, "real");
      assert.equal(lines[2]!.ok, false);
      assert.equal(lines[2]!.error?.includes("sk-1234567890abcdef"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in redactReplayText", () => {
    const raw = `Authorization: Bearer secret-xyz {"apiKey":"abcd","token":"efgh"} key=sk-12345678901234567890`;
    const masked = redactReplayText(raw);
    assert.equal(masked.includes("secret-xyz"), false);
    assert.equal(masked.includes("abcd"), false);
    assert.equal(masked.includes("efgh"), false);
    assert.equal(masked.includes("sk-12345678901234567890"), false);
  });

  it("supports replayNow override and resets on null", () => {
    setReplayNowOverride(null);
    const before = Date.now();
    const cur = replayNow();
    assert.ok(Math.abs(cur - before) < 1000);

    setReplayNowOverride(1700000000000);
    assert.equal(replayNow(), 1700000000000);

    setReplayNowOverride(null);
    assert.ok(Math.abs(replayNow() - Date.now()) < 1000);
  });
});
