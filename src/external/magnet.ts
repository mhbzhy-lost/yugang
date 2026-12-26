/**
 * 磁力链接规范化、去重提取与可扩展可下载链接检测（纯函数，零网络依赖）。
 *
 * - 只放行 BitTorrent v1 `urn:btih:`（40 位 hex 或 32 位 RFC 4648 base32）；
 * - 混合 v1+v2 磁力遍历 `params.getAll("xt")` 优先取 `urn:btih:`；
 * - 输出 URI 手动拼接字面量 `magnet:?xt=urn:btih:<40小写hex>`，绝不把冒号 percent-encode；
 * - 纯 v2 `urn:btmh:` 与其他未装配工具的候选下载链接仅在 `detectDownloadableLinks` 标记 `supported: false`。
 */
import { BlockList, isIP } from "node:net";
import { BIDI_RE, CONTROL_RE, ZERO_WIDTH_RE } from "../lib/redact.ts";

export interface MagnetLink {
  readonly uri: string;
  readonly infoHash: string;
  readonly version: "v1";
  readonly displayName?: string;
  readonly trackers: readonly string[];
}

export type DownloadLinkKind = "magnet" | "magnet_v2" | "eh_gallery" | "direct_file" | "video_page";

export interface DetectedDownloadLink {
  readonly kind: DownloadLinkKind;
  readonly raw: string;
  readonly normalized: string;
  readonly supported: boolean;
  readonly infoHash?: string;
  readonly displayName?: string;
  readonly unsupportedReason?: string;
}

const MAX_MAGNET_LENGTH = 4096;
const MAX_DISPLAY_NAME_CODEPOINTS = 200;
const MAX_TRACKERS = 30;
const MAX_DETECTED_LINKS = 30;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const HEX40_RE = /^[0-9a-f]{40}$/i;
const BASE32_32_RE = /^[A-Z2-7]{32}$/i;
const BTMH_PREFIX_RE = /^urn:btmh:([0-9a-f]{68})$/i;
const BTIH_PREFIX_RE = /^urn:btih:(.+)$/i;
const MAGNET_PREFIX_RE = /^magnet:\?/i;
const HAS_SPACE_OR_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\s]/;
const ALLOWED_TRACKER_SCHEMES = new Set(["http:", "https:", "udp:", "ws:", "wss:"]);

const MAGNET_SCAN_RE = /magnet:\?[^\s<>"'{}|\\^`\[\]\u0080-\uFFFF]+/gi;
const URL_SCAN_RE = /https?:\/\/[^\s<>"'{}|\\^`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"\]，。；：！？、》〉」』】”’]+$/;

const EH_GALLERY_RE = /^https?:\/\/(?:e-hentai|exhentai)\.org\/g\/\d+\/[0-9a-f]+(?:\/|$)/i;
const DIRECT_FILE_EXT_RE = /\.(?:torrent|zip|rar|7z|tar\.gz|tgz|tar\.xz|tar\.bz2|mp4|mkv|avi|mov|flv|webm|mp3|flac|wav|iso|pdf|epub)$/i;
const VIDEO_PAGE_RE = /^https?:\/\/(?:(?:www|m)\.)?(?:bilibili\.com\/video\/|b23\.tv\/|youtube\.com\/watch|youtu\.be\/)/i;

