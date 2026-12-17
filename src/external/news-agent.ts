/**
 * 独立新闻 Agent（Clean Subagent）：当日原始源料 + 目标群当前人格 → 编辑选材。
 *
 * 零 `Conversation` 依赖：不借用目标群主鱼会话，不冻结群聊，不调 `say_*`。
 * 2026-12-17 起从「对着一份塞死的候选清单传声」升级为沙盒自主编辑：
 *  - 宿主把按 topic 分文件的原始源料落进本次独占的沙盒 `news/` 目录（`writeNewsCandidatesToSandbox`，绝不写 URL），
 *    子代理自己 `sandbox_grep` 定位、`sandbox_read` 翻阅，拿不准的条目用 `search` 联网核实，最后 `submit_news_digest` 交稿；
 *  - 沙盒不可用 / 落盘失败 → 打一行告警并优雅降级为内联清单（裁剪沙盒两腿），绝不阻塞当日早报；
 *  - 交付只认 `submit_news_digest`：宿主在工具内用 `validateNewsDigest` 严格校验，首次结构错误以 isError 回执让模型同轮自纠，
 *    校验通过即 `stop: true` 终结早退（不再多跑一轮收尾文本）。
 * 提示词与 Schema 只来自 `agents/news/`。
 */
import { randomUUID } from "node:crypto";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { GeminiSearchConfig } from "./x-search.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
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
import { execSandboxOpKernel } from "../tools/sandbox-shared.ts";
import { execSearchKernel } from "../tools/search/tool.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import type { NewsTopicFeed } from "./news-client.ts";
import {
  buildNewsCandidateInput,
  validateNewsDigest,
  withNewsDayHeader,
  type NewsCandidateInput,
  type NewsDigest,
} from "./news-broadcast.ts";
import { buildNewsSandboxTask, writeNewsCandidatesToSandbox, type NewsSandboxLayout } from "./news-sandbox.ts";

export const NEWS_AGENT_NAME = "news";
export const NEWS_AGENT_TOOL_NAME = "submit_news_digest";
/** 沙盒只读两腿 + 联网核实：agents/news/tools.json 必须精确声明这 4 个工具（顺序不限）。 */
export const NEWS_AGENT_TOOL_NAMES = ["sandbox_read", "sandbox_grep", "search", NEWS_AGENT_TOOL_NAME] as const;
/** 沙盒只读工具（落盘成功才挂载）。 */
const SANDBOX_READ_TOOLS = [["sandbox_read", "read"], ["sandbox_grep", "grep"]] as const;
/** 单次改写硬超时（Spec §2.3：保留单次运行硬超时 180s）。 */
export const NEWS_AGENT_TIMEOUT_MS = 180_000;
/**
 * 工具轮上限：grep / read / search / submit 各留余量（12 轮），`submit_news_digest` 校验通过仍 `stop: true` 立刻早退；
 * 失败自纠若干次后仍须以一条无工具调用的文本收尾。
 */
export const NEWS_AGENT_MAX_STEPS = 12;
/** 每期联网核实上限（独立 scopeKey，不占主鱼轮额度）。 */
export const NEWS_SEARCH_MAX_PER_RUN = 4;
/** 搜索额度表的 owner：固定常量而非每期一个新会话，额度态按 scopeKey（= 本次 sessionId）LRU 有界。 */
const NEWS_SEARCH_SCOPE_OWNER = "news";

