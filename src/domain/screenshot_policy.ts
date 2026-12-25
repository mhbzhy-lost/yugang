import { parseSessionKey } from "./session_key.ts";

export type ScreenshotTheme = "light" | "dark";

export const SCREENSHOT_QQ_WIDTH_PX = 440;
export const SCREENSHOT_QQ_MAX_HEIGHT_PX = 8000;
export const SCREENSHOT_MD_WIDTH_PX = 680;
export const SCREENSHOT_MD_MAX_HEIGHT_PX = 10000;
export const SCREENSHOT_HARD_MAX_MESSAGES = 15;
export const SCREENSHOT_DEFAULT_MAX_MESSAGES = 12;
export const SCREENSHOT_DEFAULT_COUNT_NO_REPLY = 5;
export const SCREENSHOT_DEFAULT_COUNT_WITH_REPLY = 1;
export const SCREENSHOT_DEFAULT_COOLDOWN_SECONDS = 30;
export const SCREENSHOT_RETENTION_DAYS = 7;
export const RENDERER_MAX_REQUEST_BYTES = 12 * 1024 * 1024;
export const RENDERER_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const RENDERER_SERVER_TIMEOUT_MS = 18_000;
export const RENDERER_CLIENT_TIMEOUT_MS = 20_000;
export const RENDERER_MAX_QUEUE = 4;
export const SCREENSHOT_ARTIFACT_RE = /^\d{13}-[0-9a-f]{8}\.png$/;
export const SCREENSHOT_RENDERER_ERROR_CODES = [
  "screenshot_renderer_unauthorized",
  "screenshot_renderer_payload_too_large",
  "screenshot_renderer_busy",
  "screenshot_renderer_timeout",
  "screenshot_renderer_bad_request",
  "screenshot_renderer_bad_content_type",
  "screenshot_renderer_too_large",
  "screenshot_renderer_not_png",
  "screenshot_renderer_aborted",
  "screenshot_renderer_unreachable",
  "screenshot_renderer_failed",
] as const;
export type ScreenshotRendererErrorCode = (typeof SCREENSHOT_RENDERER_ERROR_CODES)[number];

export const SCREENSHOT_COMMAND_MESSAGES = {
  usage:
    "用法：/截图 [条数 1-15] [浅色|深色]（或 /screenshot）。引用回复某条消息时从那条开始截，不带条数截 1 条；不引用则截最近几条，不带条数截 5 条。",
  disabled: "消息截图功能已关闭，暂不可用。",
  unconfigured: "未配置截图渲染服务（需在 .env 配置 RENDERER_URL 与 RENDERER_TOKEN）。",
  cooldown: (seconds: number): string => `截图太频繁了，${seconds} 秒后再试。`,
  busy: "这个群的截图正在进行中，稍等一下再发。",
  failed: (code: string): string => `截图失败（${code}），稍后再试。`,
  truncated: "内容过长，截图底部已被截断。",
} as const;

export const SCREENSHOT_TOOL_MESSAGES = {
  disabled: "消息截图功能已被主人关闭，暂时用不了。",
  notGroup: "只能截当前 QQ 群的聊天记录，这里没有可截的群。",
  anchorOutOfRange: (id: string): string =>
    `anchor_message_id 只能填本轮 [m:…] 锚点里出现过的消息 id、本群近期聊天里出现过的消息 id，或本轮你刚用 recall_messages 查到的历史消息 id（${id} 不在可截范围内）；更早的对话先用 recall_messages 查清起点再截。`,
  busy: "这个群的截图正在进行中，等它发完再试。",
  cooldown: (seconds: number): string =>
    `这个群的截图刚发过，${seconds} 秒后才能再截；先用文字转述，别重复截图。`,
  failed: (code: string): string => `截图失败（${code}），稍后再试或先用文字转述。`,
  success: (count: number, ref: string): string =>
    `截图已生成（${count} 条消息）：ref=${ref}。请用 say_media 带上这个 ref 发出去。`,
  truncated: "注意：内容过长，截图底部已被截断。",
} as const;

export type ParsedScreenshotCommand =
  | { ok: true; count: number; theme?: ScreenshotTheme }
  | { ok: false; reason: "usage"; reply: string };

export interface ScreenshotPolicyConfig {
  enabled: boolean;
  configured: boolean;
  maxMessages?: number;
  cooldownSeconds?: number;
  defaultTheme?: ScreenshotTheme;
}
export interface ScreenshotRuntimeState {
  inFlight: boolean;
  lastAtMs?: number;
  nowMs: number;
}
export interface ScreenshotCommandInput {
  sessionKey: string;
  isMaster: boolean;
  allowedGroups?: ReadonlySet<string>;
  requestedCount?: number;
}
export type ScreenshotCommandDecision =
  | { allowed: true; groupId: string; count?: number; shouldRecordCooldown: boolean }
  | {
      allowed: false;
      reason: "not_group" | "group_forbidden" | "disabled" | "unconfigured" | "busy" | "cooldown";
      reply?: string;
      remainingSeconds?: number;
    };
