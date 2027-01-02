/**
 * 群聊 Router → Worker 派活与收口（自 rounds.ts 抽离，守 rounds.ts LOC 棘轮）：
 * - Router 派活（req.messages.length > 0）走 `direct`：开工通知 / 产物 / Markdown 卡片 / 失败回执
 *   全部由 worker/host.ts 直出，Speaker 零回注，仅 `handle.settle(..., "none")` 释槽；
 * - 安静暖场自由拍（req.messages.length === 0）保持 `inject`：产物图直发 + 摘要回注 Speaker 闲聊；
 * - direct 模式宿主未出站（host 不可用 / denied / busy / 外层异常）时补发 worker_task_failed 防静默，
 *   机械 @ 派活人且绝不传 recordTranscript: true。
 */
import { isMasterUserOn, parseChatAddress } from "../channel/address.ts";
import { chatSandboxDirOf, chatSandboxRoot } from "../channel/chat-sandbox.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { renderPromptMessage } from "../prompt/index.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import { requesterLabelOf, type AsyncJobCoordinator, type AsyncJobHandle } from "./async-jobs.ts";
import type { GroupDirectWorkerRequest, GroupDirectWorkerResult } from "./group-direct-round.ts";
import { executeWorkerTurn } from "../worker/host.ts";
import { deliverWorkerProducedMedia } from "../worker/media-delivery.ts";
import type { WorkerHostDeps } from "../worker/types.ts";
import {
  cleanEnvelopeText,
  DISPATCH_RECENT_MESSAGES_DEFAULT,
  EH_LINK_REDACTED,
  renderContextEnvelopeBlock,
} from "../subagents/context-envelope.ts";

const EH_LINK_RE = /https?:\/\/(?:exhentai\.org|e-hentai\.org)\S*/gi;

/** 清洗 Worker 前情信封（引用原文 + 最近 6 条群聊原话，EH 链接脱敏）。 */
export function buildWorkerContextEnvelope(input: {
  readonly quotedText?: string;
  readonly recentMessages?: readonly string[];
  readonly maxRecent?: number;
}): string {
  const cap = input.maxRecent ?? DISPATCH_RECENT_MESSAGES_DEFAULT;
  const redactEh = (s: string) => s.replace(EH_LINK_RE, EH_LINK_REDACTED);
  const quotedText = input.quotedText ? redactEh(cleanEnvelopeText(input.quotedText)) : undefined;
  const recentMessages = (input.recentMessages ?? [])
    .slice(-cap)
    .map((line) => redactEh(cleanEnvelopeText(line)))
    .filter((line) => line.length > 0);
  return renderContextEnvelopeBlock({
    ...(quotedText ? { quotedText } : {}),
    ...(recentMessages.length > 0 ? { recentMessages } : {}),
  });
}

export interface RouterWorkerDispatchDeps {
  readonly workerHostOf?: () => WorkerHostDeps | undefined;
  readonly asyncJobsOf?: () => AsyncJobCoordinator | undefined;
  readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
  readonly messagesOf: () => Readonly<Record<string, string>>;
  readonly masters: Parameters<typeof isMasterUserOn>[0];
  readonly sandboxRoot: string;
  readonly mediaRoot: string;
  /** inject 模式产物图入账（回注 Speaker 的群历史）：由宿主包好 recordTranscript + drain。 */
  readonly enqueueTranscript: (chatKey: string, payload: OutboundPayload) => Promise<void>;
  /** 可选：读取该群近期原话供 Worker 前情信封清洗注入。 */
  readonly recentMessagesOf?: (chatKey: string) => readonly string[];
  /** 测试接缝：缺省走真实 executeWorkerTurn。 */
  readonly executeWorkerTurn?: typeof executeWorkerTurn;
}

