/**
 * draw 工具面重构测试（Plan Task 4）：
 *  - 3 个内存夹具（fake_anima2b / fake_sdxl / fake_limited）覆盖热切、全序严格能力预检与 7 类拒绝；
 *  - 跨族角色 LoRA 自动降级纯 tag + ref+fast 叠加 + drawEnabled 双复核 + onLongWork 时序 + stageNodes 透传；
 *  - 取消围栏、outbox 机械直发与 fallback、Schema/文案/文档清理、runtime 宿主装配。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { loadToolManifests, toolFullDescription } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createDrawTool } from "../src/tools/draw/tool.ts";
import { CloudDrawerError, type PlanCloudDrawInput } from "../src/tools/draw/cloud-drawer.ts";
import { resolveDrawRequest, type DrawArgs } from "../src/tools/draw/prepare.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../src/tools/draw/backends/types.ts";
import type { BypassPayload } from "../src/qq/bypass.ts";
import { ComfyExecutionFailed, evictStaticRefImages, uploadStaticRefImage, type ExecOpts, type Graph } from "../src/tools/draw/engine.ts";
import { OutboundEntry } from "../src/tools/say-shared.ts";
import { OutboxDoc } from "../src/store.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 轮询等待条件成立（上限 5s），否则抛错。 */
function waitFor(cond: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (cond()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`等待超时：${label}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}
const WORK = mkdtempSync(join(tmpdir(), "yg-draw-tool-"));

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

after(() => rmSync(WORK, { recursive: true, force: true }));

function makeRatios(scale: number): Readonly<Record<DrawRatio, readonly [number, number]>> {
  return {
    "1:1": [512 * scale, 512 * scale],
    "3:4": [448 * scale, 576 * scale],
    "4:3": [576 * scale, 448 * scale],
    "2:3": [384 * scale, 576 * scale],
    "3:2": [576 * scale, 384 * scale],
    "9:16": [320 * scale, 576 * scale],
    "16:9": [576 * scale, 320 * scale],
    "9:19.5": [276 * scale, 598 * scale],
  };
}

interface RecordedBuild {
  backendId: string;
  request: DrawBuildRequest;
}

interface RecordedExec {
  url: string;
  graph: Graph;
  opts: ExecOpts;
}

function makeFixtureBackends(builds: RecordedBuild[]): ReadonlyMap<string, DrawBackend> {
  const fakeAnima2b: DrawBackend = {
    id: "fake_anima2b",
    loraFamily: "anima",
    defaultModelFile: "fake-anima2b.safetensors",
    ratioSizes: makeRatios(1),
    capabilities: {
      modes: { single: true, fast: true, ref: false, multi: false },
      hd: false,
      styleModes: ["single", "fast"],
      framing: false,
      spacing: false,
      layout: false,
      placement: false,
    },
    validateStartup() {},
    buildGraph(request): DrawBuiltGraph {
      builds.push({ backendId: "fake_anima2b", request });
      return {
        graph: { "1": { class_type: "FakeAnima2B", inputs: {} } },
        outputNode: "21",
        outputType: "temp",
        deadline: 120_000,
        workingVariant: request.mode === "fast" ? "draw_fast" : "draw_interaction",
        stageNodes: ["20"],
      };
    },
  };

  const fakeSdxl: DrawBackend = {
    id: "fake_sdxl",
    loraFamily: "sdxl",
    defaultModelFile: "fake-sdxl.safetensors",
    ratioSizes: makeRatios(2),
    capabilities: {
      modes: { single: true, fast: true, ref: true, multi: true },
      hd: true,
      styleModes: ["single", "fast", "ref"],
      framing: true,
      spacing: true,
      layout: true,
      placement: true,
    },
    extraModelFileFields: { CustomSDXLLoader: ["ckpt"] },
    validateStartup() {},
    buildGraph(request): DrawBuiltGraph {
      builds.push({ backendId: "fake_sdxl", request });
      return {
        graph: { "1": { class_type: "FakeSDXL", inputs: {} } },
        outputNode: "99",
        outputType: "output",
        deadline: 300_000,
        workingVariant: request.fast ? "draw_fast" : request.mode === "ref" ? "draw" : "draw_interaction",
        stageNodes: ["50", "51"],
      };
    },
  };

  const fakeLimited: DrawBackend = {
    id: "fake_limited",
    loraFamily: "anima",
    defaultModelFile: "fake-limited.safetensors",
    ratioSizes: makeRatios(1),
    capabilities: {
      modes: { single: true, fast: false, ref: true, multi: true },
      hd: true,
      styleModes: ["fast", "ref"],
      framing: false,
      spacing: false,
      layout: false,
      placement: false,
    },
    validateStartup() {},
    buildGraph(request): DrawBuiltGraph {
      builds.push({ backendId: "fake_limited", request });
      return {
        graph: { "1": { class_type: "FakeLimited", inputs: {} } },
        outputNode: "12",
        outputType: "output",
        deadline: 180_000,
        workingVariant: "draw",
        stageNodes: undefined,
      };
    },
  };

  return new Map<string, DrawBackend>([
    [fakeAnima2b.id, fakeAnima2b],
    [fakeSdxl.id, fakeSdxl],
    [fakeLimited.id, fakeLimited],
  ]);
}

/**
 * 测试注入钩子：把 JSON 化的旧 13 参数 instruction 直接当 drawer 规划结果，
 * 仍走 resolveDrawRequest 的全序能力预检（保留原有 7 类拒绝、多族路由与 promptProfile 覆盖用例）。
 */
function makeJsonPlan(
  prompts: { messages: Record<string, string> },
  backend: () => string,
  backends?: ReadonlyMap<string, DrawBackend>,
  onInput?: (input: PlanCloudDrawInput) => void,
) {
  return async (input: PlanCloudDrawInput) => {
    onInput?.(input);
    const args = JSON.parse(input.instruction) as DrawArgs;
    const bound = input.explicitRef !== undefined ? { ...args, ref: input.explicitRef } : args;
    const resolved = resolveDrawRequest(bound, { messages: prompts.messages, drawBackend: backend, drawBackends: backends });
    return { args: bound, resolved, argsJson: input.instruction, generation: input.store.snapshot(input.sessionKey).generation };
  };
}

/** 固定规划结果（自然语言 instruction 用）：单人以默认底模出图，可注入失败开关。 */
function makeTextPlan(prompts: { messages: Record<string, string> }, opts: { code?: CloudDrawerError["code"]; fail?: () => boolean; onInput?: (input: PlanCloudDrawInput) => void } = {}) {
  return async (input: PlanCloudDrawInput) => {
    opts.onInput?.(input);
    if (opts.fail?.()) throw new CloudDrawerError(opts.code ?? "upstream", "secret upstream body <html>");
    const args: DrawArgs = { prompt: "1girl, smile" };
    const resolved = resolveDrawRequest(args, { messages: prompts.messages, drawBackend: input.drawBackend, drawBackends: input.drawBackends });
    return { args, resolved, argsJson: JSON.stringify(args), generation: input.store.snapshot(input.sessionKey).generation };
  };
}

/** 旧参数写法 → 新三参数接口：instruction 以 JSON 承载（仅测试钩子 makeJsonPlan 能解析）。 */
function legacy(args: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(args).length === 0 || Object.hasOwn(args, "instruction")) return args;
  const { ref, reset, ...drawArgs } = args;
  return { instruction: JSON.stringify(drawArgs), ...(ref !== undefined ? { ref } : {}), ...(reset !== undefined ? { reset } : {}) };
}

function createHarness(opts: {
  planImpl?: (input: PlanCloudDrawInput) => Promise<ReturnType<typeof makeJsonPlan> extends Promise<infer T> ? T : never>;
  initialBackend?: string;
  initialEnabled?: boolean;
  failEnqueue?: boolean;
  bypassOf?: (round: unknown) => BypassPayload | undefined;
  execImpl?: (url: string, graph: Graph, execOpts: ExecOpts) => Promise<Buffer>;
  /** onOutboundEnqueued 回调抛错（验证回调异常被隔离，不影响 draw 返回） */
  enqueuedThrows?: boolean;
} = {}) {
  const mediaRoot = mkdtempSync(join(WORK, "media-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "ref.png"), PNG);

  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  let backendId = opts.initialBackend ?? "fake_anima2b";
  let enabled = opts.initialEnabled ?? true;
  const builds: RecordedBuild[] = [];
  const execCalls: RecordedExec[] = [];
  const uploadCalls: Array<{ url: string; ext: string }> = [];
  const longWorks: Array<{ variant: string; round: unknown }> = [];
  const stageEvents: Array<{ round: unknown; stage: string }> = [];
  const planInputs: PlanCloudDrawInput[] = [];
  const outbox: Array<Record<string, unknown>> = [];
  const enqueued: string[] = [];
  const outboundEntries: Array<Record<string, unknown>> = [];
  const backends = makeFixtureBackends(builds);

  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot,
    comfyUrl: "http://127.0.0.1:18190/",
    drawEnabled: () => enabled,
    drawBackend: () => backendId,
    drawBackends: backends,
    bypassOf: opts.bypassOf,
    drawPlan: opts.planImpl ?? makeJsonPlan(prompts, () => backendId, backends, (input) => planInputs.push(input)),
    drawUploadRef: async (url, _buf, ext) => {
      uploadCalls.push({ url, ext });
      return "yugang-ref-11111111-1111-1111-1111-111111111111.png";
    },
    drawExec: async (url, graph, execOpts) => {
      execCalls.push({ url, graph, opts: execOpts });
      if (opts.execImpl) return await opts.execImpl(url, graph, execOpts);
      execOpts.onSubmitted();
      return PNG;
    },
    onLongWork: (variant, round) => {
      longWorks.push({ variant, round });
    },
    onDrawStage: (round, stage) => {
      stageEvents.push({ round, stage });
    },
    onOutboundEnqueued: (conversationId) => {
      enqueued.push(String(conversationId));
      if (opts.enqueuedThrows) throw new Error("drain boom");
    },
    triggerOf: (round) => ({ kind: "answer", mentionsBot: true, messageId: Number(String(round).replace(/\D/g, "")) || 101 }),
    react: () => {},
  });

  const apiFor = (conversationId: string, round: string | undefined) => ({
    conversationId,
    callId: "call_1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: round === undefined ? [] : [round] } } : undefined),
    commit: async (change: (tx: unknown) => Promise<void>) => {
      if (opts.failEnqueue) throw new Error("disk full");
      const box = { queue: outbox };
      const tx = {
        appendEntry: async (entry: unknown, _id: string, payload: { data: Record<string, unknown> }) => {
          if (entry === OutboundEntry) outboundEntries.push(payload.data);
        },
        doc: async (doc: unknown) => {
          assert.equal(doc, OutboxDoc);
          return box;
        },
      };
      await change(tx);
    },
  });

  const run = async (
    rawArgs: Record<string, unknown>,
    conv = "conv-default",
    round: string | undefined = "round-1",
    signal?: AbortSignal,
  ) => {
    const args = legacy(rawArgs);
    const res = (await tool.execute(args as never, apiFor(conv, round) as never, { abortSignal: signal } as never)) as {
      output: Array<{ type: string; text: string }>;
    };
    return res.output.map((o) => o.text).join("\n");
  };

  const expectReject = async (
    args: Record<string, unknown>,
    conv: string,
    round: string | undefined = "round-1",
  ): Promise<string> => {
    try {
      await run(args, conv, round);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return assert.fail(`应当拒绝：${JSON.stringify(args)}`);
  };

  return {
    mediaRoot,
    prompts,
    manifests,
    tool,
    builds,
    execCalls,
    planInputs,
    uploadCalls,
    longWorks,
    stageEvents,
    outbox,
    enqueued,
    outboundEntries,
    setBackend: (id: string) => { backendId = id; },
    setEnabled: (flag: boolean) => { enabled = flag; },
    run,
    expectReject,
  };
}

test("热切后端生效：同一 createDrawTool 实例切换 fake_anima2b → fake_sdxl 命中各自构图与参数", async () => {
  const h = createHarness({ initialBackend: "fake_anima2b" });
  const msg1 = await h.run({ prompt: "1girl, smile", ratio: "1:1" }, "conv-hot", "r1");
  assert.match(msg1, /^gen\/.*\.png/);
  assert.equal(h.builds.length, 1);
  assert.equal(h.builds[0]!.backendId, "fake_anima2b");
  assert.equal(h.builds[0]!.request.width, 512);
  assert.equal(h.builds[0]!.request.height, 512);
  assert.equal(h.execCalls[0]!.opts.outputNode, "21");
  assert.equal(h.execCalls[0]!.opts.outputType, "temp");
  assert.equal(h.execCalls[0]!.opts.deadline, 120_000);

  h.setBackend("fake_sdxl");
  const msg2 = await h.run({ prompt: "1girl, smile", ratio: "1:1" }, "conv-hot", "r2");
  assert.match(msg2, /^gen\/.*\.png/);
  assert.equal(h.builds.length, 2);
  assert.equal(h.builds[1]!.backendId, "fake_sdxl");
  assert.equal(h.builds[1]!.request.width, 1024);
  assert.equal(h.builds[1]!.request.height, 1024);
  assert.equal(h.execCalls[1]!.opts.outputNode, "99");
  assert.equal(h.execCalls[1]!.opts.outputType, "output");
  assert.equal(h.execCalls[1]!.opts.deadline, 300_000);
  assert.deepEqual(h.execCalls[1]!.opts.extraModelFileFields, { CustomSDXLLoader: ["ckpt"] });
});

test("全部 7 类严格能力预检：均在 onLongWork / onSubmitted 前拒绝、不锁轮、同轮改参可重试", async () => {
  const h = createHarness({ initialBackend: "missing_secret_backend" });

  // 1. 未知后端（文案不得泄露未知 ID）
  const unknownErr = await h.expectReject({ prompt: "scenery" }, "conv-r1", "r1");
  assert.equal(unknownErr, h.prompts.messages["draw_backend_unknown"]);
  assert.ok(!unknownErr.includes("missing_secret_backend"), "不得向模型暴露内部后端 ID");

  // 2. fake_anima2b 缺 multi / ref / hd
  h.setBackend("fake_anima2b");
  const multiErr = await h.expectReject({
    prompt: "cafe",
    characters: [{ description: "left girl" }, { description: "right girl" }],
  }, "conv-r1", "r1");
  assert.match(multiErr, /双人同框模式/);

  const refErr = await h.expectReject({ prompt: "redraw", ref: "inbound/ref.png" }, "conv-r1", "r1");
  assert.match(refErr, /改图模式/);

  const hdErr = await h.expectReject({ prompt: "1girl", hd: true }, "conv-r1", "r1");
  assert.equal(hdErr, h.prompts.messages["draw_hd_unsupported"]);

  // 3. fake_limited 缺 fast / ref+fast / single+style / framing / spacing
  h.setBackend("fake_limited");
  const fastErr = await h.expectReject({ prompt: "1girl", fast: true }, "conv-r1", "r1");
  assert.match(fastErr, /快速模式/);

  const refFastErr = await h.expectReject({ prompt: "redraw", ref: "inbound/ref.png", fast: true }, "conv-r1", "r1");
  assert.match(refFastErr, /快速模式/);

  const styleModeErr = await h.expectReject({ prompt: "1girl", style: "hsr" }, "conv-r1", "r1");
  assert.equal(styleModeErr, h.prompts.messages["draw_style_mode_unsupported"]);

  const framingErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    framing: "wide",
  }, "conv-r1", "r1");
  assert.equal(framingErr, h.prompts.messages["draw_composition_unsupported"]);

  const spacingErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    spacing: "apart",
  }, "conv-r1", "r1");
  assert.equal(spacingErr, h.prompts.messages["draw_composition_unsupported"]);

  const layoutErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    layout: "top_bottom",
  }, "conv-r1", "r1");
  assert.equal(layoutErr, h.prompts.messages["draw_composition_unsupported"]);
  assert.match(layoutErr, /layout/);

  const badLayoutErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    layout: "diagonal",
  }, "conv-r1", "r1");
  assert.equal(badLayoutErr, h.prompts.messages["draw_composition"]);
  assert.match(badLayoutErr, /layout/);

  const orphanLayoutErr = await h.expectReject({
    prompt: "park",
    layout: "left_right",
  }, "conv-r1", "r1");
  assert.equal(orphanLayoutErr, h.prompts.messages["draw_composition_multi"]);
  assert.match(orphanLayoutErr, /layout/);

  const placementUnsupportedErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    placement: "right",
  }, "conv-r1", "r1");
  assert.equal(placementUnsupportedErr, h.prompts.messages["draw_composition_unsupported"]);
  assert.match(placementUnsupportedErr, /placement/);

  const badPlacementErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    placement: "top",
  }, "conv-r1", "r1");
  assert.equal(badPlacementErr, h.prompts.messages["draw_composition"]);
  assert.match(badPlacementErr, /placement/);

  const badFramingErr = await h.expectReject({
    prompt: "park",
    characters: [{ description: "a" }, { description: "b" }],
    framing: "ultra_wide",
  }, "conv-r1", "r1");
  assert.equal(badFramingErr, h.prompts.messages["draw_composition"]);
  assert.match(badFramingErr, /very_wide/);

  const orphanPlacementErr = await h.expectReject({
    prompt: "park",
    placement: "left",
  }, "conv-r1", "r1");
  assert.equal(orphanPlacementErr, h.prompts.messages["draw_composition_multi"]);
  assert.match(orphanPlacementErr, /placement/);

  // 4. fake_sdxl 跨族无画风 LoRA
  h.setBackend("fake_sdxl");
  const styleBackendErr = await h.expectReject({ prompt: "1girl", style: "hsr" }, "conv-r1", "r1");
  assert.match(styleBackendErr, /没有「hsr」对应的画风 LoRA/);

  // 5. model 类型错误（第 1 段校验）与未知 model key（第 3 段校验）
  const modelTypeErr = await h.expectReject({ prompt: "1girl", model: 123 }, "conv-r1", "r1");
  assert.equal(modelTypeErr, h.prompts.messages["draw_model_type"]);
  const modelUnknownErr = await h.expectReject({ prompt: "1girl", model: "sdxl-missing" }, "conv-r1", "r1");
  assert.match(modelUnknownErr, /sdxl-missing/);

  // 上述全部拒绝均未触发 onLongWork 与 execGraph，且同轮未锁死可重试成功
  assert.equal(h.longWorks.length, 0);
  assert.equal(h.execCalls.length, 0);
  const ok = await h.run({ prompt: "1girl, smile" }, "conv-r1", "r1");
  assert.match(ok, /^gen\/.*\.png/);
  assert.equal(h.longWorks.length, 1);
});

test("跨模型族角色 LoRA 自动降级纯 tag，同族带 LoRA，ref + fast 正确叠加", async () => {
  const h = createHarness({ initialBackend: "fake_anima2b" });

  // fake_anima2b 传 character="claude" 与 style="hsr" → 均带真实 Anima LoRA
  await h.run({ prompt: "happy", character: "claude", style: "hsr", fast: true }, "conv-fam-1", "r1");
  const animaReq = h.builds[0]!.request;
  assert.equal(animaReq.mode, "fast");
  assert.equal(animaReq.fast, true);
  assert.ok(animaReq.role?.inject.length);
  assert.equal(animaReq.role?.lora?.file, "claude_girl_anima_lora_clean.safetensors");
  assert.equal(animaReq.style?.file, "HSR Anima.safetensors");

  // fake_sdxl 传 character="claude"（单人 & 双人）→ role.lora === undefined 且 inject 非空
  h.setBackend("fake_sdxl");
  await h.run({ prompt: "happy", character: "claude" }, "conv-fam-2", "r1");
  const sdxlSingle = h.builds[1]!.request;
  assert.equal(sdxlSingle.mode, "single");
  assert.ok(sdxlSingle.role?.inject.length);
  assert.equal(sdxlSingle.role?.lora, undefined);

  // fake_sdxl 传 characters + layout → mode === "multi"、透传 layout 与跨族降级 parts
  await h.run({
    prompt: "cafe",
    characters: [{ character: "claude", description: "sitting left" }, { description: "standing right" }],
    layout: "foreground_background",
    framing: "wide",
    spacing: "apart",
    placement: "right",
  }, "conv-fam-3", "r1");
  const sdxlMulti = h.builds[2]!.request;
  assert.equal(sdxlMulti.mode, "multi");
  assert.equal(sdxlMulti.layout, "foreground_background");
  assert.equal(sdxlMulti.framing, "wide");
  assert.equal(sdxlMulti.spacing, "apart");
  assert.equal(sdxlMulti.placement, "right");
  assert.equal(sdxlMulti.parts?.length, 2);
  assert.ok(sdxlMulti.parts?.[0]?.role?.inject.length);
  assert.equal(sdxlMulti.parts?.[0]?.role?.lora, undefined);

  // fake_sdxl 传 ref + fast: true → mode === "ref" 且 fast === true
  await h.run({ prompt: "redraw", ref: "inbound/ref.png", fast: true }, "conv-fam-4", "r1");
  const sdxlRefFast = h.builds[3]!.request;
  assert.equal(sdxlRefFast.mode, "ref");
  assert.equal(sdxlRefFast.fast, true);
  assert.equal(h.uploadCalls.length, 1);
  assert.ok(sdxlRefFast.refInputName?.startsWith("yugang-ref-"));

  // fake_sdxl 放行 framing="very_wide"
  await h.run({
    prompt: "riverside",
    characters: [{ description: "left girl" }, { description: "right girl" }],
    framing: "very_wide",
    placement: "right",
  }, "conv-fam-5", "r1");
  assert.equal(h.builds.at(-1)?.request.framing, "very_wide");
  assert.equal(h.builds.at(-1)?.request.placement, "right");
});

test("drawEnabled 双复核、onLongWork 时序与 stageNodes 透传", async () => {
  // 入口关闭即拒
  const h1 = createHarness({ initialBackend: "fake_limited", initialEnabled: false });
  assert.equal(await h1.expectReject({ prompt: "1girl" }, "conv-en-1", "r1"), h1.prompts.messages["draw_disabled"]);
  assert.equal(h1.longWorks.length, 0);

  // onSubmitted 瞬间关闭：拒、submitted 保持 false、onLongWork 0 次，重开同轮可重试
  let turnOffBeforeSubmit = true;
  const h2 = createHarness({
    initialBackend: "fake_limited",
    execImpl: async (_url, _graph, execOpts) => {
      assert.equal(execOpts.onStage, undefined, "stageNodes 为 undefined 时不得向 execGraph 传 onStage");
      if (turnOffBeforeSubmit) h2.setEnabled(false);
      execOpts.onSubmitted();
      return PNG;
    },
  });
  const blocked = await h2.expectReject({ prompt: "1girl" }, "conv-en-2", "r1");
  assert.equal(blocked, h2.prompts.messages["draw_disabled"]);
  assert.equal(h2.longWorks.length, 0, "onSubmitted 被 drawEnabled 拦下时不得调 onLongWork");

  turnOffBeforeSubmit = false;
  h2.setEnabled(true);
  const retried = await h2.run({ prompt: "1girl" }, "conv-en-2", "r1");
  assert.match(retried, /^gen\/.*\.png/);
  assert.deepEqual(h2.longWorks, [{ variant: "draw", round: "r1" }]);

  // 声明了 stageNodes 时正确传递 onStage 与 stageNodes 并触发 onDrawStage
  const h3 = createHarness({
    initialBackend: "fake_sdxl",
    execImpl: async (_url, _graph, execOpts) => {
      assert.ok(typeof execOpts.onStage === "function");
      assert.deepEqual(execOpts.stageNodes, ["50", "51"]);
      execOpts.onSubmitted();
      execOpts.onStage!("sketch");
      return PNG;
    },
  });
  await h3.run({ prompt: "1girl" }, "conv-stage", "r9");
  assert.deepEqual(h3.stageEvents, [{ round: "r9", stage: "sketch" }]);
});

test("取消围栏、outbox 机械直发与 fallback、Schema/文案/文档/runtime 清理", async () => {
  // 1. 正常直发 outbox
  const hOk = createHarness({ initialBackend: "fake_anima2b" });
  const doneMsg = await hOk.run({ prompt: "1girl" }, "conv-out-1", "r1");
  assert.match(doneMsg, /^gen\/.*\.png — 画好了/);
  assert.equal(hOk.outbox.length, 1);
  assert.equal(hOk.outboundEntries.length, 1);
  assert.match(String(hOk.outbox[0]!.media), /^gen\/.*\.png$/);
  assert.equal(hOk.outbox[0]!.key, "conv-out-1:drawimg:r1");
  // 入队成功后立即触发宿主冲刷回调（不等模型下一轮 / onFlush）；一次出图只触发一次
  assert.deepEqual(hOk.enqueued, ["conv-out-1"]);

  // 2. enqueueOutbound 失败回退 say_media：没入队就不触发冲刷
  const hFallback = createHarness({ initialBackend: "fake_anima2b", failEnqueue: true });
  const fbMsg = await hFallback.run({ prompt: "1girl" }, "conv-out-2", "r1");
  assert.match(fbMsg, /say_media/);
  assert.equal(readdirSync(join(hFallback.mediaRoot, "gen")).length, 1);
  assert.deepEqual(hFallback.enqueued, []);

  // 2b. 回调本身抛错不得影响 draw 返回与已入队的图
  const hThrow = createHarness({ initialBackend: "fake_anima2b", enqueuedThrows: true });
  const throwMsg = await hThrow.run({ prompt: "1girl" }, "conv-out-3", "r1");
  assert.match(throwMsg, /^gen\/.*\.png — 画好了/);
  assert.equal(hThrow.outbox.length, 1);
  assert.deepEqual(hThrow.enqueued, ["conv-out-3"]);

  // 3. 出图后已 abort：零落盘零入队，submitted 保持 true，重试吃 draw_uncertain
  const ac = new AbortController();
  const hAbort = createHarness({
    initialBackend: "fake_anima2b",
    execImpl: async (_url, _graph, execOpts) => {
      execOpts.onSubmitted();
      ac.abort(new Error("timeout"));
      return PNG;
    },
  });
  await assert.rejects(() => hAbort.run({ prompt: "1girl" }, "conv-abort", "r1", ac.signal));
  assert.equal(existsSync(join(hAbort.mediaRoot, "gen")), false, "abort 后不得写 gen/");
  assert.equal(hAbort.outbox.length, 0, "abort 后不得入 outbox");
  const uncertain = await hAbort.expectReject({ prompt: "1girl" }, "conv-abort", "r1");
  assert.equal(uncertain, hAbort.prompts.messages["draw_uncertain"]);

  // 4. draw manifest 只剩 instruction / ref / reset 三参数（旧 13 参数全部下沉到云端 drawer）；messages.json 清理
  const drawManifest = hOk.manifests.get("draw")!;
  const props = (drawManifest.parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(props).sort(), ["instruction", "ref", "reset"]);
  assert.equal((drawManifest.parameters as { required?: string[] }).required?.includes("instruction"), true);
  assert.equal((drawManifest.parameters as { additionalProperties?: unknown }).additionalProperties, false);
  assert.equal(existsSync(join(ROOT, "src", "tools", "draw", "interaction-presets.json")), false);

  const msgs = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "messages.json"), "utf8")) as Record<string, string>;
  assert.equal(Object.hasOwn(msgs, "draw_preset_unknown"), false);
  for (const shared of ["draw_used", "draw_inflight", "draw_uncertain", "draw_busy", "draw_off", "draw_disabled", "draw_round_missing"]) {
    assert.ok(typeof msgs[shared] === "string" && msgs[shared].length > 0, `缺少共用 key: ${shared}`);
  }
  for (const added of [
    "draw_instruction",
    "draw_plan_failed",
    "draw_plan_limit",
    "draw_backend_unknown",
    "draw_model_type",
    "draw_model_unknown",
    "draw_mode_unsupported",
    "draw_hd_unsupported",
    "draw_style_mode_unsupported",
    "draw_style_backend_unsupported",
    "draw_composition_unsupported",
  ]) {
    assert.ok(typeof msgs[added] === "string" && msgs[added].length > 0, `缺少新 key: ${added}`);
  }

  // TOOL.md 去模型化与真实 createDrawTool 启动校验
  const fullDesc = toolFullDescription(drawManifest);
  assert.doesNotMatch(fullDesc, /single-haystack|sit-haystack|28\s*步|姿态线忽略/);
  assert.doesNotThrow(() => createDrawTool(drawManifest, {
    prompts: hOk.prompts,
    mediaRoot: hOk.mediaRoot,
    react: () => {},
  }));

  // boot.ts 注入 drawBackend 热配置
  const bootSrc = readFileSync(join(ROOT, "src", "app", "boot.ts"), "utf8");
  assert.ok(bootSrc.includes("drawBackend: () => fishConfig().config.drawBackend"));
});

test("createDrawTool 启动期必调后端 validateStartup，坏契约后端立即拒启", () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const drawManifest = manifests.get("draw")!;
  const brokenBackend: DrawBackend = {
    id: "broken_backend",
    loraFamily: "anima",
    defaultModelFile: "broken.safetensors",
    ratioSizes: makeRatios(1),
    capabilities: {
      modes: { single: true, fast: false, ref: false, multi: false },
      hd: false,
      styleModes: [],
      framing: false,
      spacing: false,
      layout: false,
      placement: false,
    },
    validateStartup() {
      throw new Error("draw workflow contract mismatch: tampered node");
    },
    buildGraph(): DrawBuiltGraph {
      throw new Error("unreachable");
    },
  };
  assert.throws(
    () =>
      createDrawTool(drawManifest, {
        prompts,
        mediaRoot: WORK,
        react: () => {},
        drawBackends: new Map([["broken_backend", brokenBackend]]),
      }),
    /contract mismatch: tampered node/,
  );
});

test("submitAndWait：/queue 与复查 /history 连续 3 次均无作业时快速报错并释放单飞锁；间隙完成不误判", async () => {
  const { createServer } = await import("node:http");
  const { ComfyExecutionFailed, execGraph, runExclusive } = await import("../src/tools/draw/engine.ts");

  let mode: "vanished" | "race_finish" = "vanished";
  let trace: string[] = [];

  const server = createServer((req, res) => {
    const url = req.url ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (url === "/queue") {
        trace.push("queue");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
        return;
      }
      if (url === "/prompt") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { prompt_id: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: parsed.prompt_id }));
        return;
      }
      if (url.startsWith("/history/")) {
        const id = url.slice("/history/".length);
        trace.push("history");
        res.writeHead(200, { "content-type": "application/json" });
        // race_finish: 刚查完轮询里的 /queue（第 2 次 /queue）为空后的复查 /history 返回已完成
        if (mode === "race_finish" && trace.filter((x) => x === "queue").length >= 2 && trace.at(-2) === "queue") {
          res.end(JSON.stringify({
            [id]: {
              status: { status_str: "success", completed: true },
              outputs: { "9": { images: [{ filename: "out.png", type: "temp", subfolder: "" }] } },
            },
          }));
          return;
        }
        res.end(JSON.stringify({}));
        return;
      }
      if (url.startsWith("/view?")) {
        res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
        res.end(PNG);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/`;

  try {
    // 1. vanished: 连续 3 次 (/queue 空 -> 复查 /history 空) 后立刻抛 ComfyExecutionFailed，不等 60s deadline，且释放 runExclusive
    mode = "vanished";
    trace = [];
    const t0 = Date.now();
    await assert.rejects(
      () => runExclusive(() => execGraph(baseUrl, {}, {
        deadline: 2_500,
        pollIntervalMs: 5,
        outputNode: "9",
        outputType: "temp",
        onSubmitted: () => {},
      })),
      (err: unknown) => err instanceof ComfyExecutionFailed && /vanished/.test(err.message),
    );
    assert.ok(Date.now() - t0 < 1_000, "应在远早于 deadline 时快速结束");
    // 验证每次 miss 顺序（跳过 execGraph 首检 /queue）：先 3 轮 history，然后 queue 再 history
    const pollTrace = trace.slice(1);
    assert.equal(pollTrace.filter((x) => x === "queue").length, 3);
    for (let i = 0; i < pollTrace.length; i++) {
      if (pollTrace[i] === "queue") assert.equal(pollTrace[i + 1], "history", "先查 /queue 后必须立刻复查 /history");
    }
    // 锁必须已释放
    assert.equal(await runExclusive(async () => "lock-free"), "lock-free");

    // 2. race_finish: 查完 /queue 为空后任务恰好进入 /history，复查命中并正常取图
    mode = "race_finish";
    trace = [];
    const png = await runExclusive(() => execGraph(baseUrl, {}, {
      deadline: 2_500,
      pollIntervalMs: 5,
      outputNode: "9",
      outputType: "temp",
      onSubmitted: () => {},
    }));
    assert.ok(png.equals(PNG));
    assert.equal(trace.slice(1).filter((x) => x === "queue").length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("qwen_draw 参数非法时不触发 onLongWork", async () => {
  const { createQwenDrawTool } = await import("../src/tools/qwen_draw/tool.ts");
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  let longWorkCalls = 0;
  const tool = createQwenDrawTool(manifests.get("qwen_draw")!, {
    prompts,
    mediaRoot: WORK,
    comfyUrl: "http://127.0.0.1:18190/",
    onLongWork: () => { longWorkCalls++; },
    react: () => {},
  });
  const api = {
    conversationId: "conv-qwen-test",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  } as never;

  await assert.rejects(() => tool.execute({ prompt: "" } as never, api, {} as never));
  await assert.rejects(() => tool.execute({ prompt: "a cat", ratio: "99:1" } as never, api, {} as never));
  await assert.rejects(() => tool.execute({ prompt: "a cat", ratio: "9:19.5", ref: "inbound/missing.png" } as never, api, {} as never), /missing/);
  await assert.rejects(() => tool.execute({ prompt: "a cat", ref: "inbound/missing.png" } as never, api, {} as never));
  assert.equal(longWorkCalls, 0, "参数或 ref 非法时不得触发 onLongWork");
});

test("真实多族注册表下 (model, mode) 联合路由、同族换模、跨族隔离与省略回退", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const graphs: Array<Record<string, { class_type: string; inputs: Record<string, unknown> }>> = [];
  let defaultBackend = "anima3.8b";

  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: WORK,
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackend: () => defaultBackend,
    drawPlan: makeJsonPlan(prompts, () => defaultBackend),
    drawUploadRef: async () => "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
    drawExec: async (_url, graph, opts) => {
      graphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  });

  let seq = 0;
  const run = async (args: Record<string, unknown>) => {
    seq += 1;
    const conv = `conv-real-model-${seq}`;
    const api = {
      conversationId: conv,
      callId: `c-${seq}`,
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [`r-${seq}`] } } : undefined),
      commit: async () => {},
    } as never;
    return await tool.execute(legacy(args) as never, api, {} as never);
  };

  // 1. 同族切换：Anima DeltaMix 2.9B V8 与 MiaoMiao 共享 anima2.9b workflow 仅换 unet_name
  await run({ prompt: "smile", model: "Anima DeltaMix 2.9B V8", fast: true });
  assert.equal(graphs[0]!["1"]?.inputs.unet_name, "2.9V8.safetensors");
  await run({ prompt: "smile", model: "MiaoMiao_Anima_LH3D2.9B_1.0", fast: true });
  assert.equal(graphs[1]!["1"]?.inputs.unet_name, "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors");

  // 2. Krea 2 Anime-tuned 走 krea2 Hybrid 管线（fast 纯 Turbo），拒绝 multi/style，角色降级纯 tag 不插 LoRA
  await run({ prompt: "1girl, dusk, rooftop", model: "Krea 2 Anime-tuned", character: "claude", fast: true });
  assert.equal(graphs[2]!["1"], undefined);
  assert.equal(graphs[2]!["10"]?.inputs.unet_name, "krea2_anime_tuned_turbo_fp8_scaled.safetensors");
  assert.equal(graphs[2]!["2"]?.inputs.type, "krea2");
  assert.ok(!Object.values(graphs[2]!).some((n) => n.class_type.includes("Lora") || n.class_type.includes("LoRA")));
  await assert.rejects(
    () => run({ prompt: "park", model: "Krea 2 Anime-tuned", characters: [{ description: "a" }, { description: "b" }] }),
    /双人同框模式/,
  );
  await assert.rejects(
    () => run({ prompt: "1girl", model: "Krea 2 Anime-tuned", style: "hsr", fast: true }),
    new RegExp(prompts.messages["draw_style_mode_unsupported"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );

  // 3. oneObsessionAnima_v40 走 anima2b 原生 LoraLoader，拒绝 multi
  await run({ prompt: "smile", model: "oneObsessionAnima_v40", character: "claude", fast: true });
  assert.equal(graphs[3]!["1"]?.inputs.unet_name, "oneObsessionAnima_v40.safetensors");
  assert.equal(graphs[3]!["93"]?.class_type, "LoraLoader");
  await assert.rejects(
    () => run({ prompt: "park", model: "oneObsessionAnima_v40", characters: [{ description: "a" }, { description: "b" }] }),
    /双人同框模式/,
  );

  // 4. 省略 model 时回退到 drawBackend 默认底模
  defaultBackend = "anima2.9b";
  await run({ prompt: "smile", fast: true });
  assert.equal(graphs[4]!["1"]?.inputs.unet_name, "2.9V8.safetensors");

  // 5. Krea 2 Anime-tuned 改图（ref）沿用 krea2 自身默认 strength=0.55（不被 tool.ts 硬编码 0.45 覆盖）：
  //    startStep = round(8 × 0.45) = 4 ≥ 2 → 纯 Turbo 从第 4 步起加噪
  mkdirSync(join(WORK, "inbound"), { recursive: true });
  writeFileSync(join(WORK, "inbound", "krea-ref.png"), PNG);
  await run({ prompt: "night, 1girl", model: "Krea 2 Anime-tuned", ref: "inbound/krea-ref.png" });
  assert.equal(graphs[5]!["7"], undefined);
  assert.equal(graphs[5]!["13"]?.inputs.start_at_step, 4);
  // 6. anima3.8b 开放双人 characters + layout 透传，且互斥参数仍严格拒绝
  await run({
    prompt: "2girls, hugging in bedroom",
    characters: [
      { character: "claude", description: "standing in front, smiling" },
      { character: "castorice", description: "hugging from behind" },
    ],
    layout: "foreground_background",
  });
  assert.equal(graphs[6]!["11"]?.class_type, "RSMultiCharacterSampler");
  assert.equal(graphs[6]!["302"]?.class_type, "RSMultiCharacterLoRA");
  assert.equal(graphs[6]!["302"]?.inputs.character1_lora, "claude_girl_anima_lora_clean.safetensors");
  assert.equal(graphs[6]!["302"]?.inputs.character2_lora, "castorice_anima_v2.safetensors");
  assert.equal(graphs[6]!["303"]?.class_type, "RSMultiCharacterPosition");
  assert.equal(graphs[6]!["304"]?.class_type, "RSMultiCharacterInteraction");

  await assert.rejects(
    () => run({ prompt: "cafe", characters: [{ description: "a" }, { description: "b" }], style: "hsr" }),
    new RegExp(prompts.messages["draw_multi_unsupported"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  // 主模型显式传的 ref 现在先过 prepareRef 围栏（规划前预读），再进能力预检
  mkdirSync(join(WORK, "inbound"), { recursive: true });
  writeFileSync(join(WORK, "inbound", "ref.png"), PNG);
  await assert.rejects(
    () => run({ prompt: "cafe", characters: [{ description: "a" }, { description: "b" }], ref: "inbound/ref.png" }),
    new RegExp(prompts.messages["draw_multi_unsupported"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  await assert.rejects(
    () => run({ prompt: "cafe", hd: true, fast: true }),
    new RegExp(prompts.messages["draw_fast_scope"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  // fast + characters 互斥拒绝：快速模式画多人应走单管线纯 prompt
  await assert.rejects(
    () => run({ prompt: "cafe", characters: [{ description: "a" }, { description: "b" }], fast: true }),
    new RegExp(prompts.messages["draw_fast_scope"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  await assert.rejects(
    () => run({ prompt: "cafe", character: "claude", characters: [{ description: "a" }, { description: "b" }] }),
    new RegExp(prompts.messages["draw_characters_conflict"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
});

test("省略 args.model 走默认 drawBackend 时直接由后端显式 JSON 产出默认正负向词", async () => {
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const capturedGraphs: Array<Record<string, { inputs: Record<string, unknown> }>> = [];
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: WORK,
    comfyUrl: "http://127.0.0.1:18191/",
    drawBackend: () => "anima3.8b",
    drawBackends: new Map([["anima3.8b", anima38bBackend]]),
    drawPlan: makeJsonPlan(prompts, () => "anima3.8b", new Map([["anima3.8b", anima38bBackend]])),
    drawExec: async (_url, graph, opts) => {
      capturedGraphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  });
  const api = {
    conversationId: "conv-default-profile",
    callId: "c-default-profile",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-default-profile"] } } : undefined),
    commit: async () => {},
  } as never;
  await tool.execute(legacy({ prompt: "smile", fast: true }) as never, api, {} as never);
  assert.equal(capturedGraphs.length, 1);
  assert.equal(capturedGraphs[0]!["1"]?.inputs.unet_name, "DeltaMix 3.8B V8.safetensors");
  assert.equal(
    capturedGraphs[0]!["4"]?.inputs.text,
    "smile, anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7",
  );
  assert.ok(String(capturedGraphs[0]!["5"]?.inputs.text).includes("bad hands"));
});

test("端到端：fauxProvider 扮演 drawer，instruction → planCloudDraw → 出图落盘 → 写入含 genRef 的增量历史", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const mediaRoot = mkdtempSync(join(WORK, "e2e-"));
  let seenMessages: unknown[] = [];
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("draw", { layout_prompt: "A black-haired girl smiles in daylight.", prompt: "1girl, solo, black hair, smile", model: "Krea 2 Anime-tuned" })]),
    (context) => {
      seenMessages = context.messages as unknown[];
      return fauxAssistantMessage([fauxToolCall("draw", { layout_prompt: "A black-haired girl stands under night city lights.", prompt: "1girl, solo, black hair, night, city lights" })]);
    },
  ]);
  const capturedBackends: string[] = [];
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot,
    comfyUrl: "http://127.0.0.1:18190/",
    models,
    drawerModel: { provider: faux.provider.id, modelId: faux.models[0].id },
    drawExec: async (_url, graph, opts) => {
      capturedBackends.push(graph["50"]?.class_type ?? "");
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  });
  const conv = "conv-e2e-drawer";
  const api = {
    conversationId: conv,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    commit: async () => {},
  } as never;

  const res = (await tool.execute({ instruction: "画一个黑发少女，微笑" } as never, api, {} as never)) as { output: Array<{ type: string; text: string }> };
  const text = res.output.map((o) => o.text).join("\n");
  const file = /gen\/[^\s]+\.png/.exec(text)?.[0];
  assert.ok(file, `回执应含 gen/ 路径：${text}`);
  assert.ok(existsSync(join(mediaRoot, file!)), "出图应落盘到 gen/");
  assert.equal(faux.state.callCount, 1);
  assert.equal(capturedBackends[0], "YugangDashScopeImage", "主鱼 draw 始终锁定 anima3.8b-wan");
  assert.equal(anima38bWanBackend.noRetryOnExecError, true);

  // 第二轮：历史上下文（含 genRef）以纯文本块拼入当轮 user 消息，供增量改图
  const api2 = { ...api, snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r2"] } } : undefined) } as never;
  await tool.execute({ instruction: "改成夜景" } as never, api2, {} as never);
  assert.equal(faux.state.callCount, 2);
  const serialized = JSON.stringify(seenMessages);
  assert.match(serialized, /画一个黑发少女，微笑/);
  assert.ok(serialized.includes(file!), "历史应带上出图路径 genRef");
  assert.match(serialized, /改成夜景/);
  assert.equal((seenMessages as Array<{ role: string }>).filter((m) => m.role === "assistant").length, 0, "不得伪造 assistant 历史消息");
});

test("C2 双层防重 POST：noRetryOnExecError 后端执行期失败保持 submitted=true 抛 draw_uncertain；仅 4xx rejectedBeforeRun=true 允许重试", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");

  let execCount = 0;
  let mode: "exec_error" | "rejected_before_run" | "ok" = "exec_error";
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "c2-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawPlan: makeJsonPlan(prompts, () => "anima3.8b-wan", backends),
    drawExec: async (_url, _graph, opts) => {
      execCount += 1;
      opts.onSubmitted();
      if (mode === "exec_error") throw new ComfyExecutionFailed("execution failed");
      if (mode === "rejected_before_run") throw new ComfyExecutionFailed("rejected", { rejectedBeforeRun: true });
      return PNG;
    },
    react: () => {},
  });

  const makeApi = (conv: string, round: string) => ({
    conversationId: conv,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async () => {},
  }) as never;

  // 1. 执行期失败（rejectedBeforeRun=false）：submitted 保持 true，同轮重试抛 draw_uncertain
  await assert.rejects(
    () => tool.execute(legacy({ prompt: "1girl", layout_prompt: "a girl" }) as never, makeApi("conv-c2-exec", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
  );
  assert.equal(execCount, 1);
  await assert.rejects(
    () => tool.execute(legacy({ prompt: "1girl", layout_prompt: "a girl" }) as never, makeApi("conv-c2-exec", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_uncertain"],
  );
  assert.equal(execCount, 1, "不得再次进入 execGraph 二次 POST");

  // 2. 提交前 4xx 拒收（rejectedBeforeRun=true）：submitted 复位为 false，同轮允许重试并成功
  mode = "rejected_before_run";
  await assert.rejects(
    () => tool.execute(legacy({ prompt: "1girl", layout_prompt: "a girl" }) as never, makeApi("conv-c2-4xx", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
  );
  mode = "ok";
  const retried = await tool.execute(legacy({ prompt: "1girl", layout_prompt: "a girl" }) as never, makeApi("conv-c2-4xx", "r1"), {} as never) as {
    output: Array<{ text: string }>;
  };
  assert.match(retried.output[0]!.text, /^gen\/.*\.png/);
  assert.equal(execCount, 3);
});

test("drawSessions 上下文字符预算为 12000：两轮合计 >6000 且 <12000 时历史两轮均保留", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const seenTurnCounts: number[] = [];
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "budget-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawPlan: async (input) => {
      seenTurnCounts.push(input.store.snapshot(input.sessionKey).turns.length);
      const args: DrawArgs = { layout_prompt: "A".repeat(1700), prompt: "B".repeat(1700) };
      const resolved = resolveDrawRequest(args, { messages: prompts.messages, drawBackend: () => "anima3.8b-wan", drawBackends: backends, maxPromptLength: 2000 });
      return { args, resolved, argsJson: JSON.stringify(args), generation: input.store.snapshot(input.sessionKey).generation };
    },
    drawExec: async (_url, _graph, opts) => { opts.onSubmitted(); return PNG; },
    react: () => {},
  });
  const conv = "conv-budget-12000";
  const runRound = (r: string) => tool.execute(
    { instruction: "C".repeat(300) } as never,
    { conversationId: conv, callId: r, snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [r] } } : undefined), commit: async () => {} } as never,
    {} as never,
  );
  await runRound("r1");
  await runRound("r2");
  await runRound("r3");
  // 每轮 user(300) + argsJson(~3430) ≈ 3730 chars；2 轮 ≈ 7460 chars（>6000 且 <12000），第 3 轮应看到 2 轮而非被 6000 裁剪为 1 轮
  assert.deepEqual(seenTurnCounts, [0, 1, 2]);
});

test("pending 跨 scopeKey 互斥：同会话另一轮（不同 scopeKey）不得用 pending:false 的新状态覆盖在途状态；pending 复位只在最外层 finally", async () => {
  // 用一个可放行的规划闸把第 1 次画图卡在 pending 期间
  let release!: () => void;
  let planCalls = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const textPlan = makeTextPlan(prompts);
  const h = createHarness({
    planImpl: async (input) => {
      planCalls += 1;
      if (planCalls === 1) await gate;
      return textPlan(input);
    },
  });
  const conv = "conv-cross-scope";
  // 修复前：第 2 次调用因 scopeKey 不同新建 { pending: false } 覆盖在途状态 → 不报 draw_inflight 且并发跑了第 2 次规划；
  // 第 1 次收尾时释放的是已被替换的旧状态对象，新状态对象的 pending 永远为 true → 该会话后续全部 draw_inflight
  const first = h.run({ instruction: "第一张" }, conv, "round-a");
  await waitFor(() => planCalls === 1, "第 1 次进入规划");
  assert.equal(await h.expectReject({ instruction: "第二张" }, conv, "round-b"), h.prompts.messages["draw_inflight"], "在途期间同会话另一轮必须 draw_inflight");
  assert.equal(planCalls, 1, "被拒的调用不得起规划");
  release();
  assert.match(await first, /^gen\/.*\.png/, "第 1 张正常出图");
  // 在途结束后同会话恢复可画（证明在途状态的 finally 真正复位了 pending）
  assert.match(await h.run({ instruction: "第三张" }, conv, "round-c"), /^gen\/.*\.png/, "在途结束后恢复可画");
  assert.equal(planCalls, 2);
  assert.equal(h.execCalls.length, 2);
  // 源码形态：pending 置位 / 复位各只一处，复位在最外层 finally（覆盖两段 prepareRef，中间无互斥空窗）
  const src = readFileSync(join(ROOT, "src/tools/draw/tool.ts"), "utf8");
  const start = src.indexOf("export async function execLocalDrawKernel(");
  const body = src.slice(start, src.indexOf("\n}\n", src.indexOf("const resolved = plan.resolved;", start)) + 3);
  assert.equal(body.split("state.pending = true;").length - 1, 1, "pending 只置位一次");
  assert.equal(body.split("state.pending = false;").length - 1, 1, "pending 只在最外层 finally 复位一次");
  const outerTry = body.indexOf("// pending 从规划前");
  assert.ok(outerTry > 0, "必须有最外层 try/finally 注释锁定位");
  const secondPrepare = body.indexOf("refBuffer ?? await prepareRef(");
  assert.ok(secondPrepare > outerTry && secondPrepare < body.lastIndexOf("} finally {"), "第二段 prepareRef 必须落在最外层 try 内");
});

test("规划失败：固定 draw_plan_failed 不透上游原文、不锁轮、不计 submitted；单轮超 2 次被拒；下一轮恢复", async () => {
  let fail = true;
  const h = createHarness({ planImpl: makeTextPlan(loadPrompts(join(ROOT, "prompt")), { fail: () => fail }) });
  const first = await h.expectReject({ instruction: "画只猫" }, "conv-plan-fail", "r1");
  assert.equal(first, h.prompts.messages["draw_plan_failed"]);
  assert.ok(!/secret upstream/.test(first), "不得透上游原文");
  assert.equal(h.execCalls.length, 0);
  assert.equal(h.longWorks.length, 0);
  await h.expectReject({ instruction: "画只猫" }, "conv-plan-fail", "r1");
  const third = await h.expectReject({ instruction: "画只猫" }, "conv-plan-fail", "r1");
  assert.equal(third, h.prompts.messages["draw_plan_limit"]);

  // 规划失败不置 submitted/used：下一轮计数清零，恢复后可正常出图
  fail = false;
  const ok = await h.run({ instruction: "画只猫" }, "conv-plan-fail", "r2");
  assert.match(ok, /^gen\/.*\.png/);
  assert.equal(h.execCalls.length, 1);
});

test("reset 竞态：规划成功后才清写历史；规划失败不破坏既有历史；pos / neg 直通词不进入 drawer 规划输入", async () => {
  let fail = false;
  let snapshotTurns = -1;
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const h = createHarness({
    bypassOf: (round) => ({ pos: `BP-${String(round)}`, neg: `BN-${String(round)}` }),
    planImpl: makeTextPlan(prompts, {
      code: "invalid_args",
      fail: () => fail,
      onInput: (input) => { snapshotTurns = input.store.snapshot(input.sessionKey).turns.length; },
    }),
  });
  const conv = "conv-reset";
  await h.run({ instruction: "第一张" }, conv, "r1");
  await h.run({ instruction: "第二张" }, conv, "r2");
  assert.equal(snapshotTurns, 1, "增量模式应看到 1 轮历史");
  assert.equal(h.builds.at(-1)?.request.pos, "BP-r2", "pos 直通词只在单飞锁内经 buildDrawGraph 注入图");
  assert.equal(h.builds.at(-1)?.request.neg, "BN-r2");

  // reset 规划期仍带旧历史（规划成功后由工具 reset+append）；失败则旧历史完好
  await h.run({ instruction: "全新画面", reset: true }, conv, "r3");
  assert.equal(snapshotTurns, 2, "规划期 store 尚未清空");
  fail = true;
  const failed = await h.expectReject({ instruction: "再来一张全新的", reset: true }, conv, "r4");
  assert.equal(failed, h.prompts.messages["draw_plan_failed"]);
  fail = false;
  await h.run({ instruction: "第三张" }, conv, "r5");
  assert.equal(snapshotTurns, 1, "reset 成功后只剩 1 轮；失败的 reset 不动历史");

  // pos / neg 直通词严禁进入 drawer 规划输入
  assert.ok(!JSON.stringify(h.planInputs).includes("BP-"), "规划输入不得含 pos 直通词");
  assert.ok(!JSON.stringify(h.planInputs).includes("BN-"), "规划输入不得含 neg 直通词");
});

test("主模型显式传 ref：空白/非法类型/越界路径一律拒绝，且越界 ref 不调 drawPlan、不消耗规划", async () => {
  const reached: PlanCloudDrawInput[] = [];
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const h = createHarness({ planImpl: makeTextPlan(prompts, { onInput: (input) => reached.push(input) }) });
  const outside = (ref: string) => renderTemplate(h.prompts.messages["draw_ref_outside"]!, { ref });
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: "" }, "conv-ref-blank", "r1"), outside(""));
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: "   " }, "conv-ref-blank", "r1"), outside("   "));
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: "[]" }, "conv-ref-blank", "r1"), outside("[]"));
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: 123 }, "conv-ref-blank", "r1"), h.prompts.messages["draw_ref_type"]);
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: "../etc/passwd" }, "conv-ref-outside", "r1"), outside("../etc/passwd"));
  assert.equal(await h.expectReject({ instruction: "改一下这张", ref: "gen/not-exist.png" }, "conv-ref-missing", "r1"), renderTemplate(h.prompts.messages["draw_ref_missing"]!, { ref: "gen/not-exist.png" }));
  assert.equal(reached.length, 0, "ref 预检失败不得进入 drawPlan");
  assert.equal(h.uploadCalls.length, 0);

  // 合法 inbound ref：规划前已预读（explicitRef 传入规划），改图出图正常
  const hJson = createHarness({ initialBackend: "fake_sdxl" });
  mkdirSync(join(hJson.mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(hJson.mediaRoot, "inbound", "a.png"), PNG);
  const ok = await hJson.run({ prompt: "1girl, smile", ref: "inbound/a.png" }, "conv-ref-ok", "r1");
  assert.match(ok, /^gen\/.*\.png/);
  assert.equal(hJson.planInputs.length, 1);
  assert.equal(hJson.planInputs[0].explicitRef, "inbound/a.png");
  assert.equal(hJson.builds[0].request.mode, "ref");
});

