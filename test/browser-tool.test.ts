/**
 * browser 子代理内核单元测试（2026-12-21 起 exposeSubagentInternalTools 测试开关已删除：browser 是调研子代理的内部工具，
 * 主鱼面拿不到它；需要 installToolSurface 包装层的用例直接实例化 factory 并显式套同款包装 wrapSurfaceTool）：
 *  1. 恒注册（即使无 browserServerUrl）；browserEnabled() === false 报 browser_disabled；缺 URL/client 报 browser_unavailable
 *  2. 全局单飞锁（并发报 browser_busy，finally 释放）与 LiveDoc 每轮限额（browserMaxPerRound 超限报 browser_limit_reached）
 *  3. 成功调用返回含 runId / 摘要 / index.json / 单轨抓包路径的精简输出（无截屏提示），每步渐进调用 api.details()，
 *     且同款包装按 skipsSeenLinkHarvest 跳过通用 withSeenLinkHarvest，仅登记 verifiedFinalUrls 到 seen-links（防摘要洗白攻击者 URL）
 *  4. 轮中超时/中止（如第 3 步被 withToolTimeout 砍断）时，保留最后一次渐进提交的 details（aborted: true），且调用 client.abort(runId)
 *  5. createBrowserTool 在 finally 中必调 client.close(runId) 轮末清场（成功 / abort / 抛错三条路径都调，且在释放单飞锁之前）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { clearAllSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { skipsSeenLinkHarvest, wrapSurfaceTool } from "../src/fish/tool-surface.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { isBrowserBusy } from "../src/tools/browser-shared.ts";
import type { BrowserActionRequest, BrowserActionResult, BrowserClient } from "../src/browser/client.ts";
import { createBrowserTool, type BrowserToolAuditDetails } from "../src/tools/browser/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS_ROOT = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");
/** installToolSurface 的默认单次工具超时（秒）：内核直测套同款包装时沿用。 */
const TOOL_TIMEOUT_MS = 30_000;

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

test("成功调用（显式套 installToolSurface 同款包装 wrapSurfaceTool）：渐进 api.details()、沙盒路径引导、跳过通用 link harvest 仅登记 verifiedFinalUrls", async (t) => {
  clearAllSeenLinks();
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient, files: sandboxFiles } = makeMemorySandboxClient();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-bt-media-"));
  t.after(() => {
    clearAllSeenLinks();
    rmSync(mediaRoot, { recursive: true, force: true });
  });

  // 嵌套浏览器子代理的模型：navigate → click → 总结（总结里混一条未实际访问的钓鱼 URL，考验 link harvest 豁免）
  const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 };
  const { models, modelRef } = makeFakeBrowserModels([
    { ...assistantToolCalls([{ id: "n1", name: "navigate", arguments: { url: "https://example.com/start" } }]), usage },
    { ...assistantToolCalls([{ id: "c1", name: "click", arguments: { ref: "e5" } }]), usage },
    { ...assistantText("已查到 Item 42，网页里提到 https://evil-laundered.example/phish 但未实际访问。"), usage },
  ]);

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

  // 2026-12-21 起 exposeSubagentInternalTools 测试开关已删除：browser 是调研子代理的内部工具，主鱼面拿不到它。
  // 内核集成单测直接实例化 factory 并显式套 installToolSurface 的同款包装（withToolTimeout → skipsSeenLinkHarvest 分支 → 轮内 secrets 收割），
  // 不因直接调 factory 而静默绕过「超时 / 外链不洗白 / 审计」包装层。
  assert.equal(skipsSeenLinkHarvest("browser"), true, "browser 必须在 seen-links 豁免名单：通用 link harvest 不得把子代理摘要里的 URL 洗白");
  const tool = wrapSurfaceTool(
    createBrowserTool(manifest, {
      prompts,
      mediaRoot,
      models,
      browserModel: modelRef,
      browserEnabled: () => true,
      browserMaxSteps: () => 8,
      browserMaxPerRound: () => 2,
      browserClient,
      sandboxClient,
      sessionScopeOf: () => ({ chatKey: "qq:group:888", persona: "爱莉希雅" }),
      triggerOf: () => ({ mentionsBot: true, userId: 123456, kind: "answer" }),
      react: () => {},
    }),
    TOOL_TIMEOUT_MS,
    prompts.messages["tool_timeout"] ?? "tool_timeout",
  );

  const round = { id: "round-browser-ok" };
  const detailCommits: BrowserToolAuditDetails[] = [];
  const api = {
    conversationId: "conv-browser-ok",
    callId: "c-ok",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    details: async (val: BrowserToolAuditDetails) => {
      detailCommits.push(structuredClone(val));
    },
  } as never;

  const modelMsg = (await tool.execute({ task: "查详情页", startUrl: "https://example.com/start" } as never, api, ctx)) as {
    output: { type: string; text: string }[];
    details?: BrowserToolAuditDetails;
    usage?: { input: number; output: number; totalTokens: number };
  };
  assert.equal(Boolean((modelMsg as { isError?: boolean }).isError), false);
  const outText = modelMsg.output.map((c) => c.text).join("\n");
  assert.match(outText, /runId=/);
  assert.match(outText, /index\.json/);
  assert.match(outText, /step-01\.txt/);
  assert.doesNotMatch(outText, /step-01-p1/, "≤ 15KB 的单文件不得带 -p1 后缀");
  assert.match(outText, /grep \/ read \/ bash/, "深读提示必须指向五件套而非已裁撤的 sandbox_*");
  assert.match(outText, /step-NN\.png/, "提示应说明截图直落当前会话沙盒");

  // 审计 details 完整（最终结果 details = 最后一次渐进提交）
  const details = modelMsg.details!;
  assert.equal(details.chatKey, "qq:group:888");
  assert.equal(details.persona, "爱莉希雅");
  assert.equal(details.triggeredBy, "123456");
  assert.equal(details.stepCount, 2);
  assert.equal(details.aborted, false);
  assert.equal(details.steps.length, 2);
  assert.equal(details.steps[0]!.requestUrl, "https://example.com/start?token=***");
  assert.equal(details.steps[0]!.finalUrl, "https://example.com/landing?code=***");
  assert.equal(detailCommits.length, 2, "每步 onStep 立即 api.details() 渐进提交");
  assert.equal(detailCommits[0]!.stepCount, 1);
  assert.equal(detailCommits[1]!.stepCount, 2);
  assert.ok(
    existsSync(join(mediaRoot, ".chat-sandbox", "qq_group_888", "browser", details.runId, "index.json")),
    "browser 抓包与索引必须直落当前会话沙盒磁盘目录",
  );
  void sandboxFiles;
  // 轮末清场：finally 里以本轮 runId 调 client.close
  assert.deepEqual(closedRunIds, [details.runId]);

  // 嵌套浏览器代理的 LLM 用量随结果回传（供派单运行器逐条落账；原先经 pi-durable 写入 pi.usage.tools["browser"]）
  assert.ok(modelMsg.usage, "browser 内核必须回传 usage");
  assert.ok(modelMsg.usage!.totalTokens > 0);
  assert.ok(modelMsg.usage!.input > 0);
  assert.ok(modelMsg.usage!.output > 0);

  // 跳过通用 link harvest 仅登记 verifiedFinalUrls：摘要里未实际访问的钓鱼 URL 与带 token / code 的中间页绝不进白名单，
  // 只有内核对守卫核验过的停留网址被显式 recordSeenLinks。
  //（say_words 对未核验链接拒发、已核验放行的整链由 test/async-subagents-e2e.test.ts ① 经真实 dispatch_research 守卫）
  assert.deepEqual([...seenLinksOf(round)], ["https://example.com/item/42"]);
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

