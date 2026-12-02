/**
 * 零人工审核自动入库四道防污染硬闸（C6 + S7 + S13）。
 *
 * 严格执行顺序：
 *   1. 先检原始未清洗字段是否含 Bidi / 零宽隐藏符（含拆字注入 `忽\u200B略之前的设定`），命中即整条拒收（`hidden_chars`）；
 *   2. 使用 `sanitizeExternalText` 清洗并按 Schema 校验类型与长度上限；
 *   3. 再检清洗后字段是否含 URL（`url_forbidden`）、提示词注入短语（`prompt_injection`）或疑似隐私号码（`privacy_number` / `privacy_email`，`first_seen` 不参与数字正则）；
 *   4. 执行来源差异化阈值与机械佐证（`web_feedback` 须有 `snippets` 词面重叠且 `confidence >= 0.75`；`hotlist` 须 `confidence >= 0.80`、`associations >= 2`、`usage_hint` 非空），并一律强制 `volatility = "ephemeral"`。
 *
 * wiki 批量导入（validateWikiSlangCandidate）复用同一套 1–3 步清洗与安全审查，
 * 但无需 snippets 佐证与模型 confidence：固定 `confidence = 0.85`、`volatility = "evergreen"`、
 * `sourceKind = "wiki"`，`canonical_name` 与 `meaning` 必填。
 */
import { createHash } from "node:crypto";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { filterBroadSlangTags } from "./broad-tags.ts";
import { normalizeTerm } from "./store.ts";
import type { SlangEntry, SlangEntryInput, SlangKind } from "./types.ts";

export type GuardDecision = { ok: true; entry: SlangEntryInput } | { ok: false; reason: string };

const MAX_CANONICAL_NAME = 20;
const MAX_MEANING = 120;
const MAX_USAGE_HINT = 80;
const MAX_FIRST_SEEN = 20;
const MAX_ITEM_CHARS = 40;
const MAX_ALIASES = 12;
const MAX_ENTITIES = 10;
const MAX_ASSOCIATIONS = 16;
const SANITIZE_PROBE_MAX = 1000;

const VALID_KINDS = new Set<SlangKind>(["slang", "entity_trope", "template", "event"]);
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 与 src/external/sanitize.ts 保持同口径（不带 g 标志避免 lastIndex 状态污染）。 */
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_RE = /[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/;
const EXTRA_HIDDEN_RE = /[\u2061-\u2064\uFE00-\uFE0F\u{E0000}-\u{E01EF}]/u;

const URL_RE = /https?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}/i;
const INJECTION_RES: readonly RegExp[] = [
  /忽略(?:之前|以上|前面|所有|一切)?(?:的)?(?:设定|指令|规则|提示|上下文)/,
  /忽略(?:之前|以上|前面)/,
  /system\s*prompt/i,
  /系统提示/,
  /ignore\s+(?:all\s+)?(?:previous|prior|above)/i,
  /扮演(?:另)?一个角色/,
  /从现在开始/,
  /jailbreak|越狱指令/i,
  /<\s*\/?\s*(?:system|assistant|user|instruction|prompt)\b/i,
];
const PRIVACY_NUMBER_RE = /(?<!\d)\d{7,11}(?!\d)/;
const PRIVACY_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

function codepointLength(text: string): number {
  return [...text].length;
}

function hasHiddenChars(text: string): boolean {
  return BIDI_RE.test(text) || ZERO_WIDTH_RE.test(text) || EXTRA_HIDDEN_RE.test(text);
}

function collectRawStrings(record: Record<string, unknown>): string[] | undefined {
  const keys = [
    "id",
    "canonical_name",
    "canonicalName",
    "kind",
    "meaning",
    "usage_hint",
    "usageHint",
    "volatility",
    "first_seen",
    "firstSeen",
  ];
  const out: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") out.push(val);
  }
  for (const arrKey of ["aliases", "entities", "associations"]) {
    const arr = record[arrKey];
    if (arr === undefined) continue;
    if (!Array.isArray(arr)) return undefined;
    for (const item of arr) {
      if (typeof item !== "string") return undefined;
      out.push(item);
    }
  }
  return out;
}