export interface ScreenshotToolInput {
  sessionKey: string;
  isMaster: boolean;
  requestedCount?: number;
  theme?: ScreenshotTheme;
  anchorMessageId?: string;
  windowIds: ReadonlySet<string>;
  recentIds: ReadonlySet<string>;
  recalledIds: ReadonlySet<string>;
}
export type ScreenshotToolDecision =
  | {
      allowed: true;
      groupId: string;
      count: number;
      theme: ScreenshotTheme;
      anchorId?: string;
      shouldRecordCooldown: boolean;
    }
  | {
      allowed: false;
      reason:
        | "disabled"
        | "unconfigured"
        | "not_group"
        | "anchor_out_of_range"
        | "busy"
        | "cooldown";
      reply: string;
      remainingSeconds?: number;
    };

const QUOTE_AT_PREFIX_RE = /^(?:@[^\s@]+\s+)+/;
const CMD_RE = /^\/(?:截图|screenshot)(?:[ \t\r\n]+([\s\S]*))?$/i;
const COUNT_RE = /^\d+$/;
const ANCHOR_RE = /^(?:\[m:)?(\d+)\]?$/i;

function parseThemeToken(token: string): ScreenshotTheme | null {
  const lower = token.toLowerCase();
  if (token === "浅色" || lower === "light") return "light";
  if (token === "深色" || token === "暗色" || lower === "dark") return "dark";
  return null;
}

function parseCountToken(token: string): number | null {
  if (!COUNT_RE.test(token)) return null;
  const n = Number(token);
  return Number.isInteger(n) && n >= 1 && n <= SCREENSHOT_HARD_MAX_MESSAGES ? n : null;
}

export function parseScreenshotCommand(
  rawText: string,
  hasReplyAnchor: boolean,
): ParsedScreenshotCommand | null {
  const cleaned = rawText.trim().replace(QUOTE_AT_PREFIX_RE, "").trim();
  const match = CMD_RE.exec(cleaned);
  if (!match) return null;
  const defaultCount = hasReplyAnchor
    ? SCREENSHOT_DEFAULT_COUNT_WITH_REPLY
    : SCREENSHOT_DEFAULT_COUNT_NO_REPLY;
  const argsText = (match[1] ?? "").trim();
  if (argsText.length === 0) return { ok: true, count: defaultCount };
  const [first, second] = argsText.split(/\s+/);
  if (first !== undefined && second === undefined) {
    const theme = parseThemeToken(first);
    if (theme) return { ok: true, count: defaultCount, theme };
    const count = parseCountToken(first);
    if (count !== null) return { ok: true, count };
    return { ok: false, reason: "usage", reply: SCREENSHOT_COMMAND_MESSAGES.usage };
  }
  if (first !== undefined && second !== undefined && argsText.split(/\s+/).length === 2) {
    const count = parseCountToken(first);
    const theme = parseThemeToken(second);
    if (count !== null && theme !== null) return { ok: true, count, theme };
  }
  return { ok: false, reason: "usage", reply: SCREENSHOT_COMMAND_MESSAGES.usage };
}

export function normalizeAnchorMessageId(raw: string): string | null {
  const match = ANCHOR_RE.exec(raw.trim());
  return match ? (match[1] ?? null) : null;
}

export function clampScreenshotCount(
  requested: number,
  maxMessages = SCREENSHOT_DEFAULT_MAX_MESSAGES,
): number {
  const safeMax = Number.isFinite(maxMessages)
    ? Math.min(SCREENSHOT_HARD_MAX_MESSAGES, Math.max(1, Math.floor(maxMessages)))
    : SCREENSHOT_DEFAULT_MAX_MESSAGES;
  const safeReq = Number.isFinite(requested) ? Math.floor(requested) : 1;
  return Math.min(safeMax, SCREENSHOT_HARD_MAX_MESSAGES, Math.max(1, safeReq));
}

export function remainingCooldownSeconds(
  lastAtMs: number | undefined,
  cooldownSeconds: number,
  nowMs: number,
): number {
  if (lastAtMs === undefined || cooldownSeconds <= 0) return 0;
  const remainingMs = lastAtMs + cooldownSeconds * 1000 - nowMs;
  return remainingMs <= 0 ? 0 : Math.ceil(remainingMs / 1000);
}

