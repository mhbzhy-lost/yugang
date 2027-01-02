/**
 * 入站图片读盘围栏（resolveInlineImageRef）：真实文件可过读盘围栏——含 `meme-inbox/*` 待收目录
 * （dispatch_meme_ingest 复用同一读图管线）。词法闸 isInboundImageRef 已随 2026-12-29 死代码瘦身退役
 * （群聊旁听裁判收集附图的唯一词法闸随看图摘要缓存整链下线）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INLINE_OCR_MAX_BLOCKS,
  INLINE_OCR_SUPPLEMENT_MAX_BLOCKS,
  INLINE_OCR_TOTAL_MAX_CHARS,
  planInlineImages,
  planRoundImages,
  resolveInlineImageRef,
} from "../src/qq/round-images.ts";
import { withContext } from "../src/channel/debounce.ts";
import { renderMessageList } from "../src/qq/model-input.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";

const FAKE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const FAKE_SHRINK = () => ({ ok: true as const, buffer: FAKE_PNG, mimeType: "image/png" as const, bytes: FAKE_PNG.byteLength });

test("resolveInlineImageRef：meme-inbox/* 待收目录的真实文件可过读盘围栏", (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-images-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), "x");
  assert.notEqual(resolveInlineImageRef("meme-inbox/a.png", mediaRoot), null, "待收目录的真实文件可过读盘围栏");
});

/** 补充块「附图N里的文字：「…」」的正文（去掉预算截断标记），供码点预算断言。 */
function ocrSupplementBody(block: string): string {
  const matched = /「([\s\S]*)」/.exec(block);
  return (matched?.[1] ?? "").replace(/…（已截断）$/, "");
}

test("planRoundImages + withContext：高置信纯文本图免 base64、不占 numbers、围栏内落位且兼容 sameSent", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "pure.png"), FAKE_PNG);
  writeFileSync(join(mediaRoot, "inbound", "mixed.png"), FAKE_PNG);
  const messages = loadDefaultMessages();

  const plan = await planRoundImages(
    { images: [] },
    [
      {
        messageId: 1,
        userId: "1001",
        nickname: "甲",
        text: "[图片 inbound/pure.png] [图片 inbound/mixed.png]",
        at: 1_700_000_000_000,
        mentionsBot: true,
        replyIds: [],
      },
    ],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    undefined,
    undefined,
    async (real) => (real.endsWith("pure.png") ? { caption: "旧图" } : undefined),
    async (real) => {
      if (real.endsWith("pure.png")) {
        return {
          pureText: true,
          inlineText: "第一行文字\n第二行文字",
          truncated: false,
          cleanedCharCount: 100,
          lineCount: 6,
          meanConfidence: 0.92,
        };
      }
      return {
        pureText: false,
        inlineText: "配图少字",
        truncated: false,
        cleanedCharCount: 4,
        lineCount: 1,
        meanConfidence: 0.6,
      };
    },
  );

  assert.equal(plan.blocks.length, 1, "pure.png 免 base64，mixed.png 保留 base64");
  assert.equal(plan.numbers.has("inbound/pure.png"), false);
  assert.equal(plan.numbers.get("inbound/mixed.png"), 1);
  assert.ok(plan.verifiedRefs.includes("inbound/pure.png"));
  assert.equal(plan.ocrAttachments.length, 1);
  assert.ok(
    plan.messages[0]!.text.includes("（发了一张图片，未附原图，如需看画面可调 look 查看 inbound/pure.png"),
    `纯文本图应渲染未附原图描述：${plan.messages[0]!.text}`,
  );
  assert.ok(plan.messages[0]!.text.includes("与你刚才发的同图：「旧图」"));

  const ctx = withContext(
    {
      chatKey: "qq:group:1",
      messageId: 1,
      userId: "1001",
      nickname: "甲",
      text: plan.messages[0]!.text,
      mentionsBot: true,
      replyIds: [],
      at: 1_700_000_000_000,
    },
    [],
    plan.messages,
    {
      master: { qq: "9999" },
      messages,
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      sameSentByRef: plan.sameSentByRef,
      ocrTexts: plan.ocrTexts,
      ocrAttachments: plan.ocrAttachments,
    },
  );
  const fenceLines = ctx.content.split("\n");
  const openIdx = fenceLines.indexOf("---");
  const closeIdx = fenceLines.lastIndexOf("---");
  const ocrIdx = fenceLines.findIndex((l) => l.startsWith("未附原图 inbound/pure.png 里的文字："));
  assert.ok(openIdx >= 0 && closeIdx > openIdx);
  assert.ok(ocrIdx > openIdx && ocrIdx < closeIdx, "OCR 附件块必须严格位于围栏内部");
});

