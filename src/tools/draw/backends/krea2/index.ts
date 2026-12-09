/**
 * Krea 2 Anime-tuned 独立后端（krea2）：3 份显式 WYSIWYG JSON + 极薄动态注入器。
 * - `single-fast.json`：纯 Turbo 8 步（无 Raw 阶段节点 1/11/7）；
 * - `single.json`：Raw 2 步（cfg 2.5）+ Turbo 6 步（cfg 1）Hybrid；
 * - `single-hd.json`：Hybrid + 静态 95/96/97 纯像素 2× 超分（4x-AnimeSharp × 0.5）。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph } from "../../engine.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

export interface Krea2Templates {
  readonly singleFast: Graph;
  readonly single: Graph;
  readonly singleHd: Graph;
}

const SINGLE_FAST_TEMPLATE = JSON.parse(readFileSync(new URL("./single-fast.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_TEMPLATE = JSON.parse(readFileSync(new URL("./single.json", import.meta.url)).toString("utf8")) as Graph;
const SINGLE_HD_TEMPLATE = JSON.parse(readFileSync(new URL("./single-hd.json", import.meta.url)).toString("utf8")) as Graph;

const SINGLE_FAST_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["10", "UNETLoader"],
  ["2", "CLIPLoader"],
  ["3", "VAELoader"],
  ["4", "EmptyLatentImage"],
  ["5", "CLIPTextEncode"],
  ["6", "CLIPTextEncode"],
  ["12", "ModelSamplingFlux"],
  ["13", "KSamplerAdvanced"],
  ["8", "VAEDecode"],
  ["9", "PreviewImage"],
  ["14", "Krea2AnimeCapgen"],
];

const SINGLE_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ["1", "UNETLoader"],
  ["11", "ModelSamplingFlux"],
  ["7", "KSamplerAdvanced"],
  ...SINGLE_FAST_CONTRACT,
];

const SINGLE_HD_CONTRACT: ReadonlyArray<readonly [string, string]> = [
  ...SINGLE_CONTRACT,
  ["95", "UpscaleModelLoader"],
  ["96", "ImageUpscaleWithModel"],
  ["97", "ImageScaleBy"],
];

/** Hybrid 方案 Stage 1（Raw）所用模型文件；Stage 2 / fast / 高强度改图只用 Turbo。 */
export const KREA2_RAW_MODEL_FILE = "krea2_anime_tuned_raw_fp8_scaled.safetensors";
const HYBRID_SPLIT_STEP = 2;
const TOTAL_STEPS = 8;

function isTemplatesBundle(arg: Krea2Templates | Graph): arg is Krea2Templates {
  return "singleFast" in arg && "single" in arg && "singleHd" in arg;
}

export function validateKrea2Template(
  templates: Krea2Templates | Graph = { singleFast: SINGLE_FAST_TEMPLATE, single: SINGLE_TEMPLATE, singleHd: SINGLE_HD_TEMPLATE },
): void {
  if (!isTemplatesBundle(templates)) {
    for (const [id, cls] of SINGLE_CONTRACT) {
      if (templates[id]?.class_type !== cls) {
        throw new Error(`draw krea2 workflow contract mismatch: node ${id} != ${cls}`);
      }
    }
    return;
  }
  const checks: ReadonlyArray<readonly [string, Graph, ReadonlyArray<readonly [string, string]>]> = [
    ["single-fast", templates.singleFast, SINGLE_FAST_CONTRACT],
    ["single", templates.single, SINGLE_CONTRACT],
    ["single-hd", templates.singleHd, SINGLE_HD_CONTRACT],
  ];
  for (const [name, g, contract] of checks) {
    for (const [id, cls] of contract) {
      if (g[id]?.class_type !== cls) {
        throw new Error(`draw krea2 ${name} workflow contract mismatch: node ${id} != ${cls}`);
      }
    }
  }
  if (templates.singleFast["1"] || templates.singleFast["7"] || templates.singleFast["11"]) {
    throw new Error("draw krea2 single-fast workflow contract mismatch: must not contain Raw nodes 1/7/11");
  }
}

