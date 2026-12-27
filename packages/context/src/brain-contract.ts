import type { ContextMessage, ImplicitReference, SituationBrief, SituationBriefValidation, ThreadLink } from "./types.ts";
import { clipText, neutralizeControlTags } from "./text.ts";

const MAX_REASON_CHARS = 200;
const MAX_SCENE_CHARS = 400;
const MAX_TOPIC_CHARS = 40;
const MAX_NOTE_CHARS = 120;
const MAX_THREADS = 6;
const MAX_REFERENCES = 8;
const MAX_FOCUS_IDS = 6;
const FALLBACK_FOCUS_IDS = 5;

const REFERENCE_KINDS: readonly ImplicitReference["kind"][] = ["pronoun", "ellipsis", "reply"];

function cleanString(value: unknown, maxChars: number): string {
  return typeof value === "string" ? clipText(neutralizeControlTags(value), maxChars) : "";
}

function cleanIdList(value: unknown, allowed: ReadonlySet<string>, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !allowed.has(item) || out.includes(item)) continue;
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Schema check + anti-forgery cleaning of a brain-supplied brief: every message id must be in
 * `allowedMsgIds`, all free text is clipped and control-tag neutralized, collections are capped.
 */
export function validateSituationBrief(raw: unknown, allowedMsgIds: ReadonlySet<string>): SituationBriefValidation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "situation_brief: expected an object" };
  }
  const input = raw as Record<string, unknown>;
  const action = input.action;
  if (action !== "handoff" && action !== "ignore") {
    return { ok: false, error: "situation_brief: action must be handoff or ignore" };
  }
  const reason = cleanString(input.reason, MAX_REASON_CHARS);
  if (reason.length === 0) return { ok: false, error: "situation_brief: reason is required" };

  const threads: ThreadLink[] = [];
  if (Array.isArray(input.threads)) {
    for (const item of input.threads) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      const topic = cleanString(record.topic, MAX_TOPIC_CHARS);
      const msgIds = cleanIdList(record.msgIds, allowedMsgIds, Number.MAX_SAFE_INTEGER);
      if (topic.length === 0 || msgIds.length === 0) continue;
      threads.push({ topic, msgIds });
      if (threads.length >= MAX_THREADS) break;
    }
  }

  const references: ImplicitReference[] = [];
  if (Array.isArray(input.references)) {
    for (const item of input.references) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      const msgId = typeof record.msgId === "string" && allowedMsgIds.has(record.msgId) ? record.msgId : undefined;
      const kind = REFERENCE_KINDS.find((k) => k === record.kind);
      if (!msgId || !kind) continue;
      references.push({
        kind,
        msgId,
        targetMsgIds: cleanIdList(record.targetMsgIds, allowedMsgIds, Number.MAX_SAFE_INTEGER),
        note: cleanString(record.note, MAX_NOTE_CHARS),
      });
      if (references.length >= MAX_REFERENCES) break;
    }
  }

  return {
    ok: true,
    brief: {
      action,
      reason,
      scene: cleanString(input.scene, MAX_SCENE_CHARS),
      threads,
      references,
      focusMsgIds: cleanIdList(input.focusMsgIds, allowedMsgIds, MAX_FOCUS_IDS),
    },
  };
}

/** Brief used when the brain never submitted one (e.g. mandatory `@` beat): focus on the newest messages. */
export function buildFallbackBrief(items: readonly ContextMessage[], fallbackTopic: string): SituationBrief {
  const focusMsgIds: string[] = [];
  for (let i = items.length - 1; i >= 0 && focusMsgIds.length < FALLBACK_FOCUS_IDS; i--) {
    const id = items[i].msgId;
    if (!focusMsgIds.includes(id)) focusMsgIds.unshift(id);
  }
  const topic = clipText(neutralizeControlTags(fallbackTopic), MAX_TOPIC_CHARS);
  return {
    action: "handoff",
    reason: "",
    scene: "",
    threads: focusMsgIds.length === 0 ? [] : [{ topic, msgIds: focusMsgIds }],
    references: [],
    focusMsgIds,
  };
}

/** One-line feedback about what we already said/did this round; `undefined` when there is nothing. */
export function renderSelfUtteranceFeedback(
  input: { readonly texts: readonly string[]; readonly actions?: readonly string[] },
  prefix: string,
): string | undefined {
  const parts = [...input.texts, ...(input.actions ?? [])]
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
  if (parts.length === 0) return undefined;
  return `${prefix}${parts.join(" ")}`;
}
