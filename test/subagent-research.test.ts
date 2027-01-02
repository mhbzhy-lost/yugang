/**
 * test/subagent-research.test.ts —— Wave 3 Task 7：全网调研 Agent（research）
 *
 * 覆盖 Plan Review Focus #4：
 *  - 检索闭环：search / x_search / bili_search 三条腿复用主鱼同一份纯内核，额度按 jobId 生效；
 *  - seen-links 严格白名单：仅 search / x_search / bili_search 结构化来源 URL 进入 outcome.verifiedUrls；
 *    五件套观测内容与总结正文里的未核验 URL 绝不进入；EH 域名链接一律过滤；
 *  - 通道探测与工具面裁剪：未配置的重机器不出现在工具面；仅沙盒可用不算调研通道；
 *  - 热梗反哺闭环（F-7a56249313d7）：slang_lookup 缺口与 search 成功按真实会话 + jobId 归一。
 *
 * 2026-12-29 瘦身：worker 装配层从未挂载嵌套 browser 工具，浏览器用例与脚手架随 src/subagents/research/tools.ts 一并删除。
 *
 * 全程零网络：search / x_search / bili_search 经 kernelOptions 注入桩。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import { loadAgentToolSpecs, loadPrompts } from "../src/prompt/index.ts";
import { DEFAULT_BILI_FILTERS } from "../src/external/bili-client.ts";
import type { EhHttpFetch, EhHttpFetchOptions } from "../src/tools/eh_browse/eh-http.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import type { SubagentToolContext, SubagentToolResult } from "../src/subagents/types.ts";

import { allToolMessages } from "./support/tool-messages.ts";
import { RESEARCH_SUBAGENT_TOOL_NAMES, createResearchSubagentTools, probeResearchChannels, researchToolNamesOf, type ResearchKernelOptions } from "../src/subagents/research/tools.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-subagent-research-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const prompts = loadPrompts(join(ROOT, "prompt"));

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

const RESEARCH_REF = { provider: "mock-research", modelId: "research-m1" };
/** EH 管家模型（dispatch_research 的 mode: eh 分支；与 research 共用一个 streamSimple，按 model.id 路由）。 */
const EH_REF = { provider: "mock-eh", modelId: "eh-m1" };

interface StreamCall {
  agent: "research" | "eh";
  model: { id: string; provider: string };
  systemPrompt?: string;
  messages: Message[];
  tools?: Array<{ name: string }>;
}

type Reply =
  | AssistantMessage
  | ((call: { index: number; messages: Message[]; signal?: AbortSignal }) => Promise<AssistantMessage> | AssistantMessage);

type AgentReplies = { research?: Reply[]; eh?: Reply[] };