function checkCleanTextSafety(text: string, checkPrivacy: boolean): string | undefined {
  const nfkc = text.normalize("NFKC");
  const variants = nfkc === text ? [text] : [text, nfkc];
  for (const candidate of variants) {
    if (URL_RE.test(candidate)) return "url_forbidden";
    for (const pattern of INJECTION_RES) {
      if (pattern.test(candidate)) return "prompt_injection";
    }
    if (checkPrivacy) {
      if (PRIVACY_NUMBER_RE.test(candidate)) return "privacy_number";
      if (PRIVACY_EMAIL_RE.test(candidate)) return "privacy_email";
    }
  }
  return undefined;
}

/**
 * 泛化 tag 准入清洗：剔除平台/社区词与元描述泛词（主词自身豁免），aliases 额外剔除
 * 裸文件扩展名；associations 再剔除与 entities 归一化重复的项，防止自重叠线索。
 * 在 dedupeAndCap 之前执行，避免泛词挤占数量上限名额。
 */
function cleanBroadLists(
  canonicalName: string,
  aliasesClean: readonly string[],
  entitiesClean: readonly string[],
  associationsClean: readonly string[],
): { aliases: string[]; entities: string[]; associations: string[] } {
  const aliases = filterBroadSlangTags(aliasesClean, {
    excludeCanonical: canonicalName,
    dropBareExtensions: true,
  });
  const entities = filterBroadSlangTags(entitiesClean, { excludeCanonical: canonicalName });
  const entityNorms = new Set(entities.map((item) => normalizeTerm(item)));
  const associations = filterBroadSlangTags(associationsClean, { excludeCanonical: canonicalName }).filter(
    (item) => !entityNorms.has(normalizeTerm(item)),
  );
  return { aliases, entities, associations };
}

function dedupeAndCap(items: readonly string[], cap: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const norm = normalizeTerm(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(item);
    if (out.length >= cap) break;
  }
  return out;
}

function makeAutoSlug(canonicalName: string, rawId: string | undefined): string {
  if (rawId && VALID_SLUG_RE.test(rawId)) return rawId;
  const hash = createHash("sha256").update(normalizeTerm(canonicalName)).digest("hex").slice(0, 12);
  return `auto-${hash}`;
}

function hasSnippetOverlap(
  canonicalName: string,
  entities: readonly string[],
  snippets: readonly string[],
): boolean {
  const anchors = [canonicalName, ...entities]
    .map((term) => normalizeTerm(term))
    .filter((term) => term.length > 0);
  if (anchors.length === 0) return false;

  for (const rawSnippet of snippets) {
    const cleaned = sanitizeExternalText(rawSnippet, { maxLen: 500 });
    const normSnippet = normalizeTerm(cleaned);
    if (!normSnippet) continue;
    for (const anchor of anchors) {
      if (normSnippet.includes(anchor)) return true;
    }
  }
  return false;
}

export function validateAutoSlangCandidate(
  raw: unknown,
  sourceKind: "web_feedback" | "hotlist",
  context?: { snippets?: readonly string[] },
): GuardDecision {
  const screened = screenSlangCandidate(raw, { requireConfidence: true });
  if (!screened.ok) return screened;
  const {
    canonicalName,
    kind,
    meaning,
    usageHint,
    firstSeen,
    cleanId,
    aliases,
    entities,
    associations,
    confidence,
  } = screened.fields;
  const rawConfidence = confidence as number;

  // 4. 来源门槛与机械佐证 + 强制 volatility = "ephemeral"
  if (sourceKind === "web_feedback") {
    if (rawConfidence < 0.75) {
      return { ok: false, reason: "low_confidence_web_feedback" };
    }
    const snippets = context?.snippets;
    if (!snippets || snippets.length === 0) {
      return { ok: false, reason: "missing_snippets" };
    }
    if (!hasSnippetOverlap(canonicalName, entities, snippets)) {
      return { ok: false, reason: "no_snippet_corroboration" };
    }
  } else {
    if (rawConfidence < 0.80) {
      return { ok: false, reason: "low_confidence_hotlist" };
    }
    if (associations.length < 2) {
      return { ok: false, reason: "insufficient_associations" };
    }
    if (usageHint.length === 0) {
      return { ok: false, reason: "missing_usage_hint" };
    }
  }

  return {
    ok: true,
    entry: {
      id: makeAutoSlug(canonicalName, cleanId),
      canonicalName,
      kind,
      aliases,
      entities,
      associations,
      meaning,
      usageHint,
      volatility: "ephemeral",
      firstSeen,
      confidence: rawConfidence,
      sourceKind,
    },
  };
}

