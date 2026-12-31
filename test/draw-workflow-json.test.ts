/** 显式工作流 JSON 模板槽位渲染与全仓显式 JSON 防漂移守卫测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph, Node } from "../src/tools/draw/engine.ts";
import {
  extractPromptSlotParts,
  LAYOUT_PROMPT_SLOT,
  PROMPT_SLOT,
  renderNegativeTemplate,
  renderPromptTemplate,
} from "../src/tools/draw/backends/anima-primitives.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import {
  RATIO_SIZES as ANIMA2B_V30_RATIO_SIZES,
  validateAnima2bV30AccelInvariants,
  validateAnima2bV30SingleStage,
} from "../src/tools/draw/backends/anima2b-v30/index.ts";
import type { DrawBackend, DrawBuildRequest } from "../src/tools/draw/backends/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BACKENDS_DIR = join(ROOT, "src", "tools", "draw", "backends");

/** krea2 Hybrid Stage 1（Raw）所用模型文件（工作流 JSON 唯一事实源）。 */
const KREA2_RAW_MODEL_FILE = "krea2_anime_tuned_raw_fp8_scaled.safetensors";

const SINGLE_FILES = ["single-fast.json", "single.json", "single-hd.json"] as const;
const MULTI_FILES = ["multi-fast.json", "multi.json", "multi-hd.json"] as const;
const ALL_SIX_FILES = [...SINGLE_FILES, ...MULTI_FILES] as const;

/** 仅 1 份 single.json、无 FaceDetailer 的单模板后端（不支持 fast / hd / multi）。 */
const NO_FACEDETAILER_SINGLE_BACKENDS: ReadonlySet<string> = new Set(["anima2b-v30"]);

/** 按 capabilities 推导每个后端目录必须恰好存在的显式 JSON 文件集（严禁多出或缺失）。 */
function expectedJsonFiles(backend: DrawBackend): string[] {
  const { modes, hd, characterCards } = backend.capabilities;
  const files: string[] = ["single.json"];
  if (modes.chat) files.push("single-chat.json");
  if (modes.fast) files.push("single-fast.json");
  if (hd) files.push("single-hd.json");
  if (characterCards) {
    files.push("card.json");
    if (hd) files.push("card-hd.json");
  }
  if (modes.multi) {
    files.push("multi.json");
    if (modes.fast) files.push("multi-fast.json");
    if (hd) files.push("multi-hd.json");
  }
  return files.sort();
}

function findBrokenLinks(g: Graph): string[] {
  const broken: string[] = [];
  for (const [id, node] of Object.entries(g)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && typeof value[0] === "string" && g[value[0]] === undefined) {
        broken.push(`${id}.${key} -> ${value[0]}`);
      }
    }
  }
  return broken;
}

function loadJson(backendId: string, filename: string): Graph {
  return JSON.parse(readFileSync(join(BACKENDS_DIR, backendId, filename), "utf8")) as Graph;
}

/** 正文槽位文本：CLIPTextEncode 用 inputs.text，anima3.8b-q35 的 AnimaQ35V3Prompt 用 inputs.prompt。 */
function promptTextOf(node: Node | undefined): unknown {
  return node?.inputs.text ?? node?.inputs.prompt;
}

test("extractPromptSlotParts：精确拆分四类 {{PROMPT}} 模板形态", () => {
  assert.equal(PROMPT_SLOT, "{{PROMPT}}");
  assert.deepEqual(extractPromptSlotParts("masterpiece, {{PROMPT}}, anime"), {
    prefix: "masterpiece",
    suffix: "anime",
  });
  assert.deepEqual(extractPromptSlotParts("masterpiece, best quality, {{PROMPT}}"), {
    prefix: "masterpiece, best quality",
    suffix: "",
  });
  assert.deepEqual(extractPromptSlotParts("{{PROMPT}}, anime, official art, score_7"), {
    prefix: "",
    suffix: "anime, official art, score_7",
  });
  assert.deepEqual(extractPromptSlotParts("masterpiece, best quality, "), {
    prefix: "masterpiece, best quality",
    suffix: "",
  });
});

