import fs from "node:fs";
import path from "node:path";
import type { CommandAction } from "../domain/commands.ts";
import type { NormalizedMessage } from "../domain/message_normalize.ts";
import { DEFAULT_PERSONA_NAME } from "../domain/personas.ts";
import type { Clock, Logger, ModelToolCall, ModelToolSpec } from "../domain/ports.ts";
import type {
  AsrClientPort,
  BrowserSidecarPort,
  ComfyUiClientPort,
  HotlistClientPort,
  MemeStorePort,
  MemoryFactEntry,
  MemoryLayer,
  MemoryPendingItem,
  MemoryStorePort,
  ReminderRecord,
  ReminderStorePort,
  RemoteDrawClientPort,
  RendererClientPort,
  SandboxExecPort,
  SlangStorePort,
  TtsClientPort,
  WatchlistEntry,
  WatchlistStorePort,
} from "../domain/ports_ext.ts";
import type { RemindActionInput } from "../domain/remind_react_policy.ts";
import type { HotConfigManager } from "./config_loader.ts";
import { MemoryManager } from "./memory_manager.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import {
  type LookSwitchStorePort,
  RecallLookRunner,
  createRoundRecallLookState,
} from "./recall_look_runner.ts";
import { ReactRunner, RemindRunner, WatchRunner } from "./remind_react_watch_runner.ts";

const obj = { type: "object" };
const spec = (name: string, description: string): ModelToolSpec => ({
  name,
  description,
  parameters: obj,
});

export const EXT_PUBLIC_TOOLS: readonly ModelToolSpec[] = [
  spec("remind", "设置、列出或取消定时提醒"),
  spec("react", "对消息贴表情回应"),
  spec("recall_messages", "检索本会话历史归档消息"),
  spec("look", "查看沙盒内图片"),
  spec("dispatch_research", "派发后台调研任务"),
  spec("video", "查看 B 站视频卡片或观看内容"),
  spec("screenshot_messages", "截取群聊消息长图"),
  spec("draw_remote", "派发远程生图任务"),
  spec("say_meme", "搜索并发送表情包"),
  spec("dispatch_meme_ingest", "派发表情包入库任务"),
  spec("slang_lookup", "查询梗百科词条"),
  spec("browser", "操作隔离浏览器访问公网页面"),
];

export const EXT_MASTER_ONLY_TOOLS: readonly ModelToolSpec[] = [
  spec("draw_direct", "主人直通画图"),
  spec("memory_write", "写入长期记忆"),
  spec("compact_session", "强制换页压缩"),
  spec("vision_toggle", "开关视觉识别"),
];

const readJsonFile = <T>(filePath: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
};

const writeJsonAtomic = (filePath: string, data: unknown, mode = 0o600): void => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
};

export function safePersonaDirName(persona: string): string {
  return encodeURIComponent(persona.trim() || DEFAULT_PERSONA_NAME);
}

export function createFileLookSwitchStore(dataDir: string): LookSwitchStorePort {
  const filePath = path.join(dataDir, "look-switch.json");
  return {
    getEnabled: async () => readJsonFile<{ enabled?: boolean }>(filePath, {}).enabled ?? true,
    setEnabled: async (enabled) => writeJsonAtomic(filePath, { enabled }),
  };
}

export function createFileMemoryStore(dataDir: string): MemoryStorePort {
  const memDir = path.join(dataDir, "memory");
  const pDir = (p: string) => path.join(memDir, safePersonaDirName(p));
  const fPath = (p: string, layer: MemoryLayer, sk?: string) =>
    path.join(
      pDir(p),
      layer === "private" && sk ? `private-${encodeURIComponent(sk)}.json` : `${layer}.json`,
    );
  const pendPath = (p: string) => path.join(pDir(p), "pending.json");
  return {
    listFacts: async (p, layer, sk) => readJsonFile<MemoryFactEntry[]>(fPath(p, layer, sk), []),
    saveFacts: async (p, layer, facts, sk) => writeJsonAtomic(fPath(p, layer, sk), facts),
    listPending: async (p) => readJsonFile<MemoryPendingItem[]>(pendPath(p), []),
    savePending: async (p, items) => writeJsonAtomic(pendPath(p), items),
    deleteFactById: async (p, id) => {
      const dir = pDir(p);
      let files: string[] = [];
      try {
        files = fs
          .readdirSync(dir)
          .filter(
            (n) =>
              n === "public.json" ||
              n === "private.json" ||
              (n.startsWith("private-") && n.endsWith(".json")),
          );
      } catch {
        return { deleted: false };
      }
      for (const name of files) {
        const fp = path.join(dir, name);
        const list = readJsonFile<MemoryFactEntry[]>(fp, []);
        const idx = list.findIndex((f) => f.id === id);
        if (idx === -1) continue;
        const [removed] = list.splice(idx, 1);
        writeJsonAtomic(fp, list);
        return removed ? { deleted: true, doc: removed.doc } : { deleted: false };
      }
      return { deleted: false };
    },
  };
}

