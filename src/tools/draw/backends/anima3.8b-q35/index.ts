/**
 * DeltaMix 3.8B Q35 V6 独立后端（anima3.8b-q35）：`DeltaMix 3.8 1.1 V6.safetensors` + Qwen 3.5 4B（Q35 V3 节点链路）。
 *
 * 「3 份显式 WYSIWYG 0-LoRA JSON + 极薄动态注入器」（参考 krea2 的 3 份结构：无 multi-*.json、无角色卡）：
 * - `single-fast.json`：**仅 Stage 1**（无 Stage 2a 放大重绘、无 FaceDetailer）。912×1216 + Sage，11 KSampler（32 步 cfg 4.5 er_sde beta denoise 1）
 *   → 14 VAEDecode → 9 PreviewImage（直连 `["14", 0]`）；运行时 `mode === "fast"` 以 `fitFastBaseSize(w, h, 912 * 1216)` 等比压画布
 *   （≈1.11 MP、16 对齐），且不做任何 Stage 2a 倍率 / 种子注入；
 * - `single.json`：复用 V8 分辨率体系（`RATIO_SIZES` 同 anima3.8b，3:4 = 1200×1600）与 V8 Stage 2a 配置（1.4× 20 步 cfg 3 denoise 0.32，
 *   运行时按 `pickStage2aScaleByLongEdge` 动态选 1.4 / 1.3 / 1.2）+ 210/211/213 条件式远景修脸（18 步 cfg 3 denoise 0.34）→ 38 SaveImage；
 *   Stage 1 40 步 cfg 4.5；
 * - `single-hd.json`：single + 静态 95/96/97 纯像素 1.5×（总 2.1×）→ 38 SaveImage；**不挂 901 Sage**，采样器直接消费 4 AnimaQ35V3Attach。
 *
 * 三档编码链完全一致（与用户 Web 调参输出逐字段一致）：1 UNETLoader（BF16）→ 2 AnimaQ35V3ClipLoader（qwen35_4b + Native 0.6 + q4b strong
 * + qwen_3_06b_base）→ 3 VAELoader（qwen_image_vae）→ 4 AnimaQ35V3Attach（anima_connector_only）→ 7 / 8 AnimaQ35V3Prompt（文本键为 `inputs.prompt`，
 * model 恒接 4）；fast / single 在 4 之后挂 901 PatchSageAttention（sage）供 11 / 27 / 213 采样；hd 直连 4。全档不挂 902 AnimaFirstBlockCache、
 * 不挂 101 HaDeS、不挂 ModelSamplingAuraFlow。正负向词以各档工作流 JSON 的节点 7 / 8 `inputs.prompt` 为唯一事实源（完整 WYSIWYG、可直接执行）：
 * **不分 SFW / NSFW 动态双模式**——节点 7 是纯 `{{PROMPT}}` 占位符（零前缀、零尾缀），节点 8 是静态负向基线，TS 层只做花括号替换、零正负向词字面量；
 * `validateAnimaQ35Template` 只守结构契约（7 连线正确且非空含 `{{PROMPT}}`、不含 `{{LAYOUT_PROMPT}}`；8 连线正确且为不含 `{{PROMPT}}` 的任意字符串），
 * 三档互不要求一致，调任意一档或三档的正负词只改对应 `single*.json`，零 TS / 零测试改动（改完重启生效）。
 *
 * 静态采样参数、加速节点与默认正负向槽位均以 JSON 为唯一事实源；本文件仅填充运行时变量（prompt / description 双槽 / seed / 尺寸 / LoRA / ref / pos / neg 直通词），
 * 严禁 import 其它后端目录。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph } from "../../engine.ts";
import {
  LAYOUT_PROMPT_SLOT,
  PROMPT_SLOT,
  appendDescriptionSegment,
  assertValidAnimaLora,
  calcRemoteFaceMaxArea,
  escapeInjected,
  fitFastBaseSize,
  insertRoleAfterSubjectCount,
  isMultiSubjectPrompt,
  joinPromptSegments,
  normalizeAnimaPrompt,
  normalizeTagForm,
  pickStage2aScaleByLongEdge,
  renderNegativeTemplate,
  renderPromptTemplate,
  stripDescriptionPrefix,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

export interface AnimaQ35Templates {
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
}

/** 三档模板变体：fast = single-fast（912×1216 / 1.2× 固定 / 无修脸）；hd = single-hd（追加 95–97 且不挂 901 Sage）。 */
export interface AnimaQ35Variant {
  readonly fast: boolean;
  readonly hd: boolean;
}

const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;

export const Q35_UNET_FILE = "DeltaMix 3.8 1.1 V6.safetensors";

