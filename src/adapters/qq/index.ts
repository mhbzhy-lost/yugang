/**
 * QQ（OneBot v11）适配器：把 src/qq/onebot.ts 的协议客户端下沉为地位平等的 ChannelAdapter。
 *
 * 职责边界：这里只做协议侧的形态转换与委托——
 * - 入站：toChannelMessage 把 QQ 形态的 IncomingMessage（userId / groupId 为 number）无损转成
 *   平台无关的 ChannelMessage（id 统一 string，补 platform / kind）；非法会话键直接丢弃并留痕（fail closed）。
 * - 出站：按 chatKey（含人格后缀也认）剥出 QQ 群号 / 账号再委托 sendGroup / sendPrivate 等；
 *   群号非数字一律拒绝，绝不把 NaN 发给协议端。
 * - 大图改发文件：QQ 会把图片消息再压一遍，sendImage 先 stat 体积，严格大于 QQ_IMAGE_AS_FILE_THRESHOLD_BYTES
 *   （默认 6 MiB）的图只走 sendFileGroup / sendFilePrivate（只发文件、不发图片消息，也就没有 message_id）。
 *   这是 QQ 专属的出口策略，收口在本层，不泄漏到 emit / drain 或其他平台适配器。
 * - 失败语义：未连接 → 抛 notSent: true 的 ChannelSendFailure（drain 据此丢弃队首而非卡死）；
 *   发送中途失败 → 保留已成功的 sentIds（字符串化），不算整条未送出。
 *
 * 对客户端的依赖是结构化窄接口 QqOneBotClient（不 import onebot.ts 的实现闭包）：真实 OneBot 类
 * 结构化满足，test/qq-adapter.test.ts 在运行时逐项核对方法面。协议侧专属的宿主职责（视频登记簿、
 * 合集缓存、入站图片下载许可）仍由宿主直接持有 OneBot 实例，不经本适配器。
 */
import { stat } from "node:fs/promises";
import { parseChatAddress, type ChatAddress } from "../../channel/address.ts";
import type { ChannelAdapter, PokeEvent, Unsubscribe } from "../../channel/adapter.ts";
import {
  createSendFailure,
  type AdapterCapabilities,
  type ChannelMessage,
  type OutboundSendOptions,
} from "../../channel/types.ts";
import type { QqVideoSource } from "../../media/inbound-video.ts";
import type { IncomingMessage, OneBotSendFailure, SendOptions } from "../../qq/types.ts";

/** QQ 协议端能力：与下面实现的 send* / groupInfo / groupMembers / react / sendPoke / resolveVideoUrl 严格一一对应
 *  （出站 video 本期无实现，故为 false；file = sendFile 走 OneBot 现成的 upload_group_file / upload_private_file）。 */
export const QQ_CAPABILITIES: AdapterCapabilities = {
  groupChat: true,
  privateChat: true,
  react: true,
  quote: true,
  mention: true,
  image: true,
  voice: true,
  video: false,
  groupMembers: true,
  poke: true,
  forward: true,
  file: true,
};

/** 大图改发文件的体积阈值（字节）：严格大于才算大图。默认 6 MiB——QQ 对超过它的图片消息会二次压缩，改走文件形式原样发出。 */
export const QQ_IMAGE_AS_FILE_THRESHOLD_BYTES = 6 * 1024 * 1024;

/** QQ 适配器选项：大图改发文件的阈值可注入（单测用小阈值免去写 6 MiB 临时文件），缺省 QQ_IMAGE_AS_FILE_THRESHOLD_BYTES。 */
export interface QqAdapterOptions {
  imageAsFileThresholdBytes?: number;
}

