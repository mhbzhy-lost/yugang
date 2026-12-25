import {
  type CircuitBreakerRegistry,
  buildCandidateChain,
  classifyModelError,
  modelKey,
} from "../domain/circuit_breaker.ts";
import {
  type ProfileCard,
  parseAndVerifyProfileCard,
  renderCompactedPage,
  resolveCompactThreshold,
  shouldTriggerCompaction,
} from "../domain/compaction_policy.ts";
import {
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
  SessionStore,
  TokenUsage,
} from "../domain/ports.ts";
import type { HotConfigManager } from "./config_loader.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import {
  DEFAULT_EGRESS_TOOLS,
  DEFAULT_MASTER_ONLY_TOOLS,
  EGRESS_TOOL_NAMES,
  buildRegisteredTools,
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
    const messages: ModelMessage[] = [{ role: "user", content: input.userText }];
    const recentSent = [...(input.recentSent ?? [])];
    const recentSources = [...(input.recentSources ?? [])];
    const toolUrls = [...(input.toolUrlsThisRound ?? [])];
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
    const runEgress = async (call: ModelToolCall): Promise<void> => {
      if (input.isSilentTurn) return rejectTool(call.id, "静默轮禁止发言");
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
      if (!dec.ok) return rejectTool(call.id, dec.reason);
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
      for (const b of dec.bubbles) if (b.text) recentSent.push(b.text);
    };

    const runModel = async (): Promise<void> => {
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
      if (response.thinking) recentSources.push(response.thinking);
      for (const call of response.toolCalls) {
        if (EGRESS_TOOL_NAMES.has(call.name)) await runEgress(call);
        else if (!input.isMaster && this.masterToolNames.has(call.name)) {
          rejectTool(call.id, "权限不足，无法调用主人专属工具");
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
          for (const u of extractNormalizedUrls(out)) recordToolUrl(u);
          messages.push({ role: "tool", toolCallId: call.id, content: out });
        }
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
    const existing = await this.opts.sessionStore.load(sessionKey);
    const entries = existing?.entries ?? [];
    if (entries.length === 0) return { compacted: false, fallback: false, entries: 0, chars: 0 };
    const chars = entries.reduce((sum, e) => sum + e.text.length, 0);
    const startMs = entries[0]?.timestampMs ?? this.opts.clock.nowMs();
    const endMs = entries[entries.length - 1]?.timestampMs ?? startMs;
    const members = [
      ...new Set(entries.map((e) => e.sender).filter((s): s is string => Boolean(s))),
    ];
    const meta = {
      count: entries.length,
      start: this.opts.clock.formatLocal(startMs),
      end: this.opts.clock.formatLocal(endMs),
      members,
    };
    const pageTexts = entries.map((e) => e.text).filter((t) => t.trim().length > 0);
    let prevCard: ProfileCard | null = null;
    if (existing?.profileCardJson) {
      try {
        prevCard = JSON.parse(existing.profileCardJson) as ProfileCard;
      } catch {
        prevCard = null;
      }
    }
    const cardResult = await this.generateProfileCard(sessionKey, groupId, pageTexts, prevCard);
    const rendered = renderCompactedPage(cardResult.card, meta, entries);
    const resetRec = await this.opts.sessionStore.reset(sessionKey, persona);
    await this.opts.sessionStore.save({
      ...resetRec,
      ...(existing?.groupName ? { groupName: existing.groupName } : {}),
      ...(existing?.members ? { members: existing.members } : {}),
      entries: [
        {
          id: `cmp-${this.opts.clock.nowMs()}`,
          role: "system",
          text: rendered,
          timestampMs: this.opts.clock.nowMs(),
        },
      ],
      ...(cardResult.card ? { profileCardJson: JSON.stringify(cardResult.card) } : {}),
    });
    return { compacted: true, fallback: cardResult.fallback, entries: entries.length, chars };
  }

  private async generateProfileCard(
    sessionKey: string,
    groupId: string | undefined,
    pageTexts: readonly string[],
    prevCard: ProfileCard | null,
  ): Promise<{ card: ProfileCard | null; fallback: boolean }> {
    if (pageTexts.length === 0) return { card: null, fallback: true };
    const prompt = `请输出 JSON 剖面卡片：\n${pageTexts.join("\n")}`;
    let lastReason = "invalid_profile_card";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const out = await this.invokeWithFallback(
          this.opts.cardModelRole ?? "main",
          "compaction",
          groupId,
          [{ role: "user", content: prompt }],
          undefined,
        );
        const parsed = parseAndVerifyProfileCard(out.response.text, pageTexts, prevCard);
        if (parsed) return { card: parsed, fallback: false };
        lastReason = "invalid_profile_card";
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err);
      }
    }
    this.opts.logger.warn(`[鱼缸] 换页摘要失败，降级机械换页 ${sessionKey} ${lastReason}`);
    return { card: null, fallback: true };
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
    const ordered = this.opts.breaker.orderCandidates(chain, this.opts.clock.nowMs());
    let lastError: unknown;
    for (let i = 0; i < ordered.length; i += 1) {
      const ref = ordered[i];
      const provider = ref ? this.opts.modelsConfig.providers[ref.provider] : undefined;
      if (!ref || !provider) continue;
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
        });
        const rec = this.opts.breaker.recordSuccess(key);
        if (rec.log) this.opts.logger.info(rec.log);
        return { ref, response };
      } catch (err) {
        lastError = err;
        const info = classifyModelError(err);
        if (info.kind === "no_switch") throw err;
        if (info.kind === "hard_trip" || info.kind === "transient_trip") {
          const rec = this.opts.breaker.recordFailure(key, info.kind, this.opts.clock.nowMs());
          if (rec.log) this.opts.logger.warn(rec.log);
        }
        const next = ordered[i + 1];
        if (next)
          this.opts.logger.warn(`[鱼缸] ${label} 降级 ${key} -> ${modelKey(next)}（${info.kind}）`);
      }
    }
    throw new Error(
      `${label}: 全部候选模型尝试失败${lastError instanceof Error ? `（${lastError.message}）` : ""}`,
    );
  }
}
