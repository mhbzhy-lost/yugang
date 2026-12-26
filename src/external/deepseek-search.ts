/**
 * DeepSeek Search 共享客户端（2026-11-25 从 src/tools/search/tool.ts 抽出）。
 *
 * 只做一件事：POST 关键词到 DeepSeek Search API，封顶校验响应，返回**未清洗**的
 * 原始字段（rawTitle/rawSummary/rawSnippet）+ 已解析的 date/publishedAtMs/rerankScore，
 * 截断与选优规则留给各调用方（search 用 summary||snippet，bili_search 用 snippet 优先）。
 *
 * 机械边界（与旧 search/tool.ts 逐字等价）：
 *  - `rawResults.slice(0, count)` **先于** URL 过滤：前 count 条里的非法 URL 直接丢，
 *    不越界补后面的条目；
 *  - URL 过 sanitizeUrl（scheme 白名单，非法即丢弃）；
 *  - 响应非 2xx / 非 JSON / 非法结构 / 超结果上限 / 超 1MiB → SearchResponseError；
 *  - 网络错误、超时与外部 AbortSignal 取消**原样上抛**（AbortError 不包装），
 *    调用方只把 SearchResponseError 翻译成用户文案。
 *
 * 这里不放任何模型可见文案。
 */
import { readBodyCapped, ResponseTooLargeError } from "../lib/http.ts";
import { sanitizeExternalForModel, sanitizeUrl } from "./sanitize.ts";

export const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
export const SEARCH_RESPONSE_MAX_BYTES = 1 * 1024 * 1024;
export const SEARCH_RESULTS_MAX = 100;
export const DEEPSEEK_IMAGE_QUERY_MAX_CHARS = 10_000;
export const DEEPSEEK_IMAGE_URL_MAX_CHARS = 8_192;
export const DEEPSEEK_IMAGE_BASE64_MAX_DECODED_BYTES = 32 * 1024 * 1024;
export const DEEPSEEK_IMAGE_COUNT_MAX = 50;

