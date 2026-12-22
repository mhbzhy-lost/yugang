/**
 * 沙盒会话工作区管理（按会话隔离持久目录、配额统计、内存句柄 TTL/LRU 回收）与路径围栏。
 *
 * 零第三方依赖、零跨目录 import。
 * 跨会话隔离由宿主机/fish 路径围栏 + 容器内 Landlock LSM 保证；容器以非特权 501:501 运行，不再维护 UID 池。
 * cleanupExpired / evictOldestIdle 只回收内存 Map 句柄，绝不删除磁盘上的持久化会话目录。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import type { SandboxLimits } from "./types.ts";
import { validateScopeDir } from "./policy.ts";

export type SandboxFsErrorCode =
  | "bad_path"
  | "symlink_blocked"
  | "not_found"
  | "is_directory"
  | "binary_file"
  | "quota_exceeded"
  | "edit_not_found"
  | "edit_ambiguous"
  | "invalid_regex"
  | "session_busy";

export class SandboxFsError extends Error {
  readonly code: SandboxFsErrorCode;
  constructor(code: SandboxFsErrorCode, message: string) {
    super(message);
    this.name = "SandboxFsError";
    this.code = code;
  }
}

export interface SessionWorkspace {
  readonly sessionId: string;
  readonly dir: string;
}

interface SessionEntry {
  readonly sessionId: string;
  readonly dir: string;
  lastAccessAt: number;
  activeCount: number;
}

export interface WorkspaceManagerOptions {
  readonly workRoot: string;
  readonly limits: SandboxLimits;
  /** 过渡期保留字段（已忽略）：容器以非特权 501:501 + Landlock 隔离，不再使用 UID 池。 */
  readonly isolateUid?: boolean;
  readonly now?: () => number;
}

/**
 * 路径围栏：把用户提供的相对路径解析到 wsDir 内，机械拦截绝对路径、`..`、NUL 字节
 * 以及任意层级上的符号链接穿越。
 */
export function resolveWorkspacePath(
  wsDir: string,
  relPath: string,
  options: { allowMissing?: boolean; allowDir?: boolean } = {},
): { absPath: string; relPath: string } {
  if (typeof relPath !== "string") {
    throw new SandboxFsError("bad_path", "路径必须是字符串");
  }
  if (relPath.includes("\0")) {
    throw new SandboxFsError("bad_path", "路径不能包含空字节");
  }
  const trimmed = relPath.trim();
  if (trimmed.length === 0) {
    throw new SandboxFsError("bad_path", "路径不能为空");
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new SandboxFsError("bad_path", "不允许使用绝对路径");
  }

  const normalizedSlashes = trimmed.replaceAll("\\", "/");
  const rawSegments = normalizedSlashes.split("/").filter((s) => s.length > 0 && s !== ".");
  if (rawSegments.length === 0) {
    if (!options.allowDir) {
      throw new SandboxFsError("bad_path", "路径不能指向工作区根目录");
    }
    return { absPath: realpathSync(wsDir), relPath: "." };
  }
  for (const seg of rawSegments) {
    if (seg === "..") {
      throw new SandboxFsError("bad_path", "路径不允许包含 ..");
    }
  }

  const canonicalRoot = realpathSync(wsDir);
  const candidate = resolve(canonicalRoot, ...rawSegments);
  if (candidate !== canonicalRoot && !candidate.startsWith(canonicalRoot + sep)) {
    throw new SandboxFsError("bad_path", "路径越界");
  }

  // 逐级检查已存在祖先与目标本身：任何一级为 symlink 一律拒绝
  let current = canonicalRoot;
  for (let i = 0; i < rawSegments.length; i++) {
    current = join(current, rawSegments[i]!);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      if (!options.allowMissing) {
        throw new SandboxFsError("not_found", `文件不存在：${rawSegments.join("/")}`);
      }
      // 剩余分量尚未创建，核验已存在的最近父目录仍在 canonicalRoot 内
      const existingParent = realpathSync(resolve(current, ".."));
      if (existingParent !== canonicalRoot && !existingParent.startsWith(canonicalRoot + sep)) {
        throw new SandboxFsError("symlink_blocked", "检测到路径穿越");
      }
      return { absPath: candidate, relPath: posix.join(...rawSegments) };
    }
    if (st.isSymbolicLink()) {
      throw new SandboxFsError("symlink_blocked", `禁止访问符号链接：${rawSegments.slice(0, i + 1).join("/")}`);
    }
    const isLast = i === rawSegments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new SandboxFsError("bad_path", `路径前缀不是目录：${rawSegments.slice(0, i + 1).join("/")}`);
    }
    if (isLast && st.isDirectory() && !options.allowDir) {
      throw new SandboxFsError("is_directory", `目标是目录而非文件：${rawSegments.join("/")}`);
    }
    // FIFO / socket / 设备等非普通文件：路径式同步 IO 会在无对端时永久阻塞整个事件循环（全群 DoS），一律拒绝
    if (isLast && !options.allowDir && !st.isFile()) {
      throw new SandboxFsError("bad_path", `只支持访问普通文件：${rawSegments.join("/")}`);
    }
  }

  const realTarget = realpathSync(candidate);
  if (realTarget !== canonicalRoot && !realTarget.startsWith(canonicalRoot + sep)) {
    throw new SandboxFsError("symlink_blocked", "真实路径超出工作区范围");
  }

  return { absPath: candidate, relPath: posix.join(...rawSegments) };
}

