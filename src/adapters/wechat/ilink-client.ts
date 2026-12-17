/**
 * 微信 iLink 协议的纯原生 fetch 客户端（多平台计划 Task 5）。
 *
 * 端点与字段以官方 SDK 2.4.10（ilink-research）实测为准：
 *   - 登录：`POST ilink/bot/get_bot_qrcode?bot_type=3` → `GET ilink/bot/get_qrcode_status?qrcode=`（长轮询）；
 *     这两个接口**不带** Authorization。
 *   - 收消息：`POST ilink/bot/getupdates`（长轮询，服务端建议 35s）；`errcode`/`ret` = -14 表示 botToken
 *     失效（session timeout），抛 `IlinkTokenInvalidError` 由上层进入 1h 冷却。
 *   - 发消息：`POST ilink/bot/sendmessage`，响应的 `message_id` 是 uint64。
 *   - 媒体：`POST ilink/bot/getuploadurl` → CDN `POST upload_full_url`（AES-128-ECB 密文，
 *     响应头 `x-encrypted-param` 即下载参数）→ 放进 `image_item.media`；下载 `GET cdn/download?encrypted_query_param=`。
 *
 * 不变量：所有 uint64 id 在 JSON.parse 前加引号，一律以 string 出入；协议头每次请求随机 `X-WECHAT-UIN`；
 * 任何错误信息都不拼接 botToken；fetch 可注入，零外网单测。
 */
import { decodeIlinkAesKey, decryptAesEcb, generateWechatUin } from "./ilink-crypto.ts";

/** botToken 失效 / 会话超时：上层应暂停该账号的收发 1 小时。 */
export const ILINK_STALE_TOKEN_ERRCODE = -14;
const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const DEFAULT_CHANNEL_VERSION = "1.0.2";
/** 客户端版本 0.3.0 → major<<16 | minor<<8 | patch。 */
const DEFAULT_CLIENT_VERSION = (0 << 16) | (3 << 8) | 0;
const DEFAULT_API_TIMEOUT_MS = 20_000;
/** 服务端长轮询 hold 35s，客户端留 5s 余量。 */
const DEFAULT_LONG_POLL_TIMEOUT_MS = 40_000;
/** API JSON 响应体上限（缺 content-length 时靠流式累计兑底）：各接口回的是消息 / 凭据 / 配置，远不到这个量级。 */
export const ILINK_JSON_MAX_BYTES = 4 * 1024 * 1024;
/** 媒体下载未显式传 maxBytes 时的硬上限（与 QQ 入站媒体同量级 32 MiB）。 */
const ILINK_MEDIA_MAX_BYTES = 32 * 1024 * 1024;

/** 流式有界读响应体（F-1797fc0aec14）：content-length 预检 + 逐块累计，超限立刻 reader.cancel() 并抛错——
 *  不再先 arrayBuffer() / text() 整包读入再判大小，缺 content-length 的无限流在读取阶段即被中止。
 *  单 Buffer 写入：已知长度按声明预分配，未知按几何增长封顶 maxBytes。 */
async function readBodyBounded(res: Response, maxBytes: number, label: string): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? "");
  const declaredLength = Number.isFinite(declared) && declared > 0 ? declared : 0;
  if (declaredLength > maxBytes) throw new Error(`${label} 超过大小上限 ${maxBytes} 字节`);
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  let out = Buffer.allocUnsafe(Math.min(declaredLength > 0 ? declaredLength : 64 * 1024, maxBytes));
  let off = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (off + value.byteLength > maxBytes) throw new Error(`${label} 超过大小上限 ${maxBytes} 字节`);
      if (off + value.byteLength > out.length) {
        const grown = Buffer.allocUnsafe(Math.min(Math.max(out.length * 2, off + value.byteLength), maxBytes));
        out.copy(grown, 0, 0, off);
        out = grown;
      }
      out.set(value, off);
      off += value.byteLength;
    }
  } catch (error) {
    // 超限 / 读失败都要把流关掉，不让连接挂着继续收字节
    try {
      await reader.cancel();
    } catch {
      /* 已关则罢 */
    }
    throw error;
  }
  return off === out.length ? out : out.subarray(0, off);
}

