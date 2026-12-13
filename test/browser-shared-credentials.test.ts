import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHARED_PROFILE_NAME,
  RESERVED_PERSONA_NAMES,
  sanitizePersonaDirName,
  normalizeDomainRule,
  domainMatches,
} from "../src/browser/ssrf.ts";
import {
  filterStorageStateByDomains,
  excludeDomainsFromStorageState,
  findMatchingDomainsInState,
} from "../browser-server/storage-merge.mjs";
import { createBrowserServer } from "../browser-server/server.mjs";
import {
  listProfilesInContainer,
  revokeSharedDomainInContainer,
} from "../src/browser/login-sync.ts";

test("sanitizePersonaDirName：大小写折叠拒绝保留名 _shared", () => {
  assert.equal(SHARED_PROFILE_NAME, "_shared");
  assert.equal(RESERVED_PERSONA_NAMES.has("_shared"), true);
  for (const bad of ["_shared", "_SHARED", " _Shared "]) {
    assert.throws(() => sanitizePersonaDirName(bad), /保留|非法/);
  }
  assert.equal(sanitizePersonaDirName("默认"), "默认");
});

test("normalizeDomainRule 与 domainMatches：精确域/子域边界匹配", () => {
  assert.equal(normalizeDomainRule(" .Example.COM. "), "example.com");
  assert.equal(normalizeDomainRule("sub.a-b.example.org"), "sub.a-b.example.org");
  assert.equal(domainMatches(".api.github.com", "github.com"), true);
  assert.equal(domainMatches("github.com", "github.com"), true);
  assert.equal(domainMatches("GITHUB.COM", ".github.com"), true);
  assert.equal(domainMatches("notgithub.com", "github.com"), false);
  assert.equal(domainMatches("github.com", "api.github.com"), false);
  for (const bad of ["", "   ", "https://a.com", "a.com/path", "*.a.com", "a.com:443", "a..b.com", "-a.com", "a-.com", "a.com?x=1", "a.com#top"]) {
    assert.throws(() => normalizeDomainRule(bad), `应当拒绝非法域名规则: ${JSON.stringify(bad)}`);
  }
});

test("filterStorageStateByDomains / excludeDomainsFromStorageState / findMatchingDomainsInState", () => {
  const state = {
    cookies: [
      { name: "gh_sess", value: "s1", domain: ".github.com", path: "/" },
      { name: "api_tok", value: "s2", domain: "api.github.com", path: "/v1" },
      { name: "other", value: "s3", domain: "notgithub.com", path: "/" },
      { name: "priv", value: "s4", domain: ".app.example.com", path: "/" },
      { name: "pub", value: "s5", domain: ".example.com", path: "/app" },
    ],
    origins: [
      {
        origin: "https://github.com",
        localStorage: [{ name: "k", value: "v1" }],
      },
      {
        origin: "https://notgithub.com",
        localStorage: [{ name: "k", value: "v2" }],
      },
      {
        origin: "https://app.example.com",
        localStorage: [{ name: "k", value: "v3" }],
        indexedDB: [{ name: "db1", version: 1, stores: [] }],
      },
      {
        origin: "https://www.example.com",
        localStorage: [{ name: "k", value: "v4" }],
      },
      {
        origin: "not-a-valid-origin",
        localStorage: [],
      },
    ],
  };
  const snapshot = JSON.stringify(state);

  // 1) filterStorageStateByDomains 仅留命中域名及其子域，不修改入参
  const filtered = filterStorageStateByDomains(state, ["github.com"]);
  assert.deepEqual(
    filtered.cookies.map((c: { name: string; domain: string }) => [c.name, c.domain]),
    [
      ["gh_sess", ".github.com"],
      ["api_tok", "api.github.com"],
    ],
  );
  assert.deepEqual(
    filtered.origins.map((o: { origin: string }) => o.origin),
    ["https://github.com"],
  );
  assert.equal(JSON.stringify(state), snapshot);

  // 2) excludeDomainsFromStorageState：剔除 privateDomains 命中项（含子域），保留非私有公共项原样字段
  const excluded = excludeDomainsFromStorageState(state, ["app.example.com", "notgithub.com"]);
  assert.deepEqual(
    excluded.cookies.map((c: { name: string; domain: string; path: string }) => [c.name, c.domain, c.path]),
    [
      ["gh_sess", ".github.com", "/"],
      ["api_tok", "api.github.com", "/v1"],
      ["pub", ".example.com", "/app"],
    ],
  );
  assert.deepEqual(
    excluded.origins.map((o: { origin: string }) => o.origin),
    ["https://github.com", "https://www.example.com"],
  );
  assert.equal(JSON.stringify(state), snapshot);

  // 3) findMatchingDomainsInState：revoking example.com 时跳过 privateDomains 中的 app.example.com，仅返回非私有 Cookie（保留前导点 domain）与 Origin
  const toClear = findMatchingDomainsInState(state, ["example.com"], ["app.example.com"]);
  assert.deepEqual(
    toClear.cookies.map((c: { name: string; domain: string; path: string }) => [c.name, c.domain, c.path]),
    [["pub", ".example.com", "/app"]],
  );
  assert.deepEqual(toClear.origins, ["https://www.example.com"]);
  assert.equal(JSON.stringify(state), snapshot);
});

