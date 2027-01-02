import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseReplayToolPolicy } from "../../src/app/replay-tool-policy.ts";
import { AUTH_PATH, MODELS_CONFIG_PATH, PROMPT_ROOT } from "../../src/paths.ts";
import type { RoleThinkingLevel } from "../../src/model/config-schema.ts";
import { listPresetDatasets, parseReplayThinking, resolveReplayDataset } from "./datasets.ts";
import {
  createInitialJobRecord,
  defaultCheckSupervisorProcess,
  generateJobId,
  isTerminalJobStatus,
  isValidJobId,
  jobDirOf,
  listJobRecords,
  readJobRecord,
  readJobWithLiveness,
  renderJobSummaryMarkdown,
  writeJobRecord,
  type ReplayJobRecord,
  type ReplayTarget,
} from "./job-store.ts";
import { runJobSupervisor, spawnDetachedSupervisor } from "./orchestrator.ts";
import { cancelRemoteMacminiJob } from "./remote-macmini.ts";

export type ReplayOrchestratorSubcommand =
  | "run"
  | "status"
  | "report"
  | "wait"
  | "list"
  | "cancel"
  | "datasets";

export const REPLAY_ORCHESTRATOR_SUBCOMMANDS = new Set<ReplayOrchestratorSubcommand>([
  "run",
  "status",
  "report",
  "wait",
  "list",
  "cancel",
  "datasets",
]);

function isTerminalStatus(status: ReplayJobRecord["status"]): boolean {
  return isTerminalJobStatus(status);
}

function listAvailablePersonas(promptRoot: string = PROMPT_ROOT): Set<string> {
  const dir = join(promptRoot, "personas");
  if (!existsSync(dir)) return new Set();
  const names = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      names.add(entry.name.slice(0, -3));
    }
  }
  return names;
}

function hasLocalModelAndAuth(modelsPath: string, authPath: string, model: string): boolean {
  if (!existsSync(modelsPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as {
      models?: { main?: { provider?: string; model?: string } };
      providers?: Record<string, { api?: string; models?: Array<{ id?: string }> }>;
    };
    let provider: string | undefined;
    if (model === "real") {
      provider = parsed.models?.main?.provider;
      if (!provider || !parsed.models?.main?.model) return false;
    } else {
      const slash = model.indexOf("/");
      if (slash <= 0 || slash === model.length - 1) return false;
      provider = model.slice(0, slash);
      const modelId = model.slice(slash + 1);
      const list = parsed.providers?.[provider]?.models;
      if (!Array.isArray(list) || !list.some((m) => m?.id === modelId)) return false;
    }
    if (parsed.providers?.[provider]?.api === "google-vertex") {
      const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
      if (adc && existsSync(adc)) return true;
      return existsSync(join(homedir(), ".config", "gcloud", "application_default_credentials.json"));
    }
    if (!existsSync(authPath)) return false;
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    const entry = auth?.[provider];
    return Boolean(entry && (typeof entry === "string" ? entry.length > 0 : typeof entry === "object" && Object.keys(entry).length > 0));
  } catch {
    return false;
  }
}

export function resolveReplayTarget(opts: {
  readonly requested: "auto" | "local" | "macmini";
  readonly datasetKind: "preset" | "file" | "group";
  readonly model: string;
  readonly modelsPath?: string;
  readonly authPath?: string;
}): ReplayTarget {
  if (opts.requested === "local") return "local";
  if (opts.requested === "macmini") return "macmini";
  // auto 选路规则：group:* 走 macmini；faux 走 local；真模型核本地 models.json 与对应 provider 凭据
  if (opts.datasetKind === "group") return "macmini";
  if (opts.model === "faux") return "local";
  const modelsPath = opts.modelsPath ?? MODELS_CONFIG_PATH;
  const authPath = opts.authPath ?? AUTH_PATH;
  return hasLocalModelAndAuth(modelsPath, authPath, opts.model) ? "local" : "macmini";
}

function takeOpt(args: readonly string[], i: number, flag: string): { value: string; next: number } {
  const raw = args[i]!;
  const eq = raw.indexOf("=");
  if (eq >= 0) {
    const val = raw.slice(eq + 1);
    if (!val) throw new Error(`参数 ${flag} 缺少值`);
    return { value: val, next: i };
  }
  const val = args[i + 1];
  if (val === undefined || val.length === 0) throw new Error(`参数 ${flag} 缺少值`);
  return { value: val, next: i + 1 };
}

function parsePersonas(raw: string): string[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) throw new Error("--persona 不能为空");
  const seen = new Set<string>();
  for (const name of items) {
    if (seen.has(name)) {
      throw new Error(`--persona 存在重复项：${name}`);
    }
    seen.add(name);
  }
  const available = listAvailablePersonas();
  if (available.size > 0) {
    for (const name of items) {
      if (!available.has(name)) {
        throw new Error(`未知人格：${name}（可选：${[...available].sort().join(", ")}）`);
      }
    }
  }
  return items;
}

