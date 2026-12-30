/**
 * 人格扩展：一个 Extension = 运行时的极简 section 清单。
 *
 * 段序按稳定度递减（零 scene / 零 group_brain）：
 *  - 群聊：runtime → people → conduct → anti_cliche → style_guard → persona → group_profile → watched → memory
 *  - 主人私聊：runtime → people → conduct → ops → persona → watched
 *  - 好友私聊：runtime → people → conduct → persona → watched
 */
import { AgentDoc, defineExtension, section, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { type PersonaBook, type PromptSet } from "../prompt/index.ts";
import { formatWatchedSection } from "../qq/watch-state.ts";
import type { EngagementMode } from "../fish-config.ts";
import type { ModelRef } from "./types.ts";
import { baseChatKeyOf } from "../memory/scope.ts";
import { isGroupChatKey, isPrivateChatKey } from "../channel/address.ts";
import { ChatsDoc, GroupProfileDoc, MEMORY_SNAPSHOT_SCHEMA, MemorySnapshotDoc, WatchDoc, type WatchState } from "../store.ts";

/** 从 ChatsDoc.chats 解析非 worker:* 会话对应的原始 chatKey（剥除人格前后缀）。 */
async function resolveRegisteredChatKey(
  read: { snapshot(doc: typeof ChatsDoc, context: unknown): Promise<unknown> } | undefined,
  conversationId: string,
  context: unknown,
): Promise<string | undefined> {
  if (!read) return undefined;
  const chats = (await read.snapshot(ChatsDoc, context)) as { chats?: Record<string, unknown> } | undefined;
  const entry = Object.entries(chats?.chats ?? {}).find(
    ([key, id]) => !key.startsWith("worker:") && String(id) === conversationId,
  );
  if (!entry) return undefined;
  const stripped = baseChatKeyOf(entry[0]);
  const at = stripped.indexOf("@");
  return at > 0 && !stripped.slice(0, at).includes(":") ? stripped.slice(at + 1) : stripped;
}

export function makeFishExtension(
  name: string,
  /** 单文件人格设定正文。 */
  book: Pick<PersonaBook, "body">,
  parts: {
    tools: readonly ToolRegistration[];
    prompts: PromptSet;
    /** 是否配置了主人（与工具面主人闸同口径）；未配置时 ops section 永不注入。 */
    hasMaster?: boolean;
    /** 判定一个私聊 chatKey 是否属于主人私聊（区分主人私聊 vs 好友白名单私聊的 ops 注入）。 */
    isMasterPrivateOf?: (chatKey: string) => boolean;
    /** conversationId → 原始 chatKey（人格后缀已去掉）；root 会话没有记忆，返回 undefined。 */
    memoryKeyOf: (conversationId: string) => string | undefined;
    /** conversationId → 原始 chatKey。 */
    chatKeyOf: (conversationId: string) => string | undefined;
    /** 兼容保留的搭话模式回调。 */
    engagementOf?: (chatKey: string) => EngagementMode;
    /** chatKey + 当前会话实际运行模型 → 是否命中 uncensoredModels（缺省 false，走标准群聊尺度）。 */
    isUncensoredModelOf?: (chatKey: string, activeModel?: ModelRef) => boolean;
    /** chatKey + 当前会话实际运行模型 → 是否命中 styleGuardModels（缺省 false，anti_cliche / style_guard 全部不注入）。 */
    isStyleGuardModelOf?: (chatKey: string, activeModel?: ModelRef) => boolean;
  },
): Extension {
  const resolveChatKey = async (
    input: { conversationId: unknown; read?: { snapshot(doc: typeof ChatsDoc, context: unknown): Promise<unknown> } },
    context: unknown,
  ): Promise<string | undefined> => {
    const convId = String(input.conversationId);
    return parts.chatKeyOf?.(convId) ?? (await resolveRegisteredChatKey(input.read, convId, context));
  };
  /** 当前会话实际运行的模型（AgentDoc.model）：conduct / anti_cliche / style_guard 共用，避免重复 snapshot。 */
  const resolveActiveModel = async (
    read: { snapshot(doc: unknown, id: never, context: unknown): Promise<unknown> } | undefined,
    conversationId: unknown,
    context: unknown,
  ): Promise<ModelRef | undefined> => {
    if (!read) return undefined;
    const agentDoc = (await read.snapshot(AgentDoc, conversationId as never, context)) as
      | { model?: ModelRef }
      | undefined;
    return agentDoc?.model;
  };
  return defineExtension({
    name,
    tools: parts.tools,
    sections: [
      // 1. 极简运行时协议：全局最稳定，跨全群跨人格共享前缀缓存。
      section("runtime", () => parts.prompts.runtime, { tag: true }),
      // 2. 手工维护的人物档：全局稳定块，紧跟 runtime 共享前缀。
      section("people", () => parts.prompts.people, { tag: true }),
      // 3. 尺度规则：群聊按当前会话模型是否命中 uncensoredModels 切换两份群聊尺度；
      //    私聊按是否主人私聊切换 private（主人）/ private-friend（好友白名单）；worker:* / root 不注入。
      section("conduct", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey) return undefined;
        if (isPrivateChatKey(chatKey)) {
          const isMaster = parts.isMasterPrivateOf === undefined || parts.isMasterPrivateOf(chatKey);
          return isMaster ? parts.prompts.conduct.privateMaster : parts.prompts.conduct.privateFriend;
        }
        if (!isGroupChatKey(chatKey)) return undefined;
        const activeModel = await resolveActiveModel(input.read as never, input.conversationId, context);
        const uncensored = parts.isUncensoredModelOf?.(chatKey, activeModel) === true;
        return uncensored ? parts.prompts.conduct.groupUncensored : parts.prompts.conduct.groupStandard;
      }, { tag: true }),
      // 4. 表达禁忌（去模板腔与 AI 味）：仅群聊且主模型命中 styleGuardModels 时注入。
      section("anti_cliche", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || !isGroupChatKey(chatKey)) return undefined;
        const activeModel = await resolveActiveModel(input.read as never, input.conversationId, context);
        if (parts.isStyleGuardModelOf?.(chatKey, activeModel) !== true) return undefined;
        return parts.prompts.antiCliche;
      }, { tag: true }),
      // 5. 弱模型静态拐杖（自由拍字数 / 切段 / 看完就接话）：门控与 anti_cliche 完全一致。
      section("style_guard", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || !isGroupChatKey(chatKey)) return undefined;
        const activeModel = await resolveActiveModel(input.read as never, input.conversationId, context);
        if (parts.isStyleGuardModelOf?.(chatKey, activeModel) !== true) return undefined;
        return parts.prompts.styleGuard;
      }, { tag: true }),
      // 6. 运维书：仅配置了主人且为主人私聊会话时注入（群聊与好友私聊绝不注入）。
      section("ops", async (input, context) => {
        if (!parts.hasMaster) return undefined;
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || !isPrivateChatKey(chatKey)) return undefined;
        if (parts.isMasterPrivateOf !== undefined && !parts.isMasterPrivateOf(chatKey)) return undefined;
        return parts.prompts.ops;
      }, { tag: true }),
      // 7. 单文件人格档案：群聊与私聊统一注入，零 scene / lore / engage 叠层。
      section("persona", () => book.body, { tag: true }),
      // 8. 群档案：仅非 worker:* 且非私聊的群会话注入。
      section("group_profile", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || chatKey.startsWith("worker:") || isPrivateChatKey(chatKey)) return undefined;
        const snap = await input.read.snapshot(GroupProfileDoc, input.conversationId, context);
        return snap?.text || undefined;
      }, { tag: true }),
      // 9. 特别关注名单：置于 memory 之前保护稳定前缀，空名单不占位。
      section("watched", async (input, context) => {
        const snapshot = (await input.read.snapshot(WatchDoc, input.conversationId, context)) as WatchState | undefined;
        return formatWatchedSection(snapshot?.people, parts.prompts.messages);
      }, { tag: true }),
      // 10. 长期记忆稳定块：置于 system prompt 最末尾按时间升序追加，私聊与 worker:* 严格不注入。
      section("memory", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || chatKey.startsWith("worker:") || isPrivateChatKey(chatKey)) return undefined;
        const snap = await input.read.snapshot(MemorySnapshotDoc, input.conversationId, context);
        if (!snap || snap.schema !== MEMORY_SNAPSHOT_SCHEMA) return undefined;
        return snap.text || undefined;
      }, { tag: true }),
    ],
  });
}
