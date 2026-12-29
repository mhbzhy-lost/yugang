/**
 * 统一全能 Worker 的生产内核接线（≤350 LOC）：把主鱼 ToolPackageDeps（fish.toolDeps）与进程级配置
 * 映射成 `createProductionWorkerToolset` 的注入依赖。全部是真实内核调用（零第二份实现）：
 * browser → runBrowserSubagent（blockedUrl: isEhDomainUrl）；draw → runDrawSubagent；remind → fish.harness 快照 / 事务；
 * download → resolveAria2Config；recall → CHATLOG_DIR；screenshot → createQqScreenshotServiceFromEnv 同源实例。
 */
import { randomUUID } from "node:crypto";
import { runBrowserSubagent, type BrowserSubagentResult } from "../browser/agent.ts";
import { createBrowserSandboxSink } from "../browser/sandbox-sink.ts";
import { chatSandboxRoot, effectiveSandboxRoot } from "../channel/chat-sandbox.ts";
import { sanitizeUrl } from "../external/sanitize.ts";
import { resolveDownloadBackends } from "../external/qbittorrent.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { loadAgentBundle, renderPromptMessage, requireMessage } from "../prompt/index.ts";
import { researchBrowserClientOf } from "../subagents/research/tools.ts";
import { runDrawSubagent } from "../subagents/draw/index.ts";
import { isEhDomainUrl } from "../subagents/eh/url.ts";
import type { SubagentOutcome, SubagentToolResult } from "../subagents/types.ts";
import { RemindersDoc, makeReminderTask, type ReminderInput, type ReminderItem } from "../tools/remind/task.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import { tryAcquireBrowserLock } from "../tools/browser-shared.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { CHATLOG_DIR } from "../paths.ts";
import { resolveEffectiveDownloadDir } from "../fish-config-download.ts";
import type { ProductionWorkerToolsetDeps } from "./worker-wiring-tools.ts";
import type { ExecuteWorkerTurnInput } from "../worker/types.ts";
import { withSubagentMessages } from "../tools/subagent-messages.ts";

const BROWSER_MAX_STEPS_CAP = 30;
const BROWSER_MAX_STEPS_DEFAULT = 12;
const BROWSER_CLOSE_TIMEOUT_MS = 5_000;
const PERSONA = "默认";

/** remind 内核的持久化面：Worker 用 fish.harness 的真实 RemindersDoc 快照与事务（不碰 ToolExecutionApi）。 */
/**
 * Worker 侧只依赖 harness 的最小持久化面（结构类型）：绕开 pi-durable 文档 token 的 JsonObject 方差缺口
 * （与 runtime.ts 对 ChatsDoc 的存量告警同源），实现时由 runtime 在边界处做一次受控 cast。
 */
export interface ReminderTx {
  doc(token: typeof RemindersDoc, conversationId: ConversationId): Promise<{ items: ReminderItem[] }>;
  createTask(task: ReminderTask, input: ReminderInput, options: { ownership: { kind: "conversation" }; conversationId: ConversationId; background: true }): Promise<unknown>;
}
export interface HarnessRemindFacade {
  snapshot(token: typeof RemindersDoc, conversationId: ConversationId, ctx: unknown): Promise<{ readonly items: readonly ReminderItem[] } | undefined>;
  commit(change: (tx: ReminderTx) => Promise<void>, ctx: unknown): Promise<void>;
}
type ReminderTask = ReturnType<typeof makeReminderTask>;

export interface WorkerRemindStore {
  readonly snapshot: () => Promise<readonly ReminderItem[]>;
  readonly commitAdd: (entry: { item: Omit<ReminderItem, "id">; payload: ReminderInput }) => Promise<string>;
  readonly commitCancel: (id: string, now: number) => Promise<boolean>;
}

/** 主鱼 remind 工具同款：同一事务里跨同群会话聚合校验上限 + tx.createTask 建后台任务 + 写入清单。 */
export function createHarnessRemindStore(args: {
  readonly harness: HarnessRemindFacade;
  readonly ctx: unknown;
  readonly conversationIdOf: () => Promise<ConversationId>;
  readonly task: ReminderTask;
}): WorkerRemindStore {
  const { harness, ctx, task } = args;
  const store: WorkerRemindStore = {
    snapshot: async () => {
      const convId = await args.conversationIdOf();
      const doc = await harness.snapshot(RemindersDoc, convId, ctx);
      return doc?.items ?? [];
    },
    commitAdd: async ({ item, payload }) => {
      const convId = await args.conversationIdOf();
      let id = "";
      await harness.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, convId);
        const taskId = await tx.createTask(
          task,
          payload,
          { ownership: { kind: "conversation" }, conversationId: convId, background: true },
        );
        doc.items.push({ ...item, id: String(taskId) });
        id = String(taskId);
      }, ctx);
      return id;
    },
    commitCancel: async (id, now) => {
      const convId = await args.conversationIdOf();
      let ok = false;
      await harness.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, convId);
        const item = doc.items.find((i) => i.id === id && i.canceledAt === undefined);
        if (!item) return;
        item.canceledAt = now;
        ok = true;
      }, ctx);
      return ok;
    },
  };
  return store;
}

