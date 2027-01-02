/**
 * 共享消息模板（docs/decisions/2026-11-04-model-input-templates.md §2–§5 的纯自然语言化改写）：
 * 消息行、分隔线边界、引用原文与合集附件的纯渲染函数。
 *
 * 消息行统一为 `昵称（身份，消息id N，发送于 HH:mm）动词：正文`——`：` 后永远是当前消息正文，
 * 身份 / 消息编号 / 发送时间全部放进昵称后的中文括号；关系动词（说 / @了你 / 回复了你之前的消息 /
 * 回复了消息 N / 对Y说（不是对你说的））决定这句话是不是在叫自己。不再有任何方括号标签或 XML 围栏。
 *
 * 外部消息正文与紧随的引用原文 / 转发合集附件用 `---` 分隔线包裹；尾部宿主提示由
 * src/qq/round-input.ts 统一收口为 `参考信息：` 列表。文案唯一来源是 prompt/messages/*.jsonc
 * 的模板 key；缺 key 一律 requireMessage 抛错，src 内不留第二份中文兜底。
 *
 * 平台无关（src/channel/）：userId 接受 string | number（QQ 数字号 / 微信 ilink 用户串），
 * 渲染时一律 String() 化；合集 / 引用的数据形状唯一来源是 ./types.ts。
 */
import { requireMessage, renderTemplate } from "../prompt/index.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "./prompt-guard.ts";
import type { ForwardAttachment, QuotedMessage } from "./types.ts";

export type { ForwardAttachment, ForwardChildMessage, QuotedMessage } from "./types.ts";

/** 外部消息正文与附带引用 / 转发内容的分隔线（与 prompt/messages/round-input.jsonc 的 message_list_start/end 一致）。 */
export const MESSAGE_LIST_START = "---";
export const MESSAGE_LIST_END = "---";

export type MessageTable = Readonly<Record<string, string>>;

export interface ModelMessage {
  messageId?: number | string;
  userId: string | number;
  nickname: string;
  text: string;
  mentionsBot: boolean;
  replyIds: readonly string[];
  master: boolean;
  watched: boolean;
  /** 发言人在本群的管理身份：owner → `群主`，admin → `管理员`，member 无标注；与 master / watched 正交并列。 */
  senderRole?: "owner" | "admin" | "member";
  /** 发言人的群专属头衔原文（协议原值不可信）：清洗后非空才渲染 `头衔：…`。 */
  senderTitle?: string;
  quoted?: QuotedMessage;
  forward?: ForwardAttachment;
  /** 这条消息 @ 的**其他人**昵称（不含 @鱼 / @全体）。`undefined` = 没有 @；
   *  `[]` = 有 @ 但含 @鱼/@全体（不得回退到引用判断）。渲染成
   *  `对X说（不是对你说的）`，避免把「A 回 B」读成在叫自己。 */
  mentionTargets?: readonly string[];
  /** 指向性动词专用的「引用作者昵称」：背景/历史行不携带完整 quoted（避免引用原文
   *  附加段膨胀），只带这一个字段供 `对X说（不是对你说的）` 使用。 */
  quotedAuthor?: string;
  /** 被引的是不是鱼自己（与 QuotedMessage.fromSelf 同义，供 quotedAuthor 分支使用）。 */
  quotedAuthorIsSelf?: boolean;
  /** 消息实际发送时间戳（毫秒）：仅在距本轮 referenceNow >= MESSAGE_SENT_AT_THRESHOLD_MS 时渲染 `发送于…`。 */
  at?: number;
}

/** 单条消息距当轮参考时刻达到此阈值（15 分钟）才标 `发送于…`，当拍实时消息零额外字符。 */
export const MESSAGE_SENT_AT_THRESHOLD_MS = 15 * 60_000;

/** 最小合法墙钟时间戳（2000-01-01T00:00:00Z）：过滤单测用 1..10000 充当单调序号的伪时间戳，绝不误打 1970 时间。 */
const MIN_PLAUSIBLE_WALL_EPOCH_MS = 946_684_800_000;

/**
 * 计算旧消息的短时间标记（跟随进程本地时区，与 formatLocalRoundTime 同口径）：
 *  - 距 referenceNow 不足 15 分钟或任一时间戳非真实墙钟 → undefined（不标时间）；
 *  - 同一本地自然日 → `HH:mm`（如 `00:10`）；
 *  - 同年跨日 → `MM-DD HH:mm`（如 `12-21 23:50`）；
 *  - 跨年 → `YYYY-MM-DD HH:mm`。
 */
