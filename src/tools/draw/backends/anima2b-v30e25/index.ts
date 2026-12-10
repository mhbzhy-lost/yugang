/**
 * Anima-Aesthetic v1.1 + v30e25（28 层 Anima 2B 合并）独立后端（anima2b-v30e25）。
 *
 * 「全显式 6 份 WYSIWYG 0-LoRA JSON + 极薄动态注入器」：
 * - `single-fast.json`：fast 与 ref 基线（含 901 PatchSageAttention + 902 AnimaFirstBlockCache fast 均衡档，无 shift/HaDeS/FaceDetailer/HD）；
 * - `single.json`：single 标准档（含 901 + 静态条件式 FaceDetailer 210–213，无 902/HD）；
 * - `single-hd.json`：single 高清档（同 single.json + 静态 95–97 纯像素 1.5× 超分，累计 2.25×）；
 * - `multi-fast.json` / `multi.json` / `multi-hd.json`：双人 RS 三档（全含 901，仅 multi-fast 含 902，无 FaceDetailer/Stage 2b）。
 *
 * 静态采样参数（`er_sde` + `normal`、CFG 4.0、BF16）、加速节点与默认正负向槽位均以 JSON 为唯一事实源；
 * 28 层原生架构：角色 / 画风 LoRA 一律走原生 `LoraLoader`（`createAnimaLoraNode(..., "native")`），双人 RS 分角色 LoRA 由
 * `RSMultiCharacterLoRA` 直接按文件挂载，无需 28→52 remap。
 * 本文件仅填充运行时变量（prompt/seed/尺寸/LoRA/ref/FaceDetailer 面积上限/RS 布局几何），严禁 import 其它后端目录。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph, Link } from "../../engine.ts";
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
  renderNegativeTemplate,
  renderPromptTemplate,
  stripRoleSubjectTags,
} from "../anima-primitives.ts";
import type {
  DrawBackend,
  DrawBuildRequest,
  DrawBuiltGraph,
  DrawLoraRef,
  DrawPromptProfile,
  DrawRatio,
  DrawRoleInput,
} from "../types.ts";
import { buildRegionalMultiGraph, type RegionalMultiDeps } from "./regional-multi.ts";

export { calcRemoteFaceMaxArea, isMultiSubjectPrompt, joinPromptSegments, normalizeAnimaPrompt };

export interface Anima2bV30e25Templates {
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
  readonly multiFast: Graph;
  readonly multi: Graph;
  readonly multiHd: Graph;
}

const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./multi-fast.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_TEMPLATE = JSON.parse(readFileSync(new URL("./multi.json", import.meta.url)).toString("utf8")) as Graph;
const MULTI_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./multi-hd.json", import.meta.url)).toString("utf8")) as Graph;

const SINGLE_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"], ["902", "AnimaFirstBlockCache"],
  ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["6", "EmptySD3LatentImage"],
  ["7", "KSampler"], ["9", "PreviewImage"],
  ["71", "CLIPTextEncode"], ["72", "KSampler"], ["91", "ImageUpscaleWithModel"], ["92", "ImageScaleBy"],
];

const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["901", "PatchSageAttention"],
  ["7", "CLIPTextEncode"], ["8", "CLIPTextEncode"], ["10", "EmptySD3LatentImage"],
  ["11", "KSampler"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"],
  ["210", "UltralyticsDetectorProvider"], ["211", "SEGSRangeFilterDetailerHookProvider"],
  ["212", "CLIPTextEncode"], ["213", "FaceDetailer"], ["38", "SaveImage"],
];

const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_CONTRACT,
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

const UNET_NODE_ID = "1";
const SAGE_ATTENTION_NODE_ID = "901";
const FIRST_BLOCK_CACHE_NODE_ID = "902";
const FAST_FBCACHE_PROFILE = { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 } as const;
const STAGE2A_CUMULATIVE_SCALE = 1.5;
const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;

/** 纯函数结构契约校验：6 份显式 JSON 关键节点、底模名与 0-LoRA 基线在启动时强校验。 */
export function validateAnima2bV30e25Templates(
  templates: Anima2bV30e25Templates = {
    singleFast: SINGLE_FAST_TEMPLATE,
    single: SINGLE_TEMPLATE,
    singleHd: SINGLE_HD_TEMPLATE,
    multiFast: MULTI_FAST_TEMPLATE,
    multi: MULTI_TEMPLATE,
    multiHd: MULTI_HD_TEMPLATE,
  },
  expectedUnet = "Anima-Aesthetic-v1.1-v30e25.safetensors",
): void {
  const checks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>]> = [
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
    validateAnima2bV30e25AccelInvariants(g);
  }
  if (templates.single[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw single workflow contract mismatch: must not have 902");
  if (templates.singleHd[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw single-hd workflow contract mismatch: must not have 902");
  if (templates.multi[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw multi workflow contract mismatch: must not have 902");
  if (templates.multiHd[FIRST_BLOCK_CACHE_NODE_ID]) throw new Error("draw multi-hd workflow contract mismatch: must not have 902");
}

/** 加速 / 结构契约纯函数自检：禁 ModelSamplingAuraFlow / HaDeS、恒 BF16、901 唯一消费 UNET、902 仅 fast 档且参数锁死。 */
export function validateAnima2bV30e25AccelInvariants(graph: Graph): void {
  const unetIds: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === "ModelSamplingAuraFlow") {
      throw new Error(`draw anima2b-v30e25 contract mismatch: node ${id} ModelSamplingAuraFlow must be removed (native shift 3.0)`);
    }
    if (node.class_type === "HaDeSAnimaAttentionGuidance") {
      throw new Error(`draw anima2b-v30e25 contract mismatch: node ${id} HaDeSAnimaAttentionGuidance must be removed`);
    }
    if (node.class_type === "UNETLoader") {
      if (node.inputs.weight_dtype !== "default") {
        throw new Error(`draw anima2b-v30e25 contract mismatch: node ${id} weight_dtype must be default (BF16)`);
      }
      unetIds.push(id);
    }
  }
  const sage = graph[SAGE_ATTENTION_NODE_ID];
  if (!sage || sage.class_type !== "PatchSageAttention" || sage.inputs.backend !== "sage") {
    throw new Error(`draw anima2b-v30e25 contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must be PatchSageAttention(backend "sage")`);
  }
  const sageSrc = sage.inputs.model;
  if (!Array.isArray(sageSrc) || !unetIds.includes(String(sageSrc[0]))) {
    throw new Error(`draw anima2b-v30e25 contract mismatch: node ${SAGE_ATTENTION_NODE_ID} must take UNETLoader output`);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id === SAGE_ATTENTION_NODE_ID) continue;
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && unetIds.includes(value[0])) {
        throw new Error(`draw anima2b-v30e25 contract mismatch: node ${id} bypasses PatchSageAttention`);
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
    throw new Error(`draw anima2b-v30e25 contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} must follow PatchSageAttention`);
  }
  if (!(Object.entries(FAST_FBCACHE_PROFILE) as [string, number][]).every(([key, value]) => cache.inputs[key] === value)) {
    throw new Error(`draw anima2b-v30e25 contract mismatch: node ${FIRST_BLOCK_CACHE_NODE_ID} params locked`);
  }
}

validateAnima2bV30e25Templates();

export const ANIMA2B_V30E25_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1056, 1056],
  "3:4": [912, 1216],
  "4:3": [1216, 912],
  "2:3": [832, 1248],
  "3:2": [1248, 832],
  "9:16": [720, 1280],
  "16:9": [1280, 720],
  "9:19.5": [672, 1456],
};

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

