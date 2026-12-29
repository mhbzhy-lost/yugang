/** 共享的画图参数校验、模型/词表解析与 ComfyUI 图装配（供 draw 工具与 /draw 机械命令共用）。 */
import { requireMessage, renderPromptMessage, renderTemplate } from "../../prompt/index.ts";
import { resolveCharacterParts, resolveStyle, type CharacterPartsOptions, type LoraTarget } from "../characters.ts";
import { appendDescriptionSegment, joinPromptSegments, stripDescriptionPrefix, stripTrailingTagPunct } from "./backends/anima-primitives.ts";
import { DEFAULT_DRAW_BACKEND } from "./backends/ids.ts";
import { getDrawBackend } from "./backends/registry.ts";
import type {
  DrawBackend,
  DrawBuiltGraph,
  DrawLoraRef,
  DrawMode,
  DrawMultiFraming,
  DrawMultiLayout,
  DrawMultiPart,
  DrawMultiPlacement,
  DrawRatio,
  DrawRoleInput,
} from "./backends/types.ts";
import { DRAW_MODELS, isTagOnlyDrawBackend, resolveDrawModel } from "./models.ts";

export interface DrawArgs {
  prompt: string;
  /** 可选：英文自然语言画面描述区（双槽第二槽）；由宿主按底模机械拼接，纯 tag 底模禁传。 */
  description?: string;
  layout_prompt?: string;
  model?: string;
  style?: string;
  ratio?: string;
  hd?: boolean;
  fast?: boolean;
  ref?: string;
  character?: string;
  /** 可选：true = 注入该角色皮肤的衣服段（默认服装）；永远默认 false，只注人物特征。必须搭配 character。 */
  clothes?: boolean;
  /** 可选：true = 注入该角色皮肤的鞋段（无独立鞋段静默跳过）；默认 false。必须搭配 character。 */
  shoes?: boolean;
  /** 角色卡模式：已落盘角色卡 key 列表（1–3 个），与 RS 双人 characters 严格分开。 */
  cardCharacters?: readonly string[];
  characters?: DrawMultiPartInput[];
  layout?: DrawMultiLayout;
  framing?: DrawMultiFraming;
  spacing?: "together" | "apart";
  placement?: DrawMultiPlacement;
  /** 可选：R18 裸露 / 露点 / 性行为画面传 true，启用底模专属 NSFW 去油配置；日常 SFW 省略。 */
  nsfw?: boolean;
}

/** 双人管线单侧输入：可选角色 key + 可选 clothes / shoes + 必填外貌描述。 */
export interface DrawMultiPartInput extends CharacterPartsOptions {
  character?: string;
  description: string;
}

export interface ValidateDrawArgsOptions {
  /** false 时显式禁止 ref 改图参数（如 /draw 机械命令）；默认 true。 */
  allowRef?: boolean;
  /** prompt 字数上限，缺省 1000；/draw-direct 直通词放宽到 4000。 */
  maxPromptLength?: number;
}

export interface ResolveDrawOptions extends ValidateDrawArgsOptions {
  messages: Record<string, string>;
  drawBackend?: () => string;
  drawBackends?: ReadonlyMap<string, DrawBackend>;
  /** true 时仅允许 loraFamily === "anima" 的底模；model 缺省且默认后端非 anima 时回落 DEFAULT_DRAW_BACKEND。 */
  animaOnly?: boolean;
}

export interface ResolvedDrawRequest {
  readonly backend: DrawBackend;
  readonly mode: DrawMode;
  readonly isFast: boolean;
  readonly positive: string;
  /** 已 trim 的英文自然语言画面描述（空串视为未传）；拼接方式由 buildDrawGraph 按底模决定。 */
  readonly description?: string;
  readonly layoutPrompt?: string;
  readonly width: number;
  readonly height: number;
  readonly hd: boolean;
  readonly resolvedModelFile?: string;
  readonly role?: DrawRoleInput;
  readonly style?: DrawLoraRef;
  readonly parts?: readonly DrawMultiPart[];
  readonly cardCharacters?: readonly string[];
  readonly layout?: DrawMultiLayout;
  readonly framing?: DrawMultiFraming;
  readonly spacing?: "together" | "apart";
  readonly placement?: DrawMultiPlacement;
  readonly nsfw?: boolean;
}

