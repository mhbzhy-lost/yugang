/**
 * DeltaMix 3.8B Q35 V6 的 SFW / NSFW 双模式配置（纯函数，零 I/O）。
 *
 * Q35 走 `AnimaQ35V3Prompt` 链路：正向 = 0.6B 原生 CLIP 锚定 tag 区 + Qwen 3.5 4B 接管 `Description:` 自然语言区。
 * 默认（SFW）模式下模型自带一套「去油 / 平涂」偏好，会把裸露与性行为画面压成保守构图；
 * NSFW 模式下需要：
 *  - 剥掉正向槽（含 `pos`）里游离的 `explicit` 评级 tag（Q35 的评级词会反向压制敏感画面；只剥正向，不篡改用户显式 `neg:`）；
 *  - 正向尾压固定挂 `flat colors, masterpiece, absurdres`（风格尾压恒在最后，落在 `Description:` 之后）；
 *  - 负向换成「去油」基线，并按正向文案的真实诉求逐词避让（模型已经要画的东西不进负向）。
 *
 * 判定顺序：显式 `nsfw` 开关（true 强制开 / false 强制关）→ 核心 tag 回落识别（prompt / description / role.inject）。
 */
import type { DrawPromptProfile } from "../types.ts";

/** NSFW 模式正向尾压（恒在最后，落在 `Description:` 之后）。 */
export const Q35_NSFW_STYLE_SUFFIX = "flat colors, masterpiece, absurdres";

/** NSFW 模式负向去油基线（冲突避让后逐词剔除，剩余词保持原序）。 */
export const Q35_NSFW_NEGATIVE_TOKENS: readonly string[] = [
  "worst quality",
  "low quality",
  "score_1",
  "score_2",
  "score_3",
  "blurry",
  "jpeg artifacts",
  "sketch",
  "pubic hair",
  "old",
  "early",
  "mature female",
  "adult female",
  "dark theme",
  "large breasts",
  "shiny skin",
  "comic",
];

/** 匹配前统一把下划线与连字符转空格：Danbooru tag 常写成 `completely_nude` / `doggy_style`，英文复合词常写成 `nude-colored` / `doggy-style`。 */
function normalizeForMatch(text: string): string {
  return text.replace(/[_-]+/g, " ");
}

/**
 * 核心 tag 回落识别：`nude` / `naked` 带负向前瞻，避免误触 `nude lipstick` / `nude-colored dress` / `naked branches` 等 SFW 修饰词与惯用语。
 */
const NSFW_TRIGGER_RE =
  /\b(?:nsfw|explicit|completely\s+nude|full\s+nude|fully\s+nude|naked(?!\s+(?:branches?|trees?|flame|eye|eyes|truth|wire|bulb|light|walls?))|topless|bottomless|nipples?|pussy|penis|vagina|testicles?|crotch|pubic|sex|anal|oral|cum|cumshot|orgasm|erection|erect\s+penis|intercourse|fellatio|cunnilingus|paizuri|handjob|footjob|masturbat\w*|penetration|doggy\s+style|doggystyle|cowgirl(?:\s+position)?|missionary|upright\s+straddle|spread\s+pussy|nsfw\s+outfit|nude(?!\s+(?:lipstick|lip|lips|nails?|makeup|polish|shoes?|heels?|stockings?|pantyhose|tights?|dress|blouse|shirt|sweater|coat|jacket|skirt|top|color|colour|colored|coloured|tone|toned|shade|palette|pink|beige|brown|tan)))\b/i;

/** 负向词 → 正向文案里「模型已经要画这个」的冲突模式（命中即从负向基线摘掉该词）。 */
const CONFLICT_GUARDS: ReadonlyArray<readonly [token: string, guard: RegExp]> = [
  ["pubic hair", /\bpubic\s+hair\b/i],
  ["shiny skin", /\b(?:shiny|oily|glossy|glistening)\s+skin\b/i],
  ["large breasts", /\b(?:large|huge|gigantic|hyper|big)\s+breasts\b/i],
  ["mature female", /\b(?:mature\s+female|mature\s+woman|milf)\b/i],
  ["adult female", /\b(?:adult\s+female|adult\s+woman|mature\s+female|milf)\b/i],
  ["dark theme", /\b(?:dark\s+theme|dark\s+background|night|night\s+sky|moonlight|dim\s+lighting|candlelight|neon\s+lights?|darkness)\b/i],
  ["comic", /\b(?:comic|manga|4koma|greyscale|grayscale)\b/i],
  ["sketch", /\b(?:sketch|lineart|line\s+art|monochrome|pencil\s+drawing)\b/i],
];

/**
 * 游离评级 tag 判定：整体为 `explicit` / `(explicit)` / `(explicit:1.2)`，不含 `inexplicit` 之类的前后缀变体。
 * 括号必须严格配对——`(explicit, completely nude:1.1)` / `(sex, explicit)` 按逗号切出的半边括号段（`(explicit` / `explicit)`）一律不剥。
 */
function isExplicitRatingToken(part: string): boolean {
  const trimmed = part.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("(") !== trimmed.endsWith(")")) return false;
  let inner = trimmed;
  while (inner.startsWith("(") && inner.endsWith(")")) inner = inner.slice(1, -1).trim();
  return /^explicit(?::[0-9.]+)?$/i.test(inner);
}

