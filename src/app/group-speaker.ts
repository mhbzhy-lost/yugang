/**
 * 零工具纯净 Speaker 宿主执行器（Task 5）：
 * 群聊 Brain → Speaker 单轨里的发声端。只拿人格书 + 开口分寸 + 群聊 conduct + 发声协议当 system，
 * 把 `SpeakerInputPacket` 渲染成纯文本 user message，经 `runWithModelFallback` 调**不带 tools** 的单轮文本补全
 * （兼容百炼 `qwen-flash-character` 等 8k 纯文本无 Function Calling 规格），再用 `parseSpeakerOutput` 确定性拆气泡，
 * 逐条过宿主完整安全防线后经注入的 `enqueue`（生产为 `fish.enqueue(payload, { recordTranscript: true })`）出站。
 *
 * 红线：
 * - system 绝不含 runtime.md、dispatch / video / look 工具 schema 或任何 `style_hint_*`；
 * - 请求对象绝不携带 `tools` 字段（连 `tools: undefined` 都不放）；
 * - 未在当轮 `seenLinks` 快照内的外链、密钥、Markdown、超长、超段数、近期重复一律硬拒绝不入队；
 * - 自由拍沉默直接返回，绝不补跑；只有 `@` 必答拍首轮无声才带提示补跑最多 1 次；
 * - 全部模型可见文案来自 `prompts` / `prompts.messages`，本文件零硬编码；
 * - 模型补全与出站入队分两阶段：入队中途抛错只记 `error`、保留已成功入队的气泡，绝不再切候选重跑（防重复发言）。
 */
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import {
  DEFAULT_SPEAKER_MAX_CHARS,
  neutralizeControlTags,
  parseSpeakerOutput,
  renderSpeakerUserPrompt,
  type SpeakerInputPacket,
  type SpeakerOutputItem,
} from "@yugang/context";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { runWithModelFallback } from "../model/fallback.ts";
import { getStreamTiming } from "../model/models.ts";
import type { SubagentModelRef, SubagentUsageEntry } from "../subagents/types.ts";
import { DEFAULT_LIMITS, type EgressLimits } from "../egress/policy.ts";
import type { LedgerEntry } from "../egress/ledger.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import { brainContextMessages, buildContextTemplates, speakerProtocolOptions } from "./context-templates.ts";
import { redactReplayText } from "./replay-hooks.ts";
import { personaEngageOf, renderTemplate, requireMessage, type PersonaBook, type PromptSet } from "../prompt/index.ts";
import {
  buildSpeakerCapabilitiesBlock,
  executeSpeakerItems,
  extractWatchedMemeCandidates,
  validateSpeakerItems,
  type SpeakerExecutedAction,
  type SpeakerItemRejection,
  type SpeakerMultimodalDeps,
} from "./speaker-multimodal.ts";

export interface GroupSpeakerSystemInput {
  readonly prompts: PromptSet;
  readonly personaName?: string;
  /** 由调用方按当前选中 Speaker 模型经 `isUncensoredModelOf(chatKey, activeModel)` 判定（S6）。 */
  readonly uncensored?: boolean;
  /** 特别关注稳定块（由宿主与 Brain 共用 `formatWatchedSection` 同源渲染；未传或空白时不占位）。 */
  readonly watchedSection?: string;
  /** 长期记忆稳定块（`MemorySnapshotDoc.text`；未传或空白时不占位，置于 system prompt 最末）。 */
  readonly memorySection?: string;
}

/** 默认人格书：`prompt/personas/默认/`，具名人格未登记时同样回退到这里。 */
function resolvePersonaBook(prompts: PromptSet, name?: string): PersonaBook {
  const named = name !== undefined ? prompts.personas[name] : undefined;
  if (named) return named;
  return { body: prompts.persona, lore: prompts.personaLore, scenes: prompts.personaScenes };
}

function wrapXml(tag: string, body: string | undefined): string | undefined {
  const clean = body?.trim();
  return clean && clean.length > 0 ? `<${tag}>\n${clean}\n</${tag}>` : undefined;
}

/**
 * Speaker 的 system prompt，按稳定度从高到低拼接（全 XML 分块）：
 * `<persona>`（body → lore → scenes.group → engage）→ `<conduct>` → `<protocol>` → `<watched>` → `<memory>`。
 */
