/**
 * Chromium CDP 无头渲染（无网 sidecar `yugang-renderer` 专用，零第三方依赖）。
 *
 * 关键顺序（2026-12-19 Phase 2 设计 §3.2，Stage ① 修订 #6）：
 *   1. 独立进程组启动 Chromium（`detached: true`）；
 *   2. **先设** 440px 逻辑宽视口（`Emulation.setDeviceMetricsOverride`）；
 *   3. `Page.setDocumentContent` 注入模板 HTML；
 *   4. `Runtime.evaluate(awaitPromise)` 等待 `document.fonts.ready` 与全部 `<img>.decode()`；
 *   5. 在最终排版下精确测 `scrollHeight`，夹紧 `80..8000`（超 8000 标注 truncated）；
 *   6. 再设最终视口高度，`Page.captureScreenshot({ captureBeyondViewport: true })` 得 2× DPR PNG；
 *   7. `finally` 必关 WS、对整个进程组 `process.kill(-pid)`（SIGTERM → 2s 后 SIGKILL）并清临时目录。
 */

import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RENDER_WIDTH_CSS = 440;
export const DEVICE_SCALE_FACTOR = 2;
/** 首次设视口用的高度探针值（测高前的占位）。 */
export const PROBE_HEIGHT_CSS = 900;
export const MIN_RENDER_HEIGHT = 80;
export const MAX_RENDER_HEIGHT = 8000;

const KILL_GRACE_MS = 2000;
const DEVTOOLS_READY_TIMEOUT_MS = 15_000;
const HTTP_CONNECT_TIMEOUT_MS = 5_000;

/** 测高前等待字体与图片（async IIFE，`awaitPromise` 驱动）。 */
export function buildWaitExpression() {
  return `(async () => {
  const ready = [];
  if (document.fonts && document.fonts.ready) ready.push(document.fonts.ready);
  for (const img of Array.from(document.images)) {
    if (img.complete) continue;
    ready.push(img.decode().catch(() => undefined));
  }
  await Promise.all(ready);
  return Math.ceil(document.documentElement.scrollHeight);
})()`;
}

/** 夹紧表达式（文档化口径；实际夹紧由 Node 侧 `clampRenderHeight` 执行）。 */
export function buildClampHeightExpression() {
  return `Math.min(Math.max(Math.ceil(height), ${MIN_RENDER_HEIGHT}), ${MAX_RENDER_HEIGHT}) /* truncated = height > ${MAX_RENDER_HEIGHT} */`;
}

/** 在 Node 侧夹紧高度。 */
export function clampRenderHeight(measured) {
  const h = Math.ceil(Number(measured) || 0);
  if (!Number.isFinite(h) || h <= 0) return { height: MIN_RENDER_HEIGHT, truncated: false };
  if (h > MAX_RENDER_HEIGHT) return { height: MAX_RENDER_HEIGHT, truncated: true };
  return { height: Math.max(h, MIN_RENDER_HEIGHT), truncated: false };
}

/**
 * Chromium 启动参数。无网 sidecar：`--proxy-server` 指向不可达回环端口 + 禁后台网络，页面即使有外链也无法出境。
 * @param {{ userDataDir: string, proxyBypass?: string }} opts
 */
export function buildChromiumArgs({ userDataDir, proxyBypass } = {}) {
  if (!userDataDir) throw new Error("buildChromiumArgs 需要 userDataDir");
  const args = [
    "--headless",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-crash-reporter",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints",
    "--proxy-server=http://127.0.0.1:1",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
  ];
  if (proxyBypass) args.push(`--proxy-bypass-list=${proxyBypass}`);
  return [...args, "about:blank"];
}

export function makeUserDataDir() {
  return mkdtempSync(join(tmpdir(), "yugang-cdp-"));
}

export function cleanupUserDataDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 只读 rootfs / 已清理：忽略
  }
}

/**
 * 从 Chromium stderr 中提取 `DevTools listening on ws://...`。
 * @param {string} text
 * @returns {string | null}
 */
export function extractDevtoolsWsUrl(text) {
  const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(text ?? "");
  return m ? m[1] : null;
}

/** 对整个进程组发信号；pid 不存在（ESRCH）静默。 */
export function killProcessGroup(child, graceMs = KILL_GRACE_MS) {
  const pid = typeof child === "number" ? child : child?.pid;
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ESRCH：已退出
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }, graceMs);
  if (typeof timer.unref === "function") timer.unref();
}

/** 极薄 CDP 客户端：单连接、按 id 匹配响应、事件广播。 */
export class CdpConnection {
  /** @param {WebSocket} ws */
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (ev) => this.#onMessage(ev));
    ws.addEventListener("close", () => this.#onClose());
    ws.addEventListener("error", () => this.#onClose());
  }

  #onMessage(ev) {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP ${msg.error.message ?? "error"}`));
      else resolve(msg.result ?? {});
    } else if (msg.method) {
      for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {});
    }
  }

  #onClose() {
    for (const { reject } of this.pending.values()) reject(new Error("CDP 连接已关闭"));
    this.pending.clear();
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 已关闭
    }
  }
}

/**
 * 构造渲染指令计划（单测用：锁定顺序与参数）。
 * @returns {Array<{method: string, params?: object, heightFromMeasure?: true}>}
 */
