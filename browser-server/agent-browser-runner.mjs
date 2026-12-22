/**
 * agent-browser@0.45.1 引擎适配器（sidecar 内唯一与 CLI 交互的模块）。
 *
 * 职责：
 * - 以固定安全参数组装每一条 CLI 调用（代理 / profile / 禁下载目录 / 内容边界 / Chromium 加固参数）；
 * - 只暴露白名单动作，每步动作后复核 `finalUrl`（仅 http/https 公网）；
 * - 跨 `runId` 强清场：切换前 `close`，新 daemon 首次启动若存在 `storage-state.json` 必带完整参数 `state load <path>`；
 * - `closeSession()` 配 5s 硬超时 + `pkill -KILL` 兜底，并发调用串行合并。
 *
 * 已知 CLI 事实（0.45.1 实测）：
 * - `state` 子命令语法为 `state load <path>` / `state save <path>`（动词在前、路径在后），写反即 `Unknown subcommand` exit 1；
 * - `state load` 为注入 `origins[].localStorage` 会把活动标签页导航到该 origin 根路径（加载失败的 origin 进 `skippedOrigins`），
 *   因此只在新 daemon 启动时调用，绝不因参数校验失败重跑；
 * - `close` 之后再执行任何命令都会自动拉起一个「裸」daemon（`data.lifecycle.launched === true`），
 *   因此清场与 `state load` 必须成对出现，且 `closeSession()` 后一律视作新 daemon；
 * - `tab` 切换只接受稳定 ID `t<N>`（非位置整数），`tab list` 返回 `tabs[].tabId`；
 * - `read <url>` 由 CLI 自身发 HTTPS 请求（绕过浏览器与 guard proxy），故本模块只允许读取活动标签页；
 * - `ref` 只在同一 daemon 内 `snapshot` 之后有效，每个交互动作末尾都重新 `snapshot` 保证 ref 新鲜；
 * - daemon 被 SIGKILL 后 profile 残留 `SingletonLock` 会让 Chrome 拒绝启动，新 daemon 前必须清理。
 */
import { execFile as nodeExecFile } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateBrowserUrl } from "./ssrf.mjs";

export const AGENT_BROWSER_SESSION = "default";
export const CLI_TIMEOUT_MS = 25_000;
export const CLI_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const CLOSE_TIMEOUT_MS = 5_000;
export const MAX_CAPTURE_BYTES = 512 * 1024;
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const CHROMIUM_DOWNLOAD_DIR = "/run/no-downloads";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const ALLOWED_ACTIONS = Object.freeze([
  "navigate",
  "click",
  "type",
  "scroll",
  "wait",
  "tabs",
  "switch_tab",
  "snapshot",
  "read",
  "screenshot",
]);

const REF_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const TAB_ID_PATTERN = /^t[1-9][0-9]{0,8}$/;
const KEY_PATTERN = /^[A-Za-z0-9_+.-]{1,40}$/;
const TRUNCATE_SUFFIX = "\n…[truncated]";
const LOAD_STATES = new Set(["load", "domcontentloaded", "networkidle"]);
const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];

/**
 * @typedef {(file: string, args: string[], opts: { timeout: number; maxBuffer: number; signal?: AbortSignal; env: Record<string, string> }) => Promise<{ stdout: string; stderr: string }>} CliExecutor
 */

/**
 * 默认执行器：`execFile`，超时 25s、`maxBuffer` 8MB。
 * @param {string} file
 * @param {string[]} args
 * @param {{ timeout: number; maxBuffer: number; signal?: AbortSignal; env: Record<string, string> }} opts
 * @returns {Promise<{ stdout: string; stderr: string }>}
 */
function defaultExecCli(file, args, opts) {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, opts, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(err.message || `${file} 执行失败`);
        e.killed = Boolean(err.killed);
        e.signal = err.signal;
        reject(e);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}

/**
 * 统一 ref 标识：`e12` → `@e12`；空值返回 undefined；非法标识直接抛错。
 * @param {unknown} ref
 * @returns {string | undefined}
 */
