import {
  type CircuitBreakerRegistry,
  buildCandidateChain,
  classifyModelError,
  modelKey,
} from "../domain/circuit_breaker.ts";
import { resolveCompactThreshold, shouldTriggerCompaction } from "../domain/compaction_policy.ts";
import {
  MAX_DEDUP_HISTORY,
  MAX_PLAGIARISM_SOURCES,
  MAX_WHITELIST_URLS,
  shouldNudgeZeroEgress,
  validateEgress,
} from "../domain/egress_policy.ts";
import { extractNormalizedUrls } from "../domain/egress_text_checks.ts";
import type { ModelRef, ModelRole, ModelsConfig } from "../domain/models_config.ts";
import { buildIdempotencyKey } from "../domain/outbox_policy.ts";
import type {
  Clock,
  Logger,
  ModelClient,
  ModelMessage,
  ModelResponse,
  ModelToolCall,
  ModelToolSpec,
  OutboxRecord,
  SessionEntry,
  SessionStore,
  TokenUsage,
} from "../domain/ports.ts";
import type { HotConfigManager } from "./config_loader.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import {
  DEFAULT_EGRESS_TOOLS,
  DEFAULT_MASTER_ONLY_TOOLS,
  EGRESS_TOOL_NAMES,
  buildHistoryMessages,
  buildRegisteredTools,
  runCompaction,
  toEgressRequest,
} from "./round_tools.ts";

export { DEFAULT_EGRESS_TOOLS, DEFAULT_MASTER_ONLY_TOOLS, EGRESS_TOOL_NAMES, buildRegisteredTools };

export interface RoundOrchestratorOptions {
  readonly modelClient: ModelClient;
  readonly breaker: CircuitBreakerRegistry;
  readonly modelsConfig: ModelsConfig;
  readonly apiKeys: Readonly<Record<string, string>>;
  readonly configManager: HotConfigManager;
  readonly sessionStore: SessionStore;
  readonly outbox: OutboxDispatcher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly publicTools?: readonly ModelToolSpec[];
  readonly masterOnlyTools?: readonly ModelToolSpec[];
  readonly cardModelRole?: ModelRole;
  readonly toolExecutor?: (
    call: ModelToolCall,
    ctx: {
      sessionKey: string;
      isMaster: boolean;
      recordToolUrl: (u: string) => void;
      markDirectSend: () => void;
    },
  ) => Promise<string>;
}
export interface RoundInput {
  readonly sessionKey: string;
  readonly chatKind: "group" | "private";
  readonly groupId?: string;
  readonly persona: string;
  readonly isMaster: boolean;
  readonly isMandatoryAtTurn: boolean;
  readonly isFreeTurn: boolean;
  readonly hasMixedNonAtInPendingWindow?: boolean;
  readonly isSilentTurn?: boolean;
  readonly userText: string;
  readonly systemPrompt?: string;
  readonly triggerMessageId?: string;
  readonly windowMessageIds?: readonly string[];
  readonly forceQuoteMessageId?: string;
  readonly groupMembers?: readonly string[] | null;
  readonly recentSent?: readonly string[];
  readonly recentSources?: readonly string[];
  readonly toolUrlsThisRound?: readonly string[];
  readonly hasDirectSendToolCall?: boolean;
  readonly forceCompact?: boolean;
}
export interface RoundResult {
  readonly utterancesSent: number;
  readonly enqueuedCount: number;
  readonly nudged: boolean;
  readonly compacted: boolean;
  readonly compactionFallback: boolean;
  readonly registeredToolNames: readonly string[];
  readonly toolErrors: readonly string[];
  readonly usedModel?: ModelRef;
  readonly usage?: TokenUsage;
}

export class RoundOrchestrator {
  private readonly opts: RoundOrchestratorOptions;
  private readonly masterToolNames: Set<string>;
  constructor(options: RoundOrchestratorOptions) {
    this.opts = options;
    this.masterToolNames = new Set(
      (options.masterOnlyTools ?? DEFAULT_MASTER_ONLY_TOOLS).map((t) => t.name),
    );
  }

