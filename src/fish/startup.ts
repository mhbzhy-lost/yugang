/**
 * installStartupMigrations：启动时对存量会话做同一套 AgentDoc 对齐（不写 transcript）
 * （2026-11-05 从 harness.ts 拆出；2026-12-15 工具全面异步化后连带对齐工具面）。
 *
 *  1. 映射键里的人格名已不在注册名单：打告警（人格书被删后的残留键选不到扩展）。
 *  2. 存量会话的 pi.agent 钉着启动时的 model 引用：换模型后旧引用查不到 provider，
 *     每轮直接 no_model；这里把 model 对齐回当前配置，不动 extensions/cwd。
 *  3. 存量会话的工具面钉着旧库形态（tools 全量 + tool_search 时代的 modelTools.add）：按 sessionToolChangeFor
 *     重新落盘（群聊 / worker / 未知键剔除 config，私聊剔除 5 个群聊专属工具）并清空 modelTools，全静态 eager 下旧库重启即对齐。
 */
import { configure, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { ChatsDoc } from "../store.ts";
import type { FishBase } from "./base.ts";
import type { ExtensionParts } from "./extensions.ts";
import { conversationModelCacheKey } from "./group.ts";
import { AGENT_MAX_TURNS, DEFAULT_PERSONA, resolveChatModel } from "./types.ts";
import type { ToolSurfaceParts } from "./tool-surface.ts";
import { sessionToolChangeFor } from "../tools/catalog.ts";

export async function installStartupMigrations(
  state: FishBase & ExtensionParts & { harness: Harness } & Pick<ToolSurfaceParts, "registered">,
): Promise<Record<string, never>> {
  const { harness, options, personaExtensions, ctx, registered } = state;

  // 启动告警：映射键里的人格名已不在注册名单（人格书被删后 ChatsDoc 残留）。
  // 那个会话存的是按名绑定，名字没了就选不到任何扩展，无法正常响应。
  {
    const registered = new Set([DEFAULT_PERSONA, ...personaExtensions.keys()]);
    const snapshot = await harness.snapshot(ChatsDoc, ctx);
    for (const key of Object.keys(snapshot?.chats ?? {})) {
      const mark = key.lastIndexOf("#");
      if (mark < 0) continue;
      const name = key.slice(mark + 1);
      if (registered.has(name)) continue;
      console.warn(`[鱼缸] 会话键 ${key} 的人格 ${name} 未注册`);
      console.warn(`  该会话失去全部 section 与工具（含 say_*）`);
    }
  }

  // 模型以部署配置为准：存量会话的 pi.agent 里钉着启动时的 model 引用。换模型后
  // registry 只注册新 provider，旧引用（如 glm）查不到 → 每轮直接 no_model。
  // 所以每次启动把已有会话的 model 对齐回当前配置；不动 extensions/cwd。工具面同理：旧库会话的
  // tools / modelTools 是 deferred 时代形态，按 sessionToolChangeFor 重写并清空 modelTools，deferred 归零。
  // 按会话各自解析（models.byGroup）：带 #人格 后缀的映射键先剥成原始 chatKey 再查表，
  // 未覆盖的会话自然对齐全局；所有 configure 仍合并进同一次事务提交。
  {
    const snapshot = await harness.snapshot(ChatsDoc, ctx);
    const keyById = new Map<ConversationId, string>();
    for (const [key, rawId] of Object.entries(snapshot?.chats ?? {})) {
      const id = Number(rawId);
      if (!Number.isFinite(id) || keyById.has(id as ConversationId)) continue;
      keyById.set(id as ConversationId, key);
    }
    const pending: Array<{ id: ConversationId; key: string; change: ReturnType<typeof resolveChatModel> }> = [];
    for (const [id, key] of keyById) {
      const conversation = await harness.conversation(id, ctx);
      if (!conversation) continue;
      pending.push({ id, key, change: resolveChatModel(options, key) });
    }
    if (pending.length > 0) {
      await harness.commit(async (tx) => {
        for (const { id, key, change } of pending) {
          await configure(tx, id, {
            ...change,
            thinkingLevel: change.thinkingLevel ?? null,
            maxTurns: AGENT_MAX_TURNS,
            // 会话级工具面与建会话同口径（isPrivateChatKey 自带剥人格后缀）；旧库 modelTools.add 残留清空
            tools: sessionToolChangeFor(registered, key),
            modelTools: null,
          });
        }
      }, ctx);
      for (const { id, change } of pending) {
        state.conversationModelCache?.set(
          String(id),
          conversationModelCacheKey(change.model, change.thinkingLevel ?? null),
        );
      }
    }
  }

  return {};
}
