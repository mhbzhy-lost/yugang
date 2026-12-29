/**
 * draw 内核（Plan 2026-12-17 Wave 1 Task 4 拍平二级规划器后）测试：
 *  - 画师直出 10 键双轨参数 → `prepareCloudDrawArgs` 零 LLM 确定性校验（Wan 必填 layout_prompt、非 Wan 可单轨、
 *    prompt 纯英文、tag-only 底模纯 Danbooru、model / style 绝不收、角色卡自纠提示）→ ref 白名单硬绑定 → 单飞锁内 ComfyUI；
 *  - 参数校验失败计数 3 次（复用 draw_plan_limit）、不置 submitted / used、下一轮恢复；
 *  - drawSessions 增量历史：userSummary 回落 layout_prompt / prompt 前 200 字、reset 出图成功后才清、genRef 供下一轮 ref 白名单；
 *  - 热切底模、drawEnabled 双复核、onLongWork 时序、stageNodes 透传、取消围栏、outbox 机械直发与 fallback、
 *    C2 双层防重 POST、pending 跨 scopeKey 互斥、角色卡端到端（含 uploadStaticRefImage 缓存与驱逐自愈）、
 *    无卡角色 LoRA 兜底端到端。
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
import {
  createDrawTool,
  execLocalDrawKernel,
  resetDrawSessionForTest,
  snapshotDrawSession,
  MAX_ARG_FAILURES_PER_ROUND,
  type DrawKernelInput,
  type DrawToolArgs,
} from "../src/tools/draw/tool.ts";
import {
  MAIN_DRAW_BACKEND_ID,
  buildDrawHistoryBlock,
  buildRoleRecallBlock,
  drawModelKeyOfBackend,
  normalizeRefInput,
  pickCloudDrawArgs,
  prepareCloudDrawArgs,
  sessionGenRefsOf,
} from "../src/tools/draw/cloud-args.ts";
import { loadAvailableCharacterCards } from "../src/tools/draw/character-cards.ts";
import type { AvailableCardCatalog } from "../src/tools/draw/character-cards.ts";
import type { DrawBackend, DrawBuildRequest, DrawBuiltGraph, DrawRatio } from "../src/tools/draw/backends/types.ts";
import type { BypassPayload } from "../src/qq/bypass.ts";
import { ComfyExecutionFailed, evictStaticRefImages, uploadStaticRefImage, type ExecOpts, type Graph } from "../src/tools/draw/engine.ts";
import { renderPromptTemplate } from "../src/tools/draw/backends/anima-primitives.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import { OutboundEntry, type OutboundPayload } from "../src/tools/say-shared.ts";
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

interface HarnessOptions {
  initialBackend?: string;
  initialEnabled?: boolean;
  failEnqueue?: boolean;
  bypassOf?: (round: unknown) => BypassPayload | undefined;
  execImpl?: (url: string, graph: Graph, execOpts: ExecOpts) => Promise<Buffer>;
  /** onOutboundEnqueued 回调抛错（验证回调异常被隔离，不影响 draw 返回） */
  enqueuedThrows?: boolean;
  drawCardsRoot?: string;
  drawMainBackend?: () => string;
}

interface KernelOpts {
  allowedExplicitRefs?: readonly string[];
  userSummary?: string;
}

