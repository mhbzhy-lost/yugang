/**
 * 平台平等适配器接口（多平台 Spec §3.3）。
 *
 * QQ（OneBot v11）与微信（官方 iLink）实现同一套 ChannelAdapter，经 AdapterRegistry 注册，
 * 可同时在线并发服务。适配器只负责协议侧：生命周期、入站订阅、出站投递与群信息扩展；
 * 鉴权、门闸、防抖、渲染、主人闸全部在平台无关的宿主层，适配器里不许再写一遍。
 *
 * - chatKey 入参一律带人格后缀也认（适配器内部先经 baseChatKey 剥离再取 id）。
 * - 发送失败必须抛 ChannelSendFailure：部分成功带 sentIds（只记成功条），确定未送出带 notSent: true。
 * - 能力为 false 的方法可以是 undefined；宿主在调用前先看 capabilities，不得依赖 TypeError 兜底。
 */
import type { PlatformId } from "./address.ts";
import type { AdapterCapabilities, ChannelMessage, OutboundSendOptions } from "./types.ts";

/** 戳一戳事件：chatKey 为所在会话，userId 为发起者，targetId 为被戳者（鱼自己时等于 selfId）。 */
export interface PokeEvent {
  chatKey: string;
  userId: string;
  targetId: string;
}

export type Unsubscribe = () => void;

export interface ChannelAdapter {
  readonly platform: PlatformId;
  readonly capabilities: AdapterCapabilities;
  /** 协议端登录账号 id（字符串；未连上时可为空串）。 */
  readonly selfId: string;

  /** 连接协议端；连不上直接抛错（由注册表 startAll 隔离，不拖垮其它平台）。 */
  start(): Promise<void>;
  /** 断开并停止重连；幂等。 */
  stop(): Promise<void>;
  isConnected(): boolean;

  /** 入站消息订阅；返回退订函数。 */
  onMessage(handler: (message: ChannelMessage) => void): Unsubscribe;
  /** 每条物理消息实际发送成功的回调（参数是会话键）：宿主用它逐条置末条自言标记。 */
  onSent(handler: (chatKey: string) => void): Unsubscribe;
  /** 戳一戳事件订阅；宿主负责校验群域与回戳。 */
  onPoke?(handler: (event: PokeEvent) => void | Promise<void>): Unsubscribe;

  /** 发文本（可拆多条）：返回已发出的消息 id（平台不返回 id 时为空数组）。 */
  sendText(chatKey: string, texts: readonly string[], options?: OutboundSendOptions): Promise<string[]>;
  /** 发本地图片：返回消息 id（平台不返回时 undefined）。 */
  sendImage(chatKey: string, filePath: string, options?: OutboundSendOptions): Promise<string | undefined>;
  /** 发语音（voice: false 的适配器不实现）。 */
  sendVoice?(chatKey: string, bytes: Uint8Array): Promise<void>;
  /** 发文件（file 能力缺省 / false 的适配器不实现）：filePath 为宿主绝对路径，name 为对端展示的文件名（可选）。 */
  sendFile?(chatKey: string, filePath: string, name?: string): Promise<void>;
  /** 给某条消息贴表情回应（react: false 的适配器不实现）。 */
  react?(chatKey: string, messageId: string, emoji: string): Promise<void>;
  /** 戳一戳（poke: false 的适配器不实现）。 */
  sendPoke?(chatKey: string, userId: string): Promise<void>;

  groupInfo?(chatKey: string): Promise<{ name: string; count: number; owner: string } | null>;
  groupMembers?(chatKey: string, limit?: number): Promise<{ nickname: string; userId: string }[]>;
  /**
   * 入站视频的协议侧地址刷新：source 是视频登记簿（InboundVideoStore）里的协议来源记录
   * （QQ 为 QqVideoSource 形状），由适配器按各自协议换回可下载 URL。
   */
  resolveVideoUrl?(chatKey: string, source: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<string>;
}
