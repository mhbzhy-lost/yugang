/**
 * 鱼缸的运行时装配与实现（2026-11-05 从 src/index.ts 原样搬出）。
 *
 * src/index.ts 只剩注册：消息链、debounce flush、启动/退出钩子都从这里导出，
 * 入口按顺序接线。这里仍是同一个进程级单例（config / onebot / fish / 内存状态），
 * 后续可以按域继续拆（news / commands / rounds / inbound / lifecycle），
 * 拆的时候保持导出面不变即可。
 *
 *   群消息 → 规则闸/打分闸 → conversation.submit() → agent loop
 *                                                      ├── thinking/正文/tool  ✗ 不出境
 *                                                      └── say_* / react / look
 *                                                            → 硬校验 → QQ
 *
 * 模型的正文、思考、tool 调用文本都不在这条链上。
 */
import { mkdirSync, existsSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DATA_HOME, MEDIA_ROOT, MEMORY_VECTORS_PATH, PROMPT_ROOT, REPO_ROOT, SLANG_DB_PATH, SLANG_SYNC_LOG_PATH, WORKSPACE_ROOT } from "../paths.ts";
import { assertModelExists, addFishProvider, createFishModels } from "../model/models.ts";
import { describeModel, loadFishModels, resolveThinking, thinkingOffWarning } from "../model/config.ts";
import { cleanupStaleVideoTemps } from "../tools/video/tool.ts";
import { isLookDisabled, formatPngMetadata, readLookImage, splitOutboundText } from "../tools/look/tool.ts";
import { LocalDrawSessionStore } from "../tools/draw/local-llm.ts";
import {
  drawCommandAllowed,
  parseDrawCommand,
  parseDrawDirectCommand,
  runLocalDrawCommand,
  runLocalDrawDirectCommand,
  scrubRecentMessageFromMaps,
} from "./local-draw-command.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ConversationBusy, type Conversation, type ConversationId, type EntryId, type SettledSubmissionRecord } from "@earendil-works/pi-durable";
import { openFish, SentmapDoc, type Fish, type GroupProfile } from "../harness.ts";
import { OneBot, orderByArrival, type IncomingMessage, type OneBotSendFailure } from "../qq/onebot.ts";
import { DEFAULT_PERSONA_NAME, personaOf, pickVoice } from "../qq/voice-route.ts";
import { createGate, type GateDecision } from "../qq/gate.ts";
import { isCurfewAt } from "../qq/curfew.ts";
import { gifTagOf, imageTagOf, mentionTargetsOf, type ForwardAttachment, type ModelMessage } from "../qq/model-input.ts";
import { engageGroupsIncludes, createEngageNext, type EngageShardItem } from "../qq/engage-next.ts";
import { engageModeOf } from "../qq/engage-mode.ts";
import {
  createDebouncer,
  selectBackgroundMessages,
  withContext,
  DEBOUNCE_WINDOW_MS,
  lastPayload,
  type BurstMessage,
  type PendingBurst,
  type RecentChatMessage,
} from "../qq/debounce.ts";
import { replaceWatched, type WatchedMap } from "../qq/watch-state.ts";
import { MEMORY_ENGAGE_KIND, type CompactResult } from "../compact.ts";
import type { TtsConfig } from "../tts.ts";
import { makeReminderTask } from "../tools/remind/task.ts";
import type { RoundKind, RoundTrigger } from "../tools/types.ts";
import { setLookDisabled } from "../tools/look/tool.ts";
import { clearMemeImportRound } from "../tools/meme_import/shared.ts";
import { absorbSecrets } from "../egress/absorb.ts";
import { createChatlog } from "../records/chatlog.ts";
import { localDay } from "../records/usage.ts";
import { weeklyStatsAsync, renderWeekly } from "../records/stats.ts";
import { createUsageLedger, sumUsage, type UsageSnapshot } from "../records/usage.ts";
import { bypassAllowed, splitBypass, BYPASS_RE, PBYPASS_RE } from "../qq/bypass.ts";
import { ChatsDoc, MemoryPendingDoc, OutboxDoc, WatchDoc } from "../store.ts";
import { renderTemplate } from "../prompt/index.ts";
import { MEMORY_INBOUND_KIND, MEMORY_PENDING_CAP, MemoryEvalEntry, buildFeedbackPending, buildRecallQueryText, buildShardRecallScope, findPendingSelection, fingerprintPatch, type EvalEventData, type EvalTargetSnapshot, type FeedbackContextItem, type MemoryApprovalPreparation, type MemoryInbound, parseMemoryCommand, publicizePatch } from "../memory/index.ts";
import { memoryKeyOf } from "../memory/scope.ts";
import { OutboundEntry, type OutboundPayload } from "../tools/say-shared.ts";
import { compactTokenLimitOf, createConfigLoader, engageSettingsOf } from "../fish-config.ts";
import { UsageDoc } from "@earendil-works/pi-durable";
// —— 外部信息源基础设施（docs/plans/2026-11-02-external-ammo.md；2026-11-04 模型输入计划 T3）——
// B 站弹药管线（worker 逛轮 / 空库补货 / 手动逛轮 / 全局分享挂点）已停用：旧源码
// （external/scheduler、external/ammo-store、ammo_list / ammo_submit 工具包、say-shared 的
// ammoId 链）保留作兼容，本文件不再接线。仍在的外部管线只有新闻播报（E7）：第二个
// scheduler 实例（news.at 时点，幂等账是 fish.news_runs，不写 external_jobs）。频控客户端见
// src/external/bili-client.ts（仍 active 的 video 工具共用，每日预算改由 video.dailyBudget 灌入），
// 不可信文本清洗见 src/external/sanitize.ts，新闻取料客户端见 src/external/news-client.ts，
// 视频浏览门与 viewed 登记见 src/external/video-browse.ts。
import { createScheduler, jobsHandleOf, nodeTimers, type Scheduler } from "../external/scheduler.ts";
import { resolveGeminiSearchConfig } from "../external/x-search.ts";
import { SlangStore } from "../slang/store.ts";
import {
  addEmbedUsage,
  addLlmUsage,
  appendSlangSyncLog,
  createEmptyTokenSummary,
  formatSyncLogLine,
  type SlangSyncLogRecord,
} from "../slang/sync-log.ts";
import { createEmbeddingClient, type EmbeddingClient, type EmbeddingUsageEvent } from "../slang/embed.ts";
import { retrieveSlang } from "../slang/retrieve.ts";
import { createSlangFeedbackTracker, type SlangFeedbackTracker } from "../slang/feedback.ts";
import { runSlangSync, type SlangSyncReport } from "../slang/etl.ts";
import { createNewsClient, type NewsTopicFeed } from "../external/news-client.ts";
import { getBiliClient } from "../external/bili-client.ts";
import { clearViewedVideos } from "../external/video-browse.ts";
import { clearSeenLinks, recordSeenLinks } from "../egress/seen-links.ts";
import { shouldSendWorkingReceipt } from "../working-receipt.ts";
import { shouldNudgeZeroEgress } from "../zero-egress-nudge.ts";
import {
  canContinueOnEntry,
  retrySubmissionMode,
  shouldFallbackContinueToInput,
  stripRoundImages,
} from "../round-image-strip.ts";
import { createInFlightTracker, shouldRetryRoundAttempt } from "../round-guard.ts";
import { runDrawRemote } from "../media/draw-remote/index.ts";
import type { Middleware } from "./app.ts";
import {
  cleanupExpiredMedia,
  createCompactQueue,
  createSentStore,
  readJsonSafe,
  writeJsonAtomic,
} from "./runtime-helpers.ts";
import {
  planInlineImages,
  planRoundImages,
  rewriteRoundForwardImages,
  SHARD_GIF_MAX_FRAMES,
  SHARD_INLINE_IMAGE_MAX,
} from "../qq/round-images.ts";
import { SlangPreMatcher, formatSlangPreMatchHint } from "../slang/prematch.ts";
import { assembleRoundContent, backgroundTextOf, renderBrowseOpportunity, renderOpenMessageList, renderOpenQuotedText, submitContentOf } from "../qq/round-input.ts";
import { buildNewsCandidateInput, renderNewsBroadcast, validateNewsDigest, type NewsCandidateInput, type NewsDigest } from "../external/news-broadcast.ts";
import { createNewsJob, type NewsJob } from "../external/news-job.ts";
import { createNewsFreeze, NewsFrozenError, splitNewsBurst } from "../external/news-freeze.ts";
import { createNewsRunStore, isCompleteNewsRun, newsRunKeyOf, type NewsRunStore } from "../external/news-runs.ts";

// 每条入站消息的原始文本（卡片渲染 / bypass 剥离之前取）：记忆 entry 只存群友原话，
// 不把 card_bilibili / forward_collapsed 等宿主文案写进 fish.inbound。WeakMap 键是消息对象，
// flush 时按 anchor 取回，消息对象丢弃后条目自动回收。
const rawMemoryText = new WeakMap<IncomingMessage, string>();

