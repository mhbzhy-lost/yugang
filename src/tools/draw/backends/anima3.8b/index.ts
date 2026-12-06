import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link, Node } from "../../engine.ts";
import { DEFAULT_DRAW_BACKEND, type DrawBackendId } from "../ids.ts";
import type {
  DrawBackend,
  DrawBuildRequest,
  DrawBuiltGraph,
  DrawLoraRef,
  DrawMultiLayout,
  DrawMultiPart,
  DrawPromptProfile,
  DrawRatio,
  DrawRoleInput,
} from "../types.ts";
import {
  buildRegionalMultiGraph,
  type RegionalMultiDeps,
} from "./regional-multi.ts";

export interface Anima38bTemplates {
  readonly main: Graph;
  readonly interaction: Graph;
  readonly single: Graph;
}

const TEMPLATE = JSON.parse(readFileSync(new URL("./workflow.json", import.meta.url)).toString("utf8")) as Graph;
const INTERACTION_TEMPLATE = JSON.parse(readFileSync(new URL("./workflow-interaction.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./workflow-interaction-single.json", import.meta.url)).toString("utf8")) as Graph;
const INTERACTION_PRESETS = JSON.parse(readFileSync(new URL("./interaction-presets.json", import.meta.url)).toString("utf8")) as Record<string, InteractionPreset>;

const TEMPLATE_CONTRACT: Array<[string, string]> = [
  ["1", "UNETLoader"], ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["6", "EmptySD3LatentImage"],
  ["7", "KSampler"], ["9", "PreviewImage"],
  ["71", "CLIPTextEncode"], ["72", "KSampler"],
  ["91", "ImageUpscaleWithModel"], ["92", "ImageScaleBy"],
  ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"], ["101", "HaDeSAnimaAttentionGuidance"],
];

const INTERACTION_TEMPLATE_CONTRACT: Array<[string, string]> = [
  ["1", "RSMultiCharacterPrompt"], ["4", "RSMultiCharacterPose3D"], ["8", "UNETLoader"], ["11", "RSMultiCharacterSampler"],
  ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["35", "YugangStudyCameraProject"], ["70", "VAEEncode"], ["72", "KSampler"], ["73", "VAEDecode"], ["38", "SaveImage"],
  ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"], ["101", "HaDeSAnimaAttentionGuidance"],
];

const SINGLE_TEMPLATE_CONTRACT: Array<[string, string]> = [
  ["1", "UNETLoader"],
  ["11", "KSampler"], ["27", "KSampler"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"], ["38", "SaveImage"],
  ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"], ["101", "HaDeSAnimaAttentionGuidance"],
];

/** 纯函数结构契约校验：代码 rewiring 的角色节点必须在场且 class 正确，缺任何一个启动即拒。 */
export function validateAnima38bTemplates(
  templates: Anima38bTemplates = { main: TEMPLATE, interaction: INTERACTION_TEMPLATE, single: SINGLE_TEMPLATE },
  expectedUnet = "DeltaMix 3.8B V8.safetensors",
): void {
  for (const [id, cls] of TEMPLATE_CONTRACT) {
    if (templates.main[id]?.class_type !== cls) throw new Error(`draw workflow contract mismatch: node ${id} != ${cls}`);
  }
  if (templates.main["1"]?.inputs.unet_name !== expectedUnet) {
    throw new Error("draw workflow contract mismatch: unet");
  }
  for (const [id, cls] of INTERACTION_TEMPLATE_CONTRACT) {
    if (templates.interaction[id]?.class_type !== cls) throw new Error(`draw interaction workflow contract mismatch: node ${id} != ${cls}`);
  }
  for (const [id, cls] of SINGLE_TEMPLATE_CONTRACT) {
    if (templates.single[id]?.class_type !== cls) throw new Error(`draw single workflow contract mismatch: node ${id} != ${cls}`);
  }
}

validateAnima38bTemplates();

export const ANIMA38B_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1056, 1056],
  "3:4": [912, 1216],
  "4:3": [1216, 912],
  "2:3": [832, 1248],
  "3:2": [1248, 832],
  "9:16": [720, 1280],
  "16:9": [1280, 720],
  "9:21": [672, 1568],
};

/** CLIPTextEncode 把半角括号当权重语法；注入的 danbooru tag 括号必须转义，用户 prompt 不动。幂等。 */
function escapeInjected(text: string): string {
  return text.replace(/(?<!\\)([()])/g, "\\$1");
}

/** 剥离角色 LoRA inject 中的人数限制词（如 1girl/1boy/solo/2girls），避免覆盖用户多角色或非单人构图。 */
function stripRoleSubjectTags(text: string): string {
  return text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t && !/^(?:\d+(?:girl|boy)s?|solo|multiple\s+(?:girls|boys))$/i.test(t))
    .join(", ");
}

/** 只把 danbooru 形状 `xxx_(yyy_zzz)` 改成 `xxx \(yyy zzz\)`；用于 role.inject，保留触发词下划线。 */
function normalizeTagForm(text: string): string {
  return text.replace(/([A-Za-z0-9]+)_\(([^()]*)\)/g, (_m, head: string, inner: string) => `${head} \\(${inner.replace(/_/g, " ")}\\)`);
}

