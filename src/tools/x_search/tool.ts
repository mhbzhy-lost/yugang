/**
 * x_search —— X / Twitter 检索（融合版：Gemini Google Search + X Syndication 时间线 + FxTwitter 详情）。
 *
 * 三条分支，境外请求全部强制经 7897 代理（未注入 proxyFetch 时由共享客户端 createProxyFetch，绝不直连）：
 *  1. 直拉：query 是合法推文链接且未传 author → fetchFxTweet 拉完整详情（不需要任何搜索配置）；
 *  2. 时间线：传了 author（query 不是推文链接）→ fetchSyndicationTimeline 拉该账号最新推文，
 *     有 query 关键词时按大小写不敏感子词过滤，无命中时说明并附最新推文；
 *  3. 关键词：只传 query → geminiGoogleSearch（Google Search 检索 X 相关讨论），命中真实推文链接
 *     的并发 fetchFxTweet 富化；没有推文链接但有摘要/真实来源时返回清洗摘要 + 解出的真实外网链接。
 * 模型正文里的任何 URL 已在共享客户端剥除；工具输出里只会有 groundingChunks 解出的真实 URL 或
 * FxTwitter / Syndication 的 canonical 推文链接。
 *
 * 轮内额度与 search 同源：scopeKey（主鱼 LiveDoc 轮标识、子代理 jobId）+ 同步原子占位，每轮最多成功 3 次，
 * 空结果/失败/中止释放占位，缺轮标识 fail closed。输出每条只带一条规范 https://x.com/<handle>/status/<id> 链接
 * （供 withSeenLinkHarvest 收割）。
 *
 * 核心执行在导出的纯内核 execXSearchKernel（显式 scopeKey，不读 LiveDoc）：createXSearchTool 只负责从快照派生
 * 轮标识再调用它，异步子代理以 jobId 作 scopeKey 直接复用同一份额度锁。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它）。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { SearchResponseError } from "../../external/deepseek-search.ts";
import {
  FX_DEFAULT_TIMEOUT_MS,
  SYNDICATION_DEFAULT_TIMEOUT_MS,
  XSearchResponseError,
  fetchFxTweet,
  fetchSyndicationTimeline,
  geminiGoogleSearch,
  normalizeXAuthor,
  normalizeXSearchQuery,
  parseXStatusUrl,
  type FxTweetDetail,
  type GeminiSearchConfig,
  type XStatusRef,
} from "../../external/x-search.ts";
import { renderPromptMessage, renderTemplate, requireMessage } from "../../prompt/index.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

// =====================================================================================
// 参数与常量
// =====================================================================================

/** 缺省时间窗（天）：只看最近 30 天；days: 0 不限时间。 */
export const DEFAULT_X_SEARCH_DAYS = 30;
/** days 上限（约 10 年）。 */
export const X_SEARCH_MAX_DAYS = 3650;
/** 返回条数缺省与上限。 */
export const DEFAULT_X_SEARCH_LIMIT = 5;
export const X_SEARCH_LIMIT = 8;
/** 每轮最多成功检索次数（空结果/失败/中止不计数）。 */
export const X_SEARCH_MAX_PER_ROUND = 3;
/** 整次执行（Gemini + FxTwitter / Syndication）的总超时预算；外层工具超时缺省 30s。 */
export const X_SEARCH_TOTAL_TIMEOUT_MS = 24_000;
/** 关键词搜索里 Gemini 阶段的超时上限。 */
export const X_SEARCH_GEMINI_TIMEOUT_MS = 15_000;
/** 富化 / 直拉单条 FxTwitter 的超时上限（与 fetchFxTweet 缺省一致）。 */
export const X_SEARCH_STAGE2_TIMEOUT_MS = FX_DEFAULT_TIMEOUT_MS;
/** 时间线分支 Syndication 的超时上限。 */
export const X_SEARCH_SYNDICATION_TIMEOUT_MS = SYNDICATION_DEFAULT_TIMEOUT_MS;
/** 时间线分支为关键词过滤多拉的条数（过滤前上限）。 */
export const X_SEARCH_TIMELINE_FETCH_LIMIT = 40;

/** args 静态类型：与 schema.json 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface XSearchArgs {
  query?: string;
  author?: string;
  days?: number;
  limit?: number;
}

/** 注入口（测试用）：fetch / 代理地址 / 时钟可替换；缺省走共享客户端 + 环境解析。 */
export interface XSearchToolOptions {
  proxyFetch?: typeof fetch;
  proxyUrl?: string;
  now?: () => number;
}

