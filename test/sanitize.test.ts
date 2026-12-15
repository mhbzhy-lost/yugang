import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeExternalText, sanitizeUrl } from "../src/external/sanitize.ts";

test("sanitizeUrl：正常链接允许首尾空白与 http/https 规范化", () => {
  assert.equal(sanitizeUrl("  https://www.ithome.com/1/041/862.htm  "), "https://www.ithome.com/1/041/862.htm");
  assert.equal(sanitizeUrl("http://example.com/a?x=1&y=2"), "http://example.com/a?x=1&y=2");
  assert.equal(sanitizeUrl("javascript:alert(1)"), undefined);
});

test("sanitizeUrl：拒绝中间含换行、制表符、空格、NUL 或 JS 碎片的脏链接且无跨调用正则状态泄漏", () => {
  const broken60s =
    "http://mp.weixin.qq.com/s?__biz=).concat(res && res.biz || ''));\r\n" +
    "            if (res && res.err_msg && res.err_msg.indexOf('ok') > -1) {\r\n" +
    "              var bizMap = getBizMap();\r\n" +
    "            }&mid=mmbizwap:Monitor&sn=";
  assert.equal(sanitizeUrl(broken60s), undefined);
  assert.equal(sanitizeUrl("https://example.com/a b"), undefined);
  assert.equal(sanitizeUrl("https://example.com/a\tb"), undefined);
  assert.equal(sanitizeUrl("https://example.com/a\nb"), undefined);
  // 连续 3 次调用同一含 NUL 链接，验证无 /g lastIndex 状态泄漏
  const nulUrl = "https://example.com/\u0000bad";
  assert.equal(sanitizeUrl(nulUrl), undefined);
  assert.equal(sanitizeUrl(nulUrl), undefined);
  assert.equal(sanitizeUrl(nulUrl), undefined);
});

test("sanitizeUrl：编码后超过 EXTERNAL_URL_MAX 返回 undefined", () => {
  const longQuery = "https://example.com/?q=" + "测".repeat(800);
  assert.equal(sanitizeUrl(longQuery), undefined);
});

test("sanitizeExternalText：保留基本清洗与截断行为", () => {
  assert.equal(sanitizeExternalText("  你好\n\t世界\u200B  ", { maxLen: 10 }), "你好 世界");
});
