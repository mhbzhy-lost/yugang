/**
 * 主鱼 look 直返压缩图块（2026-12-22 回溯瘦身 Task 3）。
 *
 *  - 主模型直读（inlineVisionOn）模式下 look 不再机械锁死、也不发视觉请求：把压缩后的图块直接附在工具结果里；
 *    本轮已经 inline 的图由 roundInlineRefsOf 识别并以 look_already_inline 拒，未入 inline 的图与历史回溯图照常返回
 *  - 单轮配额：最多 LOOK_ROUND_MAX 次调用、累计 LOOK_ROUND_MAX_BLOCKS 个图块，超限 look_round_limit；新轮重新计
 *  - 动图：.gif 经 extractGifFramesAsync 等距抽帧（透传 abortSignal）返回多张 JPEG 块；抽不到帧退回静态图路径
 *  - 按需全页剥图：仅在纯文本候选切入/降级前调用 stripAllActiveImagesWithStatus，图片随当前页常驻至换页清理
 *  - rounds.ts / boot.ts / 私聊链路接线契约：inlineRefs 透传、2 处 stripAllActiveImages 守卫点、无轮末扣图
 *
 * 图片全部放系统临时目录（假图：只有真实魔数、压缩必失败 → look 回退原始字节，断言确定性），不进仓库 fixture。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { absorbSecrets } from "../src/egress/absorb.ts";
import { clearSecrets, ledgerOf } from "../src/egress/ledger.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { stripRoundImagesWithStatus } from "../src/round-image-strip.ts";
import { createOcrCache, type OcrClassification } from "../src/media/ocr.ts";
import { planInlineImages } from "../src/qq/round-images.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import {
  LOOK_INLINE_RAW_FALLBACK_MAX_BYTES,
  LOOK_ROUND_MAX,
  LOOK_ROUND_MAX_BLOCKS,
  createLookTool,
  setLookGifFramesForTest,
  setLookDisabled,
} from "../src/tools/look/tool.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ctx = BACKGROUND_CONTEXT as never;

/** 假 PNG / 假 GIF：只有真实魔数 + 64 字节，压缩必失败 → look 回退原始字节（断言确定性）。 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(64, 7)]);

interface Block {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
interface ToolOutput {
  output: Block[];
}

function tempMediaRoot(t: { after: (fn: () => void) => void }): string {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-look-direct-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  mkdirSync(join(mediaRoot, "screenshots"), { recursive: true });
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  return mediaRoot;
}

function apiFor(conversationId: string, round: string): never {
  return {
    conversationId,
    callId: `call-${conversationId}`,
    submissionId: `sub-${conversationId}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    details: async () => {},
  } as never;
}

interface RigOptions {
  /** 缺省 true：主模型直读；false = 纯文本主模型（look 模式）。 */
  inline?: boolean;
  /** round-1 这一轮已经 inline 的图。 */
  inlineRefs?: string[];
  lookupOcr?: (realPath: string) => Promise<OcrClassification | undefined>;
}

function rig(t: { after: (fn: () => void) => void }, options: RigOptions = {}) {
  const mediaRoot = tempMediaRoot(t);
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const visionCalls: unknown[] = [];
  const models = {
    getModel: () => ({ id: "v-1", provider: "mock" }),
    streamSimple: (_model: unknown, req: unknown) => {
      visionCalls.push(req);
      return { result: async () => ({ content: [{ type: "text", text: "一只小猫" }], stopReason: "stop" }) };
    },
  } as never;
  const noted: Array<[unknown, string]> = [];
  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models,
    visionModel: { provider: "mock", modelId: "v-1" },
    chatKeyOf: () => "qq:group:1",
    inlineVisionOn: () => options.inline !== false,
    ...(options.inlineRefs
      ? { roundInlineRefsOf: (round: unknown) => (String(round) === "round-1" ? new Set(options.inlineRefs!) : undefined) }
      : {}),
    noteRoundToolImage: (round: unknown, toolCallId: string) => {
      noted.push([round, toolCallId]);
    },
    ...(options.lookupOcr ? { lookupOcr: options.lookupOcr } : {}),
    react: () => {},
  });
  const put = (ref: string, bytes = PNG): string => {
    mkdirSync(join(mediaRoot, ref, ".."), { recursive: true });
    writeFileSync(join(mediaRoot, ref), bytes);
    return ref;
  };
  return { look, prompts, mediaRoot, visionCalls, noted, put };
}

