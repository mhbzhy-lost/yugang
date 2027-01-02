/**
 * 前置单跳表情包反应预判与纯内存快速候选召回（方案 3）。
 *
 * 仅在群聊非冷却轮次运行：清洗脱敏最近消息 → 关思考快模型（外层 2500ms 超时、自定义 classifyError 不污染共享熔断器）
 * 输出 1–3 个反应检索词 → 纯内存词面筛选出最多 3 张去重候选图整桶写入按群 LRU 缓存 →
 * 以「短编号 + 完整 caption」（单换行无空行）注入入站尾段，供 say_meme 零盲抽编号直发。
 */
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isGroupChatKey } from "../channel/address.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { ledgerOf, recentMemeFiles } from "../egress/ledger.ts";
import {
  classifyFallbackError,
  runWithModelFallback,
  type FallbackModelRef,
  type ModelCircuitBreaker,
} from "../model/fallback.ts";
import { renderTemplate, requireMessage, type PromptSet } from "../prompt/index.ts";
import { loadMemeIndex, MEME_CAPTION_MAX, type MemeEntry } from "./meme-store.ts";

export interface SuggestedMeme {
  id: string;
  entry: MemeEntry;
}

/** 预判候选引用：兼容 FallbackModelRef，并可选带思考档位（router 链可能配置 low 思考）。 */
export interface MemeSuggestModelRef extends FallbackModelRef {
  readonly thinking?: ModelThinkingLevel;
}

export interface MemeSuggestCacheOptions {
  ttlMs?: number;
  maxBuckets?: number;
}

const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_BUCKETS = 200;
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_MAX_QUERIES = 3;
const DEFAULT_MAX_CANDIDATES = 3;
/**
 * 输出预算：与 ROUTER_MAX_TOKENS 同理，给「低思考模型的 reasoning_content + 短输出」留余量。
 * 线上 deepseek-v4.1-flash-1214（thinking: low）在 maxTokens: 60 下 60 token 全被 thinking 吃满，
 * stop=length 且正文为空；提到 384 后稳定 stop=stop 并输出完整检索词。
 */
