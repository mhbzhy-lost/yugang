/**
 * eh_browse 的宿主直连受控 HTTPS 闭环（计划 B Task 2）：`/eh/fetch` 彻底脱离浏览器引擎与单飞锁。
 *
 * 为什么要在宿主进程里自己发请求：E-Hentai / ExHentai 的页面与图片都是确定性 URL，走 `browser`
 * 子代理逐页点 DOM 既慢又占侧车；而经 browser-server 转发又把它绑死在 Chromium 的单飞锁上
 * （eh_browse 一步就要和 browser 抢同一侧车）。这里用 Node 原生 fetch 直出，零浏览器依赖。
 *
 * 安全闭环（与 browser-server / guard-proxy 的双层守卫同源，绝不放松）：
 * - 只认 `https:`；主机走精确 + 子域白名单：HTML 仅 `e-hentai.org` / `exhentai.org`，
 *   图片另含 `ehgt.org`（封面 / 缩略图 CDN）与 `hath.network`（H@H 阅读页原图节点）；
 * - 每一跳请求前 `dns.lookup({ all: true })` 预检，任一结果命中 `isBlockedIp` 即拒（防 DNS rebinding）；
 *   仅上游代理模式豁免 Clash Fake-IP（198.18.0.0/15）与境内 DNS 污染的 Teredo（2001::/32）噪声，
 *   内网 / 回环 / 链路本地 / 元数据地址在任何模式下都不放行；
 * - 跳转手工跟随（最多 5 跳），每一跳都重新过白名单 + DNS 预检，并按**当前跳 URL** 重算 Cookie：
 *   `exhentai.org` 的凭据（igneous / ipb_member_id …）绝不会被带去 `hath.network`；
 * - Cookie 只在宿主内存里从浏览器 profile 的 `storage-state.json` 拼装，永不出境、永不进错误文案；
 * - 响应体封顶读取（HTML 2MB / 图片 12MB），超限立即取消流；图片模式非 2xx / 非 `image/*` / 空体一律拒绝。
 *
 * 代理按 `resolveXSearchProxy` 模式（`X_SEARCH_PROXY > HTTPS_PROXY > https_proxy > 环境默认`，容器内指向
 * `host.docker.internal:7897` 而不是容器自身 loopback），且只给本模块的 fetch 挂代理，不动进程级 fetch。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import net from "node:net";
import { isAbortError, toAbortError } from "../../lib/abort.ts";
import { readBytesCapped, ResponseTooLargeError } from "../../lib/http.ts";
import { resolveXSearchProxy } from "../../external/x-search.ts";
import { isBlockedIp, validateBrowserUrl } from "../../browser/ssrf.ts";
import { createProxyFetch, validProxy } from "../../media/proxy-fetch.ts";

export type EhFetchMode = "html" | "image";

/** HTML 页面允许的主机规则（精确或子域）。 */
export const EH_HOST_RULES_HTML: readonly string[] = ["e-hentai.org", "exhentai.org"];
/** 图片允许的主机规则（精确或子域）；`ehgt.org` 为封面 / 缩略图 CDN，`hath.network` 为阅读页原图节点。 */
export const EH_HOST_RULES_IMAGE: readonly string[] = [...EH_HOST_RULES_HTML, "ehgt.org", "hath.network"];

export const EH_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const EH_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
export const EH_DEFAULT_TIMEOUT_MS = 25_000;
export const EH_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** 浏览器化 UA：E-Hentai 对非浏览器 UA 不友好；不含任何本机信息。 */
const EH_FETCH_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type EhHttpFetchErrorCode =
  | "invalid_url"
  | "blocked_scheme"
  | "blocked_credentials"
  | "blocked_port"
  | "blocked_host"
  | "host_not_allowed"
  | "dns_blocked"
  | "dns_lookup_failed"
  | "redirect_blocked"
  | "too_many_redirects"
  | "response_too_large"
  | "non_image_response"
  | "empty_image_response"
  | "upstream_http_error"
  | "timeout"
  | "aborted"
  | "network";

/** 本层只抛机器码 + 英文诊断（进日志）；给模型看的文案一律由 tool.ts `mapFetchError` 按 code 从 messages 渲染。 */
export class EhHttpFetchError extends Error {
  readonly code: EhHttpFetchErrorCode;
  /** 上游 HTTP 状态（仅 `upstream_http_error`）。 */
  readonly status: number | undefined;

  constructor(code: EhHttpFetchErrorCode, message: string, details: { status?: number; cause?: unknown } = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "EhHttpFetchError";
    this.code = code;
    this.status = details.status;
  }
}

/** `dns.lookup(hostname, { all: true })` 的窄签名；测试可注入桩。 */
export type EhDnsLookup = (hostname: string, options: { all: true }) => Promise<readonly { address: string; family: number }[]>;