test("renderPromptTemplate：保角色下划线、无 {{PROMPT}} 残留、支持前后缀覆盖与直通词落位、支持剥 score_*", () => {
  assert.equal(
    renderPromptTemplate("masterpiece, score_9, {{PROMPT}}", ["1girl, solo", "claude_girl, orange hair"]),
    "masterpiece, score_9, 1girl, solo, claude_girl, orange hair",
  );
  assert.equal(
    renderPromptTemplate("{{PROMPT}}, anime, official art, score_7", ["1girl, solo"], {
      beforeSuffix: ["sunlight"],
    }),
    "1girl, solo, sunlight, anime, official art, score_7",
  );
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}", ["1girl, solo"], { afterPrefix: ["sunlight"] }),
    "masterpiece, sunlight, 1girl, solo",
  );
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}, detailed", ["1girl, solo"], { afterPrefix: ["sunlight"], beforeSuffix: ["sunset"] }),
    "masterpiece, sunlight, 1girl, solo, sunset, detailed",
  );
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}, detailed, film grain", ["1girl, solo"], {
      afterSuffix: ["sunset"],
    }),
    "masterpiece, 1girl, solo, detailed, film grain, sunset",
  );
  const emptyRes = renderPromptTemplate("masterpiece, {{PROMPT}}, anime", [undefined, "", "   "]);
  assert.equal(emptyRes, "masterpiece, anime");
  assert.ok(!emptyRes.includes("{{PROMPT}}"));
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}, detailed, film grain", ["red dress"], {
      suffixOverride: "",
    }),
    "masterpiece, red dress",
  );
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}, anime", ["red dress"], {
      prefixOverride: "",
    }),
    "red dress, anime",
  );
  assert.equal(
    renderPromptTemplate("masterpiece, score_9, score_8, {{PROMPT}}, anime, score_7", ["claude_girl"], {
      stripScoreTags: true,
    }),
    "masterpiece, claude_girl, anime",
  );
});

test("renderNegativeTemplate：默认保留 JSON 基线追加 neg 直通词、支持 overrideBase 与 stripScoreTags", () => {
  const base = "worst quality, low quality, score_1, score_2, score_3, shiny skin";
  assert.equal(renderNegativeTemplate(base), base);
  assert.equal(renderNegativeTemplate(base, { neg: "extra_bad" }), `${base}, extra_bad`);
  assert.equal(
    renderNegativeTemplate(base, { overrideBase: "custom_neg, score_1", neg: "tail" }),
    "custom_neg, score_1, tail",
  );
  assert.equal(
    renderNegativeTemplate(base, { stripScoreTags: true, neg: "tail" }),
    "worst quality, low quality, shiny skin, tail",
  );
});

