/**
 * DeltaMix 3.8B V8 独立后端（anima3.8b，默认底模）。
 *
 * 「一模型一独立管线」：本目录（index.ts / regional-multi.ts / *.json）自包含 V8 的全部构图与采样参数，
 * 严禁被其它后端 import，也严禁 import 其它后端目录；仅允许复用 `../anima-primitives.ts` 的无状态纯函数。
 * - 全模式（single / fast / ref / multi / FaceDetailer / HD 像素超分）无 ModelSamplingAuraFlow shift 节点（ComfyUI 原生 shift=3.0）：
 *   模板中的 "98"/"99" 仅作占位，构图时统一删除并将 HaDeS "101" 与各 KSampler 直连 LoRA 链输出的 model；
 * - 采样器统一 dpmpp_2m / sgm_uniform（初采样 40 步 cfg 4.5；Stage 2a 1.4x 精修对齐 NL2：20 步 cfg 3.0 denoise 0.32；
 *   fast 初采样降到 30 步（Stage 2a 仍 20 步 denoise 0.32）且基础分辨率等比压到 FAST_TARGET_PIXELS（960×1280 ≈ 1.23 MP，16 对齐）、不开 FaceDetailer；FaceDetailer 18 步 denoise 0.34）；
 * - 推理加速（BF16 无损，严禁 FP8 / SageAttention3）：UNETLoader 保持 weight_dtype "default"，其后、LoRA 链之前
 *   全模式（single / fast / ref / multi / interaction）挂 PatchSageAttention "901"（SageAttention2 INT8，肉眼无损）；
 *   AnimaFirstBlockCache "902"（BF16 首块残差跳步缓存）分两套锁定档位：fast 均衡档（fast=true：阈值 0.10 / 0.15~0.90 / 最多连跳 2）
 *   与 single 高画质档（single 且非 hd：阈值 0.06 / 0.20~0.80 / 最多连跳 1）；hd=true 的 single、非 fast 的 ref / multi 与姿态互动路径不挂 "902"；
 * - 扩散止步于 Stage 2a（~3.5 MP）：正常模式 Stage 2a（1.4x 超分精修）一次；HD 模式在 Stage 2a（及 FaceDetailer）之后
 *   叠加纯像素超分 4x-AnimeSharp × 0.375（净 1.5x，累计 2.1x，0 扩散），fast 忽略 hd；
 * - single（远景小脸 FaceDetailer）/ fast / ref / multi（RS 注意力区域隔离）。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link, Node } from "../../engine.ts";
import { DEFAULT_DRAW_BACKEND } from "../ids.ts";
import {
  assertValidAnimaLora,
  calcRemoteFaceMaxArea,
  createAnimaLoraNode,
  escapeInjected,
  fitFastBaseSize,
  insertRoleAfterSubjectCount,
  isMultiSubjectPrompt,
  joinPromptSegments,
  normalizeAnimaPrompt,
  normalizeTagForm,
  stripRoleSubjectTags,
  stripTrailingComma,
} from "../anima-primitives.ts";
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

export { calcRemoteFaceMaxArea, isMultiSubjectPrompt, joinPromptSegments, normalizeAnimaPrompt };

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
  /** V8 正常档位（~2.0 MP），全部为 16 的倍数以兼容双人 RS 画布校验。 */
  "1:1": [1408, 1408],
  "3:4": [1248, 1664],
  "4:3": [1664, 1248],
  "2:3": [1152, 1728],
  "3:2": [1728, 1152],
  "9:16": [1072, 1904],
  "16:9": [1904, 1072],
  "9:19.5": [960, 2080], // 960 / 2080 = 9 / 19.5 精确比例，32 倍数，1.997MP
};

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

/** V8 默认无头部质量/二次元前缀（promptProfile.qualityPrefix 显式传入时可覆写）。 */
const DEFAULT_QUALITY_PREFIX = "";

