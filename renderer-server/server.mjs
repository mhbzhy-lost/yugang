/**
 * `yugang-renderer` HTTP 服务（无网 sidecar，零第三方依赖）。
 *
 * 契约（2026-12-19 Phase 2 设计 §3.2 / §4，Stage ① 修订 #5）：
 *   • 默认 fail-closed：未配 `RENDERER_TOKEN` 拒绝启动（仅显式 `allowNoAuthForTest: true` 供单测绕过）；
 *   • `POST /render/qq-messages`：Bearer token **常量时间比较**，body ≤ 12 MiB，payload 强校验后渲染，
 *     返回 `image/png`；超 8000px 截断附 `X-Yugang-Truncated: 1`；
 *   • 单飞 + 最大排队 4（在途 1 + 排队满时第 6 个请求得 429）；
 *   • 渲染错误 → 503（不泄露内部错误正文），超时 → 504；
 *   • `GET /health` 免鉴权（供 compose healthcheck）。
 */

import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { renderQqMessagesHtml, validateRenderPayload, isPayloadError } from "./template.mjs";
import { renderHtmlToPngViaCdp, RENDER_WIDTH_CSS, MAX_RENDER_HEIGHT } from "./cdp.mjs";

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
 *   renderHtmlToPng?: (html: string, opts: { width: number, maxHeight: number, signal: AbortSignal }) => Promise<{ png: Buffer, truncated: boolean, height?: number }>,
 *   maxBodyBytes?: number,
 *   maxQueue?: number,
 *   renderTimeoutMs?: number,
 * }} opts
 */
export function createRendererServer(opts = {}) {
  const token = typeof opts.token === "string" ? opts.token : process.env.RENDERER_TOKEN ?? "";
  const allowNoAuth = opts.allowNoAuthForTest === true;
  if (!token && !allowNoAuth) {
    throw new Error("yugang-renderer 拒绝启动：生产必须配置 RENDERER_TOKEN（fail-closed）。单测请显式传 allowNoAuthForTest: true。");
  }
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
  const renderTimeoutMs = opts.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const renderHtmlToPng =
    opts.renderHtmlToPng ??
    (async (html, renderOpts) => {
      const r = await renderHtmlToPngViaCdp(html, { signal: renderOpts.signal });
      return { png: r.png, truncated: r.truncated, height: r.height };
    });

  // 单飞 + 有界排队。语义：任一时刻最多 1 个在途渲染；其余最多 maxQueue 个排队；超出立即 429。
  // 实现要点：槽位的获取与入队必须同步原子完成，不能拆成两步（否则会出现并发渲染或水远排队）。
  let active = false;
  /** @type {Array<() => void>} */
  const waiting = [];

  /**
   * @returns {null | Promise<void>} null=队列已满应 429；Promise=已拿到或已排队，resolve 时即可开始渲染
   */
  function acquireSlot() {
    if (!active) {
      active = true;
      return Promise.resolve();
    }
    if (waiting.length >= maxQueue) return null;
    return new Promise((resolve) => waiting.push(resolve));
  }

  function releaseSlot() {
    const next = waiting.shift();
    if (next) next();
    else active = false;
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://renderer.local");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, engine: "chromium-cdp" });
        return;
      }
      if (url.pathname !== "/render/qq-messages" || req.method !== "POST") {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      if (token && !timingSafeEqualString(extractBearer(req), token)) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "unauthorized" }));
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
        payload = validateRenderPayload(JSON.parse(body.toString("utf8")));
      } catch (err) {
        sendJson(res, 400, { error: isPayloadError(err) ? err.message : "invalid payload" });
        return;
      }
      const html = renderQqMessagesHtml(payload);

      // 单飞 + 有界排队：队列满立即 429；否则入队等待前一个渲染完成
      const slot = acquireSlot();
      if (slot === null) {
        sendJson(res, 429, { error: "renderer busy" });
        return;
      }
      await slot;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), renderTimeoutMs);
      try {
        const result = await renderHtmlToPng(html, { width: RENDER_WIDTH_CSS, maxHeight: MAX_RENDER_HEIGHT, signal: controller.signal });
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
        res.writeHead(200, headers);
        res.end(png);
      } catch (err) {
        if (controller.signal.aborted) sendJson(res, 504, { error: "render timeout" });
        else sendJson(res, 503, { error: "render failed" });
      } finally {
        clearTimeout(timer);
        releaseSlot();
      }
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.end();
    }
  });

  server.on("close", () => {
    // 释放所有排队者，避免挂起（它们会继续走到渲染并得到 5xx/正常结果）
    for (const w of waiting.splice(0)) w();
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
  server.listen(port, "0.0.0.0", () => {
    process.stderr.write(`yugang-renderer listening on :${port}\n`);
  });
}

export { RENDER_WIDTH_CSS, MAX_RENDER_HEIGHT };
