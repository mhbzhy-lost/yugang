/**
 * installCompactor：上下文压缩 + 记忆抽取/去重/自动更新的接线（2026-11-05 从 harness.ts 拆出）。
 *
 * 压缩器本身在 src/compact.ts；这里负责把模型、prompt、harness、公共/私有记忆
 * doc 的读写口接上（2026-12-28 起）：
 *   - 人格私有库（MemoryPrivateDoc）：autoPrivate 与全部纯新 ADD / 回退项默认直入，
 *     经事务内 TOCTOU 重验后原子落库，落库即算向量（fail-open）；
 *   - 公有层（MemoryDoc）：绝不自动改写文本，只推进 lastExtractAt；含新文本的公共更新
 *     一律转入 MemoryPendingDoc 待人工批准；
 *   - 无私有层（无来源会话键）时 fail closed：全部退回待审。
 * 没有 options.compact 时返回 undefined（不压）。
 */
import type { Harness } from "@earendil-works/pi-durable";
import { createCompactor, MemoryExtractError, type Compactor } from "../compact.ts";
import { DEFAULT_COMPACT_MAX_TOKENS } from "../fish-config.ts";
import { buildCandidateChain, runWithModelFallback } from "../model/fallback.ts";
import {
  aggregatePendingItems,
  applyPatch,
  emptyMemory,
  isPatchEmpty,
  mergeMemoryStates,
  newPendingId,
  reconcileExtractedPatch,
  renderKnownMemoryForExtract,
  replacePendingItem,
  splitPendingPatch,
  MEMORY_PENDING_CAP,
  type ExtractSignals,
  type MemoryLore,
  type MemoryPatch,
  type MemoryState,
} from "../memory/index.ts";
import { privateMemoryKeyOf } from "../memory/scope.ts";
import { readOrWarmMemoryVectors } from "../memory/vectors.ts";
import { isPrivateChatKey } from "../channel/address.ts";
import { MEMORY_VECTORS_PATH } from "../paths.ts";
import { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc } from "../store.ts";
import type { FishBase } from "./base.ts";
import type { MemorySnapshotParts } from "./memory-snapshot.ts";

/** 把 applyPatch 返回的新状态逐字段写回 durable draft（applyPatch 不原地改入参）。 */
function writeMemoryDraft(draft: MemoryState, next: MemoryState): void {
  draft.people = next.people;
  draft.lore = next.lore;
  draft.cards = next.cards;
  delete (draft as { feedback?: unknown }).feedback;
}

/** 拼接多个 patch 的全部通道（含 supersede / loreUpdates / expire），纯函数：落库分流与单测共用。 */
function concatMemoryPatches(patches: readonly MemoryPatch[]): MemoryPatch {
  const people: NonNullable<MemoryPatch["people"]> = [];
  const lore: NonNullable<MemoryPatch["lore"]> = [];
  const loreUpdates: NonNullable<MemoryPatch["loreUpdates"]> = [];
  const cards: NonNullable<MemoryPatch["cards"]> = [];
  const supersede: NonNullable<MemoryPatch["supersede"]> = [];
  const expire: NonNullable<MemoryPatch["expire"]> = [];
  for (const p of patches) {
    if (p.people?.length) people.push(...p.people);
    if (p.lore?.length) lore.push(...p.lore);
    if (p.loreUpdates?.length) loreUpdates.push(...p.loreUpdates);
    if (p.cards?.length) cards.push(...p.cards);
    if (p.supersede?.length) supersede.push(...p.supersede);
    if (p.expire?.length) expire.push(...p.expire);
  }
  return {
    ...(people.length > 0 ? { people } : {}),
    ...(lore.length > 0 ? { lore } : {}),
    ...(loreUpdates.length > 0 ? { loreUpdates } : {}),
    ...(cards.length > 0 ? { cards } : {}),
    ...(supersede.length > 0 ? { supersede } : {}),
    ...(expire.length > 0 ? { expire } : {}),
  };
}