  async runRound(input: RoundInput): Promise<RoundResult> {
    const tools = input.isSilentTurn
      ? []
      : buildRegisteredTools(input.isMaster, this.opts.publicTools, this.opts.masterOnlyTools);
    const existing = await this.opts.sessionStore.load(input.sessionKey);
    const messages: ModelMessage[] = buildHistoryMessages(existing?.entries ?? [], input.userText);
    const histSent = (existing?.entries ?? [])
      .filter((e) => e.role === "assistant")
      .map((e) => e.text)
      .slice(-MAX_DEDUP_HISTORY);
    const recentSent = [...histSent, ...(input.recentSent ?? [])].slice(-MAX_DEDUP_HISTORY);
    const recentSources = [...(input.recentSources ?? [])].slice(-MAX_PLAGIARISM_SOURCES);
    const toolUrls = [...(input.toolUrlsThisRound ?? [])];
    const startMs = this.opts.clock.nowMs();
    const newEntries: SessionEntry[] = [
      {
        id: input.triggerMessageId ?? `u-${startMs}`,
        role: "user",
        text: input.userText,
        timestampMs: startMs,
      },
    ];
    const quotedTargets: string[] = [];
    const toolErrors: string[] = [];
    let utterancesSent = 0;
    let enqueuedCount = 0;
    let hasDirectSend = Boolean(input.hasDirectSendToolCall);
    let nudged = false;
    let usedModel: ModelRef | undefined;
    let lastUsage: TokenUsage | undefined;
    const recordToolUrl = (url: string): void => {
      if (toolUrls.length >= MAX_WHITELIST_URLS) return;
      const norm = url.replace(/^https?:\/\//i, (s) => s.toLowerCase());
      if (!toolUrls.includes(norm)) toolUrls.push(norm);
    };
    const rejectTool = (id: string, reason: string): void => {
      toolErrors.push(reason);
      messages.push({ role: "tool", toolCallId: id, content: reason });
    };
    const runEgress = async (call: ModelToolCall): Promise<boolean> => {
      if (input.isSilentTurn) {
        rejectTool(call.id, "静默轮禁止发言");
        return true;
      }
      const dec = validateEgress(toEgressRequest(call), {
        chatKind: input.chatKind,
        freeTurn: input.isFreeTurn,
        utterancesSent,
        recentSent,
        recentSources,
        toolUrlsThisRound: toolUrls,
        quotedTargetsThisRound: quotedTargets,
        ...(input.groupMembers !== undefined ? { groupMembers: input.groupMembers } : {}),
        ...(input.windowMessageIds ? { windowMessageIds: input.windowMessageIds } : {}),
        ...(input.forceQuoteMessageId ? { forceQuoteMessageId: input.forceQuoteMessageId } : {}),
      });
      if (!dec.ok) {
        rejectTool(call.id, dec.reason);
        return true;
      }
      const nowMs = this.opts.clock.nowMs();
      const records: OutboxRecord[] = dec.bubbles.map((b, idx) => ({
        id: `${input.sessionKey}-${call.id}-${idx}-${nowMs}`,
        sessionKey: input.sessionKey,
        idempotencyKey: buildIdempotencyKey({
          kind: "utterance",
          sessionKey: input.sessionKey,
          toolCallId: call.id,
          ...(dec.bubbles.length > 1 ? { bubbleIndex: idx } : {}),
        }),
        payload: {
          kind: call.name,
          text: b.text,
          mentions: b.mentions,
          ...(b.replyTo ? { replyTo: b.replyTo } : {}),
        },
        status: "pending",
        attempts: 0,
        createdAtMs: nowMs,
      }));
      enqueuedCount += await this.opts.outbox.enqueue(records);
      await this.opts.outbox.flushSession(input.sessionKey);
      utterancesSent = dec.nextUtterancesSent;
      if (dec.attachedQuote) quotedTargets.push(dec.attachedQuote);
      for (const [idx, b] of dec.bubbles.entries()) {
        if (!b.text) continue;
        recentSent.push(b.text);
        if (recentSent.length > MAX_DEDUP_HISTORY) recentSent.shift();
        newEntries.push({
          id: `${call.id}-${idx}-${nowMs}`,
          role: "assistant",
          text: b.text,
          timestampMs: nowMs,
        });
      }
      messages.push({ role: "tool", toolCallId: call.id, content: "已发送" });
      return false;
    };
    const runModel = async (): Promise<void> => {
      for (let step = 0; step < 4; step += 1) {
        const { ref, response } = await this.invokeWithFallback(
          "main",
          "main",
          input.groupId,
          messages,
          tools,
          input.systemPrompt,
        );
        usedModel = ref;
        if (response.usage) lastUsage = response.usage;
        if (response.thinking) {
          recentSources.push(response.thinking);
          if (recentSources.length > MAX_PLAGIARISM_SOURCES) recentSources.shift();
        }
        if (response.toolCalls.length === 0) break;
        messages.push({ role: "assistant", content: response.text, toolCalls: response.toolCalls });
        let needFollowUp = false;
        for (const call of response.toolCalls) {
          if (EGRESS_TOOL_NAMES.has(call.name)) {
            if (await runEgress(call)) needFollowUp = true;
          } else if (!input.isMaster && this.masterToolNames.has(call.name)) {
            rejectTool(call.id, "权限不足，无法调用主人专属工具");
            needFollowUp = true;
          } else if (this.opts.toolExecutor) {
            const out = await this.opts.toolExecutor(call, {
              sessionKey: input.sessionKey,
              isMaster: input.isMaster,
              recordToolUrl,
              markDirectSend: () => {
                hasDirectSend = true;
              },
            });
            recentSources.push(out);
            if (recentSources.length > MAX_PLAGIARISM_SOURCES) recentSources.shift();
            for (const u of extractNormalizedUrls(out)) recordToolUrl(u);
            messages.push({ role: "tool", toolCallId: call.id, content: out });
            needFollowUp = true;
          } else {
            rejectTool(call.id, `未知工具：${call.name}`);
            needFollowUp = true;
          }
        }
        if (!needFollowUp) break;
      }
    };
    await runModel();
    if (
      shouldNudgeZeroEgress({
        isMandatoryAtTurn: input.isMandatoryAtTurn,
        utterancesSent,
        alreadyNudged: nudged,
        hasDirectSendToolCall: hasDirectSend,
        isSilentTurn: Boolean(input.isSilentTurn),
        hasMixedNonAtInPendingWindow: Boolean(input.hasMixedNonAtInPendingWindow),
      })
    ) {
      nudged = true;
      messages.push({
        role: "user",
        content: "你还没有调用发言工具回复这一条 @ 消息，请调用 say_words 等发言工具回复。",
      });
      await runModel();
    }
    const usageToSave = lastUsage ?? existing?.lastUsage;
    await this.opts.sessionStore.save({
      sessionKey: input.sessionKey,
      persona: input.persona,
      entries: [...(existing?.entries ?? []), ...newEntries],
      ...(existing?.groupName ? { groupName: existing.groupName } : {}),
      ...(existing?.members ? { members: existing.members } : {}),
      ...(existing?.profileCardJson ? { profileCardJson: existing.profileCardJson } : {}),
      ...(usageToSave ? { lastUsage: usageToSave } : {}),
    });

    let compacted = false;
    let compactionFallback = false;
    const cfg = this.opts.configManager.getConfig();
    if (
      usedModel &&
      shouldTriggerCompaction(
        lastUsage,
        resolveCompactThreshold(usedModel.provider, usedModel.model, cfg.compact),
        Boolean(input.forceCompact),
      )
    ) {
      const cmp = await this.compactSession(input.sessionKey, input.groupId, input.persona);
      compacted = cmp.compacted;
      compactionFallback = cmp.fallback;
    }
    return {
      utterancesSent,
      enqueuedCount,
      nudged,
      compacted,
      compactionFallback,
      registeredToolNames: tools.map((t) => t.name),
      toolErrors,
      ...(usedModel ? { usedModel } : {}),
      ...(lastUsage ? { usage: lastUsage } : {}),
    };
  }

  async compactSession(sessionKey: string, groupId: string | undefined, persona: string) {
    return runCompaction({
      sessionKey,
      persona,
      sessionStore: this.opts.sessionStore,
      clock: this.opts.clock,
      logger: this.opts.logger,
      callSummary: async (prompt) => {
        const out = await this.invokeWithFallback(
          this.opts.cardModelRole ?? "main",
          "compaction",
          groupId,
          [{ role: "user", content: prompt }],
          undefined,
        );
        return out.response.text;
      },
    });
  }

  private async invokeWithFallback(
    role: ModelRole,
    label: string,
    groupId: string | undefined,
    messages: readonly ModelMessage[],
    tools: readonly ModelToolSpec[] | undefined,
    system?: string,
  ): Promise<{ ref: ModelRef; response: ModelResponse }> {
    const chain = buildCandidateChain(role, groupId, this.opts.modelsConfig);
    if (chain.length === 0) throw new Error(`${label}: 缺少可用候选模型`);
    const nowMs = this.opts.clock.nowMs();
    const ordered = this.opts.breaker.orderCandidates(chain, nowMs);
    const timeoutMs = (this.opts.configManager.getConfig().toolTimeoutSeconds ?? 60) * 1000;
    const coolingFallback: ModelRef[] = [];
    let lastError: unknown;
    const tryOne = async (ref: ModelRef, next: ModelRef | undefined) => {
      const provider = this.opts.modelsConfig.providers[ref.provider];
      if (!provider) return null;
      const key = modelKey(ref);
      try {
        const response = await this.opts.modelClient.complete({
          provider: ref.provider,
          model: ref.model,
          baseUrl: provider.baseUrl,
          apiKey: this.opts.apiKeys[ref.provider] ?? "",
          api: provider.api ?? "openai-completions",
          ...(provider.proxy ? { proxy: provider.proxy } : {}),
          ...(system !== undefined ? { system } : {}),
          messages,
          ...(tools && tools.length > 0 ? { tools } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const rec = this.opts.breaker.recordSuccess(key);
        if (rec.log) this.opts.logger.info(rec.log);
        return { ref, response };
      } catch (err) {
        lastError = err;
        const info = classifyModelError(err);
        const rec = this.opts.breaker.recordFailure(key, info.kind, this.opts.clock.nowMs());
        if (rec.log) this.opts.logger.warn(rec.log);
        if (info.kind === "no_switch") throw err;
        if (next)
          this.opts.logger.warn(`[鱼缸] ${label} 降级 ${key} -> ${modelKey(next)}（${info.kind}）`);
        return null;
      }
    };
    for (let i = 0; i < ordered.length; i += 1) {
      const ref = ordered[i];
      if (!ref) continue;
      if (!this.opts.breaker.canAttempt(modelKey(ref), this.opts.clock.nowMs())) {
        coolingFallback.push(ref);
        continue;
      }
      const res = await tryOne(ref, ordered[i + 1]);
      if (res) return res;
    }
    for (let i = 0; i < coolingFallback.length; i += 1) {
      const ref = coolingFallback[i];
      if (!ref) continue;
      const res = await tryOne(ref, coolingFallback[i + 1]);
      if (res) return res;
    }
    const detail = lastError instanceof Error ? `（${lastError.message}）` : "";
    throw new Error(`${label}: 全部候选模型尝试失败${detail}`);
  }
}