export interface Q35NsfwDetectInput {
  readonly nsfw?: boolean;
  readonly prompt: string;
  readonly description?: string;
  readonly pos?: string;
  readonly roleInject?: string;
}

/** 判定本次 Q35 画图是否走 NSFW 双模式：显式开关优先，否则核心 tag 回落识别。 */
export function isQ35NsfwRequest(input: Q35NsfwDetectInput): boolean {
  if (input.nsfw !== undefined) return input.nsfw;
  const text = normalizeForMatch([input.prompt, input.description, input.pos, input.roleInject].filter((part): part is string => !!part).join(", "));
  return NSFW_TRIGGER_RE.test(text);
}

/** 剥掉一段文本里游离的 `explicit` 评级 tag（按逗号切段、丢弃命中段、其余以 `, ` 重拼）。 */
export function stripExplicitRatingTag(text: string): string {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !isExplicitRatingToken(part))
    .join(", ");
}

/** 生成 NSFW 负向去油基线：逐词检查正向文案，命中冲突模式的词摘掉，其余保持原序。 */
export function buildQ35NsfwNegative(positiveText: string): string {
  const normalized = normalizeForMatch(positiveText);
  return Q35_NSFW_NEGATIVE_TOKENS.filter((token) => {
    const guard = CONFLICT_GUARDS.find(([candidate]) => candidate === token)?.[1];
    return guard ? !guard.test(normalized) : true;
  }).join(", ");
}

export interface Q35NsfwProfileInput extends Q35NsfwDetectInput {
  readonly promptProfile?: DrawPromptProfile;
}

export interface Q35NsfwProfileResult {
  readonly active: boolean;
  readonly promptProfile?: DrawPromptProfile;
}

/** 只取调用方**已定义**的字段（undefined 不覆盖 Q35 NSFW 默认）。 */
function definedProfileFields(profile: DrawPromptProfile | undefined): DrawPromptProfile {
  if (!profile) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(profile)) {
    if (value !== undefined) out[key] = value;
  }
  return out as DrawPromptProfile;
}

/** 解析 NSFW 生效后的 promptProfile：默认 去油负向 + 平涂尾压，调用方已定义字段覆盖默认。 */
export function resolveQ35NsfwProfile(input: Q35NsfwProfileInput): Q35NsfwProfileResult {
  const active = isQ35NsfwRequest(input);
  if (!active) {
    const passthrough = definedProfileFields(input.promptProfile);
    return Object.keys(passthrough).length > 0 ? { active, promptProfile: passthrough } : { active };
  }
  const positiveText = [input.prompt, input.description, input.pos, input.roleInject].filter((part): part is string => !!part).join(", ");
  const base: DrawPromptProfile = {
    qualityPrefix: "",
    styleSuffix: Q35_NSFW_STYLE_SUFFIX,
    negativeBaseline: buildQ35NsfwNegative(positiveText),
  };
  return { active, promptProfile: { ...base, ...definedProfileFields(input.promptProfile) } };
}

export interface Q35NsfwSlotsInput extends Q35NsfwProfileInput {
  readonly description: string;
  readonly body: readonly (string | undefined)[];
  readonly pos?: string;
}

export interface Q35NsfwSlots {
  readonly active: boolean;
  readonly body: readonly (string | undefined)[];
  readonly pos?: string;
  readonly afterSuffix: readonly string[];
  readonly promptProfile?: DrawPromptProfile;
}

/**
 * 解析 Q35 双槽：SFW 原样返回；NSFW 时对 tag 区与 `pos` 直通词都剥掉游离 `explicit`，
 * 且无 `description` 时把 `pos` 并入正文（保证 `styleSuffix` 恒为最后尾压，不落到自然语言槽）。
 */
export function resolveQ35NsfwSlots(input: Q35NsfwSlotsInput): Q35NsfwSlots {
  const profile = resolveQ35NsfwProfile(input);
  const hasDescription = input.description.trim().length > 0;
  if (!profile.active) {
    return {
      active: false,
      body: input.body,
      ...(input.pos !== undefined ? { pos: input.pos } : {}),
      afterSuffix: hasDescription ? [] : input.pos !== undefined ? [input.pos] : [],
      ...(profile.promptProfile ? { promptProfile: profile.promptProfile } : {}),
    };
  }
  const cleanBody = input.body.map((segment) => (segment === undefined ? undefined : stripExplicitRatingTag(segment)));
  const cleanPos = input.pos === undefined ? undefined : stripExplicitRatingTag(input.pos);
  if (hasDescription) {
    return {
      active: true,
      body: cleanBody,
      ...(cleanPos !== undefined ? { pos: cleanPos } : {}),
      afterSuffix: [],
      ...(profile.promptProfile ? { promptProfile: profile.promptProfile } : {}),
    };
  }
  return {
    active: true,
    body: cleanPos === undefined ? cleanBody : [...cleanBody, cleanPos],
    afterSuffix: [],
    ...(profile.promptProfile ? { promptProfile: profile.promptProfile } : {}),
  };
}
