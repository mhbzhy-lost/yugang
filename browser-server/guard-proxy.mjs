/**
 * 本地双层 SSRF 守卫代理（HTTP + CONNECT + Upgrade）。
 *
 * 监听在 127.0.0.1，对每次出站目标执行主机名与 DNS 全记录 IP 校验，
 * 拦截私网/环回/内网服务名/DNS 重绑定后，再转发至上游代理（BROWSER_PROXY）或已校验 IP。
 */
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { isBlockedHost, isBlockedIp, validateBrowserUrl } from "./ssrf.mjs";

function stripBrackets(raw) {
  return raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
}

/**
 * 兼容 callback 版 `dns.lookup(host, opts, cb)` 与返回 Promise 的异步 lookup 实现。
 */
async function callLookupAll(lookupFn, hostname) {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
        return;
      }
      resolve(result);
    };

    try {
      const maybePromise = lookupFn(hostname, { all: true }, finish);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (val) => finish(null, val),
          (err) => finish(err),
        );
      }
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * 在上游代理模式（如 Clash/Mihomo 7897）下，识别境内 DNS 污染常见 IPv6 Teredo（2001::/32，如 2001::1）
 * 与代理 Fake-IP（198.18.0.0/15）。仅用于放行域名的上游代理转发，绝不放行字面 IP 直访或内网/环回地址。
 */
function isUpstreamDnsNoiseIp(rawIp) {
  const ip = stripBrackets(String(rawIp || "").trim().toLowerCase()).split("%")[0];
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
  }
  if (net.isIPv6(ip)) {
    // 展开前两组 16-bit 判定 2001:0000::/32（Teredo，境内 DNS 污染常返回 2001::1）
    const [head = ""] = ip.split("::");
    const headParts = head ? head.split(":") : [];
    const g0 = headParts[0] ? parseInt(headParts[0], 16) : 0;
    const g1 = headParts[1] ? parseInt(headParts[1], 16) : 0;
    return g0 === 0x2001 && g1 === 0x0000;
  }
  return false;
}

/**
 * 单标签主机名判定：不含点号、且不是 IP 字面量。IPv6 字面量（如 2606:4700:4700::1111）同样不含点号，
 * 必须排除后交给字面 IP 分支处理。用于「无点单标签主机名一律 403」的纵深防御：
 * 上游代理模式下 guard 不再替 Clash 解析域名，容器短名（cliproxyapi / sixty / dailyhot / browser / sandbox）
 * 若放行会由上游自行解析并直连内网；直接模式下则由 Docker DNS 直接解析到内网。
 * @param {string} host
 * @returns {boolean}
 */
export function isSingleLabelHostname(host) {
  const h = String(host ?? "");
  return h.length > 0 && !h.includes(".") && net.isIP(h.split("%")[0]) === 0;
}

async function resolveAndValidateTarget(rawHost, lookupFn, options = {}) {
  const hasUpstream = options.hasUpstream === true;
  const host = stripBrackets(String(rawHost || "").trim().toLowerCase()).replace(/\.+$/, "");
  // ① 无点单标签主机名（容器短名 / 内部别名）无论有无上游代理一律 403，且不依赖 ssrf.mjs 的 BLOCKED 名单兜底
  if (!host || isSingleLabelHostname(host)) {
    return { allowed: false, status: 403, reason: "blocked_host" };
  }
  if (isBlockedHost(host)) {
    return { allowed: false, status: 403, reason: "blocked_host" };
  }

  const hostNoZone = host.split("%")[0];
  if (net.isIP(hostNoZone) !== 0) {
    if (isBlockedIp(host)) {
      return { allowed: false, status: 403, reason: "blocked_ip" };
    }
    return { allowed: true, addresses: [hostNoZone], isLiteralIp: true };
  }

  let records;
  try {
    records = await callLookupAll(lookupFn, host);
  } catch {
    // ② DNS 解析失败不再静默：经护栏计次并输出结构化审计日志后决策
    const decision = typeof options.onDnsFailure === "function" ? options.onDnsFailure(host) : hasUpstream ? "allowed" : "blocked";
    if (decision === "allowed") {
      // 上游代理负责远程 DNS 解析（境内污染 / Fake-IP 场景），容器本地 DNS 失败不阻断合法公网域名；
      // 但该域名已计入滑动窗口护栏，连续失败超限即 fail-closed
      return { allowed: true, addresses: [], isLiteralIp: false };
    }
    return {
      allowed: false,
      status: hasUpstream ? 403 : 502,
      reason: decision === "rate_limited" ? "dns_failure_rate_limited" : "dns_lookup_failed",
    };
  }

  const list = Array.isArray(records)
    ? records
    : records && typeof records === "object" && "address" in records
      ? [records]
      : [];

  const addresses = [];
  for (const item of list) {
    const addr = typeof item === "string" ? item : item?.address;
    if (typeof addr === "string" && addr.length > 0) {
      if (isBlockedIp(addr)) {
        if (hasUpstream && isUpstreamDnsNoiseIp(addr)) continue;
        return { allowed: false, status: 403, reason: "blocked_resolved_ip" };
      }
      addresses.push(addr);
    }
  }

  if (addresses.length === 0 && !hasUpstream) {
    return { allowed: false, status: 502, reason: "dns_empty" };
  }

  return { allowed: true, addresses, isLiteralIp: false };
}

