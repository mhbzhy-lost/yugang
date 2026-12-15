/**
 * 隔离浏览器侧车登录态同步模块（单 profile）。
 *
 * 将本机 Playwright 导出的 `storageState({ indexedDB: true })`（或外部 Cookie 导入解析结果）落到
 * `var/browser-profiles/default/storage-state.json`（严格 `0600`），远端经 `ssh <host>` 先读合并再由 stdin
 * 投递、`umask 077` + `tmp` + `mv` 原子落盘。容器内 agent-browser 在下轮新 daemon 首次启动时自动 `state load`，
 * 不依赖容器内任何 HTTP 端口；命令行参数、日志与错误提示零明文泄露。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../lib/fs.ts";
import { BROWSER_PROFILES_ROOT } from "../paths.ts";

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_REMOTE_PROFILES_ROOT = "~/yugang/var/browser-profiles";
const DEFAULT_PROFILE_DIRNAME = "default";
export const STORAGE_STATE_FILENAME = "storage-state.json";
const DEFAULT_TIMEOUT_MS = 60_000;

const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const SAFE_TILDE_DIR_RE = /^~(\/[a-zA-Z0-9._-]+)+$/;
const SAFE_PLAIN_PATH_RE = /^\/[a-zA-Z0-9_./-]+$/;

/** 远端 `cat` 未命中文件时的 stderr 特征（macOS / Linux coreutils 一致）。 */
const REMOTE_MISSING_FILE_RE = /No such file|not found|does not exist/i;

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface StorageStateLocalStorageEntry {
  name: string;
  value: string;
}

export interface StorageStateOrigin {
  origin: string;
  localStorage: StorageStateLocalStorageEntry[];
  indexedDB?: unknown[];
}

export interface StorageStatePayload {
  cookies: StorageStateCookie[];
  origins: StorageStateOrigin[];
}

export interface StorageStateSummary {
  domains: string[];
  cookieCount: number;
  originCount: number;
}

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  stdin: string,
  timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface WriteSharedStorageStateOptions {
  /** `storage-state.json` 所在目录；缺省 `<BROWSER_PROFILES_ROOT>/default`。 */
  readonly profileDir?: string;
  /** 覆盖写：跳过与既有登录态合并。 */
  readonly replace?: boolean;
}

