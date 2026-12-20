/**
 * 消息截图取材与段转换（Phase 2 · Task 3）：把 Phase 1 的 OneBot 只读接口（get_msg / get_group_msg_history /
 * get_group_member_list）拼成渲染端 `POST /render/qq-messages` 所需的结构化 payload。
 *
 * 安全不变量：
 *  - 跨群 fail-closed：`get_msg` 取回的锚点若 `group_id` 缺失或不等于当前群一律拒绝（严禁把缺失当同群）；
 *    单条模式最多水合 1 层同群引用预览，被引用消息跨群 / 缺 group_id 只留占位、绝不泄露内容；
 *    历史消息里明确属于其它群的剔除。
 *  - 一切群友文本只做机械搬运（截断、face 映射），HTML 转义与 CSP 全在渲染端；这里不拼任何链接。
 *  - 切片各分支一律剔除 `excludeMessageId`（`/截图 <N>` 命令自身不得截入成图）；锚点早于最近 50 条时按 `messageSeq` +
 *    `reverseOrder` 从锚点起向后拉取；多条模式的引用预览优先从本次消息池本地水合（零额外 RPC）。
 *  - 头像与附图是仅有的两处出网：头像走独立白名单 `loadAvatar`（avatar-cache → downloadQqAvatarBytes），
 *    附图走 QQ 媒体白名单 `downloadQqMediaBytes`（≤ 6 MiB）再经 `shrinkImage` 缩成 ≤640px JPEG dataURL；
 *    单条 ≤ 2 张、整图 ≤ 6 张，并发 ≤ 3，共享宿主预取预算（默认 8s，透传 caller signal），任何失败降级为 `[图片]` / 占位头像。
 *  - 群成员元数据按群 10 分钟内存缓存；成员接口失败不阻断截图（按 sender 自带信息降级）。
 *  - 文本段不做无条件 trim：@ 两侧空格、换行与缩进原样保留，只修气泡首尾的空白。
 */
import type { GroupMemberRecord, OneBotSegment, RawOneBotMessage } from "../qq/types.ts";
import { compareMessageChronology, parseCqSegments } from "../qq/onebot.ts";
import { downloadQqMediaBytes } from "../media/video-download.ts";
import { formatEmojiLike, formatQqFace } from "./faces.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { SCREENSHOT_GROUP_NAME_MAX } from "./group-name.ts";

export const RENDER_THEMES = ["light", "dark"] as const;
export type RenderTheme = (typeof RENDER_THEMES)[number];

/** 渲染端 messages 硬上限（与 renderer-server/template.mjs 的 MAX_MESSAGES 一致）。 */
export const RENDER_MAX_MESSAGES = 15;
/** 渲染端硬上限：服务层 maxMessages 热配置再高也不得超过它。 */
export const SCREENSHOT_HARD_MAX_MESSAGES = RENDER_MAX_MESSAGES;
export const QQ_IMAGE_MAX_BYTES = 6 * 1024 * 1024;
export const IMAGE_THUMB_MAX_WIDTH = 640;
export const IMAGE_THUMB_QUALITY = 82;
/** 内嵌图片：单条上限 / 整图上限。 */
export const MAX_IMAGES_PER_MESSAGE = 2;
export const MAX_IMAGES_TOTAL = 6;
/** 头像 + 附图共享的宿主预取总预算与并发上限。 */
export const PREFETCH_BUDGET_MS = 8_000;
export const PREFETCH_CONCURRENCY = 3;
export const MEMBER_META_TTL_MS = 10 * 60 * 1000;
/** 无锚点时先拉最近多少条用于定位 / 剔除命令自身。 */
export const RECENT_WINDOW = 50;
export const REPLY_PREVIEW_MAX_CHARS = 500;
export const TEXT_MAX_CHARS = 4000;
export const EMOJI_LIKES_MAX = 12;

export type RenderSegment =
  | { type: "text"; text: string }
  | { type: "at"; qq: string; name: string }
  | { type: "face"; id: string; label: string }
  | { type: "mface"; label: string }
  | { type: "image"; dataUrl: string }
  /** 引用预览：`time` 为被引用消息毫秒时间戳，`imageDataUrl` 仅在同窗已预取到该图时复用（零额外 RPC）。 */
  | { type: "reply"; text: string; senderName?: string; time?: number; imageDataUrl?: string }
  | { type: "record"; duration: number }
  | { type: "video" | "json" | "file" | "node"; summary?: string };