/** browser_browse 观测帧文案（标签 / 空值 / 提示）唯一来自 prompt/messages/subagents.jsonc。 */
function renderBrowserObservation(
  messages: Readonly<Record<string, string>> | undefined,
  result: BrowserSubagentResult,
  closeWarning?: string,
): string {
  const lines = [
    renderPromptMessage(messages, "worker_browser_obs_summary", { summary: result.summary || requireMessage(messages, "worker_browser_obs_summary_empty") }),
    renderPromptMessage(messages, "worker_browser_obs_steps", { steps: String(result.steps.length) }),
  ];
  for (const url of result.verifiedFinalUrls) lines.push(renderPromptMessage(messages, "worker_browser_obs_verified_url", { url }));
  if (result.indexFile) lines.push(renderPromptMessage(messages, "worker_browser_obs_index_file", { file: result.indexFile }));
  if (result.sandboxFiles.length > 0) {
    lines.push(renderPromptMessage(messages, "worker_browser_obs_sandbox_files", { count: String(result.sandboxFiles.length), files: result.sandboxFiles.join(", ") }));
  }
  if (result.indexFile || result.sandboxFiles.length > 0) lines.push(requireMessage(messages, "worker_browser_obs_hint"));
  if (result.warnings.length > 0) lines.push(renderPromptMessage(messages, "worker_browser_obs_warnings", { warnings: result.warnings.join("；") }));
  if (result.error) lines.push(renderPromptMessage(messages, "worker_browser_obs_error", { error: result.error }));
  if (closeWarning) lines.push(closeWarning);
  return lines.join("\n");
}

