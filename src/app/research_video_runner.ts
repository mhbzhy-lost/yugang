import { extractNormalizedUrls } from "../domain/egress_text_checks.ts";
import {
  type ResearchDispatchInput,
  type ResearchMode,
  VIDEO_DEFAULT_AUDIO_ENABLED,
  VIDEO_DEFAULT_AUDIO_MAX_SECONDS,
  VIDEO_DEFAULT_DAILY_BUDGET,
  VIDEO_DEFAULT_MAX_VIEWS_PER_ROUND,
  type VideoMode,
  type VideoRequestInput,
  formatVideoFailure,
  isWhitelistExemptTool,
  validateResearchDispatch,
  validateVideoRequest,
} from "../domain/research_video_policy.ts";

export const ROUND_URL_WHITELIST_MAX = 40;

export class RoundUrlWhitelist {
  private readonly maxUrls: number;
  private readonly urls: string[] = [];

  constructor(maxUrls = ROUND_URL_WHITELIST_MAX) {
    this.maxUrls = Math.max(1, Math.floor(maxUrls));
  }

  registerExplicit(rawUrl: string): boolean {
    const normalized = extractNormalizedUrls(rawUrl)[0];
    if (!normalized) return false;
    if (this.urls.includes(normalized)) return true;
    if (this.urls.length >= this.maxUrls) this.urls.shift();
    this.urls.push(normalized);
    return true;
  }

  recordFromToolOutput(toolName: string, outputText: string, mode?: string): number {
    if (isWhitelistExemptTool(toolName, mode)) return 0;
    let added = 0;
    for (const url of extractNormalizedUrls(outputText)) {
      if (!this.urls.includes(url)) {
        if (this.urls.length >= this.maxUrls) this.urls.shift();
        this.urls.push(url);
        added += 1;
      }
    }
    return added;
  }

  has(rawUrl: string): boolean {
    const normalized = extractNormalizedUrls(rawUrl)[0];
    return normalized !== undefined && this.urls.includes(normalized);
  }

  list(): readonly string[] {
    return [...this.urls];
  }

  clear(): void {
    this.urls.length = 0;
  }
}

export interface ResearchExecutionRequest {
  readonly groupId: string;
  readonly mode: ResearchMode;
  readonly task: string;
  readonly urls: readonly string[];
  readonly refs: readonly string[];
}

export interface ResearchRunnerDeps {
  readonly execute: (req: ResearchExecutionRequest) => Promise<void>;
  readonly onError?: (groupId: string, err: unknown) => void;
}

export type ResearchDispatchOutcome =
  | {
      readonly ok: true;
      readonly mode: ResearchMode;
      readonly ackText: string;
      readonly urls: readonly string[];
      readonly refs: readonly string[];
      readonly taskPromise: Promise<void>;
    }
  | { readonly ok: false; readonly reason: string };

export class ResearchRunner {
  private readonly deps: ResearchRunnerDeps;
  private readonly inFlightGroups = new Set<string>();

  constructor(deps: ResearchRunnerDeps) {
    this.deps = deps;
  }

  isGroupInFlight(groupId: string): boolean {
    return this.inFlightGroups.has(groupId);
  }

  dispatch(groupId: string, input: ResearchDispatchInput): ResearchDispatchOutcome {
    const decision = validateResearchDispatch(input, this.inFlightGroups.has(groupId));
    if (!decision.ok) return decision;

    this.inFlightGroups.add(groupId);
    const req: ResearchExecutionRequest = {
      groupId,
      mode: decision.mode,
      task: decision.task,
      urls: decision.urls,
      refs: decision.refs,
    };

    const taskPromise = (async () => {
      try {
        await this.deps.execute(req);
      } catch (err) {
        this.deps.onError?.(groupId, err);
      } finally {
        this.inFlightGroups.delete(groupId);
      }
    })();

    return {
      ok: true,
      mode: decision.mode,
      ackText: decision.ackText,
      urls: decision.urls,
      refs: decision.refs,
      taskPromise,
    };
  }
}