export interface RenderMessage {
  messageId: string;
  userId: string;
  senderName: string;
  senderCard?: string;
  senderTitle?: string;
  senderRole: "owner" | "admin" | "member";
  senderLevel?: number;
  /** 毫秒时间戳（OneBot 给秒，渲染端 formatClock 吃毫秒）。 */
  time: number;
  avatarDataUrl?: string;
  segments: RenderSegment[];
  emojiLikes?: { emojiId: string; count: number }[];
}

export interface RenderPayload {
  theme: RenderTheme;
  groupName?: string;
  dateLabel?: string;
  messages: RenderMessage[];
}

/** 截图取材所需的三个只读 OneBot 接口（`OneBot` 实例结构上直接满足）。 */
export interface ScreenshotOneBot {
  getMessage(messageId: string | number, signal?: AbortSignal): Promise<RawOneBotMessage | null>;
  groupMsgHistory(
    groupId: number,
    opts?: { messageSeq?: number; count?: number; reverseOrder?: boolean; signal?: AbortSignal },
  ): Promise<RawOneBotMessage[]>;
  groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]>;
}

export type MemberMetaSource = (groupId: string, signal?: AbortSignal) => Promise<Map<string, GroupMemberRecord>>;
export type AvatarLoader = (userId: string, signal?: AbortSignal) => Promise<string | undefined>;
export type MediaDownloader = (url: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array>;
export type ImageShrinker = (bytes: Uint8Array, signal?: AbortSignal) => Promise<Uint8Array | null>;

export interface FetchMessagesDeps {
  onebot: ScreenshotOneBot;
  members: MemberMetaSource;
  loadAvatar: AvatarLoader;
  downloadMedia?: MediaDownloader;
  shrinkImage?: ImageShrinker;
  now?: () => number;
  prefetchBudgetMs?: number;
}

export interface FetchMessagesRequest {
  groupId: string;
  anchorMessageId?: string;
  excludeMessageId?: string;
  count: number;
  theme: RenderTheme;
  groupName?: string;
}

export class ScreenshotFetchError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "ScreenshotFetchError";
  }
}

/** QQ 群号只认纯数字；非法直接拒绝（绝不进 OneBot 参数）。 */
export function requireGroupId(groupId: string): string {
  const id = String(groupId ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) throw new ScreenshotFetchError("screenshot_group_invalid");
  return id;
}

/** count 夹紧到 1..max（NaN / 负数 / 小数一律归 1 或向下取整）。 */
export function clampCount(count: number, max: number): number {
  const n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(max, n);
}

/** 群成员元数据按群缓存（10 分钟）；接口失败返回空 Map 且不缓存，下次重试。 */
export function createMemberMetaCache(
  onebot: Pick<ScreenshotOneBot, "groupMembersFull">,
  ttlMs: number = MEMBER_META_TTL_MS,
  now: () => number = Date.now,
): MemberMetaSource {
  const cache = new Map<string, { at: number; byUserId: Map<string, GroupMemberRecord> }>();
  return async (groupId, signal) => {
    const hit = cache.get(groupId);
    if (hit && now() - hit.at < ttlMs) return hit.byUserId;
    let list: GroupMemberRecord[];
    try {
      list = await onebot.groupMembersFull(Number(groupId), signal);
    } catch {
      return new Map();
    }
    const byUserId = new Map<string, GroupMemberRecord>();
    for (const m of list) if (m.userId) byUserId.set(m.userId, m);
    cache.set(groupId, { at: now(), byUserId });
    return byUserId;
  };
}

/** 默认缩图内核：sharp 解码 → EXIF 转正 → 宽 ≤640（不放大）→ 去透明 → JPEG q82。解码失败返回 null。 */
export function createDefaultShrinkImage(): ImageShrinker {
  return async (bytes) => {
    try {
      const { default: sharp } = await import("sharp");
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const make = () => sharp(buf, { limitInputPixels: 64_000_000 }).rotate();
      const meta = await make().metadata();
      let pipeline = make();
      if ((meta.width ?? 0) > IMAGE_THUMB_MAX_WIDTH) {
        pipeline = pipeline.resize({ width: IMAGE_THUMB_MAX_WIDTH, withoutEnlargement: true });
      }
      return await pipeline.flatten({ background: "#FFFFFF" }).jpeg({ quality: IMAGE_THUMB_QUALITY }).toBuffer();
    } catch {
      return null;
    }
  };
}

