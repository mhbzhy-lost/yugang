import {
  countSegments,
  detectForbiddenMarkdown,
  detectSecretOrPath,
  extractNormalizedUrls,
  longestCommonSubstringLen,
  normalizeForDedup,
  splitGroupBubble,
} from "./egress_text_checks.ts";

export const MAX_UTTERANCES_PER_ROUND = 6;
export const MAX_GROUP_BUBBLES_PER_CALL = 3;
export const MAX_FREE_SEGMENTS = 4;
export const MAX_DEDUP_HISTORY = 200;
export const MAX_PLAGIARISM_SOURCES = 40;
export const PLAGIARISM_MIN_LEN = 24;
export const MAX_WHITELIST_URLS = 40;
export const MAX_MENTIONS = 3;
export const MAX_MENTION_ID_LEN = 64;

export interface EgressRequest {
  readonly kind: "say_words" | "say_media" | "say_meme" | "say_voice";
  readonly messages?: readonly string[];
  readonly hasMedia?: boolean;
  readonly hasVoice?: boolean;
  readonly hasFile?: boolean;
  readonly mentions?: readonly string[];
  readonly replyTo?: string;
}

export interface EgressState {
  readonly chatKind: "group" | "private";
  readonly freeTurn: boolean;
  readonly isSubagentReturn?: boolean;
  readonly utterancesSent: number;
  readonly recentSent: readonly string[];
  readonly recentSources: readonly string[];
  readonly toolUrlsThisRound: readonly string[];
  readonly groupMembers?: readonly string[] | null;
  readonly windowMessageIds?: readonly string[];
  readonly forceQuoteMessageId?: string;
  readonly quotedTargetsThisRound?: readonly string[];
}

export interface PlannedBubble {
  readonly text: string;
  readonly mentions: readonly string[];
  readonly replyTo?: string;
}

export type EgressDecision =
  | {
      readonly ok: true;
      readonly bubbles: readonly PlannedBubble[];
      readonly nextUtterancesSent: number;
      readonly attachedQuote?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface ZeroEgressNudgeContext {
  readonly isMandatoryAtTurn: boolean;
  readonly utterancesSent: number;
  readonly alreadyNudged: boolean;
  readonly hasDirectSendToolCall: boolean;
  readonly isSilentTurn: boolean;
  readonly hasMixedNonAtInPendingWindow: boolean;
}

function validateMediaMutex(req: EgressRequest): string | null {
  const hasMedia = Boolean(req.hasMedia);
  const hasVoice = Boolean(req.hasVoice);
  const hasFile = Boolean(req.hasFile);
  if (hasFile && (hasMedia || hasVoice)) return "文件不能与媒体或语音同时发送";
  if (hasVoice && hasMedia) return "语音不能和图片、表情包一起发，选一个";
  return null;
}

function validateMentions(
  rawMentions: readonly string[] | undefined,
  state: EgressState,
): { ok: true; mentions: string[] } | { ok: false; reason: string } {
  if (!rawMentions || rawMentions.length === 0) return { ok: true, mentions: [] };

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of rawMentions) {
    const id = item.trim();
    if (id.toLowerCase() === "all") return { ok: false, reason: "不能 @ 全体成员" };
    if (id.length === 0 || id.length > MAX_MENTION_ID_LEN || /\s/.test(id)) {
      return { ok: false, reason: "@ 的目标不合法" };
    }
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }

  if (deduped.length > MAX_MENTIONS) return { ok: false, reason: `最多 @ ${MAX_MENTIONS} 个人` };

  if (state.chatKind === "group") {
    if (!state.groupMembers) return { ok: false, reason: "拿不到本群成员名单，拒绝主动 @" };
    const memberSet = new Set(state.groupMembers);
    for (const id of deduped) {
      if (!memberSet.has(id)) return { ok: false, reason: `@ 的目标 ${id} 不是本群成员` };
    }
  }

  return { ok: true, mentions: deduped };
}

function resolveQuote(
  requestedReplyTo: string | undefined,
  state: EgressState,
): { ok: true; replyTo?: string } | { ok: false; reason: string } {
  let target: string | undefined;
  if (requestedReplyTo !== undefined && requestedReplyTo.trim().length > 0) {
    const reqId = requestedReplyTo.trim();
    if (state.windowMessageIds && !state.windowMessageIds.includes(reqId)) {
      return { ok: false, reason: `引用的消息 ${reqId} 不在本轮窗口内` };
    }
    target = reqId;
  } else if (state.forceQuoteMessageId) {
    target = state.forceQuoteMessageId;
  }
  if (!target || state.quotedTargetsThisRound?.includes(target)) return { ok: true };
  return { ok: true, replyTo: target };
}

