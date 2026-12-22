import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWhitelistBinDir, parseSandboxPolicy } from "../src/sandbox/policy.ts";
import { createSandboxClient, SandboxClientError } from "../src/sandbox/client.ts";
import { execInSandbox } from "../src/sandbox/runner.ts";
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

const SID_A = "1111111111111111";
const SID_B = "2222222222222222";

async function startTestServer(
  t: test.TestContext,
  overrides: { maxOutputBytes?: number; maxConcurrent?: number; maxImportBytes?: number; allowLocalOrigin?: boolean } = {},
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
      maxWorkspaceBytes: 1_048_576,
      ...(overrides.maxImportBytes !== undefined ? { maxImportBytes: overrides.maxImportBytes } : {}),
      maxWorkspaceFiles: 32,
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
      body: JSON.stringify({ sessionId: SID_A, path: "calc.py", content: "print(2 ** 10)\n" }),
    });
    assert.equal(wRes.status, 200);

    const e1 = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: SID_A, command: "python3 calc.py" }),
    });
    assert.equal(e1.status, 200);
    const e1Body = (await e1.json()) as { exitCode: number; stdout: string };
    assert.equal(e1Body.exitCode, 0);
    assert.equal(e1Body.stdout.trim(), "1024");

    const edRes = await fetch(`${baseUrl}/fs/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: SID_A, path: "calc.py", oldText: "2 ** 10", newText: "3 ** 4" }),
    });
    assert.equal(edRes.status, 200);

    const e2 = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: SID_A, command: "python3 calc.py" }),
    });
    const e2Body = (await e2.json()) as { exitCode: number; stdout: string };
    assert.equal(e2Body.stdout.trim(), "81");
  } else {
    const wRes = await fetch(`${baseUrl}/fs/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: SID_A, path: "note.txt", content: "alpha\n" }),
    });
    assert.equal(wRes.status, 200);
  }

  // read & grep
  const rRes = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, path: PYTHON3 ? "calc.py" : "note.txt" }),
  });
  assert.equal(rRes.status, 200);

  const gRes = await fetch(`${baseUrl}/fs/grep`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, pattern: PYTHON3 ? "3 ** 4" : "alpha" }),
  });
  assert.equal(gRes.status, 200);
  const gBody = (await gRes.json()) as { matches: { path: string }[] };
  assert.equal(gBody.matches.length, 1);

  // 不同 sessionId 读不到 SID_A 的文件
  const rOther = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_B, path: PYTHON3 ? "calc.py" : "note.txt" }),
  });
  assert.equal(rOther.status, 400);
});

test("去 --restricted 后支持 cd 与重定向，仍拦白名单外裸命令，并注入单线程与临时目录环境变量", async (t) => {
  const { baseUrl } = await startTestServer(t);

  // 白名单外裸命令仍被拒
  const badRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, command: "ls" }),
  });
  assert.equal(badRes.status, 200);
  const badBody = (await badRes.json()) as { exitCode: number | null; stderr: string };
  assert.notEqual(badBody.exitCode, 0, "白名单外裸命令 ls 应失败");

  // 重定向与 cd 放开（由 Landlock 内核层隔离）
  const redirRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, command: "printf hi > out.txt && cd . && printf ok" }),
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
      sessionId: SID_A,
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

test("execInSandbox 配置 landlockBin 时以 [landlockBin, ws.dir, execTmpDir, '--', bashPath, '--noprofile', '--norc', '-c', command] 调用", async (t) => {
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
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${recordFile}'\nchat="$1"\ntmp="$2"\nshift 3\nexec "$@"\n`,
    { mode: 0o755 },
  );

  const res = await execInSandbox(
    { sessionId: "qq_group_999", command: "printf hello", files: [], timeoutMs: 5000 },
    { policy, binDir, manager, bashPath: "/bin/bash", landlockBin: fakeLandlock },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, "hello");
  const argv = readFileSync(recordFile, "utf8").trimEnd().split("\n");
  assert.equal(argv[0], join(workRoot, "qq_group_999"));
  assert.ok(argv[1]?.includes("sb-exec-"), `第二个参数应为 execTmpDir: ${argv[1]}`);
  assert.equal(argv[2], "--");
  assert.equal(argv[3], "/bin/bash");
  assert.equal(argv[4], "--noprofile");
  assert.equal(argv[5], "--norc");
  assert.equal(argv[6], "-c");
  assert.equal(argv[7], "printf hello");
  assert.equal(existsSync(argv[1]!), false, "execTmpDir 应在 finally 中清理");
});