/** 正向开头质量前缀：只认 promptProfile.qualityPrefix。 */
function resolveQualityPrefix(defaultQuality: string, profile?: DrawPromptProfile): string {
  return normalizeAnimaPrompt(profile?.qualityPrefix ?? defaultQuality, { stripScoreTags: profile?.stripScoreTags });
}

/** V8 默认尾部二次元锚点与质量词：拼在正向词最末尾（正文 / 角色注入 / bypass 之后）；promptProfile.styleSuffix 显式传 "" 可关闭。 */
export const ANIMA38B_DEFAULT_STYLE_SUFFIX =
  "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7";
const DEFAULT_QUALITY_SUFFIX = ANIMA38B_DEFAULT_STYLE_SUFFIX;
function resolveQualitySuffix(defaultSuffix: string, profile?: DrawPromptProfile): string {
  return stripTrailingComma(profile?.styleSuffix ?? defaultSuffix);
}

/** Stage 2a 累计边长倍率（模板自带 4x 超分 × 0.35）。 */
const STAGE2A_CUMULATIVE_SCALE = 1.4;
/**
 * fast 模式基础分辨率目标像素数（≈1.00 MP，3:4 对应 864×1152 → 1.4x 输出 ~1.95 MP）。
 * RTX 5090 D 实测：完整步数 + Stage 2a 1.4x 精修 + PatchSageAttention + AnimaFirstBlockCache，V8 14.68s（端到端体感 ~20s 内）。
 */
const FAST_TARGET_PIXELS = 864 * 1152;
/**
 * fast 档 Stage 1（初采样）步数：仅 fast=true（fast / ref+fast）生效，single / hd / 非 fast ref 保持模板 40 步；Stage 2a 仍 20 步 denoise 0.32。
 * 与 single 拉开速度梯度，配合 FAST_TARGET_PIXELS 降分辨率与 AnimaFirstBlockCache fast 均衡档跳步。
 */
const FAST_STAGE1_STEPS = 30;

/**
 * 推理加速节点（BF16 无损基线，严禁 FP8 / SageAttention3，UNETLoader 保持 weight_dtype "default"）：
 * - "901" PatchSageAttention（backend "sage" = SageAttention2 INT8，1:1 肉眼几乎无损、提速约 19%）：全模式挂接；
 * - "902" AnimaFirstBlockCache（BF16 首块残差跳步缓存）：按 AnimaFbCacheProfile 两套锁定档位挂接（见 FBCACHE_PROFILES）。
 * 两者均插在 UNETLoader 之后、LoRA 链之前，因此所有采样器（初采样 / Stage 2a / FaceDetailer / RS 区域采样）统一取加速后的 model。
 */
const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";

/**
 * AnimaFirstBlockCache 锁定档位（两套参数互斥、严禁自由调参）：
 * - "fast"：fast 均衡档，所有 fast=true 的模式（fast / ref+fast / multi+fast）。V8（dpmpp_2m）步间首块残差 rel_diff 实测 0.037~0.132，阈值取 0.10；
 * - "single"：single 高画质档，仅 single 且非 hd（hd=true 的 single 只保留 PatchSageAttention）。阈值收紧到 0.06、
 *   跳步区间收窄到 0.20~0.80、最多连跳 1 步，以更少的跳步换更低的画质损失；
 * - 不传：不挂 "902"（hd=true 的 single、非 fast 的 ref / multi 与姿态互动路径）。
 */