export class IlinkTokenInvalidError extends Error {
  readonly errcode = ILINK_STALE_TOKEN_ERRCODE;
  constructor(message = "iLink botToken 已失效（errcode -14）") {
    super(message);
    this.name = "IlinkTokenInvalidError";
  }
}

/** 非 2xx 的 HTTP 应答；只带状态码与标签，不带响应正文（正文可能回显任意内容）。 */
export class IlinkApiError extends Error {
  readonly status: number;
  constructor(label: string, status: number) {
    super(`${label} HTTP ${status}`);
    this.name = "IlinkApiError";
    this.status = status;
  }
}

/** 客户端侧超时（非外部取消）。 */
export class IlinkTimeoutError extends Error {
  constructor(label: string) {
    super(`${label} 客户端超时`);
    this.name = "IlinkTimeoutError";
  }
}

export interface IlinkClientOptions {
  apiBase: string;
  cdnBase?: string;
  /** 登录接口不传；其余接口必传。 */
  botToken?: string;
  channelVersion?: string;
  clientVersion?: number;
  appId?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  longPollTimeoutMs?: number;
}

// ───────────────────────── 协议模型（camelCase；uint64 一律 string） ─────────────────────────

export interface IlinkCdnMedia {
  encryptQueryParam?: string;
  /** base64（raw 16 字节或 32 位 hex 字符串）；解密统一经 decodeIlinkAesKey。 */
  aesKey?: string;
  fullUrl?: string;
  encryptType?: number;
}

/** 入站消息部件（camelCase）：按 type 取对应字段，其余字段缺省（消费方按 type 判别，不依赖可辨识联合）。 */
export interface IlinkInboundItem {
  type: number;
  textItem?: { text: string };
  imageItem?: { media?: IlinkCdnMedia; aeskey?: string; midSize?: number; hdSize?: number; thumbMedia?: IlinkCdnMedia };
  voiceItem?: { media?: IlinkCdnMedia; text?: string; playtime?: number; encodeType?: number; sampleRate?: number };
  fileItem?: { media?: IlinkCdnMedia; fileName?: string; md5?: string; len?: string };
  videoItem?: { media?: IlinkCdnMedia; videoSize?: number; playLength?: number; thumbMedia?: IlinkCdnMedia };
}

export const ILINK_ITEM_TYPE = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 } as const;

export interface IlinkInboundMessage {
  messageId: string;
  fromUserId: string;
  toUserId: string;
  /** 存在即群聊。 */
  groupId?: string;
  clientMsgId?: string;
  createTimeMs?: number;
  /** 1 = 用户 → bot；2 = bot → 用户。 */
  messageType?: number;
  messageState?: number;
  contextToken?: string;
  items: IlinkInboundItem[];
}

export interface IlinkGetUpdatesResponse {
  ret: number;
  errcode?: number;
  errmsg?: string;
  msgs: IlinkInboundMessage[];
  getUpdatesBuf: string;
  longpollingTimeoutMs?: number;
}

export type IlinkOutboundItem =
  | { type: 1; textItem: { text: string } }
  | { type: 2; imageItem: { media: IlinkCdnMedia; midSize?: number } }
  | { type: 3; voiceItem: { media: IlinkCdnMedia } };

export interface IlinkOutboundMessage {
  toUserId: string;
  contextToken?: string;
  items: IlinkOutboundItem[];
  /** 幂等 client_id：缺省随机生成。 */
  clientId?: string;
}

export interface IlinkSendResult {
  /** uint64 string。 */
  messageId: string;
  /** 服务端若随响应滚动续签则带回，否则沿用发送时的。 */
  contextToken?: string;
}