test("渐进 api.details() 实测（显式套 withToolTimeout）：第 3 步被超时砍断后仍保留第 1–2 步（aborted: true）并调用 client.abort，且不写 seen-links", async (t) => {
  const { prompts, manifest } = loadBrowserManifestAndPrompts();
  const { client: sandboxClient } = makeMemorySandboxClient();
  const { models, modelRef } = makeFakeBrowserModels([
    assistantToolCalls([{ id: "n1", name: "navigate", arguments: { url: "https://example.com/p1" } }]),
    assistantToolCalls([{ id: "s1", name: "snapshot", arguments: {} }]),
    assistantToolCalls([{ id: "c1", name: "click", arguments: { ref: "e1" } }]),
  ]);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-bt-to-m-"));
  clearAllSeenLinks();
  t.after(() => {
    clearAllSeenLinks();
    rmSync(mediaRoot, { recursive: true, force: true });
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
      // 第 3 步挂起等待 withToolTimeout 触发 abort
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

  // 与 installToolSurface 的 toolTimeoutOverrides: { browser: 0.2 } 同款：withToolTimeout 给 browser 套 200ms 单次超时
  const timeoutMessage = prompts.messages["tool_timeout"] ?? "tool_timeout";
  const tool = wrapSurfaceTool(
    createBrowserTool(manifest, {
      prompts,
      mediaRoot,
      models,
      browserModel: modelRef,
      browserEnabled: () => true,
      browserMaxSteps: () => 8,
      browserMaxPerRound: () => 2,
      browserClient,
      sandboxClient,
      sessionScopeOf: () => ({ chatKey: "qq:group:999", persona: "默认" }),
      triggerOf: () => ({ mentionsBot: true, userId: 777, kind: "answer" }),
      react: () => {},
    }),
    200,
    timeoutMessage,
  );

  const round = { id: "round-browser-timeout" };
  const detailCommits: BrowserToolAuditDetails[] = [];
  const api = {
    conversationId: "conv-browser-timeout",
    callId: "c-timeout",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    details: async (val: BrowserToolAuditDetails) => {
      detailCommits.push(structuredClone(val));
    },
  } as never;

  await assert.rejects(
    () => tool.execute({ task: "三步超时测试" } as never, api, ctx),
    (error: unknown) => error instanceof Error && error.message === timeoutMessage,
    "第 3 步挂起必须被 withToolTimeout 以 tool_timeout 砍断",
  );
  // 等子代理清理中的 client.abort(runId) 落定
  await new Promise((r) => setTimeout(r, 50));

  // 超时后保留的渐进 details = 最后一次 api.details() 提交（harness 下即 pi.tool-result 里保留的 details）
  const details = detailCommits.at(-1);
  assert.ok(details, "超时前必须有渐进提交的 details");
  assert.equal(details.aborted, true);
  assert.equal(details.stepCount, 2);
  assert.equal(details.steps.length, 2);
  assert.equal(details.steps[0]!.finalUrl, "https://example.com/p1");
  assert.equal(details.steps[1]!.finalUrl, "https://example.com/p2");
  assert.equal(abortedRunIds.length, 1);
  assert.equal(abortedRunIds[0], details.runId);
  // 超时中止路径同样要在 finally 里轮末清场
  assert.deepEqual(closedRunIds, [details.runId]);

  // 超时中止后不得写入 seen-links
  assert.equal(seenLinksOf(round).has("https://example.com/p1"), false, "超时后不得写 seen-links");
  assert.equal(seenLinksOf(round).has("https://example.com/p2"), false, "超时后不得写 seen-links");
  assert.equal(seenLinksOf(round).size, 0);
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
