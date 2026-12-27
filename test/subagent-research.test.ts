/**
 * test/subagent-research.test.ts —— Wave 3 Task 7：全网调研 & 浏览 Agent（research）
 *
 * 覆盖 Plan Review Focus #4：
 *  - 编排闭环：search → browser 抓包落本任务沙盒（job:research:<jobId>）→ 基座 read 翻片 → 精炼总结；
 *  - seen-links 严格白名单：仅 search / x_search / bili_search 结构化来源 URL 与 browser 核验的
 *    verifiedFinalUrls 进入 outcome.verifiedUrls；基座五件套观测内容与总结正文里的未核验 URL 绝不进入；
 *  - 浏览器全局单飞锁、finally 清场（先 close 后释放锁）与按 jobId 的 browserMaxPerRound 限额机械生效；
 *  - dispatch_research：精确 Schema { task, urls?, mode? }、同步拒绝不占槽、失败脱敏回注、停机零回注、用量落账；
 *  - dispatch_eh 薄分流并入 dispatch_research（2026-12-16 工具面瘦身）：mode: "eh" / EH 域名自动识别走 EH 路径，
 *    mode: "general" 携 EH 域名硬拒（绝不流进普通 browser 侧车），11 键 eh_dispatch_* 映射不退化为裸 key。
 *
 * 全程零网络：search / x_search / bili_search 经 kernelOptions 注入桩，浏览器走内存客户端，沙盒走内存客户端，EH 内核走 ehFetch 桩。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {type Conversation} from "@earendil-works/pi-durable";
import type {AssistantMessage, Message, ToolResultMessage} from "@earendil-works/pi-ai";

import {loadAgentBundle, loadPrompts} from "../src/prompt/index.ts";
import {loadToolManifests} from "../src/tools/manifest.ts";
import {mergeToolMessages} from "../src/tools/loader.ts";
import {createAsyncJobCoordinator} from "../src/app/async-jobs.ts";
import type {SubmitRoundInput} from "../src/app/rounds.ts";

import {isBrowserBusy, tryAcquireBrowserLock} from "../src/tools/browser-shared.ts";
import type {BrowserClient, BrowserActionRequest, BrowserActionResult} from "../src/browser/client.ts";
import type {SandboxClient} from "../src/sandbox/client.ts";
import type {SandboxGrepRequest, SandboxReadRequest, SandboxWriteRequest} from "../src/sandbox/types.ts";
import {DEFAULT_BILI_FILTERS} from "../src/external/bili-client.ts";
import type {EhHttpFetch, EhHttpFetchOptions} from "../src/tools/eh_browse/eh-http.ts";
import type {ToolPackageDeps} from "../src/tools/types.ts";
import type {SubagentToolContext, SubagentToolResult} from "../src/subagents/types.ts";

import {allToolMessages} from "./support/tool-messages.ts";
import {RESEARCH_SUBAGENT_TOOL_NAMES, createResearchSubagentTools, probeResearchChannels, researchToolNamesOf, type ResearchKernelOptions} from "../src/subagents/research/tools.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-research-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);
const MESSAGES = prompts.messages;

/** 派单回执（Task 12 的 src/tools/dispatch_research/TOOL.md tool-messages 块会提供同一组 key；这里直接注入）。 */
const RECEIPTS: Readonly<Record<string, string>> = {
  research_dispatch_accepted: "已交给调研代理后台查资料，查完会把结论带回群里",
  research_dispatch_task: "调研任务写一句清楚的话（1–2000 字）",
  research_dispatch_task_long: "调研任务太长了，2000 字以内",
  research_dispatch_round_missing: "无法确认当前轮次，暂时不能派调研任务",
  research_dispatch_bad_url: "起始网址 {{url}} 用不了",
  research_dispatch_unavailable: "目前没有可用的调研通道",
  research_dispatch_inflight: "这个群还有一项调研在后台跑",
  research_dispatch_group_busy: "这个群后台任务太多了",
  research_dispatch_stopped: "后台任务已停机",
  research_dispatch_no_model: "调研模型没配置好",
  research_dispatch_timeout: "调研超时",
  research_dispatch_no_output: "调研代理没有给出结论",
};
/** dispatch_eh 薄分流并入后的 EH 分支回执（src/tools/dispatch_research/messages.json 的 research_eh_* 同一组 key）。 */
const EH_RECEIPTS: Readonly<Record<string, string>> = {
  research_eh_mode_required: "起始网址 {{url}} 是 EH 站点，不能走普通调研：要查 EH 请把 mode 改为 eh",
  research_eh_task: "EH 任务写一句清楚的话（1–1000 字）",
  research_eh_task_long: "EH 任务描述太长了，1000 字以内",
  research_eh_url_bad: "EH 起点链接 {{url}} 用不了：只能给 1 条 EH 画廊（/g/…）或阅读页（/s/…）链接，或不给链接按关键词搜",
  research_eh_disabled: "EH 浏览总开关当前已关闭",
  research_eh_no_model: "EH 管家模型没配置好",
  research_eh_inflight: "这个群还有一个 EH 任务在后台跑",
  research_eh_group_busy: "这个群后台任务太多了，EH 任务先不派",
  research_eh_stopped: "后台任务已停机，EH 任务没派出去",
  research_eh_timeout: "EH 管家跑超时了",
  research_eh_no_output: "EH 管家没有产出任何结果",
  research_eh_accepted: "已交给 EH 管家后台去找，找到会把结果送来",
};
const ALL_MESSAGES: Readonly<Record<string, string>> = { ...allToolMessages(), ...RECEIPTS, ...EH_RECEIPTS };

/** Spec §2.2 精确参数 Schema（防跨波次漂移）；2026-12-16 增 mode（eh 分流）。 */

const RESEARCH_REF = { provider: "mock-research", modelId: "research-m1" };
const BROWSER_REF = { provider: "mock-browser", modelId: "browser-m1" };
/** EH 管家模型（dispatch_research 的 mode: eh 分支；与 research / browser 三者共用一个 streamSimple，按 model.id 路由）。 */
const EH_REF = { provider: "mock-eh", modelId: "eh-m1" };
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: Record<string, number> };
const usage = (input: number, output: number): Usage => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: {} });

