/**
 * DeltaMix 3.8B V9 独立后端（anima3.8b-v9）。
 *
 * 与 V8 同属 anima LoRA 族（AnimaLoRARemapTagLoader），但构图管线完全独立、不 import anima3.8b 目录（仅复用 anima-primitives.ts 无状态纯函数）：
 * - 严禁挂 ModelSamplingAuraFlow shift 节点与 HaDeS 注意力引导：UNETLoader 直连采样器；
 * - 正向默认 0 质量前缀 / 0 styleSuffix，负向默认作者基线；仅 qualityBoost === true 时前置作者推荐质量起手词；
 * - Stage 1 作者参数（euler_ancestral / simple / cfg 5.0）→ Stage 2a 1.4× 像素超分精修（denoise ≤ 0.40）
 *   → 仅 single 非 fast 启用远景小脸条件式 FaceDetailer（denoise ≤ 0.38）；
 * - HD 只在最终解码图后净 1.5× 像素超分，扩散绝不触碰 3× latent。
 * - 不支持 multi（传入即明确抛错）。
 */
import { randomBytes } from "node:crypto";
import type { Graph, Link } from "../../engine.ts";
import {
  calcRemoteFaceMaxArea,
  createAnimaLoraNode,
  escapeInjected,
  insertRoleAfterSubjectCount,
  isMultiSubjectPrompt,
  joinPromptSegments,
  normalizeAnimaPrompt,
  normalizeTagForm,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type {
  DrawBackend,
  DrawBuildRequest,
  DrawBuiltGraph,
  DrawLoraRef,
  DrawPromptProfile,
  DrawRatio,
} from "../types.ts";

export const ANIMA38B_V9_DEFAULT_MODEL_FILE = "DeltaMix 3.8B V9.safetensors";
export const ANIMA38B_V9_CLIP_FILE = "qwen_3_06b_base.safetensors";
export const ANIMA38B_V9_VAE_FILE = "qwen_image_vae.safetensors";
export const ANIMA38B_V9_UPSCALER = "4x-AnimeSharp.safetensors";

/** 作者推荐质量起手词：仅 qualityBoost === true 时前置（promptProfile.qualityBoostPrefix 可覆写）；默认 0 质量前缀。 */
export const ANIMA38B_V9_QUALITY_BOOST_PREFIX =
  "masterpiece, best quality, ultra detailed, absurdres, sharp focus, intricate details, cinematic dramatic lighting, strong chiaroscuro, ";
/** 作者推荐负向基线；可被 promptProfile.negativeBaseline 整体覆写。 */
export const ANIMA38B_V9_NEGATIVE =
  "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands";

/** 作者 Stage 1 采样参数（三模式共用）。 */
const STAGE1_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "simple", cfg: 5.0 } as const;
/** Stage 2a 精修采样参数；denoise 严格 ≤ 0.40 且无 shift 节点。 */
const STAGE2A_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0 } as const;
/** 远景小脸 FaceDetailer；denoise 严格 ≤ 0.38。 */
const DETAILER_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0, denoise: 0.35, steps: 18 } as const;

const STAGE1_STEPS = { single: 40, fast: 28, ref: 38, refFast: 28 } as const;
const STAGE2A_STEPS = { normal: 18, fast: 8 } as const;
const STAGE2A_DENOISE = { normal: 0.3, fast: 0.25 } as const;
const STAGE2A_SCALE = { normal: 0.35, fast: 0.3 } as const;
/** 4x 模型 × 0.35 = 1.4×（作者档）；fast 档 1.2×。 */
const STAGE2A_CUMULATIVE_SCALE = 4 * STAGE2A_SCALE.normal;
const HD_NET_SCALE = 0.375;

export const ANIMA38B_V9_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1280, 1280],
  "3:4": [1104, 1472],
  "4:3": [1472, 1104],
  "2:3": [1040, 1520],
  "3:2": [1520, 1040],
  "9:16": [928, 1648],
  "16:9": [1648, 928],
  "9:21": [800, 1856],
};