test("入口校验：instruction 必填且 ≤2000 字；未配 models/drawerModel 时 fail closed 抛 draw_plan_failed", async () => {
  const h = createHarness();
  assert.equal(await h.expectReject({}, "conv-instr", "r1"), h.prompts.messages["draw_instruction"]);
  assert.equal(await h.expectReject({ instruction: "   " }, "conv-instr", "r1"), h.prompts.messages["draw_instruction"]);
  assert.equal(await h.expectReject({ instruction: "x".repeat(2001) }, "conv-instr", "r1"), h.prompts.messages["draw_instruction"]);
  assert.equal(h.planInputs.length, 0, "入口拒绝不得进入规划");
  const reached: PlanCloudDrawInput[] = [];
  const hText = createHarness({ planImpl: makeTextPlan(h.prompts, { onInput: (input) => reached.push(input) }) });
  const ok = await hText.run({ instruction: "x".repeat(2000) }, "conv-instr", "r1");
  assert.match(ok, /^gen\/.*\.png/);
  assert.equal(reached.length, 1, "2000 字边界放行进入规划");

  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: WORK,
    comfyUrl: "http://127.0.0.1:18190/",
    drawExec: async (_url, _graph, opts) => { opts.onSubmitted(); return PNG; },
    react: () => {},
  });
  const api = {
    conversationId: "conv-no-drawer",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    commit: async () => {},
  } as never;
  await assert.rejects(
    () => tool.execute({ instruction: "画只猫" } as never, api, {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_plan_failed"],
  );
});