export function buildGroupSpeakerSystemPrompt(input: GroupSpeakerSystemInput): string {
  const { prompts } = input;
  const book = resolvePersonaBook(prompts, input.personaName);
  const engage = personaEngageOf(prompts, input.personaName);
  const engageSection = engage.length > 0
    ? `${requireMessage(prompts.messages, "persona_engage_heading")}\n${engage}`
    : undefined;
  const personaBody = [book.body, book.lore, book.scenes?.group, engageSection]
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
    .join("\n\n");
  const conduct = input.uncensored ? prompts.conduct.groupUncensored : prompts.conduct.groupStandard;
  return [
    wrapXml("persona", personaBody),
    wrapXml("conduct", conduct),
    wrapXml("protocol", prompts.groupSpeaker),
    wrapXml("watched", input.watchedSection),
    wrapXml("memory", input.memorySection),
  ]
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n\n");
}

/** 一次 Speaker 纯文本补全请求：只有 model / systemPrompt / userPrompt，绝不带 tools。 */
export interface SpeakerCompletionRequest {
  readonly model: SubagentModelRef;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly signal?: AbortSignal;
}

export interface SpeakerCompletion {
  readonly text: string;
  readonly usage: SubagentUsageEntry;
}

/** 注入点：单测 mock；生产用 `createSpeakerCompleter(models)`。 */
export type SpeakerCompleter = (request: SpeakerCompletionRequest) => Promise<SpeakerCompletion>;

/** 生产默认补全器：`models.streamSimple` 单轮纯文本，严格只传 systemPrompt 与一条 user message。 */
export function createSpeakerCompleter(models: Models): SpeakerCompleter {
  return async (request) => {
    const model = models.getModel(request.model.provider, request.model.modelId);
    if (!model) throw new Error(`speaker model unavailable: ${request.model.provider}/${request.model.modelId}`);
    const message = await models.streamSimple(model, {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: request.userPrompt, timestamp: Date.now() }],
    }, request.signal ? { signal: request.signal } : {}).result();
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(message.errorMessage ?? message.stopReason);
    }
    return { text: textOf(message), usage: usageEntryOf(request.model, message) };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

