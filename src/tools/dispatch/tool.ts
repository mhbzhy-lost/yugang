/**
 * dispatch —— 主鱼唯一统一派单与在途任务管控工具（全一次性全能 Worker）。
 * - action="run"（默认）：同步冻结 triggerSnapshot / roundMediaRefs / VideoPoolDoc 后入队 AsyncJobCoordinator；
 *   好友私聊且 chatDrawFastOnly === true 时直接 await 本地 runChatDrawFastPath（绝不走云端 Worker）。
 * - action="list" | "cancel"：严格按本会话 chatKey 隔离查询 / 取消。
 * - tool-surface 的 skipsSeenLinkHarvest 必须包含 "dispatch"，防 list 回显未核验 URL 洗白进 seen-links。
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderPromptMessage, requireMessage } from "../../prompt/index.ts";
import { isGroupChatKey, isMasterPrivateChat, isMasterUserOn, parseChatAddress, type ChatKind } from "../../channel/address.ts";
import { chatSandboxDirOf } from "../../channel/chat-sandbox.ts";
import { resolveWorkerPolicy } from "../../worker/policy.ts";
import { executeWorkerTurn } from "../../worker/host.ts";
import type { WorkerTriggerSnapshot, WorkerVideoPoolEntry } from "../../worker/types.ts";
import { VideoPoolDoc, videoPoolKeyOf } from "../../external/video-pool.ts";
import { runChatDrawFastPath } from "../../subagents/draw/chat-fast-path.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { AsyncJobInfo, ToolManifest, ToolPackageDeps } from "../types.ts";

export interface DispatchArgs {
  action?: "run" | "list" | "cancel";
  task?: string;
  jobId?: string;
}

export interface DispatchEnqueuePayload {
  readonly chatKey: string;
  readonly brief: string;
  readonly task: string;
  readonly roundMediaRefs?: readonly string[];
  readonly triggerSnapshot?: WorkerTriggerSnapshot;
  readonly videoPoolSnapshot?: readonly WorkerVideoPoolEntry[];
}

export interface DispatchActionContext {
  readonly conversationId: string;
  readonly chatKey: string;
  readonly chatDir: string;
  readonly kind: ChatKind;
  readonly groupId?: string;
  readonly senderId?: string;
  readonly isMaster: boolean;
  readonly isFriendPrivate?: boolean;
  readonly chatDrawEnabled?: boolean;
  readonly ehGroups: ReadonlySet<string>;
  readonly aria2Configured: boolean;
  readonly roundMediaRefs?: readonly string[];
  readonly triggerSnapshot?: WorkerTriggerSnapshot;
  readonly videoPoolSnapshot?: readonly WorkerVideoPoolEntry[];
  readonly runFastChatDraw?: (task: string) => Promise<{ text: string }>;
  readonly enqueueWorkerJob: (payload: DispatchEnqueuePayload) => { jobId: string } | Promise<{ jobId: string }>;
  readonly listJobs: (chatKey: string) => readonly AsyncJobInfo[];
  readonly cancelJob: (chatKey: string, jobId: string) => boolean;
}

/** 直接调用方（单测 / 非工具面调用）缺省使用本包自带的 messages.json；生产经 deps.prompts.messages（子代理视图）。 */
let ownMessages: Record<string, string> | undefined;
function dispatchOwnMessages(): Record<string, string> {
  ownMessages ??= JSON.parse(readFileSync(new URL("./messages.json", import.meta.url), "utf8")) as Record<string, string>;
  return ownMessages;
}

