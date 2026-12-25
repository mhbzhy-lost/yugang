export const REMIND_GROUP_ALIVE_CAP = 8;
export const REMIND_NOTE_MIN_CHARS = 1;
export const REMIND_NOTE_MAX_CHARS = 120;
export const REMIND_MIN_LEAD_MS = 30_000;
export const REMIND_CLOCK_ROLLOVER_MS = 60_000;
export const REMIND_MAX_LEAD_MS = 7 * 24 * 60 * 60 * 1000;
export const REMIND_BY_MAX_CHARS = 24;
export const REMIND_TARGET_MAX_CHARS = 48;

export const REMIND_ACTION_ERROR = "action 只支持 add、list 或 cancel。";
export const REMIND_NOTE_ERROR = "note 要在 1 到 120 字之间，把要做的事说清楚。";
export const REMIND_TIME_ERROR =
  "时间没看懂：clock_time 要写成 HH:MM（24小时制），或给 offset_minutes（正整数分钟）。";
export const REMIND_PAST_ERROR = "这个时间已经过去了，设个将来的时间。";
export const REMIND_TOO_FAR_ERROR = "最多只能设 7 天内的提醒，更远的到时候再说。";
export const REMIND_LIST_EMPTY_REPLY = "现在没有任何待触发的提醒。";
export const REMIND_CANCEL_MISS_REPLY = "没找到这个编号的活提醒，先用 list 看看编号。";

export const REACT_COOLDOWN_MS = 60_000;
export const REACT_COOLDOWN_ERROR = "刚贴过，别连着贴";
export const REACT_QUOTE_MISMATCH_ERROR =
  "quoteMsgId 对不上这一轮里的任何消息（要用 [m:…] 里的数字），没贴上";
export const REACT_MULTI_NO_TARGET_ERROR =
  "这一轮有多条消息，请传 quoteMsgId（填 [m:…] 里的数字）指明要给哪一条贴表情";
export const REACT_NO_TARGET_ERROR = "这一轮没有可贴表情的目标消息，没贴上";

export type RemindRepeat = "none" | "daily" | "weekly";

export interface RemindActionInput {
  readonly action: string;
  readonly id?: string;
  readonly note?: string;
  readonly clock_time?: string;
  readonly offset_minutes?: number;
  readonly repeat?: RemindRepeat;
  readonly by?: string;
  readonly target?: string;
}

export type RemindValidationResult =
  | {
      readonly ok: true;
      readonly action: "add";
      readonly note: string;
      readonly triggerAtMs: number;
      readonly repeat: RemindRepeat;
      readonly by?: string;
      readonly target?: string;
    }
  | { readonly ok: true; readonly action: "list" }
  | { readonly ok: true; readonly action: "cancel"; readonly id: string }
  | { readonly ok: false; readonly error: string };

export interface ResolvedQqEmoji {
  readonly id: string;
  readonly label: string;
}

export interface ReactRequestInput {
  readonly emoji: string;
  readonly quoteMsgId?: string;
  readonly triggerMessageId?: string;
  readonly roundMessageIds: readonly string[];
  readonly platformSupportsReact?: boolean;
}

export type ReactValidationResult =
  | {
      readonly ok: true;
      readonly emoji: ResolvedQqEmoji;
      readonly targetMessageId: string;
      readonly receipt: string;
    }
  | { readonly ok: false; readonly reason: string; readonly error: string };

const DAY_MS = 86_400_000;
const CLOCK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const QUOTE_WRAP_RE = /^\[m:\s*([^\]]+?)\s*\]$/i;
const VARIATION_SELECTOR_RE = /\uFE0F/g;

export function stripInvisible(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    const isCtl = code <= 0x1f || code === 0x7f;
    const isBidi =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff;
    if (!isCtl && !isBidi) out += ch;
  }
  return out.trim();
}

const codePointLen = (s: string): number => Array.from(s).length;

export const formatRemindGroupCapError = (cap: number = REMIND_GROUP_ALIVE_CAP): string =>
  `本群已经有 ${cap} 条活着的提醒，先取消几条再来。`;

export const formatRemindCancelReceipt = (id: string, exists: boolean): string =>
  exists ? `已取消 ${id}，到点不会再提。` : REMIND_CANCEL_MISS_REPLY;

