/**
 * MiaoMiao_Anima_LH3D2.9B_1.0 独立后端（miaomiao-2.9b）：6 份显式 WYSIWYG JSON + 极薄动态注入器。
 * 保留 ModelSamplingAuraFlow 98 (shift 6) / 99 (shift 3.5) 与非 fast Stage 2b (196–200)，无 901/902 加速节点。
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
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawLoraRef, DrawMultiPart, DrawPromptProfile, DrawRatio, DrawRoleInput } from "../types.ts";
import { buildRegionalMultiGraph, type RegionalMultiDeps } from "./regional-multi.ts";

export interface Templates {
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
  ["1", "UNETLoader"], ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["4", "CLIPTextEncode"], ["5", "CLIPTextEncode"], ["6", "EmptySD3LatentImage"],
  ["7", "KSampler"], ["9", "PreviewImage"], ["71", "CLIPTextEncode"], ["72", "KSampler"],
  ["91", "ImageUpscaleWithModel"], ["92", "ImageScaleBy"],
];

const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"], ["101", "HaDeSAnimaAttentionGuidance"],
  ["7", "CLIPTextEncode"], ["8", "CLIPTextEncode"], ["10", "EmptySD3LatentImage"],
  ["11", "KSampler"], ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"],
  ["196", "ImageUpscaleWithModel"], ["199", "KSampler"], ["200", "VAEDecode"],
  ["210", "UltralyticsDetectorProvider"], ["211", "SEGSRangeFilterDetailerHookProvider"],
  ["212", "CLIPTextEncode"], ["213", "FaceDetailer"], ["38", "SaveImage"],
];

const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_CONTRACT,
  ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

const MULTI_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"], ["98", "ModelSamplingAuraFlow"], ["99", "ModelSamplingAuraFlow"],
  ["301", "RSMultiCharacterPrompt"], ["302", "RSMultiCharacterLoRA"], ["303", "RSMultiCharacterPosition"],
  ["304", "RSMultiCharacterInteraction"], ["305", "RSMultiCharacterFinalize"],
  ["11", "RSMultiCharacterSampler"], ["12", "SaveImage"],
  ["22", "ImageUpscaleWithModel"], ["23", "ImageScaleBy"],
  ["25", "CLIPTextEncode"], ["26", "CLIPTextEncode"], ["27", "KSampler"], ["38", "SaveImage"],
];

const MULTI_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...MULTI_FAST_CONTRACT,
  ["196", "ImageUpscaleWithModel"], ["199", "KSampler"], ["200", "VAEDecode"],
];

const MULTI_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...MULTI_CONTRACT,
  ["95", "UpscaleModelLoader"], ["96", "ImageUpscaleWithModel"], ["97", "ImageScaleBy"],
];

export function validateTemplates(
  templates: Templates = {
    singleFast: SINGLE_FAST_TEMPLATE,
    single: SINGLE_TEMPLATE,
    singleHd: SINGLE_HD_TEMPLATE,
    multiFast: MULTI_FAST_TEMPLATE,
    multi: MULTI_TEMPLATE,
    multiHd: MULTI_HD_TEMPLATE,
  },
  expectedUnet = "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
): void {
  const checks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>]> = [
    ["single-fast", templates.singleFast, SINGLE_FAST_CONTRACT],
    ["single", templates.single, SINGLE_CONTRACT],
    ["single-hd", templates.singleHd, SINGLE_HD_CONTRACT],
    ["multi-fast", templates.multiFast, MULTI_FAST_CONTRACT],
    ["multi", templates.multi, MULTI_CONTRACT],
    ["multi-hd", templates.multiHd, MULTI_HD_CONTRACT],
  ];
  for (const [name, g, contract] of checks) {
    for (const [id, cls] of contract) {
      if (g[id]?.class_type !== cls) throw new Error(`draw ${name} workflow contract mismatch: node ${id} != ${cls}`);
    }
    if (g["1"]?.inputs.unet_name !== expectedUnet) {
      throw new Error(`draw ${name} workflow contract mismatch: unet`);
    }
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
  "9:19.5": [672, 1456],
};

const DETAILER_CROP_FACTOR = 2.0;
const DETAILER_MAX_FACE_RATIO = 0.04;
const STAGE2B_CUMULATIVE_SCALE = 1.96;

function remoteFaceMaxArea(width: number, height: number): number {
  return calcRemoteFaceMaxArea(width, height, DETAILER_CROP_FACTOR, DETAILER_MAX_FACE_RATIO);
}

function validateParts(parts: readonly DrawMultiPart[]): void {
  if (parts.length !== 2) throw new Error("invalid multi parts count");
  for (const p of parts) {
    if (!p.text || p.text.length > 800) throw new Error("invalid multi part text");
    if (p.role?.lora !== undefined) assertValidAnimaLora(p.role.lora.file, p.role.lora.weight, "invalid multi role");
  }
}

/** fast 与 ref+fast 注入器：直接克隆 single-fast.json。 */
function buildFastGraph(args: {
  readonly prompt: string;
  readonly width: number;
  readonly height: number;
  readonly seed?: number;
  readonly cfg?: number;
  readonly bypass?: string;
  readonly bypassP?: string;
  readonly nbypass?: string;
  readonly style?: DrawLoraRef;
  readonly role?: DrawRoleInput;
  readonly ref?: { readonly strength: number; readonly inputName?: string };
  readonly modelFile?: string;
  readonly promptProfile?: DrawPromptProfile;
}): Graph {
  const graph = structuredClone(SINGLE_FAST_TEMPLATE);
  if (args.modelFile) graph["1"].inputs.unet_name = args.modelFile;

  let modelOut: Link = ["1", 0];
  let clipOut: Link = ["2", 0];
  if (args.style) {
    assertValidAnimaLora(args.style.file, args.style.weight, "invalid draw style lora");
    graph["88"] = createAnimaLoraNode(modelOut, clipOut, args.style.file, args.style.weight, "remap");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (args.role?.lora) {
    assertValidAnimaLora(args.role.lora.file, args.role.lora.weight, "invalid draw role lora");
    graph["93"] = createAnimaLoraNode(modelOut, clipOut, args.role.lora.file, args.role.lora.weight, "remap");
    modelOut = ["93", 0];
    clipOut = ["93", 1];
  }
  graph["98"].inputs.model = modelOut;
  graph["99"].inputs.model = modelOut;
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
    graph["98"].inputs.shift = 3.5;
    delete graph["6"];
  }
  return graph;
}

