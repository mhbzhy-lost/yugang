/**
 * IT bed sandbox 启动器 —— 一键拉起「faux NapCat + faux 60s + faux B 站 + 鱼」（Task I2）。
 *
 * 结构（docs/plans/2026-11-03-itbed.md）：
 *   1. 独立 sandbox：缺省 <repo>/var/itbed/sandbox（--sandbox-dir 可换），每次启动整目录
 *      重建——fresh db/media/workspace，绝不触碰仓库 var/ 的真数据；
 *   2. fish.config 覆盖层：从 parity manifest 的 fishConfig 快照生成，--config-patch 叠加。
 *      鱼的 cwd 是 <sandbox>/runtime（见 4），覆盖层真身写 runtime/fish.config.json——鱼按
 *      cwd 直接读它，engagement/engage/ammo/news 等只认文件的字段真正生效；sandbox 根另留
 *      一份相同内容的审计副本 fish.config.json。env 镜像保留为同源双通道（行为面不变）；
 *   3. 环境注入（spawn env，优先级高于 npm start 的 --env-file 加载——Node 语义：已存在的
 *      环境变量胜出 env-file，2026-11-03 本机实测）：
 *        ONEBOT_WS_URL/ONEBOT_TOKEN → faux NapCat；GROUPS=424242、MASTER_QQ=1000002（faux 值）；
 *        PROTOCOL_QQ 沿用 parity 非凭据值并与 napcat --self 对齐；GROUPS/master 不用生产值；
 *        SIXTY_BASE_URL/BILI_BASE_URL → faux 60s / faux B 站；
 *        AMBIENT_CHANCE/COOLDOWN_MS/DAILY_QUOTA/QUIET_HOURS/THINKING_LEVEL 等沿用 parity 脱敏值；
 *        YUGANG_HOME/MEDIA_ROOT/WORKSPACE_ROOT → sandbox 内路径；PROMPT_ROOT → runtime/prompt；
 *        AGENTS_ROOT 不显式注入，缺省由 YUGANG_ROOT 派生为 runtime/agents（软链到仓库 agents/）；
 *        token 类（MODELSCOPE_KEY 等）parity 里是占位符，不注入、不落 sandbox——不把真实
 *        token 复制进 sandbox。
 *   4. 启动顺序：先四个 faux 服务（含确定性模型，等 /health 全绿，仍从仓库根起）再 spawn `npm start`。
 *      鱼的 cwd 是 <sandbox>/runtime：里面只有符号链接（package.json/src/prompt/agents/
 *      node_modules → 仓库本体；var → sandbox/var）与生成的 fish.config.json、faux config，零复制——
 *      凭据/模型配置只经 config/ 链接按需读取；不放 .env，--env-file-if-exists 直接跳过，
 *      仓库真实 token 不进鱼进程。npm run 把脚本 cwd 固定在 package.json 所在目录且不
 *      realpath（2026-11-03 实测 npm 11.17.0：符号链接目录下 script-cwd 停在 runtime），
 *      所以鱼全程 cwd=runtime，热加载读的也是 runtime 覆盖层。
 *   5. 冒烟闭环（本脚本内置）：等鱼连上 faux NapCat（≤90s）→ POST /inject 注入一条 @鱼 →
 *      等 faux outbound.jsonl 出现记录（≤60s）→ SIGTERM 透传给鱼（进程组）→ 收掉全部
 *      faux → 打印 sandbox/outbound 路径与证据汇总。全程限时，无无限等待。
 *
 * 用法：
 *   node scripts/itbed/launch.ts [--sandbox-dir <dir>] [--port-base 4400]
 *                                [--config-patch '{"compact":{"maxTokens":100000}}' | @file.json]
 *                                [--serve | --no-smoke] [--serve-max-ms 600000]
 *                                [--memes-dir <dir>] [--assets-dir <dir>]
 *   端口分配：napcat=base、60s=base+1、bili=base+2（缺省 4400/4401/4402）。
 *   缺省（无 --serve）：冒烟闭环自动跑完并限时退出。
 *   --serve/--no-smoke（Task I3，驱动器 driver.ts 消费）：等鱼连上 faux NapCat 后打印一行
 *   `[itbed-ready] {JSON}`（含 sandbox、四 faux 端口、outbound/log 路径、注入 URL、测试群号），
 *   并写 <sandbox>/itbed-ready.json；然后挂住等待——不注入冒烟消息、不自行退出；
 *   SIGTERM/SIGINT（或鱼退出 / --serve-max-ms 上限）触发后按原有 teardown 顺序收摊。
 *   默认无参冒烟行为保持不变。
 *
 * 已知边界（不改 src 的前提下）：
 *   - bili-client 已支持 BILI_BASE_URL 覆盖（未设置默认 https://api.bilibili.com），launch 注入
 *     后 IT bed 会真正指向 faux B 站；
 *   - fish.config 的 voices/memeCooldown/ammo/news 只认文件——runtime 覆盖层已被鱼按 cwd
 *     读取，「以环境变量可表达的字段为限」的旧边界解除；
 *   - 工具相对 cwd 的 var/ 写入（draw/look/restart/config 等）经 runtime/var → sandbox/var
 *     链接落 sandbox，不再碰仓库 var/；config/ 是 sandbox 内 faux 配置，config 工具不会写穿仓库；
 *     runtime 不链接 scripts/，video 工具按
 *     cwd 找 scripts/video-frames.py 会落空（IT bed 已知降级面）；
 *   - 仓库 .env 不再经 env-file 进入鱼进程（runtime 无 .env）：其中唯一的真实 token
 *     MODELSCOPE_KEY 此前实际随 env-file 进入 IT bed 进程 env（src 未消费），现在彻底不进。
 */

