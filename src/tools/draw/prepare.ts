/** 共享的画图参数校验、模型/词表解析与 ComfyUI 图装配（供 draw 工具与 /draw 机械命令共用）。 */
import { renderTemplate } from "../../prompt/index.ts";
import { resolveCharacterParts, resolveStyle, variantNames, type CharacterPartsOptions } from "../characters.ts";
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
  DrawPromptProfile,
  DrawRatio,
  DrawRoleInput,
} from "./backends/types.ts";
import { resolveDrawModel, resolveDrawModelByFile } from "./models.ts";

export interface DrawArgs {
  prompt: string;
  model?: string;
  style?: string;
  ratio?: string;
  hd?: boolean;
  fast?: boolean;
  ref?: string;
  character?: string;
  /** 可选：角色的变体 / 皮肤名（角色目录里列出的名字或别名，如 `"泳装"`、`"体操服"`、`"Miss Pink Elf♪"`）；只决定 clothes / shoes 用哪套皮肤，自己不注衣服；非空时必须搭配 character。 */
  variant?: string;
  /** 可选：true = 注入该角色的衣服段（有 variant 用该变体，否则用默认服装）；永远默认 false，只注人物特征（传了 variant 也不会自动变 true）。必须搭配 character。 */
  clothes?: boolean;
  /** 可选：true = 注入对应变体的鞋段（无 variant 时找「鞋 / 默认服装」或首个鞋段）；默认 false。必须搭配 character。 */
  shoes?: boolean;
  characters?: DrawMultiPartInput[];
  layout?: DrawMultiLayout;
  framing?: DrawMultiFraming;
  spacing?: "together" | "apart";
  placement?: DrawMultiPlacement;
}

/** 双人管线单侧输入：可选角色 key + 可选 variant / clothes / shoes + 必填外貌描述。 */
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
  readonly width: number;
  readonly height: number;
  readonly hd: boolean;
  readonly resolvedModelFile?: string;
  readonly promptProfile?: DrawPromptProfile;
  readonly role?: DrawRoleInput;
  readonly style?: DrawLoraRef;
  readonly parts?: readonly DrawMultiPart[];
  readonly layout?: DrawMultiLayout;
  readonly framing?: DrawMultiFraming;
  readonly spacing?: "together" | "apart";
  readonly placement?: DrawMultiPlacement;
}

export interface BuildDrawGraphRuntime {
  readonly refInputName?: string;
  readonly bypass?: string;
  readonly pbypass?: string;
  readonly nbypass?: string;
}

const MODE_LABELS: Readonly<Record<DrawMode, string>> = {
  single: "单人从零画",
  fast: "快速",
  ref: "改图",
  multi: "双人同框",
};

