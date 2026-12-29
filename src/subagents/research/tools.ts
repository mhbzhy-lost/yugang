/**
 * 调研子代理的内部工具面（Plan Wave 3 Task 7；Spec §2.2 / §3.2）。
 *
 *  - 4 个领域工具：`search` / `x_search` / `bili_search`（三条检索腿，直接复用 Wave 1 Task 4 抽出的纯内核，
 *    scopeKey = jobId，每任务额度锁按 jobId 生效）与可选只读 `slang_lookup`；标准五件套 `read` / `write` /
 *    `edit` / `grep` / `bash` 由 `runCleanSubagent` 基座统一挂载（`src/subagents/sandbox-base.ts`，
 *    作用域 `job:research:<jobId>`）；
 *  - **seen-links 严格防洗白（Review Focus #4）**：只有工具**显式**核验过的 URL 才以 `verifiedUrls` 交给运行器——
 *      • `search` / `x_search` / `bili_search`：对内核输出文本跑 `extractLinks`，与主鱼 `withSeenLinkHarvest` 同口径
 *        （内核已用 `cleanSearchText` 抹掉标题 / 摘要 / 推文正文里内嵌的 URL，输出里只剩结构化来源行；
 *        `bili_search` 内核刻意零 URL，所以天然不贡献任何链接，这里也绝不合成 BV 链接）；
 *      • 五件套 / `slang_lookup`：**永不**上报——页面正文里的链接对模型可见但只是资料，
 *        总结正文里的 URL 同样不入白名单（运行器只收 `verifiedUrls`，绝不从文本正则提取）；
 *      • **EH 域名一律过滤**（2026-12-16 审查修复 F-8ad6c6386e48）：search / x_search 来源行里命中 `isEhDomainUrl`
 *        的链接绝不进 `verifiedUrls`（EH 只能由主鱼以 `mode: "eh"` 派单，普通调研绝不把 EH 链接洗进主鱼 seen-links）。
 *  - **热梗反哺闭环**（2026-12-16 审查修复 F-7a56249313d7）：子代理内 `slang_lookup` 未闭环 → `search` 补查成功时，
 *    宿主的 `SlangFeedbackTracker` 必须能关联两者：缺口事件与搜索成功事件都按真实会话 `input.conversationId` + `round: jobId`
 *    归一后接回宿主回调（slang_lookup 自身的额度状态仍用合成会话 id 隔离，每任务 3 次上限不受影响）。
 *  - 工具失败不向上抛，机械落为 isError 观测（运行器与直调方同一契约），错误文本脱敏后记进 tracker.lastError。
 *
 * 2026-12-29 瘦身：worker 装配层（`src/app/worker-wiring-tools.ts`）从未挂载嵌套 `browser` 工具，该分支连同
 * 浏览器限额 / 单飞锁 / 抓包落盘一并删除；主鱼与 Worker 的浏览器能力仍由 `src/tools/browser/tool.ts` 与
 * `src/worker/blackbox-browser.ts`（`researchBrowserClientOf` 的唯一生产消费方）承担。
 *
 * 本文件零 prompt 文案：说明与 Schema 唯一来自 `agents/research/tools.json`（经 `loadAgentBundle` 装配后传入）。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHttpBrowserClient, type BrowserClient } from "../../browser/client.ts";
import { extractLinks } from "../../egress/seen-links.ts";
import type { BiliFilters } from "../../external/bili-client.ts";
import type { VideoPoolState } from "../../external/video-pool.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { createSlangLookupTool, execSlangLookupKernel } from "../../tools/slang_lookup/tool.ts";
import { execBiliSearchKernel, type BiliSearchPoolAccess } from "../../tools/bili_search/tool.ts";
import type { KernelScope } from "../../tools/kernel-scope.ts";
import { execSearchKernel } from "../../tools/search/tool.ts";
import { execXSearchKernel } from "../../tools/x_search/tool.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import { isEhDomainUrl } from "../eh/url.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "../types.ts";
import { withSubagentMessages } from "../../tools/subagent-messages.ts";

/** 调研子代理的全部内部工具名（与 `agents/research/tools.json` 一一对应）。 */
export const RESEARCH_SUBAGENT_TOOL_NAMES = Object.freeze(["search", "x_search", "bili_search", "slang_lookup"] as const);
export type ResearchSubagentToolName = (typeof RESEARCH_SUBAGENT_TOOL_NAMES)[number];

/** 调研任务沙盒作用域（保留导出供历史兼容）。 */
export function researchSandboxScopeOf(jobId: string): string {
  return `job:research:${jobId}`;
}