/** 记忆用原始文本：去掉 [卡片#N] 占位与 bypass 指令，只留普通群友原话。 */
function memoryTextOf(text: string): string {
  const noCards = text.replace(/\[卡片#\d+\]/g, "");
  const pb = PBYPASS_RE.exec(noCards);
  const scope = pb ? noCards.slice(0, pb.index) : noCards;
  const m = BYPASS_RE.exec(scope);
  const cut = Math.min(...[m?.index ?? Infinity, pb?.index ?? Infinity].filter((v) => v !== Infinity));
  return (Number.isFinite(cut) ? noCards.slice(0, cut) : noCards).trim();
}

// chatKey → 昵称 → QQ 号：memory scope 要把背景里最近发言的人映射成 subject。
// 每条入站消息（含被闸挡掉的）都登记，登记得越全，映射越准。
const nameToQq = new Map<string, Map<string, string>>();

// 日志一行一个时间戳：gate 判定与发送记录以前没有时间，排查只能靠原话簿对齐
{
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const rawLog = console.log.bind(console);
  const rawError = console.error.bind(console);
  console.log = (...args: unknown[]) => rawLog(`[${stamp()}]`, ...args);
  console.error = (...args: unknown[]) => rawError(`[${stamp()}]`, ...args);
}

const ctx = BACKGROUND_CONTEXT;

// 可热更新的行为配置：fish.config.json > .env > 内置默认
const fishConfig = createConfigLoader();

// 会话 id → 映射键（chatKey 或 chatKey#人格）。chatKeys 存的是剥离人格的 base 键
// （emit 要解析数字 id），人格相关的配置（音色）必须走这张表，否则重启后
// 人格身份丢失 → personaOf 回退「默认」→ 拿默认音色开口（长征机用爱莉声音说话）
const mappingKeys = new Map<string, string>();

/** 进程停机时用于中止在途异步 draw_remote 后台任务的控制器（在 drainOnStop 第一行触发）。 */
const drawRemoteAbort = new AbortController();

/** draw 的本地管线变体：onLongWork 里归入同一个 "draw" 家族（同轮只发一条提示）。 */
const DRAW_VARIANTS = new Set(["draw_fast", "draw_interaction"]);

/**
 * 重耗时工具的「正在执行」文案（prompt/messages.md 的 working_*）：逐个显式取，
 * key 拼错只会拿到空文案不发，不报错。
 */
function workingTextOf(tool: string): string {
  switch (tool) {
    case "video": return fish.prompts.messages["working_video"] ?? "";
    case "draw": return fish.prompts.messages["working_draw"] ?? "";
    case "draw_fast": return fish.prompts.messages["working_draw_fast"] ?? "";
    case "draw_interaction": return fish.prompts.messages["working_draw_interaction"] ?? "";
    case "qwen_draw": return fish.prompts.messages["working_qwen_draw"] ?? "";
    case "meme_import": return fish.prompts.messages["working_meme_import"] ?? "";
    case "meme_add": return fish.prompts.messages["working_meme_add"] ?? "";
    case "restart": return fish.prompts.messages["working_restart"] ?? "";
    default: return "";
  }
}

/** 按 provider 名从主模型凭据文件（config/auth.json）现读 API key；读不到返回 undefined，不抛错。 */
function readAuthKey(provider: string): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(modelSelection.main.credentialsPath, "utf8")) as Record<string, { key?: unknown }>;
    const key = auth[provider]?.key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * chatKey（可能带人格后缀）→ 该会话的语音配置。
 * 只有 fish.config 的 voices 里明确配了这个人格，才有语音能力——没有兜底。
 * 兜底就是串音：任何没配音色的人格都会去用默认音色（长征机用爱莉声音开口）。
 * 云端 qwen-tts 的 Bearer key 在这里现读 auth.json 注入内存态，不写进 fish.config.json。
 */
function voiceConfigFor(chatKey: string): TtsConfig | undefined {
  const voice = pickVoice(fishConfig().config.voices, chatKey);
  if (!voice) return undefined;
  if (voice.engine !== "qwen-tts") return voice;
  const apiKey = readAuthKey(voice.provider ?? "qwen-token-plan-cn");
  return { ...voice, ...(apiKey ? { apiKey } : {}) };
}

// 特别关注：chatKey（不含人格后缀）→ userId → 备注。随机门用它提高被关注者的概率，
// 进模型前用它在那个人说话的那一行打标记，主动 @ 的身份闸也读它。
// 启动时从文档装载，watch 工具变更后即时**整份替换**（增量合并会让 remove 撤不掉）。
const watchedByChat = new Map<string, WatchedMap>();
function applyWatched(chatKey: string, people: { userId: string; name?: string; note: string }[]): void {
  // 主人不入特别关注名单（F9，双保险第二层）：watch add 已拒，装载/变更时再滤一次，
  // 旧文档里的脏数据也拦在镜像外。过滤后为空的群照常删 key（整份替换语义不变）。
  const kept = config.master ? people.filter((p) => p.userId !== config.master) : people;
  // 空名单会直接删 key：否则「这个群有特别关注」永远为真
  replaceWatched(watchedByChat, baseChatKey(chatKey), kept);
}

// 运行时数据目录：唯一解析点在 src/paths.ts（YUGANG_ROOT / YUGANG_HOME 优先，否则按文件位置推）。
// 这里只做落盘与一行启动日志：路径一漂，这行就是最先对不上的地方。
const HOME = DATA_HOME;
mkdirSync(HOME, { recursive: true });
console.log(`[鱼缸] 数据目录 ${HOME}（仓库根 ${REPO_ROOT}）`);

cleanupStaleVideoTemps(); // 清掉上次被打断的抽帧临时目录（正常路径在 finally 里删）

const modelSelection = loadFishModels();

const config = {
  onebotUrl: process.env.ONEBOT_WS_URL ?? "ws://127.0.0.1:3001",
  onebotToken: process.env.ONEBOT_TOKEN,
  // 模型与凭据：只认 config/models.json 的 models 角色表 + 同目录 auth.json，见 src/model/config.ts
  modelConfig: modelSelection.main,
  mediaRoot: MEDIA_ROOT,
  promptRoot: PROMPT_ROOT,
  workspaceRoot: WORKSPACE_ROOT,
  master: process.env.MASTER_QQ ?? "",
  groups: (process.env.GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  bypassGroups: (process.env.BYPASS_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  drawGroups: (process.env.DRAW_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  // 周报群：每周日 21 点把这一周的群画像发到这个群（留空 = 不发）
  weeklyGroupId: process.env.WEEKLY_GROUP_ID ?? "",
};
mkdirSync(config.mediaRoot, { recursive: true });

const models = createFishModels(modelSelection.main);

// 思考开关的机械体检：thinking=false 但该模型根本关不掉时明确告警。
// 不告警的后果是「以为关了其实按服务端最高档跑」，回复慢而且查不出来。
if (!fishConfig().config.thinking) {
  const warn = thinkingOffWarning(modelSelection.main);
  if (warn) console.warn(`[鱼缸] ⚠ 思考关不掉：${warn}`);
}
// 视觉模型可能是另一个 provider（例如主体走 codex 订阅、识图仍用 glm）：
// 把它也挂进同一个 Models，否则 getModel 拿不到 → 看图直接判「服务不稳」
if (modelSelection.vision.providerId !== modelSelection.main.providerId) {
  addFishProvider(models, modelSelection.vision);
  console.log(`[鱼缸] 视觉模型 provider 已挂载：${modelSelection.vision.providerId}/${modelSelection.vision.modelId}`);
}
// 视觉兜底同理：主视觉失败/被内容审核拒时换它再试一轮；不配就没有兜底
if (modelSelection.visionFallback
  && modelSelection.visionFallback.providerId !== modelSelection.main.providerId
  && modelSelection.visionFallback.providerId !== modelSelection.vision.providerId) {
  addFishProvider(models, modelSelection.visionFallback);
  console.log(`[鱼缸] 视觉兜底 provider 已挂载：${modelSelection.visionFallback.providerId}/${modelSelection.visionFallback.modelId}`);
}
// 云端专职画图 Agent（models.drawer，缺省回退 main）同理；启动即核对模型确实在池里，缺了直接拒启
const { providerId: drawerProviderId } = modelSelection.drawer;
if (drawerProviderId !== modelSelection.main.providerId
  && drawerProviderId !== modelSelection.vision.providerId
  && drawerProviderId !== modelSelection.visionFallback?.providerId) {
  addFishProvider(models, modelSelection.drawer);
  console.log(`[鱼缸] 画图规划 provider 已挂载：${drawerProviderId}/${modelSelection.drawer.modelId}`);
}
const drawerModel = { provider: modelSelection.drawer.providerId, modelId: modelSelection.drawer.modelId };
assertModelExists(models, drawerModel.provider, drawerModel.modelId);
const mainModel = { provider: modelSelection.main.providerId, modelId: modelSelection.main.modelId };
const visionModel = { provider: modelSelection.vision.providerId, modelId: modelSelection.vision.modelId };
const visionFallbackModel = modelSelection.visionFallback
  ? { provider: modelSelection.visionFallback.providerId, modelId: modelSelection.visionFallback.modelId }
  : undefined;

/** 搭话判定的唯一入口（next-only，2026-11 起）：该会话是否为 GROUPS 白名单群。
 *  gate / 状态机 / runtime 裁剪 / in-flight 登记全部走这里，不许各自判断；
 *  私聊与 worker 会话恒 false（不登记在途，runtime 的窗口协议小节照旧裁掉）。 */
function engageNextOf(chatKey: string): boolean {
  return engageGroupsIncludes(config.groups, chatKey);
}

// inline 直读开关（docs/plans/2026-11-01-inline-vision.md）：主/视觉同模型且通道在白名单。
// 白名单＝「确认能收 image block 的标准 api」：四大标准协议均原生支持图片输入（模型实际支持与否
// 由 models.json 的 input 与 vision==main 约束共同决定）。/关看图 同时关掉 inline 附图，每轮现算。
const INLINE_IMAGE_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
const inlineVisionOn = (): boolean =>
  !isLookDisabled()
  && modelSelection.vision.providerId === modelSelection.main.providerId
  && modelSelection.vision.modelId === modelSelection.main.modelId
  && INLINE_IMAGE_APIS.has(modelSelection.main.api);

function isAuthorizedChatSource(chatKey: string, userId: number | string, groupId?: number | string): boolean {
  if (chatKey.startsWith("qq:group:")) {
    return config.groups.length === 0 || config.groups.includes(String(groupId ?? ""));
  }
  if (chatKey.startsWith("qq:private:")) {
    return Boolean(config.master) && String(userId) === config.master;
  }
  return false;
}

export const onebot = new OneBot(config.onebotUrl, config.onebotToken, config.mediaRoot, {
  videoGroupAllowed: (groupId) => config.groups.includes(String(groupId)),
  shouldDownloadMedia: (frame) => {
    if (frame.message_type === "group") {
      return config.groups.length === 0 || config.groups.includes(String(frame.group_id ?? ""));
    }
    if (frame.message_type === "private") {
      return Boolean(config.master) && String(frame.user_id ?? "") === config.master;
    }
    return false;
  },
  onReconnect: () => {
    void drainLoop().catch(() => {});
  },
  // 出站配速下沉到 onebot 发送层（终验 #3）：每条物理消息实际发送前按会话等待，
  // 热读取 fishConfig（改配置下一拍生效）；0 = 关闭
  pacingSeconds: () => fishConfig().config.sendPacingSeconds,
  // 戳一戳是协议层机械互动：只认 GROUPS 白名单群，不进模型、不进 outbox。
  onPoke: ({ groupId, userId }) => {
    if (!config.groups.includes(String(groupId))) return;
    void onebot.sendPoke(groupId, userId).catch((error: unknown) => {
      console.error(`[鱼缸] 回戳失败 ${groupId}/${userId}`, error instanceof Error ? error.message : error);
    });
  },
});
const chatlog = createChatlog(join(HOME, "chatlog"));
const usage = createUsageLedger(join(HOME, "usage"));

// 幂等表：崩溃重放时不重复发同一句（损坏安全回退、原子落盘、内存封顶 5000）
const sentStore = createSentStore(join(HOME, "sent.json"), 5000);

// conversationId → 所在会话（剥离人格），用来做引用和贴表情
const chatKeys = new Map<string, string>();
// 换页（自动 / 手动 `/压缩`）按会话串行排班：队列非空期间不允许新提交，被@只回机械忙碌语
const compactQueue = createCompactQueue<CompactResult>();
// 会话忙（换页 / next 在途轮）的判定：起新提交与起换页前都要先看它。
// 在途轮登记见 inFlight（shard 到期与开窗注入据此退避，同一会话绝不并发提交）。
export function conversationBusy(id: string | number): boolean {
  const key = String(id);
  return compactQueue.isCompacting(key) || inFlight.isBusy(key);
}

// ── 携话 next（开窗两态）的轮级互斥（决策 8 + shard 修订）─────────────────
// 在途轮登记（引用计数）：submit 前登记、settle 的 finally 释放；
// 仅 GROUPS 群聊登记（私聊 / worker 会话不登记，行为与历史一致）。@ 轮（answer）也登记——
// shard 到期与开窗注入据此退避，不与必答轮并发；但 @ 轮自己的等待队列只等 ambient/injection
// 清零（两个必答轮并发提交是既有行为，不引入排队，且各自对称计数释放）。
const inFlight = createInFlightTracker();

function hasAmbientInFlight(id: string | number): boolean {
  return inFlight.hasAmbient(id);
}

/** @ 轮等待在途 ambient（shard）/ injection 轮清零：上限 timeoutMs，超时返回 false（转 busy_reply）。 */
function waitAmbientClear(id: string | number, timeoutMs: number): Promise<boolean> {
  return inFlight.waitAmbientClear(id, timeoutMs);
}

// ── 已读标记（决策 20）─────────────────────────────────────────────
// conversationId → 最后一条进入模型输入的消息 arrivalSeq。内存态（重启即无＝什么都
// 没看过，不会把没看过的当已读）；所有把群消息注入模型输入的路径统一维护：
// injection backlog / shard 轮注入后推进、@ 轮整组（burst 本体）照常注入并推进；
// 背景板去重（先取 N 再剔已读）由 T5 接入（withContext 的 seenSeq，flushBurst 对群轮恒传）。
// @ 轮整组不属背景板，不受标记影响。
const lastSeenByModel = new Map<string, number>();

function seenSeqOf(id: string | number): number {
  return lastSeenByModel.get(String(id)) ?? 0;
}

function advanceSeenSeq(id: string | number, seq: number | undefined): void {
  if (seq === undefined) return;
  const key = String(id);
  if (seq > (lastSeenByModel.get(key) ?? 0)) lastSeenByModel.set(key, seq);
}

/** 一批消息里最大的 arrivalSeq（推进已读标记用）。 */
function maxArrivalSeq(messages: readonly { arrivalSeq?: number }[]): number | undefined {
  let best: number | undefined;
  for (const message of messages) {
    if (message.arrivalSeq !== undefined && (best === undefined || message.arrivalSeq > best)) best = message.arrivalSeq;
  }
  return best;
}

/** 本轮注入窗口的合法引用目标（T4 quoteMsgId 消费）：渲染处现算的 [m:id] 集合。 */
function quoteIdsOf(messages: readonly { messageId?: number | string }[]): Set<string> {
  return new Set(messages.flatMap((m) => (m.messageId !== undefined ? [String(m.messageId)] : [])));
}

// submissionId → 本轮触发消息（含轮类型 kind 与 quoteIds 窗口）：把引用目标绑在轮上，
// 不被后续消息顶掉；userId 是主动 @ 身份闸的唯一依据（不靠模型文本推断关系）。
// kind：answer = 必答 / 私聊轮；ambient = 自由拍轮；injection = 自主交流机会轮
// 积压注入轮（后两者无锚点消息）。quoteIds = 本轮注入窗口的消息 id（T4 quoteMsgId 消费），
// settle 的 finally 里随轮清除。
const triggerOf = new Map<string, RoundTrigger>();
// submissionId → 本轮触发消息自带的 bypass 段；仅该轮 draw 可见，轮 settle 即删
const bypassOf = new Map<string, { bypass?: string; pbypass?: string; nbypass?: string }>();
// submissionId → 本轮 say_* 被调用的次数：识别「零出口轮」（模型裸文本回复，正文不出境，聊天对象零输出）。
// 与 triggerOf 同生命周期：submit 后置 0，settle 的 finally 里删，成功/失败/抛错都不泄漏；
// 只累计已登记的轮，收图轮等不经 submitRound 的提交不会留下孤儿条目。
const sayCalled = new Map<string, number>();
// submissionId → 本轮所在会话：重耗时工具的「正在执行」机械提示要落回当前会话的 outbox。
// 与 triggerOf 同生命周期：submitRound 登记轮的会话，settle 的 finally 里删；
// 收图轮等不经 submitRound 的提交不登记，这类轮本就不许说话，提示也天然不发。
const roundConv = new Map<string, Conversation>();
// 轮内去重：roundId → 本轮已发过提示的工具集合，「同轮同工具只发一次」在这里保证；
// 与 roundConv 同生命周期，settle 的 finally 里整份删。
const workingSent = new Map<string, Set<string>>();
/** draw 阶段进度机械提示的去重表：round → 已发阶段（单/多管线全部阶段）。 */
const drawStageSent = new Map<string, Set<string>>();

export const newsFreezes = createNewsFreeze();

export class NewsDeadlineError extends Error {
  constructor() {
    super("news_timeout");
    this.name = "NewsDeadlineError";
  }
}

const freezeNewsTarget = newsFreezes.freeze;
const expireNewsTarget = newsFreezes.expire;
const unfreezeNewsTarget = newsFreezes.unfreeze;
const setNewsAttempt = newsFreezes.attempt;

function assertNewsAdmission(chatKey: string, conv: Conversation, trigger: RoundTrigger): void {
  newsFreezes.assert(chatKey, String(conv.id), trigger);
}

/** 入站文本里 inline 图引用的机械模式（与 round-images.ts 的 IMAGE_REF_PATTERN 同式）。 */
const IMAGE_REF_PATTERN = /\[图片 (inbound\/[^\]\s]+)\]/g;

const conversations = new Map<string, Conversation>();
const conversationLoading = new Map<string, Promise<Conversation>>();

let fish!: Fish;
let slangStore: SlangStore | undefined;
let slangPreMatcher: SlangPreMatcher | undefined;
let slangEmbedder: EmbeddingClient | undefined;
let slangFeedback: SlangFeedbackTracker | undefined;
let slangScheduler: Scheduler | undefined;
let slangSyncAbort: AbortController | undefined;
let slangSyncInFlight: Promise<void> | undefined;
let slangJobWriteInFlight: Promise<void> | undefined;
let slangStopped = false;
let slangUsageSeq = 0;

const SLANG_JOB_TIMEOUT_MS = 10 * 60_000;
const SLANG_EXTRACT_TIMEOUT_MS = 180_000;
const SLANG_STOP_TIMEOUT_MS = 5_000;

/** 容错打开热梗百科库：损坏或权限异常仅打告警并返回 undefined，绝不阻断鱼缸主服务启动（C5）。 */
export function tryOpenSlangStore(
  dbPath: string,
  warn: (message: string) => void = (message) => console.warn(message),
): SlangStore | undefined {
  try {
    return new SlangStore(dbPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`[鱼缸] 热梗百科库打开失败（已降级，主服务照常启动）：${dbPath} — ${detail}`);
    return undefined;
  }
}

/**
 * 本轮热梗预匹配尾段：仅 slang.enabled 开启且本地库可用时执行；只收本轮新消息正文与引用原文
 * （不扫旧背景）。任何异常只告警并返回 undefined，绝不阻断回话。
 */
function slangPreMatchHint(texts: readonly (string | undefined)[]): string | undefined {
  try {
    const matcher = slangStore && slangPreMatcher && !slangStopped ? slangPreMatcher : undefined;
    if (!matcher || !fishConfig().config.slang.enabled) return undefined;
    const hits = matcher.match(texts.filter((item): item is string => typeof item === "string"));
    if (hits.length > 0) {
      console.log(`[鱼缸] slang prematch: ${hits.map((h) => `${h.entry.canonicalName}(${h.level})`).join(", ")}`);
    }
    const hint = formatSlangPreMatchHint(hits, fish.prompts.messages["slang_hint_header"] ?? "");
    return hint.length > 0 ? hint : undefined;
  } catch (error) {
    console.warn(`[鱼缸] 热梗预匹配失败（已跳过）：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** draw 阶段进度机械提示文案（直接用字面量键，供死文案静态扫描精确追踪）。 */
function drawStageTextOf(stage: string): string {
  const messages = fish.prompts.messages;
  if (stage === "refine") return messages["draw_stage_refine"] ?? "";
  if (stage === "detail") return messages["draw_stage_detail"] ?? "";
  return messages["draw_stage_sketch"] ?? "";
}

/** 已装配的运行时 Fish：本地生产宿主 smoke 与运维适配共用，不增加第二个实例。 */
export function runtimeFish(): Fish {
  return fish;
}

export async function bootRuntime(): Promise<void> {
  // 双实例的最后一道门（2026-11-14）：up/deploy 都有护栏，但宿主直接 `npm start` 或
  // `node src/index.ts` 绕过了它们。容器形态下 ./var 就是宿主 var，两条鱼写同一库
  // 必然撞号（AGENTS.md 第 16 条）。入口只注册不写逻辑，所以护栏放在这里。
  if (process.env.YUGANG_CONTAINER !== "1") {
    for (const bin of ["/usr/local/bin/docker", "/opt/homebrew/bin/docker"]) {
      if (!existsSync(bin)) continue;
      const ps = spawnSync(bin, ["ps", "--filter", "name=yugang-fish", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 8000 });
      const names = (ps.stdout ?? "").trim();
      if (ps.status === 0 && names !== "") {
        console.error(`[鱼缸] ✗ 容器鱼在跑（${names}），拒绝在宿主机再起一条——两边写同一个 var/fish.db 会撞号。`);
        console.error("     看日志：docker compose logs -f fish；要回宿主形态：先 docker compose down。");
        process.exit(1);
      }
      break;
    }
  }
  slangStopped = false;
  slangStore = tryOpenSlangStore(SLANG_DB_PATH);
  slangPreMatcher = slangStore ? new SlangPreMatcher(slangStore) : undefined;
  slangEmbedder = modelSelection.embedding?.apiKey.trim()
    ? createEmbeddingClient(modelSelection.embedding, { onUsage: appendSlangEmbedUsage })
    : undefined;
  const memeEmbedder = modelSelection.embedding?.apiKey.trim()
    ? createEmbeddingClient(modelSelection.embedding, { onUsage: appendMemeEmbedUsage })
    : undefined;
  const memoryEmbedder = modelSelection.embedding?.apiKey.trim()
    ? createEmbeddingClient(modelSelection.embedding, { onUsage: appendMemoryEmbedUsage })
    : undefined;
  slangFeedback = slangStore ? createSlangFeedbackTracker(slangStore) : undefined;
  fish = await openFish({
  storage: await openNodeSqliteStorage(join(HOME, "fish.db")),
  models,
  model: mainModel,
  // 思考两态：false=关，true=该模型最低可用档。provider 差异由 thinkingLevelMap 映射，
  // 不在这里硬编码任何 provider 的字段名。
  thinkingLevel: resolveThinking(fishConfig().config.thinking, modelSelection.main),
  toolTimeoutSeconds: fishConfig().config.toolTimeoutSeconds,
  // 重耗时工具单独放宽：say_voice 要等 GPT-SoVITS 合成（默认超时 120s，覆盖 250s 含空响应重试一次的最坏 240s），
  // video 要下视频、抽帧、逐帧过视觉模型；draw_remote 已改异步立即返回（后台单次请求 600s / 整体 660s），不再需要覆盖；
  // 全局 toolTimeoutSeconds 保持 30 不动
  toolTimeoutOverrides: { say_voice: 250, video: 90, draw: 1800, qwen_draw: 600, wan_gif: 1200 },
  // 表情包跨轮冷却：每个人格会话独立计时
  memeCooldownMs: () => Math.round(fishConfig().config.memeCooldownMinutes * 60_000),
  ...(memeEmbedder ? { memeEmbedder } : {}),
  ...(memoryEmbedder ? { memoryEmbedder } : {}),
  memoryVectorsPath: MEMORY_VECTORS_PATH,
  // GIF 自动收图豁免（fish.config.json 的 gifAutoCollect，热加载）：false（缺省）= 动图同静态图，
  // ambient 轮不附双边收录标记，meme_add 只在主人点头的轮里收
  gifAutoCollect: () => fishConfig().config.gifAutoCollect,
  // 本地画图总开关（fish.config.json 的 drawEnabled，热加载，资源闸）：false = draw 入口即拒、
  // 提交前再复核，让出 GPU；G0/G1 实验期原子切换，不重启
  drawEnabled: () => fishConfig().config.drawEnabled,
  // 本地画图后端标识（fish.config.json 的 drawBackend，热加载）：每次调用现读，不重启切换底模
  drawBackend: () => fishConfig().config.drawBackend,
  // 语音：按会话所在人格取配置（只认 fish.config 的 voices，没配就是没有语音）
  ttsOf: (conversationId) => voiceConfigFor(mappingKeys.get(String(conversationId)) ?? ""),
  // look / video 的视觉描述模型：models.vision；省略时与 models.main 相同
  visionModel,
  // 视觉兜底：models.vision_fallback；省略 = 无兜底
  ...(visionFallbackModel ? { visionFallbackModel } : {}),
  // 云端专职画图 Agent：models.drawer；省略时与 main 相同
  drawerModel,
  promptRoot: config.promptRoot,
  mediaRoot: config.mediaRoot,
  tagsCsv: join(HOME, "danbooru.csv"),
  // 搜索凭据：与主模型凭据同源（modelSelection.main.credentialsPath 的 deepseek 条目），缺了工具会以可读错误回应
  searchKey: (() => {
    try {
      return (JSON.parse(readFileSync(modelSelection.main.credentialsPath, "utf8") as { deepseek?: { key?: string } }).deepseek?.key) ?? undefined;
    } catch {
      return undefined;
    }
  })(),
  // x_search 关键词搜索：Gemini 订阅渠道（cliproxyapi-gemini 优先）走 google_search；apiKey 只驻内存，缺了关键词分支报 x_search_noconfig
  geminiSearch: resolveGeminiSearchConfig(modelSelection.main.configSource, modelSelection.main.credentialsPath),
  // wan_gif 通道：models.wan_image 省略 = wan_gif 不可用（不隐式兜底模型名）
  wanImage: modelSelection.wanImage
    ? {
        apiKey: modelSelection.wanImage.apiKey,
        baseUrl: modelSelection.wanImage.baseUrl,
        model: modelSelection.wanImage.modelId,
        ...(modelSelection.wanImage.proxy ? { proxy: modelSelection.wanImage.proxy } : {}),
      }
    : undefined,
  // 远程静态生图（draw_remote）：通道、各通道模型与总开关只认 fish.config.json 的 drawRemote（热加载），
  // 每次调用现读，不再从 models.json 的 models.image 选模型；provider 端点与凭据由适配器按 modelsPath 现读。
  // 异步受理后后台出图经 deliverDrawRemote 同事务写 fish.outbound + outbox 并立即冲刷，停机由 drawRemoteAbort 中止。
  drawRemote: () => fishConfig().config.drawRemote,
  drawRemoteRun: runDrawRemote,
  drawRemoteSignal: drawRemoteAbort.signal,
  deliverDrawRemote: async (conversationId, payloads) => {
    if (drawRemoteAbort.signal.aborted) return;
    for (const payload of payloads) {
      if (drawRemoteAbort.signal.aborted) return;
      await fish.enqueue(conversationId, payload, { recordTranscript: true });
    }
    if (!drawRemoteAbort.signal.aborted) await drainLoop();
  },
  // config 工具写回 models 角色表用同一份文件
  modelsPath: modelSelection.main.configSource,
  // config 工具判定「主人私聊轮」用：与 chatKeyFor 同源（两种历史键写法都认）
  chatKeyOf: (conversationId) => chatKeyFor(conversationId),
  selfOf: (conversationId) => {
    const mapping = mappingKeys.get(String(conversationId)) ?? chatKeyFor(conversationId) ?? "";
    const persona = personaOf(mapping);
    return {
      nickname: persona === DEFAULT_PERSONA_NAME ? "Elysia" : persona,
      userId: onebot.selfId > 0 ? String(onebot.selfId) : "",
    };
  },
  comfyUrl: process.env.COMFYUI_URL,
  master: config.master,
  // 定时任务底座：fish.reminder durable task（pi-durable 的 sleepUntil 定时唤醒，
  // 到点往本会话注入一轮）。宿主回调懒取：messages/drain 都在 openFish 之后才可用。
  reminderTask: makeReminderTask({
    messages: () => fish.prompts.messages,
    drain: async () => {
      await drainLoop();
    },
    log: (message) => console.log(message),
  }),
  // 主模型直读图的事实（每轮现算）：look 机械锁死 / meme_import 结果附图都以它为准
  inlineVisionOn: () => inlineVisionOn(),
  triggerOf: (roundId) => triggerOf.get(String(roundId)),
  downloadVideo: (conversationId, roundId, ref, directory, signal) => {
    if (!onebot.videos) throw new Error("video_ref_denied");
    return onebot.videos.download(conversationId, roundId, ref, directory, (source, group, abort) => onebot.videoUrl(source, group, abort), signal);
  },
  silentOf: (roundId) => triggerOf.get(String(roundId))?.kind === "news",
  newsPrepare: (input) => prepareNewsFromTool(input),
  // 搭话模式（2026-11-06 合并）：GROUPS 群全部 free（保留「自由活动群」段）、
  // legacy（私聊 / worker / 群外会话）裁掉；判定与自检脚本共用 engageModeOf
  engagementOf: (chatKey: string) => engageModeOf(chatKey, config.groups),
  // 出口计数：say_* 的 execute 进入即回调；未登记的轮（收图轮）直接忽略，不留孤儿计数
  onSayCall: (roundId) => {
    const key = String(roundId);
    const count = sayCalled.get(key);
    if (count !== undefined) sayCalled.set(key, count + 1);
  },
  // 重耗时工具（video/draw〔含管线变体 draw_fast/draw_interaction〕/qwen_draw/meme_import/meme_add/restart）execute 入口的机械提示：
  // 本轮第一次调用时经 outbox 唯一出口发一条拟人文案（prompt/messages.md 的 working_*），
  // 幂等键 working:<tool>:<submissionId> 防崩溃重放；拿不到轮标识或会话映射就不发、不报错。
  // restart 返回 Promise：工具会 await 它，保证提示在进程退出前入队并冲一次 outbox。
  onLongWork: (tool, submissionId) => {
    const round = submissionId === undefined || submissionId === null ? "" : String(submissionId);
    const conv = round === "" ? undefined : roundConv.get(round);
    const text = workingTextOf(tool);
    if (!round || conv === undefined || !text) return;
    // 回执只给正在等的人：自由交流 / 开窗注入 / 自己逛的轮里没人问，冒一句「稍等」像自言自语
    if (!shouldSendWorkingReceipt(triggerOf.get(round)?.kind, tool)) return;
    // 只有 draw 的本地管线变体（draw_fast/draw_interaction）算同一家族：同轮只发一条提示，
    // 幂等键也用家族名，换变体重试不会多发（与旧 working:draw:<round> 键兼容）。
    const family = DRAW_VARIANTS.has(tool) ? "draw" : tool;
    const sentTools = workingSent.get(round);
    if (sentTools?.has(family)) return; // 同轮同工具家族只发一次
    if (sentTools) sentTools.add(family);
    else workingSent.set(round, new Set([family]));
    // 幂等键：崩溃重放不重复发（key 进 outbox 与 sent.json，宿主侧防重放）
    const payload = {
      items: [text],
      at: Date.now(),
      key: `working:${family}:${round}`,
    };
    if (tool === "restart") {
      // restart：重生窗口内必须先入队再冲一次 outbox；失败只打日志，不阻塞重启
      return (async () => {
        try {
          await fish.enqueue(conv.id, payload);
          await drainLoop();
        } catch (error) {
          console.error("[fish] working send failed", error instanceof Error ? error.message : error);
        }
      })();
    }
    // 其余五个工具 fire-and-forget：入队完成后立即冲一次 outbox，失败只打日志
    void fish.enqueue(conv.id, payload)
      .then(() => drainLoop())
      .catch((error: unknown) => console.error("[fish] working drain failed", error instanceof Error ? error.message : error));
  },
  // draw 阶段进度机械提示（不过模型）：comfy ws 的阶段事件回调，sketch=初采样完成、
  // 进入超分链。与 onLongWork 同款：轮类型闸、同轮同阶段只发一次、
  // 幂等键 stage:draw:<round>:<stage>、入队后立即冲 outbox；失败只打日志不影响出图。
  onDrawStage: (round, stage) => {
    const key = String(round);
    const conv = round === undefined || round === null ? undefined : roundConv.get(key);
    const text = drawStageTextOf(stage);
    if (!key || conv === undefined || !text) return;
    if (!shouldSendWorkingReceipt(triggerOf.get(key)?.kind, "draw")) return;
    const sent = drawStageSent.get(key);
    if (sent?.has(stage)) return;
    if (sent) sent.add(stage);
    else drawStageSent.set(key, new Set([stage]));
    void fish.enqueue(conv.id, { items: [text], at: Date.now(), key: `stage:draw:${key}:${stage}` })
      .then(() => drainLoop())
      .catch((error: unknown) => console.error("[fish] draw stage send failed", error instanceof Error ? error.message : error));
  },
  // draw / qwen_draw 出图已写入 outbox 后的立即冲刷（fire-and-forget）：不再等模型再跑一轮 + onFlush，
  // 图从 ComfyUI 画完到 QQ 看到少等 3–8 秒。发送仍唯一经 fish.drain → emit（两阶段幂等），
  // 失败只打日志不阻塞工具返回；轮末 onFlush 还会再冲一次兜底。
  onOutboundEnqueued: (conversationId) => {
    void drainLoop().catch(() => {});
  },
  // watch 的号码校验：从会话映射回群号，再拉全量成员（不要 limit，要能校验到每个人）
  onWatchChanged: (conversationId, people) => {
    const chatKey = chatKeyFor(conversationId);
    if (!chatKey) return;
    // 整份替换：删掉的人（含已退群、watch remove 掉的）立刻失去主动 @ 权限与打标
    applyWatched(chatKey, people);
  },
  groupMembersOf: async (conversationId) => {
    const chatKey = chatKeyFor(conversationId);
    if (!chatKey || !chatKey.startsWith("qq:group:")) return [];
    const groupId = Number(chatKey.slice("qq:group:".length));
    if (!Number.isFinite(groupId)) return [];
    return onebot.groupMembers(groupId, 10_000);
  },
  bypassOf: (roundId) => bypassOf.get(String(roundId)),
  workspaceRoot: config.workspaceRoot,
  compact: {
    model: mainModel,
    maxTokens: compactTokenLimitOf(fishConfig().config.compact, modelSelection.main.providerId, modelSelection.main.modelId),
    limits: () => ({
      maxTokens: compactTokenLimitOf(fishConfig().config.compact, modelSelection.main.providerId, modelSelection.main.modelId),
    }),
  },
  // outbox 里的消息由 fish.drain() 逐条交给这里；幂等表再加一层保险。
  // 发送链记账（T6，/评 定位）：群文本/图片逐条返回实际 message_id 给 drain 写 fish.sentmap；
  // 部分失败时已成功 id 挂在错误上上抛（OneBotSendFailure 约定），只记成功条目。
  emit: async (conversationId, payload) => {
    // 幂等键去重：崩溃重放、重启确认重复入队都会撞上同一个 key，只真发一次
    if (sentStore.has(payload.key)) return;
    const chatKey = chatKeys.get(String(conversationId));
    if (!chatKey) return;

    const sentIds: (number | string)[] = [];
    const bail = (error: unknown): never => {
      const merged = [...sentIds, ...((error as OneBotSendFailure).sentIds ?? [])];
      if (merged.length > 0 && error instanceof Error) (error as OneBotSendFailure).sentIds = merged;
      throw error;
    };

    if (chatKey.startsWith("qq:group:")) {
      const groupId = Number(chatKey.slice("qq:group:".length));
      // 引用只认本轮绑定的 quoteId：缺失就裸发，绝不回退 lastMessageId——
      // 那会拿后续消息当引用目标，正文与引用错位、整轮答非所问
      const quote = (payload.quote || payload.quoteForce === true)
        ? payload.quoteId
        : undefined;
      const mentions = payload.mentions && payload.mentions.length > 0 ? payload.mentions : undefined;
      // 无字纯图（say_media / say_meme 的出口形态）：文本气泡不发，quote/@ 透传给图片消息
      if (payload.items.length > 0) {
        try {
          sentIds.push(...await onebot.sendGroup(groupId, payload.items, { quote, ...(mentions ? { mentions } : {}) }));
        } catch (error) {
          bail(error);
        }
      }
      if (payload.media) {
        try {
          const imageId = await onebot.sendImageGroup(groupId, resolve(config.mediaRoot, payload.media), {
            // 有文字时 quote/@ 已经在第一条文本上，图片不重复带
            ...(payload.items.length === 0 ? { quote, ...(mentions ? { mentions } : {}) } : {}),
          });
          if (imageId !== undefined) sentIds.push(imageId);
        } catch (error) {
          bail(error);
        }
      }
      if (payload.voice) {
        try {
          await onebot.sendVoiceGroup(groupId, readFileSync(resolve(config.mediaRoot, payload.voice)));
        } catch (error) {
          bail(error);
        }
      }
    } else if (chatKey.startsWith("qq:private:")) {
      const userId = Number(chatKey.slice("qq:private:".length));
      await onebot.sendPrivate(userId, payload.items);
      if (payload.media) await onebot.sendImagePrivate(userId, resolve(config.mediaRoot, payload.media));
      if (payload.voice) {
        await onebot.sendVoicePrivate(userId, readFileSync(resolve(config.mediaRoot, payload.voice)));
      }
    }

    // 记账必须在真的发完之后：先记账后发，发送抛错时这一条就被当成已发，
    // harness 把 outbox 放回 queued 也重试不出来（幂等表先把它拦了）。
    // 紧接着发送就记，不等下面的日志：日志写失败不能让 drain 重发一遍（宁可少一条日志，不要重复发言）。
    // 外部弹药落账挂点（takeAmmoShare / applyAmmoShared / 分享后补货）已随弹药管线停用摘除（T3）。
    sentStore.mark(payload.key);

    // 末条自言标记（决策 24）已下沉到 onebot 层逐条置位（构造参数 onSent）：置位错点
    // 从「整个 emit 完成」改为「每条物理消息实际发送成功」，部分成功也置 true；
    // 幂等重放的早退路径到不了发送层，不会覆盖入站刚清掉的标记。

    for (const text of payload.items) {
      chatlog.append({ at: payload.at, chat: chatKey, from: "fish", text, kind: "out" });
    }
    return sentIds;
  },
  react: async (conversationId, emoji, messageId) => {
    // 轮级绑定：只贴本轮有效目标消息，拿不到目标时明确报错，杜绝静默假成功。
    if (messageId === undefined) {
      throw new Error(fish.prompts.messages["react_no_target"] ?? "no target message");
    }
    await onebot.react(messageId, emoji);
  },
  slangEnabled: () => fishConfig().config.slang.enabled,
  ...(slangStore
    ? {
        slangLookup: (input, signal) => {
          if (slangStopped || !slangStore) {
            throw new Error(fish.prompts.messages["slang_unavailable"] ?? "slang_unavailable");
          }
          return retrieveSlang(slangStore, slangEmbedder, input, { signal });
        },
        onSlangLookupGap: (event) => {
          if (!slangStopped) slangFeedback?.recordLookupGap(event);
        },
        onSearchSuccess: (event) => {
          if (!slangStopped) slangFeedback?.onSearchSuccess(event);
        },
      }
    : {}),
  });

  installNewsJob();

  // 启动装载特别关注名单：锚点行打标与主动 @ 白名单都要用，重启后立刻生效。
  // 放在 boot 里（engage 启动之前），与迁移前的模块加载时点等价。
  const chats = await fish.harness.snapshot(ChatsDoc, ctx);
  for (const [chatKey, conversationId] of Object.entries(chats?.chats ?? {})) {
    const watch = await fish.harness.snapshot(WatchDoc, Number(conversationId) as never, ctx);
    applyWatched(chatKey, watch?.people ?? []);
  }
}

/** 群档案：只在第一次见到这个群时抓一次，之后由 transcript 记着。不采信群名/群主等 OneBot 外部文本。 */
async function profileFor(groupId: number): Promise<GroupProfile | undefined> {
  const info = await onebot.groupInfo(groupId);
  if (!info) return undefined;
  const members = await onebot.groupMembers(groupId);
  return {
    groupId: String(groupId),
    count: info.count || members.length,
    master: config.master,
    members,
  };
}


/** 映射键（chatKey#人格）→ 原始 chatKey：emit 按 Number() 解析群号/QQ 号，带后缀会 NaN。 */
function baseChatKey(key: string): string {
  const at = key.lastIndexOf("#");
  return at > 0 ? key.slice(0, at) : key;
}

/**
 * conversationId → 原始 chatKey。
 * chatKeys 的键历史上两种写法都有（conversationFor 用数字 id，重启装载用字符串），两种都认，
 * 否则主动 @ 与 watch 的成员校验在未重启的会话上会永远拿不到群号。
 */
function chatKeyFor(conversationId: string | number): string | undefined {
  return chatKeys.get(String(conversationId));
}

/**
 * 该群当前人格（conversationFor 与 T13 弹药的记忆 doc key 共用同一份解析）：
 * ChatsDoc 现读，返回原始值与悬空回退后的生效值（回退规则与 group() 同）。
 */
async function personaOfChatKey(chatKey: string): Promise<{ persona: string; effective: string }> {
  const snapshot = await fish.harness.snapshot(ChatsDoc, ctx);
  const persona = snapshot?.personas?.[chatKey] ?? "默认";
  const effective = persona !== "默认" && !fish.personas.includes(persona) ? "默认" : persona;
  return { persona, effective };
}

export async function conversationFor(chatKey: string): Promise<Conversation> {
  // 当前人格：非变更式读取（严禁对 snapshot() 结果赋值）；fish.group 拿原始值（悬空它自己回退）
  const { persona, effective } = await personaOfChatKey(chatKey);
  const mapKey = effective === "默认" ? chatKey : `${chatKey}#${effective}`;
  const existing = conversations.get(mapKey);
  if (existing) return existing;
  const inflightLoad = conversationLoading.get(mapKey);
  if (inflightLoad) return inflightLoad;
  const load = (async () => {
    const groupId = chatKey.startsWith("qq:group:") ? Number(chatKey.slice("qq:group:".length)) : undefined;
    const profile = groupId ? await profileFor(groupId) : undefined;
    const conv = await fish.group(chatKey, profile, persona);
    conversations.set(mapKey, conv);
    // 路由永远用原始 chatKey（剥离 #人格 后缀），否则 emit 解析不出数字 id
    chatKeys.set(String(conv.id), chatKey);
    mappingKeys.set(String(conv.id), mapKey);
    return conv;
  })();
  conversationLoading.set(mapKey, load);
  try {
    return await load;
  } finally {
    if (conversationLoading.get(mapKey) === load) {
      conversationLoading.delete(mapKey);
    }
  }
}

/**
 * 主人 / 指令通道：机械执行并经 outbox 回执，不进 gate、不进模型上下文。
 * 返回机械回复文本；null = 非指令（非主人或非 / 前缀），调用方走原链路。
 * 回执固定落「切换前」的当前人格会话（conversationFor 惰性获取，群没说过话则
 * 惰性建默认会话，属可接受副作用）；切换动作本身绝不预建目标人格会话。
 */
/**
 * 上下文拼装与 10 秒连续发言合并都不在这里：状态机与 withContext 在 src/qq/debounce.ts，
 * 这里只负责把 flush / submit 接上，并做轮级清账与记账。
 */
/**
 * 动图自动收（2026-11-06 裁定：静默收图轮整体退役）：GIF 不再起专门轮次，
 * 改随 ambient 轮（自由拍）进上下文——批内直发图同样参与
 * inline 编号（GIF 抽帧多 block），消息行带双边标记「值得收就用 meme_add
 * 收它，不值得就不收」，收不收由鱼当轮判断；md5 去重仍在 meme_add 入库时兜底。
 */


/** 会话忙（换页 / 收图轮）时：被@的给一句机械回复（同样走 outbox 唯一出口），其余直接等下一轮。 */
async function sendBusyReplies(conv: Conversation, messageIds: readonly (number | string | undefined)[]): Promise<void> {
  const items = [String(fish.prompts.messages["busy_reply"] ?? "[busy]")];
  let queued = false;
  for (const messageId of messageIds) {
    if (messageId === undefined) continue;
    await fish.enqueue(conv.id, {
      items,
      quote: true,
      quoteId: messageId,
      quoteForce: true,
      at: Date.now(),
      key: `busy:${messageId}`, // 幂等键：崩溃重放不重复发
    });
    queued = true;
  }
  if (queued) await drainLoop();
}

/**
 * 提交一轮，等它跑完，再记账与换页。
 *
 * 轮级触发状态统一绑定在 submission 上，不再维护会话级可变引用标志。
 */
export async function submitRound(input: {
  chatKey: string;
  conv: Conversation;
  content: string;
  /** 本轮触发消息：引用目标与主动 @ 的身份闸都只认它；kind = 轮类型（缺省 answer） */
  trigger: {
    messageId?: number | string;
    mentionsBot: boolean;
    userId?: number;
    kind?: RoundKind;
    /** 视频浏览授权（T3）：仅 open 空窗的零新增主动轮携带，随 triggerOf 钉上；
     *  ambient shard 与其它轮不传 = 无授权（T4 的浏览/分享工具只认这两个字段）。 */
    browseWindow?: string;
    browseTopic?: string;
    /** 新闻备料轮身份：run key 与本次尝试序号。 */
    newsRunId?: string;
    newsAttempt?: number;
  };
  /** 本轮是不是在回复别人（回复链要引用） */
  reply: boolean;
  /** bypass 段（画图指令）；只在这一轮可见，轮 settle 即删 */
  bypass?: string;
  /** 记忆：结构化入站 entry（fish.inbound，原始文本）与本轮在场人物（memory scope）。 */
  /** 不传（injection / shard 轮）= 不写 fish.inbound、不压 scope（背景板非对话输入） */
  memory?: { inbound: MemoryInbound; speakers: { subject: string; name: string }[] };
  /** inline 附图（已压缩的 image blocks）：按编号顺序附在唯一 text block 之后，
   * 与文本里的 [图片#N] / [图片#N 压缩图] 标签对齐（压缩与编号在 planRoundImages / planInlineImages 完成） */
  imageBlocks?: ReadonlyArray<{ type: "image"; data: string; mimeType: string }>;
  /** entry kind：缺省 fish.inbound（写结构化数据）；injection / shard 轮传 fish.engage_tick */
  entryKind?: string;
  /** 本轮注入窗口的消息 id（T4 quoteMsgId 合法目标）；随 triggerOf 在 settle 清除 */
  quoteIds?: ReadonlySet<string>;
  /** 宿主结构化附件，绝不从模型可见字符串解析权限。 */
  videoRefs?: readonly string[];
  /** 新闻备料：通用模型错误重试缺省 3，新闻固定 1，由调度器计首次 + 3 次重试。 */
  modelAttempts?: number;
  /** 硬截止 epoch ms；入口、密钥吸收后与每次真实提交前都复查。 */
  deadline?: number;
}): Promise<SettledSubmissionRecord["status"]> {
  const { chatKey, conv, trigger } = input;
  const roundKind: RoundKind = trigger.kind ?? "answer";
  assertNewsAdmission(chatKey, conv, trigger);
  if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();
  // 在途登记要在任何 await 之前（busy 检查与提交之间不开窗口）：仅 next 登记对称登记/释放
  const trackInFlight = engageNextOf(chatKey);
  let inFlightRegistered = false;
  if (trackInFlight) {
    inFlight.register(conv.id, roundKind);
    inFlightRegistered = true;
  }
  const releaseTrackedInFlight = (): void => {
    if (!inFlightRegistered) return;
    inFlightRegistered = false;
    inFlight.release(conv.id, roundKind);
  };
  try {
  await absorbSecrets(conv);
  assertNewsAdmission(chatKey, conv, trigger);
  if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();

  let content = input.content;
  // 语音不再有机械提示（2026-11-14 主人裁定）：只有对方明确要求时才用 say_voice，
  // 不再概率追加「必须使用 say_voice」任务行。用不用完全由模型按 TOOL.md 自己判断。

  // inline 附图：flushBurst 的 planRoundImages 已完成选图、压缩与编号（失败的跳过、
  // 不占编号）；content = 一个 text block，压缩 image blocks 按编号顺序在后（decisions §5.4）
  const imageBlocks = [...(input.imageBlocks ?? [])];
  const submitContent = submitContentOf(content, imageBlocks);

  // 动态记忆召回（[记忆参考]）由宿主在拼 content 时经 fish.recallMemoryHint 现算并附尾；
  // submitRound 只负责把 input.memory 原样落进 fish.inbound entry（抽取与摘要的数据源）
  const entryKind = input.entryKind ?? MEMORY_INBOUND_KIND;
  let settled: SettledSubmissionRecord;
  // 轮内自愈：模型错误（如内容拦截 1301）时自动重试，第三次尝试前强制换页——
  // 摘要同源失败会走机械降级把可能的中毒内容清出活跃页，一次输入就能自愈，不依赖用户重发
  const MAX_MODEL_ATTEMPTS = input.modelAttempts ?? 3;
  // 跑单次提交并回收轮级状态；返回结算结果、本轮出口次数与已触发的重耗时工具集合，
  // 供下方模型错误重试（支持 continue 复用已有输入）与 answer 轮零出口补跑复用。
  const runSubmission = async (
    mode: "input" | "continue",
    payloadContent: typeof submitContent,
    recordEntry: boolean,
  ): Promise<{ result: SettledSubmissionRecord; sayCount: number; workingTools: ReadonlySet<string> }> => {
    const submission = mode === "continue"
      ? await conv.submit({ type: "continue" }, ctx)
      : await conv.submit(
          {
            type: "input",
            content: payloadContent,
            entry: recordEntry
              ? (input.memory !== undefined ? { kind: entryKind, data: input.memory.inbound } : { kind: entryKind })
              : undefined,
          },
          ctx,
        );
    const subId = String(submission.id);
    if (chatKey.startsWith("qq:group:")) {
      try { onebot.videos?.bind(String(conv.id), subId, chatKey, input.videoRefs ?? []); }
      catch { console.warn("[鱼缸] 视频轮级授权登记失败", chatKey); }
    }
    triggerOf.set(subId, {
      messageId: trigger.messageId,
      mentionsBot: trigger.mentionsBot,
      ...(input.reply ? { reply: true } : {}),
      userId: trigger.userId,
      kind: roundKind,
      ...(input.quoteIds !== undefined && input.quoteIds.size > 0 ? { quoteIds: input.quoteIds } : {}),
      // 视频浏览授权（T3）：只随零新增主动轮钉上（宿主记账；bili_search 不再消费 browseTopic）
      ...(trigger.browseWindow !== undefined ? { browseWindow: trigger.browseWindow } : {}),
      ...(trigger.browseTopic !== undefined ? { browseTopic: trigger.browseTopic } : {}),
      ...(trigger.newsRunId !== undefined ? { newsRunId: trigger.newsRunId } : {}),
      ...(trigger.newsAttempt !== undefined ? { newsAttempt: trigger.newsAttempt } : {}),
    });
    // 重耗时工具的机械提示要落回本轮会话：登记轮的会话，settle 的 finally 里删
    roundConv.set(subId, conv);
    if (input.bypass !== undefined) {
      // 三条提交路径可能传 string（旧形态）或对象（含 stash/pstash/nstash），统一归一
      const bp = typeof input.bypass === "string" ? { stash: input.bypass } : input.bypass;
      bypassOf.set(subId, { bypass: bp.stash || undefined, pbypass: bp.pstash, nbypass: bp.nstash });
    }
    // 零出口轮观测：本轮出口计数清零登记，与 triggerOf 同生命周期（见下方 finally）
    sayCalled.set(subId, 0);

    // 成功、失败、抛错都要把这一轮的绑定清掉
    try {
      const result = await submission.wait(ctx);
      const sayCount = sayCalled.get(subId) ?? 0;
      const workingTools = new Set(workingSent.get(subId) ?? []);
      return { result, sayCount, workingTools };
    } finally {
      triggerOf.delete(subId);
      onebot.videos?.clear(subId);
      // viewed 登记只活本轮（T3/T4）：done、没答上来、wait 抛错都整份清掉，
      // browse 轮的「实际看过」授权不跨轮残留
      clearViewedVideos(subId);
      // 本轮「见过的链接」白名单同一生命周期：出口侧只认本轮工具结果里的 URL，
      // 轮末整份清掉，跨轮不残留（不把上一轮的链接变成下一轮的通行证）
      clearSeenLinks(subId);
      bypassOf.delete(subId);
      // 导入清单只属于这一轮：成功、失败、抛错都在这里清掉
      clearMemeImportRound(subId);
      // 出口计数同样只活这一轮：done、没答上来、wait 抛错都不残留。
      // 沉默递进（旧 T8 nudge）已停用且兼容源码随 2026-11-06 合并删除；
      // sayCalled 仍只作本轮出口额度计数。
      sayCalled.delete(subId);
      // 机械提示的会话映射与轮内去重集合同样只活这一轮
      roundConv.delete(subId);
      workingSent.delete(subId);
      drawStageSent.delete(subId);
    }
  };
  let totalSayCount = 0;
  let lastWorkingTools: ReadonlySet<string> = new Set();
  const placedImageEntries: EntryId[] = [];
  let lastPlacedEntryId: EntryId | undefined;
  try {
    for (let attempt = 1; ; attempt++) {
      assertNewsAdmission(chatKey, conv, trigger);
      if (input.deadline !== undefined && Date.now() >= input.deadline) throw new NewsDeadlineError();
      if (roundKind !== "news" && attempt === MAX_MODEL_ATTEMPTS && MAX_MODEL_ATTEMPTS > 1) {
        const cleared = await compactWithGuard(conv, true, chatKey);
        if (cleared.compacted) {
          lastPlacedEntryId = undefined;
          console.log(`[鱼缸] ${chatKey} 换页 ${cleared.entries}条/${cleared.chars}字/${cleared.tokens ?? "-"}tok ·强制`);
        }
      }
      // 触发消息绑在 submission 上：轮在跑时新消息进来也不会把引用目标顶掉（否则回复会串到别人的消息上）。
      // entry 是记忆的唯一原始输入：chatKey / QQ / 昵称 / 原话，不带任何宿主文案；
      // 重试前实时核实上次落盘 entry 仍在当前活跃页（防外部 /压缩 或并发换页导致 continue 误答 handoff），
      // 在页内优先走 continue 复用已有输入、避免带图消息重复落盘；否则走 input。
      const stillOnPage = attempt > 1 && await canContinueOnEntry(conv, lastPlacedEntryId, ctx);
      const mode = attempt === 1 ? "input" : retrySubmissionMode(stillOnPage);
      let run: { result: SettledSubmissionRecord; sayCount: number; workingTools: ReadonlySet<string> };
      if (mode === "continue") {
        try {
          run = await runSubmission("continue", submitContent, false);
          if (shouldFallbackContinueToInput(run.result)) {
            run = await runSubmission("input", submitContent, false);
          }
        } catch (err) {
          if (err instanceof ConversationBusy) {
            run = await runSubmission("input", submitContent, false);
          } else {
            throw err;
          }
        }
      } else {
        run = await runSubmission("input", submitContent, attempt === 1);
      }
      settled = run.result;
      if (settled.entry !== undefined) {
        lastPlacedEntryId = settled.entry;
        if (imageBlocks.length > 0) placedImageEntries.push(settled.entry);
      }
      totalSayCount += run.sayCount;
      lastWorkingTools = run.workingTools;
      // 模型错误、未开口且还有重试余量：轮内重试（第三次前已强制换页）；已通过 say_* 开口入队则绝不重投
      const reason = (settled as { reason?: string }).reason;
      if (!shouldRetryRoundAttempt({ status: settled.status, reason, attempt, maxAttempts: MAX_MODEL_ATTEMPTS, sayCount: totalSayCount })) break;
      console.log(`[鱼缸] ${chatKey} 模型错误，轮内重试 ${attempt}/${MAX_MODEL_ATTEMPTS - 1}`);
    }
    // 必答轮（@ / 私聊）零出口自愈：模型正常结束却没调任何 say_*（且非机械直发画图/重启）时，
    // 绝不把裸文本兜底发出去，而是纯追加一条宿主提醒补跑最多 1 次（保持前缀缓存命中）。
    // ambient（自由拍）/ injection / news 轮零出口合法，不触发补跑。
    if (shouldNudgeZeroEgress({
      roundKind,
      status: settled.status,
      sayCount: totalSayCount,
      workingTools: lastWorkingTools,
      alreadyNudged: false,
    })) {
      const nudgeText = fish.prompts.messages["zero_egress_nudge"];
      if (nudgeText) {
        console.log(`[鱼缸] ${chatKey} 零出口轮：模型没调 say_*，提醒补跑 1 次`);
        const nudgeRun = await runSubmission("input", submitContentOf(nudgeText, []), false);
        settled = nudgeRun.result;
        totalSayCount += nudgeRun.sayCount;
        if (settled.status === "done") {
          if (nudgeRun.sayCount === 0) console.log(`[鱼缸] ${chatKey} 零出口轮：提醒补跑后仍未调 say_*`);
          else console.log(`[鱼缸] ${chatKey} 零出口轮补跑成功（say=${nudgeRun.sayCount}）`);
        }
      } else {
        console.log(`[鱼缸] ${chatKey} 零出口轮：模型没调 say_*`);
      }
    }
  } finally {
    // 当轮结算立刻剥离本轮落盘的 image block（不动更早历史以保前缀缓存；忙态入队不阻塞）
    if (placedImageEntries.length > 0) {
      try {
        await stripRoundImages(conv, placedImageEntries, ctx);
      } catch (stripError) {
        console.warn("[鱼缸] 剥离本轮历史图片失败", chatKey, stripError instanceof Error ? stripError.message : stripError);
      }
    }
    // 在途登记对称释放（仅 next 登记过）；ambient/injection 清零时唤醒等待的 @ 轮
    releaseTrackedInFlight();
  }
  if (settled.status !== "done") {
    const why = [settled.status, (settled as { reason?: string }).reason, (settled as { detail?: string }).detail]
      .filter(Boolean)
      .join(" · ");
    if (totalSayCount > 0) {
      console.warn(`[鱼缸] ${chatKey} 这一轮已开口（say=${totalSayCount}），收尾模型异常不再重试：${why}`);
      if (roundKind !== "news") await drainLoop();
    } else {
      console.error(`[鱼缸] ${chatKey} 这一轮没答上来：${why}`);
    }
    // 新闻备料失败不压缩：它不携带群对话，且换页会越过备料硬截止。
    if (roundKind === "news") return settled.status;
    // 轮内重试与强制换页都试过仍失败：再尝试一次常规自动换页（阈值满足时），保持既有行为
    const compacted = await compactWithGuard(conv, false, chatKey);
    if (compacted.compacted) {
      console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
    } else {
      console.log(`[鱼缸] ${chatKey} 失败轮换页未执行：${compacted.reason ?? "skipped"} entries=${compacted.entries ?? "-"} chars=${compacted.chars ?? "-"} tokens=${compacted.tokens ?? "-"}`);
    }
    return settled.status;
  }

  await drainLoop();

  // 记账：pi-durable 的 pi.usage 是累计值，这里取差落盘；基线按会话维度记，
  // 人格切换换了 conversation 后累计值回落不再被钳零丢账
  const spent = await fish.harness.snapshot(UsageDoc, conv.id, ctx);
  const delta = usage.append(chatKey, sumUsage(spent), Date.now(), String(conv.id));
  if (delta) {
    console.log(`[鱼缸] ${chatKey} +${delta.total} tokens / ${delta.cost}`);
  }

  if (roundKind === "news") return settled.status;
  const compacted = await compactWithGuard(conv, false, chatKey);
  if (compacted.compacted) {
    console.log(`[鱼缸] ${chatKey} 换页 ${compacted.entries}条/${compacted.chars}字/${compacted.tokens ?? "-"}tok`);
  }
  return settled.status;
  } finally {
    // absorbSecrets、准入复查或轮后处理任一处提前抛出，都不能把会话永久留在 busy。
    releaseTrackedInFlight();
  }
}

/**
 * 换页的统一守卫：手动 `/压缩`、轮后自动换页共用，静默收图轮在跑时直接跳过
 * （那一轮正在用这个会话，换页会把它吃掉；计账不受影响，下一轮再压）。
 * 换页期间把 id 记进 compacting，flushBurst / 私聊据此回忙碌语而不是提交。
 * 摘要失败降级机械换页成功时在这里打告警（文案在 prompt/messages.md，不打印内容）。
 */
async function compactWithGuard(conv: Conversation, force = false, chatKey = ""): Promise<CompactResult> {
  return compactQueue.enqueue(conv.id, force, async () => {
    const result = await fish.compact(conv, force);
    if (result.fallback) {
      const tpl = fish.prompts.messages["compact_fallback_log"] ?? "";
      const reason = result.detail ?? "";
      console.error(`[鱼缸] ${tpl ? renderTemplate(tpl, { chatKey, reason }) : `换页摘要失败 ${reason}`}`);
    }
    return result;
  });
}

/** @ 轮遇在途 ambient（shard）/ injection 轮的排队上限：超时转 busy_reply，不静默丢。 */
const ANSWER_WAIT_MS = 60_000;

async function sendNewsPreparingReplies(conv: Conversation, messages: readonly BurstMessage[]): Promise<void> {
  let queued = false;
  for (const message of messages) {
    if (!message.mentionsBot || message.messageId === undefined) continue;
    await fish.enqueue(conv.id, {
      items: [fish.prompts.messages["news_preparing_reply"] ?? "news_preparing_reply"],
      quote: true,
      quoteId: message.messageId,
      quoteForce: true,
      at: Date.now(),
      key: `news-preparing:${localDay(Date.now())}:${message.messageId}`,
    });
    queued = true;
  }
  if (queued) await drainLoop();
}

function recycleNewsNonMentions(chatKey: string, messages: readonly BurstMessage[]): void {
  for (const message of messages) {
    if (message.mentionsBot) continue;
    engageNext.collectShard(chatKey, {
      userId: message.userId,
      nickname: message.nickname,
      text: message.text,
      at: message.at,
      ...(message.arrivalSeq !== undefined ? { arrivalSeq: message.arrivalSeq } : {}),
      ...(message.messageId !== undefined ? { messageId: message.messageId } : {}),
      ...(message.mediaOnly !== undefined ? { mediaOnly: message.mediaOnly } : {}),
      ...(message.payload !== undefined ? { payload: message.payload } : {}),
      replyIds: message.replyIds,
      ...(message.quoted !== undefined ? { quoted: message.quoted } : {}),
      ...(message.videoRefs?.length ? { videoRefs: message.videoRefs } : {}),
      ...(message.mentionTargets !== undefined ? { mentionTargets: message.mentionTargets } : {}),
    });
  }
}

async function holdBurstForNews(burst: PendingBurst, conv: Conversation): Promise<void> {
  const { mentions, nonMentions } = splitNewsBurst(burst.messages);
  await sendNewsPreparingReplies(conv, mentions);
  recycleNewsNonMentions(burst.chatKey, nonMentions);
  console.log(`[鱼缸] ${burst.chatKey} 新闻冻结回收待定组 ${burst.messages.length}`);
}

/**
 * 10 秒静默到期：整组一起进模型。
 *
 * 锚点 = 这一组按收到顺序最后一条（A-B-A 里 B 只出现在背景，不可能顶掉 A）；整组里任意一条 @鱼
 * 就整组必答；引用只看锚点。会话忙分两级：换页 / 收图轮沿用既有语义（丢组 + 被@回忙碌语）；
 * 在途 ambient/injection 轮则分级——@ 轮（必答）排队等待 ≤60s（超时转忙碌语，
 * 消息不丢），非必答组静默丢弃（沿用环境轮遇忙即弃）。私聊不经这里，无在途登记。
 */
export async function flushBurst(burst: PendingBurst): Promise<void> {
  const anchor = burst.anchor;
  // 本组的必答标记直接读取 PendingBurst.mustAnswer，不外置易竞态 Map
  const mustAnswer = burst.mustAnswer;
  // 会话/人格只认首次 push 那一份：10 秒窗口里主人 /切换人格 也改不了这一组的落点
  const conv = (burst.binding as Conversation | undefined) ?? (await conversationFor(anchor.chatKey));

  if (newsFreezes.has(anchor.chatKey)) {
    await holdBurstForNews(burst, conv);
    return;
  }

  // 换页 / 收图轮进行中：不再受理新提交（根治换页竞态把活跃轮吃掉的问题）
  if (compactQueue.isCompacting(conv.id)) {
    console.log(`[鱼缸] ${anchor.chatKey} 会话忙，丢弃待定组 ${burst.messages.length}`);
    await sendBusyReplies(conv, burst.messages.filter((m) => m.mentionsBot).map((m) => m.messageId));
    return;
  }

  // next：在途 ambient（shard）/ injection 轮——@ 轮排队等待，非必答组静默丢弃
  if (hasAmbientInFlight(conv.id)) {
    if (!mustAnswer) {
      console.log(`[鱼缸] ${anchor.chatKey} 在途环境轮，丢弃待定组 ${burst.messages.length}`);
      return;
    }
    console.log(`[鱼缸] ${anchor.chatKey} 在途环境轮，@ 轮排队等待`);
    const cleared = await waitAmbientClear(conv.id, ANSWER_WAIT_MS);
    if (!cleared || compactQueue.isCompacting(conv.id) || hasAmbientInFlight(conv.id)) {
      console.log(`[鱼缸] ${anchor.chatKey} @ 轮等待未清，转忙碌语`);
      await sendBusyReplies(conv, burst.messages.filter((m) => m.mentionsBot).map((m) => m.messageId));
      return;
    }
  }

  if (newsFreezes.has(anchor.chatKey)) {
    await holdBurstForNews(burst, conv);
    return;
  }

  // 过忙检查通过后立即占位 inFlight，覆盖异步 planRoundImages 与合集补展开窗口
  const preTrack = engageNextOf(anchor.chatKey);
  let preRegistered = false;
  if (preTrack) {
    inFlight.register(conv.id, "answer");
    preRegistered = true;
  }
  try {
    // 图片输入（decisions §5.4）：inline 模式把本轮图与即将注入的未读背景图（先发图再 @鱼）
    // 统一换成 [图片#N] 编号 + 末尾压缩图标签与 image block；fallback 保留 [图片 inbound/…] 并提示 look。
    const engageSettings = engageSettingsOf(fishConfig().config, anchor.chatKey);
    const recentBucket = recent.get(anchor.chatKey) ?? [];
    const senderHistory = recentBySender.get(senderHistoryKey(anchor.chatKey, anchor.userId));
    const seenSeq = seenSeqOf(conv.id);
    const background = selectBackgroundMessages(anchor, recentBucket, burst.messages, {
      backgroundLimit: engageSettings.answerContextSize,
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
    });
    const plan = await planRoundImages(
      anchor,
      burst.messages,
      config.mediaRoot,
      inlineVisionOn(),
      fish.prompts.messages,
      undefined,
      undefined,
      background,
    );
    const roundContext = withContext(anchor, recentBucket, plan.messages, {
      master: config.master,
      messages: fish.prompts.messages,
      // @（answer）轮背景（2026-11-06 合并）：engage.answerContextSize 不设 = 全量未读
      //（补到 lastmsg flag，recent 30 条是天然上限）；设了 = 取最近 N 条再剔已读（热加载）；
      // byGroup 按群覆盖命中优先。[主人]/[特别关注] 标签由渲染器逐行机械打（master 优先互斥）
      backgroundLimit: engageSettings.answerContextSize,
      // @ 发起者本人最近 N 条历史（engage.answerSenderHistorySize，0/不设 = 关闭）：不受
      // answerContextSize 截断，但同受 seenSeq 过滤，与群背景去重后按真实到达顺序合并
      senderHistoryLimit: engageSettings.answerSenderHistorySize,
      senderHistory,
      seenSeq,
      // inline 编号表：背景消息与引用原文里的图都跟 [图片#N] 对齐
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      watched: (userId) => watchedByChat.get(baseChatKey(anchor.chatKey))?.has(String(userId)) === true,
    });
    // @ 鱼 + 文字里提到合集/转发：把这个群最近一条没展开的合集拉出来（10 分钟内有效）。
    // 场景：先发合集（不 @，被闸丢弃）→ 再 @ 问「上面那个能看吗」。补展开没有可确认
    // 的来源消息 ID，不伪造 [来自m:id]；子图不落盘（ref 为空），统一换回 [图片 未展开]。
    let recentForward: ForwardAttachment | undefined;
    if (burst.messages.some((m) => m.mentionsBot && /合集|转发/.test(m.text))) {
      const pending = onebot.recentForward(anchor.chatKey, 10 * 60_000);
      if (pending) {
        const expanded = await onebot.expandForwardAttachmentById(pending, anchor);
        if (expanded) {
          // 拉取失败/空合集也要可见：renderForwardAttachment 对空 children 渲染读取失败标记，不伪造条数
          recentForward = rewriteRoundForwardImages(expanded, plan.numbers, plan.gifFrames, fish.prompts.messages);
          console.log(`[鱼缸] ${anchor.chatKey} 补展开最近合集`);
        }
      }
    }

    // 整组里最近一条非空 bypass 段：指令后面又跟了两句普通闲聊时，只取最后一条会让 draw 静默失效
    const payload = lastPayload(burst.messages);
    // 记忆的原始输入与在场人物：entry 只存卡片渲染 / bypass 剥离之前的群友原话，
    // scope 带锚点 + 背景里最近发言的人（昵称经 nameToQq 映射回 QQ）
    const bucket = recent.get(anchor.chatKey) ?? [];
    const memoryInbound: MemoryInbound = {
      chatKey: anchor.chatKey,
      userId: String(anchor.userId),
      nickname: anchor.nickname,
      text: rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text),
    };
    const speakers = [{ subject: `qq:${anchor.userId}`, name: anchor.nickname }];
    for (const name of bucket.slice(-4).map((m) => m.nickname)) {
      const qq = nameToQq.get(anchor.chatKey)?.get(name);
      if (qq && !speakers.some((s) => s.subject === `qq:${qq}`)) speakers.push({ subject: `qq:${qq}`, name });
    }
    // 轮内动态记忆召回：聚合整批消息原话与引用原文（尾部 800 码点）现算（只读），作为 [记忆参考] 尾段附在 content 末尾
    const recallText = buildRecallQueryText(
      burst.messages.flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text]),
    ) || memoryInbound.text;
    const memoryHint = await fish.recallMemoryHint(conv.id, { speakers, text: recallText });
    const content = assembleRoundContent(roundContext.content, {
      ...(recentForward ? { recentForward } : {}),
      tags: plan.tags,
      slangHint: slangPreMatchHint(burst.messages.flatMap((m) => [m.text, m.quoted?.text])),
      ...(memoryHint ? { memoryHint } : {}),
      lookHint: plan.lookHint,
    }, fish.prompts.messages);

    await submitRound({
      chatKey: anchor.chatKey,
      conv,
      content,
      // 引用锚点与主动 @ 的身份闸都只认锚点；但整组里任意一条 @鱼，整组都必答。
      // burst 轮（@）一律 answer；open 态的非 @ 消息走 shard（ambient），不经这里
      trigger: { messageId: anchor.messageId, mentionsBot: burst.mustAnswer, userId: anchor.userId, kind: "answer" },
      reply: burst.quoteFromReply,
      quoteIds: quoteIdsOf(roundContext.seen),
      videoRefs: roundContext.seen.flatMap((line) => line.videoRefs ?? []),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
      memory: { inbound: memoryInbound, speakers },
    });
    // 唤醒轮 flag 无条件推满（主人裁定 2026-11-06，不受背景配置影响）：推进到 recent 末条
    //（最新消息），被背景截断跳过的未读视为已读丢弃。收集器里的消息随后由
    // submitShardRound 的 fresh 过滤剔掉，不会重复注入。
    const latest = recent.get(anchor.chatKey) ?? [];
    advanceSeenSeq(conv.id, maxArrivalSeq([...burst.messages, ...latest]));
  } catch (error) {
    if (!(error instanceof NewsFrozenError)) throw error;
    await holdBurstForNews(burst, conv);
  } finally {
    if (preRegistered) inFlight.release(conv.id, "answer");
  }
}

// ── 携话 next 的注入轮（injection / ambient shard，T3）─────────────────────

/**
 * 零新增主动轮的提交（自由群空拍门开时由 engage-next 回调）。
 * decisions §5.6 固定模板四段逐字拼装，不预选具体视频、不注入编号、不附加元说明；
 * 走 injection 管线（fish.engage_tick、非必答、无 quoteIds），
 * browseWindow/browseTopic 钉上 trigger（浏览与分享授权的唯一来源）。
 * 遇忙放弃（宁少勿答，不重试不补发）。
 */
async function submitBrowseOpportunity(chatKey: string, gate: { windowId: string; topic: string }): Promise<void> {
  const conv = await conversationFor(chatKey);
  if (conversationBusy(conv.id)) {
    console.log(`[鱼缸] ${chatKey} 主动轮放弃（忙）`);
    return;
  }
  const content = renderBrowseOpportunity(fish.prompts.messages);
  console.log(`[鱼缸] ${chatKey} 主动轮提交（browse 门开）`);
  await submitRound({
    chatKey,
    conv,
    content,
    trigger: { mentionsBot: false, kind: "injection", browseWindow: gate.windowId, browseTopic: gate.topic },
    reply: false,
    entryKind: MEMORY_ENGAGE_KIND,
  });
}

/**
 * 自由拍轮（ambient）：每 engage.freeSeconds 一拍，把这一拍收集的全部发送者
 * 消息合成一轮。输入是标准群消息列表（decisions §5.5），按真实接收顺序渲染。非必答：零出口
 * 合法、无强制引用；已读去重后注入、注入后推进标记；quoteIds = 本轮拍
 * 消息集。拍轮不携带 browseWindow/browseTopic——ambient 无浏览授权。
 * 提交前会话又忙（状态机检查后的竞态）就放回收集器并入下一拍（绝不丢、绝不并发提交）。
 */
async function submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<void> {
  if (items.length === 0) return;
  const conv = await conversationFor(chatKey);
  if (conversationBusy(conv.id)) {
    const held = items.every((item) => engageNext.collectShard(chatKey, item));
    if (held) console.log(`[鱼缸] ${chatKey} shard 在途退避，并入下一拍`);
    else console.log(`[鱼缸] ${chatKey} shard 退避失败（已关窗），丢弃`);
    return;
  }
  const preTrack = engageNextOf(chatKey);
  let preRegistered = false;
  if (preTrack) {
    inFlight.register(conv.id, "ambient");
    preRegistered = true;
  }
  try {
    const fresh = items.filter((m) => m.arrivalSeq === undefined || m.arrivalSeq > seenSeqOf(conv.id));
    if (fresh.length === 0) return;
    // 批内图统一 inline（2026-11-06）：直发图与引用图都参与编号（vision==main 时
    // base64 直读；GIF 抽帧多 block）。直发 GIF 在行尾加双边标记——收不收当场判断
    //（静默收图轮已退役，ambient 轮就是收录现场）。
    const inline = inlineVisionOn();
    const refs: string[] = [];
    const seenRefs = new Set<string>();
    const pushRef = (ref: string): void => {
      if (ref && !seenRefs.has(ref)) {
        seenRefs.add(ref);
        refs.push(ref);
      }
    };
    for (const item of fresh) {
      for (const match of item.text.matchAll(IMAGE_REF_PATTERN)) pushRef(match[1] ?? "");
      for (const ref of item.quoted?.images ?? []) pushRef(ref);
    }
    const imagePlan = await planInlineImages(refs, config.mediaRoot, inline, fish.prompts.messages, undefined, undefined, {
      maxImages: SHARD_INLINE_IMAGE_MAX,
      maxGifFrames: SHARD_GIF_MAX_FRAMES,
    });
    // 直发行文本换编（含 GIF 的双边标记）；fallback 模式不换，保留 inbound 路径 + look 提示。
    // 双边收录标记只在 gifAutoCollect 开着时附（关着 = 动图也要主人点头，不引导当场收）
    const collectHint = fishConfig().config.gifAutoCollect ? (fish.prompts.messages["image_gif_collect_hint"] ?? "") : "";
    const renderFresh = inline
      ? fresh.map((item) => {
        let text = item.text;
        for (const [ref, n] of imagePlan.numbers) {
          const frames = imagePlan.gifFrames.get(ref);
          let tag: string;
          if (frames !== undefined) {
            tag = gifTagOf(n, ref, frames, fish.prompts.messages);
            // 双边标记（主人裁定 2026-11-06：两边都说，避免一边倒地鼓励收图）
            if (collectHint.length > 0) tag = `${tag}${collectHint}`;
          } else {
            tag = imageTagOf(n, ref, fish.prompts.messages);
          }
          text = text.split(`[图片 ${ref}]`).join(tag);
        }
        return { ...item, text };
      })
      : fresh;
    const list = renderOpenMessageList(renderFresh, fish.prompts.messages,
      (userId) => Boolean(config.master && String(userId) === config.master),
      (userId) => watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
    );
    // 批内回复关系（2026-11-05）：列表里渲染 [回复了m:id]，被引原文按 @ 轮同款附在列表后
    const quoted = renderOpenQuotedText(fresh, fish.prompts.messages, imagePlan.numbers, imagePlan.gifFrames);
    const sections = [list];
    if (quoted.length > 0) sections.push(quoted);
    if (imagePlan.tags.length > 0) sections.push(imagePlan.tags.join("\n"));
    // 热梗预匹配用换编前的原文（词面不受图片标签影响），只收本拍新消息与引用原文
    const slangHint = slangPreMatchHint(fresh.flatMap((item) => [item.text, item.quoted?.text]));
    if (slangHint !== undefined) sections.push(slangHint);
    // 自由拍长期记忆动态召回（ambient 紧凑模式：仅召回 lore/cards/提及人物，不重复贴在场画像，预算 350 字）
    const shardScope = buildShardRecallScope(fresh, memoryTextOf);
    const memoryHint = await fish.recallMemoryHint(conv.id, shardScope, { mode: "ambient" });
    if (memoryHint !== undefined) sections.push(memoryHint);
    if (!inline && imagePlan.numbers.size < refs.length) {
      // fallback 模式有没编上号的图才提示 look；inline 模式 look 已锁死，不提示
      sections.push(fish.prompts.messages["image_look_hint"] ?? "");
    }
    const content = sections.filter((s) => s.length > 0).join("\n\n");
    // 整拍里最近一条非空 bypass 段（整组语义：指令后面跟闲聊不丢指令）
    let payload: string | undefined;
    for (let index = fresh.length - 1; index >= 0; index--) {
      const stash = (fresh[index] as EngageShardItem).payload;
      if (stash !== undefined && stash.length > 0) {
        payload = stash;
        break;
      }
    }
    await submitRound({
      chatKey,
      conv,
      content,
      trigger: { mentionsBot: false, kind: "ambient" },
      reply: false,
      entryKind: MEMORY_ENGAGE_KIND,
      quoteIds: quoteIdsOf(fresh),
      videoRefs: fresh.flatMap((line) => line.videoRefs ?? []),
      ...(payload !== undefined ? { bypass: payload } : {}),
      ...(imagePlan.blocks.length > 0 ? { imageBlocks: imagePlan.blocks } : {}),
    });
    // 唤醒轮 flag 无条件推满（主人裁定 2026-11-06）：推进到 recent 末条，与 answer 轮同规则。
    // 自主轮（browse）/ remind / news 不注入群消息，不推进——推了只会把没给模型看的标成已读。
    const latestItems = recent.get(chatKey) ?? [];
    advanceSeenSeq(conv.id, maxArrivalSeq([...fresh, ...latestItems]));
  } finally {
    if (preRegistered) inFlight.release(conv.id, "ambient");
  }
}
/**
 * 公共批准的前置步（AI 脱敏）：私聊 `/记忆 同意 <id> 公共` 在 applyPatch 之前，把待审
 * patch 的文本字段（facts/lore/cards 的 text；subject/keys/结构不动）交给便宜模型按
 * prompt/memory-publicize.md 改写——去掉指向来源群的身份信息，让表述在该人格任何会话
 * 都成立。模型与压缩抽取同源（memoryModel 链：compact.memoryModel ?? 主模型；现配置
 * 未配 memoryModel，实际与抽取同落主模型）。改写输出在 memory.ts 里重过机械过滤并
 * 强制结构同构。公共化只在内存准备，不写回待审；最终事务重新解析 selector 并核对
 * 原始 patch fingerprint，再直接应用改写后的 patch。等待期间若子项已被另一请求批准，
 * fingerprint 变化即 conflict，旧快照不会复活子项或串到另一轨道。失败 fail closed。
 * 日志只带 selector 与结果状态，不打印内容。
 */
async function publicizePendingForApproval(
  selector: string,
): Promise<{ status: "ok"; preparation: MemoryApprovalPreparation } | { status: "missing" | "failed" }> {
  const views = await fish.pendingMemories();
  const found = views
    .flatMap((view) => view.entries.map((entry) => ({ persona: view.persona, entry })))
    .map((item) => ({ ...item, selection: findPendingSelection([item.entry], selector) }))
    .find((item) => item.selection !== undefined);
  if (!found?.selection) return { status: "missing" };
  const original = found.selection.patch;
  const result = await publicizePatch(original, {
    template: fish.prompts.memoryPublicize,
    complete: async (prompt, signal) => {
      const model = models.getModel(mainModel.provider, mainModel.modelId);
      if (!model) throw new Error(`model_not_found:${mainModel.provider}/${mainModel.modelId}`);
      const message = await models.streamSimple(
        model,
        { messages: [{ role: "user", content: prompt }] },
        signal ? { signal } : undefined,
      ).result();
      return message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
    },
  });
  if (result.status === "failed") {
    console.log(`[鱼缸] 记忆公共化脱敏 ${selector} failed ${result.reason}`);
    return { status: "failed" };
  }
  console.log(`[鱼缸] 记忆公共化脱敏 ${selector} ok`);
  return {
    status: "ok",
    preparation: {
      selector,
      expectedFingerprint: fingerprintPatch(original),
      approvedPatch: result.patch,
    },
  };
}

// ── /评 指令（T6，决策 11b）：sentmap 定位、评价包装配与待审管道 ────────────────

/** /评 指令的形状（严格解析，方向必填）：/评 好|差 <文字>；不匹配返回 undefined（落入未知指令）。 */
function parseEvalCommand(text: string): { direction: "好" | "差"; masterText: string } | undefined {
  const hit = /^\/评\s+(好|差)\s+([\s\S]+)$/.exec(text.trim());
  if (!hit) return undefined;
  return { direction: hit[1] as "好" | "差", masterText: hit[2].trim() };
}

/** 会话结构化历史的一条：/评 评价包的上下文来源（只取结构化 entry，不从渲染文本反解析）。 */
interface StructuredTurn {
  entryId: number;
  role: "fish" | "member";
  qq: string;
  nickname: string;
  text: string;
  at?: number;
}

/** 会话的结构化历史：fish.inbound（群友原话）+ fish.outbound（鱼发的话），文本截 200 字。 */
async function structuredHistoryOf(conv: Conversation): Promise<StructuredTurn[]> {
  const view = await conv.context(ctx);
  const turns: StructuredTurn[] = [];
  for (const entry of view.entries) {
      if (entry.kind === MEMORY_INBOUND_KIND) {
        const data = entry.data as Partial<MemoryInbound> | undefined;
        const text = typeof data?.text === "string" ? data.text.trim().slice(0, 200) : "";
        if (!text) continue;
        turns.push({
          entryId: entry.id as number,
          role: "member",
          qq: typeof data?.userId === "string" ? data.userId : "",
          nickname: typeof data?.nickname === "string" ? data.nickname : "",
          text,
        });
      } else if (entry.kind === "fish.outbound") {
        const data = entry.data as Partial<OutboundPayload> | undefined;
        const text = (data?.items ?? [])
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .join(" / ")
          .slice(0, 200);
        if (!text) continue;
        turns.push({
          entryId: entry.id as number,
          role: "fish",
          qq: "",
          nickname: "",
          text,
          at: typeof data?.at === "number" ? data.at : undefined,
        });
      }
    }
  return turns;
}

/** 最近一条 fish.outbound（/评 指向型的降级目标）：从 transcript 尾部倒找。 */
async function lastOutboundOf(conv: Conversation): Promise<{ entryId: number; data: OutboundPayload } | undefined> {
  const view = await conv.context(ctx);
  for (let index = view.entries.length - 1; index >= 0; index--) {
      const entry = view.entries[index];
      if (entry?.kind === "fish.outbound") {
        return { entryId: entry.id as number, data: entry.data as OutboundPayload };
      }
    }
  return undefined;
}

/** 当日该会话的 chatlog 总条数（in+out，含鱼）：/评 范围型统计口径之一。 */
function chatlogCountToday(chatKey: string): number {
  const file = join(HOME, "chatlog", localDay(Date.now()), `${chatKey.replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`);
  try {
    return readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/** outbound payload → 评价包的被评条目快照。 */
function outboundSnapshotOf(entryId: number, data: OutboundPayload): EvalTargetSnapshot {
  return {
    entryId,
    at: data.at,
    items: data.items,
    ...(data.media !== undefined ? { media: data.media } : {}),
    ...(data.voice !== undefined ? { voice: data.voice } : {}),
    ...(data.quoteId !== undefined ? { quoteId: data.quoteId } : {}),
  };
}

/**
 * /评 好|差 <文字>（主人，闸前机械通道）：装配评价包（决策 11b，好差同构）——被评条目
 * （含引用链）+ 前 20 条会话摘要（结构化快照）+ 涉及群员清单 + 群/人格/日期 + 主人原文，
 * 写入待审（同待审管道，不直接落库）；评价事件写 fish.eval entry（进抽取白名单、排除摘要）。
 * 指向型（回复引用鱼的消息）经 fish.sentmap 定位，查不到降级「最近一条 fish.outbound」
 * 并在回执注明 eval_unknown_target；范围型附当日统计（口径写进回执）。
 * 回执由 handleCommand 的通用尾部经 fish.enqueue 发出（不产生 outbound entry、不进 transcript）。
 */
async function runEvalCommand(
  conv: Conversation,
  msg: IncomingMessage,
  cmd: { direction: "好" | "差"; masterText: string },
): Promise<string> {
  const pointed = (msg.replyIds?.length ?? 0) > 0;

  // ① 定位：指向型经 sentmap → outbound entry（tx.entry 按 id 直取，换页后仍可回溯）；
  //    未命中（引的不是鱼的消息 / 机械消息 / 超出 30 天窗口）降级最近一条并标注
  let degraded = false;
  let target: { conv: Conversation; snapshot: EvalTargetSnapshot } | undefined;
  if (pointed) {
    const sentmap = await fish.harness.snapshot(SentmapDoc, ctx);
    const replyId = String(msg.replyIds?.[0] ?? "");
    const hit = replyId ? sentmap?.map[replyId] : undefined;
    if (hit) {
      const entry = await fish.harness.commit(
        (tx) => tx.entry(OutboundEntry, Number(hit.entryId) as EntryId),
        ctx,
      );
      const targetConv = await fish.harness.conversation(Number(hit.conversationId) as ConversationId, ctx);
      if (entry && targetConv) target = { conv: targetConv, snapshot: outboundSnapshotOf(Number(hit.entryId), entry.data) };
    }
    if (!target) {
      degraded = true;
      const last = await lastOutboundOf(conv);
      if (last) target = { conv, snapshot: outboundSnapshotOf(last.entryId, last.data) };
    }
  }

  // ② 评价发生的会话与人格：指向型 = 被评条目所在会话；范围型 = 指令所在会话
  const evalConv = target?.conv ?? conv;
  const evalChatKey = chatKeyFor(evalConv.id) ?? msg.chatKey;
  const persona = memoryKeyOf(mappingKeys.get(String(evalConv.id)) ?? evalChatKey);
  const at = Date.now();
  const day = localDay(at);

  // ③ 前 20 条会话摘要（结构化快照）：指向型以被评条目收尾，范围型取最近 20 条
  const history = await structuredHistoryOf(evalConv);
  const anchor = target !== undefined
    ? history.findIndex((turn) => turn.entryId === target!.snapshot.entryId)
    : -1;
  const window = target !== undefined && anchor >= 0
    ? history.slice(Math.max(0, anchor - 19), anchor + 1)
    : history.slice(-20);
  const context: FeedbackContextItem[] = window.map((turn) => ({
    ref: String(turn.entryId),
    role: turn.role,
    ...(turn.role === "member" ? { qq: turn.qq, nickname: turn.nickname } : {}),
    text: turn.text,
  }));

  // ④ 引用链：鱼当时回的那条原始消息（quoteId 从 recent 流水解析）。不可得时不静默省略：
  // 事件里用 quotedFromMissing 显式标注（终审 #6）。sentmap 覆盖口径（现状，本期不扩）：
  // sentmap 只记群内 say_* 出口的发送记录，私聊与语音出口不在内——指向型评价私聊/语音
  // 消息时按「未命中降级最近一条」走，引用链多数不可得，按缺失标注呈现
  const quoteTarget = target?.snapshot.quoteId;
  const quotedFrom = quoteTarget !== undefined
    ? (() => {
        const source = (recent.get(baseChatKey(evalChatKey)) ?? [])
          .find((item) => item.messageId !== undefined && String(item.messageId) === String(quoteTarget));
        return source
          ? { qq: String(source.userId), nickname: source.nickname, text: source.text.slice(0, 200) }
          : undefined;
      })()
    : undefined;

  // ⑤ 涉及群员清单（结构化快照，新到旧去重）：上下文成员 + 被引消息作者
  const members: { qq: string; nickname: string }[] = [];
  for (const turn of [...window].reverse()) {
    if (turn.role !== "member" || !turn.qq) continue;
    if (!members.some((member) => member.qq === turn.qq)) members.push({ qq: turn.qq, nickname: turn.nickname });
  }
  if (quotedFrom && !members.some((member) => member.qq === quotedFrom.qq)) {
    members.push({ qq: quotedFrom.qq, nickname: quotedFrom.nickname });
  }

  // ⑥ 当日统计（口径写进回执）：本会话（当前人格）今日发言条数 + chatlog 当日总条数
  const fishToday = history.filter((turn) => turn.role === "fish" && turn.at !== undefined && localDay(turn.at) === day).length;
  const statsLine = ["今日发言 " + fishToday + " 条（本会话）", "会话流水 " + chatlogCountToday(evalChatKey) + " 条（含自己）"].join(" · ");

  // ⑦ 摘要与事件装配（好差同构，方向只是字段；截断在 buildFeedbackPending 里机械执行）
  const targetSummary = target
    ? (target.snapshot.items.find((item) => item.trim().length > 0)?.slice(0, 20)
      ?? (target.snapshot.media !== undefined ? "[图]" : target.snapshot.voice !== undefined ? "[语音]" : ""))
    : (pointed ? "最近无可评发言" : "当日整体表现");
  const event: EvalEventData = {
    direction: cmd.direction,
    masterText: cmd.masterText,
    targetSummary,
    degraded,
    ...(target ? { target: target.snapshot } : {}),
    // 引用链缺失的显式标注：对象展开不会被多余属性检查拒绝，也避免了在 event 类型上撒谎的强转；
    // 下游用 quotedFromMissing === true 区分「没有引用链」与「引用链查不到」
    ...(quotedFrom ? { quotedFrom } : { quotedFromMissing: true }),
    context,
    members,
    chatKey: evalChatKey,
    persona,
    day,
  };
  const pendingEntry = buildFeedbackPending({
    direction: cmd.direction,
    targetSummary,
    statsLine,
    // 引用链摘要与缺失标注互斥（终验 #6）：待审 feedback 结构保留 quotedFromMissing，
    // /记忆 列表据此补「被引消息不可回溯」
    ...(quotedFrom ? { quotedFrom: `${quotedFrom.nickname}：${quotedFrom.text.slice(0, 24)}` } : { quotedFromMissing: true as const }),
    context,
    originChatKey: baseChatKey(evalChatKey),
    chatKey: evalChatKey,
    persona,
    day,
    masterText: cmd.masterText,
    at,
  });

  // ⑧ 同一次提交落两处：待审 patch（跨人格唯一 id，同待审管道，未批准不落库）+ fish.eval
  // entry（书记性 entry，不进模型上下文；进抽取白名单、排除摘要）。待审淘汰与压缩链路同口径。
  await fish.harness.commit(async (tx) => {
    await tx.appendEntry(MemoryEvalEntry, evalConv.id, { data: event });
    const pending = await tx.doc(MemoryPendingDoc, persona, persona);
    pending.entries.push(pendingEntry);
    while (pending.entries.length > MEMORY_PENDING_CAP) {
      const evicted = pending.entries.shift();
      if (evicted !== undefined) console.log(`[鱼缸] 记忆待审淘汰 ${evicted.id} ${persona}`);
    }
  }, ctx);

  // ⑨ 回执文本（eval_receipt / eval_unknown_target 在 prompt/messages.md）；发送在 handleCommand 尾部
  const receipt = renderTemplate(fish.prompts.messages["eval_receipt"] ?? "", {
    direction: cmd.direction === "好" ? "好评" : "差评",
    type: pointed ? "指向型" : "范围型",
    target: pointed ? `「${targetSummary}」` : statsLine,
  });
  // 拼接式而非模板字面量（\n 在模板内会破坏 prompt-lint 的栅栏号配对）
  return degraded ? receipt + "\n" + (fish.prompts.messages["eval_unknown_target"] ?? "") : receipt;
}

async function handleCommand(msg: IncomingMessage, bypass?: ReturnType<typeof splitBypass> | null): Promise<string | null> {
  const textWithoutImgTags = msg.text.replace(/\[图片\s+[^\]]+\]/g, "").trim();
  const isMetaCmd = /^\/meta$/i.test(textWithoutImgTags);
  if (!msg.text.startsWith("/") && !isMetaCmd) return null;
  const isMaster = String(msg.userId) === config.master;
  // /评 特判（master 判定之前，T6 决策 11）：群内非主人回 eval_rejected；私聊非主人静默
  //（返回 null 落回闸前链路，gate 对陌生人私聊零回应，不违反私聊硬约束）
  if (!isMaster && (msg.text === "/评" || msg.text.startsWith("/评 "))) {
    if (!msg.chatKey.startsWith("qq:group:")) return null;
    const conv = await conversationFor(msg.chatKey);
    const rejected = fish.prompts.messages["eval_rejected"] ?? "";
    await fish.enqueue(conv.id, {
      items: [rejected],
      quote: true,
      quoteId: msg.messageId,
      quoteForce: true,
      at: Date.now(),
      key: `eval-rej:${msg.messageId ?? Date.now()}`, // 幂等键：崩溃重放不重复发
    });
    await drainLoop();
    return rejected;
  }
  // /draw 机械命令（主人或 DRAW_GROUPS 白名单群，闸前直通本地无审查 Anima 链路，不进云端主模型）：
  // 命中后立即从 recent / recentBySender 剔除原文，防止后续群聊把敏感描述带给云端模型。
  const drawCommand = parseDrawCommand(msg.text);
  if (drawCommand) {
    if (!drawCommandAllowed(msg.userId, msg.groupId, config.master, config.drawGroups)) return null;
    const conv = await conversationFor(msg.chatKey);
    scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
    const cmdKey = String(msg.messageId ?? Date.now());
    const sentStages = new Set<string>();
    const sessionKey = msg.chatKey.startsWith("qq:group:") ? `${msg.chatKey}:${msg.userId}` : msg.chatKey;
    const drawResult = await runLocalDrawCommand(
      {
        mediaRoot: config.mediaRoot,
        prompts: fish.prompts,
        store: localDrawStore,
        drawEnabled: () => fishConfig().config.drawEnabled !== false,
        drawBackend: () => fishConfig().config.drawBackend,
        comfyUrl: process.env.COMFYUI_URL,
        localDrawLlmUrl: process.env.LOCAL_DRAW_LLM_URL,
        onWorking: (variant) => {
          if (drawRemoteAbort.signal.aborted) return;
          const workText = workingTextOf(variant);
          if (!workText) return;
          void fish.enqueue(conv.id, { items: [workText], at: Date.now(), key: `cmd-draw-work:${cmdKey}` })
            .then(() => drainLoop())
            .catch((error: unknown) => console.error("[fish] /draw working drain failed", error instanceof Error ? error.message : error));
        },
        onStage: (stage) => {
          if (drawRemoteAbort.signal.aborted || sentStages.has(stage)) return;
          sentStages.add(stage);
          const stageText = drawStageTextOf(stage);
          if (!stageText) return;
          void fish.enqueue(conv.id, { items: [stageText], at: Date.now(), key: `cmd-draw-stage:${cmdKey}:${stage}` })
            .then(() => drainLoop())
            .catch((error: unknown) => console.error("[fish] /draw stage drain failed", error instanceof Error ? error.message : error));
        },
        signal: drawRemoteAbort.signal,
      },
      {
        chatKey: msg.chatKey,
        sessionKey,
        command: drawCommand,
        bypass: bypass
          ? {
            ...(bypass.stash ? { bypass: bypass.stash } : {}),
            ...(bypass.pstash ? { pbypass: bypass.pstash } : {}),
            ...(bypass.nstash ? { nbypass: bypass.nstash } : {}),
          }
          : null,
      },
    );
    if (drawRemoteAbort.signal.aborted) return "[draw-aborted]";
    if (drawResult.media && !drawResult.text) {
      await fish.enqueue(conv.id, {
        items: [],
        media: drawResult.media,
        quote: false,
        ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
        at: Date.now(),
        key: `cmd-draw:${msg.messageId ?? Date.now()}`,
      });
      await drainLoop();
      return "[draw]";
    }
    const replyText = drawResult.text ?? "";
    await fish.enqueue(conv.id, {
      items: [replyText],
      quote: true,
      quoteId: msg.messageId,
      quoteForce: true,
      at: Date.now(),
      key: `cmd-draw:${msg.messageId ?? Date.now()}`,
    });
    await drainLoop();
    return replyText;
  }
  if (!isMaster) return null;
  const conv = await conversationFor(msg.chatKey); // 切换前先定回执落点
  // /draw-direct 直通画图（仅主人：上面 isMaster 闸已拦截非主人，非主人静默忽略且不剔除 recent）：
  // prompt 由主人直给、闸前直通本地 Anima 链路，本地轻量 LLM 只按前置参数挑 LoRA / 比例 / 底模 / 档位；
  // 与 /draw 共用同一单飞锁（defaultInFlightChats）、热开关、进度回执、落盘与 outbox 发图。
  const drawDirectCommand = parseDrawDirectCommand(msg.text);
  if (drawDirectCommand) {
    scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
    const cmdKey = String(msg.messageId ?? Date.now());
    const sentStages = new Set<string>();
    const drawResult = await runLocalDrawDirectCommand(
      {
        mediaRoot: config.mediaRoot,
        prompts: fish.prompts,
        drawEnabled: () => fishConfig().config.drawEnabled !== false,
        drawBackend: () => fishConfig().config.drawBackend,
        comfyUrl: process.env.COMFYUI_URL,
        localDrawLlmUrl: process.env.LOCAL_DRAW_LLM_URL,
        onWorking: (variant) => {
          if (drawRemoteAbort.signal.aborted) return;
          const workText = workingTextOf(variant);
          if (!workText) return;
          void fish.enqueue(conv.id, { items: [workText], at: Date.now(), key: `cmd-draw-direct-work:${cmdKey}` })
            .then(() => drainLoop())
            .catch((error: unknown) => console.error("[fish] /draw-direct working drain failed", error instanceof Error ? error.message : error));
        },
        onStage: (stage) => {
          if (drawRemoteAbort.signal.aborted || sentStages.has(stage)) return;
          sentStages.add(stage);
          const stageText = drawStageTextOf(stage);
          if (!stageText) return;
          void fish.enqueue(conv.id, { items: [stageText], at: Date.now(), key: `cmd-draw-direct-stage:${cmdKey}:${stage}` })
            .then(() => drainLoop())
            .catch((error: unknown) => console.error("[fish] /draw-direct stage drain failed", error instanceof Error ? error.message : error));
        },
        signal: drawRemoteAbort.signal,
      },
      {
        chatKey: msg.chatKey,
        command: drawDirectCommand,
        bypass: bypass
          ? {
            ...(bypass.stash ? { bypass: bypass.stash } : {}),
            ...(bypass.pstash ? { pbypass: bypass.pstash } : {}),
            ...(bypass.nstash ? { nbypass: bypass.nstash } : {}),
          }
          : null,
      },
    );
    if (drawRemoteAbort.signal.aborted) return "[draw-aborted]";
    if (drawResult.media && !drawResult.text) {
      await fish.enqueue(conv.id, {
        items: [],
        media: drawResult.media,
        quote: false,
        ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
        at: Date.now(),
        key: `cmd-draw-direct:${msg.messageId ?? Date.now()}`,
      });
      await drainLoop();
      return "[draw]";
    }
    const replyText = drawResult.text ?? "";
    await fish.enqueue(conv.id, {
      items: [replyText],
      quote: true,
      quoteId: msg.messageId,
      quoteForce: true,
      at: Date.now(),
      key: `cmd-draw-direct:${msg.messageId ?? Date.now()}`,
    });
    await drainLoop();
    return replyText;
  }
  // /meta 机械命令（仅主人，闸前纯本地提取 PNG 正向 prompt，不进云端主模型、零 base64 注入）：
  if (isMetaCmd) {
    scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
    const refs: string[] = [];
    for (const ref of msg.quoted?.images ?? []) {
      if (ref && !refs.includes(ref)) refs.push(ref);
    }
    if (refs.length === 0) {
      for (const match of msg.text.matchAll(IMAGE_REF_PATTERN)) {
        const ref = match[1] ?? "";
        if (ref && !refs.includes(ref)) refs.push(ref);
      }
    }
    let items: string[];
    if (refs.length === 0) {
      items = [fish.prompts.messages["cmd_meta_usage"] ?? "请引用一张 PNG 图片发 /meta"];
    } else {
      const targetRef = refs[0]!;
      const root = resolve(config.mediaRoot);
      const full = resolve(root, targetRef);
      try {
        const { bytes } = readLookImage(root, full, targetRef, 25 * 1024 * 1024, fish.prompts.messages, true);
        const extracted = formatPngMetadata(
          bytes,
          targetRef,
          fish.prompts.messages["look_metadata_empty"] ?? "这张 PNG 没有可读的正向 prompt",
          fish.prompts.messages["look_metadata_invalid"] ?? "这不是可解析的 PNG 文件",
        );
        items = splitOutboundText(extracted);
      } catch (err) {
        items = [err instanceof Error ? err.message : (fish.prompts.messages["look_metadata_invalid"] ?? "无法解析 PNG")];
      }
    }
    await fish.enqueue(conv.id, {
      items,
      quote: true,
      quoteId: msg.messageId,
      quoteForce: true,
      at: Date.now(),
      key: `cmd-meta:${msg.messageId ?? Date.now()}`,
    });
    await drainLoop();
    return items[0] ?? "[meta]";
  }
  const list = fish.personas.join("、");
  const target = /^\/切换人格\s+(\S+)/.exec(msg.text);
  let text: string;
  let media: string | undefined;
  let opener: string | undefined;
  // /评 指令（主人，闸前机械通道，不进模型）：评价包装配见 runEvalCommand（决策 11b）
  const evalCommand = parseEvalCommand(msg.text);
  // /记忆 审批（闸前机械通道）：解析在 memory.ts 的 parseMemoryCommand，执行与文案装配
  // 都在 harness 的 memoryCommandReply（群内只回引导语；私聊全局单视图列表/同意/拒绝）
  const memoryCommand = parseMemoryCommand(msg.text);
  if (evalCommand) {
    text = await runEvalCommand(conv, msg, evalCommand);
  } else if (memoryCommand) {
    // 公共批准先过 AI 脱敏（仅私聊通道；群内 /记忆 无副作用，照旧只回引导语）。
    // 准备结果不写 pending，随命令进入最终事务；失败 fail closed，直接回错误文案。
    if (memoryCommand.kind === "approve" && memoryCommand.track === "公共" && !msg.chatKey.startsWith("qq:group:")) {
      const prepared = await publicizePendingForApproval(memoryCommand.id);
      if (prepared.status === "failed") {
        text = renderTemplate(fish.prompts.messages["cmd_memory_publicize_failed"] ?? "", { id: memoryCommand.id });
      } else {
        text = await fish.memoryCommandReply(msg.chatKey, memoryCommand, prepared.status === "ok" ? prepared.preparation : undefined);
      }
    } else {
      text = await fish.memoryCommandReply(msg.chatKey, memoryCommand);
    }
  } else if (msg.text === "/查询可用人格") {
    text = renderTemplate(fish.prompts.messages["cmd_personas"] ?? "", { list });
  } else if (msg.text === "/关看图") {
    setLookDisabled(true);
    text = fish.prompts.messages["cmd_look_off"] ?? "";
  } else if (msg.text === "/开看图") {
    setLookDisabled(false);
    text = fish.prompts.messages["cmd_look_on"] ?? "";
  } else if (msg.text === "/压缩") {
    // 强制换页当前会话（无视阈值）：混入的重内容（图块等）立即清掉。
    // 会话在途或正在换页时以 busy_reply 拒绝，避免并发压坏活跃页。
    if (conversationBusy(conv.id)) {
      text = String(fish.prompts.messages["busy_reply"] ?? "[busy]");
    } else {
      const result = await compactWithGuard(conv, true, msg.chatKey);
      text = result.compacted
        ? renderTemplate(fish.prompts.messages["cmd_compacted"] ?? "", { entries: String(result.entries), chars: String(result.chars), tokens: String(result.tokens ?? "-") })
        : (fish.prompts.messages["cmd_compact_skip"] ?? "");
    }
  } else if (target) {
    const persona = target[1];
    if (fish.personas.includes(persona)) {
      // 切换只写状态：后续 conversationFor 按映射键换会话，不新建/不删除会话
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(ChatsDoc);
        doc.personas ??= {};
        doc.personas[msg.chatKey] = persona;
      }, ctx);
      text = renderTemplate(fish.prompts.messages["cmd_switched"] ?? "", { persona });
      // 人设图存在才带（相对 mediaRoot 引用，无 media/ 层）；默认人格不配图
      media = existsSync(join(config.mediaRoot, "personas", `${persona}.png`)) ? `personas/${persona}.png` : undefined;
      // 人格书 frontmatter 里的开场白：回执之后由宿主机械补发，不进模型
      opener = fish.openers[persona];
    } else {
      text = renderTemplate(fish.prompts.messages["cmd_bad_persona"] ?? "", { persona, list });
    }
  } else {
    text = renderTemplate(fish.prompts.messages["cmd_unknown"] ?? "", { cmd: msg.text.split(/\s+/)[0] });
  }
  await fish.enqueue(conv.id, {
    items: [text],
    ...(media ? { media } : {}),
    quote: true,
    quoteId: msg.messageId,
    quoteForce: true,
    at: Date.now(),
    key: `cmd:${msg.messageId ?? Date.now()}`, // 幂等键：崩溃重放不重复发
  });
  // 开场白紧随回执（同一会话、同一 outbox，顺序即发送顺序）；无 opener 的人格不増发。
  // 不带图不引用；幂等键前缀区别于回执。
  if (opener) {
    await fish.enqueue(conv.id, {
      items: [opener],
      quote: false,
      at: Date.now(),
      key: `opener:${msg.messageId ?? Date.now()}`,
    });
  }
  await drainLoop();
  return text;
}

// 启动先把上次没发出去的消息补发掉
async function drainLoop(): Promise<void> {
  try {
    const sent = await fish.drain();
    if (sent > 0) console.log(`[鱼缸] 补发 ${sent} 条`);
  } catch (error) {
    console.error("[鱼缸] 补发失败", error instanceof Error ? error.message : error);
  }
}

// engage 状态机（2026-11-06 合并：自由活动模式是唯一搭话机制，开窗两态已退役）：
// 每 tick 现读 fishConfig()（拍长热改在 tick 里消化）；free_pass 消息由 onMessage 路由进
// 收集器，每 engage.freeSeconds（缺省 60 秒）一拍经 onShard 合并提交（ambient）；
// 空拍掷 freeBrowseChance，门开经 onFreeIdle 提交「主动交流机会」。
const engageNext = createEngageNext({
  // 状态机群表 = .env GROUPS 全量（安全域即行为域）：不在 GROUPS 的群永不维护相位；
  // gate 也只放行 GROUPS 群，两处同源。
  groups: () => config.groups.map((g) => "qq:group:" + g),
  busy: (chatKey) => {
    if (newsFreezes.has(chatKey)) return true;
    // 该群任一会话（含人格映射键）正被换页 / 收图 / 在途轮占着：本拍作废（消息留到下一拍）
    for (const conv of conversations.values()) {
      if (chatKeys.get(String(conv.id)) === chatKey && conversationBusy(conv.id)) return true;
    }
    return false;
  },
  onShard: (chatKey, items) => submitShardRound(chatKey, items),
  // 空拍时状态机掷自主门，门开才回调这里（同一拍内提交「主动交流机会」，忙则放弃，宁少勿答）
  onFreeIdle: (chatKey, gate) => submitBrowseOpportunity(chatKey, gate),
  // 让行：这一拍有人在攒 @ 组时先让必答轮走，本拍顺延（消息不丢，最多多等一拍）
  yieldTo: (chatKey) => debouncer.pendingOf(chatKey).length > 0,
  config: (chatKey: string) => {
    // video.dailyBudget 的每 tick 热读点（T3）：弹药 scheduler 停用后仍在的 active 热加载路径
    syncBiliBudget();
    // 按群覆盖（engage.byGroup）命中优先：大群可单独调拍长/概率/上限，每拍现读热生效
    const s = engageSettingsOf(fishConfig().config, chatKey);
    return {
      freeSeconds: s.freeSeconds,
      freeBrowseChance: s.freeBrowseChance,
      freeBatchMax: s.freeBatchMax,
    };
  },
  log: (message) => console.log(`[鱼缸] ${message}`),
  onError: (error) => console.error("[鱼缸] 搭话回调失败", error instanceof Error ? error.message : error),
});

// 视频浏览门接线已随开窗模式退役删除：videoBrowseGateOf 的生产消费点（开窗零新增
// 主动轮）不复存在，工具侧只消费 VIDEO_TOPICS 与 viewed 登记（recordViewedVideo /
// viewedVideoOf / clearViewedVideos），browse 授权改由 RoundTrigger 的 browseWindow/
// browseTopic 直接携带（engage-next 空拍掷门 → onFreeIdle → submitBrowseOpportunity）。

// ── B 站每日预算热加载（2026-11-04 模型输入计划 T3）──────────────────────────
// worker 逛轮 / 空库补货 / 手动逛轮 / 弹药分享挂点已随弹药管线停用整体摘除；
// 旧实现见 git 历史与保留的兼容源码（external/scheduler、external/ammo-store、ammo_* 工具包）。

/**
 * video.dailyBudget 热生效：共享 bili 客户端长驻进程（仍 active 的 video 工具用它），
 * 配置读取/变更都把当前值灌进去——启动一次、engage-next 每 tick 的配置热读点一次
 * （弹药 scheduler 停用后的唯一 active 热加载路径，不依赖已停用的 scheduler tick），
 * config 工具 set ammo 的旧变更路径照旧保留在工具内。旧 ammo.dailyBudget 只在
 * video.dailyBudget 缺省时作回退（见 fish-config.ts 的 loadFishConfig）。
 */
function syncBiliBudget(): void {
  getBiliClient().setDailyBudget(fishConfig().config.video.dailyBudget);
}
syncBiliBudget(); // 启动即灌一次：共享客户端在首次请求前就持有当前预算上限（缺省 60）

// ── 新闻备料 job：人格选材、独立准备窗口、宿主机械发布 ─────────────────────

const newsClient = createNewsClient({ log: (message) => console.log(`[鱼缸] ${message}`) });
const newsPreparationCandidates = new Map<string, {
  feeds: NewsTopicFeed[];
  input: NewsCandidateInput;
  perTopicOutput: number;
}>();
let newsRunStore: NewsRunStore | undefined;
let newsJob: NewsJob | undefined;
let onebotReady = false;

function newsStore(): NewsRunStore {
  if (!newsRunStore) throw new Error("news_store_not_ready");
  return newsRunStore;
}

async function prepareNewsFromTool(input: {
  runId: string;
  attempt: number;
  conversationId: string;
  digest: NewsDigest;
}): Promise<{ status: "prepared" | "rejected"; reason?: string }> {
  const separator = input.runId.indexOf(" ");
  if (separator <= 0) return { status: "rejected", reason: "run_id" };
  const day = input.runId.slice(0, separator);
  const group = input.runId.slice(separator + 1);
  const run = await newsStore().read(day, group);
  if (!isCompleteNewsRun(run) || run.state !== "preparing") return { status: "rejected", reason: "run_state" };
  if (run.conversationId !== input.conversationId || run.attempts !== input.attempt) {
    return { status: "rejected", reason: "stale_attempt" };
  }
  const now = Date.now();
  if (now >= run.publishAt) return { status: "rejected", reason: "news_timeout" };
  const cached = newsPreparationCandidates.get(input.runId);
  if (!cached) return { status: "rejected", reason: "candidates_missing" };
  const checked = validateNewsDigest(input.digest, cached.feeds, cached.input, cached.perTopicOutput);
  if (!checked.ok) return { status: "rejected", reason: checked.reason };
  const broadcast = renderNewsBroadcast(day, checked.digest, cached.input.index, fish.prompts.messages);
  if (!broadcast.text || broadcast.links.length === 0) return { status: "rejected", reason: "render_empty" };
  const status = await newsStore().prepare({
    day,
    group,
    attempt: input.attempt,
    conversationId: input.conversationId,
    now,
    broadcast,
  });
  return status === "prepared" ? { status: "prepared" } : { status: "rejected", reason: status };
}

function installNewsJob(): void {
  newsRunStore = createNewsRunStore(fish.harness, ctx);
  const store = newsRunStore;
  newsJob = createNewsJob({
    store,
    now: Date.now,
    collect: () => {
      const news = fishConfig().config.news;
      return newsClient.collectForTopics(news.topics, { perTopicInput: news.perTopicInput });
    },
    candidates: buildNewsCandidateInput,
    bind: async (chatKey) => {
      const conv = await conversationFor(chatKey);
      const { effective } = await personaOfChatKey(chatKey);
      return {
        conversationId: String(conv.id),
        effectivePersona: effective,
        mappingKey: mappingKeys.get(String(conv.id)) ?? chatKey,
      };
    },
    bindExisting: async (run) => {
      if (!run.conversationId || !run.effectivePersona || !run.mappingKey) return undefined;
      const conv = await fish.harness.conversation(Number(run.conversationId), ctx);
      if (!conv) return undefined;
      const chatKey = `qq:group:${run.targetGroup}`;
      conversations.set(run.mappingKey, conv);
      chatKeys.set(String(conv.id), chatKey);
      mappingKeys.set(String(conv.id), run.mappingKey);
      return {
        conversationId: String(conv.id),
        effectivePersona: run.effectivePersona,
        mappingKey: run.mappingKey,
      };
    },
    freeze: (chatKey, run) => {
      if (!isCompleteNewsRun(run)) return;
      freezeNewsTarget(chatKey, {
        runId: newsRunKeyOf(run.localDay, run.targetGroup),
        conversationId: run.conversationId,
        attempt: run.attempts,
        publishAt: run.publishAt,
      });
    },
    attempt: setNewsAttempt,
    expire: expireNewsTarget,
    unfreeze: unfreezeNewsTarget,
    setCandidates: (runId, value) => {
      if (!value) {
        newsPreparationCandidates.delete(runId);
        return;
      }
      newsPreparationCandidates.set(runId, {
        ...value,
        perTopicOutput: fishConfig().config.news.perTopicOutput,
      });
    },
    submit: async ({ run, chatKey, attempt, candidates }) => {
      const content = renderTemplate(fish.prompts.newsDigest, {
        topics: candidates.prompt,
        max: String(fishConfig().config.news.perTopicOutput),
      });
      return submitRound({
        chatKey,
        conv: (await fish.harness.conversation(Number(run.conversationId), ctx))!,
        content,
        trigger: {
          mentionsBot: false,
          kind: "news",
          newsRunId: newsRunKeyOf(run.localDay, run.targetGroup),
          newsAttempt: attempt,
        },
        reply: false,
        entryKind: MEMORY_ENGAGE_KIND,
        modelAttempts: 1,
        deadline: run.publishAt,
      });
    },
    waitIdle: async (run, deadline) => {
      const conv = await fish.harness.conversation(Number(run.conversationId), ctx);
      if (!conv) return false;
      while (conversationBusy(conv.id) && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 100);
          timer.unref?.();
        });
      }
      return Date.now() < deadline;
    },
    abort: async (conversationId) => {
      const conv = await fish.harness.conversation(Number(conversationId), ctx);
      await conv?.abort(ctx);
    },
    drain: async (conversationId) => onebotReady ? fish.drain([Number(conversationId)]) : 0,
    outbox: async (conversationId, key) => {
      const box = await fish.harness.snapshot(OutboxDoc, Number(conversationId), ctx);
      const item = box?.queue.find((entry) => entry.key === key);
      return item?.status ?? "absent";
    },
    log: (message) => console.log(`[鱼缸] ${message}`),
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer as NodeJS.Timeout),
  });
}

