/**
 * slang_lookup —— 互联网热梗百科结构化检索工具（恒注册，静态 eager）。
 *
 * 契约要点：
 *  - 恒注册：绝不因 `deps.slangLookup` 缺失返回 undefined（保证活跃 TOOL.md 与注册工具一致）；
 *    `deps.slangEnabled?.() === false` 时抛 `slang_disabled`，缺 `deps.slangLookup` 时抛 `slang_unavailable`。
 *  - 配额：按 `(conversationId, scopeKey)` 计数，每个作用域最多调用 3 次（`SLANG_MAX_PER_ROUND`，调用方可按 `maxPerScope` 收紧）；
 *    调用前同步原子占位，异常释放占位。主鱼 defineTool 从 LiveDoc 快照取 round 派生 scopeKey；异步子代理没有 LiveDoc 轮，
 *    直接以 jobId 作 scope 调 `execSlangLookupKernel`（2026-12-17 表情包管理改造 Wave 0，零 LiveDoc 依赖，复用 kernel-scope 的
 *    `ScopeStateTable`：同会话内主鱼长轮与各子代理任务各占各的作用域，谁也顶不掉谁的配额账）。
 *  - 缺口通知：未闭环（`none`/`low` 或非高置信/有线索时 `bridgeMatched === false`）触发 `onSlangLookupGap`
 *    （异常隔离），供装配层 `feedback.ts` 无感收集后续 `search` 反哺。
 */
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { isSlangLookupGap } from "../../slang/feedback.ts";
import type { SlangQueryInput } from "../../slang/types.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput, type ScopeState } from "../kernel-scope.ts";
import type { SlangLookupGapEvent, ToolManifest, ToolPackageDeps } from "../types.ts";

/** 每个调用作用域（主鱼一轮 / 子代理一个任务）允许调用 slang_lookup 的最大次数。 */
export const SLANG_MAX_PER_ROUND = 3;

const MAX_ENTITIES = 5;
const MAX_CLUES = 6;
const MAX_QUERY_LEN = 128;

export interface SlangLookupArgs {
  entities?: string[];
  clues?: string[];
  query?: string;
  limit?: number;
}

/** 每个 `(conversationId, scopeKey)` 的配额账：`inFlight` 是同步占位，`succeeded` 是已占名额。 */
interface SlangScopeState extends ScopeState {
  inFlight: number;
  succeeded: number;
  /** 在途即受 ScopeStateTable 的 LRU 保护（`pending === true` 不淘汰）：配额账不能在调用返回前被挤掉。 */
  pending: boolean;
}

/** owner（会话）→ scopeKey → 配额账；同 owner 内不同 scopeKey（主鱼长轮 vs 各子代理 jobId）互不串台。 */
const SLANG_SCOPES = new ScopeStateTable<SlangScopeState>();

function cleanTerms(values: unknown, maxItems: number): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export interface SlangLookupKernelInput {
  args: SlangLookupArgs;
  /** 调用作用域：主鱼 = `scopeOf(conversationId, round)`；子代理 = `{ conversationId: 任务所属会话, scopeKey: jobId, round: jobId }`。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 本作用域的调用上限，缺省 `SLANG_MAX_PER_ROUND`（子代理单任务可收紧）。 */
  maxPerScope?: number;
  /** 取消信号：透传给 `deps.slangLookup`。 */
  signal?: AbortSignal;
  /**
   * 缺口回调 `onSlangLookupGap` 事件里的 conversationId，缺省回落 `scope.conversationId`。主鱼必须传原始 `api.conversationId`：
   * `SlangLookupGapEvent.conversationId` 是 `ConversationId`，`feedback.ts` 以它为 Map 键与 search 成功事件配对，`String()` 化会断链。
   */
  feedbackConversationId?: ConversationId;
}

/**
 * 热梗检索内核（零 LiveDoc、零 api）：参数校验 → 作用域配额（同步占位）→ 查库 → 格式化 / 缺口回调。
 * defineTool 的 execute 与异步子代理共用同一份实现，配额按 `(scope.conversationId, scope.scopeKey)` 累计。
 */