export function resolveV9QualityPrefix(profile?: DrawPromptProfile, qualityBoost?: boolean): string {
  const base = qualityBoost === true
    ? (profile?.qualityBoostPrefix ?? ANIMA38B_V9_QUALITY_BOOST_PREFIX)
    : (profile?.qualityPrefix ?? "");
  return base.trim().replace(/,\s*$/, "");
}

export function resolveV9Negative(profile?: DrawPromptProfile, nbypass?: string): string {
  const base = (profile?.negativeBaseline ?? ANIMA38B_V9_NEGATIVE).trim().replace(/,\s*$/, "");
  return joinPromptSegments([base, nbypass]);
}

export function resolveV9Positive(
  prompt: string,
  opts: { bypass?: string; pbypass?: string; roleInject?: string; profile?: DrawPromptProfile; qualityBoost?: boolean },
): string {
  const profile = opts.profile;
  const qualityPrefix = resolveV9QualityPrefix(profile, opts.qualityBoost);
  const promptText = normalizeAnimaPrompt(prompt, { stripScoreTags: profile?.stripScoreTags });
  const roleInject = opts.roleInject ?? "";
  const body = isMultiSubjectPrompt(promptText)
    ? insertRoleAfterSubjectCount(promptText, roleInject)
    : joinPromptSegments([promptText, roleInject]);
  return joinPromptSegments([qualityPrefix, opts.bypass, opts.pbypass, body]);
}

function roleInjectOf(inject: string | undefined): string {
  return inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(inject))) : "";
}

interface BuildInput {
  readonly request: DrawBuildRequest;
  readonly modelFile: string;
}

