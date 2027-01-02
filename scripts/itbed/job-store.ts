import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RoleThinkingLevel } from "../../src/model/config-schema.ts";
import { DATA_HOME } from "../../src/paths.ts";
import type { ReplayProgressSnapshot } from "./chatlog-replay.ts";

export type ReplayJobStatus =
  | "pending"
  | "running"
  | "done"
  | "partial"
  | "failed"
  | "cancelled"
  | "crashed";

export type ReplayTaskStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "cancelled"
  | "crashed";

export type ReplayTarget = "local" | "macmini";

export interface ReplayTaskState {
  persona: string;
  slug: string;
  index: number;
  status: ReplayTaskStatus;
  portBase?: number;
  pid?: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number;
  error?: string;
  progress?: ReplayProgressSnapshot;
  reportPath?: string;
}

export interface ReplayJobRecord {
  jobId: string;
  status: ReplayJobStatus;
  target: ReplayTarget;
  datasetSpec: string;
  datasetKind: "preset" | "file" | "group";
  datasetInputPath?: string;
  mediaRoot?: string;
  groupId?: string;
  groupDay?: string;
  groupLimit?: number;
  model: string;
  thinking?: RoleThinkingLevel;
  beats?: number;
  warmup?: number;
  window?: number;
  stepSeconds?: number;
  toolDefault?: "real" | "mock";
  mockTools?: string[];
  realTools?: string[];
  memesDir?: string;
  configPatch?: Record<string, unknown>;
  beatTimeoutMs?: number;
  concurrency: number;
  keepSandbox: boolean;
  keepRemote?: boolean;
  useLan?: boolean;
  supervisorPid?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
  error?: string;
  tasks: ReplayTaskState[];
}

export interface ParsedReportMetrics {
  speakRate?: string;
  p50Len?: string;
  iqrRatio?: string;
  multiMsgRate?: string;
  cacheHit?: string;
  costCny?: string;
  alerts?: number;
}

const JOB_ID_RE = /^[A-Za-z0-9._-]+$/;

export function isTerminalJobStatus(status: ReplayJobStatus): boolean {
  return status === "done" || status === "partial" || status === "failed" || status === "cancelled" || status === "crashed";
}

export function isValidJobId(jobId: string): boolean {
  return jobId.length > 0 && jobId.length <= 96 && JOB_ID_RE.test(jobId) && !jobId.includes("..");
}

export function generateJobId(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function personaSlug(persona: string, index: number): string {
  const asciiPrefix = persona
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16);
  const hash = createHash("sha256").update(persona).digest("hex").slice(0, 8);
  return asciiPrefix ? `p${index}-${asciiPrefix}-${hash}` : `p${index}-${hash}`;
}

/**
 * 优先读入参 dataHome → 当前 process.env.YUGANG_HOME → src/paths.ts DATA_HOME，
 * 避免模块加载期冻结路径影响测试隔离。
 */
export function replayJobsRoot(dataHome?: string): string {
  const base = dataHome ?? (process.env.YUGANG_HOME || DATA_HOME);
  return join(base, "replay-jobs");
}

export function jobDirOf(jobId: string, dataHome?: string): string {
  if (!isValidJobId(jobId)) {
    throw new Error(`非法 jobId：${jobId}`);
  }
  return join(replayJobsRoot(dataHome), jobId);
}

