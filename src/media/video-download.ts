/** QQ CDN 媒体下载（视频落盘 / 语音直链入内存）：每跳校验来源和 DNS，连接固定到已验证的公网地址，流式限量。 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
const blocked = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 96], ["64:ff9b::", 96], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) blocked.addSubnet(ip, bits, "ipv6");

const ALLOWED_QQ_VIDEO_DOMAINS = ["qq.com", "qq.com.cn", "qpic.cn", "gtimg.com"] as const;
/** 单次下载总超时（含重定向各跳与整个 body）。 */
const QQ_MEDIA_TIMEOUT_MS = 60_000;
/** 重定向上限：首跳之外最多再跟 3 跳，每跳重新校验来源与 DNS。 */
const QQ_MEDIA_MAX_REDIRECTS = 3;

export function isAllowedQqVideoHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_QQ_VIDEO_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

/** 连接固定后的请求选项：Node 22+ 支持 autoSelectFamily；仓库 http 类型定义尚未透传 net 的此字段。 */
export type PinnedRequestOptions = RequestOptions & { autoSelectFamily: boolean; family: number };

/** 只需实现 on("error") 与 end() 的最小请求句柄（测试可注入假实现）。 */
export interface PinnedRequestHandle {
  on(event: "error", listener: (error: Error) => void): unknown;
  end(): unknown;
}

export type PinnedRequestFn = (url: URL, options: PinnedRequestOptions, callback: (res: IncomingMessage) => void) => PinnedRequestHandle;

/** 下载核心的测试注入点：生产走 node:dns/promises 与 node:http / node:https，二者均缺省不可用。 */
export interface QqMediaDeps {
  lookup?: typeof lookup;
  request?: PinnedRequestFn;
}

const defaultRequest: PinnedRequestFn = (url, options, callback) =>
  (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, callback);

/** 单跳校验：协议 / 凭据 / 端口 / 域名白名单 / DNS 全量公网校验，返回连接要固定到的地址（IPv4 优先）。 */
async function resolveQqMediaHop(url: URL, signal: AbortSignal, lookupImpl: typeof lookup): Promise<{ address: string; family: number }> {
  signal.throwIfAborted();
  const host = url.hostname.toLowerCase();
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
    || (url.port && url.port !== (url.protocol === "https:" ? "443" : "80"))
    || !isAllowedQqVideoHost(host)) throw new Error("video_source_invalid");
  const addresses = await lookupImpl(host, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || address.toLowerCase().startsWith("::ffff:") || blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))) throw new Error("video_source_invalid");
  const address = addresses.find((item) => item.family === 4) ?? addresses[0];
  return { address: address.address, family: address.family };
}

/**
 * 共享安全核心：按跳校验并建立连接，跟随 ≤3 跳重定向（每跳重验），最终返回状态 200 且声明体积未超限的响应流。
 * 调用方负责把响应流有界消费完（落盘或入内存），并复用返回的 signal 让超时 / 取消覆盖整个 body 读取。
 */
async function openQqMediaStream(
  raw: string,
  maxBytes: number,
  caller: AbortSignal | undefined,
  deps: QqMediaDeps,
): Promise<{ res: IncomingMessage; signal: AbortSignal }> {
  const signal = AbortSignal.any([AbortSignal.timeout(QQ_MEDIA_TIMEOUT_MS), ...(caller ? [caller] : [])]);
  const lookupImpl = deps.lookup ?? lookup;
  const request = deps.request ?? defaultRequest;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("video_source_invalid");
  }
  for (let hop = 0; hop <= QQ_MEDIA_MAX_REDIRECTS; hop++) {
    const { address, family } = await resolveQqMediaHop(url, signal, lookupImpl);
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const options: PinnedRequestOptions = {
        signal, autoSelectFamily: false, family,
        lookup: (_hostname, _options, callback) => callback(null, address, family),
      };
      const req = request(url, options, resolve);
      req.on("error", reject);
      req.end();
    });
    if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
      res.destroy();
      if (!res.headers.location || hop === QQ_MEDIA_MAX_REDIRECTS) throw new Error("video_download_failed");
      url = new URL(res.headers.location, url);
      continue;
    }
    if (res.statusCode !== 200) { res.destroy(); throw new Error("video_download_failed"); }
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
  const { res, signal } = await openQqMediaStream(raw, maxBytes, caller, deps);
  const bound = boundedCounter(maxBytes);
  await pipeline(res, bound.stream, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
  if (!bound.total()) throw new Error("video_download_failed");
}

/**
 * 有界内存读取（入站语音直链）：同一套域名白名单 + DNS 固定 + 私网 / 保留 IP 封禁 + ≤3 跳每跳重验 + 流式字节封顶；
 * 空响应、超限、来源非法一律抛错，由调用方决定降级。
 */
export async function downloadQqMediaBytes(raw: string, maxBytes: number, caller?: AbortSignal, deps: QqMediaDeps = {}): Promise<Uint8Array> {
  const { res, signal } = await openQqMediaStream(raw, maxBytes, caller, deps);
  const chunks: Buffer[] = [];
  const bound = boundedCounter(maxBytes, (chunk) => { chunks.push(chunk); });
  await pipeline(res, bound.stream, new Writable({ write(_chunk, _encoding, callback) { callback(); } }), { signal });
  if (!bound.total()) throw new Error("video_download_failed");
  return new Uint8Array(Buffer.concat(chunks, bound.total()));
}
