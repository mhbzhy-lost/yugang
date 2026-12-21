/**
 * avscan.cc 截图搜番 HTTP 客户端（机械 `/avscan` 命令的唯一下游，`src/commands/avscan.ts` 消费）。
 *
 * 请求：`POST <baseUrl>/search`，`multipart/form-data`，字段名 `file`（image/jpeg，文件名 image.jpg）；
 * 浏览器 UA 不含本机信息，`Origin` / `Referer` 为 `<baseUrl>`；默认超时 20s，与外部 signal 联动取消；
 * 响应体经 `readBytesCapped` 封顶 2MiB。
 *
 * 代理（与 x-search / eh_browse 同一套策略）：`AVSCAN_PROXY` 显式 `direct` / `none` 直连；否则按
 * `AVSCAN_PROXY > X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认` 解析，每一层非法自动跳过；
 * 仅目标为 `https:` 且主机非 loopback 时走 `createProxyFetch`（单测的 `http://127.0.0.1` 桩直接走 fetch）。
 *
 * 响应清洗：`video_code` 经 sanitizeExternalText(≤40)、`best_similarity` 夹紧 0..100、时间戳只保留安全时间字符、
 * 观看链接只按严格形状的 videoCode 构造规范的 `https://avscan.cc/go/m/zh/<code>`，绝不盲信或拼接上游任意 URL。
 * 上游一切字段都是不可信数据，本模块只输出结构化 `AvscanResult`，回执文案由命令层渲染。
 */
import { isAbortError } from "../lib/abort.ts";
import { readBytesCapped, ResponseTooLargeError } from "../lib/http.ts";
import { createProxyFetch, validProxy } from "../media/proxy-fetch.ts";
import { sanitizeExternalText } from "./sanitize.ts";

/** 裸域，不带 `www.`；测试 / 联调可经选项 `baseUrl` 或环境变量 `AVSCAN_BASE_URL` 覆盖。 */
export const DEFAULT_AVSCAN_BASE_URL = "https://avscan.cc";
export const AVSCAN_DEFAULT_TIMEOUT_MS = 20_000;
export const AVSCAN_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
export const AVSCAN_DEFAULT_MAX_RESULTS = 5;
/** `video_code` 清洗后的长度上限。 */
export const AVSCAN_CODE_MAX = 40;
/** 构造观看链接的 videoCode 唯一允许形状（防路径注入 / 任意拼接）。 */
const SAFE_VIDEO_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const SAFE_TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const COVER_RE = /^(.+)_cover_(?:full|left|right)$/i;
const DIRECT_WORDS = new Set(["direct", "none"]);
const CONTAINER_DEFAULT_PROXY = "http://host.docker.internal:7897";
const HOST_DEFAULT_PROXY = "http://127.0.0.1:7897";
/** 与 eh_browse 同款的桌面浏览器 UA（Linux x86_64，不带任何本机 / 容器信息）。 */
const AVSCAN_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type AvscanErrorCode =
  | "rate_limited"
  | "blocked"
  | "timeout"
  | "aborted"
  | "upstream_error"
  | "invalid_response"
  | "network";

export class AvscanError extends Error {
  readonly code: AvscanErrorCode;
  readonly status: number | undefined;

  constructor(code: AvscanErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : {});
    this.name = "AvscanError";
    this.code = code;
    this.status = options.status;
  }
}

/** 单条清洗后的识别结果（全部为安全形状，可直接进回执文案）。 */
export interface AvscanResult {
  /** 清洗后的番号（≤40 字，非空）。 */
  readonly videoCode: string;
  /** 相似度（0..100 的有限数值）；上游缺省 / 非数值时为 undefined。 */
  readonly similarity: number | undefined;
  /** 命中时间 `hh:mm(:ss)`、`封面`，或空串（无法解析）。 */
  readonly time: string;
  /** 规范观看链接；仅当 videoCode 严格匹配安全形状时存在。 */
  readonly url: string | undefined;
}

