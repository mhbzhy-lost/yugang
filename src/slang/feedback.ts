/**
 * 装配层无感反哺观察者：关联同会话同轮的 `slang_lookup` 缺口与通用 `search` 成功结果，
 * 脱敏后写入 `miss_log`，供夜间 ETL 自动提炼入库。
 *
 * 严格约束（Review Focus #5）：
 *  - 必须同时匹配 `conversationId` 与 `Object.is(gap.round, event.round)`，跨会话/跨轮绝不落库；
 *  - 全部写入文本必须经过 `sanitizeExternalText`；
 *  - 内存未闭环表限制容量上限（默认 256）与 TTL（默认 15 分钟）并自动淘汰，防止内存泄漏。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { sanitizeExternalText } from "../external/sanitize.ts";
import type { SearchSuccessEvent } from "../tools/types.ts";
import type { SlangStore } from "./store.ts";
import type { SlangLookupResult, SlangQueryInput } from "./types.ts";

const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_TTL_MS = 15 * 60_000;

export interface SlangFeedbackTracker {
  recordLookupGap(event: {
    conversationId: ConversationId;
    round: unknown;
    input: SlangQueryInput;
    result: SlangLookupResult;
  }): void;
  onSearchSuccess(event: SearchSuccessEvent): void;
  pendingGapCount(): number;
}

interface PendingGap {
  round: unknown;
  input: SlangQueryInput;
  createdAt: number;
}

/**
 * 判定一次 `slang_lookup` 是否存在知识缺口：
 * `none`/`low`，或有线索/非高置信度时 `bridgeMatched === false`。
 */
export function isSlangLookupGap(input: SlangQueryInput, result: SlangLookupResult): boolean {
  if (result.matchLevel === "none" || result.matchLevel === "low") return true;
  const hasClues = input.clues?.some((c) => c.trim().length > 0) ?? false;
  if (!result.bridgeMatched && (hasClues || result.matchLevel !== "high")) return true;
  return false;
}

function sanitizeTerms(values: readonly string[] | undefined, maxLen: number): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  for (const item of values) {
    const cleaned = sanitizeExternalText(item, { maxLen });
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function createSlangFeedbackTracker(
  store: SlangStore,
  options?: { now?: () => number; maxEntries?: number; ttlMs?: number },
): SlangFeedbackTracker {
  const now = options?.now ?? (() => Date.now());
  const maxEntries = Math.max(0, Math.floor(options?.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const ttlMs = Math.max(1, options?.ttlMs ?? DEFAULT_TTL_MS);
  const pending = new Map<ConversationId, PendingGap>();

  const pruneExpired = (nowMs: number): void => {
    for (const [convId, gap] of pending) {
      if (nowMs - gap.createdAt >= ttlMs) {
        pending.delete(convId);
      } else {
        // Map 按插入/更新时序维护 createdAt 单调递增，遇到未过期条目即可提前停止
        break;
      }
    }
  };

  return {
    recordLookupGap(event): void {
      if (!isSlangLookupGap(event.input, event.result)) return;
      if (event.round === undefined || event.round === null) return;
      const nowMs = now();
      pruneExpired(nowMs);
      if (maxEntries <= 0) return;

      if (pending.has(event.conversationId)) {
        pending.delete(event.conversationId);
      }
      while (pending.size >= maxEntries) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey === undefined) break;
        pending.delete(oldestKey);
      }

      pending.set(event.conversationId, {
        round: event.round,
        input: event.input,
        createdAt: nowMs,
      });
    },

    onSearchSuccess(event): void {
      const nowMs = now();
      pruneExpired(nowMs);
      const gap = pending.get(event.conversationId);
      if (!gap) return;
      if (!Object.is(gap.round, event.round)) return;

      const snippets = event.results
        .map((r) => {
          const title = sanitizeExternalText(r.title, { maxLen: 80 });
          const brief = sanitizeExternalText(r.brief, { maxLen: 200 });
          return sanitizeExternalText([title, brief].filter(Boolean).join("："), { maxLen: 240 });
        })
        .filter(Boolean);
      if (snippets.length === 0) return;

      const searchQueries = [sanitizeExternalText(event.query, { maxLen: 128 })].filter(Boolean);
      store.appendMissLog({
        entities: sanitizeTerms(gap.input.entities, 40),
        clues: sanitizeTerms(gap.input.clues, 40),
        query: sanitizeExternalText(gap.input.query ?? "", { maxLen: 128 }),
        searchQueries,
        snippets,
      });
    },

    pendingGapCount(): number {
      pruneExpired(now());
      return pending.size;
    },
  };
}