const EMBEDDED_URL_RE = /(?:https?:\/\/|www\.)[^\s<>'"`]+/gi;
const ERROR_SNIPPET_MAX_BYTES = 4096;

/** 响应侧错误（HTTP/结构/封顶）；网络与取消不属于它，原样上抛。 */
export class SearchResponseError extends Error {}

/** 一条搜索结果：url 已过 sanitizeUrl；raw* 是原文，调用方自行清洗截断。 */
export interface DeepSeekSearchItem {
  url: string;
  rawTitle: string;
  rawSummary: string;
  rawSnippet: string;
  /** 响应原始 date 字符串（非法/缺失时保留原样或 undefined）。 */
  date?: string;
  /** date 可解析时的发布时间（ms）；解析失败为 undefined。 */
  publishedAtMs?: number;
  /** 响应 rerank_score（仅有限数才映射）。 */
  rerankScore?: number;
}

/** 图片搜索区域相对坐标（[0, 1]，x_max > x_min、y_max > y_min）。 */
export interface DeepSeekImageRegion {
  readonly x_min?: number;
  readonly y_min?: number;
  readonly x_max?: number;
  readonly y_max?: number;
}

/** image_to_image 的查询图片：url 与 base64 互斥，二选一。 */
export type DeepSeekImageQueryInput =
  | { readonly url: string; readonly base64?: undefined; readonly region?: DeepSeekImageRegion }
  | { readonly base64: string; readonly url?: undefined; readonly region?: DeepSeekImageRegion };

/** 单条图片搜索结果附带的最匹配图片对象（全部链接过 sanitizeUrl，保持原始不透明字符串）。 */
export interface DeepSeekImageAsset {
  /** 网页中最匹配图片的原图地址（可能不存在，也不保证可访问）。 */
  readonly originUrl?: string;
  /** 对应原图的 alt 文本（原文，调用方按需 cleanSearchText）。 */
  readonly imageAlt: string;
  /** DeepSeek 提供的原图临时直链（7 天有效，不可用时省略）。 */
  readonly url?: string;
  /** DeepSeek 提供的缩略图临时直链（7 天有效，不可用时省略）。 */
  readonly thumbnailUrl?: string;
}

/** 一条图片搜索结果（文搜图 / 图搜图共用）。 */
export interface DeepSeekImageSearchItem extends DeepSeekSearchItem {
  readonly siteName?: string;
  readonly authority?: number;
  readonly image: DeepSeekImageAsset;
}

export interface DeepSeekSearchOptions {
  apiKey: string;
  query: string;
  count: number;
  /** 单次请求超时（缺省 20s），与外部 signal 合成。 */
  timeoutMs?: number;
  endpoint?: string;
  /** 外部取消信号（工具外层超时/宿主中止）；已 aborted 直接拒绝，不发请求。 */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface DeepSeekImageSearchOptions {
  readonly apiKey: string;
  readonly type: "text_to_image" | "image_to_image";
  readonly query?: string;
  readonly image?: DeepSeekImageQueryInput;
  /** 返回条数（1–50，缺省 10）。 */
  readonly count?: number;
  readonly oriQuestion?: string;
  readonly needContent?: boolean;
  /** 单次请求超时（缺省 25s），与外部 signal 合成。 */
  readonly timeoutMs?: number;
  readonly endpoint?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
}

/** 清洗外部文本，并移除标题/摘要里的 URL，避免出口侧把它们误登记为显式链接。 */
export function cleanSearchText(value: unknown, maxLen: number): string {
  // 面向模型的出口：两遍都走 sanitizeExternalForModel——B 站标题 / 推文 / 搜索摘要是陌生人的输入，
  // 除基础清洗外还须中和伪造的宿主括号标签；抹掉 URL 后可能拼出新标签，所以第二遍同样不能省
  const sanitized = sanitizeExternalForModel(typeof value === "string" ? value : "", { maxLen });
  return sanitizeExternalForModel(sanitized.replace(EMBEDDED_URL_RE, " "), { maxLen });
}

export async function deepseekSearch(options: DeepSeekSearchOptions): Promise<DeepSeekSearchItem[]> {
  const doFetch = options.fetch ?? fetch;
  const endpoint = options.endpoint ?? DEEPSEEK_SEARCH_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const external = options.signal;
  if (external?.aborted) throw external.reason;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = (): void => ctrl.abort(external?.reason);
  external?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({ query: options.query, count: options.count }),
    });
    if (!res.ok) {
      await Promise.resolve(res.body?.cancel()).catch(() => undefined);
      throw new SearchResponseError(`HTTP ${res.status}`);
    }
    const body = await readSearchResponseBody(res);
    let j: unknown;
    try {
      j = JSON.parse(body);
    } catch {
      throw new SearchResponseError("响应不是 JSON");
    }
    if (j === null || typeof j !== "object" || Array.isArray(j)) {
      throw new SearchResponseError("响应格式不对");
    }
    const rawResults = (j as { results?: unknown }).results;
    if (rawResults !== undefined && !Array.isArray(rawResults)) {
      throw new SearchResponseError("响应结果格式不对");
    }
    if (Array.isArray(rawResults) && rawResults.length > SEARCH_RESULTS_MAX) {
      throw new SearchResponseError("响应结果过多");
    }
    // 顺序契约：先 slice(0, count) 再逐项校验 URL——非法条目丢弃但不越界补位。
    return (Array.isArray(rawResults) ? rawResults : []).slice(0, options.count).flatMap((raw) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
      const result = raw as Record<string, unknown>;
      const url = sanitizeUrl(typeof result.url === "string" ? result.url : "");
      if (url === undefined) return [];
      const date = typeof result.date === "string" ? result.date : undefined;
      const parsed = date !== undefined ? Date.parse(date) : Number.NaN;
      const rerank = typeof result.rerank_score === "number" && Number.isFinite(result.rerank_score)
        ? result.rerank_score
        : undefined;
      return [{
        url,
        rawTitle: typeof result.title === "string" ? result.title : "",
        rawSummary: typeof result.summary === "string" ? result.summary : "",
        rawSnippet: typeof result.snippet === "string" ? result.snippet : "",
        ...(date !== undefined ? { date } : {}),
        ...(Number.isFinite(parsed) ? { publishedAtMs: parsed } : {}),
        ...(rerank !== undefined ? { rerankScore: rerank } : {}),
      }];
    });
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

