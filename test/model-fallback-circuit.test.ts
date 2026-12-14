import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FALLBACK_COOLDOWN_MS,
  DEFAULT_FALLBACK_FAILURE_THRESHOLD,
  buildCandidateChain,
  classifyFallbackError,
  createModelCircuitBreaker,
  modelKey,
  runWithModelFallback,
} from "../src/model/fallback.ts";

const PRIMARY = { provider: "local", modelId: "qwen-local" };
const FB1 = { provider: "zai", modelId: "glm-5.4" };
const FB2 = { provider: "deepseek", modelId: "deepseek-flash" };

test("classifyFallbackError：覆盖硬不可用 / 瞬态 / 内容审核 / 能力不匹配 / 上下文超长 / 主动取消 / 普通 400", () => {
  assert.equal(DEFAULT_FALLBACK_COOLDOWN_MS, 180_000);
  assert.equal(DEFAULT_FALLBACK_FAILURE_THRESHOLD, 2);

  for (const detail of [
    "connect ECONNREFUSED 127.0.0.1:8080",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "getaddrinfo ENOTFOUND api.example.com",
    "connect ETIMEDOUT",
    "read ECONNRESET",
    "TypeError: fetch failed",
    "socket hang up",
    "SSE 首包无响应超时（25s）",
    "insufficient_quota",
    "insufficient balance",
    "账户余额不足",
  ]) {
    const res = classifyFallbackError(detail);
    assert.equal(res.failover, true, detail);
    assert.equal(res.tripWeight, "immediate", detail);
    assert.equal(res.kind, "unavailable", detail);
  }

  for (const status of [502, 503, 504, 520, 522, 524, 401, 402, 403]) {
    const res = classifyFallbackError(`upstream ${status}`, status);
    assert.equal(res.failover, true, String(status));
    assert.equal(res.tripWeight, "immediate", String(status));
    assert.equal(res.kind, "unavailable", String(status));
  }

  for (const [detail, status, expectedKind] of [
    ["429 Too Many Requests", 429, "rate_limited"],
    ['{"code":"1302"}', undefined, "rate_limited"],
    ["500 Internal Server Error", 500, "upstream"],
    ["501 Not Implemented", 501, "upstream"],
    ["505 HTTP Version Not Supported", 505, "upstream"],
    ["upstream overloaded", undefined, "upstream"],
    ["SSE 流中断/无响应超时（5s）", undefined, "upstream"],
    ["model_error", undefined, "upstream"],
  ] as const) {
    const res = classifyFallbackError(detail, status);
    assert.equal(res.failover, true, detail);
    assert.equal(res.tripWeight, "normal", detail);
    assert.equal(res.kind, expectedKind, detail);
  }

  for (const [detail, status, expectedKind] of [
    ['400 {"code":"1301"}', 400, "content_filtered"],
    ["400 content_filter triggered", 400, "content_filtered"],
    ["400 safety blocked", 400, "content_filtered"],
    ["400 触发敏感词过滤", 400, "content_filtered"],
    ["takes no image input", 400, "capability_mismatch"],
    ["image input not supported", undefined, "capability_mismatch"],
  ] as const) {
    const res = classifyFallbackError(detail, status);
    assert.equal(res.failover, true, detail);
    assert.equal(res.tripWeight, "none", detail);
    assert.equal(res.kind, expectedKind, detail);
  }

  for (const detail of ["context_length_exceeded", "maximum context length is 128000", "too many tokens"]) {
    const res = classifyFallbackError(detail, 400);
    assert.equal(res.failover, false, detail);
    assert.equal(res.tripWeight, "none", detail);
    assert.equal(res.kind, "context_overflow", detail);
  }

  const badReq = classifyFallbackError("400 invalid parameter", 400);
  assert.equal(badReq.failover, false);
  assert.equal(badReq.tripWeight, "none");
  assert.equal(badReq.kind, "non_retryable");

  const aborted = classifyFallbackError("Request was aborted", undefined, { aborted: true });
  assert.equal(aborted.failover, false);
  assert.equal(aborted.tripWeight, "none");
  assert.equal(aborted.kind, "aborted");
});

