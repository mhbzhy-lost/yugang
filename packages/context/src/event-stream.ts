import { clipText, neutralizeControlTags } from "./text.ts";

export const DEFAULT_MAX_EVENTS = 1000;
export const DEFAULT_TIMED_X = 10;
export const DEFAULT_TIMED_Y = 20;
export const DEFAULT_MENTION_Z = 10;
export const DEFAULT_STREAM_LIMIT = 20;
export const MAX_STREAM_LIMIT = 30;
export const MAX_EVENT_TEXT_CHARS = 500;
export const MAX_GREP_QUERY_CHARS = 120;
const MAX_REGEX_CANDIDATE_CHARS = 2000;
const MAX_OPTIONAL_QUANTIFIERS = 6;

export interface StreamMediaItem {
  readonly type: string;
  readonly ref: string;
  readonly frames?: number | readonly string[];
  readonly name?: string;
  readonly sameAsSent?: string;
}

export interface StreamReplyRef {
  readonly id: string;
  readonly seq?: number;
  readonly author?: string;
  readonly isSelf?: boolean;
  readonly preview?: string;
  readonly images?: readonly string[];
}

export interface StreamForwardMeta {
  readonly id?: string;
  readonly count?: number;
  readonly summary?: string;
}

export interface StreamActor {
  readonly id: string;
  readonly name: string;
  readonly role?: "owner" | "admin";
  readonly title?: string;
  readonly master?: boolean;
  readonly watched?: boolean;
}

export interface StreamEvent {
  readonly seq: number;
  readonly kind: "msg" | "self" | "recall" | "job_done";
  readonly at: number;
  readonly id?: string;
  readonly from?: StreamActor;
  readonly text?: string;
  readonly fullLen?: number;
  readonly reply?: StreamReplyRef;
  readonly mentionsBot?: boolean;
  readonly mentionTargets?: readonly string[];
  readonly media?: readonly StreamMediaItem[];
  readonly forward?: StreamForwardMeta;
  readonly mediaOnly?: "gif" | "image";
  readonly recalled?: boolean;
  readonly entered?: boolean;
  readonly targetId?: string;
  readonly jobId?: string;
  readonly summary?: string;
}

export type StreamEventInput = Omit<StreamEvent, "seq" | "fullLen">;

export interface StreamWindow {
  readonly kind: "timed" | "mention";
  readonly anchorSeq: number;
  readonly minSeq: number;
  readonly maxSeq: number;
}

export interface StreamReadResult {
  readonly mode: "read";
  readonly window: StreamWindow;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly hasMoreBefore: boolean;
  readonly hasMoreAfter: boolean;
  readonly fullTextMode: boolean;
  readonly events: readonly StreamEvent[];
}

export interface StreamGrepResult {
  readonly mode: "grep";
  readonly window: StreamWindow;
  readonly query: string;
  readonly usedLiteralFallback: boolean;
  readonly totalMatches: number;
  readonly truncated: boolean;
  readonly events: readonly StreamEvent[];
}

export interface GroupEventStream {
  append(input: StreamEventInput): StreamEvent;
  findSeqByMsgId(id: string): number | undefined;
  patchMediaSameAsSent(seq: number, ref: string, sameAsSent: string): boolean;
  markRecalled(targetId: string, at: number): StreamEvent | undefined;
  removeByMsgId(id: string): boolean;
  firstEnteredSeqAfter(lastReadSeq: number): number | undefined;
  read(window: StreamWindow, opts?: { fromSeq?: number; limit?: number }): StreamReadResult;
  grep(window: StreamWindow, opts: { query: string; limit?: number }): StreamGrepResult;
  slice(fromSeq: number, toSeq: number): readonly StreamEvent[];
  bounds(): { oldestSeq: number; latestSeq: number; size: number };
}

