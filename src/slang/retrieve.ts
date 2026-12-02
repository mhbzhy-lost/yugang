/**
 * Slang Wiki 四路混合检索引擎与缺口诊断。
 *
 * 召回路径：
 *  - 路 A（entity）：实体 / 别名 / 规范名精确锚定；
 *  - 路 B（association）：`associations` 与 `clues` 词面精确/子串命中 + 可选向量桥接（>= 0.68）；
 *  - 路 C（fts）：FTS5 CJK-bigram + 英文/数字词元召回；
 *  - 路 D（vector）：多视图向量余弦点积；embedder 缺失或非取消异常时静默降级 `degraded: true`。
 */
import { EmbeddingUnavailableError, type EmbeddingClient } from "./embed.ts";
import { normalizeTerm, type SlangStore } from "./store.ts";
import type {
  SlangEntry,
  SlangHit,
  SlangLookupResult,
  SlangMatchLevel,
  SlangQueryInput,
} from "./types.ts";

const DAY_MS = 86_400_000;
const RRF_K = 60;
const ENTITY_BONUS = 0.35;
const BRIDGE_BONUS = 0.40;
const SEASONAL_DECAY_DAYS = 90;
const SEASONAL_DECAY_FACTOR = 0.85;
const BRIDGE_VECTOR_THRESHOLD = 0.68;
const HIGH_VECTOR_THRESHOLD = 0.72;
const MEDIUM_VECTOR_THRESHOLD = 0.55;
const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 5;
const RECALL_TOP_K = 20;
const MAX_SUGGESTED_QUERIES = 2;

const SOURCE_ORDER: readonly ("entity" | "association" | "fts" | "vector")[] = [
  "entity",
  "association",
  "fts",
  "vector",
];

interface CandidateState {
  entry: SlangEntry;
  rrfScore: number;
  entityMatched: boolean;
  bridgeMatched: boolean;
  matchedAssociations: string[];
  vectorScore: number;
  bridgeVectorScore: number;
  sources: Set<"entity" | "association" | "fts" | "vector">;
}