/** Anima 用户 Prompt 规范化：普通 tag 下划线转空格，严格保护 score_*、@artist、danbooru 括号；可选剥离 score_*。 */
export function normalizeAnimaPrompt(text: string, opts?: { stripScoreTags?: boolean }): string {
  const withParens = normalizeTagForm(text);
  const parts = withParens.split(",").map((raw) => raw.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (/^score_\d+$/i.test(part)) {
      if (opts?.stripScoreTags === true) continue;
      out.push(part);
      continue;
    }
    if (part.startsWith("@")) {
      out.push(part);
      continue;
    }
    out.push(part.replace(/_/g, " "));
  }
  return out.join(", ");
}

/** 检测 prompt 是否显式描述双人/多人主体（2girls/3girls/2boys/multiple girls/同时含 1girl 与 1boy 等）。 */
export function isMultiSubjectPrompt(text: string): boolean {
  if (/\b(?:[2-9]\d*(?:girl|boy)s?|multiple\s+(?:girls|boys))\b/i.test(text)) return true;
  return /\b1girl\b/i.test(text) && /\b1boy\b/i.test(text);
}

const SUBJECT_COUNT_TOKEN = /^(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys))$/i;

/** 拼接正向 prompt 段落：上一段以英文句末标点（.!?）结尾时用单空格衔接，避免产生 `., ` 双标点。 */
export function joinPromptSegments(segments: ReadonlyArray<string | undefined>): string {
  let out = "";
  for (const raw of segments) {
    const seg = raw?.trim();
    if (!seg) continue;
    if (!out) {
      out = seg;
      continue;
    }
    const cleanPrev = out.replace(/,\s*$/, "");
    out = /[.!?]$/.test(cleanPrev) ? `${cleanPrev} ${seg}` : `${cleanPrev}, ${seg}`;
  }
  return out;
}

/**
 * 多主体 + 单角色 LoRA 场景按 Anima 官方顺序 [quality][人数][character][场景与左右分句] 拼装，
 * 避免把单一角色的 roleInject 堆在另一名非 LoRA 角色外貌句之后导致跨体串色。
 */
function insertRoleAfterSubjectCount(common: string, roleInject: string): string {
  if (!roleInject) return common;
  const parts = common.split(",").map((p) => p.trim()).filter(Boolean);
  let cut = 0;
  while (cut < parts.length && SUBJECT_COUNT_TOKEN.test(parts[cut]!)) cut++;
  if (cut === 0) return joinPromptSegments([roleInject, common]);
  const counts = parts.slice(0, cut).join(", ");
  const rest = parts.slice(cut).join(", ");
  return joinPromptSegments([counts, roleInject, rest]);
}

function stripTrailingComma(text: string): string {
  return text.trim().replace(/,\s*$/, "");
}

function resolveNegative(defaultNegative: string, profile?: DrawPromptProfile, nbypass?: string): string {
  const base = profile?.negativeBaseline ?? defaultNegative;
  const cleanedBase = profile?.stripScoreTags === true
    ? base
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p && !/^score_\d+$/i.test(p))
      .join(", ")
    : stripTrailingComma(base);
  return joinPromptSegments([cleanedBase, nbypass]);
}

function resolveQualityPrefix(defaultQuality: string, profile?: DrawPromptProfile): string {
  const base = profile?.qualityPrefix ?? defaultQuality;
  return normalizeAnimaPrompt(base, { stripScoreTags: profile?.stripScoreTags });
}

function assertValidLora(file: string, weight: number, errorMessage: string): void {
  if (!/^[\w .@()-]+\.safetensors$/.test(file) || !Number.isFinite(weight) || weight < 0.4 || weight > 1.1) {
    throw new Error(errorMessage);
  }
}

export type AnimaLoraMode = "remap" | "native";

/** 角色/风格 LoRA 加载节点：remap 走 AnimaLoRARemapTagLoader（28→52 层），native 走原生 LoraLoader（2B 原生 28 层）。 */
function loraLoader(model: Link, clip: Link, file: string, weight: number, mode: AnimaLoraMode = "remap"): Node {
  assertValidLora(file, weight, "invalid draw lora");
  if (mode === "native") {
    return {
      class_type: "LoraLoader",
      inputs: {
        model,
        clip,
        lora_name: file,
        strength_model: weight,
        strength_clip: weight,
      },
    };
  }
  return {
    class_type: "AnimaLoRARemapTagLoader",
    inputs: {
      model,
      clip,
      text: `<lora:${file}:${weight}>`,
      default_weight: 1,
      weight_multiplier: 1,
      auto_remap: true,
      save_remapped: false,
      extend_to_new_layers: false,
      extend_strength: 0.5,
      manifest: "Auto (Recommended)",
    },
  };
}

interface Stage2bOptions {
  readonly upscaleLoaderId: string;
  readonly positiveLink: Link;
  readonly negativeLink: Link;
  readonly vaeLink: Link;
  readonly outNode: string;
  readonly seed?: number;
  /** Stage 2b 采样器模型来源；默认取 shift=3.5 的 "99"，disableShift 时由调用方传直连模型。 */
  readonly modelLink?: Link;
}

