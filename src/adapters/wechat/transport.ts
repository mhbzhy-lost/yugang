/**
 * 微信传输层接口（多平台计划 Task 6）：适配器（index.ts）与协议实现（ilink-transport.ts）之间的窄面。
 *
 * 传输层负责协议侧的全部机械职责：长轮询与退避、botToken 失效冷却、context_token 缓存与续签、
 * 入站媒体解密落盘（正文注入占位）、出站文本 / 图片 / 语音；适配器只做 ChannelMessage 形态转换
 * 与能力闸。入站 / 出站均以平台无关 chatKey（`wechat:private:<id>` / `wechat:group:<id>`，带人格
 * 后缀也认）为键，鉴权与门闸全部在宿主层，传输层不做。
 */
import type { ChannelImage } from "../../channel/types.ts";

/** 传输层产出的入站消息：已解密落盘、已拼好可见正文；nickname 由适配器按用户 id 兜底。 */
export interface WeChatInboundMessage {
  /** uint64 string。 */
  messageId: string;
  /** 基础会话键（无人格后缀）。 */
  chatKey: string;
  userId: string;
  /** 存在即群聊。 */
  groupId?: string;
  /** 可见正文：文本 + `[图片 <ref>]` / `[语音] 转写` 等占位。 */
  text: string;
  images: ChannelImage[];
  voiceTranscript?: string;
}

export interface WeChatTransport {
  /** 登录的 ilink bot id；未登录为空串（start 会拒绝）。 */
  readonly selfId: string;
  start(): Promise<void>;
  /** 幂等；能在长轮询挂起时立即返回。 */
  stop(): Promise<void>;
  /** 已启动且不在 -14 冷却期。 */
  isConnected(): boolean;
  onMessage(handler: (message: WeChatInboundMessage) => void): () => void;
  /** 逐条物理消息发送成功的回调（参数是基础会话键）。 */
  onSent(handler: (chatKey: string) => void): () => void;
  /** 逐条发送并滚动续签 context_token；失败抛 ChannelSendFailure（未送出 notSent / 部分成功 sentIds）。 */
  sendText(chatKey: string, texts: readonly string[]): Promise<string[]>;
  /** 本地图片读不到 → undefined；发送失败抛 ChannelSendFailure。 */
  sendImage(chatKey: string, filePath: string): Promise<string | undefined>;
  /** 仅在注入了语音编码器（SILK）时存在。 */
  sendVoice?(chatKey: string, bytes: Uint8Array): Promise<void>;
}
