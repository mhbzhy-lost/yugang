/**
 * 生产级全能一次性 Worker 工具装配器（≤350 LOC）。
 * 严格按 `policy` 权限与环境变量/客户端可用性按需挂载真实生产内核（零第二份实现），
 * 供 `src/app/worker-wiring.ts` 的 `defaultBuildToolset` 与单测直接复用。
 */
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../paths.ts";
import { loadAgentBundle, loadPrompts } from "../prompt/index.ts";
import { loadToolManifests } from "../tools/manifest.ts";
import { createSandboxClient, type SandboxClient } from "../sandbox/client.ts";
import { createBaseSandboxTools } from "../subagents/sandbox-base.ts";
import { createDownloadSubagentTools } from "../subagents/download/tools.ts";
import { createAria2Client, type Aria2Client } from "../external/aria2.ts";
import { createBlackboxBrowserTool } from "../worker/blackbox-browser.ts";
import { createBlackboxDrawTool } from "../worker/blackbox-draw.ts";
import { execRecallKernel, execRemindKernel, execScreenshotKernel } from "../worker/kernels.ts";
import { buildWorkerToolset, type WorkerToolset } from "../worker/tools.ts";
import type { SubagentOutcome, SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ExecuteWorkerTurnInput, WorkerCapabilityPolicy } from "../worker/types.ts";
import type { ScreenshotRequest, ScreenshotResult } from "../screenshot/index.ts";
import type { ToolManifest } from "../tools/types.ts";

export interface ProductionWorkerToolsetDeps {
  readonly mediaRoot: string;
  readonly agentsRoot?: string;
  readonly promptRoot?: string;
  readonly toolsRoot?: string;
  readonly memeTags?: readonly string[];
  readonly messages?: Record<string, string>;
  readonly manifests?: readonly ToolManifest[];
  readonly sandboxUrl?: string;
  readonly sandboxClient?: SandboxClient;
  readonly browserServerUrl?: string;
  readonly browserBrowse?: (args: {
    task: string;
    startUrl?: string;
    blockedUrl: (url: string) => boolean;
    signal: AbortSignal;
  }) => Promise<SubagentToolResult>;
  readonly runDraw?: (args: {
    prompt: string;
    ref?: string;
    ratio?: string;
    conversationId: string;
    drawScopeId: string;
    signal: AbortSignal;
  }) => Promise<SubagentOutcome>;
  readonly researchToolsOverride?: readonly SubagentTool[];
  readonly ehToolsOverride?: readonly SubagentTool[];
  readonly memeToolsOverride?: readonly SubagentTool[];
  readonly aria2?: Aria2Client;
  readonly aria2Configured?: boolean;
  readonly aria2Secret?: string;
  readonly downloadDir?: string;
  readonly chatlogRoot?: string;
  readonly renderQqScreenshot?: (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>;
  readonly reminderTask?: unknown;
  readonly master?: string;
}

export interface CreateProductionWorkerToolsetInput {
  readonly input: ExecuteWorkerTurnInput;
  readonly policy: WorkerCapabilityPolicy;
  readonly currentDate: string;
  readonly drawScopeId: string;
  readonly signal: AbortSignal;
  readonly deps: ProductionWorkerToolsetDeps;
}

let cachedPromptMeta: { memeTags: string[]; messages: Record<string, string>; manifests: ToolManifest[] } | undefined;

function defaultPromptMeta(promptRoot: string, toolsRoot: string): { memeTags: string[]; messages: Record<string, string>; manifests: ToolManifest[] } {
  if (cachedPromptMeta && promptRoot === PROMPT_ROOT) return cachedPromptMeta;
  const prompts = loadPrompts(promptRoot);
  const manifests = [...loadToolManifests(toolsRoot, { memeTags: prompts.memeTags }).values()];
  const messages: Record<string, string> = { ...prompts.messages };
  for (const m of manifests) {
    for (const [k, v] of Object.entries(m.messages)) {
      if (!(k in messages)) messages[k] = v;
    }
  }
  const meta = { memeTags: [...prompts.memeTags], messages, manifests };
  if (promptRoot === PROMPT_ROOT) cachedPromptMeta = meta;
  return meta;
}

function defaultResearchTools(agentsRoot: string, names: readonly string[]): SubagentTool[] {
  try {
    const bundle = loadAgentBundle(agentsRoot, "research");
    return bundle.tools
      .filter((spec) => names.includes(spec.name))
      .map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        execute: async () => ({ isError: true, text: `${spec.name}_unavailable` }),
      }));
  } catch {
    return [];
  }
}

