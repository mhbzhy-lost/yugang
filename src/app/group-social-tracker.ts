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
  lastBotUtterance?(chatKey: string): { readonly text: string; readonly at: number } | undefined;
  reset(chatKey: string): void;
}

const LAST_BOT_UTTERANCE_MAX = 80;

export function createGroupSocialTracker(options: { readonly now?: () => number } = {}): GroupSocialTracker {
  const trackers = new Map<string, SocialStateTracker>();
  const lastSelf = new Map<string, { readonly text: string; readonly at: number }>();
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
      const parts: string[] = [];
      for (const text of texts) {
        selfSeq += 1;
        tracker.observe({ msgId: `self-${selfSeq}`, speakerId: "self", speakerName: "", text, at, isSelf: true });
        const cleaned = text.replace(/\s+/g, " ").trim();
        if (cleaned) parts.push(cleaned);
      }
      if (parts.length > 0) {
        const merged = Array.from(parts.join(" ")).slice(0, LAST_BOT_UTTERANCE_MAX).join("");
        lastSelf.set(chatKey, { text: merged, at });
      }
    },
    recordSilentBeat(chatKey) {
      return trackerOf(chatKey).markBeat();
    },
    snapshot(chatKey) {
      return trackerOf(chatKey).snapshot();
    },
    lastBotUtterance(chatKey) {
      return lastSelf.get(chatKey);
    },
    reset(chatKey) {
      trackers.delete(chatKey);
      lastSelf.delete(chatKey);
    },
  };
}

/** Process-wide default group social tracker (strictly partitioned by chatKey). */
export const groupSocialTracker = createGroupSocialTracker();
