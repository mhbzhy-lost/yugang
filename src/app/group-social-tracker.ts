/**
 * Standalone per-chat group social field tracker.
 * Decoupled from legacy Brain bridge so thin Router and direct Speaker coordinator share one state source.
 */
import { createSocialStateTracker, type ContextMessage, type SocialSnapshot, type SocialStateTracker } from "@yugang/context";
import { replayNow } from "./replay-hooks.ts";

export interface GroupSocialTracker {
  recordPeerMessage(chatKey: string, message: ContextMessage): void;
  recordBotSpeak(chatKey: string, texts: readonly string[], at: number): void;
  recordSilentBeat(chatKey: string): SocialSnapshot;
  snapshot(chatKey: string): SocialSnapshot;
  reset(chatKey: string): void;
}

export function createGroupSocialTracker(options: { readonly now?: () => number } = {}): GroupSocialTracker {
  const trackers = new Map<string, SocialStateTracker>();
  let selfSeq = 0;
  const clock = options.now ?? replayNow;

  const trackerOf = (chatKey: string): SocialStateTracker => {
    let tracker = trackers.get(chatKey);
    if (!tracker) {
      tracker = createSocialStateTracker({ now: clock });
      trackers.set(chatKey, tracker);
    }
    return tracker;
  };

  return {
    recordPeerMessage(chatKey, message) {
      trackerOf(chatKey).observe(message);
    },
    recordBotSpeak(chatKey, texts, at) {
      const tracker = trackerOf(chatKey);
      for (const text of texts) {
        selfSeq += 1;
        tracker.observe({ msgId: `self-${selfSeq}`, speakerId: "self", speakerName: "", text, at, isSelf: true });
      }
    },
    recordSilentBeat(chatKey) {
      return trackerOf(chatKey).markBeat();
    },
    snapshot(chatKey) {
      return trackerOf(chatKey).snapshot();
    },
    reset(chatKey) {
      trackers.delete(chatKey);
    },
  };
}

/** Process-wide default group social tracker (strictly partitioned by chatKey). */
export const groupSocialTracker = createGroupSocialTracker();