/** 读取响应体并封顶；兼容没有 ReadableStream body 的测试/运行时 Response。读流过程中的 abort/网络异常原样上抛（不伪装成响应错误）；只有超限才在这里收口。 */
async function readSearchResponseBody(res: Response): Promise<string> {
  try {
    return await readBodyCapped(res, SEARCH_RESPONSE_MAX_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw new SearchResponseError(`响应超限(>${SEARCH_RESPONSE_MAX_BYTES}B)`);
    throw error;
  }
}

/** 从非 2xx 响应体读取一小段脱敏错误说明（如 Content Exists Risk），读失败时静默回退为空。 */
async function readErrorSnippet(res: Response): Promise<string> {
  try {
    const raw = await readBodyCapped(res, ERROR_SNIPPET_MAX_BYTES);
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } } | null;
    const msg = typeof parsed?.error?.message === "string" ? parsed.error.message : "";
    return msg ? sanitizeExternalForModel(msg, { maxLen: 200 }) : "";
  } catch {
    await Promise.resolve(res.body?.cancel?.()).catch(() => undefined);
    return "";
  }
}

function validateRegion(region: DeepSeekImageRegion): Required<DeepSeekImageRegion> {
  const xMin = region.x_min ?? 0;
  const yMin = region.y_min ?? 0;
  const xMax = region.x_max ?? 1;
  const yMax = region.y_max ?? 1;
  for (const v of [xMin, yMin, xMax, yMax]) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error("image_region_range");
    }
  }
  if (!(xMax > xMin) || !(yMax > yMin)) {
    throw new Error("image_region_bounds");
  }
  return { x_min: xMin, y_min: yMin, x_max: xMax, y_max: yMax };
}

function validateImageQueryInput(image: DeepSeekImageQueryInput): Record<string, unknown> {
  const hasUrl = typeof image.url === "string" && image.url.trim().length > 0;
  const hasBase64 = typeof image.base64 === "string" && image.base64.trim().length > 0;
  if (hasUrl === hasBase64) {
    throw new Error("image_input_xor");
  }
  const out: Record<string, unknown> = {};
  if (hasUrl) {
    const rawUrl = image.url!.trim();
    if (rawUrl.length > DEEPSEEK_IMAGE_URL_MAX_CHARS) {
      throw new Error("image_url_too_long");
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("image_url_invalid");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.username || parsed.password) {
      throw new Error("image_url_invalid");
    }
    out.url = rawUrl;
  } else {
    const rawBase64 = image.base64!.trim();
    if (/^data:/i.test(rawBase64)) {
      throw new Error("image_base64_no_data_prefix");
    }
    const clean = rawBase64.replace(/\s+/g, "");
    if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      throw new Error("image_base64_invalid");
    }
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    const decodedBytes = Math.floor((clean.length * 3) / 4) - padding;
    if (decodedBytes <= 0 || decodedBytes > DEEPSEEK_IMAGE_BASE64_MAX_DECODED_BYTES) {
      throw new Error("image_base64_too_large");
    }
    out.base64 = clean;
  }
  if (image.region !== undefined) {
    out.region = validateRegion(image.region);
  }
  return out;
}

/**
 * DeepSeek 图片搜索（POST /v1/tools/search，type = text_to_image | image_to_image）：
 * - text_to_image：query 必填，禁止传 image；
 * - image_to_image：image 必填（url 与 base64 互斥，可选 region），query 可选；
 * - 响应保留 slice(0, count) 先于 URL 过滤，image.{url,thumbnail_url,originurl} 原样经 sanitizeUrl 保留。
 */