const newsScheduler = createScheduler({
  slots: () => (fishConfig().config.news.targetGroup.trim().length > 0 ? [fishConfig().config.news.at] : []),
  onJob: async (slot, date) => {
    const news = fishConfig().config.news;
    const group = news.targetGroup.trim();
    if (!group || !config.groups.includes(group)) {
      console.log(`[鱼缸] 新闻跳过 ${date} ${slot}（GROUPS 域外）`);
      return;
    }
    if (!newsJob) throw new Error("news_job_not_ready");
    await newsJob.start(slot, date, `qq:group:${group}`, news.preparationMinutes);
  },
  now: () => new Date(),
  ...nodeTimers,
  jobTimeoutMs: () => (fishConfig().config.news.preparationMinutes + 2) * 60_000,
  log: (message) => console.log(`[鱼缸] news ${message}`),
});

const gate = createGate({
  master: config.master,
  groups: config.groups,
});

const MEDIA_TTL_MS = 7 * 86_400_000;
const MEDIA_CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
let weeklyTimer: ReturnType<typeof setInterval> | undefined;
let mediaCleanupTimer: ReturnType<typeof setInterval> | undefined;
let weeklyInProgress = false;

/** 群周报：周日 21:00–23:59 窗口内私聊发给主人一次，var/weekly.json 记住发过的周防止重发。 */
function startWeekly(): void {
  const weeklyPath = join(HOME, "weekly.json");
  const weekOf = (t: number) => {
    const d = new Date(t);
    const day = (d.getDay() + 6) % 7; // 周一为 0
    return localDay(t - day * 86_400_000);
  };
  if (weeklyTimer) clearInterval(weeklyTimer);
  weeklyTimer = setInterval(() => {
    if (weeklyInProgress) return;
    weeklyInProgress = true;
    void (async () => {
      try {
        const now = Date.now();
        const d = new Date(now);
        if (d.getDay() !== 0 || d.getHours() < 21) return;
        const week = weekOf(now);
        const rawDone = readJsonSafe<unknown[]>(weeklyPath, [], (v): v is unknown[] => Array.isArray(v));
        const done = new Set(rawDone.filter((item): item is string => typeof item === "string"));
        const chatKey = `qq:private:${config.master}`;
        if (!config.master || done.has(`${chatKey}:${week}`)) return;
        const weeklyGroupId = fishConfig().config.weeklyGroupId ?? "";
        if (!weeklyGroupId) return;
        const groupKey = `qq:group:${weeklyGroupId}`;
        const stats = await weeklyStatsAsync(join(HOME, "chatlog"), groupKey, now);
        if (!stats) return;
        const conv = await fish.group(chatKey);
        for (const line of renderWeekly(stats)) {
          await fish.enqueue(conv.id, { items: [line], at: now, key: `weekly:${week}:${line.slice(0, 8)}` });
        }
        done.add(`${chatKey}:${week}`);
        writeJsonAtomic(weeklyPath, [...done].slice(-200));
        await drainLoop();
      } finally {
        weeklyInProgress = false;
      }
    })().catch((error: unknown) => {
      console.error("[鱼缸] 周报发送失败", error instanceof Error ? error.message : error);
    });
  }, 30_000);
  weeklyTimer.unref?.();
}

