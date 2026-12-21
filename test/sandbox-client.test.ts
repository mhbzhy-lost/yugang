import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import type { ClientRequest } from "node:http";
import { SandboxClientError, createSandboxClient, sanitizeSandboxOutput } from "../src/sandbox/client.ts";
import { buildWhitelistBinDir, parseSandboxPolicy } from "../src/sandbox/policy.ts";
import { createSandboxServer } from "../src/sandbox/server.ts";
import type { SandboxLimits } from "../src/sandbox/types.ts";
import { SandboxFsError, WorkspaceManager } from "../src/sandbox/workspace.ts";

const SID = "aaaaaaaaaaaaaaaa";
const SID_B = "bbbbbbbbbbbbbbbb";

test("sanitizeSandboxOutput 保留换行与制表符，剔除 bidi/零宽/控制字符并按码点截断", () => {
  const input = "line1\tcol2\n\u202Eevil\u200Btext\u0007ok";
  assert.equal(sanitizeSandboxOutput(input, 100), "line1\tcol2\neviltextok");
  // 不劈开 emoji 代理对
  assert.equal(sanitizeSandboxOutput("😀😁😂", 2), "😀😁");
});

test("createSandboxClient 正确调用 5 个端点并对返回文本做清洗与双遍脱敏", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
    calls.push({ url, body });

    if (url.endsWith("/exec")) {
      return new Response(
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "ans=42\nsk-\u200BSECRET123456\n",
          stderr: "Bearer super_secret_token",
          truncated: false,
          durationMs: 12,
          allowedTools: ["python3"],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/fs/read")) {
      return new Response(
        JSON.stringify({
          path: "a.py",
          content: "key=MY_SECRET_VALUE\n\u202Eline2",
          totalLines: 2,
          startLine: 1,
          endLine: 2,
          truncated: false,
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/fs/write")) {
      return new Response(JSON.stringify({ path: "a.py", bytes: 10 }), { status: 200 });
    }
    if (url.endsWith("/fs/edit")) {
      return new Response(JSON.stringify({ path: "a.py", replacements: 1, bytes: 12 }), { status: 200 });
    }
    if (url.endsWith("/fs/grep")) {
      return new Response(
        JSON.stringify({
          matches: [{ path: "a.py", line: 1, text: "token=sk-ABCDEF123456\u200B" }],
          truncated: false,
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const client = createSandboxClient({
    baseUrl: "http://sandbox:8090/",
    fetch: fakeFetch,
    extraSecrets: ["MY_SECRET_VALUE"],
  });

  const execRes = await client.exec({ sessionId: SID, command: "python3 a.py" });
  assert.equal(execRes.stdout, "ans=42\n***\n");
  assert.equal(execRes.stderr, "Bearer ***");

  const readRes = await client.read({ sessionId: SID, path: "a.py" });
  assert.equal(readRes.content, "key=***\nline2");

  const writeRes = await client.write({ sessionId: SID, path: "a.py", content: "print(1)" });
  assert.equal(writeRes.bytes, 10);

  const editRes = await client.edit({ sessionId: SID, path: "a.py", oldText: "1", newText: "2" });
  assert.equal(editRes.replacements, 1);

  const grepRes = await client.grep({ sessionId: SID, pattern: "token" });
  assert.equal(grepRes.matches[0]?.text, "token=***");

  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    ["/exec", "/fs/read", "/fs/write", "/fs/edit", "/fs/grep"],
  );
});

const makePngLike = (total: number): Buffer<ArrayBuffer> => {
  const buf = Buffer.alloc(total);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).copy(buf);
  for (let i = 12; i < total; i++) buf[i] = (Math.imul(i, 2654435761) >>> 24) & 0xff;
  return buf;
};

test("createSandboxClient writeBinary/readBinary 走原生二进制流端点（octet-stream，零 base64 膨胀）", async () => {
  const calls: Array<{ url: URL; method?: string; contentType: string; body: unknown }> = [];
  const png = makePngLike(64 * 1024);
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({
      url,
      method: init?.method,
      contentType: String((init?.headers as Record<string, string> | undefined)?.["content-type"]),
      body: init?.body,
    });
    if (url.pathname === "/fs/write-binary") {
      return new Response(JSON.stringify({ path: "charts/plot.png", bytes: png.byteLength }), { status: 200 });
    }
    if (url.pathname === "/fs/read-binary") {
      return new Response(png, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-sandbox-path": encodeURIComponent("charts/plot.png"),
          "x-sandbox-bytes": String(png.byteLength),
        },
      });
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  };
  const client = createSandboxClient({ baseUrl: "http://sandbox:8090/", fetch: fakeFetch });

  const written = await client.writeBinary({ sessionId: SID, path: "charts/plot.png", data: png });
  assert.deepEqual(written, { path: "charts/plot.png", bytes: png.byteLength });
  const writeCall = calls[0]!;
  assert.equal(writeCall.method, "POST");
  assert.equal(writeCall.url.pathname, "/fs/write-binary");
  assert.equal(writeCall.url.searchParams.get("sessionId"), SID);
  assert.equal(writeCall.url.searchParams.get("path"), "charts/plot.png");
  assert.equal(writeCall.contentType, "application/octet-stream");
  assert.ok(writeCall.body instanceof Uint8Array, "二进制体必须以原始字节发送而非 JSON/base64");
  assert.ok(Buffer.from(writeCall.body as Uint8Array).equals(png));

  const read = await client.readBinary({ sessionId: SID, path: "charts/plot.png" });
  assert.equal(read.path, "charts/plot.png");
  assert.equal(read.bytes, png.byteLength);
  assert.ok(Buffer.isBuffer(read.data) && read.data.equals(png));
  const readCall = calls[1]!;
  assert.equal(readCall.url.pathname, "/fs/read-binary");
  assert.equal(readCall.contentType, "application/json");
  assert.deepEqual(JSON.parse(String(readCall.body)), { sessionId: SID, path: "charts/plot.png" });
});

test("二进制客户端映射 413/429/400/5xx，x-sandbox-path 缺失或非法时回退请求路径，超封顶响应判 invalid_response", async () => {
  const makeClient = (fn: typeof fetch) =>
    createSandboxClient({ baseUrl: "http://sandbox:8090", fetch: fn, retryDelayMs: 1 });
  const isClientError =
    (kind: string, extra: (err: InstanceType<typeof SandboxClientError>) => boolean = () => true) =>
    (err: unknown): boolean =>
      err instanceof SandboxClientError && err.kind === kind && extra(err);

  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "payload_too_large" }), { status: 413 })).writeBinary({
        sessionId: SID,
        path: "a.bin",
        data: Buffer.alloc(16),
      }),
    isClientError("bad_request", (err) => err.status === 413 && err.remoteCode === "payload_too_large"),
  );
  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "sandbox_busy" }), { status: 429 })).writeBinary({
        sessionId: SID,
        path: "a.bin",
        data: Buffer.alloc(16),
      }),
    isClientError("busy"),
  );
  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "not_found", message: "文件不存在" }), { status: 400 })).readBinary({
      sessionId: SID,
      path: "a.bin",
    }),
    isClientError("bad_request", (err) => err.remoteCode === "not_found"),
  );
  await assert.rejects(
    () =>
      makeClient(async () => new Response("oops", { status: 503 })).readBinary({ sessionId: SID, path: "a.bin" }),
    isClientError("http_error"),
  );

  // 响应头缺失/非法/为空时回退为请求路径
  const noHeader = await makeClient(async () => new Response(Buffer.from([1, 2, 3]), { status: 200 })).readBinary({
    sessionId: SID,
    path: "dir/a.bin",
  });
  assert.deepEqual({ path: noHeader.path, bytes: noHeader.bytes, hex: noHeader.data.toString("hex") }, {
    path: "dir/a.bin",
    bytes: 3,
    hex: "010203",
  });
  const badHeader = await makeClient(
    async () =>
      new Response(Buffer.from([1]), { status: 200, headers: { "x-sandbox-path": "%E0%A4%A" } }),
  ).readBinary({ sessionId: SID, path: "dir/a.bin" });
  assert.equal(badHeader.path, "dir/a.bin");
  const emptyHeader = await makeClient(
    async () => new Response(Buffer.from([1]), { status: 200, headers: { "x-sandbox-path": "" } }),
  ).readBinary({ sessionId: SID, path: "dir/a.bin" });
  assert.equal(emptyHeader.path, "dir/a.bin");

  // 服务端声明 x-sandbox-bytes 但实际 body 超出声明 + 余量 → invalid_response
  await assert.rejects(
    () =>
      makeClient(
        async () => new Response(Buffer.alloc(200_000), { status: 200, headers: { "x-sandbox-bytes": "4" } }),
      ).readBinary({ sessionId: SID, path: "a.bin" }),
    isClientError("invalid_response"),
  );
  // content-length 预检：声明即超过封顶，不读 body 直接判无效
  await assert.rejects(
    () =>
      makeClient(
        async () =>
        new Response(Buffer.alloc(4), { status: 200, headers: { "content-length": String(40 * 1024 * 1024) } }),
      ).readBinary({ sessionId: SID, path: "a.bin" }),
    isClientError("invalid_response"),
  );
});