const UNET_NODE_ID = "1";
const CLIP_NODE_ID = "2";
const VAE_NODE_ID = "3";
const ATTACH_NODE_ID = "4";
const POSITIVE_NODE_ID = "7";
const NEGATIVE_NODE_ID = "8";
const PREVIEW_NODE_ID = "9";
const EMPTY_LATENT_NODE_ID = "10";
const K_SAMPLER_NODE_ID = "11";
const STAGE1_DECODE_NODE_ID = "14";
const REF_LOAD_IMAGE_NODE_ID = "19";
const REF_VAE_ENCODE_NODE_ID = "20";
const UPSCALE_MODEL_NODE_ID = "21";
const UPSCALE_IMAGE_NODE_ID = "22";
const STAGE2A_SCALE_NODE_ID = "23";
const STAGE2A_ENCODE_NODE_ID = "24";
const STAGE2_SAMPLER_NODE_ID = "27";
const STAGE2_DECODE_NODE_ID = "28";
const REF_SCALE_NODE_ID = "29";
const SAVE_IMAGE_NODE_ID = "38";
const HD_UPSCALE_IMAGE_NODE_ID = "96";
const HD_SCALE_NODE_ID = "97";
const FACE_RANGE_NODE_ID = "211";
const FACE_DETAILER_NODE_ID = "213";
const ROLE_LORA_NODE_ID = "310";
const SAGE_ATTENTION_NODE_ID = "901";

const FAST_WIDTH = 912;
const FAST_HEIGHT = 1216;
/** fast 基准画布 912×1216 = 1,108,992 px（≈1.11 MP）；其他画幅按此面积等比 16 对齐压缩。 */
const FAST_TARGET_PIXELS = FAST_WIDTH * FAST_HEIGHT;
/** fast Stage 2a 固定 1.2×（4x-AnimeSharp × scale_by 0.3），不做 V8 动态倍率改写。 */
const FAST_STAGE2A_SCALE = 1.2;
const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;
const DEFAULT_REF_STRENGTH = 0.45;
const REF_INPUT_NAME_RE = /^yugang-ref-[a-f0-9-]{36}\.png$/;

const ENCODER_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["2", "AnimaQ35V3ClipLoader"], ["3", "VAELoader"], ["4", "AnimaQ35V3Attach"],
  ["7", "AnimaQ35V3Prompt"], ["8", "AnimaQ35V3Prompt"], ["10", "EmptySD3LatentImage"], ["11", "KSampler"],
];
const STAGE2A_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["14", "VAEDecode"], ["21", "UpscaleModelLoader"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["24", "VAEEncode"], ["27", "KSampler"], ["28", "VAEDecode"],
];
const SINGLE_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...ENCODER_CONTRACT, [SAGE_ATTENTION_NODE_ID, "PatchSageAttention"], [STAGE1_DECODE_NODE_ID, "VAEDecode"], [PREVIEW_NODE_ID, "PreviewImage"],
];
const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...ENCODER_CONTRACT, [SAGE_ATTENTION_NODE_ID, "PatchSageAttention"], ...STAGE2A_CONTRACT,
  ["210", "UltralyticsDetectorProvider"], [FACE_RANGE_NODE_ID, "SEGSRangeFilterDetailerHookProvider"], [FACE_DETAILER_NODE_ID, "FaceDetailer"],
  [SAVE_IMAGE_NODE_ID, "SaveImage"],
];
const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...ENCODER_CONTRACT, ...STAGE2A_CONTRACT,
  ["210", "UltralyticsDetectorProvider"], [FACE_RANGE_NODE_ID, "SEGSRangeFilterDetailerHookProvider"], [FACE_DETAILER_NODE_ID, "FaceDetailer"],
  [SAVE_IMAGE_NODE_ID, "SaveImage"], ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

/** 管线红线：这些节点 ID 一旦出现即视为漂移（902 FBCache、101 HaDeS、98 AuraFlow shift、25/26/212 旧 CLIP 编码节点、12 初始存图、301/302 双人节点）。 */
const BANNED_NODE_IDS: readonly string[] = ["902", "101", "98", "25", "26", "212", "12", "301", "302"];
/** 运行时与静态均禁的节点类型：FBCache / HaDeS / AuraFlow 与旧 CLIPLoader / CLIPTextEncode 编码链。 */
const BANNED_CLASS_TYPES: ReadonlySet<string> = new Set([
  "AnimaFirstBlockCache",
  "HaDeSAnimaAttentionGuidance",
  "ModelSamplingAuraFlow",
  "CLIPLoader",
  "DualCLIPLoader",
  "CLIPTextEncode",
]);
/** 静态模板额外禁挂任何 LoRA 节点（0-LoRA 基线；运行时仅允许 310 DeltaMixQ35LoraLoader）。 */
const STATIC_BANNED_CLASS_TYPES: ReadonlySet<string> = new Set([
  ...BANNED_CLASS_TYPES,
  "LoraLoader",
  "AnimaLoRARemapTagLoader",
  "DeltaMixQ35LoraLoader",
]);

function variantName(variant: AnimaQ35Variant): string {
  return variant.fast ? "single-fast" : variant.hd ? "single-hd" : "single";
}