/** 同一份依赖同时喂 createDrawTool（主鱼 outbox 集成）与 execLocalDrawKernel（子代理白名单 / 摘要透传）。 */
function createHarness(opts: HarnessOptions = {}) {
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
  const outbox: Array<Record<string, unknown>> = [];
  const enqueued: string[] = [];
  const outboundEntries: Array<Record<string, unknown>> = [];
  const backends = makeFixtureBackends(builds);

  const deps = {
    prompts,
    mediaRoot,
    comfyUrl: "http://127.0.0.1:18190/",
    drawEnabled: () => enabled,
    drawMainBackend: opts.drawMainBackend ?? (() => backendId),
    drawBackends: backends,
    ...(opts.drawCardsRoot ? { drawCardsRoot: opts.drawCardsRoot } : {}),
    bypassOf: opts.bypassOf,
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
  } as unknown as ToolPackageDeps;

  const tool = createDrawTool(manifests.get("draw")!, deps);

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

  /** 主鱼路径：createDrawTool → enqueueOutbound（outbox 两阶段入队，失败回退 say_media 文案）。 */
  const run = async (
    rawArgs: Record<string, unknown>,
    conv = "conv-default",
    round: string | undefined = "round-1",
    signal?: AbortSignal,
  ) => {
    const res = (await tool.execute(rawArgs as never, apiFor(conv, round) as never, { abortSignal: signal } as never)) as {
      output: Array<{ type: string; text: string }>;
    };
    return res.output.map((o) => o.text).join("\n");
  };

  /** 子代理路径：直接调内核，可透传 allowedExplicitRefs / userSummary；send 直接落 outbox。 */
  const kernel = async (
    rawArgs: Record<string, unknown>,
    conv = "conv-default",
    round: string | undefined = "round-1",
    kernelOpts: KernelOpts = {},
    signal?: AbortSignal,
  ) => {
    const input: DrawKernelInput = {
      args: rawArgs as DrawToolArgs,
      scope: { conversationId: conv, scopeKey: round ?? "no-round", ...(round !== undefined ? { round } : {}) },
      deps,
      send: async (payload: OutboundPayload) => {
        outbox.push({ ...payload, status: "queued", attempts: 0 });
      },
      ...(signal ? { signal } : {}),
      ...(kernelOpts.allowedExplicitRefs !== undefined ? { allowedExplicitRefs: kernelOpts.allowedExplicitRefs } : {}),
      ...(kernelOpts.userSummary !== undefined ? { userSummary: kernelOpts.userSummary } : {}),
    };
    const res = await execLocalDrawKernel(input);
    return res.output.map((o) => o.text).join("\n");
  };

  const expectReject = async (
    args: Record<string, unknown>,
    conv: string,
    round: string | undefined = "round-1",
    kernelOpts: KernelOpts = {},
  ): Promise<string> => {
    try {
      await kernel(args, conv, round, kernelOpts);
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
    deps,
    builds,
    execCalls,
    uploadCalls,
    longWorks,
    stageEvents,
    outbox,
    enqueued,
    outboundEntries,
    setBackend: (id: string) => { backendId = id; },
    setEnabled: (flag: boolean) => { enabled = flag; },
    run,
    kernel,
    expectReject,
  };
}

/** 合并各工具 messages.json 后的中心文案（draw_* / look_* / search_* 都在工具包里，必须先 mergeToolMessages）。 */
function mergedMessages(): Record<string, string> {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return prompts.messages;
}

const WAN_ARGS = { layout_prompt: "A black-haired girl standing under sakura trees, smiling.", prompt: "1girl, solo, black hair, smile, sakura petals" };

// ───────────────────────── cloud-args：纯函数层 ─────────────────────────

test("pickCloudDrawArgs：只认 11 键（含可选 description），model / style / RS 双人键一律丢弃，characters → cardCharacters，非对象拒绝", () => {
  const messages = mergedMessages();
  const picked = pickCloudDrawArgs({
    layout_prompt: "a girl",
    prompt: "1girl, smile",
    description: "Soft warm light on a smiling girl",
    ratio: "16:9",
    ref: "inbound/a.png",
    hd: true,
    characters: ["elia", "eden"],
    character: "claude",
    clothes: true,
    shoes: false,
    model: "Krea 2 Anime-tuned",
    style: "hsr",
    layout: "left_right",
    framing: "wide",
    characters_legacy: [{ description: "a" }],
  }, messages);
  assert.deepEqual(picked, {
    layout_prompt: "a girl",
    prompt: "1girl, smile",
    description: "Soft warm light on a smiling girl",
    ratio: "16:9",
    ref: "inbound/a.png",
    hd: true,
    cardCharacters: ["elia", "eden"],
    character: "claude",
    clothes: true,
    shoes: false,
  });
  assert.ok(!("model" in picked) && !("style" in picked), "model / style 绝不进画图参数");

  assert.throws(() => pickCloudDrawArgs("x", messages), /JSON object/);
  assert.throws(() => pickCloudDrawArgs([1], messages), /JSON object/);
  assert.throws(() => pickCloudDrawArgs({ prompt: "a", characters: "elia" }, messages), new RegExp(messages["draw_card_characters_type"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.throws(() => pickCloudDrawArgs({ prompt: "a", characters: ["elia", ""] }, messages), new RegExp(messages["draw_card_characters_type"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.throws(() => pickCloudDrawArgs({ prompt: "a", character: 42 }, messages), new RegExp(messages["draw_character_type"]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // 空数组 / null / undefined 的 characters 与 character 归一为不传
  assert.deepEqual(pickCloudDrawArgs({ prompt: "a", characters: [], character: null }, messages), { prompt: "a" });
  // 可选字段的 null 同样归一为省略（OpenAI 兼容模型常吐 null，不该白耗画师的 argFailures）
  assert.deepEqual(pickCloudDrawArgs({ prompt: "a", layout_prompt: null, ratio: null, ref: null, hd: null, fast: null, clothes: null, shoes: null }, messages), { prompt: "a" });
  assert.deepEqual(pickCloudDrawArgs({ prompt: "a", description: null }, messages), { prompt: "a" }, "description 的 null 归一为省略");
  assert.equal(normalizeRefInput("  [inbound/a.png]  "), "inbound/a.png");
  assert.equal(normalizeRefInput(""), undefined);
  assert.equal(normalizeRefInput(undefined), undefined);
});

test("prepareCloudDrawArgs：默认 Wan 底模 layout_prompt 必填 ≤2000；非 Wan 底模允许单轨；prompt 必填且纯英文", () => {
  const messages = mergedMessages();
  const backends = makeFixtureBackends([]);
  const wanOnly = new Map<string, DrawBackend>([...backends, [MAIN_DRAW_BACKEND_ID, { ...backends.get("fake_sdxl")!, id: MAIN_DRAW_BACKEND_ID, capabilities: { ...backends.get("fake_sdxl")!.capabilities, characterCards: true } }]]);

  // Wan：缺 layout_prompt / 空 / 超长 一律拒绝
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl" }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly }), (e: unknown) => e instanceof Error && e.message === messages["draw_layout_prompt"]);
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl", layout_prompt: "   " }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly }), (e: unknown) => e instanceof Error && e.message === messages["draw_layout_prompt"]);
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl", layout_prompt: "A".repeat(2001) }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly }), (e: unknown) => e instanceof Error && e.message === messages["draw_layout_prompt"]);
  const wan = prepareCloudDrawArgs({ args: { ...WAN_ARGS, ratio: "3:4" }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly });
  assert.equal(wan.resolved.backend.id, MAIN_DRAW_BACKEND_ID);
  assert.equal(wan.resolved.layoutPrompt, WAN_ARGS.layout_prompt);
  assert.equal(wan.resolved.mode, "single");

  // 非 Wan（fake_sdxl）：layout_prompt 一律剥离（传没传都一样），只走单轨 prompt
  const single = prepareCloudDrawArgs({ args: { prompt: "1girl, smile" }, messages, backendId: "fake_sdxl", drawBackends: backends });
  assert.equal(single.resolved.layoutPrompt, undefined);
  assert.equal(single.resolved.backend.id, "fake_sdxl", "底模由 backendId（drawMainBackend）决定，参数里的 model 被忽略");
  const dual = prepareCloudDrawArgs({ args: { ...WAN_ARGS }, messages, backendId: "fake_sdxl", drawBackends: backends });
  assert.equal(dual.resolved.layoutPrompt, undefined, "非 Wan 底模即使传了合法 layout_prompt 也剥离：本地管线只认 prompt");
  assert.equal(dual.args.layout_prompt, undefined, "args 同样不带 layout_prompt");

  // prompt：缺失 / 空白 / 含中文 一律拒绝（所有底模）
  assert.throws(() => prepareCloudDrawArgs({ args: { layout_prompt: "a" }, messages, backendId: "fake_sdxl", drawBackends: backends }), (e: unknown) => e instanceof Error && e.message === messages["draw_prompt"]);
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "   " }, messages, backendId: "fake_sdxl", drawBackends: backends }), (e: unknown) => e instanceof Error && e.message === messages["draw_prompt"]);
  assert.throws(() => prepareCloudDrawArgs({ args: { ...WAN_ARGS, prompt: "1girl, 微笑" }, messages, backendId: "fake_sdxl", drawBackends: backends }), (e: unknown) => e instanceof Error && /中文|English|英文/.test(e.message));

  // 未知底模：文案不泄露内部 ID
  const unknown = (() => { try { prepareCloudDrawArgs({ args: { ...WAN_ARGS }, messages, backendId: "missing_secret_backend", drawBackends: backends }); return ""; } catch (e) { return (e as Error).message; } })();
  assert.equal(unknown, messages["draw_backend_unknown"]);
  assert.ok(!unknown.includes("missing_secret_backend"));

  // ref 与 characters 严格互斥
  assert.throws(() => prepareCloudDrawArgs({ args: { ...WAN_ARGS, characters: ["deepseek"], ref: "inbound/a.png" }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly, allowedExplicitRefs: ["inbound/a.png"] }), (e: unknown) => e instanceof Error && /改图|ref/.test(e.message));
  // argsJson：剥掉 ref，cardCharacters 还原为 schema 键名 characters
  const withRef = prepareCloudDrawArgs({ args: { ...WAN_ARGS, ref: "inbound/a.png" }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly, allowedExplicitRefs: ["inbound/a.png"] });
  const parsedRef = JSON.parse(withRef.argsJson) as Record<string, unknown>;
  assert.ok(!("ref" in parsedRef), "历史 argsJson 不含 ref");
  const cardsRoot = join(ROOT, "assets", "draw-cards");
  const catalog = loadAvailableCharacterCards(cardsRoot);
  if (catalog.ready) {
    const [firstCard] = [...catalog.byKey.keys()];
    const withCards = prepareCloudDrawArgs({ args: { ...WAN_ARGS, characters: [firstCard] }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: wanOnly, cardCatalog: catalog });
    const parsed = JSON.parse(withCards.argsJson) as Record<string, unknown>;
    assert.deepEqual(parsed.characters, [firstCard]);
    assert.ok(!("cardCharacters" in parsed));
    assert.equal(withCards.cardBundle?.characterAssets.length, 1);
  }
});

test("prepareCloudDrawArgs：非 Wan 底模（drawMainBackend=anima3.8b）无条件剥离 layout_prompt——未过英文闸的中文 layout_prompt 不得静默覆盖画师的英文 prompt", () => {
  const messages = mergedMessages();
  const backends = makeFixtureBackends([]);
  // anima3.8b 用 fake 能力替身登记（只测校验层：isWan 只看 backendId）
  const anima = new Map<string, DrawBackend>([...backends, ["anima3.8b", { ...backends.get("fake_anima2b")!, id: "anima3.8b" }]]);
  const prompt = "1girl, solo, black hair, smile, sakura petals";
  const resolved = prepareCloudDrawArgs({ args: { layout_prompt: "一个黑长直少女站在樱花树下微笑", prompt }, messages, backendId: "anima3.8b", drawBackends: anima });
  assert.equal(resolved.resolved.layoutPrompt, undefined, "layout_prompt 被剥离：backends/anima3.8b 的 `layoutPrompt ?? prompt` 回落再也拿不到它");
  assert.equal(resolved.resolved.positive, prompt, "画师的英文 prompt 原样保留为唯一正向词");
  assert.equal(resolved.args.layout_prompt, undefined, "args 不带 layout_prompt");
  assert.equal((JSON.parse(resolved.argsJson) as Record<string, unknown>).layout_prompt, undefined, "历史 argsJson 不带 layout_prompt");
  // 英文 layout_prompt 同样剥离（非 Wan 本地管线只认单轨 prompt）
  const english = prepareCloudDrawArgs({ args: { ...WAN_ARGS }, messages, backendId: "anima3.8b", drawBackends: anima });
  assert.equal(english.resolved.layoutPrompt, undefined);
  assert.equal(english.resolved.positive, WAN_ARGS.prompt);
});

test("prepareCloudDrawArgs：ref 硬绑定 [...allowedExplicitRefs, ...sessionGenRefs]，编造路径拒绝且不静默退化成文生图", () => {
  const messages = mergedMessages();
  const backends = makeFixtureBackends([]);
  const input = { messages, backendId: "fake_sdxl", drawBackends: backends };
  const whitelistErr = (ref: string) => renderTemplate(messages["draw_ref_whitelist"]!, { ref });

  // 不在白名单：拒绝（即使路径看起来像合法 inbound/）
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl", ref: "inbound/forged.png" }, ...input }), (e: unknown) => e instanceof Error && e.message === whitelistErr("inbound/forged.png"));
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl", ref: "../etc/passwd" }, ...input, allowedExplicitRefs: [] }), (e: unknown) => e instanceof Error && e.message === whitelistErr("../etc/passwd"));
  // 在 allowedExplicitRefs：放行（方括号 / 空白归一后比对）
  const ok = prepareCloudDrawArgs({ args: { prompt: "1girl", ref: " [inbound/a.png] " }, ...input, allowedExplicitRefs: ["inbound/a.png"] });
  assert.equal(ok.args.ref, "inbound/a.png");
  assert.equal(ok.resolved.mode, "ref");
  // 在 sessionGenRefs（历史出图）：放行
  const okGen = prepareCloudDrawArgs({ args: { prompt: "1girl", ref: "gen/1-2.png" }, ...input, sessionGenRefs: ["gen/1-2.png"] });
  assert.equal(okGen.args.ref, "gen/1-2.png");
  // 空白 ref：归一为不传（文生图）
  const blank = prepareCloudDrawArgs({ args: { prompt: "1girl", ref: "   " }, ...input, allowedExplicitRefs: [] });
  assert.equal(blank.args.ref, undefined);
  // 非字符串 ref
  assert.throws(() => prepareCloudDrawArgs({ args: { prompt: "1girl", ref: 123 as unknown as string }, ...input, allowedExplicitRefs: ["123"] }), (e: unknown) => e instanceof Error && e.message === renderTemplate(messages["draw_ref_type"]!, { ref: "123" }));
});

test("prepareCloudDrawArgs：tag-only 底模再过 Danbooru 纯 tag 闸；已落盘角色卡的角色传 character 抛 draw_card_prefer_characters", () => {
  const messages = mergedMessages();
  const backends = makeFixtureBackends([]);
  // tag-only：用 anima2b-v30 后端 id 配 fake 能力（只测校验层，不出图）
  const tagOnly = new Map<string, DrawBackend>([...backends, ["anima2b-v30", { ...backends.get("fake_anima2b")!, id: "anima2b-v30" }]]);
  const okTags = prepareCloudDrawArgs({ args: { prompt: "1girl, solo, smile" }, messages, backendId: "anima2b-v30", drawBackends: tagOnly });
  assert.equal(okTags.resolved.backend.id, "anima2b-v30");
  // 双槽：纯 tag 底模收到 description 一律拒收（英文自纠），即使 prompt 本身是纯 tag；空白 description 视为未传
  assert.throws(
    () => prepareCloudDrawArgs({ args: { prompt: "1girl, solo, smile", description: "A girl smiles under the warm sunlight." }, messages, backendId: "anima2b-v30", drawBackends: tagOnly }),
    (e: unknown) => e instanceof Error &&
      e.message === 'Model "oneObsessionAnima_v30" only accepts pure comma-separated Danbooru tags. Omit "description" and put only concise Danbooru tags in "prompt".',
  );
  const blankDesc = prepareCloudDrawArgs({ args: { prompt: "1girl, solo, smile", description: "   " }, messages, backendId: "anima2b-v30", drawBackends: tagOnly });
  assert.equal(blankDesc.resolved.description, undefined);
  // description 与 prompt 同过纯英文闸；非字符串直接拒
  assert.throws(
    () => prepareCloudDrawArgs({ args: { ...WAN_ARGS, prompt: "1girl", description: "阳光下的海滩" }, messages, backendId: "fake_sdxl", drawBackends: backends }),
    (e: unknown) => e instanceof Error && /description contains Chinese characters/.test(e.message),
  );
  assert.throws(
    () => prepareCloudDrawArgs({ args: { ...WAN_ARGS, prompt: "1girl", description: 42 }, messages, backendId: "fake_sdxl", drawBackends: backends }),
    (e: unknown) => e instanceof Error && e.message === messages["draw_description_type"],
  );
  assert.throws(
    () => prepareCloudDrawArgs({ args: { prompt: "1girl standing under the warm sunlight with a gentle smile" }, messages, backendId: "anima2b-v30", drawBackends: tagOnly }),
    (e: unknown) => e instanceof Error && e.message.length > 0 && /Danbooru|tag|自然语言/.test(e.message),
  );
  // drawModelKeyOfBackend 1:1 反查
  assert.equal(drawModelKeyOfBackend(MAIN_DRAW_BACKEND_ID), "Wan + DeltaMix 3.8B V8");
  assert.equal(drawModelKeyOfBackend("anima2b-v30"), "oneObsessionAnima_v30");
  assert.equal(drawModelKeyOfBackend("nope"), undefined);

  // 角色卡自纠：仓库 assets/draw-cards 就绪时（capabilities.characterCards 为真且非 ref）character=已有卡角色 → 提示改用 characters
  const cardsRoot = join(ROOT, "assets", "draw-cards");
  const catalog = loadAvailableCharacterCards(cardsRoot);
  // 目录未就绪时的 draw_card_unavailable 由上方专门用例以合成目录覆盖；这里只剩依赖真实角色卡的自纠断言
  if (!catalog.ready) return;
  const [firstCard] = [...catalog.byKey.keys()];
  assert.ok(firstCard, "角色卡目录就绪时至少有 1 张卡");
  assert.throws(
    () => prepareCloudDrawArgs({ args: { prompt: "1girl", character: firstCard }, messages, backendId: "fake_sdxl", drawBackends: backends, cardCatalog: catalog }),
    (e: unknown) => e instanceof Error && e.message === renderTemplate(messages["draw_card_prefer_characters"]!, { key: firstCard }),
  );
  // ref 改图时不触发自纠（ref 与 characters 互斥，角色卡模式下改图走 ref）
  const refOk = prepareCloudDrawArgs({ args: { prompt: "1girl", character: firstCard, ref: "inbound/a.png" }, messages, backendId: "fake_sdxl", drawBackends: backends, allowedExplicitRefs: ["inbound/a.png"], cardCatalog: catalog });
  assert.equal(refOk.resolved.mode, "ref");
  // characters 传角色卡 key：解析成 cardBundle
  const bundle = prepareCloudDrawArgs({ args: { ...WAN_ARGS, characters: [firstCard] }, messages, backendId: MAIN_DRAW_BACKEND_ID, drawBackends: new Map([...backends, [MAIN_DRAW_BACKEND_ID, { ...backends.get("fake_sdxl")!, id: MAIN_DRAW_BACKEND_ID, capabilities: { ...backends.get("fake_sdxl")!.capabilities, characterCards: true } }]]), cardCatalog: catalog });
  assert.equal(bundle.cardBundle?.characterAssets.length, 1);
});

test("prepareCloudDrawArgs：characters 的两条拒绝路径——角色卡目录未就绪 / 未注入 → draw_card_unavailable；底模不支持角色卡 → resolveDrawRequest 先以 draw_card_unsupported 拦下", () => {
  const messages = mergedMessages();
  const backends = makeFixtureBackends([]);
  const notReady: AvailableCardCatalog = { ready: false, cards: [], byKey: new Map(), styleAnchors: [] };
  const ready: AvailableCardCatalog = { ready: true, cards: [], byKey: new Map(), styleAnchors: [] };
  const cardCapable = new Map<string, DrawBackend>([...backends, ["fake_sdxl", { ...backends.get("fake_sdxl")!, capabilities: { ...backends.get("fake_sdxl")!.capabilities, characterCards: true } }]]);
  const withCards = { prompt: "1girl", characters: ["deepseek"] };
  const throwsMsg = (key: string) => (e: unknown) => e instanceof Error && e.message === messages[key];
  // 路径 1：目录未就绪（底模哪怕声称支持角色卡）／宿主根本没注入目录 → draw_card_unavailable
  assert.throws(() => prepareCloudDrawArgs({ args: withCards, messages, backendId: "fake_sdxl", drawBackends: cardCapable, cardCatalog: notReady }), throwsMsg("draw_card_unavailable"));
  assert.throws(() => prepareCloudDrawArgs({ args: withCards, messages, backendId: "fake_sdxl", drawBackends: cardCapable }), throwsMsg("draw_card_unavailable"), "未注入目录同样不可用");
  // 路径 2：目录就绪但底模 capabilities.characterCards 不为 true —— 能力闸在 resolveDrawRequest（步骤 5）先于角色卡绑定（步骤 6）拦下，
  // 给画师的是更具体的「切回 anima3.8b-wan」提示；cloud-args 步骤 6 的能力分支只是影子兜底
  assert.throws(() => prepareCloudDrawArgs({ args: withCards, messages, backendId: "fake_sdxl", drawBackends: backends, cardCatalog: ready }), throwsMsg("draw_card_unsupported"));
});

test("buildDrawHistoryBlock / buildRoleRecallBlock / sessionGenRefsOf：纯文本块只拼 user 消息", () => {
  const backends = makeFixtureBackends([]);
  const anima = backends.get("fake_anima2b")!;
  assert.equal(buildDrawHistoryBlock([]), undefined);
  const turns = [
    { user: "画伊甸", argsJson: JSON.stringify({ prompt: "1girl", character: "eden", clothes: true }), at: 1, genRef: "gen/a.png" },
    { user: "改成夜景", argsJson: JSON.stringify({ prompt: "1girl, night" }), at: 2 },
    { user: "再来", argsJson: "{}", at: 3, genRef: "gen/a.png" },
  ];
  const history = buildDrawHistoryBlock(turns)!;
  assert.match(history, /^【历史上下文】/);
  assert.match(history, /第 1 轮\n用户：画伊甸\ndraw 参数：.*"character":"eden".*，出图路径 gen\/a\.png/);
  assert.match(history, /第 2 轮\n用户：改成夜景\ndraw 参数：\{"prompt":"1girl, night"\}$/m);
  const secondTurn = history.slice(history.indexOf("第 2 轮"), history.indexOf("第 3 轮"));
  assert.doesNotMatch(secondTurn, /出图路径/, "没有 genRef 的轮次不出出图路径行");
  assert.deepEqual(sessionGenRefsOf({ generation: 0, turns }), ["gen/a.png"], "去重 + 只收 genRef");

  // 召回：anima 家族才召回；query 命中 eden → 返回块；excludeKeys（角色卡就绪）排除卡角色；非 anima 返回 undefined
  const recalled = buildRoleRecallBlock("画一张伊甸站在花园里", [], anima, undefined, false)!;
  assert.match(recalled, /^【可用角色 LoRA 兜底（无角色卡，仅单人可用）】/);
  assert.match(recalled, /- eden \| /);
  assert.equal(buildRoleRecallBlock("一只猫", [], anima, undefined, false), undefined, "没点名角色不召回");
  assert.equal(buildRoleRecallBlock("画伊甸", [], backends.get("fake_sdxl"), undefined, false), undefined, "非 anima 家族不召回");
  // 历史里的角色名同样驱动召回
  assert.match(buildRoleRecallBlock("改成夜景", turns.slice(0, 1), anima, undefined, false) ?? "", /- eden \| /);
  // 角色卡就绪时排除卡角色（只在无 ref 时）
  const cardsRoot = join(ROOT, "assets", "draw-cards");
  const catalog = loadAvailableCharacterCards(cardsRoot);
  if (catalog.ready) {
    const [firstCard] = [...catalog.byKey.keys()];
    const excluded = buildRoleRecallBlock(`画 ${firstCard}`, [], anima, catalog, false);
    assert.equal(excluded, undefined, "已有角色卡的角色不进无卡兜底列表");
  }
});

// ───────────────────────── 内核：入口校验 / 参数校验 / 白名单 ─────────────────────────

test("入口校验：prompt 必填；Wan 底模 layout_prompt 必填 ≤2000；非 Wan 可单轨；model / style 被忽略不覆盖 drawMainBackend", async () => {
  const h = createHarness({ initialBackend: "fake_sdxl" });
  assert.equal(await h.expectReject({}, "conv-entry", "r1"), h.prompts.messages["draw_prompt"]);
  assert.equal(await h.expectReject({ prompt: "   " }, "conv-entry", "r1"), h.prompts.messages["draw_prompt"]);
  assert.equal(await h.expectReject({ prompt: "x".repeat(2001) }, "conv-entry", "r1"), h.prompts.messages["draw_prompt"]);
  assert.equal(h.execCalls.length, 0, "入口拒绝不得进入 execGraph");
  // 入口拒绝不消耗 argFailures（prompt 缺失在计数之前）
  assert.match(await h.kernel({ prompt: "1girl, smile", ratio: "1:1" }, "conv-entry", "r1"), /^gen\/.*\.png/);

  // Wan 底模：layout_prompt 缺失 → draw_layout_prompt（计 1 次失败），修正后同轮可重试（fake_sdxl 登记为 Wan 替身，只测校验层）
  const wanStandIn = new Map<string, DrawBackend>();
  for (const [id, backend] of makeFixtureBackends([])) wanStandIn.set(id === "fake_sdxl" ? MAIN_DRAW_BACKEND_ID : id, id === "fake_sdxl" ? { ...backend, id: MAIN_DRAW_BACKEND_ID } : backend);
  const hWan = createHarness({ initialBackend: "fake_sdxl", drawMainBackend: () => MAIN_DRAW_BACKEND_ID });
  (hWan.deps as { drawBackends: ReadonlyMap<string, DrawBackend> }).drawBackends = wanStandIn;
  assert.equal(await hWan.expectReject({ prompt: "1girl" }, "conv-wan-entry", "r1"), hWan.prompts.messages["draw_layout_prompt"]);
  assert.match(await hWan.kernel(WAN_ARGS, "conv-wan-entry", "r1"), /^gen\/.*\.png/);
  assert.equal(hWan.execCalls.length, 1, "修正 layout_prompt 后同轮放行出图");

  // model / style：被 pickCloudDrawArgs 丢弃，底模仍是 drawMainBackend
  await h.kernel({ prompt: "1girl, smile", model: "Krea 2 Anime-tuned", style: "hsr", ratio: "1:1" }, "conv-ignore", "r1");
  assert.equal(h.builds.at(-1)?.backendId, "fake_sdxl");
  assert.equal(h.builds.at(-1)?.request.style, undefined);
  // 2000 字边界放行
  assert.match(await h.kernel({ prompt: "a".repeat(2000) }, "conv-entry-bound", "r1"), /^gen\/.*\.png/);
});

test("参数校验失败：透传具体原因供画师自纠、不置 submitted / used、单轮超 3 次（MAX_ARG_FAILURES_PER_ROUND）被拒 draw_plan_limit；下一轮恢复", async () => {
  const h = createHarness({ initialBackend: "fake_sdxl" });
  assert.equal(MAX_ARG_FAILURES_PER_ROUND, 3);
  // 1. 含中文 prompt：具体原因原样返回
  const zhErr = await h.expectReject({ prompt: "1girl, 微笑" }, "conv-args-fail", "r1");
  assert.ok(zhErr.length > 0 && zhErr !== h.prompts.messages["draw_plan_limit"]);
  assert.equal(h.execCalls.length, 0);
  assert.equal(h.longWorks.length, 0);
  // 2. ratio 不支持
  const ratioErr = await h.expectReject({ prompt: "1girl", ratio: "7:7" }, "conv-args-fail", "r1");
  assert.equal(ratioErr, h.prompts.messages["draw_ratio"]);
  // 3. 第三次：仍透传具体原因（计数到 3）
  const third = await h.expectReject({ prompt: "1girl", hd: true, fast: true }, "conv-args-fail", "r1");
  assert.ok(third.length > 0);
  // 4. 第四次：draw_plan_limit
  assert.equal(await h.expectReject({ prompt: "1girl" }, "conv-args-fail", "r1"), h.prompts.messages["draw_plan_limit"]);
  assert.equal(h.execCalls.length, 0, "校验失败从未进入 execGraph");
  // 5. 下一轮计数清零，恢复后可正常出图
  assert.match(await h.kernel({ prompt: "1girl, smile" }, "conv-args-fail", "r2"), /^gen\/.*\.png/);
  assert.equal(h.execCalls.length, 1);
  assert.equal(h.longWorks.length, 1);
  // 源码形态：计数上限常量与文案 key
  const src = readFileSync(join(ROOT, "src/tools/draw/tool.ts"), "utf8");
  assert.match(src, /const MAX_ARG_FAILURES_PER_ROUND = 3;/);
  assert.match(src, /messages\["draw_plan_limit"\]/);
});

test("ref 白名单端到端：只放行 allowedExplicitRefs ∪ sessionGenRefs；编造路径在 prepareRef 前拒绝、不上传、不计 submitted", async () => {
  const h = createHarness({ initialBackend: "fake_sdxl" });
  mkdirSync(join(h.mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(h.mediaRoot, "inbound", "a.png"), PNG);
  writeFileSync(join(h.mediaRoot, "inbound", "b.png"), PNG);
  const whitelistErr = (ref: string) => renderTemplate(h.prompts.messages["draw_ref_whitelist"]!, { ref });

  // 1. 文件存在但不在白名单：拒绝（不上传、不进 execGraph）
  assert.equal(await h.expectReject({ prompt: "1girl", ref: "inbound/b.png" }, "conv-wl", "r1"), whitelistErr("inbound/b.png"));
  assert.equal(h.uploadCalls.length, 0);
  assert.equal(h.execCalls.length, 0);
  // 2. 在白名单但文件缺失：过白名单后在 prepareRef 围栏被拒（draw_ref_missing）
  assert.equal(await h.expectReject({ prompt: "1girl", ref: "inbound/nope.png" }, "conv-wl", "r1", { allowedExplicitRefs: ["inbound/nope.png"] }), renderTemplate(h.prompts.messages["draw_ref_missing"]!, { ref: "inbound/nope.png" }));
  // 3. 白名单内合法 ref：改图出图，上传一次
  assert.match(await h.kernel({ prompt: "1girl", ref: "inbound/a.png" }, "conv-wl", "r1", { allowedExplicitRefs: ["inbound/a.png"] }), /^gen\/.*\.png/);
  assert.equal(h.uploadCalls.length, 1);
  assert.equal(h.builds[0]!.request.mode, "ref");
  // 4. 上一轮出图 genRef 自动进入 sessionGenRefs：下一轮可 ref 它
  const genRef = /gen\/[^\s]+\.png/.exec(String(h.outbox[0]!.media))![0];
  assert.equal(snapshotDrawSession("conv-wl").turns.length, 1);
  assert.equal(snapshotDrawSession("conv-wl").turns[0]!.genRef, genRef);
  assert.match(await h.kernel({ prompt: "1girl, night", ref: genRef }, "conv-wl", "r2"), /^gen\/.*\.png/);
  assert.equal(h.uploadCalls.length, 2);
  // 5. 另一会话看不到这批 genRef
  assert.equal(await h.expectReject({ prompt: "1girl", ref: genRef }, "conv-other", "r1"), whitelistErr(genRef));
});

test("drawSessions：userSummary 回落 layout_prompt / prompt 前 200 字；reset 出图成功后才清历史、校验失败不动历史；bypass 不进参数", async () => {
  const h = createHarness({
    initialBackend: "fake_sdxl",
    bypassOf: (round) => ({ pos: `BP-${String(round)}`, neg: `BN-${String(round)}` }),
  });
  const conv = "conv-history";
  // 1. 无 userSummary：回落 layout_prompt 前 200 字
  await h.kernel({ ...WAN_ARGS, layout_prompt: "L".repeat(500) }, conv, "r1");
  assert.equal(snapshotDrawSession(conv).turns.length, 1);
  assert.equal(snapshotDrawSession(conv).turns[0]!.user, "L".repeat(200));
  // 2. 无 layout_prompt（单轨）：回落 prompt
  await h.kernel({ prompt: "P".repeat(300) }, conv, "r2");
  assert.equal(snapshotDrawSession(conv).turns[1]!.user, "P".repeat(200));
  // 3. userSummary 优先
  await h.kernel({ prompt: "1girl" }, conv, "r3", { userSummary: "画一只猫" });
  assert.equal(snapshotDrawSession(conv).turns[2]!.user, "画一只猫");
  // argsJson 不含 ref / reset；bypass pos/neg 只在单飞锁内经 buildDrawGraph 注入图
  assert.equal(h.builds[1]!.request.pos, "BP-r2");
  assert.equal(h.builds[1]!.request.neg, "BN-r2");
  for (const turn of snapshotDrawSession(conv).turns) {
    const parsed = JSON.parse(turn.argsJson) as Record<string, unknown>;
    assert.ok(!("reset" in parsed));
    assert.ok(!("pos" in parsed) && !("neg" in parsed), "bypass 直通词不进历史");
  }
  // 4. reset 校验失败：历史不动
  const before = snapshotDrawSession(conv).turns.length;
  assert.ok((await h.expectReject({ prompt: "1girl", ratio: "7:7", reset: true }, conv, "r4")).length > 0);
  assert.equal(snapshotDrawSession(conv).turns.length, before, "失败的 reset 不动历史");
  // 5. reset 成功：出图后清空再写入本轮
  await h.kernel({ prompt: "1girl", reset: true }, conv, "r5");
  const after = snapshotDrawSession(conv).turns;
  assert.equal(after.length, 1);
  assert.equal(after[0]!.user, "1girl");
  resetDrawSessionForTest(conv);
  assert.equal(snapshotDrawSession(conv).turns.length, 0);
});

test("热切后端生效：同一实例切换 fake_anima2b → fake_sdxl 命中各自构图与参数", async () => {
  const h = createHarness({ initialBackend: "fake_anima2b" });
  const msg1 = await h.kernel({ prompt: "1girl, smile", ratio: "1:1" }, "conv-hot", "r1");
  assert.match(msg1, /^gen\/.*\.png/);
  assert.equal(h.builds.length, 1);
  assert.equal(h.builds[0]!.backendId, "fake_anima2b");
  assert.equal(h.builds[0]!.request.width, 512);
  assert.equal(h.builds[0]!.request.height, 512);
  assert.equal(h.execCalls[0]!.opts.outputNode, "21");
  assert.equal(h.execCalls[0]!.opts.outputType, "temp");
  assert.equal(h.execCalls[0]!.opts.deadline, 120_000);

  h.setBackend("fake_sdxl");
  const msg2 = await h.kernel({ prompt: "1girl, smile", ratio: "1:1" }, "conv-hot", "r2");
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
  const retried = await h2.kernel({ prompt: "1girl" }, "conv-en-2", "r1");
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
  await h3.kernel({ prompt: "1girl" }, "conv-stage", "r9");
  assert.deepEqual(h3.stageEvents, [{ round: "r9", stage: "sketch" }]);
});

test("取消围栏、outbox 机械直发与 fallback、Schema/文案/文档/runtime 清理", async () => {
  // 1. 正常直发 outbox（createDrawTool 主鱼路径）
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
  await assert.rejects(() => hAbort.kernel({ prompt: "1girl" }, "conv-abort", "r1", {}, ac.signal));
  assert.equal(existsSync(join(hAbort.mediaRoot, "gen")), false, "abort 后不得写 gen/");
  assert.equal(hAbort.outbox.length, 0, "abort 后不得入 outbox");
  const uncertain = await hAbort.expectReject({ prompt: "1girl" }, "conv-abort", "r1");
  assert.equal(uncertain, hAbort.prompts.messages["draw_uncertain"]);

  // 4. draw manifest 收敛为 13 键（11 键画图参数含可选 description + 可选 nsfw + reset；无 model / style）；messages.json 清理
  const drawManifest = hOk.manifests.get("draw")!;
  const props = (drawManifest.parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(props).sort(), ["character", "characters", "clothes", "description", "fast", "hd", "layout_prompt", "nsfw", "prompt", "ratio", "ref", "reset", "shoes"]);
  assert.deepEqual((drawManifest.parameters as { required?: string[] }).required, ["prompt"]);
  assert.equal((drawManifest.parameters as { additionalProperties?: unknown }).additionalProperties, false);
  assert.equal(existsSync(join(ROOT, "src", "tools", "draw", "interaction-presets.json")), false);

  const msgs = JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "messages.json"), "utf8")) as Record<string, string>;
  assert.equal(Object.hasOwn(msgs, "draw_preset_unknown"), false);
  for (const shared of ["draw_used", "draw_inflight", "draw_uncertain", "draw_busy", "draw_off", "draw_disabled", "draw_round_missing"]) {
    assert.ok(typeof msgs[shared] === "string" && msgs[shared].length > 0, `缺少共用 key: ${shared}`);
  }
  for (const added of [
    "draw_plan_limit",
    "draw_ref_whitelist",
    "draw_look_ref",
    "draw_look_limit",
    "draw_look_failed",
    "draw_search_limit",
    "draw_backend_unknown",
    "draw_mode_unsupported",
    "draw_hd_unsupported",
    "draw_card_prefer_characters",
    "draw_card_unavailable",
    "draw_card_unsupported",
  ]) {
    assert.ok(typeof msgs[added] === "string" && msgs[added].length > 0, `缺少新 key: ${added}`);
  }
  // 二级规划器时代的 key 已随拍平移除
  for (const removed of ["draw_instruction", "draw_plan_failed"]) {
    assert.equal(Object.hasOwn(msgs, removed), false, `${removed} 应随二级规划器一并移除`);
  }

  // TOOL.md 去模型化与真实 createDrawTool 启动校验
  const fullDesc = toolFullDescription(drawManifest);
  assert.doesNotMatch(fullDesc, /single-haystack|sit-haystack|28\s*步|姿态线忽略|专职规划模型|instruction/);
  assert.doesNotThrow(() => createDrawTool(drawManifest, {
    prompts: hOk.prompts,
    mediaRoot: hOk.mediaRoot,
    react: () => {},
  }));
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
      } as never),
    /contract mismatch: tampered node/,
  );
});