interface StreamCall {
  agent: "research" | "browser" | "eh";
  model: { id: string; provider: string };
  systemPrompt?: string;
  messages: Message[];
  tools?: Array<{ name: string }>;
}

type Reply =
  | AssistantMessage
  | ((call: { index: number; messages: Message[]; signal?: AbortSignal }) => Promise<AssistantMessage> | AssistantMessage);

function asst(provider: string, modelId: string, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], u?: Usage): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider,
    model: modelId,
    usage: u ?? usage(0, 0),
    stopReason,
    timestamp: 1_700_000_000_000,
  } as unknown as AssistantMessage;
}

function browserToolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): AssistantMessage {
  return asst(BROWSER_REF.provider, BROWSER_REF.modelId, calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })) as never, "toolUse");
}

function browserText(text: string): AssistantMessage {
  return asst(BROWSER_REF.provider, BROWSER_REF.modelId, [{ type: "text", text }], "stop");
}

type AgentReplies = { research?: Reply[]; browser?: Reply[]; eh?: Reply[] };

function makeFakeModels(replies: AgentReplies, settings: { loopBrowser?: boolean; mount?: ReadonlyArray<{ provider: string; modelId: string }> } = {}) {
  const calls: StreamCall[] = [];
  const counters: Record<StreamCall["agent"], number> = { research: 0, browser: 0, eh: 0 };
  const mounted = new Set([`${RESEARCH_REF.provider}/${RESEARCH_REF.modelId}`, `${BROWSER_REF.provider}/${BROWSER_REF.modelId}`, `${EH_REF.provider}/${EH_REF.modelId}`, ...(settings.mount ?? []).map((ref) => `${ref.provider}/${ref.modelId}`)]);
  const models = {
    getModel: (provider: string, modelId: string) =>
      mounted.has(`${provider}/${modelId}`) ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    unmount: (ref: { provider: string; modelId: string }) => mounted.delete(`${ref.provider}/${ref.modelId}`),
    streamSimple: (model: { id: string; provider: string }, context: StreamCall, options?: { signal?: AbortSignal }) => {
      const agent: StreamCall["agent"] = model.id === RESEARCH_REF.modelId ? "research" : model.id === EH_REF.modelId ? "eh" : "browser";
      const index = counters[agent]++;
      calls.push({ agent, model, systemPrompt: context.systemPrompt, messages: context.messages, tools: context.tools });
      return {
        result: async () => {
          // 多次 browser 调用共用一个嵌套代理脚本时按轮循环（navigate → 总结 → navigate → …）
          const queue = replies[agent] ?? [];
          const reply = agent === "browser" && settings.loopBrowser && queue.length > 0 ? queue[index % queue.length] : queue[index];
          if (!reply) throw new Error(`unexpected extra ${agent} LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, messages: context.messages, signal: options?.signal }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls, unmount: models.unmount };
}

function toolResultsOf(messages: Message[]): Array<{ toolName: string; text: string; isError: boolean }> {
  return messages
    .filter((m) => m.role === "toolResult")
    .map((m) => {
      const r = m as ToolResultMessage;
      return { toolName: r.toolName, text: r.content.map((b) => (b.type === "text" ? b.text : "")).join(""), isError: r.isError === true };
    });
}

/** 上一条工具观测里提到的第一个沙盒分片路径（浏览器工具回执「沙盒抓包文件」行）。 */
interface BrowserClientSpy {
  client: BrowserClient;
  actions: BrowserActionRequest[];
  closedRunIds: string[];
  lockHeldDuringClose: boolean[];
}

function makeBrowserClient(options: {
  action?: (req: BrowserActionRequest, n: number) => Promise<BrowserActionResult> | BrowserActionResult;
  closeError?: boolean;
} = {}): BrowserClientSpy {
  const spy: BrowserClientSpy = { client: undefined as never, actions: [], closedRunIds: [], lockHeldDuringClose: [] };
  spy.client = {
    async action(req: BrowserActionRequest) {
      spy.actions.push(req);
      const n = spy.actions.length;
      if (options.action) return options.action(req, n);
      return {
        ok: true,
        action: req.action,
        finalUrl: `https://example.com/landing/${n}`,
        title: `Landing ${n}`,
        contentKind: "markdown",
        content: `# Landing ${n}\n\n正文提到 https://evil.example/from-page-content`,
      };
    },
    async abort() {
      return { ok: true };
    },
    async close(runId: string) {
      spy.closedRunIds.push(runId);
      spy.lockHeldDuringClose.push(isBrowserBusy());
      if (options.closeError) throw new Error("close boom");
      return { ok: true };
    },
  } as unknown as BrowserClient;
  return spy;
}

function makeMemorySandboxClient(): { client: SandboxClient; files: Map<string, string>; reads: string[]; writes: Array<{ scopeDir: string; path: string }> } {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const writes: Array<{ scopeDir: string; path: string }> = [];
  const client: SandboxClient = {
    async exec() {
      throw new Error("not used");
    },
    async read(req: SandboxReadRequest) {
      reads.push(req.scopeDir + ":" + req.path);
      let content = files.get(req.path);
      if (content === undefined) {
        const diskPath = join(WORK, ".chat-sandbox", req.scopeDir, req.path);
        if (existsSync(diskPath)) content = readFileSync(diskPath, "utf8");
      }
      if (content === undefined) throw new Error("not_found");
      const lines = content.split("\n");
      return { path: req.path, content, startLine: 1, endLine: lines.length, totalLines: lines.length, truncated: false } as never;
    },
    async write(req: SandboxWriteRequest) {
      writes.push({ scopeDir: req.scopeDir, path: req.path });
      files.set(req.path, req.content);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") } as never;
    },
    async edit() {
      throw new Error("not used");
    },
    async grep(req: SandboxGrepRequest) {
      const out: Array<{ path: string; line: number; text: string }> = [];
      for (const [path, content] of files) {
        content.split("\n").forEach((text, i) => {
          if (text.includes(req.pattern)) out.push({ path, line: i + 1, text });
        });
      }
      return { matches: out.slice(0, req.maxMatches ?? 30), truncated: out.length > (req.maxMatches ?? 30) } as never;
    },
  } as unknown as SandboxClient;
  return { client, files, reads, writes };
}

interface Harness {
  coordinator: ReturnType<typeof createAsyncJobCoordinator>;
  submitted: SubmitRoundInput[];
  usage: Array<{ chatKey: string; entry: { input: number; output: number }; label: string }>;
  setBusy(chatKey: string, value: boolean): void;
}

function makeHarness(): Harness {
  const submitted: SubmitRoundInput[] = [];
  const usageLog: Harness["usage"] = [];
  const busy = new Set<string>();
  const convs = new Map<string, { id: string }>([["qq:group:1", { id: "conv-research-1" }]]);
  const coordinator = createAsyncJobCoordinator({
    isConversationBusy: (key) => busy.has(key),
    conversationFor: async (chatKey) => {
      const conv = convs.get(chatKey);
      if (!conv) throw new Error(`未映射会话 ${chatKey}`);
      return conv as unknown as Conversation;
    },
    submitRound: async (input) => {
      submitted.push(input);
      return "done";
    },
    recordUsage: (chatKey, entry, label) => {
      usageLog.push({ chatKey, entry: { input: entry.input, output: entry.output }, label });
    },
    messages: () => ALL_MESSAGES,
  });
  return { coordinator, submitted, usage: usageLog, setBusy: (key, value) => (value ? busy.add(key) : busy.delete(key)) };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ───────────────────────── 内核桩（kernelOptions）─────────────────────────

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

const GEMINI = { baseUrl: "http://cliproxyapi:8317/v1beta", apiKey: "test-key", model: "gemini-3-flash" };

const SEARCH_URL = "https://openai.com/index/gpt-5/";

// ───────────────────────── EH 内核桩素材（与 subagent-eh.test 同款）─────────────────────────

const EH_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const EH_READER_HTML = `<!doctype html><html><head><title>[Artist] Sample Title</title></head><body>
<div id="i2"><div class="sn"><div><span>1</span> / <span>24</span></div></div></div>
<div id="i3"><a onclick="return load_image(2, 'abc123def1')" href="https://exhentai.org/s/abc123def1/4404649-2"><img id="img" src="https://abcd.hath.network:12345/h/deadbeef/keystamp=123-abc/001.jpg" /></a></div>
</body></html>`;
const EH_READER_URL = "https://exhentai.org/s/abc123def0/4404649-1";
const EH_GALLERY_URL = "https://e-hentai.org/g/12345/abcdef0123/";

function kernelStubs(over: Partial<ResearchKernelOptions> = {}): ResearchKernelOptions & { biliQueries: string[]; searchQueries: string[] } {
  const searchQueries: string[] = [];
  const biliQueries: string[] = [];
  return {
    searchFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      searchQueries.push(String(JSON.parse(String(init?.body ?? "{}")).query));
      return jsonResponse({
        results: [
          { url: SEARCH_URL, title: "OpenAI 发布 GPT-5", summary: "摘要里混进 https://embedded.example/should-not-harvest", snippet: "片段" },
          { url: "https://openai.com/index/gpt-5/", title: "重复条目", snippet: "片段" },
        ],
      });
    }) as never,
    xSearchProxyFetch: (async () =>
      jsonResponse({
        candidates: [
          {
            content: { parts: [{ text: "OpenAI 发布了 GPT-5，详见官网 https://x.com/OpenAI/status/1800000000000000002" }], role: "model" },
            groundingMetadata: { groundingChunks: [{ web: { title: "OpenAI 官网", uri: SEARCH_URL } }] },
          },
        ],
      })) as never,
    biliSearch: (async (options: { query: string }) => {
      biliQueries.push(options.query);
      return [{ url: "https://www.bilibili.com/video/BV1xx411c7mD", rawTitle: "正常标题", rawSummary: "简介", rawSnippet: "片段" }];
    }) as never,
    biliFilters: () => DEFAULT_BILI_FILTERS,
    biliAudit: () => {},
    ...over,
    biliQueries,
    searchQueries,
  } as never;
}

// ───────────────────────── 宿主依赖夹具 ─────────────────────────

interface Fixture {
  deps: ToolPackageDeps;
  harness: Harness;
  calls: StreamCall[];
  unmount(ref: { provider: string; modelId: string }): void;
  browser: BrowserClientSpy;
  sandbox: ReturnType<typeof makeMemorySandboxClient>;
  /** EH 内核桩收到的抓取请求（html / image 模式）。 */
  ehFetchOptions: EhHttpFetchOptions[];
  conversationId: string;
  kernel: ReturnType<typeof kernelStubs>;
}

function makeFixture(options: {
  replies?: AgentReplies;
  /** 多次 browser 调用时让嵌套代理脚本按轮循环（锁 / 限额用例）。 */
  loopBrowser?: boolean;
  browser?: Parameters<typeof makeBrowserClient>[0];
  deps?: Partial<ToolPackageDeps>;
  /** 额外挂载的模型（如浏览器兜底链）。 */
  mount?: ReadonlyArray<{ provider: string; modelId: string }>;
} = {}): Fixture {
  const harness = makeHarness();
  const fake = makeFakeModels(options.replies ?? {}, { loopBrowser: options.loopBrowser, ...(options.mount ? { mount: options.mount } : {}) });
  const browser = makeBrowserClient(options.browser ?? {});
  const sandbox = makeMemorySandboxClient();
  const ehFetchOptions: EhHttpFetchOptions[] = [];
  const conversationId = "conv-research-1";
  const kernel = kernelStubs();
  // EH 内核桩：阅读页 HTML 固定带一张 hath 原图，图片模式固定回 1×1 PNG（与 subagent-eh.test 同款，零网络）
  const ehFetch: EhHttpFetch = async (req) => {
    ehFetchOptions.push(req);
    if (req.mode === "html") return { finalUrl: req.url, status: 200, contentType: "text/html", html: EH_READER_HTML };
    return { finalUrl: req.url, status: 200, contentType: "image/png", bytes: EH_PNG };
  };
  const deps = {
    prompts: { ...prompts, messages: ALL_MESSAGES },
    mediaRoot: WORK,
    models: fake.models,
    searchKey: "k",
    geminiSearch: GEMINI,
    browserEnabled: () => true,
    browserMaxPerRound: () => 2,
    browserMaxSteps: () => 6,
    browserClient: browser.client,
    browserModel: BROWSER_REF,
    sandboxClient: sandbox.client,
    sessionScopeOf: () => ({ chatKey: "qq:group:1", persona: "爱莉希雅" }),
    chatKeyOf: () => "qq:group:1",
    triggerOf: () => ({ messageId: 5001, mentionsBot: true, userId: 10001 }),
    slangEnabled: () => true,
    slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: [], degraded: false }),
    asyncJobCoordinator: harness.coordinator,
    researchChainOf: () => [RESEARCH_REF],
    researchKernelOptions: kernel,
    ehFetch,
    ehChainOf: () => [EH_REF],
    agentsRoot: join(ROOT, "agents"),
    ...(options.deps ?? {}),
  } as unknown as ToolPackageDeps;
  return { deps, harness, calls: fake.calls, unmount: fake.unmount, browser, sandbox, ehFetchOptions, conversationId, kernel };
}

