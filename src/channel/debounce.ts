/**
 * 群消息的 15 秒静默合并（debounce）与「整组连续发言」的上下文渲染（平台无关，src/channel/）。
 *
 * 为什么要有它：同一个人在群里连着打字很常见，一句话常被拆成三五条，也经常先 @ 鱼再发真正要说的话。
 * 以前每条过闸的消息都立刻 conv.submit()，鱼就会对着半句话或裸 @ 作答、丢掉后续上下文；
 * 而且 A 说完、B 插一句、A 又说时，会话级的 lastMessageId 会被后来那条顶掉，引用目标就串到别人身上。
 *
 * 现在是：gate 放行不提交，先按「群 + 发送者」攒 15 秒——同一发送者的新消息取消旧 timer
 * 重新计时，不同发送者互不干扰，15 秒没有新消息才把整组提交一次。整组最后**收到**的那条
 * （按 arrivalSeq，不是最后处理完的那条）是 quote 锚点（A-B-A 里 B 只能出现在背景，
 * 不可能顶掉 A 的位置），整组里任意一条 @鱼，整组都算被点名（mustAnswer），
 * 回复引用语义同理。连续发言没有额外的最长等待：一直在说就一直往后延，静默 15 秒才 flush。
 *
 * 这个文件只有状态机与上下文渲染：时钟、定时器、提交动作、压缩守卫、轮级清账都在
 * 宿主（便于注入假时钟验证）。pending 只活在内存里——重启时没 flush 的窗口
 * 直接丢弃，宁可少答一句，也不要在重启后补一句陈年旧话。
 *
 * 平台无关：userId 接受 string | number（QQ 数字号 / 微信 ilink 用户串），键与比较一律
 * String() 归一化；群 / 私聊分支经 isGroupChatKey 判定；[主人] 标签按会话平台从 MasterMap 取。
 */
import { isGroupChatKey, isMasterUser, normalizeMasters, parseChatAddress, type MasterMap } from "./address.ts";
import type { MediaOnlyKind } from "./types.ts";
import type { MessageTable } from "./gate.ts";
import {
  gifTagOf,
  imageTagOf,
  mentionTargetsOf,
  plainImageTagOf,
  renderForwardAttachment,
  renderMessageList,
  renderQuotedOriginal,
  type ForwardAttachment,
  type ModelMessage,
  type QuotedMessage,
  type SameAsSentMeta,
} from "./model-input.ts";
import { orderByArrival, type BypassPayload, type ChannelMessage } from "./types.ts";

/**
 * 防抖消费的最小入站消息面：平台无关的 ChannelMessage 与 QQ 的 IncomingMessage（userId 为 number）
 * 都结构化满足；泛型 M 只是为了让 PendingBurst.anchor 保留调用方的完整类型。
 */
export interface DebounceMessage {
  chatKey: string;
  userId: string | number;
  nickname: string;
  text: string;
  mentionsBot: boolean;
  messageId?: number | string;
  arrivalSeq?: number;
  replyIds?: readonly string[];
  videos?: readonly { ref: string; name: string }[];
  quoted?: QuotedMessage;
  forward?: ForwardAttachment;
  mentionTargets?: readonly string[];
  mentions?: readonly { name: string; kind: "bot" | "other" | "all" }[];
  /** 发送者在群里的身份 / 专属头衔（入站管线补齐后透传；渲染 `[群主]` / `[管理员]` / `[头衔:…]`）。 */
  senderRole?: "owner" | "admin" | "member";
  senderTitle?: string; mediaOnly?: MediaOnlyKind;
}

/** 最近流水里的一条（背景栏与 burst 共用同一套字段）。 */
export interface RecentChatMessage {
  /**
   * 收到这一帧时分配的单调序号（生产入站一律带）。背景定位按序号过滤（只取锚点之前的行）；
   * 整组去重按 arrivalSeq 或 messageId 任一精确命中——两者都没有的旧流水无法被定位与去重，一律保守保留。
   */
  arrivalSeq?: number;
  messageId?: number | string;
  userId: string | number;
  nickname: string;
  text: string;
  quoted?: QuotedMessage;
  forward?: ForwardAttachment;
  videoRefs?: readonly string[];
  /** 这条消息 @ 的其他人（不含 @鱼/@全体）：渲染「接收对象是…，不是你」。 */
  mentionTargets?: readonly string[];
  /** 指向性标签专用：引用作者昵称与「是不是鱼自己」（不携带完整 quoted）。 */
  quotedAuthor?: string;
  quotedAuthorIsSelf?: boolean;
  /** 发送者在群里的身份 / 专属头衔（背景行与 burst 行共用，渲染 `[群主]` / `[管理员]` / `[头衔:…]`）。 */
  senderRole?: "owner" | "admin" | "member";
  senderTitle?: string;
  /** 这条消息自带合并转发合集（引用了合集或带 forward 段）：策略层补齐跳拍未读时整条跳过，不进裁判旁白。 */
  hasForward?: boolean;
  at: number;
  /** 纯媒体消息形态（解析层透传，自由拍过滤消费）：
 *  gif = 纯 GIF 消息，image = 纯图片无文字。undefined = 普通消息。 */
  mediaOnly?: MediaOnlyKind;
}