import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseReplayToolPolicy } from "../../src/app/replay-tool-policy.ts";
import { buildIsolatedFishEnv, prepareSandboxModelConfig, stageMemesDir } from "./sandbox-config.ts";
import { parseReplayThinking } from "./datasets.ts";
import { exitSummaryOf, resolveFauxDrawSidecars } from "./draw-sidecars.ts";

// ── 常量：faux 世界观（与 faux NapCat 的固定名单/测试群对齐；一律不用生产值）──

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPTS_ITBED = resolve(import.meta.dirname);
const PARITY_MANIFEST = join(SCRIPTS_ITBED, "parity", "parity-manifest.json");
const DEFAULT_SANDBOX = join(REPO_ROOT, "var", "itbed", "sandbox");
const FAUX_WS_TOKEN = "itbed-faux-token"; // 测试 token：napcat --token 与 ONEBOT_TOKEN 同值
const TEST_GROUP_ID = 424242; // faux 测试群（napcat --groups 同值）
const FAUX_MASTER_QQ = 1000002; // faux 名单里的「主人」（napcat ROSTER owner）
const FISH_CONNECT_TIMEOUT_MS = 90_000; // 合同上限：启动鱼最多 90 秒
const OUTBOUND_TIMEOUT_MS = 60_000;
const HEALTH_TIMEOUT_MS = 10_000;
const WATCHDOG_MS = 180_000; // 总兜底：任何卡死路径最终都会走到这里（serve 模式改用 SERVE_MAX_MS）

// serve/no-smoke 模式（向后兼容分支：不影响默认冒烟路径）
const SERVE = hasFlag("serve") || hasFlag("no-smoke");
const SERVE_MAX_MS = num(argValue("serve-max-ms"), 600_000); // serve 生命周期上限（驱动器会传更紧的值）

// ── CLI（CLI > 环境变量 > 缺省，同 faux 系风格）──────────────────────────────

function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && at + 1 < process.argv.length ? process.argv[at + 1] : undefined;
}
function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && Number.isInteger(n) ? n : fallback;
}

if (hasFlag("help")) {
  console.log(
    "IT bed sandbox 启动器\n" +
      "用法：node scripts/itbed/launch.ts [--sandbox-dir <dir>] [--port-base 4400]\n" +
      "                    [--config-patch '{\"compact\":{\"maxTokens\":100000}}' | @file.json]\n" +
      "                    [--serve | --no-smoke] [--serve-max-ms 600000]\n" +
      "                    [--memes-dir <dir>] [--assets-dir <dir>]\n" +
      "--memes-dir：把该目录的 index.json 与图片单向拷贝进 <sandbox>/var/media/memes（供真实表情包库回放）。\n" +
      "--assets-dir：faux NapCat 注入图片的静态目录（/assets/<文件名>）。\n" +
      "端口：napcat=base、60s=base+1、bili=base+2、model=base+3。\n" +
      "鱼的 cwd=<sandbox>/runtime（仓库 package.json/src/prompt/node_modules 与 var 的符号链接，config 使用 sandbox faux 配置）。\n" +
      "缺省：冒烟闭环（注入 @鱼 → 等出站 → 收摊退出）。\n" +
      "--serve/--no-smoke：等鱼连上后打印 [itbed-ready] {JSON} 行并写 <sandbox>/itbed-ready.json，\n" +
      "挂住等 SIGTERM/SIGINT（鱼退出/上限也触发）；结束按原有顺序收摊。供驱动器（driver.ts）使用。",
  );
  process.exit(0);
}

const SANDBOX_DIR = resolve(argValue("sandbox-dir") ?? DEFAULT_SANDBOX);
const PORT_BASE = num(argValue("port-base"), 4400);
const NAPCAT_PORT = PORT_BASE;
const SIXTY_PORT = PORT_BASE + 1;
const BILI_PORT = PORT_BASE + 2;
const MODEL_PORT = PORT_BASE + 3;
const COMFY_PORT = PORT_BASE + 4;
const LOCAL_DRAW_LLM_PORT = PORT_BASE + 5;
const DEFAULT_CONTROL_PORT = PORT_BASE + 6;

