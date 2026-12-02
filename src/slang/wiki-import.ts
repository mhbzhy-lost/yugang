/**
 * 开源梗百科（CHIME 等）批量结构化分析导入引擎。
 *
 * 流程：
 *   1. `parseChimeDataset` 解析并清洗 `yuboxie/chime` JSON 数组，按归一化 `meme` 去重；
 *   2. 断点续传预筛：已完整导入（wiki 且已有向量；--no-embed 时 wiki 即视为完整）的条目直接跳过，
 *      不消耗 LLM 调用，实现秒级续跑；`force` 关闭该闸；
 *   3. 按 `batchSize` 分批、`concurrency` 并发调用 `enrichBatch`（models.main + prompt/slang-wiki-enrich.md），
 *      单批失败自动重试 1 次，仍失败计入 `failedBatches` 并继续后续批次，绝不中断整个导入；
 *   4. 每条输出经 `validateWikiSlangCandidate` 四道防污染闸门（隐藏符→清洗→NFKC 安全检→长度校验），
 *      固定 `sourceKind: "wiki"`、`volatility: "evergreen"`、`confidence: 0.85`；
 *   5. 同名已有词条（含 seed）走 `mergeSlangEntry` 增量补全并保持原 sourceKind 高优先级；
 *   6. 校验通过的批次在**事务外**批量计算三视图向量（S11），再逐条 `store.upsertEntry` 短事务写入；
 *      embedder 缺失或失败时传 `vectors = undefined` 清空旧向量防漂移（C4）。
 */
import { createHash } from "node:crypto";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { renderTemplate } from "../prompt/index.ts";
import { localDay } from "../records/usage.ts";
import type { EmbeddingClient } from "./embed.ts";
import { buildEntryViewTexts } from "./etl.ts";
import { mergeSlangEntry, validateWikiSlangCandidate } from "./guard.ts";
import { normalizeTerm, type SlangStore } from "./store.ts";
import type { SlangEntry, SlangEntryInput, SlangVectorView } from "./types.ts";

export interface RawWikiMeme {
  meme: string;
  meaning: string;
  origin: string;
  examples: string[];
  type?: string;
  /** 萌百等百科信息框提取的别名（其他表述），随 payload 透传给 LLM 参考。 */
  infoboxAliases?: string[];
  /** 来源分类（如萌百 Category:中国网络流行语句），随 payload 透传。 */
  sourceCategory?: string;
}

export interface WikiImportReport {
  total: number;
  batches: number;
  ingested: number;
  merged: number;
  skipped: number;
  rejected: number;
  failedBatches: number;
  vectorized: number;
}

const RAW_MEME_MAX = 80;
const RAW_TEXT_MAX = 600;
const RAW_EXAMPLE_MAX = 200;
const RAW_EXAMPLES_CAP = 3;
const RAW_TYPE_MAX = 40;
const MEANING_CAP = 120;
const USAGE_HINT_CAP = 80;

function truncateCodepoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}

/** 解析 yuboxie/chime JSON 数组：清洗字段、跳过非法项、按归一化 meme 去重（保留首条）。 */
export function parseChimeDataset(raw: unknown): RawWikiMeme[] {
  if (!Array.isArray(raw)) {
    throw new Error("CHIME 数据集根结构必须是 JSON 数组");
  }
  const out: RawWikiMeme[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.meme !== "string" || typeof rec.meaning !== "string") continue;
    const meme = sanitizeExternalText(rec.meme, { maxLen: RAW_MEME_MAX });
    const meaning = sanitizeExternalText(rec.meaning, { maxLen: RAW_TEXT_MAX });
    if (!meme || !meaning) continue;
    const norm = normalizeTerm(meme);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const origin = typeof rec.origin === "string" ? sanitizeExternalText(rec.origin, { maxLen: RAW_TEXT_MAX }) : "";
    const examples: string[] = [];
    if (Array.isArray(rec.examples)) {
      for (const ex of rec.examples) {
        if (typeof ex !== "string") continue;
        const cleaned = sanitizeExternalText(ex, { maxLen: RAW_EXAMPLE_MAX });
        if (!cleaned) continue;
        examples.push(cleaned);
        if (examples.length >= RAW_EXAMPLES_CAP) break;
      }
    }
    const type = typeof rec.type === "string" ? sanitizeExternalText(rec.type, { maxLen: RAW_TYPE_MAX }) : "";
    out.push({ meme, meaning, origin, examples, ...(type ? { type } : {}) });
  }
  return out;
}