// 每个群的最近流水：背景栏与连续发言都从这里取。
// 流水带 userId / messageId / arrivalSeq：入站补充（查名片/下头像/拉合集）是异步的，
// 处理完成顺序可能倒过来，消费侧按收到顺序排（orderByArrival），模型才能看到自然的对话；
// 旧构造没有 arrivalSeq 时原地不动（即改版前的到达顺序）。
// userId 是背景行里「昵称(QQ号)」的来源，模型主动 @ 只从可信上下文抄号码。
export const recent = new Map<string, RecentChatMessage[]>();

// 按群 + 发送者的轻量内存流水（engage.answerSenderHistorySize 消费源）：recent 只有 30 条，
// 大群里 @ 鱼的人自己前面说的话可能早被刷掉；这里按人另存一份，@ 轮按配置补读。
// 单人上限 20（= 配置上限），总 key 上限 2000（写入时 delete 再 set 保持 LRU，超限删最旧群+人）。
export const recentBySender = new Map<string, RecentChatMessage[]>();
const SENDER_HISTORY_CAP = 20;
const SENDER_HISTORY_MAX_KEYS = 2000;
/** 流水 key：群 chatKey + 发送者，中间用 NUL 分隔（chatKey 里不含 NUL）。 */
export function senderHistoryKey(chatKey: string, userId: number | string): string {
  return `${chatKey}\0${userId}`;
}
function rememberBySender(chatKey: string, userId: number | string, line: RecentChatMessage): void {
  const key = senderHistoryKey(chatKey, userId);
  const lines = orderByArrival([...(recentBySender.get(key) ?? []), line]);
  if (lines.length > SENDER_HISTORY_CAP) lines.splice(0, lines.length - SENDER_HISTORY_CAP);
  recentBySender.delete(key);
  recentBySender.set(key, lines);
  if (recentBySender.size > SENDER_HISTORY_MAX_KEYS) {
    const oldest = recentBySender.keys().next();
    if (!oldest.done) recentBySender.delete(oldest.value);
  }
}

