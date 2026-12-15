/**
 * installMemorySnapshot：会话级头部记忆快照与轮内动态召回（2026-12-03）。
 *
 * 长期记忆分两层注入：
 *   - 头部稳定块：MemorySnapshotDoc（conversation 级）承载 renderStableMemorySection 的输出，
 *     section("memory") 只读它、整页冻结；只在建会话（存量会话首次复用幂等补一次）与
 *     compact 换页 reset 成功后刷新。目的是不打穿 openai-completions 头部前缀缓存。
 *   - 轮内动态召回：recallMemoryHint 按 RoundScope 现算 renderDynamicMemoryHint，由宿主拼在
 *     当轮 user content 尾部（[记忆参考]），不进 system section。
 *
 * 两条路径都只读记忆 doc（不 commit、不写 lastUsedAt/hits）；唯一写入是快照自身的 commit。
 * worker:* 会话没有 memoryKey：section 不注入、recallMemoryHint 返回 undefined（fail-closed）。
 */
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { RoundScope } from "../memory/scope.ts";
import {
  MemoryRecallCooldown,
  mergeMemoryStates,
  recallDynamicMemoryHint,
  renderStableMemorySection,
  type MemoryState,
} from "../memory/index.ts";
import { baseChatKeyOf, memoryKeyOf, privateMemoryKeyOf } from "../memory/scope.ts";
import { isPrivateChatKey } from "../channel/address.ts";
import { MEMORY_VECTORS_PATH } from "../paths.ts";
import { ChatsDoc, MEMORY_SNAPSHOT_SCHEMA, MemoryDoc, MemoryPrivateDoc, MemorySnapshotDoc } from "../store.ts";
import type { FishBase } from "./base.ts";

/** ChatsDoc 映射键（chatKey 或 chatKey#人格）→ 原始 chatKey（剥 #人格 后缀）；唯一实现在 memory/scope.ts。 */
export { baseChatKeyOf };

/**
 * 启动期预热：从 ChatsDoc.chats 回填 conversationId → memoryKey / chatKey 映射。早报恢复
 * （bindExisting）与定时提醒（fish.reminder）直接 harness.conversation() 打开旧会话、不经
 * group()，映射为空会让 section("memory") 打穿前缀缓存、recallMemoryHint 失效、compactor 跳过
 * 抽取。worker:* 键不登记。返回已登记的 conversationId 列表（供幂等补刷快照）。
 */
export async function warmMemoryMappings(state: FishBase & { harness: Harness }): Promise<ConversationId[]> {
  const chats = await state.harness.snapshot(ChatsDoc, state.ctx);
  const ids: ConversationId[] = [];
  for (const [mappingKey, id] of Object.entries(chats?.chats ?? {})) {
    if (mappingKey.startsWith("worker:") || typeof id !== "number") continue;
    const conversationId = String(id);
    const chatKey = baseChatKeyOf(mappingKey);
    const persona = memoryKeyOf(mappingKey);
    state.chatKeyByConversation.set(conversationId, chatKey);
    state.personaByConversation?.set(conversationId, persona);
    if (isPrivateChatKey(chatKey)) continue;
    state.memoryKeyByConversation.set(conversationId, persona);
    ids.push(id as ConversationId);
  }
  return ids;
}

export interface MemorySnapshotParts {
  /** 重算稳定块并写入快照（建会话 / compact 换页后）。无 memoryKey 时直接返回。 */
  refreshMemorySnapshot(conversationId: ConversationId): Promise<void>;
  /** 仅当快照不存在或 refreshedAt === 0（存量会话升级）时刷新一次；已初始化的绝不覆盖。 */
  ensureMemorySnapshot(conversationId: ConversationId): Promise<void>;
  /** 轮内动态召回（[记忆参考]）：纯只读记忆 doc，支持可选语义混合召回、同页跨轮冷却去重与 ambient 紧凑模式。 */
  recallMemoryHint(
    conversationId: ConversationId,
    scope: RoundScope,
    options?: { mode?: "answer" | "ambient"; awaitWarm?: boolean; bypassCooldown?: boolean },
  ): Promise<string | undefined>;
}