function mismatch(name: string, detail: string): Error {
  return new Error(`draw anima3.8b-q35 ${name} workflow contract mismatch: ${detail}`);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function linkSource(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
}

function findBrokenLinks(g: Graph): string[] {
  const broken: string[] = [];
  for (const [id, node] of Object.entries(g)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) {
        broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
  }
  return broken;
}

/** 采样器 model 源：fast / single 走 901 PatchSageAttention；hd 不挂 Sage，直接消费 4 AnimaQ35V3Attach。 */
function samplerModelSource(variant: AnimaQ35Variant): string {
  return variant.hd ? ATTACH_NODE_ID : SAGE_ATTENTION_NODE_ID;
}

function expectInputs(g: Graph, name: string, id: string, cls: string, expected: Readonly<Record<string, unknown>>): void {
  const node = g[id];
  if (!node || node.class_type !== cls) throw mismatch(name, `node ${id} != ${cls}`);
  for (const [key, value] of Object.entries(expected)) {
    if (!same(node.inputs[key], value)) {
      throw mismatch(name, `node ${id}.${key} must be ${JSON.stringify(value)}, got ${JSON.stringify(node.inputs[key])}`);
    }
  }
}

function assertNoBannedNodes(g: Graph, name: string, bannedClassTypes: ReadonlySet<string>): void {
  for (const id of BANNED_NODE_IDS) {
    if (g[id] !== undefined) throw mismatch(name, `node ${id} must be removed`);
  }
  for (const [id, node] of Object.entries(g)) {
    if (bannedClassTypes.has(node.class_type)) throw mismatch(name, `node ${id} ${node.class_type} must be removed`);
  }
}

/** 校验编码 / 挂载 / 采样 model 链（静态与运行时共用）：1 →（可选 310 DeltaMixQ35LoraLoader）→ 4 →（fast / single）901 → 采样器；7 / 8 恒接 4。 */
function validateModelChain(g: Graph, variant: AnimaQ35Variant): void {
  const name = variantName(variant);
  const attach = g[ATTACH_NODE_ID];
  if (!attach || attach.class_type !== "AnimaQ35V3Attach") throw mismatch(name, `node ${ATTACH_NODE_ID} != AnimaQ35V3Attach`);
  const attachSrc = linkSource(attach.inputs.model);
  const lora = g[ROLE_LORA_NODE_ID];
  if (lora !== undefined) {
    if (lora.class_type !== "DeltaMixQ35LoraLoader" || linkSource(lora.inputs.model) !== UNET_NODE_ID || attachSrc !== ROLE_LORA_NODE_ID) {
      throw mismatch(name, `node ${ROLE_LORA_NODE_ID} must be DeltaMixQ35LoraLoader (1 → 310 → 4)`);
    }
  } else if (attachSrc !== UNET_NODE_ID) {
    throw mismatch(name, `node ${ATTACH_NODE_ID}.model must take UNETLoader output`);
  }
  if (variant.hd) {
    if (g[SAGE_ATTENTION_NODE_ID] !== undefined) throw mismatch(name, `node ${SAGE_ATTENTION_NODE_ID} PatchSageAttention must be removed (hd)`);
  } else {
    const sage = g[SAGE_ATTENTION_NODE_ID];
    if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage" || linkSource(sage.inputs.model) !== ATTACH_NODE_ID) {
      throw mismatch(name, `node ${SAGE_ATTENTION_NODE_ID} must be PatchSageAttention (backend "sage") taking AnimaQ35V3Attach output`);
    }
  }
  for (const id of [POSITIVE_NODE_ID, NEGATIVE_NODE_ID]) {
    if (linkSource(g[id]?.inputs.model) !== ATTACH_NODE_ID) throw mismatch(name, `node ${id}.model must take AnimaQ35V3Attach output`);
  }
  const source = samplerModelSource(variant);
  for (const [id, node] of Object.entries(g)) {
    if ((node.class_type === "KSampler" || node.class_type === "FaceDetailer") && linkSource(node.inputs.model) !== source) {
      throw mismatch(name, `node ${id} ${node.class_type}.model must take ${source} output`);
    }
  }
  for (const [id, node] of Object.entries(g)) {
    if (node.class_type === "UNETLoader" && node.inputs.weight_dtype !== "default") {
      throw mismatch(name, `node ${id} weight_dtype must be default (BF16)`);
    }
  }
}