const localDrawStore = new LocalDrawSessionStore();

function scrubRecentMessage(
  chatKey: string,
  userId: number | string,
  messageId?: string | number,
  arrivalSeq?: number,
): void {
  scrubRecentMessageFromMaps(recent, recentBySender, chatKey, senderHistoryKey(chatKey, userId), messageId, arrivalSeq);
}

// 流水上限：固定 30。
// recent 同时是 @ 轮背景的天然上限（F2：answerContextSize 全量模式最多注入 30 条）。
const recentCap = () => 30;

// 群消息按「群 + 发送者」攒 10 秒：同一个人还在打字就一直往后延，静默满 10 秒才整组提交。
// 窗口固定 10000ms，不设环境变量也不设最长等待；重启时没 flush 的窗口直接丢弃。
// debounce 攒满后的整组提交走 app 的第二入口（index 里 app.onFlush(flushBurst) +
// setFlushSink）；默认直连 flushBurst，保证没接线时行为不变。
let flushSink: (burst: PendingBurst) => Promise<void> = (burst) => flushBurst(burst);
export function setFlushSink(sink: (burst: PendingBurst) => Promise<void>): void {
  flushSink = sink;
}

export const debouncer = createDebouncer({
  windowMs: DEBOUNCE_WINDOW_MS,
  onFlush: (burst) => flushSink(burst),
  onError: (error) => console.error("[鱼缸] 待定消息提交失败", error instanceof Error ? error.message : error),
});