export function createInitialJobRecord(opts: {
  jobId: string;
  target: ReplayTarget;
  datasetSpec: string;
  datasetKind: "preset" | "file" | "group";
  datasetInputPath?: string;
  mediaRoot?: string;
  groupId?: string;
  groupDay?: string;
  groupLimit?: number;
  personas: readonly string[];
  model: string;
  thinking?: RoleThinkingLevel;
  beats?: number;
  warmup?: number;
  window?: number;
  stepSeconds?: number;
  toolDefault?: "real" | "mock";
  mockTools?: readonly string[];
  realTools?: readonly string[];
  memesDir?: string;
  configPatch?: Record<string, unknown>;
  beatTimeoutMs?: number;
  concurrency: number;
  keepSandbox: boolean;
  keepRemote?: boolean;
  useLan?: boolean;
}): ReplayJobRecord {
  const now = Date.now();
  return {
    jobId: opts.jobId,
    status: "pending",
    target: opts.target,
    datasetSpec: opts.datasetSpec,
    datasetKind: opts.datasetKind,
    ...(opts.datasetInputPath !== undefined ? { datasetInputPath: opts.datasetInputPath } : {}),
    ...(opts.mediaRoot !== undefined ? { mediaRoot: opts.mediaRoot } : {}),
    ...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
    ...(opts.groupDay !== undefined ? { groupDay: opts.groupDay } : {}),
    ...(opts.groupLimit !== undefined ? { groupLimit: opts.groupLimit } : {}),
    model: opts.model,
    ...(opts.thinking !== undefined ? { thinking: opts.thinking } : {}),
    ...(opts.beats !== undefined ? { beats: opts.beats } : {}),
    ...(opts.warmup !== undefined ? { warmup: opts.warmup } : {}),
    ...(opts.window !== undefined ? { window: opts.window } : {}),
    ...(opts.stepSeconds !== undefined ? { stepSeconds: opts.stepSeconds } : {}),
    ...(opts.toolDefault !== undefined ? { toolDefault: opts.toolDefault } : {}),
    ...(opts.mockTools !== undefined ? { mockTools: [...opts.mockTools] } : {}),
    ...(opts.realTools !== undefined ? { realTools: [...opts.realTools] } : {}),
    ...(opts.memesDir !== undefined ? { memesDir: opts.memesDir } : {}),
    ...(opts.configPatch !== undefined ? { configPatch: opts.configPatch } : {}),
    ...(opts.beatTimeoutMs !== undefined ? { beatTimeoutMs: opts.beatTimeoutMs } : {}),
    concurrency: opts.concurrency,
    keepSandbox: opts.keepSandbox,
    ...(opts.keepRemote !== undefined ? { keepRemote: opts.keepRemote } : {}),
    ...(opts.useLan !== undefined ? { useLan: opts.useLan } : {}),
    createdAt: now,
    updatedAt: now,
    tasks: opts.personas.map((persona, index) => ({
      persona,
      slug: personaSlug(persona, index),
      index,
      status: "pending",
    })),
  };
}

export function writeJobRecord(jobDir: string, record: ReplayJobRecord): void {
  mkdirSync(jobDir, { recursive: true });
  record.updatedAt = Date.now();
  const target = join(jobDir, "job.json");
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tmp, target);
}

export function readJobRecord(jobDir: string): ReplayJobRecord {
  const target = join(jobDir, "job.json");
  return JSON.parse(readFileSync(target, "utf8")) as ReplayJobRecord;
}

export function defaultCheckSupervisorProcess(pid: number, jobId: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return cmdline.includes("orchestrator.ts") && cmdline.includes(jobId);
  } catch {
    return false;
  }
}

export function readJobWithLiveness(
  jobDir: string,
  checkProcess: (pid: number, jobId: string) => boolean = defaultCheckSupervisorProcess,
): ReplayJobRecord {
  const record = readJobRecord(jobDir);
  if (record.status === "running" || record.status === "pending") {
    const pid = record.supervisorPid;
    if (pid !== undefined && !checkProcess(pid, record.jobId)) {
      // TOCTOU 防护：ps 检活期间 supervisor 可能已写完终态并正常退出，重读最新账本确认
      const latest = readJobRecord(jobDir);
      if (latest.status !== "running" && latest.status !== "pending") {
        return latest;
      }
      latest.status = "crashed";
      latest.finishedAt = Date.now();
      latest.error = latest.error ?? `supervisor 进程 ${pid} 已退出或 PID 被复用`;
      for (const task of latest.tasks) {
        if (task.status === "pending" || task.status === "running") {
          task.status = "crashed";
          task.finishedAt = latest.finishedAt;
          task.error = task.error ?? "supervisor 异常退出";
        }
      }
      writeJobRecord(jobDir, latest);
      return latest;
    }
  }
  return record;
}

