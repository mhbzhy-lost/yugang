import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isBlockedHost,
  isBlockedIp,
  validateBrowserUrl,
  validateRunId,
} from "../src/browser/ssrf.ts";
import { isSingleLabelHostname, startGuardProxy } from "../browser-server/guard-proxy.mjs";
import { cleanupStaleSingletonLocks } from "../browser-server/server.mjs";

function listenHttp(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to get server port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function sendProxyHttpRequest(
  proxyPort: number,
  targetUrl: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: { Host: new URL(targetUrl).host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function sendProxyConnect(
  proxyPort: number,
  authority: string,
): Promise<{ statusCode: number; head: string; statusLine: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        const header = buf.slice(0, idx);
        const firstLine = header.split("\r\n")[0] ?? "";
        const match = /^HTTP\/\d\.\d\s+(\d+)/.exec(firstLine);
        const statusCode = match ? Number(match[1]) : 0;
        const head = buf.slice(idx + 4);
        socket.destroy();
        resolve({ statusCode, head, statusLine: firstLine });
      }
    });
    socket.on("error", reject);
  });
}

test("validateBrowserUrl 放行合法公网 HTTP(S) 并拦截非 HTTP 协议、内网主机名与私有/保留 IP", () => {
  const okHttps = validateBrowserUrl("https://example.com/path?a=1");
  assert.equal(okHttps.ok, true);

  const okHttp = validateBrowserUrl("http://example.com:8080/");
  assert.equal(okHttp.ok, true);

  const okIpv6Public = validateBrowserUrl("https://[2606:4700:4700::1111]/");
  assert.equal(okIpv6Public.ok, true);

  const okIpv4Boundary = validateBrowserUrl("http://172.32.0.1/");
  assert.equal(okIpv4Boundary.ok, true);

  const blockedUrls = [
    "",
    "   ",
    "not-a-url",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "chrome://settings",
    "view-source:https://example.com",
    "ftp://example.com/a",
    "ws://example.com/ws",
    "about:blank",
    "http://user:pass@example.com/",
    "http://localhost/",
    "http://localhost./",
    "http://LOCALHOST:3000/",
    "http://sub.localhost/",
    "http://host.docker.internal:7897/",
    "http://host.containers.internal/",
    "http://gateway.docker.internal/",
    "http://fish:3000/",
    "http://yugang-fish:3000/",
    "http://sixty/",
    "http://yugang-60s/",
    // dailyhot 新闻聚合侧车（compose-dailyhot.test.ts 锁死 BLOCKED_HOSTNAMES 的显式条目；此处为行为回归锁）
    "http://dailyhot:6688/",
    "http://yugang-dailyhot:6688/",
    "http://cliproxyapi:8317/",
    "http://yugang-cliproxyapi:8317/",
    "http://sandbox:8090/",
    "http://yugang-sandbox:8090/",
    "http://browser:9333/",
    "http://yugang-browser:9333/",
    "http://napcat:3000/",
    "http://printer.local/",
    "http://metadata.internal/",
    "http://127.0.0.1/",
    "http://127.0.1.1:8080/",
    "http://0.0.0.0/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://224.0.0.1/",
    "http://255.255.255.255/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fd12:3456:789a::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::ffff:7f00:1]/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://127.1/",
  ];

  for (const raw of blockedUrls) {
    const res = validateBrowserUrl(raw);
    assert.equal(res.ok, false, `应当拦截 URL: ${raw}`);
  }
});

