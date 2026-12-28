/**
 * Worker-side stateless `read_stream`, `grep_stream`, and `video` tool kernels.
 * Zero LiveDoc / subId dependency; strictly scoped to a single `chatKey` with per-run query budgets.
 */
import { getBiliClient, type BiliClient } from "../external/bili-client.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { biliVideoBvidOfUrl, biliVideoUrl } from "../external/video-links.ts";
import { queryChatlogHistory } from "../records/chatlog-query.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";

const DEFAULT_MAX_QUERIES_PER_RUN = 6;
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 30;
const DEFAULT_DAYS = 7;
const B23_SHORT_RE = /https?:\/\/b23\.tv\/[A-Za-z0-9]+/i;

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
        const denied = consumeBudget();
        if (denied) return denied;
        const limit = clampLimit(args?.limit, DEFAULT_READ_LIMIT);
        const fromSeq = typeof args?.fromSeq === "number" && Number.isFinite(args.fromSeq) && args.fromSeq >= 1
          ? Math.trunc(args.fromSeq)
          : undefined;
        const res = queryChatlogHistory({
          chatlogRoot: opts.chatlogRoot,
          ...(opts.recallRoot ? { recallRoot: opts.recallRoot } : {}),
          chatKey: opts.chatKey,
          days: DEFAULT_DAYS,
          limit: MAX_READ_LIMIT,
          ...(opts.now ? { now: opts.now() } : {}),
        });
        const total = res.items.length;
        if (total === 0) return { text: JSON.stringify({ meta: { mode: "read", count: 0, total: 0 } }) };
        const startIdx = fromSeq !== undefined ? Math.min(Math.max(0, fromSeq - 1), total) : Math.max(0, total - limit);
        const slice = res.items.slice(startIdx, startIdx + limit);
        const lines = [
          JSON.stringify({ meta: { mode: "read", fromSeq: startIdx + 1, toSeq: startIdx + slice.length, total, count: slice.length } }),
          ...slice.map((item, i) =>
            JSON.stringify({
              seq: startIdx + i + 1,
              at: formatIsoShort(item.sortAt),
              ...(item.msgId ? { id: item.msgId } : {}),
              kind: item.kind,
              from: item.from,
              text: item.text,
            }),
          ),
        ];
        return { text: lines.join("\n") };
      },
    });
  }

  if (grepManifest) {
    out.push({
      name: grepManifest.name,
      description: grepManifest.description,
      parameters: grepManifest.parameters as SubagentTool["parameters"],
      async execute(args): Promise<SubagentToolResult> {
        const denied = consumeBudget();
        if (denied) return denied;
        const rawQuery = typeof args?.query === "string" ? args.query.trim() : "";
        if (!rawQuery) return { isError: true, text: "grep_stream_empty_query" };
        const limit = clampLimit(args?.limit, DEFAULT_READ_LIMIT);
        const res = queryChatlogHistory({
          chatlogRoot: opts.chatlogRoot,
          ...(opts.recallRoot ? { recallRoot: opts.recallRoot } : {}),
          chatKey: opts.chatKey,
          query: rawQuery,
          days: DEFAULT_DAYS,
          limit,
          ...(opts.now ? { now: opts.now() } : {}),
        });
        if (res.items.length === 0) {
          return { text: JSON.stringify({ meta: { mode: "grep", query: rawQuery, count: 0 } }) };
        }
        const lines = [
          JSON.stringify({ meta: { mode: "grep", query: rawQuery, count: res.items.length } }),
          ...res.items.map((item, i) =>
            JSON.stringify({
              idx: i + 1,
              at: formatIsoShort(item.sortAt),
              ...(item.msgId ? { id: item.msgId } : {}),
              kind: item.kind,
              from: item.from,
              text: item.text,
            }),
          ),
        ];
        return { text: lines.join("\n") };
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
