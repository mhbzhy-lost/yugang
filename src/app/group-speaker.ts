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
  parseSpeakerOutput,
  renderSpeakerUserPrompt,
  type ContextTemplates,
  type SpeakerInputPacket,
} from "@yugang/context";
import type { FallbackModelRef, ModelCircuitBreaker } from "../model/fallback.ts";
import { runWithModelFallback } from "../model/fallback.ts";
import { getStreamTiming } from "../model/models.ts";
import type { SubagentModelRef, SubagentUsageEntry } from "../subagents/types.ts";
import { DEFAULT_LIMITS, FREE_SPEAK_MAX_SEGMENTS, validateOutbound, type EgressLimits } from "../egress/policy.ts";
import { extractLinks } from "../egress/seen-links.ts";
import { recordSent } from "../egress/ledger.ts";
import type { LedgerEntry } from "../egress/ledger.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import { brainContextMessages, buildContextTemplates, speakerProtocolOptions } from "./context-templates.ts";
import { personaEngageOf, requireMessage, type PersonaBook, type PromptSet } from "../prompt/index.ts";

export interface GroupSpeakerSystemInput {
  readonly prompts: PromptSet;
  readonly personaName?: string;
  /** 由调用方按当前选中 Speaker 模型经 `isUncensoredModelOf(chatKey, activeModel)` 判定（S6）。 */
  readonly uncensored?: boolean;
}

/** 默认人格书：`prompt/personas/默认/`，具名人格未登记时同样回退到这里。 */
function resolvePersonaBook(prompts: PromptSet, name?: string): PersonaBook {
  const named = name !== undefined ? prompts.personas[name] : undefined;
  if (named) return named;
  return { body: prompts.persona, lore: prompts.personaLore, scenes: prompts.personaScenes };
}

/**
 * Speaker 的 system prompt，按稳定度从高到低拼接：
 * `persona.body` → `persona.lore` → `persona.scenes.group` → `开口分寸标题 + persona.engage` → `conduct`（standard / uncensored 互斥）→ `groupSpeaker`。
 */
export function buildGroupSpeakerSystemPrompt(input: GroupSpeakerSystemInput): string {
  const { prompts } = input;
  const book = resolvePersonaBook(prompts, input.personaName);
  const engage = personaEngageOf(prompts, input.personaName);
  const engageSection = engage.length > 0
    ? `${requireMessage(prompts.messages, "persona_engage_heading")}\n${engage}`
    : undefined;
  const conduct = input.uncensored ? prompts.conduct.groupUncensored : prompts.conduct.groupStandard;
  return [book.body, book.lore, book.scenes?.group, engageSection, conduct, prompts.groupSpeaker]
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
  readonly signal?: AbortSignal;
}

export interface RunGroupSpeakerResult {
  readonly spokenTexts: readonly string[];
  readonly firstSpeakAt?: number;
  readonly usage: readonly SubagentUsageEntry[];
  readonly model?: string;
  readonly silent: boolean;
  readonly error?: string;
}

interface AttemptOutcome {
  readonly action: "silent" | "speak";
  readonly bubbles: readonly string[];
  /** 与 `bubbles` 等长的逐气泡引用目标（无合法标签即 `undefined`）。 */
  readonly quoteIds: readonly (string | undefined)[];
  readonly usage: SubagentUsageEntry[];
  readonly model?: string;
}

/** 单条气泡的引用决定：目标已在本轮引用过则不引用（同轮同目标去重）。 */
function decideQuote(target: string | undefined, usedTargets: Set<string>): { quote: boolean; quoteId?: string } {
  if (target === undefined || usedTargets.has(target)) return { quote: false };
  usedTargets.add(target);
  return { quote: true, quoteId: target };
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
      });
      const completion = await completeText({ model: ref, systemPrompt, userPrompt, ...(input.signal ? { signal: input.signal } : {}) });
      usage.push(completion.usage);
      const parsed = parseSpeakerOutput(completion.text, allowedMsgIds, protocol);
      return { action: parsed.action, bubbles: parsed.bubbles, quoteIds: parsed.quoteIds, usage, model: ref.modelId };
    },
  );
  return result.value;
}

/**
 * 阶段二：候选链之外，逐气泡过安全防线并入队记账。返回 `{ accepted, error }`：某条入队抛错即停止后续气泡并记 `error`，
 * 已成功入队的气泡原样保留——绝不触发候选切换重跑，也不把已发声拍误报为安静拍。
 */
