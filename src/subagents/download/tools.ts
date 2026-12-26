/**
 * /download 独立下载子代理工具装配（严格只放下载类工具，首批仅 `magnet_download`）。
 */
import { Aria2Error, formatBytes, type Aria2Client, type Aria2TaskStatus } from "../../external/aria2.ts";
import { normalizeMagnetUri } from "../../external/magnet.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import type { AgentToolSpec } from "../../prompt/index.ts";
import type { SubagentTool, SubagentToolResult } from "../types.ts";

export const DOWNLOAD_SUBAGENT_TOOL_NAMES = ["magnet_download"] as const;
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
    `进度: ${task.progressPercent}% (${formatBytes(task.completedLength)} / ${formatBytes(task.totalLength)})`,
  ];
  if (task.downloadSpeed > 0) parts.push(`↓${formatBytes(task.downloadSpeed)}/s`);
  if (task.connections > 0) parts.push(`连接:${task.connections}`);
  if (task.numSeeders !== undefined && task.numSeeders > 0) parts.push(`做种:${task.numSeeders}`);
  if (task.dir) parts.push(`目录:${task.dir}`);
  if (task.errorMessage) parts.push(`错误:${task.errorMessage}`);
  return parts.join(" | ");
}

export function createDownloadSubagentTools(input: {
  readonly specs: readonly AgentToolSpec[];
  readonly aria2: Aria2Client;
  readonly downloadDir?: string;
  readonly secretToRedact?: string;
  readonly maxSubmits?: number;
}): { readonly tools: readonly SubagentTool[]; readonly tracker: DownloadEvidenceTracker } {
  const allowed = new Set<string>(DOWNLOAD_SUBAGENT_TOOL_NAMES);
  const specNames = input.specs.map((s) => s.name);
  if (specNames.length !== DOWNLOAD_SUBAGENT_TOOL_NAMES.length || specNames.some((n) => !allowed.has(n))) {
    throw new Error(`download subagent tool specs mismatch: ${specNames.join(",")}`);
  }

  const maxSubmits = input.maxSubmits ?? DOWNLOAD_MAX_SUBMITS_PER_RUN;
  const secrets = input.secretToRedact ? [input.secretToRedact] : [];
  const redact = (msg: string): string => cleanUpstreamText(msg, secrets, 300) || "下载操作失败";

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

  const spec = input.specs[0];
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
            return fail("仅支持合法的 BitTorrent v1 magnet:?xt=urn:btih: 磁力链接");
          }
          if (submitAttempts >= maxSubmits) {
            return fail(`单次 /download 最多提交 ${maxSubmits} 条磁力任务，已达上限`);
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
              ? `已在队列中（未重复提交）| 名称: ${label} | GID: ${res.gid} | 状态: ${res.status ?? "queued"}`
              : `已提交下载 | 名称: ${label} | GID: ${res.gid} | infoHash: ${res.infoHash}${res.dir ? ` | 目录: ${res.dir}` : ""}`,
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
            sections.push(`活跃 (${list.active.length}):\n${list.active.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          if (list.waiting.length > 0) {
            sections.push(`等待 (${list.waiting.length}):\n${list.waiting.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          if (list.stopped.length > 0) {
            sections.push(`已结束 (${list.stopped.length}):\n${list.stopped.map((t) => `- ${formatTaskLine(t)}`).join("\n")}`);
          }
          return { text: sections.length > 0 ? sections.join("\n") : "当前 aria2 下载队列为空。" };
        }

        if (action === "remove") {
          const gid = typeof args.gid === "string" ? args.gid : "";
          const force = args.force === true;
          const res = await input.aria2.removeTask(gid, { force, signal: ctx.signal });
          okCalls += 1;
          return { text: `已移除任务 | GID: ${res.gid}` };
        }

        return fail(`不支持的操作类型：${action || "(空)"}（仅支持 add / status / list / remove）`);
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

  return { tools: [magnetTool], tracker };
}
