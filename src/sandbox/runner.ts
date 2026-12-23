/**
 * 受限 Bash 沙盒执行器（只读白名单 PATH + 独立 execTmpDir + Landlock LSM 内核隔离 + 独立进程组超时清理）。
 *
 * 零第三方依赖、零跨目录 import。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxExecResult, SandboxFileInput, SandboxPolicy } from "./types.ts";
import { sandboxWriteFile } from "./fs-ops.ts";
import { enforceWorkspaceQuotaAfterExec, snapshotWorkspaceFiles, type WorkspaceManager } from "./workspace.ts";

/** exec 产物触发工作区配额收口时追加到 stderr 的固定标记。 */
export const WORKSPACE_QUOTA_EXCEEDED_STDERR = "sandbox workspace quota exceeded";

export interface ExecInSandboxOptions {
  readonly policy: SandboxPolicy;
  readonly binDir: string;
  readonly manager: WorkspaceManager;
  readonly bashPath?: string;
  /** Linux 容器内静态编译的 landlock-exec 路径；配置时所有 exec 强制经其套 Landlock 规则集。 */
  readonly landlockBin?: string;
  readonly signal?: AbortSignal;
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程已退出（ESRCH）忽略
    }
  }
}

/**
 * 在 Linux /proc 可用时按每次 exec 唯一令牌清理所有逃逸出进程组（如 setsid）的后代进程。
 */
function killProcessesByExecToken(execToken: string): void {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  const needle = `YUGANG_SANDBOX_EXEC_ID=${execToken}`;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    let environ: string;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      // 忽略 ENOENT / EACCES / ESRCH
      continue;
    }
    if (environ.split("\0").includes(needle)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 进程已退出或无权限（ESRCH / EPERM）忽略
      }
    }
  }
}

