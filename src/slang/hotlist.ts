/**
 * 多平台热榜线索拉取与预筛选（Slang Wiki ETL · S10）。
 *
 * 复用 `SIXTY_BASE_URL`（缺省 `DEFAULT_60S_API_ROOT`）并发拉取：
 *   - `weibo_hot` → `/v2/weibo`
 *   - `baidu_hot` → `/v2/baidu/hot`
 *   - `zhihu_hot` → `/v2/zhihu`
 *   - `bili_hot`  → `/v2/bili`
 *
 * 容错与安全边界：
 *   - 单源超时 10s、响应体上限 2MB；
 *   - 非 2xx / `code !== 200` / `data` 非数组统一降级为单源失败，不阻断其它源；
 *   - 仅状态翻转（ok ↔ down）时记日志，连续失败不刷屏；
 *   - 仅读取 `data[].title` 并过 `sanitizeExternalText`，不透传链接或原始对象。
 */
import {
  DEFAULT_60S_API_ROOT,
  NEWS_FETCH_TIMEOUT_MS,
  NEWS_MAX_ITEMS_PER_SOURCE,
  NEWS_MAX_RESPONSE_BYTES,
} from "../external/news-client.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { SLANG_HOTLIST_SOURCES, type SlangHotlistSourceId } from "../fish-config.ts";

export interface HotlistCandidate {
  title: string;
  sources: SlangHotlistSourceId[];
  crossSourceCount: number;
}

export interface HotlistHealthState {
  ok: boolean;
  failureStreak: number;
  lastError?: string;
}

const HOTLIST_PATHS: Readonly<Record<SlangHotlistSourceId, string>> = {
  weibo_hot: "/v2/weibo",
  baidu_hot: "/v2/baidu/hot",
  zhihu_hot: "/v2/zhihu",
  bili_hot: "/v2/bili",
};

const HOTLIST_TITLE_MAX = 200;
const MAX_HOTLIST_CANDIDATES = 40;

const MEME_SIGNAL_RE =
  /(?:什么梗|啥梗|热梗|玩梗|新梗|老梗|烂梗|地狱|外号|绰号|黑话|黑称|抽象|二创|鬼畜|名场面|整活|整大活|梗图|表情包|出处|什么意思|啥意思|为什么叫|怎么火的|破防|红温|绷不住|难绷|草台班子|神人|逆天|典中典|belike|爆火|出圈|名言|玩坏|翻车|模仿|变装|配音|弹幕|cos|蹲|热议|火了|名梗)/i;

/** 硬新闻特征词：B 站短标题保底通道的排除闸（时政/航天/天气预警等无玩梗可能的标题）。 */
const HARD_NEWS_RE =
  /(?:法治|生产力|国资委|载人飞船|调查组|经济衰退|GDP|核爆|大屠杀|财政|国务院|航天员|气象|预警)/i;

/** B 站短标题保底：只扫描前 12 条，长度 4–26 字且无硬新闻特征的无信号标题送 LLM 二筛。 */
const BILI_FALLBACK_SCAN = 12;
const BILI_FALLBACK_MIN_LEN = 4;
const BILI_FALLBACK_MAX_LEN = 26;

const defaultHealthStates = new Map<SlangHotlistSourceId, HotlistHealthState>();

function isHotlistSourceId(value: string): value is SlangHotlistSourceId {
  return (SLANG_HOTLIST_SOURCES as readonly string[]).includes(value);
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function normalizeClusterKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

/** 模糊聚类词元：CJK 连续段切 2-gram（单字段保留单字）+ ASCII 词元（小写字母/数字串）。 */
function clusterTokens(key: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of key.matchAll(/[a-z0-9]+/g)) tokens.add(match[0]);
  for (const match of key.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const chars = [...match[0]];
    if (chars.length === 1) {
      tokens.add(chars[0]!);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) tokens.add(chars[i]! + chars[i + 1]!);
  }
  return tokens;
}

interface TitleCluster {
  title: string;
  key: string;
  sources: Set<SlangHotlistSourceId>;
  tokens: Set<string>;
  mergedInto?: TitleCluster;
}

/**
 * 跨平台相似判定：共享有效词元 >= 3 且 intersection / min(sizeA, sizeB) >= 0.35，
 * 或较短规范串长度 >= 4 且被另一平台规范串包含。
 */
