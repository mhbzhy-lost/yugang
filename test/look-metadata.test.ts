import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { describeImage } from "../src/media/describe.ts";
import { createLookTool } from "../src/tools/look/tool.ts";
const LABELS = { positive: "正向 Prompt：", negative: "负向 Prompt：" };
import { extractNegativePrompt, extractPositivePrompt, formatPngMetadata } from "../src/tools/look/tool.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 构造最小合法 PNG（含指定 tEXt 块，CRC 占位，decodePngText 不验 CRC）。 */
function makePngWithText(entries: Array<{ keyword: string; text: string }>): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = chunk("IHDR", Buffer.alloc(13));
  const texts = entries.map(({ keyword, text }) =>
    chunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(text, "utf8")])),
  );
  const iend = chunk("IEND", Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, ...texts, iend]);
}

test("extractPositivePrompt：A1111 parameters 块只提取正向，去掉 Negative prompt 与 Steps 参数", () => {
  const full = "1girl, solo, silver hair, red eyes\nNegative prompt: lowres, bad hands\nSteps: 28, Sampler: Euler a, CFG scale: 7, Model: demo.safetensors";
  assert.equal(extractPositivePrompt([{ keyword: "parameters", text: full }]), "1girl, solo, silver hair, red eyes");

  const noNeg = "1girl, solo, blue dress\nSteps: 20, CFG scale: 5";
  assert.equal(extractPositivePrompt([{ keyword: "parameters", text: noNeg }]), "1girl, solo, blue dress");
});

test("extractPositivePrompt：ComfyUI 单人与多阶段/双人图只追踪 positive 边、去重且跳过 negative 与 workflow", () => {
  const graph = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "DeltaMix 3.8B V8.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: "1girl, solo, silver hair, sunlit garden", clip: ["2", 0] } },
    "5": { class_type: "CLIPTextEncode", inputs: { text: "worst quality, lowres, ugly", clip: ["2", 0] } },
    "7": { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["5", 0], steps: 28 } },
    "72": { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["5", 0], steps: 6 } },
  };
  const out = extractPositivePrompt([
    { keyword: "workflow", text: JSON.stringify({ nodes: [{ id: 1, type: "WorkflowOnly" }] }) },
    { keyword: "prompt", text: JSON.stringify(graph) },
  ]);
  assert.equal(out, "1girl, solo, silver hair, sunlit garden");

  // 双人 ConditioningCombine：合并左右两条 positive，绝不混入 negative
  const dualGraph = {
    "10": { class_type: "CLIPTextEncode", inputs: { text: "2girls, holding hands, sunset beach" } },
    "11": { class_type: "CLIPTextEncode", inputs: { text: "long black hair, white sweater" } },
    "12": { class_type: "CLIPTextEncode", inputs: { text: "short blonde hair, dark jacket" } },
    "13": { class_type: "CLIPTextEncode", inputs: { text: "nsfw, worst quality, extra fingers" } },
    "20": { class_type: "ConditioningCombine", inputs: { conditioning_1: ["10", 0], conditioning_2: ["11", 0] } },
    "21": { class_type: "ConditioningCombine", inputs: { conditioning_1: ["20", 0], conditioning_2: ["12", 0] } },
    "30": { class_type: "KSampler", inputs: { positive: ["21", 0], negative: ["13", 0] } },
  };
  const dualOut = extractPositivePrompt([{ keyword: "prompt", text: JSON.stringify(dualGraph) }]);
  assert.ok(dualOut);
  assert.match(dualOut, /2girls, holding hands/);
  assert.match(dualOut, /long black hair, white sweater/);
  assert.match(dualOut, /short blonde hair, dark jacket/);
  assert.doesNotMatch(dualOut, /worst quality|extra fingers/);
});

test("extractPositivePrompt：NovelAI Comment JSON / v4_prompt / Description", () => {
  assert.equal(
    extractPositivePrompt([{ keyword: "Comment", text: JSON.stringify({ prompt: "1girl, sakura", uc: "bad anatomy" }) }]),
    "1girl, sakura",
  );
  assert.equal(
    extractPositivePrompt([
      { keyword: "Comment", text: JSON.stringify({ v4_prompt: { caption: { base_caption: "1girl, v4 caption" } } }) },
    ]),
    "1girl, v4 caption",
  );
  assert.equal(
    extractPositivePrompt([{ keyword: "Description", text: "1girl, nai description" }]),
    "1girl, nai description",
  );
});

