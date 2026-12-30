/**
 * OneBot v11 纯解析与格式化函数（从 onebot.ts 拆出；零副作用、不触网、不持状态）：
 * access_token 拼接、分享卡片、CQ 码与 @ 提及归一、入站事件帧 / 群 notice → 结构化事件、
 * 群数据采集记录归一化与消息时序、出站段数组构造。WebSocket 生命周期、合并转发展开留在 onebot.ts，
 * 入站下载内核在 inbound-media.ts；onebot.ts 原路径 re-export 迁出的公开符号，既有导入路径不变。
 */

import { isVideoName } from "../media/inbound-video.ts";
import { loadDefaultMessages, renderPromptMessage } from "../prompt/index.ts";
import { formatQqFace, formatQqMface } from "../screenshot/faces.ts";
import type {
  EssenceMessageRecord,
  FaceSegmentRef,
  FriendRecallEvent,
  GroupEmojiLike,
  GroupMemberRecord,
  GroupNoticeEvent,
  GroupNoticeKind,
  IncomingImage,
  IncomingMention,
  IncomingMessage,
  MediaOnlyKind,
  MfaceSegmentRef,
  OneBotEvent,
  OneBotSegment,
  RawOneBotMessage,
  ShareCard,
} from "./types.ts";
export const inboundSeg = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(loadDefaultMessages(), key, vars); // 入站媒体占位符唯一来源 round-input.md 的 inbound_* 模板

export function senderName(response: any): string {
  const sender = (response?.data ?? response)?.sender ?? {};
  return String(sender.card || sender.nickname || "").trim().slice(0, 20);
}

export function senderId(response: any): string {
  const sender = (response?.data ?? response)?.sender ?? {};
  const id = sender.user_id;
  return typeof id === "number" || typeof id === "string" ? String(id) : "";
}