/** RFC 4648 base32（32 字符 / 160 bit）无损解码为 40 位小写 hex；非法输入返回 null。 */
export function base32ToHex(base32: string): string | null {
  if (typeof base32 !== "string" || !BASE32_32_RE.test(base32)) return null;
  const upper = base32.toUpperCase();
  let buffer = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (let i = 0; i < upper.length; i += 1) {
    const val = BASE32_ALPHABET.indexOf(upper[i]);
    if (val < 0) return null;
    buffer = (buffer << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  if (bytes.length !== 20) return null;
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanDisplayName(raw: string): string | undefined {
  const cleaned = raw
    .replace(BIDI_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(CONTROL_RE, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!cleaned) return undefined;
  const codepoints = [...cleaned];
  return codepoints.length <= MAX_DISPLAY_NAME_CODEPOINTS
    ? cleaned
    : codepoints.slice(0, MAX_DISPLAY_NAME_CODEPOINTS).join("");
}

const BLOCKED_TRACKER_IPS = (() => {
  const list = new BlockList();
  // IPv4 unspecified / private / CGNAT / loopback / link-local
  list.addSubnet("0.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("100.64.0.0", 10, "ipv4");
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  // IPv6 unspecified / loopback / ULA / link-local
  list.addAddress("::", "ipv6");
  list.addAddress("::1", "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  return list;
})();

const BLOCKED_TRACKER_SUFFIXES = [".local", ".localhost", ".internal"] as const;
const NUMERIC_OR_OCTAL_HOST_RE = /^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+)){0,3}$/i;

function isBlockedTrackerHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || BLOCKED_TRACKER_SUFFIXES.some((s) => host.endsWith(s))) return true;
  const ipVer = isIP(host);
  if (ipVer === 4) return BLOCKED_TRACKER_IPS.check(host, "ipv4");
  if (ipVer === 6) {
    if (BLOCKED_TRACKER_IPS.check(host, "ipv6")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mapped && BLOCKED_TRACKER_IPS.check(mapped[1], "ipv4")) return true;
    // Also block hex-form IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
    if (host.startsWith("::ffff:")) return true;
    return false;
  }
  // Reject bare single-label hostnames (e.g. aria2, fish, sandbox, browser, renderer, cliproxyapi)
  if (!host.includes(".")) return true;
  // Reject decimal/hex/octal obfuscated IPv4 literals not accepted as canonical dotted-quad by isIP
  if (NUMERIC_OR_OCTAL_HOST_RE.test(host)) return true;
  return false;
}

function cleanTracker(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || HAS_SPACE_OR_CONTROL_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ALLOWED_TRACKER_SCHEMES.has(parsed.protocol)) return null;
  if (isBlockedTrackerHost(parsed.hostname)) return null;
  return trimmed;
}

function stripTrailingNoise(candidate: string): string {
  let out = candidate.replace(TRAILING_PUNCT_RE, "");
  while (out.endsWith(")") || out.endsWith("）")) {
    const open = out.endsWith(")") ? "(" : "（";
    const close = out.slice(-1);
    const openCount = out.split(open).length - 1;
    const closeCount = out.split(close).length - 1;
    if (closeCount <= openCount) break;
    out = out.slice(0, -1).replace(TRAILING_PUNCT_RE, "");
  }
  return out;
}

function stripInvisible(text: string): string {
  return text.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "");
}

function parseBtihHash(xt: string): string | null {
  const match = BTIH_PREFIX_RE.exec(xt.trim());
  if (!match) return null;
  const body = match[1].trim();
  if (HEX40_RE.test(body)) return body.toLowerCase();
  if (BASE32_32_RE.test(body)) return base32ToHex(body);
  return null;
}

/**
 * 校验并规范化单条 v1 磁力 URI。
 * 非 magnet scheme、纯 v2 `urn:btmh:`、空白/控制字符或超长输入一律返回 null。
 */
export function normalizeMagnetUri(raw: string): MagnetLink | null {
  if (typeof raw !== "string") return null;
  const trimmed = stripInvisible(raw).trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MAGNET_LENGTH) return null;
  if (HAS_SPACE_OR_CONTROL_RE.test(trimmed)) return null;
  if (!MAGNET_PREFIX_RE.test(trimmed)) return null;

  const query = trimmed.slice("magnet:?".length);
  const params = new URLSearchParams(query);

  let infoHash: string | null = null;
  for (const xt of params.getAll("xt")) {
    const parsed = parseBtihHash(xt);
    if (parsed) {
      infoHash = parsed;
      break;
    }
  }
  if (!infoHash) return null;

  const dnRaw = params.get("dn");
  const displayName = dnRaw ? cleanDisplayName(dnRaw) : undefined;

  const trackerSet = new Set<string>();
  const trackers: string[] = [];
  for (const tr of params.getAll("tr")) {
    if (trackers.length >= MAX_TRACKERS) break;
    const cleaned = cleanTracker(tr);
    if (cleaned && !trackerSet.has(cleaned)) {
      trackerSet.add(cleaned);
      trackers.push(cleaned);
    }
  }

  let uri = `magnet:?xt=urn:btih:${infoHash}`;
  if (displayName) uri += `&dn=${encodeURIComponent(displayName)}`;
  for (const tr of trackers) uri += `&tr=${encodeURIComponent(tr)}`;

  return {
    uri,
    infoHash,
    version: "v1",
    ...(displayName ? { displayName } : {}),
    trackers,
  };
}

