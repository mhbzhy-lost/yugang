/**
 * installStartupMigrations：启动时对存量会话做同一套 AgentDoc 对齐（不写 transcript）
 * （2026-11-05 从 harness.ts 拆出；2026-12-15 工具全面异步化后连带对齐工具面；
 * 2026-12-21 条件化：只有漂移的会话才 configure，全对齐的会话不写 AgentDoc）。
 *
 *  1. 映射键里的人格名已不在注册名单：打告警（人格书被删后的残留键选不到扩展）。
 *  2. 存量会话的 pi.agent 钉着启动时的 model 引用：换模型后旧引用查不到 provider，
 *     每轮直接 no_model；这里把 model 对齐回当前配置，不动 extensions/cwd。
 *  3. 存量会话的工具面钉着旧库形态（tools 全量 + tool_search 时代的 modelTools.add）：按 sessionToolChangeFor
 *     重新落盘（群聊 / worker / 未知键剔除 config，私聊剔除 5 个群聊专属工具）并清空 modelTools，全静态 eager 下旧库重启即对齐。
 *  4. 对齐按会话条件化：事务内先读 AgentDoc 草稿，与目标全字段精确一致（isAgentConfigAligned）就跳过 configure，
 *     每次启动不再对全部存量会话无差别重写；conversationModelCache 不论是否写入都按目标预热。
 */
