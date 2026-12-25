import assert from "node:assert/strict";
import test from "node:test";
import type { PersonaStyleProfile } from "../src/prompt/index.ts";
import {
  buildStyleSamples,
  evaluateStyleGroup,
  renderStyleEvalReport,
  styleEvalLightSummary,
} from "../scripts/style-eval.ts";

const profile: PersonaStyleProfile = {
  lengthP50: 15,
  longRatio: 0.15,
  shortRatio: 0.3,
  tinyRatio: 0.1,
  multiMsgRatio: 0.25,
  rhetoricRatio: 0.1,
  metaphorRatio: 0.08,
  signatureRatio: 0.25,
  energyRatio: 0.25,
  particleRatio: 0.3,
  speakRate: 0.55,
  streakLimit: 3,
  signatureTokens: ["喵"],
};

test("evaluateStyleGroup：正确计算 energyRatio / particleRatio / speakRate / mediaRate 并防 0/0", () => {
  const samples = buildStyleSamples([
    { at: 1, chat: "qq:group:1", kind: "out", text: "好呀！太棒了" },
    { at: 2, chat: "qq:group:1", kind: "out", text: "知道了" },
    { at: 3, chat: "qq:group:1", kind: "out", text: "嗯嗯" },
    { at: 4, chat: "qq:group:1", kind: "out", text: "看看嘛" },
  ]);
  const g = evaluateStyleGroup(samples, profile, "qq:group:1", "gemini", {
    totalBeats: 20,
    spokeBeats: 11,
    expressiveMediaCount: 3,
  });
  assert.equal(g.energyRatio.actual, 0.25);
  assert.equal(g.energyRatio.target, 0.25);
  assert.equal(g.energyRatio.light, "green");
  assert.equal(g.particleRatio.actual, 0.5);
  assert.equal(g.particleRatio.target, 0.3);
  assert.equal(g.particleRatio.light, "yellow");
  assert.equal(g.speakRate?.actual, 11 / 20);
  assert.equal(g.speakRate?.target, 0.55);
  assert.equal(g.speakRate?.light, "green");
  assert.equal(g.mediaRate, 3 / 11);

  const reportText = renderStyleEvalReport({
    window: { fromDay: "2026-12-20", toDay: "2026-12-26", days: 7 },
    chatlogDir: "/tmp/chatlog",
    warnings: [],
    groups: [g],
  });
  assert.match(reportText, /情绪张力占比/);
  assert.match(reportText, /语气词占比/);
  assert.match(reportText, /自由拍开口率/);
  assert.match(reportText, /非文字表达率/);

  const summary = styleEvalLightSummary({
    window: { fromDay: "2026-12-20", toDay: "2026-12-26", days: 7 },
    chatlogDir: "/tmp/chatlog",
    warnings: [],
    groups: [g],
  });
  assert.ok(summary.green >= 2);
  assert.ok(summary.yellow >= 1);

  // 空样本 & spokeBeats === 0 防 NaN；未传 expressiveMediaCount 不渲染「非文字表达率」
  const empty = evaluateStyleGroup([], profile, "qq:group:1", "gemini", {
    totalBeats: 5,
    spokeBeats: 0,
    expressiveMediaCount: 0,
  });
  assert.equal(empty.energyRatio.actual, 0);
  assert.equal(empty.particleRatio.actual, 0);
  assert.equal(empty.mediaRate, 0);
  assert.equal(Number.isNaN(empty.speakRate?.actual ?? 0), false);

  const noMedia = evaluateStyleGroup(samples, profile, "qq:group:1", "gemini");
  assert.equal(noMedia.mediaRate, undefined);
  assert.equal(noMedia.speakRate, undefined);
  const noMediaText = renderStyleEvalReport({
    window: { fromDay: "2026-12-20", toDay: "2026-12-26", days: 7 },
    chatlogDir: "/tmp/chatlog",
    warnings: [],
    groups: [noMedia],
  });
  assert.doesNotMatch(noMediaText, /非文字表达率/);
});