/** 生产 browser_browse 内核：侧车全局单飞 + 嵌套浏览器子代理（EH 域名围栏贯穿整个嵌套会话）+ 仅上报核验过的 finalUrl。 */
export function createWorkerBrowserBrowse(deps: ToolPackageDeps, conversationId: string): ProductionWorkerToolsetDeps["browserBrowse"] {
  // 观测帧文案取中心 prompt/messages（subagents.md）；deps.prompts.messages 缺 key 即抛错。
  const observationMessages = deps.prompts.messages;
  const renderObservation = (result: BrowserSubagentResult, closeWarning?: string) =>
    renderBrowserObservation(observationMessages, result, closeWarning);
  const client = researchBrowserClientOf(deps);
  const models = deps.models;
  const modelRef = deps.browserModelOf?.(conversationId) ?? deps.browserModel;
  if (!client || !models || !modelRef || !models.getModel(modelRef.provider, modelRef.modelId)) return undefined;
  return async ({ task, startUrl, signal, onActivity }) => {
    const release = tryAcquireBrowserLock();
    if (!release) return { isError: true, text: "browser_busy" };
    const runId = randomUUID().toLowerCase();
    let closeWarning: string | undefined;
    const closeSession = async (): Promise<void> => {
      try {
        await client.close(runId, AbortSignal.timeout(BROWSER_CLOSE_TIMEOUT_MS));
      } catch (error) {
        closeWarning = `client_close_failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
    try {
      const [primary, ...fallbacks] = [modelRef, ...(deps.browserFallbacksOf?.(conversationId) ?? deps.browserFallbacks ?? [])];
      const sandboxDir = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), deps.chatKeyOf?.(conversationId));
      const result = await runBrowserSubagent({
        runId,
        persona: PERSONA,
        task,
        ...(startUrl ? { startUrl } : {}),
        maxSteps: Math.max(1, Math.min(BROWSER_MAX_STEPS_CAP, Math.floor(deps.browserMaxSteps?.() ?? BROWSER_MAX_STEPS_DEFAULT))),
        models: models as never,
        modelRef: primary,
        ...(fallbacks.length > 0 ? { fallbackModelRefs: fallbacks } : {}),
        ...(deps.modelCircuit ? { circuit: deps.modelCircuit as ModelCircuitBreaker } : {}),
        prompts: deps.prompts,
        client,
        sandboxSink: createBrowserSandboxSink({ runId, conversationId, ...(sandboxDir ? { sandboxDir } : {}) }),
        signal,
        ...(onActivity ? { onActivity } : {}),
        blockedUrl: isEhDomainUrl,
      });
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(result.error ?? "aborted");
      await closeSession();
      const verifiedUrls = result.verifiedFinalUrls
        .filter((url) => !isEhDomainUrl(url))
        .map((url) => sanitizeUrl(url))
        .filter((url): url is string => url !== undefined);
      const empty = result.aborted && result.steps.length === 0;
      return {
        text: renderObservation(result, closeWarning),
        ...(empty ? { isError: true } : {}),
        ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
      } as SubagentToolResult;
    } finally {
      await closeSession();
      release();
    }
  };
}

/** 生产 generate_image 内核：复用画师子代理（runDrawSubagent）+ 主鱼同一条直发出口（deliverOutbound）。 */
export function createWorkerDrawRunner(
  deps: ToolPackageDeps,
  agentsRoot: string,
  conversationIdOf: () => Promise<ConversationId>,
): ProductionWorkerToolsetDeps["runDraw"] {
  const deliver = deps.deliverOutbound;
  const models = deps.models;
  if (!deliver || !models) return undefined;
  return async ({ prompt, ref, ratio, conversationId, drawScopeId, signal, onActivity, bypass }) => {
    const bundle = loadAgentBundle(agentsRoot, "draw");
    const candidates = deps.drawerChainOf?.(conversationId) ?? [];
    if (candidates.length === 0) throw new Error("draw_dispatch_no_model");
    const result = await runDrawSubagent({
      conversationId,
      resolveDeliverConversationId: async () => {
        const id = await conversationIdOf();
        return (id === undefined || Number(id) === 0 ? (conversationId as never) : id) as ConversationId;
      },
      jobId: drawScopeId,
      prompt,
      mode: "auto",
      refs: ref ? [ref] : [],
      ...(ratio ? { aspectRatio: ratio } : {}),
      snapshot: { bypass, trigger: undefined },
      signal,
      ...(onActivity ? { onActivity } : {}),
      deps: withSubagentMessages(deps),
      deliverOutbound: deliver,
      systemPrompt: bundle.systemPrompt,
      specs: bundle.tools,
      models: models as never,
      ...(deps.modelCircuit ? { circuit: deps.modelCircuit as ModelCircuitBreaker } : {}),
      candidates,
      drawModelGuides: deps.prompts.drawModelGuides,
    });
    const outcome: SubagentOutcome = result.outcome;
    return outcome;
  };
}

/** 生产下载内核：qBittorrent（BT 磁力）+ aria2（HTTP 直链）双后端复合客户端（.env 同源解析）+ 热配置下载目录。 */
export function createWorkerDownloadDeps(env: NodeJS.ProcessEnv, configDownloadDir?: string): Pick<ProductionWorkerToolsetDeps, "aria2" | "aria2Secret" | "downloadDir" | "aria2Configured"> {
  const resolved = resolveDownloadBackends(env);
  const client = resolved.createClient();
  if (!resolved.configured || !client) return { aria2Configured: false };
  return {
    aria2Configured: true,
    aria2: client,
    aria2Secret: resolved.secrets[0],
    downloadDir: resolveEffectiveDownloadDir(configDownloadDir, resolved.defaultDownloadDir),
  };
}

/** runtime.ts 唯一入口：按回合现解析全部生产内核依赖（主鱼 toolDeps 缺席的内核一律不挂载，fail-closed）。 */
export function createRuntimeToolsetDeps(args: {
  readonly getToolDeps: () => ToolPackageDeps | undefined;
  readonly harnessOf: () => HarnessRemindFacade | undefined;
  readonly ctx: unknown;
  readonly conversationIdOf: (chatKey: string) => Promise<ConversationId>;
  readonly renderQqScreenshot: ProductionWorkerToolsetDeps["renderQqScreenshot"];
  readonly env?: NodeJS.ProcessEnv;
  readonly agentsRoot: string;
}): (input: ExecuteWorkerTurnInput) => ProductionWorkerToolsetDeps {
  const env = args.env ?? process.env;
  return (input) => {
    const deps = args.getToolDeps();
    if (!deps) return { mediaRoot: "", chatlogRoot: CHATLOG_DIR, renderQqScreenshot: args.renderQqScreenshot };
    const remind =
      args.harnessOf() && deps.reminderTask
        ? createHarnessRemindStore({ harness: args.harnessOf()!, ctx: args.ctx, conversationIdOf: () => args.conversationIdOf(input.chatKey), task: deps.reminderTask as ReminderTask })
        : undefined;
    return {
      mediaRoot: deps.mediaRoot,
      toolPackage: deps,
      chatlogRoot: CHATLOG_DIR,
      renderQqScreenshot: args.renderQqScreenshot,
      master: deps.master,
      ...(remind ? { remindStore: remind } : {}),
      ...(deps.browserEnabled?.() === false ? {} : { browserBrowse: createWorkerBrowserBrowse(deps, input.conversationId) }),
      ...(deps.drawEnabled?.() === false ? {} : { runDraw: createWorkerDrawRunner(deps, args.agentsRoot, () => args.conversationIdOf(input.chatKey)) }),
      ...createWorkerDownloadDeps(env),
    };
  };
}