test("超时杀掉整个进程组（含后台孙进程）且输出超限时截断不阻塞", async (t) => {
  const { baseUrl } = await startTestServer(t, { maxOutputBytes: 1024 });

  // 1. 后台孙进程超时清理
  const t0 = Date.now();
  const timeoutRes = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: SID_A,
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
        sessionId: SID_A,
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
    body: JSON.stringify({ sessionId: SID_A, command: "x".repeat(200_000) }),
  });
  assert.equal(tooLarge.status, 413);

  // 400 ReDoS
  const redos = await fetch(`${baseUrl}/fs/grep`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, pattern: "(a+)+$", isRegex: true }),
  });
  assert.equal(redos.status, 400);

  // 400 symlink 穿越
  await fetch(`${baseUrl}/fs/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, path: "ok.txt", content: "ok" }),
  });
  const outside = mkdtempSync(join(tmpdir(), "yg-sb-ext-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "ext.txt"), "secret", "utf8");
  symlinkSync(join(outside, "ext.txt"), join(workRoot, SID_A, "sym.txt"));

  const symRead = await fetch(`${baseUrl}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, path: "sym.txt" }),
  });
  assert.equal(symRead.status, 400);

  // 429 并发上限（maxConcurrent = 1）
  const slow = fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, command: "sleep 2", timeoutMs: 4000 }),
  });
  await new Promise((r) => setTimeout(r, 100));
  const busy = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_B, command: "printf ok" }),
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
      body: JSON.stringify({ sessionId: SID_A, command: "printf 1", path: "a.txt", content: "1" }),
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
      sessionId: SID_A,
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
    body: JSON.stringify({ sessionId: SID_A, command: "printf alive" }),
  });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { exitCode: number; stdout: string };
  assert.equal(body2.exitCode, 0);
  assert.equal(body2.stdout, "alive");
});

function makePngLike(total: number): Buffer {
  const buf = Buffer.alloc(total);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).copy(buf);
  for (let i = 12; i < total; i++) buf[i] = (Math.imul(i, 2654435761) >>> 24) & 0xff;
  return buf;
}

test("原生二进制流端点：64KiB 二进制 write-binary → read-binary 字节一致，文本/exec 上限保持不变", async (t) => {
  // 设 maxImportBytes = 64 KiB（> 16 KiB maxScriptBytes，且 64 KiB+1 仍在单次 TCP 缓冲内避免回环 EPIPE 竞态）
  const { baseUrl } = await startTestServer(t, { maxImportBytes: 64 * 1024 });
  const client = createSandboxClient({ baseUrl });
  const png = makePngLike(64 * 1024);
  const OCTET = { "content-type": "application/octet-stream" };
  const JSONH = { "content-type": "application/json" };

  // 真实服务端 + 真实客户端往返
  const written = await client.writeBinary({ sessionId: SID_A, path: "charts/plot.png", data: png });
  assert.deepEqual(written, { path: "charts/plot.png", bytes: png.byteLength });
  const read = await client.readBinary({ sessionId: SID_A, path: "charts/plot.png" });
  assert.equal(read.path, "charts/plot.png");
  assert.equal(read.bytes, png.byteLength);
  assert.ok(read.data.equals(png));

  // 响应头由服务端显式给出（路径经 URL 编码，字节数与 body 一致）
  const raw = await fetch(`${baseUrl}/fs/read-binary`, {
    method: "POST",
    headers: JSONH,
    body: JSON.stringify({ sessionId: SID_A, path: "charts/plot.png" }),
  });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/octet-stream");
  assert.equal(raw.headers.get("x-sandbox-path"), encodeURIComponent("charts/plot.png"));
  assert.equal(raw.headers.get("x-sandbox-bytes"), String(png.byteLength));
  assert.ok(Buffer.from(await raw.arrayBuffer()).equals(png));

  // 文本端点仍拒绝二进制文件，且文本写入仍受 maxScriptBytes（16384）约束
  await assert.rejects(
    () => client.read({ sessionId: SID_A, path: "charts/plot.png" }),
    (err: unknown) => err instanceof SandboxClientError && err.remoteCode === "binary_file",
  );
  await assert.rejects(
    () => client.write({ sessionId: SID_A, path: "big.txt", content: "x".repeat(17_000) }),
    (err: unknown) => err instanceof SandboxClientError && err.remoteCode === "quota_exceeded",
  );

  // 超过 maxImportBytes（64 KiB）的二进制体 → 413 payload_too_large（原生流，不经过 JSON/base64 膨胀）
  const oversized = Buffer.alloc(64 * 1024 + 1);
  const tooLarge = await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=${encodeURIComponent("over.bin")}`, {
    method: "POST",
    headers: OCTET,
    body: oversized,
  });
  assert.equal(tooLarge.status, 413);
  // 超限拒绝必须随响应关闭连接：不让客户端继续往一条已被拒绝的连接上灌数据
  assert.equal(tooLarge.headers.get("connection"), "close");
  assert.equal(((await tooLarge.json()) as { error: string }).error, "payload_too_large");
  await assert.rejects(
    () => client.writeBinary({ sessionId: SID_A, path: "over.bin", data: oversized }),
    (err: unknown) =>
      err instanceof SandboxClientError &&
      err.kind === "bad_request" &&
      err.status === 413 &&
      err.remoteCode === "payload_too_large",
  );

  // /exec 超大 JSON 体仍 413；二进制端点非 POST 一律 405；跨会话读取 400 not_found
  const execTooLarge = await fetch(`${baseUrl}/exec`, {
    method: "POST",
    headers: JSONH,
    body: JSON.stringify({ sessionId: SID_A, command: "x".repeat(200_000) }),
  });
  assert.equal(execTooLarge.status, 413);
  assert.equal((await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=a.bin`)).status, 405);
  assert.equal(
    (
      await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=a.bin`, {
        method: "PUT",
        headers: OCTET,
        body: Buffer.alloc(4),
      })
    ).status,
    405,
  );
  assert.equal((await fetch(`${baseUrl}/fs/read-binary`)).status, 405);
  await assert.rejects(
    () => client.readBinary({ sessionId: SID_B, path: "charts/plot.png" }),
    (err: unknown) => err instanceof SandboxClientError && err.remoteCode === "not_found",
  );
  // 缺参：无 sessionId / 无 path → 400 bad_request
  const noSid = await fetch(`${baseUrl}/fs/write-binary?path=a.bin`, { method: "POST", headers: OCTET, body: Buffer.alloc(4) });
  assert.equal(noSid.status, 400);
  const noPath = await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}`, { method: "POST", headers: OCTET, body: Buffer.alloc(4) });
  assert.equal(noPath.status, 400);
  const readNoPath = await fetch(`${baseUrl}/fs/read-binary`, {
    method: "POST",
    headers: JSONH,
    body: JSON.stringify({ sessionId: SID_A }),
  });
  assert.equal(readNoPath.status, 400);
});

