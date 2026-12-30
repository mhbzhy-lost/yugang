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
  INLINE_OCR_TOTAL_MAX_CHARS,
  planInlineImages,
  planRoundImages,
  resolveInlineImageRef,
} from "../src/qq/round-images.ts";
import { withContext } from "../src/channel/debounce.ts";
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
  assert.ok(plan.messages[0]!.text.includes("已OCR转写见文末，未附原图"));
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
  const openIdx = ctx.content.indexOf("<untrusted_group_chat>");
  const closeIdx = ctx.content.indexOf("</untrusted_group_chat>");
  const ocrIdx = ctx.content.indexOf("[图内文字 inbound/pure.png");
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
