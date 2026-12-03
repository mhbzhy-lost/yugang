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
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { LiveDoc, defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { SearchResponseError, cleanSearchText, deepseekSearch } from "../../external/deepseek-search.ts";
import { geminiGoogleSearch } from "../../external/x-search.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 每会话每轮允许成功搜索的最大次数（cn 与 global 共享）。 */
export const SEARCH_MAX_PER_ROUND = 3;

/** args 静态类型：与 schema.json 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface SearchArgs {
  query: string;
  scope?: "cn" | "global";
}

const SEARCHED = new Map<ConversationId, SearchRoundState>(); // conversationId → 当前轮搜索状态

/** 当前轮搜索状态：对象身份用于结算时核对仍是本轮实例，避免跨轮误改。 */
type SearchRoundState = { round: unknown; inFlight: number; succeeded: number };

/** 注入口：fetch / redirectFetch / proxyUrl 可替换供测试，线上未注入时由底层客户端按配置走直连或 7897 代理。 */
export interface SearchToolOptions {
  fetch?: typeof fetch;
  redirectFetch?: typeof fetch;
  proxyUrl?: string;
}

export function createSearchTool(manifest: ToolManifest, deps: ToolPackageDeps, options: SearchToolOptions = {}): ToolRegistration {
  const count = 4;
  const timeoutMs = 20_000;
  const proxyUrl = options.proxyUrl ?? deps.xSearchProxy;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SearchArgs>(manifest),
    execute: async (args, api, context) => {
      const query = args.query.trim();
      if (!query || query.length > 128) {
        throw new Error(deps.prompts.messages["search_query"] ?? "query 长度不对");
      }
      const scope = args.scope ?? "cn";
      if (scope !== "cn" && scope !== "global") {
        throw new Error(deps.prompts.messages["search_scope"] ?? "scope 只能填 cn 或 global");
      }
      if (scope === "cn" && !deps.searchKey) {
        throw new Error(deps.prompts.messages["search_nokey"] ?? "没有配置搜索凭据");
      }
      if (scope === "global" && !deps.geminiSearch) {
        throw new Error(deps.prompts.messages["search_global_noconfig"] ?? "没有配置外网 Google 搜索通道");
      }

      // 每轮限 3 次：轮标识与出口工具的轮计数同源。缺轮标识时拒绝联网，避免无法绑定额度。
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      if (round === undefined || round === null) {
        throw new Error(deps.prompts.messages["search_round_missing"] ?? "当前轮次不可用，无法搜索");
      }

      // 检查与占位之间没有 await：同一会话/轮的并发调用在任何 await 前同步占位，超额立即拒。
      let state = SEARCHED.get(api.conversationId);
      if (state === undefined || !Object.is(state.round, round)) {
        state = { round, inFlight: 0, succeeded: 0 };
        SEARCHED.set(api.conversationId, state);
      }
      if (state.inFlight + state.succeeded >= SEARCH_MAX_PER_ROUND) {
        throw new Error(deps.prompts.messages["search_used"] ?? "这一轮搜满了");
      }
      state.inFlight += 1;
      const entry = state;
      let settled = false;
      const settle = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (SEARCHED.get(api.conversationId) !== entry) return;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        if (ok) {
          entry.succeeded += 1;
        } else if (entry.inFlight === 0 && entry.succeeded === 0) {
          SEARCHED.delete(api.conversationId);
        }
      };

      try {
        if (scope === "global") {
          const searched = await geminiGoogleSearch({
            config: deps.geminiSearch!,
            query,
            mode: "web",
            timeoutMs,
            signal: context?.abortSignal,
            ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
            ...(options.redirectFetch !== undefined ? { redirectFetch: options.redirectFetch } : {}),
            ...(proxyUrl !== undefined ? { proxyUrl } : {}),
          });
          const sources = searched.sources.slice(0, 5);
          if (searched.summary.length === 0 && sources.length === 0) {
            settle(false);
            return { output: [{ type: "text", text: "没搜到相关结果" }] };
          }
          settle(true);
          try {
            deps.onSearchSuccess?.({
              conversationId: api.conversationId,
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
          return { output: [{ type: "text", text: parts.join("\n\n") }] };
        }

        const results = await deepseekSearch({
          apiKey: deps.searchKey!,
          query,
          count,
          timeoutMs,
          signal: context?.abortSignal,
          fetch: options.fetch,
        });
        const list = results.map((r) => ({
          title: cleanSearchText(r.rawTitle, 80),
          url: r.url,
          brief: cleanSearchText(r.rawSummary, 300) || cleanSearchText(r.rawSnippet, 300),
        }));
        if (list.length === 0) {
          settle(false);
          return { output: [{ type: "text", text: "没搜到相关结果" }] };
        }
        settle(true);
        try {
          deps.onSearchSuccess?.({
            conversationId: api.conversationId,
            round,
            query,
            results: list,
          });
        } catch {
          // 通用观察回调异常不得影响搜索主返回
        }
        const text = list
          .map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${r.brief}`)
          .join("\n\n");
        return { output: [{ type: "text", text }] };
      } catch (error) {
        settle(false);
        // search_used 在请求前抛出；AbortError 与网络异常也必须原样透出，不能伪装成 search_failed。
        if (!(error instanceof SearchResponseError)) throw error;
        throw new Error(renderTemplate(deps.prompts.messages["search_failed"] ?? "搜索没成功，换个说法或直接说不知道", { query }));
      }
    },
  });
}