/**
 * 入站消息链与流水/debounce 编排（6 段中间件工厂 + 机械命令懒装配）。
 *
 * 零加载期副作用：不创建全局定时器、不读 env；注册顺序仍由 src/index.ts 显式排列。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, SettledSubmissionRecord } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import type { Middleware } from "../app/app.ts";
import type { SubmitRoundInput } from "../app/rounds.ts";
import type { CompactResult } from "../compact.ts";
import type { createConfigLoader, ScreenshotConfig } from "../fish-config.ts";
import { buildSemanticRecallQuery, type MemoryApprovalPreparation, type MemoryInbound } from "../memory/index.ts";
import { renderTemplate } from "../prompt/index.ts";
import { bypassAllowed, splitBypass, type BypassPayload } from "../qq/bypass.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../channel/chat-sandbox.ts";
import { hasRecentSentImages, matchRecentSentImage } from "../egress/ledger.ts";
import { computeImageFingerprintCached } from "../media/image-fingerprint.ts";
import { planRoundImages } from "../qq/round-images.ts";
import { createPrivateBacklog, type PrivateBacklogEntry } from "./private-backlog.ts";
import { assembleRoundContent, backgroundTextOf } from "../qq/round-input.ts";
import { createCommandHandler, type CommandBypass, type CommandHandler } from "../commands/index.ts";
import type { WatchCommandDeps } from "../commands/watch.ts";
import type { DownloadHostDeps } from "../commands/download.ts";
import { prepareCommandMessage } from "../commands/group-mention.ts";
import type { RenderQqScreenshot } from "../screenshot/index.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { isDrawDirectCommandText } from "../commands/draw.ts";
import { LocalDrawSessionStore } from "../tools/draw/local-llm.ts";
import { setLookDisabled } from "../tools/look/tool.ts";
import {
  formatSubjectId,
  isGroupChatKey,
  isMasterUserOn,
  parseChatAddress,
  platformOfChatKey,
  type MasterMap,
} from "../channel/address.ts";
import {
  createDebouncer,
  DEBOUNCE_WINDOW_MS,
  mergeBypassPayloads,
  withContext,
  type BurstMessage,
  type PendingBurst,
  type RecentChatMessage,
} from "../channel/debounce.ts";
import type { EngageShardItem } from "../channel/engage-next.ts";
import { createGate, type GateDecision, type GroupsByPlatform } from "../channel/gate.ts";
import { mentionTargetsOf } from "../channel/model-input.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import { orderByArrival, type ChannelMessage } from "../channel/types.ts";
import { createRepeatEchoHost, type RepeatEchoHost, type RepeatEchoTracker } from "../channel/repeat-echo.ts";
import type { ChatlogEntry } from "../records/chatlog.ts";

/**
 * 一条入站消息在中间件链里携带的上下文（相当于 Express 的 req）。
 */
export interface MessageCtx {
  msg: ChannelMessage;
  bucket: RecentChatMessage[];
  bypass: ReturnType<typeof splitBypass> | null;
  burstText: string;
  decision?: GateDecision;
}

/** 新消息的初始上下文；字段在 normalize 段里补齐。 */
export function createMessageCtx(msg: ChannelMessage): MessageCtx {
  return { msg, bucket: [], bypass: null, burstText: msg.text };
}

/** 直通段载荷：只透传 pos / neg（clean 已在归一阶段替换成占位文本，不再需要）。 */
function payloadOf(bypass: NonNullable<MessageCtx["bypass"]>): BypassPayload {
  return { ...(bypass.pos ? { pos: bypass.pos } : {}), ...(bypass.neg ? { neg: bypass.neg } : {}) };
}

