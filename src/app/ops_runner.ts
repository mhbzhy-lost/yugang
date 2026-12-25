import {
  type ModelRole,
  type ModelsConfig,
  validateAuthConfig,
  validateEnv,
  validateModelsConfig,
} from "../domain/models_config.ts";
import { buildOneBotWsUrl } from "../domain/onebot_protocol.ts";
import type { ModelClient, OpsEnvironmentPort, OpsProcessInfo } from "../domain/ports.ts";

const MODELS_PATH = "config/models.json";
const AUTH_PATH = "config/auth.json";
const PING_ROLES: readonly ModelRole[] = [
  "main",
  "vision",
  "vision_fallback",
  "drawer",
  "browser",
  "wan_image",
  "image",
  "embedding",
];

export type CompactSessionOutcome = "compacted" | "will_compact" | "skipped" | "failed";

export interface CompactAllSessionOps {
  listSessionKeys(): Promise<readonly string[]>;
  compactSession(sessionKey: string, options: { dryRun: boolean }): Promise<CompactSessionOutcome>;
}

function parseNodeMajor(nodeVersion: string): number {
  const m = /^v?(\d+)/.exec(nodeVersion.trim());
  return m?.[1] ? Number.parseInt(m[1], 10) : 0;
}

function formatProcessLabels(procs: readonly OpsProcessInfo[]): string {
  return procs.map((p) => (p.pid !== undefined ? `${p.label}(pid=${p.pid})` : p.label)).join(", ");
}

type JsonLoadResult =
  | { exists: false; ok: true; value: null }
  | { exists: true; ok: true; value: unknown }
  | { exists: true; ok: false; error: string };

function loadJsonFile(port: OpsEnvironmentPort, path: string): JsonLoadResult {
  const raw = port.readText(path);
  if (raw === null) return { exists: false, ok: true, value: null };
  try {
    return { exists: true, ok: true, value: JSON.parse(raw) };
  } catch {
    return { exists: true, ok: false, error: `${path} JSON 格式非法` };
  }
}