function formatStatusLine(record: ReplayJobRecord): string {
  const lines: string[] = [];
  lines.push(`jobId: ${record.jobId}  status: ${record.status}  target: ${record.target}  data: ${record.datasetSpec}  model: ${record.model}`);
  for (const task of record.tasks) {
    const prog = task.progress
      ? `  progress=${task.progress.completedBeats}/${task.progress.totalBeats} (spoke=${task.progress.spokeBeats}, err=${task.progress.errorBeats})`
      : "";
    const err = task.error ? `  err=${task.error}` : "";
    lines.push(`  - ${task.persona} [${task.status}]${prog}${err}`);
  }
  return lines.join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export interface ReplayOrchestratorCliDeps {
  readonly spawnDetachedSupervisor?: (jobDir: string) => number | undefined;
  readonly runJobSupervisor?: (jobDir: string) => Promise<ReplayJobRecord | void>;
}

async function handleRun(args: readonly string[], deps?: ReplayOrchestratorCliDeps): Promise<number> {
  let dataSpec: string | undefined;
  let personaRaw: string | undefined;
  let model = "real";
  let thinking: RoleThinkingLevel | undefined;
  let targetReq: "auto" | "local" | "macmini" = "auto";
  let concurrency = 2;
  let beats: number | undefined;
  let warmup: number | undefined;
  let windowSize: number | undefined;
  let stepSeconds: number | undefined;
  let toolDefault: "real" | "mock" | undefined;
  let mockTools: string[] | undefined;
  let realTools: string[] | undefined;
  let memesDir: string | undefined;
  let beatTimeoutMs: number | undefined;
  let configPatch: Record<string, unknown> | undefined;
  let sync = false;
  let keepSandbox = false;
  let keepRemote = false;
  let useLan = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    switch (flag) {
      case "--data": {
        const t = takeOpt(args, i, flag);
        dataSpec = t.value;
        i = t.next;
        break;
      }
      case "--persona": {
        const t = takeOpt(args, i, flag);
        personaRaw = t.value;
        i = t.next;
        break;
      }
      case "--model": {
        const t = takeOpt(args, i, flag);
        model = t.value.trim();
        i = t.next;
        break;
      }
      case "--thinking": {
        const t = takeOpt(args, i, flag);
        thinking = parseReplayThinking(t.value);
        i = t.next;
        break;
      }
      case "--target": {
        const t = takeOpt(args, i, flag);
        if (t.value !== "auto" && t.value !== "local" && t.value !== "macmini") {
          throw new Error(`--target 仅支持 auto|local|macmini，收到：${t.value}`);
        }
        targetReq = t.value;
        i = t.next;
        break;
      }
      case "--concurrency": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isInteger(n) || n < 1 || n > 16) {
          throw new Error(`--concurrency 必须是 1..16 的整数，收到：${t.value}`);
        }
        concurrency = n;
        i = t.next;
        break;
      }
      case "--beats": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isInteger(n) || n < 1 || n > 500) {
          throw new Error(`--beats 必须是 1..500 的整数，收到：${t.value}`);
        }
        beats = n;
        i = t.next;
        break;
      }
      case "--warmup": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isInteger(n) || n < 0) {
          throw new Error(`--warmup 必须是非负整数，收到：${t.value}`);
        }
        warmup = n;
        i = t.next;
        break;
      }
      case "--window": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
          throw new Error(`--window 必须是 1..1000 的整数，收到：${t.value}`);
        }
        windowSize = n;
        i = t.next;
        break;
      }
      case "--step-seconds": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isFinite(n) || n < 1 || n > 86_400) {
          throw new Error(`--step-seconds 必须是 1..86400，收到：${t.value}`);
        }
        stepSeconds = n;
        i = t.next;
        break;
      }
      case "--tool-default": {
        const t = takeOpt(args, i, flag);
        if (t.value !== "real" && t.value !== "mock") {
          throw new Error(`--tool-default 仅支持 real|mock，收到：${t.value}`);
        }
        toolDefault = t.value;
        i = t.next;
        break;
      }
      case "--mock-tools": {
        const t = takeOpt(args, i, flag);
        mockTools = t.value.split(",").map((s) => s.trim()).filter(Boolean);
        i = t.next;
        break;
      }
      case "--real-tools": {
        const t = takeOpt(args, i, flag);
        realTools = t.value.split(",").map((s) => s.trim()).filter(Boolean);
        i = t.next;
        break;
      }
      case "--memes-dir": {
        const t = takeOpt(args, i, flag);
        memesDir = resolve(t.value);
        i = t.next;
        break;
      }
      case "--beat-timeout-ms": {
        const t = takeOpt(args, i, flag);
        const n = Number(t.value);
        if (!Number.isInteger(n) || n < 1_000 || n > 3_600_000) {
          throw new Error(`--beat-timeout-ms 必须是 1000..3600000 的整数，收到：${t.value}`);
        }
        beatTimeoutMs = n;
        i = t.next;
        break;
      }
      case "--config-patch": {
        const t = takeOpt(args, i, flag);
        const parsed = JSON.parse(t.value) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("--config-patch 必须是 JSON 对象");
        }
        configPatch = parsed as Record<string, unknown>;
        i = t.next;
        break;
      }
      case "--sync":
        sync = true;
        break;
      case "--keep-sandbox":
        keepSandbox = true;
        break;
      case "--keep-remote":
        keepRemote = true;
        break;
      case "--lan":
        useLan = true;
        break;
      default:
        throw new Error(`不认识的 run 参数：${raw}`);
    }
  }

  if (!dataSpec) throw new Error("缺少 --data <preset|path|group:<id>[@day[:N]]>");
  if (!personaRaw) throw new Error("缺少 --persona <p1,p2,...>");

  // 同步预检：模型格式、人格存在性与去重、数据集有效性、warmup/window 与工具策略冲突
  if (model !== "faux" && model !== "real") {
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) {
      throw new Error(`无效的 --model：${model}（期望 faux | real | <provider>/<model>）`);
    }
  }
  if (warmup !== undefined && windowSize !== undefined && warmup >= windowSize) {
    throw new Error(`--warmup 必须小于 --window（收到 warmup=${warmup}, window=${windowSize}）`);
  }
  parseReplayToolPolicy({ default: toolDefault ?? "mock", mock: mockTools ?? [], real: realTools ?? [] });
  const personas = parsePersonas(personaRaw);
  const dataset = resolveReplayDataset(dataSpec);
  const target = resolveReplayTarget({
    requested: targetReq,
    datasetKind: dataset.kind,
    model,
  });

  const jobId = generateJobId();
  const jobDir = jobDirOf(jobId);
  const record = createInitialJobRecord({
    jobId,
    target,
    datasetSpec: dataSpec,
    datasetKind: dataset.kind,
    ...(dataset.kind !== "group" ? { datasetInputPath: dataset.inputPath, mediaRoot: dataset.mediaRoot } : {}),
    ...(dataset.kind === "group" ? { groupId: dataset.groupId, groupDay: dataset.day, groupLimit: dataset.limit } : {}),
    personas,
    model,
    thinking,
    beats: beats ?? (dataset.kind !== "group" ? dataset.defaultBeats : undefined),
    ...((warmup ?? (dataset.kind !== "group" ? dataset.defaultWarmup : undefined)) !== undefined
      ? { warmup: warmup ?? (dataset.kind !== "group" ? dataset.defaultWarmup : undefined) }
      : {}),
    window: windowSize,
    stepSeconds,
    toolDefault,
    mockTools,
    realTools,
    memesDir,
    configPatch,
    beatTimeoutMs,
    concurrency,
    keepSandbox,
    keepRemote,
    useLan,
  });
  writeJobRecord(jobDir, record);

  if (sync) {
    const finalRec = deps?.runJobSupervisor
      ? (await deps.runJobSupervisor(jobDir)) ?? readJobWithLiveness(jobDir)
      : await runJobSupervisor(jobDir);
    console.log(formatStatusLine(finalRec));
    return finalRec.status === "done" ? 0 : 1;
  }

  const pid = deps?.spawnDetachedSupervisor
    ? deps.spawnDetachedSupervisor(jobDir)
    : spawnDetachedSupervisor(jobDir);
  console.log(`jobId: ${jobId}`);
  console.log(`target: ${target}  supervisorPid: ${pid}  dir: ${jobDir}`);
  console.log(`查看进度：npm run replay -- status ${jobId}`);
  console.log(`等待完成：npm run replay -- wait ${jobId}`);
  console.log(`查看汇总：npm run replay -- report ${jobId}`);
  return 0;
}

