/**
 * 独立新闻 Agent（Clean Subagent）：当日原始源料 + 目标群当前人格 → 编辑选材。
 *
 * 零 `Conversation` 依赖：不借用目标群主鱼会话，不冻结群聊，不调 `say_*`。
 * 2026-12-17 起从「对着一份塞死的候选清单传声」升级为沙盒自主编辑：
 *  - 宿主把按 topic 分文件的原始源料落进本次独占的沙盒 `news/` 目录（`writeNewsCandidatesToSandbox`，绝不写 URL），
 *    子代理自己用 `runCleanSubagent` 基座挂载的标准五件套 `grep` 定位、`read` 翻阅（作用域 `run:news:<uuid>`，任务结束即销毁），
 *    拿不准的条目用 `search` 联网核实，最后 `submit_news_digest` 交稿；
 *  - 沙盒不可用 / 落盘失败 → 销毁半成品沙盒、打一行告警并优雅降级为内联清单（不挂五件套），绝不阻塞当日早报；
 *  - 交付只认 `submit_news_digest`：宿主在工具内用 `validateNewsDigest` 严格校验，首次结构错误以 isError 回执让模型同轮自纠，
 *    校验通过即 `stop: true` 终结早退（不再多跑一轮收尾文本）。
 * 提示词与 Schema 只来自 `agents/news/`。
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { systemSandboxDirOf } from "../channel/chat-sandbox.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { GeminiSearchConfig } from "./x-search.ts";
import type { AgentToolSpec } from "../prompt/index.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { AGENTS_ROOT, SANDBOX_ROOT } from "../paths.ts";
import { requireMessage, renderPromptMessage, loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import { runCleanSubagent } from "../subagents/runner.ts";
import type {
  SubagentModelRef,
  SubagentModels,
  SubagentTool,
  SubagentToolContext,
  SubagentToolResult,
  SubagentUsageEntry,
} from "../subagents/types.ts";
import { execSearchKernel } from "../tools/search/tool.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import type { NewsTopicFeed } from "./news-client.ts";
import {
  NEWS_DAY_HEADER_PREFIX,
  buildNewsCandidateInput,
  newsPriorityHintOf,
  topicOutputLimitOf,
  validateNewsDigest,
  withNewsDayHeader,
  type NewsCandidateInput,
  type NewsDigest,
} from "./news-broadcast.ts";
import { buildNewsSandboxTask, writeNewsCandidatesToSandbox, type NewsSandboxLayout } from "./news-sandbox.ts";
import { withSubagentMessagesTable } from "../tools/subagent-messages.ts";

export const NEWS_AGENT_NAME = "news";
export const NEWS_AGENT_TOOL_NAME = "submit_news_digest";
/** 领域工具：联网核实 + 交稿（标准五件套由 runCleanSubagent 基座挂载，不在 tools.json）：agents/news/tools.json 必须精确声明这 2 个工具（顺序不限）。 */
export const NEWS_AGENT_TOOL_NAMES = ["search", NEWS_AGENT_TOOL_NAME] as const;
/** 单次改写硬超时（Spec §2.3：保留单次运行硬超时 180s）。 */
export const NEWS_AGENT_TIMEOUT_MS = 180_000;
/**
 * 工具轮上限：grep / read / search / submit 各留余量（12 轮），`submit_news_digest` 校验通过仍 `stop: true` 立刻早退；
 * 失败自纠若干次后仍须以一条无工具调用的文本收尾。
 */
export const NEWS_AGENT_MAX_STEPS = 12;
/** 每期联网核实上限（独立 scopeKey，不占主鱼轮额度）。 */
export const NEWS_SEARCH_MAX_PER_RUN = 4;
/** 搜索额度表的 owner：固定常量而非每期一个新会话，额度态按 scopeKey（= 本次沙盒作用域）LRU 有界。 */
const NEWS_SEARCH_SCOPE_OWNER = "news";

export interface NewsAgentBundle {
  readonly systemPrompt: string;
  /** 2 个领域工具 Schema（与 tools.json 同序）。 */
  readonly tools: readonly AgentBundle["tools"][number];
}