function messageIs(expected: string | undefined): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message === expected;
}

function roundLimitMessage(prompts: { messages: Record<string, string> }): string | undefined {
  return renderTemplate(prompts.messages["look_round_limit"]!, {
    calls: String(LOOK_ROUND_MAX),
    blocks: String(LOOK_ROUND_MAX_BLOCKS),
  });
}

test("inline 开启：look 直返文本标签 + 图块，零视觉请求，并按轮登记 toolCallId", async (t) => {
  const { look, prompts, visionCalls, noted, put } = rig(t);
  put("inbound/small.png");
  const res = (await look.execute({ ref: "inbound/small.png" } as never, apiFor("c1", "round-1"), ctx)) as ToolOutput;
  assert.equal(visionCalls.length, 0, "直返模式绝不调视觉模型");
  assert.equal(res.output.length, 2, "文本标签在最前 + 1 个图块");
  assert.equal(res.output[0]!.type, "text");
  assert.equal(res.output[0]!.text, renderTemplate(prompts.messages["look_direct"]!, { ref: "inbound/small.png" }));
  assert.deepEqual(
    res.output[1],
    { type: "image", data: PNG.toString("base64"), mimeType: "image/png" },
    "压缩失败的假图回退原始字节",
  );
  assert.deepEqual(noted, [["round-1", "call-c1"]], "产生图块的那一轮登记本次 toolCallId");
});

test("inline 开启：压缩失败且原图超过 4 MiB 时不回退原始字节，按 look_type 拒绝", async (t) => {
  const { look, prompts, visionCalls, noted, put } = rig(t);
  const big = Buffer.alloc(LOOK_INLINE_RAW_FALLBACK_MAX_BYTES + 1);
  PNG.copy(big, 0);
  put("inbound/big.png", big);
  await assert.rejects(
    look.execute({ ref: "inbound/big.png" } as never, apiFor("c-big", "round-1"), ctx),
    messageIs(prompts.messages["look_type"]),
    "超 4 MiB 的未压缩原图不得塞进主模型上下文",
  );
  assert.equal(visionCalls.length, 0);
  assert.deepEqual(noted, [], "拒绝的调用不登记 toolCallId");
  // 恰好 4 MiB 边界：仍走小图回退兼容
  const edge = Buffer.alloc(LOOK_INLINE_RAW_FALLBACK_MAX_BYTES);
  PNG.copy(edge, 0);
  put("inbound/edge.png", edge);
  const res = (await look.execute({ ref: "inbound/edge.png" } as never, apiFor("c-edge", "round-1"), ctx)) as ToolOutput;
  assert.equal(res.output[1]?.type, "image");
});

