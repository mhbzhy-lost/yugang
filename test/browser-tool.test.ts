/**
 * 主鱼 browser 工具包单元测试：
 *  1. 恒注册（即使无 browserServerUrl）；browserEnabled() === false 报 browser_disabled；缺 URL/client 报 browser_unavailable
 *  2. 全局单飞锁（并发报 browser_busy，finally 释放）与 LiveDoc 每轮限额（browserMaxPerRound 超限报 browser_limit_reached）
 *  3. 成功调用返回含 runId / 摘要 / index.json / 单轨抓包路径的精简输出（无截屏提示），每步渐进调用 api.details()，
 *     且 tool-surface 跳过通用 withSeenLinkHarvest，仅登记 verifiedFinalUrls 到 seen-links（防摘要洗白攻击者 URL）
 *  4. 轮中超时/中止（如第 3 步被 withToolTimeout 砍断）时，pi.tool-result 仍保留第 1–2 步的渐进 details（aborted: true），且调用 client.abort(runId)
 *  5. createBrowserTool 在 finally 中必调 client.close(runId) 轮末清场（成功 / abort / 抛错三条路径都调，且在释放单飞锁之前）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage, UsageDoc } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { clearAllSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { isBrowserBusy } from "../src/tools/browser-shared.ts";
import type { BrowserActionRequest, BrowserActionResult, BrowserClient } from "../src/browser/client.ts";
import { createBrowserTool, type BrowserToolAuditDetails } from "../src/tools/browser/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS_ROOT = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");

function loadBrowserManifestAndPrompts() {
  const prompts = loadPrompts(PROMPTS_ROOT);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("browser");
  assert.ok(manifest, "src/tools/browser/TOOL.md 必须存在");
  return { prompts, manifest };
}

function makeFakeBrowserModels(
  replies: Array<
    | Record<string, unknown>
    | ((callIndex: number, ctxObj: unknown, signal?: AbortSignal) => Promise<Record<string, unknown>>)
  >,
): { models: Models; modelRef: { provider: string; modelId: string } } {
  const modelRef = { provider: "mock-browser", modelId: "browser-m1" };
  const fakeModel = { id: modelRef.modelId, provider: modelRef.provider, api: "openai-completions" };
  let idx = 0;
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === modelRef.provider && modelId === modelRef.modelId ? fakeModel : undefined,
    streamSimple: (_model: unknown, context: unknown, options?: { signal?: AbortSignal }) => {
      const callIdx = idx++;
      const entry = replies[callIdx];
      return {
        result: async () => {
          if (typeof entry === "function") {
            return await entry(callIdx, context, options?.signal);
          }
          if (!entry) throw new Error(`unexpected browser LLM call #${callIdx}`);
          return entry;
        },
      };
    },
  } as never;
  return { models, modelRef };
}

function assistantToolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
    stopReason: "toolUse",
    timestamp: 1_700_000_000_000,
  };
}

function assistantText(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
  };
}

function makeMemorySandboxClient(): { client: SandboxClient; files: Map<string, string> } {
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

test("createBrowserTool 恒返回注册；browserEnabled=false 报 browser_disabled；缺 URL/client 报 browser_unavailable", async () => {
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { models, modelRef } = makeFakeBrowserModels([]);

  const disabledTool = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-")),
    models,
    browserModel: modelRef,
    browserEnabled: () => false,
    browserServerUrl: "http://browser:9333",
    react: () => {},
  });
  assert.equal(disabledTool.name, "browser");
  assert.deepEqual(disabledTool.callers, ["model"]);

  const api = {
    conversationId: "conv-b1",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    details: async () => {},
  } as never;

  await assert.rejects(
    () => disabledTool.execute({ task: "查一下网页" } as never, api, ctx),
    new RegExp(prompts.messages["browser_disabled"]!),
  );

  const unavailableTool = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-")),
    models,
    browserModel: modelRef,
    browserEnabled: () => true,
    react: () => {},
  });
  assert.equal(unavailableTool.name, "browser");

  await assert.rejects(
    () => unavailableTool.execute({ task: "查一下网页" } as never, api, ctx),
    new RegExp(prompts.messages["browser_unavailable"]!),
  );
});

test("全局单飞锁并发拒为 browser_busy 并在 finally 释放；每轮限额 browserMaxPerRound 拦截超限", async () => {
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient } = makeMemorySandboxClient();

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let callNum = 0;
  const closedRunIds: string[] = [];
  const lockHeldDuringClose: boolean[] = [];

  const { models, modelRef } = makeFakeBrowserModels([
    assistantToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/1" } }]),
    assistantText("完成 1"),
    assistantToolCalls([{ id: "b2", name: "navigate", arguments: { url: "https://example.com/2" } }]),
    assistantText("完成 2"),
    assistantToolCalls([{ id: "b3", name: "navigate", arguments: { url: "https://example.com/3" } }]),
    assistantText("完成 3"),
  ]);

  const browserClient: BrowserClient = {
    async action(req: BrowserActionRequest): Promise<BrowserActionResult> {
      callNum += 1;
      if (callNum === 1) {
        await firstGate;
      }
      return {
        ok: true,
        action: req.action,
        finalUrl: `https://example.com/${callNum}`,
        title: `T${callNum}`,
        contentKind: "snapshot",
        content: `- text "ok ${callNum}"`,
      };
    },
    async abort() {
      return { ok: true };
    },
    async close(runId) {
      closedRunIds.push(runId);
      lockHeldDuringClose.push(isBrowserBusy());
      return { ok: true };
    },
  };

  let currentRound = "round-1";
  const deps = {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-lock-")),
    models,
    browserModel: modelRef,
    browserEnabled: () => true,
    browserMaxPerRound: () => 2,
    browserMaxSteps: () => 6,
    browserClient,
    sandboxClient,
    sessionScopeOf: (id: string) => ({ chatKey: `qq:group:${id}`, persona: "爱莉希雅" }),
    triggerOf: () => ({ mentionsBot: true, userId: 10001 }),
    react: () => {},
  };
  const tool = createBrowserTool(manifest, deps);

  const apiConv1 = {
    conversationId: "conv-1",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [currentRound] } } : undefined),
    details: async () => {},
  } as never;
  const apiConv2 = {
    conversationId: "conv-2",
    callId: "c2",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [currentRound] } } : undefined),
    details: async () => {},
  } as never;

  const p1 = tool.execute({ task: "任务一" } as never, apiConv1, ctx);
  // 等待 p1 进入 client.action 持锁
  await new Promise((r) => setTimeout(r, 20));

  // 并发来自不同会话也被全局单飞锁拒绝，且不消耗 conv-2 额度
  await assert.rejects(
    () => tool.execute({ task: "任务二并发" } as never, apiConv2, ctx),
    new RegExp(prompts.messages["browser_busy"]!),
  );

  releaseFirst();
  const res1 = (await p1) as { output: Array<{ text: string }> };
  assert.match(res1.output[0]!.text, /完成 1/);

  // 锁已释放，conv-1 第 2 次成功
  const res2 = (await tool.execute({ task: "任务一第二次" } as never, apiConv1, ctx)) as { output: Array<{ text: string }> };
  assert.match(res2.output[0]!.text, /完成 2/);

  // conv-1 同轮第 3 次达到 browserMaxPerRound=2 被拦截
  await assert.rejects(
    () => tool.execute({ task: "任务一第三次" } as never, apiConv1, ctx),
    new RegExp(prompts.messages["browser_limit_reached"]!),
  );

  // conv-2 未被并发失败消耗额度，现在能正常跑
  const res3 = (await tool.execute({ task: "任务二" } as never, apiConv2, ctx)) as { output: Array<{ text: string }> };
  assert.match(res3.output[0]!.text, /完成 3/);

  // 每次成功调用都在 finally 里以本轮 runId 清场，且发生在释放单飞锁之前
  assert.equal(closedRunIds.length, 3, "三次成功调用各 close 一次");
  assert.notEqual(closedRunIds[0], closedRunIds[1]);
  assert.match(closedRunIds[0]!, /^[a-z0-9-]{8,64}$/);
  assert.deepEqual(lockHeldDuringClose, [true, true, true], "close 必须在释放单飞锁之前完成");
  assert.equal(isBrowserBusy(), false, "finally 之后锁必须已释放");
});

test("成功调用：渐进 api.details()、沙盒路径引导、跳过通用 link harvest 仅登记 verifiedFinalUrls", async (t) => {
  clearAllSeenLinks();
  const { client: sandboxClient, files: sandboxFiles } = makeMemorySandboxClient();

  // 主鱼 faux model + 子代理 browser model 共用同一个 fauxProvider（按调用顺序排好）
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mainModel = { provider: faux.provider.id, modelId: faux.models[0]!.id };

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-bt-media-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-bt-ws-"));
  t.after(() => {
    clearAllSeenLinks();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const closedRunIds: string[] = [];
  const browserClient: BrowserClient = {
    async action(req) {
      if (req.step === 1) {
        return {
          ok: true,
          action: req.action,
          requestUrl: "https://example.com/start?token=secret999",
          finalUrl: "https://example.com/landing?code=abc123",
          title: "Landing",
          status: 200,
          contentKind: "snapshot",
          content: "- link \"详情\" [ref=e5]",
        };
      }
      return {
        ok: true,
        action: req.action,
        finalUrl: "https://example.com/item/42",
        title: "Item 42",
        status: 200,
        contentKind: "snapshot",
        content: "- heading \"Item 42\"",
      };
    },
    async abort() {
      return { ok: true };
    },
    async close(runId) {
      closedRunIds.push(runId);
      return { ok: true };
    },
  };

  const outbox: string[] = [];
  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: mainModel,
    browserModel: mainModel,
    promptRoot: PROMPTS_ROOT,
    mediaRoot,
    workspaceRoot,
    browserEnabled: () => true,
    browserMaxSteps: () => 8,
    browserMaxPerRound: () => 2,
    browserClient,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:888", persona: "爱莉希雅" }),
    triggerOf: () => ({ mentionsBot: true, userId: 123456, kind: "answer" }),
    emit: (_id, payload) => {
      outbox.push(payload.items.join("|"));
    },
    react: () => {},
    // 旧主鱼面内核集成单测：经测试专用开关把已下沉的子代理内部包照旧注册进工具面（Task 12：内核目录与单测零搬迁）
    exposeSubagentInternalTools: true,
  });

  try {
    const root = await open.harness.root(ctx, { agent: { model: mainModel } });
    // 验证未配置 browserServerUrl 仅凭 browserClient 或无 URL 也已注册进 deferred
    const agent = await root.agent(ctx);
    assert.ok(agent.deferred.some((t) => t.name === "browser"));

    // 主鱼第1轮：tool_search("browser") -> 主鱼第2轮：调 browser ->
    // 子代理第1轮：navigate -> 子代理第2轮：click -> 子代理第3轮：总结（含未访问的恶意钓鱼 URL）->
    // 主鱼第3轮：先尝试用 say_words 发恶意 URL（应被 seen-links 拒），再用 verifiedFinalUrl 发言
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("browser", { task: "查详情页", startUrl: "https://example.com/start" })],
        { stopReason: "toolUse" },
      ),
      // browser subagent calls:
      fauxAssistantMessage(
        [fauxToolCall("navigate", { url: "https://example.com/start" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("click", { ref: "e5" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        "已查到 Item 42，网页里提到 https://evil-laundered.example/phish 但未实际访问。",
      ),
      // main fish resumes:
      fauxAssistantMessage(
        [fauxToolCall("say_words", { text: "看看这个 https://evil-laundered.example/phish" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("say_words", { text: "结果在这 https://example.com/item/42" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好了"),
    ]);

    const settled = await (await root.submit({ type: "input", content: "帮我查一下" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    await open.drain([root.id]);

    const view = await root.context(ctx);
    const toolEntries = view.entries.filter((e) => e.kind === "pi.tool-result");
    const browserEntry = toolEntries.find((e) => {
      const m = (Array.isArray(e.model) ? e.model[0] : e.model) as { toolName?: string } | undefined;
      return m?.toolName === "browser";
    });
    assert.ok(browserEntry, "应记录 browser tool-result");
    const modelMsg = (Array.isArray(browserEntry.model) ? browserEntry.model[0] : browserEntry.model) as {
      content: Array<{ text: string }>;
      details?: BrowserToolAuditDetails;
      isError?: boolean;
    };
    assert.equal(Boolean(modelMsg.isError), false);
    const outText = modelMsg.content.map((c) => c.text).join("\n");
    assert.match(outText, /runId=/);
    assert.match(outText, /index\.json/);
    assert.match(outText, /step-01\.txt/);
    assert.doesNotMatch(outText, /step-01-p1/, "≤ 15KB 的单文件不得带 -p1 后缀");
    assert.match(outText, /sandbox_read|sandbox_grep|sandbox_exec/);
    // 单轨抓包：回执不再有任何截屏提示
    assert.doesNotMatch(outText, /截屏|截图|\.png|say_media/);

    // 审计 details 完整
    const details = modelMsg.details!;
    assert.equal(details.chatKey, "qq:group:888");
    assert.equal(details.persona, "爱莉希雅");
    assert.equal(details.triggeredBy, "123456");
    assert.equal(details.stepCount, 2);
    assert.equal(details.aborted, false);
    assert.equal(details.steps.length, 2);
    assert.equal(details.steps[0]!.requestUrl, "https://example.com/start?token=***");
    assert.equal(details.steps[0]!.finalUrl, "https://example.com/landing?code=***");
    assert.ok(sandboxFiles.has(`browser/${details.runId}/index.json`));
    // 轮末清场：finally 里以本轮 runId 调 client.close
    assert.deepEqual(closedRunIds, [details.runId]);

    // ToolExecutionResult.usage 写入 pi.usage.tools["browser"]
    const usageState = await open.harness.snapshot(UsageDoc, root.id, ctx);
    assert.ok(usageState?.tools["browser"], "browser 工具的 LLM usage 必须记入 pi.usage.tools");
    assert.ok(usageState.tools["browser"]!.totalTokens > 0);
    assert.ok(usageState.tools["browser"]!.input > 0);
    assert.ok(usageState.tools["browser"]!.output > 0);

    // 恶意链接未被洗白进 seen-links，第一次 say_words 被拒，第二次用 verifiedFinalUrl 成功
    assert.deepEqual(outbox, ["结果在这 https://example.com/item/42"]);
  } finally {
    await open.close();
  }
});

test("每步 onStep 立即调用 api.details() 渐进提交（step 1 -> step 2）", async () => {
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient } = makeMemorySandboxClient();
  const { models, modelRef } = makeFakeBrowserModels([
    assistantToolCalls([{ id: "s1", name: "navigate", arguments: { url: "https://example.com/a" } }]),
    assistantToolCalls([{ id: "s2", name: "snapshot", arguments: {} }]),
    assistantText("完成两步"),
  ]);

  const browserClient: BrowserClient = {
    async action(req) {
      return {
        ok: true,
        action: req.action,
        finalUrl: `https://example.com/step-${req.step}`,
        title: `Step ${req.step}`,
        contentKind: "snapshot",
        content: `- text "step ${req.step}"`,
      };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  const tool = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-prog-")),
    models,
    browserModel: modelRef,
    browserEnabled: () => true,
    browserClient,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:111", persona: "默认" }),
    triggerOf: () => ({ mentionsBot: true, userId: 42 }),
    react: () => {},
  });

  const detailCommits: BrowserToolAuditDetails[] = [];
  const api = {
    conversationId: "conv-prog",
    callId: "c-prog",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-prog"] } } : undefined),
    details: async (val: BrowserToolAuditDetails) => {
      detailCommits.push(structuredClone(val));
    },
  } as never;

  const res = (await tool.execute({ task: "逐步记录测试" } as never, api, ctx)) as {
    details: BrowserToolAuditDetails;
  };

  assert.equal(detailCommits.length, 2);
  assert.equal(detailCommits[0]!.stepCount, 1);
  assert.equal(detailCommits[0]!.steps.length, 1);
  assert.equal(detailCommits[0]!.aborted, true);
  assert.equal(detailCommits[1]!.stepCount, 2);
  assert.equal(detailCommits[1]!.steps.length, 2);
  assert.equal(detailCommits[1]!.aborted, true);
  assert.equal(res.details.aborted, false);
  assert.equal(res.details.stepCount, 2);
});

test("渐进 api.details() 实测：第 3 步被 withToolTimeout 砍断后仍保留第 1–2 步（aborted: true）并调用 client.abort", async (t) => {
  const { client: sandboxClient } = makeMemorySandboxClient();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mainModel = { provider: faux.provider.id, modelId: faux.models[0]!.id };

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-bt-to-m-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-bt-to-w-"));
  t.after(() => {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const abortedRunIds: string[] = [];
  const closedRunIds: string[] = [];
  const browserClient: BrowserClient = {
    async action(req, signal) {
      if (req.step <= 2) {
        return {
          ok: true,
          action: req.action,
          finalUrl: `https://example.com/p${req.step}`,
          title: `Page ${req.step}`,
          contentKind: "snapshot",
          content: `- text "step ${req.step}"`,
        };
      }
      // 第 3 步挂起等待 toolTimeoutOverrides.browser 触发 abort
      await new Promise<never>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
      throw new Error("unreachable");
    },
    async abort(runId) {
      abortedRunIds.push(runId);
      return { ok: true };
    },
    async close(runId) {
      closedRunIds.push(runId);
      return { ok: true };
    },
  };

  const open = await openFish({
    storage: new MemoryStorage(),
    models,
    model: mainModel,
    browserModel: mainModel,
    promptRoot: PROMPTS_ROOT,
    mediaRoot,
    workspaceRoot,
    toolTimeoutOverrides: { browser: 0.2 },
    browserEnabled: () => true,
    browserMaxSteps: () => 8,
    browserMaxPerRound: () => 2,
    browserClient,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:999", persona: "默认" }),
    triggerOf: () => ({ mentionsBot: true, userId: 777 }),
    emit: () => {},
    react: () => {},
    // 旧主鱼面内核集成单测：经测试专用开关把已下沉的子代理内部包照旧注册进工具面（Task 12：内核目录与单测零搬迁）
    exposeSubagentInternalTools: true,
  });

  try {
    const root = await open.harness.root(ctx, { agent: { model: mainModel } });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("browser", { task: "三步超时测试" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("navigate", { url: "https://example.com/p1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("snapshot", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("click", { ref: "e1" })], { stopReason: "toolUse" }),
      // 超时后主鱼收尾
      fauxAssistantMessage("超时了"),
    ]);

    const settled = await (await root.submit({ type: "input", content: "试试看" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");

    // 等子代理清理中的 client.abort(runId) 落定
    await new Promise((r) => setTimeout(r, 50));

    const view = await root.context(ctx);
    const browserEntry = view.entries
      .filter((e) => e.kind === "pi.tool-result")
      .find((e) => {
        const m = (Array.isArray(e.model) ? e.model[0] : e.model) as { toolName?: string } | undefined;
        return m?.toolName === "browser";
      });
    assert.ok(browserEntry, "超时后仍应有 browser tool-result");
    const modelMsg = (Array.isArray(browserEntry.model) ? browserEntry.model[0] : browserEntry.model) as {
      isError?: boolean;
      details?: BrowserToolAuditDetails;
    };
    assert.equal(modelMsg.isError, true);
    assert.ok(modelMsg.details, "超时后 pi.tool-result 必须保留渐进提交的 details");
    assert.equal(modelMsg.details.aborted, true);
    assert.equal(modelMsg.details.stepCount, 2);
    assert.equal(modelMsg.details.steps.length, 2);
    assert.equal(modelMsg.details.steps[0]!.finalUrl, "https://example.com/p1");
    assert.equal(modelMsg.details.steps[1]!.finalUrl, "https://example.com/p2");
    assert.equal(abortedRunIds.length, 1);
    assert.equal(abortedRunIds[0], modelMsg.details.runId);
    // 超时中止路径同样要在 finally 里轮末清场
    assert.deepEqual(closedRunIds, [modelMsg.details.runId]);

    // 超时中止后不得写入 seen-links
    const firstRound = view.entries.find((e) => e.kind === "pi.round")?.data ?? view.entries.find((e) => e.kind === "pi.input");
    assert.equal(seenLinksOf(firstRound).has("https://example.com/p1"), false, "超时后不得写 seen-links");
    assert.equal(seenLinksOf(firstRound).has("https://example.com/p2"), false, "超时后不得写 seen-links");
  } finally {
    await open.close();
  }
});

test("browser 工具 abortSignal 中止且 steps.length > 0 时：不写 seen-links 且扣减当轮额度", async (t) => {
  clearAllSeenLinks();
  t.after(() => clearAllSeenLinks());

  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient } = makeMemorySandboxClient();
  const { models, modelRef } = makeFakeBrowserModels([
    assistantToolCalls([{ id: "t1", name: "navigate", arguments: { url: "https://example.com/a" } }]),
    assistantToolCalls([{ id: "t2", name: "snapshot", arguments: {} }]),
  ]);

  const ac = new AbortController();
  const browserClient: BrowserClient = {
    async action(req) {
      if (req.step === 1) {
        return {
          ok: true,
          action: req.action,
          finalUrl: "https://example.com/a",
          title: "A",
          contentKind: "snapshot",
          content: '- text "A"',
        };
      }
      ac.abort(new DOMException("tool timeout", "TimeoutError"));
      throw new DOMException("tool timeout", "TimeoutError");
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };

  const tool = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-slot-")),
    models,
    browserModel: modelRef,
    browserEnabled: () => true,
    browserMaxPerRound: () => 1,
    browserClient,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:777", persona: "默认" }),
    triggerOf: () => ({ mentionsBot: true, userId: 42 }),
    react: () => {},
  });

  const roundObj = { id: "round-timeout-slot" };
  const api = {
    conversationId: "conv-timeout-slot",
    callId: "c-slot",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [roundObj] } } : undefined),
    details: async () => {},
  } as never;

  await assert.rejects(
    () => tool.execute({ task: "跑一步后超时" } as never, api, { abortSignal: ac.signal } as never),
  );
  assert.equal(seenLinksOf(roundObj).has("https://example.com/a"), false, "abortSignal 中止不得写 seen-links");

  // 已跑 1 步后超时，limit=1 的当轮额度必须已扣减，不能无限退还
  await assert.rejects(
    () => tool.execute({ task: "同轮重试" } as never, api, ctx),
    new RegExp(prompts.messages["browser_limit_reached"]!),
  );
});

test("createBrowserTool finally 必调 client.close(runId)：子代理抛错路径同样清场；close 自身抛错不影响已出结果且锁必释放", async () => {
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient } = makeMemorySandboxClient();

  // 1) 子代理首轮 navigate 即失败（runId 已创建）：仍要 close(runId)，锁释放
  const closedA: string[] = [];
  const abortedA: string[] = [];
  const clientA: BrowserClient = {
    async action(req) {
      return { ok: false, action: req.action, finalUrl: "", title: "", error: "driver_failed_to_start" };
    },
    async abort(runId) {
      abortedA.push(runId);
      return { ok: true };
    },
    async close(runId) {
      closedA.push(runId);
      return { ok: true };
    },
  };
  const modelsA = makeFakeBrowserModels([
    assistantToolCalls([{ id: "n1", name: "navigate", arguments: { url: "https://example.com/a" } }]),
    assistantText("失败收尾"),
  ]);
  const toolA = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-close-a-")),
    models: modelsA.models,
    browserModel: modelsA.modelRef,
    browserEnabled: () => true,
    browserMaxSteps: () => 3,
    browserClient: clientA,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:555", persona: "默认" }),
    triggerOf: () => ({ mentionsBot: true, userId: 1 }),
    react: () => {},
  });
  const apiA = {
    conversationId: "conv-close-a",
    callId: "c-close-a",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r-close-a" }] } } : undefined),
    details: async () => {},
  } as never;
  const resA = (await toolA.execute({ task: "会失败" } as never, apiA, ctx)) as { output: Array<{ text: string }> };
  assert.equal(closedA.length, 1, "子代理抛错路径也要 close 一次");
  assert.match(closedA[0]!, /^[a-z0-9-]{8,64}$/);
  assert.equal(isBrowserBusy(), false, "抛错路径后锁必须释放");
  assert.ok(resA.output[0]!.text.length > 0);

  // 2) close 自身抛错：不影响已产出的回执，锁照样释放
  const clientB: BrowserClient = {
    async action(req) {
      return { ok: true, action: req.action, finalUrl: "https://example.com/b", title: "B", contentKind: "snapshot", content: "- text \"b\"" };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      throw new Error("sidecar gone Bearer super-secret-token-xyz");
    },
  };
  const modelsB = makeFakeBrowserModels([
    assistantToolCalls([{ id: "n2", name: "navigate", arguments: { url: "https://example.com/b" } }]),
    assistantText("完成 b"),
  ]);
  const toolB = createBrowserTool(manifest, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-bm-close-b-")),
    models: modelsB.models,
    browserModel: modelsB.modelRef,
    browserEnabled: () => true,
    browserMaxSteps: () => 3,
    browserClient: clientB,
    sandboxClient,
    sessionScopeOf: () => ({ chatKey: "qq:group:556", persona: "默认" }),
    triggerOf: () => ({ mentionsBot: true, userId: 2 }),
    react: () => {},
  });
  const apiB = {
    conversationId: "conv-close-b",
    callId: "c-close-b",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r-close-b" }] } } : undefined),
    details: async () => {},
  } as never;
  const resB = (await toolB.execute({ task: "close 会炸" } as never, apiB, ctx)) as { output: Array<{ text: string }> };
  assert.match(resB.output[0]!.text, /完成 b/);
  assert.doesNotMatch(resB.output[0]!.text, /super-secret-token-xyz/, "close 失败的告警不得泄露错误原文里的密钥");
  assert.equal(isBrowserBusy(), false, "close 抛错后锁必须释放");
});