/** burst 里的一条：多带两个「整组语义」需要的标记。 */
export interface BurstMessage extends RecentChatMessage {
  mentionsBot: boolean;
  replyIds: readonly string[];
  /** 宿主绑在这一条上的 opaque 载荷（pos: / neg: 直通段剥离结果），flush 时整组同类合并后透传。 */
  payload?: BypassPayload;
}

export type DebounceTimer = ReturnType<typeof setTimeout>;

export interface PendingBurst<M extends DebounceMessage = ChannelMessage> {
  chatKey: string;
  userId: string | number;
  /** 这一组按到达顺序排好的消息（模型可见文本）。 */
  messages: BurstMessage[];
  lastReceivedAt: number;
  /** 整组里任意一条 @鱼 → 整组必答。 */
  mustAnswer: boolean;
  /** 整组里任意一条在回复别人 → 若模型决定开口时带 QQ 引用样式（quoteForce）；不决定必答、不触发零出口补跑。 */
  quoteFromReply: boolean;
  /** 状态机持有的定时器；调用方不要动它。 */
  timer?: DebounceTimer;
  /** quote 锚点：这一组里按收到顺序最后一条原始入站消息。 */
  anchor: M;
  /**
   * 宿主首次 push 时绑定的不透明上下文（会话 / 人格）。flush 只认这一份：
   * 15 秒窗口里主人 `/切换人格` 之后，这一组仍然落在切换前那个会话里。
   */
  binding?: unknown;
}

export interface BurstInput<M extends DebounceMessage = ChannelMessage> {
  msg: M;
  /** 模型可见文本（合集已折叠、bypass 已替换成占位）。 */
  text: string;
  /** T2 接入共享消息渲染器时使用的结构化附件。 */
  quoted?: QuotedMessage;
  forward?: ForwardAttachment;
  /** 宿主绑定的 opaque 载荷（pos: / neg: 直通段），flush 时整组同类合并。 */
  payload?: BypassPayload;
  /** 首次 push 时绑定的不透明上下文（会话 / 人格）；之后的 push 改不动它。 */
  binding?: unknown;
}