test("本轮已 inline 的图被 look_already_inline 拒（不耗额度）；未入 inline 的图与历史回溯图照常返回", async (t) => {
  const { look, prompts, visionCalls, put } = rig(t, {
    inlineRefs: ["inbound/a.png", "inbound/b.png", "inbound/c.png", "inbound/d.png"],
  });
  for (const name of ["a", "b", "c", "d", "e"]) put(`inbound/${name}.png`);
  put("screenshots/2026-12-20-old.png");

  await assert.rejects(
    () => look.execute({ ref: "inbound/a.png" } as never, apiFor("c2", "round-1"), ctx),
    messageIs(renderTemplate(prompts.messages["look_already_inline"]!, { ref: "inbound/a.png" })),
  );
  for (const ref of ["inbound/e.png", "screenshots/2026-12-20-old.png"]) {
    const res = (await look.execute({ ref } as never, apiFor("c2", "round-1"), ctx)) as ToolOutput;
    assert.equal(res.output.filter((block) => block.type === "image").length, 1, `${ref} 直返图块`);
    assert.equal(res.output[0]!.text, renderTemplate(prompts.messages["look_direct"]!, { ref }));
  }
  // 被拒的那次不占额度：同轮还能再看两张（第 3、4 次）
  for (const name of ["f", "g"]) {
    put(`inbound/${name}.png`);
    const res = (await look.execute({ ref: `inbound/${name}.png` } as never, apiFor("c2", "round-1"), ctx)) as ToolOutput;
    assert.equal(res.output.length, 2, `${name}.png 是同轮第 ${name === "f" ? 3 : 4} 次，仍在配额内`);
  }
  // 换一轮后没有 inline 登记：a.png 照常返回
  const again = (await look.execute({ ref: "inbound/a.png" } as never, apiFor("c2", "round-2"), ctx)) as ToolOutput;
  assert.equal(again.output.length, 2, "新轮没有 inline 登记，照常直返");
  assert.equal(visionCalls.length, 0, "全程零视觉请求");
});

test("单轮配额按调用次数：第 5 次被 look_round_limit 拒，新轮重新计", async (t) => {
  assert.equal(LOOK_ROUND_MAX, 4);
  const { look, prompts, put } = rig(t);
  for (let i = 1; i <= LOOK_ROUND_MAX; i++) {
    put(`inbound/n${i}.png`);
    const res = (await look.execute({ ref: `inbound/n${i}.png` } as never, apiFor("c3", "round-1"), ctx)) as ToolOutput;
    assert.equal(res.output.length, 2, `第 ${i} 次仍在配额内`);
  }
  put("inbound/n5.png");
  await assert.rejects(
    () => look.execute({ ref: "inbound/n5.png" } as never, apiFor("c3", "round-1"), ctx),
    messageIs(roundLimitMessage(prompts)),
  );
  const next = (await look.execute({ ref: "inbound/n5.png" } as never, apiFor("c3", "round-2"), ctx)) as ToolOutput;
  assert.equal(next.output.length, 2, "新轮重新计");
});

test("单轮配额按图块累计：动图抽 4 帧 × 2 张 = 8 块后，第 9 块被拒", async (t) => {
  assert.equal(LOOK_ROUND_MAX_BLOCKS, 8);
  const { look, prompts, put } = rig(t);
  setLookGifFramesForTest(async () => ({ frames: ["F1", "F2", "F3", "F4"], count: 4, total: 40 }));
  t.after(() => setLookGifFramesForTest(null));
  for (const name of ["a", "b"]) {
    put(`inbound/${name}.gif`, GIF);
    const res = (await look.execute({ ref: `inbound/${name}.gif` } as never, apiFor("c3b", "round-1"), ctx)) as ToolOutput;
    assert.equal(res.output.filter((block) => block.type === "image").length, 4, `${name}.gif 直返 4 帧`);
  }
  put("inbound/c.png");
  await assert.rejects(
    () => look.execute({ ref: "inbound/c.png" } as never, apiFor("c3b", "round-1"), ctx),
    messageIs(roundLimitMessage(prompts)),
    "调用次数才第 3 次，但图块已满 8",
  );
});

