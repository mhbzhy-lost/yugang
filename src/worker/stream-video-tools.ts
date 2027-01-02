/**
 * Worker-side stateless `video` tool kernel.
 * Zero LiveDoc / subId dependency.
 */
import { getBiliClient, type BiliClient } from "../external/bili-client.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { biliVideoBvidOfUrl, biliVideoUrl } from "../external/video-links.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";

const B23_SHORT_RE = /https?:\/\/b23\.tv\/[A-Za-z0-9]+/i;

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
