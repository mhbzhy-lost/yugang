import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PORT = 9340;
export const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
export const MAX_QUEUE = 4;
export const RENDER_TIMEOUT_MS = 18_000;
export const MAX_MD_BODY_CHARS = 120_000;
export const MAX_MD_IMAGES = 8;
export const MAX_MD_IMAGE_CHARS = 8_500_000;
export const MAX_MD_TITLE_CHARS = 80;
export const MAX_MD_SUBTITLE_CHARS = 120;
export const MAX_MD_FOOTER_CHARS = 120;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const VIEWPORTS = Object.freeze({
  qq: Object.freeze({ width: 440, minHeight: 80, maxHeight: 8000, deviceScaleFactor: 2 }),
  markdown: Object.freeze({ width: 680, minHeight: 80, maxHeight: 10000, deviceScaleFactor: 2 }),
});

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearer(authHeader, expectedToken) {
  if (!expectedToken) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function hasPngMagic(bytes) {
  return bytes.byteLength >= PNG_MAGIC.byteLength && bytes.subarray(0, 8).equals(PNG_MAGIC);
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        const err = new Error("payload too large");
        err.status = 413;
        err.code = "payload too large";
        fail(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          const err = new Error("bad request");
          err.status = 400;
          err.code = "bad request";
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error("invalid json");
        err.status = 400;
        err.code = "invalid json";
        reject(err);
      }
    });

    req.on("error", (err) => fail(err));
  });
}

function validateMarkdownPayload(payload) {
  if (typeof payload.markdown === "string" && payload.markdown.length > MAX_MD_BODY_CHARS) {
    return "markdown exceeds character limit";
  }
  if (typeof payload.body === "string" && payload.body.length > MAX_MD_BODY_CHARS) {
    return "body exceeds character limit";
  }
  if (typeof payload.title === "string" && payload.title.length > MAX_MD_TITLE_CHARS) {
    return "title exceeds character limit";
  }
  if (typeof payload.subtitle === "string" && payload.subtitle.length > MAX_MD_SUBTITLE_CHARS) {
    return "subtitle exceeds character limit";
  }
  if (typeof payload.footer === "string" && payload.footer.length > MAX_MD_FOOTER_CHARS) {
    return "footer exceeds character limit";
  }
  if (Array.isArray(payload.images)) {
    if (payload.images.length > MAX_MD_IMAGES) return "too many inline images";
    for (const img of payload.images) {
      if (typeof img === "string" && img.length > MAX_MD_IMAGE_CHARS) {
        return "inline image exceeds limit";
      }
    }
  }
  return null;
}

