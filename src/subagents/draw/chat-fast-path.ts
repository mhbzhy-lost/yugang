/**
 * 聊图极速模式（10s Fast Path）：
 * 单跳非思考本地无审查 LLM（LOCAL_DRAW_LLM_URL）→ runExclusive + anima3.8b single-chat 工作流 →
 * 写按会话沙盒 gen/ 并静默直发；全程共享同一个 10s AbortSignal 截止，锁忙 / 超时 / 任意失败一律静默跳过。
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { parseChatAddress } from "../../channel/address.ts";
import { chatSandboxRoot, effectiveSandboxRoot, ensureSubdirInRootNoFollow } from "../../channel/chat-sandbox.ts";
import { ComfyBusy, comfyUrl, execGraph, runExclusive } from "../../tools/draw/engine.ts";
import { planLocalChatDraw } from "../../tools/draw/local-llm.ts";
import type { OutboundPayload } from "../../tools/say-shared.ts";
import type { ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentOutcome } from "../types.ts";
import type { DrawDeliverOutbound } from "./index.ts";

export const CHAT_DRAW_TIMEOUT_MS = 10_000;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_COMFY_REMAINING_MS = 250;
const INTERRUPT_TIMEOUT_MS = 1_500;

export interface ChatDrawFastPathInput {
  readonly conversationId: string;
  readonly deliverConversationId: ConversationId;
  readonly resolveDeliverConversationId?: () => Promise<ConversationId | undefined>;
  readonly chatKey: string;
  readonly jobId: string;
  readonly prompt: string;
  readonly persona?: string;
  readonly aspectRatio?: string;
  readonly signal: AbortSignal;
  readonly deps: Pick<ToolPackageDeps, "prompts" | "mediaRoot" | "sandboxRoot" | "comfyUrl" | "drawEnabled" | "drawBackends">;
  readonly localDrawLlmUrl: string;
  readonly deliverOutbound: DrawDeliverOutbound;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly execGraphImpl?: typeof execGraph;
}

export interface ChatDrawFastPathResult {
  readonly status: "delivered" | "skipped" | "failed";
  readonly delivered: readonly string[];
  readonly reason?: string;
  readonly outcome: SubagentOutcome;
}

function makeOutcome(
  status: SubagentOutcome["status"],
  summary: string,
  mediaPaths: readonly string[],
  durationMs: number,
): SubagentOutcome {
  return {
    status,
    summary,
    verifiedUrls: [],
    mediaPaths: [...mediaPaths],
    usage: [],
    steps: status === "ok" ? 1 : 0,
    durationMs,
  };
}

export async function runChatDrawFastPath(input: ChatDrawFastPathInput): Promise<ChatDrawFastPathResult> {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? CHAT_DRAW_TIMEOUT_MS;
  const deadlineAt = startedAt + timeoutMs;
  const remainingMs = () => Math.max(0, deadlineAt - Date.now());
  const combinedSignal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]);
  const fetchImpl = input.fetchImpl ?? fetch;
  const execGraphImpl = input.execGraphImpl ?? execGraph;

  const done = (
    status: ChatDrawFastPathResult["status"],
    delivered: readonly string[],
    reason?: string,
  ): ChatDrawFastPathResult => {
    const durationMs = Date.now() - startedAt;
    const outcome = makeOutcome(
      status === "delivered" ? "ok" : status === "skipped" ? "aborted" : "failed",
      reason ?? (delivered.length > 0 ? delivered.join("、") : status),
      delivered,
      durationMs,
    );
    return { status, delivered, ...(reason ? { reason } : {}), outcome };
  };

  if (
    (input.deps.drawEnabled?.() ?? true) === false
    || !input.deps.comfyUrl
    || !input.localDrawLlmUrl
  ) {
    return done("skipped", [], "unavailable");
  }

  try {
    const address = parseChatAddress(input.chatKey);
    const scene = address?.kind === "private" ? "private" : "group";
    const planned = await planLocalChatDraw({
      prompt: input.prompt,
      scene,
      ...(input.persona ? { persona: input.persona } : {}),
      ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
      llmUrl: input.localDrawLlmUrl,
      prompts: input.deps.prompts,
      ...(input.deps.drawBackends ? { drawBackends: input.deps.drawBackends } : {}),
      fetchImpl,
      timeoutMs: remainingMs(),
      signal: combinedSignal,
    });

    if (combinedSignal.aborted) {
      return done("skipped", [], "timeout");
    }

    const baseComfyUrl = comfyUrl(input.deps.comfyUrl);
    const png = await runExclusive(async () => {
      if ((input.deps.drawEnabled?.() ?? true) === false) {
        throw new Error("draw_disabled");
      }
      const left = remainingMs();
      if (left <= MIN_COMFY_REMAINING_MS || combinedSignal.aborted) {
        throw new Error("timeout");
      }
      let submitted = false;
      try {
        return await execGraphImpl(baseComfyUrl, planned.built.graph, {
          deadline: Math.min(planned.built.deadline, left),
          outputNode: planned.built.outputNode,
          outputType: planned.built.outputType,
          onSubmitted: () => {
            submitted = true;
          },
          stageNodes: [],
          signal: combinedSignal,
        });
      } catch (err) {
        if (submitted && combinedSignal.aborted) {
          try {
            const res = await fetchImpl(`${baseComfyUrl}/interrupt`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
              signal: AbortSignal.timeout(INTERRUPT_TIMEOUT_MS),
            });
            if (!res.ok) {
              console.warn(`[chat-draw] ComfyUI /interrupt returned HTTP ${res.status}`);
            }
          } catch (interruptErr) {
            console.warn(
              `[chat-draw] ComfyUI /interrupt failed: ${interruptErr instanceof Error ? interruptErr.message : String(interruptErr)}`,
            );
          }
        }
        throw err;
      }
    });

    if (combinedSignal.aborted) {
      return done("skipped", [], "timeout");
    }
    if (png.length < PNG_MAGIC.length || !png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      return done("failed", [], "invalid_png");
    }

    const chatRoot = chatSandboxRoot(
      effectiveSandboxRoot(input.deps.sandboxRoot, input.deps.mediaRoot),
      input.chatKey,
    );
    const targetRoot = chatRoot ?? resolve(input.deps.mediaRoot);
    const genDir = ensureSubdirInRootNoFollow(targetRoot, "gen");
    const file = `${Date.now()}-${randomUUID()}.png`;
    writeFileSync(join(genDir, file), png, { flag: "wx" });
    const genRef = `gen/${file}`;

    const targetConvId = (await input.resolveDeliverConversationId?.()) ?? input.deliverConversationId;
    const payloads: OutboundPayload[] = [
      {
        items: [],
        media: genRef,
        quote: false,
        at: Date.now(),
        key: `${input.conversationId}:chat_draw:${input.jobId}`,
      },
    ];
    await input.deliverOutbound(targetConvId, payloads);
    return done("delivered", [genRef]);
  } catch (err) {
    if (err instanceof ComfyBusy) {
      return done("skipped", [], "busy");
    }
    if (combinedSignal.aborted) {
      return done("skipped", [], "timeout");
    }
    const reason = err instanceof Error ? err.message : String(err);
    return done("failed", [], reason);
  }
}
