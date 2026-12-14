import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGifExtractArgs,
  extractGifFramesAsync,
  finalizeGifFrameAsync,
  GIF_FRAME_LONG_SIDE,
  GIF_FRAME_QSCALE,
} from "../src/media/gif-frames.ts";

test("ffmpeg 抽帧参数必须在 -i 之后显式携带输出选项 -q:v=4 与 640px 不放大缩放", () => {
  assert.equal(GIF_FRAME_LONG_SIDE, 640);
  assert.equal(GIF_FRAME_QSCALE, "4");
  const args = buildGifExtractArgs("/tmp/a.gif", [0, 5], "/tmp/out/f%03d.jpg");
  const inputIdx = args.indexOf("-i");
  const qIdx = args.indexOf("-q:v");
  assert.notEqual(inputIdx, -1);
  assert.notEqual(qIdx, -1, "缺少 -q:v 参数");
  assert.ok(qIdx > inputIdx, "-q:v 必须是位于 -i 之后的输出选项");
  assert.equal(args[qIdx + 1], GIF_FRAME_QSCALE);
  assert.equal(args.at(-1), "/tmp/out/f%03d.jpg");
  const vfIdx = args.indexOf("-vf");
  assert.notEqual(vfIdx, -1);
  assert.match(
    args[vfIdx + 1] ?? "",
    /scale='min\(640,iw\)':'min\(640,ih\)':force_original_aspect_ratio=decrease/,
  );
});

test("finalizeGifFrameAsync 直接返回抽帧结果（无 50KB 二次压缩阶梯），空文件返回 null", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-gif-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const empty = join(dir, "empty.jpg");
  writeFileSync(empty, Buffer.alloc(0));
  assert.equal(await finalizeGifFrameAsync(empty), null);

  const big = join(dir, "big.jpg");
  const raw = Buffer.alloc(120 * 1024, 0xbb);
  writeFileSync(big, raw);
  const out = await finalizeGifFrameAsync(big);
  assert.deepEqual(out, raw, "即使超过 50KB 也不应二次压图，直接返回原帧字节");
});

test("finalizeGifFrameAsync 与 extractGifFramesAsync 响应 AbortSignal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yg-gif-async-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, "frame.jpg");
  writeFileSync(file, Buffer.alloc(1024, 0xaa));

  const ac = new AbortController();
  ac.abort();
  assert.equal(await finalizeGifFrameAsync(file, ac.signal), null);
  assert.equal(await extractGifFramesAsync(join(dir, "missing.gif"), 4, { signal: ac.signal }), null);
});
