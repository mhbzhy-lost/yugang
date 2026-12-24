import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeMatcher, normalizeExpect, type AttributedEntry } from "../scripts/itbed/assert.ts";
import { exitSummaryOf, resolveFauxDrawSidecars, shouldPassFauxDraw } from "../scripts/itbed/draw-sidecars.ts";
import { REPO_ROOT } from "../src/paths.ts";

describe("itbed 画图侧车编排决策", () => {
  it("驱动器：两个画图端点都透传真实地址时不再透传场景 fauxDraw", () => {
    assert.equal(shouldPassFauxDraw({ scenarioFauxDraw: true, comfyUrlOverride: "http://x:8188", localDrawLlmUrlOverride: "http://x:8895" }), false);
  });

  it("驱动器：只透传其一时仍透传 --faux-draw（launch 只拉起未覆盖的那个）", () => {
    assert.equal(shouldPassFauxDraw({ scenarioFauxDraw: true, comfyUrlOverride: "http://x:8188" }), true);
    assert.equal(shouldPassFauxDraw({ scenarioFauxDraw: true, localDrawLlmUrlOverride: "http://x:8895" }), true);
  });

  it("驱动器：显式 --faux-draw 优先于端点透传；场景未写 fauxDraw 则不透传", () => {
    assert.equal(shouldPassFauxDraw({ fauxDrawOverride: true, comfyUrlOverride: "http://x:8188", localDrawLlmUrlOverride: "http://x:8895" }), true);
    assert.equal(shouldPassFauxDraw({ scenarioFauxDraw: false, comfyUrlOverride: "http://x:8188" }), false);
    assert.equal(shouldPassFauxDraw({}), false);
  });

  it("launch：只拉起未被显式端点覆盖的 faux 侧车", () => {
    assert.deepEqual(resolveFauxDrawSidecars({ fauxDraw: true }), { comfy: true, localDrawLlm: true });
    assert.deepEqual(resolveFauxDrawSidecars({ fauxDraw: true, explicitComfyUrl: "http://x:8188" }), { comfy: false, localDrawLlm: true });
    assert.deepEqual(
      resolveFauxDrawSidecars({ fauxDraw: true, explicitComfyUrl: "http://x:8188", explicitLocalDrawLlmUrl: "http://x:8895" }),
      { comfy: false, localDrawLlm: false },
    );
    assert.deepEqual(resolveFauxDrawSidecars({ fauxDraw: false }), { comfy: false, localDrawLlm: false });
  });

  it("launch：收摊汇总只遍历实际启动过的进程", () => {
    const records = new Map<string, { code: number | null; signal: string | null }>([
      ["fish", { code: 0, signal: null }],
      ["napcat", { code: null, signal: "SIGTERM" }],
    ]);
    assert.equal(
      exitSummaryOf(["fish", "napcat", "comfy"], records),
      "fish: code=0；napcat: code=null signal=SIGTERM；comfy: 仍在运行",
    );
    assert.ok(!exitSummaryOf(["fish", "napcat", "sixty", "bili"], records).includes("model"));
  });
});

describe("chat-draw 真实回放场景出站图片断言", () => {
  const scenario = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/itbed/scenarios-real/chat-draw.json"), "utf8")) as {
    expects: unknown[];
  };
  const imageExpect = scenario.expects.map((raw) => normalizeExpect(raw)).find((spec) => spec.kind === "outbound" && spec.match?.kind === "text");

  it("场景含 image 段出站断言", () => {
    assert.ok(imageExpect, "chat-draw.json 须含图片出站文本断言");
  });

  it("3 次画图全 aborted、零图发出时断言失败（修假绿）", () => {
    const textOnly: AttributedEntry = {
      atMs: 1,
      text: JSON.stringify({ at: "t", action: "send_group_msg", params: { group_id: 424242, message: [{ type: "text", data: { text: "好的" } }] }, echo: "yg1" }),
      json: {},
    };
    const matcher = makeMatcher(imageExpect!.match!)!;
    assert.equal(matcher(textOnly), false);
  });

  it("faux / 真实 ComfyUI 同款 base64 image 段出站即通过", () => {
    const withImage: AttributedEntry = {
      atMs: 2,
      text: JSON.stringify({ at: "t", action: "send_group_msg", params: { group_id: 424242, message: [{ type: "image", data: { file: "base64://AAAA" } }] }, echo: "yg2" }),
      json: {},
    };
    const matcher = makeMatcher(imageExpect!.match!)!;
    assert.equal(matcher(withImage), true);
  });
});
