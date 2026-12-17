/**
 * 零人工审核全自动 ETL 流水线（S3 + C4 + S7 + S10）。
 *
 * 流程：
 *   1. `miss_log` 批量提炼：单次 `extractJson` 批量处理全部 pending 记录，通过 `guard.ts` 后合并/入库（seed / manual 词条不接收
 *      自动来源的语义合并），并标记 `ingested` / `ignored`；
 *   2. `sixty` 多平台热榜筛梗：拉取并聚类过滤候选标题，单次 `extractJson` 提炼并经 `guard.ts` 准入；
 *   3. 事务外三视图向量计算与去重合并：若 `embedder` 缺失或失败，传 `vectors = undefined` 让 `SlangStore.upsertEntry` 自动清空旧向量防漂移；
 *   4. 末尾触发 `store.archiveStale(now())` 与写入 `meta.last_sync_at`。
 */
import type { SlangHotlistSourceId } from "../fish-config.ts";
import { isAbortError, toAbortError } from "../lib/abort.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { renderTemplate } from "../prompt/index.ts";
import { localDay } from "../records/usage.ts";
import type { EmbeddingClient } from "./embed.ts";
import { mergeSlangEntry, validateAutoSlangCandidate } from "./guard.ts";
import { fetchSlangHotlistCandidates } from "./hotlist.ts";
import { normalizeTerm, type SlangStore } from "./store.ts";
import type {
  SlangEntry,
  SlangEntryInput,
  SlangMissRecord,
  SlangVectorView,
} from "./types.ts";

export interface SlangSyncReport {
  missesProcessed: number;
  hotlistFetched: number;
  ingested: number;
  merged: number;
  rejected: number;
  archived: number;
}

const SEMANTIC_MERGE_THRESHOLD = 0.86;

/** 三视图向量化文本（entity_alias / association / meaning）；wiki 批量导入复用同一份。 */
export function buildEntryViewTexts(entry: SlangEntryInput): [string, string, string] {
  const entityAlias = [entry.canonicalName, ...entry.aliases, ...entry.entities].filter(Boolean).join(" ");
  const association = [...entry.entities, ...entry.associations, entry.usageHint].filter(Boolean).join(" ");
  const meaning = `${entry.canonicalName} ${entry.meaning}`.trim();
  return [entityAlias || entry.canonicalName, association || entry.canonicalName, meaning || entry.canonicalName];
}

async function computeEntryVectors(
  embedder: EmbeddingClient | undefined,
  entry: SlangEntryInput,
  signal?: AbortSignal,
): Promise<Partial<Record<SlangVectorView, Float32Array>> | undefined> {
  if (!embedder) return undefined;
  try {
    const texts = buildEntryViewTexts(entry);
    const vecs = await embedder.embedTexts(texts, signal);
    if (vecs.length !== 3) return undefined;
    return {
      entity_alias: vecs[0],
      association: vecs[1],
      meaning: vecs[2],
    };
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    return undefined;
  }
}

function parseExtractJson(rawText: string): { entries: unknown[] } | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  const tryParse = (text: string): unknown | undefined => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };

  let parsed = tryParse(trimmed);
  if (parsed === undefined) {
    const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenceMatch) {
      parsed = tryParse(fenceMatch[1]!.trim());
    }
  }
  if (parsed === undefined) {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      parsed = tryParse(trimmed.slice(start, end + 1));
    }
  }
  if (parsed === undefined) return undefined;

  if (Array.isArray(parsed)) {
    return { entries: parsed };
  }
  if (parsed && typeof parsed === "object") {
    const rec = parsed as { entries?: unknown; candidates?: unknown };
    if (Array.isArray(rec.entries)) return { entries: rec.entries };
    if (Array.isArray(rec.candidates)) return { entries: rec.candidates };
    return { entries: [] };
  }
  return undefined;
}

function findSemanticMatch(
  store: SlangStore,
  vectors: Partial<Record<SlangVectorView, Float32Array>> | undefined,
): SlangEntry | undefined {
  if (!vectors) return undefined;
  let bestId: string | undefined;
  let bestScore = -Infinity;

  for (const view of ["meaning", "entity_alias"] as const) {
    const vec = vectors[view];
    if (!vec) continue;
    const hits = store.searchVectors(vec, 3);
    const top = hits[0];
    if (top && top.score > bestScore) {
      bestScore = top.score;
      bestId = top.entryId;
    }
  }

  if (bestId && bestScore >= SEMANTIC_MERGE_THRESHOLD) {
    return store.getEntry(bestId);
  }
  return undefined;
}