interface MessagePlan {
  msg: RawOneBotMessage;
  segments: PlannedSegment[];
}

interface ImageSlot {
  type: "image";
  url: string;
}

/** 干转换阶段的 reply 段：比渲染端契约多一个 `quotedImageUrl`（被引用消息首图直链），湿转换时若该图已在同窗预取成功则复用为 `imageDataUrl`，随后剔除。 */
type ReplyPlan = Extract<RenderSegment, { type: "reply" }> & { quotedImageUrl?: string };
type PlannedSegment = Exclude<RenderSegment, { type: "reply" }> | ImageSlot | ReplyPlan;

interface PlanContext {
  members: Map<string, GroupMemberRecord>;
  hydrateReply: boolean;
  replies: Map<string, ReplyPlan>;
  /** 本次成图的消息池（message_id → 原始消息）：多条模式下引用预览优先从这里本地水合，零额外 RPC。 */
  pool: Map<string, RawOneBotMessage>;
  groupId: string;
}

/**
 * 组装渲染 payload：定位切片 → 成员档案 → 干转换收集素材需求 → 并发 ≤3 预取头像 / 附图（共享预算）→ 湿转换。
 * 切片为空抛 `screenshot_no_messages`；锚点问题抛 `screenshot_anchor_*`；群号非法抛 `screenshot_group_invalid`。
 */
export async function buildScreenshotPayload(
  req: FetchMessagesRequest,
  deps: FetchMessagesDeps,
  signal?: AbortSignal,
): Promise<RenderPayload> {
  const groupId = requireGroupId(req.groupId);
  const count = clampCount(req.count, RENDER_MAX_MESSAGES);
  const theme: RenderTheme = req.theme === "dark" ? "dark" : "light";

  const selected = await selectMessages(deps.onebot, groupId, {
    anchorMessageId: req.anchorMessageId,
    excludeMessageId: req.excludeMessageId,
    count,
  }, signal);
  if (selected.length === 0) throw new ScreenshotFetchError("screenshot_no_messages");
  const pool = new Map<string, RawOneBotMessage>();
  for (const m of selected) pool.set(m.message_id, m);

  const members = await deps.members(groupId, signal);
  const budget = AbortSignal.timeout(deps.prefetchBudgetMs ?? PREFETCH_BUDGET_MS);
  const prefetch = signal ? AbortSignal.any([signal, budget]) : budget;

  // 阶段 1：干转换。单条锚点模式额外做 OneBot 引用水合（不吃预取预算）；多条模式只从消息池本地水合。
  const plans = new Array<MessagePlan>(selected.length);
  for (let i = 0; i < selected.length; i += 1) {
    const msg = selected[i]!;
    const ctx: PlanContext = {
      members,
      hydrateReply: count === 1 && req.anchorMessageId !== undefined,
      replies: new Map(),
      pool,
      groupId,
    };
    if (ctx.hydrateReply) {
      for (const seg of segmentsOf(msg)) {
        if (seg.type !== "reply") continue;
        const id = strOf(seg.data?.["id"]);
        if (!id || ctx.replies.has(id)) continue;
        ctx.replies.set(id, await hydrateReply(deps.onebot, id, groupId, members, signal));
      }
    }
    plans[i] = { msg, segments: planSegments(msg, ctx) };
  }

  // 整图附图配额：按消息顺序分配，超出整图上限的槽位降级 [图片]
  let imageBudget = MAX_IMAGES_TOTAL;
  for (const plan of plans) {
    plan.segments = plan.segments.map((seg) => {
      if (seg.type !== "image" || !("url" in seg)) return seg;
      if (imageBudget <= 0) return IMAGE_PLACEHOLDER;
      imageBudget -= 1;
      return seg;
    });
  }

  // 阶段 2：收集去重后的素材需求，并发 ≤3 预取
  const avatarIds = new Set<string>();
  const imageUrls = new Set<string>();
  for (const plan of plans) {
    avatarIds.add(userIdOf(plan.msg));
    for (const seg of plan.segments) if (seg.type === "image" && "url" in seg) imageUrls.add(seg.url);
  }
  const tasks: Array<{ kind: "avatar"; key: string } | { kind: "image"; key: string }> = [
    ...[...avatarIds].map((key) => ({ kind: "avatar" as const, key })),
    ...[...imageUrls].map((key) => ({ kind: "image" as const, key })),
  ];
  const downloadMedia = deps.downloadMedia ?? ((url, maxBytes, s) => downloadQqMediaBytes(url, maxBytes, s));
  const shrinkImage = deps.shrinkImage ?? createDefaultShrinkImage();
  const avatars = new Map<string, string | undefined>();
  const images = new Map<string, string | null>();
  await mapWithConcurrency(tasks, PREFETCH_CONCURRENCY, async (task) => {
    if (task.kind === "avatar") {
      avatars.set(task.key, await deps.loadAvatar(task.key, prefetch).catch(() => undefined));
      return;
    }
    images.set(task.key, await prefetchImage(task.key, downloadMedia, shrinkImage, prefetch));
  });

  // 阶段 3：湿转换
  const messages = plans.map((plan) => assembleMessage(plan, {
    members,
    avatar: avatars.get(userIdOf(plan.msg)),
    images,
  }));
  // 顶栏群名：宿主显式传入优先；否则回退取本次成图消息自带的非空 group_name（get_msg / 历史接口可能带）
  const groupName = resolveGroupName(req.groupName, selected);
  return {
    theme,
    ...(groupName ? { groupName } : {}),
    ...(dateLabelOf(selected) ? { dateLabel: dateLabelOf(selected) } : {}),
    messages,
  };
}

