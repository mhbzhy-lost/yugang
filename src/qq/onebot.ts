/**
 * 极简 OneBot v11 客户端（零依赖，用 Node 内置 WebSocket）。
 * 只做这个项目需要的事：收消息、发消息（可拆条、可引用）、贴表情、查群档案、下载图片、
 * 展开合并转发（限一层，文本进上下文、子图走同一落盘路径）。
 * 大图可改走文件形式（upload_group_file / upload_private_file，base64:// 传内容），避开 QQ 对图片消息的二次压缩。
 */

import { basename } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import { InboundVideoStore, isVideoName, type VideoAttachment, type QqVideoSource } from "../media/inbound-video.ts";
import { isLookDisabled } from "../tools/look/tool.ts";
import { DEFAULT_LIMITS } from "../egress/policy.ts";
import { sniffImageMagic, toJpegViaWorkerAsync, usesSips } from "../media/image-ops.ts";
import { isBlockedIp, validateBrowserUrl } from "../browser/ssrf.ts";
import { renderForwardAttachment, type ForwardAttachment, type ForwardChildMessage, type QuotedMessage } from "./model-input.ts";
import { downloadQqMediaBytes } from "../media/video-download.ts";

/** 入站图片下载超时（毫秒）：AbortSignal 覆盖连接与整个 body 读取，慢链接/挂死连接不会无限占用。 */
const DOWNLOAD_TIMEOUT_MS = 30_000;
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