test("isBlockedIp 与 isBlockedHost 直接校验边界 IP 与域名", () => {
  assert.equal(isBlockedIp("8.8.8.8"), false);
  assert.equal(isBlockedIp("1.1.1.1"), false);
  assert.equal(isBlockedIp("2606:4700:4700::1111"), false);
  assert.equal(isBlockedIp("127.0.0.1"), true);
  assert.equal(isBlockedIp("0.0.0.0"), true);
  assert.equal(isBlockedIp("10.20.30.40"), true);
  assert.equal(isBlockedIp("172.16.0.1"), true);
  assert.equal(isBlockedIp("192.168.0.1"), true);
  assert.equal(isBlockedIp("169.254.169.254"), true);
  assert.equal(isBlockedIp("::1"), true);
  assert.equal(isBlockedIp("fe80::1%eth0"), true);
  assert.equal(isBlockedIp("fc00::1"), true);
  assert.equal(isBlockedIp("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedIp("0x7f000001"), true);
  assert.equal(isBlockedIp("2130706433"), true);

  assert.equal(isBlockedHost("example.com"), false);
  assert.equal(isBlockedHost("localhost."), true);
  assert.equal(isBlockedHost("a.b.localhost"), true);
  assert.equal(isBlockedHost("cliproxyapi"), true);
  assert.equal(isBlockedHost("0x7f000001"), true);
});

test("startGuardProxy 拦截 DNS 重绑定到 127.0.0.1 的 HTTP 与 CONNECT 请求，并正确转发公网请求到上游代理", async () => {
  let dummyHits = 0;
  const dummyServer = http.createServer((_req, res) => {
    dummyHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("secret-internal-data");
  });
  const dummyPort = await listenHttp(dummyServer);

  let upstreamHttpHits = 0;
  let upstreamConnectHits = 0;
  let lastUpstreamHttpHost = "";
  let lastUpstreamConnectTarget = "";
  const upstreamProxy = http.createServer((req, res) => {
    upstreamHttpHits += 1;
    lastUpstreamHttpHost = String(req.headers.host ?? "");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`upstream:${req.url}`);
  });
  upstreamProxy.on("connect", (req, clientSocket, head) => {
    upstreamConnectHits += 1;
    lastUpstreamConnectTarget = String(req.url ?? "");
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) clientSocket.write(head);
    clientSocket.end();
  });
  const upstreamPort = await listenHttp(upstreamProxy);

  const mockLookup = ((hostname: string, _opts: unknown, cb: Function) => {
    if (hostname === "evil.nip.io") {
      cb(null, [{ address: "127.0.0.1", family: 4 }]);
      return;
    }
    if (hostname === "evil6.nip.io") {
      cb(null, [{ address: "::ffff:127.0.0.1", family: 6 }]);
      return;
    }
    if (hostname === "example.com") {
      cb(null, [{ address: "93.184.216.34", family: 4 }]);
      return;
    }
    cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
  }) as unknown as typeof import("node:dns").lookup;

  const guard = await startGuardProxy({
    upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
    lookup: mockLookup,
  });

  try {
    const guardPort = Number(new URL(guard.url).port);

    // 1. HTTP proxy to DNS-rebound evil.nip.io -> 403
    const httpEvil = await sendProxyHttpRequest(guardPort, `http://evil.nip.io:${dummyPort}/secret`);
    assert.equal(httpEvil.statusCode, 403);

    // 2. HTTP proxy to 127.0.0.1 -> 403
    const httpLoopback = await sendProxyHttpRequest(guardPort, `http://127.0.0.1:${dummyPort}/secret`);
    assert.equal(httpLoopback.statusCode, 403);

    // 3. HTTP proxy to internal hostname cliproxyapi -> 403
    const httpInternal = await sendProxyHttpRequest(guardPort, "http://cliproxyapi:8317/v1/models");
    assert.equal(httpInternal.statusCode, 403);

    // 4. CONNECT tunnel to DNS-rebound evil.nip.io -> 403
    const connectEvil = await sendProxyConnect(guardPort, `evil.nip.io:${dummyPort}`);
    assert.equal(connectEvil.statusCode, 403);

    // 5. CONNECT tunnel to IPv4-mapped IPv6 evil6.nip.io -> 403
    const connectEvil6 = await sendProxyConnect(guardPort, `evil6.nip.io:${dummyPort}`);
    assert.equal(connectEvil6.statusCode, 403);

    // 6. CONNECT tunnel to 127.0.0.1 -> 403
    const connectLoopback = await sendProxyConnect(guardPort, `127.0.0.1:${dummyPort}`);
    assert.equal(connectLoopback.statusCode, 403);

    assert.equal(dummyHits, 0, "内网 dummy server 不得收到任何请求");
    assert.equal(upstreamHttpHits, 0);
    assert.equal(upstreamConnectHits, 0);

    // 7. Allowed public domain forwards original hostname to upstream proxy (letting upstream do remote DNS & routing)
    const okHttp = await sendProxyHttpRequest(guardPort, "http://example.com/hello");
    assert.equal(okHttp.statusCode, 200);
    assert.equal(okHttp.body, "upstream:http://example.com/hello");
    assert.equal(lastUpstreamHttpHost, "example.com");
    assert.equal(upstreamHttpHits, 1);

    const okConnect = await sendProxyConnect(guardPort, "example.com:443");
    assert.equal(okConnect.statusCode, 200);
    assert.equal(lastUpstreamConnectTarget, "example.com:443");
    assert.equal(upstreamConnectHits, 1);
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
    await new Promise<void>((r) => dummyServer.close(() => r()));
  }
});

