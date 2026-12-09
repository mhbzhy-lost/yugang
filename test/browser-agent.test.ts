/**
 * 浏览器子代理提示词、RPC 客户端与执行循环单元测试：
 *  - loadPrompts 加载 agents/browser/system.md 与 agents/browser/tools.json
 *  - createHttpBrowserClient 的 Bearer 鉴权、协议载荷、错误脱敏与超时/中止控制
 *  - runBrowserSubagent 多步工具循环（navigate -> snapshot -> click -> summary）：
 *    - 模型单步观测 ≤ 4KB UTF-8，沙盒抓包保留换行全量写入
 *    - 每步触发 onStep，BrowserAuditStep 含截断 params、脱敏 URL、≤ 2KB observationExcerpt
 *    - 仅收集经 SSRF 守卫校验通过的 verifiedFinalUrls
 *  - maxSteps 上限触达时以 aborted: true 干净收口并写 index.json
 *  - 第 3 步 abort / 抛错时清理调用 client.abort(runId)，保留前 2 步且错误文本已脱敏
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Models } from "@earendil-works/pi-ai";
import { loadPrompts } from "../src/prompt/index.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { createBrowserSandboxSink } from "../src/browser/sandbox-sink.ts";
import { BrowserClientError, createHttpBrowserClient, type BrowserActionRequest, type BrowserActionResult, type BrowserClient } from "../src/browser/client.ts";
import { runBrowserSubagent, type BrowserAuditStep } from "../src/browser/agent.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS_ROOT = join(ROOT, "prompt");
const MODEL_REF = { provider: "gw", modelId: "BrowserModel" };
const FAKE_MODEL = { id: "BrowserModel", provider: "gw", api: "openai-completions" };

type StreamCall = {
  systemPrompt?: string;
  messages: Array<Record<string, unknown>>;
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  options?: Record<string, unknown>;
};

function makeFakeModels(
  replies: Array<Record<string, unknown> | ((callIndex: number, ctx: StreamCall, signal?: AbortSignal) => Promise<Record<string, unknown>>)>,
): { models: Models; calls: StreamCall[] } {
  const calls: StreamCall[] = [];
  let idx = 0;
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === MODEL_REF.provider && modelId === MODEL_REF.modelId ? FAKE_MODEL : undefined,
    streamSimple: (_model: unknown, context: StreamCall, options?: Record<string, unknown>) => {
      const callIdx = idx++;
      calls.push({
        systemPrompt: context.systemPrompt,
        messages: [...context.messages],
        tools: [...(context.tools ?? [])],
        options,
      });
      const entry = replies[callIdx];
      return {
        result: async () => {
          if (typeof entry === "function") {
            return await entry(callIdx, context, options?.signal as AbortSignal | undefined);
          }
          if (!entry) {
            throw new Error(`unexpected extra LLM call #${callIdx}`);
          }
          return entry;
        },
      };
    },
  } as never;
  return { models, calls };
}

function assistantToolCalls(
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  usage?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
    stopReason: "toolUse",
    timestamp: 1_700_000_000_000,
    ...(usage ? { usage } : {}),
  };
}

function assistantText(text: string, usage?: Record<string, unknown>): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
    ...(usage ? { usage } : {}),
  };
}

function makeMemorySandboxClient(): {
  client: SandboxClient;
  files: Map<string, string>;
} {
  const files = new Map<string, string>();
  const client: SandboxClient = {
    async exec() {
      throw new Error("not used");
    },
    async read() {
      throw new Error("not used");
    },
    async write(req) {
      files.set(req.path, req.content);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    async edit() {
      throw new Error("not used");
    },
    async grep() {
      throw new Error("not used");
    },
    async writeBinary() {
      throw new Error("not used");
    },
    async readBinary() {
      throw new Error("not used");
    },
  };
  return { client, files };
}

test("loadPrompts 正确加载 agents/browser/system.md 与 tools.json", () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  assert.match(prompts.browserAgent, /不可信/);
  assert.match(prompts.browserAgent, /ref/);
  assert.match(prompts.browserAgent, /沙盒/);

  const schema = prompts.browserToolsSchema as {
    tools?: Array<{
      name: string;
      description: string;
      parameters: { type: string; properties?: Record<string, unknown>; additionalProperties?: boolean };
    }>;
  };
  assert.ok(Array.isArray(schema.tools), "tools.json 必须包含 tools 数组");
  const names = schema.tools.map((t) => t.name);
  for (const expected of [
    "navigate",
    "click",
    "type",
    "press",
    "select",
    "scroll",
    "wait",
    "back",
    "tabs",
    "switch_tab",
    "snapshot",
    "screenshot",
  ]) {
    assert.ok(names.includes(expected), `browser/tools.json 缺少工具 ${expected}`);
  }
  for (const t of schema.tools) {
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 0);
    assert.equal(t.parameters.type, "object");
    assert.equal(t.parameters.additionalProperties, false);
    for (const kw of ["oneOf", "allOf", "anyOf"]) {
      assert.equal(Object.hasOwn(t.parameters, kw), false, `${t.name}.parameters 顶层不得含 ${kw}`);
    }
  }
});

test("createHttpBrowserClient 发送 Bearer 鉴权头、校验协议并脱敏错误文本", async () => {
  const received: Array<{ path: string; auth?: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : {};
      received.push({ path: req.url ?? "", auth: req.headers["authorization"], body });

      if (req.url === "/session/action") {
        if ((body as { action?: string }).action === "fail500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "upstream Bearer super-secret-token-xyz sk-abc123456" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            action: (body as { action: string }).action,
            requestUrl: "https://example.com/",
            finalUrl: "https://example.com/home",
            title: "Example",
            status: 200,
            snapshot: "- heading \"Example\"",
            text: "Hello",
          }),
        );
        return;
      }

      if (req.url === "/session/abort" || req.url === "/session/close") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const client = createHttpBrowserClient({
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token: "super-secret-token-xyz",
  });

  try {
    const actionRes = await client.action({
      persona: "fish",
      runId: "run-client-01",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(actionRes.ok, true);
    assert.equal(actionRes.finalUrl, "https://example.com/home");
    assert.equal(received[0]?.auth, "Bearer super-secret-token-xyz");

    await assert.rejects(
      client.action({
        persona: "fish",
        runId: "run-client-01",
        step: 2,
        action: "fail500",
        params: {},
      }),
      (err: unknown) => {
        assert.ok(err instanceof BrowserClientError);
        assert.equal(err.kind, "http_error");
        assert.ok(!err.message.includes("super-secret-token-xyz"), "错误消息不得泄露 token");
        assert.ok(!err.message.includes("sk-abc123456"), "错误消息不得泄露 sk- 密钥");
        return true;
      },
    );

    const abortRes = await client.abort("run-client-01");
    assert.equal(abortRes.ok, true);
    const closeRes = await client.close("fish");
    assert.equal(closeRes.ok, true);
    assert.equal(received[2]?.path, "/session/abort");
    assert.equal(received[3]?.path, "/session/close");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("runBrowserSubagent 多步循环：观测 ≤ 4KB 进模型、全量保留换行写沙盒、每步触发 onStep 并收集合法 finalUrl", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient, files: sandboxFilesMap } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-multi-001",
    conversationId: "group:1001:persona:fish",
    sandboxClient,
    extraSecrets: ["COOKIE_SECRET_999"],
  });

  const largeSnapshot = Array.from({ length: 180 }, (_, i) =>
    i === 10
      ? `  - button "提交 sk-\u200BSECRET888888" [ref=e12]`
      : `  - link "条目 ${i} 中文长文本说明内容用来测试截断边界" [ref=e${i + 20}]`,
  ).join("\n");
  const largeText = Array.from({ length: 140 }, (_, i) =>
    `第 ${i} 行网页正文内容 COOKIE_SECRET_999 \u202E可疑双向控制符`,
  ).join("\n");

  const actionCalls: BrowserActionRequest[] = [];
  const browserClient: BrowserClient = {
    async action(req): Promise<BrowserActionResult> {
      actionCalls.push(req);
      if (req.action === "navigate") {
        return {
          ok: true,
          action: "navigate",
          requestUrl: "https://example.com/search?token=secret-t1&q=test",
          finalUrl: "https://example.com/results?code=secret-c1&q=test",
          title: "搜索结果\u202E",
          status: 200,
          snapshot: largeSnapshot,
          text: largeText,
        };
      }
      if (req.action === "snapshot") {
        return {
          ok: true,
          action: "snapshot",
          finalUrl: "http://127.0.0.1/should-not-whitelist",
          title: "Snapshot",
          snapshot: "- button \"更多\" [ref=e12]",
          text: "当前页正文",
        };
      }
      if (req.action === "click") {
        return {
          ok: true,
          action: "click",
          finalUrl: "https://example.com/detail/42?q=hello%20world&tab=spec",
          title: "详情页 42",
          status: 200,
          snapshot: "- heading \"详情 42\"",
          text: "价格 99 元",
          screenshotRelPath: "run-multi-001/step-03.png",
        };
      }
      throw new Error(`unexpected action: ${req.action}`);
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  const makeUsage = (input: number, output: number, costTotal: number) => ({
    input,
    output,
    cacheRead: 10,
    cacheWrite: 0,
    reasoning: 5,
    totalTokens: input + output + 10,
    cost: { input: costTotal / 2, output: costTotal / 2, cacheRead: 0, cacheWrite: 0, total: costTotal },
  });

  const { models, calls } = makeFakeModels([
    assistantToolCalls(
      [{ id: "c1", name: "navigate", arguments: { url: "https://example.com/search?token=secret-t1&q=test" } }],
      makeUsage(100, 20, 0.01),
    ),
    assistantToolCalls([{ id: "c2", name: "snapshot", arguments: {} }], makeUsage(150, 15, 0.02)),
    assistantToolCalls([{ id: "c3", name: "click", arguments: { ref: "e12" } }], makeUsage(200, 25, 0.03)),
    assistantText("已在详情页 42 查到价格为 99 元。", makeUsage(250, 30, 0.04)),
  ]);

  const onStepSnapshots: Array<{ step: number; total: number }> = [];
  const result = await runBrowserSubagent({
    runId: "run-multi-001",
    persona: "fish",
    task: "查询测试页面详情价格",
    startUrl: "https://example.com/search?q=test",
    maxSteps: 6,
    models,
    modelRef: MODEL_REF,
    prompts,
    client: browserClient,
    sandboxSink: sink,
    extraSecrets: ["COOKIE_SECRET_999"],
    onStep(step, allSteps) {
      onStepSnapshots.push({ step: step.step, total: allSteps.length });
    },
  });

  assert.equal(result.aborted, false);
  assert.equal(result.error, undefined);
  assert.equal(result.summary, "已在详情页 42 查到价格为 99 元。");
  assert.equal(actionCalls.map((c) => c.action).join(","), "navigate,snapshot,click");
  assert.equal(result.steps.length, 3);
  assert.deepEqual(onStepSnapshots, [
    { step: 1, total: 1 },
    { step: 2, total: 2 },
    { step: 3, total: 3 },
  ]);

  // 模型收到的每步 toolResult 观测必须 ≤ 4KB UTF-8，且脱敏无不可见字符
  for (let i = 1; i < calls.length; i++) {
    const toolMsgs = calls[i]!.messages.filter((m) => m["role"] === "toolResult");
    for (const msg of toolMsgs) {
      const contentArr = msg["content"] as Array<{ text: string }>;
      const obsText = contentArr[0]!.text;
      assert.ok(
        Buffer.byteLength(obsText, "utf8") <= 4096,
        `第 ${i} 轮观测超过 4KB: ${Buffer.byteLength(obsText, "utf8")}`,
      );
      assert.ok(!obsText.includes("SECRET888888"));
      assert.ok(!obsText.includes("COOKIE_SECRET_999"));
      assert.ok(!obsText.includes("\u202E") && !obsText.includes("\u200B"));
    }
  }

  // 沙盒中同步了全量保留换行的抓包与 index.json
  const step1Files = result.steps[0]!.sandboxFiles ?? [];
  assert.ok(step1Files.length >= 2, "超过 15KB 的第 1 步抓包应分片写入沙盒");
  const fullStep1 = step1Files.map((p) => sandboxFilesMap.get(p) ?? "").join("\n");
  assert.ok(fullStep1.includes("条目 179 中文长文本说明内容用来测试截断边界"));
  assert.ok(fullStep1.includes("第 139 行网页正文内容"));
  assert.ok(!fullStep1.includes("COOKIE_SECRET_999"));
  assert.ok(!fullStep1.includes("SECRET888888"));
  assert.equal(result.indexFile, "browser/run-multi-001/index.json");
  assert.ok(sandboxFilesMap.has("browser/run-multi-001/index.json"));

  // 每步 BrowserAuditStep 含脱敏 URL、截断 params 与 ≤ 2KB observationExcerpt
  const s1 = result.steps[0]!;
  assert.equal(s1.requestUrl, "https://example.com/search?token=***&q=test");
  assert.equal(s1.finalUrl, "https://example.com/results?code=***&q=test");
  assert.equal(s1.params?.["url"], "https://example.com/search?token=***&q=test");
  assert.ok(s1.observationExcerpt);
  assert.ok(Buffer.byteLength(s1.observationExcerpt, "utf8") <= 2048);

  // verifiedFinalUrls 仅收 guard 校验通过且不含敏感凭据参数的原始 URL（不收 127.0.0.1，也不收含 code/token 等凭据参数的 URL）
  assert.deepEqual(result.verifiedFinalUrls, [
    "https://example.com/detail/42?q=hello%20world&tab=spec",
  ]);
  assert.deepEqual(result.screenshots, ["run-multi-001/step-03.png"]);
  // 累计汇总各轮 streamSimple 的 LLM usage
  assert.deepEqual(result.usage, {
    input: 700,
    output: 90,
    cacheRead: 40,
    cacheWrite: 0,
    reasoning: 20,
    totalTokens: 830,
    cost: { input: 0.05, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.1 },
  });
});

test("runBrowserSubagent 达到 maxSteps 时以 aborted: true 干净结束并写 index.json", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient, files } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-maxsteps-1",
    conversationId: "group:1002:persona:fish",
    sandboxClient,
  });

  let executed = 0;
  const browserClient: BrowserClient = {
    async action(req) {
      executed += 1;
      return {
        ok: true,
        action: req.action,
        finalUrl: `https://example.com/p/${executed}`,
        title: `Page ${executed}`,
        snapshot: `- text "step ${executed}"`,
        text: `body ${executed}`,
      };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  const { models } = makeFakeModels([
    assistantToolCalls([{ id: "c1", name: "navigate", arguments: { url: "https://example.com/1" } }]),
    assistantToolCalls([{ id: "c2", name: "snapshot", arguments: {} }]),
    assistantToolCalls([{ id: "c3", name: "click", arguments: { ref: "e1" } }]),
  ]);

  const result = await runBrowserSubagent({
    runId: "run-maxsteps-1",
    persona: "fish",
    task: "翻页测试",
    maxSteps: 2,
    models,
    modelRef: MODEL_REF,
    prompts,
    client: browserClient,
    sandboxSink: sink,
  });

  assert.equal(result.aborted, true);
  assert.equal(executed, 2);
  assert.equal(result.steps.length, 2);
  assert.match(result.error ?? "", /最大步数|maxSteps/i);
  assert.equal(result.indexFile, "browser/run-maxsteps-1/index.json");
  const indexObj = JSON.parse(files.get("browser/run-maxsteps-1/index.json")!) as { aborted: boolean; steps: unknown[] };
  assert.equal(indexObj.aborted, true);
  assert.equal(indexObj.steps.length, 2);
});

test("runBrowserSubagent 在第 3 步 abort 或抛错时调用 client.abort(runId) 并保留前 2 步", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);

  // 场景 A：第 3 步 client.action 抛出包含密钥的异常
  {
    const { client: sandboxClient, files } = makeMemorySandboxClient();
    const sink = createBrowserSandboxSink({
      runId: "run-abort-throw",
      conversationId: "group:1003:persona:fish",
      sandboxClient,
      extraSecrets: ["MY_LIVE_TOKEN"],
    });
    const abortedIds: string[] = [];
    const onStepRecords: BrowserAuditStep[] = [];

    const browserClient: BrowserClient = {
      async action(req) {
        if (req.step <= 2) {
          return {
            ok: true,
            action: req.action,
            finalUrl: `https://example.com/step/${req.step}`,
            title: `Step ${req.step}`,
            snapshot: `- text "ok ${req.step}"`,
            text: `text ${req.step}`,
          };
        }
        throw new Error("network crash Bearer MY_LIVE_TOKEN sk-leak999999");
      },
      async abort(runId) {
        abortedIds.push(runId);
        return { ok: true };
      },
      async close() {
        return { ok: true };
      },
    };

    const { models } = makeFakeModels([
      assistantToolCalls([{ id: "c1", name: "navigate", arguments: { url: "https://example.com/1" } }]),
      assistantToolCalls([{ id: "c2", name: "snapshot", arguments: {} }]),
      assistantToolCalls([{ id: "c3", name: "click", arguments: { ref: "e1" } }]),
    ]);

    const result = await runBrowserSubagent({
      runId: "run-abort-throw",
      persona: "fish",
      task: "中断保留测试",
      maxSteps: 10,
      models,
      modelRef: MODEL_REF,
      prompts,
      client: browserClient,
      sandboxSink: sink,
      extraSecrets: ["MY_LIVE_TOKEN"],
      onStep(step) {
        onStepRecords.push(step);
      },
    });

    assert.equal(result.aborted, true);
    assert.deepEqual(abortedIds, ["run-abort-throw"]);
    assert.equal(result.steps.length, 2);
    assert.equal(onStepRecords.length, 2);
    assert.equal(result.sandboxFiles.length, 2);
    assert.equal(result.indexFile, "browser/run-abort-throw/index.json");
    assert.ok(files.has("browser/run-abort-throw/index.json"));
    assert.ok(result.error && !result.error.includes("MY_LIVE_TOKEN") && !result.error.includes("sk-leak999999"));
  }

  // 场景 B：外部 AbortController 在第 3 步触发取消
  {
    const { client: sandboxClient, files } = makeMemorySandboxClient();
    const sink = createBrowserSandboxSink({
      runId: "run-abort-sig",
      conversationId: "group:1004:persona:fish",
      sandboxClient,
    });
    const abortedIds: string[] = [];
    const ac = new AbortController();

    const browserClient: BrowserClient = {
      async action(req, signal) {
        if (req.step <= 2) {
          return {
            ok: true,
            action: req.action,
            finalUrl: `https://example.com/s/${req.step}`,
            title: `S${req.step}`,
            snapshot: `- text "s${req.step}"`,
            text: `t${req.step}`,
          };
        }
        ac.abort();
        assert.equal(signal?.aborted, true);
        throw new DOMException("Aborted", "AbortError");
      },
      async abort(runId) {
        abortedIds.push(runId);
        return { ok: true };
      },
      async close() {
        return { ok: true };
      },
    };

    const { models } = makeFakeModels([
      assistantToolCalls([{ id: "c1", name: "navigate", arguments: { url: "https://example.com/1" } }]),
      assistantToolCalls([{ id: "c2", name: "snapshot", arguments: {} }]),
      assistantToolCalls([{ id: "c3", name: "click", arguments: { ref: "e1" } }]),
    ]);

    const result = await runBrowserSubagent({
      runId: "run-abort-sig",
      persona: "fish",
      task: "信号取消测试",
      maxSteps: 10,
      models,
      modelRef: MODEL_REF,
      prompts,
      client: browserClient,
      sandboxSink: sink,
      signal: ac.signal,
    });

    assert.equal(result.aborted, true);
    assert.deepEqual(abortedIds, ["run-abort-sig"]);
    assert.equal(result.steps.length, 2);
    assert.equal(result.sandboxFiles.length, 2);
    assert.ok(files.has("browser/run-abort-sig/index.json"));
  }
});