interface MockCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
}

interface MockOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
  indexedDB?: Array<{ name: string; version?: number; stores?: unknown[] }>;
}

interface ProfileStore {
  cookies: MockCookie[];
  origins: Map<string, MockOrigin>;
}

function createMemoryPlaywrightStub(opts?: {
  onBeforeNavigate?: (url: string) => Promise<void> | void;
  shouldFailSharedLaunch?: () => boolean;
  shouldFailStorageState?: (dir: string) => boolean;
}) {
  const stores = new Map<string, ProfileStore>();
  const launchCounts = new Map<string, number>();
  const clearCookieCalls: Array<{ dir: string; filter: unknown }> = [];
  const activeContexts = new Set<{ dir: string; closed: boolean }>();
  const leakedRoutes: Array<{ dir: string; count: number }> = [];
  const primaryPageNavigations = new Map<string, string[]>();
  const openScratchPages: Array<{ dir: string; closed: boolean }> = [];

  function getStore(dir: string): ProfileStore {
    let s = stores.get(dir);
    if (!s) {
      s = { cookies: [], origins: new Map() };
      stores.set(dir, s);
    }
    return s;
  }

  function dirNameOf(dir: string): string {
    const parts = dir.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? dir;
  }

  const playwright = {
    chromium: {
      async launchPersistentContext(userDataDir: string) {
        const key = dirNameOf(userDataDir);
        launchCounts.set(key, (launchCounts.get(key) ?? 0) + 1);
        if (key === SHARED_PROFILE_NAME && opts?.shouldFailSharedLaunch?.()) {
          throw new Error("simulated_shared_launch_failure");
        }

        const store = getStore(userDataDir);
        const tracker = { dir: key, closed: false };
        activeContexts.add(tracker);

        const routeHandlers: Array<{ pattern: unknown; handler: unknown }> = [];
        const pages: Array<{
          url: () => string;
          isClosed: () => boolean;
          goto: (url: string) => Promise<{ status: () => number }>;
          title: () => Promise<string>;
          content: () => Promise<string>;
          locator: () => { ariaSnapshot: () => Promise<string>; innerText: () => Promise<string> };
          setDefaultTimeout: () => void;
          setDefaultNavigationTimeout: () => void;
          routeWebSocket: () => Promise<void>;
          evaluate: (fn: unknown, arg?: unknown) => Promise<unknown>;
          on: () => void;
          close: () => Promise<void>;
        }> = [];

        function makePage(isPrimary: boolean) {
          let currentUrl = "about:blank";
          let pageClosed = false;
          const scratchTracker = isPrimary ? null : { dir: key, closed: false };
          if (scratchTracker) openScratchPages.push(scratchTracker);

          const p = {
            url: () => currentUrl,
            isClosed: () => pageClosed,
            async goto(url: string) {
              if (isPrimary) {
                const navs = primaryPageNavigations.get(key) ?? [];
                navs.push(url);
                primaryPageNavigations.set(key, navs);
              }
              if (url !== "about:blank" && opts?.onBeforeNavigate) {
                await opts.onBeforeNavigate(url);
              }
              currentUrl = url;
              return { status: () => 200 };
            },
            async title() {
              return routeHandlers.some((r) => r.pattern === "**/*" && routeHandlers.length > 1)
                ? "OFFLINE_LEAK"
                : `Title:${currentUrl}`;
            },
            async content() {
              return `<html><body>${currentUrl}</body></html>`;
            },
            locator() {
              return {
                ariaSnapshot: async () => '- heading "Example" [ref=e1]',
                innerText: async () => `body:${currentUrl}`,
              };
            },
            setDefaultTimeout() {},
            setDefaultNavigationTimeout() {},
            async routeWebSocket() {},
            async evaluate(fn: unknown, arg?: unknown) {
              if (arg && typeof arg === "object" && "localStorageItems" in (arg as Record<string, unknown>)) {
                const payload = arg as {
                  localStorageItems: Array<{ name: string; value: string }>;
                  indexedDBItems: Array<{ name: string; version?: number; stores?: unknown[] }>;
                };
                const origin = new URL(currentUrl).origin;
                const existing = store.origins.get(origin) ?? { origin, localStorage: [], indexedDB: [] };
                const lsMap = new Map(existing.localStorage.map((i) => [i.name, i]));
                for (const item of payload.localStorageItems) {
                  lsMap.set(item.name, { name: item.name, value: String(item.value ?? "") });
                }
                existing.localStorage = Array.from(lsMap.values());
                if (payload.indexedDBItems.length > 0) {
                  const idbMap = new Map((existing.indexedDB ?? []).map((d) => [d.name, d]));
                  for (const db of payload.indexedDBItems) {
                    idbMap.set(db.name, structuredClone(db));
                  }
                  existing.indexedDB = Array.from(idbMap.values());
                }
                store.origins.set(origin, existing);
                return;
              }
              if (arg && typeof arg === "object" && "knownDbNames" in (arg as Record<string, unknown>)) {
                const origin = new URL(currentUrl).origin;
                store.origins.delete(origin);
                return;
              }
              if (typeof fn === "function") {
                return { text: `body:${currentUrl}`, links: [], forms: [], buttons: [] };
              }
              return undefined;
            },
            on() {},
            async close() {
              pageClosed = true;
              if (scratchTracker) scratchTracker.closed = true;
              const idx = pages.indexOf(p);
              if (idx >= 0) pages.splice(idx, 1);
            },
          };
          pages.push(p);
          return p;
        }

        // 模拟 Chromium persistent context 启动自带的初始空白页 pages()[0]
        makePage(true);

        const context = {
          pages: () => pages.filter((p) => !p.isClosed()),
          async newPage() {
            return makePage(false);
          },
          async route(pattern: unknown, handler: unknown) {
            routeHandlers.push({ pattern, handler });
          },
          async unroute(pattern: unknown, handler?: unknown) {
            for (let i = routeHandlers.length - 1; i >= 0; i -= 1) {
              const item = routeHandlers[i];
              if (item.pattern === pattern && (handler === undefined || item.handler === handler)) {
                routeHandlers.splice(i, 1);
              }
            }
          },
          on() {},
          _getRouteCount: () => routeHandlers.length,
          async storageState() {
            if (opts?.shouldFailStorageState?.(key)) {
              throw new Error("simulated_storage_state_failure");
            }
            // 真实 Playwright 1.52 语义：仅采集当前已打开 http(s) 页面所在 origin 的 localStorage/indexedDB；
            // 冷启动 about:blank 时返回 origins: []。
            const openOrigins = new Set<string>();
            for (const p of pages) {
              if (p.isClosed()) continue;
              const u = p.url();
              if (u.startsWith("http://") || u.startsWith("https://")) {
                try {
                  openOrigins.add(new URL(u).origin);
                } catch {
                  // ignore
                }
              }
            }
            const origins: MockOrigin[] = [];
            for (const origin of openOrigins) {
              const found = store.origins.get(origin);
              if (found) origins.push(structuredClone(found));
            }
            return {
              cookies: structuredClone(store.cookies),
              origins,
            };
          },
          async addCookies(cookies: MockCookie[]) {
            for (const c of cookies) {
              const path = c.path && c.path.length > 0 ? c.path : "/";
              const idx = store.cookies.findIndex(
                (x) => x.domain === c.domain && (x.path || "/") === path && x.name === c.name,
              );
              const next = { ...structuredClone(c), path };
              if (idx >= 0) store.cookies[idx] = next;
              else store.cookies.push(next);
            }
          },
          async clearCookies(filter?: { name?: string; domain?: string; path?: string }) {
            clearCookieCalls.push({ dir: key, filter: structuredClone(filter) });
            if (!filter) {
              store.cookies = [];
              return;
            }
            store.cookies = store.cookies.filter((c) => {
              if (filter.name !== undefined && c.name !== filter.name) return true;
              if (filter.domain !== undefined && c.domain !== filter.domain) return true;
              if (filter.path !== undefined && (c.path || "/") !== filter.path) return true;
              return false;
            });
          },
          async close() {
            tracker.closed = true;
            if (routeHandlers.length > 1) {
              leakedRoutes.push({ dir: key, count: routeHandlers.length });
            }
          },
        };

        return context;
      },
    },
  };

  return {
    playwright,
    stores,
    launchCounts,
    clearCookieCalls,
    activeContexts,
    leakedRoutes,
    primaryPageNavigations,
    openScratchPages,
  };
}

