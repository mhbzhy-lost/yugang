import assert from "node:assert/strict";
import test from "node:test";
import { filterUnverifiedUrls } from "../src/worker/url-filter.ts";

test("filterUnverifiedUrls 先剥离 URL 末尾未配对闭合括号 / 标点再校验：[文档](https://…) 白名单命中时连同 `)` 完整保留", () => {
  const allowed = new Set(["https://example.com/doc", "https://en.wikipedia.org/wiki/Foo_(bar)"]);
  assert.equal(
    filterUnverifiedUrls("见 [文档](https://example.com/doc) 正文", allowed),
    "见 [文档](https://example.com/doc) 正文",
    "Markdown 链接的闭合括号不吃进 URL 原子",
  );
  assert.equal(filterUnverifiedUrls("见 https://example.com/doc.", allowed), "见 https://example.com/doc.", "末尾句号不属于 URL，原文保留");
  assert.equal(
    filterUnverifiedUrls("见 https://en.wikipedia.org/wiki/Foo_(bar) 后", allowed),
    "见 https://en.wikipedia.org/wiki/Foo_(bar) 后",
    "括号配对平衡时属于 URL 本体",
  );
  assert.equal(filterUnverifiedUrls("见 [幻觉](https://evil.example/x) 正文", allowed), "见 [幻觉]([链接已移除]) 正文", "未核验链接被中和但闭合括号保留");
  assert.equal(filterUnverifiedUrls("见 (https://evil.example/x).", allowed), "见 ([链接已移除]).", "多层尾部标点逐层剥离");
});
