/**
 * 微信 iLink 传输层实现（多平台计划 Task 6）：官方 iLink 协议的协议侧机械职责，零鉴权、零门闸。
 *
 * - 长轮询：getupdates 游标经 IlinkStateStore 持久化；连续 3 次失败退避 30s，否则 2s；
 *   botToken 失效（errcode -14）进入 1h 冷却：期间零请求、isConnected=false、发送一律 notSent。
 * - context_token：入站按会话键缓存（var/wechat/state.json），出站逐条带回并滚动续签，跨
 *   sendText → sendImage → sendVoice 持久衔接（服务端不续签则沿用）。
 * - 入站媒体：图片下载（仅 https 且 weixin 域名的 full_url，否则 cdnBase 拼接）→ AES-128-ECB 解密 →
 *   魔数嗅探 → 按内容哈希落盘 `mediaRoot/inbound/wechat-<sha256前16>.<ext>`；外部文件名 / 地址一律不采信。
 *   语音只用平台 ASR 转写（无 SILK 解码器，不下载）。
 * - 出站：文本 / 图片（getuploadurl → CDN 密文 → image_item）；语音仅在注入 encodeVoice 时可用。
 *
 * 时钟与 sleep 可注入，单测毫秒级验证冷却与退避。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatChatKey, parseChatAddress } from "../../channel/address.ts";
import { chatSandboxRoot } from "../../channel/chat-sandbox.ts";
import { createSendFailure, type ChannelImage, type ChannelSendFailure } from "../../channel/types.ts";
import { sniffImageMagic } from "../../media/image-ops.ts";
import { aesEcbPaddedSize, encryptAesEcb, generateAesKey } from "./ilink-crypto.ts";
import {
  ILINK_ITEM_TYPE,
  IlinkTokenInvalidError,
  type IlinkClient,
  type IlinkInboundItem,
  type IlinkInboundMessage,
} from "./ilink-client.ts";
import { IlinkStateStore } from "./ilink-state.ts";
import type { WeChatInboundMessage, WeChatTransport } from "./transport.ts";

export type { WeChatInboundMessage, WeChatTransport } from "./transport.ts";

export type IlinkSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface IlinkTransportOptions {
  client: IlinkClient;
  /** 游标 / context_token 缓存；缺省 new IlinkStateStore()（var/wechat/state.json）。 */
  state?: IlinkStateStore;
  mediaRoot: string;
  sandboxRoot?: string;
  /** 登录的 ilink bot id（空串 = 未登录，start 拒绝）。 */
  selfId: string;
  now?: () => number;
  sleep?: IlinkSleep;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** 入站图片下载许可（与 QQ shouldDownloadMedia 同口径：宿主只放行主人的私聊）。缺省全放行。 */
  downloadImageAllowed?: (chatKey: string) => boolean;
  /** 语音编码器（iLink 需要 SILK / MP3 等平台编码）；缺省不提供语音发送。 */
  encodeVoice?: (bytes: Uint8Array) => Promise<Uint8Array | null>;
  /** start() 等待首轮长轮询结果的上限：-14 等立即失败能在启动期报出，长轮询被 hold 则不拖慢启动。 */
  startProbeMs?: number;
}

/** botToken 失效后的冷却时长（官方 SDK session-guard 同值）。 */
export const ILINK_PAUSE_MS = 60 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;
const BACKOFF_DELAY_MS = 30_000;
const RETRY_DELAY_MS = 2_000;
const DEFAULT_MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const DEFAULT_START_PROBE_MS = 3_000;

type FirstOutcome = "ok" | "paused" | "error";