export type AnimaFbCacheProfile = "fast" | "single";
export const FBCACHE_PROFILES: Readonly<Record<AnimaFbCacheProfile, Readonly<Record<string, number>>>> = {
  fast: { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
  single: { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 },
};

/** 在 unetNodeId 之后插入推理加速补丁（fbCache 为空时不挂 AnimaFirstBlockCache），返回 LoRA 链 / 采样器应使用的 model 链尾。 */
function accelerateModel(g: Graph, unetNodeId: string, fbCache?: AnimaFbCacheProfile): Link {
  g[SAGE_ATTENTION_NODE_ID] = { class_type: "PatchSageAttention", inputs: { model: [unetNodeId, 0], backend: "sage" } };
  if (!fbCache) return [SAGE_ATTENTION_NODE_ID, 0];
  g[FIRST_BLOCK_CACHE_NODE_ID] = {
    class_type: "AnimaFirstBlockCache",
    inputs: { model: [SAGE_ATTENTION_NODE_ID, 0], ...FBCACHE_PROFILES[fbCache] },
  };
  return [FIRST_BLOCK_CACHE_NODE_ID, 0];
}

/** 按 request 判定应挂的 AnimaFirstBlockCache 档位：fast=true → fast 均衡档；single 且非 hd → 高画质档；其余不挂。 */
function resolveFbCacheProfile(request: Pick<DrawBuildRequest, "mode" | "fast" | "hd">): AnimaFbCacheProfile | undefined {
  if (request.fast === true) return "fast";
  if (request.mode === "single" && request.hd !== true) return "single";
  return undefined;
}

/**
 * 加速契约纯函数自检：UNETLoader 恒为 BF16（weight_dtype "default"，严禁 FP8）；"901" PatchSageAttention(backend "sage")
 * 必须存在且是 UNETLoader 的唯一消费者（任何节点不得绕过）；"902" AnimaFirstBlockCache 出现时必须串在 "901" 之后，
 * 且参数必须与 FBCACHE_PROFILES 中某一套锁定档位逐字段完全一致（拒绝任何其它取值）。
 */
export function validateAnima38bAccelInvariants(graph: Graph): void {
  const unetIds = Object.keys(graph).filter((id) => graph[id]?.class_type === "UNETLoader");
  if (!unetIds.length) throw new Error("draw anima3.8b contract mismatch: missing UNETLoader");
  for (const id of unetIds) {
    if (graph[id]?.inputs.weight_dtype !== "default") {
      throw new Error(`draw anima3.8b contract mismatch: node ${id} weight_dtype must be default (BF16)`);
    }
  }
  const sage = graph[SAGE_ATTENTION_NODE_ID];
  if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage") {
    throw new Error(`draw anima3.8b contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must be PatchSageAttention(backend "sage")`);
  }
  const sageSrc = sage.inputs.model;
  if (!Array.isArray(sageSrc) || !unetIds.includes(String(sageSrc[0]))) {
    throw new Error(`draw anima3.8b contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must take UNETLoader output`);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === SAGE_ATTENTION_NODE_ID) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && unetIds.includes(String(value[0]))) {
        throw new Error(`draw anima3.8b contract mismatch: node ${id} bypasses PatchSageAttention`);
      }
    }
  }
  const cache = graph[FIRST_BLOCK_CACHE_NODE_ID];
  if (!cache) return;
  if (
    cache.class_type !== "AnimaFirstBlockCache"
    || !Array.isArray(cache.inputs.model)
    || cache.inputs.model[0] !== SAGE_ATTENTION_NODE_ID
  ) {
    throw new Error(`draw anima3.8b contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} must follow PatchSageAttention`);
  }
  const locked = Object.values(FBCACHE_PROFILES).some((profile) =>
    (Object.entries(profile) as [string, number][]).every(([key, value]) => cache.inputs[key] === value),
  );
  if (!locked) {
    throw new Error(`draw anima3.8b contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} params locked`);
  }
}

/** HD 专属纯像素超分：在 outNode 当前输入图（Stage 2a 解码图 / FaceDetailer 输出）之后接 4x-AnimeSharp × 0.375（净 1.5x），0 扩散。 */
function applyHd(g: Graph, hd: boolean | undefined, outNode: string): void {
  if (hd !== true) return;
  const image = g[outNode].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
  g[outNode].inputs.images = ["97", 0];
}

const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;

