export const ONEBOT_CONNECT_TIMEOUT_MS = 15_000;
export const ONEBOT_HEARTBEAT_IDLE_MS = 90_000;
export const ONEBOT_HEARTBEAT_CHECK_MS = 30_000;
export const ONEBOT_PROBE_TIMEOUT_MS = 10_000;
export const ONEBOT_ACTION_TIMEOUT_MS = 20_000;

export type OneBotNoticeKind = "friend_recall" | "group_upload" | "poke" | "other";

export type OneBotFrame =
  | { kind: "invalid"; reason: string }
  | {
      kind: "action_response";
      echo: string;
      retcode?: number;
      data?: unknown;
      raw: Record<string, unknown>;
    }
  | {
      kind: "meta_event";
      selfId?: string;
      metaEventType?: string;
      raw: Record<string, unknown>;
    }
  | { kind: "notice"; noticeKind: OneBotNoticeKind; raw: Record<string, unknown> }
  | { kind: "message"; raw: Record<string, unknown> }
  | { kind: "unknown"; raw: Record<string, unknown> };

export function buildOneBotWsUrl(baseUrl: string, token: string): string {
  if (token.length === 0) return baseUrl;
  const separator = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${separator}access_token=${encodeURIComponent(token)}`;
}

export function computeReconnectDelayMs(attempt: number, rand01: number): number {
  const n = Math.max(0, Math.floor(attempt));
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(n, 10));
  const jitterWindow = Math.min(1_000, Math.max(200, 0.2 * base));
  const clamped = Number.isFinite(rand01) ? Math.min(Math.max(rand01, 0), 0.999999) : 0;
  const jitter = Math.floor(clamped * jitterWindow);
  return base + jitter;
}

export function formatOneBotEcho(seq: number): string {
  return `yg${seq}`;
}

export function interpretActionResponse(resp: {
  retcode?: unknown;
  status?: unknown;
  wording?: unknown;
  message?: unknown;
}): { ok: true } | { ok: false; error: string } {
  if (resp.retcode !== null && resp.retcode !== undefined && resp.retcode !== 0) {
    return { ok: false, error: `OneBot 返回 ${String(resp.retcode)}` };
  }
  return { ok: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function classifyNotice(raw: Record<string, unknown>): OneBotNoticeKind {
  if (raw.notice_type === "friend_recall") return "friend_recall";
  if (raw.notice_type === "group_upload") return "group_upload";
  if (raw.notice_type === "poke" || (raw.notice_type === "notify" && raw.sub_type === "poke")) {
    return "poke";
  }
  return "other";
}

export function classifyOneBotFrame(rawJson: string): OneBotFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      kind: "invalid",
      reason: err instanceof Error ? err.message : "invalid json",
    };
  }
  if (!isRecord(parsed)) {
    return { kind: "invalid", reason: "frame must be a JSON object" };
  }

  if (typeof parsed.echo === "string" && parsed.echo.length > 0) {
    const retcode = typeof parsed.retcode === "number" ? parsed.retcode : undefined;
    return {
      kind: "action_response",
      echo: parsed.echo,
      ...(retcode !== undefined ? { retcode } : {}),
      ...("data" in parsed ? { data: parsed.data } : {}),
      raw: parsed,
    };
  }

  if (parsed.post_type === "meta_event") {
    const selfId = stringifyId(parsed.self_id);
    const metaEventType =
      typeof parsed.meta_event_type === "string" ? parsed.meta_event_type : undefined;
    return {
      kind: "meta_event",
      ...(selfId !== undefined ? { selfId } : {}),
      ...(metaEventType !== undefined ? { metaEventType } : {}),
      raw: parsed,
    };
  }

  if (parsed.post_type === "notice") {
    return { kind: "notice", noticeKind: classifyNotice(parsed), raw: parsed };
  }

  if (parsed.post_type === "message") {
    return { kind: "message", raw: parsed };
  }

  return { kind: "unknown", raw: parsed };
}