/** 把 token 追加成 WS URL 的 ?access_token= 查询参数。Node 原生 WebSocket 会静默丢弃自定义 headers，鉴权只能走 query。 */
export function withAccessToken(url: string, token: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}access_token=${encodeURIComponent(token)}`;
}

/**
 * 解析 QQ 分享卡片的 JSON（小程序分享、结构化分享两种壳子）。
 *
 * 实测样例（B 站小程序，2026-10-30）：
 *   app: com.tencent.miniapp_01
 *   prompt: "[QQ小程序]买人生第一辆车之前要先学会算账…"
 *   meta.detail_1: { title: "哔哩哔哩", desc: "买人生第一辆车…", qqdocurl: "https://b23.tv/3watppp" }
 * 另一种壳子 com.tencent.structmsg 把信息放在 meta.news 里，字段名是 jumpUrl。
 */
export function parseShareCard(raw: unknown): ShareCard | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const meta = obj?.meta ?? {};
  const detail = meta.detail_1 ?? meta.news ?? meta.detail_2 ?? {};
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = detail?.[key] ?? obj?.[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return undefined;
  };
  const title = pick("title");
  const desc = pick("desc", "description", "prompt");
  const url = pick("qqdocurl", "jumpUrl", "url", "source_url");
  const preview = pick("preview");
  if (!title && !desc && !url) return null;
  return {
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(url ? { url } : {}),
    ...(preview ? { preview } : {}),
  };
}

interface MentionAccumulator {
  mentions: IncomingMention[];
  atOthers: string[];
  atOtherNames: string[];
}

/**
 * 归一化一处 @：结构化 mentions 与兼容字段一起推进，返回要追加到正文的文本。
 * 三种 kind 的正文策略与旧实现一致：@鱼 不留字、@全体 留标记、@别人 留名字。
 */
function applyMention(
  qq: string,
  rawName: string,
  selfId: number,
  acc: MentionAccumulator,
): { text: string; kind: IncomingMention["kind"] } {
  const name = rawName.trim();
  if (qq === String(selfId)) {
    acc.mentions.push({ qq, name: name || qq, kind: "bot" });
    return { text: "", kind: "bot" };
  }
  if (qq === "all") {
    // @全体：说的是所有人，不是点名鱼；保留标记，别当「叫自己」
    acc.mentions.push({ qq, name: "全体成员", kind: "all" });
    acc.atOthers.push("all");
    acc.atOtherNames.push("全体成员");
    return { text: " @全体成员 ", kind: "all" };
  }
  // 昵称能拿到就用昵称，拿不到用 QQ 号：模型要能看出这句是 @ 别人的
  acc.mentions.push({ qq, name: name || qq, kind: "other" });
  acc.atOthers.push(qq);
  acc.atOtherNames.push(name || qq);
  return { text: ` @${name || qq} `, kind: "other" };
}

/** CQ 码的转义实体（规范里就这四个）；只还原文本，不去猜码。 */
const CQ_ENTITIES: Record<string, string> = { "&#91;": "[", "&#93;": "]", "&#44;": ",", "&amp;": "&" };

function unescapeCq(text: string): string {
  return text.replace(/&#91;|&#93;|&#44;|&amp;/g, (entity) => CQ_ENTITIES[entity] ?? entity);
}

/** CQ 码里的 `k=v,k=v` 参数；逗号在值里是转义的，所以按裸逗号切安全。 */
function parseCqParams(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const cut = pair.indexOf("=");
    if (cut <= 0) continue;
    params[pair.slice(0, cut).trim()] = unescapeCq(pair.slice(cut + 1));
  }
  return params;
}

/**
 * CQ 字符串 → 段数组（与数组消息共用段结构）：逐个 CQ 码解析为 `{ type, data }`（保留 face / image / reply / video 等全部类型的参数），
 * 普通文本做规范要求的反转义。入站（message_format=string）与 Phase 2 消息截图（get_msg 返回字符串形态）共用。
 */
export function parseCqSegments(raw: string): OneBotSegment[] {
  const out: OneBotSegment[] = [];
  let cursor = 0;
  for (const hit of raw.matchAll(/\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/g)) {
    if (hit.index! > cursor) out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor, hit.index)) } });
    out.push({ type: hit[1], data: parseCqParams(hit[2] ?? "") });
    cursor = hit.index! + hit[0].length;
  }
  if (cursor < raw.length) out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor)) } });
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeSelfAliases(raw: readonly (string | number | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

export function hasExplicitSelfAt(segments: readonly OneBotSegment[], selfId: number): boolean {
  const selfStr = String(selfId);
  for (const seg of segments) {
    if (seg && typeof seg === "object" && seg.type === "at" && String(seg.data?.["qq"] ?? "") === selfStr) {
      return true;
    }
  }
  return false;
}

export function hasDegradedAtCandidate(segments: readonly OneBotSegment[]): boolean {
  for (const seg of segments) {
    if (!seg || typeof seg !== "object" || seg.type !== "text") continue;
    const text = String(seg.data?.["text"] ?? "");
    if (/(?:^|[\s\u200b\u200c\u200d\ufeff])@\S/u.test(text)) return true;
  }
  return false;
}

/**
 * NapCat/NTQQ 偶发把 @ 自己退化成纯文本段（例如 `{"type":"text","data":{"text":"@Loji"}}`）。
 * 仅当文本中的 `@<称呼>` 精确命中鱼当前的群名片、QQ 昵称或 QQ 号（且右侧不接字母/数字/下划线/连字符/点号等防前缀撞车）时，
 * 才提升为标准 `at` 段；纯引用或 `@别人` 一律原样保留。
 */
export function promoteDegradedSelfMentions(
  segments: readonly OneBotSegment[],
  selfId: number,
  aliases: readonly string[],
): { segments: OneBotSegment[]; promoted: boolean } {
  if (selfId <= 0) return { segments: [...segments], promoted: false };
  const normalized = normalizeSelfAliases([...aliases, String(selfId)]);
  if (normalized.length === 0) return { segments: [...segments], promoted: false };

  const body = normalized.map(escapeRegExp).join("|");
  const pattern = new RegExp(
    `(^|[\\s\\u200b\\u200c\\u200d\\ufeff])@(${body})(?=$|[\\s\\u200b\\u200c\\u200d\\ufeff/,，。！？!?:：;；、)）\\]】》>'"”’])`,
    "giu",
  );

  let promoted = false;
  const out: OneBotSegment[] = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== "object" || seg.type !== "text") {
      out.push(seg);
      continue;
    }
    const text = String(seg.data?.["text"] ?? "");
    pattern.lastIndex = 0;
    let cursor = 0;
    let matchedInSeg = false;
    for (const hit of text.matchAll(pattern)) {
      const idx = hit.index!;
      const leading = hit[1] ?? "";
      const matchedAlias = hit[2] ?? "";
      const before = text.slice(cursor, idx) + leading;
      if (before) out.push({ type: "text", data: { text: before } });
      out.push({ type: "at", data: { qq: String(selfId), name: matchedAlias } });
      cursor = idx + hit[0].length;
      matchedInSeg = true;
      promoted = true;
    }
    if (!matchedInSeg) {
      out.push(seg);
    } else if (cursor < text.length) {
      out.push({ type: "text", data: { text: text.slice(cursor) } });
    }
  }
  return { segments: out, promoted };
}

/**
 * 把正文里的 `@号码` 补成 `@昵称(号码)`。
 *
 * 只改这个号码自己的占位：号码后面紧跟数字的不动（`@12` 不能把 `@123` 改掉），
 * 昵称里的 `$&`、`$1` 也不能被当成替换模式（用函数式 replacer，不做字符串模板拼装）。
 */
export function fillAtName(text: string, qq: string, name: string): string {
  if (!/^\d+$/.test(qq) || !name) return text;
  return text.replace(new RegExp(`@${qq}(?!\\d)`, "g"), () => `@${name}(${qq})`);
}

