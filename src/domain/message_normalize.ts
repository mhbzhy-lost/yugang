import { formatSessionKey, isValidQqId } from "./session_key.ts";

export interface RawOneBotSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface RawOneBotMessage {
  message_type: "group" | "private";
  group_id?: string | number;
  user_id?: string | number;
  message_id?: string | number;
  sender?: { card?: string; nickname?: string; user_id?: string | number };
  message?: string | readonly RawOneBotSegment[];
  time?: number;
  reply_to_sender?: string | number;
  reply_is_forward?: boolean;
}

export interface NormalizedMessage {
  sessionKey: string;
  kind: "group" | "private";
  groupId?: string;
  userId: string;
  senderName: string;
  messageId?: string;
  timestampMs: number;
  gateText: string;
  modelText: string;
  mentioned: boolean;
  hasReply: boolean;
  replyId?: string;
  hasForward: boolean;
  forwardIds: readonly string[];
  isBareAt: boolean;
  mediaCount: number;
  imageIds: readonly string[];
  atIds: readonly string[];
}

export type NormalizeResult =
  | { dropped: false; message: NormalizedMessage }
  | { dropped: true; reason: string };

const BARE_AT_TEXT = "（被 @ 了一下，没说话）";
const CQ_TAG_RE = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^[\]]*)?)\]/g;
const MEDIA_TAG_PREFIX_RE = /^(?:图片|视频|语音|卡片)(?:#.*)?$/;
const PUNCT_SPACE_ONLY_RE = /^[\s\p{P}\p{S}]*$/u;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const BRACKET_TAG_RE = /\[([^\[\]\n]{1,24})\]/g;

const QQ_FACE_NAMES: Record<string, string> = {
  "0": "惊讶",
  "1": "撇嘴",
  "2": "色",
  "4": "得意",
  "5": "流泪",
  "6": "害羞",
  "9": "大哭",
  "12": "调皮",
  "13": "呲牙",
  "14": "微笑",
  "15": "难过",
  "20": "偷笑",
  "21": "可爱",
  "23": "傲慢",
  "28": "憨笑",
  "30": "奋斗",
  "32": "疑问",
  "33": "嘘",
  "34": "晕",
  "46": "猪头",
  "49": "拥抱",
  "63": "玫瑰",
  "66": "爱心",
  "74": "太阳",
  "76": "赞",
  "77": "踩",
  "78": "握手",
  "79": "胜利",
  "99": "鼓掌",
  "100": "糗大了",
  "104": "委屈",
  "107": "左哼哼",
  "109": "左亲亲",
  "111": "可怜",
  "173": "泪奔",
  "174": "无奈",
  "175": "卖萌",
  "178": "斜眼笑",
  "179": "doge",
  "181": "戳一戳",
  "182": "笑哭",
  "212": "托腮",
  "264": "捂脸",
  "277": "汪汪",
  "311": "打call",
  "312": "变形",
  "314": "仔细分析",
  "318": "崇拜",
  "319": "比心",
  "324": "吃糖",
};
const QQ_FACE_VALUES = new Set(Object.values(QQ_FACE_NAMES));

function decodeCqValue(raw: string): string {
  return raw
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function toIdString(val: string | number | undefined): string {
  return val === undefined || val === null ? "" : String(val).trim();
}

function firstNonEmpty(a: unknown, b?: unknown): string {
  const sa = typeof a === "string" || typeof a === "number" ? String(a).trim() : "";
  if (sa.length > 0) return sa;
  return typeof b === "string" || typeof b === "number" ? String(b).trim() : "";
}

function isPunctOrEmojiOnly(text: string): boolean {
  const stripped = text.replace(EMOJI_RE, "").replace(BRACKET_TAG_RE, (full, inner: string) => {
    if (inner.startsWith("动画表情：")) return "";
    if (MEDIA_TAG_PREFIX_RE.test(inner)) return full;
    return QQ_FACE_VALUES.has(inner) || /^表情#\d+$/.test(inner) ? "" : full;
  });
  return PUNCT_SPACE_ONLY_RE.test(stripped);
}

export function parseCqSegments(raw: string): RawOneBotSegment[] {
  const segments: RawOneBotSegment[] = [];
  let lastIndex = 0;
  CQ_TAG_RE.lastIndex = 0;
  let match = CQ_TAG_RE.exec(raw);
  while (match !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: "text",
        data: { text: decodeCqValue(raw.slice(lastIndex, match.index)) },
      });
    }
    const segType = match[1] ?? "text";
    const paramStr = match[2] ?? "";
    const data: Record<string, unknown> = {};
    if (paramStr.length > 1) {
      for (const pair of paramStr.slice(1).split(",")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx > 0) {
          const key = pair.slice(0, eqIdx).trim();
          if (key.length > 0) data[key] = decodeCqValue(pair.slice(eqIdx + 1));
        }
      }
    }
    segments.push({ type: segType, data });
    lastIndex = match.index + match[0].length;
    match = CQ_TAG_RE.exec(raw);
  }
  if (lastIndex < raw.length) {
    segments.push({ type: "text", data: { text: decodeCqValue(raw.slice(lastIndex)) } });
  }
  return segments;
}