/** DNS 解析器形状（与 dns.promises.lookup 的 `{ all: true }` 调用同形）：返回主机的全部地址，调用方逐个过公网校验。 */
export type DnsLookup = (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
const defaultLookup: DnsLookup = (hostname, options) => dnsLookup(hostname, options);

/**
 * OneBot v11 的纯类型（事件帧 / 消息段 / 入站消息 / 发送选项 / 发送失败）已抽到叶模块 ./types.ts，
 * 字段与平台无关的 src/channel/types.ts 逐一对齐（IncomingMessage 是 ChannelMessage 的 QQ 形态）；
 * 这里原样 re-export，既有导入路径不变。
 */
import type { IncomingImage, IncomingMention, IncomingMessage, OneBotEvent, OneBotSegment, OneBotSendFailure, SendOptions, ShareCard } from "./types.ts";
export type { IncomingImage, IncomingMention, IncomingMessage, OneBotEvent, OneBotSegment, OneBotSendFailure, SendOptions, ShareCard } from "./types.ts";
import type {
  EssenceMessageRecord,
  FaceSegmentRef,
  GroupAlbumRecord,
  GroupEmojiLike,
  GroupMemberRecord,
  GroupNoticeEvent,
  GroupNoticeKind,
  MfaceSegmentRef,
  RawOneBotMessage,
} from "./types.ts";
export type {
  EssenceMessageRecord,
  FaceSegmentRef,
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
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** 文件上传展示的文件名：只保留路径末段（不带目录）；显式传入的 name 优先。 */
function uploadFileName(filePath: string, name?: string): string {
  return name !== undefined && name.length > 0 ? name : basename(filePath);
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
  /** 适配器层订阅（src/adapters/qq）：与构造期回调并行触发，返回退订函数。 */
  #sentListeners = new Set<(chatKey: string) => void>();
  #pokeListeners = new Set<NonNullable<OneBotOptions["onPoke"]>>();
  /** 尚未执行的回戳定时器，优雅退出时取消，避免断开后再发协议请求。 */
  #pokeTimers = new Set<ReturnType<typeof setTimeout>>();
  /** 会话键 → 最近一次物理消息的发送时刻槽（等待前预占、失败回滚，内存态，重启归零，首条不等待）：配速按它排队。 */
  #lastSentAt = new Map<string, number>();

  #shouldDownloadMedia?: (frame: OneBotEvent) => boolean;
  /** 入站图片直链的 DNS 解析器（缺省 dns.promises.lookup）；解析结果逐个过公网 IP 校验。 */
  #lookup: DnsLookup;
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

  constructor(url: string, token?: string, mediaRoot?: string, options: OneBotOptions = {}) {
    this.#url = url;
    this.#token = token;
    this.#mediaRoot = mediaRoot;
    this.videos = mediaRoot ? new InboundVideoStore(mediaRoot) : undefined;
    this.#videoGroupAllowed = options.videoGroupAllowed;
    this.#pacingSeconds = options.pacingSeconds;
    this.#onSent = options.onSent;
    this.#onPoke = options.onPoke;
    this.#onGroupNotice = options.onGroupNotice;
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
        // 被引消息的文本：纯文本被引也要把原文带上，否则鱼答非所问（旧版只管图）
        const quotedText = Array.isArray(quotedMessage)
          ? quotedMessage.filter((s: OneBotSegment) => s?.type === "text")
              .map((s: OneBotSegment) => String((s.data as Record<string, unknown> | undefined)?.["text"] ?? ""))
              .join("")
              .trim()
              .slice(0, 200)
          : "";
        // 被引消息里的语音：只取首个 record 段，受同一门控与缓存转写；始终保留 [语音] 前缀，文本截断 ≤ 200 码点。
        let quotedVoiceToken = "";
        if (Array.isArray(quotedMessage) && !parsed.quoted?.forward) {
          const recordSeg = quotedMessage.find((s: OneBotSegment) => s?.type === "record");
          if (recordSeg) {
            const transcript = allowVoice ? await this.#transcribeRecordSegment(recordSeg) : null;
            quotedVoiceToken = transcript ? `[语音] ${truncateCodePoints(transcript, VOICE_QUOTED_TRANSCRIPT_MAX)}` : "[语音]";
          }
        }
        if (!parsed.quoted?.forward) {
          const savedList: string[] = [];
          if (allowMedia) {
            for (const seg of imageSegs) {
              // 单张取链 / 下载失败只丢这一张：外层 catch 会把整个 quoted 打回空壳，这里必须自己吞掉。
              try {
                const target = seg.type === "image" ? seg : await this.#resolveImageFileSegment(seg, parsed.groupId);
                const saved = target ? await this.downloadImage(target, this.#mediaRoot) : null;
                if (saved) savedList.push(saved.ref);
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
        return transcript ? `[语音] ${transcript}` : "[语音]";
      });
      const spoken = transcripts.filter((text): text is string => Boolean(text));
      if (spoken.length > 0) parsed.voiceTranscript = spoken.join(" ");
      parsed.recordSegments = [];
    }
    // 直发图、合集子图和回复合集子图统一在结构化水合完成后落盘；引用正文仍不回写 parsed.text。
    if (parsed.imageSegments.length > 0 && this.#mediaRoot) {
      const skipImages = !allowMedia || (isLookDisabled() && !parsed.mentionsBot);
      for (const [index, segment] of parsed.imageSegments.entries()) {
        if (skipImages) {
          parsed.text = parsed.text.replace(`[图片#${index}]`, "[图]");
          continue;
        }
        const saved = await this.downloadImage(segment, this.#mediaRoot);
        const shown = saved ? `[图片 ${saved.ref}]` : "[图片 读不到]";
        parsed.text = parsed.text.replace(`[图片#${index}]`, shown);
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
   *  每条文本都是一条物理消息：发送前按会话配速等待，成功即触发 onSent（逐条置位）。 */
  async sendGroup(groupId: number, texts: readonly string[], options: SendOptions = {}): Promise<(number | string)[]> {
    const delay = options.delayMs ?? (() => 700 + Math.floor(Math.random() * 1200));
    const ids: (number | string)[] = [];
    for (const [index, text] of texts.entries()) {
      // 段顺序固定：quote → at → text。@ 只挂在第一条：连说几句时每句都带一遍 @ 会刷屏
      const segments = buildGroupTextSegments(text, index === 0 ? { quote: options.quote, mentions: options.mentions } : {});
      try {
        const id = messageIdOf(
          await this.#pacedSend(`qq:group:${groupId}`, () =>
            this.call("send_group_msg", { group_id: groupId, message: segments }),
          ),
        );
        if (id !== undefined) ids.push(id);
      } catch (error) {
        // 部分失败：已成功条目随错误上抛（/评 定位链路只记成功条，见 fish.sentmap）；
        // 已有部分发出时清除 notSent，避免外层把它误当成「整条完全未发出」而丢弃。
        if (ids.length > 0 && error instanceof Error) {
          (error as OneBotSendFailure).sentIds = ids;
          delete (error as { notSent?: boolean }).notSent;
        }
        throw error;
      }
      if (index < texts.length - 1) await sleep(delay());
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
            body += " [图片 未展开] ";
          }
        } else if (seg.type === "record") {
          // 语音：最多转写前 2 条（与子图对称）；超出或关闭时写 [语音]，不再退化为 [不支持的消息]
          let transcript: string | null = null;
          if (allowVoice && subRecords < VOICE_MAX_TRANSCRIBE_PER_MESSAGE) {
            subRecords++;
            transcript = await this.#transcribeRecordSegment(seg);
          }
          body += transcript ? ` [语音] ${transcript} ` : " [语音] ";
        } else if (seg.type === "forward") {
          // 嵌套转发不递归；同步阶段拿不到子消息数，占位不写 N。
          body += " [嵌套转发] ";
        } else if (seg.type === "json") {
          // 分享卡片（图文/链接，com.tencent.tuwen 等）：粗提 title，提不到给通用占位
          const raw = String(seg.data?.["data"] ?? "");
          const title = raw.match(/"title"\s*:\s*"([^"]{1,60})"/)?.[1] ?? "";
          body += title ? ` [分享卡片：${title}] ` : " [分享卡片] ";
        } else if (seg.type === "face") {
          body += " [表情] ";
        } else if (seg.type !== "reply" && seg.type !== "at") {
          body += " [不支持的消息] ";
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
    if (!this.#mediaRoot) return null;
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
  async downloadImage(segment: OneBotSegment, mediaRoot: string): Promise<IncomingImage | null> {
    const data = segment.data ?? {};
    const url = String(data["url"] ?? "");
    if (!/^https?:\/\//.test(url)) return null;
    const maxBytes = DEFAULT_LIMITS.maxMediaBytes;
    try {
      const { mkdirSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = join(mediaRoot, "inbound");
      mkdirSync(dir, { recursive: true });

      const bytes = await fetchInbound(url, maxBytes, this.#lookup);
      if (!bytes || bytes.length === 0) return null;

      // 按魔数认真实格式，按真实扩展名落盘；伪装扩展名会让 look 按 MIME 表发错标数据。
      const kind = sniffImageMagic(bytes);
      if (!kind) return null;
      const stem = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const raw = join(dir, `${stem}.${kind.ext}`);
      const jpg = join(dir, `${stem}.jpg`);
      const name = `${stem}.${kind.ext}`;
      const final = join(dir, name);
      // kept = 本次真正要留下的成品；其余路径（原始件/半成品/失败件）一律在 finally 清掉。
      let kept = "";
      try {
        if (kind.convert) {
          // HEIC/HEIF/BMP/TIFF：模型不认，归一化成 JPEG。
          // macOS 走自带 sips（参数逐字保留）；其它平台走 sharp worker，否则容器内这类图直接丢。
          writeFileSync(raw, bytes);
          if (!usesSips()) {
            const buf = await toJpegViaWorkerAsync(raw);
            if (!buf || buf.length === 0) return null;
            writeFileSync(jpg, buf);
            kept = jpg;
            return { ref: `inbound/${stem}.jpg` };
          }
          const { spawnCapture } = await import("../media/spawn-capture.ts");
          const sips = await spawnCapture("sips", ["-s", "format", "jpeg", raw, "--out", jpg], { timeoutMs: 20_000 });
          if (sips.status !== 0 || !existsSync(jpg)) return null;
          kept = jpg;
          return { ref: `inbound/${stem}.jpg` };
        }
        writeFileSync(final, bytes);
        kept = final;
        return { ref: `inbound/${name}` };
      } finally {
        for (const file of [raw, jpg, final]) {
          if (file === kept) continue;
          try {
            rmSync(file, { force: true });
          } catch {
            /* 清不掉也不阻塞入站 */
          }
        }
      }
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

/** 入站图片下载的全局并发信号量：进程内同时最多 4 个在途、最多 16 个排队，再多的直接拒（F-85bb3ad2c7d1：
 *  每帧 void #onFrame 并发触发、下载又在闸门/防抖之前，白名单群连发原图可顶爆内存和连接）。 */
const DOWNLOAD_CONCURRENCY = 4;
const DOWNLOAD_QUEUE_MAX = 16;

class BoundedSemaphore {
  readonly #max: number;
  readonly #maxQueued: number;
  #active = 0;
  #waiters: (() => void)[] = [];
  constructor(max: number, maxQueued: number) {
    this.#max = max;
    this.#maxQueued = maxQueued;
  }
  /** 取一个槽（空闲则立即，否则排队）；排队已满时抛错，由调用方按失败处理。返回释放函数。 */
  async acquire(): Promise<() => void> {
    if (this.#active < this.#max) {
      this.#active += 1;
    } else {
      if (this.#waiters.length >= this.#maxQueued) throw new Error("download_queue_full");
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
      });
    }
    return this.#release;
  }
  /** 释放：有排队者则把槽直接交给最早的那个（在途数不变），否则在途数减一。 */
  #release = (): void => {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#active -= 1;
  };
}

const downloadSemaphore = new BoundedSemaphore(DOWNLOAD_CONCURRENCY, DOWNLOAD_QUEUE_MAX);

/** 经全局并发信号量下载一张入站图：排队已满 / 守卫拒绝 / 超时 / 超限一律 null，不留半成品。 */
async function fetchInbound(url: string, maxBytes: number, lookup: DnsLookup): Promise<Uint8Array | null> {
  let release: () => void;
  try {
    release = await downloadSemaphore.acquire();
  } catch {
    return null;
  }
  try {
    return await fetchBounded(url, maxBytes, lookup);
  } finally {
    release();
  }
}

/** 入站图片下载（机械边界）：公网 HTTP(S) + DNS IP 守卫（F-5ce2bdecb8cc / F-ac4db4a9a09a；M4：放弃脆弱的域名白名单，
 *  QQ 图片 CDN 域名多且常变）——① URL 层仅 http(s)、无凭据、端口非 0、主机名不是内网服务名 / 单段名 /
 *  私网或环回 IP 字面量；② DNS 层解析出的每个地址都必须是公网 IP，解析失败 fail-closed（fetch 无法钉住 IP，
 *  校验与连接之间的 rebinding 窗口为已知残余风险）。禁默认重定向（redirect: "error"，3xx 一律失败）；AbortSignal
 *  超时覆盖连接与整个 body 读取；content-length 预检 + 单 Buffer 流式写入累计字节上限（已知长度按声明预分配，
 *  未知按几何增长封顶 maxBytes，不再「chunks + 整包拷贝」双份占内存；谎报长度/压缩传输/无限流都挡得住）。
 *  任何失败返回 null，不留半成品。 */
async function fetchBounded(url: string, maxBytes: number, lookup: DnsLookup): Promise<Uint8Array | null> {
  const target = validateBrowserUrl(url);
  if (!target.ok) return null;
  let addresses: Awaited<ReturnType<DnsLookup>>;
  try {
    addresses = await lookup(target.hostname, { all: true });
  } catch {
    return null;
  }
  if (!Array.isArray(addresses) || addresses.length === 0) return null;
  if (addresses.some((item) => !item || isBlockedIp(item.address))) return null;
  try {
    const res = await fetch(target.url, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) return null;
    const declared = Number(res.headers.get("content-length") ?? "");
    const declaredLength = Number.isFinite(declared) && declared > 0 ? declared : 0;
    if (declaredLength > maxBytes) return null;
    const body = res.body;
    if (!body) return null;
    const reader = body.getReader();
    let out = Buffer.allocUnsafe(declaredLength > 0 ? declaredLength : Math.min(64 * 1024, maxBytes));
    let off = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (off + value.byteLength > maxBytes) return null;
        if (off + value.byteLength > out.length) {
          const grown = Buffer.allocUnsafe(Math.min(Math.max(out.length * 2, off + value.byteLength), maxBytes));
          out.copy(grown, 0, 0, off);
          out = grown;
        }
        out.set(value, off);
        off += value.byteLength;
      }
    } finally {
      // 超限/异常都要把流关掉，不让连接挂着继续收字节。
      try {
        await reader.cancel();
      } catch {
        /* 已关则罢 */
      }
    }
    return off === out.length ? out : out.subarray(0, off);
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

function senderName(response: any): string {
  const sender = (response?.data ?? response)?.sender ?? {};
  return String(sender.card || sender.nickname || "").trim().slice(0, 20);
}

function senderId(response: any): string {
  const sender = (response?.data ?? response)?.sender ?? {};
  const id = sender.user_id;
  return typeof id === "number" || typeof id === "string" ? String(id) : "";
}

/** 把 token 追加成 WS URL 的 ?access_token= 查询参数。Node 原生 WebSocket 会静默丢弃自定义 headers，鉴权只能走 query。 */
export function withAccessToken(url: string, token: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}access_token=${encodeURIComponent(token)}`;
}

/**
 * 解析 QQ 分享卡片的 JSON（小程序分享、结构化分享两种壳子）。
 *
 * 实测样例（B 站小程序，2026-10-30）：
 *   app: com.tencent.miniapp_01
 *   prompt: "[QQ小程序]买人生第一辆车之前要先学会算账…"
 *   meta.detail_1: { title: "哔哩哔哩", desc: "买人生第一辆车…", qqdocurl: "https://b23.tv/3watppp" }
 * 另一种壳子 com.tencent.structmsg 把信息放在 meta.news 里，字段名是 jumpUrl。
 */
export function parseShareCard(raw: unknown): ShareCard | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const meta = obj?.meta ?? {};
  const detail = meta.detail_1 ?? meta.news ?? meta.detail_2 ?? {};
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = detail?.[key] ?? obj?.[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return undefined;
  };
  const title = pick("title");
  const desc = pick("desc", "description", "prompt");
  const url = pick("qqdocurl", "jumpUrl", "url", "source_url");
  const preview = pick("preview");
  if (!title && !desc && !url) return null;
  return {
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(url ? { url } : {}),
    ...(preview ? { preview } : {}),
  };
}

interface MentionAccumulator {
  mentions: IncomingMention[];
  atOthers: string[];
  atOtherNames: string[];
}

/**
 * 归一化一处 @：结构化 mentions 与兼容字段一起推进，返回要追加到正文的文本。
 * 三种 kind 的正文策略与旧实现一致：@鱼 不留字、@全体 留标记、@别人 留名字。
 */
function applyMention(
  qq: string,
  rawName: string,
  selfId: number,
  acc: MentionAccumulator,
): { text: string; kind: IncomingMention["kind"] } {
  const name = rawName.trim();
  if (qq === String(selfId)) {
    acc.mentions.push({ qq, name: name || qq, kind: "bot" });
    return { text: "", kind: "bot" };
  }
  if (qq === "all") {
    // @全体：说的是所有人，不是点名鱼；保留标记，别当「叫自己」
    acc.mentions.push({ qq, name: "全体成员", kind: "all" });
    acc.atOthers.push("all");
    acc.atOtherNames.push("全体成员");
    return { text: " @全体成员 ", kind: "all" };
  }
  // 昵称能拿到就用昵称，拿不到用 QQ 号：模型要能看出这句是 @ 别人的
  acc.mentions.push({ qq, name: name || qq, kind: "other" });
  acc.atOthers.push(qq);
  acc.atOtherNames.push(name || qq);
  return { text: ` @${name || qq} `, kind: "other" };
}

/** CQ 码的转义实体（规范里就这四个）；只还原文本，不去猜码。 */
const CQ_ENTITIES: Record<string, string> = { "&#91;": "[", "&#93;": "]", "&#44;": ",", "&amp;": "&" };

function unescapeCq(text: string): string {
  return text.replace(/&#91;|&#93;|&#44;|&amp;/g, (entity) => CQ_ENTITIES[entity] ?? entity);
}

/** CQ 码里的 `k=v,k=v` 参数；逗号在值里是转义的，所以按裸逗号切安全。 */
function parseCqParams(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const cut = pair.indexOf("=");
    if (cut <= 0) continue;
    params[pair.slice(0, cut).trim()] = unescapeCq(pair.slice(cut + 1));
  }
  return params;
}

/**
 * CQ 字符串 → 段数组（与数组消息共用段结构）：逐个 CQ 码解析为 `{ type, data }`（保留 face / image / reply / video 等全部类型的参数），
 * 普通文本做规范要求的反转义。入站（message_format=string）与 Phase 2 消息截图（get_msg 返回字符串形态）共用。
 */
export function parseCqSegments(raw: string): OneBotSegment[] {
  const out: OneBotSegment[] = [];
  let cursor = 0;
  for (const hit of raw.matchAll(/\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/g)) {
    if (hit.index! > cursor) out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor, hit.index)) } });
    out.push({ type: hit[1], data: parseCqParams(hit[2] ?? "") });
    cursor = hit.index! + hit[0].length;
  }
  if (cursor < raw.length) out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor)) } });
  return out;
}

/** 消费侧按 arrivalSeq 恢复收到顺序：实现已上提到平台无关层（src/channel/types.ts），这里保留既有导入路径。 */
export { orderByArrival } from "../channel/types.ts";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSelfAliases(raw: readonly (string | number | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

function hasExplicitSelfAt(segments: readonly OneBotSegment[], selfId: number): boolean {
  const selfStr = String(selfId);
  for (const seg of segments) {
    if (seg && typeof seg === "object" && seg.type === "at" && String(seg.data?.["qq"] ?? "") === selfStr) {
      return true;
    }
  }
  return false;
}

function hasDegradedAtCandidate(segments: readonly OneBotSegment[]): boolean {
  for (const seg of segments) {
    if (!seg || typeof seg !== "object" || seg.type !== "text") continue;
    const text = String(seg.data?.["text"] ?? "");
    if (/(?:^|[\s\u200b\u200c\u200d\ufeff])@\S/u.test(text)) return true;
  }
  return false;
}

/**
 * NapCat/NTQQ 偶发把 @ 自己退化成纯文本段（例如 `{"type":"text","data":{"text":"@Loji"}}`）。
 * 仅当文本中的 `@<称呼>` 精确命中鱼当前的群名片、QQ 昵称或 QQ 号（且右侧不接字母/数字/下划线/连字符/点号等防前缀撞车）时，
 * 才提升为标准 `at` 段；纯引用或 `@别人` 一律原样保留。
 */
export function promoteDegradedSelfMentions(
  segments: readonly OneBotSegment[],
  selfId: number,
  aliases: readonly string[],
): { segments: OneBotSegment[]; promoted: boolean } {
  if (selfId <= 0) return { segments: [...segments], promoted: false };
  const normalized = normalizeSelfAliases([...aliases, String(selfId)]);
  if (normalized.length === 0) return { segments: [...segments], promoted: false };

  const body = normalized.map(escapeRegExp).join("|");
  const pattern = new RegExp(
    `(^|[\\s\\u200b\\u200c\\u200d\\ufeff])@(${body})(?=$|[\\s\\u200b\\u200c\\u200d\\ufeff,，。！？!?:：;；、)）\\]】》>'"”’])`,
    "giu",
  );

  let promoted = false;
  const out: OneBotSegment[] = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== "object" || seg.type !== "text") {
      out.push(seg);
      continue;
    }
    const text = String(seg.data?.["text"] ?? "");
    pattern.lastIndex = 0;
    let cursor = 0;
    let matchedInSeg = false;
    for (const hit of text.matchAll(pattern)) {
      const idx = hit.index!;
      const leading = hit[1] ?? "";
      const matchedAlias = hit[2] ?? "";
      const before = text.slice(cursor, idx) + leading;
      if (before) out.push({ type: "text", data: { text: before } });
      out.push({ type: "at", data: { qq: String(selfId), name: matchedAlias } });
      cursor = idx + hit[0].length;
      matchedInSeg = true;
      promoted = true;
    }
    if (!matchedInSeg) {
      out.push(seg);
    } else if (cursor < text.length) {
      out.push({ type: "text", data: { text: text.slice(cursor) } });
    }
  }
  return { segments: out, promoted };
}

/**
 * 把正文里的 `@号码` 补成 `@昵称(号码)`。
 *
 * 只改这个号码自己的占位：号码后面紧跟数字的不动（`@12` 不能把 `@123` 改掉），
 * 昵称里的 `$&`、`$1` 也不能被当成替换模式（用函数式 replacer，不做字符串模板拼装）。
 */
export function fillAtName(text: string, qq: string, name: string): string {
  if (!/^\d+$/.test(qq) || !name) return text;
  return text.replace(new RegExp(`@${qq}(?!\\d)`, "g"), () => `@${name}(${qq})`);
}

/**
 * 用成员名单把入站消息里 `@别人` 的号码补成「昵称(QQ)」：状态、兼容字段、正文三处同步。
 *
 * 只补本群真实成员（lookup 拿不到就原样留着）；@全体、空名、非数字号码一律跳过，
 * 否则会把 `@全体成员` 或异常段拼成奇怪的文字。
 */
export async function completeAtNames(
  parsed: IncomingMessage,
  lookup: (qq: string) => Promise<string | undefined> | string | undefined,
): Promise<void> {
  if (!parsed.atOthers?.length) return;
  const names = parsed.atOtherNames ?? [];
  for (const [index, qq] of parsed.atOthers.entries()) {
    if (!/^\d+$/.test(qq) || parsed.groupId === undefined) continue;
    const known = names[index];
    if (known && known !== qq) continue;
    const name = (await lookup(qq))?.trim();
    if (!name || name === qq) continue;
    names[index] = name;
    // 结构化 mentions 与兼容字段同步：模型可见的标注只认 mentions
    const mention = parsed.mentions?.find((m) => m.kind === "other" && m.qq === qq);
    if (mention) mention.name = name;
    parsed.text = fillAtName(parsed.text, qq, name);
  }
  parsed.atOtherNames = names;
}

/**
 * 纯媒体消息形态：正文剥掉图片占位后为空且带图——按内容标 gif / image（有任一 gif 段按 gif）。
 * 段里的 file / url 扩展名在解析时就能拿到，不等异步下载。
 */
function mediaOnlyOf(text: string, imageSegments: readonly OneBotSegment[]): "gif" | "image" | undefined {
  if (imageSegments.length === 0) return undefined;
  if (text.replace(/\[图片#\d+\]/g, "").trim().length > 0) return undefined;
  const isGif = (seg: OneBotSegment): boolean => {
    const file = String(seg.data?.["file"] ?? "");
    const url = String(seg.data?.["url"] ?? "");
    return /\.gif([?#]|$)/i.test(file) || /\.gif([?#]|$)/i.test(url);
  };
  return imageSegments.some(isGif) ? "gif" : "image";
}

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

/** 只认 http(s) 直链；其它（file:// / 相对路径 / 本地路径）一律空串。 */
function httpUrlOf(value: unknown): string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : "";
}

/** 按码点截断（不切断代理对）。 */
function truncateCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") : text;
}

// ─── 群数据采集（Phase 1）：值归一化与记录解析的纯函数助手（零副作用，不触网） ───

/** 群相册分页硬上限（防服务端 has_more 恒真时死循环）。 */
const ALBUM_MAX_PAGES = 10;
/** 群精华 preview 的码点上限。 */
const ESSENCE_PREVIEW_MAX = 300;

/** 宽松取字符串：string 原样，有限 number 转串；null / undefined / 对象给空串。 */
function strOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** 宽松取有限数：number 直通，非空数字串转数，其余给 fallback。 */
function numOf(value: unknown, fallback = 0): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** 有效 time：协议端给的正有限秒级 Unix 时间；0 / 负 / NaN / 缺失视为无效。 */
function chronologyTimeOf(m: RawOneBotMessage): number | undefined {
  const t = m.time;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : undefined;
}

function hasMessageSeq(m: RawOneBotMessage): boolean {
  return typeof m.message_seq === "number" && Number.isFinite(m.message_seq);
}

/**
 * 消息时序比较器（从旧到新；`groupMsgHistory` 与截图取材 `mergeDedup` 共用同一严格弱序）：
 *  - 两边都有有效 `time`：按 time 升序，同秒再按 `message_seq`（缺失按 0）；
 *  - 至少一边缺 `time` 但两边都有 `message_seq`：按 `message_seq` 升序；
 *  - 其余：按 time 升序（缺失按 0 排最前）。
 * 绝不把 10 位 `time` 与 6 位 `message_seq` 直接相减——旧实现 `(message_seq ?? time ?? 0)` 会让缺 `message_seq` 的早发消息被甩到末尾。
 */
export function compareMessageChronology(a: RawOneBotMessage, b: RawOneBotMessage): number {
  const ta = chronologyTimeOf(a);
  const tb = chronologyTimeOf(b);
  if (ta !== undefined && tb !== undefined) {
    return ta !== tb ? ta - tb : (a.message_seq ?? 0) - (b.message_seq ?? 0);
  }
  if (hasMessageSeq(a) && hasMessageSeq(b)) return (a.message_seq ?? 0) - (b.message_seq ?? 0);
  return (ta ?? 0) - (tb ?? 0);
}

/** 宽松取布尔：只认 true / 1 / "1" / "true"（避免 "0" 被 Boolean() 当成真）。 */
function boolOf(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 协议帧给出且非 null / undefined 才算有值（空串、0 都算有值，由各字段自行决定要不要省略）。 */
function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** 取 OneBot 响应的 data：带 data 键的信封取 data（含 null），没有信封的裸响应取本身。 */
function unwrapData(res: unknown): unknown {
  return isRecord(res) && "data" in res ? res["data"] : res;
}

/** face 段 → 结构化引用；resultId / chainCount 仅在协议端给出时带上。 */
function faceRefOf(data: Record<string, unknown> | undefined): FaceSegmentRef {
  const ref: FaceSegmentRef = { id: strOf(data?.["id"]) };
  const resultId = strOf(data?.["resultId"] ?? data?.["result_id"]);
  if (resultId) ref.resultId = resultId;
  if (hasValue(data?.["chainCount"] ?? data?.["chain_count"]) && strOf(data?.["chainCount"] ?? data?.["chain_count"]) !== "") {
    const chainCount = numOf(data?.["chainCount"] ?? data?.["chain_count"], Number.NaN);
    if (Number.isFinite(chainCount)) ref.chainCount = chainCount;
  }
  return ref;
}

/** mface 段 → 结构化引用（emojiId ← emoji_id，emojiPackageId ← emoji_package_id，summary 原样）。 */
function mfaceRefOf(data: Record<string, unknown> | undefined): MfaceSegmentRef {
  const ref: MfaceSegmentRef = { emojiId: strOf(data?.["emoji_id"] ?? data?.["emojiId"]) };
  const emojiPackageId = strOf(data?.["emoji_package_id"] ?? data?.["emojiPackageId"]);
  if (emojiPackageId) ref.emojiPackageId = emojiPackageId;
  const summary = strOf(data?.["summary"]);
  if (summary) ref.summary = summary;
  return ref;
}

/** 发送者角色 / 群名片 / 昵称分列与 message_seq / time（eventTime = time * 1000）：只收协议帧给出且有值的项。 */
function collectSenderMeta(frame: OneBotEvent): Pick<IncomingMessage, "senderRole" | "senderCard" | "senderNickname" | "messageSeq" | "eventTime"> {
  const role = frame.sender?.role;
  const card = frame.sender?.card;
  const nickname = frame.sender?.nickname;
  const messageSeq = hasValue(frame.message_seq) && strOf(frame.message_seq) !== "" ? numOf(frame.message_seq, Number.NaN) : Number.NaN;
  const eventTime = typeof frame.time === "number" && Number.isFinite(frame.time) && frame.time > 0 ? frame.time * 1000 : Number.NaN;
  return {
    ...(role === "owner" || role === "admin" || role === "member" ? { senderRole: role } : {}),
    ...(card ? { senderCard: card } : {}),
    ...(nickname ? { senderNickname: nickname } : {}),
    ...(Number.isFinite(messageSeq) ? { messageSeq } : {}),
    ...(Number.isFinite(eventTime) ? { eventTime } : {}),
  };
}

/** get_msg / get_group_msg_history 的单条消息：未知字段原样透传，只把 id 类字段归一为字符串、message 归一为段数组或原字符串。 */
function normalizeRawMessage(raw: Record<string, unknown>): RawOneBotMessage {
  const sender = isRecord(raw["sender"]) ? raw["sender"] : undefined;
  const role = sender?.["role"];
  const likes = Array.isArray(raw["emoji_likes_list"]) ? raw["emoji_likes_list"] : undefined;
  const message = raw["message"];
  return {
    ...raw,
    message_id: strOf(raw["message_id"]),
    ...(hasValue(raw["message_seq"]) ? { message_seq: numOf(raw["message_seq"]) } : {}),
    ...(hasValue(raw["time"]) ? { time: numOf(raw["time"]) } : {}),
    ...(hasValue(raw["group_id"]) ? { group_id: strOf(raw["group_id"]) } : {}),
    ...(typeof raw["group_name"] === "string" ? { group_name: raw["group_name"] } : {}),
    ...(hasValue(raw["user_id"]) ? { user_id: strOf(raw["user_id"]) } : {}),
    ...(sender
      ? {
          sender: {
            ...sender,
            ...(hasValue(sender["user_id"]) ? { user_id: strOf(sender["user_id"]) } : {}),
            ...(hasValue(sender["nickname"]) ? { nickname: strOf(sender["nickname"]) } : {}),
            ...(hasValue(sender["card"]) ? { card: strOf(sender["card"]) } : {}),
            ...(role === "owner" || role === "admin" || role === "member" ? { role } : {}),
          },
        }
      : {}),
    message: (Array.isArray(message) ? message : typeof message === "string" ? message : []) as OneBotSegment[],
    ...(typeof raw["raw_message"] === "string" ? { raw_message: raw["raw_message"] } : {}),
    ...(likes
      ? {
          emoji_likes_list: likes
            .filter(isRecord)
            .map((like) => ({
              emoji_id: strOf(like["emoji_id"]),
              ...(hasValue(like["emoji_type"]) ? { emoji_type: strOf(like["emoji_type"]) } : {}),
              count: numOf(like["count"]),
            })),
        }
      : {}),
  };
}

/** get_group_member_list 单项 → 18 字段 GroupMemberRecord（缺省值兜底；role 只认 owner / admin，其余归 member）。 */
function parseGroupMemberRecord(m: Record<string, unknown>, groupId: number): GroupMemberRecord {
  const role = m["role"];
  return {
    groupId: strOf(m["group_id"] ?? groupId),
    userId: strOf(m["user_id"]),
    nickname: strOf(m["nickname"]),
    card: strOf(m["card"]),
    role: role === "owner" || role === "admin" ? role : "member",
    title: strOf(m["title"]),
    level: strOf(m["level"]),
    qqLevel: numOf(m["qq_level"]),
    sex: strOf(m["sex"]),
    age: numOf(m["age"]),
    area: strOf(m["area"]),
    joinTime: numOf(m["join_time"]),
    lastSentTime: numOf(m["last_sent_time"]),
    titleExpireTime: numOf(m["title_expire_time"]),
    shutUpTimestamp: numOf(m["shut_up_timestamp"]),
    unfriendly: boolOf(m["unfriendly"]),
    cardChangeable: boolOf(m["card_changeable"]),
    isRobot: boolOf(m["is_robot"]),
  };
}

/** get_essence_msg_list 单项 → EssenceMessageRecord。 */
function parseEssenceRecord(e: Record<string, unknown>): EssenceMessageRecord {
  return {
    messageId: strOf(e["message_id"]),
    senderId: strOf(e["sender_id"]),
    senderNickname: strOf(e["sender_nick"] ?? e["sender_nickname"]),
    senderTime: numOf(e["sender_time"]),
    operatorId: strOf(e["operator_id"]),
    operatorNickname: strOf(e["operator_nick"] ?? e["operator_nickname"]),
    operatorTime: numOf(e["operator_time"]),
    preview: flattenEssenceContent(e["content"]),
  };
}

/** 精华 content（段数组或纯字符串）机械压平：文本直取、其余段换占位、空白折叠成单行、截 ≤ 300 码点。 */
function flattenEssenceContent(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const seg of content) {
      if (!isRecord(seg)) continue;
      const type = strOf(seg["type"]);
      const data = isRecord(seg["data"]) ? seg["data"] : {};
      if (type === "text") text += ` ${strOf(data["text"])} `;
      else if (type === "at") text += ` @${strOf(data["qq"])} `;
      else if (type === "image") text += " [图片] ";
      else if (type === "face") text += " [表情] ";
      else if (type === "mface") text += " [动画表情] ";
      else if (type === "record") text += " [语音] ";
      else if (type === "video") text += " [视频] ";
      else if (type === "file") text += " [文件] ";
      else if (type === "json") text += " [卡片] ";
      else if (type === "reply" || type === "forward" || type === "") continue;
      else text += ` [${type}] `;
    }
  }
  return truncateCodePoints(text.replace(/\s+/g, " ").trim(), ESSENCE_PREVIEW_MAX);
}

/** 相册页的列表：兼容 `{ data: { album_list | list | albums | items: [...] } }` 与纯数组响应。 */
function albumListPageOf(res: unknown): unknown {
  const payload = unwrapData(res);
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload)) return payload["album_list"] ?? payload["list"] ?? payload["albums"] ?? payload["items"];
  return undefined;
}

/** 相册页的分页游标：has_more / attach_info 优先取 data 体，纯数组响应时退回信封层。 */
function albumPagingOf(res: unknown): { hasMore: boolean; attachInfo?: string } {
  const payload = unwrapData(res);
  const body = isRecord(payload) ? payload : {};
  const envelope = isRecord(res) ? res : {};
  const attachInfo = strOf(body["attach_info"] ?? envelope["attach_info"]);
  return {
    hasMore: boolOf(body["has_more"] ?? envelope["has_more"]),
    ...(attachInfo ? { attachInfo } : {}),
  };
}

// ─── 群 notice 解析（Phase 1）：12 类群通知 → GroupNoticeEvent；纯函数、绝不抛错、巨型载荷机械截断 ───

/** 名称类字段（title / cardOld / cardNew / nameNew / fileName）的码点上限。 */
const NOTICE_NAME_MAX = 500;
/** notify/poke 的 NapCat 扩展 raw_info 的码点上限（可能是整段 JSON）。 */
const NOTICE_RAW_INFO_MAX = 2000;
/** group_msg_emoji_like 的 likes 上限。 */
const NOTICE_LIKES_MAX = 50;

/** notice_type → kind；notify 族（戳一戳 / 头衔 / 群名）再按 sub_type 细分。 */
const GROUP_NOTICE_KIND_BY_TYPE: Readonly<Record<string, GroupNoticeKind | "notify">> = {
  group_recall: "group_recall",
  group_msg_emoji_like: "group_msg_emoji_like",
  essence: "essence",
  group_increase: "group_increase",
  group_decrease: "group_decrease",
  group_card: "group_card",
  group_ban: "group_ban",
  group_admin: "group_admin",
  group_upload: "group_upload",
  notify: "notify",
};
const GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE: Readonly<Record<string, GroupNoticeKind>> = {
  poke: "poke",
  title: "title",
  group_name: "group_name",
};

/** 非空字符串才截断落字段（按码点，不切断代理对）。 */
function nameField(value: unknown, max: number): string | undefined {
  const text = strOf(value);
  return text ? truncateCodePoints(text, max) : undefined;
}

/** 表情回应列表里的一位：userId / emojiId / emojiType 只在有值时带上。 */
function parseEmojiLike(like: Record<string, unknown>): GroupEmojiLike {
  const userId = strOf(like["user_id"]);
  const emojiId = strOf(like["emoji_id"]);
  const emojiType = strOf(like["emoji_type"]);
  return {
    ...(userId ? { userId } : {}),
    ...(emojiId ? { emojiId } : {}),
    ...(emojiType ? { emojiType } : {}),
  };
}

/**
 * 群 notice 帧 → GroupNoticeEvent。只认 12 类群通知：非群通知（缺 / 非法 group_id）、未知 notice_type、
 * 未知 notify 子类型、post_type 不是 notice 的帧一律 null；畸形帧（null / 数组 / 字段类型错乱）同样 null，绝不抛错。
 * userId 统一取事件主体（user_id，精华 / 表情回应取消息原作者 sender_id）；operatorId 与 userId 相同或缺失时省略。
 */
export function parseGroupNotice(frame: Record<string, unknown>, now: number = Date.now()): GroupNoticeEvent | null {
  if (!isRecord(frame)) return null;
  if (frame["post_type"] !== undefined && frame["post_type"] !== "notice") return null;
  const noticeType = strOf(frame["notice_type"]);
  // 自有键判定：普通对象查表会被 constructor / toString 等原型链键误命中，产出 kind 为函数的脏事件
  const byType = Object.hasOwn(GROUP_NOTICE_KIND_BY_TYPE, noticeType) ? GROUP_NOTICE_KIND_BY_TYPE[noticeType] : undefined;
  if (byType === undefined) return null;
  const groupId = strOf(frame["group_id"]);
  if (!/^\d+$/.test(groupId)) return null;
  const rawSubType = strOf(frame["sub_type"]);
  const kind = noticeType === "notify"
    ? (Object.hasOwn(GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE, rawSubType) ? GROUP_NOTICE_KIND_BY_NOTIFY_SUB_TYPE[rawSubType] : undefined)
    : byType;
  if (kind === undefined) return null;
  const userId = strOf(frame["user_id"] ?? frame["sender_id"]);
  const operatorId = strOf(frame["operator_id"]);
  const targetId = strOf(frame["target_id"]);
  const messageId = strOf(frame["message_id"]);
  const durationSeconds = hasValue(frame["duration"]) ? numOf(frame["duration"], Number.NaN) : 0;
  const likes = Array.isArray(frame["likes"]) ? frame["likes"] : undefined;
  const file = isRecord(frame["file"]) ? frame["file"] : undefined;
  const cardOld = nameField(frame["card_old"], NOTICE_NAME_MAX);
  const cardNew = nameField(frame["card_new"], NOTICE_NAME_MAX);
  const nameNew = nameField(frame["name_new"], NOTICE_NAME_MAX);
  const title = nameField(frame["title"], NOTICE_NAME_MAX);
  const fileName = nameField(file?.["name"] ?? file?.["file_name"], NOTICE_NAME_MAX);
  const rawInfo = nameField(frame["raw_info"], NOTICE_RAW_INFO_MAX);
  return {
    at: now,
    kind,
    groupId,
    ...(userId ? { userId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(operatorId && operatorId !== userId ? { operatorId } : {}),
    ...(messageId ? { messageId } : {}),
    // notify 族的 sub_type 就是 kind 本身，不重复落
    ...(noticeType !== "notify" && rawSubType ? { subType: rawSubType } : {}),
    ...(Number.isFinite(durationSeconds) && durationSeconds > 0 ? { durationMs: durationSeconds * 1000 } : {}),
    ...(cardOld !== undefined ? { cardOld } : {}),
    ...(cardNew !== undefined ? { cardNew } : {}),
    ...(nameNew !== undefined ? { nameNew } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
    ...(likes ? { likes: likes.filter(isRecord).slice(0, NOTICE_LIKES_MAX).map(parseEmojiLike) } : {}),
    ...(rawInfo !== undefined ? { rawInfo } : {}),
  };
}

export function parseEvent(frame: OneBotEvent, selfId: number): IncomingMessage | null {
  const userId = frame.user_id ?? 0;
  if (!userId) return null;
  // 鱼是谁：这一帧的 self_id 是权威值，缺了才退回缓存
  const self = frame.self_id || selfId;

  let text = "";
  let mentionsBot = false;
  const mentions: IncomingMention[] = [];
  const atOthers: string[] = [];
  const atOtherNames: string[] = [];
  // 结构化 @ 与兼容字段一起推进
  const atTargets: MentionAccumulator = { mentions, atOthers, atOtherNames };
  const images: IncomingImage[] = [];
  const segments: OneBotSegment[] = [];
  const replyIds: string[] = [];
  const forwardIds: string[] = [];
  const cards: ShareCard[] = [];
  const message = typeof frame.message === "string" ? parseCqSegments(frame.message) : frame.message;
  const videoSegments: OneBotSegment[] = [];
  const recordSegments: OneBotSegment[] = [];
  // 群数据采集（Phase 1）：face / mface 只结构化留档，不往 text 里拼任何字符——
  // 既有「非 @ 且无引用/合集的纯表情消息」空文本门闸因此保持原样（下方过滤条件一字不改）。
  const faces: FaceSegmentRef[] = [];
  const mfaces: MfaceSegmentRef[] = [];

  if (Array.isArray(message)) {
    for (const seg of message) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.type === "text") text += String(seg.data?.["text"] ?? "");
      else if (seg.type === "at") {
        const applied = applyMention(String(seg.data?.["qq"] ?? ""), String(seg.data?.["name"] ?? ""), self, atTargets);
        if (applied.kind === "bot") mentionsBot = true;
        text += applied.text;
      } else if (seg.type === "image") {
        text += ` [图片#${images.length}] `;
        segments.push(seg);
        images.push({ ref: "" });
      } else if (seg.type === "video" || (seg.type === "file" && isVideoName(String(seg.data?.["name"] ?? seg.data?.["file_name"] ?? seg.data?.["file"] ?? "")))) {
        text += ` [视频#${videoSegments.length}] `;
        videoSegments.push(seg);
      } else if (seg.type === "record") {
        text += ` [语音#${recordSegments.length}] `;
        recordSegments.push(seg);
      } else if (seg.type === "reply") {
        replyIds.push(String(seg.data?.["id"] ?? ""));
      } else if (seg.type === "json") {
        const card = parseShareCard(seg.data?.["data"]);
        if (card) {
          text += ` [卡片#${cards.length}] `;
          cards.push(card);
        } else {
          text += " [卡片] ";
        }
      } else if (seg.type === "forward") {
        forwardIds.push(String(seg.data?.["id"] ?? ""));
      } else if (seg.type === "face") {
        faces.push(faceRefOf(seg.data));
      } else if (seg.type === "mface") {
        mfaces.push(mfaceRefOf(seg.data));
      }
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  // 裸 @（只 @ 不带字）不丢弃：以最小占位文本继续走闸和链路，
  // 否则 chatlog 无痕，用户观感是鱼不理人。非 @ 的空文本维持丢弃。
  if (!text && mentionsBot) text = "（被 @ 了一下，没说话）";
  // 抠掉 @ 标记后只剩标点/空白/符号（含 emoji）的，也算没内容：这类消息不值得占一次抽签。
  // @ 了鱼（mentionsBot）不受此限——被点名就算只发个问号也要答；带回复/合集段的也不受此限——
  // 它们的正文可能全在引用/合集里（水合在 #onFrame），同步阶段不能丢。
  if (!mentionsBot && replyIds.length === 0 && forwardIds.length === 0
    && text.replace(/@\S+/g, " ").replace(/[\p{P}\p{S}\p{Z}\s]/gu, "") === "") return null;
  if (!text && replyIds.length === 0 && forwardIds.length === 0) return null;

  const nickname = frame.sender?.card || frame.sender?.nickname || String(userId);
  const mediaOnly = mediaOnlyOf(text, segments);
  const base = { userId, nickname, text, mentionsBot, ...(mentions.length > 0 ? { mentions } : {}), ...(atOthers.length > 0 ? { atOthers, atOtherNames } : {}), messageId: frame.message_id, images, imageSegments: segments, ...(videoSegments.length ? { videoSegments } : {}), ...(recordSegments.length ? { recordSegments } : {}), replyIds, forwardIds, ...(cards.length > 0 ? { cards } : {}), ...(mediaOnly ? { mediaOnly } : {}) };
  // 采集字段：只在协议帧给出且有值时写入（hasVoice 在 recordSegments 被水合清空之前就定下）
  const collection = collectSenderMeta(frame);
  const collected = {
    ...collection,
    ...(recordSegments.length > 0 ? { hasVoice: true } : {}),
    ...(faces.length > 0 ? { faces } : {}),
    ...(mfaces.length > 0 ? { mfaces } : {}),
  };

  if (frame.message_type === "group" && frame.group_id) {
    return { ...base, ...collected, chatKey: `qq:group:${frame.group_id}`, groupId: frame.group_id };
  }
  if (frame.message_type === "private") {
    return { ...base, ...collected, chatKey: `qq:private:${userId}`, mentionsBot: true };
  }
  return null;
}

/**
 * 组装群文本消息的 OneBot 段数组：顺序固定 quote → at → text。
 * 主动 @ 时在每个 @ 之间及最后一个 @ 与正文之间补一个空格（正文已以空白开头时不重复补），
 * 避免 QQ 端把「@昵称」和正文黏在一起。
 */
export function buildGroupTextSegments(
  text: string,
  options: { quote?: number | string; mentions?: readonly string[] } = {},
): OneBotSegment[] {
  const segments: OneBotSegment[] = [];
  if (options.quote !== undefined) {
    segments.push({ type: "reply", data: { id: String(options.quote) } });
  }
  const mentions = options.mentions ?? [];
  for (let i = 0; i < mentions.length; i++) {
    segments.push({ type: "at", data: { qq: mentions[i]! } });
    if (i < mentions.length - 1) segments.push({ type: "text", data: { text: " " } });
  }
  const body = mentions.length > 0 && !/^\s/.test(text) ? ` ${text}` : text;
  segments.push({ type: "text", data: { text: body } });
  return segments;
}

/** 构造群图片消息的 OneBot 段数组（quote → at → image）；每个 @ 后补空格与 QQ 原生一致。 */
export function buildGroupImageSegments(
  base64Data: string,
  options: { quote?: number | string; mentions?: readonly string[] } = {},
): OneBotSegment[] {
  const segments: OneBotSegment[] = [];
  if (options.quote !== undefined) segments.push({ type: "reply", data: { id: String(options.quote) } });
  for (const qq of options.mentions ?? []) {
    segments.push({ type: "at", data: { qq } });
    segments.push({ type: "text", data: { text: " " } });
  }
  segments.push({ type: "image", data: { file: `base64://${base64Data}` } });
  return segments;
}
