/**
 * Chromium CDP 无头渲染（无网 sidecar `yugang-renderer` 专用，零第三方依赖）。
 *
 * 关键顺序（2026-12-19 Phase 2 设计 §3.2，Stage ① 修订 #6，阶段③审查修复 #1/#2/#3）：
 *   1. 独立进程组启动 Chromium（`detached: true`）；
 *   2. **先设**逻辑宽视口（QQ 消息截图 440 / Markdown 代码卡片 680，`opts.width` 参数化；`Emulation.setDeviceMetricsOverride`）；
 *   3. `Page.setDocumentContent` 注入模板 HTML；
 *   4. `Runtime.evaluate(awaitPromise)` 等待 `document.fonts.ready` 与全部 `<img>.decode()`；
 *   5. 在最终排版下精确测 body 高度（`getBoundingClientRect().height` 与 `scrollHeight` 取大），夹紧 `80..封顶`（QQ 截图 8000 / Markdown 10000，超封顶标注 truncated）；
 *      首屏探针视口与下限同源（80），短图不会被视口撑出大段留白；
 *   6. 再设最终视口高度；超长时把 body 夹到封顶高度并叠一条 fixed 贴底的截断提示；
 *   7. `Page.captureScreenshot({ captureBeyondViewport: true, clip: 440 × height, scale: 1 })` 得 2× DPR PNG——显式 clip
 *      让 8000 封顶真实生效，提示条不再被裁掉；
 *   8. 全生命周期绑定 `opts.signal`：abort 立即关 WS、杀整个进程组、立即 reject（启动 / 取 WS 地址 / 渲染中三段都不等命令回包）；
 *   9. `finally` 必关 WS，后台按「先等进程组彻底退出（SIGTERM → 宽限 → SIGKILL）再删临时目录（带重试）」回收，不拖慢本次 settle。
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RENDER_WIDTH_CSS = 440;
export const DEVICE_SCALE_FACTOR = 2;
export const MIN_RENDER_HEIGHT = 80;
export const MAX_RENDER_HEIGHT = 8000;
/**
 * 首次设视口用的高度探针值（测高前的占位）：与下限同源。`documentElement.scrollHeight` 至少等于视口高，
 * 旧值 900 会把 1 条消息的短图也撑到 900px 留白；现在测高改读 body，探针只需覆盖下限。
 */
export const PROBE_HEIGHT_CSS = MIN_RENDER_HEIGHT;

const KILL_GRACE_MS = 2000;
/** SIGKILL 后再等进程组退出的上限（SIGKILL 不可被忽略，正常情况下毫秒级退出）。 */
const KILL_KILL_WAIT_MS = 1000;
const DEVTOOLS_READY_TIMEOUT_MS = 15_000;
const HTTP_CONNECT_TIMEOUT_MS = 5_000;
const posOr = (v, d) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
/** 临时目录清理的默认重试次数（进程刚退出时目录可能仍被占用：EBUSY / ENOTEMPTY）。 */
export const USER_DATA_DIR_CLEANUP_RETRIES = 3;
export const USER_DATA_DIR_PREFIX = "yugang-cdp-";