test("submitAndWait：/queue 与复查 /history 连续 3 次均无作业时快速报错并释放单飞锁；间隙完成不误判", async () => {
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
    drawMainBackend: () => "anima3.8b-wan",
    drawExec: async (_url, _graph, opts) => {
      execCount += 1;
      opts.onSubmitted();
      if (mode === "exec_error") throw new ComfyExecutionFailed("execution failed");
      if (mode === "rejected_before_run") throw new ComfyExecutionFailed("rejected", { rejectedBeforeRun: true });
      return PNG;
    },
    react: () => {},
  } as never);

  const makeApi = (conv: string, round: string) => ({
    conversationId: conv,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async () => {},
  }) as never;

  // 1. 执行期失败（rejectedBeforeRun=false）：submitted 保持 true，同轮重试抛 draw_uncertain
  await assert.rejects(
    () => tool.execute(WAN_ARGS as never, makeApi("conv-c2-exec", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
  );
  assert.equal(execCount, 1);
  await assert.rejects(
    () => tool.execute(WAN_ARGS as never, makeApi("conv-c2-exec", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_uncertain"],
  );
  assert.equal(execCount, 1, "不得再次进入 execGraph 二次 POST");

  // 2. 提交前 4xx 拒收（rejectedBeforeRun=true）：submitted 复位为 false，同轮允许重试并成功
  mode = "rejected_before_run";
  await assert.rejects(
    () => tool.execute(WAN_ARGS as never, makeApi("conv-c2-4xx", "r1"), {} as never),
    (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
  );
  mode = "ok";
  const retried = await tool.execute(WAN_ARGS as never, makeApi("conv-c2-4xx", "r1"), {} as never) as {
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
  const conv = "conv-budget-12000";
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "budget-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawMainBackend: () => "anima3.8b-wan",
    drawUploadRef: async () => "yugang-ref-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png",
    drawExec: async (_url, _graph, opts) => {
      seenTurnCounts.push(snapshotDrawSession(conv).turns.length);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  } as never);
  const runRound = (r: string) => tool.execute(
    { layout_prompt: "A".repeat(1700), prompt: "B".repeat(1700) } as never,
    { conversationId: conv, callId: r, snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [r] } } : undefined), commit: async () => {} } as never,
    {} as never,
  );
  await runRound("r1");
  await runRound("r2");
  await runRound("r3");
  // 每轮 user(200 回落，layout_prompt 前 200) + argsJson(~3430) ≈ 3630 chars；2 轮 ≈ 7260 chars（>6000 且 <12000），第 3 轮应看到 2 轮而非被 6000 裁剪为 1 轮
  assert.deepEqual(seenTurnCounts, [0, 1, 2]);
});

