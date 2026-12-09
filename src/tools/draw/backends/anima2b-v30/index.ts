/**
 * oneObsessionAnima_v30（Anima 2B v3.0）独立后端（anima2b-v30）。
 *
 * 「一模型一独立管线」：本目录（index.ts / *.json）自包含 anima2b-v30 的全部构图与采样参数
 * （原生 LoraLoader 不做 remap、作者 maxfeifei8 v4.0 实测例图采样参数、作者正负向词、画布尺寸表），
 * 严禁被其它后端 import，也严禁 import 其它后端目录；仅允许复用 `../anima-primitives.ts` 的无状态纯函数。
 * 不支持 multi（传入即明确抛错）。
 *
 * 采样 / 超分 / 引导参数对齐作者 v4.0 在 Civitai 发布的 9 张例图原始 metadata（modelId=2695493 / versionId=3301424，Forge Neo 生成）：
 * 8 张 `ER SDE / Simple / 25 steps / CFG 4 / Shift 3.0`（1 张 Euler a / Normal），`Hires upscale 1.5 / Hires steps 25 / Hires CFG 4.0`，全程未挂 HaDeS。
 *
 * - 无 ModelSamplingAuraFlow shift 节点（回归 ComfyUI 原生 shift=3.0）、无 HaDeSAnimaAttentionGuidance：构图时统一删除模板占位节点 "98"/"99"/"101"，
 *   Stage 1 / Stage 2a / FaceDetailer 直连「加速 + LoRA」链尾；
 * - Stage 1（初采样）：er_sde / simple / cfg 4.0（原生 shift=3.0）；步数分档：single（含 hd）32 步，fast / ref 保持作者例图 25 步（拉开 fast 25 → single 32 梯度）；
 * - Stage 2a（Hires.fix）单次 1.5× 像素超分精修（4x-AnimeSharp × 0.375）：er_sde / simple / 25 步 / cfg 4.0 / denoise 0.38
 *   （作者例图 denoise 0.5，按仓库 denoise ≤ 0.40 红线压到 0.38），不再做 Stage 2b 二阶扩散精修；
 * - HD 模式（hd=true）：对齐 V8，在 Stage 2a（及 FaceDetailer）输出之后叠加纯像素超分 4x-AnimeSharp × 0.375（净 1.5×，累计 2.25×，0 扩散）；fast 忽略 hd；
 * - fast：Stage 1 25 步 + Stage 2a 25 步 1.5×（不砍 Stage 2a、不缩倍率），不开 FaceDetailer、忽略 hd，仅叠加 AnimaFirstBlockCache；
 * - 推理加速（BF16 无损，严禁 FP8 / SageAttention3）：UNETLoader 保持 weight_dtype "default"，其后、LoRA 链之前全模式（single / fast / ref）
 *   挂 PatchSageAttention "901"（backend "sage"）；仅 fast 再串 AnimaFirstBlockCache "902"（fast 均衡档：0.10 / 0.15~0.90 / 最多连跳 2），非 fast 不挂；
 * - ref 模式：refStrength 默认 0.45，初采样沿用统一 25 步，不挂 ModelSamplingAuraFlow / HaDeS、不挂 AnimaFirstBlockCache（ref+fast 按 fast 档）；
 * - 仅 single 非 fast 启用远景小脸条件式 FaceDetailer（er_sde / simple，denoise 0.34 ≤ 0.38，输入固定为 Stage 2a 1.5× 解码图，面积阈值按 1.5× 对齐）。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link, Node } from "../../engine.ts";
import {
  assertValidAnimaLora,
  calcRemoteFaceMaxArea,
  createAnimaLoraNode,
  escapeInjected,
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
  DrawMultiPart,
  DrawPromptProfile,
  DrawRatio,
  DrawRoleInput,
} from "../types.ts";

export interface Templates {
  readonly main: Graph;
  readonly interaction: Graph;
  readonly single: Graph;
}

const TEMPLATE = JSON.parse(readFileSync(new URL("./workflow.json", import.meta.url)).toString("utf8")) as Graph;
const INTERACTION_TEMPLATE = JSON.parse(readFileSync(new URL("./workflow-interaction.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./workflow-interaction-single.json", import.meta.url)).toString("utf8")) as Graph;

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
export function validateTemplates(
  templates: Templates = { main: TEMPLATE, interaction: INTERACTION_TEMPLATE, single: SINGLE_TEMPLATE },
  expectedUnet = "oneObsessionAnima_v30.safetensors",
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

validateTemplates();

export const RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1056, 1056],
  "3:4": [912, 1216],
  "4:3": [1216, 912],
  "2:3": [832, 1248],
  "3:2": [1248, 832],
  "9:16": [720, 1280],
  "16:9": [1280, 720],
  "9:19.5": [672, 1456], // 9:19.5（= 6:13）精确解，16 倍数，0.98MP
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

function resolveQualityPrefix(defaultQuality: string, profile?: DrawPromptProfile): string {
  const base = profile?.qualityPrefix ?? defaultQuality;
  return normalizeAnimaPrompt(base, { stripScoreTags: profile?.stripScoreTags });
}

/** UNETLoader "1" 与推理加速节点 ID（与 V8 同编号，仅本目录自用）。 */
const UNET_NODE_ID = "1";
const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";
/**
 * 模板占位节点，构图时统一删除：
 * - "98" / "99" ModelSamplingAuraFlow（shift 6 / 3.5）：回归 ComfyUI 原生 shift=3.0（作者 v4.0 例图 Shift 3.0）；
 * - "101" HaDeSAnimaAttentionGuidance：作者 v4.0 例图（Forge Neo）全程未挂 HaDeS，故不启用注意力引导。
 */
