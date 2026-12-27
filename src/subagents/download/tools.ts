/**
 * /download 独立下载子代理工具装配（严格只放下载类工具：`magnet_download` + `http_download`，
 * 两者共享单轮提交上限，回执一律脱敏且不含原始 URL）。
 */
import { Aria2Error, formatBytes, type Aria2Client, type Aria2TaskStatus } from "../../external/aria2.ts";
import { DirectLinkError, normalizeDirectDownloadUrl, sanitizeDownloadFilename, verifyDirectDownloadUrl } from "../../external/direct-link.ts";
import { normalizeMagnetUri } from "../../external/magnet.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { renderPromptMessage, requireMessage, type AgentToolSpec } from "../../prompt/index.ts";
import type { SubagentTool, SubagentToolResult } from "../types.ts";

export const DOWNLOAD_SUBAGENT_TOOL_NAMES = ["magnet_download", "http_download"] as const;
export const DOWNLOAD_MAX_SUBMITS_PER_RUN = 10;

export interface DownloadEvidenceTracker {
  readonly calls: number;
  readonly okCalls: number;
  readonly submittedGids: readonly string[];
  readonly lastError?: string;
}

function formatTaskLine(task: Aria2TaskStatus): string {
  const parts = [
    `[${task.status}] ${task.name} (GID: ${task.gid})`,
 renderPromptMessage(undefined, "download_task_progress", { progress: String(task.progressPercent), done: formatBytes(task.completedLength), total: formatBytes(task.totalLength) })
  ];
  if (task.downloadSpeed > 0) parts.push(`↓${formatBytes(task.downloadSpeed)}/s`);
if (task.connections > 0) parts.push(renderPromptMessage(undefined, "download_task_connections", { connections: String(task.connections) }));
if (task.numSeeders !== undefined && task.numSeeders > 0) parts.push(renderPromptMessage(undefined, "download_task_seeders", { seeders: String(task.numSeeders) }));
  if (task.dir) parts.push(renderPromptMessage(undefined, "download_task_dir", { dir: task.dir }));
  if (task.errorMessage) parts.push(renderPromptMessage(undefined, "download_task_error", { error: task.errorMessage }));
  return parts.join(" | ");
}

