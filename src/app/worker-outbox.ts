/**
 * Worker 出站适配（从 src/app/runtime.ts 抽离，守住 runtime.ts LOC 棘轮）：
 * 把 `WorkerHostDeps.enqueueOutbox` 的松散 item 归一化后落到主鱼唯一主动出口（`fish.enqueue`），
 * 并立即驱动 drain；只有显式 `recordTranscript: true` 才入账原话簿。
 */
import type { WorkerHostDeps, WorkerOutboxItem } from "../worker/types.ts";

export interface WorkerOutboxHost {
  /** chatKey → 会话（主鱼 `sessions.conversationFor`）。 */
  readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
  /** 唯一主动出口（`fish.enqueue`）。 */
  readonly enqueue: (
    conversationId: never,
    payload: never,
    options?: { readonly recordTranscript?: boolean },
  ) => unknown;
  /** 入队后立即驱动 drain。 */
  readonly drain: () => Promise<void>;
}

/** 生成 `WorkerHostDeps.enqueueOutbox`：文件成品与展示名、主动 @、引用目标必须与 outbox 一起落盘。 */
export function createWorkerOutboxEnqueuer(
  host: WorkerOutboxHost,
): NonNullable<WorkerHostDeps["enqueueOutbox"]> {
  return async (item: WorkerOutboxItem) => {
    const chatKey = typeof item.chatKey === "string" ? item.chatKey : "";
    if (!chatKey) return;
    const conv = await host.conversationFor(chatKey);
    const items = Array.isArray(item.items) ? (item.items as string[]) : typeof item.text === "string" ? [item.text] : [];
    const media = typeof item.mediaRef === "string" ? item.mediaRef : typeof item.media === "string" ? item.media : undefined;
    // 漏一个字段，重启补发或 drain 时就会把整条消息丢一半。
    const file = typeof item.file === "string" && item.file.length > 0 ? item.file : undefined;
    const fileName = typeof item.fileName === "string" && item.fileName.length > 0 ? item.fileName : undefined;
    const mentions = Array.isArray(item.mentions)
      ? (item.mentions as unknown[]).filter((m): m is string => typeof m === "string" && m.length > 0)
      : [];
    const quoteId = typeof item.quoteId === "string" || typeof item.quoteId === "number" ? item.quoteId : undefined;
    const key = typeof item.key === "string" ? item.key : `worker:${Date.now().toString(36)}`;
    await host.enqueue(
      conv.id as never,
      {
        items,
        quote: item.quote === true,
        ...(media ? { media } : {}),
        ...(file ? { file } : {}),
        ...(fileName ? { fileName } : {}),
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(quoteId !== undefined ? { quoteId } : {}),
        at: Date.now(),
        key,
      } as never,
      // 只有显式 true 才入账原话簿；direct 直出（/do 与 Router → Worker）绝不传。
      item.recordTranscript === true ? { recordTranscript: true } : undefined,
    );
    await host.drain();
  };
}
