/**
 * 浏览器子代理提示词、RPC 客户端与执行循环单元测试：
 *  - loadPrompts 加载 agents/browser/system.md 与 agents/browser/tools.json（恰好 9 个动作，type 无 required）
 *  - createHttpBrowserClient 的 Bearer 鉴权、单轨 content/contentKind 解析、close(runId) 载荷与错误脱敏
 *  - runBrowserSubagent 多步工具循环（navigate -> read -> click -> summary）：
 *    - 模型单步观测 ≤ 24KB UTF-8，streamSimple 只传 signal（不硬编码 maxTokens / reasoning），沙盒抓包整份保留换行写入（read 落 .md、普通步落 .txt）
 *    - 历史 toolResult 送模前滑动窗口投影：仅最近 2 条保留截图、最近 3 条保留完整正文；最终汇总被截断时保留成果
 *    - 每步触发 onStep，BrowserAuditStep 含截断 params、脱敏 URL、≤ 2KB observationExcerpt
 *    - 仅收集经 SSRF 守卫校验通过的 verifiedFinalUrls；不再有 screenshots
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
  // 恰好 10 个动作（含 read / tabs / switch_tab / screenshot）
  assert.deepEqual([...names].sort(), [
    "click",
    "navigate",
    "read",
    "screenshot",
    "scroll",
    "snapshot",
    "switch_tab",
    "tabs",
    "type",
    "wait",
  ]);
  for (const t of schema.tools) {
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 0);
    assert.equal(t.parameters.type, "object");
    assert.equal(t.parameters.additionalProperties, false);
    for (const kw of ["oneOf", "allOf", "anyOf"]) {
      assert.equal(Object.hasOwn(t.parameters, kw), false, `${t.name}.parameters 顶层不得含 ${kw}`);
    }
  }
  // type 无 required：兼容「仅传 key 的页面级纯按键」与「ref/selector + text 填入」
  const typeTool = schema.tools.find((t) => t.name === "type")!;
  assert.equal(Object.hasOwn(typeTool.parameters, "required"), false, "type 不得声明 required");
  assert.deepEqual(
    Object.keys(typeTool.parameters.properties ?? {}).sort(),
    ["key", "ref", "selector", "submit", "text"],
  );
  // read / snapshot / tabs 无参数；switch_tab 需 index
  for (const name of ["read", "snapshot", "tabs"]) {
    assert.deepEqual(schema.tools.find((t) => t.name === name)!.parameters.properties, {});
  }
  assert.deepEqual(schema.tools.find((t) => t.name === "switch_tab")!.parameters.required, ["index"]);
});

test("createHttpBrowserClient 发送 Bearer 鉴权头、解析单轨 content/contentKind、close(runId) 发 { runId } 并脱敏错误文本", async () => {
  const received: Array<{ path: string; auth?: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : {};
      received.push({ path: req.url ?? "", auth: req.headers["authorization"], body });

      if (req.url === "/session/action") {
        const action = (body as { action?: string }).action;
        if (action === "fail500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "upstream Bearer super-secret-token-xyz sk-abc123456" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        // 与 browser-server agent-browser runner 的 ActionResult 同形：单轨 content + contentKind
        res.end(
          JSON.stringify({
            ok: true,
            action,
            step: 1,
            ...(action === "navigate" ? { requestUrl: "https://example.com/" } : {}),
            finalUrl: "https://example.com/home",
            title: "Example",
            status: 200,
            contentKind: action === "read" ? "markdown" : "snapshot",
            content: action === "read" ? "# Home\n\n正文" : "- heading \"Example\" [ref=e1]",
            truncated: false,
            // 旧协议字段必须被忽略，不得透出
            snapshot: "- legacy snapshot",
            text: "legacy text",
            screenshotRelPath: "legacy/step-01.png",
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
      runId: "run-client-01",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.ok(actionRes.ok, "应为 ok 结果");
    assert.equal(actionRes.finalUrl, "https://example.com/home");
    assert.equal(actionRes.requestUrl, "https://example.com/");
    assert.equal(actionRes.contentKind, "snapshot");
    assert.equal(actionRes.content, "- heading \"Example\" [ref=e1]");
    assert.equal("snapshot" in actionRes, false, "旧 snapshot 字段不得透出");
    assert.equal("text" in actionRes, false, "旧 text 字段不得透出");
    assert.equal("screenshotRelPath" in actionRes, false, "旧 screenshotRelPath 字段不得透出");
    assert.equal(received[0]?.auth, "Bearer super-secret-token-xyz");
    // 载荷不再向 sidecar 传 persona
    assert.deepEqual(received[0]?.body, { runId: "run-client-01", step: 1, action: "navigate", params: { url: "https://example.com/" } });

    const readRes = await client.action({ runId: "run-client-01", step: 2, action: "read", params: {} });
    assert.ok(readRes.ok);
    assert.equal(readRes.contentKind, "markdown");
    assert.equal(readRes.content, "# Home\n\n正文");

    await assert.rejects(
      client.action({
        runId: "run-client-01",
        step: 3,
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
    const closeRes = await client.close("run-client-01");
    assert.equal(closeRes.ok, true);
    assert.equal(received[3]?.path, "/session/abort");
    assert.equal(received[4]?.path, "/session/close");
    assert.deepEqual(received[3]?.body, { runId: "run-client-01" });
    assert.deepEqual(received[4]?.body, { runId: "run-client-01" });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("runBrowserSubagent 多步循环：观测 ≤ 24KB 进模型、read 落 .md / 普通步落 .txt 全量保留换行写沙盒、每步触发 onStep 并收集合法 finalUrl", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient, files: sandboxFilesMap } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-multi-001",
    conversationId: "qq:group:1001",
    sandboxClient,
    extraSecrets: ["COOKIE_SECRET_999"],
  });

  const largeSnapshot = Array.from({ length: 180 }, (_, i) =>
    i === 10
      ? `  - button "提交 sk-\u200BSECRET888888" [ref=e12]`
      : `  - link "条目 ${i} 中文长文本说明内容用来测试截断边界" [ref=e${i + 20}]`,
  ).join("\n");
  const largeMarkdown = Array.from({ length: 320 }, (_, i) =>
    `第 ${i} 行网页正文内容 COOKIE_SECRET_999 \u202E可疑双向控制符，这是一段用来撑过 15KB 分片阈值的页面正文。`,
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
          contentKind: "snapshot",
          content: largeSnapshot,
        };
      }
      if (req.action === "read") {
        return {
          ok: true,
          action: "read",
          finalUrl: "http://127.0.0.1/should-not-whitelist",
          title: "Read",
          contentKind: "markdown",
          content: largeMarkdown,
        };
      }
      if (req.action === "click") {
        return {
          ok: true,
          action: "click",
          finalUrl: "https://example.com/detail/42?q=hello%20world&tab=spec",
          title: "详情页 42",
          status: 200,
          contentKind: "snapshot",
          content: "- heading \"详情 42\"",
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
    assistantToolCalls([{ id: "c2", name: "read", arguments: {} }], makeUsage(150, 15, 0.02)),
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
  assert.equal(actionCalls.map((c) => c.action).join(","), "navigate,read,click");
  assert.equal(
    actionCalls.some((c) => "persona" in c),
    false,
    "向 sidecar 的动作请求不得再携带 persona",
  );
  assert.equal("screenshots" in result, false, "结果不再收集 screenshots");
  assert.equal(result.steps.length, 3);
  assert.deepEqual(onStepSnapshots, [
    { step: 1, total: 1 },
    { step: 2, total: 2 },
    { step: 3, total: 3 },
  ]);

  // streamSimple 只传 signal：不硬编码 maxTokens / reasoning，交给 models.json 的模型配额
  for (const call of calls) {
    assert.deepEqual(Object.keys(call.options ?? {}).sort(), ["signal"], `streamSimple 选项只应有 signal：${JSON.stringify(Object.keys(call.options ?? {}))}`);
  }

  // 模型收到的每步 toolResult 观测必须 ≤ 24KB UTF-8，且脱敏无不可见字符
  for (let i = 1; i < calls.length; i++) {
    const toolMsgs = calls[i]!.messages.filter((m) => m["role"] === "toolResult");
    for (const msg of toolMsgs) {
      const contentArr = msg["content"] as Array<{ text: string }>;
      const obsText = contentArr[0]!.text;
      assert.ok(
        Buffer.byteLength(obsText, "utf8") <= 24_576,
        `第 ${i} 轮观测超过 24KB: ${Buffer.byteLength(obsText, "utf8")}`,
      );
      assert.ok(!obsText.includes("SECRET888888"));
      assert.ok(!obsText.includes("COOKIE_SECRET_999"));
      assert.ok(!obsText.includes("\u202E") && !obsText.includes("\u200B"));
    }
  }

  // 沙盒中同步了全量保留换行的抓包与 index.json：默认不再按 15KB 切分，navigate（snapshot）整份落 .txt、read（markdown）整份落 .md
  const step1Files = result.steps[0]!.sandboxFiles ?? [];
  assert.deepEqual(step1Files, ["browser/run-multi-001/step-01.txt"], "第 1 步抓包整份落单文件");
  const fullStep1 = step1Files.map((p) => sandboxFilesMap.get(p) ?? "").join("\n");
  assert.ok(fullStep1.includes("条目 179 中文长文本说明内容用来测试截断边界"));
  assert.ok(!fullStep1.includes("COOKIE_SECRET_999"));
  assert.ok(!fullStep1.includes("SECRET888888"));

  const step2Files = result.steps[1]!.sandboxFiles ?? [];
  assert.deepEqual(step2Files, ["browser/run-multi-001/step-02.md"], "超过 15KB 的第 2 步 markdown 也整份落单文件");
  assert.ok(step2Files.every((p) => p.endsWith(".md")), "read 步必须全部落 .md");
  const fullStep2 = step2Files.map((p) => sandboxFilesMap.get(p) ?? "").join("\n");
  assert.ok(fullStep2.includes("第 319 行网页正文内容"));
  assert.ok(!fullStep2.includes("COOKIE_SECRET_999"), "markdown 抓包同样要脱敏 extraSecrets");
  assert.match(fullStep2, /\[Page Markdown\]/);

  const step3Files = result.steps[2]!.sandboxFiles ?? [];
  assert.deepEqual(step3Files, ["browser/run-multi-001/step-03.txt"], "普通步落单文件 .txt");
  // 送模观测被截断在 24KB 且带提示，但沙盒里是完整正文
  const step2Obs = (calls[3]!.messages.find((m) => m["role"] === "toolResult" && m["toolName"] === "read") as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(step2Obs, /观测已截断[^\n]*完整内容已同步沙盒\)$/, "超过 24KB 的 read 观测截断并提示");
  assert.ok(!sandboxFilesMap.get("browser/run-multi-001/step-02.md")!.includes("观测已截断"));
  assert.match(sandboxFilesMap.get("browser/run-multi-001/step-03.txt")!, /\[ARIA Snapshot\]/);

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

test("runBrowserSubagent 历史投影：仅最近 2 条 toolResult 保留截图 ImageContent、仅最近 3 条保留完整正文，更早的折叠且不改写原消息", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const sandboxDir = mkdtempSync(join(tmpdir(), "yg-ba-fold-"));
  try {
    const prompts = loadPrompts(PROMPTS_ROOT);
    const sink = createBrowserSandboxSink({ runId: "run-fold-1", conversationId: "conv-fold", sandboxDir });
    const browserClient: BrowserClient = {
      async action(req): Promise<BrowserActionResult> {
        if (req.action === "screenshot") {
          return {
            ok: true,
            action: "screenshot",
            finalUrl: "https://example.com/view",
            title: "View",
            contentKind: "screenshot",
            imageBase64: TINY_PNG.toString("base64"),
            imageBytes: TINY_PNG.byteLength,
            mimeType: "image/png",
          };
        }
        return {
          ok: true,
          action: req.action,
          finalUrl: "https://example.com/view",
          title: "View",
          contentKind: "markdown",
          content: `第 ${req.step} 步正文 ${"内容".repeat(200)}`,
        };
      },
      async abort() {
        return { ok: true };
      },
      async close() {
        return { ok: true };
      },
    };
    // 多模态主模型：截图以 ImageContent 直送
    const visionModel = { id: "BrowserModel", provider: "gw", api: "openai-completions", input: ["text", "image"] };
    const calls: StreamCall[] = [];
    let idx = 0;
    const models = {
      getModel: () => visionModel,
      streamSimple: (_model: unknown, context: StreamCall) => {
        const i = idx++;
        calls.push({ messages: structuredClone(context.messages), tools: [...(context.tools ?? [])] });
        return {
          result: async () => {
            if (i < 5) return assistantToolCalls([{ id: `t${i}`, name: [0, 2].includes(i) ? "navigate" : "screenshot", arguments: [0, 2].includes(i) ? { url: "https://example.com/view" } : {} }]);
            return assistantText("完成。");
          },
        };
      },
    } as never;

    const res = await runBrowserSubagent({
      runId: "run-fold-1",
      persona: "默认",
      task: "交替读页与截图",
      maxSteps: 8,
      models,
      modelRef: MODEL_REF,
      prompts,
      client: browserClient,
      sandboxSink: sink,
    });
    assert.equal(res.aborted, false, res.error);
    assert.equal(res.steps.length, 5);

    const toolMsgsOf = (i: number) => calls[i]!.messages.filter((m) => m["role"] === "toolResult") as Array<{ content: Array<{ type: string; text?: string }> }>;
    const blocks = (i: number, k: number) => toolMsgsOf(i)[k]!.content;

    // 第 4 次调用（已有 3 条 toolResult）：仅 1 张截图、正文都在最近 3 条内 → 全部原样
    assert.ok(blocks(3, 1).some((b) => b.type === "image"), "3 条历史时唯一的截图保留原图");
    assert.ok(blocks(3, 0)[0]!.text!.includes("内容".repeat(200)), "3 条历史时第 1 条正文仍完整");

    // 第 6 次调用（已有 5 条 toolResult，截图在第 2 / 4 / 5 条）：仅第 4 / 5 条保留原图，第 2 条替换为占位文本
    assert.equal(blocks(5, 2).some((b) => b.type === "image"), false, "更早的截图不得再送原图");
    assert.ok(blocks(5, 1).some((b) => b.type === "text" && b.text?.startsWith("(历史截图已省略")), "旧截图替换为占位文本");
    assert.ok(blocks(5, 3).some((b) => b.type === "image") && blocks(5, 4).some((b) => b.type === "image"), "最近 2 条截图保留原图");
    // 仅最近 3 条保留完整正文：第 1 条（navigate 的 markdown）折叠为元信息头 + 节名 + 折叠标记
    const foldedFirst = blocks(5, 0)[0]!.text!;
    assert.match(foldedFirst, /^action: navigate \(ok\)\nfinalUrl: https:\/\/example\.com\/view\ntitle: View\nsandboxFiles: browser\/run-fold-1\/step-01\.md\n\[Page Markdown\]/);
    assert.ok(foldedFirst.endsWith("\n...(历史观测已折叠，完整内容已同步沙盒)"), "折叠后以节名 + 折叠标记收尾");
    assert.ok(!foldedFirst.includes("内容".repeat(200)), "折叠后的旧观测不得再带正文");
    assert.ok(blocks(5, 2)[0]!.text!.includes("内容".repeat(200)), "最近 3 条正文保持完整");
    assert.ok(blocks(5, 1).some((b) => b.type === "text" && b.text?.startsWith("action: screenshot")), "无正文节的截图观测只剥图、不折叠文本");
    // 非破坏性：更早调用里同一位置的观测仍是完整原文（原 messages 未被改写）
    assert.ok(blocks(3, 0)[0]!.text!.includes("内容".repeat(200)), "原消息未被改写");
    assert.ok(blocks(2, 0)[0]!.text!.includes("内容".repeat(200)) && blocks(2, 1).some((b) => b.type === "image"));
  } finally {
    await rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test("runBrowserSubagent 最终汇总被截断（stopReason=length 且无文本）：已有步骤时保留成果并回含 sandboxFiles 的保底摘要，零步骤时才 aborted", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({ runId: "run-trunc-1", conversationId: "qq:group:1001", sandboxClient });
  const browserClient: BrowserClient = {
    async action(): Promise<BrowserActionResult> {
      return { ok: true, action: "navigate", finalUrl: "https://example.com/a", title: "A", status: 200, contentKind: "snapshot", content: "- heading \"A\"" };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };
  const truncatedReply = { role: "assistant", content: [], stopReason: "length", timestamp: 1_700_000_000_000 };
  const { models } = makeFakeModels([
    assistantToolCalls([{ id: "c1", name: "navigate", arguments: { url: "https://example.com/a" } }]),
    truncatedReply,
  ]);
  const res = await runBrowserSubagent({
    runId: "run-trunc-1",
    persona: "fish",
    task: "读页面",
    maxSteps: 4,
    models,
    modelRef: MODEL_REF,
    prompts,
    client: browserClient,
    sandboxSink: sink,
  });
  assert.equal(res.aborted, false, "已有成果时不得因汇总截断整轮作废");
  assert.equal(res.error, undefined);
  assert.deepEqual(res.warnings, ["browser_summary_truncated"]);
  assert.equal(res.steps.length, 1);
  assert.match(res.summary, /最终汇总被模型输出截断，但已完成 1 步操作/);
  assert.match(res.summary, /browser\/run-trunc-1\/step-01\.txt/, "保底摘要附沙盒文件清单供上层直接 read / grep");

  // 零步骤时保留原有 aborted 语义
  const { models: emptyModels } = makeFakeModels([truncatedReply]);
  const emptySink = createBrowserSandboxSink({ runId: "run-trunc-0", conversationId: "qq:group:1001", sandboxClient });
  const empty = await runBrowserSubagent({
    runId: "run-trunc-0",
    persona: "fish",
    task: "读页面",
    maxSteps: 4,
    models: emptyModels,
    modelRef: MODEL_REF,
    prompts,
    client: browserClient,
    sandboxSink: emptySink,
  });
  assert.equal(empty.aborted, true);
  assert.equal(empty.error, "browser subagent response truncated");
  assert.deepEqual(empty.warnings, []);
});

test("runBrowserSubagent 达到 maxSteps 时以 aborted: true 干净结束并写 index.json", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient, files } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-maxsteps-1",
    conversationId: "qq:group:1002",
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
        contentKind: "snapshot",
        content: `- text "step ${executed}"`,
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
      conversationId: "qq:group:1003",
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
            contentKind: "snapshot",
            content: `- text "ok ${req.step}"`,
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
      conversationId: "qq:group:1004",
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
            contentKind: "snapshot",
            content: `- text "s${req.step}"`,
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

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("runBrowserSubagent screenshot：落盘回显 png 路径、blockedUrl 不落盘、imageBase64 不进审计，多模态附 ImageContent 且切纯文本兜底前剥图", async (t) => {
  const { mkdtempSync, rmSync, existsSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const sandboxDir = mkdtempSync(join(tmpdir(), "yg-ba-shot-"));
  t.after(() => rmSync(sandboxDir, { recursive: true, force: true }));

  const prompts = loadPrompts(PROMPTS_ROOT);
  const sink = createBrowserSandboxSink({
    runId: "run-shot-agent",
    conversationId: "conv-shot",
    sandboxDir,
  });

  const browserClient: BrowserClient = {
    async action(req): Promise<BrowserActionResult> {
      if (req.action === "screenshot") {
        return {
          ok: true,
          action: "screenshot",
          finalUrl: req.step === 2 ? "https://blocked.example/secret" : "https://example.com/view",
          title: "View",
          contentKind: "screenshot",
          imageBase64: TINY_PNG.toString("base64"),
          imageBytes: TINY_PNG.byteLength,
          mimeType: "image/png",
        };
      }
      return {
        ok: true,
        action: req.action,
        finalUrl: "https://example.com/view",
        title: "View",
        contentKind: "snapshot",
        content: "- heading \"View\"",
      };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  // 1. 主模型为多模态（input: ["text","image"]），第 2 次调用失败切纯文本兜底模型（input: ["text"]）
  const TEXT_REF = { provider: "gw", modelId: "TextOnly" };
  const calls: Array<{ modelId: string; messages: Array<Record<string, unknown>> }> = [];
  let idx = 0;
  const models = {
    getModel: (provider: string, modelId: string) => {
      if (provider === MODEL_REF.provider && modelId === MODEL_REF.modelId) {
        return { id: modelId, provider, api: "openai-completions", input: ["text", "image"] };
      }
      if (provider === TEXT_REF.provider && modelId === TEXT_REF.modelId) {
        return { id: modelId, provider, api: "openai-completions", input: ["text"] };
      }
      return undefined;
    },
    streamSimple: (model: { id: string }, context: { messages: Array<Record<string, unknown>> }) => {
      const i = idx++;
      calls.push({ modelId: model.id, messages: structuredClone(context.messages) });
      return {
        result: async () => {
          if (i === 0) return assistantToolCalls([{ id: "s1", name: "screenshot", arguments: {} }]);
          if (i === 1) {
            return {
              role: "assistant",
              content: [],
              stopReason: "error",
              errorMessage: "primary down",
              timestamp: 1_700_000_000_000,
            };
          }
          return assistantText("已完成截图并查看。");
        },
      };
    },
  } as never;

  const res = await runBrowserSubagent({
    runId: "run-shot-agent",
    persona: "默认",
    task: "截图查看页面",
    maxSteps: 4,
    models,
    modelRef: MODEL_REF,
    fallbackModelRefs: [TEXT_REF],
    prompts,
    client: browserClient,
    sandboxSink: sink,
    blockedUrl: (url) => url.includes("blocked.example"),
  });

  assert.equal(res.aborted, false);
  assert.deepEqual(res.steps[0]?.sandboxFiles, ["browser/run-shot-agent/step-01.png"]);
  assert.ok(existsSync(join(sandboxDir, "browser/run-shot-agent/step-01.png")));
  // imageBase64 绝不进入审计步骤或 index.json
  assert.equal(JSON.stringify(res.steps).includes(TINY_PNG.toString("base64")), false);
  const indexContent = readFileSync(join(sandboxDir, "browser/run-shot-agent/index.json"), "utf8");
  assert.equal(indexContent.includes(TINY_PNG.toString("base64")), false);

  // 第 2 次调用（多模态模型）toolResult 含 ImageContent
  const primaryToolMsgs = calls[1]!.messages.filter((m) => m["role"] === "toolResult");
  const primaryBlocks = primaryToolMsgs[0]?.["content"] as Array<{ type: string; text?: string }>;
  assert.ok(primaryBlocks.some((b) => b.type === "text" && b.text?.includes("browser/run-shot-agent/step-01.png")));
  assert.ok(primaryBlocks.some((b) => b.type === "image"), "多模态模型应收到截图 ImageContent");

  // 第 3 次调用（纯文本兜底模型）前已剥离历史 ImageContent 并附带文本提示
  const fallbackToolMsgs = calls[2]!.messages.filter((m) => m["role"] === "toolResult");
  const fallbackBlocks = fallbackToolMsgs[0]?.["content"] as Array<{ type: string; text?: string }>;
  assert.equal(fallbackBlocks.some((b) => b.type === "image"), false, "切纯文本兜底模型前必须剥离历史 ImageContent");
  assert.ok(
    fallbackBlocks.some((b) => b.type === "text" && b.text?.includes("请使用 read 或 snapshot 获取页面文本")),
    "剥图后必须附加纯文本提示",
  );

  // blockedUrl 命中时绝不落盘
  const blockedDir = mkdtempSync(join(tmpdir(), "yg-ba-shot-blk-"));
  t.after(() => rmSync(blockedDir, { recursive: true, force: true }));
  const blkSink = createBrowserSandboxSink({ runId: "run-shot-blk", conversationId: "conv-blk", sandboxDir: blockedDir });
  const blkClient: BrowserClient = {
    ...browserClient,
    async action() {
      return {
        ok: true,
        action: "screenshot",
        finalUrl: "https://blocked.example/secret",
        title: "Blocked",
        contentKind: "screenshot",
        imageBase64: TINY_PNG.toString("base64"),
        imageBytes: TINY_PNG.byteLength,
        mimeType: "image/png",
      };
    },
  };
  const blkModels = makeFakeModels([assistantToolCalls([{ id: "b1", name: "screenshot", arguments: {} }])]);
  const blkRes = await runBrowserSubagent({
    runId: "run-shot-blk",
    persona: "默认",
    task: "截图",
    maxSteps: 3,
    models: blkModels.models,
    modelRef: MODEL_REF,
    prompts,
    client: blkClient,
    sandboxSink: blkSink,
    blockedUrl: (url) => url.includes("blocked.example"),
  });
  assert.equal(blkRes.aborted, true);
  assert.equal(existsSync(join(blockedDir, "browser/run-shot-blk/step-01.png")), false, "blockedUrl 命中不得落盘");
  assert.deepEqual(blkRes.sandboxFiles, []);
});

test("Task3: runBrowserSubagent 默认无总时长墙，并在每轮 LLM 返回与每步完成触发 onActivity 心跳", async () => {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const { client: sandboxClient } = makeMemorySandboxClient();
  const sink = createBrowserSandboxSink({
    runId: "run-hb-1",
    conversationId: "qq:group:hb",
    sandboxClient,
  });
  const browserClient: BrowserClient = {
    async action(req) {
      return {
        ok: true,
        action: req.action,
        finalUrl: "https://example.com/hb",
        title: "HB",
        contentKind: "snapshot",
        content: "ok",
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
    assistantToolCalls([{ id: "c1", name: "navigate", arguments: { url: "https://example.com/hb" } }]),
    assistantText("完成"),
  ]);
  let activities = 0;
  const res = await runBrowserSubagent({
    runId: "run-hb-1",
    persona: "fish",
    task: "心跳验证",
    maxSteps: 4,
    models,
    modelRef: MODEL_REF,
    prompts,
    client: browserClient,
    sandboxSink: sink,
    onActivity: () => {
      activities += 1;
    },
  });
  assert.equal(res.aborted, false);
  assert.equal(res.summary, "完成");
  // 2 次 LLM .result() + 1 次步骤完成 = 至少 3 次心跳
  assert.ok(activities >= 3, `应触发至少 3 次 onActivity，实际=${activities}`);
});
