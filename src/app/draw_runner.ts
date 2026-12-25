import {
  COMFY_MAX_OUTPUT_BYTES,
  COMFY_POLL_INTERVAL_MS,
  type CharacterCardInput,
  DRAW_MESSAGES,
  isBypassGroupAllowed,
  isDrawGroupAllowed,
  isValidComfyUiUrl,
  mergeCharacterLoras,
  parseDrawCommand,
} from "../domain/draw_policy.ts";
import {
  DRAW_REMOTE_TASK_TIMEOUT_MS,
  type DrawRemoteFailCode,
  type RemoteRefImageInput,
  classifyRemoteDrawFailure,
  detectImageFormat,
  precheckDrawRemote,
} from "../domain/draw_remote_policy.ts";
import type { DrawRemoteConfig } from "../domain/fish_config_ext.ts";
import type { Clock, Logger } from "../domain/ports.ts";
import type { ComfyUiClientPort, RemoteDrawClientPort } from "../domain/ports_ext.ts";
import { parseSessionKey } from "../domain/session_key.ts";
import { classifyLlmError, defaultSleep } from "./draw_helpers.ts";

const MAX_SUBMITTED_ROUNDS = 1000;
const remoteGroupKey = (sk: string) => parseSessionKey(sk)?.baseKey ?? sk;

export interface LocalDrawLlmPlan {
  workflow: Record<string, unknown>;
  characterCards?: readonly CharacterCardInput[];
}
export interface LocalDrawLlmPort {
  plan(req: {
    sessionKey: string;
    mode: "draw" | "draw_direct";
    prompt: string;
    pos?: string;
    neg?: string;
    images: readonly string[];
    signal?: AbortSignal;
  }): Promise<LocalDrawLlmPlan>;
  resetSession(sessionKey: string): void;
}
export interface DrawRunnerDeps {
  readonly comfyUi: ComfyUiClientPort;
  readonly localLlm?: LocalDrawLlmPort;
  readonly remoteClient: RemoteDrawClientPort;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getLocalConfig: () => {
    enabled: boolean;
    comfyUiUrl?: string;
    localLlmUrl?: string;
    drawGroups?: readonly string[];
    bypassGroups?: readonly string[];
    pollIntervalMs?: number;
    maxPolls?: number;
  };
  readonly getRemoteConfig: () => DrawRemoteConfig;
  readonly hasRemoteCredentials?: (provider: DrawRemoteConfig["provider"]) => boolean;
  readonly saveGeneratedImage?: (
    s: string,
    b: Uint8Array,
    m: string,
    src: "local" | "remote",
  ) => Promise<string>;
  readonly isShuttingDown?: () => boolean;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export interface LocalDrawCommandRequest {
  sessionKey: string;
  rawText: string;
  isMaster: boolean;
  clientId?: string;
  characterCards?: readonly CharacterCardInput[];
  signal?: AbortSignal;
}
export interface LocalDrawCommandResult {
  handled: boolean;
  ok: boolean;
  code?: string;
  reply?: string;
  ref?: string;
  promptId?: string;
  loras?: readonly { name: string; weight: number }[];
  visualTags?: readonly string[];
}
export interface DrawRemoteRequest {
  sessionKey: string;
  roundId: string;
  prompt: string;
  aspectRatio?: string;
  refs?: readonly RemoteRefImageInput[];
  onComplete?: (outcome: DrawRemoteBackgroundOutcome) => void | Promise<void>;
  signal?: AbortSignal;
}
export type DrawRemoteBackgroundOutcome =
  | {
      ok: true;
      provider: DrawRemoteConfig["provider"];
      model: string;
      ref?: string;
      bytes: Uint8Array;
      mime: string;
    }
  | {
      ok: false;
      aborted?: boolean;
      submitted: boolean;
      retryable: boolean;
      sanitizedMessage: string;
    };
export type DrawRemoteSubmitResult =
  | {
      ok: true;
      accepted: true;
      provider: DrawRemoteConfig["provider"];
      channel: string;
      model: string;
      message: string;
      taskPromise: Promise<DrawRemoteBackgroundOutcome>;
    }
  | { ok: false; code: DrawRemoteFailCode; message: string; submitted: false; locksRound: false };

export class DrawRunner {
  private localInFlight = false;
  private readonly remoteInFlightGroups = new Set<string>();
  private readonly remoteSubmittedRounds = new Set<string>();

  constructor(private readonly deps: DrawRunnerDeps) {}

  isLocalBusy(): boolean {
    return this.localInFlight;
  }

  isRemoteGroupBusy(sessionKey: string): boolean {
    return this.remoteInFlightGroups.has(remoteGroupKey(sessionKey));
  }