test("全量显式工作流 JSON 守卫：按 capabilities 推导的精确文件集、0-LoRA 静态基线、零断链、红线与同模型跨档位防漂移", () => {
  let totalJsonFiles = 0;

  for (const [id, backend] of DRAW_BACKENDS) {
    const dir = join(BACKENDS_DIR, id);
    const jsonFiles = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const expected = expectedJsonFiles(backend);
    assert.deepEqual(
      jsonFiles,
      expected,
      `后端 ${id} JSON 文件集合不匹配（必须恰好等于 capabilities 推导集，严禁残留 workflow*.json / interaction-presets.json）`,
    );
    totalJsonFiles += jsonFiles.length;

    const negatives = new Set<string>();
    const positivePrefixes = new Set<string>();

    for (const file of jsonFiles) {
      const g = loadJson(id, file);
      assert.deepEqual(findBrokenLinks(g), [], `${id}/${file} 存在断链`);

      // 0-LoRA 静态基线：全部 52 份 JSON 不得含 LoRA 节点，302 全部 lora="None"
      for (const [nid, node] of Object.entries(g)) {
        assert.notEqual(node.class_type, "LoraLoader", `${id}/${file} 节点 ${nid} 严禁含静态 LoraLoader`);
        assert.notEqual(node.class_type, "AnimaLoRARemapTagLoader", `${id}/${file} 节点 ${nid} 严禁含静态 Remap LoRA`);
      }
      if (g["302"]) {
        for (const [k, v] of Object.entries(g["302"].inputs)) {
          if (/^character\d+_lora$/.test(k)) {
            assert.equal(v, "None", `${id}/${file} 节点 302.${k} 必须为 0-LoRA 基线 "None"`);
          }
        }
      }

      // 主 UNETLoader 与 defaultModelFile 一致（krea2 单独检查 10=Turbo、非 fast 1=Raw）
      if (id === "krea2") {
        assert.equal(g["10"]?.inputs.unet_name, backend.defaultModelFile, `${id}/${file} Turbo UNET 漂移`);
        if (file === "single-fast.json") {
          assert.equal(g["1"], undefined, "krea2/single-fast.json 不得含 Raw UNET 1");
        } else {
          assert.equal(g["1"]?.inputs.unet_name, KREA2_RAW_MODEL_FILE, `${id}/${file} Raw UNET 漂移`);
        }
      } else {
        assert.equal(g["1"]?.inputs.unet_name, backend.defaultModelFile, `${id}/${file} UNET 漂移`);
      }

      // HD / FaceDetailer / HaDeS / AuraFlow 拓扑红线
      const isHd = file.endsWith("-hd.json");
      const isChat = file === "single-chat.json";
      const isFast = file.endsWith("-fast.json");
      const isMulti = file.startsWith("multi");
      const isNoFaceDetailerSingle = NO_FACEDETAILER_SINGLE_BACKENDS.has(id);
      assert.equal(g["95"] !== undefined, isHd, `${id}/${file} HD 节点 95 错位`);
      assert.equal(g["96"] !== undefined, isHd, `${id}/${file} HD 节点 96 错位`);
      assert.equal(g["97"] !== undefined, isHd, `${id}/${file} HD 节点 97 错位`);

      if (isChat || isFast || isMulti || id === "krea2" || isNoFaceDetailerSingle) {
        assert.equal(g["213"], undefined, `${id}/${file} 不得含 FaceDetailer`);
      } else {
        assert.equal(g["213"]?.class_type, "FaceDetailer", `${id}/${file} 缺少 FaceDetailer`);
        assert.ok(Number(g["213"]?.inputs.denoise) <= 0.38, `${id}/${file} FaceDetailer denoise 超 0.38 红线`);
      }

      if (id === "anima3.8b" || id === "anima3.8b-wan" || id === "anima2b" || id === "anima3.8b-v30e25" || id === "anima2b-v30e25" || id === "glossline-3.8b" || id === "anima3.8b-q35") {
        for (const node of Object.values(g)) {
          assert.notEqual(node.class_type, "ModelSamplingAuraFlow", `${id}/${file} 不得残留 ModelSamplingAuraFlow`);
        }
      }
      if (id === "anima3.8b-wan") {
        assert.equal(g["50"]?.class_type, "YugangDashScopeImage", `${id}/${file} 缺节点 50 YugangDashScopeImage`);
        assert.ok(String(g["50"]?.inputs.prompt).includes(LAYOUT_PROMPT_SLOT), `${id}/${file} 节点 50 缺 ${LAYOUT_PROMPT_SLOT}`);
      }
      if (id === "anima2b" || id === "anima2b-v30" || id === "anima2b-v30e25" || id === "anima3.8b-q35" || isMulti) {
        for (const node of Object.values(g)) {
          assert.notEqual(node.class_type, "HaDeSAnimaAttentionGuidance", `${id}/${file} 不得残留 HaDeS`);
        }
      }

      // 降噪红线（Stage 2a <= 0.40, Stage 2b <= 0.28）
      if (isChat) {
        assert.equal(g["72"], undefined, `${id}/${file} 单阶段 chat 不得含 Stage 2a 节点 72`);
        assert.equal(g["27"], undefined, `${id}/${file} 单阶段 chat 不得含 Stage 2a 节点 27`);
      } else if (id === "anima3.8b-q35" && isFast) {
        // Q35 快速档仅 Stage 1：整条 Stage 2a 放大重绘链（21–28）已下线，无第二采样器
        for (const nodeId of ["21", "22", "23", "24", "27", "28"]) {
          assert.equal(g[nodeId], undefined, `${id}/${file} 仅 Stage 1 快速档不得含 Stage 2a 节点 ${nodeId}`);
        }
      } else if (id !== "krea2") {
        const s2a = g["72"] ?? g["27"];
        assert.ok(s2a && Number(s2a.inputs.denoise) <= 0.4, `${id}/${file} Stage 2a denoise 超 0.40`);
        if (g["199"]) {
          assert.ok(Number(g["199"].inputs.denoise) <= 0.28, `${id}/${file} Stage 2b denoise 超 0.28`);
        }
      }

      // 同模型跨 JSON 负向与正向前缀一致性（排除 212 FaceDetailer 与 301 分角色节点；单阶段直出后端只有 7 / 8 两个编码节点）
      if (id !== "krea2") {
        const negNodes = isChat
          ? [promptTextOf(g["5"])]
          : file === "single-fast.json"
            ? [promptTextOf(g["5"]), promptTextOf(g["8"])]
            : isMulti
              ? [g["11"]?.inputs.negative_prompt, promptTextOf(g["26"])]
              : [promptTextOf(g["8"]), promptTextOf(g["26"])];
        for (const n of negNodes) if (n !== undefined) negatives.add(String(n));

        const posNodes = isChat
          ? [promptTextOf(g["4"])]
          : file === "single-fast.json"
            ? [promptTextOf(g["4"]), promptTextOf(g["71"]), promptTextOf(g["7"])]
            : isMulti
              ? [g["11"]?.inputs.prompt, promptTextOf(g["25"])]
              : [promptTextOf(g["7"]), promptTextOf(g["25"])];
        for (const p of posNodes) {
          if (p === undefined) continue;
          assert.ok(String(p).includes(PROMPT_SLOT), `${id}/${file} 主正向节点缺少 ${PROMPT_SLOT} 槽位`);
          positivePrefixes.add(extractPromptSlotParts(String(p)).prefix);
        }
      }
    }

    // anima3.8b-q35 允许按档位独立调正负词（每档 JSON 自身即完整事实源）：节点仍照常收齐做槽位守卫，但不做跨档正负词一致性断言
    if (id !== "krea2" && id !== "anima3.8b-q35") {
      assert.equal(negatives.size, 1, `${id} 跨 JSON 负向基线发生漂移：${JSON.stringify([...negatives])}`);
      assert.equal(positivePrefixes.size, 1, `${id} 跨 JSON 正向质量前缀发生漂移：${JSON.stringify([...positivePrefixes])}`);
    }
  }

  assert.ok(totalJsonFiles > 0, `全仓显式工作流 JSON 总数必须大于 0，实际 ${totalJsonFiles}`);
});

