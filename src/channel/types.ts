/**
 * 平台无关消息与能力模型（多平台 Spec §3.2）。
 *
 * ChannelMessage 是 QQ OneBot 入站消息（src/qq/onebot.ts 的 IncomingMessage）的真超集：
 * 逐字段保留 mentions / arrivalSeq / atOthers / images / videos / replyIds / forward / quoted /
 * cards / mediaOnly 等，QQ 适配器经 toChannelMessage 无损转换；userId / groupId / messageId
 * 统一为 string（微信 uint64 id 在 JSON 里本就是 string，不可转 number）。
 *
 * 本模块零 ../qq/ 导入（严格单向依赖）：QQ 入站纯类型在 src/qq/types.ts 以结构化方式对齐这里。
 */
import type { VideoAttachment } from "../media/inbound-video.ts";
import type { ChatKind, PlatformId } from "./address.ts";

/** 协议原始段（OneBot 段 / 未来的微信消息部件共用形态）；处理完即可清空。 */
export interface ChannelSegment {
  type: string;
  data?: Record<string, unknown>;
}

/** 已落盘的入站图片：ref 是相对 mediaRoot 的引用，进站文本里以 [图片 <ref>] 占位。 */
export interface ChannelImage {
  ref: string;
  url?: string;
  index?: number;
  isGif?: boolean;
}

/** 一处 @ 的结构化形态。字段名 qq 为被 @ 者的平台用户 id（保留 OneBot 解析口径；微信无 @ 能力）。 */
export interface ChannelMention {
  qq: string;
  /** 显示名：能拿到就用名片/昵称，拿不到就是用户 id；@全体成员 固定「全体成员」。 */
  name: string;
  /** bot = 鱼自己；other = 别人；all = @全体成员（不是点名鱼）。 */
  kind: "bot" | "other" | "all";
}

/** 分享卡片（小程序 / 结构化分享）；文本里留 [卡片#N] 占位，由宿主按 prompt 文案渲染。 */
export type MediaOnlyKind = "gif" | "sticker" | "image";

export interface ShareCard {
  title?: string;
  desc?: string;
  /** 真正能打开的链接。 */
  url?: string;
  /** 缩略图 */
  preview?: string;
}

/** QQ 小表情（face 段）的结构化引用；与 src/qq/types.ts 的 FaceSegmentRef 结构对齐（本模块零 ../qq/ 导入）。 */
export interface ChannelFaceRef {
  id: string;
  resultId?: string;
  chainCount?: number;
}

/** 商城大表情（mface 段）的结构化引用；与 src/qq/types.ts 的 MfaceSegmentRef 结构对齐。 */
export interface ChannelMfaceRef {
  emojiId: string;
  emojiPackageId?: string;
  summary?: string;
}

/** 合集里的一条子消息：只有 API 真实返回了 ID / 用户 id 才有对应字段，缺失不伪造。 */
export interface ForwardChildMessage {
  position: number;
  messageId?: number | string;
  userId?: string;
  nickname: string;
  text: string;
  images: readonly string[];
}

/** 消息列表后的合集附加段：sourceMessageId 缺失（最近合集补展开）时不渲染 [来自m:id]。 */
export interface ForwardAttachment {
  id: string;
  sourceMessageId?: number | string;
  total: number;
  children: readonly ForwardChildMessage[];
  truncated: boolean;
}

/** 直接回复水合出的引用原文；forward 在场时被引的是合集父消息（不重复展开）。 */
export interface QuotedMessage {
  id: string;
  nickname: string;
  userId: string;
  text: string;
  images: readonly string[];
  videos?: readonly VideoAttachment[];
  forward?: ForwardAttachment;
  /** 被引的这条是不是鱼自己发的（由入站解析按 self id 机械判定）：用于「接收对象」标签。 */
  fromSelf?: boolean;
}