function parseConnectAuthority(rawAuthority) {
  if (typeof rawAuthority !== "string" || !rawAuthority.trim()) return null;
  const trimmed = rawAuthority.trim();
  let host;
  let portStr;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) {
      portStr = "443";
    } else if (rest.startsWith(":")) {
      portStr = rest.slice(1);
    } else {
      return null;
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx !== -1) {
      host = trimmed.slice(0, colonIdx);
      portStr = trimmed.slice(colonIdx + 1);
    } else {
      host = trimmed;
      portStr = "443";
    }
  }

  if (!host || !/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function formatAuthorityHost(ip) {
  return ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip;
}

function rewriteUrlWithCheckedIp(targetUrl, checkedIp) {
  const rewritten = new URL(targetUrl.href);
  rewritten.hostname = formatAuthorityHost(checkedIp);
  return rewritten.href;
}

function buildUpstreamConfig(upstreamProxyUrl) {
  if (!upstreamProxyUrl) return null;
  const parsed = new URL(upstreamProxyUrl);
  if (parsed.protocol !== "http:") {
    throw new Error(`不支持的上游代理协议: ${parsed.protocol}`);
  }
  const port = Number(parsed.port || 80);
  const auth =
    parsed.username || parsed.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`
      : null;
  return { host: stripBrackets(parsed.hostname), port, auth };
}

function filterProxyHeaders(rawHeaders, upstreamAuth) {
  const out = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
    out[key] = value;
  }
  if (upstreamAuth) {
    out["proxy-authorization"] = upstreamAuth;
  }
  return out;
}

function writeSocketError(socket, status, reason) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  }
}

function sendHttpError(res, status, reason) {
  if (res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ ok: false, error: reason });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

/** 滑动窗口护栏缺省值：60 秒内第 5 次 dns_lookup_failed 起 403 fail-closed（单守卫实例 = 单浏览器 profile 会话）。 */
export const DNS_FAILURE_WINDOW_MS = 60_000;
export const DNS_FAILURE_LIMIT = 5;
/** 置 1 / true 后上游代理模式下 dns_lookup_failed 首次即 403（严格模式）。 */
export const STRICT_DNS_FAILURE_ENV = "BROWSER_GUARD_STRICT_DNS";

function isTruthyEnv(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * dns_lookup_failed 护栏：审计 + 滑动窗口计数。返回决策：
 *   • direct 模式：恒 "blocked"（本就 502 fail-closed，这里补审计让它不再静默）；
 *   • upstream 严格模式："strict" → 403；
 *   • upstream 默认：窗口内失败次数达到 limit → "rate_limited"（403），否则 "allowed"（放行给上游远程解析）。
 */
function createDnsFailureGuard({ hasUpstream, strict, limit, windowMs, now, audit }) {
  const timestamps = [];
  return (host) => {
    const ts = now();
    timestamps.push(ts);
    const cutoff = ts - windowMs;
    while (timestamps.length > 0 && timestamps[0] < cutoff) timestamps.shift();
    const count = timestamps.length;
    const decision = !hasUpstream ? "blocked" : strict ? "strict" : count >= limit ? "rate_limited" : "allowed";
    audit({
      ts: new Date(ts).toISOString(),
      level: "warn",
      event: "guard_proxy_dns_lookup_failed",
      mode: hasUpstream ? "upstream" : "direct",
      host,
      decision,
      count,
      limit,
      windowMs,
    });
    return decision;
  };
}

/**
 * 启动本地 SSRF 守卫代理。
 * @param {{
 *   upstreamProxyUrl?: string;
 *   lookup?: typeof dns.lookup;
 *   listenHost?: string;
 *   listenPort?: number;
 *   audit?: (event: Record<string, unknown>) => void;
 *   dnsFailureLimit?: number;
 *   dnsFailureWindowMs?: number;
 *   strictDnsFailure?: boolean;
 *   now?: () => number;
 * }} [opts]
 * @returns {Promise<{ url: string; close(): Promise<void> }>}
 */
export async function startGuardProxy(opts = {}) {
  const lookupFn = opts.lookup ?? dns.lookup;
  const listenHost = opts.listenHost ?? "127.0.0.1";
  const listenPort = opts.listenPort ?? 0;
  const upstream = buildUpstreamConfig(opts.upstreamProxyUrl);
  const hasUpstream = Boolean(upstream);
  // 默认审计出口：console.warn 单行 JSON，容器日志可直接 grep `guard_proxy_dns_lookup_failed`
  const audit = opts.audit ?? ((event) => console.warn(JSON.stringify(event)));
  const onDnsFailure = createDnsFailureGuard({
    hasUpstream,
    strict: opts.strictDnsFailure ?? isTruthyEnv(process.env[STRICT_DNS_FAILURE_ENV]),
    limit: opts.dnsFailureLimit ?? DNS_FAILURE_LIMIT,
    windowMs: opts.dnsFailureWindowMs ?? DNS_FAILURE_WINDOW_MS,
    now: opts.now ?? (() => Date.now()),
    audit,
  });
  const activeSockets = new Set();

  function trackSocket(socket) {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  }

  function pipePair(clientSocket, remoteSocket) {
    trackSocket(clientSocket);
    trackSocket(remoteSocket);
    clientSocket.pipe(remoteSocket);
    remoteSocket.pipe(clientSocket);

    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    };
    clientSocket.on("error", teardown);
    remoteSocket.on("error", teardown);
    clientSocket.once("close", () => {
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    });
    remoteSocket.once("close", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  }

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "";
    const validated = validateBrowserUrl(rawUrl);
    if (!validated.ok) {
      sendHttpError(res, 403, validated.reason);
      return;
    }

    const targetUrl = new URL(validated.url);
    if (targetUrl.protocol !== "http:") {
      sendHttpError(res, 403, "blocked_scheme");
      return;
    }

    const check = await resolveAndValidateTarget(validated.hostname, lookupFn, { hasUpstream, onDnsFailure });
    if (!check.allowed) {
      sendHttpError(res, check.status, check.reason);
      return;
    }

    const checkedIp = check.addresses[0];
    const headers = filterProxyHeaders(req.headers, upstream?.auth ?? null);
    headers["host"] = targetUrl.host;

    const requestOptions = upstream
      ? {
          host: upstream.host,
          port: upstream.port,
          method: req.method,
          // 上游代理模式保留原始公网域名，由代理侧执行远程 DNS 与分流规则（避免境内本地 DNS 污染）
          path: targetUrl.href,
          headers,
        }
      : {
          host: checkedIp,
          port: Number(targetUrl.port || 80),
          method: req.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
        };

    const proxyReq = http.request(requestOptions, (proxyRes) => {
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      }
      proxyRes.pipe(res);
    });

    proxyReq.on("error", () => {
      sendHttpError(res, 502, "upstream_error");
    });

    req.on("aborted", () => proxyReq.destroy());
    req.pipe(proxyReq);
  });

  server.on("connect", async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    let peerSocket = null;
    const onClientPreError = () => {
      if (peerSocket && !peerSocket.destroyed) peerSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    clientSocket.on("error", onClientPreError);

    const authority = parseConnectAuthority(req.url ?? "");
    if (!authority) {
      writeSocketError(clientSocket, 400, "Bad Request");
      return;
    }

    const check = await resolveAndValidateTarget(authority.host, lookupFn, { hasUpstream, onDnsFailure });
    if (clientSocket.destroyed) return;
    if (!check.allowed) {
      writeSocketError(clientSocket, check.status, check.reason);
      return;
    }

    const checkedIp = check.addresses[0];

    if (upstream) {
      // 上游代理模式保留原始公网域名，由代理侧执行远程 DNS 与分流规则（避免境内本地 DNS 污染）
      const upstreamAuthority = `${formatAuthorityHost(stripBrackets(authority.host))}:${authority.port}`;
      const upstreamSocket = net.connect(upstream.port, upstream.host);
      peerSocket = upstreamSocket;
      trackSocket(upstreamSocket);

      let handshakeBuf = Buffer.alloc(0);
      let established = false;

      const onConnectError = () => {
        if (!established && !clientSocket.destroyed) {
          writeSocketError(clientSocket, 502, "Bad Gateway");
        }
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      const onClientPreClose = () => {
        if (!established && !upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      const cleanupConnectListeners = () => {
        upstreamSocket.removeListener("data", onUpstreamData);
        upstreamSocket.removeListener("error", onConnectError);
        clientSocket.removeListener("error", onClientPreError);
        clientSocket.removeListener("close", onClientPreClose);
      };

      upstreamSocket.once("error", onConnectError);
      clientSocket.once("close", onClientPreClose);

      upstreamSocket.once("connect", () => {
        const lines = [
          `CONNECT ${upstreamAuthority} HTTP/1.1`,
          `Host: ${upstreamAuthority}`,
        ];
        if (upstream.auth) {
          lines.push(`Proxy-Authorization: ${upstream.auth}`);
        }
        lines.push("", "");
        upstreamSocket.write(lines.join("\r\n"));
      });

      const onUpstreamData = (chunk) => {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sepIdx = handshakeBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) {
          if (handshakeBuf.byteLength > 16_384) {
            cleanupConnectListeners();
            onConnectError();
          }
          return;
        }
        cleanupConnectListeners();
        const headerText = handshakeBuf.subarray(0, sepIdx).toString("latin1");
        const remainder = handshakeBuf.subarray(sepIdx + 4);
        const statusLine = headerText.split("\r\n")[0] ?? "";
        const match = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
        const statusCode = match ? Number(match[1]) : 502;
        if (statusCode < 200 || statusCode >= 300) {
          writeSocketError(clientSocket, 502, "Upstream Connect Rejected");
          upstreamSocket.destroy();
          return;
        }
        established = true;
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstreamSocket.write(head);
        if (remainder.length > 0) clientSocket.write(remainder);
        pipePair(clientSocket, upstreamSocket);
      };

      upstreamSocket.on("data", onUpstreamData);
      return;
    }

    const remoteSocket = net.connect(authority.port, checkedIp);
    peerSocket = remoteSocket;
    trackSocket(remoteSocket);

    const onConnectError = () => {
      if (!clientSocket.destroyed) {
        writeSocketError(clientSocket, 502, "Bad Gateway");
        clientSocket.destroy();
      }
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    };
    const onClientPreClose = () => {
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    };

    remoteSocket.once("error", onConnectError);
    clientSocket.once("close", onClientPreClose);
    remoteSocket.once("connect", () => {
      remoteSocket.removeListener("error", onConnectError);
      clientSocket.removeListener("error", onClientPreError);
      clientSocket.removeListener("close", onClientPreClose);
      if (clientSocket.destroyed) {
        remoteSocket.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) remoteSocket.write(head);
      pipePair(clientSocket, remoteSocket);
    });
  });

  server.on("upgrade", async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    let peerSocket = null;
    const onClientPreError = () => {
      if (peerSocket && !peerSocket.destroyed) peerSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    clientSocket.on("error", onClientPreError);

    const rawUrl = req.url ?? "";
    const candidate = rawUrl.startsWith("http://") || rawUrl.startsWith("https://") || rawUrl.startsWith("ws://") || rawUrl.startsWith("wss://")
      ? rawUrl
      : req.headers.host
        ? `http://${req.headers.host}${rawUrl}`
        : "";

    const validated = validateBrowserUrl(candidate, { allowWs: true });
    if (!validated.ok) {
      writeSocketError(clientSocket, 403, validated.reason);
      return;
    }

    const targetUrl = new URL(validated.url);
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "ws:") {
      writeSocketError(clientSocket, 403, "blocked_scheme");
      return;
    }

    const check = await resolveAndValidateTarget(validated.hostname, lookupFn, { hasUpstream, onDnsFailure });
    if (clientSocket.destroyed) return;
    if (!check.allowed) {
      writeSocketError(clientSocket, check.status, check.reason);
      return;
    }

    const checkedIp = check.addresses[0];
    const targetPort = Number(targetUrl.port || 80);
    const connectHost = upstream ? upstream.host : checkedIp;
    const connectPort = upstream ? upstream.port : targetPort;

    const remoteSocket = net.connect(connectPort, connectHost);
    peerSocket = remoteSocket;
    trackSocket(remoteSocket);

    const onConnectError = () => {
      if (!clientSocket.destroyed) {
        writeSocketError(clientSocket, 502, "Bad Gateway");
        clientSocket.destroy();
      }
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    };
    const onClientPreClose = () => {
      if (!remoteSocket.destroyed) remoteSocket.destroy();
    };

    remoteSocket.once("error", onConnectError);
    clientSocket.once("close", onClientPreClose);

    remoteSocket.once("connect", () => {
      remoteSocket.removeListener("error", onConnectError);
      clientSocket.removeListener("error", onClientPreError);
      clientSocket.removeListener("close", onClientPreClose);
      if (clientSocket.destroyed) {
        remoteSocket.destroy();
        return;
      }
      const reqPath = upstream ? targetUrl.href : `${targetUrl.pathname}${targetUrl.search}`;
      const headers = filterProxyHeaders(req.headers, upstream?.auth ?? null);
      headers["host"] = targetUrl.host;
      const headerLines = [`${req.method ?? "GET"} ${reqPath} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headerLines.push(`${k}: ${item}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      headerLines.push("", "");
      remoteSocket.write(headerLines.join("\r\n"));
      if (head.length > 0) remoteSocket.write(head);
      pipePair(clientSocket, remoteSocket);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取守卫代理监听端口");
  }

  return {
    url: `http://${listenHost}:${addr.port}`,
    async close() {
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      activeSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