test("createSandboxClient 准确映射 429/400/5xx/畸形 JSON/网络故障与 AbortError", async () => {
  const makeClient = (fn: typeof fetch) =>
    createSandboxClient({ baseUrl: "http://sandbox:8090", fetch: fn, retryDelayMs: 1 });

  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "sandbox_busy" }), { status: 429 })).exec({
        sessionId: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "busy",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "symlink_blocked", message: "bad" }), { status: 400 })).read({
        sessionId: SID,
        path: "a.py",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "bad_request" && err.remoteCode === "symlink_blocked",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response("oops", { status: 500 })).exec({
        sessionId: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "http_error",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response("not-json", { status: 200 })).exec({
        sessionId: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "invalid_response",
  );

  await assert.rejects(
    () =>
      makeClient(async () => {
        throw new TypeError("fetch failed");
      }).exec({ sessionId: SID, command: "printf 1" }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "unavailable",
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      makeClient(async (_u, init) => {
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response("{}", { status: 200 });
      }).exec({ sessionId: SID, command: "printf 1" }, ac.signal),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});

test("只读 read/grep 遇 ECONNREFUSED 瞬时失败自动重试 1 次，exec 不盲目重试", async () => {
  let readAttempts = 0;
  let execAttempts = 0;
  const connErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

  const client = createSandboxClient({
    baseUrl: "http://sandbox:8090",
    retryDelayMs: 1,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/fs/read")) {
        readAttempts += 1;
        if (readAttempts === 1) throw connErr;
        return new Response(
          JSON.stringify({ path: "a.py", content: "ok", totalLines: 1, startLine: 1, endLine: 1, truncated: false }),
          { status: 200 },
        );
      }
      execAttempts += 1;
      throw connErr;
    },
  });

  const r = await client.read({ sessionId: SID, path: "a.py" });
  assert.equal(r.content, "ok");
  assert.equal(readAttempts, 2);

  await assert.rejects(() => client.exec({ sessionId: SID, command: "printf 1" }));
  assert.equal(execAttempts, 1);
});

test("readBinary 分块读取：累计超封顶立即 cancel 读取器并判 invalid_response；content-length 预检早退前取消 body", async () => {
  const makeClient = (fn: typeof fetch, extraSecrets?: string[]) =>
    createSandboxClient({ baseUrl: "http://sandbox:8090", fetch: fn, retryDelayMs: 1, ...(extraSecrets ? { extraSecrets } : {}) });
  const isClientError = (kind: string) => (err: unknown): boolean => err instanceof SandboxClientError && err.kind === kind;

  // 服务端声明 4 字节，实际流式送来 300 KiB：不得整包缓冲后才校验
  let readerCancelled = false;
  let deliveredChunks = 0;
  const streaming = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(100_000));
    },
    pull() {
      deliveredChunks += 1;
    },
    cancel() {
      readerCancelled = true;
    },
  });
  await assert.rejects(
    () =>
      makeClient(async () => new Response(streaming, { status: 200, headers: { "x-sandbox-bytes": "4" } })).readBinary({
        sessionId: SID,
        path: "a.bin",
      }),
    isClientError("invalid_response"),
  );
  assert.equal(readerCancelled, true, "超限后必须 cancel 读取器");

  // content-length 预检早退：必须先取消 body 再抛错
  let bodyCancelled = false;
  const precheckBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
    },
    cancel() {
      bodyCancelled = true;
    },
  });
  await assert.rejects(
    () =>
      makeClient(
        async () => new Response(precheckBody, { status: 200, headers: { "content-length": String(40 * 1024 * 1024) } }),
      ).readBinary({ sessionId: SID, path: "a.bin" }),
    isClientError("invalid_response"),
  );
  assert.equal(bodyCancelled, true, "content-length 预检早退前必须取消 body");

  // 正常分块读取：多块按序拼接，字节一致
  const multi = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3]));
      controller.enqueue(new Uint8Array([4, 5, 6]));
      controller.close();
    },
  });
  const ok = await makeClient(async () => new Response(multi, { status: 200 })).readBinary({ sessionId: SID, path: "dir/a.bin" });
  assert.equal(ok.data.toString("hex"), "010203040506");
  assert.equal(ok.bytes, 6);
  void deliveredChunks;
});

