import path from "node:path";
import { FileMediaGuard } from "../adapters/file_media_guard.ts";
import { HttpModelClient } from "../adapters/http_model_client.ts";
import {
  NodeOpsEnv,
  getMtimeOrNull,
  readTextOrNull,
  sendOutboxViaTransport,
} from "../adapters/node_ops_env.ts";
import { OneBotWsClient } from "../adapters/onebot_ws.ts";
import { FileOutboxStore } from "../adapters/outbox_store.ts";
import { createProdAdapters } from "../adapters/prod_adapters_factory.ts";
import { FileSessionStore } from "../adapters/session_store.ts";
import { fishLogger, systemClock, systemRandom } from "../adapters/system_clock.ts";
import { createCompactSessionOps } from "../app/cli_ext_helpers.ts";
import { HotConfigManager } from "../app/config_loader.ts";
import { InboundPipeline } from "../app/inbound_pipeline.ts";
import { runCompactAllOps, runDoctorOps, runPingOps, runStartPrecheck } from "../app/ops_runner.ts";
import { OutboxDispatcher } from "../app/outbox_dispatcher.ts";
import { ProdScheduler } from "../app/prod_scheduler.ts";
import { RoundOrchestrator } from "../app/round_orchestrator.ts";
import { loadModelsAndAuthFrom, parseCsvEnv } from "../app/round_tools.ts";
import { createExtRuntime } from "../app/runtime_ext.ts";
import { CircuitBreakerRegistry } from "../domain/circuit_breaker.ts";
import { validateEnv } from "../domain/models_config.ts";
import type { OutboxRecord, OutboxSendOutcome } from "../domain/ports.ts";
import { EXT_COMMANDS, runExtCommand } from "./cli_ext.ts";

const VALID_COMMANDS = new Set(["doctor", "ping", "start", "compact:all", ...EXT_COMMANDS]);