/** buildDrawGraph 的运行时注入项：ref 图名、角色卡参考图/轻 LoRA/tag 与入站 `pos:` / `neg:` 直通词（与 BypassPayload 同形）。 */
export interface BuildDrawGraphRuntime {
  readonly refInputName?: string;
  readonly cardRefNames?: readonly string[];
  readonly cardLoras?: readonly DrawLoraRef[];
  readonly cardPromptTags?: readonly string[];
  readonly pos?: string;
  readonly neg?: string;
}

const MODE_LABELS: Readonly<Record<DrawMode, string>> = {
  single: requireMessage(undefined, "draw_mode_single"),
  fast: requireMessage(undefined, "draw_mode_fast"),
  chat: requireMessage(undefined, "draw_mode_chat"),
  ref: requireMessage(undefined, "draw_mode_ref"),
  multi: requireMessage(undefined, "draw_mode_multi"),
};

/** 以字面 `Description:` 分隔 tag 区与自然语言区的底模（AnimaQ35V3Prompt 链路）；其余自然语言底模机械用 `. ` 衔接。 */
export const DESCRIPTION_SEPARATOR_BACKEND_IDS: readonly string[] = ["anima3.8b-q35"];

export function usesDescriptionSeparator(backendId: string): boolean {
  return DESCRIPTION_SEPARATOR_BACKEND_IDS.includes(backendId);
}

/**
 * 纯 tag 底模收到非空 description 的英文自纠错：planLocalDraw / prepareCloudDrawArgs 的硬闸、resolveDrawRequest 与
 * assembleDrawPrompt 共用同一文案，让模型去掉 description、把画面改写成简洁 Danbooru tag 填进 prompt。
 */
export function tagOnlyDescriptionError(backendId?: string): Error {
  const key = backendId === undefined
    ? undefined
    : [...DRAW_MODELS.values()].find((spec) => spec.backendId === backendId)?.key ?? backendId;
  const subject = key ? renderPromptMessage(undefined, "draw_err_tag_only_subject_model", { key }) : requireMessage(undefined, "draw_err_tag_only_subject");
  return new Error(renderPromptMessage(undefined, "draw_err_tag_only", { subject }));
}

/** description 槽校验：非字符串拒绝；null / trim 后空串视为未传；长度上限缺省 2000（超长复用 draw_prompt 文案）。 */
function validateDescription(description: unknown, messages: Record<string, string>, maxPromptLength?: number): string | undefined {
  if (description === undefined || description === null) return undefined;
  if (typeof description !== "string") throw new Error(messages["draw_description_type"] ?? "draw_description_type");
  const trimmed = description.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > (maxPromptLength ?? 2000)) throw new Error(messages["draw_prompt"] ?? "draw_prompt");
  return trimmed;
}

/** 单字段兜底改写点：句号前不是数字 / 句号（避开 `1.5` 小数与 `...` 省略号），句号后是空白 + 英文字母开头的句子。 */
const SENTENCE_BOUNDARY_RE = /(?<![0-9.])\.(?!\.)(?=\s+[A-Za-z])/;
const HAS_DESCRIPTION_LABEL_RE = /\bdescription\s*:/i;

/**
 * 双槽解析（纯函数）：显式 `description` 非空时直接采用（去掉误写的 `Description:` 前缀），`prompt` 整体作 tag 区；
 * 否则对单字段 `prompt` 做兜底——尚无 `Description:` 且含 `<tag 区>. <英文句子>` 时，把首个可改写的句号拆成两槽；
 * 纯 tag、自带 `Description:`、只有小数 / 省略号的 prompt 原样保持单槽。
 */
export function resolveDescriptionSlots(
  prompt: string,
  description?: string,
): { readonly tags: string; readonly description?: string } {
  const tags = prompt.trim();
  const explicit = typeof description === "string" ? stripDescriptionPrefix(description) : "";
  if (explicit) return { tags, description: explicit };
  if (!tags || HAS_DESCRIPTION_LABEL_RE.test(tags)) return { tags };
  const boundary = SENTENCE_BOUNDARY_RE.exec(tags);
  if (!boundary) return { tags };
  const head = stripTrailingTagPunct(tags.slice(0, boundary.index));
  const tail = tags.slice(boundary.index + 1).trim();
  return head && tail ? { tags: head, description: tail } : { tags };
}