export function computeTimedWindow(input: {
  oldestSeq: number;
  latestSeq: number;
  unreadSeq: number;
  x?: number;
  y?: number;
}): StreamWindow | undefined {
  const { oldestSeq, latestSeq, unreadSeq } = input;
  if (latestSeq <= 0 || oldestSeq <= 0 || latestSeq < oldestSeq) return undefined;
  if (unreadSeq <= 0 || unreadSeq > latestSeq) return undefined;
  const x = Math.max(1, Math.floor(input.x ?? DEFAULT_TIMED_X));
  const y = Math.max(0, Math.floor(input.y ?? DEFAULT_TIMED_Y));
  const rawAnchor = Math.max(unreadSeq, latestSeq - x + 1);
  const anchorSeq = Math.max(oldestSeq, Math.min(latestSeq, rawAnchor));
  const minSeq = Math.max(oldestSeq, anchorSeq - y);
  return { kind: "timed", anchorSeq, minSeq, maxSeq: latestSeq };
}

export function computeMentionWindow(input: {
  oldestSeq: number;
  latestSeq: number;
  mentionSeq: number;
  z?: number;
}): StreamWindow | undefined {
  const { oldestSeq, latestSeq, mentionSeq } = input;
  if (latestSeq <= 0 || oldestSeq <= 0 || latestSeq < oldestSeq) return undefined;
  if (mentionSeq <= 0 || mentionSeq > latestSeq) return undefined;
  const z = Math.max(0, Math.floor(input.z ?? DEFAULT_MENTION_Z));
  const anchorSeq = Math.max(oldestSeq, Math.min(latestSeq, mentionSeq));
  const minSeq = Math.max(oldestSeq, anchorSeq - z);
  return { kind: "mention", anchorSeq, minSeq, maxSeq: latestSeq };
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_STREAM_LIMIT;
  return Math.max(1, Math.min(MAX_STREAM_LIMIT, Math.floor(raw)));
}

function matchesEvent(ev: StreamEvent, matcher: (value: string) => boolean): boolean {
  if (ev.text && matcher(ev.text)) return true;
  if (ev.from?.name && matcher(ev.from.name)) return true;
  if (ev.from?.id && matcher(ev.from.id)) return true;
  if (ev.reply?.preview && matcher(ev.reply.preview)) return true;
  if (ev.summary && matcher(ev.summary)) return true;
  return false;
}

export function hasRiskyRegex(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inClass = false;
  let optionalCount = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next && next >= "1" && next <= "9") return true;
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (pattern[i + 1] === "?") i++;
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const next = pattern[i + 1];
      if (next === "*" || next === "+" || next === "{") {
        if (frame.hasQuantifier || frame.hasAlternation) return true;
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      } else if (frame.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "?") {
      optionalCount += 1;
      if (optionalCount > MAX_OPTIONAL_QUANTIFIERS) return true;
    }
    if ((ch === "*" || ch === "+" || ch === "{") && stack.length > 0) {
      stack[stack.length - 1]!.hasQuantifier = true;
    }
  }
  return false;
}

function buildMatcher(query: string): { match: (value: string) => boolean; usedLiteralFallback: boolean } {
  const needle = query.trim();
  if (!needle) return { match: () => false, usedLiteralFallback: false };
  const lowered = needle.toLowerCase();
  if (needle.length > MAX_GREP_QUERY_CHARS || hasRiskyRegex(needle)) {
    return {
      match: (value: string) => value.toLowerCase().includes(lowered),
      usedLiteralFallback: true,
    };
  }
  try {
    const regex = new RegExp(needle, "i");
    return {
      match: (value: string) =>
        regex.test(value.length > MAX_REGEX_CANDIDATE_CHARS ? value.slice(0, MAX_REGEX_CANDIDATE_CHARS) : value),
      usedLiteralFallback: false,
    };
  } catch {
    return {
      match: (value: string) => value.toLowerCase().includes(lowered),
      usedLiteralFallback: true,
    };
  }
}

