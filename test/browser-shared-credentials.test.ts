import test from "node:test";
import assert from "node:assert/strict";
import {
  SHARED_PROFILE_NAME,
  RESERVED_PERSONA_NAMES,
  sanitizePersonaDirName,
  normalizeDomainRule,
  domainMatches,
} from "../src/browser/ssrf.ts";
import {
  filterStorageStateByDomains,
  excludeDomainsFromStorageState,
  findMatchingDomainsInState,
} from "../browser-server/storage-merge.mjs";

test("sanitizePersonaDirName：大小写折叠拒绝保留名 _shared", () => {
  assert.equal(SHARED_PROFILE_NAME, "_shared");
  assert.equal(RESERVED_PERSONA_NAMES.has("_shared"), true);
  for (const bad of ["_shared", "_SHARED", " _Shared "]) {
    assert.throws(() => sanitizePersonaDirName(bad), /保留|非法/);
  }
  assert.equal(sanitizePersonaDirName("默认"), "默认");
});

test("normalizeDomainRule 与 domainMatches：精确域/子域边界匹配", () => {
  assert.equal(normalizeDomainRule(" .Example.COM. "), "example.com");
  assert.equal(normalizeDomainRule("sub.a-b.example.org"), "sub.a-b.example.org");
  assert.equal(domainMatches(".api.github.com", "github.com"), true);
  assert.equal(domainMatches("github.com", "github.com"), true);
  assert.equal(domainMatches("GITHUB.COM", ".github.com"), true);
  assert.equal(domainMatches("notgithub.com", "github.com"), false);
  assert.equal(domainMatches("github.com", "api.github.com"), false);
  for (const bad of ["", "   ", "https://a.com", "a.com/path", "*.a.com", "a.com:443", "a..b.com", "-a.com", "a-.com", "a.com?x=1", "a.com#top"]) {
    assert.throws(() => normalizeDomainRule(bad), `应当拒绝非法域名规则: ${JSON.stringify(bad)}`);
  }
});

test("filterStorageStateByDomains / excludeDomainsFromStorageState / findMatchingDomainsInState", () => {
  const state = {
    cookies: [
      { name: "gh_sess", value: "s1", domain: ".github.com", path: "/" },
      { name: "api_tok", value: "s2", domain: "api.github.com", path: "/v1" },
      { name: "other", value: "s3", domain: "notgithub.com", path: "/" },
      { name: "priv", value: "s4", domain: ".app.example.com", path: "/" },
      { name: "pub", value: "s5", domain: ".example.com", path: "/app" },
    ],
    origins: [
      {
        origin: "https://github.com",
        localStorage: [{ name: "k", value: "v1" }],
      },
      {
        origin: "https://notgithub.com",
        localStorage: [{ name: "k", value: "v2" }],
      },
      {
        origin: "https://app.example.com",
        localStorage: [{ name: "k", value: "v3" }],
        indexedDB: [{ name: "db1", version: 1, stores: [] }],
      },
      {
        origin: "https://www.example.com",
        localStorage: [{ name: "k", value: "v4" }],
      },
      {
        origin: "not-a-valid-origin",
        localStorage: [],
      },
    ],
  };
  const snapshot = JSON.stringify(state);

  // 1) filterStorageStateByDomains 仅留命中域名及其子域，不修改入参
  const filtered = filterStorageStateByDomains(state, ["github.com"]);
  assert.deepEqual(
    filtered.cookies.map((c: { name: string; domain: string }) => [c.name, c.domain]),
    [
      ["gh_sess", ".github.com"],
      ["api_tok", "api.github.com"],
    ],
  );
  assert.deepEqual(
    filtered.origins.map((o: { origin: string }) => o.origin),
    ["https://github.com"],
  );
  assert.equal(JSON.stringify(state), snapshot);

  // 2) excludeDomainsFromStorageState：剔除 privateDomains 命中项（含子域），保留非私有公共项原样字段
  const excluded = excludeDomainsFromStorageState(state, ["app.example.com", "notgithub.com"]);
  assert.deepEqual(
    excluded.cookies.map((c: { name: string; domain: string; path: string }) => [c.name, c.domain, c.path]),
    [
      ["gh_sess", ".github.com", "/"],
      ["api_tok", "api.github.com", "/v1"],
      ["pub", ".example.com", "/app"],
    ],
  );
  assert.deepEqual(
    excluded.origins.map((o: { origin: string }) => o.origin),
    ["https://github.com", "https://www.example.com"],
  );
  assert.equal(JSON.stringify(state), snapshot);

  // 3) findMatchingDomainsInState：revoking example.com 时跳过 privateDomains 中的 app.example.com，仅返回非私有 Cookie（保留前导点 domain）与 Origin
  const toClear = findMatchingDomainsInState(state, ["example.com"], ["app.example.com"]);
  assert.deepEqual(
    toClear.cookies.map((c: { name: string; domain: string; path: string }) => [c.name, c.domain, c.path]),
    [["pub", ".example.com", "/app"]],
  );
  assert.deepEqual(toClear.origins, ["https://www.example.com"]);
  assert.equal(JSON.stringify(state), snapshot);
});