const TEMPLATE_PLACEHOLDER_NODE_IDS = ["98", "99", "101"] as const;

/**
 * 推理加速（BF16 无损基线，严禁 FP8 / SageAttention3，UNETLoader 保持 weight_dtype "default"）：
 * - "901" PatchSageAttention（backend "sage" = SageAttention2 INT8）：全模式（single / fast / ref）挂接；
 * - "902" AnimaFirstBlockCache（BF16 首块残差跳步缓存，对画质有轻微影响）：仅 fast 挂接，参数锁定 fast 均衡档（与 V8 同参：
 *   er_sde 步间首块残差阈值 0.10、跳步区间 0.15~0.90、最多连跳 2 步），single / 非 fast 严禁开启。
 * 两者均插在 UNETLoader 之后、LoRA 链之前，因此所有采样器（初采样 / Stage 2a / FaceDetailer）统一取加速后的 model。
 */
const FAST_FBCACHE_PROFILE = { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 } as const;

/**
 * Stage 1（初采样）作者 v4.0 实测例图参数（9 张中 8 张）：er_sde / simple / 25 步 / cfg 4.0（原生 shift=3.0）。
 * denoise 由调用方决定（直出 1、ref 取 refStrength）；fast / ref 直接沿用 25 步，single（含 hd）单独提到 SINGLE_STAGE1_STEPS。
 */
const STAGE1_SAMPLER = { sampler_name: "er_sde", scheduler: "simple", steps: 25, cfg: 4.0 } as const;
/** single（含 hd）Stage 1 步数：在作者 25 步基础上提到 32，与 fast 25 步拉开速度梯度（Stage 2a 仍 25 步 denoise 0.38）。 */
const SINGLE_STAGE1_STEPS = 32;
/**
 * Stage 2a（Hires.fix）单次 1.5× 像素超分精修：作者例图 `Hires steps 25 / Hires CFG 4.0 / denoise 0.5`，
 * denoise 按仓库 ≤ 0.40 红线压到 0.38。
 */
const STAGE2A_SAMPLER = { sampler_name: "er_sde", scheduler: "simple", steps: 25, cfg: 4.0, denoise: 0.38 } as const;
/** Stage 2a 像素超分倍率：4x-AnimeSharp × 0.375 = 1.5×（作者例图 `Hires upscale 1.5`）。 */
const STAGE2A_SCALE_BY = 0.375;
/** Stage 2a 累计放大倍率（FaceDetailer 远景小脸面积阈值按此对齐）。 */
const STAGE2A_CUMULATIVE_SCALE = 1.5;

/**
 * 在 UNETLoader "1" 之后插入推理加速补丁（fast 再串 AnimaFirstBlockCache），并删除模板占位节点 "98"/"99"（shift）与 "101"（HaDeS）；
 * 调用方必须把 Stage 1 / Stage 2a / FaceDetailer 直连「加速 + LoRA」链尾。返回 LoRA 链应使用的 model 链尾。
 */
