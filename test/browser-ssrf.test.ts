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
import { cleanupStaleSingletonLocks, createBrowserServer } from "../browser-server/server.mjs";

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
  const upstreamProxy = http.createServer((req, res) => {
    upstreamHttpHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`upstream:${req.url}`);
  });
  upstreamProxy.on("connect", (req, clientSocket, head) => {
    upstreamConnectHits += 1;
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

    // 7. Allowed public domain forwards to upstream proxy
    const okHttp = await sendProxyHttpRequest(guardPort, "http://example.com/hello");
    assert.equal(okHttp.statusCode, 200);
    assert.equal(okHttp.body, "upstream:http://example.com/hello");
    assert.equal(upstreamHttpHits, 1);

    const okConnect = await sendProxyConnect(guardPort, "example.com:443");
    assert.equal(okConnect.statusCode, 200);
    assert.equal(upstreamConnectHits, 1);
  } finally {
    await guard.close();
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
    await new Promise<void>((r) => dummyServer.close(() => r()));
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

  for (const bad of ["", "   ", ".", "..", "a..b", "a/b", "a\\b", ".hidden", "foo\0bar"]) {
    assert.throws(() => sanitizePersonaDirName(bad), `应当拒绝非法 persona: ${JSON.stringify(bad)}`);
  }

  assert.equal(validateRunId("run-12345678"), "run-12345678");
  assert.equal(validateRunId("a1b2c3d4-e5f6-7890"), "a1b2c3d4-e5f6-7890");
  for (const bad of ["", "short", "..", "run/123456", "run\\123456", "RUN-12345678", "a".repeat(65)]) {
    assert.throws(() => validateRunId(bad), `应当拒绝非法 runId: ${JSON.stringify(bad)}`);
  }
});