export async function runDispatchAction(
  args: DispatchArgs,
  ctx: DispatchActionContext,
  messages: Record<string, string> = dispatchOwnMessages(),
): Promise<{ text: string }> {
  const action = args.action ?? "run";

  if (action === "list") {
    const jobs = ctx.listJobs(ctx.chatKey);
    if (jobs.length === 0) return { text: requireMessage(messages, "dispatch_list_empty") };
    const lines = jobs.map((j) => renderPromptMessage(messages, "dispatch_job_line", { jobId: j.jobId, status: j.status, brief: j.brief }));
    return { text: `${renderPromptMessage(messages, "dispatch_list_head", { count: String(jobs.length) })}\n${lines.join("\n")}` };
  }

  if (action === "cancel") {
    const jobId = (args.jobId ?? "").trim();
    if (!jobId) return { text: requireMessage(messages, "dispatch_cancel_job_required") };
    const ok = ctx.cancelJob(ctx.chatKey, jobId);
    return { text: renderPromptMessage(messages, ok ? "dispatch_cancel_requested" : "dispatch_cancel_not_found", { jobId }) };
  }

  const task = (args.task ?? "").trim();
  if (!task) {
    throw new Error(`dispatch_task_required: ${requireMessage(messages, "dispatch_task_required")}`);
  }

  const policy = resolveWorkerPolicy({
    kind: ctx.kind,
    groupId: ctx.groupId,
    isMaster: ctx.isMaster,
    isFriendPrivate: ctx.isFriendPrivate,
    chatDrawEnabled: ctx.chatDrawEnabled,
    ehGroups: ctx.ehGroups,
    aria2Configured: ctx.aria2Configured,
    roundMediaRefs: ctx.roundMediaRefs,
  });
  if (!policy) {
    throw new Error(`dispatch_denied: ${requireMessage(messages, "dispatch_denied_session")}`);
  }

  if (policy.chatDrawFastOnly) {
    if (!ctx.runFastChatDraw) {
      throw new Error(`dispatch_denied: ${requireMessage(messages, "dispatch_denied_fast_lane")}`);
    }
    return ctx.runFastChatDraw(task);
  }

  // 同步冻结上下文快照，杜绝异步排队期间被下一轮覆盖
  const frozenMediaRefs = ctx.roundMediaRefs ? [...ctx.roundMediaRefs] : undefined;
  const frozenVideoPool = ctx.videoPoolSnapshot ? [...ctx.videoPoolSnapshot] : undefined;
  const queued = await ctx.enqueueWorkerJob({
    chatKey: ctx.chatKey,
    brief: task.slice(0, 60),
    task,
    ...(frozenMediaRefs ? { roundMediaRefs: frozenMediaRefs } : {}),
    ...(ctx.triggerSnapshot ? { triggerSnapshot: ctx.triggerSnapshot } : {}),
    ...(frozenVideoPool ? { videoPoolSnapshot: frozenVideoPool } : {}),
  });
  return { text: renderPromptMessage(messages, "dispatch_accepted", { jobId: queued.jobId }) };
}

