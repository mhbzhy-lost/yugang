/**
 * 调研子代理的内部工具面（Plan Wave 3 Task 7；Spec §2.2 / §3.2）。
 *
 *  - 5 个领域工具：`search` / `x_search` / `bili_search`（三条检索腿，直接复用 Wave 1 Task 4 抽出的纯内核，
 *    scopeKey = jobId，每任务额度锁按 jobId 生效）、`browser`（嵌套隔离浏览器子代理 `runBrowserSubagent`）、
 *    可选只读 `slang_lookup`；标准五件套 `read` / `write` / `edit` / `grep` / `bash` 由 `runCleanSubagent` 基座统一挂载
 *    （`src/subagents/sandbox-base.ts`，作用域 `job:research:<jobId>`，`browser` 抓包直接写进这同一个任务沙盒）；
 *  - **seen-links 严格防洗白（Review Focus #4）**：只有工具**显式**核验过的 URL 才以 `verifiedUrls` 交给运行器——
 *      • `search` / `x_search` / `bili_search`：对内核输出文本跑 `extractLinks`，与主鱼 `withSeenLinkHarvest` 同口径
 *        （内核已用 `cleanSearchText` 抹掉标题 / 摘要 / 推文正文里内嵌的 URL，输出里只剩结构化来源行；
 *        `bili_search` 内核刻意零 URL，所以天然不贡献任何链接，这里也绝不合成 BV 链接）；
 *      • `browser`：只上报 `runBrowserSubagent` 经 `validateBrowserUrl` 守卫核验过的 `verifiedFinalUrls`；
 *      • 五件套 / `slang_lookup`：**永不**上报——页面正文里的链接对模型可见但只是资料，
 *        总结正文里的 URL 同样不入白名单（运行器只收 `verifiedUrls`，绝不从文本正则提取）；
 *      • **EH 域名一律过滤**（2026-12-16 审查修复 F-8ad6c6386e48）：search / x_search 来源行与 browser verifiedFinalUrls 里
 *        命中 `isEhDomainUrl` 的链接绝不进 `verifiedUrls`（EH 只能由主鱼以 `mode: "eh"` 派单，普通调研绝不把 EH 链接洗进主鱼 seen-links），
 *        browser 的 `startUrl` 命中 EH 域名也直接拒绝（普通有网 browser 侧车不得打开 EH 站点）。
 *  - **热梗反哺闭环**（2026-12-16 审查修复 F-7a56249313d7）：子代理内 `slang_lookup` 未闭环 → `search` 补查成功时，
 *    宿主的 `SlangFeedbackTracker` 必须能关联两者：缺口事件与搜索成功事件都按真实会话 `input.conversationId` + `round: jobId`
 *    归一后接回宿主回调（slang_lookup 自身的额度状态仍用合成会话 id 隔离，每任务 3 次上限不受影响）。
 *  - 浏览器机械闸与主鱼 `src/tools/browser/tool.ts` 同款：热开关 → 参数校验 → 按 jobId 的 `browserMaxPerRound` 限额
 *    （检查与占位之间无 await）→ 全局单飞锁 `tryAcquireBrowserLock` → 嵌套代理 → `finally` 先 `client.close(runId)`
 *    （5s 超时，失败只记 `client_close_failed:` 告警）再释放锁；锁被占 / 限额拒绝都发生在起 runId 之前，不消耗额度。
 *  - 工具失败不向上抛，机械落为 isError 观测（运行器与直调方同一契约），错误文本脱敏后记进 tracker.lastError。
 *
 * 本文件零 prompt 文案：说明与 Schema 唯一来自 `agents/research/tools.json`（经 `loadAgentBundle` 装配后传入）。
 */
import { randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { runBrowserSubagent, type BrowserSubagentResult } from "../../browser/agent.ts";
import { createHttpBrowserClient, type BrowserClient } from "../../browser/client.ts";
import { createBrowserSandboxSink } from "../../browser/sandbox-sink.ts";
import { validateBrowserUrl } from "../../browser/ssrf.ts";
import { extractLinks } from "../../egress/seen-links.ts";
import type { BiliFilters } from "../../external/bili-client.ts";
import { sanitizeUrl } from "../../external/sanitize.ts";
import type { VideoPoolState } from "../../external/video-pool.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { createSlangLookupTool, execSlangLookupKernel } from "../../tools/slang_lookup/tool.ts";
import { execBiliSearchKernel, type BiliSearchPoolAccess } from "../../tools/bili_search/tool.ts";
import { tryAcquireBrowserLock } from "../../tools/browser-shared.ts";
import { ScopeStateTable } from "../../tools/kernel-scope.ts";
import type { KernelScope } from "../../tools/kernel-scope.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../../channel/chat-sandbox.ts";
import { resolveSandboxClient } from "../../tools/sandbox-shared.ts";
import { execSearchKernel } from "../../tools/search/tool.ts";
import { execXSearchKernel } from "../../tools/x_search/tool.ts";
import type { ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import { renderPromptMessage, requireMessage, type AgentToolSpec } from "../../prompt/index.ts";
import { isEhDomainUrl } from "../eh/dispatch-tool.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult, SubagentUsageEntry } from "../types.ts";
import { withSubagentMessages } from "../../tools/subagent-messages.ts";

/** 调研子代理的全部内部工具名（与 `agents/research/tools.json` 一一对应）。 */
export const RESEARCH_SUBAGENT_TOOL_NAMES = Object.freeze(["search", "x_search", "bili_search", "browser", "slang_lookup"] as const);
export type ResearchSubagentToolName = (typeof RESEARCH_SUBAGENT_TOOL_NAMES)[number];

/** 调研任务沙盒作用域（保留导出供历史兼容）。 */
export function researchSandboxScopeOf(jobId: string): string {
  return `job:research:${jobId}`;
}

export type ResearchBrowserBlockReason = "disabled" | "unavailable" | "model_missing";

/** 通道探测结果：决定工具面裁剪与派单层的「至少一条调研通道可用」判定。 */
export interface ResearchChannels {
  /** `searchKey || geminiSearch`：cn / global 任一就绪即可用，缺的那一半由内核自己回执 noconfig。 */
  readonly search: boolean;
  /** 仅 `geminiSearch`：关键词检索是调研主路径，直拉 / 时间线分支另有 browser 兜底。 */
  readonly xSearch: boolean;
  /** 仅 `searchKey`。 */
  readonly biliSearch: boolean;
  /** 热开关开 + 客户端可用（注入或按 browserServerUrl 现建）+ 浏览器模型已挂载。 */
  readonly browser: boolean;
  /** browser 为 false 时的原因。 */
  readonly browserReason?: ResearchBrowserBlockReason;
  /** 热开关开 + `deps.slangLookup` 已装配。 */
  readonly slang: boolean;
}

const DEFAULT_BROWSER_MAX_PER_ROUND = 2;
const DEFAULT_BROWSER_MAX_STEPS = 12;
const BROWSER_MAX_STEPS_CAP = 30;
const BROWSER_TASK_MAX_CHARS = 2000;
const BROWSER_CLOSE_TIMEOUT_MS = 5_000;
const BROWSER_CLOSE_WARNING_MAX = 120;
const ERROR_TEXT_MAX = 300;
const DEFAULT_PERSONA = "默认";

/** 浏览器任务级额度状态：owner = conversationId，scopeKey = jobId（跨工具实例生效，与主鱼 BROWSER_SLOTS 同语义）。 */
interface BrowserSlotState {
  readonly scopeKey: string;
  inFlight: number;
  succeeded: number;
}
const BROWSER_SLOTS = new ScopeStateTable<BrowserSlotState>();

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
  const browserRef = deps.browserModelOf?.(conversationId) ?? deps.browserModel;
  let browser = true;
  let browserReason: ResearchBrowserBlockReason | undefined;
  if (deps.browserEnabled?.() === false) {
    browser = false;
    browserReason = "disabled";
  } else if (!researchBrowserClientOf(deps)) {
    browser = false;
    browserReason = "unavailable";
  } else if (browserRef === undefined || !deps.models?.getModel(browserRef.provider, browserRef.modelId)) {
    browser = false;
    browserReason = "model_missing";
  }
  return {
    search: hasSearchKey || hasGemini,
    xSearch: hasGemini,
    biliSearch: hasSearchKey,
    browser,
    ...(browserReason !== undefined ? { browserReason } : {}),
    slang: deps.slangEnabled?.() !== false && Boolean(deps.slangLookup),
  };
}

/** 由通道探测裁剪工具面：只装配已就绪的通道；`available` 缺省为全部 5 个。 */
export function researchToolNamesOf(
  channels: ResearchChannels,
  available: readonly ResearchSubagentToolName[] = RESEARCH_SUBAGENT_TOOL_NAMES,
): ResearchSubagentToolName[] {
  const gate: Readonly<Record<ResearchSubagentToolName, boolean>> = {
    search: channels.search,
    x_search: channels.xSearch,
    bili_search: channels.biliSearch,
    browser: channels.browser,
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
  /** 会话 chatKey（解析共享持久沙盒根，供 nested browser 直写）。 */
  readonly chatKey?: string;
  /** 异步任务 id：作所有内核的 scopeKey / round，每任务额度按它计。 */
  readonly jobId: string;
  /** 显式可见工具名（缺省按通道探测裁剪）。 */
  readonly visibleTools?: readonly ResearchSubagentToolName[];
  readonly kernelOptions?: ResearchKernelOptions;
  /** 会话生效的人格（嵌套浏览器代理审计用；缺省默认人格）。 */
  readonly persona?: string;
  /** 为 true 时解除 search / x_search / bili_search / slang_lookup 的单工具次数上限（统一交由外层 maxSteps 控制）。 */
  readonly unlimitedQuotas?: boolean;
}

/** 任务期观察账：派单层与宿主日志消费；browserRunIds / browserVerifiedUrls 供测试与审计。 */
export interface ResearchTracker {
  /** 嵌套浏览器代理实际起过的 runId（成功与抛错路径都记）。 */
  readonly browserRunIds: readonly string[];
  /** 浏览器核验过的最终网址（去重；与逐次工具观测的 verifiedUrls 一致）。 */
  readonly browserVerifiedUrls: readonly string[];
  /** 嵌套浏览器代理的模型用量（按浏览器模型 provider/model 记账；SubagentToolResult 没有 usage 通道，所以经这里汇总）。 */
  readonly browserUsage: readonly SubagentUsageEntry[];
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

/** 浏览器观测回执（单轨抓包，无截屏提示）；沙盒路径供基座 grep / read 翻看。 */
function renderBrowserObservation(result: BrowserSubagentResult, closeWarning: string | undefined, messages: Readonly<Record<string, string>>): string {
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars);
  const lines = [
    t("research_browser_result_header", {
      run_id: String(result.runId),
      steps: String(result.steps.length),
      aborted: result.aborted ? ` ${t("research_browser_aborted")}` : "",
    }),
  ];
  if (result.error) lines.push(t("research_browser_status", { error: result.error }));
  lines.push(t("research_browser_summary"), result.summary);
  if (result.verifiedFinalUrls.length > 0) {
    lines.push(t("research_browser_verified_header"), ...result.verifiedFinalUrls.map((u) => `- ${u}`));
  }
  if (result.indexFile) lines.push(t("research_browser_index", { file: result.indexFile }));
  if (result.sandboxFiles.length > 0) {
    lines.push(t("research_browser_sandbox_files", { count: String(result.sandboxFiles.length), files: result.sandboxFiles.join(", ") }));
  }
  if (result.indexFile || result.sandboxFiles.length > 0) lines.push(t("research_browser_hint"));
  const warnings = [...result.warnings, ...(closeWarning ? [closeWarning] : [])];
  if (warnings.length > 0) lines.push(t("research_browser_warnings", { warnings: warnings.join("；") }));
  return lines.join("\n");
}

// =====================================================================================
// 工具面装配
// =====================================================================================

/**
 * 装配调研子代理的工具面。零网络、零 DB：浏览器客户端按需现建；沙盒客户端复用 `resolveSandboxClient`，
 * 只给 browser 抓包落盘用（写进 `researchSandboxScopeOf(jobId)` 这同一个任务沙盒，五件套由运行器基座挂载）。
 */
export function createResearchSubagentTools(input: ResearchSubagentToolsInput): { tools: SubagentTool[]; tracker: ResearchTracker } {
  // 防御纵深：直接调用方传入中心视图 deps 时补齐内部包文案（search / bili_search / slang_lookup / browser 回执）
  const deps = withSubagentMessages(input.deps);
  const specOf = new Map<string, AgentToolSpec>();
  for (const spec of input.specs) specOf.set(spec.name, spec);
  const messages = deps.prompts.messages;
  const say = (key: string): string => messages[key] ?? key;
  const scope: KernelScope = { conversationId: input.conversationId, scopeKey: input.jobId, round: input.jobId };
  const kernel = input.kernelOptions ?? {};
  const persona = input.persona ?? DEFAULT_PERSONA;
  const extraSecrets: readonly string[] = [];
  const browserClient = researchBrowserClientOf(deps);
  const sandboxClient = resolveSandboxClient(deps);
  const resolvedChatKey = input.chatKey ?? deps.sessionScopeOf?.(input.conversationId)?.chatKey ?? deps.chatKeyOf?.(input.conversationId);
  const sandboxDir = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), resolvedChatKey);
  const researchScopeKey = researchSandboxScopeOf(input.jobId);

  const runIds: string[] = [];
  const verifiedByBrowser: string[] = [];
  const browserUsage: SubagentUsageEntry[] = [];
  const tracker: ResearchTracker = {
    browserRunIds: runIds,
    browserVerifiedUrls: verifiedByBrowser,
    browserUsage,
  };

  // 任务级浏览器限额：browserMaxPerRound 按 jobId 机械生效；检查与占位之间无 await，并发调用原子生效
  const rawMax = deps.browserMaxPerRound?.() ?? DEFAULT_BROWSER_MAX_PER_ROUND;
  const browserLimit = Math.max(1, Math.min(5, Math.floor(rawMax)));
  const acquireBrowserSlot = (): { settle: (ok: boolean) => void } => {
    const owner = String(input.conversationId);
    const state = BROWSER_SLOTS.resolve(owner, input.jobId, (scopeKey) => ({ scopeKey, inFlight: 0, succeeded: 0 }));
    if (state.inFlight + state.succeeded >= browserLimit) throw new Error(say("browser_limit_reached"));
    state.inFlight += 1;
    let settled = false;
    return {
      settle: (ok) => {
        if (settled) return;
        settled = true;
        if (BROWSER_SLOTS.get(owner, input.jobId) !== state) return;
        state.inFlight = Math.max(0, state.inFlight - 1);
        if (ok) {
          state.succeeded += 1;
        } else if (state.inFlight === 0 && state.succeeded === 0) {
          BROWSER_SLOTS.delete(owner, input.jobId);
        }
      },
    };
  };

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

  // ---- 隔离浏览器：热开关 → 参数 → jobId 限额 → 全局单飞锁 → 嵌套代理 → finally 先 close 再释放锁 ----
  add("browser", (args, ctx) =>
    tracked(async () => {
      if (deps.browserEnabled?.() === false) throw new Error(say("browser_disabled"));
      const a = argsOf(args);
      const task = typeof a.task === "string" ? a.task.trim() : "";
      if (!task || task.length > BROWSER_TASK_MAX_CHARS) throw new Error(say("browser_task_bad"));
      let startUrl: string | undefined;
      if (a.startUrl !== undefined && a.startUrl !== null) {
        if (typeof a.startUrl !== "string") throw new Error(say("browser_url_bad"));
        // EH 域名纵深防御：普通有网 browser 侧车不得打开 EH 站点（主鱼派单层另有围栏，这里再堵子代理自己拼出来的链接）
        if (isEhDomainUrl(a.startUrl)) throw new Error(say("browser_eh_blocked"));
        const check = validateBrowserUrl(a.startUrl.trim());
        if (!check.ok) throw new Error(say("browser_url_bad"));
        startUrl = check.url;
      }
      const client = browserClient;
      if (!client) throw new Error(say("browser_unavailable"));
      const modelRef = deps.browserModelOf?.(input.conversationId) ?? deps.browserModel;
      const models = deps.models;
      if (!modelRef || !models?.getModel(modelRef.provider, modelRef.modelId)) throw new Error(say("browser_model_missing"));

      // 限额与单飞锁都在起 runId 之前：被拒不消耗额度、不 close
      const slot = acquireBrowserSlot();
      const release = tryAcquireBrowserLock();
      if (!release) {
        slot.settle(false);
        throw new Error(say("browser_busy"));
      }

      let runId: string | undefined;
      let closeWarning: string | undefined;
      const closeSession = async (): Promise<void> => {
        if (runId === undefined) return;
        const id = runId;
        runId = undefined;
        try {
          await client.close(id, AbortSignal.timeout(BROWSER_CLOSE_TIMEOUT_MS));
        } catch (error) {
          closeWarning = `client_close_failed: ${cleanUpstreamText(error instanceof Error ? error.message : String(error), extraSecrets, BROWSER_CLOSE_WARNING_MAX)}`;
        }
      };

      try {
        runId = randomUUID().toLowerCase();
        runIds.push(runId);
        const sandboxSink = createBrowserSandboxSink({
          runId,
          // 抓包与截图直落当前会话持久沙盒根目录（与五件套同源零拷贝共享）
          conversationId: researchScopeKey,
          ...(sandboxDir ? { sandboxDir } : {}),
          ...(sandboxClient ? { sandboxClient } : {}),
          extraSecrets,
        });
        const fallbacks = deps.browserFallbacksOf?.(input.conversationId) ?? deps.browserFallbacks;
        const maxSteps = Math.max(1, Math.min(BROWSER_MAX_STEPS_CAP, Math.floor(deps.browserMaxSteps?.() ?? DEFAULT_BROWSER_MAX_STEPS)));
        const result = await runBrowserSubagent({
          runId,
          persona,
          task,
          ...(startUrl !== undefined ? { startUrl } : {}),
          maxSteps,
          models: models as never,
          modelRef,
          ...(fallbacks !== undefined && fallbacks.length > 0 ? { fallbackModelRefs: fallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          prompts: deps.prompts,
          client,
          sandboxSink,
          extraSecrets,
          signal: ctx.signal,
          // EH 域名围栏贯穿整个嵌套会话：不只 startUrl，后续 navigate / click / 重定向落进 EH 同样就地阻断
          blockedUrl: isEhDomainUrl,
        });
        // 用量在 abort / 超时分支同样归集：嵌套代理已消耗的 LLM 调用不能因取消而漏账；
        // provider / model 按实际命中模型（含兜底链接管）记录，而不是派单时的首选 modelRef
        const usedModel = result.model ?? modelRef;
        if (result.usage) {
          const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
          browserUsage.push({
            provider: usedModel.provider,
            model: usedModel.modelId,
            input: num(result.usage.input),
            output: num(result.usage.output),
            cacheRead: num(result.usage.cacheRead),
            cacheWrite: num(result.usage.cacheWrite),
          });
        }
        if (ctx.signal.aborted) {
          slot.settle(result.steps.length > 0);
          throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error(result.error ?? requireMessage(messages, "research_browser_aborted_error"));
        }
        // 成功拿到结果：先清场再回执（close 失败只记告警，不影响已出结果）
        await closeSession();
        // 仅上报浏览器经 SSRF 守卫核验过的 finalUrl；页面正文里的链接一概不入，EH 域名链接也一律过滤（不洗进主鱼 seen-links）
        const verifiedUrls = result.verifiedFinalUrls
          .filter((url) => !isEhDomainUrl(url))
          .map((url) => sanitizeUrl(url))
          .filter((url): url is string => url !== undefined);
        for (const url of verifiedUrls) if (!verifiedByBrowser.includes(url)) verifiedByBrowser.push(url);
        const empty = result.aborted && result.steps.length === 0;
        slot.settle(!empty);
        return {
          text: renderBrowserObservation(result, closeWarning, messages),
          ...(empty ? { isError: true } : {}),
          ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
        };
      } finally {
        await closeSession();
        release();
      }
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
