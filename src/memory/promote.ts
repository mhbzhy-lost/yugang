/**
 * 私有记忆 → 公有记忆的晋升内核（纯函数，零 I/O、零 DB）。
 *
 * 拆分原则：这里只负责「从私有 state 抽出待晋升 patch」与「从私有 state 移除已晋升源」，
 * 事务（原子搬迁）与 AI 脱敏由 scripts/memory.ts 编排：
 *   1. extractPrivatePromotionPatch：把私有条目/画像转成 patch（保留原始 at，不带来源会话）；
 *   2. 调用方对 patch 走 publicizePatch（fail-closed）——纯画像同样必须过 AI 脱敏；
 *   3. 事务内 applyPatch 写入公有 doc 并 removePromotedSource 移除私有源。
 * 两步必须同事务：AI 改写后的文本与原文不同，mergeMemoryStates 的归一化去重认不出它们，
 * 不同事务就会在渲染层出现同一条事实的两份（一份原文私有、一份改写公有）。
 */
import type { MemoryPatch, MemoryState } from "./model.ts";
import { deleteMemoryEntryById, deletePersonProfile, personProfileIsEmpty } from "./query.ts";

/** 晋升目标：单条记忆条目（f-* / l-* / c-*）或整个人物画像。 */
export type PromoteSelector = { kind: "entry"; id: string } | { kind: "person"; subject: string };

export interface PrivatePromotion {
  /** 待送 AI 脱敏的 patch（保留原始 at；不含 fromChat 等来源信息）。 */
  patch: MemoryPatch;
  /** 人类可读的定位标签（纯 ASCII，进日志与回执）。 */
  label: string;
}

function factOf(state: MemoryState, id: string): { subject: string; patch: MemoryPatch } | undefined {
  for (const person of Object.values(state.people)) {
    const fact = person.facts.find((item) => item.id === id);
    if (!fact) continue;
    // 已失效的 fact 不晋升（它已不在渲染层，搬过去只会污染公共层）
    if (fact.invalidAt !== undefined) return undefined;
    return {
      subject: person.subject,
      patch: {
        people: [
          {
            subject: person.subject,
            facts: [
              {
                text: fact.text,
                source: fact.source,
                ...(fact.by !== undefined ? { by: fact.by } : {}),
                at: fact.at,
              },
            ],
          },
        ],
      },
    };
  }
  return undefined;
}

/**
 * 从私有 state 抽出待晋升 patch；目标不存在 / 已失效 / 画像为空时返回 undefined（幂等）。
 * 单条条目晋升只带该条目本身（不带人物资料字段，避免顺带把私人群昵称搬进公共层）。
 */
export function extractPrivatePromotionPatch(
  privateState: MemoryState,
  selector: PromoteSelector,
): PrivatePromotion | undefined {
  if (selector.kind === "person") {
    const person = privateState.people[selector.subject];
    if (!person || personProfileIsEmpty(privateState, selector.subject)) return undefined;
    const activeFacts = person.facts.filter((fact) => fact.invalidAt === undefined);
    // 全失效 facts 且无任何资料字段：不晋升为空壳公有画像（F-602c4e1add8e），私有历史原样保留
    const hasProfile =
      person.names.length > 0 ||
      (person.style !== undefined && person.style.length > 0) ||
      person.catchphrases.length > 0;
    if (activeFacts.length === 0 && !hasProfile) return undefined;
    const facts = activeFacts.map((fact) => ({
        text: fact.text,
        source: fact.source,
        ...(fact.by !== undefined ? { by: fact.by } : {}),
        at: fact.at,
      }));
    return {
      label: `person:${person.subject}`,
      patch: {
        people: [
          {
            subject: person.subject,
            ...(person.names.length > 0 ? { names: [...person.names] } : {}),
            ...(person.style !== undefined && person.style.length > 0 ? { style: person.style } : {}),
            ...(person.catchphrases.length > 0 ? { catchphrases: [...person.catchphrases] } : {}),
            facts,
          },
        ],
      },
    };
  }

  const id = selector.id;
  const fact = factOf(privateState, id);
  if (fact) return { label: id, patch: fact.patch };

  const lore = privateState.lore.find((item) => item.id === id);
  if (lore) {
    return {
      label: id,
      patch: { lore: [{ keys: [...lore.keys], text: lore.text, kind: lore.kind, at: lore.at }] },
    };
  }
  const card = privateState.cards.find((item) => item.id === id);
  if (card) {
    return {
      label: id,
      patch: {
        cards: [
          {
            text: card.text,
            importance: card.importance,
            keys: [...card.keys],
            subjects: [...card.subjects],
            at: card.at,
          },
        ],
      },
    };
  }
  return undefined;
}

/**
 * 晋升写入成功后从私有 state 移除已晋升源（必须与公有写入同事务）：条目按 id 真删，
 * 画像整人真删；条目删除后若所在画像被删空则连人一起清掉。命中返回 true，未命中返回 false。
 */
export function removePromotedSource(privateState: MemoryState, selector: PromoteSelector): boolean {
  if (selector.kind === "person") return deletePersonProfile(privateState, selector.subject);

  const subject = subjectOfEntry(privateState, selector.id);
  if (!deleteMemoryEntryById(privateState, selector.id)) return false;
  if (subject !== undefined && personProfileIsEmpty(privateState, subject)) {
    deletePersonProfile(privateState, subject);
  }
  return true;
}

function subjectOfEntry(state: MemoryState, id: string): string | undefined {
  for (const person of Object.values(state.people)) {
    if (person.facts.some((fact) => fact.id === id)) return person.subject;
  }
  return undefined;
}