test("planInlineImages：纯文本 OCR 图不占 maxImages 视觉名额，总码点严格 <= 6000，失败 fail-open", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-budget-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const ocrRefs = Array.from({ length: 4 }, (_, i) => `inbound/ocr-${i}.png`);
  const picRefs = Array.from({ length: 2 }, (_, i) => `inbound/pic-${i}.png`);
  for (const ref of [...ocrRefs, ...picRefs]) writeFileSync(join(mediaRoot, ref), FAKE_PNG);
  const messages = loadDefaultMessages();

  assert.equal(INLINE_OCR_MAX_BLOCKS, 4);
  assert.equal(INLINE_OCR_TOTAL_MAX_CHARS, 6000);

  const plan = await planInlineImages(
    [...ocrRefs, ...picRefs],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    {
      maxImages: 2,
      lookupOcr: async (real) => {
        if (real.includes("/ocr-")) {
          return {
            pureText: true,
            inlineText: "字".repeat(2500),
            truncated: false,
            cleanedCharCount: 2500,
            lineCount: 10,
            meanConfidence: 0.95,
          };
        }
        throw new Error("ocr fail-open");
      },
    },
  );

  assert.equal(plan.blocks.length, 2, "2 张普通图不被 4 张纯文本图挤掉");
  assert.equal(plan.numbers.get("inbound/pic-0.png"), 1);
  assert.equal(plan.numbers.get("inbound/pic-1.png"), 2);
  let totalOcrChars = 0;
  for (const entry of plan.ocrTexts.values()) totalOcrChars += [...entry.text].length;
  assert.ok(totalOcrChars <= INLINE_OCR_TOTAL_MAX_CHARS, `expected <= ${INLINE_OCR_TOTAL_MAX_CHARS}, got ${totalOcrChars}`);
});

