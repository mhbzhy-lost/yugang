/**
 * 人格扩展（2026-11-05 从 harness.ts 拆出）：一个 Extension = 运行时的 section 清单。
 *
 * 默认人格 fish + 每本人格书一个 fish:<名>；工具实例共享，会话按名只选其一。
 * `harness.ts` 的 installExtensions 调这里的 makeFishExtension。
 */
import { AgentDoc, defineExtension, section, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PersonaBook, PromptSet } from "../prompt/index.ts";
import type { ToolManifest } from "../tools/types.ts";
import type { EngagementMode } from "../fish-config.ts";
import type { ModelRef } from "./types.ts";
import { sceneKindOf, sceneTextOf } from "./scene-text.ts";
import { MASTER_ONLY_TOOL_NAMES, renderToolCatalog } from "../tools/catalog.ts";
import { baseChatKeyOf } from "../memory/scope.ts";
import { isPrivateChatKey } from "../channel/address.ts";
import { ChatsDoc, GroupProfileDoc, MEMORY_SNAPSHOT_SCHEMA, MemorySnapshotDoc, WatchDoc } from "../store.ts";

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
  /** 人格设定（纯设定，不含场合规则）+ 该人格的场合补丁（可选）。 */
  book: Pick<PersonaBook, "body" | "scenes">,
  parts: {
    tools: readonly ToolRegistration[];
    prompts: PromptSet;
    manifests: readonly ToolManifest[];
    /** 是否配置了主人（与工具面主人闸同口径）；未配置时 ops section 永不注入 */
    hasMaster?: boolean;
    /** conversationId → 原始 chatKey（人格后缀已去掉）；root 会话没有记忆，返回 undefined */
    memoryKeyOf: (conversationId: string) => string | undefined;
    /** conversationId → 原始 chatKey：私有层 doc key（人格名@chatKey）由它现算 */
    chatKeyOf: (conversationId: string) => string | undefined;
    /** 搭话模式现取（热）：runtime 的「自由活动群」小节仅 free（GROUPS 群）注入（决策 18）。 */
    engagementOf: (chatKey: string) => EngagementMode;
    /** chatKey + 当前会话实际运行模型 → 是否命中 uncensoredModels（缺省 false，走默认群聊道德标准）。 */
    isUncensoredModelOf?: (chatKey: string, activeModel?: ModelRef) => boolean;
  },
): Extension {
  const fullToolCatalog = renderToolCatalog(parts.manifests, parts.prompts.messages);
  const groupToolCatalog = renderToolCatalog(
    parts.manifests.filter((m) => !MASTER_ONLY_TOOL_NAMES.has(m.name)),
    parts.prompts.messages,
  );
  const resolveChatKey = async (
    input: { conversationId: unknown; read?: { snapshot(doc: typeof ChatsDoc, context: unknown): Promise<unknown> } },
    context: unknown,
  ): Promise<string | undefined> => {
    const convId = String(input.conversationId);
    return parts.chatKeyOf?.(convId) ?? (await resolveRegisteredChatKey(input.read, convId, context));
  };
  return defineExtension({
    name,
    tools: parts.tools,
    sections: [
      // 运行时协议：能力边界、输入信任、出口、错误处理、渐进加载；人格、场合都无关，不随人格换页。
      section("runtime", () => parts.prompts.runtime, { tag: false }),
      // 人格设定：身份、口吻、来历、与主人的关系——不含场合规则，所以任何设定都能拼群聊或私聊。
      section("persona", () => book.body, { tag: false }),
      // 场合规则：按会话 chatKey 的 kind 拼 scenes/group.md 或 scenes/private.md，人格自己的口吻补丁接在其后；
      // 群聊的自由活动段按搭话模式裁剪；worker / 未登记会话没有场合，不占位（装配见 scene-text.ts）
      section("scene", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        const kind = sceneKindOf(chatKey);
        if (kind === undefined) return undefined;
        return sceneTextOf(
          parts.prompts.scenes[kind],
          book.scenes?.[kind],
          parts.engagementOf(chatKey ?? ""),
        );
      }, { tag: false }),
      // 工具目录：启动期由 trusted manifest 预渲染，只列已启用工具的 name + 顶部摘要；
      // 群聊目录剔除主人专属工具，私聊 / root 保留全量目录；
      // 「目录 ≠ 已加载」的行为说明在 prompt/runtime.md，这里不内嵌提示词
      section("tool_catalog", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (chatKey && !chatKey.startsWith("worker:") && !isPrivateChatKey(chatKey)) {
          return groupToolCatalog;
        }
        return fullToolCatalog;
      }, { tag: true }),
      // 运维书：只给主人用的管理工具怎么用（模型切换 + 重启），仅配置了主人且为私聊会话时注入
      section("ops", async (input, context) => {
        if (!parts.hasMaster) return undefined;
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || !isPrivateChatKey(chatKey)) return undefined;
        return parts.prompts.ops;
      }, { tag: true }),
      // 手工维护的人物档：比对话记忆更牢，和 handoff 互补
      section("people", () => parts.prompts.people, { tag: true }),
      // 群档案：会话级文档（建群会话时写入），仅非 worker:* 且非私聊的群会话注入
      section("group_profile", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || chatKey.startsWith("worker:") || isPrivateChatKey(chatKey)) return undefined;
        const snap = await input.read.snapshot(GroupProfileDoc, input.conversationId, context);
        return snap?.text || undefined;
      }, { tag: true }),
      // 长期记忆头部稳定块（群友人物画像）：只读会话级快照 MemorySnapshotDoc，整页冻结、仅在
      // 建会话与 compact 换页后刷新（保护头部前缀缓存）；快照为空或非当前 schema 时不占位。
      // 排在动态 watched section 之前，避免增删关注名单打穿 memory 前缀缓存。
      // 轮内动态召回（说法/卡片）由宿主经 fish.recallMemoryHint 拼在当轮 user content 尾部的
      // [记忆参考] 段，不在这里渲染。worker:* 与私聊（qq:private:*）会话严格不注入。改动这里或
      // renderMemoryTranscript 的白名单前必读 src/memory/model.ts 的安全边界注释：记忆抽取只读
      // 结构化原始 entry，必须继续排除 pi.system、宿主任务文案和工具结果；[记忆参考] 尾段在
      // 记忆抽取、剖面摘要（stripHostRecallTail）与换页尾巴三重排除，否则「记忆 → 抽取/摘要
      // → 记忆」的自我污染闭环会复活。
      section("memory", async (input, context) => {
        // 映射尚未预热（installHarness 早于预热触发过期任务）时回退查 ChatsDoc：只有登记在册、
        // 非 worker:* 且非私聊（qq:private:*）的群会话才放行；私聊与 worker:* 即使旧库残留快照也严格忽略
        const chatKey = await resolveChatKey(input, context);
        if (!chatKey || chatKey.startsWith("worker:") || isPrivateChatKey(chatKey)) return undefined;
        const snap = await input.read.snapshot(MemorySnapshotDoc, input.conversationId, context);
        if (!snap || snap.schema !== MEMORY_SNAPSHOT_SCHEMA) return undefined;
        return snap.text || undefined;
      }, { tag: true }),
      // 特别关注名单：会话级文档，每次请求重新渲染（换页不动它），空名单不占位
      section("watched", async (input, context) => {
        const snapshot = await input.read.snapshot(WatchDoc, input.conversationId, context);
        const people = snapshot?.people ?? [];
        if (people.length === 0) return undefined;
        const header = parts.prompts.messages["watch_section_header"] ?? "";
        const lines = people.map((p) => `${p.name ? `${p.name}(${p.userId})` : p.userId}：${p.note}`);
        return [header, ...lines].filter((line) => line.length > 0).join("\n");
      }, { tag: true }),
      // 群聊道德与尺度标准：仅群聊会话注入（私聊 / worker / root 返回 undefined），两份互斥标准按启动期冻结的 uncensoredModels
      // 对当前会话实际运行模型（AgentDoc.model，fallback 切模 / 探针回切时自动同步；拿不到时回退静态主模型）判定；
      // 置于 system prompt 最末尾（紧邻对话历史），避免被中段长文（tool_catalog / people / memory）稀释注意力。
      section("conduct", async (input, context) => {
        const chatKey = await resolveChatKey(input, context);
        if (sceneKindOf(chatKey) !== "group") return undefined;
        const agent = input.read
          ? (await input.read.snapshot(AgentDoc, input.conversationId, context)) as { model?: ModelRef } | undefined
          : undefined;
        const activeModel =
          agent?.model && typeof agent.model.provider === "string" && typeof agent.model.modelId === "string"
            ? agent.model
            : undefined;
        return parts.isUncensoredModelOf?.(chatKey ?? "", activeModel)
          ? parts.prompts.conduct.groupUncensored
          : parts.prompts.conduct.groupStandard;
      }, { tag: false }),
    ],
  });
}