function clustersSimilar(a: TitleCluster, b: TitleCluster): boolean {
  const [shortKey, longKey] = a.key.length <= b.key.length ? [a.key, b.key] : [b.key, a.key];
  if (shortKey.length >= 4 && longKey.includes(shortKey)) return true;
  const [small, large] = a.tokens.size <= b.tokens.size ? [a.tokens, b.tokens] : [b.tokens, a.tokens];
  if (small.size === 0) return false;
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection += 1;
  return intersection >= 3 && intersection / small.size >= 0.35;
}

function sourcesDisjoint(a: Set<SlangHotlistSourceId>, b: Set<SlangHotlistSourceId>): boolean {
  for (const source of a) if (b.has(source)) return false;
  return true;
}

function clusterRoot(cluster: TitleCluster): TitleCluster {
  let current = cluster;
  while (current.mergedInto) current = current.mergedInto;
  return current;
}

function cleanHotlistTitle(rawTitle: string): string {
  const sanitized = sanitizeExternalText(rawTitle, { maxLen: HOTLIST_TITLE_MAX });
  return sanitized.replace(/^#+|#+$/g, "").trim();
}

async function readJsonCapped(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    throw new Error(`响应超限(${declared}B)`);
  }
  const reader = res.body?.getReader();
  let text: string;
  if (!reader) {
    text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`响应超限(>${maxBytes}B)`);
    }
  } else {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`响应超限(>${maxBytes}B)`);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder("utf-8").decode(merged);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error("响应不是合法 JSON");
  }
}

function extractTitlesFromEnvelope(payload: unknown, source: SlangHotlistSourceId): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`${source} 响应根结构非法`);
  }
  const envelope = payload as { code?: unknown; data?: unknown };
  const code = typeof envelope.code === "number" ? envelope.code : Number(envelope.code);
  if (code !== 200) {
    throw new Error(`${source} code=${String(envelope.code)}`);
  }
  if (!Array.isArray(envelope.data)) {
    throw new Error(`${source} data 非数组`);
  }

  const titles: string[] = [];
  for (const item of envelope.data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawTitle = (item as { title?: unknown }).title;
    if (typeof rawTitle !== "string") continue;
    const cleaned = cleanHotlistTitle(rawTitle);
    if (!cleaned) continue;
    titles.push(cleaned);
    if (titles.length >= NEWS_MAX_ITEMS_PER_SOURCE) break;
  }
  return titles;
}

function markHealthOk(
  states: Map<SlangHotlistSourceId, HotlistHealthState>,
  source: SlangHotlistSourceId,
  log: (message: string) => void,
): void {
  const prev = states.get(source);
  if (prev !== undefined && !prev.ok) {
    log(`热榜源 ${source} 恢复`);
  }
  states.set(source, { ok: true, failureStreak: 0 });
}

function markHealthDown(
  states: Map<SlangHotlistSourceId, HotlistHealthState>,
  source: SlangHotlistSourceId,
  reason: string,
  log: (message: string) => void,
): void {
  const prev = states.get(source);
  const streak = (prev?.failureStreak ?? 0) + 1;
  if (prev === undefined || prev.ok) {
    log(`热榜源 ${source} 不可用：${reason}`);
  }
  states.set(source, { ok: false, failureStreak: streak, lastError: reason });
}

