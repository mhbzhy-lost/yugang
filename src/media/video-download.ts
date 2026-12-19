/**
 * 媒体直链安全下载内核：QQ CDN（视频落盘 / 入站语音直链入内存）与 B 站 DASH 音轨共用同一套
 * 「每跳校验来源和 DNS，连接固定到已验证的公网地址，流式限量」的实现。
 *
 * 三条不变量：
 *  - 来源校验在 DNS 之前：协议 / 凭据 / 端口 / 域名白名单任一不符即 video_source_invalid，零 DNS、零请求；
 *  - DNS 全量公网校验（任一地址命中私网 / 环回 / 链路本地 / CGNAT / 保留 / 组播段或 ::ffff: 映射即拒），
 *    连接固定到已验证地址（autoSelectFamily=false + 固定 lookup 回调，防 DNS 重绑定），IPv4 优先；
 *  - 重定向最多 3 跳、每跳重新执行全套校验；Content-Length 预检 + 流式 boundedCounter 双重字节封顶。
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { toAbortError } from "../lib/abort.ts";
import { createWriteStream, openSync, rmSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
const blocked = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 96], ["64:ff9b::", 96], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) blocked.addSubnet(ip, bits, "ipv6");

const ALLOWED_QQ_VIDEO_DOMAINS = ["qq.com", "qq.com.cn", "qpic.cn", "gtimg.com"] as const;
/**
 * QQ 头像域名白名单（截图专用，2026-12-19 Phase 2）：**仅** `q1.qlogo.cn` 精确匹配，不接受子域 / 后缀匹配。
 * 与视频白名单刻意不共享：头像下载只认 https + 443，走独立策略，收紧面更小。
 */
export const ALLOWED_QQ_AVATAR_DOMAINS = ["q1.qlogo.cn"] as const;
/** 头像单文件绝对封顶（512 KiB）：QQ 头像 s=100 / s=140 实际 ≤ 20 KiB，留足余量即止。 */
export const QQ_AVATAR_MAX_BYTES = 512 * 1024;
/** 头像下载总超时（含重定向各跳与 body）：头像小且非关键路径，超过即放弃改用首字占位。 */
const QQ_AVATAR_TIMEOUT_MS = 4_000;
/** B 站媒体 CDN 域名白名单（DASH 音轨 baseUrl / backupUrl 落在这些域下）：精确匹配或 `.domain` 后缀，裸 IP 永不匹配。 */
export const ALLOWED_BILI_AUDIO_DOMAINS = ["bilivideo.com", "bilivideo.cn", "bilivideo.net", "akamaized.net", "hdslb.com"] as const;
/** B 站音轨单文件绝对封顶（16 MiB：64kbps AAC 约 32 分钟，覆盖 extractSeconds ≤ 300s 的任意前缀；超过即安全失败）。 */
export const BILI_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
/** B 站 CDN 只认浏览器 UA + 固定 Referer；绝不携带 Cookie / Authorization（音轨 URL 自带签名鉴权）。 */
const BILI_AUDIO_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const BILI_AUDIO_REFERER = "https://www.bilibili.com/";
/** 协议 → 标准端口；端口留空或等于标准端口才放行。 */
const STANDARD_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };
/** 单次下载总超时（含重定向各跳与整个 body）。 */
const QQ_MEDIA_TIMEOUT_MS = 60_000;
/** 重定向上限：首跳之外最多再跟 3 跳，每跳重新校验来源与 DNS。 */
const QQ_MEDIA_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 与 AbortSignal race（供不认 signal 的 DNS 解析用）：signal 在底层 promise 收敛前中止，立刻以
 * `toAbortError(signal.reason)` 拒绝并摘掉监听器，不等慢 / 挂起的解析；底层迟到的 rejection 由这里挂的
 * handler 认领（否则无人接会触发 unhandledRejection），迟到的 resolve 直接丢弃。
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function isAllowedQqVideoHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_QQ_VIDEO_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

/** QQ 头像域名：仅精确匹配 q1.qlogo.cn（不做后缀匹配，防 `q1.qlogo.cn.evil.com` 绕过）。 */
export function isAllowedQqAvatarHost(host: string): boolean {
  return ALLOWED_QQ_AVATAR_DOMAINS.includes(host.toLowerCase() as (typeof ALLOWED_QQ_AVATAR_DOMAINS)[number]);
}

export function isAllowedBiliAudioHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_BILI_AUDIO_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

