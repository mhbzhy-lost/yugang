import test from "node:test";
import assert from "node:assert/strict";
import { splitBypass, bypassAllowed } from "../src/qq/bypass.ts";
import { krea2Backend } from "../src/tools/draw/backends/krea2/index.ts";
import { makeQwenGraph } from "../src/tools/qwen_draw/comfy.ts";

test("splitBypass 不截断超过 200 字符的 bypass 与 pbypass", () => {
  const longStash = Array.from({ length: 40 }, (_, i) => `tag_${i}_detail`).join(", ");
  const longPstash = Array.from({ length: 35 }, (_, i) => `part_${i}_detail`).join(", ");
  assert.ok(longStash.length > 200);
  assert.ok(longPstash.length > 200);

  const res = splitBypass(`帮我画一张图 bypass: ${longStash} pbypass: ${longPstash}`);
  assert.deepEqual(res, {
    clean: "帮我画一张图",
    stash: longStash,
    pstash: longPstash,
  });
});

test("splitBypass 兼容中文冒号并拒绝前缀字母数字误配", () => {
  assert.deepEqual(splitBypass("画一张。bypass：1girl, solo"), {
    clean: "画一张。",
    stash: "1girl, solo",
  });
  assert.equal(splitBypass("xxbypass: 1girl"), null);
  assert.equal(splitBypass("普通聊天没有指令"), null);
});

test("bypassAllowed 仅放行主人或名单群", () => {
  assert.equal(bypassAllowed("100", "999", "100", []), true);
  assert.equal(bypassAllowed("200", "888", "100", ["888"]), true);
  assert.equal(bypassAllowed("200", "999", "100", ["888"]), false);
});

test("krea2Backend 将 pbypass 注入 Capgen 节点 14 的 tags 头部、bypass 注入 tags 末尾，节点 5 连接 [14, 0]", () => {
  const built = krea2Backend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "a portrait photo",
    width: 896,
    height: 1152,
    hd: false,
    seed: 42,
    role: { inject: "role_tag" },
    bypass: "bp_head",
    pbypass: "pb_head",
  });
  assert.equal(built.graph["14"]?.class_type, "Krea2AnimeCapgen");
  assert.equal(built.graph["14"]?.inputs.tags, "pb_head, a portrait photo, role_tag, -white background, -simple background, bp_head");
  assert.ok(String(built.graph["14"]?.inputs.tags).startsWith("pb_head, ") && String(built.graph["14"]?.inputs.tags).endsWith(", bp_head"));
  assert.deepEqual(built.graph["5"]?.inputs.text, ["14", 0]);
  assert.equal(built.graph["14"]?.inputs.seed, 42);
});

test("qwen_draw makeQwenGraph 将 bypass 与 pbypass 注入 prompt 头部", () => {
  const withBypass = makeQwenGraph({
    prompt: "海边黄昏的少女",
    ratio: "3:4",
    resolution: 1024,
    fast: false,
    seed: 7,
    bypass: "bp_qwen",
    pbypass: "pb_qwen",
  });
  assert.equal(withBypass["4"]?.inputs.prompt, "bp_qwen, pb_qwen, 海边黄昏的少女");

  const plain = makeQwenGraph({
    prompt: "海边黄昏的少女",
    ratio: "3:4",
    resolution: 1024,
    fast: false,
    seed: 7,
  });
  assert.equal(plain["4"]?.inputs.prompt, "海边黄昏的少女");
});