/** 渲染被中止（调用方 signal 触发）；`name = "AbortError"` 便于调用方区分超时 / 取消与真实故障。 */
export class RenderAbortError extends Error {
  constructor(message = "渲染已被中止") {
    super(message);
    this.name = "AbortError";
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * 把 promise 与 signal 竞速：signal 先 abort 则立即以 RenderAbortError 拒绝（落定后移除监听器；
 * 底层 promise 晚到的失败已被接住，不会变成未处理拒绝）。
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new RenderAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new RenderAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** 测高前等待字体与图片（async IIFE，`awaitPromise` 驱动）；测 body 而非 documentElement，短图紧贴内容底边。 */
export function buildWaitExpression() {
  return `(async () => {
  const ready = [];
  if (document.fonts && document.fonts.ready) ready.push(document.fonts.ready);
  for (const img of Array.from(document.images)) {
    if (img.complete) continue;
    ready.push(img.decode().catch(() => undefined));
  }
  await Promise.all(ready);
  return Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight));
})()`;
}

/** 夹紧表达式（文档化口径；实际夹紧由 Node 侧 `clampRenderHeight` 执行）。 */
export function buildClampHeightExpression(maxHeight = MAX_RENDER_HEIGHT) {
  return `Math.min(Math.max(Math.ceil(height), ${MIN_RENDER_HEIGHT}), ${maxHeight}) /* truncated = height > ${maxHeight} */`;
}

/**
 * 渲染尺寸参数化：宽 / 封顶高必须是有界正整数，否则回退缺省（调用方传 JSON 之外的任何值都不得把 Chromium 带到异常视口）。
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
export function sanitizeRenderDim(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

/** 宽度合法区间（Markdown 卡片 680、QQ 截图 440 均在内）。 */
export const MIN_RENDER_WIDTH_CSS = 200;
export const MAX_RENDER_WIDTH_CSS = 2000;
/** 封顶高度合法区间上限。 */
export const MAX_RENDER_HEIGHT_CEILING = 20_000;

/** 在 Node 侧夹紧高度（`maxHeight` 缺省 8000，Markdown 卡片传 10000）。 */
export function clampRenderHeight(measured, maxHeight = MAX_RENDER_HEIGHT) {
  const cap = sanitizeRenderDim(maxHeight, MAX_RENDER_HEIGHT, MIN_RENDER_HEIGHT, MAX_RENDER_HEIGHT_CEILING);
  const h = Math.ceil(Number(measured) || 0);
  if (!Number.isFinite(h) || h <= 0) return { height: MIN_RENDER_HEIGHT, truncated: false };
  if (h > cap) return { height: cap, truncated: true };
  return { height: Math.max(h, MIN_RENDER_HEIGHT), truncated: false };
}

/** 截断提示条文案（模板 `opts.truncated` 与 CDP 叠加共用同一句）。 */
export const TRUNCATED_TIP_TEXT = "内容过长，已截断显示";

/**
 * 截断叠加表达式：把 body 夹到封顶高度并隐藏溢出，再叠一条 fixed 贴底（left/right/bottom: 0，z-index 999）的提示条——
 * 与最终视口同高，提示条落在封顶高度可见底边内而不是被裁掉。高度在表达式内再夹一次，杜绝越界值进入页面脚本。
 * @param {number} height 已夹紧的最终高度
 * @param {number} [maxHeight] 封顶高度（缺省 8000）
 */
export function buildTruncateOverlayExpression(height, maxHeight = MAX_RENDER_HEIGHT) {
  const cap = sanitizeRenderDim(maxHeight, MAX_RENDER_HEIGHT, MIN_RENDER_HEIGHT, MAX_RENDER_HEIGHT_CEILING);
  const h = Math.max(MIN_RENDER_HEIGHT, Math.min(cap, Math.ceil(Number(height) || 0)));
  return `(() => {
  document.body.style.maxHeight = '${h}px';
  document.body.style.overflow = 'hidden';
  const tip = document.createElement('div');
  tip.className = 'truncated-tip';
  tip.textContent = ${JSON.stringify(TRUNCATED_TIP_TEXT)};
  tip.style.position = 'fixed';
  tip.style.left = '0';
  tip.style.right = '0';
  tip.style.bottom = '0';
  tip.style.zIndex = '999';
  document.body.appendChild(tip);
  return true;
})()`;
}

/**
 * 截图参数：`captureBeyondViewport` + 显式 `clip`（width × 夹紧后高度，scale 1）严格裁切，使封顶真实生效。
 * @param {number} height 已夹紧的最终高度
 * @param {number} [width] 逻辑宽（缺省 440）
 */
export function buildCaptureScreenshotParams(height, width = RENDER_WIDTH_CSS) {
  return {
    format: "png",
    captureBeyondViewport: true,
    clip: {
      x: 0,
      y: 0,
      width: sanitizeRenderDim(width, RENDER_WIDTH_CSS, MIN_RENDER_WIDTH_CSS, MAX_RENDER_WIDTH_CSS),
      height: Math.max(MIN_RENDER_HEIGHT, Math.ceil(Number(height) || 0)),
      scale: 1,
    },
  };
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
  return mkdtempSync(join(tmpdir(), USER_DATA_DIR_PREFIX));
}

function defaultRemoveDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * 递归删除临时目录，带重试（进程刚退出时目录可能仍被占用）；永不抛错，返回是否已删干净。
 * @param {string} dir
 * @param {{ maxRetries?: number, retryDelayMs?: number, remove?: (dir: string) => void }} [opts]
 * @returns {Promise<boolean>}
 */
export async function cleanupUserDataDir(dir, { maxRetries = USER_DATA_DIR_CLEANUP_RETRIES, retryDelayMs = 25, remove = defaultRemoveDir } = {}) {
  if (!dir) return true;
  const attempts = Math.max(0, maxRetries);
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    try {
      remove(dir);
    } catch {
      // 下一轮重试
    }
    if (!existsSync(dir)) return true;
    if (attempt < attempts) await sleep(retryDelayMs * (attempt + 1));
  }
  if (existsSync(dir)) process.stderr.write(`yugang-renderer: 临时目录清理失败，留给下次启动清扫：${dir}\n`);
  return false;
}

/** 服务启动时清扫上次异常退出残留的 `yugang-cdp-*` 目录（只认前缀，其它目录不碰）。返回清扫掉的个数。 */
export async function sweepStaleUserDataDirs(root = tmpdir()) {
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    if (!name.startsWith(USER_DATA_DIR_PREFIX)) continue;
    if (await cleanupUserDataDir(join(root, name))) swept += 1;
  }
  return swept;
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

/** 对整个进程组发信号（负 pid）；进程组不存在时退回只发进程本身，再不行（ESRCH）返回 false。 */
function signalProcessGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 对整个进程组发 SIGTERM 并等待彻底退出（`exit` / `close`），宽限期 `graceMs` 内未退则发 SIGKILL 再短等；
 * 子进程已退出或 pid 不存在（ESRCH）时立即返回 true。永不 reject，返回是否确认已不在。
 * @param {import("node:child_process").ChildProcess | number | undefined} child
 * @param {number} [graceMs]
 * @returns {Promise<boolean>}
 */
export async function killProcessGroup(child, graceMs = KILL_GRACE_MS) {
  const pid = typeof child === "number" ? child : child?.pid;
  if (!pid || pid <= 0) return true;
  const proc = typeof child === "object" && child !== null ? child : undefined;
  if (proc && ((proc.exitCode !== undefined && proc.exitCode !== null) || proc.signalCode)) return true;
  const exited = new Promise((resolve) => {
    if (!proc || typeof proc.once !== "function") {
      resolve(true);
      return;
    }
    proc.once("exit", () => resolve(true));
    proc.once("close", () => resolve(true));
  });
  if (!signalProcessGroup(pid, "SIGTERM")) return true;
  const timedOut = await Promise.race([exited.then(() => false), sleep(graceMs).then(() => true)]);
  if (timedOut) {
    signalProcessGroup(pid, "SIGKILL");
    await Promise.race([exited, sleep(KILL_KILL_WAIT_MS)]);
  }
  return true;
}

/** 渲染收尾：先关 WS，再等进程组彻底退出，最后清临时目录（带重试）；顺序保证目录不会在进程仍在用时被删。永不 reject。 */
export async function teardownRenderProcess(child, conn, userDataDir, killGraceMs) {
  conn?.close();
  if (child) await killProcessGroup(child, posOr(killGraceMs, KILL_GRACE_MS));
  await cleanupUserDataDir(userDataDir, { maxRetries: USER_DATA_DIR_CLEANUP_RETRIES });
}

/** 极薄 CDP 客户端：单连接、按 id 匹配响应、事件广播；close() 立即拒绝所有未决命令（不等 WS 关闭握手——对端不回 Close 帧时也能 fail-fast）。 */
export class CdpConnection {
  /** @param {WebSocket} ws */
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.addEventListener("message", (ev) => this.#onMessage(ev));
    ws.addEventListener("close", () => this.#onClose());
    ws.addEventListener("error", () => this.#onClose());
  }

  #onMessage(ev) {
    if (this.closed) return;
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
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(new Error("CDP 连接已关闭"));
    this.pending.clear();
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("CDP 连接已关闭"));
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
    // 先让未决命令全部立即失败（abort / 硬超时 / 收尾共用），再走 WS 关闭
    this.#onClose();
    try {
      this.ws.close();
    } catch {
      // 已关闭
    }
  }
}

/**
 * 构造渲染指令计划（单测用：锁定顺序与参数）。
 * `heightFromMeasure` = 该参数由测高夹紧结果填充；`whenTruncated` = 仅截断时执行。
 * @param {number} [width] 逻辑宽（缺省 440）
 * @returns {Array<{method: string, params?: object, heightFromMeasure?: true, whenTruncated?: true}>}
 */
export function buildCdpRenderPlan(width = RENDER_WIDTH_CSS) {
  const w = sanitizeRenderDim(width, RENDER_WIDTH_CSS, MIN_RENDER_WIDTH_CSS, MAX_RENDER_WIDTH_CSS);
  return [
    {
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: w, height: PROBE_HEIGHT_CSS, deviceScaleFactor: DEVICE_SCALE_FACTOR, mobile: false },
    },
    { method: "Page.getFrameTree" },
    { method: "Page.setDocumentContent" },
    { method: "Runtime.evaluate" },
    { method: "Emulation.setDeviceMetricsOverride", heightFromMeasure: true },
    { method: "Runtime.evaluate", whenTruncated: true },
    {
      method: "Page.captureScreenshot",
      params: { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, scale: 1, heightFromMeasure: true } },
    },
  ];
}

