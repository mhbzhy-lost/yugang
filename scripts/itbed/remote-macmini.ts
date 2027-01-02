import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { REPO_ROOT } from "../../src/paths.ts";
import type { ReplayProgressSnapshot } from "./chatlog-replay.ts";
import { writeJobRecord, type ReplayJobRecord } from "./job-store.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_REPLAY_IMAGE = process.env.YUGANG_REPLAY_IMAGE || "node:22-bookworm-slim";
const DEFAULT_POLL_MS = 2_000;
const MAX_CONSECUTIVE_INSPECT_FAILURES = 10;
const REMOTE_PATH_PREFIX = 'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:$PATH"; ';

export interface ConnectResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RemoteMacminiDeps {
  readonly connectScript?: string;
  readonly runConnect?: (args: readonly string[]) => Promise<ConnectResult>;
  readonly packSourceTarball?: (tarPath: string) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly remoteHome?: string;
  readonly image?: string;
}

export function findHomeConnectScript(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [
    env.HOME_CONNECT_SCRIPT,
    join(env.HOME ?? homedir(), ".agents", "skills", "home-connect", "scripts", "connect.sh"),
    join(env.HOME ?? homedir(), "harness-config", "skills", "home-connect", "scripts", "connect.sh"),
    join(REPO_ROOT, ".agents", "skills", "home-connect", "scripts", "connect.sh"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  return candidates.find((p) => existsSync(p));
}

export function buildMacminiContainerArgs(opts: {
  readonly jobId: string;
  readonly workDir: string;
  readonly personaSlug: string;
  readonly isOrbStack: boolean;
  readonly remoteHome?: string;
  readonly image?: string;
  readonly groupChatDir?: string;
  readonly mountHostMedia?: boolean;
  readonly mountMemes?: boolean;
  readonly mediaRootArg?: string;
  readonly replayArgs: readonly string[];
}): string[] {
  const remoteHome = opts.remoteHome ?? "$HOME";
  const image = opts.image ?? DEFAULT_REPLAY_IMAGE;
  const containerName = `yugang-replay-${opts.jobId}-${opts.personaSlug}`;
  const outDir = `${opts.workDir}/out-${opts.personaSlug}`;
  const perWorkDir = `${opts.workDir}/work-${opts.personaSlug}`;
  const inDir = `${opts.workDir}/in`;
  const mountHostMedia = opts.mountHostMedia ?? true;
  const mountMemes = opts.mountMemes ?? true;

  const args: string[] = [
    "run",
    "-d",
    "--init",
    "--name",
    containerName,
    ...(opts.isOrbStack ? [] : ["--add-host=host.docker.internal:host-gateway"]),
    "-e",
    "YUGANG_CONTAINER=",
    "-e",
    "YUGANG_ROOT=/work",
    "-e",
    "PROMPT_ROOT=",
    "-e",
    "AGENTS_ROOT=",
    "-e",
    "YUGANG_HOME=",
    "-e",
    "NO_PROXY=localhost,127.0.0.1,::1,host.docker.internal",
    "-v",
    `${perWorkDir}:/work`,
    "-v",
    `${remoteHome}/yugang/config:/host-config:ro`,
    "-v",
    `${remoteHome}/yugang/assets:/work/assets:ro`,
    "-v",
    `${remoteHome}/yugang/.node_modules-linux:/work/node_modules:ro`,
    ...(mountHostMedia ? ["-v", `${remoteHome}/yugang/var/media:/host-media:ro`] : []),
    ...(mountMemes ? ["-v", `${remoteHome}/yugang/var/media:/media:ro`] : []),
    ...(opts.groupChatDir ? ["-v", `${remoteHome}/yugang/var/sandbox/${opts.groupChatDir}:/chat-media:ro`] : []),
    "-v",
    `${inDir}:/in:ro`,
    "-v",
    `${outDir}:/out`,
    "-w",
    "/work",
    "--entrypoint",
    "node",
    image,
    "scripts/itbed/chatlog-replay.ts",
    ...opts.replayArgs,
    ...(opts.mediaRootArg ? ["--media-root", opts.mediaRootArg] : []),
    ...(mountMemes ? ["--memes-dir", "/media/memes"] : []),
    "--progress-file",
    "/out/progress.json",
    "--out",
    "/out/report.md",
  ];
  return args;
}

async function defaultPackSourceTarball(tarPath: string): Promise<void> {
  await execFileAsync(
    "tar",
    [
      "-czf",
      tarPath,
      "--exclude=._*",
      "--exclude=.DS_Store",
      "--exclude=__pycache__",
      "--exclude=node_modules",
      "--exclude=scripts/regional-training",
      "--exclude=scripts/comfy-tuner",
      "package.json",
      "src",
      "prompt",
      "agents",
      "packages",
      "scripts/itbed",
      "scripts/style-eval.ts",
      "scripts/cost.ts",
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
}

async function defaultRunConnect(script: string, args: readonly string[]): Promise<ConnectResult> {
  try {
    const { stdout, stderr } = await execFileAsync(script, [...args], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildRemoteShPrefix(useLan?: boolean): readonly string[] {
  return useLan ? ["lan", "sh"] : ["mac", "sh"];
}

function buildRemotePutPrefix(useLan?: boolean): readonly string[] {
  return useLan ? ["mac", "put-lan"] : ["mac", "put"];
}

function buildRemoteGetPrefix(useLan?: boolean): readonly string[] {
  return useLan ? ["mac", "get-lan"] : ["mac", "get"];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function cancelRemoteMacminiJob(
  jobId: string,
  slugs: readonly string[],
  deps?: RemoteMacminiDeps & { useLan?: boolean },
): Promise<void> {
  const script = deps?.connectScript ?? findHomeConnectScript();
  const runConnect = deps?.runConnect ?? (script ? (args: readonly string[]) => defaultRunConnect(script, args) : undefined);
  if (!runConnect) return;
  const remoteWorkDir = `/tmp/yugang-replay-${jobId}`;
  const containerNames = slugs.map((slug) => `yugang-replay-${jobId}-${slug}`);
  const rmContainers = containerNames.length > 0 ? `docker rm -f ${containerNames.join(" ")} >/dev/null 2>&1 || true; ` : "";
  await runConnect([
    ...buildRemoteShPrefix(deps?.useLan),
    `${REMOTE_PATH_PREFIX}${rmContainers}rm -rf ${shQuote(remoteWorkDir)}`,
  ]);
}

export async function runRemoteMacminiJob(
  record: ReplayJobRecord,
  jobDir: string,
  signal: AbortSignal,
  deps?: RemoteMacminiDeps,
): Promise<void> {
  const script = deps?.connectScript ?? findHomeConnectScript();
  const runConnect = deps?.runConnect ?? (script ? (args: readonly string[]) => defaultRunConnect(script, args) : undefined);
  if (!runConnect) {
    throw new Error("未找到 home-connect connect.sh 脚本，无法连接 macmini");
  }
  const packTar = deps?.packSourceTarball ?? defaultPackSourceTarball;
  const pollMs = deps?.pollIntervalMs ?? DEFAULT_POLL_MS;
  const remoteWorkDir = `/tmp/yugang-replay-${record.jobId}`;
  const localTmpDir = join(jobDir, ".remote-stage");
  const localTarPath = join(localTmpDir, "src.tar.gz");
  mkdirSync(localTmpDir, { recursive: true });

  const sh = (cmd: string): Promise<ConnectResult> =>
    runConnect([...buildRemoteShPrefix(record.useLan), `${REMOTE_PATH_PREFIX}${cmd}`]);
  const put = (src: string, dst: string): Promise<ConnectResult> => runConnect([...buildRemotePutPrefix(record.useLan), src, dst]);
  const get = (src: string, dst: string): Promise<ConnectResult> => runConnect([...buildRemoteGetPrefix(record.useLan), src, dst]);

  const confirmedExited = new Set<string>();
  const startedSlugs = new Set<string>();
  let completedNormally = false;

  try {
    // 1. 检测是否为 OrbStack、解析远端 $HOME 与远端媒体/表情包/群沙盒目录
    const orbRes = await sh("docker info 2>/dev/null | grep -qi OrbStack && echo true || echo false");
    const isOrbStack = orbRes.stdout.trim() === "true";
    const remoteHome = deps?.remoteHome ?? "$HOME";
    const groupChatDirName = record.datasetKind === "group" && record.groupId ? `qq_group_${record.groupId}` : undefined;
    const probeCmd = [
      `test -d ${remoteHome}/yugang/var/media && echo media=1 || echo media=0`,
      `test -d ${remoteHome}/yugang/var/media/memes && echo memes=1 || echo memes=0`,
      groupChatDirName
        ? `test -d ${remoteHome}/yugang/var/sandbox/${groupChatDirName} && echo chat=1 || echo chat=0`
        : `echo chat=0`,
    ].join("; ");
    const probeRes = await sh(probeCmd);
    const hasExplicitProbe = probeRes.exitCode === 0 && probeRes.stdout.includes("media=");
    const mountHostMedia = hasExplicitProbe ? probeRes.stdout.includes("media=1") : true;
    const mountMemes = hasExplicitProbe ? probeRes.stdout.includes("memes=1") : true;
    const hasGroupChatMedia = hasExplicitProbe ? probeRes.stdout.includes("chat=1") : Boolean(groupChatDirName);
    const groupChatDir = groupChatDirName && hasGroupChatMedia ? groupChatDirName : undefined;
    const presetRelMediaRoot = record.mediaRoot?.startsWith(`${REPO_ROOT}/`)
      ? record.mediaRoot.slice(REPO_ROOT.length + 1)
      : undefined;
    const mediaRootArg = groupChatDir
      ? "/chat-media"
      : presetRelMediaRoot
        ? `/work/${presetRelMediaRoot}`
        : mountHostMedia
          ? "/host-media"
          : undefined;

    // 2. 打包并上传源码 tarball（走 mac put，绝不用 mac cp）
    await packTar(localTarPath);
    await sh(`mkdir -p ${shQuote(remoteWorkDir)}/src ${shQuote(remoteWorkDir)}/in`);
    const putTarRes = await put(localTarPath, `${remoteWorkDir}/src.tar.gz`);
    if (putTarRes.exitCode !== 0) {
      throw new Error(`上传源码 tarball 失败：${putTarRes.stderr || putTarRes.stdout}`);
    }
    const unpackRes = await sh(`tar -xzf ${shQuote(remoteWorkDir)}/src.tar.gz -C ${shQuote(remoteWorkDir)}/src`);
    if (unpackRes.exitCode !== 0) {
      throw new Error(`远端解压源码失败：${unpackRes.stderr || unpackRes.stdout}`);
    }

    // 3. 准备输入数据集（group:* 从远端原话簿切 qq_group_<id>.jsonl，否则上传本地文件）
    let containerInputArg = "/in/data.jsonl";
    if (record.datasetKind === "group" && record.groupId) {
      const fileName = `qq_group_${record.groupId}.jsonl`;
      containerInputArg = `/in/${fileName}`;
      const daySpec = record.groupDay ?? "latest";
      const sliceLines = Math.max(200, (record.groupLimit ?? 40) * 8);
      const dayExpr = daySpec === "latest"
        ? `$(ls -1d ${remoteHome}/yugang/var/chatlog/20* 2>/dev/null | sort | tail -n 1)`
        : `${remoteHome}/yugang/var/chatlog/${daySpec}`;
      const sliceRes = await sh(
        `SRC="${dayExpr}/${fileName}"; test -f "$SRC" && tail -n ${sliceLines} "$SRC" > ${shQuote(`${remoteWorkDir}/in/${fileName}`)}`,
      );
      if (sliceRes.exitCode !== 0) {
        throw new Error(`远端原话簿切片失败（${fileName}）：${sliceRes.stderr || sliceRes.stdout}`);
      }
    } else if (record.datasetInputPath) {
      const putDataRes = await put(record.datasetInputPath, `${remoteWorkDir}/in/data.jsonl`);
      if (putDataRes.exitCode !== 0) {
        throw new Error(`上传数据集失败：${putDataRes.stderr || putDataRes.stdout}`);
      }
    }

    // 4. 按 record.concurrency 并发池拉起并轮询远端隔离容器（默认继承线上 models.json 与 fish.config.json）
    const maxConcurrency = Math.max(1, Math.min(record.concurrency, record.tasks.length));
    const queue = [...record.tasks];
    const active = new Map<string, (typeof record.tasks)[number]>();
    const inspectFailures = new Map<string, number>();

    const launchTask = async (task: (typeof record.tasks)[number]): Promise<void> => {
      const perWork = `${remoteWorkDir}/work-${task.slug}`;
      const perOut = `${remoteWorkDir}/out-${task.slug}`;
      const prepCmd = [
        `mkdir -p ${shQuote(perWork)}/config ${shQuote(perOut)}`,
        `cp -a ${shQuote(remoteWorkDir)}/src/. ${shQuote(perWork)}/`,
        `cp ${remoteHome}/yugang/config/models.json ${shQuote(perWork)}/config/models.json`,
        `if [ -f ${remoteHome}/yugang/fish.config.json ]; then cp ${remoteHome}/yugang/fish.config.json ${shQuote(perWork)}/fish.config.json; fi`,
        `ln -sf /host-config/auth.json ${shQuote(perWork)}/config/auth.json`,
        `for f in ${remoteHome}/yugang/config/gcp-*.json; do [ -e "$f" ] && ln -sf "/host-config/$(basename "$f")" ${shQuote(perWork)}/config/; done || true`,
      ].join(" && ");
      const prepRes = await sh(prepCmd);
      if (prepRes.exitCode !== 0) {
        task.status = "failed";
        task.error = `远端工作区准备失败：${prepRes.stderr || prepRes.stdout}`;
        task.finishedAt = Date.now();
        writeJobRecord(jobDir, record);
        return;
      }

      const replayArgs = [
        "--input",
        containerInputArg,
        "--persona",
        task.persona,
        "--model",
        record.model,
        ...(record.thinking ? ["--thinking", record.thinking] : []),
        ...(record.beats !== undefined ? ["--beats", String(record.beats)] : []),
        ...(record.warmup !== undefined ? ["--warmup", String(record.warmup)] : []),
        ...(record.window !== undefined ? ["--window", String(record.window)] : []),
        ...(record.stepSeconds !== undefined ? ["--step-seconds", String(record.stepSeconds)] : []),
        ...(record.toolDefault ? ["--tool-default", record.toolDefault] : []),
        ...(record.mockTools?.length ? ["--mock-tools", record.mockTools.join(",")] : []),
        ...(record.realTools?.length ? ["--real-tools", record.realTools.join(",")] : []),
        ...(record.beatTimeoutMs !== undefined ? ["--beat-timeout-ms", String(record.beatTimeoutMs)] : []),
        ...(record.configPatch ? ["--config-patch", JSON.stringify(record.configPatch)] : []),
      ];

      const dockerArgs = buildMacminiContainerArgs({
        jobId: record.jobId,
        workDir: remoteWorkDir,
        personaSlug: task.slug,
        isOrbStack,
        remoteHome,
        image: deps?.image,
        groupChatDir,
        mountHostMedia,
        mountMemes,
        mediaRootArg,
        replayArgs,
      });
      const startRes = await sh(`docker ${dockerArgs.map(shQuote).join(" ")}`);
      if (startRes.exitCode !== 0) {
        task.status = "failed";
        task.error = `远端容器启动失败：${startRes.stderr || startRes.stdout}`;
        task.finishedAt = Date.now();
        writeJobRecord(jobDir, record);
        return;
      }

      task.status = "running";
      task.startedAt = Date.now();
      startedSlugs.add(task.slug);
      active.set(task.slug, task);
      writeJobRecord(jobDir, record);
    };

    while ((queue.length > 0 || active.size > 0) && !signal.aborted) {
      while (queue.length > 0 && active.size < maxConcurrency && !signal.aborted) {
        const next = queue.shift()!;
        await launchTask(next);
      }
      if (active.size === 0) break;

      for (const task of [...active.values()]) {
        if (signal.aborted) break;
        const taskDir = join(jobDir, "tasks", task.slug);
        mkdirSync(taskDir, { recursive: true });
        const localProgress = join(taskDir, "progress.json");
        const getProg = await get(`${remoteWorkDir}/out-${task.slug}/progress.json`, localProgress);
        if (getProg.exitCode === 0 && existsSync(localProgress)) {
          try {
            task.progress = JSON.parse(readFileSync(localProgress, "utf8")) as ReplayProgressSnapshot;
          } catch {
            // 忽略半写快照
          }
        }
        const containerName = `yugang-replay-${record.jobId}-${task.slug}`;
        const insp = await sh(`docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' ${shQuote(containerName)}`);
        const parts = insp.stdout.trim().split(/\s+/);
        if (insp.exitCode !== 0 || parts.length < 2 || (parts[0] !== "true" && parts[0] !== "false")) {
          const fails = (inspectFailures.get(task.slug) ?? 0) + 1;
          inspectFailures.set(task.slug, fails);
          process.stderr.write(
            `[remote-macmini] docker inspect 瞬时失败 (${fails}/${MAX_CONSECUTIVE_INSPECT_FAILURES}) container=${containerName} exit=${insp.exitCode}\n`,
          );
          if (fails >= MAX_CONSECUTIVE_INSPECT_FAILURES) {
            active.delete(task.slug);
            task.status = "failed";
            task.finishedAt = Date.now();
            task.exitCode = 1;
            task.error = `连续 ${fails} 次 SSH 探测容器状态失败`;
            writeJobRecord(jobDir, record);
          }
          continue;
        }
        inspectFailures.delete(task.slug);
        const isRunning = parts[0] === "true";
        const exitCode = Number(parts[1]);
        if (!isRunning) {
          confirmedExited.add(task.slug);
          active.delete(task.slug);
          task.finishedAt = Date.now();
          task.exitCode = Number.isFinite(exitCode) ? exitCode : 1;
          const localReport = join(taskDir, "report.md");
          const getRep = await get(`${remoteWorkDir}/out-${task.slug}/report.md`, localReport);
          if (getRep.exitCode === 0 && existsSync(localReport)) {
            task.reportPath = localReport;
          }
          if (task.exitCode === 0) {
            task.status = "done";
          } else {
            task.status = "failed";
            task.error = `远端容器退出码 ${task.exitCode}`;
          }
          writeJobRecord(jobDir, record);
          if (!record.keepRemote) {
            await sh(`docker rm -f ${shQuote(containerName)} >/dev/null 2>&1 || true`);
          }
        }
      }
      if (active.size > 0 && !signal.aborted) {
        await sleep(pollMs);
      }
    }

    if (signal.aborted) {
      for (const task of record.tasks) {
        if (active.has(task.slug) || task.status === "pending" || task.status === "running") {
          task.status = "cancelled";
          task.finishedAt = Date.now();
          task.error = "任务已取消";
        }
      }
      writeJobRecord(jobDir, record);
    } else {
      completedNormally = true;
    }
  } finally {
    if (!record.keepRemote) {
      try {
        // 仅在明确取消或全部已启动容器确认退出时整目录清理；避免瞬时异常误杀仍在运行的远端容器
        const allConfirmedExited = [...startedSlugs].every((s) => confirmedExited.has(s));
        if (signal.aborted || (completedNormally && allConfirmedExited)) {
          await cancelRemoteMacminiJob(
            record.jobId,
            record.tasks.map((t) => t.slug),
            { ...deps, useLan: record.useLan },
          );
        } else if (confirmedExited.size > 0) {
          const exitedNames = [...confirmedExited].map((s) => `yugang-replay-${record.jobId}-${s}`);
          await sh(`docker rm -f ${exitedNames.join(" ")} >/dev/null 2>&1 || true`);
        }
      } catch {
        // 清场失败不覆盖主结果
      }
    }
    try {
      rmSync(localTmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
