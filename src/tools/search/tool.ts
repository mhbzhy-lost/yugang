/**
 * search —— 联网搜索（DeepSeek Search API）。
 *
 * 窄接口：只搜关键词，返回标题/链接/摘要；不抓正文、不打开网页。
 * HTTP 客户端、响应封顶校验与取消信号合成在共享模块 src/external/deepseek-search.ts
 * （bili_search 同源复用）；本文件只保留 search 自己的截断/选优与轮内额度：
 * 标题 cleanSearchText(rawTitle, 80)，brief 保持 summary || snippet 优先序（各 300 字）。
 * 一轮最多成功 3 次：请求前同步原子占位（inFlight + succeeded >= SEARCH_MAX_PER_ROUND 立即拒），
 * 空结果/失败仅释放自己占位（不抹掉同轮已成功计数），成功提交计数并触发通用 onSearchSuccess；
 * 缺轮标识 fail closed。
 *
 * 核心执行在导出的纯内核 execSearchKernel（显式 scopeKey，不读 LiveDoc）：createSearchTool 只负责从快照派生
 * 轮标识再调用它，异步子代理以 jobId 作 scopeKey 直接复用同一份额度锁。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { SearchResponseError, cleanSearchText, deepseekSearch } from "../../external/deepseek-search.ts";
import { geminiGoogleSearch } from "../../external/x-search.ts";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 每会话每轮允许成功搜索的最大次数（cn 与 global 共享）。 */
export const SEARCH_MAX_PER_ROUND = 3;

/** args 静态类型：与 schema.json 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface SearchArgs {
  query: string;
  scope?: "cn" | "global";
}

/** 会话 → 当前 scopeKey（轮 / 任务）的搜索状态；对象身份用于结算时核对仍是本实例，避免跨轮误改。 */
type SearchRoundState = { scopeKey: string; inFlight: number; succeeded: number };
const SEARCHED = new ScopeStateTable<SearchRoundState>();

/** 注入口：fetch / redirectFetch / proxyUrl 可替换供测试，线上未注入时由底层客户端按配置走直连或 7897 代理。 */
export interface SearchToolOptions {
  fetch?: typeof fetch;
  redirectFetch?: typeof fetch;
  proxyUrl?: string;
}

export interface SearchKernelInput {
  args: SearchArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 同 SearchToolOptions：缺省由底层客户端按配置走直连或代理。 */
  fetch?: typeof fetch;
  redirectFetch?: typeof fetch;
  proxyUrl?: string;
  signal?: AbortSignal;
  /** 本 scope 的搜索次数上限；缺省 SEARCH_MAX_PER_ROUND（主鱼与调研子代理共用），新闻编辑每期单独放宽。 */
  maxCalls?: number;
  /** 为 true 且未配 geminiSearch 但有 searchKey 时，scope="global" 透明回落 DeepSeek 搜索并附提示；缺省 false（保持 fail-closed）。 */
  fallbackGlobalToCn?: boolean;
}

/**
 * search 纯内核：参数校验、每轮 3 次额度锁、cn / global 两条通道与回执渲染，全靠显式 scopeKey，不读 LiveDoc。
 * 额外显式返回 `verifiedUrls`（与渲染给模型的链接逐条一致、保序去重）：`/coding` 直通运行器只从工具显式返回值收集
 * 可出站链接，绝不从文本正则提取；主鱼出口工具仍走通用 `withSeenLinkHarvest`，该字段对其无影响。
 */
