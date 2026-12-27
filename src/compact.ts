/**
 * 上下文压缩：纯摘要换页（结构化剖面卡片 + 3–5 句纯第三人称事实前情）。
 *
 * pi-durable 自带的 compaction 会在中途注入一段库自带的提示词，我们关掉了（不可审查）。
 * 这里自己实现：攒到阈值后，让模型读一遍最近的对话，产出一张严格字段化的剖面卡片与
 * 3–5 句纯第三人称事实前情（recap），然后 conversation.reset(handoff)——正常换页仅保留
 * 纯摘要（总上限 800 字，不抄机器人原话、不带原文尾巴）。LLM 全败时的机械降级路径保留
 * 双封顶短尾（≤10 条真实条目且 ≤1500 字符，跳过 [潜水] 行）。
 *
 * 三道机械防线：逐字引用校验（话头 / 承诺的 quote 与 [m:id] 锚点必须逐字命中本页
 * transcript 或上一页剖面结构化条目，否则丢条目；上一页自由文本 recap 不入校验语料）；
 * 事务性（卡片校验通过才 reset，失败保留原页）；有界重试（3 次）耗尽后走机械降级换页
 * ——机械时间头 + 双封顶短尾原文，任何模型都不再参与，不许在失败页上死循环。
 *
 * 跨页抗漂移：上一页剖面从 pi.reset head 提取，字段级合并（还开着的话头 / 未兑现
 * 承诺 verbatim 带入、完结的标掉），不重新叙事、不 summary-of-summary；提取失败按
 * 无旧剖面处理（首换页语义）。
 *
 * 剖面提示词在 prompt/handoff.md，卡片与机械时间头的渲染模板在 prompt/messages.md，
 * 降级告警文案同在 prompt/messages.md，和其它 prompt 一起受审查。
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { loadDefaultMessages, renderPromptMessage, renderTemplate, requireMessage, type PromptSet } from "./prompt/index.ts";
import {
  buildCandidateChain,
  classifyFallbackError,
  runWithModelFallback,
  type FallbackErrorClassification,
  type ModelCircuitBreaker,
} from "./model/fallback.ts";
import { MESSAGE_LIST_END, MESSAGE_LIST_START, renderMessageLine, renderMessageList, type MessageTable, type ModelMessage } from "./channel/model-input.ts";
/** 群聊 Speaker 自反馈被动条目 kind（assistant 角色；发言本身由 fish.outbound 入账）。 */
export const SPEAKER_REPLY_ENTRY_KIND = "fish.speaker_reply";
import { parseChatAddress } from "./channel/address.ts";
import { neutralizeSpoofedHostTags } from "./channel/prompt-guard.ts";
import { extractMemories, type ExtractSaved } from "./memory/extract.ts";
import { MEMORY_ENGAGE_KIND, MEMORY_INBOUND_KIND, stripInvisible, type MemoryInbound } from "./memory/index.ts";
import { MEMORY_RECALL_PREFIX } from "./memory/render.ts";
import { splitBypass } from "./qq/bypass.ts";
import { directGroupReset } from "./compact-group.ts";

const ctx = BACKGROUND_CONTEXT;

/**
 * 开窗积压注入轮（injection）与 open 窗 shard 轮（ambient，engagement=next）的 entry kind：
 * 背景板 / 分片摘要不是群友原话——不写 fish.inbound、不进摘要与记忆抽取，
 * 但计入换页阈值（entries）：它们真实占用模型上下文。行是否进 T12 的机械尾巴由 T12 裁定。
 */
export { MEMORY_ENGAGE_KIND };

/**
 * worker 轮（弹药逛轮，外部计划 Task E4）的 entry kind：触发语是宿主任务文案，不是群友
 * 原话——不写 fish.inbound、不进摘要与记忆抽取，但计入换页阈值（entries 与 chars：
 * worker 会话也要能被顶到换页，否则上下文无限涨），原文行进换页尾巴（同 engage_tick 口径）。
 */
export const MEMORY_WORKER_KIND = "fish.worker_round";

/**
 * 异步子代理结果回注轮（src/app/async-jobs.ts，trigger.kind=subagent_result）的 entry kind：触发语是宿主拼的
 * `[子代理回执]` 帧（任务简述 + <untrusted_subagent_result> 脱敏摘要），不是群友原话——不写 fish.inbound、
 * 不进摘要与记忆抽取（renderMemoryTranscriptFromView 只认 pi.user / fish.inbound / fish.outbound），但计入换页阈值。
 */
export const MEMORY_SUBAGENT_RESULT_KIND = "fish.subagent_result";

/** 记忆抽取阶段的失败标记：onError 据此区分换页失败与抽取失败，只携带安全的错误摘要。 */
export class MemoryExtractError extends Error {
  constructor(cause: unknown) {
    const name = cause instanceof Error ? cause.constructor.name : typeof cause;
    const detail = cause instanceof Error ? String(cause.message).replace(/[\r\n\u0000-\u001F]/g, " ").slice(0, 120) : "";
    super(detail ? `${name}: ${detail}` : name);
    this.name = "MemoryExtractError";
  }
}

/** 群聊按读取条数直接起新页的策略；由宿主按会话现取，返回 undefined 表示走私聊 token 阈值 + 摘要换页。 */
export interface GroupPagePolicy {
  readonly readCount: number;
  readonly maxReadMessages: number;
  readonly onReset?: () => void;
  readonly takeMemoryTranscript?: () => { readonly transcript: MemoryTranscript; readonly commit: () => void };
}

export interface CompactorOptions {
  models: Models;
  /** 用来生成剖面卡片的模型；比主模型便宜一档即可。 */
  model: { provider: string; modelId: string };
  prompts: PromptSet;
  /** 单次请求上下文达到多少 tokens 就换页；只在完整轮次结束后判断。 */
  maxTokens: number;
  /** 群聊按事件流读取条数直接起新页（零摘要）；返回 undefined 的会话照旧按 maxTokens 摘要换页。 */
  groupPagePolicy?: (conversationId: ConversationId) => GroupPagePolicy | undefined;
  /** 现取的 token 阈值（热更新 / 按会话用）；给了就盖过静态值，换页检查时带入该会话 id。 */
  limits?: (conversationId?: ConversationId) => { maxTokens: number };
  /** 按会话现取剖面生成模型（models.byGroup）；缺省或返回 undefined 时回落静态 model。 */
  modelOf?: (conversationId: ConversationId) => { provider: string; modelId: string } | undefined;
  /** 按会话现取剖面兜底模型链（models.fallbacks.main）。 */
  fallbacksOf?: (conversationId: ConversationId) => readonly { provider: string; modelId: string }[];
  /** 共享模型熔断器（可选）。 */
  circuit?: ModelCircuitBreaker;
  /** conversation → 当前人格的鱼昵称与真实 self QQ；拿不到 QQ 时留空，不伪造。 */
  selfOf?: (conversationId: ConversationId) => { nickname: string; userId: string };
  onError?: (error: unknown) => void;
  /** 换页 reset 成功后的宿主回调（刷新会话级头部记忆快照）；三条 reset 分支全覆盖，
   *  回调自身与 onError 抛错都被吞掉，不影响已完成的换页、不触发二次 reset。 */
  onAfterReset?: (conversationId: ConversationId) => Promise<void>;
  /** 记忆抽取用的模型与提示词；不给就不拍取。 */
  extract?: {
    models: Models;
    model: { provider: string; modelId: string };
    /** 按会话现取记忆抽取模型（models.byGroup）；缺省或返回 undefined 时回落静态 model。 */
    modelOf?: (conversationId: ConversationId) => { provider: string; modelId: string } | undefined;
    /** 按会话现取记忆抽取兜底链（models.fallbacks.main）。 */
    fallbacksOf?: (conversationId: ConversationId) => readonly { provider: string; modelId: string }[];
    /** 共享模型熔断器（可选）。 */
    circuit?: ModelCircuitBreaker;
    prompts: PromptSet;
  };
  /** conversation → 该会话当前人格名（memory doc key）。未找到时跳过记忆抽取但照常 reset。 */
  memoryKeyOf?: (conversationId: ConversationId) => string | undefined;
  /** 人格名 + 会话 + 本页在场主体 → 已知记忆（公共 doc 与该会话私有 doc 的合并渲染，在场主体优先，
   *  含人物事实、已记说法与已记卡片）；不给就当空白。 */
  knownMemory?: (
    memoryKey: string,
    conversationId: ConversationId,
    activeSubjects?: readonly string[],
  ) => Promise<{ text: string; subjects: { subject: string; name: string }[] }>;
  /** 记忆落库入口（携带来源人格 + 经 harness 映射解析的来源 chatKey）。 */
  savePendingMemories?: (
    memoryKey: string,
    outcome: ExtractSaved,
    conversationId: ConversationId,
  ) => Promise<void>;
}

