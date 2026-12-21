/**
 * 微信（官方 iLink）ChannelAdapter（多平台计划 Task 6）：与 QQ 平等的平台适配器。
 *
 * 职责边界：协议侧全部在 WeChatTransport（ilink-transport.ts），这里只做
 *   - 入站 WeChatInboundMessage → 平台无关 ChannelMessage（昵称以用户 id 兜底，mentionsBot 恒 false）；
 *   - 能力闸：群聊在 groupChat:false 下入站 fail closed（记日志、不下发、不建会话），出站按能力拒绝；
 *   - 出站委托（quote / mentions / react / poke 等不支持项不假装成功，由宿主按 capabilities 显式拒绝）。
 *
 * voice 能力按传输层是否暴露 sendVoice 自动收敛（本期无 SILK 编码器 → false，模型不会被白耗语音额度）；
 * 显式传入的 capabilities 覆盖优先。鉴权、门闸、防抖全部在宿主层，这里不写。
 */
import type { ChannelAdapter } from "../../channel/adapter.ts";
import { parseChatAddress } from "../../channel/address.ts";
import { createSendFailure, type AdapterCapabilities, type ChannelMessage } from "../../channel/types.ts";
import type { WeChatInboundMessage, WeChatTransport } from "./transport.ts";

/** iLink 协议能力声明：私聊文本 / 图片 / 语音 / 平台 ASR 转写；无群聊、无表情回应、无引用与 @、无文件发送。 */
export const WECHAT_ILINK_CAPABILITIES: AdapterCapabilities = {
  groupChat: false,
  privateChat: true,
  react: false,
  quote: false,
  mention: false,
  image: true,
  voice: true,
  video: false,
  groupMembers: false,
  poke: false,
  forward: false,
  file: false,
};

function toChannelMessage(message: WeChatInboundMessage, kind: "group" | "private", groupId: string | undefined): ChannelMessage {
  return {
    chatKey: message.chatKey,
    platform: "wechat",
    kind,
    ...(groupId !== undefined ? { groupId } : {}),
    userId: message.userId,
    nickname: message.userId,
    text: message.text,
    mentionsBot: false,
    messageId: message.messageId,
    images: message.images,
    imageSegments: [],
    replyIds: [],
    ...(message.voiceTranscript !== undefined ? { voiceTranscript: message.voiceTranscript } : {}),
  };
}

export function createWeChatAdapter(transport: WeChatTransport, capabilities?: Partial<AdapterCapabilities>): ChannelAdapter {
  const caps: AdapterCapabilities = {
    ...WECHAT_ILINK_CAPABILITIES,
    voice: transport.sendVoice !== undefined,
    ...capabilities,
  };
  const messageHandlers = new Set<(message: ChannelMessage) => void>();
  const sentHandlers = new Set<(chatKey: string) => void>();

  transport.onMessage((message) => {
    const address = parseChatAddress(message.chatKey);
    if (address === undefined) return;
    const supported = address.kind === "group" ? caps.groupChat : caps.privateChat;
    if (!supported) {
      console.warn(`[微信] 不支持${address.kind === "group" ? "群聊" : "私聊"}，已拒绝入站 ${message.chatKey}`);
      return;
    }
    const channelMessage = toChannelMessage(message, address.kind, message.groupId);
    for (const handler of messageHandlers) handler(channelMessage);
  });
  transport.onSent((chatKey) => {
    for (const handler of sentHandlers) handler(chatKey);
  });

  /** 出站前的能力与键校验：不支持 / 非法目标一律 notSent（drain 丢弃队首，不卡死）。 */
  const assertSendable = (chatKey: string, capability: "privateChat" | "groupChat" | "image" | "voice"): void => {
    const address = parseChatAddress(chatKey);
    if (address === undefined || address.platform !== "wechat") {
      throw createSendFailure(`微信会话键非法：${chatKey}`, { notSent: true });
    }
    const chatSupported = address.kind === "group" ? caps.groupChat : caps.privateChat;
    if (!chatSupported || !caps[capability]) {
      throw createSendFailure(`微信不支持 ${address.kind}/${capability} 发送：${chatKey}`, { notSent: true });
    }
  };

  const adapter: ChannelAdapter = {
    platform: "wechat",
    capabilities: caps,
    selfId: transport.selfId,
    start: () => transport.start(),
    stop: () => transport.stop(),
    isConnected: () => transport.isConnected(),
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    onSent(handler) {
      sentHandlers.add(handler);
      return () => {
        sentHandlers.delete(handler);
      };
    },
    async sendText(chatKey, texts, _options) {
      assertSendable(chatKey, addressKindOf(chatKey) === "group" ? "groupChat" : "privateChat");
      return transport.sendText(chatKey, texts);
    },
    async sendImage(chatKey, filePath, _options) {
      assertSendable(chatKey, "image");
      return transport.sendImage(chatKey, filePath);
    },
  };
  if (transport.sendVoice) {
    adapter.sendVoice = async (chatKey, bytes) => {
      assertSendable(chatKey, "voice");
      await transport.sendVoice!(chatKey, bytes);
    };
  }
  return adapter;
}

function addressKindOf(chatKey: string): "group" | "private" | undefined {
  return parseChatAddress(chatKey)?.kind;
}