export async function installMemorySnapshot(
  state: FishBase & { harness: Harness },
): Promise<MemorySnapshotParts> {
  const { harness, prompts, ctx, now } = state;
  /** 纯内存会话页级召回冷却表（按 conversationId 隔离，随 refreshMemorySnapshot 换页清零，零 DB 写入）。 */
  const recallCooldowns = new Map<string, MemoryRecallCooldown>();

  function cooldownFor(conversationId: ConversationId): MemoryRecallCooldown {
    const key = String(conversationId);
    let cooldown = recallCooldowns.get(key);
    if (!cooldown) {
      cooldown = new MemoryRecallCooldown();
      recallCooldowns.set(key, cooldown);
    }
    return cooldown;
  }

  /** 公共层 + 本会话私有层合并（私有层绝不进非来源会话）。无 memoryKey 或私聊返回 undefined。 */
  async function readMergedMemory(conversationId: ConversationId): Promise<MemoryState | undefined> {
    const convKey = String(conversationId);
    const chatKey = state.chatKeyByConversation.get(convKey);
    if (chatKey !== undefined && isPrivateChatKey(chatKey)) return undefined;
    const memoryKey = state.memoryKeyByConversation.get(convKey);
    if (!memoryKey) return undefined;
    const [pub, priv] = await Promise.all([
      harness.snapshot(MemoryDoc, memoryKey, ctx),
      chatKey === undefined
        ? Promise.resolve(undefined)
        : harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(memoryKey, chatKey), ctx),
    ]);
    if (!pub && !priv) return undefined;
    return mergeMemoryStates(pub, priv);
  }

  async function refreshMemorySnapshot(conversationId: ConversationId): Promise<void> {
    const convKey = String(conversationId);
    recallCooldowns.get(convKey)?.reset();
    const chatKey = state.chatKeyByConversation.get(convKey);
    if (chatKey !== undefined && isPrivateChatKey(chatKey)) return;
    if (!state.memoryKeyByConversation.has(convKey)) return;
    const merged = await readMergedMemory(conversationId);
    const text = merged === undefined ? "" : (renderStableMemorySection(merged, prompts.messages) ?? "");
    await harness.commit(async (tx) => {
      const snap = await tx.doc(MemorySnapshotDoc, conversationId);
      snap.text = text;
      // 下限 1：假时钟 now() === 0 不得被当成「尚未初始化」
      snap.refreshedAt = Math.max(1, now());
      snap.schema = MEMORY_SNAPSHOT_SCHEMA;
    }, ctx);
  }

  async function ensureMemorySnapshot(conversationId: ConversationId): Promise<void> {
    const convKey = String(conversationId);
    const chatKey = state.chatKeyByConversation.get(convKey);
    if (chatKey !== undefined && isPrivateChatKey(chatKey)) return;
    if (!state.memoryKeyByConversation.has(convKey)) return;
    const snap = await harness.snapshot(MemorySnapshotDoc, conversationId, ctx);
    if (snap !== undefined && snap.refreshedAt !== 0 && snap.schema === MEMORY_SNAPSHOT_SCHEMA) return;
    await refreshMemorySnapshot(conversationId);
  }

  async function recallMemoryHint(
    conversationId: ConversationId,
    scope: RoundScope,
    recallOptions?: { mode?: "answer" | "ambient"; awaitWarm?: boolean; bypassCooldown?: boolean },
  ): Promise<string | undefined> {
    const merged = await readMergedMemory(conversationId);
    if (merged === undefined) return undefined;
    return recallDynamicMemoryHint(merged, scope, prompts.messages, {
      embedder: state.options.memoryEmbedder,
      cachePath: state.options.memoryVectorsPath ?? MEMORY_VECTORS_PATH,
      mode: recallOptions?.mode,
      awaitWarm: recallOptions?.awaitWarm,
      ...(recallOptions?.bypassCooldown ? {} : { cooldown: cooldownFor(conversationId) }),
    });
  }

  // 启动期预热：installHarness 已打开会话，早报恢复 / 定时提醒可绕过 group() 直接用旧会话
  const parts = { refreshMemorySnapshot, ensureMemorySnapshot, recallMemoryHint };
  try {
    for (const id of await warmMemoryMappings(state)) {
      try {
        await ensureMemorySnapshot(id);
      } catch (err) {
        console.warn("[鱼缸] 记忆快照启动补刷失败", err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.warn("[鱼缸] 记忆映射预热失败", err instanceof Error ? err.message : err);
  }
  return parts;
}