export function loadNewsAgentBundle(agentsRoot: string = AGENTS_ROOT): NewsAgentBundle {
  const bundle = loadAgentBundle(agentsRoot, NEWS_AGENT_NAME);
  const names = bundle.tools.map((tool) => tool.name);
  const expected = [...NEWS_AGENT_TOOL_NAMES].sort().join(" / ");
  const actual = [...names].sort().join(" / ");
  if (names.length !== NEWS_AGENT_TOOL_NAMES.length || actual !== expected) {
    throw new Error(`新闻 Agent 工具面必须精确包含 ${expected}：${agentsRoot}/${NEWS_AGENT_NAME}/tools.json`);
  }
  return { systemPrompt: bundle.systemPrompt, tools: bundle.tools };
}

export interface NewsAgentTaskOptions {
  /** 板块顺序（feeds 顺序即提交 sections 的顺序）。 */
  readonly feeds: readonly NewsTopicFeed[];
  /** 未单独标注上限的板块的缺省上限（`news.perTopicOutput`）。 */
  readonly perTopicOutput: number;
  /** 各板块独立输出上限（`news.topics[].maxOutput`）；未登记的板块回落 perTopicOutput。 */
  readonly topicLimits?: ReadonlyMap<string, number>;
  /** 各板块重点来源（`news.topics[].prioritySources`）。 */
  readonly prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>;
}

/**
 * 内联模式（无沙盒）的 user 任务：候选清单本身（来源 / 日期 / 标题 / 简介 + sourceRef，URL 只在宿主索引里）。
 * 不传 `options` 时原样返回（向后兼容）；传入分板块配额时在播报日期头之后、清单之前插一段导览
 * （`板块配额：AI（最多 4 条）、…` + `重点来源：…`），保证无沙盒与沙盒降级两条内联路径都看得到各自上限——
 * 哪怕调用方预先构建了 `candidates`。
 */
export function buildNewsAgentTask(candidates: NewsCandidateInput, options?: NewsAgentTaskOptions): string {
  if (!options || (options.topicLimits === undefined && options.prioritySourcesByTopic === undefined)) return candidates.prompt;
  const quotas = options.feeds.map((feed) => renderPromptMessage(undefined, "news_quota_item", { topic: feed.topic, limit: String(topicOutputLimitOf(feed.topic, options.perTopicOutput, options.topicLimits)) }));
  const hints = options.feeds.flatMap((feed) => {
    const sources = options.prioritySourcesByTopic?.get(feed.topic);
    return sources && sources.length > 0 ? [newsPriorityHintOf(feed.topic, sources)] : [];
  });
  const guide = [
    quotas.length > 0 ? renderPromptMessage(undefined, "news_quota_header", { quotas: quotas.join("、") }) : "",
    hints.length > 0 ? renderPromptMessage(undefined, "news_priority_header", { hints: hints.join("；") }) : "",
  ].filter(Boolean).join("\n");
  if (guide.length === 0) return candidates.prompt;
  // 清单已自带播报日期头时导览插在日期头之后，绝不把日期头挤到导览下面
  if (candidates.prompt.startsWith(NEWS_DAY_HEADER_PREFIX)) {
    const headEnd = candidates.prompt.indexOf("\n\n");
    const head = headEnd === -1 ? candidates.prompt : candidates.prompt.slice(0, headEnd);
    const rest = headEnd === -1 ? "" : candidates.prompt.slice(headEnd + 2);
    return rest.length > 0 ? `${head}\n\n${guide}\n\n${rest}` : `${head}\n\n${guide}`;
  }
  return `${guide}\n\n${candidates.prompt}`;
}

export function renderNewsAgentSystemPrompt(
  template: string,
  vars: { persona: string; max: number | string },
): string {
  return renderTemplate(template, { persona: vars.persona, max: String(vars.max) });
}

