/** DeltaMix 3.8B V9 独立后端（anima3.8b-v9）测试：作者管线、无 shift 节点、0 质量前缀、远景 FaceDetailer 与 multi 拒收。 */
import test from "node:test";
import assert from "node:assert/strict";
import { anima38bBackend, calcRemoteFaceMaxArea } from "../src/tools/draw/backends/anima3.8b/index.ts";
import {
  ANIMA38B_V9_NEGATIVE,
  ANIMA38B_V9_RATIO_SIZES,
  anima38bV9Backend,
  resolveV9Negative,
  resolveV9Positive,
  validateV9GraphInvariants,
} from "../src/tools/draw/backends/anima3.8b-v9/index.ts";
import { listCharacters } from "../src/tools/characters.ts";

const BASE = { width: 1152, height: 1536, hd: false, prompt: "1girl, solo, smile" } as const;
const ROLE = { inject: "ElysiaHi3, long pink hair, 1girl", lora: { file: "elysia.safetensors", weight: 0.9 } } as const;
const STYLE = { file: "watercolor.safetensors", weight: 0.8 } as const;

function allNodes(g: Record<string, { class_type: string }>): string[] {
  return Object.values(g).map((n) => n.class_type);
}

test("anima3.8b-v9 元数据：id / anima 族 / 默认底模 / 能力 / 比例表 / extraModelFileFields", () => {
  assert.equal(anima38bV9Backend.id, "anima3.8b-v9");
  assert.equal(anima38bV9Backend.loraFamily, "anima", "复用 anima 族 LoRA");
  assert.equal(anima38bV9Backend.defaultModelFile, "DeltaMix 3.8B V9.safetensors");
  assert.deepEqual(anima38bV9Backend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    styleModes: ["single", "fast", "ref"],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });
  assert.deepEqual(anima38bV9Backend.extraModelFileFields, { UltralyticsDetectorProvider: ["model_name"] });
  assert.deepEqual(ANIMA38B_V9_RATIO_SIZES, {
    "1:1": [1408, 1408],
    "3:4": [1248, 1664],
    "4:3": [1664, 1248],
    "2:3": [1152, 1728],
    "3:2": [1728, 1152],
    "9:16": [1072, 1904],
    "16:9": [1904, 1072],
    "9:19.5": [960, 2080],
  });
  for (const [w, h] of Object.values(ANIMA38B_V9_RATIO_SIZES)) {
    assert.equal(w % 16, 0);
    assert.equal(h % 16, 0);
  }
  assert.notEqual(anima38bV9Backend.ratioSizes, anima38bBackend.ratioSizes, "V9 比例表对象独立于 V8");
  assert.doesNotThrow(() => anima38bV9Backend.validateStartup());
});