export interface DebouncerOptions<M extends DebounceMessage = ChannelMessage> {
  /** 静默窗口，默认 15000ms；留参数用于验证时注入或显式设 0 关闭等待。 */
  windowMs?: number;
  now?: () => number;
  setTimer?: (flush: () => void, ms: number) => DebounceTimer;
  clearTimer?: (timer: DebounceTimer) => void;
  onFlush: (burst: PendingBurst<M>) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

export interface Debouncer<M extends DebounceMessage = ChannelMessage> {
  /** 并入这个发送者的窗口（没有就新建），并重新计时。返回合并后的整组。 */
  push(input: BurstInput<M>): PendingBurst<M>;
  /** 这个发送者现在有没有待定窗口（被闸拦下的 follow-up 要靠它判断是否并入）。 */
  pending(chatKey: string, userId: string | number): PendingBurst<M> | undefined;
  /** 这个群当前的全部待定窗口（open 窗的积压查询要排除其中的消息，不重复注入）。 */
  pendingOf(chatKey: string): PendingBurst<M>[];
  /** 丢掉窗口（压缩守卫命中、异常收尾用）。 */
  drop(chatKey: string, userId: string | number): boolean;
  size(): number;
  hasPending(): boolean;
  dropAll(): void;
}

export const DEBOUNCE_WINDOW_MS = 15_000;

/** chatKey + userId 是窗口的唯一键：同一个人在不同群互不影响（userId 一律 String() 归一化）。 */
function burstKey(chatKey: string, userId: string | number): string {
  return `${chatKey}\u0000${userId}`;
}

export function createDebouncer<M extends DebounceMessage = ChannelMessage>(options: DebouncerOptions<M>): Debouncer<M> {
  const windowMs = options.windowMs ?? DEBOUNCE_WINDOW_MS;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((flush, ms) => setTimeout(flush, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  const bursts = new Map<string, PendingBurst<M>>();

  const run = (burst: PendingBurst<M>): void => {
    try {
      const result = options.onFlush(burst);
      if (result instanceof Promise) {
        result.catch((error: unknown) => options.onError?.(error));
      }
    } catch (error) {
      options.onError?.(error);
    }
  };

  return {
    push({ msg, text, quoted, forward, payload, binding }) {
      const key = burstKey(msg.chatKey, msg.userId);
      const existing = bursts.get(key);
      // 同一发送者的新消息：取消旧 timer，整组继续加长
      if (existing) clearTimer(existing.timer as DebounceTimer);

      const burst: PendingBurst<M> = existing ?? {
        chatKey: msg.chatKey,
        userId: msg.userId,
        messages: [],
        lastReceivedAt: 0,
        mustAnswer: false,
        quoteFromReply: false,
        anchor: msg,
        // 会话 / 人格只认首次 push 那一份：后续 push（包括不带 binding 的 follow-up）改不动它
        ...(binding !== undefined ? { binding } : {}),
      };

      const line: BurstMessage = {
        userId: msg.userId,
        nickname: msg.nickname,
        text,
        at: now(),
        mentionsBot: msg.mentionsBot === true,
        replyIds: [...(msg.replyIds ?? [])],
        ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
        ...(msg.arrivalSeq !== undefined ? { arrivalSeq: msg.arrivalSeq } : {}),
        mentionTargets: mentionTargetsOf(msg.mentions),
        ...(msg.senderRole !== undefined ? { senderRole: msg.senderRole } : {}),
        ...(msg.senderTitle !== undefined ? { senderTitle: msg.senderTitle } : {}), ...(msg.mediaOnly ? { mediaOnly: msg.mediaOnly } : {}),
        ...((msg.videos?.length || msg.quoted?.videos?.length) ? { videoRefs: [...(msg.videos ?? []), ...(msg.quoted?.videos ?? [])].map((v) => v.ref) } : {}),
        ...((quoted ?? msg.quoted) !== undefined ? { quoted: quoted ?? msg.quoted } : {}),
        ...((forward ?? msg.forward) !== undefined ? { forward: forward ?? msg.forward } : {}),
        ...(payload !== undefined ? { payload } : {}),
      };
      burst.messages.push(line);
      // 整组按「收到顺序」排：入站补充（查名片 / 下头像 / 拉合集）是异步的，
      // 处理完成顺序可能倒过来，整组不能跟着乱。没序号的旧流水保持并入顺序。
      burst.messages = orderByArrival(burst.messages);
      burst.lastReceivedAt = line.at;
      // 整组必答闸严格只有 @鱼：非 @（含引用回复鱼）不再置 mustAnswer；
      // quoteFromReply 仅控制「模型决定说话时是否带 QQ 引用样式」，不决定必答、不触发零出口补跑。
      burst.mustAnswer = burst.messages.some((m) => m.mentionsBot);
      burst.quoteFromReply = burst.messages.some((m) => m.replyIds.length > 0);
      // 锚点 = 按收到顺序最后一条；乱序完成时后 push 的那条不一定更晚
      if (isLaterArrival(msg, burst.anchor)) burst.anchor = msg;

      // windowMs <= 0：不等待静默窗口，立即 flush（不留 pending、不挂定时器）
      if (windowMs <= 0) {
        bursts.delete(key);
        run(burst);
        return burst;
      }

      burst.timer = setTimer(() => {
        // 先从表里摘掉再提交：submit/wait 抛错也不会留下一个陈年的 pending
        const current = bursts.get(key);
        if (current === burst) bursts.delete(key);
        run(burst);
      }, windowMs);

      bursts.set(key, burst);
      return burst;
    },

    pending(chatKey, userId) {
      return bursts.get(burstKey(chatKey, userId));
    },

    pendingOf(chatKey) {
      const prefix = `${chatKey}\u0000`;
      return [...bursts.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, burst]) => burst);
    },

    drop(chatKey, userId) {
      const key = burstKey(chatKey, userId);
      const burst = bursts.get(key);
      if (!burst) return false;
      if (burst.timer !== undefined) clearTimer(burst.timer);
      bursts.delete(key);
      return true;
    },

    size() {
      return bursts.size;
    },

    hasPending() {
      return bursts.size > 0;
    },

    dropAll() {
      for (const burst of bursts.values()) {
        if (burst.timer !== undefined) clearTimer(burst.timer);
      }
      bursts.clear();
    },
  };
}

/** 收到顺序：有 arrivalSeq 就按序号比，两者都缺才按并入顺序（后来 push 的算更晚）。 */
function isLaterArrival(candidate: DebounceMessage, current: DebounceMessage): boolean {
  const next = candidate.arrivalSeq;
  const prev = current.arrivalSeq;
  if (next !== undefined && prev !== undefined) return next >= prev;
  return true;
}

/** 锚点在流水里的位置：到达序号优先，其次消息 id；都定位不到就当「整段流水都在锚点之前」。 */
function anchorIndex(anchor: DebounceMessage, bucket: readonly RecentChatMessage[]): number {
  if (anchor.arrivalSeq !== undefined) {
    const bySeq = bucket.findIndex((m) => m.arrivalSeq === anchor.arrivalSeq);
    if (bySeq >= 0) return bySeq;
  }
  if (anchor.messageId !== undefined) {
    const id = String(anchor.messageId);
    const byId = bucket.findIndex((m) => m.messageId !== undefined && String(m.messageId) === id);
    if (byId >= 0) return byId;
  }
  // 不按「同一个人的最后一条」猜位置：猜错会把锚点之后的话当背景、或把真背景切掉；
  // 定位不到就保守保留整段流水，交给 seenSeq / backgroundLimit 收口。
  return bucket.length;
}

/** 判断一条流水是不是已经在这组连续发言里：只认 messageId / arrivalSeq 精确命中，两者都没有就不是。 */
function burstMatcher(burst: readonly BurstMessage[]): (line: RecentChatMessage) => boolean {
  const ids = new Set<string>();
  const seqs = new Set<number>();
  for (const message of burst) {
    if (message.messageId !== undefined) ids.add(String(message.messageId));
    if (message.arrivalSeq !== undefined) seqs.add(message.arrivalSeq);
  }
  // 既没 id 也没序号的行绝不按「同人同话」剔除：同一个人隔一会儿再说一次同一句话是两件事，
  // 按文本删会把真背景误删（丢上下文）；证明不了「就是整组里那一条」就保留。
  // 任一侧精确命中即为整组自己：bucket 行通常同时带 id 与 seq，而整组消息可能只带其中一侧，
  // 先查 id 不命中就放弃会把整组自己当真背景重复拼进去。
  return (line) =>
    (line.arrivalSeq !== undefined && seqs.has(line.arrivalSeq))
    || (line.messageId !== undefined && ids.has(String(line.messageId)));
}

/**
 * 锚点之前最多 `limit` 条群消息，按流水顺序（已经按 arrivalSeq 排好），撇掉整组自己。
 *
 * 背景优先按「收到序号小于锚点」取，而不是先在 recent 里找到锚点再切：锚点可能已经被
 * 30 条 recent 裁掉（群里刷屏），那时不能拿整张流水当背景——那全是锚点之后的话，
 * 模型会把后续对话当成「刚才说的」。只有旧流水没有序号时才退到按消息 id 定位锚点，再定位不到就整段保留。
 */
export function backgroundFor(
  anchor: DebounceMessage,
  bucket: readonly RecentChatMessage[],
  burst: readonly BurstMessage[],
  limit?: number,
): RecentChatMessage[] {
  const candidates =
    anchor.arrivalSeq !== undefined && bucket.some((line) => line.arrivalSeq !== undefined)
      ? bucket.filter((line) => line.arrivalSeq !== undefined && line.arrivalSeq < (anchor.arrivalSeq as number))
      : bucket.slice(0, Math.max(0, anchorIndex(anchor, bucket)));
  const inBurst = burstMatcher(burst);
  const filtered = candidates.filter((line) => !inBurst(line));
  return limit === undefined ? filtered : filtered.slice(-limit);
}

/**
 * @ 发起者（anchor.userId）在锚点之前的最近 `limit` 条历史：只认这个人的话，且不受
 * backgroundLimit 影响（被群刷屏挤出最近 N 条的本人未读话也能补回来）；当前整组里的不重复。
 * 已读标记（seenSeq）不在这里过滤——由 withContext 对合并后的背景统一过滤。limit 未设或 ≤ 0 返回空。
 */
export function senderHistoryFor(
  anchor: DebounceMessage,
  source: readonly RecentChatMessage[],
  burst: readonly BurstMessage[],
  limit?: number,
): RecentChatMessage[] {
  if (limit === undefined || limit <= 0) return [];
  const before = anchor.arrivalSeq !== undefined && source.some((line) => line.arrivalSeq !== undefined)
    ? source.filter((line) => line.arrivalSeq !== undefined && line.arrivalSeq < (anchor.arrivalSeq as number))
    : source.slice(0, Math.max(0, anchorIndex(anchor, source)));
  const inBurst = burstMatcher(burst);
  return before.filter((line) => String(line.userId) === String(anchor.userId) && !inBurst(line)).slice(-limit);
}

/** 两条流水是否同一条消息：先认 arrivalSeq / messageId（任一侧有且相等），都没有才按同人同时同话兜底。 */
function sameLine(a: RecentChatMessage, b: RecentChatMessage): boolean {
  if (a.arrivalSeq !== undefined && b.arrivalSeq !== undefined) return a.arrivalSeq === b.arrivalSeq;
  if (a.messageId !== undefined && b.messageId !== undefined) return String(a.messageId) === String(b.messageId);
  if (a.arrivalSeq !== undefined || b.arrivalSeq !== undefined || a.messageId !== undefined || b.messageId !== undefined) return false;
  return String(a.userId) === String(b.userId) && a.at === b.at && a.text === b.text;
}

/**
 * 整组直通载荷（pos: / neg: 段）合并：指令可能落在中间（画图指令后面又跟了两句普通闲聊），
 * 只看最后一条会当成没有指令，整个 draw 就静默失效了；多条同类段逗号拼接、pos 与 neg 都无损保留。
 */
export function mergeBurstPayload(burst: readonly BurstMessage[]): BypassPayload | undefined {
  return mergeBypassPayloads(burst.map((message) => message.payload));
}

/** 同类逗号合并多条直通载荷（burst / shard 多分片汇总用）：全空返回 undefined。 */
export function mergeBypassPayloads(items: ReadonlyArray<BypassPayload | undefined>): BypassPayload | undefined {
  let pos = "";
  let neg = "";
  for (const item of items) {
    if (!item) continue;
    if (item.pos) pos = pos ? `${pos}, ${item.pos}` : item.pos;
    if (item.neg) neg = neg ? `${neg}, ${item.neg}` : item.neg;
  }
  if (!pos && !neg) return undefined;
  return { ...(pos ? { pos } : {}), ...(neg ? { neg } : {}) };
}

export interface ContextOptions {
  /** 主人：命中的行打 [主人] 标签（与 [特别关注] 互斥，master 优先）。
   *  旧形态为单字符串（视作 QQ 主人）；多平台传 MasterMap，按会话所在平台取主人号。 */
  master: string | MasterMap;
  /** prompt/messages.md 的文案表：所有可见文案从这里来。 */
  messages: MessageTable;
  /** 背景板条数上限：undefined = 不限（全量未读，@ 轮缺省）；数值 = 取最近 N 条再剔已读。 */
  backgroundLimit?: number;
  /** @ 发起者本人最近 N 条历史（engage.answerSenderHistorySize）：0/undefined = 关闭。
   *  补读不受 backgroundLimit 截断，但同受 seenSeq 过滤（不输入早于 flag 的消息）；
   *  与群背景去重后按真实到达顺序合并进同一条时间线。 */
  senderHistoryLimit?: number;
  /** 发送者历史源（宿主的 recentBySender）；缺省回落到群流水 bucket。 */
  senderHistory?: readonly RecentChatMessage[];
  /** 已读标记（决策 20）：背景板先取上限再剔除 arrivalSeq ≤ 它的行（已进过模型的不重复注入）；缺省不去重。 */
  seenSeq?: number;
  /** 特别关注判定（宿主现读 watchedByChat）：命中的行打 [特别关注] 标签（[主人] 行不重复打）。 */
  watched?: (userId: number | string) => boolean;
  /** inline 附图编号表（planRoundImages 的 numbers）：引用原文里的图命中就渲染成 [图片#N]。 */
  imageNumbers?: ReadonlyMap<string, number>;
  /** GIF 路径 → 帧数（与 imageNumbers 配套，引用原文里渲染「·动图N帧」）。 */
  gifFrames?: ReadonlyMap<string, number>;
  /** 命中近期出站指纹的 `inbound/*` 引用 → 同图元数据（内联与非内联模式共用）。 */
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>;
  /** 高置信纯文本图免 base64 内联后的 OCR 文本表与围栏内附件块。 */
  ocrTexts?: ReadonlyMap<string, { readonly text: string; readonly truncated: boolean }>;
  ocrAttachments?: readonly string[];
  /** 当前轮参考时刻（毫秒）：距此 >= 15 分钟的背景/历史消息自动打 `[发送于…]` 标签；缺省不打。 */
  now?: number;
  /** 群内机器人客观称呼（仅实时群聊入站传入）：渲染为消息列表头之后的一行身份锚（brain_identity_line）。 */
  brainIdentity?: string;
}

/**
 * 一条进了本轮模型输入的消息锚点（渲染处现算、不另存）：counted entry 渲染行的 [m:id]
 * 前缀契约结构，T4 的 quoteIds 窗口与 T12 的逐字引用校验都认它。
 */
export interface SeenMessage {
  videoRefs?: readonly string[];
  messageId?: number | string;
  arrivalSeq?: number;
  at?: number;
  author: string;
  text: string;
}

/** withContext 的产物：本轮 user 文本 + 现算的注入窗口锚点集（宿主据此登记 quoteIds）。 */
export interface RoundContext {
  content: string;
  /** 本轮注入窗口（背景 + 整组 + 锚点）的消息锚点。 */
  seen: SeenMessage[];
}

/** 锚点结构现算：id / 序号 / 时间缺什么就不带什么，不另存。 */
function seenOf(line: { messageId?: number | string; arrivalSeq?: number; at?: number; nickname: string; text: string; videoRefs?: readonly string[] }): SeenMessage {
  return {
    ...(line.messageId !== undefined ? { messageId: line.messageId } : {}),
    ...(line.arrivalSeq !== undefined ? { arrivalSeq: line.arrivalSeq } : {}),
    ...(line.at !== undefined ? { at: line.at } : {}),
    ...(line.videoRefs?.length ? { videoRefs: line.videoRefs } : {}),
    author: line.nickname,
    text: line.text,
  };
}

/** 合并排序槽：背景与整组按真实到达顺序进同一个消息列表（orderByArrival 只动有序号的槽）。 */
interface ListSlot {
  arrivalSeq?: number;
  model: ModelMessage;
  seen: SeenMessage;
}

/**
 * 这一轮的 user 文本（decisions §2–§5 标准群消息模板）：背景 + 整组合并成
 * **一个**消息列表，严格按真实接收顺序排列（A-B-A 里 B 留在原位，当前消息留在
 * 真实时间线位置，不为「锚点」重排或特殊渲染）；标签（[m:id][回复了][转发合集]
 * [@了你][主人]/[特别关注]）由 renderMessageLine 机械拼装。引用原文与合集附件是
 * 列表后的附加段（先引用原文、再合集附件；最近合集补展开与图片段由宿主接在
 * 后面），不参与时间线排序。背景先取上限 N，并入 @ 发起者历史（去重）后统一剔除
 * 已进过模型的（seenSeq）；
 * 锚点集（seen）随返回值现算，宿主据此登记 quoteIds，顺序与渲染顺序一致。
 */
/** 选出本轮要注入的背景消息（群流水上限 + @ 发起者历史补读去重 + seenSeq 已读剔除）。 */
export function selectBackgroundMessages(
  anchor: DebounceMessage,
  bucket: readonly RecentChatMessage[],
  burst: readonly BurstMessage[],
  options: Pick<ContextOptions, "backgroundLimit" | "senderHistoryLimit" | "senderHistory" | "seenSeq">,
): RecentChatMessage[] {
  if (!isGroupChatKey(anchor.chatKey)) return [];
  // 背景板（2026-11-06 合并）：answer 轮缺省全量（backgroundLimit 不传 = 不截），
  // answerContextSize 设了才取最近 N 条；已进过模型的（arrivalSeq ≤ seenSeq）在合并发送者
  // 历史之后统一剔除（见下）。不传 seenSeq = 整段不去重。
  let background = backgroundFor(anchor, bucket, burst, options.backgroundLimit);

  // @ 发起者本人历史补读（engage.answerSenderHistorySize）：不受 backgroundLimit 截断
  //（否则被群刷屏挤出最近 N 条的本人未读话补不回来），但同受 seenSeq 过滤（见下）；
  // 与背景去重后一起进 slots，由 orderByArrival 排回真实到达顺序。
  if (options.senderHistoryLimit !== undefined && options.senderHistoryLimit > 0) {
    const extra = senderHistoryFor(anchor, options.senderHistory ?? bucket, burst, options.senderHistoryLimit);
    for (const line of extra) {
      if (!background.some((existing) => sameLine(existing, line))) background = [...background, line];
    }
  }
  // 已读标记硬规则（主人裁定 2026-11-30）：合并后的背景（含发送者历史）统一再按 seenSeq
  // 过滤，arrivalSeq ≤ seenSeq 的一条都不进模型；旧流水没有序号的没法判已读，保守保留。
  if (options.seenSeq !== undefined) {
    const seenSeq = options.seenSeq;
    background = background.filter((line) => line.arrivalSeq === undefined || line.arrivalSeq > seenSeq);
  }
  return background;
}

/** 把文本里的 `[图片 ref]` 替换为已编号的 inline 标签 `[图片#N ref]`（或 GIF 帧数 / 同图标签）。 */
function rewriteInlineImageTags(
  text: string,
  imageNumbers: ReadonlyMap<string, number> | undefined,
  gifFrames: ReadonlyMap<string, number> | undefined,
  sameSentByRef: ReadonlyMap<string, SameAsSentMeta> | undefined,
  messages: MessageTable,
): string {
  if (!text.includes("[图片 ")) return text;
  const refs = new Set<string>([
    ...(imageNumbers ? imageNumbers.keys() : []),
    ...(sameSentByRef ? sameSentByRef.keys() : []),
  ]);
  if (refs.size === 0) return text;
  let out = text;
  for (const ref of refs) {
    const needle = `[图片 ${ref}]`;
    if (!out.includes(needle)) continue;
    const n = imageNumbers?.get(ref);
    const same = sameSentByRef?.get(ref);
    const frames = gifFrames?.get(ref);
    const tag = n !== undefined
      ? (frames !== undefined ? gifTagOf(n, ref, frames, messages, same) : imageTagOf(n, ref, messages, same))
      : plainImageTagOf(ref, messages, same);
    out = out.split(needle).join(tag);
  }
  return out;
}

export function withContext(
  anchor: DebounceMessage,
  bucket: readonly RecentChatMessage[],
  burst: readonly BurstMessage[],
  options: ContextOptions,
): RoundContext {
  const messages = options.messages;
  // [主人] 按会话所在平台取主人号：QQ 主人在微信群 / 微信私聊都不算主人（MasterMap 平台隔离）
  const masters = normalizeMasters(options.master);
  const platform = parseChatAddress(anchor.chatKey)?.platform;
  const masterOf = (userId: number | string): boolean =>
    platform !== undefined && isMasterUser(masters, platform, userId);
  const watchedOf = (userId: number | string): boolean =>
    !masterOf(userId) && options.watched?.(userId) === true;

  if (!isGroupChatKey(anchor.chatKey)) {
    // 私聊边界（decisions §5.3）：独立开场、只注入当前消息，不展示背景；
    // 引用原文与合集附件照旧后置。
    if (burst.length === 0) {
      const model: ModelMessage = {
        ...(anchor.messageId !== undefined ? { messageId: anchor.messageId } : {}),
        userId: String(anchor.userId),
        nickname: anchor.nickname,
        text: anchor.text,
        mentionsBot: false,
        replyIds: [],
        master: masterOf(anchor.userId),
        watched: false,
        ...(anchor.mentionTargets !== undefined ? { mentionTargets: anchor.mentionTargets } : {}),
        ...(anchor.quoted ? { quoted: anchor.quoted } : {}),
        ...(anchor.forward ? { forward: anchor.forward } : {}),
      };
      const parts = [renderMessageList([model], messages, "private", options.ocrAttachments?.length ? { trailingAttachments: options.ocrAttachments } : undefined)];
      if (model.quoted) {
        parts.push(
          renderQuotedOriginal(model.quoted, messages, options.imageNumbers, options.gifFrames, options.sameSentByRef, options.ocrTexts),
        );
      }
      if (model.forward) parts.push(renderForwardAttachment(model.forward, messages));
      if (model.quoted?.forward) parts.push(renderForwardAttachment(model.quoted.forward, messages));
      return { content: parts.join("\n\n"), seen: [seenOf(anchor)] };
    }
    const ordered = orderByArrival(burst);
    const models: ModelMessage[] = ordered.map((line) => ({
      ...(line.messageId !== undefined ? { messageId: line.messageId } : {}),
      userId: String(line.userId),
      nickname: line.nickname,
      text: line.text,
      mentionsBot: false,
      replyIds: [],
      master: masterOf(line.userId),
      watched: false,
      ...(line.mentionTargets !== undefined ? { mentionTargets: line.mentionTargets } : {}),
      ...(line.quoted ? { quoted: line.quoted } : {}),
      ...(line.forward ? { forward: line.forward } : {}),
    }));
    const parts = [renderMessageList(models, messages, "private", options.ocrAttachments?.length ? { trailingAttachments: options.ocrAttachments } : undefined)];
    for (const model of models) {
      if (model.quoted) {
        parts.push(
          renderQuotedOriginal(model.quoted, messages, options.imageNumbers, options.gifFrames, options.sameSentByRef, options.ocrTexts),
        );
      }
    }
    for (const model of models) {
      if (model.forward) parts.push(renderForwardAttachment(model.forward, messages));
      if (model.quoted?.forward) parts.push(renderForwardAttachment(model.quoted.forward, messages));
    }
    return { content: parts.join("\n\n"), seen: ordered.map(seenOf) };
  }

  const background = selectBackgroundMessages(anchor, bucket, burst, options);

  const slots: ListSlot[] = [];
  for (const line of background) {
    // 引用作者两种来源都认：流水里可能只有轻量 quotedAuthor，也可能带完整 quoted
    //（旧数据/测试 fixture）；完整 quoted 不往下传，避免引用原文附加段跟着膨胀
    const quoteAuthor = line.quotedAuthor ?? line.quoted?.nickname;
    const quoteSelf = line.quotedAuthorIsSelf === true || line.quoted?.fromSelf === true;
    const text = rewriteInlineImageTags(line.text, options.imageNumbers, options.gifFrames, options.sameSentByRef, messages);
    // 背景行只陈述事实：不带 @/回复标签（流水没存这些字段），合集在入站记账时
    // 已折叠成短标记（forward_collapsed），不渲染附加段。
    slots.push({
      ...(line.arrivalSeq !== undefined ? { arrivalSeq: line.arrivalSeq } : {}),
      model: {
        ...(line.messageId !== undefined ? { messageId: line.messageId } : {}),
        userId: String(line.userId),
        nickname: line.nickname,
        text,
        mentionsBot: false,
        replyIds: [],
        master: masterOf(line.userId),
        watched: watchedOf(line.userId),
        ...(line.senderRole !== undefined ? { senderRole: line.senderRole } : {}),
        ...(line.senderTitle !== undefined ? { senderTitle: line.senderTitle } : {}),
        // 背景行同样要能看出「这条在 @ 谁 / 在回谁」：只喂指向性标签，
        // 不带完整 quoted（否则引用原文附加段会跟着膨胀，5.9 的附加段只给锚点）
        ...(line.mentionTargets !== undefined ? { mentionTargets: line.mentionTargets } : {}),
        ...(quoteAuthor !== undefined ? { quotedAuthor: quoteAuthor } : {}),
        ...(quoteSelf ? { quotedAuthorIsSelf: true } : {}),
        ...(line.at !== undefined ? { at: line.at } : {}),
      },
      seen: seenOf(line),
    });
  }
  for (const line of burst) {
    slots.push({
      ...(line.arrivalSeq !== undefined ? { arrivalSeq: line.arrivalSeq } : {}),
      model: {
        ...(line.messageId !== undefined ? { messageId: line.messageId } : {}),
        userId: String(line.userId),
        nickname: line.nickname,
        text: line.text,
        mentionsBot: line.mentionsBot === true,
        replyIds: [...line.replyIds],
        master: masterOf(line.userId),
        watched: watchedOf(line.userId),
        ...(line.senderRole !== undefined ? { senderRole: line.senderRole } : {}),
        ...(line.senderTitle !== undefined ? { senderTitle: line.senderTitle } : {}),
        ...(line.mentionTargets !== undefined ? { mentionTargets: line.mentionTargets } : {}),
        ...(line.quoted ? { quoted: line.quoted } : {}),
        ...(line.forward ? { forward: line.forward } : {}),
        ...(line.at !== undefined ? { at: line.at } : {}),
      },
      seen: seenOf(line),
    });
  }

  // 严格真实接收顺序（decisions §2）；旧流水没序号时 orderByArrival 保持原位
  //（背景在前、整组在后的保守序，与改版前一致）。
  const ordered = orderByArrival(slots);
  const listOptions =
    options.now !== undefined || options.brainIdentity !== undefined || options.ocrAttachments?.length
      ? {
          ...(options.now !== undefined ? { referenceNow: options.now } : {}),
          ...(options.brainIdentity !== undefined ? { brainIdentity: options.brainIdentity } : {}),
          ...(options.ocrAttachments?.length ? { trailingAttachments: options.ocrAttachments } : {}),
        }
      : undefined;
  const parts = [
    renderMessageList(
      ordered.map((slot) => slot.model),
      messages,
      "group",
      listOptions,
    ),
  ];
  // 列表后附加段（decisions §5.9）：先全部引用原文，再合集附件（自带合集在前、
  // 被引合集在后）；最近合集补展开与图片段由宿主（flushBurst）接在最后。
  for (const slot of ordered) {
    if (slot.model.quoted) {
      parts.push(
        renderQuotedOriginal(slot.model.quoted, messages, options.imageNumbers, options.gifFrames, options.sameSentByRef, options.ocrTexts),
      );
    }
  }
  for (const slot of ordered) {
    if (slot.model.forward) parts.push(renderForwardAttachment(slot.model.forward, messages));
    if (slot.model.quoted?.forward) parts.push(renderForwardAttachment(slot.model.quoted.forward, messages));
  }
  return { content: parts.join("\n\n"), seen: ordered.map((slot) => slot.seen) };
}