async function upsertWithDedupe(
  store: SlangStore,
  embedder: EmbeddingClient | undefined,
  candidate: SlangEntryInput,
  reason: "web_feedback" | "hotlist",
  signal?: AbortSignal,
): Promise<"ingested" | "merged" | "rejected"> {
  const initialVectors = await computeEntryVectors(embedder, candidate, signal);
  const exact = store.findByCanonicalName(candidate.canonicalName);
  // 特权隔离（F-cc20ccdef3d7）：自动来源（web_feedback / hotlist）不得仅凭语义相似向 seed / manual 词条并入未验证的别名与实体；
  // 命中特权词条时跳过合并，按独立低权条目（自动来源 + 强制 ephemeral，已是准入后的形态）入库
  const semantic = exact === undefined ? findSemanticMatch(store, initialVectors) : undefined;
  const existing = exact ?? (semantic !== undefined && !isPrivilegedSlangEntry(semantic) ? semantic : undefined);

  if (existing) {
    const merged = mergeSlangEntry(existing, candidate);
    const mergedVectors = await computeEntryVectors(embedder, merged, signal);
    store.upsertEntry(merged, mergedVectors, `${reason}_merge`);
    if (embedder && mergedVectors) {
      store.setMeta("embedding_model", embedder.modelId);
      store.setMeta("embedding_dim", String(embedder.dimensions));
    }
    return "merged";
  }

  // 跳过合并的候选若与现有词条撞 id（如模型自带 id 指向被保护的词条），独立入库会覆盖它：宁可拒收；
  // 撞上的若是同 id 的已归档旧条目则放行（再次翻红的重激活语义与无语义命中时一致）。
  // 撞 id 检查对未命中 exact 的自动来源候选无条件执行（F-af4ffccf3087）：无 embedder 或无语义命中时
  // 模型自带的 rawId 同样会整条覆盖已有的未归档 seed / manual 词条，不能只在有语义命中时才查
  const taken = store.getEntry(candidate.id);
  if (taken !== undefined && !taken.archived) return "rejected";
  store.upsertEntry(candidate, initialVectors, reason);
  if (embedder && initialVectors) {
    store.setMeta("embedding_model", embedder.modelId);
    store.setMeta("embedding_dim", String(embedder.dimensions));
  }
  return "ingested";
}

/** 特权词条：seed（种子）/ manual（人工核对）的释义、别名与实体不接收自动来源的语义合并。 */
function isPrivilegedSlangEntry(entry: SlangEntry): boolean {
  return entry.sourceKind === "seed" || entry.sourceKind === "manual";
}

function resolveMissId(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const val = (raw as { miss_id?: unknown; missId?: unknown }).miss_id ?? (raw as { missId?: unknown }).missId;
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return undefined;
}

function extractRawAnchors(raw: unknown): Pick<SlangEntryInput, "canonicalName" | "entities"> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawCanonical = rec.canonical_name ?? rec.canonicalName;
  if (typeof rawCanonical !== "string") return undefined;
  const canonicalName = sanitizeExternalText(rawCanonical, { maxLen: 200 });
  if (!canonicalName) return undefined;
  const entities: string[] = [];
  if (Array.isArray(rec.entities)) {
    for (const item of rec.entities) {
      if (typeof item === "string") {
        const cleaned = sanitizeExternalText(item, { maxLen: 200 });
        if (cleaned) entities.push(cleaned);
      }
    }
  }
  return { canonicalName, entities };
}

function missOverlapsEntry(
  miss: SlangMissRecord,
  entry: Pick<SlangEntryInput, "canonicalName" | "entities">,
): boolean {
  const anchors = [entry.canonicalName, ...entry.entities]
    .map((s) => normalizeTerm(s))
    .filter((s) => s.length > 0);
  if (anchors.length === 0) return false;
  for (const snippet of miss.snippets) {
    const norm = normalizeTerm(sanitizeExternalText(snippet, { maxLen: 500 }));
    if (!norm) continue;
    for (const anchor of anchors) {
      if (norm.includes(anchor)) return true;
    }
  }
  return false;
}

