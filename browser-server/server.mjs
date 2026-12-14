/**
 * 鱼缸隔离 Playwright 浏览器 Sidecar HTTP RPC 服务。
 *
 * 对内监听端口（默认 9333），所有非 /health 路由强制 Bearer 常量时间鉴权与 20MB 请求体上限；
 * 出站流量全部经本地 guard-proxy 复核 DNS 与私有网段，防止 SSRF 与代理绕过。
 */
import crypto from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startGuardProxy } from "./guard-proxy.mjs";
import {
  listProfileMetas,
  readPersonaMeta,
  readSharedMeta,
  writePersonaMeta,
  writeSharedMeta,
} from "./profile-meta.mjs";
import {
  SHARED_PROFILE_NAME,
  domainMatches,
  normalizeDomainRule,
  sanitizePersonaDirName,
  validateBrowserUrl,
  validateRunId,
} from "./ssrf.mjs";
import {
  excludeDomainsFromStorageState,
  findMatchingDomainsInState,
  mergeStorageStates,
  summarizeStorageStateMeta,
} from "./storage-merge.mjs";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_CAPTURE_FIELD_BYTES = 512 * 1024;
const MAX_EH_HTML_BYTES = 2 * 1024 * 1024;
const MAX_EH_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_EH_REDIRECTS = 5;
const EH_HTML_ALLOWED_DOMAINS = ["e-hentai.org", "exhentai.org"];
const EH_IMAGE_ALLOWED_DOMAINS = ["e-hentai.org", "exhentai.org", "ehgt.org", "hath.network"];
const EH_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRUNCATE_SUFFIX = "\n...(truncated)";
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const SINGLETON_LOCK_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
const REF_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_TRACKED_RUN_IDS = 200;

class BodyTooLargeError extends Error {
  constructor() {
    super("body_too_large");
  }
}

class BadJsonError extends Error {
  constructor(message = "bad_json") {
    super(message);
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedEhHost(hostname, mode) {
  const allowlist = mode === "image" ? EH_IMAGE_ALLOWED_DOMAINS : EH_HTML_ALLOWED_DOMAINS;
  return allowlist.some((rule) => domainMatches(hostname, rule));
}

function constantTimeTokenMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && provided.length === expected.length;
}

function extractBearerToken(req) {
  const raw = req.headers["authorization"];
  if (typeof raw !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : "";
}

function sendJson(res, status, payload, extraHeaders = undefined) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const hardLimit = maxBytes + 2 * 1024 * 1024;
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > hardLimit) {
        settled = true;
        reject(new BodyTooLargeError());
        return;
      }
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (tooLarge) {
        reject(new BodyTooLargeError());
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new BadJsonError("请求体不是合法 JSON"));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new BadJsonError("请求体必须是 JSON 对象"));
        return;
      }
      resolve(parsed);
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function removeSingletonLocksInDir(dir) {
  if (!existsSync(dir)) return;
  for (const name of SINGLETON_LOCK_FILES) {
    const target = join(dir, name);
    try {
      lstatSync(target);
      rmSync(target, { force: true });
    } catch {
      // 文件或软链不存在，忽略
    }
  }
}

export function cleanupStaleSingletonLocks(profilesRoot) {
  if (!existsSync(profilesRoot)) return;
  let entries;
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      removeSingletonLocksInDir(join(profilesRoot, entry.name));
    }
  }
}

function trackBoundedId(set, id) {
  set.add(id);
  if (set.size > MAX_TRACKED_RUN_IDS) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
}

function resolveTargetLocator(page, params) {
  const ref = params?.ref;
  if (typeof ref === "string" && ref.trim()) {
    const cleanRef = ref.trim();
    if (!REF_PATTERN.test(cleanRef)) {
      throw new Error(`非法 ref 标识: ${cleanRef}`);
    }
    if (typeof page.getByRef === "function") {
      return page.getByRef(cleanRef);
    }
    return page.locator(`aria-ref=${cleanRef}`);
  }
  const selector = params?.selector;
  if (typeof selector === "string" && selector.trim()) {
    return page.locator(selector.trim()).first();
  }
  throw new Error("操作需要提供有效的 ref 或 selector");
}

function truncateUtf8Bytes(raw, maxBytes = MAX_CAPTURE_FIELD_BYTES, suffix = TRUNCATE_SUFFIX) {
  if (typeof raw !== "string" || raw.length === 0) return "";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = suffixBytes < maxBytes ? maxBytes - suffixBytes : maxBytes;
  const usedSuffix = suffixBytes < maxBytes ? suffix : "";
  const buf = Buffer.from(raw, "utf8");
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  let sliced = buf.subarray(0, end).toString("utf8");
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliced = sliced.slice(0, -1);
    }
  }
  return sliced + usedSuffix;
}

async function capturePageState(page) {
  const body = page.locator("body");
  let snapshot = "";
  try {
    snapshot = await body.ariaSnapshot({ mode: "ai" });
  } catch {
    try {
      snapshot = await body.ariaSnapshot();
    } catch {
      snapshot = "";
    }
  }
  let text = "";
  try {
    text = await body.innerText();
  } catch {
    text = "";
  }
  let title = "";
  try {
    title = await page.title();
  } catch {
    title = "";
  }
  const finalUrl = typeof page.url === "function" ? page.url() : "";
  return {
    snapshot: truncateUtf8Bytes(snapshot),
    text: truncateUtf8Bytes(text),
    title,
    finalUrl,
  };
}

function buildContextLaunchOptions(guardProxyUrl) {
  return {
    headless: true,
    proxy: { server: guardProxyUrl },
    serviceWorkers: "block",
    acceptDownloads: false,
    viewport: { width: 1280, height: 800 },
    args: [
      "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-background-networking",
    ],
  };
}