test("2.9B 五后端静态 JSON 逐字节同构守卫（屏蔽 unet_name 后两两一致）", () => {
  const maskUnet = (g: Graph): Graph => {
    const out = structuredClone(g);
    if (out["1"]?.inputs.unet_name) out["1"].inputs.unet_name = "<UNET>";
    return out;
  };
  for (const file of ALL_SIX_FILES) {
    const base = maskUnet(loadJson("anima2.9b", file));
    for (const peer of ["miaomiao-2.9b", "nova-2.9b", "hooch-2.9b", "nova-reorange-2.9b"]) {
      assert.deepEqual(maskUnet(loadJson(peer, file)), base, `${peer}/${file} 与 anima2.9b/${file} 发生漂移`);
    }
  }
});

/** 按 capabilities 推导运行时用例：fast / hd / ref / multi 仅在后端声明支持时才纳入（宽高由调用方按 3:4 补齐）。 */
function runtimeCases(backend: DrawBackend, refInputName: string, twoParts: readonly { text: string }[]): Omit<DrawBuildRequest, "width" | "height">[] {
  const { modes, hd, characterCards } = backend.capabilities;
  const cases: Omit<DrawBuildRequest, "width" | "height">[] = [{ mode: "single", fast: false, hd: false, prompt: "" }];
  if (hd) cases.push({ mode: "single", fast: false, hd: true, prompt: "beach" });
  if (modes.chat) cases.push({ mode: "chat", fast: true, hd: false, prompt: "" });
  if (modes.fast) cases.push({ mode: "fast", fast: true, hd: false, prompt: "" });
  if (characterCards) {
    const cardRefNames = [
      "yugang-card-claude-0123456789ab.jpg",
      "yugang-style-01-abcdef012345.jpg",
      "yugang-style-02-abcdef012345.jpg",
      "yugang-style-03-abcdef012345.jpg",
    ];
    cases.push({ mode: "single", fast: false, hd: false, prompt: "1girl", layoutPrompt: "Girl smiling", cardRefNames });
    if (hd) cases.push({ mode: "single", fast: false, hd: true, prompt: "1girl", layoutPrompt: "Girl smiling", cardRefNames });
    if (modes.fast) cases.push({ mode: "fast", fast: true, hd: false, prompt: "1girl", layoutPrompt: "Girl smiling", cardRefNames });
  }
  if (modes.ref) {
    cases.push({ mode: "ref", fast: false, hd: false, prompt: "red dress", refInputName });
    if (hd) cases.push({ mode: "ref", fast: false, hd: true, prompt: "red dress", refInputName });
    if (modes.fast) cases.push({ mode: "ref", fast: true, hd: false, prompt: "red dress", refInputName });
  }
  if (modes.multi) {
    cases.push({ mode: "multi", fast: false, hd: false, prompt: "2girls", parts: twoParts });
    if (hd) cases.push({ mode: "multi", fast: false, hd: true, prompt: "2girls", parts: twoParts });
    if (modes.fast) cases.push({ mode: "multi", fast: true, hd: false, prompt: "2girls", parts: twoParts });
  }
  return cases;
}