/** 群名是平台外部文本：清洗（空白收敛 / 零宽剔除）并按码点截断 ≤ 64；空串不写。 */
function resolveGroupName(explicit: string | undefined, selected: RawOneBotMessage[]): string | undefined {
  const candidates = explicit !== undefined && explicit.trim() !== "" ? [explicit] : selected.map((m) => strOf(m.group_name).trim()).filter((n) => n !== "");
  for (const raw of candidates) {
    const name = sanitizeExternalText(raw, { maxLen: SCREENSHOT_GROUP_NAME_MAX });
    if (name) return name;
  }
  return undefined;
}

// ─── 切片 ───

interface SelectOptions {
  anchorMessageId?: string;
  excludeMessageId?: string;
  count: number;
}

async function selectMessages(
  onebot: ScreenshotOneBot,
  groupId: string,
  o: SelectOptions,
  signal?: AbortSignal,
): Promise<RawOneBotMessage[]> {
  const anchorId = o.anchorMessageId?.trim();
  if (!anchorId) {
    const recent = await onebot.groupMsgHistory(Number(groupId), { count: Math.min(RECENT_WINDOW, o.count + 5), signal });
    const pool = recent.filter((m) => sameGroupOrUnspecified(m, groupId) && m.message_id !== o.excludeMessageId);
    return pool.slice(-o.count);
  }

  const anchor = await onebot.getMessage(anchorId, signal);
  if (!anchor) throw new ScreenshotFetchError("screenshot_anchor_not_found");
  if (!isSameGroup(anchor, groupId)) throw new ScreenshotFetchError("screenshot_anchor_group_mismatch");
  if (o.count === 1) return [anchor];
  // 有锚点的各分支同样剔除命令自身（excludeMessageId），锚点自身豁免（引用 /截图 命令本身回复的极端情形仍以锚点为准）
  const keep = (m: RawOneBotMessage): boolean =>
    sameGroupOrUnspecified(m, groupId)
    && (o.excludeMessageId === undefined || m.message_id !== o.excludeMessageId || m.message_id === anchor.message_id);

  const recent = (await onebot.groupMsgHistory(Number(groupId), { count: RECENT_WINDOW, signal })).filter(keep);
  const idx = recent.findIndex((m) => m.message_id === anchor.message_id);
  if (idx >= 0) return windowAround(recent, idx, o.count);

  const seq = anchor.message_seq;
  if (seq === undefined || !Number.isFinite(seq)) return [anchor];
  // 协议端默认按 message_seq 往回（更早）拉取；reverseOrder: true 才是从锚点起向后连续取 count 条。
  // 返回不足或协议端不认该参数时，mergeDedup 仍保底包含已校验同群的锚点，windowAround 安全切片。
  const history = (await onebot.groupMsgHistory(Number(groupId), { messageSeq: seq, count: o.count, reverseOrder: true, signal })).filter(keep);
  const merged = mergeDedup(history, anchor);
  return windowAround(merged, merged.findIndex((m) => m.message_id === anchor.message_id), o.count);
}