function accelerateModel(g: Graph, fast: boolean): Link {
  for (const id of TEMPLATE_PLACEHOLDER_NODE_IDS) delete g[id];
  g[SAGE_ATTENTION_NODE_ID] = { class_type: "PatchSageAttention", inputs: { model: [UNET_NODE_ID, 0], backend: "sage" } };
  if (fast !== true) return [SAGE_ATTENTION_NODE_ID, 0];
  g[FIRST_BLOCK_CACHE_NODE_ID] = {
    class_type: "AnimaFirstBlockCache",
    inputs: { model: [SAGE_ATTENTION_NODE_ID, 0], ...FAST_FBCACHE_PROFILE },
  };
  return [FIRST_BLOCK_CACHE_NODE_ID, 0];
}

/**
 * 加速 / 结构契约纯函数自检：
 * - 全图不得残留 ModelSamplingAuraFlow（回归原生 shift=3.0）与 HaDeSAnimaAttentionGuidance（作者 v4.0 例图未挂 HaDeS）；
 * - UNETLoader 恒为 BF16（weight_dtype "default"，严禁 FP8）；
 * - "901" PatchSageAttention(backend "sage") 必须存在且是 UNETLoader 的唯一消费者（任何节点不得绕过）；
 * - "902" AnimaFirstBlockCache 出现时必须串在 "901" 之后且参数锁定 fast 均衡档（拒绝任何其它取值）。
 */
export function validateAnima2bV30AccelInvariants(graph: Graph): void {
  const unetIds: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} ModelSamplingAuraFlow must be removed (native shift 3.0)`);
    }
    if (node.class_type === "HaDeSAnimaAttentionGuidance") {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} HaDeSAnimaAttentionGuidance must be removed (author v4.0 without HaDeS)`);
    }
    if (node.class_type === "UNETLoader") {
      if (node.inputs.weight_dtype !== "default") {
        throw new Error(`draw anima2b-v30 contract mismatch: node ${id} weight_dtype must be default (BF16)`);
      }
      unetIds.push(id);
    }
  }
  const sage = graph[SAGE_ATTENTION_NODE_ID];
  if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage") {
    throw new Error(`draw anima2b-v30 contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must be PatchSageAttention(backend "sage")`);
  }
  const sageSrc = sage.inputs.model;
  if (!Array.isArray(sageSrc) || !unetIds.includes(String(sageSrc[0]))) {
    throw new Error(`draw anima2b-v30 contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must take UNETLoader output`);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === SAGE_ATTENTION_NODE_ID) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && unetIds.includes(value[0])) {
        throw new Error(`draw anima2b-v30 contract mismatch: node ${id} bypasses PatchSageAttention`);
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
    throw new Error(`draw anima2b-v30 contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} must follow PatchSageAttention`);
  }
  if (!(Object.entries(FAST_FBCACHE_PROFILE) as [string, number][]).every(([key, value]) => cache.inputs[key] === value)) {
    throw new Error(`draw anima2b-v30 contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} params locked`);
  }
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
  readonly seed?: number;
  /** FaceDetailer 采样器模型来源：加速 + LoRA 链尾。 */
  readonly modelLink: Link;
}