export interface CompactResult {
  compacted: boolean;
  reason?: "below_threshold" | "empty" | "failed";
  directReset?: boolean;
  readCount?: number;
  entries?: number;
  chars?: number;
  /** 换页前最后一次普通模型请求的实际上下文 tokens（input + cacheRead）。 */
  tokens?: number;
  /** 机械降级换页：摘要有界重试全败后的兜底（新页 = 尾部原文 + 机械时间头），换页已完成。 */
  fallback?: boolean;
  /** 剖面生成失败原因摘要（已脱敏，不含对话内容）；仅 fallback 时携带，供宿主告警日志使用。 */
  detail?: string;
}

export interface Compactor {
  maybeCompact(conversation: Conversation, force?: boolean): Promise<CompactResult>;
}

/**
 * 换页成功后通知宿主（刷新头部记忆快照）。依赖 compactQueue / conversationBusy 保证换页时
 * 该会话不忙，回调可以安全 commit。双层容错：回调抛错交给 onError 记录；onError 自己抛错也
 * 吞掉——记录失败不能影响已完成的 reset，更不能让异常落回外层 catch 触发二次 reset。
 */
async function notifyAfterReset(options: CompactorOptions, conversationId: ConversationId): Promise<void> {
  try {
    await options.onAfterReset?.(conversationId);
  } catch (error) {
    try {
      options.onError?.(error);
    } catch {
      /* 记录失败不能影响已完成的 reset */
    }
  }
}

export function createCompactor(options: CompactorOptions): Compactor {
  return {
    async maybeCompact(conversation, force = false) {
      const view = await conversation.context(ctx);
      if (view.entries.length === 0) return { compacted: false, reason: "empty" };

      const limits = options.limits ? options.limits(conversation.id) : { maxTokens: options.maxTokens };
      const tokens = latestRequestTokensFromView(view);
      const reportExtractErr = (error: unknown): void => {
        try { options.onError?.(new MemoryExtractError(error)); } catch { /* 记录失败不能阻止 reset */ }
      };
      const groupPage = options.groupPagePolicy?.(conversation.id);
      if (groupPage !== undefined) return directGroupReset({ conversation, view, ctx, options, groupPage, maxTokens: limits.maxTokens, tokens, force, notifyAfterReset, reportExtractErr });
      // 只在完整轮次结束后按真实 usage 判断；即使这一轮越过阈值，也先保留并处理完整消息。
      // 未超阈值直接短路返回，不再遍历渲染全量上下文。
      if (!force && (tokens === undefined || tokens < limits.maxTokens)) {
        return { compacted: false, reason: "below_threshold", ...(tokens !== undefined ? { tokens } : {}) };
      }

      const self = options.selfOf?.(conversation.id) ?? { nickname: "Elysia", userId: "" };
      const counted = renderCountedEntriesFromView(view, self, options.prompts.messages);
      const transcript = counted.flatMap((e) => e.lines).join("\n");
      if (counted.length === 0) return { compacted: false, reason: "empty" };

      const entries = counted.length;
      // chars 仅用于审计日志；触发阈值只看下面真实请求的 tokens，不再按条数或字符数换页。
      const chars = counted.reduce((sum, entry) => sum + entry.chars, 0);
      const measured = { entries, chars, ...(tokens !== undefined ? { tokens } : {}) };

      // 页里只有 engage_tick 这类无文本 entry（背景板轮把条数/字符阈值顶到）时没有可摘要的内容：
      // 直接机械降级换页（时间头照旧），不做三次注定失败的摘要尝试
      if (transcript.trim().length === 0) {
        try {
          await conversation.reset(mechanicalHandoff(counted, options.prompts.messages), ctx);
          await notifyAfterReset(options, conversation.id);
          return { compacted: true, ...measured, fallback: true, detail: "no_summary_text" };
        } catch (error) {
          options.onError?.(error);
          return { compacted: false, reason: "failed", ...measured };
        }
      }

      const extractAbort = new AbortController();
      const memoryKey = options.memoryKeyOf?.(conversation.id);
      if (!memoryKey && options.extract !== undefined) {
        console.log("[鱼缸] 无记忆 key，跳过记忆抽取");
      }
      // 剖面卡片与记忆抽取均只读压缩前的只读 view 快照、零数据依赖，并发发起以砍半锁群耗时；
      // 落库（savePendingMemories）仍在剖面成功后执行，剖面失败走机械降级时立即 abort 抽取且零副作用。
      const startMemoryExtract = (): Promise<ExtractSaved | undefined> | undefined => {
        if (!memoryKey || !options.extract || !options.savePendingMemories) return undefined;
        const mt = renderMemoryTranscriptFromView(view);
        if (mt.transcript.trim().length === 0) return undefined;
        const extractCfg = options.extract;
        return (async (): Promise<ExtractSaved | undefined> => {
          const known = options.knownMemory
            ? await options.knownMemory(memoryKey, conversation.id, mt.subjects.map((e) => e.subject))
            : { text: "", subjects: [] };
          if (extractAbort.signal.aborted) return undefined;
          const extractFallbacks = extractCfg.fallbacksOf?.(conversation.id) ?? [];
          const outcome = await extractMemories(
            {
              ...extractCfg,
              model: extractCfg.modelOf?.(conversation.id) ?? extractCfg.model,
              ...(extractFallbacks.length > 0 ? { fallbacks: extractFallbacks } : {}),
              ...(extractCfg.circuit ? { circuit: extractCfg.circuit } : {}),
              signal: extractAbort.signal,
            },
            { transcript: mt.transcript, known: known.text, subjects: [...known.subjects, ...mt.subjects], inboundTexts: mt.inboundTexts },
          );
          if (extractAbort.signal.aborted) return undefined;
          if (outcome.status === "parse_failed") throw new Error(`memory_extract_${outcome.status}:${outcome.reason}`);
          return outcome;
        })().catch((error) => {
          if (!extractAbort.signal.aborted) reportExtractErr(error);
          return undefined;
        });
      };

      try {
        const previous = extractPreviousProfileFromView(view, options.prompts.messages);
        const profileTask = profileBounded(options, conversation.id, options.modelOf?.(conversation.id) ?? options.model, transcript, previous);
        const extractTask = startMemoryExtract();
        const rawProfile = await profileTask;
        const profile = pruneStaleCarryOver(rawProfile, transcript, previous, counted.length, Date.now());
        const handoff = buildProfileHandoff(profile, counted, options.prompts.messages);
        if (extractTask && memoryKey && options.savePendingMemories) {
          try {
            const outcome = await extractTask;
            if (outcome) {
              await options.savePendingMemories(memoryKey, outcome, conversation.id);
              console.log(
                outcome.status === "ok"
                  ? `[鱼缸] 抽取 人${outcome.patch.people?.length ?? 0} 说法${outcome.patch.lore?.length ?? 0} 卡${outcome.patch.cards?.length ?? 0} 淘汰${outcome.patch.expire?.length ?? 0} skip${outcome.skipped}`
                  : "[鱼缸] 记忆无新候选",
              );
            }
          } catch (error) {
            reportExtractErr(error);
          }
        }

        await conversation.reset(handoff, ctx);
        await notifyAfterReset(options, conversation.id);
        return { compacted: true, ...measured };
      } catch (error) {
        extractAbort.abort();
        // 剖面生成有界重试全败（含逐字校验/JSON 形状不过）：机械降级换页——换页必须总能
        // 完成，不许在失败页上死循环。新页 = 机械时间头 + 被压缩页尾部最近 50 条 entry 的
        // 原文（顺序与格式照旧），照常 reset；reset 失败则保持原行为：报错、保留原页。
        try {
          await conversation.reset(mechanicalHandoff(counted, options.prompts.messages), ctx);
          await notifyAfterReset(options, conversation.id);
        } catch {
          options.onError?.(error);
          return { compacted: false, reason: "failed", ...measured };
        }
        return { compacted: true, ...measured, fallback: true, detail: errorDigest(error) };
      }
    },
  };
}

/** 剖面卡片的一个逐字引用字段：quote 必须逐字命中本页 transcript 或上一页剖面原文。 */
export interface ProfileItem {
  /** 逐字抄来的原文短语（禁转述）；机械校验 substring 命中才保留。 */
  quote: string;
  /** 话头所在消息的锚点（[m:<id>] 括号里的数字）；鱼自己的话没有锚点时缺省。 */
  anchor?: string;
  /** open = 还开着 / 未兑现；done = 本页内已完结 / 已兑现（不再跨页带入）。 */
  status: "open" | "done";
}

/** 换页剖面：时间范围与活跃成员纯机械生成，话头 / 承诺逐字引用，氛围一行，可选纯第三人称事实前情。 */
export interface PageProfile {
  threads: ProfileItem[];
  promises: ProfileItem[];
  mood: string;
  recap?: string;
}

/** 上一页剖面（字段级合并的输入）：profile 只保留还开着的条目；text 是旧页换页文本， */
/** 作为带入条目逐字校验的 corpus（旧剖面里的 quote 在自己那页已经过同一道校验）； */
/** at 是落页时间（pi.reset head 时间戳），T13 开窗弹药行的时间锚点消费它。 */
interface PreviousProfile {
  profile: PageProfile;
  text: string;
  at?: number;
}