/** 适配器所依赖的 OneBot 客户端面（src/qq/onebot.ts 的 OneBot 结构化满足；测试用 mock）。 */
export interface QqOneBotClient {
  /** 协议端登录账号 QQ 号；未连上为 0。 */
  readonly selfId: number;
  isConnected(): boolean;
  connect(): Promise<void>;
  close(): void;
  onMessage(handler: (msg: IncomingMessage) => void): () => void;
  onSent(handler: (chatKey: string) => void): () => void;
  onPoke(handler: (event: { groupId: number; userId: number }) => void | Promise<void>): () => void;
  sendGroup(groupId: number, texts: readonly string[], options?: SendOptions): Promise<(number | string)[]>;
  sendPrivate(userId: number, texts: readonly string[]): Promise<void>;
  sendImageGroup(groupId: number, filePath: string, options?: { quote?: number | string; mentions?: readonly string[] }): Promise<number | string | undefined>;
  sendImagePrivate(userId: number, filePath: string): Promise<void>;
  /** 以文件形式发送（upload_*_file）：大图超阈值时替代图片消息；name 缺省由客户端取路径末段文件名。 */
  sendFileGroup(groupId: number, filePath: string, name?: string): Promise<void>;
  sendFilePrivate(userId: number, filePath: string, name?: string): Promise<void>;
  sendVoiceGroup(groupId: number, bytes: Buffer): Promise<void>;
  sendVoicePrivate(userId: number, bytes: Buffer): Promise<void>;
  react(messageId: number | string, emoji: string): Promise<void>;
  sendPoke(groupId: number, userId: number): Promise<void>;
  groupInfo(groupId: number): Promise<{ name: string; count: number; owner: string } | null>;
  groupMembers(groupId: number, limit?: number): Promise<{ nickname: string; userId: string }[]>;
  videoUrl(source: QqVideoSource, groupId: number, signal?: AbortSignal): Promise<string>;
}

/** QQ 入站消息 → 平台无关 ChannelMessage：逐字段无损，userId / groupId / messageId 统一 string。 */
export function toChannelMessage(msg: IncomingMessage): ChannelMessage {
  const address = parseChatAddress(msg.chatKey);
  if (address === undefined || address.platform !== "qq") throw new Error(`QQ 入站会话键非法：${msg.chatKey}`);
  // 除三个转 string 的 id 外全部经 ...rest 无损透传——含群数据采集（Phase 1）的 senderRole / senderCard / senderNickname /
  // messageSeq / eventTime / hasVoice / faces / mfaces；这里不要改成逐字段显式构造，否则新字段会静默丢失。
  const { groupId, userId, messageId, ...rest } = msg;
  return {
    ...rest,
    chatKey: address.chatKey,
    platform: "qq",
    kind: address.kind,
    userId: String(userId),
    ...(groupId !== undefined ? { groupId: String(groupId) } : {}),
    ...(messageId !== undefined ? { messageId: String(messageId) } : {}),
  };
}

/** 解析 QQ 会话键（先剥人格后缀）：非 QQ / 非法键 fail closed（notSent，不猜、不产 NaN）。 */
function qqAddressOf(chatKey: string): ChatAddress {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.platform !== "qq") {
    throw createSendFailure(`QQ 会话键非法：${chatKey}`, { notSent: true });
  }
  return address;
}

/** QQ 群号 / 账号必须是纯数字串（存量数据与协议要求）；其它形态拒绝而非转成 NaN。 */
function qqNumberOf(id: string, what: string): number {
  if (!/^\d+$/.test(id)) throw createSendFailure(`QQ ${what}非法：${id}`, { notSent: true });
  return Number(id);
}

/** OneBot 发送错误 → ChannelSendFailure：带 sentIds（字符串化）/ notSent 的才转换，其它原样抛出。 */
function toChannelFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const failure = error as OneBotSendFailure & { notSent?: boolean };
  if (failure.sentIds === undefined && failure.notSent !== true) return error;
  const converted = createSendFailure(error.message, {
    ...(failure.sentIds !== undefined ? { sentIds: failure.sentIds.map(String) } : {}),
    ...(failure.notSent === true ? { notSent: true } : {}),
  });
  return converted;
}

