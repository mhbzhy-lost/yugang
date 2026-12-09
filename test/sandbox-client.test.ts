import test from "node:test";
import assert from "node:assert/strict";
import { SandboxClientError, createSandboxClient, sanitizeSandboxOutput } from "../src/sandbox/client.ts";

const SID = "aaaaaaaaaaaaaaaa";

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
