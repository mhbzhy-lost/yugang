/** 可导入的轮级输入拼装入口：index.ts 与权威模板机械测试共用，无副作用。 */
import { renderPromptMessage, requireMessage } from "../prompt/index.ts";
import { hasBiliVideoLink, hasOtherExternalHttpLink } from "../external/video-links.ts";
import type { IncomingMessage } from "./onebot.ts";
import {
  renderForwardAttachment,
  renderMessageList,
  renderQuotedOriginal,
  type ForwardAttachment,
  type MessageTable,
  type ModelMessage,
  type QuotedMessage,
  type SameAsSentMeta,
} from "./model-input.ts";

export interface OpenMessage {
  messageId?: number | string;
  /** 发送者 id：QQ 为协议原样的 number，跨平台为 string（渲染时 String() 化）。 */
  userId: string | number;
  nickname: string;
  text: string;
  /** 这一条在回复谁（渲染 `回复了消息 N` / `回复了你之前的消息（消息id N）`）；批内与 injection 共用，缺省空。 */
  replyIds?: readonly string[];
  /** 被引消息的结构化原文（列表后附 `引用原文…`）；批内与 injection 共用，缺省无。 */
  quoted?: QuotedMessage;
  /** 这条 @ 的其他人（不含 @鱼/@全体）：渲染 `对X说（不是对你说的）`。 */
  mentionTargets?: readonly string[];
  /** 发言人在本群的管理身份 / 专属头衔：渲染 `群主` / `管理员` / `头衔：…`（injection 与 shard 共用）。 */
  senderRole?: "owner" | "admin" | "member";
  senderTitle?: string;
  /** 消息实际发送时间戳（毫秒）：距本轮 referenceNow >= 15 分钟时按需渲染 `发送于…`。 */
  at?: number;
}

/** 批内引用原文附加段：把各条 quoted 用 @ 轮同款渲染器渲染成 `引用原文…` 行，按 id 去重；
 *  inline 开启时传编号表（vision==main 时引用图同样走 base64 直读，不再留给 look 转述），
 *  关闭时缺省——被引图保留 inbound 路径交给 look。 */
export function renderOpenQuotedText(
  items: readonly OpenMessage[],
  messages: MessageTable,
  imageNumbers?: ReadonlyMap<string, number>,
  gifFrames?: ReadonlyMap<string, number>,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
  ocrTexts?: ReadonlyMap<string, { readonly text: string; readonly truncated: boolean }>,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    if (!item.quoted) continue;
    const id = String(item.quoted.id);
    if (seen.has(id)) continue;
    seen.add(id);
    lines.push(renderQuotedOriginal(item.quoted, messages, imageNumbers, gifFrames, sameSentByRef, ocrTexts));
  }
  return lines.join("\n");
}

/** 信封里最多收录的被引用消息条数。 */
const ROUND_QUOTED_TEXT_MAX = 3;