test("startGuardProxy 拒绝 https 上游与非明文 HTTP/Upgrade 目标，且异步断连/建连后错误不崩溃或回写 502", async () => {
  // 1. 启动期拒绝 https: 上游代理
  await assert.rejects(
    () => startGuardProxy({ upstreamProxyUrl: "https://proxy.example.com:8443" }),
    /不支持的上游代理协议|http/,
  );

  let releaseLookup!: () => void;
  const lookupStarted = new Promise<void>((r) => {
    (globalThis as Record<string, unknown>).__lookupStarted = r;
  });
  let upstreamSocketOnConnect: net.Socket | null = null;
  let upgradeUrls: string[] = [];
  let upgradeHosts: string[] = [];

  const upstreamProxy = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  upstreamProxy.on("connect", (_req, clientSocket) => {
    upstreamSocketOnConnect = clientSocket;
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.write("HELLO");
  });
  upstreamProxy.on("upgrade", (req, clientSocket) => {
    upgradeUrls.push(String(req.url ?? ""));
    upgradeHosts.push(String(req.headers.host ?? ""));
    clientSocket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    clientSocket.end();
  });
  const upstreamPort = await listenHttp(upstreamProxy);

  const guard = await startGuardProxy({
    upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
    lookup: ((hostname: string, _opts: unknown, cb: Function) => {
      if (hostname === "slow.example.com") {
        const notify = (globalThis as Record<string, unknown>).__lookupStarted as (() => void) | undefined;
        notify?.();
        new Promise<void>((r) => {
          releaseLookup = r;
        }).then(() => cb(null, [{ address: "93.184.216.34", family: 4 }]));
        return;
      }
      if (hostname === "example.com") {
        cb(null, [{ address: "93.184.216.34", family: 4 }]);
        return;
      }
      cb(new Error("ENOTFOUND"));
    }) as unknown as typeof import("node:dns").lookup,
  });

  try {
    const guardPort = Number(new URL(guard.url).port);

    // 2. HTTP 与 Upgrade 拒绝 https:// / wss:// 明文目标
    const httpsViaHttp = await sendProxyHttpRequest(guardPort, "https://example.com/secret");
    assert.equal(httpsViaHttp.statusCode, 403);

    const wssUpgradeStatus = await new Promise<number>((resolve, reject) => {
      const sock = net.connect(guardPort, "127.0.0.1", () => {
        sock.write(
          "GET wss://example.com/ws HTTP/1.1\r\nHost: example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        );
      });
      let buf = "";
      sock.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          const m = /^HTTP\/\d\.\d\s+(\d+)/.exec(buf);
          sock.destroy();
          resolve(m ? Number(m[1]) : 0);
        }
      });
      sock.on("error", reject);
    });
    assert.equal(wssUpgradeStatus, 403);

    // 3. ws:// Upgrade 在 upstream 模式下保留原始域名与 Host 供上游代理路由
    const wsUpgradeStatus = await new Promise<number>((resolve, reject) => {
      const sock = net.connect(guardPort, "127.0.0.1", () => {
        sock.write(
          "GET ws://example.com/chat HTTP/1.1\r\nHost: example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        );
      });
      let buf = "";
      sock.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          const m = /^HTTP\/\d\.\d\s+(\d+)/.exec(buf);
          sock.destroy();
          resolve(m ? Number(m[1]) : 0);
        }
      });
      sock.on("error", reject);
    });
    assert.equal(wsUpgradeStatus, 101);
    assert.equal(upgradeUrls[0], "ws://example.com/chat");
    assert.equal(upgradeHosts[0], "example.com");

    // 4. CONNECT 异步 DNS 期间客户端强行 reset (RST) 不崩溃
    await new Promise<void>((resolve) => {
      const sock = net.connect(guardPort, "127.0.0.1", () => {
        sock.write("CONNECT slow.example.com:443 HTTP/1.1\r\nHost: slow.example.com:443\r\n\r\n");
      });
      lookupStarted.then(() => {
        sock.resetAndDestroy();
        setTimeout(() => {
          releaseLookup?.();
          resolve();
        }, 30);
      });
    });

    // 5. CONNECT 建连成功后，上游强制 reset 销毁连接，不得向已建连隧道再写 HTTP/1.1 502 Bad Gateway
    const tunnelAfterReset = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(guardPort, "127.0.0.1", () => {
        sock.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
      });
      let received = "";
      let triggered = false;
      sock.on("data", (chunk: Buffer) => {
        received += chunk.toString("utf8");
        if (!triggered && received.includes("HELLO")) {
          triggered = true;
          upstreamSocketOnConnect?.resetAndDestroy();
        }
      });
      sock.on("close", () => resolve(received));
      sock.on("error", () => resolve(received));
      setTimeout(() => reject(new Error("timeout waiting tunnel close")), 3000);
    });
    assert.ok(tunnelAfterReset.includes("200 Connection Established"));
    assert.ok(tunnelAfterReset.includes("HELLO"));
    assert.equal(tunnelAfterReset.includes("502 Bad Gateway"), false, "建连后不得回写 502");
  } finally {
    delete (globalThis as Record<string, unknown>).__lookupStarted;
    await guard.close();
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
  }
});