test("drawMainBackend 热切 workflow：支持 anima3.8b-wan / anima3.8b / krea2 且不受主模型影响", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const mediaRoot = mkdtempSync(join(WORK, "media-draw-main-backend-"));

  const dualArgs = {
    layout_prompt: "A black-haired girl standing under sakura trees, smiling.",
    prompt: "1girl, solo, black hair, smile, sakura petals",
  };
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("draw", dualArgs)]),
    fauxAssistantMessage([fauxToolCall("draw", dualArgs)]),
    fauxAssistantMessage([fauxToolCall("draw", dualArgs)]),
    fauxAssistantMessage([fauxToolCall("draw", dualArgs)]),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const drawerModel = { provider: faux.getModel().provider, modelId: faux.getModel().id };

  const runWithBackend = async (convId: string, drawMainBackend?: () => string) => {
    const graphs: Graph[] = [];
    const tool = createDrawTool(manifests.get("draw")!, {
      prompts,
      mediaRoot,
      comfyUrl: "http://127.0.0.1:18190/",
      models,
      drawerModel,
      ...(drawMainBackend ? { drawMainBackend } : {}),
      drawExec: async (_url, graph, opts) => {
        graphs.push(graph);
        opts.onSubmitted();
        return PNG;
      },
      react: () => {},
    });
    const api = {
      conversationId: convId,
      callId: "c1",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async () => {},
    } as never;
    const result = await tool.execute({ instruction: "画一个黑发少女" } as never, api, {} as never);
    assert.match((result.output[0] as { text: string }).text, /gen\/.*\.png/);
    return graphs[0];
  };

  const hasWanNode = (g: Graph) => Object.values(g).some((n) => n.class_type === "YugangDashScopeImage");

  const animaGraph = await runWithBackend("conv-anima", () => "anima3.8b");
  assert.equal(hasWanNode(animaGraph), false, "drawMainBackend=anima3.8b 必须走纯本地 anima3.8b，不含 YugangDashScopeImage");

  const kreaGraph = await runWithBackend("conv-krea2", () => "krea2");
  assert.equal(hasWanNode(kreaGraph), false, "drawMainBackend=krea2 必须走 krea2，不含 YugangDashScopeImage");

  const wanGraph = await runWithBackend("conv-wan", () => "anima3.8b-wan");
  assert.equal(hasWanNode(wanGraph), true, "drawMainBackend=anima3.8b-wan 必须走 anima3.8b-wan");

  const defaultGraph = await runWithBackend("conv-default");
  assert.equal(hasWanNode(defaultGraph), true, "缺省 drawMainBackend 必须保持 anima3.8b-wan");
});

