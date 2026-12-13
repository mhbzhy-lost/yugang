/**
 * 隔离浏览器 Sidecar 的非敏感 Profile 元数据读写（零凭据明文，权限 0600）。
 */
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SHARED_PROFILE_NAME } from "./ssrf.mjs";

export const SHARED_META_FILENAME = ".yugang-shared-meta.json";
export const PERSONA_META_FILENAME = ".yugang-profile-meta.json";

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  const set = new Set();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      set.add(item.trim().toLowerCase());
    }
  }
  return Array.from(set).sort();
}

function normalizeOrigins(value) {
  if (!Array.isArray(value)) return [];
  const set = new Set();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) continue;
    try {
      const u = new URL(item.trim());
      if (u.protocol === "http:" || u.protocol === "https:") {
        set.add(u.origin);
      }
    } catch {
      // 忽略非法 origin
    }
  }
  return Array.from(set).sort();
}

function normalizeNonNegInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizeRevokedDomains(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof k === "string" && k.trim() && typeof v === "number" && Number.isInteger(v) && v > 0) {
      out[k.trim().toLowerCase()] = v;
    }
  }
  return out;
}

function writeJsonAtomic(dir, filename, payload) {
  mkdirSync(dir, { recursive: true });
  const targetPath = join(dir, filename);
  const tmpPath = join(dir, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function readSharedMeta(profilesRoot) {
  const sharedDir = join(profilesRoot, SHARED_PROFILE_NAME);
  const metaPath = join(sharedDir, SHARED_META_FILENAME);
  if (!existsSync(metaPath)) {
    return {
      exists: false,
      revision: 0,
      domains: [],
      origins: [],
      revokedDomains: {},
      cookieCount: 0,
      originCount: 0,
      updatedAt: null,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    return {
      exists: true,
      revision: normalizeNonNegInt(parsed?.revision),
      domains: normalizeStringArray(parsed?.domains),
      origins: normalizeOrigins(parsed?.origins),
      revokedDomains: normalizeRevokedDomains(parsed?.revokedDomains),
      cookieCount: normalizeNonNegInt(parsed?.cookieCount),
      originCount: normalizeNonNegInt(parsed?.originCount),
      updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return {
      exists: false,
      revision: 0,
      domains: [],
      origins: [],
      revokedDomains: {},
      cookieCount: 0,
      originCount: 0,
      updatedAt: null,
    };
  }
}

export function writeSharedMeta(profilesRoot, meta) {
  const sharedDir = join(profilesRoot, SHARED_PROFILE_NAME);
  const payload = {
    revision: normalizeNonNegInt(meta?.revision),
    domains: normalizeStringArray(meta?.domains),
    origins: normalizeOrigins(meta?.origins),
    revokedDomains: normalizeRevokedDomains(meta?.revokedDomains),
    cookieCount: normalizeNonNegInt(meta?.cookieCount),
    originCount: normalizeNonNegInt(meta?.originCount),
    updatedAt: typeof meta?.updatedAt === "string" ? meta.updatedAt : new Date().toISOString(),
  };
  writeJsonAtomic(sharedDir, SHARED_META_FILENAME, payload);
  return { exists: true, ...payload };
}

export function readPersonaMeta(profileDir) {
  const metaPath = join(profileDir, PERSONA_META_FILENAME);
  if (!existsSync(metaPath)) {
    return {
      exists: false,
      domains: [],
      origins: [],
      privateDomains: [],
      syncedSharedRevision: 0,
      cookieCount: 0,
      originCount: 0,
      updatedAt: null,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    const domains = normalizeStringArray(parsed?.domains);
    // 旧版迁移规则：文件存在且缺 privateDomains 字段时，继承既有 domains 为 privateDomains，syncedSharedRevision = 0
    const hasPrivateDomains = Array.isArray(parsed?.privateDomains);
    const privateDomains = hasPrivateDomains ? normalizeStringArray(parsed.privateDomains) : [...domains];
    const syncedSharedRevision = hasPrivateDomains ? normalizeNonNegInt(parsed?.syncedSharedRevision) : 0;
    return {
      exists: true,
      domains,
      origins: normalizeOrigins(parsed?.origins),
      privateDomains,
      syncedSharedRevision,
      cookieCount: normalizeNonNegInt(parsed?.cookieCount),
      originCount: normalizeNonNegInt(parsed?.originCount),
      updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
    };
  } catch {
    return {
      exists: false,
      domains: [],
      origins: [],
      privateDomains: [],
      syncedSharedRevision: 0,
      cookieCount: 0,
      originCount: 0,
      updatedAt: null,
    };
  }
}

export function writePersonaMeta(profileDir, meta) {
  const payload = {
    updatedAt: typeof meta?.updatedAt === "string" ? meta.updatedAt : new Date().toISOString(),
    domains: normalizeStringArray(meta?.domains),
    origins: normalizeOrigins(meta?.origins),
    privateDomains: normalizeStringArray(meta?.privateDomains),
    syncedSharedRevision: normalizeNonNegInt(meta?.syncedSharedRevision),
    cookieCount: normalizeNonNegInt(meta?.cookieCount),
    originCount: normalizeNonNegInt(meta?.originCount),
  };
  writeJsonAtomic(profileDir, PERSONA_META_FILENAME, payload);
  return { exists: true, ...payload };
}

export function listProfileMetas(profilesRoot) {
  const shared = readSharedMeta(profilesRoot);
  const personas = [];
  if (existsSync(profilesRoot)) {
    let entries = [];
    try {
      entries = readdirSync(profilesRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      if (name.startsWith(".") || name.toLowerCase() === SHARED_PROFILE_NAME) continue;
      const meta = readPersonaMeta(join(profilesRoot, name));
      personas.push({
        persona: name,
        ...meta,
      });
    }
  }
  personas.sort((a, b) => a.persona.localeCompare(b.persona));
  return { shared, personas };
}