test("validateRunId 拦截路径穿越、分隔符与空串", () => {
  assert.equal(validateRunId("run-12345678"), "run-12345678");
  assert.equal(validateRunId("a1b2c3d4-e5f6-7890"), "a1b2c3d4-e5f6-7890");
  for (const bad of ["", "short", "..", "run/123456", "run\\123456", "RUN-12345678", "a".repeat(65)]) {
    assert.throws(() => validateRunId(bad), `应当拒绝非法 runId: ${JSON.stringify(bad)}`);
  }
});

test("cleanupStaleSingletonLocks 递归清理残留 SingletonLock/Socket/Cookie（含悬空软链）并保留真实 profile 文件", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-lock-test-"));
  const profilesDir = join(tmpDir, "profiles");
  const defaultDir = join(profilesDir, "default");
  mkdirSync(defaultDir, { recursive: true });
  // 创建悬空软链模拟容器重启残留的 Chromium SingletonLock
  symlinkSync("dead-host-1234", join(defaultDir, "SingletonLock"));
  writeFileSync(join(defaultDir, "SingletonSocket"), "");
  writeFileSync(join(defaultDir, "SingletonCookie"), "");
  writeFileSync(join(defaultDir, "storage-state.json"), "{}");
  // 旧架构遗留的多人格目录残留也一并清理锁文件（不删真实 profile 内容）
  const legacyDir = join(profilesDir, "鱼缸");
  mkdirSync(legacyDir, { recursive: true });
  symlinkSync("dead-host-5678", join(legacyDir, "SingletonLock"));
  writeFileSync(join(legacyDir, "Preferences"), "{}");

  const removed = cleanupStaleSingletonLocks(profilesDir);
  assert.equal(removed, 4);
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    assert.equal(existsSync(join(defaultDir, f)), false, `${f} 应被清理`);
  }
  assert.equal(existsSync(join(legacyDir, "SingletonLock")), false);
  assert.equal(existsSync(join(defaultDir, "storage-state.json")), true, "真实登录态不得误删");
  assert.equal(existsSync(join(legacyDir, "Preferences")), true);
  assert.equal(cleanupStaleSingletonLocks(join(tmpDir, "nonexistent")), 0);
});