test("V9 全模式无 ModelSamplingAuraFlow / HaDeS：UNETLoader → PatchSageAttention →（fast：AnimaFirstBlockCache）→ LoRA 链 → KSampler；CLIP/VAE 为 Qwen 文本编码器", () => {
  const graphs = [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"a".repeat(36)}.png` }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, style: STYLE, role: ROLE, hd: true }),
  ];
  for (const built of graphs) {
    const classes = allNodes(built.graph);
    assert.ok(!classes.includes("ModelSamplingAuraFlow"), "严禁挂 shift 节点");
    assert.ok(!classes.includes("HaDeSAnimaAttentionGuidance"));
    assert.equal(built.graph["1"]?.class_type, "UNETLoader");
    assert.equal(built.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V9.safetensors");
    assert.equal(built.graph["1"]?.inputs.weight_dtype, "default", "BF16 无损，严禁 FP8");
    assert.deepEqual(built.graph["2"]?.inputs, { clip_name: "qwen_3_06b_base.safetensors", type: "qwen_image", device: "default" });
    assert.deepEqual(built.graph["3"]?.inputs, { vae_name: "qwen_image_vae.safetensors" });
    assert.equal(built.outputNode, "9");
    assert.equal(built.outputType, "temp");
    assert.doesNotThrow(() => validateV9GraphInvariants(built.graph));
  }
  // 无 LoRA 时 Stage 1 / Stage 2a 模型经加速链（非 fast 止于 PatchSageAttention）
  const plain = graphs[0]!.graph;
  assert.equal((plain["7"]?.inputs.model as unknown[])[0], "901");
  assert.equal((plain["72"]?.inputs.model as unknown[])[0], "901");
  assert.equal((plain["4"]?.inputs.clip as unknown[])[0], "2");
  // fast：Stage 1 / Stage 2a 模型取 AnimaFirstBlockCache 输出
  const plainFast = graphs[1]!.graph;
  assert.equal((plainFast["7"]?.inputs.model as unknown[])[0], "902");
  assert.equal((plainFast["72"]?.inputs.model as unknown[])[0], "902");
});

test("V9 推理加速：全模式 PatchSageAttention(sage) 紧随 UNETLoader；AnimaFirstBlockCache 仅 fast 挂接且参数锁定", () => {
  const ref = `yugang-ref-${"c".repeat(36)}.png`;
  const nonFast = [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: ref }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, style: STYLE, role: ROLE, hd: true }),
  ];
  const fastCases = [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: true, refInputName: ref }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, style: STYLE, role: ROLE }),
  ];
  for (const built of [...nonFast, ...fastCases]) {
    assert.deepEqual(built.graph["901"]?.inputs, { model: ["1", 0], backend: "sage" });
    assert.equal(built.graph["901"]?.class_type, "PatchSageAttention");
  }
  for (const built of nonFast) {
    assert.equal(built.graph["902"], undefined, "single / 非 fast 严禁开启 AnimaFirstBlockCache");
  }
  for (const built of fastCases) {
    assert.equal(built.graph["902"]?.class_type, "AnimaFirstBlockCache");
    assert.deepEqual(built.graph["902"]?.inputs, {
      model: ["901", 0],
      residual_diff_threshold: 0.35,
      start_percent: 0.15,
      end_percent: 0.9,
      max_consecutive_skips: 2,
    });
  }
  // LoRA 链起点为加速链尾：非 fast 直连 PatchSageAttention，fast 直连 AnimaFirstBlockCache
  const withLora = nonFast[2]!.graph;
  assert.deepEqual(withLora["88"]?.inputs.model, ["901", 0]);
  assert.deepEqual(withLora["93"]?.inputs.model, ["88", 0]);
  assert.deepEqual(withLora["213"]?.inputs.model, ["93", 0]);
  assert.deepEqual(fastCases[2]!.graph["88"]?.inputs.model, ["902", 0]);
  // 篡改加速链必须被纯函数契约自检拒绝
  const broken = structuredClone(nonFast[0]!.graph);
  broken["7"]!.inputs.model = ["1", 0];
  assert.throws(() => validateV9GraphInvariants(broken), /bypasses PatchSageAttention/);
  const fp8 = structuredClone(nonFast[0]!.graph);
  fp8["1"]!.inputs.weight_dtype = "fp8_e4m3fn";
  assert.throws(() => validateV9GraphInvariants(fp8), /weight_dtype must be default/);
  const wrongThreshold = structuredClone(fastCases[0]!.graph);
  wrongThreshold["902"]!.inputs.residual_diff_threshold = 0.1;
  assert.throws(() => validateV9GraphInvariants(wrongThreshold), /params locked/);
  const missingSage = structuredClone(nonFast[0]!.graph);
  delete missingSage["901"];
  assert.throws(() => validateV9GraphInvariants(missingSage), /missing PatchSageAttention/);
});

test("V9 正向：默认 0 质量前缀、0 styleSuffix，按 [pbypass, 正文/角色注入, bypass] 拼装；负向为作者基线 + nbypass", () => {
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { bypass: "night", pbypass: "rain", roleInject: "red eyes" }),
    "rain, 1girl, solo, smile, red eyes, night",
  );
  assert.equal(resolveV9Positive("1girl, solo, smile", {}), "1girl, solo, smile");
  assert.equal(
    resolveV9Positive("1girl, solo, smile", { profile: { qualityPrefix: "masterpiece, best quality, " } }),
    "masterpiece, best quality, 1girl, solo, smile",
  );
  assert.equal(
    resolveV9Positive("2girls, holding hands", { roleInject: "red eyes" }),
    "2girls, red eyes, holding hands",
    "多主体 + 单角色时 inject 插在人数词之后",
  );
  assert.equal(resolveV9Negative(), ANIMA38B_V9_NEGATIVE);
  assert.equal(resolveV9Negative(undefined, "extra fingers"), `${ANIMA38B_V9_NEGATIVE}, extra fingers`);
  assert.equal(resolveV9Negative({ negativeBaseline: "lowres" }, "blurry"), "lowres, blurry");
  assert.equal(ANIMA38B_V9_NEGATIVE, "worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands");

  const g = anima38bV9Backend.buildGraph({
    ...BASE,
    mode: "single",
    fast: false,
    bypass: "night",
    pbypass: "rain",
    nbypass: "extra fingers",
    role: { inject: "ElysiaHi3, long pink hair, 1girl" },
  }).graph;
  assert.equal(g["4"]?.inputs.text, "rain, 1girl, solo, smile, ElysiaHi3, long pink hair, night");
  assert.equal(g["5"]?.inputs.text, `${ANIMA38B_V9_NEGATIVE}, extra fingers`);
  assert.ok(!/masterpiece|best quality|film grain|depth of field/.test(String(g["4"]?.inputs.text)));
});

test("V9 Stage 1：euler_ancestral / simple / cfg 5.0；single 与 fast 同为 40 步、ref 38/38 步且 denoise=refStrength；fast 基础分辨率等比压到 864×1152 档", () => {
  const single = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, seed: 7 });
  assert.deepEqual(
    (({ steps, cfg, sampler_name, scheduler, denoise }) => ({ steps, cfg, sampler_name, scheduler, denoise }))(single.graph["7"]!.inputs as never),
    { steps: 40, cfg: 5, sampler_name: "euler_ancestral", scheduler: "simple", denoise: 1 },
  );
  assert.equal(single.graph["7"]?.inputs.seed, 7);
  assert.equal(single.workingVariant, "draw_interaction");
  assert.deepEqual(single.graph["6"]?.inputs, { width: 1152, height: 1536, batch_size: 1 });

  const fast = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true });
  assert.equal(fast.graph["7"]?.inputs.steps, 40, "fast 不再砍步数，复用完整步数");
  assert.equal(fast.graph["7"]?.inputs.cfg, 5);
  assert.equal(fast.graph["7"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(fast.graph["7"]?.inputs.scheduler, "simple");
  assert.equal(fast.graph["7"]?.inputs.denoise, 1);
  assert.deepEqual(fast.graph["6"]?.inputs, { width: 864, height: 1152, batch_size: 1 }, "1152×1536 等比压到 864×1152（16 对齐）");
  assert.equal(fast.workingVariant, "draw_fast");
  assert.deepEqual(fast.stageNodes, ["43", "91"], "fast 含 Stage 2a 1.4× 精修，阶段节点与正常模式一致");
  assert.equal(fast.stageMap, undefined);
  // 小于目标像素数的画布只缩不放，保持原样（已 16 对齐）
  const smallFast = anima38bV9Backend.buildGraph({ ...BASE, width: 768, height: 1024, mode: "fast", fast: true });
  assert.deepEqual(smallFast.graph["6"]?.inputs, { width: 768, height: 1024, batch_size: 1 });
  // 3:4 比例表档位 1248×1664 等比压到 864×1152
  const ratioFast = anima38bV9Backend.buildGraph({ ...BASE, width: 1248, height: 1664, mode: "fast", fast: true });
  assert.deepEqual(ratioFast.graph["6"]?.inputs, { width: 864, height: 1152, batch_size: 1 });

  const ref = anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"b".repeat(36)}.png` });
  assert.equal(ref.graph["7"]?.inputs.steps, 38);
  assert.equal(ref.graph["7"]?.inputs.denoise, 0.45);
  assert.equal(ref.graph["19"]?.class_type, "LoadImage");
  assert.equal(ref.graph["20"]?.class_type, "VAEEncode");
  assert.deepEqual(ref.graph["7"]?.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["6"], undefined);
  assert.equal(ref.workingVariant, "draw");
  const refFast = anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: true, refInputName: `yugang-ref-${"b".repeat(36)}.png`, refStrength: 0.6 });
  assert.equal(refFast.graph["7"]?.inputs.steps, 38, "ref+fast 同样复用完整步数");
  assert.equal(refFast.graph["7"]?.inputs.denoise, 0.6);
  assert.equal(refFast.workingVariant, "draw_fast");
  assert.deepEqual(refFast.stageNodes, ["43", "91"]);
  assert.equal(refFast.stageMap, undefined);
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: "../../etc/passwd.png" }),
    /invalid draw input name/,
  );
});