function createFileReminderStore(dataDir: string): ReminderStorePort {
  const filePath = path.join(dataDir, "reminders.json");
  const load = () => readJsonFile<ReminderRecord[]>(filePath, []);
  const save = (list: ReminderRecord[]) => writeJsonAtomic(filePath, list);
  return {
    listActiveByGroup: async (gid) => load().filter((r) => r.groupId === gid && !r.cancelled),
    listAllActive: async () => load().filter((r) => !r.cancelled),
    add: async (rec) => save([...load(), rec]),
    cancel: async (id) => {
      const list = load();
      const hit = list.find((r) => r.id === id && !r.cancelled);
      if (!hit) return false;
      hit.cancelled = true;
      save(list);
      return true;
    },
    markTriggered: async (id, nextTriggerAtMs) => {
      const list = load();
      const hit = list.find((r) => r.id === id);
      if (!hit) return;
      if (nextTriggerAtMs !== undefined) hit.triggerAtMs = nextTriggerAtMs;
      else hit.cancelled = true;
      save(list);
    },
  };
}

function createFileWatchlistStore(dataDir: string): WatchlistStorePort {
  const filePath = path.join(dataDir, "watchlist.json");
  const load = () => readJsonFile<Record<string, WatchlistEntry[]>>(filePath, {});
  return {
    list: async (gid) => load()[gid] ?? [],
    save: async (gid, entries) => writeJsonAtomic(filePath, { ...load(), [gid]: [...entries] }),
  };
}

export interface ExtCommandHandlers {
  readonly onVisionToggle?: (enabled: boolean) => Promise<void> | void;
  readonly onDrawCommand?: (
    cmd: Extract<CommandAction, { kind: "draw" | "draw_direct" }>,
    msg: NormalizedMessage,
  ) => Promise<string | undefined>;
  readonly onReservedCommand?: (
    cmd: Extract<CommandAction, { kind: "reserved" }>,
    msg: NormalizedMessage,
  ) => Promise<string | undefined>;
}

export interface ExtRuntimeAdapters {
  readonly reminderStore?: ReminderStorePort;
  readonly watchlistStore?: WatchlistStorePort;
  readonly memeStore?: MemeStorePort;
  readonly slangStore?: SlangStorePort | null;
  readonly hotlistClient?: HotlistClientPort;
  readonly asrClient?: AsrClientPort | null;
  readonly ttsClient?: TtsClientPort | null;
  readonly remoteDrawClient?: RemoteDrawClientPort | null;
  readonly sandboxClient?: SandboxExecPort;
  readonly rendererClient?: RendererClientPort | null;
  readonly browserClient?: BrowserSidecarPort | null;
  readonly comfyUiClient?: ComfyUiClientPort | null;
}

