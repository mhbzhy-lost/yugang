/** 显式工作流 JSON 模板槽位渲染与全仓 54 份 JSON 防漂移守卫测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph } from "../src/tools/draw/engine.ts";
import {
  extractPromptSlotParts,
  LAYOUT_PROMPT_SLOT,
  PROMPT_SLOT,
  renderNegativeTemplate,
  renderPromptTemplate,
} from "../src/tools/draw/backends/anima-primitives.ts";
import { DRAW_BACKENDS } from "../src/tools/draw/backends/registry.ts";
import { KREA2_RAW_MODEL_FILE } from "../src/tools/draw/backends/krea2/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BACKENDS_DIR = join(ROOT, "src", "tools", "draw", "backends");

const SINGLE_FILES = ["single-fast.json", "single.json", "single-hd.json"] as const;
const MULTI_FILES = ["multi-fast.json", "multi.json", "multi-hd.json"] as const;
const ALL_SIX_FILES = [...SINGLE_FILES, ...MULTI_FILES] as const;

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

test("54 份显式工作流 JSON 全量守卫：精确文件集、0-LoRA 静态基线、零断链、红线与同模型跨档位防漂移", () => {
  let totalJsonFiles = 0;

  for (const [id, backend] of DRAW_BACKENDS) {
    const dir = join(BACKENDS_DIR, id);
    const jsonFiles = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const expected = [...(backend.capabilities.modes.multi ? ALL_SIX_FILES : SINGLE_FILES)].sort();
    assert.deepEqual(
      jsonFiles,
      expected,
      `后端 ${id} JSON 文件集合不匹配（严禁残留 workflow*.json / interaction-presets.json）`,
    );
    totalJsonFiles += jsonFiles.length;

    const negatives = new Set<string>();
    const positivePrefixes = new Set<string>();

    for (const file of jsonFiles) {
      const g = loadJson(id, file);
      assert.deepEqual(findBrokenLinks(g), [], `${id}/${file} 存在断链`);

      // 0-LoRA 静态基线：全部 51 份 JSON 不得含 LoRA 节点，302 全部 lora="None"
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
      const isFast = file.endsWith("-fast.json");
      const isMulti = file.startsWith("multi");
      assert.equal(g["95"] !== undefined, isHd, `${id}/${file} HD 节点 95 错位`);
      assert.equal(g["96"] !== undefined, isHd, `${id}/${file} HD 节点 96 错位`);
      assert.equal(g["97"] !== undefined, isHd, `${id}/${file} HD 节点 97 错位`);

      if (isFast || isMulti || id === "krea2") {
        assert.equal(g["213"], undefined, `${id}/${file} 不得含 FaceDetailer`);
      } else {
        assert.equal(g["213"]?.class_type, "FaceDetailer", `${id}/${file} 缺少 FaceDetailer`);
        assert.ok(Number(g["213"]?.inputs.denoise) <= 0.38, `${id}/${file} FaceDetailer denoise 超 0.38 红线`);
      }

      if (id === "anima3.8b" || id === "anima3.8b-wan" || id === "anima2b" || id === "anima2b-v30" || id === "anima3.8b-v30e25" || id === "anima2b-v30e25") {
        for (const node of Object.values(g)) {
          assert.notEqual(node.class_type, "ModelSamplingAuraFlow", `${id}/${file} 不得残留 ModelSamplingAuraFlow`);
        }
      }
      if (id === "anima3.8b-wan") {
        assert.equal(g["50"]?.class_type, "YugangDashScopeImage", `${id}/${file} 缺节点 50 YugangDashScopeImage`);
        assert.ok(String(g["50"]?.inputs.prompt).includes(LAYOUT_PROMPT_SLOT), `${id}/${file} 节点 50 缺 ${LAYOUT_PROMPT_SLOT}`);
      }
      if (id === "anima2b" || id === "anima2b-v30" || id === "anima2b-v30e25" || isMulti) {
        for (const node of Object.values(g)) {
          assert.notEqual(node.class_type, "HaDeSAnimaAttentionGuidance", `${id}/${file} 不得残留 HaDeS`);
        }
      }

      // 降噪红线（Stage 2a <= 0.40, Stage 2b <= 0.28）
      if (id !== "krea2") {
        const s2a = g["72"] ?? g["27"];
        assert.ok(s2a && Number(s2a.inputs.denoise) <= 0.4, `${id}/${file} Stage 2a denoise 超 0.40`);
        if (g["199"]) {
          assert.ok(Number(g["199"].inputs.denoise) <= 0.28, `${id}/${file} Stage 2b denoise 超 0.28`);
        }
      }

      // 同模型跨 JSON 负向与正向前缀一致性（排除 212 FaceDetailer 与 301 分角色节点）
      if (id !== "krea2") {
        const negNodes = file === "single-fast.json"
          ? [String(g["5"]?.inputs.text)]
          : isMulti
            ? [String(g["11"]?.inputs.negative_prompt), String(g["26"]?.inputs.text)]
            : [String(g["8"]?.inputs.text), String(g["26"]?.inputs.text)];
        for (const n of negNodes) negatives.add(n);

        const posNodes = file === "single-fast.json"
          ? [String(g["4"]?.inputs.text), String(g["71"]?.inputs.text)]
          : isMulti
            ? [String(g["11"]?.inputs.prompt), String(g["25"]?.inputs.text)]
            : [String(g["7"]?.inputs.text), String(g["25"]?.inputs.text)];
        for (const p of posNodes) {
          assert.ok(p.includes(PROMPT_SLOT), `${id}/${file} 主正向节点缺少 ${PROMPT_SLOT} 槽位`);
          positivePrefixes.add(extractPromptSlotParts(p).prefix);
        }
      }
    }

    if (id !== "krea2") {
      assert.equal(negatives.size, 1, `${id} 跨 JSON 负向基线发生漂移：${JSON.stringify([...negatives])}`);
      assert.equal(positivePrefixes.size, 1, `${id} 跨 JSON 正向质量前缀发生漂移：${JSON.stringify([...positivePrefixes])}`);
    }
  }

  assert.equal(totalJsonFiles, 54, `全仓显式工作流 JSON 总数必须为 54，实际 ${totalJsonFiles}`);
});

test("2.9B 四后端静态 JSON 逐字节同构守卫（屏蔽 unet_name 后 24 份两两一致）", () => {
  const maskUnet = (g: Graph): Graph => {
    const out = structuredClone(g);
    if (out["1"]?.inputs.unet_name) out["1"].inputs.unet_name = "<UNET>";
    return out;
  };
  for (const file of ALL_SIX_FILES) {
    const base = maskUnet(loadJson("anima2.9b", file));
    for (const peer of ["miaomiao-2.9b", "nova-2.9b", "hooch-2.9b"]) {
      assert.deepEqual(maskUnet(loadJson(peer, file)), base, `${peer}/${file} 与 anima2.9b/${file} 发生漂移`);
    }
  }
});

test("全 11 后端运行时无 {{PROMPT}} / {{LAYOUT_PROMPT}} 泄漏、零断链、0-LoRA 请求零 LoRA 节点", () => {
  const refInputName = `yugang-ref-${"c".repeat(36)}.png`;
  const twoParts = [{ text: "left girl" }, { text: "right girl" }];
  for (const [id, backend] of DRAW_BACKENDS) {
    const [width, height] = backend.ratioSizes["3:4"];
    const cases = [
      { mode: "single" as const, fast: false, hd: false, prompt: "" },
      { mode: "single" as const, fast: false, hd: true, prompt: "beach" },
      { mode: "fast" as const, fast: true, hd: false, prompt: "" },
      { mode: "ref" as const, fast: false, hd: false, prompt: "red dress", refInputName },
      { mode: "ref" as const, fast: false, hd: true, prompt: "red dress", refInputName },
      { mode: "ref" as const, fast: true, hd: false, prompt: "red dress", refInputName },
      ...(backend.capabilities.modes.multi
        ? [
            { mode: "multi" as const, fast: false, hd: false, prompt: "2girls", parts: twoParts },
            { mode: "multi" as const, fast: false, hd: true, prompt: "2girls", parts: twoParts },
            { mode: "multi" as const, fast: true, hd: false, prompt: "2girls", parts: twoParts },
          ]
        : []),
    ];
    for (const req of cases) {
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