export function createGroupEventStream(options?: { maxEvents?: number }): GroupEventStream {
  const maxEvents = Math.max(1, Math.floor(options?.maxEvents ?? DEFAULT_MAX_EVENTS));
  const events: StreamEvent[] = [];
  const idToSeq = new Map<string, number>();
  let nextSeq = 1;

  function findIndexBySeq(seq: number): number {
    if (events.length === 0) return -1;
    const offset = seq - events[0].seq;
    if (offset >= 0 && offset < events.length && events[offset]?.seq === seq) return offset;
    return events.findIndex((ev) => ev.seq === seq);
  }

  function evictIfFull(): void {
    while (events.length > maxEvents) {
      const removed = events.shift()!;
      if (removed.id && idToSeq.get(removed.id) === removed.seq) {
        idToSeq.delete(removed.id);
      }
    }
  }

  function projectEvents(selected: readonly StreamEvent[], fullTextMode: boolean): StreamEvent[] {
    const returnedSeqs = new Set<number>(selected.map((ev) => ev.seq));
    return selected.map((ev) => {
      let next: StreamEvent = ev;
      if (ev.reply) {
        const resolvedSeq = idToSeq.get(ev.reply.id);
        const omitPreview = resolvedSeq !== undefined && returnedSeqs.has(resolvedSeq);
        next = {
          ...next,
          reply: {
            id: ev.reply.id,
            ...(resolvedSeq !== undefined ? { seq: resolvedSeq } : {}),
            ...(ev.reply.author !== undefined ? { author: ev.reply.author } : {}),
            ...(ev.reply.isSelf ? { isSelf: true } : {}),
            ...(!omitPreview && ev.reply.preview !== undefined ? { preview: ev.reply.preview } : {}),
            ...(ev.reply.images && ev.reply.images.length > 0 ? { images: ev.reply.images } : {}),
          },
        };
      }
      if (!fullTextMode && ev.text !== undefined && ev.text.length > MAX_EVENT_TEXT_CHARS) {
        next = {
          ...next,
          text: clipText(ev.text, MAX_EVENT_TEXT_CHARS),
          fullLen: ev.text.length,
        };
      }
      return next;
    });
  }

  function sliceRange(fromSeq: number, toSeq: number): StreamEvent[] {
    if (events.length === 0 || toSeq < fromSeq) return [];
    const oldest = events[0].seq;
    const latest = events[events.length - 1].seq;
    const lo = Math.max(oldest, fromSeq);
    const hi = Math.min(latest, toSeq);
    if (hi < lo) return [];
    return events.filter((ev) => ev.seq >= lo && ev.seq <= hi);
  }

  return {
    append(input: StreamEventInput): StreamEvent {
      const ev: StreamEvent = { ...input, seq: nextSeq++ };
      events.push(ev);
      if (ev.id) idToSeq.set(ev.id, ev.seq);
      evictIfFull();
      return ev;
    },

    findSeqByMsgId(id: string): number | undefined {
      return idToSeq.get(id);
    },

    patchMediaSameAsSent(seq: number, ref: string, sameAsSent: string): boolean {
      const idx = findIndexBySeq(seq);
      if (idx < 0) return false;
      const ev = events[idx];
      if (!ev.media || ev.media.length === 0) return false;
      let changed = false;
      const media = ev.media.map((item) => {
        if (item.ref !== ref || item.sameAsSent === sameAsSent) return item;
        changed = true;
        return { ...item, sameAsSent };
      });
      if (!changed) return false;
      events[idx] = { ...ev, media };
      return true;
    },

    markRecalled(targetId: string, at: number): StreamEvent | undefined {
      const targetSeq = idToSeq.get(targetId);
      if (targetSeq !== undefined) {
        const idx = findIndexBySeq(targetSeq);
        if (idx >= 0) {
          const prev = events[idx];
          const redacted: StreamEvent = {
            seq: prev.seq,
            kind: prev.kind,
            at: prev.at,
            ...(prev.id !== undefined ? { id: prev.id } : {}),
            ...(prev.from !== undefined ? { from: prev.from } : {}),
            ...(prev.entered !== undefined ? { entered: prev.entered } : {}),
            recalled: true,
          };
          events[idx] = redacted;
        }
      }
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.reply?.id !== targetId) continue;
        if (ev.reply.preview === undefined && ev.reply.images === undefined) continue;
        events[i] = {
          ...ev,
          reply: {
            id: ev.reply.id,
            ...(ev.reply.seq !== undefined ? { seq: ev.reply.seq } : {}),
            ...(ev.reply.author !== undefined ? { author: ev.reply.author } : {}),
            ...(ev.reply.isSelf ? { isSelf: true } : {}),
          },
        };
      }
      const recallEv: StreamEvent = { seq: nextSeq++, kind: "recall", targetId, at };
      events.push(recallEv);
      evictIfFull();
      return recallEv;
    },

    removeByMsgId(id: string): boolean {
      const seq = idToSeq.get(id);
      if (seq === undefined) return false;
      idToSeq.delete(id);
      const idx = findIndexBySeq(seq);
      if (idx < 0) return false;
      events.splice(idx, 1);
      return true;
    },

    firstEnteredSeqAfter(lastReadSeq: number): number | undefined {
      for (const ev of events) {
        if (ev.seq <= lastReadSeq) continue;
        if (ev.kind === "msg" && ev.entered !== false) return ev.seq;
      }
      return undefined;
    },

    read(window: StreamWindow, opts?: { fromSeq?: number; limit?: number }): StreamReadResult {
      const limit = clampLimit(opts?.limit);
      const fullTextMode = limit === 1;
      const requestedFrom = opts?.fromSeq !== undefined && Number.isFinite(opts.fromSeq)
        ? Math.floor(opts.fromSeq)
        : window.anchorSeq;
      const fromSeq = Math.max(window.minSeq, Math.min(window.maxSeq, requestedFrom));
      const inWindow = sliceRange(fromSeq, window.maxSeq);
      const picked = inWindow.slice(0, limit);
      const toSeq = picked.length > 0 ? picked[picked.length - 1].seq : fromSeq;
      const hasMoreBefore = picked.length > 0 ? picked[0].seq > window.minSeq : fromSeq > window.minSeq;
      const hasMoreAfter = picked.length > 0 ? toSeq < window.maxSeq : false;
      return {
        mode: "read",
        window,
        fromSeq,
        toSeq,
        hasMoreBefore,
        hasMoreAfter,
        fullTextMode,
        events: projectEvents(picked, fullTextMode),
      };
    },

    grep(window: StreamWindow, opts: { query: string; limit?: number }): StreamGrepResult {
      const limit = clampLimit(opts.limit);
      const fullTextMode = limit === 1;
      const { match, usedLiteralFallback } = buildMatcher(opts.query);
      const inWindow = sliceRange(window.minSeq, window.maxSeq);
      const matched = inWindow.filter((ev) => matchesEvent(ev, match));
      const picked = matched.slice(0, limit);
      return {
        mode: "grep",
        window,
        query: opts.query,
        usedLiteralFallback,
        totalMatches: matched.length,
        truncated: matched.length > picked.length,
        events: projectEvents(picked, fullTextMode),
      };
    },

    slice(fromSeq: number, toSeq: number): readonly StreamEvent[] {
      return sliceRange(fromSeq, toSeq);
    },

    bounds(): { oldestSeq: number; latestSeq: number; size: number } {
      if (events.length === 0) return { oldestSeq: 0, latestSeq: 0, size: 0 };
      return {
        oldestSeq: events[0].seq,
        latestSeq: events[events.length - 1].seq,
        size: events.length,
      };
    },
  };
}

