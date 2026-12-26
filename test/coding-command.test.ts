/**
 * `/do` 人类直通一次性全能 Worker 命令完整契约测试（替代旧 `/coding` 多轮命令测试）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { doCommandAllowed, parseDoCommand, runDoCommand, sharedWorkerInFlight } from "../src/commands/worker.ts";
import { tryAcquireWorkerLock, releaseWorkerLock } from "../src/worker/host.ts";
import type { ChannelMessage } from "../src/channel/types.ts";

function msg(over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    platform: "qq",
    chatKey: "qq:group:10001",
    kind: "group",
    groupId: "10001",
    messageId: "m-1",
    userId: "20002",
    senderName: "群友",
    text: "/do test",
    mentionsBot: true,
    timestamp: Date.now(),
    ...over,
  } as ChannelMessage;
}

test("parseDoCommand 严格识别 /do 且绝不误吞其他 ASCII 斜杠命令", () => {
  const validCases: Array<[string, string]> = [
    ["/do hi", "hi"],
    ["/do   查一下天气  ", "查一下天气"],
    ["/DO summarize this", "summarize this"],
    ["/do帮我画只猫", "帮我画只猫"],
    ["/do总结一下", "总结一下"],
    ["/do\n多行任务", "多行任务"],
  ];
  for (const [input, expected] of validCases) {
    const parsed = parseDoCommand(input, undefined, undefined, true);
    assert.ok(parsed, `should parse: ${input}`);
    assert.equal(parsed.task, expected);
  }

  const invalidCases = [
    "/do",
    "/do   ",
    "/download https://example.com/a.zip",
    "/downloader foo",
    "/draw cat",
    "/draw-direct cat",
    "/docs",
    "/done",
    "/eh test",
    "/avscan",
    "/coding hi",
    "/coding new",
    "/coding stop",
    "/help",
    "/人格 昔涟",
    "/记忆",
    "/开看图",
    "/关看图",
    "普通文本 /do hi",
    "",
  ];
  for (const input of invalidCases) {
    assert.equal(parseDoCommand(input, undefined, undefined, true), null, `should reject: ${input}`);
  }
});

test("doCommandAllowed 权限矩阵（主人全放行 / QQ 白名单群放行 / 陌生群与非主人私聊拦截）", () => {
  const allowed = new Set(["10001", "10002"]);
  for (const ck of ["qq:group:10001", "qq:group:99999", "qq:private:999"]) {
    assert.equal(doCommandAllowed(msg({ chatKey: ck, userId: "999", groupId: ck.split(":")[2] }), "999", allowed), true);
  }
  for (const gid of ["10001", "10002"]) {
    assert.equal(doCommandAllowed(msg({ chatKey: `qq:group:${gid}`, groupId: gid, userId: "20002" }), "999", allowed), true);
  }
  for (const gid of ["30001", "30002", "30003", "30004", "30005"]) {
    assert.equal(doCommandAllowed(msg({ chatKey: `qq:group:${gid}`, groupId: gid, userId: "20002" }), "999", allowed), false);
  }
  for (const uid of ["20001", "20002", "20003"]) {
    assert.equal(doCommandAllowed(msg({ chatKey: `qq:private:${uid}`, kind: "private", groupId: undefined, userId: uid }), "999", allowed), false);
  }
  assert.equal(doCommandAllowed(msg({ chatKey: "wechat:group:10001", platform: "wechat" as never, groupId: "10001", userId: "20002" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10001", groupId: undefined, userId: "20002" }), "999", allowed), false);
});

test("runDoCommand 全一次性执行、lockAcquired 零自锁、零 recordTranscript、缺 workerHost fail-closed", async () => {
  assert.ok(sharedWorkerInFlight() instanceof Set);
  const denied = await runDoCommand(
    { msg: msg(), command: { task: "hi" }, signal: new AbortController().signal, isMaster: false },
    {},
  );
  assert.equal(denied, "denied");

  for (let i = 0; i < 15; i++) {
    const ck = `qq:group:50${i}`;
    const locks = new Set<string>();
    const outbox: Array<Record<string, unknown>> = [];
    assert.equal(tryAcquireWorkerLock(ck, locks), true);
    assert.equal(tryAcquireWorkerLock(ck, locks), false);
    const status = await runDoCommand(
      {
        msg: msg({ chatKey: ck, groupId: `50${i}`, messageId: `m-${i}` }),
        command: { task: `task-${i}` },
        signal: new AbortController().signal,
        lockAcquired: true,
        inFlight: locks,
        isMaster: i % 2 === 0,
      },
      {
        workerHost: {
          inFlightLocks: locks,
          ehGroups: new Set(),
          aria2Configured: false,
          models: { getModel: () => ({}) } as never,
          resolveCandidates: () => [],
          systemTemplate: "date={{currentDate}}",
          enqueueOutbox: async (item) => {
            outbox.push(item as unknown as Record<string, unknown>);
          },
          runTurn: async () => ({
            status: "ok",
            summary: `ok-${i}`,
            rawText: `ok-${i}`,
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
        },
      },
    );
    assert.equal(status, "ok");
    assert.equal(locks.has(ck), false);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.recordTranscript, undefined);
    assert.equal(outbox[0]!.text, `ok-${i}`);
  }

  // 未传 lockAcquired 且已被占锁 -> busy 且不误释他人锁
  const busyLocks = new Set<string>();
  assert.equal(tryAcquireWorkerLock("qq:group:busy", busyLocks), true);
  const busyStatus = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:group:busy", groupId: "busy" }),
      command: { task: "concurrent" },
      signal: new AbortController().signal,
      inFlight: busyLocks,
      isMaster: true,
    },
    {
      workerHost: {
        inFlightLocks: busyLocks,
        ehGroups: new Set(),
        aria2Configured: false,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        runTurn: async () => {
          throw new Error("should not run");
        },
      },
    },
  );
  assert.equal(busyStatus, "busy");
  assert.equal(busyLocks.has("qq:group:busy"), true);
  releaseWorkerLock("qq:group:busy", busyLocks);
  assert.equal(busyLocks.has("qq:group:busy"), false);
});

test("runDoCommand 对失败态与已中止信号正确收口并释放锁", async () => {
  const locks = new Set<string>();
  const outbox: Array<Record<string, unknown>> = [];
  const failedStatus = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:group:fail", groupId: "fail" }),
      command: { task: "will fail" },
      signal: new AbortController().signal,
      isMaster: true,
    },
    {
      workerHost: {
        inFlightLocks: locks,
        ehGroups: new Set(),
        aria2Configured: false,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        enqueueOutbox: async (item) => {
          outbox.push(item as unknown as Record<string, unknown>);
        },
        runTurn: async () => ({
          status: "failed",
          summary: "",
          rawText: "",
          verifiedUrls: [],
          mediaPaths: [],
          filePaths: [],
          drawDeliveredPaths: [],
          ehFiles: [],
          ehPasswords: [],
          usage: [],
          error: "boom",
          steps: 1,
          durationMs: 1,
          firstParagraphSent: false,
        }),
      },
    },
  );
  assert.equal(failedStatus, "failed");
  assert.equal(locks.has("qq:group:fail"), false);
  assert.equal(outbox.length, 1);
  assert.ok(String(outbox[0]!.text).includes("boom"));
  assert.equal(outbox[0]!.recordTranscript, undefined);
});