test("全部后端运行时无 {{PROMPT}} / {{LAYOUT_PROMPT}} 泄漏、零断链、0-LoRA 请求零 LoRA 节点", () => {
  const refInputName = `yugang-ref-${"c".repeat(36)}.png`;
  const twoParts = [{ text: "left girl" }, { text: "right girl" }];
  for (const [id, backend] of DRAW_BACKENDS) {
    const [width, height] = backend.ratioSizes["3:4"];
    for (const req of runtimeCases(backend, refInputName, twoParts)) {
      const built = backend.buildGraph({ ...req, width, height });
      assert.deepEqual(findBrokenLinks(built.graph), [], `${id} ${req.mode}(fast=${req.fast},hd=${req.hd}) 断链`);
      for (const [nid, node] of Object.entries(built.graph)) {
        assert.notEqual(node.class_type, "LoraLoader", `${id} 0-LoRA 不得出现 LoraLoader (${nid})`);
        assert.notEqual(node.class_type, "AnimaLoRARemapTagLoader", `${id} 0-LoRA 不得出现 Remap LoRA (${nid})`);
        for (const val of Object.values(node.inputs)) {
          if (typeof val === "string") {
            assert.ok(!val.includes(PROMPT_SLOT), `${id} ${req.mode} 节点 ${nid} 泄漏 ${PROMPT_SLOT}: ${val}`);
            assert.ok(!val.includes(LAYOUT_PROMPT_SLOT), `${id} ${req.mode} 节点 ${nid} 泄漏 ${LAYOUT_PROMPT_SLOT}: ${val}`);
          }
        }
      }
    }
  }
});