const MODEL_MODE = argValue("model") ?? "faux";
const THINKING_ARG = argValue("thinking");
const THINKING_OVERRIDE = THINKING_ARG !== undefined ? parseReplayThinking(THINKING_ARG) : undefined;
const TOOL_DEFAULT = argValue("tool-default");
const MOCK_TOOLS_CSV = argValue("mock-tools");
const REAL_TOOLS_CSV = argValue("real-tools");
const GROUPS_ARG = (argValue("groups") ?? String(TEST_GROUP_ID))
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
const ACTIVE_GROUPS = GROUPS_ARG.length > 0 ? GROUPS_ARG : [String(TEST_GROUP_ID)];
const PRIMARY_GROUP_ID = Number(ACTIVE_GROUPS[0]) || TEST_GROUP_ID;
const MASTER_QQ_ARG = argValue("master-qq") ?? String(FAUX_MASTER_QQ);
const ASSETS_DIR_ARG = argValue("assets-dir");
const MEMES_DIR_ARG = argValue("memes-dir");
const MANUAL_BEATS = hasFlag("manual-beats");
const FAUX_DRAW = hasFlag("faux-draw");
const EXPLICIT_COMFY_URL = argValue("comfy-url") ?? (FAUX_DRAW ? `http://127.0.0.1:${COMFY_PORT}` : undefined);
const EXPLICIT_LOCAL_DRAW_LLM_URL = argValue("local-draw-llm-url") ?? (FAUX_DRAW ? `http://127.0.0.1:${LOCAL_DRAW_LLM_PORT}` : undefined);
const CONTROL_PORT_ARG = argValue("control-port");
const ENABLE_CONTROL = SERVE || MANUAL_BEATS || CONTROL_PORT_ARG !== undefined;
const CONTROL_PORT = CONTROL_PORT_ARG !== undefined ? num(CONTROL_PORT_ARG, DEFAULT_CONTROL_PORT) : DEFAULT_CONTROL_PORT;
const CONTROL_TOKEN = ENABLE_CONTROL ? randomBytes(16).toString("hex") : undefined;
// --faux-draw 下只拉起未被显式 --comfy-url / --local-draw-llm-url 覆盖的 faux 画图侧车（透传真实 ComfyUI 时不白起闲置 faux）
const FAUX_SIDECARS = resolveFauxDrawSidecars({
  fauxDraw: FAUX_DRAW,
  ...(argValue("comfy-url") !== undefined ? { explicitComfyUrl: argValue("comfy-url") } : {}),
  ...(argValue("local-draw-llm-url") !== undefined ? { explicitLocalDrawLlmUrl: argValue("local-draw-llm-url") } : {}),
});

function buildToolPolicyJson(): string | undefined {
  if (TOOL_DEFAULT === undefined && MOCK_TOOLS_CSV === undefined && REAL_TOOLS_CSV === undefined) return undefined;
  const splitCsv = (s: string | undefined): string[] =>
    s ? s.split(",").map((x) => x.trim()).filter((x) => x.length > 0) : [];
  const policy = parseReplayToolPolicy({
    default: TOOL_DEFAULT ?? "real",
    mock: splitCsv(MOCK_TOOLS_CSV),
    real: splitCsv(REAL_TOOLS_CSV),
  });
  return JSON.stringify(policy);
}

/** --config-patch：内联 JSON 或 @文件路径。 */
function loadConfigPatch(): Record<string, unknown> {
  const raw = argValue("config-patch");
  if (raw === undefined) return {};
  const text = raw.startsWith("@") ? readFileSync(resolve(raw.slice(1)), "utf8") : raw;
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--config-patch 须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

// ── parity manifest（脱敏快照；token 类是占位符，绝不注入）─────────────────

interface ParityManifest {
  fishConfig: Record<string, unknown>;
  envValues: Record<string, string>;
}

function loadParity(): ParityManifest {
  if (!existsSync(PARITY_MANIFEST)) {
    throw new Error(`找不到 parity manifest：${PARITY_MANIFEST}（先跑 scripts/itbed/parity/pull-parity.ts）`);
  }
  const raw: unknown = JSON.parse(readFileSync(PARITY_MANIFEST, "utf8"));
  if (raw === null || typeof raw !== "object") throw new Error("parity manifest 不是对象");
  const root = raw as Record<string, unknown>;
  const fishConfig = (root["fishConfig"] ?? {}) as Record<string, unknown>;
  const envRaw = (root["env"] ?? {}) as Record<string, unknown>;
  const envValues = (envRaw["values"] ?? {}) as Record<string, string>;
  return { fishConfig, envValues };
}

/** 深合并（对象递归，数组/标量整体替换）——parity fishConfig < config-patch。 */
function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const prev = out[key];
    out[key] =
      value !== null && typeof value === "object" && !Array.isArray(value) &&
      prev !== null && typeof prev === "object" && !Array.isArray(prev)
        ? deepMerge(prev as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

function numOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// ── 进程编排 ─────────────────────────────────────────────────────────────────

interface ManagedProcess {
  name: string;
  proc: ChildProcess;
  logPath: string;
  flushTagger: () => void;
  exit: { code: number | null; signal: string | null } | null;
}

const managed = new Map<string, ManagedProcess>();
/** 本次实际 spawnManaged 启动过的进程名（按启动顺序，去重）——收摊汇总只遍历它。 */
const spawnedNames: string[] = [];
/** 已退出的进程记录（收摊后汇总用；managed 里的条目退出即被移除）。 */
const exitRecords = new Map<string, { code: number | null; signal: string | null }>();
let tearingDown = false;

/** 行缓冲打标：完整行带 [名字] 前缀上屏，原始字节全量落 log 文件。 */
function makeTagger(name: string, logPath: string): { write: (chunk: Buffer) => void; flush: () => void } {
  let rest = "";
  return {
    write: (chunk: Buffer) => {
      appendFileSync(logPath, chunk);
      rest += chunk.toString("utf8");
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim().length > 0) console.log(`  [${name}] ${line}`);
      }
    },
    flush: () => {
      if (rest.trim().length > 0) console.log(`  [${name}] ${rest}`);
      rest = "";
    },
  };
}