/** 静态模板结构契约纯函数：三档各自的关键节点、底模名、编码链、采样参数、Sage 挂载策略与 0-LoRA 基线，任一漂移即抛 contract mismatch。 */
export function validateAnimaQ35Template(g: Graph, variant: AnimaQ35Variant, expectedUnet = Q35_UNET_FILE): void {
  const name = variantName(variant);
  const contract = variant.fast ? SINGLE_FAST_CONTRACT : variant.hd ? SINGLE_HD_CONTRACT : SINGLE_CONTRACT;
  for (const [id, cls] of contract) {
    if (g[id]?.class_type !== cls) throw mismatch(name, `node ${id} != ${cls}`);
  }
  assertNoBannedNodes(g, name, STATIC_BANNED_CLASS_TYPES);
  if (!variant.fast && g[PREVIEW_NODE_ID] !== undefined) throw mismatch(name, `node ${PREVIEW_NODE_ID} PreviewImage must be removed`);
  if (variant.fast) {
    const stage2aOrDetailer = [UPSCALE_MODEL_NODE_ID, UPSCALE_IMAGE_NODE_ID, STAGE2A_SCALE_NODE_ID, STAGE2A_ENCODE_NODE_ID, STAGE2_SAMPLER_NODE_ID, STAGE2_DECODE_NODE_ID, "210", FACE_RANGE_NODE_ID, FACE_DETAILER_NODE_ID, SAVE_IMAGE_NODE_ID];
    for (const id of stage2aOrDetailer) {
      if (g[id] !== undefined) throw mismatch(name, `node ${id} must be removed (single-fast)`);
    }
  }
  if (!variant.hd) {
    for (const id of ["95", "96", HD_SCALE_NODE_ID]) {
      if (g[id] !== undefined) throw mismatch(name, `node ${id} must be removed (non-hd)`);
    }
  }

  // 编码链（三档完全一致）
  expectInputs(g, name, UNET_NODE_ID, "UNETLoader", { unet_name: expectedUnet, weight_dtype: "default" });
  expectInputs(g, name, CLIP_NODE_ID, "AnimaQ35V3ClipLoader", {
    qwen35_model: "qwen35_4b.safetensors",
    clip_format: "Native 0.6 + q4b strong",
    native_model: "qwen_3_06b_base.safetensors",
  });
  expectInputs(g, name, VAE_NODE_ID, "VAELoader", { vae_name: "qwen_image_vae.safetensors" });
  expectInputs(g, name, ATTACH_NODE_ID, "AnimaQ35V3Attach", {
    model: [UNET_NODE_ID, 0],
    connector: "anima_connector_only.safetensors",
    mode_clip: [CLIP_NODE_ID, 0],
    sidecar_file: "",
    bridge_file: "",
    raw_emit: false,
  });
  // 7 / 8 AnimaQ35V3Prompt 只守结构契约（具体正负词以各档 JSON 为唯一事实源，这里不比对任何字面量）：
  // 连线恒为 model → 4、native_clip → 2[0]、qwen35_clip → 2[1]，文本键必须是 inputs.prompt；
  // 正向（7）为非空字符串且含 {{PROMPT}}、不含 {{LAYOUT_PROMPT}}；负向（8）为任意字符串（允许空串）且不含 {{PROMPT}}
  for (const [id, positive] of [[POSITIVE_NODE_ID, true], [NEGATIVE_NODE_ID, false]] as const) {
    expectInputs(g, name, id, "AnimaQ35V3Prompt", {
      model: [ATTACH_NODE_ID, 0],
      native_clip: [CLIP_NODE_ID, 0],
      qwen35_clip: [CLIP_NODE_ID, 1],
    });
    const prompt = g[id]!.inputs.prompt;
    if (g[id]!.inputs.text !== undefined) throw mismatch(name, `node ${id} text key must be inputs.prompt`);
    if (typeof prompt !== "string") throw mismatch(name, `node ${id}.prompt must be a string, got ${JSON.stringify(prompt)}`);
    if (positive) {
      if (prompt.length === 0 || !prompt.includes(PROMPT_SLOT)) throw mismatch(name, `node ${id}.prompt must be a non-empty string containing ${PROMPT_SLOT}`);
      if (prompt.includes(LAYOUT_PROMPT_SLOT)) throw mismatch(name, `node ${id}.prompt must not contain ${LAYOUT_PROMPT_SLOT}`);
    } else if (prompt.includes(PROMPT_SLOT)) {
      throw mismatch(name, `node ${id}.prompt must not contain ${PROMPT_SLOT}`);
    }
  }

  // 画布与采样
  const samplerModel = [samplerModelSource(variant), 0];
  expectInputs(g, name, EMPTY_LATENT_NODE_ID, "EmptySD3LatentImage", {
    width: variant.fast ? FAST_WIDTH : 1200,
    height: variant.fast ? FAST_HEIGHT : 1600,
    batch_size: 1,
  });
  expectInputs(g, name, K_SAMPLER_NODE_ID, "KSampler", {
    model: samplerModel,
    positive: [POSITIVE_NODE_ID, 0],
    negative: [NEGATIVE_NODE_ID, 0],
    latent_image: [EMPTY_LATENT_NODE_ID, 0],
    steps: variant.fast ? 32 : 40,
    cfg: 4.5,
    sampler_name: "er_sde",
    scheduler: "beta",
    denoise: 1,
  });
  expectInputs(g, name, STAGE1_DECODE_NODE_ID, "VAEDecode", { samples: [K_SAMPLER_NODE_ID, 0], vae: [VAE_NODE_ID, 0] });
  if (!variant.fast) {
    expectInputs(g, name, UPSCALE_MODEL_NODE_ID, "UpscaleModelLoader", { model_name: "4x_IllustrationJaNai_V1_DAT2_190k.pth" });
    expectInputs(g, name, UPSCALE_IMAGE_NODE_ID, "ImageUpscaleWithModel", {
      upscale_model: [UPSCALE_MODEL_NODE_ID, 0],
      image: [STAGE1_DECODE_NODE_ID, 0],
    });
    expectInputs(g, name, STAGE2A_SCALE_NODE_ID, "ImageScaleBy", {
      image: [UPSCALE_IMAGE_NODE_ID, 0],
      upscale_method: "lanczos",
      scale_by: 0.35,
    });
    expectInputs(g, name, STAGE2A_ENCODE_NODE_ID, "VAEEncode", { pixels: [STAGE2A_SCALE_NODE_ID, 0], vae: [VAE_NODE_ID, 0] });
    expectInputs(g, name, STAGE2_SAMPLER_NODE_ID, "KSampler", {
      model: samplerModel,
      positive: [POSITIVE_NODE_ID, 0],
      negative: [NEGATIVE_NODE_ID, 0],
      latent_image: [STAGE2A_ENCODE_NODE_ID, 0],
      steps: 20,
      cfg: 3,
      sampler_name: "er_sde",
      scheduler: "beta",
      denoise: 0.32,
    });
    expectInputs(g, name, STAGE2_DECODE_NODE_ID, "VAEDecode", { samples: [STAGE2_SAMPLER_NODE_ID, 0], vae: [VAE_NODE_ID, 0] });
    if (Number(g[STAGE2_SAMPLER_NODE_ID]?.inputs.denoise) > 0.4) throw mismatch(name, "Stage 2a denoise > 0.40");
  }

  if (variant.fast) {
    expectInputs(g, name, PREVIEW_NODE_ID, "PreviewImage", { images: [STAGE1_DECODE_NODE_ID, 0] });
  } else {
    expectInputs(g, name, "210", "UltralyticsDetectorProvider", { model_name: "bbox/face_yolov8m.pt" });
    expectInputs(g, name, FACE_RANGE_NODE_ID, "SEGSRangeFilterDetailerHookProvider", { target: "area(=w*h)", mode: true, min_value: 0 });
    const maxArea = g[FACE_RANGE_NODE_ID]?.inputs.max_value;
    if (typeof maxArea !== "number" || !Number.isInteger(maxArea) || maxArea <= 0) {
      throw mismatch(name, `node ${FACE_RANGE_NODE_ID}.max_value must be a positive integer`);
    }
    expectInputs(g, name, FACE_DETAILER_NODE_ID, "FaceDetailer", {
      image: [STAGE2_DECODE_NODE_ID, 0],
      model: samplerModel,
      clip: [CLIP_NODE_ID, 0],
      vae: [VAE_NODE_ID, 0],
      positive: [POSITIVE_NODE_ID, 0],
      negative: [NEGATIVE_NODE_ID, 0],
      steps: 18,
      cfg: 3,
      sampler_name: "er_sde",
      scheduler: "beta",
      denoise: 0.34,
      bbox_detector: ["210", 0],
      detailer_hook: [FACE_RANGE_NODE_ID, 0],
    });
    if (Number(g[FACE_DETAILER_NODE_ID]?.inputs.denoise) > 0.38) throw mismatch(name, "FaceDetailer denoise > 0.38");
    let finalImage: string = FACE_DETAILER_NODE_ID;
    if (variant.hd) {
      expectInputs(g, name, "95", "UpscaleModelLoader", { model_name: "4x_IllustrationJaNai_V1_DAT2_190k.pth" });
      expectInputs(g, name, "96", "ImageUpscaleWithModel", { upscale_model: ["95", 0], image: [FACE_DETAILER_NODE_ID, 0] });
      expectInputs(g, name, HD_SCALE_NODE_ID, "ImageScaleBy", { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 });
      finalImage = HD_SCALE_NODE_ID;
    }
    expectInputs(g, name, SAVE_IMAGE_NODE_ID, "SaveImage", { images: [finalImage, 0] });
  }

  const samplers = Object.entries(g)
    .filter(([, node]) => node.class_type === "KSampler")
    .map(([id]) => id)
    .sort((a, b) => Number(a) - Number(b));
  if (variant.fast) {
    if (samplers.length !== 1 || samplers[0] !== K_SAMPLER_NODE_ID) {
      throw mismatch(name, `exactly one KSampler (${K_SAMPLER_NODE_ID}) expected, got [${samplers.join(", ")}]`);
    }
  } else if (samplers.length !== 2 || samplers[0] !== K_SAMPLER_NODE_ID || samplers[1] !== STAGE2_SAMPLER_NODE_ID) {
    throw mismatch(name, `exactly two KSamplers (${K_SAMPLER_NODE_ID}, ${STAGE2_SAMPLER_NODE_ID}) expected, got [${samplers.join(", ")}]`);
  }
  validateModelChain(g, variant);
  const broken = findBrokenLinks(g);
  if (broken.length > 0) throw mismatch(name, `broken links ${broken.join(", ")}`);
}

