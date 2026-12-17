/**
 * 独立新闻 Agent（Clean Subagent）：抓到的候选料 + 目标群当前人格 → 结构化选材。
 *
 * 零 `Conversation` 依赖：不借用目标群主鱼会话，不冻结群聊，不调 `say_*`；
 * 模型只能调 `submit_news_digest`，宿主在工具内用 `validateNewsDigest` 严格校验，
 * 首次结构错误以 isError 回执让模型同轮自纠；校验通过即 `stop: true` 终结早退（不再多跑一轮收尾文本）。
 * 提示词与 Schema 只来自 `agents/news/`。
 */
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
import { runCleanSubagent } from "../subagents/runner.ts";
import type {
  SubagentModelRef,
  SubagentModels,
  SubagentTool,
  SubagentToolContext,
  SubagentToolResult,
  SubagentUsageEntry,
} from "../subagents/types.ts";
import type { NewsTopicFeed } from "./news-client.ts";
import {
  buildNewsCandidateInput,
  validateNewsDigest,
  type NewsCandidateInput,
  type NewsDigest,
} from "./news-broadcast.ts";

export const NEWS_AGENT_NAME = "news";
export const NEWS_AGENT_TOOL_NAME = "submit_news_digest";
/** 单次改写硬超时（Spec §2.3：保留单次运行硬超时 180s）。 */
export const NEWS_AGENT_TIMEOUT_MS = 180_000;
/** 工具轮上限：失败自纠若干次后仍须以一条无工具调用的文本收尾。 */
export const NEWS_AGENT_MAX_STEPS = 4;

export interface NewsAgentBundle {
  readonly systemPrompt: string;
  readonly tool: AgentBundle["tools"][number];
}

export function loadNewsAgentBundle(agentsRoot: string = AGENTS_ROOT): NewsAgentBundle {
  const bundle = loadAgentBundle(agentsRoot, NEWS_AGENT_NAME);
  const tool = bundle.tools[0];
  if (bundle.tools.length !== 1 || !tool || tool.name !== NEWS_AGENT_TOOL_NAME) {
    throw new Error(`新闻 Agent 工具面必须恰好是 ${NEWS_AGENT_TOOL_NAME}：${agentsRoot}/${NEWS_AGENT_NAME}`);
  }
  return { systemPrompt: bundle.systemPrompt, tool };
}

/** 子代理的 user 任务：就是候选清单本身（标题 + sourceRef，URL 只在宿主索引里）。 */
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
  /** `resolveSubagentModelChain(..., "news")` 产出的有序候选链。 */
  readonly modelChain: readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly agentsRoot?: string;
}

export type NewsSubagentResult =
  | { readonly ok: true; readonly digest: NewsDigest; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number }
  | { readonly ok: false; readonly reason: string; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number };

/**
 * 跑一次独立新闻改写。`ok: true` 的 `digest` 已过 `validateNewsDigest`，调用方只需
 * `renderNewsBroadcast` 后经 outbox 发布；任何失败都只返回原因，不抛错。
 */
export async function runNewsSubagent(options: NewsSubagentOptions): Promise<NewsSubagentResult> {
  const { feeds, persona, perTopicOutput, modelChain, models } = options;
  const candidates = options.candidates ?? buildNewsCandidateInput(feeds);
  const bundle = loadNewsAgentBundle(options.agentsRoot);
  if (modelChain.length === 0) return { ok: false, reason: "model_missing: news 角色无可用模型", usage: [], steps: 0 };

  let draft: NewsDigest | undefined;
  const submit: SubagentTool = {
    name: bundle.tool.name,
    description: bundle.tool.description,
    parameters: bundle.tool.parameters,
    async execute(args: Record<string, unknown>, ctx: SubagentToolContext): Promise<SubagentToolResult> {
      if (ctx.signal.aborted) return { text: "aborted", isError: true };
      const checked = validateNewsDigest(args, feeds, candidates, perTopicOutput);
      if (!checked.ok) return { text: checked.reason, isError: true };
      draft = checked.digest;
      // 校验通过即终结：运行器先回填本条 toolResult 再截断同轮剩余调用，并以 ok 直接收口，不再发下一轮 LLM
      return { text: "ok", stop: true };
    },
  };

  const outcome = await runCleanSubagent({
    agentName: NEWS_AGENT_NAME,
    role: NEWS_AGENT_NAME,
    systemPrompt: renderNewsAgentSystemPrompt(bundle.systemPrompt, { persona, max: perTopicOutput }),
    tools: [submit],
    // 面向模型的出口：候选标题虽已在 news-client 清洗，这里按其它子代理的 task 同口径再中和一遍伪造宿主标签
    task: neutralizeSpoofedHostTags(buildNewsAgentTask(candidates)),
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
