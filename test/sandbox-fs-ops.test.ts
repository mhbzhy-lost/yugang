import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxLimits } from "../src/sandbox/types.ts";
import { SandboxFsError, WorkspaceManager, resolveWorkspacePath } from "../src/sandbox/workspace.ts";
import {
  readRegularTextBounded,
  sandboxEditFile,
  sandboxGrepFiles,
  sandboxReadFile,
  sandboxWriteBinaryFile,
  sandboxWriteFile,
  writeTmpFileExclusive,
} from "../src/sandbox/fs-ops.ts";

const TEST_LIMITS: SandboxLimits = {
  defaultTimeoutMs: 5000,
  maxTimeoutMs: 10000,
  maxOutputBytes: 4096,
  maxScriptBytes: 16384,
  maxFiles: 8,
  maxConcurrent: 2,
  maxWorkspaceBytes: 1_048_576,
  maxWorkspaceFiles: 32,
  workspaceTtlMs: 60_000,
  maxSessions: 2,
  maxReadBytes: 256,
  maxImportBytes: 262_144,
};

const SID_A = "aaaaaaaaaaaaaaaa";
const SECRET = "TOP_SECRET_DATA";

const isFsError =
  (code: string) =>
  (err: unknown): boolean =>
    err instanceof SandboxFsError && err.code === code;

/** 同步调用耗时硬上限（毫秒）：FIFO 等阻塞型缺陷会卡死整个进程，只能在返回后度量耗时。 */
function expectFast<T>(fn: () => T, maxMs = 200): T {
  const t0 = process.hrtime.bigint();
  const out = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < maxMs, `同步调用耗时 ${ms.toFixed(1)}ms，超过 ${maxMs}ms 上限（疑似阻塞）`);
  return out;
}

function tmpRoots(t: { after: (fn: () => void) => void }): { workRoot: string; outside: string } {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-fsops-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-sb-fsops-out-"));
  t.after(() => {
    rmSync(workRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  return { workRoot, outside };
}

function listTmpFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.startsWith(".sb-tmp-"));
  } catch {
    return [];
  }
}

test("无写端 FIFO：路径围栏与文本 read / edit / write 均在 200ms 内以 bad_path 拒绝，grep 跳过而不阻塞", (t) => {
  const { workRoot } = tmpRoots(t);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);

  const fifoPath = join(ws.dir, "pipe");
  try {
    execFileSync("mkfifo", [fifoPath]);
  } catch {
    t.diagnostic("mkfifo 不可用，跳过 FIFO 用例");
    return;
  }
  assert.ok(existsSync(fifoPath));

  // 第一层：路径围栏
  assert.throws(
    () => expectFast(() => resolveWorkspacePath(ws.dir, "pipe", { allowMissing: false, allowDir: false })),
    isFsError("bad_path"),
  );
  // 文本端点：read / edit / write 全部同步快速拒绝
  assert.throws(() => expectFast(() => sandboxReadFile(ws.dir, { path: "pipe" }, TEST_LIMITS)), isFsError("bad_path"));
  assert.throws(
    () => expectFast(() => sandboxEditFile(ws, { path: "pipe", oldText: "x", newText: "y" }, TEST_LIMITS, manager)),
    isFsError("bad_path"),
  );
  assert.throws(
    () => expectFast(() => sandboxWriteFile(ws, { path: "pipe", content: "x" }, TEST_LIMITS, manager)),
    isFsError("bad_path"),
  );
  // 第二层：绕过路径围栏直接打开（模拟围栏校验后被换成 FIFO 的 TOCTOU），O_NONBLOCK + fstat 必须拒绝而非挂死
  assert.throws(() => expectFast(() => readRegularTextBounded(fifoPath, "pipe", 1024)), isFsError("bad_path"));

  // grep：目录遍历跳过 FIFO；以 FIFO 为目标时零匹配且不阻塞
  sandboxWriteFile(ws, { path: "note.txt", content: "anything here\n" }, TEST_LIMITS, manager);
  const g1 = expectFast(() => sandboxGrepFiles(ws.dir, { pattern: "anything" }, TEST_LIMITS));
  assert.equal(g1.matches.length, 1);
  assert.equal(g1.matches[0]?.path, "note.txt");
  const g2 = expectFast(() => sandboxGrepFiles(ws.dir, { pattern: "anything", path: "pipe" }, TEST_LIMITS));
  assert.equal(g2.matches.length, 0);

  // 被拒的写入不得留下临时文件，FIFO 原样保留
  assert.deepEqual(listTmpFiles(ws.dir), []);
  assert.ok(existsSync(fifoPath));
});