/** 稳定主键：wiki-<idPrefix>-<sha256(normalizeTerm(canonicalName)).slice(0, 12)>，缺省 chime 保持向后兼容。 */
function stableWikiId(canonicalName: string, idPrefix = "chime"): string {
  const hash = createHash("sha256").update(normalizeTerm(canonicalName)).digest("hex").slice(0, 12);
  return `wiki-${idPrefix}-${hash}`;
}

/** 宽容解析 LLM 输出：纯数组 / 代码块围栏 / {entries:[...]} 包封均可。 */
function parseWikiJson(rawText: string): unknown[] | undefined {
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
    if (fenceMatch) parsed = tryParse(fenceMatch[1]!.trim());
  }
  if (parsed === undefined) {
    const start = trimmed.indexOf("[");
    const end = trimmed.lastIndexOf("]");
    if (start >= 0 && end > start) parsed = tryParse(trimmed.slice(start, end + 1));
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const rec = parsed as { entries?: unknown };
    if (Array.isArray(rec.entries)) return rec.entries;
  }
  return undefined;
}

/** skipLlm 模式：不经模型，直接由原始字段构造候选（仍过安全闸门）。 */
function buildSkipLlmCandidate(item: RawWikiMeme): Record<string, unknown> {
  return {
    canonical_name: item.meme,
    kind: "slang",
    aliases: item.infoboxAliases ?? [],
    entities: [],
    associations: [],
    meaning: truncateCodepoints(item.meaning, MEANING_CAP),
    usage_hint: truncateCodepoints(item.examples[0] ?? "", USAGE_HINT_CAP),
  };
}

/** 原始 wiki 模板噪声（半成品词条识别用，命中即需重富化）。 */
export const BROKEN_MEANING_NOISE_RE =
  /【用语信息】|格式与同类条目不符|内容中立性存疑|本条目需要|欢迎正在阅读这个条目的您|重定向/;

/** 半成品词条判定：entities/associations 全空、usageHint 为空，或 meaning 含原始 wiki 模板噪声。 */
export function isBrokenSlangEntry(
  entry: Pick<SlangEntryInput, "entities" | "associations" | "usageHint" | "meaning">,
): boolean {
  if (entry.entities.length === 0 && entry.associations.length === 0) return true;
  if (entry.usageHint.trim().length === 0) return true;
  return BROKEN_MEANING_NOISE_RE.test(entry.meaning);
}

