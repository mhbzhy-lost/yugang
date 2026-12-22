import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxLimits } from "../src/sandbox/types.ts";
import { SandboxFsError, WorkspaceManager, resolveWorkspacePath } from "../src/sandbox/workspace.ts";
import {
  hasNestedQuantifier,
  resolveMaxImportBytes,
  sandboxEditFile,
  sandboxGrepFiles,
  sandboxReadBinaryFile,
  sandboxReadFile,
  sandboxWriteBinaryFile,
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

/** 二进制测试用：工作区 1 MiB、单文件 256 KiB，maxScriptBytes 仍为 16 KiB。 */
const BINARY_LIMITS: SandboxLimits = {
  ...TEST_LIMITS,
  maxWorkspaceBytes: 1_048_576,
  maxWorkspaceFiles: 32,
  maxImportBytes: 262_144,
};

const SID_A = "aaaaaaaaaaaaaaaa";
const SID_B = "bbbbbbbbbbbbbbbb";
const SID_C = "cccccccccccccccc";

const isFsError =
  (code: string) =>
  (err: unknown): boolean =>
    err instanceof SandboxFsError && err.code === code;

/** 模拟 PNG：文件签名 + IHDR 长度（含 NUL 字节）+ 确定性伪随机载荷，确保按原始字节而非文本处理。 */
function makePngLikeBytes(total: number): Buffer {
  const buf = Buffer.alloc(total);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).copy(buf);
  for (let i = 12; i < total; i++) buf[i] = (Math.imul(i, 2654435761) >>> 24) & 0xff;
  return buf;
}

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

test("二进制 write/read 往返字节一致，单文件上限与工作区总配额分别封顶", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-bin-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));
  const manager = new WorkspaceManager({ workRoot, limits: BINARY_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  // 64 KiB（> maxScriptBytes 16 KiB）含 NUL 字节的二进制文件：二进制端点原样落盘，文本读取端点仍判 binary_file
  const png = makePngLikeBytes(64 * 1024);
  const written = sandboxWriteBinaryFile(ws, { path: "charts/plot.png", data: png }, BINARY_LIMITS, manager);
  assert.deepEqual({ path: written.path, bytes: written.bytes }, { path: "charts/plot.png", bytes: png.byteLength });
  assert.ok(readFileSync(join(ws.dir, "charts/plot.png")).equals(png));
  const read = sandboxReadBinaryFile(ws.dir, { path: "charts/plot.png" }, BINARY_LIMITS);
  assert.equal(read.path, "charts/plot.png");
  assert.equal(read.bytes, png.byteLength);
  assert.ok(Buffer.isBuffer(read.data) && read.data.equals(png));
  assert.throws(() => sandboxReadFile(ws.dir, { path: "charts/plot.png" }, BINARY_LIMITS), isFsError("binary_file"));

  // 恰好等于 maxImportBytes 的文件可通过
  const edge = makePngLikeBytes(BINARY_LIMITS.maxImportBytes);
  const writtenEdge = sandboxWriteBinaryFile(ws, { path: "edge.bin", data: edge }, BINARY_LIMITS, manager);
  assert.equal(writtenEdge.bytes, BINARY_LIMITS.maxImportBytes);
  assert.ok(sandboxReadBinaryFile(ws.dir, { path: "edge.bin" }, BINARY_LIMITS).data.equals(edge));

  // 超过 maxImportBytes → quota_exceeded 且不落盘
  assert.throws(
    () =>
      sandboxWriteBinaryFile(
        ws,
        { path: "over.bin", data: Buffer.alloc(BINARY_LIMITS.maxImportBytes + 1) },
        BINARY_LIMITS,
        manager,
      ),
    isFsError("quota_exceeded"),
  );
  assert.equal(existsSync(join(ws.dir, "over.bin")), false);
  // 原子写失败不得残留临时文件
  assert.deepEqual(
    readdirSync(ws.dir).filter((name) => name.startsWith(".sb-tmp-")),
    [],
  );

  // 未超单文件上限但超过工作区总配额（TEST_LIMITS: 4096 字节）→ quota_exceeded
  const tightManager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const wsTight = tightManager.ensureSession(SID_B);
  assert.throws(
    () => sandboxWriteBinaryFile(wsTight, { path: "big.bin", data: makePngLikeBytes(5000) }, TEST_LIMITS, tightManager),
    isFsError("quota_exceeded"),
  );
  assert.equal(existsSync(join(wsTight.dir, "big.bin")), false);
  sandboxWriteBinaryFile(wsTight, { path: "ok.bin", data: makePngLikeBytes(4000) }, TEST_LIMITS, tightManager);
  assert.equal(statSync(join(wsTight.dir, "ok.bin")).size, 4000);

  // 非 Buffer 入参直接拒绝
  assert.throws(
    () =>
      sandboxWriteBinaryFile(
        ws,
        { path: "x.bin", data: "not-bytes" as unknown as Buffer },
        BINARY_LIMITS,
        manager,
      ),
    isFsError("bad_path"),
  );
});