test("动图：.gif 等距抽 4 帧、透传 abortSignal，返回多张 JPEG 块且一次调用只登记一次 toolCallId", async (t) => {
  const { look, prompts, noted, put } = rig(t);
  const seen: Array<{ file: string; maxFrames: number; opts: { signal?: AbortSignal } | undefined }> = [];
  setLookGifFramesForTest(async (file, maxFrames, opts) => {
    seen.push({ file, maxFrames, opts });
    return { frames: ["AAAA", "BBBB"], count: 2, total: 30 };
  });
  t.after(() => setLookGifFramesForTest(null));
  put("inbound/cat.gif", GIF);
  const ac = new AbortController();
  const res = (await look.execute(
    { ref: "inbound/cat.gif" } as never,
    apiFor("c4", "round-1"),
    { abortSignal: ac.signal } as never,
  )) as ToolOutput;
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.maxFrames, 4, "主鱼 look 抽帧上限 4 帧");
  assert.equal(seen[0]!.opts?.signal, ac.signal, "abortSignal 必须透传给抽帧");
  assert.ok(seen[0]!.file.endsWith("cat.gif"), "抽帧的是落盘的真实文件");
  assert.equal(res.output.length, 3, "文本标签 + 2 帧");
  assert.equal(res.output[0]!.text, renderTemplate(prompts.messages["look_direct_gif"]!, { ref: "inbound/cat.gif", count: "2" }));
  assert.deepEqual(res.output.slice(1), [
    { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    { type: "image", data: "BBBB", mimeType: "image/jpeg" },
  ]);
  assert.deepEqual(noted, [["round-1", "call-c4"]], "一次调用只登记一次 toolCallId（不是每帧一次）");
});

test("动图抽不到帧（无 ffmpeg / 坏文件）时退回静态图路径", async (t) => {
  const { look, prompts, put } = rig(t);
  setLookGifFramesForTest(async () => ({ frames: [], count: 0, total: 0 }));
  t.after(() => setLookGifFramesForTest(null));
  put("inbound/cat.gif", GIF);
  const res = (await look.execute({ ref: "inbound/cat.gif" } as never, apiFor("c4b", "round-1"), ctx)) as ToolOutput;
  assert.equal(res.output.length, 2);
  assert.equal(res.output[0]!.text, renderTemplate(prompts.messages["look_direct"]!, { ref: "inbound/cat.gif" }));
  assert.deepEqual(res.output[1], { type: "image", data: GIF.toString("base64"), mimeType: "image/gif" });
});

test("/关看图：inline 开启也回 look_cmd_off，不直返、不登记", async (t) => {
  const { look, prompts, noted, put } = rig(t);
  put("inbound/small.png");
  setLookDisabled(true);
  t.after(() => setLookDisabled(false));
  const res = (await look.execute({ ref: "inbound/small.png" } as never, apiFor("c5", "round-1"), ctx)) as ToolOutput;
  assert.deepEqual(res.output, [{ type: "text", text: prompts.messages["look_cmd_off"] }]);
  assert.deepEqual(noted, []);
});

test("inline 关闭（纯文本主模型）：不查 inline 登记并回退 describeImage——视觉模型照常被调、不产生图块", async (t) => {
  const { look, visionCalls, noted, put } = rig(t, { inline: false, inlineRefs: ["inbound/a.png"] });
  put("inbound/a.png");
  const res = (await look.execute({ ref: "inbound/a.png" } as never, apiFor("c6", "round-1"), ctx)) as ToolOutput;
  assert.equal(visionCalls.length, 1, "look 模式仍走视觉描述");
  assert.deepEqual(res.output, [{ type: "text", text: "一只小猫" }]);
  assert.deepEqual(noted, [], "文字描述不登记 toolCallId");
});

function toolResult(toolCallId: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "look",
    content: [
      { type: "text", text },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    ],
    isError: false,
  } as Message;
}