/**
 * 用成员名单把入站消息里 `@别人` 的号码补成「昵称(QQ)」：状态、兼容字段、正文三处同步。
 *
 * 只补本群真实成员（lookup 拿不到就原样留着）；@全体、空名、非数字号码一律跳过，
 * 否则会把 `@全体成员` 或异常段拼成奇怪的文字。
 */
export async function completeAtNames(
  parsed: IncomingMessage,
  lookup: (qq: string) => Promise<string | undefined> | string | undefined,
): Promise<void> {
  if (!parsed.atOthers?.length) return;
  const names = parsed.atOtherNames ?? [];
  for (const [index, qq] of parsed.atOthers.entries()) {
    if (!/^\d+$/.test(qq) || parsed.groupId === undefined) continue;
    const known = names[index];
    if (known && known !== qq) continue;
    const name = (await lookup(qq))?.trim();
    if (!name || name === qq) continue;
    names[index] = name;
    // 结构化 mentions 与兼容字段同步：模型可见的标注只认 mentions
    const mention = parsed.mentions?.find((m) => m.kind === "other" && m.qq === qq);
    if (mention) mention.name = name;
    parsed.text = fillAtName(parsed.text, qq, name);
  }
  parsed.atOtherNames = names;
}

/** 判断 image 段是否为静态/动画表情包（基于协议元数据 sub_type / summary，绝不按 OCR 字数判）。 */
export function isStickerImageSegment(seg: OneBotSegment): boolean {
  const subType = seg.data?.["sub_type"];
  if (subType === 1 || subType === "1") return true;
  const summary = String(seg.data?.["summary"] ?? "").trim();
  return /^\[(?:动画)?表情\]$/.test(summary);
}

/**
 * 纯媒体消息形态：正文剥掉图片占位后为空且带图——按内容标 gif / sticker / image（gif 优先，其次全为表情包按 sticker）。
 * 段里的 file / url / sub_type / summary 在解析时就能拿到，不等异步下载。
 */
