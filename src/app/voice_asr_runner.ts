import type { VoicePersonaConfig } from "../domain/fish_config_ext.ts";
import type { Clock, Logger } from "../domain/ports.ts";
import type { AsrClientPort, TtsClientPort } from "../domain/ports_ext.ts";
import {
  ASR_FALLBACK_PLACEHOLDER,
  ASR_TEXT_MAX_CHARS_DEFAULT,
  type AsrScope,
  SAY_VOICE_MAX_AUDIO_BYTES,
  VOICE_SYNTH_FAILED_REPLY,
  checkAsrConcurrency,
  checkAsrDuration,
  checkAsrPayloadSize,
  evaluateAsrGate,
  formatAsrResult,
  getAsrSegmentQuota,
  isForbiddenLocalRecordPath,
  planAsrFetchFormats,
  validateInboundSandboxRelPath,
  validateSayVoice,
} from "../domain/voice_asr_policy.ts";

export interface InboundVoiceItem {
  readonly recordId: string;
  readonly durationSeconds: number;
  readonly scope: AsrScope;
  readonly inlineBytes?: number;
}

export interface AsrRecordFetchResult {
  readonly bytes: Uint8Array;
  readonly filePath?: string;
}

export interface VoiceAsrRunnerDeps {
  readonly asrClient?: AsrClientPort;
  readonly ttsClient?: TtsClientPort;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getAsrConfig: () => {
    enabled: boolean;
    hasModel: boolean;
    hasCreds: boolean;
    maxSeconds?: number;
    maxChars?: number;
  };
  readonly getRecord?: (
    recordId: string,
    format: "wav" | "mp3",
    timeoutMs: number,
  ) => Promise<AsrRecordFetchResult>;
}

export interface InboundAsrOutcome {
  readonly ok: boolean;
  readonly text: string;
  readonly degraded: boolean;
  readonly reason?: string;
  readonly usedFormat?: "wav" | "mp3";
}