/** 三份模板启动期强校验（缺省读取本目录 JSON；测试可注入篡改副本）。 */
export function validateAnimaQ35Templates(
  templates: AnimaQ35Templates = { singleFast: SINGLE_FAST_TEMPLATE, single: SINGLE_TEMPLATE, singleHd: SINGLE_HD_TEMPLATE },
  expectedUnet = Q35_UNET_FILE,
): void {
  validateAnimaQ35Template(templates.singleFast, { fast: true, hd: false }, expectedUnet);
  validateAnimaQ35Template(templates.single, { fast: false, hd: false }, expectedUnet);
  validateAnimaQ35Template(templates.singleHd, { fast: false, hd: true }, expectedUnet);
}

validateAnimaQ35Templates();

/** 运行时图契约：禁挂节点、BF16、model 链、零槽位泄漏与零断链（已渲染的 prompt / seed / 尺寸 / 310 LoRA / ref 节点允许与静态模板不同）。 */
export function validateAnimaQ35RuntimeInvariants(graph: Graph, variant: AnimaQ35Variant): void {
  const name = variantName(variant);
  assertNoBannedNodes(graph, name, BANNED_CLASS_TYPES);
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "LoraLoader" || node.class_type === "AnimaLoRARemapTagLoader") {
      throw mismatch(name, `node ${id} ${node.class_type} must be removed (only ${ROLE_LORA_NODE_ID} DeltaMixQ35LoraLoader)`);
    }
    for (const value of Object.values(node.inputs)) {
      if (typeof value === "string" && (value.includes(PROMPT_SLOT) || value.includes(LAYOUT_PROMPT_SLOT))) {
        throw mismatch(name, `node ${id} leaks prompt slot`);
      }
    }
  }
  validateModelChain(graph, variant);
  const broken = findBrokenLinks(graph);
  if (broken.length > 0) throw mismatch(name, `broken links ${broken.join(", ")}`);
}

