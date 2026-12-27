import assert from "node:assert/strict";
import test from "node:test";
import { EH_DISPATCH_TASK_MAX, canonicalEhUrl, isEhDomainUrl } from "../src/subagents/eh/url.ts";

test("isEhDomainUrl 只看域名不看路径，后缀伪造与非字符串拒绝", () => {
  assert.equal(isEhDomainUrl("https://e-hentai.org/g/1/abc/"), true);
  assert.equal(isEhDomainUrl("https://exhentai.org/tag/foo"), true, "任何 EH 站点路径都算");
  assert.equal(isEhDomainUrl(" [https://e-hentai.org/uploader/x] "), true, "方括号与空白先剥掉");
  assert.equal(isEhDomainUrl("https://e-hentai.org.evil.example/g/1/abc/"), false, "后缀伪造");
  assert.equal(isEhDomainUrl("https://example.com/e-hentai.org"), false);
  assert.equal(isEhDomainUrl(42), false);
  assert.equal(isEhDomainUrl(""), false);
});

test("canonicalEhUrl 只认画廊与阅读页并返回规范链接", () => {
  assert.equal(canonicalEhUrl("https://e-hentai.org/g/1234/abcdef0123/"), "https://e-hentai.org/g/1234/abcdef0123/");
  assert.equal(canonicalEhUrl("[https://exhentai.org/s/0123abcdef/1234-2]"), "https://exhentai.org/s/0123abcdef/1234-2");
  assert.equal(canonicalEhUrl("https://e-hentai.org/tag/foo"), undefined);
  assert.equal(canonicalEhUrl("https://example.com/g/1234/abcdef0123/"), undefined);
  assert.equal(canonicalEhUrl(null), undefined);
  assert.equal(typeof EH_DISPATCH_TASK_MAX, "number");
  assert.ok(EH_DISPATCH_TASK_MAX > 0);
});