export function formatMessageSentTime(
  sentAt: number | undefined,
  referenceNow: number | undefined,
): string | undefined {
  if (
    sentAt === undefined ||
    referenceNow === undefined ||
    !Number.isFinite(sentAt) ||
    !Number.isFinite(referenceNow) ||
    sentAt < MIN_PLAUSIBLE_WALL_EPOCH_MS ||
    referenceNow < MIN_PLAUSIBLE_WALL_EPOCH_MS
  ) {
    return undefined;
  }
  if (referenceNow - sentAt < MESSAGE_SENT_AT_THRESHOLD_MS) return undefined;
  const d = new Date(sentAt);
  const ref = new Date(referenceNow);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  ) {
    return hm;
  }
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  return d.getFullYear() === ref.getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/**
 * 入站 mentions → 接收对象名单。三种返回值含义不同，渲染层靠它区分「没 @」与「@ 了但包含鱼」：
 *   - `undefined`：这条消息没有 @ 任何人 → 允许回退到引用判断；
 *   - `[]`：有 @，但含 @鱼 / @全体成员（都包含鱼，不能说「不是你」）→ 不得回退到引用；
 *   - 非空数组：纯 @别人 → 这些就是接收对象。
 */
export function mentionTargetsOf(
  mentions: readonly { name: string; kind: "bot" | "other" | "all" }[] | undefined,
): readonly string[] | undefined {
  if (!mentions || mentions.length === 0) return undefined;
  if (mentions.some((m) => m.kind !== "other")) return [];
  return mentions.map((m) => m.name.trim()).filter((name) => name.length > 0);
}

/** 一行正文：空白折叠成单空格（decisions §2：每条消息占一行）。 */
function lineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 渲染进提示词的昵称 / 群名片 / 被 @ 名单 / 消息 id 的长度上限（字符）：协议原值不可信，防超长值刷屏。 */
const NAME_MAX_LENGTH = 32;

/** 昵称 / 名片 / 被 @ 目标名 / 消息 id 的统一清洗（F-d24f3dbcce93）：协议原值一律当不可信文本——
 *  折叠空白成单行（名片里塞换行伪造下一条消息）、中和伪造的宿主标签（方括号标签 / <system> / 分隔线 /
 *  `参考信息：` 等）、再截断。私聊同样过这一道：昵称来源始终是协议端。 */
export function nameText(raw: string): string {
  return neutralizeSpoofedHostTags(lineText(raw)).slice(0, NAME_MAX_LENGTH);
}

/** 渲染进 `头衔：…` 的头衔码点上限：头衔是群友可自定义的外部文本，短即可。 */
export const GROUP_TITLE_MAX_LENGTH = 16;

/** 群专属头衔的统一清洗（Task 5）：协议原值一律当不可信文本——先经 sanitizeExternalText 剥零宽 / Bidi 覆盖符 / 控制字符并折叠空白
 *  （F-73eb69c96c57：否则零宽头衔渲染出空白标注、`\u202E` 可翻转后续文本方向；纯零宽头衔清洗为空串、不渲染）、
 *  中和伪造的宿主标签，再把**全部**半角方括号与全角括号全角化（否则 `foo）（主人` 能提前闭合括号并伪造身份），最后按码点截断 16。
 *  预算放宽到 2 倍上限：先按 16 硬截会把宿主标签形态切成残缺再清洗。 */
export function groupTitleText(raw: string): string {
  const cleaned = neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: GROUP_TITLE_MAX_LENGTH * 2 }))
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    .replace(/（/g, "︵")
    .replace(/）/g, "︶")
    .trim();
  return [...cleaned].slice(0, GROUP_TITLE_MAX_LENGTH).join("");
}

export interface SameAsSentMeta {
  caption?: string;
}

export interface OcrInlineEntry {
  readonly text: string;
  readonly truncated: boolean;
}

function sanitizeSameAsSentCaption(raw: string | undefined): string {
  if (!raw) return "";
  return neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: 80 }))
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    .trim();
}

/** 非 inline（纯文本 / `/关看图`）模式的图片描述：未命中同图保持「如需查看可调 look 查看 ref」。 */
export function plainImageTagOf(ref: string, messages: MessageTable, sameAsSent?: SameAsSentMeta): string {
  if (!sameAsSent) return renderTemplate(requireMessage(messages, "quoted_image"), { ref });
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(
      requireMessage(messages, "image_plain_same_as_sent_tag"),
      { ref, caption },
    );
  }
  return renderTemplate(
    requireMessage(messages, "image_plain_same_as_sent_tag_plain"),
    { ref },
  );
}