  async handleLocalCommand(req: LocalDrawCommandRequest): Promise<LocalDrawCommandResult> {
    const cfg = this.deps.getLocalConfig();
    const bypass = isBypassGroupAllowed(req.sessionKey, req.isMaster, cfg.bypassGroups ?? []);
    const parsed = parseDrawCommand(req.rawText, req.isMaster, bypass);
    if (parsed.kind === "none") return { handled: false, ok: false };
    if (parsed.kind === "ignored") return { handled: false, ok: false, code: parsed.reason };
    if (
      parsed.kind !== "draw_direct" &&
      parsed.kind !== "direct_usage" &&
      !isDrawGroupAllowed(req.sessionKey, req.isMaster, cfg.drawGroups ?? [])
    )
      return { handled: false, ok: false, code: "group_forbidden" };
    if (parsed.kind === "usage" || parsed.kind === "direct_usage")
      return { handled: true, ok: false, code: parsed.kind, reply: parsed.message };
    if (parsed.kind === "reset") {
      this.deps.localLlm?.resetSession(req.sessionKey);
      return { handled: true, ok: true, code: "reset", reply: parsed.message };
    }
    if (parsed.kind === "draw" && parsed.bypassRejected)
      return {
        handled: true,
        ok: false,
        code: "bypass_forbidden",
        reply: "当前群未开启 pos:/neg: 直通权限",
      };
    if (parsed.kind !== "draw" && parsed.kind !== "draw_direct")
      return { handled: false, ok: false };
    if (!cfg.enabled)
      return { handled: true, ok: false, code: "disabled", reply: DRAW_MESSAGES.disabled };
    if (!isValidComfyUiUrl(cfg.comfyUiUrl) || !cfg.localLlmUrl?.trim() || !this.deps.localLlm) {
      return { handled: true, ok: false, code: "unconfigured", reply: DRAW_MESSAGES.unconfigured };
    }
    if (this.localInFlight)
      return { handled: true, ok: false, code: "busy", reply: DRAW_MESSAGES.busy };

    this.localInFlight = true;
    try {
      let plan: LocalDrawLlmPlan;
      try {
        plan = await this.deps.localLlm.plan({
          sessionKey: req.sessionKey,
          mode: parsed.kind,
          prompt: parsed.kind === "draw" ? parsed.prompt : parsed.meta,
          images: parsed.images,
          ...(parsed.kind === "draw" && parsed.pos !== undefined ? { pos: parsed.pos } : {}),
          ...(parsed.kind === "draw" && parsed.neg !== undefined ? { neg: parsed.neg } : {}),
          ...(parsed.kind === "draw_direct" ? { pos: parsed.pos, neg: parsed.neg } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        });
      } catch (err) {
        const code = classifyLlmError(err);
        return { handled: true, ok: false, code, reply: DRAW_MESSAGES[code] };
      }

      const merged = mergeCharacterLoras(req.characterCards ?? plan.characterCards ?? []);
      if (!merged.ok) {
        return {
          handled: true,
          ok: false,
          code: "invalid_params",
          reply: merged.error ?? DRAW_MESSAGES.invalid_params,
        };
      }
      const workflow: Record<string, unknown> = {
        ...plan.workflow,
        ...(merged.loras.length > 0 ? { characterLoras: merged.loras } : {}),
        ...(merged.visualTags.length > 0 ? { characterVisualTags: merged.visualTags } : {}),
      };
      const clientId = req.clientId ?? `draw-${this.deps.clock.nowMs()}`;
      const { promptId } = await this.deps.comfyUi.submitWorkflow(workflow, clientId, req.signal);
      const pollMs = cfg.pollIntervalMs ?? COMFY_POLL_INTERVAL_MS;
      const maxPolls = cfg.maxPolls ?? 40;
      const imageBytes = this.deps.comfyUi.waitForCompletion
        ? (
            await this.deps.comfyUi.waitForCompletion(promptId, clientId, {
              maxWaitMs: Math.max(1000, pollMs * maxPolls),
              ...(req.signal ? { signal: req.signal } : {}),
            })
          ).imageBytes
        : await this.pollForImage(promptId, pollMs, maxPolls, req.signal);
      if (
        !imageBytes ||
        imageBytes.byteLength > COMFY_MAX_OUTPUT_BYTES ||
        detectImageFormat(imageBytes) !== "png"
      ) {
        return {
          handled: true,
          ok: false,
          code: "comfy_failed",
          reply: DRAW_MESSAGES.comfy_failed,
        };
      }
      const ref = this.deps.saveGeneratedImage
        ? await this.deps.saveGeneratedImage(req.sessionKey, imageBytes, "image/png", "local")
        : undefined;
      return {
        handled: true,
        ok: true,
        promptId,
        ...(ref !== undefined ? { ref } : {}),
        loras: merged.loras,
        visualTags: merged.visualTags,
      };
    } catch (err) {
      this.deps.logger.warn(
        `local draw failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { handled: true, ok: false, code: "comfy_failed", reply: DRAW_MESSAGES.comfy_failed };
    } finally {
      this.localInFlight = false;
    }
  }

  submitDrawRemote(req: DrawRemoteRequest): DrawRemoteSubmitResult {
    const config = this.deps.getRemoteConfig();
    const gKey = remoteGroupKey(req.sessionKey);
    const roundKey = `${gKey}#${req.roundId}`;
    const hasCredentials = this.deps.hasRemoteCredentials
      ? this.deps.hasRemoteCredentials(config.provider)
      : true;
    const precheck = precheckDrawRemote(
      {
        prompt: req.prompt,
        ...(req.aspectRatio !== undefined ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.refs !== undefined ? { refs: req.refs } : {}),
      },
      config,
      {
        shuttingDown: Boolean(this.deps.isShuttingDown?.()),
        groupInFlight: this.remoteInFlightGroups.has(gKey),
        roundSubmitted: this.remoteSubmittedRounds.has(roundKey),
        hasCredentials,
      },
    );
    if (!precheck.ok) return precheck;

    this.remoteInFlightGroups.add(gKey);
    if (this.remoteSubmittedRounds.size >= MAX_SUBMITTED_ROUNDS) {
      const oldest = this.remoteSubmittedRounds.values().next().value;
      if (oldest !== undefined) this.remoteSubmittedRounds.delete(oldest);
    }
    this.remoteSubmittedRounds.add(roundKey);
    const taskPromise = this.runRemoteBackgroundTask(req, gKey, roundKey, precheck);
    return {
      ok: true,
      accepted: true,
      provider: precheck.provider,
      channel: precheck.channel,
      model: precheck.model,
      message: precheck.message,
      taskPromise,
    };
  }

  private async runRemoteBackgroundTask(
    req: DrawRemoteRequest,
    gKey: string,
    roundKey: string,
    precheck: Extract<ReturnType<typeof precheckDrawRemote>, { ok: true }>,
  ): Promise<DrawRemoteBackgroundOutcome> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    req.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), DRAW_REMOTE_TASK_TIMEOUT_MS);
    let outcome: DrawRemoteBackgroundOutcome;
    try {
      if (!this.deps.getRemoteConfig().enabled || this.deps.isShuttingDown?.()) {
        outcome = {
          ok: false,
          aborted: true,
          submitted: false,
          retryable: false,
          sanitizedMessage: "aborted",
        };
      } else {
        const refs = precheck.refs
          .filter((r): r is RemoteRefImageInput & { bytes: Uint8Array } => r.bytes !== undefined)
          .map((r) => ({ mime: detectImageFormat(r.bytes) ?? "png", bytes: r.bytes }));
        const generated = await this.deps.remoteClient.generate({
          provider: precheck.provider,
          model: precheck.model,
          prompt: precheck.prompt,
          ...(precheck.aspectRatio !== undefined ? { aspectRatio: precheck.aspectRatio } : {}),
          ...(refs.length > 0 ? { refs } : {}),
          signal: controller.signal,
        });
        const ref = this.deps.saveGeneratedImage
          ? await this.deps.saveGeneratedImage(
              req.sessionKey,
              generated.imageBytes,
              generated.mime,
              "remote",
            )
          : undefined;
        outcome = {
          ok: true,
          provider: precheck.provider,
          model: precheck.model,
          bytes: generated.imageBytes,
          mime: generated.mime,
          ...(ref !== undefined ? { ref } : {}),
        };
      }
    } catch (err) {
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        outcome = {
          ok: false,
          aborted: true,
          submitted: false,
          retryable: false,
          sanitizedMessage: "aborted",
        };
      } else {
        const c = classifyRemoteDrawFailure(err);
        outcome = {
          ok: false,
          submitted: c.submitted,
          retryable: c.retryable,
          sanitizedMessage: c.sanitizedMessage,
        };
      }
    } finally {
      clearTimeout(timeoutId);
      req.signal?.removeEventListener("abort", onParentAbort);
      this.remoteInFlightGroups.delete(gKey);
    }
    if (!outcome.ok && !outcome.submitted) {
      this.remoteSubmittedRounds.delete(roundKey);
    }
    if (!outcome.ok && outcome.aborted) return outcome;
    await req.onComplete?.(outcome);
    return outcome;
  }

  private async pollForImage(
    promptId: string,
    intervalMs: number,
    maxPolls: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const sleep = this.deps.sleep ?? defaultSleep;
    for (let i = 0; i < maxPolls; i++) {
      const status = await this.deps.comfyUi.pollHistory(promptId, signal);
      if (status.error) throw new Error(status.error);
      if (status.done) return status.imageBytes;
      if (i < maxPolls - 1 && intervalMs > 0) await sleep(intervalMs, signal);
    }
    throw new Error("comfy_poll_timeout");
  }
}
