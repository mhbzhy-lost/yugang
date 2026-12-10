import test from "node:test";
import assert from "node:assert/strict";
import { NEG_RE, POS_RE, splitBypass, bypassAllowed } from "../src/qq/bypass.ts";
import { mergeBypassPayloads } from "../src/channel/debounce.ts";
import { memoryTextOf } from "../src/app/state.ts";
import { krea2Backend } from "../src/tools/draw/backends/krea2/index.ts";
import { makeQwenGraph } from "../src/tools/qwen_draw/comfy.ts";

test("splitBypass 识别 pos: / neg:：中英文冒号、任意顺序、同类多次逗号合并", () => {
  assert.deepEqual(splitBypass("帮我画一张图 pos: 1girl, solo"), { clean: "帮我画一张图", pos: "1girl, solo" });
  assert.deepEqual(splitBypass("画一张。pos：1girl, solo"), { clean: "画一张。", pos: "1girl, solo" });
  assert.deepEqual(splitBypass("画一张。NEG：blurry, lowres"), { clean: "画一张。", neg: "blurry, lowres" });
  // 任意顺序：neg 在前也不影响 clean 与两段的归属
  assert.deepEqual(splitBypass("画一只猫 neg: blurry pos: 1girl, cat"), { clean: "画一只猫", pos: "1girl, cat", neg: "blurry" });
  assert.deepEqual(splitBypass("画一只猫 pos: 1girl, cat neg: blurry"), { clean: "画一只猫", pos: "1girl, cat", neg: "blurry" });
  // 同类多次出现逗号合并（与 burst 合并语义一致），不静默丢弃
  assert.deepEqual(splitBypass("画一只猫 pos: cat pos: solo neg: blurry neg: lowres"), {
    clean: "画一只猫",
    pos: "cat, solo",
    neg: "blurry, lowres",
  });
  // 空值段跳过；两个段都空 → null
  assert.deepEqual(splitBypass("画一只猫 pos:  neg: blurry"), { clean: "画一只猫", neg: "blurry" });
  assert.equal(splitBypass("画一只猫 pos:  neg: "), null);
});

test("splitBypass 不再识别 bypass: / pbypass: / nbypass:（旧语法彻底下线）", () => {
  assert.equal(splitBypass("帮我画一张图 bypass: 1girl, solo"), null);
  assert.equal(splitBypass("帮我画一张图 pbypass: 1girl, solo"), null);
  assert.equal(splitBypass("帮我画一张图 nbypass: blurry"), null);
  // 旧语法不剥离，整句原样留在 clean 之外（返回 null 表示无段）
  assert.equal(splitBypass("bypass: 1girl pbypass: cat nbypass: blurry"), null);
});

test("splitBypass 拒绝前缀字母数字误配、普通聊天无指令", () => {
  assert.equal(splitBypass("xxpos: 1girl"), null);
  assert.equal(splitBypass("compose: 1girl"), null);
  assert.equal(splitBypass("2neg: blurry"), null);
  assert.equal(splitBypass("普通聊天没有指令"), null);
  // 中文等非 ASCII 字母数字紧邻不算前缀误配
  assert.deepEqual(splitBypass("画一张。pos：1girl"), { clean: "画一张。", pos: "1girl" });
});

test("splitBypass 不截断超过 200 字符的 pos 与 neg", () => {
  const longPos = Array.from({ length: 40 }, (_, i) => `tag_${i}_detail`).join(", ");
  const longNeg = Array.from({ length: 35 }, (_, i) => `bad_${i}_detail`).join(", ");
  assert.ok(longPos.length > 200);
  assert.ok(longNeg.length > 200);

  const res = splitBypass(`帮我画一张图 pos: ${longPos} neg: ${longNeg}`);
  assert.deepEqual(res, { clean: "帮我画一张图", pos: longPos, neg: longNeg });
});

test("POS_RE / NEG_RE 只匹配 pos: / neg: 标记", () => {
  assert.equal(POS_RE.exec("画一张 pos: 1girl")?.[1], "1girl");
  assert.equal(POS_RE.exec("画一张 POS：1girl")?.[1], "1girl");
  assert.equal(NEG_RE.exec("画一张 neg: blurry")?.[1], "blurry");
  assert.equal(NEG_RE.exec("画一张 NEG：blurry")?.[1], "blurry");
  assert.equal(POS_RE.exec("画一张 bypass: 1girl"), null);
  assert.equal(NEG_RE.exec("画一张 nbypass: blurry"), null);
  assert.equal(POS_RE.exec("xxpos: 1girl"), null);
});