const STATUS_ERROR_MAP: Readonly<Record<number, ScreenshotRendererErrorCode>> = {
  400: "screenshot_renderer_bad_request",
  401: "screenshot_renderer_unauthorized",
  413: "screenshot_renderer_payload_too_large",
  429: "screenshot_renderer_busy",
  504: "screenshot_renderer_timeout",
};
export function mapRendererHttpStatusToCode(status: number): ScreenshotRendererErrorCode {
  return STATUS_ERROR_MAP[status] ?? "screenshot_renderer_failed";
}
function checkCooldown(isMaster: boolean, cfg: ScreenshotPolicyConfig, st: ScreenshotRuntimeState) {
  if (isMaster) return 0;
  return remainingCooldownSeconds(st.lastAtMs, cfg.cooldownSeconds ?? 30, st.nowMs);
}
export function evaluateScreenshotCommand(
  input: ScreenshotCommandInput,
  config: ScreenshotPolicyConfig,
  state: ScreenshotRuntimeState,
): ScreenshotCommandDecision {
  const parsed = parseSessionKey(input.sessionKey);
  if (!parsed || parsed.kind !== "group") return { allowed: false, reason: "not_group" };
  if (!input.isMaster && input.allowedGroups?.size && !input.allowedGroups.has(parsed.id))
    return { allowed: false, reason: "group_forbidden" };
  if (!config.enabled)
    return { allowed: false, reason: "disabled", reply: SCREENSHOT_COMMAND_MESSAGES.disabled };
  if (!config.configured)
    return {
      allowed: false,
      reason: "unconfigured",
      reply: SCREENSHOT_COMMAND_MESSAGES.unconfigured,
    };
  if (state.inFlight)
    return { allowed: false, reason: "busy", reply: SCREENSHOT_COMMAND_MESSAGES.busy };
  const remaining = checkCooldown(input.isMaster, config, state);
  if (remaining > 0)
    return {
      allowed: false,
      reason: "cooldown",
      remainingSeconds: remaining,
      reply: SCREENSHOT_COMMAND_MESSAGES.cooldown(remaining),
    };
  return {
    allowed: true,
    groupId: parsed.id,
    shouldRecordCooldown: !input.isMaster,
    ...(input.requestedCount !== undefined
      ? { count: clampScreenshotCount(input.requestedCount, config.maxMessages) }
      : {}),
  };
}
export function evaluateScreenshotTool(
  input: ScreenshotToolInput,
  config: ScreenshotPolicyConfig,
  state: ScreenshotRuntimeState,
): ScreenshotToolDecision {
  if (!config.enabled)
    return { allowed: false, reason: "disabled", reply: SCREENSHOT_TOOL_MESSAGES.disabled };
  if (!config.configured)
    return {
      allowed: false,
      reason: "unconfigured",
      reply: SCREENSHOT_COMMAND_MESSAGES.unconfigured,
    };
  const parsed = parseSessionKey(input.sessionKey);
  if (!parsed || parsed.kind !== "group")
    return { allowed: false, reason: "not_group", reply: SCREENSHOT_TOOL_MESSAGES.notGroup };
  let anchorId: string | undefined;
  const rawAnchor = input.anchorMessageId?.trim() ?? "";
  if (rawAnchor.length > 0) {
    const id = normalizeAnchorMessageId(rawAnchor);
    if (!id || !(input.windowIds.has(id) || input.recentIds.has(id) || input.recalledIds.has(id))) {
      return {
        allowed: false,
        reason: "anchor_out_of_range",
        reply: SCREENSHOT_TOOL_MESSAGES.anchorOutOfRange(id ?? rawAnchor),
      };
    }
    anchorId = id;
  }
  if (state.inFlight)
    return { allowed: false, reason: "busy", reply: SCREENSHOT_TOOL_MESSAGES.busy };
  const remaining = checkCooldown(input.isMaster, config, state);
  if (remaining > 0)
    return {
      allowed: false,
      reason: "cooldown",
      remainingSeconds: remaining,
      reply: SCREENSHOT_TOOL_MESSAGES.cooldown(remaining),
    };
  const defCount = anchorId
    ? SCREENSHOT_DEFAULT_COUNT_WITH_REPLY
    : SCREENSHOT_DEFAULT_COUNT_NO_REPLY;
  return {
    allowed: true,
    groupId: parsed.id,
    count: clampScreenshotCount(input.requestedCount ?? defCount, config.maxMessages),
    theme: input.theme ?? config.defaultTheme ?? "light",
    shouldRecordCooldown: !input.isMaster,
    ...(anchorId !== undefined ? { anchorId } : {}),
  };
}
