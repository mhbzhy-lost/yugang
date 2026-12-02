/**
 * slang_lookup —— 互联网热梗百科结构化检索工具（恒注册，deferred: true）。
 *
 * 契约要点：
 *  - 恒注册：绝不因 `deps.slangLookup` 缺失返回 undefined（保证活跃 TOOL.md 与注册工具一致）；
 *    `deps.slangEnabled?.() === false` 时抛 `slang_disabled`，缺 `deps.slangLookup` 时抛 `slang_unavailable`。
 *  - 配额：复用 `LiveDoc.run.inputs[0]` 与 `Object.is` 轮标识，每会话每轮最多调用 3 次；
 *    调用前同步原子占位，异常释放占位。
 *  - 缺口通知：未闭环（`none`/`low` 或非高置信/有线索时 `bridgeMatched === false`）触发 `onSlangLookupGap`
 *    （异常隔离），供装配层 `feedback.ts` 无感收集后续 `search` 反哺。
 */
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { isSlangLookupGap } from "../../slang/feedback.ts";
import type { SlangQueryInput } from "../../slang/types.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 每会话每轮允许调用 slang_lookup 的最大次数。 */
export const SLANG_MAX_PER_ROUND = 3;

const MAX_ENTITIES = 5;
const MAX_CLUES = 6;
const MAX_QUERY_LEN = 128;

interface SlangLookupArgs {
  entities?: string[];
  clues?: string[];
  query?: string;
  limit?: number;
}

type SlangRoundState = { round: unknown; inFlight: number; succeeded: number };

const SLANG_LOOKUPS = new Map<ConversationId, SlangRoundState>();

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

export function createSlangLookupTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  const messages = deps.prompts.messages;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SlangLookupArgs>(manifest),
    execute: async (args, api, context) => {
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

      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      if (round === undefined || round === null) {
        throw new Error(messages["slang_round_missing"] ?? "当前轮次不可用，无法查询热梗百科");
      }

      // 检查与占位之间没有 await：同轮并发调用在 await 前同步占位，超额立即拒绝。
      let state = SLANG_LOOKUPS.get(api.conversationId);
      if (state === undefined || !Object.is(state.round, round)) {
        state = { round, inFlight: 0, succeeded: 0 };
        SLANG_LOOKUPS.set(api.conversationId, state);
      }
      if (state.inFlight + state.succeeded >= SLANG_MAX_PER_ROUND) {
        throw new Error(messages["slang_limit"] ?? "这一轮已经查过 3 次热梗了，先用已知结果或改用 search 核实");
      }
      state.inFlight += 1;
      const entry = state;
      let settled = false;
      const settle = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (SLANG_LOOKUPS.get(api.conversationId) !== entry) return;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        if (ok) {
          entry.succeeded += 1;
        } else if (entry.inFlight === 0 && entry.succeeded === 0) {
          SLANG_LOOKUPS.delete(api.conversationId);
        }
      };

      const input: SlangQueryInput = {
        ...(entities.length > 0 ? { entities } : {}),
        ...(clues.length > 0 ? { clues } : {}),
        ...(query.length > 0 ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };

      try {
        const result = await deps.slangLookup(input, context?.abortSignal);
        settle(true);

        if (isSlangLookupGap(input, result)) {
          try {
            deps.onSlangLookupGap?.({
              conversationId: api.conversationId,
              round,
              input,
              result,
            });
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
    },
  });
}
