/**
 * prompt/messages/*.jsonc 严格解析器守卫（Review Focus #1）：
 * 注释 / 尾逗号 / 字符串内的 URL、块注释样文本、转义引号零误剥；1 层分组展平；
 * 词法级重名（同组 / 跨组 / 分组名）、≥2 层嵌套、数组、非字符串叶值、非法 key、空值一律带 path:line 抛错。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseJsoncMessageTable } from "../src/prompt/jsonc.ts";
import { PROMPT_MESSAGE_FILES, parseMessageTable } from "../src/prompt/messages.ts";

const ROOT = join(import.meta.dirname, "..");
const KEY_RE = /^[a-z][a-z0-9_]*$/;

test("注释与尾逗号：// 与 /* */ 全部剥离，尾逗号合法，行号按文件实际行计", () => {
  const raw = [
    "// 文件头注释",
    "/* 块注释",
    "   跨行 */",
    "{",
    '  "a": "一", // 行尾注释',
    '  "b": "二",',
    "}",
    "// 尾部注释",
  ].join("\n");
  const { entries, table } = parseJsoncMessageTable(raw, "m.jsonc");
  assert.deepEqual(table, { a: "一", b: "二" });
  assert.deepEqual(
    entries.map((e) => [e.key, e.line, e.group]),
    [
      ["a", 5, undefined],
      ["b", 6, undefined],
    ],
  );
});

test("字符串内的 URL、/* */ 样文本、// 与转义引号绝不误剥，转义序列按 JSON 语义解码", () => {
  const raw = [
    "{",
    '  "url": "见 https://example.com/a//b 不错",',
    '  "block": "/* 不是注释 */ 也不是结尾",',
    '  "quote": "他说\\"hi\\"然后 \\\\ 反斜杠",',
    '  "ctrl": "第一行\\n第二行\\t制表 \\u0041",',
    "}",
  ].join("\n");
  const { table } = parseJsoncMessageTable(raw, "m.jsonc");
  assert.equal(table["url"], "见 https://example.com/a//b 不错");
  assert.equal(table["block"], "/* 不是注释 */ 也不是结尾");
  assert.equal(table["quote"], '他说"hi"然后 \\ 反斜杠');
  assert.equal(table["ctrl"], "第一行\n第二行\t制表 A");
});

test("1 层分组展平到 table[key]，entries 带 group 且保持文件顺序；分组名不进 table", () => {
  const raw = [
    "{",
    '  "draw": {',
    '    "draw_task_title": "画图",',
    '    "draw_ref": "参考",',
    "  },",
    '  "top": "顶层叶 key",',
    '  "browser": { "browser_task": "浏览" },',
    "}",
  ].join("\n");
  const { entries, table } = parseJsoncMessageTable(raw, "m.jsonc");
  assert.deepEqual(table, { draw_task_title: "画图", draw_ref: "参考", top: "顶层叶 key", browser_task: "浏览" });
  assert.deepEqual(
    entries.map((e) => [e.key, e.group]),
    [
      ["draw_task_title", "draw"],
      ["draw_ref", "draw"],
      ["top", undefined],
      ["browser_task", "browser"],
    ],
  );
  assert.equal("draw" in table, false);
});

test("词法级重名：同组 / 跨组重复叶 key 与顶层重复分组名一律抛错并报精确 path:line", () => {
  assert.throws(() => parseJsoncMessageTable('{\n  "dup": "一",\n  "dup": "二",\n}', "m.jsonc"), /m\.jsonc:3.*重复.*dup.*m\.jsonc:2/);
  assert.throws(
    () => parseJsoncMessageTable('{\n  "g1": { "dup": "一" },\n  "g2": {\n    "dup": "二",\n  },\n}', "m.jsonc"),
    /m\.jsonc:4.*重复.*dup.*m\.jsonc:2/,
    "跨分组重复叶 key 不能被静默覆盖",
  );
  assert.throws(() => parseJsoncMessageTable('{\n  "g": { "a": "一" },\n  "g": { "b": "二" },\n}', "m.jsonc"), /m\.jsonc:3.*重复.*g/);
  assert.throws(() => parseJsoncMessageTable('{\n  "g": "叶",\n  "g": { "a": "一" },\n}', "m.jsonc"), /m\.jsonc:3.*重复.*g/);
});