export interface AvscanSearchOptions {
  /** 覆盖基地址（缺省 `AVSCAN_BASE_URL` 环境变量，再缺省 https://avscan.cc）。 */
  readonly baseUrl?: string;
  /** 单次请求超时（缺省 20s）。 */
  readonly timeoutMs?: number;
  /** 外部取消信号（停机等）。 */
  readonly signal?: AbortSignal;
  /** 测试注入的 fetch（给了就不再建代理）。 */
  readonly fetchImpl?: typeof fetch;
  /** 代理地址；`direct` / `none` 直连；缺省按 resolveAvscanProxy 解析。 */
  readonly proxy?: string;
  /** 代理解析用的环境（缺省 process.env；单测注入）。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 最多取几条（缺省 5）。 */
  readonly maxResults?: number;
}

/**
 * 代理解析：`AVSCAN_PROXY` 显式 `direct` / `none`（大小写不敏感）→ 直连（undefined）；
 * 否则 `AVSCAN_PROXY > X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认`，每一层非法自动跳过。
 */
export function resolveAvscanProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const own = env.AVSCAN_PROXY;
  if (typeof own === "string" && DIRECT_WORDS.has(own.trim().toLowerCase())) return undefined;
  for (const candidate of [env.AVSCAN_PROXY, env.X_SEARCH_PROXY, env.HTTPS_PROXY, env.https_proxy]) {
    if (validProxy(candidate)) return candidate.trim();
  }
  return env.YUGANG_CONTAINER === "1" ? CONTAINER_DEFAULT_PROXY : HOST_DEFAULT_PROXY;
}

/** 当前生效基地址（选项 > 环境变量 > 缺省），剥掉末尾斜杠。 */
export function resolveAvscanBaseUrl(options: Pick<AvscanSearchOptions, "baseUrl" | "env"> = {}): string {
  const raw = options.baseUrl ?? (options.env ?? process.env).AVSCAN_BASE_URL ?? DEFAULT_AVSCAN_BASE_URL;
  const trimmed = raw.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new AvscanError("network", "AVScan 基地址协议非法");
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

/** 时间戳解析（与 avscan.cc 前端一致）：封面帧返回「封面」，否则取最后一个 `_` 后的段把 `-` 换成 `:`，仅保留安全时间字符。 */
export function parseAvscanTime(imageName: unknown): string {
  if (typeof imageName !== "string" || imageName.length === 0) return "";
  const base = imageName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
  if (COVER_RE.test(base)) return "封面";
  const candidate = base.slice(base.lastIndexOf("_") + 1).replace(/-/g, ":");
  return SAFE_TIME_RE.test(candidate) ? candidate : "";
}

/** 相似度清洗：有限数值夹紧到 0..100，否则 undefined。 */
export function parseAvscanSimilarity(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, n));
}

/** 单条结果清洗；没有安全 video_code 的条目整条丢弃。 */
export function parseAvscanItem(raw: unknown): AvscanResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const videoCode = sanitizeExternalText(typeof rec.video_code === "string" ? rec.video_code : "", { maxLen: AVSCAN_CODE_MAX }).trim();
  if (!videoCode) return null;
  const frames = Array.isArray(rec.frames) ? rec.frames : [];
  const firstFrame = frames[0];
  const imageName = typeof firstFrame === "object" && firstFrame !== null ? (firstFrame as Record<string, unknown>).image_name : undefined;
  return {
    videoCode,
    similarity: parseAvscanSimilarity(rec.best_similarity),
    time: parseAvscanTime(imageName),
    ...(SAFE_VIDEO_CODE_RE.test(videoCode) ? { url: `${DEFAULT_AVSCAN_BASE_URL}/go/m/zh/${videoCode.toLowerCase()}` } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* 上游 body 取消失败不影响错误分类 */
  }
}

function wrapTransportError(
  err: unknown,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  external: AbortSignal | undefined,
): AvscanError {
  if (external?.aborted) return new AvscanError("aborted", "AVScan 请求已取消", { cause: err });
  if (timeoutSignal.aborted) return new AvscanError("timeout", "AVScan 请求超时", { cause: err });
  if (isAbortError(err, signal)) return new AvscanError("aborted", "AVScan 请求已取消", { cause: err });
  return new AvscanError("network", "AVScan 网络错误", { cause: err });
}

