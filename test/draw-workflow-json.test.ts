/** 显式工作流 JSON 模板槽位渲染与全仓 39 份 JSON 防漂移守卫测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  extractPromptSlotParts,
  PROMPT_SLOT,
  renderNegativeTemplate,
  renderPromptTemplate,
} from "../src/tools/draw/backends/anima-primitives.ts";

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

test("renderPromptTemplate：保角色下划线、无 {{PROMPT}} 残留、支持前后缀覆盖与 bypass 落位、支持剥 score_*", () => {
  // 前缀型（如 v30）
  assert.equal(
    renderPromptTemplate("masterpiece, score_9, {{PROMPT}}", ["1girl, solo", "claude_girl, orange hair"]),
    "masterpiece, score_9, 1girl, solo, claude_girl, orange hair",
  );
  // 后缀型（如 V8）+ beforeSuffix（bypass 在尾部锚点之前）
  assert.equal(
    renderPromptTemplate("{{PROMPT}}, anime, official art, score_7", ["1girl, solo"], {
      beforeSuffix: ["sunlight"],
    }),
    "1girl, solo, sunlight, anime, official art, score_7",
  );
  // 2B/2.9B single：afterSuffix（bypass 在风格尾缀之后）
  assert.equal(
    renderPromptTemplate("masterpiece, {{PROMPT}}, detailed, film grain", ["1girl, solo"], {
      afterSuffix: ["sunset"],
    }),
    "masterpiece, 1girl, solo, detailed, film grain, sunset",
  );
  // 空 body / undefined：无 {{PROMPT}} 残留、无首尾多余逗号
  const emptyRes = renderPromptTemplate("masterpiece, {{PROMPT}}, anime", [undefined, "", "   "]);
  assert.equal(emptyRes, "masterpiece, anime");
  assert.ok(!emptyRes.includes("{{PROMPT}}"));
  // 显式清空前缀或后缀（兼容 promptProfile / ref 无尾缀）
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
  // stripScoreTags 剥离前缀与后缀中的 score_*，不动已预规范化的 body
  assert.equal(
    renderPromptTemplate("masterpiece, score_9, score_8, {{PROMPT}}, anime, score_7", ["claude_girl"], {
      stripScoreTags: true,
    }),
    "masterpiece, claude_girl, anime",
  );
});

test("renderNegativeTemplate：默认保留 JSON 基线追加 nbypass、支持 overrideBase 与 stripScoreTags", () => {
  const base = "worst quality, low quality, score_1, score_2, score_3, shiny skin";
  assert.equal(renderNegativeTemplate(base), base);
  assert.equal(renderNegativeTemplate(base, { nbypass: "extra_bad" }), `${base}, extra_bad`);
  assert.equal(
    renderNegativeTemplate(base, { overrideBase: "custom_neg, score_1", nbypass: "tail" }),
    "custom_neg, score_1, tail",
  );
  assert.equal(
    renderNegativeTemplate(base, { stripScoreTags: true, nbypass: "tail" }),
    "worst quality, low quality, shiny skin, tail",
  );
});
