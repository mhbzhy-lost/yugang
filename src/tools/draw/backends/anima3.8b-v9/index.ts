/**
 * DeltaMix 3.8B V9 独立后端（anima3.8b-v9）。
 *
 * 与 V8 同属 anima LoRA 族（AnimaLoRARemapTagLoader），但构图管线完全独立、不 import anima3.8b 目录（仅复用 anima-primitives.ts 无状态纯函数）：
 * - 严禁挂 ModelSamplingAuraFlow shift 节点与 HaDeS 注意力引导：UNETLoader 直连采样器；
 * - 正向默认 0 质量前缀 / 0 styleSuffix，负向默认作者基线；仅 qualityBoost === true 时前置作者推荐质量起手词；
 * - Stage 1 作者参数（euler_ancestral / simple / cfg 5.0）；
 * - 快速模式（fast）：22 步初采样 + 原分辨率 latent 8 步二次采样（不做超分）；
 * - 正常模式（hd=false）：Stage 2a 一次 1.4× 像素超分精修（denoise ≤ 0.40）；
 * - HD 模式（hd=true）：Stage 2a + Stage 2b 两次 1.4× 扩散精修（累计 1.96×，Stage 2b denoise ≤ 0.28），不再叠加净像素超分；
 * - 仅 single 非 fast 启用远景小脸条件式 FaceDetailer（denoise ≤ 0.38，面积阈值按 1.4×/1.96× 对齐）；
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
/** Stage 2b（HD 专属）精修采样参数；denoise 严格 ≤ 0.28 且无 shift 节点。 */
const STAGE2B_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0, steps: 14, denoise: 0.24 } as const;
/** 远景小脸 FaceDetailer；denoise 严格 ≤ 0.38。 */
const DETAILER_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0, denoise: 0.35, steps: 18 } as const;

const STAGE1_STEPS = { single: 40, fast: 22, ref: 38, refFast: 22 } as const;
const STAGE2A_STEPS = { normal: 18, fast: 8 } as const;
const STAGE2A_DENOISE = { normal: 0.3, fast: 0.28 } as const;
const STAGE2_SCALE_BY = 0.35;
/** 4x 模型 × 0.35 = 1.4×（Stage 2a）；两次累计 1.96×（Stage 2b，HD 专属）。 */
const STAGE2A_CUMULATIVE_SCALE = 4 * STAGE2_SCALE_BY;
const STAGE2B_CUMULATIVE_SCALE = STAGE2A_CUMULATIVE_SCALE * STAGE2A_CUMULATIVE_SCALE;

export const ANIMA38B_V9_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  /** ~1.8 MP 档位，全部为 16 的倍数。 */
  "1:1": [1344, 1344],
  "3:4": [1152, 1536],
  "4:3": [1536, 1152],
  "2:3": [1088, 1632],
  "3:2": [1632, 1088],
  "9:16": [1008, 1792],
  "16:9": [1792, 1008],
  "9:21": [864, 2016],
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
  const hd = !fast && request.hd === true;
  if (fast) {
    // fast：Stage 2 不做像素超分，直接在 Stage 1 latent 上原分辨率低降噪二次采样
    g["72"] = {
      class_type: "KSampler",
      inputs: {
        model: modelOut,
        positive: ["4", 0],
        negative: ["5", 0],
        latent_image: ["7", 0],
        seed: randomBytes(4).readUInt32BE(),
        steps: STAGE2A_STEPS.fast,
        ...STAGE2A_SAMPLER,
        denoise: STAGE2A_DENOISE.fast,
      },
    };
  } else {
    g["43"] = { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } };
    // Stage 2a：1.4× 像素超分 + 精修（严格 ≤ 0.40，无 shift）
    g["90"] = { class_type: "UpscaleModelLoader", inputs: { model_name: ANIMA38B_V9_UPSCALER } };
    g["91"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["90", 0], image: ["43", 0] } };
    g["92"] = {
      class_type: "ImageScaleBy",
      inputs: { image: ["91", 0], upscale_method: "lanczos", scale_by: STAGE2_SCALE_BY },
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
        steps: STAGE2A_STEPS.normal,
        ...STAGE2A_SAMPLER,
        denoise: STAGE2A_DENOISE.normal,
      },
    };
  }
  g["73"] = { class_type: "VAEDecode", inputs: { samples: ["72", 0], vae: ["3", 0] } };
  g["9"] = { class_type: "PreviewImage", inputs: { images: ["73", 0] } };

  // HD：Stage 2b 再放大 1.4×（累计 1.96×）+ 低降噪扩散精修（denoise ≤ 0.28），严禁触碰 3× latent
  if (hd) {
    g["196"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["90", 0], image: ["73", 0] } };
    g["197"] = {
      class_type: "ImageScaleBy",
      inputs: { image: ["196", 0], upscale_method: "lanczos", scale_by: STAGE2_SCALE_BY },
    };
    g["198"] = { class_type: "VAEEncode", inputs: { pixels: ["197", 0], vae: ["3", 0] } };
    g["199"] = {
      class_type: "KSampler",
      inputs: {
        model: modelOut,
        positive: ["4", 0],
        negative: ["5", 0],
        latent_image: ["198", 0],
        seed: randomBytes(4).readUInt32BE(),
        ...STAGE2B_SAMPLER,
      },
    };
    g["200"] = { class_type: "VAEDecode", inputs: { samples: ["199", 0], vae: ["3", 0] } };
    g["9"].inputs.images = ["200", 0];
  }

  // 条件式远景小脸：仅 single 且非 fast；面积 < 4% 才局部重绘，特写大脸自动跳过
  const detail = request.mode === "single" && !fast;
  if (detail) {
    const scale = hd ? STAGE2B_CUMULATIVE_SCALE : STAGE2A_CUMULATIVE_SCALE;
    const w = Math.round(request.width * scale);
    const h = Math.round(request.height * scale);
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
        image: g["9"].inputs.images,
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

  return { graph: g, outNode: "9" };
}

function build(request: DrawBuildRequest, modelFile: string): DrawBuiltGraph {
  const { graph, outNode } = buildGraph({ request, modelFile });
  const fast = request.fast === true;
  const hd = !fast && request.hd === true;
  const stageNodes = fast ? ["72"] : ["43", "91"];
  const stageMap = fast
    ? undefined
    : {
      sketch: ["43", "91"],
      refine: hd ? ["196", "199"] : ["91", "72"],
      ...(request.mode === "single" ? { detail: ["213"] } : {}),
    };
  const deadline = request.mode === "single" ? 1_500_000 : request.mode === "ref" ? (fast ? 240_000 : 480_000) : 240_000;
  const workingVariant = request.mode === "single"
    ? "draw_interaction"
    : request.mode === "ref" && !fast
      ? "draw"
      : "draw_fast";
  return { graph, outputNode: outNode, outputType: "temp", deadline, workingVariant, stageNodes, ...(stageMap ? { stageMap } : {}) };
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
    if (latentSrc === "198" && Number(node.inputs.denoise) > 0.28) {
      throw new Error("draw v9 workflow contract mismatch: stage2b denoise > 0.28");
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