export async function execInSandbox(
  req: { scopeDir: string; command: string; files: readonly SandboxFileInput[]; timeoutMs: number },
  options: ExecInSandboxOptions,
): Promise<SandboxExecResult> {
  const { policy, binDir, manager, landlockBin, signal } = options;
  const bashPath = options.bashPath ?? "/bin/bash";
  const ws = manager.ensureSession(req.scopeDir);
  const allowedTools = Object.keys(policy.tools).sort();

  manager.markActive(ws.sessionId);
  const startedAt = Date.now();
  const execTmpDir = mkdtempSync(join(tmpdir(), "sb-exec-"));
  const mplConfigDir = join(execTmpDir, "mpl");
  const xdgCacheHome = join(execTmpDir, "cache");
  // 同一会话目录的 exec 串行化：「写 req.files → 拍 before → spawn → 配额收口」整段临界区互斥，
  // 防并发 exec 的前后快照互相错位而误删对方产物；不同会话目录仍按 maxConcurrent 并发。
  const releaseExecLock = await manager.acquireExecLock(ws.dir);
  try {
    mkdirSync(mplConfigDir, { recursive: true, mode: 0o700 });
    mkdirSync(xdgCacheHome, { recursive: true, mode: 0o700 });

    // 若随命令附带 files，先经路径围栏与配额写入会话工作区
    for (const file of req.files) {
      sandboxWriteFile(ws, { path: file.name, content: file.content }, policy.limits, manager);
    }

    const execToken = randomUUID();
    const env: Record<string, string> = {
      PATH: binDir,
      HOME: ws.dir,
      TMPDIR: execTmpDir,
      MPLCONFIGDIR: mplConfigDir,
      XDG_CACHE_HOME: xdgCacheHome,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
      OPENBLAS_NUM_THREADS: "1",
      OMP_NUM_THREADS: "1",
      NUMEXPR_NUM_THREADS: "1",
      YUGANG_SANDBOX_EXEC_ID: execToken,
    };

    const spawnOpts: Parameters<typeof spawn>[2] = {
      cwd: ws.dir,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    };

    const bashArgs = ["--noprofile", "--norc", "-c", req.command];
    const spawnCmd = landlockBin ? landlockBin : bashPath;
    const spawnArgs = landlockBin ? [ws.dir, execTmpDir, binDir, "--", bashPath, ...bashArgs] : bashArgs;

    const maxBytes = policy.limits.maxOutputBytes;
    // exec 前快照（含宿主媒体目录，用于识别 exec 在 gen/ 等目录内自产 / 写大的文件）：bash 产物同样受配额约束
    const before = snapshotWorkspaceFiles(ws.dir, { includeHostMedia: true });
    const raw = await new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, spawnOpts);

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalOutputBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const collect = (target: Buffer[], chunk: Buffer): void => {
        // 达到上限后仍继续消费流（不 pause），避免子进程写管道阻塞死锁
        if (totalOutputBytes >= maxBytes) {
          truncated = true;
          return;
        }
        const remaining = maxBytes - totalOutputBytes;
        if (chunk.byteLength <= remaining) {
          target.push(chunk);
          totalOutputBytes += chunk.byteLength;
        } else {
          target.push(chunk.subarray(0, remaining));
          totalOutputBytes = maxBytes;
          truncated = true;
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => collect(stdoutChunks, chunk));
      child.stderr?.on("data", (chunk: Buffer) => collect(stderrChunks, chunk));

      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (code: number | null, sig: string | null): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (drainTimer) clearTimeout(drainTimer);
        killProcessGroup(child.pid);
        killProcessesByExecToken(execToken);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({
          exitCode: code,
          signal: sig,
          timedOut,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          truncated,
          durationMs: Date.now() - startedAt,
          allowedTools,
        });
      };

      let fallbackKillTimer: ReturnType<typeof setTimeout> | undefined;
      const terminate = (): void => {
        if (landlockBin) {
          if (child.pid !== undefined && child.pid > 0) {
            try {
              process.kill(child.pid, "SIGTERM");
            } catch {
              // 进程已退出（ESRCH）忽略
            }
          }
          if (!fallbackKillTimer) {
            fallbackKillTimer = setTimeout(() => {
              killProcessGroup(child.pid);
              killProcessesByExecToken(execToken);
            }, 500);
            fallbackKillTimer.unref();
          }
          return;
        }
        killProcessGroup(child.pid);
        killProcessesByExecToken(execToken);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, req.timeoutMs);

      const onAbort = (): void => {
        terminate();
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const cleanupListeners = (): void => {
        clearTimeout(timer);
        if (fallbackKillTimer) clearTimeout(fallbackKillTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (drainTimer) clearTimeout(drainTimer);
        reject(err);
      });

      // 监听 exit 并在 100ms 宽限期后强制收尾，防止 setsid 逃逸孙进程握住 stdout/stderr 管道导致 close 永不触发与槽位永久泄漏
      child.on("exit", (code, sig) => {
        exited = true;
        exitCode = code;
        exitSignal = sig;
        killProcessGroup(child.pid);
        killProcessesByExecToken(execToken);
        drainTimer = setTimeout(() => finish(exitCode, exitSignal), 100);
        drainTimer.unref();
      });

      child.on("close", (code, sig) => {
        finish(exited ? exitCode : code, exited ? exitSignal : sig);
      });
    });
    const removed = enforceWorkspaceQuotaAfterExec(ws.dir, policy.limits, before, manager);
    if (removed.length === 0) return raw;
    const quotaNote =
      `${WORKSPACE_QUOTA_EXCEEDED_STDERR}: workspace exceeded ${policy.limits.maxWorkspaceBytes} bytes / ` +
      `${policy.limits.maxWorkspaceFiles} files; removed: ${removed.join(", ")}`;
    return {
      ...raw,
      exitCode: raw.exitCode === 0 ? 1 : raw.exitCode,
      stderr: raw.stderr.length > 0 ? `${raw.stderr}\n${quotaNote}` : quotaNote,
    };
  } finally {
    releaseExecLock();
    try {
      rmSync(execTmpDir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
    manager.markIdle(ws.sessionId);
  }
}