function scoreMagnet(m: MagnetLink): number {
  return (m.displayName ? 100 : 0) + m.trackers.length;
}

/** 从自由文本中提取全部合法 v1 磁力链接，并按 infoHash 去重（保留元数据更完整者）。 */
export function extractMagnetLinks(text: string): MagnetLink[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const cleaned = stripInvisible(text);
  const byHash = new Map<string, MagnetLink>();
  const order: string[] = [];
  for (const match of cleaned.matchAll(MAGNET_SCAN_RE)) {
    const candidate = stripTrailingNoise(match[0]);
    const normalized = normalizeMagnetUri(candidate);
    if (!normalized) continue;
    const existing = byHash.get(normalized.infoHash);
    if (!existing) {
      byHash.set(normalized.infoHash, normalized);
      order.push(normalized.infoHash);
    } else if (scoreMagnet(normalized) > scoreMagnet(existing)) {
      byHash.set(normalized.infoHash, normalized);
    }
  }
  return order.map((hash) => byHash.get(hash)!);
}

/**
 * 可扩展的可下载链接预检：
 * - v1 磁力：`supported: true`
 * - 纯 v2 `urn:btmh:` 磁力：`supported: false`
 * - EH 画廊 / 直链文件 / 视频页面：`supported: false`（尚未装配对应下载工具）
 */
export function detectDownloadableLinks(text: string): DetectedDownloadLink[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const cleaned = stripInvisible(text);
  const results: DetectedDownloadLink[] = [];
  const seen = new Set<string>();

  const push = (entry: DetectedDownloadLink): void => {
    if (results.length >= MAX_DETECTED_LINKS) return;
    if (seen.has(entry.normalized)) return;
    seen.add(entry.normalized);
    results.push(entry);
  };

  for (const magnet of extractMagnetLinks(cleaned)) {
    push({
      kind: "magnet",
      raw: magnet.uri,
      normalized: `magnet:${magnet.infoHash}`,
      supported: true,
      infoHash: magnet.infoHash,
      ...(magnet.displayName ? { displayName: magnet.displayName } : {}),
    });
  }

  // 检测纯 v2 磁力（不含可用 v1 btih）
  for (const match of cleaned.matchAll(MAGNET_SCAN_RE)) {
    if (results.length >= MAX_DETECTED_LINKS) break;
    const candidate = stripTrailingNoise(match[0]);
    if (normalizeMagnetUri(candidate)) continue;
    const query = candidate.slice("magnet:?".length);
    const params = new URLSearchParams(query);
    const btmh = params.getAll("xt").map((xt) => BTMH_PREFIX_RE.exec(xt.trim())?.[1]).find(Boolean);
    if (!btmh) continue;
    const dnRaw = params.get("dn");
    const displayName = dnRaw ? cleanDisplayName(dnRaw) : undefined;
    push({
      kind: "magnet_v2",
      raw: candidate,
      normalized: `magnet_v2:${btmh.toLowerCase()}`,
      supported: false,
      ...(displayName ? { displayName } : {}),
      unsupportedReason: "aria2 暂不支持纯 BitTorrent v2（urn:btmh）磁力链接",
    });
  }

  for (const match of cleaned.matchAll(URL_SCAN_RE)) {
    if (results.length >= MAX_DETECTED_LINKS) break;
    const rawUrl = stripTrailingNoise(match[0]);
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;

    if (EH_GALLERY_RE.test(rawUrl)) {
      push({
        kind: "eh_gallery",
        raw: rawUrl,
        normalized: `eh:${parsed.origin}${parsed.pathname}`.toLowerCase(),
        supported: false,
        unsupportedReason: "当前下载工具箱暂未接入 EH 画廊下载工具",
      });
    } else if (VIDEO_PAGE_RE.test(rawUrl)) {
      push({
        kind: "video_page",
        raw: rawUrl,
        normalized: `video:${parsed.origin}${parsed.pathname}${parsed.search}`,
        supported: false,
        unsupportedReason: "当前下载工具箱暂未接入视频站点下载工具",
      });
    } else if (DIRECT_FILE_EXT_RE.test(parsed.pathname)) {
      push({
        kind: "direct_file",
        raw: rawUrl,
        normalized: `direct:${parsed.origin}${parsed.pathname}`,
        supported: false,
        unsupportedReason: "当前下载工具箱仅支持磁力链接（magnet:?），暂不支持 HTTP 直链/种子 URL 下载",
      });
    }
  }

  return results;
}
