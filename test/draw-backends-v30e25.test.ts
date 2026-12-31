/**
 * v30 LoKR e25 合并版独立管线专项测试（anima3.8b-v30e25 / anima2b-v30e25）：
 * 模板契约（er_sde + normal / CFG 4.0 / BF16 / 干净负向基线）、加速红线、单人 / 快速 / 高清 / 双人 RS 构建与 LoRA 挂载方式。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph } from "../src/tools/draw/engine.ts";
import type { DrawBackend } from "../src/tools/draw/backends/types.ts";
import { DEFAULT_DRAW_BACKEND, DRAW_BACKEND_IDS, type DrawBackendId } from "../src/tools/draw/backends/ids.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import { assertDrawBackendRegistered } from "./helpers/draw-backend-conformance.ts";
import { DRAW_MODEL_KEYS, resolveDrawModel } from "../src/tools/draw/models.ts";
import {
  ANIMA38B_V30E25_RATIO_SIZES,
  anima38bV30e25Backend,
  validateAnima38bV30e25AccelInvariants,
  validateAnima38bV30e25Templates,
} from "../src/tools/draw/backends/anima3.8b-v30e25/index.ts";
import {
  ANIMA2B_V30E25_RATIO_SIZES,
  anima2bV30e25Backend,
  validateAnima2bV30e25AccelInvariants,
  validateAnima2bV30e25Templates,
} from "../src/tools/draw/backends/anima2b-v30e25/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SIX_FILES = ["single-fast", "single", "single-hd", "multi-fast", "multi", "multi-hd"] as const;
type SixFile = (typeof SIX_FILES)[number];
const FAST_PROFILE = { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 } as const;
const SINGLE_HQ_PROFILE = { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 } as const;
/** 与 anima2b-v30 对齐的精简负向基线：不含 mature female / older female 等 2B 老化拐杖。 */
const CLEAN_NEGATIVE = "low quality, worst quality, score_1, score_2, score_3, pubic hair, shiny skin";
const SAMPLER_CLASSES = new Set(["KSampler", "RSMultiCharacterSampler", "FaceDetailer"]);

interface BackendSpec {
  readonly id: string;
  readonly backend: DrawBackend;
  readonly modelKey: string;
  readonly file: string;
  readonly label: string;
  readonly ratio3x4: readonly [number, number];
  /** 同文件共享角色 LoRA 的挂载器：52 层扩展架构走 remap，28 层原生架构走 LoraLoader。 */
  readonly sharedLoraClass: string;
  /** single 标准档是否挂 902 高画质档（沿用 anima3.8b 契约）。 */
  readonly cacheOnSingle: boolean;
  /** single 三档是否保留 101 HaDeS 注意力引导（沿用 anima3.8b 契约）。 */
  readonly hadesOnSingle: boolean;
  readonly singleStage2aDenoise: number;
  readonly faceDetailerDenoise: number;
}

const SPECS: readonly BackendSpec[] = [
  {
    id: "anima3.8b-v30e25",
    backend: anima38bV30e25Backend,
    modelKey: "Anima-3.8B v30e25",
    file: "Anima-3.8B-v1.1-v30e25.safetensors",
    label: "Anima-3.8B v1.1 + v30e25 (ext 0.5)",
    ratio3x4: [1200, 1600],
    sharedLoraClass: "AnimaLoRARemapTagLoader",
    cacheOnSingle: true,
    hadesOnSingle: true,
    singleStage2aDenoise: 0.32,
    faceDetailerDenoise: 0.34,
  },
  {
    id: "anima2b-v30e25",
    backend: anima2bV30e25Backend,
    modelKey: "Anima-Aesthetic v30e25",
    file: "Anima-Aesthetic-v1.1-v30e25.safetensors",
    label: "Anima-Aesthetic v1.1 + v30e25 (2B)",
    ratio3x4: [912, 1216],
    sharedLoraClass: "LoraLoader",
    cacheOnSingle: false,
    hadesOnSingle: false,
    singleStage2aDenoise: 0.38,
    faceDetailerDenoise: 0.34,
  },
];

function loadJson(id: string, file: string): Graph {
  return JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "backends", id, `${file}.json`), "utf8")) as Graph;
}

