/**
 * oneObsessionAnima_v30（Anima 2B v3.0）独立后端（anima2b-v30）。
 *
 * 「单份显式 WYSIWYG 0-LoRA JSON + 极薄动态注入器」：`single.json` 是唯一模板，为纯单阶段直出结构
 * （1 UNETLoader → 901 PatchSageAttention → 11 KSampler（er_sde / beta / 32 步 / cfg 4）→ 14 VAEDecode → 38 SaveImage，
 * ~1.45 MP 画布）；`single` 与 `ref` 均由同一模板派生，不支持 fast / hd / multi，
 * 不挂 902 AnimaFirstBlockCache、Stage 2a 放大精修、FaceDetailer 与 HD 节点，也禁 ModelSamplingAuraFlow / HaDeS。
 *
 * 静态采样参数、加速节点与默认正负向槽位均以 JSON 为唯一事实源；本文件仅填充运行时变量（prompt / seed / 尺寸 / LoRA / ref / pos / neg 直通词），
 * 严禁 import 其它后端目录。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link } from "../../engine.ts";
import {
  assertValidAnimaLora,
  createAnimaLoraNode,
  escapeInjected,
  insertRoleAfterSubjectCount,
  isMultiSubjectPrompt,
  joinPromptSegments,
  normalizeAnimaPrompt,
  normalizeTagForm,
  renderNegativeTemplate,
  renderPromptTemplate,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

export interface Templates {
  readonly single: Graph;
}

const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;

/** 唯一模板的结构契约：单阶段直出关键节点在场且类型正确（无 902 / Stage 2a / FaceDetailer / HD 节点）。 */
const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["2", "CLIPLoader"], ["3", "VAELoader"], ["901", "PatchSageAttention"],
  ["7", "CLIPTextEncode"], ["8", "CLIPTextEncode"], ["10", "EmptySD3LatentImage"],
  ["11", "KSampler"], ["14", "VAEDecode"], ["38", "SaveImage"],
];

/** 单阶段直出红线：这些节点一旦出现即视为管线漂移（902 FBCache、12 初始存图、21–28 Stage 2a、95–97 HD、210–213 FaceDetailer）。 */
const SINGLE_STAGE_BANNED_NODES: readonly string[] = ["902", "12", "21", "22", "23", "24", "25", "26", "27", "28", "95", "96", "97", "210", "211", "212", "213"];
const SINGLE_STAGE_BANNED_CLASS_TYPES: ReadonlySet<string> = new Set([
  "AnimaFirstBlockCache",
  "FaceDetailer",
  "UltralyticsDetectorProvider",
  "UpscaleModelLoader",
  "ImageUpscaleWithModel",
  "ImageScaleBy",
]);

const UNET_NODE_ID = "1";
const CLIP_NODE_ID = "2";
const VAE_NODE_ID = "3";
const POSITIVE_NODE_ID = "7";
const NEGATIVE_NODE_ID = "8";
const SAGE_ATTENTION_NODE_ID = "901";
const STYLE_LORA_NODE_ID = "88";
const ROLE_LORA_NODE_ID = "93";
const EMPTY_LATENT_NODE_ID = "10";
const K_SAMPLER_NODE_ID = "11";
const VAE_DECODE_NODE_ID = "14";
const SAVE_IMAGE_NODE_ID = "38";
const REF_LOAD_IMAGE_NODE_ID = "19";
const REF_VAE_ENCODE_NODE_ID = "20";
const REF_PREVIEW_NODE_ID = "9";
const DEFAULT_REF_STRENGTH = 0.45;
const REF_INPUT_NAME_RE = /^yugang-ref-[a-f0-9-]{36}\.png$/;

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

/** 纯函数结构契约校验：唯一模板 single.json 的关键节点、底模名、单阶段直出与 0-LoRA 基线在启动时强校验。 */
export function validateTemplates(
  templates: Templates = { single: SINGLE_TEMPLATE },
  expectedUnet = "oneObsessionAnima_v30.safetensors",
): void {
  const g = templates.single;
  for (const [id, cls] of SINGLE_CONTRACT) {
    if (g[id]?.class_type !== cls) throw new Error(`draw single workflow contract mismatch: node ${id} != ${cls}`);
  }
  if (g[UNET_NODE_ID]?.inputs.unet_name !== expectedUnet) {
    throw new Error("draw single workflow contract mismatch: unet");
  }
  validateAnima2bV30SingleStage(g);
  const broken = findBrokenLinks(g);
  if (broken.length > 0) {
    throw new Error(`draw single workflow contract mismatch: broken links ${broken.join(", ")}`);
  }
  validateAnima2bV30AccelInvariants(g);
}