/** 用 Node 26 内置 WebSocket 连接 DevTools 端点；`signal` 触发时立即关闭并拒绝。 */
function openWebSocket(url, timeoutMs = DEVTOOLS_READY_TIMEOUT_MS, signal) {
  const effectiveTimeoutMs = posOr(timeoutMs, DEVTOOLS_READY_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RenderAbortError());
      return;
    }
    const ws = new WebSocket(url);
    let settled = false;
    /** @param {() => void} fn */
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const closeQuietly = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
    const onAbort = () => settle(() => {
      closeQuietly();
      reject(new RenderAbortError());
    });
    const timer = setTimeout(() => settle(() => {
      closeQuietly();
      reject(new Error("CDP WebSocket 连接超时"));
    }), effectiveTimeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", () => settle(() => resolve(ws)));
    ws.addEventListener("error", () => settle(() => reject(new Error("CDP WebSocket 连接失败"))));
  });
}

/** 在 `http://127.0.0.1:<port>/json/list` 中取首个 page target 的 webSocketDebuggerUrl；`signal` 触发时一并中止 fetch。 */
async function fetchPageWsUrl(port, timeoutMs = HTTP_CONNECT_TIMEOUT_MS, signal) {
  const timeout = AbortSignal.timeout(posOr(timeoutMs, HTTP_CONNECT_TIMEOUT_MS));
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  if (!res.ok) throw new Error(`CDP /json/list 返回 ${res.status}`);
  const targets = /** @type {Array<{ type?: string, webSocketDebuggerUrl?: string }>} */ (await res.json());
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error("CDP /json/list 无可用 page target");
  return page.webSocketDebuggerUrl;
}