/** 通道探测结果：决定工具面裁剪与派单层的「至少一条调研通道可用」判定。 */
export interface ResearchChannels {
  /** `searchKey || geminiSearch`：cn / global 任一就绪即可用，缺的那一半由内核自己回执 noconfig。 */
  readonly search: boolean;
  /** 仅 `geminiSearch`：关键词检索是调研主路径，直拉 / 时间线分支另有 browser 兜底。 */
  readonly xSearch: boolean;
  /** 仅 `searchKey`。 */
  readonly biliSearch: boolean;
  /** 热开关开 + `deps.slangLookup` 已装配。 */
  readonly slang: boolean;
}

const ERROR_TEXT_MAX = 300;

/** 浏览器客户端：优先宿主注入的实例，否则按 browserServerUrl + token 现建 HTTP 客户端（自带 SSRF 守卫与超时）。 */
export function researchBrowserClientOf(deps: ToolPackageDeps): BrowserClient | undefined {
  if (deps.browserClient) return deps.browserClient;
  const baseUrl = deps.browserServerUrl?.trim();
  if (!baseUrl) return undefined;
  const token = deps.browserServerToken?.trim() ?? "";
  return createHttpBrowserClient({ baseUrl, ...(token ? { token } : {}) });
}

/** 按会话现探各通道是否可用（全部同步、零网络）。 */
export function probeResearchChannels(deps: ToolPackageDeps, conversationId: string): ResearchChannels {
  const hasSearchKey = Boolean(deps.searchKey);
  const hasGemini = Boolean(deps.geminiSearch);
  return {
    search: hasSearchKey || hasGemini,
    xSearch: hasGemini,
    biliSearch: hasSearchKey,
    slang: deps.slangEnabled?.() !== false && Boolean(deps.slangLookup),
  };
}

/** 由通道探测裁剪工具面：只装配已就绪的通道；`available` 缺省为全部 4 个。 */
export function researchToolNamesOf(
  channels: ResearchChannels,
  available: readonly ResearchSubagentToolName[] = RESEARCH_SUBAGENT_TOOL_NAMES,
): ResearchSubagentToolName[] {
  const gate: Readonly<Record<ResearchSubagentToolName, boolean>> = {
    search: channels.search,
    x_search: channels.xSearch,
    bili_search: channels.biliSearch,
    slang_lookup: channels.slang,
  };
  return available.filter((name) => gate[name]);
}

/** 任务期内核选项：宿主透传代理 / 搜索桩 / 本群去重表；测试注入桩，生产缺省由内核自取。 */
export interface ResearchKernelOptions {
  searchFetch?: typeof fetch;
  searchRedirectFetch?: typeof fetch;
  searchProxyUrl?: string;
  xSearchProxyFetch?: typeof fetch;
  xSearchProxyUrl?: string;
  /** x_search / bili_search 的固定时钟（缺省 Date.now）。 */
  now?: () => number;
  biliSearch?: (options: { query: string }) => Promise<unknown>;
  biliFilters?: () => BiliFilters;
  biliAudit?: (line: string) => void;
  /**
   * bili_search 本群历史池读写口（主鱼接 fish.video_pool；子代理缺省任务期内存表，不落库——dispatch_research 派单期会用
   * 本群 fish.video_pool 的只读快照深拷贝初始化它，命中条目仅标提示不阻断）。
   */
  biliPool?: BiliSearchPoolAccess;
}

export interface ResearchSubagentToolsInput {
  readonly deps: ToolPackageDeps;
  /** `agents/research/tools.json` 装配出的工具声明。 */
  readonly specs: readonly AgentToolSpec[];
  readonly conversationId: string;
  /** 异步任务 id：作所有内核的 scopeKey / round，每任务额度按它计。 */
  readonly jobId: string;
  /** 显式可见工具名（缺省按通道探测裁剪）。 */
  readonly visibleTools?: readonly ResearchSubagentToolName[];
  readonly kernelOptions?: ResearchKernelOptions;
  /** 为 true 时解除 search / x_search / bili_search / slang_lookup 的单工具次数上限（统一交由外层 maxSteps 控制）。 */
  readonly unlimitedQuotas?: boolean;
  /** 为 true 且仅配 searchKey 未配 geminiSearch 时，search(scope="global") 透明回落 DeepSeek 并附提示。 */
  readonly fallbackGlobalToCn?: boolean;
}

/** 任务期观察账：派单层与宿主日志消费。 */
export interface ResearchTracker {
  /** 最近一次工具错误（已脱敏）；派单层失败回注的文案来源。 */
  lastError?: string;
}

