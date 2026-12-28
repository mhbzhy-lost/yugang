/**
 * Worker-side stateless `read_stream`, `grep_stream`, and `video` tool kernels.
 * Zero LiveDoc / subId dependency; strictly scoped to a single `chatKey` with per-run query budgets.
 */
import { randomBytes } from "node:crypto";
import { getBiliClient, type BiliClient } from "../external/bili-client.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { biliVideoBvidOfUrl, biliVideoUrl } from "../external/video-links.ts";
import { queryChatlogHistory } from "../records/chatlog-query.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";

/** `read_stream` 与 `grep_stream` 共用的每轮查询预算（与 TOOL.md 一致）。 */
const DEFAULT_MAX_QUERIES_PER_RUN = 3;
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 30;
const DEFAULT_DAYS = 7;
const B23_SHORT_RE = /https?:\/\/b23\.tv\/[A-Za-z0-9]+/i;

/**
 * 群聊原话是外部不可信数据：整段用 `<untrusted_chat_history>` 围栏包裹（同 recall_messages），
 * 正文经 neutralizeSpoofedHostTags 中和伪造宿主标签，里面的 URL 不进出站白名单。
 */
function fenceChatHistory(lines: readonly string[]): string {
  return `<untrusted_chat_history id="${randomBytes(2).toString("hex")}">\n${lines.join("\n")}\n</untrusted_chat_history>`;
}

/** fromSeq 越界（非整数 / <1 / >total）返回错误文案；省略或合法返回 undefined。 */
function fromSeqError(raw: unknown, total: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || Math.trunc(raw) !== raw || raw < 1 || raw > total) {
    return `stream_from_seq_out_of_range: minSeq=1 maxSeq=${total}`;
  }
  return undefined;
}

function chatItemLine(item: { sortAt: number; msgId?: string; kind: string; from: string; text: string }, extra: Record<string, number>): string {
  return JSON.stringify({
    ...extra,
    at: formatIsoShort(item.sortAt),
    ...(item.msgId ? { id: item.msgId } : {}),
    kind: item.kind,
    from: neutralizeSpoofedHostTags(item.from),
    text: neutralizeSpoofedHostTags(item.text),
  });
}

export interface CreateWorkerStreamToolsOptions {
  readonly chatKey: string;
  readonly chatlogRoot: string;
  readonly recallRoot?: string;
  readonly maxQueriesPerRun?: number;
  readonly manifests: ReadonlyMap<string, ToolManifest>;
  readonly now?: () => number;
}

function clampLimit(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(MAX_READ_LIMIT, Math.max(1, Math.trunc(raw)));
}