export async function execSearchKernel({ args, scope, deps, fetch, redirectFetch, proxyUrl, signal, maxCalls, fallbackGlobalToCn }: SearchKernelInput): Promise<KernelTextOutput & { readonly verifiedUrls: readonly string[] }> {
  const count = 4;
  const timeoutMs = 20_000;
  const conversationId = scope.conversationId as ConversationId;
  const query = args.query.trim();
  if (!query || query.length > 128) {
    throw new Error(requireMessage(deps.prompts.messages, "search_query"));
  }
  const searchScope = args.scope ?? "cn";
  if (searchScope !== "cn" && searchScope !== "global") {
    throw new Error(requireMessage(deps.prompts.messages, "search_scope"));
  }
  if (searchScope === "cn" && !deps.searchKey) {
    throw new Error(requireMessage(deps.prompts.messages, "search_nokey"));
  }
  const useGlobalFallbackCn = searchScope === "global" && !deps.geminiSearch && fallbackGlobalToCn === true && Boolean(deps.searchKey);
  if (searchScope === "global" && !deps.geminiSearch && !useGlobalFallbackCn) {
    throw new Error(requireMessage(deps.prompts.messages, "search_global_noconfig"));
  }

  // 每轮限 3 次：scopeKey 与出口工具的轮计数同源（主鱼 = 轮标识，子代理 = jobId）。缺轮标识时拒绝联网，避免无法绑定额度。
  const round = scope.round;
  if (round === undefined || round === null) {
    throw new Error(requireMessage(deps.prompts.messages, "search_round_missing"));
  }

  // 检查与占位之间没有 await：同一会话/轮的并发调用在任何 await 前同步占位，超额立即拒。maxCalls === Infinity 时不设上限。
  const unlimited = maxCalls === Infinity;
  const limit = unlimited
    ? Infinity
    : (maxCalls !== undefined && Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : SEARCH_MAX_PER_ROUND);
  const state = unlimited
    ? undefined
    : SEARCHED.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, inFlight: 0, succeeded: 0 }));
  if (state && state.inFlight + state.succeeded >= limit) {
    throw new Error(requireMessage(deps.prompts.messages, "search_used"));
  }
  if (state) state.inFlight += 1;
  const entry = state;
  let settled = false;
  const settle = (ok: boolean): void => {
    if (settled || !entry) return;
    settled = true;
    if (SEARCHED.get(scope.conversationId, scope.scopeKey) !== entry) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (ok) {
      entry.succeeded += 1;
    } else if (entry.inFlight === 0 && entry.succeeded === 0) {
      SEARCHED.delete(scope.conversationId, scope.scopeKey);
    }
  };

  try {
    if (searchScope === "global" && !useGlobalFallbackCn) {
      const searched = await geminiGoogleSearch({
        config: deps.geminiSearch!,
        query,
        mode: "web",
        timeoutMs,
        signal,
        ...(fetch !== undefined ? { fetch } : {}),
        ...(redirectFetch !== undefined ? { redirectFetch } : {}),
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
      });
      const sources = searched.sources.slice(0, 5);
      if (searched.summary.length === 0 && sources.length === 0) {
        settle(false);
        return { output: [{ type: "text", text: requireMessage(deps.prompts.messages, "search_no_result") }], verifiedUrls: [] };
      }
      settle(true);
      try {
        deps.onSearchSuccess?.({
          conversationId,
          round,
          query,
          results: sources.map((s) => ({ title: s.title, url: s.url, brief: "" })),
        });
      } catch {
        // 通用观察回调异常不得影响搜索主返回
      }
      const parts: string[] = [];
      if (searched.summary.length > 0) parts.push(searched.summary);
      if (sources.length > 0) {
        parts.push(sources.map((s, i) => `${i + 1}. ${s.title}\n${s.url}`).join("\n\n"));
      }
      return { output: [{ type: "text", text: parts.join("\n\n") }], verifiedUrls: [...new Set(sources.map((s) => s.url))] };
    }

    const results = await deepseekSearch({
      apiKey: deps.searchKey!,
      query,
      count,
      timeoutMs,
      signal,
      fetch,
    });
    const list = results.map((r) => ({
      title: cleanSearchText(r.rawTitle, 80),
      url: r.url,
      brief: cleanSearchText(r.rawSummary, 300) || cleanSearchText(r.rawSnippet, 300),
    }));
    if (list.length === 0) {
      settle(false);
      const emptyText = requireMessage(deps.prompts.messages, "search_no_result");
      const text = useGlobalFallbackCn
        ? `${requireMessage(deps.prompts.messages, "search_global_fallback_cn")}\n${emptyText}`
        : emptyText;
      return { output: [{ type: "text", text }], verifiedUrls: [] };
    }
    settle(true);
    try {
      deps.onSearchSuccess?.({
        conversationId,
        round,
        query,
        results: list,
      });
    } catch {
      // 通用观察回调异常不得影响搜索主返回
    }
    const body = list
      .map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${r.brief}`)
      .join("\n\n");
    const text = useGlobalFallbackCn
      ? `${requireMessage(deps.prompts.messages, "search_global_fallback_cn")}\n\n${body}`
      : body;
    return { output: [{ type: "text", text }], verifiedUrls: [...new Set(list.map((r) => r.url))] };
  } catch (error) {
    settle(false);
    // search_used 在请求前抛出；AbortError 与网络异常也必须原样透出，不能伪装成 search_failed。
    if (!(error instanceof SearchResponseError)) throw error;
    throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "search_failed"), { query }));
  }
}

export function createSearchTool(manifest: ToolManifest, deps: ToolPackageDeps, options: SearchToolOptions = {}): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SearchArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一把 scopeKey 额度锁
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const proxyUrl = options.proxyUrl ?? deps.xSearchProxy;
      return execSearchKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.redirectFetch !== undefined ? { redirectFetch: options.redirectFetch } : {}),
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        signal: context?.abortSignal,
      });
    },
  });
}
