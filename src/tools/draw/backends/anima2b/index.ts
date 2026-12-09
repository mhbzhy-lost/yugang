/**
 * oneObsessionAnima_v40（Anima 2B）独立后端（anima2b）。
 *
 * 「一模型一独立管线」：本目录（index.ts / *.json）自包含 anima2b 的全部构图与采样参数
 * （原生 LoraLoader 不做 remap、ModelSamplingAuraFlow shift 6 / 3.5、作者正负向词、画布尺寸表），
 * 严禁被其它后端 import，也严禁 import 其它后端目录；仅允许复用 `../anima-primitives.ts` 的无状态纯函数。
 * 不支持 multi（传入即明确抛错）。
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
  expectedUnet = "oneObsessionAnima_v40.safetensors",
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

interface Stage2bOptions {
  readonly upscaleLoaderId: string;
  readonly positiveLink: Link;
  readonly negativeLink: Link;
  readonly vaeLink: Link;
  readonly outNode: string;
  readonly seed?: number;
  /** Stage 2b 采样器模型来源；默认取 shift=3.5 的 "99"。 */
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

const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;
const STAGE2B_CUMULATIVE_SCALE = 1.96;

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
  graph["4"].inputs.text = joinPromptSegments([quality4, args.bypassP, directBody, args.bypass]);
  graph["71"].inputs.text = joinPromptSegments([quality71, args.bypassP, directBody, args.bypass]);
  graph["5"].inputs.text = neg;
  let modelOut: Link = ["1", 0];
  if (args.style) {
    graph["88"] = createAnimaLoraNode(["1", 0], ["2", 0], args.style.file, args.style.weight, "native");
    modelOut = ["88", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["88", 1];
  }
  if (args.role?.lora) {
    const up: { model: Link; clip: Link } = args.style ? { model: ["88", 0], clip: ["88", 1] } : { model: ["1", 0], clip: ["2", 0] };
    graph["93"] = createAnimaLoraNode(up.model, up.clip, args.role.lora.file, args.role.lora.weight, "native");
    modelOut = ["93", 0];
    for (const id of ["4", "5", "71"]) graph[id].inputs.clip = ["93", 1];
  }
  for (const id of ["98", "99"]) graph[id].inputs.model = modelOut;
  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    // ref 模式初采样 shift 标定为 3.5，防止 shift=6 把 denoise=0.45 的起始 σ 推高导致偏离参考图
    graph["98"].inputs.shift = 3.5;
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
    });
  }
  applyHd(graph, args.hd, "9");
  return graph;
}

// 姿态线初采样＝质量地板(含anime)+真实感细节词（无四轴/赛璐璐）；负向含 lips；
// pass 同挂风格词（2026-11-17 E24b A/B 定罪：裸地板词 pass 吃背景虚化+漂瞳色，风格词 pass 保留）。
const INTERACTION_NEGATIVE = String(INTERACTION_TEMPLATE["11"].inputs.negative_prompt);
const INTERACTION_STYLE = "detailed, intricate, film grain, depth of field, ";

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
  let modelOut: Link = ["1", 0];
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
  g["98"].inputs.model = modelOut;
  g["99"].inputs.model = modelOut;
  const passModelLink: Link = ["99", 0];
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
  applyHd(g, args.hd, "38");
  return g;
}

/** anima2b 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima2bBackend: DrawBackend = {
  id: "anima2b",
  loraFamily: "anima",
  defaultModelFile: "oneObsessionAnima_v40.safetensors",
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

  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? "oneObsessionAnima_v40.safetensors";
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
          refine: ["196", "199"],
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
            refine: ["196", "199"],
            ...(request.hd ? { detail: ["96"] } : {}),
          },
        }),
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
