/**
 * DeltaMix 3.8B V9 独立后端（anima3.8b-v9）。
 *
 * 与 V8 同属 anima LoRA 族（AnimaLoRARemapTagLoader），但构图管线完全独立、不 import anima3.8b 目录（仅复用 anima-primitives.ts 无状态纯函数）：
 * - 严禁挂 ModelSamplingAuraFlow shift 节点与 HaDeS 注意力引导：UNETLoader 仅经推理加速补丁（全模式 PatchSageAttention，fast 再串 AnimaFirstBlockCache）接入 LoRA 链与采样器；
 * - 正向默认 0 质量前缀 / 0 styleSuffix，负向默认作者基线；
 * - Stage 1 作者参数（euler_ancestral / simple / cfg 5.0）；
 * - 快速模式（fast，与 V8 fast 管线逻辑一致）：不再砍步数、不再跳过超分精修——复用完整步数（Stage 1 single 40 / ref 38；
 *   Stage 2a 18 步 denoise 0.3 + 1.4× 像素超分精修），仅把非 ref 的基础分辨率等比压到 FAST_TARGET_PIXELS（960×1280 ≈ 1.23 MP，16 对齐），
 *   不开 FaceDetailer、忽略 hd；RTX 5090 D 实测 17.67s（1.4× 输出 ~2.41 MP）稳压 20s 内；
 * - 推理加速（BF16 无损，严禁 FP8 / SageAttention3）：UNETLoader 保持 weight_dtype "default"，其后、LoRA 链之前全模式挂
 *   PatchSageAttention "901"（SageAttention2 INT8，肉眼几乎无损、提速约 19%）；仅 fast 再串 AnimaFirstBlockCache "902"
 *   （BF16 首块残差跳步缓存，阈值 0.35），single / 非 fast 严禁开启；
 * - 正常模式（hd=false）：Stage 2a 一次 1.4× 像素超分精修（denoise ≤ 0.40）；
 * - HD 模式（hd=true）：扩散止步于 Stage 2a（~3.5 MP），在 Stage 2a（及 FaceDetailer）之后叠加纯像素超分 4x-AnimeSharp × 0.375（净 1.5×，累计 2.1×，0 扩散）；fast 忽略 hd；
 * - 仅 single 非 fast 启用远景小脸条件式 FaceDetailer（denoise ≤ 0.38，输入固定为 Stage 2a 1.4× 解码图，面积阈值按 1.4× 对齐）；
 * - 不支持 multi（传入即明确抛错）。
 */
import { randomBytes } from "node:crypto";
import type { Graph, Link } from "../../engine.ts";
import {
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

/** 正向质量前缀：只认 promptProfile.qualityPrefix；默认 0 质量前缀。 */
/** 作者推荐负向基线；可被 promptProfile.negativeBaseline 整体覆写。 */
export const ANIMA38B_V9_NEGATIVE =
  "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands";

/** 作者 Stage 1 采样参数（三模式共用）。 */
const STAGE1_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "simple", cfg: 5.0 } as const;
/** Stage 2a 精修采样参数；denoise 严格 ≤ 0.40 且无 shift 节点。 */
const STAGE2A_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0 } as const;
/** 远景小脸 FaceDetailer；denoise 严格 ≤ 0.38。 */
const DETAILER_SAMPLER = { sampler_name: "euler_ancestral", scheduler: "normal", cfg: 3.0, denoise: 0.35, steps: 18 } as const;

/** Stage 1 步数：fast 复用完整步数（不砍步，与 V8 fast 对齐）。 */
const STAGE1_STEPS = { single: 40, ref: 38 } as const;
/** Stage 2a 1.4× 精修：fast 与正常模式同为 18 步 / denoise 0.3（严格 ≤ 0.40 且无 shift 节点）。 */
const STAGE2A_STEPS = 18;
const STAGE2A_DENOISE = 0.3;
const STAGE2_SCALE_BY = 0.35;
/** 4x 模型 × 0.35 = 1.4×（Stage 2a）。 */
const STAGE2A_CUMULATIVE_SCALE = 4 * STAGE2_SCALE_BY;
/** HD 纯像素超分净倍率：4x 模型 × 0.375 = 1.5×（累计 2.1×），0 扩散。 */
const HD_PIXEL_SCALE_BY = 0.375;

/**
 * fast 模式基础分辨率目标像素数（≈1.00 MP，3:4 对应 864×1152 → 1.4x 输出 ~1.95 MP），与 V8 一致。
 * RTX 5090 D 实测：完整步数 + Stage 2a 1.4x 精修 + PatchSageAttention + AnimaFirstBlockCache，V9 15.58s（端到端体感 ~20s 内）。
 */
const FAST_TARGET_PIXELS = 864 * 1152;

/**
 * 推理加速节点（BF16 无损基线，严禁 FP8 / SageAttention3，UNETLoader 保持 weight_dtype "default"）：
 * - "901" PatchSageAttention（backend "sage" = SageAttention2 INT8）：全模式挂接；
 * - "902" AnimaFirstBlockCache（BF16 首块残差跳步缓存）：仅 fast 挂接。
 * 两者均插在 UNETLoader "1" 之后、LoRA 链之前，初采样 / Stage 2a / FaceDetailer 统一取加速后的 model。
 */