test("pending 跨 scopeKey 互斥：同会话另一轮（不同 scopeKey）在途期间 draw_inflight；pending 复位只在最外层 finally", async () => {
  // 用一道可放行的执行闸把第 1 次画图卡在 pending 期间
  let release!: () => void;
  let execCalls = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = createHarness({
    execImpl: async (_url, _graph, execOpts) => {
      execCalls += 1;
      if (execCalls === 1) await gate;
      execOpts.onSubmitted();
      return PNG;
    },
  });
  const conv = "conv-cross-scope";
  const first = h.kernel({ prompt: "1girl" }, conv, "round-a");
  await waitFor(() => execCalls === 1, "第 1 次进入 execGraph");
  assert.equal(await h.expectReject({ prompt: "1girl" }, conv, "round-b"), h.prompts.messages["draw_inflight"], "在途期间同会话另一轮必须 draw_inflight");
  assert.equal(execCalls, 1, "被拒的调用不得起执行");
  release();
  assert.match(await first, /^gen\/.*\.png/, "第 1 张正常出图");
  // 在途结束后同会话恢复可画（证明在途状态的 finally 真正复位了 pending）
  assert.match(await h.kernel({ prompt: "1girl" }, conv, "round-c"), /^gen\/.*\.png/, "在途结束后恢复可画");
  assert.equal(execCalls, 2);
  // 源码形态：pending 置位 / 复位各只一处，复位在最外层 finally
  const src = readFileSync(join(ROOT, "src/tools/draw/tool.ts"), "utf8");
  const start = src.indexOf("export async function execLocalDrawKernel(");
  const body = src.slice(start, src.indexOf("\n}\n", src.indexOf("const resolved = prepared.resolved;", start)) + 3);
  assert.equal(body.split("state.pending = true;").length - 1, 1, "pending 只置位一次");
  assert.equal(body.split("state.pending = false;").length - 1, 1, "pending 只在最外层 finally 复位一次");
  const outerTry = body.indexOf("// pending 从校验前");
  assert.ok(outerTry > 0, "必须有最外层 try/finally 注释锁定位");
  const prepareRefCall = body.indexOf("await prepareRef(");
  assert.ok(prepareRefCall > outerTry && prepareRefCall < body.lastIndexOf("} finally {"), "prepareRef 必须落在最外层 try 内");
});