/** 高置信纯文本图免 base64 内联时的短描述；命中同图时同步保留同图注记。 */
export function ocrImageTagOf(ref: string, messages: MessageTable, sameAsSent?: SameAsSentMeta): string {
  if (!sameAsSent) return renderTemplate(requireMessage(messages, "image_ocr_inline_tag"), { ref });
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(requireMessage(messages, "image_ocr_same_as_sent_tag"), { ref, caption });
  }
  return renderTemplate(requireMessage(messages, "image_ocr_same_as_sent_tag_plain"), { ref });
}

/** 分隔线内「未附原图 ref 里的文字」单行 OCR 附件。 */
export function ocrImageBlockOf(
  ref: string,
  text: string,
  truncated: boolean,
  messages: MessageTable,
): string {
  const body = truncated ? `${lineText(text)}${requireMessage(messages, "image_ocr_truncated")}` : lineText(text);
  return renderTemplate(requireMessage(messages, "image_ocr_block"), {
    ref,
    text: neutralizeSpoofedHostTags(body),
  });
}

/** 分隔线内「附图N里的文字」单行补充块：混合图已内联压缩图，只补一份有界小字。 */
export function ocrSupplementBlockOf(
  n: number,
  text: string,
  truncated: boolean,
  messages: MessageTable,
): string {
  const body = truncated ? `${lineText(text)}${requireMessage(messages, "image_ocr_truncated")}` : lineText(text);
  return renderTemplate(requireMessage(messages, "image_ocr_supplement_block"), {
    n: String(n),
    text: neutralizeSpoofedHostTags(body),
  });
}

/** inline 模式的图片编号描述：正文处渲染「（图片N，见末尾附图）」，不再单独输出末尾标签块。 */
export function imageTagOf(
  n: number,
  ref: string,
  messages: MessageTable,
  sameAsSent?: SameAsSentMeta,
): string {
  if (!sameAsSent) return renderTemplate(requireMessage(messages, "image_tag"), { n: String(n) });
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(
      requireMessage(messages, "image_same_as_sent_tag"),
      { n: String(n), caption },
    );
  }
  return renderTemplate(
    requireMessage(messages, "image_same_as_sent_tag_plain"),
    { n: String(n) },
  );
}

/** inline 模式的压缩图末尾标签块已整体下线（编号直接写在正文处），保留导出恒返回空串以兼容旧调用方。 */
export function imageCompressedTagOf(_n: number, _messages: MessageTable): string {
  return "";
}

/** inline 模式的 GIF 帧压缩图末尾标签块已整体下线，保留导出恒返回空串以兼容旧调用方。 */
export function gifCompressedTagOf(_n: number, _frames: number, _messages: MessageTable): string {
  return "";
}

/** inline 模式的 GIF 编号描述（带帧数后缀）：与 imageTagOf 共用编号。 */
export function gifTagOf(
  n: number,
  ref: string,
  frames: number,
  messages: MessageTable,
  sameAsSent?: SameAsSentMeta,
): string {
  if (!sameAsSent) {
    return renderTemplate(requireMessage(messages, "image_gif_tag"), {
      n: String(n),
      frames: String(frames),
    });
  }
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(
      requireMessage(messages, "image_gif_same_as_sent_tag"),
      { n: String(n), frames: String(frames), caption },
    );
  }
  return renderTemplate(
    requireMessage(messages, "image_gif_same_as_sent_tag_plain"),
    { n: String(n), frames: String(frames) },
  );
}

/** 消息编号锚点：没有真实 id 就不渲染，不伪造。 */
function idAttr(id: number | string | undefined, messages: MessageTable): string {
  if (id === undefined) return "";
  const safe = nameText(String(id));
  return safe.length === 0 ? "" : renderTemplate(requireMessage(messages, "message_attr_id"), { id: safe });
}

/** 身份 / 消息编号 / 发送时间统一进中文括号，逗号拼接；全空则不渲染括号。 */
function attrParens(attrs: readonly string[]): string {
  const parts = attrs.filter((attr) => attr.length > 0);
  return parts.length > 0 ? `（${parts.join("，")}）` : "";
}

/**
 * 单条消息行：`昵称（主人/特别关注，群主/管理员，头衔：…，消息id N，发送于 HH:mm）动词：正文`。
 * 父消息没有附带文字时用转发合集占位；引用原文不在行内渲染（装配方后置）。
 * 括号内身份正交并列：主人 / 特别关注互斥；群主 / 管理员互斥（member 无标注）；头衔非空才写——
 * 主人可能是群主也可能是普通群员而别人是群主，身份不等于主人。
 */
