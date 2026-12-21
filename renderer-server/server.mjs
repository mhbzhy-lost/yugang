/**
 * `yugang-renderer` HTTP 服务（无网 sidecar，零第三方依赖）。
 *
 * 契约（2026-12-19 Phase 2 设计 §3.2 / §4，Stage ① 修订 #5，阶段③审查修复 #4/#7）：
 *   • 默认 fail-closed：未配 `RENDERER_TOKEN` 时 `POST /render/qq-messages` 始终 401（仅显式 `allowNoAuthForTest: true` 供单测绕过），
 *     但**不拒绝启动**——`GET /health` 照常监听并回报 `authConfigured`，避免 `restart: unless-stopped` 崩溃循环；
 *   • `POST /render/qq-messages`：Bearer token **常量时间比较**，body ≤ 12 MiB，payload 强校验后渲染，
 *     返回 `image/png`；超 8000px 截断附 `X-Yugang-Truncated: 1`；
 *   • `POST /render/markdown`（`/coding` 直通助手的 Markdown 代码卡片）：与 `/render/qq-messages` **共用**同一套 Bearer 鉴权、
 *     body ≤ 12 MiB 与同一个单飞有界队列，渲染宽 680 / 封顶 10000（`markdown-template.mjs`），超 10000px 同样附截断头；
 *   • 单飞 + 最大排队 4（在途 1 + 排队满时第 6 个请求得 429）；客户端中途断开：排队中即出队跳过、运行中立即 abort 在途 Chromium，
 *     唤醒后绝不拉起渲染空跑；
 *   • 渲染错误 → 503（不泄露内部错误正文），超时 → 504；
 *   • `GET /health` 免鉴权（供 compose healthcheck）；
 *   • 启动时清扫 `/tmp/yugang-cdp-*` 残留目录。
 */

import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { renderQqMessagesHtml, validateRenderPayload, isPayloadError } from "./template.mjs";
import {
  renderMarkdownCardHtml,
  validateMarkdownPayload,
  isPayloadError as isMarkdownPayloadError,
  MARKDOWN_RENDER_WIDTH_CSS,
  MARKDOWN_MAX_RENDER_HEIGHT,
} from "./markdown-template.mjs";
import { renderHtmlToPngViaCdp, RENDER_WIDTH_CSS, MAX_RENDER_HEIGHT, sweepStaleUserDataDirs } from "./cdp.mjs";

export const RENDER_QQ_MESSAGES_PATH = "/render/qq-messages";
export const RENDER_MARKDOWN_PATH = "/render/markdown";

/**
 * 渲染路由表：每个路由声明自己的 payload 校验器、模板与视口参数（宽 / 封顶高），鉴权、body 上限与单飞队列则全路由共用。
 * 新增渲染入口只需在此登记一行，不得再在请求处理器里手写路由分支。
 */
export const RENDER_ROUTES = Object.freeze({
  [RENDER_QQ_MESSAGES_PATH]: Object.freeze({
    validate: validateRenderPayload,
    render: renderQqMessagesHtml,
    isPayloadError: (err) => isPayloadError(err),
    width: RENDER_WIDTH_CSS,
    maxHeight: MAX_RENDER_HEIGHT,
  }),
  [RENDER_MARKDOWN_PATH]: Object.freeze({
    validate: validateMarkdownPayload,
    render: renderMarkdownCardHtml,
    isPayloadError: (err) => isMarkdownPayloadError(err) || isPayloadError(err),
    width: MARKDOWN_RENDER_WIDTH_CSS,
    maxHeight: MARKDOWN_MAX_RENDER_HEIGHT,
  }),
});

export const DEFAULT_MAX_BODY_BYTES = 12 * 1024 * 1024;
export const DEFAULT_MAX_QUEUE = 4;
export const DEFAULT_RENDER_TIMEOUT_MS = 18_000;

