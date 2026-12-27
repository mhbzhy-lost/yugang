import { requireMessage } from "../prompt/index.ts";
/**
 * SauceNAO 以图反查共享客户端（2026-12-21，EH 子代理 `saucenao` 工具专用，src/subagents/eh/tools.ts 消费）。
 *
 * 只做三件机械事：
 *  - resolveSauceNaoKey：只认 config/auth.json 的 `saucenao.key`（文件缺席 / 损坏 / 未配置一律 undefined，绝不读 .env、
 *    绝不打印明文；与 resolveDeepSeekSearchKey 同款读法）；
 *  - preprocessForSauceNao：`readLookImage` 围栏读图（MEDIA_ROOT realpath 围栏 + 魔数嗅探 + 25MB 上限，与 /avscan 同款）
 *    → sharp 去手机截屏上下的纯黑 / 纯白边（trim 后宽高都 ≥ 原图一半才采用，防止误裁纯色背景插画；trim 抛错或不满足比例
 *    一律回退原图）→ 最长边 ≤ 1000px 的 JPEG（q80）；
 *  - searchSauceNao：multipart POST 到 saucenao.com（`api_key` 只出现在 URL 查询串里，任何错误文案都先抹掉它），
 *    响应封顶 1MiB，解析为按相似度降序的候选——全部文本走 cleanSearchText 清洗并中和伪造宿主标签，`ext_urls` 只过
 *    sanitizeUrl 留作参考、绝不登记 seen-links。
 *
 * 网络：未注入 fetch 时走 createProxyFetch（`proxyUrl ?? resolveXSearchProxy()`，容器内可经 HTTPS_PROXY 访问），代理地址非法
 * 直接抛、绝不静默直连。外部 AbortSignal 取消原样上抛（AbortError 不包装）；超时 / HTTP / 格式 / API 错误抛 SauceNaoError。
 *
 * 这里不放人格 / 运行时协议 / 工具使用说明；错误文案只是随 isError 回子代理的机械错误细节（上游 header.message 等
 * 外部文本经脱敏清洗后才拼进去）。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { toAbortError } from "../lib/abort.ts";
import { readBodyCapped, ResponseTooLargeError } from "../lib/http.ts";
import { redactSecrets } from "../lib/redact.ts";
import { createProxyFetch, validProxy } from "../media/proxy-fetch.ts";
import { AUTH_PATH } from "../paths.ts";
import { readLookImage } from "../tools/look/tool.ts";
import { cleanSearchText } from "./deepseek-search.ts";
import { sanitizeUrl } from "./sanitize.ts";
import { resolveXSearchProxy } from "./x-search.ts";

export const SAUCENAO_ENDPOINT = "https://saucenao.com/search.php";
/** 响应体上限：5 条候选的 JSON 远到不了 1MiB，超出即当垃圾丢弃。 */
export const SAUCENAO_RESPONSE_MAX_BYTES = 1024 * 1024;
/** 缺省超时（毫秒）：含上传与上游检索。 */
export const SAUCENAO_TIMEOUT_MS = 20_000;
/** 单张输入图读取上限（readLookImage 的 maxBytes，与 /avscan 同口径）。 */
export const SAUCENAO_INPUT_MAX_BYTES = 25 * 1024 * 1024;
/** 上传图最长边（像素）。 */
export const SAUCENAO_MAX_SIDE = 1000;
/** 请求与解析的候选上限。 */
export const SAUCENAO_RESULTS_MAX = 5;
/** sharp trim 阈值：与左上角像素差超过该值才算「有内容」。 */
const TRIM_THRESHOLD = 25;
/** trim 后宽高都必须 ≥ 原图的这个比例才采用，否则视为误裁（纯色 / 近纯色背景的插画）回退原图。 */
const TRIM_MIN_RATIO = 0.5;
/** 错误细节里上游文本的长度上限（码点）。 */
const ERROR_DETAIL_MAX = 120;

export type SauceNaoErrorCode = "http" | "api" | "response" | "timeout" | "network";

/** 响应侧错误（HTTP / API status / 格式 / 封顶 / 超时 / 网络）；外部取消不属于它，原样上抛。message 绝不含 api_key。 */
export class SauceNaoError extends Error {
  readonly code: SauceNaoErrorCode;
  /** HTTP 状态码（仅 code = http）。 */
  readonly status?: number;

  constructor(code: SauceNaoErrorCode, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SauceNaoError";
    this.code = code;
    if (options?.status !== undefined) this.status = options.status;
  }
}