/** 以 index 处为起点向后取 count 条；向后不足时向前补齐（起点必在内）。 */
function windowAround(list: RawOneBotMessage[], idx: number, count: number): RawOneBotMessage[] {
  const start = Math.max(0, idx);
  const after = list.slice(start, start + count);
  if (after.length >= count) return after;
  const need = count - after.length;
  return [...list.slice(Math.max(0, start - need), start), ...after];
}

/** 锚点严格同群：`group_id` 缺失 / 空 / 不等一律 false。 */
function isSameGroup(msg: RawOneBotMessage, groupId: string): boolean {
  const gid = msg.group_id;
  return gid !== undefined && gid !== null && String(gid) !== "" && String(gid) === groupId;
}

/** 历史消息：接口按群拉取，`group_id` 缺失时信任请求参数，但明确不等于当前群的剔除。 */
function sameGroupOrUnspecified(msg: RawOneBotMessage, groupId: string): boolean {
  const gid = msg.group_id;
  return gid === undefined || gid === null || String(gid) === "" || String(gid) === groupId;
}

/** 按 message_id 去重（优先者胜）后按 `compareMessageChronology` 升序（与 OneBot.groupMsgHistory 同一比较器）。 */
function mergeDedup(history: RawOneBotMessage[], anchor: RawOneBotMessage): RawOneBotMessage[] {
  const byId = new Map<string, RawOneBotMessage>();
  byId.set(anchor.message_id, anchor);
  for (const m of history) if (!byId.has(m.message_id)) byId.set(m.message_id, m);
  return [...byId.values()].sort(compareMessageChronology);
}

// ─── 引用水合（最多 1 层，仅单条锚点模式） ───

async function hydrateReply(
  onebot: ScreenshotOneBot,
  replyId: string,
  groupId: string,
  members: Map<string, GroupMemberRecord>,
  signal?: AbortSignal,
): Promise<ReplyPlan> {
  let quoted: RawOneBotMessage | null = null;
  try {
    quoted = await onebot.getMessage(replyId, signal);
  } catch {
    return REPLY_PLACEHOLDER;
  }
  // 被引用消息同样严格同群：缺 group_id 或跨群绝不把内容带进本群截图
  if (!quoted || !isSameGroup(quoted, groupId)) return REPLY_PLACEHOLDER;
  return replyPlanOf(quoted, members);
}

/** 引用预览：文本 + 被引用者名片 + 时间（毫秒）+ 首图直链（只记录，不触发额外下载）。 */
function replyPlanOf(quoted: RawOneBotMessage, members: Map<string, GroupMemberRecord>): ReplyPlan {
  const text = previewOf(quoted);
  const senderName = displayCardOf(quoted, members);
  const time = Math.floor(numOf(quoted.time) * 1000);
  const quotedImageUrl = firstImageUrlOf(quoted);
  return {
    type: "reply",
    text,
    ...(senderName ? { senderName } : {}),
    ...(time > 0 ? { time } : {}),
    ...(quotedImageUrl ? { quotedImageUrl } : {}),
  };
}

/** 被引用消息的单行预览：纯文本拼接；无文本则按首个非 reply 段类型给占位。 */
function previewOf(msg: RawOneBotMessage): string {
  const segs = segmentsOf(msg);
  const text = segs.filter((s) => s.type === "text").map((s) => strOf(s.data?.["text"])).join("").replace(/\s+/g, " ").trim();
  if (text) return clip(text, REPLY_PREVIEW_MAX_CHARS);
  const first = segs.find((s) => s.type !== "reply");
  if (!first) return "[消息]";
  if (first.type === "face") return clip(formatQqFace(strOf(first.data?.["id"])), REPLY_PREVIEW_MAX_CHARS);
  return PLACEHOLDER_BY_TYPE[first.type] ?? "[消息]";
}

const PLACEHOLDER_BY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  image: "[图片]",
  record: "[语音]",
  video: "[视频]",
  json: "[卡片]",
  file: "[文件]",
  forward: "[转发]",
  node: "[转发]",
  mface: "[商城表情]",
});

const IMAGE_PLACEHOLDER: RenderSegment = Object.freeze({ type: "text", text: "[图片]" }) as RenderSegment;
const REPLY_PLACEHOLDER: ReplyPlan = Object.freeze({ type: "reply", text: "[引用消息]" });

