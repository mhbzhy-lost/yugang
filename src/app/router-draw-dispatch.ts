/**
 * 群聊 Router → 画师子代理（runDrawSubagent）直派与收口：
 * - 独立于全能 Worker：不发开工提示（静默开工），出图由画师经 deliverOutbound 直发、零 Speaker 回注；
 * - 登记 AsyncJobCoordinator(kind: "draw")，dispatchDraw 独占 handle.settle(realOutcome, "none")，确保真实 usage 必入账；
 * - enqueue 抛 AsyncJobBusyError / AsyncJobsStoppedError 时严禁绕过登记偷偷执行，分别闭合返回 busy / aborted；
 * - 失败（非停机 / 非取消中止）由 onDrawResult 经 outbox @ 发起人发简短回执，绝不传 recordTranscript: true；
 * - 撞单飞锁（status: "busy"）一律收口为 draw_task_busy 忙回执：同样经 outbox @ 发起人、绝不进 Speaker、绝不传 recordTranscript: true；
 * - outbox 异常在 onDrawResult 内吞掉记日志，避免上层 catch 重入造成双回执。
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { isMasterUserOn, parseChatAddress } from "../channel/address.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { loadAgentBundle, renderPromptMessage } from "../prompt/index.ts";
import { IMAGE_REF_PATTERN } from "../qq/round-images.ts";
import type { DispatchContextEnvelope } from "../subagents/context-envelope.ts";
import { DRAW_SUBAGENT_KIND, runDrawSubagent } from "../subagents/draw/index.ts";
import type { SubagentOutcome } from "../subagents/types.ts";
import { withSubagentMessages } from "../tools/subagent-messages.ts";
import type { ToolPackageDeps } from "../tools/types.ts";
import {
  AsyncJobBusyError,
  AsyncJobsStoppedError,
  requesterLabelOf,
  type AsyncJobCoordinator,
  type AsyncJobHandle,
} from "./async-jobs.ts";
import type { GroupDirectDrawRequest, GroupDirectDrawResult } from "./group-direct-round.ts";

const MAX_DRAW_REFS = 6;
const QUOTED_ENVELOPE_MAX = 400;

export interface RouterDrawDispatchDeps {
  readonly toolDepsOf: () => ToolPackageDeps | undefined;
  readonly asyncJobsOf?: () => AsyncJobCoordinator | undefined;
  readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
  readonly messagesOf: () => Readonly<Record<string, string>>;
  readonly masters: Parameters<typeof isMasterUserOn>[0];
  readonly agentsRoot: string;
  readonly enqueueOutbox?: (item: Record<string, unknown>) => Promise<void> | void;
  readonly runDrawSubagent?: typeof runDrawSubagent;
  readonly log?: (message: string) => void;
}

export interface RouterDrawHandlers {
  readonly dispatchDraw: (req: GroupDirectDrawRequest) => Promise<GroupDirectDrawResult>;
  readonly onDrawResult: (
    chatKey: string,
    result: GroupDirectDrawResult,
    originMessages: readonly ChannelMessage[],
  ) => Promise<void>;
}

/**
 * 定位「触发画图的那一条」消息：优先取最后一条 `mentionsBot === true` 的消息，否则回落最后一条。
 * 防抖合并进来的无 @ 顺手消息（例如 @ 之后紧跟的表情包）绝不能被当成 origin。
 */
export function pickDrawOriginMessage(messages: readonly ChannelMessage[]): ChannelMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.mentionsBot === true) return msg;
  }
  return messages[messages.length - 1];
}

/**
 * 只从单条 origin 消息去重提取参考图路径（上限 6 张）：origin.images（兼容 `string | { ref: string }`）、
 * origin.quoted.images 与正文 `[图片 inbound/...]` 占位符。绝不扫描同拍其他消息，也绝不从 Router 生成的 `task` 文本反向洗白。
 */
export function extractDrawRefs(
  origin: ChannelMessage | undefined,
  maxRefs = MAX_DRAW_REFS,
): string[] {
  const limit = Math.max(0, Math.floor(maxRefs));
  if (limit === 0 || origin === undefined) return [];
  const refs: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown): void => {
    if (refs.length >= limit || typeof raw !== "string") return;
    const ref = raw.trim();
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    refs.push(ref);
  };
  for (const img of origin.images ?? []) {
    push(typeof img === "string" ? img : img?.ref);
  }
  for (const qImg of origin.quoted?.images ?? []) {
    push(qImg);
  }
  if (typeof origin.text === "string" && origin.text.length > 0) {
    for (const match of origin.text.matchAll(IMAGE_REF_PATTERN)) {
      push(match[1]);
    }
  }
  return refs;
}

/** 构造画师只读引用信封：仅取 origin.quoted.text，中和伪造控制标签并截断至 400 码点。 */
export function buildDrawContextEnvelope(origin: ChannelMessage | undefined): DispatchContextEnvelope | undefined {
  const raw = origin?.quoted?.text;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cleaned = neutralizeSpoofedHostTags(raw).trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  const quotedText = chars.length > QUOTED_ENVELOPE_MAX ? `${chars.slice(0, QUOTED_ENVELOPE_MAX).join("")}…` : cleaned;
  return { quotedText };
}

