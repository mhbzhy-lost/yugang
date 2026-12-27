import { loadDefaultMessages, renderPromptMessage, requireMessage } from "../prompt/index.ts";
import type { MessageTable } from "./model-input.ts";
/**
 * 群聊旁听存在感状态跟踪器（平台无关、纯内存、按群隔离）。
 *
 * 替代外置 planner 的复杂场感状态，只维护最轻量的两个计数：
 * - skippedBeats：连续潜水（未开口且未贴表情）拍数；
 * - consecutiveSpeaks：连续发言（开口）拍数；贴表情（reacted）清零 skippedBeats 但不累加 consecutiveSpeaks。
 */

export type GroupPresenceOutcome = "spoke" | "reacted" | "skipped";

export interface GroupPresenceSnapshot {
  readonly skippedBeats: number;
  readonly consecutiveSpeaks: number;
}

export interface GroupPresenceTracker {
  snapshot(chatKey: string): GroupPresenceSnapshot;
  recordOutcome(chatKey: string, outcome: boolean | GroupPresenceOutcome): void;
  reset(chatKey: string): void;
}

const INITIAL_SNAPSHOT: GroupPresenceSnapshot = { skippedBeats: 0, consecutiveSpeaks: 0 };

export function createGroupPresenceTracker(): GroupPresenceTracker {
  const states = new Map<string, GroupPresenceSnapshot>();
  return {
    snapshot(chatKey) {
      return states.get(chatKey) ?? INITIAL_SNAPSHOT;
    },
    recordOutcome(chatKey, outcome) {
      const prev = states.get(chatKey) ?? INITIAL_SNAPSHOT;
      const normalized: GroupPresenceOutcome =
        typeof outcome === "boolean" ? (outcome ? "spoke" : "skipped") : outcome;
      if (normalized === "spoke") {
        states.set(chatKey, { skippedBeats: 0, consecutiveSpeaks: prev.consecutiveSpeaks + 1 });
      } else if (normalized === "reacted") {
        states.set(chatKey, { skippedBeats: 0, consecutiveSpeaks: prev.consecutiveSpeaks });
      } else {
        states.set(chatKey, { skippedBeats: prev.skippedBeats + 1, consecutiveSpeaks: 0 });
      }
    },
    reset(chatKey) {
      states.delete(chatKey);
    },
  };
}

/** 将旁听状态快照渲染为群聊窗口头的短状态词。 */
export function formatGroupPresenceStatus(
  snapshot: GroupPresenceSnapshot,
  options?: { readonly mentionsBot?: boolean },
  messages: MessageTable = loadDefaultMessages(),
): string {
  if (options?.mentionsBot === true) return requireMessage(messages, "presence_mentioned");
  if (snapshot.skippedBeats > 0) return renderPromptMessage(messages, "presence_diving", { count: String(snapshot.skippedBeats) });
  if (snapshot.consecutiveSpeaks > 0) return renderPromptMessage(messages, "presence_speaking", { count: String(snapshot.consecutiveSpeaks) });
  return requireMessage(messages, "presence_idle");
}
