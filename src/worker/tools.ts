/**
 * 全能一次性 Worker 静态工具集装配：
 * - 工具描述只暴露 manifest.description（一句话摘要）+ schema.json，不拼厚 guide；
 * - 领域工具（eh_browse / magnet_download / http_download / meme_* 写操作）加 read_guide 轻门禁；
 * - meme_add 强制校验 ref 属于冻结的 policy.allowedMediaRefs（非主人）；
 * - verifiedUrls 仅收 search / bili_search / x_search / browser_browse 显式核验的非 EH http(s) URL；
 *   绝不从沙盒 / eh_browse / download 采集外链；
 * - 共享回合级 recalledMessageIds 供 recall_messages → screenshot_messages 串联。
 */
import { isEhDomainUrl } from "../subagents/eh/dispatch-tool.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";
import { createReadGuideTool } from "./guides.ts";
import type { WorkerCapabilityPolicy } from "./types.ts";

const VERIFIED_URL_SOURCES = new Set(["search", "bili_search", "x_search", "image_search", "browser_browse"]);
const MEME_MASTER_ONLY_TOOLS = new Set(["meme_remove", "meme_inbox_scan"]);
const MEME_WRITE_GATED_TOOLS = new Set(["meme_add", "meme_update", "meme_remove", "meme_inbox_scan"]);
const DOWNLOAD_GATED_TOOLS = new Set(["magnet_download", "http_download"]);
const EH_GATED_TOOLS = new Set(["eh_browse"]);

export interface WorkerToolset {
  readonly tools: SubagentTool[];
  readonly loadedGuides: Set<string>;
  readonly verifiedUrls: Set<string>;
  readonly mediaPaths: Set<string>;
  readonly filePaths: Set<string>;
  readonly drawDeliveredPaths: Set<string>;
  readonly ehFiles: string[];
  readonly ehPasswords: Record<string, string>;
  readonly recalledMessageIds: Set<string>;
}

export interface BuildWorkerToolsetInput {
  readonly policy: WorkerCapabilityPolicy;
  readonly conversationId: string;
  readonly chatKey: string;
  readonly jobId: string;
  readonly drawScopeId: string;
  readonly currentDate: string;
  readonly signal: AbortSignal;
  readonly agentsRoot?: string;
  readonly promptRoot?: string;
  readonly manifests?: readonly ToolManifest[];
  readonly mediaRoot: string;
  readonly memeTags: readonly string[];
  readonly messages: Record<string, string>;
  readonly sandboxTools?: readonly SubagentTool[];
  readonly researchTools?: readonly SubagentTool[];
  readonly browserTool?: SubagentTool;
  readonly drawTool?: SubagentTool;
  readonly ehTools?: readonly SubagentTool[];
  readonly downloadTools?: readonly SubagentTool[];
  readonly memeTools?: readonly SubagentTool[];
  readonly memeDeps?: {
    readonly store?: {
      list?: () => unknown;
      search?: () => unknown;
      add?: (args: unknown) => Promise<unknown>;
      update?: (args: unknown) => unknown;
      remove?: (args: unknown) => unknown;
    };
    readonly allowedRefs?: ReadonlySet<string>;
    readonly master?: boolean;
  };
  readonly extraTools?: readonly SubagentTool[];
  readonly drawDeliveredPaths?: Set<string>;
}