export interface PushStorageStateOverSshOptions {
  /** `ssh` 目标（主机别名 / `user@host`），按 `SAFE_SSH_HOST_RE` 校验。 */
  readonly sshTarget: string;
  /** 远端 profile 根目录（`default/` 的父目录）；缺省 `~/yugang/var/browser-profiles`。 */
  readonly remoteRoot?: string;
  /** 覆盖写：跳过读取远端既有登录态。 */
  readonly replace?: boolean;
  readonly execRunner?: ExecRunner;
  readonly timeoutMs?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateCookie(raw: unknown, index: number): StorageStateCookie {
  if (!isPlainObject(raw)) {
    throw new Error(`cookies[${index}] 必须是对象`);
  }
  if (typeof raw["name"] !== "string" || raw["name"].length === 0) {
    throw new Error(`cookies[${index}].name 必须是非空字符串`);
  }
  if (typeof raw["value"] !== "string") {
    throw new Error(`cookies[${index}].value 必须是字符串`);
  }
  if (typeof raw["domain"] !== "string" || raw["domain"].trim().length === 0) {
    throw new Error(`cookies[${index}].domain 必须是非空字符串`);
  }
  if (raw["path"] !== undefined && typeof raw["path"] !== "string") {
    throw new Error(`cookies[${index}].path 必须是字符串`);
  }
  if (
    raw["expires"] !== undefined &&
    (typeof raw["expires"] !== "number" || !Number.isFinite(raw["expires"]))
  ) {
    throw new Error(`cookies[${index}].expires 必须是有限数字`);
  }
  return raw as unknown as StorageStateCookie;
}

function validateOrigin(raw: unknown, index: number): StorageStateOrigin {
  if (!isPlainObject(raw)) {
    throw new Error(`origins[${index}] 必须是对象`);
  }
  if (typeof raw["origin"] !== "string" || raw["origin"].trim().length === 0) {
    throw new Error(`origins[${index}].origin 必须是非空字符串`);
  }

  const rawLocalStorage = raw["localStorage"];
  if (rawLocalStorage !== undefined && !Array.isArray(rawLocalStorage)) {
    throw new Error(`origins[${index}].localStorage 必须是数组`);
  }
  const localStorage: StorageStateLocalStorageEntry[] = [];
  if (Array.isArray(rawLocalStorage)) {
    for (let j = 0; j < rawLocalStorage.length; j += 1) {
      const entry = rawLocalStorage[j];
      if (!isPlainObject(entry)) {
        throw new Error(`origins[${index}].localStorage[${j}] 必须是对象`);
      }
      if (typeof entry["name"] !== "string" || typeof entry["value"] !== "string") {
        throw new Error(`origins[${index}].localStorage[${j}] 必须包含字符串 name 与 value`);
      }
      localStorage.push({ name: entry["name"], value: entry["value"] });
    }
  }

  const rawIndexedDb = raw["indexedDB"];
  if (rawIndexedDb !== undefined) {
    if (!Array.isArray(rawIndexedDb)) {
      throw new Error(`origins[${index}].indexedDB 必须是数组`);
    }
    for (let j = 0; j < rawIndexedDb.length; j += 1) {
      if (!isPlainObject(rawIndexedDb[j])) {
        throw new Error(`origins[${index}].indexedDB[${j}] 必须是对象`);
      }
    }
  }

  return {
    origin: raw["origin"],
    localStorage,
    ...(rawIndexedDb !== undefined ? { indexedDB: rawIndexedDb } : {}),
  };
}

/**
 * 校验 Playwright `storageState({ indexedDB: true })` 结构，拒绝畸形数据且不在异常中泄露敏感值。
 * 会话 Cookie 的 `expires: -1` 原样保留（agent-browser `state load` 直接按 Playwright 语义回放）。
 */
export function validateStorageState(raw: unknown): StorageStatePayload {
  if (!isPlainObject(raw)) {
    throw new Error("storageState 必须是 JSON 对象");
  }
  if (!Array.isArray(raw["cookies"])) {
    throw new Error("storageState.cookies 必须是数组");
  }
  if (raw["origins"] !== undefined && !Array.isArray(raw["origins"])) {
    throw new Error("storageState.origins 必须是数组");
  }

  const cookies = raw["cookies"].map((c, idx) => validateCookie(c, idx));
  const origins = Array.isArray(raw["origins"])
    ? raw["origins"].map((o, idx) => validateOrigin(o, idx))
    : [];

  return { cookies, origins };
}

function toFiniteNumber(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : NaN;
  }
  if (typeof value === "string" && value.trim()) {
    return Number(value.trim());
  }
  return NaN;
}

/**
 * 过期时间规范化：`expirationDate`（Cookie-Editor）优先，其次 `expires`（Playwright）；
 * 浮点或整数 Unix 秒一律向下取整，缺失 / 非数值 / `<= 0`（会话 Cookie）统一为 `-1`。
 */
function normalizeExternalExpires(expirationDate: unknown, expires: unknown): number {
  const primary = toFiniteNumber(expirationDate);
  const candidate = Number.isFinite(primary) ? primary : toFiniteNumber(expires);
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return -1;
  }
  return Math.floor(candidate);
}

/**
 * `sameSite` 规范化（忽略大小写）：`strict` → `Strict`；`none` / `no_restriction` 在 `secure` 时为 `None`，否则降为 `Lax`；其余 → `Lax`。
 */
function normalizeExternalSameSite(raw: unknown, secure: boolean): StorageStateCookie["sameSite"] {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "strict") {
    return "Strict";
  }
  if (value === "none" || value === "no_restriction") {
    return secure ? "None" : "Lax";
  }
  return "Lax";
}

/**
 * 把外部 Cookie 条目（Playwright / Cookie-Editor 通用字段）收敛为 storageState Cookie 结构；
 * 非对象原样透传，交给 `validateStorageState` 抛出按下标定位的错误（绝不回显任何值）。
 */
function normalizeExternalCookie(raw: unknown): unknown {
  if (!isPlainObject(raw)) {
    return raw;
  }
  const secure = raw["secure"] === true;
  const path = typeof raw["path"] === "string" && raw["path"].length > 0 ? raw["path"] : "/";
  return {
    name: raw["name"],
    value: raw["value"],
    domain: raw["domain"],
    path,
    expires: normalizeExternalExpires(raw["expirationDate"], raw["expires"]),
    httpOnly: raw["httpOnly"] === true,
    secure,
    sameSite: normalizeExternalSameSite(raw["sameSite"], secure),
  };
}