/**
 * 机械分槽拼接（纯函数）：按底模把「核心 tag 区」与「英文自然语言画面描述区」拼成最终正向提示词正文。
 *  - 双槽分隔底模（anima3.8b-q35）：`<tags>, Description: <description>`；未传 description 时走单字段兜底改写；
 *  - 其它自然语言底模：`<tags>. <description>`；description 为空时原样返回 prompt（100% 不变）；
 *  - 纯 tag 底模传了 description：抛英文自纠错（与 planLocalDraw / prepareCloudDrawArgs 的硬闸同一文案）。
 */
export function assembleDrawPrompt(backendId: string, prompt: string, description?: string): string {
  const tags = prompt.trim();
  if (usesDescriptionSeparator(backendId)) {
    const slots = resolveDescriptionSlots(tags, description);
    return slots.description ? joinPromptSegments(appendDescriptionSegment([slots.tags], slots.description)) : slots.tags;
  }
  const desc = typeof description === "string" ? stripDescriptionPrefix(description) : "";
  if (!desc) return prompt;
  if (isTagOnlyDrawBackend(backendId)) throw tagOnlyDescriptionError(backendId);
  return `${stripTrailingTagPunct(tags)}. ${desc}`;
}

/** 基础参数形态与互斥校验（纯函数，无副作用）。 */
export function validateDrawArgs(
  args: DrawArgs,
  messages: Record<string, string>,
  opts: ValidateDrawArgsOptions = {},
): { positive: string; layoutPrompt?: string; description?: string } {
  const positive = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (typeof args.prompt !== "string" || positive.length > (opts.maxPromptLength ?? 1000)) {
    throw new Error(messages["draw_prompt"] ?? "draw_prompt");
  }
  const description = validateDescription(args.description, messages, opts.maxPromptLength);
  const maxLayoutLength = opts.maxPromptLength ?? 2000;
  let layoutPrompt: string | undefined;
  if (args.layout_prompt !== undefined) {
    if (typeof args.layout_prompt !== "string") {
      throw new Error(messages["draw_layout_prompt"] ?? "draw_layout_prompt");
    }
    const trimmedLayout = args.layout_prompt.trim();
    if (!trimmedLayout || trimmedLayout.length > maxLayoutLength) {
      throw new Error(messages["draw_layout_prompt"] ?? "draw_layout_prompt");
    }
    layoutPrompt = trimmedLayout;
  }
  if (args.hd !== undefined && typeof args.hd !== "boolean") {
    throw new Error(messages["draw_hd"] ?? "draw_hd");
  }
  if (args.fast !== undefined && typeof args.fast !== "boolean") {
    throw new Error(messages["draw_fast"] ?? "draw_fast");
  }
  if (args.nsfw !== undefined && args.nsfw !== null && typeof args.nsfw !== "boolean") {
    throw new Error(messages["draw_nsfw"] ?? "draw_nsfw");
  }
  if (args.model !== undefined && typeof args.model !== "string") {
    throw new Error(messages["draw_model_type"] ?? "draw_model_type");
  }
  if (args.character !== undefined && typeof args.character !== "string") {
    throw new Error(messages["draw_character_type"] ?? "draw_character_type");
  }
  assertCharacterParts(args, messages);
  if (args.style !== undefined && typeof args.style !== "string") {
    throw new Error(messages["draw_style_type"] ?? "draw_style_type");
  }
  if (args.ref !== undefined) {
    if (opts.allowRef === false) {
      throw new Error(renderTemplate(messages["draw_mode_unsupported"] ?? "{{mode}}", { mode: MODE_LABELS.ref }));
    }
    if (typeof args.ref !== "string") {
      throw new Error(renderTemplate(messages["draw_ref_type"] ?? "{{ref}}", { ref: String(args.ref) }));
    }
  }
  if (args.fast === true && (args.hd === true || args.characters !== undefined)) {
    throw new Error(messages["draw_fast_scope"] ?? "draw_fast_scope");
  }
  if (args.cardCharacters !== undefined) {
    if (
      !Array.isArray(args.cardCharacters) ||
      args.cardCharacters.length === 0 ||
      args.cardCharacters.length > 3 ||
      args.cardCharacters.some((k) => typeof k !== "string" || !k.trim())
    ) {
      throw new Error(messages["draw_card_characters_type"] ?? "draw_card_characters_type");
    }
    if (args.ref !== undefined) {
      throw new Error(messages["draw_card_ref_conflict"] ?? "draw_card_ref_conflict");
    }
    if (args.character !== undefined || args.characters !== undefined || args.style !== undefined) {
      throw new Error(messages["draw_characters_conflict"] ?? "draw_characters_conflict");
    }
  }
  if (
    (args.framing !== undefined && !["normal", "wide", "very_wide"].includes(args.framing)) ||
    (args.spacing !== undefined && !["together", "apart"].includes(args.spacing)) ||
    (args.layout !== undefined && !["left_right", "top_bottom", "foreground_background"].includes(args.layout)) ||
    (args.placement !== undefined && !["center", "left", "center_left", "center_right", "right"].includes(args.placement))
  ) {
    throw new Error(messages["draw_composition"] ?? "draw_composition");
  }
  if (
    args.characters === undefined &&
    (args.framing !== undefined || args.spacing !== undefined || args.layout !== undefined || args.placement !== undefined)
  ) {
    throw new Error(messages["draw_composition_multi"] ?? "draw_composition_multi");
  }
  if (args.characters !== undefined) {
    if (args.character !== undefined) throw new Error(messages["draw_characters_conflict"] ?? "draw_characters_conflict");
    if (args.style !== undefined || args.ref !== undefined) throw new Error(messages["draw_multi_unsupported"] ?? "draw_multi_unsupported");
    if (!Array.isArray(args.characters) || args.characters.length !== 2) throw new Error(messages["draw_characters_count"] ?? "draw_characters_count");
    if (args.characters.some((part) => !part || typeof part !== "object" || typeof part.description !== "string" || !part.description.trim())) {
      throw new Error(messages["draw_multi_sides"] ?? "draw_multi_sides");
    }
    for (const part of args.characters) {
      if (Object.hasOwn(part, "region")) throw new Error(messages["draw_region_retired"] ?? "draw_region_retired");
      if (part.character !== undefined && typeof part.character !== "string") throw new Error(messages["draw_character_type"] ?? "draw_character_type");
      assertCharacterParts(part, messages);
      if (part.description.length > 800) throw new Error(messages["draw_multi_length"] ?? "draw_multi_length");
    }
  }
  return { positive, ...(layoutPrompt !== undefined ? { layoutPrompt } : {}), ...(description !== undefined ? { description } : {}) };
}