/**
 * 一条入站消息在中间件链里携带的上下文（相当于 Express 的 req）。
 *
 * 只放消息链各段真的会读写的东西；runtime 的全局状态（fish/onebot/recent/…）仍在
 * 本模块里，由各段直接取，不塞进 ctx——避免 ctx 变成第二个杂物袋。
 */
export interface MessageCtx {
  msg: IncomingMessage;
  /** 背景流水（含本条）；normalize 段写，后续段只读。 */
  bucket: RecentChatMessage[];
  /** bypass 剥离结果；null = 这条没带 bypass 段。 */
  bypass: ReturnType<typeof splitBypass> | null;
  /** 给模型看的整组文本（合集折叠 / bypass 剥离之后）；gate 被拦的 follow-up 也用它并窗。 */
  burstText: string;
  /** gate 判决；gate 段写，后面两段只读。 */
  decision?: GateDecision;
}

/** 新消息的初始上下文；字段在 normalize 段里补齐。 */
export function createMessageCtx(msg: IncomingMessage): MessageCtx {
  return { msg, bucket: [], bypass: null, burstText: msg.text };
}

/**
 * ① 入站归一：原始文本、卡片渲染、背景流水、昵称映射、chatlog、bypass 剥离。
 *
 * 顺序是行为契约：原始文本必须在卡片渲染前取；chatlog 记 bypass 剥离前的原文；
 * 背景流水也要在 bypass 剥离前落（背景行只陈述群友原话）。
 */