export interface SayVoiceRunInput {
  readonly sessionKey: string;
  readonly text: string;
  readonly hasImageOrMeme?: boolean;
  readonly platformSupportsVoice: boolean;
  readonly voiceConfig: VoicePersonaConfig | null | undefined;
  readonly relPath: string;
  readonly saveAudio: (relPath: string, audio: Uint8Array) => Promise<void>;
  readonly deleteAudio: (relPath: string) => Promise<void>;
  readonly enqueueVoice: (payload: {
    sessionKey: string;
    relPath: string;
    mime: string;
    text: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  readonly signal?: AbortSignal;
}

export interface SayVoiceRunOutcome {
  readonly ok: boolean;
  readonly consumeQuota: boolean;
  readonly relPath?: string;
  readonly cleanedUp?: boolean;
  readonly error?: string;
}

export class VoiceAsrRunner {
  private activeAsr = 0;

  constructor(private readonly deps: VoiceAsrRunnerDeps) {}

  async transcribeInboundVoice(item: InboundVoiceItem): Promise<InboundAsrOutcome> {
    const cfg = this.deps.getAsrConfig();
    const gate = evaluateAsrGate({
      enabled: cfg.enabled,
      hasModel: cfg.hasModel,
      hasCreds: cfg.hasCreds,
      ...(cfg.maxSeconds !== undefined ? { maxSeconds: cfg.maxSeconds } : {}),
    });
    if (!gate.allowed) {
      return {
        ok: false,
        text: ASR_FALLBACK_PLACEHOLDER,
        degraded: true,
        reason: gate.reason,
      };
    }

    const dur = checkAsrDuration(item.durationSeconds, gate.maxSeconds);
    if (!dur.ok) {
      return {
        ok: false,
        text: ASR_FALLBACK_PLACEHOLDER,
        degraded: true,
        reason: dur.reason,
      };
    }

    if (!checkAsrConcurrency(this.activeAsr)) {
      return {
        ok: false,
        text: ASR_FALLBACK_PLACEHOLDER,
        degraded: true,
        reason: "concurrency_limit",
      };
    }

    if (!this.deps.getRecord || !this.deps.asrClient) {
      return {
        ok: false,
        text: ASR_FALLBACK_PLACEHOLDER,
        degraded: true,
        reason: "missing_client",
      };
    }

    this.activeAsr += 1;
    const startMs = this.deps.clock.nowMs();
    const failedFormats: ("wav" | "mp3")[] = [];

    try {
      while (true) {
        const elapsed = this.deps.clock.nowMs() - startMs;
        const step = planAsrFetchFormats(elapsed, failedFormats);
        if (!step) {
          return {
            ok: false,
            text: ASR_FALLBACK_PLACEHOLDER,
            degraded: true,
            reason: failedFormats.length > 0 ? "fetch_failed" : "budget_exhausted",
          };
        }

        let fetched: AsrRecordFetchResult;
        try {
          fetched = await this.deps.getRecord(item.recordId, step.format, step.timeoutMs);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.logger.warn(`asr get_record(${step.format}) failed: ${msg}`);
          failedFormats.push(step.format);
          continue;
        }

        if (fetched.filePath && isForbiddenLocalRecordPath(fetched.filePath)) {
          this.deps.logger.warn(`asr rejected forbidden local path: ${fetched.filePath}`);
          return {
            ok: false,
            text: ASR_FALLBACK_PLACEHOLDER,
            degraded: true,
            reason: "forbidden_local_path",
          };
        }

        const sizeCheck = checkAsrPayloadSize(fetched.bytes.byteLength, item.inlineBytes);
        if (!sizeCheck.ok) {
          return {
            ok: false,
            text: ASR_FALLBACK_PLACEHOLDER,
            degraded: true,
            reason: sizeCheck.reason,
          };
        }

        const remainingBeforeAsr = 15_000 - (this.deps.clock.nowMs() - startMs);
        if (remainingBeforeAsr <= 0) {
          return {
            ok: false,
            text: ASR_FALLBACK_PLACEHOLDER,
            degraded: true,
            reason: "budget_exhausted",
          };
        }

        try {
          const transcript = await this.deps.asrClient.transcribe(fetched.bytes, step.format, {
            maxSeconds: gate.maxSeconds,
            timeoutMs: remainingBeforeAsr,
          });
          const formatted = formatAsrResult(
            transcript,
            item.scope,
            cfg.maxChars ?? ASR_TEXT_MAX_CHARS_DEFAULT,
          );
          if (formatted === ASR_FALLBACK_PLACEHOLDER) {
            return {
              ok: false,
              text: ASR_FALLBACK_PLACEHOLDER,
              degraded: true,
              reason: "empty_transcript",
              usedFormat: step.format,
            };
          }
          return { ok: true, text: formatted, degraded: false, usedFormat: step.format };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.logger.warn(`asr transcribe(${step.format}) failed: ${msg}`);
          failedFormats.push(step.format);
        }
      }
    } finally {
      this.activeAsr = Math.max(0, this.activeAsr - 1);
    }
  }

  async transcribeVoiceBatch(
    items: readonly InboundVoiceItem[],
    scope: AsrScope,
  ): Promise<InboundAsrOutcome[]> {
    const quota = getAsrSegmentQuota(scope);
    const results: InboundAsrOutcome[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      if (i >= quota) {
        results.push({
          ok: false,
          text: ASR_FALLBACK_PLACEHOLDER,
          degraded: true,
          reason: "quota_exceeded",
        });
        continue;
      }
      results.push(await this.transcribeInboundVoice({ ...item, scope }));
    }
    return results;
  }

  async runSayVoice(input: SayVoiceRunInput): Promise<SayVoiceRunOutcome> {
    const validation = validateSayVoice(
      {
        text: input.text,
        ...(input.hasImageOrMeme !== undefined ? { hasImageOrMeme: input.hasImageOrMeme } : {}),
      },
      input.voiceConfig,
      input.platformSupportsVoice,
    );
    if (!validation.ok) {
      return { ok: false, consumeQuota: false, error: validation.error };
    }

    const pathCheck = validateInboundSandboxRelPath(input.relPath);
    if (!pathCheck.ok) {
      return { ok: false, consumeQuota: false, error: pathCheck.reason };
    }

    if (!this.deps.ttsClient) {
      return { ok: false, consumeQuota: false, error: VOICE_SYNTH_FAILED_REPLY };
    }

    let synth: { audio: Uint8Array; mime: string };
    try {
      synth = await this.deps.ttsClient.synthesize({
        engine: validation.engine,
        text: validation.text,
        ...(validation.speed !== undefined ? { speed: validation.speed } : {}),
        ...(validation.url !== undefined ? { url: validation.url } : {}),
        ...(validation.hotFix !== undefined ? { hotFix: validation.hotFix } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn(`say_voice synthesize failed: ${msg}`);
      return { ok: false, consumeQuota: false, error: VOICE_SYNTH_FAILED_REPLY };
    }

    if (synth.audio.byteLength > SAY_VOICE_MAX_AUDIO_BYTES) {
      return { ok: false, consumeQuota: false, error: "单条语音音频超过 25 MiB 上限" };
    }

    await input.saveAudio(pathCheck.relPath, synth.audio);

    try {
      const enqueued = await input.enqueueVoice({
        sessionKey: input.sessionKey,
        relPath: pathCheck.relPath,
        mime: synth.mime,
        text: validation.text,
      });
      if (!enqueued.ok) {
        await input.deleteAudio(pathCheck.relPath);
        return {
          ok: false,
          consumeQuota: false,
          cleanedUp: true,
          error: enqueued.error ?? VOICE_SYNTH_FAILED_REPLY,
        };
      }
      return { ok: true, consumeQuota: true, relPath: pathCheck.relPath };
    } catch (err) {
      try {
        await input.deleteAudio(pathCheck.relPath);
      } catch {
        // Ignore cleanup failure when surfacing sanitized error.
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn(`say_voice enqueue failed, audio cleaned: ${msg}`);
      return { ok: false, consumeQuota: false, cleanedUp: true, error: VOICE_SYNTH_FAILED_REPLY };
    }
  }
}
