/**
 * QQ OneBot v11 入站纯类型（叶模块，2026-12 多平台改造）：只依赖平台无关层与媒体附件类型，
 * 不被 WebSocket 客户端实现（src/qq/onebot.ts）拖进类型闭包——src/adapters/qq 的
 * toChannelMessage 只需要这里的类型就能把 QQ 入站转成平台无关的 ChannelMessage。
 *
 * QQ 的 userId / groupId 保持协议原样的 number，messageId 为 number | string；跨平台消费
 * （string | number 已归一的防抖 / 门闸 / 渲染）结构化满足 src/channel/debounce.ts 的 DebounceMessage。
 * 图片 / @ / 卡片的形状直接复用 channel 层定义（字段逐一对齐，IncomingMessage 是 ChannelMessage 的 QQ 形态）。
 */
import type { ChannelImage, ChannelMention, ForwardAttachment, QuotedMessage, ShareCard as ChannelShareCard } from "../channel/types.ts";
import type { VideoAttachment } from "../media/inbound-video.ts";

/** 已落盘的入站图片（ref 为相对 mediaRoot 的引用）；形状与 channel 层 ChannelImage 一致。 */
export type IncomingImage = ChannelImage;

/** 一处 @ 在入站消息里的结构化形态；兼容字段（mentionsBot / atOthers）仍保留给老消费方。 */
export type IncomingMention = ChannelMention;

/** QQ 分享卡片（小程序 com.tencent.miniapp_01 / structmsg 都覆盖）；字段与 channel 层 ShareCard 一致。 */
export type ShareCard = ChannelShareCard;

/** OneBot 消息段（at / image / record / video / file / reply / forward / json …）。 */
export interface OneBotSegment {
  type: string;
  data?: Record<string, unknown>;
}

/** OneBot v11 上行事件帧（消息 / 戳一戳 / 文件上传等 notice）。 */
export interface OneBotEvent {
  post_type?: string;
  notice_type?: string;
  sub_type?: string;
  message_type?: "group" | "private";
  self_id?: number;
  user_id?: number;
  group_id?: number;
  target_id?: number;
  file?: { id?: string; name?: string; size?: number; busid?: number };
  message_id?: number | string;
  raw_message?: string;
  message?: string | OneBotSegment[];
  sender?: { nickname?: string; card?: string; role?: string };
}

export type IncomingMessage = {
  chatKey: string; // qq:group:<id> | qq:private:<id>
  groupId?: number;
  userId: number;
  nickname: string;
  text: string;
  mentionsBot: boolean;
  /** 所有 @ 目标的结构化形态（含 @鱼 与 @全体）；判定仍只认 mentionsBot。 */
  mentions?: IncomingMention[];
  /** 收到这条消息帧时分配的单调序号；入站补充是异步的，消费侧按它恢复收到顺序。 */
  arrivalSeq?: number;
  /** 消息里 @ 了别人（或 @全体）的 QQ 号；与 mentionsBot 互不排斥，用来防「把别人的话当叫自己」。 */
  atOthers?: string[];
  /** 与 atOthers 对齐的显示名（群里查到的名片/昵称）；查不到时是 QQ 号。 */
  atOtherNames?: string[];
  messageId?: number | string;
  /** 已落盘的图片引用；进站文本里也会带 [图片 inbound/xxx.png]。 */
  images: IncomingImage[];
  /** 协议产生的附件引用，不能从普通正文反推。 */
  videos?: VideoAttachment[];
  videoSegments?: OneBotSegment[];
  /** 收消息时临时保存的语音段（record）：异步水合转写后清空，同步阶段正文里留 [语音#N] 占位。 */
  recordSegments?: OneBotSegment[];
  /** 收消息时临时用来下载的原始段，处理完就清空。 */
  imageSegments: OneBotSegment[];
  /** reply 段引用的消息 id；#onFrame 据此水合结构化 quoted（不再替换文本占位），
   * id 本身保留给 debounce 算 quoteFromReply（回复轮挂引用）。 */
  replyIds: string[];
  /** forward 段的合集 id；不清空——gate 要用它把无 @ 的自带合集零成本拒掉。 */
  forwardIds?: string[];
  /** 结构化的当前消息合集；展开内容不进入 text。 */
  forward?: ForwardAttachment;
  /** 结构化的直接引用；引用原文不进入 text。 */
  quoted?: QuotedMessage;
  /** 这条消息是否「引用了一条合并转发合集且 @ 了鱼」——只有这种组合才展开被引合集；
   *  单纯的引用在闸上按非 @ 消息处理（主人定案 2026-11-04：看合集得 @）。 */
  repliedForward?: boolean;
  /** 分享卡片（小程序 / 结构化分享）；文本里留 [卡片#N] 占位，由宿主按 prompt 文案渲染。 */
  cards?: ShareCard[];
  /** 纯媒体消息形态（next 的积压/shard 过滤消费，legacy 不看）：正文只剩图片占位且带图。
 *  gif = 纯 GIF（交给静默收图轮），image = 纯图片无文字；解析层就能判，不依赖异步下载。 */
  mediaOnly?: "gif" | "image";
  /** 主消息语音的转写文本（多段用空格拼接）：统一 ASR 底座在入站水合时填入，正文同步替换为 [语音] 文本。 */
  voiceTranscript?: string;
};

export interface SendOptions {
  quote?: number | string;
  /**
   * 主动 @ 的 QQ 号：只挂在第一条文本上（顺序 quote → at → text）。
   * 号码合法性、身份闸与群成员校验都在出口层（say_*）做完，这里只负责拼段。
   */
  mentions?: readonly string[];
  /** 每条之间的抖动延迟，由宿主决定，模型管不着。 */
  delayMs?: () => number;
}

/** 发送中途失败：已成功发出的 QQ 消息 id 挂在 sentIds 上（部分失败只记成功条，/评 定位链路消费）。 */
export interface OneBotSendFailure extends Error {
  sentIds?: (number | string)[];
}