export interface VideoWatchParams {
  readonly bvId: string;
  readonly canonicalUrl: string;
  readonly effectiveDurationSeconds?: number;
  readonly truncated: boolean;
  readonly transcribeAudio: boolean;
  readonly audioMaxSeconds: number;
  readonly signal?: AbortSignal;
}

export interface VideoCardParams {
  readonly bvId: string;
  readonly canonicalUrl: string;
  readonly withComments?: boolean;
  readonly withDanmaku?: boolean;
  readonly signal?: AbortSignal;
}

export interface VideoProviderResult {
  readonly summary: string;
  readonly rawThirdPartyText?: string;
}

export type VideoProviderFailureKind = "budget" | "rate_limited" | "open";

export class VideoProviderError extends Error {
  readonly kind: VideoProviderFailureKind;

  constructor(kind: VideoProviderFailureKind, detail: string) {
    super(detail);
    this.name = "VideoProviderError";
    this.kind = kind;
  }
}

export interface VideoProviderPort {
  watchVideo(params: VideoWatchParams): Promise<VideoProviderResult>;
  fetchCard(params: VideoCardParams): Promise<VideoProviderResult>;
}

export interface VideoRunnerConfig {
  readonly browseMaxViewsPerRound?: number;
  readonly dailyBudget?: number;
  readonly asrEnabled?: boolean;
  readonly audioEnabled?: boolean;
  readonly audioMaxSeconds?: number;
}

export interface VideoRunnerDeps {
  readonly provider: VideoProviderPort;
  readonly getConfig?: () => VideoRunnerConfig;
  readonly whitelist?: RoundUrlWhitelist;
}

export type VideoRunOutcome =
  | {
      readonly ok: true;
      readonly mode: VideoMode;
      readonly bvId: string;
      readonly canonicalUrl: string;
      readonly summary: string;
      readonly truncated: boolean;
      readonly transcribeAudio: boolean;
      readonly audioMaxSeconds: number;
      readonly registeredWatched: boolean;
      readonly whitelistedCanonical: boolean;
      readonly notice?: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_url"
        | "round_limit"
        | "daily_budget"
        | "rate_limited"
        | "open_failed";
      readonly reason: string;
    };

export class VideoRunner {
  private readonly deps: VideoRunnerDeps;
  private readonly whitelist: RoundUrlWhitelist;
  private viewsThisRound = 0;
  private dailyUsed = 0;
  private readonly watchedBvIds = new Set<string>();
  private rateLimitedReason: string | undefined;
  private budgetExhaustedReason: string | undefined;

  constructor(deps: VideoRunnerDeps) {
    this.deps = deps;
    this.whitelist = deps.whitelist ?? new RoundUrlWhitelist();
  }

  getWhitelist(): RoundUrlWhitelist {
    return this.whitelist;
  }

  getStats(): {
    viewsThisRound: number;
    dailyUsed: number;
    watchedBvIds: readonly string[];
  } {
    return {
      viewsThisRound: this.viewsThisRound,
      dailyUsed: this.dailyUsed,
      watchedBvIds: [...this.watchedBvIds],
    };
  }

  resetRound(): void {
    this.viewsThisRound = 0;
    this.watchedBvIds.clear();
    this.whitelist.clear();
  }

  resetDailyBudget(): void {
    this.dailyUsed = 0;
    this.budgetExhaustedReason = undefined;
    this.rateLimitedReason = undefined;
  }

