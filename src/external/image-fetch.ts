/**
 * 受 SSRF 守卫的公网单图下载器（供统一全能 Worker 的 fetch_image 工具使用）：
 * - 初始 URL 与每一跳 3xx 重定向（最多 5 跳，手动跟跳）均过 validateBrowserUrl + 禁 EH 域名；
 * - 直连路径（无代理或 http://）每次请求前执行 dns.lookup({ all: true })，任意解析 IP 命中 isBlockedIp 即拒（防 DNS 重绑定）；
 * - https:// 且配置了 HTTPS_PROXY / https_proxy / X_SEARCH_PROXY 时复用 createProxyFetch（httpsRequest 天然不自动跟跳）；
 * - 响应体经 readBytesCapped 封顶（默认 15 MiB），拒绝 SVG / HTML / 非法魔数，仅放行真实 png / jpg / gif / webp；
 * - 独占写（wx）落盘到当前会话沙盒 <chatDir>/gen/web-<ts>-<hex>[-<hint>].<ext>，不覆盖已有文件、不洗白外链。
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isBlockedIp, validateBrowserUrl } from "../browser/ssrf.ts";
import { readBytesCapped, ResponseTooLargeError } from "../lib/http.ts";
import { sniffImageMagic } from "../media/image-ops.ts";
import { createProxyFetch, validProxy } from "../media/proxy-fetch.ts";
import { isEhDomainUrl } from "../subagents/eh/dispatch-tool.ts";
import { renderPromptMessage } from "../prompt/index.ts";

export const PUBLIC_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const PUBLIC_IMAGE_TIMEOUT_MS = 20_000;
export const PUBLIC_IMAGE_MAX_REDIRECTS = 5;

const USER_AGENT = "yugang-fish/1.0 (fetch_image)";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_SNIFF_MIME: Readonly<Record<string, string>> = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
});

export type ImageFetchErrorCode =
  | "url_blocked"
  | "eh_blocked"
  | "ssrf_ip_blocked"
  | "too_many_redirects"
  | "http_error"
  | "not_image"
  | "too_large"
  | "invalid_image_bytes"
  | "dest_invalid";

export class ImageFetchError extends Error {
  readonly code: ImageFetchErrorCode;
  constructor(code: ImageFetchErrorCode, message: string) {
    super(message);
    this.name = "ImageFetchError";
    this.code = code;
  }
}

/** 模型可见的抓图失败原因：文案唯一来自 prompt/messages/subagents.jsonc（fetch_image_err_*）。 */
function fetchImageError(code: ImageFetchErrorCode, key: string, vars: Record<string, string> = {}): ImageFetchError {
  return new ImageFetchError(code, renderPromptMessage(undefined, key, vars));
}

export type DnsLookupAll = (hostname: string) => Promise<readonly { readonly address: string }[]>;

export interface FetchPublicImageOptions {
  readonly url: string;
  /** 目标目录的绝对路径（通常为 <chatSandboxRoot>/gen）。 */
  readonly destDir: string;
  /** 可选短文件名标签（仅保留 [a-zA-Z0-9_-]，≤32 字符；自动加时间戳与随机后缀）。 */
  readonly filenameHint?: string;
  /** 最大字节数（缺省 15 MiB）。 */
  readonly maxBytes?: number;
  /** 总超时毫秒数（缺省 20s）。 */
  readonly timeoutMs?: number;
  /** 显式代理 URL（可选；未传时从环境解析，传 null 强制直连）。 */
  readonly proxyUrl?: string | null;
  readonly signal?: AbortSignal;
  /** 测试注入点：替换底层 fetch（传入后跳过 proxyFetch 创建）。 */
  readonly fetch?: typeof fetch;
  /** 测试注入点：替换 DNS 解析。 */
  readonly dnsLookup?: DnsLookupAll;
}

export interface FetchPublicImageResult {
  readonly absPath: string;
  readonly relPath: string;
  readonly ext: "png" | "jpg" | "gif" | "webp";
  readonly mime: string;
  readonly bytes: number;
  readonly finalUrl: string;
}

/** 从环境变量解析图片抓取代理（未配置则返回 undefined，走直连 + DNS 校验）。 */
export function resolveImageFetchProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const candidate of [env.HTTPS_PROXY, env.https_proxy, env.X_SEARCH_PROXY]) {
    if (validProxy(candidate)) return candidate.trim();
  }
  return undefined;
}

function defaultDnsLookup(hostname: string): Promise<readonly { readonly address: string }[]> {
  return dnsLookupDefault(hostname, { all: true, verbatim: true });
}

function isAllowedContentType(rawHeader: string | null): boolean {
  if (!rawHeader) return true;
  const mediaType = rawHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mediaType) return true;
  if (mediaType === "image/svg+xml") return false;
  if (mediaType.startsWith("image/")) return true;
  if (mediaType === "application/octet-stream" || mediaType === "binary/octet-stream") return true;
  return false;
}

