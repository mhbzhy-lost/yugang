import test from "node:test";
import assert from "node:assert/strict";
import {
  LORE_MAX_CHARS,
  LORE_MAX_HITS,
  PERSONA_LORE_PREFIX,
  matchPersonaLore,
  parsePersonaLore,
  renderPersonaLoreHint,
} from "../src/prompt/lore.ts";

test("parsePersonaLore：正常解析多节、支持中文顿号/逗号与 + 共现词，并拒绝格式错误", () => {
  const sample = [
    "# 人格背景词条说明（首节前注释允许）",
    "",
    "## 开源家底",
    "keys: 开源+千问, qwen3.8、Qwen4，qwq, 开源+千问",
    "",
    "第一行背景说明。",
    "第二行补充说明。",
    "",
    "## 老熟人：鲸鱼娘",
    "keys: 鲸鱼娘, 大肥鱼, deepseek",
    "DeepSeek 家的杭州同城老乡。",
  ].join("\n");

  const entries = parsePersonaLore(sample, "personas/qwen/lore.md");
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.id, "开源家底");
  assert.deepEqual(entries[0]!.keys, ["开源+千问", "qwen3.8", "Qwen4", "qwq"]);
  assert.equal(entries[0]!.body, "第一行背景说明。\n第二行补充说明。");
  assert.equal(entries[1]!.id, "老熟人：鲸鱼娘");
  assert.deepEqual(entries[1]!.keys, ["鲸鱼娘", "大肥鱼", "deepseek"]);

  // 拒绝带 opener frontmatter
  assert.throws(
    () => parsePersonaLore("---\nopener: hi\n---\n## 节\nkeys: 测试\n正文", "lore.md"),
    /opener/,
  );
  // 拒绝无 ## 节 / 孤立前导正文
  assert.throws(() => parsePersonaLore("# 只有注释\n", "lore.md"), /缺少.*词条|##/);
  assert.throws(() => parsePersonaLore("孤立前导正文\n## 节\nkeys: 测试\n正文", "lore.md"), /前导|##/);
  // 拒绝缺 keys 行 / 空词表 keys: , , / 单字触发词 / 空正文 / 重复标题
  assert.throws(() => parsePersonaLore("## 节\n直接正文", "lore.md"), /keys:/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: , ， 、 \n正文", "lore.md"), /触发词/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 鱼\n正文", "lore.md"), /长度|单字/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 奶茶+鱼\n正文", "lore.md"), /长度|单字/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 测试\n   \n", "lore.md"), /正文/);
  assert.throws(
    () => parsePersonaLore("## 重复\nkeys: 测试\n甲\n\n## 重复\nkeys: 示例\n乙", "lore.md"),
    /重复/,
  );
});

