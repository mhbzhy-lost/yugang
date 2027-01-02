import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "../../src/paths.ts";
import type { ReplayProgressSnapshot } from "./chatlog-replay.ts";
import {
  isTerminalJobStatus,
  readJobRecord,
  renderJobSummaryMarkdown,
  writeJobRecord,
  type ReplayJobRecord,
  type ReplayTaskState,
} from "./job-store.ts";
import { allocatePortBlocks } from "./port-pool.ts";
import { runRemoteMacminiJob } from "./remote-macmini.ts";

const ORCHESTRATOR_TS = resolve(import.meta.filename);
const CHATLOG_REPLAY_TS = join(REPO_ROOT, "scripts", "itbed", "chatlog-replay.ts");
const SIGKILL_GRACE_MS = 22_000;

export interface LocalTaskContext {
  readonly record: ReplayJobRecord;
  readonly task: ReplayTaskState;
  readonly jobDir: string;
  readonly taskDir: string;
  readonly sandboxDir: string;
  readonly reportPath: string;
  readonly progressPath: string;
  readonly logPath: string;
  readonly portBase: number;
  readonly signal: AbortSignal;
}

export interface LocalTaskResult {
  readonly exitCode: number;
  readonly error?: string;
}

export interface SupervisorDeps {
  readonly runLocalTask?: (ctx: LocalTaskContext) => Promise<LocalTaskResult>;
  readonly runRemote?: (record: ReplayJobRecord, jobDir: string, signal: AbortSignal) => Promise<void>;
  readonly portStride?: number;
}

function buildChatlogReplayArgs(ctx: LocalTaskContext): string[] {
  const { record, task } = ctx;
  const inputPath = record.datasetInputPath ?? record.datasetSpec;
  const args = [
    CHATLOG_REPLAY_TS,
    "--input",
    inputPath,
    "--persona",
    task.persona,
    "--model",
    record.model,
    "--port-base",
    String(ctx.portBase),
    "--sandbox-dir",
    ctx.sandboxDir,
    "--progress-file",
    ctx.progressPath,
    "--out",
    ctx.reportPath,
  ];
  if (record.thinking !== undefined) args.push("--thinking", record.thinking);
  if (record.beats !== undefined) args.push("--beats", String(record.beats));
  if (record.warmup !== undefined) args.push("--warmup", String(record.warmup));
  if (record.window !== undefined) args.push("--window", String(record.window));
  if (record.stepSeconds !== undefined) args.push("--step-seconds", String(record.stepSeconds));
  if (record.mediaRoot) args.push("--media-root", record.mediaRoot);
  if (record.memesDir) args.push("--memes-dir", record.memesDir);
  if (record.toolDefault) args.push("--tool-default", record.toolDefault);
  if (record.mockTools && record.mockTools.length > 0) args.push("--mock-tools", record.mockTools.join(","));
  if (record.realTools && record.realTools.length > 0) args.push("--real-tools", record.realTools.join(","));
  if (record.beatTimeoutMs !== undefined) args.push("--beat-timeout-ms", String(record.beatTimeoutMs));
  if (record.configPatch) args.push("--config-patch", JSON.stringify(record.configPatch));
  return args;
}

function readProgress(path: string): ReplayProgressSnapshot | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ReplayProgressSnapshot;
  } catch {
    return undefined;
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 已退出
    }
  }
}