test("anima2b-v30 单阶段直出守卫（正向）：single.json 仅 10 个节点、唯一 KSampler er_sde / beta / 32 步 / cfg 4 / denoise 1、~1.45 MP 且 16 对齐画布", () => {
  const backend = DRAW_BACKENDS.get("anima2b-v30")!;
  assert.deepEqual(backend.capabilities, {
    modes: { single: true, fast: false, ref: true, multi: false },
    hd: false,
    styleModes: ["single", "ref"],
    framing: false,
    spacing: false,
    layout: false,
    placement: false,
  });
  assert.equal(backend.extraModelFileFields, undefined, "单阶段直出无 UltralyticsDetectorProvider，不得再声明额外模型字段");

  const g = loadJson("anima2b-v30", "single.json");
  assert.deepEqual(
    Object.keys(g).sort((a, b) => Number(a) - Number(b)),
    ["1", "2", "3", "7", "8", "10", "11", "14", "23", "24", "25", "26", "27", "28", "38", "98"],
  );
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(g));
  assert.doesNotThrow(() => validateAnima2bV30AccelInvariants(g));
  assert.deepEqual(findBrokenLinks(g), []);
  assert.deepEqual(g["1"], { class_type: "UNETLoader", inputs: { unet_name: "oneObsessionAnima_v30.safetensors", weight_dtype: "default" } });
  assert.deepEqual(g["2"], {
    class_type: "CLIPLoader",
    inputs: { clip_name: "qwen_3_06b_base.safetensors", type: "stable_diffusion", device: "default" },
  });
  assert.deepEqual(g["3"], { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } });
  assert.equal(g["901"], undefined);
  assert.deepEqual(g["98"], { class_type: "ModelSamplingAuraFlow", inputs: { model: ["1", 0], shift: 3.5 } });
  assert.deepEqual(g["7"].inputs.clip, ["2", 0]);
  assert.deepEqual(g["8"].inputs.clip, ["2", 0]);
  const expectedPos = `masterpiece, best quality, amazing quality, absurdres, highres, (flat colors:0.5), ${PROMPT_SLOT}`;
  const expectedNeg = "low quality, worst quality, score_1, score_2, score_3, old, early, pubic hair, shiny skin, mature female";
  assert.equal(String(g["7"].inputs.text), expectedPos);
  assert.equal(String(g["8"].inputs.text), expectedNeg);
  assert.deepEqual(g["10"], { class_type: "EmptySD3LatentImage", inputs: { width: 1056, height: 1408, batch_size: 1 } });
  assert.deepEqual(g["11"], {
    class_type: "KSampler",
    inputs: {
      model: ["98", 0],
      positive: ["7", 0],
      negative: ["8", 0],
      latent_image: ["10", 0],
      seed: 1234567,
      steps: 40,
      cfg: 4.5,
      sampler_name: "er_sde",
      scheduler: "beta",
      denoise: 1,
    },
  });
  assert.deepEqual(g["14"], { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["3", 0] } });
  assert.deepEqual(g["23"], { class_type: "ImageScaleBy", inputs: { image: ["14", 0], upscale_method: "lanczos", scale_by: 1.2 } });
  assert.deepEqual(g["24"], { class_type: "VAEEncode", inputs: { pixels: ["23", 0], vae: ["3", 0] } });
  assert.deepEqual(g["25"], { class_type: "CLIPTextEncode", inputs: { text: expectedPos, clip: ["2", 0] } });
  assert.deepEqual(g["26"], { class_type: "CLIPTextEncode", inputs: { text: expectedNeg, clip: ["2", 0] } });
  assert.deepEqual(g["27"], {
    class_type: "KSampler",
    inputs: {
      model: ["98", 0],
      positive: ["25", 0],
      negative: ["26", 0],
      latent_image: ["24", 0],
      seed: 1234568,
      steps: 8,
      cfg: 4.5,
      sampler_name: "er_sde",
      scheduler: "beta",
      denoise: 0.3,
    },
  });
  assert.deepEqual(g["28"], { class_type: "VAEDecode", inputs: { samples: ["27", 0], vae: ["3", 0] } });
  assert.deepEqual(g["38"], { class_type: "SaveImage", inputs: { images: ["28", 0], filename_prefix: "interaction/single-haystack/final" } });
  for (const node of Object.values(g)) {
    for (const banned of ["PatchSageAttention", "AnimaFirstBlockCache", "FaceDetailer", "UltralyticsDetectorProvider", "UpscaleModelLoader", "ImageUpscaleWithModel", "HaDeSAnimaAttentionGuidance"]) {
      assert.notEqual(node.class_type, banned, `single.json 不得含 ${banned}`);
    }
  }

  // 画布：~1.43–1.49 MP，全部 16 的倍数，且与 JSON 预置 3:4（1056×1408）一致
  assert.deepEqual([...ANIMA2B_V30_RATIO_SIZES["3:4"]], [1056, 1408]);
  for (const [ratio, [w, h]] of Object.entries(ANIMA2B_V30_RATIO_SIZES)) {
    assert.equal(w % 16, 0, `${ratio} width ${w} must be multiple of 16`);
    assert.equal(h % 16, 0, `${ratio} height ${h} must be multiple of 16`);
    const mp = (w * h) / 1e6;
    assert.ok(mp >= 1.4 && mp <= 1.5, `${ratio} ${w}x${h} = ${mp.toFixed(3)} MP 超出 ~1.45 MP 画布`);
  }
  assert.deepEqual(ANIMA2B_V30_RATIO_SIZES["9:19.5"], [816, 1760]);

  // 运行时：single / ref 均由 SINGLE_TEMPLATE 派生
  const refInputName = `yugang-ref-${"c".repeat(36)}.png`;
  const single = backend.buildGraph({ mode: "single", fast: false, hd: false, prompt: "1girl, solo, smile", width: 1056, height: 1408, seed: 42 });
  assert.equal(single.outputNode, "38");
  assert.equal(single.outputType, "output");
  assert.deepEqual(single.stageMap, { sketch: ["14", "23"], refine: ["23", "27"] });
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(single.graph));
  assert.deepEqual(single.graph["98"]!.inputs.model, ["1", 0]);
  assert.deepEqual(single.graph["11"]!.inputs.model, ["98", 0]);
  assert.deepEqual(single.graph["27"]!.inputs.model, ["98", 0]);
  const ref = backend.buildGraph({ mode: "ref", fast: false, hd: false, prompt: "red dress", width: 1056, height: 1408, seed: 42, refInputName });
  assert.equal(ref.outputNode, "9");
  assert.equal(ref.outputType, "temp");
  assert.doesNotThrow(() => validateAnima2bV30SingleStage(ref.graph));
  assert.deepEqual(ref.graph["19"], { class_type: "LoadImage", inputs: { image: refInputName } });
  assert.deepEqual(ref.graph["20"], { class_type: "VAEEncode", inputs: { pixels: ["19", 0], vae: ["3", 0] } });
  assert.equal(ref.graph["10"], undefined);
  assert.equal(ref.graph["38"], undefined);
  assert.deepEqual(ref.graph["11"]!.inputs.latent_image, ["20", 0]);
  assert.equal(ref.graph["11"]!.inputs.denoise, 0.45);
});

