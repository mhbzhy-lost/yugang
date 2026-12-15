/**
 * Wan 2.7 + DeltaMix 3.8B V8 ComfyUI 原生混合后端（anima3.8b-wan）测试：
 *  - single / single-hd / fast / ref（含 ref+fast、ref+hd）图结构、参数与加速档位；
 *  - S5 禁止自动补 `1girl, solo, ` 前缀；S9 未传 seed 时每次随机化节点 "50" seed；
 *  - C1 / S1 全 8 档 ratioSizes 16 对齐、落在 [256, 2560] 且 ×2.1 ≤ 4096；
 *  - Review Focus 3 ref 守卫；M3 0-LoRA 兼容；Review Focus 1 & 5 注册与隔离守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { anima38bWanBackend, ANIMA38B_WAN_RATIO_SIZES } from "../src/tools/draw/backends/anima3.8b-wan/index.ts";
import { DRAW_BACKEND_IDS, CONFIGURABLE_DRAW_BACKEND_IDS } from "../src/tools/draw/backends/ids.ts";
import { DRAW_MODEL_ALIASES, resolveDrawModel, resolveDrawModelByFile } from "../src/tools/draw/models.ts";
import { buildAnimaCatalogVars } from "../src/tools/draw/local-llm.ts";
import { resolveDrawRequest } from "../src/tools/draw/prepare.ts";

const VALID_REF = "yugang-ref-12345678-1234-1234-1234-1234567890ab.png";

test("anima3.8b-wan 元信息、能力声明、尺寸守卫（C1/S1）与隔离注册（Review Focus 1 & 5）", () => {
  assert.equal(anima38bWanBackend.id, "anima3.8b-wan");
  assert.equal(anima38bWanBackend.loraFamily, "anima-wan");
  assert.equal(anima38bWanBackend.defaultModelFile, "DeltaMix 3.8B V8.safetensors");
  assert.equal(anima38bWanBackend.noRetryOnExecError, true);
  assert.deepEqual(anima38bWanBackend.extraModelFileFields, {
    UltralyticsDetectorProvider: ["model_name"],
  });
  assert.deepEqual(anima38bWanBackend.capabilities, {
    modes: { single: true, fast: true, ref: true, multi: false },
    hd: true,
    characterCards: true,
    styleModes: [],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });

  // 全 8 档尺寸：16 对齐、[256, 2560]、动态 Stage 2a 精修后长边 ≤ 2500、HD 后长边 ≤ 4096
  assert.deepEqual(ANIMA38B_WAN_RATIO_SIZES, {
    "1:1": [1376, 1376],
    "3:4": [1200, 1600],
    "4:3": [1600, 1200],
    "2:3": [1120, 1680],
    "3:2": [1680, 1120],
    "9:16": [1040, 1840],
    "16:9": [1840, 1040],
    "9:19.5": [944, 2048],
  });
  for (const [ratio, [w, h]] of Object.entries(ANIMA38B_WAN_RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width ${w} must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height ${h} must be multiple of 16`);
    assert.ok(w >= 256 && w <= 2560 && h >= 256 && h <= 2560, `${ratio} out of [256, 2560]: ${w}x${h}`);
    const built = anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: true,
      prompt: "1girl, smile",
      layoutPrompt: "A smiling girl",
      width: w,
      height: h,
      seed: 42,
    });
    const scaleBy = Number(built.graph["23"]?.inputs.scale_by);
    const stage2aScale = Math.round(scaleBy * 4 * 1000) / 1000;
    const refinedW = Math.round(w * stage2aScale);
    const refinedH = Math.round(h * stage2aScale);
    assert.ok(Math.max(refinedW, refinedH) <= 2500, `${ratio} Stage 2a exceeds 2500: ${refinedW}x${refinedH}`);
    assert.ok(Math.round(Math.max(refinedW, refinedH) * 1.5) <= 4096, `${ratio} hd exceeds 4096`);
    assert.equal(built.graph["211"]?.inputs.max_value, Math.round(refinedW * refinedH * 0.04 * 4), `${ratio} FaceDetailer max_value`);
  }
  // 显式核对 3:4 / 9:16 / 9:19.5 三档动态倍率
  for (const [ratio, expectedScaleBy] of [["3:4", 0.35], ["9:16", 0.325], ["9:19.5", 0.3]] as const) {
    const [w, h] = ANIMA38B_WAN_RATIO_SIZES[ratio];
    const built = anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl, smile",
      layoutPrompt: "A smiling girl",
      width: w,
      height: h,
      seed: 42,
    });
    assert.equal(built.graph["23"]?.inputs.scale_by, expectedScaleBy, `anima3.8b-wan ${ratio}`);
  }

  // Review Focus 1 & 5
  assert.ok((DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-wan"));
  assert.equal((CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes("anima3.8b-wan"), false);
  assert.equal(resolveDrawModel("Wan + DeltaMix 3.8B V8")?.backendId, "anima3.8b-wan");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.backendId, "anima3.8b");
  assert.equal(resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.key, "DeltaMix 3.8B V8");
  assert.equal(DRAW_MODEL_ALIASES["Wan + DeltaMix 3.8B V8"], undefined);
  assert.equal(buildAnimaCatalogVars().models.includes("Wan + DeltaMix 3.8B V8"), false);

  const fallback = resolveDrawRequest(
    { prompt: "1girl" },
    { messages: {}, animaOnly: true, drawBackend: () => "anima3.8b-wan" },
  );
  assert.equal(fallback.backend.id, "anima3.8b");
});

test("anima3.8b-wan single / single-hd / fast 图结构、双轨槽位、采样步数与加速档位", () => {
  // 1. single
  const single = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, twilight rooftop, warm rim light",
    layoutPrompt: "A girl stands near the railing at dusk looking right.",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 777,
  });
  assert.equal(single.outputNode, "38");
  assert.equal(single.outputType, "output");
  assert.equal(single.workingVariant, "draw_interaction");
  assert.equal(single.graph["50"]?.class_type, "YugangDashScopeImage");
  assert.equal(single.graph["50"]?.inputs.model, "wan2.7-image");
  assert.equal(single.graph["50"]?.inputs.width, 1248);
  assert.equal(single.graph["50"]?.inputs.height, 1664);
  assert.equal(single.graph["50"]?.inputs.seed, 777);
  assert.equal(single.graph["50"]?.inputs.match_reference_aspect, false);
  assert.ok(String(single.graph["50"]?.inputs.prompt).startsWith("A girl stands near the railing at dusk looking right."));
  assert.ok(String(single.graph["50"]?.inputs.prompt).includes("flat cel-shaded anime illustration"));
  assert.equal(single.graph["51"]?.class_type, "VAEEncode");
  assert.deepEqual(single.graph["51"]?.inputs.pixels, ["50", 0]);
  assert.deepEqual(single.graph["11"]?.inputs.latent_image, ["51", 0]);
  assert.equal(single.graph["11"]?.inputs.steps, 30);
  assert.equal(single.graph["11"]?.inputs.cfg, 4.5);
  assert.equal(single.graph["11"]?.inputs.denoise, 0.75);
  assert.equal(single.graph["27"]?.inputs.steps, 16);
  assert.equal(single.graph["27"]?.inputs.denoise, 0.32);
  assert.equal(single.graph["213"]?.class_type, "FaceDetailer");
  assert.equal(single.graph["213"]?.inputs.steps, 16);
  assert.equal(single.graph["213"]?.inputs.denoise, 0.34);
  assert.equal(single.graph["901"]?.class_type, "PatchSageAttention");
  assert.equal(single.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.equal(single.graph["902"]?.inputs.residual_diff_threshold, 0.06);

  // 2. single-hd：无 902，有 95/96/97
  const hd = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, starry sky",
    layoutPrompt: "A girl under starry sky",
    width: 1248,
    height: 1664,
    hd: true,
    seed: 888,
  });
  assert.equal(hd.graph["902"], undefined);
  assert.equal(hd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(hd.graph["96"]?.class_type, "ImageUpscaleWithModel");
  assert.equal(hd.graph["97"]?.class_type, "ImageScaleBy");
  assert.deepEqual(hd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(hd.stageMap, { sketch: ["14", "22"], refine: ["22", "27"], detail: ["213", "96"] });

  // 3. fast：26 步 + Stage 2a 16 步 + 902 fast 档，fitFastBaseSize
  const fast = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "1girl, smiling",
    layoutPrompt: "Girl smiling at camera",
    width: 1248,
    height: 1664,
    hd: false,
    seed: 999,
  });
  assert.equal(fast.outputNode, "9");
  assert.equal(fast.outputType, "temp");
  assert.equal(fast.workingVariant, "draw_fast");
  assert.equal(fast.graph["50"]?.inputs.width, 864);
  assert.equal(fast.graph["50"]?.inputs.height, 1152);
  assert.equal(fast.graph["7"]?.inputs.steps, 26);
  assert.equal(fast.graph["7"]?.inputs.denoise, 0.75);
  assert.equal(fast.graph["72"]?.inputs.steps, 16);
  assert.equal(fast.graph["72"]?.inputs.denoise, 0.32);
  assert.equal(fast.graph["902"]?.inputs.residual_diff_threshold, 0.1);
  assert.equal(fast.graph["213"], undefined);
});

test("anima3.8b-wan S5 禁止自动补 1girl, solo 与 S9 未传 seed 随机化", () => {
  const twoGirls = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "2girls, standing on a cliff, sunset",
    layoutPrompt: "Two girls stand together on a sea cliff.",
    width: 1248,
    height: 1664,
    hd: false,
  });
  assert.ok(!String(twoGirls.graph["7"]?.inputs.text).includes("1girl, solo"));
  assert.ok(!String(twoGirls.graph["25"]?.inputs.text).includes("1girl, solo"));

  const scenery = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    prompt: "coastal landscape, no humans, waves",
    layoutPrompt: "Rocky coast with crashing waves at dawn.",
    width: 1664,
    height: 1248,
    hd: false,
  });
  assert.ok(!String(scenery.graph["4"]?.inputs.text).includes("1girl, solo"));
  assert.ok(!String(scenery.graph["71"]?.inputs.text).includes("1girl, solo"));

  // S9：未传 seed 时两次 buildGraph 节点 "50" seed 不同
  const a = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
  });
  const b = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
  });
  assert.notEqual(a.graph["50"]?.inputs.seed, b.graph["50"]?.inputs.seed);
});

test("anima3.8b-wan ref 守卫（Review Focus 3）与 M3 0-LoRA / multi 拒绝守卫", () => {
  // ref 正常
  const refSingle = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "night city lights, neon reflections",
    layoutPrompt: "Change background to rainy night street while keeping the character pose.",
    width: 1248,
    height: 1664,
    hd: false,
    refInputName: VALID_REF,
  });
  assert.equal(refSingle.graph["52"]?.class_type, "LoadImage");
  assert.equal(refSingle.graph["52"]?.inputs.image, VALID_REF);
  assert.deepEqual(refSingle.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.equal(refSingle.graph["50"]?.inputs.match_reference_aspect, true);
  assert.equal(refSingle.graph["50"]?.inputs.width, 1248);
  assert.equal(refSingle.graph["50"]?.inputs.height, 1664);

  // fast + ref 按 fitFastBaseSize 设置 "50" 宽高（~1MP）
  const refFast = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: true,
    prompt: "night city",
    layoutPrompt: "Night street edit",
    width: 1248,
    height: 1664,
    hd: false,
    refInputName: VALID_REF,
  });
  assert.equal(refFast.graph["52"]?.inputs.image, VALID_REF);
  assert.deepEqual(refFast.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.equal(refFast.graph["50"]?.inputs.match_reference_aspect, true);
  assert.equal(refFast.graph["50"]?.inputs.width, 864);
  assert.equal(refFast.graph["50"]?.inputs.height, 1152);
  assert.equal(refFast.outputNode, "9");

  // ref + hd
  const refHd = anima38bWanBackend.buildGraph({
    mode: "ref",
    fast: false,
    prompt: "night city",
    layoutPrompt: "Night street edit",
    width: 1248,
    height: 1664,
    hd: true,
    refInputName: VALID_REF,
  });
  assert.equal(refHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.equal(refHd.graph["902"], undefined);

  // 非法 refInputName 抛错
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "ref",
      fast: false,
      prompt: "test",
      width: 1248,
      height: 1664,
      hd: false,
      refInputName: "../bad.png",
    }),
    /invalid draw input name/,
  );

  // M3：无 lora 的 role 静默忽略且不注 LoRA
  const withBareRole = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "1girl, smile",
    layoutPrompt: "Girl smiling",
    width: 1248,
    height: 1664,
    hd: false,
    role: { inject: "blue hair" },
  });
  assert.ok(!Object.values(withBareRole.graph).some((n) => n.class_type.includes("Lora") || n.class_type.includes("LoRA")));
  assert.ok(!String(withBareRole.graph["7"]?.inputs.text).includes("blue hair"));

  // 带 lora 的 role / style / multi 明确抛错
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      hd: false,
      role: { inject: "a", lora: { file: "a.safetensors", weight: 0.8 } },
    }),
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      hd: false,
      style: { file: "s.safetensors", weight: 0.7 },
    }),
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "multi",
      fast: false,
      prompt: "2girls",
      width: 1248,
      height: 1664,
      hd: false,
      parts: [{ text: "a" }, { text: "b" }],
    }),
  );
});

test("anima3.8b-wan 角色卡模式：card / card-hd / fast、6 槽参考图、310–312 轻 LoRA 无撞车与下划线标签保留", () => {
  const cardRefs4 = [
    "yugang-card-claude-0123456789ab.jpg",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];

  // 1. 标准 card 模式：跳 Stage 1（无 11/51），50 直连 22，27 锁死 40步/cfg 4.0/d=0.40/model=["101",0]
  const card = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "1girl, garden tea party",
    layoutPrompt: "Image 1 character having tea in a sunlit garden, matching the style of Images 2, 3, and 4.",
    width: 1248,
    height: 1664,
    seed: 555,
    cardRefNames: cardRefs4,
  });
  assert.equal(card.outputNode, "38");
  assert.equal(card.outputType, "output");
  assert.equal(card.graph["11"], undefined);
  assert.equal(card.graph["51"], undefined);
  assert.deepEqual(card.graph["22"]?.inputs.image, ["50", 0]);
  assert.equal(card.graph["50"]?.inputs.match_reference_aspect, false);
  assert.ok(!String(card.graph["50"]?.inputs.prompt).includes("flat cel-shaded"));
  assert.ok(String(card.graph["50"]?.inputs.prompt).includes("detailed Japanese anime illustration"));
  assert.equal(card.graph["52"]?.inputs.image, cardRefs4[0]);
  assert.equal(card.graph["53"]?.inputs.image, cardRefs4[1]);
  assert.equal(card.graph["54"]?.inputs.image, cardRefs4[2]);
  assert.equal(card.graph["55"]?.inputs.image, cardRefs4[3]);
  assert.equal(card.graph["56"], undefined);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image, ["52", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_2, ["53", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_3, ["54", 0]);
  assert.deepEqual(card.graph["50"]?.inputs.reference_image_4, ["55", 0]);
  assert.equal(card.graph["27"]?.inputs.steps, 40);
  assert.equal(card.graph["27"]?.inputs.cfg, 4.0);
  assert.equal(card.graph["27"]?.inputs.denoise, 0.4);
  assert.deepEqual(card.graph["27"]?.inputs.model, ["101", 0]);
  assert.equal(card.graph["902"]?.class_type, "AnimaFirstBlockCache");
  assert.deepEqual(card.stageMap, { refine: ["22", "27"], detail: ["213"] });

  // 2. fast + cardRefNames：复用 card.json（steps=30, d=0.40, outputNode="38", fitFastBaseSize）
  const cardFast = anima38bWanBackend.buildGraph({
    mode: "fast",
    fast: true,
    hd: false,
    prompt: "1girl, garden",
    layoutPrompt: "Image 1 character in garden",
    width: 1248,
    height: 1664,
    seed: 666,
    cardRefNames: cardRefs4,
  });
  assert.equal(cardFast.outputNode, "38");
  assert.equal(cardFast.outputType, "output");
  assert.equal(cardFast.workingVariant, "draw_fast");
  assert.equal(cardFast.graph["50"]?.inputs.width, 864);
  assert.equal(cardFast.graph["50"]?.inputs.height, 1152);
  assert.equal(cardFast.graph["27"]?.inputs.steps, 30);
  assert.equal(cardFast.graph["27"]?.inputs.denoise, 0.4);
  assert.equal(cardFast.graph["9"], undefined);

  // fast && hd 互斥拒绝
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: true,
      hd: true,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: cardRefs4,
    }),
    /fast.*hd|互斥/,
  );

  // 3. hd + 3 异文件 cardLoras + 6 槽参考图：LoRA 占 310..312 不与 95 UpscaleModelLoader 撞车，保留 95–97 且无 902
  const sixRefs = [
    "yugang-card-deepseek-0123456789ab.jpg",
    "yugang-card-qwen-0123456789ab.jpg",
    "yugang-card-elysia-0123456789ab.png",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];
  const cardHd = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: true,
    prompt: "3girls, tea party",
    layoutPrompt: "Three girls having tea",
    width: 1248,
    height: 1664,
    seed: 777,
    cardRefNames: sixRefs,
    cardLoras: [
      { file: "aigrilsV1.0.safetensors", weight: 0.45 },
      { file: "Elysia_Hi3_Part01_Anima-01.safetensors", weight: 0.5 },
      { file: "third_char.safetensors", weight: 0.42 },
    ],
    cardPromptTags: ["aigirls（deepseek）, Ely_One"],
  });
  assert.equal(cardHd.graph["902"], undefined);
  assert.equal(cardHd.graph["95"]?.class_type, "UpscaleModelLoader");
  assert.deepEqual(cardHd.graph["96"]?.inputs.upscale_model, ["95", 0]);
  assert.deepEqual(cardHd.graph["38"]?.inputs.images, ["97", 0]);
  assert.deepEqual(cardHd.stageMap, { refine: ["22", "27"], detail: ["213", "96"] });
  assert.deepEqual(cardHd.graph["50"]?.inputs.reference_image_6, ["57", 0]);
  assert.equal(cardHd.graph["310"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["310"]?.inputs.model, ["901", 0]);
  assert.equal(cardHd.graph["311"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["311"]?.inputs.model, ["310", 0]);
  assert.equal(cardHd.graph["312"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.deepEqual(cardHd.graph["312"]?.inputs.model, ["311", 0]);
  assert.deepEqual(cardHd.graph["101"]?.inputs.model, ["312", 0]);
  assert.deepEqual(cardHd.graph["27"]?.inputs.model, ["101", 0]);
  assert.deepEqual(cardHd.graph["213"]?.inputs.model, ["312", 0]);
  for (const clipConsumer of ["25", "26", "212", "213"]) {
    assert.deepEqual(cardHd.graph[clipConsumer]?.inputs.clip, ["312", 1]);
  }
  // cardPromptTags 保留下划线与全角括号仅并入 25，212 FaceDetailer 保持纯 detailed eyes, detailed face
  const pos25 = String(cardHd.graph["25"]?.inputs.text);
  assert.ok(pos25.includes("aigirls（deepseek）"), pos25);
  assert.ok(pos25.includes("Ely_One"), pos25);
  assert.equal(cardHd.graph["212"]?.inputs.text, "detailed eyes, detailed face");

  // 4. 非法权重、非法 ref 名、超 6 张、mode=ref 互斥均抛错
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "ref",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      refInputName: VALID_REF,
      cardRefNames: cardRefs4,
    }),
    /ref/,
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: ["../bad.jpg"],
    }),
  );
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: [...sixRefs, "yugang-style-04-abcdef012345.jpg"],
    }),
  );
  for (const badWeight of [0.35, 0.65]) {
    assert.throws(
      () => anima38bWanBackend.buildGraph({
        mode: "single",
        fast: false,
        hd: false,
        prompt: "1girl",
        width: 1248,
        height: 1664,
        cardRefNames: cardRefs4,
        cardLoras: [{ file: "aigrilsV1.0.safetensors", weight: badWeight }],
      }),
    );
  }
  assert.throws(
    () => anima38bWanBackend.buildGraph({
      mode: "single",
      fast: false,
      hd: false,
      prompt: "1girl",
      width: 1248,
      height: 1664,
      cardRefNames: cardRefs4,
      cardLoras: [{ file: "../evil.safetensors", weight: 0.45 }],
    }),
  );
});

test("anima3.8b-wan 角色卡 tag 去重（含句号前末词）与人数词后/光影句前逗号插入（F-d324af9d0728）", () => {
  const cardRefs4 = [
    "yugang-card-deepseek-0123456789ab.jpg",
    "yugang-style-01-abcdef012345.jpg",
    "yugang-style-02-abcdef012345.jpg",
    "yugang-style-03-abcdef012345.jpg",
  ];
  const built = anima38bWanBackend.buildGraph({
    mode: "single",
    fast: false,
    hd: false,
    prompt: "1girl, blue hair. Soft warm afternoon sunlight filters through glass.",
    layoutPrompt: "Image 1 character sitting by a window.",
    width: 1200,
    height: 1600,
    seed: 123,
    cardRefNames: cardRefs4,
    cardPromptTags: ["aigirls（deepseek）, blue hair, whale print"],
  });
  const pos25 = String(built.graph["25"]?.inputs.text);
  assert.ok(
    pos25.includes("1girl, aigirls（deepseek）, whale print, blue hair. Soft warm afternoon sunlight filters through glass."),
    `unexpected pos25: ${pos25}`,
  );
  assert.equal(pos25.match(/blue hair/g)?.length ?? 0, 1, `blue hair 不得重复注入: ${pos25}`);
  assert.doesNotMatch(pos25, /glass\. aigirls/);
});