/** 机械降级尾巴的条目上限与总字符上限：双封顶，不经过模型。 */
const FALLBACK_TAIL_ENTRIES = 10;
const FALLBACK_TAIL_MAX_CHARS = 1500;

/** 剖面卡片（含时间头与前情摘要）的字数上限：机械裁决，超出时按序裁剪而不是放宽。 */
const PROFILE_CARD_CHARS = 800;

/** 前情摘要（recap）的单字段上限。 */
const PROFILE_RECAP_CHARS = 450;

/** 剖面单条逐字引用的上限：短语级的“话头/梗”，不是整句搬运。 */
const PROFILE_QUOTE_CHARS = 40;

/** 逐字条目每类（话头 / 承诺）的上限。 */
const PROFILE_ITEM_CAP = 5;

/** 机械时间头的兑底模板（prompt/messages.md 缺 key 时用）：纯数字/时间戳拼接、不含中文 */
/**（终审 #8：机械降级路径不内嵌中文文案），必须无条件可渲染，不许因文案缺失卡死换页。 */
const TIME_HEADER_FALLBACK = "{{count}} · {{start}} ~ {{end}}";

/** 条目状态词：唯一来源是 prompt/messages/context-memory.jsonc（卡片渲染与旧剖面回读共用，回读正则由同一组词动态构造）。 */
function threadStatusOf(status: "open" | "done", messages: MessageTable): string {
  return requireMessage(messages, status === "open" ? "compact_thread_open" : "compact_thread_done");
}
function promiseStatusOf(status: "open" | "done", messages: MessageTable): string {
  return requireMessage(messages, status === "open" ? "compact_promise_open" : "compact_promise_done");
}

/** 消费 prompt/messages.md 的文案 key：缺 key 直接报错（被 maybeCompact 捕获后走机械降级）。 */
function messageOf(text: string | undefined, key: string): string {
  if (typeof text !== "string" || !text) throw new Error(`缺少文案 key：${key}`);
  return text;
}

/** 单条逐字条目的机械校验：quote 逐字命中 corpus、锚点存在才保留，否则整条丢掉（F15：丢字段）。 */
function profileItem(raw: unknown, corpus: string): ProfileItem | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const item = raw as { quote?: unknown; anchor?: unknown; status?: unknown };
  if (typeof item.quote !== "string") return undefined;
  const quote = item.quote.trim().slice(0, PROFILE_QUOTE_CHARS);
  if (!quote || !corpus.includes(quote)) return undefined;
  const status = item.status === "done" ? "done" : "open";
  let anchor: string | undefined;
  if (typeof item.anchor === "string" && item.anchor.trim()) {
    const digits = /\d+/.exec(item.anchor)?.[0];
    if (digits === undefined || !corpus.includes(`[m:${digits}]`)) return undefined;
    anchor = digits;
  }
  return { quote, ...(anchor !== undefined ? { anchor } : {}), status };
}

/** 列表级的机械过滤：逐条校验 + 去重 + 截到上限（转述/伪锚点在这里无声丢掉）。 */
function profileItems(raw: unknown, corpus: string): ProfileItem[] {
  if (!Array.isArray(raw)) throw new Error("profile_bad_shape");
  const out: ProfileItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = profileItem(entry, corpus);
    if (item === undefined || seen.has(item.quote)) continue;
    seen.add(item.quote);
    out.push(item);
    if (out.length >= PROFILE_ITEM_CAP) break;
  }
  return out;
}

/**
 * 模型输出的剖面 JSON 的严格解析与校验：只认 {threads, promises, mood, recap?} 形状；
 * JSON / 形状坏了直接抛异常（算一次失败，有界重试后走机械降级）；条目级逐字校验
 * 不过则丢条目（F15「丢字段或整次失败」两道都机械，不重新叙事、不事后补救）。
 * recap 省略时允许兼容产出无前情行卡片；给出非字符串时抛 profile_bad_shape。
 * corpus = 本页 transcript + 上一页剖面结构化条目（不含上一页自由文本 recap）。
 */
function parseProfileOutput(text: string, corpus: string): PageProfile {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("profile_no_json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("profile_bad_json");
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("profile_bad_shape");
  const shape = parsed as { threads?: unknown; promises?: unknown; mood?: unknown; recap?: unknown };
  const mood = typeof shape.mood === "string" ? shape.mood.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  if (!mood) throw new Error("profile_bad_shape");
  let recap: string | undefined;
  if (shape.recap !== undefined) {
    if (typeof shape.recap !== "string") throw new Error("profile_bad_shape");
    const normalized = shape.recap.replace(/\s+/g, " ").trim().slice(0, PROFILE_RECAP_CHARS);
    if (normalized) recap = normalized;
  }
  return {
    threads: profileItems(shape.threads, corpus),
    promises: profileItems(shape.promises, corpus),
    mood,
    ...(recap !== undefined ? { recap } : {}),
  };
}

/** 剖面生成尝试次数上限：首次 + 2 次重试。重试必须有界，耗尽后走机械降级而不是卡死换页。 */
const PROFILE_ATTEMPTS = 3;

/** 上一页剖面拼进提示词的形态：还开着的条目逐条一行（quote 一字不改），没有则“（无）”。 */
function renderPreviousProfile(previous: PreviousProfile, messages: Record<string, string>): string {
  const lines = [
    ...previous.profile.threads.map((item) => profileLine(item, threadStatusOf(item.status, messages), messages)),
    ...previous.profile.promises.map((item) => profileLine(item, promiseStatusOf(item.status, messages), messages)),
  ];
  return lines.length > 0 ? lines.join("\n") : requireMessage(messages, "compact_previous_none");
}

/** 卡片条目行的渲染（模板 key 在 prompt/messages.md；旧剖面回读与卡片共用同一格式）。 */
function profileLine(item: ProfileItem, status: string, messages: Record<string, string>): string {
  return renderTemplate(messageOf(messages["compact_profile_line"], "compact_profile_line"), {
    quote: item.quote,
    anchor: item.anchor !== undefined ? `[m:${item.anchor}] ` : "",
    status,
  });
}

class ProfileUpstreamError extends Error {
  readonly classification: FallbackErrorClassification;
  constructor(message: string, classification: FallbackErrorClassification) {
    super(message);
    this.name = "ProfileUpstreamError";
    this.classification = classification;
  }
}

class ProfileParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileParseError";
  }
}

/**
 * 让模型产出剖面卡片字段：提示词是 prompt/handoff.md（唯一源），输出只认严格 JSON；
 * 网关拦截 / 断流不抛异常只回来一条空 content 的 error 消息，必须主动翻成异常，
 * 否则空剖面会被当成失败而页永远压不动（12dab09 的教训）。
 */
async function buildProfile(
  options: CompactorOptions,
  model: { provider: string; modelId: string },
  transcript: string,
  previous: PreviousProfile | undefined,
): Promise<PageProfile> {
  const profileModel = options.models.getModel(model.provider, model.modelId);
  if (!profileModel) {
    throw new ProfileUpstreamError(
      `找不到剖面生成用的模型：${model.provider}/${model.modelId}`,
      { failover: true, tripWeight: "immediate", kind: "unavailable" },
    );
  }

  const prompt = renderTemplate(loadHandoff(options), {
    transcript,
    previous: previous ? renderPreviousProfile(previous, options.prompts.messages) : requireMessage(options.prompts.messages, "compact_previous_none"),
  });
  let message;
  try {
    const stream = options.models.streamSimple(
      profileModel,
      { messages: [{ role: "user", content: prompt }] },
      { signal: AbortSignal.timeout(180_000), cacheRetention: "none" },
    );
    message = await stream.result();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const status = typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : undefined;
    throw new ProfileUpstreamError(detail, classifyFallbackError(detail, status));
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const detail = message.errorMessage ?? `profile_${message.stopReason}`;
    throw new ProfileUpstreamError(
      detail,
      classifyFallbackError(detail, undefined, { aborted: message.stopReason === "aborted" }),
    );
  }
  const text = message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const corpus = previous ? `${transcript}\n${renderPreviousProfile(previous, options.prompts.messages)}` : transcript;
  try {
    return parseProfileOutput(text, corpus);
  } catch (err) {
    if (err instanceof Error && (err.message === "profile_no_json" || err.message === "profile_bad_json" || err.message === "profile_bad_shape")) {
      throw new ProfileParseError(err.message);
    }
    throw err;
  }
}

