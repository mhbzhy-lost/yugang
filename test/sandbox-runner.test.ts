import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWhitelistBinDir, parseSandboxPolicy } from "../src/sandbox/policy.ts";
import { execInSandbox } from "../src/sandbox/runner.ts";
import { measureWorkspaceUsage } from "../src/sandbox/workspace.ts";
import { WorkspaceManager } from "../src/sandbox/workspace.ts";
import { createSandboxServer } from "../src/sandbox/server.ts";

function findBin(name: string): string | undefined {
  try {
    const out = execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

const PYTHON3 = findBin("python3");
const PRINTF = findBin("printf") ?? "/usr/bin/printf";
const SLEEP = findBin("sleep") ?? "/bin/sleep";

const SID_A = "qq_group_1001";
const SID_B = "qq_group_1002";

async function startTestServer(
  t: test.TestContext,
  overrides: { maxOutputBytes?: number; maxConcurrent?: number; maxImportBytes?: number; allowLocalOrigin?: boolean; maxWorkspaceBytes?: number; maxWorkspaceFiles?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "yg-sb-srv-"));
  const binParent = join(root, "bin-parent");
  const workRoot = join(root, "ws");

  t.after(() => {
    try {
      chmodSync(join(binParent, "bin"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  const tools: Record<string, string> = {
    printf: PRINTF,
    sleep: SLEEP,
  };
  if (PYTHON3) tools["python3"] = PYTHON3;

  const policy = parseSandboxPolicy({
    tools,
    limits: {
      defaultTimeoutMs: 5000,
      maxTimeoutMs: 10000,
      maxOutputBytes: overrides.maxOutputBytes ?? 4096,
      maxScriptBytes: 16384,
      maxFiles: 8,
      maxConcurrent: overrides.maxConcurrent ?? 2,
      maxWorkspaceBytes: overrides.maxWorkspaceBytes ?? 1_048_576,
      ...(overrides.maxImportBytes !== undefined ? { maxImportBytes: overrides.maxImportBytes } : {}),
      maxWorkspaceFiles: overrides.maxWorkspaceFiles ?? 32,
      workspaceTtlMs: 60_000,
      maxSessions: 8,
      maxReadBytes: 8192,
    },
  });

  const binDir = buildWhitelistBinDir(policy, binParent);
  const instance = createSandboxServer({
    policy,
    binDir,
    workRoot,
    isolateUid: false,
    allowLocalOrigin: overrides.allowLocalOrigin ?? true,
  });
  await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => instance.close());
  const port = (instance.server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, workRoot, instance };
}

test("端到端 HTTP 闭环：write → exec → edit → exec → read → grep 且会话隔离", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  const healthBody = (await health.json()) as { ok: boolean; tools: string[] };
  assert.equal(healthBody.ok, true);
  assert.ok(healthBody.tools.includes("printf"));

  // write -> exec (使用 python3 若存在，否则用 printf 验证)
  if (PYTHON3) {
    const wRes = await fetch(`${baseUrl}/fs/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, path: "calc.py", content: "print(2 ** 10)\n" }),
    });
    assert.equal(wRes.status, 200);

    const e1 = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, command: "python3 calc.py" }),
    });
    assert.equal(e1.status, 200);
    const e1Body = (await e1.json()) as { exitCode: number; stdout: string };
    assert.equal(e1Body.exitCode, 0);
    assert.equal(e1Body.stdout.trim(), "1024");

    const edRes = await fetch(`${baseUrl}/fs/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, path: "calc.py", oldText: "2 ** 10", newText: "3 ** 4" }),
    });
    assert.equal(edRes.status, 200);

    const e2 = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, command: "python3 calc.py" }),
    });
    const e2Body = (await e2.json()) as { exitCode: number; stdout: string };
    assert.equal(e2Body.stdout.trim(), "81");
  } else {
    const wRes = await fetch(`${baseUrl}/fs/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, path: "note.txt", content: "alpha\n" }),
    });
    assert.equal(wRes.status, 200);
  }

  // read & grep
  const rRes = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, path: PYTHON3 ? "calc.py" : "note.txt" }),
  });
  assert.equal(rRes.status, 200);

  const gRes = await fetch(`${baseUrl}/fs/grep`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, pattern: PYTHON3 ? "3 ** 4" : "alpha" }),
  });
  assert.equal(gRes.status, 200);
  const gBody = (await gRes.json()) as { matches: { path: string }[] };
  assert.equal(gBody.matches.length, 1);

  // 不同 scopeDir 读不到 SID_A 的文件
  const rOther = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_B, path: PYTHON3 ? "calc.py" : "note.txt" }),
  });
  assert.equal(rOther.status, 400);
});

test("去 --restricted 后支持 cd 与重定向，仍拦白名单外裸命令，并注入单线程与临时目录环境变量", async (t) => {
  const { baseUrl } = await startTestServer(t);

  // 白名单外裸命令仍被拒
  const badRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "ls" }),
  });
  assert.equal(badRes.status, 200);
  const badBody = (await badRes.json()) as { exitCode: number | null; stderr: string };
  assert.notEqual(badBody.exitCode, 0, "白名单外裸命令 ls 应失败");

  // 重定向与 cd 放开（由 Landlock 内核层隔离）
  const redirRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "printf hi > out.txt && cd . && printf ok" }),
  });
  assert.equal(redirRes.status, 200);
  const redirBody = (await redirRes.json()) as { exitCode: number | null; stdout: string };
  assert.equal(redirBody.exitCode, 0);
  assert.equal(redirBody.stdout, "ok");

  // 验证单线程数学库环境变量与独立 execTmpDir 已注入
  const envRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      scopeDir: SID_A,
      command: 'printf "%s|%s|%s|%s|%s|%s" "$OPENBLAS_NUM_THREADS" "$OMP_NUM_THREADS" "$NUMEXPR_NUM_THREADS" "$TMPDIR" "$MPLCONFIGDIR" "$XDG_CACHE_HOME"',
    }),
  });
  const envBody = (await envRes.json()) as { exitCode: number; stdout: string };
  assert.equal(envBody.exitCode, 0);
  const [ob, omp, ne, tmpd, mpl, xdg] = envBody.stdout.split("|");
  assert.equal(`${ob}|${omp}|${ne}`, "1|1|1");
  assert.ok(tmpd && tmpd.includes("sb-exec-"), `TMPDIR 应指向单次 execTmpDir: ${tmpd}`);
  assert.ok(mpl && mpl.startsWith(tmpd!), `MPLCONFIGDIR 应指向 execTmpDir 内: ${mpl}`);
  assert.ok(xdg && xdg.startsWith(tmpd!), `XDG_CACHE_HOME 应指向 execTmpDir 内: ${xdg}`);
  assert.equal(existsSync(tmpd!), false, "execTmpDir 必须在 exec 结束后清理");
});

test("execInSandbox 配置 landlockBin 时以 [landlockBin, ws.dir, execTmpDir, binDir, '--', bashPath, '--noprofile', '--norc', '-c', command] 调用并注入唯一 exec token", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "yg-sb-ll-"));
  const binParent = join(root, "bin-parent");
  const workRoot = join(root, "ws");
  t.after(() => {
    try {
      chmodSync(join(binParent, "bin"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  const policy = parseSandboxPolicy({
    tools: { printf: PRINTF },
    limits: {
      defaultTimeoutMs: 5000,
      maxTimeoutMs: 10000,
      maxOutputBytes: 4096,
      maxScriptBytes: 16384,
      maxFiles: 8,
      maxConcurrent: 2,
      maxWorkspaceBytes: 1_048_576,
      maxImportBytes: 262_144,
      maxWorkspaceFiles: 32,
      workspaceTtlMs: 60_000,
      maxSessions: 8,
      maxReadBytes: 8192,
    },
  });
  const binDir = buildWhitelistBinDir(policy, binParent);
  const manager = new WorkspaceManager({ workRoot, limits: policy.limits });
  const recordFile = join(root, "argv.json");
  const fakeLandlock = join(root, "fake-landlock.sh");
  writeFileSync(
    fakeLandlock,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${recordFile}'\nchat="$1"\ntmp="$2"\nbin="$3"\nshift 4\nexec "$@"\n`,
    { mode: 0o755 },
  );

  const res = await execInSandbox(
    { scopeDir: "qq_group_999", command: 'printf "%s" "$YUGANG_SANDBOX_EXEC_ID"', files: [], timeoutMs: 5000 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: fakeLandlock },
  );
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /^[0-9a-f-]{36}$/, "应注入 UUID 形态的 YUGANG_SANDBOX_EXEC_ID");
  const argv = readFileSync(recordFile, "utf8").trimEnd().split("\n");
  assert.equal(argv[0], join(workRoot, "qq_group_999"));
  assert.ok(argv[1]?.includes("sb-exec-"), `第二个参数应为 execTmpDir: ${argv[1]}`);
  assert.equal(argv[2], binDir, "第三个参数应为 binDir");
  assert.equal(argv[3], "--");
  assert.equal(argv[4], "/bin/bash");
  assert.equal(argv[5], "--noprofile");
  assert.equal(argv[6], "--norc");
  assert.equal(argv[7], "-c");
  assert.equal(argv[8], 'printf "%s" "$YUGANG_SANDBOX_EXEC_ID"');
  assert.equal(existsSync(argv[1]!), false, "execTmpDir 应在 finally 中清理");

  const res2 = await execInSandbox(
    { scopeDir: "qq_group_999", command: 'printf "%s" "$YUGANG_SANDBOX_EXEC_ID"', files: [], timeoutMs: 5000 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: fakeLandlock },
  );
  assert.equal(res2.exitCode, 0);
  assert.notEqual(res2.stdout, res.stdout, "每次 exec 的 YUGANG_SANDBOX_EXEC_ID 必须唯一");
});

