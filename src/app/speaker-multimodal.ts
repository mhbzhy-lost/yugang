/**
 * 群聊零工具 Speaker 多模态行首标签执行模块：
 * 提取 `<watched>` 专属表情包候选、按启用能力构建 `<capabilities>`、零副作用预检并顺序执行 `text`/`voice`/`meme`/`react`。
 */
import { existsSync, rmSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { SpeakerOutputItem } from "@yugang/context";
import { FREE_SPEAK_MAX_SEGMENTS, validateOutbound, type EgressLimits, type RejectionCode } from "../egress/policy.ts";
import { extractLinks } from "../egress/seen-links.ts";
import { ledgerOf, recordMemeSent, recordReact, recordSent, type LedgerEntry } from "../egress/ledger.ts";
import type { MemeEntry } from "../media/meme-store.ts";
import { resolveQqEmojiInput } from "../screenshot/faces.ts";
import { stripVoiceTags, synthesizeToMedia, type TtsConfig } from "../tts.ts";
import { renderTemplate } from "../prompt/index.ts";
import { inMemeInbox, type OutboundPayload } from "../tools/say-shared.ts";
import { recordReplaySpeakerEvent, redactReplayText } from "./replay-hooks.ts";

const VOICE_MAX_CHARS = 200;
const VOICE_MAX_RAW_CHARS = 260;
const DEFAULT_MEME_COOLDOWN_MS = 8 * 60_000;
const REACT_COOLDOWN_MS = 60_000;
const WATCHED_MEME_RE = /memes\/[A-Za-z0-9_.-]+/g;

export type SpeakerMultimodalRejectionCode =
  | RejectionCode | "unverified_link" | "voice_off" | "voice_too_long" | "voice_failed" | "empty"
  | "say_meme_cooldown" | "say_meme_nomatch" | "say_media_inbox"
  | "platform_unsupported_react" | "react_bad" | "react_cooling" | "react_msg_invalid" | "react_need_msg_id" | "react_no_target";

export interface SpeakerItemRejection {
  readonly index: number;
  readonly code: SpeakerMultimodalRejectionCode;
  readonly reason: string;
  readonly preview: string;
}

export interface WatchedMemeCandidate {
  readonly token: string;
  readonly ref: string;
  readonly file: string;
  readonly label: string;
}

export interface SpeakerMultimodalDeps {
  readonly tts?: TtsConfig;
  readonly ttsSynthesize?: typeof synthesizeToMedia;
  readonly voiceEnabled?: boolean;
  readonly mediaRoot?: string;
  readonly sandboxRoot?: string;
  readonly react?: (conversationId: string, emoji: string, messageId?: number | string) => void | Promise<void>;
  readonly reactEnabled?: boolean;
  readonly resolveSuggestedMeme?: (convId: string, token: string) => MemeEntry | undefined;
  readonly hasSuggestedMemes?: boolean;
  readonly memeCooldownMs?: number | (() => number);
  readonly watchedSection?: string;
}

export interface SpeakerExecutedAction {
  readonly kind: "text" | "voice" | "meme" | "react";
  readonly ok: boolean;
  readonly text?: string;
  readonly quoteId?: string;
  readonly voiceRef?: string;
  readonly memeToken?: string;
  readonly memeRef?: string;
  readonly memeCaption?: string;
  readonly reactEmojiId?: string;
  readonly reactEmojiLabel?: string;
  readonly targetId?: string;
  readonly error?: string;
}

export type ValidatedSpeakerItem =
  | { readonly kind: "text"; readonly text: string; readonly quoteId?: string }
  | { readonly kind: "voice"; readonly text: string; readonly plainSpoken: string; readonly quoteId?: string }
  | { readonly kind: "meme"; readonly token: string; readonly ref: string; readonly file: string; readonly caption: string; readonly quoteId?: string }
  | { readonly kind: "react"; readonly emojiId: string; readonly label: string; readonly targetId: string };

export const RECOVERABLE_SPEAKER_CODES: ReadonlySet<SpeakerMultimodalRejectionCode> = new Set([
  "too_many_segments", "markdown", "duplicate", "too_long",
  "voice_too_long", "say_meme_cooldown", "say_meme_nomatch",
  "react_bad", "react_cooling", "react_need_msg_id", "react_msg_invalid", "react_no_target",
]);

function isSafePathUnder(root: string, relPath: string): boolean {
  const base = resolve(root);
  return resolve(base, relPath).startsWith(base + sep);
}

/** 从 `<watched>` 中提取真实存在且未逃逸 `mediaRoot` 的专属表情包文件，分配短编号 `w1`、`w2`… */
export function extractWatchedMemeCandidates(watchedSection: string | undefined, mediaRoot: string | undefined): WatchedMemeCandidate[] {
  if (!watchedSection || !mediaRoot) return [];
  const seen = new Set<string>();
  const out: WatchedMemeCandidate[] = [];
  for (const match of watchedSection.matchAll(WATCHED_MEME_RE)) {
    const ref = match[0];
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!isSafePathUnder(mediaRoot, ref) || inMemeInbox(mediaRoot, ref) || !existsSync(resolve(mediaRoot, ref))) continue;
    const file = ref.slice("memes/".length);
    out.push({ token: `w${out.length + 1}`, ref, file, label: basename(file).replace(/\.[^.]+$/, "") });
  }
  return out;
}

