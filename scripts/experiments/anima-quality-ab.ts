/**
 * Anima 画质上限 A/B 对比脚本（固定全阶段 seed，严格可复现）。
 *
 * 跨进程安全提示（AGENTS.md §5）：
 * - 真机跑图强制经由 execGraph（带 /queue 闸），提交状态不明严禁重 POST；
 * - 线上鱼运行时请先热关闭 fish.config.json 的 drawEnabled，避免跨进程与线上争抢 GPU。
 *
 * 用法：
 *   node scripts/experiments/anima-quality-ab.ts --dry-run
 *   node scripts/experiments/anima-quality-ab.ts --seeds 101,202,303 --prompt "1girl, solo, sunset" [--hd]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_HOME } from "../../src/paths.ts";
import { execGraph, type Graph } from "../../src/tools/draw/engine.ts";
import { anima38bBackend } from "../../src/tools/draw/backends/anima3.8b/index.ts";
import { resolveDrawModelByFile } from "../../src/tools/draw/models.ts";

export interface QualityAbOptions {
  readonly prompt: string;
  readonly seed: number;
  readonly width?: number;
  readonly height?: number;
  readonly hd?: boolean;
  readonly modelFile?: string;
}

export interface QualityAbPair {
  readonly baseline: Graph;
  readonly candidate: Graph;
  readonly summary: Record<string, unknown>;
}

/** 构造旧基线（无 AuraFlow/NAG/Stage 2b/FaceDetailer，dpmpp_2m + 2.0x/0.25）与新画质链的确定性对比图。 */
export function buildQualityAbGraphs(opts: QualityAbOptions): QualityAbPair {
  const width = opts.width ?? 912;
  const height = opts.height ?? 1216;
  const hd = opts.hd === true;
  const modelFile = opts.modelFile ?? anima38bBackend.defaultModelFile;
  const promptProfile = resolveDrawModelByFile(modelFile)?.promptProfile;

  const built = anima38bBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: opts.prompt,
    width,
    height,
    hd,
    seed: opts.seed,
    modelFile,
    ...(promptProfile ? { promptProfile } : {}),
  });

  const candidate = structuredClone(built.graph);
  // 全阶段确定性 seed 锁定（消除构图器内置随机 seed 带来的不可复现漂移）
  candidate["11"].inputs.seed = opts.seed;
  candidate["27"].inputs.seed = opts.seed + 1;
  if (candidate["199"]) candidate["199"].inputs.seed = opts.seed + 2;
  if (candidate["213"]) candidate["213"].inputs.seed = opts.seed + 3;

  // 基于同一画布/底模冻结旧基线图：无 AuraFlow、无 NAG、无 Stage 2b、无 FaceDetailer
  const baseline = structuredClone(candidate);
  delete baseline["98"];
  delete baseline["99"];
  delete baseline["101"];
  for (const id of ["196", "197", "198", "199", "200", "210", "211", "212", "213"]) {
    delete baseline[id];
  }
  const baseModel: [string, number] = baseline["4"] ? ["4", 0] : ["1", 0];
  baseline["11"].inputs.model = baseModel;
  baseline["11"].inputs.steps = 30;
  baseline["11"].inputs.sampler_name = "dpmpp_2m";
  baseline["11"].inputs.scheduler = "sgm_uniform";
  baseline["11"].inputs.seed = opts.seed;
  baseline["23"].inputs.scale_by = 0.5;
  baseline["27"].inputs.model = baseModel;
  baseline["27"].inputs.steps = 16;
  baseline["27"].inputs.sampler_name = "dpmpp_2m";
  baseline["27"].inputs.scheduler = "sgm_uniform";
  baseline["27"].inputs.denoise = 0.25;
  baseline["27"].inputs.seed = opts.seed + 1;
  if (hd && baseline["96"]) {
    baseline["96"].inputs.image = ["28", 0];
    baseline["38"].inputs.images = ["97", 0];
  } else {
    baseline["38"].inputs.images = ["28", 0];
  }

  return {
    baseline,
    candidate,
    summary: {
      seed: opts.seed,
      width,
      height,
      hd,
      modelFile,
      baseline: {
        sampler: baseline["11"].inputs.sampler_name,
        scheduler: baseline["11"].inputs.scheduler,
        steps: baseline["11"].inputs.steps,
        passScaleBy: baseline["23"].inputs.scale_by,
        passDenoise: baseline["27"].inputs.denoise,
      },
      candidate: {
        sampler: candidate["11"].inputs.sampler_name,
        scheduler: candidate["11"].inputs.scheduler,
        steps: candidate["11"].inputs.steps,
        shiftInit: candidate["98"]?.inputs.shift,
        shiftRefine: candidate["99"]?.inputs.shift,
        nag: Boolean(candidate["101"]),
        stage2aScaleBy: candidate["23"].inputs.scale_by,
        stage2aDenoise: candidate["27"].inputs.denoise,
        stage2bDenoise: candidate["199"]?.inputs.denoise,
        faceDetailer: Boolean(candidate["213"]),
      },
    },
  };
}

function parseArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const hd = argv.includes("--hd");
  const prompt = parseArg(argv, "--prompt") ?? "1girl, solo, standing outdoors, sunset, wind, detailed hair";
  const seeds = (parseArg(argv, "--seeds") ?? "101,202")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
  const outDir = resolve(parseArg(argv, "--out") ?? join(DATA_HOME, "experiments", "anima-quality-ab"));

  if (dryRun) {
    const pairs = seeds.map((seed) => buildQualityAbGraphs({ prompt, seed, hd }).summary);
    console.log(JSON.stringify({ dryRun: true, outDir, pairs }, null, 2));
    return;
  }

  const comfy = process.env.COMFYUI_URL ?? "http://127.0.0.1:8188/";
  mkdirSync(outDir, { recursive: true });
  const records: Array<Record<string, unknown>> = [];
  for (const seed of seeds) {
    const { baseline, candidate, summary } = buildQualityAbGraphs({ prompt, seed, hd });
    const basePng = await execGraph(comfy, baseline, {
      deadline: 1_500_000,
      outputNode: "38",
      outputType: "output",
      onSubmitted: () => {},
    });
    writeFileSync(join(outDir, `seed-${seed}-baseline.png`), basePng);
    const candPng = await execGraph(comfy, candidate, {
      deadline: 1_500_000,
      outputNode: "38",
      outputType: "output",
      extraModelFileFields: anima38bBackend.extraModelFileFields,
      onSubmitted: () => {},
    });
    writeFileSync(join(outDir, `seed-${seed}-candidate.png`), candPng);
    records.push(summary);
  }
  writeFileSync(join(outDir, "meta.json"), JSON.stringify({ prompt, hd, records }, null, 2));
  console.log(`saved ${records.length} A/B pairs to ${outDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