async function installContextGuards(context) {
  const attachPage = (page) => {
    try {
      page.setDefaultTimeout?.(25_000);
      page.setDefaultNavigationTimeout?.(25_000);
      page.routeWebSocket?.("**/*", (ws) => {
        const check = validateBrowserUrl(ws.url(), { allowWs: true });
        if (!check.ok) {
          ws.close({ code: 1008, reason: check.reason });
          return;
        }
        ws.connectToServer();
      });
    } catch {
      // 测试替身可能未实现全部方法
    }
  };

  for (const p of context.pages?.() ?? []) {
    attachPage(p);
  }
  context.on?.("page", attachPage);

  await context.route?.("**/*", async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    const isNav = typeof req.isNavigationRequest === "function" ? req.isNavigationRequest() : false;

    if (reqUrl === "about:blank" && !isNav) {
      await route.continue();
      return;
    }

    let scheme = "";
    try {
      scheme = new URL(reqUrl).protocol;
    } catch {
      await route.abort("blockedbyclient");
      return;
    }

    if (isNav) {
      const check = validateBrowserUrl(reqUrl);
      if (!check.ok) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
      return;
    }

    if (scheme === "http:" || scheme === "https:") {
      const check = validateBrowserUrl(reqUrl);
      if (!check.ok) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
      return;
    }

    if (scheme === "data:" || scheme === "blob:") {
      await route.continue();
      return;
    }

    await route.abort("blockedbyclient");
  });
}

async function hydrateOriginsOffline(context, origins) {
  if (!Array.isArray(origins) || origins.length === 0) return;

  const offlineHandler = async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
    });
  };

  let page = null;
  await context.route?.("**/*", offlineHandler);
  try {
    page = await context.newPage();
    for (const entry of origins) {
      const urlCheck = validateBrowserUrl(entry?.origin ?? "");
      if (!urlCheck.ok) continue;

      const lsItems = Array.isArray(entry.localStorage) ? entry.localStorage : [];
      const idbList = Array.isArray(entry.indexedDB) ? entry.indexedDB : [];
      if (lsItems.length === 0 && idbList.length === 0) continue;

      await page.goto(urlCheck.url, { waitUntil: "domcontentloaded" });

      if (typeof page.evaluate === "function") {
        await page.evaluate(
          async ({ localStorageItems, indexedDBItems }) => {
            for (const item of localStorageItems) {
              if (item && typeof item.name === "string") {
                window.localStorage.setItem(item.name, String(item.value ?? ""));
              }
            }

            function decodeEncodedValue(value, refs = new Map()) {
              if (value === undefined || value === null || typeof value !== "object") {
                return value;
              }
              if ("ref" in value) return refs.get(value.ref);
              if ("v" in value) {
                if (value.v === "undefined") return undefined;
                if (value.v === "null") return null;
                if (value.v === "NaN") return NaN;
                if (value.v === "Infinity") return Infinity;
                if (value.v === "-Infinity") return -Infinity;
                if (value.v === "-0") return -0;
                return undefined;
              }
              if ("d" in value) return new Date(value.d);
              if ("u" in value) return new URL(value.u);
              if ("bi" in value) return BigInt(value.bi);
              if ("e" in value && value.e) {
                const err = new Error(value.e.m);
                err.name = value.e.n;
                err.stack = value.e.s;
                return err;
              }
              if ("r" in value && value.r) return new RegExp(value.r.p, value.r.f);
              if ("a" in value && Array.isArray(value.a)) {
                const arr = [];
                if (value.id !== undefined) refs.set(value.id, arr);
                for (const item of value.a) arr.push(decodeEncodedValue(item, refs));
                return arr;
              }
              if ("o" in value && Array.isArray(value.o)) {
                const obj = {};
                if (value.id !== undefined) refs.set(value.id, obj);
                for (const entry of value.o) {
                  if (entry && typeof entry.k === "string") {
                    obj[entry.k] = decodeEncodedValue(entry.v, refs);
                  }
                }
                return obj;
              }
              if ("ta" in value && value.ta && typeof value.ta.b === "string") {
                const typedConstructors = {
                  i8: Int8Array,
                  ui8: Uint8Array,
                  ui8c: Uint8ClampedArray,
                  i16: Int16Array,
                  ui16: Uint16Array,
                  i32: Int32Array,
                  ui32: Uint32Array,
                  f32: Float32Array,
                  f64: Float64Array,
                  bi64: BigInt64Array,
                  bui64: BigUint64Array,
                };
                const Ctor = typedConstructors[value.ta.k];
                if (!Ctor) return undefined;
                const bin = atob(value.ta.b);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
                return new Ctor(bytes.buffer);
              }
              return value;
            }

            let existingDbs = [];
            if (typeof window.indexedDB.databases === "function") {
              try {
                existingDbs = await window.indexedDB.databases();
              } catch {
                existingDbs = [];
              }
            }

            for (const dbSpec of indexedDBItems) {
              if (!dbSpec || typeof dbSpec.name !== "string") continue;
              const requestedVersion = typeof dbSpec.version === "number" && dbSpec.version > 0 ? dbSpec.version : 1;
              const stores = Array.isArray(dbSpec.stores) ? dbSpec.stores : [];
              const existingInfo = existingDbs.find((d) => d && d.name === dbSpec.name);
              const initialVersion =
                existingInfo && typeof existingInfo.version === "number" && existingInfo.version > 0
                  ? Math.max(existingInfo.version, requestedVersion)
                  : requestedVersion;

              const openDb = (ver) =>
                new Promise((resolve, reject) => {
                  const req = ver !== undefined ? window.indexedDB.open(dbSpec.name, ver) : window.indexedDB.open(dbSpec.name);
                  req.onupgradeneeded = () => {
                    const db = req.result;
                    for (const storeSpec of stores) {
                      if (!storeSpec || typeof storeSpec.name !== "string") continue;
                      if (!db.objectStoreNames.contains(storeSpec.name)) {
                        const opts = {};
                        const storeKeyPath = storeSpec.keyPathArray ?? storeSpec.keyPath;
                        if (storeKeyPath !== undefined && storeKeyPath !== null) {
                          opts.keyPath = storeKeyPath;
                        }
                        if (typeof storeSpec.autoIncrement === "boolean") {
                          opts.autoIncrement = storeSpec.autoIncrement;
                        }
                        const store = db.createObjectStore(storeSpec.name, opts);
                        for (const idx of storeSpec.indexes ?? []) {
                          const idxKeyPath = idx?.keyPathArray ?? idx?.keyPath;
                          if (idx && typeof idx.name === "string" && idxKeyPath !== undefined && idxKeyPath !== null) {
                            store.createIndex(idx.name, idxKeyPath, {
                              unique: Boolean(idx.unique),
                              multiEntry: Boolean(idx.multiEntry),
                            });
                          }
                        }
                      }
                    }
                  };
                  req.onsuccess = () => resolve(req.result);
                  req.onerror = () => reject(req.error ?? new Error("indexeddb_open_error"));
                });

              let db;
              try {
                db = await openDb(initialVersion);
              } catch {
                try {
                  db = await openDb(undefined);
                } catch {
                  continue;
                }
              }

              const missingStore = stores.some(
                (s) => s && typeof s.name === "string" && !db.objectStoreNames.contains(s.name),
              );
              if (missingStore) {
                const upgradeVer = Math.max((db.version || 1) + 1, requestedVersion);
                db.close();
                try {
                  db = await openDb(upgradeVer);
                } catch {
                  continue;
                }
              }

              const storeNames = stores
                .map((s) => s?.name)
                .filter((n) => typeof n === "string" && db.objectStoreNames.contains(n));
              if (storeNames.length === 0) {
                db.close();
                continue;
              }

              await new Promise((resolve) => {
                const tx = db.transaction(storeNames, "readwrite");
                for (const storeSpec of stores) {
                  if (!storeSpec || !db.objectStoreNames.contains(storeSpec.name)) continue;
                  const store = tx.objectStore(storeSpec.name);
                  const storeKeyPath = storeSpec.keyPathArray ?? storeSpec.keyPath;
                  const outOfLineKey =
                    store.keyPath === null || (storeKeyPath === undefined || storeKeyPath === null);
                  for (const rec of storeSpec.records ?? []) {
                    if (!rec) continue;
                    const val =
                      rec.value !== undefined
                        ? rec.value
                        : rec.valueEncoded !== undefined
                          ? decodeEncodedValue(rec.valueEncoded)
                          : undefined;
                    if (val === undefined) continue;
                    const key =
                      rec.key !== undefined
                        ? rec.key
                        : rec.keyEncoded !== undefined
                          ? decodeEncodedValue(rec.keyEncoded)
                          : undefined;
                    try {
                      if (outOfLineKey) {
                        if (key !== undefined) {
                          store.put(val, key);
                        }
                      } else {
                        store.put(val);
                      }
                    } catch {
                      // 忽略单条不兼容记录，不中断其他站点写入
                    }
                  }
                }
                tx.oncomplete = () => {
                  db.close();
                  resolve();
                };
                tx.onerror = () => {
                  db.close();
                  resolve();
                };
              });
            }
          },
          { localStorageItems: lsItems, indexedDBItems: idbList },
        );
      }
    }
  } finally {
    if (page) {
      if (page.url?.() && page.url() !== "about:blank") {
        await page.goto?.("about:blank").catch(() => {});
      }
      await page.close?.().catch(() => {});
    }
    await context.unroute?.("**/*", offlineHandler).catch?.(() => {});
  }
}