/** 仅针对当前已启用能力生成 `<capabilities>` 块正文；无可用能力时返回 undefined。 */
export function buildSpeakerCapabilitiesBlock(input: {
  readonly voiceEnabled: boolean;
  readonly reactEnabled: boolean;
  readonly hasMemes: boolean;
  readonly watchedMemes: readonly WatchedMemeCandidate[];
  readonly messages: Readonly<Record<string, string>> | undefined;
}): string | undefined {
  const lines: string[] = [];
  const messages = input.messages;
  if (!messages) return undefined;
  const capVoice = messages["speaker_cap_voice"];
  const capMeme = messages["speaker_cap_meme"];
  const capReact = messages["speaker_cap_react"];
  const watchedHeader = messages["speaker_watched_memes_header"];
  if (input.voiceEnabled && capVoice) lines.push(capVoice);
  if (input.hasMemes && capMeme) {
    lines.push(capMeme);
    if (input.watchedMemes.length > 0 && watchedHeader) {
      lines.push(watchedHeader, ...input.watchedMemes.map((m) => `- ${m.token}: ${m.label}`));
    }
  }
  if (input.reactEnabled && capReact) lines.push(capReact);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatReason(messages: Readonly<Record<string, string>> | undefined, code: SpeakerMultimodalRejectionCode, vars: Record<string, string> = {}): string {
  const tpl = messages?.[code === "unverified_link" ? "say_link_not_allowed" : code];
  if (!tpl) return code;
  try { return renderTemplate(tpl, vars); } catch { return code; }
}

function previewText(code: SpeakerMultimodalRejectionCode, text: string): string {
  if (code === "secret") return "[redacted]";
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : chars.join("");
}

function resolveCooldownMs(raw: number | (() => number) | undefined): number {
  const v = typeof raw === "function" ? raw() : raw;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_MEME_COOLDOWN_MS;
}

export interface ValidateSpeakerItemsInput {
  readonly items: readonly SpeakerOutputItem[];
  readonly conversationId: string;
  readonly allowedMsgIds: ReadonlySet<string>;
  readonly anchorMsgId?: string;
  readonly mustReply: boolean;
  readonly seenLinks: ReadonlySet<string>;
  readonly recent: readonly LedgerEntry[];
  readonly secrets: readonly string[];
  readonly limits: EgressLimits;
  readonly now: () => number;
  readonly messages: Readonly<Record<string, string>> | undefined;
  readonly multimodal?: SpeakerMultimodalDeps;
  readonly watchedMemes: readonly WatchedMemeCandidate[];
}

export function validateSpeakerItems(input: ValidateSpeakerItemsInput): {
  validItems: ValidatedSpeakerItem[];
  rejections: SpeakerItemRejection[];
  hasRecoverable: boolean;
} {
  const mm = input.multimodal;
  const voiceEnabled = Boolean(mm?.voiceEnabled !== false && mm?.tts?.url);
  const reactEnabled = Boolean(mm?.reactEnabled !== false && mm?.react);
  const ledger = ledgerOf(input.conversationId);
  const recent: { text: string; at: number }[] = input.recent.map((e) => ({ text: e.text, at: e.at }));
  const validItems: ValidatedSpeakerItem[] = [];
  const rejections: SpeakerItemRejection[] = [];
  const seenTexts: { text: string; at: number }[] = [];
  const mediaRoot = mm?.mediaRoot ?? input.limits.mediaRoot;
  const reject = (index: number, code: SpeakerMultimodalRejectionCode, raw: string, vars: Record<string, string> = {}): void => {
    rejections.push({ index, code, reason: formatReason(input.messages, code, vars), preview: previewText(code, raw) });
  };
  const checkText = (index: number, text: string, ts: number, freeCap: boolean): boolean => {
    const badUrl = extractLinks(text).find((url) => !input.seenLinks.has(url));
    if (badUrl !== undefined) { reject(index, "unverified_link", text, { url: badUrl }); return false; }
    const rej = validateOutbound(
      { messages: [text] },
      { limits: input.limits, now: ts, recent: [...recent, ...seenTexts], secrets: input.secrets, ...(freeCap ? { maxSegments: FREE_SPEAK_MAX_SEGMENTS } : {}) },
    );
    if (rej) { reject(index, rej.code, text, rej.vars ?? {}); return false; }
    seenTexts.push({ text, at: ts });
    return true;
  };

  for (const [index, item] of input.items.entries()) {
    const ts = input.now();
    if (item.kind === "text") {
      if (checkText(index, item.text, ts, !input.mustReply)) {
        validItems.push(item.quoteId !== undefined ? { kind: "text", text: item.text, quoteId: item.quoteId } : { kind: "text", text: item.text });
      }
      continue;
    }
    if (item.kind === "voice") {
      if (!voiceEnabled) { reject(index, "voice_off", item.text); continue; }
      const plainSpoken = stripVoiceTags(item.text).trim();
      if (!plainSpoken) { reject(index, "empty", item.text); continue; }
      if (plainSpoken.length > VOICE_MAX_CHARS || item.text.length > VOICE_MAX_RAW_CHARS) {
        reject(index, "voice_too_long", item.text, { length: String(plainSpoken.length > VOICE_MAX_CHARS ? plainSpoken.length : item.text.length) });
        continue;
      }
      if (!checkText(index, plainSpoken, ts, false)) continue;
      validItems.push(item.quoteId !== undefined
        ? { kind: "voice", text: item.text, plainSpoken, quoteId: item.quoteId }
        : { kind: "voice", text: item.text, plainSpoken });
      continue;
    }
    if (item.kind === "meme") {
      if (ledger.lastMemeAt !== undefined && ts - ledger.lastMemeAt < resolveCooldownMs(mm?.memeCooldownMs)) {
        reject(index, "say_meme_cooldown", item.token); continue;
      }
      const token = item.token.trim();
      const suggested = mm?.resolveSuggestedMeme?.(input.conversationId, token);
      const watched = suggested ? undefined : input.watchedMemes.find((w) => w.token.toLowerCase() === token.toLowerCase() || w.ref === token);
      const ref = suggested ? `memes/${suggested.file}` : watched?.ref;
      const file = suggested ? suggested.file : watched?.file;
      const caption = suggested ? suggested.caption : (watched?.label ?? "");
      if (!ref || !file) { reject(index, "say_meme_nomatch", item.token); continue; }
      if (inMemeInbox(mediaRoot, ref)) { reject(index, "say_media_inbox", ref); continue; }
      const rej = validateOutbound({ messages: [], media: ref }, { limits: { ...input.limits, mediaRoot }, now: ts, recent, secrets: input.secrets });
      if (rej) { reject(index, rej.code, ref, rej.vars ?? {}); continue; }
      validItems.push(item.quoteId !== undefined ? { kind: "meme", token, ref, file, caption, quoteId: item.quoteId } : { kind: "meme", token, ref, file, caption });
      continue;
    }
    if (!reactEnabled) { reject(index, "platform_unsupported_react", item.emoji); continue; }
    const resolved = resolveQqEmojiInput(item.emoji);
    if (!resolved) { reject(index, "react_bad", item.emoji, { raw: item.emoji }); continue; }
    if (ledger.lastReact && ledger.lastReact.emoji === resolved.id && ts - ledger.lastReact.at < REACT_COOLDOWN_MS) {
      reject(index, "react_cooling", item.emoji); continue;
    }
    let targetId: string | undefined;
    if (item.targetId) {
      if (!input.allowedMsgIds.has(item.targetId)) { reject(index, "react_msg_invalid", item.targetId); continue; }
      targetId = item.targetId;
    } else if (input.mustReply && input.anchorMsgId !== undefined) {
      targetId = input.anchorMsgId;
    } else if (input.allowedMsgIds.size === 1) {
      targetId = input.allowedMsgIds.values().next().value;
    } else {
      reject(index, input.allowedMsgIds.size > 1 ? "react_need_msg_id" : "react_no_target", item.emoji);
      continue;
    }
    validItems.push({ kind: "react", emojiId: resolved.id, label: resolved.label, targetId: targetId! });
  }
  return { validItems, rejections, hasRecoverable: rejections.some((r) => RECOVERABLE_SPEAKER_CODES.has(r.code)) };
}

export interface ExecuteSpeakerItemsInput {
  readonly items: readonly ValidatedSpeakerItem[];
  readonly conversationId: string;
  readonly chatKey?: string;
  readonly mustReply: boolean;
  readonly anchorMsgId?: string;
  readonly nonce: string;
  readonly now: () => number;
  readonly secrets: readonly string[];
  readonly limits: EgressLimits;
  readonly enqueue: (payload: OutboundPayload, options?: { readonly recordTranscript?: boolean }) => Promise<void> | void;
  readonly onSayCall?: (text: string) => void;
  readonly multimodal?: SpeakerMultimodalDeps;
  readonly signal?: AbortSignal;
}

export interface ExecuteSpeakerItemsResult {
  readonly spokenTexts: string[];
  readonly voicedCount: number;
  readonly memeCount: number;
  readonly reactedCount: number;
  readonly executedActions: SpeakerExecutedAction[];
  readonly error?: string;
}

function decideQuote(target: string | undefined, used: Set<string>): { quote: boolean; quoteId?: string } {
  if (target === undefined || used.has(target)) return { quote: false };
  used.add(target);
  return { quote: true, quoteId: target };
}

export async function executeSpeakerItems(input: ExecuteSpeakerItemsInput): Promise<ExecuteSpeakerItemsResult> {
  const spokenTexts: string[] = [];
  const executedActions: SpeakerExecutedAction[] = [];
  const usedQuoteTargets = new Set<string>();
  const ledger = ledgerOf(input.conversationId);
  const chatKey = input.chatKey ?? input.conversationId;
  let voicedCount = 0;
  let memeCount = 0;
  let reactedCount = 0;
  let bubbleSeq = 0;
  let firstBubble = true;
  const errMsg = (err: unknown): string => redactReplayText(err instanceof Error ? err.message : String(err));

  for (const item of input.items) {
    const at = input.now();
    if (item.kind === "react") {
      try {
        await input.multimodal!.react!(input.conversationId, item.emojiId, item.targetId);
        recordReact(input.conversationId, item.emojiId, at);
        reactedCount += 1;
        executedActions.push({ kind: "react", ok: true, reactEmojiId: item.emojiId, reactEmojiLabel: item.label, targetId: item.targetId });
        recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_react", ok: true, argsSummary: `${item.targetId}:${item.emojiId}`, resultSummary: item.label });
      } catch (err) {
        const error = errMsg(err);
        executedActions.push({ kind: "react", ok: false, reactEmojiId: item.emojiId, reactEmojiLabel: item.label, targetId: item.targetId, error });
        recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_react", ok: false, argsSummary: `${item.targetId}:${item.emojiId}`, resultSummary: "", error });
        return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error };
      }
      continue;
    }
    const isFirst = firstBubble;
    firstBubble = false;
    const quote = input.mustReply && isFirst
      ? decideQuote(item.quoteId ?? input.anchorMsgId, usedQuoteTargets)
      : decideQuote(item.quoteId, usedQuoteTargets);
    const quoteField = quote.quoteId !== undefined ? { quoteId: quote.quoteId } : {};
    const basePayload = {
      quote: quote.quote,
      ...quoteField,
      ...(input.mustReply && isFirst ? { quoteForce: true } : {}),
      at,
      key: `${input.conversationId}:speaker:${input.nonce}:${bubbleSeq}`,
    };
    if (item.kind === "text") {
      const safeText = redactReplayText(item.text, 160);
      try {
        await input.enqueue({ items: [item.text], ...basePayload }, { recordTranscript: true });
      } catch (err) {
        const error = errMsg(err);
        executedActions.push({ kind: "text", ok: false, text: safeText, ...quoteField, error });
        return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error };
      }
      recordSent(input.conversationId, [item.text], at);
      spokenTexts.push(item.text);
      executedActions.push({ kind: "text", ok: true, text: safeText, ...quoteField });
      bubbleSeq += 1;
      input.onSayCall?.(item.text);
      continue;
    }
    if (item.kind === "voice") {
      const safeSpoken = redactReplayText(item.plainSpoken, 160);
      const tts = input.multimodal?.tts;
      if (!tts?.url) {
        executedActions.push({ kind: "voice", ok: false, text: safeSpoken, ...quoteField, error: "voice_off" });
        recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_voice", ok: false, argsSummary: safeSpoken, resultSummary: "", error: "voice_off" });
        return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error: "voice_off" };
      }
      const writeRoot = input.multimodal?.sandboxRoot ?? input.multimodal?.mediaRoot ?? input.limits.mediaRoot;
      let voiceRef: string;
      try {
        voiceRef = (await (input.multimodal?.ttsSynthesize ?? synthesizeToMedia)(tts, item.text, writeRoot, input.signal)).ref;
      } catch (err) {
        const error = errMsg(err);
        executedActions.push({ kind: "voice", ok: false, text: safeSpoken, ...quoteField, error });
        recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_voice", ok: false, argsSummary: safeSpoken, resultSummary: "", error });
        return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error };
      }
      try {
        const rej = validateOutbound({ messages: [], voice: voiceRef }, { limits: { ...input.limits, mediaRoot: writeRoot }, now: at, recent: ledger.recent, secrets: input.secrets });
        if (rej) throw new Error(rej.code);
        await input.enqueue({ items: [], voice: voiceRef, ...basePayload }, { recordTranscript: true });
      } catch (err) {
        if (isSafePathUnder(writeRoot, voiceRef)) rmSync(resolve(writeRoot, voiceRef), { force: true });
        const error = errMsg(err);
        executedActions.push({ kind: "voice", ok: false, text: safeSpoken, voiceRef, ...quoteField, error });
        recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_voice", ok: false, argsSummary: safeSpoken, resultSummary: voiceRef, error });
        return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error };
      }
      recordSent(input.conversationId, [item.plainSpoken], at);
      spokenTexts.push(item.plainSpoken);
      executedActions.push({ kind: "voice", ok: true, text: safeSpoken, voiceRef, ...quoteField });
      recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_voice", ok: true, argsSummary: safeSpoken, resultSummary: voiceRef });
      voicedCount += 1;
      bubbleSeq += 1;
      input.onSayCall?.(item.plainSpoken);
      continue;
    }
    const safeCaption = redactReplayText(item.caption, 160);
    try {
      await input.enqueue({ items: [], media: item.ref, ...basePayload }, { recordTranscript: true });
    } catch (err) {
      const error = errMsg(err);
      executedActions.push({ kind: "meme", ok: false, memeToken: item.token, memeRef: item.ref, memeCaption: safeCaption, ...quoteField, error });
      recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_meme", ok: false, argsSummary: item.token, resultSummary: item.ref, error });
      return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions, error };
    }
    ledger.lastMemeAt = at;
    recordMemeSent(input.conversationId, item.file, at);
    recordSent(input.conversationId, [item.caption || item.ref], at);
    executedActions.push({ kind: "meme", ok: true, memeToken: item.token, memeRef: item.ref, memeCaption: safeCaption, ...quoteField });
    recordReplaySpeakerEvent({ conversationId: input.conversationId, chatKey, tool: "speaker_meme", ok: true, argsSummary: item.token, resultSummary: item.ref });
    memeCount += 1;
    bubbleSeq += 1;
    input.onSayCall?.(item.caption || item.ref);
  }
  return { spokenTexts, voicedCount, memeCount, reactedCount, executedActions };
}