/** 有界重试的剖面生成：上游错误直接切换兜底，解析/逐字校验重试留在健康模型上。 */
async function profileBounded(
  options: CompactorOptions,
  conversationId: ConversationId,
  model: { provider: string; modelId: string },
  transcript: string,
  previous: PreviousProfile | undefined,
): Promise<PageProfile> {
  const fallbacks = options.fallbacksOf?.(conversationId) ?? [];
  const candidates = buildCandidateChain(model, fallbacks);
  const { value } = await runWithModelFallback(
    {
      role: "main",
      candidates,
      circuit: options.circuit,
      label: "compact",
      classifyError: (err) => {
        if (err instanceof ProfileParseError) {
          return { failover: false, tripWeight: "none", kind: "non_retryable" };
        }
        if (err instanceof ProfileUpstreamError) {
          return err.classification;
        }
        const detail = err instanceof Error ? err.message : String(err);
        return classifyFallbackError(detail);
      },
    },
    async (ref) => {
      let lastError: unknown = new Error("empty_profile");
      for (let attempt = 0; attempt < PROFILE_ATTEMPTS; attempt++) {
        try {
          const profile = await buildProfile(options, ref, transcript, previous);
          if (profile.mood.trim()) return profile;
          lastError = new ProfileParseError("empty_profile");
        } catch (error) {
          if (error instanceof ProfileUpstreamError && (candidates.length > 1 || error.classification.tripWeight === "immediate")) {
            throw error;
          }
          lastError = error;
        }
      }
      throw lastError;
    },
  );
  return value;
}

/**
 * 机械尾巴（专供降级路径 mechanicalHandoff 消费）：
 * 取被压缩页最后 limit 条真实条目，
 * 按 tailMessages 消息粒度逆序累加并计入 renderMessageList 固定包裹头尾与附件分隔符，
 * 严格遵守 <= limit 条且 <= maxChars 字符双上限。
 */
export function mechanicalTail(
  counted: CountedEntry[],
  limit: number,
  messages: Record<string, string>,
  maxChars = FALLBACK_TAIL_MAX_CHARS,
): { lines: string[]; entries: number; start: string; end: string } {
  const tail = counted.slice(-limit);

  // 先把每个 entry 的 tailMessages 统一渲染为 string（避免对 ModelMessage 直接取 .length/.slice 抛错），
  // 并记录所属 entryIdx，便于后续只收集存活条目的附件与起止时间。
  const renderedMessages: { entryIdx: number; line: string }[] = [];
  const entryAttachments: string[][] = [];
  for (let entryIdx = 0; entryIdx < tail.length; entryIdx++) {
    const entry = tail[entryIdx]!;
    const proj = entry.tailMessages !== undefined && entry.tailAttachments !== undefined
      ? undefined
      : historyInputProjection((entry.tailLines ?? []).join("\n"));
    const rawMsgs = entry.tailMessages ?? proj!.messages;
    const rawAtts = entry.tailAttachments ?? proj!.attachments;
    for (const msg of rawMsgs) {
      const line = typeof msg === "string" ? msg : renderMessageLine(msg, messages);
      renderedMessages.push({ entryIdx, line });
    }
    entryAttachments.push([...rawAtts]);
  }

  // 计算 renderMessageList(..., "history") 固定包裹开销（头尾行与换行）
  const emptyWrap = renderMessageList([], messages, "history");
  const wrapOverhead = emptyWrap.length > 0 ? emptyWrap.length + 1 : 0;

  const keptMessages: string[] = [];
  const keptEntryIndices = new Set<number>();
  let usedMsgChars = 0;
  for (let i = renderedMessages.length - 1; i >= 0; i--) {
    const { entryIdx, line } = renderedMessages[i]!;
    const sep = keptMessages.length > 0 ? 1 : 0;
    const projected = wrapOverhead + usedMsgChars + sep + line.length;
    if (projected <= maxChars) {
      keptMessages.unshift(line);
      keptEntryIndices.add(entryIdx);
      usedMsgChars += sep + line.length;
      continue;
    }
    if (keptMessages.length === 0) {
      const room = Math.max(0, maxChars - wrapOverhead);
      if (room > 0) {
        keptMessages.push(line.slice(0, room));
        keptEntryIndices.add(entryIdx);
        usedMsgChars = room;
      }
    }
    break;
  }

  let history = keptMessages.length > 0 ? renderMessageList(keptMessages, messages, "history") : "";
  if (history.length > maxChars) history = history.slice(0, maxChars);

  // 只从真正存活的条目收集附件（从最新到最旧），遇到放不下直接 break，绝不跳过新附件拼旧孤儿附件
  const survivingAttachments: string[] = [];
  for (let entryIdx = 0; entryIdx < tail.length; entryIdx++) {
    if (!keptEntryIndices.has(entryIdx)) continue;
    survivingAttachments.push(...entryAttachments[entryIdx]!);
  }
  const keptAttachments: string[] = [];
  let totalLen = history.length;
  for (let i = survivingAttachments.length - 1; i >= 0; i--) {
    const att = `\n${survivingAttachments[i]!}`;
    // lines.join("\n") 会在 history 与附件之间加一个 "\n"
    const joinSep = totalLen > 0 ? 1 : 0;
    if (totalLen + joinSep + att.length > maxChars) break;
    keptAttachments.unshift(att);
    totalLen += joinSep + att.length;
  }

  const keptEntries = tail.filter((_, entryIdx) => keptEntryIndices.has(entryIdx));
  const stamps = keptEntries.map((e) => e.at).filter((at): at is number => typeof at === "number");
  return {
    lines: history ? [history, ...keptAttachments] : keptAttachments,
    entries: keptEntries.length,
    start: stamps.length ? formatStamp(Math.min(...stamps)) : "?",
    end: stamps.length ? formatStamp(Math.max(...stamps)) : "?",
  };
}

/**
 * 机械降级的新页起点：不生成摘要，直接消费 mechanicalTail（双封顶短尾：≤10 条真实条目且 ≤1500 字符）
 * 搬进新页，头部加一行机械时间说明（起止时间与条数取自 entry 时间戳）。任何模型都不再参与。
 */
function mechanicalHandoff(counted: CountedEntry[], messages: Record<string, string>): string {
  const tail = mechanicalTail(counted, FALLBACK_TAIL_ENTRIES, messages);
  const header = renderTemplate(messages["compact_time_header"] ?? TIME_HEADER_FALLBACK, {
    count: String(tail.entries),
    start: tail.start,
    end: tail.end,
  });
  return [header, ...tail.lines].join("\n");
}

/**
 * 正常路径的新页起点：纯 Summary 剖面卡片（≤800 字，含可选 3–5 句纯第三人称事实前情），
 * 不再拼接 [历史消息] 原文尾巴。时间范围与活跃成员由代码纯机械生成。
 */
export function buildProfileHandoff(profile: PageProfile, counted: CountedEntry[], messages: Record<string, string>): string {
  return renderProfileCard(profile, counted, messages).join("\n");
}

/**
 * 机械防僵尸续命护栏：只在本页 transcript 中零命中的上一页遗留 `open` 条目，仅允许在「短小临时换页」（如部署
 * compact-all 仅数条新消息且距上一页落页 < 6 小时）续带一次；一旦经过一整页正常对话（≥ 15 条）或超过 6 小时仍无人再提，
 * 即使摘要模型原样抄回也机械淘汰，彻底杜绝旧承诺跨十几页永生不灭。`status === "done"`（本页刚完结）照常保留。
 */
export const STALE_CARRY_PAGE_MIN_ENTRIES = 15;
export const STALE_CARRY_MAX_AGE_MS = 6 * 3_600_000;

export function pruneStaleCarryOver(
  profile: PageProfile,
  transcript: string,
  previous: PreviousProfile | undefined,
  countedCount: number,
  now: number,
): PageProfile {
  if (!previous) return profile;
  const allowCarry =
    countedCount < STALE_CARRY_PAGE_MIN_ENTRIES
    && previous.at !== undefined
    && now - previous.at >= 0
    && now - previous.at < STALE_CARRY_MAX_AGE_MS;
  if (allowCarry) return profile;
  const keep = (item: ProfileItem): boolean => item.status === "done" || transcript.includes(item.quote);
  return {
    threads: profile.threads.filter(keep),
    promises: profile.promises.filter(keep),
    mood: profile.mood,
    ...(profile.recap ? { recap: profile.recap } : {}),
  };
}