export interface EhHttpFetchOptions {
  readonly url: string;
  readonly mode: EhFetchMode;
  /** 浏览器 profile 的 `storage-state.json`（Playwright storageState 格式）；缺省不带任何 Cookie。 */
  readonly stateFilePath?: string;
  /**
   * 上游代理（http / https CONNECT 隧道）。缺省 `resolveXSearchProxy()`；传空串或非法值 = 直连。
   * 走代理时本机 DNS 只做预检，并豁免 Fake-IP / Teredo 噪声（实际解析发生在代理侧）。
   */
  readonly proxyUrl?: string;
  /** 建连 + 响应体整体硬超时（毫秒），缺省 25s。 */
  readonly timeoutMs?: number;
  /** 宿主 / 工具取消信号；中止报 `aborted`。 */
  readonly signal?: AbortSignal;
  /** 测试注入的 fetch 桩；缺省按 proxyUrl 选代理 fetch 或全局 fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 测试注入的 DNS 桩；缺省 `dns.lookup`。 */
  readonly lookupImpl?: EhDnsLookup;
}

export interface EhHttpFetchResult {
  /** 最后一跳的最终 URL（已过白名单与 DNS 预检）。 */
  readonly finalUrl: string;
  readonly status: number;
  /** 已去参数、转小写的 content-type（如 `text/html` / `image/jpeg`）。 */
  readonly contentType: string;
  /** HTML 模式：正文（4xx / 5xx 也原样返回，交上层判定风控 / 限流）。 */
  readonly html?: string;
  /** 图片模式：已过 2xx + `image/*` + 非空校验的字节。 */
  readonly bytes?: Buffer;
}

export type EhHttpFetch = (options: EhHttpFetchOptions) => Promise<EhHttpFetchResult>;

/** 候选域名是否精确匹配或为白名单规则的子域（大小写不敏感；空串与后缀伪造都拒绝）。 */
export function isAllowedEhHost(hostname: string, mode: EhFetchMode): boolean {
  const host = (typeof hostname === "string" ? hostname : "").trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  const rules = mode === "image" ? EH_HOST_RULES_IMAGE : EH_HOST_RULES_HTML;
  return rules.some((rule) => host === rule || host.endsWith(`.${rule}`));
}

interface StoredCookie {
  readonly name?: unknown;
  readonly value?: unknown;
  readonly domain?: unknown;
  readonly path?: unknown;
  readonly expires?: unknown;
  readonly secure?: unknown;
}

function cookieDomainMatches(rawDomain: string, hostname: string): boolean {
  const hostOnly = !rawDomain.startsWith(".");
  const domain = rawDomain.replace(/^\./, "").toLowerCase();
  if (!domain) return false;
  return hostOnly ? hostname === domain : hostname === domain || hostname.endsWith(`.${domain}`);
}

function cookiePathMatches(cookiePath: string, pathname: string): boolean {
  const p = cookiePath || "/";
  const path = pathname || "/";
  if (path === p) return true;
  return path.startsWith(p) && (p.endsWith("/") || path[p.length] === "/");
}

/**
 * 从浏览器 profile 的 `storage-state.json` 读出应当随 `target` 发送的 Cookie 头（RFC 6265 域 / 路径 / 过期匹配）。
 *
 * - `expires` 缺省或 `<= 0` 视为会话 Cookie（Playwright 约定 `-1`），保留；
 * - 已过期的丢弃；域按「有前导点 = 含子域，无前导点 = 仅主机」匹配；路径更长的排前（同长按文件顺序）；
 * - `target` 非 `https:` 或不在 E-Hentai 白名单内直接返回空串（防御性：凭据只往 E-Hentai 域发）；
 * - 文件不存在 / 不是合法 JSON / 结构不对一律返回空串（无登录态 → 上游会给未登录页，由解析器判定受阻）。
 */
export function readEhCookiesFromState(stateFilePath: string, target: URL): string {
  if (target.protocol !== "https:" || !isAllowedEhHost(target.hostname, "image")) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(stateFilePath, "utf8"));
  } catch {
    return "";
  }
  const cookies = (parsed as { cookies?: unknown } | null)?.cookies;
  if (!Array.isArray(cookies)) return "";
  const hostname = target.hostname.toLowerCase();
  const pathname = target.pathname;
  const nowSeconds = Date.now() / 1000;
  const matched: Array<{ name: string; value: string; pathLength: number }> = [];
  for (const entry of cookies as StoredCookie[]) {
    if (!entry || typeof entry !== "object") continue;
    const { name, value, domain, path, expires, secure } = entry;
    if (typeof name !== "string" || !name || typeof value !== "string" || typeof domain !== "string") continue;
    if (secure === true && target.protocol !== "https:") continue;
    if (typeof expires === "number" && expires > 0 && expires <= nowSeconds) continue;
    if (!cookieDomainMatches(domain, hostname)) continue;
    const cookiePath = typeof path === "string" ? path : "/";
    if (!cookiePathMatches(cookiePath, pathname)) continue;
    matched.push({ name, value, pathLength: cookiePath.length });
  }
  // Array.prototype.sort 稳定：同路径长度保持 storageState 文件顺序
  matched.sort((a, b) => b.pathLength - a.pathLength);
  return matched.map((c) => `${c.name}=${c.value}`).join("; ");
}

