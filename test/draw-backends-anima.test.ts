/** Anima 独立管线后端测试（anima3.8b / anima2.9b / anima2b / anima2b-v30 / anima3.8b-v30e25 / anima2b-v30e25 及 2.9B 族专属后端 miaomiao / nova / hooch / nova-reorange，另含 glossline-3.8b 启动自检）。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execGraph } from "../src/tools/draw/engine.ts";
import { anima38bBackend, FBCACHE_PROFILES, validateAnima38bAccelInvariants } from "../src/tools/draw/backends/anima3.8b/index.ts";
import { anima29bBackend } from "../src/tools/draw/backends/anima2.9b/index.ts";
import { anima2bBackend, validateAnima2bAccelInvariants } from "../src/tools/draw/backends/anima2b/index.ts";
import {
  anima2bV30Backend,
  validateAnima2bV30AccelInvariants,
  validateAnima2bV30SingleStage,
} from "../src/tools/draw/backends/anima2b-v30/index.ts";
import { anima38bV30e25Backend, validateAnima38bV30e25AccelInvariants } from "../src/tools/draw/backends/anima3.8b-v30e25/index.ts";
import { anima2bV30e25Backend, validateAnima2bV30e25AccelInvariants } from "../src/tools/draw/backends/anima2b-v30e25/index.ts";
import { miaomiao29bBackend } from "../src/tools/draw/backends/miaomiao-2.9b/index.ts";
import { nova29bBackend } from "../src/tools/draw/backends/nova-2.9b/index.ts";
import { hooch29bBackend } from "../src/tools/draw/backends/hooch-2.9b/index.ts";
import { glossline38bBackend } from "../src/tools/draw/backends/glossline-3.8b/index.ts";
import { novaReorange29bBackend } from "../src/tools/draw/backends/nova-reorange-2.9b/index.ts";
import { anima38bQ35Backend } from "../src/tools/draw/backends/anima3.8b-q35/index.ts";
import { DRAW_BACKENDS, validateAllDrawBackends } from "../src/tools/draw/backends/registry.ts";

const ROLE = {
  inject: "claude_girl, orange hair",
  lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 1.0 },
};

const STYLE = { file: "HSR Anima.safetensors", weight: 0.7 };

test("anima3.8b 默认使用 DeltaMix 3.8B V8，支持四模式 modelFile 覆盖且不污染模板", () => {
  assert.equal(anima38bBackend.defaultModelFile, "DeltaMix 3.8B V8.safetensors");
  const baseSingle = anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false });
  assert.equal(baseSingle.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V8.safetensors");

  const overrideFast = anima38bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false, modelFile: "custom38.safetensors" });
  assert.equal(overrideFast.graph["1"]?.inputs.unet_name, "custom38.safetensors");

  const overrideRef = anima38bBackend.buildGraph({
    mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: false,
    refInputName: "yugang-ref-11111111-2222-3333-4444-555555555555.png",
    modelFile: "custom38_ref.safetensors",
  });
  assert.equal(overrideRef.graph["1"]?.inputs.unet_name, "custom38_ref.safetensors");

  const fastMulti = anima38bBackend.buildGraph({
    mode: "multi", fast: true, prompt: "holding hands", width: 1024, height: 768, hd: false,
    parts: [{ text: "left" }, { text: "right" }],
  });
  assert.equal(fastMulti.workingVariant, "draw_fast");
  assert.deepEqual(fastMulti.stageMap, { sketch: ["12", "22"] });
  assert.equal(fastMulti.graph["199"], undefined);
  assert.deepEqual(fastMulti.graph["38"]?.inputs.images, ["28", 0]);

  const overrideMulti = anima38bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "holding hands", width: 1024, height: 768, hd: false,
    parts: [{ text: "left" }, { text: "right" }],
    modelFile: "custom38_multi.safetensors",
  });
  assert.equal(overrideMulti.graph["1"]?.inputs.unet_name, "custom38_multi.safetensors");

  const overrideMultiTwoLora = anima38bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "holding hands", width: 1024, height: 768, hd: false,
    parts: [
      { text: "left", role: ROLE },
      { text: "right", role: { inject: "aigirls", lora: { file: "aigirls.safetensors", weight: 0.9 } } },
    ],
    modelFile: "custom38_multi_2lora.safetensors",
  });
  assert.equal(overrideMultiTwoLora.graph["1"]?.inputs.unet_name, "custom38_multi_2lora.safetensors");

  const overrideMultiSameLora = anima38bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "holding hands", width: 1024, height: 768, hd: false,
    parts: [
      { text: "left", role: ROLE },
      { text: "right", role: ROLE },
    ],
    modelFile: "custom38_multi_samelora.safetensors",
  });
  assert.equal(overrideMultiSameLora.graph["1"]?.inputs.unet_name, "custom38_multi_samelora.safetensors");

  // 后续不传 modelFile 仍回到默认，模板未被污染
  const afterSingle = anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false });
  assert.equal(afterSingle.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V8.safetensors");
});

test("anima2.9b 默认 2.9V8、可切 MiaoMiao 且仍使用 AnimaLoRARemapTagLoader", () => {
  assert.equal(anima29bBackend.id, "anima2.9b");
  assert.equal(anima29bBackend.loraFamily, "anima");
  assert.equal(anima29bBackend.defaultModelFile, "2.9V8.safetensors");
  assert.equal(anima29bBackend.capabilities.modes.multi, true);
  assert.equal(anima29bBackend.capabilities.placement, true);

  const gMiao = anima29bBackend.buildGraph({
    mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false,
    modelFile: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors",
    role: ROLE,
    style: STYLE,
  });
  assert.equal(gMiao.graph["1"]?.inputs.unet_name, "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors");
  assert.equal(gMiao.graph["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gMiao.graph["93"]?.class_type, "AnimaLoRARemapTagLoader");

  const gDefault = anima29bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, role: ROLE });
  assert.equal(gDefault.graph["1"]?.inputs.unet_name, "2.9V8.safetensors");
  assert.equal(gDefault.graph["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.ok(Number(gDefault.graph["27"]?.inputs.denoise) <= 0.4);
  assert.ok(Number(gDefault.graph["199"]?.inputs.denoise) <= 0.28);

  const gMultiSame = anima29bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false,
    parts: [
      { text: "smiling", role: ROLE },
      { text: "waving", role: { inject: "other", lora: ROLE.lora } },
    ],
  });
  assert.equal(gMultiSame.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(gMultiSame.graph["4"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal(gMultiSame.graph["302"]?.inputs.character1_lora, "None");

  const gMultiTwo = anima29bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false,
    parts: [
      { text: "smiling", role: ROLE },
      { text: "waving", role: { inject: "aigirls", lora: { file: "aigirls.safetensors", weight: 0.95 } } },
    ],
  });
  assert.equal(gMultiTwo.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(gMultiTwo.graph["4"], undefined);
  assert.equal(gMultiTwo.graph["302"]?.inputs.character1_lora, ROLE.lora.file);
  assert.equal(gMultiTwo.graph["302"]?.inputs.character1_lora_strength, 0.9);
  assert.equal(gMultiTwo.graph["302"]?.inputs.character2_lora, "aigirls.safetensors");
  assert.equal(gMultiTwo.graph["302"]?.inputs.character2_lora_strength, 0.9);
});

test("anima2b 使用原生 LoraLoader 且禁用 multi（防 RSMultiCharacterLoRA 不可控）", () => {
  assert.equal(anima2bBackend.id, "anima2b");
  assert.equal(anima2bBackend.loraFamily, "anima");
  assert.equal(anima2bBackend.defaultModelFile, "oneObsessionAnima_v40.safetensors");
  assert.deepEqual(anima2bBackend.capabilities.modes, { single: true, fast: true, ref: true, multi: false });
  assert.equal(anima2bBackend.capabilities.framing, false);
  assert.equal(anima2bBackend.capabilities.spacing, false);
  assert.equal(anima2bBackend.capabilities.layout, false);
  assert.equal(anima2bBackend.capabilities.placement, false);

  const gFast = anima2bBackend.buildGraph({
    mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false,
    role: ROLE,
    style: STYLE,
  });
  assert.equal(gFast.graph["1"]?.inputs.unet_name, "oneObsessionAnima_v40.safetensors");
  assert.equal(gFast.graph["88"]?.class_type, "LoraLoader");
  assert.equal(gFast.graph["88"]?.inputs.lora_name, STYLE.file);
  assert.equal(gFast.graph["88"]?.inputs.strength_model, STYLE.weight);
  assert.equal(gFast.graph["88"]?.inputs.strength_clip, STYLE.weight);
  assert.equal(gFast.graph["93"]?.class_type, "LoraLoader");
  assert.equal(gFast.graph["93"]?.inputs.lora_name, ROLE.lora.file);
  assert.ok(Number(gFast.graph["72"]?.inputs.denoise) <= 0.4);

  const gSingle = anima2bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, role: ROLE });
  assert.equal(gSingle.graph["1"]?.inputs.unet_name, "oneObsessionAnima_v40.safetensors");
  assert.equal(gSingle.graph["4"]?.class_type, "LoraLoader");
  assert.equal(gSingle.graph["4"]?.inputs.lora_name, ROLE.lora.file);
  // 无 shift / 无 HaDeS 占位节点：Stage 1 / Stage 2a / FaceDetailer 直连「加速 + LoRA」链尾（LoraLoader 挂在 PatchSageAttention 之后）
  assert.equal(gSingle.graph["98"], undefined);
  assert.equal(gSingle.graph["99"], undefined);
  assert.equal(gSingle.graph["101"], undefined, "作者 v4.0 例图未挂 HaDeS，构图时删除占位节点 101");
  assert.ok(!Object.values(gSingle.graph).some((n) => n.class_type === "HaDeSAnimaAttentionGuidance"));
  assert.deepEqual(gSingle.graph["4"]?.inputs.model, ["901", 0]);
  assert.deepEqual(gSingle.graph["11"]?.inputs.model, ["4", 0], "Stage 1 直连 LoRA 链尾");
  assert.deepEqual(gSingle.graph["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSingle.graph["213"]?.inputs.model, ["4", 0]);
  assert.ok(Number(gSingle.graph["27"]?.inputs.denoise) <= 0.4);
  assert.ok(Number(gSingle.graph["213"]?.inputs.denoise) <= 0.38);
  // 作者 v4.0 实测：Stage 1 er_sde / simple / cfg 4.0（single 含 hd 提到 32 步，与 fast 25 步拉开梯度）；Stage 2a er_sde / simple / 25 / cfg 4.0 / denoise 0.38
  assert.equal(gSingle.graph["11"]?.inputs.sampler_name, "er_sde");
  assert.equal(gSingle.graph["11"]?.inputs.scheduler, "simple");
  assert.equal(gSingle.graph["11"]?.inputs.steps, 32);
  assert.equal(gSingle.graph["11"]?.inputs.cfg, 4.0);
  assert.equal(gSingle.graph["27"]?.inputs.sampler_name, "er_sde");
  assert.equal(gSingle.graph["27"]?.inputs.scheduler, "simple");
  assert.equal(gSingle.graph["27"]?.inputs.steps, 25);
  assert.equal(gSingle.graph["27"]?.inputs.cfg, 4.0);
  assert.equal(gSingle.graph["27"]?.inputs.denoise, 0.38);
  assert.equal(gSingle.graph["23"]?.inputs.scale_by, 0.375, "Hires upscale 1.5");
  // 已去除 Stage 2b 二阶 1.96× 扩散精修
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(gSingle.graph[id], undefined);
  assert.deepEqual(gSingle.graph["38"]?.inputs.images, ["213", 0]);
  assert.deepEqual(gSingle.graph["213"]?.inputs.image, ["28", 0]);

  assert.throws(
    () => anima2bBackend.buildGraph({ mode: "multi", fast: false, prompt: "hi", width: 1024, height: 768, hd: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode/,
  );
});

test("anima2b 对齐作者 v4.0 实测例图参数：Stage 1 er_sde/simple/cfg 4.0（single 含 hd 32 步、fast / ref 25 步），Stage 2a Hires 1.5× er_sde/simple/25/cfg 4.0/denoise 0.38，无 Stage 2b、无 shift、无 HaDeS；HD 纯像素 1.5×（累计 2.25×）；FaceDetailer 阈值按 1.5× 对齐", () => {
  const refInputName = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";
  const base = { prompt: "smile", width: 912, height: 1216, hd: false } as const;
  const shiftNodes = (g: Record<string, { class_type: string }>): string[] =>
    Object.entries(g).filter(([, n]) => n.class_type === "ModelSamplingAuraFlow").map(([id]) => id);
  const hadesNodes = (g: Record<string, { class_type: string }>): string[] =>
    Object.entries(g).filter(([, n]) => n.class_type === "HaDeSAnimaAttentionGuidance").map(([id]) => id);
  const ksamplerIds = (g: Record<string, { class_type: string }>): string[] =>
    Object.entries(g).filter(([, n]) => n.class_type === "KSampler").map(([id]) => id).sort();
  const stage1 = (node: Record<string, unknown> | undefined, label: string, steps: number) => {
    assert.equal(node?.sampler_name, "er_sde", `${label} Stage 1 sampler`);
    assert.equal(node?.scheduler, "simple", `${label} Stage 1 scheduler（作者 9 张例图 8 张 ER SDE / Simple）`);
    assert.equal(node?.steps, steps, `${label} Stage 1 steps`);
    assert.equal(node?.cfg, 4.0, `${label} Stage 1 cfg`);
  };
  const stage2a = (node: Record<string, unknown> | undefined, label: string) => {
    assert.equal(node?.sampler_name, "er_sde", `${label} Stage 2a sampler`);
    assert.equal(node?.scheduler, "simple", `${label} Stage 2a scheduler`);
    assert.equal(node?.steps, 25, `${label} Stage 2a Hires steps`);
    assert.equal(node?.cfg, 4.0, `${label} Stage 2a Hires CFG`);
    assert.equal(node?.denoise, 0.38, `${label} Stage 2a denoise（作者 0.5 按红线压到 0.38）`);
    assert.ok(Number(node?.denoise) <= 0.4, `${label} Stage 2a denoise 红线`);
  };

  // single：作者 Stage 1 / Stage 2a，无 Stage 2b，FaceDetailer 接 Stage 2a 1.5× 解码图
  const single = anima2bBackend.buildGraph({ ...base, mode: "single", fast: false, seed: 7 });
  assert.deepEqual(shiftNodes(single.graph), []);
  assert.deepEqual(hadesNodes(single.graph), []);
  assert.equal(single.graph["101"], undefined);
  stage1(single.graph["11"]?.inputs, "single", 32);
  stage2a(single.graph["27"]?.inputs, "single");
  assert.deepEqual(single.graph["11"]?.inputs.model, ["901", 0], "Stage 1 直连加速链尾（无 HaDeS）");
  assert.equal(single.graph["23"]?.inputs.scale_by, 0.375, "Hires upscale 1.5：4x-AnimeSharp × 0.375");
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(single.graph[id], undefined, `single 不应含 Stage 2b 节点 ${id}`);
  assert.equal(single.graph["213"]?.class_type, "FaceDetailer");
  assert.equal(single.graph["213"]?.inputs.sampler_name, "er_sde");
  assert.equal(single.graph["213"]?.inputs.scheduler, "simple");
  assert.ok(Number(single.graph["213"]?.inputs.denoise) <= 0.38);
  assert.deepEqual(single.graph["213"]?.inputs.image, ["28", 0]);
  assert.deepEqual(single.graph["38"]?.inputs.images, ["213", 0]);
  // 远景小脸面积阈值按 Stage 2a 累计 1.5× 对齐（不再用 1.96 / 1.4）
  assert.equal(
    single.graph["211"]?.inputs.max_value,
    Math.round(Math.round(912 * 1.5) * Math.round(1216 * 1.5) * 0.04 * 4),
  );
  assert.deepEqual(single.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213"] });
  for (const id of Object.values(single.stageMap ?? {}).flat()) assert.ok(single.graph[id!], `single stageMap 引用了不存在的节点 ${id}`);

  // single HD：扩散止步 Stage 2a，FaceDetailer 之后叠加纯像素 4x-AnimeSharp × 0.375（净 1.5×，累计 2.25×）
  const singleHd = anima2bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: true, seed: 7 });
  assert.deepEqual(shiftNodes(singleHd.graph), []);
  assert.deepEqual(hadesNodes(singleHd.graph), []);
  stage1(singleHd.graph["11"]?.inputs, "singleHd", 32);
  stage2a(singleHd.graph["27"]?.inputs, "singleHd");
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(singleHd.graph[id], undefined);
  assert.equal(singleHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.deepEqual(singleHd.graph["95"]?.inputs, { model_name: "4x-AnimeSharp.safetensors" });
  assert.equal(singleHd.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(singleHd.graph["96"]?.inputs.upscale_model, ["95", 0]);
  assert.deepEqual(singleHd.graph["96"]?.inputs.image, ["213", 0]);
  assert.deepEqual(singleHd.graph["97"]?.inputs, { image: ["96", 0], upscale_method: "lanczos", scale_by: 0.375 });
  assert.equal(4 * Number(singleHd.graph["97"]?.inputs.scale_by), 1.5);
  assert.deepEqual(singleHd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(ksamplerIds(singleHd.graph), ksamplerIds(single.graph), "HD 0 扩散：KSampler 集合与正常模式一致");
  assert.deepEqual(singleHd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });
  for (const id of ["95", "96", "97"]) assert.equal(single.graph[id], undefined, "非 HD 不含像素超分节点");

  // fast：Stage 1 保持作者 25 步（与 single 32 步拉开梯度）+ Stage 2a 25 步 1.5×，不缩倍率，忽略 hd，无 FaceDetailer
  const fast = anima2bBackend.buildGraph({ ...base, mode: "fast", fast: true, hd: true, seed: 7 });
  assert.deepEqual(shiftNodes(fast.graph), []);
  assert.deepEqual(hadesNodes(fast.graph), []);
  stage1(fast.graph["7"]?.inputs, "fast", 25);
  stage2a(fast.graph["72"]?.inputs, "fast");
  assert.deepEqual(fast.graph["7"]?.inputs.model, ["902", 0], "fast Stage 1 直连 AnimaFirstBlockCache 链尾");
  assert.equal(fast.graph["92"]?.inputs.scale_by, 0.375);
  for (const id of ["196", "197", "198", "199", "200", "95", "96", "97", "210", "211", "212", "213"]) {
    assert.equal(fast.graph[id], undefined, `fast 不应含节点 ${id}`);
  }
  assert.deepEqual(fast.graph["9"]?.inputs.images, ["73", 0]);
  assert.equal(fast.graph["6"]?.inputs.width, 912);
  assert.equal(fast.graph["6"]?.inputs.height, 1216);
  assert.equal(fast.stageMap, undefined);

  // ref：refStrength 默认 0.45，初采样保持作者 25 步，无 shift / 无 HaDeS / 无 FaceDetailer
  const ref = anima2bBackend.buildGraph({ ...base, mode: "ref", fast: false, refInputName, seed: 7 });
  assert.deepEqual(shiftNodes(ref.graph), []);
  assert.deepEqual(hadesNodes(ref.graph), []);
  stage1(ref.graph["7"]?.inputs, "ref", 25);
  stage2a(ref.graph["72"]?.inputs, "ref");
  assert.equal(ref.graph["7"]?.inputs.steps, 25);
  assert.equal(ref.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(ref.graph["6"], undefined);
  assert.deepEqual(ref.graph["7"]?.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["92"]?.inputs.scale_by, 0.375);
  for (const id of ["196", "197", "198", "199", "200", "210", "211", "212", "213"]) assert.equal(ref.graph[id], undefined);
  assert.deepEqual(ref.graph["9"]?.inputs.images, ["73", 0]);
  assert.deepEqual(ref.stageMap, { sketch: ["43", "91"], refine: ["91", "72"] });
  for (const id of Object.values(ref.stageMap ?? {}).flat()) assert.ok(ref.graph[id!], `ref stageMap 引用了不存在的节点 ${id}`);
  // ref HD：像素超分接在 Stage 2a 解码图之后
  const refHd = anima2bBackend.buildGraph({ ...base, mode: "ref", fast: false, hd: true, refInputName, seed: 7 });
  assert.deepEqual(refHd.graph["96"]?.inputs.image, ["73", 0]);
  assert.deepEqual(refHd.graph["9"]?.inputs.images, ["97", 0]);
  assert.deepEqual(refHd.stageMap, { sketch: ["43", "91"], refine: ["91", "72"], detail: ["96"] });
  assert.deepEqual(ksamplerIds(refHd.graph), ksamplerIds(ref.graph));

  // 全图无断链
  for (const [label, built] of Object.entries({ single, singleHd, fast, ref, refHd })) {
    for (const [id, node] of Object.entries(built.graph)) {
      for (const [key, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string") assert.ok(built.graph[value[0]], `${label} 节点 ${id}.${key} 断链 → ${value[0]}`);
      }
    }
  }
});

test("anima2b 推理加速：全模式 PatchSageAttention(sage) 紧随 UNETLoader 且 BF16；AnimaFirstBlockCache 仅 fast（含 ref+fast）挂接且参数锁定；无 ModelSamplingAuraFlow / HaDeS；篡改被纯函数自检拒绝", () => {
  const FAST_PROFILE = { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 } as const;
  const refInputName = `yugang-ref-${"b".repeat(36)}.png`;
  const base = { prompt: "1girl, solo, smile", width: 912, height: 1216, hd: false } as const;
  const role = { inject: "claude_girl, orange hair", lora: { file: "claude_girl.safetensors", weight: 1.0 } };
  const style = { file: "HSR Anima.safetensors", weight: 0.7 };
  const noCache = [
    anima2bBackend.buildGraph({ ...base, mode: "single", fast: false }),
    anima2bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: true, role, style }),
    anima2bBackend.buildGraph({ ...base, mode: "ref", fast: false, refInputName }),
    anima2bBackend.buildGraph({ ...base, mode: "ref", fast: false, refInputName, hd: true, role, style }),
  ];
  const fastCases = [
    anima2bBackend.buildGraph({ ...base, mode: "fast", fast: true }),
    anima2bBackend.buildGraph({ ...base, mode: "fast", fast: true, hd: true, role, style }),
    anima2bBackend.buildGraph({ ...base, mode: "ref", fast: true, refInputName }),
  ];
  for (const built of [...noCache, ...fastCases]) {
    assert.deepEqual(built.graph["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
    assert.equal(built.graph["1"]?.inputs.weight_dtype, "default", "BF16 无损，严禁 FP8");
    assert.equal(built.graph["1"]?.class_type, "UNETLoader");
    assert.ok(!Object.values(built.graph).some((n) => n.class_type === "ModelSamplingAuraFlow"), "产物图不得残留 ModelSamplingAuraFlow");
    assert.ok(!Object.values(built.graph).some((n) => n.class_type === "HaDeSAnimaAttentionGuidance"), "产物图不得残留 HaDeS（作者 v4.0 未挂）");
    assert.equal(built.graph["101"], undefined, "占位节点 101 构图时删除");
    assert.doesNotThrow(() => validateAnima2bAccelInvariants(built.graph));
  }
  for (const built of noCache) assert.equal(built.graph["902"], undefined, "single / hd / 非 fast ref 不挂 AnimaFirstBlockCache");
  for (const built of fastCases) {
    assert.deepEqual(built.graph["902"], { class_type: "AnimaFirstBlockCache", inputs: { model: ["901", 0], ...FAST_PROFILE } }, "fast 挂 fast 均衡档");
  }
  // LoRA 链起点：无缓存档接 PatchSageAttention，fast 接 AnimaFirstBlockCache；Stage 1 / Stage 2a / FaceDetailer 直取 LoRA 链尾（无 HaDeS）
  const singlePlain = noCache[0]!.graph;
  assert.deepEqual(singlePlain["11"]?.inputs.model, ["901", 0], "Stage 1 直连加速链尾");
  assert.deepEqual(singlePlain["27"]?.inputs.model, ["901", 0]);
  assert.deepEqual(singlePlain["213"]?.inputs.model, ["901", 0]);
  const singleLora = noCache[1]!.graph;
  assert.deepEqual(singleLora["88"]?.inputs.model, ["901", 0], "style LoraLoader 接 PatchSageAttention");
  assert.deepEqual(singleLora["4"]?.inputs.model, ["88", 0]);
  assert.deepEqual(singleLora["11"]?.inputs.model, ["4", 0], "Stage 1 直连 LoRA 链尾");
  assert.deepEqual(singleLora["27"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleLora["213"]?.inputs.model, ["4", 0]);
  const refLora = noCache[3]!.graph;
  assert.deepEqual(refLora["88"]?.inputs.model, ["901", 0]);
  assert.deepEqual(refLora["93"]?.inputs.model, ["88", 0]);
  assert.deepEqual(refLora["7"]?.inputs.model, ["93", 0], "ref Stage 1 直连 LoRA 链尾");
  assert.deepEqual(refLora["72"]?.inputs.model, ["93", 0]);
  const fastLora = fastCases[1]!.graph;
  assert.deepEqual(fastLora["88"]?.inputs.model, ["902", 0], "fast style LoraLoader 接 AnimaFirstBlockCache");
  assert.deepEqual(fastLora["93"]?.inputs.model, ["88", 0]);
  assert.deepEqual(fastLora["7"]?.inputs.model, ["93", 0]);
  assert.deepEqual(fastLora["72"]?.inputs.model, ["93", 0]);
  const refFast = fastCases[2]!.graph;
  assert.deepEqual(refFast["7"]?.inputs.model, ["902", 0]);
  assert.deepEqual(refFast["72"]?.inputs.model, ["902", 0]);

  // 篡改必须被纯函数契约自检拒绝
  const bypass = structuredClone(singlePlain);
  bypass["11"]!.inputs.model = ["1", 0];
  assert.throws(() => validateAnima2bAccelInvariants(bypass), /bypasses PatchSageAttention/);
  const fp8 = structuredClone(singlePlain);
  fp8["1"]!.inputs.weight_dtype = "fp8_e4m3fn";
  assert.throws(() => validateAnima2bAccelInvariants(fp8), /weight_dtype must be default/);
  const missingSage = structuredClone(singlePlain);
  delete missingSage["901"];
  assert.throws(() => validateAnima2bAccelInvariants(missingSage), /PatchSageAttention/);
  const shiftBack = structuredClone(singlePlain);
  shiftBack["98"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: ["901", 0], shift: 6 } };
  assert.throws(() => validateAnima2bAccelInvariants(shiftBack), /ModelSamplingAuraFlow must be removed/);
  const hadesBack = structuredClone(singlePlain);
  hadesBack["101"] = { class_type: "HaDeSAnimaAttentionGuidance", inputs: { model: ["901", 0], guidance_preset: "Custom", nag_scale: 3.0, nag_alpha: 0.35, nag_tau: 2.5, start_percent: 0.0, end_percent: 0.65, only_anima: true } };
  assert.throws(() => validateAnima2bAccelInvariants(hadesBack), /HaDeSAnimaAttentionGuidance must be removed/);
  const wrongThreshold = structuredClone(fastCases[0]!.graph);
  wrongThreshold["902"]!.inputs.residual_diff_threshold = 0.35;
  assert.throws(() => validateAnima2bAccelInvariants(wrongThreshold), /params locked/);
  const wrongSkips = structuredClone(fastCases[0]!.graph);
  wrongSkips["902"]!.inputs.max_consecutive_skips = 1;
  assert.throws(() => validateAnima2bAccelInvariants(wrongSkips), /params locked/);
  const detached = structuredClone(fastCases[0]!.graph);
  detached["902"]!.inputs.model = ["1", 0];
  assert.throws(() => validateAnima2bAccelInvariants(detached), /must follow PatchSageAttention|bypasses PatchSageAttention/);
  const nonFastCache = structuredClone(singlePlain);
  nonFastCache["902"] = { class_type: "AnimaFirstBlockCache", inputs: { model: ["901", 0], ...FAST_PROFILE } };
  // 纯函数只校验参数锁定；「仅 fast 可挂」由 validateStartup 的按模式自检覆盖
  assert.doesNotThrow(() => validateAnima2bAccelInvariants(nonFastCache));
  assert.doesNotThrow(() => anima2bBackend.validateStartup());
});

test("anima3.8b 四模式全无 ModelSamplingAuraFlow（直连 LoRA 链 + dpmpp_2m/sgm_uniform）且无断链；anima2b 同样无 shift（原生 3.0），anima2.9b 独立管线仍保留 shift=6 / 3.5", () => {
  const hasBrokenLinks = (g: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string[] => {
    const broken: string[] = [];
    for (const [id, node] of Object.entries(g)) {
      for (const [key, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
    return broken;
  };
  const shiftNodes = (g: Record<string, { class_type: string }>): string[] =>
    Object.entries(g).filter(([, n]) => n.class_type === "ModelSamplingAuraFlow").map(([id]) => id);

  const role = { inject: "claude_girl", lora: { file: "claude.safetensors", weight: 1 } };
  const refInputName = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";
  const cases = {
    single: anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, seed: 1, role }),
    fast: anima38bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false, seed: 1, role }),
    ref: anima38bBackend.buildGraph({ mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, seed: 1, refInputName, role }),
    multi: anima38bBackend.buildGraph({
      mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false, seed: 1,
      parts: [{ text: "reading", role }, { text: "tea", role: { inject: "aigirls", lora: { file: "aigirls.safetensors", weight: 1 } } }],
    }),
    // V8 HD：扩散止步于 Stage 2a（Stage 2a / FaceDetailer 直连角色 LoRA 输出，无 shift），之后仅净 1.5× 纯像素超分
    singleHd: anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: true, seed: 1, role }),
    multiHd: anima38bBackend.buildGraph({
      mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: true, seed: 1,
      parts: [{ text: "reading", role }, { text: "tea", role: { inject: "aigirls", lora: { file: "aigirls.safetensors", weight: 1 } } }],
    }),
  } as const;
  for (const [mode, built] of Object.entries(cases)) {
    assert.deepEqual(shiftNodes(built.graph), [], `anima3.8b ${mode} 走作者无 shift 方案（原生 3.0），不应含 98/99`);
    for (const [id, node] of Object.entries(built.graph)) {
      if (node.class_type === "KSampler" || node.class_type === "RSMultiCharacterSampler" || node.class_type === "FaceDetailer") {
        assert.equal(node.inputs.sampler_name, "dpmpp_2m", `anima3.8b ${mode} 节点 ${id} 采样器`);
        assert.equal(node.inputs.scheduler, "sgm_uniform", `anima3.8b ${mode} 节点 ${id} 调度器`);
      }
    }
    assert.deepEqual(hasBrokenLinks(built.graph), [], `anima3.8b ${mode} 存在断链`);
    for (const id of built.stageMap ? Object.values(built.stageMap).flat() : built.stageNodes ?? []) assert.ok(built.graph[id!], `stageMap 引用了不存在的节点 ${id}`);
    for (const id of ["196", "197", "198", "199", "200"]) assert.equal(built.graph[id], undefined, `anima3.8b ${mode} 任何模式都不应含 Stage 2b 二次扩散节点 ${id}`);
    const hdPixel = mode.endsWith("Hd");
    for (const id of ["95", "96", "97"]) assert.equal(Boolean(built.graph[id]), hdPixel, `anima3.8b ${mode} 像素超分节点 ${id} 仅 HD 存在`);
  }
  // single：HaDeS / pass / FaceDetailer 直连角色 LoRA 输出；正常与 HD 均无 Stage 2b（Stage 2a 对齐 NL2：20 步 / cfg 3.0 / denoise 0.32）
  assert.equal(cases.single.graph["98"], undefined);
  assert.equal(cases.single.graph["99"], undefined);
  assert.deepEqual(cases.single.graph["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(cases.single.graph["11"]?.inputs.model, ["101", 0]);
  assert.deepEqual(cases.single.graph["27"]?.inputs.model, ["4", 0]);
  assert.equal(cases.single.graph["199"], undefined);
  assert.deepEqual(cases.single.graph["213"]?.inputs.model, ["4", 0]);
  assert.equal(cases.single.graph["213"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.single.graph["213"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.single.graph["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.single.graph["11"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.single.graph["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.single.graph["27"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.single.graph["11"]?.inputs.steps, 40);
  assert.equal(cases.single.graph["11"]?.inputs.cfg, 4.5);
  assert.equal(cases.single.graph["10"]?.inputs.width, 912);
  assert.equal(cases.single.graph["10"]?.inputs.height, 1216);
  assert.equal(cases.single.graph["27"]?.inputs.steps, 20);
  assert.equal(cases.single.graph["27"]?.inputs.cfg, 3.0);
  assert.equal(cases.single.graph["27"]?.inputs.denoise, 0.32);
  assert.equal(cases.singleHd.graph["199"], undefined);
  // HD：FaceDetailer 仍接 Stage 2a 解码图，之后接 95/96/97 净 1.5× 像素超分（0 扩散）
  assert.deepEqual(cases.singleHd.graph["213"]?.inputs.image, ["28", 0]);
  assert.deepEqual(cases.single.graph["213"]?.inputs.image, ["28", 0]);
  assert.equal(cases.singleHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.deepEqual(cases.singleHd.graph["96"]?.inputs.image, ["213", 0]);
  assert.equal(cases.singleHd.graph["97"]?.inputs.scale_by, 0.375);
  assert.deepEqual(cases.singleHd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(cases.singleHd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });
  const samplerIds = (g: Record<string, { class_type: string }>) => Object.entries(g).filter(([, n]) => n.class_type === "KSampler").map(([id]) => id).sort();
  assert.deepEqual(samplerIds(cases.singleHd.graph), samplerIds(cases.single.graph), "HD 0 扩散：KSampler 集合与正常模式一致");
  for (const id of ["95", "96", "97"]) assert.equal(cases.single.graph[id], undefined);
  // fast：完整 NL2 参数（40+20 步 / denoise 0.32 / 无 shift + dpmpp_2m/sgm_uniform），无修脸，基础分辨率等比压到 FAST_TARGET_PIXELS（864×1152 ≈ 1.00 MP，16 对齐）；ref：denoise=0.45 / steps=38 不变
  assert.equal(cases.fast.graph["98"], undefined);
  assert.equal(cases.fast.graph["99"], undefined);
  assert.deepEqual(cases.fast.graph["101"]?.inputs.model, ["93", 0]);
  assert.deepEqual(cases.fast.graph["72"]?.inputs.model, ["93", 0]);
  assert.equal(cases.fast.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.fast.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.fast.graph["72"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.fast.graph["72"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.fast.graph["7"]?.inputs.steps, 30, "fast 初采样降到 30 步（single / hd / 非 fast ref 保持 40）");
  assert.equal(cases.fast.graph["7"]?.inputs.cfg, 4.5);
  assert.deepEqual(cases.fast.graph["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(cases.fast.graph["72"]?.inputs.steps, 20);
  assert.equal(cases.fast.graph["72"]?.inputs.cfg, 3.0);
  assert.equal(cases.fast.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(cases.fast.graph["92"]?.inputs.scale_by, 0.35);
  // 912×1216（~1.11 MP）超过 FAST_TARGET_PIXELS（864×1152 ≈ 1.00 MP）：等比压到 864×1152
  assert.equal(cases.fast.graph["6"]?.inputs.width, 864);
  assert.equal(cases.fast.graph["6"]?.inputs.height, 1152);
  // 3:4 档位 1248×1664（~2.08 MP）等比压到 864×1152
  const fastRatio = anima38bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 1248, height: 1664, hd: false });
  assert.equal(fastRatio.graph["6"]?.inputs.width, 864);
  assert.equal(fastRatio.graph["6"]?.inputs.height, 1152);
  assert.deepEqual(cases.ref.graph["101"]?.inputs.model, ["93", 0]);
  assert.deepEqual(cases.ref.graph["72"]?.inputs.model, ["93", 0]);
  assert.equal(cases.ref.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(cases.ref.graph["7"]?.inputs.steps, 38);
  assert.equal(cases.ref.graph["7"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.ref.graph["7"]?.inputs.scheduler, "sgm_uniform");
  assert.equal(cases.ref.graph["72"]?.inputs.steps, 20);
  assert.equal(cases.ref.graph["72"]?.inputs.denoise, 0.32);
  // multi（RS 区域管线）：不同角色 LoRA 挂在 RS 节点上；RS 采样器直连未挂 901/902 的 UNETLoader（RS 侧 validate_model_patches 拒跑 attention patch），Stage 2a 才取 PatchSageAttention 输出；无 shift 节点；HD 仅净 1.5× 像素超分
  assert.equal(cases.multi.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(cases.multi.graph["98"], undefined);
  assert.equal(cases.multi.graph["99"], undefined);
  assert.deepEqual(cases.multi.graph["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(cases.multi.graph["27"]?.inputs.model, ["901", 0]);
  assert.equal(cases.multi.graph["11"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.multi.graph["27"]?.inputs.sampler_name, "dpmpp_2m");
  assert.equal(cases.multi.graph["199"], undefined);
  assert.deepEqual(cases.multi.graph["38"]?.inputs.images, ["28", 0]);
  assert.equal(cases.multiHd.graph["199"], undefined);
  assert.deepEqual(cases.multiHd.graph["96"]?.inputs.image, ["28", 0]);
  assert.deepEqual(cases.multiHd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(cases.multiHd.stageMap, { sketch: ["12", "22"], refine: ["22", "27"], detail: ["96"] });
  assert.deepEqual(samplerIds(cases.multiHd.graph), samplerIds(cases.multi.graph), "HD 0 扩散：KSampler 集合与正常模式一致");
  assert.equal(cases.multi.graph["11"]?.inputs.width, 1216);
  assert.equal(cases.multi.graph["11"]?.inputs.height, 912);
  assert.equal(cases.multi.graph["11"]?.inputs.cfg, 4.5);

  // 2.9b 独立管线保留模板 98/99，shift=6 / 3.5 原样（anima2b 已回归原生 shift=3.0，见下一条用例）
  for (const backend of [anima29bBackend]) {
    const single = backend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, role: ROLE });
    assert.deepEqual(shiftNodes(single.graph), ["98", "99"], `${backend.id} single 应保留 98/99`);
    assert.equal(single.graph["98"]?.inputs.shift, 6);
    assert.equal(single.graph["99"]?.inputs.shift, 3.5);
    assert.deepEqual(single.graph["101"]?.inputs.model, ["98", 0]);
    assert.deepEqual(single.graph["27"]?.inputs.model, ["99", 0]);
    assert.deepEqual(single.graph["199"]?.inputs.model, ["99", 0]);
    assert.deepEqual(hasBrokenLinks(single.graph), []);
    const fast = backend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false, role: ROLE });
    assert.deepEqual(shiftNodes(fast.graph), ["98", "99"], `${backend.id} fast 应保留 98/99`);
    assert.equal(fast.graph["98"]?.inputs.shift, 6);
    assert.equal(fast.graph["99"]?.inputs.shift, 3.5);
    assert.deepEqual(fast.graph["72"]?.inputs.model, ["99", 0]);
    assert.deepEqual(hasBrokenLinks(fast.graph), []);
  }
  const multi29 = anima29bBackend.buildGraph({
    mode: "multi", fast: false, prompt: "cafe", width: 1216, height: 912, hd: false,
    parts: [{ text: "a" }, { text: "b" }],
  });
  assert.deepEqual(shiftNodes(multi29.graph), ["98", "99"]);
  assert.equal(multi29.graph["98"]?.inputs.shift, 6);
  assert.equal(multi29.graph["99"]?.inputs.shift, 3.5);
  assert.deepEqual(multi29.graph["11"]?.inputs.model, ["98", 0]);
  assert.deepEqual(multi29.graph["27"]?.inputs.model, ["99", 0]);
  assert.deepEqual(multi29.graph["199"]?.inputs.model, ["99", 0]);
  assert.deepEqual(hasBrokenLinks(multi29.graph), []);
  const ref29 = anima29bBackend.buildGraph({
    mode: "ref", fast: false, prompt: "smile", width: 912, height: 1216, hd: false, refInputName, role: ROLE,
  });
  assert.equal(ref29.graph["98"]?.inputs.shift, 3.5);
  assert.deepEqual(hasBrokenLinks(ref29.graph), []);
  // 模板本身的启动校验仍覆盖 98/99
  anima38bBackend.validateStartup();
});

test("全部 14 个后端均通过 validateStartup（各自目录模板契约 + 专属底模名），且 execGraph 会拒绝缺失的覆盖 unet_name", async () => {
  validateAllDrawBackends();
  anima38bBackend.validateStartup();
  anima29bBackend.validateStartup();
  anima2bBackend.validateStartup();
  anima2bV30Backend.validateStartup();
  anima38bV30e25Backend.validateStartup();
  anima2bV30e25Backend.validateStartup();
  glossline38bBackend.validateStartup();
  novaReorange29bBackend.validateStartup();
  anima38bQ35Backend.validateStartup();

  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/queue") {
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === "/object_info/UNETLoader") {
      res.end(JSON.stringify({ UNETLoader: { input: { required: { unet_name: [["DeltaMix 3.8B V8.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/CLIPLoader") {
      res.end(JSON.stringify({ CLIPLoader: { input: { required: { clip_name: [["qwen_3_06b_base.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/VAELoader") {
      res.end(JSON.stringify({ VAELoader: { input: { required: { vae_name: [["qwen_image_vae.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/UpscaleModelLoader") {
      res.end(JSON.stringify({ UpscaleModelLoader: { input: { required: { model_name: [["4x-AnimeSharp.safetensors"], {}] } } } }));
      return;
    }
    if (req.url === "/object_info/UltralyticsDetectorProvider") {
      res.end(JSON.stringify({ UltralyticsDetectorProvider: { input: { required: { model_name: [[], {}] } } } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  try {
    let submitted = false;
    const built = anima29bBackend.buildGraph({ mode: "fast", fast: true, prompt: "smile", width: 912, height: 1216, hd: false });
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, built.graph, {
        deadline: 5000,
        outputNode: built.outputNode,
        outputType: built.outputType,
        onSubmitted: () => { submitted = true; },
      }),
      /ComfyUI model files missing:.*2\.9V8\.safetensors/,
    );
    assert.equal(submitted, false);

    // single 模式启用 UltralyticsDetectorProvider，缺失 face_yolov8m.pt 提交前即拒绝
    const builtSingle = anima38bBackend.buildGraph({ mode: "single", fast: false, prompt: "smile", width: 912, height: 1216, hd: false });
    await assert.rejects(
      () => execGraph(`http://127.0.0.1:${port}`, builtSingle.graph, {
        deadline: 5000,
        outputNode: builtSingle.outputNode,
        outputType: builtSingle.outputType,
        extraModelFileFields: anima38bBackend.extraModelFileFields,
        onSubmitted: () => { submitted = true; },
      }),
      /ComfyUI model files missing:.*face_yolov8m\.pt/,
    );
    assert.equal(submitted, false);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("2.9B 族专属后端 miaomiao / nova / hooch：各自默认底模、remap LoRA、single/fast/multi 保留 shift 98/99，初始出图与 anima2.9b 同构", () => {
  const hasBrokenLinks = (g: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string[] => {
    const broken: string[] = [];
    for (const [id, node] of Object.entries(g)) {
      for (const [key, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
    return broken;
  };
  const shiftNodes = (g: Record<string, { class_type: string }>): string[] =>
    Object.entries(g).filter(([, n]) => n.class_type === "ModelSamplingAuraFlow").map(([id]) => id);
  const mask = (g: Record<string, { inputs: Record<string, unknown> }>): Record<string, { class_type: string; inputs: Record<string, unknown> }> => {
    const out = structuredClone(g);
    for (const node of Object.values(out)) {
      for (const key of Object.keys(node.inputs)) if (key === "unet_name" || key === "seed") node.inputs[key] = "<x>";
    }
    return out;
  };
  const base = { fast: false, prompt: "smile", width: 912, height: 1216, hd: false, seed: 11, role: ROLE };
  const multiReq = { fast: false, prompt: "cafe", width: 1216, height: 912, hd: false, seed: 3, mode: "multi" as const, layout: "left_right" as const, parts: [{ text: "a", role: ROLE }, { text: "b" }] };
  const family = [
    [miaomiao29bBackend, "miaomiao-2.9b", "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors"],
    [nova29bBackend, "nova-2.9b", "NovaAnimeAMV70.safetensors"],
    [hooch29bBackend, "hooch-2.9b", "HoocH_Hentai_v20.safetensors"],
    [novaReorange29bBackend, "nova-reorange-2.9b", "NovaReOrangeAMV10.safetensors"],
  ] as const;
  for (const [backend, id, file] of family) {
    assert.equal(backend.id, id);
    assert.equal(backend.loraFamily, "anima");
    assert.equal(backend.defaultModelFile, file);
    assert.equal(DRAW_BACKENDS.get(id), backend, "注册表必须挂的是本目录实例");
    assert.deepEqual(backend.capabilities, anima29bBackend.capabilities);
    assert.deepEqual(backend.ratioSizes, anima29bBackend.ratioSizes);
    assert.notEqual(backend, anima29bBackend, "必须是独立后端实例");
    const single = backend.buildGraph({ ...base, mode: "single" });
    assert.equal(single.graph["1"]?.inputs.unet_name, file);
    assert.equal(single.graph["4"]?.class_type, "AnimaLoRARemapTagLoader");
    assert.deepEqual(shiftNodes(single.graph), ["98", "99"]);
    assert.equal(single.graph["98"]?.inputs.shift, 6);
    assert.equal(single.graph["99"]?.inputs.shift, 3.5);
    assert.deepEqual(single.graph["101"]?.inputs.model, ["98", 0]);
    assert.deepEqual(single.graph["27"]?.inputs.model, ["99", 0]);
    assert.deepEqual(single.graph["199"]?.inputs.model, ["99", 0]);
    assert.deepEqual(hasBrokenLinks(single.graph), []);
    // 初始参数沿用原 2.9B 行为：除底模名/随机种子外与 anima2.9b 同构（后续各自独立调优时可放宽）
    const ref29Single = anima29bBackend.buildGraph({ ...base, mode: "single" });
    assert.deepEqual(mask(single.graph), mask(ref29Single.graph), `${id} single`);
    const multi = backend.buildGraph(multiReq);
    assert.equal(multi.graph["1"]?.inputs.unet_name, file);
    assert.equal(multi.graph["4"], undefined, "双 LoRA 不挂共享节点");
    assert.equal(multi.graph["302"]?.inputs.character1_lora, ROLE.lora.file);
    assert.equal(multi.graph["301"]?.class_type, "RSMultiCharacterPrompt");
    assert.deepEqual(shiftNodes(multi.graph), ["98", "99"]);
    assert.deepEqual(multi.graph["11"]?.inputs.model, ["98", 0]);
    assert.deepEqual(multi.graph["27"]?.inputs.model, ["99", 0]);
    assert.deepEqual(multi.graph["199"]?.inputs.model, ["99", 0]);
    assert.deepEqual(hasBrokenLinks(multi.graph), []);
    assert.deepEqual(mask(multi.graph), mask(anima29bBackend.buildGraph(multiReq).graph), `${id} multi`);
    const ref = backend.buildGraph({ ...base, mode: "ref", refInputName: `yugang-ref-${"b".repeat(36)}.png` });
    assert.equal(ref.graph["98"]?.inputs.shift, 3.5, "ref 初采样 shift 3.5");
    assert.deepEqual(hasBrokenLinks(ref.graph), []);
  }
});

test("anima3.8b 推理加速：全模式 PatchSageAttention(sage) 紧随 UNETLoader；AnimaFirstBlockCache 分 fast 均衡档 / single 高画质档两套锁定参数，hd single / ref / multi 非 fast 不挂（含 RS 区域与姿态互动路径）", () => {
  const hasBrokenLinks = (g: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string[] => {
    const broken: string[] = [];
    for (const [id, node] of Object.entries(g)) {
      for (const [key, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
    return broken;
  };
  const FAST_PROFILE = { residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 } as const;
  const SINGLE_HQ_PROFILE = { residual_diff_threshold: 0.06, start_percent: 0.2, end_percent: 0.8, max_consecutive_skips: 1 } as const;
  assert.deepEqual(FBCACHE_PROFILES.fast, FAST_PROFILE, "fast 均衡档参数保持不变");
  assert.deepEqual(FBCACHE_PROFILES.single, SINGLE_HQ_PROFILE, "single 高画质档：更严阈值 / 更窄区间 / 最多连跳 1 步");
  const base = { prompt: "1girl, solo, smile", width: 1152, height: 1536, hd: false } as const;
  const refName = `yugang-ref-${"a".repeat(36)}.png`;
  const parts = [{ text: "left", role: ROLE }, { text: "right", role: ROLE }];
  // 不挂 AnimaFirstBlockCache：hd=true 的 single（hd 不动）、非 fast 的 ref / multi
  const noCache = [
    anima38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: true, role: ROLE, style: STYLE }),
    anima38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: true }),
    anima38bBackend.buildGraph({ ...base, mode: "ref", fast: false, refInputName: refName }),
    anima38bBackend.buildGraph({ ...base, mode: "multi", fast: false, parts }),
  ];
  // single 高画质档：single 且非 hd（无论有无 LoRA / style）
  const singleHq = [
    anima38bBackend.buildGraph({ ...base, mode: "single", fast: false }),
    anima38bBackend.buildGraph({ ...base, mode: "single", fast: false, role: ROLE, style: STYLE }),
  ];
  // fast 均衡档：所有 fast=true 的模式
  const fastCases = [
    anima38bBackend.buildGraph({ ...base, mode: "fast", fast: true }),
    anima38bBackend.buildGraph({ ...base, mode: "ref", fast: true, refInputName: refName }),
    anima38bBackend.buildGraph({ ...base, mode: "fast", fast: true, style: STYLE, role: ROLE }),
    anima38bBackend.buildGraph({ ...base, mode: "multi", fast: true, parts }),
  ];
  for (const built of [...noCache, ...singleHq, ...fastCases]) {
    assert.equal(built.graph["901"]?.class_type, "PatchSageAttention");
    assert.equal(built.graph["901"]?.inputs.backend, "sage");
    // 901 上游：普通图直取 UNETLoader；同 LoRA 多角色图取共享 LoRA 节点 "4"（LoRA 只加载一次）
    const sageSrc = built.graph["901"]?.inputs.model as unknown[];
    assert.ok(
      (sageSrc[0] === "1" || sageSrc[0] === "4") && sageSrc[1] === 0,
      `901 上游应为 UNETLoader 或共享 LoRA 节点，实际 ${JSON.stringify(sageSrc)}`,
    );
    assert.equal(built.graph["1"]?.inputs.weight_dtype, "default", "BF16 无损，严禁 FP8");
    assert.doesNotThrow(() => validateAnima38bAccelInvariants(built.graph));
    assert.deepEqual(hasBrokenLinks(built.graph), []);
  }
  for (const built of noCache) assert.equal(built.graph["902"], undefined, "hd single / 非 fast ref / multi 不挂 AnimaFirstBlockCache");
  for (const built of singleHq) {
    assert.deepEqual(built.graph["902"], { class_type: "AnimaFirstBlockCache", inputs: { model: ["901", 0], ...SINGLE_HQ_PROFILE } }, "single 非 hd 挂高画质档");
  }
  for (const built of fastCases) {
    assert.deepEqual(built.graph["902"], { class_type: "AnimaFirstBlockCache", inputs: { model: ["901", 0], ...FAST_PROFILE } }, "fast 挂均衡档");
  }
  // LoRA 链起点：无缓存档接 PatchSageAttention，fast / single 高画质档接 AnimaFirstBlockCache
  const singleHd = noCache[0]!.graph;
  assert.deepEqual(singleHd["88"]?.inputs.model, ["901", 0], "hd single style LoRA 接 PatchSageAttention（hd 不动）");
  assert.deepEqual(singleHd["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleHd["213"]?.inputs.model, ["4", 0], "FaceDetailer 走 LoRA 链尾（已含加速补丁）");
  const singleHqLora = singleHq[1]!.graph;
  assert.deepEqual(singleHqLora["88"]?.inputs.model, ["902", 0], "single 高画质档 style LoRA 接 AnimaFirstBlockCache");
  assert.deepEqual(singleHqLora["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(singleHqLora["213"]?.inputs.model, ["4", 0]);
  const singleHqPlain = singleHq[0]!.graph;
  assert.equal(singleHqPlain["4"], undefined);
  assert.deepEqual(singleHqPlain["101"]?.inputs.model, ["902", 0], "无 LoRA 时 HaDeS 直取 AnimaFirstBlockCache 链尾");
  assert.deepEqual(singleHqPlain["27"]?.inputs.model, ["902", 0]);
  assert.deepEqual(singleHqPlain["213"]?.inputs.model, ["902", 0], "FaceDetailer 取 AnimaFirstBlockCache 链尾");
  const fastLora = fastCases[2]!.graph;
  assert.deepEqual(fastLora["88"]?.inputs.model, ["902", 0], "fast style LoRA 接 AnimaFirstBlockCache");
  assert.deepEqual(fastLora["101"]?.inputs.model, ["93", 0]);
  // RS 区域管线：同文件 LoRA 共享节点 "4" 吃未挂 901/902 的基础模型再喂 RS 采样器；Stage 2a 经 901[→902] 吃到共享 LoRA + 加速
  const multiShared = noCache[3]!.graph;
  assert.deepEqual(multiShared["4"]?.inputs.model, ["1", 0]);
  assert.deepEqual(multiShared["11"]?.inputs.model, ["4", 0]);
  assert.deepEqual(multiShared["27"]?.inputs.model, ["901", 0]);
  assert.deepEqual(multiShared["901"]?.inputs.model, ["4", 0]);
  assert.equal(multiShared["902"], undefined, "multi 非 fast 不挂 AnimaFirstBlockCache");
  const multiFast = fastCases[3]!.graph;
  assert.deepEqual(multiFast["4"]?.inputs.model, ["1", 0], "fast 共享 LoRA 仍吃未挂 901/902 的基础模型");
  assert.deepEqual(multiFast["11"]?.inputs.model, ["4", 0]);
  assert.deepEqual(multiFast["27"]?.inputs.model, ["902", 0]);
  assert.deepEqual(multiFast["901"]?.inputs.model, ["4", 0]);
  assert.deepEqual(multiFast["902"]?.inputs.model, ["901", 0]);
  // 不同角色 LoRA：无共享节点，RS 采样器直取 UNETLoader，Stage 2a 直取加速链尾
  const multiSplit = anima38bBackend.buildGraph({
    ...base,
    mode: "multi",
    fast: false,
    parts: [{ text: "left", role: ROLE }, { text: "right", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } }],
  }).graph;
  assert.equal(multiSplit["4"], undefined);
  assert.deepEqual(multiSplit["11"]?.inputs.model, ["1", 0]);
  assert.deepEqual(multiSplit["27"]?.inputs.model, ["901", 0]);
  // 反例：把 901 / 902 接进 RS 采样器上游一律拒跑
  const rsSage = structuredClone(multiSplit);
  rsSage["11"]!.inputs.model = ["901", 0];
  assert.throws(() => validateAnima38bAccelInvariants(rsSage), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
  const rsCache = structuredClone(multiFast);
  rsCache["11"]!.inputs.model = ["902", 0];
  assert.throws(() => validateAnima38bAccelInvariants(rsCache), /RSMultiCharacterSampler upstream must not pass AnimaFirstBlockCache/);
  const rsSharedSage = structuredClone(multiShared);
  rsSharedSage["4"]!.inputs.model = ["901", 0];
  assert.throws(() => validateAnima38bAccelInvariants(rsSharedSage), /RSMultiCharacterSampler upstream must not pass PatchSageAttention/);
  // 篡改加速链必须被纯函数契约自检拒绝
  const plain = anima38bBackend.buildGraph({ ...base, mode: "single", fast: false }).graph;
  const bypass = structuredClone(plain);
  bypass["27"]!.inputs.model = ["1", 0];
  assert.throws(() => validateAnima38bAccelInvariants(bypass), /bypasses PatchSageAttention/);
  const fp8 = structuredClone(plain);
  fp8["1"]!.inputs.weight_dtype = "fp8_e4m3fn";
  assert.throws(() => validateAnima38bAccelInvariants(fp8), /weight_dtype must be default/);
  const wrongThreshold = structuredClone(fastCases[0]!.graph);
  wrongThreshold["902"]!.inputs.residual_diff_threshold = 0.35;
  assert.throws(() => validateAnima38bAccelInvariants(wrongThreshold), /params locked/);
  // 高画质档同样锁死：任一字段偏离（阈值 / 区间 / 连跳数）均被拒绝
  const hqTampered = structuredClone(singleHq[0]!.graph);
  hqTampered["902"]!.inputs.max_consecutive_skips = 2;
  assert.throws(() => validateAnima38bAccelInvariants(hqTampered), /params locked/);
  const hqFastSkips = structuredClone(singleHq[0]!.graph);
  hqFastSkips["902"]!.inputs.start_percent = 0.15;
  assert.throws(() => validateAnima38bAccelInvariants(hqFastSkips), /params locked/);
  const hqDetached = structuredClone(singleHq[0]!.graph);
  hqDetached["902"]!.inputs.model = ["1", 0];
  assert.throws(() => validateAnima38bAccelInvariants(hqDetached), /must follow PatchSageAttention|bypasses PatchSageAttention/);
  const missingSage = structuredClone(plain);
  delete missingSage["901"];
  assert.throws(() => validateAnima38bAccelInvariants(missingSage), /PatchSageAttention/);
});

test("anima2b-v30 独立管线：oneObsessionAnima_v30 无加速两阶段 Lanczos 1.2x + shift 3.5、禁 fast / hd / multi", () => {
  assert.equal(anima2bV30Backend.id, "anima2b-v30");
  assert.equal(anima2bV30Backend.defaultModelFile, "oneObsessionAnima_v30.safetensors");
  assert.deepEqual(anima2bV30Backend.capabilities.modes, { single: true, fast: false, ref: true, multi: false });
  assert.equal(anima2bV30Backend.capabilities.hd, false);
  assert.deepEqual(anima2bV30Backend.capabilities.styleModes, ["single", "ref"]);
  assert.equal(anima2bV30Backend.extraModelFileFields, undefined, "单阶段直出无 UltralyticsDetectorProvider");

  const single = anima2bV30Backend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "beach, white bikini",
    width: 1056,
    height: 1408,
    hd: false,
    seed: 7,
  });
  assert.equal(single.graph["1"]?.inputs.unet_name, "oneObsessionAnima_v30.safetensors");
  assert.equal(single.graph["901"], undefined);
  assert.equal(single.graph["902"], undefined);
  assert.deepEqual(single.graph["98"], { class_type: "ModelSamplingAuraFlow", inputs: { model: ["1", 0], shift: 3.5 } });
  assert.equal(single.graph["99"], undefined);
  assert.equal(single.graph["101"], undefined);
  // 单模板两阶段纯 Lanczos 无加速：无 901/902、无初始存图（12）、无 ESRGAN（21–22）、无 FaceDetailer（210–213）、无 HD（95–97）
  for (const id of ["901", "902", "12", "21", "22", "95", "96", "97", "210", "211", "212", "213"]) {
    assert.equal(single.graph[id], undefined, `单模板两阶段不得含节点 ${id}`);
  }
  assert.deepEqual(Object.keys(single.graph).sort(), ["1", "10", "11", "14", "2", "23", "24", "25", "26", "27", "28", "3", "38", "7", "8", "98"]);
  assert.equal(single.outputNode, "38");
  assert.equal(single.outputType, "output");
  assert.equal(single.workingVariant, "draw");
  assert.deepEqual(single.stageMap, { sketch: ["14", "23"], refine: ["23", "27"] });
  const pos = String(single.graph["7"]?.inputs.text);
  const neg = String(single.graph["8"]?.inputs.text);
  // 预置正负向（JSON 唯一事实源）：正向开头质量词 + (flat colors:0.5)；负向收束年代/油光/熟女
  const POS_PREFIX = "masterpiece, best quality, amazing quality, absurdres, highres, (flat colors:0.5)";
  const NEG_BASE = "low quality, worst quality, score_1, score_2, score_3, old, early, pubic hair, shiny skin, mature female";
  assert.equal(pos, `${POS_PREFIX}, 1girl, solo, beach, white bikini`);
  assert.equal(neg, NEG_BASE);
  assert.deepEqual(single.graph["11"]?.inputs, {
    model: ["98", 0],
    positive: ["7", 0],
    negative: ["8", 0],
    latent_image: ["10", 0],
    seed: 7,
    steps: 40,
    cfg: 4.5,
    sampler_name: "er_sde",
    scheduler: "beta",
    denoise: 1,
  });
  assert.deepEqual(single.graph["10"]?.inputs, { width: 1056, height: 1408, batch_size: 1 });
  assert.deepEqual(single.graph["23"]?.inputs, { image: ["14", 0], upscale_method: "lanczos", scale_by: 1.2 });
  assert.equal(single.graph["27"]?.inputs.steps, 8);
  assert.equal(single.graph["27"]?.inputs.cfg, 4.5);
  assert.equal(single.graph["27"]?.inputs.sampler_name, "er_sde");
  assert.equal(single.graph["27"]?.inputs.scheduler, "beta");
  assert.equal(single.graph["27"]?.inputs.denoise, 0.3);
  assert.equal(String(single.graph["25"]?.inputs.text), pos);
  assert.equal(String(single.graph["26"]?.inputs.text), neg);
  assert.deepEqual(single.graph["38"]?.inputs, { images: ["28", 0], filename_prefix: "interaction/single-haystack/final" });
  assert.doesNotThrow(() => validateAnima2bV30AccelInvariants(single.graph));
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(single.graph));

  // 画布：~1.43–1.49 MP 且全部 16 的倍数（单阶段直出，无放大精修）
  assert.deepEqual(Object.fromEntries(Object.entries(anima2bV30Backend.ratioSizes).map(([k, v]) => [k, [...v]])), {
    "1:1": [1216, 1216],
    "3:4": [1056, 1408],
    "4:3": [1408, 1056],
    "2:3": [992, 1488],
    "3:2": [1488, 992],
    "9:16": [896, 1600],
    "16:9": [1600, 896],
    "9:19.5": [816, 1760],
  });
  for (const [ratio, [w, h]] of Object.entries(anima2bV30Backend.ratioSizes)) {
    assert.equal(w % 16, 0, `${ratio} width must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height must be multiple of 16`);
    assert.ok(w * h >= 1_400_000 && w * h <= 1_500_000, `${ratio} ${w}x${h} 超出 ~1.45 MP 画布`);
  }

  // fast / hd / multi 没有对应管线，不做隐式降级，直接明确拒绝
  assert.throws(
    () => anima2bV30Backend.buildGraph({ mode: "fast", fast: true, prompt: "beach", width: 1056, height: 1408, hd: false }),
    /unsupported draw mode: fast/,
  );
  assert.throws(
    () => anima2bV30Backend.buildGraph({ mode: "single", fast: false, prompt: "beach", width: 1056, height: 1408, hd: true }),
    /unsupported draw option: hd/,
  );
  assert.throws(
    () => anima2bV30Backend.buildGraph({ mode: "multi", fast: false, prompt: "2girls", width: 1056, height: 1408, hd: false }),
    /unsupported draw mode: multi/,
  );

  // pos / neg 直通词：正向追加在正文之后，负向追加在底模负向词之后
  const passthrough = anima2bV30Backend.buildGraph({
    mode: "single", fast: false, prompt: "beach", width: 1056, height: 1408, hd: false, pos: "sunset", neg: "extra_bad",
  });
  assert.equal(String(passthrough.graph["7"]?.inputs.text), `${POS_PREFIX}, 1girl, solo, beach, sunset`);
  assert.equal(String(passthrough.graph["8"]?.inputs.text), `${NEG_BASE}, extra_bad`);

  // LoRA 链：style 88 → role 93（原生 LoraLoader），KSampler 与 7 / 8 CLIP 同时消费链尾
  const withLora = anima2bV30Backend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    width: 1216,
    height: 1216,
    hd: false,
    role: { inject: "elysia, pink hair", lora: { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.8 } },
    style: { file: "HSR Anima.safetensors", weight: 0.7 },
  });
  assert.equal(withLora.graph["88"]?.class_type, "LoraLoader", "画风 LoRA 走原生 LoraLoader");
  assert.deepEqual(withLora.graph["88"]?.inputs, { model: ["1", 0], clip: ["2", 0], lora_name: "HSR Anima.safetensors", strength_model: 0.7, strength_clip: 0.7 });
  assert.equal(withLora.graph["93"]?.class_type, "LoraLoader", "角色 LoRA 走原生 LoraLoader");
  assert.deepEqual(withLora.graph["93"]?.inputs, {
    model: ["88", 0], clip: ["88", 1], lora_name: "claude_girl_anima_lora_clean.safetensors", strength_model: 0.8, strength_clip: 0.8,
  });
  assert.deepEqual(withLora.graph["98"]?.inputs.model, ["93", 0]);
  assert.deepEqual(withLora.graph["11"]?.inputs.model, ["98", 0]);
  assert.deepEqual(withLora.graph["27"]?.inputs.model, ["98", 0]);
  assert.deepEqual(withLora.graph["7"]?.inputs.clip, ["93", 1]);
  assert.deepEqual(withLora.graph["8"]?.inputs.clip, ["93", 1]);
  assert.deepEqual(withLora.graph["25"]?.inputs.clip, ["93", 1]);
  assert.deepEqual(withLora.graph["26"]?.inputs.clip, ["93", 1]);
  assert.equal(String(withLora.graph["7"]?.inputs.text), `${POS_PREFIX}, 1girl, smile, elysia, pink hair`);
  assert.equal(String(withLora.graph["8"]?.inputs.text), neg);
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(withLora.graph));

  // ref：同源于 single.json，10 换成 19 LoadImage + 20 VAEEncode，denoise = refStrength ?? 0.45，输出 9 PreviewImage temp；不补 1girl, solo、无 902、无 FaceDetailer
  const refInputName = `yugang-ref-${"a".repeat(36)}.png`;
  const ref = anima2bV30Backend.buildGraph({
    mode: "ref", fast: false, prompt: "red dress", width: 1056, height: 1408, hd: false, refInputName, seed: 7,
  });
  assert.equal(ref.outputNode, "9");
  assert.equal(ref.outputType, "temp");
  assert.equal(ref.workingVariant, "draw");
  assert.equal(ref.graph["902"], undefined);
  assert.equal(ref.graph["213"], undefined);
  assert.equal(ref.graph["10"], undefined, "ref 不得保留空 latent");
  assert.equal(ref.graph["38"], undefined, "ref 不落盘最终图");
  assert.deepEqual(ref.graph["19"]?.inputs, { image: refInputName });
  assert.deepEqual(ref.graph["20"]?.inputs, { pixels: ["19", 0], vae: ["3", 0] });
  assert.deepEqual(ref.graph["9"]?.inputs, { images: ["28", 0] });
  assert.deepEqual(ref.graph["98"]?.inputs.model, ["1", 0]);
  assert.deepEqual(ref.graph["11"]?.inputs.model, ["98", 0]);
  assert.deepEqual(ref.graph["27"]?.inputs.model, ["98", 0]);
  assert.deepEqual(ref.graph["11"]?.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["11"]?.inputs.denoise, 0.45);
  assert.equal(String(ref.graph["7"]?.inputs.text), `${POS_PREFIX}, red dress`);
  assert.equal(String(ref.graph["8"]?.inputs.text), neg);
  assert.ok(!String(ref.graph["7"]?.inputs.text).includes("1girl, solo"), "ref 不得自动补全 1girl, solo");
  assert.ok(!String(ref.graph["7"]?.inputs.text).includes("{{PROMPT}}"));
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(ref.graph));
  const strongRef = anima2bV30Backend.buildGraph({
    mode: "ref", fast: false, prompt: "red dress", width: 1056, height: 1408, hd: false, refInputName, refStrength: 0.7,
  });
  assert.equal(strongRef.graph["11"]?.inputs.denoise, 0.7);
  assert.throws(
    () => anima2bV30Backend.buildGraph({ mode: "ref", fast: false, prompt: "red dress", width: 1056, height: 1408, hd: false, refInputName: "bad.png" }),
    /invalid draw input name/,
  );
});