/** Impact-Pack SEGSRangeFilter 的 area(=w*h) 为外扩后 crop_region 的绝对像素面积，按画布像素与 crop_factor² 换算。 */
function remoteFaceMaxArea(width: number, height: number): number {
  return calcRemoteFaceMaxArea(width, height, DETAILER_CROP_FACTOR, DETAILER_MAX_FACE_RATIO);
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
  /** FaceDetailer 输入图相对原画布的累计边长倍率（固定 1.4 = Stage 2a 解码图，HD 像素超分在 FaceDetailer 之后）。 */
  readonly imageScale: number;
  readonly seed?: number;
  /** FaceDetailer 模型来源（LoRA 链输出，无 shift 节点）。 */
  readonly modelLink: Link;
}

/** 仅对远景小脸（面积 < 4%）触发局部低降噪重绘，特写大脸自动跳过；局部正向严禁混入全身/背景 tag。 */
function applyConditionalFaceDetailer(g: Graph, opts: FaceDetailerOptions): void {
  if (opts.imageScale !== STAGE2A_CUMULATIVE_SCALE) {
    throw new Error("invalid face detailer image scale");
  }
  const image = g[opts.outNode].inputs.images;
  const stage2bW = Math.round(opts.width * opts.imageScale);
  const stage2bH = Math.round(opts.height * opts.imageScale);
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
      max_value: remoteFaceMaxArea(stage2bW, stage2bH),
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
      model: opts.modelLink,
      clip: opts.clipLink,
      vae: opts.vaeLink,
      guide_size: 512,
      guide_size_for: true,
      max_size: 768,
      seed: opts.seed ?? randomBytes(4).readUInt32BE(),
      steps: 18,
      cfg: 3.0,
      sampler_name: "dpmpp_2m",
      scheduler: "sgm_uniform",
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
  promptProfile?: DrawPromptProfile;
}