export const normalizeInbound: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!isAuthorizedChatSource(msg.chatKey, msg.userId, msg.groupId)) return;
  // 记忆 entry 的原始文本：必须在卡片渲染（就地改写 msg.text）与 bypass 剥离之前取，
  // 只去掉 [卡片#N] 占位与 bypass 指令，不携带任何宿主渲染文案
  rawMemoryText.set(msg, memoryTextOf(msg.text));
  if (msg.videos?.length) {
    const tags = msg.videos.map((v) => renderTemplate(fish.prompts.messages["video_attachment"], { ref: v.ref, name: v.name })).join(" ");
    msg.text = [msg.text.trim(), tags].filter(Boolean).join(" ");
  }
  // 分享卡片：文本里只有 [卡片#N] 占位，这里按卡片内容渲染成可读文本
  // （B 站小程序卡片带 b23.tv 短链，鱼据此就能调 video 去看那条视频）
  if (msg.cards && msg.cards.length > 0) {
    for (const [index, card] of msg.cards.entries()) {
      const isBili = /bilibili\.com|b23\.tv/i.test(card.url ?? "");
      const template = (isBili ? fish.prompts.messages["card_bilibili"] : fish.prompts.messages["card_link"]) ?? "";
      const rendered = renderTemplate(template, {
        title: card.title ?? "",
        desc: card.desc ?? "",
        url: card.url ?? "",
      }).trim();
      if (rendered) {
        msg.text = msg.text.replace(`[卡片#${index}]`, rendered);
        // 引用原文里的卡片占位与正文共享同一个 cards 下标空间（onebot 水合时追加），
        // 同样换成可读文本；否则模型只能看到裸占位
        if (msg.quoted) msg.quoted.text = msg.quoted.text.replace(`[卡片#${index}]`, rendered);
      }
    }
  }

  const recentEntry: RecentChatMessage = {
    userId: msg.userId,
    nickname: msg.nickname,
    text: backgroundTextOf(msg, fish.prompts.messages),
    ...(msg.videos?.length ? { videoRefs: msg.videos.map((v) => v.ref) } : {}),
    at: Date.now(),
    ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
    ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
    ...(msg.mediaOnly ? { mediaOnly: msg.mediaOnly } : {}),
    ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
    // 背景/收图历史的指向性判断需要引用作者（只存作者与是否自己，不存完整 quoted：
    // 完整引用原文只给锚点后置，背景里不该跟着膨胀）
    ...(msg.quoted !== undefined ? { quotedAuthor: msg.quoted.nickname } : {}),
    ...(msg.quoted?.fromSelf === true ? { quotedAuthorIsSelf: true } : {}),
  };
  const bucket = orderByArrival([...(recent.get(msg.chatKey) ?? []), recentEntry]);
  const cap = recentCap();
  if (bucket.length > cap) bucket.splice(0, bucket.length - cap);
  recent.set(msg.chatKey, bucket);
  ctx.bucket = bucket;
  if (msg.chatKey.startsWith("qq:group:")) rememberBySender(msg.chatKey, msg.userId, recentEntry);

  // 昵称 → QQ 映射：每条入站消息（含被闸挡掉的）都登记，memory scope 靠它把背景
  // 里最近发言的人映射成 subject（Later 从 name: 得到 QQ 时也靠它对齐），单群封顶 2000
  if (msg.nickname) {
    const names = nameToQq.get(msg.chatKey) ?? new Map<string, string>();
    if (names.has(msg.nickname)) names.delete(msg.nickname);
    names.set(msg.nickname, String(msg.userId));
    while (names.size > 2000) {
      const oldest = names.keys().next().value;
      if (oldest === undefined) break;
      names.delete(oldest);
    }
    nameToQq.set(msg.chatKey, names);
  }

  chatlog.append({ at: Date.now(), chat: msg.chatKey, from: msg.nickname, text: msg.text, kind: "in" });

  // bypass 段剥离：chatlog 已记原文；之后 gate 打分与模型上下文只见干净文本。
  const bypass = bypassAllowed(msg.userId, msg.groupId, config.master, config.bypassGroups)
    ? splitBypass(msg.text)
    : null;
  if (bypass) msg.text = bypass.clean || (fish.prompts.messages["bypass_placeholder"] ?? "(draw)");
  ctx.bypass = bypass;

  // 连续发言窗口的输入：这条消息给模型看的文本——带结构化合集的用自身正文
  //（[转发合集] 标签与内容占位由渲染器负责），其余（旧形态文本 / 未展开合集
  // 记录）仍折叠成短标记；bypass 段作为 opaque 载荷跟着走。
  ctx.burstText = msg.forward !== undefined ? msg.text : backgroundTextOf(msg, fish.prompts.messages);

  await next();
};

/**
 * ② 动图自动收已退役（2026-11-06 裁定）：GIF 随 ambient 轮进上下文（inline 抽帧
 * + 行内双边标记），不再起专门轮次；此处保留空位注释以维持消息链编号的可读性。
 */
export const gifIngestRetired = true;
void gifIngestRetired;

/** ③ 主人 `/` 指令：bypass 剥离后、闸前机械拦截，不进 gate、不进 conversation。 */
export const commandsStage: Middleware<MessageCtx> = async (ctx, next) => {
  if ((await handleCommand(ctx.msg, ctx.bypass)) !== null) return;
  await next();
};

/** ④ 规则闸：判决留痕；被拦的同发送者 follow-up 并进已有窗口（一组话不拆两轮）。 */
export const gateStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  const decision = await gate.decide({ msg });
  // gate 判决留痕（不记正文）
  const verdict = (decision.enter ? "enter:" : "skip:") + decision.reason;
  console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> " + verdict);
  ctx.decision = decision;

  if (!decision.enter) {
    if (msg.chatKey.startsWith("qq:group:") && debouncer.pending(msg.chatKey, msg.userId)) {
      debouncer.push({
        msg,
        text: ctx.burstText,
        ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
      });
    }
    return;
  }
  await next();
};