async function handleStatus(args: readonly string[]): Promise<number> {
  const jobId = args[0];
  if (!jobId || !isValidJobId(jobId)) {
    throw new Error(`非法或缺失 jobId：${jobId ?? ""}`);
  }
  const jobDir = jobDirOf(jobId);
  if (!existsSync(join(jobDir, "job.json"))) {
    throw new Error(`找不到任务：${jobId}`);
  }
  const record = readJobWithLiveness(jobDir);
  console.log(formatStatusLine(record));
  return 0;
}

async function handleReport(args: readonly string[]): Promise<number> {
  const jobId = args[0];
  if (!jobId || !isValidJobId(jobId)) {
    throw new Error(`非法或缺失 jobId：${jobId ?? ""}`);
  }
  const jobDir = jobDirOf(jobId);
  if (!existsSync(join(jobDir, "job.json"))) {
    throw new Error(`找不到任务：${jobId}`);
  }
  const summaryPath = join(jobDir, "summary.md");
  if (existsSync(summaryPath)) {
    console.log(readFileSync(summaryPath, "utf8"));
    return 0;
  }
  const record = readJobWithLiveness(jobDir);
  console.log(renderJobSummaryMarkdown(record, jobDir));
  return 0;
}

async function handleWait(args: readonly string[]): Promise<number> {
  const jobId = args[0];
  if (!jobId || !isValidJobId(jobId)) {
    throw new Error(`非法或缺失 jobId：${jobId ?? ""}`);
  }
  let timeoutMs = 600_000;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--timeout-ms" || args[i]!.startsWith("--timeout-ms=")) {
      const t = takeOpt(args, i, "--timeout-ms");
      const n = Number(t.value);
      if (!Number.isInteger(n) || n < 100) throw new Error(`无效 --timeout-ms：${t.value}`);
      timeoutMs = n;
      i = t.next;
    }
  }
  const jobDir = jobDirOf(jobId);
  if (!existsSync(join(jobDir, "job.json"))) {
    throw new Error(`找不到任务：${jobId}`);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = readJobWithLiveness(jobDir);
    if (isTerminalStatus(record.status)) {
      console.log(formatStatusLine(record));
      return record.status === "done" ? 0 : 1;
    }
    await sleep(300);
  }
  console.error(`[replay] 等待任务 ${jobId} 超时（${timeoutMs}ms）`);
  return 1;
}