test("startGuardProxy 上游代理模式兼容境内 DNS 污染（2001::1 / Fake-IP）并保留原始域名，仍硬拦截字面保留 IP 与内网重绑定", async () => {
  const connectTargets: string[] = [];
  const upstreamProxy = http.createServer((_req, res) => res.end("ok"));
  upstreamProxy.on("connect", (req, clientSocket) => {
    connectTargets.push(String(req.url ?? ""));
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.end();
  });
  const upstreamPort = await listenHttp(upstreamProxy);

  const guard = await startGuardProxy({
    upstreamProxyUrl: `http://127.0.0.1:${upstreamPort}`,
    lookup: ((host: string, _opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
      if (host === "www.reddit.com") {
        cb(null, [
          { address: "104.244.42.197", family: 4 },
          { address: "2001::1", family: 6 },
        ]);
        return;
      }
      if (host === "fakeip.example.com") {
        cb(null, [{ address: "198.18.0.5", family: 4 }]);
        return;
      }
      if (host === "rebind.example.com") {
        cb(null, [{ address: "127.0.0.1", family: 4 }]);
        return;
      }
      cb(new Error("ENOTFOUND"));
    }) as typeof import("node:dns").lookup,
  });

  try {
    const guardPort = Number(new URL(guard.url).port);

    // 境内 DNS 污染（含 2001::1 Teredo）与 Clash Fake-IP（198.18.0.5）均放行并保留原始域名给上游代理
    const reddit = await sendProxyConnect(guardPort, "www.reddit.com:443");
    assert.equal(reddit.statusCode, 200);
    const fakeip = await sendProxyConnect(guardPort, "fakeip.example.com:443");
    assert.equal(fakeip.statusCode, 200);
    const nxdomain = await sendProxyConnect(guardPort, "remote-only.example.com:443");
    assert.equal(nxdomain.statusCode, 200);
    assert.deepEqual(connectTargets, [
      "www.reddit.com:443",
      "fakeip.example.com:443",
      "remote-only.example.com:443",
    ]);

    // 字面保留 IP 与内网重绑定依然硬拦截 403
    assert.equal((await sendProxyConnect(guardPort, "[2001::1]:443")).statusCode, 403);
    assert.equal((await sendProxyConnect(guardPort, "198.18.0.5:443")).statusCode, 403);
    assert.equal((await sendProxyConnect(guardPort, "rebind.example.com:443")).statusCode, 403);
    assert.equal((await sendProxyConnect(guardPort, "host.docker.internal:7897")).statusCode, 403);
    // 公网 IPv6 字面量不含点号，不得被「单标签主机名」误判；解析交给上游
    const ipv6Literal = await sendProxyConnect(guardPort, "[2606:4700:4700::1111]:443");
    assert.equal(ipv6Literal.statusCode, 200);
    assert.equal(connectTargets.at(-1), "[2606:4700:4700::1111]:443");
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
  }
});

/** 所有域名都解析失败的 lookup 桩：模拟容器 DNS 不可用 / NXDOMAIN。 */
const failingLookup = ((_host: string, _opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
  cb(new Error("ENOTFOUND"));
}) as typeof import("node:dns").lookup;

/** 所有域名都解析到同一公网 IPv4 的 lookup 桩（用于证明单标签主机名根本没走到 DNS）。 */
const publicLookup = ((_host: string, _opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
  cb(null, [{ address: "93.184.216.34", family: 4 }]);
}) as typeof import("node:dns").lookup;

/** 最小上游代理桩：HTTP 直接 200，CONNECT 回 200 后立即关连接。 */
async function listenUpstreamStub(connectTargets: string[] = []): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => res.end("ok"));
  server.on("connect", (req, clientSocket) => {
    connectTargets.push(String(req.url ?? ""));
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.end();
  });
  return { server, port: await listenHttp(server) };
}

test("isSingleLabelHostname：无点号且非 IP 字面量的主机名才算单标签（IPv6 字面量与带 zone 的链路本地地址均排除）", () => {
  for (const single of ["cliproxyapi", "sixty", "dailyhot", "browser", "sandbox", "fish", "localhost", "host"]) {
    assert.equal(isSingleLabelHostname(single), true, `${single} 应判为单标签`);
  }
  for (const notSingle of [
    "example.com",
    "a.b",
    "127.0.0.1",
    "0.1.2.3",
    "::1",
    "2606:4700:4700::1111",
    "::ffff:127.0.0.1",
    "fe80::1%eth0",
  ]) {
    assert.equal(isSingleLabelHostname(notSingle), false, `${notSingle} 不得判为单标签`);
  }
});

