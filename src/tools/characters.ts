/**
 * 角色 / 风格 LoRA 词表：唯一事实源是 src/tools/tags/*.json。
 *
 * 分工：
 * - tags 面向模型，回答「这个 key 是什么、触发词是什么、用哪个 LoRA、推荐权重多少」；
 * - draw 面向 ComfyUI，只按 key 取「文件名 + 机械注入串」，不做任何画图决策。
 *
 * 数据不合法直接抛错（坏数据等于启动失败），与词表类数据同款处理，不做静默降级。
 * 模型可见文字只来自 TOOL.md / messages.json，这里不产出任何文案。
 */
import { readFileSync } from "node:fs"; import { requireMessage } from "../prompt/index.ts";

export type EntryGroup = "aigirls" | "honkai3rd" | "starrail" | "bluearchive" | "arknights" | "zzz" | "genshin" | "azurpromilia" | "wutheringwaves" | "style";

export interface CharacterSection {
  readonly title: string;
  readonly tags: string;
  /** 段名别名（如 `herrscher of human`），供 tags 二次命中；只做匹配，不展示。 */
  readonly alias?: readonly string[];
}

export interface LoraVariant {
  readonly file: string;
  readonly weight?: number;
}

export interface LoraTarget {
  readonly backendId: string;
  readonly loraFamily: string;
}

export interface ResolvedLora {
  readonly file: string;
  readonly weight: number;
}

export interface ResolvedCharacter {
  readonly inject: string;
  readonly lora?: ResolvedLora;
}

export interface ResolvedStyle {
  readonly lora?: ResolvedLora;
}

export interface CharacterEntry {
  readonly key: string;
  readonly group: EntryGroup;
  readonly name: string;
  /** ComfyUI models/loras 下的文件名（含扩展名）。 */
  readonly lora: string;
  /** draw 机械拼进 positive 的唯一段（style 组为空串）。 */
  readonly inject: string;
  /** 角色 / 风格预设权重；tags 展示，draw 按词表消费。 */
  readonly weight: number;
  readonly base: string;
  readonly source: string;
  readonly match: readonly string[];
  readonly sections: readonly CharacterSection[];
  /** 可选多底模 LoRA 覆盖表（键为 backendId 或 loraFamily）。 */
  readonly loras?: Readonly<Record<string, LoraVariant>>;
  /** 可选角色卡文件名（位于 <DRAW_CARDS_ROOT>/characters/<card>）。 */
  readonly card?: string;
  /** 可选角色卡外观摘要（供 drawer 规划参考）。 */
  readonly cardSummary?: string;
  /** 可选角色卡阶段自动注入 V8 positive 的精选触发词。 */
  readonly cardV8Tags?: string;
  /** 可选角色卡轻抛光 LoRA 权重（0 表示跳过挂载，否则 0.4–0.6；默认 0.45）。 */
  readonly cardLoraWeight?: number;
}

export const DEFAULT_CARD_LORA_WEIGHT = 0.45;
export const MIN_CARD_LORA_WEIGHT = 0.4;
export const MAX_CARD_LORA_WEIGHT = 0.6;

const GROUPS: readonly EntryGroup[] = ["aigirls", "honkai3rd", "starrail", "bluearchive", "arknights", "zzz", "genshin", "azurpromilia", "wutheringwaves", "style"];
const KEY_RE = /^[a-z][a-z0-9_]*$/;
const LORA_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/;
const LORA_FILE_RE = /^[\w .@()-]+\.safetensors$/;
const CARD_FILE_RE = /^[a-z0-9][a-z0-9_-]*\.(?:png|jpg|jpeg)$/;
const WEIGHT_MIN = 0.4;
const WEIGHT_MAX = 1.1;
const FILES = [
  "./tags/ai-girls.json", "./tags/honkai3rd.json", "./tags/star-rail.json", "./tags/blue-archive.json", "./tags/arknights.json",
  "./tags/zzz.json", "./tags/genshin.json", "./tags/azur-promilia.json", "./tags/wuthering-waves.json", "./tags/styles.json",
] as const;