/** B 站音轨 URL 的静态准入：https、无凭据、标准端口 443、白名单域名；DNS 公网校验在下载时逐跳执行。 */
export function isAllowedBiliAudioUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443") && isAllowedBiliAudioHost(url.hostname);
  } catch {
    return false;
  }
}

/** 连接固定后的请求选项：Node 22+ 支持 autoSelectFamily；仓库 http 类型定义尚未透传 net 的此字段。 */
export type PinnedRequestOptions = RequestOptions & { autoSelectFamily: boolean; family: number };

/** 只需实现 on("error") 与 end() 的最小请求句柄（测试可注入假实现）。 */
export interface PinnedRequestHandle {
  on(event: "error", listener: (error: Error) => void): unknown;
  end(): unknown;
}

export type PinnedRequestFn = (url: URL, options: PinnedRequestOptions, callback: (res: IncomingMessage) => void) => PinnedRequestHandle;

/** 下载核心的测试注入点：生产走 node:dns/promises 与 node:http / node:https，二者均缺省不可用。QQ 与 B 站下载共用。 */
export interface QqMediaDeps {
  lookup?: typeof lookup;
  request?: PinnedRequestFn;
}

const defaultRequest: PinnedRequestFn = (url, options, callback) =>
  (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, callback);

/** 一类媒体直链的准入策略：协议 / 域名白名单 / 固定请求头 / 放行状态码（及其细分错误码）。 */
interface MediaStreamPolicy {
  /** 允许的协议（端口须为空或该协议标准端口）。 */
  readonly allowedProtocols: readonly string[];
  /** 域名白名单（精确或 `.domain` 后缀）。 */
  readonly isAllowedHost: (host: string) => boolean;
  /** 每一跳都带的固定请求头（QQ 视频不带；B 站音轨只带 UA / Referer / 可选 Range）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 最终响应放行的状态码；未放行先 destroy 再抛 statusError 给的错误（缺省 video_download_failed）。 */
  readonly acceptStatus: (status: number | undefined) => boolean;
  /** 对未放行状态码的细分错误（如 B 站 416 → bili_audio_range_not_satisfiable）；返回 undefined 用通用错误。 */
  readonly statusError?: (status: number | undefined) => Error | undefined;
}

const QQ_MEDIA_POLICY: MediaStreamPolicy = {
  allowedProtocols: ["http:", "https:"],
  isAllowedHost: isAllowedQqVideoHost,
  acceptStatus: (status) => status === 200,
};

/** QQ 头像策略：仅 https（443）、仅 q1.qlogo.cn、不带任何自定义头（零 Cookie / Authorization / Referer）。 */
const QQ_AVATAR_POLICY: MediaStreamPolicy = {
  allowedProtocols: ["https:"],
  isAllowedHost: isAllowedQqAvatarHost,
  acceptStatus: (status) => status === 200,
};

/** 单跳校验：协议 / 凭据 / 端口 / 域名白名单 / DNS 全量公网校验，返回连接要固定到的地址（IPv4 优先）。 */
async function resolvePinnedMediaHop(
  url: URL,
  signal: AbortSignal,
  lookupImpl: typeof lookup,
  policy: MediaStreamPolicy,
): Promise<{ address: string; family: number }> {
  signal.throwIfAborted();
  const host = url.hostname.toLowerCase();
  const standardPort = STANDARD_PORTS[url.protocol];
  if (!policy.allowedProtocols.includes(url.protocol) || url.username || url.password
    || !standardPort || (url.port && url.port !== standardPort)
    || !policy.isAllowedHost(host)) throw new Error("video_source_invalid");
  // dns.promises.lookup 不认 signal：慢 / 挂起的解析必须被外部取消、60s 下载超时与 35s 音频预算打断，
  // 否则会绕过所有预算永久 pending（审查修复 F-448c15fa7443）
  const addresses = await raceWithAbort(lookupImpl(host, { all: true }), signal);
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || address.toLowerCase().startsWith("::ffff:") || blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))) throw new Error("video_source_invalid");
  const address = addresses.find((item) => item.family === 4) ?? addresses[0];
  return { address: address.address, family: address.family };
}

/**
 * 共享安全核心：按跳校验并建立连接，跟随 ≤3 跳重定向（每跳重验），最终返回放行状态码且声明体积未超限的响应流。
 * 调用方负责把响应流有界消费完（落盘或入内存），并复用返回的 signal 让超时 / 取消覆盖整个 body 读取。
 */