export async function runDoctorOps(port: OpsEnvironmentPort): Promise<number> {
  let missing = 0;
  const ok = (label: string): void => port.writeStdout(`✓ ${label}`);
  const fail = (label: string, fix: string): void => {
    missing += 1;
    port.writeStdout(`✗ ${label}  ← ${fix}`);
  };

  const major = parseNodeMajor(port.nodeVersion);
  if (major >= 22) ok(`Node ${port.nodeVersion}`);
  else fail(`Node ${port.nodeVersion}`, "请安装 Node >= 22");

  if (port.exists("node_modules")) ok("node_modules");
  else fail("node_modules", "请先运行 npm install");

  if (port.exists(".env")) ok(".env");
  else fail(".env", "请复制 .env.example 为 .env 并填写");

  const envCheck = validateEnv(port.env);
  if (envCheck.parsed.qqEnabled) ok("平台：qq 已启用");
  else fail("平台", "至少启用一个平台（检查 QQ_ENABLED）");

  if (envCheck.parsed.onebotWsUrl) ok("ONEBOT_WS_URL");
  else fail("ONEBOT_WS_URL", "在 .env 中设置 ONEBOT_WS_URL");

  if (envCheck.parsed.masterQq) ok("MASTER_QQ");
  else fail("MASTER_QQ", "在 .env 中设置 MASTER_QQ");

  if (port.env.GROUPS !== undefined) ok("GROUPS");
  else fail("GROUPS", "在 .env 中显式设置 GROUPS（留空表示放行所有群）");

  if (port.env.ONEBOT_TOKEN && port.env.ONEBOT_TOKEN.length > 0) {
    ok("ONEBOT_TOKEN");
  } else {
    ok("ONEBOT_TOKEN（没设 token 也能跑，但本机其它进程能连进来）");
  }

  if (envCheck.parsed.protocolQq) ok("PROTOCOL_QQ");
  else fail("PROTOCOL_QQ", "在 .env 中设置 PROTOCOL_QQ");

  if (envCheck.parsed.onebotWsUrl) {
    const wsUrl = buildOneBotWsUrl(envCheck.parsed.onebotWsUrl, envCheck.parsed.onebotToken);
    const wsProbe = await port.probeWs(wsUrl, 2500);
    if (wsProbe.ok) ok(`WS 可达（${wsProbe.detail}）`);
    else fail(`WS 可达（${wsProbe.detail}）`, "检查 OneBot/NapCat 服务是否启动");
  }

  let modelsCfg: ModelsConfig | null = null;
  if (!port.exists(MODELS_PATH)) {
    fail(MODELS_PATH, "找不到模型配置：先 cp 一份 config/models.example.json");
  } else {
    const modelsRes = loadJsonFile(port, MODELS_PATH);
    if (!modelsRes.ok) {
      fail(MODELS_PATH, modelsRes.error);
    } else {
      try {
        modelsCfg = validateModelsConfig(modelsRes.value);
        ok(MODELS_PATH);
      } catch (err) {
        fail(MODELS_PATH, err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (port.exists(AUTH_PATH)) {
    const authRes = loadJsonFile(port, AUTH_PATH);
    if (!authRes.ok) {
      fail(AUTH_PATH, authRes.error);
    } else if (
      typeof authRes.value !== "object" ||
      authRes.value === null ||
      Array.isArray(authRes.value)
    ) {
      fail(AUTH_PATH, `${AUTH_PATH} 必须是 JSON 对象`);
    } else if (modelsCfg) {
      try {
        validateAuthConfig(authRes.value, modelsCfg, AUTH_PATH);
        ok(AUTH_PATH);
      } catch (err) {
        fail(AUTH_PATH, err instanceof Error ? err.message : String(err));
      }
    } else {
      ok(AUTH_PATH);
    }
  } else {
    fail(AUTH_PATH, "请创建 config/auth.json 配置 API key");
  }

  const ff = await port.probeCommand("ffmpeg", ["-version"], 3000);
  if (ff.ok) ok(`ffmpeg（${ff.detail}）`);
  else fail(`ffmpeg（${ff.detail}）`, "请安装 ffmpeg");

  port.writeStdout(missing === 0 ? "全都齐了，npm start" : `还有 ${missing} 项要补`);
  return 0;
}

export async function runPingOps(port: OpsEnvironmentPort, client: ModelClient): Promise<number> {
  if (!port.exists(MODELS_PATH)) {
    port.writeStdout(
      `✗ 模型探测失败：找不到模型配置：${MODELS_PATH}（先 cp 一份 config/models.example.json）`,
    );
    return 1;
  }

  let modelsCfg: ModelsConfig;
  let keys: Record<string, string>;
  try {
    const modelsRes = loadJsonFile(port, MODELS_PATH);
    if (!modelsRes.ok) throw new Error(modelsRes.error);
    modelsCfg = validateModelsConfig(modelsRes.value);
    const authRes = loadJsonFile(port, AUTH_PATH);
    if (!authRes.ok) throw new Error(authRes.error);
    keys = validateAuthConfig(authRes.value, modelsCfg, AUTH_PATH);
  } catch (err) {
    port.writeStdout(`✗ 模型探测失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  for (const role of PING_ROLES) {
    const ref = modelsCfg.models[role];
    if (!ref) {
      port.writeStdout(`${role} : (未配置)`);
      continue;
    }
    const provider = modelsCfg.providers[ref.provider];
    const key = keys[ref.provider] ?? "";
    port.writeStdout(
      `${role} : ${ref.provider}/${ref.model} | ${provider?.baseUrl ?? ""} | key: 已加载 ${key.length} 字符 ← ${AUTH_PATH}`,
    );
  }

  if (modelsCfg.models.byGroup) {
    for (const [groupKey, ov] of Object.entries(modelsCfg.models.byGroup)) {
      const desc = Object.entries(ov)
        .map(([r, ref]) => (ref ? `${r}=${ref.provider}/${ref.model}` : `${r}=(未配置)`))
        .join(", ");
      port.writeStdout(`byGroup[${groupKey}] : ${desc}`);
    }
  }

  const mainRef = modelsCfg.models.main;
  const mainProvider = modelsCfg.providers[mainRef.provider];
  if (!mainProvider) {
    port.writeStdout(`✗ 模型探测失败：找不到 provider ${mainRef.provider}`);
    return 1;
  }

  port.writeStdout("context : 100000 | maxTokens: 32 | input: text+image");
  const startMs = Date.now();
  try {
    const resp = await client.complete({
      provider: mainRef.provider,
      model: mainRef.model,
      baseUrl: mainProvider.baseUrl,
      apiKey: keys[mainRef.provider] ?? "",
      api: mainProvider.api ?? "openai-completions",
      ...(mainProvider.proxy ? { proxy: mainProvider.proxy } : {}),
      messages: [{ role: "user", content: "ping" }],
      maxTokens: 32,
    });
    const elapsedMs = Date.now() - startMs;
    const inTok = resp.usage?.input ?? 0;
    const outTok = resp.usage?.output ?? 0;
    const billed = inTok + (resp.usage?.cacheRead ?? 0) + outTok;
    port.writeStdout(`耗时 : ${elapsedMs}ms`);
    port.writeStdout(`回复 : ${resp.text}`);
    port.writeStdout(`用量 : in ${inTok} / out ${outTok} / 计费 ${billed}`);
    port.writeStdout("✓ 通了");
    return 0;
  } catch (err) {
    port.writeStdout(`✗ 模型探测失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export async function runStartPrecheck(port: OpsEnvironmentPort): Promise<number> {
  const procs = await port.detectRunningProcesses();
  const containers = procs.filter((p) => p.kind === "container");
  if (containers.length > 0) {
    port.writeStderr(
      `[鱼缸] ✗ 容器鱼在跑（${formatProcessLabels(containers)}），拒绝在宿主机再起一条——两边写同一个 var/fish.db 会撞号。`,
    );
    return 1;
  }
  return 0;
}

interface ParsedCompactArgs {
  dryRun: boolean;
  force: boolean;
  bestEffort: boolean;
  onlyKeys: string[] | null;
}

function parseCompactArgs(args: readonly string[]): ParsedCompactArgs {
  let dryRun = false;
  let force = false;
  let bestEffort = false;
  let onlyKeys: string[] | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--force") force = true;
    else if (arg === "--best-effort") bestEffort = true;
    else if (arg.startsWith("--only=")) {
      onlyKeys = arg
        .slice("--only=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--only") {
      const next = args[i + 1] ?? "";
      i += 1;
      onlyKeys = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return { dryRun, force, bestEffort, onlyKeys };
}

export async function runCompactAllOps(
  port: OpsEnvironmentPort,
  args: readonly string[],
  sessionOps: CompactAllSessionOps,
): Promise<number> {
  const flags = parseCompactArgs(args);
  const procs = await port.detectRunningProcesses();
  if (procs.length > 0) {
    const labels = formatProcessLabels(procs);
    if (flags.dryRun) {
      port.writeStderr(`ℹ 检测到 ${procs.length} 个正在运行的鱼进程（${labels}），不会写库`);
    } else if (flags.force) {
      port.writeStderr(`⚠ 已按 --force 绕过活鱼护栏：写完必须重启鱼（${labels}）`);
    } else {
      port.writeStderr(
        `检测到 ${procs.length} 个正在运行的鱼进程：${labels}，请先停鱼：docker compose stop fish 或使用 --dry-run 只读预演；确需强行执行请加 --force.`,
      );
      return 1;
    }
  }

  const allKeys = await sessionOps.listSessionKeys();
  const targets =
    flags.onlyKeys !== null ? allKeys.filter((k) => flags.onlyKeys?.includes(k)) : [...allKeys];
  port.writeStdout(`共 ${targets.length} 个目标会话${flags.dryRun ? "（--dry-run 预演）" : ""}`);

  let compacted = 0;
  let willCompact = 0;
  let skipped = 0;
  let failed = 0;

  for (const key of targets) {
    const outcome = await sessionOps.compactSession(key, { dryRun: flags.dryRun });
    if (outcome === "compacted") compacted += 1;
    else if (outcome === "will_compact") willCompact += 1;
    else if (outcome === "skipped") skipped += 1;
    else failed += 1;
  }

  if (flags.dryRun) {
    port.writeStdout(
      `[dry-run] 汇总：will_compact=${willCompact} / skipped=${skipped} / failed=${failed}（共 ${targets.length} 个）`,
    );
  } else {
    port.writeStdout(
      `汇总：compacted=${compacted} / skipped=${skipped} / failed=${failed}（共 ${targets.length} 个）`,
    );
  }

  return failed > 0 && !flags.bestEffort ? 1 : 0;
}