async function execTool(
  fixture: Fixture,
  name: "browser" | "slang_lookup" | "search" | "x_search",
  args: Record<string, unknown>,
  jobId: string,
  withKernel = false,
): Promise<SubagentToolResult> {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "research");
  const kernelOptions = (fixture.deps as { researchKernelOptions?: ResearchKernelOptions }).researchKernelOptions;
  const { tools } = createResearchSubagentTools({
    deps: fixture.deps,
    specs: bundle.tools,
    conversationId: fixture.conversationId,
    jobId,
    visibleTools: RESEARCH_SUBAGENT_TOOL_NAMES,
    ...(withKernel && kernelOptions ? { kernelOptions } : {}),
  });
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`工具 ${name} 未装配`);
  const ctx: SubagentToolContext = { signal: new AbortController().signal, step: 1 };
  return tool.execute(args, ctx);
}

const ctx = () => ({ abortSignal: new AbortController().signal }) as never;

function text(result: unknown): string {
  const output = (result as { output?: Array<{ type: string; text?: string }> })?.output ?? [];
  return output.map((item) => item.text ?? "").join("");
}

// =====================================================================================
// 0. agents/research 装配包、通道探测与派单 Schema
// =====================================================================================

test("agents/research：loadAgentBundle 精确装配 5 个领域工具（search / x_search / bili_search / browser / slang_lookup），零 sandbox_* 与五件套重名声明（Review Focus #5）；派单 Schema 精确等于 Spec §2.2", () => {
  const bundle = loadAgentBundle(join(ROOT, "agents"), "research");
  assert.ok(bundle.systemPrompt.length > 0);
  assert.deepEqual(
    bundle.tools.map((tool) => tool.name).sort(),
    ["bili_search", "browser", "search", "slang_lookup", "x_search"],
    "调研收拢 3 条检索 + 浏览器 + 可选热梗百科；标准五件套由 runCleanSubagent 基座挂载，不在 tools.json",
  );
  assert.deepEqual([...RESEARCH_SUBAGENT_TOOL_NAMES].sort(), bundle.tools.map((tool) => tool.name).sort());
  for (const name of ["read", "write", "edit", "grep", "bash", "sandbox_import", "sandbox_exec", "sandbox_read", "sandbox_write", "sandbox_edit", "sandbox_grep", "sandbox_export"]) {
    assert.equal(bundle.tools.some((tool) => tool.name === name), false, `agents/research/tools.json 不得声明 ${name}`);
  }
  for (const tool of bundle.tools) {
    assert.equal(tool.parameters.type, "object", `${tool.name} 的 parameters 必须是对象 Schema`);
    assert.ok(tool.description.length > 0);
  }
  assert.match(bundle.systemPrompt, /`grep` \/ `read`/);
  assert.match(bundle.systemPrompt, /`write` \/ `edit` \/ `bash`/);
  assert.doesNotMatch(bundle.systemPrompt, /sandbox_(read|grep)/);
});

