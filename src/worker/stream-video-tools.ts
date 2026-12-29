/**
 * Worker-side stateless `read_stream`, `grep_stream`, and `video` tool kernels.
 * Zero LiveDoc / subId dependency; strictly scoped to a single `chatKey` with per-run query budgets.
 */
import { randomBytes } from "node:crypto";
import { getBiliClient, type BiliClient } from "../external/bili-client.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { biliVideoBvidOfUrl, biliVideoUrl } from "../external/video-links.ts";
import { loadChatlogStreamItems, type ChatlogQueryItem } from "../records/chatlog-query.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";

/** `read_stream` 与 `grep_stream` 共用的每轮查询预算（与 TOOL.md 一致）。 */
const DEFAULT_MAX_QUERIES_PER_RUN = 3;
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 30;
const DEFAULT_GREP_LIMIT = 30;
const MAX_GREP_LIMIT = 80;
const DEFAULT_DAYS = 7;
/** read_stream limit>1 时的单条正文上限（码点）。 */
const READ_TEXT_MAX = 240;
/** grep_stream preview 上限（码点）：只给索引，不灌长正文。 */
const PREVIEW_MAX = 60;
/** 简单正则的长度上限：超长即降级字面子串。 */
const REGEX_MAX_LEN = 120;
/** 嵌套量词（如 `(a+)+`）直接降级字面子串，防回溯爆炸。 */
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*]/;
const B23_SHORT_RE = /https?:\/\/b23\.tv\/[A-Za-z0-9]+/i;
/** inbound 图片路径片段：遇到空白 / 引号 / 括号 / 标点 / CJK 即收尾（保留路径内的 `.` 与 `/`）。 */
const INBOUND_PATH_RE = /inbound\/[^\s"'<>[\]{}(),;:!?\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/;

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

function chatItemLine(
  item: { sortAt: number; msgId?: string; kind: string; from: string; text: string },
  extra: Record<string, number>,
  textMax?: number,
): string {
  const text = neutralizeSpoofedHostTags(item.text);
  return JSON.stringify({
    ...extra,
    at: formatIsoShort(item.sortAt),
    ...(item.msgId ? { id: item.msgId } : {}),
    kind: item.kind,
    from: neutralizeSpoofedHostTags(item.from),
    text: textMax === undefined ? text : truncateCodePoints(text, textMax),
  });
}

/** 按码点截断（不劈开代理对）。 */
function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** grep 预览：中和伪造宿主标签后截到 ≤60 码点；若含 inbound/ 图片路径，保证完整路径片段不被截断。 */
function previewOf(raw: string): string {
  const cleaned = neutralizeSpoofedHostTags(raw);
  const chars = Array.from(cleaned);
  if (chars.length <= PREVIEW_MAX) return cleaned;
  const match = INBOUND_PATH_RE.exec(cleaned);
  if (match && match.index >= 0) {
    const pathChars = Array.from(match[0]);
    if (pathChars.length <= PREVIEW_MAX) {
      const startCp = Array.from(cleaned.slice(0, match.index)).length;
      if (startCp + pathChars.length <= PREVIEW_MAX) return chars.slice(0, PREVIEW_MAX).join("");
      const headLen = Math.min(startCp, PREVIEW_MAX - pathChars.length);
      return chars.slice(0, headLen).join("") + match[0];
    }
  }
  return chars.slice(0, PREVIEW_MAX).join("");
}

/** 匹配器：空白拆词 AND 子串（不区分大小写）；单词则先试简单正则，非法 / 超长 / 嵌套量词降级字面子串。 */
function makeMatcher(query: string): (text: string) => boolean {
  if (/\s/.test(query)) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (text) => {
      const hay = text.toLowerCase();
      return terms.every((term) => hay.includes(term));
    };
  }
  if (query.length <= REGEX_MAX_LEN && !NESTED_QUANTIFIER_RE.test(query)) {
    try {
      const re = new RegExp(query, "i");
      return (text) => re.test(text);
    } catch {
      // 非法正则：降级字面子串
    }
  }
  const needle = query.toLowerCase();
  return (text) => text.toLowerCase().includes(needle);
}

export interface CreateWorkerStreamToolsOptions {
  readonly chatKey: string;
  readonly chatlogRoot: string;
  readonly recallRoot?: string;
  readonly maxQueriesPerRun?: number;
  readonly manifests: ReadonlyMap<string, ToolManifest>;
  readonly now?: () => number;
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(raw)));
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

  const loadStream = (): ChatlogQueryItem[] =>
    loadChatlogStreamItems({
      chatlogRoot: opts.chatlogRoot,
      ...(opts.recallRoot ? { recallRoot: opts.recallRoot } : {}),
      chatKey: opts.chatKey,
      days: DEFAULT_DAYS,
      textMax: Number.MAX_SAFE_INTEGER,
      ...(opts.now ? { now: opts.now() } : {}),
    });

  if (readManifest) {
    out.push({
      name: readManifest.name,
      description: readManifest.description,
      parameters: readManifest.parameters as SubagentTool["parameters"],
      async execute(args): Promise<SubagentToolResult> {
        const limit = clampLimit(args?.limit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
        const all = loadStream();
        const total = all.length;
        // 先校验越界（不扣预算），再消耗预算
        const outOfRange = fromSeqError(args?.fromSeq, total);
        if (outOfRange) return { isError: true, text: outOfRange };
        const denied = consumeBudget();
        if (denied) return denied;
        if (total === 0) return { text: fenceChatHistory([JSON.stringify({ meta: { mode: "read", count: 0, total: 0 } })]) };
        const startIdx = typeof args?.fromSeq === "number" ? args.fromSeq - 1 : Math.max(0, total - limit);
        const slice = all.slice(startIdx, startIdx + limit);
        // limit=1 读单条完整原文；limit>1 单条按 240 字截断
        const textMax = limit === 1 ? undefined : READ_TEXT_MAX;
        const lines = [
          JSON.stringify({ meta: { mode: "read", fromSeq: startIdx + 1, toSeq: startIdx + slice.length, total, count: slice.length } }),
          ...slice.map((item, i) => chatItemLine(item, { seq: startIdx + i + 1 }, textMax)),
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
        const limit = clampLimit(args?.limit, DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT);
        const denied = consumeBudget();
        if (denied) return denied;
        const all = loadStream();
        const total = all.length;
        const matcher = makeMatcher(rawQuery);
        const matched: { seq: number; item: ChatlogQueryItem }[] = [];
        all.forEach((item, index) => {
          if (matcher(item.text)) matched.push({ seq: index + 1, item });
        });
        const picked = matched.slice(-limit);
        const lines = [
          JSON.stringify({ meta: { mode: "grep", query: rawQuery, total, totalMatched: matched.length, count: picked.length } }),
          ...picked.map(({ seq, item }) =>
            JSON.stringify({
              seq,
              at: formatIsoShort(item.sortAt),
              ...(item.msgId ? { id: item.msgId } : {}),
              from: neutralizeSpoofedHostTags(item.from),
              preview: previewOf(item.text),
            }),
          ),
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