export function createDispatchTool(
  manifest: ToolManifest,
  deps: ToolPackageDeps,
): ToolRegistration | undefined {
  const coordinator = deps.asyncJobCoordinator;
  if (!coordinator) return undefined;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<DispatchArgs>(manifest),
    execute: async (args, api, context) => {
      const convId = String(api.conversationId);
      const chatKey = deps.chatKeyOf?.(convId) ?? `unknown:${convId}`;
      const isGroup = isGroupChatKey(chatKey);
      const addr = parseChatAddress(chatKey);
      const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
        | { run?: { inputs?: unknown[] } }
        | undefined;
      const round = live?.run?.inputs?.[0];
      const trigger = round !== undefined ? deps.triggerOf?.(round) : undefined;
      const masterRef = deps.masters ?? deps.master;
      const isMaster = trigger?.userId !== undefined && isMasterUserOn(masterRef, addr?.platform ?? "qq", trigger.userId);
      const isMasterPrivate = isMasterPrivateChat(masterRef, chatKey);
      const isFriendPrivate = !isGroup && !isMaster && !isMasterPrivate;
      const roundMediaRefs = round !== undefined ? deps.roundMediaRefsOf?.(round) : undefined;
      const chatDrawEnabled = deps.chatDrawEnabledOf?.(chatKey) === true;
      const chatDir = chatSandboxDirOf(chatKey) ?? chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");
      const rawPool = (await api.snapshot(VideoPoolDoc, videoPoolKeyOf(chatKey, api.conversationId), context)) as
        | { entries?: WorkerVideoPoolEntry[] }
        | undefined;
      const videoPoolSnapshot = Array.isArray(rawPool?.entries) ? [...rawPool.entries] : undefined;
      const deliverOutbound = deps.deliverOutbound;
      const localDrawLlmUrl = deps.localDrawLlmUrl;
      const persona = deps.sessionScopeOf?.(convId)?.persona;
      const activeConversationIdOf = deps.activeConversationIdOf;
      const runFastChatDraw =
        chatDrawEnabled && deps.comfyUrl && localDrawLlmUrl && deliverOutbound
          ? async (task: string) => {
              const fast = await runChatDrawFastPath({
                conversationId: convId,
                deliverConversationId: api.conversationId,
                ...(activeConversationIdOf ? { resolveDeliverConversationId: () => activeConversationIdOf(chatKey) } : {}),
                chatKey,
                jobId: `chat-draw-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
                prompt: task,
                ...(persona ? { persona } : {}),
                signal: context.abortSignal ?? new AbortController().signal,
                deps,
                localDrawLlmUrl,
                deliverOutbound,
                ...(deps.drawExec ? { execGraphImpl: deps.drawExec } : {}),
              });
              return {
                text: fast.status === "delivered"
                  ? requireMessage(deps.prompts.messages, "dispatch_fast_done")
                  : renderPromptMessage(deps.prompts.messages, "dispatch_fast_failed", { reason: fast.reason ?? fast.status }),
              };
            }
          : undefined;

      const res = await runDispatchAction(args, {
        conversationId: convId,
        chatKey,
        chatDir,
        kind: isGroup ? "group" : "private",
        ...(isGroup && addr ? { groupId: addr.id } : {}),
        ...(trigger?.userId !== undefined ? { senderId: String(trigger.userId) } : {}),
        isMaster,
        isFriendPrivate,
        chatDrawEnabled,
        ehGroups: deps.ehGroups ?? new Set<string>(),
        aria2Configured: deps.workerHost?.aria2Configured ?? false,
        ...(roundMediaRefs ? { roundMediaRefs } : {}),
        ...(trigger ? { triggerSnapshot: trigger } : {}),
        ...(videoPoolSnapshot ? { videoPoolSnapshot } : {}),
        ...(runFastChatDraw ? { runFastChatDraw } : {}),
        enqueueWorkerJob: (payload) => {
          const host = deps.workerHost;
          if (!host) {
            throw new Error(`dispatch_denied: ${requireMessage(deps.prompts.messages, "dispatch_denied_host")}`);
          }
          const handle = coordinator.enqueue({
            chatKey: payload.chatKey,
            kind: "worker",
            brief: payload.brief,
            ...(trigger?.messageId !== undefined ? { originMsgId: trigger.messageId } : {}),
          });
          void executeWorkerTurn(
            {
              conversationId: convId,
              chatKey: payload.chatKey,
              chatDir,
              kind: isGroup ? "group" : "private",
              ...(isGroup && addr ? { groupId: addr.id } : {}),
              ...(trigger?.userId !== undefined ? { senderId: String(trigger.userId) } : {}),
              isMaster,
              isFriendPrivate,
              deliveryMode: "inject",
              task: payload.task,
              jobId: handle.jobId,
              drawScopeId: `draw-${handle.jobId}`,
              ...(payload.triggerSnapshot ? { triggerSnapshot: payload.triggerSnapshot } : {}),
              ...(payload.roundMediaRefs ? { roundMediaRefs: payload.roundMediaRefs } : {}),
              ...(payload.videoPoolSnapshot ? { videoPoolSnapshot: payload.videoPoolSnapshot } : {}),
              gifAutoCollect: host.gifAutoCollectOf?.(payload.chatKey),
              drawEnabled: host.drawEnabledOf?.(),
              screenshotAvailable: host.screenshotAvailable,
              signal: handle.signal,
            },
            host,
          )
            .then((outcome) => {
              const status = outcome.status === "ok" ? "ok" : outcome.status === "aborted" ? "aborted" : "failed";
              const fallbackSummary =
                status === "ok"
                  ? outcome.summary
                  : outcome.summary || outcome.error || requireMessage(deps.prompts.messages, outcome.status === "busy" ? "dispatch_result_busy" : "dispatch_result_failed");
              return handle.settle({
                status,
                summary: fallbackSummary,
                verifiedUrls: outcome.verifiedUrls,
                mediaPaths: outcome.mediaPaths,
                filePaths: outcome.filePaths,
                deliveredFilePaths: outcome.deliveredFilePaths,
                drawDeliveredPaths: [
                  ...new Set([...outcome.drawDeliveredPaths, ...outcome.deliveredMediaPaths]),
                ],
                usage: outcome.usage,
                ...(outcome.error ? { error: outcome.error } : {}),
                steps: outcome.steps,
                durationMs: outcome.durationMs,
                ...(outcome.ttftMs !== undefined ? { ttftMs: outcome.ttftMs } : {}),
              });
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              return handle.settle({
                status: "failed",
                summary: renderPromptMessage(deps.prompts.messages, "dispatch_failed_summary", { message: msg.slice(0, 200) }),
                verifiedUrls: [],
                mediaPaths: [],
                usage: [],
                error: msg,
                steps: 0,
                durationMs: 0,
              });
            });
          return { jobId: handle.jobId };
        },
        listJobs: (key) => deps.asyncJobs?.listForChat(key) ?? [],
        cancelJob: (key, id) => deps.asyncJobs?.cancel(key, id) ?? false,
      }, deps.prompts.messages);

      return { output: [{ type: "text", text: res.text }] };
    },
  });
}
