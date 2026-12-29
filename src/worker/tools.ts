/**
 * 全能一次性 Worker 静态工具集装配：
 * - 工具 description / parameters 多源清零：领域工具取 agents/{eh,download,meme-ingest}/tools.json，已有工具包者取 ToolManifest，
 *   Worker 专属工具取 agents/worker/tools.json
 *   （一句话摘要 + schema.json，不拼厚 guide）；代码里不手写 Schema；
 * - 领域工具（eh_browse / magnet_download / http_download / meme_* 写操作）加 read_guide 轻门禁；
 * - meme_add 强制校验 ref 属于冻结的 policy.allowedMediaRefs（非主人）；
 * - verifiedUrls 仅收 search / bili_search / x_search / browser_browse 显式核验的非 EH http(s) URL；
 *   绝不从沙盒 / eh_browse / download 采集外链；
 * - 共享回合级 recalledMessageIds 供 recall_messages → screenshot_messages 串联。
 */
import { isEhDomainUrl } from "../subagents/eh/url.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import { AGENTS_ROOT } from "../paths.ts";
import type { ToolManifest } from "../tools/types.ts";
import type { AgentToolSpec } from "../prompt/index.ts";
import { loadAgentBundle, loadAgentToolSpecs, renderPromptMessage } from "../prompt/index.ts";
import { createReadGuideTool } from "./guides.ts";
import { loadWorkerToolSpecs, workerToolSpec } from "./specs.ts";
import type { WorkerCapabilityPolicy } from "./types.ts";

const VERIFIED_URL_SOURCES = new Set(["search", "bili_search", "x_search", "image_search", "browser_browse", "video"]);
const MEME_MASTER_ONLY_TOOLS = new Set(["meme_remove", "meme_inbox_scan"]);
const MEME_WRITE_GATED_TOOLS = new Set(["meme_add", "meme_update", "meme_remove", "meme_inbox_scan"]);
const DOWNLOAD_GATED_TOOLS = new Set(["magnet_download", "http_download"]);
const EH_GATED_TOOLS = new Set(["eh_browse"]);
/** 有独立领域 tools.json 的子代理包：其工具 Schema 在 Worker 内保持完整，不被 agents/worker/tools.json 的桩覆盖。 */
const DOMAIN_TOOL_AGENT_BUNDLES = ["eh", "download"] as const;
const WORKER_DOMAIN_TOOL_FILES = ["worker/meme-ingest-tools.json", "worker/research-tools.json"] as const;