export function createDownloadSubagentTools(input: {
  readonly specs: readonly AgentToolSpec[];
  readonly aria2: Aria2Client;
  readonly downloadDir?: string;
  readonly secretToRedact?: string;
  readonly maxSubmits?: number;
  readonly verifyDirectUrl?: typeof verifyDirectDownloadUrl;
}): { readonly tools: readonly SubagentTool[]; readonly tracker: DownloadEvidenceTracker } {
  const allowed = new Set<string>(DOWNLOAD_SUBAGENT_TOOL_NAMES);
  const specNames = input.specs.map((s) => s.name);
  if (specNames.length !== DOWNLOAD_SUBAGENT_TOOL_NAMES.length || specNames.some((n) => !allowed.has(n))) {
    throw new Error(`download subagent tool specs mismatch: ${specNames.join(",")}`);
  }

  const maxSubmits = input.maxSubmits ?? DOWNLOAD_MAX_SUBMITS_PER_RUN;
  const verifyDirectUrl = input.verifyDirectUrl ?? verifyDirectDownloadUrl;
  const secrets = input.secretToRedact ? [input.secretToRedact] : [];
  const HTTP_URL_RE = /https?:\/\/[^\s<>"'`\[\]（）]+/gi;
  const redact = (msg: string): string =>
    cleanUpstreamText(msg.replace(HTTP_URL_RE, requireMessage(undefined, "download_link_redacted")), secrets, 300) || requireMessage(undefined, "download_reply_failed");

  let calls = 0;
  let okCalls = 0;
  let submitAttempts = 0;
  const submittedGids: string[] = [];
  let lastError: string | undefined;

  const fail = (message: string): SubagentToolResult => {
    const clean = redact(message);
    lastError = clean;
    return { isError: true, text: clean };
  };

  const specFor = (name: string): AgentToolSpec => input.specs.find((s) => s.name === name)!;
  const spec = specFor("magnet_download");
  const magnetTool: SubagentTool = {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    async execute(rawArgs, ctx) {
      calls += 1;
      const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      const action = typeof args.action === "string" ? args.action : "";

      try {
        if (action === "add") {
          const uri = typeof args.uri === "string" ? args.uri : "";
          const normalized = normalizeMagnetUri(uri);
          if (!normalized) {
            return fail(requireMessage(undefined, "download_magnet_invalid"));
          }
          if (submitAttempts >= maxSubmits) {
            return fail(renderPromptMessage(undefined, "download_submit_limit", { maxSubmits: String(maxSubmits) }));
          }
          submitAttempts += 1;
          const res = await input.aria2.addMagnet(normalized.uri, {
            ...(input.downloadDir ? { dir: input.downloadDir } : {}),
            signal: ctx.signal,
          });
          okCalls += 1;
          if (!submittedGids.includes(res.gid)) submittedGids.push(res.gid);
          const label = res.displayName || normalized.infoHash.slice(0, 12);
          return {
            text: res.duplicate
              ? renderPromptMessage(undefined, "download_magnet_dup", { label, gid: res.gid, status: res.status ?? "queued" })
              : renderPromptMessage(undefined, "download_magnet_added", { label, gid: res.gid, infoHash: res.infoHash, dir: res.dir ? ` | ${renderPromptMessage(undefined, "download_task_dir", { dir: res.dir })}` : "" }),
          };
        }

        if (action === "status") {
          const gid = typeof args.gid === "string" ? args.gid : "";
          const status = await input.aria2.tellStatus(gid, ctx.signal);
          okCalls += 1;
          return { text: formatTaskLine(status) };
        }

        if (action === "list") {
          const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 15;
          const list = await input.aria2.listTasks({ limit, signal: ctx.signal });
          okCalls += 1;
          const sections: string[] = [];
          if (list.active.length > 0) {
            sections.push(`${renderPromptMessage(undefined, "download_list_active", { count: String(list.active.length) })}\n${list.active.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          if (list.waiting.length > 0) {
            sections.push(`${renderPromptMessage(undefined, "download_list_waiting", { count: String(list.waiting.length) })}\n${list.waiting.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          if (list.stopped.length > 0) {
            sections.push(`${renderPromptMessage(undefined, "download_list_stopped", { count: String(list.stopped.length) })}\n${list.stopped.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          return { text: sections.length > 0 ? sections.join("\n") : requireMessage(undefined, "download_list_empty") };
        }

        if (action === "remove") {
          const gid = typeof args.gid === "string" ? args.gid : "";
          const force = args.force === true;
          const res = await input.aria2.removeTask(gid, { force, signal: ctx.signal });
          okCalls += 1;
          return { text: renderPromptMessage(undefined, "download_removed", { gid: res.gid }) };
        }

        return fail(renderPromptMessage(undefined, "download_action_bad", { action: action || "(empty)" }));
      } catch (err) {
        if (err instanceof Aria2Error) return fail(err.message);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const httpSpec = specFor("http_download");
  const httpTool: SubagentTool = {
    name: httpSpec.name,
    description: httpSpec.description,
    parameters: httpSpec.parameters,
    async execute(rawArgs, ctx) {
      calls += 1;
      const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      try {
        const normalized = normalizeDirectDownloadUrl(typeof args.url === "string" ? args.url : "");
        if (!normalized) return fail(requireMessage(undefined, "download_direct_invalid"));
        const filename = args.filename === undefined ? undefined : sanitizeDownloadFilename(args.filename);
        if (filename === null) return fail(requireMessage(undefined, "download_filename_invalid"));
        if (submitAttempts >= maxSubmits) {
          return fail(renderPromptMessage(undefined, "download_submit_limit", { maxSubmits: String(maxSubmits) }));
        }
        submitAttempts += 1;

        let verified;
        try {
          verified = await verifyDirectUrl(normalized.url, { signal: ctx.signal });
        } catch (err) {
          if (err instanceof DirectLinkError) return fail(err.message);
          throw err;
        }
        const res = await input.aria2.addHttpUrl(verified.url, {
          ...(filename !== undefined ? { filename } : {}),
          ...(input.downloadDir ? { dir: input.downloadDir } : {}),
          signal: ctx.signal,
        });
        okCalls += 1;
        if (!submittedGids.includes(res.gid)) submittedGids.push(res.gid);
        const label = res.filename ?? verified.filename ?? normalized.suggestedFilename ?? verified.hostname;
        const size = verified.contentLength !== undefined ? renderPromptMessage(undefined, "download_task_size", { size: verified.contentLength !== undefined ? ` | ${renderPromptMessage(undefined, "download_task_size", { size: formatBytes(verified.contentLength) })}` : "" }) : "";
        const dir = res.dir ? renderPromptMessage(undefined, "download_task_dir_suffix", { dir: res.dir ? ` | ${renderPromptMessage(undefined, "download_task_dir_suffix", { dir: res.dir })}` : "" }) : "";
        return {
          text: res.duplicate
            ? renderPromptMessage(undefined, "download_direct_dup", { label, gid: res.gid, status: res.status ?? "queued", dir })
            : renderPromptMessage(undefined, "download_direct_added", { label, gid: res.gid, size, dir }),
        };
      } catch (err) {
        if (err instanceof Aria2Error) return fail(err.message);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const tracker: DownloadEvidenceTracker = {
    get calls() {
      return calls;
    },
    get okCalls() {
      return okCalls;
    },
    get submittedGids() {
      return submittedGids;
    },
    get lastError() {
      return lastError;
    },
  };

  return { tools: [magnetTool, httpTool], tracker };
}
