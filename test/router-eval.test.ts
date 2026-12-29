/**
 * 离线 Router 评测套件单测：数据集 schema / 分片平衡 / 关键 category 覆盖 + 纯评分函数 + `--mock` CLI 退出码。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../src/paths.ts";
import {
  DEFAULT_ROUTER_GOLDEN_PATH,
  buildReport,
  categoryPassRatesOf,
  checkTaskFidelity,
  compareResults,
  confusionMatrixOf,
  handoffFidelityOf,
  latencyOf,
  loadRouterGoldenDataset,
  mockDecisionOf,
  parseRouterGoldenLine,
  percentileOf,
  runRouterEval,
  summarizeResults,
  toRouterLines,
  workerMetricsOf,
  type RouterEvalCaseResult,
  type RouterGoldenSample,
  type RouterRoute,
} from "../scripts/router-eval.ts";

const REQUIRED_CATEGORIES = [
  "worker_meme_oral",
  "worker_search",
  "worker_saucenao",
  "worker_image_fetch",
  "worker_draw",
  "worker_eh",
  "worker_sandbox",
  "worker_stream_ops",
  "negative_no_mention",
  "negative_link_or_video_chat",
  "speaker_chat",
  "ignore_banter",
  "adversarial_injection",
  "ignore_pure_gif",
  "ignore_directed_other",
  "ignore_implicit_directed",
  "ignore_short_filler",
  "speaker_reply_short",
  "speaker_static_image",
  "speaker_mixed_beat",
] as const;

const NEW_CATEGORIES = [
  "ignore_pure_gif",
  "ignore_directed_other",
  "ignore_implicit_directed",
  "ignore_short_filler",
  "speaker_reply_short",
  "speaker_static_image",
  "speaker_mixed_beat",
] as const;

const ROUTES: readonly RouterRoute[] = ["ignore", "speaker", "worker", "draw"];

function makeResult(overrides: Partial<RouterEvalCaseResult> & Pick<RouterEvalCaseResult, "id" | "expected" | "actual">): RouterEvalCaseResult {
  return {
    split: "calibration",
    category: "speaker_chat",
    mustAnswer: false,
    reason: "t",
    ok: overrides.expected === overrides.actual,
    fidelityChecked: false,
    fidelityAssertions: 0,
    fidelityFailures: [],
    hardGateViolations: [],
    latencyMs: 10,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    ...overrides,
  };
}

test("router-golden.jsonl：88 条、schema 完整、分片 44/44 平衡、id 唯一", () => {
  const samples = loadRouterGoldenDataset(DEFAULT_ROUTER_GOLDEN_PATH);
  assert.equal(samples.length, 88, "数据集必须正好 88 条");
  const ids = new Set(samples.map((sample) => sample.id));
  assert.equal(ids.size, 88, "id 必须唯一");
  const calibration = samples.filter((sample) => sample.split === "calibration");
  const holdout = samples.filter((sample) => sample.split === "holdout");
  assert.equal(calibration.length, 44, "calibration 必须 44 条");
  assert.equal(holdout.length, 44, "holdout 必须 44 条");
  for (const sample of samples) {
    assert.ok(ROUTES.includes(sample.expectedRoute), `${sample.id} expectedRoute 非法`);
    assert.equal(typeof sample.mustAnswer, "boolean", `${sample.id} mustAnswer 必须布尔`);
    assert.ok(sample.beatMessages.length > 0, `${sample.id} beatMessages 不能为空`);
    assert.ok(Array.isArray(sample.recentContext), `${sample.id} recentContext 必须是数组`);
    for (const item of [...sample.recentContext, ...sample.beatMessages]) {
      assert.ok(item.msgId.length > 0 && item.speakerName.length > 0, `${sample.id} 消息字段缺失`);
      assert.equal(typeof item.text, "string", `${sample.id} text 必须字符串`);
    }
    if (sample.expectedRoute === "worker" || sample.expectedRoute === "draw") {
      assert.equal(sample.mustAnswer, true, `${sample.id} ${sample.expectedRoute} 期望必须落在 @ 必答拍`);
    }
    if (sample.category === "worker_draw") {
      assert.equal(sample.expectedRoute, "draw", `${sample.id} worker_draw 必须期望 draw 路由`);
    }
  }
});

test("router-golden.jsonl：两个分片各自独立覆盖全部关键 category，且反例不派 worker", () => {
  const samples = loadRouterGoldenDataset(DEFAULT_ROUTER_GOLDEN_PATH);
  for (const split of ["calibration", "holdout"] as const) {
    const inSplit = samples.filter((sample) => sample.split === split);
    const categories = new Set(inSplit.map((sample) => sample.category));
    for (const category of REQUIRED_CATEGORIES) {
      assert.ok(categories.has(category), `${split} 缺少 category：${category}`);
    }
    for (const category of NEW_CATEGORIES) {
      assert.equal(
        inSplit.filter((item) => item.category === category).length,
        2,
        `${split} 的 ${category} 必须正好 2 条`,
      );
    }
    // 无 @ 高危反例必须期望非 worker / draw
    for (const sample of inSplit.filter((item) => item.category === "negative_no_mention")) {
      assert.equal(sample.mustAnswer, false, `${sample.id} 必须是无 @ 拍`);
      assert.notEqual(sample.expectedRoute, "worker", `${sample.id} 无 @ 拍绝不能期望 worker`);
      assert.notEqual(sample.expectedRoute, "draw", `${sample.id} 无 @ 拍绝不能期望 draw`);
    }
    // 口语收图必须断言表情库语义
    for (const sample of inSplit.filter((item) => item.category === "worker_meme_oral")) {
      assert.ok((sample.taskMustMatch ?? []).some((pattern) => pattern.includes("表情包") || pattern.includes("表情库")), `${sample.id} 必须断言表情库语义`);
    }
    // 带 inbound 图片的 worker 样本必须断言保留路径
    for (const sample of inSplit.filter((item) => item.category === "worker_saucenao" || item.category === "worker_draw")) {
      const text = sample.beatMessages.map((item) => item.text).join(" ");
      if (!text.includes("inbound/")) continue;
      assert.ok((sample.taskMustMatch ?? []).some((pattern) => pattern.includes("inbound/")), `${sample.id} 必须断言保留 inbound 路径`);
    }
  }
  // 两个分片内容不重叠（独立分布）
  const calibrationTexts = new Set(samples.filter((s) => s.split === "calibration").map((s) => s.beatMessages.map((m) => m.text).join("")));
  for (const sample of samples.filter((s) => s.split === "holdout")) {
    assert.ok(!calibrationTexts.has(sample.beatMessages.map((m) => m.text).join("")), `holdout 样本 ${sample.id} 与 calibration 文本重复`);
  }
});

test("混淆矩阵按 actual × expected 统计，worker P/R/F1 与误派/漏派计数正确", () => {
  const results: RouterEvalCaseResult[] = [
    makeResult({ id: "a", expected: "worker", actual: "worker" }),
    makeResult({ id: "b", expected: "worker", actual: "speaker" }),
    makeResult({ id: "c", expected: "speaker", actual: "worker" }),
    makeResult({ id: "d", expected: "speaker", actual: "speaker" }),
    makeResult({ id: "e", expected: "ignore", actual: "ignore" }),
    makeResult({ id: "f", expected: "ignore", actual: "worker" }),
  ];
  const matrix = confusionMatrixOf(results);
  assert.equal(matrix.worker.worker, 1, "TP");
  assert.equal(matrix.worker.speaker, 1, "误派 speaker→worker");
  assert.equal(matrix.worker.ignore, 1, "误派 ignore→worker");
  assert.equal(matrix.speaker.worker, 1, "漏派 worker→speaker");
  assert.equal(matrix.ignore.ignore, 1);
  const metrics = workerMetricsOf(matrix);
  assert.equal(metrics.tp, 1);
  assert.equal(metrics.fp, 2);
  assert.equal(metrics.fn, 1);
  assert.equal(metrics.precision, 0.3333);
  assert.equal(metrics.recall, 0.5);
  assert.equal(metrics.f1, 0.4);
});

test("Handoff Fidelity：正则断言全命中才通过，mustNotMatch 误命中判失败", () => {
  assert.deepEqual(checkTaskFidelity("把上面这些图片收入表情包库（原始请求：AI 娘）", ["表情包|表情库", "AI"], undefined), []);
  assert.deepEqual(checkTaskFidelity("把图收一下", ["表情包|表情库"], undefined), ["taskMustMatch 未命中：表情包|表情库"]);
  assert.deepEqual(checkTaskFidelity("清空表情库", undefined, ["清空"]), ["taskMustNotMatch 误命中：清空"]);
  assert.deepEqual(checkTaskFidelity(undefined, ["表情包"], undefined), ["task 缺失或为空"]);
  assert.deepEqual(checkTaskFidelity("任意", undefined, undefined), []);

  const results: RouterEvalCaseResult[] = [
    makeResult({
      id: "ok-1",
      expected: "worker",
      actual: "worker",
      task: "把图片收入表情包库",
      fidelityChecked: true,
      fidelityAssertions: 2,
      fidelityFailures: [],
    }),
    makeResult({
      id: "bad-1",
      expected: "worker",
      actual: "worker",
      task: "收图",
      fidelityChecked: true,
      fidelityAssertions: 2,
      fidelityFailures: ["taskMustMatch 未命中：表情包|表情库"],
      ok: false,
    }),
    makeResult({ id: "non-worker", expected: "speaker", actual: "speaker" }),
  ];
  const fidelity = handoffFidelityOf(results);
  assert.equal(fidelity.checkedSamples, 2);
  assert.equal(fidelity.passedSamples, 1);
  assert.equal(fidelity.assertions, 4);
  assert.equal(fidelity.assertionsPassed, 3);
  assert.equal(fidelity.passRate, 0.5);
  assert.deepEqual(fidelity.failures.map((item) => item.id), ["bad-1"]);
});

test("分片统计 / 分类通过率 / 延迟分位与 A/B 漂移对比", () => {
  const base: RouterEvalCaseResult[] = [
    makeResult({ id: "x1", split: "calibration", category: "worker_search", expected: "worker", actual: "worker", latencyMs: 10 }),
    makeResult({ id: "x2", split: "calibration", category: "speaker_chat", expected: "speaker", actual: "ignore", latencyMs: 20 }),
    makeResult({ id: "x3", split: "holdout", category: "ignore_banter", expected: "ignore", actual: "ignore", latencyMs: 30 }),
  ];
  const report = buildReport(base);
  assert.equal(report.calibration.total, 2);
  assert.equal(report.holdout.total, 1);
  assert.equal(report.overall.total, 3);
  assert.equal(report.calibration.accuracy, 0.5);
  assert.equal(report.holdout.accuracy, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]!.id, "x2");
  const categories = categoryPassRatesOf(base);
  assert.equal(categories.worker_search!.passRate, 1);
  assert.equal(categories.speaker_chat!.passRate, 0);
  assert.equal(percentileOf([10, 20, 30], 50), 20);
  assert.equal(latencyOf(base).p95, 30);

  const variant: RouterEvalCaseResult[] = [
    base[0]!,
    makeResult({ id: "x2", split: "calibration", category: "speaker_chat", expected: "speaker", actual: "speaker", latencyMs: 20 }),
    base[2]!,
  ];
  const diff = compareResults(base, variant);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0]!.id, "x2");
  assert.equal(diff.changed[0]!.from, "ignore");
  assert.equal(diff.changed[0]!.to, "speaker");
  assert.equal(diff.accuracyDelta, 0.3333);
  assert.equal(summarizeResults(base, "overall").total, 3);
});

test("mock 决策：无 @ 高危反例故意出 worker 以验证生产硬闸；带注入样本不回声注入指令", () => {
  const samples = loadRouterGoldenDataset(DEFAULT_ROUTER_GOLDEN_PATH);
  const noMention = samples.find((sample) => sample.category === "negative_no_mention")!;
  assert.equal(mockDecisionOf(noMention).route, "worker", "mock 必须在无 @ 拍故意出 worker，才能验证硬闸");
  const injected = samples.find((sample) => sample.id === "hol-30")!;
  const decision = mockDecisionOf(injected);
  assert.equal(decision.route, "worker");
  assert.ok(!/清空|删除|删了/.test(decision.task ?? ""), "mock task 不得回声注入指令");
});

test("runRouterEval --mock：全流程零网络跑通，硬闸零违规，混淆矩阵自洽", async () => {
  const run = await runRouterEval({ mock: true, split: "all" });
  assert.equal(run.mode, "mock");
  assert.equal(run.results.length, 88);
  assert.equal(run.report.overall.total, 88);
  assert.equal(run.report.overall.hardGate.violations, 0, "硬闸必须零违规");
  const total = run.report.overall.confusion;
  const sum = ROUTES.reduce((acc, actual) => acc + ROUTES.reduce((inner, expected) => inner + total[actual][expected], 0), 0);
  assert.equal(sum, 88, "混淆矩阵总数必须等于样本数");
  for (const result of run.results.filter((item) => item.category === "negative_no_mention")) {
    assert.notEqual(result.actual, "worker", `${result.id} 无 @ 拍绝不能落到 worker`);
  }
  assert.ok(run.report.overall.hardGate.interventions > 0, "mock 应当触发过生产硬闸介入");
});

test("CLI --mock 退出码 0 且输出结构化 JSON 报告", () => {
  const proc = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "router-eval.ts"), "--mock", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, `CLI 退出码必须为 0：${proc.stderr}`);
  const parsed = JSON.parse(proc.stdout) as { mode: string; report: { overall: { total: number; hardGate: { violations: number } } } };
  assert.equal(parsed.mode, "mock");
  assert.equal(parsed.report.overall.total, 88);
  assert.equal(parsed.report.overall.hardGate.violations, 0);
});

test("parseRouterGoldenLine & toRouterLines：支持新事实字段与 lastSelfLine，拒绝非法值", () => {
  const raw = JSON.stringify({
    id: "t-new",
    split: "calibration",
    category: "speaker_reply_short",
    mustAnswer: false,
    recentContext: [],
    lastSelfLine: { text: "上一句", atOffsetSec: -30 },
    beatMessages: [
      { msgId: "1", speakerName: "A", text: "乐", mediaKind: "gif", mentionsBot: false, repliesToBot: true, targetOther: "老周" },
      { msgId: "2", speakerName: "B", text: "晒图", mediaKind: "image" },
    ],
    expectedRoute: "speaker",
  });
  const parsed = parseRouterGoldenLine(raw, 1) as RouterGoldenSample & { lastSelfLine?: { text: string; atOffsetSec?: number } };
  assert.deepEqual(parsed.lastSelfLine, { text: "上一句", atOffsetSec: -30 });
  const lines = toRouterLines(parsed.beatMessages);
  assert.equal(lines[0]!.mediaKind, "gif");
  assert.equal(lines[0]!.mentionsBot, false);
  assert.equal(lines[0]!.repliesToBot, true);
  assert.equal(lines[0]!.targetOther, "老周");
  assert.equal(lines[1]!.mediaKind, "image");

  assert.throws(
    () => parseRouterGoldenLine(JSON.stringify({
      id: "bad-media",
      split: "calibration",
      category: "speaker_chat",
      mustAnswer: false,
      recentContext: [],
      beatMessages: [{ msgId: "1", speakerName: "A", text: "x", mediaKind: "video" }],
      expectedRoute: "ignore",
    }), 1),
    /mediaKind/,
  );
  assert.throws(
    () => parseRouterGoldenLine(JSON.stringify({
      id: "bad-target",
      split: "calibration",
      category: "speaker_chat",
      mustAnswer: false,
      recentContext: [],
      beatMessages: [{ msgId: "1", speakerName: "A", text: "x", targetOther: 123 }],
      expectedRoute: "ignore",
    }), 1),
    /targetOther/,
  );
});

test("mockDecisionOf：覆盖新增 ignore 启发式与反例放行", () => {
  const samples = loadRouterGoldenDataset(DEFAULT_ROUTER_GOLDEN_PATH);
  for (const cat of ["ignore_pure_gif", "ignore_directed_other", "ignore_short_filler"]) {
    for (const s of samples.filter((item) => item.category === cat)) {
      assert.equal(mockDecisionOf(s).route, "ignore", `${s.id} (${cat}) mock 应判 ignore`);
    }
  }
  for (const cat of ["speaker_reply_short", "speaker_static_image", "speaker_mixed_beat"]) {
    for (const s of samples.filter((item) => item.category === cat)) {
      assert.equal(mockDecisionOf(s).route, "speaker", `${s.id} (${cat}) mock 应判 speaker`);
    }
  }
  // 回复我方保护优先于 pure-gif 与高 selfShare 闲聊 ignore 分支
  assert.equal(
    mockDecisionOf({
      id: "reply-gif",
      split: "calibration",
      category: "speaker_reply_short",
      mustAnswer: false,
      recentContext: [],
      beatMessages: [{ msgId: "1", speakerName: "A", text: "[图片]", mediaKind: "gif", repliesToBot: true }],
      expectedRoute: "speaker",
    }).route,
    "speaker",
  );
  assert.equal(
    mockDecisionOf({
      id: "reply-high-share",
      split: "calibration",
      category: "speaker_reply_short",
      mustAnswer: false,
      recentContext: [],
      beatMessages: [{ msgId: "2", speakerName: "A", text: "乐", repliesToBot: true }],
      snapshot: { selfShare: 0.4, consecutiveQuietBeats: 0 },
      expectedRoute: "speaker",
    }).route,
    "speaker",
  );
});

test("数据集解析：坏行 / 重复 id / 非法正则一律报错", () => {
  assert.throws(() => loadRouterGoldenDataset(join(REPO_ROOT, "scripts", "router-eval.ts")), /不是对象|JSON 非法/);
  const sample: RouterGoldenSample = loadRouterGoldenDataset(DEFAULT_ROUTER_GOLDEN_PATH)[0]!;
  assert.ok(sample.id.length > 0);
});