export async function execSlangLookupKernel(input: SlangLookupKernelInput): Promise<KernelTextOutput> {
  const { args, scope, deps, signal } = input;
  const unlimited = input.maxPerScope === Infinity;
  const maxPerScope = unlimited ? Infinity : Math.max(1, Math.floor(input.maxPerScope ?? SLANG_MAX_PER_ROUND));
  const messages = deps.prompts.messages;

  if (deps.slangEnabled?.() === false) {
    throw new Error(messages["slang_disabled"] ?? "热梗百科当前已关闭");
  }
  if (!deps.slangLookup) {
    throw new Error(messages["slang_unavailable"] ?? "热梗百科暂时不可用（本地库未就绪）");
  }

  const entities = cleanTerms(args.entities, MAX_ENTITIES);
  const clues = cleanTerms(args.clues, MAX_CLUES);
  const query = typeof args.query === "string" ? args.query.trim().slice(0, MAX_QUERY_LEN) : "";
  if (entities.length === 0 && clues.length === 0 && query.length === 0) {
    throw new Error(messages["slang_empty_query"] ?? "至少填写 entities、clues 或 query 中的一项");
  }
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.min(5, Math.max(1, Math.floor(args.limit)))
      : undefined;

  // 检查与占位之间没有 await：同作用域并发调用在 await 前同步占位，超额立即拒绝。maxPerScope === Infinity 时不设上限。
  const entry = unlimited
    ? undefined
    : SLANG_SCOPES.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({
        scopeKey,
        inFlight: 0,
        succeeded: 0,
        pending: false,
      }));
  if (entry && entry.inFlight + entry.succeeded >= maxPerScope) {
    throw new Error(messages["slang_limit"] ?? "这一轮已经查过 3 次热梗了，先用已知结果或改用 search 核实");
  }
  if (entry) {
    entry.inFlight += 1;
    entry.pending = true;
  }
  let settled = false;
  const settle = (ok: boolean): void => {
    if (settled || !entry) return;
    settled = true;
    if (SLANG_SCOPES.get(scope.conversationId, scope.scopeKey) !== entry) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    entry.pending = entry.inFlight > 0;
    if (ok) {
      entry.succeeded += 1;
    } else if (entry.inFlight === 0 && entry.succeeded === 0) {
      SLANG_SCOPES.delete(scope.conversationId, scope.scopeKey);
    }
  };

  const queryInput: SlangQueryInput = {
    ...(entities.length > 0 ? { entities } : {}),
    ...(clues.length > 0 ? { clues } : {}),
    ...(query.length > 0 ? { query } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };

  try {
    const result = await deps.slangLookup(queryInput, signal);
    settle(true);

    if (isSlangLookupGap(queryInput, result)) {
      try {
        deps.onSlangLookupGap?.({
          conversationId: input.feedbackConversationId ?? (scope.conversationId as unknown as ConversationId),
          round: scope.round,
          input: queryInput,
          result,
        } satisfies SlangLookupGapEvent);
      } catch {
        // 观察回调异常不得影响主工具返回
      }
    }

    const degradedNote = result.degraded ? (messages["slang_degraded_note"] ?? "，向量已降级为词面检索") : "";
    const bridgeStatus =
      clues.length === 0
        ? (messages["slang_bridge_not_needed"] ?? "无需桥接")
        : result.bridgeMatched
          ? (messages["slang_bridge_matched"] ?? "已桥接")
          : (messages["slang_bridge_unmatched"] ?? "未桥接");
    const emptyField = messages["slang_empty_field"] ?? "无";
    const lines: string[] = [];

    if (result.hits.length > 0) {
      lines.push(
        renderTemplate(messages["slang_hit_header"] ?? "热梗百科命中（置信度：{{matchLevel}}，桥接：{{bridgeStatus}}{{degradedNote}}）：", {
          matchLevel: result.matchLevel,
          bridgeStatus,
          degradedNote,
        }),
      );
      for (let i = 0; i < result.hits.length; i++) {
        const hit = result.hits[i]!;
        lines.push(
          renderTemplate(
            messages["slang_hit_entry"] ??
              "{{index}}. {{canonicalName}}（{{kind}}）\n   别名：{{aliases}}\n   关联实体：{{entities}}\n   关联意象：{{associations}}\n   释义：{{meaning}}\n   玩法：{{usageHint}}",
            {
              index: String(i + 1),
              canonicalName: hit.entry.canonicalName,
              kind: hit.entry.kind,
              aliases: hit.entry.aliases.length > 0 ? hit.entry.aliases.join("、") : emptyField,
              entities: hit.entry.entities.length > 0 ? hit.entry.entities.join("、") : emptyField,
              associations: hit.entry.associations.length > 0 ? hit.entry.associations.join("、") : emptyField,
              meaning: hit.entry.meaning,
              usageHint: hit.entry.usageHint || emptyField,
            },
          ),
        );
      }
    } else {
      lines.push(
        renderTemplate(messages["slang_miss_header"] ?? "热梗百科未直接闭环（置信度：{{matchLevel}}{{degradedNote}}）。", {
          matchLevel: result.matchLevel,
          degradedNote,
        }),
      );
    }

    if (result.relatedEntries && result.relatedEntries.length > 0) {
      lines.push(
        renderTemplate(messages["slang_related_line"] ?? "关联词条（可按需继续查询）：{{entries}}", {
          entries: result.relatedEntries.join("、"),
        }),
      );
    }

    if (result.suggestedSearchQueries.length > 0) {
      lines.push(messages["slang_suggest_header"] ?? "建议改用 search 核实，参考搜词：");
      for (const q of result.suggestedSearchQueries) {
        lines.push(`- ${q}`);
      }
    }

    return { output: [{ type: "text", text: lines.join("\n") }] };
  } catch (error) {
    settle(false);
    throw error;
  }
}

export function createSlangLookupTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SlangLookupArgs>(manifest),
    execute: async (args, api, context) => {
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      if (round === undefined || round === null) {
        throw new Error(deps.prompts.messages["slang_round_missing"] ?? "当前轮次不可用，无法查询热梗百科");
      }
      // 主鱼：round 派生 scopeKey（对象按身份编号，与原 Object.is(state.round, round) 语义一致）；缺口回调带原始 conversationId
      return execSlangLookupKernel({
        args,
        scope: scopeOf(String(api.conversationId), round),
        deps,
        feedbackConversationId: api.conversationId,
        ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
      });
    },
  });
}