/** 一条反查候选：文本已清洗（去 URL、中和伪造宿主标签）；extUrls 只是合法 http(s) 参考，不是核验链接。 */
export interface SauceNaoCandidate {
  /** 相似度（百分数，0–100；上游缺失 / 非法按 0）。 */
  readonly similarity: number;
  readonly indexId?: number;
  readonly indexName?: string;
  readonly jpName?: string;
  readonly engName?: string;
  readonly source?: string;
  readonly title?: string;
  /** 作者 / 社团（数组按「、」合并；Pixiv 条目回落 author_name）。 */
  readonly creator?: string;
  readonly part?: string;
  readonly extUrls: readonly string[];
}

export interface SauceNaoSearchResult {
  /** 按相似度降序，最多 SAUCENAO_RESULTS_MAX 条。 */
  readonly candidates: readonly SauceNaoCandidate[];
  /** header 里的短窗剩余额度；上游没给就缺省。 */
  readonly shortRemaining?: number;
  /** header 里的当日剩余额度；上游没给就缺省。 */
  readonly longRemaining?: number;
}

export interface SearchSauceNaoOptions {
  readonly apiKey: string;
  /** 上传的图片字节（调用方已压缩成 JPEG）。 */
  readonly image: Buffer;
  /** 外部取消信号（工具外层超时 / 宿主中止）；已 aborted 直接拒绝，不发请求。 */
  readonly signal?: AbortSignal;
  /** 缺省 20s，与外部 signal 合成。 */
  readonly timeoutMs?: number;
  readonly endpoint?: string;
  /** 测试注入：给了就不再建代理（单测不碰网络）。线上路径必须经 createProxyFetch。 */
  readonly fetch?: typeof fetch;
  /** 缺省 resolveXSearchProxy()；非法值直接抛，绝不静默直连。 */
  readonly proxyUrl?: string;
}

/** SauceNAO 的 key：只认 auth.json 的 `saucenao.key`；文件缺席 / 损坏 / 未配置一律 undefined，绝不抛错、绝不打印。 */
export function resolveSauceNaoKey(credentialsPath: string = AUTH_PATH): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(credentialsPath, "utf8")) as { saucenao?: { key?: unknown } } | null;
    const key = parsed?.saucenao?.key;
    return typeof key === "string" && key.trim().length > 0 ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** readLookImage 的回执文案：外部客户端没有工具包 messages，这里只给机械错误细节（ref / size 由 readLookImage 渲染）。 */
const LOOK_MESSAGES: Readonly<Record<string, string>> = {
  look_missing: requireMessage(undefined, "look_read_look_missing"),
  look_outside: requireMessage(undefined, "look_read_look_outside"),
  media_big: requireMessage(undefined, "look_read_media_big"),
  look_type: requireMessage(undefined, "look_read_look_type"),
  look_metadata_invalid: requireMessage(undefined, "look_read_look_metadata_invalid"),
};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw toAbortError(signal.reason);
}

/**
 * 上传前预处理：围栏读图 → 去截屏纯色边 → 最长边 ≤ 1000px 的 JPEG（q80）。
 * 读图越界 / 非图片 / 超限由 readLookImage 抛错；trim 任何失败都只是回退原图，不致命。
 */
export async function preprocessForSauceNao(imagePath: string, mediaRoot: string, signal?: AbortSignal): Promise<Buffer> {
  throwIfAborted(signal);
  const root = resolve(mediaRoot);
  const { bytes } = readLookImage(root, join(root, imagePath), imagePath, SAUCENAO_INPUT_MAX_BYTES, LOOK_MESSAGES, false);
  throwIfAborted(signal);
  const source = await trimScreenshotBorders(bytes);
  throwIfAborted(signal);
  return sharp(source, { pages: 1 })
    .rotate()
    .resize({ width: SAUCENAO_MAX_SIDE, height: SAUCENAO_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/** 去手机截屏上下纯黑 / 纯白边：仅当 trim 后宽高都 ≥ 原图一半时采用，否则（纯色图、误裁、trim 抛错）回退原图。 */
async function trimScreenshotBorders(bytes: Buffer): Promise<Buffer> {
  try {
    const { width, height } = await sharp(bytes, { pages: 1 }).metadata();
    if (!width || !height) return bytes;
    const { data, info } = await sharp(bytes, { pages: 1 }).trim({ threshold: TRIM_THRESHOLD }).toBuffer({ resolveWithObject: true });
    if (info.width >= width * TRIM_MIN_RATIO && info.height >= height * TRIM_MIN_RATIO) return data;
  } catch {
    // trim 抛错（极小图 / 纯色图等）一律回退原图
  }
  return bytes;
}

/** 抹掉文本里的 api_key 字面量（原形与 URL 编码形），并顺手过一遍通用凭证脱敏。 */
function scrubApiKey(text: string, apiKey: string | undefined): string {
  if (typeof text !== "string" || text.length === 0) return "";
  let out = text;
  if (apiKey) {
    for (const form of [apiKey, encodeURIComponent(apiKey)]) out = out.split(form).join("***");
  }
  return redactSecrets(out, apiKey ? [apiKey] : []);
}

function errorDetail(error: unknown, apiKey: string | undefined): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return cleanSearchText(scrubApiKey(raw, apiKey), ERROR_DETAIL_MAX);
}

/** 建请求：URL 查询串带 api_key，multipart 只有一个 `file` 字段（image/jpeg，query.jpg）。 */
export function buildSauceNaoRequest(apiKey: string, image: Buffer, endpoint: string = SAUCENAO_ENDPOINT): { url: string; init: RequestInit } {
  const url = `${endpoint}?output_type=2&db=999&numres=${SAUCENAO_RESULTS_MAX}&api_key=${encodeURIComponent(apiKey)}`;
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(image)], { type: "image/jpeg" }), "query.jpg");
  return { url, init: { method: "POST", body: form } };
}