/** 归一化：全角转半角、小写、下划线/连字符/空白统一成单个空格。 */
export function normalizeKey(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

/** 段名归一化：在 normalizeKey 基础上去掉装饰符号（♪ ♥ ♬ 等）与标点，供服装名 / 别名精确比对。 */
function normalizeSectionKey(raw: string): string {
  return normalizeKey(raw).replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();
}

function fail(message: string): never {
  throw new Error(`characters.json: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readList(rel: string): unknown[] {
  const parsed: unknown = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
  if (!Array.isArray(parsed)) fail(`${rel} 顶层必须是数组`);
  return parsed;
}

function isValidWeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= WEIGHT_MIN && value <= WEIGHT_MAX;
}

function isValidCardLoraWeight(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (value === 0 || (value >= MIN_CARD_LORA_WEIGHT && value <= MAX_CARD_LORA_WEIGHT))
  );
}

function parseLoras(raw: unknown, where: string): Readonly<Record<string, LoraVariant>> {
  if (!isObject(raw)) fail(`${where} loras 必须是对象`);
  const entries = Object.entries(raw);
  if (entries.length === 0) fail(`${where} loras 不能为空对象`);
  const result: Record<string, LoraVariant> = {};
  for (const [targetKey, variantRaw] of entries) {
    if (!LORA_KEY_RE.test(targetKey)) fail(`${where} loras 键名非法：${targetKey}`);
    if (!isObject(variantRaw)) fail(`${where} loras.${targetKey} 必须是对象`);
    const file = variantRaw["file"];
    if (typeof file !== "string" || !LORA_FILE_RE.test(file) || file.includes("..")) {
      fail(`${where} loras.${targetKey}.file 必须是合法的 .safetensors 文件名`);
    }
    const weight = variantRaw["weight"];
    if (weight !== undefined && !isValidWeight(weight)) {
      fail(`${where} loras.${targetKey}.weight 必须在 ${WEIGHT_MIN}–${WEIGHT_MAX}`);
    }
    result[targetKey] = weight === undefined ? { file } : { file, weight };
  }
  return result;
}

/** 解析并校验单条角色 / 风格词表记录。 */
export function parseCharacterEntry(raw: unknown, where: string): CharacterEntry {
  if (!isObject(raw)) fail(`${where} 必须是对象`);
  const key = raw["key"];
  const group = raw["group"];
  if (typeof key !== "string" || !KEY_RE.test(key)) fail(`${where} key 非法`);
  if (typeof group !== "string" || !(GROUPS as readonly string[]).includes(group)) fail(`${where} group 非法`);
  const name = raw["name"];
  if (typeof name !== "string" || !name.trim()) fail(`${where} name 为空`);
  const lora = raw["lora"];
  if (typeof lora !== "string" || !lora.endsWith(".safetensors")) fail(`${where} lora 必须是 .safetensors 文件名`);
  const inject = raw["inject"];
  if (typeof inject !== "string") fail(`${where} inject 必须是字符串`);
  if (group !== "style" && !inject.trim()) fail(`${where} 角色条目 inject 不能为空`);
  const weight = raw["weight"];
  if (!isValidWeight(weight)) {
    fail(`${where} weight 必须在 ${WEIGHT_MIN}–${WEIGHT_MAX}`);
  }
  const base = raw["base"];
  if (typeof base !== "string") fail(`${where} base 必须是字符串`);
  const source = raw["source"];
  if (typeof source !== "string") fail(`${where} source 必须是字符串`);
  const match = raw["match"];
  if (!Array.isArray(match) || match.length === 0 || match.some((m) => typeof m !== "string" || !m.trim())) {
    fail(`${where} match 必须是非空字符串数组`);
  }
  const sectionsRaw = raw["sections"];
  if (!Array.isArray(sectionsRaw)) fail(`${where} sections 必须是数组`);
  if (group !== "style" && sectionsRaw.length === 0) fail(`${where} 角色条目 sections 不能为空`);
  const sections: CharacterSection[] = sectionsRaw.map((section, index) => {
    if (!isObject(section)) fail(`${where} sections[${index}] 必须是对象`);
    const title = section["title"];
    const tags = section["tags"];
    if (typeof title !== "string" || !title.trim()) fail(`${where} sections[${index}].title 为空`);
    if (typeof tags !== "string" || !tags.trim()) fail(`${where} sections[${index}].tags 为空`);
    const alias = section["alias"];
    if (alias !== undefined && (!Array.isArray(alias) || alias.some((a) => typeof a !== "string" || !a.trim()))) {
      fail(`${where} sections[${index}].alias 必须是非空字符串数组`);
    }
    return { title, tags, ...(alias === undefined ? {} : { alias: alias as string[] }) };
  });
  const lorasRaw = raw["loras"];
  const loras = lorasRaw === undefined ? undefined : parseLoras(lorasRaw, where);
  const card = raw["card"];
  if (card !== undefined && (typeof card !== "string" || !CARD_FILE_RE.test(card))) {
    fail(`${where} card 必须是合法的 png/jpg/jpeg 文件名`);
  }
  const cardSummary = raw["cardSummary"];
  if (cardSummary !== undefined && (typeof cardSummary !== "string" || !cardSummary.trim())) {
    fail(`${where} cardSummary 必须是非空字符串`);
  }
  const cardV8Tags = raw["cardV8Tags"];
  if (cardV8Tags !== undefined && (typeof cardV8Tags !== "string" || !cardV8Tags.trim())) {
    fail(`${where} cardV8Tags 必须是非空字符串`);
  }
  const cardLoraWeight = raw["cardLoraWeight"];
  if (cardLoraWeight !== undefined && !isValidCardLoraWeight(cardLoraWeight)) {
    fail(`${where} cardLoraWeight 必须为 0 或在 ${MIN_CARD_LORA_WEIGHT}–${MAX_CARD_LORA_WEIGHT}`);
  }
  const entry: CharacterEntry = {
    key,
    group: group as EntryGroup,
    name,
    lora,
    inject,
    weight,
    base,
    source,
    match: match as string[],
    sections,
    ...(loras === undefined ? {} : { loras }),
    ...(card === undefined ? {} : { card }),
    ...(cardSummary === undefined ? {} : { cardSummary }),
    ...(cardV8Tags === undefined ? {} : { cardV8Tags }),
    ...(cardLoraWeight === undefined ? {} : { cardLoraWeight }),
  };
  return entry;
}

function load(): readonly CharacterEntry[] {
  const list: CharacterEntry[] = [];
  for (const rel of FILES) {
    const rows = readList(rel);
    rows.forEach((row, index) => list.push(parseCharacterEntry(row, `${rel}[${index}]`)));
  }
  const keys = new Set<string>();
  const matches = new Map<string, string>();
  for (const entry of list) {
    if (keys.has(entry.key)) fail(`key 重复：${entry.key}`);
    keys.add(entry.key);
    for (const alias of [entry.key, ...entry.match]) {
      const normalized = normalizeKey(alias);
      if (!normalized) fail(`${entry.key} 的 match 含空串`);
      const owner = matches.get(normalized);
      if (owner !== undefined && owner !== entry.key) fail(`match 冲突：「${alias}」同时属于 ${owner} 与 ${entry.key}`);
      matches.set(normalized, entry.key);
    }
  }
  return list;
}

export const CHARACTERS: readonly CharacterEntry[] = load();

const BY_KEY = new Map(CHARACTERS.map((entry) => [entry.key, entry]));

/** 按 key 精确（归一化后）取条目，不做模糊。 */
function byKey(raw: string): CharacterEntry | undefined {
  const key = normalizeKey(raw).replace(/ /g, "_");
  return BY_KEY.get(key);
}

/** 编辑距离（只用于短字符串的近似匹配）。 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 0 : 1 - levenshtein(a, b) / max;
}

/** 分数 = max(token 覆盖率, 与 key/name/match 的编辑距离相似度)。 */
function scored(raw: string): Array<{ entry: CharacterEntry; score: number }> {
  const normalized = normalizeKey(raw);
  const tokens = normalized.split(" ").filter((token) => token.length >= 2);
  return CHARACTERS.map((entry) => {
    const hay = [entry.key, entry.name, ...entry.match].map(normalizeKey).filter((item) => item.length >= 2);
    const coverage = tokens.length === 0 ? 0 : tokens.filter((token) => hay.some((item) => item.includes(token))).length / tokens.length;
    // 近似匹配只接受少量编辑（≤4 字最多 1 步，≥5 字最多 2 步），防止短词互相误配（如 wing 误配 hina、garden 误配 eden）。
    const closest = normalized.length < 2 || hay.length === 0
      ? 0
      : Math.max(...hay.map((item) => {
        const maxLen = Math.max(normalized.length, item.length);
        const maxDist = maxLen <= 4 ? 1 : 2;
        const distance = levenshtein(normalized, item);
        return distance <= maxDist ? 1 - distance / maxLen : 0;
      }));
    return { entry, score: Math.max(coverage, closest) };
  }).sort((a, b) => b.score - a.score);
}

/**
 * 三级匹配：key 精确 → match 精确 → 模糊（覆盖率 ≥0.5 且唯一最高分）。
 * 模糊分并列或不足时返回 undefined，由调用方给候选，绝不猜。
 */
export function findCharacter(raw: string): CharacterEntry | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const exactKey = byKey(text);
  if (exactKey) return exactKey;
  const normalized = normalizeKey(text);
  const exactMatch = CHARACTERS.find((entry) => entry.match.some((alias) => normalizeKey(alias) === normalized));
  if (exactMatch) return exactMatch;
  const ranked = scored(text).filter((row) => row.score >= 0.5);
  if (ranked.length === 0) return undefined;
  if (ranked.length > 1 && ranked[0].score === ranked[1].score) return undefined;
  return ranked[0].entry;
}

/** 候选：按同一分数排序，永远不猜，只用于「没找到，是不是这个」的回执。 */
export function suggestCharacters(raw: string, limit = 3): readonly CharacterEntry[] {
  return scored(raw)
    .filter((row) => row.score > 0)
    .slice(0, limit)
    .map((row) => row.entry);
}

/** 同角色皮肤判断：AI 娘同用合集 LoRA 按 key 前缀归组，其余按同组同 LoRA 或同前缀归组。 */
export function isSameCharacterSkin(a: CharacterEntry, b: CharacterEntry): boolean {
  if (a.group !== b.group || a.group === "style") return false;
  if (a.group !== "aigirls" && a.lora === b.lora) return true;
  const baseA = a.key.split("_")[0]!;
  const baseB = b.key.split("_")[0]!;
  return baseA.length >= 3 && baseA === baseB;
}

/** 同一角色的所有皮肤条目（保持词表顺序，含自身）。 */
export function sameCharacterSkins(entry: CharacterEntry): readonly CharacterEntry[] {
  if (entry.group === "style") return [entry];
  return CHARACTERS.filter((item) => isSameCharacterSkin(entry, item));
}

/**
 * 搜角色 / 皮肤：命中基础皮肤（或同角色首个条目）时返回该角色全部皮肤；命中特定非基础皮肤或画风时只返回该条。
 */
export function findCharacters(raw: string): readonly CharacterEntry[] {
  const entry = findCharacter(raw);
  if (!entry) return [];
  if (entry.group === "style") return [entry];
  const skins = sameCharacterSkins(entry);
  if (skins.length <= 1) return [entry];
  // 用户明确搜具体非基础皮肤（如 astra_yao_chandelier / 遐蝶 幻蝶）时只返该皮肤；搜基础名（如 遐蝶 / 耀嘉音 / 优香）时返回全部皮肤
  return entry.key === skins[0]!.key ? skins : [entry];
}

/** 仅承载角色基础身份 / 头部外观的段（标题以「触发词」或「基础外观」开头），不算服装。 */
export function isBaseSection(section: CharacterSection): boolean {
  return /^(触发词|基础外观)/.test(normalizeSectionKey(section.title));
}

/** 仅承载鞋 / 脚部提示词的独立段（标题以「鞋」开头），避免强制拼进服饰段导致构图锁死全身。 */
export function isFootwearSection(section: CharacterSection): boolean {
  return /^鞋/.test(normalizeSectionKey(section.title));
}

/** 服装段：跳过基础身份段与独立鞋段，保持词表顺序。 */
export function outfitSections(entry: CharacterEntry): readonly CharacterSection[] {
  return entry.sections.filter((section) => !isBaseSection(section) && !isFootwearSection(section));
}

/** 默认服装段：优先标题为「默认服装」的段，否则首个服装段；角色没有任何服装段时为 undefined。 */
export function defaultClothesSection(entry: CharacterEntry): CharacterSection | undefined {
  const outfits = outfitSections(entry);
  return outfits.find((section) => normalizeSectionKey(section.title) === normalizeSectionKey(requireMessage(undefined, "char_default_clothes_title"))) ?? outfits[0];
}

/** 独立鞋段查找：优先「鞋 / 默认服装」，否则首个鞋段；无独立鞋段返回 undefined。 */
export function findShoeSection(entry: CharacterEntry): CharacterSection | undefined {
  const shoes = entry.sections.filter(isFootwearSection);
  if (shoes.length === 0) return undefined;
  return shoes.find((section) => normalizeSectionKey(section.title) === normalizeSectionKey(requireMessage(undefined, "char_shoes_default_title"))) ?? shoes[0];
}

/** 在给定段列表里命中一段：先精确比标题（去装饰符号）与 alias，再按 token 覆盖率匹配；歧义时不猜。 */
function matchSection(sections: readonly CharacterSection[], raw: string): CharacterSection | undefined {
  const normalized = normalizeSectionKey(raw);
  if (normalized.length < 2) return undefined;
  const byTitle = sections.find((section) => normalizeSectionKey(section.title) === normalized);
  if (byTitle) return byTitle;
  const byAlias = sections.find((section) => section.alias?.some((alias) => normalizeSectionKey(alias) === normalized));
  if (byAlias) return byAlias;
  const tokens = normalized.split(" ").filter((token) => token.length >= 3);
  if (tokens.length === 0) return sections.find((section) => normalizeSectionKey(section.title).includes(normalized));
  let best: CharacterSection | undefined;
  let bestHits = 0;
  let tie = false;
  for (const section of sections) {
    const hay = normalizeSectionKey([section.title, ...(section.alias ?? [])].join(" "));
    const hits = tokens.filter((token) => hay.includes(token)).length;
    if (hits > bestHits) { best = section; bestHits = hits; tie = false; }
    else if (hits === bestHits && hits > 0) tie = true;
  }
  return bestHits > 0 && !tie ? best : undefined;
}

/** 命中条目内的某一段（含人物基础段与鞋段）。 */
export function findSection(entry: CharacterEntry, raw: string): CharacterSection | undefined {
  return matchSection(entry.sections, raw);
}

/** 底模名归一化（trim + lower-case），用于与后端 loraFamily 对齐。 */
export function normalizeLoraFamily(base: string): string {
  return base.trim().toLowerCase();
}

/** 按 backendId → loraFamily → legacy base 优先级解析条目的 LoRA 文件与权重。 */
export function resolveEntryLora(entry: CharacterEntry, target: LoraTarget): ResolvedLora | undefined {
  const loras = entry.loras;
  if (loras) {
    const byBackend = Object.hasOwn(loras, target.backendId) ? loras[target.backendId] : undefined;
    if (byBackend) return { file: byBackend.file, weight: byBackend.weight ?? entry.weight };
    const byFamily = Object.hasOwn(loras, target.loraFamily) ? loras[target.loraFamily] : undefined;
    if (byFamily) return { file: byFamily.file, weight: byFamily.weight ?? entry.weight };
  }
  const targetFamily = normalizeLoraFamily(target.loraFamily);
  if (targetFamily && normalizeLoraFamily(entry.base) === targetFamily) {
    return { file: entry.lora, weight: entry.weight };
  }
  return undefined;
}

/** 去掉 tags 串尾部多余逗号 / 空白。 */
function trimTags(tags: string): string {
  return tags.replace(/[,\s]+$/, "").trim();
}

/** 角色主触发词（inject 第一段），如 ElysiaHi3 / EdenHi3。 */
function mainTrigger(entry: CharacterEntry): string {
  return (entry.inject.split(",")[0] ?? "").trim().toLowerCase();
}

/**
 * 多段合并注入串（人物 / 衣服 / 鞋按传入顺序组合，调用方已按段去重）：
 *  - 首段 tags 已以角色主触发词开头（如 `ElysiaHi3, Ely_Fiv, …`）→ 以该段起手，后续各段直接追加，不重复拼 entry.inject；
 *  - 否则（分部位 / 默认服装 / 鞋段）→ `trimTags(entry.inject)` 起手，依次追加各段 `trimTags(section.tags)`。
 */
export function sectionsInject(entry: CharacterEntry, sections: readonly CharacterSection[]): string {
  if (sections.length === 0) return entry.inject;
  const [first, ...rest] = sections;
  const firstTags = trimTags(first.tags);
  const trigger = mainTrigger(entry);
  const parts = trigger && firstTags.toLowerCase().startsWith(trigger) ? [firstTags] : [trimTags(entry.inject), firstTags];
  for (const section of rest) parts.push(trimTags(section.tags));
  return parts.join(", ");
}

/** 指定单个服装段的机械注入串（`sectionsInject` 的单段特例，保持旧签名）。 */
export function sectionInject(entry: CharacterEntry, section: CharacterSection): string {
  return sectionsInject(entry, [section]);
}

/** draw 的角色部件选项：`clothes` / `shoes` 各自独立开关（永远默认 false = 只注人物特征）。 */
export interface CharacterPartsOptions {
  readonly clothes?: boolean;
  readonly shoes?: boolean;
}

export type CharacterPartsLookup =
  | { readonly ok: true; readonly entry: CharacterEntry; readonly resolved: ResolvedCharacter }
  | { readonly ok: false; readonly reason: "character" };

/**
 * draw 用：解析角色实体 + 可选「衣服 / 鞋」；每个皮肤都是独立角色条目（1 皮肤 = 1 条目，含人物 / 衣服 / 鞋三套触发词）。
 *  - 两项全省略 = 只注 entry.inject（人物特征），不注衣服和鞋；
 *  - `clothes: true` → 注入该条目的「默认服装」段（无服装段静默跳过）；缺省 false；
 *  - `shoes: true` → 注入该条目的「鞋 / 默认服装」段（无鞋段静默跳过）；缺省 false。
 * 注入顺序固定为 [衣服段?, 鞋段?]，经 sectionsInject 合并。
 */
export function resolveCharacterParts(key: string, target: LoraTarget, opts: CharacterPartsOptions = {}): CharacterPartsLookup {
  const entry = byKey(key);
  if (!entry || entry.group === "style") return { ok: false, reason: "character" };
  const sections: CharacterSection[] = [];
  if (opts.clothes === true) {
    const clothesSection = defaultClothesSection(entry);
    if (clothesSection) sections.push(clothesSection);
  }
  if (opts.shoes === true) {
    const shoeSection = findShoeSection(entry);
    if (shoeSection) sections.push(shoeSection);
  }
  const inject = sectionsInject(entry, sections);
  const lora = resolveEntryLora(entry, target);
  return { ok: true, entry, resolved: lora === undefined ? { inject } : { inject, lora } };
}

/** draw 用：按目标后端/模型族解析角色注入词与可选 LoRA（可带 clothes / shoes）；未知角色或 style 组返回 undefined。 */
export function resolveCharacter(key: string, target: LoraTarget, opts?: CharacterPartsOptions): ResolvedCharacter | undefined {
  const lookup = resolveCharacterParts(key, target, opts);
  return lookup.ok ? lookup.resolved : undefined;
}

/** draw 用：按目标后端/模型族解析风格可选 LoRA；未知或角色组返回 undefined。 */
export function resolveStyle(key: string, target: LoraTarget): ResolvedStyle | undefined {
  const entry = byKey(key);
  if (!entry || entry.group !== "style") return undefined;
  const lora = resolveEntryLora(entry, target);
  return lora === undefined ? {} : { lora };
}

/** draw 用：角色 LoRA 的文件名、机械注入串与表内预设权重；style 组不可当角色挂。 */
export function loraBook(key: string): { file: string; inject: string; weight: number } | undefined {
  const entry = byKey(key);
  if (!entry || entry.group === "style") return undefined;
  return { file: entry.lora, inject: entry.inject, weight: entry.weight };
}

/** draw 用：风格 LoRA 的文件名与表内权重；角色组不可当风格挂。 */
export function styleBook(key: string): { file: string; weight: number } | undefined {
  const entry = byKey(key);
  if (!entry || entry.group !== "style") return undefined;
  return { file: entry.lora, weight: entry.weight };
}

/** tags 用：总表（可只列一组），顺序固定为 ai-girls → honkai3rd → styles。 */
export function listCharacters(group?: EntryGroup): readonly CharacterEntry[] {
  return group === undefined ? CHARACTERS : CHARACTERS.filter((entry) => entry.group === group);
}

export function characterKeys(): readonly string[] {
  return CHARACTERS.filter((entry) => entry.group !== "style").map((entry) => entry.key);
}

export function styleKeys(): readonly string[] {
  return CHARACTERS.filter((entry) => entry.group === "style").map((entry) => entry.key);
}

const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff]/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 角色条目是否命中查询文本（供本地画图目录与云端 drawer 按需召回共用的无副作用纯函数）：
 * 中文别名按子串包含（rawLower），英文别名按词边界（normQuery），任一 key / name / match 命中即真。
 */
export function entryMatchesQuery(entry: CharacterEntry, rawLower: string, normQuery: string): boolean {
  const candidates = [entry.key, entry.name, ...entry.match];
  for (const raw of candidates) {
    const aliasLower = raw.normalize("NFKC").toLowerCase().trim();
    if (!aliasLower) continue;
    if (CJK_CHAR_RE.test(aliasLower)) {
      if (rawLower.includes(aliasLower)) return true;
      continue;
    }
    const aliasNorm = normalizeKey(aliasLower);
    if (aliasNorm.length < 2) continue;
    if (new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(aliasNorm)}(?:$|[^a-z0-9])`).test(normQuery)) {
      return true;
    }
  }
  return false;
}