test("probeResearchChannels：按配置现探通道；可见工具 = 已配置通道，未配置的重机器不出现在工具面", () => {
  const fixture = makeFixture();
  const full = probeResearchChannels(fixture.deps, fixture.conversationId);
  assert.deepEqual(full, { search: true, xSearch: true, biliSearch: true, browser: true, slang: true });
  assert.deepEqual(
    researchToolNamesOf(full).sort(),
    ["bili_search", "browser", "search", "slang_lookup", "x_search"],
  );

  const bare = probeResearchChannels({ prompts: fixture.deps.prompts, mediaRoot: WORK } as unknown as ToolPackageDeps, "c");
  assert.deepEqual(bare, {
    search: false,
    xSearch: false,
    biliSearch: false,
    browser: false,
    browserReason: "unavailable",
    slang: false,
  });
  assert.deepEqual(researchToolNamesOf(bare), [], "零配置时工具面为空");
  // 只配了 SANDBOX_URL / sandboxClient、没有任何检索 / 浏览器 / 百科通道：派单层「至少一条调研通道可用」判定不得放行空调研
  const onlySandbox = probeResearchChannels({ ...fixture.deps, searchKey: undefined, geminiSearch: undefined, browserClient: undefined, browserEnabled: () => false, slangLookup: undefined } as never, "c");
  assert.deepEqual(researchToolNamesOf(onlySandbox), [], "仅沙盒可用不算调研通道");
  assert.equal(onlySandbox.search || onlySandbox.xSearch || onlySandbox.biliSearch || onlySandbox.browser || onlySandbox.slang, false);

  const cnOnly = probeResearchChannels(
    { prompts: fixture.deps.prompts, searchKey: "k", browserClient: fixture.browser.client, browserModel: BROWSER_REF, models: fixture.deps.models, browserEnabled: () => false } as never,
    "c",
  );
  assert.deepEqual(cnOnly, { search: true, xSearch: false, biliSearch: true, browser: false, browserReason: "disabled", slang: false });
  assert.deepEqual(researchToolNamesOf(cnOnly).sort(), ["bili_search", "search"]);

  // 浏览器模型未挂载 → browser 不可见且给出 model_missing 原因
  const noModel = probeResearchChannels(
    { prompts: fixture.deps.prompts, browserClient: fixture.browser.client, browserModel: BROWSER_REF, models: { getModel: () => undefined } } as never,
    "c",
  );
  assert.equal(noModel.browser, false);
  assert.equal(noModel.browserReason, "model_missing");
});