function spawnManaged(name: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, logPath: string): ChildProcess {
  mkdirSync(cwd, { recursive: true });
  const stdio: StdioOptions = ["ignore", "pipe", "pipe"];
  // detached：POSIX 下自成进程组，SIGTERM 透传按组打（npm→sh→node 全链路一起收）
  const proc = spawn(command, args, { cwd, env, stdio, ...(process.platform !== "win32" ? { detached: true } : {}) });
  const tagger = makeTagger(name, logPath);
  proc.stdout?.on("data", (chunk: Buffer) => tagger.write(chunk));
  proc.stderr?.on("data", (chunk: Buffer) => tagger.write(chunk));
  const entry: ManagedProcess = { name, proc, logPath, flushTagger: tagger.flush, exit: null };
  proc.on("exit", (code, signal) => {
    entry.exit = { code, signal };
    exitRecords.set(name, { code, signal });
    tagger.flush();
    managed.delete(name);
    console.log(`  [itbed] ${name} 退出（pid=${String(proc.pid ?? "?")} code=${code}${signal ? ` signal=${signal}` : ""}）`);
  });
  proc.on("error", (error) => {
    console.log(`  [itbed] ${name} 起进程失败：${error.message}`);
  });
  if (!spawnedNames.includes(name)) spawnedNames.push(name);
  managed.set(name, entry);
  return proc;
}

/** 按进程组透传信号；组投递失败（组头已退）退回单进程投递。 */
function signalProcess(name: string, signal: NodeJS.Signals): void {
  const entry = managed.get(name);
  if (entry === undefined || entry.exit !== null) return;
  const pid = entry.proc.pid;
  if (pid === undefined) return;
  const { proc } = entry;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      proc.kill(signal);
    }
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // 进程已不在：无残留，视为成功
    }
  }
}

function waitExit(name: string, timeoutMs: number): Promise<void> {
  const entry = managed.get(name);
  if (entry === undefined || entry.exit !== null) return Promise.resolve();
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(), timeoutMs);
    entry.proc.once("exit", () => {
      clearTimeout(timer);
      resolveWait();
    });
  });
}

/** SIGTERM → 等退 → SIGKILL 兜底，先鱼后 faux（鱼有 drain 补发逻辑，给它礼让窗口）。 */
async function teardown(reason: string): Promise<void> {
  if (tearingDown) return;
  tearingDown = true;
  console.log(`\n[itbed] 收摊（${reason}）：SIGTERM → 鱼（进程组）…`);
  signalProcess("fish", "SIGTERM");
  await waitExit("fish", 10_000);
  if (managed.has("fish")) {
    console.log("  [itbed] 鱼 10s 未退，SIGKILL 进程组");
    signalProcess("fish", "SIGKILL");
    await waitExit("fish", 2_000);
  }
  const sidecars = ["napcat", "sixty", "bili", "model", "comfy", "local-draw-llm"];
  for (const name of sidecars) {
    signalProcess(name, "SIGTERM");
  }
  await Promise.all(sidecars.map((name) => waitExit(name, 3_000)));
  for (const name of sidecars) {
    if (managed.has(name)) {
      signalProcess(name, "SIGKILL");
      await waitExit(name, 2_000);
    }
  }
}

/** 收摊后的退出态一行表（冒烟与 serve 共用）。 */
function exitSummary(): string {
  return exitSummaryOf(spawnedNames, exitRecords);
}

// ── serve 模式停止闸门：信号/鱼退出/watchdog → main 内收摊后正常退出 ─────────

let serveGateResolve: ((reason: string) => void) | null = null;
let serveGateSettled = false;

/** 打开停止闸门；返回的 Promise 在第一个停止请求到达时以原因结算。 */
function openServeGate(): Promise<string> {
  return new Promise<string>((resolveGate) => {
    serveGateResolve = (reason) => {
      if (serveGateSettled) return;
      serveGateSettled = true;
      resolveGate(reason);
    };
  });
}