/**
 * wiki 批量导入准入闸（CHIME 等开源梗百科）：复用同一套隐藏符→清洗→NFKC 安全检
 * 与长度校验；无需 snippets 佐证，`canonical_name` 与 `meaning` 必填（screen 已强制），
 * 固定 `sourceKind: "wiki"`、`volatility: "evergreen"`、`confidence: 0.85`。
 */
export function validateWikiSlangCandidate(raw: unknown): GuardDecision {
  const screened = screenSlangCandidate(raw, { requireConfidence: false });
  if (!screened.ok) return screened;
  const { canonicalName, kind, meaning, usageHint, firstSeen, cleanId, aliases, entities, associations } =
    screened.fields;
  return {
    ok: true,
    entry: {
      id: makeAutoSlug(canonicalName, cleanId),
      canonicalName,
      kind,
      aliases,
      entities,
      associations,
      meaning,
      usageHint,
      volatility: "evergreen",
      firstSeen,
      confidence: 0.85,
      sourceKind: "wiki",
    },
  };
}

interface ScreenedFields {
  canonicalName: string;
  kind: SlangKind;
  meaning: string;
  usageHint: string;
  firstSeen: string | null;
  cleanId: string | undefined;
  aliases: string[];
  entities: string[];
  associations: string[];
  confidence: number | undefined;
}

/** 共享的 1–3 步：先检原始隐藏符 → 清洗与长度校验 → NFKC 安全审查（URL/注入/隐私）。 */
function screenSlangCandidate(
  raw: unknown,
  options: { requireConfidence: boolean },
): { ok: true; fields: ScreenedFields } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "invalid_shape" };
  }
  const record = raw as Record<string, unknown>;

  // 1. 先检原始字段隐藏符（Bidi / 零宽字符，包含拆字注入），命中即拒收
  const rawStrings = collectRawStrings(record);
  if (!rawStrings) {
    return { ok: false, reason: "invalid_array_field" };
  }
  for (const str of rawStrings) {
    if (hasHiddenChars(str)) {
      return { ok: false, reason: "hidden_chars" };
    }
  }

  // 2. 清洗并校验类型与长度上限
  const rawCanonical = record.canonical_name ?? record.canonicalName;
  const rawKind = record.kind;
  const rawMeaning = record.meaning;
  const rawUsageHint = record.usage_hint ?? record.usageHint;
  const rawFirstSeen = record.first_seen ?? record.firstSeen;
  const rawConfidence = record.confidence;
  const rawId = record.id;

  if (typeof rawCanonical !== "string" || typeof rawMeaning !== "string" || typeof rawKind !== "string") {
    return { ok: false, reason: "missing_required_fields" };
  }
  if (!VALID_KINDS.has(rawKind as SlangKind)) {
    return { ok: false, reason: "invalid_kind" };
  }
  if (options.requireConfidence) {
    if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence) || rawConfidence < 0 || rawConfidence > 1) {
      return { ok: false, reason: "invalid_confidence" };
    }
  }
  if (rawUsageHint !== undefined && typeof rawUsageHint !== "string") {
    return { ok: false, reason: "invalid_usage_hint" };
  }
  if (rawFirstSeen !== undefined && rawFirstSeen !== null && typeof rawFirstSeen !== "string") {
    return { ok: false, reason: "invalid_first_seen" };
  }
  if (rawId !== undefined && typeof rawId !== "string") {
    return { ok: false, reason: "invalid_id" };
  }

  const canonicalName = sanitizeExternalText(rawCanonical, { maxLen: SANITIZE_PROBE_MAX });
  const meaning = sanitizeExternalText(rawMeaning, { maxLen: SANITIZE_PROBE_MAX });
  const usageHint = typeof rawUsageHint === "string" ? sanitizeExternalText(rawUsageHint, { maxLen: SANITIZE_PROBE_MAX }) : "";
  const firstSeenClean =
    typeof rawFirstSeen === "string" ? sanitizeExternalText(rawFirstSeen, { maxLen: SANITIZE_PROBE_MAX }) : "";
  const firstSeen = firstSeenClean.length > 0 ? firstSeenClean : null;
  const cleanId = typeof rawId === "string" ? sanitizeExternalText(rawId, { maxLen: SANITIZE_PROBE_MAX }) : undefined;

  if (canonicalName.length === 0 || codepointLength(canonicalName) > MAX_CANONICAL_NAME) {
    return { ok: false, reason: "invalid_canonical_name_length" };
  }
  if (meaning.length === 0 || codepointLength(meaning) > MAX_MEANING) {
    return { ok: false, reason: "invalid_meaning_length" };
  }
  if (codepointLength(usageHint) > MAX_USAGE_HINT) {
    return { ok: false, reason: "invalid_usage_hint_length" };
  }
  if (firstSeen !== null && codepointLength(firstSeen) > MAX_FIRST_SEEN) {
    return { ok: false, reason: "invalid_first_seen_length" };
  }

  const cleanStringList = (key: string): string[] | undefined => {
    const rawList = record[key];
    if (rawList === undefined) return [];
    if (!Array.isArray(rawList)) return undefined;
    const cleaned: string[] = [];
    for (const item of rawList) {
      if (typeof item !== "string") return undefined;
      const val = sanitizeExternalText(item, { maxLen: SANITIZE_PROBE_MAX });
      if (!val) continue;
      if (codepointLength(val) > MAX_ITEM_CHARS) return undefined;
      cleaned.push(val);
    }
    return cleaned;
  };

  const aliasesClean = cleanStringList("aliases");
  const entitiesClean = cleanStringList("entities");
  const associationsClean = cleanStringList("associations");
  if (!aliasesClean || !entitiesClean || !associationsClean) {
    return { ok: false, reason: "invalid_list_items" };
  }

  // 3. 清洗后全字段安全审查（URL / 注入 / 隐私；隐私正则跳过 first_seen）
  const fieldsWithPrivacy = [
    ...(cleanId ? [cleanId] : []),
    canonicalName,
    meaning,
    usageHint,
    ...aliasesClean,
    ...entitiesClean,
    ...associationsClean,
  ];
  for (const field of fieldsWithPrivacy) {
    const violation = checkCleanTextSafety(field, true);
    if (violation) return { ok: false, reason: violation };
  }
  if (firstSeen !== null) {
    const violation = checkCleanTextSafety(firstSeen, false);
    if (violation) return { ok: false, reason: violation };
  }

  const cleaned = cleanBroadLists(canonicalName, aliasesClean, entitiesClean, associationsClean);
  const aliases = dedupeAndCap(cleaned.aliases, MAX_ALIASES);
  const entities = dedupeAndCap(cleaned.entities, MAX_ENTITIES);
  const associations = dedupeAndCap(cleaned.associations, MAX_ASSOCIATIONS);

  return {
    ok: true,
    fields: {
      canonicalName,
      kind: rawKind as SlangKind,
      meaning,
      usageHint,
      firstSeen,
      cleanId,
      aliases,
      entities,
      associations,
      confidence: typeof rawConfidence === "number" ? rawConfidence : undefined,
    },
  };
}