const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";
const UNET_NODE_ID = "1";
/** V9（euler_ancestral）步间首块残差 rel_diff 实测 0.187~0.459，阈值取 0.35。 */
const FAST_FBCACHE_THRESHOLD = 0.35;

/** 在 UNETLoader 之后插入推理加速补丁，返回 LoRA 链 / 采样器应使用的 model 链尾。 */
function accelerateModel(g: Graph, fast: boolean): Link {
  g[SAGE_ATTENTION_NODE_ID] = { class_type: "PatchSageAttention", inputs: { model: [UNET_NODE_ID, 0], backend: "sage" } };
  if (!fast) return [SAGE_ATTENTION_NODE_ID, 0];
  g[FIRST_BLOCK_CACHE_NODE_ID] = {
    class_type: "AnimaFirstBlockCache",
    inputs: {
      model: [SAGE_ATTENTION_NODE_ID, 0],
      residual_diff_threshold: FAST_FBCACHE_THRESHOLD,
      start_percent: 0.15,
      end_percent: 0.9,
      max_consecutive_skips: 2,
    },
  };
  return [FIRST_BLOCK_CACHE_NODE_ID, 0];
}

export const ANIMA38B_V9_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  /** ~2.0 MP 档位，全部为 16 的倍数。 */
  "1:1": [1408, 1408],
  "3:4": [1248, 1664],
  "4:3": [1664, 1248],
  "2:3": [1152, 1728],
  "3:2": [1728, 1152],
  "9:16": [1072, 1904],
  "16:9": [1904, 1072],
  "9:19.5": [960, 2080], // 960 / 2080 = 9 / 19.5 精确比例，32 倍数，1.997MP
};

export function resolveV9QualityPrefix(profile?: DrawPromptProfile): string {
  return (profile?.qualityPrefix ?? "").trim().replace(/,\s*$/, "");
}

export function resolveV9Negative(profile?: DrawPromptProfile, nbypass?: string): string {
  const base = (profile?.negativeBaseline ?? ANIMA38B_V9_NEGATIVE).trim().replace(/,\s*$/, "");
  return joinPromptSegments([base, nbypass]);
}

export function resolveV9Positive(
  prompt: string,
  opts: { bypass?: string; pbypass?: string; roleInject?: string; profile?: DrawPromptProfile } = {},
): string {
  const profile = opts.profile;
  const qualityPrefix = resolveV9QualityPrefix(profile);
  const promptText = normalizeAnimaPrompt(prompt, { stripScoreTags: profile?.stripScoreTags });
  const roleInject = opts.roleInject ?? "";
  const body = isMultiSubjectPrompt(promptText)
    ? insertRoleAfterSubjectCount(promptText, roleInject)
    : joinPromptSegments([promptText, roleInject]);
  return joinPromptSegments([qualityPrefix, opts.pbypass, body, opts.bypass]);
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

  // 推理加速：UNETLoader → PatchSageAttention（fast 再串 AnimaFirstBlockCache）→ LoRA 链
  const acceleratedModel = accelerateModel(g, fast);
  // 可选 style → 可选 role：LoRA 链式挂接，CLIP 与 MODEL 均取链尾
  let modelOut: Link = acceleratedModel;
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
    // fast：基础分辨率等比压到 FAST_TARGET_PIXELS（16 对齐）；步数与 Stage 2a 精修均保持完整
    const [baseWidth, baseHeight] = fast
      ? fitFastBaseSize(request.width, request.height, FAST_TARGET_PIXELS)
      : [request.width, request.height] as const;
    g["6"] = { class_type: "EmptySD3LatentImage", inputs: { width: baseWidth, height: baseHeight, batch_size: 1 } };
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
      steps: ref ? STAGE1_STEPS.ref : STAGE1_STEPS.single,
      ...STAGE1_SAMPLER,
      denoise,
    },
  };
  const hd = !fast && request.hd === true;
  // Stage 2a：fast 与正常模式一致——1.4× 像素超分 + 精修（严格 ≤ 0.40，无 shift）
  g["43"] = { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } };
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
      steps: STAGE2A_STEPS,
      ...STAGE2A_SAMPLER,
      denoise: STAGE2A_DENOISE,
    },
  };
  g["73"] = { class_type: "VAEDecode", inputs: { samples: ["72", 0], vae: ["3", 0] } };
  g["9"] = { class_type: "PreviewImage", inputs: { images: ["73", 0] } };

  // 条件式远景小脸：仅 single 且非 fast；面积 < 4% 才局部重绘，特写大脸自动跳过
  const detail = request.mode === "single" && !fast;
  if (detail) {
    // FaceDetailer 输入固定为 Stage 2a 1.4× 解码图（HD 像素超分在其之后）
    const w = Math.round(request.width * STAGE2A_CUMULATIVE_SCALE);
    const h = Math.round(request.height * STAGE2A_CUMULATIVE_SCALE);
    const localPositive = joinPromptSegments([
      resolveV9QualityPrefix(request.promptProfile),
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

  // HD：扩散止步于 Stage 2a，仅在最终图之后叠加纯像素超分（净 1.5×，0 扩散）
  if (hd) {
    g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: ANIMA38B_V9_UPSCALER } };
    g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image: g["9"].inputs.images } };
    g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: HD_PIXEL_SCALE_BY } };
    g["9"].inputs.images = ["97", 0];
  }

  return { graph: g, outNode: "9" };
}