export function loadDomainToolSpecs(agentsRoot: string | undefined): ReadonlyMap<string, AgentToolSpec> {
  const root = agentsRoot ?? AGENTS_ROOT;
  const map = new Map<string, AgentToolSpec>();
  for (const name of DOMAIN_TOOL_AGENT_BUNDLES) {
    for (const spec of loadAgentBundle(root, name).tools) map.set(spec.name, spec);
  }
  for (const rel of WORKER_DOMAIN_TOOL_FILES) {
    for (const spec of loadAgentToolSpecs(root, rel)) map.set(spec.name, spec);
  }
  return map;
}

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
  /** Worker 专属工具 Schema（agents/worker/tools.json）；缺省读 agentsRoot ?? AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
  /** 领域子代理工具 Schema（agents/{eh,download,meme-ingest}/tools.json，按 name 索引）；缺省读 agentsRoot ?? AGENTS_ROOT。 */
  readonly domainToolSpecs?: ReadonlyMap<string, AgentToolSpec>;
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
  /** 与 send_message 共享的已核验 URL 集合（缺省自建）。 */
  readonly verifiedUrls?: Set<string>;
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
    workerSpecs: readonly AgentToolSpec[];
    domainSpecs: ReadonlyMap<string, AgentToolSpec>;
    messages: Readonly<Record<string, string>>;
    policy: WorkerCapabilityPolicy;
    loadedGuides: Set<string>;
    verifiedUrls: Set<string>;
    mediaPaths: Set<string>;
    filePaths: Set<string>;
  },
): SubagentTool {
  // Schema 来源优先级（前者胜出）：领域子代理 tools.json（eh / download / meme-ingest 的完整参数说明与约束）
  // → ToolManifest（有独立工具包者）→ agents/worker/tools.json（Worker 专属工具与桩工具）→ 工具自带（外部子代理 bundle）。
  const workerSpec = opts.workerSpecs.find((t) => t.name === tool.name);
  const domainSpec = opts.domainSpecs.get(tool.name);
  const manifest = opts.manifestByName.get(tool.name);
  const schema = domainSpec
    ? { description: domainSpec.description, parameters: domainSpec.parameters }
    : manifest
      ? { description: manifest.description, parameters: manifest.parameters }
      : workerSpec
        ? { description: workerSpec.description, parameters: workerSpec.parameters }
        : { description: tool.description, parameters: tool.parameters };
  const requiredGuide = EH_GATED_TOOLS.has(tool.name)
    ? "eh"
    : DOWNLOAD_GATED_TOOLS.has(tool.name)
      ? "download"
      : MEME_WRITE_GATED_TOOLS.has(tool.name)
        ? "meme"
        : undefined;

  return {
    name: tool.name,
    description: schema.description,
    parameters: schema.parameters as SubagentTool["parameters"],
    ...(tool.stallIdleMs !== undefined ? { stallIdleMs: tool.stallIdleMs } : {}),
    async execute(args, ctx): Promise<SubagentToolResult> {
      if (requiredGuide && !opts.loadedGuides.has(requiredGuide)) {
        return {
          isError: true,
          text: renderPromptMessage(opts.messages, "worker_read_guide_first", { guide: requiredGuide, tool: tool.name }),
        };
      }

      if (tool.name === "meme_add" && !opts.policy.memeMasterManage) {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        if (!ref || !opts.policy.allowedMediaRefs.has(ref)) {
          return { isError: true, text: renderPromptMessage(opts.messages, "worker_meme_ref_not_allowed", { ref }) };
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
  specs: readonly AgentToolSpec[],
  manifestByName: ReadonlyMap<string, ToolManifest>,
): SubagentTool[] {
  const out: SubagentTool[] = [];
  // Worker 专属桩工具：Schema 唯一来自 agents/worker/tools.json；meme_add 有独立工具包，取 ToolManifest。
  const stub = (name: string, execute: SubagentTool["execute"], spec: AgentToolSpec | ToolManifest): SubagentTool => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    execute,
  });
  if (policy.memeRead) {
    out.push(stub("meme_search", () => ({ text: JSON.stringify(memeDeps.store?.search?.() ?? []) }), workerToolSpec(specs, "meme_search")));
    out.push(stub("meme_list", () => ({ text: JSON.stringify(memeDeps.store?.list?.() ?? []) }), workerToolSpec(specs, "meme_list")));
  }
  if (policy.memeAdd) {
    out.push(
      stub(
        "meme_add",
        async (args) => {
          const res = await memeDeps.store?.add?.(args);
          return { text: JSON.stringify(res ?? { status: "ok" }) };
        },
        requireToolManifest(manifestByName, "meme_add"),
      ),
    );
  }
  if (policy.memeMasterManage) {
    out.push(
      stub(
        "meme_remove",
        (args) => ({ text: JSON.stringify(memeDeps.store?.remove?.(args) ?? { status: "ok" }) }),
        workerToolSpec(specs, "meme_remove"),
      ),
    );
    out.push(stub("meme_inbox_scan", () => ({ text: "[]" }), workerToolSpec(specs, "meme_inbox_scan")));
  }
  return out;
}

/** 已有工具包者（look / meme_add / recall_messages / screenshot_messages / remind）严格取 ToolManifest，缺则抛错。 */
export function requireToolManifest(manifestByName: ReadonlyMap<string, ToolManifest>, name: string): ToolManifest {
  const manifest = manifestByName.get(name);
  if (!manifest) throw new Error(`Worker 工具 ${name} 缺少 ToolManifest（src/tools/${name}/TOOL.md + schema.json）`);
  return manifest;
}

export function buildWorkerToolset(input: BuildWorkerToolsetInput): WorkerToolset {
  const loadedGuides = new Set<string>();
  const verifiedUrls = input.verifiedUrls ?? new Set<string>();
  const mediaPaths = new Set<string>();
  const filePaths = new Set<string>();
  const drawDeliveredPaths = input.drawDeliveredPaths ?? new Set<string>();
  const ehFiles: string[] = [];
  const ehPasswords: Record<string, string> = {};
  const recalledMessageIds = new Set<string>();
  const manifestByName = new Map<string, ToolManifest>(
    (input.manifests ?? []).map((m) => [m.name, m]),
  );
  const workerSpecs = input.specs ?? loadWorkerToolSpecs(input.agentsRoot);
  const domainSpecs = input.domainToolSpecs ?? loadDomainToolSpecs(input.agentsRoot);

  const tools: SubagentTool[] = [];
  const seen = new Set<string>();
  const add = (tool: SubagentTool): void => {
    if (seen.has(tool.name)) return;
    seen.add(tool.name);
    tools.push(
      tool.name === "read_guide"
        ? tool
        : wrapTool(tool, { manifestByName, workerSpecs, domainSpecs, messages: input.messages, policy: input.policy, loadedGuides, verifiedUrls, mediaPaths, filePaths }),
    );
  };

  add(
    createReadGuideTool({
      policy: input.policy,
      ...(input.agentsRoot ? { agentsRoot: input.agentsRoot } : {}),
      ...(input.promptRoot ? { promptRoot: input.promptRoot } : {}),
      ...(input.manifests ? { manifests: input.manifests } : {}),
      specs: workerSpecs,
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

  const memeSource = input.memeTools ?? (input.memeDeps ? createStubMemeTools(input.policy, input.memeDeps, workerSpecs, manifestByName) : []);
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

export { workerToolSpec } from "./specs.ts";