function compactActor(actor: StreamActor): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: actor.id,
    name: neutralizeControlTags(actor.name),
  };
  if (actor.role) out.role = actor.role;
  if (actor.title) out.title = neutralizeControlTags(actor.title);
  if (actor.master) out.master = true;
  if (actor.watched) out.watched = true;
  return out;
}

function compactMedia(items: readonly StreamMediaItem[]): Record<string, unknown>[] {
  return items.map((item) => {
    const out: Record<string, unknown> = { type: item.type, ref: item.ref };
    if (typeof item.frames === "number" ? item.frames > 0 : item.frames && item.frames.length > 0) {
      out.frames = item.frames;
    }
    if (item.name) out.name = neutralizeControlTags(item.name);
    if (item.sameAsSent) out.sameAsSent = neutralizeControlTags(item.sameAsSent);
    return out;
  });
}

function compactEvent(ev: StreamEvent, formatAt: (at: number) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    seq: ev.seq,
    kind: ev.kind,
    at: formatAt(ev.at),
  };
  if (ev.id !== undefined) out.id = ev.id;
  if (ev.from) out.from = compactActor(ev.from);
  if (ev.text !== undefined) out.text = neutralizeControlTags(ev.text);
  if (ev.fullLen !== undefined) out.fullLen = ev.fullLen;
  if (ev.reply) {
    const reply: Record<string, unknown> = { id: ev.reply.id };
    if (ev.reply.seq !== undefined) reply.seq = ev.reply.seq;
    if (ev.reply.author) reply.author = neutralizeControlTags(ev.reply.author);
    if (ev.reply.isSelf) reply.isSelf = true;
    if (ev.reply.preview !== undefined) reply.preview = neutralizeControlTags(ev.reply.preview);
    if (ev.reply.images && ev.reply.images.length > 0) reply.images = ev.reply.images;
    out.reply = reply;
  }
  if (ev.mentionsBot) out.mentionsBot = true;
  if (ev.mentionTargets && ev.mentionTargets.length > 0) {
    out.mentionTargets = ev.mentionTargets.map((target) => neutralizeControlTags(target));
  }
  if (ev.media && ev.media.length > 0) out.media = compactMedia(ev.media);
  if (ev.forward) {
    const forward: Record<string, unknown> = {};
    if (ev.forward.id !== undefined) forward.id = ev.forward.id;
    if (ev.forward.count !== undefined) forward.count = ev.forward.count;
    if (ev.forward.summary !== undefined) forward.summary = neutralizeControlTags(ev.forward.summary);
    if (Object.keys(forward).length > 0) out.forward = forward;
  }
  if (ev.mediaOnly) out.mediaOnly = ev.mediaOnly;
  if (ev.recalled) out.recalled = true;
  if (ev.targetId !== undefined) out.targetId = ev.targetId;
  if (ev.jobId !== undefined) out.jobId = ev.jobId;
  if (ev.summary !== undefined) out.summary = neutralizeControlTags(ev.summary);
  return out;
}

export function formatStreamJsonl(result: StreamReadResult | StreamGrepResult, formatAt: (at: number) => string): string {
  const meta: Record<string, unknown> =
    result.mode === "read"
      ? {
          mode: "read",
          windowKind: result.window.kind,
          anchorSeq: result.window.anchorSeq,
          minSeq: result.window.minSeq,
          maxSeq: result.window.maxSeq,
          fromSeq: result.fromSeq,
          toSeq: result.toSeq,
          hasMoreBefore: result.hasMoreBefore,
          hasMoreAfter: result.hasMoreAfter,
          count: result.events.length,
        }
      : {
          mode: "grep",
          windowKind: result.window.kind,
          anchorSeq: result.window.anchorSeq,
          minSeq: result.window.minSeq,
          maxSeq: result.window.maxSeq,
          query: result.query,
          usedLiteralFallback: result.usedLiteralFallback,
          totalMatches: result.totalMatches,
          truncated: result.truncated,
          count: result.events.length,
        };
  const lines = [JSON.stringify({ meta })];
  for (const ev of result.events) {
    lines.push(JSON.stringify(compactEvent(ev, formatAt)));
  }
  return lines.join("\n");
}