export function createQqAdapter(client: QqOneBotClient, options: QqAdapterOptions = {}): ChannelAdapter {
  const assertConnected = (): void => {
    if (!client.isConnected()) throw createSendFailure("QQ 未连接", { notSent: true });
  };
  /** 文本条的出站附加项：quote / mentions / itemIntervalMs（新闻多板块固定间隔，整批原子排槽）。 */
  const textSendOptionsOf = (options?: OutboundSendOptions): SendOptions => ({
    ...(options?.quote !== undefined ? { quote: options.quote } : {}),
    ...(options?.mentions !== undefined ? { mentions: options.mentions } : {}),
    ...(options?.itemIntervalMs !== undefined ? { itemIntervalMs: options.itemIntervalMs } : {}),
  });
  /** 图片的出站附加项只有 quote / mentions：itemIntervalMs 是多条文本之间的间隔，图片消息绝不透传。 */
  const imageSendOptionsOf = (options?: OutboundSendOptions): { quote?: number | string; mentions?: readonly string[] } => ({
    ...(options?.quote !== undefined ? { quote: options.quote } : {}),
    ...(options?.mentions !== undefined ? { mentions: options.mentions } : {}),
  });
  const imageAsFileThresholdBytes = options.imageAsFileThresholdBytes ?? QQ_IMAGE_AS_FILE_THRESHOLD_BYTES;
  /** 大图判定：体积严格大于阈值才改发文件。stat 失败（文件不存在等）原样抛出，与原先 sendImage* 内 readFile 失败同语义。 */
  const exceedsImageThreshold = async (filePath: string): Promise<boolean> => (await stat(filePath)).size > imageAsFileThresholdBytes;

  return {
    platform: "qq",
    capabilities: QQ_CAPABILITIES,
    get selfId(): string {
      return client.selfId > 0 ? String(client.selfId) : "";
    },

    start() {
      return client.connect();
    },

    async stop() {
      client.close();
    },

    isConnected() {
      return client.isConnected();
    },

    onMessage(handler): Unsubscribe {
      return client.onMessage((raw) => {
        let message: ChannelMessage;
        try {
          message = toChannelMessage(raw);
        } catch (error) {
          console.error("[鱼缸] QQ 入站会话键非法，已丢弃", error instanceof Error ? error.message : error);
          return;
        }
        handler(message);
      });
    },

    onSent(handler): Unsubscribe {
      return client.onSent(handler);
    },

    onPoke(handler): Unsubscribe {
      return client.onPoke(({ groupId, userId }) => {
        const event: PokeEvent = { chatKey: `qq:group:${groupId}`, userId: String(userId), targetId: String(client.selfId) };
        handler(event);
      });
    },

    async sendText(chatKey, texts, options) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      try {
        if (address.kind === "group") {
          const ids = await client.sendGroup(qqNumberOf(address.id, "群号"), texts, textSendOptionsOf(options));
          return ids.map(String);
        }
        await client.sendPrivate(qqNumberOf(address.id, "账号"), texts);
        return [];
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    async sendImage(chatKey, filePath, options) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      try {
        if (address.kind === "group") {
          const groupId = qqNumberOf(address.id, "群号");
          if (await exceedsImageThreshold(filePath)) {
            await client.sendFileGroup(groupId, filePath);
            return undefined;
          }
          const id = await client.sendImageGroup(groupId, filePath, imageSendOptionsOf(options));
          return id === undefined ? undefined : String(id);
        }
        const userId = qqNumberOf(address.id, "账号");
        if (await exceedsImageThreshold(filePath)) {
          await client.sendFilePrivate(userId, filePath);
          return undefined;
        }
        await client.sendImagePrivate(userId, filePath);
        return undefined;
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    async sendVoice(chatKey, bytes) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      try {
        if (address.kind === "group") await client.sendVoiceGroup(qqNumberOf(address.id, "群号"), buffer);
        else await client.sendVoicePrivate(qqNumberOf(address.id, "账号"), buffer);
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    /** 以文件形式发送（zip / cbz / pdf 等成品）：群聊走 sendFileGroup、私聊走 sendFilePrivate；name 原样透传（缺省由客户端取路径末段）。 */
    async sendFile(chatKey, filePath, name) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      try {
        if (address.kind === "group") await client.sendFileGroup(qqNumberOf(address.id, "群号"), filePath, name);
        else await client.sendFilePrivate(qqNumberOf(address.id, "账号"), filePath, name);
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    async react(chatKey, messageId, emoji) {
      qqAddressOf(chatKey);
      assertConnected();
      try {
        // QQ 消息 id 是 int32：字符串形态在委托前还原为 number，保持协议线上格式不变
        await client.react(/^\d+$/.test(messageId) ? Number(messageId) : messageId, emoji);
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    async sendPoke(chatKey, userId) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      try {
        await client.sendPoke(qqNumberOf(address.id, "群号"), qqNumberOf(String(userId), "账号"));
      } catch (error) {
        throw toChannelFailure(error);
      }
    },

    async groupInfo(chatKey) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      return client.groupInfo(qqNumberOf(address.id, "群号"));
    },

    async groupMembers(chatKey, limit) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      return client.groupMembers(qqNumberOf(address.id, "群号"), limit);
    },

    async resolveVideoUrl(chatKey, source, signal) {
      const address = qqAddressOf(chatKey);
      assertConnected();
      return client.videoUrl(source as unknown as QqVideoSource, qqNumberOf(address.id, "群号"), signal);
    },
  };
}