/**
 * 角色部件形态与搭配校验（顶层与双人项共用）：clothes / shoes 只接受布尔；
 * 显式传了 clothes / shoes 却没传 character 直接报错。
 */
function assertCharacterParts(parts: CharacterPartsOptions & { character?: string }, messages: Record<string, string>): void {
  const { character, clothes, shoes } = parts;
  if (clothes !== undefined && typeof clothes !== "boolean") {
    throw new Error(messages["draw_clothes_type"] ?? "draw_clothes_type");
  }
  if (shoes !== undefined && typeof shoes !== "boolean") {
    throw new Error(messages["draw_shoes_type"] ?? "draw_shoes_type");
  }
  if (character === undefined && (clothes !== undefined || shoes !== undefined)) {
    throw new Error(messages["draw_part_requires_character"] ?? "draw_part_requires_character");
  }
}

/** 取出 clothes / shoes 两个角色部件字段（去掉 character / description 等无关键）。 */
function characterPartsOf<T extends CharacterPartsOptions>(source: T): CharacterPartsOptions {
  const { clothes, shoes } = source;
  return { ...(clothes !== undefined ? { clothes } : {}), ...(shoes !== undefined ? { shoes } : {}) };
}

/** 角色 LoRA 解析目标：后端可用 roleLoraFamily 声明精修段可挂的 LoRA 家族（缺省同 loraFamily）。 */
export function roleLoraTargetOf(backend: Pick<DrawBackend, "id" | "loraFamily" | "roleLoraFamily">): LoraTarget {
  return { backendId: backend.id, loraFamily: backend.roleLoraFamily ?? backend.loraFamily };
}