/** single / single-hd 与非 fast ref 注入器：克隆 single.json 或 single-hd.json。 */
function buildSingleOrRefGraph(request: DrawBuildRequest, modelFile: string, isRef: boolean): Graph {
  if (!Number.isInteger(request.width) || !Number.isInteger(request.height) || request.width % 8 !== 0 || request.height % 8 !== 0) {
    throw new Error("invalid single canvas");
  }
  if (request.style !== undefined) assertValidAnimaLora(request.style.file, request.style.weight, "invalid single style");
  const roleLora = request.role?.lora;
  if (roleLora !== undefined) assertValidAnimaLora(roleLora.file, roleLora.weight, "invalid single role");

  const g = structuredClone(request.hd === true ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);
  if (modelFile) g["1"].inputs.unet_name = modelFile;

  let modelOut: Link = ["1", 0];
  let clipOut: Link = ["2", 0];
  if (request.style) {
    g["88"] = createAnimaLoraNode(modelOut, clipOut, request.style.file, request.style.weight, "remap");
    modelOut = ["88", 0];
    clipOut = ["88", 1];
  }
  if (roleLora) {
    g["4"] = createAnimaLoraNode(modelOut, clipOut, roleLora.file, roleLora.weight, "remap");
    modelOut = ["4", 0];
    clipOut = ["4", 1];
  }
  g["98"].inputs.model = modelOut;
  g["99"].inputs.model = modelOut;
  for (const id of ["7", "8", "25", "26"]) g[id].inputs.clip = clipOut;

  const stripScoreTags = request.promptProfile?.stripScoreTags;
  const roleInject = request.role?.inject ? escapeInjected(normalizeTagForm(stripRoleSubjectTags(request.role.inject))) : "";
  const commonPrompt = isRef
    ? request.prompt
    : /\b(?:\d+(?:girl|boy)s?|multiple\s+(?:girls|boys)|no\s+humans)\b/i.test(request.prompt)
      ? request.prompt
      : `1girl, solo, ${request.prompt}`;
  const multiSubject = isMultiSubjectPrompt(commonPrompt);
  const normCommon = normalizeAnimaPrompt(commonPrompt, { stripScoreTags });
  const body = multiSubject
    ? [request.pbypass, insertRoleAfterSubjectCount(normCommon, roleInject)]
    : [request.pbypass, normCommon, roleInject];

  const tplOpts = {
    stripScoreTags,
    prefixOverride: request.promptProfile?.qualityPrefix,
    suffixOverride: isRef ? "" : request.promptProfile?.styleSuffix,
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
  g["11"].inputs.seed = request.seed ?? randomBytes(4).readUInt32BE(0);
  g["27"].inputs.seed = randomBytes(4).readUInt32BE(0);
  g["199"].inputs.seed = randomBytes(4).readUInt32BE(0);

  if (isRef) {
    const inputName = request.refInputName;
    if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) throw new Error("invalid draw input name");
    // 2.9B 非 fast ref 5 步确定性适配：剥 FaceDetailer & 12 SaveImage、38 切 PreviewImage(temp)、shift 3.5、steps 38
    for (const id of ["210", "211", "212", "213", "12"]) delete g[id];
    if (request.hd === true) {
      g["96"].inputs.image = ["200", 0];
      g["38"] = { class_type: "PreviewImage", inputs: { images: ["97", 0] } };
    } else {
      g["38"] = { class_type: "PreviewImage", inputs: { images: ["200", 0] } };
    }
    g["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
    g["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
    delete g["10"];
    g["11"].inputs.latent_image = ["20", 0];
    g["11"].inputs.denoise = request.refStrength ?? 0.45;
    g["11"].inputs.steps = 38;
    g["98"].inputs.shift = 3.5;
  } else {
    g["10"].inputs.width = request.width;
    g["10"].inputs.height = request.height;
    g["212"].inputs.clip = clipOut;
    g["213"].inputs.clip = clipOut;
    g["213"].inputs.seed = randomBytes(4).readUInt32BE(0);
    const stage2bW = Math.round(request.width * STAGE2B_CUMULATIVE_SCALE);
    const stage2bH = Math.round(request.height * STAGE2B_CUMULATIVE_SCALE);
    g["211"].inputs.max_value = remoteFaceMaxArea(stage2bW, stage2bH);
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
  }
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

export const miaomiao29bBackend: DrawBackend = {
  id: "miaomiao-2.9b",
  loraFamily: "anima",
  defaultModelFile: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
  ratioSizes: RATIO_SIZES,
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
    validateTemplates();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    const modelFile = request.modelFile ?? miaomiao29bBackend.defaultModelFile;
    if (request.mode === "single") {
      return {
        graph: buildSingleOrRefGraph(request, modelFile, false),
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
              refine: ["196", "199"],
              ...(request.hd ? { detail: ["96"] } : {}),
            },
      };
    }
    if (request.mode === "fast") {
      return {
        graph: buildFastGraph({
          prompt: request.prompt,
          width: request.width,
          height: request.height,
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
      if (request.fast) {
        return {
          graph: buildFastGraph({
            prompt: request.prompt,
            width: request.width,
            height: request.height,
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
          deadline: 240_000,
          workingVariant: "draw_fast",
          stageNodes: ["43", "91"],
        };
      }
      return {
        graph: buildSingleOrRefGraph(request, modelFile, true),
        outputNode: "38",
        outputType: "temp",
        deadline: 480_000,
        workingVariant: "draw",
        stageNodes: ["14", "22"],
        stageMap: {
          sketch: ["14", "22"],
          refine: ["196", "199"],
          ...(request.hd ? { detail: ["96"] } : {}),
        },
      };
    }
    throw new Error(`unsupported draw mode: ${String(request.mode)}`);
  },
};