async function openPinnedMediaStream(
  raw: string,
  maxBytes: number,
  caller: AbortSignal | undefined,
  deps: QqMediaDeps,
  policy: MediaStreamPolicy,
  timeoutMs: number = QQ_MEDIA_TIMEOUT_MS,
): Promise<{ res: IncomingMessage; signal: AbortSignal }> {
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(caller ? [caller] : [])]);
  const lookupImpl = deps.lookup ?? lookup;
  const request = deps.request ?? defaultRequest;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("video_source_invalid");
  }
  for (let hop = 0; hop <= QQ_MEDIA_MAX_REDIRECTS; hop++) {
    const { address, family } = await resolvePinnedMediaHop(url, signal, lookupImpl, policy);
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const options: PinnedRequestOptions = {
        signal, autoSelectFamily: false, family,
        lookup: (_hostname, _options, callback) => callback(null, address, family),
        ...(policy.headers ? { headers: policy.headers as RequestOptions["headers"] } : {}),
      };
      const req = request(url, options, resolve);
      req.on("error", reject);
      req.end();
    });
    if (REDIRECT_STATUSES.has(res.statusCode ?? 0)) {
      res.destroy();
      if (!res.headers.location || hop === QQ_MEDIA_MAX_REDIRECTS) throw new Error("video_download_failed");
      url = new URL(res.headers.location, url);
      continue;
    }
    if (!policy.acceptStatus(res.statusCode)) {
      res.destroy();
      throw policy.statusError?.(res.statusCode) ?? new Error("video_download_failed");
    }
    if (Number(res.headers["content-length"]) > maxBytes) { res.destroy(); throw new Error("video_too_large"); }
    return { res, signal };
  }
  throw new Error("video_download_failed");
}

/** 流式字节封顶：累计超 maxBytes 立即以 video_too_large 中断管道。 */
function boundedCounter(maxBytes: number, onChunk?: (chunk: Buffer) => void): { stream: Transform; total: () => number } {
  let total = 0;
  const stream = new Transform({ transform(chunk, _encoding, callback) {
    total += chunk.length;
    if (total > maxBytes) {
      callback(new Error("video_too_large"));
      return;
    }
    onChunk?.(chunk as Buffer);
    callback(null, chunk);
  } });
  return { stream, total: () => total };
}

