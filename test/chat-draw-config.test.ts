import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_DRAW_DEFAULTS,
  isChatDrawEnabled,
  isChatDrawGroupAllowed,
  loadFishConfig,
  setChatDrawEnabledInConfig,
  toggleChatDrawInConfig,
} from "../src/fish-config.ts";

function withTmpDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "yugang-chat-draw-cfg-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("chatDraw 默认返回 { enabledChats: [], allowedGroups: [] }", () => {
  withTmpDir((dir) => {
    const res = loadFishConfig({ path: join(dir, "missing.json") });
    assert.deepEqual(res.config.chatDraw, { enabledChats: [], allowedGroups: [] });
    assert.deepEqual(res.config.chatDraw, CHAT_DRAW_DEFAULTS);
  });
});

test("chatDraw 合法数组解析并去重保序", () => {
  withTmpDir((dir) => {
    const file = join(dir, "fish.config.json");
    writeFileSync(
      file,
      JSON.stringify({
        chatDraw: {
          enabledChats: ["qq:group:123456", "qq:private:789012", "qq:group:123456"],
        },
      }),
      "utf8",
    );
    const res = loadFishConfig({ path: file });
    assert.deepEqual(res.problems, []);
    assert.deepEqual(res.config.chatDraw, {
      enabledChats: ["qq:group:123456", "qq:private:789012"],
      allowedGroups: [],
    });
  });
});

test("chatDraw.allowedGroups 校验、去重并支持 isChatDrawGroupAllowed；切换开关时保留 allowedGroups", () => {
  withTmpDir((dir) => {
    const file = join(dir, "fish.config.json");
    writeFileSync(
      file,
      JSON.stringify({
        chatDraw: {
          enabledChats: [],
          allowedGroups: ["100200300", "100200300", "bad-group", "400500600"],
        },
      }),
      "utf8",
    );
    const res = loadFishConfig({ path: file });
    assert.deepEqual(res.config.chatDraw.allowedGroups, ["100200300", "400500600"]);
    assert.equal(isChatDrawGroupAllowed(res.config.chatDraw, "100200300"), true);
    assert.equal(isChatDrawGroupAllowed(res.config.chatDraw, "999999999"), false);

    // 翻转 enabledChats 不得丢弃 allowedGroups
    const toggled = toggleChatDrawInConfig(file, "qq:group:100200300");
    assert.equal(toggled.enabled, true);
    assert.deepEqual(toggled.config.allowedGroups, ["100200300", "400500600"]);
    assert.deepEqual(toggled.config.enabledChats, ["qq:group:100200300"]);
  });
});

test("chatDraw 非法值（非数组 / 坏 chatKey / 未知键 / 凭据键）告警回退且不崩溃", () => {
  withTmpDir((dir) => {
    const file = join(dir, "fish.config.json");

    // 1. 非数组 enabledChats
    writeFileSync(file, JSON.stringify({ chatDraw: { enabledChats: "qq:group:123" } }), "utf8");
    let res = loadFishConfig({ path: file });
    assert.deepEqual(res.config.chatDraw, { enabledChats: [], allowedGroups: [] });
    assert.ok(res.problems.length > 0);

    // 2. 畸形 chatKey
    writeFileSync(file, JSON.stringify({ chatDraw: { enabledChats: ["12345", "qq:group:123456#鲸鱼娘"] } }), "utf8");
    res = loadFishConfig({ path: file });
    assert.deepEqual(res.config.chatDraw, { enabledChats: [], allowedGroups: [] });
    assert.ok(res.problems.length > 0);

    // 3. 未知键
    writeFileSync(file, JSON.stringify({ chatDraw: { enabledChats: ["qq:group:123456"], extra: 1 } }), "utf8");
    res = loadFishConfig({ path: file });
    assert.deepEqual(res.config.chatDraw, { enabledChats: ["qq:group:123456"], allowedGroups: [] });
    assert.ok(res.problems.some((p) => p.includes("chatDraw.extra")));

    // 4. 凭据键整块拒绝
    writeFileSync(file, JSON.stringify({ chatDraw: { enabledChats: ["qq:group:123456"], apiKey: "secret" } }), "utf8");
    res = loadFishConfig({ path: file });
    assert.deepEqual(res.config.chatDraw, { enabledChats: [], allowedGroups: [] });
    assert.ok(res.problems.length > 0);
  });
});

test("isChatDrawEnabled 按 baseChatKey 精确匹配并跨会话隔离", () => {
  const cfg = { enabledChats: ["qq:group:123456", "qq:private:789012"], allowedGroups: [] };
  assert.equal(isChatDrawEnabled(cfg, "qq:group:123456#鲸鱼娘"), true);
  assert.equal(isChatDrawEnabled(cfg, "qq:group:999999"), false);
  assert.equal(isChatDrawEnabled(cfg, "qq:private:789012#爱莉希雅"), true);
  assert.equal(isChatDrawEnabled(cfg, "qq:private:111111"), false);
  assert.equal(isChatDrawEnabled(cfg, undefined), false);
  assert.equal(isChatDrawEnabled(cfg, ""), false);
  assert.equal(isChatDrawEnabled(undefined, "qq:group:123456"), false);
});

test("setChatDrawEnabledInConfig 原子创建、幂等开关、保留其它字段、坏 JSON 拒写", () => {
  withTmpDir((dir) => {
    const file = join(dir, "fish.config.json");

    // ENOENT 时自动创建并归一化 baseChatKey
    const afterCreate = setChatDrawEnabledInConfig(file, "qq:group:123456#鲸鱼娘", true);
    assert.deepEqual(afterCreate, { enabledChats: ["qq:group:123456"], allowedGroups: [] });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).chatDraw, { enabledChats: ["qq:group:123456"], allowedGroups: [] });

    // 保留无关字段
    writeFileSync(file, JSON.stringify({ sendPacingSeconds: 9, chatDraw: { enabledChats: ["qq:group:123456"] } }), "utf8");
    const afterRepeat = setChatDrawEnabledInConfig(file, "qq:group:123456", true);
    assert.deepEqual(afterRepeat, { enabledChats: ["qq:group:123456"], allowedGroups: [] });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(parsed["sendPacingSeconds"], 9);

    // 关闭移除
    const afterDisable = setChatDrawEnabledInConfig(file, "qq:group:123456#鲸鱼娘", false);
    assert.deepEqual(afterDisable, { enabledChats: [], allowedGroups: [] });
    assert.equal((JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)["sendPacingSeconds"], 9);

    // 坏 JSON 抛出且不覆盖
    writeFileSync(file, "{bad json", "utf8");
    assert.throws(() => setChatDrawEnabledInConfig(file, "qq:group:123456", true));
    assert.equal(readFileSync(file, "utf8"), "{bad json");
  });
});

test("toggleChatDrawInConfig 在开/关之间原子翻转并归一 baseChatKey", () => {
  withTmpDir((dir) => {
    const file = join(dir, "fish.config.json");
    const t1 = toggleChatDrawInConfig(file, "qq:group:123456#鲸鱼娘");
    assert.equal(t1.enabled, true);
    assert.deepEqual(t1.config, { enabledChats: ["qq:group:123456"], allowedGroups: [] });

    const t2 = toggleChatDrawInConfig(file, "qq:group:123456");
    assert.equal(t2.enabled, false);
    assert.deepEqual(t2.config, { enabledChats: [], allowedGroups: [] });

    const t3 = toggleChatDrawInConfig(file, "qq:group:123456");
    assert.equal(t3.enabled, true);
    assert.deepEqual(t3.config, { enabledChats: ["qq:group:123456"], allowedGroups: [] });
  });
});
