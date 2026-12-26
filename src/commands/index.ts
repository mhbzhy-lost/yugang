/**
 * 机械 `/` 指令统一路由器（闸前通道，不进模型、不进 gate、不进 conversation）。
 *
 * 拦截顺序本身就是权限闸（Review Focus #3），不得调换：
 *   ① 非 `/` 且非 /meta、非带 [图片 ...] 占位符前缀的 /draw、非引用回复自动带 `@被引作者 /eh …` 前缀的 /eh → 放行给闸前链路；
 *   ② /draw → 主人或 DRAW_GROUPS 白名单群放行（命中即同步剔除 recent，再取回执会话，防敏感描述泄入云端）；非白名单非主人 null；
 *   ②b /截图（别名 /screenshot）→ 仅 QQ 群聊：主人或 GROUPS 白名单群放行（同槽位同步剔除 recent）；
 *      私聊 / 微信 / 非白名单群静默 null；
 *   ②c /eh → 主人或 EH_GROUPS 白名单群放行（同步剔除 recent，直调本地 EH 子代理，绕开主鱼审查；引用回复时把被引原文
 *      作为独立引用上下文交给子代理，不并进 task）；
 *      非白名单非主人静默 null；
 *   ②d /avscan → 主人任意会话、非主人仅 GROUPS 白名单群放行（同步剔除 recent，压图后直调 avscan.cc 截图搜番，
 *      经 outbox 回纯文字 + 链接）；私聊 / 非白名单群非主人静默 null；
 *   ②e /coding → 主人任意会话、非主人仅 QQ 平台 GROUPS 白名单群放行：命中即同步剔除 recent 并原子抢占 chatKey 单飞锁
 *      （抢不到：取回执会话后回 coding_in_flight，不碰在途会话），再取回执会话直通 Coding 运行器（闸前直通，不进主鱼上下文）；
 *      微信群同 ID / 私聊非主人静默 null；
 *   ③ 非主人其余一律静默 null（不剔除 recent）；
 *   ④ 先取回执落点会话（切换人格前定落点）；
 *   ⑤ 主人 /draw-direct；⑥ 主人 /meta；
 *   ⑦ 主人 /记忆、管理命令与未知 `/xxx`。
 * 全部回执经 fish.enqueue 入 outbox（唯一出口），幂等键前缀：cmd-draw（-work / -stage）/
 * cmd-draw-direct（-work / -stage）/ cmd-screenshot（-note）/ cmd-coding（-lead / -card / -text）/ cmd-meta / cmd / opener。
 * 宿主 runtime 只做懒取值依赖装配。
 */
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import type { RecentChatMessage } from "../qq/debounce.ts";
import type { splitBypass } from "../qq/bypass.ts";
import type { CompactResult } from "../compact.ts";
import type { MemoryApprovalPreparation } from "../memory/index.ts";
import { parseMemoryCommand } from "../memory/index.ts";
import type { DrawStage } from "../tools/draw/engine.ts";
import type { DrawWorkingVariant } from "../tools/draw/backends/types.ts";
import type { LocalDrawSessionStore } from "../tools/draw/local-llm.ts";
import {
  drawCommandAllowed,
  extractDrawImageRefs,
  isDrawCommandText,
  parseDrawCommand,
  parseDrawDirectCommand,
  runLocalDrawCommand,
  runLocalDrawDirectCommand,
  type LocalDrawBypass,
  type LocalDrawCommandDeps,
  type LocalDrawCommandResult,
} from "./draw.ts";
import { extractMetaReplyItems, isMetaCommand } from "./meta.ts";
import { runMemoryCommand, type MemoryCommandDeps } from "./memory.ts";
import { runAdminCommand, runFriendPrivateCommand, isFriendPrivateSelfCommand, type AdminCommandDeps } from "./admin.ts";
import {
  HELP_DEFAULT_COOLDOWN_SECONDS,
  helpCommandAllowed,
  isHelpCommand,
  renderHelpText,
  sharedHelpCooldown,
  tryConsumeHelpCooldown,
  type HelpCooldown,
} from "./help.ts";
import { parseScreenshotCommand, runScreenshotCommand, screenshotCommandAllowed, type ScreenshotCooldown } from "./screenshot.ts";
import {
  ehCommandAllowed,
  isEhCommandText,
  parseEhCommand,
  runEhCommand as defaultRunEhCommand,
  type EhCommandDeps,
  type EhCommandInput,
} from "./eh.ts";
import {
  AVSCAN_DEFAULT_COOLDOWN_SECONDS,
  avscanCommandAllowed,
  isAvscanCommandText,
  parseAvscanCommand,
  runAvscanCommand as defaultRunAvscanCommand,
  type AvscanCommandInput,
  type AvscanCommandDeps,
  type AvscanCooldown,
  type AvscanSearchFn,
  type AvscanShrinkFn,
} from "./avscan.ts";
import { parseWatchCommand, runWatchCommand, type WatchCommandDeps } from "./watch.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { EhHttpFetch } from "../tools/eh_browse/eh-http.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import type { RenderQqScreenshot } from "../screenshot/index.ts";
import type { ScreenshotConfig } from "../fish-config.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import { baseChatKey, isGroupChatKey, isMasterUserOn, isPrivateChatKey, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { prepareCommandMessage } from "./group-mention.ts";
import { dispatchDownloadCommand, parseDownloadCommand, sharedDownloadInFlight, type DownloadHostDeps, type runDownloadCommand as defaultRunDownloadCommand } from "./download.ts";
import { codingCommandAllowed, isCodingCommandText, parseCodingCommand, releaseCodingLock, replyCodingInFlight, runCodingCommand as defaultRunCodingCommand, sharedCodingInFlight, tryAcquireCodingLock, type CodingCommandDeps, type CodingHostDeps } from "./coding.ts";