export function measureWorkspaceUsage(
  wsDir: string,
  maxScanFiles = 2048,
): { totalBytes: number; fileCount: number } {
  let totalBytes = 0;
  let fileCount = 0;
  const stack: string[] = [wsDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        if (fileCount > maxScanFiles) {
          return { totalBytes, fileCount };
        }
        try {
          totalBytes += lstatSync(full).size;
        } catch {
          // 并发删除忽略
        }
      }
    }
  }
  return { totalBytes, fileCount };
}

export class WorkspaceManager {
  readonly workRoot: string;
  readonly limits: SandboxLimits;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(options: WorkspaceManagerOptions) {
    this.workRoot = options.workRoot;
    this.limits = options.limits;
    this.now = options.now ?? (() => Date.now());
    mkdirSync(this.workRoot, { recursive: true });
  }

  ensureSession(scopeDir: string): SessionWorkspace {
    const id = validateScopeDir(scopeDir);
    const ts = this.now();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.lastAccessAt = ts;
      if (!existsSync(existing.dir)) {
        this.prepareDir(existing.dir);
      }
      return { sessionId: existing.sessionId, dir: existing.dir };
    }

    // 先清理过期内存句柄；若仍满，按 LRU 淘汰最久未用的空闲句柄（绝不删磁盘持久化目录）
    this.cleanupExpired(ts);
    while (this.sessions.size >= this.limits.maxSessions) {
      if (!this.evictOldestIdle()) {
        throw new SandboxFsError("quota_exceeded", "活跃会话数已达上限，请稍后再试");
      }
    }

    const dir = join(this.workRoot, id);
    this.prepareDir(dir);

    const entry: SessionEntry = {
      sessionId: id,
      dir,
      lastAccessAt: ts,
      activeCount: 0,
    };
    this.sessions.set(id, entry);
    return { sessionId: id, dir };
  }

  markActive(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.activeCount += 1;
      entry.lastAccessAt = this.now();
    }
  }

  markIdle(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.activeCount = Math.max(0, entry.activeCount - 1);
      entry.lastAccessAt = this.now();
    }
  }

  alignOwnership(_ws: SessionWorkspace, _targetPath: string): void {
    // 非特权 501:501 单用户 + Landlock 模式下无需 chown
  }

  assertWriteQuota(wsDir: string, targetAbsPath: string, nextBytes: number): void {
    const { totalBytes, fileCount } = measureWorkspaceUsage(wsDir, this.limits.maxWorkspaceFiles + 16);
    let existingBytes = 0;
    let isNewFile = true;
    try {
      const st = lstatSync(targetAbsPath);
      if (st.isFile()) {
        existingBytes = st.size;
        isNewFile = false;
      }
    } catch {
      isNewFile = true;
    }

    const projectedBytes = totalBytes - existingBytes + nextBytes;
    const projectedFiles = fileCount + (isNewFile ? 1 : 0);
    if (projectedBytes > this.limits.maxWorkspaceBytes) {
      throw new SandboxFsError(
        "quota_exceeded",
        `工作区总容量超出上限（${this.limits.maxWorkspaceBytes} 字节）`,
      );
    }
    if (projectedFiles > this.limits.maxWorkspaceFiles) {
      throw new SandboxFsError(
        "quota_exceeded",
        `工作区文件数超出上限（${this.limits.maxWorkspaceFiles} 个）`,
      );
    }
  }

  /** 仅回收过期的内存会话句柄，绝不 rmSync 持久化目录。 */
  cleanupExpired(nowMs = this.now()): number {
    let removed = 0;
    for (const [id, entry] of [...this.sessions.entries()]) {
      if (entry.activeCount > 0) continue;
      if (nowMs - entry.lastAccessAt > this.limits.workspaceTtlMs) {
        this.sessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * 过渡期显式销毁会话（Task 3 删除 /session/destroy 端点时一并移除）。
   * 活跃会话抛 session_busy；未知 sessionId 幂等返回 false。
   */
  destroySession(sessionId: string): boolean {
    const id = validateScopeDir(sessionId);
    const entry = this.sessions.get(id);
    if (!entry) return false;
    if (entry.activeCount > 0) {
      throw new SandboxFsError("session_busy", "会话仍有运行中的命令或文件传输，暂不可销毁");
    }
    rmSync(entry.dir, { recursive: true, force: true });
    this.sessions.delete(id);
    return true;
  }

  private evictOldestIdle(): boolean {
    let oldestId: string | undefined;
    let oldestEntry: SessionEntry | undefined;
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.activeCount > 0) continue;
      if (!oldestEntry || entry.lastAccessAt < oldestEntry.lastAccessAt) {
        oldestId = id;
        oldestEntry = entry;
      }
    }
    if (!oldestId || !oldestEntry) return false;
    this.sessions.delete(oldestId);
    return true;
  }

  private prepareDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