export interface InboundPipelineDeps {
  getFish: () => Fish;
  ctx: Context;
  masters: MasterMap;
  groupsByPlatform: GroupsByPlatform;
  bypassGroups: readonly string[];
  drawGroups: readonly string[];
  homeDir: string;
  mediaRoot: string;
  sandboxRoot?: string;
  registry: AdapterRegistry;
  isAuthorizedChatSource: (chatKey: string, userId: number | string, groupId?: number | string) => boolean;
  rawMemoryText: WeakMap<ChannelMessage, string>;
  memoryTextOf: (text: string) => string;
  recent: Map<string, RecentChatMessage[]>;
  recentCap: () => number;
  rememberBySender: (chatKey: string, userId: number | string, line: RecentChatMessage) => void;
  /** 群消息入站 → Brain → Speaker 交棒桥的客观场感（per-chat social state）。 */
  recordPeerMessage?: (chatKey: string, line: RecentChatMessage, msg?: ChannelMessage) => void;
  scrubRecentMessage: (chatKey: string, userId: number | string, messageId?: string | number, arrivalSeq?: number) => void;
  nameToQq: Map<string, Map<string, string>>;
  chatlog: { append: (entry: ChatlogEntry) => void };
  fishConfig: ReturnType<typeof createConfigLoader>;
  drawRemoteAbort: AbortController;
  workingTextOf: (tool: string) => string;
  drawStageTextOf: (stage: string) => string;
  chatKeyFor: (conversationId: string | number) => string | undefined;
  mappingKeys: Map<string, string>;
  publicizePendingForApproval: (
    selector: string,
  ) => Promise<{ status: "ok"; preparation: MemoryApprovalPreparation } | { status: "missing" | "failed" }>;
  conversationFor: (chatKey: string) => Promise<Conversation>;
  conversationBusy: (id: string | number) => boolean;
  sendBusyReplies: (conv: Conversation, messageIds: readonly (number | string | undefined)[]) => Promise<void>;
  compactWithGuard: (conv: Conversation, force?: boolean, chatKey?: string) => Promise<CompactResult>;
  /** `/关注` 机械命令：按会话 id 现拉群成员名单校验号码；未注入一律回 watch_no_members。 */
  groupMembersOf?: WatchCommandDeps["groupMembersOf"];
  /** `/关注` 名单变更通知（整份新名单），宿主据此整份替换内存镜像。 */
  onWatchChanged?: WatchCommandDeps["onWatchChanged"];
  /** `/chat-draw` 状态切换落盘回调（已归一化为 baseChatKey，返回切换后状态）。 */
  toggleChatDraw?: (chatKey: string) => boolean;
  /** 允许非主人群友发 `/chat-draw` 开关聊图模式的白名单 QQ 群号集合（热配置现读）。 */
  chatDrawAllowedGroups?: () => ReadonlySet<string>;
  drainLoop: () => Promise<void>;
  collectShard: (chatKey: string, item: EngageShardItem) => boolean;
  /** 该会话是否 inline 直读（models.byGroup 按群比对生效的 main 与 vision）；入参为会话的原始 chatKey。 */
  inlineVisionOn: (chatKey?: string) => boolean;
  submitRound: (input: SubmitRoundInput) => Promise<SettledSubmissionRecord["status"]>;
  onFlushBurst: (burst: PendingBurst) => Promise<void>;
  /** 群聊发言策略的入站观测（仅群聊会话回调，排除合集父消息；统计失败不影响入站）：at 为入站时刻，userId 为发言人，repliedToBot 为「引用鱼且未 @ 别人」。 */
  onPolicyInbound?: (chatKey: string, event: { at: number; userId?: string; repliedToBot?: boolean }) => void;
  /**
   * 群成员角色 / 专属头衔缓存（Task 5）：群聊消息在 `isAuthorizedChatSource` 通过后查一次，帧自带的 senderRole / senderTitle 优先、
   * 缺失字段才由缓存补齐（热命中同步返回；冷缓存返回 Promise 则 await，同群单飞保 FIFO）。任何异常一律不补齐、不阻断入站。
   */
  resolveGroupSenderMeta?: (
    chatKey: string,
    userId: string | number,
  ) => { role?: "owner" | "admin" | "member"; title?: string } | undefined | Promise<{ role?: "owner" | "admin" | "member"; title?: string } | undefined>;
  /** 非主人可用 `/截图` 的 QQ 群号白名单（宿主注入 `.env GROUPS`）；缺省空集 = 任意 QQ 群（主人判定仍在命令内）。 */
  screenshotGroups?: ReadonlySet<string>;
  /** 懒取值 `screenshot` 热配置（enabled / maxMessages / cooldownSeconds / defaultTheme）。 */
  screenshotConfig?: () => ScreenshotConfig;
  /** 消息截图服务（`RENDERER_URL` 未配置时不注入：`/截图` 回未配置提示，不崩）。 */
  renderQqScreenshot?: RenderQqScreenshot;
  /** 截图顶栏群名（可选；缺省由取材层省略）。 */
  groupNameOf?: (chatKey: string) => string | undefined;
  /** 可选：`/切换人格` 落盘后同步刷新宿主内存里的活跃人格特别关注名单。 */
  onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>;
  /** 可选：私聊 `/new` 重置会话后联动销毁该会话绑定的宿主工作区（主鱼会话沙盒 `conv:<id>`）。 */
  onConversationReset?: (convId: ConversationId) => Promise<void> | void;
  ehGroups?: ReadonlySet<string>; /** 统一全能一次性 Worker 宿主依赖（`/do` 入口）。 */ workerHost?: import("../worker/types.ts").WorkerHostDeps;
  /** 非主人可用 `/avscan` 的 QQ 群号白名单（宿主注入 `.env GROUPS`，与 screenshotGroups 同口径）；缺省空集 = 任意 QQ 群（私聊非主人一律不放行）。 */
  avscanGroups?: ReadonlySet<string>;
  browserEnabled?: () => boolean;
  ehChainOf?: (chatKey: string) => readonly SubagentModelRef[];
  models?: SubagentModels;
  modelCircuit?: ModelCircuitBreaker;
  recordEhUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  /** `/eh` 子代理受控沙盒（`${conversationId}#eh` 命名空间，按群复用）：与主鱼 sandbox_* 同源取 SANDBOX_URL；测试注入 sandboxClient 桩。 */
  sandboxUrl?: string;
  sandboxClient?: SandboxClient;
  /** `/eh` 子代理辅助联网搜索 `search`（反查中文译名 → EH tag）：与主鱼 search 工具 / 新闻模块同源取凭据，未配置时不出现该键。 */
  searchKey?: string;
  geminiSearch?: GeminiSearchConfig;
  xSearchProxy?: string;
  /** `/eh` 子代理以图反查 `saucenao` 的凭据（auth.json 的 saucenao.key）；未配置时不出现该键。 */
  sauceNaoKey?: string;
  codingGroups?: ReadonlySet<string>; download?: DownloadHostDeps; repeatEcho?: RepeatEchoTracker; repeatEchoDelayMs?: number; lookupOcr?: (realPath: string) => Promise<import("../media/ocr.ts").OcrClassification | undefined>;
}

