/**
 * Stateless one-shot group Router:
 * zero tools, zero images, strict single-line JSON decision (`ignore` | `speaker` | `worker`),
 * no deterministic bypass (pure image beats are judged by the Router like any other beat), fail-open fallback to `speaker`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, ModelThinkingLevel, Models, UserMessage } from "@earendil-works/pi-ai";
import { neutralizeControlTags, type SocialSnapshot } from "@yugang/context";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { MediaOnlyKind } from "../channel/types.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { renderTemplate, requireMessage } from "../prompt/index.ts";
import type { RoundImageBlock } from "../qq/round-images.ts";
import { runWithModelFallback, type ModelCircuitBreaker } from "../model/fallback.ts";
import { getStreamTiming, shouldInjectTemperature } from "../model/models.ts";
import { activeModelSupportsImage } from "../subagents/runner.ts";
import type { SubagentModelRef, SubagentUsageEntry } from "../subagents/types.ts";
import { loadRouterImageBlocks } from "./router-images.ts";

/** 低思考档 reasoning_content + 单行 JSON 的余量；160 会被深度思考耗尽导致 content 为空。 */
export const ROUTER_MAX_TOKENS = 512;
export const ROUTER_TIMEOUT_MS = 15_000;
/** Router 近窗纯文本背景上限：Router 看 20 条，Speaker 零历史参考（非对称双视野，超视距前情由 hint 补齐）。 */
export const ROUTER_RECENT_CONTEXT_MAX = 20;
/** Actionable (new-message) domain cap shared by Router and Speaker: both sides see exactly the same <= X messages. */
export const ROUTER_ACTIONABLE_MAX = 5;
/** Speaker 自由拍参考域上限：0 = 自由拍只拿本拍 ≤5 条新消息、零历史 `[参考消息]`；跨拍近窗前情统一由 5+20 视野的 Router 经 hint 补齐。 */
export const SPEAKER_REFERENCE_MAX = 0;
/** Speaker `@` 必答轮参考域上限：直接 `@` 从 `@` 消息往上数 5 条；引用并 `@` 从被引用消息往上数 5 条。 */
export const SPEAKER_ANSWER_REFERENCE_MAX = 5;

/** Minimal identity shape needed to dedupe / order a message domain (ChannelMessage and RecentChatMessage both satisfy it). */
export interface GroupBeatDomainItem {
  readonly messageId?: string | number | null;
  readonly arrivalSeq?: number;
}

export interface GroupBeatDomains<T> {
  readonly actionable: readonly T[];
  readonly reference: readonly T[];
}

/** Dedupe by messageId / arrivalSeq (either hit drops the later copy) and restore arrival order for seq-bearing slots. */
function dedupeByArrival<T extends GroupBeatDomainItem>(list: readonly T[]): T[] {
  const seenIds = new Set<string>();
  const seenSeqs = new Set<number>();
  const out: T[] = [];
  for (const item of list) {
    const id = item.messageId !== undefined && item.messageId !== null ? String(item.messageId) : undefined;
    const seq = item.arrivalSeq;
    if (id !== undefined && seenIds.has(id)) continue;
    if (seq !== undefined && seenSeqs.has(seq)) continue;
    if (id !== undefined) seenIds.add(id);
    if (seq !== undefined) seenSeqs.add(seq);
    out.push(item);
  }
  const slots = out.map((item, index) => ({ item, index })).filter((slot) => slot.item.arrivalSeq !== undefined);
  if (slots.length < 2) return out;
  const ordered = slots
    .slice()
    .sort((a, b) => (a.item.arrivalSeq ?? 0) - (b.item.arrivalSeq ?? 0) || a.index - b.index)
    .map((slot) => slot.item);
  for (const [position, slot] of slots.entries()) out[slot.index] = ordered[position]!;
  return out;
}

/**
 * Single source of truth for the two group-beat domains (Router and Speaker are sliced from the same call):
 *  - `actionable`: at most `actionableMax` newest deduped incoming messages, never mixed with older ignored beats;
 *  - `reference`: at most `referenceMax` newest deduped history messages that are strictly earlier than the whole
 *    incoming batch and share zero identity with it (no overlap with `actionable` by construction).
 */
