/**
 * submit_situation_brief —— 群聊大脑的唯一产出工具：把眼前这一拍整理成客观《情境简报》写入本轮交棒槽。
 *
 * 校验与防伪唯一走 @yugang/context 的 validateSituationBrief：所有消息 id 必须在本轮 trigger.quoteIds 内
 * （按轮取，绝不按 convId 混用；pi-durable 合并提交时按 run.inputs 全部轮 id 的 quoteIds 并集），伪造 id 静默剥离。
 *
 * 轮次控制：校验通过后无论 handoff 还是 ignore 一律返回 control.terminate —— pi-durable 立刻结束本轮，
 * 绝不再发第二次模型请求；校验失败返回 isError 且不设 terminate，让模型原地纠错。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { LiveDoc, defineTool, type Context, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { validateSituationBrief } from "@yugang/context";
import { renderTemplate } from "../../prompt/index.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
export interface SituationBriefArgs {
  action: "handoff" | "ignore";
  reason: string;
  scene?: string;
  threads?: { topic: string; msgIds: string[] }[];
  references?: { kind: "pronoun" | "ellipsis" | "reply"; msgId: string; targetMsgIds: string[]; note?: string }[];
  focusMsgIds?: string[];
}

export interface SituationBriefRound {
  /** 本轮轮标识（LiveDoc run.inputs[0]）；拿不到时为 undefined。 */
  readonly subId: unknown;
  /** 本轮全部轮 id（合并提交时 quoteIds 取并集）。 */
  readonly roundIds: readonly unknown[];
}

/**
 * 解析本轮轮标识与合法消息 id 集合：每个轮 id 各自经 triggerOf 取 quoteIds 后取并集；
 * 没有任何一轮带 quoteIds 时为空集（所有 id 都会被剥离，但 reason 仍可提交）。
 */
export async function resolveBriefRound(
  api: Pick<ToolExecutionApi, "snapshot" | "conversationId">,
  deps: Pick<ToolPackageDeps, "triggerOf" | "streamMsgIdsOf">,
  context: Context,
): Promise<{ round: SituationBriefRound; allowedMsgIds: Set<string> }> {
  const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as
    | { run?: { inputs?: unknown[] } }
    | undefined;
  const inputs = live?.run?.inputs ?? [];
  const allowedMsgIds = new Set<string>();
  for (const roundId of inputs) {
    for (const id of deps.triggerOf?.(roundId)?.quoteIds ?? []) allowedMsgIds.add(String(id));
    for (const id of deps.streamMsgIdsOf?.(String(roundId)) ?? []) allowedMsgIds.add(String(id));
  }
  return { round: { subId: inputs[0], roundIds: inputs }, allowedMsgIds };
}

export function createSubmitSituationBriefTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<SituationBriefArgs>(manifest),
    execute: async (args, api, context) => {
      const { round, allowedMsgIds } = await resolveBriefRound(api, deps, context);
      const result = validateSituationBrief(args, allowedMsgIds);
      if (!result.ok) {
        return {
          output: [{ type: "text", text: renderTemplate(deps.prompts.messages["brief_invalid"] ?? "brief_invalid: {{reason}}", { reason: result.error }) }],
          isError: true,
        };
      }
      deps.onSituationBrief?.(round.subId, result.brief);
      const text =
        result.brief.action === "handoff"
          ? (deps.prompts.messages["brief_submitted_handoff"] ?? "brief_submitted_handoff")
          : (deps.prompts.messages["brief_submitted_ignore"] ?? "brief_submitted_ignore");
      return {
        output: [{ type: "text", text }],
        control: { terminate: true },
      };
    },
  });
}