/** 复用 V8（anima3.8b）画幅表：全画幅 16 对齐 ~1.9 MP；fast 在此基础上按 912×1216 面积等比压缩。 */
export const RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1376, 1376],
  "3:4": [1200, 1600],
  "4:3": [1600, 1200],
  "2:3": [1120, 1680],
  "3:2": [1680, 1120],
  "9:16": [1040, 1840],
  "16:9": [1840, 1040],
  "9:19.5": [944, 2048],
};

function remoteFaceMaxArea(width: number, height: number): number {
  return calcRemoteFaceMaxArea(width, height, DETAILER_CROP_FACTOR, DETAILER_MAX_FACE_RATIO);
}

function nextSeed(request: DrawBuildRequest): number {
  return request.seed ?? randomBytes(4).readUInt32BE(0);
}

/** 仅 `mode === "fast"` 把 V8 基准画布等比压到 912×1216 面积（16 对齐、只缩不放）；single / hd / ref 一律使用 RATIO_SIZES 原分辨率。 */
function resolveCanvas(request: DrawBuildRequest): readonly [number, number] {
  return request.mode === "fast"
    ? fitFastBaseSize(request.width, request.height, FAST_TARGET_PIXELS)
    : [request.width, request.height];
}

/** 克隆对应变体模板、覆盖底模名、可选挂 310 DeltaMixQ35LoraLoader（紧随 1 UNETLoader 之后、4 AnimaQ35V3Attach 之前）；无 style 画风链。 */
function cloneTemplate(request: DrawBuildRequest, modelFile: string, variant: AnimaQ35Variant): Graph {
  if (request.style) throw new Error("unsupported draw option: style");
  const g = structuredClone(variant.fast ? SINGLE_FAST_TEMPLATE : variant.hd ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);
  if (modelFile) g[UNET_NODE_ID].inputs.unet_name = modelFile;
  const roleLora = request.role?.lora;
  if (roleLora) {
    assertValidAnimaLora(roleLora.file, roleLora.weight, "invalid single role");
    g[ROLE_LORA_NODE_ID] = {
      class_type: "DeltaMixQ35LoraLoader",
      inputs: {
        model: [UNET_NODE_ID, 0],
        lora_name: roleLora.file,
        strength_model: roleLora.weight,
        strength_clip: 0,
        skip_gen2: true,
        skip_watch: true,
      },
    };
    g[ATTACH_NODE_ID].inputs.model = [ROLE_LORA_NODE_ID, 0];
  }
  return g;
}

function roleInjectOf(request: DrawBuildRequest): string {
  return request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
}

/** 双槽第二槽归一：`request.description` 去掉可能误写的 `Description:` 前缀后仍非空才视为有自然语言区。 */
function descriptionTextOf(request: DrawBuildRequest): string {
  return typeof request.description === "string" ? stripDescriptionPrefix(request.description) : "";
}

/**
 * 正负向槽位渲染（`inputs.prompt`）：沿用当前克隆图里该档 JSON 自己的模板（7 是纯 `{{PROMPT}}` 占位符，8 是静态负向基线），只做花括号替换并透传 pos / neg 直通词与调用方显式传入的 promptProfile。
 * 双槽：`request.description` 非空时 `Description: <description>` 是正文最后一段（`, ` 衔接，tag 区含 role.inject 在它之前），pos 直通词先并入 tag 区。
 */
function renderTextSlots(g: Graph, request: DrawBuildRequest, body: readonly (string | undefined)[]): void {
  const description = descriptionTextOf(request);
  const profile = request.promptProfile;
  const segments = description ? appendDescriptionSegment([...body, request.pos], description) : [...body, request.pos];
  g[POSITIVE_NODE_ID].inputs.prompt = renderPromptTemplate(String(g[POSITIVE_NODE_ID].inputs.prompt), segments, {
    stripScoreTags: profile?.stripScoreTags,
    prefixOverride: profile?.qualityPrefix,
    suffixOverride: profile?.styleSuffix,
  });
  g[NEGATIVE_NODE_ID].inputs.prompt = renderNegativeTemplate(String(g[NEGATIVE_NODE_ID].inputs.prompt), {
    overrideBase: profile?.negativeBaseline,
    neg: request.neg,
    stripScoreTags: profile?.stripScoreTags,
  });
}