async function flushBubbles(
  input: RunGroupSpeakerInput,
  attempt: AttemptOutcome,
): Promise<{ accepted: string[]; error?: string }> {
  if (attempt.action === "silent") return { accepted: [] };
  const seen = new Set(input.seenLinks);
  const limits = input.limits ?? { ...DEFAULT_LIMITS, mediaRoot: "." };
  const now = input.now ?? Date.now;
  const recent: { text: string; at: number }[] = (input.recent ?? []).map((entry) => ({ text: entry.text, at: entry.at }));
  const secrets = input.secrets ?? [];
  const nonce = input.nonce ?? `${now()}`;
  const accepted: string[] = [];
  const usedQuoteTargets = new Set<string>();
  for (const [index, bubble] of attempt.bubbles.entries()) {
    const links = extractLinks(bubble);
    const unverified = links.some((url) => !seen.has(url));
    const rejection = unverified
      ? { code: "unverified_link" as const }
      : validateOutbound({ messages: [bubble] }, {
          limits,
          now: now(),
          recent: [...recent, ...accepted.map((text) => ({ text, at: now() }))],
          secrets,
          ...(input.mustReply ? {} : { maxSegments: FREE_SPEAK_MAX_SEGMENTS }),
        });
    if (rejection) continue;
    const target = attempt.quoteIds[index];
    const first = index === 0;
    const quote = input.mustReply && first
      ? decideQuote(target ?? input.anchorMsgId, usedQuoteTargets)
      : decideQuote(target, usedQuoteTargets);
    const at = now();
    const payload: OutboundPayload = {
      items: [bubble],
      quote: quote.quote,
      ...(quote.quoteId !== undefined ? { quoteId: quote.quoteId } : {}),
      ...(input.mustReply && first ? { quoteForce: true } : {}),
      at,
      // 避开 cmd-/dispatch-/busy: 等系统前缀 → chatlog 记为 "say"（S1）
      key: `${input.conversationId}:speaker:${nonce}:${accepted.length}`,
    };
    try {
      await input.enqueue(payload, { recordTranscript: true });
    } catch (err) {
      return { accepted, error: err instanceof Error ? err.message : String(err) };
    }
    recordSent(input.conversationId, [bubble], at);
    accepted.push(bubble);
    input.onSayCall?.(bubble);
  }
  return { accepted };
}

/**
 * 跑一拍群聊 Speaker：组装纯文本 user prompt → 零工具补全 → 解析 → 安全校验 → 入队记账。
 * - 自由拍解析为 `silent`：直接返回 `{ spokenTexts: [], silent: true }`，不补跑、不写任何 `[潜水]`；
 * - `@` 必答拍首轮无声（`silent` 或全部气泡被安全拒发）：带 `speaker_must_reply_retry` 原地补跑最多 1 次。
 */
export async function runGroupSpeaker(input: RunGroupSpeakerInput): Promise<RunGroupSpeakerResult> {
  const templates = buildContextTemplates(input.prompts.messages);
  const userPrompt = renderSpeakerUserPrompt(input.packet, templates, {
    nonce: input.nonce ?? `${(input.now ?? Date.now)()}`,
    maxChars: input.maxChars ?? DEFAULT_SPEAKER_MAX_CHARS,
  });
  const usage: SubagentUsageEntry[] = [];
  let spokenTexts: string[] = [];
  let firstSpeakAt: number | undefined;
  let model: string | undefined;
  let error: string | undefined;

  try {
    const first = await completeOnce(input, userPrompt);
    usage.push(...first.usage);
    model = first.model;
    const flushed = await flushBubbles(input, first, 0);
    spokenTexts = flushed.accepted;
    error = flushed.error;
    if (spokenTexts.length === 0 && error === undefined && input.mustReply && !input.signal?.aborted) {
      const retry = brainContextMessages(input.prompts.messages).speakerMustReplyRetry;
      const second = await completeOnce(input, `${userPrompt}\n\n${retry}`);
      usage.push(...second.usage);
      model = second.model ?? model;
      const retried = await flushBubbles(input, second, 1);
      spokenTexts = retried.accepted;
      error = retried.error;
    }
    if (spokenTexts.length > 0) firstSpeakAt = (input.now ?? Date.now)();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return {
    spokenTexts,
    ...(firstSpeakAt !== undefined ? { firstSpeakAt } : {}),
    usage,
    ...(model !== undefined ? { model } : {}),
    silent: spokenTexts.length === 0,
    ...(error !== undefined ? { error } : {}),
  };
}
