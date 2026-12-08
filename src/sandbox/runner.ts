/**
 * 受限 Bash 沙盒执行器（rbash + 只读白名单 PATH + 独立进程组超时清理 + 会话 UID 降权）。
 *
 * 零第三方依赖、零跨目录 import。
 */
import { spawn } from "node:child_process";
import type { SandboxExecResult, SandboxFileInput, SandboxPolicy } from "./types.ts";
import { sandboxWriteFile } from "./fs-ops.ts";
import { killProcessesByUid, type WorkspaceManager } from "./workspace.ts";

export interface ExecInSandboxOptions {
  readonly policy: SandboxPolicy;
  readonly binDir: string;
  readonly manager: WorkspaceManager;
  readonly bashPath?: string;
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

export async function execInSandbox(
  req: { sessionId: string; command: string; files: readonly SandboxFileInput[]; timeoutMs: number },
  options: ExecInSandboxOptions,
): Promise<SandboxExecResult> {
  const { policy, binDir, manager, signal } = options;
  const bashPath = options.bashPath ?? "/bin/bash";
  const ws = manager.ensureSession(req.sessionId);
  const allowedTools = Object.keys(policy.tools).sort();

  manager.markActive(ws.sessionId);
  const startedAt = Date.now();
  try {
    // 若随命令附带 files，先经路径围栏与配额写入会话工作区
    for (const file of req.files) {
      sandboxWriteFile(ws, { path: file.name, content: file.content }, policy.limits, manager);
    }

    const env: Record<string, string> = {
      PATH: binDir,
      HOME: ws.dir,
      TMPDIR: ws.dir,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
      OPENBLAS_NUM_THREADS: "1",
      OMP_NUM_THREADS: "1",
      NUMEXPR_NUM_THREADS: "1",
    };

    const spawnOpts: Parameters<typeof spawn>[2] = {
      cwd: ws.dir,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(manager.isolateUid && ws.uid !== undefined && ws.gid !== undefined
        ? { uid: ws.uid, gid: ws.gid }
        : {}),
    };

    const maxBytes = policy.limits.maxOutputBytes;
    return await new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(bashPath, ["--restricted", "--noprofile", "--norc", "-c", req.command], spawnOpts);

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
        // 无论正常退出还是超时/取消，统一清理整个进程组；容器 UID 隔离模式下按 UID 兜底清理 setsid 逃逸进程
        killProcessGroup(child.pid);
        if (manager.isolateUid) killProcessesByUid(ws.uid);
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

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid);
        if (manager.isolateUid) killProcessesByUid(ws.uid);
      }, req.timeoutMs);

      const onAbort = (): void => {
        killProcessGroup(child.pid);
        if (manager.isolateUid) killProcessesByUid(ws.uid);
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
        if (manager.isolateUid) killProcessesByUid(ws.uid);
        drainTimer = setTimeout(() => finish(exitCode, exitSignal), 100);
        drainTimer.unref();
      });

      child.on("close", (code, sig) => {
        finish(exited ? exitCode : code, exited ? exitSignal : sig);
      });
    });
  } finally {
    manager.markIdle(ws.sessionId);
  }
}