export function normalizeInboundMessage(raw: RawOneBotMessage, selfId: string): NormalizeResult {
  const kind = raw.message_type;
  const userId = toIdString(raw.user_id ?? raw.sender?.user_id);
  if (!isValidQqId(userId)) return { dropped: true, reason: "missing_user_id" };

  const groupId = kind === "group" ? toIdString(raw.group_id) : "";
  if (kind === "group" && !isValidQqId(groupId))
    return { dropped: true, reason: "missing_group_id" };

  const segments =
    typeof raw.message === "string" ? parseCqSegments(raw.message) : (raw.message ?? []);
  const gateParts: string[] = [];
  const gateBody: string[] = [];
  const modelParts: string[] = [];
  const modelBody: string[] = [];
  const forwardIds: string[] = [];
  const imageIds: string[] = [];
  const atIds: string[] = [];
  const pushAll = (tag: string): void => {
    gateParts.push(tag);
    gateBody.push(tag);
    modelParts.push(tag);
    modelBody.push(tag);
  };

  let mentioned = kind === "private";
  let hasReply = false;
  let replyId: string | undefined;
  let hasForward = Boolean(raw.reply_is_forward);
  let mediaCount = 0;
  let imageSeq = 0;
  let videoSeq = 0;
  let recordSeq = 0;

  for (const seg of segments) {
    const data = seg.data ?? {};
    if (seg.type === "text") {
      pushAll(typeof data.text === "string" ? data.text : "");
    } else if (seg.type === "at") {
      const qq = firstNonEmpty(data.qq);
      const name = firstNonEmpty(data.name, qq);
      if (qq === selfId && selfId.length > 0) mentioned = true;
      if (qq.length > 0) atIds.push(qq);
      const token = name.length > 0 ? ` @${name} ` : " @ ";
      gateParts.push(token);
      modelParts.push(token);
    } else if (seg.type === "image") {
      mediaCount += 1;
      imageSeq += 1;
      const imgId = firstNonEmpty(data.id, data.file);
      if (imgId.length > 0) imageIds.push(imgId);
      pushAll(`[图片#${imageSeq}]`);
    } else if (seg.type === "video") {
      mediaCount += 1;
      videoSeq += 1;
      pushAll(`[视频#${videoSeq}]`);
    } else if (seg.type === "record") {
      mediaCount += 1;
      recordSeq += 1;
      pushAll(`[语音#${recordSeq}]`);
    } else if (seg.type === "json") {
      mediaCount += 1;
      const cardId = firstNonEmpty(data.id, data.resid);
      pushAll(cardId.length > 0 ? `[卡片#${cardId}]` : "[卡片]");
    } else if (seg.type === "reply") {
      hasReply = true;
      const rid = firstNonEmpty(data.id);
      if (rid.length > 0) replyId = rid;
    } else if (seg.type === "forward") {
      hasForward = true;
      const fid = firstNonEmpty(data.id, data.resid);
      if (fid.length > 0) forwardIds.push(fid);
    } else if (seg.type === "face") {
      const fid = firstNonEmpty(data.id);
      const tag = `[${QQ_FACE_NAMES[fid] ?? (fid.length > 0 ? `表情#${fid}` : "表情")}]`;
      modelParts.push(tag);
      modelBody.push(tag);
    } else if (seg.type === "mface") {
      const rawName = firstNonEmpty(data.summary, data.name)
        .replace(/^\[|\]$/g, "")
        .trim();
      const tag = `[动画表情：${rawName.length > 0 ? rawName : "动画表情"}]`;
      modelParts.push(tag);
      modelBody.push(tag);
    }
  }

  let gateText = collapseWs(gateParts.join(""));
  let modelText = collapseWs(modelParts.join(""));
  const gateWithoutAt = collapseWs(gateBody.join(""));
  const modelWithoutAt = collapseWs(modelBody.join(""));

  let isBareAt = false;
  if (mentioned && gateWithoutAt.length === 0) {
    isBareAt = true;
    gateText = BARE_AT_TEXT;
    if (modelWithoutAt.length === 0) modelText = BARE_AT_TEXT;
  } else if (!mentioned && !hasReply && !hasForward) {
    if (gateWithoutAt.length === 0) return { dropped: true, reason: "empty_message" };
    if (isPunctOrEmojiOnly(gateWithoutAt)) {
      return { dropped: true, reason: "punctuation_or_emoji_only" };
    }
  }

  const card = raw.sender?.card?.trim() ?? "";
  const nickname = raw.sender?.nickname?.trim() ?? "";
  const messageId = toIdString(raw.message_id);
  const normalized: NormalizedMessage = {
    sessionKey: formatSessionKey(kind, kind === "group" ? groupId : userId),
    kind,
    userId,
    senderName: card.length > 0 ? card : nickname.length > 0 ? nickname : userId,
    timestampMs: typeof raw.time === "number" ? raw.time * 1000 : 0,
    gateText,
    modelText,
    mentioned,
    hasReply,
    hasForward,
    forwardIds,
    isBareAt,
    mediaCount,
    imageIds,
    atIds,
  };
  if (kind === "group") normalized.groupId = groupId;
  if (messageId.length > 0) normalized.messageId = messageId;
  if (replyId !== undefined) normalized.replyId = replyId;
  return { dropped: false, message: normalized };
}
