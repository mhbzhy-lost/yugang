/**
 * X / Twitter 检索共享客户端（2026-12-03 融合版，x_search 工具专用）。
 *
 * 三条通道，境外请求**全部**强制走 7897 代理（createProxyFetch），绝不静默回退直连：
 *  - Gemini Google Search（geminiGoogleSearch）：关键词交 Gemini 订阅渠道（cliproxyapi 内网直连）
 *    用 google_search 工具检索 X 相关讨论；只信 groundingMetadata 里解出的真实 URL，
 *    grounding-api-redirect 跳转经 7897 代理 manual 解出目标，模型正文里的任何 URL 一律剥除；
 *  - X Syndication 用户时间线（fetchSyndicationTimeline）：syndication.twitter.com 免登录拉某账号最新推文；
 *  - FxTwitter 单条详情（fetchFxTweet）：api.fxtwitter.com 按链接拉正文、互动数与引用。
 * 本文件只放与模型无关的机械件：
 *  - resolveXSearchProxy：7897 代理地址的优先级解析（X_SEARCH_PROXY > HTTPS_PROXY >
 *    https_proxy > 容器/宿主默认），每一层都要过 validProxy，非法直接跳到下一层；
 *  - parseXStatusUrl / normalizeXAuthor / buildXSearchQuery：URL 规范化、用户名校验、检索词拼接；
 *  - resolveGeminiSearchConfig：从 models.json + auth.json 挑 Gemini 渠道与模型（缺/坏文件返回 undefined）。
 * 响应封顶、响应/格式错误抛 XSearchResponseError，取消与网络错误原样上抛。
 *
 * 这里不放任何模型可见文案（文案只在 src/tools/x_search/TOOL.md 与 messages.json）。
 */
import { readFileSync } from "node:fs";
import { cleanSearchText, SearchResponseError } from "./deepseek-search.ts";
import { createProxyFetch, validProxy } from "../media/proxy-fetch.ts";
import { sanitizeUrl } from "./sanitize.ts";

/** FxTwitter 详情接口根地址（只支持 https，createProxyFetch 也只放行 https）。 */
export const FX_TWITTER_API_BASE = "https://api.fxtwitter.com";
/** FxTwitter 单条响应体上限：一条推文的 JSON 远到不了 512KiB，超出即当垃圾丢弃。 */
export const FX_RESPONSE_MAX_BYTES = 512 * 1024;
/** fetchFxTweet 缺省超时（毫秒）。 */
export const FX_DEFAULT_TIMEOUT_MS = 8_000;
/** Syndication 时间线页响应上限：一页 HTML 含 __NEXT_DATA__，2MiB 足够，超出即当垃圾丢弃。 */
export const SYNDICATION_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
/** fetchSyndicationTimeline 缺省超时（毫秒）与缺省/最大条数。 */
export const SYNDICATION_DEFAULT_TIMEOUT_MS = 10_000;
export const SYNDICATION_DEFAULT_LIMIT = 20;
export const SYNDICATION_MAX_LIMIT = 200;
/** Gemini Google Search 缺省超时（毫秒）与响应上限。 */
export const GEMINI_SEARCH_DEFAULT_TIMEOUT_MS = 15_000;
export const GEMINI_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
/** grounding 来源最多保留条数；解跳转每条超时。 */
export const GEMINI_SOURCES_MAX = 8;
export const GEMINI_REDIRECT_TIMEOUT_MS = 5_000;
/** Gemini 官方 grounding 跳转域：模型永远看不到它，只看解出的目标。 */
const GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com";
/** 不含任何密钥的 UA，让对端能识别来源即可。 */
const FX_USER_AGENT = "yugang-fish/1.0 (x_search; +https://github.com/)";

/** 代理地址缺省值：容器里 7897 在宿主机（host.docker.internal），宿主形态直接 loopback。 */
const CONTAINER_DEFAULT_PROXY = "http://host.docker.internal:7897";
const HOST_DEFAULT_PROXY = "http://127.0.0.1:7897";

/**
 * 解析 X 检索要用的代理：X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认。
 * 每一层都要是合法的 http/https 代理（validProxy），不合法就跳过继续回退；
 * 环境默认本身一定合法，所以返回值永远是可用的代理 URL。
 */
export function resolveXSearchProxy(env: NodeJS.ProcessEnv = process.env): string {
  for (const candidate of [env.X_SEARCH_PROXY, env.HTTPS_PROXY, env.https_proxy]) {
    if (validProxy(candidate)) return candidate.trim();
  }
  return env.YUGANG_CONTAINER === "1" ? CONTAINER_DEFAULT_PROXY : HOST_DEFAULT_PROXY;
}

