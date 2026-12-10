/**
 * 机械 `/` 指令统一路由器（闸前通道，不进模型、不进 gate、不进 conversation）。
 *
 * 拦截顺序本身就是权限闸（Review Focus #3），不得调换：
 *   ① 非 `/` 且非 /meta → 放行给闸前链路；
 *   ② 非主人 /评 → 群内回 eval_rejected（强引用）、私聊静默 null（gate 对陌生人私聊零回应）；
 *   ③ /draw → 主人或 DRAW_GROUPS 白名单群放行（命中即剔除 recent，防敏感描述泄入云端）；非白名单非主人 null；
 *   ④ 非主人其余一律静默 null（不剔除 recent）；
 *   ⑤ 先取回执落点会话（切换人格前定落点）；
 *   ⑥ 主人 /draw-direct；⑦ 主人 /meta；
 *   ⑧ 主人 /评、/记忆、管理命令与未知 `/xxx`。
 * 全部回执经 fish.enqueue 入 outbox（唯一出口），幂等键前缀：eval-rej / cmd-draw（-work / -stage）/
 * cmd-draw-direct（-work / -stage）/ cmd-meta / cmd / opener。宿主 runtime 只做懒取值依赖装配。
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
  parseDrawCommand,
  parseDrawDirectCommand,
  runLocalDrawCommand,
  runLocalDrawDirectCommand,
  type LocalDrawBypass,
  type LocalDrawCommandDeps,
  type LocalDrawCommandResult,
} from "./draw.ts";
import { extractMetaReplyItems, isMetaCommand } from "./meta.ts";
import { parseEvalCommand, runEvalCommand, type EvalCommandDeps } from "./eval.ts";
import { runMemoryCommand, type MemoryCommandDeps } from "./memory.ts";
import { runAdminCommand, type AdminCommandDeps } from "./admin.ts";
import { isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";

export type CommandBypass = ReturnType<typeof splitBypass> | null | undefined;

export interface CommandHandlerDeps extends EvalCommandDeps, MemoryCommandDeps, AdminCommandDeps {
  /** 主人账号：身份闸唯一来源（执行期每次比较）。旧形态为 MASTER_QQ 单字符串（视作 QQ 主人）；
   *  多平台传 MasterMap，按消息所在平台取主人号（QQ 主人号在微信会话不算主人）。 */
  master: string | MasterMap;
  /** DRAW_GROUPS 白名单群号：非主人仅在这些群可用 /draw。 */
  drawGroups: ReadonlySet<string>;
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
}

export type CommandHandler = (msg: ChannelMessage, bypass?: CommandBypass) => Promise<string | null>;

/** splitBypass 剥离段 → LocalDrawBypass：stash→bypass、pstash→pbypass、nstash→nbypass，空段不传。 */
function toLocalDrawBypass(bypass: CommandBypass): LocalDrawBypass | null {
  if (!bypass) return null;
  return {
    ...(bypass.stash ? { bypass: bypass.stash } : {}),
    ...(bypass.pstash ? { pbypass: bypass.pstash } : {}),
    ...(bypass.nstash ? { nbypass: bypass.nstash } : {}),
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
  return async function handleCommand(msg: ChannelMessage, bypass?: CommandBypass): Promise<string | null> {
    // ① 非 `/` 且非 /meta（/meta 可带 [图片 ...] 占位符前缀）：放行
    const isMetaCmd = isMetaCommand(msg.text);
    if (!msg.text.startsWith("/") && !isMetaCmd) return null;
    // 主人判定按消息所在平台取号（isMasterUserOn）：平台无法判定时只在恰好配了一个平台的主人时回退比对
    const isMaster = isMasterUserOn(deps.master, platformOfChatKey(msg.chatKey), msg.userId);
    const fish = deps.getFish();

    // ② 非主人 /评（master 判定之前，T6 决策 11）：群内回 eval_rejected；私聊非主人静默
    //   （返回 null 落回闸前链路，gate 对陌生人私聊零回应，不违反私聊硬约束）
    if (!isMaster && (msg.text === "/评" || msg.text.startsWith("/评 "))) {
      if (!isGroupChatKey(msg.chatKey)) return null;
      const conv = await deps.conversationFor(msg.chatKey);
      const rejected = fish.prompts.messages["eval_rejected"] ?? "";
      await fish.enqueue(conv.id, {
        items: [rejected],
        quote: true,
        quoteId: msg.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `eval-rej:${msg.messageId ?? Date.now()}`, // 幂等键：崩溃重放不重复发
      });
      await deps.drainLoop();
      return rejected;
    }

    // ③ /draw 机械命令（主人或 DRAW_GROUPS 白名单群，闸前直通本地无审查 Anima 链路，不进云端主模型）：
    //   命中后立即从 recent / recentBySender 剔除原文，防止后续群聊把敏感描述带给云端模型。
    const drawCommand = parseDrawCommand(msg.text);
    if (drawCommand) {
      if (!drawCommandAllowed(msg.userId, msg.groupId, deps.master, Array.from(deps.drawGroups), platformOfChatKey(msg.chatKey))) return null;
      const conv = await deps.conversationFor(msg.chatKey);
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const cmdKey = String(msg.messageId ?? Date.now());
      const sessionKey = isGroupChatKey(msg.chatKey) ? `${msg.chatKey}:${msg.userId}` : msg.chatKey;
      const drawResult = await (deps.runLocalDraw ?? runLocalDrawCommand)(
        { ...drawDepsOf(deps, conv, cmdKey, "cmd-draw", new Set<string>()), prompts: fish.prompts, store: deps.getLocalDrawStore() },
        { chatKey: msg.chatKey, sessionKey, command: drawCommand, bypass: toLocalDrawBypass(bypass) },
      );
      return sendDrawResult(deps, conv, msg, drawResult, "cmd-draw");
    }

    // ④ 非主人其余一律静默（不剔除 recent、不写任何状态）
    if (!isMaster) return null;

    // ⑤ 切换人格前先定回执落点
    const conv = await deps.conversationFor(msg.chatKey);

    // ⑥ /draw-direct 直通画图（仅主人）：prompt 由主人直给、闸前直通本地 Anima 链路，本地轻量 LLM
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

    // ⑦ /meta 机械命令（仅主人，闸前纯本地提取 PNG 正向 prompt，不进云端主模型、零 base64 注入）：
    //   识别与提取在 src/commands/meta.ts；这里只负责剔除 recent 与经 outbox 发回执。
    if (isMetaCmd) {
      deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq);
      const items = extractMetaReplyItems({
        text: msg.text,
        quotedImages: msg.quoted?.images,
        mediaRoot: deps.mediaRoot,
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

    // ⑧ 主人 /评（评价包装配见 eval.ts，决策 11b）、/记忆（审批调度见 memory.ts）、
    //    管理命令与未知 /xxx（admin.ts）：统一经下方通用尾部入 outbox
    let text: string;
    let media: string | undefined;
    let opener: string | undefined;
    const evalCommand = parseEvalCommand(msg.text);
    const memoryCommand = parseMemoryCommand(msg.text);
    if (evalCommand) {
      text = await runEvalCommand(deps, conv, msg, evalCommand);
    } else if (memoryCommand) {
      text = await runMemoryCommand(deps, msg, memoryCommand);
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

export { isMetaCommand, parseEvalCommand };
export type { EvalCommandDeps, MemoryCommandDeps, AdminCommandDeps };
