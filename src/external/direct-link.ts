/**
 * HTTP/HTTPS 直链下载的 SSRF 守卫与探针校验（供 /download 子代理 `http_download` 与 aria2 纵深防御共用）。
 *
 * - `isBlockedHostOrIp`：纯函数，拦截环回/私网/链路本地/CGNAT/保留/组播/IPv4-mapped、单标签与内部后缀主机名、
 *   十进制/八进制/十六进制 IP 字面量；
 * - `normalizeDirectDownloadUrl`：仅放行无凭据、无内网主机的 http(s) URL，去 fragment 并给出安全建议文件名；
 * - `verifyDirectDownloadUrl`：来源校验先于 DNS，非 IP 字面量须全量解析为公网 IP；随后 HEAD 探针，
 *   逐跳重定向重新校验来源 + DNS。SSRF/DNS 失败绝不放行；仅 HEAD 被拒或网络不通时保留已校验的 finalUrl。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { posix } from "node:path";
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

const MAX_URL_LENGTH = 2048;
const MAX_FILENAME_LENGTH = 120;
const DEFAULT_MAX_REDIRECTS = 3;
const HOST_BRACKET_RE = /^\[|\]$/g;

const BLOCKED_IPS = (() => {
  // Node BlockList 混装 v4/v6 时会把 IPv4 映射为 ::ffff:a.b.c.d，故 v4 与 v6 必须分表
  const fill = (type: "ipv4" | "ipv6", cidrs: string): BlockList => {
    const list = new BlockList();
    for (const cidr of cidrs.split(" ")) {
      const [net, bits] = cidr.split("/") as [string, string];
      if (bits === "128") list.addAddress(net, type);
      else list.addSubnet(net, Number(bits), type);
    }
    return list;
  };
  // IPv4：unspecified / 私网 / CGNAT / 环回 / 链路本地 / 文档与基准 / 组播 / 保留（含广播）
  const v4 = fill("ipv4", "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4");
  // IPv6：unspecified / 环回 / ULA / 链路本地 / 组播 / IPv4-mapped / NAT64 / 6to4 / discard / 文档
  const v6 = fill("ipv6", "::/128 ::1/128 fc00::/7 fe80::/10 ff00::/8 ::ffff:0:0/96 64:ff9b::/96 2002::/16 100::/64 2001:db8::/32");
  return { v4, v6 };
})();

const BLOCKED_HOST_SUFFIXES = [".local", ".localhost", ".internal"] as const;
const NUMERIC_LITERAL_HOST_RE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i;
const IPV4_MAPPED_RE = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;
const HTTP_SCHEMES = new Set(["http:", "https:"]);

/** 判断主机名或 IP 字面量是否属于禁止直连的内网/保留/混淆地址。 */
export function isBlockedHostOrIp(hostname: string): boolean {
  const host = String(hostname).trim().toLowerCase().replace(HOST_BRACKET_RE, "").replace(/\.+$/, "");
  if (!host || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  const ipVer = isIP(host);
  if (ipVer === 4) return BLOCKED_IPS.v4.check(host, "ipv4");
  if (ipVer === 6) {
    const mapped = IPV4_MAPPED_RE.exec(host);
    if (mapped) return BLOCKED_IPS.v4.check(mapped[1], "ipv4");
    return BLOCKED_IPS.v6.check(host, "ipv6");
  }
  // 单标签主机名（localhost / aria2 / fish / cliproxyapi 等）与十进制/八进制/十六进制 IP 字面量
  return !host.includes(".") || NUMERIC_LITERAL_HOST_RE.test(host);
}

/** 清洗单段文件名：缺失返回 undefined，非法返回 null，其余返回 trim 后的文件名。 */
export function sanitizeDownloadFilename(raw: unknown): string | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw === "") return typeof raw === "string" ? undefined : null;
  if (raw.includes("/") || raw.includes("\\") || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === "." || trimmed === ".." || trimmed.startsWith(".") || trimmed.length > MAX_FILENAME_LENGTH) return null;
  return trimmed;
}

export interface NormalizedDirectUrl {
  readonly url: string;
  readonly hostname: string;
  readonly suggestedFilename?: string;
}

/** 校验并规范化直链 URL；非法（非 http(s)、过长、含空白/控制符/凭据、内网主机）返回 null。 */
export function normalizeDirectDownloadUrl(raw: string): NormalizedDirectUrl | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!HTTP_SCHEMES.has(parsed.protocol) || parsed.username || parsed.password || isBlockedHostOrIp(parsed.hostname)) return null;

  parsed.hash = "";
  let suggestedFilename: string | undefined;
  try {
    suggestedFilename = sanitizeDownloadFilename(decodeURIComponent(posix.basename(parsed.pathname))) ?? undefined;
  } catch {
    suggestedFilename = undefined;
  }
  const hostname = parsed.hostname.replace(HOST_BRACKET_RE, "");
  return { url: parsed.href, hostname, ...(suggestedFilename ? { suggestedFilename } : {}) };
}

export type DirectLinkErrorCode = "invalid_url" | "ssrf_blocked" | "dns_failed" | "probe_failed" | "aborted";

export class DirectLinkError extends Error {
  readonly code: DirectLinkErrorCode;

  constructor(code: DirectLinkErrorCode, message: string) {
    super(message);
    this.name = "DirectLinkError";
    this.code = code;
  }
}

export interface DirectLinkLookup {
  (hostname: string): Promise<readonly string[] | readonly { address: string; family?: number }[]>;
}

export interface DirectLinkVerification {
  readonly url: string;
  readonly hostname: string;
  readonly filename?: string;
  readonly contentLength?: number;
  readonly contentType?: string;
  /** true 表示 HEAD/探针被服务器拒绝或网络不通，但来源与 DNS 已通过公网校验。 */
  readonly headRejected: boolean;
  readonly httpStatus?: number;
}

