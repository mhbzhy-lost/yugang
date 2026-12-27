import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as context from "../src/index.ts";

const SRC_DIR = fileURLToPath(new URL("../src/", import.meta.url));

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

test("包内源码全部相对导入、零 src/ 反向依赖、零第三方与 Node 内建依赖", () => {
  const files = listSourceFiles(SRC_DIR);
  assert.ok(files.length >= 6);
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
      const spec = m[1];
      assert.ok(spec.startsWith("./"), `${file}: non-relative import ${spec}`);
      assert.ok(spec.endsWith(".ts"), `${file}: import must keep .ts extension ${spec}`);
      assert.ok(!spec.includes(".."), `${file}: escaping the package ${spec}`);
      assert.doesNotMatch(spec, /(^|\/)src\//, `${file}: reverse src/ import ${spec}`);
    }
  }
});

test("包内源码零 IO 与零运行时全局", () => {
  for (const file of listSourceFiles(SRC_DIR)) {
    const code = readFileSync(file, "utf8");
    const ioPatterns = ["\\bnode:", "\\brequire\\(", "\\bprocess\\.", "\\bglobalThis\\b", "\\bBuffer\\b", "\\bBun\\b", "\\bDeno\\b", "\\bfetch\\(", "\\bdeno\\b"];
    for (const pat of ioPatterns) {
      assert.doesNotMatch(code, new RegExp(pat), `${file} matches ${pat}`);
    }
  }
});

test("包内源码零硬编码 CJK 文案", () => {
  for (const file of listSourceFiles(SRC_DIR)) {
    const code = readFileSync(file, "utf8");
    const stripped = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    assert.doesNotMatch(stripped, /\p{Script=Han}/u, `${file} has hardcoded Chinese`);
  }
});

test("index 导出计划约定的全部接口", () => {
  const names = [
    "createSocialStateTracker", "validateSituationBrief", "buildFallbackBrief", "renderSelfUtteranceFeedback",
    "renderSpeakerUserPrompt", "parseSpeakerOutput", "wrapSystemReminder", "appendHostTailLine",
    "SYSTEM_REMINDER_OPEN", "SYSTEM_REMINDER_CLOSE",
  ];
  const exported = context as unknown as Record<string, unknown>;
  for (const name of names) {
    const expected = name.startsWith("SYSTEM") ? "string" : "function";
    assert.equal(typeof exported[name], expected, name);
  }
});
