/**
 * 生产级全能一次性 Worker 工具装配器（≤350 LOC）。
 * 严格按 `policy` 权限与环境变量/客户端可用性按需挂载真实生产内核（零第二份实现），
 * 供 `src/app/worker-wiring.ts` 的 `defaultBuildToolset` 与单测直接复用。
 */
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../paths.ts";
import { loadAgentBundle, loadAgentToolSpecs, loadPrompts, requireMessage } from "../prompt/index.ts";
import { loadToolManifests } from "../tools/manifest.ts";
import { createSandboxClient, type SandboxClient } from "../sandbox/client.ts";
import { createBaseSandboxTools } from "../subagents/sandbox-base.ts";
import { createDownloadSubagentTools } from "../subagents/download/tools.ts";
import { createResearchSubagentTools } from "../subagents/research/tools.ts";
import { createEhSubagentTools } from "../subagents/eh/tools.ts";
import { createMemeManagerTools } from "../subagents/meme-ingest/tools.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import type { WorkerRemindStore } from "./worker-wiring-runtime.ts";
import type { Aria2Client } from "../external/aria2.ts";
import { createBlackboxBrowserTool } from "../worker/blackbox-browser.ts";
import { createBlackboxDrawTool } from "../worker/blackbox-draw.ts";
import {
  createWorkerFetchImageTool,
  createWorkerImageSearchTool,
  createWorkerLookTool,
} from "../worker/image-tools.ts";
import { execRecallKernel, execRemindKernel, execScreenshotKernel } from "../worker/kernels.ts";
import { createWorkerStreamTools, createWorkerVideoTool } from "../worker/stream-video-tools.ts";
import { buildWorkerToolset, requireToolManifest, type WorkerToolset } from "../worker/tools.ts";
import { loadWorkerToolSpecs } from "../worker/specs.ts";
import { createWorkerSendFileTool, type WorkerArtifactDelivery } from "../worker/send-file.ts";
import { createWorkerSendMessageTool, type WorkerDirectMessageDelivery } from "../worker/send-message.ts";
import { extractLinks } from "../egress/seen-links.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../channel/chat-sandbox.ts";
import type { SubagentOutcome, SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import type { ExecuteWorkerTurnInput, WorkerCapabilityPolicy } from "../worker/types.ts";
import type { ScreenshotRequest, ScreenshotResult } from "../screenshot/index.ts";
import type { ToolManifest } from "../tools/types.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import { withSubagentMessages } from "../tools/subagent-messages.ts";

export interface ProductionWorkerToolsetDeps {
  readonly mediaRoot: string;
  /** 群聊沙盒根；缺失时 send_file 严格 fail-closed 不挂载。 */
  readonly sandboxRoot?: string;
  /** send_file 宿主直出回调（direct 模式绝不传 recordTranscript）。 */
  readonly deliverArtifact?: (item: WorkerArtifactDelivery) => Promise<void> | void;
  /** send_message 宿主直出回调（direct 模式绝不传 recordTranscript）。 */
  readonly sendMessage?: (item: WorkerDirectMessageDelivery) => Promise<void> | void;
  /** 与宿主共享的已直发媒体集合（闭合去重）。 */
  readonly deliveredMediaPaths?: Set<string>;
  /** 与宿主共享的已直发文件集合（闭合去重）。 */
  readonly deliveredFilePaths?: Set<string>;
  readonly extraSecrets?: readonly string[];
  readonly agentsRoot?: string;
  readonly promptRoot?: string;
  readonly toolsRoot?: string;
  readonly memeTags?: readonly string[];
  readonly messages?: Record<string, string>;
  readonly manifests?: readonly ToolManifest[];
  readonly sandboxUrl?: string;
  readonly sandboxClient?: SandboxClient;
  readonly browserBrowse?: (args: {
    task: string;
    startUrl?: string;
    blockedUrl: (url: string) => boolean;
    signal: AbortSignal;
    onActivity?: () => void;
  }) => Promise<SubagentToolResult>;
  readonly runDraw?: (args: {
    prompt: string;
    ref?: string;
    ratio?: string;
    conversationId: string;
    drawScopeId: string;
    signal: AbortSignal;
    onActivity?: () => void;
    bypass?: BypassPayload;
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
  readonly master?: string;
  /** 主鱼装配进各工具包的生产依赖（fish.toolDeps）：给了才挂载检索 / EH / 表情 / 画图 / 浏览器内核。 */
  readonly toolPackage?: ToolPackageDeps;
  /** remind 持久化面（生产为 fish.harness 真实 RemindersDoc）；缺省不挂载 remind。 */
  readonly remindStore?: WorkerRemindStore;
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

/** 真实检索内核（search / bili_search / x_search / slang_lookup）：复用调研子代理的 createResearchSubagentTools，按通道探测自动裁剪未就绪腿。 */
function realResearchTools(deps: ToolPackageDeps, agentsRoot: string, input: ExecuteWorkerTurnInput): SubagentTool[] {
  const names = new Set(["search", "bili_search", "x_search", "slang_lookup"]);
  const specs = loadAgentToolSpecs(agentsRoot, "worker/research-tools.json");
  const { tools } = createResearchSubagentTools({
    deps,
    specs,
    conversationId: input.conversationId,
    jobId: input.jobId,
    unlimitedQuotas: true,
    fallbackGlobalToCn: true,
  });
  return tools.filter((tool) => names.has(tool.name));
}

/** 真实 EH 内核（eh_browse / saucenao）：复用 EH 管家 createEhSubagentTools（seen-links 按 jobId 登记）。 */
function realEhTools(deps: ToolPackageDeps, agentsRoot: string, input: ExecuteWorkerTurnInput): SubagentTool[] {
  const names = new Set(["eh_browse", "saucenao"]);
  const bundle = loadAgentBundle(agentsRoot, "eh");
  const { tools } = createEhSubagentTools({
    deps,
    specs: bundle.tools,
    conversationId: input.conversationId,
    jobId: input.jobId,
  });
  return tools.filter((tool) => names.has(tool.name));
}

/** 真实表情包管理内核：复用 Meme Manager createMemeManagerTools，按 policy 裁剪（主人专属工具只对 memeMasterManage 挂载）。 */
function realMemeTools(
  deps: ToolPackageDeps,
  agentsRoot: string,
  policy: WorkerCapabilityPolicy,
  input: ExecuteWorkerTurnInput,
  messages: Record<string, string>,
  memeTags: readonly string[],
): SubagentTool[] {
  const specs = loadAgentToolSpecs(agentsRoot, "worker/meme-ingest-tools.json");
  const allowed = new Set<string>();
  if (policy.memeRead) allowed.add("meme_search").add("meme_list");
  if (policy.memeAdd || policy.memeMasterManage) allowed.add("meme_add").add("meme_update");
  if (policy.memeMasterManage) allowed.add("meme_remove").add("meme_inbox_scan");
  const { tools } = createMemeManagerTools({
    deps,
    specs,
    conversationId: input.conversationId,
    jobId: input.jobId,
    refs: [...policy.allowedMediaRefs],
    fromInbox: policy.memeMasterManage,
    isMaster: policy.memeMasterManage,
    messages,
    moods: memeTags,
  });
  return tools.filter((tool) => allowed.has(tool.name));
}

/** 已有工具包者（recall_messages / screenshot_messages / remind）的 name / description / parameters 逐字来自 ToolManifest。 */
function manifestSchema(manifest: ToolManifest): Pick<SubagentTool, "name" | "description" | "parameters"> {
  return { name: manifest.name, description: manifest.description, parameters: manifest.parameters as SubagentTool["parameters"] };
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
  // 双源清零：Worker 专属工具 Schema 取 agents/worker/tools.json；已有工具包者取 ToolManifest，代码不手写。
  const workerSpecs = loadWorkerToolSpecs(agentsRoot);
  const manifestByName = new Map<string, ToolManifest>(meta.manifests.map((m) => [m.name, m]));

  // 子代理视图：中心文案 + 内部包文案（search / eh_browse / look 等内核的回执 key 不得缺）
  const pkg = deps.toolPackage ? withSubagentMessages(deps.toolPackage) : undefined;
  // 1. 沙盒五件套（policy.sandbox && SANDBOX_URL / sandboxClient）
  const sandboxClient =
    policy.sandbox
      ? (deps.sandboxClient ?? pkg?.sandboxClient ?? (deps.sandboxUrl?.trim() ? createSandboxClient({ baseUrl: deps.sandboxUrl.trim() }) : undefined))
      : undefined;
  const sandboxTools: SubagentTool[] = sandboxClient
    ? createBaseSandboxTools({ client: sandboxClient, scopeDir: input.chatDir }).tools
    : [];

  // 2. 检索工具（search / bili_search / x_search / slang_lookup + image_search + fetch_image）
  const researchTools: SubagentTool[] =
    policy.web && pkg
      ? [...(deps.researchToolsOverride ?? realResearchTools(pkg, agentsRoot, input))]
      : [];
  const effectiveMediaRoot = deps.mediaRoot || pkg?.mediaRoot || "";
  if (policy.web && pkg?.searchKey && effectiveMediaRoot) {
    researchTools.push(
      createWorkerImageSearchTool({
        apiKey: pkg.searchKey,
        mediaRoot: effectiveMediaRoot,
        sandboxRoot: pkg.sandboxRoot,
        chatKey: input.chatKey,
        isMaster: input.isMaster,
        maxMediaBytes: pkg.limits?.maxMediaBytes,
        messages: meta.messages,
        specs: workerSpecs,
      }),
    );
  }
  if (policy.web && policy.sandbox && effectiveMediaRoot && (sandboxClient || pkg)) {
    researchTools.push(
      createWorkerFetchImageTool({
        mediaRoot: effectiveMediaRoot,
        sandboxRoot: pkg?.sandboxRoot,
        chatKey: input.chatKey,
        maxBytes: pkg?.limits?.maxMediaBytes,
        specs: workerSpecs,
      }),
    );
  }

  // 3. 黑盒 browser_browse（强制 blockedUrl: isEhDomainUrl）
  const browserTool: SubagentTool | undefined =
    policy.web && deps.browserBrowse ? createBlackboxBrowserTool({ runBrowse: deps.browserBrowse, specs: workerSpecs }) : undefined;

  // 4. 黑盒 generate_image（固定 drawScopeId + isDrawScopeUncertain 禁重）
  const drawDeliveredPaths = new Set<string>();
  const drawTool: SubagentTool | undefined =
    policy.draw && deps.runDraw
      ? createBlackboxDrawTool({
          conversationId: input.conversationId,
          drawScopeId,
          drawDeliveredPaths,
          runDraw: deps.runDraw,
          specs: workerSpecs,
          messages: meta.messages,
          ...(input.bypass ? { bypass: input.bypass } : {}),
        })
      : undefined;

  // 5. EH 工具（policy.eh）
  const ehTools: SubagentTool[] = policy.eh
    ? [...(deps.ehToolsOverride ?? (pkg ? realEhTools(pkg, agentsRoot, input) : []))]
    : [];

  // 6. 下载工具（policy.download && aria2）
  let downloadTools: SubagentTool[] = [];
  if (policy.download && deps.aria2) {
    const aria2 = deps.aria2;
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
      ? [...(deps.memeToolsOverride ?? (pkg ? realMemeTools(pkg, agentsRoot, policy, input, meta.messages, meta.memeTags) : []))]
      : [];

  // 8. 脱耦内核工具（recall_messages / screenshot_messages / remind），共享回合级 recalledMessageIds
  const recalledMessageIds = new Set<string>();
  const extraTools: SubagentTool[] = [];
  if (!policy.chatDrawFastOnly && pkg?.models && (pkg.visionModelOf?.(input.conversationId) ?? pkg.visionModel)) {
    extraTools.push(
      createWorkerLookTool({
        deps: pkg,
        conversationId: input.conversationId,
        chatKey: input.chatKey,
        isMaster: input.isMaster,
        messages: meta.messages,
        specs: workerSpecs,
      }),
    );
  }
  if (policy.streamRead && deps.chatlogRoot) {
    extraTools.push(
      ...createWorkerStreamTools({
        chatKey: input.chatKey,
        chatlogRoot: deps.chatlogRoot,
        manifests: manifestByName,
      }),
    );
  }
  const videoManifest = manifestByName.get("video");
  if (policy.videoWatch && !policy.chatDrawFastOnly && videoManifest) {
    extraTools.push(createWorkerVideoTool({ manifest: videoManifest }));
  }
  if (policy.recall) {
    extraTools.push({
      ...manifestSchema(requireToolManifest(manifestByName, "recall_messages")),
      execute
: (args) => execRecallKernel(args, { chatKey: input.chatKey, chatlogRoot: deps.chatlogRoot, recalledMessageIds, messages: meta.messages }),
    });
  }
  if (policy.screenshot) {
    extraTools.push({
      ...manifestSchema(requireToolManifest(manifestByName, "screenshot_messages")),
      execute
: (args) =>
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
          : { isError: true, text: requireMessage(meta.messages, "screenshot_messages_disabled") },
    });
  }
  const remindStore = deps.remindStore;
  if (policy.remind && remindStore) {
    // 参数面直接复用 remind 工具包 schema（含 by / target / target_user_id / repeat）
    extraTools.push({
      ...manifestSchema(requireToolManifest(manifestByName, "remind")),
      execute: (args) =>
        execRemindKernel(args, {
          conversationId: Number(input.conversationId) || 0,
          senderId: input.senderId,
          persona: pkg?.sessionScopeOf?.(input.conversationId)?.persona?.trim() || undefined,
          membersOf: pkg?.membersOf ? () => pkg.membersOf!(input.conversationId) : undefined,
          reminderTask: remindStore,
          messages: meta.messages,
          snapshotReminders: remindStore.snapshot,
          commitAdd: remindStore.commitAdd,
          commitCancel: remindStore.commitCancel,
        }),
    });
  }

  // 9. 直出工具：send_file（沙盒根解析失败严格 fail-closed）/ send_message（仅 direct）
  const verifiedUrls = new Set<string>(extractLinks(input.task));
  const sendFileSandboxDir = chatSandboxRoot(
    effectiveSandboxRoot(deps.sandboxRoot ?? pkg?.sandboxRoot, effectiveMediaRoot),
    input.chatKey,
  );
  if (
    policy.sendFile &&
    deps.deliverArtifact &&
    sendFileSandboxDir &&
    deps.deliveredMediaPaths &&
    deps.deliveredFilePaths
  ) {
    extraTools.push(
      createWorkerSendFileTool({
        jobId: input.jobId,
        sandboxDir: sendFileSandboxDir,
        specs: workerSpecs,
        messages: meta.messages,
        deliver: deps.deliverArtifact,
        deliveredMediaPaths: deps.deliveredMediaPaths,
        deliveredFilePaths: deps.deliveredFilePaths,
        drawDeliveredPaths,
      }),
    );
  }
  if (policy.sendMessage && deps.sendMessage) {
    extraTools.push(
      createWorkerSendMessageTool({
        jobId: input.jobId,
        isGroup: input.kind === "group",
        ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
        specs: workerSpecs,
        messages: meta.messages,
        verifiedUrls,
        ...(deps.extraSecrets ? { extraSecrets: deps.extraSecrets } : {}),
        deliver: deps.sendMessage,
      }),
    );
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
    verifiedUrls,
  });
}
