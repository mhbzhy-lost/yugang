/**
 * 受限 Bash 沙盒执行器（rbash + 只读白名单 PATH + 独立进程组超时清理 + 会话 UID 降权）。
 *
 * 零第三方依赖、零跨目录 import。
 */
import { spawn } from "node:child_process";
import type { SandboxExecResult, SandboxFileInput, SandboxPolicy } from "./types.ts";
import { sandboxWriteFile } from "./fs-ops.ts";
import type { WorkspaceManager } from "./workspace.ts";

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

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid);
      }, req.timeoutMs);

      const onAbort = (): void => {
        killProcessGroup(child.pid);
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
        reject(err);
      });

      child.on("close", (code, sig) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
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
      });
    });
  } finally {
    manager.markIdle(ws.sessionId);
  }
}
