import test from "node:test";
import assert from "node:assert/strict";
import { validateReadLinkUrl, executeReadLinkAsync } from "../src/worker/read-link-kernel.ts";
import { acquireWorkerLock, releaseWorkerLock } from "../src/worker/host.ts";
import type { WorkerHostDeps } from "../src/worker/types.ts";

test("validateReadLinkUrl：仅允许合法公网 http(s) URL，拒绝非 http(s) 与内网地址", () => {
  assert.deepEqual(validateReadLinkUrl("https://example.com/article?id=1"), {
    ok: true,
    url: "https://example.com/article?id=1",
  });
  assert.deepEqual(validateReadLinkUrl("  http://news.ycombinator.com/item?id=42  "), {
    ok: true,
    url: "http://news.ycombinator.com/item?id=42",
  });

  for (const bad of [
    "",
    "   ",
    "not a url",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://example.com/a",
    "http://127.0.0.1:8080/admin",
    "http://localhost/secret",
    "http://192.168.1.1/",
    "http://10.0.0.5/internal",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]:3000/",
  ]) {
    const r = validateReadLinkUrl(bad);
    assert.equal(r.ok, false, `应拒绝：${bad}`);
  }
});

test("executeReadLinkAsync：复用共享 inFlightLocks 单飞锁、异步执行一次性 Worker 且仅回注纯文本描述", async () => {
  const inFlightLocks = new Set<string>();
  const completed: Array<{ jobId: string; url: string; summary: string; status: string }> = [];
  let releaseWorker!: () => void;
  const workerGate = new Promise<void>((r) => {
    releaseWorker = r;
  });
  let receivedDeliveryMode = "";
  let receivedDrawEnabled: boolean | undefined;

  const hostDeps = {
    inFlightLocks,
    ehGroups: new Set<string>(),
    aria2Configured: false,
    models: {} as never,
    resolveCandidates: () => [{ provider: "p", id: "m" }],
    systemTemplate: "worker",
    runTurn: async (runInput: { deliveryMode: string; policy: { draw: boolean } }) => {
      receivedDeliveryMode = runInput.deliveryMode;
      receivedDrawEnabled = runInput.policy.draw;
      await workerGate;
      return {
        status: "ok" as const,
        summary: "文章摘要：这是一篇关于 TypeScript 性能优化的技术文章。",
        rawText: "文章摘要：这是一篇关于 TypeScript 性能优化的技术文章。",
        verifiedUrls: ["https://example.com/ts-perf"],
        mediaPaths: ["gen/should-not-deliver.png"],
        filePaths: [],
        drawDeliveredPaths: [],
        ehFiles: [],
        ehPasswords: [],
        usage: [],
        steps: 1,
        durationMs: 12,
        firstParagraphSent: false,
      };
    },
  } as unknown as WorkerHostDeps;

  const first = executeReadLinkAsync(
    {
      hostDeps,
      onCompleted: (ev) => {
        completed.push({ jobId: ev.jobId, url: ev.url, summary: ev.summary, status: ev.status });
      },
    },
    {
      url: "https://example.com/ts-perf",
      chatKey: "qq:group:174408629",
      conversationId: "5915",
      chatDir: "qq_group_174408629",
      kind: "group",
      groupId: "174408629",
      isMaster: false,
    },
  );
  assert.equal(first.status, "accepted");
  assert.equal(inFlightLocks.has("qq:group:174408629"), true, "调用期间必须同步抢占共享单飞锁");

  // 并发第二次撞锁 → 返回 busy 不抛错
  const second = executeReadLinkAsync(
    { hostDeps, onCompleted: () => {} },
    {
      url: "https://example.com/other",
      chatKey: "qq:group:174408629",
      conversationId: "5915",
      chatDir: "qq_group_174408629",
      kind: "group",
      groupId: "174408629",
      isMaster: false,
    },
  );
  assert.equal(second.status, "busy");

  releaseWorker();
  await first.done;

  assert.equal(inFlightLocks.has("qq:group:174408629"), false, "完成后必须释放单飞锁");
  assert.equal(receivedDeliveryMode, "inject");
  assert.equal(receivedDrawEnabled, false, "read_link 的 Worker 应禁用画图等无关写操作");
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.status, "ok");
  assert.match(completed[0]?.summary ?? "", /TypeScript 性能优化/);
});

test("executeReadLinkAsync：onCompleted 抛错只释放自己的锁一次，不误删后继轮次刚获取的同群锁", async () => {
  const inFlightLocks = new Set<string>();
  const hostDeps = {
    inFlightLocks,
    ehGroups: new Set<string>(),
    aria2Configured: false,
    models: {} as never,
    resolveCandidates: () => [{ provider: "p", id: "m" }],
    systemTemplate: "worker",
    runTurn: async () => ({
      status: "ok" as const,
      summary: "ok",
      rawText: "ok",
      verifiedUrls: [],
      mediaPaths: [],
      filePaths: [],
      drawDeliveredPaths: [],
      ehFiles: [],
      ehPasswords: [],
      usage: [],
      steps: 1,
      durationMs: 1,
      firstParagraphSent: false,
    }),
    enqueueOutbox: async () => {},
  } as unknown as WorkerHostDeps;

  const first = executeReadLinkAsync(
    {
      hostDeps,
      // 回调执行时锁仍由本任务持有；回调抛错不得导致锁泄漏或重复释放
      onCompleted: () => {
        if (!inFlightLocks.has("qq:group:174408629")) throw new Error("lock should still be held by owner during onCompleted");
        throw new Error("callback exploded");
      },
    },
    { url: "https://example.com/a", chatKey: "qq:group:174408629", conversationId: "5915", chatDir: "qq_group_174408629", kind: "group", groupId: "174408629", isMaster: false },
  );
  assert.equal(first.status, "accepted");
  await first.done;
  assert.equal(inFlightLocks.has("qq:group:174408629"), false, "onCompleted 抛错后锁仍须释放");

  // 后继轮次持锁期间，任何迟到的不匹配 token 释放都必须是 no-op
  const successor = acquireWorkerLock("qq:group:174408629", inFlightLocks);
  assert.ok(successor);
  releaseWorkerLock("qq:group:174408629", inFlightLocks, Symbol("stale"));
  assert.equal(inFlightLocks.has("qq:group:174408629"), true);
  releaseWorkerLock("qq:group:174408629", inFlightLocks, successor);
  assert.equal(inFlightLocks.size, 0);
});