/** 一条候选：推文引用 + （富化成功时的）详情。 */
export interface XSearchCandidate {
  ref: XStatusRef;
  detail?: FxTweetDetail;
}

/**
 * 时间线关键词过滤：大小写不敏感子词匹配（空关键词全部通过）。导出仅供单测。
 */
export function filterTimelineByQuery(timeline: readonly FxTweetDetail[], query: string): FxTweetDetail[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...timeline];
  return timeline.filter((detail) => detail.text.toLowerCase().includes(needle) || detail.authorName.toLowerCase().includes(needle));
}

/** 渲染一条推文详情：链接只有末尾那条规范 URL。 */
export function renderXTweet(index: number, detail: FxTweetDetail): string {
  const stats = [
    detail.likes !== undefined ? `赞 ${detail.likes}` : undefined,
    detail.retweets !== undefined ? `转 ${detail.retweets}` : undefined,
    detail.replies !== undefined ? `评 ${detail.replies}` : undefined,
    detail.views !== undefined ? `看 ${detail.views}` : undefined,
    detail.mediaSummary,
  ].filter((part): part is string => part !== undefined);
  const noBody = requireMessage(undefined, "x_search_no_text");
  const lines = [`${index}. @${detail.authorHandle} ${detail.authorName} · ${detail.createdAt}`, `   ${detail.text || noBody}`];
  if (detail.quote !== undefined) lines.push(renderPromptMessage(undefined, "x_search_quote", { handle: detail.quote.authorHandle, text: detail.quote.text || noBody }));
  if (stats.length > 0) lines.push(`   ${stats.join(" · ")}`);
  lines.push(`   ${detail.canonicalUrl}`);
  return lines.join("\n");
}

/** 渲染富化结果：单条失败（已删/私密/超时）优雅跳过。 */
export function renderXCandidate(index: number, candidate: XSearchCandidate): string {
  if (candidate.detail === undefined) return "";
  return renderXTweet(index, candidate.detail);
}

/** 关键词搜索的降级输出：清洗摘要 + 真实来源（标题 + URL），最多 limit 条。 */
export function renderGeminiFallback(summary: string, sources: readonly { title: string; url: string }[], limit: number): string {
  const lines: string[] = [];
  if (summary.length > 0) lines.push(summary);
  const picked = sources.slice(0, limit);
  if (picked.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(requireMessage(undefined, "x_search_sources_label"));
    picked.forEach((source, i) => {
      lines.push(`${i + 1}. ${source.title}`);
      lines.push(`   ${source.url}`);
    });
  }
  return lines.join("\n");
}

// =====================================================================================
// 工具注册
// =====================================================================================

/** 会话 → 当前 scopeKey（轮 / 任务）的检索状态（对象身份用于结算时核对仍是本实例）。 */
const X_SEARCHED = new ScopeStateTable<XSearchRoundState>();
type XSearchRoundState = { scopeKey: string; inFlight: number; succeeded: number };

export interface XSearchKernelInput {
  args: XSearchArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 同 XSearchToolOptions：proxyFetch 缺省时由共享客户端内部强制 createProxyFetch（7897），绝不回落成直连 fetch。 */
  proxyFetch?: typeof fetch;
  proxyUrl?: string;
  now?: () => number;
  signal?: AbortSignal;
  /** 本 scope 的搜索次数上限；缺省 X_SEARCH_MAX_PER_ROUND，传 Infinity 时不设上限。 */
  maxCalls?: number;
}

/**
 * x_search 纯内核：参数校验、每轮 3 次额度锁与三条分支（直拉 / 时间线 / 关键词），全靠显式 scopeKey，不读 LiveDoc。
 * 缺 geminiSearch 时关键词分支才抛 x_search_noconfig，直拉与时间线分支不需要它。
 */
