/** fish.config.json：compact 只按 tokens 换页（旧 groupReadMessages 停用）、voiceHintProbability 语音轻推概率受控字段。 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_COMPACT_MAX_TOKENS, ENGAGE_DEFAULTS, engageSettingsOf, loadFishConfig } from "../src/fish-config.ts";

function loadWith(raw: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "yg-fish-config-compact-"));
  const path = join(dir, "fish.config.json");
  writeFileSync(path, JSON.stringify(raw));
  try {
    return loadFishConfig({ path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("缺省 compact.maxTokens = 25000，voiceHintProbability = 0.2，shortOpenerProbability = 0.2，conciseReplyProbability = 0.25", () => {
  assert.equal(DEFAULT_COMPACT_MAX_TOKENS, 25_000);
  const { config, source, problems } = loadWith({});
  assert.equal(source, "file");
  assert.deepEqual(problems, []);
  assert.equal(config.compact.maxTokens, 25_000);
  assert.equal(config.voiceHintProbability, 0.2);
  assert.equal(config.shortOpenerProbability, 0.2);
  assert.equal(config.conciseReplyProbability, 0.25);
  assert.ok(!("groupReadMessages" in config.compact), "groupReadMessages 已从受控字段移除");
});

test("compact.maxTokens / byModel 原样生效", () => {
  assert.equal(loadWith({ compact: { maxTokens: 40_000 } }).config.compact.maxTokens, 40_000);
  assert.deepEqual(loadWith({ compact: { byModel: { "zai-coding-cn/glm-5.3-flash": 30_000 } } }).config.compact.byModel, { "zai-coding-cn/glm-5.3-flash": 30_000 });
  const bad = loadWith({ compact: { maxTokens: 999 } });
  assert.equal(bad.config.compact.maxTokens, 25_000);
  assert.ok(bad.problems.some((p) => p.includes("maxTokens")));
});

test("旧 groupReadMessages 与 maxEntries / maxChars 同待遇：兼容忽略、给停用提示、不报未知字段", () => {
  const { config, problems } = loadWith({ compact: { groupReadMessages: 120, maxEntries: 200, maxChars: 50_000 } });
  assert.equal(config.compact.maxTokens, 25_000);
  assert.ok(problems.some((p) => p.includes("compact.groupReadMessages 已停用")), problems.join(";"));
  assert.ok(problems.some((p) => p.includes("compact.maxEntries 已停用")));
  assert.ok(!problems.some((p) => p.includes("不是受控字段")), `旧停用键不得按未知字段报：${problems.join(";")}`);
  // 旧值无论合法与否都不再校验（已不是受控字段）
  const weird = loadWith({ compact: { groupReadMessages: "abc" } });
  assert.ok(weird.problems.every((p) => p.includes("已停用")), weird.problems.join(";"));
});

test("voiceHintProbability：0–1 的小数原样生效（含 0 关闭、1 必触发）", () => {
  for (const ok of [0, 0.35, 1]) {
    const { config, problems } = loadWith({ voiceHintProbability: ok });
    assert.equal(config.voiceHintProbability, ok);
    assert.deepEqual(problems, []);
  }
});

test("voiceHintProbability：<0 / >1 / 非数字拦截并回落缺省 0.2", () => {
  for (const bad of [-0.1, 1.5, 2, "abc", "", true, null, {}, []]) {
    const { config, problems } = loadWith({ voiceHintProbability: bad });
    assert.equal(config.voiceHintProbability, 0.2, String(bad));
    assert.ok(problems.some((p) => p.includes("voiceHintProbability")), `${JSON.stringify(bad)}: ${problems.join(";")}`);
  }
  // 数字串兼容（与其它数值字段一致）
  assert.equal(loadWith({ voiceHintProbability: "0.5" }).config.voiceHintProbability, 0.5);
});

test("catchphraseMaxStreak：缺省 5，0–10 整数原样生效，<0 / >10 / 小数 / 非数字拦截并回落缺省", () => {
  assert.equal(loadWith({}).config.catchphraseMaxStreak, 5);
  for (const ok of [0, 1, 5, 10]) {
    const { config, problems } = loadWith({ catchphraseMaxStreak: ok });
    assert.equal(config.catchphraseMaxStreak, ok);
    assert.deepEqual(problems.filter((p) => p.includes("catchphraseMaxStreak")), []);
  }
  for (const bad of [-1, 11, 2.5, "abc", true]) {
    const { config, problems } = loadWith({ catchphraseMaxStreak: bad });
    assert.equal(config.catchphraseMaxStreak, 5, String(bad));
    assert.ok(problems.some((p) => p.includes("catchphraseMaxStreak")), `${JSON.stringify(bad)}: ${problems.join(";")}`);
  }
  assert.equal(loadWith({ catchphraseMaxStreak: "4" }).config.catchphraseMaxStreak, 4, "数字串兼容");
});

test("shortOpenerProbability：0–1 原样生效（0 关闭、1 必推），<0 / >1 / 非数字拦截并回落缺省 0.2", () => {
  for (const ok of [0, 0.5, 1]) {
    const { config, problems } = loadWith({ shortOpenerProbability: ok });
    assert.equal(config.shortOpenerProbability, ok);
    assert.deepEqual(problems.filter((p) => p.includes("shortOpenerProbability")), []);
  }
  for (const bad of [-0.1, 1.5, "abc", true]) {
    const { config, problems } = loadWith({ shortOpenerProbability: bad });
    assert.equal(config.shortOpenerProbability, 0.2, String(bad));
    assert.ok(problems.some((p) => p.includes("shortOpenerProbability")), `${JSON.stringify(bad)}: ${problems.join(";")}`);
  }
  assert.equal(loadWith({ shortOpenerProbability: "0.7" }).config.shortOpenerProbability, 0.7, "数字串兼容");
});

test("conciseReplyProbability：0–1 原样生效（0 关闭、1 必推），<0 / >1 / 非数字拦截并回落缺省 0.25", () => {
  for (const ok of [0, 0.5, 1]) {
    const { config, problems } = loadWith({ conciseReplyProbability: ok });
    assert.equal(config.conciseReplyProbability, ok);
    assert.deepEqual(problems.filter((p) => p.includes("conciseReplyProbability")), []);
  }
  for (const bad of [-0.1, 1.5, "abc", true]) {
    const { config, problems } = loadWith({ conciseReplyProbability: bad });
    assert.equal(config.conciseReplyProbability, 0.25, String(bad));
    assert.ok(problems.some((p) => p.includes("conciseReplyProbability")), `${JSON.stringify(bad)}: ${problems.join(";")}`);
  }
  assert.equal(loadWith({ conciseReplyProbability: "0.7" }).config.conciseReplyProbability, 0.7, "数字串兼容");
});

test("routerReplyHint 已退役：hint 常驻常开，受控字段与缺省一并移除，存量键只给温和告警不拒启", () => {
  assert.equal("routerReplyHint" in loadWith({}).config, false, "缺省配置不再有该键");
  for (const stale of [true, false, "true", 1, null, {}, []]) {
    const { config, source, problems } = loadWith({ routerReplyHint: stale });
    assert.equal(source, "file", "存量键不得导致拒启");
    assert.equal("routerReplyHint" in config, false, JSON.stringify(stale));
    assert.ok(
      problems.some((p) => p.includes("routerReplyHint 已随 hint 常驻常开下线")),
      `${JSON.stringify(stale)}: ${problems.join(";")}`,
    );
  }
});

test("engageSettingsOf 不受语音概率与换页字段影响", () => {
  const { config } = loadWith({ voiceHintProbability: 1 });
  assert.deepEqual(engageSettingsOf(config, "qq:group:42"), ENGAGE_DEFAULTS);
});

test("repeatEcho：缺省 true，true/false 原样生效，非布尔拦截并回落缺省", () => {
  assert.equal(loadWith({}).config.repeatEcho, true);
  for (const ok of [true, false]) {
    const { config, problems } = loadWith({ repeatEcho: ok });
    assert.equal(config.repeatEcho, ok);
    assert.deepEqual(problems.filter((p) => p.includes("repeatEcho")), []);
  }
  for (const bad of ["true", 1, null, {}, []]) {
    const { config, problems } = loadWith({ repeatEcho: bad });
    assert.equal(config.repeatEcho, true, JSON.stringify(bad));
    assert.ok(problems.some((p) => p.includes("repeatEcho")), `${JSON.stringify(bad)}: ${problems.join(";")}`);
  }
});

test("ignoredUsers：缺省 []，纯数字 QQ 号去重保留顺序，非法项告警并忽略", () => {
  assert.deepEqual(loadWith({}).config.ignoredUsers, []);
  const ok = loadWith({ ignoredUsers: ["3984152511", 1066598141, "3984152511", "bad-id"] });
  assert.deepEqual(ok.config.ignoredUsers, ["3984152511", "1066598141"]);
  assert.ok(ok.problems.some((p) => p.includes("ignoredUsers")));
  const bad = loadWith({ ignoredUsers: "3984152511" });
  assert.deepEqual(bad.config.ignoredUsers, []);
  assert.ok(bad.problems.some((p) => p.includes("ignoredUsers")));
});