export function sliceGroupBeatDomains<T extends GroupBeatDomainItem>(
  incoming: readonly T[],
  recentHistory: readonly T[],
  actionableMax: number = ROUTER_ACTIONABLE_MAX,
  referenceMax: number = ROUTER_RECENT_CONTEXT_MAX,
): GroupBeatDomains<T> {
  const capA = Math.max(1, Math.floor(actionableMax));
  const capR = Math.max(0, Math.floor(referenceMax));
  const incomingDeduped = dedupeByArrival(incoming);
  const actionable = incomingDeduped.length > capA ? incomingDeduped.slice(incomingDeduped.length - capA) : incomingDeduped;
  const incomingIds = new Set<string>();
  const incomingSeqs = new Set<number>();
  let minIncomingSeq: number | undefined;
  // Exclusion must cover the WHOLE incoming batch (not just its deduped survivors), so no same-batch copy can leak into reference.
  for (const item of incoming) {
    if (item.messageId !== undefined && item.messageId !== null) incomingIds.add(String(item.messageId));
    if (item.arrivalSeq !== undefined) {
      incomingSeqs.add(item.arrivalSeq);
      if (minIncomingSeq === undefined || item.arrivalSeq < minIncomingSeq) minIncomingSeq = item.arrivalSeq;
    }
  }
  const candidates = dedupeByArrival(recentHistory).filter((item) => {
    if (item.messageId !== undefined && item.messageId !== null && incomingIds.has(String(item.messageId))) return false;
    if (item.arrivalSeq !== undefined && incomingSeqs.has(item.arrivalSeq)) return false;
    if (item.arrivalSeq !== undefined && minIncomingSeq !== undefined && item.arrivalSeq >= minIncomingSeq) return false;
    return true;
  });
  const reference = candidates.length > capR ? candidates.slice(candidates.length - capR) : candidates;
  return { actionable, reference };
}

export interface RouterMessageLine {
  readonly msgId: string;
  readonly speakerName: string;
  readonly text: string;
  readonly at: number;
  readonly hasMedia?: boolean;
  readonly mediaKind?: MediaOnlyKind;
  readonly ocrExcerpts?: readonly string[];
  readonly mentionsBot?: boolean;
  readonly repliesToBot?: boolean;
  readonly targetOther?: string;
  readonly quoted?: { readonly id: string; readonly author: string; readonly text: string };
}

export interface RouterCompletionRequest {
  readonly model: SubagentModelRef;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly images?: readonly RoundImageBlock[];
  readonly maxTokens: number;
  readonly signal?: AbortSignal;
}

export interface RouterCompletion {
  readonly text: string;
  readonly usage?: SubagentUsageEntry;
}

export type RouterCompleter = (request: RouterCompletionRequest) => Promise<RouterCompletion>;

/** Router 判 speaker 时的放行缘由：direct=显性指向我方，followup=承接我方上一句，casual=无特殊指向的公开闲聊。 */
export type SpeakerTrigger = "direct" | "followup" | "casual";

/** Router 在 directive 中实际落袋的软纠偏维度标签（用于宿主精准按维推进冷却游标）。 */
export type StyleAppliedTag = "brevity" | "dedup";

/** Router 极简篇幅档位：Router 只吐枚举，宿主按自然口语模板渲染，Router 本身零造句。 */
export type RouterPace = "tiny" | "short" | "opener" | "modality";

export type GroupRouterDecision =
  | { readonly route: "ignore"; readonly reason: string; readonly usage?: SubagentUsageEntry }
  | { readonly route: "speaker"; readonly reason: string; readonly trigger?: SpeakerTrigger; readonly hint?: string; readonly directive?: string; readonly applied?: readonly StyleAppliedTag[]; readonly pace?: RouterPace; readonly dedup?: boolean; readonly usage?: SubagentUsageEntry }
  | { readonly route: "worker"; readonly task: string; readonly reason: string; readonly usage?: SubagentUsageEntry }
  | { readonly route: "draw"; readonly task: string; readonly reason: string; readonly usage?: SubagentUsageEntry };