export type CommandBypass = ReturnType<typeof splitBypass> | null | undefined;

export interface CommandHandlerDeps extends MemoryCommandDeps, AdminCommandDeps, WatchCommandDeps {
  /** DATA_HOME：缺省 Danbooru 词表路径（<homeDir>/danbooru.csv）。 */
  homeDir: string;
  /** 主人账号：身份闸唯一来源（执行期每次比较）。旧形态为 MASTER_QQ 单字符串（视作 QQ 主人）；
   *  多平台传 MasterMap，按消息所在平台取主人号（QQ 主人号在微信会话不算主人）。 */
  master: string | MasterMap;
  /** DRAW_GROUPS 白名单群号：非主人仅在这些群可用 /draw。 */
  drawGroups: ReadonlySet<string>;
  /** 可选：判定一个私聊 chatKey 是否在非主人好友白名单内（热配置现读，放行 /help、/new、/人格、/chat-draw）。 */
  isFriendPrivate?: (chatKey: string) => boolean;
  /** 可选：允许非主人群友发 `/chat-draw` 开关聊图模式的白名单 QQ 群号集合（热配置现读；缺省空集 = 仅主人可用）。 */
  chatDrawAllowedGroups?: () => ReadonlySet<string>;
  /** 可选：允许非主人在群内触发 `/help` 的白名单群集合（通常同 .env GROUPS；缺省仅主人可用）。 */
  helpGroups?: ReadonlySet<string>;
  /** 可选：`/help` 非主人冷却表与秒数覆盖（测试注入用，生产默认共享表 + 30 秒）。 */
  helpCooldown?: HelpCooldown;
  helpCooldownSeconds?: number;
  helpNow?: () => number;
  /** 取（或创建）某个群的当前人格会话：机械回执的落点。 */
  conversationFor: (chatKey: string) => Promise<Conversation>;
  /** 把 outbox 里排队的消息发出去（宿主 drainLoop）。 */
  drainLoop: () => Promise<void>;
  /** 命中 /draw、/draw-direct、/meta 后从 recent / recentBySender 剔除原文。 */
  scrubRecentMessage: (chatKey: string, userId: number | string, messageId?: string | number, arrivalSeq?: number) => void;
  /** 懒取值：/draw 的带会话增量上下文 store。 */
  getLocalDrawStore: () => LocalDrawSessionStore;
  drawEnabled: () => boolean;
  drawBackend: () => string;
  comfyUrl: () => string | undefined;
  localDrawLlmUrl: () => string | undefined;
  /** 可选：Danbooru 词表路径（缺省回落 join(deps.homeDir, "danbooru.csv")）。 */
  tagsCsv?: string;
  /** 进程停机时中止在途本地画图的控制器（signal 与 aborted 判定同源）。 */
  drawRemoteAbort: () => AbortController;
  workingTextOf: (variant: DrawWorkingVariant) => string;
  drawStageTextOf: (stage: DrawStage) => string;
  /** 测试注入：替换真实出图管线（缺省走 runLocalDrawCommand / runLocalDrawDirectCommand）。 */
  runLocalDraw?: typeof runLocalDrawCommand;
  runLocalDrawDirect?: typeof runLocalDrawDirectCommand;
  /** 非主人可用 `/截图` 的 QQ 群号白名单（宿主注入 `.env GROUPS`；缺省空集 = 任意 QQ 群）。 */
  screenshotGroups?: ReadonlySet<string>;
  /** 懒取值 `screenshot` 热配置（enabled / maxMessages / cooldownSeconds / defaultTheme）。 */
  screenshotConfig?: () => ScreenshotConfig;
  /** 消息截图服务（RENDERER_URL 未配置时为空：命令回未配置提示，不崩）。 */
  renderQqScreenshot?: RenderQqScreenshot;
  /** 顶栏群名（可选；缺省由取材层从消息 group_name 补）。 */
  groupNameOf?: (chatKey: string) => string | undefined;
  /** 测试注入：替换进程级默认冷却表。 */
  screenshotCooldown?: ScreenshotCooldown;
  /** EH_GROUPS 白名单群号：非主人仅在这些群可用 /eh（缺省空集 = 仅主人可用）。 */
  ehGroups?: ReadonlySet<string>;
  /** GROUPS 白名单群号：非主人仅在这些 QQ 群可用 /avscan（缺省空集 = 任意 QQ 群；私聊 / 微信非主人一律不放行）。 */
  avscanGroups?: ReadonlySet<string>;
  /** 测试注入：替换 /avscan 进程级默认冷却表 / 秒数 / 时钟。 */
  avscanCooldown?: AvscanCooldown;
  avscanCooldownSeconds?: number;
  avscanNow?: () => number;
  /** 测试注入：替换 /avscan 的上游搜索与压图。 */
  avscanSearch?: AvscanSearchFn;
  shrinkAvscanImage?: AvscanShrinkFn;
  /** 测试注入：替换默认 runAvscanCommand。 */
  runAvscanCommand?: (input: AvscanCommandInput, deps: AvscanCommandDeps) => Promise<string>;
  /** 测试注入：替换默认 runEhCommand。 */
  runEhCommand?: (input: EhCommandInput, deps: EhCommandDeps) => Promise<string>;
  /** chatKey → eh 角色候选链。 */
  ehChainOf?: (chatKey: string) => readonly SubagentModelRef[];
  /** EH 浏览热开关。 */
  browserEnabled?: () => boolean;
  /** 运行器模型池与共享熔断器。 */
  models?: SubagentModels;
  modelCircuit?: ModelCircuitBreaker;
  agentsRoot?: string;
  ehFetch?: EhHttpFetch;
  recordEhUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  /** `/eh` 子代理的受控沙盒（`${conversationId}#eh` 命名空间，按群复用）：与主鱼 sandbox_* 同源取 SANDBOX_URL；测试注入 sandboxClient 桩。 */
  sandboxUrl?: string;
  sandboxClient?: SandboxClient;
  /** 按会话持久沙盒根目录（`<sandboxRoot>/<chatDir>/`）。 */
  sandboxRoot?: string;
  /** `/eh` 子代理辅助联网搜索 `search`（反查中文译名 → EH tag）：与主鱼 search 工具 / 新闻模块同源取凭据，未配置时不出现该键。 */
  searchKey?: string;
  geminiSearch?: GeminiSearchConfig;
  xSearchProxy?: string;
  /** `/eh` 子代理以图反查 `saucenao` 的凭据（auth.json 的 saucenao.key）；未配置时不出现该键。 */
  sauceNaoKey?: string;
  /** 非主人可用 `/coding` 的 QQ 群号白名单（宿主注入 `.env GROUPS`；缺省空集 = 没有群可用，fail-closed）。 */
  codingGroups?: ReadonlySet<string>;
  /** `/coding` 宿主依赖（热配置 / 会话存储 / 模型链 / 渲染 / 表情状态灯）；缺省不注入即不执行运行器。 */
  coding?: CodingHostDeps;
  /** `/coding` 单飞锁（缺省模块级）。 */
  codingInFlight?: Set<string>;
  /** 测试注入：替换默认 runCodingCommand。 */
  runCodingCommand?: typeof defaultRunCodingCommand;
  download?: DownloadHostDeps; downloadInFlight?: Set<string>; runDownloadCommand?: typeof defaultRunDownloadCommand;
}