function createCoreRuntime(
  opsEnv: NodeOpsEnv,
  sender: (r: OutboxRecord) => Promise<OutboxSendOutcome>,
) {
  const baseDir = process.cwd();
  const dataDir = path.join(baseDir, "var");
  const configManager = new HotConfigManager({
    configPath: path.join(baseDir, "fish.config.json"),
    readFile: readTextOrNull,
    getMtimeMs: getMtimeOrNull,
    logger: fishLogger,
  });
  configManager.init();
  const { modelsConfig, apiKeys } = loadModelsAndAuthFrom((p) => opsEnv.readText(p));
  const sessionStore = new FileSessionStore(dataDir);
  const mediaGuard = new FileMediaGuard([dataDir, path.join(baseDir, "data")]);
  const outbox = new OutboxDispatcher({
    store: new FileOutboxStore(dataDir),
    clock: systemClock,
    logger: fishLogger,
    getPacingSec: () => configManager.getConfig().sendPacingSeconds,
    sender,
    scheduleTimer: (ms, cb) => setTimeout(cb, ms),
    cancelTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  const ext = createExtRuntime({
    dataDir,
    masterQq: opsEnv.env.MASTER_QQ ?? "",
    clock: systemClock,
    logger: fishLogger,
    outbox,
    configManager,
    mediaGuardVerify: (relPath) => mediaGuard.verifyMedia(relPath, "image"),
    adapters: createProdAdapters({ dataDir, env: opsEnv.env, logger: fishLogger }),
  });
  const orchestrator = new RoundOrchestrator({
    modelClient: new HttpModelClient(),
    breaker: new CircuitBreakerRegistry(),
    modelsConfig,
    apiKeys,
    configManager,
    sessionStore,
    outbox,
    clock: systemClock,
    logger: fishLogger,
    publicTools: ext.publicTools,
    masterOnlyTools: ext.masterOnlyTools,
    toolExecutor: ext.toolExecutor,
  });
  return { configManager, modelsConfig, sessionStore, outbox, orchestrator, ext };
}

async function runCompactCommand(opsEnv: NodeOpsEnv, args: readonly string[]): Promise<number> {
  const rt = createCoreRuntime(opsEnv, async () => ({ kind: "not_sent", reason: "compact_only" }));
  return runCompactAllOps(
    opsEnv,
    args,
    createCompactSessionOps(rt.sessionStore, rt.orchestrator, fishLogger),
  );
}

async function runStartCommand(opsEnv: NodeOpsEnv): Promise<number> {
  const precheck = await runStartPrecheck(opsEnv);
  if (precheck !== 0) return precheck;
  const envCheck = validateEnv(opsEnv.env);
  if (!envCheck.ok) {
    fishLogger.error(`环境变量校验失败：${envCheck.errors.join("；")}`);
    return 1;
  }
  if (!envCheck.parsed.qqEnabled) {
    fishLogger.info("QQ_ENABLED=false，跳过 OneBot 启动");
    return 0;
  }
  const refs: { onebot?: OneBotWsClient; pipeline?: InboundPipeline } = {};
  const rt = createCoreRuntime(opsEnv, async (r) =>
    refs.onebot
      ? sendOutboxViaTransport(refs.onebot, r)
      : { kind: "not_sent", reason: "onebot_not_ready" },
  );
  const logErr = (tag: string) => (err: unknown) =>
    fishLogger.error(`${tag}：${err instanceof Error ? err.message : String(err)}`);
  const forward = (f: { raw: Record<string, unknown> }) => {
    void refs.pipeline?.handleRawFrame(JSON.stringify(f.raw)).catch(logErr("入站处理失败"));
  };
  refs.onebot = new OneBotWsClient({
    url: envCheck.parsed.onebotWsUrl,
    token: envCheck.parsed.onebotToken,
    clock: systemClock,
    random: systemRandom,
    logger: fishLogger,
    handlers: { onMessage: forward, onNotice: forward, onMetaEvent: forward },
  });
  const drawGroups = parseCsvEnv(opsEnv.env.DRAW_GROUPS);
  const bypassGroups = parseCsvEnv(opsEnv.env.BYPASS_GROUPS);
  const helpAllowedGroups = parseCsvEnv(opsEnv.env.HELP_ALLOWED_GROUPS);
  const initialVisionEnabled = await rt.ext.lookSwitch.getEnabled();
  refs.pipeline = new InboundPipeline({
    masterQq: envCheck.parsed.masterQq,
    initialSelfId: envCheck.parsed.protocolQq,
    initialVisionEnabled,
    ...(envCheck.parsed.groups !== null ? { groups: envCheck.parsed.groups } : {}),
    ...(drawGroups ? { drawGroups } : {}),
    ...(bypassGroups ? { bypassGroups } : {}),
    ...(helpAllowedGroups ? { helpAllowedGroups } : {}),
    transport: refs.onebot,
    configManager: rt.configManager,
    sessionStore: rt.sessionStore,
    outbox: rt.outbox,
    orchestrator: rt.orchestrator,
    extHandlers: rt.ext.commandHandlers,
    clock: systemClock,
    random: systemRandom,
    logger: fishLogger,
  });
  await rt.outbox.recoverInterrupted();
  await refs.onebot.start();
  const mainRef = rt.modelsConfig.models.main;
  fishLogger.info(
    `已连接，模型 ${mainRef.provider}/${mainRef.model}，工具 ${rt.ext.publicTools.map((t) => t.name).join("、")}`,
  );
  fishLogger.info("平台 qq 已连接");
  const scheduler = new ProdScheduler({
    clock: systemClock,
    logger: fishLogger,
    triggerReminders: () => rt.ext.tick(),
    getNewsAt: () => rt.configManager.getConfig().news.at,
    runDailyNews: () => rt.ext.runDailyNews(),
    getSlangSyncSlots: () => rt.configManager.getConfig().slang.syncSlots,
    runSlangSync: () => rt.ext.runSlangSync(),
  });
  scheduler.start();
  const tickTimer = setInterval(() => void refs.pipeline?.tick().catch(logErr("tick 失败")), 1000);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    scheduler.stop();
    clearInterval(tickTimer);
    await rt.outbox.flushBeforeShutdown();
    refs.onebot?.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const cmd = argv[0] ?? "doctor";
  if (!VALID_COMMANDS.has(cmd)) {
    fishLogger.error(`未知命令：${cmd}（可选：doctor、ping、start、compact:all）`);
    return 1;
  }
  const opsEnv = new NodeOpsEnv();
  if (EXT_COMMANDS.has(cmd)) return runExtCommand(cmd, opsEnv, argv.slice(1));
  if (cmd === "doctor") return runDoctorOps(opsEnv);
  if (cmd === "ping") return runPingOps(opsEnv, new HttpModelClient());
  if (cmd === "compact:all") return runCompactCommand(opsEnv, argv.slice(1));
  return runStartCommand(opsEnv);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    fishLogger.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
