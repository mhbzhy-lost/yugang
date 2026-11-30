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
  /(?:什么梗|啥梗|热梗|玩梗|新梗|老梗|烂梗|地狱|外号|绰号|黑话|黑称|抽象|二创|鬼畜|名场面|整活|梗图|表情包|出处|什么意思|啥意思|为什么叫|怎么火的|破防|红温|绷不住|难绷|草台班子|神人|逆天|典中典)/;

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

  const clusters = new Map<string, { title: string; sources: Set<SlangHotlistSourceId> }>();
  for (const { source, titles } of fetchedBySource) {
    for (const title of titles) {
      const key = normalizeClusterKey(title);
      if (!key) continue;
      let cluster = clusters.get(key);
      if (!cluster) {
        cluster = { title, sources: new Set([source]) };
        clusters.set(key, cluster);
      } else {
        cluster.sources.add(source);
      }
    }
  }

  const kept: HotlistCandidate[] = [];
  for (const cluster of clusters.values()) {
    const sources = Array.from(cluster.sources);
    const crossSourceCount = sources.length;
    if (crossSourceCount >= 2 || MEME_SIGNAL_RE.test(cluster.title)) {
      kept.push({
        title: cluster.title,
        sources,
        crossSourceCount,
      });
    }
  }

  kept.sort((a, b) => b.crossSourceCount - a.crossSourceCount);
  return kept.slice(0, MAX_HOTLIST_CANDIDATES);
}