/** 内部直出/fast/ref/ref+fast 构图器：支持仅 inject 降级角色（role.lora 为 undefined）。 */
function buildDirectGraph(args: DirectBuildInput): Graph {
  const graph = structuredClone(TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;
  // 推理加速：UNETLoader → PatchSageAttention（fast 再串 fast 均衡档 AnimaFirstBlockCache）→ LoRA 链
  const acceleratedModel = accelerateModel(graph, "1", args.fast === true ? "fast" : undefined);
  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  graph["72"].inputs.seed = randomBytes(4).readUInt32BE();
  graph["7"].inputs.cfg = args.cfg ?? 4.5;
  graph["6"].inputs.width = args.width ?? 1248;
  graph["6"].inputs.height = args.height ?? 1664;
  const inject = args.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(args.role.inject))) : "";
  const promptText = normalizeAnimaPrompt(args.prompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const quality4 = resolveQualityPrefix(DEFAULT_QUALITY_PREFIX, args.promptProfile);
  const quality71 = resolveQualityPrefix(DEFAULT_QUALITY_PREFIX, args.promptProfile);
  const neg = resolveNegative(String(graph["5"].inputs.text), args.promptProfile, args.nbypass);
  const multiSubject = isMultiSubjectPrompt(promptText);
  const directBody = multiSubject ? insertRoleAfterSubjectCount(promptText, inject) : joinPromptSegments([promptText, inject]);
  const qualitySuffix = resolveQualitySuffix(DEFAULT_QUALITY_SUFFIX, args.promptProfile);
  graph["4"].inputs.text = joinPromptSegments([quality4, args.bypassP, directBody, args.bypass, qualitySuffix]);
  graph["71"].inputs.text = joinPromptSegments([quality71, args.bypassP, directBody, args.bypass, qualitySuffix]);
  graph["5"].inputs.text = neg;
  let modelOut: Link = acceleratedModel;
  if (args.style) {
    graph["88"] = createAnimaLoraNode(acceleratedModel, ["2", 0], args.style.file, args.style.weight, "remap");
    modelOut = ["88", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["88", 1];
  }
  if (args.role?.lora) {
    const up: { model: Link; clip: Link } = args.style ? { model: ["88", 0], clip: ["88", 1] } : { model: acceleratedModel, clip: ["2", 0] };
    graph["93"] = createAnimaLoraNode(up.model, up.clip, args.role.lora.file, args.role.lora.weight, "remap");
    modelOut = ["93", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["93", 1];
  }
  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    if (args.fast !== true) graph["7"].inputs.steps = 38;
    delete graph["6"];
  }
  if (args.fast === true) {
    // fast：Stage 1 降到 FAST_STAGE1_STEPS（30 步），Stage 2a 保持 NL2 参数（20 步、denoise 0.32、无 shift + dpmpp_2m / sgm_uniform），
    // 不开 FaceDetailer，仅将基础分辨率等比压到 FAST_TARGET_PIXELS（3:4 对应 960×1280 → 1.4× 约 1344×1792，约 18.5s）。
    if (graph["6"]) {
      const [fastW, fastH] = fitFastBaseSize(args.width ?? 1152, args.height ?? 1536, FAST_TARGET_PIXELS);
      graph["6"].inputs.width = fastW;
      graph["6"].inputs.height = fastH;
    }
    graph["7"].inputs.steps = FAST_STAGE1_STEPS;
    graph["7"].inputs.sampler_name = "dpmpp_2m";
    graph["7"].inputs.scheduler = "sgm_uniform";
    graph["92"].inputs.scale_by = 0.35;
    Object.assign(graph["72"].inputs, {
      model: modelOut,
      latent_image: ["70", 0] as Link,
      steps: 20,
      cfg: 3.0,
      denoise: 0.32,
      sampler_name: "dpmpp_2m",
      scheduler: "sgm_uniform",
    });
    graph["101"].inputs.model = modelOut;
    delete graph["98"];
    delete graph["99"];
    return graph;
  }
  applyHd(graph, args.hd, "9");
  // 无 shift：HaDeS 与 Stage 2a 直连 LoRA 链输出，删除占位 shift 节点。
  graph["101"].inputs.model = modelOut;
  graph["72"].inputs.model = modelOut;
  delete graph["98"];
  delete graph["99"];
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
    if (p.role?.lora !== undefined) assertValidAnimaLora(p.role.lora.file, p.role.lora.weight, "invalid multi role");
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
  promptProfile?: DrawPromptProfile;
}

function buildMultiGraph(args: MultiBuildInput): Graph {
  validateParts(args.parts);
  if (!Number.isInteger(args.width) || !Number.isInteger(args.height) || args.width % 8 !== 0 || args.height % 8 !== 0) {
    throw new Error("invalid interaction canvas");
  }
  const g = structuredClone(INTERACTION_TEMPLATE);
  if (args.modelFile) g["8"].inputs.unet_name = args.modelFile;
  // 推理加速：全模式 PatchSageAttention（姿态互动路径无 fast 档，不挂 AnimaFirstBlockCache）
  const acceleratedModel = accelerateModel(g, "8");
  const qualityPrefix = resolveQualityPrefix(DEFAULT_QUALITY_PREFIX, args.promptProfile);
  const styleSuffix = resolveQualitySuffix(DEFAULT_QUALITY_SUFFIX, args.promptProfile);
  const neg = resolveNegative(INTERACTION_NEGATIVE, args.promptProfile);
  const seed = args.seed ?? randomBytes(4).readUInt32BE(0);
  const passSeed = args.passSeed ?? randomBytes(4).readUInt32BE(0);
  const commonPrompt = /^2girls(?:\s|,)/i.test(args.prompt) ? args.prompt : `2girls, ${args.prompt}`;
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const initialPrompt = [qualityPrefix, normCommon, args.bypass, styleSuffix].filter(Boolean).join(", ");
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
  let passModel: Link = acceleratedModel;
  let passClip: Link = ["9", 0];
  let chainId = 93;
  for (const p of args.parts) {
    if (!p.role?.lora) continue;
    g[String(chainId)] = createAnimaLoraNode(passModel, passClip, p.role.lora.file, p.role.lora.weight, "remap");
    passModel = [String(chainId), 0];
    passClip = [String(chainId), 1];
    chainId++;
  }
  const passPositive = [qualityPrefix, normCommon, passDesc, args.bypass, styleSuffix].filter(Boolean).join(", ");
  g["71"].inputs = { text: passPositive, clip: passClip };
  g["74"].inputs = { text: neg, clip: passClip };
  // 无 shift：HaDeS / Stage 2a / FaceDetailer 直连 LoRA 链输出，删除占位 shift 节点。
  const passModelLink: Link = passModel;
  g["101"].inputs.model = passModel;
  delete g["98"];
  delete g["99"];
  Object.assign(g["72"].inputs, { model: passModelLink, seed: passSeed });
  // 双人模式初采样 RSMultiCharacterSampler 走 dpmpp_2m/sgm_uniform（与全模式无 shift 方案一致）；
  // 双人 FaceDetailer 局部正向严禁混入两个角色冲突的外貌 tag（避免瞳色/发色互串），仅保留面部细节词（局部不加质量词）。
  applyConditionalFaceDetailer(g, {
    width: args.width,
    height: args.height,
    clipLink: passClip,
    negativeLink: ["74", 0],
    vaeLink: ["10", 0],
    outNode: "38",
    qualityPrefix,
    modelLink: passModelLink,
    imageScale: STAGE2A_CUMULATIVE_SCALE,
  });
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
  promptProfile?: DrawPromptProfile;
}

function buildSingleGraph(args: SingleBuildInput): Graph {
  if (args.part.text.length > 800) throw new Error("invalid single part text");
  if (args.style !== undefined) assertValidAnimaLora(args.style.file, args.style.weight, "invalid single style");
  const effectiveRoleLora = args.part.role?.lora;
  if (effectiveRoleLora !== undefined) assertValidAnimaLora(effectiveRoleLora.file, effectiveRoleLora.weight, "invalid single role");
  if (!Number.isInteger(args.width) || !Number.isInteger(args.height) || args.width % 8 !== 0 || args.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  const g = structuredClone(SINGLE_TEMPLATE);
  if (args.modelFile) g["1"].inputs.unet_name = args.modelFile;
  // 推理加速：single → PatchSageAttention +（非 hd）single 高画质档 AnimaFirstBlockCache；hd=true 只保留 PatchSageAttention
  const acceleratedModel = accelerateModel(g, "1", args.hd === true ? undefined : "single");
  const qualityPrefix = resolveQualityPrefix(DEFAULT_QUALITY_PREFIX, args.promptProfile);
  const styleSuffix = resolveQualitySuffix(DEFAULT_QUALITY_SUFFIX, args.promptProfile);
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
    ? joinPromptSegments([qualityPrefix, args.pbypass, insertRoleAfterSubjectCount(normCommon, roleInject), partText, args.bypass, styleSuffix])
    : joinPromptSegments([qualityPrefix, args.pbypass, normCommon, partText, roleInject, args.bypass, styleSuffix]);
  const passPositive = positive;
  let modelOut: Link = acceleratedModel;
  let clipOut: Link = ["2", 0];
  if (args.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, args.style.file, args.style.weight, "remap");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (effectiveRoleLora) {
    g["4"] = createAnimaLoraNode(modelOut, clipOut, effectiveRoleLora.file, effectiveRoleLora.weight, "remap");
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  } else {
    delete g["4"];
  }
  // 无 shift：HaDeS / Stage 2a / FaceDetailer 直连 LoRA 链输出，删除占位 shift 节点。
  const passModelLink: Link = modelOut;
  g["101"].inputs.model = modelOut;
  g["11"].inputs.model = ["101", 0];
  g["27"].inputs.model = passModelLink;
  delete g["98"];
  delete g["99"];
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
    imageScale: STAGE2A_CUMULATIVE_SCALE,
  });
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
  defaultQualityPrefix: DEFAULT_QUALITY_PREFIX,
  defaultNegative: INTERACTION_NEGATIVE,
  defaultStyleSuffix: DEFAULT_QUALITY_SUFFIX,
  validateParts,
  loraLoader: createAnimaLoraNode,
  resolveQualityPrefix,
  resolveQualitySuffix,
  resolveNegative,
  stripTrailingComma,
  applyHd,
  accelerateModel,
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

/**
 * 启动期加速契约自检：全部模式构图后逐一校验（全模式 SageAttention；AnimaFirstBlockCache 按 resolveFbCacheProfile 挂接：
 * fast=true 走 fast 均衡档、single 且非 hd 走高画质档、其余不挂；含姿态互动兼容路径）。
 */
function validateAnima38bAccelSelfCheck(): void {
  const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
  const base = { prompt: "1girl, solo, smile", width: 1216, height: 912, hd: false } as const;
  const parts: readonly DrawMultiPart[] = [{ text: "left" }, { text: "right" }];
  const cases: readonly DrawBuildRequest[] = [
    { ...base, mode: "single", fast: false },
    { ...base, mode: "single", fast: false, hd: true },
    { ...base, mode: "fast", fast: true },
    { ...base, mode: "ref", fast: false, refInputName },
    { ...base, mode: "ref", fast: true, refInputName },
    { ...base, mode: "multi", fast: false, parts },
    { ...base, mode: "multi", fast: true, parts },
  ];
  for (const request of cases) {
    const graph = anima38bBackend.buildGraph(request).graph;
    validateAnima38bAccelInvariants(graph);
    const expected = resolveFbCacheProfile(request);
    if (expected === undefined) {
      if (graph[FIRST_BLOCK_CACHE_NODE_ID] !== undefined) {
        throw new Error(`draw anima3.8b contract mismatch: AnimaFirstBlockCache must be absent (mode ${request.mode}, fast ${request.fast}, hd ${request.hd})`);
      }
      continue;
    }
    const cache = graph[FIRST_BLOCK_CACHE_NODE_ID];
    if (!cache || (Object.entries(FBCACHE_PROFILES[expected]) as [string, number][]).some(([key, value]) => cache.inputs[key] !== value)) {
      throw new Error(
        `draw anima3.8b contract mismatch: AnimaFirstBlockCache must use ${expected} profile (mode ${request.mode}, fast ${request.fast}, hd ${request.hd})`,
      );
    }
  }
  validateAnima38bAccelInvariants(
    makeInteractionGraph({
      prompt: base.prompt,
      width: base.width,
      height: base.height,
      preset: getRequiredPreset("sit-haystack"),
      parts: [{ text: "left" }, { text: "right" }],
      label: "contract",
    }),
  );
}

/** V8 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima38bBackend: DrawBackend = {
  id: DEFAULT_DRAW_BACKEND,
  loraFamily: "anima",
  defaultModelFile: "DeltaMix 3.8B V8.safetensors",
  ratioSizes: ANIMA38B_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: true },
    hd: true,
    styleModes: ["single", "fast", "ref"],
    framing: true,
    spacing: true,
    layout: true,
    placement: true,
  },
  extraModelFileFields: {
    UltralyticsDetectorProvider: ["model_name"],
  },
  validateStartup(): void {
    validateAnima38bTemplates();
    getRequiredPreset("single-haystack");
    getRequiredPreset("sit-haystack");
    validateAnima38bAccelSelfCheck();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? "DeltaMix 3.8B V8.safetensors";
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
        promptProfile: request.promptProfile,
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
          refine: ["22", "27"],
          detail: request.hd === true ? ["213", "96"] : ["213"],
        },
      };
    }
    if (request.mode === "multi") {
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
          promptProfile: request.promptProfile,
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
          refine: ["22", "27"],
          ...(request.hd === true ? { detail: ["96"] } : {}),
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
        promptProfile: request.promptProfile,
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
        promptProfile: request.promptProfile,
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
            refine: ["91", "72"],
            ...(request.hd === true ? { detail: ["96"] } : {}),
          },
        }),
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
