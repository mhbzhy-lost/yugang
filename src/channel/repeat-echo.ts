/**
 * 群聊机械复读（+1）小彩蛋：纯状态机 + 纯资格校验，零模型调用、零 prompt 文案。
 *
 * 语义：群里两位不同群友**严格相邻**发了同一条短纯文本消息时，宿主延迟 5 秒机械复读一次
 * （经 fish.enqueue 出站，不写 transcript）。所有判定 fail-closed：任何一条不满足即不复读，
 * 且不合格消息必须打断相邻 streak。
 *
 * 红线：
 *  - 分群隔离：每个 chatKey 一份独立状态；
 *  - 外链白名单：含 URL / 域名的消息绝不复读；
 *  - 防提示词注入：含伪造宿主标签或疑似注入的消息绝不复读。
 */
import { isGroupChatKey } from "./address.ts";
import { detectPromptInjection, neutralizeSpoofedHostTags } from "./prompt-guard.ts";
import type { ChannelMessage } from "./types.ts";

/** 可复读文本的码点长度上限。 */
export const REPEAT_ECHO_MAX_CHARS = 40;
/** 同一文本两次复读的最短时间间隔（毫秒）。 */
export const REPEAT_ECHO_COOLDOWN_MS = 10 * 60_000;
/** 同一文本两次复读之间至少要隔多少条群消息。 */
export const REPEAT_ECHO_COOLDOWN_MESSAGES = 15;
/** 每群复读历史 LRU 上限。 */
export const REPEAT_ECHO_HISTORY_CAP = 64;
/** 条件满足到真正出站之间的延迟（毫秒）：秒回很诡异，延迟 5 秒再复读。 */
export const REPEAT_ECHO_DELAY_MS = 5_000;