function resolveSauceNaoFetch(proxyUrl: string | undefined, timeoutMs: number): typeof fetch {
  const proxy = proxyUrl ?? resolveXSearchProxy();
  const viaProxy = validProxy(proxy);
  if (!viaProxy) throw new SauceNaoError("network", "SauceNAO 代理配置无效");
  const proxied = createProxyFetch(proxy, { idleTimeoutMs: timeoutMs, maxResponseBytes: SAUCENAO_RESPONSE_MAX_BYTES });
  if (!proxied) throw new SauceNaoError("network", "SauceNAO 代理配置无效");
  return proxied;
}

/** 把传输层异常归成 SauceNaoError：外部取消原样上抛（AbortError）、超时、封顶、其它网络错误（细节脱敏后拼入，绝不带 api_key）。 */
function toSauceNaoError(
  error: unknown,
  context: { external: AbortSignal | undefined; timeoutSignal: AbortSignal; timeoutMs: number; apiKey: string },
): Error {
  if (context.external?.aborted) return toAbortError(context.external.reason);
  if (context.timeoutSignal.aborted) {
    return new SauceNaoError("timeout", `SauceNAO 请求超时（${context.timeoutMs}ms 内未响应）`);
  }
  if (error instanceof SauceNaoError) return error;
  if (error instanceof ResponseTooLargeError) {
    return new SauceNaoError("response", `SauceNAO 响应超限（>${SAUCENAO_RESPONSE_MAX_BYTES}B）`, { cause: error });
  }
  const detail = errorDetail(error, context.apiKey);
  return new SauceNaoError("network", `SauceNAO 网络错误${detail ? `：${detail}` : ""}`, { cause: error });
}

/**
 * 以图反查：POST 图片到 SauceNAO（db=999 全库，最多 5 条），返回按相似度降序的候选。
 * HTTP 非 2xx（429 单列文案）、`header.status < 0`（额度用完 / key 无效）、非 JSON / 结构不对 / 超限一律 SauceNaoError；
 * 外部 AbortSignal 取消原样上抛（AbortError 不包装）。任何 Error.message 都不含 api_key。
 */