export async function runSlangSync(deps: {
  store: SlangStore;
  embedder?: EmbeddingClient;
  extractJson: (prompt: string, signal?: AbortSignal) => Promise<string>;
  promptTemplate: string;
  hotlistSources: readonly SlangHotlistSourceId[];
  maxMissPerSync: number;
  api60sRoot?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<SlangSyncReport> {
  if (deps.signal?.aborted) {
    throw toAbortError(deps.signal.reason);
  }

  const now = deps.now ?? (() => Date.now());
  const today = localDay(now());

  let missesProcessed = 0;
  let hotlistFetched = 0;
  let ingested = 0;
  let merged = 0;
  let rejected = 0;

  // 1. 批量处理全部 pending miss_log（单次 extractJson 调用）
  const pendingMisses = deps.store.listPendingMisses(deps.maxMissPerSync);
  if (pendingMisses.length > 0) {
    const missById = new Map<number, SlangMissRecord>(pendingMisses.map((m) => [m.id, m]));
    const payload = pendingMisses.map((m) => ({
      miss_id: m.id,
      entities: m.entities.map((e) => sanitizeExternalText(e, { maxLen: 80 })).filter(Boolean),
      clues: m.clues.map((c) => sanitizeExternalText(c, { maxLen: 80 })).filter(Boolean),
      query: sanitizeExternalText(m.query, { maxLen: 160 }),
      search_queries: m.searchQueries.map((q) => sanitizeExternalText(q, { maxLen: 160 })).filter(Boolean),
      snippets: m.snippets.map((s) => sanitizeExternalText(s, { maxLen: 300 })).filter(Boolean),
    }));

    const prompt = renderTemplate(deps.promptTemplate, {
      source_kind: "web_feedback",
      payload: JSON.stringify(payload),
      today,
    });
    const rawOutput = await deps.extractJson(prompt, deps.signal);
    const parsed = parseExtractJson(rawOutput);
    const ingestedMissIds = new Set<number>();

    if (parsed) {
      for (const rawItem of parsed.entries) {
        if (deps.signal?.aborted) throw toAbortError(deps.signal.reason);
        const missId = resolveMissId(rawItem);
        let targetMiss: SlangMissRecord | undefined;
        let matchedMisses: SlangMissRecord[] = [];
        if (missId !== undefined) {
          targetMiss = missById.get(missId);
        } else if (pendingMisses.length === 1) {
          targetMiss = pendingMisses[0];
        } else {
          const rawAnchors = extractRawAnchors(rawItem);
          if (rawAnchors) {
            matchedMisses = pendingMisses.filter((m) => missOverlapsEntry(m, rawAnchors));
          }
        }
        const snippets = targetMiss
          ? targetMiss.snippets
          : matchedMisses.length > 0
            ? matchedMisses.flatMap((m) => m.snippets)
            : [];

        const decision = validateAutoSlangCandidate(rawItem, "web_feedback", { snippets });
        if (!decision.ok) {
          rejected += 1;
          continue;
        }

        const outcome = await upsertWithDedupe(
          deps.store,
          deps.embedder,
          decision.entry,
          "web_feedback",
          deps.signal,
        );
        if (outcome === "rejected") {
          rejected += 1;
          continue;
        }
        if (outcome === "merged") merged += 1;
        else ingested += 1;

        if (targetMiss) {
          ingestedMissIds.add(targetMiss.id);
        } else {
          for (const m of matchedMisses) {
            if (missOverlapsEntry(m, decision.entry)) ingestedMissIds.add(m.id);
          }
        }
      }

      const processedAt = now();
      for (const miss of pendingMisses) {
        deps.store.markMissStatus(miss.id, ingestedMissIds.has(miss.id) ? "ingested" : "ignored", processedAt);
        missesProcessed += 1;
      }
    }
  }

  // 2. sixty 多平台热榜筛梗
  if (deps.hotlistSources.length > 0) {
    const hotCandidates = await fetchSlangHotlistCandidates({
      api60sRoot: deps.api60sRoot,
      sources: deps.hotlistSources,
      fetchImpl: deps.fetchImpl,
      signal: deps.signal,
    });
    hotlistFetched = hotCandidates.length;

    if (hotCandidates.length > 0) {
      const payload = hotCandidates.map((c) => ({
        title: c.title,
        sources: c.sources,
        cross_source_count: c.crossSourceCount,
      }));
      const prompt = renderTemplate(deps.promptTemplate, {
        source_kind: "hotlist",
        payload: JSON.stringify(payload),
        today,
      });
      const rawOutput = await deps.extractJson(prompt, deps.signal);
      const parsed = parseExtractJson(rawOutput);
      if (parsed) {
        for (const rawItem of parsed.entries) {
          if (deps.signal?.aborted) throw toAbortError(deps.signal.reason);
          const decision = validateAutoSlangCandidate(rawItem, "hotlist");
          if (!decision.ok) {
            rejected += 1;
            continue;
          }
          const outcome = await upsertWithDedupe(
            deps.store,
            deps.embedder,
            decision.entry,
            "hotlist",
            deps.signal,
          );
          if (outcome === "rejected") rejected += 1;
          else if (outcome === "merged") merged += 1;
          else ingested += 1;
        }
      }
    }
  }

  // 3. 末尾触发 Auto-TTL 归档与 miss_log 留存清理
  const syncAt = now();
  const archiveRes = deps.store.archiveStale(syncAt);
  deps.store.setMeta("last_sync_at", String(syncAt));

  // 词条有新增/合并/归档时同步重建 1 跳关联边，保持 entry_edges 与活跃词条一致
  if (ingested > 0 || merged > 0 || archiveRes.archivedIds.length > 0) {
    deps.store.rebuildEdges();
  }

  return {
    missesProcessed,
    hotlistFetched,
    ingested,
    merged,
    rejected,
    archived: archiveRes.archivedIds.length,
  };
}
