import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import {
  computeImageFingerprint,
  computeImageFingerprintCached,
  hammingDistance64,
  isSameImage,
} from "../src/media/image-fingerprint.ts";
import { hasRecentSentImages, matchRecentSentImage, recordSentImage } from "../src/egress/ledger.ts";
import { gifTagOf, imageTagOf, plainImageTagOf } from "../src/channel/model-input.ts";
import { hasCommentaryText } from "../src/qq/round-input.ts";
import { planRoundImages } from "../src/qq/round-images.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";

async function makePatternPng(opts: { rgba?: boolean; seed: number }): Promise<Buffer> {
  const width = 128;
  const height = 128;
  const channels = opts.rgba ? 4 : 3;
  const data = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      const nx = x / width;
      const ny = y / height;
      const lum =
        opts.seed === 1
          ? Math.floor(40 + 180 * nx + 35 * Math.sin(ny * Math.PI * 2))
          : Math.floor(220 - 170 * ny - 40 * Math.cos(nx * Math.PI * 2));
      const val = Math.max(0, Math.min(255, lum));
      const r = opts.seed === 1 ? val : 255 - val;
      const g = opts.seed === 1 ? Math.floor(val * 0.7) : val;
      const b = opts.seed === 1 ? 255 - val : Math.floor(val * 0.4);
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      if (opts.rgba) {
        const edge = x < 16 || x >= width - 16 || y < 16 || y >= height - 16;
        data[idx + 3] = edge ? 0 : 255;
      }
    }
  }
  return sharp(data, { raw: { width, height, channels } }).png().toBuffer();
}