test("memoryTextOf 剥离全部 pos: / neg: 直通段与 [卡片#N] 占位，只留群友原话", () => {
  assert.equal(memoryTextOf("帮我画一张图 pos: 1girl, solo"), "帮我画一张图");
  assert.equal(memoryTextOf("帮我画一张图 neg：blurry"), "帮我画一张图");
  assert.equal(memoryTextOf("帮我画一张图 neg: blurry pos: 1girl, solo"), "帮我画一张图");
  assert.equal(memoryTextOf("看这个[卡片#0] pos: 1girl"), "看这个");
  assert.equal(memoryTextOf("普通聊天没有指令"), "普通聊天没有指令");
  assert.equal(memoryTextOf("今天天气真好"), "今天天气真好");
  // 旧语法不再是直通段：不剥离（splitBypass 返回 null 时整句保留）
  assert.equal(memoryTextOf("bypass: 1girl"), "bypass: 1girl");
});

test("mergeBypassPayloads：多条载荷同类逗号合并、空项跳过、全空返回 undefined", () => {
  assert.deepEqual(mergeBypassPayloads([{ pos: "cat" }, undefined, { neg: "blurry" }, { pos: "solo", neg: "lowres" }]), {
    pos: "cat, solo",
    neg: "blurry, lowres",
  });
  assert.deepEqual(mergeBypassPayloads([]), undefined);
  assert.deepEqual(mergeBypassPayloads([undefined, {}]), undefined);
  assert.deepEqual(mergeBypassPayloads([{ pos: "cat" }]), { pos: "cat" });
});

test("bypassAllowed 仅放行主人或名单群", () => {
  assert.equal(bypassAllowed("100", "999", "100", []), true);
  assert.equal(bypassAllowed("200", "888", "100", ["888"]), true);
  assert.equal(bypassAllowed("200", "999", "100", ["888"]), false);
});

test("krea2Backend 将 pos 注入 Capgen 节点 14 的 tags 末尾（不再有人物级 pbypass 头部注入），节点 5 连接 [14, 0]", () => {
  const built = krea2Backend.buildGraph({
    mode: "single",
    fast: false,
    prompt: "a portrait photo",
    width: 896,
    height: 1152,
    hd: false,
    seed: 42,
    role: { inject: "role_tag" },
    pos: "bp_tail",
  });
  assert.equal(built.graph["14"]?.class_type, "Krea2AnimeCapgen");
  assert.equal(built.graph["14"]?.inputs.tags, "a portrait photo, role_tag, -white background, -simple background, bp_tail");
  assert.deepEqual(built.graph["5"]?.inputs.text, ["14", 0]);
  assert.equal(built.graph["14"]?.inputs.seed, 42);
});

test("qwen_draw makeQwenGraph 将 pos 注入 prompt 头部、neg 注入 negative_prompt", () => {
  const withBypass = makeQwenGraph({
    prompt: "海边黄昏的少女",
    ratio: "3:4",
    resolution: 1024,
    fast: false,
    seed: 7,
    pos: "bp_qwen",
    neg: "bad_qwen",
  });
  assert.equal(withBypass["4"]?.inputs.prompt, "bp_qwen, 海边黄昏的少女");
  assert.equal(withBypass["4"]?.inputs.negative_prompt, "bad_qwen");

  const onlyNeg = makeQwenGraph({
    prompt: "海边黄昏的少女",
    ratio: "3:4",
    resolution: 1024,
    fast: false,
    seed: 7,
    neg: "bad_qwen",
  });
  assert.equal(onlyNeg["4"]?.inputs.prompt, "海边黄昏的少女");
  assert.equal(onlyNeg["4"]?.inputs.negative_prompt, "bad_qwen");

  const plain = makeQwenGraph({
    prompt: "海边黄昏的少女",
    ratio: "3:4",
    resolution: 1024,
    fast: false,
    seed: 7,
  });
  assert.equal(plain["4"]?.inputs.prompt, "海边黄昏的少女");
  assert.equal(plain["4"]?.inputs.negative_prompt, "");
});