function formatIsoShort(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function createWorkerStreamTools(opts: CreateWorkerStreamToolsOptions): SubagentTool[] {
  const maxQueries = Math.max(1, opts.maxQueriesPerRun ?? DEFAULT_MAX_QUERIES_PER_RUN);
  let usedQueries = 0;

  const consumeBudget = (): SubagentToolResult | undefined => {
    if (usedQueries >= maxQueries) {
      return { isError: true, text: `stream_query_budget_exceeded: limit=${maxQueries}` };
    }
    usedQueries += 1;
    return undefined;
  };

  const readManifest = opts.manifests.get("read_stream");
  const grepManifest = opts.manifests.get("grep_stream");
  const out: SubagentTool[] = [];

  if (readManifest) {
    out.push({
      name: readManifest.name,
      description: readManifest.description,
      parameters: readManifest.parameters as SubagentTool["parameters"],
      async execute(args): Promise<SubagentToolResult> {
        const limit = clampLimit(args?.limit, DEFAULT_READ_LIMIT);
        // limit=1 读单条完整原文：不按 240 字截断
        const res = queryChatlogHistory({
          chatlogRoot: opts.chatlogRoot,
          ...(opts.recallRoot ? { recallRoot: opts.recallRoot } : {}),
          chatKey: opts.chatKey,
          days: DEFAULT_DAYS,
          limit: MAX_READ_LIMIT,
          ...(limit === 1 ? { textMax: Number.MAX_SAFE_INTEGER } : {}),
          ...(opts.now ? { now: opts.now() } : {}),
        });
        const total = res.items.length;
        // 先校验越界（不扣预算），再消耗预算
        const outOfRange = fromSeqError(args?.fromSeq, total);
        if (outOfRange) return { isError: true, text: outOfRange };
        const denied = consumeBudget();
        if (denied) return denied;
        if (total === 0) return { text: fenceChatHistory([JSON.stringify({ meta: { mode: "read", count: 0, total: 0 } })]) };
        const startIdx = typeof args?.fromSeq === "number" ? args.fromSeq - 1 : Math.max(0, total - limit);
        const slice = res.items.slice(startIdx, startIdx + limit);
        const lines = [
          JSON.stringify({ meta: { mode: "read", fromSeq: startIdx + 1, toSeq: startIdx + slice.length, total, count: slice.length } }),
          ...slice.map((item, i) => chatItemLine(item, { seq: startIdx + i + 1 })),
        ];
        return { text: fenceChatHistory(lines) };
      },
    });
  }

  if (grepManifest) {
    out.push({
      name: grepManifest.name,
      description: grepManifest.description,
      parameters: grepManifest.parameters as SubagentTool["parameters"],
      async execute(args): Promise<SubagentToolResult> {
        const rawQuery = typeof args?.query === "string" ? args.query.trim() : "";
        if (!rawQuery) return { isError: true, text: "grep_stream_empty_query" };
        const limit = clampLimit(args?.limit, DEFAULT_READ_LIMIT);
        const denied = consumeBudget();
        if (denied) return denied;
        const res = queryChatlogHistory({
          chatlogRoot: opts.chatlogRoot,
          ...(opts.recallRoot ? { recallRoot: opts.recallRoot } : {}),
          chatKey: opts.chatKey,
          query: rawQuery,
          days: DEFAULT_DAYS,
          limit,
          ...(limit === 1 ? { textMax: Number.MAX_SAFE_INTEGER } : {}),
          ...(opts.now ? { now: opts.now() } : {}),
        });
        if (res.items.length === 0) {
          return { text: fenceChatHistory([JSON.stringify({ meta: { mode: "grep", query: rawQuery, count: 0 } })]) };
        }
        const lines = [
          JSON.stringify({ meta: { mode: "grep", query: rawQuery, count: res.items.length } }),
          ...res.items.map((item, i) => chatItemLine(item, { idx: i + 1 })),
        ];
        return { text: fenceChatHistory(lines) };
      },
    });
  }

  return out;
}

export interface CreateWorkerVideoToolOptions {
  readonly manifest: ToolManifest;
  readonly biliClient?: Pick<BiliClient, "view" | "hotReplies" | "danmakuXml">;
  readonly fetchImpl?: typeof fetch;
}

async function expandB23ShortUrl(shortUrl: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  const res = await fetchImpl(shortUrl, {
    method: "GET",
    redirect: "follow",
    signal,
    headers: { "user-agent": "Mozilla/5.0" },
  });
  const finalUrl = res.url || shortUrl;
  await res.body?.cancel().catch(() => undefined);
  return finalUrl;
}

function formatSeconds(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function createWorkerVideoTool(opts: CreateWorkerVideoToolOptions): SubagentTool {
  const client = opts.biliClient ?? getBiliClient();
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    name: opts.manifest.name,
    description: opts.manifest.description,
    parameters: opts.manifest.parameters as SubagentTool["parameters"],
    async execute(args, ctx): Promise<SubagentToolResult> {
      const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
      if (!rawUrl) return { isError: true, text: "worker_video_requires_url" };

      let resolved = rawUrl;
      const shortMatch = B23_SHORT_RE.exec(rawUrl);
      if (shortMatch) {
        try {
          resolved = await expandB23ShortUrl(shortMatch[0], fetchImpl, ctx.signal);
        } catch {
          return { isError: true, text: "worker_video_b23_expand_failed" };
        }
      }

      const bvid = biliVideoBvidOfUrl(resolved);
      if (!bvid) return { isError: true, text: "worker_video_unsupported_url" };

      try {
        const info = await client.view(bvid, ctx.signal);
        const canonical = biliVideoUrl(info.bvid || bvid);
        const title = sanitizeExternalText(info.title ?? "", { maxLen: 120 });
        const owner = sanitizeExternalText(info.owner?.name ?? "", { maxLen: 40 });
        const desc = sanitizeExternalText(info.desc ?? "", { maxLen: 240 });
        const lines: string[] = [
          `url: ${canonical}`,
          `title: ${title}`,
          `author: ${owner}`,
          `duration: ${formatSeconds(info.durationSeconds ?? 0)}`,
        ];
        if (info.stat) {
          lines.push(`stats: views=${info.stat.view ?? 0}, likes=${info.stat.like ?? 0}, danmaku=${info.stat.danmaku ?? 0}, replies=${info.stat.reply ?? 0}`);
        }
        if (desc) lines.push(`desc: ${desc}`);

        if (args?.withComments !== false && info.aid) {
          const replies = await client.hotReplies(info.aid, 1, ctx.signal).catch(() => []);
          if (replies.length > 0) {
            lines.push(
              "top_replies:",
              ...replies.slice(0, 5).map((r) => `- ${sanitizeExternalText(r.message, { maxLen: 80 })}`),
            );
          }
        }
        return {
          text: lines.join("\n"),
          verifiedUrls: [canonical],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, text: `worker_video_fetch_failed: ${msg}` };
      }
    },
  };
}
