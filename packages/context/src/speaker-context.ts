import type { ContextMessage, ContextTemplates, ParsedSpeakerOutput, SituationBrief, SocialSnapshot, SpeakerInputPacket } from "./types.ts";
import { fill, neutralizeControlTags } from "./text.ts";

/** Conservative char budget for an 8k-token pure-text speaker model. */
export const DEFAULT_SPEAKER_MAX_CHARS = 4200;
export const DEFAULT_MAX_BUBBLES = 3;

function formatIds(ids: readonly string[], t: ContextTemplates): string {
  return ids.length === 0 ? "" : `${t.msgIdOpen}${ids.join(t.msgIdSeparator)}${t.msgIdClose}`;
}

function formatTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function wrapXml(tag: string, body: string): string {
  const clean = body.trim();
  return clean.length > 0 ? `<${tag}>\n${clean}\n</${tag}>` : "";
}

function renderBrief(brief: SituationBrief, t: ContextTemplates): string {
  const scene = neutralizeControlTags(brief.scene.trim());
  if (
    scene.length === 0 &&
    brief.threads.length === 0 &&
    brief.references.length === 0 &&
    brief.focusMsgIds.length === 0
  ) {
    return "";
  }
  const lines: string[] = [t.briefHeader];
  if (scene.length > 0) lines.push(fill(t.sceneLabel + "{{scene}}\n", { scene }));
  if (brief.threads.length > 0) {
    lines.push(t.threadsHeader);
    for (const thread of brief.threads) {
      lines.push(fill(t.threadLine, { topic: neutralizeControlTags(thread.topic), msgIds: formatIds(thread.msgIds, t) }));
    }
  }
  if (brief.references.length > 0) {
    lines.push(t.referencesHeader);
    for (const ref of brief.references) {
      lines.push(fill(t.referenceLine, { kind: ref.kind, msgId: formatIds([ref.msgId], t), targets: formatIds(ref.targetMsgIds, t), note: neutralizeControlTags(ref.note) }));
    }
  }
  if (brief.focusMsgIds.length > 0) lines.push(t.focusLabel + formatIds(brief.focusMsgIds, t) + "\n");
  return wrapXml("brief", lines.join(""));
}

function renderSocial(snapshot: SocialSnapshot, t: ContextTemplates): string {
  const oneOnOne = snapshot.oneOnOne.active
    ? fill(t.oneOnOneActive ?? "{{alternations}}", { alternations: snapshot.oneOnOne.alternations })
    : (t.oneOnOneIdle ?? "-");
  return wrapXml("social", t.socialHeader + fill(t.socialLine, {
    windowMin: Math.round(snapshot.windowMs / 60_000),
    messageCount: snapshot.messageCount,
    activeSpeakers: snapshot.activeSpeakers,
    selfShare: snapshot.selfShare.toFixed(2),
    quietBeats: snapshot.consecutiveQuietBeats,
    oneOnOne,
  }));
}

function renderHistory(messages: readonly ContextMessage[], t: ContextTemplates): string {
  if (messages.length === 0) return "";
  return wrapXml("recent_history", t.historyHeader + messages
    .map((m) => fill(t.messageLine, { msgId: m.msgId, name: m.speakerName, text: neutralizeControlTags(m.text), time: formatTime(m.at) }))
    .join(""));
}

/**
 * Assembles the speaker user prompt. The beat and the brief are never dropped; when over budget the
 * oldest history messages are removed first, and the result is finally hard-cut to `maxChars`.
 */
export function renderSpeakerUserPrompt(
  packet: SpeakerInputPacket,
  templates: ContextTemplates,
  options: { readonly nonce: string; readonly maxChars?: number },
): string {
  const maxChars = options.maxChars ?? DEFAULT_SPEAKER_MAX_CHARS;
  const beat = wrapXml("beat", templates.beatLabel + neutralizeControlTags(packet.beat).trim());
  const brief = renderBrief(packet.brief, templates);
  const social = renderSocial(packet.snapshot, templates);
  const selfItems = (packet.selfFeedback ?? []).map((item) => item.trim()).filter((item) => item.length > 0);
  const self = selfItems.length > 0
    ? wrapXml("self_recent", templates.selfHeader + selfItems.map((item) => fill(templates.selfLine, { text: neutralizeControlTags(item) })).join(""))
    : "";
  const joinBlocks = (history: string): string =>
    [beat, brief, social, self, history].filter((block) => block.length > 0).join("\n\n");
  let messages = packet.recentMessages.slice();
  let out = joinBlocks(renderHistory(messages, templates));
  while (out.length > maxChars && messages.length > 0) {
    messages = messages.slice(1);
    out = joinBlocks(renderHistory(messages, templates));
  }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Zero-tool speaker output: `[silentToken]` or empty text means silence; otherwise blank lines and
 * newlines split bubbles (capped at `maxBubbles`). A line-leading reply tag is kept only for ids in
 * `allowedMsgIds`; any other id is stripped from the bubble and never surfaced as a quote.
 * `quoteIds[i]` is the reply target of `bubbles[i]` (`undefined` when none); the two arrays stay the same length.
 */
export function parseSpeakerOutput(
  rawText: string,
  allowedMsgIds: ReadonlySet<string>,
  options: {
    readonly silentToken: string;
    readonly replyPrefix: string;
    readonly maxBubbles?: number;
    /** Additional whole-output silence tokens (legacy persona wording); any hit means silence. */
    readonly extraSilentTokens?: readonly string[];
  },
): ParsedSpeakerOutput {
  const text = rawText.trim();
  if (text.length === 0 || text.includes(options.silentToken) || (options.extraSilentTokens ?? []).some((token) => text.includes(token))) {
    return { action: "silent", bubbles: [], quoteIds: [] };
  }
  const maxBubbles = Math.max(1, options.maxBubbles ?? DEFAULT_MAX_BUBBLES);
  const rawPrefix = options.replyPrefix;
  const prefixPattern = rawPrefix.endsWith(":") || rawPrefix.endsWith("\uFF1A")
    ? `${escapeRegExp(rawPrefix.slice(0, -1))}[:\uFF1A]\\s*`
    : escapeRegExp(rawPrefix);
  const leadingTagRe = new RegExp(`^\\s*(?:${prefixPattern}|\\[m[:\uFF1A]\\s*)([^\\]\\s]+)\\]\\s*`);
  const trailingTagRe = new RegExp(`\\s*(?:${prefixPattern}|\\[m[:\uFF1A]\\s*)([^\\]\\s]+)\\]\\s*$`);
  const bubbles: string[] = [];
  const quoteIds: (string | undefined)[] = [];
  for (const raw of text.split(/\n+/)) {
    let body = raw.trim();
    if (body.length === 0) continue;
    let quoteId: string | undefined;
    const takeQuote = (id: string): void => {
      if (quoteId === undefined && allowedMsgIds.has(id) && !quoteIds.includes(id)) quoteId = id;
    };
    for (let m = body.match(leadingTagRe); m; m = body.match(leadingTagRe)) {
      takeQuote(m[1]);
      body = body.slice(m[0].length).trim();
    }
    for (let m = body.match(trailingTagRe); m; m = body.match(trailingTagRe)) {
      takeQuote(m[1]);
      body = body.slice(0, body.length - m[0].length).trim();
    }
    if (body.length === 0) continue;
    bubbles.push(body);
    quoteIds.push(quoteId);
    if (bubbles.length >= maxBubbles) break;
  }
  if (bubbles.length === 0) return { action: "silent", bubbles: [], quoteIds: [] };
  return { action: "speak", bubbles, quoteIds };
}