/** 画布 / 种子 / Stage 2a 倍率 / 远景修脸面积注入：Stage 2a 倍率与种子仅在非 fast（存在 23 / 27 节点）时写入，single / hd 按 V8 长边动态选 1.4 / 1.3 / 1.2。 */
function applyCanvas(g: Graph, request: DrawBuildRequest, canvas: readonly [number, number], fast: boolean): void {
  const [width, height] = canvas;
  const stage2aScale = fast ? FAST_STAGE2A_SCALE : pickStage2aScaleByLongEdge(width, height);
  if (g[STAGE2A_SCALE_NODE_ID]) g[STAGE2A_SCALE_NODE_ID].inputs.scale_by = stage2aScale / 4;
  if (g[EMPTY_LATENT_NODE_ID]) {
    g[EMPTY_LATENT_NODE_ID].inputs.width = width;
    g[EMPTY_LATENT_NODE_ID].inputs.height = height;
  }
  g[K_SAMPLER_NODE_ID].inputs.seed = nextSeed(request);
  if (g[STAGE2_SAMPLER_NODE_ID]) g[STAGE2_SAMPLER_NODE_ID].inputs.seed = randomBytes(4).readUInt32BE(0);
  if (g[FACE_DETAILER_NODE_ID]) {
    g[FACE_DETAILER_NODE_ID].inputs.seed = randomBytes(4).readUInt32BE(0);
    g[FACE_RANGE_NODE_ID].inputs.max_value = remoteFaceMaxArea(Math.round(width * stage2aScale), Math.round(height * stage2aScale));
  }
}

/** single 注入器：克隆 single.json / single-hd.json，只填动态变量与可选 LoRA；无人数词时按原规则补 `1girl, solo`。 */
function buildSingleGraph(request: DrawBuildRequest, modelFile: string): Graph {
  if (!Number.isInteger(request.width) || !Number.isInteger(request.height) || request.width % 8 !== 0 || request.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  const g = cloneTemplate(request, modelFile, { fast: false, hd: request.hd === true });
  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const hasSubjectCount = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i.test(request.prompt);
  const commonPrompt = hasSubjectCount ? request.prompt : `1girl, solo, ${request.prompt}`;
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags });
  const roleInject = roleInjectOf(request);
  renderTextSlots(g, request, isMultiSubjectPrompt(normCommon)
    ? [insertRoleAfterSubjectCount(normCommon, roleInject)]
    : [normCommon, roleInject]);
  applyCanvas(g, request, resolveCanvas(request), false);
  return g;
}

/** fast / ref 共用正文：不自动补 `1girl, solo`，多主体时角色 inject 插在人数词之后。 */
function renderDirectBody(request: DrawBuildRequest): readonly (string | undefined)[] {
  const promptText = normalizeAnimaPrompt(request.prompt, { stripScoreTags: request.promptProfile?.stripScoreTags });
  const roleInject = roleInjectOf(request);
  return isMultiSubjectPrompt(promptText)
    ? [insertRoleAfterSubjectCount(promptText, roleInject)]
    : [joinPromptSegments([promptText, roleInject])];
}

/** fast 注入器：克隆 single-fast.json（仅 Stage 1），画布压到 912×1216 面积；输出为 9 PreviewImage（temp，直连 14 VAEDecode）。 */
function buildFastGraph(request: DrawBuildRequest, modelFile: string): Graph {
  const g = cloneTemplate(request, modelFile, { fast: true, hd: false });
  renderTextSlots(g, request, renderDirectBody(request));
  applyCanvas(g, request, resolveCanvas(request), true);
  return g;
}

/** ref 注入器：同源于 single-fast（fast）/ single / single-hd（hd），空 latent 换成 LoadImage → ImageScale(目标画布) → VAEEncode 并按 refStrength 降噪，输出改为 temp PreviewImage。 */
function buildRefGraph(request: DrawBuildRequest, modelFile: string): Graph {
  const inputName = request.refInputName;
  if (!inputName || !REF_INPUT_NAME_RE.test(inputName)) throw new Error("invalid draw input name");
  const fast = request.fast === true;
  const g = cloneTemplate(request, modelFile, { fast, hd: !fast && request.hd === true });
  renderTextSlots(g, request, renderDirectBody(request));
  const canvas = resolveCanvas(request);
  applyCanvas(g, request, canvas, fast);
  const [width, height] = canvas;
  g[REF_LOAD_IMAGE_NODE_ID] = { class_type: "LoadImage", inputs: { image: inputName } };
  g[REF_SCALE_NODE_ID] = {
    class_type: "ImageScale",
    inputs: { image: [REF_LOAD_IMAGE_NODE_ID, 0], upscale_method: "lanczos", width, height, crop: "center" },
  };
  g[REF_VAE_ENCODE_NODE_ID] = { class_type: "VAEEncode", inputs: { pixels: [REF_SCALE_NODE_ID, 0], vae: [VAE_NODE_ID, 0] } };
  delete g[EMPTY_LATENT_NODE_ID];
  g[K_SAMPLER_NODE_ID].inputs.latent_image = [REF_VAE_ENCODE_NODE_ID, 0];
  g[K_SAMPLER_NODE_ID].inputs.denoise = request.refStrength ?? DEFAULT_REF_STRENGTH;
  delete g[SAVE_IMAGE_NODE_ID];
  const finalImage = g[HD_SCALE_NODE_ID] ? HD_SCALE_NODE_ID
    : g[FACE_DETAILER_NODE_ID] ? FACE_DETAILER_NODE_ID
      : g[STAGE2_DECODE_NODE_ID] ? STAGE2_DECODE_NODE_ID : STAGE1_DECODE_NODE_ID;
  g[PREVIEW_NODE_ID] = { class_type: "PreviewImage", inputs: { images: [finalImage, 0] } };
  return g;
}

