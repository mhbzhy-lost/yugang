/**
 * 统一表情包检索与语义向量缓存底座（供 meme 与 say_meme 共用）。
 *
 * - 词面检索：支持一级情绪词精确过滤 / 字面兜底 / 二级自由词过滤，以及 say_meme 的空格分词打分；
 *   所有 tag 匹配均跳过空串（防 kw.includes("") 恒真假命中）。
 *   say_meme 的「一级词 + 自由词」关键词钉在该一级情绪池内选图（池内词面 → 池内语义 → 池内避重随机），
 *   不再被全库 OR 打分里一级词的 +2 分截胡成盲抽。
 * - 语义向量兜底（fail-open）：复用 `EmbeddingClient`，在 `<mediaRoot>/memes/vectors.json`
 *   增量持久化缓存每条表情包的归一化向量；按 `resolve(mediaRoot)` 串行保护写回与内存缓存；
 *   仅当外部 `signal?.aborted` 为真时上抛 AbortError，其余任何异常一律静默降级为词面结果。
 * - 近期发图降权：同分或相近语义分候选里，未在 `recentFiles` 中的图优先于近期发过的图；
 *   全池都发过时最久远优先；同分同新旧档内全量打散，避免总推同几张。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "../lib/fs.ts";
import type { EmbeddingClient } from "../slang/embed.ts";
import { loadMemeIndex, type MemeEntry } from "./meme-store.ts";

export interface MemeSearchOptions {
  mediaRoot: string;
  embedder?: EmbeddingClient;
  /** 本群近期发过的表情包文件名（最近发出的在前），用于降权避重。 */
  recentFiles?: readonly string[];
  signal?: AbortSignal;
  /** 语义兜底余弦相似度最低阈值，缺省 0.45。 */
  semanticThreshold?: number;
  /** 测试可注入确定性随机源。 */
  random?: () => number;
}

export interface MemeQueryResult {
  entries: MemeEntry[];
  mode: "exact" | "loose" | "semantic" | "mood_fallback" | "empty";
}

interface VectorCacheItem {
  hash: string;
  vec: number[];
}

interface VectorCacheFile {
  version: 1;
  modelId: string;
  dimensions: number;
  items: Record<string, VectorCacheItem>;
}

const DEFAULT_SEMANTIC_THRESHOLD = 0.45;
const SEMANTIC_TIE_EPSILON = 0.03;
const EMBED_CHUNK_SIZE = 10;

const memoryCaches = new Map<string, VectorCacheFile>();
const vectorLocks = new Map<string, Promise<unknown>>();

function withVectorLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = vectorLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  vectorLocks.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

function vectorCachePath(mediaRoot: string): string {
  return join(resolve(mediaRoot), "memes", "vectors.json");
}

function entryHash(entry: MemeEntry): string {
  const raw = `${entry.caption}\0${entry.tags.join(",")}`;
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/** 送给远端 embedding 接口的干净自然文本（不含 \0 分隔符）。 */
function entryEmbedText(entry: MemeEntry): string {
  const tags = entry.tags.map((t) => t.trim()).filter(Boolean).join(" ");
  return tags ? `${entry.caption} ${tags}` : entry.caption;
}

function roundVec(vec: Float32Array): number[] {
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.round(vec[i]! * 1e6) / 1e6;
  }
  return out;
}

function dotProduct(a: Float32Array, b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i]! * b[i]!;
  return sum;
}

function loadVectorCache(rootKey: string, modelId: string, dimensions: number): VectorCacheFile {
  const cached = memoryCaches.get(rootKey);
  if (cached && cached.modelId === modelId && cached.dimensions === dimensions) {
    return cached;
  }
  const path = vectorCachePath(rootKey);
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VectorCacheFile>;
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.modelId === modelId &&
        parsed.dimensions === dimensions &&
        parsed.items &&
        typeof parsed.items === "object"
      ) {
        const cleanItems: Record<string, VectorCacheItem> = {};
        for (const [k, v] of Object.entries(parsed.items)) {
          if (
            v &&
            typeof v === "object" &&
            typeof (v as VectorCacheItem).hash === "string" &&
            Array.isArray((v as VectorCacheItem).vec) &&
            (v as VectorCacheItem).vec.length === dimensions
          ) {
            cleanItems[k] = v as VectorCacheItem;
          }
        }
        const clean: VectorCacheFile = {
          version: 1,
          modelId,
          dimensions,
          items: cleanItems,
        };
        memoryCaches.set(rootKey, clean);
        return clean;
      }
    } catch {
      // 缓存损坏或格式不兼容：忽略并重建
    }
  }
  const fresh: VectorCacheFile = { version: 1, modelId, dimensions, items: {} };
  memoryCaches.set(rootKey, fresh);
  return fresh;
}