// ─── 段转换 ───

function segmentsOf(msg: RawOneBotMessage): OneBotSegment[] {
  if (typeof msg.message === "string") return parseCqSegments(msg.message);
  if (Array.isArray(msg.message)) {
    return msg.message.filter((s) => Boolean(s) && typeof s === "object" && typeof s.type === "string");
  }
  return [];
}

function planSegments(msg: RawOneBotMessage, ctx: PlanContext): PlannedSegment[] {
  const out: PlannedSegment[] = [];
  let imageCount = 0;
  // 文本段不做无条件 trim（@ 两侧空格、换行与代码块缩进对截图有信息量）：空串直接跳过，相邻原始文本段合并，
  // 但图片占位 [图片] 独立成段，不与后续正文粘成一句；整条消息没有任何非文本段且全是空白时在收尾判空。
  const pushText = (raw: string): void => {
    if (raw.length === 0) return;
    const text = clip(raw, TEXT_MAX_CHARS);
    const last = out.at(-1);
    if (last && last.type === "text" && last !== IMAGE_PLACEHOLDER) {
      const merged = `${last.text}${text}`;
      if (merged.length <= TEXT_MAX_CHARS) {
        out[out.length - 1] = { type: "text", text: merged };
        return;
      }
    }
    out.push({ type: "text", text });
  };

  for (const seg of segmentsOf(msg)) {
    const data = seg.data ?? {};
    switch (seg.type) {
      case "text":
        pushText(strOf(data["text"]));
        break;
      case "at": {
        const qq = clip(strOf(data["qq"]).trim(), 32);
        if (!qq) break;
        out.push({ type: "at", qq, name: atNameOf(qq, data, ctx.members) });
        break;
      }
      case "face": {
        const id = clip(strOf(data["id"]).trim(), 20);
        if (!id) break;
        out.push({ type: "face", id, label: clip(formatQqFace(id), 32) });
        break;
      }
      case "mface":
        out.push({ type: "mface", label: clip(strOf(data["summary"]).trim() || "[商城表情]", 32) });
        break;
      case "image": {
        const url = imageUrlOf(data);
        if (url && imageCount < MAX_IMAGES_PER_MESSAGE) {
          imageCount += 1;
          out.push({ type: "image", url });
        } else {
          out.push(IMAGE_PLACEHOLDER);
        }
        break;
      }
      case "reply": {
        // 部分协议端在 reply 段自带被引用文本（text / name），优先直接用，免去一次 get_msg
        const inlineText = strOf(data["text"]).trim();
        if (inlineText) {
          const name = clip(strOf(data["name"] ?? data["senderNick"]).trim(), 128);
          out.push({ type: "reply", text: clip(inlineText, REPLY_PREVIEW_MAX_CHARS), ...(name ? { senderName: name } : {}) });
          break;
        }
        const id = strOf(data["id"]);
        // 单条锚点模式：OneBot 已水合的引用优先；其余从本次消息池本地水合（零额外 RPC），池外 / 跨群回占位
        out.push((id && ctx.replies.get(id)) || (id ? hydrateReplyFromPool(id, ctx) : undefined) || REPLY_PLACEHOLDER);
        break;
      }
      case "record": {
        // 语音消息的 duration 在 OneBot 消息顶层（不在 record 段内）；RawOneBotMessage 对未知字段只透传不声明
        const rawDuration = data["duration"] ?? (msg as unknown as Record<string, unknown>)["duration"];
        out.push({ type: "record", duration: clampNonNegative(numOf(rawDuration), 3600) });
        break;
      }
      case "video": {
        const summary = clip(strOf(data["summary"] ?? data["name"]).trim(), 64);
        out.push({ type: "video", ...(summary ? { summary } : {}) });
        break;
      }
      case "json": {
        const summary = clip(jsonSummaryOf(data), 64);
        out.push({ type: "json", ...(summary ? { summary } : {}) });
        break;
      }
      case "file": {
        const summary = clip(strOf(data["name"]).trim(), 64);
        out.push({ type: "file", ...(summary ? { summary } : {}) });
        break;
      }
      case "forward":
      case "node": {
        const summary = clip(strOf(data["name"]).trim(), 64);
        out.push({ type: "node", ...(summary ? { summary } : {}) });
        break;
      }
      case "location":
        pushText("[位置]");
        break;
      case "music":
      case "music_custom":
        pushText("[音乐分享]");
        break;
      case "contact":
        pushText("[联系人]");
        break;
      case "share":
        pushText("[链接]");
        break;
      default:
        break;
    }
  }
  // 判空：整条消息没有任何非文本段且所有文本段都是空白 → [空消息]（渲染端要求 segments 非空）
  const hasNonText = out.some((seg) => seg.type !== "text" || seg === IMAGE_PLACEHOLDER);
  const blankTextOnly = !hasNonText && out.every((seg) => seg.type === "text" && seg.text.trim() === "");
  if (out.length === 0 || blankTextOnly) {
    out.length = 0;
    out.push({ type: "text", text: "[空消息]" });
  }
  return out;
}