/** 单阶段直出契约纯函数自检：模板与运行时图均不得出现 902 FBCache / 初始存图 / Stage 2a 放大精修 / FaceDetailer / HD 节点，且有且仅有一次 KSampler。 */
export function validateAnima2bV30SingleStage(graph: Graph): void {
  for (const id of SINGLE_STAGE_BANNED_NODES) {
    if (graph[id] !== undefined) {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} must be removed (single-stage pipeline)`);
    }
  }
  const samplers: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (SINGLE_STAGE_BANNED_CLASS_TYPES.has(node.class_type)) {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} ${node.class_type} must be removed (single-stage pipeline)`);
    }
    if (node.class_type === "KSampler") samplers.push(id);
  }
  if (samplers.length !== 1 || samplers[0] !== K_SAMPLER_NODE_ID) {
    throw new Error(`draw anima2b-v30 contract mismatch: exactly one KSampler (${K_SAMPLER_NODE_ID}) expected, got [${samplers.join(", ")}]`);
  }
}

/** 加速 / 结构契约纯函数自检：禁 ModelSamplingAuraFlow / HaDeS / AnimaFirstBlockCache、恒 BF16、901 唯一消费 UNET。 */
export function validateAnima2bV30AccelInvariants(graph: Graph): void {
  const unetIds: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} ModelSamplingAuraFlow must be removed (native shift 3.0)`);
    }
    if (node.class_type === "HaDeSAnimaAttentionGuidance") {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} HaDeSAnimaAttentionGuidance must be removed`);
    }
    if (node.class_type === "AnimaFirstBlockCache") {
      throw new Error(`draw anima2b-v30 contract mismatch: node ${id} AnimaFirstBlockCache must be removed (single-stage pipeline, no 902)`);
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
}

validateTemplates();

/** ~1.43–1.49 MP 画布，全部为 16 的倍数（单阶段直出，无放大精修）。 */
export const RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1216, 1216],
  "3:4": [1056, 1408],
  "4:3": [1408, 1056],
  "2:3": [992, 1488],
  "3:2": [1488, 992],
  "9:16": [896, 1600],
  "16:9": [1600, 896],
  "9:19.5": [816, 1760],
};

/** 共用注入：克隆唯一模板、覆盖底模名、挂 style → role LoRA 链（紧随 901 之后，同时供 KSampler 与正负向 CLIP 编码消费）。 */
function cloneTemplateWithLoras(request: DrawBuildRequest, modelFile: string): Graph {
  const g = structuredClone(SINGLE_TEMPLATE);
  if (modelFile) g[UNET_NODE_ID].inputs.unet_name = modelFile;

  let modelOut: Link = [SAGE_ATTENTION_NODE_ID, 0];
  let clipOut: Link = [CLIP_NODE_ID, 0];
  if (request.style) {
    assertValidAnimaLora(request.style.file, request.style.weight, "invalid single style");
    g[STYLE_LORA_NODE_ID] = createAnimaLoraNode(modelOut, clipOut, request.style.file, request.style.weight, "native");
    modelOut = [STYLE_LORA_NODE_ID, 0];
    clipOut = [STYLE_LORA_NODE_ID, 1];
  }
  const roleLora = request.role?.lora;
  if (roleLora) {
    assertValidAnimaLora(roleLora.file, roleLora.weight, "invalid single role");
    g[ROLE_LORA_NODE_ID] = createAnimaLoraNode(modelOut, clipOut, roleLora.file, roleLora.weight, "native");
    modelOut = [ROLE_LORA_NODE_ID, 0];
    clipOut = [ROLE_LORA_NODE_ID, 1];
  }
  g[K_SAMPLER_NODE_ID].inputs.model = modelOut;
  g[POSITIVE_NODE_ID].inputs.clip = clipOut;
  g[NEGATIVE_NODE_ID].inputs.clip = clipOut;
  return g;
}

function roleInjectOf(request: DrawBuildRequest): string {
  return request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
}

/** 正负向槽位渲染：沿用 JSON 原模板（节点 7 头部质量词 + `{{PROMPT}}` 与节点 8 固定负向基线），只替换运行时变量并透传 pos / neg 直通词与 promptProfile。 */
function renderTextSlots(g: Graph, request: DrawBuildRequest, body: readonly (string | undefined)[]): void {
  const stripScoreTags = request.promptProfile?.stripScoreTags;
  g[POSITIVE_NODE_ID].inputs.text = renderPromptTemplate(String(g[POSITIVE_NODE_ID].inputs.text), body, {
    stripScoreTags,
    prefixOverride: request.promptProfile?.qualityPrefix,
    suffixOverride: request.promptProfile?.styleSuffix,
    afterSuffix: [request.pos],
  });
  g[NEGATIVE_NODE_ID].inputs.text = renderNegativeTemplate(String(g[NEGATIVE_NODE_ID].inputs.text), {
    overrideBase: request.promptProfile?.negativeBaseline,
    neg: request.neg,
    stripScoreTags,
  });
}

function nextSeed(request: DrawBuildRequest): number {
  return request.seed ?? randomBytes(4).readUInt32BE(0);
}