test("anima2b-v30 单阶段直出守卫（反向）：fast / hd / multi 明确 throw；残留 902 / Stage 2a / FaceDetailer / HD / 第二个 KSampler 即契约失败", () => {
  const backend = DRAW_BACKENDS.get("anima2b-v30")!;
  const base = { prompt: "1girl, solo, smile", width: 1056, height: 1408 } as const;
  const refInputName = `yugang-ref-${"c".repeat(36)}.png`;
  assert.throws(() => backend.buildGraph({ ...base, mode: "fast", fast: true, hd: false }), /unsupported draw mode: fast/);
  assert.throws(() => backend.buildGraph({ ...base, mode: "single", fast: true, hd: false }), /unsupported draw option: fast/);
  assert.throws(() => backend.buildGraph({ ...base, mode: "ref", fast: true, hd: false, refInputName }), /unsupported draw option: fast/);
  assert.throws(() => backend.buildGraph({ ...base, mode: "single", fast: false, hd: true }), /unsupported draw option: hd/);
  assert.throws(() => backend.buildGraph({ ...base, mode: "ref", fast: false, hd: true, refInputName }), /unsupported draw option: hd/);
  assert.throws(() => backend.buildGraph({ ...base, mode: "multi", fast: false, hd: false }), /unsupported draw mode: multi/);

  // 单模板两阶段契约：注入任一被禁节点 / 类型、第三个 KSampler 或超 denoise 红线必须被拦
  const clean = loadJson("anima2b-v30", "single.json");
  for (const id of ["901", "902", "12", "21", "22", "95", "96", "97", "210", "211", "212", "213"]) {
    const drifted = structuredClone(clean);
    drifted[id] = { class_type: "PreviewImage", inputs: { images: ["28", 0] } };
    assert.throws(() => validateAnima2bV30SingleStage(drifted), new RegExp(`node ${id} must be removed`), `节点 ${id} 残留必须被拦`);
  }
  for (const [cls, inputs] of [
    ["PatchSageAttention", { model: ["1", 0], backend: "sage" }],
    ["AnimaFirstBlockCache", { model: ["1", 0] }],
    ["FaceDetailer", { model: ["1", 0] }],
    ["UltralyticsDetectorProvider", { model_name: "bbox/face_yolov8m.pt" }],
    ["UpscaleModelLoader", { model_name: "4x-AnimeSharp.safetensors" }],
    ["ImageUpscaleWithModel", { upscale_model: ["21", 0], image: ["14", 0] }],
  ] as const) {
    const drifted = structuredClone(clean);
    drifted["999"] = { class_type: cls, inputs };
    assert.throws(() => validateAnima2bV30SingleStage(drifted), new RegExp(`999 ${cls} must be removed`), `${cls} 残留必须被拦`);
  }
  const thirdSampler = structuredClone(clean);
  thirdSampler["72"] = { class_type: "KSampler", inputs: { ...clean["27"]!.inputs, denoise: 0.3 } };
  assert.throws(() => validateAnima2bV30SingleStage(thirdSampler), /exactly two KSamplers/);
  const overDenoise = structuredClone(clean);
  overDenoise["27"]!.inputs.denoise = 0.45;
  assert.throws(() => validateAnima2bV30SingleStage(overDenoise), /Stage 2a denoise > 0.40/);
  const fb = structuredClone(clean);
  fb["902"] = { class_type: "AnimaFirstBlockCache", inputs: { model: ["1", 0] } };
  assert.throws(() => validateAnima2bV30AccelInvariants(fb), /AnimaFirstBlockCache must be removed/);
  const sage = structuredClone(clean);
  sage["901"] = { class_type: "PatchSageAttention", inputs: { model: ["1", 0], backend: "sage" } };
  assert.throws(() => validateAnima2bV30AccelInvariants(sage), /PatchSageAttention must be removed/);
  const noShift = structuredClone(clean);
  delete noShift["98"];
  assert.throws(() => validateAnima2bV30AccelInvariants(noShift), /must be ModelSamplingAuraFlow/);
});