function writeVectorCacheAtomic(rootKey: string, data: VectorCacheFile): void {
  try {
    writeJsonAtomic(vectorCachePath(rootKey), data, { trailingNewline: true });
  } catch {
    // 落盘失败不影响当次检索结果（fail-open）
  }
}

async function ensureEntryVectors(
  mediaRoot: string,
  entries: readonly MemeEntry[],
  embedder: EmbeddingClient,
  signal?: AbortSignal,
): Promise<Map<string, readonly number[]>> {
  const rootKey = resolve(mediaRoot);
  return withVectorLock(rootKey, async () => {
    const cache = loadVectorCache(rootKey, embedder.modelId, embedder.dimensions);
    const liveFiles = new Set(entries.map((e) => e.file));
    let dirty = false;

    for (const file of Object.keys(cache.items)) {
      if (!liveFiles.has(file)) {
        delete cache.items[file];
        dirty = true;
      }
    }

    const missing: { entry: MemeEntry; hash: string }[] = [];
    for (const entry of entries) {
      const h = entryHash(entry);
      const existing = cache.items[entry.file];
      if (!existing || existing.hash !== h || existing.vec.length !== embedder.dimensions) {
        missing.push({ entry, hash: h });
      }
    }

    try {
      for (let offset = 0; offset < missing.length; offset += EMBED_CHUNK_SIZE) {
        const chunk = missing.slice(offset, offset + EMBED_CHUNK_SIZE);
        const vectors = await embedder.embedTexts(
          chunk.map((m) => entryEmbedText(m.entry)),
          signal,
        );
        for (let i = 0; i < chunk.length; i++) {
          const vec = vectors[i];
          if (!vec || vec.length !== embedder.dimensions) continue;
          cache.items[chunk[i]!.entry.file] = { hash: chunk[i]!.hash, vec: roundVec(vec) };
          dirty = true;
        }
      }
    } finally {
      // 按批 checkpoint：即使冷启动中途超时/abort，已完成批次也落盘保留，下轮只需增量补齐
      if (dirty) {
        memoryCaches.set(rootKey, cache);
        writeVectorCacheAtomic(rootKey, cache);
      }
    }

    const result = new Map<string, readonly number[]>();
    for (const entry of entries) {
      const item = cache.items[entry.file];
      if (item && item.vec.length === embedder.dimensions) {
        result.set(entry.file, item.vec);
      }
    }
    return result;
  });
}

function normalizedTags(entry: MemeEntry): string[] {
  return entry.tags.map((t) => t.trim().toLowerCase()).filter(Boolean);
}

/** 计算被 `kw` 反向包含的所有短 tag 在 `kw` 中覆盖的去重字符数（重叠 tag 不重复计数）。 */
function coveredCharsBySubTags(kw: string, tags: readonly string[]): number {
  let covered: Uint8Array | undefined;
  for (const tag of tags) {
    if (!tag || tag.length >= kw.length) continue;
    let idx = kw.indexOf(tag);
    while (idx !== -1) {
      if (!covered) covered = new Uint8Array(kw.length);
      for (let i = idx; i < idx + tag.length; i++) covered[i] = 1;
      idx = kw.indexOf(tag, idx + 1);
    }
  }
  if (!covered) return 0;
  let total = 0;
  for (let i = 0; i < covered.length; i++) total += covered[i]!;
  return total;
}