test("文本 read / edit / grep 统一走 O_NOFOLLOW：最终分量软链即使绕过路径围栏也不跟随读取", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const secretPath = join(outside, "secret.txt");
  writeFileSync(secretPath, `${SECRET}\n`, "utf8");
  writeFileSync(join(outside, "nested.txt"), `${SECRET}\n`, "utf8");

  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  symlinkSync(secretPath, join(ws.dir, "leak.txt"));
  symlinkSync(outside, join(ws.dir, "outlink"));
  sandboxWriteFile(ws, { path: "plain.txt", content: "plain line\n" }, TEST_LIMITS, manager);

  // 路径围栏层
  assert.throws(() => sandboxReadFile(ws.dir, { path: "leak.txt" }, TEST_LIMITS), isFsError("symlink_blocked"));
  assert.throws(
    () => sandboxEditFile(ws, { path: "leak.txt", oldText: SECRET, newText: "X" }, TEST_LIMITS, manager),
    isFsError("symlink_blocked"),
  );
  assert.throws(() => sandboxGrepFiles(ws.dir, { pattern: SECRET, path: "leak.txt" }, TEST_LIMITS), isFsError("symlink_blocked"));
  assert.throws(() => sandboxGrepFiles(ws.dir, { pattern: SECRET, path: "outlink" }, TEST_LIMITS), isFsError("symlink_blocked"));

  // open 层（模拟围栏校验后最终分量被换成软链）：ELOOP → symlink_blocked，绝不读出外部内容
  assert.throws(() => readRegularTextBounded(join(ws.dir, "leak.txt"), "leak.txt", 4096), isFsError("symlink_blocked"));

  // grep 遍历不跟随软链文件与软链目录，只命中真实普通文件
  const g = sandboxGrepFiles(ws.dir, { pattern: "plain|SECRET", isRegex: true }, TEST_LIMITS);
  assert.deepEqual(
    g.matches.map((m) => m.path),
    ["plain.txt"],
  );
  // 外部文件内容未被改写
  assert.equal(readFileSync(secretPath, "utf8"), `${SECRET}\n`);
});

/** 在 assertWriteQuota（路径围栏之后、落盘之前）模拟会话 UID 抢先动手。 */
function racingManager(workRoot: string, swap: () => void): WorkspaceManager {
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const orig = manager.assertWriteQuota.bind(manager);
  let done = false;
  manager.assertWriteQuota = (wsDir: string, targetAbsPath: string, nextBytes: number) => {
    orig(wsDir, targetAbsPath, nextBytes);
    if (!done) {
      done = true;
      swap();
    }
  };
  return manager;
}

test("atomicWriteFile：围栏校验后父目录被替换为软链时拒绝落盘（write / edit / write-binary）", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const victimDir = join(outside, "victim");
  mkdirSync(victimDir);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  mkdirSync(join(ws.dir, "sub"));
  sandboxWriteFile(ws, { path: "sub/edit.txt", content: "hello\n" }, TEST_LIMITS, manager);

  const swapSub = () => {
    rmSync(join(ws.dir, "sub"), { recursive: true, force: true });
    symlinkSync(victimDir, join(ws.dir, "sub"));
  };

  assert.throws(
    () => sandboxWriteFile(ws, { path: "sub/a.txt", content: "pwned" }, TEST_LIMITS, racingManager(workRoot, swapSub)),
    isFsError("symlink_blocked"),
  );
  assert.throws(
    () =>
      sandboxEditFile(
        ws,
        { path: "sub/edit.txt", oldText: "hello", newText: "pwned" },
        TEST_LIMITS,
        racingManager(workRoot, swapSub),
      ),
    isFsError("symlink_blocked"),
  );
  assert.throws(
    () =>
      sandboxWriteBinaryFile(
        ws,
        { path: "sub/b.bin", data: Buffer.from("pwned") },
        TEST_LIMITS,
        racingManager(workRoot, swapSub),
      ),
    isFsError("symlink_blocked"),
  );

  // 外部目录零写入、工作区零临时文件残留
  assert.deepEqual(readdirSync(victimDir), []);
  assert.deepEqual(listTmpFiles(ws.dir), []);
});

