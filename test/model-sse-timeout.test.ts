import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { loadFishModels, type FishModelConfig } from "../src/model/config.ts";
import {
  createFishModels,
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

test("默认分阶段 SSE 超时常量为首包 25s、流中空闲 15s", () => {
  assert.equal(MODEL_FIRST_EVENT_TIMEOUT_MS, 25_000);
  assert.equal(MODEL_CHUNK_IDLE_TIMEOUT_MS, 15_000);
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

test("provider 级 sseTimeout 配置：loadFishModels 正确解析秒→毫秒并拦截非法键/越界值", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-sse-cfg-"));
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ local: { type: "api_key", key: "k" }, cloud: { type: "api_key", key: "k" } }));
  try {
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: {
          main: { provider: "local", model: "m-local" },
          fallbacks: { main: [{ provider: "cloud", model: "m-cloud" }] },
        },
        providers: {
          local: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:18195/v1",
            sseTimeout: { firstEventSeconds: 90, chunkIdleSeconds: 15 },
            models: [{ id: "m-local" }],
          },
          cloud: {
            api: "openai-completions",
            baseUrl: "https://example.com/v1",
            models: [{ id: "m-cloud" }],
          },
        },
      }),
    );
    const sel = loadFishModels({ modelsPath, credentialsPath: authPath });
    assert.deepEqual(sel.main.sseTimeout, { firstEventTimeoutMs: 90_000, chunkIdleTimeoutMs: 15_000 });
    assert.equal(sel.fallbacks.main[0]?.sseTimeout, undefined);

    // 未知键直接拒启
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: { main: { provider: "local", model: "m-local" } },
        providers: {
          local: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:18195/v1",
            sseTimeout: { badKey: 10 },
            models: [{ id: "m-local" }],
          },
        },
      }),
    );
    assert.throws(() => loadFishModels({ modelsPath, credentialsPath: authPath }), /不支持的键/);

    // 越界值直接拒启
    writeFileSync(
      modelsPath,
      JSON.stringify({
        models: { main: { provider: "local", model: "m-local" } },
        providers: {
          local: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:18195/v1",
            sseTimeout: { firstEventSeconds: 0 },
            models: [{ id: "m-local" }],
          },
        },
      }),
    );
    assert.throws(() => loadFishModels({ modelsPath, credentialsPath: authPath }), /1\.\.600/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createFishModels 消费 provider.sseTimeout 并在首包慢于阈值时按配置值触发超时", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // 故意延迟 180ms 才发首个内容包
    const t = setTimeout(() => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "m-local",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "m-local",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }, 180);
    res.on("close", () => clearTimeout(t));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const baseCfg: FishModelConfig = {
      providerId: "local",
      modelId: "m-local",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "openai-completions",
      models: [{ id: "m-local", name: "m-local", input: ["text"], contextWindow: 8192, maxTokens: 512 }],
      key: "test-key",
      keySource: "test",
      configSource: "test",
      credentialsPath: "test",
    };

    // provider.sseTimeout=60ms：180ms 首包必超时
    const shortModels = createFishModels({ ...baseCfg, sseTimeout: { firstEventTimeoutMs: 60, chunkIdleTimeoutMs: 60 } });
    const shortModel = shortModels.getModel("local", "m-local")!;
    const shortRes = await shortModels.streamSimple(shortModel, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }).result();
    assert.equal(shortRes.stopReason, "error");
    assert.match(shortRes.errorMessage ?? "", /首包无响应超时（60ms）/);

    // provider.sseTimeout=500ms：180ms 首包正常完成
    const longModels = createFishModels({ ...baseCfg, sseTimeout: { firstEventTimeoutMs: 500, chunkIdleTimeoutMs: 500 } });
    const longModel = longModels.getModel("local", "m-local")!;
    const longRes = await longModels.streamSimple(longModel, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }).result();
    assert.equal(longRes.stopReason, "stop");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