export interface IlinkUploadUrlRequest {
  filekey: string;
  /** 1 图片 / 2 视频 / 3 文件 / 4 语音。 */
  mediaType: number;
  toUserId: string;
  rawSize: number;
  rawFileMd5: string;
  /** 密文长度（aesEcbPaddedSize）。 */
  fileSize: number;
  aesKeyHex: string;
  noNeedThumb: boolean;
}

export interface IlinkUploadUrlResponse {
  uploadFullUrl?: string;
  uploadParam?: string;
  thumbUploadParam?: string;
}

export interface IlinkQrcodeStatus {
  /** wait | scaned | confirmed | expired | scaned_but_redirect。 */
  status: string;
  botToken?: string;
  ilinkBotId?: string;
  ilinkUserId?: string;
  baseUrl?: string;
  redirectHost?: string;
}

// ───────────────────────── uint64 无损解析 ─────────────────────────

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

/** 在 JSON.parse 之前给 uint64 id 字段加引号：只改写真实对象属性，绝不碰字符串内部的同形文本。 */
export function parseLosslessJson(raw: string): unknown {
  let output = "";
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== '"') {
      output += raw[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < raw.length) {
      const char = raw[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = raw.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(raw[cursor] ?? "")) cursor++;
    if (raw[cursor] !== ":") continue;

    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += raw.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(raw[cursor] ?? "")) output += raw[cursor++];
    const numberStart = cursor;
    if (raw[cursor] === "-") cursor++;
    while (/\d/.test(raw[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && raw[numberStart] === "-")) {
      output += `"${raw.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

// ───────────────────────── wire ↔ camelCase 映射 ─────────────────────────

type Raw = Record<string, unknown>;

function isRecord(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

function toCdnMedia(raw: unknown): IlinkCdnMedia | undefined {
  if (!isRecord(raw)) return undefined;
  const media: IlinkCdnMedia = {};
  if (str(raw["encrypt_query_param"])) media.encryptQueryParam = str(raw["encrypt_query_param"]);
  if (str(raw["aes_key"])) media.aesKey = str(raw["aes_key"]);
  if (str(raw["full_url"])) media.fullUrl = str(raw["full_url"]);
  if (typeof raw["encrypt_type"] === "number") media.encryptType = raw["encrypt_type"];
  return media;
}

function toInboundItem(raw: unknown): IlinkInboundItem {
  if (!isRecord(raw)) return { type: 0 };
  const type = typeof raw["type"] === "number" ? raw["type"] : 0;
  const text = raw["text_item"];
  const image = raw["image_item"];
  const voice = raw["voice_item"];
  const file = raw["file_item"];
  const video = raw["video_item"];
  if (type === ILINK_ITEM_TYPE.TEXT && isRecord(text)) return { type, textItem: { text: str(text["text"]) } };
  if (type === ILINK_ITEM_TYPE.IMAGE && isRecord(image)) {
    return {
      type,
      imageItem: {
        media: toCdnMedia(image["media"]),
        aeskey: str(image["aeskey"]) || undefined,
        midSize: typeof image["mid_size"] === "number" ? image["mid_size"] : undefined,
        hdSize: typeof image["hd_size"] === "number" ? image["hd_size"] : undefined,
        thumbMedia: toCdnMedia(image["thumb_media"]),
      },
    };
  }
  if (type === ILINK_ITEM_TYPE.VOICE && isRecord(voice)) {
    return {
      type,
      voiceItem: {
        media: toCdnMedia(voice["media"]),
        text: str(voice["text"]) || undefined,
        playtime: typeof voice["playtime"] === "number" ? voice["playtime"] : undefined,
        encodeType: typeof voice["encode_type"] === "number" ? voice["encode_type"] : undefined,
        sampleRate: typeof voice["sample_rate"] === "number" ? voice["sample_rate"] : undefined,
      },
    };
  }
  if (type === ILINK_ITEM_TYPE.FILE && isRecord(file)) {
    return {
      type,
      fileItem: {
        media: toCdnMedia(file["media"]),
        fileName: str(file["file_name"]) || undefined,
        md5: str(file["md5"]) || undefined,
        len: str(file["len"]) || undefined,
      },
    };
  }
  if (type === ILINK_ITEM_TYPE.VIDEO && isRecord(video)) {
    return {
      type,
      videoItem: {
        media: toCdnMedia(video["media"]),
        videoSize: typeof video["video_size"] === "number" ? video["video_size"] : undefined,
        playLength: typeof video["play_length"] === "number" ? video["play_length"] : undefined,
        thumbMedia: toCdnMedia(video["thumb_media"]),
      },
    };
  }
  return { type };
}

function toInboundMessage(raw: unknown): IlinkInboundMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const items = Array.isArray(raw["item_list"]) ? raw["item_list"].map(toInboundItem) : [];
  return {
    messageId: str(raw["message_id"]),
    fromUserId: str(raw["from_user_id"]),
    toUserId: str(raw["to_user_id"]),
    groupId: str(raw["group_id"]) || undefined,
    clientMsgId: str(raw["client_id"]) || undefined,
    createTimeMs: typeof raw["create_time_ms"] === "number" ? raw["create_time_ms"] : undefined,
    messageType: typeof raw["message_type"] === "number" ? raw["message_type"] : undefined,
    messageState: typeof raw["message_state"] === "number" ? raw["message_state"] : undefined,
    contextToken: str(raw["context_token"]) || undefined,
    items,
  };
}

function fromCdnMedia(media: IlinkCdnMedia): Raw {
  const out: Raw = {};
  if (media.encryptQueryParam) out["encrypt_query_param"] = media.encryptQueryParam;
  if (media.aesKey) out["aes_key"] = media.aesKey;
  if (media.fullUrl) out["full_url"] = media.fullUrl;
  out["encrypt_type"] = media.encryptType ?? 1;
  return out;
}

function fromOutboundItem(item: IlinkOutboundItem): Raw {
  switch (item.type) {
    case 1:
      return { type: 1, text_item: { text: item.textItem.text } };
    case 2:
      return {
        type: 2,
        image_item: { media: fromCdnMedia(item.imageItem.media), ...(item.imageItem.midSize !== undefined ? { mid_size: item.imageItem.midSize } : {}) },
      };
    case 3:
      return { type: 3, voice_item: { media: fromCdnMedia(item.voiceItem.media) } };
  }
}

// ───────────────────────── 客户端 ─────────────────────────

interface RequestOptions {
  url: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  body?: BodyInit;
  timeoutMs: number;
  signal?: AbortSignal;
  label: string;
}

export class IlinkClient {
  readonly apiBase: string;
  readonly cdnBase: string;
  private readonly botToken: string;
  private readonly channelVersion: string;
  private readonly clientVersion: number;
  private readonly appId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly longPollTimeoutMs: number;

  constructor(options: IlinkClientOptions) {
    this.apiBase = options.apiBase.replace(/\/+$/, "");
    this.cdnBase = (options.cdnBase ?? DEFAULT_CDN_BASE).replace(/\/+$/, "");
    this.botToken = options.botToken ?? "";
    this.channelVersion = options.channelVersion ?? DEFAULT_CHANNEL_VERSION;
    this.clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.appId = options.appId ?? "bot";
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
  }

  private headers(authenticated: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-WECHAT-UIN": generateWechatUin(),
      "iLink-App-Id": this.appId,
      "iLink-App-ClientVersion": String(this.clientVersion),
    };
    if (authenticated) {
      headers["AuthorizationType"] = "ilink_bot_token";
      headers["Authorization"] = `Bearer ${this.botToken}`;
    }
    return headers;
  }

  /** CDN 请求不带任何 ilink 协议头（地址本身预签名）；上传需声明二进制类型。 */
  private cdnHeaders(contentType?: string): Record<string, string> {
    return contentType ? { "Content-Type": contentType } : {};
  }

  private baseInfo(): Raw {
    return { channel_version: this.channelVersion };
  }

  /** 单次 HTTP：超时计时器与外部 AbortSignal 的桥接一直活到 **响应体读取完成**（read 回调返回）才拆除——
   *  fetch 在响应头到达时就 resolve，若在那里就 clearTimeout / removeEventListener，之后 res.text() /
   *  res.arrayBuffer() 挂起的半开流既不会被超时打断、也收不到外部中止（停机 / 取消），轮询会拖死整个进程。 */
  private async request<T>(options: RequestOptions & { read: (res: Response) => Promise<T> }): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    const external = options.signal;
    const onExternalAbort = () => controller.abort(external?.reason);
    external?.addEventListener("abort", onExternalAbort, { once: true });
    if (external?.aborted) controller.abort(external.reason);
    try {
      const res = await this.fetchImpl(options.url, {
        method: options.method ?? "POST",
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      });
      return await options.read(res);
    } catch (error) {
      if (timedOut) throw new IlinkTimeoutError(options.label);
      throw error;
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }

  private async postJson<T>(options: {
    path: string;
    body?: Raw;
    authenticated: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    label: string;
    lossless?: boolean;
  }): Promise<T> {
    const text = await this.request({
      url: `${this.apiBase}/${options.path}`,
      method: "POST",
      headers: this.headers(options.authenticated),
      body: JSON.stringify(options.body ?? {}),
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
      label: options.label,
      read: async (res) => {
        if (!res.ok) throw new IlinkApiError(options.label, res.status);
        return (await readBodyBounded(res, ILINK_JSON_MAX_BYTES, options.label)).toString("utf8");
      },
    });
    return (options.lossless ? parseLosslessJson(text) : JSON.parse(text)) as T;
  }

  private static throwIfStale(ret: number | undefined, errcode: number | undefined, errmsg: string | undefined): void {
    if (ret === ILINK_STALE_TOKEN_ERRCODE || errcode === ILINK_STALE_TOKEN_ERRCODE) {
      throw new IlinkTokenInvalidError(errmsg ? `iLink botToken 已失效（errcode -14）：${errmsg}` : undefined);
    }
  }

  /** 响应体的 ret / errcode / errmsg 三元组（服务端三者都可能缺）；-14 一律抛 IlinkTokenInvalidError，
   *  让传输层进入冷却——不管它发生在 getupdates / sendmessage 还是 getuploadurl / getconfig / sendtyping。 */
  private staleChecked(raw: Raw, fallbackErrmsg: string): { ret: number; errcode?: number; errmsg?: string } {
    const ret = typeof raw["ret"] === "number" ? raw["ret"] : 0;
    const errcode = typeof raw["errcode"] === "number" ? raw["errcode"] : undefined;
    const errmsg = str(raw["errmsg"]) || undefined;
    IlinkClient.throwIfStale(ret, errcode, errmsg ?? fallbackErrmsg);
    return { ret, errcode, errmsg };
  }

  // ───────── 登录（不带 Authorization） ─────────

  async getBotQrcode(botType = 3): Promise<{ qrcode: string; qrcodeImgContent: string }> {
    const raw = await this.postJson<{ qrcode?: string; qrcode_img_content?: string }>({
      path: `ilink/bot/get_bot_qrcode?bot_type=${botType}`,
      body: {},
      authenticated: false,
      label: "get_bot_qrcode",
    });
    return { qrcode: str(raw.qrcode), qrcodeImgContent: str(raw.qrcode_img_content) };
  }

  /** 扫码状态长轮询：服务端会 hold 到状态变化或超时。 */
  async getQrcodeStatus(qrcode: string, signal?: AbortSignal): Promise<IlinkQrcodeStatus> {
    const raw = await this.request({
      url: `${this.apiBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      method: "GET",
      headers: this.headers(false),
      timeoutMs: this.longPollTimeoutMs,
      signal,
      label: "get_qrcode_status",
      read: async (res) => {
        if (!res.ok) throw new IlinkApiError("get_qrcode_status", res.status);
        return JSON.parse((await readBodyBounded(res, ILINK_JSON_MAX_BYTES, "get_qrcode_status")).toString("utf8")) as Raw;
      },
    });
    return {
      status: str(raw["status"]),
      botToken: str(raw["bot_token"]) || undefined,
      ilinkBotId: str(raw["ilink_bot_id"]) || undefined,
      ilinkUserId: str(raw["ilink_user_id"]) || undefined,
      baseUrl: str(raw["baseurl"]) || undefined,
      redirectHost: str(raw["redirect_host"]) || undefined,
    };
  }

  // ───────── 收发 ─────────

  /** 长轮询拉取新消息；客户端侧超时按正常空响应返回（服务端 hold 到有消息或超时）。 */
  async getUpdates(getUpdatesBuf: string, signal?: AbortSignal): Promise<IlinkGetUpdatesResponse> {
    let raw: Raw;
    try {
      raw = await this.postJson<Raw>({
        path: "ilink/bot/getupdates",
        body: { get_updates_buf: getUpdatesBuf ?? "", base_info: this.baseInfo() },
        authenticated: true,
        timeoutMs: this.longPollTimeoutMs,
        signal,
        label: "getupdates",
        lossless: true,
      });
    } catch (error) {
      if (error instanceof IlinkTimeoutError) {
        return { ret: 0, msgs: [], getUpdatesBuf: getUpdatesBuf ?? "" };
      }
      throw error;
    }
    const { ret, errcode, errmsg } = this.staleChecked(raw, "getupdates");
    const msgs = Array.isArray(raw["msgs"]) ? raw["msgs"].map(toInboundMessage).filter((m): m is IlinkInboundMessage => m !== undefined) : [];
    return {
      ret,
      errcode,
      errmsg,
      msgs,
      getUpdatesBuf: str(raw["get_updates_buf"]),
      longpollingTimeoutMs: typeof raw["longpolling_timeout_ms"] === "number" ? raw["longpolling_timeout_ms"] : undefined,
    };
  }

  async sendMessage(message: IlinkOutboundMessage): Promise<IlinkSendResult> {
    const msg: Raw = {
      from_user_id: "",
      to_user_id: message.toUserId,
      client_id: message.clientId ?? `yugang-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      message_type: 2,
      message_state: 2,
      item_list: message.items.map(fromOutboundItem),
    };
    if (message.contextToken) msg["context_token"] = message.contextToken;
    const raw = await this.postJson<Raw>({
      path: "ilink/bot/sendmessage",
      body: { msg, base_info: this.baseInfo() },
      authenticated: true,
      label: "sendmessage",
      lossless: true,
    });
    const { ret } = this.staleChecked(raw, "sendmessage");
    if (ret !== 0) {
      throw new Error(`sendMessage ret=${ret} errmsg=${str(raw["errmsg"]) || "(none)"}`);
    }
    const contextToken = str(raw["context_token"]);
    return {
      messageId: str(raw["message_id"]),
      ...(contextToken ? { contextToken } : {}),
    };
  }

  // ───────── 媒体 ─────────

  async getUploadUrl(request: IlinkUploadUrlRequest): Promise<IlinkUploadUrlResponse> {
    const raw = await this.postJson<Raw>({
      path: "ilink/bot/getuploadurl",
      body: {
        filekey: request.filekey,
        media_type: request.mediaType,
        to_user_id: request.toUserId,
        rawsize: request.rawSize,
        rawfilemd5: request.rawFileMd5,
        filesize: request.fileSize,
        no_need_thumb: request.noNeedThumb,
        aeskey: request.aesKeyHex,
        base_info: this.baseInfo(),
      },
      authenticated: true,
      label: "getuploadurl",
    });
    this.staleChecked(raw, "getuploadurl");
    const uploadFullUrl = str(raw["upload_full_url"]);
    const uploadParam = str(raw["upload_param"]);
    if (!uploadFullUrl && !uploadParam) throw new Error("getuploadurl 未返回上传地址（upload_full_url / upload_param 均空）");
    return {
      uploadFullUrl: uploadFullUrl || undefined,
      uploadParam: uploadParam || undefined,
      thumbUploadParam: str(raw["thumb_upload_param"]) || undefined,
    };
  }

  /** 把密文 POST 到预签名 CDN 地址，返回响应头 `x-encrypted-param`（即下载用的 encrypted_query_param）。 */
  async uploadCdn(uploadFullUrl: string, ciphertext: Buffer, signal?: AbortSignal): Promise<string> {
    return this.request({
      url: uploadFullUrl,
      method: "POST",
      headers: this.cdnHeaders("application/octet-stream"),
      body: new Uint8Array(ciphertext),
      timeoutMs: this.timeoutMs,
      signal,
      label: "cdn upload",
      read: async (res) => {
        if (!res.ok) throw new IlinkApiError("cdn upload", res.status);
        const param = res.headers.get("x-encrypted-param") ?? "";
        if (!param) throw new Error("cdn upload 响应缺少 x-encrypted-param");
        // 读尽响应体再拆计时器（连接复用与中止语义都要求体不半开）
        await readBodyBounded(res, ILINK_JSON_MAX_BYTES, "cdn upload");
        return param;
      },
    });
  }

  /** 下载并 AES-128-ECB 解密；`fullUrl` 优先，否则按 `cdnBase/download?encrypted_query_param=` 拼接。
   *  `maxBytes` 为密文字节上限（content-length 预检 + 流式累计，超限立刻 cancel 并抛错），缺省 32 MiB。 */
  async downloadMedia(encryptedQueryParam: string, aesKey: string, fullUrl?: string, signal?: AbortSignal, maxBytes?: number): Promise<Uint8Array> {
    const url = fullUrl || `${this.cdnBase}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
    const encrypted = await this.request({
      url,
      method: "GET",
      headers: this.cdnHeaders(),
      timeoutMs: this.timeoutMs,
      signal,
      label: "cdn download",
      read: async (res) => {
        if (!res.ok) throw new IlinkApiError("cdn download", res.status);
        return await readBodyBounded(res, maxBytes ?? ILINK_MEDIA_MAX_BYTES, "cdn download");
      },
    });
    return decryptAesEcb(encrypted, decodeIlinkAesKey(aesKey));
  }

  // ───────── 输入状态 ─────────

  async getTypingTicket(ilinkUserId: string, contextToken?: string, signal?: AbortSignal): Promise<string> {
    const body: Raw = { ilink_user_id: ilinkUserId, base_info: this.baseInfo() };
    if (contextToken) body["context_token"] = contextToken;
    const raw = await this.postJson<Raw>({ path: "ilink/bot/getconfig", body, authenticated: true, signal, label: "getconfig" });
    this.staleChecked(raw, "getconfig");
    return str(raw["typing_ticket"]);
  }

  /** status：1 = 输入中，2 = 取消。 */
  async sendTyping(ilinkUserId: string, typingTicket: string, status = 1, signal?: AbortSignal): Promise<void> {
    const raw = await this.postJson<Raw>({
      path: "ilink/bot/sendtyping",
      body: { ilink_user_id: ilinkUserId, typing_ticket: typingTicket, status, base_info: this.baseInfo() },
      authenticated: true,
      signal,
      label: "sendtyping",
    });
    this.staleChecked(raw, "sendtyping");
  }
}