import { AgentDoc, configure, type AgentChange, type AgentState, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { ChatsDoc } from "../store.ts";
import type { FishBase } from "./base.ts";
import type { ExtensionParts } from "./extensions.ts";
import { conversationModelCacheKey } from "./group.ts";
import { AGENT_MAX_TURNS, DEFAULT_PERSONA, resolveChatModel, type FishOptions, type ModelRef } from "./types.ts";
import type { ToolSurfaceParts } from "./tool-surface.ts";
import { isMasterPrivateChat, normalizeMasters } from "../channel/address.ts";
import { hasAnyMasterConfigured } from "../tools/fs-shared.ts";
import { sessionToolChangeFor } from "../tools/catalog.ts";

/** 启动对齐所管辖的 pi.agent 字段（extensions / cwd / instructions / compaction 不在迁移范围内，这里不读不比）。 */
export type AgentStateLike = Pick<AgentState, "model" | "thinkingLevel" | "maxTurns" | "tools" | "modelTools">;

/** 启动对齐写入 AgentDoc 的目标形态（modelTools 恒为清除，不在此列）。 */
export interface TargetAgentConfig {
  readonly model: ModelRef;
  /** `null` = 库中不得残留任何档位（字段必须不存在）；否则字面相等。 */
  readonly thinkingLevel: FishOptions["thinkingLevel"] | null;
  readonly maxTurns: number;
  /**
   * `null` = 不落 tools 字段（跟随 host 全量）；`{ remove }` = 剔除这些注册工具（落盘为名字集合）；
   * 数组 = 精确启用这些工具（落盘为有序名字数组）；`undefined` = 本次不约束。
   */
  readonly tools: AgentChange["tools"];
}

/**
 * 名字数组的比较形：仅排序、不去重（pi-durable `configure()` 对 `{ remove }` 按 `tools.remove.map((t) => t.name)` 原样落盘，
 * 不去重不排序）；比较时两侧同一口径，目标与库中的重复项数量不同即不一致。
 */
function sortedNames(names: readonly string[]): string[] {
  return [...names].sort();
}

/**
 * 纯判定：库中现有 AgentDoc 是否已与启动目标完全一致——一致 ⇔ 再 configure 一次也不会改变任何字段。
 *  - model：按 provider / modelId 判等（ModelRef 的全部字段）；
 *  - thinkingLevel：目标 null 要求字段不存在（库中残留 "high" 即漂移），否则字面相等；
 *  - maxTurns：缺失或不等都不一致；
 *  - tools：目标 null 要求字段不存在；目标 { remove } 要求库中恰为只含 remove 字符串数组的 `{ remove }` 且名字数组仅顺序无关地一致
 *    （库中为 null / { add } / 字符串 / 非字符串项 / 多余键 / 重复项数量不同均不一致，且一律安全返回 false 交 configure 自愈，绝不抛 TypeError）；
 *    目标数组要求库中同为数组且逐项同序；目标 undefined 不约束；
 *  - modelTools：目标恒为清除，库中残留任何非 undefined 值（string[] / { add } / { remove }）都不一致。
 */
export function isAgentConfigAligned(current: AgentStateLike | undefined, target: TargetAgentConfig): boolean {
  if (current === undefined) return false;
  const model = current.model;
  if (model === undefined || model.provider !== target.model.provider || model.modelId !== target.model.modelId) {
    return false;
  }
  if (target.thinkingLevel === null ? current.thinkingLevel !== undefined : current.thinkingLevel !== target.thinkingLevel) {
    return false;
  }
  if (current.maxTurns !== target.maxTurns) return false;
  if (current.modelTools !== undefined) return false;
  const tools = target.tools;
  if (tools === undefined) return true;
  const currentTools = current.tools;
  if (tools === null) return currentTools === undefined;
  if (Array.isArray(tools)) {
    return (
      Array.isArray(currentTools) &&
      currentTools.length === tools.length &&
      tools.every((tool, index) => currentTools[index] === tool.name)
    );
  }
  // 结构守卫：库中 tools 必须是「只含 remove 一个键、remove 为字符串数组」的对象，其它任何形态（null / { add } / 字符串 /
  // 非字符串项 / 多余键）都不是 configure 会写出的内容，安全判为不一致交 configure 自愈，绝不抛 TypeError
  if (!currentTools || typeof currentTools !== "object" || Array.isArray(currentTools)) return false;
  const rawRemove = (currentTools as { remove?: unknown }).remove;
  if (!Array.isArray(rawRemove) || Object.keys(currentTools).length !== 1 || !rawRemove.every((x): x is string => typeof x === "string")) {
    return false;
  }
  // 与 configure() 落盘同口径：不去重、仅排序（sessionToolChangeFor 的注册表来源本身无重复，去重只会掩盖目标与库中的差异）
  const expected = sortedNames(tools.remove.map((tool) => tool.name));
  const actual = sortedNames(rawRemove);
  return expected.length === actual.length && expected.every((name, index) => actual[index] === name);
}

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
  // 未覆盖的会话自然对齐全局；所有判等与 configure 仍合并在同一次事务提交。
  {
    const snapshot = await harness.snapshot(ChatsDoc, ctx);
    const keyById = new Map<ConversationId, string>();
    for (const [key, rawId] of Object.entries(snapshot?.chats ?? {})) {
      const id = Number(rawId);
      if (!Number.isFinite(id) || keyById.has(id as ConversationId)) continue;
      keyById.set(id as ConversationId, key);
    }
    const pending: Array<{ id: ConversationId; change: ReturnType<typeof resolveChatModel>; target: TargetAgentConfig }> = [];
    for (const [id, key] of keyById) {
      const conversation = await harness.conversation(id, ctx);
      if (!conversation) continue;
      const change = resolveChatModel(options, key);
      pending.push({
        id,
        change,
        target: {
          ...change,
          thinkingLevel: change.thinkingLevel ?? null,
          maxTurns: AGENT_MAX_TURNS,
          // 会话级工具面与建会话同口径（区分主人私聊 / 好友私聊 / 群聊）
          tools: sessionToolChangeFor(
            registered,
            key,
            hasAnyMasterConfigured({ master: options.master, masters: options.masters })
              ? { isMasterPrivate: isMasterPrivateChat(normalizeMasters(options.masters ?? options.master), key) }
              : undefined,
          ),
        },
      });
    }
    if (pending.length > 0) {
      await harness.commit(async (tx) => {
        for (const { id, target } of pending) {
          // 先读草稿判等：全字段已一致的会话跳过 configure，只有漂移（含旧库 modelTools.add 残留、
          // 旧 tools string[]、残留档位）才真正重写；modelTools 一律以 null 清除
          const current = await tx.doc(AgentDoc, id);
          if (isAgentConfigAligned(current, target)) continue;
          await configure(tx, id, { ...target, modelTools: null });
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