/** 默认二阶小步精修：在 Stage 2a (1.4x) 解码图上再放大 1.4x（累计边长 1.96x，远离 3x latent 红线）+ 低降噪 0.24 扩散精修。 */
function applyStage2b(g: Graph, opts: Stage2bOptions): void {
  const image = g[opts.outNode].inputs.images;
  g["196"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: [opts.upscaleLoaderId, 0], image } };
  g["197"] = { class_type: "ImageScaleBy", inputs: { image: ["196", 0], upscale_method: "lanczos", scale_by: 0.35 } };
  g["198"] = { class_type: "VAEEncode", inputs: { pixels: ["197", 0], vae: opts.vaeLink } };
  g["199"] = {
    class_type: "KSampler",
    inputs: {
      model: opts.modelLink ?? ["99", 0],
      positive: opts.positiveLink,
      negative: opts.negativeLink,
      latent_image: ["198", 0],
      seed: opts.seed ?? randomBytes(4).readUInt32BE(),
      steps: 14,
      cfg: 4.5,
      sampler_name: "er_sde",
      scheduler: "simple",
      denoise: 0.24,
    },
  };
  g["200"] = { class_type: "VAEDecode", inputs: { samples: ["199", 0], vae: opts.vaeLink } };
  g[opts.outNode].inputs.images = ["200", 0];
}

/** disableShift：删除 ModelSamplingAuraFlow "98"/"99"，所有下游 model 改直连 modelLink；不动任何采样器参数。 */
function bypassShiftNodes(g: Graph, disableShift: boolean | undefined, modelLink: Link): void {
  if (disableShift !== true) return;
  for (const node of Object.values(g)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && (value[0] === "98" || value[0] === "99") && value[1] === 0) node.inputs[key] = modelLink;
    }
  }
  delete g["98"];
  delete g["99"];
}

const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;
const STAGE2B_CUMULATIVE_SCALE = 1.96;

/** Impact-Pack SEGSRangeFilter 的 area(=w*h) 为外扩后 crop_region 的绝对像素面积，按画布像素与 crop_factor² 换算。 */
export function calcRemoteFaceMaxArea(
  width: number,
  height: number,
  cropFactor = DETAILER_CROP_FACTOR,
  areaRatio = DETAILER_MAX_FACE_RATIO,
): number {
  return Math.round(width * height * areaRatio * cropFactor * cropFactor);
}

interface FaceDetailerOptions {
  readonly width: number;
  readonly height: number;
  readonly clipLink: Link;
  readonly negativeLink: Link;
  readonly vaeLink: Link;
  readonly outNode: string;
  readonly qualityPrefix: string;
  readonly roleInject?: string;
  readonly seed?: number;
  readonly modelLink?: Link;
}

/** 仅对远景小脸（面积 < 4%）触发局部低降噪重绘，特写大脸自动跳过；局部正向严禁混入全身/背景 tag。 */
function applyConditionalFaceDetailer(g: Graph, opts: FaceDetailerOptions): void {
  const image = g[opts.outNode].inputs.images;
  const stage2bW = Math.round(opts.width * STAGE2B_CUMULATIVE_SCALE);
  const stage2bH = Math.round(opts.height * STAGE2B_CUMULATIVE_SCALE);
  const localPositive = [opts.qualityPrefix, "detailed eyes, detailed face", opts.roleInject].filter(Boolean).join(", ");
  g["210"] = {
    class_type: "UltralyticsDetectorProvider",
    inputs: { model_name: "bbox/face_yolov8m.pt" },
  };
  g["211"] = {
    class_type: "SEGSRangeFilterDetailerHookProvider",
    inputs: {
      target: "area(=w*h)",
      mode: true,
      min_value: 0,
      max_value: calcRemoteFaceMaxArea(stage2bW, stage2bH),
    },
  };
  g["212"] = {
    class_type: "CLIPTextEncode",
    inputs: { text: localPositive, clip: opts.clipLink },
  };
  g["213"] = {
    class_type: "FaceDetailer",
    inputs: {
      image,
      model: opts.modelLink ?? ["99", 0],
      clip: opts.clipLink,
      vae: opts.vaeLink,
      guide_size: 512,
      guide_size_for: true,
      max_size: 768,
      seed: opts.seed ?? randomBytes(4).readUInt32BE(),
      steps: 18,
      cfg: 4.5,
      sampler_name: "er_sde",
      scheduler: "simple",
      positive: ["212", 0],
      negative: opts.negativeLink,
      denoise: 0.34,
      feather: 32,
      noise_mask: true,
      force_inpaint: true,
      bbox_threshold: 0.5,
      bbox_dilation: 10,
      bbox_crop_factor: DETAILER_CROP_FACTOR,
      sam_detection_hint: "center-1",
      sam_dilation: 0,
      sam_threshold: 0.93,
      sam_bbox_expansion: 0,
      sam_mask_hint_threshold: 0.7,
      sam_mask_hint_use_negative: "False",
      drop_size: 16,
      bbox_detector: ["210", 0],
      detailer_hook: ["211", 0],
      wildcard: "",
      cycle: 1,
      noise_mask_feather: 20,
    },
  };
  g[opts.outNode].inputs.images = ["213", 0];
}