async function collectStorageStateOffline(context, knownOrigins = []) {
  if (typeof context.storageState !== "function") {
    return { cookies: [], origins: [] };
  }

  const baseState = await context.storageState({ indexedDB: true });
  const cookies = Array.isArray(baseState?.cookies) ? baseState.cookies : [];
  const originMap = new Map();
  for (const o of baseState?.origins ?? []) {
    if (o && typeof o.origin === "string") {
      originMap.set(o.origin, o);
    }
  }

  const missingOrigins = [];
  for (const raw of knownOrigins ?? []) {
    const check = validateBrowserUrl(raw ?? "");
    if (!check.ok) continue;
    try {
      const origin = new URL(check.url).origin;
      if (!originMap.has(origin) && !missingOrigins.includes(origin)) {
        missingOrigins.push(origin);
      }
    } catch {
      // ignore
    }
  }

  if (missingOrigins.length === 0) {
    return { cookies, origins: Array.from(originMap.values()) };
  }

  const offlineHandler = async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
    });
  };

  let scratch = null;
  await context.route?.("**/*", offlineHandler);
  try {
    scratch = await context.newPage();
    for (const originUrl of missingOrigins) {
      await scratch.goto(originUrl, { waitUntil: "domcontentloaded" });
      const snap = await context.storageState({ indexedDB: true });
      for (const o of snap?.origins ?? []) {
        if (o && typeof o.origin === "string" && !originMap.has(o.origin)) {
          originMap.set(o.origin, o);
        }
      }
    }
  } finally {
    if (scratch) {
      if (scratch.url?.() && scratch.url() !== "about:blank") {
        await scratch.goto?.("about:blank").catch(() => {});
      }
      await scratch.close?.().catch(() => {});
    }
    await context.unroute?.("**/*", offlineHandler).catch?.(() => {});
  }

  return { cookies, origins: Array.from(originMap.values()) };
}