test("createBrowserServer 鉴权、20MB 上限、activeRunId 竞态拦截与 import-storage-state busy 保护", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-srv-test-"));
  const profilesDir = join(tmpDir, "profiles");
  const mediaDir = join(tmpDir, "media");
  const token = "super-secret-browser-token-12345";

  let releaseInFlight!: () => void;
  let shouldBlockGoto = true;
  const inFlightEntered = new Promise<void>((resolveEnter) => {
    // will be triggered inside fake goto
    (globalThis as Record<string, unknown>).__enterAction = resolveEnter;
  });

  const fakePage = {
    url: () => "https://example.com/",
    title: async () => "Example",
    goto: async () => {
      if (shouldBlockGoto) {
        shouldBlockGoto = false;
        const enter = (globalThis as Record<string, unknown>).__enterAction as (() => void) | undefined;
        enter?.();
        await new Promise<void>((r) => {
          releaseInFlight = r;
        });
      }
      return { status: () => 200 };
    },
    locator: () => ({
      ariaSnapshot: async () => '- heading "Example" [ref=e1]',
      innerText: async () => "Example body",
    }),
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    routeWebSocket: async () => {},
    on: () => {},
  };

  const fakeContext = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    route: async () => {},
    on: () => {},
    addCookies: async () => {},
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
  };

  const fakePlaywright = {
    chromium: {
      launchPersistentContext: async () => fakeContext,
    },
  };

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot: profilesDir,
    mediaRoot: mediaDir,
    playwright: fakePlaywright,
    guardLookup: ((_h: string, _o: unknown, cb: Function) =>
      cb(null, [{ address: "93.184.216.34", family: 4 }])) as unknown as typeof import("node:dns").lookup,
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    // 1. /health needs no token
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      activePersona: null,
      activeRunId: null,
    });

    // 2. Non-/health requires bearer token
    const unauthRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(unauthRes.status, 401);

    const badAuthRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({}),
    });
    assert.equal(badAuthRes.status, 401);

    // 3. 20MB JSON body limit
    const hugeRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: "{" + `"pad":"${"x".repeat(20 * 1024 * 1024 + 128)}"` + "}",
    });
    assert.equal(hugeRes.status, 413);

    // 4. Start an in-flight action, verify concurrent stale run -> 409 stale_run and import -> 409 busy
    const firstActionPromise = fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        runId: "run-active-1111",
        step: 1,
        action: "navigate",
        params: { url: "https://example.com/" },
      }),
    });

    await inFlightEntered;

    const staleRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        runId: "run-other-2222",
        step: 1,
        action: "snapshot",
        params: {},
      }),
    });
    assert.equal(staleRes.status, 409);
    const staleJson = (await staleRes.json()) as { error?: string };
    assert.equal(staleJson.error, "stale_run");

    const busyImportRes = await fetch(`${baseUrl}/profile/import-storage-state`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        storageState: { cookies: [], origins: [] },
      }),
    });
    assert.equal(busyImportRes.status, 409);
    const busyJson = (await busyImportRes.json()) as { error?: string };
    assert.equal(busyJson.error, "busy");

    releaseInFlight();
    const firstRes = await firstActionPromise;
    assert.equal(firstRes.status, 200);

    // 5. Idle import succeeds without returning cookie values
    const importRes = await fetch(`${baseUrl}/profile/import-storage-state`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        storageState: {
          cookies: [
            {
              name: "auth",
              value: "secret-cookie-value-must-not-appear",
              domain: ".example.com",
              path: "/",
              expires: -1,
              httpOnly: true,
              secure: true,
              sameSite: "Lax",
            },
          ],
          origins: [
            {
              origin: "https://example.com",
              localStorage: [{ name: "k", value: "secret-ls-value" }],
            },
          ],
        },
      }),
    });
    assert.equal(importRes.status, 200);
    const importText = await importRes.text();
    assert.equal(importText.includes("secret-cookie-value"), false);
    assert.equal(importText.includes("secret-ls-value"), false);
    const importJson = JSON.parse(importText) as {
      ok: boolean;
      persona: string;
      domains: string[];
      cookieCount: number;
      originCount: number;
    };
    assert.equal(importJson.ok, true);
    assert.equal(importJson.persona, "default");
    assert.deepEqual(importJson.domains, ["example.com"]);
    assert.equal(importJson.cookieCount, 1);
    assert.equal(importJson.originCount, 1);

    // 6. Verify temp merged files are cleaned and metadata contains no secret values
    const defaultProfileFiles = readdirSync(join(profilesDir, "default"));
    assert.equal(
      defaultProfileFiles.some((f) => f.startsWith(".yugang-import-")),
      false,
      "临时合并文件必须被删除",
    );
    assert.equal(defaultProfileFiles.includes(".yugang-storage-state.json"), false);
    const metaText = readFileSync(join(profilesDir, "default", ".yugang-profile-meta.json"), "utf8");
    assert.equal(metaText.includes("secret-cookie-value"), false);
    assert.equal(metaText.includes("secret-ls-value"), false);

    // 7. SSRF blocked in /session/action navigate
    const ssrfActionRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        runId: "run-active-1111",
        step: 2,
        action: "navigate",
        params: { url: "http://127.0.0.1:9333/" },
      }),
    });
    assert.equal(ssrfActionRes.status, 200);
    const ssrfActionJson = (await ssrfActionRes.json()) as { ok: boolean; error?: string };
    assert.equal(ssrfActionJson.ok, false);
    assert.match(ssrfActionJson.error ?? "", /^ssrf_blocked:/);

    // 8. /session/abort marks runId stale
    const abortRes = await fetch(`${baseUrl}/session/abort`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ runId: "run-active-1111" }),
    });
    assert.equal(abortRes.status, 200);
    assert.deepEqual(await abortRes.json(), { ok: true });

    const afterAbortRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        persona: "default",
        runId: "run-active-1111",
        step: 3,
        action: "snapshot",
        params: {},
      }),
    });
    assert.equal(afterAbortRes.status, 409);
    const afterAbortJson = (await afterAbortRes.json()) as { error?: string };
    assert.equal(afterAbortJson.error, "stale_run");
  } finally {
    delete (globalThis as Record<string, unknown>).__enterAction;
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cleanupStaleSingletonLocks 清理残留 SingletonLock/Socket/Cookie 含悬空软链，且支持 ref/selector/screenshot", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-lock-test-"));
  const profilesDir = join(tmpDir, "profiles");
  const mediaDir = join(tmpDir, "media");
  const personaDir = join(profilesDir, "鱼缸");
  mkdirSync(personaDir, { recursive: true });
  // 创建悬空软链模拟容器重启残留的 Chromium SingletonLock
  symlinkSync("dead-host-1234", join(personaDir, "SingletonLock"));
  writeFileSync(join(personaDir, "SingletonSocket"), "");
  writeFileSync(join(personaDir, "SingletonCookie"), "");

  cleanupStaleSingletonLocks(profilesDir);
  assert.equal(existsSync(join(personaDir, "SingletonLock")), false);
  assert.equal(existsSync(join(personaDir, "SingletonSocket")), false);
  assert.equal(existsSync(join(personaDir, "SingletonCookie")), false);

  const clickedSelectors: string[] = [];
  const fakePage = {
    url: () => "https://example.com/done",
    title: async () => "Done",
    locator: (sel: string) => ({
      ariaSnapshot: async () => '- button "Go" [ref=e7]',
      innerText: async () => "Done",
      click: async () => {
        clickedSelectors.push(sel);
      },
      first: () => ({
        click: async () => {
          clickedSelectors.push(`first:${sel}`);
        },
      }),
    }),
    screenshot: async ({ path }: { path: string }) => {
      writeFileSync(path, "fake-png");
    },
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    routeWebSocket: async () => {},
    on: () => {},
  };

  const fakeContext = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    route: async () => {},
    on: () => {},
    close: async () => {},
  };

  const token = "tok-ref-test-9999";
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot: profilesDir,
    mediaRoot: mediaDir,
    playwright: {
      chromium: { launchPersistentContext: async () => fakeContext },
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    const clickRefRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        persona: "鱼缸",
        runId: "run-ref-12345678",
        step: 1,
        action: "click",
        params: { ref: "e7" },
      }),
    });
    assert.equal(clickRefRes.status, 200);
    const clickRefJson = (await clickRefRes.json()) as { ok: boolean; snapshot?: string };
    assert.equal(clickRefJson.ok, true);
    assert.equal(clickRefJson.snapshot, '- button "Go" [ref=e7]');
    assert.deepEqual(clickedSelectors, ["aria-ref=e7"]);

    const clickSelRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        persona: "鱼缸",
        runId: "run-ref-12345678",
        step: 2,
        action: "click",
        params: { selector: "#submit" },
      }),
    });
    assert.equal(clickSelRes.status, 200);
    assert.deepEqual(clickedSelectors, ["aria-ref=e7", "first:#submit"]);

    const shotRes = await fetch(`${baseUrl}/session/action`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        persona: "鱼缸",
        runId: "run-ref-12345678",
        step: 3,
        action: "screenshot",
        params: {},
      }),
    });
    assert.equal(shotRes.status, 200);
    const shotJson = (await shotRes.json()) as { ok: boolean; screenshotRelPath?: string };
    assert.equal(shotJson.ok, true);
    assert.equal(shotJson.screenshotRelPath, "run-ref-12345678/step-03.png");
    assert.equal(existsSync(join(mediaDir, "run-ref-12345678", "step-03.png")), true);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