function findBrokenLinks(g: Graph): string[] {
  const broken: string[] = [];
  for (const [id, node] of Object.entries(g)) {
    for (const [field, value] of Object.entries(node.inputs ?? {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number") {
        if (!g[String(value[0])]) broken.push(`${id}.${field} -> ${value[0]}`);
      }
    }
  }
  return broken;
}

function samplerNodes(g: Graph): Array<readonly [string, string, Record<string, unknown>]> {
  return Object.entries(g)
    .filter(([, n]) => SAMPLER_CLASSES.has(n.class_type))
    .map(([id, n]) => [id, n.class_type, n.inputs as Record<string, unknown>]);
}

test("v30e25 双后端登记：后端与模型 key 严格 1:1，默认后端保持 anima3.8b 不变", () => {
  assert.equal(DEFAULT_DRAW_BACKEND, "anima3.8b");
  assert.equal(new Set(DRAW_BACKEND_IDS).size, DRAW_BACKEND_IDS.length, "DRAW_BACKEND_IDS 不得有重复项");
  assert.equal(DRAW_BACKENDS.size, DRAW_BACKEND_IDS.length, "registry 注册数必须与 DRAW_BACKEND_IDS 一一对应");
  assert.equal(DRAW_MODEL_KEYS.length, DRAW_BACKEND_IDS.length, "模型 key 数必须与后端 1:1");
  for (const spec of SPECS) {
    assertDrawBackendRegistered({ id: spec.id as DrawBackendId, configurable: true });
    assert.equal(DRAW_BACKENDS.get(spec.id), spec.backend, `${spec.id} 未登记到 registry`);
    assert.deepEqual(resolveDrawModel(spec.modelKey), {
      key: spec.modelKey,
      backendId: spec.id,
      file: spec.file,
      label: spec.label,
    });
    assert.equal(spec.backend.id, spec.id);
    assert.equal(spec.backend.loraFamily, "anima");
    assert.equal(spec.backend.defaultModelFile, spec.file);
    assert.deepEqual(spec.backend.capabilities.modes, { single: true, fast: true, ref: true, multi: true });
    assert.equal(spec.backend.capabilities.hd, true);
  }
});

test("v30e25 双后端各 6 份显式 JSON：er_sde + normal / CFG 4.0 / BF16 / 零 AuraFlow·LoRA / 干净负向基线 / 档位拓扑", () => {
  for (const spec of SPECS) {
    const negatives = new Set<string>();
    for (const file of SIX_FILES) {
      const g = loadJson(spec.id, file);
      const tag = `${spec.id}/${file}`;
      assert.deepEqual(findBrokenLinks(g), [], `${tag} 断链`);
      assert.equal(g["1"]?.class_type, "UNETLoader");
      assert.equal(g["1"]?.inputs.unet_name, spec.file, `${tag} UNET 漂移`);
      assert.equal(g["1"]?.inputs.weight_dtype, "default", `${tag} UNET 必须恒为 BF16`);
      assert.equal(g["901"]?.class_type, "PatchSageAttention");
      assert.equal(g["901"]?.inputs.backend, "sage");
      assert.deepEqual(g["901"]?.inputs.model, ["1", 0]);

      // 采样契约：全部采样节点 er_sde + normal、CFG 4.0
      const samplers = samplerNodes(g);
      assert.ok(samplers.length >= 2, `${tag} 采样节点缺失`);
      for (const [id, cls, inputs] of samplers) {
        assert.equal(inputs.sampler_name, "er_sde", `${tag} 节点 ${id} ${cls} sampler`);
        assert.equal(inputs.scheduler, "normal", `${tag} 节点 ${id} ${cls} scheduler`);
        assert.equal(inputs.cfg, 4.0, `${tag} 节点 ${id} ${cls} cfg`);
      }

      // 结构红线：零 ModelSamplingAuraFlow / LoRA；HaDeS 仅 3.8B 合并版 single 三档保留
      for (const [id, node] of Object.entries(g)) {
        assert.notEqual(node.class_type, "ModelSamplingAuraFlow", `${tag} 节点 ${id} 不得含 ModelSamplingAuraFlow`);
        assert.notEqual(node.class_type, "LoraLoader", `${tag} 节点 ${id} 0-LoRA 基线`);
        assert.notEqual(node.class_type, "AnimaLoRARemapTagLoader", `${tag} 节点 ${id} 0-LoRA 基线`);
        if (!spec.hadesOnSingle) {
          assert.notEqual(node.class_type, "HaDeSAnimaAttentionGuidance", `${tag} 节点 ${id} 不得含 HaDeS`);
        }
      }

      const isFast = file.endsWith("-fast");
      const isHd = file.endsWith("-hd");
      const isMulti = file.startsWith("multi");
      if (spec.hadesOnSingle) {
        assert.equal(g["101"]?.class_type === "HaDeSAnimaAttentionGuidance", !isMulti, `${tag} HaDeS 101 拓扑错位`);
      }

      // Stage 2a ≤ 0.40（双人 0.12 低幅轻精修）；FaceDetailer 仅 single·single-hd 且 ≤ 0.38
      const s2a = g["72"] ?? g["27"];
      assert.ok(s2a && Number(s2a.inputs.denoise) <= 0.4, `${tag} Stage 2a denoise 超 0.40`);
      assert.equal(
        Number(s2a?.inputs.denoise),
        isMulti ? 0.12 : spec.singleStage2aDenoise,
        `${tag} Stage 2a denoise 档位`,
      );
      assert.equal(g["95"] !== undefined, isHd, `${tag} HD 节点 95 错位`);
      assert.equal(g["96"] !== undefined, isHd, `${tag} HD 节点 96 错位`);
      assert.equal(g["97"] !== undefined, isHd, `${tag} HD 节点 97 错位`);
      if (isFast || isMulti) {
        assert.equal(g["213"], undefined, `${tag} 不得含 FaceDetailer`);
      } else {
        assert.equal(g["213"]?.class_type, "FaceDetailer", `${tag} 缺少 FaceDetailer`);
        assert.equal(Number(g["213"]?.inputs.denoise), spec.faceDetailerDenoise, `${tag} FaceDetailer denoise`);
        assert.ok(Number(g["213"]?.inputs.denoise) <= 0.38, `${tag} FaceDetailer denoise 超 0.38`);
      }
      if (isMulti) {
        assert.equal(g["12"]?.class_type, "SaveImage", `${tag} RS Stage 1 预览节点`);
        assert.equal(g["38"]?.class_type, "SaveImage", `${tag} RS 成图节点`);
        assert.equal(g["11"]?.class_type, "RSMultiCharacterSampler", `${tag} RS 采样节点`);
        assert.equal(g["301"]?.class_type, "RSMultiCharacterPrompt", `${tag} RS 提示节点`);
        assert.equal(g["302"]?.class_type, "RSMultiCharacterLoRA", `${tag} RS LoRA 节点`);
        for (let i = 1; i <= 10; i++) assert.equal(g["302"]?.inputs[`character${i}_lora`], "None", `${tag} 302 0-LoRA 基线`);
      }

      // AnimaFirstBlockCache：fast 档均衡参数；single 标准档仅 3.8B 合并版挂高画质档（同 anima3.8b 契约）
      const expectCache = isFast || (file === "single" && spec.cacheOnSingle);
      assert.equal(g["902"] !== undefined, expectCache, `${tag} AnimaFirstBlockCache 档位错位`);
      if (g["902"]) {
        assert.deepEqual(g["902"]?.inputs.model, ["901", 0]);
        const expected = isFast ? FAST_PROFILE : SINGLE_HQ_PROFILE;
        for (const [k, v] of Object.entries(expected)) assert.equal(g["902"]?.inputs[k], v, `${tag} 902.${k}`);
      }

      // 负向基线：跨档位逐字一致且不含 mature female / older female 拐杖
      const negNodes = file === "single-fast"
        ? [String(g["5"]?.inputs.text)]
        : isMulti
          ? [String(g["11"]?.inputs.negative_prompt), String(g["26"]?.inputs.text)]
          : [String(g["8"]?.inputs.text), String(g["26"]?.inputs.text)];
      for (const n of negNodes) negatives.add(n);
    }
    assert.deepEqual([...negatives], [CLEAN_NEGATIVE], `${spec.id} 负向基线漂移`);
    for (const banned of ["mature female", "older female", "elderly female", "old, early"]) {
      assert.ok(![...negatives].some((n) => n.includes(banned)), `${spec.id} 负向不得含老化拐杖：${banned}`);
    }
  }
});

test("v30e25 模板契约纯函数：篡改关键节点 / 底模名 / 非 fast 档混入 902 即抛 contract mismatch", () => {
  const bundleOf = (id: string) => {
    const loaded = Object.fromEntries(SIX_FILES.map((f) => [f, loadJson(id, f)])) as Record<SixFile, Graph>;
    return {
      singleFast: loaded["single-fast"],
      single: loaded["single"],
      singleHd: loaded["single-hd"],
      multiFast: loaded["multi-fast"],
      multi: loaded["multi"],
      multiHd: loaded["multi-hd"],
    };
  };
  const bundle38 = bundleOf("anima3.8b-v30e25");
  const bundle2b = bundleOf("anima2b-v30e25");
  assert.doesNotThrow(() => validateAnima38bV30e25Templates(bundle38));
  assert.doesNotThrow(() => validateAnima2bV30e25Templates(bundle2b));

  for (const [validate, bundle] of [
    [validateAnima38bV30e25Templates, bundle38],
    [validateAnima2bV30e25Templates, bundle2b],
  ] as const) {
    const badNode = structuredClone(bundle);
    badNode.multiFast["301"].class_type = "RSMultiCharacterLoRA";
    assert.throws(() => validate(badNode), /contract mismatch/);
    const badUnet = structuredClone(bundle);
    badUnet.singleHd["1"].inputs.unet_name = "DeltaMix 3.8B V8.safetensors";
    assert.throws(() => validate(badUnet), /contract mismatch: unet/);
    const multiWithCache = structuredClone(bundle);
    multiWithCache.multi["902"] = structuredClone(multiWithCache.multiFast["902"]);
    assert.throws(() => validate(multiWithCache), /contract mismatch/);
    assert.throws(() => validate(bundle, "Other.safetensors"), /contract mismatch: unet/);
  }

  const singleWithCache = structuredClone(bundle2b);
  singleWithCache.single["902"] = structuredClone(singleWithCache.multiFast["902"]);
  assert.throws(() => validateAnima2bV30e25Templates(singleWithCache), /contract mismatch/);
});

test("v30e25 加速红线纯函数：绕过 PatchSageAttention / FP8 / 篡改 902 参数 / 残留 AuraFlow 均抛错", () => {
  const built38 = anima38bV30e25Backend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 1248, height: 1664, hd: false }).graph;
  const built2b = anima2bV30e25Backend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false }).graph;
  for (const [validate, base] of [
    [validateAnima38bV30e25AccelInvariants, built38],
    [validateAnima2bV30e25AccelInvariants, built2b],
  ] as const) {
    assert.doesNotThrow(() => validate(base));
    const bypass = structuredClone(base);
    bypass["7"].inputs.model = ["1", 0];
    assert.throws(() => validate(bypass), /bypasses PatchSageAttention/);
    const fp8 = structuredClone(base);
    fp8["1"].inputs.weight_dtype = "fp8_e4m3fn";
    assert.throws(() => validate(fp8), /weight_dtype must be default/);
    const tampered = structuredClone(base);
    tampered["902"].inputs.residual_diff_threshold = 0.2;
    assert.throws(() => validate(tampered), /params locked/);
    const aura = structuredClone(base);
    aura["98"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: ["902", 0], shift: 3.5 } };
    assert.throws(() => validate(aura), /ModelSamplingAuraFlow must be removed/);
    const missingSage = structuredClone(base);
    delete missingSage["901"];
    assert.throws(() => validate(missingSage), /PatchSageAttention/);
  }
  // 2B 合并版明确禁 HaDeS（3.8B 合并版沿用 101，不在此列）
  const hades = structuredClone(built2b);
  hades["101"] = { class_type: "HaDeSAnimaAttentionGuidance", inputs: { model: ["902", 0] } };
  assert.throws(() => validateAnima2bV30e25AccelInvariants(hades), /HaDeSAnimaAttentionGuidance must be removed/);
});

