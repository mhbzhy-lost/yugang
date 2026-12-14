import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  IMAGE_SPEC,
  isInputTooLarge,
  planStaticImageScale,
  shrinkViaWorkerAsync,
  shutdownImageWorker,
} from "../src/media/image-ops.ts";
import { shrinkForModelAsync } from "../src/media/shrink-image.ts";

test("planStaticImageScale：6 类典型尺寸精确规划（≤1280 不缩放，>1280 按常规/长图预算等比缩小）", () => {
  // 1) 500x500（≤1280，不缩放、严禁放大）
  assert.deepEqual(planStaticImageScale(500, 500), {
    resize: false,
    width: 500,
    height: 500,
    scale: 1,
  });

  // 2) 1200x900（≤1280，不缩放）
  assert.deepEqual(planStaticImageScale(1200, 900), {
    resize: false,
    width: 1200,
    height: 900,
    scale: 1,
  });

  // 3) 1920x1080（常规图 L/S=1.78 ≤ 2.5，受 normalPixelBudget=1280*1280 约束）
  const p1920 = planStaticImageScale(1920, 1080);
  assert.equal(p1920.resize, true);
  assert.equal(p1920.width, 1707);
  assert.equal(p1920.height, 960);
  assert.ok(p1920.scale < 1);

  // 4) 3024x4032（常规竖图 L/S=1.33 ≤ 2.5，受 normalPixelBudget 约束）
  const p3024 = planStaticImageScale(3024, 4032);
  assert.equal(p3024.resize, true);
  assert.equal(p3024.width, 1109);
  assert.equal(p3024.height, 1478);

  // 5) 1080x5000（长图 L/S=4.63 > 2.5，受 longPixelBudget=2_600_000 约束）
  const p5000 = planStaticImageScale(1080, 5000);
  assert.equal(p5000.resize, true);
  assert.equal(p5000.width, 749);
  assert.equal(p5000.height, 3469);

  // 6) 1080x12000（超长图 L/S=11.11 > 2.5，受 longSideHardCap=4096 约束）
  const p12000 = planStaticImageScale(1080, 12000);
  assert.equal(p12000.resize, true);
  assert.equal(p12000.width, 369);
  assert.equal(p12000.height, 4096);
});

test("真实小 PNG（≤1280）：当前平台后端与 sharp worker 均原样 PNG 零重编码直通", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-img-small-png-"));
  t.after(async () => {
    await shutdownImageWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  const pngPath = join(dir, "small.png");
  const pngBytes = await sharp({
    create: { width: 800, height: 600, channels: 4, background: { r: 40, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();
  writeFileSync(pngPath, pngBytes);

  const local = await shrinkForModelAsync({ file: pngPath });
  assert.equal(local.ok, true);
  if (local.ok) {
    assert.equal(local.mimeType, "image/png");
    assert.equal(local.buffer.equals(pngBytes), true, "当前平台后端应对 ≤1280 PNG 原字节直通");
  }

  const worker = await shrinkViaWorkerAsync(pngPath);
  assert.equal(worker.ok, true);
  if (worker.ok) {
    assert.equal(worker.mimeType, "image/png");
    assert.equal(Buffer.from(worker.b64, "base64").equals(pngBytes), true, "sharp worker 应对 ≤1280 PNG 原字节直通");
  }
});

test("大图（1920×1080）与长图（1080×5000）：双后端均按 planStaticImageScale 等比缩放并输出 JPEG", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-img-resize-"));
  t.after(async () => {
    await shutdownImageWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  const cases = [
    { name: "hd.png", width: 1920, height: 1080 },
    { name: "long.png", width: 1080, height: 5000 },
  ] as const;

  for (const c of cases) {
    const file = join(dir, c.name);
    const bytes = await sharp({
      create: { width: c.width, height: c.height, channels: 3, background: { r: 240, g: 240, b: 245 } },
    })
      .png()
      .toBuffer();
    writeFileSync(file, bytes);

    const expected = planStaticImageScale(c.width, c.height);

    const local = await shrinkForModelAsync({ file });
    assert.equal(local.ok, true, `${c.name}: shrinkForModelAsync 应成功`);
    if (local.ok) {
      assert.equal(local.mimeType, "image/jpeg");
      const meta = await sharp(local.buffer).metadata();
      assert.equal(meta.width, expected.width, `${c.name}: local width`);
      assert.equal(meta.height, expected.height, `${c.name}: local height`);
    }

    const worker = await shrinkViaWorkerAsync(file);
    assert.equal(worker.ok, true, `${c.name}: shrinkViaWorkerAsync 应成功`);
    if (worker.ok) {
      assert.equal(worker.mimeType, "image/jpeg");
      const meta = await sharp(Buffer.from(worker.b64, "base64")).metadata();
      assert.ok(
        Math.abs((meta.width ?? 0) - expected.width) <= 1 && (meta.width ?? 0) <= expected.width,
        `${c.name}: worker width=${meta.width} expected=${expected.width}`,
      );
      assert.ok(
        Math.abs((meta.height ?? 0) - expected.height) <= 1 && (meta.height ?? 0) <= expected.height,
        `${c.name}: worker height=${meta.height} expected=${expected.height}`,
      );
    }
  }
});

test("超像素炸弹防护：超过 maxInputSide 或 maxInputPixels 时安全拒绝（too_large）", async (t) => {
  assert.equal(isInputTooLarge(IMAGE_SPEC.maxInputSide, 1), false);
  assert.equal(isInputTooLarge(IMAGE_SPEC.maxInputSide + 1, 1), true);
  assert.equal(isInputTooLarge(10_000, 10_000), false);
  assert.equal(isInputTooLarge(10_001, 10_000), true);

  const dir = mkdtempSync(join(tmpdir(), "yg-img-bomb-"));
  t.after(async () => {
    await shutdownImageWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  // 33000x8 纯色 PNG：压缩体积很小，但单边超过 maxInputSide=32768
  const bombPath = join(dir, "bomb.png");
  const bombBytes = await sharp({
    create: { width: IMAGE_SPEC.maxInputSide + 232, height: 8, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .png()
    .toBuffer();
  writeFileSync(bombPath, bombBytes);

  const local = await shrinkForModelAsync({ file: bombPath });
  assert.deepEqual(local, { ok: false, reason: "too_large" });

  const worker = await shrinkViaWorkerAsync(bombPath);
  assert.deepEqual(worker, { ok: false, reason: "too_large" });
});

test("look 工具复用统一静态图压缩管线（无独立 150KB/q70 分支）", () => {
  const src = readFileSync("src/tools/look/tool.ts", "utf8");
  assert.match(src, /shrinkForModelAsync\(/);
  assert.doesNotMatch(src, /150_000/);
  assert.doesNotMatch(src, /lookShrinkViaWorkerAsync/);
  assert.doesNotMatch(src, /"formatOptions",\s*"70"/);
});