function normalizeIpv6ForTeredoCheck(ip: string): string {
  try {
    // WHATWG URL 会把 IPv6 规范化（压缩零段 + 小写），便于按前缀匹配
    return new URL(`http://[${ip}]/`).hostname;
  } catch {
    return "";
  }
}

/**
 * 代理模式下的 DNS 噪声豁免：仅 Clash Fake-IP（198.18.0.0/15）与 Teredo（2001::/32）。
 * 其余任何 `isBlockedIp` 命中（内网 / 回环 / 链路本地 / 元数据 / ULA / 组播 …）在所有模式下都拒绝。
 */
function isBlockedAfterProxyExemption(ip: string, exemptProxyNoise: boolean): boolean {
  if (!isBlockedIp(ip)) return false;
  if (!exemptProxyNoise) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    const normalized = normalizeIpv6ForTeredoCheck(ip);
    return !/^\[2001:(?::|0:)/.test(normalized);
  }
  return true;
}

function isUrlVerdictCode(reason: string): reason is EhHttpFetchErrorCode {
  return reason === "invalid_url" || reason === "blocked_scheme" || reason === "blocked_credentials" || reason === "blocked_port" || reason === "blocked_host";
}

interface GuardedUrl {
  readonly url: URL;
  readonly hostname: string;
}

/** 单跳 URL 守卫：https + 白名单主机 + DNS 预检（任一地址命中内网即拒）。 */
async function guardUrl(
  rawUrl: string,
  mode: EhFetchMode,
  lookup: EhDnsLookup,
  viaProxy: boolean,
): Promise<GuardedUrl> {
  const verdict = validateBrowserUrl(rawUrl);
  if (!verdict.ok) {
    const code: EhHttpFetchErrorCode = isUrlVerdictCode(verdict.reason) ? verdict.reason : "invalid_url";
    throw new EhHttpFetchError(code, `eh_browse url rejected (${code})`);
  }
  const url = new URL(verdict.url);
  if (url.protocol !== "https:") {
    throw new EhHttpFetchError("blocked_scheme", "eh_browse requires https");
  }
  if (!isAllowedEhHost(url.hostname, mode)) {
    throw new EhHttpFetchError("host_not_allowed", `eh_browse host not allowed: ${verdict.hostname}`);
  }

  let addresses: readonly { address: string; family: number }[];
  try {
    addresses = await lookup(url.hostname, { all: true });
  } catch (err) {
    throw new EhHttpFetchError("dns_lookup_failed", `dns lookup failed: ${verdict.hostname}`, { cause: err });
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new EhHttpFetchError("dns_lookup_failed", `dns lookup empty: ${verdict.hostname}`);
  }
  for (const entry of addresses) {
    if (!entry || typeof entry.address !== "string" || isBlockedAfterProxyExemption(entry.address, viaProxy)) {
      throw new EhHttpFetchError("dns_blocked", `${verdict.hostname} resolves to blocked address`);
    }
  }
  return { url, hostname: verdict.hostname };
}

function normalizeContentType(raw: string | null): string {
  return (raw ?? "").split(";")[0]!.trim().toLowerCase();
}

async function cancelBody(response: Response): Promise<void> {
  await Promise.resolve(response.body?.cancel?.()).catch(() => undefined);
}

function buildHeaders(url: URL, mode: EhFetchMode, stateFilePath: string | undefined): Headers {
  const headers = new Headers({
    "user-agent": EH_FETCH_USER_AGENT,
    accept:
      mode === "image"
        ? "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
        : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
  });
  if (stateFilePath) {
    const cookie = readEhCookiesFromState(stateFilePath, url);
    if (cookie) headers.set("cookie", cookie);
  }
  return headers;
}

function abortCodeFor(signal: AbortSignal, timeoutSignal: AbortSignal, outer: AbortSignal | undefined): EhHttpFetchErrorCode {
  if (outer?.aborted) return "aborted";
  if (timeoutSignal.aborted) return "timeout";
  return signal.aborted ? "aborted" : "timeout";
}