/** 本轮被引用消息原话（`<昵称>: <正文>` 逐行，按被引 id 去重，最多 3 条）：派单宿主上下文信封来源，文本本身不经此处清洗（信封层统一处理）。 */
export function quotedTextOfRound(
  items: readonly Pick<OpenMessage, "quoted">[],
  messages: MessageTable,
): string | undefined {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    const quoted = item.quoted;
    if (!quoted || typeof quoted.text !== "string" || quoted.text.trim().length === 0) continue;
    const id = String(quoted.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const who = String(quoted.nickname || quoted.userId || "").trim() || requireMessage(messages, "speaker_fallback_name");
    lines.push(`${who}: ${quoted.text.trim()}`);
    if (lines.length >= ROUND_QUOTED_TEXT_MAX) break;
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** 背景记账只留合集短标记，展开内容不进入背景。 */
export function backgroundTextOf(msg: IncomingMessage, messages: MessageTable): string {
  const marker = requireMessage(messages, "forward_collapsed");
  if (msg.forward !== undefined || (msg.forwardIds?.length ?? 0) > 0) return marker;
  if (!/\[转发合集 \d+ 条\]/.test(msg.text)) return msg.text;
  return marker;
}

/** injection 与 shard 共用同一标准群消息列表；调用方保证 items 已是真实接收顺序。 */
export function renderOpenMessageList(
  items: readonly OpenMessage[],
  messages: MessageTable,
  masterOf: (userId: string | number) => boolean,
  watchedOf: (userId: string | number) => boolean,
  options?: { referenceNow?: number; brainIdentity?: string },
): string {
  const models: ModelMessage[] = items.map((item) => ({
    ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
    userId: String(item.userId),
    nickname: item.nickname,
    text: item.text,
    mentionsBot: false,
    replyIds: item.replyIds ?? [],
    master: masterOf(item.userId),
    watched: watchedOf(item.userId),
    ...(item.mentionTargets !== undefined ? { mentionTargets: item.mentionTargets } : {}),
    ...(item.senderRole !== undefined ? { senderRole: item.senderRole } : {}),
    ...(item.senderTitle !== undefined ? { senderTitle: item.senderTitle } : {}),
    // quoted 只用于「这句话在回谁」的动词判断（引用原文由 renderOpenQuotedText 在列表后另渲染）：
    // 行内不重复输出被引内容，只借 nickname / fromSelf 判断这句话是不是在回鱼
    ...(item.quoted !== undefined ? { quoted: item.quoted } : {}),
    ...(item.at !== undefined ? { at: item.at } : {}),
  }));
  return renderMessageList(models, messages, "group", options);
}

/**
 * 主动交流机会模板（2026-12-24）：`{{topic}}` 为宿主掷门选定的参考方向（VIDEO_TOPICS 之一），经 renderTemplate
 * 严格替换（缺变量抛错）；指定 `mode` 时只出对应出口（text=say_words / voice=say_voice）。
 * 时间与人格前缀由 finalizeRoundText 拼上（round_browse_prefix）。
 */
export function renderBrowseOpportunity(messages: MessageTable, topic: string, mode?: "text" | "voice"): string {
  return renderPromptMessage(messages, mode === "voice" ? "ctx_browse_active_line_voice" : "ctx_browse_active_line", { topic });
}

/** answer 列表后的附加段统一顺序：最近合集 → 压缩图标签（已下线）→ 热梗参考 → 相关记忆（看图提示统一走 finalizeRoundText 的参考信息列表）。 */
export function assembleRoundContent(
  base: string,
  options: {
    recentForward?: ForwardAttachment;
    tags?: readonly string[];
    /** 宿主热梗预匹配尾段（单行，已含 `热梗参考：` 前缀）；空或不传不插段。 */
    slangHint?: string;
    /** 宿主轮内动态记忆召回尾段（fish.recallMemoryHint，单行，已含 `相关记忆：` 前缀）；空或不传不插段。 */
    memoryHint?: string;
  },
  messages: MessageTable,
): string {
  const sections = [base];
  if (options.recentForward) sections.push(renderForwardAttachment(options.recentForward, messages));
  if ((options.tags?.length ?? 0) > 0) sections.push((options.tags ?? []).join("\n"));
  if (options.slangHint && options.slangHint.length > 0) sections.push(options.slangHint);
  if (options.memoryHint && options.memoryHint.length > 0) sections.push(options.memoryHint);
  return sections.filter((section) => section.length > 0).join("\n\n");
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

/** 将时间戳格式化为本地「YYYY-MM-DD 周X HH:mm」（跟随进程 TZ=Asia/Shanghai，与 localDay() 同口径）。 */
export function formatLocalRoundTime(at: number = Date.now()): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${WEEKDAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 为每轮 user 输入头部附加本地时间锚点（独立辅助入口；生产三端统一走 finalizeRoundText 的头部行）。 */
export function prependRoundTimeHint(
  content: string,
  messages: MessageTable,
  at: number = Date.now(),
): string {
  const hint = renderPromptMessage(messages, "round_time_hint", { time: formatLocalRoundTime(at) });
  if (!content) return hint;
  if (content.startsWith(hint)) return content;
  return `${hint}\n${content}`;
}

/** 尾部 `参考信息：` 列表里的条目前缀。 */
const REFERENCE_BULLET_PREFIX = "- ";

/** 历史兼容锚点（旧格式宿主段落，非当前文案表内容）。 */
const LEGACY_INLINE_IMAGE_HINT_OPEN = "[图片提示]";

/** 从文案首个全角冒号前动态派生行首前缀（去重判定用，不硬写双份前缀）。 */
function hintPrefixOf(messages: MessageTable, key: string): string {
  const text = requireMessage(messages, key);
  const colon = text.indexOf("：");
  return colon > 0 ? text.slice(0, colon + 1) : text;
}

/** 身份锚点用的人格名：空或「默认」时回落 `persona_current_fallback`。 */
function personaLabelOf(persona: string, messages: MessageTable): string {
  return !persona || persona === "默认" ? requireMessage(messages, "persona_current_fallback") : persona;
}

/** 主动交流拍的静态前缀（模板 `{{topic}}` 之前的部分）：finalizeRoundText 据此识别 browse 正文并补时间 / 人格前缀。 */
function browseStaticPrefix(messages: MessageTable): string {
  const tpl = requireMessage(messages, "ctx_browse_active_line");
  const idx = tpl.indexOf("{{topic}}");
  return idx > 0 ? tpl.slice(0, idx) : tpl;
}

/** 定位 `参考信息：` 头部行与其后的条目行区间。 */
function referenceBlockRange(
  lines: readonly string[],
  messages: MessageTable,
): { headerIndex: number; bullets: string[]; endIndex: number } | undefined {
  const header = requireMessage(messages, "round_reference_header");
  const headerIndex = lines.findIndex((line) => line.trim() === header);
  if (headerIndex < 0) return undefined;
  const bullets: string[] = [];
  let endIndex = headerIndex + 1;
  for (; endIndex < lines.length; endIndex += 1) {
    const trimmed = lines[endIndex]!.trim();
    if (!trimmed.startsWith(REFERENCE_BULLET_PREFIX)) break;
    bullets.push(trimmed.slice(REFERENCE_BULLET_PREFIX.length).trim());
  }
  return { headerIndex, bullets, endIndex };
}

/** 读取既有 `参考信息：` 列表里的条目（没有头部则返回空数组）。 */
function referenceBullets(content: string, messages: MessageTable): string[] {
  return referenceBlockRange(content.split("\n"), messages)?.bullets ?? [];
}

/** 重建 `参考信息：` 块（条目全空时连头部一起移除），其余文本原样保留。 */
function rebuildReferenceBlock(
  lines: readonly string[],
  messages: MessageTable,
  range: { headerIndex: number; endIndex: number },
  bullets: readonly string[],
): string {
  const header = requireMessage(messages, "round_reference_header");
  const head = lines.slice(0, range.headerIndex);
  const rest = lines.slice(range.endIndex);
  const block = bullets.length > 0
    ? [header, ...bullets.map((bullet) => `${REFERENCE_BULLET_PREFIX}${bullet}`)]
    : [];
  return [...head, ...block, ...rest].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** 往既有文本追加（或合并进唯一 `参考信息：` 列表）若干条宿主提示；已有同文条目不重复。 */
function appendReferenceBullets(content: string, newBullets: readonly string[], messages: MessageTable): string {
  const clean = newBullets
    .flatMap((item) => item.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (clean.length === 0) return content;
  const lines = content.split("\n");
  const range = referenceBlockRange(lines, messages);
  if (!range) {
    const header = requireMessage(messages, "round_reference_header");
    return `${content.trimEnd()}\n\n${header}\n${clean.map((bullet) => `${REFERENCE_BULLET_PREFIX}${bullet}`).join("\n")}`;
  }
  const merged = [...range.bullets];
  for (const bullet of clean) if (!merged.includes(bullet)) merged.push(bullet);
  return rebuildReferenceBlock(lines, messages, range, merged);
}

export interface ConditionalRoundHintOptions {
  messages: MessageTable;
  /** 宿主显式布尔值优先：显式传 false 时绝不回退扫描不可信正文，防群友手打字面量伪触发。 */
  hasInlineImages?: boolean;
  /** 宿主显式布尔值优先（来自已授权 videoRefs）；显式传 false 时绝不回退扫描不可信正文。 */
  hasVideoAttachments?: boolean;
  /** 本轮有需经 look 才能看的非内联图（宿主事实，缺省 false，绝不扫描正文）。 */
  hasLookImages?: boolean;
  /** 本轮含 B 站视频链接（b23.tv 短链 / BV 链接；宿主事实，缺省 false，绝不扫描正文）。 */
  hasBiliVideoLinks?: boolean;
  /** B 站链接旁有群友评论/吐槽（同语境；宿主事实，缺省 false，绝不扫描正文）。 */
  hasVideoCommentary?: boolean;
  /** 本轮含非 B 站外部链接（宿主事实，缺省 false，绝不扫描正文）。 */
  hasOtherExternalLinks?: boolean;
}

const UNTRUSTED_CHAT_OPEN_RE = /^<(untrusted_(?:group|private)_chat)(?:\s+id="([^"]*)")?\s*>$/;

interface ChatBounds { start: number; end: number; tag?: "untrusted_group_chat" | "untrusted_private_chat"; existingId?: string }

/** 定位外部消息分隔线边界：优先 `---` 成对分隔线，兼容历史 `<untrusted_*_chat>` 围栏。 */
function findChatBounds(lines: readonly string[], messages: MessageTable): ChatBounds | undefined {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.trim().match(UNTRUSTED_CHAT_OPEN_RE);
    if (!m) continue;
    const tag = m[1] as "untrusted_group_chat" | "untrusted_private_chat";
    const closeTag = `</${tag}>`;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === closeTag) return { start: i, end: j, tag, ...(m[2] ? { existingId: m[2] } : {}) };
    }
  }
  const startMarker = requireMessage(messages, "message_list_start");
  const endMarker = requireMessage(messages, "message_list_end");
  const start = lines.findIndex((line) => line.trim() === startMarker);
  const end = start >= 0 ? lines.findIndex((line, index) => index > start && line.trim() === endMarker) : -1;
  return start >= 0 && end > start ? { start, end } : undefined;
}

/** 取消息列表闭合边界之后的附加尾段；无消息列表边界时返回空串，避免扫描非信任正文。 */
function tailAfterMessageList(content: string, messages: MessageTable): string {
  const lines = content.split("\n");
  const bounds = findChatBounds(lines, messages);
  if (!bounds) return "";
  return lines.slice(bounds.end + 1).join("\n");
}

/** 宿主参考信息尾段起点（表情包建议 / 热梗参考 / 相关记忆），兼容旧方括号前缀。 */
const HOST_TAIL_START_RE =
  /^(?:手头有贴题的表情包|热梗参考|相关记忆|\[手头备选表情包|\[热梗参考\]|\[记忆参考\]|参考信息|<system-reminder)/;

/**
 * 吸收闭合分隔线之后的尾段：除宿主参考段（表情包建议 / 热梗参考 / 相关记忆 / 参考信息）之外，
 * 引用原文、转发合集及其子消息、OCR 附件等一律并入分隔线内（宁可多包，不可漏包）。
 */
function absorbUntrustedTail(lines: readonly string[]): { untrusted: string[]; trusted: string[] } {
  const untrusted: string[] = [];
  let i = 0;
  for (; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length > 0 && HOST_TAIL_START_RE.test(trimmed)) break;
    untrusted.push(lines[i]!);
  }
  while (untrusted.length > 0 && untrusted[untrusted.length - 1]!.trim().length === 0) untrusted.pop();
  return { untrusted, trusted: lines.slice(i) };
}

/** 收集本轮条件性媒体/附件护栏条目（供 appendConditionalRoundHints 与 finalizeRoundText 共用）。 */
function collectConditionalRoundHintLines(
  content: string,
  options: ConditionalRoundHintOptions,
  existing: readonly string[],
): string[] {
  const hints: string[] = [];
  const messages = options.messages;
  const hasPrefix = (prefix: string): boolean => existing.some((line) => line.startsWith(prefix));
  const hasExact = (line: string): boolean => existing.includes(line);
  const tail = tailAfterMessageList(content, messages);

  const hasInlineImage =
    options.hasInlineImages !== undefined
      ? options.hasInlineImages
      : /（图片\d+，见末尾附图）/.test(content);
  if (hasInlineImage) {
    const hint = requireMessage(messages, "round_inline_image_hint");
    if (hint && !hasExact(hint)) hints.push(hint);
  }
  // 内联图与非内联图可同时存在：两条各判各的
  if (options.hasLookImages === true) {
    const hint = requireMessage(messages, "image_look_hint");
    if (hint && !hasExact(hint)) hints.push(hint);
  }

  if (options.hasOtherExternalLinks === true && !hasPrefix(hintPrefixOf(messages, "round_external_link_hint"))) {
    const hint = requireMessage(messages, "round_external_link_hint");
    if (hint) hints.push(hint);
  }

  const hasExpandedForward = tail.length > 0 && /(?:^|\n)第\d+条 /.test(tail);
  if (hasExpandedForward && !hasPrefix(hintPrefixOf(messages, "round_forward_attachment_hint"))) {
    const hint = requireMessage(messages, "round_forward_attachment_hint");
    if (hint) hints.push(hint);
  }

  return hints;
}

/**
 * 条件性按轮媒体/附件提示（独立辅助入口，供单测复用；生产三端统一走 finalizeRoundText）。
 */
export function appendConditionalRoundHints(
  content: string,
  options: ConditionalRoundHintOptions,
): string {
  if (!content) return content;
  const hints = collectConditionalRoundHintLines(content, options, referenceBullets(content, options.messages));
  if (hints.length === 0) return content;
  return appendReferenceBullets(content, hints, options.messages);
}

/**
 * 多模态主模型轮内降级纯文本兜底时，同步改写文本中的宿主图片提示：
 * 只操作 `参考信息：` 列表里的内联图片条目与历史旧 `[图片提示]` 段落（原位换成 `image_look_hint`，
 * 没有参考信息列表则新建一个），绝不碰 `kind="style"` 动态块。幂等。
 */
export function rewriteInlineHintToLookFallback(content: string, messages: MessageTable): string {
  const lookHint = requireMessage(messages, "image_look_hint");
  const inlineHint = requireMessage(messages, "round_inline_image_hint");
  const withoutLegacy = content
    .split(/\n\s*\n/)
    .filter((part) => !part.trim().startsWith(LEGACY_INLINE_IMAGE_HINT_OPEN))
    .join("\n\n");
  const lines = withoutLegacy.split("\n");
  const range = referenceBlockRange(lines, messages);
  if (!range) return appendReferenceBullets(withoutLegacy, [lookHint], messages);
  const next: string[] = [];
  let placed = range.bullets.includes(lookHint);
  for (const bullet of range.bullets) {
    if (bullet !== inlineHint) {
      next.push(bullet);
      continue;
    }
    if (!placed) {
      next.push(lookHint);
      placed = true;
    }
  }
  if (!placed) next.push(lookHint);
  return rebuildReferenceBlock(lines, messages, range, next);
}

/**
 * 全页剥图清理历史已结算轮次的 user 消息时，仅移除 `参考信息：` 列表里的内联图片条目
 * （`image_look_hint` 不删）与旧格式 `[图片提示]` 段落，绝不触碰 `kind="style"` 块。
 */
export function stripInlineImageHintOnly(content: string, messages: MessageTable): string {
  const inlineHint = requireMessage(messages, "round_inline_image_hint");
  const withoutLegacy = content
    .split(/\n\s*\n/)
    .filter((part) => !part.trim().startsWith(LEGACY_INLINE_IMAGE_HINT_OPEN))
    .join("\n\n");
  const lines = withoutLegacy.split("\n");
  const range = referenceBlockRange(lines, messages);
  if (!range) return withoutLegacy;
  return rebuildReferenceBlock(
    lines,
    messages,
    range,
    range.bullets.filter((bullet) => bullet !== inlineHint),
  );
}

/** detectRoundVideoContext 的输入条目：宿主从结构化消息抽出的最小事实（不解析渲染后的正文）。 */
export interface RoundVideoContextItem {
  /** 发送者 id：QQ 为 number、跨平台为 string，按 String() 比较。 */
  readonly userId: string | number;
  /** 渲染进列表的正文（含视频 / 图片占位与 B 站分享文案）。 */
  readonly text: string;
  /** 已授权的群视频附件 ref；非空即视为视频。 */
  readonly videoRefs?: readonly string[];
  /** 被引消息：正文里的 B 站链接与被引的群视频附件都计入（引用视频 + 本条评论算同语境）。 */
  readonly quoted?: {
    readonly text?: string;
    readonly videos?: readonly { readonly ref: string }[];
  };
}

export interface RoundVideoContext {
  /** 本轮含 QQ 群视频附件（含被引消息里的群视频）。 */
  readonly hasQqVideos: boolean;
  /** 本轮含 B 站视频链接（b23.tv 短链 / BV 链接，含被引正文）。 */
  readonly hasBiliLinks: boolean;
  /** 视频旁有群友评论/吐槽：单条含评论、紧邻同人或显式引用视频 + 评论。 */
  readonly hasSameSenderCommentary: boolean;
  /** 本轮含非 B 站视频的严格 http(s) 外链。 */
  readonly hasOtherExternalLinks: boolean;
}

/**
 * 正文去掉「视频 / 图片占位、B 站卡片、标准分享标题壳、URL、纯 @ 提及、空白与标点」后是否还剩真人评论。
 * 分享壳（【标题-哔哩哔哩】 + 链接 / [B站视频卡片] … 链接）剥完为空 → 不算评论。
 */
export function hasCommentaryText(text: string): boolean {
  return (
    text
      // QQ 群视频附件占位
      .replace(/\[视频 qqvideo:[^\]]*\]/g, "")
      // 图片占位（原始入站 `[图片 inbound/…]` 与渲染后的自然语言描述）
      .replace(/\[图片[^\]]*\]/g, "")
      .replace(/（图片\d+，见末尾附图[^）]*）/g, "")
      .replace(/（发了一张图片[^）]*）/g, "")
      // 宿主机械占位：裸 @ 占位（onebot-parse）与转发合集折叠 / 条数
      .replace(/（被\s*@\s*了一下，没说话）/g, "")
      .replace(/\[转发合集(?:（内容略）|\s+\d+\s*条)?\]/g, "")
      .replace(/（转发了一个合集[^）]*）/g, "")
      // 渲染后的 B 站卡片（card_bilibili：[B站视频卡片] {desc} {url}）：描述可能多行，整段到链接末尾
      .replace(/\[B站视频卡片\][\s\S]*?https?:\/\/[^\s<>"')\]\u0080-\uFFFF]+/gi, "")
      // 标准 B 站分享前缀「【标题-哔哩哔哩】」（标题内可再嵌【…】，如【【原神】演示-哔哩哔哩】）
      .replace(/【[^\r\n]{1,160}-哔哩哔哩】/g, "")
      // 紧贴链接之前的「【标题】」壳（无 -哔哩哔哩 后缀的变体；标题内可再嵌【…】）
      .replace(/【[^\r\n]{1,160}】(?=\s*https?:\/\/)/gi, "")
      // URL：以 ASCII 为界，紧贴的中文 / 省略号 / 全角符号不属于链接（与 video-links.ts 同一边界）
      .replace(/https?:\/\/[^\s<>"')\]\u0080-\uFFFF]+/gi, "")
      // 纯 @ 提及（@名字 / @全体成员 / @name(12345)）
      .replace(/@[\p{L}\p{N}_()（）\-]+/gu, "")
      // 空白、标点与波浪号（～ U+FF5E 属符号类，不是文字评论）
      .replace(/[\s\p{P}~～]+/gu, "")
      .length > 0
  );
}

/**
 * 从本轮消息结构化事实判定视频语境（不解析渲染后的正文，群友手打字面量无法伪触发）：
 * - `hasQqVideos` / `hasBiliLinks` / `hasOtherExternalLinks`：任一条命中即真（被引正文同样计入）；
 * - `hasSameSenderCommentary`（群友真在聊这个视频，而不只是转发壳）：
 *   1. 单条消息里视频/链接 + 评论；
 *   2. 显式引用了一条视频消息（被引正文含 B 站链接）+ 本条有评论；
 *   3. 紧邻两条同人，一条是视频/链接、另一条是评论。
 */
export function detectRoundVideoContext(items: readonly RoundVideoContextItem[]): RoundVideoContext {
  const parsed = items.map((item) => {
    const quotedText = item.quoted?.text ?? "";
    const hasQqVideo = (item.videoRefs?.length ?? 0) > 0;
    const hasBili = hasBiliVideoLink(item.text);
    // 生产入站把被引群视频的 ref 并进了 videoRefs（debounce.ts）：它们不是本条自身发的视频，
    // 规则 1 / 规则 3 只认剔除被引 ref 后仍剩下的自身视频（F-f6cfb4523c6b）
    const quotedVideoRefs = new Set((item.quoted?.videos ?? []).map((video) => video.ref));
    const ownQqVideos = (item.videoRefs ?? []).filter((ref) => !quotedVideoRefs.has(ref));
    return {
      hasQqVideo,
      hasBili,
      // 本条自身的视频：自身群视频附件 ref 或正文里的 B 站链接（规则 1 / 规则 3 只认这个）
      ownHasVideo: ownQqVideos.length > 0 || hasBili,
      // 显式引用了一条视频消息：被引的群视频附件或被引正文里的 B 站链接（规则 2）
      hasQuotedQqVideo: (item.quoted?.videos?.length ?? 0) > 0,
      hasQuotedBili: hasBiliVideoLink(quotedText),
      hasText: hasCommentaryText(item.text),
      hasExternal: hasOtherExternalHttpLink(item.text) || hasOtherExternalHttpLink(quotedText),
      userId: String(item.userId),
    };
  });
  let hasSameSenderCommentary = false;
  for (let index = 0; index < parsed.length && !hasSameSenderCommentary; index += 1) {
    const item = parsed[index]!;
    // 规则 1：单条消息里既有自身视频/链接又有评论
    if (item.ownHasVideo && item.hasText) hasSameSenderCommentary = true;
    // 规则 2：显式引用了一条视频消息 + 本条有评论（引用即语境，不必同人）
    else if ((item.hasQuotedQqVideo || item.hasQuotedBili) && item.hasText) hasSameSenderCommentary = true;
    else {
      // 规则 3：紧邻两条同人，一条是自身视频/链接、另一条是评论（正反序皆可）
      const next = parsed[index + 1];
      if (
        next !== undefined &&
        item.userId === next.userId &&
        ((item.ownHasVideo && next.hasText) || (next.ownHasVideo && item.hasText))
      ) {
        hasSameSenderCommentary = true;
      }
    }
  }
  return {
    hasQqVideos: parsed.some((item) => item.hasQqVideo || item.hasQuotedQqVideo),
    hasBiliLinks: parsed.some((item) => item.hasBili || item.hasQuotedBili),
    hasSameSenderCommentary,
    hasOtherExternalLinks: parsed.some((item) => item.hasExternal),
  };
}

export interface FinalizeRoundTextOptions extends ConditionalRoundHintOptions {
  /** 是否为群聊会话：群聊头部带人格，尾部带分隔线信任声明。 */
  isGroup: boolean;
  /** 当前群聊生效人格名（用于头部与信任声明）。 */
  persona: string;
  /** 可选固定 nonce（历史兼容参数，现行格式不再使用）。 */
  nonce?: string;
  /** 本轮参考墙钟（毫秒）。 */
  roundNow?: number;
  /** 在途异步任务提示正文（`在途任务：…`）。 */
  inflightHint?: string;
  /** 聊图测试模式开关状态。 */
  chatDrawEnabled?: boolean;
  /** 是否为子代理回注轮。 */
  isSubagentResult?: boolean;
  /** 群聊三触发极短唤醒句：不追加媒体护栏与信任声明。 */
  skipChatFence?: boolean;
  /** 本轮语音轻推行（宿主按概率掷出的 voice_hints 文案）：并入参考信息列表；空或不传不插条。 */
  voiceHints?: readonly string[];
  /** Router 回复参考建议（热配 routerReplyHint=true 且本拍 Router 给出非空 hint 时并入参考信息；关闭态零字符注入）。 */
  routerReplyHint?: string;
  /** Router 强制硬要求（本拍确有机械信号且 Router 给出非空 directive 时独立成条并入参考信息；无信号 / 缺省零字符注入）。 */
  routerDirective?: string;
}

/**
 * 生产 / prompt-inspect / e2e 三端共享的唯一轮文本终装纯函数（消除拼装漂移）：
 * - 顶部一行自然语言头部（时间 + 人格 + 引导语）；
 * - 外部消息正文与紧随的引用原文 / 转发合集 / OCR 附件用 `---` 分隔线包裹；
 * - 尾部宿主提示统一收口为一段 `参考信息：` 列表。
 */
export function finalizeRoundText(content: string, options: FinalizeRoundTextOptions): string {
  const messages = options.messages;
  const isSubagentResult = options.isSubagentResult === true;
  const skipFence = isSubagentResult || options.skipChatFence === true;
  const time = formatLocalRoundTime(options.roundNow);
  const personaLabel = personaLabelOf(options.persona, messages);

  const lines = content.split("\n");
  const bounds = findChatBounds(lines, messages);
  const groupHeader = requireMessage(messages, "message_group_header");
  const privateHeader = requireMessage(messages, "message_private_header");

  const head = bounds ? lines.slice(0, bounds.start).filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && trimmed !== groupHeader && trimmed !== privateHeader;
  }) : [];
  const bodyLines = bounds ? lines.slice(bounds.start + 1, bounds.end) : lines;
  const { untrusted, trusted } = bounds ? absorbUntrustedTail(lines.slice(bounds.end + 1)) : { untrusted: [] as string[], trusted: [] as string[] };

  const header = bounds
    ? (options.isGroup
        ? renderPromptMessage(messages, "round_group_header", { time, persona: personaLabel })
        : renderPromptMessage(messages, "round_private_header", { time }))
    : (options.isGroup && content.includes(browseStaticPrefix(messages))
        ? renderPromptMessage(messages, "round_browse_prefix", { time, persona: personaLabel })
        : renderPromptMessage(messages, "round_time_hint", { time }));

  const bullets: string[] = [];
  const push = (line: string | undefined): void => {
    const trimmed = line?.trim();
    if (trimmed && !bullets.includes(trimmed)) bullets.push(trimmed);
  };

  const routerHint = options.routerReplyHint?.trim();
  if (routerHint) push(renderPromptMessage(messages, "round_router_reply_hint", { hint: routerHint }));
  const routerDirective = options.routerDirective?.trim();
  if (routerDirective) push(renderPromptMessage(messages, "round_router_directive", { directive: routerDirective }));

  if (!skipFence) {
    for (const hint of collectConditionalRoundHintLines(content, {
      messages,
      hasInlineImages: options.hasInlineImages,
      hasLookImages: options.hasLookImages,
      hasVideoAttachments: options.hasVideoAttachments,
      hasBiliVideoLinks: options.hasBiliVideoLinks,
      hasVideoCommentary: options.hasVideoCommentary,
      hasOtherExternalLinks: options.isGroup && options.hasOtherExternalLinks === true,
    }, [])) push(hint);
    for (const hint of options.voiceHints ?? []) push(hint);
  }

  // 宿主参考尾段（表情包建议 / 热梗参考 / 相关记忆）：多行旧格式折叠成单条
  for (const segment of trusted.join("\n").split(/\n\s*\n/)) {
    const folded = segment
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join("；")
      .replace(/^-\s+/, "");
    push(folded);
  }

  if (options.inflightHint && options.inflightHint.trim().length > 0) push(options.inflightHint);
  if (options.chatDrawEnabled === true && !isSubagentResult) {
    const chatDrawHint = options.isGroup
      ? messages["chat_draw_group_hint"]
      : messages["chat_draw_private_hint"];
    push(chatDrawHint);
  }
  push(messages["round_action_directive"]);
  if (bounds && options.isGroup && !skipFence) {
    push(renderPromptMessage(messages, "round_identity_anchor", { persona: personaLabel }));
  }

  const fenced: string[] = [header, ...head];
  // 无分隔线边界（主动交流拍 / 子代理回执 / 显式跳过围栏）：正文必须原样保留，只补头部与尾部参考信息
  if (bounds) fenced.push(requireMessage(messages, "message_list_start"), ...bodyLines);
  else fenced.push(...bodyLines);
  if (untrusted.length > 0) {
    if (bodyLines.length > 0 && untrusted[0]!.trim().length > 0) fenced.push("");
    fenced.push(...untrusted);
  }
  if (bounds) fenced.push(requireMessage(messages, "message_list_end"));

  let out = fenced.join("\n").trimEnd();
  if (bullets.length > 0) {
    const referenceHeader = requireMessage(messages, "round_reference_header");
    out = `${out}\n\n${referenceHeader}\n${bullets.map((bullet) => `${REFERENCE_BULLET_PREFIX}${bullet}`).join("\n")}`;
  }
  return out;
}

export interface RoundContentBlock { type: "text" | "image"; text?: string; data?: string; mimeType?: string }

/** submitRound 的唯一 content 形状：一个 text block 在前，压缩 image blocks 在后。 */
export function submitContentOf(content: string, imageBlocks: readonly { type: "image"; data: string; mimeType: string }[]): string | RoundContentBlock[] {
  return imageBlocks.length > 0 ? [{ type: "text", text: content }, ...imageBlocks] : content;
}