export function renderMessageLine(
  message: ModelMessage,
  messages: MessageTable,
  options?: { guardUntrusted?: boolean; referenceNow?: number },
): string {
  const guardUntrusted = options?.guardUntrusted === true && !message.master;
  const attrs: string[] = [];
  if (message.master) attrs.push(requireMessage(messages, "message_attr_master"));
  else if (message.watched) attrs.push(requireMessage(messages, "message_attr_watched"));
  if (message.senderRole === "owner") attrs.push(requireMessage(messages, "message_attr_group_owner"));
  else if (message.senderRole === "admin") attrs.push(requireMessage(messages, "message_attr_group_admin"));
  const safeTitle = message.senderTitle !== undefined ? groupTitleText(message.senderTitle) : "";
  if (safeTitle) attrs.push(renderTemplate(requireMessage(messages, "message_attr_title"), { title: safeTitle }));
  attrs.push(idAttr(message.messageId, messages));
  const sentTime = formatMessageSentTime(message.at, options?.referenceNow);
  if (sentTime) attrs.push(renderTemplate(requireMessage(messages, "message_attr_sent_at"), { time: sentTime }));

  const speaker = nameText(message.nickname) || requireMessage(messages, "speaker_fallback_name");

  const atTargets = message.mentionTargets;
  const quoteIsSelf = message.quoted?.fromSelf === true || message.quotedAuthorIsSelf === true;
  const replyIds = message.replyIds.map((id) => nameText(String(id))).filter((id) => id.length > 0);
  const verbParts: string[] = [];
  // 有 @ 时一律以 @ 为准（@ 鱼 → 叫你；@ 别人 → 不是对你说）；没 @ 才回退看引用的是不是你自己
  const repliedSelf = atTargets === undefined && quoteIsSelf;
  if (repliedSelf) {
    const replyId = replyIds[0];
    verbParts.push(
      replyId !== undefined
        ? renderTemplate(requireMessage(messages, "message_reply_self"), { id: replyId })
        : requireMessage(messages, "message_reply_self_no_id"),
    );
  } else if (replyIds.length > 0) {
    verbParts.push(renderTemplate(requireMessage(messages, "message_reply_other"), { id: replyIds.join("、") }));
  }
  if (message.mentionsBot) {
    verbParts.push(requireMessage(messages, verbParts.length > 0 ? "message_mention_bot_conj" : "message_mention_bot"));
  } else {
    const who = atTargets !== undefined
      ? atTargets.slice(0, 3).map((name) => nameText(name)).filter((name) => name.length > 0).join("、")
      : repliedSelf
        ? ""
        : nameText(
          message.quoted !== undefined
            ? (message.quoted.fromSelf === true ? "" : message.quoted.nickname)
            : (message.quotedAuthorIsSelf === true ? "" : (message.quotedAuthor ?? "")),
        );
    if (who.length > 0) {
      verbParts.push(
        renderTemplate(requireMessage(messages, verbParts.length > 0 ? "message_target_other_conj" : "message_target_other"), { who }),
      );
    }
  }
  if (verbParts.length === 0) verbParts.push(requireMessage(messages, "message_say"));

  const normalized = lineText(message.text);
  const body = (guardUntrusted ? neutralizeSpoofedHostTags(normalized) : normalized)
    || (message.forward ? requireMessage(messages, "forward_parent_placeholder") : "");
  return `${speaker}${attrParens(attrs)}${verbParts.join("")}：${body}`.trimEnd();
}

/**
 * 引用原文附加段（随外部消息一起放进分隔线内）。三种形态：
 * - 被引的是合集父消息：不重复展开，只写占位；
 * - 普通文字引用：`引用原文（消息id N）某某：「原文」`；
 * - 水合失败（昵称与正文全缺）：显式读取失败标记，不伪造内容。
 *
 * 被引消息带图时，图必须跟原文一起出现（2026-11-05 主人反馈：回复一张图说「收图」，
 * 引用原文渲染成空——模型拿不到 inbound 引用，既没法 look 也没法 meme_add）。
 * `imageNumbers` 是 inline 模式的编号表：命中就渲染成「（图片N，见末尾附图）」，
 * 没命中就保留 inbound 路径让模型用 look 读（两种读图模式各走各的）。
 */