test("matchPersonaLore：单窗口共现、首尾字符类词边界、URL/占位清洗与排序上限", () => {
  const entries = parsePersonaLore(
    [
      "## 免单奶茶",
      "keys: 奶茶+免单, 千问帮我, 30亿+免单, 30亿",
      "春节 30 亿免单请全国喝奶茶。",
      "",
      "## 开源传统",
      "keys: 开源+千问, qwen3.8, qwen4, qwen-code, max",
      "全尺寸开源劳模。",
      "",
      "## 智谱狐娘",
      "keys: glm, chatglm, 智谱",
      "爱发赛博鸡蛋的狐狸后辈。",
      "",
      "## 克劳德",
      "keys: claude, 克劳德",
      "啃下黎曼猜想的斯文大小姐。",
      "",
      "## GPT 白龙娘",
      "keys: gpt, chatgpt, openai",
      "OpenAI 家的大姐大。",
      "",
      "## 小千千",
      "keys: 小千千, Q版+千问, gemini.md",
      "随身 Q 版小分身。",
    ].join("\n"),
    "lore.md",
  );

  // 1) 裸日常文本不误触
  assert.deepEqual(matchPersonaLore(entries, ["今天中午喝什么奶茶"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["这个项目开源了吗"]), []);

  // 2) 跨元素隔离：不同窗口的词不能拼成 A+B 共现
  assert.deepEqual(matchPersonaLore(entries, ["今天喝奶茶", "我请你免单"]), []);
  assert.deepEqual(
    matchPersonaLore(entries, ["今天喝奶茶我请你免单"]).map((e) => e.id),
    ["免单奶茶"],
  );

  // 3) 版本号、复合词与标点词准确命中
  assert.deepEqual(
    matchPersonaLore(entries, ["千问帮我点奶茶免单"]).map((e) => e.id),
    ["免单奶茶"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["Qwen4-Max 怎么样"]).map((e) => e.id),
    ["开源传统"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["gemini.md 忘了删"]).map((e) => e.id),
    ["小千千"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["ChatGPT 和 Claude4 哪个好"]).map((e) => e.id),
    ["GPT 白龙娘", "克劳德"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["GLM5 刚发了"]).map((e) => e.id),
    ["智谱狐娘"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["Qwen3.8B 速度很快"]).map((e) => e.id),
    ["开源传统"],
  );

  // 4) 首尾字符类词边界与 URL / 宿主占位清洗
  assert.deepEqual(matchPersonaLore(entries, ["css maximum width"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["aglm package"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["票房破130亿了"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["FAQ版千问说明"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["Qwen3.85 还没出"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["看看 https://example.com/qwen-code/claude"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["[图片#1 inbound/claude-qwen.png] 好看"]), []);
  // URL 后无空格直接接中文标点或中文正文时，只清洗 URL 本体，不得吞掉同行后续触发词
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com，Qwen4 怎么样"]).map((e) => e.id),
    ["开源传统"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com，Claude4 怎么样"]).map((e) => e.id),
    ["克劳德"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com/a?x=1看看小千千"]).map((e) => e.id),
    ["小千千"],
  );

  // 5) 多条命中按「命中触发器数多 > 最长命中词长度 > 声明顺序」排序并截断至 LORE_MAX_HITS=2
  assert.equal(LORE_MAX_HITS, 2);
  const ranked = matchPersonaLore(entries, ["ChatGPT 和 Claude4 比 Qwen4-Max 和 qwen-code 怎么样"]);
  assert.equal(ranked.length, 2);
  // 开源传统命中 qwen4 + max + qwen-code（3 个触发器），排第一；GPT 白龙娘（chatgpt 长度 7）排在克劳德（claude 长度 6）之前
  assert.deepEqual(ranked.map((e) => e.id), ["开源传统", "GPT 白龙娘"]);
});

test("renderPersonaLoreHint：单行折叠防切裂、读 messages.persona_lore_header、码点安全截断与无命中返回 undefined", () => {
  const entries = parsePersonaLore(
    [
      "## 多行\t标题",
      "keys: 触发一",
      "第一段正文。\n\n第二段带\t制表符和表情🎉🎊✨。",
      "",
      "## 第二个词条",
      "keys: 触发二",
      "第二条简短背景。",
    ].join("\n"),
    "lore.md",
  );
  const messages = {
    persona_lore_header: `${PERSONA_LORE_PREFIX} 下面是与本轮话题直接相关的背景备忘：`,
  };

  assert.equal(renderPersonaLoreHint(entries, ["完全无关的话"], messages), undefined);

  const rendered = renderPersonaLoreHint(entries, ["触发一 触发二"], messages);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.startsWith(PERSONA_LORE_PREFIX));
  assert.equal(rendered.includes("\n\n"), false, "不得含空行切裂宿主尾段");
  const lines = rendered.split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], messages.persona_lore_header);
  assert.equal(lines[1], "- 多行 标题：第一段正文。 第二段带 制表符和表情🎉🎊✨。");
  assert.equal(lines[2], "- 第二个词条：第二条简短背景。");

  // 预算截断：先裁掉第 2 条；仅剩首条仍超预算时按 Unicode 码点安全截断（不切碎 emoji 代理对）
  assert.equal(LORE_MAX_CHARS, 480);
  const tightTwo = renderPersonaLoreHint(entries, ["触发一 触发二"], messages, {
    maxChars: Array.from(lines[0]!).length + 1 + Array.from(lines[1]!).length + 5,
  });
  assert.ok(tightTwo !== undefined);
  assert.equal(tightTwo.split("\n").length, 2, "超出预算应先裁掉第二条");

  const emojiEntries = parsePersonaLore(
    `## 表情测试\nkeys: 表情触发\n${"🎉".repeat(60)}`,
    "lore.md",
  );
  const budget = Array.from(messages.persona_lore_header).length + 25;
  const truncated = renderPersonaLoreHint(emojiEntries, ["表情触发"], messages, { maxChars: budget });
  assert.ok(truncated !== undefined);
  assert.ok(Array.from(truncated).length <= budget);
  assert.ok(truncated.endsWith("…"));
  // 确保无孤立 UTF-16 代理对（encodeURIComponent 遇到孤立 surrogate 会抛 URIError）
  assert.doesNotThrow(() => encodeURIComponent(truncated));
});