/**
 * 启动 Chromium 并等待 DevTools 就绪，返回 `{ child, port }`。
 * 子进程一经 spawn 即经 `onSpawn` 交给调用方：启动失败 / 超时 / abort 时这里只拒绝，进程组回收与目录清理由调用方 finally 统一按序完成。
 * @param {{ executablePath: string, userDataDir: string, signal?: AbortSignal, devtoolsReadyTimeoutMs?: number, onSpawn: (child: import("node:child_process").ChildProcess) => void }} opts
 */
function launchChromium({ executablePath, userDataDir, signal, devtoolsReadyTimeoutMs, onSpawn }) {
  const readyTimeoutMs = posOr(devtoolsReadyTimeoutMs, DEVTOOLS_READY_TIMEOUT_MS);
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
    onSpawn(child);

    let settled = false;
    let stderr = "";
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => finish(new RenderAbortError());
    const timer = setTimeout(() => finish(new Error("等待 Chromium DevTools 就绪超时")), readyTimeoutMs);
    if (signal?.aborted) {
      finish(new RenderAbortError());
      return;
    }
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
 * @param {number} [width] 逻辑宽（缺省 440）
 * @param {number} [maxHeight] 封顶高度（缺省 8000）
 */
async function runCdpRenderSteps(conn, html, width = RENDER_WIDTH_CSS, maxHeight = MAX_RENDER_HEIGHT) {
  const w = sanitizeRenderDim(width, RENDER_WIDTH_CSS, MIN_RENDER_WIDTH_CSS, MAX_RENDER_WIDTH_CSS);
  const cap = sanitizeRenderDim(maxHeight, MAX_RENDER_HEIGHT, MIN_RENDER_HEIGHT, MAX_RENDER_HEIGHT_CEILING);
  // 1. 先设逻辑宽视口（高度先给探针值）
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: w,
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
  const { height, truncated } = clampRenderHeight(measuredHeight, cap);
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: w,
    height,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    mobile: false,
  });
  // 5. 超长时显式叠加截断提示条并夹住 body（不静默截断，提示条落在可见底边内）
  if (truncated) {
    await conn.send("Runtime.evaluate", { expression: buildTruncateOverlayExpression(height, cap) });
  }
  // 6. 2× DPR 截 PNG：显式 clip 到 width × height，封顶真实生效
  const shot = await conn.send("Page.captureScreenshot", buildCaptureScreenshotParams(height, w));
  if (typeof shot?.data !== "string" || shot.data.length === 0) {
    throw new Error("CDP 截图返回空数据");
  }
  return { pngBase64: shot.data, height, truncated };
}