function buildGraph(input: BuildInput): { graph: Graph; outNode: string } {
  const { request } = input;
  if (request.mode === "multi") throw new Error("unsupported draw mode: multi");
  const fast = request.fast === true;
  const ref = request.mode === "ref";

  const g: Graph = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: input.modelFile, weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: ANIMA38B_V9_CLIP_FILE, type: "qwen_image", device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: ANIMA38B_V9_VAE_FILE } },
  };

  // 可选 style → 可选 role：LoRA 链式挂接，CLIP 与 MODEL 均取链尾
  let modelOut: Link = ["1", 0];
  let clipOut: Link = ["2", 0];
  if (request.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, request.style.file, request.style.weight, "remap");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  const roleInject = roleInjectOf(request.role?.inject);
  if (request.role?.lora) {
    g["93"] = createAnimaLoraNode(modelOut, clipOut, request.role.lora.file, request.role.lora.weight, "remap");
    modelOut = ["93", 0];
    clipOut = ["93", 1];
  }

  const positive = resolveV9Positive(request.prompt, {
    bypass: request.bypass,
    pbypass: request.pbypass,
    roleInject,
    profile: request.promptProfile,
    qualityBoost: request.qualityBoost,
  });
  const negative = resolveV9Negative(request.promptProfile, request.nbypass);
  g["4"] = { class_type: "CLIPTextEncode", inputs: { text: positive, clip: clipOut } };
  g["5"] = { class_type: "CLIPTextEncode", inputs: { text: negative, clip: clipOut } };

  // Stage 1
  const seed = request.seed ?? randomBytes(4).readUInt32BE();
  let latent: Link;
  let denoise = 1.0;
  if (ref) {
    const inputName = request.refInputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    g["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    g["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    latent = ["20", 0];
    denoise = request.refStrength ?? 0.45;
  } else {
    g["6"] = { class_type: "EmptySD3LatentImage", inputs: { width: request.width, height: request.height, batch_size: 1 } };
    latent = ["6", 0];
  }
  g["7"] = {
    class_type: "KSampler",
    inputs: {
      model: modelOut,
      positive: ["4", 0],
      negative: ["5", 0],
      latent_image: latent,
      seed,
      steps: ref ? (fast ? STAGE1_STEPS.refFast : STAGE1_STEPS.ref) : (fast ? STAGE1_STEPS.fast : STAGE1_STEPS.single),
      ...STAGE1_SAMPLER,
      denoise,
    },
  };
  g["43"] = { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } };

  // Stage 2a：1.4× 像素超分 + 精修（严格 ≤ 0.40，无 shift）
  g["90"] = { class_type: "UpscaleModelLoader", inputs: { model_name: ANIMA38B_V9_UPSCALER } };
  g["91"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["90", 0], image: ["43", 0] } };
  g["92"] = {
    class_type: "ImageScaleBy",
    inputs: { image: ["91", 0], upscale_method: "lanczos", scale_by: fast ? STAGE2A_SCALE.fast : STAGE2A_SCALE.normal },
  };
  g["70"] = { class_type: "VAEEncode", inputs: { pixels: ["92", 0], vae: ["3", 0] } };
  g["72"] = {
    class_type: "KSampler",
    inputs: {
      model: modelOut,
      positive: ["4", 0],
      negative: ["5", 0],
      latent_image: ["70", 0],
      seed: randomBytes(4).readUInt32BE(),
      steps: fast ? STAGE2A_STEPS.fast : STAGE2A_STEPS.normal,
      ...STAGE2A_SAMPLER,
      denoise: fast ? STAGE2A_DENOISE.fast : STAGE2A_DENOISE.normal,
    },
  };
  g["73"] = { class_type: "VAEDecode", inputs: { samples: ["72", 0], vae: ["3", 0] } };
  g["9"] = { class_type: "PreviewImage", inputs: { images: ["73", 0] } };

  // 条件式远景小脸：仅 single 且非 fast；面积 < 4% 才局部重绘，特写大脸自动跳过
  const detail = request.mode === "single" && !fast;
  if (detail) {
    const w = Math.round(request.width * STAGE2A_CUMULATIVE_SCALE);
    const h = Math.round(request.height * STAGE2A_CUMULATIVE_SCALE);
    const localPositive = joinPromptSegments([
      resolveV9QualityPrefix(request.promptProfile, request.qualityBoost),
      "detailed eyes, detailed face",
      isMultiSubjectPrompt(normalizeAnimaPrompt(request.prompt, { stripScoreTags: request.promptProfile?.stripScoreTags }))
        ? undefined
        : roleInject,
    ]);
    g["210"] = { class_type: "UltralyticsDetectorProvider", inputs: { model_name: "bbox/face_yolov8m.pt" } };
    g["211"] = {
      class_type: "SEGSRangeFilterDetailerHookProvider",
      inputs: { target: "area(=w*h)", mode: true, min_value: 0, max_value: calcRemoteFaceMaxArea(w, h) },
    };
    g["212"] = { class_type: "CLIPTextEncode", inputs: { text: localPositive, clip: clipOut } };
    g["213"] = {
      class_type: "FaceDetailer",
      inputs: {
        image: ["73", 0],
        model: modelOut,
        clip: clipOut,
        vae: ["3", 0],
        guide_size: 512,
        guide_size_for: true,
        max_size: 768,
        seed: randomBytes(4).readUInt32BE(),
        ...DETAILER_SAMPLER,
        positive: ["212", 0],
        negative: ["5", 0],
        feather: 32,
        noise_mask: true,
        force_inpaint: true,
        bbox_threshold: 0.5,
        bbox_dilation: 10,
        bbox_crop_factor: 2.0,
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
    g["9"].inputs.images = ["213", 0];
  }

  // HD：最终解码图后净 1.5× 像素超分，严禁在 3× latent 上扩散
  if (request.hd === true) {
    const prev = g["9"].inputs.images;
    g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: ANIMA38B_V9_UPSCALER } };
    g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image: prev } };
    g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: HD_NET_SCALE } };
    g["9"].inputs.images = ["97", 0];
  }

  return { graph: g, outNode: "9" };
}