test("熔断状态机：immediate 1 次打开、normal 连续 2 次打开、冷却期内跳过主模型", () => {
  let now = 1_000;
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, failureThreshold: 2, now: () => now, log: () => {} });
  const chain = buildCandidateChain(PRIMARY, [FB1, FB2]);

  // normal 失败 1 次：保持 closed，不跳过主模型
  circuit.recordFailure(PRIMARY, classifyFallbackError("500 internal", 500));
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit.snapshot(PRIMARY).failures, 1);
  assert.equal(circuit.peekActive(chain), PRIMARY);

  // normal 失败第 2 次：打开 open
  circuit.recordFailure(PRIMARY, classifyFallbackError("429 rate limit", 429));
  assert.equal(circuit.snapshot(PRIMARY).state, "open");
  assert.equal(circuit.peekActive(chain), FB1);
  assert.deepEqual(
    circuit.selectCandidates(chain).map((s) => modelKey(s.candidate)),
    [modelKey(FB1), modelKey(FB2)],
  );

  // immediate 失败 1 次直接打开
  circuit.recordFailure(FB1, classifyFallbackError("connect ECONNREFUSED"));
  assert.equal(circuit.snapshot(FB1).state, "open");
  assert.equal(circuit.peekActive(chain), FB2);
});

test("Review Focus #4：半开并发单探针与租约防泄漏（异常/abort 均释放）", async () => {
  let now = 1_000;
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, now: () => now, log: () => {} });
  const chain = buildCandidateChain(PRIMARY, [FB1]);

  circuit.recordFailure(PRIMARY, classifyFallbackError("SSE 首包无响应超时（25s）"));
  assert.equal(circuit.snapshot(PRIMARY).state, "open");

  // 推进时钟越过冷却期 -> half_open
  now += 180_001;
  assert.equal(circuit.snapshot(PRIMARY).state, "half_open");

  // 并发两次 selectCandidates：第 1 次拿唯一探针，第 2 次跳过 primary 直返 [FB1]
  const first = circuit.selectCandidates(chain);
  assert.deepEqual(first.map((s) => modelKey(s.candidate)), [modelKey(PRIMARY), modelKey(FB1)]);
  assert.equal(first[0]!.isHalfOpenProbe, true);
  assert.equal(circuit.snapshot(PRIMARY).probing, true);

  const second = circuit.selectCandidates(chain);
  assert.deepEqual(second.map((s) => modelKey(s.candidate)), [modelKey(FB1)]);
  assert.equal(second[0]!.isHalfOpenProbe, false);

  // 归还租约后，验证 runWithModelFallback 异常和 AbortSignal 中断时均不泄漏探针
  first[0]!.releaseProbe();
  assert.equal(circuit.snapshot(PRIMARY).probing, false);

  // Case A：探针抛出非 failover 异常（如代码 bug / non_retryable）→ finally 必须释放租约
  await assert.rejects(
    () => runWithModelFallback(
      { role: "main", candidates: chain, circuit, classifyError: () => ({ failover: false, tripWeight: "none", kind: "non_retryable" }) },
      async (ref) => {
        assert.equal(modelKey(ref), modelKey(PRIMARY));
        throw new Error("bad args");
      },
    ),
    /bad args/,
  );
  assert.equal(circuit.snapshot(PRIMARY).probing, false, "异常后租约必须释放");

  // Case B：探针被 AbortSignal 中断 → finally 必须释放租约
  const ac = new AbortController();
  await assert.rejects(
    () => runWithModelFallback(
      { role: "main", candidates: chain, circuit, signal: ac.signal },
      async (ref) => {
        assert.equal(modelKey(ref), modelKey(PRIMARY));
        ac.abort();
        throw new Error("aborted");
      },
    ),
  );
  assert.equal(circuit.snapshot(PRIMARY).probing, false, "abort 后租约必须释放");

  // Case C：探针成功 → 恢复 closed 并清零失败计数
  const ok = await runWithModelFallback(
    { role: "main", candidates: chain, circuit },
    async (ref, meta) => {
      assert.equal(modelKey(ref), modelKey(PRIMARY));
      assert.equal(meta.isHalfOpenProbe, true);
      return "recovered";
    },
  );
  assert.equal(ok.value, "recovered");
  assert.equal(ok.usedFallback, false);
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit.snapshot(PRIMARY).failures, 0);
  assert.equal(circuit.snapshot(PRIMARY).probing, false);
});