test("formatPngMetadata：输出正向与负向 Prompt，无 prompt 或仅 workflow 时返回 emptyText，非 PNG 返回 invalidText", () => {
  const pngOk = makePngWithText([
    {
      keyword: "parameters",
      text: "1girl, solo, silver hair\nNegative prompt: lowres, bad hands\nSteps: 28, Model: secret.safetensors",
    },
  ]);
  const textOk = formatPngMetadata(pngOk, "inbound/a.png", "EMPTY", "INVALID", LABELS);
  assert.equal(textOk, "正向 Prompt：\n1girl, solo, silver hair\n\n负向 Prompt：\nlowres, bad hands");
  assert.doesNotMatch(textOk, /Steps:|secret\.safetensors/);

  const pngPosOnly = makePngWithText([
    { keyword: "parameters", text: "1girl, solo, blue dress\nSteps: 20" },
  ]);
  assert.equal(formatPngMetadata(pngPosOnly, "inbound/p.png", "EMPTY", "INVALID", LABELS), "正向 Prompt：\n1girl, solo, blue dress");

  const pngWorkflowOnly = makePngWithText([{ keyword: "workflow", text: '{"nodes":[]}' }]);
  const textEmpty = formatPngMetadata(pngWorkflowOnly, "inbound/b.png", "EMPTY", "INVALID", LABELS);
  assert.match(textEmpty, /^EMPTY/);

  const notPng = Buffer.from("not a png");
  const textInvalid = formatPngMetadata(notPng, "inbound/c.jpg", "EMPTY", "INVALID", LABELS);
  assert.match(textInvalid, /^INVALID/);
});

test("extractNegativePrompt：TextEncodeQwenImage21 单节点双输出时负向只读 negative_prompt（空串绝不回落读正向 prompt）", () => {
  const mkGraph = (negativePrompt: string): string =>
    JSON.stringify({
      "1": { class_type: "UNETLoader", inputs: { unet_name: "qwen.safetensors" } },
      "4": {
        class_type: "TextEncodeQwenImage21",
        inputs: { prompt: "正向描述", negative_prompt: negativePrompt, clip: ["2", 0] },
      },
      "7": { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["4", 1], steps: 20 } },
    });

  // negative_prompt=""：只输出正向 Prompt，绝不把正向 prompt 当负向重复输出
  const emptyNeg = [{ keyword: "prompt", text: mkGraph("") }];
  assert.equal(extractPositivePrompt(emptyNeg), "正向描述");
  assert.equal(extractNegativePrompt(emptyNeg), null);

  // negative_prompt="低画质"：正向为「正向描述」，负向仅为「低画质」
  const realNeg = [{ keyword: "prompt", text: mkGraph("低画质") }];
  assert.equal(extractPositivePrompt(realNeg), "正向描述");
  assert.equal(extractNegativePrompt(realNeg), "低画质");
});

test("extractNegativePrompt：兼容 A1111、ComfyUI KSampler/RS 直填、NovelAI uc/v4", () => {
  assert.equal(
    extractNegativePrompt([{ keyword: "parameters", text: "1girl\nNegative prompt: worst quality, sepia\nSteps: 30" }]),
    "worst quality, sepia",
  );
  const rsGraph = {
    "11": { class_type: "RSMultiCharacterSampler", inputs: { prompt: "2girls", negative_prompt: "worst quality, low quality, sepia" } },
  };
  assert.equal(
    extractNegativePrompt([{ keyword: "prompt", text: JSON.stringify(rsGraph) }]),
    "worst quality, low quality, sepia",
  );
  assert.equal(
    extractNegativePrompt([{ keyword: "Comment", text: JSON.stringify({ prompt: "1girl", uc: "bad anatomy" }) }]),
    "bad anatomy",
  );
  assert.equal(
    extractNegativePrompt([{ keyword: "Comment", text: JSON.stringify({ v4_negative_prompt: { caption: { base_caption: "lowres, blurry" } } }) }]),
    "lowres, blurry",
  );
});

test("formatPngMetadata：超过 1600 字节的大型 ComfyUI prompt JSON 不再被解码上限截断", () => {
  const bigGraph: Record<string, unknown> = {};
  for (let i = 100; i < 140; i++) {
    bigGraph[String(i)] = { class_type: "DummyPadNode", inputs: { note: "x".repeat(60) } };
  }
  bigGraph["4"] = { class_type: "CLIPTextEncode", inputs: { text: "1girl, solo, large graph positive prompt" } };
  bigGraph["5"] = { class_type: "CLIPTextEncode", inputs: { text: "worst quality, negative" } };
  bigGraph["7"] = { class_type: "KSampler", inputs: { positive: ["4", 0], negative: ["5", 0] } };
  const rawJson = JSON.stringify(bigGraph);
  assert.ok(rawJson.length > 3000);

  const png = makePngWithText([{ keyword: "prompt", text: rawJson }]);
  const out = formatPngMetadata(png, "inbound/big.png", "EMPTY", "INVALID", LABELS);
  assert.equal(out, "正向 Prompt：\n1girl, solo, large graph positive prompt\n\n负向 Prompt：\nworst quality, negative");
});