test("atomicWriteFile：祖先目录逐级复核后仍被换成指向外部的软链时，父目录 realpath 复核拒绝写入", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const outsideA = join(outside, "a");
  // 外部同构目录：a 经软链被替换后 a/b 仍能 lstat 成功，只有 realpath 才能识破
  mkdirSync(join(outsideA, "b"), { recursive: true });
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  mkdirSync(join(ws.dir, "a"));

  // 新建 a/b 之后（alignOwnership 钩子）把已复核过的 a 整体换成软链
  const origAlign = manager.alignOwnership.bind(manager);
  let swapped = false;
  manager.alignOwnership = (w, targetPath: string) => {
    origAlign(w, targetPath);
    if (!swapped) {
      swapped = true;
      rmSync(join(ws.dir, "a"), { recursive: true, force: true });
      symlinkSync(outsideA, join(ws.dir, "a"));
    }
  };

  assert.throws(() => sandboxWriteFile(ws, { path: "a/b/c.txt", content: "pwned" }, TEST_LIMITS, manager), isFsError("symlink_blocked"));
  assert.equal(existsSync(join(outsideA, "b", "c.txt")), false);
  assert.deepEqual(readdirSync(join(outsideA, "b")), []);
});

test("atomicWriteFile：临时文件落盘后、rename 前父目录被替换为软链时拒绝 rename 且不残留临时文件", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const victimDir = join(outside, "victim");
  mkdirSync(victimDir);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  mkdirSync(join(ws.dir, "sub"));
  const subDir = join(ws.dir, "sub");

  // 临时文件刚写完（alignOwnership 对 .sb-tmp-* 调用）时替换父目录
  const origAlign = manager.alignOwnership.bind(manager);
  let swapped = false;
  manager.alignOwnership = (w, targetPath: string) => {
    origAlign(w, targetPath);
    if (!swapped && targetPath.includes(".sb-tmp-")) {
      swapped = true;
      rmSync(subDir, { recursive: true, force: true });
      symlinkSync(victimDir, subDir);
    }
  };

  assert.throws(() => sandboxWriteFile(ws, { path: "sub/a.txt", content: "pwned" }, TEST_LIMITS, manager), isFsError("symlink_blocked"));
  assert.equal(swapped, true, "钩子必须真的触发（否则用例未覆盖 rename 前复核）");
  assert.deepEqual(readdirSync(victimDir), []);
  assert.deepEqual(listTmpFiles(victimDir), []);
});

test("writeTmpFileExclusive：独占新建后、写入前复核父目录——父目录已是软链时一个字节都不写入（F-e20ac6280987）", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const victimDir = join(outside, "victim");
  mkdirSync(victimDir);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  const subDir = join(ws.dir, "sub");
  symlinkSync(victimDir, subDir);
  const tmpPath = join(subDir, "pwned.txt");
  let created = false;

  assert.throws(
    () =>
      writeTmpFileExclusive(tmpPath, Buffer.from(SECRET), realpathSync(ws.dir), subDir, "sub", () => {
        created = true;
      }),
    isFsError("symlink_blocked"),
  );
  assert.equal(created, true, "openSync 已成功独占新建（否则用例未覆盖写入前复核）");
  // 空文件经软链建在了外部目录，但内容一个字节都没落
  assert.deepEqual(readdirSync(victimDir), ["pwned.txt"]);
  assert.equal(statSync(join(victimDir, "pwned.txt")).size, 0, "写入前拦截：外部文件必须仍为空");
  rmSync(join(victimDir, "pwned.txt"));
});

test("atomicWriteFile：围栏复核之后、独占新建之前父目录被替换为软链时拒绝写入并无条件清理，外部目录零残留（F-e20ac6280987）", (t) => {
  const { workRoot, outside } = tmpRoots(t);
  const victimDir = join(outside, "victim");
  mkdirSync(victimDir);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  const subDir = join(ws.dir, "sub");
  mkdirSync(subDir);

  // 随机名在「父目录复核之后、openSync 之前」生成：借 Math.random 的这一次调用模拟会话 UID 抢先把 sub 换成软链，
  // 使 openSync 经软链在外部目录建出临时文件——此后只能靠写入前复核拦住内容、靠无条件清理抹掉临时文件
  const realRandom = Math.random;
  t.mock.method(Math, "random", () => {
    if (!lstatSync(subDir).isSymbolicLink()) {
      rmSync(subDir, { recursive: true, force: true });
      symlinkSync(victimDir, subDir);
    }
    return realRandom();
  });

  assert.throws(() => sandboxWriteFile(ws, { path: "sub/a.txt", content: "pwned" }, TEST_LIMITS, manager), isFsError("symlink_blocked"));
  assert.ok(lstatSync(subDir).isSymbolicLink(), "钩子必须真的把 sub 换成软链（否则用例未覆盖写入前复核）");
  // 外部目录：没有带内容的 a.txt，也没有残留的临时文件（旧实现因父目录不可信跳过清理，会留下带内容的 .sb-tmp-*）
  assert.deepEqual(readdirSync(victimDir), []);
});