/** 剖面卡片的机械渲染：时间头（整页口径）+ 成员 + 话头 + 承诺 + 氛围 + 可选前情摘要，总长 ≤ PROFILE_CARD_CHARS。 */
function renderProfileCard(profile: PageProfile, counted: CountedEntry[], messages: Record<string, string>): string[] {
  const stamps = counted.map((e) => e.at).filter((at): at is number => typeof at === "number");
  const header = renderTemplate(messages["compact_time_header"] ?? TIME_HEADER_FALLBACK, {
    count: String(counted.length),
    start: stamps.length ? formatStamp(Math.min(...stamps)) : "?",
    end: stamps.length ? formatStamp(Math.max(...stamps)) : "?",
  });
  const members = activeMembers(counted);

  let threads = profile.threads;
  let promises = profile.promises;
  let recap = profile.recap ?? "";
  const assemble = (): string[] => {
    const lines = [header];
    if (members.length > 0) lines.push(renderTemplate(messageOf(messages["compact_profile_members"], "compact_profile_members"), { members: members.join("、") }));
    if (threads.length > 0) {
      lines.push(messageOf(messages["compact_profile_threads_header"], "compact_profile_threads_header"));
      lines.push(...threads.map((item) => profileLine(item, threadStatusOf(item.status, messages), messages)));
    }
    if (promises.length > 0) {
      lines.push(messageOf(messages["compact_profile_promises_header"], "compact_profile_promises_header"));
      lines.push(...promises.map((item) => profileLine(item, promiseStatusOf(item.status, messages), messages)));
    }
    lines.push(renderTemplate(messageOf(messages["compact_profile_mood"], "compact_profile_mood"), { mood: profile.mood }));
    if (recap) {
      lines.push(renderTemplate(messageOf(messages["compact_profile_recap"], "compact_profile_recap"), { recap }));
    }
    return lines;
  };

  let lines = assemble();
  // 800 字上限是机械裁决：超了按确定性顺序裁剪（每步严格缩短，绝不死循环）：
  // 1. done threads → 2. done promises → 3. recap(>120字逐步收短) → 4. open threads → 5. open promises → 6. 置空 recap。
  while (lines.join("\n").length > PROFILE_CARD_CHARS) {
    const overflow = lines.join("\n").length - PROFILE_CARD_CHARS;
    if (threads.some((item) => item.status === "done")) {
      const at = threads.findIndex((item) => item.status === "done");
      threads = threads.filter((_, i) => i !== at);
    } else if (promises.some((item) => item.status === "done")) {
      const at = promises.findIndex((item) => item.status === "done");
      promises = promises.filter((_, i) => i !== at);
    } else if (recap && recap.length > 120) {
      recap = recap.slice(0, Math.max(120, recap.length - Math.max(40, overflow))).trim();
    } else if (threads.length > 0) {
      threads = threads.slice(0, -1);
    } else if (promises.length > 0) {
      promises = promises.slice(0, -1);
    } else if (recap) {
      recap = "";
    } else {
      break;
    }
    lines = assemble();
  }
  const overflow = lines.join("\n").length - PROFILE_CARD_CHARS;
  if (overflow > 0) {
    const body = lines.slice(0, -1);
    const last = lines[lines.length - 1]!;
    const room = PROFILE_CARD_CHARS - body.join("\n").length - 1;
    lines = room > 0 ? [...body, last.slice(0, room)] : body;
  }
  return lines;
}

/** 活跃成员 top≤5（纯机械统计）：按 fish.inbound 结构化数据里的 QQ 号计数，昵称取最新一条。 */
function activeMembers(counted: CountedEntry[]): string[] {
  const stats = new Map<string, { nickname: string; n: number }>();
  const bump = (speaker: { userId: string; nickname: string }): void => {
    const hit = stats.get(speaker.userId) ?? { nickname: speaker.nickname, n: 0 };
    hit.nickname = speaker.nickname.slice(0, 12);
    hit.n += 1;
    stats.set(speaker.userId, hit);
  };
  for (const entry of counted) {
    if (entry.speaker !== undefined) bump(entry.speaker);
    if (entry.speakers !== undefined) {
      for (const s of entry.speakers) bump(s);
    }
  }
  return [...stats.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 5)
    .map(([userId, hit]) => `${hit.nickname}(${userId})`);
}

/**
 * 从 pi.reset head 提取上一页剖面（字段级合并的输入）：reset 后 active context 的首个 entry
 * 就是携带换页文本的 pi.reset（head: self，model 里是那条 user message）；卡片条目行
 * 按状态词（进行中/已完结/未兑现/已兑现）机械回读，只留还开着的条目。旧页是叙事摘要 /
 * 机械降级页 / 解析不出条目时返回 undefined——按首换页处理，不报错不阻塞。
 * text（整份旧换页文本）作为带入条目逐字校验的 corpus 一并返回；at 是落页时间
 * （pi.reset head 的 entry 时间戳），T13 开窗弹药行的「N 天前」锚点消费它，拿不到为 undefined。
 */
type ContextView = Awaited<ReturnType<Conversation["context"]>>;

/** 旧剖面回读正则：由 context-memory.md 的四个状态词动态转义构造（渲染与回读共用同一组词）。 */
export function previousProfileLineRe(messages: MessageTable): { re: RegExp; threadOpen: string; threadDone: string; promiseOpen: string; promiseDone: string } {
  const threadOpen = requireMessage(messages, "compact_thread_open");
  const threadDone = requireMessage(messages, "compact_thread_done");
  const promiseOpen = requireMessage(messages, "compact_promise_open");
  const promiseDone = requireMessage(messages, "compact_promise_done");
  const alt = [threadOpen, threadDone, promiseOpen, promiseDone].map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [quoteHead, quoteRest] = requireMessage(messages, "compact_profile_line").split("{{quote}}");
  const [anchorHead, anchorRest] = quoteRest!.split("{{anchor}}");
  const [statusHead, statusTail] = anchorRest!.split("{{status}}");
  const source = `${escapeRe(quoteHead!)}(.+)${escapeRe(anchorHead!)}(?:\\[m:(\\d+)\\] )?${escapeRe(statusHead!)}(${alt})${escapeRe(statusTail ?? "")}$`;
  return { re: new RegExp(`^${source}`), threadOpen, threadDone, promiseOpen, promiseDone };
}

function extractPreviousProfileFromView(view: ContextView, messages: MessageTable): PreviousProfile | undefined {
  try {
    let text = "";
    let at: number | undefined;
    const head = view.entries.find((entry) => entry.kind === "pi.reset");
    if (head) {
      text = entryText(head.model);
      at = entryTimestamp(head);
    }
    const { re: lineRe, threadDone, promiseOpen, promiseDone } = previousProfileLineRe(messages);
    const threads: ProfileItem[] = [];
    const promises: ProfileItem[] = [];
    for (const raw of text.split(/\r?\n/)) {
      const match = lineRe.exec(raw.trim());
      if (!match) continue;
      const done = match[3] === threadDone || match[3] === promiseDone;
      const item: ProfileItem = { quote: match[1], ...(match[2] !== undefined ? { anchor: match[2] } : {}), status: done ? "done" : "open" };
      (match[3] === promiseOpen || match[3] === promiseDone ? promises : threads).push(item);
    }
    const open: PageProfile = {
      threads: threads.filter((item) => item.status === "open"),
      promises: promises.filter((item) => item.status === "open"),
      mood: "",
    };
    if (open.threads.length + open.promises.length === 0) return undefined;
    return { profile: open, text, ...(at !== undefined ? { at } : {}) };
  } catch {
    return undefined;
  }
}

async function extractPreviousProfile(conversation: Conversation): Promise<PreviousProfile | undefined> {
  try {
    return extractPreviousProfileFromView(await conversation.context(ctx), loadDefaultMessages());
  } catch {
    return undefined;
  }
}

/**
 * 开窗弹药栏（T13）的剖面来源：当前页 pi.reset head 里上一页剖面还开着的未兑现承诺
 * 与话头（T12 字段，quote 逐字、锚点原样）。开窗时刻会话空闲（injection 轮已过 busy
 * 检查），active context 只读快照随时可取——提取失败 / 无旧剖面 / 无开条目一律返回空数组，
 * 不报错不阻塞开窗注入（弹药栏是可选增强，宁缺勿错）。
 */
export interface ProfileAmmo {
  items: ProfileItem[];
  /** 剖面落页时间（pi.reset head 时间戳）：弹药行「N 天前」的机械锚点；拿不到为 undefined。 */
  at?: number;
}

/** 剖面弹药（T13 开窗拼装的来源①）：承诺（鱼的欠账）在前、话头（还在聊的）在后。 */
export async function profileAmmoOf(conversation: Conversation): Promise<ProfileAmmo> {
  const previous = await extractPreviousProfile(conversation);
  if (!previous) return { items: [] };
  return {
    items: [...previous.profile.promises, ...previous.profile.threads],
    ...(previous.at !== undefined ? { at: previous.at } : {}),
  };
}

