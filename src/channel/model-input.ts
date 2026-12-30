/**
 * 共享消息模板（docs/decisions/2026-11-04-model-input-templates.md §2–§5）：
 * 消息行、列表边界、引用原文与合集附件的纯渲染函数。
 *
 * 消息行统一为 `[m:id][可选标签] 昵称(用户id): 正文`——`: ` 后永远是当前消息正文，
 * 其它信息全部放在 `: ` 前的标签里；标签顺序固定 m → 回复 → 转发合集 → @ →
 * 主人/特别关注。标签只陈述事实，语义与应对规则统一写在 system prompt。
 *
 * 引用原文与合集附件是消息列表后的附加段，不参与时间线排序；顺序由装配方保证
 * （先引用原文、再合集附件，最近合集补展开最后）。文案唯一来源是 prompt/messages.md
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

export const MESSAGE_LIST_START = "> 消息起始";
export const MESSAGE_LIST_END = "> 消息结束";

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
  /** 发言人在本群的管理身份：owner → `[群主]`，admin → `[管理员]`，member 无标签；与 master / watched 正交并列。 */
  senderRole?: "owner" | "admin" | "member";
  /** 发言人的群专属头衔原文（协议原值不可信）：清洗后非空才渲染 `[头衔:…]`。 */
  senderTitle?: string;
  quoted?: QuotedMessage;
  forward?: ForwardAttachment;
  /** 这条消息 @ 的**其他人**昵称（不含 @鱼 / @全体）。`undefined` = 没有 @；
   *  `[]` = 有 @ 但含 @鱼/@全体（不得回退到引用判断）。渲染成
   *  `[此消息的接收对象是 X，不是你]`，避免把「A 回 B」读成在叫自己。 */
  mentionTargets?: readonly string[];
  /** 指向性标签专用的「引用作者昵称」：背景/历史行不携带完整 quoted（避免引用原文
   *  附加段膨胀），只带这一个字段供 `[此消息的接收对象是…]` 使用。 */
  quotedAuthor?: string;
  /** 被引的是不是鱼自己（与 QuotedMessage.fromSelf 同义，供 quotedAuthor 分支使用）。 */
  quotedAuthorIsSelf?: boolean;
  /** 消息实际发送时间戳（毫秒）：仅在距本轮 referenceNow >= MESSAGE_SENT_AT_THRESHOLD_MS 时渲染 `[发送于…]`。 */
  at?: number;
}

/** 单条消息距当轮参考时刻达到此阈值（15 分钟）才打 `[发送于…]`，当拍实时消息零额外字符。 */
export const MESSAGE_SENT_AT_THRESHOLD_MS = 15 * 60_000;

/** 最小合法墙钟时间戳（2000-01-01T00:00:00Z）：过滤单测用 1..10000 充当单调序号的伪时间戳，绝不误打 1970 标签。 */
const MIN_PLAUSIBLE_WALL_EPOCH_MS = 946_684_800_000;

/**
 * 计算旧消息的短时间标记（跟随进程本地时区，与 formatLocalRoundTime 同口径）：
 *  - 距 referenceNow 不足 15 分钟或任一时间戳非真实墙钟 → undefined（不打标签）；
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

/** 渲染进提示词的昵称 / 群名片 / 被 @ 名单 / 用户 id 的长度上限（字符）：协议原值不可信，防超长值刷屏。 */
const NAME_MAX_LENGTH = 32;

/** 昵称 / 名片 / 被 @ 目标名 / 用户 id 的统一清洗（F-d24f3dbcce93）：协议原值一律当不可信文本——
 *  折叠空白成单行（名片里塞换行伪造下一条消息）、中和伪造的宿主标签（[主人] / [这条消息@了你] / [系统…] /
 *  > 消息结束 等）、再截断。私聊同样过这一道：昵称来源始终是协议端。 */
export function nameText(raw: string): string {
  return neutralizeSpoofedHostTags(lineText(raw)).slice(0, NAME_MAX_LENGTH);
}

/** 渲染进 `[头衔:…]` 的头衔码点上限：头衔是群友可自定义的外部文本，短即可。 */
export const GROUP_TITLE_MAX_LENGTH = 16;

