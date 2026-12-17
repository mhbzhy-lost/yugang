/**
 * fs 工具组共享内核的安全围栏单测（Wave 1 Group D Task 10）：
 *   • isBlockedRepoPath：凭据与备份按前缀 / 通配封禁（.env / .env.*、config/auth.json*、config/*.bak*）；
 *   • isUnsafeRegexPattern：嵌套量词与「含交替的分组被量词修饰」的 ReDoS 模式；
 *   • grep 内核：危险模式在触达正则引擎前拒绝，单行匹配前强制长度上限。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { REPO_ROOT } from "../src/paths.ts";
import {
  ensureSandRoot,
  execRepoFsKernel,
  isBlockedRepoPath,
  isUnsafeRegexPattern,
  SAND_ROOT,
} from "../src/tools/fs-shared.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);
const messages = prompts.messages;

const MASTER = "1001";
const CONVERSATION_ID = "conv-fs-shared";
const DEPS = { master: MASTER, prompts } as never;
const MASTER_TRIGGER = { mentionsBot: false, userId: MASTER } as never;

function textOf(result: { output: { type: string; text?: string }[] }): string {
  return result.output.map((item) => item.text ?? "").join("\n");
}

test("isBlockedRepoPath：凭据与备份按前缀 / 通配封禁（.env / .env.*、config/auth.json*、config/*.bak*）", () => {
  const blocked = [
    // 原有精确匹配保持不变
    ".env",
    "config/auth.json",
    // .env.*（任意层级）
    ".env.local",
    ".env.production",
    ".env.example",
    "docker/.env",
    "config/.env.test",
    // config/ 下（含子目录）的 auth.json* 与任意 *.bak* 备份
    "config/auth.json.bak-20261114",
    "config/auth.json.tmp",
    "config/cliproxyapi/auth.json.bak",
    "config/models.bak",
    "config/models.json.bak-20261114",
    "config/fish.config.bak-3",
    "config/sandbox/config.json.bak",
  ];
  for (const rel of blocked) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), true, `应封禁：${rel}`);
  }

  const allowed = [
    "package.json",
    "config/models.json",
    "config/models.example.json",
    "config/sandbox/config.json",
    "config/cliproxyapi.example.yaml",
    "src/env.ts",
    "env/README.md",
    ".environment-notes.md",
    ".envrc",
    "src/config/env.ts",
  ];
  for (const rel of allowed) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), false, `应放行：${rel}`);
  }
  // 规则与 root 无关：草稿区里的同名备份同样封禁；根自身不封
  assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, "config", "auth.json.bak")), true);
  assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, "notes", ".env.production")), true);
  assert.equal(isBlockedRepoPath(REPO_ROOT, REPO_ROOT), false);
});

test("isBlockedRepoPath：凭据与备份按小写折叠封禁（F-02f50bcde128）——大小写不敏感卷上 .ENV / CONFIG/AUTH.JSON 不得绕过", () => {
  // macOS 宿主 APFS 大小写不敏感，经 bind mount 进容器后 .ENV 与 .env 是同一个文件：判定必须按折叠口径
  const blocked = [
    ".ENV",
    ".Env.Local",
    "DOCKER/.ENV.PRODUCTION",
    "CONFIG/AUTH.JSON",
    "Config/Auth.JSON.BAK-20261114",
    "Config/models.BAK",
    "config/MODELS.JSON.BAK",
  ];
  for (const rel of blocked) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), true, `应封禁：${rel}`);
    assert.equal(isBlockedRepoPath(SAND_ROOT, join(SAND_ROOT, rel)), true, `草稿区同样封禁：${rel}`);
  }
  // 折叠只用于判定：不含凭据关键字的普通文件（即便大小写撞上 config / environment 字样）照常放行
  for (const rel of ["src/Environment.md", "CONFIG/README.md", "config/sandbox/CONFIG.JSON", "Config/models.example.json"]) {
    assert.equal(isBlockedRepoPath(REPO_ROOT, join(REPO_ROOT, rel)), false, `应放行：${rel}`);
  }
});

test("isUnsafeRegexPattern：嵌套量词与「含交替的分组被量词修饰」一律拒绝", () => {
  const unsafe = [
    // 嵌套量词（原有）
    "(a+)+b",
    "(a*)*",
    "([a-z]+)+",
    // 含顶层 | 的分组被 + / * / { 修饰
    "(a|aa)+b",
    "(a|aa)+$",
    "(x|y)*c",
    "(?:a|b){2,}",
    "(a+|b)*c",
    "(\\d|x)+",
    // 嵌套分组里的 | 同样算：外层分组被量词修饰即拒绝
    "((a|b))+",
    "(ab(c|d))+",
    "(ab(?:c|d))*e",
  ];
  for (const pattern of unsafe) {
    assert.equal(isUnsafeRegexPattern(pattern), true, `应拒绝：${pattern}`);
  }

  const safe = [
    "ab+c",
    "(a|b)c",
    "a|b",
    "a|aa+b",
    // 字符类内的 | 是字面量；转义的 \| 也是字面量
    "[a|b]+",
    "(a\\|b)+",
    "(abc)+",
    "(a|bc)\\s+",
    "^\\[图片#\\d+\\s",
    "\"name\": \"yugang\"",
  ];
  for (const pattern of safe) {
    assert.equal(isUnsafeRegexPattern(pattern), false, `应放行：${pattern}`);
  }
});

test("grep 内核：(a|aa)+b 等交替量词模式在触达正则引擎前即拒绝（< 200ms），超长行在单行匹配前被跳过", async (t) => {
  ensureSandRoot();
  const dir = mkdtempSync(join(SAND_ROOT, "yg-fs-shared-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 60 个 a 且没有 b：守卫失效时 (a|aa)+ 的回溯量呈斐波那契级增长
  writeFileSync(join(dir, "trap.txt"), `${"a".repeat(60)}\n`);
  // 第 1 行 404 字符（超过单行上限，含匹配词 LONG 也不得进入匹配）；第 2 行 254 字符照常命中
  writeFileSync(join(dir, "lines.txt"), `LONG${"x".repeat(400)}\n${"y".repeat(250)}MARK\n`);

  for (const pattern of ["(a|aa)+b", "(a|aa)+$", "(x|y)*c", "((a|b))+z"]) {
    const started = performance.now();
    await assert.rejects(
      () =>
        execRepoFsKernel("grep", {
          args: { pattern, path: dir },
          conversationId: CONVERSATION_ID,
          trigger: MASTER_TRIGGER,
          deps: DEPS,
        }),
      (err: unknown) => err instanceof Error && err.message === messages["grep_bad_regex"],
    );
    assert.ok(performance.now() - started < 200, `${pattern} 应在触达正则引擎前拒绝`);
  }

  const hit = await execRepoFsKernel("grep", {
    args: { pattern: "MARK|LONG", path: dir },
    conversationId: CONVERSATION_ID,
    trigger: MASTER_TRIGGER,
    deps: DEPS,
  });
  const text = textOf(hit);
  assert.match(text, /lines\.txt:2:/);
  assert.ok(!text.includes("lines.txt:1:"), "超长行必须在单行匹配前被跳过");
  assert.ok(!text.includes("trap.txt"), "不匹配的文件不得出现在结果里");

  // 非主人轮仍先被主人闸拦下（危险模式判定在主人闸之后）
  await assert.rejects(
    () =>
      execRepoFsKernel("grep", {
        args: { pattern: "(a|aa)+b", path: dir },
        conversationId: CONVERSATION_ID,
        trigger: { mentionsBot: false, userId: "2002" },
        deps: DEPS,
      }),
    (err: unknown) => err instanceof Error && err.message === messages["fs_locked"],
  );
});