test("V9 Stage 2a：常规与 fast 均为 4x-AnimeSharp → 1.4× 精修（18 步、denoise 0.30）；fast 不再走原分辨率低降噪二次采样", () => {
  const normal = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false });
  const gn = normal.graph;
  assert.equal(gn["90"]?.class_type, "UpscaleModelLoader");
  assert.equal(gn["90"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal(gn["91"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(gn["92"]?.class_type, "ImageScaleBy");
  assert.equal(gn["92"]?.inputs.scale_by, 0.35);
  assert.equal(gn["70"]?.class_type, "VAEEncode");
  assert.equal(gn["72"]?.inputs.steps, 18);
  assert.equal(gn["72"]?.inputs.cfg, 3.0);
  assert.equal(gn["72"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(gn["72"]?.inputs.scheduler, "normal");
  assert.equal(gn["72"]?.inputs.denoise, 0.3);
  assert.ok(Number(gn["72"]?.inputs.denoise) <= 0.4);
  assert.deepEqual(gn["72"]?.inputs.latent_image, ["70", 0]);
  assert.deepEqual(gn["72"]?.inputs.positive, ["4", 0]);
  assert.deepEqual(gn["72"]?.inputs.negative, ["5", 0]);
  assert.equal(gn["73"]?.class_type, "VAEDecode");
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(gn[id], undefined, "任何模式都不再挂 Stage 2b 二次扩散");
  for (const id of ["95", "96", "97"]) assert.equal(gn[id], undefined, "正常模式不挂 HD 像素超分");
  assert.deepEqual(normal.stageMap, { sketch: ["43", "91"], refine: ["91", "72"], detail: ["213"] });

  const fast = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true });
  const gf = fast.graph;
  // fast 与正常模式共用同一条 Stage 2a 1.4× 超分精修链（不再跳过超分、不再砍步）
  assert.equal(gf["43"]?.class_type, "VAEDecode");
  assert.equal(gf["90"]?.class_type, "UpscaleModelLoader");
  assert.equal(gf["90"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal(gf["91"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(gf["91"]?.inputs, { upscale_model: ["90", 0], image: ["43", 0] });
  assert.equal(gf["92"]?.class_type, "ImageScaleBy");
  assert.equal(gf["92"]?.inputs.scale_by, 0.35);
  assert.equal(gf["70"]?.class_type, "VAEEncode");
  for (const id of ["196", "199", "200", "95", "96", "97"]) {
    assert.equal(gf[id], undefined, `fast 不应包含节点 ${id}`);
  }
  assert.equal(gf["72"]?.inputs.steps, 18);
  assert.equal(gf["72"]?.inputs.cfg, 3.0);
  assert.equal(gf["72"]?.inputs.sampler_name, "euler_ancestral");
  assert.equal(gf["72"]?.inputs.scheduler, "normal");
  assert.equal(gf["72"]?.inputs.denoise, 0.3);
  assert.deepEqual(gf["72"]?.inputs.latent_image, ["70", 0]);
  assert.equal(gf["73"]?.class_type, "VAEDecode");
  assert.deepEqual(gf["9"]?.inputs.images, ["73", 0]);
  // 1.4× 输出：864×1152 → 4x 模型 × 0.35 ≈ 1209×1612（~1.95 MP）
  assert.ok(Math.abs(864 * 1.4 * 1152 * 1.4 - 1.95e6) < 0.01e6);
});

test("V9 远景小脸 FaceDetailer：仅 single 非 fast 启用，面积 <4% 阈值、denoise ≤ 0.38，局部正向独立且含 roleInject；多主体不带单角色词", () => {
  const withRole = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, role: { ...ROLE, inject: "ElysiaHi3, long pink hair (braid), 1girl" } });
  const d = withRole.graph["213"]!.inputs;
  assert.equal(withRole.graph["210"]?.class_type, "UltralyticsDetectorProvider");
  assert.equal(withRole.graph["210"]?.inputs.model_name, "bbox/face_yolov8m.pt");
  assert.equal(withRole.graph["211"]?.class_type, "SEGSRangeFilterDetailerHookProvider");
  // Stage 2a 累计 1.4×（1152×1536 → 1613×2150），面积阈值 = w*h*0.04*(crop_factor 2)²
  assert.equal(withRole.graph["211"]?.inputs.max_value, calcRemoteFaceMaxArea(1613, 2150), "复用 V8 同款远景小脸面积 <4% 阈值");
  assert.equal(withRole.graph["212"]?.inputs.text, "detailed eyes, detailed face, ElysiaHi3, long pink hair \\(braid\\)");
  assert.equal(d.denoise, 0.35);
  assert.ok(Number(d.denoise) <= 0.38);
  assert.equal(d.cfg, 3.0);
  assert.equal(d.sampler_name, "euler_ancestral");
  assert.equal(d.scheduler, "normal");
  assert.deepEqual(d.positive, ["212", 0]);
  assert.deepEqual(d.negative, ["5", 0]);
  assert.deepEqual(d.bbox_detector, ["210", 0]);
  assert.deepEqual(d.detailer_hook, ["211", 0]);
  assert.equal((d.model as unknown[])[0], "93", "FaceDetailer 走 LoRA 链尾模型");
  assert.deepEqual(withRole.graph["9"]?.inputs.images, ["213", 0]);

  for (const built of [
    anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, refInputName: `yugang-ref-${"c".repeat(36)}.png` }),
    anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: true, refInputName: `yugang-ref-${"c".repeat(36)}.png` }),
  ]) {
    assert.equal(built.graph["213"], undefined, "fast / ref 不启用远景 FaceDetailer");
    assert.equal(built.graph["210"], undefined);
  }

  const multiSubject = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, prompt: "1girl, 1boy, holding hands", role: ROLE });
  assert.equal(multiSubject.graph["212"]?.inputs.text, "detailed eyes, detailed face", "多主体不把单角色特征词刷进所有人脸");
});