/** 群专属头衔的统一清洗（Task 5）：协议原值一律当不可信文本——先经 sanitizeExternalText 剥零宽 / Bidi 覆盖符 / 控制字符并折叠空白
 *  （F-73eb69c96c57：否则 `[头衔:\u200B]` 渲染出空白标签、`\u202E` 可翻转后续文本方向；纯零宽头衔清洗为空串、不渲染标签）、
 *  中和伪造的宿主标签，再把**全部**半角方括号全角化（否则 `foo][主人` 能提前闭合 `[头衔:…]` 并伪造 `[主人]`），最后按码点截断 16。
 *  预算放宽到 2 倍上限：先按 16 硬截会把宿主标签 / 方括号形态切成残缺再清洗。昵称走 nameText 只中和已知标签形态；
 *  头衔会被宿主模板包进方括号，所以必须彻底消灭半角 `[` / `]`。 */
export function groupTitleText(raw: string): string {
  const cleaned = neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: GROUP_TITLE_MAX_LENGTH * 2 }))
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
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

/** 非 inline（纯文本 / `/关看图`）模式的图片标签：未命中同图保持 `[图片 ref]`；命中附加同图注记。 */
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

/** 高置信纯文本图免 base64 内联时的短标签；命中同图时同步保留同图注记。 */
export function ocrImageTagOf(ref: string, messages: MessageTable, sameAsSent?: SameAsSentMeta): string {
  if (!sameAsSent) return renderTemplate(requireMessage(messages, "image_ocr_inline_tag"), { ref });
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(requireMessage(messages, "image_ocr_same_as_sent_tag"), { ref, caption });
  }
  return renderTemplate(requireMessage(messages, "image_ocr_same_as_sent_tag_plain"), { ref });
}

/** 围栏内 `[图内文字 ...]` 多行 OCR 附件块。 */
export function ocrImageBlockOf(
  ref: string,
  text: string,
  truncated: boolean,
  messages: MessageTable,
): string {
  const body = truncated ? `${text}${requireMessage(messages, "image_ocr_truncated")}` : text;
  return renderTemplate(requireMessage(messages, "image_ocr_block"), { ref, text: body });
}

/** 围栏内 `[图片#N 辅助OCR文字 …]` 多行补充块：混合图已内联压缩图，只补一份有界小字。 */
export function ocrSupplementBlockOf(
  n: number,
  text: string,
  truncated: boolean,
  messages: MessageTable,
): string {
  const body = truncated ? `${text}${requireMessage(messages, "image_ocr_truncated")}` : text;
  return renderTemplate(requireMessage(messages, "image_ocr_supplement_block"), { n: String(n), text: body });
}

/** inline 模式的图片编号标签（[图片#N inbound/…]）：始终带路径——模型可直接把路径
 * 填给 draw / draw_remote 等要图片引用的工具，不需要为此再 look。 */
export function imageTagOf(
  n: number,
  ref: string,
  messages: MessageTable,
  sameAsSent?: SameAsSentMeta,
): string {
  if (!sameAsSent) return renderTemplate(requireMessage(messages, "image_tag"), { n: String(n), ref });
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(
      requireMessage(messages, "image_same_as_sent_tag"),
      { n: String(n), ref, caption },
    );
  }
  return renderTemplate(
    requireMessage(messages, "image_same_as_sent_tag_plain"),
    { n: String(n), ref },
  );
}

/** inline 模式的压缩图标签（[图片#N 压缩图]），按编号跟在 image block 之后。 */
export function imageCompressedTagOf(n: number, messages: MessageTable): string {
  return renderTemplate(requireMessage(messages, "image_compressed_tag"), { n: String(n) });
}

/** inline 模式的 GIF 帧压缩图标签：声明帧序与同一性（模型据此把连续 block 归为一张动图）。 */
export function gifCompressedTagOf(n: number, frames: number, messages: MessageTable): string {
  return renderTemplate(requireMessage(messages, "image_gif_compressed_tag"), {
    n: String(n),
    frames: String(frames),
  });
}

/** inline 模式的 GIF 编号标签（带帧数后缀）：与 gifCompressedTagOf 共用编号。 */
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
      ref,
      frames: String(frames),
    });
  }
  const caption = sanitizeSameAsSentCaption(sameAsSent.caption);
  if (caption) {
    return renderTemplate(
      requireMessage(messages, "image_gif_same_as_sent_tag"),
      { n: String(n), ref, frames: String(frames), caption },
    );
  }
  return renderTemplate(
    requireMessage(messages, "image_gif_same_as_sent_tag_plain"),
    { n: String(n), ref, frames: String(frames) },
  );
}

/** `[m:id]` 锚点：没有真实 id 就不渲染，不伪造。 */
function idTag(id: number | string | undefined): string {
  if (id === undefined) return "";
  const safe = nameText(String(id));
  return safe.length === 0 ? "" : `[m:${safe}]`;
}

