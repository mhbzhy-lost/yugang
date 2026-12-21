/**
 * 沙盒会话工作区管理（按会话隔离目录、UID 池分配、配额统计、TTL/LRU 回收）与路径围栏。
 *
 * 零第三方依赖、零跨目录 import。
 */
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import type { SandboxLimits } from "./types.ts";
import { validateSessionId } from "./policy.ts";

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
  readonly uid?: number;
  readonly gid?: number;
}

interface SessionEntry {
  readonly sessionId: string;
  readonly dir: string;
  readonly uid?: number;
  readonly gid?: number;
  lastAccessAt: number;
  activeCount: number;
}

export interface WorkspaceManagerOptions {
  readonly workRoot: string;
  readonly limits: SandboxLimits;
  /** 容器内为 root 时开启真实 chown/chmod 0700 + spawn uid 隔离；本地非 root 默认关闭。 */
  readonly isolateUid?: boolean;
  /** 仅测试用：在不调用 chown 的前提下演练 UID 池分配与回收逻辑。 */
  readonly assignUidForTest?: boolean;
  readonly uidBase?: number;
  readonly gid?: number;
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

/**
 * 在 Linux 容器 root 降权模式下，按 /proc 扫描并 SIGKILL 指定会话 UID 的全部残留进程
 * （即使子进程调用 os.setsid() 逃逸了进程组也能彻底清理，避免 UID 复用跨会话泄露）。
 */
export function killProcessesByUid(uid: number | undefined): void {
  if (uid === undefined || uid < 1000 || process.platform !== "linux") return;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  const myPid = process.pid;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1 || pid === myPid) continue;
    try {
      const status = readFileSync(`/proc/${name}/status`, "utf8");
      const m = /^Uid:\s*(\d+)/m.exec(status);
      if (m && Number(m[1]) === uid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ESRCH 忽略
        }
      }
    } catch {
      // 进程已退出或不可读忽略
    }
  }
}

export class WorkspaceManager {
  readonly workRoot: string;
  readonly limits: SandboxLimits;
  readonly isolateUid: boolean;
  private readonly assignUid: boolean;
  private readonly uidBase: number;
  private readonly gid: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly freeUids: number[] = [];

  constructor(options: WorkspaceManagerOptions) {
    this.workRoot = options.workRoot;
    this.limits = options.limits;
    this.isolateUid = options.isolateUid ?? (typeof process.getuid === "function" && process.getuid() === 0);
    this.assignUid = this.isolateUid || options.assignUidForTest === true;
    this.uidBase = options.uidBase ?? 60_000;
    this.gid = options.gid ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    mkdirSync(this.workRoot, { recursive: true });
    if (this.isolateUid) {
      // 0711：禁止非特权会话 UID 列举 workRoot 发现其他活跃会话目录，但允许按路径进入自身 0700 目录
      chmodSync(this.workRoot, 0o711);
    }
    if (this.assignUid) {
      for (let i = 0; i < this.limits.maxSessions; i++) {
        this.freeUids.push(this.uidBase + i);
      }
    }
  }

  ensureSession(sessionId: string): SessionWorkspace {
    const id = validateSessionId(sessionId);
    const ts = this.now();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.lastAccessAt = ts;
      if (!existsSync(existing.dir)) {
        this.prepareDir(existing.dir, existing.uid, existing.gid);
      }
      return { sessionId: existing.sessionId, dir: existing.dir, uid: existing.uid, gid: existing.gid };
    }

    // 先清理过期会话；若仍满，按 LRU 淘汰最久未用的空闲会话
    this.cleanupExpired(ts);
    while (this.sessions.size >= this.limits.maxSessions) {
      if (!this.evictOldestIdle()) {
        throw new SandboxFsError("quota_exceeded", "活跃会话数已达上限，请稍后再试");
      }
    }

    const uid = this.assignUid ? this.freeUids.shift() : undefined;
    if (this.assignUid && uid === undefined) {
      throw new SandboxFsError("quota_exceeded", "可用沙盒隔离槽位不足，请稍后再试");
    }
    const gid = this.assignUid ? this.gid : undefined;
    const dir = join(this.workRoot, id);
    this.prepareDir(dir, uid, gid);

    const entry: SessionEntry = {
      sessionId: id,
      dir,
      uid,
      gid,
      lastAccessAt: ts,
      activeCount: 0,
    };
    this.sessions.set(id, entry);
    return { sessionId: id, dir, uid, gid };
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

  alignOwnership(ws: SessionWorkspace, targetPath: string): void {
    if (!this.isolateUid || ws.uid === undefined || ws.gid === undefined) return;
    try {
      chownSync(targetPath, ws.uid, ws.gid);
    } catch {
      // 仅在容器 root 降权模式下生效
    }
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

  cleanupExpired(nowMs = this.now()): number {
    let removed = 0;
    for (const [id, entry] of [...this.sessions.entries()]) {
      if (entry.activeCount > 0) continue;
      if (nowMs - entry.lastAccessAt > this.limits.workspaceTtlMs) {
        this.deleteSession(id, entry);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * 显式销毁会话：仅接受空闲会话（activeCount === 0），先杀尽该 UID 残留进程、再删除目录、最后归还 UID 槽位。
   * 运行中的会话一律抛 session_busy（调用方映射 409，退避后重试）；未知 sessionId 幂等返回 false。
   */
  destroySession(sessionId: string): boolean {
    const id = validateSessionId(sessionId);
    const entry = this.sessions.get(id);
    if (!entry) return false;
    if (entry.activeCount > 0) {
      throw new SandboxFsError("session_busy", "会话仍有运行中的命令或文件传输，暂不可销毁");
    }
    this.deleteSession(id, entry);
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
    this.deleteSession(oldestId, oldestEntry);
    return true;
  }

  private deleteSession(id: string, entry: SessionEntry): void {
    // 必须先杀尽该 UID 全部残留进程、再彻底删除目录、最后归还 UID，防止跨会话泄露
    if (this.isolateUid) {
      killProcessesByUid(entry.uid);
    }
    rmSync(entry.dir, { recursive: true, force: true });
    this.sessions.delete(id);
    if (this.assignUid && entry.uid !== undefined) {
      this.freeUids.push(entry.uid);
      this.freeUids.sort((a, b) => a - b);
    }
  }

  private prepareDir(dir: string, uid?: number, gid?: number): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.isolateUid && uid !== undefined && gid !== undefined) {
      chownSync(dir, uid, gid);
      chmodSync(dir, 0o700);
    }
  }
}