function looksLikeNetscapeCookiesTxt(rawNoBom: string): boolean {
  return rawNoBom.startsWith("# Netscape HTTP Cookie File") || rawNoBom.startsWith("#HttpOnly_");
}

function parseJsonCookiesInput(parsed: unknown): StorageStatePayload {
  // 开源版 Cookie-Editor（cgagnier/Moustachauve）「Export as JSON」：顶层数组
  if (Array.isArray(parsed)) {
    return validateStorageState({ cookies: parsed.map(normalizeExternalCookie), origins: [] });
  }
  if (!isPlainObject(parsed)) {
    throw new Error("无法识别的 Cookie 导出格式：JSON 顶层既不是对象也不是数组");
  }

  // Playwright storageState：{ cookies: [...], origins?: [...] }
  if (Array.isArray(parsed["cookies"])) {
    return validateStorageState({
      cookies: parsed["cookies"].map(normalizeExternalCookie),
      origins: Array.isArray(parsed["origins"]) ? parsed["origins"] : [],
    });
  }

  // 闭源加密导出（如 Hotcleaner Cookie Editor 的 { url, version, data }）：不含明文 cookies 数组
  if (typeof parsed["data"] === "string") {
    throw new Error(
      "检测到加密格式的 Cookie 导出文件（不含明文 cookies 数组）；请取消密码加密后重新导出，或换用开源版 Cookie-Editor（cgagnier）导出明文 JSON",
    );
  }
  throw new Error("无法识别的 Cookie 导出格式：JSON 对象缺少 cookies 数组");
}

/**
 * 解析外部 Cookie 导入正文为 storageState，只接受两种 JSON 格式：
 * 1. Playwright `storageState` JSON（`{ cookies, origins? }`，Cookie 项可含 `expirationDate` 与任意大小写 `sameSite`）；
 * 2. 开源版 Cookie-Editor（cgagnier/Moustachauve）JSON 数组。
 *
 * Netscape `cookies.txt` 纯文本一律拒绝（会话 Cookie 无法可靠表达且易丢字段），提示改用 Cookie-Editor / Playwright 导出 JSON。
 * 规范化：`expirationDate` / `expires` 向下取整，缺失或 `<= 0` 记为 `-1`；`sameSite` 忽略大小写归一到
 * `Strict` / `Lax` / `None`（`None` 仅在 `secure` 时保留）；最终一律过 `validateStorageState`。
 * 任何错误分支都不回显原始正文或任何 Cookie 值。
 */
export function parseExternalCookiesJson(rawText: string): StorageStatePayload {
  if (typeof rawText !== "string") {
    throw new Error("Cookie 导入内容必须是字符串");
  }
  const noBom = rawText.replace(/^\uFEFF/, "");
  const trimmed = noBom.trim();
  if (!trimmed) {
    throw new Error("Cookie 导入内容为空");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (looksLikeNetscapeCookiesTxt(trimmed)) {
      throw new Error(
        "不再支持 Netscape cookies.txt 纯文本：请在 Cookie-Editor（cgagnier/Moustachauve）或 Playwright storageState 中改用「Export as JSON」导出 JSON 后重试",
      );
    }
    throw new Error("无法识别的 Cookie 导出格式：正文不是合法 JSON（也不接受 cookies.txt 纯文本，请用 Cookie-Editor / Playwright 导出 JSON）");
  }
  return parseJsonCookiesInput(parsed);
}

function cookieKey(cookie: StorageStateCookie): string {
  return `${cookie.domain}|${cookie.path ?? "/"}|${cookie.name}`;
}

/**
 * 按 `(domain, path, name)` 合并 Cookie、按 origin 合并 `localStorage` / `indexedDB`（按 `name` 覆盖），
 * 新值优先、既有站点登录态全部保留，会话 Cookie 的 `expires: -1` 原样透传。输入不被改写。
 */