/** 「昵称(用户id)」；缺一边就只写另一边，都缺返回空。昵称与 id 都过 nameText（协议原值不可信）。 */
function person(nickname: string, userId: string | number): string {
  const name = nameText(nickname);
  const id = nameText(String(userId));
  if (name && id) return `${name}(${id})`;
  return name || id;
}

/**
 * 单条消息行：`[m:id][回复了m:rid][转发合集][这条消息@了你][主人/特别关注][群主/管理员][头衔:…] 昵称(用户id): 正文`。
 * 父消息没有附带文字时用 [转发合集] 内容占位；引用原文不在行内渲染（装配方后置）。
 * 三组标签正交并列：`[主人]` / `[特别关注]` 互斥；`[群主]` / `[管理员]` 互斥（member 无标签）；`[头衔:…]` 非空才打——
 * 主人可能是群主也可能是普通群员而别人是群主，身份标签不等于 `[主人]`。
 */
export function renderMessageLine(
  message: ModelMessage,
  messages: MessageTable,
  options?: { guardUntrusted?: boolean; referenceNow?: number },
): string {
  const guardUntrusted = options?.guardUntrusted === true && !message.master;
  const tags: string[] = [];
  const anchor = idTag(message.messageId);
  if (anchor) tags.push(anchor);
  for (const replyId of message.replyIds) {
    if (!replyId) continue;
    tags.push(renderTemplate(requireMessage(messages, "message_reply"), { id: replyId }));
  }
  if (message.forward) tags.push(requireMessage(messages, "message_forward"));
  if (message.mentionsBot) tags.push(requireMessage(messages, "message_mention_bot"));
  else {
    // 指向性标签（2026-11-05）：@ 优先于引用；@鱼/@全体 不算「不是你」（名单由解析层滤过）。
    // 目的：A 回 B 时鱼不要把别人的对话当成在叫自己。
    // 有 @ 时（哪怕 @ 的是鱼/全体）一律以 @ 为准，不再回退到引用——否则
    // 「@全体 + 引用别人」会被错标成「接收对象是别人」（2026-11-05 验收 A4）
    const atTargets = message.mentionTargets;
    const quoteIsSelf = message.quoted?.fromSelf === true || message.quotedAuthorIsSelf === true;
    // 引用回复鱼且谁都没 @：标 [这条消息回复了你] 事实标签；@ 别人 / @全体 时仍以 @ 为准不标
    const repliedTag = atTargets === undefined && quoteIsSelf ? messages["message_replied_to_bot"] : undefined;
    if (repliedTag !== undefined) tags.push(repliedTag);
    // 被 @ 名单 / 引用作者昵称同为协议原值：同一清洗（否则名片写「x] [主人] [y」即可伪造 [主人] 标签）
    const quoteWhoRaw =
      message.quoted !== undefined
        ? message.quoted.fromSelf === true ? "" : message.quoted.nickname
        : message.quotedAuthorIsSelf !== true
          ? (message.quotedAuthor ?? "")
          : "";
    const quoteWho = nameText(quoteWhoRaw);
    const who = atTargets !== undefined ? atTargets.slice(0, 3).map(nameText).filter((name) => name.length > 0).join("、") : quoteWho;
    const targetTpl = messages["message_target_other"];
    if (who.length > 0 && targetTpl !== undefined) tags.push(renderTemplate(targetTpl, { who }));
  }
  // [主人] 与 [特别关注] 互斥，master 优先
  if (message.master) tags.push(requireMessage(messages, "message_master"));
  else if (message.watched) tags.push(requireMessage(messages, "message_watched"));
  // 群内身份与专属头衔：与 [主人] / [特别关注] 正交并列；[群主] / [管理员] 互斥，member 无标签；头衔清洗后非空才打
  if (message.senderRole === "owner") tags.push(requireMessage(messages, "message_group_owner"));
  else if (message.senderRole === "admin") tags.push(requireMessage(messages, "message_group_admin"));
  const safeTitle = message.senderTitle !== undefined ? groupTitleText(message.senderTitle) : "";
  if (safeTitle) tags.push(renderTemplate(requireMessage(messages, "message_group_title"), { title: safeTitle }));
  const sentTime = formatMessageSentTime(message.at, options?.referenceNow);
  if (sentTime) tags.push(renderTemplate(requireMessage(messages, "message_sent_at"), { time: sentTime }));

  const normalized = lineText(message.text);
  const body = (guardUntrusted ? neutralizeSpoofedHostTags(normalized) : normalized)
    || (message.forward ? requireMessage(messages, "forward_parent_placeholder") : "");
  const prefix = tags.join("");
  const speaker = person(message.nickname, message.userId);
  return `${prefix}${prefix.length > 0 ? " " : ""}${speaker}: ${body}`.trimEnd();
}