export interface InboundPipeline {
  readonly debouncer: ReturnType<typeof createDebouncer>; readonly repeatEcho: RepeatEchoHost;
  setFlushSink(sink: (burst: PendingBurst) => Promise<void>): void;
  normalizeInbound: Middleware<MessageCtx>;
  commandsStage: Middleware<MessageCtx>;
  gateStage: Middleware<MessageCtx>;
  groupWindowStage: Middleware<MessageCtx>;
  privateChatStage: Middleware<MessageCtx>;
  flushPrivateBacklog: (chatKey: string) => Promise<boolean>;
  isPrivatePreparing: (chatKey: string) => boolean;
  hasPrivateBacklogPending: () => boolean;
  scrubPrivateBacklog: (chatKey: string, messageId?: string | number, arrivalSeq?: number) => boolean;
  clearPrivateBacklog: (chatKey?: string) => void;
  listenMessages(app: { dispatch(ctx: MessageCtx): Promise<void> }): () => void;
}

export function createInboundPipeline(deps: InboundPipelineDeps): InboundPipeline {
  const {
    getFish,
    ctx,
    masters,
    groupsByPlatform,
    bypassGroups,
    drawGroups,
    homeDir,
    mediaRoot,
    sandboxRoot,
    registry,
    isAuthorizedChatSource,
    rawMemoryText,
    memoryTextOf,
    recent,
    recentCap,
    rememberBySender,
    scrubRecentMessage,
    nameToQq,
    chatlog,
    fishConfig,
    drawRemoteAbort,
    workingTextOf,
    drawStageTextOf,
    chatKeyFor,
    mappingKeys,
    publicizePendingForApproval,
    conversationFor,
    conversationBusy,
    compactWithGuard,
    groupMembersOf,
    onWatchChanged,
    toggleChatDraw,
    chatDrawAllowedGroups,
    drainLoop,
    collectShard,
    inlineVisionOn,
    submitRound,
    onFlushBurst,
    screenshotGroups,
    screenshotConfig,
    renderQqScreenshot,
    groupNameOf,
    onPersonaSwitched,
    onConversationReset,
    ehGroups, workerHost,
    avscanGroups,
    browserEnabled,
    ehChainOf,
    models,
    modelCircuit,
    recordEhUsage,
    sandboxUrl,
    sandboxClient,
    searchKey,
    geminiSearch,
    xSearchProxy,
    sauceNaoKey,
    codingGroups, download,
  } = deps;

  const repeatEcho = createRepeatEchoHost({ enabled: () => fishConfig().config.repeatEcho !== false, ...(deps.repeatEcho ? { tracker: deps.repeatEcho } : {}), ...(deps.repeatEchoDelayMs !== undefined ? { delayMs: deps.repeatEchoDelayMs } : {}), send: (msg, text) => { void (async () => { try { const conv = await conversationFor(msg.chatKey); await getFish().enqueue(conv.id, { items: [text], quote: false, at: Date.now(), key: `repeat-echo:${msg.chatKey}:${msg.messageId ?? Date.now()}` }); void drainLoop(); } catch (error) { console.warn("[fish] repeat-echo enqueue failed", error instanceof Error ? error.message : error); } })(); } });

  const isWhitelistedPrivate = (platform: string, userId: string): boolean =>
    platform === "qq" && fishConfig().config.privateWhitelist.includes(userId);
  const isIgnoredGroupUser = (platform: string, userId: string): boolean =>
    platform === "qq" && fishConfig().config.ignoredUsers?.includes(userId) === true;

  const gate = createGate({ masters, groupsByPlatform, isWhitelistedPrivate, isIgnoredGroupUser });

  const localDrawStore = new LocalDrawSessionStore();
  const privateBacklog = createPrivateBacklog();

  let flushSink: (burst: PendingBurst) => Promise<void> = (burst) => onFlushBurst(burst);
  function setFlushSink(sink: (burst: PendingBurst) => Promise<void>): void {
    flushSink = sink;
  }

  // @ 轮保持 15 秒静默合并窗口：先 @ 再补发言时整组一并送入 flushSink，不丢后续上下文
  const debouncer = createDebouncer({
    windowMs: DEBOUNCE_WINDOW_MS,
    onFlush: (burst) => flushSink(burst),
    onError: (error) => console.error("[鱼缸] 待定消息提交失败", error instanceof Error ? error.message : error),
  });

  /**
   * ① 入站归一：原始文本、卡片渲染、背景流水、昵称映射、chatlog、bypass 剥离。
   */
  const normalizeInbound: Middleware<MessageCtx> = async (mctx, next) => {
    const msg = mctx.msg;
    if (!isAuthorizedChatSource(msg.chatKey, msg.userId, msg.groupId)) return;
    // 群内身份 / 专属头衔补齐（Task 5）：线上 NapCat 消息帧自带 sender.role 但不带 sender.title，头衔由群成员缓存补齐；
    // 帧自带字段优先（缺失才补）。缓存层自身不抛；这里只兜底绝不阻断入站（旁路不能成为入站链路的单点）
    if (isGroupChatKey(msg.chatKey) && deps.resolveGroupSenderMeta !== undefined) {
      try {
        const resolved = deps.resolveGroupSenderMeta(msg.chatKey, msg.userId);
        const meta = resolved !== null && typeof resolved === "object" && typeof (resolved as PromiseLike<unknown>).then === "function"
          ? await resolved
          : resolved;
        if (meta !== undefined && meta !== null) {
          if (msg.senderRole === undefined && meta.role !== undefined) msg.senderRole = meta.role;
          if (msg.senderTitle === undefined && meta.title !== undefined) msg.senderTitle = meta.title;
        }
      } catch {
        // 任何失败：不补齐，消息照常入站
      }
    }
    // 记忆 entry 的原始文本：必须在卡片渲染（就地改写 msg.text）与 bypass 剥离之前取，
    // 只去掉 [卡片#N] 占位与 bypass 指令，不携带任何宿主渲染文案
    rawMemoryText.set(msg, memoryTextOf(msg.text));
    const fish = getFish();
    if (msg.videos?.length) {
      const tags = msg.videos.map((v) => renderTemplate(fish.prompts.messages["video_attachment"], { ref: v.ref, name: v.name })).join(" ");
      msg.text = [msg.text.trim(), tags].filter(Boolean).join(" ");
    }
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
          // 必须用函数替换（2026-12-17 全仓审查 F-a917d145635e）：title / desc / url 是外部文本，渲染结果里的
          // `$&` / `` $` `` / `$'` / `$n` 会被 String.replace(str, str) 当替换模式展开，借卡片往正文前后注入内容
          msg.text = msg.text.replace(`[卡片#${index}]`, () => rendered);
          if (msg.quoted) msg.quoted.text = msg.quoted.text.replace(`[卡片#${index}]`, () => rendered);
        }
      }
    }

    // 原话簿 v2：元数据有值才写；hasVoice 读 parseEvent 阶段的标志（recordSegments 已在水合里清空，不能看它）；
    // images 只收下载成功的非空 ref；at 仍为宿主写入时钟（v1 口径），协议时间另记 eventAt。
    // 旧 fixture / 外部构造可能不带 images / replyIds（类型上必填但运行时缺省），这里一律宽容。
    const imageRefs = (msg.images ?? []).map((img) => img.ref).filter((ref) => ref !== "");
    const videoRefs = (msg.videos ?? []).map((video) => video.ref).filter((ref) => ref !== "");
    const cards = msg.cards?.map((card) => ({ title: card.title ?? "", ...(card.url ? { url: card.url } : {}) }));
    const quotedMsgId = msg.quoted?.id ?? msg.replyIds?.[0];
    const mentionIds = (msg.mentions ?? []).map((mention) => mention.qq).filter((qq) => qq !== "");
    chatlog.append({
      at: Date.now(),
      chat: msg.chatKey,
      from: msg.nickname,
      text: msg.text,
      kind: "in",
      ...(msg.messageId !== undefined ? { msgId: msg.messageId } : {}),
      ...(msg.messageSeq !== undefined ? { msgSeq: msg.messageSeq } : {}),
      ...(msg.eventTime !== undefined ? { eventAt: msg.eventTime } : {}),
      ...(msg.userId ? { userId: msg.userId } : {}),
      ...(msg.senderNickname ? { nickname: msg.senderNickname } : {}),
      ...(msg.senderCard ? { card: msg.senderCard } : {}),
      ...(msg.senderRole ? { role: msg.senderRole } : {}),
      ...(msg.senderTitle ? { title: msg.senderTitle } : {}),
      ...(quotedMsgId !== undefined ? { quotedMsgId } : {}),
      ...(mentionIds.length > 0 ? { mentions: mentionIds } : {}),
      ...(msg.faces && msg.faces.length > 0 ? { faces: msg.faces } : {}),
      ...(msg.mfaces && msg.mfaces.length > 0 ? { mfaces: msg.mfaces } : {}),
      ...(imageRefs.length > 0 || videoRefs.length > 0 || msg.hasVoice !== undefined || msg.voiceTranscript || cards
        ? {
            attachments: {
              ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
              ...(videoRefs.length > 0 ? { videos: videoRefs } : {}),
              ...(msg.hasVoice !== undefined ? { hasVoice: msg.hasVoice } : {}),
              ...(msg.voiceTranscript ? { voiceTranscript: msg.voiceTranscript } : {}),
              ...(cards ? { cards } : {}),
            },
          }
        : {}),
    });
    if (isGroupChatKey(msg.chatKey) && isIgnoredGroupUser(platformOfChatKey(msg.chatKey) ?? "", String(msg.userId))) {
      console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> skip:ignored_user");
      return;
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
      ...(msg.quoted !== undefined ? { quotedAuthor: msg.quoted.nickname } : {}),
      ...(msg.quoted?.fromSelf === true ? { quotedAuthorIsSelf: true } : {}),
      // 策略层补齐跳拍未读要还原 [引用原文] 与「是不是合集父消息」（合集父消息不进裁判旁白、不补齐）
      ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}),
      ...(msg.repliedForward === true || (msg.forwardIds?.length ?? 0) > 0 ? { hasForward: true } : {}),
      ...(msg.senderRole !== undefined ? { senderRole: msg.senderRole } : {}),
      ...(msg.senderTitle !== undefined ? { senderTitle: msg.senderTitle } : {}),
    };
    if (isGroupChatKey(msg.chatKey) && recentEntry.hasForward !== true && msg.forward === undefined) {
      deps.onPolicyInbound?.(msg.chatKey, {
        at: Date.now(),
        userId: String(msg.userId),
        repliedToBot: msg.quoted?.fromSelf === true && mentionTargetsOf(msg.mentions) === undefined,
      });
    }
    const bucket = orderByArrival([...(recent.get(msg.chatKey) ?? []), recentEntry]);
    const cap = recentCap();
    if (bucket.length > cap) bucket.splice(0, bucket.length - cap);
    recent.set(msg.chatKey, bucket);
    mctx.bucket = bucket;
    if (isGroupChatKey(msg.chatKey)) rememberBySender(msg.chatKey, msg.userId, recentEntry);
    if (isGroupChatKey(msg.chatKey)) deps.recordPeerMessage?.(msg.chatKey, recentEntry, msg);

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

    // 主人的 /draw-direct 命令体自带 pos: / neg:（完整提示词，由 commandsStage 的解析器独占）：不做全局直通段剥离，
    // 否则 pos: 段会被提前剥走、/draw-direct 退化为 usage；非主人 /draw-direct 不被命令层受理，照常剥离
    const cmdCandidate = prepareCommandMessage(msg);
    const skipForDrawDirect = isMasterUserOn(masters, platformOfChatKey(msg.chatKey), msg.userId) && cmdCandidate !== null && isDrawDirectCommandText(cmdCandidate.text);
    const bypass = !skipForDrawDirect && bypassAllowed(msg.userId, msg.groupId, masters, bypassGroups, msg.chatKey)
      ? splitBypass(msg.text)
      : null;
    if (bypass) msg.text = bypass.clean || (fish.prompts.messages["bypass_placeholder"] ?? "(draw)");
    mctx.bypass = bypass;

    mctx.burstText = msg.forward !== undefined ? msg.text : backgroundTextOf(msg, fish.prompts.messages);

    await next();
  };

  // ③ 主人 `/` 指令：懒装配 createCommandHandler（首条消息到达时才实例化，零 TDZ 风险）
  let commandHandler: CommandHandler | undefined;

  function handleCommand(msg: ChannelMessage, bypass?: CommandBypass): Promise<string | null> {
    commandHandler ??= createCommandHandler({
      getFish,
      ctx,
      master: masters,
      drawGroups: new Set(drawGroups),
      conversationFor,
      drainLoop,
      scrubRecentMessage,
      getLocalDrawStore: () => localDrawStore,
      drawEnabled: () => fishConfig().config.drawEnabled !== false,
      drawBackend: () => fishConfig().config.drawBackend,
      comfyUrl: () => process.env.COMFYUI_URL,
      localDrawLlmUrl: () => process.env.LOCAL_DRAW_LLM_URL,
      drawRemoteAbort: () => drawRemoteAbort,
      workingTextOf,
      drawStageTextOf,
      homeDir,
      publicizePendingForApproval,
      mediaRoot,
    sandboxRoot,
      setLookDisabled,
      ...(toggleChatDraw ? { toggleChatDraw } : {}),
      ...(chatDrawAllowedGroups ? { chatDrawAllowedGroups } : {}),
      conversationBusy: (convId) => {
        const key = chatKeyFor(convId);
        return conversationBusy(convId) || (key !== undefined && privateBacklog.isPreparing(key));
      },
      compactWithGuard,
      // `/关注` 机械命令：群成员名单校验与名单变更通知，缺省不注入即回 watch_no_members
      ...(groupMembersOf ? { groupMembersOf } : {}),
      ...(onWatchChanged ? { onWatchChanged } : {}),
      // `/截图`（Phase 2 · Task 6）：白名单 / 热配置 / 渲染服务 / 群名四件透传，缺省不注入即回未配置提示
      ...(screenshotGroups ? { screenshotGroups } : {}),
      ...(screenshotConfig ? { screenshotConfig } : {}),
      ...(renderQqScreenshot ? { renderQqScreenshot } : {}),
      ...(groupNameOf ? { groupNameOf } : {}),
      onPersonaSwitched: async (chatKey, persona) => {
        privateBacklog.clearChat(chatKey);
        await onPersonaSwitched?.(chatKey, persona);
      },
      onConversationReset: async (convId) => {
        const key = chatKeyFor(convId);
        if (key) privateBacklog.clearChat(key);
        await onConversationReset?.(convId);
      },
      ...(ehGroups ? { ehGroups } : {}), ...(workerHost ? { workerHost } : {}),
      // `/avscan` 截图搜番机械命令：非主人白名单 = .env GROUPS（与 /截图 同口径透传）
      ...(avscanGroups ? { avscanGroups } : {}),
      ...(browserEnabled ? { browserEnabled } : {}),
      ...(ehChainOf ? { ehChainOf } : {}),
      ...(models ? { models } : {}),
      ...(modelCircuit ? { modelCircuit } : {}),
      ...(recordEhUsage ? { recordEhUsage } : {}),
      ...(sandboxUrl !== undefined ? { sandboxUrl } : {}),
      ...(sandboxClient ? { sandboxClient } : {}),
      // `/eh` 子代理辅助联网搜索（反查中文译名 → EH tag）：凭据与主鱼 search 工具 / 新闻模块同源，未配置时不出现该键
      ...(searchKey !== undefined ? { searchKey } : {}),
      ...(geminiSearch ? { geminiSearch } : {}),
      ...(xSearchProxy !== undefined ? { xSearchProxy } : {}),
      ...(sauceNaoKey !== undefined ? { sauceNaoKey } : {}),
      ...(codingGroups ? { codingGroups } : {}), ...(download ? { download } : {}),
      // 好友白名单私聊自控命令（/help /new /人格）与群聊 `/help` 白名单
      isFriendPrivate: (chatKey) => {
        const addr = parseChatAddress(chatKey);
        return addr?.kind === "private" && isWhitelistedPrivate(addr.platform, addr.id);
      },
      ...(groupsByPlatform.qq !== undefined ? { helpGroups: new Set(groupsByPlatform.qq) } : {}),
    });
    return commandHandler(msg, bypass);
  }

  const commandsStage: Middleware<MessageCtx> = async (mctx, next) => {
    if ((await handleCommand(mctx.msg, mctx.bypass)) !== null) return void repeatEcho.interrupt(mctx.msg.chatKey); // 命令被拦：打断相邻 streak
    await next();
  };

  /** ④ 规则闸：判决留痕；被拦的同发送者 follow-up 并进已有窗口（一组话不拆两轮）。 */
  const gateStage: Middleware<MessageCtx> = async (mctx, next) => {
    const msg = mctx.msg;
    // 必答闸严格回归只有 @：非 @（含引用回复鱼）一律经 gate 放行 free_pass 进自由拍与 engage.policy 评估
    const decision = await gate.decide({ msg });
    const verdict = (decision.enter ? "enter:" : "skip:") + decision.reason;
    console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> " + verdict);
    mctx.decision = decision;

    if (!decision.enter) {
      if (isGroupChatKey(msg.chatKey) && (repeatEcho.interrupt(msg.chatKey), decision.reason !== "ignored_user" && debouncer.pending(msg.chatKey, msg.userId))) {
        debouncer.push({
          msg,
          text: mctx.burstText,
          ...(mctx.bypass ? { payload: payloadOf(mctx.bypass) } : {}),
        });
      }
      return;
    }
    await next();
  };

  /** ⑤ 群消息去向：open 态 free_pass 进 shard 收集器；其余进按发送者的 15 秒窗口。 */
  const groupWindowStage: Middleware<MessageCtx> = async (mctx, next) => {
    const msg = mctx.msg;
    if (!isGroupChatKey(msg.chatKey)) return next();
    const freePass = mctx.decision!.reason === "free_pass" && !debouncer.pending(msg.chatKey, msg.userId); repeatEcho.onGroupMessage(msg, !freePass || Boolean(mctx.bypass)); // 机械复读（+1）：仅纯文本 free_pass 群消息进状态机，其余打断相邻 streak；不影响照常收集 shard
    if (freePass) {
      const collected = collectShard(msg.chatKey, {
        userId: msg.userId,
        nickname: msg.nickname,
        text: mctx.burstText,
        at: Date.now(),
        ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
        ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
        ...(mctx.bypass ? { payload: payloadOf(mctx.bypass) } : {}),
        replyIds: msg.replyIds,
        ...(msg.quoted !== undefined ? { quoted: msg.quoted } : {}), ...(msg.images?.some((img) => Boolean(img.ref)) ? { imageRefs: msg.images.map((img) => img.ref).filter((ref): ref is string => Boolean(ref)) } : {}),
        ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
        ...(mentionTargetsOf(msg.mentions) !== undefined ? { mentionTargets: mentionTargetsOf(msg.mentions) } : {}),
        ...(msg.senderRole !== undefined ? { senderRole: msg.senderRole } : {}), ...(msg.mediaOnly ? { mediaOnly: msg.mediaOnly } : {}),
        ...(msg.senderTitle !== undefined ? { senderTitle: msg.senderTitle } : {}),
      });
      if (!collected) {
        console.log("[fish] gate " + msg.chatKey + " " + msg.nickname.slice(0, 12) + " -> shard:closed_drop");
      }
      return;
    }
    debouncer.push({
      msg,
      text: mctx.burstText,
      ...(mctx.bypass ? { payload: payloadOf(mctx.bypass) } : {}),
      binding: await conversationFor(msg.chatKey),
    });
  };

  function pushPrivateBacklog(chatKey: string, entry: PrivateBacklogEntry): void {
    const { dropped } = privateBacklog.push(chatKey, entry);
    if (dropped > 0) {
      console.warn(`[鱼缸] 私聊待合并队列超上限 ${chatKey}，丢弃最旧 ${dropped} 条`);
    }
  }

  async function runPreparedPrivateBatch(
    chatKey: string,
    conv: Conversation,
    entries: readonly PrivateBacklogEntry[],
    recentBucket: readonly RecentChatMessage[],
    onHandoff: () => void,
  ): Promise<void> {
    const anchor = entries[entries.length - 1]!.msg;
    const burstMessages: BurstMessage[] = entries.map((entry) => {
      const m = entry.msg;
      const targets = mentionTargetsOf(m.mentions);
      return {
        userId: m.userId,
        nickname: m.nickname,
        text: entry.burstText,
        at: Date.now(),
        ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
        ...(m.arrivalSeq !== undefined ? { arrivalSeq: m.arrivalSeq } : {}),
        mentionsBot: false,
        replyIds: m.replyIds ?? [],
        ...(m.quoted !== undefined ? { quoted: m.quoted } : {}),
        ...(m.forward !== undefined ? { forward: m.forward } : {}),
        ...((m.videos?.length || m.quoted?.videos?.length)
          ? { videoRefs: [...(m.videos ?? []), ...(m.quoted?.videos ?? [])].map((v) => v.ref) }
          : {}),
        ...(targets !== undefined ? { mentionTargets: targets } : {}),
        ...(entry.bypass ? { payload: entry.bypass } : {}),
      };
    });

    const memoryText = entries
      .map((entry) => entry.memoryText)
      .filter(Boolean)
      .join("\n");
    const memoryInbound: MemoryInbound = {
      chatKey,
      userId: String(anchor.userId),
      nickname: anchor.nickname,
      text: memoryText,
    };
    const platform = platformOfChatKey(chatKey) ?? "qq";
    const speakers = [{ subject: formatSubjectId(platform, anchor.userId), name: anchor.nickname }];
    for (const name of recentBucket.slice(-4).map((m) => m.nickname)) {
      const qq = nameToQq.get(chatKey)?.get(name);
      if (qq && !speakers.some((s) => s.subject === formatSubjectId(platform, qq))) {
        speakers.push({ subject: formatSubjectId(platform, qq), name });
      }
    }

    const fish = getFish();
    const semanticText = buildSemanticRecallQuery(
      [...entries.map((entry) => entry.memoryText), ...entries.map((entry) => entry.msg.quoted?.text)],
      recentBucket.slice(-3).map((m) => memoryTextOf(m.text)),
    );
    const memoryHint = await fish.recallMemoryHint(conv.id, { speakers, text: memoryInbound.text, semanticText });
    const matchSameSent = async (realPath: string) => {
      if (!hasRecentSentImages(conv.id)) return undefined;
      const hit = matchRecentSentImage(String(conv.id), await computeImageFingerprintCached(realPath));
      return hit ? { ...(hit.caption ? { caption: hit.caption } : {}) } : undefined;
    };
    const plan = await planRoundImages(
      anchor,
      burstMessages,
      mediaRoot,
      inlineVisionOn(chatKey),
      fish.prompts.messages,
      undefined,
      undefined,
      undefined,
      chatSandboxRoot(effectiveSandboxRoot(sandboxRoot, mediaRoot), chatKey),
      matchSameSent, deps.lookupOcr,
    );
    if (plan.sameSentByRef.size > 0) {
      console.log(`[鱼缸] 同图命中 ${chatKey}（${plan.sameSentByRef.size} 张）`);
    }
    const dmBase = withContext(anchor, recentBucket, plan.messages, {
      master: masters,
      messages: fish.prompts.messages,
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      sameSentByRef: plan.sameSentByRef, ocrTexts: plan.ocrTexts, ocrAttachments: plan.ocrAttachments,
    }).content;
    const bypass = mergeBypassPayloads(entries.map((entry) => entry.bypass));
    const reply = entries.some((entry) => (entry.msg.replyIds?.length ?? 0) > 0);
    if (entries.length > 1) {
      console.log(`[鱼缸] 私聊合并 ${chatKey} ${entries.length}条`);
    }
    const roundPromise = submitRound({
      chatKey,
      conv,
      content: assembleRoundContent(
        dmBase,
        {
          tags: plan.tags,
          ...(memoryHint ? { memoryHint } : {}),
        },
        fish.prompts.messages,
      ),
      trigger: {
        messageId: anchor.messageId,
        mentionsBot: entries.some((entry) => entry.msg.mentionsBot),
        userId: anchor.userId,
        kind: "answer",
      },
      reply,
      hasMasterSpeaker: entries.some((entry) => isMasterUserOn(masters, platformOfChatKey(chatKey), entry.msg.userId)), ...(plan.lookHint ? { hasLookImages: true } : {}),
      ...(plan.blocks.length > 0 ? { imageBlocks: plan.blocks } : {}),
      inlineRefs: plan.blocks.length > 0 ? [...plan.numbers.keys()] : [],
      ...(plan.verifiedRefs.length > 0 ? { mediaRefs: plan.verifiedRefs } : {}),
      ...(bypass ? { bypass } : {}),
      memory: { inbound: memoryInbound, speakers },
    });
    // 零间隙锁接力：submitRound 已同步递增 activeSubmitRounds，立即释放 preparing 避免 notifyIdle 互锁
    onHandoff();
    await roundPromise;
  }

  async function flushPrivateBacklog(chatKey: string): Promise<boolean> {
    if (!privateBacklog.has(chatKey)) return false;
    if (!privateBacklog.markPreparing(chatKey)) return false;
    let handedOff = false;
    let sawBusy = false;
    let took = false;
    try {
      const conv = await conversationFor(chatKey);
      if (conversationBusy(conv.id)) {
        sawBusy = true;
        return false;
      }
      const batch = privateBacklog.take(chatKey);
      if (batch.length === 0) return false;
      took = true;
      await runPreparedPrivateBatch(chatKey, conv, batch, recent.get(chatKey) ?? [], () => {
        handedOff = true;
        privateBacklog.clearPreparing(chatKey);
      });
      return true;
    } catch (err) {
      console.error(`[鱼缸] 私聊合并轮失败 ${chatKey}`, err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (!handedOff) {
        privateBacklog.clearPreparing(chatKey);
        // 仅当本批已被 take 消费且期间又有新消息入队时才让出 macrotask 补跑；
        // take 之前失败（如 conversationFor 持续 reject）绝不自旋重排，避免饿死事件循环与 SIGTERM。
        if (took && !sawBusy && privateBacklog.has(chatKey)) {
          setImmediate(() => {
            void flushPrivateBacklog(chatKey);
          });
        }
      }
    }
  }

  /** ⑥ 私聊：空闲首条 0ms 即时触发；准备期与忙时静默攒入待合并队列，解除阻塞后一次性合并成 1 轮。 */
  const privateChatStage: Middleware<MessageCtx> = async (mctx, next) => {
    const msg = mctx.msg;
    if (isGroupChatKey(msg.chatKey)) {
      await next();
      return;
    }
    const entry: PrivateBacklogEntry = {
      msg,
      burstText: mctx.burstText,
      memoryText: rawMemoryText.get(msg) ?? memoryTextOf(msg.text),
      ...(mctx.bypass ? { bypass: payloadOf(mctx.bypass) } : {}),
    };
    if (!privateBacklog.markPreparing(msg.chatKey)) {
      pushPrivateBacklog(msg.chatKey, entry);
      return;
    }
    let handedOff = false;
    let sawBusy = false;
    try {
      const conv = await conversationFor(msg.chatKey);
      if (conversationBusy(conv.id)) {
        sawBusy = true;
        pushPrivateBacklog(msg.chatKey, entry);
        return;
      }
      await runPreparedPrivateBatch(msg.chatKey, conv, [entry], mctx.bucket, () => {
        handedOff = true;
        privateBacklog.clearPreparing(msg.chatKey);
      });
    } finally {
      if (!handedOff) {
        privateBacklog.clearPreparing(msg.chatKey);
        if (!sawBusy && privateBacklog.has(msg.chatKey)) {
          queueMicrotask(() => {
            void flushPrivateBacklog(msg.chatKey);
          });
        }
      }
    }
  };

  /** 入站接线：所有平台的入站消息经 registry 汇流进 app 的中间件链；错误在最外层统一留痕。 */
  function listenMessages(app: { dispatch(ctx: MessageCtx): Promise<void> }): () => void {
    return () => {
      registry.onMessage((message) => {
        void app.dispatch(createMessageCtx(message)).catch((error: unknown) => {
          console.error("[鱼缸] 处理消息失败", error instanceof Error ? error.message : error);
        });
      });
    };
  }

  return {
    debouncer, repeatEcho,
    setFlushSink,
    normalizeInbound,
    commandsStage,
    gateStage,
    groupWindowStage,
    privateChatStage,
    flushPrivateBacklog,
    isPrivatePreparing: (chatKey) => privateBacklog.isPreparing(chatKey),
    hasPrivateBacklogPending: () => privateBacklog.hasPendingWork(),
    scrubPrivateBacklog: (chatKey, messageId, arrivalSeq) =>
      privateBacklog.scrubMessage(chatKey, messageId, arrivalSeq),
    clearPrivateBacklog: (chatKey) => {
      if (chatKey !== undefined) privateBacklog.clearChat(chatKey);
      else privateBacklog.clearAll();
    },
    listenMessages,
  };
}
