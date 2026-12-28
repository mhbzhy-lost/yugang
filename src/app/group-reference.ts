/**
 * 参考消息域渲染（Router 与 Speaker 同源双域之一）：
 * - 只渲染纯文本前置背景段，标题取托管文案 `message_reference_header`；
 * - 绝不参与本拍图片规划 / inline / look，参考段里的旧图不当作本拍新图；
 * - 已撤回消息按 id 剔除；空输入返回空串（调用方靠 `sections.filter(s => s.length > 0)` 自然省略）。
 */
import { renderMessageLine, type MessageTable, type ModelMessage } from "../channel/model-input.ts";
import { requireMessage } from "../prompt/index.ts";
import type { OpenMessage } from "../qq/round-input.ts";

/** 参考消息域条目（与 `renderOpenMessageList` 的入参同构）：只取文本与身份标签所需字段。 */
export type ReferenceMessageItem = OpenMessage & { readonly arrivalSeq?: number };

function toModelMessage(
  item: ReferenceMessageItem,
  masterOf: (userId: string | number) => boolean,
  watchedOf: (userId: string | number) => boolean,
): ModelMessage {
  return {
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
    ...(item.quoted !== undefined ? { quoted: item.quoted } : {}),
    ...(item.at !== undefined ? { at: item.at } : {}),
  };
}

export function renderReferenceBlock(
  items: readonly ReferenceMessageItem[],
  messages: MessageTable,
  masterOf: (userId: string | number) => boolean,
  watchedOf: (userId: string | number) => boolean,
  options?: {
    readonly referenceNow?: number;
    readonly recalledMessageIds?: ReadonlySet<string>;
    readonly excludedArrivalSeqs?: ReadonlySet<number>;
  },
): string {
  const recalled = options?.recalledMessageIds;
  const excluded = options?.excludedArrivalSeqs;
  const kept = items.filter((item) =>
    !(item.messageId !== undefined && recalled?.has(String(item.messageId)))
    && !(item.arrivalSeq !== undefined && excluded?.has(item.arrivalSeq)));
  if (kept.length === 0) return "";
  const lines = kept.map((item) =>
    renderMessageLine(toModelMessage(item, masterOf, watchedOf), messages, {
      guardUntrusted: true,
      ...(options?.referenceNow !== undefined ? { referenceNow: options.referenceNow } : {}),
    }));
  return [requireMessage(messages, "message_reference_header"), ...lines].join("\n");
}