/** 换页抽取的落库分流结果：私有直入 patch 与转待审 patch（互不重叠）。 */
export interface MemoryWriteTargets {
  /** 原子写入人格私有库的 patch；无私有层时恒为空对象。 */
  privatePatch: MemoryPatch;
  /** 转入待审库的 patch（公有层更新 / 无私有层时的全部内容）。 */
  pendingPatch: MemoryPatch;
}

/**
 * 落库分流纯函数（2026-12-28）：
 *   - 有私有层：autoPrivate（事务内重验后）+ pendingAdd + TOCTOU 回退项 + 待审替换失败项
 *     全部直入私有库；autoPublic 整体转待审（公有层绝不自动改写文本）。
 *   - 无私有层：fail closed，全部转待审，私有 patch 为空。
 */
export function splitMemoryWriteTargets(input: {
  autoPrivate: MemoryPatch;
  autoPublic: MemoryPatch;
  pendingAdd: MemoryPatch;
  fallbackAdds?: readonly MemoryPatch[];
  pendingFallback?: readonly MemoryPatch[];
  hasPrivate: boolean;
}): MemoryWriteTargets {
  const extras = [...(input.fallbackAdds ?? []), ...(input.pendingFallback ?? [])];
  if (input.hasPrivate) {
    return {
      privatePatch: concatMemoryPatches([input.autoPrivate, input.pendingAdd, ...extras]),
      pendingPatch: concatMemoryPatches([input.autoPublic]),
    };
  }
  return {
    privatePatch: {},
    pendingPatch: concatMemoryPatches([input.autoPrivate, input.autoPublic, input.pendingAdd, ...extras]),
  };
}

/**
 * 事务内 TOCTOU 重验：校验 autoPatch 中 supersede / loreUpdates / expire 目标在最新 state 中仍有效。
 * 目标已失效或被删的更新不直写正式库（防止已删记忆复活），剥离绑定后退回 fallbackAdds 进待审。
 * snapshots 是换页前公共 / 私有层的只读快照，仅供退回待审的 lore 沿用原分类。
 */
function filterValidAutoPatch(
  state: MemoryState,
  patch: MemoryPatch,
  snapshots: readonly MemoryState[],
): { valid: MemoryPatch; fallbackAdds: MemoryPatch[] } {
  const fallbackAdds: MemoryPatch[] = [];
  const validSupersedeIds = new Set<string>();
  const validSupersede: NonNullable<MemoryPatch["supersede"]> = [];

  for (const note of patch.supersede ?? []) {
    const person = state.people[note.subject];
    const keptIds = note.ids.filter((id) => person?.facts.some((f) => f.id === id && f.invalidAt === undefined));
    if (keptIds.length > 0) {
      validSupersede.push({ subject: note.subject, ids: keptIds });
      for (const id of keptIds) validSupersedeIds.add(id);
    }
  }

  const validPeople: NonNullable<MemoryPatch["people"]> = [];
  for (const person of patch.people ?? []) {
    const keptFacts: NonNullable<typeof person.facts> = [];
    const fallbackFacts: NonNullable<typeof person.facts> = [];
    for (const fact of person.facts ?? []) {
      if (fact.supersedes && validSupersedeIds.has(fact.supersedes)) {
        keptFacts.push(fact);
      } else {
        const { supersedes: _drop, ...plain } = fact;
        fallbackFacts.push(plain);
      }
    }
    if (keptFacts.length > 0) validPeople.push({ subject: person.subject, facts: keptFacts });
    if (fallbackFacts.length > 0) fallbackAdds.push({ people: [{ subject: person.subject, facts: fallbackFacts }] });
  }

  const validLoreUpdates: NonNullable<MemoryPatch["loreUpdates"]> = [];
  for (const upd of patch.loreUpdates ?? []) {
    if (state.lore.some((item) => item.id === upd.id)) {
      validLoreUpdates.push(upd);
    } else {
      // 目标 lore 已不在最新 state：退回待审当纯新 ADD，分类沿用快照里原 lore 的 kind（F-e2726c758ebb），
      // 查不到才回退 "word"——不得把 meme / rule 改写成 word
      fallbackAdds.push({ lore: [{ keys: upd.keys, text: upd.text, kind: originalLoreKind(snapshots, upd.id) }] });
    }
  }

  const validExpire = (patch.expire ?? []).filter((exp) =>
    state.people[exp.subject]?.facts.some((f) => f.id === exp.id && f.invalidAt === undefined),
  );

  const valid: MemoryPatch = {
    ...(validPeople.length > 0 ? { people: validPeople } : {}),
    ...(validLoreUpdates.length > 0 ? { loreUpdates: validLoreUpdates } : {}),
    ...(validSupersede.length > 0 ? { supersede: validSupersede } : {}),
    ...(validExpire.length > 0 ? { expire: validExpire } : {}),
  };
  return { valid, fallbackAdds };
}

