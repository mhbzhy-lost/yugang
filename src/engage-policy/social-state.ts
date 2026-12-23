/**
 * 客观社交场感追踪器（纯内存、按群隔离）：
 *  - 近 windowMs（缺省 10 分钟）滑窗：群友消息条数、鱼发言轮数 → 占屏比；
 *  - 距上次鱼发言时长、鱼上次发言后群友新消息数；
 *  - 连续静默拍（ambient 轮零发言）与连续跳过拍（policy skip）合并为 consecutiveQuietBeats，鱼一发言清零；
 *  - 最近 5 条鱼出站摘要（单条截断 120 字）供裁判近期上下文穿插；
  *  - 最近 10 条 Planner 放行用过的说话动作倾向（`recentMoves`，`RECENT_MOVES_KEEP`，按条数裁剪不随滑窗出窗），供裁判观测「近期说话方式」避免连拍同一种；
 *  - 最近 10 条常规闲聊风格样本（`recentStyleSamples`：ambient 轮非 answer 的单行首句，按条数裁剪不随滑窗出窗），
 *    供偏差闭环对照人格量化资产（篇幅 / riff 占比 / 招牌词占比）。
 * 只统计、不写库、不进 prompt；调用方传入时间戳，便于测试与批量回放。
 */
import { detectFishEightLegged, detectForcedMetaphor } from "../egress/rhetoric.ts";
import type {
  BotRoundEvent,
  BotSpeakRecord,
  EngageReplyMove,
  SocialStateSnapshot,
  SocialStateTracker,
  StyleSample,
} from "./types.ts";

export const SOCIAL_WINDOW_MS = 10 * 60_000;
export const BOT_SPEAK_KEEP = 5;
export const BOT_SPEAK_TEXT_MAX = 120;
/** 极端 DoS 防御上限：常规 10 分钟滑窗内绝不截断真实 1v1 长对话（70+ 轮）。 */
export const TURN_MAX_KEEP = 2000;
/** 每群最多保留多少条最近 Planner 放行用过的说话动作倾向（按条数裁剪，不随滑窗出窗）。 */
export const RECENT_MOVES_KEEP = 10;
/** 每群最多保留多少条常规闲聊风格样本（按条数裁剪，不随滑窗出窗），供偏差闭环对照人格量化资产。 */
export const STYLE_WINDOW_KEEP = 10;
/** 风格样本单条上限（码点）：超出视为播报 / 长文，不参与常规闲聊统计（与 style-hint 同口径）。 */
export const STYLE_SAMPLE_MAX_CODEPOINTS = 180;

const STYLE_SAMPLE_URL_RE = /https?:\/\//i;
/** 纯非文字出站占位符（say_media 的 `[图片]`、say_meme 的 `[表情包:…]`）：不污染字数分布，仍计入轮级 spokeCount。 */
const NON_TEXT_PLACEHOLDER_RE = /^\[(?:图片|表情包:.*)\]$/;

type InteractionTurn =
  | { readonly kind: "peer"; readonly userId: string; readonly at: number; readonly seq?: number }
  | { readonly kind: "anon"; readonly at: number; readonly seq?: number }
  | { readonly kind: "bot"; readonly at: number; readonly seq?: number };

interface ChatState {
  peerMsgAts: number[];
  botRoundAts: number[];
  turns: InteractionTurn[];
  lastBotSpeakAt: number | undefined;
  peerMsgsSinceLastBotSpeak: number;
  consecutiveSilentBeats: number;
  consecutiveSkippedBeats: number;
  outbound: BotSpeakRecord[];
  /** 最近几拍 Planner 放行用的说话动作倾向（旧 → 新，最多 RECENT_MOVES_KEEP 条）。 */
  recentMoves: EngageReplyMove[];
  /** 最近若干条常规闲聊风格样本（旧 → 新，最多 STYLE_WINDOW_KEEP 条）。 */
  styleSamples: StyleSample[];
  /** 最近若干轮 ambient 非 answer 开口轮的 spokeCount（含纯图/纯表情包轮，旧 → 新，最多 STYLE_WINDOW_KEEP 条）。 */
  roundSpokeCounts: number[];
}

function freshState(): ChatState {
  return {
    peerMsgAts: [],
    botRoundAts: [],
    turns: [],
    lastBotSpeakAt: undefined,
    peerMsgsSinceLastBotSpeak: 0,
    consecutiveSilentBeats: 0,
    consecutiveSkippedBeats: 0,
    outbound: [],
    recentMoves: [],
    styleSamples: [],
    roundSpokeCounts: [],
  };
}

function truncate(text: string, max: number): string {
  const chars = [...text.trim()];
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
}

