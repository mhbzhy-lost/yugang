/** 可导入的轮级输入拼装入口：index.ts 与权威模板机械测试共用，无副作用。 */
import { renderTemplate } from "../prompt/index.ts";
import type { IncomingMessage } from "./onebot.ts";
import { renderForwardAttachment, renderMessageList, renderQuotedOriginal, type ForwardAttachment, type MessageTable, type ModelMessage, type QuotedMessage } from "./model-input.ts";

export interface OpenMessage {
  messageId?: number | string;
  /** 发送者 id：QQ 为协议原样的 number，跨平台为 string（渲染时 String() 化）。 */
  userId: string | number;
  nickname: string;
  text: string;
  /** 这一条在回复谁（渲染 [回复了m:id]）；批内与 injection 共用，缺省空。 */
  replyIds?: readonly string[];
  /** 被引消息的结构化原文（列表后附 [引用原文]）；批内与 injection 共用，缺省无。 */
  quoted?: QuotedMessage;
  /** 这条 @ 的其他人（不含 @鱼/@全体）：渲染「接收对象是…，不是你」。 */
  mentionTargets?: readonly string[];
}

/** 批内引用原文附加段：把各条 quoted 用 @ 轮同款渲染器渲染成 `[引用原文]` 行，按 id 去重；
 *  inline 开启时传编号表（vision==main 时引用图同样走 base64 直读，不再留给 look 转述），
 *  关闭时缺省——被引图保持 `[图片 inbound/…]` 交给 look。 */
export function renderOpenQuotedText(
  items: readonly OpenMessage[],
  messages: MessageTable,
  imageNumbers?: ReadonlyMap<string, number>,
  gifFrames?: ReadonlyMap<string, number>,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    if (!item.quoted) continue;
    const id = String(item.quoted.id);
    if (seen.has(id)) continue;
    seen.add(id);
    lines.push(renderQuotedOriginal(item.quoted, messages, imageNumbers, gifFrames));
  }
  return lines.join("\n");
}

/** 背景记账只留合集短标记，展开内容不进入背景。 */
export function backgroundTextOf(msg: IncomingMessage, messages: MessageTable): string {
  const marker = messages["forward_collapsed"] ?? "";
  if ((msg.forward !== undefined || (msg.forwardIds?.length ?? 0) > 0) && marker.length > 0) return marker;
  if (!/\[转发合集 \d+ 条\]/.test(msg.text)) return msg.text;
  return marker.length > 0 ? marker : "[收集]";
}

/** injection 与 shard 共用同一标准群消息列表；调用方保证 items 已是真实接收顺序。 */
export function renderOpenMessageList(
  items: readonly OpenMessage[],
  messages: MessageTable,
  masterOf: (userId: string | number) => boolean,
  watchedOf: (userId: string | number) => boolean,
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
    // quoted 只用于「接收对象」标签（引用原文由 renderOpenQuotedText 在列表后另渲染）：
    // 行内不重复输出被引内容，只借 nickname / fromSelf 判断这句话是不是在回鱼
    ...(item.quoted !== undefined ? { quoted: item.quoted } : {}),
  }));
  return renderMessageList(models, messages, "group");
}

/** 零新增主动交流机会固定模板。 */
export function renderBrowseOpportunity(messages: MessageTable): string {
  return [
    messages["ctx_browse_active_header"] ?? "",
    messages["ctx_browse_active_line"] ?? "",
    "",
    messages["ctx_browse_actions_header"] ?? "",
    messages["ctx_browse_actions_line"] ?? "",
  ].join("\n");
}

/** answer 列表后的附加段统一顺序：最近合集 → 压缩图标签 → [热梗参考] → [记忆参考] → look 提示。 */
export function assembleRoundContent(
  base: string,
  options: {
    recentForward?: ForwardAttachment;
    tags?: readonly string[];
    /** 宿主热梗预匹配尾段（已含首行 header）；空或不传不插段。 */
    slangHint?: string;
    /** 宿主轮内动态记忆召回尾段（fish.recallMemoryHint，已含 [记忆参考] 首行）；空或不传不插段。 */
    memoryHint?: string;
    lookHint?: boolean;
  },
  messages: MessageTable,
): string {
  const sections = [base];
  if (options.recentForward) sections.push(renderForwardAttachment(options.recentForward, messages));
  if ((options.tags?.length ?? 0) > 0) sections.push((options.tags ?? []).join("\n"));
  if (options.slangHint && options.slangHint.length > 0) sections.push(options.slangHint);
  if (options.memoryHint && options.memoryHint.length > 0) sections.push(options.memoryHint);
  if (options.lookHint) sections.push(messages["image_look_hint"] ?? "");
  return sections.filter((section) => section.length > 0).join("\n\n");
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

/** 将时间戳格式化为本地「YYYY-MM-DD 周X HH:mm」（跟随进程 TZ=Asia/Shanghai，与 localDay() 同口径）。 */
export function formatLocalRoundTime(at: number = Date.now()): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${WEEKDAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 为每轮 user 输入头部附加本地时间锚点（只进当轮 user message，不进 system prompt，零前缀缓存损耗）。 */
export function prependRoundTimeHint(
  content: string,
  messages: MessageTable,
  at: number = Date.now(),
): string {
  const hint = renderTemplate(messages["round_time_hint"] ?? "[当前时间 {{time}}]", {
    time: formatLocalRoundTime(at),
  });
  if (!content) return hint;
  if (content.startsWith(hint)) return content;
  return `${hint}\n${content}`;
}

export interface RoundContentBlock { type: "text" | "image"; text?: string; data?: string; mimeType?: string }

/** submitRound 的唯一 content 形状：一个 text block 在前，压缩 image blocks 在后。 */
export function submitContentOf(content: string, imageBlocks: readonly { type: "image"; data: string; mimeType: string }[]): string | RoundContentBlock[] {
  return imageBlocks.length > 0 ? [{ type: "text", text: content }, ...imageBlocks] : content;
}