test("/meta 接线守卫：路由器中的分派位于 isMaster 之后并发 cmd-meta 回执；识别与文案在 src/commands/meta.ts；runtime.ts 只装配", () => {
  const src = readFileSync(join(ROOT, "src/commands/index.ts"), "utf8");
  const masterIdx = src.indexOf("if (!isMaster) return null;");
  const metaIdx = src.indexOf("if (isMetaCmd)");
  assert.ok(masterIdx > 0);
  assert.ok(metaIdx > masterIdx, "/meta 必须在 isMaster 判定之后");
  assert.match(src, /cmd-meta:/);
  // /meta 的识别与回执装配在 src/commands/meta.ts（路由器只留权限闸与 outbox 发送）
  const metaSrc = readFileSync(join(ROOT, "src", "commands", "meta.ts"), "utf8");
  assert.match(metaSrc, /cmd_meta_usage/);
  assert.match(src, /extractMetaReplyItems\(/);
  assert.doesNotMatch(metaSrc, /(\bimport\s+["'][^"']*runtime\.ts["'])|(\bfrom\s+["'][^"']*runtime\.ts["'])/, "meta.ts 不得反向 import runtime.ts（会成环）");
  // inbound.ts / runtime.ts 只做懒依赖装配：/meta 分派与提取不得回流
  const inboundSrc = readFileSync(join(ROOT, "src/inbound/pipeline.ts"), "utf8");
  const runtimeSrc = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  assert.match(inboundSrc, /createCommandHandler\(\{/, "inbound.ts 必须经 createCommandHandler 装配机械命令");
  assert.equal(inboundSrc.includes("if (isMetaCmd)"), false, "/meta 分派不得回流 inbound.ts");
  assert.equal(inboundSrc.includes("extractMetaReplyItems("), false, "/meta 提取不得回流 inbound.ts");
  assert.equal(runtimeSrc.includes("if (isMetaCmd)"), false, "/meta 分派不得回流 runtime.ts");
  assert.equal(runtimeSrc.includes("extractMetaReplyItems("), false, "/meta 提取不得回流 runtime.ts");
});

test("look 看图提示按调用方分流（Review Focus #5）：主鱼 look 工具用 look_describe_chat（先标图片类型），无 override 的 describeImage 仍用 look_describe（draw / video 抽帧不受影响）", async (t) => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const chatHint = prompts.messages["look_describe_chat"];
  const plainHint = prompts.messages["look_describe"];
  assert.ok(chatHint, "look/messages.json 需定义 look_describe_chat");
  assert.match(chatHint!, /表情包\/梗图/, "look_describe_chat 需先标图片类型（含【表情包/梗图】）");
  assert.match(chatHint!, /聊天或网页截图|照片\/插画/, "look_describe_chat 需列出其它图片类型");
  assert.ok(plainHint && !plainHint.includes("表情包/梗图"), "look_describe 必须原样保留，不得混入图片类型分类");

  // 捕获视觉模型实际收到的提示文本
  const seenPrompts: string[] = [];
  const models = {
    getModel: () => ({ id: "v-1", provider: "mock" }),
    streamSimple: (_model: unknown, req: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }) => {
      for (const block of req.messages[0]!.content) if (block.type === "text" && block.text) seenPrompts.push(block.text);
      return { result: async () => ({ content: [{ type: "text", text: "【表情包/梗图】一只猫" }], stopReason: "stop" }) };
    },
  } as never;

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-look-prompt-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), makePngWithText([]));

  // ① 主鱼 look 工具（view 分支）：必须把 look_describe_chat 交给视觉模型
  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models,
    visionModel: { provider: "mock", modelId: "v-1" },
    chatKeyOf: () => "qq:group:1",
    react: () => {},
  });
  const api = {
    conversationId: "conv-look",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  } as never;
  const res = (await look.execute({ ref: "inbound/cat.png" } as never, api, { abortSignal: new AbortController().signal } as never)) as {
    output: Array<{ text: string }>;
  };
  assert.equal(res.output[0]?.text, "【表情包/梗图】一只猫");
  assert.deepEqual(seenPrompts, [chatHint], "主鱼 look 工具必须把 look_describe_chat 作为视觉提示");

  // ② 无 override 的 describeImage（draw 子代理 look / video 抽帧共用内核）：仍用 look_describe
  const result = await describeImage({ models, prompts, visionModel: { provider: "mock", modelId: "v-1" } }, "AAAA", "image/png");
  assert.deepEqual(result, { ok: true, text: "【表情包/梗图】一只猫" });
  assert.equal(seenPrompts.length, 2);
  assert.equal(seenPrompts[1], plainHint, "无 override 的 describeImage 必须沿用 look_describe");
  assert.notEqual(seenPrompts[1], chatHint, "draw / video 抽帧路径绝不能拿到 look_describe_chat");
  assert.ok(!seenPrompts[1]!.includes("表情包/梗图"), "look_describe 不得含图片类型分类");

  // ③ 显式 override 优先于一切（供后续其它调用方按场景定制）
  await describeImage({ models, prompts, visionModel: { provider: "mock", modelId: "v-1" } }, "AAAA", "image/png", undefined, "自定义提示");
  assert.equal(seenPrompts[2], "自定义提示");
});