function requestServeStop(reason: string): void {
  serveGateResolve?.(reason);
}

async function main(): Promise<number> {
  const startedAt = Date.now();
  console.log(`[itbed] sandbox 启动器开跑：port-base=${PORT_BASE}（napcat=${NAPCAT_PORT} 60s=${SIXTY_PORT} bili=${BILI_PORT}）`);

  // —— 0. parity 与 sandbox 目录 ——
  const parity = loadParity();
  const protocolQQ = parity.envValues["PROTOCOL_QQ"] ?? "1000001";
  for (const forbidden of [REPO_ROOT, SCRIPTS_ITBED]) {
    if (SANDBOX_DIR === forbidden || forbidden.startsWith(SANDBOX_DIR + "/")) {
      throw new Error(`--sandbox-dir 不能覆盖 ${forbidden}`);
    }
  }
  if (existsSync(SANDBOX_DIR)) {
    rmSync(SANDBOX_DIR, { recursive: true, force: true });
    console.log(`[itbed] 已清空旧 sandbox：${SANDBOX_DIR}`);
  }
  const sbVar = join(SANDBOX_DIR, "var");
  for (const dir of [sbVar, join(sbVar, "media"), join(sbVar, "workspace"), join(SANDBOX_DIR, "logs")]) {
    mkdirSync(dir, { recursive: true });
  }
  if (MEMES_DIR_ARG) {
    const staged = stageMemesDir({ sourceMemesDir: resolve(MEMES_DIR_ARG), targetMemesDir: join(sbVar, "media", "memes") });
    console.log(`[itbed] 已拷入表情包库：${resolve(MEMES_DIR_ARG)} → var/media/memes（索引 ${staged.indexEntries} 条，图片 ${staged.copied} 张）`);
  }
  const outboundPath = join(SANDBOX_DIR, "outbound.jsonl");
  const toolCallsPath = join(SANDBOX_DIR, "tool-calls.jsonl");
  const fishLogPath = join(SANDBOX_DIR, "logs", "fish.log");

  // —— 0.5 runtime 隔离层：<sandbox>/runtime 作为鱼的 cwd，仓库本体全走符号链接（零复制）——
  // 链接清单是闭合白名单：package.json/src/config/prompt/agents/node_modules → 仓库本体、var → sandbox/var；
  // 不放 .env（--env-file-if-exists 跳过，真实 token 不进鱼进程），凭据只经 config/ 链接按需读取。
  const runtimeDir = join(SANDBOX_DIR, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  symlinkSync(join(REPO_ROOT, "package.json"), join(runtimeDir, "package.json"), "file");
  mkdirSync(join(runtimeDir, "config"), { recursive: true });
  // agents / assets 与 prompt 同步软链：YUGANG_ROOT=runtime 时缺省落 runtime/{agents,assets}
  for (const name of ["src", "prompt", "agents", "assets", "node_modules", "packages"]) {
    symlinkSync(join(REPO_ROOT, name), join(runtimeDir, name), "dir");
  }
  const modelCfg = prepareSandboxModelConfig({
    modelMode: MODEL_MODE,
    repoModelsPath: join(REPO_ROOT, "config", "models.json"),
    repoAuthPath: join(REPO_ROOT, "config", "auth.json"),
    runtimeConfigDir: join(runtimeDir, "config"),
    fauxModelPort: MODEL_PORT,
    targetGroups: ACTIVE_GROUPS,
    ...(THINKING_OVERRIDE !== undefined ? { thinking: THINKING_OVERRIDE } : {}),
  });
  symlinkSync(join("..", "var"), join(runtimeDir, "var"), "dir"); // cwd 相对 var/ 写入（restart/draw/look 等）落 sandbox
  console.log(`[itbed] runtime cwd：${runtimeDir}（仓库符号链接 + sandbox/var，零复制）`);
  console.log(`[itbed] sandbox：${SANDBOX_DIR}`);
  console.log(`[itbed] 出站记录：${outboundPath}（faux NapCat 落盘）`);

  // —— 1. fish.config 覆盖层：优先以源 fish.config.json（线上同构）为基线，不存在时回退 parity fishConfig，再叠加 --config-patch ——
  const configPatch = loadConfigPatch();
  const repoFishConfigPath = join(REPO_ROOT, "fish.config.json");
  let baseFishConfig: Record<string, unknown> = parity.fishConfig;
  let baseSource = "parity manifest";
  if (existsSync(repoFishConfigPath)) {
    const parsed: unknown = JSON.parse(readFileSync(repoFishConfigPath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      baseFishConfig = parsed as Record<string, unknown>;
      baseSource = repoFishConfigPath;
    }
  }
  const fishConfig = deepMerge(baseFishConfig, configPatch);
  const overlayText = `${JSON.stringify(fishConfig, null, 2)}\n`;
  const runtimeOverlayPath = join(runtimeDir, "fish.config.json"); // 鱼真正读的（cwd/runtime）
  const overlayPath = join(SANDBOX_DIR, "fish.config.json"); // sandbox 根的审计副本（launch 视角快照）
  writeFileSync(runtimeOverlayPath, overlayText);
  writeFileSync(overlayPath, overlayText);
  console.log(`[itbed] fish.config 覆盖层：${runtimeOverlayPath}（基线=${baseSource}）${Object.keys(configPatch).length > 0 ? "（含 --config-patch）" : ""}；审计副本 ${overlayPath}`);

  // —— 2. 注入 env（spawn env 优先级高于 npm start 的 env-file；真实 token 一律不进 sandbox）——
  const compact = (fishConfig["compact"] ?? {}) as Record<string, unknown>;
  const toolPolicyJson = buildToolPolicyJson();
  const explicitRealTools = (REAL_TOOLS_CSV ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  const useRealBili = modelCfg.mode === "real" && explicitRealTools.includes("video");
  const fishEnv: NodeJS.ProcessEnv = buildIsolatedFishEnv({
    baseEnv: process.env,
    runtimeDir,
    sbVar,
    napcatPort: NAPCAT_PORT,
    sixtyPort: SIXTY_PORT,
    biliPort: BILI_PORT,
    useRealBili,
    wsToken: FAUX_WS_TOKEN,
    groups: ACTIVE_GROUPS,
    masterQq: MASTER_QQ_ARG,
    protocolQq: protocolQQ,
    ...(EXPLICIT_COMFY_URL ? { explicitComfyUrl: EXPLICIT_COMFY_URL } : {}),
    ...(EXPLICIT_LOCAL_DRAW_LLM_URL ? { explicitLocalDrawLlmUrl: EXPLICIT_LOCAL_DRAW_LLM_URL } : {}),
    replayEnabled: true,
    replayManualBeats: MANUAL_BEATS,
    ...(toolPolicyJson ? { replayToolPolicyJson: toolPolicyJson } : {}),
    replayToolLogPath: toolCallsPath,
    ...(ENABLE_CONTROL ? { replayControlPort: CONTROL_PORT, replayControlToken: CONTROL_TOKEN } : {}),
    extraEnv: {
      ...(parity.envValues["AMBIENT_CHANCE"] !== undefined ? { AMBIENT_CHANCE: parity.envValues["AMBIENT_CHANCE"] } : {}),
      ...(parity.envValues["COOLDOWN_MS"] !== undefined ? { COOLDOWN_MS: parity.envValues["COOLDOWN_MS"] } : {}),
      ...(parity.envValues["DAILY_QUOTA"] !== undefined ? { DAILY_QUOTA: parity.envValues["DAILY_QUOTA"] } : {}),
      ...(parity.envValues["QUIET_HOURS"] !== undefined ? { QUIET_HOURS: parity.envValues["QUIET_HOURS"] } : {}),
      ...(parity.envValues["THINKING_LEVEL"] !== undefined ? { THINKING_LEVEL: parity.envValues["THINKING_LEVEL"] } : {}),
      ...(numOf(fishConfig["toolTimeoutSeconds"]) !== undefined ? { TOOL_TIMEOUT_SECONDS: String(numOf(fishConfig["toolTimeoutSeconds"])) } : {}),
      ...(typeof fishConfig["thinking"] === "boolean" ? { THINKING_LEVEL: fishConfig["thinking"] ? "low" : "off" } : {}),
      ...(numOf(compact["maxTokens"]) !== undefined ? { COMPACT_MAX_TOKENS: String(numOf(compact["maxTokens"])) } : {}),
    },
  });
  console.log("[itbed] 注入 env：");
  for (const [key, value] of Object.entries(fishEnv)) {
    const shown = key.includes("TOKEN") && value ? "<redacted>" : value;
    console.log(`    ${key}=${shown}`);
  }

  // —— 3. 起 faux 服务（等 /health 全绿再起鱼）——
  const nodeBin = process.execPath;
  spawnManaged("napcat", nodeBin, [
    join(SCRIPTS_ITBED, "faux", "napcat.ts"),
    "--port", String(NAPCAT_PORT),
    "--out", outboundPath,
    "--token", FAUX_WS_TOKEN,
    "--groups", ACTIVE_GROUPS.join(","),
    "--master", MASTER_QQ_ARG,
    "--self", protocolQQ,
    "--heartbeat-ms", "5000",
    ...(ASSETS_DIR_ARG ? ["--assets", resolve(ASSETS_DIR_ARG)] : []),
  ], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "napcat.log"));
  spawnManaged("sixty", nodeBin, [join(SCRIPTS_ITBED, "faux", "sixty.ts"), "--port", String(SIXTY_PORT)], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "sixty.log"));
  spawnManaged("bili", nodeBin, [join(SCRIPTS_ITBED, "faux", "bili.ts"), "--port", String(BILI_PORT)], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "bili.log"));
  if (modelCfg.startFauxModel) {
    spawnManaged("model", nodeBin, [join(SCRIPTS_ITBED, "faux", "model.ts"), "--port", String(MODEL_PORT)], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "model.log"));
  }
  if (FAUX_SIDECARS.comfy) {
    spawnManaged("comfy", nodeBin, [join(SCRIPTS_ITBED, "faux", "comfyui.ts"), "--port", String(COMFY_PORT)], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "comfy.log"));
  }
  if (FAUX_SIDECARS.localDrawLlm) {
    spawnManaged("local-draw-llm", nodeBin, [join(SCRIPTS_ITBED, "faux", "local-draw-llm.ts"), "--port", String(LOCAL_DRAW_LLM_PORT)], REPO_ROOT, process.env, join(SANDBOX_DIR, "logs", "local-draw-llm.log"));
  }

  async function waitHealth(name: string, port: number): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`${name} ${HEALTH_TIMEOUT_MS}ms 内未就绪（/health 不绿）`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          const body = (await res.json()) as Record<string, unknown>;
          if (body["ok"] === true) {
            console.log(`  [itbed] ${name} 就绪（127.0.0.1:${port}）`);
            return;
          }
        }
      } catch {
        // 还没起好：继续轮
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  await waitHealth("napcat", NAPCAT_PORT);
  await waitHealth("sixty", SIXTY_PORT);
  await waitHealth("bili", BILI_PORT);
  if (modelCfg.startFauxModel) await waitHealth("model", MODEL_PORT);
  if (FAUX_SIDECARS.comfy) await waitHealth("comfy", COMFY_PORT);
  if (FAUX_SIDECARS.localDrawLlm) await waitHealth("local-draw-llm", LOCAL_DRAW_LLM_PORT);

  // —— 4. spawn npm start（cwd=runtime：npm 11.17.0 实测不 realpath package root，脚本
  //       cwd 停在符号链接目录，鱼按 cwd 读 runtime 覆盖层；spawn env 胜出 env-file）——
  spawnManaged("fish", "npm", ["start"], runtimeDir, { ...process.env, ...fishEnv }, fishLogPath);
  console.log(`  [itbed] npm start 已拉起（fish cwd=${runtimeDir}，pid=${managed.get("fish")?.proc.pid ?? "?"}）`);

  // fish 提前退场（起失败/端口占用等）→ 直接收摊报错
  const fishEntry = managed.get("fish");
  const earlyExit = new Promise<never>((_, reject) => {
    fishEntry?.proc.once("exit", (code) => reject(new Error(`鱼提前退出（code=${code}），详见 ${fishLogPath}`)));
  });
  // 冒烟成功后的正常收摊也会触发这个 reject；race 已结算，补一个空 catch 防 unhandledRejection
  earlyExit.catch(() => undefined);

  // —— 5. 等鱼连上 faux NapCat（≤90s）——
  const connectDeadline = Date.now() + FISH_CONNECT_TIMEOUT_MS;
  console.log("[itbed] 等鱼连上 faux NapCat…");
  await Promise.race([
    (async () => {
      for (;;) {
        if (Date.now() > connectDeadline) throw new Error(`鱼 ${FISH_CONNECT_TIMEOUT_MS / 1000}s 内未连上 faux NapCat（检查 ONEBOT_WS_URL 注入与 napcat 日志）`);
        try {
          const res = await fetch(`http://127.0.0.1:${NAPCAT_PORT}/health`);
          const body = (await res.json()) as { clients?: number };
          if ((body["clients"] ?? 0) >= 1) return;
        } catch {
          // napcat 自身异常时上面 earlyExit / watchdog 兜底
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    })(),
    earlyExit,
  ]);
  console.log(`  [itbed] 鱼已连上 faux NapCat（耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);

  // —— 5.5 serve 模式：打印 ready → 挂住等停止信号（不注入、不自行退出）——
  // 驱动器（driver.ts）读 [itbed-ready] 行或 itbed-ready.json 拿端口/路径；
  // SIGTERM/SIGINT 由入口的 onStopSignal 转成闸门结算，鱼退出 / serve 上限同样触发。
  if (SERVE) {
    const ready = {
      readyAt: new Date().toISOString(),
      pid: process.pid,
      sandbox: SANDBOX_DIR,
      runtime: runtimeDir,
      ports: {
        napcat: NAPCAT_PORT,
        sixty: SIXTY_PORT,
        bili: BILI_PORT,
        model: MODEL_PORT,
        ...(FAUX_SIDECARS.comfy ? { comfy: COMFY_PORT } : {}),
        ...(FAUX_SIDECARS.localDrawLlm ? { localDrawLlm: LOCAL_DRAW_LLM_PORT } : {}),
        ...(ENABLE_CONTROL ? { control: CONTROL_PORT } : {}),
      },
      outbound: outboundPath,
      toolCalls: toolCallsPath,
      log: fishLogPath,
      groupId: PRIMARY_GROUP_ID,
      injectUrl: `http://127.0.0.1:${NAPCAT_PORT}/inject`,
      ...(ENABLE_CONTROL ? { controlUrl: `http://127.0.0.1:${CONTROL_PORT}`, controlToken: CONTROL_TOKEN } : {}),
      modelMode: modelCfg.mode,
      mainModelId: modelCfg.mainModelId,
    };
    const readyPath = join(SANDBOX_DIR, "itbed-ready.json");
    writeFileSync(readyPath, `${JSON.stringify(ready, null, 2)}\n`);
    console.log(`[itbed-ready] ${JSON.stringify(ready)}`);
    console.log(`[itbed] serve 模式：不注入冒烟消息；等 SIGTERM/SIGINT（上限 ${Math.round(SERVE_MAX_MS / 1000)}s）；ready 落盘 ${readyPath}`);
    const gate = openServeGate(); // 先开闸门再挂鱼退出监听，避免极早退出丢信号
    fishEntry?.proc.once("exit", () => requestServeStop("fish-exit"));
    const stopReason = await gate;
    const serveFailed = stopReason === "fish-exit" || stopReason === "serve-watchdog";
    await teardown(`serve 结束（${stopReason}）`);
    console.log(`\n[itbed] serve 结束（${stopReason}）\n  退出态：${exitSummary()}`);
    return serveFailed ? 1 : 0;
  }

  // —— 6. 注入一条 @鱼 ——
  const injectBody = JSON.stringify({ kind: "group", groupId: TEST_GROUP_ID, at: ["bot"], text: "鱼鱼在吗？IT bed 冒烟报到" });
  const injectRes = await fetch(`http://127.0.0.1:${NAPCAT_PORT}/inject`, { method: "POST", body: injectBody });
  if (!injectRes.ok) throw new Error(`注入失败：HTTP ${injectRes.status}`);
  const injected = (await injectRes.json()) as { ok?: boolean; messageId?: number | string };
  if (injected["ok"] !== true) throw new Error(`注入被拒：${JSON.stringify(injected)}`);
  console.log(`  [itbed] 已注入 @鱼（messageId=${injected["messageId"]}，群 ${TEST_GROUP_ID}）`);

  // —— 7. 等 faux outbound.jsonl 出现记录（≤60s）——
  console.log("[itbed] 等出站记录（outbound.jsonl）…");
  const outboundDeadline = Date.now() + OUTBOUND_TIMEOUT_MS;
  for (;;) {
    if (Date.now() > outboundDeadline) throw new Error(`${OUTBOUND_TIMEOUT_MS / 1000}s 内 outbound.jsonl 仍无记录（鱼没回话：查 ${fishLogPath}）`);
    if (existsSync(outboundPath)) {
      const size = statSync(outboundPath).size;
      if (size > 0) break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const outboundLines = readFileSync(outboundPath, "utf8").split("\n").filter((line) => line.trim().length > 0);
  console.log(`  [itbed] 出站记录已落盘：${outboundLines.length} 条`);
  for (const line of outboundLines.slice(0, 3)) {
    console.log(`    ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`);
  }

  // —— 8. SIGTERM 收摊：鱼（进程组）→ faux 全家 ——
  await teardown("冒烟闭环完成");
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\n[itbed] 冒烟闭环通过 ✓\n` +
      `  总耗时 ${elapsed}s；sandbox=${SANDBOX_DIR}\n` +
      `  outbound=${outboundPath}（${outboundLines.length} 条）\n` +
      `  退出态：${exitSummary()}`,
  );
  return 0;
}

// ── 入口：信号透传 + 看门狗兜底，任何路径都限时退出 ─────────────────────────

let exitCode = 1;
try {
  const watchdogMs = SERVE ? SERVE_MAX_MS : WATCHDOG_MS;
  const watchdog = setTimeout(() => {
    console.error(`\n[itbed] 看门狗触发（${watchdogMs / 1000}s 总上限），强制收摊`);
    if (SERVE && serveGateResolve !== null && !serveGateSettled) {
      requestServeStop("serve-watchdog"); // main 收摊后以非 0 退出
      return;
    }
    void teardown("watchdog").then(() => process.exit(1));
  }, watchdogMs);
  watchdog.unref();

  // serve 模式下首个 SIGTERM/SIGINT 只结算闸门（main 负责收摊并正常退出）；
  // 非 serve 模式、或闸门已结算后的重复信号：立即收摊强退。
  const onStopSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    if (SERVE && serveGateResolve !== null && !serveGateSettled) {
      requestServeStop(signal);
      return;
    }
    void teardown(signal).then(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", () => onStopSignal("SIGINT"));
  process.on("SIGTERM", () => onStopSignal("SIGTERM"));

  exitCode = await main();
} catch (error) {
  console.error(`\n[itbed] 失败：${error instanceof Error ? error.message : String(error)}`);
  await teardown("失败收摊");
} finally {
  process.exit(exitCode);
}
