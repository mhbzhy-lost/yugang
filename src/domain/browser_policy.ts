import { validatePublicHttpUrl } from "./ssrf_guard.ts";

export const ALLOWED_BROWSER_ACTIONS = [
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
] as const;

export type BrowserActionName = (typeof ALLOWED_BROWSER_ACTIONS)[number];

export const BROWSER_WAIT_LOAD_VALUES = ["load", "domcontentloaded", "networkidle"] as const;
export type BrowserWaitLoadState = (typeof BROWSER_WAIT_LOAD_VALUES)[number];

export const BROWSER_RUN_ID_RE = /^[a-z0-9-]{8,64}$/;
export const BROWSER_MAX_TASK_CHARS = 2000;
export const BROWSER_DEFAULT_MAX_STEPS = 12;
export const BROWSER_MIN_MAX_STEPS = 1;
export const BROWSER_MAX_MAX_STEPS = 30;
export const BROWSER_DEFAULT_MAX_PER_ROUND = 2;
export const BROWSER_MIN_MAX_PER_ROUND = 1;
export const BROWSER_MAX_MAX_PER_ROUND = 5;
export const BROWSER_MAX_CAPTURE_BYTES = 512 * 1024;
export const BROWSER_MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const BROWSER_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
export const BROWSER_MAX_OBSERVATION_BYTES = 24 * 1024;
export const BROWSER_MAX_HISTORY_IMAGES = 2;
export const BROWSER_MAX_HISTORY_TEXTS = 3;
export const BROWSER_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export const BROWSER_ERROR_MESSAGES = {
  disabled: "隔离浏览器功能当前已关闭，需要先由主人开启 browserEnabled",
  unavailable: "隔离浏览器服务当前不可用（未配置侧车服务地址）",
  model_missing: "隔离浏览器子代理模型未配置或未挂载",
  invalid_task: "task 不能为空且长度不能超过 2000 字",
  invalid_url: "startUrl 必须是合法的公网 http/https 网址",
  eh_blocked:
    "startUrl 是 EH 站点，不能经普通浏览器打开：EH 画廊 / 阅读页只能由主鱼以 dispatch_research 的 mode: eh 派单；这里请改用 search 换其它来源",
  round_unavailable: "当前轮次不可用，无法执行浏览器任务",
  quota_exceeded: "这一轮浏览器调用次数已达上限，先整理已有结果吧",
  busy: "当前已有其他浏览器任务正在运行，请稍后再试",
} as const;

export type BrowserStartRejectCode = keyof typeof BROWSER_ERROR_MESSAGES;

export interface ValidatedBrowserActionRequest {
  runId: string;
  action: BrowserActionName;
  step: number;
  params: Record<string, unknown>;
}

export type BrowserActionValidationResult =
  | { ok: true; request: ValidatedBrowserActionRequest }
  | { ok: false; code: string; reason: string };

export interface BrowserTaskStartInput {
  task: string;
  startUrl?: string;
}

export interface BrowserTaskStartConfig {
  enabled: boolean;
  configured: boolean;
  modelAvailable: boolean;
  maxSteps?: number;
  maxPerRound?: number;
}

export interface BrowserTaskStartState {
  roundActive: boolean;
  roundCalls: number;
  inFlight: boolean;
}

export type BrowserTaskStartDecision =
  | { allowed: true; maxSteps: number; maxPerRound: number }
  | { allowed: false; code: BrowserStartRejectCode; reply: string };

export interface BrowserHistoryItem {
  step: number;
  action: BrowserActionName;
  text?: string;
  image?: string;
  textOmitted?: boolean;
  imageOmitted?: boolean;
}

export interface TruncatedObservation {
  text: string;
  truncated: boolean;
  bytes: number;
}

const ACTION_SET = new Set<string>(ALLOWED_BROWSER_ACTIONS);
const WAIT_LOAD_SET = new Set<string>(BROWSER_WAIT_LOAD_VALUES);
const EH_HOSTS = ["e-hentai.org", "exhentai.org"] as const;
const TEXT_ENCODER = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function isEhSiteUrl(rawUrl: string): boolean {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return false;
  }
  return EH_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