export function validateRemindAction(
  input: RemindActionInput,
  nowMs: number,
  groupAliveCount: number,
  groupCap: number = REMIND_GROUP_ALIVE_CAP,
  tzOffsetMinutes = 480,
): RemindValidationResult {
  const action = input.action.trim();
  if (action === "list") return { ok: true, action: "list" };
  if (action === "cancel") {
    const id = (input.id ?? "").trim();
    return id.length > 0
      ? { ok: true, action: "cancel", id }
      : { ok: false, error: REMIND_CANCEL_MISS_REPLY };
  }
  if (action !== "add") return { ok: false, error: REMIND_ACTION_ERROR };

  const note = stripInvisible(input.note ?? "");
  const noteLen = codePointLen(note);
  if (noteLen < REMIND_NOTE_MIN_CHARS || noteLen > REMIND_NOTE_MAX_CHARS) {
    return { ok: false, error: REMIND_NOTE_ERROR };
  }

  let triggerAtMs: number;
  if (input.clock_time !== undefined && input.clock_time.trim() !== "") {
    const m = CLOCK_TIME_RE.exec(input.clock_time.trim());
    if (!m) return { ok: false, error: REMIND_TIME_ERROR };
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const offsetMs = tzOffsetMinutes * 60_000;
    const localDayStart = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS;
    triggerAtMs = localDayStart + (hh * 60 + mm) * 60_000 - offsetMs;
    if (triggerAtMs < nowMs + REMIND_CLOCK_ROLLOVER_MS) triggerAtMs += DAY_MS;
  } else if (input.offset_minutes !== undefined) {
    if (
      typeof input.offset_minutes !== "number" ||
      !Number.isFinite(input.offset_minutes) ||
      !Number.isInteger(input.offset_minutes) ||
      input.offset_minutes <= 0
    ) {
      return { ok: false, error: REMIND_TIME_ERROR };
    }
    triggerAtMs = nowMs + input.offset_minutes * 60_000;
  } else {
    return { ok: false, error: REMIND_TIME_ERROR };
  }

  if (triggerAtMs <= nowMs + REMIND_MIN_LEAD_MS) return { ok: false, error: REMIND_PAST_ERROR };
  if (triggerAtMs > nowMs + REMIND_MAX_LEAD_MS) return { ok: false, error: REMIND_TOO_FAR_ERROR };
  if (groupAliveCount >= groupCap) return { ok: false, error: formatRemindGroupCapError(groupCap) };

  const repeat: RemindRepeat =
    input.repeat === "daily" || input.repeat === "weekly" ? input.repeat : "none";
  const by =
    input.by !== undefined
      ? Array.from(stripInvisible(input.by)).slice(0, REMIND_BY_MAX_CHARS).join("")
      : undefined;
  const target =
    input.target !== undefined
      ? Array.from(stripInvisible(input.target)).slice(0, REMIND_TARGET_MAX_CHARS).join("")
      : undefined;

  return {
    ok: true,
    action: "add",
    note,
    triggerAtMs,
    repeat,
    ...(by ? { by } : {}),
    ...(target ? { target } : {}),
  };
}

interface EmojiDef {
  readonly id: string;
  readonly label: string;
  readonly aliases: readonly string[];
}

const EMOJI_TABLE: readonly EmojiDef[] = [
  { id: "76", label: "赞", aliases: ["点赞", "大拇指", "强", "👍"] },
  { id: "77", label: "踩", aliases: ["👎"] },
  { id: "319", label: "比心", aliases: ["比个心", "🫶"] },
  { id: "66", label: "爱心", aliases: ["心", "红心", "❤️", "❤"] },
  { id: "182", label: "笑哭", aliases: ["破涕为笑", "😂"] },
  { id: "178", label: "滑稽", aliases: ["斜眼笑", "😏"] },
  { id: "277", label: "狗头", aliases: ["doge", "汪汪", "🐶"] },
  { id: "271", label: "吃瓜", aliases: ["🍉"] },
  { id: "264", label: "捂脸", aliases: ["没眼看", "🤦"] },
  { id: "325", label: "贴贴", aliases: ["抱抱", "🤗"] },
  { id: "124", label: "OK", aliases: ["ok", "好的", "👌"] },
  { id: "212", label: "托腮", aliases: ["思考", "🤔"] },
  { id: "137", label: "闪电", aliases: ["⚡"] },
  { id: "171", label: "茶", aliases: ["喝茶", "🍵"] },
  { id: "34", label: "晕", aliases: ["😵"] },
  { id: "63", label: "玫瑰", aliases: ["🌹"] },
  { id: "14", label: "微笑", aliases: ["🙂"] },
  { id: "5", label: "流泪", aliases: ["哭", "😭"] },
  { id: "11", label: "生气", aliases: ["怒", "😠"] },
  { id: "20", label: "偷笑", aliases: ["🤭"] },
  { id: "32", label: "疑问", aliases: ["问号", "❓"] },
  { id: "38", label: "敲打", aliases: ["🔨"] },
  { id: "285", label: "摸鱼", aliases: ["🐟"] },
  { id: "353", label: "拜托", aliases: ["🙏"] },
];

