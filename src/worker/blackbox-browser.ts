/**
 * browser_browse 黑盒封装：强制注入 blockedUrl: isEhDomainUrl，
 * 拦截 startUrl 与浏览途中任何 EH 域跳转，并对返回 verifiedUrls 二次过滤 !isEhDomainUrl。
 */
import { isEhDomainUrl } from "../subagents/eh/url.ts";
import type { AgentToolSpec } from "../prompt/index.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import { workerToolSpec } from "./specs.ts";

export interface BlackboxBrowserArgs {
  readonly task: string;
  readonly startUrl?: string;
  readonly blockedUrl: (url: string) => boolean;
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
}

export interface BlackboxBrowserOptions {
  /** Worker 专属工具 Schema（agents/worker/tools.json）；缺省读 AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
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
  const spec = workerToolSpec(opts.specs, "browser_browse");
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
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
        ...(ctx.heartbeat ? { onActivity: ctx.heartbeat } : {}),
      });
      const verifiedUrls = filterNonEhHttpUrls(res.verifiedUrls);
      return {
        ...res,
        ...(verifiedUrls.length > 0 ? { verifiedUrls } : { verifiedUrls: [] }),
      };
    },
  };
}