function build(request: DrawBuildRequest, modelFile: string): DrawBuiltGraph {
  const { graph, outNode } = buildGraph({ request, modelFile });
  const fast = request.fast === true;
  const hd = !fast && request.hd === true;
  // fast 与正常模式均含 Stage 2a 1.4× 精修：阶段节点统一为 VAEDecode "43" / 超分 "91"（与 V8 fast 对齐，不挂 stageMap）
  const stageNodes = ["43", "91"];
  const stageMap = fast
    ? undefined
    : {
      sketch: ["43", "91"],
      refine: ["91", "72"],
      ...(request.mode === "single" ? { detail: hd ? ["213", "96"] : ["213"] } : hd ? { detail: ["96"] } : {}),
    };
  const deadline = request.mode === "single" ? 1_500_000 : request.mode === "ref" ? (fast ? 240_000 : 480_000) : 240_000;
  const workingVariant = request.mode === "single"
    ? "draw_interaction"
    : request.mode === "ref" && !fast
      ? "draw"
      : "draw_fast";
  return { graph, outputNode: outNode, outputType: "temp", deadline, workingVariant, stageNodes, ...(stageMap ? { stageMap } : {}) };
}

/** 纯函数结构契约自检：全部模式均不得出现 ModelSamplingAuraFlow / HaDeS，HD 不得含二次扩散节点，降噪阈值不越线，推理加速链契约成立。 */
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
  for (const id of ["196", "197", "198", "199", "200"]) {
    if (graph[id]) throw new Error(`draw v9 workflow contract mismatch: node ${id} must not exist (diffusion stops at stage 2a)`);
  }
  if (graph["95"] || graph["96"] || graph["97"]) {
    if (graph["95"]?.class_type !== "UpscaleModelLoader" || graph["96"]?.class_type !== "ImageUpscaleWithModel" || graph["97"]?.class_type !== "ImageScaleBy") {
      throw new Error("draw v9 workflow contract mismatch: hd pixel upscale nodes");
    }
    if (Number(graph["97"].inputs.scale_by) !== HD_PIXEL_SCALE_BY) throw new Error("draw v9 workflow contract mismatch: hd scale_by");
  }
  if (graph["1"]?.class_type !== "UNETLoader" || graph["2"]?.class_type !== "CLIPLoader" || graph["3"]?.class_type !== "VAELoader") {
    throw new Error("draw v9 workflow contract mismatch: loaders");
  }
  // 推理加速链：UNETLoader 恒为 BF16，"901" PatchSageAttention(sage) 必在且是 UNETLoader 的唯一消费者；
  // "902" AnimaFirstBlockCache 出现时必须串在 "901" 之后且参数锁定（是否出现由调用方按 fast 判定）。
  if (graph[UNET_NODE_ID]?.inputs.weight_dtype !== "default") {
    throw new Error("draw v9 workflow contract mismatch: weight_dtype must be default (BF16)");
  }
  const sage = graph[SAGE_ATTENTION_NODE_ID];
  if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage") {
    throw new Error("draw v9 workflow contract mismatch: missing PatchSageAttention(backend sage)");
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === SAGE_ATTENTION_NODE_ID) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && value[0] === UNET_NODE_ID) {
        throw new Error(`draw v9 workflow contract mismatch: node ${id} bypasses PatchSageAttention`);
      }
    }
  }
  const cache = graph[FIRST_BLOCK_CACHE_NODE_ID];
  if (cache) {
    if (cache.class_type !== "AnimaFirstBlockCache" || !Array.isArray(cache.inputs.model) || cache.inputs.model[0] !== SAGE_ATTENTION_NODE_ID) {
      throw new Error("draw v9 workflow contract mismatch: AnimaFirstBlockCache must follow PatchSageAttention");
    }
    if (
      cache.inputs.residual_diff_threshold !== FAST_FBCACHE_THRESHOLD
      || cache.inputs.start_percent !== 0.15
      || cache.inputs.end_percent !== 0.9
      || cache.inputs.max_consecutive_skips !== 2
    ) {
      throw new Error("draw v9 workflow contract mismatch: AnimaFirstBlockCache params locked");
    }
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
    for (const built of [single, ref]) {
      if (built.graph[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw v9 workflow contract mismatch: AnimaFirstBlockCache must be fast-only");
    }
    if (!fast.graph[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw v9 workflow contract mismatch: fast missing AnimaFirstBlockCache");
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    return build(request, request.modelFile ?? ANIMA38B_V9_DEFAULT_MODEL_FILE);
  },
};