async function defaultRunLocalTask(ctx: LocalTaskContext): Promise<LocalTaskResult> {
  mkdirSync(ctx.taskDir, { recursive: true });
  mkdirSync(ctx.sandboxDir, { recursive: true });
  const logFd = openSync(ctx.logPath, "a");
  const args = buildChatlogReplayArgs(ctx);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: process.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    closeSync(logFd);
  }
  ctx.task.pid = child.pid;
  if (child.pid !== undefined) {
    try {
      const disk = readJobRecord(ctx.jobDir);
      if (!isTerminalJobStatus(disk.status)) {
        writeJobRecord(ctx.jobDir, ctx.record);
      }
    } catch {
      // ignore if job.json missing in synthetic unit tests
    }
  }

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    killProcessGroup(child.pid, "SIGTERM");
    killTimer = setTimeout(() => {
      killProcessGroup(child.pid, "SIGKILL");
    }, SIGKILL_GRACE_MS);
    killTimer.unref?.();
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });

  const pollTimer = setInterval(() => {
    const snap = readProgress(ctx.progressPath);
    if (snap) ctx.task.progress = snap;
  }, 500);
  pollTimer.unref?.();

  try {
    const result = await new Promise<LocalTaskResult>((res) => {
      child.once("error", (err) => {
        res({ exitCode: 1, error: err.message });
      });
      child.once("close", (code, sig) => {
        if (ctx.signal.aborted) {
          res({ exitCode: 130, error: "任务已取消" });
        } else if (code === 0) {
          res({ exitCode: 0 });
        } else {
          res({
            exitCode: code ?? 1,
            error: sig ? `被信号 ${sig} 终止` : `退出码 ${code ?? 1}`,
          });
        }
      });
    });
    const finalSnap = readProgress(ctx.progressPath);
    if (finalSnap) ctx.task.progress = finalSnap;
    return result;
  } finally {
    clearInterval(pollTimer);
    if (killTimer) clearTimeout(killTimer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

export function spawnDetachedSupervisor(jobDir: string): number {
  mkdirSync(jobDir, { recursive: true });
  const logPath = join(jobDir, "supervisor.log");
  const logFd = openSync(logPath, "a");
  const record = readJobRecord(jobDir);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      process.execPath,
      [ORCHESTRATOR_TS, "--supervise", jobDir, "--job-id", record.jobId],
      {
        cwd: REPO_ROOT,
        env: process.env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    );
  } finally {
    closeSync(logFd);
  }
  if (!child.pid) {
    throw new Error("启动 detached supervisor 失败：未获得 PID");
  }
  record.supervisorPid = child.pid;
  record.status = "running";
  record.startedAt = record.startedAt ?? Date.now();
  writeJobRecord(jobDir, record);
  child.unref();
  return child.pid;
}

function safePersistRecord(jobDir: string, record: ReplayJobRecord): void {
  try {
    if (existsSync(join(jobDir, "job.json"))) {
      const latest = readJobRecord(jobDir);
      // 终态不可逆：已 cancelled / done 的磁盘账本不被滞后写盘逆向覆盖
      if (isTerminalJobStatus(latest.status) && latest.status !== record.status) {
        return;
      }
    }
  } catch {
    // ignore read race
  }
  writeJobRecord(jobDir, record);
}

export async function runJobSupervisor(
  jobDir: string,
  deps?: SupervisorDeps,
): Promise<ReplayJobRecord> {
  const record = readJobRecord(jobDir);
  record.supervisorPid = record.supervisorPid ?? process.pid;
  record.status = "running";
  record.startedAt = record.startedAt ?? Date.now();
  writeJobRecord(jobDir, record);

  const ac = new AbortController();
  const onSignal = (): void => {
    ac.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    if (record.target === "macmini") {
      const remoteRunner = deps?.runRemote ?? runRemoteMacminiJob;
      await remoteRunner(record, jobDir, ac.signal);
    } else {
      const runner = deps?.runLocalTask ?? defaultRunLocalTask;
      const stride = deps?.portStride ?? 10;
      const concurrency = Math.max(1, Math.min(record.concurrency, record.tasks.length));
      const inFlightPorts = new Set<number>();
      let cursor = 0;

      const nextTask = async (): Promise<void> => {
        while (!ac.signal.aborted) {
          const idx = cursor;
          if (idx >= record.tasks.length) return;
          cursor += 1;
          const task = record.tasks[idx]!;
          const taskDir = join(jobDir, "tasks", task.slug);
          const sandboxDir = join(taskDir, "sandbox");
          const reportPath = join(taskDir, "report.md");
          const progressPath = join(taskDir, "progress.json");
          const logPath = join(taskDir, "runner.log");
          mkdirSync(taskDir, { recursive: true });

          const [portBase] = await allocatePortBlocks(1, { stride, exclude: inFlightPorts });
          inFlightPorts.add(portBase!);
          task.portBase = portBase!;
          task.status = "running";
          task.startedAt = Date.now();
          writeJobRecord(jobDir, record);

          try {
            const res = await runner({
              record,
              task,
              jobDir,
              taskDir,
              sandboxDir,
              reportPath,
              progressPath,
              logPath,
              portBase: portBase!,
              signal: ac.signal,
            });
            task.finishedAt = Date.now();
            task.exitCode = res.exitCode;
            if (existsSync(reportPath)) task.reportPath = reportPath;
            if (ac.signal.aborted) {
              task.status = "cancelled";
              task.error = res.error ?? "任务已取消";
            } else if (res.exitCode === 0) {
              task.status = "done";
            } else {
              task.status = "failed";
              task.error = res.error ?? `退出码 ${res.exitCode}`;
            }
          } catch (err) {
            task.finishedAt = Date.now();
            task.exitCode = 1;
            task.status = ac.signal.aborted ? "cancelled" : "failed";
            task.error = err instanceof Error ? err.message : String(err);
          } finally {
            inFlightPorts.delete(portBase!);
            if (!record.keepSandbox && existsSync(sandboxDir)) {
              try {
                rmSync(sandboxDir, { recursive: true, force: true });
              } catch {
                // 清理沙盒失败不影响报告归档
              }
            }
            safePersistRecord(jobDir, record);
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => nextTask()));

      if (ac.signal.aborted) {
        for (const task of record.tasks) {
          if (task.status === "pending" || task.status === "running") {
            task.status = "cancelled";
            task.finishedAt = Date.now();
          }
        }
      }
    }

    const doneCount = record.tasks.filter((t) => t.status === "done").length;
    const failedCount = record.tasks.filter((t) => t.status === "failed" || t.status === "crashed").length;
    const diskBeforeFinalize = existsSync(join(jobDir, "job.json")) ? readJobRecord(jobDir) : undefined;
    if (diskBeforeFinalize?.status === "cancelled" || ac.signal.aborted) {
      record.status = "cancelled";
    } else if (doneCount === record.tasks.length) {
      record.status = "done";
    } else if (doneCount > 0 && failedCount > 0) {
      record.status = "partial";
    } else {
      record.status = "failed";
    }
    record.finishedAt = Date.now();
    safePersistRecord(jobDir, record);

    const summary = renderJobSummaryMarkdown(record, jobDir);
    writeFileSync(join(jobDir, "summary.md"), summary, "utf8");
    return record;
  } catch (err) {
    const diskOnErr = existsSync(join(jobDir, "job.json")) ? readJobRecord(jobDir) : undefined;
    record.status = diskOnErr?.status === "cancelled" || ac.signal.aborted ? "cancelled" : "failed";
    record.error = err instanceof Error ? err.message : String(err);
    record.finishedAt = Date.now();
    safePersistRecord(jobDir, record);
    try {
      writeFileSync(join(jobDir, "summary.md"), renderJobSummaryMarkdown(record, jobDir), "utf8");
    } catch {
      // ignore
    }
    return record;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const idx = process.argv.indexOf("--supervise");
  if (idx >= 0 && idx + 1 < process.argv.length) {
    const jobDir = resolve(process.argv[idx + 1]!);
    await runJobSupervisor(jobDir);
  }
}