export interface VerifyDirectDownloadUrlOptions {
  readonly lookup?: DirectLinkLookup;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
}

const defaultLookup: DirectLinkLookup = (hostname) => dnsLookup(hostname, { all: true });
const isOk = (status: number): boolean => status >= 200 && status < 300;
const HEAD_REJECTED_STATUSES = new Set([403, 405, 501]);

async function assertPublicHost(hostname: string, lookup: DirectLinkLookup): Promise<void> {
  if (isBlockedHostOrIp(hostname)) throw new DirectLinkError("ssrf_blocked", `目标主机 ${hostname} 属于内网或保留地址，禁止下载`);
  let entries: Awaited<ReturnType<DirectLinkLookup>>;
  try {
    entries = await lookup(hostname);
  } catch (err) {
    throw new DirectLinkError("dns_failed", `目标主机 ${hostname} 域名解析失败`);
  }
  if (!Array.isArray(entries) || entries.length === 0) throw new DirectLinkError("dns_failed", `目标主机 ${hostname} 无域名解析结果`);
  for (const entry of entries) {
    const address = typeof entry === "string" ? entry : entry?.address;
    if (typeof address !== "string" || isBlockedHostOrIp(address)) {
      throw new DirectLinkError("ssrf_blocked", `目标主机 ${hostname} 解析到内网或保留地址，禁止下载`);
    }
  }
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  const ext = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(header ?? "");
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header ?? "");
  const candidate = (ext?.[1] ?? plain?.[1] ?? plain?.[2] ?? "").trim();
  if (!candidate) return undefined;
  try {
    return sanitizeDownloadFilename(ext ? decodeURIComponent(candidate) : candidate) ?? undefined;
  } catch {
    return undefined;
  }
}

const cleanHeader = (raw: string | null): string | undefined => (raw ?? "").replace(CONTROL_CHAR_RE, "").trim().slice(0, 120) || undefined;

function buildOk(normalized: NormalizedDirectUrl, res: Response): DirectLinkVerification {
  const parsedLength = Number(res.headers.get("content-length"));
  const rangeTotal = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
  const contentLength = res.status === 206 && rangeTotal ? Number(rangeTotal[1]) : Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : undefined;
  const filename = parseContentDispositionFilename(res.headers.get("content-disposition")) ?? normalized.suggestedFilename;
  const contentType = cleanHeader(res.headers.get("content-type"));
  return {
    url: normalized.url,
    hostname: normalized.hostname,
    headRejected: false,
    httpStatus: res.status,
    ...(filename ? { filename } : {}),
    ...(contentLength !== undefined ? { contentLength } : {}),
    ...(contentType ? { contentType } : {}),
  };
}

/**
 * 校验直链可安全下载：来源 → DNS 全量公网 → HEAD 探针（逐跳重定向重新校验）。
 * SSRF / DNS 失败抛 `DirectLinkError`；HEAD 被拒或网络不通时返回已校验的 `url`（`headRejected: true`）。
 */
export async function verifyDirectDownloadUrl(
  rawUrl: string,
  opts: VerifyDirectDownloadUrlOptions = {},
): Promise<DirectLinkVerification> {
  const lookup = opts.lookup ?? defaultLookup;
  const doFetch = opts.fetch ?? fetch;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS; // 探针超时 8s

  const signal = opts.signal;

  const probe = async (url: string, method: "HEAD" | "GET"): Promise<Response> => {
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 8_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      return await doFetch(url, { method, redirect: "manual", signal: combined, ...(method === "GET" ? { headers: { range: "bytes=0-0" } } : {}) });
    } catch (err) {
      if (signal?.aborted) throw new DirectLinkError("aborted", "直链校验已取消");
      throw new DirectLinkError("probe_failed", `直链探针失败（${method}）：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const rejected = (normalized: NormalizedDirectUrl, status?: number): DirectLinkVerification => ({
    url: normalized.url,
    hostname: normalized.hostname,
    headRejected: true,
    ...(normalized.suggestedFilename ? { filename: normalized.suggestedFilename } : {}),
    ...(status ? { httpStatus: status } : {}),
  });
  const isProbeFailure = (err: unknown): boolean => err instanceof DirectLinkError && err.code === "probe_failed";

  let current = rawUrl;
  for (let hop = 0; ; hop += 1) {
    const normalized = normalizeDirectDownloadUrl(current);
    if (!normalized) throw new DirectLinkError("invalid_url", "直链地址非法：仅支持公网 http/https 直链，禁止内网地址与内嵌凭据");
    await assertPublicHost(normalized.hostname, lookup);

    let res: Response;
    try {
      res = await probe(normalized.url, "HEAD");
    } catch (err) {
      if (isProbeFailure(err)) return rejected(normalized);
      throw err;
    }
    void res.body?.cancel?.().catch(() => {});

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return rejected(normalized, res.status);
      if (hop >= maxRedirects) throw new DirectLinkError("invalid_url", `直链重定向超过 ${maxRedirects} 跳上限`);
      try {
        current = new URL(location, normalized.url).href;
      } catch {
        throw new DirectLinkError("invalid_url", "直链重定向目标非法");
      }
      continue;
    }

    if (isOk(res.status)) return buildOk(normalized, res);
    if (HEAD_REJECTED_STATUSES.has(res.status)) {
      try {
        const ranged = await probe(normalized.url, "GET");
        void ranged.body?.cancel?.().catch(() => {});
        if (isOk(ranged.status)) return buildOk(normalized, ranged);
      } catch (err) {
        if (!isProbeFailure(err)) throw err;
      }
    }
    return rejected(normalized, res.status);
  }
}
