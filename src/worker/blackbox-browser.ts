/**
 * browser_browse 黑盒封装：强制注入 blockedUrl: isEhDomainUrl，
 * 拦截 startUrl 与浏览途中任何 EH 域跳转，并对返回 verifiedUrls 二次过滤 !isEhDomainUrl。
 */
import { isEhDomainUrl } from "../subagents/eh/dispatch-tool.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";

export interface BlackboxBrowserArgs {
  readonly task: string;
  readonly startUrl?: string;
  readonly blockedUrl: (url: string) => boolean;
  readonly signal: AbortSignal;
}

export interface BlackboxBrowserOptions {
  readonly runBrowse: (args: BlackboxBrowserArgs) => Promise<SubagentToolResult>;
}

function filterNonEhHttpUrls(urls: readonly string[] | undefined): string[] {
  if (!urls || urls.length === 0) return [];
  const out: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!/^https?:\/\//i.test(trimmed)) continue;
    if (isEhDomainUrl(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

export function createBlackboxBrowserTool(opts: BlackboxBrowserOptions): SubagentTool {
  return {
    name: "browser_browse",
    description: "隔离浏览器深挖公网非 EH 网页，返回摘要与核验链接。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "本次网页检索或交互任务的目标与需要提取的信息" },
        startUrl: { type: "string", description: "可选：起始公网 http:// 或 https:// 网址" },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<SubagentToolResult> {
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) return { isError: true, text: "browser_task_required" };
      const startUrl = typeof args.startUrl === "string" ? args.startUrl.trim() : undefined;
      if (startUrl && isEhDomainUrl(startUrl)) {
        return { isError: true, text: "browser_eh_blocked" };
      }
      const res = await opts.runBrowse({
        task,
        ...(startUrl ? { startUrl } : {}),
        blockedUrl: isEhDomainUrl,
        signal: ctx.signal,
      });
      const verifiedUrls = filterNonEhHttpUrls(res.verifiedUrls);
      return {
        ...res,
        ...(verifiedUrls.length > 0 ? { verifiedUrls } : { verifiedUrls: [] }),
      };
    },
  };
}
