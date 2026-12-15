/**
 * 浏览器侧车与主鱼共享的 SSRF 校验及标识清洗工具（零第三方依赖，纯 ESM）。
 */
import net from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "host.docker.internal",
  "host.containers.internal",
  "gateway.docker.internal",
  "fish",
  "yugang-fish",
  "sixty",
  "yugang-60s",
  "dailyhot",
  "yugang-dailyhot",
  "cliproxyapi",
  "yugang-cliproxyapi",
  "sandbox",
  "yugang-sandbox",
  "browser",
  "yugang-browser",
  "napcat",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
];

const NUMERIC_IPV4_RE = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)(?:\.(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)){0,3}$/i;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001F\u007F]/;
const RUN_ID_RE = /^[a-z0-9-]{8,64}$/;
const UNSAFE_PERSONA_CHAR_RE = /[\/\\:*?"<>|\u0000-\u001F\u007F]/;

/**
 * 尝试将标准或非规范形式（十六进制、十进制整数、八进制、简写）IPv4 转为 4 段字节数组。
 */
function tryParseIpv4Octets(raw) {
  if (net.isIPv4(raw)) {
    return raw.split(".").map((part) => Number(part));
  }
  if (!NUMERIC_IPV4_RE.test(raw)) return null;
  try {
    const parsed = new URL(`http://${raw}/`);
    if (net.isIPv4(parsed.hostname)) {
      return parsed.hostname.split(".").map((part) => Number(part));
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 将 IPv6 字符串解析为 8 个 16-bit 整数数组；非法格式返回 null。
 */
function parseIpv6Groups(raw) {
  const noZone = raw.split("%")[0];
  if (!noZone || !net.isIPv6(noZone)) return null;

  let addr = noZone.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = addr.slice(lastColon + 1);
    const octets = tryParseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = addr.indexOf("::");
  let head = [];
  let tail = [];
  if (dblIdx !== -1) {
    const left = addr.slice(0, dblIdx);
    const right = addr.slice(dblIdx + 2);
    head = left ? left.split(":") : [];
    tail = right ? right.split(":") : [];
    const missing = 8 - (head.length + tail.length);
    if (missing < 1) return null;
    const zeros = new Array(missing).fill("0");
    const full = [...head, ...zeros, ...tail];
    return full.map((h) => Number.parseInt(h, 16));
  }
  const parts = addr.split(":");
  if (parts.length !== 8) return null;
  return parts.map((h) => Number.parseInt(h, 16));
}

function isBlockedIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function stripBrackets(raw) {
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return raw.slice(1, -1);
  }
  return raw;
}

/**
 * 判定给定 IP 字面量（IPv4/IPv6/非规范 IPv4）是否属于环回、私网、链路本地、ULA、组播或保留地址。
 * 无法解析的字符串按 fail-closed 返回 true。
 */
export function isBlockedIp(ip) {
  if (typeof ip !== "string") return true;
  const trimmed = stripBrackets(ip.trim());
  if (!trimmed) return true;

  const v4 = tryParseIpv4Octets(trimmed);
  if (v4) return isBlockedIpv4Octets(v4);

  const g = parseIpv6Groups(trimmed);
  if (!g) return true;

  const allZeroExceptLast = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  // :: 与 ::1 及废弃 IPv4-compatible ::/96
  if (allZeroExceptLast) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isBlockedIpv4Octets([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
  }

  // NAT64 64:ff9b::/96 与 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isBlockedIpv4Octets([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;

  // 100::/64 discard-only
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 2001::/32 (Teredo) & 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;

  // 2002::/16 (6to4 embedded IPv4)
  if (g[0] === 0x2002) {
    return isBlockedIpv4Octets([(g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff]);
  }

  // fc00::/7 (Unique Local Address)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (Site-Local, deprecated)
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * 判定主机名是否命中内网服务名、本地域后缀、单段主机名或受限 IP 字面量。
 */
export function isBlockedHost(hostname) {
  if (typeof hostname !== "string") return true;
  let host = stripBrackets(hostname.trim().toLowerCase());
  host = host.replace(/\.+$/, "");
  if (!host || CONTROL_OR_SPACE_RE.test(host)) return true;

  if (BLOCKED_HOSTNAMES.has(host)) return true;
  for (const suffix of BLOCKED_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }

  if (net.isIP(host.split("%")[0]) !== 0 || NUMERIC_IPV4_RE.test(host)) {
    return isBlockedIp(host);
  }

  // 单段无点主机名（如容器短名、内部别名）一律拦截
  if (!host.includes(".")) return true;

  return false;
}

/**
 * 校验浏览器目标 URL，仅放行合法公网 http(s)（可选 ws(s)）地址。
 * @param {string} rawUrl
 * @param {{ allowWs?: boolean }} [options]
 * @returns {{ ok: true; url: string; hostname: string } | { ok: false; reason: string }}
 */
export function validateBrowserUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "invalid_url" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, reason: "invalid_url" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  const allowedProtocols = options.allowWs
    ? new Set(["http:", "https:", "ws:", "wss:"])
    : new Set(["http:", "https:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    return { ok: false, reason: "blocked_scheme" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "blocked_credentials" };
  }

  if (parsed.port === "0") {
    return { ok: false, reason: "blocked_port" };
  }

  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, reason: "blocked_host" };
  }

  return {
    ok: true,
    url: parsed.href,
    hostname: stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, ""),
  };
}

export const SHARED_PROFILE_NAME = "_shared";
export const RESERVED_PERSONA_NAMES = new Set([SHARED_PROFILE_NAME]);

const DOMAIN_RULE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * 校验并规范化域名匹配规则（去首尾空白、前导/尾随 `.`、转小写）。
 */
export function normalizeDomainRule(raw) {
  if (typeof raw !== "string") {
    throw new Error("域名规则必须是字符串");
  }
  const normalized = raw.trim().replace(/^\.+/, "").replace(/\.+$/, "").toLowerCase();
  if (!normalized || normalized.length > 253 || !DOMAIN_RULE_RE.test(normalized)) {
    throw new Error(`非法域名规则：${raw}`);
  }
  return normalized;
}

/**
 * 判断候选域名是否精确匹配或为规则域名的子域。
 */
export function domainMatches(candidate, rule) {
  let c;
  let r;
  try {
    c = normalizeDomainRule(candidate);
    r = normalizeDomainRule(rule);
  } catch {
    return false;
  }
  return c === r || c.endsWith(`.${r}`);
}

/**
 * 校验并清洗人格目录名：仅允许单段安全名称，拒绝空串、`.`、`..`、路径分隔符、前导 `.` 与保留名。
 */
export function sanitizePersonaDirName(persona) {
  if (typeof persona !== "string") {
    throw new Error("persona 必须是字符串");
  }
  const trimmed = persona.trim();
  if (!trimmed) {
    throw new Error("persona 不能为空");
  }
  if (trimmed.length > 64) {
    throw new Error("persona 长度不能超过 64");
  }
  if (RESERVED_PERSONA_NAMES.has(trimmed.toLowerCase())) {
    throw new Error(`保留目录名不可作为人格使用：${SHARED_PROFILE_NAME}`);
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    trimmed.includes("..") ||
    UNSAFE_PERSONA_CHAR_RE.test(trimmed)
  ) {
    throw new Error(`非法 persona 目录名：${trimmed}`);
  }
  return trimmed;
}

/**
 * 校验浏览器运行 ID：必须匹配 `^[a-z0-9-]{8,64}$`。
 */
export function validateRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    throw new Error("runId 必须匹配 ^[a-z0-9-]{8,64}$");
  }
  return runId;
}
