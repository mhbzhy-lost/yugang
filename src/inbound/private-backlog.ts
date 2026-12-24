import type { ChannelMessage } from "../channel/types.ts";
import type { BypassPayload } from "../qq/bypass.ts";

/** 单个私聊会话允许积压的待合并消息上限（超出时丢弃最旧一条）。 */
export const PRIVATE_BACKLOG_MAX = 20;

export interface PrivateBacklogEntry {
  readonly msg: ChannelMessage;
  readonly burstText: string;
  readonly memoryText: string;
  readonly bypass?: BypassPayload;
}

export interface PrivateBacklog {
  push(chatKey: string, entry: PrivateBacklogEntry): { size: number; dropped: number };
  take(chatKey: string): PrivateBacklogEntry[];
  has(chatKey: string): boolean;
  hasAny(): boolean;
  isPreparing(chatKey: string): boolean;
  markPreparing(chatKey: string): boolean;
  clearPreparing(chatKey: string): void;
  hasPreparing(): boolean;
  hasPendingWork(): boolean;
  scrubMessage(chatKey: string, messageId?: string | number, arrivalSeq?: number): boolean;
  clearChat(chatKey: string): number;
  clearAll(): void;
}

/** 创建零外部依赖的纯内存私聊待合并缓冲与同步准备锁。 */
export function createPrivateBacklog(opts?: { maxPerChat?: number }): PrivateBacklog {
  const maxPerChat = Math.max(1, Math.floor(opts?.maxPerChat ?? PRIVATE_BACKLOG_MAX));
  const queues = new Map<string, PrivateBacklogEntry[]>();
  const preparing = new Set<string>();

  return {
    push(chatKey, entry) {
      let queue = queues.get(chatKey);
      if (!queue) {
        queue = [];
        queues.set(chatKey, queue);
      }
      queue.push(entry);
      let dropped = 0;
      if (queue.length > maxPerChat) {
        dropped = queue.length - maxPerChat;
        queue.splice(0, dropped);
      }
      return { size: queue.length, dropped };
    },

    take(chatKey) {
      const queue = queues.get(chatKey);
      if (!queue || queue.length === 0) return [];
      queues.delete(chatKey);
      return queue;
    },

    has(chatKey) {
      const queue = queues.get(chatKey);
      return queue !== undefined && queue.length > 0;
    },

    hasAny() {
      return queues.size > 0;
    },

    isPreparing(chatKey) {
      return preparing.has(chatKey);
    },

    markPreparing(chatKey) {
      if (preparing.has(chatKey)) return false;
      preparing.add(chatKey);
      return true;
    },

    clearPreparing(chatKey) {
      preparing.delete(chatKey);
    },

    hasPreparing() {
      return preparing.size > 0;
    },

    hasPendingWork() {
      return queues.size > 0 || preparing.size > 0;
    },

    scrubMessage(chatKey, messageId, arrivalSeq) {
      const queue = queues.get(chatKey);
      if (!queue || queue.length === 0) return false;
      const targetId = messageId === undefined ? undefined : String(messageId);
      const before = queue.length;
      const kept = queue.filter((entry) => {
        if (targetId !== undefined && entry.msg.messageId !== undefined && String(entry.msg.messageId) === targetId) {
          return false;
        }
        if (arrivalSeq !== undefined && entry.msg.arrivalSeq === arrivalSeq) {
          return false;
        }
        return true;
      });
      if (kept.length === before) return false;
      if (kept.length === 0) queues.delete(chatKey);
      else queues.set(chatKey, kept);
      return true;
    },

    clearChat(chatKey) {
      const queue = queues.get(chatKey);
      if (!queue) return 0;
      queues.delete(chatKey);
      return queue.length;
    },

    clearAll() {
      queues.clear();
    },
  };
}
