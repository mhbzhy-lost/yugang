/**
 * QQ OneBot v11 入站纯类型（叶模块，2026-12 多平台改造）：只依赖平台无关层与媒体附件类型，
 * 不被 WebSocket 客户端实现（src/qq/onebot.ts）拖进类型闭包——src/adapters/qq 的
 * toChannelMessage 只需要这里的类型就能把 QQ 入站转成平台无关的 ChannelMessage。
 *
 * QQ 的 userId / groupId 保持协议原样的 number，messageId 为 number | string；跨平台消费
 * （string | number 已归一的防抖 / 门闸 / 渲染）结构化满足 src/channel/debounce.ts 的 DebounceMessage。
 * 图片 / @ / 卡片的形状直接复用 channel 层定义（字段逐一对齐，IncomingMessage 是 ChannelMessage 的 QQ 形态）。
 */
import type { ChannelImage, ChannelMention, ForwardAttachment, MediaOnlyKind, QuotedMessage, ShareCard as ChannelShareCard } from "../channel/types.ts";
export type { MediaOnlyKind } from "../channel/types.ts";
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

/** QQ 小表情（face 段）的结构化引用：id 为表情 id；resultId / chainCount 仅在协议端给出时带上（超级表情 / 连击）。 */
export interface FaceSegmentRef {
  id: string;
  resultId?: string;
  chainCount?: number;
}

/** 商城大表情（mface 段）的结构化引用（emojiId ← emoji_id，emojiPackageId ← emoji_package_id）。 */
export interface MfaceSegmentRef {
  emojiId: string;
  emojiPackageId?: string;
  summary?: string;
}

/** 群消息表情回应里的一位回应者（emojiId / emojiType 为 NapCat 扩展，缺省省略）。 */
export interface GroupEmojiLike {
  userId?: string;
  emojiId?: string;
  emojiType?: string;
}

/** 落盘的 12 类群通知：recall / 表情回应 / 精华 / 成员增减 / 群名片 / 禁言 / 管理员 / 戳一戳 / 头衔 / 群名 / 群文件上传。 */
export type GroupNoticeKind =
  | "group_recall"
  | "group_msg_emoji_like"
  | "essence"
  | "group_increase"
  | "group_decrease"
  | "group_card"
  | "group_ban"
  | "group_admin"
  | "poke"
  | "title"
  | "group_name"
  | "group_upload";

/**
 * 群 notice 事件的结构化形态（src/records/events.ts 按行写入 var/events/<day>/qq_group_<groupId>.jsonl）。
 * 所有可选字段只在协议帧给出且非空时写入；名称类字段（title / cardOld / cardNew / nameNew / fileName）≤ 500 字符，
 * rawInfo ≤ 2000 字符，likes ≤ 50 项——畸形巨型载荷由 parseGroupNotice 机械截断，绝不原样落盘。
 */
export interface GroupNoticeEvent {
  /** 宿主收到该帧的本地时钟（毫秒）；流水按 localDay(at) 切日。 */
  at: number;
  kind: GroupNoticeKind;
  /** 纯数字群号；非纯数字的帧在解析层直接丢弃。 */
  groupId: string;
  /** 事件主体（被撤回者 / 新成员 / 离群者 / 改名片者 / 被禁言者 / 被任免者 / 戳人者 / 上传者 / 消息原作者）的 QQ 号。 */
  userId?: string;
  /** 被作用对象（被戳者）的 QQ 号。 */
  targetId?: string;
  /** 操作者（撤回者 / 邀请人 / 踢人者 / 禁言者 / 设精华者）的 QQ 号；与 userId 相同或缺失时省略。 */
  operatorId?: string;
  messageId?: string;
  /** 协议子类型：approve / invite；leave / kick / kick_me；ban / lift_ban；set / unset；add / delete。 */
  subType?: string;
  /** 禁言时长（毫秒；协议给的 duration 秒 × 1000）。 */
  durationMs?: number;
  cardOld?: string;
  cardNew?: string;
  /** notify/group_name 的新群名。 */
  nameNew?: string;
  /** notify/title 的新头衔。 */
  title?: string;
  /** group_upload 的文件名。 */
  fileName?: string;
  /** group_msg_emoji_like 的回应列表（≤ 50 项）。 */
  likes?: GroupEmojiLike[];
  /** notify/poke 的 NapCat 扩展 raw_info（≤ 2000 字符）。 */
  rawInfo?: string;
}

/** 私聊撤回通知的结构化形态（notice_type = friend_recall）；宿主据此落撤回墓碑（src/records/recall-tombstones.ts）。 */
export interface FriendRecallEvent {
  /** 宿主收到该帧的本地时钟（毫秒）。 */
  at: number;
  kind: "friend_recall";
  /** 撤回者（即私聊对方）的 QQ 号；纯数字。 */
  userId: string;
  /** 被撤回的消息 id。 */
  messageId: string;
}