export async function downloadQqVideo(raw: string, file: string, maxBytes: number, caller?: AbortSignal, deps: QqMediaDeps = {}): Promise<void> {
  const { res, signal } = await openPinnedMediaStream(raw, maxBytes, caller, deps, QQ_MEDIA_POLICY);
  const bound = boundedCounter(maxBytes);
  await pipeline(res, bound.stream, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
  if (!bound.total()) throw new Error("video_download_failed");
}

/**
 * 有界内存读取（入站语音直链）：同一套域名白名单 + DNS 固定 + 私网 / 保留 IP 封禁 + ≤3 跳每跳重验 + 流式字节封顶；
 * 空响应、超限、来源非法一律抛错，由调用方决定降级。
 */
export async function downloadQqMediaBytes(raw: string, maxBytes: number, caller?: AbortSignal, deps: QqMediaDeps = {}): Promise<Uint8Array> {
  const { res, signal } = await openPinnedMediaStream(raw, maxBytes, caller, deps, QQ_MEDIA_POLICY);
  const chunks: Buffer[] = [];
  const bound = boundedCounter(maxBytes, (chunk) => { chunks.push(chunk); });
  await pipeline(res, bound.stream, new Writable({ write(_chunk, _encoding, callback) { callback(); } }), { signal });
  if (!bound.total()) throw new Error("video_download_failed");
  return new Uint8Array(Buffer.concat(chunks, bound.total()));
}

/** 头像下载的可注入依赖（与 QQ 媒体下载同款 lookup / request 注入点）。 */
export interface QqAvatarDownloadOptions extends QqMediaDeps {
  /** 总超时（含重定向与 body），缺省 4s。 */
  timeoutMs?: number;
  /** 调用方取消。 */
  signal?: AbortSignal;
}

/**
 * QQ 头像有界内存下载（截图专用，2026-12-19 Phase 2）：复用同一套 SSRF 内核——
 * 来源校验先于 DNS（仅 https、无凭据、端口空或 443、精确 q1.qlogo.cn）、DNS 全量公网校验并固定连接
 * （autoSelectFamily=false，防 DNS 重绑定）、≤3 跳每跳重验、Content-Length 预检 + 流式累计双重 ≤ maxBytes 封顶。
 * 不带任何自定义请求头。空响应 / 超限 / 来源非法一律抛错（video_source_invalid / video_too_large / video_download_failed），
 * 由调用方降级为首字占位头像。
 */
export async function downloadQqAvatarBytes(
  raw: string,
  maxBytes: number = QQ_AVATAR_MAX_BYTES,
  opts: QqAvatarDownloadOptions = {},
): Promise<Uint8Array> {
  const { timeoutMs, signal, ...deps } = opts;
  const { res, signal: streamSignal } = await openPinnedMediaStream(raw, maxBytes, signal, deps, QQ_AVATAR_POLICY, timeoutMs ?? QQ_AVATAR_TIMEOUT_MS);
  const chunks: Buffer[] = [];
  const bound = boundedCounter(maxBytes, (chunk) => { chunks.push(chunk); });
  await pipeline(res, bound.stream, new Writable({ write(_chunk, _encoding, callback) { callback(); } }), { signal: streamSignal });
  if (!bound.total()) throw new Error("video_download_failed");
  return new Uint8Array(Buffer.concat(chunks, bound.total()));
}

export interface BiliAudioDownloadOptions {
  /** 字节封顶（缺省 BILI_AUDIO_MAX_BYTES = 16 MiB）：Content-Length 预检 + 流式累计双重封顶。 */
  maxBytes?: number;
  /** 给了就发 `Range: bytes=0-<rangeEnd>` 请求前缀（长视频只取开头若干秒）；服务端回 206 或忽略 Range 回 200 都放行。 */
  rangeEnd?: number;
}

export interface BiliAudioDownloadResult {
  /** 最终响应状态码（200 整轨 / 206 前缀），供调用方判断前缀解码失败后是否回退无 Range 整轨。 */
  statusCode: number;
  bytesWritten: number;
}

/**
 * B 站 DASH 音轨落盘（video-audio 消费）：仅 https + 443 + B 站媒体域名白名单，其余与 QQ 下载同一套安全内核。
 * 只发 UA / Referer / 可选 Range 三个固定头，绝不携带 Cookie / Authorization；文件以 wx + 0o600 独占创建
 * （先建连接再认领路径：来源非法 / 超限预检失败不落文件，目标已存在则 EEXIST 且不动它），
 * 自己创建的文件在任何失败 / 取消后都清理（不留临时目录残留，也避免重试撞 EEXIST）。
 * 错误码：video_source_invalid（来源 / DNS 非法）、video_too_large（超 maxBytes）、
 * bili_audio_range_not_satisfiable（带 Range 请求收到 416，调用方可降级为无 Range 整轨重试）、video_download_failed（其余）。
 */
export async function downloadBiliAudioToFile(
  raw: string,
  file: string,
  options: BiliAudioDownloadOptions = {},
  caller?: AbortSignal,
  deps: QqMediaDeps = {},
): Promise<BiliAudioDownloadResult> {
  const maxBytes = options.maxBytes ?? BILI_AUDIO_MAX_BYTES;
  const rangeEnd = options.rangeEnd;
  const rangeRequested = typeof rangeEnd === "number" && Number.isInteger(rangeEnd) && rangeEnd >= 0;
  const policy: MediaStreamPolicy = {
    allowedProtocols: ["https:"],
    isAllowedHost: isAllowedBiliAudioHost,
    headers: {
      "user-agent": BILI_AUDIO_USER_AGENT,
      referer: BILI_AUDIO_REFERER,
      ...(rangeRequested ? { range: `bytes=0-${rangeEnd}` } : {}),
    },
    acceptStatus: (status) => (rangeRequested ? status === 200 || status === 206 : status === 200),
    statusError: (status) => (rangeRequested && status === 416 ? new Error("bili_audio_range_not_satisfiable") : undefined),
  };
  const { res, signal } = await openPinnedMediaStream(raw, maxBytes, caller, deps, policy);
  // 独占认领目标路径：已存在则 EEXIST 原样上抛（此时尚未创建任何文件，无需也不得清理）；
  // 认领失败（EEXIST / EPERM …）时已到手的响应流必须立刻 destroy，不能让流与 socket 滞留（审查修复 F-b139b437bad7）
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (error) {
    res.destroy();
    throw error;
  }
  try {
    const bound = boundedCounter(maxBytes);
    await pipeline(res, bound.stream, createWriteStream(file, { fd }), { signal });
    if (!bound.total()) throw new Error("video_download_failed");
    return { statusCode: res.statusCode ?? 0, bytesWritten: bound.total() };
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
}