async function makeSolidPng(color: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width: 32, height: 32, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

describe("image-fingerprint", () => {
  it("matches identical PNG buffers via sha256", async () => {
    const png = await makePatternPng({ seed: 1 });
    const fp1 = await computeImageFingerprint(png);
    const fp2 = await computeImageFingerprint(Buffer.from(png));
    assert.ok(fp1 && fp2);
    assert.equal(fp1.sha256, fp2.sha256);
    assert.ok(fp1.dhash && /^[0-9a-f]{16}$/i.test(fp1.dhash));
    assert.equal(isSameImage(fp1, fp2), true);
  });

  it("matches RGBA transparent PNG converted to lossy scaled JPEG via dHash", async () => {
    const png = await makePatternPng({ rgba: true, seed: 1 });
    // 平台通常将透明 PNG 压成白底 JPEG 并缩放
    const jpeg = await sharp(png)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .resize(51, 51)
      .jpeg({ quality: 60 })
      .toBuffer();

    const fpPng = await computeImageFingerprint(png);
    const fpJpeg = await computeImageFingerprint(jpeg);
    assert.ok(fpPng && fpJpeg);
    assert.notEqual(fpPng.sha256, fpJpeg.sha256);
    assert.ok(fpPng.dhash && fpJpeg.dhash);
    assert.ok(
      hammingDistance64(fpPng.dhash, fpJpeg.dhash) <= 5,
      `expected hamming <= 5, got ${hammingDistance64(fpPng.dhash, fpJpeg.dhash)}`,
    );
    assert.equal(isSameImage(fpPng, fpJpeg), true);
  });

  it("rejects clearly different patterns", async () => {
    const a = await makePatternPng({ seed: 1 });
    const b = await makePatternPng({ seed: 2 });
    const fpA = await computeImageFingerprint(a);
    const fpB = await computeImageFingerprint(b);
    assert.ok(fpA && fpB);
    assert.equal(isSameImage(fpA, fpB), false);
  });

  it("skips dHash on solid color images and avoids false matches", async () => {
    const black = await makeSolidPng({ r: 0, g: 0, b: 0 });
    const white = await makeSolidPng({ r: 255, g: 255, b: 255 });
    const fpBlack = await computeImageFingerprint(black);
    const fpWhite = await computeImageFingerprint(white);
    assert.ok(fpBlack && fpWhite);
    assert.equal(fpBlack.dhash, undefined);
    assert.equal(fpWhite.dhash, undefined);
    assert.equal(isSameImage(fpBlack, fpWhite), false);
    assert.equal(isSameImage(fpBlack, fpBlack), true);
  });

  it("handles corrupted bytes and invalid hex gracefully", async () => {
    const bad = await computeImageFingerprint(Buffer.from("not an image"));
    assert.equal(bad, undefined);
    assert.equal(hammingDistance64("", "0000000000000000"), 64);
    assert.equal(hammingDistance64("zzzz", "0000000000000000"), 64);
    assert.equal(hammingDistance64("0000000000000000", "000000000000000f"), 4);
    assert.equal(isSameImage(undefined, undefined), false);
  });

  it("caches file fingerprints by path, mtime, and size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yugang-fp-"));
    try {
      const file = join(dir, "img.png");
      const png1 = await makePatternPng({ seed: 1 });
      writeFileSync(file, png1);
      const fp1 = await computeImageFingerprintCached(file);
      const fp1b = await computeImageFingerprintCached(file);
      assert.ok(fp1 && fp1b);
      assert.equal(fp1.sha256, fp1b.sha256);

      const png2 = await makePatternPng({ seed: 2 });
      writeFileSync(file, png2);
      const fp2 = await computeImageFingerprintCached(file);
      assert.ok(fp2);
      assert.notEqual(fp1.sha256, fp2.sha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ledger recentSentImages", () => {
  it("normalizes numeric and string conversationId, isolates groups, expires, and caps at 20", async () => {
    const convA = 9001001;
    const convB = "9001002";
    const now = 1_700_000_000_000;
    const fp1 = await computeImageFingerprint(await makePatternPng({ seed: 1 }));
    const fp2 = await computeImageFingerprint(await makePatternPng({ seed: 2 }));
    assert.ok(fp1 && fp2);

    recordSentImage(convA, {
      file: "memes/a.png",
      caption: "熊猫头捂脸",
      fingerprint: fp1,
      at: now,
      source: "meme",
    });

    // 数字 / 字符串归一命中
    const hit = matchRecentSentImage(String(convA), fp1, now + 5_000);
    assert.equal(hit?.file, "memes/a.png");
    assert.equal(hit?.caption, "熊猫头捂脸");

    // 跨群隔离
    assert.equal(hasRecentSentImages(convA, now + 5_000), true);
    assert.equal(hasRecentSentImages(convB, now + 5_000), false);
    assert.equal(hasRecentSentImages(convA, now + 60 * 60_000 + 1), false);
    assert.equal(matchRecentSentImage(convB, fp1, now + 5_000), undefined);

    // 超 60 分钟窗口失效
    assert.equal(matchRecentSentImage(convA, fp1, now + 60 * 60_000 + 1), undefined);

    // 超 20 条淘汰最旧项
    const convC = "9001003";
    recordSentImage(convC, {
      file: "memes/old.png",
      fingerprint: fp1,
      at: now,
      source: "meme",
    });
    for (let i = 0; i < 20; i++) {
      recordSentImage(convC, {
        file: `memes/new-${i}.png`,
        fingerprint: fp2,
        at: now + i + 1,
        source: "media",
      });
    }
    assert.equal(matchRecentSentImage(convC, fp1, now + 100), undefined);
    assert.equal(matchRecentSentImage(convC, fp2, now + 100)?.file, "memes/new-19.png");
  });
});

describe("same-as-sent tags and round-images", () => {
  it("renders same-as-sent tags with fullwidth brackets and clean commentary stripping", () => {
    const messages = loadPrompts(PROMPT_ROOT).messages;

    assert.equal(imageTagOf(1, "inbound/a.png", messages), "[图片#1 inbound/a.png]");
    assert.equal(gifTagOf(2, "inbound/b.gif", 4, messages), "[图片#2 inbound/b.gif ·动图4帧]");
    assert.equal(plainImageTagOf("inbound/c.png", messages), "[图片 inbound/c.png]");

    const tagged = imageTagOf(1, "inbound/a.png", messages, { caption: "熊猫头[无语]捂脸" });
    assert.equal(tagged, "[图片#1 inbound/a.png ·与你刚才发的同图：「熊猫头［无语］捂脸」]");
    assert.equal(hasCommentaryText(tagged), false);

    const gifTagged = gifTagOf(2, "inbound/b.gif", 4, messages, { caption: "狗头[笑哭]" });
    assert.equal(gifTagged, "[图片#2 inbound/b.gif ·动图4帧 ·与你刚才发的同图：「狗头［笑哭］」]");
    assert.equal(hasCommentaryText(gifTagged), false);

    const plainTagged = plainImageTagOf("inbound/c.png", messages, { caption: "黑猫[盯]" });
    assert.equal(plainTagged, "[图片 inbound/c.png ·与你刚才发的同图：「黑猫［盯］」]");
    assert.equal(hasCommentaryText(plainTagged), false);

    assert.equal(imageTagOf(1, "inbound/a.png", messages, {}), "[图片#1 inbound/a.png ·与你刚才发的同图]");
    assert.equal(gifTagOf(2, "inbound/b.gif", 4, messages, {}), "[图片#2 inbound/b.gif ·动图4帧 ·与你刚才发的同图]");
    assert.equal(plainImageTagOf("inbound/c.png", messages, {}), "[图片 inbound/c.png ·与你刚才发的同图]");
  });

  it("annotates matching inbound images in both inline and non-inline planRoundImages modes", async () => {
    const messages = loadPrompts(PROMPT_ROOT).messages;
    const dir = mkdtempSync(join(tmpdir(), "yugang-same-sent-"));
    try {
      const inboundDir = join(dir, "inbound");
      await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 30, b: 40 } },
      })
        .png()
        .toFile(join(dir, "dummy.png"));
      const { mkdirSync } = await import("node:fs");
      mkdirSync(inboundDir, { recursive: true });
      const png = await makePatternPng({ rgba: true, seed: 1 });
      const imgPath = join(inboundDir, "repeat.png");
      writeFileSync(imgPath, png);

      const fp = await computeImageFingerprint(png);
      assert.ok(fp);
      const convId = "9002001";
      recordSentImage(convId, {
        file: "memes/repeat.png",
        caption: "震惊[猫猫]",
        fingerprint: fp,
        at: Date.now(),
        source: "meme",
      });

      const matchSameSent = async (realPath: string) => {
        const hit = matchRecentSentImage(convId, await computeImageFingerprintCached(realPath));
        return hit ? { ...(hit.caption ? { caption: hit.caption } : {}) } : undefined;
      };

      const burst = [
        {
          userId: 123,
          nickname: "群友",
          text: "[图片 inbound/repeat.png]",
          at: Date.now(),
          mentionsBot: false,
          replyIds: [],
        },
      ];

      const inlinePlan = await planRoundImages(
        { images: [{ ref: "inbound/repeat.png", path: imgPath }] } as never,
        burst,
        dir,
        true,
        messages,
        undefined,
        undefined,
        undefined,
        undefined,
        matchSameSent,
      );
      assert.ok(inlinePlan.messages[0]!.text.includes("·与你刚才发的同图：「震惊［猫猫］」"));

      const plainPlan = await planRoundImages(
        { images: [{ ref: "inbound/repeat.png", path: imgPath }] } as never,
        burst,
        dir,
        false,
        messages,
        undefined,
        undefined,
        undefined,
        undefined,
        matchSameSent,
      );
      assert.ok(plainPlan.messages[0]!.text.includes("·与你刚才发的同图：「震惊［猫猫］」"));
      assert.equal(plainPlan.sameSentByRef.get("inbound/repeat.png")?.caption, "震惊[猫猫]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
