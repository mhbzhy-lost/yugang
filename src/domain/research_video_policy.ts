import { extractNormalizedUrls } from "./egress_text_checks.ts";
import { validatePublicHttpUrl } from "./ssrf_guard.ts";

export type ResearchMode = "general" | "eh";
export type VideoMode = "watch" | "card";

export const RESEARCH_TASK_MAX_GENERAL = 2000;
export const RESEARCH_TASK_MAX_EH = 1000;
export const RESEARCH_EH_MAX_REFS = 5;
export const RESEARCH_ACK_GENERAL = "已交给调研代理后台查资料，查完会把结论带回群里";
export const RESEARCH_ACK_EH = "已交给 EH 管家后台去找，找到会把结果送来";
export const RESEARCH_BUSY_TEXT = "这个群已经有一个调研任务在后台跑着，等它回来再派";
export const RESEARCH_REFS_NON_EH_TEXT =
  "附图 refs 只有 EH 模式能用（以图反查出处）：要去掉 refs，或把 mode 改为 eh";
export const RESEARCH_REFS_INVALID_TEXT =
  "refs 里的附图路径用不了：只能填本轮群友真实发过的图片（inbound/… 开头，最多 5 张），不能填 gen/、其它目录或手写路径";

export const VIDEO_DEFAULT_MAX_VIEWS_PER_ROUND = 5;
export const VIDEO_DEFAULT_DAILY_BUDGET = 60;
export const VIDEO_DEFAULT_AUDIO_ENABLED = true;
export const VIDEO_DEFAULT_AUDIO_MAX_SECONDS = 180;
export const VIDEO_AUDIO_MIN_SECONDS = 15;
export const VIDEO_AUDIO_MAX_SECONDS = 300;
export const VIDEO_MAX_DURATION_SECONDS = 30 * 60;

const EH_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:e-hentai|exhentai)\.org$/i;
const EH_START_PATH_RE = /^\/(?:g|s)\/[^/?#]+/i;
const BILI_HOST_RE = /^(?:www\.|m\.)?bilibili\.com$/i;
const BARE_BV_RE = /^(BV[0-9A-Za-z]{10})$/;
const BILI_VIDEO_PATH_RE = /^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/;
const EH_START_ERR = "EH 模式起点链接仅限 1 条 /g/... 或 /s/... 链接，或留空按关键词搜索";

export interface ResearchDispatchInput {
  readonly mode?: ResearchMode;
  readonly task: string;
  readonly urls?: readonly string[];
  readonly refs?: readonly string[];
  readonly inboundRefs?: readonly string[];
}

export type ResearchDispatchDecision =
  | {
      readonly ok: true;
      readonly mode: ResearchMode;
      readonly task: string;
      readonly urls: readonly string[];
      readonly refs: readonly string[];
      readonly ackText: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface VideoModeInput {
  readonly mode?: VideoMode;
  readonly withComments?: boolean;
  readonly withDanmaku?: boolean;
}

export interface VideoRequestInput extends VideoModeInput {
  readonly url: string;
  readonly durationSeconds?: number;
}

export interface VideoPolicyState {
  readonly viewsThisRound: number;
  readonly dailyUsed: number;
  readonly browseMaxViewsPerRound?: number;
  readonly dailyBudget?: number;
  readonly asrEnabled?: boolean;
  readonly audioEnabled?: boolean;
  readonly audioMaxSeconds?: number;
  readonly rateLimitedReason?: string;
  readonly budgetExhaustedReason?: string;
}

export type VideoRequestDecision =
  | {
      readonly ok: true;
      readonly bvId: string;
      readonly mode: VideoMode;
      readonly canonicalUrl: string;
      readonly consumesQuota: boolean;
      readonly registerWatched: boolean;
      readonly injectThirdPartyUrls: boolean;
      readonly truncated: boolean;
      readonly effectiveDurationSeconds?: number;
      readonly transcribeAudio: boolean;
      readonly audioMaxSeconds: number;
      readonly notice?: string;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_url" | "round_limit" | "daily_budget" | "rate_limited";
      readonly reason: string;
    };

function parseUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export function isEhUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl.trim());
  return parsed !== null && EH_HOST_RE.test(parsed.hostname);
}

function isValidEhStartUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl.trim());
  return (
    parsed !== null && EH_HOST_RE.test(parsed.hostname) && EH_START_PATH_RE.test(parsed.pathname)
  );
}

function isValidInboundRef(ref: string, allowedInbound: ReadonlySet<string>): boolean {
  if (!ref.startsWith("inbound/")) return false;
  const file = ref.slice("inbound/".length);
  if (!file || file.includes("/") || file.includes("\\") || file.includes("..")) return false;
  return allowedInbound.has(ref);
}

export function validateResearchDispatch(
  input: ResearchDispatchInput,
  inFlightForGroup: boolean,
): ResearchDispatchDecision {
  if (inFlightForGroup) return { ok: false, reason: RESEARCH_BUSY_TEXT };

  const urls = (input.urls ?? []).map((u) => u.trim()).filter((u) => u.length > 0);
  const refs = (input.refs ?? []).map((r) => r.trim()).filter((r) => r.length > 0);
  const task = input.task.trim();
  const len = Array.from(task).length;

  const firstEhInUrls = urls.find(isEhUrl);
  const firstEhInTask = extractNormalizedUrls(task).find(isEhUrl);
  const mode: ResearchMode =
    input.mode === undefined && firstEhInUrls !== undefined ? "eh" : (input.mode ?? "general");

  if (mode === "general") {
    const ehUrl = firstEhInUrls ?? firstEhInTask;
    if (ehUrl !== undefined) {
      return {
        ok: false,
        reason: `起始网址 ${ehUrl} 是 EH 站点，不能走普通调研：要查 EH 请把 mode 改为 eh`,
      };
    }
    if (refs.length > 0) return { ok: false, reason: RESEARCH_REFS_NON_EH_TEXT };
    if (len < 1 || len > RESEARCH_TASK_MAX_GENERAL)
      return {
        ok: false,
        reason: `调研任务描述需在 1-${RESEARCH_TASK_MAX_GENERAL} 字之间（当前 ${len} 字）`,
      };
    const safeUrls: string[] = [];
    for (const u of urls) {
      const check = validatePublicHttpUrl(u);
      if (!check.ok) return { ok: false, reason: `起始网址不合法或被 SSRF 拦截：${check.reason}` };
      safeUrls.push(check.url);
    }
    return {
      ok: true,
      mode: "general",
      task,
      urls: safeUrls,
      refs: [],
      ackText: RESEARCH_ACK_GENERAL,
    };
  }

  if (len < 1 || len > RESEARCH_TASK_MAX_EH)
    return {
      ok: false,
      reason: `EH 调研任务描述需在 1-${RESEARCH_TASK_MAX_EH} 字之间（当前 ${len} 字）`,
    };
  const allowedInbound = new Set(input.inboundRefs ?? []);
  if (refs.length > RESEARCH_EH_MAX_REFS || refs.some((r) => !isValidInboundRef(r, allowedInbound)))
    return { ok: false, reason: RESEARCH_REFS_INVALID_TEXT };
  if (urls.length > 1 || (urls.length === 1 && !isValidEhStartUrl(urls[0] ?? "")))
    return { ok: false, reason: EH_START_ERR };
  return { ok: true, mode: "eh", task, urls, refs, ackText: RESEARCH_ACK_EH };
}

export function extractBiliBvId(input: string): string | null {
  const trimmed = input.trim();
  const bareMatch = BARE_BV_RE.exec(trimmed);
  if (bareMatch?.[1]) return bareMatch[1];
  const parsed = parseUrl(trimmed);
  if (!parsed || !BILI_HOST_RE.test(parsed.hostname)) return null;
  return BILI_VIDEO_PATH_RE.exec(parsed.pathname)?.[1] ?? null;
}

