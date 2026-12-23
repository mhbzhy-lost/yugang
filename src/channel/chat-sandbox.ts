/**
 * 一会话一持久沙盒路径双射映射与升级期只读兜底解析。
 *
 * 约定：
 *  - 所有聊天会话以剥离 `#persona` 后的 `baseChatKey` 确定性映射为唯一目录名 `<chatDir>`：
 *    - QQ 纯数字 ID（`^[1-9][0-9]{0,23}$`）→ `qq_group_<id>` / `qq_private_<id>`
 *    - 其余合法 ID（如微信含大小写/特殊字符的 ID）→ `<platform>_<kind>_h<sha256(id).slice(0, 32)>`
 *      （防 APFS 大小写折叠与转义碰撞）
 *  - 非聊天系统任务（如定时新闻）使用 `_system_<safeKind>_<sha256(runId).slice(0, 16)>`
 *  - 非法/空 `chatKey` 一律 fail-closed 返回 `undefined`
 *  - `SCOPE_DIR_PATTERN` 与 `src/sandbox/policy.ts` 同源（因容器侧零跨目录 import，由单测守卫字面量一致）
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { MEDIA_ROOT, SANDBOX_ROOT } from "../paths.ts";
import { parseChatAddress } from "./address.ts";

/**
 * 轻量符号链接围栏（零依赖 `src/tools/*`，保持 `src/channel/**` strict 闭包干净）。
 * 语义与 `fenceReadablePath` 同口径：不存在→missing，最终分量软链→link，realpath 越界→outside。
 */
function fenceReadableInRoot(root: string, full: string): { ok: true; real: string } | { ok: false; reason: "missing" | "link" | "outside" } {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "outside" };
  }
  let st;
  try {
    st = lstatSync(full);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "outside" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "link" };
  if (!st.isFile()) return { ok: false, reason: "outside" };
  let real: string;
  try {
    real = realpathSync(full);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "outside" };
  }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    return { ok: false, reason: "outside" };
  }
  return { ok: true, real };
}

/** 与 `src/sandbox/policy.ts` 同源的沙盒作用域目录正则（单测断言 `.source` 完全一致）。 */
export const SCOPE_DIR_PATTERN = /^(?:(?:qq|wechat)_(?:group|private)_[a-z0-9]{1,48}|_system_[a-z0-9_-]{1,48})$/;

/** 升级平滑过渡期允许只读回退旧全局 `MEDIA_ROOT` 的临时子目录（绝不包含 browser / meme-inbox / memes / personas）。 */
export const LEGACY_FALLBACK_MEDIA_DIRS: ReadonlySet<string> = new Set([
  "inbound",
  "gen",
  "voice",
  "screenshots",
  "eh",
]);

const QQ_NUMERIC_ID_RE = /^[1-9][0-9]{0,23}$/;
const UNSAFE_ID_CHAR_RE = /[/\\\0]/;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 解析当前调用链的有效沙盒根：
 *  - 显式传入 `sandboxRoot` 时直接使用；
 *  - 未显式传入且 `mediaRoot` 就是生产 `MEDIA_ROOT` 时回退 `SANDBOX_ROOT`；
 *  - 未显式传入且测试传入临时 `mediaRoot` 时自动派生 `join(resolve(mediaRoot), ".chat-sandbox")`，防污染真仓 `var/sandbox/`。
 */
export function effectiveSandboxRoot(sandboxRoot: string | undefined, mediaRoot: string): string {
  if (sandboxRoot !== undefined && sandboxRoot.trim().length > 0) {
    return resolve(sandboxRoot);
  }
  const resolvedMedia = resolve(mediaRoot);
  return resolvedMedia === MEDIA_ROOT ? SANDBOX_ROOT : join(resolvedMedia, ".chat-sandbox");
}

/**
 * `chatKey` → 沙盒作用域目录名 `<chatDir>`；非法/空/含越界字符一律返回 `undefined`（fail-closed）。
 */
export function chatSandboxDirOf(chatKey: string | undefined): string | undefined {
  if (typeof chatKey !== "string") return undefined;
  const trimmed = chatKey.trim();
  if (trimmed.length === 0) return undefined;
  const addr = parseChatAddress(trimmed);
  if (!addr) return undefined;
  if (addr.id === "." || addr.id === ".." || UNSAFE_ID_CHAR_RE.test(addr.id)) {
    return undefined;
  }
  const dir =
    addr.platform === "qq" && QQ_NUMERIC_ID_RE.test(addr.id)
      ? `${addr.platform}_${addr.kind}_${addr.id}`
      : `${addr.platform}_${addr.kind}_h${sha256Hex(addr.id).slice(0, 32)}`;
  return SCOPE_DIR_PATTERN.test(dir) ? dir : undefined;
}