test("二进制端点在途并发受 maxConcurrent 封顶：满载时 429 sandbox_busy，在途结束后释放槽位", async (t) => {
  const { baseUrl } = await startTestServer(t, { maxConcurrent: 1 });
  // 用未结束的流式请求体占住唯一的在途二进制槽位（服务端须在读完 body 之前先占槽）
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const slowBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(new Uint8Array(4096));
    },
  });
  const slow = fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=slow.bin`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: slowBody,
    duplex: "half",
  } as RequestInit);
  await new Promise((r) => setTimeout(r, 200));

  const busyRead = await fetch(`${baseUrl}/fs/read-binary`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_B, path: "slow.bin" }),
  });
  assert.equal(busyRead.status, 429);
  assert.equal(((await busyRead.json()) as { error: string }).error, "sandbox_busy");
  const busyWrite = await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_B}&path=x.bin`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: Buffer.alloc(8),
  });
  assert.equal(busyWrite.status, 429);

  // 结束慢请求：落盘成功，槽位随之释放
  streamController!.close();
  const slowRes = await slow;
  assert.equal(slowRes.status, 200);
  assert.equal(((await slowRes.json()) as { bytes: number }).bytes, 4096);
  const after = await fetch(`${baseUrl}/fs/read-binary`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, path: "slow.bin" }),
  });
  assert.equal(after.status, 200);
  assert.equal(Number(after.headers.get("x-sandbox-bytes")), 4096);
});

test("二进制体超限（chunked 慢流）：累计超限立即拒绝并收口连接（413 + close 或直接切断），槽位随即释放且不落盘", async (t) => {
  const { baseUrl } = await startTestServer(t, { maxConcurrent: 1 });
  // 无 content-length 的流式上传：服务端必须按块累计，超过 1 MiB 即刻拒绝，不等客户端传完
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  const slow = fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=${encodeURIComponent("slow/over.bin")}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body,
    duplex: "half",
  } as RequestInit);
  const half = new Uint8Array(512 * 1024);
  streamController!.enqueue(half);
  streamController!.enqueue(half);
  streamController!.enqueue(half);
  // 服务端拒绝后带 Connection: close 收口：客户端要么拿到 413，要么（仍在流式上传时）被直接重置连接
  let outcome: "413" | "reset";
  try {
    const res = await slow;
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("connection"), "close");
    assert.equal(((await res.json()) as { error: string }).error, "payload_too_large");
    outcome = "413";
  } catch (err) {
    assert.match(String((err as { cause?: unknown }).cause ?? err), /ECONNRESET|EPIPE|other side closed|closed|fetch failed|aborted/i);
    outcome = "reset";
    t.diagnostic(`慢流上传被服务端直接切断（${String((err as { cause?: unknown }).cause ?? err)}）`);
  }
  try {
    streamController!.close();
  } catch {}
  void outcome;

  // 在途槽位已释放：后续二进制请求正常服务
  const after = await fetch(`${baseUrl}/fs/write-binary?sessionId=${SID_A}&path=${encodeURIComponent("after.bin")}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: Buffer.alloc(16),
  });
  assert.equal(after.status, 200);
  // 超限的写入没有落盘
  const check = await fetch(`${baseUrl}/fs/read-binary`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID_A, path: "slow/over.bin" }),
  });
  assert.equal(check.status, 400);
  assert.equal(((await check.json()) as { error: string }).error, "not_found");
});
