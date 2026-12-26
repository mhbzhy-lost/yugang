/**
 * dispatch —— 主鱼唯一统一派单与在途任务管控工具（全一次性全能 Worker）。
 * - action="run"（默认）：同步冻结 triggerSnapshot / roundMediaRefs / VideoPoolDoc 后入队 AsyncJobCoordinator；
 *   好友私聊且 chatDrawFastOnly === true 时直接 await 本地 runChatDrawFastPath（绝不走云端 Worker）。
 * - action="list" | "cancel"：严格按本会话 chatKey 隔离查询 / 取消。
 * - tool-surface 的 skipsSeenLinkHarvest 必须包含 "dispatch"，防 list 回显未核验 URL 洗白进 seen-links。
 */
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { isGroupChatKey, isMasterUserOn, parseChatAddress, type ChatKind } from "../../channel/address.ts";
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

export async function runDispatchAction(
  args: DispatchArgs,
  ctx: DispatchActionContext,
): Promise<{ text: string }> {
  const action = args.action ?? "run";

  if (action === "list") {
    const jobs = ctx.listJobs(ctx.chatKey);
    if (jobs.length === 0) return { text: "当前会话没有在途后台任务。" };
    const lines = jobs.map((j) => `- ${j.jobId} [${j.status}] ${j.brief}`);
    return { text: `当前会话在途任务（${jobs.length}）：\n${lines.join("\n")}` };
  }

  if (action === "cancel") {
    const jobId = (args.jobId ?? "").trim();
    if (!jobId) return { text: "请提供要取消的 jobId。" };
    const ok = ctx.cancelJob(ctx.chatKey, jobId);
    return { text: ok ? `已请求取消任务 ${jobId}。` : `未找到当前会话的可取消任务：${jobId}` };
  }

  const task = (args.task ?? "").trim();
  if (!task) {
    throw new Error("dispatch_task_required: 缺少 task 说明");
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
    throw new Error("dispatch_denied: 当前会话未开启后台派单能力");
  }

  if (policy.chatDrawFastOnly) {
    if (!ctx.runFastChatDraw) {
      throw new Error("dispatch_denied: 本地极速画图通道未接线");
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
  return { text: `已派发后台任务 ${queued.jobId}，完成后将自动回报。` };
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
      const isFriendPrivate = !isGroup && !isMaster;
      const roundMediaRefs = round !== undefined ? deps.roundMediaRefsOf?.(round) : undefined;
      const chatDrawEnabled = deps.chatDrawEnabledOf?.(chatKey) === true;
      const chatDir = chatSandboxDirOf(chatKey) ?? chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");
      const rawPool = (await api.snapshot(VideoPoolDoc, videoPoolKeyOf(chatKey, api.conversationId), context)) as
        | { entries?: WorkerVideoPoolEntry[] }
        | undefined;
      const videoPoolSnapshot = Array.isArray(rawPool?.entries) ? [...rawPool.entries] : undefined;
      const deliverOutbound = deps.deliverOutbound;
      const runFastChatDraw =
        chatDrawEnabled && deps.comfyUrl && deps.localDrawLlmUrl && deliverOutbound
          ? async (task: string) => {
              const fast = await runChatDrawFastPath({
                prompt: task,
                comfyUrl: deps.comfyUrl!,
                localDrawLlmUrl: deps.localDrawLlmUrl!,
                mediaRoot: deps.mediaRoot,
                signal: context.abortSignal,
                deliver: async (mediaRef) => {
                  await deliverOutbound(convId, { items: [], media: mediaRef, at: Date.now(), key: `chat-draw:${Date.now().toString(36)}` });
                },
              } as never);
              return { text: fast.status === "ok" ? "已生成配图并发送。" : `快速配图未完成：${fast.reason ?? fast.status}` };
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
            throw new Error("dispatch_denied: 后台 Worker 宿主未装配");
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
                  : outcome.summary || outcome.error || (outcome.status === "busy" ? "当前会话已有后台任务在运行" : "后台任务执行失败");
              return handle.settle({
                status,
                summary: fallbackSummary,
                verifiedUrls: outcome.verifiedUrls,
                mediaPaths: outcome.mediaPaths,
                filePaths: outcome.filePaths,
                deliveredFilePaths: outcome.deliveredFilePaths,
                drawDeliveredPaths: outcome.drawDeliveredPaths,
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
                summary: `后台任务执行异常：${msg.slice(0, 200)}`,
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
      });

      return { output: [{ type: "text", text: res.text }] };
    },
  });
}