export function mergeStorageStatesSimple(
  existing: StorageStatePayload | undefined,
  incoming: StorageStatePayload,
): StorageStatePayload {
  if (!existing) {
    return validateStorageState(incoming);
  }

  const cookies = new Map<string, StorageStateCookie>();
  for (const cookie of existing.cookies) cookies.set(cookieKey(cookie), { ...cookie });
  for (const cookie of incoming.cookies) cookies.set(cookieKey(cookie), { ...cookie });

  const origins = new Map<string, StorageStateOrigin>();
  for (const origin of existing.origins) {
    origins.set(origin.origin, {
      origin: origin.origin,
      localStorage: origin.localStorage.map((e) => ({ ...e })),
      ...(origin.indexedDB !== undefined
        ? { indexedDB: origin.indexedDB.map((db) => (isPlainObject(db) ? { ...db } : db)) }
        : {}),
    });
  }
  for (const origin of incoming.origins) {
    const merged = origins.get(origin.origin);
    if (!merged) {
      origins.set(origin.origin, {
        origin: origin.origin,
        localStorage: origin.localStorage.map((e) => ({ ...e })),
        ...(origin.indexedDB !== undefined ? { indexedDB: origin.indexedDB.map((db) => db) } : {}),
      });
      continue;
    }
    const localStorage = new Map<string, StorageStateLocalStorageEntry>();
    for (const entry of merged.localStorage) localStorage.set(entry.name, entry);
    for (const entry of origin.localStorage) localStorage.set(entry.name, { ...entry });
    merged.localStorage = Array.from(localStorage.values());

    if (origin.indexedDB !== undefined) {
      const byName = new Map<string, unknown>();
      for (const db of merged.indexedDB ?? []) {
        if (isPlainObject(db) && typeof db["name"] === "string") byName.set(db["name"], db);
      }
      for (const db of origin.indexedDB) {
        if (isPlainObject(db) && typeof db["name"] === "string") byName.set(db["name"], db);
      }
      merged.indexedDB = Array.from(byName.values());
    }
  }

  return validateStorageState({ cookies: Array.from(cookies.values()), origins: Array.from(origins.values()) });
}

/**
 * 提取非敏感统计摘要（去重域名、Cookie 数量、Origin 数量），绝不触碰任何敏感明文值。
 */
export function summarizeStorageState(state: StorageStatePayload): StorageStateSummary {
  const domains = new Set<string>();

  for (const cookie of state.cookies) {
    const clean = cookie.domain.trim().replace(/^\./, "").toLowerCase();
    if (clean) domains.add(clean);
  }
  for (const originEntry of state.origins) {
    try {
      const host = new URL(originEntry.origin).hostname.toLowerCase();
      if (host) domains.add(host);
    } catch {
      // 忽略无法解析为 URL 的 origin
    }
  }

  return {
    domains: Array.from(domains).sort(),
    cookieCount: state.cookies.length,
    originCount: state.origins.length,
  };
}

/**
 * 将摘要格式化为终端可读文本（仅含目标路径、域名列表与计数，零明文泄露）。
 */
export function formatStorageStateSummary(summary: StorageStateSummary & { readonly target?: string }): string {
  const lines: string[] = [];
  if (summary.target) {
    lines.push(`目标: ${summary.target}`);
  }
  lines.push(`域名 (${summary.domains.length}): ${summary.domains.length ? summary.domains.join(", ") : "无"}`);
  lines.push(`Cookie 数量: ${summary.cookieCount}`);
  lines.push(`Origin 数量: ${summary.originCount}`);
  return lines.join("\n");
}

/** 读取并校验既有 `storage-state.json`；文件缺失 / 空文件视为无既有登录态，损坏则 fail closed 提示 `--replace`。 */
function readExistingStorageState(filePath: string): StorageStatePayload | undefined {
  if (!existsSync(filePath)) return undefined;
  const text = readFileSync(filePath, "utf8");
  if (!text.trim()) return undefined;
  try {
    return validateStorageState(JSON.parse(text));
  } catch {
    throw new Error(`现有登录态文件无法解析（${STORAGE_STATE_FILENAME}），请确认后用 --replace 覆盖`);
  }
}

/**
 * 原子写 `var/browser-profiles/default/storage-state.json`（严格 `0600`、目录 `0700`），非 `replace` 时先与既有登录态内存合并。
 * 下轮新 `runId` 启动 daemon 时由 sidecar 自动 `state load` 热生效，无需重启容器。
 */
export function writeSharedStorageState(
  state: StorageStatePayload,
  options: WriteSharedStorageStateOptions = {},
): { path: string; summary: StorageStateSummary } {
  const profileDir = options.profileDir ?? join(BROWSER_PROFILES_ROOT, DEFAULT_PROFILE_DIRNAME);
  const filePath = join(profileDir, STORAGE_STATE_FILENAME);
  const incoming = validateStorageState(state);
  const merged = options.replace ? incoming : mergeStorageStatesSimple(readExistingStorageState(filePath), incoming);

  writeJsonAtomic(filePath, merged, { fileMode: 0o600, dirMode: 0o700 });

  return { path: filePath, summary: summarizeStorageState(merged) };
}