function dedupeTerms(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeTerm(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function toAbortError(reason: unknown): Error {
  if (isAbortError(reason)) return reason as Error;
  const message = reason instanceof Error ? reason.message : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function redactErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "***")
    .slice(0, 200);
}

function matchLexicalAssociations(entry: SlangEntry, normalizedClues: readonly string[]): string[] {
  if (normalizedClues.length === 0 || entry.associations.length === 0) return [];
  const matched: string[] = [];
  const seen = new Set<string>();

  for (const assoc of entry.associations) {
    const normAssoc = normalizeTerm(assoc);
    if (!normAssoc) continue;
    const hit = normalizedClues.some((normClue) => {
      if (normClue === normAssoc) return true;
      if (normAssoc.length >= 2 && normClue.length >= 2) {
        return normClue.includes(normAssoc) || normAssoc.includes(normClue);
      }
      return false;
    });
    if (hit && !seen.has(assoc)) {
      seen.add(assoc);
      matched.push(assoc);
    }
  }
  return matched;
}

function hasExactNameOrAliasInQuery(entry: SlangEntry, normalizedQuery: string): boolean {
  if (!normalizedQuery) return false;
  const terms = [entry.canonicalName, ...entry.aliases];
  for (const raw of terms) {
    const norm = normalizeTerm(raw);
    if (!norm) continue;
    if (norm === normalizedQuery) return true;
    if (norm.length >= 2 && normalizedQuery.includes(norm)) return true;
  }
  return false;
}

function computeMatchLevel(
  top1: CandidateState | undefined,
  entities: readonly string[],
  clues: readonly string[],
  normalizedQuery: string,
): SlangMatchLevel {
  if (!top1) return "none";

  const hasBridgeGap = entities.length > 0 && clues.length > 0 && !top1.bridgeMatched;
  if (hasBridgeGap) {
    return top1.entityMatched || top1.vectorScore >= MEDIUM_VECTOR_THRESHOLD ? "medium" : "low";
  }

  const exactLexicalHit =
    hasExactNameOrAliasInQuery(top1.entry, normalizedQuery) &&
    (entities.length === 0 || top1.entityMatched) &&
    (clues.length === 0 || top1.bridgeMatched);

  if (
    (top1.entityMatched && (top1.bridgeMatched || clues.length === 0)) ||
    exactLexicalHit ||
    top1.vectorScore >= HIGH_VECTOR_THRESHOLD
  ) {
    return "high";
  }

  if (top1.entityMatched || top1.bridgeMatched || top1.vectorScore >= MEDIUM_VECTOR_THRESHOLD) {
    return "medium";
  }

  return "low";
}

/**
 * 依据结构化查询生成最多 2 条去重的兜底搜索建议。
 */
export function suggestSearchQueries(input: SlangQueryInput): string[] {
  const entities = dedupeTerms(input.entities);
  const clues = dedupeTerms(input.clues);
  const query = (input.query ?? "").trim();
  const entity0 = entities[0];
  const clue0 = clues[0];

  const candidates: string[] = [];
  if (entity0 && clue0) {
    candidates.push(`${entity0} ${clue0} 什么梗`);
    candidates.push(`${entity0} 外号 梗 调侃`);
  } else if (entity0) {
    if (query && normalizeTerm(query) !== normalizeTerm(entity0)) {
      candidates.push(`${query} 什么梗 出处`);
    } else {
      candidates.push(`${entity0} 什么梗`);
    }
    candidates.push(`${entity0} 外号 梗 调侃`);
  } else if (clue0) {
    if (query) {
      candidates.push(`${query} 什么梗 出处`);
    } else {
      candidates.push(`${clue0} 什么梗 出处`);
    }
    if (query && normalizeTerm(query) !== normalizeTerm(clue0)) {
      candidates.push(`${clue0} 什么梗`);
    }
  } else if (query) {
    candidates.push(`${query} 什么梗 出处`);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    const trimmed = item.trim().replace(/\s+/g, " ");
    const norm = normalizeTerm(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= MAX_SUGGESTED_QUERIES) break;
  }
  return out;
}

/**
 * 执行四路混合热梗检索，并在高置信度命中时更新命中计数与保活时间戳。
 */
export async function retrieveSlang(
  store: SlangStore,
  embedder: EmbeddingClient | undefined,
  input: SlangQueryInput,
  options?: { now?: () => number; signal?: AbortSignal },
): Promise<SlangLookupResult> {
  if (options?.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }

  const nowMs = (options?.now ?? (() => Date.now()))();
  const entities = dedupeTerms(input.entities);
  const clues = dedupeTerms(input.clues);
  const query = (input.query ?? "").trim();
  const normalizedQuery = normalizeTerm(query);
  const limit = clampLimit(input.limit);

  if (entities.length === 0 && clues.length === 0 && query.length === 0) {
    return {
      hits: [],
      matchLevel: "none",
      bridgeMatched: false,
      suggestedSearchQueries: [],
      degraded: false,
    };
  }

  const candidates = new Map<string, CandidateState>();
  const ensureCandidate = (entry: SlangEntry): CandidateState => {
    let state = candidates.get(entry.id);
    if (!state) {
      state = {
        entry,
        rrfScore: 0,
        entityMatched: false,
        bridgeMatched: false,
        matchedAssociations: [],
        vectorScore: 0,
        bridgeVectorScore: 0,
        sources: new Set(),
      };
      candidates.set(entry.id, state);
    }
    return state;
  };

  // 路 A：实体 / 别名 / 规范名精确锚定
  const anchorTerms = dedupeTerms([...entities, ...(query ? [query] : [])]);
  for (const entry of store.findByEntityOrAlias(anchorTerms)) {
    const state = ensureCandidate(entry);
    if (!state.entityMatched) {
      state.entityMatched = true;
      state.rrfScore += 1 / (RRF_K + 1);
      state.sources.add("entity");
    }
  }

  // 路 C：FTS5 词面召回
  const ftsTerms = dedupeTerms([...(query ? [query] : []), ...entities, ...clues]);
  const ftsHits = store.searchFts(ftsTerms, RECALL_TOP_K);
  for (let i = 0; i < ftsHits.length; i++) {
    const hit = ftsHits[i]!;
    const entry = store.getEntry(hit.entryId);
    if (!entry || entry.archived) continue;
    const state = ensureCandidate(entry);
    state.rrfScore += 1 / (RRF_K + i + 1);
    state.sources.add("fts");
  }

  // 路 D & 路 B 向量桥接
  let degraded = false;
  let degradedReason: string | undefined;

  if (!embedder) {
    degraded = true;
    degradedReason = "embedding_not_configured";
  } else {
    const queryParts = [
      query,
      ...entities.filter((e) => !query.includes(e)),
      ...clues.filter((c) => !query.includes(c)),
    ].filter(Boolean);
    const mainQueryText = queryParts.join(" ").trim();

    const entityNormSet = new Set(entities.map(normalizeTerm));
    const distinctClues = clues.filter((c) => !entityNormSet.has(normalizeTerm(c)));
    const bridgeTexts: string[] = [];
    if (distinctClues.length > 1) {
      bridgeTexts.push(distinctClues.join(" "));
    }
    for (const c of distinctClues) {
      if (bridgeTexts.length >= 9) break;
      bridgeTexts.push(c);
    }

    const textsToEmbed = [mainQueryText, ...bridgeTexts];
    try {
      const vectors = await embedder.embedTexts(textsToEmbed, options?.signal);
      if (options?.signal?.aborted) {
        throw toAbortError(options.signal.reason);
      }

      const mainVec = vectors[0];
      if (!mainVec || mainVec.length === 0) {
        degraded = true;
        degradedReason = "embedding_empty_response";
      } else {
        const vecHits = store.searchVectors(mainVec, RECALL_TOP_K);
        for (let i = 0; i < vecHits.length; i++) {
          const hit = vecHits[i]!;
          const entry = store.getEntry(hit.entryId);
          if (!entry || entry.archived) continue;
          const state = ensureCandidate(entry);
          state.rrfScore += 1 / (RRF_K + i + 1);
          if (hit.score > state.vectorScore) {
            state.vectorScore = hit.score;
          }
          state.sources.add("vector");
        }

        const clueVectors: Float32Array[] = [];
        for (let idx = 1; idx < vectors.length; idx++) {
          const clueVec = vectors[idx];
          if (!clueVec || clueVec.length === 0) continue;
          clueVectors.push(clueVec);
          const bridgeHits = store.searchVectors(clueVec, RECALL_TOP_K, { views: ["association"] });
          for (const hit of bridgeHits) {
            const entry = store.getEntry(hit.entryId);
            if (!entry || entry.archived) continue;
            const state = ensureCandidate(entry);
            if (hit.score > state.bridgeVectorScore) {
              state.bridgeVectorScore = hit.score;
            }
          }
        }

        // 确保已被其他路召回的候选不因路 B 全局 Top-20 截断而漏掉 association 视图向量比对
        for (const state of candidates.values()) {
          for (const clueVec of clueVectors) {
            const score = store.scoreEntryView(state.entry.id, "association", clueVec);
            if (score !== undefined && score > state.bridgeVectorScore) {
              state.bridgeVectorScore = score;
            }
          }
        }
      }
    } catch (error) {
      if (options?.signal?.aborted || isAbortError(error)) {
        throw isAbortError(error) ? error : toAbortError(options?.signal?.reason);
      }
      degraded = true;
      if (error instanceof EmbeddingUnavailableError) {
        degradedReason = `${error.reason}: ${redactErrorText(error.message)}`;
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        degradedReason = redactErrorText(msg) || "embedding_error";
      }
    }
  }

  // 路 B：关联意象桥接判定、奖分融合与 seasonal 90 天衰减
  const normalizedClues = clues.map(normalizeTerm).filter(Boolean);
  const scored: { state: CandidateState; score: number }[] = [];

  for (const state of candidates.values()) {
    const matchedAssociations = matchLexicalAssociations(state.entry, normalizedClues);
    state.matchedAssociations = matchedAssociations;

    const rawBridgeHit =
      matchedAssociations.length > 0 || state.bridgeVectorScore >= BRIDGE_VECTOR_THRESHOLD;
    const entitySideReady =
      entities.length === 0 || state.entityMatched || state.vectorScore >= HIGH_VECTOR_THRESHOLD;

    if (rawBridgeHit && entitySideReady) {
      state.bridgeMatched = true;
      state.sources.add("association");
    }

    let score = state.rrfScore;
    if (state.entityMatched) score += ENTITY_BONUS;
    if (state.bridgeMatched) score += BRIDGE_BONUS;

    if (state.entry.volatility === "seasonal") {
      const lastActivityAt = state.entry.lastHitAt ?? state.entry.createdAt;
      if (nowMs - lastActivityAt > SEASONAL_DECAY_DAYS * DAY_MS) {
        score *= SEASONAL_DECAY_FACTOR;
      }
    }

    scored.push({ state, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.state.entry.confidence !== a.state.entry.confidence) {
      return b.state.entry.confidence - a.state.entry.confidence;
    }
    if (b.state.entry.updatedAt !== a.state.entry.updatedAt) {
      return b.state.entry.updatedAt - a.state.entry.updatedAt;
    }
    return a.state.entry.id.localeCompare(b.state.entry.id);
  });

  const topScored = scored.slice(0, limit);
  const top1State = topScored[0]?.state;
  const matchLevel = computeMatchLevel(top1State, entities, clues, normalizedQuery);
  const bridgeMatched = top1State ? top1State.bridgeMatched : false;

  if (top1State && matchLevel === "high") {
    store.recordHit(top1State.entry.id, nowMs);
    top1State.entry = store.getEntry(top1State.entry.id) ?? top1State.entry;
  }

  const hits: SlangHit[] = topScored.map(({ state, score }) => ({
    entry: state.entry,
    score,
    entityMatched: state.entityMatched,
    bridgeMatched: state.bridgeMatched,
    matchedAssociations: state.matchedAssociations,
    sources: SOURCE_ORDER.filter((s) => state.sources.has(s)),
  }));

  const needsSearchSuggestion =
    matchLevel === "none" ||
    matchLevel === "low" ||
    (entities.length > 0 && clues.length > 0 && !bridgeMatched);

  // 1 跳关联词条提示：不影响 hits 排序与 matchLevel / recordHit 语义
  const hitIds = hits.map((h) => h.entry.id);
  const related =
    hitIds.length > 0
      ? store.getRelatedEntries(hitIds, { limit: 5, excludeIds: new Set(hitIds) })
      : [];

  return {
    hits,
    matchLevel,
    bridgeMatched,
    suggestedSearchQueries: needsSearchSuggestion ? suggestSearchQueries(input) : [],
    degraded,
    ...(degradedReason !== undefined ? { degradedReason } : {}),
    ...(related.length > 0 ? { relatedEntries: related.map((r) => r.canonicalName) } : {}),
  };
}