/** 高清只在 Stage 2b 解码后净像素超分 1.5 倍（累计边长 ~2.94x ≈ 3x）；扩散严格留在 1.96x 域，严禁触碰 3x latent 扩散。 */
function applyHd(g: Graph, hd: boolean | undefined, outNode: string): void {
  if (hd !== true) return;
  const image = g[outNode].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
  g[outNode].inputs.images = ["97", 0];
}

export interface ComfyDraw {
  hd?: boolean;
  fast?: boolean;
  prompt: string;
  bypass?: string;
  bypassP?: string;
  style?: { file: string; weight: number };
  width?: number;
  height?: number;
  cfg?: number;
  seed?: number;
  lora?: { file: string; weight: number; inject: string };
  ref?: { png: Buffer; strength: number };
}

export interface MultiPart {
  text: string;
  role?: { file: string; weight: number; inject: string };
}

export interface InteractionPreset {
  scene_json: string;
  scene_json_2x: string;
  camera_extension: string;
  box: Array<{ x: number; y: number; width: number; height: number }>;
}

export interface InteractionDraw {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  passSeed?: number;
  preset: InteractionPreset;
  parts: MultiPart[];
  label: string;
  hd?: boolean;
  bypass?: string;
  pbypass?: string;
  framing?: "normal" | "wide";
  spacing?: "together" | "apart";
}

interface DirectBuildInput {
  hd?: boolean;
  fast?: boolean;
  prompt: string;
  bypass?: string;
  bypassP?: string;
  nbypass?: string;
  style?: DrawLoraRef;
  width?: number;
  height?: number;
  cfg?: number;
  seed?: number;
  role?: DrawRoleInput;
  ref?: { strength: number; inputName?: string };
  modelFile?: string;
  loraMode?: AnimaLoraMode;
  promptProfile?: DrawPromptProfile;
  disableShift?: boolean;
}