export function normalizeRef(ref) {
  if (ref === undefined || ref === null) return undefined;
  if (typeof ref !== "string") throw new Error("ref 必须是字符串");
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const bare = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!REF_PATTERN.test(bare)) throw new Error(`非法 ref 标识: ${trimmed}`);
  return `@${bare}`;
}

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
/** 表单文本允许 \t \n \r（多行文本），其余 C0 / DEL 仍硬拒（NUL 会让 execFile 直接抛 TypeError） */
const TEXT_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * 位置参数防注入。agent-browser 用 clap 风格解析 argv：任何（trim 后）以 `-` 开头的位置参数都会被
 * `try_parse_flags` / `clean_args` 当作全局 flag 从 argv 任意位置剥离（`--proxy` / `--args` 等可覆盖前置安全参数），
 * 所以 selector / text / key 一律不得以 `-` 开头（含前后空白）。控制字符同样硬拒：
 *   • kind "selector"（默认）：CSS 选择器不应含任何 C0 / DEL；
 *   • kind "text"：允许 \t \n \r，其余 C0 / DEL 仍拒。
 * 返回原值（不裁剪），由调用方决定如何传递。
 * @param {unknown} value
 * @param {string} name
 * @param {{ kind?: "selector" | "text" }} [options]
 * @returns {string}
 */