/** 系统方括号占位符（宿主渲染产物，绝不复读）。 */
const SYSTEM_PLACEHOLDER_RE = /\[(?:图片|视频|语音|转发|合集|卡片|表情|潜水)/;
/** 外链 / 域名（严守出站外链白名单红线）。 */
const LINK_RE = /(?:https?:\/\/|www\.)|\b[a-z0-9-]+\.(?:com|cn|net|org|io|gg|tv|me|top|xyz|cc|jp|hk|tw|uk|de|app|dev|ai)\b/i;

function codePointLength(text: string): number {
  return [...text].length;
}

/**
 * 这条入站消息是否可被机械复读；合格返回 `trimmed`（`raw.trim()`），否则 `null`（fail-closed）。
 * `textOverride` 仅供测试与特殊装配覆盖正文来源。
 */
export function isEligibleRepeatEchoMessage(msg: ChannelMessage, textOverride?: string): string | null {
  // 1. 仅群聊
  if (!isGroupChatKey(msg.chatKey)) return null;
  // 2. 非转发 / 非合集
  if (msg.forward !== undefined) return null;
  if (msg.repliedForward === true) return null;
  if ((msg.forwardIds?.length ?? 0) > 0) return null;
  // 3. 零多媒体与零 QQ 原生表情（faces / mfaces 会让出站变成字面占位符）
  if (msg.mediaOnly) return null;
  if ((msg.images?.length ?? 0) > 0) return null;
  if ((msg.videos?.length ?? 0) > 0) return null;
  if ((msg.cards?.length ?? 0) > 0) return null;
  if (msg.hasVoice === true) return null;
  if ((msg.mfaces?.length ?? 0) > 0) return null;
  if ((msg.faces?.length ?? 0) > 0) return null;
  // 4. 无引用回复、无 @
  if (msg.quoted !== undefined) return null;
  if ((msg.replyIds?.length ?? 0) > 0) return null;
  if (msg.mentionsBot === true) return null;
  if ((msg.mentions?.length ?? 0) > 0) return null;

  const raw = textOverride ?? msg.text;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  // 5. 非空、单行、码点长度 1..REPEAT_ECHO_MAX_CHARS
  if (trimmed.length === 0) return null;
  if (trimmed.includes("\n") || trimmed.includes("\r")) return null;
  const length = codePointLength(trimmed);
  if (length < 1 || length > REPEAT_ECHO_MAX_CHARS) return null;
  // 6. 非 `/` 开头命令
  if (trimmed.startsWith("/")) return null;
  // 7. 不含系统方括号占位符
  if (SYSTEM_PLACEHOLDER_RE.test(trimmed)) return null;
  // 8. 不含 URL / 域名
  if (LINK_RE.test(trimmed)) return null;
  // 9. 防伪与防注入
  if (neutralizeSpoofedHostTags(trimmed) !== trimmed) return null;
  if (detectPromptInjection(trimmed).hit) return null;
  return trimmed;
}

interface RepeatEchoStreak {
  text: string;
  senders: Set<string>;
  echoed: boolean;
}

interface RepeatEchoChatState {
  seq: number;
  streak: RepeatEchoStreak | null;
  echoedHistory: Map<string, { at: number; seq: number }>;
}

export interface RepeatEchoObserveInput {
  userId: string | number;
  /** 合格文本；`null` = 不合格消息（打断相邻 streak）。 */
  text: string | null;
  at?: number;
}

export interface RepeatEchoTrackerOptions {
  cooldownMs?: number;
  cooldownMessages?: number;
  maxChars?: number;
  historyCap?: number;
}

export interface RepeatEchoTracker {
  /** 打断该群的相邻 streak（命令被拦 / 不合格消息 / 机器人自己发言等）。 */
  interrupt(chatKey: string): void;
  /** 观测一条群消息；命中复读时返回要复读的文本，否则 `null`。 */
  observe(chatKey: string, input: RepeatEchoObserveInput): string | null;
  /** 清掉该群状态（测试 / 清理用）。 */
  clearChat(chatKey: string): void;
}

/** 每群一份独立状态机：相邻同文 + 异人 + 冷却（时间与条数双闸）+ 本轮只复读一次。 */
export function createRepeatEchoTracker(options: RepeatEchoTrackerOptions = {}): RepeatEchoTracker {
  const cooldownMs = options.cooldownMs ?? REPEAT_ECHO_COOLDOWN_MS;
  const cooldownMessages = options.cooldownMessages ?? REPEAT_ECHO_COOLDOWN_MESSAGES;
  const maxChars = options.maxChars ?? REPEAT_ECHO_MAX_CHARS;
  const historyCap = options.historyCap ?? REPEAT_ECHO_HISTORY_CAP;
  const chats = new Map<string, RepeatEchoChatState>();

  function stateOf(chatKey: string): RepeatEchoChatState {
    let state = chats.get(chatKey);
    if (state === undefined) {
      state = { seq: 0, streak: null, echoedHistory: new Map() };
      chats.set(chatKey, state);
    }
    return state;
  }

  return {
    interrupt(chatKey: string): void {
      const state = stateOf(chatKey);
      state.seq += 1;
      state.streak = null;
    },

    observe(chatKey: string, input: RepeatEchoObserveInput): string | null {
      const state = stateOf(chatKey);
      state.seq += 1;
      const text = input.text;
      if (text === null || codePointLength(text) > maxChars) {
        state.streak = null;
        return null;
      }
      const uid = String(input.userId);
      const now = input.at ?? Date.now();
      const streak = state.streak;
      if (streak === null || streak.text !== text) {
        state.streak = { text, senders: new Set([uid]), echoed: false };
        return null;
      }
      // 同一人连发不算「接龙」
      if (streak.senders.has(uid)) return null;
      streak.senders.add(uid);
      // 本轮已复读过（3/4/5/6 连发只复读一次）
      if (streak.echoed) return null;
      const prev = state.echoedHistory.get(text);
      if (prev !== undefined && (now - prev.at < cooldownMs || state.seq - prev.seq < cooldownMessages)) {
        // 冷却内：标记本轮已处理，防后续第 3/4 条在冷却临界点误触
        streak.echoed = true;
        return null;
      }
      streak.echoed = true;
      state.echoedHistory.delete(text);
      state.echoedHistory.set(text, { at: now, seq: state.seq });
      while (state.echoedHistory.size > historyCap) {
        const oldest = state.echoedHistory.keys().next().value;
        if (oldest === undefined) break;
        state.echoedHistory.delete(oldest);
      }
      return text;
    },

    clearChat(chatKey: string): void {
      chats.delete(chatKey);
    },
  };
}

export interface RepeatEchoHostDeps {
  /** 热配置复读总开关（延迟到期后复核：等待窗口内热关即取消）。 */
  enabled: () => boolean;
  /** 真正出站（宿主包 try/catch，fail-open）。 */
  send: (msg: ChannelMessage, text: string) => void;
  delayMs?: number;
  tracker?: RepeatEchoTracker;
}

/** 状态机 + 延迟出站调度器：入站管线只调 interrupt / onGroupMessage，零定时器细节。 */
export interface RepeatEchoHost {
  readonly tracker: RepeatEchoTracker;
  /** 打断该群相邻 streak（非群聊直接忽略）。 */
  interrupt(chatKey: string): void;
  /** 群消息入口：资格校验 + 热开关 + 状态机 + 延迟调度（不影响宿主照常收集 shard）。 */
  onGroupMessage(msg: ChannelMessage, ineligible: boolean): void;
  /** 清掉全部待发定时器（停机 / 单测收尾，严禁挂住进程）。 */
  dispose(): void;
}

export function createRepeatEchoHost(deps: RepeatEchoHostDeps): RepeatEchoHost {
  const tracker = deps.tracker ?? createRepeatEchoTracker();
  const delayMs = deps.delayMs ?? REPEAT_ECHO_DELAY_MS;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  return {
    tracker,
    interrupt(chatKey: string): void {
      if (isGroupChatKey(chatKey)) tracker.interrupt(chatKey);
    },
    onGroupMessage(msg: ChannelMessage, ineligible: boolean): void {
      if (!deps.enabled()) {
        tracker.interrupt(msg.chatKey);
        return;
      }
      // 状态机同步记账（streak.echoed / 冷却表）：等待窗口内第 3/4 条不会重复调度
      const text = tracker.observe(msg.chatKey, { userId: msg.userId, text: ineligible ? null : isEligibleRepeatEchoMessage(msg) });
      if (text === null) return;
      if (delayMs <= 0) {
        deps.send(msg, text);
        return;
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (deps.enabled()) deps.send(msg, text);
      }, delayMs);
      timer.unref?.();
      timers.add(timer);
    },
    dispose(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