test("V9 Anima LoRA 正常挂接：style → role 链式 AnimaLoRARemapTagLoader，CLIP/MODEL 取链尾；内置角色全族可用", () => {
  const built = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, style: STYLE, role: ROLE, hd: true });
  const g = built.graph;
  assert.equal(g["88"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal((g["88"]?.inputs.model as unknown[])[0], "901", "style LoRA 链起点为 PatchSageAttention 输出");
  assert.equal((g["88"]?.inputs.clip as unknown[])[0], "2");
  assert.equal(g["88"]?.inputs.text, "<lora:watercolor.safetensors:0.8>");
  assert.equal(g["88"]?.inputs.auto_remap, true);
  assert.equal(g["93"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.equal((g["93"]?.inputs.model as unknown[])[0], "88");
  assert.equal((g["93"]?.inputs.clip as unknown[])[0], "88");
  assert.equal((g["7"]?.inputs.model as unknown[])[0], "93");
  assert.equal((g["72"]?.inputs.model as unknown[])[0], "93");
  assert.equal((g["213"]?.inputs.model as unknown[])[0], "93");
  for (const id of ["4", "5", "212"]) assert.equal((g[id]?.inputs.clip as unknown[])[0], "93");
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, role: { inject: "", lora: { file: "../x.safetensors", weight: 1 } } }),
    /invalid draw lora/,
  );
  // 全部内置 Anima 角色 LoRA 均可经 V9 后端挂接
  let checked = 0;
  for (const entry of listCharacters()) {
    if (entry.group === "style" || !entry.lora) continue;
    assert.doesNotThrow(() =>
      anima38bV9Backend.buildGraph({
        ...BASE,
        mode: "single",
        fast: false,
        role: { inject: entry.inject, lora: { file: entry.lora, weight: 1 } },
      })
    , entry.key);
    checked += 1;
  }
  assert.ok(checked >= 90, `应覆盖全部 Anima 角色 LoRA，实际 ${checked}`);
});