function mediaOnlyOf(text: string, imageSegments: readonly OneBotSegment[]): MediaOnlyKind | undefined {
  if (imageSegments.length === 0) return undefined;
  if (text.replace(/\[图片#\d+\]/g, "").trim().length > 0) return undefined;
  const isGif = (seg: OneBotSegment): boolean => {
    const file = String(seg.data?.["file"] ?? "");
    const url = String(seg.data?.["url"] ?? "");
    return /\.gif([?#]|$)/i.test(file) || /\.gif([?#]|$)/i.test(url);
  };
  if (imageSegments.some(isGif)) return "gif";
  if (imageSegments.every(isStickerImageSegment)) return "sticker";
  return "image";
}

/** 只认 http(s) 直链；其它（file:// / 相对路径 / 本地路径）一律空串。 */
export function httpUrlOf(value: unknown): string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : "";
}

/** 按码点截断（不切断代理对）。 */
export function truncateCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") : text;
}

// ─── 群数据采集（Phase 1）：值归一化与记录解析的纯函数助手（零副作用，不触网） ───

/** 群相册分页硬上限（防服务端 has_more 恒真时死循环）。 */
export const ALBUM_MAX_PAGES = 10;
/** 群精华 preview 的码点上限。 */
const ESSENCE_PREVIEW_MAX = 300;

/** 宽松取字符串：string 原样，有限 number 转串；null / undefined / 对象给空串。 */
export function strOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** 宽松取有限数：number 直通，非空数字串转数，其余给 fallback。 */
export function numOf(value: unknown, fallback = 0): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** 有效 time：协议端给的正有限秒级 Unix 时间；0 / 负 / NaN / 缺失视为无效。 */
function chronologyTimeOf(m: RawOneBotMessage): number | undefined {
  const t = m.time;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : undefined;
}

function hasMessageSeq(m: RawOneBotMessage): boolean {
  return typeof m.message_seq === "number" && Number.isFinite(m.message_seq);
}

/**
 * 消息时序比较器（从旧到新；`groupMsgHistory` 与截图取材 `mergeDedup` 共用同一严格弱序）：
 *  - 两边都有有效 `time`：按 time 升序，同秒再按 `message_seq`（缺失按 0）；
 *  - 至少一边缺 `time` 但两边都有 `message_seq`：按 `message_seq` 升序；
 *  - 其余：按 time 升序（缺失按 0 排最前）。
 * 绝不把 10 位 `time` 与 6 位 `message_seq` 直接相减——旧实现 `(message_seq ?? time ?? 0)` 会让缺 `message_seq` 的早发消息被甩到末尾。
 */
export function compareMessageChronology(a: RawOneBotMessage, b: RawOneBotMessage): number {
  const ta = chronologyTimeOf(a);
  const tb = chronologyTimeOf(b);
  if (ta !== undefined && tb !== undefined) {
    return ta !== tb ? ta - tb : (a.message_seq ?? 0) - (b.message_seq ?? 0);
  }
  if (hasMessageSeq(a) && hasMessageSeq(b)) return (a.message_seq ?? 0) - (b.message_seq ?? 0);
  return (ta ?? 0) - (tb ?? 0);
}

/** 宽松取布尔：只认 true / 1 / "1" / "true"（避免 "0" 被 Boolean() 当成真）。 */
function boolOf(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 协议帧给出且非 null / undefined 才算有值（空串、0 都算有值，由各字段自行决定要不要省略）。 */
function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** 取 OneBot 响应的 data：带 data 键的信封取 data（含 null），没有信封的裸响应取本身。 */
export function unwrapData(res: unknown): unknown {
  return isRecord(res) && "data" in res ? res["data"] : res;
}

/** face 段 → 结构化引用；resultId / chainCount 仅在协议端给出时带上。 */
function faceRefOf(data: Record<string, unknown> | undefined): FaceSegmentRef {
  const ref: FaceSegmentRef = { id: strOf(data?.["id"]) };
  const resultId = strOf(data?.["resultId"] ?? data?.["result_id"]);
  if (resultId) ref.resultId = resultId;
  if (hasValue(data?.["chainCount"] ?? data?.["chain_count"]) && strOf(data?.["chainCount"] ?? data?.["chain_count"]) !== "") {
    const chainCount = numOf(data?.["chainCount"] ?? data?.["chain_count"], Number.NaN);
    if (Number.isFinite(chainCount)) ref.chainCount = chainCount;
  }
  return ref;
}

/** mface 段 → 结构化引用（emojiId ← emoji_id，emojiPackageId ← emoji_package_id，summary 原样）。 */
function mfaceRefOf(data: Record<string, unknown> | undefined): MfaceSegmentRef {
  const ref: MfaceSegmentRef = { emojiId: strOf(data?.["emoji_id"] ?? data?.["emojiId"]) };
  const emojiPackageId = strOf(data?.["emoji_package_id"] ?? data?.["emojiPackageId"]);
  if (emojiPackageId) ref.emojiPackageId = emojiPackageId;
  const summary = strOf(data?.["summary"]);
  if (summary) ref.summary = summary;
  return ref;
}

/** 发送者角色 / 群名片 / 昵称 / 群专属头衔分列与 message_seq / time（eventTime = time * 1000）：只收协议帧给出且有值的项。 */
function collectSenderMeta(frame: OneBotEvent): Pick<IncomingMessage, "senderRole" | "senderTitle" | "senderCard" | "senderNickname" | "messageSeq" | "eventTime"> {
  const role = frame.sender?.role;
  const card = frame.sender?.card;
  const nickname = frame.sender?.nickname;
  // 群专属头衔：协议帧给出非空字符串才收（trim + 32 码点）；线上 NapCat 消息帧通常不带，留给入站管线经群成员缓存补齐
  const rawTitle = typeof frame.sender?.title === "string" ? frame.sender.title.trim() : "";
  const title = rawTitle ? truncateCodePoints(rawTitle, 32) : "";
  const messageSeq = hasValue(frame.message_seq) && strOf(frame.message_seq) !== "" ? numOf(frame.message_seq, Number.NaN) : Number.NaN;
  const eventTime = typeof frame.time === "number" && Number.isFinite(frame.time) && frame.time > 0 ? frame.time * 1000 : Number.NaN;
  return {
    ...(role === "owner" || role === "admin" || role === "member" ? { senderRole: role } : {}),
    ...(card ? { senderCard: card } : {}),
    ...(nickname ? { senderNickname: nickname } : {}),
    ...(title ? { senderTitle: title } : {}),
    ...(Number.isFinite(messageSeq) ? { messageSeq } : {}),
    ...(Number.isFinite(eventTime) ? { eventTime } : {}),
  };
}

/** get_msg / get_group_msg_history 的单条消息：未知字段原样透传，只把 id 类字段归一为字符串、message 归一为段数组或原字符串。 */
export function normalizeRawMessage(raw: Record<string, unknown>): RawOneBotMessage {
  const sender = isRecord(raw["sender"]) ? raw["sender"] : undefined;
  const role = sender?.["role"];
  const likes = Array.isArray(raw["emoji_likes_list"]) ? raw["emoji_likes_list"] : undefined;
  const message = raw["message"];
  return {
    ...raw,
    message_id: strOf(raw["message_id"]),
    ...(hasValue(raw["message_seq"]) ? { message_seq: numOf(raw["message_seq"]) } : {}),
    ...(hasValue(raw["time"]) ? { time: numOf(raw["time"]) } : {}),
    ...(hasValue(raw["group_id"]) ? { group_id: strOf(raw["group_id"]) } : {}),
    ...(typeof raw["group_name"] === "string" ? { group_name: raw["group_name"] } : {}),
    ...(hasValue(raw["user_id"]) ? { user_id: strOf(raw["user_id"]) } : {}),
    ...(sender
      ? {
          sender: {
            ...sender,
            ...(hasValue(sender["user_id"]) ? { user_id: strOf(sender["user_id"]) } : {}),
            ...(hasValue(sender["nickname"]) ? { nickname: strOf(sender["nickname"]) } : {}),
            ...(hasValue(sender["card"]) ? { card: strOf(sender["card"]) } : {}),
            ...(hasValue(sender["title"]) ? { title: strOf(sender["title"]) } : {}),
            ...(role === "owner" || role === "admin" || role === "member" ? { role } : {}),
          },
        }
      : {}),
    message: (Array.isArray(message) ? message : typeof message === "string" ? message : []) as OneBotSegment[],
    ...(typeof raw["raw_message"] === "string" ? { raw_message: raw["raw_message"] } : {}),
    ...(likes
      ? {
          emoji_likes_list: likes
            .filter(isRecord)
            .map((like) => ({
              emoji_id: strOf(like["emoji_id"]),
              ...(hasValue(like["emoji_type"]) ? { emoji_type: strOf(like["emoji_type"]) } : {}),
              count: numOf(like["count"]),
            })),
        }
      : {}),
  };
}

/** get_group_member_list 单项 → 18 字段 GroupMemberRecord（缺省值兜底；role 只认 owner / admin，其余归 member）。 */
export function parseGroupMemberRecord(m: Record<string, unknown>, groupId: number): GroupMemberRecord {
  const role = m["role"];
  return {
    groupId: strOf(m["group_id"] ?? groupId),
    userId: strOf(m["user_id"]),
    nickname: strOf(m["nickname"]),
    card: strOf(m["card"]),
    role: role === "owner" || role === "admin" ? role : "member",
    title: strOf(m["title"]),
    level: strOf(m["level"]),
    qqLevel: numOf(m["qq_level"]),
    sex: strOf(m["sex"]),
    age: numOf(m["age"]),
    area: strOf(m["area"]),
    joinTime: numOf(m["join_time"]),
    lastSentTime: numOf(m["last_sent_time"]),
    titleExpireTime: numOf(m["title_expire_time"]),
    shutUpTimestamp: numOf(m["shut_up_timestamp"]),
    unfriendly: boolOf(m["unfriendly"]),
    cardChangeable: boolOf(m["card_changeable"]),
    isRobot: boolOf(m["is_robot"]),
  };
}

/** get_essence_msg_list 单项 → EssenceMessageRecord。 */
export function parseEssenceRecord(e: Record<string, unknown>): EssenceMessageRecord {
  return {
    messageId: strOf(e["message_id"]),
    senderId: strOf(e["sender_id"]),
    senderNickname: strOf(e["sender_nick"] ?? e["sender_nickname"]),
    senderTime: numOf(e["sender_time"]),
    operatorId: strOf(e["operator_id"]),
    operatorNickname: strOf(e["operator_nick"] ?? e["operator_nickname"]),
    operatorTime: numOf(e["operator_time"]),
    preview: flattenEssenceContent(e["content"]),
  };
}

/** 精华 content（段数组或纯字符串）机械压平：文本直取、face / mface 按表情真源表还原成 [微笑] / [动画表情：xxx]、其余段换占位、空白折叠成单行、截 ≤ 300 码点。 */
function flattenEssenceContent(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const seg of content) {
      if (!isRecord(seg)) continue;
      const type = strOf(seg["type"]);
      const data = isRecord(seg["data"]) ? seg["data"] : {};
      if (type === "text") text += ` ${strOf(data["text"])} `;
      else if (type === "at") text += ` @${strOf(data["qq"])} `;
      else if (type === "image") text += ` ${inboundSeg("inbound_seg_image")} `;
      else if (type === "face") text += ` ${formatQqFace(data["id"])} `;
      else if (type === "mface") text += ` ${formatQqMface(strOf(data["summary"]))} `;
      else if (type === "record" || type === "video" || type === "file" || type === "json")
        text += ` ${inboundSeg(type === "record" ? "inbound_seg_record" : type === "video" ? "inbound_seg_video" : type === "file" ? "inbound_seg_file" : "inbound_seg_card")} `;
      else if (type === "reply" || type === "forward" || type === "") continue;
      else text += ` [${type}] `;
    }
  }
  return truncateCodePoints(text.replace(/\s+/g, " ").trim(), ESSENCE_PREVIEW_MAX);
}

/** 相册页的列表：兼容 `{ data: { album_list | list | albums | items: [...] } }` 与纯数组响应。 */
export function albumListPageOf(res: unknown): unknown {
  const payload = unwrapData(res);
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload)) return payload["album_list"] ?? payload["list"] ?? payload["albums"] ?? payload["items"];
  return undefined;
}