/** 单批 LLM 富化（失败自动重试 1 次）：导入与重富化共用同一套 payload / 提示词 / 宽容解析。 */
async function enrichWikiBatchWithRetry(
  enrichBatch: (prompt: string, signal?: AbortSignal) => Promise<string>,
  promptTemplate: string,
  batch: readonly RawWikiMeme[],
  now: () => number,
  signal?: AbortSignal,
): Promise<unknown[] | undefined> {
  const payload = batch.map((item, index) => ({
    id: String(index),
    meme: item.meme,
    meaning: item.meaning,
    origin: item.origin,
    examples: item.examples,
    ...(item.type ? { type: item.type } : {}),
    ...(item.infoboxAliases && item.infoboxAliases.length > 0 ? { infoboxAliases: item.infoboxAliases } : {}),
    ...(item.sourceCategory ? { sourceCategory: item.sourceCategory } : {}),
  }));
  const prompt = renderTemplate(promptTemplate, {
    payload: JSON.stringify(payload),
    today: localDay(now()),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw toAbortError(signal.reason);
    try {
      const text = await enrichBatch(prompt, signal);
      const parsed = parseWikiJson(text);
      if (parsed) return parsed;
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
    }
  }
  return undefined;
}

/** LLM 输出按批内 id / 归一化梗名双通道映射回输入词条。 */
function indexWikiOutputs(outputs: readonly unknown[]): {
  byId: Map<string, Record<string, unknown>>;
  byName: Map<string, Record<string, unknown>>;
} {
  const byId = new Map<string, Record<string, unknown>>();
  const byName = new Map<string, Record<string, unknown>>();
  for (const output of outputs) {
    if (!output || typeof output !== "object" || Array.isArray(output)) continue;
    const rec = output as Record<string, unknown>;
    if (typeof rec.id === "string" || typeof rec.id === "number") {
      byId.set(String(rec.id), rec);
    }
    const rawName = rec.canonical_name ?? rec.canonicalName ?? rec.meme;
    if (typeof rawName === "string") {
      const norm = normalizeTerm(rawName);
      if (norm && !byName.has(norm)) byName.set(norm, rec);
    }
  }
  return { byId, byName };
}

export async function importWikiDataset(deps: {
  store: SlangStore;
  dataset: readonly RawWikiMeme[];
  promptTemplate: string;
  enrichBatch?: (prompt: string, signal?: AbortSignal) => Promise<string>;
  embedder?: EmbeddingClient;
  batchSize?: number;
  concurrency?: number;
  limit?: number;
  force?: boolean;
  skipLlm?: boolean;
  /** 稳定主键前缀（wiki-<idPrefix>-...）：缺省 "chime"，萌百传 "moegirl"。 */
  idPrefix?: string;
  now?: () => number;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}): Promise<WikiImportReport> {
  const { store, embedder, signal } = deps;
  const skipLlm = deps.skipLlm === true;
  const force = deps.force === true;
  if (!skipLlm && !deps.enrichBatch) {
    throw new Error("importWikiDataset 需要 enrichBatch（或显式 skipLlm）");
  }
  const batchSize = Math.max(1, Math.floor(deps.batchSize ?? 20));
  const concurrency = Math.max(1, Math.floor(deps.concurrency ?? 3));
  const idPrefix = deps.idPrefix ?? "chime";
  const now = deps.now ?? Date.now;
  const items =
    deps.limit !== undefined && Number.isFinite(deps.limit) && deps.limit >= 0
      ? deps.dataset.slice(0, Math.floor(deps.limit))
      : [...deps.dataset];

  // 断点续传预筛：已完整导入的 wiki 条目直接跳过（不消耗 LLM 调用）；
  // 同名 seed/manual 等其它来源词条不跳过，后续走 mergeSlangEntry 增量补全。
  let skipped = 0;
  const pending: RawWikiMeme[] = [];
  for (const item of items) {
    const existing = store.findByCanonicalName(item.meme);
    const complete =
      existing !== undefined &&
      existing.sourceKind === "wiki" &&
      (embedder ? store.hasVectors(existing.id) : true);
    if (!force && complete) {
      skipped += 1;
      continue;
    }
    pending.push(item);
  }

  const batches: RawWikiMeme[][] = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  const counters = { ingested: 0, merged: 0, rejected: 0, failedBatches: 0, vectorized: 0 };
  let done = 0;
  const reportProgress = (): void => {
    deps.onProgress?.(
      `[${done}/${batches.length}] ingested=${counters.ingested} merged=${counters.merged} skipped=${skipped} rejected=${counters.rejected} failedBatches=${counters.failedBatches}`,
    );
  };

  const enrichWithRetry = (batch: readonly RawWikiMeme[]): Promise<unknown[] | undefined> =>
    enrichWikiBatchWithRetry(deps.enrichBatch!, deps.promptTemplate, batch, now, signal);

  const processBatch = async (batch: readonly RawWikiMeme[]): Promise<void> => {
    let outputs: unknown[] | undefined;
    if (!skipLlm) {
      outputs = await enrichWithRetry(batch);
      if (!outputs) {
        counters.failedBatches += 1;
        return;
      }
    }

    // LLM 输出按批内 id / 归一化梗名双通道映射回输入词条
    const { byId, byName } = indexWikiOutputs(outputs ?? []);

    const finals: { entry: SlangEntryInput; isMerge: boolean }[] = [];
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]!;
      let candidate: Record<string, unknown> | undefined;
      if (skipLlm) {
        candidate = buildSkipLlmCandidate(item);
      } else {
        const rec =
          byId.get(String(i)) ??
          byName.get(normalizeTerm(item.meme)) ??
          (batch.length === 1 && outputs!.length === 1 && outputs![0] && typeof outputs![0] === "object"
            ? (outputs![0] as Record<string, unknown>)
            : undefined);
        // canonical_name 锚定数据集 meme，保证稳定主键与断点续传身份不漂移
        if (rec) candidate = { ...rec, canonical_name: item.meme };
      }
      if (!candidate) {
        counters.rejected += 1;
        continue;
      }
      const decision = validateWikiSlangCandidate(candidate);
      if (!decision.ok) {
        counters.rejected += 1;
        continue;
      }
      const existing = store.findByCanonicalName(decision.entry.canonicalName);
      if (existing) {
        finals.push({ entry: mergeSlangEntry(existing, decision.entry), isMerge: true });
      } else {
        finals.push({
          entry: { ...decision.entry, id: stableWikiId(decision.entry.canonicalName, idPrefix) },
          isMerge: false,
        });
      }
    }

    // S11：校验通过的批次在事务外一次性批量计算三视图向量；失败降级为纯词面写入（C4 清旧向量）
    let flatVectors: Float32Array[] | undefined;
    if (embedder && finals.length > 0) {
      try {
        const flatTexts = finals.flatMap((f) => buildEntryViewTexts(f.entry));
        const vecs = await embedder.embedTexts(flatTexts, signal);
        if (vecs.length === finals.length * 3) flatVectors = vecs;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
      }
    }

    for (let k = 0; k < finals.length; k++) {
      const final = finals[k]!;
      const vectors: Partial<Record<SlangVectorView, Float32Array>> | undefined = flatVectors
        ? {
            entity_alias: flatVectors[k * 3]!,
            association: flatVectors[k * 3 + 1]!,
            meaning: flatVectors[k * 3 + 2]!,
          }
        : undefined;
      store.upsertEntry(final.entry, vectors, final.isMerge ? "wiki_merge" : "wiki_import");
      if (final.isMerge) counters.merged += 1;
      else counters.ingested += 1;
      if (vectors) counters.vectorized += 1;
    }
    if (embedder && flatVectors) {
      store.setMeta("embedding_model", embedder.modelId);
      store.setMeta("embedding_dim", String(embedder.dimensions));
    }
  };

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) throw toAbortError(signal.reason);
      const index = cursor;
      cursor += 1;
      if (index >= batches.length) return;
      await processBatch(batches[index]!);
      done += 1;
      reportProgress();
    }
  };
  const workerCount = Math.max(1, Math.min(concurrency, batches.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return {
    total: items.length,
    batches: batches.length,
    ingested: counters.ingested,
    merged: counters.merged,
    skipped,
    rejected: counters.rejected,
    failedBatches: counters.failedBatches,
    vectorized: counters.vectorized,
  };
}

export interface SlangReEnrichReport {
  batches: number;
  fixed: number;
  rejected: number;
  failedBatches: number;
  vectorized: number;
}

/**
 * 存量半成品词条重富化（--re-enrich-broken 引擎）：把已有词条的现有文本重新喂给
 * 同一套 wiki 富化提示词 + 安全闸门，经 mergeSlangEntry 保留 id / sourceKind / firstSeen /
 * 命中计数等身份与高优先级字段；单批失败记录并继续下一批，不中断全局。
 * 向量在写事务外批量计算（embedTexts 绝不持有 BEGIN IMMEDIATE）。
 */
export async function reEnrichSlangEntries(deps: {
  store: SlangStore;
  entries: readonly SlangEntry[];
  promptTemplate: string;
  enrichBatch: (prompt: string, signal?: AbortSignal) => Promise<string>;
  embedder?: EmbeddingClient;
  batchSize?: number;
  now?: () => number;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}): Promise<SlangReEnrichReport> {
  const { store, embedder, signal } = deps;
  const batchSize = Math.max(1, Math.floor(deps.batchSize ?? 10));
  const now = deps.now ?? Date.now;

  const batches: SlangEntry[][] = [];
  for (let i = 0; i < deps.entries.length; i += batchSize) {
    batches.push(deps.entries.slice(i, i + batchSize));
  }

  const counters = { fixed: 0, rejected: 0, failedBatches: 0, vectorized: 0 };
  let doneBatches = 0;
  const reportProgress = (): void => {
    deps.onProgress?.(
      `[${doneBatches}/${batches.length}] fixed=${counters.fixed} rejected=${counters.rejected} failedBatches=${counters.failedBatches}`,
    );
  };

  for (const batch of batches) {
    if (signal?.aborted) throw toAbortError(signal.reason);
    const rawBatch: RawWikiMeme[] = batch.map((entry) => ({
      meme: entry.canonicalName,
      meaning: entry.meaning,
      origin: "",
      examples: entry.usageHint.trim() ? [entry.usageHint] : [],
      ...(entry.aliases.length > 0 ? { infoboxAliases: entry.aliases } : {}),
    }));
    const outputs = await enrichWikiBatchWithRetry(
      deps.enrichBatch,
      deps.promptTemplate,
      rawBatch,
      now,
      signal,
    );
    if (!outputs) {
      counters.failedBatches += 1;
      doneBatches += 1;
      reportProgress();
      continue;
    }

    const { byId, byName } = indexWikiOutputs(outputs);
    const finals: SlangEntryInput[] = [];
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i]!;
      const rec =
        byId.get(String(i)) ??
        byName.get(normalizeTerm(entry.canonicalName)) ??
        (batch.length === 1 && outputs.length === 1 && outputs[0] && typeof outputs[0] === "object" && !Array.isArray(outputs[0])
          ? (outputs[0] as Record<string, unknown>)
          : undefined);
      if (!rec) {
        counters.rejected += 1;
        continue;
      }
      // canonical_name 锚定为库内主词，LLM 改写主词不影响身份
      const decision = validateWikiSlangCandidate({ ...rec, canonical_name: entry.canonicalName });
      if (!decision.ok) {
        counters.rejected += 1;
        continue;
      }
      finals.push(mergeSlangEntry(entry, decision.entry));
    }

    // 事务外批量重算三视图向量；失败降级为纯词面写回（upsert 自动清旧向量防漂移）
    let flatVectors: Float32Array[] | undefined;
    if (embedder && finals.length > 0) {
      try {
        const vecs = await embedder.embedTexts(finals.flatMap(buildEntryViewTexts), signal);
        if (vecs.length === finals.length * 3) flatVectors = vecs;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
      }
    }

    for (let k = 0; k < finals.length; k++) {
      const vectors: Partial<Record<SlangVectorView, Float32Array>> | undefined = flatVectors
        ? {
            entity_alias: flatVectors[k * 3]!,
            association: flatVectors[k * 3 + 1]!,
            meaning: flatVectors[k * 3 + 2]!,
          }
        : undefined;
      store.upsertEntry(finals[k]!, vectors, "re_enrich");
      counters.fixed += 1;
      if (vectors) counters.vectorized += 1;
    }
    if (embedder && flatVectors) {
      store.setMeta("embedding_model", embedder.modelId);
      store.setMeta("embedding_dim", String(embedder.dimensions));
    }
    doneBatches += 1;
    reportProgress();
  }

  return { batches: batches.length, ...counters };
}