/** 从本次消息池本地水合引用预览（被引用消息必须同群或未声明群号；明确属于其它群的绝不外泄）。 */
function hydrateReplyFromPool(id: string, ctx: PlanContext): ReplyPlan | undefined {
  const quoted = ctx.pool.get(id);
  if (!quoted || !sameGroupOrUnspecified(quoted, ctx.groupId)) return undefined;
  return replyPlanOf(quoted, ctx.members);
}

/** 被引用消息的首个可下载附图直链（只认 http(s) 绝对 URL，与附图段同一口径）。 */
function firstImageUrlOf(msg: RawOneBotMessage): string | undefined {
  for (const seg of segmentsOf(msg)) {
    if (seg.type !== "image") continue;
    const url = imageUrlOf(seg.data ?? {});
    if (url) return url;
  }
  return undefined;
}

function atNameOf(qq: string, data: Record<string, unknown>, members: Map<string, GroupMemberRecord>): string {
  if (qq === "all") return "全体成员";
  const inline = strOf(data["name"] ?? data["text"]).replace(/^@+/, "").trim();
  if (inline) return clip(inline, 128);
  const member = members.get(qq);
  return clip(member?.card || member?.nickname || qq, 128);
}

/** 附图直链：只认 http(s) 绝对 URL（白名单与 SSRF 校验在下载内核）；file:// / base64 / 相对路径一律不下载。 */
function imageUrlOf(data: Record<string, unknown>): string | undefined {
  const url = strOf(data["url"]).trim();
  return /^https?:\/\/\S+$/i.test(url) ? url : undefined;
}