/** 新闻准备窗口：目标群 @ 只机械接待，非 @ 留在自由拍收集器。 */
export const newsFreezeStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!newsFreezes.has(msg.chatKey)) {
    await next();
    return;
  }
  const conv = await conversationFor(msg.chatKey);
  if (msg.mentionsBot) {
    if (msg.messageId !== undefined) {
      await fish.enqueue(conv.id, {
        items: [fish.prompts.messages["news_preparing_reply"] ?? "news_preparing_reply"],
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `news-preparing:${localDay(Date.now())}:${msg.messageId}`,
      });
      await drainLoop();
    }
    return;
  }
  engageNext.collectShard(msg.chatKey, {
    userId: msg.userId,
    nickname: msg.nickname,
    text: ctx.burstText,
    at: Date.now(),
    ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
    ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
    ...(msg.mediaOnly !== undefined ? { mediaOnly: msg.mediaOnly } : {}),
    ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
    replyIds: msg.replyIds,
    ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}),
    ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
    ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
  });
};

/**
 * ⑤ 群消息去向：open 态 free_pass 进 shard 收集器；其余进按发送者的 10 秒窗口。
 * 不调 next —— 群消息到这一层就交给 debounce / shard，不再往下走。
 */
export const groupWindowStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (!msg.chatKey.startsWith("qq:group:")) {
    await next();
    return;
  }
  const decision = ctx.decision!;
  // next 的 open 态：free_pass（非 @）消息不进按发送者的合并窗口，改投 shard
  // 收集器（每 10 秒一拍、全部发送者合成一轮 ambient）。同发送者已有 @ 待定窗口
  // 时照旧并入——一组话不拆两轮；纯 GIF 也进 shard（收图轮已退役，shard 是收录现场）。
  // 收集器不收（窗口已关 / 未跟踪的边缘竞态）：宁少勿答，留日志丢弃。
  if (decision.reason === "free_pass" && !debouncer.pending(msg.chatKey, msg.userId)) {
    {
      const collected = engageNext.collectShard(msg.chatKey, {
        userId: msg.userId,
        nickname: msg.nickname,
        text: ctx.burstText,
        at: Date.now(),
        ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
        ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
        ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
        // 批内回复关系（2026-11-05）：让一拍里的「谁在回谁」可见，被引原文随批附上
        replyIds: msg.replyIds,
        ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}),
        ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
        ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
      });
      if (!collected) {
        console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> shard:closed_drop");
      }
    }
    return;
  }
  // 只在新窗口上生效：首次 push 把当时的会话（人格）钉住，后面的 follow-up 改不动
  debouncer.push({
    msg,
    text: ctx.burstText,
    ...(ctx.bypass ? { payload: ctx.bypass.stash } : {}),
    binding: await conversationFor(msg.chatKey),
  });
};

/**
 * ⑥ 私聊：保持既有即时语义，不进 debounce；换页/收图轮忙时被 @ 只回机械忙碌语。
 * 不调 next —— 私聊到这一层就提交完了。
 */
export const privateChatStage: Middleware<MessageCtx> = async (ctx, next) => {
  const msg = ctx.msg;
  if (msg.chatKey.startsWith("qq:group:")) {
    await next();
    return;
  }
  const conv = await conversationFor(msg.chatKey);

  // 换页 / 收图轮进行中：不再受理新提交（根治换页竞态把活跃轮吃掉的问题）。
  // 被 @ 的给一句机械回复（同样走 outbox 唯一出口），其余直接等下一轮。
  if (conversationBusy(conv.id)) {
    if (msg.mentionsBot) await sendBusyReplies(conv, [msg.messageId]);
    return;
  }

  const memoryInbound: MemoryInbound = {
    chatKey: msg.chatKey,
    userId: String(msg.userId),
    nickname: msg.nickname,
    text: rawMemoryText.get(msg) ?? memoryTextOf(msg.text),
  };
  const speakers = [{ subject: `qq:${msg.userId}`, name: msg.nickname }];
  for (const name of ctx.bucket.slice(-4).map((m) => m.nickname)) {
    const qq = nameToQq.get(msg.chatKey)?.get(name);
    if (qq && !speakers.some((s) => s.subject === `qq:${qq}`)) speakers.push({ subject: `qq:${qq}`, name });
  }

  // 主人私聊手动逛轮窄口已随弹药管线停用摘除（T3）：ammo_submit 已进 disabled 包，
  // 不再有任何轮钉 manualAmmoRun 上下文
  // 轮内动态记忆召回（[记忆参考]）：私聊同样接入，拼在 withContext 内容末尾
  const memoryHint = await fish.recallMemoryHint(conv.id, { speakers, text: memoryInbound.text });
  const dmBase = withContext(msg, ctx.bucket, [], { master: config.master, messages: fish.prompts.messages }).content;
  await submitRound({
    chatKey: msg.chatKey,
    conv,
    content: assembleRoundContent(dmBase, { ...(memoryHint ? { memoryHint } : {}) }, fish.prompts.messages),
    trigger: {
      messageId: msg.messageId,
      mentionsBot: msg.mentionsBot,
      userId: msg.userId,
      kind: "answer",
    },
    // 回复链：本轮触发本身是在回复某条消息，鱼的回应应引用触发那条
    reply: (msg.replyIds?.length ?? 0) > 0,
    ...(ctx.bypass ? { bypass: ctx.bypass } : {}),
    memory: { inbound: memoryInbound, speakers },
  });
};

/** OneBot 入口接线：把每条入站消息送进 app 的中间件链；错误在最外层统一留痕。 */
export function listenMessages(app: { dispatch(ctx: MessageCtx): Promise<void> }): () => void {
  return () => {
    onebot.onMessage((raw) => {
      void app.dispatch(createMessageCtx(raw)).catch((error: unknown) => {
        console.error("[鱼缸] 处理消息失败", error instanceof Error ? error.message : error);
      });
    });
  };
}

/** 启动：连 OneBot；连不上直接退出（协议端/地址/token 三件事自查）。 */
export async function connectOnebot(): Promise<void> {
  try {
    await onebot.connect();
  } catch {
    console.error(`[鱼缸] 连不上 ${config.onebotUrl}`);
    console.error("  1. 协议端启动了吗");
    console.error("  2. 地址和 token 对吗");
    console.error("  3. 跑 npm run probe 看详情");
    process.exit(1);
  }

  onebotReady = true;
  if (!config.master) {
    console.error("[鱼缸] 没设 MASTER_QQ");
    console.error("  私聊会被当成陌生人");
  }
}

/**
 * 启动恢复：群映射（drain 要知道往哪发）、历史重启文件清理、restart 通知、补发一次。
 * 必须在 OneBot 连上之后跑：restart 确认与补发都要真的发得出去。
 */
export async function restoreSessions(): Promise<void> {
  // 先把持久化的群映射读出来，这样 drain 知道该往哪个群发
  const known = await fish.harness.snapshot(ChatsDoc, ctx);
  for (const [chatKey, conversationId] of Object.entries(known?.chats ?? {})) {
    // 存键可能是映射键（chatKey#人格）：剥离后缀再灌 chatKeys，
    // 否则重启后补发 Number("qq:group:123#鲸鱼娘")=NaN，丢消息且打断后续会话补发
    chatKeys.set(String(conversationId), baseChatKey(chatKey));
    mappingKeys.set(String(conversationId), chatKey);
  }
  // 历史遗留的重启文件只清理不消费：sending 不再翻回 queued（发出多少不确定，宁可少发不重复），
  // 遗言（模型文本）不再补发
  for (const legacy of ["restart.marker", "restart.pending.json"]) {
    const legacyPath = join(DATA_HOME, legacy);
    if (existsSync(legacyPath)) {
      try { rmSync(legacyPath); } catch {}
      console.log(`[鱼缸] 已清理历史重启文件 ${legacy}`);
    }
  }
  // restart 工具留下的通知：定位触发重启的会话，启动成功后向它发一条固定机械确认
  // （restart_done，在 src/tools/restart/TOOL.md 的 tool-messages 块，经 outbox 唯一出口）。先入队再删文件：启动中途
  // 崩掉也不会重复确认——outbox 键由通知里的稳定 key 派生，幂等表会挡掉已发出的那一次
  const noticePath = join(DATA_HOME, "restart.notice.json");
  if (existsSync(noticePath)) {
    try {
      const notice = JSON.parse(readFileSync(noticePath, "utf8")) as { conversationId: string; key: string };
      const chatKey = chatKeys.get(notice.conversationId);
      if (chatKey) {
        const conv = await conversationFor(chatKey);
        await fish.enqueue(conv.id, {
          items: [fish.prompts.messages["restart_done"] ?? "重启完成"],
          at: Date.now(),
          key: `restart-done:${notice.conversationId}:${notice.key}`,
        });
        console.log(`[鱼缸] 重启确认已排队到 ${chatKey}`);
      } else {
        console.error(`[鱼缸] 重启通知找不到会话：${notice.conversationId}`);
      }
      rmSync(noticePath);
    } catch (error) {
      console.error("[鱼缸] 处理重启通知失败", error instanceof Error ? error.message : error);
      try { rmSync(noticePath); } catch {}
    }
  }
  await drainLoop();
}

/** 启动横幅：deploy 脚本等「已连接」这行判断存活。 */
export function printBanner(): void {
  const shown = describeModel(config.modelConfig);
  console.log(`[鱼缸] 已连接，模型 ${shown.provider}/${shown.model}，工具 ${fish.toolNames.join("、")}`);
  const remote = fishConfig().config.drawRemote;
  console.log(`[鱼缸] 视觉 ${visionModel.provider}/${visionModel.modelId}，兜底 ${visionFallbackModel ? `${visionFallbackModel.provider}/${visionFallbackModel.modelId}` : "无"}，画图规划 ${drawerModel.provider}/${drawerModel.modelId}，远程生图 ${remote.enabled ? `${remote.provider}/${remote.models[remote.provider]}` : "已关闭（drawRemote.enabled=false）"}`);
  console.log(`[鱼缸] 凭据 ${shown.key}（${shown.keySource}）`);
}

/** 开窗状态机 + 周报：都在 OneBot 连上之前起，与迁移前的模块加载时点一致。 */
export function startEngage(): void {
  startWeekly();
  if (mediaCleanupTimer) clearInterval(mediaCleanupTimer);
  mediaCleanupTimer = setInterval(() => {
    void cleanupExpiredMedia(config.mediaRoot, MEDIA_TTL_MS).catch((error: unknown) => {
      console.error("[鱼缸] 过期媒体清理失败", error instanceof Error ? error.message : error);
    });
  }, MEDIA_CLEANUP_INTERVAL_MS);
  mediaCleanupTimer.unref?.();
  // 开窗循环开始跳：每个 GROUPS 群从 closed 零计时起相位
  engageNext.start();
}

export function stopEngage(): void {
  if (weeklyTimer) {
    clearInterval(weeklyTimer);
    weeklyTimer = undefined;
  }
  if (mediaCleanupTimer) {
    clearInterval(mediaCleanupTimer);
    mediaCleanupTimer = undefined;
  }
  // 先停开窗循环：退出后不再触发相位迁移回调
  engageNext.stop();
}

export async function startNews(): Promise<void> {
  if (!newsJob) throw new Error("news_job_not_ready");
  await newsJob.recover((group) => `qq:group:${group}`);
  newsScheduler.start();
}

export function stopNews(): void {
  newsScheduler.stop();
  newsJob?.stop();
}

/** 热梗 embedding 消耗记入日账本 system:slang-embed 桶（日常 lookup 与每次 sync 共用同一记账口径）。 */
function appendSlangEmbedUsage(event: EmbeddingUsageEvent): void {
  usage.append(
    "system:slang-embed",
    { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
    Date.now(),
    `slang-embed-${Date.now()}-${++slangUsageSeq}`,
  );
}

/** 表情包语义检索 embedding 消耗记入独立日账本 system:meme-embed 桶，避免与热梗账本混淆。 */
function appendMemeEmbedUsage(event: EmbeddingUsageEvent): void {
  usage.append(
    "system:meme-embed",
    { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
    Date.now(),
    `meme-embed-${Date.now()}-${++slangUsageSeq}`,
  );
}

/** 长期记忆语义召回 embedding 消耗记入独立日账本 system:memory-embed 桶。 */
function appendMemoryEmbedUsage(event: EmbeddingUsageEvent): void {
  usage.append(
    "system:memory-embed",
    { input: event.promptTokens, output: 0, cacheRead: 0, cacheWrite: 0, total: event.totalTokens, cost: 0 },
    Date.now(),
    `memory-embed-${Date.now()}-${++slangUsageSeq}`,
  );
}

/** 热梗百科夜间提炼单次 LLM 请求（复用 models.main，不写入群会话，记入系统用量并合并停机取消信号）。 */
async function extractSlangJson(
  prompt: string,
  signal?: AbortSignal,
  onUsage?: (usage: UsageSnapshot) => void,
): Promise<string> {
  const model = models.getModel(mainModel.provider, mainModel.modelId);
  if (!model) throw new Error(`找不到热梗提炼用的模型：${mainModel.provider}/${mainModel.modelId}`);

  const timeoutSignal = AbortSignal.timeout(SLANG_EXTRACT_TIMEOUT_MS);
  const stopSignal = slangSyncAbort?.signal;
  const signals = [
    timeoutSignal,
    ...(signal ? [signal] : []),
    ...(stopSignal && stopSignal !== signal ? [stopSignal] : []),
  ];
  const mergedSignal = AbortSignal.any(signals);

  const stream = models.streamSimple(
    model,
    { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
    { signal: mergedSignal },
  );
  const message = await stream.result();
  if (message.usage) {
    const input = message.usage.input ?? 0;
    const output = message.usage.output ?? 0;
    const cacheRead = message.usage.cacheRead ?? 0;
    const cacheWrite = message.usage.cacheWrite ?? 0;
    const total = message.usage.totalTokens ?? input + output;
    const cost = message.usage.cost?.total ?? 0;
    usage.append(
      "system:slang",
      { input, output, cacheRead, cacheWrite, total, cost },
      Date.now(),
      `slang-${Date.now()}-${++slangUsageSeq}`,
    );
    onUsage?.({ input, output, cacheRead, cacheWrite, total, cost });
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    if (mergedSignal.aborted) {
      throw mergedSignal.reason instanceof Error
        ? mergedSignal.reason
        : new DOMException("Aborted", "AbortError");
    }
    throw new Error(`slang_extract_${message.stopReason}`);
  }
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function startSlang(): void {
  if (!slangStore) return;
  slangStopped = false;
  if (!slangScheduler) {
    const baseJobs = jobsHandleOf(fish.harness);
    const slangJobs = {
      read: () => baseJobs.read(),
      write: (record: Parameters<typeof baseJobs.write>[0]) => {
        const op = baseJobs.write(record)
          .catch((error: unknown) => {
            if (!slangStopped) throw error;
          })
          .finally(() => {
            if (slangJobWriteInFlight === op) slangJobWriteInFlight = undefined;
          });
        slangJobWriteInFlight = op;
        return op;
      },
    };
    slangScheduler = createScheduler({
      name: "slang",
      slots: () => (fishConfig().config.slang.enabled ? fishConfig().config.slang.syncSlots : []),
      onJob: async () => {
        if (!slangStore || slangStopped) return;
        const controller = new AbortController();
        slangSyncAbort = controller;
        const jobTimeoutSignal = AbortSignal.timeout(SLANG_JOB_TIMEOUT_MS);
        const signal = AbortSignal.any([controller.signal, jobTimeoutSignal]);
        const cfg = fishConfig().config.slang;
        let task!: Promise<void>;
        const runTask = async (): Promise<void> => {
          const startedAt = Date.now();
          const tokens = createEmptyTokenSummary();
          // 本次 sync 专属 embedding client：token 累加精确隔离，不与日常 slang_lookup 混账；
          // 消耗同时照常记入日账本 system:slang-embed 桶
          const syncEmbedder = modelSelection.embedding?.apiKey.trim()
            ? createEmbeddingClient(modelSelection.embedding, {
                onUsage: (event) => {
                  addEmbedUsage(tokens, event);
                  appendSlangEmbedUsage(event);
                },
              })
            : undefined;
          let report: SlangSyncReport | undefined;
          let errorMessage: string | undefined;
          try {
            report = await runSlangSync({
              store: slangStore!,
              embedder: syncEmbedder,
              extractJson: (prompt, sig) => extractSlangJson(prompt, sig, (u) => addLlmUsage(tokens, u)),
              promptTemplate: fish.prompts.slangExtract,
              hotlistSources: cfg.hotlistSources,
              maxMissPerSync: cfg.maxMissPerSync,
              api60sRoot: process.env.SIXTY_BASE_URL,
              signal,
            });
          } catch (error) {
            errorMessage = error instanceof Error ? error.message : String(error);
            throw error;
          } finally {
            // 成功失败都留痕：控制台汇总 + var/slang-sync.jsonl 同步历史
            const at = Date.now();
            const record: SlangSyncLogRecord = {
              at,
              day: localDay(at),
              trigger: "scheduled",
              ok: report !== undefined,
              durationMs: Math.max(0, at - startedAt),
              llmModel: `${mainModel.provider}/${mainModel.modelId}`,
              ...(modelSelection.embedding
                ? { embedModel: `${modelSelection.embedding.provider}/${modelSelection.embedding.modelId}` }
                : {}),
              ...(report ? { report } : {}),
              tokens,
              ...(errorMessage !== undefined ? { error: errorMessage } : {}),
            };
            console.log(formatSyncLogLine(record));
            appendSlangSyncLog(SLANG_SYNC_LOG_PATH, record);
            if (slangSyncAbort === controller) slangSyncAbort = undefined;
            if (slangSyncInFlight === task) slangSyncInFlight = undefined;
          }
        };
        task = runTask();
        slangSyncInFlight = task;
        await task;
      },
      now: () => new Date(),
      ...nodeTimers,
      jobs: slangJobs,
      jobTimeoutMs: () => SLANG_JOB_TIMEOUT_MS,
      log: (message) => console.log(`[鱼缸] slang ${message}`),
    });
  }
  slangScheduler.start();
}

export async function stopSlang(): Promise<void> {
  slangStopped = true;
  slangScheduler?.stop();
  slangScheduler = undefined;
  slangSyncAbort?.abort(new DOMException("Slang stopped", "AbortError"));
  const pending = slangSyncInFlight;
  if (pending) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pending.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SLANG_STOP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
  await new Promise<void>((r) => setImmediate(r));
  if (slangJobWriteInFlight) {
    let writeTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      slangJobWriteInFlight.catch(() => {}),
      new Promise<void>((resolve) => {
        writeTimer = setTimeout(resolve, 1000);
        writeTimer.unref?.();
      }),
    ]);
    if (writeTimer !== undefined) clearTimeout(writeTimer);
  }
  const store = slangStore;
  slangStore = undefined;
  slangPreMatcher = undefined;
  slangFeedback = undefined;
  try {
    store?.close();
  } catch (error) {
    console.warn("[鱼缸] 关闭热梗百科库失败", error instanceof Error ? error.message : error);
  }
}

/** 退出前中止在途异步远程生图并冲刷 outbox（先于 closeOnebot 切断新入队，避免断 WS 后留 sending 队首卡死）。 */
export async function drainOnStop(): Promise<void> {
  drawRemoteAbort.abort();
  try {
    const sent = await fish.drain();
    if (sent > 0) console.log(`[鱼缸] 退出前补发 ${sent} 条`);
  } catch {
    // 尽力而为
  }
}

export function closeOnebot(): void {
  onebotReady = false;
  // 先冲刷再断 WS：让协议端立即感知重连，不等它自己的超时
  onebot.close();
}

export async function closeFish(): Promise<void> {
  try {
    await fish.close();
  } catch {
    // 尽力而为
  }
}

/**
 * 优雅退出：deploy 发 SIGTERM 后跑 app.stop()（它按注册逆序跑 onStop：
 * 停调度 → 停开窗 → 冲刷 → 断 WS → 关库），15 秒兜底强制退出。
 */
export function installSignals(stop: () => Promise<void>): void {
  let closing = false;
  process.on("SIGTERM", () => {
    if (closing) return;
    closing = true;
    console.log("[鱼缸] SIGTERM，冲刷后退出");
    void (async () => {
      try {
        await stop();
      } catch {
        // 收尾失败也继续退出
      }
      process.exit(0);
    })();
    setTimeout(() => process.exit(0), 15_000).unref?.();
  });
}