test("slang_lookup 只读复用：每 job 3 次上限机械生效（合成会话 id 隔离额度），缺口事件按真实会话 + jobId 归一后接回宿主 onSlangLookupGap", async () => {
  const fixture = makeFixture();
  const jobId = "job-slang-1";
  let lookups = 0;
  (fixture.deps as { slangLookup: unknown }).slangLookup = async () => {
    lookups += 1;
    return { hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: ["a"], degraded: false };
  };
  const gaps: Array<{ conversationId: string; round: unknown }> = [];
  (fixture.deps as { onSlangLookupGap: unknown }).onSlangLookupGap = (event: { conversationId: string; round: unknown }) => {
    gaps.push({ conversationId: event.conversationId, round: event.round });
  };
  for (let i = 0; i < 3; i += 1) {
    const r = await execTool(fixture, "slang_lookup", { query: "鸡你太美" }, jobId);
    assert.equal(r.isError, undefined, `第 ${i + 1} 次应成功`);
    assert.match(r.text, /热梗百科未直接闭环/);
    assert.equal(r.verifiedUrls, undefined);
  }
  const fourth = await execTool(fixture, "slang_lookup", { query: "鸡你太美" }, jobId);
  assert.equal(fourth.isError, true);
  assert.match(fourth.text, /这一轮已经查过 3 次热梗/);
  assert.equal(lookups, 3);
  // 换 job 额度独立
  const next = await execTool(fixture, "slang_lookup", { query: "鸡你太美" }, "job-slang-2");
  assert.equal(next.isError, undefined);
  assert.equal(lookups, 4);
  // 缺口事件（matchLevel none）真实触发宿主回调：conversationId 归一为真实会话（不是 research:<conv>:<job> 合成 id），round = jobId
  assert.deepEqual(gaps, [
    { conversationId: fixture.conversationId, round: jobId },
    { conversationId: fixture.conversationId, round: jobId },
    { conversationId: fixture.conversationId, round: jobId },
    { conversationId: fixture.conversationId, round: "job-slang-2" },
  ]);
});

test("热梗反哺闭环（F-7a56249313d7）：调研子代理内 slang_lookup 未命中 → search 成功，onSlangLookupGap 与 onSearchSuccess 同会话同轮真实触发", async () => {
  const fixture = makeFixture();
  const jobId = "job-feedback-1";
  let lookups = 0;
  (fixture.deps as { slangLookup: unknown }).slangLookup = async () => {
    lookups += 1;
    return { hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: ["鸡你太美 梗"], degraded: false };
  };
  const gaps: Array<{ conversationId: string; round: unknown }> = [];
  const successes: Array<{ conversationId: string; round: unknown; query: string; urls: string[] }> = [];
  (fixture.deps as { onSlangLookupGap: unknown }).onSlangLookupGap = (event: { conversationId: string; round: unknown }) => {
    gaps.push({ conversationId: event.conversationId, round: event.round });
  };
  (fixture.deps as { onSearchSuccess: unknown }).onSearchSuccess = (event: { conversationId: string; round: unknown; query: string; results: Array<{ url: string }> }) => {
    successes.push({ conversationId: event.conversationId, round: event.round, query: event.query, urls: event.results.map((r) => r.url) });
  };

  const miss = await execTool(fixture, "slang_lookup", { query: "鸡你太美" }, jobId);
  assert.equal(miss.isError, undefined);
  assert.equal(lookups, 1);
  const found = await execTool(fixture, "search", { query: "鸡你太美 梗 出处", scope: "cn" }, jobId, true);
  assert.equal(found.isError, undefined, `search 应成功：${found.text}`);

  assert.equal(gaps.length, 1, "slang_lookup 未闭环应触发一次 onSlangLookupGap");
  assert.equal(successes.length, 1, "search 成功应触发一次 onSearchSuccess");
  // 两侧事件的 conversationId / round 完全一致（真实会话 + jobId）——宿主 SlangFeedbackTracker 的「同会话同轮」关联条件成立
  assert.equal(gaps[0]!.conversationId, fixture.conversationId);
  assert.equal(successes[0]!.conversationId, fixture.conversationId);
  assert.equal(gaps[0]!.conversationId, successes[0]!.conversationId, "缺口与搜索成功的 conversationId 必须一致");
  assert.equal(gaps[0]!.round, jobId);
  assert.equal(successes[0]!.round, jobId);
  assert.ok(Object.is(gaps[0]!.round, successes[0]!.round), "round 按 Object.is 相等");
  assert.equal(successes[0]!.query, "鸡你太美 梗 出处");
  assert.deepEqual(successes[0]!.urls, [SEARCH_URL, "https://openai.com/index/gpt-5/"]);

  // 换一个 job：search 的 round 跟着 jobId 变，不会把上个 job 的缺口与这个 job 的搜索成功串起来
  await execTool(fixture, "search", { query: "鸡你太美 梗 出处 二", scope: "cn" }, "job-feedback-2", true);
  assert.equal(successes[1]!.round, "job-feedback-2");
  assert.notEqual(gaps[0]!.round, successes[1]!.round);
});

