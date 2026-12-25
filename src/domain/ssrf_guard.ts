export type SsrfValidationResult =
  | { ok: true; url: string; hostname: string }
  | { ok: false; code: string; reason: string };

const BLOCKED_EXACT_HOSTS = new Set<string>([
  "localhost",
  "host.docker.internal",
  "fish",
  "sixty",
  "dailyhot",
  "cliproxyapi",
  "sandbox",
  "browser",
  "napcat",
  "renderer",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain"] as const;

const CANONICAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const HEX_PART_RE = /^0x[0-9a-f]+$/i;
const OCT_PART_RE = /^0[0-7]+$/;
const DEC_PART_RE = /^(?:0|[1-9][0-9]*)$/;

function parseIpv4Part(part: string): number | null {
  if (HEX_PART_RE.test(part)) return Number.parseInt(part, 16);
  if (OCT_PART_RE.test(part)) return Number.parseInt(part, 8);
  if (DEC_PART_RE.test(part)) return Number.parseInt(part, 10);
  return null;
}

export function parseIpv4Loose(host: string): [number, number, number, number] | null {
  if (host.length === 0) return null;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null || !Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }

  const [n0, n1, n2, n3] = nums;
  let packed = 0;
  if (nums.length === 1 && n0 !== undefined) {
    if (n0 > 0xffffffff) return null;
    packed = n0;
  } else if (nums.length === 2 && n0 !== undefined && n1 !== undefined) {
    if (n0 > 0xff || n1 > 0xffffff) return null;
    packed = (n0 << 24) | n1;
  } else if (nums.length === 3 && n0 !== undefined && n1 !== undefined && n2 !== undefined) {
    if (n0 > 0xff || n1 > 0xff || n2 > 0xffff) return null;
    packed = (n0 << 24) | (n1 << 16) | n2;
  } else if (n0 !== undefined && n1 !== undefined && n2 !== undefined && n3 !== undefined) {
    if (n0 > 0xff || n1 > 0xff || n2 > 0xff || n3 > 0xff) return null;
    packed = (n0 << 24) | (n1 << 16) | (n2 << 8) | n3;
  } else {
    return null;
  }

  const u = packed >>> 0;
  return [(u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff];
}

function isPrivateIpv4Octets(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true; // 0/8, 10/8, 127/8, multicast/reserved
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let text = raw.toLowerCase();
  const zoneIdx = text.indexOf("%");
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx);

  const halves = text.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === undefined) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Loose(tok);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const [h0, h1] = halves;
  const left = h0 === undefined ? null : parseSide(h0);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = h1 === undefined ? null : parseSide(h1);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4Private(hi: number, lo: number): boolean {
  return isPrivateIpv4Octets([(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff]);
}

function isPrivateIpv6(raw: string): boolean {
  const g = expandIpv6(raw);
  if (!g || g.length !== 8) return true; // fail-closed on malformed IPv6
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allZero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZero5 = allZero4 && g4 === 0;
  // :: or ::1
  if (allZero5 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compat), ::ffff:0:a.b.c.d (SIIT)
  if ((allZero5 && (g5 === 0xffff || g5 === 0)) || (allZero4 && g4 === 0xffff && g5 === 0)) {
    return embeddedIpv4Private(g6, g7);
  }
  // NAT64: 64:ff9b::/96 (check embedded IPv4) & 64:ff9b:1::/48 (local-use)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embeddedIpv4Private(g6, g7);
  }
  // 6to4: 2002::/16 (embedded IPv4 in g1:g2)
  if (g0 === 0x2002) return embeddedIpv4Private(g1, g2);
  // Teredo (2001::/32), doc (2001:db8::/32), discard (100::/64)
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0x0db8)) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}

export function isPrivateIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  if (cleaned.length === 0) return true;
  if (cleaned.includes(":")) return isPrivateIpv6(cleaned);
  const octets = parseIpv4Loose(cleaned);
  if (!octets) return true; // fail-closed for unparseable IP strings
  return isPrivateIpv4Octets(octets);
}

function isCanonicalPublicIpv4(host: string, octets: [number, number, number, number]): boolean {
  return CANONICAL_IPV4_RE.test(host) && !isPrivateIpv4Octets(octets);
}

export function validatePublicHttpUrl(rawUrl: string): SsrfValidationResult {
  if (typeof rawUrl !== "string") {
    return { ok: false, code: "invalid_url", reason: "URL 必须是字符串" };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: "invalid_url", reason: "URL 不能为空" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalid_url", reason: "URL 格式非法" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "invalid_protocol", reason: "仅允许 http/https 协议" };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const host = rawHost.replace(/^\[|\]$/g, "");
  if (host.length === 0) {
    return { ok: false, code: "invalid_host", reason: "URL 缺少主机名" };
  }

  // IPv6 literal
  if (host.includes(":")) {
    if (isPrivateIpv6(host)) {
      return { ok: false, code: "ssrf_blocked_ip", reason: "禁止访问内网/环回/链路本地 IPv6 地址" };
    }
    return { ok: true, url: parsed.toString(), hostname: host };
  }

  // IPv4 literal (including hex, octal, decimal, shorthand)
  const ipv4Octets = parseIpv4Loose(host);
  if (ipv4Octets !== null) {
    if (!isCanonicalPublicIpv4(host, ipv4Octets)) {
      return {
        ok: false,
        code: "ssrf_blocked_ip",
        reason: "禁止访问私网、环回或非规范编码的 IPv4 地址",
      };
    }
    return { ok: true, url: parsed.toString(), hostname: host };
  }

  if (BLOCKED_EXACT_HOSTS.has(host)) {
    return {
      ok: false,
      code: "ssrf_blocked_host",
      reason: `禁止访问内部主机或元数据域名：${host}`,
    };
  }
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, code: "ssrf_blocked_host", reason: `禁止访问内部后缀域名：${host}` };
  }
  if (!host.includes(".")) {
    return { ok: false, code: "ssrf_single_label", reason: `禁止访问无点单标签主机名：${host}` };
  }

  return { ok: true, url: parsed.toString(), hostname: host };
}

export interface DnsFailureLimiterOptions {
  windowMs?: number;
  threshold?: number;
  strict?: boolean;
}

export interface DnsFailureResult {
  status: number;
  code: "dns_lookup_failed";
  count: number;
  blocked: boolean;
}

export class DnsFailureLimiter {
  readonly windowMs: number;
  readonly threshold: number;
  readonly strict: boolean;
  private readonly timestamps: number[] = [];

  constructor(opts: DnsFailureLimiterOptions = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.threshold = opts.threshold ?? 5;
    this.strict = opts.strict ?? false;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (
      this.timestamps.length > 0 &&
      (this.timestamps[0] ?? Number.POSITIVE_INFINITY) <= cutoff
    ) {
      this.timestamps.shift();
    }
  }

  count(nowMs: number): number {
    this.prune(nowMs);
    return this.timestamps.length;
  }

  recordFailure(nowMs: number): DnsFailureResult {
    this.prune(nowMs);
    this.timestamps.push(nowMs);
    const current = this.timestamps.length;
    const blocked = this.strict || current >= this.threshold;
    return {
      status: blocked ? 403 : 502,
      code: "dns_lookup_failed",
      count: current,
      blocked,
    };
  }

  reset(): void {
    this.timestamps.length = 0;
  }
}
