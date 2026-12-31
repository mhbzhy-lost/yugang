/**
 * react 工具包 —— 只贴个表情，不说话。
 *
 * 表情输入的唯一真源是 src/screenshot/faces.ts（腾讯 NTQQ face_config.json 实机校对）：resolveQqEmojiInput 把中文名 /
 * 口语别名 / 官方编号 / Unicode 码点统一解析成标准 id 与真实展示 label；冷却按解析后的标准 id 判定（「比心」与「319」
 * 算同一个），成功回执带真实 label，模型不会把滑稽当成比心。
 * 它不走出口工具的出口校验，因为不产生任何文本；只限流。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { isReplayModeAllowed, replayNow } from "../../app/replay-hooks.ts";
import { ledgerOf, recordReact } from "../../egress/ledger.ts";
import { resolveQqEmojiInput } from "../../screenshot/faces.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface ReactArgs {
  emoji: string;
  quoteMsgId?: string;
}

/** 剥离 [m:123] 或 m:123 前缀，与 say-shared.ts 的 resolveQuoteArg 保持同口径。 */
function normalizeMsgId(raw: unknown): string {
  const trimmed = (typeof raw === "string" ? raw : raw == null ? "" : String(raw)).trim();
  const unwrapped = trimmed.startsWith("[m:") && trimmed.endsWith("]") ? trimmed.slice(3, -1).trim() : trimmed;
  return /^m:/i.test(unwrapped) ? unwrapped.slice(2).trim() : unwrapped;
}

/** 依赖不齐（缺贴表情实现）时返回 undefined，由注册方跳过。 */
export function createReactTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined {
  const react = deps.react;
  if (!react) return undefined;
  const now = deps.now ?? Date.now;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<ReactArgs>(manifest),
    execute: async (args, api, context) => {
      const ledger = ledgerOf(api.conversationId);
      const ts = now();

      // 平台能力闸（fail closed，拒绝不静默）：会话所在平台没有表情回应能力（如微信）时直接以工具错误
      // 返回，绝不调用宿主 react（否则会在适配器里拖出 TypeError）；文案键在 prompt/messages.md。
      if (deps.capabilitiesOf?.(String(api.conversationId))?.react === false) {
        throw new Error(deps.prompts.messages["platform_unsupported_react"] ?? "platform_unsupported_react");
      }
      // 表情解析走 faces.ts 单一真源：中文名 / 口语别名 / 官方编号 / Unicode 码点 → 标准 id + 真实 label；
      // 解析不了就以工具错误返回模型（绝不静默丢，也绝不猜成别的表情）。
      const raw = (typeof args.emoji === "string" ? args.emoji : args.emoji == null ? "" : String(args.emoji)).trim();
      const resolved = resolveQqEmojiInput(raw);
      if (!resolved) {
        throw new Error(renderTemplate(deps.prompts.messages["react_bad"] ?? "", { raw }));
      }
      // 60 秒同表情冷却按解析后的标准 id 判定：先传「比心」再传「319」同样算连刷。
      if (ledger.lastReact && ledger.lastReact.emoji === resolved.id && ts - ledger.lastReact.at < 60_000) {
        throw new Error(renderTemplate(deps.prompts.messages["react_cooling"] ?? "", {}));
      }

      // 要贴哪一条：轮级绑定，禁止回落到会话级 lastMessageId（会被后到消息顶掉）。
      // 自由拍一轮可能有多条消息：显式 quoteMsgId 须在本轮 quoteIds 白名单内；
      // 未传时优先用 trigger.messageId（@ 必答/私聊轮），其次若本轮 quoteIds 恰有一条则直接选它；
      // 多条未指定或无目标消息（空拍/主动轮）明确报错，不再静默假成功。
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round = live?.run?.inputs?.[0];
      const trigger = round === undefined ? undefined : deps.triggerOf?.(round);
      const explicitId = normalizeMsgId(args.quoteMsgId);

      let targetId: number | string | undefined;
      if (explicitId.length > 0) {
        if (!trigger?.quoteIds?.has(explicitId)) {
          throw new Error(deps.prompts.messages["react_msg_invalid"] ?? "invalid quoteMsgId");
        }
        targetId = explicitId;
      } else if (trigger?.messageId !== undefined) {
        targetId = trigger.messageId;
      } else if (trigger?.quoteIds && trigger.quoteIds.size === 1) {
        targetId = trigger.quoteIds.values().next().value;
      } else if (trigger?.quoteIds && trigger.quoteIds.size > 1) {
        throw new Error(deps.prompts.messages["react_need_msg_id"] ?? "quoteMsgId required");
      } else if (deps.triggerOf !== undefined) {
        throw new Error(deps.prompts.messages["react_no_target"] ?? "no target message");
      }

      await react(api.conversationId, resolved.id, targetId);
      recordReact(api.conversationId, resolved.id, isReplayModeAllowed() ? replayNow() : ts);
      // 消尾跳：贴表情即完成本轮表态，成功即收束；失败一律 throw（不 terminate）。
      return {
        output: [{ type: "text", text: renderTemplate(deps.prompts.messages["react_ok"] ?? "", { label: resolved.label, id: resolved.id }) }],
        control: { terminate: true },
      };
    },
  });
}