/**
 * 无会话归属系统任务（如定时新闻）的隔离作用域目录名。
 */
export function systemSandboxDirOf(kind: string, runId: string): string {
  const safeKind =
    kind
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "task";
  const dir = `_system_${safeKind}_${sha256Hex(runId).slice(0, 16)}`;
  return SCOPE_DIR_PATTERN.test(dir) ? dir : `_system_task_${sha256Hex(runId).slice(0, 16)}`;
}

/**
 * `sandboxRoot` + `chatKey` → 绝对会话沙盒根；非法 `chatKey` 返回 `undefined`。
 */
export function chatSandboxRoot(sandboxRoot: string, chatKey: string | undefined): string | undefined {
  const dir = chatSandboxDirOf(chatKey);
  if (!dir) return undefined;
  return join(resolve(sandboxRoot), dir);
}

/** 提取相对路径的首段（小写折叠）；绝对路径、`..` 穿越或空返回 undefined。 */
function firstRelSegmentLower(relPath: string): string | undefined {
  if (typeof relPath !== "string" || relPath.includes("\0")) return undefined;
  const normalized = relPath.trim().replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/")) return undefined;
  const parts = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === "..")) return undefined;
  return parts[0]!.toLowerCase();
}

export type ChatOrLegacyResolveResult =
  | { ok: true; root: string; full: string; real: string; fromLegacy: boolean }
  | { ok: false; reason: "missing" | "link" | "outside" };

/**
 * 优先从本会话 `chatRoot` 解析可读非软链文件；
 * 仅当 `chatRoot` 返回 `missing` 且传入了 `legacyMediaRoot` 且首段（小写折叠）属于 `LEGACY_FALLBACK_MEDIA_DIRS`
 * 时，允许只读回退旧全局 `MEDIA_ROOT`（禁软链；绝不回退 `browser/` / `meme-inbox/` / `memes/` / `personas/`）。
 */
export function resolveChatOrLegacyReadable(opts: {
  chatRoot: string;
  legacyMediaRoot?: string;
  relPath: string;
  /** 旧全局回退的时间窗基准（毫秒），缺省 `Date.now()`。 */
  nowMs?: number;
}): ChatOrLegacyResolveResult {
  const firstSeg = firstRelSegmentLower(opts.relPath);
  if (!firstSeg) {
    return { ok: false, reason: "outside" };
  }
  const chatRootResolved = resolve(opts.chatRoot);
  const fullInChat = resolve(chatRootResolved, opts.relPath);
  if (fullInChat !== chatRootResolved && !fullInChat.startsWith(chatRootResolved + sep)) {
    return { ok: false, reason: "outside" };
  }
  const primary = fenceReadableInRoot(chatRootResolved, fullInChat);
  if (primary.ok) {
    return {
      ok: true,
      root: chatRootResolved,
      full: fullInChat,
      real: primary.real,
      fromLegacy: false,
    };
  }
  if (primary.reason !== "missing") {
    return primary;
  }

  if (opts.legacyMediaRoot === undefined || !LEGACY_FALLBACK_MEDIA_DIRS.has(firstSeg)) {
    return { ok: false, reason: "missing" };
  }

  const legacyRootResolved = resolve(opts.legacyMediaRoot);
  const fullInLegacy = resolve(legacyRootResolved, opts.relPath);
  if (fullInLegacy !== legacyRootResolved && !fullInLegacy.startsWith(legacyRootResolved + sep)) {
    return { ok: false, reason: "outside" };
  }
  const fallback = fenceReadableInRoot(legacyRootResolved, fullInLegacy);
  if (fallback.ok) {
    // 显式 7 天过渡窗：不单纯依赖外部定时 GC，超窗旧文件一律按缺失处理
    let mtimeMs: number;
    try {
      mtimeMs = statSync(fallback.real).mtimeMs;
    } catch {
      return { ok: false, reason: "missing" };
    }
    if ((opts.nowMs ?? Date.now()) - mtimeMs > LEGACY_FALLBACK_WINDOW_MS) {
      return { ok: false, reason: "missing" };
    }
    return {
      ok: true,
      root: legacyRootResolved,
      full: fullInLegacy,
      real: fallback.real,
      fromLegacy: true,
    };
  }
  return fallback;
}

/** 旧全局媒体目录只读回退的时间窗：7 天。 */
export const LEGACY_FALLBACK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface WriteFileInRootOptions {
  readonly mode?: number;
  readonly dirMode?: number;
  readonly skipIfExists?: boolean;
}

function splitValidatedRelParts(relPath: string, label: string): string[] {
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    throw new Error(`${label}: invalid relPath`);
  }
  const normalized = relPath.trim().replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/")) {
    throw new Error(`${label}: relPath must be relative`);
  }
  const parts = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === "..")) {
    throw new Error(`${label}: relPath traversal rejected`);
  }
  return parts;
}

