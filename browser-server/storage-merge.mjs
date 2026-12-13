/**
 * Playwright `storageState({ indexedDB: true })` 增量合并与会话 Cookie 持久化提升。
 *
 * 纯函数实现，不修改入参对象，不输出任何敏感值。
 */

import { domainMatches, normalizeDomainRule } from "./ssrf.mjs";

const SESSION_COOKIE_TTL_SEC = 90 * 86_400;

function cloneCookie(raw, nowSec, promoteSession) {
  const path = typeof raw.path === "string" && raw.path.length > 0 ? raw.path : "/";
  const rawExpires = raw.expires;
  let expires = typeof rawExpires === "number" && Number.isFinite(rawExpires) ? rawExpires : -1;
  if (promoteSession && expires <= 0) {
    expires = nowSec + SESSION_COOKIE_TTL_SEC;
  }
  return {
    ...raw,
    path,
    expires,
  };
}

function cloneOrigin(raw) {
  const localStorage = Array.isArray(raw.localStorage)
    ? raw.localStorage.map((item) => ({ name: String(item.name), value: String(item.value) }))
    : [];
  const cloned = {
    origin: String(raw.origin),
    localStorage,
  };
  if (Array.isArray(raw.indexedDB)) {
    cloned.indexedDB = raw.indexedDB.map((db) => structuredClone(db));
  }
  return cloned;
}

function mergeOriginEntry(baseOrigin, nextOrigin) {
  const merged = cloneOrigin(baseOrigin);

  const lsMap = new Map();
  for (const item of merged.localStorage) {
    lsMap.set(item.name, item);
  }
  if (Array.isArray(nextOrigin.localStorage)) {
    for (const item of nextOrigin.localStorage) {
      const name = String(item.name);
      lsMap.set(name, { name, value: String(item.value) });
    }
  }
  merged.localStorage = Array.from(lsMap.values());

  if (Array.isArray(merged.indexedDB) || Array.isArray(nextOrigin.indexedDB)) {
    const idbMap = new Map();
    for (const db of merged.indexedDB ?? []) {
      idbMap.set(String(db.name), structuredClone(db));
    }
    for (const db of nextOrigin.indexedDB ?? []) {
      idbMap.set(String(db.name), structuredClone(db));
    }
    merged.indexedDB = Array.from(idbMap.values());
  }

  return merged;
}

/**
 * 将 incoming 的登录态增量合并到 existing 中：
 * - 保留原有不同站点 Cookie 与 Origin 数据
 * - Cookie 按 `(domain, path, name)` 精确覆盖
 * - 将 incoming 中的会话 Cookie（`expires <= 0` 或缺失）提升为 +90 天持久过期时间
 * - 同 Origin 下的 `localStorage` 按 `name`、`indexedDB` 按数据库 `name` 增量合并
 *
 * @param {{ cookies?: Array<any>; origins?: Array<any> } | null | undefined} existing
 * @param {{ cookies?: Array<any>; origins?: Array<any> }} incoming
 * @param {number} [nowSec]
 * @returns {{ cookies: Array<any>; origins: Array<any> }}
 */
export function mergeStorageStates(existing, incoming, nowSec = Math.floor(Date.now() / 1000)) {
  const cookieMap = new Map();
  for (const c of existing?.cookies ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    const cloned = cloneCookie(c, nowSec, false);
    cookieMap.set(`${cloned.domain}\0${cloned.path}\0${cloned.name}`, cloned);
  }

  for (const c of incoming?.cookies ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    const cloned = cloneCookie(c, nowSec, true);
    cookieMap.set(`${cloned.domain}\0${cloned.path}\0${cloned.name}`, cloned);
  }

  const originMap = new Map();
  for (const o of existing?.origins ?? []) {
    if (!o || typeof o.origin !== "string") continue;
    originMap.set(o.origin, cloneOrigin(o));
  }

  for (const o of incoming?.origins ?? []) {
    if (!o || typeof o.origin !== "string") continue;
    const prev = originMap.get(o.origin);
    originMap.set(o.origin, prev ? mergeOriginEntry(prev, o) : cloneOrigin(o));
  }

  return {
    cookies: Array.from(cookieMap.values()),
    origins: Array.from(originMap.values()),
  };
}

/**
 * 提取非敏感统计元数据（不含任何 cookie value 或 localStorage value）。
 * @param {{ cookies?: Array<any>; origins?: Array<any> }} state
 * @returns {{ domains: string[]; cookieCount: number; originCount: number }}
 */