async function clearDomainsOffline(context, existingState, targetDomains, privateDomains = [], knownOrigins = []) {
  const existingOrigins = Array.isArray(existingState?.origins) ? [...existingState.origins] : [];
  const existingOriginSet = new Set(
    existingOrigins.map((o) => (typeof o?.origin === "string" ? o.origin : "")).filter(Boolean),
  );
  for (const raw of knownOrigins ?? []) {
    const check = validateBrowserUrl(raw ?? "");
    if (!check.ok) continue;
    try {
      const origin = new URL(check.url).origin;
      if (!existingOriginSet.has(origin)) {
        existingOriginSet.add(origin);
        existingOrigins.push({ origin, localStorage: [], indexedDB: [] });
      }
    } catch {
      // ignore
    }
  }

  const { cookies, origins } = findMatchingDomainsInState(
    { cookies: existingState?.cookies ?? [], origins: existingOrigins },
    targetDomains,
    privateDomains,
  );

  let removedCookies = 0;
  if (typeof context.clearCookies === "function") {
    for (const c of cookies) {
      const filter = { domain: c.domain, name: c.name };
      if (typeof c.path === "string" && c.path.length > 0) {
        filter.path = c.path;
      }
      await context.clearCookies(filter);
      removedCookies += 1;
    }
  }

  if (origins.length === 0) {
    return { removedCookies, removedOrigins: 0 };
  }

  const knownDbNamesByOrigin = new Map();
  for (const o of existingState?.origins ?? []) {
    if (typeof o?.origin !== "string") continue;
    const names = Array.isArray(o.indexedDB)
      ? o.indexedDB.map((d) => d?.name).filter((n) => typeof n === "string" && n.length > 0)
      : [];
    knownDbNamesByOrigin.set(o.origin, names);
  }

  const offlineHandler = async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
    });
  };

  let page = null;
  let removedOrigins = 0;
  await context.route?.("**/*", offlineHandler);
  try {
    page = await context.newPage();
    for (const originUrl of origins) {
      const urlCheck = validateBrowserUrl(originUrl);
      if (!urlCheck.ok) continue;
      await page.goto(urlCheck.url, { waitUntil: "domcontentloaded" });
      if (typeof page.evaluate === "function") {
        const knownDbNames = knownDbNamesByOrigin.get(originUrl) ?? [];
        await page.evaluate(
          async ({ knownDbNames: dbNames }) => {
            try {
              window.localStorage.clear();
            } catch {
              // ignore
            }
            const names = new Set(Array.isArray(dbNames) ? dbNames : []);
            if (typeof window.indexedDB?.databases === "function") {
              try {
                const listed = await window.indexedDB.databases();
                for (const d of listed) {
                  if (d && typeof d.name === "string" && d.name) names.add(d.name);
                }
              } catch {
                // ignore
              }
            }
            for (const name of names) {
              await new Promise((resolve) => {
                try {
                  const req = window.indexedDB.deleteDatabase(name);
                  req.onsuccess = () => resolve();
                  req.onerror = () => resolve();
                  req.onblocked = () => resolve();
                } catch {
                  resolve();
                }
              });
            }
          },
          { knownDbNames },
        );
      }
      removedOrigins += 1;
    }
  } finally {
    if (page) {
      if (page.url?.() && page.url() !== "about:blank") {
        await page.goto?.("about:blank").catch(() => {});
      }
      await page.close?.().catch(() => {});
    }
    await context.unroute?.("**/*", offlineHandler).catch?.(() => {});
  }

  return { removedCookies, removedOrigins };
}

/**
 * 创建并启动浏览器 Sidecar HTTP 服务与内置 SSRF 守卫代理。
 * @param {{
 *   port?: number;
 *   host?: string;
 *   token?: string;
 *   profilesRoot?: string;
 *   mediaRoot?: string;
 *   upstreamProxyUrl?: string;
 *   idleTimeoutMs?: number;
 *   playwright?: any;
 *   guardLookup?: any;
 * }} [options]
 */