test("结构拒收：顶层非对象、≥2 层嵌套、数组、非字符串叶值、非法 key、空文本值、残缺语法均带行号抛错", () => {
  const bad: [string, RegExp, string][] = [
    ['["a"]', /m\.jsonc:1.*顶层/, "顶层必须是对象"],
    ['"a"', /m\.jsonc:1.*顶层/, "顶层必须是对象"],
    ['{\n  "g": {\n    "deep": { "a": "一" }\n  },\n}', /m\.jsonc:3.*嵌套/, "≥2 层嵌套"],
    ['{\n  "a": ["一"],\n}', /m\.jsonc:2.*数组/, "数组"],
    ['{\n  "a": 1,\n}', /m\.jsonc:2.*字符串/, "数字叶值"],
    ['{\n  "a": true,\n}', /m\.jsonc:2.*字符串/, "布尔叶值"],
    ['{\n  "a": null,\n}', /m\.jsonc:2.*字符串/, "null 叶值"],
    ['{\n  "Bad-Key": "一",\n}', /m\.jsonc:2.*key.*Bad-Key/, "非法 key 字符"],
    ['{\n  "9a": "一",\n}', /m\.jsonc:2.*key.*9a/, "数字开头 key"],
    ['{\n  "a": "",\n}', /m\.jsonc:2.*空/, "空文本值"],
    ['{\n  "a": "   ",\n}', /m\.jsonc:2.*空/, "纯空白文本值"],
    ['{\n  "g": {},\n}', /m\.jsonc:2.*空/, "空分组"],
    ['{\n  a: "一",\n}', /m\.jsonc:2/, "裸 key"],
    ['{\n  "a" "一",\n}', /m\.jsonc:2/, "缺冒号"],
    ['{\n  "a": "一"\n  "b": "二",\n}', /m\.jsonc:3/, "缺逗号"],
    ['{\n  "a": "一",\n}\n  "多余"', /m\.jsonc:4.*多余/, "顶层对象之后的多余内容"],
    ['{\n  "a": "一"\n', /m\.jsonc:/, "未闭合"],
    ['{\n  "a": "未转义\n换行",\n}', /m\.jsonc:2.*控制字符/, "字符串内裸换行"],
    ['{\n  "a": "坏转义 \\q",\n}', /m\.jsonc:2.*转义/, "非法转义"],
    ['{\n  "a": "坏 unicode \\uZZZZ",\n}', /m\.jsonc:2.*转义/, "非法 unicode 转义"],
    ["{/* 未闭合块注释", /m\.jsonc:1.*块注释/, "未闭合块注释"],
  ];
  for (const [raw, re, label] of bad) {
    assert.throws(() => parseJsoncMessageTable(raw, "m.jsonc"), re, label);
  }
  // 未给 path 时报错文案退回 <jsonc>，仍带行号
  assert.throws(() => parseJsoncMessageTable('{\n  "a": 1,\n}'), /<jsonc>:2/);
});

test("非 ASCII 空白（U+3000 / NBSP / 中部 BOM）合法跳过，紧邻非法字符报带 path:line 的 JsoncSyntaxError 而非 TypeError", () => {
  const ok = '\u3000{\u00a0"ideogrammatic_space"\u3000:\u00a0"一",\u3000}\u3000';
  assert.deepEqual(parseJsoncMessageTable(ok, "m.jsonc").table, { ideogrammatic_space: "一" });
  assert.deepEqual(parseJsoncMessageTable('{\n  "nbsp"\u00a0:\u00a0"一",\n}', "m.jsonc").table, { nbsp: "一" });
  // BOM 夹在 key 与冒号之间：\s 可跳过（U+FEFF 属 Unicode 空白），解析照常
  assert.deepEqual(parseJsoncMessageTable('{\u3000"mid_bom"\ufeff:\u3000"一"\u3000}', "m.jsonc").table, { mid_bom: "一" });
  // 非 \s 的意外字符（如零宽空格 U+200B）不得让 exec 结果为 null 后解引用抛 TypeError，而要报行号
  assert.throws(
    () => parseJsoncMessageTable('{\n  "zwsp"\u200b: "一",\n}', "m.jsonc"),
    (err: unknown) => err instanceof Error && !(err instanceof TypeError) && /m\.jsonc:2/.test(String(err.message)),
  );
  assert.throws(
    () => parseJsoncMessageTable('{\n\u3000"other"\u3000:\u3000\u200b\n}', "m.jsonc"),
    (err: unknown) => err instanceof Error && !(err instanceof TypeError) && /m\.jsonc:2/.test(String(err.message)),
  );
});

test("parseMessageTable 已切到 JSONC：旧 key: text 形式拒收，格式错误与重名报行号", () => {
  assert.deepEqual(parseMessageTable('{\n  "ok": "好", // 注释\n}', "m.jsonc"), { ok: "好" });
  assert.throws(() => parseMessageTable("ok: fine\n这不是 key value", "m.jsonc"), /m\.jsonc:1/);
  assert.throws(() => parseMessageTable('{\n  "dup": "一",\n  "dup": "二",\n}', "m.jsonc"), /m\.jsonc:3.*重复/);
});

test("仓库 6 个 .jsonc 全部可解析：key 合规、非空、带分组注释，目录内无 .md / .json 残留", () => {
  const dir = join(ROOT, "prompt", "messages");
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, [...PROMPT_MESSAGE_FILES].sort(), "prompt/messages/ 只允许登记的 .jsonc");
  assert.ok(names.every((name) => name.endsWith(".jsonc")), "不得残留 .md / .json");
  const all = new Set<string>();
  for (const file of PROMPT_MESSAGE_FILES) {
    const raw = readFileSync(join(dir, file), "utf8");
    assert.match(raw, /^\s*(\/\/|\/\*)/m, `${file} 应带用途注释`);
    const { entries, table } = parseJsoncMessageTable(raw, file);
    assert.ok(entries.length > 0, `${file} 不应为空`);
    for (const entry of entries) {
      assert.match(entry.key, KEY_RE, `${file}:${entry.line} 非法 key ${entry.key}`);
      assert.ok(entry.text.trim().length > 0, `${file}:${entry.line} 空值`);
      assert.equal(all.has(entry.key), false, `跨文件重名 ${entry.key}`);
      all.add(entry.key);
      assert.equal(table[entry.key], entry.text);
    }
    assert.ok(entries.some((e) => e.group !== undefined), `${file} 应按模块做 1 层分组`);
  }
  assert.ok(all.size > 0);
});