export interface ChannelMessage {
  /** `platform:kind:id`（无人格后缀）。 */
  chatKey: string;
  platform: PlatformId;
  kind: ChatKind;
  groupId?: string;
  userId: string;
  nickname: string;
  text: string;
  mentionsBot: boolean;
  /** 所有 @ 目标的结构化形态（含 @鱼 与 @全体）；判定仍只认 mentionsBot。 */
  mentions?: ChannelMention[];
  /** 收到这条消息时分配的单调序号；入站补充是异步的，消费侧按它恢复收到顺序。 */
  arrivalSeq?: number;
  /** 消息里 @ 了别人（或 @全体）的用户 id；与 mentionsBot 互不排斥，用来防「把别人的话当叫自己」。 */
  atOthers?: string[];
  /** 与 atOthers 对齐的显示名；查不到时就是用户 id。 */
  atOtherNames?: string[];
  messageId?: string;
  /** 已落盘的图片引用；进站文本里也会带 [图片 <ref>]。 */
  images: ChannelImage[];
  /** 协议产生的附件引用，不能从普通正文反推。 */
  videos?: VideoAttachment[];
  videoSegments?: ChannelSegment[];
  /** 收消息时临时用来下载的原始段，处理完就清空。 */
  imageSegments: ChannelSegment[];
  /** reply 段引用的消息 id；debounce 据此算 quoteFromReply（回复轮挂引用）。 */
  replyIds: string[];
  /** forward 段的合集 id；不清空——gate 要用它把无 @ 的自带合集零成本拒掉。 */
  forwardIds?: string[];
  /** 结构化的当前消息合集；展开内容不进入 text。 */
  forward?: ForwardAttachment;
  /** 结构化的直接引用；引用原文不进入 text。 */
  quoted?: QuotedMessage;
  /** 这条消息是否「引用了一条合并转发合集且 @ 了鱼」——只有这种组合才展开被引合集。 */
  repliedForward?: boolean;
  cards?: ShareCard[];
  /** 纯媒体消息形态：正文只剩图片占位且带图。gif = 纯 GIF（交给静默收图轮），sticker = 静态表情包，image = 纯图片无文字。 */
  mediaOnly?: MediaOnlyKind;
  /** 语音转写（QQ：入站水合时经统一 ASR 底座转写并合入可见正文 `[语音] <文本>`，关闭或不支持时只有占位；微信：平台 ASR）。 */
  voiceTranscript?: string;
  /** 群数据采集（Phase 1）：以下元数据只采集不消费，由 QQ 适配器 toChannelMessage 的 ...rest 透传，均只在协议帧给出且有值时出现。 */
  /** 发送者在群里的身份（owner / admin / member）。 */
  senderRole?: "owner" | "admin" | "member";
  /** 发送者的群专属头衔（协议帧 sender.title 或入站管线经群成员缓存补齐；渲染成 `[头衔:…]`）。 */
  senderTitle?: string;
  /** 发送者的群名片原文（与展示名 nickname 的「card 优先」口径分开）。 */
  senderCard?: string;
  /** 发送者的 QQ 昵称原文。 */
  senderNickname?: string;
  /** 协议端消息序号（message_seq）。 */
  messageSeq?: number;
  /** 协议端消息时间（frame.time * 1000，毫秒）。 */
  eventTime?: number;
  /** 这条消息含语音段：parseEvent 阶段即写入，水合清空 recordSegments 后仍可据此落盘。 */
  hasVoice?: boolean;
  /** QQ 小表情（face 段）的结构化引用。 */
  faces?: ChannelFaceRef[];
  /** 商城大表情（mface 段）的结构化引用。 */
  mfaces?: ChannelMfaceRef[];
}

/**
 * 消费侧排序：按 arrivalSeq 升序重排；没有 arrivalSeq 的旧构造（fixture / 外部构造）
 * 原地不动，保留既有顺序。入站补充（查名片/下头像/拉合集）是异步的，
 * 处理完成顺序可能与收到顺序相反，流水必须按收到顺序给模型看。
 */
export function orderByArrival<T extends { arrivalSeq?: number; at?: number }>(list: readonly T[]): T[] {
  const slots = list
    .map((item, index) => ({ item, index }))
    .filter((slot) => slot.item.arrivalSeq !== undefined);
  const result = [...list];
  if (slots.length < 2) return result;
  const ordered = slots
    .slice()
    .sort((a, b) => (a.item.arrivalSeq ?? 0) - (b.item.arrivalSeq ?? 0) || a.index - b.index)
    .map((slot) => slot.item);
  // 只回填原本有 seq 的槽位：缺失的条目留在原位置，不会被挤走
  for (const [position, slot] of slots.entries()) result[slot.index] = ordered[position]!;
  return result;
}

/**
 * 平台能力声明：与适配器实际实现的 send* 方法严格一一对应。
 * 能力为 false 的调用不得静默降级为成功——工具面按它显式拒绝（如 react 返回 platform_unsupported_react）。
 */
/** 入站 `pos:` / `neg:` 直通段剥离后的载荷（src/qq/bypass.ts 产出）：随消息进 burst / shard，
 *  多条同类逗号合并后只透传给画图工具，绝不进入模型上下文与记忆。 */
export interface BypassPayload {
  pos?: string;
  neg?: string;
}

export interface AdapterCapabilities {
  groupChat: boolean;
  privateChat: boolean;
  react: boolean;
  quote: boolean;
  mention: boolean;
  image: boolean;
  voice: boolean;
  video: boolean;
  groupMembers: boolean;
  poke: boolean;
  forward: boolean;
  /** 以文件形式发送非媒体成品（zip / cbz / pdf 等，QQ 走 upload_*_file）；缺省视为 false，file 不为 true 的适配器不实现 sendFile。 */
  file?: boolean;
}

/** 出站附加项：quote 为被引用的消息 id（字符串），mentions 为主动 @ 的用户 id 列表。 */
export interface OutboundSendOptions {
  quote?: string;
  mentions?: readonly string[];
  /** 同一条 payload 拆出的多条文本之间的固定间隔（毫秒）：新闻多板块播报用，只作用于 sendText（整批原子排槽、不叠抖动）。 */
  itemIntervalMs?: number;
}

/**
 * 渠道发送中途失败：sentIds 为已成功发出的消息 id（部分失败只记成功条）；
 * notSent = true 表示确定一条都没送出（未连接 / token 失效），drain 据此丢弃队首而非卡死重试。
 */
export interface ChannelSendFailure extends Error {
  sentIds?: string[];
  notSent?: boolean;
}

export function createSendFailure(message: string, extra: { sentIds?: string[]; notSent?: boolean } = {}): ChannelSendFailure {
  const error = new Error(message) as ChannelSendFailure;
  if (extra.sentIds !== undefined) error.sentIds = extra.sentIds;
  if (extra.notSent !== undefined) error.notSent = extra.notSent;
  return error;
}

export function isChannelSendFailure(error: unknown): error is ChannelSendFailure {
  return error instanceof Error && ((error as ChannelSendFailure).sentIds !== undefined || (error as ChannelSendFailure).notSent !== undefined);
}