export interface NewsSubagentOptions {
  /** 目标群当前人格正文（persona.md 剥离 frontmatter 后的 body）。 */
  readonly persona: string;
  readonly feeds: readonly NewsTopicFeed[];
  /** 每个 topic 的输出条数上限（`news.perTopicOutput`）。 */
  readonly perTopicOutput: number;
  /** 各板块独立输出上限（`news.topics[].maxOutput`）：索引 / 任务逐板块标注，submit 校验按它执行；未登记的板块回落 perTopicOutput。 */
  readonly topicLimits?: ReadonlyMap<string, number>;
  /** 各板块重点来源（`news.topics[].prioritySources`）：索引 / 任务里提示编辑优先翻看（候选池里已置顶）。 */
  readonly prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>;
  /** 缺省由 feeds 现算；调用方持有同一份索引时传入以免二次构建。 */
  readonly candidates?: NewsCandidateInput;
  /** 播报日期（YYYY-MM-DD）：内联清单顶部与沙盒索引 / 任务各标一行，供编辑对照剔除旧闻。 */
  readonly localDay?: string;
  /** 沙盒客户端：给了且源料落盘成功才给子代理挂载五件套基座（_system_news_<hash>，结束即本地清理目录）；缺省或写失败降级内联清单。 */
  readonly sandboxClient?: SandboxClient;
  /** 沙盒根目录（用于任务结束时本地 rmSync 自己的 `_system_news_*` 目录）；缺省 SANDBOX_ROOT。 */
  readonly sandboxRoot?: string;
  /** DeepSeek Search key（cn 腿）；与 geminiSearch 任一可用才挂载 search。 */
  readonly searchKey?: string;
  /** Gemini Google Search 通道（global 腿）。 */
  readonly geminiSearch?: GeminiSearchConfig;
  /** 工具回执文案（deps.prompts.messages；沙盒与搜索内核的错误文案来源），缺省空表回内置中文兜底。 */
  readonly toolMessages?: Readonly<Record<string, string>>;
  /** `resolveSubagentModelChain(..., "news")` 产出的有序候选链。 */
  readonly modelChain: readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly agentsRoot?: string;
  /** 沙盒降级等运行告警（缺省 console.warn）。 */
  readonly log?: (message: string) => void;
}

export type NewsSubagentResult =
  | { readonly ok: true; readonly digest: NewsDigest; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number }
  | { readonly ok: false; readonly reason: string; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);

/**
 * 跑一次独立新闻改写。`ok: true` 的 `digest` 已过 `validateNewsDigest`，调用方只需
 * `renderNewsBroadcast` 后经 outbox 发布；任何失败都只返回原因，不抛错。
 */
/**
 * 联网核实腿：复用主鱼 search 内核，独立 scopeKey（= 本次沙盒作用域）、每期 NEWS_SEARCH_MAX_PER_RUN 次；不接 onSearchSuccess，
 * 不进群聊 seen-links。空白 key（auth.json 里 deepseek.key 为空串）视同未配置 → 不挂载（返回 undefined）。
 * 文案走子代理视图（中心表 + 内部包 tool-messages，经 withSubagentMessagesTable），零结果 / 限额 / 异常均不缺 key。
 */
export function createNewsSearchTool(
  options: Pick<NewsSubagentOptions, "searchKey" | "geminiSearch" | "toolMessages">,
  spec: AgentToolSpec,
  newsScopeKey: string,
): SubagentTool | undefined {
  const searchKey = options.searchKey !== undefined && options.searchKey.trim().length > 0 ? options.searchKey.trim() : undefined;
  if (searchKey === undefined && options.geminiSearch === undefined) return undefined;
  const kernelDeps = {
    prompts: { messages: withSubagentMessagesTable(options.toolMessages ?? {}) },
    mediaRoot: "",
    ...(searchKey !== undefined ? { searchKey } : {}),
    ...(options.geminiSearch !== undefined ? { geminiSearch: options.geminiSearch } : {}),
  } as unknown as ToolPackageDeps;
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    execute: async (args, ctx): Promise<SubagentToolResult> => {
      const out = await execSearchKernel({
        args: args as never,
        scope: { conversationId: NEWS_SEARCH_SCOPE_OWNER, scopeKey: newsScopeKey, round: newsScopeKey },
        deps: kernelDeps,
        maxCalls: NEWS_SEARCH_MAX_PER_RUN,
        signal: ctx.signal,
      });
      return { text: out.output.map((block) => block.text).join("\n") };
    },
  };
}