export function assertSafePositional(value, name, options = {}) {
  const kind = options?.kind ?? "selector";
  if (kind !== "selector" && kind !== "text") throw new Error(`assertSafePositional: 非法 kind ${String(kind)}`);
  if (typeof value !== "string") throw new Error(`${name} 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.startsWith("-")) {
    throw new Error(`${name} 不得以 - 开头（含前后空白）：会被 agent-browser 当作 flag，覆盖 --proxy 等安全参数`);
  }
  const controlRe = kind === "text" ? TEXT_CONTROL_CHARS_RE : CONTROL_CHARS_RE;
  if (controlRe.test(value)) throw new Error(`${name} 不得含控制字符`);
  return value;
}

/**
 * 每一条 CLI 调用都必须携带的固定安全参数（顺序稳定，便于审计与测试）。
 * `executablePath` 不进参数：只经 env `AGENT_BROWSER_EXECUTABLE_PATH` 透传。
 * @param {{ profileDir: string; proxyUrl: string; downloadDir?: string }} opts
 * @returns {string[]}
 */
export function buildAgentBrowserArgs(opts) {
  if (!opts || typeof opts.profileDir !== "string" || !opts.profileDir.trim()) {
    throw new Error("buildAgentBrowserArgs: profileDir 必填");
  }
  if (typeof opts.proxyUrl !== "string" || !/^http:\/\/\S+$/.test(opts.proxyUrl)) {
    throw new Error("buildAgentBrowserArgs: proxyUrl 必须是 http:// 形式的 guard proxy 地址");
  }
  const downloadDir = opts.downloadDir?.trim() || CHROMIUM_DOWNLOAD_DIR;
  // 各条 flag 以逗号拼接后经 `--args` 传入，由 agent-browser 0.45.1 `split_launch_args` 切分：
  // 它只在「换行」或「逗号后紧跟 --」处切分，flag 值内的逗号（如下方 EXCLUDE 子句）不会把一条 flag 拆散。
  const launchArgs = [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    // 必须显式扣除隐式 <local> 旁路：Chromium 对无点号的单标签主机名（http://cliproxyapi/ 这类容器短名）
    // 默认绕过代理直连，请求根本到不了 guard proxy。不能写成 <-local>——Chromium 会静默丢弃这条无效规则。
    "--proxy-bypass-list=<-loopback>",
    // 纵深：Chromium 只应连 127.0.0.1 字面 IP 的 guard proxy，其余任何主机名解析一律 NOTFOUND，
    // 即便某条代码路径绕开代理也解析不出内网地址；EXCLUDE 127.0.0.1 保住代理自身的环回连接。
    "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-webrtc",
    "--disable-background-networking",
  ].join(",");
  return [
    "--session",
    AGENT_BROWSER_SESSION,
    "--profile",
    opts.profileDir,
    "--proxy",
    opts.proxyUrl,
    "--download-path",
    downloadDir,
    "--content-boundaries",
    "--args",
    launchArgs,
  ];
}

/**
 * 组装子进程 env：`AGENT_BROWSER_EXECUTABLE_PATH` 只经 env 透传。
 * @param {string | undefined} executablePath
 * @param {Record<string, string>} [baseEnv]
 * @returns {Record<string, string>}
 */
export function buildAgentBrowserEnv(executablePath, baseEnv = {}) {
  const env = { ...baseEnv };
  if (executablePath && executablePath.trim()) env.AGENT_BROWSER_EXECUTABLE_PATH = executablePath.trim();
  else delete env.AGENT_BROWSER_EXECUTABLE_PATH;
  return env;
}

/**
 * 解析 `--json` 输出：成功返回 `data`，失败抛带 CLI 原文错误的 Error；非 JSON 整段视为错误。
 * @param {string} stdout
 * @returns {unknown}
 */
export function parseAgentBrowserJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(stdout.trim() || "agent-browser 输出为空");
  }
  if (parsed && typeof parsed === "object" && "success" in parsed) {
    if (parsed.success === false) {
      throw new Error(String(parsed.error ?? "agent-browser 命令失败"));
    }
    return parsed.data;
  }
  return parsed;
}

/**
 * 剥除 `--content-boundaries` 包裹标记：任何含本次 nonce 的行都视作边界行删除。
 * @param {unknown} text
 * @param {string} [nonce]
 * @returns {string}
 */
function stripBoundaryMarkers(text, nonce) {
  if (typeof text !== "string") return "";
  if (!nonce) return text;
  return text
    .split("\n")
    .filter((line) => !line.includes(nonce))
    .join("\n");
}

/** @param {unknown} v */
function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @param {number} min @param {number} max @param {number} fallback */
function clampInteger(v, min, max, fallback) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

/** @param {string} text */
function truncate(text) {
  if (text.length <= MAX_CAPTURE_BYTES) return { text, truncated: false };
  return { text: text.slice(0, MAX_CAPTURE_BYTES - TRUNCATE_SUFFIX.length) + TRUNCATE_SUFFIX, truncated: true };
}

/**
 * 清理 daemon 被 SIGKILL 后残留的 profile 单例锁（否则 Chrome 以 exit 21 拒绝启动）。
 * 递归覆盖子目录（兼容历史多人格目录）；用 lstat 识别悬空软链（existsSync 对其返回 false 会漏删）。
 * @param {string} rootDir
 * @returns {number} 删除的文件数
 */
export function cleanupProfileSingletonLocks(rootDir) {
  let removed = 0;
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (SINGLETON_FILES.includes(entry.name)) {
        try {
          lstatSync(p);
          rmSync(p, { force: true });
          removed++;
        } catch {
          // 不存在
        }
        continue;
      }
      // 只下钻一层 profile 子目录（Default 等 Chrome 内部目录无需遍历）
      if (depth < 1 && entry.isDirectory()) walk(p, depth + 1);
    }
  };
  walk(rootDir, 0);
  return removed;
}

/**
 * @param {{
 *   profileDir: string;
 *   proxyUrl: string;
 *   downloadDir?: string;
 *   stateFilePath?: string | null;
 *   executablePath?: string;
 *   execCli?: CliExecutor;
 * }} opts
 */
export function createAgentBrowserRunner(opts) {
  const baseArgs = buildAgentBrowserArgs(opts);
  const env = buildAgentBrowserEnv(opts.executablePath, process.env);
  const execCli = opts.execCli ?? defaultExecCli;
  const stateFilePath = opts.stateFilePath ?? null;

  let currentRunId = null;
  let sessionAlive = false;
  /** 本次动作期间是否有 CLI 本身失败（非零退出 / 超时 / 输出不可解析）；与抛出类型无关，避免 fail-open 漏判 daemon 已死 */
  let cliFailedInAction = false;
  /** @type {Promise<void> | null} */
  let closePromise = null;
  /** @type {{ runId: string; aborted: boolean } | null} */
  let inFlight = null;

  /** @param {string} stdout */
  function parseNonce(stdout) {
    try {
      const parsed = JSON.parse(stdout);
      return typeof parsed?._boundary?.nonce === "string" ? parsed._boundary.nonce : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * @param {string[]} command
   * @param {{ signal?: AbortSignal }} [extra]
   */
  async function cli(command, extra = {}) {
    const args = [...baseArgs, "--json", ...command];
    let raw;
    try {
      raw = await execCli("agent-browser", args, {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
        ...(extra.signal ? { signal: extra.signal } : {}),
        env,
      });
    } catch (err) {
      // CLI 进程本身失败（非零退出 / 超时 / 无法拉起）：可能意味着 daemon 已死
      cliFailedInAction = true;
      throw err;
    }
    const { stdout, stderr } = raw;
    let data;
    try {
      data = parseAgentBrowserJson(stdout);
    } catch (err) {
      cliFailedInAction = true;
      if (stderr && stderr.trim()) err.message = `${err.message} | ${stderr.trim().slice(0, 500)}`;
      throw err;
    }
    return { data, nonce: parseNonce(stdout) };
  }

  /**
   * 关闭当前 daemon：close 5s 硬超时 → `pkill -KILL` 兜底。并发调用串行合并。
   * @returns {Promise<void>}
   */
  function closeSession() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      try {
        await execCli("agent-browser", [...baseArgs, "--json", "close"], {
          timeout: CLOSE_TIMEOUT_MS,
          maxBuffer: CLI_MAX_BUFFER_BYTES,
          env,
        });
      } catch {
        for (const name of ["agent-browser", "chromium", "chrome"]) {
          try {
            await execCli("pkill", ["-KILL", "-x", name], { timeout: CLOSE_TIMEOUT_MS, maxBuffer: 1024 * 1024, env });
          } catch {
            // 进程名不存在时 pkill 返回 1，忽略
          }
        }
      } finally {
        sessionAlive = false;
        closePromise = null;
      }
    })();
    return closePromise;
  }

  /**
   * 保证当前 daemon 属于 `runId` 且已加载登录态。
   * @param {string} runId
   */
  async function ensureSession(runId) {
    if (runId !== currentRunId) {
      // 进程内从未有过 daemon（容器刚启动）时无物可关，直接进入首次启动流程
      if (currentRunId !== null) await closeSession();
      currentRunId = runId;
    }
    if (!sessionAlive) {
      cleanupProfileSingletonLocks(opts.profileDir);
      if (stateFilePath && existsSync(stateFilePath)) {
        // 0.45.1 真实语法是 `state load <path>`（`state --help`：`load <path>  Load state from file`）；
        // 顺序写反会得到 `Unknown subcommand: <path>` exit 1，每次会话启动必挂（2026-12-15 真实容器 E2E 实测）。
        await cli(["state", "load", stateFilePath]);
      }
      sessionAlive = true;
    }
  }

  /** @param {string} url @param {string} what */
  function assertPublicHttpUrl(url, what) {
    const check = validateBrowserUrl(url);
    if (!check.ok) throw new Error(`${what} 被拒绝：${check.reason ?? "非法 URL"}（${url}）`);
    return check;
  }

  /** @param {unknown} params @param {string} key @param {string} what */
  function requireString(params, key, what) {
    const v = params?.[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`${what} 缺少 ${key}`);
    return v.trim();
  }

  /** @param {unknown} params */
  function requireKey(params) {
    const key = params.key;
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new Error("type 需要合法 key");
    return key;
  }

  /**
   * 交互动作收尾：复核 finalUrl → 取 title → 取交互式快照（刷新 ref）。
   * @param {string | undefined} hintUrl
   * @param {AbortSignal} [signal]
   */
  async function finishInteractive(hintUrl, signal) {
    const { data: u } = await cli(["get", "url"], { signal });
    const finalUrl = typeof u?.url === "string" && u.url ? u.url : hintUrl ?? "";
    assertPublicHttpUrl(finalUrl, "finalUrl");
    const { data: t } = await cli(["get", "title"], { signal });
    const { data: s, nonce } = await cli(["snapshot", "-i", "-c"], { signal });
    const { text, truncated } = truncate(stripBoundaryMarkers(s?.snapshot, nonce));
    return {
      ok: true,
      finalUrl,
      title: typeof t?.title === "string" ? t.title : "",
      contentKind: "snapshot",
      content: text,
      truncated,
    };
  }

  /**
   * `tab list` → 统一 `{ index, tabId, url, title, active }`，仅保留 page 类型。
   * @param {unknown} data
   */
  function normalizeTabs(data) {
    if (!isPlainObject(data) || !Array.isArray(data.tabs)) return [];
    return data.tabs
      .filter(
        (t) =>
          isPlainObject(t) &&
          (t.type === undefined || t.type === "page") &&
          typeof t.tabId === "string" &&
          TAB_ID_PATTERN.test(t.tabId),
      )
      .map((t, index) => ({
        index,
        tabId: t.tabId,
        url: typeof t.url === "string" ? t.url : "",
        title: typeof t.title === "string" ? t.title : "",
        active: t.active === true,
      }));
  }

  /**
   * 执行一个白名单动作。
   * @param {{ runId: string; action: string; step: number; params: Record<string, unknown>; signal?: AbortSignal }} req
   * @returns {Promise<Record<string, unknown>>}
   */
  async function executeAction(req) {
    const { runId, action, params } = req;
    const base = {
      ok: false,
      action,
      step: req.step,
      requestUrl: undefined,
      finalUrl: undefined,
      title: undefined,
      contentKind: undefined,
      content: undefined,
      truncated: false,
    };
    if (typeof runId !== "string" || !runId) return { ...base, error: "缺少 runId" };
    if (typeof action !== "string" || !ALLOWED_ACTIONS.includes(action)) {
      return { ...base, error: `不支持的浏览器动作：${String(action)}` };
    }
    if (!isPlainObject(params)) return { ...base, error: "params 必须是对象" };

    const signal = req.signal;
    /** @type {string | undefined} */
    let ref;
    /** @type {string | undefined} */
    let selector;
    /** @type {string | undefined} */
    let text;
    /** @type {string | undefined} */
    let key;

    // 请求前校验（不触碰 CLI）。这类拒绝不代表 daemon 已死，绝不能置 sessionAlive=false：
    // 否则下一动作会重跑 `state load`，而 0.45.1 的 `state load` 为注入 origins[].localStorage 会把活动标签页
    // 导航到登录站 origin 根路径，直接冲掉当前页（ref 失效、表单内容丢失）——2026-12-15 真实容器 E2E 实测。
    // 位置参数（selector / text / key）的防注入校验也必须落在这一段：agent-browser 的 try_parse_flags / clean_args
    // 会从 argv 任意位置剥离全局 flag，以 - 开头的位置参数会覆盖 --proxy 等安全参数（见 assertSafePositional）。
    try {
      if (action === "navigate") assertPublicHttpUrl(requireString(params, "url", "navigate"), "navigate url");
      if (action === "read" && params.url !== undefined) throw new Error("read 只读取当前活动标签页，不接受 url 参数");
      ref = normalizeRef(params.ref);
      if (action === "click" && ref === undefined && typeof params.selector !== "string") {
        throw new Error("click 需要 ref 或 selector");
      }
      if (action === "type" && params.text === undefined && params.key === undefined) {
        throw new Error("type 需要 text 或 key");
      }
      if (action === "type" && params.text !== undefined && ref === undefined && typeof params.selector !== "string") {
        throw new Error("type 需要 ref 或 selector");
      }
      if (action === "type" && params.key !== undefined && (typeof params.key !== "string" || !KEY_PATTERN.test(params.key))) {
        throw new Error("type 需要合法 key");
      }
      if (action === "type" && params.key !== undefined) key = assertSafePositional(requireKey(params), "key");
      if (action === "wait") {
        if (typeof params.selector === "string" && params.selector.trim()) {
          selector = assertSafePositional(params.selector, "selector").trim();
        }
      } else if (action === "click" || (action === "type" && params.text !== undefined)) {
        selector = ref ?? assertSafePositional(params.selector, "selector").trim();
        if (action === "type") text = assertSafePositional(params.text, "text", { kind: "text" });
      }
      if (action === "switch_tab" && (!Number.isInteger(params.index) || /** @type {number} */ (params.index) < 0)) {
        throw new Error("switch_tab 需要非负整数 index");
      }
      if (action === "wait" && params.load !== undefined && !LOAD_STATES.has(String(params.load))) {
        throw new Error(`wait load 非法：${String(params.load)}`);
      }
      if (action === "screenshot") {
        if (params.full !== undefined && typeof params.full !== "boolean") {
          throw new Error("screenshot full 必须是布尔值");
        }
        if (params.selector !== undefined && ref === undefined) {
          selector = assertSafePositional(params.selector, "selector").trim();
        }
        const hasTarget = ref !== undefined || Boolean(selector);
        if (params.full === true && hasTarget) {
          throw new Error("screenshot 的 full 与 ref/selector 互斥");
        }
        if (ref !== undefined) {
          selector = ref;
        }
      }
    } catch (err) {
      return { ...base, error: (err instanceof Error ? err.message : String(err)).slice(0, 1000) };
    }

    try {
      cliFailedInAction = false;
      await ensureSession(runId);
      inFlight = { runId, aborted: false };

      if (action === "navigate") {
        const url = requireString(params, "url", "navigate");
        const nav = await cli(["open", url], { signal });
        const result = await finishInteractive(nav.data?.url ?? url, signal);
        return { ...result, action, step: req.step, requestUrl: url };
      }
      if (action === "click") {
        await cli(["click", selector], { signal });
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "type") {
        if (text === undefined) {
          await cli(["press", key], { signal });
        } else {
          // text 恒置于 `--` 之后（纵深）：0.45.1 的 try_parse_flags / clean_args 均在首个 `--` 停止扫描，
          // fill 解析器把其后全部 token 当字面文本。前导 `-` 的文本已在上方显式拒绝，两者叠加。
          await cli(["fill", selector, "--", text], { signal });
          if (params.submit === true) await cli(["press", "Enter"], { signal });
          else if (key !== undefined) await cli(["press", key], { signal });
        }
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "scroll") {
        const direction = params.direction === "up" ? "up" : "down";
        const amount = clampInteger(params.amount, 50, 3000, 600);
        await cli(["scroll", direction, String(amount)], { signal });
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "wait") {
        if (selector) {
          await cli(["wait", selector, "--timeout", String(clampInteger(params.ms, 100, 20_000, 25_000))], { signal });
        } else if (params.ms !== undefined) {
          await cli(["wait", String(clampInteger(params.ms, 0, 20_000, 0))], { signal });
        } else {
          const state = params.load === undefined ? "load" : String(params.load);
          await cli(["wait", "--load", state], { signal });
        }
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "tabs") {
        const listed = await cli(["tab", "list"], { signal });
        const tabs = normalizeTabs(listed.data);
        const active = tabs.find((t) => t.active) ?? tabs[0];
        if (active) assertPublicHttpUrl(active.url, "活动标签页 URL");
        return { ok: true, action, step: req.step, finalUrl: active?.url ?? "", title: active?.title ?? "", tabs };
      }
      if (action === "switch_tab") {
        const listed = await cli(["tab", "list"], { signal });
        const tabs = normalizeTabs(listed.data);
        const target = tabs[/** @type {number} */ (params.index)];
        if (!target) throw new Error(`switch_tab index 越界：${String(params.index)}（共 ${tabs.length} 个标签页）`);
        await cli(["tab", target.tabId], { signal });
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "snapshot") {
        return { ...(await finishInteractive(undefined, signal)), action, step: req.step };
      }
      if (action === "read") {
        const read = await cli(["read"], { signal });
        const finalUrl = typeof read.data?.finalUrl === "string" ? read.data.finalUrl : read.data?.url;
        if (typeof finalUrl !== "string" || !finalUrl) throw new Error("read 未返回 finalUrl");
        assertPublicHttpUrl(finalUrl, "read finalUrl");
        const { data: t } = await cli(["get", "title"], { signal });
        const { text, truncated } = truncate(stripBoundaryMarkers(read.data?.content, read.nonce));
        return {
          ok: true,
          action,
          step: req.step,
          finalUrl,
          title: typeof t?.title === "string" ? t.title : "",
          contentKind: "markdown",
          content: text,
          truncated,
        };
      }
      if (action === "screenshot") {
        const { data: beforeUrlData } = await cli(["get", "url"], { signal });
        const beforeUrl = typeof beforeUrlData?.url === "string" ? beforeUrlData.url : "";
        assertPublicHttpUrl(beforeUrl, "screenshot url");

        const shotDir = mkdtempSync(join(tmpdir(), "ab-shot-"));
        const outPath = join(shotDir, "shot.png");
        try {
          const shotArgs = ["screenshot"];
          if (params.full === true) shotArgs.push("--full");
          else if (selector) shotArgs.push(selector);
          shotArgs.push(outPath);

          await cli(shotArgs, { signal });

          const { data: afterUrlData } = await cli(["get", "url"], { signal });
          const finalUrl = typeof afterUrlData?.url === "string" && afterUrlData.url ? afterUrlData.url : "";
          assertPublicHttpUrl(finalUrl, "finalUrl");

          const fd = openSync(outPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
          let pngBuf;
          try {
            const st = fstatSync(fd);
            if (!st.isFile()) {
              throw new Error("screenshot 输出不是普通文件");
            }
            if (st.size <= 0) {
              throw new Error("screenshot 输出为空");
            }
            if (st.size > MAX_SCREENSHOT_BYTES) {
              throw new Error(`screenshot 大小超限（最大 ${MAX_SCREENSHOT_BYTES} 字节）`);
            }
            const chunks = [];
            let total = 0;
            const buf = Buffer.allocUnsafe(64 * 1024);
            for (;;) {
              const n = readSync(fd, buf, 0, buf.length, null);
              if (n <= 0) break;
              total += n;
              if (total > MAX_SCREENSHOT_BYTES) {
                throw new Error(`screenshot 大小超限（最大 ${MAX_SCREENSHOT_BYTES} 字节）`);
              }
              chunks.push(Buffer.from(buf.subarray(0, n)));
            }
            pngBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
          } finally {
            closeSync(fd);
          }

          if (pngBuf.byteLength < PNG_MAGIC.byteLength || !pngBuf.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
            throw new Error("screenshot 输出不是合法 PNG 格式（魔数校验失败）");
          }

          const { data: titleData } = await cli(["get", "title"], { signal });
          return {
            ok: true,
            action,
            step: req.step,
            finalUrl,
            title: typeof titleData?.title === "string" ? titleData.title : "",
            contentKind: "screenshot",
            imageBase64: pngBuf.toString("base64"),
            imageBytes: pngBuf.byteLength,
            mimeType: "image/png",
            truncated: false,
          };
        } finally {
          try {
            rmSync(shotDir, { recursive: true, force: true });
          } catch {
            // 忽略临时目录清理错误
          }
        }
      }
      throw new Error(`不支持的浏览器动作：${action}`);
    } catch (err) {
      // 只有 CLI 本身失败（非零退出 / 超时 / 输出不可解析）才可能意味着 daemon 已死；动作后的语义复核
      //（finalUrl 被拒 / switch_tab 越界）不置 sessionAlive，否则无谓的 state load 会把当前页冲掉
      if (cliFailedInAction) sessionAlive = false;
      const message = err instanceof Error ? err.message : String(err);
      return { ...base, error: message.slice(0, 1000) };
    } finally {
      inFlight = null;
    }
  }

  return { executeAction, closeSession };
}