/**
 * 词面阶梯打分（供 `say_meme` 与 `meme` 共用，空串已在 normalizedTags / terms 阶段滤掉）：
 * - tag 精确全等：+25
 * - tag 完整包含查询词（`t.includes(kw)`）：+20
 * - caption 完整包含查询词（`caption.includes(kw)`）：+10
 * - 短 tag 被长查询词反向包含（`kw.includes(t)`）：按去重字符覆盖率给 +1..+9，
 *   绝不与精确/完整命中平分（避免 `"狐狸"` 与 `"狐狸嘴里倒开水"` 平票盲抽），
 *   同时保持「命中两词（20+10=30）> 仅精确命中一词（25）」。
 */
function scoreLexical(entry: MemeEntry, kws: readonly string[]): number {
  const tags = normalizedTags(entry);
  const caption = entry.caption.toLowerCase();
  let score = 0;
  for (const kw of kws) {
    if (tags.some((t) => t === kw)) {
      score += 25;
    } else if (tags.some((t) => t.includes(kw))) {
      score += 20;
    } else if (caption.includes(kw)) {
      score += 10;
    } else {
      const covered = coveredCharsBySubTags(kw, tags);
      if (covered > 0) {
        score += Math.max(1, Math.min(9, Math.round((covered / kw.length) * 9)));
      }
    }
  }
  return score;
}

/** 近期优先级：未在 recentFiles 中最高（Infinity），在列表中越旧（索引越大）越优先。 */
function recencyPriority(file: string, recentIndex: ReadonlyMap<string, number>): number {
  const idx = recentIndex.get(file);
  return idx === undefined ? Number.POSITIVE_INFINITY : idx;
}

function buildRecentIndex(recentFiles?: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!recentFiles) return map;
  for (let i = 0; i < recentFiles.length; i++) {
    const file = recentFiles[i]!;
    if (!map.has(file)) map.set(file, i);
  }
  return map;
}

function shuffleInPlace<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

/**
 * 在相同分档内按「未发过 > 较久发过 > 刚发过」排序，并在同 (score, recency) 组内随机打散。
 */
function rankWithRecencyAndShuffle(
  scored: readonly { entry: MemeEntry; score: number }[],
  recentFiles: readonly string[] | undefined,
  random: () => number,
): MemeEntry[] {
  if (scored.length <= 1) return scored.map((x) => x.entry);
  const recentIndex = buildRecentIndex(recentFiles);
  // 按 (score 降序, recencyPriority 降序) 分桶，每桶内部 Fisher-Yates 打散
  const sorted = [...scored].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ra = recencyPriority(a.entry.file, recentIndex);
    const rb = recencyPriority(b.entry.file, recentIndex);
    return ra === rb ? 0 : rb - ra;
  });

  const out: MemeEntry[] = [];
  let i = 0;
  while (i < sorted.length) {
    const head = sorted[i]!;
    const headRecency = recencyPriority(head.entry.file, recentIndex);
    let j = i + 1;
    while (
      j < sorted.length &&
      sorted[j]!.score === head.score &&
      recencyPriority(sorted[j]!.entry.file, recentIndex) === headRecency
    ) {
      j++;
    }
    const group = sorted.slice(i, j).map((x) => x.entry);
    if (group.length > 1) shuffleInPlace(group, random);
    out.push(...group);
    i = j;
  }
  return out;
}

async function semanticSearchPool(
  mediaRoot: string,
  allEntries: readonly MemeEntry[],
  pool: readonly MemeEntry[],
  queryText: string,
  embedder: EmbeddingClient,
  threshold: number,
  recentFiles: readonly string[] | undefined,
  random: () => number,
  signal?: AbortSignal,
): Promise<MemeEntry[]> {
  const cleanQuery = queryText.trim();
  if (!cleanQuery || pool.length === 0) return [];
  try {
    const [vecMap, queryVecs] = await Promise.all([
      ensureEntryVectors(mediaRoot, allEntries, embedder, signal),
      embedder.embedTexts([cleanQuery], signal),
    ]);
    const qVec = queryVecs[0];
    if (!qVec || qVec.length !== embedder.dimensions) return [];

    const scored: { entry: MemeEntry; sim: number }[] = [];
    for (const entry of pool) {
      const eVec = vecMap.get(entry.file);
      if (!eVec) continue;
      const sim = dotProduct(qVec, eVec);
      if (sim >= threshold) scored.push({ entry, sim });
    }
    if (scored.length === 0) return [];

    scored.sort((a, b) => b.sim - a.sim);
    const best = scored[0]!.sim;
    // 将与最高分相差 <= SEMANTIC_TIE_EPSILON 的近优候选归入同一档，应用近期降权与随机打散
    const nearTop = scored.filter((x) => best - x.sim <= SEMANTIC_TIE_EPSILON);
    const rest = scored.filter((x) => best - x.sim > SEMANTIC_TIE_EPSILON);
    const rankedNearTop = rankWithRecencyAndShuffle(
      nearTop.map((x) => ({ entry: x.entry, score: 1 })),
      recentFiles,
      random,
    );
    const rankedRest = rankWithRecencyAndShuffle(
      rest.map((x) => ({ entry: x.entry, score: Math.round(x.sim * 100) })),
      recentFiles,
      random,
    );
    return [...rankedNearTop, ...rankedRest];
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  }
}