test("startGuardProxy 无上游代理模式：单标签内网服务名（cliproxyapi / sixty / dailyhot / browser）HTTP 与 CONNECT 一律 403，且绝不触发 DNS 解析", async () => {
  const lookedUp: string[] = [];
  const guard = await startGuardProxy({
    lookup: ((host: string, opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
      lookedUp.push(host);
      (publicLookup as (h: string, o: unknown, c: (e: Error | null, r?: unknown) => void) => void)(host, opts, cb);
    }) as typeof import("node:dns").lookup,
  });
  try {
    const port = Number(new URL(guard.url).port);
    for (const name of ["cliproxyapi", "sixty", "dailyhot", "browser", "sandbox", "host"]) {
      const viaHttp = await sendProxyHttpRequest(port, `http://${name}:8317/`);
      assert.equal(viaHttp.statusCode, 403, `${name} HTTP 必须 403`);
      assert.equal(viaHttp.body, '{"ok":false,"error":"blocked_host"}');
      const viaConnect = await sendProxyConnect(port, `${name}:8317`);
      assert.equal(viaConnect.statusCode, 403, `${name} CONNECT 必须 403`);
      assert.equal(viaConnect.statusLine, "HTTP/1.1 403 blocked_host");
    }
    // 大小写与尾点变体同样视作单标签（主机名先小写化并剥尾点）
    assert.equal((await sendProxyConnect(port, "CliproxyAPI.:8317")).statusCode, 403);
    assert.equal((await sendProxyConnect(port, "SIXTY:4399")).statusCode, 403);
    // 无上游模式下任何公网域名都会触发真实直连，故这里只断言单标签分支：全程不得有一次 DNS 查询
    assert.deepEqual(lookedUp, [], "单标签主机名必须在 DNS 解析之前就被拒绝（不泄露内网服务名到解析器）");
  } finally {
    await guard.close();
  }
});

test("startGuardProxy 无上游代理模式 dns_lookup_failed 仍 502 fail-closed，且不再静默：输出结构化审计日志", async () => {
  const events: Array<Record<string, unknown>> = [];
  const guard = await startGuardProxy({ lookup: failingLookup, audit: (e) => events.push(e) });
  try {
    const port = Number(new URL(guard.url).port);
    const res = await sendProxyHttpRequest(port, "http://nx.example.com/");
    assert.equal(res.statusCode, 502);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "dns_lookup_failed" });
    const connect = await sendProxyConnect(port, "nx.example.com:443");
    assert.equal(connect.statusCode, 502);
    assert.equal(connect.statusLine, "HTTP/1.1 502 dns_lookup_failed");
    assert.equal(events.length, 2);
    for (const e of events) {
      assert.equal(e.event, "guard_proxy_dns_lookup_failed");
      assert.equal(e.level, "warn");
      assert.equal(e.mode, "direct");
      assert.equal(e.host, "nx.example.com");
      assert.equal(e.decision, "blocked");
      assert.equal(typeof e.ts, "string");
      assert.ok(Number.isFinite(Date.parse(String(e.ts))), "ts 必须是 ISO 时间戳");
    }
  } finally {
    await guard.close();
  }
});