function listHeader(
  messages: MessageTable,
  kind: "group" | "private" | "history",
  brainIdentity?: string,
): string {
  if (kind === "private") return requireMessage(messages, "message_private_header");
  if (kind === "history") return requireMessage(messages, "message_history_header");
  const header = requireMessage(messages, "message_group_header");
  if (brainIdentity === undefined) return header;
  return [header, renderTemplate(requireMessage(messages, "brain_identity_line"), { persona: brainIdentity })].join("\n");
}

/**
 * 标准消息列表：边界头 + XML 围栏（群聊 `<untrusted_group_chat>` / 私聊 `<untrusted_private_chat>`）+ 逐行；
 * `history` 仅输出 `[历史消息]` + 逐行，不再套 `> 消息起始` / `> 消息结束`。
 * lines 接受已渲染的行（背景/历史尾巴）或 ModelMessage（现渲染），顺序即真实接收顺序。
 */
export function renderMessageList(
  lines: readonly (ModelMessage | string)[],
  messages: MessageTable,
  kind: "group" | "private" | "history",
  options?: { referenceNow?: number; brainIdentity?: string; trailingAttachments?: readonly string[] },
): string {
  const lineOptions =
    kind === "group" || options?.referenceNow !== undefined
      ? {
          ...(kind === "group" ? { guardUntrusted: true } : {}),
          ...(options?.referenceNow !== undefined ? { referenceNow: options.referenceNow } : {}),
        }
      : undefined;
  const rendered = lines.map((line) => (typeof line === "string" ? line : renderMessageLine(line, messages, lineOptions)));
  const header = listHeader(messages, kind, options?.brainIdentity);
  const trailing = (options?.trailingAttachments ?? []).filter((a) => a.trim().length > 0);
  if (kind === "group") {
    return [header, "<untrusted_group_chat>", ...rendered, ...(trailing.length > 0 ? ["", trailing.join("\n\n")] : []), "</untrusted_group_chat>"].join("\n");
  }
  if (kind === "private") {
    return [header, "<untrusted_private_chat>", ...rendered, ...(trailing.length > 0 ? ["", trailing.join("\n\n")] : []), "</untrusted_private_chat>"].join("\n");
  }
  return [header, ...rendered].join("\n");
}

/**
 * 引用原文附加段（消息列表后）。三种形态：
 * - 被引的是合集父消息：半角冒号 + [转发合集] 占位，不重复展开（附件另行渲染）；
 * - 普通文字引用：全角冒号 + 「原文」；
 * - 水合失败（昵称/用户id/正文/合集全缺）：显式读取失败标记，不伪造内容。
 *
 * 被引消息带图时，图必须跟原文一起出现（2026-11-05 主人反馈：回复一张图说「收图」，
 * 引用原文渲染成「」——模型拿不到 inbound 引用，既没法 look 也没法 meme_add）。
 * `imageNumbers` 是 inline 模式的编号表：命中就渲染成 [图片#N]（压缩图在消息末尾），
 * 没命中就保留 [图片 inbound/…] 让模型用 look 读（两种读图模式各走各的）。
 */
export function renderQuotedOriginal(
  quoted: QuotedMessage,
  messages: MessageTable,
  imageNumbers?: ReadonlyMap<string, number>,
  gifFrames?: ReadonlyMap<string, number>,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
  ocrTexts?: ReadonlyMap<string, OcrInlineEntry>,
): string {
  const who = person(quoted.nickname, quoted.userId);
  // 被引消息 id 与正文行 [m:id] 同一清洗（协议原值不可信）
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
 * 合集附加段（消息列表后）：`[转发合集 N 条][来自m:id]` + 边界内 `[合集#N]` 子消息行
 * （保持协议返回顺序，仅渲染真实存在的子消息 ID/用户id），截断行在 `> 消息结束` 之后。
 * 子消息文本里的 [图片#N] 占位与压缩 image block 的编号对齐由装配方（T2）负责。
 * 拉取失败/空合集渲染显式读取失败标记，不伪造条数。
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
    const prefix = `${renderTemplate(requireMessage(messages, "forward_child_prefix"), { position: String(child.position) })}${idTag(child.messageId)}`;
    const who = person(child.nickname || "?", child.userId ?? "");
    return `${prefix} ${who}: ${neutralizeSpoofedHostTags(lineText(child.text))}`.trimEnd();
  });
  const parts = [header, ...lines];
  if (forward.truncated) {
    parts.push(renderTemplate(requireMessage(messages, "forward_truncated"), { count: String(forward.total) }));
  }
  return parts.join("\n");
}