/**
 * 面向 `meme` 工具的检索：一级情绪过滤 + 二级自由词匹配 + 语义兜底 + 情绪档回退。
 */
export async function searchMemesByMood(
  opts: MemeSearchOptions & { mood: string; tags?: readonly string[]; limit?: number },
): Promise<MemeQueryResult> {
  const entries = loadMemeIndex(opts.mediaRoot);
  if (entries.length === 0) return { entries: [], mode: "empty" };

  const mood = String(opts.mood ?? "").trim().toLowerCase();
  const extras = (opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const limit = opts.limit ?? 3;
  const threshold = opts.semanticThreshold ?? DEFAULT_SEMANTIC_THRESHOLD;
  const random = opts.random ?? Math.random;
  const byTag = mood === "按标签";

  let pool: MemeEntry[];
  let loose = false;
  if (byTag) {
    pool = [...entries];
  } else {
    pool = entries.filter((e) => normalizedTags(e).some((t) => t === mood));
    if (pool.length === 0 && mood.length > 0) {
      pool = entries.filter(
        (e) =>
          normalizedTags(e).some((t) => t.includes(mood)) ||
          e.caption.toLowerCase().includes(mood),
      );
      loose = true;
    }
    if (pool.length === 0) {
      return { entries: [], mode: "empty" };
    }
  }

  if (extras.length === 0) {
    const ranked = rankWithRecencyAndShuffle(
      pool.map((entry) => ({ entry, score: 1 })),
      opts.recentFiles,
      random,
    );
    return { entries: ranked.slice(0, limit), mode: loose ? "loose" : "exact" };
  }

  const lexicalScored = pool
    .map((entry) => ({ entry, score: scoreLexical(entry, extras) }))
    .filter((x) => x.score > 0);

  if (lexicalScored.length > 0) {
    const ranked = rankWithRecencyAndShuffle(lexicalScored, opts.recentFiles, random);
    return { entries: ranked.slice(0, limit), mode: loose ? "loose" : "exact" };
  }

  // 词面二级过滤 0 命中：若配置了 embedder，先在当前 pool 内做语义兜底
  if (opts.embedder) {
    const semanticHits = await semanticSearchPool(
      opts.mediaRoot,
      entries,
      pool,
      extras.join(" "),
      opts.embedder,
      threshold,
      opts.recentFiles,
      random,
      opts.signal,
    );
    if (semanticHits.length > 0) {
      return { entries: semanticHits.slice(0, limit), mode: "semantic" };
    }
  }

  // 「按标签」全库搜不到仍返回 empty；特定一级情绪档有图时回退该情绪档候选，避免误导模型以为该档无图
  if (byTag) {
    return { entries: [], mode: "empty" };
  }
  const fallbackRanked = rankWithRecencyAndShuffle(
    pool.map((entry) => ({ entry, score: 1 })),
    opts.recentFiles,
    random,
  );
  return { entries: fallbackRanked.slice(0, limit), mode: "mood_fallback" };
}

/**
 * 把关键词拆成「命中的一级情绪词」与「其余自由词」：两侧都小写折叠、一级词只认整词精确匹配。
 * 无词表、没命中一级词或没有自由词时返回 undefined，由调用方沿用全库旧逻辑。
 */
function splitMoodTerms(
  terms: readonly string[],
  primaryMoods: readonly string[] | undefined,
): { matchedMoods: ReadonlySet<string>; extras: string[] } | undefined {
  if (!primaryMoods || primaryMoods.length === 0) return undefined;
  const moods = new Set(primaryMoods.map((m) => m.trim().toLowerCase()).filter(Boolean));
  const matchedMoods = new Set<string>();
  const extras: string[] = [];
  for (const term of terms) {
    if (moods.has(term)) matchedMoods.add(term);
    else extras.push(term);
  }
  if (matchedMoods.size === 0 || extras.length === 0) return undefined;
  return { matchedMoods, extras };
}

/**
 * 面向 `say_meme` 的关键词直发选图：词面优先（tag +2 / caption +1）→ 语义兜底 → 近期发图降权。
 *
 * 传入 `primaryMoods`（唯一事实源 prompt/meme-tags.md，由调用方透传，这里不硬编码）且关键词为
 * 「一级情绪词 + 自由词」时，候选钉在该一级情绪池内用自由词选图：池内词面 → 池内语义 → 池内避重随机；
 * 否则（无词表 / 无一级词 / 无自由词 / 库里该情绪 0 张）完全沿用全库词面 → 全库语义的旧逻辑。
 */
export async function pickMemeMatch(
  opts: MemeSearchOptions & {
    keyword: string;
    /** 一级情绪词表；给出时「一级词 + 自由词」关键词只在该情绪池内选图。 */
    primaryMoods?: readonly string[];
  },
): Promise<{ entry: MemeEntry; mode: "lexical" | "semantic" } | undefined> {
  const cleanKeyword = String(opts.keyword ?? "").trim();
  if (!cleanKeyword) return undefined;

  const entries = loadMemeIndex(opts.mediaRoot);
  if (entries.length === 0) return undefined;

  const terms = cleanKeyword.toLowerCase().split(/\s+/).filter(Boolean);
  const random = opts.random ?? Math.random;
  const threshold = opts.semanticThreshold ?? DEFAULT_SEMANTIC_THRESHOLD;

  const pinned = splitMoodTerms(terms, opts.primaryMoods);
  if (pinned) {
    const pool = entries.filter((e) => normalizedTags(e).some((t) => pinned.matchedMoods.has(t)));
    if (pool.length > 0) {
      const poolScored = pool
        .map((entry) => ({ entry, score: scoreLexical(entry, pinned.extras) }))
        .filter((x) => x.score > 0);
      if (poolScored.length > 0) {
        const ranked = rankWithRecencyAndShuffle(poolScored, opts.recentFiles, random);
        return ranked[0] ? { entry: ranked[0], mode: "lexical" } : undefined;
      }
      if (opts.embedder) {
        const semanticHits = await semanticSearchPool(
          opts.mediaRoot,
          entries,
          pool,
          pinned.extras.join(" "),
          opts.embedder,
          threshold,
          opts.recentFiles,
          random,
          opts.signal,
        );
        if (semanticHits[0]) return { entry: semanticHits[0], mode: "semantic" };
      }
      // 无 embedder 或池内语义未达阈值：仍在一级情绪池内避重随机，既不越池也不退化成 nomatch
      const fallbackRanked = rankWithRecencyAndShuffle(
        pool.map((entry) => ({ entry, score: 1 })),
        opts.recentFiles,
        random,
      );
      return fallbackRanked[0] ? { entry: fallbackRanked[0], mode: "lexical" } : undefined;
    }
  }

  const lexicalScored = entries
    .map((entry) => ({ entry, score: scoreLexical(entry, terms) }))
    .filter((x) => x.score > 0);

  if (lexicalScored.length > 0) {
    const ranked = rankWithRecencyAndShuffle(lexicalScored, opts.recentFiles, random);
    return ranked[0] ? { entry: ranked[0], mode: "lexical" } : undefined;
  }

  if (opts.embedder) {
    const semanticHits = await semanticSearchPool(
      opts.mediaRoot,
      entries,
      entries,
      cleanKeyword,
      opts.embedder,
      threshold,
      opts.recentFiles,
      random,
      opts.signal,
    );
    if (semanticHits[0]) {
      return { entry: semanticHits[0], mode: "semantic" };
    }
  }

  return undefined;
}
