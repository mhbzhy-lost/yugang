/**
 * 群消息的 10 秒静默合并与整组上下文渲染已上提为平台无关模块（src/channel/debounce.ts）；
 * 这里是薄 re-export，保留既有导入路径，并把泛型锚点钉在 QQ 的 IncomingMessage 上
 * （userId 为协议原样的 number；归一化与判定都在 src/channel/debounce.ts）。
 */
import type { IncomingMessage } from "./onebot.ts";
import {
  createDebouncer as createChannelDebouncer,
  type BurstInput as ChannelBurstInput,
  type BurstMessage as ChannelBurstMessage,
  type Debouncer as ChannelDebouncer,
  type DebouncerOptions as ChannelDebouncerOptions,
  type DebounceTimer as ChannelDebounceTimer,
  type PendingBurst as ChannelPendingBurst,
  type RecentChatMessage as ChannelRecentChatMessage,
} from "../channel/debounce.ts";

export { backgroundFor, mergeBurstPayload, mergeBypassPayloads, selectBackgroundMessages, senderHistoryFor, withContext, DEBOUNCE_WINDOW_MS } from "../channel/debounce.ts";
export type { ContextOptions, RoundContext, SeenMessage } from "../channel/debounce.ts";
export type RecentChatMessage = ChannelRecentChatMessage;
export type BurstMessage = ChannelBurstMessage;
export type DebounceTimer = ChannelDebounceTimer;
export type PendingBurst = ChannelPendingBurst<IncomingMessage>;
export type BurstInput = ChannelBurstInput<IncomingMessage>;
export type DebouncerOptions = ChannelDebouncerOptions<IncomingMessage>;
export type Debouncer = ChannelDebouncer<IncomingMessage>;
export const createDebouncer: (options: DebouncerOptions) => Debouncer = createChannelDebouncer;
