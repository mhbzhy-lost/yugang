/** Pure type contracts of the group dual-view context core. No runtime behavior lives here. */

/** One chat message as seen by the core (already normalized by the host). */
export interface ContextMessage {
  readonly msgId: string;
  readonly speakerId: string;
  readonly speakerName: string;
  readonly text: string;
  readonly at: number;
  readonly isSelf?: boolean;
  readonly isMaster?: boolean;
  readonly isWatched?: boolean;
}

/** A topic thread the brain linked together. */
export interface ThreadLink {
  readonly topic: string;
  readonly msgIds: readonly string[];
}

/** An implicit reference (pronoun / ellipsis / reply) the brain resolved. */
export interface ImplicitReference {
  readonly kind: "pronoun" | "ellipsis" | "reply";
  readonly msgId: string;
  readonly targetMsgIds: readonly string[];
  readonly note: string;
}

/** The brain's objective handoff note to the speaker. */
export interface SituationBrief {
  readonly action: "handoff" | "ignore";
  readonly reason: string;
  readonly scene: string;
  readonly threads: readonly ThreadLink[];
  readonly references: readonly ImplicitReference[];
  readonly focusMsgIds: readonly string[];
}

/** One of our own recent utterances kept for self-repetition avoidance. */
export interface SelfUtterance {
  readonly text: string;
  readonly at: number;
}

/** Objective social field of the last window. */
export interface SocialSnapshot {
  readonly windowMs: number;
  readonly messageCount: number;
  readonly activeSpeakers: number;
  /** Share of window messages that were ours, in [0, 1]. */
  readonly selfShare: number;
  readonly consecutiveQuietBeats: number;
  readonly oneOnOne: {
    readonly active: boolean;
    readonly alternations: number;
    readonly firstSpeakAt?: number;
    readonly speakers: readonly string[];
  };
  readonly recentSelfUtterances: readonly SelfUtterance[];
}

/** All model-visible wording of the speaker user prompt, injected by the host. */
export interface ContextTemplates {
  readonly beatLabel: string;
  readonly sceneLabel: string;
  readonly briefHeader: string;
  readonly actionLabel: string;
  readonly handoffAction: string;
  readonly ignoreAction: string;
  readonly reasonLabel: string;
  readonly threadsHeader: string;
  readonly threadLine: string;
  readonly referencesHeader: string;
  readonly referenceLine: string;
  readonly focusLabel: string;
  readonly socialHeader: string;
  readonly socialLine: string;
  readonly oneOnOneActive?: string;
  readonly oneOnOneIdle?: string;
  readonly selfHeader: string;
  readonly selfLine: string;
  readonly historyHeader: string;
  readonly messageLine: string;
  readonly msgIdOpen: string;
  readonly msgIdClose: string;
  readonly msgIdSeparator: string;
}

/** Everything the host hands to the speaker prompt renderer. */
export interface SpeakerInputPacket {
  /** The current beat, already rendered by the host. Always kept under budget. */
  readonly beat: string;
  readonly brief: SituationBrief;
  readonly snapshot: SocialSnapshot;
  readonly recentMessages: readonly ContextMessage[];
  /** Optional items about what we already said/did this round; each rendered through `selfLine`. */
  readonly selfFeedback?: readonly string[];
}

export type SpeakerOutputItem =
  | { readonly kind: "text"; readonly text: string; readonly quoteId?: string }
  | { readonly kind: "voice"; readonly text: string; readonly quoteId?: string }
  | { readonly kind: "meme"; readonly token: string; readonly quoteId?: string }
  | { readonly kind: "react"; readonly emoji: string; readonly targetId?: string };

export interface ParsedSpeakerOutput {
  readonly action: "silent" | "speak";
  readonly bubbles: readonly string[];
  /** Reply target per bubble (same length as `bubbles`); `undefined` when the bubble carries no valid reply tag. */
  readonly quoteIds: readonly (string | undefined)[];
  /** Full ordered multimodal action list when multimodal prefixes are enabled. */
  readonly items?: readonly SpeakerOutputItem[];
}

export type SituationBriefValidation =
  | { readonly ok: true; readonly brief: SituationBrief }
  | { readonly ok: false; readonly error: string };