/** 假会话：两个带图块的 look 结果（call-1 / call-2）+ 一个带图的 user entry。 */
function toolResultConv() {
  const userWithImage = {
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
    ],
  } as Message;
  const writes: Array<{ kind: string; edits: Array<{ target: unknown; messages: Message[] }> }> = [];
  const conv = {
    id: 9,
    context: async () => ({
      entries: [
        { id: 1, kind: "pi.tool-result" },
        { id: 2, kind: "pi.tool-result" },
        { id: 3, kind: "pi.user" },
      ],
      contributions: [
        [toolResult("call-1", "图片 inbound/a.png 已直接附在下面")],
        [toolResult("call-2", "图片 inbound/b.png 已直接附在下面")],
        [userWithImage],
      ],
      head: undefined,
    }),
    submit: async (input: { type: string; entry?: { kind: string; edits?: unknown } }) => {
      const isWrite = input.type === "write";
      if (isWrite) {
        writes.push({ kind: input.entry?.kind ?? "", edits: input.entry?.edits as Array<{ target: unknown; messages: Message[] }> });
      }
      return { id: writes.length + 1, wait: async () => ({ status: "done" }), status: async () => ({ status: "done" }) };
    },
  } as unknown as Conversation;
  return { conv, writes };
}

test("stripRoundImagesWithStatus：按 toolCallId 剥 pi.tool-result 的 image block、保留文字标签；其它 toolCallId 不动；onMatchedEntries 回报命中 entry", async () => {
  const matched: number[][] = [];
  const onlyFirst = toolResultConv();
  const outcome = await stripRoundImagesWithStatus(onlyFirst.conv, [], BACKGROUND_CONTEXT, {
    toolCallIds: ["call-1"],
    onMatchedEntries: (ids) => matched.push(ids.map(Number)),
  });
  assert.deepEqual(outcome, { status: "ok", stripped: 1 });
  assert.equal(onlyFirst.writes.length, 1);
  assert.equal(onlyFirst.writes[0]!.kind, "fish.image_strip");
  const edits = onlyFirst.writes[0]!.edits;
  assert.equal(edits.length, 1, "call-2 的结果没命中，绝不能误剥");
  assert.equal(edits[0]!.target, 1);
  assert.deepEqual(edits[0]!.messages[0]!.content, [{ type: "text", text: "图片 inbound/a.png 已直接附在下面" }], "保留文字标签，只摘图块");
  assert.deepEqual(matched, [[1]], "命中的 entry（含 toolCallId 定位到的）要回报给轮引擎登记待剥");

  const miss = toolResultConv();
  assert.deepEqual(
    await stripRoundImagesWithStatus(miss.conv, [], BACKGROUND_CONTEXT, { toolCallIds: ["call-9"] }),
    { status: "noop", stripped: 0 },
    "toolCallId 不匹配 → noop",
  );
  assert.equal(miss.writes.length, 0, "noop 绝不提交空 edit");
  assert.deepEqual(
    await stripRoundImagesWithStatus(toolResultConv().conv, [], BACKGROUND_CONTEXT),
    { status: "noop", stripped: 0 },
    "既无 entryIds 也无 toolCallIds → noop",
  );

  const both = toolResultConv();
  const all: number[][] = [];
  const combined = await stripRoundImagesWithStatus(both.conv, [3], BACKGROUND_CONTEXT, {
    toolCallIds: ["call-1", "call-2"],
    onMatchedEntries: (ids) => all.push(ids.map(Number)),
  });
  assert.deepEqual(combined, { status: "ok", stripped: 3 }, "entryIds 与 toolCallIds 可叠加");
  assert.equal(both.writes[0]!.edits.length, 3);
  assert.deepEqual(all, [[1, 2, 3]]);
});

