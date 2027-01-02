/**
 * 沙盒内 `srt` + 无头 `pi` 运行器：
 * - 强制经 `srt` 包裹执行，缺失 `srtBin` 时 fail-closed 拒跑（绝不裸奔 `pi`）；
 * - 桥接 token 仅写入 job 私有 `0600` 文件（绝不放环境变量，防 `/proc/<pid>/environ` 互读）；
 * - 任务原文经 stdin 传入（绝不放 argv，防 `ps` 泄露）；
 * - 独立进程组启动，支持 `AbortSignal` / 总超时 / 空闲看门狗优雅回收（`SIGTERM` → 宽限 → `SIGKILL`）；
 * - 遵循 Task 0 OrbStack arm64 实测：`enableWeakerNestedSandbox: false`、`deniedDomains: []`、
 *   `denyWrite: []`、`NODE_OPTIONS=--use-env-proxy`。
 */
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { PiWorkerExecRequest, PiWorkerExecResult } from "./protocol.ts";

/** 读宿主进程环境：PATH / LANG / TZ 属系统标准变量（非鱼缸自定义配置），统一经此取值口读取。 */
const hostEnv = (): NodeJS.ProcessEnv => process.env;

export interface SrtConfig {
  readonly network: {
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
  };
  readonly filesystem: {
    readonly denyRead: readonly string[];
    readonly allowRead: readonly string[];
    readonly allowWrite: readonly string[];
    readonly denyWrite: readonly string[];
  };
  readonly enableWeakerNestedSandbox: false;
}

export interface BuildSrtConfigOptions {
  readonly chatDirPath: string;
  readonly jobHomeDir: string;
  readonly bridgeHostPort: string;
  readonly sandboxesRoot?: string;
}

export interface SrtRunnerOptions {
  readonly sandboxesRoot: string;
  readonly skillsRoot: string;
  readonly srtBin?: string;
  readonly piBin?: string;
  readonly tmpBaseDir?: string;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
const DEFAULT_MAX_STEPS = 24;

export function buildSrtConfig(opts: BuildSrtConfigOptions): SrtConfig {
  const sandboxesRoot = opts.sandboxesRoot ?? "/sandboxes";
  return {
    network: {
      allowedDomains: [opts.bridgeHostPort],
      deniedDomains: [],
    },
    filesystem: {
      denyRead: [sandboxesRoot],
      allowRead: [opts.chatDirPath, opts.jobHomeDir],
      allowWrite: [opts.chatDirPath, opts.jobHomeDir],
      denyWrite: [],
    },
    enableWeakerNestedSandbox: false,
  };
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(nameOrPath: string): string | undefined {
  if (nameOrPath.includes("/")) {
    return isExecutableFile(nameOrPath) ? nameOrPath : undefined;
  }
  const pathEnv = hostEnv().PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const full = join(dir, nameOrPath);
    if (isExecutableFile(full)) return full;
  }
  return undefined;
}

function extractAssistantText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("");
}

export function parsePiJsonStream(jsonl: string): {
  readonly summary: string;
  readonly rawText: string;
  readonly steps: number;
  readonly error?: string;
} {
  let rawText = "";
  let steps = 0;
  let lastError: string | undefined;

  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      ev = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "message_end") {
      const msg = ev.message && typeof ev.message === "object" ? (ev.message as Record<string, unknown>) : undefined;
      if (!msg || msg.role !== "assistant") continue;
      if (ev.willRetry === true || msg.willRetry === true) continue;
      steps += 1;
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
      if (stopReason === "error") {
        lastError = typeof msg.errorMessage === "string" ? msg.errorMessage : "upstream_error";
        continue;
      }
      const text = extractAssistantText(msg).trim();
      if (text) rawText = text;
    } else if (type === "agent_settled") {
      if (typeof ev.error === "string" && ev.error.trim()) {
        lastError = ev.error.trim();
      }
      if (typeof ev.summary === "string" && ev.summary.trim() && !rawText) {
        rawText = ev.summary.trim();
      }
      if (typeof ev.text === "string" && ev.text.trim() && !rawText) {
        rawText = ev.text.trim();
      }
    }
  }

  return {
    summary: rawText,
    rawText,
    steps,
    ...(lastError && !rawText ? { error: lastError } : {}),
  };
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // process already exited
    }
  }
}

