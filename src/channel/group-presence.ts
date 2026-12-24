/**
 * 群聊旁听存在感状态跟踪器（平台无关、纯内存、按群隔离）。
 *
 * 替代外置 planner 的复杂场感状态，只维护最轻量的两个计数：
 * - skippedBeats：连续潜水（未开口且未贴表情）拍数；
 * - consecutiveSpeaks：连续接话（开口或贴表情）拍数。
 */

export interface GroupPresenceSnapshot {
  readonly skippedBeats: number;
  readonly consecutiveSpeaks: number;
}

export interface GroupPresenceTracker {
  snapshot(chatKey: string): GroupPresenceSnapshot;
  recordOutcome(chatKey: string, spoke: boolean): void;
  reset(chatKey: string): void;
}

const INITIAL_SNAPSHOT: GroupPresenceSnapshot = { skippedBeats: 0, consecutiveSpeaks: 0 };

export function createGroupPresenceTracker(): GroupPresenceTracker {
  const states = new Map<string, GroupPresenceSnapshot>();
  return {
    snapshot(chatKey) {
      return states.get(chatKey) ?? INITIAL_SNAPSHOT;
    },
    recordOutcome(chatKey, spoke) {
      const prev = states.get(chatKey) ?? INITIAL_SNAPSHOT;
      states.set(
        chatKey,
        spoke
          ? { skippedBeats: 0, consecutiveSpeaks: prev.consecutiveSpeaks + 1 }
          : { skippedBeats: prev.skippedBeats + 1, consecutiveSpeaks: 0 },
      );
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
): string {
  if (options?.mentionsBot === true) return "有人@了你";
  if (snapshot.skippedBeats > 0) return `已连续潜水 ${snapshot.skippedBeats} 拍`;
  if (snapshot.consecutiveSpeaks > 0) return `已连续接话 ${snapshot.consecutiveSpeaks} 拍`;
  return "旁听中";
}