export function validateBrowserActionRequest(req: unknown): BrowserActionValidationResult {
  if (!isPlainObject(req)) {
    return { ok: false, code: "invalid_request", reason: "请求体必须是 JSON 对象" };
  }
  const { runId, action, step, params } = req;
  if (typeof runId !== "string" || !BROWSER_RUN_ID_RE.test(runId)) {
    return { ok: false, code: "invalid_run_id", reason: "runId 须匹配 ^[a-z0-9-]{8,64}$" };
  }
  if (typeof action !== "string" || !ACTION_SET.has(action)) {
    return { ok: false, code: "unknown_action", reason: `不支持的浏览器动作：${String(action)}` };
  }
  if (typeof step !== "number" || !Number.isInteger(step) || step < 0) {
    return { ok: false, code: "invalid_step", reason: "step 必须为非负整数" };
  }
  if (params !== undefined && !isPlainObject(params)) {
    return { ok: false, code: "invalid_params", reason: "params 必须是对象" };
  }
  const normalizedParams = params ? { ...params } : {};
  const actionName = action as BrowserActionName;

  if (actionName === "read" && Object.hasOwn(normalizedParams, "url")) {
    return {
      ok: false,
      code: "read_url_forbidden",
      reason: "read 仅读取当前活动标签页，禁止携带 url 参数",
    };
  }
  if (
    (actionName === "click" || actionName === "type") &&
    !hasNonEmptyString(normalizedParams.ref) &&
    !hasNonEmptyString(normalizedParams.selector)
  ) {
    return {
      ok: false,
      code: "missing_target",
      reason: `${actionName} 动作必须提供非空 ref 或 selector`,
    };
  }
  if (actionName === "switch_tab") {
    const idx = normalizedParams.index;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
      return { ok: false, code: "invalid_tab_index", reason: "switch_tab 的 index 必须为非负整数" };
    }
  }
  if (actionName === "wait" && normalizedParams.load !== undefined) {
    if (typeof normalizedParams.load !== "string" || !WAIT_LOAD_SET.has(normalizedParams.load)) {
      return {
        ok: false,
        code: "invalid_wait_load",
        reason: "wait.load 仅允许 load / domcontentloaded / networkidle",
      };
    }
  }
  if (actionName === "navigate") {
    if (!hasNonEmptyString(normalizedParams.url))
      return {
        ok: false,
        code: "invalid_url",
        reason: "navigate.url 必须是合法的公网 http/https 网址",
      };
    const urlCheck = validatePublicHttpUrl(normalizedParams.url as string);
    if (!urlCheck.ok) return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
    if (isEhSiteUrl(urlCheck.url))
      return { ok: false, code: "eh_blocked", reason: BROWSER_ERROR_MESSAGES.eh_blocked };
  }

  return { ok: true, request: { runId, action: actionName, step, params: normalizedParams } };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function evaluateBrowserTaskStart(
  input: BrowserTaskStartInput,
  config: BrowserTaskStartConfig,
  state: BrowserTaskStartState,
): BrowserTaskStartDecision {
  const reject = (code: BrowserStartRejectCode): BrowserTaskStartDecision => ({
    allowed: false,
    code,
    reply: BROWSER_ERROR_MESSAGES[code],
  });

  if (!config.enabled) return reject("disabled");
  if (!config.configured) return reject("unavailable");
  if (!config.modelAvailable) return reject("model_missing");

  const task = typeof input.task === "string" ? input.task.trim() : "";
  if (task.length === 0 || task.length > BROWSER_MAX_TASK_CHARS) return reject("invalid_task");

  if (input.startUrl !== undefined && input.startUrl.trim().length > 0) {
    const check = validatePublicHttpUrl(input.startUrl);
    if (!check.ok) return reject("invalid_url");
    if (isEhSiteUrl(check.url)) return reject("eh_blocked");
  }

  if (!state.roundActive) return reject("round_unavailable");

  const maxPerRound = clampInt(
    config.maxPerRound,
    BROWSER_DEFAULT_MAX_PER_ROUND,
    BROWSER_MIN_MAX_PER_ROUND,
    BROWSER_MAX_MAX_PER_ROUND,
  );
  if (state.roundCalls >= maxPerRound) return reject("quota_exceeded");
  if (state.inFlight) return reject("busy");

  const maxSteps = clampInt(
    config.maxSteps,
    BROWSER_DEFAULT_MAX_STEPS,
    BROWSER_MIN_MAX_STEPS,
    BROWSER_MAX_MAX_STEPS,
  );
  return { allowed: true, maxSteps, maxPerRound };
}

export function applyBrowserContextWindow(
  history: readonly BrowserHistoryItem[],
  maxImages = BROWSER_MAX_HISTORY_IMAGES,
  maxTexts = BROWSER_MAX_HISTORY_TEXTS,
): BrowserHistoryItem[] {
  const keepImages = Math.max(0, Math.floor(maxImages));
  const keepTexts = Math.max(0, Math.floor(maxTexts));

  const out: BrowserHistoryItem[] = history.map((item) => ({ ...item }));
  let seenImages = 0;
  let seenTexts = 0;

  for (let i = out.length - 1; i >= 0; i -= 1) {
    const entry = out[i];
    if (!entry) continue;
    let next: BrowserHistoryItem = entry;
    if (entry.image !== undefined) {
      seenImages += 1;
      if (seenImages > keepImages) {
        const { image: _img, ...rest } = next;
        next = { ...rest, imageOmitted: true };
      }
    }
    if (entry.text !== undefined) {
      seenTexts += 1;
      if (seenTexts > keepTexts) {
        const { text: _txt, ...rest } = next;
        next = { ...rest, textOmitted: true };
      }
    }
    out[i] = next;
  }
  return out;
}

export function truncateBrowserObservation(
  text: string,
  maxBytes = BROWSER_MAX_OBSERVATION_BYTES,
): TruncatedObservation {
  const limit = Math.max(0, Math.floor(maxBytes));
  const totalBytes = TEXT_ENCODER.encode(text).byteLength;
  if (totalBytes <= limit) {
    return { text, truncated: false, bytes: totalBytes };
  }

  let accBytes = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = TEXT_ENCODER.encode(ch).byteLength;
    if (accBytes + chBytes > limit) break;
    accBytes += chBytes;
    endIndex += ch.length;
  }
  return { text: text.slice(0, endIndex), truncated: true, bytes: accBytes };
}