const DESTROY_TEST_LIMITS: SandboxLimits = {
  defaultTimeoutMs: 5000,
  maxTimeoutMs: 10_000,
  maxOutputBytes: 4096,
  maxScriptBytes: 16_384,
  maxFiles: 8,
  maxConcurrent: 2,
  maxWorkspaceBytes: 1_048_576,
  maxImportBytes: 262_144,
  maxWorkspaceFiles: 32,
  workspaceTtlMs: 60_000,
  maxSessions: 8,
  maxReadBytes: 8192,
};

function findBin(name: string): string | undefined {
  try {
    const out = execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** 启动一个允许本机回环来源的真实 sidecar，专供 /session/destroy 端到端用例。 */
async function startDestroyTestServer(t: test.TestContext): Promise<{
  baseUrl: string;
  workRoot: string;
  instance: ReturnType<typeof createSandboxServer>;
}> {
  const root = mkdtempSync(join(tmpdir(), "yg-sb-destroy-"));
  const binParent = join(root, "bin-parent");
  const workRoot = join(root, "ws");
  t.after(() => {
    try {
      chmodSync(join(binParent, "bin"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  const tools: Record<string, string> = { printf: findBin("printf") ?? "/usr/bin/printf", sleep: findBin("sleep") ?? "/bin/sleep" };
  const policy = parseSandboxPolicy({ tools, limits: DESTROY_TEST_LIMITS });
  const binDir = buildWhitelistBinDir(policy, binParent);
  const instance = createSandboxServer({
    policy,
    binDir,
    workRoot,
    isolateUid: false,
    allowLocalOrigin: true,
  });
  await new Promise<void>((resolve) => instance.server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => instance.close());
  const port = (instance.server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, workRoot, instance };
}

test("WorkspaceManager.destroySession：空闲会话先杀进程再删目录并归还 UID 槽位，活跃会话抛 session_busy，未知会话幂等 false", (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), "yg-sb-destroy-ws-"));
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));
  const manager = new WorkspaceManager({
    workRoot,
    limits: { ...DESTROY_TEST_LIMITS, maxSessions: 1 },
    isolateUid: false,
    assignUidForTest: true,
  });
  const isFsError =
    (code: string) =>
    (err: unknown): boolean =>
      err instanceof SandboxFsError && err.code === code;

  const ws = manager.ensureSession(SID);
  assert.equal(ws.uid, 60_000, "maxSessions=1 时唯一槽位应为 uidBase");
  writeFileSync(join(ws.dir, "a.txt"), "hi");
  assert.ok(existsSync(ws.dir));

  // 运行中的会话：拒绝销毁且目录不得被误删
  manager.markActive(SID);
  assert.throws(() => manager.destroySession(SID), isFsError("session_busy"));
  assert.ok(existsSync(ws.dir), "活跃会话目录不得被误删");
  assert.ok(existsSync(join(ws.dir, "a.txt")));
  manager.markIdle(SID);

  // 未知 sessionId 幂等返回 false，不抛错
  assert.equal(manager.destroySession(SID_B), false);

  // 空闲会话：目录物理删除、返回 true；再次销毁幂等 false
  assert.equal(manager.destroySession(SID), true);
  assert.equal(existsSync(ws.dir), false);
  assert.equal(manager.destroySession(SID), false);

  // UID 槽位已归还：maxSessions=1 下新会话立即拿到同一 UID
  const ws2 = manager.ensureSession(SID_B);
  assert.equal(ws2.uid, 60_000);

  // 非法 sessionId 直接拒绝
  assert.throws(() => manager.destroySession("bad"), /sessionId/);
});

test("POST /session/destroy 端到端：运行中会话 409 session_busy 不误删，空闲会话销毁成功，未知会话幂等 destroyed:false", async (t) => {
  const { baseUrl, workRoot } = await startDestroyTestServer(t);
  const client = createSandboxClient({ baseUrl });
  assert.equal(typeof client.destroy, "function", "createSandboxClient 必须实现 destroy");
  const destroy = (sessionId: string, signal?: AbortSignal) => client.destroy!({ sessionId }, signal);

  await client.write({ sessionId: SID, path: "a.txt", content: "hi" });
  assert.ok(existsSync(join(workRoot, SID)), "write 后工作区目录应存在");

  // 运行中：exec 未结束前 destroy 必须 409 session_busy，且目录原样保留
  const running = client.exec({ sessionId: SID, command: "sleep 2" });
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(
    () => destroy(SID),
    (err: unknown) =>
      err instanceof SandboxClientError && err.status === 409 && err.remoteCode === "session_busy",
  );
  assert.ok(existsSync(join(workRoot, SID)), "运行中会话目录不得被误删");
  assert.ok(existsSync(join(workRoot, SID, "a.txt")));
  await running;

  // 空闲：200 { destroyed: true }，目录物理删除
  assert.deepEqual(await destroy(SID), { sessionId: SID, destroyed: true });
  assert.equal(existsSync(join(workRoot, SID)), false);

  // 已销毁 / 未知会话幂等：{ destroyed: false }
  assert.deepEqual(await destroy(SID), { sessionId: SID, destroyed: false });
  assert.deepEqual(await destroy(SID_B), { sessionId: SID_B, destroyed: false });

  // 非 POST 一律 405；非法 sessionId 400
  assert.equal((await fetch(`${baseUrl}/session/destroy`)).status, 405);
  const bad = await fetch(`${baseUrl}/session/destroy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "bad" }),
  });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, "bad_request");
  const missing = await fetch(`${baseUrl}/session/destroy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(missing.status, 400);

  // 销毁后旧文件不可再读（not_found），新会话可重建
  await assert.rejects(
    () => client.read({ sessionId: SID, path: "a.txt" }),
    (err: unknown) => err instanceof SandboxClientError && err.remoteCode === "not_found",
  );
});

test("/fs/write-binary：请求体在途期间并发 /session/destroy 必须 409 session_busy（会话登记与 markActive 前移到读 body 之前，未知会话不再穿透）", async (t) => {
  const { baseUrl, workRoot } = await startDestroyTestServer(t);
  const client = createSandboxClient({ baseUrl });
  const sessionId = "cccccccccccccccc";
  const first = Buffer.from("hello ");
  const second = Buffer.from("slow world");
  const body = Buffer.concat([first, second]);
  const port = Number(new URL(baseUrl).port);

  // 手写慢速上传：先发一半 body 并保持连接，模拟大文件在途
  let finishUpload: () => void = () => {
    throw new Error("upload not started");
  };
  let reqRef: ClientRequest | undefined;
  const upload = new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/fs/write-binary?sessionId=${sessionId}&path=slow.bin`,
        headers: { "content-type": "application/octet-stream", "content-length": String(body.byteLength) },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.write(first);
    finishUpload = () => req.end(second);
    reqRef = req;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  try {
    assert.ok(existsSync(join(workRoot, sessionId)), "读 body 期间会话目录必须已登记存在");
    await assert.rejects(
      () => client.destroy!({ sessionId }),
      (err: unknown) => err instanceof SandboxClientError && err.status === 409 && err.remoteCode === "session_busy",
      "上传在途的会话不得被销毁",
    );
    assert.ok(existsSync(join(workRoot, sessionId)), "在途会话目录不得被误删");
  } catch (err) {
    // 断言失败也收尾上传，不让在途连接拖住 server.close()
    finishUpload();
    reqRef?.destroy();
    throw err;
  }

  // 补齐 body：上传 200 落盘；会话回到 idle 后 destroy 成功
  finishUpload();
  const res = await upload;
  assert.equal(res.status, 200, res.body);
  assert.equal(readFileSync(join(workRoot, sessionId, "slow.bin"), "utf8"), body.toString("utf8"), "按原始字节落盘");
  assert.deepEqual(await client.destroy!({ sessionId }), { sessionId, destroyed: true });
  assert.equal(existsSync(join(workRoot, sessionId)), false);
});

test("SandboxClient.destroy 走 POST /session/destroy 并映射 409 session_busy 与畸形响应", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  let nextStatus = 200;
  let nextBody: unknown = { sessionId: SID, destroyed: true };
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify(nextBody), { status: nextStatus });
  };
  const client = createSandboxClient({ baseUrl: "http://sandbox:8090/", fetch: fakeFetch });

  assert.deepEqual(await client.destroy!({ sessionId: SID }), { sessionId: SID, destroyed: true });
  assert.equal(calls[0]?.url, "http://sandbox:8090/session/destroy");
  assert.deepEqual(calls[0]?.body, { sessionId: SID });

  nextStatus = 409;
  nextBody = { error: "session_busy", message: "会话仍有运行中的命令，暂不可销毁" };
  await assert.rejects(
    () => client.destroy!({ sessionId: SID }),
    (err: unknown) =>
      err instanceof SandboxClientError && err.status === 409 && err.remoteCode === "session_busy" && !/sk-/.test(err.message),
  );

  nextStatus = 200;
  nextBody = { destroyed: true };
  await assert.rejects(
    () => client.destroy!({ sessionId: SID }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "invalid_response",
  );
});

test("非 2xx 响应里的 sidecar 错误消息先清洗脱敏再进 SandboxClientError", async () => {
  const secret = "sk-LEAKME1234567890abcd";
  const client = createSandboxClient({
    baseUrl: "http://sandbox:8090",
    fetch: async () =>
      new Response(JSON.stringify({ error: "bad_path", message: `拒绝 ${secret} /hosts/secret\u0007` }), { status: 400 }),
    retryDelayMs: 1,
    extraSecrets: [secret],
  });
  for (const call of [() => client.readBinary({ sessionId: SID, path: "a.bin" }), () => client.writeBinary({ sessionId: SID, path: "a.bin", data: Buffer.alloc(1) })]) {
    await assert.rejects(call, (err: unknown) => {
      assert.ok(err instanceof SandboxClientError);
      assert.equal(err.remoteCode, "bad_path");
      assert.ok(!err.message.includes(secret), `错误消息不得携带密钥：${err.message}`);
      assert.ok(!err.message.includes("\u0007"), "错误消息须经清洗");
      return true;
    });
  }
});
