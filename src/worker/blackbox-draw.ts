/**
 * generate_image 黑盒封装：
 * - 单回合固定唯一 drawScopeId；
 * - 执行前与重试时经 isDrawScopeUncertain(conversationId, drawScopeId) 机械拦截二次 POST；
 * - 成功后登记 drawDeliveredPaths 供宿主异步回注渲染。
 */
import { isDrawScopeUncertain } from "../tools/draw/tool.ts";
import type { SubagentOutcome, SubagentTool, SubagentToolResult } from "../subagents/types.ts";

export interface BlackboxDrawRunArgs {
  readonly prompt: string;
  readonly ref?: string;
  readonly ratio?: string;
  readonly conversationId: string;
  readonly drawScopeId: string;
  readonly signal: AbortSignal;
}

export interface BlackboxDrawOptions {
  readonly conversationId: string;
  readonly drawScopeId: string;
  readonly drawDeliveredPaths: Set<string>;
  readonly runDraw: (args: BlackboxDrawRunArgs) => Promise<SubagentOutcome>;
}

export function createBlackboxDrawTool(opts: BlackboxDrawOptions): SubagentTool {
  return {
    name: "generate_image",
    description: "执行一次画图或改图任务（内部走专职画图子代理，单回合只允许一次提交）。",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "画面需求描述（中文或英文）" },
        ref: { type: "string", description: "可选：参考图相对路径（inbound/... 或 gen/...）" },
        ratio: { type: "string", description: "可选：宽高比，如 3:4、16:9、1:1" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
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
        text: outcome.summary || "已生成图片并准备交付。",
        mediaPaths: outcome.mediaPaths,
      };
    },
  };
}