function defaultEhTools(agentsRoot: string): SubagentTool[] {
  try {
    const bundle = loadAgentBundle(agentsRoot, "eh");
    return bundle.tools
      .filter((spec) => spec.name === "eh_browse" || spec.name === "saucenao")
      .map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        execute: async () => ({ isError: true, text: `${spec.name}_unavailable` }),
      }));
  } catch {
    return [];
  }
}

function defaultMemeTools(agentsRoot: string, policy: WorkerCapabilityPolicy): SubagentTool[] {
  try {
    const bundle = loadAgentBundle(agentsRoot, "meme-ingest");
    return bundle.tools
      .filter((spec) => {
        if (spec.name === "meme_search" || spec.name === "meme_list") return policy.memeRead;
        if (spec.name === "meme_add" || spec.name === "meme_update") return policy.memeAdd || policy.memeMasterManage;
        if (spec.name === "meme_remove" || spec.name === "meme_inbox_scan") return policy.memeMasterManage;
        return false;
      })
      .map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        execute: async () => ({ isError: true, text: `${spec.name}_unavailable` }),
      }));
  } catch {
    return [];
  }
}

export function createProductionWorkerToolset({
  input,
  policy,
  currentDate,
  drawScopeId,
  signal,
  deps,
}: CreateProductionWorkerToolsetInput): WorkerToolset {
  const agentsRoot = deps.agentsRoot ?? AGENTS_ROOT;
  const promptRoot = deps.promptRoot ?? PROMPT_ROOT;
  const toolsRoot = deps.toolsRoot ?? join(promptRoot, "..", "src", "tools");
  const meta =
    deps.memeTags && deps.messages && deps.manifests
      ? { memeTags: [...deps.memeTags], messages: deps.messages, manifests: [...deps.manifests] }
      : defaultPromptMeta(promptRoot, toolsRoot);

  // 1. 沙盒五件套（policy.sandbox && SANDBOX_URL / sandboxClient）
  const sandboxClient =
    policy.sandbox
      ? (deps.sandboxClient ?? (deps.sandboxUrl?.trim() ? createSandboxClient({ baseUrl: deps.sandboxUrl.trim() }) : undefined))
      : undefined;
  const sandboxTools: SubagentTool[] = sandboxClient
    ? createBaseSandboxTools({ client: sandboxClient, scopeDir: input.chatDir }).tools
    : [];

  // 2. 检索工具（search / bili_search / x_search / slang_lookup）
  const researchTools: SubagentTool[] = policy.web
    ? [...(deps.researchToolsOverride ?? defaultResearchTools(agentsRoot, ["search", "bili_search", "x_search", "slang_lookup"]))]
    : [];

  // 3. 黑盒 browser_browse（强制 blockedUrl: isEhDomainUrl）
  const browserTool: SubagentTool | undefined =
    policy.web && (deps.browserBrowse || deps.browserServerUrl?.trim())
      ? createBlackboxBrowserTool({
          runBrowse:
            deps.browserBrowse ??
            (async () => ({ isError: true, text: "browser_unavailable" })),
        })
      : undefined;

  // 4. 黑盒 generate_image（固定 drawScopeId + isDrawScopeUncertain 禁重）
  const drawDeliveredPaths = new Set<string>();
  const drawTool: SubagentTool | undefined = policy.draw
    ? createBlackboxDrawTool({
        conversationId: input.conversationId,
        drawScopeId,
        drawDeliveredPaths,
        runDraw:
          deps.runDraw ??
          (async () => ({
            status: "failed",
            summary: "",
            verifiedUrls: [],
            mediaPaths: [],
            usage: [],
            error: "draw_unavailable",
            steps: 0,
            durationMs: 0,
          })),
      })
    : undefined;

  // 5. EH 工具（policy.eh）
  const ehTools: SubagentTool[] = policy.eh
    ? [...(deps.ehToolsOverride ?? defaultEhTools(agentsRoot))]
    : [];

  // 6. 下载工具（policy.download && aria2）
  let downloadTools: SubagentTool[] = [];
  if (policy.download && (deps.aria2 || deps.aria2Configured)) {
    const aria2 = deps.aria2 ?? createAria2Client({ rpcUrl: "http://127.0.0.1:6800/jsonrpc" });
    const bundle = loadAgentBundle(agentsRoot, "download");
    downloadTools = [
      ...createDownloadSubagentTools({
        specs: bundle.tools,
        aria2,
        ...(deps.downloadDir ? { downloadDir: deps.downloadDir } : {}),
        ...(deps.aria2Secret ? { secretToRedact: deps.aria2Secret } : {}),
      }).tools,
    ];
  }

  // 7. 表情包管理工具（policy.memeRead / memeAdd / memeMasterManage）
  const memeTools: SubagentTool[] =
    policy.memeRead || policy.memeAdd || policy.memeMasterManage
      ? [...(deps.memeToolsOverride ?? defaultMemeTools(agentsRoot, policy))]
      : [];

  // 8. 脱耦内核工具（recall_messages / screenshot_messages / remind），共享回合级 recalledMessageIds
  const recalledMessageIds = new Set<string>();
  const extraTools: SubagentTool[] = [];
  if (policy.recall) {
    extraTools.push({
      name: "recall_messages",
      description: "按关键词/发言人检索当前会话历史原话簿。",
      parameters: { type: "object", properties: { query: { type: "string" }, sender: { type: "string" }, around_message_id: { type: "string" }, days: { type: "integer" }, limit: { type: "integer" } } },
      execute: (args) => execRecallKernel(args, { chatKey: input.chatKey, chatlogRoot: deps.chatlogRoot, recalledMessageIds, messages: meta.messages }),
    });
  }
  if (policy.screenshot) {
    extraTools.push({
      name: "screenshot_messages",
      description: "截取当前 QQ 群聊消息生成图片引用。",
      parameters: { type: "object", properties: { count: { type: "integer" }, theme: { type: "string", enum: ["light", "dark"] }, anchor_message_id: { type: "string" } } },
      execute: (args) =>
        deps.renderQqScreenshot
          ? execScreenshotKernel(args, {
              chatKey: input.chatKey,
              isMaster: input.isMaster,
              master: deps.master,
              senderId: input.senderId,
              recalledMessageIds,
              renderQqScreenshot: deps.renderQqScreenshot,
              messages: meta.messages,
              signal,
            })
          : { isError: true, text: "screenshot_unavailable" },
    });
  }
  if (policy.remind) {
    extraTools.push({
      name: "remind",
      description: "管理当前群聊的定时提醒任务。",
      parameters: { type: "object", properties: { action: { type: "string", enum: ["add", "list", "cancel"] }, clock_time: { type: "string" }, offset_minutes: { type: "number" }, note: { type: "string" }, id: { type: "string" } }, required: ["action"] },
      execute: (args) =>
        execRemindKernel(args, {
          conversationId: 0,
          reminderTask: deps.reminderTask,
          messages: meta.messages,
          snapshotReminders: async () => [],
          commitAdd: async () => "queued",
          commitCancel: async () => false,
        }),
    });
  }

  return buildWorkerToolset({
    policy,
    conversationId: input.conversationId,
    chatKey: input.chatKey,
    jobId: input.jobId,
    drawScopeId,
    currentDate,
    signal,
    agentsRoot,
    promptRoot,
    manifests: meta.manifests,
    mediaRoot: deps.mediaRoot,
    memeTags: meta.memeTags,
    messages: meta.messages,
    sandboxTools,
    researchTools,
    ...(browserTool ? { browserTool } : {}),
    ...(drawTool ? { drawTool } : {}),
    ehTools,
    downloadTools,
    memeTools,
    extraTools,
    drawDeliveredPaths,
  });
}