/** 完整解析并校验画图请求（模型/后端/能力/比例/角色/画风），不执行网络与锁操作。 */
export function resolveDrawRequest(args: DrawArgs, opts: ResolveDrawOptions): ResolvedDrawRequest {
  const { messages } = opts;
  const { positive, layoutPrompt, description } = validateDrawArgs(args, messages, { allowRef: opts.allowRef, maxPromptLength: opts.maxPromptLength });

  let backendId: string;
  let modelFile: string | undefined;
  if (args.model !== undefined) {
    const spec = resolveDrawModel(args.model);
    if (!spec) {
      throw new Error(renderTemplate(messages["draw_model_unknown"] ?? "{{key}}", { key: args.model }));
    }
    backendId = spec.backendId;
    modelFile = spec.file;
  } else {
    backendId = opts.drawBackend?.() ?? DEFAULT_DRAW_BACKEND;
    if (opts.animaOnly) {
      const candidate = getDrawBackend(backendId, opts.drawBackends);
      if (!candidate || candidate.loraFamily !== "anima") {
        backendId = DEFAULT_DRAW_BACKEND;
      }
    }
  }

  const backend = getDrawBackend(backendId, opts.drawBackends);
  if (!backend) throw new Error(messages["draw_backend_unknown"] ?? "draw_backend_unknown");
  if (opts.animaOnly && backend.loraFamily !== "anima") {
    throw new Error(renderTemplate(messages["draw_model_unknown"] ?? "{{key}}", { key: args.model ?? backendId }));
  }
  // 纯 tag 底模没有自然语言槽：description 非空一律拒收（英文自纠；/draw-direct 直通词不带 description，不受影响）
  if (description && isTagOnlyDrawBackend(backend.id)) throw tagOnlyDescriptionError(backend.id);

  const resolvedModelFile = modelFile ?? backend.defaultModelFile;

  const mode: DrawMode = args.characters !== undefined ? "multi" : args.ref !== undefined ? "ref" : args.fast === true ? "fast" : "single";
  const isFast = args.fast === true;

  if (!backend.capabilities.modes[mode]) {
    throw new Error(renderTemplate(messages["draw_mode_unsupported"] ?? "{{mode}}", { mode: MODE_LABELS[mode] }));
  }
  if (isFast && !backend.capabilities.modes.fast) {
    throw new Error(renderTemplate(messages["draw_mode_unsupported"] ?? "{{mode}}", { mode: MODE_LABELS.fast }));
  }
  if (args.hd === true && !backend.capabilities.hd) {
    throw new Error(messages["draw_hd_unsupported"] ?? "draw_hd_unsupported");
  }
  if (args.cardCharacters !== undefined && !backend.capabilities.characterCards) {
    throw new Error(messages["draw_card_unsupported"] ?? "draw_card_unsupported");
  }
  if (args.style !== undefined && !backend.capabilities.styleModes.includes(mode)) {
    throw new Error(messages["draw_style_mode_unsupported"] ?? "draw_style_mode_unsupported");
  }
  if (
    (args.framing !== undefined && !backend.capabilities.framing) ||
    (args.spacing !== undefined && !backend.capabilities.spacing) ||
    (args.layout !== undefined && !backend.capabilities.layout) ||
    (args.placement !== undefined && !backend.capabilities.placement)
  ) {
    throw new Error(messages["draw_composition_unsupported"] ?? "draw_composition_unsupported");
  }

  const ratio = args.ratio ?? "3:4";
  if (typeof ratio !== "string" || !Object.hasOwn(backend.ratioSizes, ratio)) {
    throw new Error(messages["draw_ratio"] ?? "draw_ratio");
  }
  const [width, height] = backend.ratioSizes[ratio as DrawRatio];

  const target = { backendId: backend.id, loraFamily: backend.loraFamily };
  const roleTarget = roleLoraTargetOf(backend);
  const lookupRole = (key: string, parts: CharacterPartsOptions): DrawRoleInput => {
    const lookup = resolveCharacterParts(key, roleTarget, parts);
    if (!lookup.ok) {
      throw new Error(renderTemplate(messages["draw_character"] ?? "{{key}}", { key }));
    }
    return lookup.resolved;
  };
  let role: DrawRoleInput | undefined;
  if (args.character !== undefined) {
    role = lookupRole(args.character, characterPartsOf(args));
  }
  let parts: DrawMultiPart[] | undefined;
  if (args.characters !== undefined) {
    parts = args.characters.map((part) => {
      let partRole: DrawRoleInput | undefined;
      if (part.character !== undefined) {
        partRole = lookupRole(part.character, characterPartsOf(part));
      }
      return { text: part.description.trim(), ...(partRole ? { role: partRole } : {}) };
    });
  }
  let style: DrawLoraRef | undefined;
  if (args.style !== undefined) {
    const resolved = resolveStyle(args.style, target);
    if (!resolved) throw new Error(renderTemplate(messages["draw_style"] ?? "{{key}}", { key: args.style }));
    if (!resolved.lora) {
      throw new Error(renderTemplate(messages["draw_style_backend_unsupported"] ?? "{{key}}", { key: args.style }));
    }
    style = resolved.lora;
  }

  return {
    backend,
    mode,
    isFast,
    positive,
    ...(description !== undefined ? { description } : {}),
    ...(layoutPrompt !== undefined ? { layoutPrompt } : {}),
    width,
    height,
    hd: args.hd === true,
    ...(resolvedModelFile ? { resolvedModelFile } : {}),
    ...(role ? { role } : {}),
    ...(style ? { style } : {}),
    ...(parts ? { parts } : {}),
    ...(args.cardCharacters ? { cardCharacters: [...args.cardCharacters] } : {}),
    ...(args.layout !== undefined ? { layout: args.layout } : {}),
    ...(args.framing !== undefined ? { framing: args.framing } : {}),
    ...(args.spacing !== undefined ? { spacing: args.spacing } : {}),
    ...(args.placement !== undefined ? { placement: args.placement } : {}),
    ...(typeof args.nsfw === "boolean" ? { nsfw: args.nsfw } : {}),
  };
}