test("V9 HD：扩散止步于 Stage 2a（~3.5 MP），在 FaceDetailer 之后叠加净 1.5× 纯像素超分（4x-AnimeSharp × 0.375，0 扩散），无 Stage 2b", () => {
  const built = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, hd: true });
  const g = built.graph;
  for (const id of ["196", "197", "198", "199", "200"]) assert.equal(g[id], undefined, `HD 不再含二次扩散节点 ${id}`);
  assert.equal(g["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(g["95"]?.inputs.model_name, "4x-AnimeSharp.safetensors");
  assert.equal(g["96"]?.class_type, "ImageUpscaleWithModel");
  assert.deepEqual(g["96"]?.inputs.upscale_model, ["95", 0]);
  assert.equal(g["97"]?.class_type, "ImageScaleBy");
  assert.deepEqual(g["97"]?.inputs.image, ["96", 0]);
  assert.equal(g["97"]?.inputs.upscale_method, "lanczos");
  assert.equal(g["97"]?.inputs.scale_by, 0.375);
  assert.ok(Number(g["97"].inputs.scale_by) * 4 === 1.5, "净 1.5× 像素超分");
  // Stage 2a 参数不变
  assert.equal(g["91"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(g["92"]?.inputs.scale_by, 0.35);
  assert.equal(g["72"]?.inputs.steps, 18);
  assert.ok(Number(g["72"]?.inputs.denoise) <= 0.4);
  assert.equal(g["73"]?.class_type, "VAEDecode");
  // FaceDetailer 接在 Stage 2a 解码图上（1.4×），HD 像素超分在其之后
  assert.deepEqual(g["213"]?.inputs.image, ["73", 0]);
  assert.equal(g["211"]?.inputs.max_value, calcRemoteFaceMaxArea(Math.round(1152 * 1.4), Math.round(1536 * 1.4)), "面积阈值固定按 1.4× 对齐");
  assert.ok(Number(g["213"]?.inputs.denoise) <= 0.38);
  assert.deepEqual(g["96"]?.inputs.image, ["213", 0]);
  assert.deepEqual(g["9"]?.inputs.images, ["97", 0]);
  // 全图 KSampler 数量与正常模式一致（HD 0 扩散）
  const samplerCount = (graph: Record<string, { class_type: string }>) => Object.values(graph).filter((n) => n.class_type === "KSampler").length;
  const normal = anima38bV9Backend.buildGraph({ ...BASE, mode: "single", fast: false, hd: false }).graph;
  assert.equal(samplerCount(g), samplerCount(normal));
  assert.deepEqual(built.stageMap, { sketch: ["43", "91"], refine: ["91", "72"], detail: ["213", "96"] });
  for (const id of Object.values(built.stageMap!).flat()) assert.ok(g[id], `stageMap 引用了不存在的节点 ${id}`);

  const refHd = anima38bV9Backend.buildGraph({ ...BASE, mode: "ref", fast: false, hd: true, refInputName: `yugang-ref-${"e".repeat(36)}.png` });
  for (const id of ["196", "199", "200"]) assert.equal(refHd.graph[id], undefined);
  assert.equal(refHd.graph["213"], undefined, "ref 不启用 FaceDetailer");
  assert.deepEqual(refHd.graph["96"]?.inputs.image, ["73", 0]);
  assert.deepEqual(refHd.graph["9"]?.inputs.images, ["97", 0]);
  assert.deepEqual(refHd.stageMap, { sketch: ["43", "91"], refine: ["91", "72"], detail: ["96"] });
  for (const id of Object.values(refHd.stageMap!).flat()) assert.ok(refHd.graph[id], `stageMap 引用了不存在的节点 ${id}`);

  const fastHd = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, hd: true }).graph;
  for (const id of ["196", "199", "95", "96", "97"]) assert.equal(fastHd[id], undefined, "fast 模式忽略 hd");
  assert.equal(fastHd["213"], undefined, "fast 不启用 FaceDetailer");
  assert.ok(fastHd["43"] && fastHd["91"] && fastHd["70"], "fast + hd 仍含 Stage 2a 1.4× 精修");
  assert.deepEqual(fastHd["9"]?.inputs.images, ["73", 0]);
  assert.equal(anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, hd: true }).stageMap, undefined);
});