test("超时杀掉整个进程组（含后台孙进程）且输出超限时截断不阻塞", async (t) => {
  const { baseUrl } = await startTestServer(t, { maxOutputBytes: 1024 });

  // 1. 后台孙进程超时清理
  const t0 = Date.now();
  const timeoutRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      scopeDir: SID_A,
      command: "sleep 30 & sleep 30",
      timeoutMs: 1000,
    }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(timeoutRes.status, 200);
  const timeoutBody = (await timeoutRes.json()) as { timedOut: boolean };
  assert.equal(timeoutBody.timedOut, true);
  assert.ok(elapsed < 5000, `超时后应尽快返回，实际耗时 ${elapsed}ms`);

  // 2. 海量输出截断并继续排空不阻塞
  if (PYTHON3) {
    const floodRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeDir: SID_A,
        command: "python3 -c 'print(\"A\" * 100000)'",
      }),
    });
    assert.equal(floodRes.status, 200);
    const floodBody = (await floodRes.json()) as { truncated: boolean; stdout: string; exitCode: number };
    assert.equal(floodBody.truncated, true);
    assert.ok(Buffer.byteLength(floodBody.stdout, "utf8") <= 1024);
  }
});

test("HTTP 边界校验：400 / 413 / 429 并发上限与 symlink 穿越", async (t) => {
  const { baseUrl, workRoot } = await startTestServer(t, { maxConcurrent: 1 });

  // 400 非法 JSON
  const badJson = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{bad",
  });
  assert.equal(badJson.status, 400);

  // 413 超大请求体
  const tooLarge = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "x".repeat(200_000) }),
  });
  assert.equal(tooLarge.status, 413);

  // 400 ReDoS
  const redos = await fetch(`${baseUrl}/fs/grep`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, pattern: "(a+)+$", isRegex: true }),
  });
  assert.equal(redos.status, 400);

  // 400 symlink 穿越
  await fetch(`${baseUrl}/fs/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, path: "ok.txt", content: "ok" }),
  });
  const outside = mkdtempSync(join(tmpdir(), "yg-sb-ext-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "ext.txt"), "secret", "utf8");
  symlinkSync(join(outside, "ext.txt"), join(workRoot, SID_A, "sym.txt"));

  const symRead = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, path: "sym.txt" }),
  });
  assert.equal(symRead.status, 400);

  // 429 并发上限（maxConcurrent = 1）
  const slow = fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "sleep 2", timeoutMs: 4000 }),
  });
  await new Promise((r) => setTimeout(r, 100));
  const busy = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_B, command: "printf ok" }),
  });
  assert.equal(busy.status, 429);
  const busyBody = (await busy.json()) as { error: string };
  assert.equal(busyBody.error, "sandbox_busy");
  await slow;
});

test("默认禁止本机回环访问管理接口（防沙盒内 python 经 127.0.0.1 绕过 UID 隔离），仅放行 /health", async (t) => {
  const { baseUrl } = await startTestServer(t, { allowLocalOrigin: false });

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);

  for (const endpoint of ["/exec", "/fs/read", "/fs/write", "/fs/edit", "/fs/grep"]) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, command: "printf 1", path: "a.txt", content: "1" }),
    });
    assert.equal(res.status, 403, `${endpoint} 应拒绝本地回环来源`);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "forbidden_local_origin");
  }
});

test("setsid 逃逸孙进程持有管道时不阻塞 exec 且不泄漏并发槽位", async (t) => {
  if (!PYTHON3) return;
  const { baseUrl } = await startTestServer(t, { maxConcurrent: 1 });

  const t0 = Date.now();
  const res1 = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      scopeDir: SID_A,
      // 派生新会话孙进程并继承 stdout，bash 立即退出；若死等 close 会挂满 10s 并永久泄漏槽位
      command: "python3 -c 'import subprocess,sys; subprocess.Popen([sys.executable,\"-c\",\"import time; time.sleep(3)\"], start_new_session=True); print(\"ok\")'",
      timeoutMs: 3000,
    }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(res1.status, 200);
  assert.ok(elapsed < 2000, `不应被 setsid 孙进程管道卡死，实际耗时 ${elapsed}ms`);

  // 槽位必须已立即释放，紧接着的请求不得 429
  const res2 = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "printf alive" }),
  });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { exitCode: number; stdout: string };
  assert.equal(body2.exitCode, 0);
  assert.equal(body2.stdout, "alive");
});

test("已拆除的二进制搬运与会话销毁端点一律返回 404，旧 sessionId 字段被拒绝", async (t) => {
  const { baseUrl } = await startTestServer(t);
  for (const path of ["/fs/write-binary", "/fs/read-binary", "/session/destroy"]) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeDir: SID_A, path: "a.bin" }),
    });
    assert.equal(res.status, 404, `${path} 必须已彻底拆除`);
  }
  const legacyRes = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "0123456789abcdef", path: "a.txt" }),
  });
  assert.equal(legacyRes.status, 400, "旧 sessionId 过渡别名必须已拆除");
});

test("execInSandbox 配置 landlockBin 时超时与 abort 先发 SIGTERM（供域内清扫），忽略 SIGTERM 时 80ms 兜底 SIGKILL", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "yg-sb-ll-sig-"));
  const binParent = join(root, "bin-parent");
  const workRoot = join(root, "ws");
  t.after(() => {
    try {
      chmodSync(join(binParent, "bin"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  const policy = parseSandboxPolicy({
    tools: { printf: PRINTF, sleep: SLEEP },
    limits: {
      defaultTimeoutMs: 5000,
      maxTimeoutMs: 10000,
      maxOutputBytes: 4096,
      maxScriptBytes: 16384,
      maxFiles: 8,
      maxConcurrent: 2,
      maxWorkspaceBytes: 1_048_576,
      maxImportBytes: 262_144,
      maxWorkspaceFiles: 32,
      workspaceTtlMs: 60_000,
      maxSessions: 8,
      maxReadBytes: 8192,
    },
  });
  const binDir = buildWhitelistBinDir(policy, binParent);
  const manager = new WorkspaceManager({ workRoot, limits: policy.limits });

  const writeFakeLandlock = (name: string, jsBody: string): string => {
    const jsFile = join(root, `${name}.cjs`);
    const shFile = join(root, `${name}.sh`);
    writeFileSync(jsFile, jsBody);
    writeFileSync(shFile, `#!/bin/sh\nexec '${process.execPath}' '${jsFile}'\n`, { mode: 0o755 });
    return shFile;
  };

  // 1) 超时：fake landlock-exec 捕获 SIGTERM 后写标记并正常退出（exitCode 42）
  const marker1 = join(root, "sigterm-timeout.txt");
  const trappingWrapper = writeFakeLandlock(
    "trap-ll-1",
    `const fs = require("node:fs");\nprocess.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(marker1)}, "got_sigterm"); process.exit(42); });\nsetInterval(() => {}, 1000);\n`,
  );
  const res1 = await execInSandbox(
    { scopeDir: "qq_group_998", command: "sleep 30", files: [], timeoutMs: 1200 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: trappingWrapper },
  );
  assert.equal(res1.timedOut, true);
  assert.equal(existsSync(marker1), true, "超时必须先向 landlockBin 发 SIGTERM");
  assert.equal(readFileSync(marker1, "utf8"), "got_sigterm");
  assert.equal(res1.exitCode, 42, "landlockBin 捕获 SIGTERM 并完成清扫后应正常返回退出码");

  // 2) abort：同样先发 SIGTERM
  const marker2 = join(root, "sigterm-abort.txt");
  const ready2 = join(root, "ready-abort.txt");
  const trappingWrapper2 = writeFakeLandlock(
    "trap-ll-2",
    `const fs = require("node:fs");\nprocess.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(marker2)}, "got_abort_term"); process.exit(43); });\nfs.writeFileSync(${JSON.stringify(ready2)}, "1");\nsetInterval(() => {}, 1000);\n`,
  );
  const ac = new AbortController();
  const waitReady = setInterval(() => {
    if (existsSync(ready2)) {
      clearInterval(waitReady);
      ac.abort();
    }
  }, 10);
  const res2 = await execInSandbox(
    { scopeDir: "qq_group_998", command: "sleep 30", files: [], timeoutMs: 5000 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: trappingWrapper2, signal: ac.signal },
  );
  clearInterval(waitReady);
  assert.equal(res2.timedOut, false);
  assert.equal(existsSync(marker2), true, "abort 必须先向 landlockBin 发 SIGTERM");
  assert.equal(readFileSync(marker2, "utf8"), "got_abort_term");
  assert.equal(res2.exitCode, 43);

  // 3) 忽略 SIGTERM 的卡死 landlockBin：80ms 兜底 SIGKILL 迅速结束
  const ignoringWrapper = writeFakeLandlock(
    "ignore-ll",
    `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
  );
  const t0 = Date.now();
  const res3 = await execInSandbox(
    { scopeDir: "qq_group_998", command: "sleep 30", files: [], timeoutMs: 1200 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: ignoringWrapper },
  );
  const elapsed = Date.now() - t0;
  assert.equal(res3.timedOut, true);
  assert.equal(res3.signal, "SIGKILL", "忽略 SIGTERM 时应由 80ms 兜底定时器发 SIGKILL");
  assert.ok(elapsed < 3000, `忽略 SIGTERM 时应迅速兜底强杀，实际耗时 ${elapsed}ms`);
});

test("exec 产物受 maxWorkspaceBytes 约束：超限新增文件被自动清理、宿主 inbound/ 完好、返回非 0 exitCode 与配额 stderr", async (t) => {
  if (!PYTHON3) {
    t.skip("需要 python3 才能写出大文件");
    return;
  }
  const { baseUrl, workRoot } = await startTestServer(t); // maxWorkspaceBytes = 1 MiB
  const wsDir = join(workRoot, SID_A);
  mkdirSync(join(wsDir, "inbound"), { recursive: true });
  const hostBytes = Buffer.alloc(4 * 1024 * 1024, 0xab);
  writeFileSync(join(wsDir, "inbound", "host-big.bin"), hostBytes);
  writeFileSync(join(wsDir, "keep.txt"), "pre-existing");
  mkdirSync(join(wsDir, "out"), { recursive: true });
  writeFileSync(join(wsDir, "out", "grown.txt"), "small");

  // python 写出 3 MiB 超限文件（一个新文件 + 把既有文件写大），并留下一个小的合法产物
  const command =
    "python3 -c \"open('big.bin','wb').write(b'x'*(3*1024*1024)); "
    + "open('out/grown.txt','wb').write(b'y'*(2*1024*1024)); "
    + "open('small.txt','w').write('ok')\" && printf done";
  const res = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { exitCode: number | null; stderr: string; stdout: string };
  assert.equal(body.exitCode, 1, "原 exitCode=0 应被置为 1");
  assert.match(body.stderr, /sandbox workspace quota exceeded/);
  assert.equal(body.stdout.trim(), "done", "命令本身正常跑完，配额在事后收口");

  // 新增超限文件被删；被写大的旧文件被清理；既有未改动文件与小的合法产物保留
  assert.equal(existsSync(join(wsDir, "big.bin")), false, "超限新增文件应被清理");
  assert.equal(existsSync(join(wsDir, "out", "grown.txt")), false, "被写大至超限的旧文件应被清理");
  assert.equal(existsSync(join(wsDir, "keep.txt")), true);
  assert.equal(existsSync(join(wsDir, "small.txt")), true, "小产物保留");
  // 宿主媒体目录绝不被触碰
  assert.equal(readFileSync(join(wsDir, "inbound", "host-big.bin")).length, hostBytes.length, "宿主 inbound/ 文件完好无损");

  // 未超限时 exitCode 与 stderr 原样返回
  const ok = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir: SID_A, command: "printf fine" }),
  });
  const okBody = (await ok.json()) as { exitCode: number | null; stderr: string; stdout: string };
  assert.equal(okBody.exitCode, 0);
  assert.equal(okBody.stderr, "");
  assert.equal(okBody.stdout, "fine");
});

async function execBody(baseUrl: string, scopeDir: string, command: string): Promise<{ exitCode: number | null; stderr: string; stdout: string }> {
  const res = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeDir, command }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { exitCode: number | null; stderr: string; stdout: string };
}

test("F-78aebc8e2550 / F-c312f574d131 配额全量扫描：单次 exec 批量写出 maxWorkspaceFiles+50 个超配额小文件会被完整删回配额内，既有文件与宿主媒体不动", async (t) => {
  if (!PYTHON3) {
    t.skip("需要 python3 才能批量写文件");
    return;
  }
  const maxWorkspaceBytes = 65_536;
  const maxWorkspaceFiles = 32;
  const { baseUrl, workRoot } = await startTestServer(t, { maxWorkspaceBytes, maxWorkspaceFiles });
  const wsDir = join(workRoot, SID_A);
  mkdirSync(join(wsDir, "inbound"), { recursive: true });
  writeFileSync(join(wsDir, "inbound", "host.bin"), Buffer.alloc(64 * 1024, 0xab));
  writeFileSync(join(wsDir, "keep.txt"), "pre-existing");
  const total = maxWorkspaceFiles + 50;
  const command = `python3 -c "import os; os.makedirs(\x27out\x27, exist_ok=True); [open(f\x27out/f{i:03d}.bin\x27,\x27wb\x27).write(b\x27z\x27*1000) for i in range(${total})]" && printf done`;
  const body = await execBody(baseUrl, SID_A, command);
  assert.equal(body.exitCode, 1, "超配额应把 exitCode=0 置为 1");
  assert.match(body.stderr, /sandbox workspace quota exceeded/);
  assert.equal(body.stdout.trim(), "done");

  const usage = measureWorkspaceUsage(wsDir);
  assert.ok(usage.totalBytes <= maxWorkspaceBytes, `总字节必须删回配额内，实际 ${usage.totalBytes}`);
  assert.ok(usage.fileCount <= maxWorkspaceFiles, `文件数必须删回配额内，实际 ${usage.fileCount}`);
  assert.ok(usage.fileCount >= 10, "不应一刀全删，尽量保住小文件");
  assert.equal(readFileSync(join(wsDir, "keep.txt"), "utf8"), "pre-existing", "既有未改动文件保留");
  assert.equal(readFileSync(join(wsDir, "inbound", "host.bin")).length, 64 * 1024, "宿主 inbound/ 完好");
});

test("F-c312f574d131 / F-185b058461ca exec 向 gen/ 写入超配额（单次与分两次累积）均计入配额并清理，宿主预置的 inbound/ 与 gen/ 大文件不计入也不误删", async (t) => {
  if (!PYTHON3) {
    t.skip("需要 python3 才能写出大文件");
    return;
  }
  const { baseUrl, workRoot } = await startTestServer(t); // maxWorkspaceBytes = 1 MiB
  const wsDir = join(workRoot, SID_A);
  mkdirSync(join(wsDir, "inbound"), { recursive: true });
  mkdirSync(join(wsDir, "gen"), { recursive: true });
  const hostInbound = Buffer.alloc(4 * 1024 * 1024, 0xab);
  const hostGen = Buffer.alloc(4 * 1024 * 1024, 0xcd);
  writeFileSync(join(wsDir, "inbound", "host.jpg"), hostInbound);
  writeFileSync(join(wsDir, "gen", "host.png"), hostGen);

  // 单次：重定向到 gen/ 写出 2 MiB（超 1 MiB 配额），另留一个小的合法产物
  const single = await execBody(
    baseUrl,
    SID_A,
    "python3 -c \"open(\x27gen/small.txt\x27,\x27w\x27).write(\x27ok\x27); open(\x27gen/fill.bin\x27,\x27wb\x27).write(b\x27x\x27*(2*1024*1024))\"",
  );
  assert.equal(single.exitCode, 1, "gen/ 内超配额产物应置 exitCode=1");
  assert.match(single.stderr, /sandbox workspace quota exceeded/);
  assert.equal(existsSync(join(wsDir, "gen", "fill.bin")), false, "沙盒写进 gen/ 的超限文件被清理");
  assert.equal(existsSync(join(wsDir, "gen", "small.txt")), true, "gen/ 内未超限的小产物保留");
  assert.equal(readFileSync(join(wsDir, "inbound", "host.jpg")).length, hostInbound.length, "宿主 inbound/ 不删");
  assert.equal(readFileSync(join(wsDir, "gen", "host.png")).length, hostGen.length, "宿主预置 gen/ 不删");

  // 分两次累积：每次 600 KiB 未超限，第二次后累计 > 1 MiB 触发清理
  const first = await execBody(baseUrl, SID_A, "python3 -c \"open(\x27gen/part1.bin\x27,\x27wb\x27).write(b\x27a\x27*(600*1024))\"");
  assert.equal(first.exitCode, 0, "首次 600 KiB 未超限");
  assert.equal(first.stderr, "");
  const second = await execBody(baseUrl, SID_A, "python3 -c \"open(\x27gen/part2.bin\x27,\x27wb\x27).write(b\x27b\x27*(610*1024))\"");
  assert.equal(second.exitCode, 1, "第二次累积超限应置 exitCode=1");
  assert.match(second.stderr, /sandbox workspace quota exceeded/);
  assert.equal(existsSync(join(wsDir, "gen", "part2.bin")), false, "本次写出的 gen/part2.bin 被清理");
  assert.equal(existsSync(join(wsDir, "gen", "part1.bin")), true, "最大优先删除后 part1 仍在配额内则保留");
  assert.equal(existsSync(join(wsDir, "gen", "host.png")), true, "累积清理也绝不误删宿主 gen/ 文件");
  assert.equal(existsSync(join(wsDir, "inbound", "host.jpg")), true);

  // 再次 exec：登记的沙盒自产 gen/part1.bin（600 KiB）继续计入配额，再写 600 KiB 普通文件即超限
  const third = await execBody(baseUrl, SID_A, "python3 -c \"open(\x27plain.bin\x27,\x27wb\x27).write(b\x27c\x27*(620*1024))\"");
  assert.equal(third.exitCode, 1, "跨 exec 累计的 gen/ 自产体积仍计入配额");
  const usage = measureWorkspaceUsage(wsDir, Number.POSITIVE_INFINITY, new Set(["gen/part1.bin", "gen/small.txt"]));
  assert.ok(usage.totalBytes <= 1_048_576, `回到配额内，实际 ${usage.totalBytes}`);
  assert.equal(readFileSync(join(wsDir, "inbound", "host.jpg")).length, hostInbound.length);
});

test("F-47e2392b6443 同一会话目录并发 exec 串行化：临界区互斥、日志顺序不交错，不同会话目录仍并发", async (t) => {
  const { baseUrl, workRoot, instance } = await startTestServer(t); // maxConcurrent = 2
  const wsDir = join(workRoot, SID_A);
  const logCmd = (tag: string): string => `printf '${tag}-start\\n' >> log.txt; sleep 0.4; printf '${tag}-end\\n' >> log.txt`;
  const t0 = Date.now();
  const [a, b] = await Promise.all([execBody(baseUrl, SID_A, logCmd("a")), execBody(baseUrl, SID_A, logCmd("b"))]);
  assert.equal(a.exitCode, 0, a.stderr);
  assert.equal(b.exitCode, 0, b.stderr);
  const lines = readFileSync(join(wsDir, "log.txt"), "utf8").trim().split("\n");
  assert.equal(lines.length, 4, `应有两段完整日志，实际 ${JSON.stringify(lines)}`);
  const aIdx = [lines.indexOf("a-start"), lines.indexOf("a-end")];
  const bIdx = [lines.indexOf("b-start"), lines.indexOf("b-end")];
  assert.ok(aIdx[0] >= 0 && aIdx[1] > aIdx[0] && bIdx[0] >= 0 && bIdx[1] > bIdx[0], "各自 start 在 end 之前");
  const serialized = aIdx[1] < bIdx[0] || bIdx[1] < aIdx[0];
  assert.ok(serialized, `同目录两个 exec 必须串行（不出现 a-start,b,a-end 交错），实际 ${JSON.stringify(lines)}`);
  assert.ok(Date.now() - t0 >= 700, "两段 0.4s 临界区应顺序执行");

  // 不同会话目录互不阻塞：B 目录的长 sleep 不影响 A 目录
  const t1 = Date.now();
  const [slow, quick] = await Promise.all([execBody(baseUrl, SID_B, "sleep 0.6"), execBody(baseUrl, SID_A, "printf q")]);
  assert.equal(slow.exitCode, 0);
  assert.equal(quick.stdout, "q");
  assert.ok(Date.now() - t1 < 1500, "不同目录仍并发");

  // 锁链不泄漏：全部 exec 结束后 Map 为空
  assert.equal(instance.manager.execLockCount(), 0, "exec 互斥链在释放后自动摘除");
});