/** single 注入器：直接克隆 single.json，只填动态变量与可选 LoRA；无人数词时按原规则补 `1girl, solo`。 */
function buildSingleGraph(request: DrawBuildRequest, modelFile: string): Graph {
  if (!Number.isInteger(request.width) || !Number.isInteger(request.height) || request.width % 8 !== 0 || request.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  const g = cloneTemplateWithLoras(request, modelFile);

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const hasSubjectCount = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i.test(request.prompt);
  const commonPrompt = hasSubjectCount ? request.prompt : `1girl, solo, ${request.prompt}`;
  const multiSubject = isMultiSubjectPrompt(commonPrompt);
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags });
  const roleInject = roleInjectOf(request);
  const body = multiSubject
    ? [insertRoleAfterSubjectCount(normCommon, roleInject)]
    : [normCommon, roleInject];
  renderTextSlots(g, request, body);

  g[EMPTY_LATENT_NODE_ID].inputs.width = request.width;
  g[EMPTY_LATENT_NODE_ID].inputs.height = request.height;
  g[K_SAMPLER_NODE_ID].inputs.seed = nextSeed(request);
  return g;
}

/** ref 注入器：同源于 single.json，把空 latent 换成参考图 VAEEncode 并按 refStrength 降噪，输出改为 temp PreviewImage；不自动补 `1girl, solo`。 */
function buildRefGraph(request: DrawBuildRequest, modelFile: string): Graph {
  const inputName = request.refInputName;
  if (!inputName || !REF_INPUT_NAME_RE.test(inputName)) throw new Error("invalid draw input name");
  const g = cloneTemplateWithLoras(request, modelFile);

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const promptText = normalizeAnimaPrompt(request.prompt, { stripScoreTags });
  const roleInject = roleInjectOf(request);
  const body = isMultiSubjectPrompt(promptText)
    ? [insertRoleAfterSubjectCount(promptText, roleInject)]
    : [joinPromptSegments([promptText, roleInject])];
  renderTextSlots(g, request, body);

  g[REF_LOAD_IMAGE_NODE_ID] = { class_type: "LoadImage", inputs: { image: inputName } };
  g[REF_VAE_ENCODE_NODE_ID] = { class_type: "VAEEncode", inputs: { pixels: [REF_LOAD_IMAGE_NODE_ID, 0], vae: [VAE_NODE_ID, 0] } };
  delete g[EMPTY_LATENT_NODE_ID];
  g[K_SAMPLER_NODE_ID].inputs.latent_image = [REF_VAE_ENCODE_NODE_ID, 0];
  g[K_SAMPLER_NODE_ID].inputs.denoise = request.refStrength ?? DEFAULT_REF_STRENGTH;
  g[K_SAMPLER_NODE_ID].inputs.seed = nextSeed(request);
  delete g[SAVE_IMAGE_NODE_ID];
  g[REF_PREVIEW_NODE_ID] = { class_type: "PreviewImage", inputs: { images: [VAE_DECODE_NODE_ID, 0] } };
  return g;
}

/** anima2b-v30 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima2bV30Backend: DrawBackend = {
  id: "anima2b-v30",
  loraFamily: "anima",
  defaultModelFile: "oneObsessionAnima_v30.safetensors",
  ratioSizes: RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: false, ref: true, multi: false },
    hd: false,
    styleModes: ["single", "ref"],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  validateStartup(): void {
    validateTemplates();
    const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
    const [width, height] = RATIO_SIZES["3:4"];
    const base = { prompt: "1girl, solo, smile", width, height, fast: false, hd: false } as const;
    const cases: readonly DrawBuildRequest[] = [
      { ...base, mode: "single" },
      { ...base, mode: "ref", refInputName },
    ];
    for (const request of cases) {
      const graph = anima2bV30Backend.buildGraph(request).graph;
      validateAnima2bV30AccelInvariants(graph);
      validateAnima2bV30SingleStage(graph);
      const broken = findBrokenLinks(graph);
      if (broken.length > 0) {
        throw new Error(`draw anima2b-v30 contract mismatch: broken links ${broken.join(", ")}`);
      }
      if (graph[UNET_NODE_ID]?.inputs.unet_name !== anima2bV30Backend.defaultModelFile) {
        throw new Error("draw anima2b-v30 contract mismatch: unet");
      }
    }
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    // 单阶段直出：fast / hd / multi 没有对应管线，不做隐式降级，直接明确拒绝
    if (request.mode === "multi") throw new Error("unsupported draw mode: multi");
    if (request.mode === "fast") throw new Error("unsupported draw mode: fast");
    if (request.fast === true) throw new Error("unsupported draw option: fast");
    if (request.hd === true) throw new Error("unsupported draw option: hd");
    const modelFile = request.modelFile ?? anima2bV30Backend.defaultModelFile;
    if (request.mode === "single") {
      return {
        graph: buildSingleGraph(request, modelFile),
        outputNode: SAVE_IMAGE_NODE_ID,
        outputType: "output",
        deadline: 480_000,
        workingVariant: "draw",
        stageNodes: undefined,
      };
    }
    if (request.mode === "ref") {
      return {
        graph: buildRefGraph(request, modelFile),
        outputNode: REF_PREVIEW_NODE_ID,
        outputType: "temp",
        deadline: 480_000,
        workingVariant: "draw",
        stageNodes: undefined,
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