/** 根据已解析的画图请求与锁内运行时参数装配 ComfyUI 工作流图（双槽由这里按底模机械拼接）。 */
export function buildDrawGraph(resolved: ResolvedDrawRequest, runtime: BuildDrawGraphRuntime = {}): DrawBuiltGraph {
  const backendId = resolved.backend.id;
  let prompt = resolved.positive;
  let description: string | undefined;
  if (usesDescriptionSeparator(backendId)) {
    // 双槽分隔底模（anima3.8b-q35）：description 独立透传，后端把 role.inject 插进 tag 区后才在末尾接 `, Description: `；
    // 单字段兜底：prompt 自带 `<tag 区>. <英文句子>` 时在此机械拆成两槽
    const slots = resolveDescriptionSlots(prompt, resolved.description);
    prompt = slots.tags;
    description = slots.description;
  } else if (resolved.description) {
    // 其余自然语言底模：机械以 `. ` 并入 prompt（纯 tag 底模在 resolveDrawRequest 已被硬闸拒绝）
    prompt = assembleDrawPrompt(backendId, prompt, resolved.description);
  }
  return resolved.backend.buildGraph({
    mode: resolved.mode,
    fast: resolved.isFast,
    prompt,
    ...(description !== undefined ? { description } : {}),
    ...(resolved.layoutPrompt !== undefined ? { layoutPrompt: resolved.layoutPrompt } : {}),
    width: resolved.width,
    height: resolved.height,
    hd: resolved.hd,
    ...(resolved.resolvedModelFile ? { modelFile: resolved.resolvedModelFile } : {}),
    ...(resolved.role ? { role: resolved.role } : {}),
    ...(resolved.style ? { style: resolved.style } : {}),
    ...(resolved.parts ? { parts: resolved.parts } : {}),
    ...(resolved.layout !== undefined ? { layout: resolved.layout } : {}),
    ...(runtime.refInputName ? { refInputName: runtime.refInputName } : {}),
    ...(runtime.cardRefNames?.length ? { cardRefNames: runtime.cardRefNames } : {}),
    ...(runtime.cardLoras?.length ? { cardLoras: runtime.cardLoras } : {}),
    ...(runtime.cardPromptTags?.length ? { cardPromptTags: runtime.cardPromptTags } : {}),
    ...(resolved.framing !== undefined ? { framing: resolved.framing } : {}),
    ...(resolved.spacing !== undefined ? { spacing: resolved.spacing } : {}),
    ...(resolved.placement !== undefined ? { placement: resolved.placement } : {}),
    ...(runtime.pos !== undefined ? { pos: runtime.pos } : {}),
    ...(runtime.neg !== undefined ? { neg: runtime.neg } : {}),
    ...(resolved.nsfw !== undefined ? { nsfw: resolved.nsfw } : {}),
  });
}
