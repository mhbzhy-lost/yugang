/**
 * DeltaMix 3.8B V8 独立后端（anima3.8b）：6 份显式 WYSIWYG JSON + 极薄动态注入器。
 * - `single-fast.json`：fast & ref 基线（901 + 902 fast 均衡档 + 101 HaDeS，30 步 + 1.4× 20 步，无 FaceDetailer/HD）；
 * - `single.json`：single 标准档（901 + 902 single 高画质档 + 101 HaDeS + 静态 210–213 FaceDetailer，40 步 + 1.4× 20 步）；
 * - `single-hd.json`：single 高清档（901 无 902 + 101 + FaceDetailer + 静态 95–97 纯像素 1.5×，累计 2.1×）；
 * - `multi-fast.json` / `multi.json` / `multi-hd.json`：双人 RS 三档（全含 901，仅 multi-fast 含 902，无 101/FaceDetailer/Stage 2b）。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link } from "../../engine.ts";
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
  pickStage2aScaleByLongEdge,
  renderNegativeTemplate,
  renderPromptTemplate,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawLoraRef, DrawMultiPart, DrawPromptProfile, DrawRatio, DrawRoleInput } from "../types.ts";
import { buildRegionalMultiGraph, type RegionalMultiDeps } from "./regional-multi.ts";

export { calcRemoteFaceMaxArea, isMultiSubjectPrompt, joinPromptSegments, normalizeAnimaPrompt };

export interface Anima38bTemplates {
  readonly singleChat: Graph;
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
  readonly multiFast: Graph;
  readonly multi: Graph;
  readonly multiHd: Graph;
}

const SINGLE_CHAT_TEMPLATE = JSON.parse(readFileSync(new URL("./single-chat.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./multi-fast.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_TEMPLATE = JSON.parse(readFileSync(new URL("./multi.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./multi-hd.json", import.meta.url)).toString("utf8")) as Graph;

const SINGLE_CHAT_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["2", "CLIPLoader"], ["3", "VAELoader"],
  ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["6", "EmptySD3LatentImage"],
  ["7", "KSampler"], ["43", "VAEDecode"], ["9", "PreviewImage"],
  ["101", "HaDeSAnimaAttentionGuidance"], ["901", "PatchSageAttention"], ["902", "AnimaFirstBlockCache"],
];

const SINGLE_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["902", "AnimaFirstBlockCache"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["6", "EmptySD3LatentImage"],
  ["7", "KSampler"], ["9", "PreviewImage"], ["71", "CLIPTextEncode"], ["72", "KSampler"],
  ["91", "ImageUpscaleWithModel"], ["92", "ImageScaleBy"],
];

const SINGLE_BASE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["7", "CLIPTextEncode"], ["8", "CLIPTextEncode"], ["10", "EmptySD3LatentImage"],
  ["11", "KSampler"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"],
  ["210", "UltralyticsDetectorProvider"], ["211", "SEGSRangeFilterDetailerHookProvider"],
  ["212", "CLIPTextEncode"], ["213", "FaceDetailer"], ["38", "SaveImage"],
];

const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_BASE_CONTRACT,
  ["902", "AnimaFirstBlockCache"],
];

const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_BASE_CONTRACT,
  ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

const MULTI_BASE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"],
  ["301", "RSMultiCharacterPrompt"], ["302", "RSMultiCharacterLoRA"], ["303", "RSMultiCharacterPosition"],
  ["304", "RSMultiCharacterInteraction"], ["305", "RSMultiCharacterFinalize"],
  ["11", "RSMultiCharacterSampler"], ["12", "SaveImage"],
  ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"], ["38", "SaveImage"],
];

const MULTI_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...MULTI_BASE_CONTRACT,
  ["902", "AnimaFirstBlockCache"],
];

const MULTI_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...MULTI_BASE_CONTRACT,
  ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

export const ANIMA38B_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1376, 1376],
  "3:4": [1200, 1600],
  "4:3": [1600, 1200],
  "2:3": [1120, 1680],
  "3:2": [1680, 1120],
  "9:16": [1040, 1840],
  "16:9": [1840, 1040],
  "9:19.5": [944, 2048],
};

export const ANIMA38B_DEFAULT_STYLE_SUFFIX =
  "anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7";

const UNET_NODE_ID = "1";
const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";
const FAST_TARGET_PIXELS = 864 * 1152;
const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;

export type AnimaFbCacheProfile = "fast" | "single";
export const FBCACHE_PROFILES: Readonly<Record<AnimaFbCacheProfile, Readonly<Record<string, number>>>> = {
  fast: { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
  single: { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 },
};

/** 加速 / 精度契约纯函数自检：全图恒为 BF16、901 唯一消费 UNET、902 参数锁死在两档白名单、零 AuraFlow shift。 */
export function validateAnima38bAccelInvariants(graph: Graph): void {
  const unetIds: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") {
      throw new Error(`draw anima3.8b contract mismatch: node ${id} ModelSamplingAuraFlow must be removed`);
    }
    if (node.class_type === "UNETLoader") {
      if (node.inputs.weight_dtype !== "default") {
        throw new Error(`draw anima3.8b contract mismatch: node ${id} weight_dtype must be default (BF16)`);
      }
      unetIds.push(id);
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
      if (Array.isArray(value) && typeof value[0] === "string" && unetIds.includes(value[0])) {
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
  const matchesAnyProfile = (Object.values(FBCACHE_PROFILES) as Array<Readonly<Record<string, number>>>).some(
    (profile) => Object.entries(profile).every(([key, value]) => cache.inputs[key] === value),
  );
  if (!matchesAnyProfile) {
    throw new Error(`draw anima3.8b contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} params locked`);
  }
}

export function validateAnima38bTemplates(
  templates: Anima38bTemplates = {
    singleChat: SINGLE_CHAT_TEMPLATE,
    singleFast: SINGLE_FAST_TEMPLATE,
    single: SINGLE_TEMPLATE,
    singleHd: SINGLE_HD_TEMPLATE,
    multiFast: MULTI_FAST_TEMPLATE,
    multi: MULTI_TEMPLATE,
    multiHd: MULTI_HD_TEMPLATE,
  },
  expectedUnet = "DeltaMix 3.8B V8.safetensors",
): void {
  const checks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>]> = [
    ["single-chat", templates.singleChat, SINGLE_CHAT_CONTRACT],
    ["single-fast", templates.singleFast, SINGLE_FAST_CONTRACT],
    ["single", templates.single, SINGLE_CONTRACT],
    ["single-hd", templates.singleHd, SINGLE_HD_CONTRACT],
    ["multi-fast", templates.multiFast, MULTI_FAST_CONTRACT],
    ["multi", templates.multi, MULTI_BASE_CONTRACT],
    ["multi-hd", templates.multiHd, MULTI_HD_CONTRACT],
  ];
  for (const [name, g, contract] of checks) {
    for (const [id, cls] of contract) {
      if (g[id]?.class_type !== cls) throw new Error(`draw ${name} workflow contract mismatch: node ${id} != ${cls}`);
    }
    if (g["1"]?.inputs.unet_name !== expectedUnet) {
      throw new Error(`draw ${name} workflow contract mismatch: unet`);
    }
    validateAnima38bAccelInvariants(g);
  }
  if (templates.singleChat["72"]) throw new Error("draw single-chat workflow contract mismatch: must not have Stage 2a node 72");
  if (templates.singleHd[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw single-hd workflow contract mismatch: must not have 902");
  if (templates.multi[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw multi workflow contract mismatch: must not have 902");
  if (templates.multiHd[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw multi-hd workflow contract mismatch: must not have 902");
}

validateAnima38bTemplates();

function remoteFaceMaxArea(width: number, height: number): number {
  return calcRemoteFaceMaxArea(width, height, DETAILER_CROP_FACTOR, DETAILER_MAX_FACE_RATIO);
}

function appendRefHd(g: Graph): void {
  const image = g["9"].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
  g["9"].inputs.images = ["97", 0];
}

export interface ComfyDraw {
  hd?: boolean;
  fast?: boolean;
  prompt: string;
  pos?: string;
  neg?: string;
  lora?: { file: string; weight: number; inject: string };
  style?: { file: string; weight: number };
  width?: number;
  height?: number;
  cfg?: number;
  seed?: number;
  ref?: { png: Buffer; strength: number };
}

export interface MultiPart {
  text: string;
  lora?: { file: string; weight: number; inject: string };
}

interface DirectBuildInput {
  readonly hd?: boolean;
  readonly fast?: boolean;
  readonly prompt: string;
  readonly pos?: string;
  readonly neg?: string;
  readonly style?: DrawLoraRef;
  readonly width?: number;
  readonly height?: number;
  readonly cfg?: number;
  readonly seed?: number;
  readonly role?: DrawRoleInput;
  readonly ref?: { readonly strength: number; readonly inputName?: string };
  readonly modelFile?: string;
  readonly promptProfile?: DrawPromptProfile;
}

/** chat 单阶段极速注入器：克隆 single-chat.json，保留 901+902(fast)+101+可选 93 Role LoRA，零 Stage 2a。 */
function buildChatGraph(args: DirectBuildInput): Graph {
  const graph = structuredClone(SINGLE_CHAT_TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;

  let modelOut: Link = [FIRST_BLOCK_CACHE_NODE_ID, 0];
  let clipOut: Link = ["2", 0];
  if (args.role?.lora) {
    assertValidAnimaLora(args.role.lora.file, args.role.lora.weight, "invalid draw role lora");
    graph["93"] = createAnimaLoraNode(modelOut, clipOut, args.role.lora.file, args.role.lora.weight);
    modelOut = ["93", 0];
    clipOut = ["93", 1];
  }
  graph["101"].inputs.model = modelOut;
  graph["7"].inputs.model = ["101", 0];
  for (const id of ["4", "5"]) graph[id].inputs.clip = clipOut;

  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  if (args.cfg !== undefined) graph["7"].inputs.cfg = args.cfg;
  const [fastW, fastH] = fitFastBaseSize(args.width ?? 1200, args.height ?? 1600, FAST_TARGET_PIXELS);
  graph["6"].inputs.width = fastW;
  graph["6"].inputs.height = fastH;

  const stripScoreTags = args.promptProfile?.stripScoreTags;
  const inject = args.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(args.role.inject))) : "";
  const promptText = normalizeAnimaPrompt(args.prompt, { stripScoreTags });
  const body = isMultiSubjectPrompt(promptText)
    ? insertRoleAfterSubjectCount(promptText, inject)
    : joinPromptSegments([promptText, inject]);
  graph["4"].inputs.text = renderPromptTemplate(String(graph["4"].inputs.text), [body], {
    stripScoreTags,
    prefixOverride: args.promptProfile?.qualityPrefix,
    suffixOverride: args.promptProfile?.styleSuffix,
    beforeSuffix: [args.pos],
  });
  graph["5"].inputs.text = renderNegativeTemplate(String(graph["5"].inputs.text), {
    overrideBase: args.promptProfile?.negativeBaseline,
    neg: args.neg,
    stripScoreTags,
  });
  return graph;
}

/** fast 与 ref 注入器：克隆 single-fast.json；非 fast 删 902 回连 901（ref 38 步，直出兼容路径恢复 40 步），可选挂 HD 尾节点。 */
function buildDirectGraph(args: DirectBuildInput): Graph {
  const graph = structuredClone(SINGLE_FAST_TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;

  const isFast = args.fast === true;
  let modelOut: Link = [FIRST_BLOCK_CACHE_NODE_ID, 0];
  if (!isFast) {
    delete graph[FIRST_BLOCK_CACHE_NODE_ID];
    modelOut = [SAGE_ATTENTION_NODE_ID, 0];
  }

  let clipOut: Link = ["2", 0];
  if (args.style) {
    assertValidAnimaLora(args.style.file, args.style.weight, "invalid draw style lora");
    graph["88"] = createAnimaLoraNode(modelOut, clipOut, args.style.file, args.style.weight);
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (args.role?.lora) {
    assertValidAnimaLora(args.role.lora.file, args.role.lora.weight, "invalid draw role lora");
    graph["93"] = createAnimaLoraNode(modelOut, clipOut, args.role.lora.file, args.role.lora.weight);
    modelOut = ["93", 0];
    clipOut = ["93", 1];
  }
  graph["101"].inputs.model = modelOut;
  graph["7"].inputs.model = ["101", 0];
  graph["72"].inputs.model = modelOut;
  for (const id of ["4", "5", "71"]) graph[id].inputs.clip = clipOut;

  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  graph["72"].inputs.seed = randomBytes(4).readUInt32BE();
  if (args.cfg !== undefined) graph["7"].inputs.cfg = args.cfg;
  const baseW = args.width ?? 1200;
  const baseH = args.height ?? 1600;
  if (isFast && !args.ref) {
    const [fastW, fastH] = fitFastBaseSize(baseW, baseH, FAST_TARGET_PIXELS);
    graph["6"].inputs.width = fastW;
    graph["6"].inputs.height = fastH;
    graph["92"].inputs.scale_by = pickStage2aScaleByLongEdge(fastW, fastH) / 4;
  } else {
    graph["6"].inputs.width = baseW;
    graph["6"].inputs.height = baseH;
    if (!args.ref) {
      graph["92"].inputs.scale_by = pickStage2aScaleByLongEdge(baseW, baseH) / 4;
    }
  }

  const stripScoreTags = args.promptProfile?.stripScoreTags;
  const inject = args.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(args.role.inject))) : "";
  const promptText = normalizeAnimaPrompt(args.prompt, { stripScoreTags });
  const directBody = isMultiSubjectPrompt(promptText)
    ? insertRoleAfterSubjectCount(promptText, inject)
    : joinPromptSegments([promptText, inject]);
  const tplOpts = {
    stripScoreTags,
    prefixOverride: args.promptProfile?.qualityPrefix,
    suffixOverride: args.promptProfile?.styleSuffix,
    beforeSuffix: [args.pos],
  };
  graph["4"].inputs.text = renderPromptTemplate(String(graph["4"].inputs.text), [directBody], tplOpts);
  graph["71"].inputs.text = renderPromptTemplate(String(graph["71"].inputs.text), [directBody], tplOpts);
  graph["5"].inputs.text = renderNegativeTemplate(String(graph["5"].inputs.text), {
    overrideBase: args.promptProfile?.negativeBaseline,
    neg: args.neg,
    stripScoreTags,
  });

  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    if (!isFast) graph["7"].inputs.steps = 38;
    delete graph["6"];
    if (!isFast && args.hd === true) appendRefHd(graph);
  } else if (!isFast) {
    graph["7"].inputs.steps = 40;
    if (args.hd === true) appendRefHd(graph);
  }
  return graph;
}

/** 兼容旧签名直出包装（供 comfy.ts 使用）。 */
export function makeGraph(args: ComfyDraw, inputName?: string): Graph {
  return buildDirectGraph({
    hd: args.hd,
    fast: args.fast,
    prompt: args.prompt,
    pos: args.pos,
    neg: args.neg,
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

/** single / single-hd 注入器：直接克隆 single.json 或 single-hd.json，只填动态变量与可选 LoRA。 */
function buildSingleGraph(request: DrawBuildRequest, modelFile: string): Graph {
  if (!Number.isInteger(request.width) || !Number.isInteger(request.height) || request.width % 8 !== 0 || request.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  if (request.style !== undefined) assertValidAnimaLora(request.style.file, request.style.weight, "invalid single style");
  const roleLora = request.role?.lora;
  if (roleLora !== undefined) assertValidAnimaLora(roleLora.file, roleLora.weight, "invalid single role");

  const g = structuredClone(request.hd === true ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);
  if (modelFile) g["1"].inputs.unet_name = modelFile;

  let modelOut: Link = g[FIRST_BLOCK_CACHE_NODE_ID] ? [FIRST_BLOCK_CACHE_NODE_ID, 0] : [SAGE_ATTENTION_NODE_ID, 0];
  let clipOut: Link = ["2", 0];
  if (request.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, request.style.file, request.style.weight);
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (roleLora) {
    g["4"] = createAnimaLoraNode(modelOut, clipOut, roleLora.file, roleLora.weight);
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  }
  g["101"].inputs.model = modelOut;
  g["11"].inputs.model = ["101", 0];
  g["27"].inputs.model = modelOut;
  g["213"].inputs.model = modelOut;
  for (const id of ["7", "8", "25", "26", "212"]) g[id].inputs.clip = clipOut;
  g["213"].inputs.clip = clipOut;

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const rawPrompt = request.layoutPrompt?.trim() ? request.layoutPrompt.trim() : request.prompt;
  const subjectCountRe = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i;
  const hasSubjectCount = subjectCountRe.test(rawPrompt) || subjectCountRe.test(request.prompt);
  const commonPrompt = hasSubjectCount ? rawPrompt : `1girl, solo, ${rawPrompt}`;
  const multiSubject = isMultiSubjectPrompt(commonPrompt);
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags });
  const roleInject = request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
  const body = multiSubject
    ? [insertRoleAfterSubjectCount(normCommon, roleInject)]
    : [normCommon, roleInject];

  const tplOpts = {
    stripScoreTags,
    prefixOverride: request.promptProfile?.qualityPrefix,
    suffixOverride: request.promptProfile?.styleSuffix,
    beforeSuffix: [request.pos],
  };
  const positive = renderPromptTemplate(String(g["7"].inputs.text), body, tplOpts);
  const neg = renderNegativeTemplate(String(g["8"].inputs.text), {
    overrideBase: request.promptProfile?.negativeBaseline,
    neg: request.neg,
    stripScoreTags,
  });

  g["7"].inputs.text = positive;
  g["25"].inputs.text = positive;
  g["8"].inputs.text = neg;
  g["26"].inputs.text = neg;
  g["10"].inputs.width = request.width;
  g["10"].inputs.height = request.height;
  g["11"].inputs.seed = request.seed ?? randomBytes(4).readUInt32BE(0);
  g["27"].inputs.seed = randomBytes(4).readUInt32BE(0);
  g["213"].inputs.seed = randomBytes(4).readUInt32BE(0);

  const stage2aScale = pickStage2aScaleByLongEdge(request.width, request.height);
  g["23"].inputs.scale_by = stage2aScale / 4;
  const stage2aW = Math.round(request.width * stage2aScale);
  const stage2aH = Math.round(request.height * stage2aScale);
  g["211"].inputs.max_value = remoteFaceMaxArea(stage2aW, stage2aH);
  g["212"].inputs.text = renderPromptTemplate(
    String(g["212"].inputs.text),
    [multiSubject ? undefined : roleInject],
    {
      stripScoreTags,
      prefixOverride: request.promptProfile?.qualityPrefix !== undefined
        ? joinPromptSegments([request.promptProfile.qualityPrefix, "detailed eyes, detailed face"])
        : undefined,
    },
  );
  return g;
}

const REGIONAL_MULTI_DEPS: RegionalMultiDeps = {
  multiTemplates: {
    fast: MULTI_FAST_TEMPLATE,
    standard: MULTI_TEMPLATE,
    hd: MULTI_HD_TEMPLATE,
  },
  normalizeAnimaPrompt,
  joinPromptSegments,
  stripRoleSubjectTags,
  normalizeTagForm,
  escapeInjected,
  validateParts,
  loraLoader: createAnimaLoraNode,
};

function validateAnima38bAccelSelfCheck(): void {
  const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
  const base = { prompt: "1girl, solo, smile", width: 1200, height: 1600, hd: false } as const;
  const twoParts: readonly DrawMultiPart[] = [{ text: "left girl" }, { text: "right girl" }];
  const cases: readonly { readonly req: DrawBuildRequest; readonly expectCache: AnimaFbCacheProfile | undefined }[] = [
    { req: { ...base, mode: "single", fast: false }, expectCache: "single" },
    { req: { ...base, mode: "single", fast: false, hd: true }, expectCache: undefined },
    { req: { ...base, mode: "chat", fast: true, hd: false }, expectCache: "fast" },
    { req: { ...base, mode: "fast", fast: true }, expectCache: "fast" },
    { req: { ...base, mode: "ref", fast: false, refInputName }, expectCache: undefined },
    { req: { ...base, mode: "ref", fast: true, refInputName }, expectCache: "fast" },
    { req: { ...base, mode: "multi", fast: false, parts: twoParts }, expectCache: undefined },
    { req: { ...base, mode: "multi", fast: false, hd: true, parts: twoParts }, expectCache: undefined },
    { req: { ...base, mode: "multi", fast: true, parts: twoParts }, expectCache: "fast" },
  ];
  for (const { req, expectCache } of cases) {
    const g = anima38bBackend.buildGraph(req).graph;
    validateAnima38bAccelInvariants(g);
    const cache = g[FIRST_BLOCK_CACHE_NODE_ID];
    if (expectCache === undefined) {
      if (cache !== undefined) throw new Error(`draw anima3.8b contract mismatch: unexpected 902 (mode ${req.mode}, fast ${req.fast}, hd ${req.hd})`);
    } else {
      const expected = FBCACHE_PROFILES[expectCache];
      if (!cache || !Object.entries(expected).every(([k, v]) => cache.inputs[k] === v)) {
        throw new Error(`draw anima3.8b contract mismatch: expected 902 profile=${expectCache} (mode ${req.mode}, fast ${req.fast}, hd ${req.hd})`);
      }
    }
  }
}

export const anima38bBackend: DrawBackend = {
  id: "anima3.8b",
  loraFamily: "anima",
  defaultModelFile: "DeltaMix 3.8B V8.safetensors",
  ratioSizes: ANIMA38B_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, chat: true, ref: true, multi: true },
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
    validateAnima38bAccelSelfCheck();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? anima38bBackend.defaultModelFile;
    if (request.mode === "single") {
      return {
        graph: buildSingleGraph(request, modelFile),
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
    if (request.mode === "multi") {
      if (!request.parts) throw new Error("invalid multi parts count");
      const graph = buildRegionalMultiGraph(
        {
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          seed: request.seed,
          parts: request.parts,
          layout: request.layout,
          hd: request.hd,
          fast: request.fast,
          pos: request.pos,
          neg: request.neg,
          framing: request.framing,
          spacing: request.spacing,
          placement: request.placement,
          modelFile,
          promptProfile: request.promptProfile,
        },
        REGIONAL_MULTI_DEPS,
      );
      return {
        graph,
        outputNode: "38",
        outputType: "output",
        deadline: request.fast ? 600_000 : 1_500_000,
        workingVariant: request.fast ? "draw_fast" : "draw_interaction",
        stageNodes: undefined,
        stageMap: request.fast
          ? { sketch: ["12", "22"] }
          : {
              sketch: ["12", "22"],
              refine: ["22", "27"],
              ...(request.hd ? { detail: ["96"] } : {}),
            },
      };
    }
    if (request.mode === "chat") {
      return {
        graph: buildChatGraph({
          prompt: request.layoutPrompt?.trim() ? request.layoutPrompt.trim() : request.prompt,
          width: request.width,
          height: request.height,
          fast: true,
          hd: false,
          seed: request.seed,
          role: request.role,
          pos: request.pos,
          neg: request.neg,
          modelFile,
          promptProfile: request.promptProfile,
        }),
        outputNode: "9",
        outputType: "temp",
        deadline: 10_000,
        workingVariant: "draw_fast",
        stageNodes: undefined,
      };
    }
    if (request.mode === "fast") {
      return {
        graph: buildDirectGraph({
          prompt: request.layoutPrompt?.trim() ? request.layoutPrompt.trim() : request.prompt,
          width: request.width,
          height: request.height,
          hd: false,
          fast: true,
          seed: request.seed,
          role: request.role,
          style: request.style,
          pos: request.pos,
          neg: request.neg,
          modelFile,
          promptProfile: request.promptProfile,
        }),
        outputNode: "9",
        outputType: "temp",
        deadline: 240_000,
        workingVariant: "draw_fast",
        stageNodes: ["43", "91"],
      };
    }
    if (request.mode === "ref") {
      return {
        graph: buildDirectGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          hd: request.hd,
          fast: request.fast,
          seed: request.seed,
          role: request.role,
          style: request.style,
          ref: { strength: request.refStrength ?? 0.45, inputName: request.refInputName },
          pos: request.pos,
          neg: request.neg,
          modelFile,
          promptProfile: request.promptProfile,
        }),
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