test("调研子代理纵深防御（F-8ad6c6386e48）：browser startUrl 命中 EH 域名直接拒绝且客户端零调用；search / browser 返回里的 EH 链接绝不进 verifiedUrls", async () => {
  // 1. browser.startUrl 命中 EH 域名（画廊 / 阅读页 / 收藏页 / 方括号包裹）→ browser_eh_blocked，零客户端动作、零 runId、不消耗额度
  const fixture = makeFixture({ loopBrowser: true, replies: { browser: [browserText("ok")] } });
  for (const startUrl of [EH_GALLERY_URL, EH_READER_URL, "https://exhentai.org/favorites.php", `  [${EH_GALLERY_URL}]  `]) {
    const r = await execTool(fixture, "browser", { task: "打开看看", startUrl }, "job-eh-browser");
    assert.equal(r.isError, true, `${startUrl} 应被拒`);
    assert.equal(r.text, MESSAGES["browser_eh_blocked"]);
    assert.equal(r.verifiedUrls, undefined);
  }
  assert.deepEqual(fixture.browser.actions, [], "EH 站点绝不进普通浏览器客户端");
  assert.equal(fixture.browser.closedRunIds.length, 0, "被拒不起 runId");
  // 被拒不消耗 browserMaxPerRound=2 的额度：同 job 两次正常调用仍可用
  const ok = await execTool(fixture, "browser", { task: "正常任务", startUrl: SEARCH_URL }, "job-eh-browser");
  assert.equal(ok.isError, undefined);
  assert.equal(isBrowserBusy(), false, "finally 必释放全局锁");

  // 2. search 来源行里混进 EH 域名链接 → verifiedUrls 过滤掉它，普通链接照收
  const ehSearch = makeFixture({
    deps: {
      researchKernelOptions: {
        ...kernelStubs(),
        searchFetch: (async () =>
          jsonResponse({
            results: [
              { url: EH_GALLERY_URL, title: "EH 画廊页", summary: "摘要", snippet: "片段" },
              { url: SEARCH_URL, title: "OpenAI 官网", summary: "摘要", snippet: "片段" },
            ],
          })) as never,
      } as never,
    } as never,
  });
  const searched = await execTool(ehSearch, "search", { query: "某个本子", scope: "cn" }, "job-eh-search", true);
  assert.equal(searched.isError, undefined);
  assert.match(searched.text, /e-hentai\.org\/g\/12345\/abcdef0123\//, "EH 链接对模型可见（只是资料）");
  assert.deepEqual(searched.verifiedUrls, [SEARCH_URL], "verifiedUrls 只收普通链接，EH 域名一律过滤");

  // 3. browser 的 verifiedFinalUrls 里混进 EH 域名（侧车最终停留页被重定向到 EH）→ 同样过滤
  const ehBrowser = makeFixture({
    browser: {
      action: (req) => ({
        ok: true,
        action: req.action,
        finalUrl: String(req.url).includes("example.com") ? EH_GALLERY_URL : "https://example.com/landing/9",
        title: "Landing",
        contentKind: "markdown",
        content: "# 正文",
      }),
    },
    replies: { browser: [browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/away" } }]), browserText("ok")] },
  });
  const browsed = await execTool(ehBrowser, "browser", { task: "打开一个会被重定向的页", startUrl: "https://example.com/away" }, "job-eh-browser-2");
  assert.equal(browsed.isError, undefined, browsed.text);
  assert.deepEqual(
    browsed.verifiedUrls?.filter((u) => u.includes("hentai")),
    [],
    `browser verifiedUrls 不得含 EH 链接：${JSON.stringify(browsed.verifiedUrls)}`,
  );
});

// =====================================================================================
// 2. 浏览器全局单飞锁 / finally 清场 / 按 jobId 限额
// =====================================================================================

test("浏览器全局单飞锁：锁被占 → browser_busy，不消耗 jobId 额度、不起 runId、不 close；释放后同一 job 可用", async () => {
  const fixture = makeFixture({ loopBrowser: true, replies: { browser: [browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/a" } }]), browserText("ok")] } });
  const release = tryAcquireBrowserLock();
  assert.ok(release, "前置：锁空闲可占");
  try {
    const busy = await execTool(fixture, "browser", { task: "任务一" }, "job-lock-1");
    assert.equal(busy.isError, true);
    assert.equal(busy.text, MESSAGES["browser_busy"]);
    assert.equal(busy.verifiedUrls, undefined);
    assert.equal(fixture.browser.closedRunIds.length, 0, "锁被占时没起 runId，不该 close");
    assert.equal(fixture.browser.actions.length, 0);
  } finally {
    release();
  }

  const ok = await execTool(fixture, "browser", { task: "任务一" }, "job-lock-1");
  assert.equal(ok.isError, undefined);
  assert.match(ok.text, /ok/);
  assert.deepEqual(ok.verifiedUrls, ["https://example.com/landing/1"]);
  assert.equal(fixture.browser.closedRunIds.length, 1);
  assert.equal(isBrowserBusy(), false);

  // browserMaxPerRound=2：被拒那次没消耗额度，所以同 job 第 2 次仍可用，第 3 次才 limit_reached
  const second = await execTool(fixture, "browser", { task: "任务二" }, "job-lock-1");
  assert.equal(second.isError, undefined);
  const third = await execTool(fixture, "browser", { task: "任务三" }, "job-lock-1");
  assert.equal(third.isError, true);
  assert.equal(third.text, MESSAGES["browser_limit_reached"]);
  assert.equal(fixture.browser.closedRunIds.length, 2, "限额拒绝发生在起 runId 之前，不 close");
  assert.equal(fixture.browser.actions.length, 2);
});

test("browserMaxPerRound 按 jobId 限额且 finally 必先 close 再释放锁；close 自身抛错不影响已出结果并记 client_close_failed 告警", async () => {
  const normal = makeFixture({ loopBrowser: true, replies: { browser: [browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/a" } }]), browserText("ok")] } });
  const r1 = await execTool(normal, "browser", { task: "一" }, "job-limit-a");
  const r2 = await execTool(normal, "browser", { task: "二" }, "job-limit-a");
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  const r3 = await execTool(normal, "browser", { task: "三" }, "job-limit-a");
  assert.equal(r3.isError, true);
  assert.equal(r3.text, MESSAGES["browser_limit_reached"]);
  assert.equal(normal.browser.closedRunIds.length, 2);
  assert.deepEqual(normal.browser.lockHeldDuringClose, [true, true], "close 必须在释放全局锁之前完成");
  assert.equal(isBrowserBusy(), false);
  // 不同 jobId 额度独立
  const other = await execTool(normal, "browser", { task: "另一个 job" }, "job-limit-b");
  assert.equal(other.isError, undefined);
  assert.equal(normal.browser.closedRunIds.length, 3);

  // close 抛错：结果照常、告警入回执、锁仍释放
  const boom = makeFixture({
    loopBrowser: true,
    browser: { closeError: true },
    replies: { browser: [browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/a" } }]), browserText("ok")] },
  });
  const r = await execTool(boom, "browser", { task: "close 会炸" }, "job-close-boom");
  assert.equal(r.isError, undefined);
  assert.match(r.text, /client_close_failed/);
  assert.deepEqual(r.verifiedUrls, ["https://example.com/landing/1"]);
  assert.equal(boom.browser.closedRunIds.length, 1);
  assert.equal(isBrowserBusy(), false);
});

test("browser 子代理抛错路径：finally 仍 close + 释放锁，回执 isError 且零 verifiedUrls；热开关关闭 → browser_disabled 且不起 runId", async () => {
  const fixture = makeFixture({
    loopBrowser: true,
    browser: { action: async () => { throw new Error("driver_failed_to_start"); } },
    replies: { browser: [browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/a" } }]), browserText("ok")] },
  });
  const r = await execTool(fixture, "browser", { task: "会炸" }, "job-crash");
  assert.equal(r.isError, true);
  assert.match(r.text, /driver_failed_to_start/);
  assert.equal(r.verifiedUrls, undefined);
  assert.equal(fixture.browser.closedRunIds.length, 1, "抛错路径同样以 runId 清场");
  assert.equal(isBrowserBusy(), false);

  const badUrl = await execTool(fixture, "browser", { task: "坏网址", startUrl: "http://127.0.0.1:8317/x" }, "job-crash");
  assert.equal(badUrl.isError, true);
  assert.equal(badUrl.text, MESSAGES["browser_url_bad"]);
  assert.equal(fixture.browser.closedRunIds.length, 1, "参数校验先于起 runId");

  (fixture.deps as { browserEnabled: unknown }).browserEnabled = () => false;
  const disabled = await execTool(fixture, "browser", { task: "已关" }, "job-crash");
  assert.equal(disabled.isError, true);
  assert.equal(disabled.text, MESSAGES["browser_disabled"]);
  assert.equal(fixture.browser.closedRunIds.length, 1);
  assert.equal(isBrowserBusy(), false);
});

test("search / x_search 内核：未注入内核级代理桩时回退读 deps.xSearchProxy（与主鱼工具同口径），x_search 的固定时钟回退读 deps.now", async () => {
  // 1. 代理回退：deps.xSearchProxy 给一个非法代理 → 两条分支都必须在请求前拒绝，而不是静默走默认 7897 / 直连
  const badProxy = makeFixture({ deps: { xSearchProxy: "socks5://127.0.0.1:7897" } });
  const noProxyStubs = { ...badProxy.kernel, xSearchProxyFetch: undefined, xSearchProxyUrl: undefined, searchFetch: undefined, searchRedirectFetch: undefined, searchProxyUrl: undefined } as ResearchKernelOptions;
  const bundle = loadAgentBundle(join(ROOT, "agents"), "research");
  const make = (kernelOptions: ResearchKernelOptions, deps: ToolPackageDeps) =>
    createResearchSubagentTools({ deps: deps as never, specs: bundle.tools, conversationId: "conv-research-1", jobId: `job-proxy-${Math.random()}`, visibleTools: RESEARCH_SUBAGENT_TOOL_NAMES, kernelOptions });
  const direct = make(noProxyStubs, badProxy.deps as unknown as ToolPackageDeps);
  const xSearch = direct.tools.find((t) => t.name === "x_search")!;
  const rejected = await xSearch.execute({ query: "https://x.com/elonmusk/status/1700000000000000001" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(rejected.isError, true, "x_search 直拉分支必须在请求前拒绝");
  assert.match(rejected.text, /代理地址不合法/, "拒绝原因来自 deps.xSearchProxy 的非法代理校验（证明读到了 deps.xSearchProxy）");
  // 2. 固定时钟回退：deps.now 必须进入关键词分支的 after: 日期（修复前 kernel.now 缺省就落回 Date.now，测试日期不可控）
  const FIXED_NOW = Date.UTC(2026, 2, 8, 0, 0, 0); // 2026-03-08 08:00 (UTC+8)
  const bodies: string[] = [];
  const clockFixture = makeFixture({ deps: { now: () => FIXED_NOW } as Partial<ToolPackageDeps> });
  const clockTools = make({
    ...clockFixture.kernel,
    xSearchProxyFetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return jsonResponse({ candidates: [{ content: { parts: [{ text: "没有相关推文" }], role: "model" } }] });
    }) as never,
  }, clockFixture.deps as unknown as ToolPackageDeps);
  const xSearchClock = clockTools.tools.find((t) => t.name === "x_search")!;
  const out = await xSearchClock.execute({ query: "GPT-5 发布", days: 7 }, { signal: new AbortController().signal, step: 1 });
  assert.equal(out.isError, undefined, `关键词分支应正常返回：${out.text}`);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0]!.includes("2026-03-01"), `时间窗口下界应按 deps.now（2026-03-08）减 7 天算：${bodies[0]!.slice(0, 300)}`);
  assert.ok(!/20\d\d-\d\d-\d\d 之后/.test(bodies[0]!.replace("2026-03-01 之后", "")), "不得出现其它（真实当前）日期");
});

test("嵌套 browser：abort / 超时分支也归集已消耗 usage，且用量按实际命中模型（含兜底）记录 provider/model", async () => {
  const FALLBACK = { provider: "mock-browser", modelId: "browser-fb" };
  const bundle = loadAgentBundle(join(ROOT, "agents"), "research");
  // 1. 兜底模型接管：主模型 stopReason=error → 兜底出总结；用量必须记兜底的 provider/model，而不是主模型
  const fx = makeFixture({
    loopBrowser: true,
    mount: [FALLBACK],
    deps: { browserFallbacks: [FALLBACK] } as Partial<ToolPackageDeps>,
    replies: { browser: [
      asst(BROWSER_REF.provider, BROWSER_REF.modelId, [{ type: "text", text: "upstream boom" }], "error", usage(10, 1)),
      asst(FALLBACK.provider, FALLBACK.modelId, [{ type: "text", text: "兜底总结" }], "stop", usage(100, 20)),
    ] },
  });
  const okTools = createResearchSubagentTools({ deps: fx.deps as never, specs: bundle.tools, conversationId: fx.conversationId, jobId: "job-fb-ok", visibleTools: ["browser"] });
  const browserOk = okTools.tools.find((t) => t.name === "browser")!;
  const okOut = await browserOk.execute({ task: "一" }, { signal: new AbortController().signal, step: 1 });
  assert.equal(okOut.isError, undefined, `兜底接管后应正常返回：${okOut.text}`);
  assert.equal(okTools.tracker.browserUsage.length, 1);
  assert.deepEqual(
    { provider: okTools.tracker.browserUsage[0]!.provider, model: okTools.tracker.browserUsage[0]!.model },
    { provider: FALLBACK.provider, model: FALLBACK.modelId },
    "用量按实际出结论的兜底模型记录",
  );
  // 2. abort 分支：浏览器子代理 LLM 调用在途中外部取消 → 修复前该次用量不进 browserUsage（账本漏记）
  const abortFx = makeFixture({
    loopBrowser: true,
    replies: { browser: [({ signal }: { signal?: AbortSignal }) => new Promise<AssistantMessage>((resolve) => {
      // 调用在途（用量已消耗）时被取消：模拟超时 / cancel 落在浏览器子代理运行期间
      signal?.addEventListener("abort", () => resolve(asst(BROWSER_REF.provider, BROWSER_REF.modelId, [], "aborted", usage(77, 7))));
      setTimeout(() => resolve(asst(BROWSER_REF.provider, BROWSER_REF.modelId, [{ type: "text" }], "stop", usage(1, 1))), 3_000);
    })] },
  });
  const abortTools = createResearchSubagentTools({ deps: abortFx.deps as never, specs: bundle.tools, conversationId: abortFx.conversationId, jobId: "job-fb-abort", visibleTools: ["browser"] });
  const browserAbort = abortTools.tools.find((t) => t.name === "browser")!;
  const ctrl = new AbortController();
  const pending = browserAbort.execute({ task: "二" }, { signal: ctrl.signal, step: 1 });
  // 等嵌套代理真正跑起来（LLM 调用在途）再取消
  await waitFor(() => abortFx.calls.some((c) => c.agent === "browser"), "浏览器 LLM 调用已发出");
  ctrl.abort(new Error("job cancelled"));
  await assert.rejects(() => pending, /cancel|中止|abort/i);
  assert.equal(abortTools.tracker.browserUsage.length, 1, "abort 分支也必须归集已消耗的用量");
  assert.equal(abortTools.tracker.browserUsage[0]!.input, 77, "在途那次的 input 用量不丢");
  assert.equal(abortTools.tracker.browserUsage[0]!.output, 7);
  assert.equal(isBrowserBusy(), false, "finally 仍释放全局锁");
  assert.equal(abortFx.browser.closedRunIds.length, 1, "finally 仍 close");
});

// =====================================================================================
// 3. dispatch_research 派单入口
// =====================================================================================

test("嵌套 browser 的 EH 域名围栏贯穿整个会话（F-6ea8e728d1ef）：后续 navigate 到 EH 在执行前被拒（零侧车动作）；click / 重定向落进 EH 就地阻断（页面不进沙盒、不核验、就地收口）", async () => {
  const browserCallsOf = (fixture: Fixture) => fixture.calls.filter((c) => c.agent === "browser");

  // A. navigate 到 EH（大写域名）：执行前拦下——不发给侧车、不计步；模型收到 url_blocked 错误观测后自行收尾
  const nav = makeFixture({
    replies: {
      browser: [
        browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "HTTPS://E-HENTAI.ORG/g/12345/abcdef0123/" } }]),
        browserText("ok"),
      ],
    },
  });
  const r1 = await execTool(nav, "browser", { task: "打开那个站点看看" }, "job-eh-nav");
  assert.equal(r1.isError, undefined, r1.text);
  assert.deepEqual(nav.browser.actions, [], "EH 网址绝不发给侧车");
  assert.equal(browserCallsOf(nav).length, 2, "模型拿到错误观测后照常收尾");
  const navObserved = toolResultsOf(browserCallsOf(nav)[1]!.messages);
  assert.deepEqual(navObserved.map((o) => [o.toolName, o.isError, o.text]), [["navigate", true, "url_blocked: 目标网址在禁止访问的域名名单内，已阻断"]]);
  assert.match(r1.text, /url_blocked/);
  assert.equal(r1.verifiedUrls, undefined);
  assert.equal(isBrowserBusy(), false, "finally 必释放全局锁");

  // B. click 落进 EH：动作已发给侧车（停在了 EH 页），就地阻断——该页不进沙盒、不进核验清单，嵌套代理就地收口
  const click = makeFixture({
    browser: {
      action: (req) => ({
        ok: true,
        action: req.action,
        finalUrl: req.action === "click" ? EH_GALLERY_URL : "https://example.com/landing/1",
        title: req.action === "click" ? "EH PAGE" : "Landing",
        contentKind: "markdown",
        content: req.action === "click" ? "# EH PAGE SECRET" : "# Landing 1",
      }),
    },
    replies: {
      browser: [
        browserToolCalls([{ id: "b1", name: "navigate", arguments: { url: "https://example.com/away" } }]),
        browserToolCalls([{ id: "b2", name: "click", arguments: { selector: "#next" } }]),
        browserText("ok"),
      ],
    },
  });
  const r2 = await execTool(click, "browser", { task: "点进去看看" }, "job-eh-click");
  assert.equal(r2.isError, undefined, r2.text);
  assert.deepEqual(click.browser.actions.map((a) => a.action), ["navigate", "click"], "click 落进 EH 后不再有任何后续侧车动作");
  assert.equal(browserCallsOf(click).length, 2, "阻断后就地收口，不再发第 3 次浏览器 LLM");
  assert.match(r2.text, /url_blocked/);
  assert.match(r2.text, /\(已中止\/未完全结束\)/);
  assert.deepEqual(r2.verifiedUrls, ["https://example.com/landing/1"], "只有阻断前那一步的停留网址被核验，EH 绝不进入");
  const browserDir = join(WORK, ".chat-sandbox", "qq_group_1", "browser");
  const diskChunks: string[] = [];
  if (existsSync(browserDir)) {
    for (const run of readdirSync(browserDir)) {
      const runDir = join(browserDir, run);
      for (const f of readdirSync(runDir)) {
        if (f.endsWith(".md") || f.endsWith(".txt")) diskChunks.push(readFileSync(join(runDir, f), "utf8"));
      }
    }
  }
  const sandboxText = [...click.sandbox.files.values(), ...diskChunks].join("\n");
  assert.match(sandboxText, /Landing 1/, "阻断前的页面照常落沙盒");
  assert.doesNotMatch(sandboxText, /EH PAGE SECRET/, "落进 EH 的页面内容绝不进沙盒");
  assert.equal(isBrowserBusy(), false, "finally 必释放全局锁");
});