function validateSshTarget(sshTarget: string): string {
  const trimmed = sshTarget.trim();
  if (!SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new Error("非法 sshTarget：仅允许主机别名或 user@host（字母数字 . _ @ -，≤128 字符）");
  }
  return trimmed;
}

/** 原文校验（不 trim，含空白的路径一律拒绝），通过后去掉尾部 `/`。 */
function validateRemoteRoot(remoteRoot: string): string {
  if (!SAFE_TILDE_DIR_RE.test(remoteRoot) && !SAFE_PLAIN_PATH_RE.test(remoteRoot)) {
    throw new Error("非法 remoteRoot：仅允许 ~/path 或 /path 形式（字母数字 . _ / -，不允许空白、引号或 shell 元字符）");
  }
  return remoteRoot.replace(/\/+$/, "");
}

/**
 * 远端原子落盘脚本：固定文本经 `sh -c` 执行，目录走位置参数 `$1`，载荷只经 stdin；`umask 077` 保证目录 `0700` / 文件 `0600`，
 * 同目录 `.tmp.$$` 写完后 `mv -f` 原子替换，最后显式 `chmod 600` 钉回权限。脚本不得含单引号（远端 shell 以单引号包裹整段脚本）。
 */
function buildRemoteWriteScript(): string {
  return [
    "umask 077",
    'mkdir -p "$1"',
    'f="$1/storage-state.json"',
    't="$f.tmp.$$"',
    'cat > "$t"',
    'mv -f "$t" "$f"',
    'chmod 600 "$f"',
  ].join(" && ");
}

function defaultExecRunner(
  cmd: string,
  args: readonly string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      reject(new Error(`执行 ${cmd} 超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {
      // 进程提前退出时忽略 EPIPE，交给 close 事件处理
    });
    child.stdin.end(stdin, "utf8");
  });
}

function trimRemoteError(stderr: string): string {
  return stderr.trim().split(/\r?\n/).at(-1) ?? "";
}

/**
 * 经 `ssh <target>` 把登录态落到远端 `var/browser-profiles/default/storage-state.json`：
 * 非 `replace` 时先 `cat` 读取远端既有文件内存合并（缺失视为空、损坏 fail closed），
 * 再经 `ssh <target> sh -c '<固定脚本>' sh <dir>` 由 stdin 投递 JSON，`umask 077` + `tmp` + `mv` 原子落盘 `0600`。
 * 避免 `scp` 整目录覆盖其它站点或半截写入；载荷绝不进入命令行参数。
 */
export async function pushStorageStateOverSsh(
  state: StorageStatePayload,
  options: PushStorageStateOverSshOptions,
): Promise<{ summary: StorageStateSummary }> {
  const sshTarget = validateSshTarget(options.sshTarget);
  const remoteRoot = validateRemoteRoot(options.remoteRoot ?? DEFAULT_REMOTE_PROFILES_ROOT);
  const remoteDir = `${remoteRoot}/${DEFAULT_PROFILE_DIRNAME}`;
  const remoteFile = `${remoteDir}/${STORAGE_STATE_FILENAME}`;
  const runExec = options.execRunner ?? defaultExecRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const incoming = validateStorageState(state);

  let merged = incoming;
  if (!options.replace) {
    const read = await runExec("ssh", [sshTarget, "--", "cat", remoteFile], "", timeoutMs);
    if (read.exitCode !== 0) {
      if (!REMOTE_MISSING_FILE_RE.test(read.stderr)) {
        throw new Error(`读取远端登录态失败（ssh ${sshTarget}）：${trimRemoteError(read.stderr)}`);
      }
    } else if (read.stdout.trim()) {
      try {
        merged = mergeStorageStatesSimple(validateStorageState(JSON.parse(read.stdout)), incoming);
      } catch {
        throw new Error("远端现有登录态文件无法解析，请确认后用 --replace 覆盖");
      }
    }
  }

  const payload = JSON.stringify(merged);
  if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error(`登录态载荷超过 ${Math.round(MAX_PAYLOAD_BYTES / 1024 / 1024)}MB 上限，拒绝推送`);
  }

  const written = await runExec("ssh", [sshTarget, "--", "sh", "-c", buildRemoteWriteScript(), "sh", remoteDir], payload, timeoutMs);
  if (written.exitCode !== 0) {
    throw new Error(`写入远端登录态失败（ssh ${sshTarget}）：${trimRemoteError(written.stderr)}`);
  }

  return { summary: summarizeStorageState(merged) };
}
