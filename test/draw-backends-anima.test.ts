/** Anima 独立管线后端测试（anima3.8b / anima2.9b / anima2b 及 2.9B 族专属后端 miaomiao / nova / hooch）。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execGraph } from "../src/tools/draw/engine.ts";
import { anima38bBackend, makeInteractionGraph, validateAnima38bAccelInvariants } from "../src/tools/draw/backends/anima3.8b/index.ts";
import { anima29bBackend } from "../src/tools/draw/backends/anima2.9b/index.ts";
import { anima2bBackend } from "../src/tools/draw/backends/anima2b/index.ts";
import { miaomiao29bBackend } from "../src/tools/draw/backends/miaomiao-2.9b/index.ts";
import { nova29bBackend } from "../src/tools/draw/backends/nova-2.9b/index.ts";
import { hooch29bBackend } from "../src/tools/draw/backends/hooch-2.9b/index.ts";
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
  assert.deepEqual(gSingle.graph["98"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSingle.graph["99"]?.inputs.model, ["4", 0]);
  assert.deepEqual(gSingle.graph["101"]?.inputs.model, ["98", 0]);
  assert.deepEqual(gSingle.graph["11"]?.inputs.model, ["101", 0]);
  assert.ok(Number(gSingle.graph["27"]?.inputs.denoise) <= 0.4);
  assert.ok(Number(gSingle.graph["199"]?.inputs.denoise) <= 0.28);

  assert.throws(
    () => anima2bBackend.buildGraph({ mode: "multi", fast: false, prompt: "hi", width: 1024, height: 768, hd: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode/,
  );
});

test("anima3.8b 四模式全无 ModelSamplingAuraFlow（直连 LoRA 链 + dpmpp_2m/sgm_uniform）且无断链；anima2.9b / anima2b 独立管线仍保留 shift=6 / 3.5", () => {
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
  assert.equal(cases.fast.graph["7"]?.inputs.steps, 40);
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
  // multi（RS 区域管线）：不同角色 LoRA 挂在 RS 节点上，RS 采样器 / Stage 2a 取加速后的底模（PatchSageAttention 输出），无 shift 节点；HD 仅净 1.5× 像素超分
  assert.equal(cases.multi.graph["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(cases.multi.graph["98"], undefined);
  assert.equal(cases.multi.graph["99"], undefined);
  assert.deepEqual(cases.multi.graph["11"]?.inputs.model, ["901", 0]);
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

  // 2.9b / 2b 独立管线保留模板 98/99，shift=6 / 3.5 原样
  for (const backend of [anima29bBackend, anima2bBackend]) {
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

test("全部 8 个后端均通过 validateStartup（各自目录模板契约 + 专属底模名），且 execGraph 会拒绝缺失的覆盖 unet_name", async () => {
  validateAllDrawBackends();
  anima38bBackend.validateStartup();
  anima29bBackend.validateStartup();
  anima2bBackend.validateStartup();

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

test("anima3.8b 推理加速：全模式 PatchSageAttention(sage) 紧随 UNETLoader；AnimaFirstBlockCache 仅 fast 挂接且参数锁定（含 RS 区域与姿态互动路径）", () => {
  const hasBrokenLinks = (g: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string[] => {
    const broken: string[] = [];
    for (const [id, node] of Object.entries(g)) {
      for (const [key, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
    return broken;
  };
  const base = { prompt: "1girl, solo, smile", width: 1152, height: 1536, hd: false } as const;
  const refName = `yugang-ref-${"a".repeat(36)}.png`;
  const parts = [{ text: "left", role: ROLE }, { text: "right", role: ROLE }];
  const nonFast = [
    anima38bBackend.buildGraph({ ...base, mode: "single", fast: false, hd: true, role: ROLE, style: STYLE }),
    anima38bBackend.buildGraph({ ...base, mode: "ref", fast: false, refInputName: refName }),
    anima38bBackend.buildGraph({ ...base, mode: "multi", fast: false, parts }),
  ];
  const fastCases = [
    anima38bBackend.buildGraph({ ...base, mode: "fast", fast: true }),
    anima38bBackend.buildGraph({ ...base, mode: "ref", fast: true, refInputName: refName }),
    anima38bBackend.buildGraph({ ...base, mode: "fast", fast: true, style: STYLE, role: ROLE }),
    anima38bBackend.buildGraph({ ...base, mode: "multi", fast: true, parts }),
  ];
  for (const built of [...nonFast, ...fastCases]) {
    assert.deepEqual(built.graph["901"], { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } });
    assert.equal(built.graph["1"]?.inputs.weight_dtype, "default", "BF16 无损，严禁 FP8");
    assert.doesNotThrow(() => validateAnima38bAccelInvariants(built.graph));
    assert.deepEqual(hasBrokenLinks(built.graph), []);
  }
  for (const built of nonFast) assert.equal(built.graph["902"], undefined, "single / 非 fast 严禁开启 AnimaFirstBlockCache");
  for (const built of fastCases) {
    assert.deepEqual(built.graph["902"], {
      class_type: "AnimaFirstBlockCache",
      inputs: { model: ["901", 0], residual_diff_threshold: 0.1, start_percent: 0.15, end_percent: 0.9, max_consecutive_skips: 2 },
    });
  }
  // LoRA 链起点：非 fast 接 PatchSageAttention，fast 接 AnimaFirstBlockCache
  const single = nonFast[0]!.graph;
  assert.deepEqual(single["88"]?.inputs.model, ["901", 0], "single style LoRA 接 PatchSageAttention");
  assert.deepEqual(single["101"]?.inputs.model, ["4", 0]);
  assert.deepEqual(single["213"]?.inputs.model, ["4", 0], "FaceDetailer 走 LoRA 链尾（已含加速补丁）");
  const fastLora = fastCases[2]!.graph;
  assert.deepEqual(fastLora["88"]?.inputs.model, ["902", 0], "fast style LoRA 接 AnimaFirstBlockCache");
  assert.deepEqual(fastLora["101"]?.inputs.model, ["93", 0]);
  // RS 区域管线：同文件 LoRA 共享节点 "4" 挂在加速链之后，RS 采样器 / Stage 2a 取链尾
  const multiShared = nonFast[2]!.graph;
  assert.deepEqual(multiShared["4"]?.inputs.model, ["901", 0]);
  assert.deepEqual(multiShared["11"]?.inputs.model, ["4", 0]);
  assert.deepEqual(multiShared["27"]?.inputs.model, ["4", 0]);
  const multiFast = fastCases[3]!.graph;
  assert.deepEqual(multiFast["4"]?.inputs.model, ["902", 0], "fast 共享 LoRA 接 AnimaFirstBlockCache");
  assert.deepEqual(multiFast["11"]?.inputs.model, ["4", 0]);
  assert.deepEqual(multiFast["27"]?.inputs.model, ["4", 0]);
  // 不同角色 LoRA：无共享节点，RS 采样器 / Stage 2a 直取加速链尾
  const multiSplit = anima38bBackend.buildGraph({
    ...base,
    mode: "multi",
    fast: false,
    parts: [{ text: "left", role: ROLE }, { text: "right", role: { inject: "aigirls, blue hair", lora: { file: "aigirls.safetensors", weight: 0.85 } } }],
  }).graph;
  assert.equal(multiSplit["4"], undefined);
  assert.deepEqual(multiSplit["11"]?.inputs.model, ["901", 0]);
  assert.deepEqual(multiSplit["27"]?.inputs.model, ["901", 0]);
  // 姿态互动兼容路径（INTERACTION_TEMPLATE 的 UNETLoader 为 "8"）：仅 PatchSageAttention
  const interaction = makeInteractionGraph({
    prompt: "talking",
    width: 1216,
    height: 912,
    preset: { scene_json: "{}", scene_json_2x: "{}", camera_extension: "{}", box: [{ x: 0.34, y: 0.5, width: 0.3, height: 0.8 }, { x: 0.66, y: 0.5, width: 0.3, height: 0.8 }] },
    parts: [{ text: "left" }, { text: "right" }],
    label: "t",
  });
  assert.deepEqual(interaction["901"], { class_type: "PatchSageAttention", inputs: { model: ["8", 0], backend: "sage" } });
  assert.equal(interaction["902"], undefined, "姿态互动路径无 fast 档，不挂 AnimaFirstBlockCache");
  assert.deepEqual(interaction["101"]?.inputs.model, ["901", 0]);
  assert.deepEqual(interaction["72"]?.inputs.model, ["901", 0]);
  assert.deepEqual(hasBrokenLinks(interaction), []);
  assert.doesNotThrow(() => validateAnima38bAccelInvariants(interaction));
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
  const missingSage = structuredClone(plain);
  delete missingSage["901"];
  assert.throws(() => validateAnima38bAccelInvariants(missingSage), /PatchSageAttention/);
});