/** /截图 白名单缺省值：未注入即任意 QQ 群（主人判定仍在 screenshotCommandAllowed 内）。 */
const EMPTY_GROUPS: ReadonlySet<string> = new Set<string>();

export type CommandHandler = (msg: ChannelMessage, bypass?: CommandBypass) => Promise<string | null>;

/** splitBypass 剥离段 → LocalDrawBypass：只取 pos / neg 两个直通段（丢弃已替换成占位的 clean 文本），空段不传。 */
function toLocalDrawBypass(bypass: CommandBypass): LocalDrawBypass | null {
  if (!bypass) return null;
  return {
    ...(bypass.pos ? { pos: bypass.pos } : {}),
    ...(bypass.neg ? { neg: bypass.neg } : {}),
  };
}

/** /draw 与 /draw-direct 共用的出图依赖装配：热开关、端点、起笔 / 阶段进度回执与停机中止信号。 */
function drawDepsOf(
  deps: CommandHandlerDeps,
  conv: Conversation,
  cmdKey: string,
  keyPrefix: "cmd-draw" | "cmd-draw-direct",
  sentStages: Set<string>,
): Omit<LocalDrawCommandDeps, "store" | "prompts"> {
  const label = keyPrefix === "cmd-draw" ? "/draw" : "/draw-direct";
  const progressDeps: Pick<LocalDrawCommandDeps, "onWorking" | "onStage" | "signal"> = {
    onWorking: (variant) => {
      if (deps.drawRemoteAbort().signal.aborted) return;
      const workText = deps.workingTextOf(variant);
      if (!workText) return;
      void deps.getFish().enqueue(conv.id, { items: [workText], at: Date.now(), key: `${keyPrefix}-work:${cmdKey}` })
        .then(() => deps.drainLoop())
        .catch((error: unknown) => console.error(`[fish] ${label} working drain failed`, error instanceof Error ? error.message : error));
    },
    onStage: (stage) => {
      if (deps.drawRemoteAbort().signal.aborted || sentStages.has(stage)) return;
      sentStages.add(stage);
      const stageText = deps.drawStageTextOf(stage);
      if (!stageText) return;
      void deps.getFish().enqueue(conv.id, { items: [stageText], at: Date.now(), key: `${keyPrefix}-stage:${cmdKey}:${stage}` })
        .then(() => deps.drainLoop())
        .catch((error: unknown) => console.error(`[fish] ${label} stage drain failed`, error instanceof Error ? error.message : error));
    },
    signal: deps.drawRemoteAbort().signal,
  };
  return {
    mediaRoot: deps.mediaRoot,
    ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
    tagsCsv: deps.tagsCsv ?? join(deps.homeDir, "danbooru.csv"),
    drawEnabled: deps.drawEnabled,
    drawBackend: deps.drawBackend,
    comfyUrl: deps.comfyUrl(),
    localDrawLlmUrl: deps.localDrawLlmUrl(),
    ...progressDeps,
  };
}