test("Review Focus #5：全开降级按最早到期重探，内容审核 400/1301 走兜底但不熔断健康服务", async () => {
  let now = 10_000;
  const circuit = createModelCircuitBreaker({ cooldownMs: 180_000, now: () => now, log: () => {} });
  const chain = buildCandidateChain(PRIMARY, [FB1, FB2]);

  // 内容审核 400/1301：切兜底成功，但主模型仍为 closed
  const filteredRes = await runWithModelFallback(
    { role: "vision", candidates: chain, circuit },
    async (ref) => {
      if (modelKey(ref) === modelKey(PRIMARY)) {
        const err = new Error('400 {"code":"1301"}') as Error & { status?: number };
        err.status = 400;
        throw err;
      }
      return `ok-by-${ref.modelId}`;
    },
  );
  assert.equal(filteredRes.value, "ok-by-glm-5.4");
  assert.equal(filteredRes.usedFallback, true);
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit.snapshot(PRIMARY).failures, 0);

  // 让全链按不同时间全部进入 open：FB1 最早到期，其次 FB2，最后 PRIMARY
  circuit.recordFailure(FB1, classifyFallbackError("ECONNREFUSED"));
  now += 1_000;
  circuit.recordFailure(FB2, classifyFallbackError("ECONNREFUSED"));
  now += 1_000;
  circuit.recordFailure(PRIMARY, classifyFallbackError("ECONNREFUSED"));

  // 全开时不得直接抛拒，应按 openUntil 最早顺序（FB1 -> FB2 -> PRIMARY）依次尝试
  const tried: string[] = [];
  const degraded = await runWithModelFallback(
    { role: "main", candidates: chain, circuit },
    async (ref) => {
      tried.push(modelKey(ref));
      if (modelKey(ref) === modelKey(FB1)) {
        throw new Error("connect ECONNREFUSED");
      }
      return "healed";
    },
  );
  assert.equal(degraded.value, "healed");
  assert.deepEqual(tried, [modelKey(FB1), modelKey(FB2)]);
  assert.equal(circuit.snapshot(FB2).state, "closed");
});

test("buildCandidateChain 去重保序且 failover=false 立即重抛不切兜底", async () => {
  const chain = buildCandidateChain(PRIMARY, [PRIMARY, FB1, FB1, FB2]);
  assert.deepEqual(chain.map(modelKey), [modelKey(PRIMARY), modelKey(FB1), modelKey(FB2)]);

  const tried: string[] = [];
  await assert.rejects(
    () => runWithModelFallback(
      {
        role: "drawer",
        candidates: chain,
        classifyError: () => ({ failover: false, tripWeight: "none", kind: "non_retryable" }),
      },
      async (ref) => {
        tried.push(modelKey(ref));
        throw new Error("invalid_args");
      },
    ),
    /invalid_args/,
  );
  assert.deepEqual(tried, [modelKey(PRIMARY)]);
});

test("F-40fa6a19e027 & F-94dd9830bfec：多候选同为 half_open 时提前返回或抛错必释放后续探针租约", async () => {
  let now = 3_000_000;
  const circuit = createModelCircuitBreaker({ cooldownMs: 10_000, failureThreshold: 2, now: () => now, log: () => {} });
  const chain = [PRIMARY, FB1];

  // PRIMARY 与 FB1 都曾熔断，随后一起冷却到期进入 half_open
  circuit.recordFailure(PRIMARY, classifyFallbackError("ECONNREFUSED"));
  circuit.recordFailure(FB1, classifyFallbackError("ECONNREFUSED"));
  now += 10_001;
  assert.equal(circuit.snapshot(PRIMARY).state, "half_open");
  assert.equal(circuit.snapshot(FB1).state, "half_open");

  // idx=0 成功返回后，未执行到的 FB1 探针租约必须已释放（probing === false）
  const ok = await runWithModelFallback(
    { role: "main", candidates: chain, circuit },
    async () => "recovered",
  );
  assert.equal(ok.value, "recovered");
  assert.equal(circuit.snapshot(PRIMARY).state, "closed");
  assert.equal(circuit.snapshot(FB1).probing, false, "提前返回后 FB1 探针租约不得泄漏");

  // 再次令两者进入 half_open，idx=0 抛不可切换错误后 FB1 探针租约同样必须释放
  circuit.recordFailure(PRIMARY, classifyFallbackError("ECONNREFUSED"));
  now += 10_001;
  await assert.rejects(
    () => runWithModelFallback(
      {
        role: "main",
        candidates: chain,
        circuit,
        classifyError: () => ({ failover: false, tripWeight: "none", kind: "non_retryable" }),
      },
      async () => {
        throw new Error("bad request");
      },
    ),
    /bad request/,
  );
  assert.equal(circuit.snapshot(PRIMARY).probing, false);
  assert.equal(circuit.snapshot(FB1).probing, false, "不可切换异常退出后 FB1 探针租约不得泄漏");
});
