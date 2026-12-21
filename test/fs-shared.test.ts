/**
 * fs 工具组共享内核的安全围栏单测（Wave 1 Group D Task 10；2026-12-21 阶段 ③ 审查 F-c0846dc40483 补齐 write 围栏）：
 *   • isBlockedRepoPath：凭据与备份按前缀 / 通配封禁（.env / .env.*、config/auth.json*、config/*.bak*）；
 *   • isUnsafeRegexPattern：嵌套量词与「含交替的分组被量词修饰」的 ReDoS 模式；
 *   • grep 内核：危险模式在触达正则引擎前拒绝，单行匹配前强制长度上限；
 *   • write 围栏：resolveWritable 只认 /tmp/yugang（仓库目录 / /etc / .. 越界一律 null）、fenceWritablePath 对草稿区内
 *     最终分量与中间目录的符号链接一律不跟随、WRITE_CAP 超限拒写、非主人轮 fs_locked，普通草稿正常落盘与覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { REPO_ROOT } from "../src/paths.ts";
import {
  ensureSandRoot,
  execRepoFsKernel,
  fenceWritablePath,
  isBlockedRepoPath,
  isUnsafeRegexPattern,
  resolveWritable,
  SAND_ROOT,
  WRITE_CAP,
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

// ── write 围栏（F-c0846dc40483）：write 是主人专属的通用写入能力，此前只有 grep 内核有围栏单测 ────────────────

function writeKernel(path: string, content: string, trigger: unknown = MASTER_TRIGGER): Promise<{ output: { type: string; text?: string }[] }> {
  return execRepoFsKernel("write", { args: { path, content }, conversationId: CONVERSATION_ID, trigger: trigger as never, deps: DEPS });
}

function rejects(promise: Promise<unknown>, message: string | undefined, label: string): Promise<void> {
  return assert.rejects(promise, (err: unknown) => err instanceof Error && err.message === message, label);
}

test("resolveWritable：相对路径落在 /tmp/yugang、绝对路径只认 /tmp/yugang；仓库目录 / /etc / .. 越界 / 前缀相似目录一律 null", () => {
  assert.deepEqual(resolveWritable("notes/draft.md"), { full: join(SAND_ROOT, "notes", "draft.md"), label: join(SAND_ROOT, "notes", "draft.md") });
  assert.deepEqual(resolveWritable("./a.txt"), { full: join(SAND_ROOT, "a.txt"), label: join(SAND_ROOT, "a.txt") });
  assert.deepEqual(resolveWritable(join(SAND_ROOT, "a.txt")), { full: join(SAND_ROOT, "a.txt"), label: join(SAND_ROOT, "a.txt") });
  for (const outside of [
    join(REPO_ROOT, "package.json"),
    join(REPO_ROOT, "src", "app", "rounds.ts"),
    join(REPO_ROOT, "config", "models.json"),
    "/etc/passwd",
    "/etc",
    "/tmp",
    "/",
    // 相对路径的 .. 越界：按 /tmp/yugang 解析后落到 /tmp/etc
    "../etc/passwd",
    // 绝对路径的 .. 越界：join 已归一化为 /tmp/escape.txt
    join(SAND_ROOT, "..", "escape.txt"),
    // 前缀相似但不是草稿区子路径
    "/tmp/yugang-evil/x.txt",
    "/tmp/yugangous/x.txt",
  ]) {
    assert.equal(resolveWritable(outside), null, `应拒绝：${outside}`);
  }
});

test("fenceWritablePath：草稿区内最终分量 / 中间目录的符号链接一律 link（不跟随、不写穿），.. 越界与已存在的凭据同名件一律拒绝，普通新件放行", (t) => {
  ensureSandRoot();
  const dir = mkdtempSync(join(SAND_ROOT, "yg-fs-fence-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "yg-fs-fence-outside-"));
  const outsideFile = join(outsideDir, "target.txt");
  writeFileSync(outsideFile, "secret");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  // 普通新件：祖先目录尚不存在 / 已存在目录下的新件都放行，real 为最近已存在祖先的 realpath
  const fresh = fenceWritablePath(SAND_ROOT, join(dir, "new", "draft.md"));
  assert.equal(fresh.ok, true);
  assert.equal(fresh.ok && fresh.real, realpathSync(dir), "目标不存在时 real 是最近已存在祖先的 realpath");
  assert.equal(fenceWritablePath(SAND_ROOT, join(dir, "draft.md")).ok, true);

  // 最终分量是符号链接：哪怕目标在草稿区内也不跟随
  writeFileSync(join(dir, "real.md"), "x");
  symlinkSync(join(dir, "real.md"), join(dir, "link-in.md"));
  assert.deepEqual(fenceWritablePath(SAND_ROOT, join(dir, "link-in.md")), { ok: false, reason: "link" });
  // 最终分量指向草稿区外 → link（绝不写穿到外面的 target.txt）
  symlinkSync(outsideFile, join(dir, "escape.txt"));
  assert.deepEqual(fenceWritablePath(SAND_ROOT, join(dir, "escape.txt")), { ok: false, reason: "link" });
  // 中间目录是符号链接（指向草稿区外）→ link，哪怕再往下是普通文件名
  symlinkSync(outsideDir, join(dir, "linkdir"));
  assert.deepEqual(fenceWritablePath(SAND_ROOT, join(dir, "linkdir", "x.txt")), { ok: false, reason: "link" });
  // 指向草稿区内的中间目录链接同样不跟随
  symlinkSync(dir, join(dir, "linkdir-in"));
  assert.deepEqual(fenceWritablePath(SAND_ROOT, join(dir, "linkdir-in", "x.txt")), { ok: false, reason: "link" });

  // .. 越界：按 root 相对走 ".." 落到草稿区之外（macOS 上 /tmp 自身是链接 → link；Linux 上最近祖先 realpath 在根外 → outside）
  assert.equal(fenceWritablePath(SAND_ROOT, resolve(SAND_ROOT, "..", "yg-fs-fence-escape.txt")).ok, false);
  // 草稿区内已存在的凭据同名件不可覆盖（isBlockedRepoPath 与 root 无关）
  writeFileSync(join(dir, ".env"), "probe");
  assert.equal(fenceWritablePath(SAND_ROOT, join(dir, ".env")).ok, false);
  // 根自身不可写
  assert.equal(fenceWritablePath(SAND_ROOT, SAND_ROOT).ok, false);
});

test("write 内核：仓库目录 / /etc / .. 越界拒写（fs_write_outside），草稿区内符号链接拒写（fs_link），已存在的凭据同名件不可覆盖，非主人轮 fs_locked；全部不落盘不写穿", async (t) => {
  const dir = mkdtempSync(join(SAND_ROOT, "yg-fs-write-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "yg-fs-write-outside-"));
  const outsideFile = join(outsideDir, "target.txt");
  writeFileSync(outsideFile, "secret");
  symlinkSync(outsideFile, join(dir, "escape.txt"));
  symlinkSync(outsideDir, join(dir, "linkdir"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  // 越界：仓库目录 / 系统目录 / 相对与绝对的 .. 逃逸 / 前缀相似目录 / 草稿区根本身
  for (const path of [
    join(REPO_ROOT, "package.json"),
    join(REPO_ROOT, "src", "app", "rounds.ts"),
    "/etc/passwd",
    "../etc/passwd",
    join(SAND_ROOT, "..", "yg-fs-write-escape.txt"),
    "/tmp/yugang-evil/x.txt",
    SAND_ROOT,
  ]) {
    await rejects(writeKernel(path, "pwned"), messages["fs_write_outside"], `应拒写：${path}`);
  }
  assert.equal(existsSync("/tmp/yg-fs-write-escape.txt"), false);
  assert.equal(existsSync("/tmp/etc/passwd"), false);
  assert.equal(existsSync("/tmp/yugang-evil"), false);
  assert.equal(readFileSync(join(REPO_ROOT, "package.json"), "utf8").includes("pwned"), false, "仓库文件不得被改写");

  // 符号链接：最终分量与中间目录都拒，且绝不写穿到草稿区外
  for (const path of [join(dir, "escape.txt"), join(dir, "linkdir", "x.txt")]) {
    await rejects(writeKernel(path, "pwned"), messages["fs_link"], `应拒写：${path}`);
  }
  assert.equal(readFileSync(outsideFile, "utf8"), "secret", "符号链接不得被写穿到草稿区外");
  assert.equal(existsSync(join(outsideDir, "x.txt")), false);

  // 草稿区内已存在的凭据同名件：围栏按 isBlockedRepoPath 拒绝覆盖（内容原样）
  writeFileSync(join(dir, ".env"), "probe");
  await rejects(writeKernel(join(dir, ".env"), "pwned"), messages["fs_write_outside"], "已存在的凭据同名件不得覆盖");
  assert.equal(readFileSync(join(dir, ".env"), "utf8"), "probe");

  // 非主人轮：身份闸先于一切
  await rejects(writeKernel(join(dir, "locked.txt"), "x", { mentionsBot: false, userId: "2002" }), messages["fs_locked"], "非主人应被身份闸拦下");
  assert.equal(existsSync(join(dir, "locked.txt")), false);
});

test("write 内核：超 WRITE_CAP 拒写（fs_too_big）且不落盘；恰好 WRITE_CAP 与普通草稿正常落盘、相对路径按 /tmp/yugang 解析、覆盖写生效", async (t) => {
  const dir = mkdtempSync(join(SAND_ROOT, "yg-fs-write-cap-"));
  const relRoot = `yg-fs-write-rel-${process.pid}`;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(SAND_ROOT, relRoot), { recursive: true, force: true });
  });

  const big = join(dir, "big.txt");
  await rejects(writeKernel(big, "x".repeat(WRITE_CAP + 1)), messages["fs_too_big"], "超限内容应拒写");
  assert.equal(existsSync(big), false, "超限内容绝不落盘");
  // 边界：恰好 WRITE_CAP 可写
  assert.equal(textOf(await writeKernel(join(dir, "exact.txt"), "y".repeat(WRITE_CAP))), "ok");
  assert.equal(statSync(join(dir, "exact.txt")).size, WRITE_CAP);

  // 相对路径按 /tmp/yugang 解析，多级目录自动创建；绝对路径覆盖写生效
  const rel = join(relRoot, "notes", "draft.md");
  assert.equal(textOf(await writeKernel(rel, "# 初稿\n")), "ok");
  assert.equal(readFileSync(join(SAND_ROOT, rel), "utf8"), "# 初稿\n");
  assert.equal(textOf(await writeKernel(join(SAND_ROOT, rel), "# 二稿\n")), "ok");
  assert.equal(readFileSync(join(SAND_ROOT, rel), "utf8"), "# 二稿\n");
  // 中文等多字节字符按 UTF-16 码元计（与 content.length 同口径），不受字节数影响
  assert.equal(textOf(await writeKernel(join(dir, "cjk.txt"), "鱼".repeat(1000))), "ok");
  assert.equal(readFileSync(join(dir, "cjk.txt"), "utf8"), "鱼".repeat(1000));
});