function sweepStaleTmpDirs() {
  try {
    const tmp = os.tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (name.startsWith("yugang-cdp-")) {
        fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
      }
    }
  } catch {
    // Best effort cleanup
  }
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildFallbackHtml(kind, payload) {
  if (typeof payload.html === "string" && payload.html.length > 0) return payload.html;
  const title = escapeHtml(payload.title ?? (kind === "qq" ? "QQ Messages" : "Markdown"));
  const body = escapeHtml(payload.markdown ?? payload.body ?? JSON.stringify(payload));
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:sans-serif;margin:16px;white-space:pre-wrap;}</style></head><body><h3>${title}</h3><div>${body}</div></body></html>`;
}

async function defaultChromiumRender({ kind, payload, signal, viewport }) {
  const execPath = process.env.CHROMIUM_EXECUTABLE_PATH ?? "/usr/bin/chromium";
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yugang-cdp-"));
  const htmlFile = path.join(tmpDir, "card.html");
  const outFile = path.join(tmpDir, "card.png");
  try {
    await fsp.writeFile(htmlFile, buildFallbackHtml(kind, payload), "utf8");
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      `--user-data-dir=${path.join(tmpDir, "profile")}`,
      `--window-size=${viewport.width},${Math.min(1200, viewport.maxHeight)}`,
      `--screenshot=${outFile}`,
      pathToFileURL(htmlFile).href,
    ];
    await new Promise((resolve, reject) => {
      const child = spawn(execPath, args, { stdio: "ignore" });
      const onAbort = () => {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        if (code !== 0) {
          reject(new Error(`chromium exited ${code}`));
          return;
        }
        resolve();
      });
    });
    const png = await fsp.readFile(outFile);
    return { png, truncated: false };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function createRendererServer(opts = {}) {
  const token = opts.token ?? process.env.RENDERER_TOKEN ?? "";
  const maxBodyBytes = Math.max(64, Number(opts.maxBodyBytes ?? MAX_REQUEST_BYTES));
  const maxQueue = Math.max(0, Number(opts.maxQueue ?? MAX_QUEUE));
  const renderTimeoutMs = Math.max(50, Number(opts.renderTimeoutMs ?? RENDER_TIMEOUT_MS));
  const renderFn = opts.renderFn ?? defaultChromiumRender;

  let active = false;
  const queue = [];

  function drain() {
    if (active) return;
    const entry = queue.shift();
    if (!entry) return;
    if (entry.aborted) {
      drain();
      return;
    }

    active = true;
    entry.started = true;
    const controller = new AbortController();
    let timedOut = false;
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      entry.cleanup();
      if (err) entry.reject(err);
      else entry.resolve(result);
      active = false;
      drain();
    };

    entry.onDisconnect = () => {
      controller.abort();
      finish(Object.assign(new Error("client disconnected"), { code: "aborted" }));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      finish(Object.assign(new Error("render timeout"), { status: 504, code: "render timeout" }));
    }, renderTimeoutMs);

    Promise.resolve()
      .then(() =>
        renderFn({
          kind: entry.kind,
          payload: entry.payload,
          signal: controller.signal,
          timeoutMs: renderTimeoutMs,
          viewport: VIEWPORTS[entry.kind],
        }),
      )
      .then(
        (val) => {
          if (timedOut) return;
          finish(null, val);
        },
        (err) => {
          if (timedOut) return;
          finish(err);
        },
      );
  }

  function enqueue(kind, payload, req, res) {
    if (active && queue.length >= maxQueue) {
      return null;
    }
    return new Promise((resolve, reject) => {
      const entry = {
        kind,
        payload,
        resolve,
        reject,
        started: false,
        aborted: false,
        onDisconnect: null,
        cleanup: () => {},
      };

      const onClose = () => {
        if (res.writableEnded) return;
        entry.aborted = true;
        if (!entry.started) {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          entry.cleanup();
          reject(Object.assign(new Error("client disconnected"), { code: "aborted" }));
        } else if (entry.onDisconnect) {
          entry.onDisconnect();
        }
      };

      entry.cleanup = () => {
        res.off("close", onClose);
        req.off("aborted", onClose);
      };

      res.on("close", onClose);
      req.on("aborted", onClose);
      queue.push(entry);
      drain();
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/health") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        engine: "chromium-cdp",
        authConfigured: token.length > 0,
      });
      return;
    }

    if (pathname !== "/render/qq-messages" && pathname !== "/render/markdown") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    if (!verifyBearer(req.headers.authorization, token)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      res.shouldKeepAlive = false;
      sendJson(res, 413, { error: "payload too large" });
      res.on("finish", () => req.destroy());
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      if (err?.status === 413) {
        res.shouldKeepAlive = false;
        sendJson(res, 413, { error: "payload too large" });
        res.on("finish", () => req.destroy());
        return;
      }
      sendJson(res, 400, { error: err?.code ?? "bad request" });
      return;
    }

    const kind = pathname === "/render/qq-messages" ? "qq" : "markdown";
    if (kind === "markdown") {
      const mdErr = validateMarkdownPayload(payload);
      if (mdErr) {
        sendJson(res, 400, { error: mdErr });
        return;
      }
    }

    const taskPromise = enqueue(kind, payload, req, res);
    if (!taskPromise) {
      sendJson(res, 429, { error: "renderer busy" });
      return;
    }

    try {
      const raw = await taskPromise;
      if (res.writableEnded || res.destroyed) return;
      let pngBuf;
      let truncated = false;
      if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
        pngBuf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      } else if (raw && (raw.png instanceof Uint8Array || Buffer.isBuffer(raw.png))) {
        pngBuf = Buffer.from(raw.png.buffer, raw.png.byteOffset, raw.png.byteLength);
        truncated = Boolean(raw.truncated);
      } else {
        sendJson(res, 503, { error: "render failed" });
        return;
      }

      if (pngBuf.byteLength === 0 || !hasPngMagic(pngBuf)) {
        sendJson(res, 503, { error: "render failed" });
        return;
      }

      const headers = {
        "content-type": "image/png",
        "content-length": String(pngBuf.byteLength),
        "cache-control": "no-store",
      };
      if (truncated) headers["x-yugang-truncated"] = "1";
      res.writeHead(200, headers);
      res.end(pngBuf);
    } catch (err) {
      if (res.writableEnded || res.destroyed || err?.code === "aborted") return;
      if (err?.status === 504) {
        sendJson(res, 504, { error: "render timeout" });
        return;
      }
      sendJson(res, 503, { error: "render failed" });
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  sweepStaleTmpDirs();
  const port = Number(process.env.PORT ?? process.env.RENDERER_PORT ?? DEFAULT_PORT);
  const host = process.env.HOST ?? "0.0.0.0";
  const server = createRendererServer();
  server.listen(port, host, () => {
    console.log(
      JSON.stringify({
        service: "renderer",
        event: "listening",
        host,
        port,
        authConfigured: Boolean(process.env.RENDERER_TOKEN),
      }),
    );
  });
}