test("planInlineImages：超 OCR 块数或码点预算的纯文本图在有视觉余量时回退 base64，不静默丢失", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-overflow-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const refs = Array.from({ length: 5 }, (_, i) => `inbound/p-${i}.png`);
  for (const ref of refs) writeFileSync(join(mediaRoot, ref), FAKE_PNG);
  const messages = loadDefaultMessages();

  // 1) 超 INLINE_OCR_MAX_BLOCKS (4) 时，第 5 张纯文本图回退 base64
  const blockOverflow = await planInlineImages(
    refs,
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    {
      maxImages: 4,
      lookupOcr: async () => ({
        pureText: true,
        inlineText: "短".repeat(120),
        truncated: false,
        cleanedCharCount: 120,
        lineCount: 6,
        meanConfidence: 0.95,
      }),
    },
  );
  assert.equal(blockOverflow.ocrTexts.size, 4);
  assert.equal(blockOverflow.blocks.length, 1, "第 5 张超块数预算的纯文本图应回退 base64");
  assert.equal(blockOverflow.numbers.get("inbound/p-4.png"), 1);

  // 2) 超 INLINE_OCR_TOTAL_MAX_CHARS (6000) 时，后续纯文本图同样回退 base64
  const charOverflow = await planInlineImages(
    refs.slice(0, 4),
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    {
      maxImages: 4,
      lookupOcr: async () => ({
        pureText: true,
        inlineText: "长".repeat(2500),
        truncated: false,
        cleanedCharCount: 2500,
        lineCount: 10,
        meanConfidence: 0.95,
      }),
    },
  );
  assert.equal(charOverflow.ocrTexts.size, 3, "前 3 张占满 6000 码点 OCR 预算");
  assert.equal(charOverflow.blocks.length, 1, "第 4 张预算耗尽后回退 base64 不应静默丢失");
  assert.equal(charOverflow.numbers.get("inbound/p-3.png"), 1);
});
test("planInlineImages：混合图进 blocks/numbers、绝不进 ocrTexts，ocrAttachments 落 #1 辅助OCR块", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-mixed-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "mixed.png"), FAKE_PNG);
  const messages = loadDefaultMessages();

  assert.equal(INLINE_OCR_SUPPLEMENT_MAX_BLOCKS, 4);

  const plan = await planInlineImages(
    ["inbound/mixed.png"],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    {
      lookupOcr: async () => ({
        pureText: false,
        inlineText: "配图少字",
        truncated: false,
        cleanedCharCount: 178,
        lineCount: 6,
        meanConfidence: 0.57,
        supplementText: "角落小字一\n角落小字二",
        supplementTruncated: false,
      }),
    },
  );

  assert.equal(plan.blocks.length, 1, "混合图仍走 base64 内联");
  assert.equal(plan.numbers.get("inbound/mixed.png"), 1);
  assert.equal(plan.ocrTexts.size, 0, "混合图绝不进 ocrTexts");
  assert.equal(plan.ocrAttachments.length, 1);
  assert.ok(
    plan.ocrAttachments[0]!.startsWith("附图1里的文字："),
    `实际: ${plan.ocrAttachments[0]!.slice(0, 40)}`,
  );
  assert.ok(plan.ocrAttachments[0]!.includes("角落小字一"));
  assert.equal(plan.ocrAttachments[0]!.includes("已截断"), false);
});

test("planInlineImages：shrink 失败或 maxImages 溢出的混合图不编号、不留悬空补充块", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-dangling-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  for (const ref of ["inbound/a.png", "inbound/b.png"]) writeFileSync(join(mediaRoot, ref), FAKE_PNG);
  const messages = loadDefaultMessages();
  const mixedOcr = async () => ({
    pureText: false,
    inlineText: "配图少字",
    truncated: false,
    cleanedCharCount: 178,
    lineCount: 6,
    meanConfidence: 0.57,
    supplementText: "角落小字",
    supplementTruncated: false,
  });

  const failed = await planInlineImages(
    ["inbound/a.png"],
    mediaRoot,
    true,
    messages,
    () => ({ ok: false as const, reason: "boom" }),
    undefined,
    { lookupOcr: mixedOcr },
  );
  assert.equal(failed.blocks.length, 0);
  assert.equal(failed.numbers.size, 0, "shrink 失败不编号");
  assert.equal(failed.ocrAttachments.length, 0, "shrink 失败不留悬空 #n 补充块");

  const overflow = await planInlineImages(
    ["inbound/a.png", "inbound/b.png"],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    { maxImages: 1, lookupOcr: mixedOcr },
  );
  assert.equal(overflow.numbers.size, 1, "maxImages 溢出只有第一张编号");
  assert.equal(overflow.ocrAttachments.length, 1, "未编号的混合图不留补充块");
  assert.ok(overflow.ocrAttachments[0]!.startsWith("附图1里的文字："));
  assert.equal(overflow.ocrAttachments.some((b) => b.includes("附图2")), false);
});