test("drawMainBackend 热切 workflow：支持 anima3.8b-wan / anima3.8b / krea2，缺省 anima3.8b-wan", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const mediaRoot = mkdtempSync(join(WORK, "media-draw-main-backend-"));
  const { anima38bBackend } = await import("../src/tools/draw/backends/anima3.8b/index.ts");
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const { krea2Backend } = await import("../src/tools/draw/backends/krea2/index.ts");
  const backends = new Map<string, DrawBackend>([
    ["anima3.8b", anima38bBackend],
    ["anima3.8b-wan", anima38bWanBackend],
    ["krea2", krea2Backend],
  ]);

  const runWithBackend = async (convId: string, drawMainBackend?: () => string, args: Record<string, unknown> = WAN_ARGS) => {
    const graphs: Graph[] = [];
    const tool = createDrawTool(manifests.get("draw")!, {
      prompts,
      mediaRoot,
      comfyUrl: "http://127.0.0.1:18190/",
      drawBackends: backends,
      ...(drawMainBackend ? { drawMainBackend } : {}),
      drawExec: async (_url, graph, opts) => {
        graphs.push(graph);
        opts.onSubmitted();
        return PNG;
      },
      react: () => {},
    } as never);
    const api = {
      conversationId: convId,
      callId: "c1",
      snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
      commit: async () => {},
    } as never;
    const result = await tool.execute(args as never, api, {} as never);
    assert.match((result.output[0] as { text: string }).text, /gen\/.*\.png/);
    return graphs[0]!;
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

  // 非 Wan 底模：缺省 layout_prompt 直接走单轨，不被 Wan 的必填闸拦下
  const singleTrack = await runWithBackend("conv-single-track", () => "anima3.8b", { prompt: "1girl, solo, black hair, smile" });
  assert.equal(hasWanNode(singleTrack), false);

  // 参数里的 model 被忽略：即使画师传了 model: krea2，底模仍由 drawMainBackend 决定
  const ignoredModel = await runWithBackend("conv-ignore-model", () => "anima3.8b", { ...WAN_ARGS, model: "Krea 2 Anime-tuned" });
  assert.equal(hasWanNode(ignoredModel), false);
  assert.equal(ignoredModel["1"]?.class_type !== undefined || Object.keys(ignoredModel).length > 0, true);
  assert.ok(!Object.values(ignoredModel).some((n) => String((n.inputs as Record<string, unknown>)?.unet_name ?? "").includes("krea2")), "model 参数不得把底模切到 krea2");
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
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);

  // 1. tool.ts 端到端接线（经 drawCardsRoot + drawUploadStaticRef 注入）
  const uploadedNames: string[] = [];
  const capturedGraphs: Graph[] = [];
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "media-cards-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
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
  } as never);

  const makeApi = (conv: string) => ({
    conversationId: conv,
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    commit: async () => {},
  }) as never;

  const res = (await tool.execute(
    { layout_prompt: "Image 1 character standing by the sea", prompt: "1girl, ocean breeze", characters: ["deepseek"] } as never,
    makeApi("conv-cards-e2e"),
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

  // 1b. 已落盘角色卡的角色误传 character → draw_card_prefer_characters 自纠（不上传、不进 execGraph），改传 characters 后成功
  const selfCorrect = (await tool.execute(
    { layout_prompt: "Image 1 character standing by the sea", prompt: "1girl, ocean breeze", character: "deepseek" } as never,
    makeApi("conv-cards-self-correct"),
    {} as never,
  ).catch((err: unknown) => (err instanceof Error ? err.message : String(err)))) as string;
  assert.equal(selfCorrect, renderTemplate(prompts.messages["draw_card_prefer_characters"]!, { key: "deepseek" }));
  assert.equal(uploadedNames.length, 4, "自纠被拒时不得上传任何静态图");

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
    let rejectFirstExec = true;
    const beforeToolPosts = uploadPostCount;
    const toolWithRealUpload = createDrawTool(manifests.get("draw")!, {
      prompts,
      mediaRoot: mkdtempSync(join(WORK, "media-cards-evict-")),
      comfyUrl: comfyBase,
      drawBackends: backends,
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
    } as never);
    const apiEvict = makeApi("conv-cards-evict");
    const cardArgs = { layout_prompt: "Image 1 character smiling", prompt: "1girl, smile", characters: ["deepseek"] } as never;

    await assert.rejects(
      () => toolWithRealUpload.execute(cardArgs, apiEvict, {} as never),
      (err: unknown) => err instanceof Error && err.message === prompts.messages["draw_failed"],
    );
    assert.equal(uploadPostCount - beforeToolPosts, 4, "首次上传 4 张静态图");

    const okAfterEvict = (await toolWithRealUpload.execute(cardArgs, apiEvict, {} as never)) as { output: Array<{ text: string }> };
    assert.match(okAfterEvict.output[0]!.text, /^gen\/.*\.png/);
    assert.equal(uploadPostCount - beforeToolPosts, 8, "rejectedBeforeRun 驱逐缓存后，同轮重试重新上传 4 张静态图");
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

test("无卡角色 LoRA 兜底端到端：character + clothes 解析 role.lora → single.json 图在 310 挂 AnimaLoRARemapTagLoader；历史 argsJson 保留 character / clothes", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const capturedGraphs: Graph[] = [];
  const conv = "conv-role-lora-e2e";
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "media-role-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawMainBackend: () => "anima3.8b-wan",
    drawExec: async (_url, graph, opts) => {
      capturedGraphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  } as never);
  const api = (r: string) => ({
    conversationId: conv,
    callId: r,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [r] } } : undefined),
    commit: async () => {},
  }) as never;

  const first = {
    layout_prompt: "A girl with long brown hair standing in a garden, sunlight",
    prompt: "1girl, long brown hair, garden, sunlight. Soft warm light",
    ratio: "3:4",
    character: "eden",
    clothes: true,
  };
  const res = (await tool.execute(first as never, api("r1"), {} as never)) as { output: Array<{ type: string; text: string }> };
  assert.match(res.output[0]!.text, /^gen\/.*\.png/);

  // 出图侧：走 single.json（非角色卡 card.json），310 挂 Anima 家族角色 LoRA，下游全部改接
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

  // 历史块：argsJson 保留 character / clothes（不含 ref），供下一轮按需召回与增量改图
  const turns = snapshotDrawSession(conv).turns;
  assert.equal(turns.length, 1);
  assert.match(turns[0]!.argsJson, /"character":"eden"/);
  assert.match(turns[0]!.argsJson, /"clothes":true/);
  assert.match(turns[0]!.user, /A girl with long brown hair/, "user 回落 layout_prompt 前 200 字");
  const history = buildDrawHistoryBlock(turns)!;
  assert.match(history, /【历史上下文】/);
  assert.match(history, /"character":"eden"/);
  assert.match(history, /出图路径 gen\//);
});