export async function fetchSlangHotlistCandidates(options: {
  api60sRoot?: string;
  sources: readonly SlangHotlistSourceId[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  healthStates?: Map<SlangHotlistSourceId, HotlistHealthState>;
  log?: (message: string) => void;
}): Promise<HotlistCandidate[]> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }

  const api60sRoot = (options.api60sRoot ?? (process.env.SIXTY_BASE_URL || DEFAULT_60S_API_ROOT)).replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? NEWS_FETCH_TIMEOUT_MS));
  const maxBytes = Math.max(1, Math.floor(options.maxResponseBytes ?? NEWS_MAX_RESPONSE_BYTES));
  const healthStates = options.healthStates ?? defaultHealthStates;
  const log = (message: string): void => {
    try {
      (options.log ?? ((msg: string) => console.warn(`[slang-hotlist] ${msg}`)))(message);
    } catch {
      // 日志不阻断热榜拉取
    }
  };

  const uniqueSources: SlangHotlistSourceId[] = [];
  for (const raw of options.sources) {
    if (isHotlistSourceId(raw) && !uniqueSources.includes(raw)) {
      uniqueSources.push(raw);
    }
  }
  if (uniqueSources.length === 0) return [];

  const fetchedBySource = await Promise.all(
    uniqueSources.map(async (source) => {
      const url = `${api60sRoot}${HOTLIST_PATHS[source]}`;
      const timeoutCtrl = new AbortController();
      const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
      timer.unref?.();
      const reqSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutCtrl.signal])
        : timeoutCtrl.signal;

      try {
        const res = await doFetch(url, {
          headers: { accept: "application/json" },
          signal: reqSignal,
          redirect: "follow",
        });
        if (!res.ok) {
          await Promise.resolve(res.body?.cancel()).catch(() => undefined);
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await readJsonCapped(res, maxBytes);
        const titles = extractTitlesFromEnvelope(json, source);
        markHealthOk(healthStates, source, log);
        return { source, titles };
      } catch (err) {
        if (options.signal?.aborted) {
          throw toAbortError(options.signal.reason);
        }
        const message = timeoutCtrl.signal.aborted
          ? `超时(>${timeoutMs}ms)`
          : err instanceof Error
            ? err.message
            : String(err);
        markHealthDown(healthStates, source, sanitizeExternalText(message, { maxLen: 80 }), log);
        return { source, titles: [] as string[] };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  // 第一遍：精确归一化聚类
  const clusters = new Map<string, TitleCluster>();
  for (const { source, titles } of fetchedBySource) {
    for (const title of titles) {
      const key = normalizeClusterKey(title);
      if (!key) continue;
      let cluster = clusters.get(key);
      if (!cluster) {
        cluster = { title, key, sources: new Set([source]), tokens: clusterTokens(key) };
        clusters.set(key, cluster);
      } else {
        cluster.sources.add(source);
      }
    }
  }

  // 第二遍：跨平台模糊聚类（仅合并来源不相交的簇，同源相似标题不计跨平台）
  const uniqueClusters = [...clusters.values()];
  for (let i = 0; i < uniqueClusters.length; i++) {
    const a = uniqueClusters[i]!;
    if (a.mergedInto) continue;
    for (let j = i + 1; j < uniqueClusters.length; j++) {
      const b = uniqueClusters[j]!;
      if (b.mergedInto) continue;
      if (!sourcesDisjoint(a.sources, b.sources)) continue;
      if (!clustersSimilar(a, b)) continue;
      for (const source of b.sources) a.sources.add(source);
      b.mergedInto = a;
    }
  }

  const kept: HotlistCandidate[] = [];
  const keptClusters = new Set<TitleCluster>();
  for (const cluster of uniqueClusters) {
    if (cluster.mergedInto) continue;
    const crossSourceCount = cluster.sources.size;
    if (crossSourceCount >= 2 || MEME_SIGNAL_RE.test(cluster.title)) {
      kept.push({
        title: cluster.title,
        sources: Array.from(cluster.sources),
        crossSourceCount,
      });
      keptClusters.add(cluster);
    }
  }

  // B 站短标题保底：中文热梗主阵地前 12 条中，未命中正则但长度 4–26 字、
  // 无硬新闻特征的标题也作候选送 LLM 二筛（由 slang-extract 四道防污染闸门把关）。
  const biliTitles = fetchedBySource.find((entry) => entry.source === "bili_hot")?.titles ?? [];
  for (const title of biliTitles.slice(0, BILI_FALLBACK_SCAN)) {
    const exact = clusters.get(normalizeClusterKey(title));
    if (!exact) continue;
    const cluster = clusterRoot(exact);
    if (keptClusters.has(cluster)) continue;
    if (!MEME_SIGNAL_RE.test(title)) {
      const len = [...title].length;
      if (len < BILI_FALLBACK_MIN_LEN || len > BILI_FALLBACK_MAX_LEN) continue;
      if (HARD_NEWS_RE.test(title)) continue;
    }
    kept.push({
      title,
      sources: Array.from(cluster.sources),
      crossSourceCount: cluster.sources.size,
    });
    keptClusters.add(cluster);
  }

  kept.sort((a, b) => b.crossSourceCount - a.crossSourceCount);
  return kept.slice(0, MAX_HOTLIST_CANDIDATES);
}