/** 时间戳 → 本地「YYYY-MM-DD HH:mm」；降级头与用量一样按本地时区展示。 */
function formatStamp(ts: number): string {
  const at = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** 错误摘要：类名 + 去控制字符、截断后的 message（同 MemoryExtractError 的脱敏口径），不含对话内容。 */
function errorDigest(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : typeof error;
  const detail = error instanceof Error ? String(error.message).replace(/[\r\n\u0000-\u001F]/g, " ").slice(0, 120) : "";
  return detail ? `${name}: ${detail}` : name;
}

function loadHandoff(options: CompactorOptions): string {
  const template = options.prompts.handoff;
  if (!template) throw new Error("prompt/handoff.md 没有加载进来");
  return template;
}

export interface RenderedTranscript {
  transcript: string;
  entries: number;
  chars: number;
}

/**
 * 只把「谁说了什么」摊平：群消息 + 鱼真正发出去的话。
 * thinking、tool 调用、tool 结果、系统提示一律不进去——它们不进摘要，也就不进下一轮的上下文。
 * 群消息的 entry 有两种 kind：存量 pi.user，以及带结构化原始数据的 fish.inbound
 * （记忆入口）；两者部读 entry.model（宿主拼装的 user message），handoff 行为不变。
 * fish.gif_ingest（收图任务）与 fish.engage_tick（开窗积压 / shard 轮）不是群友原话，
 * 不进摘要（engage_tick 仍计入换页阈值的条数与字符数、原文行进换页尾巴，见 renderCountedEntries）；
 * fish.eval（主人评价事件）同被排除（决策 11b，只进抽取白名单）。
 */
export async function renderTranscript(conversation: Conversation): Promise<RenderedTranscript> {
  const counted = await renderCountedEntries(conversation);
  const transcript = counted.flatMap((e) => e.lines).join("\n");
  return { transcript, entries: counted.length, chars: transcript.length };
}

/**
 * 一条入册 entry 摊平后的行与它的时间戳（时间头 / 尾巴用；没有可靠时间戳时为 undefined）。
 * lines 进摘要输入（剖面生成的 transcript）；chars 是计入换页阈值的字符数——engage_tick
 * 的 tailLines 不进摘要但保留 chars 供审计；换页触发只看真实请求 tokens；
 * speaker（fish.inbound 的结构化数据）供剖面卡片的活跃成员纯机械统计。
 */
export interface CountedEntry {
  lines: string[];
  /** 计入换页阈值的字符数（lines 与 tailLines 的正文，不含宿主拼接的分隔换行）。 */
  chars: number;
  at?: number;
  /** 旧字段：只保留作历史输入投影，不再直接拼成换页尾。 */
  tailLines?: string[];
  /** 新尾部：真实顺序的标准消息行（旧 entry 只有可读文本时保留字符串，不伪造 m:id）。 */
  tailMessages?: (ModelMessage | string)[];
  /** 新尾部：当页模型实际见过的引用/合集附件，统一放在完整历史列表之后。 */
  tailAttachments?: string[];
  speaker?: { userId: string; nickname: string };
  /** 自由拍（fish.engage_tick）单条 entry 内聚合的多名群友发言者，供活跃成员机械统计。 */
  speakers?: readonly { userId: string; nickname: string }[];
}

const MESSAGE_LINE_SPEAKER_RE = /^(?:\[[^\]]+\])*\s*(.+?)\((\d+)\):/;

/** 从标准群聊消息行（`[m:id][可选标签] 昵称(QQ): 正文`）提取真实群友发言者，供自由拍活跃成员统计。 */
function extractSpeakersFromMessageLines(lines: readonly string[]): { userId: string; nickname: string }[] {
  const out: { userId: string; nickname: string }[] = [];
  for (const line of lines) {
    const m = MESSAGE_LINE_SPEAKER_RE.exec(line.trim());
    if (!m) continue;
    const nickname = m[1]!.trim();
    const userId = m[2]!.trim();
    if (nickname && userId) out.push({ userId, nickname });
  }
  return out;
}

const UNTRUSTED_CHAT_OPEN_LINE_RE = /^<untrusted_(?:group|private)_chat\b[^>]*>$/;
const UNTRUSTED_CHAT_CLOSE_LINE_RE = /^<\/untrusted_(?:group|private)_chat>$/;

function findUntrustedChatFence(lines: readonly string[]): { open: number; close: number } | undefined {
  for (let i = 0; i < lines.length; i++) {
    if (!UNTRUSTED_CHAT_OPEN_LINE_RE.test(lines[i]!.trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (UNTRUSTED_CHAT_CLOSE_LINE_RE.test(lines[j]!.trim())) return { open: i, close: j };
    }
  }
  return undefined;
}

/** 从模型见过的 user text 提取历史消息与附件（支持 `<untrusted_*_chat>` 围栏与旧 `> 消息起始`/`> 消息结束`）。 */
export function historyInputProjection(text: string): { messages: string[]; attachments: string[] } {
  const lines = text.split("\n");
  const start = lines.indexOf(MESSAGE_LIST_START);
  const end = start >= 0 ? lines.indexOf(MESSAGE_LIST_END, start + 1) : -1;
  const pickAtt = (raw: string): string[] =>
    raw.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.startsWith("[引用原文]") || p.startsWith("[转发合集"));
  if (start >= 0 && end > start) {
    return {
      messages: lines.slice(start + 1, end).filter((l) => l.trim().length > 0),
      attachments: pickAtt(lines.slice(end + 1).join("\n").trim()),
    };
  }
  const fence = findUntrustedChatFence(lines);
  if (fence) {
    const inner = lines.slice(fence.open + 1, fence.close);
    const attIdx = inner.findIndex((l) => l.startsWith("[引用原文]") || l.startsWith("[转发合集"));
    const msgLines = attIdx >= 0 ? inner.slice(0, attIdx) : inner;
    const combinedAtt = [attIdx >= 0 ? inner.slice(attIdx).join("\n").trim() : "", lines.slice(fence.close + 1).join("\n").trim()]
      .filter((p) => p.length > 0)
      .join("\n\n");
    return { messages: msgLines.filter((l) => l.trim().length > 0), attachments: combinedAtt ? pickAtt(combinedAtt) : [] };
  }
  return {
    messages: lines.filter((l) => /^(?:➤\s*)?(?:\[特别关注\]\s*)?\[m:/.test(l)).map((l) => l.replace(/^➤\s*/, "")),
    attachments: pickAtt(text),
  };
}

const GROUP_WINDOW_HEADER_LINE_RE = /^#\s*QQ群聊[（(].*$/;
const SYSTEM_REMINDER_BLOCK_RE = /^[ \t]*<system-reminder\b[^\r\n<>]*>[\s\S]*?^[ \t]*<\/system-reminder\s*>$/gim;
const SYSTEM_REMINDER_CLOSE_LINE_RE = /^<\/system-reminder\s*>$/i;
const LEGACY_PERSONA_LORE_PREFIX = "[人设参考]";
const HOST_TAIL_STRIP_PREFIXES = [
  "<system-reminder", MEMORY_RECALL_PREFIX, LEGACY_PERSONA_LORE_PREFIX,
  "[身份锚点", "[图片提示]", "[视频提示]", "[语音提示]", "[外链提示]", "[合集提示]", "[收图提示]",
  "[群聊提示]", "[在途任务]", "[子代理回执]", "[群聊旁听状态]", "[聊图测试模式]", "[手头备选表情包",
] as const;

/** 剥离 user content 尾部的宿主召回与防注入脚手架；围栏或旧边界内部原话与附件一字不动。 */
export function stripHostRecallTail(text: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(MESSAGE_LIST_START);
  const end = start >= 0 ? lines.indexOf(MESSAGE_LIST_END, start + 1) : -1;
  const dropHostSegments = (tail: string): string =>
    tail
      .replace(SYSTEM_REMINDER_BLOCK_RE, "")
      .split(/\n\s*\n/)
      .map((part) =>
        part
          .split("\n")
          .filter((l) => {
            const t = l.trim();
            return !UNTRUSTED_CHAT_CLOSE_LINE_RE.test(t) && !GROUP_WINDOW_HEADER_LINE_RE.test(t) && !SYSTEM_REMINDER_CLOSE_LINE_RE.test(t);
          })
          .join("\n"),
      )
      .filter((part) => {
        const t = part.trimStart();
        return t.length > 0 && !HOST_TAIL_STRIP_PREFIXES.some((p) => t.startsWith(p));
      })
      .join("\n\n");
  if (start >= 0 && end > start) {
    const beforeStart = lines
      .slice(0, start)
      .filter((l) => !UNTRUSTED_CHAT_OPEN_LINE_RE.test(l.trim()) && !GROUP_WINDOW_HEADER_LINE_RE.test(l.trim()));
    const head = [...beforeStart, ...lines.slice(start, end + 1)].join("\n");
    const afterEnd = lines.slice(end + 1);
    const untrustedClose = afterEnd.findIndex((l) => UNTRUSTED_CHAT_CLOSE_LINE_RE.test(l.trim()));
    const fenced = untrustedClose >= 0 ? afterEnd.slice(0, untrustedClose) : [];
    const hostTail = untrustedClose >= 0 ? afterEnd.slice(untrustedClose + 1) : afterEnd;
    const rest = [fenced.join("\n").replace(/^\n+/, "").trimEnd(), dropHostSegments(hostTail.join("\n").replace(/^\n+/, ""))]
      .filter((p) => p.trim().length > 0)
      .join("\n\n");
    return rest.trim().length > 0 ? `${head}\n\n${rest}` : head;
  }
  const fence = findUntrustedChatFence(lines);
  if (fence) {
    const before = lines.slice(0, fence.open).filter((l) => !GROUP_WINDOW_HEADER_LINE_RE.test(l.trim()));
    const head = [...before, ...lines.slice(fence.open + 1, fence.close)].join("\n").trimEnd();
    const cleanedTail = dropHostSegments(lines.slice(fence.close + 1).join("\n").replace(/^\n+/, ""));
    return cleanedTail.trim().length > 0 ? (head ? `${head}\n\n${cleanedTail}` : cleanedTail) : head;
  }
  return dropHostSegments(text);
}

/** entry 时间戳：pi.user / fish.inbound 取首条 user message，fish.outbound 取 payload 的 at。 */
function entryTimestamp(entry: { kind: string; model?: unknown; data?: unknown }): number | undefined {
  if (entry.kind === "fish.outbound") {
    const at = (entry.data as { at?: unknown } | undefined)?.at;
    return typeof at === "number" ? at : undefined;
  }
  if (!Array.isArray(entry.model)) return undefined;
  for (const message of entry.model) {
    const ts = (message as { timestamp?: unknown }).timestamp;
    if (typeof ts === "number") return ts;
  }
  return undefined;
}

/**
 * 只把「谁说了什么」摊平：群消息 + 鱼真正发出去的话，按 entry 逐条返回。
 * thinking、tool 调用、tool 结果、系统提示一律不进去——它们不进摘要，也就不进下一轮的上下文。
 * 群消息的 entry 有两种 kind：存量 pi.user，以及带结构化原始数据的 fish.inbound
 * （记忆入口）；两者部读 entry.model（宿主拼装的 user message），handoff 行为不变。
 * fish.gif_ingest（收图任务）不是群友原话，不进摘要；fish.engage_tick（开窗积压 /
 * shard 轮）计入换页阈值（entries 与 chars：tailLines 字符数也算，终审 #2），不进摘要输入
 * （决策 4：背景板不进摘要），但
 * 原文行进换页尾巴（T12 裁定：背景板也是模型见过的内容，tailLines）；
 * fish.worker_round（worker 会话的逛轮触发语，E4）同 engage_tick 口径：计数入阈值、
 * 行进尾巴、不进摘要输入；
 * fish.eval（主人评价事件，T6）是书记性 entry（无 model 字段、不占模型上下文），
 * 既不计数也不进 handoff（决策 11b：排除摘要，只进抽取白名单）。
 * stopReason:error 的空 assistant entry（生产观察：失败轮会留一条 content 空的错误
 * entry 在活跃链，重放成噪音）在这里显式跳过，不进摘要也不进尾巴。
 */
/** 最近一次有效普通模型请求的实际上下文：input + cacheRead；跳过 error / aborted 与零 usage 条目。 */
function latestRequestTokensFromView(view: ContextView): number | undefined {
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i]!;
    if (entry.kind === SPEAKER_REPLY_ENTRY_KIND) continue;
    if (entry.kind !== "pi.assistant") continue;
    const messages = Array.isArray(entry.model) ? entry.model : [entry.model];
    for (let j = messages.length - 1; j >= 0; j--) {
      const message = messages[j];
      const stopReason = (message as { stopReason?: unknown } | undefined)?.stopReason;
      if (stopReason === "error" || stopReason === "aborted") continue;
      const usage = (message as { usage?: { input?: unknown; cacheRead?: unknown } } | undefined)?.usage;
      if (typeof usage?.input === "number" && typeof usage.cacheRead === "number" && Number.isFinite(usage.input) && Number.isFinite(usage.cacheRead)) {
        const total = usage.input + usage.cacheRead;
        if (total > 0) return total;
      }
    }
  }
  return undefined;
}

