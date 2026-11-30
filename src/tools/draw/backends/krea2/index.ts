import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Graph } from "../../engine.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../types.ts";

const TEMPLATE = JSON.parse(readFileSync(new URL("./workflow.json", import.meta.url)).toString("utf8")) as Graph;

const TEMPLATE_CONTRACT: Array<[string, string]> = [
  ["1", "UNETLoader"],
  ["2", "CLIPLoader"],
  ["3", "VAELoader"],
  ["4", "EmptyLatentImage"],
  ["5", "CLIPTextEncode"],
  ["6", "ConditioningZeroOut"],
  ["7", "KSampler"],
  ["8", "VAEDecode"],
  ["9", "PreviewImage"],
];

export function validateKrea2Template(template: Graph = TEMPLATE): void {
  for (const [id, cls] of TEMPLATE_CONTRACT) {
    if (template[id]?.class_type !== cls) {
      throw new Error(`draw krea2 workflow contract mismatch: node ${id} != ${cls}`);
    }
  }
}

validateKrea2Template();

export const KREA2_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>> = {
  "1:1": [1024, 1024],
  "3:4": [960, 1280],
  "4:3": [1280, 960],
  "2:3": [832, 1248],
  "3:2": [1248, 832],
  "9:16": [768, 1344],
  "16:9": [1344, 768],
};

function escapeInjected(text: string): string {
  return text.replace(/(?<!\\)([()])/g, "\\$1");
}

function applyHd(g: Graph, hd: boolean, outNode: string): void {
  if (!hd) return;
  const image = g[outNode].inputs.images;
  g["95"] = { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-AnimeSharp.safetensors" } };
  g["96"] = { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["95", 0], image } };
  g["97"] = { class_type: "ImageScaleBy", inputs: { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 } };
  g[outNode].inputs.images = ["97", 0];
}

export const krea2Backend: DrawBackend = {
  id: "krea2",
  loraFamily: "krea",
  defaultModelFile: "Moody-Krea2-Mix-v7-fp8.safetensors",
  ratioSizes: KREA2_RATIO_SIZES,
  capabilities: {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: [],
    framing: false,
    spacing: false,
  },
  validateStartup(): void {
    validateKrea2Template();
  },
  buildGraph(request: DrawBuildRequest): DrawBuiltGraph {
    if (request.mode !== "single" && request.mode !== "fast" && request.mode !== "ref") {
      throw new Error(`unsupported draw mode: ${String(request.mode)}`);
    }
    const graph = structuredClone(TEMPLATE);
    graph["1"].inputs.unet_name = request.modelFile ?? krea2Backend.defaultModelFile;
    graph["4"].inputs.width = request.width;
    graph["4"].inputs.height = request.height;
    graph["7"].inputs.seed = request.seed ?? randomBytes(4).readUInt32BE();
    graph["7"].inputs.steps = request.fast ? 8 : 12;

    const parts = [
      request.role?.inject ? escapeInjected(request.role.inject) : "",
      request.prompt,
      request.bypass ?? "",
      request.pbypass ?? "",
    ].filter(Boolean);
    graph["5"].inputs.text = parts.join(", ");

    if (request.mode === "ref") {
      const inputName = request.refInputName;
      if (!inputName || !/^yugang-ref-[a-f0-9-]{36}\.png$/.test(inputName)) {
        throw new Error("invalid draw input name");
      }
      graph["19"] = { class_type: "LoadImage", inputs: { image: inputName } };
      graph["20"] = { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } };
      graph["7"].inputs.latent_image = ["20", 0];
      graph["7"].inputs.denoise = request.refStrength ?? 0.55;
      delete graph["4"];
    }

    applyHd(graph, request.hd, "9");

    return {
      graph,
      outputNode: "9",
      outputType: "temp",
      deadline: 240_000,
      workingVariant: request.fast ? "draw_fast" : "draw",
    };
  },
};
