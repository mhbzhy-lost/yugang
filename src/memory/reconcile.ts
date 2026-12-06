/**
 * 抽取后去重与矛盾更新裁判管线：
 *   1. 精确分流直接 SUPERSEDE（按 fact.supersedes 绑定）与 EXPIRE 到对应层（autoPrivate / autoPublic）；
 *   2. 零误杀字面精确去重（仅拦截归一化完全相同的重复，绝不误杀语义矛盾更新）；
 *   3. 按 (type, subject) 剪枝的向量撞车召回（cos >= 0.72 取 Top-2；lore 另加归一化 key 重叠必召回）；
 *   4. 单次轻量 LLM 四分类裁判（DUPLICATE / UPDATE / SUPPLEMENT / DISTINCT），严格 fail-open；
 *   5. 机械校对决策、过滤注入/隐私、剔除空 MemoryPatchPerson，输出四路落库计划。
 */
import type { EmbeddingClient } from "../slang/embed.ts";
import { renderTemplate } from "../prompt/index.ts";
import {
  FACT_TEXT_CHARS,
  MEMORY_CAPS,
  loreSignature,
  normalizeText,
  type FactSource,
  type LoreUpdateOp,
  type MemoryPatch,
  type MemoryPatchPerson,
  type MemoryState,
} from "./model.ts";
import {
  fingerprintPatch,
  pendingItems,
  type PendingMemoryEntry,
} from "./pending.ts";
import {
  MEMORY_FACT_INJECTION_RES,
  MEMORY_INJECTION_RES,
  sanitizeMemoryText,
} from "./publicize.ts";
import { cosineDot } from "./vectors.ts";

export const MEMORY_RECONCILE_SIMILARITY = 0.72;
const RECONCILE_EMBED_TIMEOUT_MS = 15_000;
const RECONCILE_JUDGE_TIMEOUT_MS = 60_000;
const MAX_TARGETS_PER_CANDIDATE = 2;

export interface PendingItemReplacement {
  entryId: string;
  itemId: string;
  expectedFingerprint: string;
  patch: MemoryPatch;
}

export interface ReconcilePool {
  publicState: MemoryState;
  privateState: MemoryState;
  pendingEntries: readonly PendingMemoryEntry[];
  originChatKey: string;
}

