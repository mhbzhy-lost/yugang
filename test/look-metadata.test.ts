import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  const textOk = formatPngMetadata(pngOk, "inbound/a.png", "EMPTY", "INVALID");
  assert.equal(textOk, "正向 Prompt：\n1girl, solo, silver hair\n\n负向 Prompt：\nlowres, bad hands");
  assert.doesNotMatch(textOk, /Steps:|secret\.safetensors/);

  const pngPosOnly = makePngWithText([
    { keyword: "parameters", text: "1girl, solo, blue dress\nSteps: 20" },
  ]);
  assert.equal(formatPngMetadata(pngPosOnly, "inbound/p.png", "EMPTY", "INVALID"), "正向 Prompt：\n1girl, solo, blue dress");

  const pngWorkflowOnly = makePngWithText([{ keyword: "workflow", text: '{"nodes":[]}' }]);
  const textEmpty = formatPngMetadata(pngWorkflowOnly, "inbound/b.png", "EMPTY", "INVALID");
  assert.match(textEmpty, /^EMPTY/);

  const notPng = Buffer.from("not a png");
  const textInvalid = formatPngMetadata(notPng, "inbound/c.jpg", "EMPTY", "INVALID");
  assert.match(textInvalid, /^INVALID/);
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
  const out = formatPngMetadata(png, "inbound/big.png", "EMPTY", "INVALID");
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