/** 仅对远景小脸（面积 < 4%）触发局部低降噪重绘，特写大脸自动跳过；局部正向严禁混入全身/背景 tag。输入固定为 Stage 2a 1.5× 解码图。 */
function applyConditionalFaceDetailer(g: Graph, opts: FaceDetailerOptions): void {
  const image = g[opts.outNode].inputs.images;
  const stage2aW = Math.round(opts.width * STAGE2A_CUMULATIVE_SCALE);
  const stage2aH = Math.round(opts.height * STAGE2A_CUMULATIVE_SCALE);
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
      max_value: remoteFaceMaxArea(stage2aW, stage2aH),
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

/**
 * HD 纯像素超分：在 outNode 当前输入图（Stage 2a 1.5× 解码图，或 FaceDetailer 输出）之后接 95/96/97（4x-AnimeSharp × 0.375，净 1.5×），
 * 累计 2.25×，0 扩散；hd !== true 时无操作（fast 路径不调用）。
 */
function applyHd(g: Graph, hd: boolean | undefined, outNode: string): void {
  if (hd !== true) return;
  const image = g[outNode].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
  g[outNode].inputs.images = ["97", 0];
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
  const fast = args.fast === true;
  // 推理加速：UNETLoader → PatchSageAttention（fast 再串 AnimaFirstBlockCache）→ LoRA 链；删除占位节点 98/99（shift）与 101（HaDeS）
  const acceleratedModel = accelerateModel(graph, fast);
  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  graph["72"].inputs.seed = randomBytes(4).readUInt32BE();
  // Stage 1 作者 v4.0 实测参数：er_sde / simple / 25 步 / cfg 4.0
  Object.assign(graph["7"].inputs, STAGE1_SAMPLER);
  graph["7"].inputs.cfg = args.cfg ?? STAGE1_SAMPLER.cfg;
  graph["6"].inputs.width = args.width ?? 912;
  graph["6"].inputs.height = args.height ?? 1216;
  const inject = args.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(args.role.inject))) : "";
  const promptText = normalizeAnimaPrompt(args.prompt, { stripScoreTags: args.promptProfile?.stripScoreTags });
  const quality4 = resolveQualityPrefix(String(graph["4"].inputs.text), args.promptProfile);
  const quality71 = resolveQualityPrefix(String(graph["71"].inputs.text), args.promptProfile);
  const neg = resolveNegative(String(graph["5"].inputs.text), args.promptProfile, args.nbypass);
  const multiSubject = isMultiSubjectPrompt(promptText);
  const directBody = multiSubject ? insertRoleAfterSubjectCount(promptText, inject) : joinPromptSegments([promptText, inject]);
  graph["4"].inputs.text = joinPromptSegments([quality4, args.bypassP, directBody, args.bypass]);
  graph["71"].inputs.text = joinPromptSegments([quality71, args.bypassP, directBody, args.bypass]);
  graph["5"].inputs.text = neg;
  let modelOut: Link = acceleratedModel;
  if (args.style) {
    graph["88"] = createAnimaLoraNode(acceleratedModel, ["2", 0], args.style.file, args.style.weight, "native");
    modelOut = ["88", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["88", 1];
  }
  if (args.role?.lora) {
    const up: { model: Link; clip: Link } = args.style ? { model: ["88", 0], clip: ["88", 1] } : { model: acceleratedModel, clip: ["2", 0] };
    graph["93"] = createAnimaLoraNode(up.model, up.clip, args.role.lora.file, args.role.lora.weight, "native");
    modelOut = ["93", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["93", 1];
  }
  // 无 shift / 无 HaDeS：Stage 1 与 Stage 2a 直连「加速 + LoRA」链尾
  graph["7"].inputs.model = modelOut;
  graph["72"].inputs.model = modelOut;
  // Stage 2a（Hires.fix）单次 1.5× 精修：er_sde / simple / 25 步 / cfg 4.0 / denoise 0.38
  Object.assign(graph["72"].inputs, STAGE2A_SAMPLER);
  graph["92"].inputs.scale_by = STAGE2A_SCALE_BY;
  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    // ref 初采样沿用统一作者参数（er_sde / simple / 25 步）；原生 shift=3.0、无 HaDeS，不再挂 shift=3.5 占位节点
    delete graph["6"];
  }
  // fast：复用完整步数（Stage 1 25 步 + Stage 2a 25 步 1.5×），不砍步、不缩倍率，忽略 hd（不挂纯像素超分）
  if (fast) return graph;
  applyHd(graph, args.hd, "9");
  return graph;
}

// 姿态线初采样＝质量地板(含anime)+真实感细节词（无四轴/赛璐璐）；负向含 lips；
// pass 同挂风格词（2026-11-17 E24b A/B 定罪：裸地板词 pass 吃背景虚化+漂瞳色，风格词 pass 保留）。
const INTERACTION_NEGATIVE = String(INTERACTION_TEMPLATE["11"].inputs.negative_prompt);
const INTERACTION_STYLE = "";

function multiRoleTags(part: DrawMultiPart): string {
  return stripRoleSubjectTags(part.role?.inject ?? "");
}