export function resolveVideoMode(input: VideoModeInput): VideoMode {
  if (input.mode === "card" || input.mode === "watch") return input.mode;
  return input.withComments === true || input.withDanmaku === true ? "card" : "watch";
}

export function formatVideoFailure(
  kind: "budget" | "rate_limited" | "open",
  detail: string,
): string {
  if (kind === "budget") return `今天看视频的额度用完了：${detail}`;
  if (kind === "rate_limited") return `B 站今天限流了：${detail}`;
  return `视频没打开：${detail}`;
}

export function validateVideoRequest(
  input: VideoRequestInput,
  state: VideoPolicyState,
): VideoRequestDecision {
  const bvId = extractBiliBvId(input.url);
  if (!bvId) {
    return { ok: false, code: "invalid_url", reason: formatVideoFailure("open", input.url) };
  }
  if (state.rateLimitedReason) {
    return {
      ok: false,
      code: "rate_limited",
      reason: formatVideoFailure("rate_limited", state.rateLimitedReason),
    };
  }
  const dailyBudget = state.dailyBudget ?? VIDEO_DEFAULT_DAILY_BUDGET;
  if (state.budgetExhaustedReason) {
    return {
      ok: false,
      code: "daily_budget",
      reason: formatVideoFailure("budget", state.budgetExhaustedReason),
    };
  }
  if (state.dailyUsed >= dailyBudget) {
    return {
      ok: false,
      code: "daily_budget",
      reason: formatVideoFailure("budget", `已用 ${state.dailyUsed}/${dailyBudget}`),
    };
  }

  const mode = resolveVideoMode(input);
  const canonicalUrl = `https://www.bilibili.com/video/${bvId}`;
  if (mode === "card") {
    return {
      ok: true,
      bvId,
      mode: "card",
      canonicalUrl,
      consumesQuota: false,
      registerWatched: false,
      injectThirdPartyUrls: false,
      truncated: false,
      transcribeAudio: false,
      audioMaxSeconds: 0,
    };
  }

  const maxViews = state.browseMaxViewsPerRound ?? VIDEO_DEFAULT_MAX_VIEWS_PER_ROUND;
  if (state.viewsThisRound >= maxViews) {
    return {
      ok: false,
      code: "round_limit",
      reason: `这一轮已经看了 ${maxViews} 个视频了，先别继续刷`,
    };
  }

  const rawAudioMax = state.audioMaxSeconds ?? VIDEO_DEFAULT_AUDIO_MAX_SECONDS;
  const audioMaxSeconds = Math.min(
    VIDEO_AUDIO_MAX_SECONDS,
    Math.max(VIDEO_AUDIO_MIN_SECONDS, Math.floor(rawAudioMax)),
  );
  const transcribeAudio =
    Boolean(state.asrEnabled) && (state.audioEnabled ?? VIDEO_DEFAULT_AUDIO_ENABLED);
  const duration = input.durationSeconds;
  const truncated = duration !== undefined && duration > VIDEO_MAX_DURATION_SECONDS;
  const base = {
    ok: true as const,
    bvId,
    mode: "watch" as const,
    canonicalUrl,
    consumesQuota: true,
    registerWatched: true,
    injectThirdPartyUrls: false,
    truncated,
    transcribeAudio,
    audioMaxSeconds,
  };
  if (duration === undefined) return base;
  return truncated
    ? {
        ...base,
        effectiveDurationSeconds: VIDEO_MAX_DURATION_SECONDS,
        notice: "视频超过 30 分钟，已截断至前 30 分钟",
      }
    : { ...base, effectiveDurationSeconds: duration };
}

export function isWhitelistExemptTool(toolName: string, _mode?: string): boolean {
  return toolName === "recall_messages" || toolName === "remind" || toolName === "video";
}