export function createRouterDrawHandlers(deps: RouterDrawDispatchDeps): RouterDrawHandlers {
  const runDraw = deps.runDrawSubagent ?? runDrawSubagent;
  const log = deps.log ?? ((message: string) => console.log(`[鱼缸] ${message}`));

  return {
    async dispatchDraw(req) {
      const toolDeps = deps.toolDepsOf();
      if (!toolDeps || !toolDeps.deliverOutbound || !toolDeps.models) {
        return { status: "failed", delivered: [], error: "draw_host_unavailable" };
      }

      const conv = await deps.conversationFor(req.chatKey);
      const conversationId = String(conv.id);
      const candidates = toolDeps.drawerChainOf?.(conversationId) ?? [];
      if (candidates.length === 0) {
        return { status: "failed", delivered: [], error: "draw_dispatch_no_model" };
      }

      const addr = parseChatAddress(req.chatKey);
      const origin = pickDrawOriginMessage(req.messages);
      const isMaster = origin !== undefined && isMasterUserOn(deps.masters, addr?.platform ?? "qq", origin.userId);
      const { requester, requesterUserId } = requesterLabelOf(origin, isMaster, deps.messagesOf());

      const coordinator = deps.asyncJobsOf?.();
      let handle: AsyncJobHandle | undefined;
      if (coordinator) {
        try {
          handle = coordinator.enqueue({
            chatKey: req.chatKey,
            kind: DRAW_SUBAGENT_KIND,
            brief: req.task.slice(0, 60),
            ...(origin?.messageId !== undefined ? { originMsgId: origin.messageId } : {}),
            requester,
            ...(requesterUserId !== undefined ? { requesterUserId } : {}),
          });
        } catch (err) {
          // 严禁绕过 AsyncJobCoordinator 登记偷偷执行
          if (err instanceof AsyncJobBusyError) {
            return { status: "busy", delivered: [], error: err.reason };
          }
          if (err instanceof AsyncJobsStoppedError) {
            return { status: "aborted", delivered: [], error: "stopped" };
          }
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "failed", delivered: [], error: msg };
        }
      }

      const jobId = handle?.jobId ?? `router-draw-${Date.now().toString(36)}`;
      const signal = handle?.signal ?? new AbortController().signal;
      const startedAt = Date.now();
      let settledOutcome: SubagentOutcome = {
        status: "failed",
        summary: "draw_failed",
        steps: 0,
        usage: [],
        elapsedMs: 0,
        verifiedUrls: [],
        error: "draw_failed",
      };

      try {
        const bundle = loadAgentBundle(deps.agentsRoot, "draw");
        const refs = extractDrawRefs(origin);
        const contextEnvelope = buildDrawContextEnvelope(origin);
        const result = await runDraw({
          conversationId,
          resolveDeliverConversationId: async () => {
            const latest = await deps.conversationFor(req.chatKey);
            const id = latest?.id;
            return (id === undefined || Number(id) === 0 ? conv.id : id) as ConversationId;
          },
          jobId,
          prompt: req.task,
          mode: "auto",
          refs,
          snapshot: { bypass: req.bypass, trigger: undefined },
          signal,
          deps: withSubagentMessages(toolDeps),
          deliverOutbound: toolDeps.deliverOutbound,
          systemPrompt: bundle.systemPrompt,
          specs: bundle.tools,
          models: toolDeps.models as never,
          ...(toolDeps.modelCircuit ? { circuit: toolDeps.modelCircuit } : {}),
          candidates,
          drawModelGuides: toolDeps.prompts.drawModelGuides,
          ...(contextEnvelope ? { contextEnvelope } : {}),
        });
        settledOutcome = result.outcome;

        const isAborted = signal.aborted || (result.outcome.status === "aborted" && !result.failure);
        const status: GroupDirectDrawResult["status"] =
          result.delivered.length > 0
            ? "ok"
            : isAborted
              ? "aborted"
              : "failed";
        const error = status === "failed" ? (result.failure ?? result.outcome.error ?? "draw_failed") : undefined;
        log(`draw ${jobId} ${status} delivered=${result.delivered.length} ms=${Date.now() - startedAt}`);
        return {
          status,
          delivered: result.delivered,
          outcome: result.outcome,
          ...(error !== undefined ? { error } : {}),
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const aborted = signal.aborted;
        settledOutcome = {
          status: aborted ? "aborted" : "failed",
          summary: error,
          steps: 0,
          usage: [],
          elapsedMs: Date.now() - startedAt,
          verifiedUrls: [],
          error,
        };
        log(`draw ${jobId} ${aborted ? "aborted" : "failed"} delivered=0 ms=${Date.now() - startedAt} err=${error}`);
        return {
          status: aborted ? "aborted" : "failed",
          delivered: [],
          outcome: settledOutcome,
          ...(aborted ? {} : { error }),
        };
      } finally {
        await handle?.settle(settledOutcome, "none");
      }
    },

    async onDrawResult(chatKey, result, originMessages) {
      if (result.status !== "failed" && result.status !== "busy") return;
      if (!deps.enqueueOutbox) return;
      const origin = pickDrawOriginMessage(originMessages);
      const senderId = origin !== undefined ? String(origin.userId) : "";
      try {
        const text =
          result.status === "busy"
            ? renderPromptMessage(deps.messagesOf(), "draw_task_busy", {})
            : renderPromptMessage(deps.messagesOf(), "draw_task_failed", { error: result.error ?? "draw_failed" });
        await deps.enqueueOutbox({
          chatKey,
          kind: "text",
          text,
          ...(/^\d+$/.test(senderId) ? { mentions: [senderId] } : {}),
        });
      } catch (err) {
        log(`draw 失败回执出站异常 ${chatKey}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