const defaultSleep: IlinkSleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** start() 探针计时：独立于可注入的 sleep（单测用 sleep 观察退避 / 冷却时长，不能被探针污染）。 */
function probeTimeout(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** 只信 https 且 weixin 域名的下载直链；其余一律回退 cdnBase + encrypted_query_param。 */
export function trustedCdnFullUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    if (host !== "weixin.qq.com" && host !== "wechat.com" && !host.endsWith(".weixin.qq.com") && !host.endsWith(".wechat.com")) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

class IlinkTransport implements WeChatTransport {
  readonly selfId: string;
  private readonly client: IlinkClient;
  private readonly state: IlinkStateStore;
  private readonly mediaRoot: string;
  private readonly sandboxRoot?: string;
  private readonly now: () => number;
  private readonly sleep: IlinkSleep;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string) => void;
  private readonly downloadImageAllowed: (chatKey: string) => boolean;
  /** 仅在注入了语音编码器（SILK）时存在；适配器据此收敛 voice 能力。 */
  readonly sendVoice?: (chatKey: string, bytes: Uint8Array) => Promise<void>;
  private readonly startProbeMs: number;
  /** 各对端用户的 typing_ticket（getconfig 每用户一次，内存缓存；只用于「正在输入」提示，失败不影响发送）。 */
  private readonly typingTickets = new Map<string, string>();
  private readonly handlers = new Set<(message: WeChatInboundMessage) => void>();
  private readonly sentHandlers = new Set<(chatKey: string) => void>();
  private controller: AbortController | undefined;
  private loopPromise: Promise<void> | undefined;
  private firstOutcome: Promise<FirstOutcome> = Promise.resolve("ok");
  private resolveFirstOutcome: (outcome: FirstOutcome) => void = () => {};
  private running = false;
  private pauseUntil = 0;

  constructor(options: IlinkTransportOptions) {
    this.selfId = options.selfId;
    this.client = options.client;
    this.state = options.state ?? new IlinkStateStore();
    this.mediaRoot = options.mediaRoot;
    this.sandboxRoot = options.sandboxRoot;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log ?? ((message) => console.log(message));
    this.warn = options.warn ?? ((message) => console.warn(message));
    this.downloadImageAllowed = options.downloadImageAllowed ?? (() => true);
    this.startProbeMs = options.startProbeMs ?? DEFAULT_START_PROBE_MS;
    if (options.encodeVoice) {
      const encode = options.encodeVoice;
      this.sendVoice = (chatKey, bytes) => this.voice(encode, chatKey, bytes);
    }
  }

  isConnected(): boolean {
    return this.running && this.now() >= this.pauseUntil;
  }

  /** 启动长轮询；首轮结果在 startProbeMs 内出来且是 -14 时抛错（供 startAll / 横幅如实报告），
   *  网络抖动不抛（照常重试），长轮询被 hold 则按已连上处理。 */
  async start(): Promise<void> {
    if (this.running) return;
    if (this.selfId.length === 0) throw new Error("微信未登录：先跑 npm run wechat login");
    this.running = true;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.firstOutcome = new Promise<FirstOutcome>((resolve) => {
      this.resolveFirstOutcome = resolve;
    });
    this.loopPromise = this.loop(signal)
      .catch((error: unknown) => {
        this.warn(`[微信] 长轮询异常退出：${describeError(error)}`);
      })
      .finally(() => {
        this.running = false;
      });
    const outcome = await Promise.race([
      this.firstOutcome,
      probeTimeout(this.startProbeMs, signal).then(() => "pending" as const),
    ]);
    if (outcome === "paused") throw new Error("微信 botToken 已失效（errcode -14）：npm run wechat login 重新登录后重启鱼");
    this.log("[微信] 长轮询已启动");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.controller?.abort();
    await this.loopPromise;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    let reported = false;
    const report = (outcome: FirstOutcome): void => {
      if (!reported) {
        reported = true;
        this.resolveFirstOutcome(outcome);
      }
    };
    const onFailure = async (reason: string): Promise<void> => {
      report("error");
      failures += 1;
      this.warn(`[微信] getupdates 失败 (${failures}/${MAX_CONSECUTIVE_FAILURES}) ${reason}`);
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        failures = 0;
        await this.sleep(BACKOFF_DELAY_MS, signal);
      } else {
        await this.sleep(RETRY_DELAY_MS, signal);
      }
    };
    while (!signal.aborted) {
      const remaining = this.pauseUntil - this.now();
      if (remaining > 0) {
        await this.sleep(Math.min(remaining, ILINK_PAUSE_MS), signal);
        continue;
      }
      try {
        const response = await this.client.getUpdates(this.state.loadState().getUpdatesBuf, signal);
        if (signal.aborted) break;
        if (response.ret !== 0) {
          await onFailure(`ret=${response.ret} errcode=${response.errcode ?? "-"} ${response.errmsg ?? ""}`.trim());
          continue;
        }
        report("ok");
        failures = 0;
        for (const message of response.msgs) {
          if (signal.aborted) break;
          await this.handleInbound(message);
        }
        // 游标在整批处理完之后才落盘：先落盘再处理，中途停机 / 崩溃就会永久丢掉这一批
        //（服务端按游标补发，游标已推进就不再给）。先处理后落盘最坏是重放同批，由入站幂等兑掉。
        if (signal.aborted) break;
        if (response.getUpdatesBuf) this.state.saveUpdatesBuf(response.getUpdatesBuf);
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof IlinkTokenInvalidError) {
          report("paused");
          this.pause(describeError(error));
          continue;
        }
        await onFailure(describeError(error));
      }
    }
  }

  /** botToken 失效：暂停收发 1 小时（期间零请求），重新登录并重启鱼可提前恢复。 */
  private pause(reason: string): void {
    this.pauseUntil = this.now() + ILINK_PAUSE_MS;
    this.typingTickets.clear();
    this.warn(`[微信] botToken 失效（errcode -14）：${reason}；暂停收发 1 小时，请 npm run wechat login 重新登录后重启鱼`);
  }

  /** 「正在输入」提示（官方 SDK 同流程）：getconfig 每对端一次缓存 typing_ticket，发送前后各一次 sendtyping；
   *  全部尽力而为，失败只留痕，绝不影响发送。 */
  private async withTyping<T>(toUserId: string, contextToken: string | undefined, send: () => Promise<T>): Promise<T> {
    let ticket = this.typingTickets.get(toUserId);
    if (ticket === undefined) {
      try {
        const fetched = await this.client.getTypingTicket(toUserId, contextToken);
        if (fetched) {
          this.typingTickets.set(toUserId, fetched);
          ticket = fetched;
        }
      } catch (error) {
        // -14 在 getconfig 就出现：立即进入冷却并中断本次发送（后续 sendtyping / sendmessage / getuploadurl
        // 都是注定失败的请求，白发只会拖长停机），由调用方按发送失败分类（notSent）
        if (error instanceof IlinkTokenInvalidError) {
          this.pause(describeError(error));
          throw error;
        }
        this.warn(`[微信] getconfig 失败（不影响发送）：${describeError(error)}`);
      }
    }
    if (ticket) {
      await this.client.sendTyping(toUserId, ticket, 1).catch((error: unknown) => this.warn(`[微信] sendtyping 失败：${describeError(error)}`));
    }
    try {
      return await send();
    } finally {
      if (ticket) {
        await this.client.sendTyping(toUserId, ticket, 2).catch((error: unknown) => this.warn(`[微信] sendtyping 取消失败：${describeError(error)}`));
      }
    }
  }

  // ───────── 入站 ─────────

  onMessage(handler: (message: WeChatInboundMessage) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** 逐条物理消息发送成功的回调（宿主用它置末条自言标记）。 */
  onSent(handler: (chatKey: string) => void): () => void {
    this.sentHandlers.add(handler);
    return () => {
      this.sentHandlers.delete(handler);
    };
  }

  private async handleInbound(raw: IlinkInboundMessage): Promise<void> {
    try {
      // 只处理用户 → bot 的消息；自己发出的回显不入流水
      if (raw.messageType !== undefined && raw.messageType !== 1) return;
      if (raw.fromUserId.length === 0) return;
      const chatKey = raw.groupId
        ? formatChatKey("wechat", "group", raw.groupId)
        : formatChatKey("wechat", "private", raw.fromUserId);
      if (parseChatAddress(chatKey) === undefined) {
        this.warn(`[微信] 入站会话键非法，已丢弃：${chatKey}`);
        return;
      }
      if (raw.contextToken) this.state.setContextToken(chatKey, raw.contextToken);

      const parts: string[] = [];
      const images: ChannelImage[] = [];
      const transcripts: string[] = [];
      for (const item of raw.items) await this.renderItem(item, chatKey, parts, images, transcripts);

      const message: WeChatInboundMessage = {
        messageId: raw.messageId,
        chatKey,
        userId: raw.fromUserId,
        ...(raw.groupId ? { groupId: raw.groupId } : {}),
        text: parts.join(""),
        images,
        ...(transcripts.length > 0 ? { voiceTranscript: transcripts.join(" ") } : {}),
      };
      for (const handler of this.handlers) {
        try {
          handler(message);
        } catch (error) {
          this.warn(`[微信] 入站处理异常：${describeError(error)}`);
        }
      }
    } catch (error) {
      this.warn(`[微信] 入站消息处理失败：${describeError(error)}`);
    }
  }

  private async renderItem(
    item: IlinkInboundItem,
    chatKey: string,
    parts: string[],
    images: ChannelImage[],
    transcripts: string[],
  ): Promise<void> {
    if (item.type === ILINK_ITEM_TYPE.TEXT) {
      parts.push(item.textItem?.text ?? "");
      return;
    }
    if (item.type === ILINK_ITEM_TYPE.IMAGE) {
      const ref = item.imageItem ? await this.inboundImage(item.imageItem, chatKey) : undefined;
      if (ref) {
        images.push({ ref, index: images.length });
        parts.push(`[图片 ${ref}]`);
      } else {
        parts.push(this.downloadImageAllowed(chatKey) ? "[图片 读不到]" : "[图片 未下载]");
      }
      return;
    }
    if (item.type === ILINK_ITEM_TYPE.VOICE) {
      const transcript = item.voiceItem?.text ?? "";
      if (transcript) transcripts.push(transcript);
      parts.push(transcript ? `[语音] ${transcript}` : "[语音]");
      return;
    }
    if (item.type === ILINK_ITEM_TYPE.FILE) {
      // 文件类附件本期不落盘：外部文件名不可信，也不该按它写文件
      parts.push("[文件]");
      return;
    }
    if (item.type === ILINK_ITEM_TYPE.VIDEO) {
      parts.push("[视频]");
    }
  }

  /** 下载 → 解密 → 魔数嗅探 → 按内容哈希落盘；返回相对 mediaRoot 的引用，失败返回 undefined。 */
  private async inboundImage(image: NonNullable<IlinkInboundItem["imageItem"]>, chatKey: string): Promise<string | undefined> {
    const media = image.media;
    const query = media?.encryptQueryParam ?? "";
    const aesKey = image.aeskey || media?.aesKey;
    const fullUrl = trustedCdnFullUrl(media?.fullUrl);
    if ((!query && !fullUrl) || !aesKey) return undefined;
    if (!this.downloadImageAllowed(chatKey)) return undefined;
    try {
      const bytes = await this.client.downloadMedia(query, aesKey, fullUrl, undefined, DEFAULT_MAX_MEDIA_BYTES);
      if (bytes.byteLength === 0) return undefined;
      const kind = sniffImageMagic(bytes);
      if (!kind) return undefined;
      const sha = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const name = `wechat-${sha}.${kind.ext}`;
      const targetRoot = (this.sandboxRoot ? chatSandboxRoot(this.sandboxRoot, chatKey) : undefined) ?? this.mediaRoot;
      const dir = join(targetRoot, "inbound");
      mkdirSync(dir, { recursive: true });
      const target = join(dir, name);
      if (!existsSync(target)) {
        const tmp = join(dir, `.${name}.${process.pid}.tmp`);
        try {
          writeFileSync(tmp, bytes);
          renameSync(tmp, target);
        } catch (error) {
          try {
            rmSync(tmp, { force: true });
          } catch {
            /* 清不掉也不阻塞入站 */
          }
          throw error;
        }
      }
      return `inbound/${name}`;
    } catch (error) {
      this.warn(`[微信] 入站图片下载/解密失败：${describeError(error)}`);
      return undefined;
    }
  }

  // ───────── 出站 ─────────

  private requireConnectedTarget(chatKey: string): { toUserId: string; key: string } {
    const address = parseChatAddress(chatKey);
    if (address === undefined || address.platform !== "wechat" || address.kind !== "private") {
      throw createSendFailure(`微信只支持私聊会话：${chatKey}`, { notSent: true });
    }
    if (!this.isConnected()) {
      throw createSendFailure("微信未连接或 botToken 冷却中", { notSent: true });
    }
    return { toUserId: address.id, key: address.chatKey };
  }

  /** 失败分类：-14 进入冷却；一条都没送出 → notSent（drain 丢弃队首）；部分成功 → sentIds。 */
  private sendFailure(error: unknown, sentIds: string[]): ChannelSendFailure {
    if (error instanceof IlinkTokenInvalidError) this.pause(describeError(error));
    const channel = error as Partial<ChannelSendFailure>;
    if (channel.notSent === true) return createSendFailure(describeError(error), { notSent: true });
    if (sentIds.length > 0) return createSendFailure(`微信发送中途失败：${describeError(error)}`, { sentIds });
    return createSendFailure(`微信发送失败：${describeError(error)}`, { notSent: true });
  }

  async sendText(chatKey: string, texts: readonly string[]): Promise<string[]> {
    const { toUserId, key } = this.requireConnectedTarget(chatKey);
    let token = this.state.getContextToken(key);
    const ids: string[] = [];
    try {
      await this.withTyping(toUserId, token, async () => {
        for (const text of texts) {
          const result = await this.client.sendMessage({ toUserId, contextToken: token, items: [{ type: 1, textItem: { text } }] });
          ids.push(result.messageId);
          if (result.contextToken) {
            token = result.contextToken;
            this.state.setContextToken(key, result.contextToken);
          }
          for (const handler of this.sentHandlers) handler(key);
        }
      });
    } catch (error) {
      throw this.sendFailure(error, ids);
    }
    return ids;
  }

  async sendImage(chatKey: string, filePath: string): Promise<string | undefined> {
    const { toUserId, key } = this.requireConnectedTarget(chatKey);
    let plain: Buffer;
    try {
      plain = readFileSync(filePath);
    } catch {
      return undefined;
    }
    try {
      return await this.withTyping(toUserId, this.state.getContextToken(key), async () => {
        const filekey = randomBytes(16).toString("hex");
        const aesKey = generateAesKey();
        const ciphertext = encryptAesEcb(plain, aesKey);
        const upload = await this.client.getUploadUrl({
          filekey,
          mediaType: 1,
          toUserId,
          rawSize: plain.length,
          rawFileMd5: createHash("md5").update(plain).digest("hex"),
          fileSize: aesEcbPaddedSize(plain.length),
          aesKeyHex: aesKey.toString("hex"),
          noNeedThumb: true,
        });
        const uploadUrl = upload.uploadFullUrl ?? (upload.uploadParam ? `${this.client.cdnBase}/upload?encrypted_query_param=${encodeURIComponent(upload.uploadParam)}&filekey=${encodeURIComponent(filekey)}` : "");
        if (!uploadUrl) throw new Error("getuploadurl 未返回上传地址");
        const downloadParam = await this.client.uploadCdn(uploadUrl, ciphertext);
        const token = this.state.getContextToken(key);
        const result = await this.client.sendMessage({
          toUserId,
          contextToken: token,
          items: [{ type: 2, imageItem: { media: { encryptQueryParam: downloadParam, aesKey: aesKey.toString("base64"), encryptType: 1 }, midSize: ciphertext.length } }],
        });
        if (result.contextToken) this.state.setContextToken(key, result.contextToken);
        for (const handler of this.sentHandlers) handler(key);
        return result.messageId || undefined;
      });
    } catch (error) {
      throw this.sendFailure(error, []);
    }
  }

  /** 三步上传语音（media_type=4）；编码器由宿主注入，本期无 SILK 编码器时不暴露。 */
  private async voice(encode: (bytes: Uint8Array) => Promise<Uint8Array | null>, chatKey: string, bytes: Uint8Array): Promise<void> {
    const { toUserId, key } = this.requireConnectedTarget(chatKey);
    try {
      const encoded = await encode(bytes);
      if (!encoded || encoded.byteLength === 0) throw new Error("语音编码失败");
      const filekey = randomBytes(16).toString("hex");
      const aesKey = generateAesKey();
      const ciphertext = encryptAesEcb(Buffer.from(encoded), aesKey);
      const upload = await this.client.getUploadUrl({
        filekey,
        mediaType: 4,
        toUserId,
        rawSize: encoded.byteLength,
        rawFileMd5: createHash("md5").update(encoded).digest("hex"),
        fileSize: ciphertext.length,
        aesKeyHex: aesKey.toString("hex"),
        noNeedThumb: true,
      });
      const uploadUrl = upload.uploadFullUrl ?? (upload.uploadParam ? `${this.client.cdnBase}/upload?encrypted_query_param=${encodeURIComponent(upload.uploadParam)}&filekey=${encodeURIComponent(filekey)}` : "");
      if (!uploadUrl) throw new Error("getuploadurl 未返回上传地址");
      const downloadParam = await this.client.uploadCdn(uploadUrl, ciphertext);
      const result = await this.client.sendMessage({
        toUserId,
        contextToken: this.state.getContextToken(key),
        items: [{ type: 3, voiceItem: { media: { encryptQueryParam: downloadParam, aesKey: aesKey.toString("base64"), encryptType: 1 } } }],
      });
      if (result.contextToken) this.state.setContextToken(key, result.contextToken);
      for (const handler of this.sentHandlers) handler(key);
    } catch (error) {
      throw this.sendFailure(error, []);
    }
  }
}

export function createIlinkTransport(options: IlinkTransportOptions): WeChatTransport {
  return new IlinkTransport(options);
}