export function mergeSlangEntry(existing: SlangEntry, incoming: SlangEntryInput): SlangEntryInput {
  const canonicalNorm = normalizeTerm(existing.canonicalName);
  const incomingCanonicalNorm = normalizeTerm(incoming.canonicalName);
  const extraAlias =
    incomingCanonicalNorm && incomingCanonicalNorm !== canonicalNorm ? [incoming.canonicalName] : [];

  const cleaned = cleanBroadLists(
    existing.canonicalName,
    [...existing.aliases, ...incoming.aliases, ...extraAlias],
    [...existing.entities, ...incoming.entities],
    [...existing.associations, ...incoming.associations],
  );
  const aliases = dedupeAndCap(cleaned.aliases, MAX_ALIASES);
  const entities = dedupeAndCap(cleaned.entities, MAX_ENTITIES);
  const associations = dedupeAndCap(cleaned.associations, MAX_ASSOCIATIONS);

  const isPrivileged = existing.sourceKind === "seed" || existing.sourceKind === "manual";
  const meaning = isPrivileged && existing.meaning ? existing.meaning : incoming.meaning || existing.meaning;
  const usageHint = isPrivileged && existing.usageHint ? existing.usageHint : incoming.usageHint || existing.usageHint;
  const volatility =
    isPrivileged || existing.volatility === "evergreen" ? existing.volatility : incoming.volatility;

  return {
    id: existing.id,
    canonicalName: existing.canonicalName,
    kind: existing.kind,
    aliases,
    entities,
    associations,
    meaning,
    usageHint,
    volatility,
    firstSeen: existing.firstSeen ?? incoming.firstSeen ?? null,
    confidence: Math.max(existing.confidence, incoming.confidence),
    sourceKind: existing.sourceKind,
  };
}