/** 小程序 / 卡片 json 段的一行标题：只取几个已知标题字段，解析失败返回空串。 */
function jsonSummaryOf(data: Record<string, unknown>): string {
  const raw = data["data"];
  if (typeof raw !== "string" || raw.length > 64 * 1024) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object") return "";
  const root = parsed as Record<string, unknown>;
  const meta = root["meta"];
  const detail = meta && typeof meta === "object" ? (meta as Record<string, unknown>)["detail_1"] : undefined;
  if (detail && typeof detail === "object") {
    const d = detail as Record<string, unknown>;
    const news = d["news"];
    if (news && typeof news === "object") {
      const text = (news as Record<string, unknown>)["text"];
      if (Array.isArray(text) && typeof text[0] === "string" && text[0]) return text[0];
    }
    const desc = d["desc"];
    if (typeof desc === "string" && desc.trim()) return desc.trim();
    const title = d["title"];
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  for (const key of ["prompt", "title", "news"]) {
    const v = root[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

// ─── 组装 ───

interface AssembleContext {
  members: Map<string, GroupMemberRecord>;
  avatar: string | undefined;
  images: Map<string, string | null>;
}

function assembleMessage(plan: MessagePlan, ctx: AssembleContext): RenderMessage {
  const { msg } = plan;
  const userId = userIdOf(msg);
  const member = ctx.members.get(userId);
  const sender = msg.sender;
  const card = strOf(sender?.card).trim() || member?.card || "";
  const title = member?.title ?? "";
  const level = Number.parseInt(member?.level ?? "", 10);
  const segments = plan.segments.map((seg): RenderSegment => {
    if (seg.type === "reply") return assembleReply(seg, ctx.images);
    if (seg.type !== "image" || !("url" in seg)) return seg;
    const dataUrl = ctx.images.get(seg.url);
    return dataUrl ? { type: "image", dataUrl } : IMAGE_PLACEHOLDER;
  });
  const likes = Array.isArray(msg.emoji_likes_list) ? msg.emoji_likes_list : [];
  // 先过滤再截断：空表情（渲染端 requireString 非空，混入即整包 400）与 count ≤ 0 的无效条目不得占用名额
  const emojiLikes = likes
    .map((like) => ({
      emojiId: clip(formatEmojiLike(like.emoji_id, like.emoji_type), 32),
      count: clampNonNegative(numOf(like.count), 10_000),
    }))
    .filter((like) => like.emojiId !== "" && like.count > 0)
    .slice(0, EMOJI_LIKES_MAX);
  const avatarDataUrl = ctx.avatar && DATA_URL_OK.test(ctx.avatar) ? ctx.avatar : undefined;
  return {
    messageId: clip(msg.message_id, 64) || "0",
    userId: clip(userId, 32) || "0",
    senderName: clip(strOf(sender?.nickname).trim() || member?.nickname || userId, 128) || "0",
    ...(card ? { senderCard: clip(card, 128) } : {}),
    ...(title ? { senderTitle: clip(title, 64) } : {}),
    senderRole: senderRoleOf(sender?.role) ?? senderRoleOf(member?.role) ?? "member",
    ...(Number.isFinite(level) ? { senderLevel: Math.min(100, Math.max(0, level)) } : {}),
    time: Math.max(0, Math.floor(numOf(msg.time) * 1000)),
    ...(avatarDataUrl ? { avatarDataUrl } : {}),
    segments,
    ...(emojiLikes.length > 0 ? { emojiLikes } : {}),
  };
}

const DATA_URL_OK = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

/** 湿转换 reply 段：首图已在同窗预取成功则复用为缩略图；内部 `quotedImageUrl` 不进 payload。 */
function assembleReply(seg: ReplyPlan, images: Map<string, string | null>): Extract<RenderSegment, { type: "reply" }> {
  const imageDataUrl = seg.quotedImageUrl ? images.get(seg.quotedImageUrl) ?? undefined : undefined;
  return {
    type: "reply",
    text: seg.text,
    ...(seg.senderName !== undefined ? { senderName: seg.senderName } : {}),
    ...(seg.time !== undefined ? { time: seg.time } : {}),
    ...(imageDataUrl ? { imageDataUrl } : {}),
  };
}

function senderRoleOf(role: unknown): "owner" | "admin" | "member" | undefined {
  return role === "owner" || role === "admin" || role === "member" ? role : undefined;
}

function userIdOf(msg: RawOneBotMessage): string {
  return strOf(msg.user_id).trim() || strOf(msg.sender?.user_id).trim();
}

function displayCardOf(msg: RawOneBotMessage, members: Map<string, GroupMemberRecord>): string {
  const userId = userIdOf(msg);
  const member = members.get(userId);
  return clip(strOf(msg.sender?.card).trim() || member?.card || msg.sender?.nickname || member?.nickname || userId, 128);
}

function dateLabelOf(list: RawOneBotMessage[]): string {
  const stamps = list.map((m) => numOf(m.time) * 1000).filter((t) => t > 0);
  if (stamps.length === 0) return "";
  const fmt = (ms: number): string => {
    const d = new Date(ms);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const first = fmt(Math.min(...stamps));
  const last = fmt(Math.max(...stamps));
  return first === last ? first : `${first} ~ ${last}`;
}

// ─── 预取 ───

async function prefetchImage(
  url: string,
  downloadMedia: MediaDownloader,
  shrinkImage: ImageShrinker,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const raw = await downloadMedia(url, QQ_IMAGE_MAX_BYTES, signal);
    if (raw.byteLength === 0) return null;
    const shrunk = await shrinkImage(raw, signal);
    if (!shrunk || shrunk.byteLength === 0) return null;
    return `data:image/jpeg;base64,${Buffer.from(shrunk.buffer, shrunk.byteOffset, shrunk.byteLength).toString("base64")}`;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

// ─── 小工具 ───

function strOf(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  return "";
}

function numOf(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * 按 Unicode 码点安全截断（绝不切断代理对：Emoji / 生僻字不会被劈成半个），同时保证 UTF-16 长度 ≤ max——
 * 渲染端 `requireString` 按 `.length` 校验，只按码点数放行会让全 Emoji 文本超限而整包 400。
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  let units = 0;
  for (const ch of text) {
    const len = ch.length;
    if (units + len > max) break;
    out += ch;
    units += len;
  }
  return out;
}

function clampNonNegative(n: number, max: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, Math.round(n));
}
