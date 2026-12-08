/**
 * react 工具包 —— 只贴个表情，不说话。
 *
 * 群里冷场、别人在互相聊、或者只想表示"看到了"，这比发一句话轻得多。
 * 它不走出口工具的出口校验，因为不产生任何文本；只限流。
 *
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate } from "../../prompt/index.ts";
import { ledgerOf, recordReact } from "../../egress/ledger.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface ReactArgs {
  emoji: string;
  quoteMsgId?: string;
}

/** 剥离 [m:123] 包装，与 say-shared.ts 的 resolveQuoteArg 保持同口径。 */
function normalizeMsgId(raw: unknown): string {
  const trimmed = (typeof raw === "string" ? raw : raw == null ? "" : String(raw)).trim();
  return trimmed.startsWith("[m:") && trimmed.endsWith("]") ? trimmed.slice(3, -1).trim() : trimmed;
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
      const emoji = args.emoji.trim();
      const ts = now();

      // 平台能力闸（fail closed，拒绝不静默）：会话所在平台没有表情回应能力（如微信）时直接以工具错误
      // 返回，绝不调用宿主 react（否则会在适配器里拖出 TypeError）；文案键在 prompt/messages.md。
      if (deps.capabilitiesOf?.(String(api.conversationId))?.react === false) {
        throw new Error(deps.prompts.messages["platform_unsupported_react"] ?? "platform_unsupported_react");
      }
      if (!/^\d{1,6}$/.test(emoji)) {
        throw new Error(deps.prompts.messages["react_bad"] ?? "bad emoji");
      }
      if (ledger.lastReact && ledger.lastReact.emoji === emoji && ts - ledger.lastReact.at < 60_000) {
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

      await react(api.conversationId, emoji, targetId);
      recordReact(api.conversationId, emoji, ts);
      return { output: [{ type: "text", text: deps.prompts.messages["react_ok"] ?? "ok" }] };
    },
  });
}