/** 基础参数形态与互斥校验（纯函数，无副作用）。 */
export function validateDrawArgs(
  args: DrawArgs,
  messages: Record<string, string>,
  opts: ValidateDrawArgsOptions = {},
): { positive: string } {
  const positive = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (typeof args.prompt !== "string" || positive.length > (opts.maxPromptLength ?? 1000)) {
    throw new Error(messages["draw_prompt"] ?? "draw_prompt");
  }
  if (args.hd !== undefined && typeof args.hd !== "boolean") {
    throw new Error(messages["draw_hd"] ?? "draw_hd");
  }
  if (args.fast !== undefined && typeof args.fast !== "boolean") {
    throw new Error(messages["draw_fast"] ?? "draw_fast");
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
  return { positive };
}

/**
 * 角色部件形态与搭配校验（顶层与双人项共用）：variant 只接受字符串，clothes / shoes 只接受布尔；
 * 空白 variant 等同未传；非空 variant 或显式传了 clothes / shoes 却没传 character 直接报错。
 */
function assertCharacterParts(parts: CharacterPartsOptions & { character?: string }, messages: Record<string, string>): void {
  const { character, variant, clothes, shoes } = parts;
  if (variant !== undefined && typeof variant !== "string") {
    throw new Error(messages["draw_variant_type"] ?? "draw_variant_type");
  }
  if (clothes !== undefined && typeof clothes !== "boolean") {
    throw new Error(messages["draw_clothes_type"] ?? "draw_clothes_type");
  }
  if (shoes !== undefined && typeof shoes !== "boolean") {
    throw new Error(messages["draw_shoes_type"] ?? "draw_shoes_type");
  }
  if (character === undefined) {
    if (variant?.trim()) throw new Error(messages["draw_variant_requires_character"] ?? "draw_variant_requires_character");
    if (clothes !== undefined || shoes !== undefined) {
      throw new Error(messages["draw_part_requires_character"] ?? "draw_part_requires_character");
    }
  }
}

/** 取出 variant / clothes / shoes 三个角色部件字段（去掉 character / description 等无关键）。 */
function characterPartsOf<T extends CharacterPartsOptions>(source: T): CharacterPartsOptions {
  const { variant, clothes, shoes } = source;
  return { ...(variant !== undefined ? { variant } : {}), ...(clothes !== undefined ? { clothes } : {}), ...(shoes !== undefined ? { shoes } : {}) };
}

/** 完整解析并校验画图请求（模型/后端/能力/比例/角色/画风），不执行网络与锁操作。 */
export function resolveDrawRequest(args: DrawArgs, opts: ResolveDrawOptions): ResolvedDrawRequest {
  const { messages } = opts;
  const { positive } = validateDrawArgs(args, messages, { allowRef: opts.allowRef, maxPromptLength: opts.maxPromptLength });

  let backendId: string;
  let modelFile: string | undefined;
  let resolvedSpec: ReturnType<typeof resolveDrawModel>;
  if (args.model !== undefined) {
    const spec = resolveDrawModel(args.model);
    if (!spec) {
      throw new Error(renderTemplate(messages["draw_model_unknown"] ?? "{{key}}", { key: args.model }));
    }
    resolvedSpec = spec;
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

  const resolvedModelFile = modelFile ?? backend.defaultModelFile;
  const promptProfile = (resolvedSpec ?? resolveDrawModelByFile(resolvedModelFile))?.promptProfile;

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
  const lookupRole = (key: string, parts: CharacterPartsOptions): DrawRoleInput => {
    const lookup = resolveCharacterParts(key, target, parts);
    if (!lookup.ok) {
      if (lookup.reason === "variant") {
        throw new Error(renderTemplate(messages["draw_variant"] ?? "{{key}} {{variant}} {{list}}", {
          key,
          variant: parts.variant?.trim() ?? "",
          list: variantNames(lookup.entry!).join(" · "),
        }));
      }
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
    width,
    height,
    hd: args.hd === true,
    ...(resolvedModelFile ? { resolvedModelFile } : {}),
    ...(promptProfile ? { promptProfile } : {}),
    ...(role ? { role } : {}),
    ...(style ? { style } : {}),
    ...(parts ? { parts } : {}),
    ...(args.layout !== undefined ? { layout: args.layout } : {}),
    ...(args.framing !== undefined ? { framing: args.framing } : {}),
    ...(args.spacing !== undefined ? { spacing: args.spacing } : {}),
    ...(args.placement !== undefined ? { placement: args.placement } : {}),
  };
}

/** 根据已解析的画图请求与锁内运行时参数装配 ComfyUI 工作流图。 */
export function buildDrawGraph(resolved: ResolvedDrawRequest, runtime: BuildDrawGraphRuntime = {}): DrawBuiltGraph {
  return resolved.backend.buildGraph({
    mode: resolved.mode,
    fast: resolved.isFast,
    prompt: resolved.positive,
    width: resolved.width,
    height: resolved.height,
    hd: resolved.hd,
    ...(resolved.resolvedModelFile ? { modelFile: resolved.resolvedModelFile } : {}),
    ...(resolved.role ? { role: resolved.role } : {}),
    ...(resolved.style ? { style: resolved.style } : {}),
    ...(resolved.parts ? { parts: resolved.parts } : {}),
    ...(resolved.layout !== undefined ? { layout: resolved.layout } : {}),
    ...(runtime.refInputName ? { refInputName: runtime.refInputName } : {}),
    ...(resolved.framing !== undefined ? { framing: resolved.framing } : {}),
    ...(resolved.spacing !== undefined ? { spacing: resolved.spacing } : {}),
    ...(resolved.placement !== undefined ? { placement: resolved.placement } : {}),
    ...(runtime.bypass !== undefined ? { bypass: runtime.bypass } : {}),
    ...(runtime.pbypass !== undefined ? { pbypass: runtime.pbypass } : {}),
    ...(runtime.nbypass !== undefined ? { nbypass: runtime.nbypass } : {}),
    ...(resolved.promptProfile ? { promptProfile: resolved.promptProfile } : {}),
  });
}