/** 内部直出/fast/ref/ref+fast 构图器：支持仅 inject 降级角色（role.lora 为 undefined）。 */
function buildDirectGraph(args: DirectBuildInput): Graph {
  const graph = structuredClone(TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;
  const loraMode = args.loraMode ?? "remap";
  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  graph["72"].inputs.seed = randomBytes(4).readUInt32BE();
  graph["7"].inputs.cfg = args.cfg ?? 4.5;
  graph["6"].inputs.width = args.width ?? 912;
  graph["6"].inputs.height = args.height ?? 1216;
  const inject = args.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(args.role.inject))) : "";
  const promptText = normalizeAnimaPrompt(args.prompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const quality4 = resolveQualityPrefix(String(graph["4"].inputs.text), args.promptProfile);
  const quality71 = resolveQualityPrefix(String(graph["71"].inputs.text), args.promptProfile);
  const neg = resolveNegative(String(graph["5"].inputs.text), args.promptProfile, args.nbypass);
  const multiSubject = isMultiSubjectPrompt(promptText);
  const directBody = multiSubject ? insertRoleAfterSubjectCount(promptText, inject) : joinPromptSegments([promptText, inject]);
  graph["4"].inputs.text = joinPromptSegments([quality4, args.bypass, args.bypassP, directBody]);
  graph["71"].inputs.text = joinPromptSegments([quality71, args.bypass, args.bypassP, directBody]);
  graph["5"].inputs.text = neg;
  let modelOut: Link = ["1", 0];
  if (args.style) {
    graph["88"] = loraLoader(["1", 0], ["2", 0], args.style.file, args.style.weight, loraMode);
    modelOut = ["88", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["88", 1];
  }
  if (args.role?.lora) {
    const up: { model: Link; clip: Link } = args.style ? { model: ["88", 0], clip: ["88", 1] } : { model: ["1", 0], clip: ["2", 0] };
    graph["93"] = loraLoader(up.model, up.clip, args.role.lora.file, args.role.lora.weight, loraMode);
    modelOut = ["93", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["93", 1];
  }
  if (args.disableShift !== true) {
    for (const id of ["98", "99"]) graph[id].inputs.model = modelOut;
  }
  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    // ref 模式初采样 shift 标定为 3.5，防止 shift=6 把 denoise=0.45 的起始 σ 推高导致偏离参考图
    if (args.disableShift !== true) graph["98"].inputs.shift = 3.5;
    if (args.fast !== true) graph["7"].inputs.steps = 38;
    delete graph["6"];
  }
  if (args.fast === true) {
    graph["92"].inputs.scale_by = 0.3;
    graph["7"].inputs.steps = 28;
    graph["7"].inputs.sampler_name = "er_sde";
    graph["7"].inputs.scheduler = "beta57";
    graph["72"].inputs.steps = 6;
    graph["72"].inputs.denoise = 0.28;
  } else {
    applyStage2b(graph, {
      upscaleLoaderId: "90",
      positiveLink: ["71", 0],
      negativeLink: ["5", 0],
      vaeLink: ["3", 0],
      outNode: "9",
      modelLink: args.disableShift === true ? modelOut : undefined,
    });
  }
  bypassShiftNodes(graph, args.disableShift, modelOut);
  applyHd(graph, args.hd, "9");
  return graph;
}

/** 直出/fast（无 LLLite）：workflow.json 模板 + 注入（兼容旧签名）。 */
export function makeGraph(args: ComfyDraw, inputName?: string): Graph {
  return buildDirectGraph({
    hd: args.hd,
    fast: args.fast,
    prompt: args.prompt,
    bypass: args.bypass,
    bypassP: args.bypassP,
    style: args.style,
    width: args.width,
    height: args.height,
    cfg: args.cfg,
    seed: args.seed,
    role: args.lora ? { inject: args.lora.inject, lora: { file: args.lora.file, weight: args.lora.weight } } : undefined,
    ref: args.ref ? { strength: args.ref.strength, inputName } : undefined,
  });
}

function validateParts(parts: readonly DrawMultiPart[]): void {
  if (parts.length !== 2) throw new Error("invalid multi parts count");
  for (const p of parts) {
    if (!p.text || p.text.length > 800) throw new Error("invalid multi part text");
    if (p.role?.lora !== undefined) assertValidLora(p.role.lora.file, p.role.lora.weight, "invalid multi role");
  }
}

function multiRoleTags(part: DrawMultiPart): string {
  return stripRoleSubjectTags(part.role?.inject ?? "");
}

function partDesc(part: DrawMultiPart, pbypass?: string, stripScoreTags?: boolean): string {
  return [pbypass, normalizeAnimaPrompt(part.text, { stripScoreTags }), part.role ? escapeInjected(normalizeTagForm(multiRoleTags(part))) : ""].filter(Boolean).join(", ");
}

// 姿态线初采样＝质量地板(含anime)+真实感细节词（无四轴/赛璐璐）；负向含 lips；
// pass 同挂风格词（2026-11-17 E24b A/B 定罪：裸地板词 pass 吃背景虚化+漂瞳色，风格词 pass 保留）。
const INTERACTION_NEGATIVE = String(INTERACTION_TEMPLATE["11"].inputs.negative_prompt);
const INTERACTION_STYLE = "detailed, intricate, film grain, depth of field, ";

interface MultiBuildInput {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  passSeed?: number;
  preset: InteractionPreset;
  parts: readonly DrawMultiPart[];
  label: string;
  hd?: boolean;
  bypass?: string;
  pbypass?: string;
  framing?: "normal" | "wide";
  spacing?: "together" | "apart";
  modelFile?: string;
  loraMode?: AnimaLoraMode;
  promptProfile?: DrawPromptProfile;
  disableShift?: boolean;
}

function buildMultiGraph(args: MultiBuildInput): Graph {
  validateParts(args.parts);
  if (!Number.isInteger(args.width) || !Number.isInteger(args.height) || args.width % 8 !== 0 || args.height % 8 !== 0) {
    throw new Error("invalid interaction canvas");
  }
  const g = structuredClone(INTERACTION_TEMPLATE);
  if (args.modelFile) g["8"].inputs.unet_name = args.modelFile;
  const loraMode = args.loraMode ?? "remap";
  const qualityPrefix = resolveQualityPrefix(String(INTERACTION_TEMPLATE["11"].inputs.prompt), args.promptProfile);
  const styleSuffix = stripTrailingComma(args.promptProfile?.styleSuffix ?? INTERACTION_STYLE);
  const neg = resolveNegative(INTERACTION_NEGATIVE, args.promptProfile, args.nbypass);
  const seed = args.seed ?? randomBytes(4).readUInt32BE(0);
  const passSeed = args.passSeed ?? randomBytes(4).readUInt32BE(0);
  const commonPrompt = /^2girls(?:\s|,)/i.test(args.prompt) ? args.prompt : `2girls, ${args.prompt}`;
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const initialPrompt = [qualityPrefix, args.bypass, normCommon, styleSuffix].filter(Boolean).join(", ");
  for (let i = 0; i < 2; i++) {
    const part = args.parts[i];
    g["1"].inputs[`character${i + 1}`] = partDesc(part, args.pbypass, args.promptProfile?.stripScoreTags);
    g["2"].inputs[`character${i + 1}_lora`] = part.role?.lora?.file ?? "None";
    g["2"].inputs[`character${i + 1}_lora_strength`] = part.role?.lora?.weight ?? 1;
    g["2"].inputs[`character${i + 1}_lora_clip_strength`] = part.role?.lora?.weight ?? 1;
    const b = args.preset.box[i];
    g["3"].inputs[`character${i + 1}_x`] = b.x;
    g["3"].inputs[`character${i + 1}_y`] = b.y;
    g["3"].inputs[`character${i + 1}_width`] = b.width;
    g["3"].inputs[`character${i + 1}_height`] = b.height;
  }
  g["4"].inputs.scene_json = args.preset.scene_json;
  Object.assign(g["11"].inputs, { prompt: initialPrompt, negative_prompt: neg, seed, width: args.width, height: args.height });
  g["12"].inputs.filename_prefix = `interaction/${args.label}/initial`;
  g["13"].inputs.label = `${args.label} initial`;
  g["35"].inputs.scene_json = args.preset.scene_json;
  g["35"].inputs.camera_extension = args.preset.camera_extension;
  g["38"].inputs.filename_prefix = `interaction/${args.label}/final`;
  g["5"].inputs.building_pipe = ["3", 0];
  g["13"].inputs.scene_info = ["35", 6];
  g["60"] = {
    class_type: "YugangPoseLayout",
    inputs: {
      character_pipe: ["7", 0],
      pose_image: ["35", 0],
      owner_a: ["35", 1],
      owner_b: ["35", 2],
      base_prompt: initialPrompt,
      framing: args.framing ?? "normal",
      spacing: args.spacing ?? "together",
      canvas_aspect: args.width / args.height,
    },
  };
  Object.assign(g["11"].inputs, { character_pipe: ["60", 0], prompt: ["60", 1] });
  const passDesc = args.parts.map((p) => partDesc(p, args.pbypass, args.promptProfile?.stripScoreTags)).join(", ");
  let passModel: Link = ["8", 0];
  let passClip: Link = ["9", 0];
  let chainId = 93;
  for (const p of args.parts) {
    if (!p.role?.lora) continue;
    g[String(chainId)] = loraLoader(passModel, passClip, p.role.lora.file, p.role.lora.weight, loraMode);
    passModel = [String(chainId), 0];
    passClip = [String(chainId), 1];
    chainId++;
  }
  const passPositive = [qualityPrefix, args.bypass, normCommon, passDesc, styleSuffix].filter(Boolean).join(", ");
  g["71"].inputs = { text: passPositive, clip: passClip };
  g["74"].inputs = { text: neg, clip: passClip };
  const passModelLink: Link = args.disableShift === true ? passModel : ["99", 0];
  if (args.disableShift !== true) g["99"].inputs.model = passModel;
  Object.assign(g["72"].inputs, { model: passModelLink, seed: passSeed });
  applyStage2b(g, {
    upscaleLoaderId: "21",
    positiveLink: ["71", 0],
    negativeLink: ["74", 0],
    vaeLink: ["10", 0],
    outNode: "38",
    modelLink: passModelLink,
  });
  // 双人模式初采样 RSMultiCharacterSampler 保留 dpmpp_2m/sgm_uniform（待真机 /object_info 确认支持 er_sde/simple 后再切换）；
  // 双人 FaceDetailer 局部正向严禁混入两个角色冲突的外貌 tag（避免瞳色/发色互串），仅保留质量前缀与面部细节词。
  applyConditionalFaceDetailer(g, {
    width: args.width,
    height: args.height,
    clipLink: passClip,
    negativeLink: ["74", 0],
    vaeLink: ["10", 0],
    outNode: "38",
    qualityPrefix,
    modelLink: passModelLink,
  });
  bypassShiftNodes(g, args.disableShift, passModel);
  applyHd(g, args.hd, "38");
  return g;
}

function toDrawMultiPart(part: MultiPart): DrawMultiPart {
  return {
    text: part.text,
    ...(part.role ? { role: { inject: part.role.inject, lora: { file: part.role.file, weight: part.role.weight } } } : {}),
  };
}

/** 双人姿态：RS 区域 + Pose3D + Camera → 超分 → pass@2x（兼容旧签名）。 */
export function makeInteractionGraph(args: InteractionDraw): Graph {
  return buildMultiGraph({
    ...args,
    parts: args.parts.map(toDrawMultiPart),
  });
}

interface SingleBuildInput {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  passSeed?: number;
  preset: InteractionPreset;
  part: DrawMultiPart;
  label: string;
  hd?: boolean;
  style?: DrawLoraRef;
  bypass?: string;
  pbypass?: string;
  nbypass?: string;
  modelFile?: string;
  loraMode?: AnimaLoraMode;
  promptProfile?: DrawPromptProfile;
  disableShift?: boolean;
}

function buildSingleGraph(args: SingleBuildInput): Graph {
  if (args.part.text.length > 800) throw new Error("invalid single part text");
  if (args.style !== undefined) assertValidLora(args.style.file, args.style.weight, "invalid single style");
  const effectiveRoleLora = args.part.role?.lora;
  if (effectiveRoleLora !== undefined) assertValidLora(effectiveRoleLora.file, effectiveRoleLora.weight, "invalid single role");
  if (!Number.isInteger(args.width) || !Number.isInteger(args.height) || args.width % 8 !== 0 || args.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  const g = structuredClone(SINGLE_TEMPLATE);
  if (args.modelFile) g["1"].inputs.unet_name = args.modelFile;
  const loraMode = args.loraMode ?? "remap";
  const qualityPrefix = resolveQualityPrefix(String(INTERACTION_TEMPLATE["11"].inputs.prompt), args.promptProfile);
  const styleSuffix = stripTrailingComma(args.promptProfile?.styleSuffix ?? INTERACTION_STYLE);
  const neg = resolveNegative(INTERACTION_NEGATIVE, args.promptProfile, args.nbypass);
  const seed = args.seed ?? randomBytes(4).readUInt32BE(0);
  const passSeed = args.passSeed ?? randomBytes(4).readUInt32BE(0);
  const hasSubjectCount = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i.test(args.prompt);
  const commonPrompt = hasSubjectCount ? args.prompt : `1girl, solo, ${args.prompt}`;
  const multiSubject = isMultiSubjectPrompt(commonPrompt);
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const partText = normalizeAnimaPrompt(args.part.text, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const roleInject = args.part.role ? escapeInjected(normalizeTagForm(multiRoleTags(args.part))) : "";
  const positive = multiSubject
    ? joinPromptSegments([qualityPrefix, args.bypass, args.pbypass, insertRoleAfterSubjectCount(normCommon, roleInject), partText, styleSuffix])
    : joinPromptSegments([qualityPrefix, args.bypass, args.pbypass, normCommon, partText, roleInject, styleSuffix]);
  const passPositive = positive;
  let modelOut: Link = ["1", 0];
  let clipOut: Link = ["2", 0];
  if (args.style) {
    g["88"] = loraLoader(modelOut, clipOut, args.style.file, args.style.weight, loraMode);
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (effectiveRoleLora) {
    g["4"] = loraLoader(modelOut, clipOut, effectiveRoleLora.file, effectiveRoleLora.weight, loraMode);
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  } else {
    delete g["4"];
  }
  if (args.disableShift !== true) {
    g["98"].inputs.model = modelOut;
    g["99"].inputs.model = modelOut;
  }
  const passModelLink: Link = args.disableShift === true ? modelOut : ["99", 0];
  g["11"].inputs.model = ["101", 0];
  g["27"].inputs.model = passModelLink;
  for (const id of ["7", "8", "25", "26"]) g[id].inputs.clip = clipOut;
  g["7"].inputs.text = positive;
  g["8"].inputs.text = neg;
  g["10"].inputs.width = args.width;
  g["10"].inputs.height = args.height;
  g["11"].inputs.seed = seed;
  g["27"].inputs.seed = passSeed;
  g["25"].inputs.text = passPositive;
  g["26"].inputs.text = neg;
  g["12"].inputs.filename_prefix = `interaction/${args.label}/initial`;
  g["38"].inputs.filename_prefix = `interaction/${args.label}/final`;
  applyStage2b(g, {
    upscaleLoaderId: "21",
    positiveLink: ["25", 0],
    negativeLink: ["26", 0],
    vaeLink: ["3", 0],
    outNode: "38",
    modelLink: passModelLink,
  });
  applyConditionalFaceDetailer(g, {
    width: args.width,
    height: args.height,
    clipLink: clipOut,
    modelLink: passModelLink,
    negativeLink: ["26", 0],
    vaeLink: ["3", 0],
    outNode: "38",
    qualityPrefix,
    // 多主体（双人/多人）传单一角色 LoRA 时，绝不把单角色特征词刷进所有检出人脸（防另一人变同脸）
    roleInject: multiSubject ? undefined : roleInject,
  });
  bypassShiftNodes(g, args.disableShift, modelOut);
  applyHd(g, args.hd, "38");
  return g;
}

const REGIONAL_MULTI_DEPS: RegionalMultiDeps = {
  normalizeAnimaPrompt,
  joinPromptSegments,
  stripRoleSubjectTags,
  normalizeTagForm,
  escapeInjected,
  singleTemplate: SINGLE_TEMPLATE,
  defaultQualityPrefix: String(INTERACTION_TEMPLATE["11"].inputs.prompt),
  defaultNegative: INTERACTION_NEGATIVE,
  defaultStyleSuffix: INTERACTION_STYLE,
  validateParts,
  loraLoader,
  resolveQualityPrefix,
  resolveNegative,
  stripTrailingComma,
  applyStage2b,
  applyHd,
};

/** 单人姿态：workflow-interaction-single.json 模板 + 注入（兼容旧签名）。 */
export function makeInteractionSingleGraph(args: {
  prompt: string; width: number; height: number; seed?: number; passSeed?: number;
  preset: InteractionPreset; part: MultiPart; label: string; hd?: boolean;
  bypass?: string; pbypass?: string;
}): Graph {
  return buildSingleGraph({
    ...args,
    part: toDrawMultiPart(args.part),
  });
}

function getRequiredPreset(name: string): InteractionPreset {
  const preset = INTERACTION_PRESETS[name];
  if (!preset) throw new Error(`draw preset contract mismatch: missing ${name}`);
  return preset;
}

export interface AnimaFamilyBackendOptions {
  readonly id: DrawBackendId;
  readonly defaultModelFile: string;
  readonly loraMode: AnimaLoraMode;
  readonly allowMulti: boolean;
  /** 仅 anima3.8b 为 true：去掉 ModelSamplingAuraFlow shift 节点，模型直连采样器；2.9b / 2b 保持模板 98/99。 */
  readonly disableShift?: boolean;
}

export function createAnimaFamilyBackend(options: AnimaFamilyBackendOptions): DrawBackend {
  return {
    id: options.id,
    loraFamily: "anima",
    defaultModelFile: options.defaultModelFile,
    ratioSizes: ANIMA38B_RATIO_SIZES,
    capabilities: {
      modes: { single: true, fast: true, ref: true, multi: options.allowMulti },
      hd: true,
      styleModes: ["single", "fast", "ref"],
      framing: options.allowMulti,
      spacing: options.allowMulti,
      layout: options.allowMulti,
      placement: options.allowMulti,
    },
    extraModelFileFields: {
      UltralyticsDetectorProvider: ["model_name"],
    },
    validateStartup(): void {
      validateAnima38bTemplates();
      getRequiredPreset("single-haystack");
      getRequiredPreset("sit-haystack");
    },
    buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
      const modelFile = request.modelFile ?? options.defaultModelFile;
      if (request.mode === "single") {
        const preset = getRequiredPreset("single-haystack");
        const graph = buildSingleGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          seed: request.seed,
          preset,
          part: { text: "", ...(request.role ? { role: request.role } : {}) },
          label: "single-haystack",
          hd: request.hd,
          style: request.style,
          bypass: request.bypass,
          pbypass: request.pbypass,
          nbypass: request.nbypass,
          modelFile,
          loraMode: options.loraMode,
          promptProfile: request.promptProfile,
          disableShift: options.disableShift,
        });
        return {
          graph,
          outputNode: "38",
          outputType: "output",
          deadline: 1_500_000,
          workingVariant: "draw_interaction",
          stageNodes: undefined,
          stageMap: {
            sketch: ["14", "22"],
            refine: ["196", "199"],
            detail: request.hd ? ["213", "96"] : ["213"],
          },
        };
      }
      if (request.mode === "multi") {
        if (!options.allowMulti) throw new Error(`unsupported draw mode: ${String(request.mode)}`);
        const parts = request.parts ?? [];
        const layout: DrawMultiLayout = request.layout ?? "left_right";
        const graph = buildRegionalMultiGraph(
          {
            prompt: request.prompt,
            width: request.width,
            height: request.height,
            seed: request.seed,
            parts,
            label: "sit-haystack",
            layout,
            hd: request.hd,
            fast: request.fast,
            bypass: request.bypass,
            pbypass: request.pbypass,
            nbypass: request.nbypass,
            framing: request.framing,
            spacing: request.spacing,
            placement: request.placement,
            modelFile,
            loraMode: options.loraMode,
            promptProfile: request.promptProfile,
            disableShift: options.disableShift,
          },
          REGIONAL_MULTI_DEPS,
        );
        if (request.fast === true) {
          return {
            graph,
            outputNode: "38",
            outputType: "output",
            deadline: 600_000,
            workingVariant: "draw_fast",
            stageNodes: undefined,
            stageMap: { sketch: ["12", "22"] },
          };
        }
        return {
          graph,
          outputNode: "38",
          outputType: "output",
          deadline: 1_500_000,
          workingVariant: "draw_interaction",
          stageNodes: undefined,
          stageMap: {
            sketch: ["12", "22"],
            refine: ["196", "199"],
            ...(request.hd ? { detail: ["96"] } : {}),
          },
        };
      }
      if (request.mode === "fast") {
        const graph = buildDirectGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          hd: request.hd,
          fast: true,
          seed: request.seed,
          role: request.role,
          style: request.style,
          bypass: request.bypass,
          bypassP: request.pbypass,
          nbypass: request.nbypass,
          modelFile,
          loraMode: options.loraMode,
          promptProfile: request.promptProfile,
          disableShift: options.disableShift,
        });
        return {
          graph,
          outputNode: "9",
          outputType: "temp",
          deadline: 240_000,
          workingVariant: "draw_fast",
          stageNodes: ["43", "91"],
        };
      }
      if (request.mode === "ref") {
        const graph = buildDirectGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          hd: request.hd,
          fast: request.fast,
          seed: request.seed,
          role: request.role,
          style: request.style,
          ref: { strength: request.refStrength ?? 0.45, inputName: request.refInputName },
          bypass: request.bypass,
          bypassP: request.pbypass,
          nbypass: request.nbypass,
          modelFile,
          loraMode: options.loraMode,
          promptProfile: request.promptProfile,
          disableShift: options.disableShift,
        });
        return {
          graph,
          outputNode: "9",
          outputType: "temp",
          deadline: request.fast ? 240_000 : 480_000,
          workingVariant: request.fast ? "draw_fast" : "draw",
          stageNodes: ["43", "91"],
          ...(request.fast ? {} : {
            stageMap: {
              sketch: ["43", "91"],
              refine: ["196", "199"],
              ...(request.hd ? { detail: ["96"] } : {}),
            },
          }),
        };
      }
      throw new Error(`unsupported draw mode: ${String(request.mode)}`);
    },
  };
}

export const anima38bBackend: DrawBackend = createAnimaFamilyBackend({
  id: DEFAULT_DRAW_BACKEND,
  defaultModelFile: "DeltaMix 3.8B V8.safetensors",
  loraMode: "remap",
  allowMulti: true,
  disableShift: true,
});