/**
 * 把 HTML 渲染为 PNG。`opts.signal` 绑定全生命周期：abort 时立即关 WS、SIGTERM 整个进程组并 reject（不等任何在途 CDP 命令）；
 * 进程彻底退出与临时目录清理在后台按序完成，不拖慢本次 settle。
 * `opts.width` / `opts.maxHeight` 按路由参数化（QQ 消息截图 440 / 8000，Markdown 卡片 680 / 10000），非法值回退缺省。
 * @param {string} html
 * @param {{ executablePath?: string, width?: number, maxHeight?: number, signal?: AbortSignal, maxTimeoutMs?: number, killGraceMs?: number, devtoolsReadyTimeoutMs?: number, httpConnectTimeoutMs?: number }} [opts]
 * @returns {Promise<{ png: Buffer, height: number, truncated: boolean }>}
 */
export async function renderHtmlToPngViaCdp(html, opts = {}) {
  const executablePath = opts.executablePath ?? process.env.CHROMIUM_EXECUTABLE_PATH ?? "/usr/bin/chromium";
  const graceMs = posOr(opts.killGraceMs, KILL_GRACE_MS);
  const readyMs = posOr(opts.devtoolsReadyTimeoutMs, DEVTOOLS_READY_TIMEOUT_MS);
  const connectMs = posOr(opts.httpConnectTimeoutMs, HTTP_CONNECT_TIMEOUT_MS);
  const userDataDir = makeUserDataDir();
  const signal = opts.signal;
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  let conn;
  const onAbort = () => {
    conn?.close();
    if (child) void killProcessGroup(child, graceMs);
  };
  try {
    if (signal?.aborted) throw new RenderAbortError();
    signal?.addEventListener("abort", onAbort, { once: true });
    const launched = await raceAbort(
      launchChromium({ executablePath, userDataDir, signal, devtoolsReadyTimeoutMs: readyMs, onSpawn: (c) => { child = c; } }),
      signal,
    );
    const wsUrl = await raceAbort(fetchPageWsUrl(launched.port, connectMs, signal), signal);
    const ws = await raceAbort(openWebSocket(wsUrl, readyMs, signal), signal);
    conn = new CdpConnection(ws);
    // 硬超时兜底：到点关 WS 让未决命令全部失败（调用方的 signal 超时另有 abort 路径）
    const timer = setTimeout(() => conn?.close(), opts.maxTimeoutMs ?? 30_000);
    try {
      const result = await raceAbort(runCdpRenderSteps(conn, html, opts.width, opts.maxHeight), signal);
      return { png: Buffer.from(result.pngBase64, "base64"), height: result.height, truncated: result.truncated };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void teardownRenderProcess(child, conn, userDataDir, graceMs);
  }
}