export async function deepseekImageSearch(options: DeepSeekImageSearchOptions): Promise<DeepSeekImageSearchItem[]> {
  const doFetch = options.fetch ?? fetch;
  const endpoint = options.endpoint ?? DEEPSEEK_SEARCH_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const count = options.count ?? 10;
  if (!Number.isInteger(count) || count < 1 || count > DEEPSEEK_IMAGE_COUNT_MAX) {
    throw new Error("image_search_count_invalid");
  }

  const payload: Record<string, unknown> = {
    type: options.type,
    count,
  };
  if (options.needContent === true) payload.need_content = true;

  const trimmedQuery = typeof options.query === "string" ? options.query.trim() : "";
  if (options.type === "text_to_image") {
    if (options.image !== undefined) throw new Error("text_to_image_forbids_image");
    if (!trimmedQuery || [...trimmedQuery].length > DEEPSEEK_IMAGE_QUERY_MAX_CHARS) {
      throw new Error("image_search_query_invalid");
    }
    payload.query = trimmedQuery;
  } else {
    if (!options.image) throw new Error("image_to_image_requires_image");
    payload.image = validateImageQueryInput(options.image);
    if (trimmedQuery) {
      if ([...trimmedQuery].length > DEEPSEEK_IMAGE_QUERY_MAX_CHARS) {
        throw new Error("image_search_query_invalid");
      }
      payload.query = trimmedQuery;
    }
  }

  const trimmedOri = typeof options.oriQuestion === "string" ? options.oriQuestion.trim() : "";
  if (trimmedOri && [...trimmedOri].length <= DEEPSEEK_IMAGE_QUERY_MAX_CHARS) {
    payload.ori_question = trimmedOri;
  }

  const external = options.signal;
  if (external?.aborted) throw external.reason;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = (): void => ctrl.abort(external?.reason);
  external?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await doFetch(endpoint, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const detail = await readErrorSnippet(res);
      throw new SearchResponseError(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
    }
    const body = await readSearchResponseBody(res);
    let j: unknown;
    try {
      j = JSON.parse(body);
    } catch {
      throw new SearchResponseError("响应不是 JSON");
    }
    if (j === null || typeof j !== "object" || Array.isArray(j)) {
      throw new SearchResponseError("响应格式不对");
    }
    const rawResults = (j as { results?: unknown }).results;
    if (rawResults !== undefined && !Array.isArray(rawResults)) {
      throw new SearchResponseError("响应结果格式不对");
    }
    if (Array.isArray(rawResults) && rawResults.length > SEARCH_RESULTS_MAX) {
      throw new SearchResponseError("响应结果过多");
    }
    return (Array.isArray(rawResults) ? rawResults : []).slice(0, count).flatMap((raw) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
      const result = raw as Record<string, unknown>;
      const url = sanitizeUrl(typeof result.url === "string" ? result.url : "");
      if (url === undefined) return [];
      const rawImg =
        result.image !== null && typeof result.image === "object" && !Array.isArray(result.image)
          ? (result.image as Record<string, unknown>)
          : {};
      const tempUrl = sanitizeUrl(typeof rawImg.url === "string" ? rawImg.url : "");
      const thumbUrl = sanitizeUrl(typeof rawImg.thumbnail_url === "string" ? rawImg.thumbnail_url : "");
      const originUrl = sanitizeUrl(typeof rawImg.originurl === "string" ? rawImg.originurl : "");
      const imageAlt = typeof rawImg.image_alt === "string" ? rawImg.image_alt : "";
      const date = typeof result.date === "string" ? result.date : undefined;
      const parsed = date !== undefined ? Date.parse(date) : Number.NaN;
      const rerank =
        typeof result.rerank_score === "number" && Number.isFinite(result.rerank_score)
          ? result.rerank_score
          : undefined;
      const authority =
        typeof result.authority === "number" && Number.isFinite(result.authority)
          ? Math.trunc(result.authority)
          : undefined;
      const siteName = typeof result.site_name === "string" && result.site_name.trim() ? result.site_name.trim() : undefined;
      return [{
        url,
        rawTitle: typeof result.title === "string" ? result.title : "",
        rawSummary: typeof result.summary === "string" ? result.summary : "",
        rawSnippet: typeof result.snippet === "string" ? result.snippet : "",
        ...(siteName !== undefined ? { siteName } : {}),
        ...(date !== undefined ? { date } : {}),
        ...(Number.isFinite(parsed) ? { publishedAtMs: parsed } : {}),
        ...(rerank !== undefined ? { rerankScore: rerank } : {}),
        ...(authority !== undefined ? { authority } : {}),
        image: {
          ...(originUrl !== undefined ? { originUrl } : {}),
          imageAlt,
          ...(tempUrl !== undefined ? { url: tempUrl } : {}),
          ...(thumbUrl !== undefined ? { thumbnailUrl: thumbUrl } : {}),
        },
      }];
    });
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}