export function listJobRecords(dataHome?: string): ReplayJobRecord[] {
  const root = replayJobsRoot(dataHome);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  const records: ReplayJobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidJobId(entry.name)) continue;
    const jobDir = join(root, entry.name);
    if (!existsSync(join(jobDir, "job.json"))) continue;
    try {
      records.push(readJobWithLiveness(jobDir));
    } catch {
      // 损坏的单条任务不阻断列表展示
    }
  }
  records.sort((a, b) => b.createdAt - a.createdAt);
  return records;
}

export function parseReportMetrics(reportMd: string): ParsedReportMetrics {
  const out: ParsedReportMetrics = {};

  const speakMatch = /- 逐拍发言：(\d+)\s*\/\s*(\d+)\s*拍（([^）]+)）/.exec(reportMd);
  if (speakMatch) {
    out.speakRate = `${speakMatch[1]}/${speakMatch[2]} (${speakMatch[3]})`;
  }

  const p50Match = /\|\s*P50 字数\s*\|\s*([^|\s]+)\s*\|/.exec(reportMd);
  if (p50Match) {
    out.p50Len = p50Match[1];
  }

  const iqrMatch = /\|\s*字数参差度\(IQR比\)\s*\|\s*([^|\s]+)\s*\|/.exec(reportMd);
  if (iqrMatch) {
    out.iqrRatio = iqrMatch[1];
  }

  const multiMatch = /\|\s*多条率[^|]*\|\s*([^|\s]+)\s*\|/.exec(reportMd);
  if (multiMatch) {
    out.multiMsgRate = multiMatch[1];
  }

  const cacheMatch = /- 缓存命中率：([0-9.]+%)/.exec(reportMd);
  if (cacheMatch) {
    out.cacheHit = cacheMatch[1];
  }

  const costMatch = /- 等效费用：(¥[0-9.]+)/.exec(reportMd);
  if (costMatch) {
    out.costCny = costMatch[1];
  }

  const alertSectionMatch = /## ⚠ 自动异常哨兵\s*\n([\s\S]*?)(?:\n## |\n- 逐拍发言|\n*$)/.exec(reportMd);
  if (alertSectionMatch) {
    const bulletLines = alertSectionMatch[1]!
      .split("\n")
      .filter((line) => /^\s*-\s+\[(?:ERROR|WARN)\]/i.test(line));
    out.alerts = bulletLines.length;
  } else {
    out.alerts = 0;
  }

  return out;
}

export function renderJobSummaryMarkdown(record: ReplayJobRecord, jobDir: string): string {
  const lines: string[] = [];
  lines.push(`# 回放任务汇总：${record.jobId}`);
  lines.push("");
  lines.push(`- 状态：\`${record.status}\`｜目标：\`${record.target}\`｜数据集：\`${record.datasetSpec}\``);
  lines.push(`- 模型：\`${record.model}\`${record.thinking ? `｜thinking：\`${record.thinking}\`` : ""}｜并发：\`${record.concurrency}\``);
  if (record.error) lines.push(`- 任务错误：${record.error}`);
  lines.push("");
  lines.push("| 人格 | 状态 | 逐拍发言 | P50 | IQR比 | 多条率 | 缓存命中 | 等效费用 | 告警 | 备注 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const task of record.tasks) {
    const reportPath = task.reportPath ?? join(jobDir, "tasks", task.slug, "report.md");
    const metrics = existsSync(reportPath)
      ? parseReportMetrics(readFileSync(reportPath, "utf8"))
      : {};
    const note = task.error ? task.error.replace(/\|/g, "/") : "";
    lines.push(
      `| ${task.persona} | \`${task.status}\` | ${metrics.speakRate ?? "—"} | ${metrics.p50Len ?? "—"} | ${metrics.iqrRatio ?? "—"} | ${metrics.multiMsgRate ?? "—"} | ${metrics.cacheHit ?? "—"} | ${metrics.costCny ?? "—"} | ${metrics.alerts ?? "—"} | ${note} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