export async function latestRequestTokens(conversation: Conversation): Promise<number | undefined> {
  return latestRequestTokensFromView(await conversation.context(ctx));
}

export function renderCountedEntriesFromView(
  view: ContextView,
  self: { nickname: string; userId: string } = { nickname: "Elysia", userId: "" },
  messages: MessageTable = loadDefaultMessages(),
): CountedEntry[] {
  const counted: CountedEntry[] = [];
  const groupLine = (text: string): string => renderPromptMessage(messages, "compact_group_speaker_line", { text });
  const selfLine = (text: string): string => renderPromptMessage(messages, "compact_self_speaker_line", { text });
  let spokeInCurrentTurn = false;
  const pendingReactCallIds = new Set<string>();

  for (const entry of view.entries) {
      // fish.speaker_reply：Speaker 发言已由 fish.outbound（recordTranscript）单独入账，此处显式跳过防双计（S1）
      if (entry.kind === SPEAKER_REPLY_ENTRY_KIND) continue;
      if (isEmptyErrorAssistant(entry)) continue;
      if (entry.kind === "pi.reset") {
        spokeInCurrentTurn = false;
        pendingReactCallIds.clear();
        continue;
      }
      if (entry.kind === "pi.user" || entry.kind === MEMORY_INBOUND_KIND) {
        spokeInCurrentTurn = false;
        pendingReactCallIds.clear();
        const rawText = entryText(entry.model);
        const text = stripHostRecallTail(rawText);
        const projection = historyInputProjection(rawText);
        const data = entry.kind === MEMORY_INBOUND_KIND ? (entry.data as (Partial<MemoryInbound> & { streamDigest?: unknown }) | undefined) : undefined;
        const digest = typeof data?.streamDigest === "string" ? data.streamDigest.trim() : "";
        const speaker =
          typeof data?.userId === "string" && data.userId.trim() && typeof data?.nickname === "string"
            ? { userId: data.userId.trim(), nickname: data.nickname.trim() }
            : undefined;
        const rawDigestLines = digest ? digest.split("\n").map((l) => l.trim()).filter(Boolean) : [];
        const lines = rawDigestLines.length > 0 ? rawDigestLines.map((l) => groupLine(l)) : (text ? [groupLine(text)] : []);
        const digestSpeakers = rawDigestLines.length > 0 ? extractSpeakersFromMessageLines(rawDigestLines) : [];
        counted.push({
          lines,
          chars: lines.join("\n").length,
          at: entryTimestamp(entry),
          tailMessages: projection.messages,
          tailAttachments: projection.attachments,
          ...(speaker ? { speaker } : digestSpeakers.length > 0 ? { speakers: digestSpeakers } : {}),
        });
      } else if (entry.kind === MEMORY_ENGAGE_KIND) {
        spokeInCurrentTurn = false;
        pendingReactCallIds.clear();
        // 自由拍（fish.engage_tick）：优先用 data.streamDigest 还原极短触发轮的群友发言与活跃成员；
        // 旧格式条目继续从正文提取消息行；空拍/纯自主浏览无消息行时 lines 仍为空。
        const rawText = entryText(entry.model);
        const text = stripHostRecallTail(rawText);
        const projection = historyInputProjection(rawText);
        const digestRaw = (entry.data as { streamDigest?: unknown } | undefined)?.streamDigest;
        const digest = typeof digestRaw === "string" ? digestRaw.trim() : "";
        const digestLines = digest ? digest.split("\n").map((l) => l.trim()).filter(Boolean) : [];
        const lines = digestLines.length > 0
          ? digestLines.map((line) => groupLine(line))
          : projection.messages.length > 0
            ? [...projection.messages.map((line) => groupLine(line)), ...projection.attachments]
            : [];
        const speakers = extractSpeakersFromMessageLines(digestLines.length > 0 ? digestLines : projection.messages);
        counted.push({
          lines,
          chars: lines.join("\n").length || text.length,
          at: entryTimestamp(entry),
          tailMessages: projection.messages,
          tailAttachments: projection.attachments,
          ...(speakers.length > 0 ? { speakers } : {}),
        });
      } else if (entry.kind === MEMORY_WORKER_KIND || entry.kind === MEMORY_SUBAGENT_RESULT_KIND) {
        spokeInCurrentTurn = false;
        pendingReactCallIds.clear();
        // worker_round / subagent_result：宿主任务帧不是群友原话，计入阈值与降级短尾，不进摘要输入
        const text = entryText(entry.model);
        const projection = historyInputProjection(text);
        counted.push({
          lines: [],
          chars: text.length,
          at: entryTimestamp(entry),
          tailMessages: projection.messages,
          tailAttachments: projection.attachments,
        });
      } else if (entry.kind === "fish.outbound") {
        spokeInCurrentTurn = true;
        const data = entry.data as { items?: string[]; media?: string; voice?: string; key?: string; at?: unknown; messageId?: number | string } | undefined;
        const rawItems = (data?.items ?? []).filter((text): text is string => typeof text === "string" && text.trim().length > 0);
        const media = typeof data?.media === "string" ? data.media.trim() : "";
        const voice = typeof data?.voice === "string" ? data.voice.trim() : "";
        const isDraw = media.length > 0 && ((typeof data?.key === "string" && data.key.includes(":drawimg:")) || media.startsWith("gen/"));
        const mediaTag = media.length > 0
          ? (isDraw ? requireMessage(messages, "compact_outbound_draw") : requireMessage(messages, "compact_outbound_image"))
          : voice.length > 0
            ? requireMessage(messages, "compact_outbound_voice")
            : undefined;
        const texts = rawItems.length > 0
          ? (mediaTag ? [...rawItems.slice(0, -1), `${rawItems[rawItems.length - 1]} ${mediaTag}`] : rawItems)
          : (mediaTag ? [mediaTag] : []);
        const lines = texts.map((text) => selfLine(text));
        const tailMessages: ModelMessage[] = texts.map((text, index) => ({
          ...(index === 0 && data?.messageId !== undefined ? { messageId: data.messageId } : {}),
          userId: self.userId,
          nickname: self.nickname,
          text,
          mentionsBot: false,
          replyIds: [],
          master: false,
          watched: false,
        }));
        counted.push({
          lines,
          chars: lines.join("\n").length,
          at: typeof data?.at === "number" ? data.at : undefined,
          tailMessages,
        });
      } else if (entry.kind === "pi.tool-result") {
        const models = Array.isArray(entry.model) ? entry.model : [entry.model];
        for (const raw of models) {
          const msg = raw as { toolCallId?: unknown; toolName?: unknown; isError?: unknown } | undefined;
          if (msg?.toolName === "read_stream" || msg?.toolName === "grep_stream") continue;
          const callId = typeof msg?.toolCallId === "string" ? msg.toolCallId : undefined;
          if (callId && pendingReactCallIds.delete(callId) && msg?.isError !== true) {
            spokeInCurrentTurn = true;
          }
        }
      } else if (entry.kind === "pi.assistant") {
        if (Array.isArray(entry.model)) {
          for (const message of entry.model) {
            const content = (message as { content?: unknown }).content;
            if (!Array.isArray(content)) continue;
            for (const block of content) {
              const tc = block as { type?: unknown; name?: unknown; id?: unknown } | undefined;
              if (tc?.type === "toolCall" && tc.name === "react" && typeof tc.id === "string") {
                pendingReactCallIds.add(tc.id);
              }
            }
          }
        }
        // Speaker 自反馈（fish.speaker_reply）是 assistant 角色的被动条目：我方发言已由 fish.outbound 单独入账，
        // 这里不计数、不进尾巴，避免换页摘要双计（S1）。
      }
    }

  return counted;
}