type KernelTextOutput = { output: { type: "text"; text: string }[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argsOf(args: Record<string, unknown>): Record<string, unknown> {
  return isRecord(args) ? args : {};
}

function textOf(output: KernelTextOutput["output"]): string {
  return output.map((block) => block.text).join("\n");
}

/** 检索类观测：内核文本原样给模型，结构化来源 URL 作为 verifiedUrls 显式上报（与主鱼 withSeenLinkHarvest 同口径）。 */
function searchObservation(output: KernelTextOutput["output"]): SubagentToolResult {
  const text = textOf(output);
  // EH 域名过滤：搜索结果里的 EH 链接对模型可见但只是资料，绝不进 verifiedUrls（EH 只能由主鱼 mode: eh 派单）
  const verifiedUrls = extractLinks(text).filter((url) => !isEhDomainUrl(url));
  return verifiedUrls.length > 0 ? { text, verifiedUrls } : { text };
}

/** 纯文本观测（slang_lookup 等）：内容里的任何链接都只是资料，绝不上报。 */
function plainObservation(output: KernelTextOutput["output"]): SubagentToolResult {
  return { text: textOf(output) };
}

// =====================================================================================
// 工具面装配
// =====================================================================================

/**
 * 装配调研子代理的工具面。零网络、零 DB。
 */
export function createResearchSubagentTools(input: ResearchSubagentToolsInput): { tools: SubagentTool[]; tracker: ResearchTracker } {
  // 防御纵深：直接调用方传入中心视图 deps 时补齐内部包文案（search / bili_search / slang_lookup 回执）
  const deps = withSubagentMessages(input.deps);
  const specOf = new Map<string, AgentToolSpec>();
  for (const spec of input.specs) specOf.set(spec.name, spec);
  const scope: KernelScope = { conversationId: input.conversationId, scopeKey: input.jobId, round: input.jobId };
  const kernel = input.kernelOptions ?? {};
  const extraSecrets: readonly string[] = [];
  const tracker: ResearchTracker = {};

  /** 统一包装：错误脱敏落为 isError 观测并记 tracker.lastError；外部中止原样抛出交运行器处理。 */
  const tracked = async (fn: () => Promise<SubagentToolResult>, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
    try {
      return await fn();
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const text = cleanUpstreamText(error instanceof Error ? error.message : String(error), extraSecrets, ERROR_TEXT_MAX) || "unknown error";
      tracker.lastError = text;
      return { text, isError: true };
    }
  };

  const visible = new Set<ResearchSubagentToolName>(
    input.visibleTools ?? researchToolNamesOf(probeResearchChannels(deps, input.conversationId)),
  );
  const tools: SubagentTool[] = [];
  const add = (name: ResearchSubagentToolName, execute: SubagentTool["execute"]): void => {
    if (!visible.has(name)) return;
    const spec = specOf.get(name);
    tools.push({ name, description: spec?.description ?? name, parameters: spec?.parameters ?? { type: "object" }, execute });
  };

  // ---- 三条检索腿：scopeKey = jobId，每任务额度锁在内核里按 jobId 生效 ----
  // 子代理视角的内核依赖：热梗反哺回调按「真实会话 + jobId」归一后接回宿主（slang_lookup 的缺口事件原本带合成会话 id，
  // search 的成功事件已经按 scope 带 input.conversationId + round=jobId）——两者 conversationId / round 一致，
  // 宿主 SlangFeedbackTracker 才能「同会话同轮」关联并落 miss_log（审查修复 F-7a56249313d7）
  const feedbackConversationId = input.conversationId as ConversationId;
  const jobDeps =
    deps.onSearchSuccess !== undefined
      ? ({ ...deps, onSearchSuccess: (event) => deps.onSearchSuccess!({ ...event, conversationId: feedbackConversationId, round: input.jobId }) } as ToolPackageDeps)
      : ({ ...deps, onSearchSuccess: undefined } as ToolPackageDeps);
  const slangDeps =
    deps.onSlangLookupGap !== undefined
      ? ({ ...deps, onSlangLookupGap: (event) => deps.onSlangLookupGap!({ ...event, conversationId: feedbackConversationId }) } as ToolPackageDeps)
      : ({ ...deps, onSlangLookupGap: undefined } as ToolPackageDeps);
  // bili_search 本群历史池：宿主显式给了就用（dispatch_research 派单期注入本群 fish.video_pool 只读快照的内存副本），否则任务期内存表、不落库
  const pool: BiliSearchPoolAccess = kernel.biliPool ?? memoryVideoPool();

  add("search", (args, ctx) =>
    tracked(async () => {
      const output = await execSearchKernel({
        args: argsOf(args) as never,
        scope,
        deps: jobDeps,
        ...(input.unlimitedQuotas === true ? { maxCalls: Infinity } : {}),
        ...(input.fallbackGlobalToCn === true ? { fallbackGlobalToCn: true } : {}),
        ...(kernel.searchFetch !== undefined ? { fetch: kernel.searchFetch } : {}),
        ...(kernel.searchRedirectFetch !== undefined ? { redirectFetch: kernel.searchRedirectFetch } : {}),
        // 代理回退读 deps.xSearchProxy（与主鱼 search 工具同口径）：内核级桩只给测试用，生产不得因缺桩而静默直连
        ...((kernel.searchProxyUrl ?? deps.xSearchProxy) !== undefined ? { proxyUrl: (kernel.searchProxyUrl ?? deps.xSearchProxy)! } : {}),
        signal: ctx.signal,
      });
      return searchObservation(output.output);
    }, ctx));

  add("x_search", (args, ctx) =>
    tracked(async () => {
      const output = await execXSearchKernel({
        args: argsOf(args) as never,
        scope,
        deps: jobDeps,
        ...(input.unlimitedQuotas === true ? { maxCalls: Infinity } : {}),
        ...(kernel.xSearchProxyFetch !== undefined ? { proxyFetch: kernel.xSearchProxyFetch } : {}),
        ...((kernel.xSearchProxyUrl ?? deps.xSearchProxy) !== undefined ? { proxyUrl: (kernel.xSearchProxyUrl ?? deps.xSearchProxy)! } : {}),
        // 固定时钟回退读 deps.now：主鱼工具同口径，子代理不得落回裸 Date.now
        ...((kernel.now ?? deps.now) !== undefined ? { now: (kernel.now ?? deps.now)! } : {}),
        signal: ctx.signal,
      });
      return searchObservation(output.output);
    }, ctx));

  add("bili_search", (args, ctx) =>
    tracked(async () => {
      const output = await execBiliSearchKernel({
        args: argsOf(args) as never,
        scope,
        deps: jobDeps,
        ...(input.unlimitedQuotas === true ? { maxCalls: Infinity } : {}),
        ...(kernel.biliSearch !== undefined ? { search: kernel.biliSearch as never } : {}),
        ...(kernel.biliFilters !== undefined ? { filters: kernel.biliFilters } : {}),
        ...(kernel.biliAudit !== undefined ? { audit: kernel.biliAudit } : {}),
        pool,
        signal: ctx.signal,
      });
      return searchObservation(output.output);
    }, ctx));

  // ---- 可选只读热梗百科：unlimitedQuotas 时直调内核放开上限并保持 feedbackConversationId 闭环；否则复用主鱼注册体（每任务 3 次） ----
  const slangRegistration =
    visible.has("slang_lookup") && input.unlimitedQuotas !== true
      ? createSlangLookupTool(
          {
            name: "slang_lookup",
            description: specOf.get("slang_lookup")?.description ?? "slang_lookup",
            guide: "",
            parameters: (specOf.get("slang_lookup")?.parameters ?? { type: "object" }) as ToolManifest["parameters"],
            messages: deps.prompts.messages,
            path: "",
          },
          slangDeps,
        )
      : undefined;
  // 以合成会话 id 隔离主鱼同会话在途轮的额度状态；snapshot 只需给出 jobId 作轮标识
  const slangApi = {
    conversationId: `research:${input.conversationId}:${input.jobId}`,
    callId: `research:${input.jobId}`,
    snapshot: async () => ({ run: { inputs: [input.jobId] } }),
  };
  add("slang_lookup", (args, ctx) =>
    tracked(async () => {
      if (input.unlimitedQuotas === true) {
        const output = await execSlangLookupKernel({
          args: argsOf(args) as never,
          scope: { conversationId: slangApi.conversationId, scopeKey: input.jobId, round: input.jobId },
          deps: slangDeps,
          maxPerScope: Infinity,
          feedbackConversationId,
          signal: ctx.signal,
        });
        return plainObservation(output.output);
      }
      if (!slangRegistration) return { text: "slang_unavailable", isError: true };
      const result = await slangRegistration.execute(argsOf(args) as never, slangApi as never, { abortSignal: ctx.signal } as never);
      if (!("output" in result) || !Array.isArray(result.output)) return { text: "slang_unavailable", isError: true };
      return plainObservation(result.output as KernelTextOutput["output"]);
    }, ctx));

  return { tools, tracker };
}

/** 任务期内存版本群历史池（子代理零 DB 写入；宿主可经 kernelOptions.biliPool 换成真实读写口或快照副本）。 */
function memoryVideoPool(): BiliSearchPoolAccess {
  const doc: VideoPoolState = { items: [] };
  return {
    read: async () => doc,
    update: async (mutator) => {
      mutator(doc);
    },
  };
}
