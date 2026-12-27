import {
  computeMentionWindow,
  computeTimedWindow,
  createGroupEventStream,
  formatStreamJsonl,
  neutralizeControlTags,
  type ContextMessage,
  type GroupEventStream,
  type StreamEvent,
  type StreamForwardMeta,
  type StreamMediaItem,
  type StreamReplyRef,
  type StreamWindow,
} from "@yugang/context";
import { groupTitleText, nameText } from "../channel/model-input.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";

export const DEFAULT_MAX_STREAM_QUERIES_PER_ROUND = 3;

export interface RoundStreamBudget {
  used: number;
  readonly max: number;
}

export interface PlannedStreamWindow {
  readonly window: StreamWindow;
  readonly unreadCount: number;
  readonly mediaRefs: string[];
  readonly videoRefs: string[];
  readonly gifRefs: string[];
  readonly mentionMsgId?: string;
}

export interface GroupInboundStreamInput {
  readonly id?: string | number;
  readonly userId: string | number;
  readonly nickname: string;
  readonly text: string;
  readonly at: number;
  readonly senderRole?: "owner" | "admin" | "member";
  readonly senderTitle?: string;
  readonly master?: boolean;
  readonly watched?: boolean;
  readonly mentionsBot?: boolean;
  readonly mentionTargets?: readonly string[];
  readonly reply?: { readonly id: string | number; readonly author?: string; readonly isSelf?: boolean; readonly preview?: string; readonly images?: readonly string[] };
  readonly images?: readonly { readonly ref: string; readonly isGif?: boolean; readonly frames?: number | readonly string[] }[];
  readonly videos?: readonly { readonly ref: string; readonly name?: string }[];
  readonly forward?: { readonly id?: string; readonly total?: number; readonly count?: number; readonly summary?: string; readonly children?: readonly { readonly nickname?: string; readonly text?: string }[] };
  readonly mediaOnly?: "gif" | "image";
  readonly entered?: boolean;
}

export type StreamQueryResult =
  | { readonly ok: true; readonly text: string; readonly msgIds: string[] }
  | { readonly ok: false; readonly code: "unavailable" | "budget_exceeded" }
  | { readonly ok: false; readonly code: "out_of_range"; readonly minSeq: number; readonly maxSeq: number };
export type GrepStreamQueryResult =
  | { readonly ok: true; readonly text: string; readonly msgIds: string[] }
  | { readonly ok: false; readonly code: "unavailable" | "budget_exceeded" };

export interface SpeakerPacketSlice {
  readonly beat: string;
  readonly recentMessages: ContextMessage[];
  readonly quoteIds: string[];
}

export interface PlanWindowOptions {
  readonly matchSameSent?: (ref: string) => Promise<string | undefined>;
}

export interface GroupStreamHost {
  appendInbound(chatKey: string, input: GroupInboundStreamInput): StreamEvent;
  appendSelf(chatKey: string, input: { id?: string; text: string; replyToId?: string; at: number }): StreamEvent;
  appendRecall(chatKey: string, targetId: string, at: number): void;
  removeByMsgId(chatKey: string, messageId: string | number): boolean;
  appendJobDone(chatKey: string, input: { jobId: string; summary: string; at: number }): StreamEvent;
  planTimedWindow(chatKey: string, opts?: PlanWindowOptions & { readonly x?: number; readonly y?: number }): Promise<PlannedStreamWindow | undefined>;
  planMentionWindow(chatKey: string, mentionMsgId: string | number | undefined, opts?: PlanWindowOptions & { readonly z?: number }): Promise<PlannedStreamWindow | undefined>;
  createRoundBudget(max?: number): RoundStreamBudget;
  bindRoundWindow(subId: string, chatKey: string, window: StreamWindow | undefined, budget: RoundStreamBudget): void;
  readForRound(subId: string, args: { fromSeq?: number; limit?: number }): StreamQueryResult;
  grepForRound(subId: string, args: { query: string; limit?: number }): GrepStreamQueryResult;
  allowedMsgIdsOf(subId: string): ReadonlySet<string>;
  speakerPacketSliceOf(subId: string): SpeakerPacketSlice;
  digestOf(chatKey: string, fromSeq: number, toSeq: number): string;
  markReadUpTo(chatKey: string, seq: number): void;
  /** 取出 `(lastExtractedSeq .. latestSeq]` 内可供长期记忆抽提的纯群友原话与我方发言快照；不推进游标，待 reset 成功后调 markExtractedUpTo。 */
  snapshotEventsForMemory(chatKey: string): { readonly events: readonly StreamEvent[]; readonly upToSeq: number };
  /** reset 成功后推进已抽提游标（单调递增，不回退）。 */
  markExtractedUpTo(chatKey: string, seq: number): void;
  /** 本页经 read_stream / grep_stream 真实读进 Brain 上下文的事件条数（unavailable / budget_exceeded / out_of_range 不计）。 */
  readCountInPage(chatKey: string): number;
  /** 群聊起新页 / 切人格 / 会话重置时归零本页读取计数；绝不清空事件流与 lastReadSeq。 */
  resetPageReadCount(chatKey: string): void;
  clearRound(subId: string): void;
  resetChat(chatKey: string): void;
}