/** 是否是可进滑窗的常规闲聊样本：ambient 轮、真实开口、非 answer，过滤占位符/多行/链接/超长；≥2 条时附带 messageChars。 */
function styleSampleOf(event: BotRoundEvent): StyleSample | undefined {
  if (event.kind !== "ambient" || event.spokeCount <= 0 || event.move === "answer") return undefined;
  const validTexts: string[] = [];
  for (const raw of event.spokenTexts ?? []) {
    if (typeof raw !== "string") continue;
    const text = raw.trim();
    if (text.length === 0 || NON_TEXT_PLACEHOLDER_RE.test(text)) continue;
    if (text.includes("\n") || text.includes("\r") || STYLE_SAMPLE_URL_RE.test(text)) continue;
    const chars = [...text].length;
    if (chars === 0 || chars > STYLE_SAMPLE_MAX_CODEPOINTS) continue;
    validTexts.push(text);
  }
  if (validTexts.length === 0) return undefined;
  const first = validTexts[0]!;
  const chars = [...first].length;
  const hasRhetoric = validTexts.some((t) => detectFishEightLegged(t, event.peerTexts) !== null);
  const hasMetaphor = validTexts.some((t) => detectForcedMetaphor(t, event.peerTexts) !== null);
  return {
    at: event.at,
    chars,
    ...(event.move !== undefined ? { move: event.move } : {}),
    text: first,
    ...(validTexts.length > 1 ? { messageChars: validTexts.map((t) => [...t].length), messageTexts: validTexts } : {}),
    ...(hasRhetoric ? { rhetoric: true } : {}),
    ...(hasMetaphor ? { metaphor: true } : {}),
  };
}