async function postJson(
  baseUrl: string,
  path: string,
  token: string | null,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function getJson(
  baseUrl: string,
  path: string,
  token: string | null,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: "GET", headers });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test("browser-server: 保留名拦截、公共导入惰性水合、0ms跳过与离线路由零泄漏", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-shared-1-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "shared-test-token-123456";
  const stub = createMemoryPlaywrightStub();
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 1) 保留名拦截
    const badAction = await postJson(baseUrl, "/session/action", token, {
      persona: "_SHARED",
      runId: "run-10000001",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com" },
    });
    assert.equal(badAction.status, 400);

    const badImport = await postJson(baseUrl, "/profile/import-storage-state", token, {
      persona: "_shared",
      storageState: { cookies: [], origins: [] },
    });
    assert.equal(badImport.status, 400);

    const badBoth = await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      persona: "A",
      storageState: { cookies: [], origins: [] },
    });
    assert.equal(badBoth.status, 400);

    // 2) 公共导入
    const imp = await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [{ name: "pub_tok", value: "SECRET_PUB_VAL", domain: ".public.com", path: "/" }],
        origins: [
          {
            origin: "https://public.com",
            localStorage: [{ name: "ls_key", value: "SECRET_LS_VAL" }],
            indexedDB: [{ name: "pub_db", version: 1, stores: [] }],
          },
        ],
      },
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.json.ok, true);
    assert.equal(imp.json.shared, true);
    assert.equal(imp.json.revision, 1);
    assert.deepEqual(imp.json.domains, ["public.com"]);

    // 确认 _shared 启动次数 = 1（仅导入）
    assert.equal(stub.launchCounts.get("_shared"), 1);

    // 3) 首次对人格 A 调 /session/action 触发一次水合，且离线路由不泄漏
    const actA1 = await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-10000002",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(actA1.status, 200);
    assert.equal(actA1.json.ok, true);
    assert.notEqual(actA1.json.title, "OFFLINE_LEAK");
    assert.equal(stub.launchCounts.get("_shared"), 2);

    const storeA = stub.stores.get(join(profilesRoot, "A"));
    assert.ok(storeA);
    assert.equal(storeA.cookies.some((c) => c.name === "pub_tok" && c.value === "SECRET_PUB_VAL"), true);
    assert.equal(storeA.origins.has("https://public.com"), true);

    // 关上下文重开人格 A：syncedSharedRevision === 1，0ms 跳过不再启动 _shared
    await postJson(baseUrl, "/session/close", token, {});
    const actA2 = await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-10000003",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(actA2.status, 200);
    assert.equal(stub.launchCounts.get("_shared"), 2);

    // 新人格 B 首次启动自动获得 rev 1 公共凭据
    const actB = await postJson(baseUrl, "/session/action", token, {
      persona: "B",
      runId: "run-10000004",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(actB.status, 200);
    assert.equal(stub.launchCounts.get("_shared"), 3);
    const storeB = stub.stores.get(join(profilesRoot, "B"));
    assert.ok(storeB);
    assert.equal(storeB.cookies.some((c) => c.name === "pub_tok"), true);
    assert.deepEqual(stub.leakedRoutes, []);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser-server: 私有绝对优先（含老旧人格迁移）、撤销保护私有同域与撤销后重导", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-shared-2-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "shared-test-token-234567";
  const stub = createMemoryPlaywrightStub();
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 构造老旧格式人格 A（无 privateDomains / syncedSharedRevision）
    const dirA = join(profilesRoot, "A");
    mkdirSync(dirA, { recursive: true });
    writeFileSync(
      join(dirA, ".yugang-profile-meta.json"),
      JSON.stringify({
        updatedAt: "2026-01-01T00:00:00.000Z",
        domains: ["private.com"],
        cookieCount: 1,
        originCount: 1,
      }),
      { mode: 0o600 },
    );
    stub.stores.set(dirA, {
      cookies: [{ name: "p_sess", value: "PRIV_A_VAL", domain: ".private.com", path: "/" }],
      origins: new Map([
        ["https://private.com", { origin: "https://private.com", localStorage: [{ name: "u", value: "A_USER" }] }],
      ]),
    });

    // 向 _shared 导入 private.com（冲突）+ public.com（公共）
    const imp1 = await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [
          { name: "p_sess", value: "SHARED_OVERRIDE_ATTEMPT", domain: ".private.com", path: "/" },
          { name: "pub_c", value: "PUB_V1", domain: ".public.com", path: "/app" },
        ],
        origins: [
          { origin: "https://private.com", localStorage: [{ name: "u", value: "SHARED_USER" }] },
          {
            origin: "https://public.com",
            localStorage: [{ name: "k", value: "PUB_LS_V1" }],
            indexedDB: [{ name: "pub_idb", version: 1, stores: [] }],
          },
        ],
      },
    });
    assert.equal(imp1.status, 200);
    assert.equal(imp1.json.revision, 1);

    // 启动人格 A：保留私有 private.com，新增 public.com
    await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-20000001",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    const storeA = stub.stores.get(dirA)!;
    assert.equal(storeA.cookies.find((c) => c.name === "p_sess")?.value, "PRIV_A_VAL");
    assert.equal(storeA.origins.get("https://private.com")?.localStorage[0]?.value, "A_USER");
    assert.equal(storeA.cookies.find((c) => c.name === "pub_c")?.value, "PUB_V1");
    assert.equal(storeA.origins.has("https://public.com"), true);

    const metaA = JSON.parse(readFileSync(join(dirA, ".yugang-profile-meta.json"), "utf8"));
    assert.deepEqual(metaA.privateDomains, ["private.com"]);
    assert.equal(metaA.syncedSharedRevision, 1);

    // 人格 C 私有导入 app.public.com
    const impC = await postJson(baseUrl, "/profile/import-storage-state", token, {
      persona: "C",
      storageState: {
        cookies: [{ name: "c_priv", value: "C_PRIV_VAL", domain: ".app.public.com", path: "/" }],
        origins: [{ origin: "https://app.public.com", localStorage: [{ name: "c", value: "1" }] }],
      },
    });
    assert.equal(impC.status, 200);
    assert.deepEqual(impC.json.privateDomains, ["app.public.com"]);

    // 撤销 public.com → rev 2
    const rev = await postJson(baseUrl, "/profile/shared/revoke", token, { domain: "public.com" });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.revision, 2);
    assert.deepEqual(rev.json.revokedDomains, { "public.com": 2 });

    // 人格 A 启动：public.com 被清除，且 clearCookies 收到精确过滤器（保留前导点与 path）
    stub.clearCookieCalls.length = 0;
    await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-20000002",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(storeA.cookies.some((c) => c.name === "pub_c"), false);
    assert.equal(storeA.origins.has("https://public.com"), false);
    assert.equal(storeA.cookies.find((c) => c.name === "p_sess")?.value, "PRIV_A_VAL");
    assert.equal(
      stub.clearCookieCalls.some(
        (call) =>
          call.dir === "A" &&
          typeof call.filter === "object" &&
          call.filter !== null &&
          (call.filter as Record<string, unknown>).domain === ".public.com" &&
          (call.filter as Record<string, unknown>).name === "pub_c" &&
          (call.filter as Record<string, unknown>).path === "/app",
      ),
      true,
    );

    // 人格 C 启动：私有 app.public.com 受到保护不被误删
    await postJson(baseUrl, "/session/action", token, {
      persona: "C",
      runId: "run-20000003",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    const storeC = stub.stores.get(join(profilesRoot, "C"))!;
    assert.equal(storeC.cookies.find((c) => c.name === "c_priv")?.value, "C_PRIV_VAL");
    assert.equal(storeC.origins.has("https://app.public.com"), true);

    // 撤销后重导 public.com → rev 3，保留历史撤销墓碑以防跨版本滞后人格漏清旧数据
    const imp3 = await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [{ name: "pub_c", value: "PUB_V3", domain: ".public.com", path: "/" }],
        origins: [],
      },
    });
    assert.equal(imp3.status, 200);
    assert.equal(imp3.json.revision, 3);
    assert.deepEqual(imp3.json.revokedDomains, { "public.com": 2 });

    // 人格 A 启动后拿到 rev 3 新凭据
    await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-20000004",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(storeA.cookies.find((c) => c.name === "pub_c")?.value, "PUB_V3");
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser-server: 水合失败回收双上下文不推进版本，GET /profile/list 与 409 busy 保护", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "browser-shared-3-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "shared-test-token-345678";

  let failShared = false;
  let releaseNav: (() => void) | null = null;
  const navEntered = new Promise<void>((resolve) => {
    releaseNav = resolve;
  });
  let blockNav = false;
  let unblockNav!: () => void;
  const navGate = new Promise<void>((resolve) => {
    unblockNav = resolve;
  });

  const stub = createMemoryPlaywrightStub({
    shouldFailSharedLaunch: () => failShared,
    onBeforeNavigate: async () => {
      if (blockNav) {
        releaseNav?.();
        await navGate;
      }
    },
  });

  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 公共导入含敏感值
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [{ name: "tok", value: "SUPER_SECRET_COOKIE_999", domain: ".site.com", path: "/" }],
        origins: [{ origin: "https://site.com", localStorage: [{ name: "s", value: "SUPER_SECRET_LS_999" }] }],
      },
    });

    // 1) 模拟水合打开 _shared 抛错：人格 D 的 context 必须被关闭且 syncedSharedRevision 不推进
    failShared = true;
    const failedAct = await postJson(baseUrl, "/session/action", token, {
      persona: "D",
      runId: "run-30000001",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(failedAct.status, 200);
    assert.equal(failedAct.json.ok, false);
    // 所有启动过的上下文都应已关闭
    for (const ctx of stub.activeContexts) {
      assert.equal(ctx.closed, true, `上下文 ${ctx.dir} 应在异常后关闭`);
    }

    // 恢复后再次调用人格 D，成功水合
    failShared = false;
    const okAct = await postJson(baseUrl, "/session/action", token, {
      persona: "D",
      runId: "run-30000002",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/" },
    });
    assert.equal(okAct.status, 200);
    assert.equal(okAct.json.ok, true);
    const metaD = JSON.parse(readFileSync(join(profilesRoot, "D", ".yugang-profile-meta.json"), "utf8"));
    assert.equal(metaD.syncedSharedRevision, 1);

    // 2) GET /profile/list 鉴权与零明文泄露
    const unauth = await getJson(baseUrl, "/profile/list", null);
    assert.equal(unauth.status, 401);

    const listRes = await getJson(baseUrl, "/profile/list", token);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.ok, true);
    const rawListText = JSON.stringify(listRes.json);
    assert.equal(rawListText.includes("SUPER_SECRET_COOKIE_999"), false);
    assert.equal(rawListText.includes("SUPER_SECRET_LS_999"), false);

    // 3) inFlightRun 活跃时 shared 导入与 revoke 返回 409 busy
    blockNav = true;
    const inFlightPromise = postJson(baseUrl, "/session/action", token, {
      persona: "D",
      runId: "run-30000003",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com/slow" },
    });
    await navEntered;

    const busyImport = await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: { cookies: [], origins: [] },
    });
    assert.equal(busyImport.status, 409);
    assert.equal(busyImport.json.error, "busy");

    const busyRevoke = await postJson(baseUrl, "/profile/shared/revoke", token, {
      domain: "site.com",
    });
    assert.equal(busyRevoke.status, 409);
    assert.equal(busyRevoke.json.error, "busy");

    unblockNav();
    await inFlightPromise;
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("端到端契约：listProfilesInContainer 与 revokeSharedDomainInContainer 直连侧车", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "yugang-shared-e2e-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "e2e-token-123";
  const stub = createMemoryPlaywrightStub();
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [
          { name: "gh", value: "v1", domain: ".github.com", path: "/" },
          { name: "ex", value: "v2", domain: ".example.com", path: "/" },
        ],
        origins: [
          { origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] },
        ],
      },
    });
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      persona: "默认",
      storageState: {
        cookies: [{ name: "x_tok", value: "vx", domain: ".x.com", path: "/" }],
        origins: [],
      },
    });

    const listRes = await listProfilesInContainer({
      runExec: async () => {
        const r = await fetch(`${baseUrl}/profile/list`, {
          headers: { authorization: `Bearer ${token}` },
        });
        return { exitCode: 0, stdout: JSON.stringify({ status: r.status, body: await r.text() }), stderr: "" };
      },
    });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.shared.exists, true);
    assert.equal(listRes.personas.length, 1);
    assert.equal(listRes.personas[0].name, "默认");
    assert.deepEqual(listRes.personas[0].privateDomains, ["x.com"]);

    const revokeRes = await revokeSharedDomainInContainer({
      domain: "example.com",
      runExec: async (_cmd, _args, stdin) => {
        const r = await fetch(`${baseUrl}/profile/shared/revoke`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: stdin,
        });
        return { exitCode: 0, stdout: JSON.stringify({ status: r.status, body: await r.text() }), stderr: "" };
      },
    });
    assert.equal(revokeRes.ok, true);
    assert.equal(revokeRes.domain, "example.com");
    assert.equal(revokeRes.removedCookies, 1);
    assert.equal(revokeRes.removedOrigins, 1);
    assert.deepEqual(revokeRes.remainingDomains, ["github.com"]);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F-07e2918ddfbc: 保留撤销墓碑——子域重导不漏清兄弟子域 & 同域换账号先清旧 Cookie 再写新 Cookie", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "yugang-shared-tombstone-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "tomb-token";
  const stub = createMemoryPlaywrightStub();
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    // rev 1: 导入 a.example.com + b.example.com + example.com 旧账号
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [
          { name: "a_old", value: "1", domain: "a.example.com", path: "/" },
          { name: "b_old", value: "2", domain: "b.example.com", path: "/" },
          { name: "old_tok", value: "3", domain: ".example.com", path: "/" },
        ],
        origins: [
          { origin: "https://b.example.com", localStorage: [{ name: "b_ls", value: "old" }] },
        ],
      },
    });
    // 人格 A 同步 rev 1
    await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-40000001",
      step: 1,
      action: "navigate",
      params: { url: "https://a.example.com" },
    });

    // rev 2: 撤销 example.com
    await postJson(baseUrl, "/profile/shared/revoke", token, { domain: "example.com" });

    // rev 3: 仅重导 a.example.com 与 example.com 新账号 new_tok
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [
          { name: "a_new", value: "10", domain: "a.example.com", path: "/" },
          { name: "new_tok", value: "30", domain: ".example.com", path: "/" },
        ],
        origins: [],
      },
    });

    // 人格 A 冷启动，从 rev 1 跨到 rev 3
    await postJson(baseUrl, "/session/action", token, {
      persona: "A",
      runId: "run-40000002",
      step: 1,
      action: "navigate",
      params: { url: "https://a.example.com" },
    });

    const storeA = stub.stores.get(join(profilesRoot, "A"))!;
    const cookieNames = storeA.cookies.map((c) => c.name).sort();
    assert.deepEqual(cookieNames, ["a_new", "new_tok"]);
    assert.equal(storeA.origins.has("https://b.example.com"), false);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F-e18f3338f93f & F-aac1304cd574: storageState 抛错时同步与撤销均严格 fail-closed", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "yugang-shared-failclosed-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "fc-token";
  let failTarget: string | null = null;
  const stub = createMemoryPlaywrightStub({
    shouldFailStorageState: (dir) => failTarget === dir,
  });
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [{ name: "s", value: "1", domain: ".example.com", path: "/" }],
        origins: [],
      },
    });

    // 1) syncSharedIntoPersonaContext 读取 storageState 抛错 -> ok:false + 回收 context + 不推进 syncedSharedRevision
    failTarget = "_shared";
    const syncFail = await postJson(baseUrl, "/session/action", token, {
      persona: "E",
      runId: "run-50000001",
      step: 1,
      action: "navigate",
      params: { url: "https://example.com" },
    });
    assert.equal(syncFail.json.ok, false);
    for (const ctx of stub.activeContexts) {
      assert.equal(ctx.closed, true);
    }
    const listAfterSyncFail = await getJson(baseUrl, "/profile/list", token);
    const personaE = (listAfterSyncFail.json.personas as Array<Record<string, unknown>>).find(
      (p) => p.persona === "E",
    );
    assert.equal(personaE?.syncedSharedRevision ?? 0, 0);

    // 2) /profile/shared/revoke 读取 storageState 抛错 -> 500 + 不递增 revision
    const revokeFail = await postJson(baseUrl, "/profile/shared/revoke", token, {
      domain: "example.com",
    });
    assert.equal(revokeFail.status, 500);
    const listAfterRevokeFail = await getJson(baseUrl, "/profile/list", token);
    assert.equal((listAfterRevokeFail.json.shared as Record<string, unknown>).revision, 1);
  } finally {
    failTarget = null;
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F-ca19560b484a: 离线水合/采集/撤销使用独立 scratch page，不污染 pages()[0] 且关闭临时页", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "yugang-shared-scratch-"));
  const profilesRoot = join(tmpDir, "profiles");
  const mediaRoot = join(tmpDir, "media");
  const token = "scratch-token";
  const stub = createMemoryPlaywrightStub();
  const srv = await createBrowserServer({
    port: 0,
    host: "127.0.0.1",
    token,
    profilesRoot,
    mediaRoot,
    playwright: stub.playwright,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    await postJson(baseUrl, "/profile/import-storage-state", token, {
      shared: true,
      storageState: {
        cookies: [{ name: "c", value: "1", domain: ".example.com", path: "/" }],
        origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
      },
    });
    // _shared 导入期间 pages()[0] 从未被导航，所有 scratch page 均已关闭
    assert.equal(stub.primaryPageNavigations.get("_shared") ?? undefined, undefined);
    for (const sp of stub.openScratchPages) {
      assert.equal(sp.closed, true);
    }

    await postJson(baseUrl, "/profile/shared/revoke", token, { domain: "example.com" });
    assert.equal(stub.primaryPageNavigations.get("_shared") ?? undefined, undefined);
    for (const sp of stub.openScratchPages) {
      assert.equal(sp.closed, true);
    }
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