test("planInlineImages：纯文本图先占 6000 码点预算，补充块受剩余预算与 4 块上限约束，GIF 不走 OCR", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-supp-budget-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const pureRef = "inbound/pure.png";
  const mixedRefs = Array.from({ length: 5 }, (_, i) => `inbound/m-${i}.png`);
  const gifRef = "inbound/anim.gif";
  for (const ref of [pureRef, ...mixedRefs, gifRef]) writeFileSync(join(mediaRoot, ref), FAKE_PNG);
  const messages = loadDefaultMessages();

  let gifOcrCalls = 0;
  const plan = await planInlineImages(
    [pureRef, ...mixedRefs, gifRef],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    () => ({ frames: ["ZmFrZQ=="], count: 1, total: 1 }),
    {
      lookupOcr: async (real) => {
        if (real.endsWith(".gif")) gifOcrCalls += 1;
        if (real.endsWith("pure.png")) {
          return {
            pureText: true,
            inlineText: "字".repeat(3000),
            truncated: false,
            cleanedCharCount: 3000,
            lineCount: 10,
            meanConfidence: 0.95,
          };
        }
        return {
          pureText: false,
          inlineText: "配图少字",
          truncated: false,
          cleanedCharCount: 178,
          lineCount: 6,
          meanConfidence: 0.57,
          supplementText: "辅".repeat(500),
          supplementTruncated: false,
        };
      },
    },
  );

  assert.equal(gifOcrCalls, 0, "GIF 不走 OCR");
  assert.equal(plan.ocrTexts.size, 1);
  assert.equal(plan.numbers.size, 6, "5 张混合图 + 1 张 GIF 全部编号");
  const supplements = plan.ocrAttachments.filter((b) => b.startsWith("附图"));
  assert.equal(supplements.length, INLINE_OCR_SUPPLEMENT_MAX_BLOCKS, "补充块硬上限 4");
  let supplementChars = 0;
  for (const block of supplements) supplementChars += [...ocrSupplementBody(block)].length;
  assert.ok(supplementChars <= 3000, `剩余预算 3000，实际 ${supplementChars}`);

  // 剩余预算不足时按码点截断并打截断标记
  const tight = await planInlineImages(
    [pureRef, "inbound/m-0.png"],
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    {
      lookupOcr: async (real) =>
        real.endsWith("pure.png")
          ? {
              pureText: true,
              inlineText: "字".repeat(5900),
              truncated: false,
              cleanedCharCount: 5900,
              lineCount: 10,
              meanConfidence: 0.95,
            }
          : {
              pureText: false,
              inlineText: "配图少字",
              truncated: false,
              cleanedCharCount: 178,
              lineCount: 6,
              meanConfidence: 0.57,
              supplementText: "辅".repeat(500),
              supplementTruncated: false,
            },
    },
  );
  const tightSupplement = tight.ocrAttachments.find((b) => b.startsWith("附图"));
  assert.ok(tightSupplement, "剩余预算 > 0 时仍应给补充块");
  assert.equal([...ocrSupplementBody(tightSupplement!)].length, 100, "按剩余 100 码点截断");
  assert.ok(tightSupplement!.includes("已截断"), "预算截断必须打标记");
});

