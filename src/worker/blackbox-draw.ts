/**
 * generate_image 黑盒封装：
 * - 单回合固定唯一 drawScopeId；
 * - 执行前与重试时经 isDrawScopeUncertain(conversationId, drawScopeId) 机械拦截二次 POST；
 * - 成功后登记 drawDeliveredPaths 供宿主异步回注渲染。
 */
import { isDrawScopeUncertain } from "../tools/draw/tool.ts";
import type { AgentToolSpec } from "../prompt/index.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import { requireMessage } from "../prompt/index.ts";
import type { SubagentOutcome, SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import { workerToolSpec } from "./specs.ts";

export interface BlackboxDrawRunArgs {
  readonly prompt: string;
  readonly ref?: string;
  readonly ratio?: string;
  readonly conversationId: string;
  readonly drawScopeId: string;
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
  /** 本拍 `pos:` / `neg:` 直通载荷（画师子代理历史快照注入，不进校验输入）。 */
  readonly bypass?: BypassPayload;
}

export interface BlackboxDrawOptions {
  readonly conversationId: string;
  readonly drawScopeId: string;
  readonly drawDeliveredPaths: Set<string>;
  /** 本拍 `pos:` / `neg:` 直通载荷（随每次 runDraw 透传）。 */
  readonly bypass?: BypassPayload;
  /** Worker 专属工具 Schema（agents/worker/tools.json）；缺省读 AGENTS_ROOT。 */
  readonly specs?: readonly AgentToolSpec[];
  /** 文案表；缺省读中心 prompt/messages。 */
  readonly messages?: Readonly<Record<string, string>>;
  readonly runDraw: (args: BlackboxDrawRunArgs) => Promise<SubagentOutcome>;
}

export function createBlackboxDrawTool(opts: BlackboxDrawOptions): SubagentTool {
  const spec = workerToolSpec(opts.specs, "generate_image");
  const deliveredText = requireMessage(opts.messages, "worker_draw_delivered");
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as SubagentTool["parameters"],
    stallIdleMs: Infinity,
    async execute(args, ctx): Promise<SubagentToolResult> {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return { isError: true, text: "draw_prompt_required" };

      if (isDrawScopeUncertain(opts.conversationId, opts.drawScopeId)) {
        return { isError: true, text: "draw_uncertain_no_retry" };
      }

      const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
      const ratio = typeof args.ratio === "string" && args.ratio.trim() ? args.ratio.trim() : undefined;
      const outcome = await opts.runDraw({
        prompt,
        ...(ref ? { ref } : {}),
        ...(ratio ? { ratio } : {}),
        conversationId: opts.conversationId,
        drawScopeId: opts.drawScopeId,
        signal: ctx.signal,
        ...(ctx.heartbeat ? { onActivity: ctx.heartbeat } : {}),
        ...(opts.bypass ? { bypass: opts.bypass } : {}),
      });

      if (outcome.status !== "ok") {
        if (isDrawScopeUncertain(opts.conversationId, opts.drawScopeId)) {
          return { isError: true, text: "draw_uncertain_no_retry" };
        }
        return { isError: true, text: outcome.error ?? outcome.summary ?? "draw_failed" };
      }

      for (const path of outcome.mediaPaths) {
        if (path.trim()) opts.drawDeliveredPaths.add(path.trim());
      }
      return {
        text: outcome.summary || deliveredText,
        mediaPaths: outcome.mediaPaths,
      };
    },
  };
}