async function handleList(): Promise<number> {
  const records = listJobRecords();
  if (records.length === 0) {
    console.log("暂无回放任务。");
    return 0;
  }
  for (const r of records) {
    console.log(`${r.jobId}  [${r.status}]  target=${r.target}  data=${r.datasetSpec}  model=${r.model}  personas=${r.tasks.map((t) => t.persona).join(",")}`);
  }
  return 0;
}

async function handleCancel(args: readonly string[]): Promise<number> {
  const jobId = args[0];
  if (!jobId || !isValidJobId(jobId)) {
    throw new Error(`非法或缺失 jobId：${jobId ?? ""}`);
  }
  const jobDir = jobDirOf(jobId);
  if (!existsSync(join(jobDir, "job.json"))) {
    throw new Error(`找不到任务：${jobId}`);
  }
  const record = readJobWithLiveness(jobDir);
  if (record.supervisorPid && defaultCheckSupervisorProcess(record.supervisorPid, record.jobId)) {
    const pid = record.supervisorPid;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && defaultCheckSupervisorProcess(pid, record.jobId)) {
      await sleep(100);
    }
    if (defaultCheckSupervisorProcess(pid, record.jobId)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
      await sleep(200);
    }
  }
  const latest = readJobRecord(jobDir);
  if (latest.target === "macmini") {
    await cancelRemoteMacminiJob(
      latest.jobId,
      latest.tasks.map((t) => t.slug),
      { useLan: latest.useLan },
    );
  }
  if (isTerminalJobStatus(latest.status) && latest.status !== "cancelled") {
    console.log(`任务 ${jobId} 已进入终态 ${latest.status}，未覆盖。`);
    return 0;
  }
  latest.status = "cancelled";
  latest.finishedAt = latest.finishedAt ?? Date.now();
  for (const task of latest.tasks) {
    if (task.status === "pending" || task.status === "running") {
      task.status = "cancelled";
      task.finishedAt = latest.finishedAt;
      task.error = "用户取消";
    }
  }
  writeJobRecord(jobDir, latest);
  console.log(`已取消任务：${jobId}`);
  return 0;
}

async function handleDatasets(): Promise<number> {
  const list = listPresetDatasets();
  for (const item of list) {
    console.log(`${item.name}（别名：${item.aliases.join(", ")}）  warmup=${item.defaultWarmup}  ${item.description}`);
  }
  return 0;
}

export async function runReplayOrchestratorCli(
  subcommand: ReplayOrchestratorSubcommand,
  args: readonly string[],
  deps?: ReplayOrchestratorCliDeps,
): Promise<number> {
  try {
    switch (subcommand) {
      case "run":
        return await handleRun(args, deps);
      case "status":
        return await handleStatus(args);
      case "report":
        return await handleReport(args);
      case "wait":
        return await handleWait(args);
      case "list":
        return await handleList();
      case "cancel":
        return await handleCancel(args);
      case "datasets":
        return await handleDatasets();
    }
  } catch (err) {
    console.error(`[replay] 失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
