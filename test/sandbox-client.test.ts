import test from "node:test";
import assert from "node:assert/strict";
import { SandboxClientError, createSandboxClient, sanitizeSandboxOutput } from "../src/sandbox/client.ts";

const SID = "qq_group_1001";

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

  const execRes = await client.exec({ scopeDir: SID, command: "python3 a.py" });
  assert.equal(execRes.stdout, "ans=42\n***\n");
  assert.equal(execRes.stderr, "Bearer ***");

  const readRes = await client.read({ scopeDir: SID, path: "a.py" });
  assert.equal(readRes.content, "key=***\nline2");

  const writeRes = await client.write({ scopeDir: SID, path: "a.py", content: "print(1)" });
  assert.equal(writeRes.bytes, 10);

  const editRes = await client.edit({ scopeDir: SID, path: "a.py", oldText: "1", newText: "2" });
  assert.equal(editRes.replacements, 1);

  const grepRes = await client.grep({ scopeDir: SID, pattern: "token" });
  assert.equal(grepRes.matches[0]?.text, "token=***");

  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    ["/exec", "/fs/read", "/fs/write", "/fs/edit", "/fs/grep"],
  );
  for (const c of calls) {
    assert.equal((c.body as { scopeDir: string }).scopeDir, SID);
  }
});

test("createSandboxClient 准确映射 429/400/5xx/畸形 JSON/网络故障与 AbortError", async () => {
  const makeClient = (fn: typeof fetch) =>
    createSandboxClient({ baseUrl: "http://sandbox:8090", fetch: fn, retryDelayMs: 1 });

  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "sandbox_busy" }), { status: 429 })).exec({
        scopeDir: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "busy",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response(JSON.stringify({ error: "symlink_blocked", message: "bad" }), { status: 400 })).read({
        scopeDir: SID,
        path: "a.py",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "bad_request" && err.remoteCode === "symlink_blocked",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response("oops", { status: 500 })).exec({
        scopeDir: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "http_error",
  );

  await assert.rejects(
    () =>
      makeClient(async () => new Response("not-json", { status: 200 })).exec({
        scopeDir: SID,
        command: "printf 1",
      }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "invalid_response",
  );

  await assert.rejects(
    () =>
      makeClient(async () => {
        throw new TypeError("fetch failed");
      }).exec({ scopeDir: SID, command: "printf 1" }),
    (err: unknown) => err instanceof SandboxClientError && err.kind === "unavailable",
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      makeClient(async (_u, init) => {
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response("{}", { status: 200 });
      }).exec({ scopeDir: SID, command: "printf 1" }, ac.signal),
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

  const r = await client.read({ scopeDir: SID, path: "a.py" });
  assert.equal(r.content, "ok");
  assert.equal(readAttempts, 2);

  await assert.rejects(() => client.exec({ scopeDir: SID, command: "printf 1" }));
  assert.equal(execAttempts, 1);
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
  await assert.rejects(
    () => client.read({ scopeDir: SID, path: "a.txt" }),
    (err: unknown) => {
      assert.ok(err instanceof SandboxClientError);
      assert.equal(err.remoteCode, "bad_path");
      assert.ok(!err.message.includes(secret), `错误消息不得携带密钥：${err.message}`);
      assert.ok(!err.message.includes("\u0007"), "错误消息须经清洗");
      return true;
    },
  );
});
