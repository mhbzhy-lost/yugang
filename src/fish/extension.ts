/**
 * 人格扩展（2026-11-05 从 harness.ts 拆出）：一个 Extension = 运行时的 section 清单。
 *
 * 默认人格 fish + 每本人格书一个 fish:<名>；工具实例共享，会话按名只选其一。
 * `harness.ts` 的 installExtensions 调这里的 makeFishExtension。
 */
import { defineExtension, section, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PromptSet } from "../prompt/index.ts";
import type { ToolManifest } from "../tools/types.ts";
import type { EngagementMode } from "../fish-config.ts";
import { runtimeTextOf } from "../qq/runtime-text.ts";
import { renderToolCatalog } from "../tools/catalog.ts";
import { ChatsDoc, MemorySnapshotDoc, WatchDoc } from "../store.ts";

/** conversationId 是否登记在 ChatsDoc.chats 且映射键非 worker:*。 */
async function isRegisteredChat(read: { snapshot(doc: typeof ChatsDoc, context: unknown): Promise<unknown> }, conversationId: string, context: unknown): Promise<boolean> {
  const chats = (await read.snapshot(ChatsDoc, context)) as { chats?: Record<string, unknown> } | undefined;
  return Object.entries(chats?.chats ?? {}).some(([key, id]) => !key.startsWith("worker:") && String(id) === conversationId);
}

export function makeFishExtension(
  name: string,
  persona: string,
  parts: {
    tools: readonly ToolRegistration[];
    prompts: PromptSet;
    manifests: readonly ToolManifest[];
    /** conversationId → 原始 chatKey（人格后缀已去掉）；root 会话没有记忆，返回 undefined */
    memoryKeyOf: (conversationId: string) => string | undefined;
    /** conversationId → 原始 chatKey：私有层 doc key（人格名@chatKey）由它现算 */
    chatKeyOf: (conversationId: string) => string | undefined;
    /** 搭话模式现取（热）：runtime 的「自由活动群」小节仅 free（GROUPS 群）注入（决策 18）。 */
    engagementOf: (chatKey: string) => EngagementMode;
  },
): Extension {
  const toolCatalog = renderToolCatalog(parts.manifests, parts.prompts.messages);
  return defineExtension({
    name,
    tools: parts.tools,
    sections: [
      // 运行时协议：能力边界、输入信任、出口、错误处理、渐进加载；人格无关，不随人格换页。
      // 搭话协议段（自由活动群）按会话模式动态裁剪（见 qq/runtime-text.ts）
      section("runtime", (input) => runtimeTextOf(parts.prompts.runtime, parts.engagementOf(parts.chatKeyOf?.(String(input.conversationId)) ?? "")), { tag: false }),
      section("persona", () => persona, { tag: false }),
      // 工具目录：启动期由 trusted manifest 预渲染，只列已启用工具的 name + 顶部摘要；
      // 「目录 ≠ 已加载」的行为说明在 prompt/runtime.md，这里不内嵌提示词
      section("tool_catalog", () => toolCatalog, { tag: true }),
      // 运维书：只给主人用的管理工具怎么用（模型切换 + 重启）
      section("ops", () => parts.prompts.ops, { tag: true }),
      // 手工维护的人物档：比对话记忆更牢，和 handoff 互补
      section("people", () => parts.prompts.people, { tag: true }),
      // 特别关注名单：会话级文档，每次请求重新渲染（换页不动它），空名单不占位
      section("watched", async (input, context) => {
        const snapshot = await input.read.snapshot(WatchDoc, input.conversationId, context);
        const people = snapshot?.people ?? [];
        if (people.length === 0) return undefined;
        const header = parts.prompts.messages["watch_section_header"] ?? "";
        const lines = people.map((p) => `${p.name ? `${p.name}(${p.userId})` : p.userId}：${p.note}`);
        return [header, ...lines].filter((line) => line.length > 0).join("\n");
      }, { tag: true }),
      // 长期记忆头部稳定块（主人评价等）：只读会话级快照 MemorySnapshotDoc，整页冻结、仅在
      // 建会话与 compact 换页后刷新（保护头部前缀缓存）；快照为空时不占位。轮内动态召回
      // （在场人物/说法/卡片）由宿主经 fish.recallMemoryHint 拼在当轮 user content 尾部的
      // [记忆参考] 段，不在这里渲染。worker:* 会话无 memoryKey → 不注入。改动这里或
      // renderMemoryTranscript 的白名单前必读 src/memory/model.ts 的安全边界注释：记忆抽取只读
      // 结构化原始 entry，必须继续排除 pi.system、宿主任务文案和工具结果；[记忆参考] 尾段在
      // 记忆抽取、剖面摘要（stripHostRecallTail）与换页尾巴三重排除，否则「记忆 → 抽取/摘要
      // → 记忆」的自我污染闭环会复活。
      section("memory", async (input, context) => {
        const convId = String(input.conversationId);
        // 映射尚未预热（installHarness 早于预热触发过期任务）时回退查 ChatsDoc：只有登记在册且
        // 非 worker:* 的会话才放行；worker:* 与未登记 root 会话仍严格 undefined
        if (!parts.memoryKeyOf(convId) && !(await isRegisteredChat(input.read, convId, context))) return undefined;
        const snap = await input.read.snapshot(MemorySnapshotDoc, input.conversationId, context);
        return snap?.text || undefined;
      }, { tag: true }),
    ],
  });
}
