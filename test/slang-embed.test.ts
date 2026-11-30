/**
 * Task 5：阿里云百炼 dashscope OpenAI 兼容 Embedding 客户端与降级封装单测。
 *
 * 全部注入 mock fetch（及本地回环 CONNECT 代理桩验证 proxy 分支），不发真实外网请求：
 *  - l2Normalize 与按响应 index 排序；
 *  - batchSize = 10 批量分片、超长文本 <= 1000 字截断、空串兜底替换为 " "；
 *  - Review Focus #1：apiKey === "" 立即抛 no_key 且不发请求；HTTP 403/404/500 响应体回显 key 时严格脱敏；
 *  - malformed JSON / 缺失 data / index 越界或重复 -> bad_response；超时 -> timeout；网络异常 -> network；
 *  - probe() 成功返回 { ok: true, dimensions, latencyMs }，失败返回 { ok: false, reason } 不抛异常且不泄露 key；
 *  - AbortSignal 取消立即中止请求并原样抛 AbortError；
 *  - config.proxy 非空时走 createProxyFetch（不设置进程级 NODE_USE_ENV_PROXY）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { EmbeddingModelConfig } from "../src/model/config.ts";
import {
  EmbeddingUnavailableError,
  createEmbeddingClient,
  l2Normalize,
  type EmbeddingUsageEvent,
} from "../src/slang/embed.ts";

const TEST_KEY = "sk-dashscope-secret-test-9876543210";

function makeConfig(overrides: Partial<EmbeddingModelConfig> = {}): EmbeddingModelConfig {
  return {
    provider: "dashscope",
    modelId: "text-embedding-v4",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: TEST_KEY,
    dimensions: 512,
    ...overrides,
  };
}

function l2Norm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

test("l2Normalize 对普通向量归一化且对零向量保持安全", () => {
  const unit = l2Normalize([3, 4]);
  assert.ok(unit instanceof Float32Array);
  assert.equal(unit.length, 2);
  assert.ok(Math.abs(unit[0]! - 0.6) < 1e-6);
  assert.ok(Math.abs(unit[1]! - 0.8) < 1e-6);
  assert.ok(Math.abs(l2Norm(unit) - 1) < 1e-5);

  const zero = l2Normalize([0, 0, 0]);
  assert.deepEqual([...zero], [0, 0, 0]);
});

test("正常调用：POST <baseUrl>/embeddings、Bearer 鉴权、按 index 排序并 L2 归一化", async () => {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    return new Response(
      JSON.stringify({
        data: [
          { object: "embedding", index: 1, embedding: [0, 5, 12] },
          { object: "embedding", index: 0, embedding: [3, 4, 0] },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const client = createEmbeddingClient(
    makeConfig({ baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/" }),
    { fetch: fakeFetch },
  );
  assert.equal(client.modelId, "text-embedding-v4");
  assert.equal(client.dimensions, 512);

  const vectors = await client.embedTexts(["文本A", "文本B"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings");
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${TEST_KEY}`);
  assert.equal(calls[0]!.headers.get("content-type"), "application/json");
  assert.deepEqual(calls[0]!.body, {
    model: "text-embedding-v4",
    input: ["文本A", "文本B"],
    dimensions: 512,
  });

  assert.equal(vectors.length, 2);
  // index 0 -> [3, 4, 0] => [0.6, 0.8, 0]
  assert.ok(Math.abs(l2Norm(vectors[0]!) - 1) < 1e-5);
  assert.ok(Math.abs(vectors[0]![0]! - 0.6) < 1e-5);
  assert.ok(Math.abs(vectors[0]![1]! - 0.8) < 1e-5);
  // index 1 -> [0, 5, 12] => [0, 5/13, 12/13]
  assert.ok(Math.abs(l2Norm(vectors[1]!) - 1) < 1e-5);
  assert.ok(Math.abs(vectors[1]![1]! - 5 / 13) < 1e-5);
  assert.ok(Math.abs(vectors[1]![2]! - 12 / 13) < 1e-5);
});

test("文本预处理：空串兜底替换为单空格、超长文本按码点截断 <= 1000 字、空数组不发请求", async () => {
  const receivedInputs: string[][] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { input: string[] };
    receivedInputs.push(parsed.input);
    return new Response(
      JSON.stringify({
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0] })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const client = createEmbeddingClient(makeConfig(), { fetch: fakeFetch });
  const emptyVecs = await client.embedTexts([]);
  assert.deepEqual(emptyVecs, []);
  assert.equal(receivedInputs.length, 0);

  // 999 个 'a' + 2 个代理对 emoji（共 1001 码点） -> 截断为 1000 码点且不劈开代理对
  const longWithEmoji = "a".repeat(999) + "😀😁";
  const vecs = await client.embedTexts(["", longWithEmoji]);
  assert.equal(vecs.length, 2);
  assert.equal(receivedInputs.length, 1);
  assert.equal(receivedInputs[0]![0], " ");
  assert.equal([...receivedInputs[0]![1]!].length, 1000);
  assert.equal(receivedInputs[0]![1], "a".repeat(999) + "😀");
});

test("批量分片：23 条文本按默认 batchSize = 10 拆为 10 + 10 + 3 三批", async () => {
  const batchSizes: number[] = [];
  let seq = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { input: string[] };
    batchSizes.push(parsed.input.length);
    const data = parsed.input.map((_, index) => {
      seq += 1;
      return { index, embedding: [seq, 1] };
    });
    return new Response(JSON.stringify({ data }), { status: 200 });
  };

  const client = createEmbeddingClient(makeConfig(), { fetch: fakeFetch });
  const texts = Array.from({ length: 23 }, (_, i) => `item-${i}`);
  const vectors = await client.embedTexts(texts);
  assert.deepEqual(batchSizes, [10, 10, 3]);
  assert.equal(vectors.length, 23);
  for (const vec of vectors) {
    assert.ok(Math.abs(l2Norm(vec) - 1) < 1e-5);
  }
});

test("Review Focus #1：apiKey 为空立即抛 EmbeddingUnavailableError('no_key') 且不发请求", async () => {
  let called = 0;
  const fakeFetch: typeof fetch = async () => {
    called += 1;
    return new Response("{}", { status: 200 });
  };

  for (const apiKey of ["", "   "]) {
    const client = createEmbeddingClient(makeConfig({ apiKey }), { fetch: fakeFetch });
    await assert.rejects(
      () => client.embedTexts(["测试"]),
      (err: unknown) => err instanceof EmbeddingUnavailableError && err.reason === "no_key",
    );
  }
  assert.equal(called, 0);
});

test("Review Focus #1：HTTP 403/404/500 响应体回显 key 时脱敏，绝不泄露 apiKey", async () => {
  const splitKey = `${TEST_KEY.slice(0, 8)}\u200B${TEST_KEY.slice(8)}`;
  for (const status of [403, 404, 500]) {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: `Invalid key ${TEST_KEY} with header Bearer ${TEST_KEY} and hidden ${splitKey}`,
          },
        }),
        { status },
      );

    const client = createEmbeddingClient(makeConfig(), { fetch: fakeFetch });
    await assert.rejects(
      () => client.embedTexts(["测试"]),
      (err: unknown) => {
        assert.ok(err instanceof EmbeddingUnavailableError);
        assert.equal(err.reason, "http_error");
        assert.ok(err.message.includes(String(status)));
        assert.equal(err.message.includes(TEST_KEY), false, `错误消息泄露了 key: ${err.message}`);
        assert.equal(err.message.includes(TEST_KEY.slice(8)), false, `错误消息泄露了分段 key: ${err.message}`);
        return true;
      },
    );
  }
});

test("异常分类：畸形响应 -> bad_response，网络抛错 -> network（脱敏），超时 -> timeout", async () => {
  // 1) bad_response 多种情况
  const badCases: { input: string[]; body: string }[] = [
    { input: ["only-one"], body: "not-json" },
    { input: ["only-one"], body: JSON.stringify({ ok: true }) },
    {
      input: ["only-one"],
      body: JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3, 4] }] }),
    },
    {
      input: ["a", "b"],
      body: JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [3, 4] }] }),
    },
    {
      input: ["only-one"],
      body: JSON.stringify({ data: [{ index: 1, embedding: [1, 2] }] }),
    },
    { input: ["only-one"], body: JSON.stringify({ data: [{ index: 0, embedding: [] }] }) },
    { input: ["only-one"], body: JSON.stringify({ data: [{ index: 0, embedding: ["nan"] }] }) },
  ];
  for (const { input, body } of badCases) {
    const client = createEmbeddingClient(makeConfig(), {
      fetch: async () => new Response(body, { status: 200 }),
    });
    await assert.rejects(
      () => client.embedTexts(input),
      (err: unknown) => err instanceof EmbeddingUnavailableError && err.reason === "bad_response",
    );
  }

  // 2) network error + key 脱敏
  const netClient = createEmbeddingClient(makeConfig(), {
    fetch: async () => {
      throw new Error(`request failed with key=${TEST_KEY}`);
    },
  });
  await assert.rejects(
    () => netClient.embedTexts(["a"]),
    (err: unknown) =>
      err instanceof EmbeddingUnavailableError &&
      err.reason === "network" &&
      !err.message.includes(TEST_KEY),
  );

  // 3) timeout
  const timeoutClient = createEmbeddingClient(makeConfig(), {
    timeoutMs: 25,
    fetch: async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  });
  await assert.rejects(
    () => timeoutClient.embedTexts(["a"]),
    (err: unknown) => err instanceof EmbeddingUnavailableError && err.reason === "timeout",
  );
});

test("probe() 成功返回 dimensions 与 latencyMs，失败返回 { ok: false, reason } 不抛异常且不泄露 key", async () => {
  const okClient = createEmbeddingClient(makeConfig({ dimensions: 4 }), {
    fetch: async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3, 4] }] }), { status: 200 }),
  });
  const okRes = await okClient.probe();
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.dimensions, 4);
    assert.equal(typeof okRes.latencyMs, "number");
    assert.ok(okRes.latencyMs >= 0);
  }

  const noKeyClient = createEmbeddingClient(makeConfig({ apiKey: "" }), {
    fetch: async () => {
      throw new Error("should not be called");
    },
  });
  const noKeyRes = await noKeyClient.probe();
  assert.equal(noKeyRes.ok, false);
  if (!noKeyRes.ok) {
    assert.match(noKeyRes.reason, /no_key/);
  }

  const forbiddenClient = createEmbeddingClient(makeConfig(), {
    fetch: async () => new Response(`denied for ${TEST_KEY}`, { status: 403 }),
  });
  const forbiddenRes = await forbiddenClient.probe();
  assert.equal(forbiddenRes.ok, false);
  if (!forbiddenRes.ok) {
    assert.equal(forbiddenRes.reason.includes(TEST_KEY), false);
    assert.match(forbiddenRes.reason, /403/);
  }
});

test("取消信号 AbortSignal 正确中止请求并原样抛 AbortError", async () => {
  // 1) 已取消信号：不发请求
  let fetchCalled = 0;
  const preAborted = new AbortController();
  preAborted.abort();
  const client1 = createEmbeddingClient(makeConfig(), {
    fetch: async () => {
      fetchCalled += 1;
      return new Response("{}", { status: 200 });
    },
  });
  await assert.rejects(
    () => client1.embedTexts(["hello"], preAborted.signal),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  assert.equal(fetchCalled, 0);

  // 2) 请求进行中取消：立即中止并原样抛 AbortError（不包装成 EmbeddingUnavailableError）
  const ctrl = new AbortController();
  const client2 = createEmbeddingClient(makeConfig(), {
    fetch: async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
        setTimeout(() => ctrl.abort(), 15);
      }),
  });
  await assert.rejects(
    () => client2.embedTexts(["hello"], ctrl.signal),
    (err: unknown) =>
      err instanceof Error &&
      err.name === "AbortError" &&
      !(err instanceof EmbeddingUnavailableError),
  );
});

test("代理支持：config.proxy 非空时经 createProxyFetch 走 CONNECT 隧道且不设进程级 NODE_USE_ENV_PROXY", async (t) => {
  const beforeEnv = process.env.NODE_USE_ENV_PROXY;
  let connectTarget: string | undefined;

  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  proxyServer.on("connect", (req, socket) => {
    connectTarget = req.url;
    socket.destroy();
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  t.after(() => proxyServer.close());

  const addr = proxyServer.address();
  assert.ok(addr && typeof addr !== "string");
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  const client = createEmbeddingClient(
    makeConfig({
      baseUrl: "https://dashscope.example.invalid/compatible-mode/v1",
      proxy: proxyUrl,
    }),
  );

  await assert.rejects(
    () => client.embedTexts(["proxy test"]),
    (err: unknown) => err instanceof EmbeddingUnavailableError && err.reason === "network",
  );
  assert.equal(connectTarget, "dashscope.example.invalid:443");
  assert.equal(process.env.NODE_USE_ENV_PROXY, beforeEnv);
});

test("usage 上报：/embeddings 返回 usage 时按成功分片逐批触发 onUsage（含 provider/modelId/batchCount）", async () => {
  const events: EmbeddingUsageEvent[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { input: string[] };
    return new Response(
      JSON.stringify({
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0] })),
        usage: { prompt_tokens: parsed.input.length * 4, total_tokens: parsed.input.length * 4 },
      }),
      { status: 200 },
    );
  };

  const client = createEmbeddingClient(makeConfig(), {
    fetch: fakeFetch,
    batchSize: 2,
    onUsage: (event) => events.push(event),
  });
  const vectors = await client.embedTexts(["a", "b", "c"]);
  assert.equal(vectors.length, 3);
  assert.deepEqual(events, [
    { provider: "dashscope", modelId: "text-embedding-v4", batchCount: 2, promptTokens: 8, totalTokens: 8 },
    { provider: "dashscope", modelId: "text-embedding-v4", batchCount: 1, promptTokens: 4, totalTokens: 4 },
  ]);
});

test("usage 上报：缺 total_tokens 回退 prompt_tokens；缺失 / 非法 / 全零 usage 安全跳过", async () => {
  const cases: { usage: unknown; expected: { promptTokens: number; totalTokens: number } | undefined }[] = [
    { usage: { prompt_tokens: 7 }, expected: { promptTokens: 7, totalTokens: 7 } },
    { usage: { total_tokens: 9 }, expected: { promptTokens: 0, totalTokens: 9 } },
    { usage: undefined, expected: undefined },
    { usage: { prompt_tokens: -3, total_tokens: "9" }, expected: undefined },
    { usage: { prompt_tokens: 0, total_tokens: 0 }, expected: undefined },
    { usage: "broken", expected: undefined },
  ];
  for (const { usage, expected } of cases) {
    const events: EmbeddingUsageEvent[] = [];
    const client = createEmbeddingClient(makeConfig(), {
      fetch: async () =>
        new Response(
          JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }], ...(usage !== undefined ? { usage } : {}) }),
          { status: 200 },
        ),
      onUsage: (event) => events.push(event),
    });
    const vectors = await client.embedTexts(["a"]);
    assert.equal(vectors.length, 1);
    if (expected) {
      assert.equal(events.length, 1);
      assert.equal(events[0]!.promptTokens, expected.promptTokens);
      assert.equal(events[0]!.totalTokens, expected.totalTokens);
      assert.equal(events[0]!.batchCount, 1);
    } else {
      assert.equal(events.length, 0, `usage=${JSON.stringify(usage)} 不应上报`);
    }
  }
});

test("usage 回调抛错被隔离：onUsage 异常绝不影响向量主返回", async () => {
  const client = createEmbeddingClient(makeConfig(), {
    fetch: async () =>
      new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [3, 4] }],
          usage: { prompt_tokens: 5, total_tokens: 5 },
        }),
        { status: 200 },
      ),
    onUsage: () => {
      throw new Error("usage sink exploded");
    },
  });
  const vectors = await client.embedTexts(["a"]);
  assert.equal(vectors.length, 1);
  assert.ok(Math.abs(l2Norm(vectors[0]!) - 1) < 1e-5);
});