async function renderCountedEntries(conversation: Conversation, self: { nickname: string; userId: string } = { nickname: "Elysia", userId: "" }): Promise<CountedEntry[]> {
  return renderCountedEntriesFromView(await conversation.context(ctx), self, loadDefaultMessages());
}

function entryText(model: unknown): string {
  // 只取 text block：主会话 inline 附图（docs/plans/2026-11-01-inline-vision.md）的 image block
  // 在这里被有意丢弃——摘要永远只吃文本，图片随换页退出活跃上下文
  if (!Array.isArray(model)) return "";
  return model
    .map((message) => {
      const content = (message as { content?: unknown }).content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join(" ");
    })
    .filter(Boolean)
    .join("\n");
}

/** 生产观察（T12）：模型错误轮会在活跃链里留下 content 空的 assistant entry（stopReason:error），
 * 重放成噪音。renderCountedEntries / renderTranscript / 换页尾巴都显式跳过它们。 */
function isEmptyErrorAssistant(entry: { kind: string; model?: unknown }): boolean {
  if (entry.kind !== "pi.assistant" || !Array.isArray(entry.model) || entry.model.length === 0) return false;
  return entry.model.every((message) => (message as { stopReason?: unknown }).stopReason === "error") && !entryText(entry.model);
}

export interface MemoryTranscript {
  transcript: string;
  subjects: { subject: string; name: string }[];
  /** 只含群友入站原文：EXPIRE 的逐字证据域（不含鱼自己的发言与主人评价）。 */
  inboundTexts: string[];
}

/**
 * 记忆用文本的单行归一（跨平台兜底）：记忆转录按「一行一条消息」解析说话人，多行入站若原样
 * 进 fish.inbound，群友可用换行伪造「我: …」自述行或另起一行冒充他人。QQ 适配器已在入站折叠空白，
 * 这里在记忆入口统一兜底：剥离 bidi / 零宽等不可见字符 → 全部空白折叠为单空格 → 中和伪造宿主
 * 控制帧的字面标记（[主人] / <system> 等）。先折叠再中和，拆行的「[⏎主人]」也逃不掉。
 * 写入侧 memoryTextOf 与读取侧 renderMemoryTranscriptFromView 共用。
 */
export function normalizeMemoryLine(text: string): string {
  return neutralizeSpoofedHostTags(stripInvisible(text).replace(/\s+/g, " ")).trim();
}

/**
 * 记忆用原始文本：去掉 [卡片#N] 占位与全部 pos: / neg: 直通段（在折叠之前剥离，直通段到文本末尾），
 * 只留普通群友原话，再归一为单行。inbound pipeline 写 fish.inbound 时调用，src/app/state.ts 原路径重导出。
 */
export function memoryTextOf(text: string): string {
  const noCards = text.replace(/\[卡片#\d+\]/g, "");
  return normalizeMemoryLine(splitBypass(noCards)?.clean ?? noCards);
}

/**
 * 记忆抽取专用的原始转录：只读结构化原始 entry（fish.inbound 的 data 与
 * fish.outbound 的 items），带结构化说话人元数据；不读 pi.user / pi.system /
 * fish.gif_ingest / fish.engage_tick / 工具结果 / thinking，也不复用上面宿主拼装
 * 文案的 renderTranscript。改动这个白名单前必读 src/memory/model.ts 的安全边界注释：
 * 混入任何宿主文案都会让「记忆 → 抽取 → 记忆」的自我污染闭环复活。
 * fish.eval（主人评价事件，T6）是唯一的有意新增：从结构化 data 渲染一行评价事实，
 * 决策 11b——评价进抽取白名单、排除摘要。抽取器看到评价行后产出的任何候选照旧
 * 只进待审（savePendingMemories）；kind="feedback" 的 fact 仅由审批链机器装配（T7），
 * 不经抽取器。
 * 主体 id 按 data.chatKey 所在平台派生：wechat 固定 `wechat:<userId>`（不落 name: 兜底），
 * qq（及无会话键的旧 entry）保持既有数字 `qq:<号>` + `name:昵称` 兜底。
 * 读取侧保底（F-1ab1f4f36736）：旧库残留的 fish.inbound / fish.outbound entry 可能带多行文本或多行昵称，
 * 渲染前一律过 normalizeMemoryLine 折叠单行并中和宿主标签，不让换行伪造出「我: …」自述行或冒充他人。
 */
export function renderMemoryTranscriptFromView(view: ContextView, messages: MessageTable = loadDefaultMessages()): MemoryTranscript {
  const selfLine = (text: string): string => renderPromptMessage(messages, "compact_self_speaker_line", { text });
  const lines: string[] = [];
  const subjects = new Map<string, string>();
  const inboundTexts: string[] = [];

  for (const entry of view.entries) {
      // 记忆抽取只读结构化原始 entry（fish.inbound / fish.outbound）；fish.speaker_reply 自反馈绝不进转录，防我方发言双计（S1）
      if (entry.kind === SPEAKER_REPLY_ENTRY_KIND) continue;
      if (entry.kind === MEMORY_INBOUND_KIND) {
        const data = entry.data as Partial<MemoryInbound> | undefined;
        const text = typeof data?.text === "string" ? normalizeMemoryLine(data.text) : "";
        const rawNickname = typeof data?.nickname === "string" ? normalizeMemoryLine(data.nickname) : "";
        const nickname = rawNickname || String(data?.userId ?? "");
        const userId = typeof data?.userId === "string" ? data.userId.trim() : "";
        const platform = typeof data?.chatKey === "string" ? parseChatAddress(data.chatKey)?.platform : undefined;
        const subject = platform === "wechat" && userId
          ? `wechat:${userId}`
          : /^\d{4,12}$/.test(userId) ? `qq:${userId}` : `name:${nickname.slice(0, 20)}`;
        if (!subjects.has(subject)) subjects.set(subject, nickname);
        // 行首 [MM-DD]（T11）：lore 候选的首次出现时间锚点需要说话日期；拿不到可靠时间戳就不标
        if (text) {
          const stamp = dayStamp(entryTimestamp(entry));
          lines.push(`${stamp ? `[${stamp}] ` : ""}${nickname}(${subject}): ${text}`);
          inboundTexts.push(text);
        }
      } else if (entry.kind === "fish.outbound") {
        const data = entry.data as { items?: string[]; at?: unknown } | undefined;
        const stamp = typeof data?.at === "number" ? dayStamp(data.at) : "";
        for (const raw of data?.items ?? []) {
          const text = normalizeMemoryLine(raw);
          if (text) lines.push(`${stamp ? `[${stamp}] ` : ""}${selfLine(text)}`);
        }
      }
    }

  return {
    transcript: lines.join("\n"),
    subjects: [...subjects.entries()].map(([subject, name]) => ({ subject, name })),
    inboundTexts,
  };
}

export async function renderMemoryTranscript(conversation: Conversation): Promise<MemoryTranscript> {
  return renderMemoryTranscriptFromView(await conversation.context(ctx));
}

/** 时间戳 → 本地「MM-DD」：抽取转录行的日期锚点（年份由提示词的 {{today}} 补全）。 */
function dayStamp(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return "";
  const at = new Date(ts);
  return `${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}
