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
  sanitizePersonaDirName,
  validateBrowserUrl,
  validateRunId,
} from "../src/browser/ssrf.ts";
import { startGuardProxy } from "../browser-server/guard-proxy.mjs";
import { mergeStorageStates } from "../browser-server/storage-merge.mjs";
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
): Promise<{ statusCode: number; head: string }> {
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
        resolve({ statusCode, head });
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

test("mergeStorageStates 保留已有站点状态、按 (domain,path,name) 覆盖、合并 origins 并将 session cookie 长期化", () => {
  const nowSec = 1_700_000_000;
  const expectedPromoted = nowSec + 90 * 86_400;

  const existing = {
    cookies: [
      {
        name: "sid",
        value: "siteA-old",
        domain: ".a.example.com",
        path: "/",
        expires: nowSec + 3600,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
      {
        name: "shared",
        value: "from-A",
        domain: ".b.example.com",
        path: "/",
        expires: nowSec + 1000,
        httpOnly: false,
        secure: true,
        sameSite: "Lax" as const,
      },
      {
        name: "shared",
        value: "from-B-subpath",
        domain: ".b.example.com",
        path: "/sub",
        expires: nowSec + 1000,
        httpOnly: false,
        secure: true,
        sameSite: "Lax" as const,
      },
    ],
    origins: [
      {
        origin: "https://a.example.com",
        localStorage: [
          { name: "theme", value: "dark" },
          { name: "token", value: "a-secret" },
        ],
        indexedDB: [
          { name: "dbA", version: 1, stores: [] },
        ],
      },
    ],
  };

  const incoming = {
    cookies: [
      {
        name: "shared",
        value: "from-B-new",
        domain: ".b.example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "None" as const,
      },
      {
        name: "b_session",
        value: "sess-val",
        domain: ".b.example.com",
        path: "/app",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
    ],
    origins: [
      {
        origin: "https://a.example.com",
        localStorage: [{ name: "token", value: "a-refreshed" }],
        indexedDB: [{ name: "dbA2", version: 1, stores: [] }],
      },
      {
        origin: "https://b.example.com",
        localStorage: [{ name: "uid", value: "42" }],
        indexedDB: [{ name: "fbAuth", version: 1, stores: [] }],
      },
    ],
  };

  const merged = mergeStorageStates(existing, incoming, nowSec);

  // Inputs remain unmutated
  assert.equal(existing.cookies[1]?.value, "from-A");
  assert.equal(incoming.cookies[0]?.expires, -1);

  // Site A cookie preserved; (domain, path, name) matched cookie overwritten & promoted; subpath preserved
  assert.equal(merged.cookies.length, 4);
  const byKey = new Map(merged.cookies.map((c) => [`${c.domain}|${c.path}|${c.name}`, c]));
  assert.equal(byKey.get(".a.example.com|/|sid")?.value, "siteA-old");
  assert.equal(byKey.get(".b.example.com|/|shared")?.value, "from-B-new");
  assert.equal(byKey.get(".b.example.com|/|shared")?.expires, expectedPromoted);
  assert.equal(byKey.get(".b.example.com|/sub|shared")?.value, "from-B-subpath");
  assert.equal(byKey.get(".b.example.com|/app|b_session")?.expires, expectedPromoted);

  // Origins merged cleanly
  assert.equal(merged.origins.length, 2);
  const originA = merged.origins.find((o) => o.origin === "https://a.example.com");
  const originB = merged.origins.find((o) => o.origin === "https://b.example.com");
  assert.ok(originA && originB);
  assert.deepEqual(originA.localStorage, [
    { name: "theme", value: "dark" },
    { name: "token", value: "a-refreshed" },
  ]);
  assert.equal(originA.indexedDB?.length, 2);
  assert.deepEqual(originB.localStorage, [{ name: "uid", value: "42" }]);
  assert.equal(originB.indexedDB?.length, 1);
});

test("sanitizePersonaDirName 与 validateRunId 拦截路径穿越、分隔符与空串", () => {
  assert.equal(sanitizePersonaDirName("default"), "default");
  assert.equal(sanitizePersonaDirName("鱼缸"), "鱼缸");
  assert.equal(sanitizePersonaDirName("fish_01-prod"), "fish_01-prod");

  for (const bad of ["", "   ", ".", "..", "a..b", "a/b", "a\\b", ".hidden", "foo\0bar", "_shared", "_SHARED", " _Shared "]) {
    assert.throws(() => sanitizePersonaDirName(bad), `应当拒绝非法 persona: ${JSON.stringify(bad)}`);
  }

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
  // 历史多人格目录残留也一并清理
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
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
  }
});