export interface ReconcileDeps {
  embedder?: EmbeddingClient;
  template: string;
  complete: (prompt: string, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}

export interface ReconcileStats {
  deduped: number;
  autoUpdated: number;
  autoExpired: number;
  pendingReplaced: number;
  keptAdd: number;
}

export interface ReconcilePlan {
  pendingAdd: MemoryPatch;
  pendingReplacements: PendingItemReplacement[];
  autoPrivate: MemoryPatch;
  autoPublic: MemoryPatch;
  stats: ReconcileStats;
}

type Layer = "private" | "public" | "pending";

interface FactTarget {
  id: string;
  layer: Layer;
  subject: string;
  text: string;
  entryId?: string;
  expectedFingerprint?: string;
}

interface LoreTarget {
  id: string;
  layer: Layer;
  keys: string[];
  text: string;
  kind: "word" | "meme" | "rule";
  entryId?: string;
  expectedFingerprint?: string;
}

interface CardTarget {
  id: string;
  layer: Layer;
  keys: string[];
  text: string;
  entryId?: string;
  expectedFingerprint?: string;
}

type CandidateItem =
  | { kind: "fact"; subject: string; fact: { text: string; source: FactSource; by?: string } }
  | { kind: "lore"; lore: { keys: string[]; text: string; kind: "word" | "meme" | "rule" } }
  | { kind: "card"; card: { text: string; importance: number; keys: string[]; subjects: string[] } };

interface CollisionPair {
  pairId: string;
  candidate: CandidateItem;
  targets: (FactTarget | LoreTarget | CardTarget)[];
}

interface PatchAccumulator {
  people: Map<string, MemoryPatchPerson>;
  lore: NonNullable<MemoryPatch["lore"]>;
  loreUpdates: LoreUpdateOp[];
  cards: NonNullable<MemoryPatch["cards"]>;
  supersede: Map<string, Set<string>>;
  expire: NonNullable<MemoryPatch["expire"]>;
}

function createAcc(): PatchAccumulator {
  return {
    people: new Map(),
    lore: [],
    loreUpdates: [],
    cards: [],
    supersede: new Map(),
    expire: [],
  };
}

function accPerson(acc: PatchAccumulator, subject: string): MemoryPatchPerson {
  let person = acc.people.get(subject);
  if (!person) {
    person = { subject };
    acc.people.set(subject, person);
  }
  return person;
}

function addFactToAcc(
  acc: PatchAccumulator,
  subject: string,
  fact: { text: string; source: FactSource; by?: string; supersedes?: string },
): void {
  const person = accPerson(acc, subject);
  person.facts = [...(person.facts ?? []), fact];
}

function addSupersedeToAcc(acc: PatchAccumulator, subject: string, factId: string): void {
  let ids = acc.supersede.get(subject);
  if (!ids) {
    ids = new Set();
    acc.supersede.set(subject, ids);
  }
  ids.add(factId);
}

function finalizeAcc(acc: PatchAccumulator): MemoryPatch {
  const people: MemoryPatchPerson[] = [];
  for (const person of acc.people.values()) {
    const hasContent =
      (person.names?.length ?? 0) > 0 ||
      (person.facts?.length ?? 0) > 0 ||
      (typeof person.style === "string" && person.style.length > 0) ||
      (person.catchphrases?.length ?? 0) > 0;
    if (hasContent) people.push(person);
  }
  const supersede: NonNullable<MemoryPatch["supersede"]> = [];
  for (const [subject, ids] of acc.supersede.entries()) {
    if (ids.size > 0) supersede.push({ subject, ids: [...ids] });
  }
  return {
    ...(people.length > 0 ? { people } : {}),
    ...(acc.lore.length > 0 ? { lore: acc.lore } : {}),
    ...(acc.loreUpdates.length > 0 ? { loreUpdates: acc.loreUpdates } : {}),
    ...(acc.cards.length > 0 ? { cards: acc.cards } : {}),
    ...(supersede.length > 0 ? { supersede } : {}),
    ...(acc.expire.length > 0 ? { expire: acc.expire } : {}),
  };
}

function findFactLayer(
  subject: string,
  factId: string,
  pool: ReconcilePool,
  hasPrivate: boolean,
): "private" | "public" | undefined {
  if (hasPrivate) {
    const priv = pool.privateState.people[subject];
    if (priv?.facts.some((f) => f.id === factId && f.invalidAt === undefined)) return "private";
  }
  const pub = pool.publicState.people[subject];
  if (pub?.facts.some((f) => f.id === factId && f.invalidAt === undefined)) return "public";
  return undefined;
}

function combineSignal(external: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function buildPools(pool: ReconcilePool, hasPrivate: boolean): {
  factsBySubject: Map<string, FactTarget[]>;
  loreTargets: LoreTarget[];
  cardTargets: CardTarget[];
  knownNamesBySubject: Map<string, Set<string>>;
  knownStyleBySubject: Map<string, Set<string>>;
  knownCatchphrasesBySubject: Map<string, Set<string>>;
} {
  const factsBySubject = new Map<string, FactTarget[]>();
  const loreTargets: LoreTarget[] = [];
  const cardTargets: CardTarget[] = [];
  const knownNamesBySubject = new Map<string, Set<string>>();
  const knownStyleBySubject = new Map<string, Set<string>>();
  const knownCatchphrasesBySubject = new Map<string, Set<string>>();

  const addFactTarget = (t: FactTarget): void => {
    const list = factsBySubject.get(t.subject) ?? [];
    list.push(t);
    factsBySubject.set(t.subject, list);
  };
  const addSet = (map: Map<string, Set<string>>, subject: string, value: string): void => {
    const norm = normalizeText(value);
    if (!norm) return;
    let set = map.get(subject);
    if (!set) {
      set = new Set();
      map.set(subject, set);
    }
    set.add(norm);
  };

  const ingestState = (state: MemoryState, layer: "private" | "public"): void => {
    for (const person of Object.values(state.people)) {
      for (const name of person.names) addSet(knownNamesBySubject, person.subject, name);
      if (person.style) addSet(knownStyleBySubject, person.subject, person.style);
      for (const phrase of person.catchphrases) addSet(knownCatchphrasesBySubject, person.subject, phrase);
      for (const fact of person.facts) {
        if (fact.invalidAt !== undefined) continue;
        addFactTarget({ id: fact.id, layer, subject: person.subject, text: fact.text });
      }
    }
    for (const item of state.lore) {
      loreTargets.push({ id: item.id, layer, keys: item.keys, text: item.text, kind: item.kind });
    }
    for (const card of state.cards) {
      cardTargets.push({ id: card.id, layer, keys: card.keys, text: card.text });
    }
  };

  if (hasPrivate) ingestState(pool.privateState, "private");
  ingestState(pool.publicState, "public");

  // 同群普通 ADD 待审项（排除 /评、带 supersede/expire 的历史项；originChatKey 为空时不参与匹配）
  if (hasPrivate) {
    for (const entry of pool.pendingEntries) {
      if (entry.originChatKey !== pool.originChatKey) continue;
      if (entry.feedback !== undefined) continue;
      for (const item of pendingItems(entry)) {
        const p = item.patch;
        if ((p.supersede?.length ?? 0) > 0 || (p.expire?.length ?? 0) > 0 || (p.feedback?.length ?? 0) > 0) continue;
        const fp = fingerprintPatch(p);
        for (const person of p.people ?? []) {
          for (const name of person.names ?? []) addSet(knownNamesBySubject, person.subject, name);
          if (person.style) addSet(knownStyleBySubject, person.subject, person.style);
          for (const phrase of person.catchphrases ?? []) addSet(knownCatchphrasesBySubject, person.subject, phrase);
          for (const fact of person.facts ?? []) {
            addFactTarget({
              id: item.id,
              layer: "pending",
              subject: person.subject,
              text: fact.text,
              entryId: entry.id,
              expectedFingerprint: fp,
            });
          }
        }
        for (const lore of p.lore ?? []) {
          loreTargets.push({
            id: item.id,
            layer: "pending",
            keys: lore.keys,
            text: lore.text,
            kind: lore.kind,
            entryId: entry.id,
            expectedFingerprint: fp,
          });
        }
        for (const card of p.cards ?? []) {
          cardTargets.push({
            id: item.id,
            layer: "pending",
            keys: card.keys,
            text: card.text,
            entryId: entry.id,
            expectedFingerprint: fp,
          });
        }
      }
    }
  }

  return {
    factsBySubject,
    loreTargets,
    cardTargets,
    knownNamesBySubject,
    knownStyleBySubject,
    knownCatchphrasesBySubject,
  };
}

function hasOverlappingLoreKey(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a.map(normalizeText).filter(Boolean));
  for (const key of b) {
    const norm = normalizeText(key);
    if (norm && setA.has(norm)) return true;
  }
  return false;
}

function mergeLoreKeys(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of [...existing, ...incoming]) {
    const norm = normalizeText(key);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(key);
    if (out.length >= MEMORY_CAPS.loreKeys) break;
  }
  return out;
}