const MEME_SUGGEST_MAX_TOKENS = 384;
const PLACEHOLDER_RE = /\[(?:图片|视频|语音|转发合集|合集#\d+)[^\]]*\]/g;
const SUGGEST_TOKEN_RE = /^\[?\s*m(\d+)\s*\]?$/i;

interface CacheBucket {
  at: number;
  byId: Map<string, MemeEntry>;
}

/** 按 conversationId（String 归一）隔离的 LRU 候选桶缓存。 */
export class MemeSuggestCache {
  private readonly ttlMs: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, CacheBucket>();

  constructor(options?: MemeSuggestCacheOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxBuckets = options?.maxBuckets ?? DEFAULT_MAX_BUCKETS;
  }

  set(convId: string | number, items: readonly SuggestedMeme[], now = Date.now()): void {
    const key = String(convId);
    const byId = new Map<string, MemeEntry>();
    for (const item of items) {
      byId.set(item.id.toLowerCase(), item.entry);
    }
    this.buckets.delete(key);
    this.buckets.set(key, { at: now, byId });
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  resolve(convId: string | number, token: string, now = Date.now()): MemeEntry | undefined {
    const match = SUGGEST_TOKEN_RE.exec(token.trim());
    if (!match) return undefined;
    const key = String(convId);
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    if (now - bucket.at > this.ttlMs) {
      this.buckets.delete(key);
      return undefined;
    }
    // LRU touch
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    return bucket.byId.get(`m${match[1]}`);
  }

  clear(convId: string | number): void {
    this.buckets.delete(String(convId));
  }
}

/** 清洗快模型原始输出：去围栏、项目符号与重复项，NONE 返回空数组，最多保留 maxQueries 条。 */
export function parseSuggestQueries(
  raw: string,
  primaryMoods: readonly string[],
  maxQueries = DEFAULT_MAX_QUERIES,
): string[] {
  if (!raw || !raw.trim()) return [];
  const moodSet = new Set(primaryMoods.map((m) => m.trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^```[a-z]*\s*/i, "")
      .replace(/\s*```$/i, "")
      .replace(/^(?:[-*•]|\d+[.)、])\s*/, "")
      .trim();
    if (!line || line === "```") continue;
    if (/^none$/i.test(line)) return [];
    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const firstLower = tokens[0]!.toLowerCase();
    // 若配置了情绪词表，首词必须是有效一级情绪词
    if (moodSet.size > 0 && !moodSet.has(firstLower)) continue;
    const normalized = tokens.slice(0, 4).join(" ");
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(normalized);
    if (out.length >= maxQueries) break;
  }
  return out;
}

/** 纯内存词面打分选出最多 limit 张去重候选表情（零远端 embedding，近期已发降权）。 */
export function selectMemeCandidates(opts: {
  entries: readonly MemeEntry[];
  queries: readonly string[];
  primaryMoods: readonly string[];
  recentFiles?: readonly string[];
  limit?: number;
  random?: () => number;
}): SuggestedMeme[] {
  const limit = opts.limit ?? DEFAULT_MAX_CANDIDATES;
  if (opts.entries.length === 0 || opts.queries.length === 0 || limit <= 0) return [];

  const moodSet = new Set(opts.primaryMoods.map((m) => m.trim().toLowerCase()).filter(Boolean));
  const recentRank = new Map<string, number>();
  if (opts.recentFiles) {
    for (let i = 0; i < opts.recentFiles.length; i++) {
      recentRank.set(opts.recentFiles[i]!, i);
    }
  }
  const rand = opts.random ?? Math.random;
  const picked: SuggestedMeme[] = [];
  const usedFiles = new Set<string>();

  for (const query of opts.queries) {
    if (picked.length >= limit) break;
    const tokens = query
      .split(/\s+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) continue;
    const mood = moodSet.has(tokens[0]!) ? tokens[0]! : undefined;
    const freeTokens = mood ? tokens.slice(1) : tokens;

    let best: { entry: MemeEntry; score: number; recentPenalty: number; tie: number } | undefined;
    for (const entry of opts.entries) {
      if (usedFiles.has(entry.file)) continue;
      const tagsLower = entry.tags.map((t) => t.trim().toLowerCase()).filter(Boolean);
      const captionLower = entry.caption.toLowerCase();

      if (mood && !tagsLower.includes(mood) && !captionLower.includes(mood)) continue;

      let score = mood ? 2 : 0;
      for (const kw of freeTokens) {
        if (!kw) continue;
        if (tagsLower.includes(kw)) score += 4;
        else if (tagsLower.some((t) => t.includes(kw) || kw.includes(t))) score += 2;
        if (captionLower.includes(kw)) score += 2;
      }
      if (score <= 0) continue;

      // 近期发过的文件降权（越小越新鲜越靠后）
      const rIdx = recentRank.get(entry.file);
      const recentPenalty = rIdx === undefined ? 0 : Math.max(1, 20 - rIdx);
      const tie = rand();
      const better =
        !best ||
        score > best.score ||
        (score === best.score && recentPenalty < best.recentPenalty) ||
        (score === best.score && recentPenalty === best.recentPenalty && tie < best.tie);
      if (better) best = { entry, score, recentPenalty, tie };
    }

    if (best) {
      usedFiles.add(best.entry.file);
      picked.push({ id: `m${picked.length + 1}`, entry: best.entry });
    }
  }

  return picked;
}

export interface MemeSuggestEnrichInput {
  kind: "burst" | "shard";
  chatKey: string;
  conversationId?: string;
  texts: readonly (string | undefined)[];
}

export interface MemeSuggestDeps {
  mediaRoot: string;
  prompts: PromptSet;
  cache: MemeSuggestCache;
  candidatesOf: (chatKey: string) => readonly MemeSuggestModelRef[];
  memeCooldownMs: () => number;
  models?: Models;
  circuit?: ModelCircuitBreaker;
  timeoutMs?: number;
  now?: () => number;
  recordUsage?: (chatKey: string, usage: unknown) => void;
  /** 可选脱敏日志（宿主接 console.log）：只打 chatKey / 耗时 / 候选 id，绝不打群友原话。 */
  log?: (message: string) => void;
  /** 可选注入，便于单测替换快模型调用。 */
  invokeModel?: (opts: {
    model: MemeSuggestModelRef;
    prompt: string;
    signal?: AbortSignal;
  }) => Promise<string>;
}

function cleanInputMessages(texts: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of texts) {
    if (!raw) continue;
    const stripped = raw.replace(PLACEHOLDER_RE, " ").trim();
    const cleaned = sanitizeExternalText(stripped, { maxLen: 200 });
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out.slice(-5);
}

export function createMemeSuggestEnricher(
  deps: MemeSuggestDeps,
): (input: MemeSuggestEnrichInput) => Promise<string | undefined> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  return async (input) => {
    if (!isGroupChatKey(input.chatKey)) return undefined;
    if (!input.conversationId) return undefined;
    const convId = String(input.conversationId);

    // 冷却期内零 LLM 调用
    const currentNow = now();
    const lastMemeAt = ledgerOf(convId).lastMemeAt;
    const cooldownMs = deps.memeCooldownMs();
    if (lastMemeAt !== undefined && currentNow - lastMemeAt < cooldownMs) {
      deps.cache.clear(convId);
      return undefined;
    }

    // 纯发图 / 空文本轮次零 LLM 调用
    const cleanedMessages = cleanInputMessages(input.texts);
    if (cleanedMessages.length === 0) {
      deps.cache.clear(convId);
      return undefined;
    }

    const entries = loadMemeIndex(deps.mediaRoot);
    if (entries.length === 0) {
      deps.cache.clear(convId);
      return undefined;
    }

    const candidates = deps.candidatesOf(input.chatKey);
    if (candidates.length === 0) {
      deps.cache.clear(convId);
      return undefined;
    }

    const template = deps.prompts.memeSuggest;
    if (!template) {
      deps.cache.clear(convId);
      return undefined;
    }
    const prompt = renderTemplate(template, {
      moods: deps.prompts.memeTags.join("、"),
      messages: cleanedMessages.map((line) => `- ${line}`).join("\n"),
    });

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    const startedMs = now();
    const elapsed = () => Math.max(0, now() - startedMs);
    const log = deps.log;
    let rawOutput = "";
    try {
      const result = await runWithModelFallback(
        {
          role: "router",
          candidates,
          ...(deps.circuit ? { circuit: deps.circuit } : {}),
          signal: timeoutController.signal,
          label: "meme-suggest",
          classifyError: (err) => {
            if (timeoutController.signal.aborted) {
              return { failover: false, tripWeight: "none", kind: "aborted" };
            }
            const detail = err instanceof Error ? err.message : String(err);
            const status =
              typeof (err as { status?: unknown } | null)?.status === "number"
                ? (err as { status: number }).status
                : undefined;
            const aborted = err instanceof Error && err.name === "AbortError";
            const classified = classifyFallbackError(detail, status, { aborted });
            // 旁路预判永不击穿进程级共享熔断器（保留 failover 以便在超时预算内尝试下一候选）
            return { ...classified, tripWeight: "none" };
          },
        },
        async (ref) => {
          if (deps.invokeModel) {
            return deps.invokeModel({ model: ref, prompt, signal: timeoutController.signal });
          }
          if (!deps.models) throw new Error("meme-suggest: 缺少 models");
          const model = deps.models.getModel(ref.provider, ref.modelId);
          if (!model) throw new Error(`meme-suggest: 模型未登记 ${ref.provider}/${ref.modelId}`);
          const stream = deps.models.streamSimple(
            model,
            { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
            {
              maxTokens: MEME_SUGGEST_MAX_TOKENS,
              signal: timeoutController.signal,
              // 与薄 Router 同口径：候选自带的思考档位（低思考快模型）显式透传，缺省 / off 则不传
              ...(ref.thinking !== undefined && ref.thinking !== "off" ? { reasoning: ref.thinking } : {}),
            },
          );
          let text = "";
          for await (const event of stream) {
            if (event.type === "text_delta") text += event.delta;
            if (event.type === "done" && event.message.usage) {
              deps.recordUsage?.(input.chatKey, event.message.usage);
            }
            if (event.type === "error") {
              throw new Error(event.error.errorMessage ?? "meme-suggest stream error");
            }
          }
          return text;
        },
      );
      rawOutput = result.value;
    } catch {
      // fail-open：预判超时或故障绝不阻断聊天主链，同时清掉旧编号防止跨轮错指
      deps.cache.clear(convId);
      log?.(`meme-suggest ${timeoutController.signal.aborted ? "超时" : "异常"} ${input.chatKey}（${elapsed()}ms，fail-open）`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }

    const queries = parseSuggestQueries(rawOutput, deps.prompts.memeTags);
    if (queries.length === 0) {
      deps.cache.clear(convId);
      log?.(`meme-suggest 跳过 ${input.chatKey}（${elapsed()}ms，无合适候选）`);
      return undefined;
    }

    const picked = selectMemeCandidates({
      entries,
      queries,
      primaryMoods: deps.prompts.memeTags,
      recentFiles: recentMemeFiles(convId),
    });
    if (picked.length === 0) {
      deps.cache.clear(convId);
      log?.(`meme-suggest 跳过 ${input.chatKey}（${elapsed()}ms，无合适候选）`);
      return undefined;
    }

    deps.cache.set(convId, picked, now());
    log?.(
      `meme-suggest 命中 ${input.chatKey}（${elapsed()}ms，候选 ${picked.length} 张：${picked.map((p) => p.id).join(",")}）`,
    );
    const header = requireMessage(deps.prompts.messages, "meme_suggest_header");
    const itemTpl = requireMessage(deps.prompts.messages, "meme_suggest_item");
    const items = picked.map((item) =>
      renderTemplate(itemTpl, {
        id: item.id,
        caption: neutralizeSpoofedHostTags(
          sanitizeExternalText(item.entry.caption, { maxLen: MEME_CAPTION_MAX }),
        ),
      }),
    );
    // 单条自然语言：`手头有贴题的表情包（发图时用 say_meme 传编号即可）：m1 是「…」；m2 是「…」。
    return `${header}${items.join("；")}。`;
  };
}