/** OneBot v11 上行事件帧（消息 / 戳一戳 / 文件上传等 notice）。 */
export interface OneBotEvent {
  post_type?: string;
  notice_type?: string;
  sub_type?: string;
  message_type?: "group" | "private";
  self_id?: number;
  user_id?: number;
  sender_id?: number;
  operator_id?: number;
  group_id?: number;
  message_seq?: number | string;
  time?: number;
  target_id?: number;
  file?: { id?: string; name?: string; size?: number; busid?: number };
  message_id?: number | string;
  card_old?: string;
  card_new?: string;
  name_new?: string;
  title?: string;
  duration?: number;
  likes?: unknown;
  raw_info?: unknown;
  raw_message?: string;
  message?: string | OneBotSegment[];
  sender?: { nickname?: string; card?: string; role?: string; title?: string };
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
  mediaOnly?: MediaOnlyKind;
  /** 主消息语音的转写文本（多段用空格拼接）：统一 ASR 底座在入站水合时填入，正文同步替换为 [语音] 文本。 */
  voiceTranscript?: string;
  /** 群数据采集（Phase 1）：以下字段只采集不消费，均只在协议帧给出且有值时写入。 */
  /** 发送者在群里的身份（owner / admin / member）。 */
  senderRole?: "owner" | "admin" | "member";
  /** 发送者的群专属头衔（协议帧 sender.title，trim + 32 码点；线上 NapCat 消息帧通常不带，由入站管线经群成员缓存补齐）。 */
  senderTitle?: string;
  /** 发送者的群名片原文（与展示名 nickname 的「card 优先」口径分开，改名片即断链的问题由此解决）。 */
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
  faces?: FaceSegmentRef[];
  /** 商城大表情（mface 段）的结构化引用。 */
  mfaces?: MfaceSegmentRef[];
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
  /** 多条文本之间的固定间隔（毫秒）：有限非负数即整批原子排槽（首条守全局配速、其后按固定间隔、不叠 delayMs 抖动），
 *  并发普通发送一律排在整批之后；新闻多板块播报用。 */
  itemIntervalMs?: number;
}

/** 发送中途失败：已成功发出的 QQ 消息 id 挂在 sentIds 上（部分失败只记成功条，/评 定位链路消费）。 */
export interface OneBotSendFailure extends Error {
  sentIds?: (number | string)[];
}

/**
 * get_msg / get_group_msg_history 的单条消息（snake_case 原样保留，未知字段一并透传；只把 id 类字段归一为字符串）。
 * 供 Phase 2 消息截图与群数据采集复用，不进入主鱼上下文。
 */
export interface RawOneBotMessage {
  message_id: string;
  message_seq?: number;
  time?: number;
  group_id?: string;
  group_name?: string;
  user_id?: string;
  message_type?: string;
  sender?: {
    user_id?: string;
    nickname?: string;
    card?: string;
    role?: "owner" | "admin" | "member";
    title?: string;
  };
  message: OneBotSegment[] | string;
  raw_message?: string;
  emoji_likes_list?: { emoji_id: string; emoji_type?: string; count: number }[];
}

/** 群成员全量档案（get_group_member_list 逐项归一化，线上实测的 18 字段；不做逐人拉取）。 */
export interface GroupMemberRecord {
  groupId: string;
  userId: string;
  nickname: string;
  card: string;
  role: "owner" | "admin" | "member";
  title: string;
  level: string;
  qqLevel: number;
  sex: string;
  age: number;
  area: string;
  joinTime: number;
  lastSentTime: number;
  titleExpireTime: number;
  shutUpTimestamp: number;
  unfriendly: boolean;
  cardChangeable: boolean;
  isRobot: boolean;
}

/** 群精华消息元信息（get_essence_msg_list 逐项归一化；content 段压平为 ≤ 300 字单行 preview）。 */
export interface EssenceMessageRecord {
  messageId: string;
  senderId: string;
  senderNickname: string;
  senderTime: number;
  operatorId: string;
  operatorNickname: string;
  operatorTime: number;
  preview: string;
}

/**
 * 群相册单项：协议返回的原始字段原样保留（snake_case，键名随 NapCat 版本浮动，不臆造归一字段），
 * 只补归一化的 albumId（album_id ?? qun_album_id ?? albumId ?? id，都拿不到为空串）供分页去重与下游引用。
 */
export interface GroupAlbumRecord extends Record<string, unknown> {
  albumId: string;
}
