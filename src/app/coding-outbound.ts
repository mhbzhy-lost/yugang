import type { ConversationId } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";

/**
 * dispatch_coding 专家直发出站（2026-12-22 主鱼瘦身计划 Task 1）：fish.enqueue 后立即 drain，第三参**不传**——coding 回答不写
 * fish.outbound、不进主鱼 transcript 与长期记忆（与画师直发 deliverDrawnOutbound 写 transcript 刻意不同）。
 * 独立于 boot.ts 的零副作用模块：boot.ts 的依赖链会加载 config/models.json，单测在无凭据 worktree 只能从这里导入做动态守卫。
 */
export function createCodingOutboundDeliver(getFish: () => Fish, drainLoop: () => Promise<void>) {
  return async (conversationId: ConversationId, payload: OutboundPayload): Promise<void> => {
    await getFish().enqueue(conversationId, payload);
    await drainLoop();
  };
}