function sanitizeFilenameHint(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

async function assertSafeHopUrl(
  rawUrl: string,
  opts: { checkDns: boolean; dnsLookup: DnsLookupAll },
): Promise<{ url: string; hostname: string; protocol: "http:" | "https:" }> {
  const checked = validateBrowserUrl(rawUrl);
  if (!checked.ok) {
    throw fetchImageError("url_blocked", "fetch_image_err_url_blocked", { reason: checked.reason });
  }
  if (isEhDomainUrl(checked.url)) {
    throw fetchImageError("eh_blocked", "fetch_image_err_eh_blocked");
  }
  const parsed = new URL(checked.url);
  if (opts.checkDns) {
    let records: readonly { readonly address: string }[];
    try {
      records = await opts.dnsLookup(checked.hostname);
    } catch {
      throw fetchImageError("ssrf_ip_blocked", "fetch_image_err_dns_failed", { host: checked.hostname });
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw fetchImageError("ssrf_ip_blocked", "fetch_image_err_dns_empty", { host: checked.hostname });
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        throw fetchImageError("ssrf_ip_blocked", "fetch_image_err_dns_private");
      }
    }
  }
  return {
    url: checked.url,
    hostname: checked.hostname,
    protocol: parsed.protocol as "http:" | "https:",
  };
}

export async function fetchPublicImage(options: FetchPublicImageOptions): Promise<FetchPublicImageResult> {
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(options.maxBytes, PUBLIC_IMAGE_MAX_BYTES * 2)
      : PUBLIC_IMAGE_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? PUBLIC_IMAGE_TIMEOUT_MS;
  const external = options.signal;
  if (external?.aborted) throw external.reason;

  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const resolvedProxy =
    options.proxyUrl === null
      ? undefined
      : options.proxyUrl !== undefined
        ? (validProxy(options.proxyUrl) ? options.proxyUrl.trim() : undefined)
        : resolveImageFetchProxy();
  const proxyFetch =
    options.fetch === undefined && resolvedProxy
      ? createProxyFetch(resolvedProxy, { idleTimeoutMs: timeoutMs, maxResponseBytes: maxBytes })
      : undefined;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = (): void => ctrl.abort(external?.reason);
  external?.addEventListener("abort", onAbort, { once: true });

  try {
    let currentUrl = options.url.trim();
    let res: Response | undefined;
    for (let hop = 0; hop <= PUBLIC_IMAGE_MAX_REDIRECTS; hop += 1) {
      const willUseProxy = options.fetch === undefined && proxyFetch !== undefined && /^https:/i.test(currentUrl);
      const safe = await assertSafeHopUrl(currentUrl, {
        checkDns: !willUseProxy,
        dnsLookup,
      });
      currentUrl = safe.url;

      const doFetch = options.fetch ?? (safe.protocol === "https:" && proxyFetch ? proxyFetch : fetch);
      const nextRes = await doFetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "user-agent": USER_AGENT,
          accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        },
      });

      if (REDIRECT_STATUSES.has(nextRes.status)) {
        const location = nextRes.headers.get("location")?.trim();
        await Promise.resolve(nextRes.body?.cancel?.()).catch(() => undefined);
        if (!location) {
          throw fetchImageError("http_error", "fetch_image_err_redirect_no_location", { status: String(nextRes.status) });
        }
        if (hop === PUBLIC_IMAGE_MAX_REDIRECTS) {
          throw fetchImageError("too_many_redirects", "fetch_image_err_too_many_redirects", { max: String(PUBLIC_IMAGE_MAX_REDIRECTS) });
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          throw fetchImageError("url_blocked", "fetch_image_err_redirect_url_invalid");
        }
        continue;
      }

      res = nextRes;
      break;
    }

    if (!res) {
      throw fetchImageError("too_many_redirects", "fetch_image_err_redirect_not_converged");
    }
    if (!res.ok) {
      await Promise.resolve(res.body?.cancel?.()).catch(() => undefined);
      throw fetchImageError("http_error", "fetch_image_err_http_error", { status: String(res.status) });
    }
    const contentType = res.headers.get("content-type");
    if (!isAllowedContentType(contentType)) {
      await Promise.resolve(res.body?.cancel?.()).catch(() => undefined);
      throw fetchImageError("not_image", "fetch_image_err_not_image", { type: contentType?.split(";")[0]?.trim() ?? "unknown" });
    }

    let bytes: Buffer;
    try {
      bytes = await readBytesCapped(res, maxBytes, { signal: ctrl.signal, label: "fetch_image" });
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw fetchImageError("too_large", "fetch_image_err_too_large", { mib: (maxBytes / 1048576).toFixed(1) });
      }
      throw error;
    }

    const sniff = sniffImageMagic(bytes.subarray(0, 16));
    const mime = sniff && !sniff.convert ? ALLOWED_SNIFF_MIME[sniff.ext] : undefined;
    if (!sniff || !mime) {
      throw fetchImageError("invalid_image_bytes", "fetch_image_err_invalid_image_bytes");
    }

    const destRoot = resolve(options.destDir);
    mkdirSync(destRoot, { recursive: true });
    const hint = sanitizeFilenameHint(options.filenameHint);
    const suffix = randomBytes(4).toString("hex");
    const name = `web-${Date.now()}-${suffix}${hint ? `-${hint}` : ""}.${sniff.ext}`;
    const absPath = resolve(destRoot, name);
    if (!absPath.startsWith(destRoot + sep)) {
      throw fetchImageError("dest_invalid", "fetch_image_err_dest_invalid");
    }
    writeFileSync(absPath, bytes, { flag: "wx" });
    return {
      absPath,
      relPath: `gen/${name}`,
      ext: sniff.ext as FetchPublicImageResult["ext"],
      mime,
      bytes: bytes.byteLength,
      finalUrl: currentUrl,
    };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}