  async run(input: VideoRequestInput, signal?: AbortSignal): Promise<VideoRunOutcome> {
    const cfg = this.deps.getConfig?.() ?? {};
    const decision = validateVideoRequest(input, {
      viewsThisRound: this.viewsThisRound,
      dailyUsed: this.dailyUsed,
      browseMaxViewsPerRound: cfg.browseMaxViewsPerRound ?? VIDEO_DEFAULT_MAX_VIEWS_PER_ROUND,
      dailyBudget: cfg.dailyBudget ?? VIDEO_DEFAULT_DAILY_BUDGET,
      asrEnabled: cfg.asrEnabled ?? true,
      audioEnabled: cfg.audioEnabled ?? VIDEO_DEFAULT_AUDIO_ENABLED,
      audioMaxSeconds: cfg.audioMaxSeconds ?? VIDEO_DEFAULT_AUDIO_MAX_SECONDS,
      ...(this.rateLimitedReason !== undefined
        ? { rateLimitedReason: this.rateLimitedReason }
        : {}),
      ...(this.budgetExhaustedReason !== undefined
        ? { budgetExhaustedReason: this.budgetExhaustedReason }
        : {}),
    });

    if (!decision.ok) return decision;

    try {
      if (decision.mode === "card") {
        const res = await this.deps.provider.fetchCard({
          bvId: decision.bvId,
          canonicalUrl: decision.canonicalUrl,
          ...(input.withComments !== undefined ? { withComments: input.withComments } : {}),
          ...(input.withDanmaku !== undefined ? { withDanmaku: input.withDanmaku } : {}),
          ...(signal ? { signal } : {}),
        });
        if (res.rawThirdPartyText) {
          this.whitelist.recordFromToolOutput("video", res.rawThirdPartyText, "card");
        }
        return {
          ok: true,
          mode: "card",
          bvId: decision.bvId,
          canonicalUrl: decision.canonicalUrl,
          summary: res.summary,
          truncated: false,
          transcribeAudio: false,
          audioMaxSeconds: 0,
          registeredWatched: false,
          whitelistedCanonical: false,
        };
      }

      // Synchronously reserve quota before awaiting watchVideo to prevent concurrent over-spend.
      this.viewsThisRound += 1;
      this.dailyUsed += 1;
      let res: VideoProviderResult;
      try {
        res = await this.deps.provider.watchVideo({
          bvId: decision.bvId,
          canonicalUrl: decision.canonicalUrl,
          ...(decision.effectiveDurationSeconds !== undefined
            ? { effectiveDurationSeconds: decision.effectiveDurationSeconds }
            : {}),
          truncated: decision.truncated,
          transcribeAudio: decision.transcribeAudio,
          audioMaxSeconds: decision.audioMaxSeconds,
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        this.viewsThisRound = Math.max(0, this.viewsThisRound - 1);
        this.dailyUsed = Math.max(0, this.dailyUsed - 1);
        throw err;
      }

      this.watchedBvIds.add(decision.bvId);
      const whitelistedCanonical = this.whitelist.registerExplicit(decision.canonicalUrl);
      return {
        ok: true,
        mode: "watch",
        bvId: decision.bvId,
        canonicalUrl: decision.canonicalUrl,
        summary: res.summary,
        truncated: decision.truncated,
        transcribeAudio: decision.transcribeAudio,
        audioMaxSeconds: decision.audioMaxSeconds,
        registeredWatched: true,
        whitelistedCanonical,
        ...(decision.notice !== undefined ? { notice: decision.notice } : {}),
      };
    } catch (err) {
      if (err instanceof VideoProviderError) {
        if (err.kind === "rate_limited") {
          this.rateLimitedReason = err.message;
          return {
            ok: false,
            code: "rate_limited",
            reason: formatVideoFailure("rate_limited", err.message),
          };
        }
        if (err.kind === "budget") {
          this.budgetExhaustedReason = err.message;
          return {
            ok: false,
            code: "daily_budget",
            reason: formatVideoFailure("budget", err.message),
          };
        }
        return {
          ok: false,
          code: "open_failed",
          reason: formatVideoFailure("open", decision.canonicalUrl),
        };
      }
      return {
        ok: false,
        code: "open_failed",
        reason: formatVideoFailure("open", decision.canonicalUrl),
      };
    }
  }
}