const BY_ID = new Map<string, ResolvedQqEmoji>();
const BY_ALIAS = new Map<string, ResolvedQqEmoji>();
for (const def of EMOJI_TABLE) {
  const entry: ResolvedQqEmoji = { id: def.id, label: def.label };
  BY_ID.set(def.id, entry);
  BY_ALIAS.set(def.label.toLowerCase(), entry);
  for (const alias of def.aliases) {
    BY_ALIAS.set(alias.toLowerCase(), entry);
    BY_ALIAS.set(alias.replace(VARIATION_SELECTOR_RE, "").toLowerCase(), entry);
  }
}

export function resolveQqEmoji(raw: string): ResolvedQqEmoji | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const numeric = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^\d+$/.test(numeric)) return BY_ID.get(numeric) ?? null;
  const lower = trimmed.toLowerCase();
  return BY_ALIAS.get(lower) ?? BY_ALIAS.get(lower.replace(VARIATION_SELECTOR_RE, "")) ?? null;
}

export function stripQuoteMsgId(raw: string): string {
  const trimmed = raw.trim();
  const match = QUOTE_WRAP_RE.exec(trimmed);
  return match?.[1] ? match[1].trim() : trimmed;
}

export const formatReactUnknownError = (raw: string): string =>
  `不认识的表情「${raw}」，没贴——请填 QQ 表情中文名（如 赞、比心、笑哭、滑稽、狗头、吃瓜、捂脸、贴贴）或官方编号`;

export const formatReactSuccessReceipt = (emoji: ResolvedQqEmoji): string =>
  `已贴上 ${emoji.label}（#${emoji.id}）`;

export function validateReactRequest(
  input: ReactRequestInput,
  nowMs: number,
  cooldownMap: ReadonlyMap<string, number>,
): ReactValidationResult {
  if (input.platformSupportsReact === false) {
    return { ok: false, reason: "platform_unsupported", error: "当前平台不支持表情回应" };
  }
  const emoji = resolveQqEmoji(input.emoji);
  if (!emoji) {
    return { ok: false, reason: "unknown_emoji", error: formatReactUnknownError(input.emoji) };
  }
  const lastAt = cooldownMap.get(emoji.id);
  if (lastAt !== undefined && nowMs - lastAt < REACT_COOLDOWN_MS) {
    return { ok: false, reason: "cooldown", error: REACT_COOLDOWN_ERROR };
  }

  const ids = input.roundMessageIds.map(stripQuoteMsgId).filter((id) => id.length > 0);
  let targetMessageId: string;
  if (input.quoteMsgId !== undefined && input.quoteMsgId.trim() !== "") {
    const candidate = stripQuoteMsgId(input.quoteMsgId);
    if (!ids.includes(candidate)) {
      return { ok: false, reason: "quote_mismatch", error: REACT_QUOTE_MISMATCH_ERROR };
    }
    targetMessageId = candidate;
  } else if (input.triggerMessageId !== undefined && input.triggerMessageId.trim() !== "") {
    targetMessageId = stripQuoteMsgId(input.triggerMessageId);
  } else if (ids.length === 1 && ids[0] !== undefined) {
    targetMessageId = ids[0];
  } else if (ids.length > 1) {
    return { ok: false, reason: "missing_target", error: REACT_MULTI_NO_TARGET_ERROR };
  } else {
    return { ok: false, reason: "no_target", error: REACT_NO_TARGET_ERROR };
  }

  return { ok: true, emoji, targetMessageId, receipt: formatReactSuccessReceipt(emoji) };
}