test("主鱼 draw 双槽端到端：description 随 11 键参数进入内核——Wan 双轨底模以 `. ` 并入 V8 精修 prompt（layout_prompt 不动、角色 inject 仍在最前）；热切 anima3.8b-q35 时以 `, Description: ` 落到节点 7；热切纯 tag 底模拒收；历史 argsJson 保留 description", async () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const { anima38bQ35Backend } = await import("../src/tools/draw/backends/anima3.8b-q35/index.ts");
  // 节点 7 正向模板唯一事实源 = single.json（期望值由 JSON 文本经渲染内核推导，不写死任何画质词）
  const Q35_POSITIVE_TEMPLATE = String(
    (JSON.parse(readFileSync(join(ROOT, "src", "tools", "draw", "backends", "anima3.8b-q35", "single.json"), "utf8")) as Graph)["7"]
      ?.inputs.prompt,
  );
  const { anima2bV30Backend } = await import("../src/tools/draw/backends/anima2b-v30/index.ts");
  const capturedGraphs: Graph[] = [];
  const conv = "conv-description-e2e";
  let active = "anima3.8b-wan";
  const backends = new Map<string, DrawBackend>([
    ["anima3.8b-wan", anima38bWanBackend],
    ["anima3.8b-q35", anima38bQ35Backend],
    ["anima2b-v30", anima2bV30Backend],
  ]);
  const tool = createDrawTool(manifests.get("draw")!, {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "media-description-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawMainBackend: () => active,
    drawExec: async (_url, graph, opts) => {
      capturedGraphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    react: () => {},
  } as never);
  const api = (r: string) => ({
    conversationId: conv,
    callId: r,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [r] } } : undefined),
    commit: async () => {},
  }) as never;

  // 1. Wan 双轨：description 以 `. ` 并入 V8 精修 prompt（节点 25 = 7）；角色 inject 留在 tag 区最前；Wan 2.7 打底词不受影响
  const LAYOUT = "A girl with long black hair standing on a sunlit beach, wide shot";
  const DESC = "Waves roll in as the girl turns back over her shoulder with a gentle smile.";
  const wan = (await tool.execute({
    layout_prompt: LAYOUT,
    prompt: "1girl, solo, long black hair, beach, wide shot",
    description: DESC,
    ratio: "3:4",
    character: "eden",
    clothes: true,
  } as never, api("r1"), {} as never)) as { output: Array<{ type: string; text: string }> };
  assert.match(wan.output[0]!.text, /^gen\/.*\.png/);
  const gw = capturedGraphs[0]!;
  const v8 = String(gw["25"]?.inputs.text);
  assert.ok(v8.startsWith("anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7, 1girl, EdenHi3, Edn_1,"), `角色触发词仍在 V8 正向词正文最前（头部为默认锚点）：${v8}`);
  const descIdx = v8.indexOf(". Waves roll in as the girl turns back over her shoulder with a gentle smile.");
  assert.ok(descIdx > 0, `description 应以 \`. \` 并入 V8 精修 prompt：${v8}`);
  assert.ok(v8.indexOf("EdenHi3") < descIdx, "角色 inject 必须在 description 之前");
  assert.doesNotMatch(v8, /Description:/, "非 Q35 底模不用字面 Description: 槽");
  assert.equal(String(gw["7"]?.inputs.text), v8);
  assert.equal(
    String(gw["50"]?.inputs.prompt),
    `${LAYOUT}, flat cel-shaded anime illustration, clean outlines, no text, no calligraphy, no watermark`,
    "Wan 2.7 打底词不吃 description",
  );
  assert.match(snapshotDrawSession(conv).turns[0]!.argsJson, /"description":"Waves roll in as the girl turns back/, "历史 argsJson 保留 description");

  // 2. 热切 anima3.8b-q35：非 Wan 底模剥离 layout_prompt，description 以 `, Description: ` 落到节点 7
  active = "anima3.8b-q35";
  const q35 = (await tool.execute({ prompt: "1girl, solo, beach", description: "Waves roll in.", ratio: "3:4" } as never, api("r2"), {} as never)) as { output: Array<{ type: string; text: string }> };
  assert.match(q35.output[0]!.text, /^gen\/.*\.png/);
  const gq = capturedGraphs[1]!;
  assert.equal(gq["1"]?.inputs.unet_name, "DeltaMix 3.8 1.1 V6.safetensors");
  // 节点 7 = single.json 自身正向模板渲染 <tag 区>, Description: <description>（期望值由导出模板经渲染内核推导，不写死任何画质词）
  assert.equal(
    gq["7"]?.inputs.prompt,
    renderPromptTemplate(Q35_POSITIVE_TEMPLATE, ["1girl, solo, beach, Description: Waves roll in."]),
  );

  // 3. 热切纯 tag 底模（oneObsessionAnima_v30）：description 被硬闸拒收并给英文自纠，不计 submitted、不出图
  active = "anima2b-v30";
  await assert.rejects(
    tool.execute({ prompt: "1girl, solo, beach", description: "Waves roll in.", ratio: "3:4" } as never, api("r3"), {} as never),
    (err: unknown) => err instanceof Error &&
      err.message === 'Model "oneObsessionAnima_v30" only accepts pure comma-separated Danbooru tags. Omit "description" and put only concise Danbooru tags in "prompt".',
  );
  assert.equal(capturedGraphs.length, 2, "被拒的请求不得提交 ComfyUI");
  // 去掉 description 后同一轮可通过
  const v30 = (await tool.execute({ prompt: "1girl, solo, beach", ratio: "3:4" } as never, api("r3"), {} as never)) as { output: Array<{ type: string; text: string }> };
  assert.match(v30.output[0]!.text, /^gen\/.*\.png/);
  assert.equal(capturedGraphs.length, 3);
  assert.doesNotMatch(String(capturedGraphs[2]!["7"]?.inputs.text ?? ""), /Description:/);
});