/** 把传输层异常归类为 timeout / aborted / network；AbortSignal 竞态优先于原始异常。 */
function wrapTransportError(err: unknown, signal: AbortSignal, timeoutSignal: AbortSignal, outer: AbortSignal | undefined): EhHttpFetchError {
  if (signal.aborted) {
    const code = abortCodeFor(signal, timeoutSignal, outer);
    return new EhHttpFetchError(code, code === "timeout" ? "upstream timeout" : "upstream fetch aborted", { cause: err });
  }
  if (isAbortError(err, signal)) {
    return new EhHttpFetchError("timeout", "upstream timeout", { cause: err });
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new EhHttpFetchError("network", `upstream fetch failed: ${detail.slice(0, 160)}`, { cause: err });
}

async function readCapped(response: Response, maxBytes: number, signal: AbortSignal, timeoutSignal: AbortSignal, outer: AbortSignal | undefined): Promise<Buffer> {
  try {
    return await readBytesCapped(response, maxBytes, { signal, label: "eh_browse" });
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new EhHttpFetchError("response_too_large", `eh_browse response over ${maxBytes} bytes`, {
        cause: err,
      });
    }
    throw wrapTransportError(err, signal, timeoutSignal, outer);
  }
}

/**
 * 受控抓取一跳 E-Hentai 资源：守卫 → 组头（逐跳 Cookie）→ fetch（manual 跳转）→ 封顶读取 → 按模式校验。
 */
export async function ehHttpFetch(options: EhHttpFetchOptions): Promise<EhHttpFetchResult> {
  if (options.signal?.aborted) {
    throw new EhHttpFetchError("aborted", "upstream fetch aborted");
  }
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : EH_DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const proxyUrl = options.proxyUrl === undefined ? resolveXSearchProxy() : options.proxyUrl;
  const viaProxy = validProxy(proxyUrl);
  const lookup = options.lookupImpl ?? dnsLookup;
  let doFetch: typeof fetch;
  if (options.fetchImpl) {
    doFetch = options.fetchImpl;
  } else if (viaProxy) {
    const proxied = createProxyFetch(proxyUrl, { idleTimeoutMs: timeoutMs });
    if (!proxied) throw new EhHttpFetchError("network", "eh_browse proxy config invalid");
    doFetch = proxied;
  } else {
    doFetch = globalThis.fetch;
  }

  const maxBytes = options.mode === "image" ? EH_IMAGE_MAX_BYTES : EH_HTML_MAX_BYTES;
  let current: GuardedUrl = await guardUrl(options.url, options.mode, lookup, viaProxy);

  for (let hop = 0; ; hop += 1) {
    if (signal.aborted) {
      throw wrapTransportError(toAbortError(signal.reason), signal, timeoutSignal, options.signal);
    }
    const headers = buildHeaders(current.url, options.mode, options.stateFilePath);
    let response: Response;
    try {
      response = await doFetch(current.url, { method: "GET", headers, redirect: "manual", signal });
    } catch (err) {
      throw wrapTransportError(err, signal, timeoutSignal, options.signal);
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (location) {
        await cancelBody(response);
        if (hop >= EH_MAX_REDIRECTS) {
          throw new EhHttpFetchError("too_many_redirects", `eh_browse redirects over ${EH_MAX_REDIRECTS}`);
        }
        let next: GuardedUrl;
        try {
          const nextUrl = new URL(location, current.url);
          next = await guardUrl(nextUrl.href, options.mode, lookup, viaProxy);
        } catch (err) {
          if (err instanceof EhHttpFetchError && err.code !== "dns_lookup_failed") {
            throw new EhHttpFetchError("redirect_blocked", `eh_browse redirect blocked (${err.code})`, { cause: err });
          }
          throw err;
        }
        current = next;
        continue;
      }
    }

    const finalUrl = current.url.href;
    const contentType = normalizeContentType(response.headers.get("content-type"));
    if (options.mode === "image") {
      if (response.status < 200 || response.status >= 300) {
        await cancelBody(response);
        throw new EhHttpFetchError("upstream_http_error", `eh_browse image HTTP ${response.status}`, {
          status: response.status,
        });
      }
      if (!contentType.startsWith("image/")) {
        await cancelBody(response);
        throw new EhHttpFetchError("non_image_response", `eh_browse non-image response (${contentType || "unknown"})`);
      }
      const bytes = await readCapped(response, maxBytes, signal, timeoutSignal, options.signal);
      if (bytes.byteLength === 0) {
        throw new EhHttpFetchError("empty_image_response", "eh_browse empty image response");
      }
      return { finalUrl, status: response.status, contentType, bytes };
    }

    const bytes = await readCapped(response, maxBytes, signal, timeoutSignal, options.signal);
    return { finalUrl, status: response.status, contentType, html: bytes.toString("utf8") };
  }
}