export function renderQuotedOriginal(
  quoted: QuotedMessage,
  messages: MessageTable,
  imageNumbers?: ReadonlyMap<string, number>,
  gifFrames?: ReadonlyMap<string, number>,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
  ocrTexts?: ReadonlyMap<string, OcrInlineEntry>,
): string {
  const who = nameText(quoted.nickname);
  // 被引消息 id 与正文行的消息编号同一清洗（协议原值不可信）
  const id = nameText(String(quoted.id));
  if (quoted.forward) {
    const tpl =
      quoted.fromSelf === true
        ? (requireMessage(messages, "quoted_original_forward_self"))
        : (requireMessage(messages, "quoted_original_forward"));
    return renderTemplate(tpl, { id, who });
  }
  // 防御：旧库 / 外部夹具可能缺 images（videos 同样可选），缺失时按无图渲染而不是抛错
  const images = (quoted.images ?? [])
    .map((ref) => {
      const same = sameSentByRef?.get(ref);
      const n = imageNumbers?.get(ref);
      if (n === undefined) {
        return ocrTexts?.has(ref) ? ocrImageTagOf(ref, messages, same) : plainImageTagOf(ref, messages, same);
      }
      const frames = gifFrames?.get(ref);
      return frames !== undefined ? gifTagOf(n, ref, frames, messages, same) : imageTagOf(n, ref, messages, same);
    })
    .join(" ");
  const videos = (quoted.videos ?? [])
    .map((v) => renderTemplate(messages["video_attachment"], { ref: v.ref, name: neutralizeSpoofedHostTags(lineText(v.name)) }))
    .join(" ");
  const text = [neutralizeSpoofedHostTags(lineText(quoted.text)), images, videos].filter((part) => part.length > 0).join(" ");
  if (!who && !text) {
    return renderTemplate(requireMessage(messages, "quoted_read_failed"), { id });
  }
  const tpl =
    quoted.fromSelf === true
      ? (requireMessage(messages, "quoted_original_self"))
      : (requireMessage(messages, "quoted_original"));
  return renderTemplate(tpl, { id, who, text });
}

/**
 * 合集附加段（随外部消息一起放进分隔线内）：`转发合集 N 条（来自消息id X）` + 逐条子消息行
 * （保持协议返回顺序，仅渲染真实存在的子消息 id），截断行跟在子消息之后。
 * 拉取失败 / 空合集渲染显式读取失败标记，不伪造条数。
 */
export function renderForwardAttachment(forward: ForwardAttachment, messages: MessageTable): string {
  const source = forward.sourceMessageId === undefined || String(forward.sourceMessageId).length === 0
    ? ""
    : renderTemplate(requireMessage(messages, "forward_source"), { id: nameText(String(forward.sourceMessageId)) });
  if (forward.children.length === 0) {
    return requireMessage(messages, "forward_read_failed");
  }
  const header = renderTemplate(requireMessage(messages, "forward_header"), {
    count: String(forward.total),
    source,
  });
  const lines = forward.children.map((child) => {
    const prefix = renderTemplate(requireMessage(messages, "forward_child_prefix"), { position: String(child.position) });
    const who = nameText(child.nickname || "?");
    const attrs = attrParens([idAttr(child.messageId, messages)]);
    const text = neutralizeSpoofedHostTags(lineText(child.text));
    return `${prefix}${who}${attrs}${requireMessage(messages, "message_say")}：${text}`.trimEnd();
  });
  const parts = [header, ...lines];
  if (forward.truncated) {
    parts.push(renderTemplate(requireMessage(messages, "forward_truncated"), { count: String(forward.total) }));
  }
  return parts.join("\n");
}

/** 消息列表：group / private 用 `---` 分隔线包裹正文与附带引用 / 转发内容；history 只输出原话行（头由换页文案给）。 */
export function renderMessageList(
  lines: readonly (ModelMessage | string)[],
  messages: MessageTable,
  kind: "group" | "private" | "history",
  options?: { referenceNow?: number; trailingAttachments?: readonly string[] },
): string {
  const lineOptions = options?.referenceNow !== undefined ? { referenceNow: options.referenceNow } : undefined;
  const rendered = lines.map((line) =>
    typeof line === "string"
      ? line
      : renderMessageLine(line, messages, { guardUntrusted: kind !== "history", ...lineOptions }));
  if (kind === "history") return rendered.join("\n");
  const header = requireMessage(messages, kind === "private" ? "message_private_header" : "message_group_header");
  const trailing = (options?.trailingAttachments ?? []).filter((block) => block.trim().length > 0);
  return [
    header,
    MESSAGE_LIST_START,
    ...rendered,
    ...(trailing.length > 0 ? ["", trailing.join("\n\n")] : []),
    MESSAGE_LIST_END,
  ].join("\n");
}