export function buildCdpRenderPlan() {
  return [
    {
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: RENDER_WIDTH_CSS, height: PROBE_HEIGHT_CSS, deviceScaleFactor: DEVICE_SCALE_FACTOR, mobile: false },
    },
    { method: "Page.getFrameTree" },
    { method: "Page.setDocumentContent" },
    { method: "Runtime.evaluate" },
    { method: "Emulation.setDeviceMetricsOverride", heightFromMeasure: true },
    { method: "Page.captureScreenshot", params: { format: "png", captureBeyondViewport: true } },
  ];
}

/** 用 Node 26 内置 WebSocket 连接 DevTools 端点。 */
function openWebSocket(url, timeoutMs = DEVTOOLS_READY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error("CDP WebSocket 连接超时"));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("CDP WebSocket 连接失败"));
    });
  });
}

/** 在 `http://127.0.0.1:<port>/json/list` 中取首个 page target 的 webSocketDebuggerUrl。 */
async function fetchPageWsUrl(port, timeoutMs = HTTP_CONNECT_TIMEOUT_MS) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP /json/list 返回 ${res.status}`);
  const targets = /** @type {Array<{ type?: string, webSocketDebuggerUrl?: string }>} */ (await res.json());
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error("CDP /json/list 无可用 page target");
  return page.webSocketDebuggerUrl;
}

/** 启动 Chromium 并等待 DevTools 就绪，返回 `{ child, wsUrl }`。 */
function launchChromium({ executablePath, userDataDir, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      accessSync(executablePath, constants.X_OK);
      child = spawn(executablePath, buildChromiumArgs({ userDataDir }), {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp", TZ: process.env.TZ ?? "Asia/Shanghai" },
      });
    } catch (err) {
      reject(new Error(`Chromium 不可执行（CHROMIUM_EXECUTABLE_PATH=${executablePath}）：${err.message}`));
      return;
    }

    let settled = false;
    let stderr = "";
    const onAbort = () => finish(new Error("Chromium 启动已被中止"));
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (err) {
        killProcessGroup(child);
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(new Error("等待 Chromium DevTools 就绪超时")), DEVTOOLS_READY_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish(new Error(`Chromium 启动失败：${err.message}`)));
    child.on("exit", (code, sig) => {
      if (!settled) finish(new Error(`Chromium 提前退出（code=${code} signal=${sig}）：${stderr.slice(-400)}`));
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
      const wsUrl = extractDevtoolsWsUrl(stderr);
      if (wsUrl) {
        const port = Number(new URL(wsUrl).port);
        if (port > 0) finish(null, { child, port });
      }
    });
  });
}

/**
 * 执行完整 CDP 渲染步骤（已连接 page target）。
 * @param {CdpConnection} conn
 * @param {string} html
 */
async function runCdpRenderSteps(conn, html) {
  // 1. 先设 440px 逻辑宽视口（高度先给探针值）
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: RENDER_WIDTH_CSS,
    height: PROBE_HEIGHT_CSS,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    mobile: false,
  });
  // 2. 取 frameId 并注入 HTML
  const { frameTree } = await conn.send("Page.getFrameTree");
  const frameId = frameTree?.frame?.id;
  if (!frameId) throw new Error("CDP 未返回 frameId");
  await conn.send("Page.setDocumentContent", { frameId, html });
  // 3. 等待字体与图片后，在最终排版下测高
  const measured = await conn.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: buildWaitExpression(),
  });
  const measuredHeight = measured?.result?.value;
  if (typeof measuredHeight !== "number" || !Number.isFinite(measuredHeight)) {
    throw new Error("CDP 测高失败：Runtime.evaluate 未返回数值");
  }
  // 4. 夹紧并设定最终视口
  const { height, truncated } = clampRenderHeight(measuredHeight);
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: RENDER_WIDTH_CSS,
    height,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    mobile: false,
  });
  // 超长时显式插入截断提示条（不静默截断）
  if (truncated) {
    await conn.send("Runtime.evaluate", {
      expression:
        "(() => { const t = document.createElement('div'); t.className = 'truncated-tip'; t.textContent = '内容过长，已截断显示'; document.body.appendChild(t); return true; })()",
    });
  }
  // 5. 2× DPR 截 PNG
  const shot = await conn.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  if (typeof shot?.data !== "string" || shot.data.length === 0) {
    throw new Error("CDP 截图返回空数据");
  }
  return { pngBase64: shot.data, height, truncated };
}

/**
 * 把 HTML 渲染为 PNG。
 * @param {string} html
 * @param {{ executablePath?: string, signal?: AbortSignal, maxTimeoutMs?: number }} [opts]
 * @returns {Promise<{ png: Buffer, height: number, truncated: boolean }>}
 */
export async function renderHtmlToPngViaCdp(html, opts = {}) {
  const executablePath = opts.executablePath ?? process.env.CHROMIUM_EXECUTABLE_PATH ?? "/usr/bin/chromium";
  const userDataDir = makeUserDataDir();
  let child;
  let conn;
  try {
    if (opts.signal?.aborted) throw new Error("渲染已被中止");
    const launched = await launchChromium({ executablePath, userDataDir, signal: opts.signal });
    child = launched.child;
    const wsUrl = await fetchPageWsUrl(launched.port);
    const ws = await openWebSocket(wsUrl);
    conn = new CdpConnection(ws);
    const timer = setTimeout(() => conn?.close(), opts.maxTimeoutMs ?? 30_000);
    try {
      const result = await runCdpRenderSteps(conn, html);
      return { png: Buffer.from(result.pngBase64, "base64"), height: result.height, truncated: result.truncated };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    conn?.close();
    if (child?.pid) killProcessGroup(child);
    cleanupUserDataDir(userDataDir);
  }
}