/** anima3.8b-q35 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima38bQ35Backend: DrawBackend = {
  id: "anima3.8b-q35",
  loraFamily: "anima",
  defaultModelFile: Q35_UNET_FILE,
  ratioSizes: RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  extraModelFileFields: {
    AnimaQ35V3ClipLoader: ["qwen35_model", "native_model"],
    AnimaQ35V3Attach: ["connector"],
    UltralyticsDetectorProvider: ["model_name"],
  },
  validateStartup(): void {
    validateAnimaQ35Templates();
    const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
    const [width, height] = RATIO_SIZES["3:4"];
    const role = { inject: "claude_girl, orange hair", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.8 } } as const;
    const base = { prompt: "1girl, solo, smile", width, height, seed: 7, role } as const;
    const cases: ReadonlyArray<readonly [AnimaQ35Variant, DrawBuildRequest]> = [
      [{ fast: false, hd: false }, { ...base, mode: "single", fast: false, hd: false }],
      [{ fast: false, hd: true }, { ...base, mode: "single", fast: false, hd: true }],
      [{ fast: true, hd: false }, { ...base, mode: "fast", fast: true, hd: false }],
      [{ fast: false, hd: false }, { ...base, mode: "ref", fast: false, hd: false, refInputName }],
      [{ fast: false, hd: true }, { ...base, mode: "ref", fast: false, hd: true, refInputName }],
      [{ fast: true, hd: false }, { ...base, mode: "ref", fast: true, hd: false, refInputName }],
    ];
    for (const [variant, request] of cases) {
      const built = anima38bQ35Backend.buildGraph(request);
      validateAnimaQ35RuntimeInvariants(built.graph, variant);
      if (built.graph[UNET_NODE_ID]?.inputs.unet_name !== Q35_UNET_FILE) throw mismatch(variantName(variant), "unet");
      if (built.graph[ROLE_LORA_NODE_ID]?.class_type !== "DeltaMixQ35LoraLoader") {
        throw mismatch(variantName(variant), `node ${ROLE_LORA_NODE_ID} must carry role LoRA`);
      }
    }
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    if (request.mode === "multi") throw new Error("unsupported draw mode: multi");
    const modelFile = request.modelFile ?? Q35_UNET_FILE;
    if (request.mode === "single") {
      const hd = request.hd === true;
      return {
        graph: buildSingleGraph(request, modelFile),
        outputNode: SAVE_IMAGE_NODE_ID,
        outputType: "output",
        deadline: 1_500_000,
        workingVariant: "draw_interaction",
        stageNodes: undefined,
        stageMap: {
          sketch: [STAGE1_DECODE_NODE_ID, UPSCALE_IMAGE_NODE_ID],
          refine: [UPSCALE_IMAGE_NODE_ID, STAGE2_SAMPLER_NODE_ID],
          detail: hd ? [FACE_DETAILER_NODE_ID, HD_UPSCALE_IMAGE_NODE_ID] : [FACE_DETAILER_NODE_ID],
        },
      };
    }
    if (request.mode === "fast") {
      return {
        graph: buildFastGraph(request, modelFile),
        outputNode: PREVIEW_NODE_ID,
        outputType: "temp",
        deadline: 240_000,
        workingVariant: "draw_fast",
        stageNodes: undefined,
      };
    }
    if (request.mode === "ref") {
      const fast = request.fast === true;
      const hd = !fast && request.hd === true;
      return {
        graph: buildRefGraph(request, modelFile),
        outputNode: PREVIEW_NODE_ID,
        outputType: "temp",
        deadline: fast ? 240_000 : 900_000,
        workingVariant: fast ? "draw_fast" : "draw",
        stageNodes: undefined,
        ...(fast ? {} : {
          stageMap: {
            sketch: [STAGE1_DECODE_NODE_ID, UPSCALE_IMAGE_NODE_ID],
            refine: [UPSCALE_IMAGE_NODE_ID, STAGE2_SAMPLER_NODE_ID],
            detail: hd ? [FACE_DETAILER_NODE_ID, HD_UPSCALE_IMAGE_NODE_ID] : [FACE_DETAILER_NODE_ID],
          },
        }),
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