export async function searchSauceNao(options: SearchSauceNaoOptions): Promise<SauceNaoSearchResult> {
  if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
    throw new SauceNaoError("api", "SauceNAO 凭据缺失");
  }
  const external = options.signal;
  if (external?.aborted) throw toAbortError(external.reason);
  const timeoutMs = options.timeoutMs ?? SAUCENAO_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = external ? AbortSignal.any([external, timeoutSignal]) : timeoutSignal;
  const context = { external, timeoutSignal, timeoutMs, apiKey: options.apiKey };
  const doFetch = options.fetch ?? resolveSauceNaoFetch(options.proxyUrl, timeoutMs);
  const { url, init } = buildSauceNaoRequest(options.apiKey, options.image, options.endpoint);

  let res: Response;
  try {
    res = await doFetch(url, { ...init, signal });
  } catch (error) {
    throw toSauceNaoError(error, context);
  }
  if (!res.ok) {
    // 不 await cancel：tee 过的 body 单分支 cancel 要等另一分支；直接放任 GC 回收
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
    if (res.status === 429) throw new SauceNaoError("http", "SauceNAO 请求过于频繁（HTTP 429），稍后再试", { status: 429 });
    throw new SauceNaoError("http", `SauceNAO 返回 HTTP ${res.status}`, { status: res.status });
  }
  let body: string;
  try {
    body = await readBodyCapped(res, SAUCENAO_RESPONSE_MAX_BYTES, { signal, label: "SauceNAO" });
  } catch (error) {
    throw toSauceNaoError(error, context);
  }
  return parseSauceNaoResponse(body, options.apiKey);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(data: Record<string, unknown>, key: string, maxLen: number, scrub: (value: string) => string): string | undefined {
  const value = data[key];
  if (typeof value !== "string") return undefined;
  const cleaned = cleanSearchText(scrub(value), maxLen);
  return cleaned.length > 0 ? cleaned : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 解析 output_type=2 的 JSON：`header.status < 0` 视为 API 错误（额度用完 / key 无效，带上清洗后的 header.message）；
 * `results[]` 逐条提取 header（similarity / index_id / index_name）与 data（jp_name / eng_name / source / title / creator / part /
 * ext_urls），文本一律 cleanSearchText、URL 过 sanitizeUrl，按相似度降序最多 5 条。
 */
export function parseSauceNaoResponse(body: string, apiKey?: string): SauceNaoSearchResult {
  // 上游若把 api_key 回显进任何字段，也先抹掉再见模型
  const scrub = (value: string): string => scrubApiKey(value, apiKey);
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    throw new SauceNaoError("response", "SauceNAO 响应不是 JSON");
  }
  if (!isRecord(j)) throw new SauceNaoError("response", "SauceNAO 响应格式不对");
  const header = isRecord(j.header) ? j.header : undefined;
  const status = header ? finiteNumber(header.status) : undefined;
  if (status === undefined) throw new SauceNaoError("response", "SauceNAO 响应缺少 header.status");
  if (status < 0) {
    const detail = text(header, "message", 80, scrub);
    throw new SauceNaoError("api", `SauceNAO 拒绝了反查请求（status ${status}）：${detail ?? "额度用完或 api_key 无效"}`);
  }
  const candidates: SauceNaoCandidate[] = [];
  for (const raw of Array.isArray(j.results) ? j.results : []) {
    if (!isRecord(raw) || !isRecord(raw.header) || !isRecord(raw.data)) continue;
    const h = raw.header;
    const d = raw.data;
    const creatorRaw = d.creator;
    const creator = Array.isArray(creatorRaw)
      ? creatorRaw.filter((item): item is string => typeof item === "string").join("、")
      : typeof creatorRaw === "string"
        ? creatorRaw
        : typeof d.author_name === "string"
          ? d.author_name
          : undefined;
    const indexId = finiteNumber(h.index_id);
    const similarity = finiteNumber(h.similarity) ?? 0;
    const extUrls = Array.isArray(d.ext_urls)
      ? d.ext_urls.flatMap((u) => {
          const safe = sanitizeUrl(typeof u === "string" ? u : "");
          return safe === undefined ? [] : [safe];
        })
      : [];
    type Mutable = { -readonly [K in keyof SauceNaoCandidate]?: SauceNaoCandidate[K] };
    const candidate: Mutable = { similarity, extUrls };
    if (indexId !== undefined) candidate.indexId = indexId;
    const indexName = text(h, "index_name", 60, scrub);
    if (indexName !== undefined) candidate.indexName = indexName;
    const jpName = text(d, "jp_name", 200, scrub);
    if (jpName !== undefined) candidate.jpName = jpName;
    const engName = text(d, "eng_name", 200, scrub);
    if (engName !== undefined) candidate.engName = engName;
    const source = text(d, "source", 120, scrub);
    if (source !== undefined) candidate.source = source;
    const title = text(d, "title", 200, scrub);
    if (title !== undefined) candidate.title = title;
    const creatorText = creator !== undefined ? cleanSearchText(scrub(creator), 200) : "";
    if (creatorText.length > 0) candidate.creator = creatorText;
    const part = text(d, "part", 60, scrub);
    if (part !== undefined) candidate.part = part;
    candidates.push(candidate as SauceNaoCandidate);
  }
  candidates.sort((a, b) => b.similarity - a.similarity);
  const shortRemaining = header ? finiteNumber(header.short_remaining) : undefined;
  const longRemaining = header ? finiteNumber(header.long_remaining) : undefined;
  return {
    candidates: candidates.slice(0, SAUCENAO_RESULTS_MAX),
    ...(shortRemaining !== undefined ? { shortRemaining } : {}),
    ...(longRemaining !== undefined ? { longRemaining } : {}),
  };
}