function build(request: DrawBuildRequest, modelFile: string): DrawBuiltGraph {
  const { graph, outNode } = buildGraph({ request, modelFile });
  const fast = request.fast === true;
  const stageMap = fast
    ? { sketch: ["43", "91"] }
    : { sketch: ["43", "91"], refine: ["91", "72"], ...(request.hd ? { detail: ["213", "97"] } : {}) };
  const deadline = request.mode === "single" ? 1_500_000 : request.mode === "ref" ? (fast ? 240_000 : 480_000) : 240_000;
  const workingVariant = request.mode === "single"
    ? "draw_interaction"
    : request.mode === "ref" && !fast
      ? "draw"
      : "draw_fast";
  return { graph, outputNode: outNode, outputType: "temp", deadline, workingVariant, stageNodes: ["43", "91"], stageMap };
}

/** 纯函数结构契约自检：全部模式均不得出现 ModelSamplingAuraFlow / HaDeS，且降噪阈值不越线。 */
export function validateV9GraphInvariants(graph: Graph): void {
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") throw new Error(`draw v9 workflow contract mismatch: node ${id} ModelSamplingAuraFlow`);
    if (node.class_type === "HaDeSAnimaAttentionGuidance") throw new Error(`draw v9 workflow contract mismatch: node ${id} HaDeS`);
  }
  for (const node of Object.values(graph)) {
    if (node.class_type !== "KSampler") continue;
    const latentSrc = Array.isArray(node.inputs.latent_image) ? node.inputs.latent_image[0] : undefined;
    if (latentSrc === "70" && Number(node.inputs.denoise) > 0.4) {
      throw new Error("draw v9 workflow contract mismatch: stage2a denoise > 0.40");
    }
  }
  if (graph["213"] && Number(graph["213"].inputs.denoise) > 0.38) {
    throw new Error("draw v9 workflow contract mismatch: detailer denoise > 0.38");
  }
  if (graph["1"]?.class_type !== "UNETLoader" || graph["2"]?.class_type !== "CLIPLoader" || graph["3"]?.class_type !== "VAELoader") {
    throw new Error("draw v9 workflow contract mismatch: loaders");
  }
}

export const anima38bV9Backend: DrawBackend = {
  id: "anima3.8b-v9",
  loraFamily: "anima",
  defaultModelFile: ANIMA38B_V9_DEFAULT_MODEL_FILE,
  ratioSizes: ANIMA38B_V9_RATIO_SIZES,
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
    for (const [w, h] of Object.values(ANIMA38B_V9_RATIO_SIZES)) {
      if (w % 8 !== 0 || h % 8 !== 0) throw new Error("draw v9 ratio sizes must be multiples of 8");
    }
    const base = { width: 1104, height: 1472, hd: false, prompt: "1girl, solo, smile" } as const;
    const single = build({ ...base, mode: "single", fast: false, hd: true, role: { inject: "red eyes", lora: { file: "x.safetensors", weight: 0.9 } }, style: { file: "s.safetensors", weight: 0.8 } }, ANIMA38B_V9_DEFAULT_MODEL_FILE);
    const fast = build({ ...base, mode: "fast", fast: true }, ANIMA38B_V9_DEFAULT_MODEL_FILE);
    const ref = build({ ...base, mode: "ref", fast: false, refInputName: `yugang-ref-${"0".repeat(36)}.png` }, ANIMA38B_V9_DEFAULT_MODEL_FILE);
    for (const built of [single, fast, ref]) validateV9GraphInvariants(built.graph);
    if (single.graph["1"]?.inputs.unet_name !== ANIMA38B_V9_DEFAULT_MODEL_FILE) throw new Error("draw v9 workflow contract mismatch: unet");
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    return build(request, request.modelFile ?? ANIMA38B_V9_DEFAULT_MODEL_FILE);
  },
};