test("二进制读取拒绝缺失/目录/符号链接/非普通文件/超限文件，文本写入仍受 maxScriptBytes 约束", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-bin2-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-sb-out2-"));
  t.after(() => {
    rmSync(workRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const manager = new WorkspaceManager({ workRoot, limits: BINARY_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "missing.png" }, BINARY_LIMITS), isFsError("not_found"));
  mkdirSync(join(ws.dir, "dir"));
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "dir" }, BINARY_LIMITS), isFsError("is_directory"));
  writeFileSync(join(outside, "secret.bin"), makePngLikeBytes(64));
  symlinkSync(join(outside, "secret.bin"), join(ws.dir, "leak.png"));
  symlinkSync(outside, join(ws.dir, "outdir"));
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "leak.png" }, BINARY_LIMITS), isFsError("symlink_blocked"));
  assert.throws(
    () => sandboxReadBinaryFile(ws.dir, { path: "outdir/secret.bin" }, BINARY_LIMITS),
    isFsError("symlink_blocked"),
  );
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "../secret.bin" }, BINARY_LIMITS), isFsError("bad_path"));
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: outside }, BINARY_LIMITS), isFsError("bad_path"));
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "  " }, BINARY_LIMITS), isFsError("bad_path"));

  // 磁盘上被外部直接写入的超限文件 → quota_exceeded（读取端必须自校验大小）
  writeFileSync(join(ws.dir, "huge.bin"), Buffer.alloc(BINARY_LIMITS.maxImportBytes + 1));
  assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "huge.bin" }, BINARY_LIMITS), isFsError("quota_exceeded"));

  // 非普通文件（FIFO）：open 不得阻塞等待写端，应直接拒绝
  try {
    execFileSync("mkfifo", [join(ws.dir, "pipe")]);
  } catch {
    t.diagnostic("mkfifo 不可用，跳过 FIFO 用例");
  }
  if (existsSync(join(ws.dir, "pipe"))) {
    assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "pipe" }, BINARY_LIMITS), isFsError("bad_path"));
  }

  // 文本写入端点仍受 maxScriptBytes 约束（二进制路径不受其限制）
  assert.throws(
    () => sandboxWriteFile(ws, { path: "big.txt", content: "x".repeat(TEST_LIMITS.maxScriptBytes + 1) }, BINARY_LIMITS, manager),
    isFsError("quota_exceeded"),
  );
  assert.equal(existsSync(join(ws.dir, "big.txt")), false);
});

test("resolveMaxImportBytes 对未声明 maxImportBytes 的旧策略回退 min(maxWorkspaceBytes, 16 MiB)", () => {
  assert.equal(resolveMaxImportBytes(BINARY_LIMITS), 262_144);
  const { maxImportBytes: _omitted, ...legacy } = TEST_LIMITS;
  assert.equal(resolveMaxImportBytes(legacy as SandboxLimits), TEST_LIMITS.maxWorkspaceBytes);
  assert.equal(resolveMaxImportBytes({ ...legacy, maxWorkspaceBytes: 33_554_432 } as SandboxLimits), 16_777_216);

  // 旧夹具（无 maxImportBytes）仍可执行二进制写入，且上限即 maxWorkspaceBytes
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-bin3-"));
  const manager = new WorkspaceManager({ workRoot, limits: legacy as SandboxLimits, isolateUid: false });
  try {
    const ws = manager.ensureSession(SID_A);
    const ok = sandboxWriteBinaryFile(
      ws,
      { path: "legacy.bin", data: makePngLikeBytes(TEST_LIMITS.maxWorkspaceBytes) },
      legacy as SandboxLimits,
      manager,
    );
    assert.equal(ok.bytes, TEST_LIMITS.maxWorkspaceBytes);
    assert.throws(
      () =>
        sandboxWriteBinaryFile(
          ws,
          { path: "over.bin", data: Buffer.alloc(TEST_LIMITS.maxWorkspaceBytes + 1) },
          legacy as SandboxLimits,
          manager,
        ),
      isFsError("quota_exceeded"),
    );
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test("二进制读取在 open 阶段遇到 unix socket / 无权限文件等特殊文件按 bad_path 拒绝，不冒泡 500", async (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-openerr-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));
  const manager = new WorkspaceManager({ workRoot, limits: BINARY_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  // unix domain socket：open 报 ENXIO（Linux）或 EOPNOTSUPP（macOS 上甚至没有错误名）
  const sockPath = join(ws.dir, "app.sock");
  const server = createServer();
  await new Promise<void>((ok, ko) => {
    server.once("error", ko);
    server.listen(sockPath, () => ok());
  });
  try {
    assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "app.sock" }, BINARY_LIMITS), isFsError("bad_path"));
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }

  // 无读权限的普通文件：EACCES → bad_path（root 不受权限约束，跳过）
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const locked = join(ws.dir, "locked.bin");
    writeFileSync(locked, makePngLikeBytes(16));
    chmodSync(locked, 0o000);
    try {
      assert.throws(() => sandboxReadBinaryFile(ws.dir, { path: "locked.bin" }, BINARY_LIMITS), isFsError("bad_path"));
    } finally {
      chmodSync(locked, 0o600);
    }
    assert.ok(sandboxReadBinaryFile(ws.dir, { path: "locked.bin" }, BINARY_LIMITS).data.equals(makePngLikeBytes(16)));
  } else {
    t.diagnostic("以 root 运行，跳过 EACCES 用例");
  }
});
