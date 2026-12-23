/**
 * installGroup：群/私聊 → 会话（按人格隔离）的创建与复用（2026-11-05 从 harness.ts 拆出）。
 *
 * 映射键：默认人格 = 原键（存量零迁移）；人格 X = 原键#X。会话创建后同时登记
 * memoryKey（人格名）与原始 chatKey（人格名@chatKey 的私有层 key 由它现算），并刷新 /
 * 幂等初始化会话级头部记忆快照（MemorySnapshotDoc；写入异常只告警，不让 group() reject）。
 * 会话级工具面在建会话时静态落盘（双向隔离）：私聊剔除 5 个群聊专属工具（`{ remove: [...groupOnlyRegs] }`，只留共用 9 + config），
 * 群聊 / worker / 未知键经 sessionToolChangeFor 剔除私聊专属 config（`{ remove: [configReg] }`），模型零加载、不靠提示词。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { configure, type Conversation, type ConversationId, type Extension, type Harness } from "@earendil-works/pi-durable";
import { ChatsDoc, GroupProfileDoc } from "../store.ts";
import { renderTemplate } from "../prompt/index.ts";
import { memoryKeyOf } from "../memory/scope.ts";
import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { isMasterPrivateChat, isPrivateChatKey, normalizeMasters } from "../channel/address.ts";
import { hasAnyMasterConfigured } from "../tools/fs-shared.ts";
import { sessionToolChangeFor } from "../tools/catalog.ts";
import type { FishBase } from "./base.ts";
import { AGENT_MAX_TURNS, DEFAULT_PERSONA, resolveChatModel, type FishOptions, type GroupProfile, type ModelRef } from "./types.ts";
import type { ToolSurfaceParts } from "./tool-surface.ts";

export interface GroupParts {
  group(groupKey: string, profile?: GroupProfile, persona?: string): Promise<Conversation>;
  setConversationModel(
    conversationId: ConversationId,
    change: { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] | null },
  ): Promise<void>;
}

export function conversationModelCacheKey(
  model: ModelRef,
  thinkingLevel?: FishOptions["thinkingLevel"] | null,
): string {
  return `${model.provider}\0${model.modelId}\0${thinkingLevel ?? ""}`;
}

/** group() 对头部记忆快照的依赖（由 installMemorySnapshot 提供）。 */
export interface GroupMemorySnapshotDeps {
  refreshMemorySnapshot(conversationId: Conversation["id"]): Promise<void>;
  ensureMemorySnapshot(conversationId: Conversation["id"]): Promise<void>;
}

function safeName(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]+/g, "_");
}

