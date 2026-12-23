import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxLimits } from "../src/sandbox/types.ts";
import { HOST_MEDIA_SUBDIRS, SandboxFsError, WorkspaceManager, measureWorkspaceUsage, resolveWorkspacePath } from "../src/sandbox/workspace.ts";
import {
  hasNestedQuantifier,
  sandboxEditFile,
  sandboxGrepFiles,
  sandboxReadFile,
  sandboxWriteFile,
} from "../src/sandbox/fs-ops.ts";

const TEST_LIMITS: SandboxLimits = {
  defaultTimeoutMs: 5000,
  maxTimeoutMs: 10000,
  maxOutputBytes: 4096,
  maxScriptBytes: 16384,
  maxFiles: 8,
  maxConcurrent: 2,
  maxWorkspaceBytes: 4096,
  maxWorkspaceFiles: 4,
  workspaceTtlMs: 60_000,
  maxSessions: 2,
  maxReadBytes: 256,
  maxImportBytes: 262_144,
};

const SID_A = "qq_group_1001";

test("write / read / edit / grep 基本工作流与分段截断", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-ws-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));

  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  const w = sandboxWriteFile(ws, { path: "scripts/solve.py", content: "x = 1\ny = 2\nprint(x + y)\n" }, TEST_LIMITS, manager);
  assert.equal(w.path, "scripts/solve.py");
  assert.ok(w.bytes > 0);

  const r1 = sandboxReadFile(ws.dir, { path: "scripts/solve.py", startLine: 2, endLine: 3 }, TEST_LIMITS);
  assert.equal(r1.startLine, 2);
  assert.equal(r1.endLine, 3);
  assert.equal(r1.totalLines, 4);
  assert.equal(r1.content, "y = 2\nprint(x + y)");
  assert.equal(r1.truncated, false);

  const e1 = sandboxEditFile(
    ws,
    { path: "scripts/solve.py", oldText: "y = 2", newText: "y = 40" },
    TEST_LIMITS,
    manager,
  );
  assert.equal(e1.replacements, 1);

  assert.throws(
    () => sandboxEditFile(ws, { path: "scripts/solve.py", oldText: "not-here", newText: "z" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "edit_not_found",
  );

  sandboxWriteFile(ws, { path: "dup.txt", content: "foo\nfoo\nbar\n" }, TEST_LIMITS, manager);
  assert.throws(
    () => sandboxEditFile(ws, { path: "dup.txt", oldText: "foo", newText: "baz" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "edit_ambiguous",
  );
  const eAll = sandboxEditFile(
    ws,
    { path: "dup.txt", oldText: "foo", newText: "baz", replaceAll: true },
    TEST_LIMITS,
    manager,
  );
  assert.equal(eAll.replacements, 2);

  const g1 = sandboxGrepFiles(ws.dir, { pattern: "y = 40" }, TEST_LIMITS);
  assert.equal(g1.matches.length, 1);
  assert.equal(g1.matches[0]?.path, "scripts/solve.py");
  assert.equal(g1.matches[0]?.line, 2);

  const g2 = sandboxGrepFiles(ws.dir, { pattern: "baz", path: "dup.txt", maxMatches: 1 }, TEST_LIMITS);
  assert.equal(g2.matches.length, 1);
  assert.equal(g2.truncated, true);
});

test("路径逃逸与符号链接穿越全部被机械拒绝或跳过", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-sym-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-sb-out-"));
  t.after(() => {
    rmSync(workRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const secretFile = join(outside, "secret.txt");
  writeFileSync(secretFile, "TOP_SECRET_DATA\n", "utf8");

  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  for (const bad of ["../escape.txt", "/etc/passwd", "a/\0b", ""]) {
    assert.throws(
      () => resolveWorkspacePath(ws.dir, bad, { allowMissing: true }),
      (err: unknown) => err instanceof SandboxFsError && err.code === "bad_path",
    );
  }

  // 在工作区内制造指向外部文件与外部目录的 symlink
  symlinkSync(secretFile, join(ws.dir, "leak.txt"));
  symlinkSync(outside, join(ws.dir, "outlink"));

  assert.throws(
    () => sandboxReadFile(ws.dir, { path: "leak.txt" }, TEST_LIMITS),
    (err: unknown) => err instanceof SandboxFsError && err.code === "symlink_blocked",
  );
  assert.throws(
    () => sandboxWriteFile(ws, { path: "leak.txt", content: "overwrite" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "symlink_blocked",
  );
  assert.throws(
    () => sandboxEditFile(ws, { path: "leak.txt", oldText: "TOP", newText: "X" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "symlink_blocked",
  );
  assert.throws(
    () => sandboxWriteFile(ws, { path: "outlink/pwn.txt", content: "x" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "symlink_blocked",
  );

  // grep 必须跳过 symlink，不泄露外部内容
  const grepRes = sandboxGrepFiles(ws.dir, { pattern: "TOP_SECRET" }, TEST_LIMITS);
  assert.equal(grepRes.matches.length, 0);
});

test("ReDoS 嵌套量词/交替分支/反向引用/可选链拦截与二进制及超大文件拒绝", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-redos-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));

  assert.equal(hasNestedQuantifier("(a+)+$"), true);
  assert.equal(hasNestedQuantifier("([a-z]*)*b"), true);
  assert.equal(hasNestedQuantifier("(a|aa)+$"), true);
  assert.equal(hasNestedQuantifier("(?:a|a?)*$"), true);
  assert.equal(hasNestedQuantifier("(a)\\1+"), true);
  assert.equal(hasNestedQuantifier("a?a?a?a?a?a?a?a"), true);
  assert.equal(hasNestedQuantifier("^[a-z0-9]+$"), false);

  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  writeFileSync(join(ws.dir, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(ws.dir, "huge.txt"), "A".repeat(TEST_LIMITS.maxScriptBytes + 100), "utf8");

  for (const badRegex of ["(a+)+$", "(a|aa)+$", "(?:a|a?)+$"]) {
    assert.throws(
      () => sandboxGrepFiles(ws.dir, { pattern: badRegex, isRegex: true }, TEST_LIMITS),
      (err: unknown) => err instanceof SandboxFsError && err.code === "invalid_regex",
    );
  }
  assert.throws(
    () => sandboxEditFile(ws, { path: "huge.txt", oldText: "A", newText: "B" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "quota_exceeded",
  );
  assert.throws(
    () => sandboxReadFile(ws.dir, { path: "bin.dat" }, TEST_LIMITS),
    (err: unknown) => err instanceof SandboxFsError && err.code === "binary_file",
  );
  // grep 跳过二进制文件不报错
  const g = sandboxGrepFiles(ws.dir, { pattern: "a" }, TEST_LIMITS);
  assert.equal(g.matches.length, 0);
});

test("配额限制与 TTL/LRU 仅清内存 Map 绝不误删持久化会话目录", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-quota-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));

  let nowMs = 1_000_000;
  const manager = new WorkspaceManager({
    workRoot,
    limits: TEST_LIMITS,
    now: () => nowMs,
  });

  const wsA = manager.ensureSession("qq_group_1001");
  nowMs += 1000;
  const wsB = manager.ensureSession("qq_group_1002");
  assert.notEqual(wsA.dir, wsB.dir);

  // 单会话字节上限 4096
  assert.throws(
    () => sandboxWriteFile(wsA, { path: "big.txt", content: "x".repeat(5000) }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "quota_exceeded",
  );

  // 文件数上限 4
  for (let i = 0; i < 4; i++) {
    sandboxWriteFile(wsA, { path: `f${i}.txt`, content: "ok" }, TEST_LIMITS, manager);
  }
  assert.throws(
    () => sandboxWriteFile(wsA, { path: "f4.txt", content: "overflow" }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "quota_exceeded",
  );

  // 标记 A 为活跃，创建第 3 个会话（maxSessions=2）时 LRU 仅淘汰内存句柄，绝不删 wsB 持久化目录
  sandboxWriteFile(wsB, { path: "keep.txt", content: "persist" }, TEST_LIMITS, manager);
  manager.markActive("qq_group_1001");
  nowMs += 1000;
  const wsC = manager.ensureSession("qq_group_1003");
  assert.equal(existsSync(wsA.dir), true);
  assert.equal(existsSync(wsB.dir), true, "LRU 淘汰绝不得 rmSync 持久化会话目录");
  assert.equal(readFileSync(join(wsB.dir, "keep.txt"), "utf8"), "persist");
  assert.equal(existsSync(wsC.dir), true);
  manager.markIdle("qq_group_1001");

  // 超过 TTL 后 cleanupExpired 仅清理内存 Map，绝不删持久化目录
  nowMs += TEST_LIMITS.workspaceTtlMs + 1;
  const removed = manager.cleanupExpired(nowMs);
  assert.equal(removed, 2);
  assert.equal(existsSync(wsA.dir), true, "TTL 清理绝不得 rmSync 持久化会话目录");
  assert.equal(existsSync(wsC.dir), true, "TTL 清理绝不得 rmSync 持久化会话目录");
});

test("宿主媒体顶层子目录（inbound / screenshots 等）不计入沙盒配额：写入照常成功，沙盒自产文件超限仍抛 quota_exceeded", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-hostmedia-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  // 宿主写入并保留 7 天的媒体：单文件就远超 maxWorkspaceBytes=4096，文件数也远超 maxWorkspaceFiles=4
  const huge = Buffer.alloc(TEST_LIMITS.maxWorkspaceBytes * 4, 0x89);
  for (const dir of HOST_MEDIA_SUBDIRS) {
    mkdirSync(join(ws.dir, dir), { recursive: true });
    for (let i = 0; i < 6; i++) writeFileSync(join(ws.dir, dir, `m${i}.bin`), huge);
  }

  // 1. 沙盒根目录 write / edit 不被宿主媒体误判
  const w = sandboxWriteFile(ws, { path: "scripts/solve.py", content: "x = 1\n" }, TEST_LIMITS, manager);
  assert.equal(w.path, "scripts/solve.py");
  const e = sandboxEditFile(ws, { path: "scripts/solve.py", oldText: "x = 1", newText: "x = 2" }, TEST_LIMITS, manager);
  assert.equal(e.replacements, 1);

  // 2. 直接写入宿主媒体目录（如 eh/）同样不计工作区总配额（单文件仍受 maxScriptBytes 约束）
  assert.doesNotThrow(() =>
    sandboxWriteFile(ws, { path: "eh/note.txt", content: "y".repeat(TEST_LIMITS.maxWorkspaceBytes) }, TEST_LIMITS, manager)
  );

  // 3. 沙盒自产文件按自身口径超限照常抛 quota_exceeded
  assert.throws(
    () => sandboxWriteFile(ws, { path: "big.txt", content: "x".repeat(TEST_LIMITS.maxWorkspaceBytes + 1) }, TEST_LIMITS, manager),
    (err: unknown) => err instanceof SandboxFsError && err.code === "quota_exceeded",
  );

  // 4. 计量确实排除了宿主媒体：只剩 1 个沙盒文件、十余字节
  const usage = measureWorkspaceUsage(ws.dir);
  assert.equal(usage.fileCount, 1);
  assert.ok(usage.totalBytes < 100, `沙盒自产字节应很小，实际 ${usage.totalBytes}`);
});