export async function runPiUnderSrt(
  req: PiWorkerExecRequest,
  opts: SrtRunnerOptions,
): Promise<PiWorkerExecResult> {
  const startedAt = Date.now();
  const srtBin = resolveExecutable(opts.srtBin ?? "srt");
  if (!srtBin) {
    return {
      status: "failed",
      summary: "",
      rawText: "",
      steps: 0,
      durationMs: Date.now() - startedAt,
      error: "srt_unavailable",
    };
  }
  const piBin = opts.piBin ?? "pi";
  const sandboxesRoot = resolve(opts.sandboxesRoot);
  const chatDirPath = resolve(sandboxesRoot, req.chatDir);
  if (!chatDirPath.startsWith(`${sandboxesRoot}/`)) {
    return {
      status: "failed",
      summary: "",
      rawText: "",
      steps: 0,
      durationMs: Date.now() - startedAt,
      error: "invalid_chat_dir",
    };
  }
  mkdirSync(chatDirPath, { recursive: true, mode: 0o700 });

  const baseTmp = resolve(opts.tmpBaseDir ?? tmpdir());
  const jobHomeDir = join(baseTmp, `pi-job-${req.jobId}-${process.pid}-${Date.now().toString(36)}`);
  mkdirSync(jobHomeDir, { recursive: true, mode: 0o700 });

  const bridgeConfigPath = join(jobHomeDir, "bridge-config.json");
  const srtConfigPath = join(jobHomeDir, "srt.json");
  writeFileSync(
    bridgeConfigPath,
    JSON.stringify({
      bridgeUrl: req.bridgeUrl,
      bridgeToken: req.bridgeToken,
      modelId: req.modelId ?? "worker",
    }),
    { mode: 0o600 },
  );

  const srtConfig = buildSrtConfig({
    chatDirPath,
    jobHomeDir,
    bridgeHostPort: req.bridgeHostPort,
    sandboxesRoot,
  });
  writeFileSync(srtConfigPath, JSON.stringify(srtConfig, null, 2), { mode: 0o600 });

  const piArgs: string[] = [
    "--mode", "json",
    "--no-session",
    "-ns",
    "-nc",
    "-na",
    "-ne",
    "--no-mcp",
    "-np",
    "--offline",
    "--provider", "yugang-bridge",
    "--model", req.modelId ?? "worker",
  ];
  for (const skill of req.skills) {
    piArgs.push("--skill", resolve(opts.skillsRoot, skill));
  }
  if (req.systemPromptPath) {
    piArgs.push("--system-prompt", resolve(opts.skillsRoot, req.systemPromptPath));
  }
  if (req.extensionPath) {
    piArgs.push("-e", resolve(opts.skillsRoot, req.extensionPath));
  }

  const childEnv: NodeJS.ProcessEnv = {
    PATH: hostEnv().PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: hostEnv().LANG ?? "C.UTF-8",
    TZ: hostEnv().TZ ?? "Asia/Shanghai",
    HOME: jobHomeDir,
    TMPDIR: jobHomeDir,
    YUGANG_BRIDGE_CONFIG_FILE: bridgeConfigPath,
    NODE_OPTIONS: "--use-env-proxy",
    ...(req.envOverrides ?? {}),
  };

  const maxSteps = req.maxSteps ?? DEFAULT_MAX_STEPS;
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = req.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  try {
    return await new Promise<PiWorkerExecResult>((resolveResult) => {
      const child = spawn(srtBin, ["-s", srtConfigPath, "--", piBin, ...piArgs], {
        cwd: chatDirPath,
        env: childEnv,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let aborted = false;
      let abortReason = "";
      let stepsSeen = 0;
      let lineBuf = "";
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const terminate = (reason: string) => {
        if (settled || aborted) return;
        aborted = true;
        abortReason = reason;
        if (child.pid !== undefined) {
          killProcessGroup(child.pid, "SIGTERM");
          graceTimer = setTimeout(() => {
            if (child.pid !== undefined) killProcessGroup(child.pid, "SIGKILL");
          }, killGraceMs);
          graceTimer.unref?.();
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => terminate("idle_timeout"), idleTimeoutMs);
          idleTimer.unref?.();
        }
      };

      const totalTimer = setTimeout(() => terminate("timeout"), timeoutMs);
      totalTimer.unref?.();
      resetIdleTimer();

      const onAbort = () => terminate("aborted");
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        stdoutChunks.push(chunk);
        lineBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as { type?: string; message?: { role?: string }; willRetry?: boolean };
            if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.willRetry !== true) {
              stepsSeen += 1;
              if (stepsSeen > maxSteps) terminate("max_steps_exceeded");
            }
          } catch {
            // ignore non-JSON stdout lines
          }
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        stderrChunks.push(chunk);
      });

      const cleanupTimers = () => {
        clearTimeout(totalTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (graceTimer) clearTimeout(graceTimer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      };

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolveResult({
          status: "failed",
          summary: "",
          rawText: "",
          steps: stepsSeen,
          durationMs: Date.now() - startedAt,
          error: `spawn_error:${err.message}`,
        });
      });

      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        const parsed = parsePiJsonStream(stdout);
        if (aborted) {
          resolveResult({
            status: abortReason === "aborted" ? "aborted" : "failed",
            summary: parsed.summary,
            rawText: parsed.rawText,
            steps: parsed.steps || stepsSeen,
            durationMs: Date.now() - startedAt,
            error: abortReason,
          });
          return;
        }
        if (code !== 0 || parsed.error) {
          const errMsg = parsed.error || stderr.slice(0, 400) || `exit_${code ?? signal ?? "unknown"}`;
          resolveResult({
            status: "failed",
            summary: parsed.summary,
            rawText: parsed.rawText,
            steps: parsed.steps || stepsSeen,
            durationMs: Date.now() - startedAt,
            error: errMsg,
          });
          return;
        }
        resolveResult({
          status: "ok",
          summary: parsed.summary,
          rawText: parsed.rawText,
          steps: parsed.steps || stepsSeen,
          durationMs: Date.now() - startedAt,
        });
      });

      // 任务原文经 stdin 传入，避免暴露在 argv / ps 中
      child.stdin?.end(req.task);
    });
  } finally {
    rmSync(jobHomeDir, { recursive: true, force: true });
  }
}