function makeFakeModels(replies: AgentReplies, settings: { mount?: ReadonlyArray<{ provider: string; modelId: string }> } = {}) {
  const calls: StreamCall[] = [];
  const counters: Record<StreamCall["agent"], number> = { research: 0, eh: 0 };
  const mounted = new Set([`${RESEARCH_REF.provider}/${RESEARCH_REF.modelId}`, `${EH_REF.provider}/${EH_REF.modelId}`, ...(settings.mount ?? []).map((ref) => `${ref.provider}/${ref.modelId}`)]);
  const models = {
    getModel: (provider: string, modelId: string) =>
      mounted.has(`${provider}/${modelId}`) ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    unmount: (ref: { provider: string; modelId: string }) => mounted.delete(`${ref.provider}/${ref.modelId}`),
    streamSimple: (model: { id: string; provider: string }, context: StreamCall, options?: { signal?: AbortSignal }) => {
      const agent: StreamCall["agent"] = model.id === RESEARCH_REF.modelId ? "research" : "eh";
      const index = counters[agent]++;
      calls.push({ agent, model, systemPrompt: context.systemPrompt, messages: context.messages, tools: context.tools });
      return {
        result: async () => {
          const queue = replies[agent] ?? [];
          const reply = queue[index];
          if (!reply) throw new Error(`unexpected extra ${agent} LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, messages: context.messages, signal: options?.signal }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls, unmount: models.unmount };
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
  calls: StreamCall[];
  unmount(ref: { provider: string; modelId: string }): void;
  /** EH 内核桩收到的抓取请求（html / image 模式）。 */
  ehFetchOptions: EhHttpFetchOptions[];
  conversationId: string;
  kernel: ReturnType<typeof kernelStubs>;
}

function makeFixture(options: {
  replies?: AgentReplies;
  deps?: Partial<ToolPackageDeps>;
  /** 额外挂载的模型。 */
  mount?: ReadonlyArray<{ provider: string; modelId: string }>;
} = {}): Fixture {
  const fake = makeFakeModels(options.replies ?? {}, { ...(options.mount ? { mount: options.mount } : {}) });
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
    sessionScopeOf: () => ({ chatKey: "qq:group:1", persona: "爱莉希雅" }),
    chatKeyOf: () => "qq:group:1",
    triggerOf: () => ({ messageId: 5001, mentionsBot: true, userId: 10001 }),
    slangEnabled: () => true,
    slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, suggestedSearchQueries: [], degraded: false }),
    researchChainOf: () => [RESEARCH_REF],
    researchKernelOptions: kernel,
    ehFetch,
    ehChainOf: () => [EH_REF],
    agentsRoot: join(ROOT, "agents"),
    ...(options.deps ?? {}),
  } as unknown as ToolPackageDeps;
  return { deps, calls: fake.calls, unmount: fake.unmount, ehFetchOptions, conversationId, kernel };
}

async function execTool(
  fixture: Fixture,
  name: "slang_lookup" | "search" | "x_search" | "bili_search",
  args: Record<string, unknown>,
  jobId: string,
  withKernel = false,
): Promise<SubagentToolResult> {
  const specs = loadAgentToolSpecs(join(ROOT, "agents"), "pi-worker/research-tools.json");
  const kernelOptions = (fixture.deps as { researchKernelOptions?: ResearchKernelOptions }).researchKernelOptions;
  const { tools } = createResearchSubagentTools({
    deps: fixture.deps,
    specs,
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

// =====================================================================================
// 0. agents/research 装配包、通道探测与派单 Schema
// =====================================================================================

test("agents/pi-worker/research-tools.json：精确装配 4 个领域工具（search / x_search / bili_search / slang_lookup），零 sandbox_* 与五件套重名声明", () => {
  const tools = loadAgentToolSpecs(join(ROOT, "agents"), "pi-worker/research-tools.json");
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["bili_search", "search", "slang_lookup", "x_search"],
    "调研收拢 3 条检索 + 可选热梗百科；标准五件套由 runCleanSubagent 基座挂载，不在 tools.json",
  );
  assert.deepEqual([...RESEARCH_SUBAGENT_TOOL_NAMES].sort(), tools.map((tool) => tool.name).sort());
  for (const name of ["read", "write", "edit", "grep", "bash", "sandbox_import", "sandbox_exec", "sandbox_read", "sandbox_write", "sandbox_edit", "sandbox_grep", "sandbox_export"]) {
    assert.equal(tools.some((tool) => tool.name === name), false, `agents/worker/research-tools.json 不得声明 ${name}`);
  }
  for (const tool of tools) {
    assert.equal(tool.parameters.type, "object", `${tool.name} 的 parameters 必须是对象 Schema`);
    assert.ok(tool.description.length > 0);
  }
});

test("probeResearchChannels：按配置现探通道；可见工具 = 已配置通道，未配置的重机器不出现在工具面", () => {
  const fixture = makeFixture();
  const full = probeResearchChannels(fixture.deps, fixture.conversationId);
  assert.deepEqual(full, { search: true, xSearch: true, biliSearch: true, slang: true });
  assert.deepEqual(
    researchToolNamesOf(full).sort(),
    ["bili_search", "search", "slang_lookup", "x_search"],
  );

  const bare = probeResearchChannels({ prompts: fixture.deps.prompts, mediaRoot: WORK } as unknown as ToolPackageDeps, "c");
  assert.deepEqual(bare, {
    search: false,
    xSearch: false,
    biliSearch: false,
    slang: false,
  });
  assert.deepEqual(researchToolNamesOf(bare), [], "零配置时工具面为空");
  // 只配了 SANDBOX_URL / sandboxClient、没有任何检索 / 百科通道：派单层「至少一条调研通道可用」判定不得放行空调研
  const onlySandbox = probeResearchChannels({ ...fixture.deps, searchKey: undefined, geminiSearch: undefined, slangLookup: undefined } as never, "c");
  assert.deepEqual(researchToolNamesOf(onlySandbox), [], "仅沙盒可用不算调研通道");
  assert.equal(onlySandbox.search || onlySandbox.xSearch || onlySandbox.biliSearch || onlySandbox.slang, false);

  const cnOnly = probeResearchChannels({ prompts: fixture.deps.prompts, searchKey: "k" } as never, "c");
  assert.deepEqual(cnOnly, { search: true, xSearch: false, biliSearch: true, slang: false });
  assert.deepEqual(researchToolNamesOf(cnOnly).sort(), ["bili_search", "search"]);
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

test("调研子代理纵深防御（F-8ad6c6386e48）：search 返回里的 EH 链接绝不进 verifiedUrls", async () => {
  // search 来源行里混进 EH 域名链接 → verifiedUrls 过滤掉它，普通链接照收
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
});

test("search / x_search 内核：未注入内核级代理桩时回退读 deps.xSearchProxy（与主鱼工具同口径），x_search 的固定时钟回退读 deps.now", async () => {
  // 1. 代理回退：deps.xSearchProxy 给一个非法代理 → 两条分支都必须在请求前拒绝，而不是静默走默认 7897 / 直连
  const badProxy = makeFixture({ deps: { xSearchProxy: "socks5://127.0.0.1:7897" } });
  const noProxyStubs = { ...badProxy.kernel, xSearchProxyFetch: undefined, xSearchProxyUrl: undefined, searchFetch: undefined, searchRedirectFetch: undefined, searchProxyUrl: undefined } as ResearchKernelOptions;
  const specs = loadAgentToolSpecs(join(ROOT, "agents"), "pi-worker/research-tools.json");
  const make = (kernelOptions: ResearchKernelOptions, deps: ToolPackageDeps) =>
    createResearchSubagentTools({ deps: deps as never, specs, conversationId: "conv-research-1", jobId: `job-proxy-${Math.random()}`, visibleTools: RESEARCH_SUBAGENT_TOOL_NAMES, kernelOptions });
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