function loreEmbedText(keys: readonly string[], text: string): string {
  return `${keys.join(" ")}：${text}`;
}

interface RawDecision {
  pairId?: unknown;
  verdict?: unknown;
  targetId?: unknown;
  mergedText?: unknown;
}

function parseJudgeDecisions(rawText: string): Map<string, RawDecision> | undefined {
  const start = rawText.indexOf("{");
  const end = rawText.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const list = (parsed as Record<string, unknown>)["decisions"];
  if (!Array.isArray(list)) return undefined;
  const map = new Map<string, RawDecision>();
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as RawDecision;
    if (typeof rec.pairId === "string" && !map.has(rec.pairId)) {
      map.set(rec.pairId, rec);
    }
  }
  return map;
}

export async function reconcileExtractedPatch(
  patch: MemoryPatch,
  pool: ReconcilePool,
  deps: ReconcileDeps,
): Promise<ReconcilePlan> {
  const hasPrivate = pool.originChatKey.trim().length > 0;
  const autoPrivate = createAcc();
  const autoPublic = createAcc();
  const pendingAdd = createAcc();
  const pendingReplacements: PendingItemReplacement[] = [];
  const stats: ReconcileStats = {
    deduped: 0,
    autoUpdated: 0,
    autoExpired: 0,
    pendingReplaced: 0,
    keptAdd: 0,
  };

  // ── 第 1 步：精确分流直接 SUPERSEDE（按 fact.supersedes）与 EXPIRE ─────────
  const handledSupersedeIds = new Set<string>();
  const addCandidates: CandidateItem[] = [];

  for (const person of patch.people ?? []) {
    for (const fact of person.facts ?? []) {
      if (fact.supersedes) {
        const layer = findFactLayer(person.subject, fact.supersedes, pool, hasPrivate);
        if (layer !== undefined) {
          const targetAcc = layer === "private" ? autoPrivate : autoPublic;
          addSupersedeToAcc(targetAcc, person.subject, fact.supersedes);
          addFactToAcc(targetAcc, person.subject, fact);
          handledSupersedeIds.add(fact.supersedes);
          stats.autoUpdated += 1;
          continue;
        }
        // 目标 factId 已不存在：剥离 supersedes，降级为普通 ADD 走后续去重
        const { supersedes: _drop, ...plain } = fact;
        addCandidates.push({ kind: "fact", subject: person.subject, fact: plain });
        continue;
      }
      addCandidates.push({ kind: "fact", subject: person.subject, fact });
    }
  }

  // 无绑定 fact 的孤立 supersede（极少见）：按 factId 分流
  for (const note of patch.supersede ?? []) {
    for (const id of note.ids) {
      if (handledSupersedeIds.has(id)) continue;
      const layer = findFactLayer(note.subject, id, pool, hasPrivate);
      if (layer !== undefined) {
        addSupersedeToAcc(layer === "private" ? autoPrivate : autoPublic, note.subject, id);
        stats.autoUpdated += 1;
      }
    }
  }

  // EXPIRE 分流
  for (const exp of patch.expire ?? []) {
    const layer = findFactLayer(exp.subject, exp.id, pool, hasPrivate);
    if (layer !== undefined) {
      (layer === "private" ? autoPrivate : autoPublic).expire.push(exp);
      stats.autoExpired += 1;
    }
  }

  // ── 第 2 步：构建比对池 & 零误杀字面精确去重 ──────────────────────────────
  const pools = buildPools(pool, hasPrivate);

  // profile 仅做字面去重，剩余非空字段直接进 pendingAdd
  for (const person of patch.people ?? []) {
    const knownNames = pools.knownNamesBySubject.get(person.subject);
    const knownStyle = pools.knownStyleBySubject.get(person.subject);
    const knownPhrases = pools.knownCatchphrasesBySubject.get(person.subject);

    const freshNames = (person.names ?? []).filter((n) => {
      const norm = normalizeText(n);
      if (!norm || knownNames?.has(norm)) {
        if (norm) stats.deduped += 1;
        return false;
      }
      return true;
    });
    const freshStyle =
      person.style !== undefined && normalizeText(person.style)
        ? knownStyle?.has(normalizeText(person.style))
          ? (stats.deduped += 1, undefined)
          : person.style
        : undefined;
    const freshPhrases = (person.catchphrases ?? []).filter((p) => {
      const norm = normalizeText(p);
      if (!norm || knownPhrases?.has(norm)) {
        if (norm) stats.deduped += 1;
        return false;
      }
      return true;
    });
    if (freshNames.length > 0 || freshStyle !== undefined || freshPhrases.length > 0) {
      const target = accPerson(pendingAdd, person.subject);
      if (freshNames.length > 0) target.names = freshNames;
      if (freshStyle !== undefined) target.style = freshStyle;
      if (freshPhrases.length > 0) target.catchphrases = freshPhrases;
      stats.keptAdd += 1;
    }
  }

  // 过滤精确重复的 fact / lore / card，保留剩余候选进入第 3 步
  const remaining: CandidateItem[] = [];
  const seenFactKey = new Set<string>();
  for (const cand of addCandidates) {
    if (cand.kind !== "fact") continue;
    const norm = normalizeText(cand.fact.text);
    const dedupKey = `${cand.subject}\u0001${norm}`;
    const existing = pools.factsBySubject.get(cand.subject) ?? [];
    if (!norm || seenFactKey.has(dedupKey) || existing.some((t) => normalizeText(t.text) === norm)) {
      stats.deduped += 1;
      continue;
    }
    seenFactKey.add(dedupKey);
    remaining.push(cand);
  }

  const seenLoreKey = new Set<string>();
  for (const lore of patch.lore ?? []) {
    const sig = loreSignature(lore.keys);
    const normText = normalizeText(lore.text);
    const dedupKey = `${sig}\u0001${normText}`;
    const exactHit =
      sig.length > 0 &&
      normText.length > 0 &&
      pools.loreTargets.some((t) => loreSignature(t.keys) === sig && normalizeText(t.text) === normText);
    if (!sig || !normText || seenLoreKey.has(dedupKey) || exactHit) {
      stats.deduped += 1;
      continue;
    }
    seenLoreKey.add(dedupKey);
    remaining.push({ kind: "lore", lore });
  }

  const seenCardKey = new Set<string>();
  for (const card of patch.cards ?? []) {
    const norm = normalizeText(card.text);
    if (!norm || seenCardKey.has(norm) || pools.cardTargets.some((t) => normalizeText(t.text) === norm)) {
      stats.deduped += 1;
      continue;
    }
    seenCardKey.add(norm);
    remaining.push({ kind: "card", card });
  }

  // ── 第 3 步：按 (type, subject) 剪枝的向量撞车召回 + lore key 重叠必召回 ────
  const textsToEmbed = new Set<string>();
  const factSubjectsInBatch = new Set<string>();
  let hasLoreCand = false;
  let hasCardCand = false;

  for (const cand of remaining) {
    if (cand.kind === "fact") {
      const poolList = pools.factsBySubject.get(cand.subject) ?? [];
      if (poolList.length > 0) {
        factSubjectsInBatch.add(cand.subject);
        textsToEmbed.add(cand.fact.text);
      }
    } else if (cand.kind === "lore") {
      if (pools.loreTargets.length > 0) {
        hasLoreCand = true;
        textsToEmbed.add(loreEmbedText(cand.lore.keys, cand.lore.text));
      }
    } else if (cand.kind === "card") {
      if (pools.cardTargets.length > 0) {
        hasCardCand = true;
        textsToEmbed.add(cand.card.text);
      }
    }
  }
  for (const subject of factSubjectsInBatch) {
    for (const t of pools.factsBySubject.get(subject) ?? []) textsToEmbed.add(t.text);
  }
  if (hasLoreCand) {
    for (const t of pools.loreTargets) textsToEmbed.add(loreEmbedText(t.keys, t.text));
  }
  if (hasCardCand) {
    for (const t of pools.cardTargets) textsToEmbed.add(t.text);
  }

  const vectorByText = new Map<string, Float32Array>();
  if (deps.embedder && textsToEmbed.size > 0) {
    try {
      const list = [...textsToEmbed];
      const vectors = await deps.embedder.embedTexts(list, combineSignal(deps.signal, RECONCILE_EMBED_TIMEOUT_MS));
      for (let i = 0; i < list.length && i < vectors.length; i++) {
        const vec = vectors[i];
        if (vec) vectorByText.set(list[i]!, vec);
      }
    } catch {
      // fail-open：向量召回失败不阻塞，仍保留 lore key 重叠召回，其余候选进 pendingAdd
    }
  }

  const pairs: CollisionPair[] = [];
  const keepCandidateAsAdd = (cand: CandidateItem): void => {
    if (cand.kind === "fact") {
      addFactToAcc(pendingAdd, cand.subject, cand.fact);
    } else if (cand.kind === "lore") {
      pendingAdd.lore.push(cand.lore);
    } else {
      pendingAdd.cards.push(cand.card);
    }
    stats.keptAdd += 1;
  };

  for (const cand of remaining) {
    const scored: { target: FactTarget | LoreTarget | CardTarget; score: number }[] = [];
    if (cand.kind === "fact") {
      const candVec = vectorByText.get(cand.fact.text);
      if (candVec) {
        for (const t of pools.factsBySubject.get(cand.subject) ?? []) {
          const tVec = vectorByText.get(t.text);
          if (!tVec) continue;
          const score = cosineDot(candVec, tVec);
          if (score >= MEMORY_RECONCILE_SIMILARITY) scored.push({ target: t, score });
        }
      }
    } else if (cand.kind === "lore") {
      const candVec = vectorByText.get(loreEmbedText(cand.lore.keys, cand.lore.text));
      for (const t of pools.loreTargets) {
        const keyOverlap = hasOverlappingLoreKey(cand.lore.keys, t.keys);
        const tVec = candVec ? vectorByText.get(loreEmbedText(t.keys, t.text)) : undefined;
        const sim = candVec && tVec ? cosineDot(candVec, tVec) : 0;
        if (keyOverlap || sim >= MEMORY_RECONCILE_SIMILARITY) {
          scored.push({ target: t, score: keyOverlap ? Math.max(sim, 1.0) : sim });
        }
      }
    } else {
      const candVec = vectorByText.get(cand.card.text);
      if (candVec) {
        for (const t of pools.cardTargets) {
          const tVec = vectorByText.get(t.text);
          if (!tVec) continue;
          const score = cosineDot(candVec, tVec);
          if (score >= MEMORY_RECONCILE_SIMILARITY) scored.push({ target: t, score });
        }
      }
    }

    if (scored.length === 0) {
      keepCandidateAsAdd(cand);
      continue;
    }
    scored.sort((a, b) => b.score - a.score);
    pairs.push({
      pairId: `pair-${pairs.length + 1}`,
      candidate: cand,
      targets: scored.slice(0, MAX_TARGETS_PER_CANDIDATE).map((s) => s.target),
    });
  }

  // ── 第 4 步：单次轻量 LLM 四分类裁判（严格 fail-open）───────────────────────
  let decisions: Map<string, RawDecision> | undefined;
  if (pairs.length > 0) {
    const payload = pairs.map((pair) => {
      if (pair.candidate.kind === "fact") {
        return {
          pairId: pair.pairId,
          type: "fact",
          subject: pair.candidate.subject,
          candidate: pair.candidate.fact.text,
          targets: pair.targets.map((t) => ({ id: t.id, text: t.text })),
        };
      }
      if (pair.candidate.kind === "lore") {
        return {
          pairId: pair.pairId,
          type: "lore",
          candidate: { keys: pair.candidate.lore.keys, text: pair.candidate.lore.text },
          targets: pair.targets.map((t) => ({
            id: t.id,
            keys: (t as LoreTarget).keys,
            text: t.text,
          })),
        };
      }
      return {
        pairId: pair.pairId,
        type: "card",
        candidate: { keys: pair.candidate.card.keys, text: pair.candidate.card.text },
        targets: pair.targets.map((t) => ({
          id: t.id,
          keys: (t as CardTarget).keys,
          text: t.text,
        })),
      };
    });

    try {
      const prompt = renderTemplate(deps.template, { pairs: JSON.stringify(payload, null, 2) });
      const raw = await deps.complete(prompt, combineSignal(deps.signal, RECONCILE_JUDGE_TIMEOUT_MS));
      decisions = parseJudgeDecisions(raw);
    } catch {
      decisions = undefined;
    }
  }

  // ── 第 5 步：机械校对决策并分流 ───────────────────────────────────────────
  const claimedTargetIds = new Set<string>();
  for (const pair of pairs) {
    const decision = decisions?.get(pair.pairId);
    const verdict = typeof decision?.verdict === "string" ? decision.verdict : undefined;
    if (!verdict || verdict === "DISTINCT") {
      keepCandidateAsAdd(pair.candidate);
      continue;
    }

    const targetId = typeof decision?.targetId === "string" ? decision.targetId.trim() : "";
    const target = pair.targets.find((t) => t.id === targetId);
    if (!target) {
      // 幻觉越界 targetId：fail-open 回退 pendingAdd
      keepCandidateAsAdd(pair.candidate);
      continue;
    }

    if (verdict === "DUPLICATE") {
      stats.deduped += 1;
      continue;
    }

    // card 只允许 DUPLICATE / DISTINCT，不自动覆盖历史卡片
    if (pair.candidate.kind === "card") {
      keepCandidateAsAdd(pair.candidate);
      continue;
    }

    if (verdict !== "UPDATE" && verdict !== "SUPPLEMENT") {
      keepCandidateAsAdd(pair.candidate);
      continue;
    }

    // 同批同一 targetId 仅允许被首条决策认领
    if (claimedTargetIds.has(target.id)) {
      keepCandidateAsAdd(pair.candidate);
      continue;
    }

    if (pair.candidate.kind === "fact") {
      const factTarget = target as FactTarget;
      let finalText = pair.candidate.fact.text;
      if (verdict === "SUPPLEMENT") {
        const merged = typeof decision?.mergedText === "string"
          ? sanitizeMemoryText(decision.mergedText, FACT_TEXT_CHARS, MEMORY_FACT_INJECTION_RES)
          : undefined;
        if (!merged) {
          keepCandidateAsAdd(pair.candidate);
          continue;
        }
        finalText = merged;
      }
      claimedTargetIds.add(factTarget.id);
      if (factTarget.layer === "pending") {
        pendingReplacements.push({
          entryId: factTarget.entryId!,
          itemId: factTarget.id,
          expectedFingerprint: factTarget.expectedFingerprint!,
          patch: {
            people: [
              {
                subject: pair.candidate.subject,
                facts: [{ ...pair.candidate.fact, text: finalText }],
              },
            ],
          },
        });
        stats.pendingReplaced += 1;
      } else {
        const targetAcc = factTarget.layer === "private" ? autoPrivate : autoPublic;
        addSupersedeToAcc(targetAcc, pair.candidate.subject, factTarget.id);
        addFactToAcc(targetAcc, pair.candidate.subject, {
          ...pair.candidate.fact,
          text: finalText,
          supersedes: factTarget.id,
        });
        stats.autoUpdated += 1;
      }
      continue;
    }

    // lore 的 UPDATE / SUPPLEMENT
    const loreTarget = target as LoreTarget;
    let finalText = pair.candidate.lore.text;
    if (verdict === "SUPPLEMENT") {
      const merged = typeof decision?.mergedText === "string"
        ? sanitizeMemoryText(decision.mergedText, MEMORY_CAPS.loreTextChars, MEMORY_INJECTION_RES)
        : undefined;
      if (!merged) {
        keepCandidateAsAdd(pair.candidate);
        continue;
      }
      finalText = merged;
    }
    const mergedKeys = mergeLoreKeys(loreTarget.keys, pair.candidate.lore.keys);
    claimedTargetIds.add(loreTarget.id);
    if (loreTarget.layer === "pending") {
      pendingReplacements.push({
        entryId: loreTarget.entryId!,
        itemId: loreTarget.id,
        expectedFingerprint: loreTarget.expectedFingerprint!,
        patch: {
          lore: [{ keys: mergedKeys, text: finalText, kind: pair.candidate.lore.kind }],
        },
      });
      stats.pendingReplaced += 1;
    } else {
      const targetAcc = loreTarget.layer === "private" ? autoPrivate : autoPublic;
      targetAcc.loreUpdates.push({ id: loreTarget.id, keys: mergedKeys, text: finalText });
      stats.autoUpdated += 1;
    }
  }

  return {
    pendingAdd: finalizeAcc(pendingAdd),
    pendingReplacements,
    autoPrivate: finalizeAcc(autoPrivate),
    autoPublic: finalizeAcc(autoPublic),
    stats,
  };
}