test("v30e25 单人 / 快速 / 高清构建：专属底模、正向质量后缀、FaceDetailer 仅 single、HD 仅 -hd、LoRA 挂载方式", () => {
  const ROLE = { inject: "claude_girl, orange hair", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 1.0 } };
  const STYLE = { file: "HSR Anima.safetensors", weight: 0.7 };

  // ---- anima3.8b-v30e25（52 层扩展架构：LoRA 走 28→52 remap）----
  const [w38, h38] = ANIMA38B_V30E25_RATIO_SIZES["3:4"];
  const single38 = anima38bV30e25Backend.buildGraph({ mode: "single", fast: false, prompt: "beach, white bikini", width: w38, height: h38, hd: false, role: ROLE, style: STYLE });
  assert.equal(single38.graph["1"]?.inputs.unet_name, "Anima-3.8B-v1.1-v30e25.safetensors");
  assert.equal(single38.graph["11"]?.inputs.sampler_name, "er_sde");
  assert.equal(single38.graph["11"]?.inputs.scheduler, "normal");
  assert.equal(single38.graph["11"]?.inputs.cfg, 4.0);
  assert.equal(single38.graph["213"]?.class_type, "FaceDetailer");
  assert.equal(single38.graph["95"], undefined);
  assert.equal(single38.graph["88"]?.class_type, "AnimaLoRARemapTagLoader", "画风 LoRA 走 remap");
  assert.equal(single38.graph["4"]?.class_type, "AnimaLoRARemapTagLoader", "角色 LoRA 走 remap");
  // anima3.8b 结构：LoRA 链 902→88(style)→4(role)，Stage 1 经 HaDeS 101，Stage 2a / FaceDetailer 直取 LoRA 链尾
  assert.deepEqual(single38.graph["4"]?.inputs.model, ["88", 0]);
  assert.equal(single38.graph["4"]?.inputs.auto_remap, true);
  assert.equal(single38.graph["4"]?.inputs.extend_strength, 0.5);
  assert.deepEqual(single38.graph["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(single38.graph["11"]?.inputs.model, ["101", 0]);
  assert.deepEqual(single38.graph["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(single38.graph["213"]?.inputs.model, ["4", 0]);
  assert.equal(single38.graph["902"]?.inputs.residual_diff_threshold, SINGLE_HQ_PROFILE.residual_diff_threshold);
  assert.equal(String(single38.graph["8"]?.inputs.text), CLEAN_NEGATIVE);
  assert.ok(!String(single38.graph["7"]?.inputs.text).includes("{{PROMPT}}"));
  assert.ok(!String(single38.graph["7"]?.inputs.text).includes("mature female"));
  assert.doesNotThrow(() => validateAnima38bV30e25AccelInvariants(single38.graph));

  const hd38 = anima38bV30e25Backend.buildGraph({ mode: "single", fast: false, prompt: "beach", width: w38, height: h38, hd: true });
  assert.equal(hd38.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(hd38.graph["38"]?.inputs.images, ["97", 0]);
  assert.equal(hd38.graph["902"], undefined);
  assert.equal(hd38.graph["213"]?.class_type, "FaceDetailer");
  assert.deepEqual(hd38.stageMap?.detail, ["213", "96"]);

  const fast38 = anima38bV30e25Backend.buildGraph({ mode: "fast", fast: true, prompt: "beach", width: w38, height: h38, hd: false });
  assert.equal(fast38.outputNode, "9");
  assert.equal(fast38.outputType, "temp");
  assert.equal(fast38.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.equal(fast38.graph["902"]?.inputs.residual_diff_threshold, FAST_PROFILE.residual_diff_threshold);
  assert.equal(fast38.graph["213"], undefined);
  assert.equal(fast38.graph["95"], undefined);
  assert.equal(String(fast38.graph["5"]?.inputs.text), CLEAN_NEGATIVE);
  assert.doesNotThrow(() => validateAnima38bV30e25AccelInvariants(fast38.graph));

  // ---- anima2b-v30e25（28 层原生架构：LoRA 走原生 LoraLoader）----
  const [w2b, h2b] = ANIMA2B_V30E25_RATIO_SIZES["3:4"];
  const single2b = anima2bV30e25Backend.buildGraph({ mode: "single", fast: false, prompt: "beach, white bikini", width: w2b, height: h2b, hd: false, role: ROLE, style: STYLE });
  assert.equal(single2b.graph["1"]?.inputs.unet_name, "Anima-Aesthetic-v1.1-v30e25.safetensors");
  assert.equal(single2b.graph["11"]?.inputs.sampler_name, "er_sde");
  assert.equal(single2b.graph["11"]?.inputs.scheduler, "normal");
  assert.equal(single2b.graph["11"]?.inputs.cfg, 4.0);
  assert.equal(
    String(single2b.graph["7"]?.inputs.text),
    "1girl, solo, beach, white bikini, claude_girl, orange hair, masterpiece, best quality, amazing quality, absurdres, highres",
  );
  assert.equal(String(single2b.graph["8"]?.inputs.text), CLEAN_NEGATIVE);
  assert.equal(single2b.graph["902"], undefined, "2B 合并版 single 标准档不挂 AnimaFirstBlockCache");
  assert.equal(single2b.graph["101"], undefined, "2B 合并版无 HaDeS");
  assert.equal(single2b.graph["98"], undefined);
  assert.equal(single2b.graph["99"], undefined);
  assert.equal(single2b.graph["88"]?.class_type, "LoraLoader", "画风 LoRA 走原生 LoraLoader");
  assert.equal(single2b.graph["4"]?.class_type, "LoraLoader", "角色 LoRA 走原生 LoraLoader");
  assert.deepEqual(single2b.graph["4"]?.inputs, {
    model: ["88", 0], clip: ["88", 1], lora_name: ROLE.lora.file, strength_model: 1.0, strength_clip: 1.0,
  });
  assert.deepEqual(single2b.graph["11"]?.inputs.model, ["4", 0]);
  assert.equal(single2b.graph["213"]?.class_type, "FaceDetailer");
  assert.equal(Number(single2b.graph["213"]?.inputs.denoise), 0.34);
  assert.doesNotThrow(() => validateAnima2bV30e25AccelInvariants(single2b.graph));

  const hd2b = anima2bV30e25Backend.buildGraph({ mode: "single", fast: false, prompt: "beach", width: w2b, height: h2b, hd: true });
  assert.equal(hd2b.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(hd2b.graph["38"]?.inputs.images, ["97", 0]);
  assert.equal(hd2b.graph["902"], undefined);
  assert.deepEqual(hd2b.stageMap?.detail, ["213", "96"]);

  const fast2b = anima2bV30e25Backend.buildGraph({ mode: "fast", fast: true, prompt: "beach", width: w2b, height: h2b, hd: false });
  assert.equal(fast2b.outputNode, "9");
  assert.equal(fast2b.outputType, "temp");
  assert.equal(fast2b.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.deepEqual(fast2b.graph["902"]?.inputs, { model: ["901", 0], ...FAST_PROFILE });
  assert.equal(fast2b.graph["213"], undefined);
  assert.equal(String(fast2b.graph["5"]?.inputs.text), CLEAN_NEGATIVE);
  assert.doesNotThrow(() => validateAnima2bV30e25AccelInvariants(fast2b.graph));
});

test("v30e25 双人 RS 构建：分角色 LoRA 直挂 302、同文件共享 LoRA 按架构选择挂载器、无 FaceDetailer、Stage 2a 0.12", () => {
  const parts = [
    { text: "crimson eyes", role: { inject: "deepseek_girl", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } },
    { text: "amber eyes", role: { inject: "glm_girl", lora: { file: "aigrilsV1.0.safetensors", weight: 1.05 } } },
  ];
  const distinct = [
    { text: "crimson eyes", role: { inject: "deepseek_girl", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } },
    { text: "amber eyes", role: { inject: "glm_girl", lora: { file: "bigrilsV2.0.safetensors", weight: 0.9 } } },
  ];
  const twoParts = [{ text: "left girl" }, { text: "right girl" }];
  for (const spec of SPECS) {
    const [w, h] = spec.backend.ratioSizes["4:3"];
    const base = { mode: "multi" as const, fast: false, hd: false, prompt: "2girls, standing", width: w, height: h };

    // 分角色不同 LoRA：302 直接挂文件与强度，不额外生成共享 LoRA 节点（28 层原生无需 remap，52 层 remap 后端共用 RS 节点契约）
    const gDistinct = spec.backend.buildGraph({ ...base, layout: "left_right", parts: distinct }).graph;
    assert.equal(gDistinct["302"]?.class_type, "RSMultiCharacterLoRA");
    assert.equal(gDistinct["302"]?.inputs.character1_lora, "aigrilsV1.0.safetensors");
    assert.equal(gDistinct["302"]?.inputs.character1_lora_strength, 0.8);
    assert.equal(gDistinct["302"]?.inputs.character2_lora, "bigrilsV2.0.safetensors");
    assert.equal(gDistinct["302"]?.inputs.character2_lora_strength, 0.9);
    assert.equal(gDistinct["302"]?.inputs.character3_lora, "None");
    assert.equal(gDistinct["4"], undefined, "分角色 LoRA 不得额外生成共享 LoRA 节点");
    // Stage 1 RS 采样器直连未挂 901/902 的基础模型（RS 侧 validate_model_patches 拒跑 attention patch）
    assert.deepEqual(gDistinct["11"]?.inputs.model, ["1", 0]);
    assert.deepEqual(gDistinct["27"]?.inputs.model, ["901", 0]);
    assert.equal(gDistinct["11"]?.inputs.sampler_name, "er_sde");
    assert.equal(gDistinct["11"]?.inputs.scheduler, "normal");
    assert.equal(gDistinct["11"]?.inputs.cfg, 4.0);
    assert.equal(gDistinct["27"]?.inputs.sampler_name, "er_sde");
    assert.equal(gDistinct["27"]?.inputs.scheduler, "normal");
    assert.equal(gDistinct["27"]?.inputs.cfg, 4.0);
    assert.equal(gDistinct["27"]?.inputs.denoise, 0.12, `${spec.id} 双人 Stage 2a 低幅轻精修`);
    assert.equal(gDistinct["213"], undefined, `${spec.id} 双人不启用 FaceDetailer`);
    assert.equal(gDistinct["95"], undefined);
    assert.equal(gDistinct["902"], undefined);
    assert.equal(gDistinct["301"]?.inputs.character1, "deepseek_girl, crimson eyes");
    assert.equal(gDistinct["301"]?.inputs.character2, "glm_girl, amber eyes");
    assert.deepEqual(findBrokenLinks(gDistinct), []);

    // 同文件共享 LoRA：3.8B 合并版走 remap（28→52），2B 合并版走原生 LoraLoader；共享权重封顶 1.0
    const gSame = spec.backend.buildGraph({ ...base, layout: "left_right", parts }).graph;
    assert.equal(gSame["4"]?.class_type, spec.sharedLoraClass, `${spec.id} 共享 LoRA 挂载器`);
    if (spec.sharedLoraClass === "LoraLoader") {
      assert.equal(gSame["4"]?.inputs.lora_name, "aigrilsV1.0.safetensors");
      assert.equal(gSame["4"]?.inputs.strength_model, 1.0, "同文件共享权重 = min(max(各角色权重), 1)");
      assert.equal(gSame["4"]?.inputs.strength_clip, 1.0);
    } else {
      assert.equal(gSame["4"]?.inputs.text, "<lora:aigrilsV1.0.safetensors:1>");
      assert.equal(gSame["4"]?.inputs.auto_remap, true, "52 层扩展架构共享 LoRA 走 28→52 自动映射");
      assert.equal(gSame["4"]?.inputs.extend_strength, 0.5);
    }
    assert.deepEqual(gSame["4"]?.inputs.model, ["1", 0], "共享 LoRA 吃未挂 901/902 的基础模型");
    assert.deepEqual(gSame["901"]?.inputs.model, ["4", 0], "Stage 2 经 901 同时吃到共享 LoRA + SageAttention");
    assert.deepEqual(gSame["11"]?.inputs.model, ["4", 0]);
    assert.deepEqual(gSame["27"]?.inputs.model, ["901", 0]);

    // 反例：把 901 接进 RS 采样器上游一律拒跑
    const validateAccel = spec.id === "anima3.8b-v30e25" ? validateAnima38bV30e25AccelInvariants : validateAnima2bV30e25AccelInvariants;
    const rsBad = structuredClone(gDistinct);
    rsBad["11"]!.inputs.model = ["901", 0];
    assert.throws(() => validateAccel(rsBad), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
    const rsSharedBad = structuredClone(gSame);
    rsSharedBad["4"]!.inputs.model = ["901", 0];
    assert.throws(() => validateAccel(rsSharedBad), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
    assert.deepEqual(gSame["11"]?.inputs.clip, ["4", 1]);
    assert.deepEqual(gSame["25"]?.inputs.clip, ["4", 1]);
    assert.deepEqual(gSame["26"]?.inputs.clip, ["4", 1]);
    for (let i = 1; i <= 10; i++) assert.equal(gSame["302"]?.inputs[`character${i}_lora`], "None");
    assert.equal(gSame["303"]?.inputs.character1_x, 0.33);
    assert.equal(gSame["303"]?.inputs.character2_x, 0.67);
    assert.equal(gSame["304"]?.inputs.preset, "delay6");
    assert.deepEqual(findBrokenLinks(gSame), []);

    // fast / hd 档位：fast 挂 902 均衡档且 deadline 收紧；hd 追加 95–97 纯像素超分
    const fast = spec.backend.buildGraph({ ...base, fast: true, parts: twoParts });
    assert.equal(fast.graph["902"]?.class_type, "AnimaFirstBlockCache");
    assert.equal(fast.graph["902"]?.inputs.residual_diff_threshold, FAST_PROFILE.residual_diff_threshold);
    assert.equal(fast.graph["27"]?.inputs.steps, 8);
    assert.equal(fast.graph["95"], undefined);
    assert.equal(fast.deadline, 600_000);
    assert.equal(fast.workingVariant, "draw_fast");
    assert.deepEqual(fast.stageMap, { sketch: ["12", "22"] });
    const hd = spec.backend.buildGraph({ ...base, hd: true, parts: twoParts });
    assert.equal(hd.graph["902"], undefined);
    assert.equal(hd.graph["96"]?.class_type, "ImageUpscaleWithModel");
    assert.deepEqual(hd.graph["38"]?.inputs.images, ["97", 0]);
    assert.equal(hd.graph["27"]?.inputs.steps, 14);
    assert.deepEqual(hd.stageMap, { sketch: ["12", "22"], refine: ["22", "27"], detail: ["96"] });
    const standard = spec.backend.buildGraph({ ...base, parts: twoParts });
    assert.equal(standard.graph["902"], undefined);
    assert.equal(standard.deadline, 1_500_000);
    assert.equal(standard.workingVariant, "draw_interaction");
    assert.deepEqual(standard.stageMap, { sketch: ["12", "22"], refine: ["22", "27"] });
  }
});

test("v30e25 比例表：全 16 倍数（RS 画布约束），2B 沿用 ~1.1MP、3.8B 沿用 ~1.9MP + 动态 Stage 2a 倍率，非 16 倍数画布被 RS 管线拒绝", () => {
  for (const sizes of [ANIMA38B_V30E25_RATIO_SIZES, ANIMA2B_V30E25_RATIO_SIZES]) {
    for (const [w, h] of Object.values(sizes)) {
      assert.equal(w % 16, 0);
      assert.equal(h % 16, 0);
    }
    assert.equal(sizes["3:4"][0] * 4, sizes["3:4"][1] * 3);
    assert.ok(Math.abs(sizes["9:19.5"][0] / sizes["9:19.5"][1] - 9 / 19.5) < 0.002);
  }
  assert.deepEqual(ANIMA38B_V30E25_RATIO_SIZES["3:4"], [1200, 1600]);
  assert.deepEqual(ANIMA2B_V30E25_RATIO_SIZES["3:4"], [912, 1216]);
  for (const [ratio, expectedScaleBy] of [["3:4", 0.35], ["9:16", 0.325], ["9:19.5", 0.3]] as const) {
    const [w, h] = ANIMA38B_V30E25_RATIO_SIZES[ratio];
    const single = anima38bV30e25Backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, solo", width: w, height: h, seed: 42 }).graph;
    const multi = anima38bV30e25Backend.buildGraph({ mode: "multi", fast: false, hd: false, prompt: "2girls", width: w, height: h, seed: 42, parts: [{ text: "a" }, { text: "b" }] }).graph;
    assert.equal(single["23"]?.inputs.scale_by, expectedScaleBy, `v30e25 single ${ratio}`);
    assert.equal(multi["23"]?.inputs.scale_by, expectedScaleBy, `v30e25 multi ${ratio}`);
    const stage2aScale = expectedScaleBy * 4;
    const refinedW = Math.round(w * stage2aScale);
    const refinedH = Math.round(h * stage2aScale);
    assert.ok(Math.max(refinedW, refinedH) <= 2500, `v30e25 ${ratio} Stage 2a exceeds 2500`);
    assert.equal(single["211"]?.inputs.max_value, Math.round(refinedW * refinedH * 0.04 * 4), `v30e25 ${ratio} FaceDetailer max_value`);
  }
  assert.throws(
    () => anima2bV30e25Backend.buildGraph({ mode: "multi", fast: false, hd: false, prompt: "2girls", width: 913, height: 912, parts: [{ text: "a" }, { text: "b" }] }),
    /invalid interaction canvas/,
  );
  assert.throws(
    () => anima38bV30e25Backend.buildGraph({ mode: "multi", fast: false, hd: false, prompt: "2girls", width: 1201, height: 1600, parts: [{ text: "a" }, { text: "b" }] }),
    /invalid interaction canvas/,
  );
});
