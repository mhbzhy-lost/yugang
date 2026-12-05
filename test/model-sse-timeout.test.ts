import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  MODEL_CHUNK_IDLE_TIMEOUT_MS,
  MODEL_FIRST_EVENT_TIMEOUT_MS,
  wrapStreamWithIdleTimeout,
} from "../src/model/models.ts";

const TEST_MODEL: Model<Api> = {
  id: "gemini-4-hydrogen",
  name: "gemini-4-hydrogen",
  api: "google-generative-ai",
  provider: "cliproxyapi-gemini",
  baseUrl: "http://cliproxyapi:8317/v1beta",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("默认分阶段 SSE 超时常量为首包 25s、流中空闲 5s", () => {
  assert.equal(MODEL_FIRST_EVENT_TIMEOUT_MS, 25_000);
  assert.equal(MODEL_CHUNK_IDLE_TIMEOUT_MS, 5_000);
});

test("SSE 首包无响应超时：触发 abort 并在底层忽略 abort 时也能立即终止返回 error", async () => {
  let aborted = false;
  const wrapped = wrapStreamWithIdleTimeout(
    TEST_MODEL,
    (signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      // 模拟底层半开连接：永不 push 任何事件，也不响应 abort
      return createAssistantMessageEventStream();
    },
    undefined,
    { firstEventTimeoutMs: 40, chunkIdleTimeoutMs: 25 },
  );

  const events = [];
  for await (const ev of wrapped) events.push(ev);
  const res = await wrapped.result();

  assert.equal(aborted, true);
  assert.equal(res.stopReason, "error");
  assert.match(res.errorMessage ?? "", /首包无响应超时/);
  assert.equal(events.at(-1)?.type, "error");
});

test("SSE 流中无响应超时：仅 start 不切换短超时，收到首个内容事件后才切到 chunkIdleTimeoutMs", async () => {
  let aborted = false;
  const wrapped = wrapStreamWithIdleTimeout(
    TEST_MODEL,
    (signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      const inner = createAssistantMessageEventStream();
      const partial = makeAssistantMessage("");
      // 10ms 收到 HTTP 200 建连 start（此时仍在等首包，不应按 35ms 误杀）
      setTimeout(() => inner.push({ type: "start", partial }), 10);
      // 65ms 收到首个真实内容事件（超过 35ms 但小于 250ms 首包超时），此时切到 35ms 流中超时
      setTimeout(() => inner.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial }), 65);
      // 之后不再发送任何事件
      return inner;
    },
    undefined,
    { firstEventTimeoutMs: 250, chunkIdleTimeoutMs: 35 },
  );

  const t0 = Date.now();
  const res = await wrapped.result();
  const elapsed = Date.now() - t0;

  assert.equal(aborted, true);
  assert.equal(res.stopReason, "error");
  assert.match(res.errorMessage ?? "", /流中断\/无响应超时/);
  assert.ok(elapsed >= 90 && elapsed < 200, `应在收到首个内容事件后 ~35ms 触发（实际 ${elapsed}ms）`);
});

test("SSE 持续吐字不误杀：总耗时超过首包超时但每包间隔小于流中超时，正常完成", async () => {
  const wrapped = wrapStreamWithIdleTimeout(
    TEST_MODEL,
    () => {
      const inner = createAssistantMessageEventStream();
      const partial = makeAssistantMessage("hi");
      setTimeout(() => inner.push({ type: "start", partial }), 10);
      setTimeout(() => inner.push({ type: "text_delta", contentIndex: 0, delta: "a", partial }), 35);
      setTimeout(() => inner.push({ type: "text_delta", contentIndex: 0, delta: "b", partial }), 60);
      setTimeout(() => inner.push({ type: "text_delta", contentIndex: 0, delta: "c", partial }), 85);
      setTimeout(() => {
        const finalMsg = makeAssistantMessage("abc");
        inner.push({ type: "done", reason: "stop", message: finalMsg });
        inner.end(finalMsg);
      }, 110);
      return inner;
    },
    undefined,
    { firstEventTimeoutMs: 50, chunkIdleTimeoutMs: 45 },
  );

  const res = await wrapped.result();
  assert.equal(res.stopReason, "stop");
  assert.deepEqual(res.content, [{ type: "text", text: "abc" }]);
});

test("上游 signal 取消会透传给底层且不误报为 SSE 超时", async () => {
  const upstream = new AbortController();
  let innerAborted = false;
  const wrapped = wrapStreamWithIdleTimeout(
    TEST_MODEL,
    (signal) => {
      const inner = createAssistantMessageEventStream();
      signal.addEventListener("abort", () => {
        innerAborted = true;
        const msg: AssistantMessage = { ...makeAssistantMessage(""), stopReason: "aborted", errorMessage: "cancelled" };
        inner.push({ type: "error", reason: "aborted", error: msg });
        inner.end(msg);
      });
      return inner;
    },
    upstream.signal,
    { firstEventTimeoutMs: 500, chunkIdleTimeoutMs: 500 },
  );

  setTimeout(() => upstream.abort(), 15);
  const res = await wrapped.result();
  assert.equal(innerAborted, true);
  assert.equal(res.stopReason, "aborted");
  assert.equal(res.errorMessage, "cancelled");
});