interface SingleBuildInput {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  passSeed?: number;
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
  // 推理加速：single 恒非 fast → 仅 PatchSageAttention，不挂 AnimaFirstBlockCache；删除占位节点 98/99（shift）与 101（HaDeS）
  const acceleratedModel = accelerateModel(g, false);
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
    ? joinPromptSegments([qualityPrefix, args.pbypass, insertRoleAfterSubjectCount(normCommon, roleInject), partText, styleSuffix, args.bypass])
    : joinPromptSegments([qualityPrefix, args.pbypass, normCommon, partText, roleInject, styleSuffix, args.bypass]);
  const passPositive = positive;
  let modelOut: Link = acceleratedModel;
  let clipOut: Link = ["2", 0];
  if (args.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, args.style.file, args.style.weight, "native");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (effectiveRoleLora) {
    g["4"] = createAnimaLoraNode(modelOut, clipOut, effectiveRoleLora.file, effectiveRoleLora.weight, "native");
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  } else {
    delete g["4"];
  }
  // 无 shift / 无 HaDeS：Stage 1 / Stage 2a / FaceDetailer 直连「加速 + LoRA」链尾
  g["11"].inputs.model = modelOut;
  g["27"].inputs.model = modelOut;
  const passModelLink: Link = modelOut;
  for (const id of ["7", "8", "25", "26"]) g[id].inputs.clip = clipOut;
  g["7"].inputs.text = positive;
  g["8"].inputs.text = neg;
  g["10"].inputs.width = args.width;
  g["10"].inputs.height = args.height;
  g["11"].inputs.seed = seed;
  // Stage 1 作者 v4.0 实测参数：er_sde / simple / cfg 4.0；single（含 hd）提到 SINGLE_STAGE1_STEPS=32（fast / ref 保持 25）
  Object.assign(g["11"].inputs, STAGE1_SAMPLER, { steps: SINGLE_STAGE1_STEPS });
  g["27"].inputs.seed = passSeed;
  // Stage 2a（Hires.fix）单次 1.5× 精修：er_sde / simple / 25 步 / cfg 4.0 / denoise 0.38（不再做 Stage 2b 二阶扩散）
  Object.assign(g["27"].inputs, STAGE2A_SAMPLER);
  g["23"].inputs.scale_by = STAGE2A_SCALE_BY;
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
  });
  applyHd(g, args.hd, "38");
  return g;
}

/** anima2b-v30 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima2bV30Backend: DrawBackend = {
  id: "anima2b-v30",
  loraFamily: "anima",
  defaultModelFile: "oneObsessionAnima_v30.safetensors",
  ratioSizes: RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: ["single", "fast", "ref"],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  extraModelFileFields: {
    UltralyticsDetectorProvider: ["model_name"],
  },
  validateStartup(): void {
    validateTemplates();
    // 加速 / 结构契约自检：全模式无 ModelSamplingAuraFlow / HaDeS、BF16、PatchSageAttention 唯一消费 UNETLoader，AnimaFirstBlockCache 仅 fast 且参数锁定
    const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
    const base = { prompt: "1girl, solo, smile", width: 912, height: 1216, hd: false } as const;
    const cases: readonly DrawBuildRequest[] = [
      { ...base, mode: "single", fast: false },
      { ...base, mode: "single", fast: false, hd: true },
      { ...base, mode: "fast", fast: true },
      { ...base, mode: "ref", fast: false, refInputName },
      { ...base, mode: "ref", fast: true, refInputName },
    ];
    for (const request of cases) {
      const graph = anima2bV30Backend.buildGraph(request).graph;
      validateAnima2bV30AccelInvariants(graph);
      if ((graph[FIRST_BLOCK_CACHE_NODE_ID] !== undefined) !== (request.fast === true)) {
        throw new Error(
          `draw anima2b-v30 contract mismatch: AnimaFirstBlockCache must be fast-only (mode ${request.mode}, fast ${request.fast})`,
        );
      }
      if (graph[UNET_NODE_ID]?.inputs.unet_name !== anima2bV30Backend.defaultModelFile) {
        throw new Error("draw anima2b-v30 contract mismatch: unet");
      }
    }
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? "oneObsessionAnima_v30.safetensors";
    if (request.mode === "single") {
      const graph = buildSingleGraph({
        prompt: request.prompt,
        width: request.width,
        height: request.height,
        seed: request.seed,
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
          detail: request.hd ? ["213", "96"] : ["213"],
        },
      };
    }
    if (request.mode === "multi") throw new Error("unsupported draw mode: multi");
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
            ...(request.hd ? { detail: ["96"] } : {}),
          },
        }),
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