export interface RunGroupRouterInput {
  readonly chatKey: string;
  readonly beatMessages: readonly RouterMessageLine[];
  readonly recentContext: readonly RouterMessageLine[];
  readonly snapshot: SocialSnapshot;
  readonly mustAnswer: boolean;
  readonly lastSelfLine?: { readonly text: string; readonly at: number };
  /** 发言层近况信号行（非空时按行追加在尾块；省略 / 全空白时零字符注入）。 */
  readonly styleSignals?: readonly string[];
  readonly inflightSummary?: string;
  readonly messages: Readonly<Record<string, string>>;
  readonly systemPrompt?: string;
  readonly personaBody?: string;
  readonly imageRefs?: readonly string[];
  readonly mediaRoot?: string;
  readonly chatSandboxRoot?: string;
  readonly agentsRoot?: string;
  readonly candidates: readonly SubagentModelRef[];
  readonly circuit?: ModelCircuitBreaker;
  readonly models?: Models;
  readonly complete?: RouterCompleter;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

let cachedRouterPrompt: string | undefined;

export function composeRouterSystemPrompt(basePrompt: string, personaBody?: string): string {
  const body = personaBody?.trim();
  return body ? `${basePrompt}\n\n<persona>\n${body}\n</persona>` : basePrompt;
}

export function loadGroupRouterPrompt(agentsRoot?: string): string {
  const root = agentsRoot ?? AGENTS_ROOT;
  if (root === AGENTS_ROOT && cachedRouterPrompt !== undefined) return cachedRouterPrompt;
  const text = readFileSync(join(root, "group-router", "system.md"), "utf8").trim();
  if (root === AGENTS_ROOT) cachedRouterPrompt = text;
  return text;
}

function formatTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const QUOTED_TEXT_MAX = 160;
const SELF_LAST_TEXT_MAX = 80;
/** Router hint 的码点硬上限（防模型偶尔写长失控；给消息拓扑 + 一句话超视距前情摘要留足余量）。 */
const ROUTER_HINT_MAX = 150;
/** Router directive 的码点硬上限（风格拐杖，仍按 120 收紧）。 */
const ROUTER_DIRECTIVE_MAX = 120;
const foldSafe = (s: string) => neutralizeSpoofedHostTags(neutralizeControlTags(s)).replace(/\s+/g, " ").trim();

function formatLine(m: RouterMessageLine, messages: Readonly<Record<string, string>>): string {
  const safeName = foldSafe(m.speakerName) || "peer";
  const safeText = foldSafe(m.text);
  const attrs: string[] = [];
  const safeId = neutralizeControlTags(String(m.msgId)).trim();
  if (safeId) attrs.push(renderTemplate(requireMessage(messages, "message_attr_id"), { id: safeId }));
  attrs.push(renderTemplate(requireMessage(messages, "message_attr_sent_at"), { time: formatTime(m.at) }));
  const verbs: string[] = [];
  if (m.repliesToBot) verbs.push(requireMessage(messages, "message_reply_self_no_id"));
  if (m.mentionsBot) {
    verbs.push(requireMessage(messages, verbs.length > 0 ? "message_mention_bot_conj" : "message_mention_bot"));
  }
  if (m.targetOther) {
    const who = foldSafe(m.targetOther);
    if (who) {
      verbs.push(renderTemplate(requireMessage(messages, verbs.length > 0 ? "message_target_other_conj" : "message_target_other"), { who }));
    }
  }
  if (verbs.length === 0) verbs.push(requireMessage(messages, "message_say"));
  const mediaSuffix = m.mediaKind === "gif"
    ? requireMessage(messages, "router_tag_pure_gif")
    : m.mediaKind === "sticker"
      ? requireMessage(messages, "router_tag_pure_sticker")
      : "";
  let quotedPrefix = "";
  if (m.quoted && m.quoted.text.trim()) {
    const chars = Array.from(foldSafe(m.quoted.text));
    const text = chars.length > QUOTED_TEXT_MAX ? `${chars.slice(0, QUOTED_TEXT_MAX).join("")}…` : chars.join("");
    quotedPrefix = renderTemplate(requireMessage(messages, "router_quoted_prefix"), { id: neutralizeControlTags(m.quoted.id).trim(), author: foldSafe(m.quoted.author), text });
  }
  const ocrSuffix = (m.ocrExcerpts ?? [])
    .map((excerpt) => {
      const cleaned = neutralizeSpoofedHostTags(foldSafe(excerpt));
      if (!cleaned) return "";
      const chars = Array.from(cleaned);
      const clipped = chars.length > 180 ? chars.slice(0, 180).join("") : cleaned;
      return renderTemplate(requireMessage(messages, "router_ocr_excerpt"), { text: clipped });
    })
    .filter(Boolean)
    .join("");
  return `${safeName}（${attrs.join("，")}）${verbs.join("")}：${quotedPrefix}${safeText}${mediaSuffix}${ocrSuffix}`;
}

export function renderRouterUserPrompt(input: {
  readonly beatMessages: readonly RouterMessageLine[];
  readonly recentContext: readonly RouterMessageLine[];
  readonly snapshot: SocialSnapshot;
  readonly mustAnswer: boolean;
  readonly lastSelfLine?: { readonly text: string; readonly at: number };
  readonly styleSignals?: readonly string[];
  readonly inflightSummary?: string;
  readonly messages: Readonly<Record<string, string>>;
}): string {
  const { messages, snapshot } = input;
  const blocks: string[] = [];

  const recent = input.recentContext.slice(-ROUTER_RECENT_CONTEXT_MAX);
  if (recent.length > 0) {
    const header = requireMessage(messages, "router_context_header");
    blocks.push(`${header}\n${recent.map((m) => formatLine(m, messages)).join("\n")}`);
  }

  if (input.lastSelfLine) {
    const safeSelf = foldSafe(input.lastSelfLine.text);
    if (safeSelf) {
      const chars = Array.from(safeSelf);
      const text = chars.length > SELF_LAST_TEXT_MAX ? `${chars.slice(0, SELF_LAST_TEXT_MAX).join("")}…` : safeSelf;
      blocks.push(renderTemplate(requireMessage(messages, "router_self_last_line"), { time: formatTime(input.lastSelfLine.at), text }));
    }
  }

  const beatHeader = requireMessage(messages, "router_beat_header");
  blocks.push(`${beatHeader}\n${input.beatMessages.map((m) => formatLine(m, messages)).join("\n")}`);

  const oneOnOne = snapshot.oneOnOne.active ? `active(${snapshot.oneOnOne.alternations})` : "idle";
  const socialLine = renderTemplate(requireMessage(messages, "router_social_line"), {
    windowMin: String(Math.round(snapshot.windowMs / 60_000)),
    messageCount: String(snapshot.messageCount),
    activeSpeakers: String(snapshot.activeSpeakers),
    selfShare: snapshot.selfShare.toFixed(2),
    quietBeats: String(snapshot.consecutiveQuietBeats),
    oneOnOne,
    mustAnswer: String(input.mustAnswer),
  });
  blocks.push(socialLine);

  // 在途任务行恒定渲染：Router 必须能区分「无在途任务」与「未提供」，否则会轻信 Speaker 口嗨的「图在路上」。
  const inflight = input.inflightSummary?.trim();
  blocks.push(
    renderTemplate(requireMessage(messages, "router_inflight_line"), {
      summary: inflight ? neutralizeControlTags(inflight) : requireMessage(messages, "router_inflight_none"),
    }),
  );
  const signals = (input.styleSignals ?? []).filter((line) => line.trim().length > 0);
  const tail: string[] = [...signals];
  if (tail.length > 0) blocks.push(tail.join("\n"));
  return blocks.join("\n\n");
}

function extractJsonObject(raw: string): string | undefined {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  return candidate.slice(start, end + 1);
}

/** 软纠偏关闭时输出侧一律剥离 decision.directive / decision.applied / decision.pace / decision.dedup（hint 常开不动）。 */
export function stripRouterStyleDirective(decision: GroupRouterDecision): GroupRouterDecision {
  if (
    decision.route !== "speaker"
    || (decision.directive === undefined && decision.applied === undefined && decision.pace === undefined && decision.dedup === undefined)
  ) return decision;
  const { directive: _directive, applied: _applied, pace: _pace, dedup: _dedup, ...rest } = decision;
  return rest as GroupRouterDecision;
}

function parseAppliedTags(raw: unknown): readonly StyleAppliedTag[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StyleAppliedTag[] = [];
  for (const item of raw) {
    if ((item === "brevity" || item === "dedup") && !out.includes(item)) out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

export function parseRouterJson(raw: string): GroupRouterDecision | undefined {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const route = obj.route;
  const reason = typeof obj.reason === "string" && obj.reason.trim().length > 0 ? obj.reason.trim() : "ok";
  if (route === "ignore") {
    return { route, reason };
  }
  if (route === "speaker") {
    // hint（柔和建议）/ directive（强制硬要求）均为可选：非字符串 / 空串 / 清洗后为空一律静默省略，绝不因缺字段判整条 JSON 非法。
    const pick = (value: unknown, max: number): string | undefined => {
      const text = typeof value === "string" ? Array.from(foldSafe(value)).slice(0, max).join("").trim() : "";
      return text.length > 0 ? text : undefined;
    };
    const hint = pick(obj.hint, ROUTER_HINT_MAX);
    const directive = pick(obj.directive, ROUTER_DIRECTIVE_MAX);
    // 极简枚举通道：pace 严格四枚举、dedup 仅认 true；宿主按自然口语模板渲染，Router 零造句。
    const rawPace = obj.pace;
    const pace: RouterPace | undefined =
      rawPace === "tiny" || rawPace === "short" || rawPace === "opener" || rawPace === "modality" ? rawPace : undefined;
    const dedup = obj.dedup === true ? true : undefined;
    // 输出 pace / dedup 时自动派生 applied，保证下游统计 / 冷却 / 节奏计数与旧 directive 通道完全同构。
    const derived: StyleAppliedTag[] = [];
    if (pace) derived.push("brevity");
    if (dedup) derived.push("dedup");
    const applied = derived.length > 0 ? derived : directive ? parseAppliedTags(obj.applied) : undefined;
    // trigger 缺省 / 非法值静默省略，绝不因漏填判整条 JSON 非法（下游按无特殊缘由处理）。
    const rawTrigger = obj.trigger;
    const trigger: SpeakerTrigger | undefined =
      rawTrigger === "direct" || rawTrigger === "followup" || rawTrigger === "casual" ? rawTrigger : undefined;
    return {
      route,
      reason,
      ...(trigger ? { trigger } : {}),
      ...(hint ? { hint } : {}),
      ...(directive ? { directive } : {}),
      ...(applied ? { applied } : {}),
      ...(pace ? { pace } : {}),
      ...(dedup ? { dedup } : {}),
    };
  }
  if (route === "worker" || route === "draw") {
    const task = typeof obj.task === "string" ? obj.task.trim() : "";
    if (!task) return undefined;
    return { route, task, reason };
  }
  return undefined;
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

function usageEntryOf(ref: SubagentModelRef, message: AssistantMessage): SubagentUsageEntry {
  const usage = (typeof message.usage === "object" && message.usage !== null ? message.usage : {}) as Record<string, unknown>;
  const num = (key: string): number => (typeof usage[key] === "number" && Number.isFinite(usage[key]) ? (usage[key] as number) : 0);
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

export function createRouterCompleter(models: Models): RouterCompleter {
  return async (request) => {
    const model = models.getModel(request.model.provider, request.model.modelId);
    if (!model) throw new Error(`router model unavailable: ${request.model.provider}/${request.model.modelId}`);
    const thinking = request.model.thinking;
    const baseOpts: { maxTokens: number; signal?: AbortSignal; temperature?: number; reasoning?: ModelThinkingLevel } = {
      maxTokens: request.maxTokens,
      ...(request.signal ? { signal: request.signal } : {}),
      ...(thinking !== undefined && thinking !== "off" ? { reasoning: thinking } : {}),
    };
    if (shouldInjectTemperature(baseOpts, model.api)) baseOpts.temperature = 0;
    const content: UserMessage["content"] =
      request.images && request.images.length > 0 && activeModelSupportsImage(model)
        ? [{ type: "text", text: request.userPrompt }, ...request.images]
        : request.userPrompt;
    const message = await models.streamSimple(
      model,
      {
        systemPrompt: request.systemPrompt,
        messages: [{ role: "user", content, timestamp: Date.now() }],
      },
      baseOpts,
    ).result();
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(message.errorMessage ?? message.stopReason);
    }
    return { text: textOf(message), usage: usageEntryOf(request.model, message) };
  };
}

export async function runGroupRouter(input: RunGroupRouterInput): Promise<GroupRouterDecision> {
  const complete = input.complete ?? (input.models ? createRouterCompleter(input.models) : undefined);
  if (!complete || input.candidates.length === 0) {
    return { route: "speaker", reason: "router_fallback" };
  }

  const baseSystemPrompt = input.systemPrompt ?? loadGroupRouterPrompt(input.agentsRoot);
  const systemPrompt = composeRouterSystemPrompt(baseSystemPrompt, input.personaBody);
  const userPrompt = renderRouterUserPrompt({
    beatMessages: input.beatMessages,
    recentContext: input.recentContext,
    snapshot: input.snapshot,
    mustAnswer: input.mustAnswer,
    ...(input.lastSelfLine ? { lastSelfLine: input.lastSelfLine } : {}),
    ...(input.styleSignals !== undefined ? { styleSignals: input.styleSignals } : {}),
    ...(input.inflightSummary !== undefined ? { inflightSummary: input.inflightSummary } : {}),
    messages: input.messages,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("router_timeout"), input.timeoutMs ?? ROUTER_TIMEOUT_MS);
  timeout.unref?.();
  const onAbort = () => controller.abort(input.signal?.reason ?? "aborted");
  if (input.signal) {
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    let cachedImages: Promise<readonly RoundImageBlock[]> | undefined;
    const loadImagesFor = (ref: SubagentModelRef): Promise<readonly RoundImageBlock[]> | undefined => {
      if (!input.mediaRoot || !input.imageRefs || input.imageRefs.length === 0) return undefined;
      const supportsVision = input.models
        ? activeModelSupportsImage(input.models.getModel(ref.provider, ref.modelId))
        : Boolean(input.complete);
      if (!supportsVision) return undefined;
      cachedImages ??= loadRouterImageBlocks(input.imageRefs, input.mediaRoot, {
        ...(input.chatSandboxRoot ? { chatRoot: input.chatSandboxRoot } : {}),
        signal: controller.signal,
      });
      return cachedImages;
    };
    const res = await runWithModelFallback<{ decision: GroupRouterDecision; usage?: SubagentUsageEntry }, SubagentModelRef>(
      {
        role: "router",
        candidates: input.candidates,
        circuit: input.circuit,
        signal: controller.signal,
        label: "router",
      },
      async (ref) => {
        const images = await loadImagesFor(ref);
        const baseReq: RouterCompletionRequest = { model: ref, systemPrompt, userPrompt, maxTokens: ROUTER_MAX_TOKENS, signal: controller.signal };
        const completion = images && images.length > 0
          ? await complete({ ...baseReq, images }).catch((err) => {
              if (controller.signal.aborted) throw err;
              return complete(baseReq);
            })
          : await complete(baseReq);
        const parsed = parseRouterJson(completion.text);
        if (!parsed) {
          const text = completion.text ?? "";
          throw new Error(`router_invalid_json(empty=${text.trim().length === 0},len=${text.length})`);
        }
        return { decision: parsed, ...(completion.usage ? { usage: completion.usage } : {}) };
      },
    );
    const { decision, usage } = res.value;
    if (input.mustAnswer && decision.route === "ignore") {
      return { route: "speaker", reason: "must_answer_override", ...(usage ? { usage } : {}) };
    }
    if (!input.mustAnswer && decision.route === "worker") {
      return { route: "speaker", reason: "worker_requires_mention", ...(usage ? { usage } : {}) };
    }
    if (!input.mustAnswer && decision.route === "draw") {
      return { route: "speaker", reason: "draw_requires_mention", ...(usage ? { usage } : {}) };
    }
    return { ...decision, ...(usage ? { usage } : {}) };
  } catch (err) {
    console.warn(`[router] ${input.chatKey} fail-open -> speaker: ${err instanceof Error ? err.message : String(err)}`);
    return { route: "speaker", reason: "router_fallback" };
  } finally {
    clearTimeout(timeout);
    if (input.signal) input.signal.removeEventListener("abort", onAbort);
  }
}
