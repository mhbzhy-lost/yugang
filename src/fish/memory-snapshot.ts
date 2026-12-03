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
import { mergeMemoryStates, renderDynamicMemoryHint, renderStableMemorySection, type MemoryState } from "../memory/index.ts";
import { privateMemoryKeyOf } from "../memory/scope.ts";
import { MemoryDoc, MemoryPrivateDoc, MemorySnapshotDoc } from "../store.ts";
import type { FishBase } from "./base.ts";

export interface MemorySnapshotParts {
  /** 重算稳定块并写入快照（建会话 / compact 换页后）。无 memoryKey 时直接返回。 */
  refreshMemorySnapshot(conversationId: ConversationId): Promise<void>;
  /** 仅当快照不存在或 refreshedAt === 0（存量会话升级）时刷新一次；已初始化的绝不覆盖。 */
  ensureMemorySnapshot(conversationId: ConversationId): Promise<void>;
  /** 轮内动态召回（[记忆参考]）：纯只读，不写任何 doc。 */
  recallMemoryHint(conversationId: ConversationId, scope: RoundScope): Promise<string | undefined>;
}

export function installMemorySnapshot(
  state: FishBase & { harness: Harness },
): MemorySnapshotParts {
  const { harness, prompts, ctx, now } = state;

  /** 公共层 + 本会话私有层合并（私有层绝不进非来源会话）。无 memoryKey 返回 undefined。 */
  async function readMergedMemory(conversationId: ConversationId): Promise<MemoryState | undefined> {
    const memoryKey = state.memoryKeyByConversation.get(String(conversationId));
    if (!memoryKey) return undefined;
    const chatKey = state.chatKeyByConversation.get(String(conversationId));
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
    if (!state.memoryKeyByConversation.has(String(conversationId))) return;
    const merged = await readMergedMemory(conversationId);
    const text = merged === undefined ? "" : (renderStableMemorySection(merged, prompts.messages) ?? "");
    await harness.commit(async (tx) => {
      const snap = await tx.doc(MemorySnapshotDoc, conversationId);
      snap.text = text;
      snap.refreshedAt = now();
    }, ctx);
  }

  async function ensureMemorySnapshot(conversationId: ConversationId): Promise<void> {
    const snap = await harness.snapshot(MemorySnapshotDoc, conversationId, ctx);
    if (snap !== undefined && snap.refreshedAt !== 0) return;
    await refreshMemorySnapshot(conversationId);
  }

  async function recallMemoryHint(conversationId: ConversationId, scope: RoundScope): Promise<string | undefined> {
    const merged = await readMergedMemory(conversationId);
    if (merged === undefined) return undefined;
    return renderDynamicMemoryHint(merged, scope, prompts.messages);
  }

  return { refreshMemorySnapshot, ensureMemorySnapshot, recallMemoryHint };
}