interface DirectBuildInput {
  readonly hd?: boolean;
  readonly fast: boolean;
  readonly prompt: string;
  readonly bypass?: string;
  readonly bypassP?: string;
  readonly nbypass?: string;
  readonly style?: DrawLoraRef;
  readonly width: number;
  readonly height: number;
  readonly cfg?: number;
  readonly seed?: number;
  readonly role?: DrawRoleInput;
  readonly ref?: { readonly strength: number; readonly inputName?: string };
  readonly modelFile?: string;
  readonly promptProfile?: DrawPromptProfile;
}

/** fast 与 ref 注入器：克隆 single-fast.json；ref 非 fast 时移除 902 并回连 901，可选挂 HD 尾节点。 */
function buildDirectGraph(args: DirectBuildInput): Graph {
  const graph = structuredClone(SINGLE_FAST_TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;

  let modelOut: Link = [FIRST_BLOCK_CACHE_NODE_ID, 0];
  if (!args.fast) {
    delete graph[FIRST_BLOCK_CACHE_NODE_ID];
    modelOut = [SAGE_ATTENTION_NODE_ID, 0];
  }

  let clipOut: Link = ["2", 0];
  if (args.style) {
    assertValidAnimaLora(args.style.file, args.style.weight, "invalid draw style lora");
    graph["88"] = createAnimaLoraNode(modelOut, clipOut, args.style.file, args.style.weight, "native");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (args.role?.lora) {
    assertValidAnimaLora(args.role.lora.file, args.role.lora.weight, "invalid draw role lora");
    graph["93"] = createAnimaLoraNode(modelOut, clipOut, args.role.lora.file, args.role.lora.weight, "native");
    modelOut = ["93", 0];
    clipOut = ["93", 1];
  }
  graph["7"].inputs.model = modelOut;
  graph["72"].inputs.model = modelOut;
  for (const id of ["4", "5", "71"]) graph[id].inputs.clip = clipOut;

  graph["7"].inputs.seed = args.seed ?? randomBytes(4).readUInt32BE();
  graph["72"].inputs.seed = randomBytes(4).readUInt32BE();
  if (args.cfg !== undefined) graph["7"].inputs.cfg = args.cfg;
  graph["6"].inputs.width = args.width;
  graph["6"].inputs.height = args.height;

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
    afterSuffix: [args.bypass],
  };
  graph["4"].inputs.text = renderPromptTemplate(String(graph["4"].inputs.text), [args.bypassP, directBody], tplOpts);
  graph["71"].inputs.text = renderPromptTemplate(String(graph["71"].inputs.text), [args.bypassP, directBody], tplOpts);
  graph["5"].inputs.text = renderNegativeTemplate(String(graph["5"].inputs.text), {
    overrideBase: args.promptProfile?.negativeBaseline,
    nbypass: args.nbypass,
    stripScoreTags,
  });

  if (args.ref) {
    const inputName = args.ref.inputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    graph["7"].inputs.latent_image = ["20", 0];
    graph["7"].inputs.denoise = args.ref.strength;
    delete graph["6"];
    if (!args.fast && args.hd === true) appendRefHd(graph);
  }
  return graph;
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

  let modelOut: Link = [SAGE_ATTENTION_NODE_ID, 0];
  let clipOut: Link = ["2", 0];
  if (request.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, request.style.file, request.style.weight, "native");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (roleLora) {
    g["4"] = createAnimaLoraNode(modelOut, clipOut, roleLora.file, roleLora.weight, "native");
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  }
  g["11"].inputs.model = modelOut;
  g["27"].inputs.model = modelOut;
  g["213"].inputs.model = modelOut;
  for (const id of ["7", "8", "25", "26", "212"]) g[id].inputs.clip = clipOut;
  g["213"].inputs.clip = clipOut;

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const hasSubjectCount = /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i.test(request.prompt);
  const commonPrompt = hasSubjectCount ? request.prompt : `1girl, solo, ${request.prompt}`;
  const multiSubject = isMultiSubjectPrompt(commonPrompt);
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags });
  const roleInject = request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
  const body = multiSubject
    ? [request.pbypass, insertRoleAfterSubjectCount(normCommon, roleInject)]
    : [request.pbypass, normCommon, roleInject];

  const tplOpts = {
    stripScoreTags,
    prefixOverride: request.promptProfile?.qualityPrefix,
    suffixOverride: request.promptProfile?.styleSuffix,
    afterSuffix: [request.bypass],
  };
  const positive = renderPromptTemplate(String(g["7"].inputs.text), body, tplOpts);
  const neg = renderNegativeTemplate(String(g["8"].inputs.text), {
    overrideBase: request.promptProfile?.negativeBaseline,
    nbypass: request.nbypass,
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

  const stage2aW = Math.round(request.width * STAGE2A_CUMULATIVE_SCALE);
  const stage2aH = Math.round(request.height * STAGE2A_CUMULATIVE_SCALE);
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

function validateParts(parts: readonly DrawBuildRequest["parts"]): void {
  if (!parts || parts.length !== 2) throw new Error("invalid multi parts count");
  for (const p of parts) {
    if (!p.text || p.text.length > 800) throw new Error("invalid multi part text");
    if (p.role?.lora !== undefined) assertValidAnimaLora(p.role.lora.file, p.role.lora.weight, "invalid multi role");
  }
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
  /** 28 层原生架构：共享角色 LoRA 走原生 LoraLoader，无需 28→52 remap。 */
  loraLoader: (model, clip, file, weight) => createAnimaLoraNode(model, clip, file, weight, "native"),
};

/** anima2b-v30e25 专属后端实例：所有构图与采样参数内聚于本目录，不与任何其它模型共用。 */
export const anima2bV30e25Backend: DrawBackend = {
  id: "anima2b-v30e25",
  loraFamily: "anima",
  defaultModelFile: "Anima-Aesthetic-v1.1-v30e25.safetensors",
  ratioSizes: ANIMA2B_V30E25_RATIO_SIZES,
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
    validateAnima2bV30e25Templates();
    const refInputName = `yugang-ref-${"0".repeat(36)}.png`;
    const base = { prompt: "1girl, solo, smile", width: 912, height: 1216, hd: false } as const;
    const twoParts: readonly DrawBuildRequest["parts"] = [{ text: "left girl" }, { text: "right girl" }];
    const cases: readonly DrawBuildRequest[] = [
      { ...base, mode: "single", fast: false },
      { ...base, mode: "single", fast: false, hd: true },
      { ...base, mode: "fast", fast: true },
      { ...base, mode: "ref", fast: false, refInputName },
      { ...base, mode: "ref", fast: false, hd: true, refInputName },
      { ...base, mode: "ref", fast: true, refInputName },
      { ...base, prompt: "2girls", width: 1216, height: 912, mode: "multi", fast: false, parts: twoParts },
      { ...base, prompt: "2girls", width: 1216, height: 912, mode: "multi", fast: false, hd: true, parts: twoParts },
      { ...base, prompt: "2girls", width: 1216, height: 912, mode: "multi", fast: true, parts: twoParts },
    ];
    for (const request of cases) {
      const graph = anima2bV30e25Backend.buildGraph(request).graph;
      validateAnima2bV30e25AccelInvariants(graph);
      if ((graph[FIRST_BLOCK_CACHE_NODE_ID] !== undefined) !== (request.fast === true)) {
        throw new Error(
          `draw anima2b-v30e25 contract mismatch: AnimaFirstBlockCache must be fast-only (mode ${request.mode}, fast ${request.fast})`,
        );
      }
      if (graph[UNET_NODE_ID]?.inputs.unet_name !== anima2bV30e25Backend.defaultModelFile) {
        throw new Error("draw anima2b-v30e25 contract mismatch: unet");
      }
    }
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? anima2bV30e25Backend.defaultModelFile;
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
      const graph = buildRegionalMultiGraph(
        {
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          seed: request.seed,
          parts: request.parts ?? [],
          layout: request.layout,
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
    if (request.mode === "fast") {
      return {
        graph: buildDirectGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          hd: false,
          fast: true,
          seed: request.seed,
          role: request.role,
          style: request.style,
          bypass: request.bypass,
          bypassP: request.pbypass,
          nbypass: request.nbypass,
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
          bypass: request.bypass,
          bypassP: request.pbypass,
          nbypass: request.nbypass,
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