test("回归：文本 read / edit / grep 经有界读取后行为与错误码保持不变", (t) => {
  const { workRoot } = tmpRoots(t);
  const manager = new WorkspaceManager({ workRoot, limits: TEST_LIMITS, isolateUid: false });
  const ws = manager.ensureSession(SID_A);
  sandboxWriteFile(ws, { path: "empty.txt", content: "" }, TEST_LIMITS, manager);
  sandboxWriteFile(ws, { path: "code.py", content: "x = 1\ny = 2\n" }, TEST_LIMITS, manager);
  writeFileSync(join(ws.dir, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(ws.dir, "huge.txt"), "A".repeat(TEST_LIMITS.maxScriptBytes + 1), "utf8");
  writeFileSync(join(ws.dir, "big-but-readable.txt"), "B".repeat(TEST_LIMITS.maxScriptBytes + 1), "utf8");
  // 超过 grep 单文件扫描上限（512 KiB）：遍历时跳过而非抛错
  writeFileSync(join(ws.dir, "grep-too-big.txt"), "needle " + "C".repeat(512 * 1024), "utf8");
  sandboxWriteFile(ws, { path: "note.txt", content: "needle here\n" }, TEST_LIMITS, manager);

  // 空文件 / 正常分段读取 / 首行超长按字节安全截断
  const e = sandboxReadFile(ws.dir, { path: "empty.txt" }, TEST_LIMITS);
  assert.deepEqual({ content: e.content, totalLines: e.totalLines, truncated: e.truncated }, { content: "", totalLines: 1, truncated: false });
  const r = sandboxReadFile(ws.dir, { path: "code.py", startLine: 2 }, TEST_LIMITS);
  // startLine 到末尾：末尾空行也计入（与既有 sandbox-fs.test.ts 的 endLine: 3 语义一致）
  assert.equal(r.content, "y = 2\n");
  const cut = sandboxReadFile(ws.dir, { path: "big-but-readable.txt" }, { ...TEST_LIMITS, maxReadBytes: 8 });
  assert.deepEqual({ content: cut.content, truncated: cut.truncated }, { content: "B".repeat(8), truncated: true });
  // 缺失 / 二进制 / 超限错误码不变
  assert.throws(() => sandboxReadFile(ws.dir, { path: "bin.dat" }, TEST_LIMITS), isFsError("binary_file"));
  assert.throws(() => sandboxEditFile(ws, { path: "huge.txt", oldText: "A", newText: "B" }, TEST_LIMITS, manager), isFsError("quota_exceeded"));
  assert.throws(() => sandboxEditFile(ws, { path: "bin.dat", oldText: "a", newText: "b" }, TEST_LIMITS, manager), isFsError("binary_file"));
  assert.throws(() => sandboxReadFile(ws.dir, { path: "nope.txt" }, TEST_LIMITS), isFsError("not_found"));
  assert.throws(() => sandboxEditFile(ws, { path: "nope.txt", oldText: "a", newText: "b" }, TEST_LIMITS, manager), isFsError("not_found"));
  // grep 跳过二进制与超限文件，只命中普通文本；以超限文件为目标时零匹配不抛错
  const g = sandboxGrepFiles(ws.dir, { pattern: "needle" }, TEST_LIMITS);
  assert.deepEqual(g.matches.map((m) => m.path), ["note.txt"]);
  const g2 = sandboxGrepFiles(ws.dir, { pattern: "y = 2" }, TEST_LIMITS);
  assert.deepEqual(g2.matches.map((m) => m.path), ["code.py"]);
  const gBig = sandboxGrepFiles(ws.dir, { pattern: "needle", path: "grep-too-big.txt" }, TEST_LIMITS);
  assert.equal(gBig.matches.length, 0);
});
