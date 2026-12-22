/** 固定低规格 Wan GIF：模型阶段 3 秒 480P，输出阶段 280×280、5fps。 */
import { randomUUID } from "node:crypto";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../../channel/chat-sandbox.ts";
import { renderTemplate } from "../../prompt/index.ts";
import { generateWanGif, readWanGifRef } from "../../media/wan-video.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import { ScopeStateTable, scopeOf, type KernelScope, type KernelTextOutput } from "../kernel-scope.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { enqueueOutbound, isQuoteForced, type OutboundPayload } from "../say-shared.ts";

interface WanGifArgs { prompt: string; ref?: string }
/** 按会话 → scopeKey 独立状态：pending 跨 scopeKey 会话级单飞，submitted / used 只在同一 scopeKey（轮 / 任务）内生效。 */
type RoundState = { scopeKey: string; pending: boolean; submitted: boolean; used: boolean };
const scopes = new ScopeStateTable<RoundState>();

export interface WanGifKernelInput {
  args: WanGifArgs;
  /** 主鱼 = scopeOf(conversationId, round)；子代理 = { conversationId: 任务所属会话, scopeKey: jobId, round: jobId }。 */
  scope: KernelScope;
  deps: ToolPackageDeps;
  /** 出站入队（主鱼 = enqueueOutbound(api, payload, context)；子代理收集后走自己的出口，不得直发）。 */
  send: (payload: OutboundPayload) => Promise<void>;
  signal?: AbortSignal;
}

/** wan_gif 纯内核：入口闸、校验、draw_uncertain 禁重 POST 锁、生成与入队，全靠显式 scopeKey，不读 LiveDoc。 */
export async function execWanGifKernel({ args, scope, deps, send, signal }: WanGifKernelInput): Promise<KernelTextOutput> {
  const root = deps.mediaRoot;
  const convId = String(scope.conversationId);
  const chatKey = deps.chatKeyOf?.(convId) ?? deps.sessionScopeOf?.(convId)?.chatKey;
  const chatRoot = chatKey ? chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), chatKey) : undefined;
  const writeRoot = chatRoot ?? root;
  const round = scope.round;
  // Wan 通道按会话现解析（models.byGroup）：必须用三元而不是 ??——回调返回 undefined 表示该群显式禁用
  //（wan_image: null），?? 会被静态全局值顶回来
  const wanImage = deps.wanImageOf ? deps.wanImageOf(String(scope.conversationId)) : deps.wanImage;
  if (!wanImage) throw new Error(deps.prompts.messages["wan_gif_unconfigured"] ?? "wan_gif_unconfigured");
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > 800) throw new Error(deps.prompts.messages["wan_gif_prompt"] ?? "wan_gif_prompt");
  if (round === undefined) throw new Error(deps.prompts.messages["draw_round_missing"] ?? "draw_round_missing");
  // pending 跨 scopeKey 互斥（会话级单飞）；守卫只看当前 scopeKey 的状态，同会话其它任务的作用域顶不掉它
  if (scopes.hasPending(scope.conversationId)) throw new Error(deps.prompts.messages["draw_inflight"] ?? "draw_inflight");
  const current = scopes.get(scope.conversationId, scope.scopeKey);
  if (current?.used) throw new Error(deps.prompts.messages["draw_used"] ?? "draw_used");
  if (current?.submitted) throw new Error(deps.prompts.messages["draw_uncertain"] ?? "draw_uncertain");
  let ref;
  if (args.ref !== undefined) {
    if (typeof args.ref !== "string") throw new Error(deps.prompts.messages["wan_gif_ref_bad"] ?? "wan_gif_ref_bad");
    try {
      const refRoot = chatRoot
        ? (() => {
            const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: args.ref.trim().replace(/^\[|\]$/g, "") });
            if (!resolved.ok) throw new Error(resolved.reason);
            return resolved.root;
          })()
        : root;
      ref = readWanGifRef(refRoot, args.ref);
    } catch {
      throw new Error(deps.prompts.messages["wan_gif_ref_bad"] ?? "wan_gif_ref_bad");
    }
  }
  signal?.throwIfAborted();
  const state: RoundState = scopes.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false }));
  state.pending = true;
  scopes.set(scope.conversationId, state);
  deps.onLongWork?.("wan_gif", round);
  try {
    state.submitted = true;
    const file = await generateWanGif({ ...wanImage, prompt, ...(ref ? { ref } : {}), mediaRoot: writeRoot, signal });
    signal?.throwIfAborted();
    state.used = true;
    const trigger = deps.triggerOf?.(round);
    const payload: OutboundPayload = {
      items: [], media: `gen/${file}`, quote: false,
      ...(trigger?.messageId !== undefined ? { quoteId: trigger.messageId } : {}),
      ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
      at: Date.now(), key: `${scope.conversationId}:wangif:${String(round)}:${randomUUID()}`,
    };
    await send(payload);
    return { output: [{ type: "text", text: renderTemplate(deps.prompts.messages["wan_gif_done"] ?? "gen/{{file}}", { file }) }] };
  } catch (error) {
    if (error instanceof Error && /^wan_gif_http_4\d\d$/.test(error.message)) {
      state.submitted = false;
    }
    console.error("[fish] wan_gif failed", error instanceof Error ? error.message : error);
    throw new Error(deps.prompts.messages["wan_gif_failed"] ?? "wan_gif_failed");
  } finally {
    state.pending = false;
    // 释放：没有守卫价值的干净状态按 (owner, scopeKey) 精确清理；submitted / used 留作本轮守卫
    if (!state.submitted && !state.used) scopes.delete(scope.conversationId, scope.scopeKey);
  }
}

export function createWanGifTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<WanGifArgs>(manifest),
    execute: async (args, api, context) => {
      // 主鱼：轮标识只在这里从 LiveDoc 快照派生一次，内核与子代理共用同一把 scopeKey 锁
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      return execWanGifKernel({
        args,
        scope: scopeOf(api.conversationId, live?.run?.inputs?.[0]),
        deps,
        send: (payload) => enqueueOutbound(api, payload, context),
        signal: context?.abortSignal,
      });
    },
  });
}