/** 按需召回选项：excludeKeys = 已落盘角色卡 key（避免与角色卡目录重复）；loraTarget = 只返回在该目标下有可用 LoRA 的条目。 */
export interface RecallCharactersOptions {
  readonly excludeKeys?: ReadonlySet<string>;
  readonly loraTarget?: LoraTarget;
  readonly maxResults?: number;
}

const RECALL_MAX_RESULTS = 16;

/**
 * 按查询文本召回「无角色卡但有可用 LoRA」的角色候选（无副作用纯函数，保护 systemPrompt 前缀缓存）：
 *  - 命中语义同 buildAnimaCatalogVars：entryMatchesQuery + 同角色多皮肤联带（`key.startsWith(mk + "_")` 及其反向）；
 *  - 排除 style 组与 excludeKeys；loraTarget 给定时只返回 resolveEntryLora 可解析的条目；
 *  - 保持词表顺序，最多 maxResults 条（默认 16）。
 */
export function recallCharactersForQuery(queryText: string, opts: RecallCharactersOptions = {}): readonly CharacterEntry[] {
  const rawLower = queryText.normalize("NFKC").toLowerCase();
  const normQuery = normalizeKey(queryText);
  const excludeKeys = opts.excludeKeys;
  const candidates = CHARACTERS.filter((entry) => entry.group !== "style" && !excludeKeys?.has(entry.key));
  const matchedKeys = new Set<string>();
  for (const entry of candidates) {
    if (entryMatchesQuery(entry, rawLower, normQuery)) matchedKeys.add(entry.key);
  }
  if (matchedKeys.size === 0) return [];
  const isRecalled = (key: string): boolean => {
    if (matchedKeys.has(key)) return true;
    for (const mk of matchedKeys) {
      if (key.startsWith(`${mk}_`) || mk.startsWith(`${key}_`)) return true;
    }
    return false;
  };
  const maxResults = opts.maxResults ?? RECALL_MAX_RESULTS;
  const out: CharacterEntry[] = [];
  for (const entry of candidates) {
    if (!isRecalled(entry.key)) continue;
    if (opts.loraTarget !== undefined && resolveEntryLora(entry, opts.loraTarget) === undefined) continue;
    out.push(entry);
    if (out.length >= maxResults) break;
  }
  return out;
}