export function installGroup(
  state: FishBase & { harness: Harness; personaExtensions: Map<string, Extension> } & GroupMemorySnapshotDeps
    & Pick<ToolSurfaceParts, "registered">,
): GroupParts {
  const { harness, options, prompts, ctx, groups, workspaceRoot, personaExtensions, registered } = state;
  const { refreshMemorySnapshot, ensureMemorySnapshot } = state;

  function group(groupKey: string, profile?: GroupProfile, persona: string = DEFAULT_PERSONA): Promise<Conversation> {
    let effective = persona;
    if (effective !== DEFAULT_PERSONA && !personaExtensions.has(effective)) {
      // 人格书被删后的悬空名：回退默认人格键，不建空人格会话
      console.warn(`[鱼缸] group(${groupKey}) 人格 ${effective} 未注册，回退默认`);
      effective = DEFAULT_PERSONA;
    }
    // 映射键：默认人格 = 原键（存量零迁移）；人格 X = 原键#X
    const key = effective === DEFAULT_PERSONA ? groupKey : `${groupKey}#${effective}`;
    let existing = groups.get(key);
    if (!existing) {
      let reusedConversation = false;
      existing = (async () => {
        // 先按持久化的映射找回来；找不到才建新的
        const snapshot = await harness.snapshot(ChatsDoc, ctx);
        const known = snapshot?.chats?.[key];
        if (typeof known === "number") {
          const reused = await harness.conversation(known, ctx);
          if (reused) {
            reusedConversation = true;
            return reused;
          }
        }
        const extension = effective === DEFAULT_PERSONA ? undefined : personaExtensions.get(effective);
        const cwd =
          (state.sandboxRoot ? chatSandboxRoot(state.sandboxRoot, groupKey) : undefined)
          ?? join(workspaceRoot, safeName(groupKey) + (extension ? `#${effective}` : ""));
        mkdirSync(cwd, { recursive: true });
        const initialModel = resolveChatModel(options, groupKey);
        const groupProfileText = profile
          ? renderTemplate(prompts.groupProfile, {
              groupId: profile.groupId,
              count: String(profile.count),
              master: profile.master,
              // 首次群档案 system prompt 只放群号/人数/QQ 号：群名、群主、昵称都是外部可变输入，
              // 实时消息里已有 昵称(QQ) 背景行；master 是本地配置，可信
              members: profile.members.map((m) => m.userId).join("\n") || "（拿不到名单）",
            })
          : undefined;
        const created = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            // 默认人格不传 extensions：跟 host 钉住的默认选择，存量会话行为不变
            agent: {
              // 该会话生效的主模型 / 思考档位（models.byGroup；未覆盖逐字段回落全局）
              ...initialModel,
              maxTurns: AGENT_MAX_TURNS,
              cwd,
              // 会话级工具面：主人私聊剔除群聊专属，好友私聊仅留 8 个基础/理解工具，群聊/未知键剔除 config
              tools: sessionToolChangeFor(
                registered,
                groupKey,
                hasAnyMasterConfigured({ master: options.master, masters: options.masters })
                  ? { isMasterPrivate: isMasterPrivateChat(normalizeMasters(options.masters ?? options.master), groupKey) }
                  : undefined,
              ),
              ...(extension ? { extensions: [extension] } : {}),
            },
          },
          ctx,
        );
        state.conversationModelCache?.set(
          String(created.id),
          conversationModelCacheKey(initialModel.model, initialModel.thinkingLevel ?? null),
        );
        await harness.commit(async (tx) => {
          const chats = await tx.doc(ChatsDoc);
          chats.chats[key] = created.id;
          if (groupProfileText !== undefined) {
            const profileDoc = await tx.doc(GroupProfileDoc, created.id);
            profileDoc.text = groupProfileText;
          }
        }, ctx);
        return created;
      })().then(async (conversation) => {
        // 创建与复用两条路径都在这里登记：key 是映射键（chatKey 或 chatKey#人格），
        // memoryKeyOf 提取人格名（无后缀 = 默认）——同一个人格的所有会话
        // （各群、私聊）都指向同一个公共 family member；原始 chatKey 另存一份，
        // 待审条目的来源会话与私有层 doc key（人格名@chatKey）都由它现算。
        // worker 会话（worker:*）与私聊会话（qq:private:*）不登记 memory key：
        // 后台作业不是聊天，私聊不参与长期记忆；memory section、recallMemoryHint 与
        // compactor 抽取均靠「无 key + isPrivateChatKey」多层 fail-closed 隔离。
        // chatKey 照常登记，scenes/private.md、用量记账与 handoff 换页不受影响。
        const isWorker = key.startsWith("worker:");
        if (!isWorker) {
          state.personaByConversation?.set(String(conversation.id), memoryKeyOf(key));
        }
        const participatesMemory = !isWorker && !isPrivateChatKey(groupKey);
        if (participatesMemory) {
          state.memoryKeyByConversation.set(String(conversation.id), memoryKeyOf(key));
        }
        state.chatKeyByConversation.set(String(conversation.id), groupKey);
        // 头部记忆快照：仅参与长期记忆的群会话初始化/刷新；私聊与 worker 不写快照。
        // 快照只是 system section 的缓存，写失败不该让 group() reject 丢掉本轮消息
        if (participatesMemory) {
          try {
            if (reusedConversation) await ensureMemorySnapshot(conversation.id);
            else await refreshMemorySnapshot(conversation.id);
          } catch (err) {
            console.warn("[鱼缸] 记忆快照初始化失败", err instanceof Error ? err.message : err);
          }
        }
        return conversation;
      });
      groups.set(key, existing);
      // 首次建会话失败不得永久缓存坏 Promise，清理后允许后续重试
      existing.catch(() => {
        if (groups.get(key) === existing) groups.delete(key);
      });
    }
    return existing;
  }

  async function setConversationModel(
    conversationId: ConversationId,
    change: { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] | null },
  ): Promise<void> {
    const idKey = String(conversationId);
    const nextKey = conversationModelCacheKey(change.model, change.thinkingLevel ?? null);
    if (state.conversationModelCache?.get(idKey) === nextKey) return;
    try {
      await harness.commit(async (tx) => {
        await configure(tx, conversationId, {
          model: change.model,
          thinkingLevel: change.thinkingLevel ?? null,
        });
      }, ctx);
      state.conversationModelCache?.set(idKey, nextKey);
    } catch (err) {
      state.conversationModelCache?.delete(idKey);
      throw err;
    }
  }

  return { group, setConversationModel };
}

