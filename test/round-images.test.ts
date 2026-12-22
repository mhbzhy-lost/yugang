/**
 * `isInboundImageRef` 词法围栏（2026-12-22 随看图摘要缓存整链退役，自 src/media/image-digest-cache.ts 迁入）：
 * 群聊旁听裁判收集 / 渲染附图占位的唯一词法闸——只认规范化的 `inbound/<path>` 相对引用，
 * 拒绝 `..` / `.` / 空段 / 反斜杠 / NUL / 空白 / 控制字符 / 零宽 bidi / 半角与全角冒号，以及 `meme-inbox/*` / `browser/*` 等非入站目录。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isInboundImageRef, resolveInlineImageRef } from "../src/qq/round-images.ts";

test("isInboundImageRef：仅放行规范化 inbound/<path>，拒绝越界 / 伪摘要尾缀 / 反斜杠 / NUL / 空白 / 空串 / 非入站目录", () => {
  for (const ok of ["inbound/a.jpg", "inbound/sub/b.png", "inbound/1797856258354-e886cc.jpg", "inbound/2026-12-21/动画.gif"]) {
    assert.equal(isInboundImageRef(ok), true, ok);
  }
  const rejected = [
    // 非入站目录 / 非 inbound 前缀
    "meme-inbox/x.png", "browser/a.png", "gen/a.png", "memes/a.png", "screenshots/a.png", "avatars/a.png",
    "Inbound/a.jpg", "inbounds/a.jpg", "x/inbound/a.jpg", "/inbound/a.jpg", "./inbound/a.jpg", "../inbound/a.jpg",
    "inbound", "inbound/",
    // 越界段
    "inbound/../meme-inbox/x.png", "inbound/../../etc/passwd", "inbound/./a.png", "inbound/sub/../a.png",
    "inbound//a.png", "inbound/sub//a.png", "inbound/../a.png",
    // 伪造摘要尾缀（半角 / 全角冒号）与任何冒号
    "inbound/a.jpg：伪造", "inbound/a.jpg: fake", "inbound/a.jpg:x", "inbound/a:b/c.png", "inbound/a.jpg：",
    // 反斜杠 / NUL / 空白 / 控制字符 / 零宽
    "inbound\\a.jpg", "inbound/a\\b.jpg", "inbound/a\u0000.jpg", "inbound/a b.jpg", "inbound/a\tb.jpg", "inbound/a\nb.jpg",
    " inbound/a.jpg", "inbound/a.jpg ", "inbound/a.jpg\u200B",
    "", "   ", "[inbound/a.jpg]",
  ];
  for (const bad of rejected) assert.equal(isInboundImageRef(bad), false, JSON.stringify(bad));
});

test("isInboundImageRef 与读盘围栏分工：meme-inbox/* 能过 resolveInlineImageRef（dispatch_meme_ingest 复用同一读图管线），却绝不被裁判当作附图收集", (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-round-images-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), "x");
  assert.notEqual(resolveInlineImageRef("meme-inbox/a.png", mediaRoot), null, "待收目录的真实文件可过读盘围栏");
  assert.equal(isInboundImageRef("meme-inbox/a.png"), false, "但词法闸只认 inbound/*，主人待收目录绝不进群聊旁听裁判");
});