/** 出图结果入 outbox：纯图不引用（仍带 quoteId 供软引用命中），带文字则强引用；停机中止返回标记。 */
async function sendDrawResult(
  deps: CommandHandlerDeps,
  conv: Conversation,
  msg: ChannelMessage,
  drawResult: LocalDrawCommandResult,
  keyPrefix: "cmd-draw" | "cmd-draw-direct",
): Promise<string> {
  if (deps.drawRemoteAbort().signal.aborted) return "[draw-aborted]";
  const fish = deps.getFish();
  const key = `${keyPrefix}:${msg.messageId ?? Date.now()}`;
  if (drawResult.media && !drawResult.text) {
    await fish.enqueue(conv.id, {
      items: [],
      media: drawResult.media,
      quote: false,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      at: Date.now(),
      key,
    });
    await deps.drainLoop();
    return "[draw]";
  }
  const replyText = drawResult.text ?? "";
  await fish.enqueue(conv.id, {
    items: [replyText],
    quote: true,
    quoteId: msg.messageId,
    quoteForce: true,
    at: Date.now(),
    key,
  });
  await deps.drainLoop();
  return replyText;
}

/** 统一机械命令入口（平台无关消息）：返回回执文本表示已拦截（不再进闸前链路），返回 null 表示放行。 */
export function createCommandHandler(deps: CommandHandlerDeps): CommandHandler {
  return async function handleCommand(rawMsg: ChannelMessage, bypass?: CommandBypass): Promise<string | null> {
    const msg = prepareCommandMessage(rawMsg);
    if (!msg) return null;
    // ① 非 `/` 且非 /meta（/meta 可带 [图片 ...] 占位符前缀）、非带占位符前缀的 /draw、非带占位符前缀的 /avscan、
   //   /draw-direct 保持 ^ 锚定不剥占位符，带图前缀的 /draw-direct 不在此被拦。
    //   手机 QQ 引用回复群友再发 `/eh …` 时正文是 `@被引作者 /eh …`（不以 / 开头）：只有 @ 精确匹配被引作者才算 /eh，放行到 ②c。
    const isMetaCmd = isMetaCommand(msg.text);
    const isDrawCmd = isDrawCommandText(msg.text);
    const isAvscanCmd = isAvscanCommandText(msg.text, msg.quoted?.userId);
    const isCodingCmd = isCodingCommandText(msg.text, msg.quoted?.userId, msg.mentionsBot);
    const isEhCmd = isEhCommandText(msg.text, msg.quoted?.userId);
    const downloadCmd = parseDownloadCommand(msg.text, msg.quoted?.userId, msg.mentions, msg.mentionsBot);
    const watchCmd = parseWatchCommand(msg.text, msg.quoted?.userId);
    if (!msg.text.startsWith("/") && !isMetaCmd && !isDrawCmd && !isAvscanCmd && !isCodingCmd && !isEhCmd && downloadCmd === null && watchCmd === null) return null;
    // 主人判定按消息所在平台取号（isMasterUserOn）：平台无法判定时只在恰好配了一个平台的主人时回退比对
    const isMaster = isMasterUserOn(deps.master, platformOfChatKey(msg.chatKey), msg.userId);
    const fish = deps.getFish();

    // ② /draw 机械命令（主人或 DRAW_GROUPS 白名单群，闸前直通本地无审查 Anima 链路，不进云端主模型）：
    //   命中后立即（同步，在 await conversationFor 之前）从 recent / recentBySender 剔除原文，杜绝异步窗口里
    //   后续群聊把敏感描述带给云端模型；本轮附图 / 引用图只以安全 inbound/* 交给本地 look，零云端出境。
    const drawCommand = parseDrawCommand(msg.text);
    if (drawCommand) {
      if (!drawCommandAllowed(msg.userId, msg.groupId, deps.master, Array.from(deps.drawGroups), platformOfChatKey(msg.chatKey))) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      const cmdKey = String(msg.messageId ?? Date.now());
      const sessionKey = isGroupChatKey(msg.chatKey) ? `${msg.chatKey}:${msg.userId}` : msg.chatKey;
      const drawResult = await (deps.runLocalDraw ?? runLocalDrawCommand)(
        { ...drawDepsOf(deps, conv, cmdKey, "cmd-draw", new Set<string>()), prompts: fish.prompts, store: deps.getLocalDrawStore() },
        {
          chatKey: msg.chatKey,
          sessionKey,
          command: drawCommand,
          bypass: toLocalDrawBypass(bypass),
          imageRefs: extractDrawImageRefs(msg.text, msg.quoted?.images),
        },
      );
      return sendDrawResult(deps, conv, msg, drawResult, "cmd-draw");
    }

    // ②b /截图 机械命令（仅 QQ 群聊：主人或 GROUPS 白名单群）：与 /draw 同槽位——命中即同步剔除 recent
    //   （命令原文不进云端），再取回执会话；私聊 / 微信 / 非白名单群一律静默 null（不 scrub、不回执）。
    const screenshotArgs = parseScreenshotCommand(msg.text);
    if (screenshotArgs) {
      if (!screenshotCommandAllowed(msg, deps.screenshotGroups ?? EMPTY_GROUPS, deps.master)) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      return runScreenshotCommand(
        // 停机中止信号与 /draw 同源（drawRemoteAbort）：已中止 / 中途被中止时命令回 [screenshot-aborted]，零入队
        { msg, conv, args: screenshotArgs, cmdKey: String(msg.messageId ?? Date.now()), signal: deps.drawRemoteAbort().signal },
        {
          getFish: () => fish,
          master: deps.master,
          screenshotGroups: deps.screenshotGroups ?? EMPTY_GROUPS,
          ...(deps.screenshotConfig ? { config: deps.screenshotConfig } : {}),
          ...(deps.renderQqScreenshot ? { render: deps.renderQqScreenshot } : {}),
          ...(deps.groupNameOf ? { groupNameOf: deps.groupNameOf } : {}),
          drainLoop: deps.drainLoop,
          ...(deps.screenshotCooldown ? { cooldown: deps.screenshotCooldown } : {}),
        },
      );
    }

    // ②c /eh 机械直通命令（主人或 EH_GROUPS 白名单群）：命中且放行时在 await conversationFor 前同步 scrub，
    //   直调本地 EH 子代理经 outbox 直发，绕开云端主鱼审查；非白名单非主人静默 null（不 scrub、不入队）。
    // 手机 QQ 引用回复自动带上的被引作者 @ 前缀：仅精确匹配 msg.quoted.userId 时剥离（普通 `@某人 /eh` 不算本命令）
    const ehCommand = parseEhCommand(msg.text, msg.quoted?.userId);
    if (ehCommand) {
      if (!ehCommandAllowed(msg.userId, msg.groupId, deps.master, deps.ehGroups ?? EMPTY_GROUPS, platformOfChatKey(msg.chatKey))) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      return (deps.runEhCommand ?? defaultRunEhCommand)(
        { msg, conv, command: ehCommand, signal: deps.drawRemoteAbort().signal },
        {
          getFish: () => fish,
          drainLoop: deps.drainLoop,
          mediaRoot: deps.mediaRoot,
          ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
          ...(deps.agentsRoot ? { agentsRoot: deps.agentsRoot } : {}),
          ...(deps.browserEnabled ? { browserEnabled: deps.browserEnabled } : {}),
          ...(deps.ehChainOf ? { ehChainOf: deps.ehChainOf } : {}),
          ...(deps.models ? { models: deps.models } : {}),
          ...(deps.modelCircuit ? { modelCircuit: deps.modelCircuit } : {}),
          ...(deps.ehFetch ? { ehFetch: deps.ehFetch } : {}),
          ...(deps.recordEhUsage ? { recordUsage: deps.recordEhUsage } : {}),
          ...(deps.sandboxUrl !== undefined ? { sandboxUrl: deps.sandboxUrl } : {}),
          ...(deps.sandboxClient ? { sandboxClient: deps.sandboxClient } : {}),
          ...(deps.searchKey !== undefined ? { searchKey: deps.searchKey } : {}),
          ...(deps.geminiSearch ? { geminiSearch: deps.geminiSearch } : {}),
          ...(deps.xSearchProxy !== undefined ? { xSearchProxy: deps.xSearchProxy } : {}),
          ...(deps.sauceNaoKey !== undefined ? { sauceNaoKey: deps.sauceNaoKey } : {}),
        },
      );
    }

    // ②d /avscan 机械命令（截图搜番）：主人任意会话、非主人仅 GROUPS 白名单群放行；命中且放行时在 await conversationFor 前
    //   同步 scrub（命令原文与图片占位符不进云端），压图后直调 avscan.cc，经 outbox 回纯文字 + 链接；私聊 / 非白名单群非主人静默 null。
    const avscanCommand = parseAvscanCommand(msg.text, msg.quoted?.userId);
    if (avscanCommand) {
      if (!avscanCommandAllowed(msg, deps.avscanGroups ?? EMPTY_GROUPS, deps.master)) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      return (deps.runAvscanCommand ?? defaultRunAvscanCommand)(
        { msg, conv, command: avscanCommand, signal: deps.drawRemoteAbort().signal },
        {
          getFish: () => fish,
          drainLoop: deps.drainLoop,
          mediaRoot: deps.mediaRoot,
          ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
          master: deps.master,
          ...(deps.avscanCooldown ? { cooldown: deps.avscanCooldown } : {}),
          ...(deps.avscanCooldownSeconds !== undefined ? { cooldownSeconds: deps.avscanCooldownSeconds } : {}),
          ...(deps.avscanNow ? { now: deps.avscanNow } : {}),
          ...(deps.avscanSearch ? { search: deps.avscanSearch } : {}),
          ...(deps.shrinkAvscanImage ? { shrink: deps.shrinkAvscanImage } : {}),
        },
      );
    }

    // ②e /coding 闸前直通命令（主人任意会话、非主人仅 QQ 平台 GROUPS 白名单群）：命中且放行时在首个 await 前同步依次
    //   scrub（命令原文与图片占位符不进云端）与原子抢占 chatKey 单飞锁；抢不到锁时取回执会话后回 coding_in_flight，
    //   绝不碰在途会话历史；抢到则取回执会话直通 Coding 运行器。取会话本身也在锁的 try/finally 内（取会话失败同样释放），
    //   只有抢到锁的那条才释放。微信群同 ID / 私聊非主人静默 null。
    const codingCommand = parseCodingCommand(msg.text, msg.quoted?.userId, msg.mentionsBot);
    if (codingCommand) {
      if (!codingCommandAllowed(msg, deps.master, deps.codingGroups ?? EMPTY_GROUPS)) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const inFlight = deps.codingInFlight ?? sharedCodingInFlight();
      const locked = tryAcquireCodingLock(msg.chatKey, inFlight);
      try {
        const conv = await deps.conversationFor(msg.chatKey);
        if (!locked) return replyCodingInFlight({ msg, conv, command: codingCommand, signal: deps.drawRemoteAbort().signal }, { getFish: () => fish, drainLoop: deps.drainLoop });
        const host = deps.coding;
        if (!host) return null;
        return await (deps.runCodingCommand ?? defaultRunCodingCommand)(
          { msg, conv, command: codingCommand, signal: deps.drawRemoteAbort().signal },
          { ...host, getFish: () => fish, drainLoop: deps.drainLoop, master: deps.master },
        );
      } finally {
        if (locked) releaseCodingLock(msg.chatKey, inFlight);
      }
    }

    // ②f /help（别名 /帮助）机械命令：按当前场景（主人私聊 / 好友白名单私聊 / 白名单群聊）动态展示可用指令与能力；
    //   陌生私聊与非白名单群聊一律静默 null（不 scrub、不暴露信息）。
    if (isHelpCommand(msg.text)) {
      const helpCtx = {
        msg,
        master: deps.master,
        ...(deps.isFriendPrivate ? { isFriendPrivate: deps.isFriendPrivate } : {}),
        ...(deps.helpGroups ? { allowedGroups: deps.helpGroups } : {}),
        drawGroups: deps.drawGroups,
        screenshotGroups: deps.screenshotGroups ?? EMPTY_GROUPS,
        ehGroups: deps.ehGroups ?? EMPTY_GROUPS,
        avscanGroups: deps.avscanGroups ?? EMPTY_GROUPS,
        codingGroups: deps.codingGroups ?? EMPTY_GROUPS,
        chatDrawGroups: deps.chatDrawAllowedGroups?.() ?? EMPTY_GROUPS,
      };
      if (!helpCommandAllowed(helpCtx)) return null;
      // 非主人触发 `/help` 受会话级冷却约束（主人豁免），冷却内静默不刷屏
      if (
        !isMaster &&
        !tryConsumeHelpCooldown(
          msg.chatKey,
          deps.helpCooldown ?? sharedHelpCooldown(),
          deps.helpCooldownSeconds ?? HELP_DEFAULT_COOLDOWN_SECONDS,
          deps.helpNow?.() ?? Date.now(),
        )
      ) {
        return null;
      }
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      const text = renderHelpText({ ...helpCtx, messages: fish.prompts.messages });
      await fish.enqueue(conv.id, {
        items: [text],
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `cmd-help:${msg.messageId ?? Date.now()}`,
      });
      await deps.drainLoop();
      return text;
    }

    // ②f-2 `/chat-draw` 聊图极速模式状态切换：主人任意会话、白名单好友私聊、或 chatDraw.allowedGroups 白名单群放行；
    //   其余非主人一律静默 null（不 scrub、不写配置）。
    if (/^\/chat-draw$/i.test(msg.text.trim())) {
      const allowed =
        isMaster
        || (isPrivateChatKey(msg.chatKey) && deps.isFriendPrivate?.(msg.chatKey) === true)
        || (isGroupChatKey(msg.chatKey) && msg.groupId !== undefined && deps.chatDrawAllowedGroups?.().has(String(msg.groupId)) === true);
      if (!allowed) return null;
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const conv = await deps.conversationFor(msg.chatKey);
      const enabled = deps.toggleChatDraw?.(baseChatKey(msg.chatKey)) === true;
      const text = (enabled ? fish.prompts.messages["cmd_chat_draw_on"] : fish.prompts.messages["cmd_chat_draw_off"]) ?? "";
      await fish.enqueue(conv.id, {
        items: [text],
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `cmd:${msg.messageId ?? Date.now()}`,
      });
      await deps.drainLoop();
      return text;
    }

    // ②g 好友白名单私聊自控命令：仅当非主人私聊命中热配置白名单时放行 /new 与 /人格（查/切），绝不落入主人全量 admin
    if (!isMaster && isPrivateChatKey(msg.chatKey) && deps.isFriendPrivate?.(msg.chatKey) === true && isFriendPrivateSelfCommand(msg.text)) {
      const conv = await deps.conversationFor(msg.chatKey);
      const friendRes = await runFriendPrivateCommand(deps, conv, msg);
      if (friendRes !== null) {
        await fish.enqueue(conv.id, {
          items: [friendRes.text],
          ...(friendRes.media ? { media: friendRes.media } : {}),
          quote: true,
          quoteId: msg.messageId,
          quoteForce: true,
          at: Date.now(),
          key: `cmd:${msg.messageId ?? Date.now()}`,
        });
        if (friendRes.opener) {
          await fish.enqueue(conv.id, {
            items: [friendRes.opener],
            quote: false,
            at: Date.now(),
            key: `opener:${msg.messageId ?? Date.now()}`,
          });
        }
        await deps.drainLoop();
        return friendRes.text;
      }
    }

    // ③ 非主人其余一律静默（不剔除 recent、不写任何状态）
    if (!isMaster) return null;
    if (downloadCmd !== null && deps.download) {
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      return dispatchDownloadCommand({ msg, command: downloadCmd, inFlight: deps.downloadInFlight ?? sharedDownloadInFlight(), host: deps.download, run: deps.runDownloadCommand, conversationFor: deps.conversationFor, getFish: deps.getFish, drainLoop: deps.drainLoop, signal: deps.drawRemoteAbort().signal });
    }

    // `/关注` / `/取消关注` 写库类命令同步 scrub（与 /coding 同款，命令原文不进旁听簿）；`/关注列表` 只读不 scrub
    if (watchCmd !== null && watchCmd.action !== "list") {
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
    }

    // ④ 切换人格前先定回执落点
    const conv = await deps.conversationFor(msg.chatKey);

    // ⑤ /draw-direct 直通画图（仅主人）：prompt 由主人直给、闸前直通本地 Anima 链路，本地轻量 LLM
    //   只按前置参数挑 LoRA / 比例 / 底模 / 档位；与 /draw 共用同一单飞锁、热开关、进度回执、
    //   落盘与 outbox 发图。
    const drawDirectCommand = parseDrawDirectCommand(msg.text);
    if (drawDirectCommand) {
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const cmdKey = String(msg.messageId ?? Date.now());
      const drawResult = await (deps.runLocalDrawDirect ?? runLocalDrawDirectCommand)(
        { ...drawDepsOf(deps, conv, cmdKey, "cmd-draw-direct", new Set<string>()), prompts: fish.prompts },
        { chatKey: msg.chatKey, command: drawDirectCommand, bypass: toLocalDrawBypass(bypass) },
      );
      return sendDrawResult(deps, conv, msg, drawResult, "cmd-draw-direct");
    }

    // ⑥ /meta 机械命令（仅主人，闸前纯本地提取 PNG 正向 prompt，不进云端主模型、零 base64 注入）：
    //   识别与提取在 src/commands/meta.ts；这里只负责剔除 recent 与经 outbox 发回执。
    if (isMetaCmd) {
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const items = extractMetaReplyItems({
        text: msg.text,
        quotedImages: msg.quoted?.images,
        mediaRoot: deps.mediaRoot,
        ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
        chatKey: msg.chatKey,
        messages: fish.prompts.messages,
      });
      await fish.enqueue(conv.id, {
        items,
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `cmd-meta:${msg.messageId ?? Date.now()}`,
      });
      await deps.drainLoop();
      return items[0] ?? "[meta]";
    }

    // ⑦ 主人 /记忆（审批调度见 memory.ts）、/关注（watch.ts）、管理命令与未知 /xxx（admin.ts）：统一经下方通用尾部入 outbox
    let text: string;
    let media: string | undefined;
    let opener: string | undefined;
    const memoryCommand = parseMemoryCommand(msg.text);
    if (memoryCommand) {
      text = await runMemoryCommand(deps, msg, memoryCommand);
    } else if (watchCmd !== null) {
      text = await runWatchCommand(deps, conv, msg, watchCmd);
    } else {
      const admin = await runAdminCommand(deps, conv, msg);
      text = admin.text;
      media = admin.media;
      opener = admin.opener;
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
    // 开场白紧随回执（同一会话、同一 outbox，顺序即发送顺序）；无 opener 的人格不补发。
    // 不带图不引用；幂等键前缀区别于回执。
    if (opener) {
      await fish.enqueue(conv.id, {
        items: [opener],
        quote: false,
        at: Date.now(),
        key: `opener:${msg.messageId ?? Date.now()}`,
      });
    }
    await deps.drainLoop();
    return text;
  };
}

export { isMetaCommand };
export type { AvscanCommandDeps, MemoryCommandDeps, AdminCommandDeps };