export function summarizeStorageStateMeta(state) {
  const domains = new Set();
  const originUrls = new Set();
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  const origins = Array.isArray(state?.origins) ? state.origins : [];

  for (const c of cookies) {
    if (typeof c?.domain === "string" && c.domain.trim()) {
      domains.add(c.domain.trim().replace(/^\./, "").toLowerCase());
    }
  }
  for (const o of origins) {
    if (typeof o?.origin === "string") {
      try {
        const u = new URL(o.origin);
        const host = u.hostname.toLowerCase();
        if (host) domains.add(host);
        if (u.protocol === "http:" || u.protocol === "https:") {
          originUrls.add(u.origin);
        }
      } catch {
        // ignore invalid origin
      }
    }
  }

  return {
    domains: Array.from(domains).sort(),
    origins: Array.from(originUrls).sort(),
    cookieCount: cookies.length,
    originCount: origins.length,
  };
}

function normalizeRulesList(domains) {
  if (!Array.isArray(domains)) return [];
  const rules = [];
  for (const d of domains) {
    if (typeof d !== "string") continue;
    try {
      rules.push(normalizeDomainRule(d));
    } catch {
      // ignore invalid rule
    }
  }
  return rules;
}

function matchesAnyDomain(candidate, rules) {
  if (!candidate || rules.length === 0) return false;
  for (const rule of rules) {
    if (domainMatches(candidate, rule)) return true;
  }
  return false;
}

function extractOriginHostname(originUrl) {
  if (typeof originUrl !== "string") return null;
  try {
    const host = new URL(originUrl).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/**
 * 仅保留 Cookie `domain` 或 Origin `hostname` 命中任一 `allowedDomains` 的条目（不修改入参）。
 */
export function filterStorageStateByDomains(state, allowedDomains) {
  const rules = normalizeRulesList(allowedDomains);
  if (rules.length === 0) {
    return { cookies: [], origins: [] };
  }
  const cookies = [];
  for (const c of state?.cookies ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    if (matchesAnyDomain(c.domain, rules)) {
      cookies.push(structuredClone(c));
    }
  }
  const origins = [];
  for (const o of state?.origins ?? []) {
    const host = extractOriginHostname(o?.origin);
    if (host && matchesAnyDomain(host, rules)) {
      origins.push(cloneOrigin(o));
    }
  }
  return { cookies, origins };
}

/**
 * 剔除命中任一 `excludedDomains` 的 Cookie 与 Origin（不修改入参，保留 Cookie 原样字段）。
 */
export function excludeDomainsFromStorageState(state, excludedDomains) {
  const rules = normalizeRulesList(excludedDomains);
  const cookies = [];
  for (const c of state?.cookies ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    if (!matchesAnyDomain(c.domain, rules)) {
      cookies.push(structuredClone(c));
    }
  }
  const origins = [];
  for (const o of state?.origins ?? []) {
    const host = extractOriginHostname(o?.origin);
    if (!host) continue;
    if (!matchesAnyDomain(host, rules)) {
      origins.push(cloneOrigin(o));
    }
  }
  return { cookies, origins };
}

/**
 * 列出命中 `targetDomains` 且未命中 `protectedDomains` 的待清除 Cookie 原样条目与 Origin URL 列表。
 */
export function findMatchingDomainsInState(state, targetDomains, protectedDomains = []) {
  const targetRules = normalizeRulesList(targetDomains);
  const protectedRules = normalizeRulesList(protectedDomains);
  if (targetRules.length === 0) {
    return { cookies: [], origins: [] };
  }
  const cookies = [];
  for (const c of state?.cookies ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    if (matchesAnyDomain(c.domain, targetRules) && !matchesAnyDomain(c.domain, protectedRules)) {
      cookies.push(structuredClone(c));
    }
  }
  const origins = [];
  const seenOrigins = new Set();
  for (const o of state?.origins ?? []) {
    const host = extractOriginHostname(o?.origin);
    if (!host) continue;
    if (matchesAnyDomain(host, targetRules) && !matchesAnyDomain(host, protectedRules)) {
      if (!seenOrigins.has(o.origin)) {
        seenOrigins.add(o.origin);
        origins.push(o.origin);
      }
    }
  }
  return { cookies, origins };
}