export async function runNewsSubagent(options: NewsSubagentOptions): Promise<NewsSubagentResult> {
  const { feeds, persona, perTopicOutput, modelChain, models } = options;
  const log = options.log ?? ((message: string) => console.warn(`[鱼缸] ${message}`));
  const candidates =
    options.candidates ?? buildNewsCandidateInput(feeds, options.localDay !== undefined ? { localDay: options.localDay } : {});
  const bundle = loadNewsAgentBundle(options.agentsRoot);
  if (modelChain.length === 0) return { ok: false, reason: requireMessage(undefined, "news_model_missing"), usage: [], steps: 0 };

  const specs = new Map(bundle.tools.map((tool) => [tool.name, tool] as const));
  const runId = randomUUID();
  const newsScopeKey = `run:news:${runId}`;
  const newsScopeDir = systemSandboxDirOf("news", runId);
  const sandboxRoot = options.sandboxRoot ?? SANDBOX_ROOT;
  const cleanupNewsSandboxDir = (): void => {
    try {
      rmSync(join(sandboxRoot, newsScopeDir), { recursive: true, force: true });
    } catch {
      // 忽略清理错误
    }
  };
  let layout: NewsSandboxLayout | undefined;
  if (options.sandboxClient) {
    try {
      layout = await writeNewsCandidatesToSandbox(options.sandboxClient, newsScopeDir, candidates, {
        ...(options.localDay !== undefined ? { localDay: options.localDay } : {}),
        perTopicOutput,
        ...(options.topicLimits ? { topicLimits: options.topicLimits } : {}),
        ...(options.prioritySourcesByTopic ? { prioritySourcesByTopic: options.prioritySourcesByTopic } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      cleanupNewsSandboxDir();
      if (!options.signal?.aborted) log(`新闻源料落沙盒失败，降级为内联清单：${errorText(error)}`);
    }
  }

  let draft: NewsDigest | undefined;
  const submit = specs.get(NEWS_AGENT_TOOL_NAME)!;
  const tools: SubagentTool[] = [];
  const searchTool = createNewsSearchTool(options, specs.get("search")!, newsScopeKey);
  if (searchTool) tools.push(searchTool);

  // ---- 终结工具：始终挂载 ----
  tools.push({
    name: submit.name,
    description: submit.description,
    parameters: submit.parameters,
    async execute(args: Record<string, unknown>, ctx: SubagentToolContext): Promise<SubagentToolResult> {
      if (ctx.signal.aborted) return { text: "aborted", isError: true };
      const checked = validateNewsDigest(args, feeds, candidates, perTopicOutput, options.topicLimits);
      if (!checked.ok) return { text: checked.reason, isError: true };
      draft = checked.digest;
      // 校验通过即终结：运行器先回填本条 toolResult 再截断同轮剩余调用，并以 ok 直接收口，不再发下一轮 LLM
      return { text: "ok", stop: true };
    },
  });

  // 分板块配额导览：沙盒路径由 buildNewsSandboxTask 逐板块标注；内联（含沙盒降级）路径由 buildNewsAgentTask 插导览，
  // 两条路径都看得到各自上限与重点来源。调用方没给任何配额时内联任务保持逐字不变（向后兼容）。
  const quota = options.topicLimits === undefined && options.prioritySourcesByTopic === undefined
    ? undefined
    : { feeds, perTopicOutput, topicLimits: options.topicLimits, prioritySourcesByTopic: options.prioritySourcesByTopic };
  // 面向模型的出口：候选文本虽已在 news-client 清洗，这里按其它子代理的 task 同口径再中和一遍伪造宿主标签
  const task = neutralizeSpoofedHostTags(
    layout
      ? buildNewsSandboxTask(layout, {
        perTopicOutput,
        ...(options.topicLimits ? { topicLimits: options.topicLimits } : {}),
        ...(options.prioritySourcesByTopic ? { prioritySourcesByTopic: options.prioritySourcesByTopic } : {}),
      })
      : withNewsDayHeader(buildNewsAgentTask(candidates, quota), options.localDay),
  );
  let outcome;
  try {
    outcome = await runCleanSubagent({
      agentName: NEWS_AGENT_NAME,
      role: NEWS_AGENT_NAME,
      systemPrompt: renderNewsAgentSystemPrompt(bundle.systemPrompt, { persona, max: perTopicOutput }),
      tools,
      task,
      candidates: modelChain,
      models,
      ...(options.circuit ? { circuit: options.circuit } : {}),
      maxSteps: NEWS_AGENT_MAX_STEPS,
      timeoutMs: options.timeoutMs ?? NEWS_AGENT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(layout !== undefined && options.sandboxClient ? { sandbox: { client: options.sandboxClient, scopeDir: newsScopeDir } } : {}),
    });
  } finally {
    if (layout !== undefined) cleanupNewsSandboxDir();
  }
  const base = { usage: outcome.usage, steps: outcome.steps };
  // 有通过校验的 draft 就按交付成功处理（早退后 status 必为 ok；只认 draft，不认收尾文本）
  if (draft) return { ok: true, digest: draft, ...base };
  if (outcome.status !== "ok") {
    return { ok: false, reason: outcome.error ?? outcome.status, ...base };
  }
  return { ok: false, reason: requireMessage(undefined, "news_no_digest"), ...base };
}