test("startGuardProxy 上游代理模式 dns_lookup_failed：放行但计次并输出结构化审计日志，滑动窗口达到上限后 403 fail-closed，窗口滑过后恢复", async () => {
  const connectTargets: string[] = [];
  const upstream = await listenUpstreamStub(connectTargets);
  const events: Array<Record<string, unknown>> = [];
  let nowMs = 1_700_000_000_000;
  const guard = await startGuardProxy({
    upstreamProxyUrl: `http://127.0.0.1:${upstream.port}`,
    lookup: failingLookup,
    audit: (e) => events.push(e),
    dnsFailureLimit: 5,
    dnsFailureWindowMs: 60_000,
    now: () => nowMs,
  });
  try {
    const port = Number(new URL(guard.url).port);
    for (let i = 1; i <= 4; i++) {
      const res = await sendProxyConnect(port, `nx${i}.example.com:443`);
      assert.equal(res.statusCode, 200, `窗口内第 ${i} 次解析失败应放行给上游`);
      nowMs += 1_000;
    }
    // 第 5 次（= dnsFailureLimit）起 fail-closed 403，且不再把域名透传给上游
    const fifth = await sendProxyConnect(port, "nx5.example.com:443");
    assert.equal(fifth.statusCode, 403);
    assert.equal(fifth.statusLine, "HTTP/1.1 403 dns_failure_rate_limited");
    assert.equal((await sendProxyConnect(port, "nx6.example.com:443")).statusCode, 403);
    assert.equal((await sendProxyHttpRequest(port, "http://nx7.example.com/")).statusCode, 403);
    assert.deepEqual(connectTargets, ["nx1.example.com:443", "nx2.example.com:443", "nx3.example.com:443", "nx4.example.com:443"]);

    // 整窗滑出后恢复放行（护栏是滑动窗口计数而非永久熔断）
    nowMs += 60_001;
    assert.equal((await sendProxyConnect(port, "nx8.example.com:443")).statusCode, 200);

    assert.equal(events.length, 8);
    assert.deepEqual(
      events.map((e) => e.decision),
      ["allowed", "allowed", "allowed", "allowed", "rate_limited", "rate_limited", "rate_limited", "allowed"],
    );
    assert.deepEqual(
      events.map((e) => e.count),
      [1, 2, 3, 4, 5, 6, 7, 1],
    );
    for (const e of events) {
      assert.equal(e.event, "guard_proxy_dns_lookup_failed");
      assert.equal(e.level, "warn");
      assert.equal(e.mode, "upstream");
      assert.equal(e.limit, 5);
      assert.equal(e.windowMs, 60_000);
      assert.equal(typeof e.host, "string");
      assert.ok(Number.isFinite(Date.parse(String(e.ts))));
      // 结构化：可 JSON 往返
      assert.deepEqual(JSON.parse(JSON.stringify(e)), e);
    }
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
});

test("startGuardProxy 上游代理模式严格模式（strictDnsFailure）：dns_lookup_failed 首次即 403 fail-closed，不透传上游", async () => {
  const connectTargets: string[] = [];
  const upstream = await listenUpstreamStub(connectTargets);
  const events: Array<Record<string, unknown>> = [];
  const guard = await startGuardProxy({
    upstreamProxyUrl: `http://127.0.0.1:${upstream.port}`,
    lookup: failingLookup,
    audit: (e) => events.push(e),
    strictDnsFailure: true,
  });
  try {
    const port = Number(new URL(guard.url).port);
    const res = await sendProxyConnect(port, "strict.example.com:443");
    assert.equal(res.statusCode, 403);
    assert.equal(res.statusLine, "HTTP/1.1 403 dns_lookup_failed");
    assert.equal((await sendProxyHttpRequest(port, "http://strict.example.com/")).statusCode, 403);
    assert.deepEqual(connectTargets, [], "严格模式下解析失败的域名绝不能交给上游");
    assert.deepEqual(
      events.map((e) => e.decision),
      ["strict", "strict"],
    );
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
});

test("startGuardProxy 默认审计出口为 console.warn 单行 JSON（容器日志可 grep guard_proxy_dns_lookup_failed）", async () => {
  const upstream = await listenUpstreamStub();
  const warned: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...parts: unknown[]) => {
    warned.push(parts.map((p) => String(p)).join(" "));
  };
  try {
    const guard = await startGuardProxy({
      upstreamProxyUrl: `http://127.0.0.1:${upstream.port}`,
      lookup: failingLookup,
    });
    try {
      const port = Number(new URL(guard.url).port);
      assert.equal((await sendProxyConnect(port, "default-sink.example.com:443")).statusCode, 200);
    } finally {
      await guard.close();
    }
  } finally {
    console.warn = originalWarn;
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
  assert.equal(warned.length, 1);
  const parsed = JSON.parse(warned[0]!) as Record<string, unknown>;
  assert.equal(parsed.event, "guard_proxy_dns_lookup_failed");
  assert.equal(parsed.mode, "upstream");
  assert.equal(parsed.decision, "allowed");
  assert.equal(parsed.host, "default-sink.example.com");
});