/** 与 `src/subagents/runner.ts` 的 `usageEntryOf` 同口径（单次模型流用量 + 首包时延）。 */
function usageEntryOf(ref: SubagentModelRef, message: AssistantMessage): SubagentUsageEntry {
  const usage: Record<string, unknown> = isRecord(message.usage) ? message.usage : {};
  const num = (key: string): number => {
    const value = usage[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const ttftMs = getStreamTiming(message)?.ttftMs;
  return {
    provider: ref.provider,
    model: ref.modelId,
    input: num("input"),
    output: num("output"),
    cacheRead: num("cacheRead"),
    cacheWrite: num("cacheWrite"),
    ...(typeof ttftMs === "number" && Number.isFinite(ttftMs) ? { ttftMs } : {}),
  };
}

export interface RunGroupSpeakerInput {
  readonly prompts: PromptSet;
  readonly chatKey: string;
  /** 出站幂等键前缀与账本归属（一群一 Conversation）。 */
  readonly conversationId: string;
  readonly packet: SpeakerInputPacket;
  /** `speakerCandidatesOf(resolved)`：speaker → fallbacks.speaker → main → fallbacks.main。 */
  readonly candidates: readonly SubagentModelRef[];
  /** 与主鱼共享的熔断器（熔断键 `provider/modelId`，S4）。 */
  readonly circuit?: ModelCircuitBreaker;
  /** chatKey + 当前实际选中的 Speaker 模型 → 是否命中 uncensoredModels（S6）。 */
  readonly isUncensoredModelOf?: (chatKey: string, activeModel?: { provider: string; modelId: string }) => boolean;
  readonly personaName?: string;
  /** 当轮允许引用的消息 id（显式传入，S3）；解析出的其他 id 一律剥离。 */
  readonly quoteIds: readonly string[];
  /** `@` 必答拍首条气泡的兜底引用目标（本轮触发消息）。 */
  readonly anchorMsgId?: string;
  /** `@` 必答拍：首轮无声才允许补跑 1 次。 */
  readonly mustReply: boolean;
  /** 本轮主鱼工具已核实的链接快照（`seenLinksOf(subId)`）；为空即拒绝一切 URL（S7）。 */
  readonly seenLinks: ReadonlySet<string>;
  /** 注入的出站入队：生产为 `fish.enqueue(payload, { recordTranscript: true })`。 */
  readonly enqueue: (payload: OutboundPayload, options?: { readonly recordTranscript?: boolean }) => Promise<void> | void;
  /** 每条成功入队后回调（C6：`noteSayEnqueued`）。 */
  readonly onSayCall?: (text: string) => void;
  readonly completeText?: SpeakerCompleter;
  /** 未注入 `completeText` 时必填，用于构造生产补全器。 */
  readonly models?: Models;
  /** 近期出站账本（去重口径）；缺省由 `recent` 提供。 */
  readonly recent?: readonly LedgerEntry[];
  readonly secrets?: readonly string[];
  readonly limits?: EgressLimits;
  readonly now?: () => number;
  readonly nonce?: string;
  readonly maxChars?: number;
  /** 尾部轻量篇幅拨片（零口癖例词，仅附在当轮 userPrompt 末尾，不进 systemPrompt / 历史）。 */
  readonly pacingHint?: string;
  /** 特别关注稳定块（直挂 Speaker systemPrompt 尾部 `<watched>`）。 */
  readonly watchedSection?: string;
  /** 长期记忆稳定块（直挂 Speaker systemPrompt 最末 `<memory>`）。 */
  readonly memorySection?: string;
  /** 当拍动态召回（`[记忆参考]` / `[热梗参考]` / `[手头备选表情包]`，仅附在当轮 userPrompt、绝不进 systemPrompt 或历史）。 */
  readonly recallHints?: readonly string[];
  /** 多模态出站依赖（语音 / 表情包 / 贴表情）；缺省全部 fail-closed 不暴露、不执行。 */
  readonly multimodal?: SpeakerMultimodalDeps;
  readonly signal?: AbortSignal;
}

export type SpeakerBubbleRejection = SpeakerItemRejection;

export interface SpeakerTraceRecord {
  readonly at: number;
  readonly chatKey: string;
  readonly persona?: string;
  readonly model?: string;
  readonly silent: boolean;
  readonly retryCount: number;
  readonly pacingHint?: string;
  readonly actions: readonly SpeakerExecutedAction[];
  readonly rejected?: readonly SpeakerBubbleRejection[];
  readonly error?: string;
}

export interface RunGroupSpeakerResult {
  readonly spokenTexts: readonly string[];
  readonly firstSpeakAt?: number;
  readonly usage: readonly SubagentUsageEntry[];
  readonly model?: string;
  readonly silent: boolean;
  readonly voicedCount?: number;
  readonly memeCount?: number;
  readonly reactedCount?: number;
  readonly rejected?: readonly SpeakerBubbleRejection[];
  readonly error?: string;
  readonly trace: SpeakerTraceRecord;
}

interface AttemptOutcome {
  readonly action: "silent" | "speak";
  readonly rawText: string;
  readonly items: readonly SpeakerOutputItem[];
  readonly usage: SubagentUsageEntry[];
  readonly model?: string;
}

/**
 * 阶段一：在候选链内只做模型补全与确定性解析（零出站副作用）；`action === "silent"` 即本拍无声。
 */
async function completeOnce(
  input: RunGroupSpeakerInput,
  userPrompt: string,
): Promise<AttemptOutcome> {
  const protocol = speakerProtocolOptions(input.prompts.messages);
  const allowedMsgIds = new Set(input.quoteIds);
  const completeText = input.completeText ?? (input.models ? createSpeakerCompleter(input.models) : undefined);
  if (!completeText) throw new Error("runGroupSpeaker: completeText or models is required");
  const usage: SubagentUsageEntry[] = [];
  const result = await runWithModelFallback<AttemptOutcome, SubagentModelRef>(
    {
      role: "speaker",
      candidates: input.candidates,
      circuit: input.circuit,
      signal: input.signal,
      label: "speaker",
    },
    async (ref) => {
      const systemPrompt = buildGroupSpeakerSystemPrompt({
        prompts: input.prompts,
        personaName: input.personaName,
        uncensored: input.isUncensoredModelOf?.(input.chatKey, ref) === true,
        ...(input.watchedSection !== undefined ? { watchedSection: input.watchedSection } : {}),
        ...(input.memorySection !== undefined ? { memorySection: input.memorySection } : {}),
      });
      const completion = await completeText({ model: ref, systemPrompt, userPrompt, ...(input.signal ? { signal: input.signal } : {}) });
      usage.push(completion.usage);
      const parsed = parseSpeakerOutput(completion.text, allowedMsgIds, protocol);
      const items: readonly SpeakerOutputItem[] = parsed.items ?? parsed.bubbles.map((text, i) => {
        const quoteId = parsed.quoteIds[i];
        return quoteId !== undefined ? { kind: "text", text, quoteId } : { kind: "text", text };
      });
      return { action: parsed.action, rawText: completion.text, items, usage, model: ref.modelId };
    },
  );
  return result.value;
}

function warnRejections(
  chatKey: string,
  attemptLabel: string,
  rejections: readonly SpeakerBubbleRejection[],
): void {
  for (const r of rejections) {
    console.warn(`[鱼缸] ${chatKey} Speaker 气泡校验拒发 (attempt=${attemptLabel} index=${r.index} code=${r.code}) reason=${r.reason} preview=${r.preview}`);
  }
}

/**
 * 跑一拍群聊 Speaker：组装纯文本 user prompt → 零工具补全 → 解析 → 零副作用整批预检 → 告警/重写/顺序执行记账。
 */
export async function runGroupSpeaker(input: RunGroupSpeakerInput): Promise<RunGroupSpeakerResult> {
  const now = input.now ?? Date.now;
  const nonce = input.nonce ?? `${now()}`;
  const limits = input.limits ?? { ...DEFAULT_LIMITS, mediaRoot: "." };
  const allowedMsgIds = new Set(input.quoteIds);
  const templates = buildContextTemplates(input.prompts.messages);
  const basePrompt = renderSpeakerUserPrompt(input.packet, templates, {
    nonce,
    maxChars: input.maxChars ?? DEFAULT_SPEAKER_MAX_CHARS,
  });
  const watchedMemes = extractWatchedMemeCandidates(
    input.multimodal?.watchedSection ?? input.watchedSection,
    input.multimodal?.mediaRoot ?? input.limits?.mediaRoot,
  );
  const voiceEnabled = Boolean(input.multimodal?.voiceEnabled !== false && input.multimodal?.tts?.url);
  const reactEnabled = Boolean(input.multimodal?.reactEnabled !== false && input.multimodal?.react);
  const hasMemes = Boolean(input.multimodal?.hasSuggestedMemes || watchedMemes.length > 0);
  const capabilitiesSection = wrapXml("capabilities", buildSpeakerCapabilitiesBlock({
    voiceEnabled,
    reactEnabled,
    hasMemes,
    watchedMemes,
    messages: input.prompts.messages,
  }));
  const pacingHint = wrapXml("pacing_hint", input.pacingHint);
  const rawRecall = (input.recallHints ?? []).map((h) => h.trim()).filter((h) => h.length > 0).join("\n\n");
  const recallSection = wrapXml("recall", rawRecall.length > 0 ? neutralizeControlTags(rawRecall) : undefined);
  const userPrompt = [basePrompt, capabilitiesSection, recallSection, pacingHint]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n");

  const validate = (attempt: AttemptOutcome) => validateSpeakerItems({
    items: attempt.action === "silent" ? [] : attempt.items,
    conversationId: input.conversationId,
    allowedMsgIds,
    ...(input.anchorMsgId !== undefined ? { anchorMsgId: input.anchorMsgId } : {}),
    mustReply: input.mustReply,
    seenLinks: input.seenLinks,
    recent: input.recent ?? [],
    secrets: input.secrets ?? [],
    limits,
    now,
    messages: input.prompts.messages,
    ...(input.multimodal !== undefined ? { multimodal: input.multimodal } : {}),
    watchedMemes,
  });

  const execute = (validItems: ReturnType<typeof validate>["validItems"]) => executeSpeakerItems({
    items: validItems,
    conversationId: input.conversationId,
    chatKey: input.chatKey,
    mustReply: input.mustReply,
    ...(input.anchorMsgId !== undefined ? { anchorMsgId: input.anchorMsgId } : {}),
    nonce,
    now,
    secrets: input.secrets ?? [],
    limits,
    enqueue: input.enqueue,
    ...(input.onSayCall !== undefined ? { onSayCall: input.onSayCall } : {}),
    ...(input.multimodal !== undefined ? { multimodal: input.multimodal } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });

  const usage: SubagentUsageEntry[] = [];
  const allRejections: SpeakerBubbleRejection[] = [];
  let spokenTexts: string[] = [];
  let actions: SpeakerExecutedAction[] = [];
  let retryCount = 0;
  let voicedCount = 0;
  let memeCount = 0;
  let reactedCount = 0;
  let firstSpeakAt: number | undefined;
  let model: string | undefined;
  let error: string | undefined;

  try {
    const first = await completeOnce(input, userPrompt);
    usage.push(...first.usage);
    model = first.model;
    const firstValidated = validate(first);
    if (firstValidated.rejections.length > 0) {
      warnRejections(input.chatKey, "0", firstValidated.rejections);
      allRejections.push(...firstValidated.rejections);
    }
    const ctxMessages = brainContextMessages(input.prompts.messages);
    if (firstValidated.hasRecoverable && !input.signal?.aborted) {
      retryCount += 1;
      const retryPrompt = wrapXml("validation_error", renderTemplate(ctxMessages.speakerRejectionRetry, {
        draft: first.rawText,
        errors: firstValidated.rejections.map((r) => `- ${r.reason}`).join("\n"),
      }))!;
      const second = await completeOnce(input, `${userPrompt}\n\n${retryPrompt}`);
      usage.push(...second.usage);
      model = second.model ?? model;
      const secondValidated = validate(second);
      if (secondValidated.rejections.length > 0) {
        warnRejections(input.chatKey, "1", secondValidated.rejections);
        allRejections.push(...secondValidated.rejections);
      }
      const flushed = await execute(secondValidated.validItems);
      spokenTexts = flushed.spokenTexts;
      actions = flushed.executedActions;
      voicedCount = flushed.voicedCount;
      memeCount = flushed.memeCount;
      reactedCount = flushed.reactedCount;
      error = flushed.error;
    } else if (firstValidated.validItems.length > 0) {
      const flushed = await execute(firstValidated.validItems);
      spokenTexts = flushed.spokenTexts;
      actions = flushed.executedActions;
      voicedCount = flushed.voicedCount;
      memeCount = flushed.memeCount;
      reactedCount = flushed.reactedCount;
      error = flushed.error;
    } else if (input.mustReply && !input.signal?.aborted) {
      retryCount += 1;
      const retry = wrapXml("validation_error", ctxMessages.speakerMustReplyRetry)!;
      const second = await completeOnce(input, `${userPrompt}\n\n${retry}`);
      usage.push(...second.usage);
      model = second.model ?? model;
      const secondValidated = validate(second);
      if (secondValidated.rejections.length > 0) {
        warnRejections(input.chatKey, "1", secondValidated.rejections);
        allRejections.push(...secondValidated.rejections);
      }
      const flushed = await execute(secondValidated.validItems);
      spokenTexts = flushed.spokenTexts;
      actions = flushed.executedActions;
      voicedCount = flushed.voicedCount;
      memeCount = flushed.memeCount;
      reactedCount = flushed.reactedCount;
      error = flushed.error;
    }
    if (spokenTexts.length > 0 || memeCount > 0 || reactedCount > 0) firstSpeakAt = now();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const silent = spokenTexts.length === 0 && memeCount === 0 && reactedCount === 0;
  const safeError = error !== undefined ? redactReplayText(error) : undefined;
  const safeRejected: SpeakerBubbleRejection[] = allRejections.map((r) => ({
    ...r,
    reason: redactReplayText(r.reason),
    preview: r.code === "secret" ? "[redacted]" : redactReplayText(r.preview, 80),
  }));
  const trace: SpeakerTraceRecord = {
    at: now(),
    chatKey: input.chatKey,
    ...(input.personaName !== undefined ? { persona: input.personaName } : {}),
    ...(model !== undefined ? { model } : {}),
    silent,
    retryCount,
    ...(input.pacingHint !== undefined ? { pacingHint: input.pacingHint } : {}),
    actions,
    ...(safeRejected.length > 0 ? { rejected: safeRejected } : {}),
    ...(safeError !== undefined ? { error: safeError } : {}),
  };

  return {
    spokenTexts,
    ...(firstSpeakAt !== undefined ? { firstSpeakAt } : {}),
    usage,
    ...(model !== undefined ? { model } : {}),
    silent,
    ...(voicedCount > 0 ? { voicedCount } : {}),
    ...(memeCount > 0 ? { memeCount } : {}),
    ...(reactedCount > 0 ? { reactedCount } : {}),
    ...(safeRejected.length > 0 ? { rejected: safeRejected } : {}),
    ...(error !== undefined ? { error } : {}),
    trace,
  };
}
