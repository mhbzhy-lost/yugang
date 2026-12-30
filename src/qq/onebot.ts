/**
 * 极简 OneBot v11 客户端（零依赖，用 Node 内置 WebSocket）。
 * 只做这个项目需要的事：收消息、发消息（可拆条、可引用）、贴表情、查群档案、下载图片、
 * 展开合并转发（限一层，文本进上下文、子图走同一落盘路径）。
 * 大图可改走文件形式（upload_group_file / upload_private_file，base64:// 传内容），避开 QQ 对图片消息的二次压缩。
 * 纯解析/格式化函数在 ./onebot-parse.ts、入站下载内核在 ./inbound-media.ts，这里原样 re-export 保持既有导入路径。
 */

import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chatSandboxRoot, writeFileInRootNoFollow } from "../channel/chat-sandbox.ts";
import { InboundVideoStore, isVideoName, type VideoAttachment, type QqVideoSource } from "../media/inbound-video.ts";
import { isLookDisabled } from "../tools/look/tool.ts";
import { DEFAULT_LIMITS } from "../egress/policy.ts";
import { sniffImageMagic, toJpegViaWorkerAsync, usesSips } from "../media/image-ops.ts";
import type { ForwardAttachment, ForwardChildMessage } from "./model-input.ts";
import { downloadQqMediaBytes } from "../media/video-download.ts";
import { defaultLookup, fetchInbound, type DnsLookup } from "./inbound-media.ts";
import { formatQqFace, formatQqMface } from "../screenshot/faces.ts";
import {
  ALBUM_MAX_PAGES,
  albumListPageOf,
  albumPagingOf,
  buildGroupImageSegments,
  buildGroupTextSegments,
  completeAtNames,
  compareMessageChronology,
  hasDegradedAtCandidate,
  hasExplicitSelfAt,
  httpUrlOf,
  isRecord,
  isStickerImageSegment,
  normalizeRawMessage,
  normalizeSelfAliases,
  numOf,
  parseCqSegments,
  parseEssenceRecord,
  parseEvent,
  parseFriendRecallNotice,
  parseGroupMemberRecord,
  parseGroupNotice,
  parseShareCard,
  promoteDegradedSelfMentions,
  senderId,
  senderName,
  strOf,
  truncateCodePoints,
  unwrapData,
  withAccessToken,
  inboundSeg,
} from "./onebot-parse.ts";

/**
 * 迁出符号的原路径 re-export：DnsLookup 来自 ./inbound-media.ts，其余公开纯函数来自 ./onebot-parse.ts；导出面与拆分前完全一致。
 */
export type { DnsLookup } from "./inbound-media.ts";
export {
  withAccessToken,
  parseShareCard,
  parseCqSegments,
  parseEvent,
  isStickerImageSegment,
  parseFriendRecallNotice,
  promoteDegradedSelfMentions,
  fillAtName,
  completeAtNames,
  compareMessageChronology,
  parseGroupNotice,
  buildGroupTextSegments,
  buildGroupImageSegments,
} from "./onebot-parse.ts";

/** 入站语音端到端总预算：get_record（wav→mp3 两次）+ 直链下载 + 转码 + 上游 ASR 合计不得超出。 */
const VOICE_TRANSCRIBE_BUDGET_MS = 15_000;
/** 单次 get_record 上限：超时或失败且总预算未耗尽时再试下一种 out_format。 */
const VOICE_GET_RECORD_STEP_MS = 6_000;
/** 单条语音音频字节上限（与 src/asr.ts 的 MAX_RAW_AUDIO_BYTES 对齐）；base64 先按字符长度预检防 OOM。 */
const VOICE_MAX_RECORD_BYTES = 12 * 1024 * 1024;
const VOICE_TRANSCRIPT_CACHE_TTL_MS = 30 * 60_000;
const VOICE_TRANSCRIPT_CACHE_MAX = 200;
/** 主消息 / 合集子消息最多转写的前 N 条语音；引用回复只取首个 record 段。 */
const VOICE_MAX_TRANSCRIBE_PER_MESSAGE = 2;
/** 引用回复里转写文本的码点上限（与被引文本 200 字截断对齐）。 */
const VOICE_QUOTED_TRANSCRIPT_MAX = 200;

/**
 * OneBot v11 的纯类型（事件帧 / 消息段 / 入站消息 / 发送选项 / 发送失败）已抽到叶模块 ./types.ts，
 * 字段与平台无关的 src/channel/types.ts 逐一对齐（IncomingMessage 是 ChannelMessage 的 QQ 形态）；
 * 这里原样 re-export，既有导入路径不变。
 */
import type { IncomingImage, IncomingMessage, OneBotEvent, OneBotSegment, OneBotSendFailure, SendOptions } from "./types.ts";
export type { IncomingImage, IncomingMention, IncomingMessage, OneBotEvent, OneBotSegment, OneBotSendFailure, SendOptions, ShareCard } from "./types.ts";
import type {
  EssenceMessageRecord,
  FriendRecallEvent,
  GroupAlbumRecord,
  GroupMemberRecord,
  GroupNoticeEvent,
  RawOneBotMessage,
} from "./types.ts";
export type {
  EssenceMessageRecord,
  FaceSegmentRef,
  FriendRecallEvent,
  GroupAlbumRecord,
  GroupEmojiLike,
  GroupMemberRecord,
  GroupNoticeEvent,
  GroupNoticeKind,
  MfaceSegmentRef,
  RawOneBotMessage,
} from "./types.ts";