function collectVerifiedUrls(sourceName: string, urls: readonly string[] | undefined, sink: Set<string>): void {
  if (!VERIFIED_URL_SOURCES.has(sourceName) || !urls) return;
  for (const raw of urls) {
    const u = raw.trim();
    if (!/^https?:\/\//i.test(u)) continue;
    if (isEhDomainUrl(u)) continue;
    sink.add(u);
  }
}

function wrapTool(
  tool: SubagentTool,
  opts: {
    manifestByName: Map<string, ToolManifest>;
    policy: WorkerCapabilityPolicy;
    loadedGuides: Set<string>;
    verifiedUrls: Set<string>;
    mediaPaths: Set<string>;
    filePaths: Set<string>;
  },
): SubagentTool {
  const shortDesc = opts.manifestByName.get(tool.name)?.description ?? tool.description;
  const requiredGuide = EH_GATED_TOOLS.has(tool.name)
    ? "eh"
    : DOWNLOAD_GATED_TOOLS.has(tool.name)
      ? "download"
      : MEME_WRITE_GATED_TOOLS.has(tool.name)
        ? "meme"
        : undefined;

  return {
    name: tool.name,
    description: shortDesc,
    parameters: tool.parameters,
    async execute(args, ctx): Promise<SubagentToolResult> {
      if (requiredGuide && !opts.loadedGuides.has(requiredGuide)) {
        return {
          isError: true,
          text: `请先调用 read_guide("${requiredGuide}") 阅读该领域 SOP 后再调用 ${tool.name}。`,
        };
      }

      if (tool.name === "meme_add" && !opts.policy.memeMasterManage) {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        if (!ref || !opts.policy.allowedMediaRefs.has(ref)) {
          return { isError: true, text: `meme_add ref 不在本轮允许范围（allowedMediaRefs）内：${ref}` };
        }
      }

      const res = await tool.execute(args, ctx);
      if (!res.isError) {
        collectVerifiedUrls(tool.name, res.verifiedUrls, opts.verifiedUrls);
        for (const p of res.mediaPaths ?? []) {
          if (p.trim()) opts.mediaPaths.add(p.trim());
        }
      }
      return res;
    },
  };
}

function createStubMemeTools(
  policy: WorkerCapabilityPolicy,
  memeDeps: NonNullable<BuildWorkerToolsetInput["memeDeps"]>,
): SubagentTool[] {
  const out: SubagentTool[] = [];
  if (policy.memeRead) {
    out.push({
      name: "meme_search",
      description: "按一级情绪词与自由词在表情库里检索条目。",
      parameters: { type: "object", properties: { mood: { type: "string" } }, required: ["mood"] },
      execute: () => ({ text: JSON.stringify(memeDeps.store?.search?.() ?? []) }),
    });
    out.push({
      name: "meme_list",
      description: "列出表情库条目，可按关键词过滤。",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      execute: () => ({ text: JSON.stringify(memeDeps.store?.list?.() ?? []) }),
    });
  }
  if (policy.memeAdd) {
    out.push({
      name: "meme_add",
      description: "把一张图收进表情库。",
      parameters: {
        type: "object",
        properties: { ref: { type: "string" }, caption: { type: "string" }, tags: { type: "array" } },
        required: ["ref", "caption", "tags"],
      },
      execute: async (args) => {
        const res = await memeDeps.store?.add?.(args);
        return { text: JSON.stringify(res ?? { status: "ok" }) };
      },
    });
  }
  if (policy.memeMasterManage) {
    out.push({
      name: "meme_remove",
      description: "删除表情库条目与文件（仅主人可用）。",
      parameters: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
      execute: (args) => ({ text: JSON.stringify(memeDeps.store?.remove?.(args) ?? { status: "ok" }) }),
    });
    out.push({
      name: "meme_inbox_scan",
      description: "扫描本地待收目录 meme-inbox/（仅主人可用）。",
      parameters: { type: "object", properties: {} },
      execute: () => ({ text: "[]" }),
    });
  }
  return out;
}

export function buildWorkerToolset(input: BuildWorkerToolsetInput): WorkerToolset {
  const loadedGuides = new Set<string>();
  const verifiedUrls = new Set<string>();
  const mediaPaths = new Set<string>();
  const filePaths = new Set<string>();
  const drawDeliveredPaths = input.drawDeliveredPaths ?? new Set<string>();
  const ehFiles: string[] = [];
  const ehPasswords: Record<string, string> = {};
  const recalledMessageIds = new Set<string>();
  const manifestByName = new Map<string, ToolManifest>(
    (input.manifests ?? []).map((m) => [m.name, m]),
  );

  const tools: SubagentTool[] = [];
  const seen = new Set<string>();
  const add = (tool: SubagentTool): void => {
    if (seen.has(tool.name)) return;
    seen.add(tool.name);
    tools.push(
      tool.name === "read_guide"
        ? tool
        : wrapTool(tool, { manifestByName, policy: input.policy, loadedGuides, verifiedUrls, mediaPaths, filePaths }),
    );
  };

  add(
    createReadGuideTool({
      policy: input.policy,
      ...(input.agentsRoot ? { agentsRoot: input.agentsRoot } : {}),
      ...(input.promptRoot ? { promptRoot: input.promptRoot } : {}),
      ...(input.manifests ? { manifests: input.manifests } : {}),
      loadedGuides,
    }),
  );

  if (input.policy.sandbox) {
    for (const t of input.sandboxTools ?? []) add(t);
  }
  if (input.policy.web) {
    for (const t of input.researchTools ?? []) add(t);
    if (input.browserTool) add(input.browserTool);
  }
  if (input.policy.draw && input.drawTool) {
    add(input.drawTool);
  }
  if (input.policy.eh) {
    for (const t of input.ehTools ?? []) add(t);
  }
  if (input.policy.download) {
    for (const t of input.downloadTools ?? []) add(t);
  }

  const memeSource = input.memeTools ?? (input.memeDeps ? createStubMemeTools(input.policy, input.memeDeps) : []);
  for (const t of memeSource) {
    if (MEME_MASTER_ONLY_TOOLS.has(t.name) && !input.policy.memeMasterManage) continue;
    if (t.name === "meme_add" && !input.policy.memeAdd) continue;
    if (t.name === "meme_update" && !input.policy.memeAdd && !input.policy.memeMasterManage) continue;
    if ((t.name === "meme_search" || t.name === "meme_list") && !input.policy.memeRead) continue;
    add(t);
  }

  for (const t of input.extraTools ?? []) {
    if (t.name === "remind" && !input.policy.remind) continue;
    if (t.name === "screenshot_messages" && !input.policy.screenshot) continue;
    if (t.name === "recall_messages" && !input.policy.recall) continue;
    add(t);
  }

  return {
    tools,
    loadedGuides,
    verifiedUrls,
    mediaPaths,
    filePaths,
    drawDeliveredPaths,
    ehFiles,
    ehPasswords,
    recalledMessageIds,
  };
}