test("角色卡端到端出图：单飞锁内按内容哈希上传角色卡与风格锚点、生成 card.json 图；uploadStaticRefImage 缓存与驱逐自愈", async () => {
  const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const cardsRoot = mkdtempSync(join(WORK, "cards-e2e-"));
  mkdirSync(join(cardsRoot, "characters"), { recursive: true });
  mkdirSync(join(cardsRoot, "style-anchors"), { recursive: true });
  for (const id of ["01", "02", "03"]) writeFileSync(join(cardsRoot, "style-anchors", `${id}.jpg`), MINIMAL_JPEG);
  writeFileSync(join(cardsRoot, "characters", "deepseek.jpg"), MINIMAL_JPEG);

  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  // 1. tool.ts 端到端接线（经 drawCardsRoot + drawUploadStaticRef 注入）
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("draw", {
        layout_prompt: "Image 1 character standing by the sea",
        prompt: "1girl, ocean breeze",
        characters: ["deepseek"],
      }),
    ]),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);

  const uploadedNames: string[] = [];
  const capturedGraphs: Graph[] = [];
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "media-cards-")),
    comfyUrl: "http://127.0.0.1:18190/",
    models,
    drawerModel: { provider: faux.provider.id, modelId: faux.models[0].id },
    drawCardsRoot: cardsRoot,
    drawUploadStaticRef: async (_url, _bytes, filename) => {
      uploadedNames.push(filename);
      return filename;
    },
    drawExec: async (_url, graph, opts) => {
      capturedGraphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  });

  const res = (await tool.execute(
    { instruction: "画一张鲸鱼娘海边照" } as never,
    {
      conversationId: "conv-cards-e2e",
      callId: "c1",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async () => {},
    } as never,
    {} as never,
  )) as { output: Array<{ text: string }> };
  assert.match(res.output[0]!.text, /^gen\/.*\.png/);
  assert.equal(uploadedNames.length, 4);
  assert.match(uploadedNames[0]!, /^yugang-card-deepseek-[a-f0-9]{12}\.jpg$/);
  assert.match(uploadedNames[1]!, /^yugang-style-01-[a-f0-9]{12}\.jpg$/);
  assert.match(uploadedNames[2]!, /^yugang-style-02-[a-f0-9]{12}\.jpg$/);
  assert.match(uploadedNames[3]!, /^yugang-style-03-[a-f0-9]{12}\.jpg$/);

  const g = capturedGraphs[0]!;
  assert.equal(g["11"], undefined);
  assert.deepEqual(g["50"]?.inputs.reference_image, ["52", 0]);
  assert.deepEqual(g["50"]?.inputs.reference_image_4, ["55", 0]);
  assert.equal(g["310"]?.class_type, "AnimaLoRARemapTagLoader");
  assert.ok(String(g["25"]?.inputs.text).includes("aigirls（deepseek）"));

  // 2. 本地 HTTP 服务实测 uploadStaticRefImage 缓存命中、失败清缓存、evictStaticRefImages 及 tool.ts rejectedBeforeRun 自愈驱逐
  let uploadPostCount = 0;
  let failNextUpload = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/upload/image" && req.method === "POST") {
        uploadPostCount += 1;
        if (failNextUpload) {
          failNextUpload = false;
          res.writeHead(500);
          res.end("boom");
          return;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        const m = /filename="([^"]+)"/.exec(body);
        const name = m?.[1] ?? "unknown.jpg";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name, subfolder: "", type: "input" }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const comfyBase = `http://127.0.0.1:${addr.port}/`;
  const comfyNoSlash = `http://127.0.0.1:${addr.port}`;

  try {
    const fileA = "yugang-card-deepseek-0123456789ab.jpg";
    const fileB = "yugang-card-claude-abcdef012345.jpg";

    // 首次上传 POST 1 次；二次调用（含尾斜杠差异）命中缓存不再 POST
    assert.equal(await uploadStaticRefImage(comfyBase, MINIMAL_JPEG, fileA), fileA);
    assert.equal(await uploadStaticRefImage(comfyNoSlash, MINIMAL_JPEG, fileA), fileA);
    assert.equal(uploadPostCount, 1);

    // 上传失败不留坏缓存，重试可再次 POST 成功
    failNextUpload = true;
    await assert.rejects(() => uploadStaticRefImage(comfyBase, MINIMAL_JPEG, fileB));
    assert.equal(uploadPostCount, 2);
    assert.equal(await uploadStaticRefImage(comfyBase, MINIMAL_JPEG, fileB), fileB);
    assert.equal(uploadPostCount, 3);

    // evictStaticRefImages 驱逐后重新 POST
    evictStaticRefImages(comfyBase, [fileA]);
    assert.equal(await uploadStaticRefImage(comfyBase, MINIMAL_JPEG, fileA), fileA);
    assert.equal(uploadPostCount, 4);

    // tool.ts 捕获 ComfyExecutionFailed(rejectedBeforeRun: true) 时自动驱逐本次上传的静态图缓存
    const faux2 = fauxProvider();
    faux2.setResponses([
      fauxAssistantMessage([
        fauxToolCall("draw", {
          layout_prompt: "Image 1 character smiling",
          prompt: "1girl, smile",
          characters: ["deepseek"],
        }),
      ]),
      fauxAssistantMessage([
        fauxToolCall("draw", {
          layout_prompt: "Image 1 character smiling",
          prompt: "1girl, smile",
          characters: ["deepseek"],
        }),
      ]),
    ]);
    const models2 = createModels();
    models2.setProvider(faux2.provider);
    let rejectFirstExec = true;
    const beforeToolPosts = uploadPostCount;
    const toolWithRealUpload = createDrawTool(manifests.get("draw")!, {
      prompts,
      mediaRoot: mkdtempSync(join(WORK, "media-cards-evict-")),
      comfyUrl: comfyBase,
      models: models2,
      drawerModel: { provider: faux2.provider.id, modelId: faux2.models[0].id },
      drawCardsRoot: cardsRoot,
      drawExec: async (_url, _graph, opts) => {
        opts.onSubmitted();
        if (rejectFirstExec) {
          rejectFirstExec = false;
          throw new ComfyExecutionFailed("400 missing image", { rejectedBeforeRun: true });
        }
        return PNG;
      },
      react: () => {},
    });
    const apiEvict = {
      conversationId: "conv-cards-evict",
      callId: "c1",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async () => {},
    } as never;

    await assert.rejects(
      () => toolWithRealUpload.execute({ instruction: "画鲸鱼娘" } as never, apiEvict, {} as never),
      (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
    );
    assert.equal(uploadPostCount - beforeToolPosts, 4, "首次上传 4 张静态图");

    const okAfterEvict = (await toolWithRealUpload.execute(
      { instruction: "画鲸鱼娘" } as never,
      apiEvict,
      {} as never,
    )) as { output: Array<{ text: string }> };
    assert.match(okAfterEvict.output[0]!.text, /^gen\/.*\.png/);
    assert.equal(uploadPostCount - beforeToolPosts, 8, "rejectedBeforeRun 驱逐缓存后，同轮重试重新上传 4 张静态图");
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

test("无卡角色 LoRA 兜底端到端：drawer 按需召回进 user 消息 → character + clothes 解析 role.lora → single.json 图在 310 挂 AnimaLoRARemapTagLoader", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  let seenContext: { systemPrompt?: string; messages: unknown[] } | undefined;
  const faux = fauxProvider();
  faux.setResponses([
    (context) => {
      seenContext = context as unknown as { systemPrompt?: string; messages: unknown[] };
      return fauxAssistantMessage([
        fauxToolCall("draw", {
          layout_prompt: "A girl with long brown hair standing in a garden, sunlight",
          prompt: "1girl, long brown hair, garden, sunlight. Soft warm light",
          ratio: "3:4",
          character: "eden",
          clothes: true,
        }),
      ]);
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const capturedGraphs: Graph[] = [];
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "media-role-")),
    comfyUrl: "http://127.0.0.1:18190/",
    models,
    drawerModel: { provider: faux.provider.id, modelId: faux.models[0].id },
    drawExec: async (_url, graph, opts) => {
      capturedGraphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  });
  const conv = "conv-role-lora-e2e";
  const api = {
    conversationId: conv,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    commit: async () => {},
  } as never;

  const res = (await tool.execute({ instruction: "画一张伊甸站在花园里" } as never, api, {} as never)) as { output: Array<{ type: string; text: string }> };
  assert.match(res.output[0]!.text, /^gen\/.*\.png/);

  // 1. drawer 侧：召回块只进当轮 user 消息，systemPrompt 不含动态条目
  assert.ok(seenContext);
  const userContent = JSON.stringify(seenContext.messages);
  assert.match(userContent, /【可用角色 LoRA 兜底（无角色卡，仅单人可用）】/);
  assert.match(userContent, /- eden \| /);
  assert.doesNotMatch(String(seenContext.systemPrompt), /- eden \| /);

  // 2. 出图侧：走 single.json（非角色卡 card.json），310 挂 Anima 家族角色 LoRA，下游全部改接
  const g = capturedGraphs[0]!;
  assert.equal(g["11"]?.class_type, "KSampler", "无角色卡时仍走 single.json 两段精修");
  assert.equal(g["50"]?.inputs.reference_image, undefined, "不得误入角色卡参考图模式");
  assert.deepEqual(g["310"], {
    class_type: "AnimaLoRARemapTagLoader",
    inputs: {
      model: ["902", 0],
      clip: ["2", 0],
      text: "<lora:Eden_Hi3_Anima-01.safetensors:0.8>",
      default_weight: 1,
      weight_multiplier: 1,
      auto_remap: true,
      save_remapped: false,
      extend_to_new_layers: false,
      extend_strength: 0.5,
      manifest: "Auto (Recommended)",
    },
  });
  for (const id of ["101", "27", "213"]) assert.deepEqual(g[id]?.inputs.model, ["310", 0], `节点 ${id} model 应改接 310`);
  for (const id of ["7", "8", "25", "26", "212", "213"]) assert.deepEqual(g[id]?.inputs.clip, ["310", 1], `节点 ${id} clip 应改接 310`);
  assert.deepEqual(g["11"]?.inputs.model, ["101", 0]);
  const positive = String(g["25"]?.inputs.text);
  assert.match(positive, /1girl, EdenHi3, Edn_1, /, "角色触发词（保留下划线）并入 V8 正向词");
  assert.equal(String(g["7"]?.inputs.text), positive);
  assert.match(String(g["212"]?.inputs.text), /EdenHi3/, "单人 FaceDetailer 带角色触发词");
  assert.doesNotMatch(String(g["50"]?.inputs.prompt), /EdenHi3/, "Wan 2.7 打底 layoutPrompt 不混入角色触发词");

  // 3. 第二轮：历史上下文以纯文本块拼入 user 消息，保留 character / clothes（不含 ref），且历史里的角色名同样驱动按需召回
  faux.setResponses([
    (context) => {
      seenContext = context as unknown as { systemPrompt?: string; messages: unknown[] };
      return fauxAssistantMessage([
        fauxToolCall("draw", {
          layout_prompt: "A girl with long brown hair standing in a garden at night",
          prompt: "1girl, long brown hair, garden, night. Cool moonlight",
          ratio: "3:4",
          character: "eden",
          clothes: true,
        }),
      ]);
    },
  ]);
  const api2 = { ...api, snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r2"] } } : undefined) } as never;
  await tool.execute({ instruction: "改成夜景" } as never, api2, {} as never);
  assert.equal(capturedGraphs.length, 2);
  assert.equal(capturedGraphs[1]!["310"]?.class_type, "AnimaLoRARemapTagLoader");
  // faux provider 的 context.messages 为 pi-ai 规范化格式：messages[0] 是 system，user 在其后
  const secondRoles = seenContext!.messages.map((m) => (m as { role: string }).role);
  assert.equal(secondRoles.filter((r) => r === "assistant").length, 0, "历史以纯文本块拼入 user 消息，不伪造 assistant 历史消息");
  const secondUser = String((seenContext!.messages.find((m) => (m as { role: string }).role === "user") as { content: string }).content);
  assert.match(secondUser, /【历史上下文】/);
  assert.match(secondUser, /"character":"eden"/, "历史 draw 参数保留 character");
  assert.match(secondUser, /"clothes":true/, "历史 draw 参数保留 clothes");
  assert.match(secondUser, /- eden \| /, "不含角色名的本轮指令仍可由历史驱动召回");
});
