/**
 * 模型输入硬编码防回流门禁（Task 6）：
 * `src` 下全部 `.ts` 中任何会进入 LLM 输入的文案都必须托管在 `prompt/` / `agents/` / `src/tools/<name>/`，
 * 代码里只允许残留纯数据词表、人类面文案与协议锚点，且必须逐条登记（只减不增的棘轮）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  EXEMPT_NON_MODEL_FILES,
  type AllowEntry,
  loadAllowEntries,
  scanEmbeddedPromptLiterals,
  scanSourceTextForEmbeddedPrompts,
  validateAllowEntries,
} from "./helpers/literal-guard.ts";

const F = "src/synthetic/example.ts";

/** 合成用例只关心“未归类（未豁免）”的命中：行内注解会命中并标 category，不算违规。 */
function scan(text: string) {
  return scanSourceTextForEmbeddedPrompts(F, text, { allowEntries: [] }).filter((v) => !v.category);
}

test("合成负例：≥2 汉字的字符串字面量与模板分段必拦并给精确行号", () => {
  const hits = scan([
    "const a = \"请分析这张图\";", // 第 1 行
    "const b = `状态：${x}，未找到结果`;", // 第 2 行：head + tail 各一处
    "const c = `纯模板`;", // 第 3 行：NoSubstitutionTemplateLiteral
  ].join("\n"));
  assert.deepEqual(hits.map((h) => h.line), [1, 2, 2, 3]);
  assert.equal(hits[0]?.file, F);
  assert.equal(hits[0]?.kind, "han");
  assert.equal(hits[0]?.text, "请分析这张图");
});

test("SQL 放行只认多词句式：单首词 Select / Create / With / Explain 的英文提示词不再误放行", () => {
  const slips = [
    'const a = "Select the best option and explain your reasoning carefully before calling any tool next."; ',
    'const b = "Create a short summary of the conversation so far before you answer the user question."; ',
    'const c = "With the given context in mind, answer the question briefly and clearly without extra detail."; ',
    'const d = "Explain why the previous step failed and what you will do next to fix it now."; ',
    'const e = "Update your plan after each tool result and keep the final answer under three sentences."; ',
    'const f = "Begin by listing every assumption you made before writing any code for the task."; ',
  ];
  assert.equal(scan(slips.join("\n")).length, slips.length);
  assert.deepEqual(scan(['const s = "PRAGMA journal_mode = WAL";', 'const s2 = "SELECT name FROM sqlite_master";', 'const s3 = "BEGIN";'].join("\n")), []);
});

test("合成负例：长度 ≥60 且含 ≥8 个英文词的自然语言指令必拦", () => {
  const hits = scan(
    "const p = \"prompt must contain complete English Danbooru tags and describe the full scene clearly\";",
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.kind, "english");
  // 词数不足或长度不足的英文串不拦
  assert.equal(scan("const p = \"content-type: application/json; charset=utf-8; boundary=xyz\";").length, 0);
});

test("合成正例：注释、导入导出路径、正则、new RegExp、SQL、URL/UA、日志调用 0 误报", () => {
  const text = [
    "// 注释里的中文说明不进模型",
    "/* 块注释里的中文说明 */",
    "import { x } from \"../中文模块.ts\";",
    "export * from \"./中文模块.ts\";",
    "const re = /中文正则/u;",
    "const re2 = new RegExp(\"中文动态正则\", \"u\");",
    "const re3 = RegExp(`中文${x}`, \"g\");",
    "const sql = \"SELECT 中文列 FROM 表 WHERE 名 = ?\";",
    "const pragma = \"PRAGMA 中文 = ON\";",
    "const url = \"https://example.com/路径?a=1\";",
    "const ua = \"Mozilla/5.0 (Macintosh) Chrome/120 中文\";",
    "console.log(\"日志中文\", 1);",
    "console.error(\"错误日志中文\");",
    "log(\"日志中文\");",
    "logger.warn({ a: 1 }, \"结构化日志中文\");",
    "console.debug(`模板日志中文${x}`);",
  ].join("\n");
  assert.deepEqual(scan(text), []);
});

