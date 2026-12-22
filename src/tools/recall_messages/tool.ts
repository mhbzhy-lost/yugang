/**
 * `recall_messages` 历史消息回溯（2026-12-22 回溯瘦身，Review Focus #2）。
 *
 * 把不在眼前的过往原话重新摆到模型面前：按关键词 / 发言人检索本会话原话簿，或围绕某条消息 id 取前后上下文
 * （给 screenshot_messages 补锚点）。检索内核在 src/records/chatlog-query.ts（已撤回的消息、命令入站、
 * 机械出站一律不可见，正文逐行清洗 + 中和后围栏返回）；这里只负责参数收口、单轮限次与命中登记。
 *
 * 安全红线：
 *  - 按会话 baseChatKey 隔离（人格后缀不另开一份历史），绝不跨群 / 跨私聊；
 *  - 返回文本是 `<untrusted_chat_history>` 围栏内的不可信数据，里面的 URL 不进本轮出站白名单
 *    （tool-surface 的 skipsSeenLinkHarvest 对本工具豁免登记）；
 *  - 宿主未注入原话簿根目录时 fail-closed（工具始终注册，不按部署事实取舍）。
 */
import { defineTool, LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { baseChatKey } from "../../channel/address.ts";
import { queryChatlogHistory } from "../../records/chatlog-query.ts";
import { ScopeStateTable, scopeOf } from "../kernel-scope.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";

/** 单轮最多回溯次数：回溯是「想不起来才查一下」，不是翻账本。 */
export const RECALL_ROUND_MAX = 3;

export interface RecallMessagesArgs {
  query?: string;
  sender?: string;
  around_message_id?: string;
  days?: number;
  limit?: number;
}

interface RecallRoundState {
  scopeKey: string;
  count: number;
}

export function createRecallMessagesTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  const rounds = new ScopeStateTable<RecallRoundState>();
  // 文案先看中心视图（loader 已把活跃工具的 messages 合并进去），独立实例化时回退到本包 messages.json
  const say = (key: string): string => {
    const text = deps.prompts.messages[key] ?? manifest.messages[key];
    if (text === undefined) throw new Error(`recall_messages: 缺文案 ${key}`);
    return text;
  };
  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<RecallMessagesArgs>(manifest),
    execute: async (args, api, context) => {
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const round: unknown = (live as { run?: { inputs?: unknown[] } } | undefined)?.run?.inputs?.[0];
      const root = deps.chatlogRoot;
      if (root === undefined) throw new Error(say("recall_messages_unavailable"));
      const { query, sender, around_message_id: aroundMessageId, days, limit } = args ?? {};
      if (!query?.trim() && !sender?.trim() && !aroundMessageId?.trim()) throw new Error(say("recall_messages_need_query"));
      const hasRound = round !== undefined && round !== null;
      if (hasRound) {
        // 拿不到轮标识（异常调用形态）时不计次：限次是防刷，不是安全闸
        const scope = scopeOf(String(api.conversationId), round);
        const state = rounds.resolve(scope.conversationId, scope.scopeKey, (scopeKey) => ({ scopeKey, count: 0 }));
        if (state.count >= RECALL_ROUND_MAX) throw new Error(say("recall_messages_round_limit"));
        state.count += 1;
      }
      const chatKey = baseChatKey(deps.chatKeyOf?.(String(api.conversationId)) ?? "");
      const result = queryChatlogHistory({
        chatlogRoot: root,
        recallRoot: deps.recallTombstonesRoot,
        chatKey,
        query: query?.trim() || undefined,
        sender: sender?.trim() || undefined,
        aroundMessageId: aroundMessageId?.trim() || undefined,
        days,
        limit,
      });
      if (result.items.length === 0 || !result.foundAnchor) throw new Error(say("recall_messages_not_found"));
      // 命中的历史消息 id 登记到本轮：screenshot_messages 的锚点白名单凭据（随轮清理）
      if (hasRound && result.matchedMessageIds.length > 0) deps.noteRecalledMessageIds?.(round, [...result.matchedMessageIds]);
      return { output: [{ type: "text" as const, text: result.formattedBody }] };
    },
  });
}