/** OneBot 客户端选项：出站配速与逐条发送回调（宿主在构造时接线）。 */
export interface OneBotOptions {
  /** 离线回放专用环回图源 origin（`resolveReplayLoopbackAssetOrigin` 的产物）：仅回放模式下放行 faux NapCat 的
   *  `http://127.0.0.1:<port>/assets/<文件名>` 直链跳过公网 / DNS 守卫；未传即生产逻辑，零放宽。 */
  replayAssetOrigin?: string;
  /** 视频只在白名单群登记；缺省不开放此入口。 */
  videoGroupAllowed?: (groupId: number) => boolean;
  /** 出站配速（秒）：同会话相邻两次**物理消息**实际发送的最小间隔（0 = 关闭）；传函数则每次现取（热加载）。
   *  等待在每条消息实际发送前按会话键（qq:group:<id> / qq:private:<id>）进行，发送成功才记钟——
   *  一条 payload 拆出的多条物理消息彼此同样隔开，配速不再停留在 outbox 条目级。 */
  pacingSeconds?: number | (() => number);
  /** 每条物理消息实际发送成功的回调（参数是会话键 chatKey）：宿主用它逐条置末条自言标记
   *  （决策 24 的置位锚点从「整个 emit 完成」下沉到「每条消息实际发送成功」，部分成功
   *  语义 = 任一条成功即置位）。 */
  onSent?: (chatKey: string) => void;
  /** 戳一戳鱼的群事件回调；客户端会在回调前延迟 1 秒，宿主负责校验群域并执行回戳。 */
  onPoke?: (event: { groupId: number; userId: number }) => void | Promise<void>;
  /** 群数据采集（Phase 1）：每条可解析的群 notice（12 类）先于既有链路回调一次；回调抛错只记日志，绝不阻断同帧的
   *  group_upload 视频转消息与 poke 回戳。宿主负责白名单过滤与落盘（src/records/events.ts）。 */
  onGroupNotice?: (event: GroupNoticeEvent) => void | Promise<void>;
  /** 私聊撤回采集（recall_messages）：每条可解析的 friend_recall 帧回调一次；该帧没有既有链路，回调后即返回。
   *  回调抛错只记日志。宿主负责主人校验与落撤回墓碑（src/records/recall-tombstones.ts）。 */
  onFriendRecall?: (event: FriendRecallEvent) => void | Promise<void>;
  /** 是否允许下载入站图片（未传兼容原行为：全部下载）。 */
  shouldDownloadMedia?: (frame: OneBotEvent) => boolean;
  /** 入站语音转写（窄回调，不让本文件耦合 src/asr.ts）：拿到音频字节返回 ok:true；任何失败返回 ok:false，
   *  调用方一律降级 [语音]。signal 是单条语音的端到端总预算，实现应透传给下载 / 转码 / 上游调用。 */
  transcribeVoice?: (
    audio: { bytes: Uint8Array; formatHint?: string },
    signal?: AbortSignal,
  ) => Promise<{ ok: true; text: string; empty: boolean } | { ok: false; reason: string }>;
  /** 语音转写总开关（宿主按 fish.config.asr.enabled 与 models.asr 是否配 key 判定）；未注入或缺省 false = 零请求。 */
  voiceAsrEnabled?: () => boolean;
  /** 语音直链安全下载（默认 downloadQqMediaBytes：QQ 域名白名单 + DNS 固定 + 私网封禁 + 字节封顶）；返回 null = 拿不到。 */
  downloadRecordUrl?: (url: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array | null>;
  /** 单条语音端到端总预算（毫秒，默认 15_000），透传给 get_record、直链下载、转码与上游 ASR。 */
  voiceBudgetMs?: number;
  /** 首次连上后断线是否自动按指数退避重连（默认 true）。 */
  reconnect?: boolean;
  /** 心跳/活跃超时（毫秒，默认 90_000）；超时后发 get_status 探测，失败即断链重连。 */
  heartbeatTimeoutMs?: number;
  /** 断线重连成功后的回调。 */
  onReconnect?: () => void;
  /** 入站图片直链的 DNS 解析器（缺省 dns.promises.lookup）：解析结果逐个过公网 IP 校验，任一命中环回 / 私网 /
   *  链路本地或解析失败即拒下载。仅供零网单测注入公网地址。 */
  lookup?: DnsLookup;
  /** 入站图片落盘后通知钩子（主图 + quoted 图统一触发）：skipOcr 为 true 表示 .gif 或静态表情包，消费侧应 markSkip。 */
  onImageSaved?: (realPath: string, meta: { readonly skipOcr: boolean }) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** 文件上传展示的文件名：只保留路径末段（不带目录）；显式传入的 name 优先。 */
function uploadFileName(filePath: string, name?: string): string {
  const raw = name !== undefined && name.length > 0 ? name : filePath;
  return basename(raw.replaceAll("\\", "/"));
}

/** send_group_msg 响应里的实际 message_id（OneBot v11：data.message_id）；拿不到返回 undefined。 */
function messageIdOf(res: unknown): number | string | undefined {
  const id = (res as { data?: { message_id?: unknown } } | undefined)?.data?.message_id;
  return typeof id === "number" || typeof id === "string" ? id : undefined;
}

/** 文件形式发来的图片（upload_*_file 发的 >6 MiB PNG 等）靠文件名扩展名认：忽略大小写，容忍直链尾部的 ?query / #hash；
 *  列表与 sniffImageMagic 认的真实格式对齐（png / jpg / gif / webp / bmp / tiff / heic），mp4 / pdf / zip 等不匹配。 */
const IMAGE_FILE_NAME = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic|heif)(?:[?#]|$)/i;

/** file 段是不是图片文件：文件名取 file_name / name / file 任一（各协议端字段名不一），任一像图片就算。 */
function isImageFileSegment(seg: OneBotSegment | undefined): boolean {
  if (!seg || seg.type !== "file") return false;
  const d = seg.data ?? {};
  return [d["file_name"], d["name"], d["file"]].some((v) => typeof v === "string" && IMAGE_FILE_NAME.test(v));
}

/** 群文件 busid：只有真正的数字（number 或非空数字串）才带上；空串 / null / NaN 一律不带。 */
function numericBusid(value: unknown): number | undefined {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** 把「已可直接取用」的地址数据变成 downloadImage 认得的段：只认 http(s) 直链（url / file_url / 本身是直链的 file）。
 *  协议侧给的 file:// / 容器绝对路径一律不取用（C11：协议端被控即可借本地路径读容器内任意文件），由调用方走协议接口取链。 */
async function toDownloadableSegment(d: Record<string, unknown> | undefined): Promise<OneBotSegment | null> {
  if (!d) return null;
  for (const value of [d["url"], d["file_url"], d["file"]]) {
    if (typeof value === "string" && /^https?:\/\//.test(value)) return { type: "image", data: { url: value } };
  }
  return null;
}

export class OneBot {
  #url: string;
  #token?: string;
  #ws?: WebSocket;
  #seq = 0;
  #pending = new Map<string, Pending>();
  #handlers: ((msg: IncomingMessage) => void)[] = [];
  #selfId = 0;
  /** 收到消息帧即自增：入站补充（查名片/下头像/拉合集）是异步的，完成顺序可能倒过来。 */
  #arrivalSeq = 0;
  #forwardImageSlots = new WeakMap<ForwardChildMessage, number[]>();

  #mediaRoot?: string;
  #sandboxRoot?: string;
  readonly videos?: InboundVideoStore;
  #videoGroupAllowed?: (groupId: number) => boolean;
  #videoEvents = new Map<string, number>();

  /** 出站配速（秒）现取器；缺省未配置 = 不等待。 */
  #pacingSeconds?: number | (() => number);
  /** 逐条物理消息发送成功回调；缺省无。 */
  #onSent?: (chatKey: string) => void;
  /** 戳一戳事件回调；缺省无。 */
  #onPoke?: OneBotOptions["onPoke"];
  /** 群 notice 采集回调；缺省无（采集是旁路）。 */
  #onGroupNotice?: OneBotOptions["onGroupNotice"];
  /** 私聊撤回采集回调；缺省无（采集是旁路）。 */
  #onFriendRecall?: OneBotOptions["onFriendRecall"];
  /** 适配器层订阅（src/adapters/qq）：与构造期回调并行触发，返回退订函数。 */
  #sentListeners = new Set<(chatKey: string) => void>();
  #pokeListeners = new Set<NonNullable<OneBotOptions["onPoke"]>>();
  /** 尚未执行的回戳定时器，优雅退出时取消，避免断开后再发协议请求。 */
  #pokeTimers = new Set<ReturnType<typeof setTimeout>>();
  /** 会话键 → 最近一次物理消息的发送时刻槽（等待前预占、失败回滚，内存态，重启归零，首条不等待）：配速按它排队。 */
  #lastSentAt = new Map<string, number>();
  /** 会话键 → 在途整批（带 itemIntervalMs 的 #pacedSendBatch）的收尾 Promise：同会话的普通发送与后续整批一律等它结束（F-d4e9798d3993 / F-8b23d96a7110）。 */
  readonly #activeBatches = new Map<string, Promise<void>>();

  #shouldDownloadMedia?: (frame: OneBotEvent) => boolean;
  /** 入站图片直链的 DNS 解析器（缺省 dns.promises.lookup）；解析结果逐个过公网 IP 校验。 */
  #lookup: DnsLookup;
  #onImageSaved?: OneBotOptions["onImageSaved"];
  #replayAssetOrigin: string | undefined;
  #transcribeVoice?: OneBotOptions["transcribeVoice"];
  #voiceAsrEnabled?: () => boolean;
  #downloadRecordUrl: NonNullable<OneBotOptions["downloadRecordUrl"]>;
  #voiceBudgetMs: number;
  /** 已成功转写的非空文本：cacheKey（file || url）→ { text, at }；TTL 30 分钟，上限 200 条。 */
  #voiceTranscriptCache = new Map<string, { text: string; at: number }>();
  /** 同 cacheKey 的在途转写：并发引用合并为一次 get_record + 一次 ASR，完成后 finally 清理。 */
  #voiceTranscriptInFlight = new Map<string, Promise<string | null>>();
  /** 会话键 → 串行水合尾链：同一群 / 私聊内按 arrivalSeq 顺序水合并投递，不同会话互不阻塞。 */
  #chatHydrationQueue = new Map<string, Promise<void>>();
  #reconnect: boolean;
  #heartbeatTimeoutMs: number;
  #onReconnect?: () => void;
  #everConnected = false;
  #closed = false;
  #connecting = false;
  #reconnectAttempt = 0;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #heartbeatTimer?: ReturnType<typeof setInterval>;
  #lastActivityAt = 0;
  #probing = false;

  constructor(url: string, token?: string, mediaRoot?: string, options: OneBotOptions & { sandboxRoot?: string; videoRoot?: string } = {}) {
    this.#url = url;
    this.#token = token;
    this.#mediaRoot = mediaRoot;
    this.#sandboxRoot = options.sandboxRoot;
    this.videos = options.videoRoot
      ? new InboundVideoStore(mediaRoot ?? "", options.videoRoot)
      : mediaRoot
        ? new InboundVideoStore(mediaRoot)
        : undefined;
    this.#videoGroupAllowed = options.videoGroupAllowed;
    this.#pacingSeconds = options.pacingSeconds;
    this.#onSent = options.onSent;
    this.#onPoke = options.onPoke;
    this.#onGroupNotice = options.onGroupNotice;
    this.#onFriendRecall = options.onFriendRecall;
    this.#shouldDownloadMedia = options.shouldDownloadMedia;
    this.#transcribeVoice = options.transcribeVoice;
    this.#voiceAsrEnabled = options.voiceAsrEnabled;
    this.#downloadRecordUrl = options.downloadRecordUrl
      ?? ((url, maxBytes, signal) => downloadQqMediaBytes(url, maxBytes, signal).catch(() => null));
    this.#voiceBudgetMs = options.voiceBudgetMs && options.voiceBudgetMs > 0 ? options.voiceBudgetMs : VOICE_TRANSCRIBE_BUDGET_MS;
    this.#reconnect = options.reconnect ?? true;
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 90_000;
    this.#onReconnect = options.onReconnect;
    this.#lookup = options.lookup ?? defaultLookup;
    this.#onImageSaved = options.onImageSaved;
    this.#replayAssetOrigin = options.replayAssetOrigin;
  }

  get selfId(): number {
    return this.#selfId;
  }

  /** 入站消息订阅：返回退订函数（适配器层经它接入 AdapterRegistry）。 */
  onMessage(handler: (msg: IncomingMessage) => void): () => void {
    this.#handlers.push(handler);
    return () => {
      const index = this.#handlers.indexOf(handler);
      if (index >= 0) this.#handlers.splice(index, 1);
    };
  }

  /** 协议端是否已连上（WebSocket OPEN）；适配器 isConnected 据此上报。 */
  isConnected(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  /** 逐条物理消息发送成功的订阅（与构造期 onSent 回调并行触发，每条消息各一次）。 */
  onSent(handler: (chatKey: string) => void): () => void {
    this.#sentListeners.add(handler);
    return () => {
      this.#sentListeners.delete(handler);
    };
  }

  /** 戳一戳事件订阅（与构造期 onPoke 回调并行触发；客户端同样延迟 1 秒）。 */
  onPoke(handler: NonNullable<OneBotOptions["onPoke"]>): () => void {
    this.#pokeListeners.add(handler);
    return () => {
      this.#pokeListeners.delete(handler);
    };
  }

  async connect(): Promise<void> {
    if (this.#closed) throw new Error("OneBot 已关闭");
    await this.#openSocket(false);
  }

  async #openSocket(isReconnect: boolean): Promise<void> {
    if (this.#closed || this.#connecting) return;
    if (this.#ws && (this.#ws.readyState === 0 || this.#ws.readyState === 1)) return;
    this.#connecting = true;
    const ws = new WebSocket(this.#token ? withAccessToken(this.#url, this.#token) : this.#url);
    this.#ws = ws;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(handshakeTimer);
          ws.removeEventListener?.("open", onOpen);
          ws.removeEventListener?.("error", onError);
          ws.removeEventListener?.("close", onClose);
        };
        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.#ws === ws) this.#ws = undefined;
          try {
            ws.close?.();
          } catch {
            /* 已断则罢 */
          }
          reject(error);
        };
        const onOpen = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onError = (): void => fail(new Error("连不上 OneBot WebSocket"));
        const onClose = (): void => fail(new Error("连不上 OneBot WebSocket"));
        const handshakeTimer = setTimeout(() => fail(new Error("OneBot WebSocket 握手超时")), 15_000);
        handshakeTimer.unref?.();
        ws.addEventListener("open", onOpen, { once: true });
        ws.addEventListener("error", onError, { once: true });
        ws.addEventListener("close", onClose, { once: true });
      });
    } finally {
      this.#connecting = false;
    }

    if (this.#closed) {
      if (this.#ws === ws) this.#ws = undefined;
      try {
        ws.close?.();
      } catch {
        /* 已断则罢 */
      }
      return;
    }

    this.#everConnected = true;
    this.#reconnectAttempt = 0;
    this.#lastActivityAt = Date.now();
    this.#probing = false;

    let socketClosed = false;
    const teardown = (): void => {
      if (socketClosed) return;
      socketClosed = true;
      if (this.#ws === ws) {
        this.#ws = undefined;
        this.#stopHeartbeat();
      }
      for (const [, p] of this.#pending) p.reject(new Error("连接已断开"));
      this.#pending.clear();
      if (!this.#closed && this.#everConnected && this.#reconnect) {
        this.#scheduleReconnect();
      }
    };

    ws.addEventListener("message", (event) => {
      void this.#onFrame(event.data).catch((err) => {
        console.error("[鱼缸] OneBot 帧处理异常", err instanceof Error ? err.message : err);
      });
    });
    ws.addEventListener("error", (event) => {
      console.error("[鱼缸] OneBot WebSocket 异常", (event as { message?: unknown })?.message ?? "");
    });
    ws.addEventListener("close", () => {
      teardown();
    });

    this.#startHeartbeat(ws, teardown);
    if (isReconnect) {
      try {
        this.#onReconnect?.();
      } catch (err) {
        console.error("[鱼缸] onReconnect 回调失败", err instanceof Error ? err.message : err);
      }
    }
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    this.#probing = false;
  }

  #startHeartbeat(ws: WebSocket, teardown: () => void): void {
    this.#stopHeartbeat();
    if (!Number.isFinite(this.#heartbeatTimeoutMs) || this.#heartbeatTimeoutMs <= 0) return;
    const intervalMs = Math.max(25, Math.min(10_000, Math.floor(this.#heartbeatTimeoutMs / 3)));
    const probeTimeoutMs = Math.min(10_000, Math.max(50, this.#heartbeatTimeoutMs));
    this.#heartbeatTimer = setInterval(() => {
      if (this.#closed || this.#ws !== ws || ws.readyState !== 1) return;
      if (this.#probing) return;
      if (Date.now() - this.#lastActivityAt < this.#heartbeatTimeoutMs) return;
      this.#probing = true;
      const controller = new AbortController();
      const probeTimer = setTimeout(() => controller.abort(new Error("OneBot 心跳探测超时")), probeTimeoutMs);
      probeTimer.unref?.();
      void this.call("get_status", {}, controller.signal)
        .then(() => {
          this.#lastActivityAt = Date.now();
        })
        .catch(() => {
          if (this.#closed || this.#ws !== ws) return;
          teardown();
          try {
            ws.close?.();
          } catch {
            /* 已断则罢 */
          }
        })
        .finally(() => {
          clearTimeout(probeTimer);
          this.#probing = false;
        });
    }, intervalMs);
    this.#heartbeatTimer.unref?.();
  }

  #scheduleReconnect(): void {
    if (this.#closed || !this.#reconnect || !this.#everConnected) return;
    if (this.#reconnectTimer || this.#connecting) return;
    if (this.#ws && (this.#ws.readyState === 0 || this.#ws.readyState === 1)) return;
    const base = Math.min(30_000, 1_000 * 2 ** Math.min(this.#reconnectAttempt, 10));
    const jitter = Math.floor(Math.random() * Math.min(1_000, Math.max(200, base * 0.2)));
    const delay = base + jitter;
    this.#reconnectAttempt++;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closed) return;
      void this.#openSocket(true).catch(() => {
        if (!this.#closed && this.#reconnect) {
          this.#scheduleReconnect();
        }
      });
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  async #onFrame(raw: unknown): Promise<void> {
    this.#lastActivityAt = Date.now();
    let data: unknown;
    try {
      data = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    const frame = data as { echo?: string; retcode?: number } & OneBotEvent;
    if (frame.echo && this.#pending.has(frame.echo)) {
      const p = this.#pending.get(frame.echo)!;
      this.#pending.delete(frame.echo);
      if (frame.retcode && frame.retcode !== 0) p.reject(new Error(`OneBot 返回 ${frame.retcode}`));
      else p.resolve(data);
      return;
    }
    if (frame.post_type === "meta_event") {
      if (frame.self_id) this.#selfId = frame.self_id;
      return;
    }
    const upload = frame.post_type === "notice" && frame.notice_type === "group_upload";
    if (frame.post_type === "notice") {
      // 私聊撤回采集（recall_messages）：friend_recall 帧旁路回调，失败只记日志；该帧没有既有链路，回调后直接返回
      if (frame.notice_type === "friend_recall") {
        try {
          const event = parseFriendRecallNotice(frame as unknown as Record<string, unknown>);
          if (event && this.#onFriendRecall) {
            void Promise.resolve(this.#onFriendRecall(event)).catch((error: unknown) => {
              console.error("[鱼缸] 私聊撤回采集失败", error instanceof Error ? error.message : error);
            });
          }
        } catch (error) {
          console.error("[鱼缸] 私聊撤回采集失败", error instanceof Error ? error.message : error);
        }
        return;
      }
      // 群数据采集（Phase 1）：12 类群 notice 先于既有链路回调；解析 / 回调的任何失败只记日志，
      // 绝不阻断同帧的 group_upload 视频转消息与 poke 回戳（采集是旁路，不能成为入站链路的单点）。
      try {
        const event = parseGroupNotice(frame as unknown as Record<string, unknown>);
        if (event && this.#onGroupNotice) {
          void Promise.resolve(this.#onGroupNotice(event)).catch((error: unknown) => {
            console.error("[鱼缸] 群通知采集失败", error instanceof Error ? error.message : error);
          });
        }
      } catch (error) {
        console.error("[鱼缸] 群通知采集失败", error instanceof Error ? error.message : error);
      }
      if (!upload || !frame.group_id || !frame.user_id || frame.user_id === (frame.self_id || this.#selfId) || !frame.file?.id || !this.#videoGroupAllowed?.(frame.group_id)) {
        this.#schedulePokeReply(frame);
        return;
      }
      frame.post_type = "message";
      frame.message_type = "group";
      frame.message = [{ type: "file", data: { file_id: frame.file.id, name: frame.file.name, size: frame.file.size, busid: frame.file.busid } }];
    }
    if (frame.post_type !== "message") return;
    // 消息帧自己带 self_id：先落缓存，parseEvent 也优先认它（刚连上时缓存还是 0）
    if (frame.self_id) this.#selfId = frame.self_id;
    const arrivalSeq = ++this.#arrivalSeq;
    const self = frame.self_id || this.#selfId;
    const queueKey = frame.message_type === "group" && frame.group_id
      ? `qq:group:${frame.group_id}`
      : frame.message_type === "private" && frame.user_id
        ? `qq:private:${frame.user_id}`
        : undefined;
    if (!queueKey) return;

    // 同会话串行水合（含退化 @ 名片查询 RPC）：在任何 await 之前入队，
    // 防止冷缓存查名片或慢语音被同群后到的快消息超车乱序；不同会话互不阻塞。
    await this.#enqueueChatHydration(queueKey, async () => {
      let messageSegments = typeof frame.message === "string" ? parseCqSegments(frame.message) : frame.message;
      if (frame.message_type === "group" && frame.group_id && Array.isArray(messageSegments)) {
        messageSegments = await this.#tryPromoteDegradedSelfMention(frame.group_id, self, messageSegments);
      }
      if (Array.isArray(messageSegments)) frame.message = messageSegments;
      const parsed = parseEvent(frame, self);
      if (!parsed) return;
      parsed.arrivalSeq = arrivalSeq;
      await this.#hydrateAndEmit(frame, parsed, upload);
    });
  }

  /** 同会话入站串行水合：同一 chatKey 的帧按 arrivalSeq 顺序排队，前一条完成（或超时降级）后才轮到下一条；
   *  不同会话互不阻塞。单条异常只影响自己，空尾链在 finally 释放。 */
  #enqueueChatHydration(chatKey: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#chatHydrationQueue.get(chatKey) ?? Promise.resolve();
    const run = previous.then(task);
    const tracked: Promise<void> = run
      .catch(() => undefined)
      .finally(() => {
        if (this.#chatHydrationQueue.get(chatKey) === tracked) this.#chatHydrationQueue.delete(chatKey);
      });
    this.#chatHydrationQueue.set(chatKey, tracked);
    return run;
  }

  /** 异步水合与投递（由 #enqueueChatHydration 按会话串行调度）：@ 补名 → 合集展开 → 引用水合 → 语音转写 →
   *  图片落盘 → 视频登记 → 投递。allowMedia 在最前面算一次，统一覆盖直发合集、引用、主消息图片与语音。 */
  async #hydrateAndEmit(frame: OneBotEvent, parsed: IncomingMessage, upload: boolean): Promise<void> {
    const allowMedia = this.#shouldDownloadMedia?.(frame) ?? true;
    const allowVoice = allowMedia && this.#isVoiceAsrActive();

    // @ 别人的名字：段里往往只有 QQ 号，这里用群成员名单补成「昵称(QQ)」，
    // 让模型看得出这句话是对谁说的（进而知道不是在叫自己）。
    await completeAtNames(parsed, (qq) => this.#memberName(parsed.groupId ?? 0, qq));

    // 合并转发：parseEvent 是同步纯函数、拿不到 OneBot 实例，异步拉取放在这里（同 replyIds 先例）。
    // 展开规则（主人定案）：无 @ 的合集零成本丢弃（gate 连打分都不进，不浪费 token）；
    // 自带合集且被 @ = 明确指令，展开；回复合集且被 @ 在下面 reply 路径展开被回复的那条。
    for (const forwardId of parsed.forwardIds ?? []) {
      if (!forwardId) {
        continue;
      }
      if (!parsed.mentionsBot) {
        // 没 @：不展开、不调 API（这条消息会被闸零成本拒，不进上下文）。
        // 但记下「这个群最近有一条没展开的合集」——之后 @ 鱼问「上面那个合集」时能补展开。
        this.#recentForward.set(parsed.chatKey, { id: forwardId, at: Date.now() });
        continue;
      }
      const expanded = await this.#expandForward(forwardId, parsed, allowVoice);
      // 直接合集的来源消息就是当前消息本身（decisions §5.9：[来自m:父消息id]）。
      parsed.forward = parsed.messageId !== undefined
        ? { ...expanded, sourceMessageId: parsed.messageId }
        : expanded;
    }
    // forwardIds 不清空：gate 要用它把无 @ 的合集零成本拒掉

    // 回复引用：取回被引消息水合成结构化 quoted（引用原文不再拼进 parsed.text，
    // 附加段由装配方后置渲染）；被引消息若是合并转发：只有同时 @ 了鱼才结构化展开
    // （主人定案 2026-11-04：看合集得 @），引用原文与合集附件分开渲染、不重复展开。
    for (const replyId of parsed.replyIds ?? []) {
      if (!replyId) continue;
      try {
        const quoted = await this.call("get_msg", { message_id: replyId });
        // 有的实现把被引消息给成 CQ 字符串而不是段数组；统一成段数组，否则一律「看不到内容」
        const rawQuoted = quoted?.data?.message ?? quoted?.message;
        const quotedMessage = typeof rawQuoted === "string"
          ? parseCqSegments(rawQuoted)
          : rawQuoted;
        if (Array.isArray(quotedMessage)) {
          const fwd = quotedMessage.find((s: OneBotSegment) => s?.type === "forward");
          const fwdId = String((fwd?.data as Record<string, unknown> | undefined)?.["id"] ?? "");
          if (fwd && fwdId && parsed.mentionsBot) {
            parsed.repliedForward = true;
            const expanded = await this.#expandForward(fwdId, parsed, allowVoice);
            parsed.quoted = {
              id: replyId,
              nickname: senderName(quoted),
              userId: senderId(quoted),
              text: "",
              images: [],
              // 被引的是不是鱼自己：决定要不要加「接收对象不是你」（2026-11-05 指向性标签）。
              // 只在为真时落字段：存量 quoted 的形状不变，缺省即「不是自己」。
              ...(senderId(quoted) === String(this.#selfId) ? { fromSelf: true } : {}),
              // 回复合集的来源消息就是被引的那条父消息（decisions §5.9 forward-reply）。
              forward: { ...expanded, sourceMessageId: replyId },
            };
          }
        }
        // 被引消息是分享卡片（B 站小程序等）：把它挂到 cards 上，由宿主渲染成文本。
        // 卡片占位 [卡片#N] 进 quoted.text，宿主接线（T2）负责把它替换成可读文本。
        let cardToken = "";
        if (Array.isArray(quotedMessage)) {
          const jsonSeg = quotedMessage.find((s: OneBotSegment) => s?.type === "json");
          const card = jsonSeg ? parseShareCard(jsonSeg.data?.["data"]) : null;
          if (card) {
            parsed.cards = parsed.cards ?? [];
            parsed.cards.push(card);
            cardToken = `[卡片#${parsed.cards.length - 1}]`;
          }
        }

        // 被引消息里的图：普通 image 段 + 文件形式发来的图片 file 段（>6 MiB PNG 等经 upload_*_file 发出后 get_msg 里只有
        // file 段，只认 image 段会让引用它发 /meta 拿不到图）；按段顺序合并后最多仍取 2 张。
        const imageSegs = Array.isArray(quotedMessage)
          ? quotedMessage.filter((s: OneBotSegment) => s?.type === "image" || isImageFileSegment(s)).slice(0, 2)
          : [];
        // 被引消息的文本：纯文本被引也要把原文带上，否则鱼答非所问（旧版只管图）；face / mface 按段序经表情真源表
        // 还原成 [斜眼笑] / [动画表情：xxx]（2026-12-21，让鱼看懂被引消息里的表情），空白折叠后截 ≤ 200 码点。
        const quotedText = Array.isArray(quotedMessage)
          ? truncateCodePoints(
              quotedMessage
                .map((s: OneBotSegment) => {
                  if (s?.type === "text") return String((s.data as Record<string, unknown> | undefined)?.["text"] ?? "");
                  if (s?.type === "face") return ` ${formatQqFace(s.data?.["id"])} `;
                  if (s?.type === "mface") return ` ${formatQqMface(s.data?.["summary"])} `;
                  return "";
                })
                .join("")
                .replace(/\s+/g, " ")
                .trim(),
              200,
            ).trim()
          : "";
        // 被引消息里的语音：只取首个 record 段，受同一门控与缓存转写；始终保留 [语音] 前缀，文本截断 ≤ 200 码点。
        let quotedVoiceToken = "";
        if (Array.isArray(quotedMessage) && !parsed.quoted?.forward) {
          const recordSeg = quotedMessage.find((s: OneBotSegment) => s?.type === "record");
          if (recordSeg) {
            const transcript = allowVoice ? await this.#transcribeRecordSegment(recordSeg) : null;
            quotedVoiceToken = transcript ? inboundSeg("inbound_voice_transcript", { text: truncateCodePoints(transcript, VOICE_QUOTED_TRANSCRIPT_MAX) }) : inboundSeg("inbound_seg_record");
          }
        }
        if (!parsed.quoted?.forward) {
          const savedList: string[] = [];
          const inboundTargetRoot =
            (this.#sandboxRoot ? chatSandboxRoot(this.#sandboxRoot, parsed.chatKey) : undefined) ?? this.#mediaRoot;
          if (allowMedia && inboundTargetRoot) {
            for (const seg of imageSegs) {
              // 单张取链 / 下载失败只丢这一张：外层 catch 会把整个 quoted 打回空壳，这里必须自己吞掉。
              try {
                const target = seg.type === "image" ? seg : await this.#resolveImageFileSegment(seg, parsed.groupId);
                const saved = target ? await this.downloadImage(target, inboundTargetRoot) : null;
                if (saved) {
                  savedList.push(saved.ref);
                  if (target) this.#notifyImageSaved(inboundTargetRoot, saved.ref, target);
                }
              } catch {
                /* 这一张取不到，不影响其余引用信息 */
              }
            }
          }
          parsed.quoted = {
            id: replyId,
            nickname: senderName(quoted),
            userId: senderId(quoted),
            text: [cardToken, quotedVoiceToken, quotedText].filter(Boolean).join(" "),
            images: savedList,
            ...(parsed.groupId && this.#videoGroupAllowed?.(parsed.groupId) ? { videos: this.#registerVideos(parsed.chatKey, Array.isArray(quotedMessage) ? quotedMessage : []) } : {}),
            ...(senderId(quoted) === String(this.#selfId) ? { fromSelf: true } : {}),
          };
        }
      } catch {
        parsed.quoted = {
          id: replyId,
          nickname: "",
          userId: "",
          text: "",
          images: [],
        };
      }
    }
    // 主消息语音：最多转写前 2 段，成功非空把 [语音#i] 换成 [语音] 文本并汇总进 voiceTranscript；其余与失败一律降级 [语音]。
    // 单次正则替换，转写文本里的占位字面量不会被二次替换。
    if (parsed.recordSegments?.length) {
      const transcripts: (string | null)[] = [];
      for (const [index, seg] of parsed.recordSegments.entries()) {
        transcripts.push(
          allowVoice && index < VOICE_MAX_TRANSCRIBE_PER_MESSAGE ? await this.#transcribeRecordSegment(seg) : null,
        );
      }
      parsed.text = parsed.text.replace(/\[语音#(\d+)\]/g, (match, index: string) => {
        const transcript = transcripts[Number(index)];
        return transcript ? inboundSeg("inbound_voice_transcript", { text: transcript }) : inboundSeg("inbound_seg_record");
      });
      const spoken = transcripts.filter((text): text is string => Boolean(text));
      if (spoken.length > 0) parsed.voiceTranscript = spoken.join(" ");
      parsed.recordSegments = [];
    }
    // 直发图、合集子图和回复合集子图统一在结构化水合完成后落盘；引用正文仍不回写 parsed.text。
    const msgInboundRoot =
      (this.#sandboxRoot ? chatSandboxRoot(this.#sandboxRoot, parsed.chatKey) : undefined) ?? this.#mediaRoot;
    if (parsed.imageSegments.length > 0 && msgInboundRoot) {
      const skipImages = !allowMedia || (isLookDisabled() && !parsed.mentionsBot);
      for (const [index, segment] of parsed.imageSegments.entries()) {
        if (skipImages) {
          parsed.text = parsed.text.replace(`[图片#${index}]`, () => inboundSeg("inbound_image_quoted_collapsed"));
          continue;
        }
        const saved = await this.downloadImage(segment, msgInboundRoot);
        if (saved) this.#notifyImageSaved(msgInboundRoot, saved.ref, segment);
        const shown = saved ? inboundSeg("inbound_image_ref", { ref: saved.ref }) : inboundSeg("inbound_image_unreadable"); parsed.text = parsed.text.replace(`[图片#${index}]`, () => shown);
        const slot = parsed.images[index];
        if (saved && slot) slot.ref = saved.ref;
      }
      this.#syncForwardImages(parsed);
    }
    parsed.imageSegments = [];
    if (parsed.groupId && this.#videoGroupAllowed?.(parsed.groupId) && parsed.videoSegments?.length) {
      parsed.videos = this.#registerVideos(parsed.chatKey, parsed.videoSegments);
      for (let i = 0; i < parsed.videoSegments.length; i++) parsed.text = parsed.text.replace(`[视频#${i}]`, "");
      const now = Date.now();
      for (const [key, at] of this.#videoEvents) if (now - at > 10 * 60_000) this.#videoEvents.delete(key);
      const keys = parsed.videos.map((v) => `${parsed.chatKey}:${v.ref}`);
      const duplicate = keys.length > 0 && keys.every((key) => this.#videoEvents.has(key));
      for (const key of keys) this.#videoEvents.set(key, now);
      if (duplicate && (upload || (!parsed.text.trim() && !parsed.mentionsBot && !parsed.replyIds.length))) return;
    } else if (parsed.videoSegments?.length) {
      for (let i = 0; i < parsed.videoSegments.length; i++) parsed.text = parsed.text.replace(`[视频#${i}]`, "");
    }
    parsed.videoSegments = [];
    // replyIds 不清空：debounce 的 quoteFromReply（整组里任意一条是回复 → 这一轮仍然引用）
    // 和私聊直提路径都靠它判定；水合只替换文本占位符，id 本身保留。清空曾让真回复轮永远裸发。

    if (!parsed.text.trim() && !parsed.videos?.length && parsed.replyIds.length === 0 && (parsed.forwardIds?.length ?? 0) === 0) return;
    for (const h of this.#handlers) h(parsed);
  }

  /** 语音转写是否开启：必须同时注入 transcribeVoice 与返回 true 的 voiceAsrEnabled（缺省关闭 = 零请求）。 */
  #isVoiceAsrActive(): boolean {
    return typeof this.#transcribeVoice === "function" && this.#voiceAsrEnabled?.() === true;
  }

  /** 语音段的缓存键：优先 file，其次 url；都没有时退回段数据序列化（仍可转写，只是不共享缓存）。 */
  #voiceCacheKey(seg: OneBotSegment): string {
    const d = seg.data ?? {};
    return String(d["file"] ?? "").trim() || String(d["url"] ?? "").trim() || `raw:${JSON.stringify(d)}`;
  }

  /** 转写一个语音段（TTL 30 分钟 + in-flight 双缓存）：关闭时返回 null；成功非空文本入缓存，失败 / 静音 / 超时不入。 */
  async #transcribeRecordSegment(seg: OneBotSegment): Promise<string | null> {
    if (!this.#isVoiceAsrActive()) return null;
    const cacheKey = this.#voiceCacheKey(seg);
    const cached = this.#voiceTranscriptCache.get(cacheKey);
    if (cached) {
      if (Date.now() - cached.at <= VOICE_TRANSCRIPT_CACHE_TTL_MS) return cached.text;
      this.#voiceTranscriptCache.delete(cacheKey);
    }
    let inFlight = this.#voiceTranscriptInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = this.#runVoiceTranscription(seg, cacheKey);
      this.#voiceTranscriptInFlight.set(cacheKey, inFlight);
    }
    return await inFlight;
  }

  /** 单条语音的端到端预算：get_record（wav→mp3 回退）→ 安全拉取 → transcribeVoice；任何失败 / 超时返回 null（不缓存）。 */
  #runVoiceTranscription(seg: OneBotSegment, cacheKey: string): Promise<string | null> {
    const budget = AbortSignal.timeout(this.#voiceBudgetMs);
    const transcribe = this.#transcribeVoice!;
    return (async () => {
      try {
        const audio = await this.#fetchRecordAudio(seg, budget);
        if (!audio || budget.aborted) return null;
        // 注入的实现可能无视 signal：与预算竞速，到期立即放弃等待
        const result = await withAbortRace(transcribe({ bytes: audio.bytes, formatHint: audio.formatHint }, budget), budget);
        if (!result || budget.aborted || result.ok !== true || result.empty) return null;
        const text = String(result.text ?? "").replace(/\s+/g, " ").trim();
        if (!text) return null;
        this.#rememberVoiceTranscript(cacheKey, text);
        return text;
      } catch {
        return null;
      } finally {
        this.#voiceTranscriptInFlight.delete(cacheKey);
      }
    })();
  }

  #rememberVoiceTranscript(cacheKey: string, text: string): void {
    if (this.#voiceTranscriptCache.size >= VOICE_TRANSCRIPT_CACHE_MAX) {
      // Map 保持插入序：淘汰最早写入的一条
      const oldest = this.#voiceTranscriptCache.keys().next().value;
      if (oldest !== undefined) this.#voiceTranscriptCache.delete(oldest);
    }
    this.#voiceTranscriptCache.set(cacheKey, { text, at: Date.now() });
  }

  async #downloadVoiceUrl(url: string, budget: AbortSignal): Promise<Uint8Array | null> {
    try {
      const bytes = await withAbortRace(this.#downloadRecordUrl(url, VOICE_MAX_RECORD_BYTES, budget), budget);
      return bytes && bytes.byteLength > 0 && bytes.byteLength <= VOICE_MAX_RECORD_BYTES ? bytes : null;
    } catch {
      return null;
    }
  }

  /** 拉取语音音频：get_record(wav) 失败回退 get_record(mp3)（各 6s 上限，且受总预算约束），base64 先按字符长度
   *  预检防 OOM，否则 data.url 走安全下载；两次都没拿到再回退段内 data.url。
   *  **严禁读取 data.file 本地路径**（协议层路径遍历）；任何一步拿不到都返回 null 由调用方降级 [语音]。 */
  async #fetchRecordAudio(seg: OneBotSegment, budget: AbortSignal): Promise<{ bytes: Uint8Array; formatHint?: string } | null> {
    const d = seg.data ?? {};
    const file = typeof d["file"] === "string" ? d["file"].trim() : "";
    const segmentUrl = httpUrlOf(d["url"]);

    if (file) {
      for (const outFormat of ["wav", "mp3"] as const) {
        if (budget.aborted) return null;
        const stepSignal = AbortSignal.any([budget, AbortSignal.timeout(VOICE_GET_RECORD_STEP_MS)]);
        let response: unknown;
        try {
          response = await this.call("get_record", { file, out_format: outFormat }, stepSignal);
        } catch {
          continue;
        }
        if (budget.aborted) return null;
        const payload = (response as { data?: unknown } | null)?.data ?? response;
        const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
        const base64 = typeof rec["base64"] === "string" ? rec["base64"] : "";
        if (base64.length > 0) {
          if (Math.ceil((base64.length * 3) / 4) > VOICE_MAX_RECORD_BYTES) return null;
          const bytes = Buffer.from(base64, "base64");
          return bytes.byteLength > 0 && bytes.byteLength <= VOICE_MAX_RECORD_BYTES ? { bytes: new Uint8Array(bytes), formatHint: outFormat } : null;
        }
        const url = httpUrlOf(rec["url"]);
        if (url) {
          const bytes = await this.#downloadVoiceUrl(url, budget);
          if (bytes) return { bytes, formatHint: outFormat };
        }
      }
    }
    if (segmentUrl && !budget.aborted) {
      const bytes = await this.#downloadVoiceUrl(segmentUrl, budget);
      if (bytes) return { bytes };
    }
    return null;
  }

  /** 戳一戳只走协议动作，不进入消息链、outbox 或模型；延迟 1 秒再回戳降低机械感。 */
  #schedulePokeReply(frame: OneBotEvent): void {
    const self = frame.self_id || this.#selfId;
    if (frame.notice_type !== "notify" || frame.sub_type !== "poke"
      || !frame.group_id || !frame.user_id || !frame.target_id
      || frame.target_id !== self || frame.user_id === self) return;
    if (!this.#onPoke && this.#pokeListeners.size === 0) return;

    const timer = setTimeout(() => {
      this.#pokeTimers.delete(timer);
      const event = { groupId: frame.group_id!, userId: frame.user_id! };
      const handlers = [...(this.#onPoke ? [this.#onPoke] : []), ...this.#pokeListeners];
      for (const handler of handlers) {
        void Promise.resolve(handler(event)).catch((error: unknown) => {
          console.error("[鱼缸] 回戳处理失败", error instanceof Error ? error.message : error);
        });
      }
    }, 1_000);
    timer.unref?.();
    this.#pokeTimers.add(timer);
  }

  /** 每个群最近一条「没展开」的合集：@ 鱼问「上面的合集」时补展开用。只存 id，不预拉内容。 */
  readonly #recentForward = new Map<string, { id: string; at: number }>();

  /** 取这个群最近的合集（TTL 内）；没有就 undefined。 */
  recentForward(chatKey: string, ttlMs: number): string | undefined {
    const hit = this.#recentForward.get(chatKey);
    if (!hit) return undefined;
    if (Date.now() - hit.at > ttlMs) return undefined;
    return hit.id;
  }

  /** 结构化的最近合集展开入口；内容由后续模型输入接线统一放在附件区。 */
  /** 宿主补展开最近合集（@ 后问「上面那个能看吗」）：只读写 msg 的 chatKey / images / imageSegments，
   *  平台无关的 ChannelMessage 与 QQ 的 IncomingMessage 都满足。 */
  async expandForwardAttachmentById(id: string, msg: Pick<IncomingMessage, "chatKey" | "images" | "imageSegments">, allowVoice: boolean = this.#isVoiceAsrActive()): Promise<ForwardAttachment | null> {
    try {
      return await this.#expandForward(id, msg, allowVoice);
    } catch {
      return null;
    }
  }

  #registerVideos(chatKey: string, segments: readonly OneBotSegment[]): VideoAttachment[] {
    const out: VideoAttachment[] = [];
    for (const seg of segments.slice(0, 8)) {
      const d = seg.data ?? {};
      const name = String(d["name"] ?? d["file_name"] ?? (seg.type === "file" ? d["file"] : "") ?? "");
      if (seg.type !== "video" && !(seg.type === "file" && isVideoName(name))) continue;
      const fileId = String(d["file_id"] ?? d["id"] ?? d["file"] ?? d["url"] ?? "");
      // QQ 群文件 ID 可以是 /UUID；这里只传给协议接口，不作为本地路径读取。
      if (!fileId || (seg.type === "file" && /^(?:https?:|file:|[A-Za-z]:[\\/])/.test(fileId))) continue;
      try {
        const source: QqVideoSource = { kind: seg.type === "video" ? "video" : "file", fileId, name,
          ...(Number.isFinite(Number(d["busid"])) ? { busid: Number(d["busid"]) } : {}),
          ...(Number(d["size"] ?? d["file_size"]) > 0 ? { size: Number(d["size"] ?? d["file_size"]) } : {}),
          ...(typeof d["url"] === "string" ? { url: d["url"] } : {}),
        };
        const attachment = this.videos?.register(chatKey, source);
        if (attachment) out.push(attachment);
      } catch { console.warn("[鱼缸] 视频附件登记失败", chatKey); }
    }
    return out;
  }

  /** 只允许宿主登记来源刷新地址，不向模型开放协议调用。 */
  async videoUrl(source: QqVideoSource, groupId: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let response: any;
    if (source.kind === "video") {
      if (source.url && /^https?:\/\//.test(source.url)) return source.url;
      if (/^https?:\/\//.test(source.fileId)) return source.fileId;
      response = await this.call("get_file", { file: source.fileId }, signal);
    } else {
      response = await this.call("get_group_file_url", { group_id: groupId, file_id: source.fileId,
        ...(source.busid !== undefined ? { busid: source.busid } : {}),
      }, signal);
    }
    const d = response?.data ?? response;
    const url = d?.url ?? d?.file_url ?? (typeof d?.file === "string" && /^https?:\/\//.test(d.file) ? d.file : undefined);
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("video_download_failed");
    return url;
  }

  async call(action: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) {
      const err = new Error("OneBot 未连接") as Error & { notSent?: boolean };
      err.notSent = true;
      throw err;
    }
    const echo = `yg${++this.#seq}`;
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.#pending.delete(echo); };
      const abort = (): void => { cleanup(); reject(signal?.reason ?? new Error("已取消")); };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`${action} 超时`)); }, 20_000);
      timer.unref?.();
      this.#pending.set(echo, { resolve: (value) => { cleanup(); resolve(value); }, reject: (error) => { cleanup(); reject(error); } });
      signal?.addEventListener("abort", abort, { once: true });
      try { ws.send(JSON.stringify({ action, params, echo })); } catch (error) { cleanup(); reject(error); }
    });
  }

  /** 配速发送（决策 23 的下沉实现）：每条物理消息实际发送前按会话键排队，相邻两次发送的间隔不小于 sendPacingSeconds；
   *  发送成功才触发 onSent，失败不记钟（间隔只数相邻两次「实际发送」）。
   *  时间槽在等待之前预占（F-c212bfa2581d）：同会话并发调用据已预占的槽依次排在其后，不再一起算出同一个 waitMs
   *  同时睡醒同时发出；本次发送失败则回滚预占，后续发送不必为它多等一个配速。
   *  与 sendGroup 条间的抖动延迟叠加：先抖动后配速等待，二者语义独立（抖动拟人、配速防刷屏）。 */
  async #pacedSend<T>(chatKey: string, send: () => Promise<T>): Promise<T> {
    // 活跃批次互斥（F-d4e9798d3993）：该会话有整批播报在途时先等它收尾，必须置于配速早退分支之前——
    // 否则 sendPacingSeconds = 0 时普通消息会绕过 #lastSentAt 直接插进板块之间；用循环而非单次 await 接住收尾瞬间排进来的下一批
    while (this.#activeBatches.has(chatKey)) await this.#activeBatches.get(chatKey);
    const pacing = typeof this.#pacingSeconds === "function" ? this.#pacingSeconds() : this.#pacingSeconds;
    if (pacing === undefined || !Number.isFinite(pacing) || pacing <= 0) {
      const result = await send();
      this.#lastSentAt.set(chatKey, Date.now());
      this.#markSent(chatKey);
      return result;
    }
    const previous = this.#lastSentAt.get(chatKey);
    const now = Date.now();
    const slot = previous === undefined ? now : Math.max(now, previous + pacing * 1000);
    this.#lastSentAt.set(chatKey, slot);
    if (slot > now) await sleep(slot - now);
    let result: T;
    try {
      result = await send();
    } catch (error) {
      // 失败回滚：仅当没人在我之后又预占过（否则更晚的槽已在，我的空槽不影响配速，保留即可）
      if (this.#lastSentAt.get(chatKey) === slot) {
        if (previous === undefined) this.#lastSentAt.delete(chatKey);
        else this.#lastSentAt.set(chatKey, previous);
      }
      throw error;
    }
    this.#markSent(chatKey);
    return result;
  }

  /** 整批原子排槽（新闻多板块播报）：带 itemIntervalMs 的一批文本一次性预占全批时间槽——首条仍守全局配速
 *  （slot_0 = max(now, prev + pacing)），其后每条按固定间隔落在 slot_0 + k × intervalMs（不被全局配速拉长、不叠抖动）。
 *  活跃批次互斥（F-d4e9798d3993 / F-8b23d96a7110）：本批在途期间把收尾 Promise 登记进 #activeBatches，同会话的普通发送
 *  （#pacedSend，含配速 0 的早退分支）与后续整批一律等它结束，绝不插队进板块之间——不再靠「提前把 #lastSentAt 写成预估末槽」
 *  挡并发：某条 RPC 超出预估末槽时那种挡法会让后继消息按过时的末槽醒来插队。
 *  #lastSentAt 只在整批退出时按实际发送进度落定：全部发完写到整批真实完成时刻（慢 RPC 超出末槽时后继消息仍从真实完成
 *  时刻起守全局配速）；中途失败回到最后一条实际发出的时刻（第 0 条失败即 previous），失败条不占槽；再原样抛出（sendGroup 附 sentIds）。 */
  async #pacedSendBatch<T>(chatKey: string, count: number, intervalMs: number, sendAt: (index: number) => Promise<T>): Promise<T[]> {
    while (this.#activeBatches.has(chatKey)) await this.#activeBatches.get(chatKey);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    // 登记必须紧随循环退出同步完成（中间不跨 await），否则别的等待者会趁隙插进板块之间
    this.#activeBatches.set(chatKey, done);
    const pacing = typeof this.#pacingSeconds === "function" ? this.#pacingSeconds() : this.#pacingSeconds;
    const pacingMs = typeof pacing === "number" && Number.isFinite(pacing) && pacing > 0 ? pacing * 1000 : 0;
    const previous = this.#lastSentAt.get(chatKey);
    const now = Date.now();
    const slot0 = previous === undefined || pacingMs <= 0 ? now : Math.max(now, previous + pacingMs);
    const slots = Array.from({ length: count }, (_, k) => slot0 + k * intervalMs);
    const results: T[] = [];
    // 最后一条实际发出（RPC 成功返回）的时刻：中途失败时 #lastSentAt 回到它；第 0 条就失败则仍是 previous
    let lastSentAt = previous;
    try {
      for (let k = 0; k < count; k++) {
        const wait = slots[k]! - Date.now();
        if (wait > 0) await sleep(wait);
        results.push(await sendAt(k));
        lastSentAt = Date.now();
        this.#markSent(chatKey);
      }
      // 全部发完：从整批真实完成时刻起算全局配速（慢 RPC 时它晚于预估末槽）；只往后推，不覆盖可能更晚的预占
      this.#lastSentAt.set(chatKey, Math.max(this.#lastSentAt.get(chatKey) ?? 0, Date.now()));
      return results;
    } catch (error) {
      // 失败条不占槽：回到最后一条实际发出的时刻（一条都没发出就回到 previous / 不建键）
      if (lastSentAt === undefined) this.#lastSentAt.delete(chatKey);
      else this.#lastSentAt.set(chatKey, lastSentAt);
      throw error;
    } finally {
      if (this.#activeBatches.get(chatKey) === done) {
        this.#activeBatches.delete(chatKey);
        resolveDone();
      }
    }
  }

  #markSent(chatKey: string): void {
    this.#onSent?.(chatKey);
    for (const handler of this.#sentListeners) handler(chatKey);
  }

  /** 发语音：内容走 base64://，绕开 QQ 沙盒对本地路径的限制（已实测）。语音也是一条物理消息，同样配速。 */
  async sendVoiceGroup(groupId: number, bytes: Buffer): Promise<void> {
    await this.#pacedSend(`qq:group:${groupId}`, () =>
      this.call("send_group_msg", {
        group_id: groupId,
        message: [{ type: "record", data: { file: `base64://${bytes.toString("base64")}` } }],
      }),
    );
  }

  async sendVoicePrivate(userId: number, bytes: Buffer): Promise<void> {
    await this.#pacedSend(`qq:private:${userId}`, () =>
      this.call("send_private_msg", {
        user_id: userId,
        message: [{ type: "record", data: { file: `base64://${bytes.toString("base64")}` } }],
      }),
    );
  }

  /** 按顺序发几条文本，中间加抖动；第一句可以引用触发消息。逐条返回实际 message_id
   *  （OneBot v11 send_group_msg 响应；中途失败时已成功条目挂在错误的 sentIds 上）。
   *  每条文本都是一条物理消息：发送前按会话配速等待，成功即触发 onSent（逐条置位）。
   *  带 itemIntervalMs（新闻多板块播报）时改走整批原子排槽：条间固定间隔、不叠抖动、并发普通发送不插队。 */
  async sendGroup(groupId: number, texts: readonly string[], options: SendOptions = {}): Promise<(number | string)[]> {
    const delay = options.delayMs ?? (() => 700 + Math.floor(Math.random() * 1200));
    const chatKey = `qq:group:${groupId}`;
    const ids: (number | string)[] = [];
    const sendAt = async (index: number): Promise<void> => {
      // 段顺序固定：quote → at → text。@ 只挂在第一条：连说几句时每句都带一遍 @ 会刷屏
      const segments = buildGroupTextSegments(texts[index]!, index === 0 ? { quote: options.quote, mentions: options.mentions } : {});
      const id = messageIdOf(await this.call("send_group_msg", { group_id: groupId, message: segments }));
      if (id !== undefined) ids.push(id);
    };
    const interval = options.itemIntervalMs;
    const batch = typeof interval === "number" && Number.isFinite(interval) && interval >= 0 && texts.length > 0;
    try {
      if (batch) {
        await this.#pacedSendBatch(chatKey, texts.length, interval, sendAt);
      } else {
        for (const index of texts.keys()) {
          await this.#pacedSend(chatKey, () => sendAt(index));
          if (index < texts.length - 1) await sleep(delay());
        }
      }
    } catch (error) {
      // 部分失败：已成功条目随错误上抛（/评 定位链路只记成功条，见 fish.sentmap）；
      // 已有部分发出时清除 notSent，避免外层把它误当成「整条完全未发出」而丢弃。
      if (ids.length > 0 && error instanceof Error) {
        (error as OneBotSendFailure).sentIds = ids;
        delete (error as { notSent?: boolean }).notSent;
      }
      throw error;
    }
    return ids;
  }

  /** 私聊不接收 mentions：私聊里没有「@谁」这回事，出口层已经拒绝带 @ 的私聊发送。每条文本同样配速。
   *  文本走 text 段数组（与 sendGroup 同款）：裸字符串会被协议端当 CQ 码串解析，正文里的 [CQ:image,file=…] 即成注入（F-a5dbba6420ac）。 */
  async sendPrivate(userId: number, texts: readonly string[]): Promise<void> {
    for (const text of texts) {
      await this.#pacedSend(`qq:private:${userId}`, () =>
        this.call("send_private_msg", { user_id: userId, message: [{ type: "text", data: { text } }] }),
      );
    }
  }

  async sendImagePrivate(userId: number, filePath: string): Promise<void> {
    const { readFile } = await import("node:fs/promises");
    await this.#pacedSend(`qq:private:${userId}`, async () => {
      const data = (await readFile(filePath)).toString("base64");
      await this.call("send_private_msg", {
        user_id: userId,
        message: [{ type: "image", data: { file: `base64://${data}` } }],
      });
    });
  }

  /** 发群图片：段顺序与 sendGroup 一致（quote → at → image），无字纯图也走这里；私聊发图不变。
   *  成功时返回该消息实际 message_id（同 sendGroup，供 /评 定位链路记账）。图片也是一条物理消息：配速与 onSent 同样适用。 */
  async sendImageGroup(groupId: number, filePath: string, options: { quote?: number | string; mentions?: readonly string[] } = {}): Promise<number | string | undefined> {
    // QQ 是沙盒应用，读不了容器外的本地文件（EPERM）；自己读好后以 base64 传入，
    // NapCat 直接用数据发图，不经文件系统。局域网 WS 内传几 MB 无压力。
    const { readFile } = await import("node:fs/promises");
    return messageIdOf(
      await this.#pacedSend(`qq:group:${groupId}`, async () => {
        const data = (await readFile(filePath)).toString("base64");
        const segments = buildGroupImageSegments(data, options);
        return this.call("send_group_msg", { group_id: groupId, message: segments });
      }),
    );
  }

  /** 发群文件：QQ 会把图片消息再压一遍，超阈值的大图改走这里以文件原样发出（阈值判定在适配器层）。
   *  内容同样走 base64:// 绕开 QQ 沙盒 EPERM；name 缺省取路径末段文件名。文件也是一条物理消息：配速与 onSent 同样适用，
   *  读文件同样放在配速等待之后（同 sendImageGroup）。 */
  async sendFileGroup(groupId: number, filePath: string, name?: string): Promise<void> {
    const { readFile } = await import("node:fs/promises");
    await this.#pacedSend(`qq:group:${groupId}`, async () => {
      const data = (await readFile(filePath)).toString("base64");
      await this.call("upload_group_file", { group_id: groupId, file: `base64://${data}`, name: uploadFileName(filePath, name) });
    });
  }

  /** 发私聊文件（同 sendFileGroup，大图超阈值时改走这里）。 */
  async sendFilePrivate(userId: number, filePath: string, name?: string): Promise<void> {
    const { readFile } = await import("node:fs/promises");
    await this.#pacedSend(`qq:private:${userId}`, async () => {
      const data = (await readFile(filePath)).toString("base64");
      await this.call("upload_private_file", { user_id: userId, file: `base64://${data}`, name: uploadFileName(filePath, name) });
    });
  }

  /** 贴表情回应（NapCat 扩展）。 */
  async react(messageId: number | string, emoji: string): Promise<void> {
    await this.call("set_msg_emoji_like", { message_id: messageId, emoji_id: emoji, set: true });
  }

  /** 回应群里的戳一戳（NapCat/OneBot 扩展）。 */
  async sendPoke(groupId: number, userId: number): Promise<void> {
    await this.call("send_poke", { group_id: groupId, user_id: userId });
  }

  async groupInfo(groupId: number): Promise<{ name: string; count: number; owner: string } | null> {
    try {
      const res = await this.call("get_group_info", { group_id: groupId, no_cache: true });
      const data = res?.data ?? {};
      return {
        name: String(data.group_name ?? `群${groupId}`),
        count: Number(data.member_count ?? 0),
        owner: String(data.owner_id ?? "?"),
      };
    } catch {
      return null;
    }
  }

  /** 群成员名单（5 分钟缓存）：只为把 @ 的 QQ 号换成看得懂的名字，不参与判定。 */
  #memberCache = new Map<number, { at: number; members: { nickname: string; userId: string }[] }>();
  #memberLoading = new Map<number, Promise<{ nickname: string; userId: string }[]>>();

  /** 自身在各群的实时称呼缓存（群名片 + QQ 昵称 + QQ 号）：仅兜底识别 NapCat 退化成文本段的 @。 */
  #selfAliasesCache = new Map<
    number,
    { selfId: number; at: number; lastForcedRefreshAt: number | null; aliases: string[] }
  >();
  #selfAliasesLoading = new Map<string, Promise<string[] | null>>();

  async #fetchSelfAliases(groupId: number, selfId: number): Promise<string[] | null> {
    const key = `${groupId}:${selfId}`;
    let loading = this.#selfAliasesLoading.get(key);
    if (!loading) {
      loading = (async () => {
        const callWithTimeout = async (action: string, params: Record<string, unknown>): Promise<any> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              this.call(action, params).catch(() => null),
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 3_000);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };
        const info = await callWithTimeout("get_group_member_info", {
          group_id: groupId,
          user_id: selfId,
          no_cache: true,
        });
        const card = typeof info?.data?.card === "string" ? info.data.card.trim() : "";
        let nickname = typeof info?.data?.nickname === "string" ? info.data.nickname.trim() : "";
        let ok = info !== null;
        if (!card && !nickname) {
          const login = await callWithTimeout("get_login_info", {});
          if (login !== null) {
            ok = true;
            if (typeof login?.data?.nickname === "string") nickname = login.data.nickname.trim();
          }
        }
        if (!ok) return null;
        return normalizeSelfAliases([card, nickname, String(selfId)]);
      })().finally(() => {
        if (this.#selfAliasesLoading.get(key) === loading) {
          this.#selfAliasesLoading.delete(key);
        }
      });
      this.#selfAliasesLoading.set(key, loading);
    }
    return loading;
  }