export function createExtRuntime(deps: {
  dataDir: string;
  masterQq: string;
  clock: Clock;
  logger: Logger;
  outbox: OutboxDispatcher;
  configManager: HotConfigManager;
  mediaGuardVerify?: (relPath: string) => Promise<unknown>;
  adapters?: ExtRuntimeAdapters;
}) {
  const adapters = deps.adapters ?? {};
  const lookSwitch = createFileLookSwitchStore(deps.dataDir);
  const memoryManager = new MemoryManager({
    store: createFileMemoryStore(deps.dataDir),
    clock: deps.clock,
    logger: deps.logger,
  });
  const remindRunner = new RemindRunner({
    store: adapters.reminderStore ?? createFileReminderStore(deps.dataDir),
    clock: deps.clock,
    logger: deps.logger,
    tzOffsetMinutes: 480,
  });
  const reactRunner = new ReactRunner({
    clock: deps.clock,
    sendReaction: async () => undefined,
  });
  const watchRunner = new WatchRunner({
    store: adapters.watchlistStore ?? createFileWatchlistStore(deps.dataDir),
    clock: deps.clock,
    masterId: deps.masterQq,
    getGroupMembers: async () => null,
  });
  const recallLookRunner = new RecallLookRunner({ lookSwitch });

  const toolExecutor = async (
    call: ModelToolCall,
    ctx: {
      sessionKey: string;
      isMaster: boolean;
      recordToolUrl: (u: string) => void;
      markDirectSend: () => void;
    },
  ): Promise<string> => {
    if (
      call.name === "check_media" &&
      typeof call.args.path === "string" &&
      deps.mediaGuardVerify
    ) {
      return JSON.stringify(await deps.mediaGuardVerify(call.args.path));
    }
    if (call.name === "remind") {
      const gid = ctx.sessionKey.startsWith("qq:group:")
        ? (ctx.sessionKey.slice(9).split("#")[0] ?? "")
        : "";
      const input = call.args as unknown as RemindActionInput;
      return JSON.stringify(await remindRunner.run(gid, ctx.sessionKey, input));
    }
    if (call.name === "react") {
      return JSON.stringify(
        await reactRunner.run(ctx.sessionKey, {
          emoji: String(call.args.emoji ?? ""),
          roundMessageIds: Array.isArray(call.args.roundMessageIds)
            ? call.args.roundMessageIds.map(String)
            : [],
          ...(typeof call.args.quoteMsgId === "string" ? { quoteMsgId: call.args.quoteMsgId } : {}),
        }),
      );
    }
    if (call.name === "recall_messages") {
      const state = createRoundRecallLookState();
      return JSON.stringify(
        await recallLookRunner.runRecallMessages(ctx.sessionKey, call.args, state),
      );
    }
    if (call.name === "look") {
      const state = createRoundRecallLookState();
      return JSON.stringify(
        await recallLookRunner.runLook({ ref: String(call.args.ref ?? "") }, state),
      );
    }
    if (call.name === "slang_lookup" && adapters.slangStore) {
      const cfg = deps.configManager.getConfig().slang;
      if (!cfg.enabled) return JSON.stringify({ ok: false, code: "disabled", entries: [] });
      const entries = await adapters.slangStore.search(String(call.args.query ?? ""));
      return JSON.stringify({ ok: true, entries });
    }
    if (call.name === "say_meme" && adapters.memeStore) {
      const matches = await adapters.memeStore.search(String(call.args.query ?? ""));
      return JSON.stringify({ ok: matches.length > 0, matches });
    }
    const extKnown = EXT_PUBLIC_TOOLS.some((t) => t.name === call.name);
    if (extKnown) {
      return JSON.stringify({
        ok: false,
        code: "service_unconfigured",
        reason: `工具 ${call.name} 尚未配置外部侧车或凭据`,
      });
    }
    return JSON.stringify({ ok: false, reason: `未知工具：${call.name}` });
  };

  const commandHandlers: ExtCommandHandlers = {
    onVisionToggle: async (enabled) => {
      await lookSwitch.setEnabled(enabled);
    },
    onDrawCommand: async () =>
      adapters.comfyUiClient || adapters.remoteDrawClient
        ? "画图适配器已就绪，请通过工具或任务队列调用"
        : "画图服务尚未在当前进程启用（请配置 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）",
    onReservedCommand: async (cmd, msg) => {
      const gid = msg.groupId ?? "";
      if (cmd.slot === "memory") {
        const res = await memoryManager.handleCommand({
          text: msg.gateText,
          isMaster: msg.userId === deps.masterQq,
          isGroup: msg.kind === "group",
          persona: DEFAULT_PERSONA_NAME,
        });
        return res.reply;
      }
      if (cmd.slot === "follow") {
        const res = await watchRunner.handleCommand({
          groupId: gid,
          text: msg.gateText,
          isMaster: msg.userId === deps.masterQq,
          chatKind: msg.kind,
        });
        return res.reply;
      }
      if (cmd.slot === "screenshot") {
        return adapters.rendererClient
          ? "截图侧车已就绪，请通过工具调用"
          : "截图侧车尚未在当前进程配置（请配置 RENDERER_URL）";
      }
      if (cmd.slot === "coding") {
        return adapters.sandboxClient
          ? "coding 沙盒已就绪"
          : "coding 模式尚未在当前进程配置沙盒与模型";
      }
      return undefined;
    },
  };

  const tick = async () => {
    await remindRunner.triggerDue(async (rec) => {
      await deps.outbox.enqueueReceipt(rec.sessionKey, "remind", rec.id, `提醒：${rec.note}`);
      await deps.outbox.flushSession(rec.sessionKey);
    });
  };

  const runDailyNews = async () => {
    const newsCfg = deps.configManager.getConfig().news;
    if (!adapters.hotlistClient || !newsCfg.targetGroup.trim()) return;
    const sources = [...new Set(newsCfg.topics.flatMap((t) => t.sources))].slice(0, 3);
    for (const source of sources) {
      await adapters.hotlistClient.fetchSource(source, newsCfg.perTopicInput);
    }
    deps.logger.info(`每日新闻槽位已执行（目标群 ${newsCfg.targetGroup}）`);
  };

  const runSlangSync = async () => {
    const slangCfg = deps.configManager.getConfig().slang;
    if (!slangCfg.enabled || !adapters.slangStore || !adapters.hotlistClient) return;
    const sources = slangCfg.hotlistSources.slice(0, 3);
    for (const source of sources) {
      await adapters.hotlistClient.fetchSource(source, slangCfg.maxMissPerSync);
    }
    deps.logger.info("梗百科定时同步槽位已执行");
  };

  return {
    publicTools: EXT_PUBLIC_TOOLS,
    masterOnlyTools: EXT_MASTER_ONLY_TOOLS,
    lookSwitch,
    memoryManager,
    remindRunner,
    reactRunner,
    watchRunner,
    recallLookRunner,
    adapters,
    toolExecutor,
    commandHandlers,
    tick,
    runDailyNews,
    runSlangSync,
  };
}