/** 常量时间字符串比较（长度不同直接 false，不抛错）。 */
export function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, body) {
  // 客户端已断开（排队 / 渲染中途 close）：写已销毁的连接没有意义，也不得抛错
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    let overLimit = false;
    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      if (overLimit) return; // 超限后丢弃剩余字节，但保留连接以写出 413
      total += chunk.length;
      if (total > maxBytes) {
        overLimit = true;
        chunks.length = 0;
        fail(Object.assign(new Error("请求体超过上限"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (overLimit || done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err) => fail(err);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function extractBearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  // scheme 大小写严格（与宿主 `Bearer ${token}` 对齐，不放宽）
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

/**
 * @param {{
 *   token?: string,
 *   allowNoAuthForTest?: boolean,
 *   renderHtmlToPng?: (html: string, opts: { width: number, maxHeight: number, signal: AbortSignal, maxTimeoutMs: number }) => Promise<{ png: Buffer, truncated: boolean, height?: number }>,
 *   maxBodyBytes?: number,
 *   maxQueue?: number,
 *   renderTimeoutMs?: number,
 * }} opts
 */
export function createRendererServer(opts = {}) {
  const token = typeof opts.token === "string" ? opts.token : process.env.RENDERER_TOKEN ?? "";
  const allowNoAuth = opts.allowNoAuthForTest === true;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
  const renderTimeoutMs = opts.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const renderHtmlToPng =
    opts.renderHtmlToPng ??
    (async (html, renderOpts) => {
      const r = await renderHtmlToPngViaCdp(html, {
        width: renderOpts.width,
        maxHeight: renderOpts.maxHeight,
        signal: renderOpts.signal,
        maxTimeoutMs: renderOpts.maxTimeoutMs,
      });
      return { png: r.png, truncated: r.truncated, height: r.height };
    });

  // 单飞 + 有界排队。语义：任一时刻最多 1 个在途渲染；其余最多 maxQueue 个排队；超出立即 429。
  // 实现要点：槽位的获取与入队必须同步原子完成，不能拆成两步（否则会出现并发渲染或永远排队）。
  // 排队项带 cancel()：客户端断开时把它从队列摘掉并唤醒（唤醒后发现自己被取消，不碰槽位直接返回）。
  let active = false;
  /** @type {Array<{ resolve: () => void, cancelled: boolean, granted: boolean }>} */
  const waiting = [];

  /**
   * @returns {null | { promise: Promise<void>, cancel: () => void, cancelled: () => boolean }} null=队列已满应 429
   */
  function acquireSlot() {
    if (!active) {
      active = true;
      return { promise: Promise.resolve(), cancel: () => {}, cancelled: () => false };
    }
    if (waiting.length >= maxQueue) return null;
    const entry = { resolve: () => {}, cancelled: false, granted: false };
    const promise = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    waiting.push(entry);
    return {
      promise,
      cancel: () => {
        if (entry.granted) return; // 已被唤醒拿到槽位：由持有者经 releaseSlot 归还，这里不能再摘
        if (entry.cancelled) return;
        entry.cancelled = true;
        const i = waiting.indexOf(entry);
        if (i >= 0) waiting.splice(i, 1);
        entry.resolve();
      },
      cancelled: () => entry.cancelled,
    };
  }

  function releaseSlot() {
    const next = waiting.shift();
    if (next) {
      next.granted = true;
      next.resolve();
    } else {
      active = false;
    }
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://renderer.local");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, engine: "chromium-cdp", authConfigured: Boolean(token) });
        return;
      }
      const route = Object.prototype.hasOwnProperty.call(RENDER_ROUTES, url.pathname) ? RENDER_ROUTES[url.pathname] : undefined;
      if (!route || req.method !== "POST") {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      // fail-closed：未显式免鉴权时，缺令牌或不匹配一律 401（缺令牌的服务只健康检查、不干活）
      if (!allowNoAuth && (!token || !timingSafeEqualString(extractBearer(req), token))) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      let body;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        sendJson(res, status, { error: status === 413 ? "payload too large" : "bad request" });
        // 超限请求：响应写出后主动断开，避免继续吞入剩余字节
        if (status === 413) res.once("finish", () => req.destroy());
        return;
      }
      let payload;
      try {
        payload = route.validate(JSON.parse(body.toString("utf8")));
      } catch (err) {
        sendJson(res, 400, { error: route.isPayloadError(err) ? err.message : "invalid payload" });
        return;
      }
      const html = route.render(payload);

      // 单飞 + 有界排队（全路由共用同一个队列）：队列满立即 429；否则入队等待前一个渲染完成
      const slot = acquireSlot();
      if (slot === null) {
        sendJson(res, 429, { error: "renderer busy" });
        return;
      }
      const controller = new AbortController();
      let timer;
      // 客户端中途断开（连接 close 且响应未写完）：排队中 → 出队跳过；运行中 → 立即 abort 在途 Chromium
      const onClientClose = () => {
        if (res.writableEnded) return;
        slot.cancel();
        controller.abort();
      };
      res.on("close", onClientClose);
      await slot.promise;
      // 排队期间被取消（客户端断开 / 服务关闭）：从未持有槽位，绝不归还也绝不拉起 Chromium。
      if (slot.cancelled()) {
        res.off("close", onClientClose);
        return;
      }
      // 已拿到槽位（同步获取或被 releaseSlot 授予），但客户端在唤醒窗口内断开：必须立即归还槽位再退出，防单飞死锁。
      // 注意不用 req.destroyed 判定：IncomingMessage 在 body 读完（'end'）后即 autoDestroy → destroyed 恒为 true，与客户端是否在线无关；
      // 客户端断开由 res 'close'（排队中 cancel）与 res.destroyed（运行中）可靠反映。
      if (res.destroyed || res.writableEnded) {
        res.off("close", onClientClose);
        releaseSlot();
        return;
      }
      // 渲染期间继续监听：客户端中途断开立即 abort 在途 Chromium（finally 里统一摘监听）
      timer = setTimeout(() => controller.abort(), renderTimeoutMs);
      try {
        const result = await renderHtmlToPng(html, {
          width: route.width,
          maxHeight: route.maxHeight,
          signal: controller.signal,
          maxTimeoutMs: renderTimeoutMs,
        });
        const png = result?.png;
        if (!Buffer.isBuffer(png) || png.length === 0) {
          sendJson(res, 503, { error: "renderer returned empty image" });
          return;
        }
        const headers = {
          "content-type": "image/png",
          "content-length": png.length,
          "cache-control": "no-store",
        };
        if (result.truncated) headers["x-yugang-truncated"] = "1";
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, headers);
        res.end(png);
      } catch (err) {
        if (controller.signal.aborted) sendJson(res, 504, { error: "render timeout" });
        else sendJson(res, 503, { error: "render failed" });
      } finally {
        clearTimeout(timer);
        res.off("close", onClientClose);
        releaseSlot();
      }
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else if (!res.destroyed && !res.writableEnded) res.end();
    }
  });

  server.on("close", () => {
    // 服务关闭：释放所有排队者并标记取消（它们醒来后直接放弃，不再拉起 Chromium）
    for (const w of waiting.splice(0)) {
      w.cancelled = true;
      w.resolve();
    }
  });

  return server;
}

const isMain = (() => {
  try {
    return process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const port = Number(process.env.RENDERER_PORT ?? 9340);
  const server = createRendererServer();
  // 先清扫上次异常退出残留的临时目录，再开始监听
  void sweepStaleUserDataDirs().finally(() => {
    server.listen(port, "0.0.0.0", () => {
      process.stderr.write(`yugang-renderer listening on :${port}（authConfigured=${Boolean(process.env.RENDERER_TOKEN)}）\n`);
    });
  });
}

export { RENDER_WIDTH_CSS, MAX_RENDER_HEIGHT, MARKDOWN_RENDER_WIDTH_CSS, MARKDOWN_MAX_RENDER_HEIGHT };