/**
 * 上传一张 JPEG 截图到 avscan.cc 搜番，返回清洗后的前 `maxResults` 条结果。
 * 失败一律抛 `AvscanError`（code 为稳定机器码：rate_limited / blocked / timeout / aborted / upstream_error /
 * invalid_response / network），message 不含代理地址、凭据或上游原文。
 */
export async function searchAvscan(image: Buffer | Uint8Array, options: AvscanSearchOptions = {}): Promise<AvscanResult[]> {
  if (options.signal?.aborted) throw new AvscanError("aborted", "AVScan 请求已取消");
  const baseUrl = resolveAvscanBaseUrl(options);
  const target = new URL("/search", baseUrl);
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : AVSCAN_DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const maxResults =
    typeof options.maxResults === "number" && Number.isFinite(options.maxResults) && options.maxResults > 0
      ? Math.floor(options.maxResults)
      : AVSCAN_DEFAULT_MAX_RESULTS;

  // 代理策略：显式 direct / none 直连；非法值按直连；仅 https 且非 loopback 目标才走 createProxyFetch
  const env = options.env ?? process.env;
  let proxyUrl: string | undefined;
  if (options.proxy !== undefined) {
    const own = options.proxy.trim();
    proxyUrl = DIRECT_WORDS.has(own.toLowerCase()) ? undefined : validProxy(own) ? own : undefined;
  } else {
    proxyUrl = resolveAvscanProxy(env);
  }
  const viaProxy = proxyUrl !== undefined && target.protocol === "https:" && !isLoopbackHost(target.hostname);
  let doFetch: typeof fetch;
  if (options.fetchImpl) {
    doFetch = options.fetchImpl;
  } else if (viaProxy && proxyUrl !== undefined) {
    const proxied = createProxyFetch(proxyUrl, { idleTimeoutMs: timeoutMs, maxResponseBytes: AVSCAN_RESPONSE_MAX_BYTES });
    if (!proxied) throw new AvscanError("network", "AVScan 代理配置无效");
    doFetch = proxied;
  } else {
    doFetch = globalThis.fetch;
  }

  const bytes = Buffer.isBuffer(image) ? image : Buffer.from(image);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "image/jpeg" }), "image.jpg");

  let response: Response;
  try {
    response = await doFetch(target, {
      method: "POST",
      headers: {
        "user-agent": AVSCAN_USER_AGENT,
        accept: "application/json, text/plain, */*",
        origin: baseUrl,
        referer: `${baseUrl}/`,
      },
      body: form,
      signal,
    });
  } catch (err) {
    throw wrapTransportError(err, signal, timeoutSignal, options.signal);
  }

  if (response.status === 429) {
    await discardBody(response);
    throw new AvscanError("rate_limited", "AVScan 请求过于频繁", { status: 429 });
  }
  if (response.status === 403 || response.status === 503) {
    await discardBody(response);
    throw new AvscanError("blocked", "AVScan 拒绝访问", { status: response.status });
  }
  if (response.status < 200 || response.status >= 300) {
    await discardBody(response);
    throw new AvscanError("upstream_error", "AVScan 上游错误", { status: response.status });
  }

  let body: Buffer;
  try {
    body = await readBytesCapped(response, AVSCAN_RESPONSE_MAX_BYTES, { signal, label: "AVScan" });
  } catch (err) {
    if (err instanceof ResponseTooLargeError) throw new AvscanError("invalid_response", "AVScan 响应体超限", { cause: err });
    throw wrapTransportError(err, signal, timeoutSignal, options.signal);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    // 非 JSON（HTML 挑战页 / 网关拦截页）按 blocked 处理，不泄露上游原文
    throw new AvscanError("blocked", "AVScan 返回非 JSON 内容", { status: response.status });
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    throw new AvscanError("invalid_response", "AVScan 响应结构异常", { status: response.status });
  }
  const out: AvscanResult[] = [];
  for (const raw of parsed.results) {
    if (out.length >= maxResults) break;
    const item = parseAvscanItem(raw);
    if (item) out.push(item);
  }
  return out;
}