/** 认可的 X / Twitter 主机名（大小写不敏感）；其余域名（含 t.co / mobile 端跳转域）不认。 */
const X_HOSTS: ReadonlySet<string> = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
const X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const X_TWEET_ID_RE = /^\d{1,30}$/;
const X_STATUS_PATH_RE = /^\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status\/(\d{1,30})\/?$/;

export interface XStatusRef {
  handle: string;
  tweetId: string;
  canonicalUrl: string;
}

/**
 * 把外部 URL 解析成一条推文引用：先过 sanitizeUrl（scheme 白名单），只认白名单主机上的
 * `/<handle>/status/<id>`、`/i/web/status/<id>`、`/i/status/<id>`（带不带尾斜杠、带不带
 * query 都行），http 规范化为 https。`/i/...` 形态 handle 记为 "i"。不合法返回 undefined。
 */
export function parseXStatusUrl(rawUrl: string): XStatusRef | undefined {
  const safe = sanitizeUrl(rawUrl);
  if (safe === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return undefined;
  }
  if (!X_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  const match = X_STATUS_PATH_RE.exec(parsed.pathname);
  if (match === null) return undefined;
  const raw = match[1]!;
  const handle = raw === "i" || raw === "i/web" ? "i" : raw;
  const tweetId = match[2]!;
  if (!X_HANDLE_RE.test(handle) || !X_TWEET_ID_RE.test(tweetId)) return undefined;
  return { handle, tweetId, canonicalUrl: `https://x.com/${handle}/status/${tweetId}` };
}

/** 任何合法的 X / Twitter 链接（不要求是推文路径）：搜索结果降级分支用。 */
export function parseXLink(rawUrl: string): string | undefined {
  const safe = sanitizeUrl(rawUrl);
  if (safe === undefined) return undefined;
  try {
    const host = new URL(safe).hostname.toLowerCase();
    if (!X_HOSTS.has(host)) return undefined;
    const url = new URL(safe);
    url.protocol = "https:";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

/** 规范化 X 用户名：去空白与可选前导 @，必须 ^[A-Za-z0-9_]{1,15}$，否则 undefined。 */
export function normalizeXAuthor(raw: string): string | undefined {
  const handle = String(raw ?? "").trim().replace(/^@/, "");
  return X_HANDLE_RE.test(handle) ? handle : undefined;
}

/** 模型手写的检索算子（site:/after:/before:，可带 +/- 前缀）：精准剥离，不吞后续词。 */
const SEARCH_OPERATOR_RE = /[+-]?(?:site|after|before):[A-Za-z0-9._:/-]+/g;

/** 剥算子 + 收敛空白；长度校验（UTF-16 .length 1..80）在 execute 层做。 */
export function normalizeXSearchQuery(rawQuery: string): string {
  return String(rawQuery ?? "").replace(SEARCH_OPERATOR_RE, " ").replace(/\s+/g, " ").trim();
}

/** X 的时间按 UTC+8 展示；after: 起始日与之同域切分。 */
const TZ_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

/** ms → UTC+8 的 YYYY-MM-DD（after: 算子用）。 */
export function utc8DateOf(ms: number): string {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** ms → UTC+8 的 YYYY-MM-DD HH:mm（推文时间用）。 */
export function utc8DateTimeOf(ms: number): string {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * 拼最终检索词：有 author 时 `site:x.com/<author>/status <词>`，否则 `site:x.com <词>`；
 * days > 0 时追加 `after:YYYY-MM-DD`。author 必须已过 normalizeXAuthor。
 */
export function buildXSearchQuery(cleanedQuery: string, author: string | undefined, days: number, nowMs: number): string {
  const base = author !== undefined ? `site:x.com/${author}/status ${cleanedQuery}` : `site:x.com ${cleanedQuery}`;
  if (days <= 0) return base;
  return `${base} after:${utc8DateOf(nowMs - days * DAY_MS)}`;
}

// =====================================================================================
// FxTwitter 详情
// =====================================================================================

/** 响应侧错误（HTTP / FxTwitter 业务码 / 结构 / 封顶）；网络与取消不属于它，原样上抛。 */
export class XSearchResponseError extends SearchResponseError {}

/** 一条推文详情：全部字段已清洗，text 不含内嵌 URL，mediaSummary 不含图床地址。 */
export interface FxTweetDetail {
  tweetId: string;
  authorName: string;
  authorHandle: string;
  canonicalUrl: string;
  text: string;
  createdAt: string;
  likes?: number;
  retweets?: number;
  replies?: number;
  views?: number;
  mediaSummary?: string;
  quote?: { authorHandle: string; text: string };
}

export interface FetchFxTweetOptions {
  handle: string;
  tweetId: string;
  /** 代理地址；缺省 resolveXSearchProxy()。 */
  proxyUrl?: string;
  timeoutMs?: number;
  /** 外部取消信号（与 timeoutMs 合成）；已 aborted 直接拒绝，不发请求。 */
  signal?: AbortSignal;
  /** 测试注入：给了就不再建代理（单测不碰网络）。线上路径必须经 createProxyFetch。 */
  fetch?: typeof fetch;
}

/** 仅有限非负整数才采纳。 */
function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 媒体摘要：只报数量与种类，绝不暴露任何图床/视频 URL。 */
function mediaSummaryOf(media: unknown): string | undefined {
  if (media === null || typeof media !== "object" || Array.isArray(media)) return undefined;
  const record = media as Record<string, unknown>;
  const count = (key: string): number => (Array.isArray(record[key]) ? (record[key] as unknown[]).length : 0);
  const parts: string[] = [];
  const photos = count("photos");
  if (photos > 0) parts.push(`${photos} 张图`);
  if (count("videos") > 0) parts.push("视频");
  if (count("animated_gif") > 0 || count("gifs") > 0) parts.push("GIF");
  return parts.length > 0 ? parts.join("/") : undefined;
}

/** 推文时间：优先 created_timestamp（秒），其次 created_at；都解析不了给清洗后的原串。 */
function createdAtOf(tweet: Record<string, unknown>): string {
  const ts = tweet.created_timestamp;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return utc8DateTimeOf(ts * 1000);
  const raw = typeof tweet.created_at === "string" ? tweet.created_at : "";
  const parsed = raw.length > 0 ? Date.parse(raw) : Number.NaN;
  if (Number.isFinite(parsed)) return utc8DateTimeOf(parsed);
  return cleanSearchText(raw, 40) || "时间未知";
}

/** 作者 handle：校验合法，不合法回退调用方给的 handle（它已过校验）。 */
function handleOf(author: unknown, fallback: string): string {
  if (author !== null && typeof author === "object" && !Array.isArray(author)) {
    const ok = normalizeXAuthor(String((author as Record<string, unknown>).screen_name ?? ""));
    if (ok !== undefined) return ok;
  }
  return fallback;
}

/** 从推文对象安全提取并清洗全部字段；缺 id 或 id 与入参不一致视为结构不对。 */
function extractTweet(tweet: unknown, fallbackHandle: string, fallbackId: string): FxTweetDetail {
  if (tweet === null || typeof tweet !== "object" || Array.isArray(tweet)) {
    throw new XSearchResponseError("响应格式不对");
  }
  const t = tweet as Record<string, unknown>;
  const rawId = typeof t.id === "string" || typeof t.id === "number" ? String(t.id) : "";
  const tweetId = rawId.length > 0 ? rawId : fallbackId;
  if (!X_TWEET_ID_RE.test(tweetId)) throw new XSearchResponseError("响应格式不对");
  const authorName = cleanSearchText((t.author as Record<string, unknown> | undefined)?.name, 40) || "未知作者";
  const authorHandle = handleOf(t.author, fallbackHandle);
  const canonicalUrl = sanitizeUrl(`https://x.com/${authorHandle}/status/${tweetId}`);
  if (canonicalUrl === undefined) throw new XSearchResponseError("响应格式不对");
  const detail: FxTweetDetail = {
    tweetId,
    authorName,
    authorHandle,
    canonicalUrl,
    text: cleanSearchText(t.text, 400),
    createdAt: createdAtOf(t),
  };
  const likes = nonNegInt(t.likes);
  const retweets = nonNegInt(t.retweets);
  const replies = nonNegInt(t.replies);
  const views = nonNegInt(t.views);
  if (likes !== undefined) detail.likes = likes;
  if (retweets !== undefined) detail.retweets = retweets;
  if (replies !== undefined) detail.replies = replies;
  if (views !== undefined) detail.views = views;
  const mediaSummary = mediaSummaryOf(t.media);
  if (mediaSummary !== undefined) detail.mediaSummary = mediaSummary;
  const quote = t.quote;
  if (quote !== null && typeof quote === "object" && !Array.isArray(quote)) {
    const q = quote as Record<string, unknown>;
    const text = cleanSearchText(q.text, 120);
    const qAuthor = q.author === null || typeof q.author === "object" ? (q.author as Record<string, unknown> | null) : null;
    const qHandle = qAuthor ? normalizeXAuthor(String(qAuthor.screen_name ?? "")) ?? normalizeXAuthor(String(qAuthor.name ?? "")) : undefined;
    if (text.length > 0 || qHandle !== undefined) {
      detail.quote = { authorHandle: qHandle ?? "unknown", text };
    }
  }
  return detail;
}

/** 超时与外部 signal 合成；缺省 timeoutMs 用 FX_DEFAULT_TIMEOUT_MS。 */
function composeSignal(external: AbortSignal | undefined, timeoutMs: number, label = "fxtwitter"): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error(`${label} timed out after ${timeoutMs}ms`);
    err.name = "AbortError";
    ctrl.abort(err);
  }, timeoutMs);
  timer.unref?.();
  const onAbort = (): void => ctrl.abort(external?.reason);
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    dispose: (): void => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

/** FxTwitter 响应体读取：固定 512KiB 封顶，超限是响应错误。 */
function readBodyCapped(res: Response): Promise<string> {
  return readBodyCappedWith(res, FX_RESPONSE_MAX_BYTES, (message) => new XSearchResponseError(message));
}

/** 读取响应体并封顶（兼容没有 ReadableStream body 的测试 Response）；超限按调用方给的错误类型抛。 */
async function readBodyCappedWith(res: Response, maxBytes: number, error: (message: string) => Error): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    throw error(`响应超限(>${maxBytes}B)`);
  }
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const textBody = await res.text();
    if (Buffer.byteLength(textBody, "utf8") > maxBytes) {
      throw error(`响应超限(>${maxBytes}B)`);
    }
    return textBody;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw error(`响应超限(>${maxBytes}B)`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

/**
 * 经 7897 代理拉一条推文详情（api.fxtwitter.com/<handle>/status/<id>）。
 * 线上路径（未注入 fetch）：createProxyFetch 返回 undefined 即代理地址非法，直接抛，
 * 绝不回退直连。非 2xx / FxTwitter 业务码非 200 / 缺 tweet / 非 JSON / 超限 →
 * XSearchResponseError；超时、外部取消与网络错误原样上抛（AbortError 不包装）。
 */
export async function fetchFxTweet(options: FetchFxTweetOptions): Promise<FxTweetDetail> {
  const timeoutMs = options.timeoutMs ?? FX_DEFAULT_TIMEOUT_MS;
  const external = options.signal;
  if (external?.aborted) throw external.reason;

  let doFetch: typeof fetch;
  if (options.fetch !== undefined) {
    doFetch = options.fetch;
  } else {
    const proxyUrl = options.proxyUrl ?? resolveXSearchProxy();
    const proxied = createProxyFetch(proxyUrl, { idleTimeoutMs: timeoutMs, maxResponseBytes: FX_RESPONSE_MAX_BYTES });
    if (proxied === undefined) throw new Error(`X 检索代理地址不合法：${proxyUrl}`);
    doFetch = proxied;
  }

  const { signal, dispose } = composeSignal(external, timeoutMs);
  try {
    const res = await doFetch(`${FX_TWITTER_API_BASE}/${options.handle}/status/${options.tweetId}`, {
      method: "GET",
      signal,
      headers: { accept: "application/json", "user-agent": FX_USER_AGENT },
    });
    if (!res.ok) {
      // 不 await cancel：tee 过的 body 单分支 cancel 要等另一分支，可能永不 resolve；直接放任 GC 回收
      void Promise.resolve(res.body?.cancel()).catch(() => undefined);
      throw new XSearchResponseError(`HTTP ${res.status}`);
    }
    const body = await readBodyCapped(res);
    let j: unknown;
    try {
      j = JSON.parse(body);
    } catch {
      throw new XSearchResponseError("响应不是 JSON");
    }
    if (j === null || typeof j !== "object" || Array.isArray(j)) {
      throw new XSearchResponseError("响应格式不对");
    }
    const record = j as Record<string, unknown>;
    const code = record.code;
    if (code !== undefined && code !== 200) {
      const message = cleanSearchText(record.message, 80);
      throw new XSearchResponseError(message.length > 0 ? message : `FxTwitter code ${String(code)}`);
    }
    if (record.tweet === undefined) throw new XSearchResponseError("响应格式不对");
    return extractTweet(record.tweet, options.handle, options.tweetId);
  } finally {
    dispose();
  }
}

// =====================================================================================
// X Syndication 用户时间线
// =====================================================================================

export interface FetchSyndicationTimelineOptions {
  /** 已过 normalizeXAuthor 的用户名。 */
  handle: string;
  /** 最多取几条；缺省 SYNDICATION_DEFAULT_LIMIT，封顶 SYNDICATION_MAX_LIMIT。 */
  limit?: number;
  /** 代理地址；缺省 resolveXSearchProxy()。 */
  proxyUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 测试注入：给了就不再建代理。线上路径必须经 createProxyFetch。 */
  fetch?: typeof fetch;
}

/** 推文对象 → FxTweetDetail；缺 id 视为结构不对（时间线里一条坏掉不应拖垮整页，调用方跳过）。 */
function syndicationTweetToDetail(tweet: unknown, fallbackHandle: string): FxTweetDetail | undefined {
  if (tweet === null || typeof tweet !== "object" || Array.isArray(tweet)) return undefined;
  const t = tweet as Record<string, unknown>;
  const rawId = typeof t.id_str === "string" ? t.id_str : typeof t.id === "string" ? t.id : "";
  if (!X_TWEET_ID_RE.test(rawId)) return undefined;
  const author = t.user !== null && typeof t.user === "object" && !Array.isArray(t.user) ? (t.user as Record<string, unknown>) : {};
  const name = cleanSearchText(author.name, 40);
  const handle = handleOf(author, fallbackHandle);
  const canonicalUrl = sanitizeUrl(`https://x.com/${handle}/status/${rawId}`);
  if (canonicalUrl === undefined) return undefined;
  const detail: FxTweetDetail = {
    tweetId: rawId,
    authorName: name.length > 0 ? name : "未知作者",
    authorHandle: handle,
    canonicalUrl,
    text: cleanSearchText(typeof t.full_text === "string" ? t.full_text : t.text, 400),
    createdAt: createdAtOf(t),
  };
  const likes = nonNegInt(t.favorite_count);
  const retweets = nonNegInt(t.retweet_count);
  const replies = nonNegInt(t.reply_count);
  if (likes !== undefined) detail.likes = likes;
  if (retweets !== undefined) detail.retweets = retweets;
  if (replies !== undefined) detail.replies = replies;
  // Syndication 的 media 条目带 type（photo / video / animated_gif），按类型计数，只报数量不报地址
  const entities = t.extended_entities ?? t.entities;
  const mediaList = entities !== null && typeof entities === "object" ? (entities as Record<string, unknown>).media : undefined;
  if (Array.isArray(mediaList)) {
    const buckets: Record<string, unknown[]> = { photos: [], videos: [], animated_gif: [] };
    for (const m of mediaList) {
      const type = m !== null && typeof m === "object" ? (m as Record<string, unknown>).type : undefined;
      if (type === "photo") buckets.photos.push(m);
      else if (type === "video") buckets.videos.push(m);
      else if (type === "animated_gif") buckets.animated_gif.push(m);
    }
    const mediaSummary = mediaSummaryOf(buckets);
    if (mediaSummary !== undefined) detail.mediaSummary = mediaSummary;
  }
  return detail;
}

/** 从 HTML 里抠出 __NEXT_DATA__ 的 JSON 文本；没有返回 undefined。 */
export function extractNextDataJson(html: string): string | undefined {
  const open = /<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>/i.exec(html);
  if (open === null || open.index === undefined) return undefined;
  const start = open.index + open[0].length;
  const close = html.indexOf("</script>", start);
  if (close < 0) return undefined;
  return html.slice(start, close).trim();
}

/** 把 __NEXT_DATA__ JSON 解成时间线推文（未清洗前的原始 tweet 对象）；结构不对抛 XSearchResponseError。 */
export function parseSyndicationTimeline(nextDataJson: string, handle: string, limit: number): FxTweetDetail[] {
  let j: unknown;
  try {
    j = JSON.parse(nextDataJson);
  } catch {
    throw new XSearchResponseError("响应不是 JSON");
  }
  const props = (j as { props?: { pageProps?: { timeline?: { entries?: unknown } } } } | null)?.props?.pageProps?.timeline?.entries;
  if (!Array.isArray(props)) throw new XSearchResponseError("响应格式不对");
  const out: FxTweetDetail[] = [];
  const seen = new Set<string>();
  for (const entry of props) {
    const tweet = entry !== null && typeof entry === "object" ? (entry as { content?: { tweet?: unknown } }).content?.tweet : undefined;
    if (tweet === undefined) continue;
    const detail = syndicationTweetToDetail(tweet, handle);
    if (detail === undefined || seen.has(detail.tweetId)) continue;
    seen.add(detail.tweetId);
    out.push(detail);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 经 7897 代理拉 syndication.twitter.com 的用户时间线页并解析成推文列表（最新在前）。
 * 线上路径（未注入 fetch）：createProxyFetch 返回 undefined 即代理地址非法，直接抛，绝不回退直连。
 * 非 2xx / 缺 __NEXT_DATA__ / 非 JSON / 结构不对 → XSearchResponseError；超时、取消、网络错误原样上抛。
 * 空时间线（账号没发过推或被保护）返回空数组，不是错误。
 */
export async function fetchSyndicationTimeline(options: FetchSyndicationTimelineOptions): Promise<FxTweetDetail[]> {
  const timeoutMs = options.timeoutMs ?? SYNDICATION_DEFAULT_TIMEOUT_MS;
  const limit = Math.min(SYNDICATION_MAX_LIMIT, Math.max(1, options.limit ?? SYNDICATION_DEFAULT_LIMIT));
  const external = options.signal;
  if (external?.aborted) throw external.reason;

  let doFetch: typeof fetch;
  if (options.fetch !== undefined) {
    doFetch = options.fetch;
  } else {
    const proxyUrl = options.proxyUrl ?? resolveXSearchProxy();
    const proxied = createProxyFetch(proxyUrl, { idleTimeoutMs: timeoutMs, maxResponseBytes: SYNDICATION_RESPONSE_MAX_BYTES });
    if (proxied === undefined) throw new Error(`X 检索代理地址不合法：${proxyUrl}`);
    doFetch = proxied;
  }

  const { signal, dispose } = composeSignal(external, timeoutMs, "syndication");
  try {
    const res = await doFetch(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${options.handle}`, {
      method: "GET",
      signal,
      headers: { accept: "text/html", "user-agent": FX_USER_AGENT },
    });
    if (!res.ok) {
      void Promise.resolve(res.body?.cancel()).catch(() => undefined);
      throw new XSearchResponseError(`HTTP ${res.status}`);
    }
    const body = await readBodyCappedWith(res, SYNDICATION_RESPONSE_MAX_BYTES, (message) => new XSearchResponseError(message));
    const nextData = extractNextDataJson(body);
    if (nextData === undefined) throw new XSearchResponseError("响应格式不对");
    return parseSyndicationTimeline(nextData, options.handle, limit);
  } finally {
    dispose();
  }
}

// =====================================================================================
// Gemini Google Search
// =====================================================================================

/** Gemini 渠道配置：baseUrl 带协议（google-generative-ai 必须带 /v1beta），apiKey 只驻内存。 */
export interface GeminiSearchConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  proxy?: string;
}

/** models.json 里 provider 的最小形状（只读需要的字段）。 */
interface ModelsFileShape {
  providers?: Record<string, { api?: string; baseUrl?: string; proxy?: string; models?: { id?: string }[] }>;
}

/** auth.json 最小形状：provider → { key } 或 { apiKey }。 */
type AuthFileShape = Record<string, { key?: unknown; apiKey?: unknown } | undefined>;

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function nonEmptyKey(entry: { key?: unknown; apiKey?: unknown } | undefined): string | undefined {
  for (const candidate of [entry?.key, entry?.apiKey]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

/** 模型选择：优先 gemini-3-flash，其次首个 id 含 flash 的，否则首个；都没有 undefined。 */
function pickGeminiModel(models: { id?: string }[] | undefined): string | undefined {
  const ids = (models ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) return undefined;
  return ids.find((id) => id === "gemini-3-flash") ?? ids.find((id) => id.toLowerCase().includes("flash")) ?? ids[0]!;
}

/**
 * 从 models.json + auth.json 解析 Gemini Google Search 通道：优先 providers["cliproxyapi-gemini"]，
 * 否则第一个 api === "google-generative-ai" 且 auth.json 里有非空 key/apiKey 的 provider。
 * 文件缺失 / JSON 损坏 / 没有候选 → undefined（工具据此报 x_search_noconfig）。不打印任何密钥。
 */
export function resolveGeminiSearchConfig(modelsPath: string, credentialsPath: string): GeminiSearchConfig | undefined {
  const modelsFile = readJsonFile(modelsPath);
  const authFile = readJsonFile(credentialsPath);
  if (modelsFile === null || typeof modelsFile !== "object" || authFile === null || typeof authFile !== "object") return undefined;
  const providers = (modelsFile as ModelsFileShape).providers ?? {};
  const auth = authFile as AuthFileShape;
  const preferred = providers["cliproxyapi-gemini"];
  const candidates = preferred !== undefined ? [["cliproxyapi-gemini", preferred] as const] : Object.entries(providers);
  for (const [name, provider] of candidates) {
    if (provider === null || typeof provider !== "object") continue;
    if (name !== "cliproxyapi-gemini" && provider.api !== "google-generative-ai") continue;
    if (typeof provider.baseUrl !== "string" || provider.baseUrl.trim().length === 0) continue;
    const apiKey = nonEmptyKey(auth[name]);
    if (apiKey === undefined) continue;
    const model = pickGeminiModel(provider.models);
    if (model === undefined) continue;
    const proxy = validProxy(provider.proxy) ? provider.proxy.trim() : undefined;
    return { baseUrl: provider.baseUrl.trim(), apiKey, model, ...(proxy ? { proxy } : {}) };
  }
  return undefined;
}

/** 一条真实外网来源（groundingChunks 解出的目标）。 */
export interface GeminiSearchSource {
  title: string;
  url: string;
}

export interface GeminiXSearchResult {
  /** 清洗后的中文检索摘要，不含任何 URL。 */
  summary: string;
  /** 解跳转后的真实来源（最多 GEMINI_SOURCES_MAX 条，已去重）。 */
  sources: GeminiSearchSource[];
  /** sources 里识别出的真实推文引用（按 tweetId 去重）。 */
  statusRefs: XStatusRef[];
}

export interface GeminiGoogleSearchOptions {
  config: GeminiSearchConfig;
  query: string;
  /** 检索模式：x=偏向 X/Twitter 推文与讨论（缺省，供 x_search）；web=通用外网 Google 搜索（供 search scope=global）。 */
  mode?: "x" | "web";
  /** 时间范围提示（天）；0 / 缺省不限。 */
  days?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 测试注入主请求；线上缺省按 config.proxy / 内网地址决定。 */
  fetch?: typeof fetch;
  /** 解 grounding-api-redirect 用的 7897 代理地址；缺省 resolveXSearchProxy()。 */
  proxyUrl?: string;
  /** 测试注入解跳转请求；线上缺省 createProxyFetch(proxyUrl)。 */
  redirectFetch?: typeof fetch;
  /** 测试注入时钟（after 提示用）。 */
  now?: () => number;
}

/** 模型正文里残留的裸域名（不带 scheme，如 x.com/a/status/1）：也剥掉，防止 seen-links 被幻觉污染。 */
const EMBEDDED_BARE_URL_RE = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|co|me|tv|cc|info|app|xyz)\b(?:\/[^\s<>'"`，。！？）)]*)?/gi;

function stripAllUrls(raw: unknown, maxLen: number): string {
  return cleanSearchText(cleanSearchText(raw, maxLen * 4).replace(EMBEDDED_BARE_URL_RE, " "), maxLen);
}

/** groundingChunks → 真实来源：redirect 域的经 7897 代理 manual 解 Location；其它直接 sanitizeUrl。 */
async function resolveGroundingSources(
  chunks: unknown,
  redirectFetch: () => Promise<typeof fetch | undefined>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<GeminiSearchSource[]> {
  if (!Array.isArray(chunks)) return [];
  type Pending = { title: string; uri: string; needsRedirect: boolean };
  const pending: Pending[] = [];
  for (const chunk of chunks) {
    const web = chunk !== null && typeof chunk === "object" ? (chunk as { web?: { title?: unknown; uri?: unknown } }).web : undefined;
    const uri = sanitizeUrl(web?.uri);
    if (uri === undefined) continue;
    let host: string;
    try {
      host = new URL(uri).hostname.toLowerCase();
    } catch {
      continue;
    }
    pending.push({ title: cleanSearchText(web?.title, 80) || "无标题", uri, needsRedirect: host === GROUNDING_REDIRECT_HOST });
  }
  const resolved = await Promise.all(
    pending.map(async (item): Promise<GeminiSearchSource | undefined> => {
      if (!item.needsRedirect) return { title: item.title, url: parseXStatusUrl(item.uri)?.canonicalUrl ?? item.uri };
      if (signal?.aborted) return undefined;
      const doFetch = await redirectFetch();
      if (doFetch === undefined) return undefined;
      try {
        const res = await doFetch(item.uri, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
        const location = res.headers.get("location");
        void Promise.resolve(res.body?.cancel()).catch(() => undefined);
        const target = sanitizeUrl(location);
        if (target === undefined || new URL(target).hostname.toLowerCase() === GROUNDING_REDIRECT_HOST) return undefined;
        // 推文链接规范化成 https://x.com/<handle>/status/<id>（去 ?s=20 之类跟踪参数），其余原样
        return { title: item.title, url: parseXStatusUrl(target)?.canonicalUrl ?? target };
      } catch {
        return undefined;
      }
    }),
  );
  const seen = new Set<string>();
  const out: GeminiSearchSource[] = [];
  for (const source of resolved) {
    if (source === undefined || seen.has(source.url)) continue;
    seen.add(source.url);
    out.push(source);
    if (out.length >= GEMINI_SOURCES_MAX) break;
  }
  return out;
}

/**
 * 关键词 → Gemini（google_search 工具）→ { summary, sources, statusRefs }。
 * 主请求：config.proxy 存在且未注入 fetch 且目标是 https 时走 createProxyFetch(config.proxy)；内网 http（cliproxyapi）直连。
 * 非 2xx / 非 JSON / 缺 candidates → XSearchResponseError；超时、取消、网络错误原样上抛。
 */
export async function geminiGoogleSearch(options: GeminiGoogleSearchOptions): Promise<GeminiXSearchResult> {
  const timeoutMs = options.timeoutMs ?? GEMINI_SEARCH_DEFAULT_TIMEOUT_MS;
  const { config } = options;
  const endpoint = `${config.baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(config.model)}:generateContent`;
  const external = options.signal;
  if (external?.aborted) throw external.reason;

  let doFetch: typeof fetch;
  if (options.fetch !== undefined) {
    doFetch = options.fetch;
  } else if (config.proxy !== undefined && new URL(endpoint).protocol === "https:") {
    const proxied = createProxyFetch(config.proxy, { idleTimeoutMs: timeoutMs, maxResponseBytes: GEMINI_RESPONSE_MAX_BYTES });
    if (proxied === undefined) throw new Error(`Gemini 代理地址不合法：${config.proxy}`);
    doFetch = proxied;
  } else {
    doFetch = fetch;
  }

  const days = options.days ?? 0;
  const afterHint = days > 0 ? `重点关注最近 ${days} 天（${utc8DateOf((options.now ?? Date.now)() - days * DAY_MS)} 之后）的内容。` : "";
  const lead =
    options.mode === "web"
      ? `用 Google Search 检索与「${options.query}」相关的外网最新信息、事实与资料。${afterHint}`
      : `用 Google Search 检索与「${options.query}」相关的 X (Twitter) 推文和外网最新讨论。${afterHint}`;
  const prompt = [
    lead,
    "用简洁中文总结关键事实（核心结论、关键细节与时间），分点列出。",
    "严禁编造任何 URL 或推文 ID；正文里不要写链接，来源由系统另行附带。",
  ].join("\n");

  const { signal, dispose } = composeSignal(external, timeoutMs, "gemini search");
  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", "x-goog-api-key": config.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
      }),
    });
    if (!res.ok) {
      void Promise.resolve(res.body?.cancel()).catch(() => undefined);
      throw new XSearchResponseError(`HTTP ${res.status}`);
    }
    const body = await readBodyCappedWith(res, GEMINI_RESPONSE_MAX_BYTES, (message) => new XSearchResponseError(message));
    let j: unknown;
    try {
      j = JSON.parse(body);
    } catch {
      throw new XSearchResponseError("响应不是 JSON");
    }
    const candidate = j !== null && typeof j === "object" ? ((j as { candidates?: unknown[] }).candidates ?? [])[0] : undefined;
    if (candidate === null || typeof candidate !== "object") throw new XSearchResponseError("响应格式不对");
    const content = (candidate as { content?: { parts?: { text?: unknown }[] } }).content;
    const rawText = Array.isArray(content?.parts) ? content.parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
    const summary = stripAllUrls(rawText, 600);
    const grounding = (candidate as { groundingMetadata?: { groundingChunks?: unknown } }).groundingMetadata;
    const proxyUrl = options.proxyUrl ?? resolveXSearchProxy();
    const sources = await resolveGroundingSources(
      grounding?.groundingChunks,
      async () => {
        if (options.redirectFetch !== undefined) return options.redirectFetch;
        return createProxyFetch(proxyUrl, { idleTimeoutMs: GEMINI_REDIRECT_TIMEOUT_MS, maxResponseBytes: 64 * 1024 });
      },
      GEMINI_REDIRECT_TIMEOUT_MS,
      signal,
    );
    const seen = new Set<string>();
    const statusRefs: XStatusRef[] = [];
    for (const source of sources) {
      const ref = parseXStatusUrl(source.url);
      if (ref === undefined || seen.has(ref.tweetId)) continue;
      seen.add(ref.tweetId);
      statusRefs.push(ref);
    }
    return { summary, sources, statusRefs };
  } finally {
    dispose();
  }
}
