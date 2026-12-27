/**
 * Speaker 尾部轻量篇幅拨片（零 I/O 纯逻辑，零口癖例词）：
 * 仅按滑动窗口内真实发声的长度与多泡率分布，对照人格 `PersonaStyleProfile` 给出纯篇幅/气泡数档位提示。
 *
 * 约定：
 * - 绝不消费 `tinyTokens` / `signatureTokens`，不向提示词注入任何具体例词；
 * - 必答拍（mustReply）或带客观现场事实（hasSceneFacts）时不介入；
 * - 冷启动（窗口内发声拍数 < 3）时不介入；
 * - 上一发声拍已注入过拨片时强制休眠 1 拍，绝不连推。
 */
import {
  LONG_MSG_THRESHOLD_CHARS,
  SHORT_MSG_THRESHOLD_CHARS,
  TINY_MSG_THRESHOLD_CHARS,
  type PersonaStyleProfile,
} from "../prompt/engage-profile.ts";

export const WINDOW_BEATS = 16;
const MIN_BEATS_FOR_PACING = 2;

export type SpeakerLengthNudgeKind = "shorten" | "single" | "tiny" | "short" | "multi";

export interface SpeakerLengthPacingInput {
  readonly profile: PersonaStyleProfile | undefined;
  readonly mustReply: boolean;
  readonly hasSceneFacts: boolean;
}

export interface SpeakerLengthPacer {
  pick(chatKey: string, input: SpeakerLengthPacingInput): SpeakerLengthNudgeKind | undefined;
  record(chatKey: string, spokenTexts: readonly string[], nudged: boolean): void;
  reset(chatKey: string): void;
}

interface BeatRecord {
  readonly bubbleLengths: readonly number[];
  readonly nudged: boolean;
}

function codePointLength(text: string): number {
  return [...text].length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** 创建 per-chat 隔离的 Speaker 篇幅拨片状态机。 */
export function createSpeakerLengthPacer(): SpeakerLengthPacer {
  const windows = new Map<string, BeatRecord[]>();
  const lastNudges = new Map<string, SpeakerLengthNudgeKind>();

  return {
    pick(chatKey, { profile, mustReply, hasSceneFacts }) {
      if (!profile || mustReply || hasSceneFacts) return undefined;
      const records = windows.get(chatKey);
      if (!records || records.length < MIN_BEATS_FOR_PACING) return undefined;
      if (records[records.length - 1]!.nudged) return undefined;

      const allLengths: number[] = [];
      let multiBeats = 0;
      for (const beat of records) {
        if (beat.bubbleLengths.length >= 2) multiBeats += 1;
        for (const len of beat.bubbleLengths) allLengths.push(len);
      }
      if (allLengths.length === 0) return undefined;

      const totalBubbles = allLengths.length;
      const actualLongRatio = allLengths.filter((len) => len > LONG_MSG_THRESHOLD_CHARS).length / totalBubbles;
      const actualShortRatio = allLengths.filter((len) => len <= SHORT_MSG_THRESHOLD_CHARS).length / totalBubbles;
      const actualTinyRatio = allLengths.filter((len) => len <= TINY_MSG_THRESHOLD_CHARS).length / totalBubbles;
      const actualP50 = median(allLengths);
      const actualMultiRatio = multiBeats / records.length;

      const needsShorten =
        (profile.longRatio !== undefined && actualLongRatio > profile.longRatio + 0.12)
        || (profile.lengthP50 !== undefined && actualP50 > profile.lengthP50 + 6);
      const needsSingle = profile.multiMsgRatio !== undefined && actualMultiRatio > profile.multiMsgRatio + 0.18;
      const needsTiny =
        profile.tinyRatio !== undefined
        && profile.tinyRatio > 0
        && actualTinyRatio < profile.tinyRatio - 0.03
        && allLengths.slice(-Math.max(4, Math.round(1 / profile.tinyRatio))).every((len) => len > TINY_MSG_THRESHOLD_CHARS);
      const needsShort = profile.shortRatio !== undefined && actualShortRatio < profile.shortRatio - 0.10;
      const needsMulti =
        profile.multiMsgRatio !== undefined
        && profile.multiMsgRatio > 0
        && actualMultiRatio < profile.multiMsgRatio - 0.12
        && records.length >= 4
        && records.slice(-4).every((beat) => beat.bubbleLengths.length === 1);

      let chosen: SpeakerLengthNudgeKind | undefined;
      if (needsShorten) {
        chosen = "shorten";
      } else if (needsSingle && lastNudges.get(chatKey) === "single" && (needsTiny || needsShort)) {
        // 防饿死：上一轮刚推过 single，本轮优先轮转到 tiny / short
        chosen = needsTiny ? "tiny" : "short";
      } else if (needsSingle) {
        chosen = "single";
      } else if (needsTiny) {
        chosen = "tiny";
      } else if (needsShort) {
        chosen = "short";
      } else if (needsMulti) {
        chosen = "multi";
      }

      if (chosen !== undefined) lastNudges.set(chatKey, chosen);
      return chosen;
    },

    record(chatKey, spokenTexts, nudged) {
      if (spokenTexts.length === 0) return;
      let list = windows.get(chatKey);
      if (!list) {
        list = [];
        windows.set(chatKey, list);
      }
      list.push({
        bubbleLengths: spokenTexts.map(codePointLength),
        nudged,
      });
      if (list.length > WINDOW_BEATS) {
        list.splice(0, list.length - WINDOW_BEATS);
      }
    },

    reset(chatKey) {
      windows.delete(chatKey);
      lastNudges.delete(chatKey);
    },
  };
}