export async function execXSearchKernel({ args, scope, deps, proxyFetch, proxyUrl, now, signal, maxCalls }: XSearchKernelInput): Promise<KernelTextOutput> {
  const messages = deps.prompts.messages;
  const rawQuery = typeof args.query === "string" ? args.query : "";
  const authorArg = args.author;
  const author = authorArg === undefined ? undefined : normalizeXAuthor(String(authorArg));
  // 参数校验：author（若传）必须合法；days / limit 整数且在范围内。
  if (authorArg !== undefined && author === undefined) {
    throw new Error(messages["x_search_author"] ?? "x_search_author");
  }
  const days = args.days ?? DEFAULT_X_SEARCH_DAYS;
  if (!Number.isInteger(days) || days < 0 || days > X_SEARCH_MAX_DAYS) {
    throw new Error(messages["x_search_bad_days"] ?? "x_search_bad_days");
  }
  const limit = args.limit ?? DEFAULT_X_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > X_SEARCH_LIMIT) {
    throw new Error(messages["x_search_bad_limit"] ?? "x_search_bad_limit");
  }

  const direct = parseXStatusUrl(rawQuery.trim());
  if (direct !== undefined && authorArg !== undefined) {
    throw new Error(messages["x_search_author"] ?? "x_search_author");
  }
  // 分支判定：直拉（推文链接且无 author）/ 时间线（有 author）/ 关键词搜索
  const query = direct === undefined ? normalizeXSearchQuery(rawQuery) : rawQuery.trim();
  if (direct === undefined && author === undefined && (query.length < 1 || query.length > 80)) {
    throw new Error(messages["x_search_query"] ?? "x_search_query");
  }
  if (direct === undefined && author !== undefined && rawQuery.trim().length > 0 && (query.length < 1 || query.length > 80)) {
    throw new Error(messages["x_search_query"] ?? "x_search_query");
  }
  if (direct === undefined && author === undefined && !deps.geminiSearch) {
    throw new Error(messages["x_search_noconfig"] ?? "x_search_noconfig");
  }

  // 每轮限 3 次：scopeKey 与 search / 出口工具同源。缺轮标识时拒绝，避免无法绑定额度。
  const round = scope.round;
  if (round === undefined || round === null) {
    throw new Error(messages["x_search_round_missing"] ?? "x_search_round_missing");
  }
  // 检查与占位之间没有 await：同一会话/轮的并发调用在任何 await 前同步占位，超额立即拒。maxCalls === Infinity 时不设上限。
  const unlimited = maxCalls === Infinity;
  const limitCalls = unlimited
    ? Infinity
    : (maxCalls !== undefined && Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : X_SEARCH_MAX_PER_ROUND);
  const state = unlimited
    ? undefined
    : X_SEARCHED.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, inFlight: 0, succeeded: 0 }));
  if (state && state.inFlight + state.succeeded >= limitCalls) {
    throw new Error(messages["x_search_used"] ?? "x_search_used");
  }
  if (state) state.inFlight += 1;
  const entry = state;
  let settled = false;
  const settle = (ok: boolean): void => {
    if (settled || !entry) return;
    settled = true;
    if (X_SEARCHED.get(scope.conversationId, scope.scopeKey) !== entry) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (ok) {
      entry.succeeded += 1;
    } else if (entry.inFlight === 0 && entry.succeeded === 0) {
      X_SEARCHED.delete(scope.conversationId, scope.scopeKey);
    }
  };

  const fxOptions = {
    ...(proxyFetch !== undefined ? { fetch: proxyFetch } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
  };
  const label = direct !== undefined ? `x.com/${direct.handle}/status/${direct.tweetId}` : author !== undefined ? `@${author}${query.length > 0 ? ` ${query}` : ""}` : query;
  const failed = (error: unknown): Error =>
    new Error(renderTemplate(messages["x_search_failed"] ?? "x_search_failed", {
      query: label,
      reason: error instanceof Error ? error.message : String(error),
    }));
  const startedAt = Date.now();
  const remaining = (): number => X_SEARCH_TOTAL_TIMEOUT_MS - (Date.now() - startedAt);

  try {
    // ---------- 分支 1：推文链接直拉 ----------
    if (direct !== undefined) {
      let detail: FxTweetDetail;
      try {
        detail = await fetchFxTweet({ ...direct, ...fxOptions, timeoutMs: X_SEARCH_STAGE2_TIMEOUT_MS, signal });
      } catch (error) {
        if (!(error instanceof XSearchResponseError)) throw error;
        throw failed(error);
      }
      settle(true);
      return { output: [{ type: "text", text: renderXTweet(1, detail) }] };
    }

    // ---------- 分支 2：author 时间线 ----------
    if (author !== undefined) {
      let timeline: FxTweetDetail[];
      try {
        timeline = await fetchSyndicationTimeline({
          handle: author,
          limit: query.length > 0 ? X_SEARCH_TIMELINE_FETCH_LIMIT : limit,
          ...fxOptions,
          timeoutMs: Math.min(X_SEARCH_SYNDICATION_TIMEOUT_MS, Math.max(1, remaining())),
          signal,
        });
      } catch (error) {
        if (!(error instanceof XSearchResponseError)) throw error;
        throw failed(error);
      }
      const matched = filterTimelineByQuery(timeline, query);
      if (matched.length === 0 && query.length === 0) {
        settle(false);
        return { output: [{ type: "text", text: renderTemplate(messages["x_search_timeline_empty"] ?? "x_search_timeline_empty", { author }) }] };
      }
      settle(true);
      const body = (matched.length > 0 ? matched : timeline.slice(0, limit)).map((detail, i) => renderXTweet(i + 1, detail)).join("\n\n");
      if (matched.length > 0) return { output: [{ type: "text", text: body }] };
      return {
        output: [{
          type: "text",
          text: `${renderTemplate(messages["x_search_timeline_nofilter"] ?? "x_search_timeline_nofilter", { author, query })}\n\n${body}`,
        }],
      };
    }

    // ---------- 分支 3：Gemini Google Search 关键词检索 ----------
    const geminiConfig: GeminiSearchConfig = deps.geminiSearch!;
    const searched = await geminiGoogleSearch({
      config: geminiConfig,
      query,
      days,
      timeoutMs: Math.min(X_SEARCH_GEMINI_TIMEOUT_MS, Math.max(1, remaining())),
      signal,
      ...(now ? { now } : {}),
      ...(proxyFetch !== undefined ? { fetch: proxyFetch, redirectFetch: proxyFetch } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    });
    if (searched.statusRefs.length > 0) {
      if (signal?.aborted) throw signal.reason;
      const perItem = Math.min(X_SEARCH_STAGE2_TIMEOUT_MS, Math.max(1, remaining()));
      const enriched = await Promise.all(
        searched.statusRefs.slice(0, limit).map(async (ref): Promise<XSearchCandidate> => {
          try {
            return { ref, detail: await fetchFxTweet({ ...ref, ...fxOptions, timeoutMs: perItem, signal }) };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            return { ref, detail: undefined };
          }
        }),
      );
      const rendered = enriched.filter((c) => c.detail !== undefined).map((c, i) => renderXCandidate(i + 1, c)).join("\n\n");
      if (rendered.length > 0) {
        settle(true);
        const extra = searched.sources.filter((s) => parseXStatusUrl(s.url) === undefined).slice(0, limit);
        const tail = extra.length > 0 ? `\n\n${renderGeminiFallback("", extra, limit)}` : "";
        return { output: [{ type: "text", text: rendered + tail }] };
      }
      // 推文全部拉不到：降级为摘要 + 来源
    }
    if (searched.summary.length > 0 || searched.sources.length > 0) {
      settle(true);
      const text = renderGeminiFallback(searched.summary, searched.sources, limit);
      if (text.length > 0) {
        return { output: [{ type: "text", text: `${messages["x_search_summary_header"] ?? ""}\n${text}`.trim() }] };
      }
    }
    settle(false);
    return { output: [{ type: "text", text: messages["x_search_empty"] ?? "x_search_empty" }] };
  } catch (error) {
    settle(false);
    // x_search_used / x_search_failed 在请求前或翻译后抛出；AbortError 与网络异常原样透出。
    if (!(error instanceof SearchResponseError)) throw error;
    throw failed(error);
  }
}

/**
 * x_search 工具：模型侧只见 TOOL.md；执行侧是上面的三条分支。
 * factory 本体不写 deferred（主鱼工具面全静态 eager）；缺 geminiSearch 仍注册，
 * 关键词分支执行时才抛 x_search_noconfig，直拉与时间线分支不需要它。
 */
export function createXSearchTool(manifest: ToolManifest, deps: ToolPackageDeps, options: XSearchToolOptions = {}): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<XSearchArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一把 scopeKey 额度锁
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const proxyUrl = options.proxyUrl ?? deps.xSearchProxy;
      return execXSearchKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        ...(options.proxyFetch !== undefined ? { proxyFetch: options.proxyFetch } : {}),
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        ...(options.now ? { now: options.now } : {}),
        signal: context?.abortSignal,
      });
    },
  });
}
