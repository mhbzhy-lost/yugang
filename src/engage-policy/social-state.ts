/**
 * 客观社交场感追踪器（纯内存、按群隔离）：
 *  - 近 windowMs（缺省 10 分钟）滑窗：群友消息条数、鱼发言轮数 → 占屏比；
 *  - 距上次鱼发言时长、鱼上次发言后群友新消息数；
 *  - 连续静默拍（ambient 轮零发言）与连续跳过拍（policy skip）合并为 consecutiveQuietBeats，鱼一发言清零；
 *  - 最近 5 条鱼出站摘要（单条截断 120 字）供裁判近期上下文穿插。
 * 只统计、不写库、不进 prompt；调用方传入时间戳，便于测试与批量回放。
 */
import type {
  BotRoundEvent,
  BotSpeakRecord,
  SocialStateSnapshot,
  SocialStateTracker,
} from "./types.ts";

export const SOCIAL_WINDOW_MS = 10 * 60_000;
export const BOT_SPEAK_KEEP = 5;
export const BOT_SPEAK_TEXT_MAX = 120;

interface ChatState {
  peerMsgAts: number[];
  botRoundAts: number[];
  lastBotSpeakAt: number | undefined;
  peerMsgsSinceLastBotSpeak: number;
  consecutiveSilentBeats: number;
  consecutiveSkippedBeats: number;
  outbound: BotSpeakRecord[];
}

function freshState(): ChatState {
  return {
    peerMsgAts: [],
    botRoundAts: [],
    lastBotSpeakAt: undefined,
    peerMsgsSinceLastBotSpeak: 0,
    consecutiveSilentBeats: 0,
    consecutiveSkippedBeats: 0,
    outbound: [],
  };
}

function truncate(text: string, max: number): string {
  const chars = [...text.trim()];
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
}

export function createSocialStateTracker(options: { windowMs?: number } = {}): SocialStateTracker {
  const windowMs = options.windowMs ?? SOCIAL_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new Error(`SocialStateTracker windowMs 非法：${windowMs}`);
  const states = new Map<string, ChatState>();

  const stateOf = (chatKey: string): ChatState => {
    let state = states.get(chatKey);
    if (!state) {
      state = freshState();
      states.set(chatKey, state);
    }
    return state;
  };

  /** 滑窗裁剪：早于等于 now - windowMs 的时间戳出窗（窗口为左开区间 (now - windowMs, now]）。 */
  const trim = (state: ChatState, now: number): void => {
    const cutoff = now - windowMs;
    if (state.peerMsgAts.length > 0 && state.peerMsgAts[0]! <= cutoff) {
      state.peerMsgAts = state.peerMsgAts.filter((at) => at > cutoff);
    }
    if (state.botRoundAts.length > 0 && state.botRoundAts[0]! <= cutoff) {
      state.botRoundAts = state.botRoundAts.filter((at) => at > cutoff);
    }
  };

  const pushSorted = (list: number[], at: number): void => {
    // 时间戳几乎总是升序到达；乱序时插到正确位置，保证裁剪时首元素即最旧
    if (list.length === 0 || list[list.length - 1]! <= at) list.push(at);
    else list.splice(list.findIndex((x) => x > at), 0, at);
  };

  return {
    windowMs,

    recordInbound(chatKey, event) {
      const state = stateOf(chatKey);
      pushSorted(state.peerMsgAts, event.at);
      trim(state, event.at);
      if (state.lastBotSpeakAt === undefined || event.at > state.lastBotSpeakAt) {
        state.peerMsgsSinceLastBotSpeak += 1;
      }
    },

    recordBotRound(chatKey, event) {
      const state = stateOf(chatKey);
      trim(state, event.at);
      if (event.spokeCount > 0) {
        pushSorted(state.botRoundAts, event.at);
        state.lastBotSpeakAt = event.at;
        state.consecutiveSilentBeats = 0;
        state.consecutiveSkippedBeats = 0;
        state.peerMsgsSinceLastBotSpeak = 0;
        for (const text of event.spokenTexts ?? []) {
          if (typeof text !== "string" || text.trim().length === 0) continue;
          state.outbound.push({ at: event.at, text: truncate(text, BOT_SPEAK_TEXT_MAX) });
        }
        if (state.outbound.length > BOT_SPEAK_KEEP) state.outbound = state.outbound.slice(-BOT_SPEAK_KEEP);
      } else if (event.kind === "ambient") {
        state.consecutiveSilentBeats += 1;
      }
    },

    recordPolicySkip(chatKey, at) {
      const state = stateOf(chatKey);
      trim(state, at);
      state.consecutiveSkippedBeats += 1;
    },

    snapshot(chatKey, now = Date.now()) {
      const state = stateOf(chatKey);
      trim(state, now);
      const botSpeaksInWindow = state.botRoundAts.length;
      const peerMsgsInWindow = state.peerMsgAts.length;
      const total = botSpeaksInWindow + peerMsgsInWindow;
      const snapshot: SocialStateSnapshot = {
        botSpeaksInWindow,
        peerMsgsInWindow,
        botSharePercent: total === 0 ? 0 : Math.round((botSpeaksInWindow / total) * 100),
        msSinceLastBotSpeak: state.lastBotSpeakAt === undefined ? undefined : Math.max(0, now - state.lastBotSpeakAt),
        peerMsgsSinceLastBotSpeak: state.peerMsgsSinceLastBotSpeak,
        consecutiveQuietBeats: state.consecutiveSilentBeats + state.consecutiveSkippedBeats,
      };
      return snapshot;
    },

    recentBotSpeaks(chatKey, limit = BOT_SPEAK_KEEP) {
      const state = states.get(chatKey);
      if (!state) return [];
      const n = Math.max(0, Math.min(limit, state.outbound.length));
      return state.outbound.slice(state.outbound.length - n).map((record) => ({ ...record }));
    },
  };
}