/** 相册页的分页游标：has_more / attach_info 优先取 data 体，纯数组响应时退回信封层。 */
export function albumPagingOf(res: unknown): { hasMore: boolean; attachInfo?: string } {
  const payload = unwrapData(res);
  const body = isRecord(payload) ? payload : {};
  const envelope = isRecord(res) ? res : {};
  const attachInfo = strOf(body["attach_info"] ?? envelope["attach_info"]);
  return {
    hasMore: boolOf(body["has_more"] ?? envelope["has_more"]),
    ...(attachInfo ? { attachInfo } : {}),
  };
}

// ─── 群 notice 解析（Phase 1）：12 类群通知 → GroupNoticeEvent；纯函数、绝不抛错、巨型载荷机械截断 ───

/** 名称类字段（title / cardOld / cardNew / nameNew / fileName）的码点上限。 */
const NOTICE_NAME_MAX = 500;
/** notify/poke 的 NapCat 扩展 raw_info 的码点上限（可能是整段 JSON）。 */
const NOTICE_RAW_INFO_MAX = 2000;
/** group_msg_emoji_like 的 likes 上限。 */
const NOTICE_LIKES_MAX = 50;

/** notice_type → kind；notify 族（戳一戳 / 头衔 / 群名）再按 sub_type 细分。 */
const GROUP_NOTICE_KIND_BY_TYPE: Readonly<Record<string, GroupNoticeKind | "notify">> = {
  group_recall: "group_recall",
  group_msg_emoji_like: "group_msg_emoji_like",
  essence: "essence",
  group_increase: "group_increase",
  group_decrease: "group_decrease",
  group_card: "group_card",
  group_ban: "group_ban",
  group_admin: "group_admin",
  group_upload: "group_upload",
  notify: "notify",
};
const GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE: Readonly<Record<string, GroupNoticeKind>> = {
  poke: "poke",
  title: "title",
  group_name: "group_name",
};