test("planRoundImages + withContext / renderMessageList：mixed + sameSent + quoted/forward 端到端拼装", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-ocr-e2e-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  const mixedRef = "inbound/mixed.png";
  const quotedRef = "inbound/quoted.png";
  const fwdRef = "inbound/fwd.png";
  for (const ref of [mixedRef, quotedRef, fwdRef]) writeFileSync(join(mediaRoot, ref), FAKE_PNG);
  const messages = loadDefaultMessages();

  const burst = [
    {
      messageId: 1,
      userId: "1001",
      nickname: "甲",
      text: `看这个 [图片 ${mixedRef}] 再看一次 [图片 ${mixedRef}]`,
      at: 1_700_000_000_000,
      mentionsBot: true,
      replyIds: [],
      quoted: { id: "9", nickname: "乙", userId: "1002", text: "引用原文", images: [quotedRef] },
      forward: {
        id: "f1",
        total: 1,
        truncated: false,
        children: [{ position: 1, messageId: 5, userId: "1003", nickname: "丙", text: "[图片#1]", images: [fwdRef] }],
      },
    },
  ];

  const mixedOcr = async (real: string) => ({
    pureText: false,
    inlineText: "配图少字",
    truncated: false,
    cleanedCharCount: 178,
    lineCount: 6,
    meanConfidence: 0.57,
    supplementText: `辅助文字-${real.split("/").pop()}`,
    supplementTruncated: false,
  });

  const plan = await planRoundImages(
    { images: [] },
    burst,
    mediaRoot,
    true,
    messages,
    FAKE_SHRINK,
    undefined,
    undefined,
    undefined,
    async (real) => (real.endsWith("mixed.png") ? { caption: "旧图" } : undefined),
    mixedOcr,
  );

  assert.equal(plan.numbers.get(mixedRef), 1);
  assert.equal(plan.numbers.get(quotedRef), 2);
  assert.equal(plan.numbers.get(fwdRef), 3);
  assert.equal(plan.ocrTexts.size, 0, "混合图绝不进 ocrTexts");
  assert.equal(plan.ocrAttachments.length, 3, "同 ref 去重：mixed 只出一块");
  assert.ok(plan.ocrAttachments[0]!.startsWith("附图1里的文字："));
  assert.ok(plan.ocrAttachments[1]!.startsWith("附图2里的文字："));
  assert.ok(plan.ocrAttachments[2]!.startsWith("附图3里的文字："));
  const mixedTag = "（图片1，见末尾附图，与你刚才发的同图：「旧图」）";
  assert.ok(plan.messages[0]!.text.includes(mixedTag));
  assert.equal(plan.messages[0]!.text.split(mixedTag).length - 1, 2, "行内两处同 ref 都换成同一编号标签");

  const ctx = withContext(
    {
      chatKey: "qq:group:1",
      messageId: 1,
      userId: "1001",
      nickname: "甲",
      text: plan.messages[0]!.text,
      mentionsBot: true,
      replyIds: [],
      at: 1_700_000_000_000,
    },
    [],
    plan.messages,
    {
      master: { qq: "9999" },
      messages,
      imageNumbers: plan.numbers,
      gifFrames: plan.gifFrames,
      sameSentByRef: plan.sameSentByRef,
      ocrTexts: plan.ocrTexts,
      ocrAttachments: plan.ocrAttachments,
    },
  );
  const openIdx = ctx.content.indexOf("---");
  const closeIdx = ctx.content.lastIndexOf("---");
  assert.ok(openIdx >= 0 && closeIdx > openIdx);
  const idx1 = ctx.content.indexOf("附图1里的文字：");
  const idx2 = ctx.content.indexOf("附图2里的文字：");
  const idx3 = ctx.content.indexOf("附图3里的文字：");
  assert.ok(idx1 > openIdx && idx1 < closeIdx, "补充块必须严格位于围栏内部");
  assert.ok(idx1 < idx2 && idx2 < idx3, "补充块按编号顺序排列");
  assert.ok(idx3 < closeIdx);
  assert.ok(ctx.content.includes("辅助文字-mixed.png"));
  assert.ok(ctx.content.includes("辅助文字-quoted.png"));
  assert.ok(ctx.content.includes("辅助文字-fwd.png"));

  const list = renderMessageList(
    [{ userId: "1001", nickname: "甲", text: "x", mentionsBot: true, replyIds: [], master: false, watched: false }],
    messages,
    "group",
    { trailingAttachments: plan.ocrAttachments },
  );
  assert.ok(list.indexOf("附图1里的文字：") > list.indexOf("---"));
  assert.ok(list.indexOf("附图1里的文字：") < list.lastIndexOf("---"));

  // shrink 失败：未编号的图不留悬空补充块
  const failed = await planRoundImages(
    { images: [] },
    burst,
    mediaRoot,
    true,
    messages,
    () => ({ ok: false as const, reason: "boom" }),
    undefined,
    undefined,
    undefined,
    undefined,
    mixedOcr,
  );
  assert.equal(failed.numbers.size, 0);
  assert.equal(failed.ocrAttachments.length, 0, "shrink 失败端到端不留悬空 #n");
});