export async function createBrowserServer(options = {}) {
  const port = options.port ?? Number(process.env.BROWSER_PORT || 9333);
  const host = options.host ?? "0.0.0.0";
  const expectedToken = options.token ?? process.env.BROWSER_SERVER_TOKEN ?? "";
  const profilesRoot = options.profilesRoot ?? process.env.BROWSER_PROFILES_ROOT ?? "/profiles";
  const mediaRoot = options.mediaRoot ?? process.env.BROWSER_MEDIA_ROOT ?? "/media/browser";
  const upstreamProxyUrl = options.upstreamProxyUrl ?? (process.env.BROWSER_PROXY?.trim() || undefined);
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  const pw = options.playwright ?? (await import("playwright"));
  const chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium || typeof chromium.launchPersistentContext !== "function") {
    throw new Error("playwright chromium.launchPersistentContext 不可用");
  }

  mkdirSync(profilesRoot, { recursive: true });
  mkdirSync(mediaRoot, { recursive: true });
  cleanupStaleSingletonLocks(profilesRoot);

  const guardProxy = await startGuardProxy({
    upstreamProxyUrl,
    lookup: options.guardLookup,
  });

  let currentPersona = null;
  let currentContext = null;
  let activePage = null;
  let idleTimer = null;

  let inFlightRun = null; // { runId, controller }
  let importInFlight = false;
  let ehFetchInFlight = false;
  let currentSessionRunId = null;
  let lastPagesOwnerRunId = null;
  const abortedRunIds = new Set();
  const retiredRunIds = new Set();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  async function closeCurrentContext() {
    clearIdleTimer();
    const ctx = currentContext;
    currentContext = null;
    activePage = null;
    currentPersona = null;
    lastPagesOwnerRunId = null;
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }

  function armIdleTimer() {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (!inFlightRun && !importInFlight && !ehFetchInFlight) {
        void closeCurrentContext();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function syncSharedIntoPersonaContext(profileDir, context) {
    const sharedMeta = readSharedMeta(profilesRoot);
    if (!sharedMeta.exists || sharedMeta.revision <= 0) return;

    const personaMeta = readPersonaMeta(profileDir);
    if (personaMeta.syncedSharedRevision >= sharedMeta.revision) return;

    const pendingRevokes = Object.entries(sharedMeta.revokedDomains)
      .filter(([, rev]) => rev > personaMeta.syncedSharedRevision)
      .map(([d]) => d);

    let personaState = await collectStorageStateOffline(context, personaMeta.origins);

    if (pendingRevokes.length > 0) {
      await clearDomainsOffline(
        context,
        personaState,
        pendingRevokes,
        personaMeta.privateDomains,
        personaMeta.origins,
      );
      personaState = await collectStorageStateOffline(context, personaMeta.origins);
    }

    const hydratedOrigins = [];
    if (sharedMeta.domains.length > 0) {
      const sharedDir = join(profilesRoot, SHARED_PROFILE_NAME);
      mkdirSync(sharedDir, { recursive: true });
      removeSingletonLocksInDir(sharedDir);

      const sharedCtx = await chromium.launchPersistentContext(
        sharedDir,
        buildContextLaunchOptions(guardProxy.url),
      );
      let sharedState = { cookies: [], origins: [] };
      try {
        sharedState = await collectStorageStateOffline(sharedCtx, sharedMeta.origins);
      } finally {
        try {
          await sharedCtx.close();
        } catch {
          // 忽略关闭异常
        }
      }

      const filteredShared = excludeDomainsFromStorageState(sharedState, personaMeta.privateDomains);
      if (filteredShared.cookies.length > 0 && typeof context.addCookies === "function") {
        await context.addCookies(filteredShared.cookies);
      }
      if (filteredShared.origins.length > 0) {
        await hydrateOriginsOffline(context, filteredShared.origins);
        for (const o of filteredShared.origins) {
          if (typeof o?.origin === "string") hydratedOrigins.push(o.origin);
        }
      }
    }

    const candidateOrigins = Array.from(new Set([...personaMeta.origins, ...hydratedOrigins]));
    const finalState = await collectStorageStateOffline(context, candidateOrigins);
    const finalSummary = summarizeStorageStateMeta(finalState);
    writePersonaMeta(profileDir, {
      ...finalSummary,
      privateDomains: personaMeta.privateDomains,
      syncedSharedRevision: sharedMeta.revision,
    });
  }

  async function ensurePersonaContext(safePersona, safeRunId, { preservePages = false } = {}) {
    if (currentContext && currentPersona === safePersona) {
      if (preservePages) {
        return { context: currentContext, page: activePage };
      }
      if (lastPagesOwnerRunId !== null && lastPagesOwnerRunId !== safeRunId) {
        const oldPages = [...(currentContext.pages?.() ?? [])];
        const freshPage = await currentContext.newPage();
        for (const p of oldPages) {
          if (p !== freshPage) {
            try {
              await p.close?.();
            } catch {
              // 忽略关闭旧页异常
            }
          }
        }
        if (freshPage.url?.() && freshPage.url() !== "about:blank") {
          await freshPage.goto?.("about:blank").catch(() => {});
        }
        activePage = freshPage;
        lastPagesOwnerRunId = safeRunId;
      } else {
        const pages = currentContext.pages?.() ?? [];
        if (!activePage || (typeof activePage.isClosed === "function" && activePage.isClosed())) {
          activePage = pages[0] ?? (await currentContext.newPage());
        }
        if (lastPagesOwnerRunId === null) {
          lastPagesOwnerRunId = safeRunId;
        }
      }
      return { context: currentContext, page: activePage };
    }

    await closeCurrentContext();
    const profileDir = join(profilesRoot, safePersona);
    mkdirSync(profileDir, { recursive: true });
    removeSingletonLocksInDir(profileDir);

    const context = await chromium.launchPersistentContext(
      profileDir,
      buildContextLaunchOptions(guardProxy.url),
    );
    let page;
    try {
      await syncSharedIntoPersonaContext(profileDir, context);
      await installContextGuards(context);
      const pages = context.pages?.() ?? [];
      page = pages[0] ?? (await context.newPage());
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
    currentContext = context;
    currentPersona = safePersona;
    activePage = page;
    lastPagesOwnerRunId = preservePages ? null : safeRunId;
    return { context, page };
  }

  async function executeAction({ persona, runId, step, action, params, signal }) {
    const { context, page } = await ensurePersonaContext(persona, runId);
    let currentPage = page;

    if (signal.aborted) {
      return { ok: false, action, finalUrl: currentPage.url?.() ?? "", title: "", error: "run_aborted" };
    }

    let status;
    let requestUrl;
    let screenshotRelPath;
    let tabs;

    switch (action) {
      case "navigate": {
        const target = typeof params.url === "string" ? params.url : "";
        const check = validateBrowserUrl(target);
        if (!check.ok) {
          return {
            ok: false,
            action,
            requestUrl: target,
            finalUrl: currentPage.url?.() ?? "",
            title: "",
            error: `ssrf_blocked:${check.reason}`,
          };
        }
        requestUrl = check.url;
        const response = await currentPage.goto(check.url, { waitUntil: "domcontentloaded" });
        status = response?.status?.();
        break;
      }

      case "click": {
        const locator = resolveTargetLocator(currentPage, params);
        let popupPage = null;
        const onNewPage = (newPage) => {
          if (newPage && newPage !== currentPage) {
            popupPage = newPage;
          }
        };
        context.on?.("page", onNewPage);
        try {
          await locator.click();
          if (!popupPage && typeof context.waitForEvent === "function") {
            const waited = await Promise.race([
              context.waitForEvent("page", { timeout: 150 }).catch(() => null),
              new Promise((r) => setTimeout(() => r(null), 150).unref?.()),
            ]);
            if (waited && waited !== currentPage) {
              popupPage = waited;
            }
          }
        } finally {
          context.off?.("page", onNewPage);
          context.removeListener?.("page", onNewPage);
        }
        if (popupPage) {
          currentPage = popupPage;
          activePage = currentPage;
          await currentPage.bringToFront?.().catch(() => {});
        }
        await currentPage.waitForLoadState?.("domcontentloaded").catch(() => {});
        break;
      }

      case "type": {
        const text = typeof params.text === "string" ? params.text : "";
        const locator = resolveTargetLocator(currentPage, params);
        await locator.fill(text);
        if (params.submit === true) {
          await currentPage.keyboard.press("Enter");
          await currentPage.waitForLoadState?.("domcontentloaded").catch(() => {});
        }
        break;
      }

      case "press": {
        const key = typeof params.key === "string" ? params.key.trim() : "";
        if (!key) throw new Error("press 需要提供 key");
        await currentPage.keyboard.press(key);
        break;
      }

      case "select": {
        const value = typeof params.value === "string" ? params.value : String(params.value ?? "");
        const locator = resolveTargetLocator(currentPage, params);
        await locator.selectOption(value);
        break;
      }

      case "scroll": {
        const direction = params.direction === "up" ? -1 : 1;
        const rawAmount = typeof params.amount === "number" && Number.isFinite(params.amount) ? params.amount : 600;
        const delta = Math.max(50, Math.min(3000, Math.abs(rawAmount))) * direction;
        await currentPage.mouse.wheel(0, delta);
        break;
      }

      case "wait": {
        if (typeof params.selector === "string" && params.selector.trim()) {
          const timeoutMs =
            typeof params.ms === "number" && Number.isFinite(params.ms)
              ? Math.max(100, Math.min(10_000, Math.floor(params.ms)))
              : 10_000;
          await currentPage.locator(params.selector.trim()).first().waitFor({ timeout: timeoutMs });
        } else {
          const ms = typeof params.ms === "number" && Number.isFinite(params.ms) ? params.ms : 1000;
          await currentPage.waitForTimeout(Math.max(50, Math.min(10_000, Math.floor(ms))));
        }
        break;
      }

      case "back": {
        await currentPage.goBack({ waitUntil: "domcontentloaded" });
        break;
      }

      case "tabs": {
        const pages = context.pages?.() ?? [currentPage];
        tabs = [];
        for (let i = 0; i < pages.length; i += 1) {
          const p = pages[i];
          const url = p.url?.() ?? "";
          let title = "";
          try {
            title = await p.title();
          } catch {
            title = "";
          }
          tabs.push({ index: i, url, title, active: p === currentPage });
        }
        break;
      }

      case "switch_tab": {
        const pages = context.pages?.() ?? [currentPage];
        const idx = params.index;
        if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
          throw new Error(`无效标签页索引: ${String(idx)}`);
        }
        currentPage = pages[idx];
        activePage = currentPage;
        await currentPage.bringToFront?.();
        break;
      }

      case "snapshot": {
        break;
      }

      case "screenshot": {
        const stepStr = String(step).padStart(2, "0");
        const runMediaDir = join(mediaRoot, runId);
        mkdirSync(runMediaDir, { recursive: true });
        const fileName = `step-${stepStr}.png`;
        const fullPath = join(runMediaDir, fileName);
        await currentPage.screenshot({ path: fullPath, fullPage: Boolean(params.fullPage) });
        screenshotRelPath = `${runId}/${fileName}`;
        break;
      }

      default:
        throw new Error(`不支持的浏览器动作: ${action}`);
    }

    if (signal.aborted) {
      return { ok: false, action, requestUrl, finalUrl: currentPage.url?.() ?? "", title: "", error: "run_aborted" };
    }

    const postUrl = currentPage.url?.() ?? "";
    if (postUrl && postUrl !== "about:blank") {
      const postCheck = validateBrowserUrl(postUrl);
      if (!postCheck.ok) {
        await currentPage.goto?.("about:blank").catch(() => {});
        return {
          ok: false,
          action,
          ...(requestUrl !== undefined ? { requestUrl } : {}),
          finalUrl: "about:blank",
          title: "",
          error: `ssrf_redirect_blocked:${postCheck.reason}`,
        };
      }
    }

    const captured = await capturePageState(currentPage);
    return {
      ok: true,
      action,
      ...(requestUrl !== undefined ? { requestUrl } : {}),
      finalUrl: captured.finalUrl,
      title: captured.title,
      ...(status !== undefined ? { status } : {}),
      snapshot: captured.snapshot,
      text: captured.text,
      ...(screenshotRelPath !== undefined ? { screenshotRelPath } : {}),
      ...(tabs !== undefined ? { tabs } : {}),
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/health") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, error: "method_not_allowed" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          activePersona: currentPersona,
          activeRunId: inFlightRun?.runId ?? null,
        });
        return;
      }

      const providedToken = extractBearerToken(req);
      if (!constantTimeTokenMatch(providedToken, expectedToken)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }

      if (pathname === "/profile/list") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, error: "method_not_allowed" });
          return;
        }
        const listed = listProfileMetas(profilesRoot);
        sendJson(res, 200, { ok: true, ...listed });
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }

      const body = await readJsonBody(req, MAX_BODY_BYTES);

      if (pathname === "/session/action") {
        let safePersona;
        let safeRunId;
        try {
          safePersona = sanitizePersonaDirName(body["persona"]);
          safeRunId = validateRunId(body["runId"]);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
          return;
        }

        const step = body["step"];
        if (typeof step !== "number" || !Number.isInteger(step) || step < 0 || step > 1000) {
          sendJson(res, 400, { ok: false, error: "step 必须是 0..1000 之间的整数" });
          return;
        }

        const action = body["action"];
        if (typeof action !== "string" || !action.trim()) {
          sendJson(res, 400, { ok: false, error: "action 必须是非空字符串" });
          return;
        }

        const params = body["params"] === undefined ? {} : body["params"];
        if (!isPlainObject(params)) {
          sendJson(res, 400, { ok: false, error: "params 必须是 JSON 对象" });
          return;
        }

        if (importInFlight || ehFetchInFlight) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }
        if (abortedRunIds.has(safeRunId) || retiredRunIds.has(safeRunId)) {
          sendJson(res, 409, { ok: false, error: "stale_run" });
          return;
        }
        if (inFlightRun !== null) {
          sendJson(res, 409, { ok: false, error: "stale_run" });
          return;
        }

        if (currentSessionRunId && currentSessionRunId !== safeRunId) {
          trackBoundedId(retiredRunIds, currentSessionRunId);
        }
        currentSessionRunId = safeRunId;
        const controller = new AbortController();
        inFlightRun = { runId: safeRunId, controller };
        clearIdleTimer();

        try {
          const result = await executeAction({
            persona: safePersona,
            runId: safeRunId,
            step,
            action: action.trim(),
            params,
            signal: controller.signal,
          });
          sendJson(res, 200, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 200, {
            ok: false,
            action: action.trim(),
            finalUrl: activePage?.url?.() ?? "",
            title: "",
            error: controller.signal.aborted ? "run_aborted" : message,
          });
        } finally {
          if (inFlightRun?.runId === safeRunId) {
            inFlightRun = null;
          }
          armIdleTimer();
        }
        return;
      }

      if (pathname === "/session/abort") {
        let safeRunId;
        try {
          safeRunId = validateRunId(body["runId"]);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
          return;
        }

        trackBoundedId(abortedRunIds, safeRunId);
        if (currentSessionRunId === safeRunId) {
          currentSessionRunId = null;
        }
        if (inFlightRun && inFlightRun.runId === safeRunId) {
          inFlightRun.controller.abort();
          try {
            await activePage?.goto?.("about:blank");
          } catch {
            // 忽略中断导航异常
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/session/close") {
        if (inFlightRun !== null || importInFlight || ehFetchInFlight) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }
        if (body["persona"] !== undefined) {
          let safePersona;
          try {
            safePersona = sanitizePersonaDirName(body["persona"]);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
            return;
          }
          if (currentPersona === safePersona) {
            await closeCurrentContext();
          }
        } else {
          await closeCurrentContext();
        }
        currentSessionRunId = null;
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/profile/import-storage-state") {
        if (inFlightRun !== null || importInFlight || ehFetchInFlight) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }

        const isShared = body["shared"] === true;
        if (isShared && body["persona"] !== undefined) {
          sendJson(res, 400, { ok: false, error: "shared 与 persona 不可同时指定" });
          return;
        }

        let safePersona = null;
        if (!isShared) {
          try {
            safePersona = sanitizePersonaDirName(body["persona"]);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
            return;
          }
        }

        const incoming = body["storageState"];
        if (
          !isPlainObject(incoming) ||
          !Array.isArray(incoming["cookies"]) ||
          (incoming["origins"] !== undefined && !Array.isArray(incoming["origins"]))
        ) {
          sendJson(res, 400, { ok: false, error: "storageState 必须包含 cookies 数组" });
          return;
        }

        importInFlight = true;
        try {
          await closeCurrentContext();

          const targetDirName = isShared ? SHARED_PROFILE_NAME : safePersona;
          const profileDir = join(profilesRoot, targetDirName);
          mkdirSync(profileDir, { recursive: true });
          removeSingletonLocksInDir(profileDir);

          const legacyStatePath = join(profileDir, ".yugang-storage-state.json");

          let legacyExisting = null;
          if (!isShared && existsSync(legacyStatePath)) {
            try {
              legacyExisting = JSON.parse(readFileSync(legacyStatePath, "utf8"));
            } catch {
              legacyExisting = null;
            }
          }

          const prevKnownOrigins = isShared
            ? readSharedMeta(profilesRoot).origins
            : readPersonaMeta(profileDir).origins;

          const importContext = await chromium.launchPersistentContext(
            profileDir,
            buildContextLaunchOptions(guardProxy.url),
          );
          let mergedMeta;
          try {
            const profileExisting = await collectStorageStateOffline(importContext, prevKnownOrigins);

            const combinedExisting = legacyExisting
              ? mergeStorageStates(legacyExisting, profileExisting)
              : profileExisting;
            const merged = mergeStorageStates(combinedExisting, incoming);

            if (merged.cookies.length > 0 && typeof importContext.addCookies === "function") {
              await importContext.addCookies(merged.cookies);
            }
            await hydrateOriginsOffline(importContext, merged.origins);

            mergedMeta = summarizeStorageStateMeta(merged);
          } finally {
            try {
              await importContext.close();
            } catch {
              // 忽略关闭异常
            }
            if (!isShared) {
              rmSync(legacyStatePath, { force: true });
            }
          }

          const incomingSummary = summarizeStorageStateMeta(incoming);

          if (isShared) {
            const prevShared = readSharedMeta(profilesRoot);
            const nextRevision = prevShared.revision + 1;
            const written = writeSharedMeta(profilesRoot, {
              revision: nextRevision,
              ...mergedMeta,
              revokedDomains: prevShared.revokedDomains,
            });
            sendJson(res, 200, {
              ok: true,
              shared: true,
              revision: written.revision,
              domains: written.domains,
              revokedDomains: written.revokedDomains,
              cookieCount: written.cookieCount,
              originCount: written.originCount,
            });
          } else {
            const prevPersona = readPersonaMeta(profileDir);
            const nextPrivateDomains = Array.from(
              new Set([...prevPersona.privateDomains, ...incomingSummary.domains]),
            ).sort();
            const written = writePersonaMeta(profileDir, {
              ...mergedMeta,
              privateDomains: nextPrivateDomains,
              syncedSharedRevision: prevPersona.syncedSharedRevision,
            });
            sendJson(res, 200, {
              ok: true,
              persona: safePersona,
              domains: written.domains,
              privateDomains: written.privateDomains,
              syncedSharedRevision: written.syncedSharedRevision,
              cookieCount: written.cookieCount,
              originCount: written.originCount,
            });
          }
        } finally {
          importInFlight = false;
        }
        return;
      }

      if (pathname === "/profile/shared/revoke") {
        if (inFlightRun !== null || importInFlight || ehFetchInFlight) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }

        let normDomain;
        try {
          normDomain = normalizeDomainRule(body["domain"]);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
          return;
        }

        importInFlight = true;
        try {
          await closeCurrentContext();

          const prevShared = readSharedMeta(profilesRoot);
          const sharedDir = join(profilesRoot, SHARED_PROFILE_NAME);
          mkdirSync(sharedDir, { recursive: true });
          removeSingletonLocksInDir(sharedDir);

          const sharedCtx = await chromium.launchPersistentContext(
            sharedDir,
            buildContextLaunchOptions(guardProxy.url),
          );
          let remainingMeta;
          let clearedStats = { removedCookies: 0, removedOrigins: 0 };
          try {
            const sharedExisting = await collectStorageStateOffline(sharedCtx, prevShared.origins);
            clearedStats = await clearDomainsOffline(
              sharedCtx,
              sharedExisting,
              [normDomain],
              [],
              prevShared.origins,
            );
            const afterState = await collectStorageStateOffline(sharedCtx, prevShared.origins);
            remainingMeta = summarizeStorageStateMeta(afterState);
          } finally {
            try {
              await sharedCtx.close();
            } catch {
              // 忽略关闭异常
            }
          }

          const nextRevision = prevShared.revision + 1;
          const nextRevoked = {
            ...prevShared.revokedDomains,
            [normDomain]: nextRevision,
          };
          const written = writeSharedMeta(profilesRoot, {
            revision: nextRevision,
            ...remainingMeta,
            revokedDomains: nextRevoked,
          });

          sendJson(res, 200, {
            ok: true,
            shared: true,
            domain: normDomain,
            revoked: normDomain,
            removedCookies: clearedStats.removedCookies,
            removedOrigins: clearedStats.removedOrigins,
            remainingDomains: written.domains,
            revision: written.revision,
            domains: written.domains,
            revokedDomains: written.revokedDomains,
            cookieCount: written.cookieCount,
            originCount: written.originCount,
          });
        } finally {
          importInFlight = false;
        }
        return;
      }

      if (pathname === "/eh/fetch") {
        if (inFlightRun !== null || importInFlight || ehFetchInFlight) {
          sendJson(res, 409, { ok: false, error: "busy" });
          return;
        }

        let safePersona;
        try {
          safePersona = sanitizePersonaDirName(body["persona"]);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad_request" });
          return;
        }

        const mode = body["mode"] === "image" ? "image" : body["mode"] === "html" ? "html" : null;
        if (!mode) {
          sendJson(res, 400, { ok: false, error: "invalid_mode" });
          return;
        }

        const rawUrl = typeof body["url"] === "string" ? body["url"] : "";
        const initialCheck = validateBrowserUrl(rawUrl);
        if (!initialCheck.ok) {
          sendJson(res, 400, { ok: false, error: `ssrf_blocked:${initialCheck.reason}` });
          return;
        }
        if (!isAllowedEhHost(initialCheck.hostname, mode)) {
          sendJson(res, 400, { ok: false, error: "eh_host_not_allowed" });
          return;
        }

        const rawTimeout = body["timeoutMs"];
        const timeoutMs =
          typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
            ? Math.max(2_000, Math.min(30_000, Math.floor(rawTimeout)))
            : 15_000;
        const maxBytes = mode === "image" ? MAX_EH_IMAGE_BYTES : MAX_EH_HTML_BYTES;

        ehFetchInFlight = true;
        clearIdleTimer();
        try {
          const { context } = await ensurePersonaContext(safePersona, null, { preservePages: true });
          if (!context.request || typeof context.request.get !== "function") {
            sendJson(res, 500, { ok: false, error: "context_request_unavailable" });
            return;
          }

          let currentUrl = initialCheck.url;
          let response = null;
          for (let hop = 0; hop <= MAX_EH_REDIRECTS; hop += 1) {
            response = await context.request.get(currentUrl, {
              timeout: timeoutMs,
              maxRedirects: 0,
            });
            const status = typeof response.status === "function" ? response.status() : 0;
            const respHeaders = typeof response.headers === "function" ? response.headers() : {};
            const location = typeof respHeaders["location"] === "string" ? respHeaders["location"].trim() : "";

            if (EH_REDIRECT_STATUSES.has(status) && location) {
              if (hop === MAX_EH_REDIRECTS) {
                sendJson(res, 400, { ok: false, error: "eh_too_many_redirects" });
                return;
              }
              let resolvedNext;
              try {
                resolvedNext = new URL(location, currentUrl).href;
              } catch {
                sendJson(res, 400, { ok: false, error: "eh_redirect_host_not_allowed" });
                return;
              }
              const nextCheck = validateBrowserUrl(resolvedNext);
              if (!nextCheck.ok || !isAllowedEhHost(nextCheck.hostname, mode)) {
                sendJson(res, 400, { ok: false, error: "eh_redirect_host_not_allowed" });
                return;
              }
              currentUrl = nextCheck.url;
              continue;
            }
            break;
          }

          const finalUrl =
            typeof response?.url === "function" && response.url() ? String(response.url()) : currentUrl;
          const finalCheck = validateBrowserUrl(finalUrl);
          if (!finalCheck.ok || !isAllowedEhHost(finalCheck.hostname, mode)) {
            sendJson(res, 400, { ok: false, error: "eh_redirect_host_not_allowed" });
            return;
          }

          const status = typeof response?.status === "function" ? response.status() : 0;
          const respHeaders = typeof response?.headers === "function" ? response.headers() : {};
          const contentTypeRaw = typeof respHeaders["content-type"] === "string" ? respHeaders["content-type"] : "";
          const contentType = contentTypeRaw.split(";")[0].trim().toLowerCase() || (mode === "image" ? "" : "text/html");

          if (mode === "image" && (status < 200 || status >= 300)) {
            sendJson(res, 422, { ok: false, error: "upstream_http_error", status, contentType });
            return;
          }

          if (mode === "image" && !contentType.startsWith("image/")) {
            sendJson(res, 422, { ok: false, error: "non_image_response", status, contentType });
            return;
          }

          const declaredLenRaw = respHeaders["content-length"];
          if (declaredLenRaw !== undefined) {
            const declaredLen = Number(declaredLenRaw);
            if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
              sendJson(res, 413, { ok: false, error: "response_too_large" });
              return;
            }
          }

          const rawBuf = Buffer.from(await response.body());
          if (rawBuf.byteLength > maxBytes) {
            sendJson(res, 413, { ok: false, error: "response_too_large" });
            return;
          }

          if (mode === "image") {
            if (rawBuf.byteLength === 0) {
              sendJson(res, 422, { ok: false, error: "empty_image_response", status });
              return;
            }
            if (!res.writableEnded) {
              res.writeHead(200, {
                "content-type": contentType,
                "content-length": String(rawBuf.byteLength),
                "x-eh-status": String(status),
                "x-eh-final-url": finalCheck.url,
                "x-eh-content-type": contentType,
                "x-eh-byte-length": String(rawBuf.byteLength),
              });
              res.end(rawBuf);
            }
            return;
          }

          sendJson(res, 200, {
            ok: true,
            status,
            finalUrl: finalCheck.url,
            contentType,
            bodyText: rawBuf.toString("utf8"),
          });
        } finally {
          ehFetchInFlight = false;
          armIdleTimer();
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { ok: false, error: "body_too_large" }, { connection: "close" });
        return;
      }
      if (err instanceof BadJsonError) {
        sendJson(res, 400, { ok: false, error: err.message });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : "internal_error",
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = addr && typeof addr !== "string" ? addr.port : port;

  return {
    port: boundPort,
    guardProxyUrl: guardProxy.url,
    server,
    async close() {
      clearIdleTimer();
      await closeCurrentContext();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      await guardProxy.close();
    },
  };
}

async function main() {
  try {
    await import("playwright");
  } catch (err) {
    console.error(
      `[browser-server] 启动失败：缺少 playwright 依赖 (${err instanceof Error ? err.message : String(err)})`,
    );
    process.exit(1);
  }

  const srv = await createBrowserServer();
  console.log(`[browser-server] listening on port ${srv.port} (guard proxy: ${srv.guardProxyUrl})`);

  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[browser-server] fatal:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
