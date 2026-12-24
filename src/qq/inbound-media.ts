/**
 * 入站媒体下载内核（从 onebot.ts 拆出，onebot.ts 原路径 re-export，既有导入路径不变）：
 * 全局并发信号量（进程内最多 4 个在途、16 个排队，再多的直接拒）+ 公网 HTTP(S) 有界下载。
 * 安全模型一仍其旧：lookup 可注入、逐地址公网 IP 校验（解析失败 fail-closed）、禁默认重定向、
 * AbortSignal 超时覆盖连接与整个 body、content-length 预检 + 流式累计字节封顶；不套用 video-download.ts 的 QQ 域名白名单。
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { isBlockedIp, validateBrowserUrl } from "../browser/ssrf.ts";
import { isReplayModeAllowed } from "../app/replay-hooks.ts";

/** 入站图片下载超时（毫秒）：AbortSignal 覆盖连接与整个 body 读取，慢链接/挂死连接不会无限占用。 */
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** DNS 解析器形状（与 dns.promises.lookup 的 `{ all: true }` 调用同形）：返回主机的全部地址，调用方逐个过公网校验。 */
export type DnsLookup = (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
export const defaultLookup: DnsLookup = (hostname, options) => dnsLookup(hostname, options);

/** 入站图片下载的全局并发信号量：进程内同时最多 4 个在途、最多 16 个排队，再多的直接拒（F-85bb3ad2c7d1：
 *  每帧 void #onFrame 并发触发、下载又在闸门/防抖之前，白名单群连发原图可顶爆内存和连接）。 */
const DOWNLOAD_CONCURRENCY = 4;
const DOWNLOAD_QUEUE_MAX = 16;

export class BoundedSemaphore {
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

/** 入站图片下载的可选附加项：`replayAssetOrigin` 仅由宿主在离线回放模式（YUGANG_REPLAY=1 且非容器）下传入
 *  （见 resolveReplayLoopbackAssetOrigin），指向 faux NapCat 的 `http://127.0.0.1:<port>` 环回图源。
 *  未传（生产路径）时下载行为与既有公网守卫 100% 一致，零放宽。 */
export interface InboundFetchOptions {
  replayAssetOrigin?: string;
}

/** 离线回放专用环回图源 origin（fail-closed）：仅当回放模式被允许（`YUGANG_REPLAY === "1" && YUGANG_CONTAINER !== "1"`）
 *  且 `onebotUrl` 是显式端口的 `ws://127.0.0.1:<port>`（1..65535、无凭据 / 查询 / 片段）时返回 `http://127.0.0.1:<port>`，
 *  其余一律 `undefined`（生产容器与非回放宿主永远拿不到放宽口）。 */
export function resolveReplayLoopbackAssetOrigin(onebotUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isReplayModeAllowed(env)) return undefined;
  let url: URL;
  try {
    url = new URL(onebotUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return `http://127.0.0.1:${port}`;
}

const ASSET_NAME_FORBIDDEN_RE = /[\/\\\u0000-\u001f\u007f]/;

/** 判定入站图 URL 是否为允许的回放环回资产（`/assets/<单段文件名>`）：命中返回归一化 href，否则 null。
 *  严格 http、origin 全等、无凭据 / 查询 / 片段；解码后的文件名不得含路径分隔符、NUL 与控制字符，且非 `.` / `..`。 */
export function isAllowedReplayAssetUrl(rawUrl: string, allowedOrigin: string): string | null {
  if (!allowedOrigin) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.origin !== allowedOrigin) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const prefix = "/assets/";
  if (!url.pathname.startsWith(prefix)) return null;
  let name: string;
  try {
    name = decodeURIComponent(url.pathname.slice(prefix.length));
  } catch {
    return null;
  }
  if (!name || name === "." || name === ".." || ASSET_NAME_FORBIDDEN_RE.test(name)) return null;
  return url.href;
}

/** 经全局并发信号量下载一张入站图：排队已满 / 守卫拒绝 / 超时 / 超限一律 null，不留半成品。 */
export async function fetchInbound(
  url: string,
  maxBytes: number,
  lookup: DnsLookup,
  options?: InboundFetchOptions,
): Promise<Uint8Array | null> {
  let release: () => void;
  try {
    release = await downloadSemaphore.acquire();
  } catch {
    return null;
  }
  try {
    return await fetchBounded(url, maxBytes, lookup, options);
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
export async function fetchBounded(
  url: string,
  maxBytes: number,
  lookup: DnsLookup,
  options?: InboundFetchOptions,
): Promise<Uint8Array | null> {
  const replayHref =
    options?.replayAssetOrigin !== undefined ? isAllowedReplayAssetUrl(url, options.replayAssetOrigin) : null;
  let targetUrl: string;
  if (replayHref !== null) {
    // 离线回放环回图源：仅跳过公网 IP / DNS 守卫；下方 redirect:"error"、超时、content-length 预检与流式上限照常生效。
    targetUrl = replayHref;
  } else {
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
    targetUrl = target.url;
  }
  try {
    const res = await fetch(targetUrl, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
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