function validateBubbleText(
  text: string,
  state: EgressState,
  dedupSet: ReadonlySet<string>,
  sources: readonly string[],
  allowedUrls: ReadonlySet<string>,
): string | null {
  if (state.chatKind === "group" && state.freeTurn && !state.isSubagentReturn) {
    const segments = countSegments(text);
    if (segments > MAX_FREE_SEGMENTS) {
      return `没被 @ 自由接话时单条最多 ${MAX_FREE_SEGMENTS} 段（这段切成了 ${segments} 段）`;
    }
  }
  const mdErr = detectForbiddenMarkdown(text);
  if (mdErr) return mdErr;
  const secretErr = detectSecretOrPath(text);
  if (secretErr) return secretErr;
  const norm = normalizeForDedup(text);
  if (norm.length > 0 && dedupSet.has(norm)) return "刚说过一样的话，换个说法或者别说";
  for (const src of sources) {
    const overlap = longestCommonSubstringLen(text, src);
    if (overlap >= PLAGIARISM_MIN_LEN) {
      return `这段是从思考或工具结果里抄的（连续 ${overlap} 字重合），自己重说一遍`;
    }
  }
  for (const url of extractNormalizedUrls(text)) {
    if (!allowedUrls.has(url)) {
      return `这个链接不是你这轮工具结果里出现过的（${url}）`;
    }
  }
  return null;
}

function prepareTexts(req: EgressRequest, state: EgressState): string[] {
  const rawList = req.messages ?? [];
  if (req.kind !== "say_words") return rawList.map((item) => item.trim());
  const capped =
    state.chatKind === "group" ? rawList.slice(0, MAX_GROUP_BUBBLES_PER_CALL) : [...rawList];
  if (state.chatKind === "group" && capped.length === 1) return splitGroupBubble(capped[0] ?? "");
  return capped.map((item) => item.trim());
}

export function validateEgress(req: EgressRequest, state: EgressState): EgressDecision {
  if (state.utterancesSent >= MAX_UTTERANCES_PER_ROUND) {
    return { ok: false, reason: "这一轮发得太密了，先停一下" };
  }
  const mutexErr = validateMediaMutex(req);
  if (mutexErr) return { ok: false, reason: mutexErr };

  const texts = prepareTexts(req, state);
  const hasAttachment = Boolean(req.hasMedia || req.hasVoice || req.hasFile);
  if ((texts.length === 0 || texts.some((t) => t.length === 0)) && !hasAttachment) {
    return { ok: false, reason: "空消息，没什么可说的" };
  }

  const dedupSet = new Set(
    state.recentSent
      .slice(-MAX_DEDUP_HISTORY)
      .map(normalizeForDedup)
      .filter((s) => s.length > 0),
  );
  const sources = state.recentSources.slice(-MAX_PLAGIARISM_SOURCES);
  const allowedUrls = new Set(
    state.toolUrlsThisRound
      .slice(0, MAX_WHITELIST_URLS)
      .map((u) => u.replace(/^https?:\/\//i, (s) => s.toLowerCase())),
  );

  for (const text of texts) {
    if (text.length === 0) continue;
    const err = validateBubbleText(text, state, dedupSet, sources, allowedUrls);
    if (err) return { ok: false, reason: err };
    const norm = normalizeForDedup(text);
    if (norm.length > 0) dedupSet.add(norm);
  }

  const mentionCheck = validateMentions(req.mentions, state);
  if (!mentionCheck.ok) return { ok: false, reason: mentionCheck.reason };
  const quoteCheck = resolveQuote(req.replyTo, state);
  if (!quoteCheck.ok) return { ok: false, reason: quoteCheck.reason };

  const finalTexts = texts.length > 0 ? texts : [""];
  const bubbles: PlannedBubble[] = finalTexts.map((text, idx) => {
    const isFirst = idx === 0;
    const base: PlannedBubble = { text, mentions: isFirst ? mentionCheck.mentions : [] };
    return isFirst && quoteCheck.replyTo !== undefined
      ? { ...base, replyTo: quoteCheck.replyTo }
      : base;
  });

  const nextUtterancesSent = state.utterancesSent + 1;
  return quoteCheck.replyTo !== undefined
    ? { ok: true, bubbles, nextUtterancesSent, attachedQuote: quoteCheck.replyTo }
    : { ok: true, bubbles, nextUtterancesSent };
}

export function shouldNudgeZeroEgress(ctx: ZeroEgressNudgeContext): boolean {
  return (
    ctx.isMandatoryAtTurn &&
    ctx.utterancesSent === 0 &&
    !ctx.alreadyNudged &&
    !ctx.hasDirectSendToolCall &&
    !ctx.isSilentTurn &&
    !ctx.hasMixedNonAtInPendingWindow
  );
}