/** TOCTOU 退回待审的 lore 分类：按顺序在换页前快照里找原 lore 的 kind，都没有才回退 "word"。 */
function originalLoreKind(snapshots: readonly MemoryState[], id: string): MemoryLore["kind"] {
  for (const snapshot of snapshots) {
    const kind = snapshot.lore.find((item) => item.id === id)?.kind;
    if (kind !== undefined) return kind;
  }
  return "word";
}

/** 按最终进待审的 pendingAdd 重算 signals（只数已知人物命中，不虚报已自动消化的 conflict）。 */
function recomputePendingSignals(patch: MemoryPatch, knownPeople: ReadonlySet<string>): ExtractSignals {
  let people = 0;
  for (const person of patch.people ?? []) {
    if (!knownPeople.has(person.subject)) continue;
    const count = (person.facts?.length ?? 0) + ((person.names?.length ?? 0) > 0 || person.style || (person.catchphrases?.length ?? 0) > 0 ? 1 : 0);
    people += count;
  }
  for (const card of patch.cards ?? []) {
    if (card.subjects.some((s) => knownPeople.has(s))) people += 1;
  }
  return { people, conflict: 0, expired: 0 };
}

export function installCompactor(
  state: FishBase & { harness: Harness } & Pick<MemorySnapshotParts, "refreshMemorySnapshot">,
): { compactor: Compactor | undefined } {
  const { options, models, prompts, harness, ctx, now } = state;
  if (!options.compact) return { compactor: undefined };

  const extractModelRef = options.compact.memoryModel ?? options.compact.model ?? options.model;
  // 按会话换页 / 抽取用的模型解析（models.byGroup）：options.compact 的窄化进不了下面的闭包，先在这里取好
  const modelOfChat = options.compact.modelOf;
  const fallbacksOfChat = options.compact.fallbacksOf;
  const circuit = options.modelCircuit;

  const completeWith =
    (ref: { provider: string; modelId: string }, fallbacks: readonly { provider: string; modelId: string }[] = []) =>
    async (prompt: string, signal?: AbortSignal): Promise<string> => {
      const candidates = buildCandidateChain(ref, fallbacks);
      const { value } = await runWithModelFallback(
        { role: "main", candidates, circuit, signal, label: "memory-reconcile" },
        async (candidate) => {
          const model = models.getModel(candidate.provider, candidate.modelId);
          if (!model) throw new Error(`找不到记忆模型：${candidate.provider}/${candidate.modelId}`);
          const stream = models.streamSimple(model, { messages: [{ role: "user", content: prompt }] }, { signal });
          const message = await stream.result();
          if (message.stopReason === "error" || message.stopReason === "aborted") {
            const detail = message.errorMessage ? `: ${message.errorMessage}` : "";
            const err = new Error(`memory_model_${message.stopReason}${detail}`);
            if (message.stopReason === "aborted") err.name = "AbortError";
            throw err;
          }
          return message.content
            .filter((block): block is { type: "text"; text: string } => block.type === "text")
            .map((block) => block.text)
            .join("\n");
        },
      );
      return value;
    };
  const compactor = createCompactor({
    prompts,
    selfOf: options.selfOf,
    maxTokens: options.compact.maxTokens ?? DEFAULT_COMPACT_MAX_TOKENS,
    ...(options.compact.limits ? { limits: options.compact.limits } : {}),
    onError: (error) => {
      if (error instanceof MemoryExtractError) console.error("[鱼缸] 记忆抽取失败", error.message);
      else console.error("[鱼缸] 换页失败", error instanceof Error ? error.message : error);
    },
    // 换页成功后刷新会话级头部记忆快照（compact.ts 负责双层容错）
    onAfterReset: (conversationId) => state.refreshMemorySnapshot(conversationId),
    // 记忆抽取模型（换页本身零 LLM，不再需要摘要模型）
    extract: {
      models,
      model: extractModelRef,
      prompts,
      // 按会话抽取用该会话的主模型（models.byGroup）；未覆盖回落上面的全局记忆模型
      ...(modelOfChat ? { modelOf: modelOfChat } : {}),
      ...(fallbacksOfChat ? { fallbacksOf: fallbacksOfChat } : {}),
      ...(circuit ? { circuit } : {}),
    },
    memoryKeyOf: (conversationId) => {
      const convKey = String(conversationId);
      const chatKey = state.chatKeyByConversation.get(convKey);
      if (chatKey !== undefined && isPrivateChatKey(chatKey)) return undefined;
      return state.memoryKeyByConversation.get(convKey);
    },
    // 已知记忆：公共 doc + 当前会话私有 doc 合并渲染，在场主体优先并含 lore/cards
    knownMemory: async (memoryKey, conversationId, activeSubjects) => {
      const originChatKey = state.chatKeyByConversation.get(String(conversationId));
      const privKey = originChatKey ? privateMemoryKeyOf(memoryKey, originChatKey) : undefined;
      const pubSnap = await harness.snapshot(MemoryDoc, memoryKey, ctx);
      const privSnap = privKey !== undefined ? await harness.snapshot(MemoryPrivateDoc, privKey, ctx) : undefined;
      const merged = mergeMemoryStates(pubSnap, privSnap);
      return renderKnownMemoryForExtract(merged, activeSubjects);
    },
    // 抽取落库：私有层默认直入、公有层一律转待审（见文件头）
    savePendingMemories: async (memoryKey, outcome, conversationId) => {
      const originChatKey = (state.chatKeyByConversation.get(String(conversationId)) ?? "").trim();
      if (isPrivateChatKey(originChatKey)) return;
      const hasPrivate = originChatKey.length > 0;
      const privKey = hasPrivate ? privateMemoryKeyOf(memoryKey, originChatKey) : undefined;

      // 空提取早退：仅推进 lastExtractAt
      if (outcome.status === "empty" || isPatchEmpty(outcome.patch)) {
        await harness.commit(async (tx) => {
          const doc = await tx.doc(MemoryDoc, memoryKey, memoryKey);
          doc.lastExtractAt = now();
        }, ctx);
        return;
      }

      // 1. 事务外快照 + 去重与矛盾四分类裁判
      const pubSnap = (await harness.snapshot(MemoryDoc, memoryKey, ctx)) ?? emptyMemory();
      const privSnap = privKey !== undefined ? ((await harness.snapshot(MemoryPrivateDoc, privKey, ctx)) ?? emptyMemory()) : emptyMemory();
      const pendingSnap = await harness.snapshot(MemoryPendingDoc, memoryKey, ctx);

      const plan = await reconcileExtractedPatch(
        outcome.patch,
        {
          publicState: pubSnap,
          privateState: privSnap,
          pendingEntries: pendingSnap?.entries ?? [],
          originChatKey,
        },
        {
          embedder: options.memoryEmbedder,
          template: prompts.memoryReconcile,
          // 去重与撞车裁判跟着来源会话走：按该会话的主模型（models.byGroup）裁判，未覆盖回落全局记忆模型
          complete: completeWith(modelOfChat?.(conversationId) ?? extractModelRef, fallbacksOfChat?.(conversationId) ?? []),
        },
      );

      // 2. 单事务原子落库 + TOCTOU 重验
      let addedItems = 0;
      let replacedItems = 0;
      await harness.commit(async (tx) => {
        const extractedAt = now();
        const fallbackAdds: MemoryPatch[] = [];
        const pendingFallback: MemoryPatch[] = [];

        // 2a. 待审原地替换（先算：替换失败的候选随后并入私有直入 patch）
        const pendingDoc = await tx.doc(MemoryPendingDoc, memoryKey, memoryKey);
        for (const repl of plan.pendingReplacements) {
          if (replacePendingItem(pendingDoc, repl)) {
            replacedItems += 1;
          } else {
            pendingFallback.push(repl.patch);
          }
        }

        // 2b. 私有层 TOCTOU 重验
        const privDoc = privKey !== undefined ? await tx.doc(MemoryPrivateDoc, privKey, privKey) : undefined;
        let validAutoPrivate: MemoryPatch = {};
        if (privDoc !== undefined && !isPatchEmpty(plan.autoPrivate)) {
          const checked = filterValidAutoPatch(privDoc, plan.autoPrivate, [privSnap, pubSnap]);
          fallbackAdds.push(...checked.fallbackAdds);
          validAutoPrivate = checked.valid;
        }

        // 2c. 分流：有私有层则私有直入、公有全转待审；无私有层 fail closed 全转待审
        const targets = splitMemoryWriteTargets({
          autoPrivate: validAutoPrivate,
          autoPublic: plan.autoPublic,
          pendingAdd: plan.pendingAdd,
          fallbackAdds,
          pendingFallback,
          hasPrivate: privDoc !== undefined,
        });

        // 2d. 私有层原子直入
        if (privDoc !== undefined && !isPatchEmpty(targets.privatePatch)) {
          writeMemoryDraft(privDoc, applyPatch(privDoc, targets.privatePatch, extractedAt, originChatKey));
        }

        // 2e. 公共层：绝不自动改写文本，只推进 lastExtractAt
        const pubDoc = await tx.doc(MemoryDoc, memoryKey, memoryKey);
        pubDoc.lastExtractAt = extractedAt;

        // 2f. 待审入队（公有层更新 / 无私有层时的全部内容）
        if (!isPatchEmpty(targets.pendingPatch)) {
          const knownPeople = new Set<string>([
            ...Object.keys(pubDoc.people),
            ...Object.keys(privSnap.people),
          ]);
          const signals = recomputePendingSignals(targets.pendingPatch, knownPeople);
          const id = newPendingId();
          const items = splitPendingPatch(id, targets.pendingPatch);
          if (items.length > 0) {
            addedItems = items.length;
            pendingDoc.entries.push({
              id,
              patch: aggregatePendingItems(items),
              items,
              originChatKey,
              at: extractedAt,
              ...(signals.people > 0 ? { signals } : {}),
            });
            while (pendingDoc.entries.length > MEMORY_PENDING_CAP) {
              const evicted = pendingDoc.entries.shift();
              if (evicted !== undefined) console.log(`[鱼缸] 记忆待审淘汰 ${evicted.id} ${memoryKey}`);
            }
          }
        }
      }, ctx);

      // 3. 入库即算向量：私有库有 lore / cards 且宿主给了 embedder 时立即同步补算
      //    （fail-open：失败只告警，绝不抛错、绝不回滚已提交的 DB 事务）
      const embedder = options.memoryEmbedder;
      if (privKey !== undefined && embedder !== undefined) {
        try {
          // durable 的 doc token 在 strict 下是 JsonObject 宽类型，这里收口成具体状态类型
          const snapHarness = harness as unknown as {
            snapshot(token: unknown, key: unknown, context: unknown): Promise<unknown>;
          };
          const savedPriv = (await snapHarness.snapshot(MemoryPrivateDoc, privKey, ctx)) as MemoryState | undefined;
          if (savedPriv !== undefined && (savedPriv.lore.length > 0 || savedPriv.cards.length > 0)) {
            await readOrWarmMemoryVectors({
              cachePath: options.memoryVectorsPath ?? MEMORY_VECTORS_PATH,
              state: savedPriv,
              embedder,
              awaitWarm: true,
            });
          }
        } catch (error) {
          console.warn("[鱼缸] 记忆向量预热失败（fail-open，不影响落库）", error instanceof Error ? error.message : error);
        }
      }

      console.log(
        `[鱼缸] 记忆落库 私有直入${privKey !== undefined ? "是" : "否"} 新增待审${addedItems} 去重${plan.stats.deduped} 自动更新${plan.stats.autoUpdated} 自动淘汰${plan.stats.autoExpired} 原地更新${replacedItems}`,
      );
    },
  });

  return { compactor };
}