  async #tryPromoteDegradedSelfMention(
    groupId: number,
    selfId: number,
    segments: OneBotSegment[],
  ): Promise<OneBotSegment[]> {
    if (selfId <= 0 || hasExplicitSelfAt(segments, selfId) || !hasDegradedAtCandidate(segments)) {
      return segments;
    }
    const now = Date.now();
    const cached = this.#selfAliasesCache.get(groupId);
    const cacheValid = Boolean(cached && cached.selfId === selfId && now - cached.at <= 300_000);

    if (cacheValid && cached) {
      const hit = promoteDegradedSelfMentions(segments, selfId, cached.aliases);
      if (hit.promoted) return hit.segments;
      // 刚改了群名片/昵称时，未命中旧缓存即触发 no_cache 实时刷新（10 秒节流，防止 @别人 刷 RPC）
      if (cached.lastForcedRefreshAt !== null && now - cached.lastForcedRefreshAt < 10_000) {
        return segments;
      }
      cached.lastForcedRefreshAt = now;
      const fresh = await this.#fetchSelfAliases(groupId, selfId);
      if (!fresh) return segments;
      this.#selfAliasesCache.set(groupId, {
        selfId,
        at: Date.now(),
        lastForcedRefreshAt: now,
        aliases: fresh,
      });
      return promoteDegradedSelfMentions(segments, selfId, fresh).segments;
    }

    const fresh = await this.#fetchSelfAliases(groupId, selfId);
    if (fresh) {
      this.#selfAliasesCache.set(groupId, {
        selfId,
        at: Date.now(),
        lastForcedRefreshAt: null,
        aliases: fresh,
      });
      return promoteDegradedSelfMentions(segments, selfId, fresh).segments;
    }
    // 查名片失败不写入缓存；但仍可用当前帧的 selfId 兜底识别 @QQ号
    return promoteDegradedSelfMentions(segments, selfId, [String(selfId)]).segments;
  }

  async #memberName(groupId: number, qq: string): Promise<string | undefined> {
    const cached = this.#memberCache.get(groupId);
    if (cached && Date.now() - cached.at <= 300_000) {
      return cached.members.find((m) => m.userId === qq)?.nickname;
    }
    let loading = this.#memberLoading.get(groupId);
    if (!loading) {
      loading = this.groupMembers(groupId, 10_000)
        .then((members) => {
          if (members.length > 0) {
            this.#memberCache.set(groupId, { at: Date.now(), members });
          }
          return members;
        })
        .finally(() => {
          if (this.#memberLoading.get(groupId) === loading) {
            this.#memberLoading.delete(groupId);
          }
        });
      this.#memberLoading.set(groupId, loading);
    }
    const members = await loading;
    return members.find((m) => m.userId === qq)?.nickname;
  }

  async groupMembers(groupId: number, limit = 30): Promise<{ nickname: string; userId: string }[]> {
    try {
      const res = await this.call("get_group_member_list", { group_id: groupId });
      const list = (res?.data ?? []) as { nickname?: string; card?: string; user_id?: number }[];
      return list.slice(0, limit).map((m) => ({
        nickname: String(m.card || m.nickname || m.user_id),
        userId: String(m.user_id),
      }));
    } catch {
      return [];
    }
  }

  // ─── 群数据采集（Phase 1）：5 个严格只读查询。与上面的 groupMembers（吞错返回 []）语义分开——
  //    这里底层 call() 报错 / 超时 / 非 0 retcode / 非对象响应一律向上抛出，让快照能区分「接口失败」与「合法空列表」。
  //    连接状态判定复用既有 isConnected()，不另起实现。 ───

  /** 取单条消息（get_msg）：完整保留 message_id / message_seq / time / group_id / group_name / user_id / sender / message /
   *  emoji_likes_list（未知字段一并透传，id 类字段归一为字符串）；仅消息不存在（空 data）返回 null，其余失败一律抛出。 */
  async getMessage(messageId: string | number, signal?: AbortSignal): Promise<RawOneBotMessage | null> {
    const payload = unwrapData(await this.call("get_msg", { message_id: messageId }, signal));
    return isRecord(payload) ? normalizeRawMessage(payload) : null;
  }

  /** 群历史消息（get_group_msg_history）：count 夹紧 1..50（缺省 20）；兼容 `{ messages: [...] }` 与纯数组响应，
   *  统一按 `compareMessageChronology` 升序（从旧到新：time 优先、同秒按 message_seq）归一化输出，屏蔽不同 NapCat 版本 reverse_order 的顺序差异。 */
  async groupMsgHistory(
    groupId: number,
    opts: { messageSeq?: number; count?: number; reverseOrder?: boolean; signal?: AbortSignal } = {},
  ): Promise<RawOneBotMessage[]> {
    const count = Math.min(50, Math.max(1, Math.floor(numOf(opts.count, 20))));
    const payload = unwrapData(await this.call("get_group_msg_history", {
      group_id: groupId,
      count,
      ...(opts.messageSeq !== undefined ? { message_seq: opts.messageSeq } : {}),
      ...(opts.reverseOrder !== undefined ? { reverse_order: opts.reverseOrder } : {}),
    }, opts.signal));
    const list = Array.isArray(payload) ? payload : isRecord(payload) ? payload["messages"] : undefined;
    if (!Array.isArray(list)) throw new Error("get_group_msg_history 响应非消息列表");
    return list
      .filter(isRecord)
      .map(normalizeRawMessage)
      .sort(compareMessageChronology);
  }

  /** 群成员全量档案（get_group_member_list, no_cache）：逐项归一化为 18 字段 GroupMemberRecord，全数返回不截断；
   *  旧 groupMembers(groupId, limit = 30) 的签名与行为保持不变。 */
  async groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]> {
    const list = unwrapData(await this.call("get_group_member_list", { group_id: groupId, no_cache: true }, signal));
    if (!Array.isArray(list)) throw new Error("get_group_member_list 响应非成员列表");
    return list.filter(isRecord).map((m) => parseGroupMemberRecord(m, groupId));
  }

  /** 群精华列表（get_essence_msg_list）：content 段机械压平为 ≤ 300 字单行 preview，不调模型。 */
  async groupEssenceList(groupId: number, signal?: AbortSignal): Promise<EssenceMessageRecord[]> {
    const list = unwrapData(await this.call("get_essence_msg_list", { group_id: groupId }, signal));
    if (!Array.isArray(list)) throw new Error("get_essence_msg_list 响应非列表");
    return list.filter(isRecord).map(parseEssenceRecord);
  }

  /** 群相册列表（get_qun_album_list）：沿 `has_more && attach_info` 翻页，硬上限 10 页 + 按 albumId 去重防死循环
   *  （整页全是已见项或 attach_info 不再前进即视为无进展，停止翻页），兼容纯数组响应；
   *  albumId 兼容 `album_id ?? qun_album_id ?? albumId ?? id`（键名随 NapCat 版本浮动）；拿不到 id 的条目 albumId 为空串，
   *  此时按内容指纹去重——空串不得把不同相册误合并丢弃；
   *  任一页失败整次抛出，不交付半截结果。 */
  async groupAlbumList(groupId: number, signal?: AbortSignal): Promise<GroupAlbumRecord[]> {
    const out: GroupAlbumRecord[] = [];
    const seen = new Set<string>();
    let attachInfo: string | undefined;
    for (let page = 0; page < ALBUM_MAX_PAGES; page++) {
      const res: unknown = await this.call("get_qun_album_list", { group_id: groupId, ...(attachInfo !== undefined ? { attach_info: attachInfo } : {}) }, signal);
      const list = albumListPageOf(res);
      if (!Array.isArray(list)) throw new Error("get_qun_album_list 响应非相册列表");
      let progressed = false;
      for (const item of list) {
        if (!isRecord(item)) continue;
        const albumId = strOf(item["album_id"] ?? item["qun_album_id"] ?? item["albumId"] ?? item["id"]);
        // 有 id 按 id 去重；无 id（空串）按内容指纹，避免空串把不同相册误判为「已见」
        const fingerprint = albumId !== "" ? `id:${albumId}` : `content:${JSON.stringify(item)}`;
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        out.push({ ...item, albumId });
        progressed = true;
      }
      const next = albumPagingOf(res);
      if (!next.hasMore || !next.attachInfo) break;
      if (!progressed || next.attachInfo === attachInfo) break;
      attachInfo = next.attachInfo;
    }
    return out;
  }

  /** 拉一条合并转发的子消息列表；超时 5s、连接断开等一切失败一律返回 null，由调用方保留失败占位。 */
  async getForwardMsg(id: string): Promise<{
    messageId?: number | string;
    sender: { nickname?: string; userId?: string };
    message: OneBotSegment[];
  }[] | null> {
    try {
      // call 内建超时是 20s（对拉取来说太久），这里 race 一个 5s 时钟先到先得；
      // call 的承诺被 .catch 挂住，晚到的 20s 超时不会变成未处理拒绝。
      const res = await Promise.race([
        this.call("get_forward_msg", { message_id: id }).catch(() => null),
        sleep(5_000).then(() => null),
      ]);
      // OB11 文档：列表在 data.messages；节点内容字段各实现叫 message 或 content，都收。
      const raw = res?.data?.messages ?? res?.data ?? res?.messages;
      if (!Array.isArray(raw)) return null;
      return raw.map((item: any) => ({
        ...(typeof item?.message_id === "number" || typeof item?.message_id === "string"
          ? { messageId: item.message_id }
          : {}),
        sender: {
          nickname: item?.sender?.nickname == null ? undefined : String(item.sender.nickname),
          ...(typeof item?.sender?.user_id === "number" || typeof item?.sender?.user_id === "string"
            ? { userId: String(item.sender.user_id) }
            : {}),
        },
        message: (Array.isArray(item?.message)
          ? item.message
          : Array.isArray(item?.content)
            ? item.content
            : []) as OneBotSegment[],
      }));
    } catch {
      return null;
    }
  }

  /** 把一个转发合集展开成结构化附件（前 10 条）；子图 ≤2 张沿用统一压缩图路径；语音 ≤2 条经缓存转写，超出或关闭写 [语音]。 */
  async #expandForward(id: string, msg: Pick<IncomingMessage, "images" | "imageSegments">, allowVoice: boolean): Promise<ForwardAttachment> {
    const subs = await this.getForwardMsg(id);
    if (!subs || subs.length === 0) {
      return { id, total: 0, children: [], truncated: false };
    }
    const children: ForwardChildMessage[] = [];
    let subImages = 0;
    let subRecords = 0;
    for (const [index, sub] of subs.slice(0, 10).entries()) {
      let body = "";
      const images: string[] = [];
      const imageSlots: number[] = [];
      for (const seg of sub.message ?? []) {
        if (!seg || typeof seg !== "object") continue;
        if (seg.type === "text") body += String(seg.data?.["text"] ?? "");
        else if (seg.type === "image") {
          if (subImages < 2) {
            const slot = msg.images.length;
            body += ` [图片#${slot}] `;
            msg.imageSegments.push(seg);
            msg.images.push({ ref: "" });
            imageSlots.push(slot);
            images.push("");
            subImages++;
          } else {
            body += ` ${inboundSeg("inbound_image_unexpanded")} `;
          }
        } else if (seg.type === "record") {
          // 语音：最多转写前 2 条（与子图对称）；超出或关闭时写 [语音]，不再退化为 [不支持的消息]
          let transcript: string | null = null;
          if (allowVoice && subRecords < VOICE_MAX_TRANSCRIBE_PER_MESSAGE) {
            subRecords++;
            transcript = await this.#transcribeRecordSegment(seg);
          }
          body += ` ${inboundSeg("inbound_seg_record")}${transcript ? ` ${transcript}` : ""} `;
        } else if (seg.type === "forward") {
          // 嵌套转发不递归；同步阶段拿不到子消息数，占位不写 N。
          body += ` ${inboundSeg("inbound_nested_forward")} `;
        } else if (seg.type === "json") {
          // 分享卡片（图文/链接，com.tencent.tuwen 等）：粗提 title，提不到给通用占位
          const raw = String(seg.data?.["data"] ?? "");
          const title = raw.match(/"title"\s*:\s*"([^"]{1,60})"/)?.[1] ?? "";
          body += ` ${title ? inboundSeg("inbound_share_card_titled", { title }) : inboundSeg("inbound_share_card")} `;
        } else if (seg.type === "face") {
          // QQ 小表情按表情真源表还原（[斜眼笑] / [doge]），让鱼看懂子消息里的表情
          body += ` ${formatQqFace(seg.data?.["id"])} `;
        } else if (seg.type === "mface") {
          // 商城 / 动画表情：不再落进 [不支持的消息]
          body += ` ${formatQqMface(seg.data?.["summary"])} `;
        } else if (seg.type !== "reply" && seg.type !== "at") {
          body += ` ${inboundSeg("inbound_unsupported")} `;
        }
      }
      const child: ForwardChildMessage = {
        position: index + 1,
        ...(sub.messageId !== undefined ? { messageId: sub.messageId } : {}),
        ...(sub.sender.userId ? { userId: sub.sender.userId } : {}),
        nickname: sub.sender.nickname ?? "",
        text: body.replace(/\s+/g, " ").trim(),
        images,
      };
      this.#forwardImageSlots.set(child, imageSlots);
      children.push(child);
    }
    return {
      id,
      total: subs.length,
      children,
      truncated: subs.length > children.length,
    };
  }

  #syncForwardImages(msg: IncomingMessage): void {
    const attachments = [msg.forward, msg.quoted?.forward].filter(
      (attachment): attachment is ForwardAttachment => attachment !== undefined,
    );
    for (const attachment of attachments) {
      for (const child of attachment.children) {
        const slots = this.#forwardImageSlots.get(child) ?? [];
        if (slots.length === 0) continue;
        (child as { images: string[] }).images = slots.map((slot) => msg.images[slot]?.ref ?? "");
      }
    }
  }

  /** 引用消息里文件形式图片（type=file）的取链：段内已有直链 / 可读本地路径直接用；群消息且有 file_id（或 id）先走
   *  get_group_file_url（NapCat 扩展；busid 合法才带），失败或私聊回退 OneBot 标准 get_file（有 file_id 传 file_id，否则传 file）。
   *  解析结果统一交 downloadImage：有界下载（DEFAULT_LIMITS.maxMediaBytes = 32 MiB ≥ /meta 的 25 MiB 读取上限）、
   *  魔数校验、落盘，不绕过任何机械边界；任何失败返回 null，由调用方只丢这一张。 */
  async #resolveImageFileSegment(seg: OneBotSegment, groupId: number | undefined): Promise<OneBotSegment | null> {
    if (!this.#mediaRoot && !this.#sandboxRoot) return null;
    const d = seg.data ?? {};
    const direct = await toDownloadableSegment(d);
    if (direct) return direct;
    const fileId = String(d["file_id"] ?? d["id"] ?? "").trim();
    const file = String(d["file"] ?? "").trim();
    if (!fileId && !file) return null;
    if (groupId !== undefined && fileId) {
      try {
        const busid = numericBusid(d["busid"]);
        const res = await this.call("get_group_file_url", {
          group_id: groupId,
          file_id: fileId,
          ...(busid !== undefined ? { busid } : {}),
        });
        const resolved = await toDownloadableSegment(res?.data ?? res);
        if (resolved) return resolved;
      } catch {
        /* 取链失败：回退 get_file */
      }
    }
    try {
      const res = await this.call("get_file", fileId ? { file_id: fileId } : { file });
      return await toDownloadableSegment(res?.data ?? res);
    } catch {
      return null;
    }
  }

  /** 把图片落盘到 mediaRoot/inbound，返回相对引用。
   *  入站机械边界：只认 http(s) 直链（协议侧的 file:// / 容器绝对路径一律不读，C11）；下载经全局并发信号量、
   *  DNS 公网守卫（环回 / 私网 / 链路本地 / 内网服务名 / 解析失败一律拒）、禁默认重定向、带 AbortSignal 超时、
   *  content-length 预检 + 流式累计字节上限；魔数认真实格式；任何异常/部分写入/转换失败都在 finally 里清掉半成品。 */
  #notifyImageSaved(root: string, ref: string, segment: OneBotSegment): void {
    if (!this.#onImageSaved) return;
    try {
      const fullPath = resolve(root, ref);
      const isGif = /\.gif$/i.test(ref);
      const skipOcr = isGif || isStickerImageSegment(segment);
      this.#onImageSaved(fullPath, { skipOcr });
    } catch {
      /* 预热旁路失败绝不阻断入站链路 */
    }
  }

  async downloadImage(segment: OneBotSegment, mediaRoot: string): Promise<IncomingImage | null> {
    const data = segment.data ?? {};
    const url = String(data["url"] ?? "");
    if (!/^https?:\/\//.test(url)) return null;
    const maxBytes = DEFAULT_LIMITS.maxMediaBytes;
    try {
      const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");

      const bytes = await fetchInbound(
        url,
        maxBytes,
        this.#lookup,
        this.#replayAssetOrigin !== undefined ? { replayAssetOrigin: this.#replayAssetOrigin } : undefined,
      );
      if (!bytes || bytes.length === 0) return null;

      // 按魔数认真实格式，按真实扩展名落盘；伪装扩展名会让 look 按 MIME 表发错标数据。
      const kind = sniffImageMagic(bytes);
      if (!kind) return null;
      const stem = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const name = `${stem}.${kind.ext}`;
      if (kind.convert) {
        // HEIC/HEIF/BMP/TIFF：模型不认，在独立临时目录归一化成 JPEG 后经 writeFileInRootNoFollow 落盘，杜绝跟随目录软链。
        // macOS 走自带 sips（参数逐字保留）；其它平台走 sharp worker，否则容器内这类图直接丢。
        const workDir = mkdtempSync(join(tmpdir(), "yg-qq-img-"));
        const raw = join(workDir, name);
        const jpg = join(workDir, `${stem}.jpg`);
        try {
          writeFileSync(raw, bytes);
          let jpgBytes: Buffer | null = null;
          if (!usesSips()) {
            const buf = await toJpegViaWorkerAsync(raw);
            if (!buf || buf.length === 0) return null;
            jpgBytes = buf;
          } else {
            const { spawnCapture } = await import("../media/spawn-capture.ts");
            const sips = await spawnCapture("sips", ["-s", "format", "jpeg", raw, "--out", jpg], { timeoutMs: 20_000 });
            if (sips.status !== 0 || !existsSync(jpg)) return null;
            jpgBytes = readFileSync(jpg);
          }
          writeFileInRootNoFollow(mediaRoot, `inbound/${stem}.jpg`, jpgBytes);
          return { ref: `inbound/${stem}.jpg` };
        } finally {
          try {
            rmSync(workDir, { recursive: true, force: true });
          } catch {
            /* 清不掉也不阻塞入站 */
          }
        }
      }
      writeFileInRootNoFollow(mediaRoot, `inbound/${name}`, bytes);
      return { ref: `inbound/${name}` };
    } catch {
      return null;
    }
  }

  /** 优雅退出用：显式断开 WS，让协议端立即感知重连，不等它自己的超时。 */
  close(): void {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.#stopHeartbeat();
    for (const timer of this.#pokeTimers) clearTimeout(timer);
    this.#pokeTimers.clear();
    for (const [, p] of this.#pending) p.reject(new Error("连接已断开"));
    this.#pending.clear();
    const ws = this.#ws;
    this.#ws = undefined;
    try {
      ws?.close?.();
    } catch {
      /* 已断则罢 */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** 消费侧按 arrivalSeq 恢复收到顺序：实现已上提到平台无关层（src/channel/types.ts），这里保留既有导入路径。 */
export { orderByArrival } from "../channel/types.ts";

/** 与 AbortSignal 竞速：信号先到返回 null（底层 Promise 继续跑但结果丢弃，其拒绝也被吞掉），否则透传结果 / 异常。 */
function withAbortRace<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      resolve(null);
    };
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}