validateKrea2Template();

export const KREA2_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1440, 1440],
  "3:4": [1248, 1664],
  "4:3": [1664, 1248],
  "2:3": [1152, 1728],
  "3:2": [1728, 1152],
  "9:16": [1008, 1792],
  "16:9": [1792, 1008],
  "9:19.5": [896, 1936],
};

function stripRawToPureTurbo(g: Graph, startStep: number, latent: [string, number]): void {
  delete g["1"];
  delete g["11"];
  delete g["7"];
  const turbo = g["13"].inputs;
  turbo.add_noise = "enable";
  turbo.start_at_step = startStep;
  turbo.end_at_step = TOTAL_STEPS;
  turbo.latent_image = latent;
  turbo.return_with_leftover_noise = "disable";
}

export const krea2Backend: DrawBackend = {
  id: "krea2",
  loraFamily: "krea",
  defaultModelFile: "krea2_anime_tuned_turbo_fp8_scaled.safetensors",
  ratioSizes: KREA2_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  },
  validateStartup(): void {
    validateKrea2Template();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    if (request.mode !== "single" && request.mode !== "fast" && request.mode !== "ref") {
      throw new Error(`unsupported draw mode: ${String(request.mode)}`);
    }

    let graph: Graph;
    let refStartStep: number | undefined;
    if (request.mode === "fast") {
      graph = structuredClone(SINGLE_FAST_TEMPLATE);
    } else if (request.mode === "single") {
      graph = structuredClone(request.hd ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);
    } else {
      const inputName = request.refInputName;
      if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) {
        throw new Error("invalid draw input name");
      }
      const strength = request.refStrength ?? 0.55;
      refStartStep = Math.max(0, Math.min(TOTAL_STEPS - 1, Math.round(TOTAL_STEPS * (1 - strength))));
      if (refStartStep >= HYBRID_SPLIT_STEP) {
        if (request.hd) {
          graph = structuredClone(SINGLE_HD_TEMPLATE);
          stripRawToPureTurbo(graph, refStartStep, ["20", 0]);
        } else {
          graph = structuredClone(SINGLE_FAST_TEMPLATE);
          graph["13"].inputs.start_at_step = refStartStep;
          graph["13"].inputs.latent_image = ["20", 0];
        }
      } else {
        graph = structuredClone(request.hd ? SINGLE_HD_TEMPLATE : SINGLE_TEMPLATE);
        graph["7"].inputs.start_at_step = refStartStep;
        graph["7"].inputs.end_at_step = HYBRID_SPLIT_STEP;
        graph["7"].inputs.latent_image = ["20", 0];
      }
      graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
      graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
      delete graph["4"];
    }

    graph["10"].inputs.unet_name = request.modelFile ?? krea2Backend.defaultModelFile;
    const seed = request.seed ?? randomBytes(4).readUInt32BE();
    for (const id of ["4", "11", "12"]) {
      if (!graph[id]) continue;
      graph[id].inputs.width = request.width;
      graph[id].inputs.height = request.height;
    }
    if (graph["7"]) graph["7"].inputs.noise_seed = seed;
    graph["13"].inputs.noise_seed = seed;
    graph["14"].inputs.seed = seed;

    const roleInject = (request.role?.inject ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t && !/^(?:\d+(?:girl|boy)s?|solo|multiple\s+(?:girls|boys))$/i.test(t))
      .join(", ");

    // 角色名需保留 `character (series)` 原样括号，供 Krea2AnimeCapgen 识别；不转义。
    const parts = [
      request.pbypass ?? "",
      request.prompt,
      roleInject,
      "-white background",
      "-simple background",
      request.bypass ?? "",
    ].filter(Boolean);
    graph["14"].inputs.tags = parts.join(", ");
    graph["5"].inputs.text = ["14", 0];

    return {
      graph,
      outputNode: "9",
      outputType: "temp",
      deadline: 240_000,
      workingVariant: request.fast ? "draw_fast" : "draw",
    };
  },
};
