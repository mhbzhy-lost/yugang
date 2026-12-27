import type { ContextMessage, SelfUtterance, SocialSnapshot } from "./types.ts";

export const DEFAULT_SOCIAL_WINDOW_MS = 10 * 60_000;
export const DEFAULT_MAX_SELF_UTTERANCES = 5;

export interface SocialStateTracker {
  /** Records a chat message (any speaker). */
  observe(message: ContextMessage): void;
  /** Advances one beat: quiet streak grows when nothing new arrived since the previous beat. */
  markBeat(): SocialSnapshot;
  snapshot(): SocialSnapshot;
}

export interface SocialStateTrackerOptions {
  readonly windowMs?: number;
  readonly maxSelfUtterances?: number;
  readonly now?: () => number;
}

/**
 * Objective social field: sliding window occupancy, quiet-beat streak, unbounded 1v1 alternation
 * counter (third speaker or a same-speaker repeat resets it; out-of-order arrivals never break it)
 * and a bounded ring of our own recent utterances.
 */
export function createSocialStateTracker(options: SocialStateTrackerOptions = {}): SocialStateTracker {
  const windowMs = options.windowMs ?? DEFAULT_SOCIAL_WINDOW_MS;
  const maxSelf = Math.max(1, options.maxSelfUtterances ?? DEFAULT_MAX_SELF_UTTERANCES);
  const now = options.now ?? (() => Date.now());

  const window: ContextMessage[] = [];
  const selfRing: SelfUtterance[] = [];
  let quietBeats = 0;
  let messagesSinceBeat = 0;
  let lastAt = Number.NEGATIVE_INFINITY;
  let alternations = 0;
  let runSpeakers: string[] = [];
  let lastSpeaker: string | undefined;
  let runHasSelf = false;
  let firstSpeakAt: number | undefined;

  function observe(message: ContextMessage): void {
    if (message.at >= lastAt) {
      lastAt = message.at;
      const known = runSpeakers.includes(message.speakerId);
      if (lastSpeaker !== undefined && runSpeakers.length >= 2 && !known) {
        // a third speaker breaks the pair: counter goes to zero
        alternations = 0;
        runSpeakers = [message.speakerId];
        firstSpeakAt = undefined;
        runHasSelf = message.isSelf === true;
      } else if (lastSpeaker === message.speakerId) {
        // same speaker repeats
        alternations = 1;
        runSpeakers = [message.speakerId];
        firstSpeakAt = message.at;
      } else if (lastSpeaker !== undefined && alternations > 0) {
        alternations += 1;
        if (!known) runSpeakers.push(message.speakerId);
      } else if (lastSpeaker !== undefined) {
        alternations = 2;
        runSpeakers = [lastSpeaker, message.speakerId];
        firstSpeakAt = message.at;
      } else {
        alternations = 1;
        runSpeakers = [message.speakerId];
        firstSpeakAt = message.at;
      }
      lastSpeaker = message.speakerId;
      runHasSelf = message.isSelf === true ? true : (alternations === 1 ? false : runHasSelf);
    }
    messagesSinceBeat += 1;
    window.push(message);
    if (message.isSelf) {
      selfRing.push({ text: message.text, at: message.at });
      while (selfRing.length > maxSelf) selfRing.shift();
    }
  }

  function snapshot(): SocialSnapshot {
    const t = now();
    while (window.length > 0 && window[0].at <= t - windowMs) window.shift();
    const speakers = new Set<string>();
    let selfCount = 0;
    for (const item of window) {
      speakers.add(item.speakerId);
      if (item.isSelf) selfCount += 1;
    }
    return {
      windowMs,
      messageCount: window.length,
      activeSpeakers: speakers.size,
      selfShare: window.length === 0 ? 0 : selfCount / window.length,
      consecutiveQuietBeats: quietBeats,
      oneOnOne: {
        active: alternations >= 2 && runHasSelf,
        alternations,
        firstSpeakAt,
        speakers: [...runSpeakers],
      },
      recentSelfUtterances: selfRing.map((item) => ({ ...item })),
    };
  }

  return {
    observe,
    markBeat() {
      quietBeats = messagesSinceBeat === 0 ? quietBeats + 1 : 0;
      messagesSinceBeat = 0;
      return snapshot();
    },
    snapshot,
  };
}
