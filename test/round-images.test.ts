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
import { resolveInlineImageRef } from "../src/qq/round-images.ts";

test("resolveInlineImageRef：meme-inbox/* 待收目录的真实文件可过读盘围栏", (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-images-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), "x");
  assert.notEqual(resolveInlineImageRef("meme-inbox/a.png", mediaRoot), null, "待收目录的真实文件可过读盘围栏");
});