interface ChatStreamState { readonly stream: GroupEventStream; lastReadSeq: number; lastExtractedSeq: number; readCountInPage: number }
interface RoundStreamSlot { readonly chatKey: string; readonly window: StreamWindow | undefined; readonly budget: RoundStreamBudget; readonly allowedMsgIds: Set<string> }

const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();
const DIGEST_LINE_MAX_CHARS = 120;
const pad2 = (n: number): string => String(n).padStart(2, "0");
const normalizeLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function formatStreamAt(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function buildMedia(input: GroupInboundStreamInput): StreamMediaItem[] | undefined {
  const items: StreamMediaItem[] = [];
  for (const img of input.images ?? []) {
    if (img.ref) items.push({ type: img.isGif ? "gif" : "image", ref: img.ref, ...(img.frames !== undefined ? { frames: img.frames } : {}) });
  }
  for (const vid of input.videos ?? []) {
    if (!vid.ref) continue;
    const safeName = vid.name ? nameText(vid.name) : "";
    items.push({ type: "video", ref: vid.ref, ...(safeName ? { name: safeName } : {}) });
  }
  return items.length > 0 ? items : undefined;
}

function buildForward(fwd: GroupInboundStreamInput["forward"]): StreamForwardMeta | undefined {
  if (!fwd) return undefined;
  const count = fwd.count ?? fwd.total;
  let summary = fwd.summary ? normalizeLine(fwd.summary) : "";
  if (!summary && fwd.children?.length) {
    summary = fwd.children.slice(0, 3).map((c) => `${c.nickname ? nameText(c.nickname) : "?"}: ${normalizeLine(c.text ?? "")}`).join(" | ").slice(0, 200);
  }
  const out: StreamForwardMeta = { ...(fwd.id ? { id: fwd.id } : {}), ...(count !== undefined ? { count } : {}), ...(summary ? { summary } : {}) };
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildReply(reply: GroupInboundStreamInput["reply"]): StreamReplyRef | undefined {
  if (!reply) return undefined;
  const id = nameText(String(reply.id));
  if (!id) return undefined;
  const author = reply.author ? nameText(reply.author) : "";
  const preview = reply.preview !== undefined ? normalizeLine(reply.preview) : "";
  const images = reply.images?.filter((ref) => ref.length > 0);
  return { id, ...(author ? { author } : {}), ...(reply.isSelf ? { isSelf: true } : {}), ...(preview ? { preview } : {}), ...(images?.length ? { images: [...images] } : {}) };
}

function collectPeerMsgIds(events: readonly StreamEvent[]): string[] {
  const ids: string[] = [];
  for (const ev of events) if (ev.kind === "msg" && !ev.recalled && ev.id) ids.push(ev.id);
  return ids;
}

async function enrichAndSummarizeWindow(
  stream: GroupEventStream,
  window: StreamWindow,
  matchSameSent?: (ref: string) => Promise<string | undefined>,
  mentionMsgId?: string,
): Promise<PlannedStreamWindow> {
  const mediaRefs: string[] = [];
  const videoRefs: string[] = [];
  const gifRefs: string[] = [];
  let unreadCount = 0;
  for (const ev of stream.slice(window.minSeq, window.maxSeq)) {
    if (ev.kind === "msg" && !ev.recalled && ev.entered !== false && ev.seq >= window.anchorSeq) unreadCount += 1;
    for (const item of ev.media ?? []) {
      if (item.type === "video") videoRefs.push(item.ref);
      else {
        if (item.type === "gif") gifRefs.push(item.ref);
        mediaRefs.push(item.ref);
      }
      if (matchSameSent && item.type !== "video" && !item.sameAsSent) {
        const hit = await matchSameSent(item.ref);
        if (hit) stream.patchMediaSameAsSent(ev.seq, item.ref, hit);
      }
    }
  }
  return { window, unreadCount, mediaRefs, videoRefs, gifRefs, ...(mentionMsgId !== undefined ? { mentionMsgId } : {}) };
}

export function createGroupStreamHost(): GroupStreamHost {
  const chats = new Map<string, ChatStreamState>();
  const rounds = new Map<string, RoundStreamSlot>();
  const chatOf = (chatKey: string): ChatStreamState => {
    let state = chats.get(chatKey);
    if (!state) chats.set(chatKey, (state = { stream: createGroupEventStream(), lastReadSeq: 0, lastExtractedSeq: 0, readCountInPage: 0 }));
    return state;
  };
  const acquire = (subId: string): RoundStreamSlot | { readonly ok: false; readonly code: "unavailable" | "budget_exceeded" } => {
    const slot = rounds.get(subId);
    if (!slot || !slot.window) return { ok: false, code: "unavailable" };
    if (slot.budget.used >= slot.budget.max) return { ok: false, code: "budget_exceeded" };
    slot.budget.used += 1;
    return slot;
  };
  return {
    appendInbound(chatKey, input) {
      const id = input.id !== undefined ? nameText(String(input.id)) : "";
      const role = input.senderRole === "owner" || input.senderRole === "admin" ? input.senderRole : undefined;
      const title = input.senderTitle !== undefined ? groupTitleText(input.senderTitle) : "";
      const mentionTargets = input.mentionTargets?.map((t) => nameText(t)).filter((t) => t.length > 0);
      const reply = buildReply(input.reply);
      const media = buildMedia(input);
      const forward = buildForward(input.forward);
      return chatOf(chatKey).stream.append({
        kind: "msg",
        at: input.at,
        ...(id ? { id } : {}),
        from: {
          id: nameText(String(input.userId)),
          name: nameText(input.nickname),
          ...(role ? { role } : {}),
          ...(title ? { title } : {}),
          ...(input.master ? { master: true } : {}),
          ...(input.watched && !input.master ? { watched: true } : {}),
        },
        text: input.text,
        ...(input.mentionsBot ? { mentionsBot: true } : {}),
        ...(mentionTargets?.length ? { mentionTargets } : {}),
        ...(reply ? { reply } : {}),
        ...(media ? { media } : {}),
        ...(forward ? { forward } : {}),
        ...(input.mediaOnly ? { mediaOnly: input.mediaOnly } : {}),
        entered: input.entered !== false,
      });
    },
    appendSelf: (chatKey, input) =>
      chatOf(chatKey).stream.append({ kind: "self", at: input.at, ...(input.id ? { id: input.id } : {}), text: input.text, ...(input.replyToId ? { reply: { id: input.replyToId } } : {}) }),
    appendRecall: (chatKey, targetId, at) => {
      chatOf(chatKey).stream.markRecalled(targetId, at);
    },
    removeByMsgId: (chatKey, messageId) => {
      const state = chats.get(chatKey);
      return state ? state.stream.removeByMsgId(String(messageId)) : false;
    },
    appendJobDone: (chatKey, input) =>
      chatOf(chatKey).stream.append({ kind: "job_done", at: input.at, jobId: input.jobId, summary: input.summary }),
    async planTimedWindow(chatKey, opts) {
      const state = chats.get(chatKey);
      if (!state) return undefined;
      const unreadSeq = state.stream.firstEnteredSeqAfter(state.lastReadSeq);
      if (unreadSeq === undefined) return undefined;
      const bounds = state.stream.bounds();
      const window = computeTimedWindow({ oldestSeq: bounds.oldestSeq, latestSeq: bounds.latestSeq, unreadSeq, x: opts?.x, y: opts?.y });
      return window ? enrichAndSummarizeWindow(state.stream, window, opts?.matchSameSent) : undefined;
    },
    async planMentionWindow(chatKey, mentionMsgId, opts) {
      const state = chats.get(chatKey);
      if (!state) return undefined;
      const bounds = state.stream.bounds();
      if (bounds.latestSeq <= 0) return undefined;
      const mentionKey = mentionMsgId !== undefined ? String(mentionMsgId) : undefined;
      const foundSeq = mentionKey ? state.stream.findSeqByMsgId(mentionKey) : undefined;
      const window = computeMentionWindow({ oldestSeq: bounds.oldestSeq, latestSeq: bounds.latestSeq, mentionSeq: foundSeq ?? bounds.latestSeq, z: opts?.z });
      return window ? enrichAndSummarizeWindow(state.stream, window, opts?.matchSameSent, mentionKey) : undefined;
    },
    createRoundBudget: (max = DEFAULT_MAX_STREAM_QUERIES_PER_ROUND) => ({ used: 0, max: Math.max(0, Math.floor(max)) }),
    bindRoundWindow: (subId, chatKey, window, budget) => {
      rounds.set(subId, { chatKey, window, budget, allowedMsgIds: new Set<string>() });
    },
    readForRound: (subId, args) => {
      const slot = rounds.get(subId);
      if (!slot || !slot.window) return { ok: false, code: "unavailable" };
      if (slot.budget.used >= slot.budget.max) return { ok: false, code: "budget_exceeded" };
      const from = args.fromSeq === undefined ? undefined : Math.floor(args.fromSeq);
      if (from !== undefined && (!Number.isFinite(from) || from < slot.window.minSeq || from > slot.window.maxSeq)) {
        return { ok: false, code: "out_of_range", minSeq: slot.window.minSeq, maxSeq: slot.window.maxSeq };
      }
      // 越界检查在 acquire 之前，保证不消耗查询预算。
      const acquired = acquire(subId);
      if ("ok" in acquired) return acquired;
      const result = chatOf(acquired.chatKey).stream.read(acquired.window!, args);
      chatOf(acquired.chatKey).readCountInPage += result.events.length;
      const msgIds = collectPeerMsgIds(result.events);
      for (const id of msgIds) acquired.allowedMsgIds.add(id);
      return { ok: true, text: formatStreamJsonl(result, formatStreamAt), msgIds };
    },
    grepForRound: (subId, args): GrepStreamQueryResult => {
      const slot = acquire(subId);
      if ("ok" in slot) return slot;
      const result = chatOf(slot.chatKey).stream.grep(slot.window!, args);
      chatOf(slot.chatKey).readCountInPage += result.events.length;
      const msgIds = collectPeerMsgIds(result.events);
      for (const id of msgIds) slot.allowedMsgIds.add(id);
      return { ok: true, text: formatStreamJsonl(result, formatStreamAt), msgIds };
    },
    allowedMsgIdsOf: (subId) => rounds.get(subId)?.allowedMsgIds ?? EMPTY_ID_SET,
    speakerPacketSliceOf(subId) {
      const slot = rounds.get(subId);
      if (!slot || !slot.window) return { beat: "", recentMessages: [], quoteIds: [] };
      const stream = chatOf(slot.chatKey).stream;
      const beatLines: string[] = [];
      const recentMessages: ContextMessage[] = [];
      const toContextMessage = (ev: StreamEvent): ContextMessage => {
        const name = ev.from?.name || ev.from?.id || "?";
        return { msgId: ev.id ?? String(ev.seq), speakerId: ev.from?.id ?? "", speakerName: name, text: normalizeLine(ev.text ?? ""), at: ev.at, ...(ev.from?.master ? { isMaster: true } : {}), ...(ev.from?.watched ? { isWatched: true } : {}) };
      };
      for (const ev of stream.slice(slot.window.anchorSeq, slot.window.maxSeq)) {
        if (ev.kind !== "msg" || ev.recalled) continue;
        const name = ev.from?.name || ev.from?.id || "?";
        const body = normalizeLine(ev.text ?? "");
        beatLines.push(ev.id ? `[m:${ev.id}] ${name}: ${body}` : `${name}: ${body}`);
      }
      // 近窗只放锚点前的前情参考，当前拍原话（anchorSeq..maxSeq）只出现在 beat，避免重复注入。
      if (slot.window.minSeq < slot.window.anchorSeq) {
        for (const ev of stream.slice(slot.window.minSeq, slot.window.anchorSeq - 1)) {
          if (ev.kind !== "msg" || ev.recalled) continue;
          recentMessages.push(toContextMessage(ev));
        }
      }
      const quoteSet = new Set<string>(collectPeerMsgIds(stream.slice(slot.window.minSeq, slot.window.maxSeq)));
      for (const id of slot.allowedMsgIds) quoteSet.add(id);
      return { beat: beatLines.join("\n"), recentMessages, quoteIds: [...quoteSet] };
    },
    digestOf(chatKey, fromSeq, toSeq) {
      const state = chats.get(chatKey);
      if (!state) return "";
      const cleanDigestField = (raw: string): string =>
        normalizeLine(neutralizeSpoofedHostTags(neutralizeControlTags(raw)));
      const lines: string[] = [];
      for (const ev of state.stream.slice(fromSeq, toSeq)) {
        if (ev.kind !== "msg" || ev.recalled) continue;
        const body = cleanDigestField(ev.text ?? "").slice(0, DIGEST_LINE_MAX_CHARS);
        if (body) lines.push(`${cleanDigestField(ev.from?.name || ev.from?.id || "?")}: ${body}`);
      }
      return lines.join("\n");
    },
    markReadUpTo: (chatKey, seq) => {
      const state = chatOf(chatKey);
      if (seq > state.lastReadSeq) state.lastReadSeq = seq;
    },
    snapshotEventsForMemory(chatKey) {
      const state = chats.get(chatKey);
      if (!state) return { events: [], upToSeq: 0 };
      const { latestSeq } = state.stream.bounds();
      if (latestSeq <= state.lastExtractedSeq) return { events: [], upToSeq: state.lastExtractedSeq };
      const events = state.stream
        .slice(state.lastExtractedSeq + 1, latestSeq)
        .filter((ev) => (ev.kind === "msg" && !ev.recalled && ev.entered !== false) || ev.kind === "self");
      return { events, upToSeq: latestSeq };
    },
    markExtractedUpTo(chatKey, seq) {
      const state = chats.get(chatKey);
      if (state && seq > state.lastExtractedSeq) state.lastExtractedSeq = seq;
    },
    readCountInPage: (chatKey) => chats.get(chatKey)?.readCountInPage ?? 0,
    resetPageReadCount: (chatKey) => {
      const state = chats.get(chatKey);
      if (state) state.readCountInPage = 0;
    },
    clearRound: (subId) => {
      rounds.delete(subId);
    },
    resetChat: (chatKey) => {
      chats.delete(chatKey);
    },
  };
}

export const groupStreamHost = createGroupStreamHost();

/** 管线入站群消息 → 无损写入宿主事件流（下沉自 runtime.ts 保持薄门面 LOC 棘轮）。 */
export function appendPipelineGroupInbound(
  host: GroupStreamHost,
  chatKey: string,
  line: {
    readonly messageId?: number | string;
    readonly userId: string | number;
    readonly nickname: string;
    readonly text: string;
    readonly at?: number;
    readonly senderRole?: "owner" | "admin" | "member";
    readonly senderTitle?: string;
    readonly mentionTargets?: readonly string[];
    readonly quoted?: { readonly id: string; readonly nickname: string; readonly fromSelf?: boolean; readonly text: string; readonly images?: readonly string[] };
    readonly mediaOnly?: "gif" | "image";
  },
  msg: {
    readonly mentionsBot?: boolean;
    readonly images?: readonly { readonly ref: string; readonly isGif?: boolean }[];
    readonly videos?: readonly { readonly ref: string; readonly name?: string }[];
    readonly forward?: { readonly id?: string; readonly total?: number };
  } | undefined,
  opts: { readonly at: number; readonly master?: boolean; readonly watched?: boolean },
): void {
  host.appendInbound(chatKey, {
    ...(line.messageId !== undefined ? { id: line.messageId } : {}),
    userId: line.userId,
    nickname: line.nickname,
    text: line.text,
    at: opts.at,
    ...(line.senderRole ? { senderRole: line.senderRole } : {}),
    ...(line.senderTitle ? { senderTitle: line.senderTitle } : {}),
    ...(opts.master ? { master: true } : {}),
    ...(opts.watched ? { watched: true } : {}),
    ...(msg?.mentionsBot ? { mentionsBot: true } : {}),
    ...(line.mentionTargets?.length ? { mentionTargets: line.mentionTargets } : {}),
    ...(line.quoted
      ? {
          reply: {
            id: line.quoted.id,
            author: line.quoted.nickname,
            ...(line.quoted.fromSelf ? { isSelf: true } : {}),
            preview: line.quoted.text,
            ...(line.quoted.images?.length ? { images: line.quoted.images } : {}),
          },
        }
      : {}),
    ...(msg?.images?.length ? { images: msg.images.map((img) => ({ ref: img.ref, ...(img.isGif ? { isGif: true } : {}) })) } : {}),
    ...(msg?.videos?.length ? { videos: msg.videos.map((v) => ({ ref: v.ref, ...(v.name ? { name: v.name } : {}) })) } : {}),
    ...(msg?.forward ? { forward: { ...(msg.forward.id ? { id: msg.forward.id } : {}), ...(msg.forward.total !== undefined ? { total: msg.forward.total } : {}) } } : {}),
    ...(line.mediaOnly ? { mediaOnly: line.mediaOnly } : {}),
  });
}