test("合成正例：行内 // literal-guard: data|human|protocol 注解 0 误报", () => {
  const ok = [
    "// literal-guard: data 星期词表",
    "const WEEKDAYS = [",
    "  \"星期一\", \"星期二\",",
    "]; // literal-guard: data 月份词表",
    "const MONTHS = [\"一月\", \"二月\"];",
    "// literal-guard: protocol 解析锚点",
    "const A = { start: \"> 消息起始\", end: \"> 消息结束\" };",
    "// literal-guard: human 启动期配置校验",
    "throw new Error(\"配置文件缺失\");",
  ].join("\n");
  assert.deepEqual(scan(ok), []);
  // 注解必须带合法类别；缺理由或非法类别不豁免
  assert.equal(scan("// literal-guard: bogus 理由\nconst A = [\"星期一\"];").length, 1);
  assert.equal(scan("// literal-guard: data\nconst A = [\"星期一\"];").length, 1);
  // 注解只豁免紧随其后的那条语句，不扩散到后续兄弟语句
  assert.equal(scan("// literal-guard: data 词表\nconst A = [\"星期一\"];\nconst B = use(\"请分析这张图\");").length, 1);
  // 注解覆盖整条语句：跨行数组字面量内部同样豁免
  assert.equal(scan("// literal-guard: data 词表\nconst A = [\n  \"星期一\",\n  \"星期二\",\n];").length, 0);
});

test("合成正例：登记在 EXEMPT_NON_MODEL_FILES 的纯非模型文件 0 违规，且每项带理由", () => {
  for (const item of EXEMPT_NON_MODEL_FILES) {
    assert.ok(item.glob.startsWith("src/"), item.glob);
    assert.ok(item.reason.trim().length >= 6, `${item.glob} 缺理由`);
  }
  const globs = EXEMPT_NON_MODEL_FILES.map((e) => e.glob);
  for (const must of ["src/sandbox/server.ts", "src/sandbox/workspace.ts", "src/sandbox/fs-ops.ts", "src/sandbox/policy.ts", "src/screenshot/faces.ts"]) {
    assert.ok(globs.includes(must), `缺豁免 ${must}`);
  }
  const text = "const a = \"请分析这张图\";";
  assert.equal(scanSourceTextForEmbeddedPrompts("src/sandbox/server.ts", text, { allowEntries: [] }).length, 0);
  assert.equal(scanSourceTextForEmbeddedPrompts("src/screenshot/faces.ts", text, { allowEntries: [] }).length, 0);
});

test("棘轮白名单：每条 category 合法，且全仓扫描必须命中，否则报 staleAllowEntries", () => {
  const entries = loadAllowEntries();
  assert.ok(Array.isArray(entries));
  validateAllowEntries(entries);
  assert.ok(entries.length > 0, "当前基线应有登记条目");
  for (const e of entries) {
    assert.match(e.file, /^src\/.+\.ts$/, e.file);
    assert.match(e.sha1, /^[0-9a-f]{40}$/, e.file);
    assert.ok(e.reason.trim().length >= 6, `${e.file} 缺理由`);
    assert.ok(e.preview.length > 0 && e.preview.length <= 80, `${e.file} preview 长度`);
  }
  assert.throws(() => validateAllowEntries([{ ...entries[0]!, category: "prompt" }]), /category/);
  // 多余条目：文件不存在 / 字面量不存在都必须判过期
  const bogus = [
    { ...entries[0]!, file: "src/sandbox/server.ts", sha1: "0".repeat(40), preview: "x" },
  ];
  const report = scanEmbeddedPromptLiterals(new URL("../src", import.meta.url).pathname, { allowEntries: bogus });
  assert.equal(report.staleAllowEntries.length, 1);
});

test("全仓门禁：src/ 零未登记模型输入硬编码，且 allow.json 零过期条目", () => {
  const report = scanEmbeddedPromptLiterals(new URL("../src", import.meta.url).pathname);
  const detail = [
    ...report.unallowedViolations.map((v) => `UNALLOWED ${v.file}:${v.line} [${v.kind}] ${v.preview}`),
    ...report.staleAllowEntries.map((e) => `STALE ${e.file} [${e.category}] ${e.preview}`),
  ].join("\n");
  assert.equal(report.unallowedViolations.length + report.staleAllowEntries.length, 0, detail);
  // allow.json 不允许登记任何面向模型的提示词类别（category 已由 schema 限定），且文件确实存在
  assert.ok(readFileSync(new URL("./helpers/literal-guard.allow.json", import.meta.url), "utf8").includes("\"sha1\""));
  assert.ok(report.allowedHits >= loadAllowEntries().length);
});

test("类型级引用：AllowEntry 可作为只读记录使用", () => {
  const e: AllowEntry = { file: "src/x.ts", sha1: "a".repeat(40), category: "data", reason: "词表", preview: "p" };
  assert.equal(e.category, "data");
});