export function createSocialStateTracker(options: { windowMs?: number } = {}): SocialStateTracker {
  const windowMs = options.windowMs ?? SOCIAL_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new Error(`SocialStateTracker windowMs 非法：${windowMs}`);
  const states = new Map<string, ChatState>();
  // 与 recordInbound 共享的单调序号：仅在同毫秒且两侧均带 seq 时精确还原先后，未传 seq 时保留既有 <= 语义。
  let turnSeq = 0;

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
    if (state.turns.length > 0 && state.turns[0]!.at <= cutoff) {
      state.turns = state.turns.filter((turn) => turn.at > cutoff);
    }
    if (state.turns.length > TURN_MAX_KEEP) {
      state.turns = state.turns.slice(-TURN_MAX_KEEP);
    }
  };

  const pushSorted = (list: number[], at: number): void => {
    // 时间戳几乎总是升序到达；乱序时插到正确位置，保证裁剪时首元素即最旧
    if (list.length === 0 || list[list.length - 1]! <= at) list.push(at);
    else list.splice(list.findIndex((x) => x > at), 0, at);
  };

  const compareTurn = (a: InteractionTurn, b: InteractionTurn): number => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.seq !== undefined && b.seq !== undefined) return a.seq - b.seq;
    return 0;
  };

  const pushTurnSorted = (list: InteractionTurn[], turn: InteractionTurn): void => {
    if (list.length === 0 || compareTurn(list[list.length - 1]!, turn) <= 0) list.push(turn);
    else list.splice(list.findIndex((x) => compareTurn(x, turn) > 0), 0, turn);
    if (list.length > TURN_MAX_KEEP) list.splice(0, list.length - TURN_MAX_KEEP);
  };

  /**
   * 倒扫交互流计算滑窗内与同一群友连续 1v1 来回轮数：
   *  - 找最近一条非 bot 事件，缺失或 anon 直接归零；
   *  - 往回收集纯 { peerId, bot } 后缀，遇第三人 / anon / 相邻间隔 > windowMs 即停；
   *  - 相邻同侧折叠为交替序列，统计前面紧挨着 P 的 B 的数量（无硬上限）。
   */
  const computeSoloExchange = (turns: readonly InteractionTurn[]): { soloExchangeTurns: number; soloExchangePeerId?: string } => {
    let peerId: string | undefined;
    for (let i = turns.length - 1; i >= 0; i--) {
      const e = turns[i]!;
      if (e.kind === "bot") continue;
      if (e.kind === "anon") return { soloExchangeTurns: 0 };
      peerId = e.userId;
      break;
    }
    if (peerId === undefined) return { soloExchangeTurns: 0 };
    const sidesReversed: ("P" | "B")[] = [];
    let laterAt: number | undefined;
    for (let i = turns.length - 1; i >= 0; i--) {
      const e = turns[i]!;
      if (e.kind === "anon" || (e.kind === "peer" && e.userId !== peerId)) break;
      if (laterAt !== undefined && laterAt - e.at > windowMs) break;
      sidesReversed.push(e.kind === "bot" ? "B" : "P");
      laterAt = e.at;
    }
    const collapsed: ("P" | "B")[] = [];
    for (let i = sidesReversed.length - 1; i >= 0; i--) {
      const side = sidesReversed[i]!;
      if (collapsed.length === 0 || collapsed[collapsed.length - 1] !== side) collapsed.push(side);
    }
    let count = 0;
    for (let i = 1; i < collapsed.length; i++) {
      if (collapsed[i] === "B" && collapsed[i - 1] === "P") count += 1;
    }
    return count > 0 ? { soloExchangeTurns: count, soloExchangePeerId: peerId } : { soloExchangeTurns: 0 };
  };

  return {
    windowMs,

    allocateSpeakSeq() {
      return ++turnSeq;
    },

    recordInbound(chatKey, event) {
      const state = stateOf(chatKey);
      pushSorted(state.peerMsgAts, event.at);
      const userId = typeof event.userId === "string" ? event.userId.trim() : "";
      const seq = ++turnSeq;
      pushTurnSorted(
        state.turns,
        userId.length > 0 ? { kind: "peer", userId, at: event.at, seq } : { kind: "anon", at: event.at, seq },
      );
      trim(state, event.at);
      if (state.lastBotSpeakAt === undefined || event.at > state.lastBotSpeakAt) {
        state.peerMsgsSinceLastBotSpeak += 1;
      }
    },

    recordBotRound(chatKey, event) {
      const state = stateOf(chatKey);
      trim(state, event.at);
      if (event.spokeCount > 0) {
        // 1v1 交替流白名单：仅 answer / ambient 真实开口轮按 (firstSpeakAt ?? at, firstSpeakSeq) 记恰好 1 次；
        // 沉默轮、news、injection 均不写入 B、不制造假交替也不打断 1v1。
        if (event.kind === "answer" || event.kind === "ambient") {
          pushTurnSorted(state.turns, {
            kind: "bot",
            at: event.firstSpeakAt ?? event.at,
            ...(event.firstSpeakSeq !== undefined ? { seq: event.firstSpeakSeq } : {}),
          });
          trim(state, event.at);
        }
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
        // 滑窗轮级开口条数：ambient 非 answer 开口轮全记（含纯图/纯表情包轮），供 multi_msg_ratio 统计
        if (event.kind === "ambient" && event.move !== "answer") {
          state.roundSpokeCounts.push(event.spokeCount);
          if (state.roundSpokeCounts.length > STYLE_WINDOW_KEEP) {
            state.roundSpokeCounts = state.roundSpokeCounts.slice(-STYLE_WINDOW_KEEP);
          }
        }
        // 滑窗风格样本：只收常规闲聊（ambient 非 answer）的单行短文本，供偏差闭环对照人格量化资产
        const sample = styleSampleOf(event);
        if (sample !== undefined) {
          state.styleSamples.push(sample);
          if (state.styleSamples.length > STYLE_WINDOW_KEEP) state.styleSamples = state.styleSamples.slice(-STYLE_WINDOW_KEEP);
        }
      } else if (event.kind === "ambient") {
        state.consecutiveSilentBeats += 1;
      }
    },

    recordPolicySkip(chatKey, at) {
      const state = stateOf(chatKey);
      trim(state, at);
      state.consecutiveSkippedBeats += 1;
    },

    recordPlannerMove(chatKey, move) {
      const state = stateOf(chatKey);
      state.recentMoves.push(move);
      if (state.recentMoves.length > RECENT_MOVES_KEEP) state.recentMoves = state.recentMoves.slice(-RECENT_MOVES_KEEP);
    },

    recentStyleSamples(chatKey) {
      const state = states.get(chatKey);
      if (!state) return [];
      return state.styleSamples.map((sample) => ({
        ...sample,
        ...(sample.messageChars !== undefined ? { messageChars: [...sample.messageChars] } : {}),
        ...(sample.messageTexts !== undefined ? { messageTexts: [...sample.messageTexts] } : {}),
      }));
    },

    recentRoundSpokeCounts(chatKey) {
      const state = states.get(chatKey);
      if (!state) return [];
      return [...state.roundSpokeCounts];
    },

    snapshot(chatKey, now = Date.now()) {
      const state = stateOf(chatKey);
      trim(state, now);
      const botSpeaksInWindow = state.botRoundAts.length;
      const peerMsgsInWindow = state.peerMsgAts.length;
      const total = botSpeaksInWindow + peerMsgsInWindow;
      const solo = computeSoloExchange(state.turns);
      const snapshot: SocialStateSnapshot = {
        botSpeaksInWindow,
        peerMsgsInWindow,
        botSharePercent: total === 0 ? 0 : Math.round((botSpeaksInWindow / total) * 100),
        msSinceLastBotSpeak: state.lastBotSpeakAt === undefined ? undefined : Math.max(0, now - state.lastBotSpeakAt),
        peerMsgsSinceLastBotSpeak: state.peerMsgsSinceLastBotSpeak,
        consecutiveQuietBeats: state.consecutiveSilentBeats + state.consecutiveSkippedBeats,
        soloExchangeTurns: solo.soloExchangeTurns,
        ...(solo.soloExchangePeerId !== undefined ? { soloExchangePeerId: solo.soloExchangePeerId } : {}),
        // 为空时省略（既有快照形状兼容）；拷贝一份，调用方改不到内部状态
        ...(state.recentMoves.length > 0 ? { recentMoves: [...state.recentMoves] } : {}),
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