/** 非空字符串才截断落字段（按码点，不切断代理对）。 */
function nameField(value: unknown, max: number): string | undefined {
  const text = strOf(value);
  return text ? truncateCodePoints(text, max) : undefined;
}

/** 表情回应列表里的一位：userId / emojiId / emojiType 只在有值时带上。 */
function parseEmojiLike(like: Record<string, unknown>): GroupEmojiLike {
  const userId = strOf(like["user_id"]);
  const emojiId = strOf(like["emoji_id"]);
  const emojiType = strOf(like["emoji_type"]);
  return {
    ...(userId ? { userId } : {}),
    ...(emojiId ? { emojiId } : {}),
    ...(emojiType ? { emojiType } : {}),
  };
}

/**
 * 群 notice 帧 → GroupNoticeEvent。只认 12 类群通知：非群通知（缺 / 非法 group_id）、未知 notice_type、
 * 未知 notify 子类型、post_type 不是 notice 的帧一律 null；畸形帧（null / 数组 / 字段类型错乱）同样 null，绝不抛错。
 * userId 统一取事件主体（user_id，精华 / 表情回应取消息原作者 sender_id）；operatorId 与 userId 相同或缺失时省略。
 */
export function parseGroupNotice(frame: Record<string, unknown>, now: number = Date.now()): GroupNoticeEvent | null {
  if (!isRecord(frame)) return null;
  if (frame["post_type"] !== undefined && frame["post_type"] !== "notice") return null;
  const noticeType = strOf(frame["notice_type"]);
  // 自有键判定：普通对象查表会被 constructor / toString 等原型链键误命中，产出 kind 为函数的脏事件
  const byType = Object.hasOwn(GROUP_NOTICE_KIND_BY_TYPE, noticeType) ? GROUP_NOTICE_KIND_BY_TYPE[noticeType] : undefined;
  if (byType === undefined) return null;
  const groupId = strOf(frame["group_id"]);
  if (!/^\d+$/.test(groupId)) return null;
  const rawSubType = strOf(frame["sub_type"]);
  const kind = noticeType === "notify"
    ? (Object.hasOwn(GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE, rawSubType) ? GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE[rawSubType] : undefined)
    : byType;
  if (kind === undefined) return null;
  const userId = strOf(frame["user_id"] ?? frame["sender_id"]);
  const operatorId = strOf(frame["operator_id"]);
  const targetId = strOf(frame["target_id"]);
  const messageId = strOf(frame["message_id"]);
  const durationSeconds = hasValue(frame["duration"]) ? numOf(frame["duration"], Number.NaN) : 0;
  const likes = Array.isArray(frame["likes"]) ? frame["likes"] : undefined;
  const file = isRecord(frame["file"]) ? frame["file"] : undefined;
  const cardOld = nameField(frame["card_old"], NOTICE_NAME_MAX);
  const cardNew = nameField(frame["card_new"], NOTICE_NAME_MAX);
  const nameNew = nameField(frame["name_new"], NOTICE_NAME_MAX);
  const title = nameField(frame["title"], NOTICE_NAME_MAX);
  const fileName = nameField(file?.["name"] ?? file?.["file_name"], NOTICE_NAME_MAX);
  const rawInfo = nameField(frame["raw_info"], NOTICE_RAW_INFO_MAX);
  return {
    at: now,
    kind,
    groupId,
    ...(userId ? { userId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(operatorId && operatorId !== userId ? { operatorId } : {}),
    ...(messageId ? { messageId } : {}),
    // notify 族的 sub_type 就是 kind 本身，不重复落
    ...(noticeType !== "notify" && rawSubType ? { subType: rawSubType } : {}),
    ...(Number.isFinite(durationSeconds) && durationSeconds > 0 ? { durationMs: durationSeconds * 1000 } : {}),
    ...(cardOld !== undefined ? { cardOld } : {}),
    ...(cardNew !== undefined ? { cardNew } : {}),
    ...(nameNew !== undefined ? { nameNew } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
    ...(likes ? { likes: likes.filter(isRecord).slice(0, NOTICE_LIKES_MAX).map(parseEmojiLike) } : {}),
    ...(rawInfo !== undefined ? { rawInfo } : {}),
  };
}

/** 纯数字 id（协议端的 message_id 常是负数 int32）：有限整数或纯数字串原样，其余 undefined。 */
function numericIdOf(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : undefined;
  if (typeof value === "string") return /^-?\d+$/.test(value.trim()) ? value.trim() : undefined;
  return undefined;
}

/**
 * 私聊撤回帧 → FriendRecallEvent。只认 notice_type = friend_recall 且 user_id / message_id 为纯数字的帧
 * （message_id 可为负数）；带 group_id 的（那是群撤回）、post_type 不是 notice 的、字段缺失或类型错乱的畸形帧
 * 一律 null，绝不抛错。
 */
export function parseFriendRecallNotice(frame: unknown, now: number = Date.now()): FriendRecallEvent | null {
  if (!isRecord(frame)) return null;
  if (frame["post_type"] !== undefined && frame["post_type"] !== "notice") return null;
  if (frame["notice_type"] !== "friend_recall") return null;
  if (hasValue(frame["group_id"])) return null;
  const userId = numericIdOf(frame["user_id"]);
  const messageId = numericIdOf(frame["message_id"]);
  if (!userId || !messageId) return null;
  return { at: now, kind: "friend_recall", userId, messageId };
}

export function parseEvent(frame: OneBotEvent, selfId: number): IncomingMessage | null {
  const userId = frame.user_id ?? 0;
  if (!userId) return null;
  // 鱼是谁：这一帧的 self_id 是权威值，缺了才退回缓存
  const self = frame.self_id || selfId;

  let text = "";
  // 门闸文本：不含 face / mface 占位。既有「非 @ 且无引用/合集的纯表情消息」空文本门闸与 mediaOnly 判定都只看它——
  // 表情只负责让模型看懂（原位拼进 text），绝不改变一条消息是否值得起轮的判定。
  let gateText = "";
  let mentionsBot = false;
  const mentions: IncomingMention[] = [];
  const atOthers: string[] = [];
  const atOtherNames: string[] = [];
  // 结构化 @ 与兼容字段一起推进
  const atTargets: MentionAccumulator = { mentions, atOthers, atOtherNames };
  const images: IncomingImage[] = [];
  const segments: OneBotSegment[] = [];
  const replyIds: string[] = [];
  const forwardIds: string[] = [];
  const cards: ShareCard[] = [];
  const message = typeof frame.message === "string" ? parseCqSegments(frame.message) : frame.message;
  const videoSegments: OneBotSegment[] = [];
  const recordSegments: OneBotSegment[] = [];
  // 群数据采集（Phase 1）：face / mface 结构化留档照旧；另外按表情真源表（src/screenshot/faces.ts）把 [斜眼笑] / [doge] /
  // [动画表情：xxx] 原位拼进 text，让模型看懂群友发的表情（2026-12-21）。
  const faces: FaceSegmentRef[] = [];
  const mfaces: MfaceSegmentRef[] = [];
  const both = (piece: string): void => {
    text += piece;
    gateText += piece;
  };

  if (Array.isArray(message)) {
    for (const seg of message) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.type === "text") both(String(seg.data?.["text"] ?? ""));
      else if (seg.type === "at") {
        const applied = applyMention(String(seg.data?.["qq"] ?? ""), String(seg.data?.["name"] ?? ""), self, atTargets);
        if (applied.kind === "bot") mentionsBot = true;
        both(applied.text);
      } else if (seg.type === "image") {
        both(` [图片#${images.length}] `);
        segments.push(seg);
        images.push({ ref: "" });
      } else if (seg.type === "video" || (seg.type === "file" && isVideoName(String(seg.data?.["name"] ?? seg.data?.["file_name"] ?? seg.data?.["file"] ?? "")))) {
        both(` [视频#${videoSegments.length}] `);
        videoSegments.push(seg);
      } else if (seg.type === "record") {
        both(` [语音#${recordSegments.length}] `);
        recordSegments.push(seg);
      } else if (seg.type === "reply") {
        replyIds.push(String(seg.data?.["id"] ?? ""));
      } else if (seg.type === "json") {
        const card = parseShareCard(seg.data?.["data"]);
        if (card) {
          both(` [卡片#${cards.length}] `);
          cards.push(card);
        } else {
          both(` ${inboundSeg("inbound_seg_card")} `);
        }
      } else if (seg.type === "forward") {
        forwardIds.push(String(seg.data?.["id"] ?? ""));
      } else if (seg.type === "face") {
        faces.push(faceRefOf(seg.data));
        text += ` ${formatQqFace(seg.data?.["id"])} `;
      } else if (seg.type === "mface") {
        mfaces.push(mfaceRefOf(seg.data));
        text += ` ${formatQqMface(seg.data?.["summary"])} `;
      }
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  const gate = gateText.replace(/\s+/g, " ").trim();
  // 裸 @（只 @ 不带字）不丢弃：以最小占位文本继续走闸和链路，
  // 否则 chatlog 无痕，用户观感是鱼不理人。非 @ 的空文本维持丢弃。
  // 门闸文本为空才算「没说话」：被 @ 且只发了表情时 text 里已有 [doge]，不被占位覆写，模型看得懂「@ 她发了个 doge」。
  if (!gate && mentionsBot && !text) text = inboundSeg("inbound_mention_at_only");
  // 抠掉 @ 标记后只剩标点/空白/符号（含 emoji）的，也算没内容：这类消息不值得占一次抽签。
  // @ 了鱼（mentionsBot）不受此限——被点名就算只发个问号也要答；带回复/合集段的也不受此限——
  // 它们的正文可能全在引用/合集里（水合在 #onFrame），同步阶段不能丢。
  // 两条门闸都按不含表情占位的 gate 判定：纯 face / mface（非 @、无引用 / 合集）依旧返回 null。
  if (!mentionsBot && replyIds.length === 0 && forwardIds.length === 0
    && gate.replace(/@\S+/g, " ").replace(/[\p{P}\p{S}\p{Z}\s]/gu, "") === "") return null;
  if (!gate && !mentionsBot && replyIds.length === 0 && forwardIds.length === 0) return null;

  const nickname = frame.sender?.card || frame.sender?.nickname || String(userId);
  const mediaOnly = mediaOnlyOf(gate, segments);
  const base = { userId, nickname, text, mentionsBot, ...(mentions.length > 0 ? { mentions } : {}), ...(atOthers.length > 0 ? { atOthers, atOtherNames } : {}), messageId: frame.message_id, images, imageSegments: segments, ...(videoSegments.length ? { videoSegments } : {}), ...(recordSegments.length ? { recordSegments } : {}), replyIds, forwardIds, ...(cards.length > 0 ? { cards } : {}), ...(mediaOnly ? { mediaOnly } : {}) };
  // 采集字段：只在协议帧给出且有值时写入（hasVoice 在 recordSegments 被水合清空之前就定下）
  const collection = collectSenderMeta(frame);
  const collected = {
    ...collection,
    ...(recordSegments.length > 0 ? { hasVoice: true } : {}),
    ...(faces.length > 0 ? { faces } : {}),
    ...(mfaces.length > 0 ? { mfaces } : {}),
  };

  if (frame.message_type === "group" && frame.group_id) {
    return { ...base, ...collected, chatKey: `qq:group:${frame.group_id}`, groupId: frame.group_id };
  }
  if (frame.message_type === "private") {
    return { ...base, ...collected, chatKey: `qq:private:${userId}`, mentionsBot: true };
  }
  return null;
}

/**
 * 组装群文本消息的 OneBot 段数组：顺序固定 quote → at → text。
 * 主动 @ 时在每个 @ 之间及最后一个 @ 与正文之间补一个空格（正文已以空白开头时不重复补），
 * 避免 QQ 端把「@昵称」和正文黏在一起。
 */
export function buildGroupTextSegments(
  text: string,
  options: { quote?: number | string; mentions?: readonly string[] } = {},
): OneBotSegment[] {
  const segments: OneBotSegment[] = [];
  if (options.quote !== undefined) {
    segments.push({ type: "reply", data: { id: String(options.quote) } });
  }
  const mentions = options.mentions ?? [];
  for (let i = 0; i < mentions.length; i++) {
    segments.push({ type: "at", data: { qq: mentions[i]! } });
    if (i < mentions.length - 1) segments.push({ type: "text", data: { text: " " } });
  }
  const body = mentions.length > 0 && !/^\s/.test(text) ? ` ${text}` : text;
  segments.push({ type: "text", data: { text: body } });
  return segments;
}

/** 构造群图片消息的 OneBot 段数组（quote → at → image）；每个 @ 后补空格与 QQ 原生一致。 */
export function buildGroupImageSegments(
  base64Data: string,
  options: { quote?: number | string; mentions?: readonly string[] } = {},
): OneBotSegment[] {
  const segments: OneBotSegment[] = [];
  if (options.quote !== undefined) segments.push({ type: "reply", data: { id: String(options.quote) } });
  for (const qq of options.mentions ?? []) {
    segments.push({ type: "at", data: { qq } });
    segments.push({ type: "text", data: { text: " " } });
  }
  segments.push({ type: "image", data: { file: `base64://${base64Data}` } });
  return segments;
}