function ensureDirChainNoFollow(
  rootDir: string,
  dirParts: readonly string[],
  dirMode: number,
  label: string,
): { rootResolved: string; realRoot: string; cur: string } {
  const rootResolved = resolve(rootDir);
  let rootSt;
  try {
    rootSt = lstatSync(rootResolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    mkdirSync(rootResolved, { recursive: true, mode: dirMode });
    rootSt = lstatSync(rootResolved);
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error(`${label}: rootDir must be a real directory`);
  }
  const realRoot = realpathSync(rootResolved);

  let cur = realRoot;
  for (const seg of dirParts) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      mkdirSync(cur, { mode: dirMode });
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${label}: symlink or non-directory component rejected: ${seg}`);
    }
    const realCur = realpathSync(cur);
    if (!realCur.startsWith(realRoot + sep)) {
      throw new Error(`${label}: directory escaped rootDir: ${seg}`);
    }
    cur = realCur;
  }
  return { rootResolved, realRoot, cur };
}

/**
 * 在 rootDir 下逐级校验并按需创建真实子目录（拒绝软链、非目录与越界），返回逻辑绝对路径。
 */
export function ensureSubdirInRootNoFollow(rootDir: string, relSubdir: string): string {
  const parts = splitValidatedRelParts(relSubdir, "ensureSubdirInRootNoFollow");
  const { rootResolved } = ensureDirChainNoFollow(rootDir, parts, 0o755, "ensureSubdirInRootNoFollow");
  return join(rootResolved, ...parts);
}

/**
 * 在 rootDir 下安全写入普通文件：
 * - 逐级 lstatSync 拒绝目录与目标软链；
 * - realpathSync 校验归属边界；
 * - 以 O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW 创建临时文件并原子 renameSync 落盘。
 * 返回落盘绝对路径。
 */
export function writeFileInRootNoFollow(
  rootDir: string,
  relPath: string,
  data: Buffer | Uint8Array,
  opts: WriteFileInRootOptions = {},
): string {
  const parts = splitValidatedRelParts(relPath, "writeFileInRootNoFollow");
  const mode = opts.mode ?? 0o644;
  const dirMode = opts.dirMode ?? 0o755;
  const { rootResolved, realRoot, cur } = ensureDirChainNoFollow(
    rootDir,
    parts.slice(0, -1),
    dirMode,
    "writeFileInRootNoFollow",
  );

  const fileName = parts[parts.length - 1]!;
  const target = join(cur, fileName);
  const logicalTarget = join(rootResolved, ...parts);
  let targetExists = false;
  try {
    const targetSt = lstatSync(target);
    if (targetSt.isSymbolicLink()) {
      throw new Error(`writeFileInRootNoFollow: symlink target rejected: ${fileName}`);
    }
    if (!targetSt.isFile()) {
      throw new Error(`writeFileInRootNoFollow: non-file target rejected: ${fileName}`);
    }
    const realTarget = realpathSync(target);
    if (!realTarget.startsWith(realRoot + sep)) {
      throw new Error(`writeFileInRootNoFollow: target escaped rootDir: ${fileName}`);
    }
    targetExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (targetExists && opts.skipIfExists) {
    return logicalTarget;
  }

  const tmp = join(cur, `.${fileName}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, openFlags, mode);
    writeFileSync(fd, data);
    closeSync(fd);
    fd = undefined;

    try {
      const preSt = lstatSync(target);
      if (preSt.isSymbolicLink() || !preSt.isFile()) {
        throw new Error(`writeFileInRootNoFollow: target replaced by symlink or non-file: ${fileName}`);
      }
      const preReal = realpathSync(target);
      if (!preReal.startsWith(realRoot + sep)) {
        throw new Error(`writeFileInRootNoFollow: target escaped rootDir: ${fileName}`);
      }
      if (opts.skipIfExists) {
        unlinkSync(tmp);
        return logicalTarget;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }

    renameSync(tmp, target);
    return logicalTarget;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

/**
 * 升级过渡期只读桥接：若相对路径仅存在于旧全局 legacyMediaRoot（且在白名单子目录、非软链普通文件），
 * 按原相对路径安全拷入本会话 chatRoot（已存在则跳过）。
 */
export function stageLegacyRefIntoChatRoot(chatRoot: string, legacyMediaRoot: string, relPath: string): void {
  const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath });
  if (!resolved.ok || !resolved.fromLegacy) return;
  try {
    const bytes = readFileSync(resolved.real);
    writeFileInRootNoFollow(chatRoot, relPath, bytes, { skipIfExists: true });
  } catch {
    // 容错不阻断调用方
  }
}