test("V9 拒收 multi，且 modelFile 覆盖不污染默认底模", () => {
  assert.throws(
    () => anima38bV9Backend.buildGraph({ ...BASE, mode: "multi", fast: false, parts: [{ text: "a" }, { text: "b" }] }),
    /unsupported draw mode: multi/,
  );
  const override = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true, modelFile: "custom38.safetensors" });
  assert.equal(override.graph["1"]?.inputs.unet_name, "custom38.safetensors");
  const after = anima38bV9Backend.buildGraph({ ...BASE, mode: "fast", fast: true });
  assert.equal(after.graph["1"]?.inputs.unet_name, "DeltaMix 3.8B V9.safetensors");
  assert.equal(anima38bV9Backend.defaultModelFile, "DeltaMix 3.8B V9.safetensors");
});

test("V9 single / fast / ref 默认 0 质量前缀，qualityPrefix 显式传入时才前置", () => {
  const NO_QUALITY = /masterpiece|best quality|absurdres|score_\d|chiaroscuro|ultra detailed|sharp focus|intricate details/i;
  for (const mode of [
    { mode: "single" as const, fast: false },
    { mode: "fast" as const, fast: true },
    { mode: "ref" as const, fast: false, refInputName: `yugang-ref-${"d".repeat(36)}.png` },
  ]) {
    const t = String(anima38bV9Backend.buildGraph({ ...BASE, ...mode }).graph["4"]?.inputs.text);
    assert.ok(!NO_QUALITY.test(t), `V9 ${mode.mode} 默认应 0 质量前缀：${t}`);
  }
  assert.equal(resolveV9Positive("1girl, solo, smile"), "1girl, solo, smile");
  assert.equal(resolveV9Positive("1girl, solo, smile", { profile: { qualityPrefix: "hq, " } }), "hq, 1girl, solo, smile", "promptProfile.qualityPrefix 显式传入时前置");
});