export interface RouterWorkerHandlers {
  readonly dispatchWorker: (req: GroupDirectWorkerRequest) => Promise<GroupDirectWorkerResult>;
  readonly onWorkerResult: (
    chatKey: string,
    result: GroupDirectWorkerResult,
    originMessages: readonly ChannelMessage[],
  ) => Promise<void>;
}

export function createRouterWorkerHandlers(deps: RouterWorkerDispatchDeps): RouterWorkerHandlers {
  const handles = new Map<string, AsyncJobHandle>();
  const hostEmitted = new Set<string>();
  const run = deps.executeWorkerTurn ?? executeWorkerTurn;

  function roundMediaRefsOf(messages: readonly ChannelMessage[]): string[] {
    const refs: string[] = [];
    for (const msg of messages) {
      for (const img of msg.images ?? []) {
        const ref = typeof img === "string" ? img : img.ref;
        if (typeof ref === "string" && ref.length > 0 && !refs.includes(ref)) refs.push(ref);
      }
    }
    return refs;
  }

  async function sendFailureReceipt(
    chatKey: string,
    originMessages: readonly ChannelMessage[],
    error: string,
  ): Promise<void> {
    const host = deps.workerHostOf?.();
    if (!host?.enqueueOutbox) return;
    const origin = originMessages[originMessages.length - 1];
    const senderId = origin !== undefined ? String(origin.userId) : "";
    await host.enqueueOutbox({
      chatKey,
      kind: "text",
      text: renderPromptMessage(deps.messagesOf(), "worker_task_failed", { error }),
      ...(/^\d+$/.test(senderId) ? { mentions: [senderId] } : {}),
    } as never);
  }

  return {
    async dispatchWorker(req) {
      const host = deps.workerHostOf?.();
      hostEmitted.delete(req.chatKey);
      if (!host) {
        return { status: "failed", summary: "", verifiedUrls: [], mediaPaths: [], error: "worker_host_unavailable" };
      }
      const isDirect = req.messages.length > 0;
      const conv = await deps.conversationFor(req.chatKey);
      const addr = parseChatAddress(req.chatKey);
      const origin = req.messages[req.messages.length - 1];
      const isMaster = origin !== undefined && isMasterUserOn(deps.masters, addr?.platform ?? "qq", origin.userId);
      const chatDir = chatSandboxDirOf(req.chatKey) ?? req.chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");
      const coordinator = deps.asyncJobsOf?.();
      // 发起人事实标签：主人由宿主判定后带 [主人] 前缀，普通群友标注 昵称(QQ号)，自主探索无 origin
      const { requester, requesterUserId } = requesterLabelOf(origin, isMaster, deps.messagesOf());
      let handle: AsyncJobHandle | undefined;
      if (coordinator) {
        try {
          handle = coordinator.enqueue({
            chatKey: req.chatKey,
            kind: "worker",
            brief: req.task.slice(0, 60),
            ...(origin?.messageId !== undefined ? { originMsgId: origin.messageId } : {}),
            requester,
            ...(requesterUserId !== undefined ? { requesterUserId } : {}),
          });
          handles.set(req.chatKey, handle);
        } catch {
          // 槽位占用时直接走无 handle 降级执行，不阻塞结果返回
        }
      }
      const roundMediaRefs = roundMediaRefsOf(req.messages);
      const envelope = buildWorkerContextEnvelope({
        recentMessages: deps.recentMessagesOf?.(req.chatKey),
      });
      const taskWithEnvelope = envelope ? `${req.task}\n\n${envelope}` : req.task;
      const outcome = await run(
        {
          conversationId: String(conv.id),
          chatKey: req.chatKey,
          chatDir,
          kind: "group",
          ...(addr ? { groupId: addr.id } : {}),
          ...(origin ? { senderId: String(origin.userId) } : {}),
          isMaster,
          deliveryMode: isDirect ? "direct" : "inject",
          task: taskWithEnvelope,
          jobId: handle?.jobId ?? `router-worker-${Date.now().toString(36)}`,
          drawScopeId: `draw-${handle?.jobId ?? Date.now().toString(36)}`,
          gifAutoCollect: host.gifAutoCollectOf?.(req.chatKey),
          drawEnabled: host.drawEnabledOf?.(),
          screenshotAvailable: host.screenshotAvailable,
          lockAcquired: true,
          roundMediaRefs,
          ...(req.bypass ? { bypass: req.bypass } : {}),
          ...(handle ? { signal: handle.signal } : {}),
        },
        host,
      );
      const status = outcome.status === "ok" ? "ok" : outcome.status === "aborted" ? "aborted" : "failed";

      if (isDirect) {
        // host 的 direct 管线已出站（ok / failed / aborted）；denied / busy 早退未出站，由 onWorkerResult 补发。
        if (host.enqueueOutbox && outcome.status !== "denied" && outcome.status !== "busy") {
          hostEmitted.add(req.chatKey);
        }
        return {
          status,
          summary: "",
          verifiedUrls: outcome.verifiedUrls,
          mediaPaths: [],
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }

      // inject（安静暖场自由拍）：沙盒根解析失败时严格 fail-closed，绝不回退全局 mediaRoot。
      const sandboxDir = chatSandboxRoot(deps.sandboxRoot, req.chatKey);
      const deliveredMedia =
        outcome.mediaPaths.length > 0 && sandboxDir
          ? await deliverWorkerProducedMedia({
              chatKey: req.chatKey,
              sandboxDir,
              mediaRoot: deps.mediaRoot,
              mediaPaths: outcome.mediaPaths,
              drawDeliveredPaths: new Set<string>([
                ...outcome.drawDeliveredPaths,
                ...outcome.deliveredMediaPaths,
                ...outcome.deliveredFilePaths,
              ]),
              ...(host.extraSecrets ? { secrets: host.extraSecrets } : {}),
              enqueue: async (payload) => {
                await deps.enqueueTranscript(req.chatKey, payload);
              },
            })
          : { delivered: [] as readonly string[], skipped: [] as readonly { path: string; reason: string }[] };
      const fishMsgs = deps.messagesOf();
      const mediaNote =
        deliveredMedia.delivered.length > 0
          ? `\n${renderPromptMessage(fishMsgs, "router_worker_media_note", { count: String(deliveredMedia.delivered.length) })}`
          : "";
      const summary = `${outcome.summary || ""}${mediaNote}`.trim();
      return {
        status,
        summary,
        verifiedUrls: outcome.verifiedUrls,
        mediaPaths: [],
        ...(outcome.error ? { error: outcome.error } : {}),
      };
    },

    async onWorkerResult(chatKey, result, originMessages) {
      const handle = handles.get(chatKey);
      handles.delete(chatKey);
      const emitted = hostEmitted.delete(chatKey);
      const fishMsgs = deps.messagesOf();
      const status = result.status === "ok" ? "ok" : result.status === "aborted" ? "aborted" : "failed";

      if (originMessages.length > 0) {
        if (!emitted) await sendFailureReceipt(chatKey, originMessages, result.error ?? status);
        if (handle) {
          await handle.settle(
            {
              status,
              summary: "",
              verifiedUrls: [...result.verifiedUrls],
              mediaPaths: [],
              usage: [],
              ...(result.error ? { error: result.error } : {}),
              steps: 1,
              durationMs: 0,
            },
            "none",
          );
        }
        return;
      }

      const summary =
        result.summary
        || (status === "failed"
          ? renderPromptMessage(fishMsgs, "router_worker_result_failed", { error: result.error ?? "failed" })
          : "");
      if (handle) {
        await handle.settle({
          status,
          summary,
          verifiedUrls: [...result.verifiedUrls],
          mediaPaths: [],
          usage: [],
          ...(result.error ? { error: result.error } : {}),
          steps: 1,
          durationMs: 0,
        });
      }
    },
  };
}
