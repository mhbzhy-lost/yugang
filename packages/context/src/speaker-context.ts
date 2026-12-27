import type { ContextMessage, ContextTemplates, ParsedSpeakerOutput, SituationBrief, SocialSnapshot, SpeakerInputPacket, SpeakerOutputItem } from "./types.ts";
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

export const DEFAULT_MAX_REACTS = 2;

function buildColonPrefixPattern(prefix: string): string {
  return prefix.endsWith(":") || prefix.endsWith("\uFF1A")
    ? `${escapeRegExp(prefix.slice(0, -1))}[:\uFF1A]\\s*`
    : escapeRegExp(prefix);
}

function normalizeReactTargetId(raw: string): string {
  const trimmed = raw.trim();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed;
  return /^m[:\uFF1A]/i.test(unwrapped) ? unwrapped.slice(2).trim() : unwrapped;
}

/**
 * Zero-tool speaker output: `[silentToken]` or empty text means silence; otherwise blank lines and
 * newlines split bubbles (capped at `maxBubbles`). A line-leading reply tag is kept only for ids in
 * `allowedMsgIds`; any other id is stripped from the bubble and never surfaced as a quote.
 * `quoteIds[i]` is the reply target of `bubbles[i]` (`undefined` when none); the two arrays stay the same length.
 * When `voicePrefix` / `memePrefix` / `reactPrefix` are supplied, multimodal line-leading tags are parsed
 * into `items` (`text`/`voice`/`meme` share `maxBubbles`; `react` has its own `maxReacts` quota).
 */
export function parseSpeakerOutput(
  rawText: string,
  allowedMsgIds: ReadonlySet<string>,
  options: {
    readonly silentToken: string;
    readonly replyPrefix: string;
    readonly maxBubbles?: number;
    readonly voicePrefix?: string;
    readonly memePrefix?: string;
    readonly reactPrefix?: string;
    readonly maxReacts?: number;
    /** Additional whole-output silence tokens (legacy persona wording); any hit means silence. */
    readonly extraSilentTokens?: readonly string[];
  },
): ParsedSpeakerOutput {
  const hasMultimodal = options.voicePrefix !== undefined || options.memePrefix !== undefined || options.reactPrefix !== undefined;
  const text = rawText.trim();
  if (text.length === 0 || text.includes(options.silentToken) || (options.extraSilentTokens ?? []).some((token) => text.includes(token))) {
    return hasMultimodal
      ? { action: "silent", bubbles: [], quoteIds: [], items: [] }
      : { action: "silent", bubbles: [], quoteIds: [] };
  }
  const maxBubbles = Math.max(1, options.maxBubbles ?? DEFAULT_MAX_BUBBLES);
  const maxReacts = Math.max(0, options.maxReacts ?? DEFAULT_MAX_REACTS);
  const prefixPattern = buildColonPrefixPattern(options.replyPrefix);
  const leadingTagRe = new RegExp(`^\\s*(?:${prefixPattern}|\\[m[:\uFF1A]\\s*)([^\\]\\s]+)\\]\\s*`);
  const trailingTagRe = new RegExp(`\\s*(?:${prefixPattern}|\\[m[:\uFF1A]\\s*)([^\\]\\s]+)\\]\\s*$`);
  const reactRe = options.reactPrefix
    ? new RegExp(`^\\s*${buildColonPrefixPattern(options.reactPrefix)}([^\\]]+)\\]\\s*`)
    : undefined;
  const memeRe = options.memePrefix
    ? new RegExp(`^\\s*${buildColonPrefixPattern(options.memePrefix)}([^\\]]+)\\]\\s*`)
    : undefined;
  const voiceRe = options.voicePrefix
    ? new RegExp(`^\\s*${escapeRegExp(options.voicePrefix)}(?:[:\uFF1A]\\s*|\\s*)`)
    : undefined;

  const bubbles: string[] = [];
  const quoteIds: (string | undefined)[] = [];
  const items: SpeakerOutputItem[] = [];
  const usedQuoteIds = new Set<string>();
  let bubbleCount = 0;
  let reactCount = 0;

  const pushText = (body: string, quoteId: string | undefined): void => {
    if (body.length === 0 || bubbleCount >= maxBubbles) return;
    bubbles.push(body);
    quoteIds.push(quoteId);
    items.push(quoteId !== undefined ? { kind: "text", text: body, quoteId } : { kind: "text", text: body });
    bubbleCount += 1;
  };

  for (const raw of text.split(/\n+/)) {
    let body = raw.trim();
    if (body.length === 0) continue;
    let quoteId: string | undefined;
    const takeQuote = (id: string): void => {
      if (quoteId === undefined && allowedMsgIds.has(id) && !usedQuoteIds.has(id)) {
        quoteId = id;
        usedQuoteIds.add(id);
      }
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

    if (reactRe) {
      const m = body.match(reactRe);
      if (m) {
        const inner = m[1].trim();
        const rest = body.slice(m[0].length).trim();
        const sepIdx = inner.search(/[:\uFF1A]/);
        const targetId = sepIdx >= 0 ? normalizeReactTargetId(inner.slice(0, sepIdx)) : undefined;
        const emoji = (sepIdx >= 0 ? inner.slice(sepIdx + 1) : inner).trim();
        if (emoji.length > 0 && reactCount < maxReacts) {
          items.push(targetId && targetId.length > 0
            ? { kind: "react", emoji, targetId }
            : { kind: "react", emoji });
          reactCount += 1;
        }
        if (rest.length > 0) pushText(rest, quoteId);
        continue;
      }
    }

    if (memeRe) {
      const m = body.match(memeRe);
      if (m) {
        const token = m[1].trim();
        const rest = body.slice(m[0].length).trim();
        if (token.length > 0 && bubbleCount < maxBubbles) {
          items.push(quoteId !== undefined ? { kind: "meme", token, quoteId } : { kind: "meme", token });
          bubbleCount += 1;
        }
        if (rest.length > 0) pushText(rest, undefined);
        continue;
      }
    }

    if (voiceRe) {
      const m = body.match(voiceRe);
      if (m) {
        const spoken = body.slice(m[0].length).trim();
        if (spoken.length > 0 && bubbleCount < maxBubbles) {
          items.push(quoteId !== undefined ? { kind: "voice", text: spoken, quoteId } : { kind: "voice", text: spoken });
          bubbleCount += 1;
        }
        continue;
      }
    }

    pushText(body, quoteId);
  }

  if (items.length === 0) {
    return hasMultimodal
      ? { action: "silent", bubbles: [], quoteIds: [], items: [] }
      : { action: "silent", bubbles: [], quoteIds: [] };
  }
  return hasMultimodal
    ? { action: "speak", bubbles, quoteIds, items }
    : { action: "speak", bubbles, quoteIds };
}