test("absorbSecrets：toolResult 里的 image block 先剥掉再 flatten——base64 不进溯源账本，文字标签保留", async () => {
  const key = "conv-absorb-look-direct";
  clearSecrets(key);
  const conv = {
    id: key,
    context: async () => ({
      entries: [
        { id: 1, kind: "pi.tool-result", model: [toolResult("call-1", "图片 inbound/a.png 已直接附在下面")] },
        {
          id: 2,
          kind: "pi.tool-result",
          model: [{ role: "toolResult", toolCallId: "call-2", toolName: "say_words", content: [{ type: "text", text: "纯文本结果" }], isError: false }],
        },
      ],
      head: { id: 2 },
    }),
  } as unknown as Conversation;
  await absorbSecrets(conv);
  const secrets = ledgerOf(key).secrets.join("\n");
  assert.ok(!secrets.includes("AAAA"), "图块的 base64 绝不进溯源账本");
  assert.ok(!secrets.includes('"image"'), "连 image 块的壳都不留");
  assert.ok(secrets.includes("图片 inbound/a.png 已直接附在下面"), "文字标签保留");
  assert.ok(secrets.includes("纯文本结果"));
  clearSecrets(key);
});

test("rounds.ts / boot.ts / 私聊链路接线契约：inlineRefs 透传、toolCallId 剥图随轮结算、四处 stripImageEntries 不增不减", () => {
  const rounds = readFileSync(join(ROOT, "src", "app", "rounds.ts"), "utf8");
  const boot = readFileSync(join(ROOT, "src", "app", "boot.ts"), "utf8");
  const pipeline = readFileSync(join(ROOT, "src", "inbound", "pipeline.ts"), "utf8");

  // 本轮 inline 登记：submitRound 入参 → 轮级表 → 工具可查，内层 finally 清
  assert.match(rounds, /const roundInlineRefs = new Map<string, ReadonlySet<string>>\(\)/);
  assert.match(
    rounds,
    /if \(input\.inlineRefs !== undefined && input\.inlineRefs\.length > 0\) roundInlineRefs\.set\(subId, new Set\(input\.inlineRefs\)\);/,
  );
  assert.match(rounds, /roundInlineRefsOf: \(roundId\) => roundInlineRefs\.get\(roundId\),/);
  assert.match(rounds, /roundInlineRefs\.delete\(subId\);/);

  // 轮末不再扣图：改为纯文本候选切入 / failover 降级前全页剥图（恰好 2 处）
  assert.equal((rounds.match(/await stripAllActiveImages\(/g) ?? []).length, 2);
  assert.doesNotMatch(rounds, /pendingStripToolCallIds|roundToolImageCallIds|轮末剥离图片|stripImageEntries/);

  // submitRound 调用点（burst / shard）与私聊链路都透传 inlineRefs
  const inlineRefPass = /inlineRefs: [^\n]*blocks\.length > 0 \? \[\.\.\.[^\n]*numbers\.keys\(\)\] : \[\],/g;
  assert.equal((rounds.match(inlineRefPass) ?? []).length, 2, "burst / shard 两处 submitRound 都要透传 inlineRefs");
  assert.equal((pipeline.match(inlineRefPass) ?? []).length, 1, "私聊链路同样透传");

  // boot：两个新回调经 null 守卫包装注入工具面
  assert.match(boot, /roundInlineRefsOf: \(roundId\) =>/);
  assert.match(boot, /noteRoundToolImage: \(roundId, toolCallId\) =>/);
});

test("inline 群原图逃生阀：纯文本 OCR 图未在 roundInlineRefs 时调 look 直返原图 base64", async (t) => {
  const { look, visionCalls, put } = rig(t, {
    inline: true,
    inlineRefs: ["inbound/normal.png"],
    lookupOcr: async () => ({
      pureText: true,
      inlineText: "纯文字截图内容",
      truncated: false,
      cleanedCharCount: 100,
      lineCount: 6,
      meanConfidence: 0.95,
    }),
  });
  put("inbound/pure-text.png");
  const res = (await look.execute({ ref: "inbound/pure-text.png" } as never, apiFor("c-esc", "round-1"), ctx)) as ToolOutput;
  assert.equal(res.output[1]?.type, "image", "inline 模式主动 look 必返原图 base64");
  assert.equal(visionCalls.length, 0);
});

test("fallback 群：高置信纯文本图零费用直出 OCR 文本（跳过 describeImage），混排/异常/GIF 仍走 describeImage", async (t) => {
  const { look, prompts, visionCalls, put } = rig(t, {
    inline: false,
    lookupOcr: async (real) => {
      if (real.endsWith("err.png")) throw new Error("ocr boom");
      if (real.endsWith("mixed.png")) {
        return { pureText: false, inlineText: "图文混排", truncated: false, cleanedCharCount: 40, lineCount: 3, meanConfidence: 0.7 };
      }
      return {
        pureText: true,
        inlineText: "第一行文字\n第二行文字",
        truncated: true,
        cleanedCharCount: 120,
        lineCount: 8,
        meanConfidence: 0.93,
      };
    },
  });
  put("inbound/doc.png");
  put("inbound/mixed.png");
  put("inbound/err.png");
  put("inbound/anim.gif", GIF);

  const docRes = (await look.execute({ ref: "inbound/doc.png" } as never, apiFor("c-fb", "round-1"), ctx)) as ToolOutput;
  assert.equal(visionCalls.length, 0, "纯文本图不得调用付费 vision 模型");
  const expected = renderTemplate(prompts.messages["look_ocr_direct"]!, {
    ref: "inbound/doc.png",
    text: `第一行文字\n第二行文字${prompts.messages["look_ocr_truncated"]!}`,
  });
  assert.equal(docRes.output[0]?.text, expected);

  await look.execute({ ref: "inbound/mixed.png" } as never, apiFor("c-fb", "round-1"), ctx);
  await look.execute({ ref: "inbound/err.png" } as never, apiFor("c-fb", "round-1"), ctx);
  await look.execute({ ref: "inbound/anim.gif" } as never, apiFor("c-fb", "round-1"), ctx);
  assert.equal(visionCalls.length, 3, "混排/异常/GIF 必须回退 describeImage");
});

test("共享单例端到端（C3）：prewarm → planInlineImages → fallback look 全程仅发 1 次 HTTP", async (t) => {
  let fetchCalls = 0;
  const cache = createOcrCache({
    url: "http://127.0.0.1:19345",
    token: "tok",
    fetchImpl: async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          text: Array.from({ length: 6 }, (_, i) => `第${i + 1}行这是一段足够长的高置信纯文字截图`).join("\n"),
          lines: Array.from({ length: 6 }, (_, i) => `第${i + 1}行这是一段足够长的高置信纯文字截图`),
          charCount: 120,
          lineCount: 6,
          width: 1080,
          height: 1920,
          textCoverage: 0.25,
          meanConfidence: 0.94,
          lowConfidenceRatio: 0.0,
          faceCount: 0,
          nonTextVisualRatio: 0.05,
        }),
        { status: 200 },
      );
    },
  });
  const { look, prompts, mediaRoot, visionCalls, put } = rig(t, {
    inline: false,
    lookupOcr: (real) => cache.get(real, { waitMs: 300, onDemand: true }),
  });
  put("inbound/shared.png");
  const full = join(mediaRoot, "inbound/shared.png");

  cache.prewarm(full);
  const plan = await planInlineImages(
    ["inbound/shared.png"],
    mediaRoot,
    true,
    prompts.messages,
    () => ({ ok: true as const, buffer: PNG, mimeType: "image/png" as const, bytes: PNG.byteLength }),
    undefined,
    { lookupOcr: (real) => cache.get(real, { waitMs: 500, onDemand: false }) },
  );
  assert.equal(plan.blocks.length, 0);
  assert.equal(plan.ocrAttachments.length, 1);

  const lookRes = (await look.execute({ ref: "inbound/shared.png" } as never, apiFor("c-shared", "round-1"), ctx)) as ToolOutput;
  assert.ok(lookRes.output[0]?.text?.includes("第1行"));
  assert.equal(visionCalls.length, 0);
  assert.equal(fetchCalls, 1, "共享缓存单例全程仅应发起 1 次 HTTP OCR 请求");
});