export interface NewsAgentBundle {
  readonly systemPrompt: string;
  /** 4 个工具 Schema（与 tools.json 同序）。 */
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

/** 内联模式（无沙盒）的 user 任务：就是候选清单本身（来源 / 日期 / 标题 / 简介 + sourceRef，URL 只在宿主索引里）。 */
export function buildNewsAgentTask(candidates: NewsCandidateInput): string {
  return candidates.prompt;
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
  /** 缺省由 feeds 现算；调用方持有同一份索引时传入以免二次构建。 */
  readonly candidates?: NewsCandidateInput;
  /** 播报日期（YYYY-MM-DD）：内联清单顶部与沙盒索引 / 任务各标一行，供编辑对照剔除旧闻。 */
  readonly localDay?: string;
  /** 沙盒客户端：给了且源料落盘成功才挂载 sandbox_read / sandbox_grep；缺省或写失败降级内联清单。 */
  readonly sandboxClient?: SandboxClient;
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
export async function runNewsSubagent(options: NewsSubagentOptions): Promise<NewsSubagentResult> {
  const { feeds, persona, perTopicOutput, modelChain, models } = options;
  const log = options.log ?? ((message: string) => console.warn(`[鱼缸] ${message}`));
  const candidates =
    options.candidates ?? buildNewsCandidateInput(feeds, options.localDay !== undefined ? { localDay: options.localDay } : {});
  const bundle = loadNewsAgentBundle(options.agentsRoot);
  if (modelChain.length === 0) return { ok: false, reason: "model_missing: news 角色无可用模型", usage: [], steps: 0 };

  const specs = new Map(bundle.tools.map((tool) => [tool.name, tool] as const));
  // 本次独占的匿名会话：源料落盘与之后的 sandbox_read / sandbox_grep 按同一 id 派生沙盒工作区，不与任何群会话共用
  const newsSessionId = `news-${randomUUID()}`;
  let layout: NewsSandboxLayout | undefined;
  if (options.sandboxClient) {
    try {
      layout = await writeNewsCandidatesToSandbox(options.sandboxClient, newsSessionId, candidates, {
        ...(options.localDay !== undefined ? { localDay: options.localDay } : {}),
        perTopicOutput,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      // 已在停机 / 硬超时中止途中：不告警，交给运行器按中止收口；否则降级内联清单，绝不阻塞当日早报
      if (!options.signal?.aborted) log(`新闻源料落沙盒失败，降级为内联清单：${errorText(error)}`);
    }
  }

  let draft: NewsDigest | undefined;
  const submit = specs.get(NEWS_AGENT_TOOL_NAME)!;
  const tools: SubagentTool[] = [];
  const toolMessages = options.toolMessages ?? {};

  // ---- 沙盒只读腿：复用主鱼 sandbox_read / sandbox_grep 同一内核，绑定本次独占会话；内容里的任何链接都只是资料，绝不上报 ----
  if (layout !== undefined && options.sandboxClient) {
    const client = options.sandboxClient;
    for (const [name, op] of SANDBOX_READ_TOOLS) {
      const spec = specs.get(name)!;
      tools.push({
        name,
        description: spec.description,
        parameters: spec.parameters,
        execute: async (args, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
          const out = await execSandboxOpKernel(op, {
            args: args as never,
            conversationId: newsSessionId,
            client,
            messages: toolMessages,
            signal: ctx.signal,
          });
          return { text: out.output.map((block) => block.text).join("\n") };
        },
      });
    }
  }

  // ---- 联网核实腿：复用主鱼 search 内核，独立 scopeKey（= 本次 sessionId）、每期 NEWS_SEARCH_MAX_PER_RUN 次；不接 onSearchSuccess，不进群聊 seen-links ----
  // 空白 key（auth.json 里 deepseek.key 为空串）视同未配置
  const searchKey = options.searchKey !== undefined && options.searchKey.trim().length > 0 ? options.searchKey : undefined;
  if (searchKey !== undefined || options.geminiSearch !== undefined) {
    const spec = specs.get("search")!;
    const kernelDeps = {
      prompts: { messages: toolMessages },
      mediaRoot: "",
      ...(searchKey !== undefined ? { searchKey } : {}),
      ...(options.geminiSearch !== undefined ? { geminiSearch: options.geminiSearch } : {}),
    } as unknown as ToolPackageDeps;
    tools.push({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      execute: async (args, ctx): Promise<SubagentToolResult> => {
        const out = await execSearchKernel({
          args: args as never,
          scope: { conversationId: NEWS_SEARCH_SCOPE_OWNER, scopeKey: newsSessionId, round: newsSessionId },
          deps: kernelDeps,
          maxCalls: NEWS_SEARCH_MAX_PER_RUN,
          signal: ctx.signal,
        });
        return { text: out.output.map((block) => block.text).join("\n") };
      },
    });
  }

  // ---- 终结工具：始终挂载 ----
  tools.push({
    name: submit.name,
    description: submit.description,
    parameters: submit.parameters,
    async execute(args: Record<string, unknown>, ctx: SubagentToolContext): Promise<SubagentToolResult> {
      if (ctx.signal.aborted) return { text: "aborted", isError: true };
      const checked = validateNewsDigest(args, feeds, candidates, perTopicOutput);
      if (!checked.ok) return { text: checked.reason, isError: true };
      draft = checked.digest;
      // 校验通过即终结：运行器先回填本条 toolResult 再截断同轮剩余调用，并以 ok 直接收口，不再发下一轮 LLM
      return { text: "ok", stop: true };
    },
  });

  // 面向模型的出口：候选文本虽已在 news-client 清洗，这里按其它子代理的 task 同口径再中和一遍伪造宿主标签
  const task = neutralizeSpoofedHostTags(
    layout ? buildNewsSandboxTask(layout, { perTopicOutput }) : withNewsDayHeader(buildNewsAgentTask(candidates), options.localDay),
  );
  const outcome = await runCleanSubagent({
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
  });
  const base = { usage: outcome.usage, steps: outcome.steps };
  // 有通过校验的 draft 就按交付成功处理（早退后 status 必为 ok；只认 draft，不认收尾文本）
  if (draft) return { ok: true, digest: draft, ...base };
  if (outcome.status !== "ok") {
    return { ok: false, reason: outcome.error ?? outcome.status, ...base };
  }
  return { ok: false, reason: "no_digest: 子代理未提交结构化选材", ...base };
}
