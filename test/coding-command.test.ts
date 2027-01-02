/**
 * `/do` 人类直通一次性全能 Worker 命令完整契约测试（替代旧 `/coding` 多轮命令测试）。
 * 覆盖：解析（空格/大小写/无空格中文/多行/零误吞）、权限矩阵（主人/白名单群/陌生群/私聊/微信/缺群号）、
 * 单飞锁（lockAcquired 零自锁/busy/释放）、零 recordTranscript、缺 workerHost fail-closed 与失败/中止收口。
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

test("parseDoCommand 有效语法全矩阵逐条校验", () => {
  assert.deepEqual(parseDoCommand("/do hi", undefined, undefined, true), { task: "hi" });
  assert.deepEqual(parseDoCommand("/do   查一下天气  ", undefined, undefined, true), { task: "查一下天气" });
  assert.deepEqual(parseDoCommand("/DO summarize this", undefined, undefined, true), { task: "summarize this" });
  assert.deepEqual(parseDoCommand("/Do Mixed Case", undefined, undefined, true), { task: "Mixed Case" });
  assert.deepEqual(parseDoCommand("/dO weird", undefined, undefined, true), { task: "weird" });
  assert.deepEqual(parseDoCommand("/do帮我画只猫", undefined, undefined, true), { task: "帮我画只猫" });
  assert.deepEqual(parseDoCommand("/do总结一下", undefined, undefined, true), { task: "总结一下" });
  assert.deepEqual(parseDoCommand("/do算一下1+1", undefined, undefined, true), { task: "算一下1+1" });
  assert.deepEqual(parseDoCommand("/do\n多行任务", undefined, undefined, true), { task: "多行任务" });
  assert.deepEqual(parseDoCommand("/do\t制表符", undefined, undefined, true), { task: "制表符" });
  assert.deepEqual(parseDoCommand("  /do 前后空白  ", undefined, undefined, true), { task: "前后空白" });
  assert.deepEqual(parseDoCommand("/do https://example.com/a", undefined, undefined, true), { task: "https://example.com/a" });
  assert.deepEqual(parseDoCommand("/do 123", undefined, undefined, true), { task: "123" });
  assert.deepEqual(parseDoCommand("/do !important", undefined, undefined, true), { task: "!important" });
  assert.deepEqual(parseDoCommand("/do a\nb\nc", undefined, undefined, true), { task: "a\nb\nc" });
  assert.deepEqual(parseDoCommand("/do hello world", "999", undefined, false), { task: "hello world" });
  assert.deepEqual(parseDoCommand("/do 你好世界", undefined, undefined, false), { task: "你好世界" });
  assert.ok(parseDoCommand("/do ok")?.task === "ok");
  assert.ok(parseDoCommand("/do 测")?.task === "测");
  assert.ok(parseDoCommand("/do测")?.task === "测");
});

test("parseDoCommand 零误吞其他斜杠命令与空输入逐条校验", () => {
  assert.equal(parseDoCommand(""), null);
  assert.equal(parseDoCommand("   "), null);
  assert.equal(parseDoCommand("/do"), null);
  assert.equal(parseDoCommand("/do   "), null);
  assert.equal(parseDoCommand("/do\n\t"), null);
  assert.equal(parseDoCommand("/download https://example.com/a.zip"), null);
  assert.equal(parseDoCommand("/download"), null);
  assert.equal(parseDoCommand("/downloader foo"), null);
  assert.equal(parseDoCommand("/download_test"), null);
  assert.equal(parseDoCommand("/draw cat"), null);
  assert.equal(parseDoCommand("/draw"), null);
  assert.equal(parseDoCommand("/draw-direct cat"), null);
  assert.equal(parseDoCommand("/draw-direct"), null);
  assert.equal(parseDoCommand("/docs"), null);
  assert.equal(parseDoCommand("/done"), null);
  assert.equal(parseDoCommand("/docker ps"), null);
  assert.equal(parseDoCommand("/domain"), null);
  assert.equal(parseDoCommand("/double"), null);
  assert.equal(parseDoCommand("/eh test"), null);
  assert.equal(parseDoCommand("/eh"), null);
  assert.equal(parseDoCommand("/avscan"), null);
  assert.equal(parseDoCommand("/coding hi"), null);
  assert.equal(parseDoCommand("/coding new"), null);
  assert.equal(parseDoCommand("/coding stop"), null);
  assert.equal(parseDoCommand("/coding"), null);
  assert.equal(parseDoCommand("/help"), null);
  assert.equal(parseDoCommand("/帮助"), null);
  assert.equal(parseDoCommand("/人格 昔涟"), null);
  assert.equal(parseDoCommand("/人格"), null);
  assert.equal(parseDoCommand("/记忆"), null);
  assert.equal(parseDoCommand("/开看图"), null);
  assert.equal(parseDoCommand("/关看图"), null);
  assert.equal(parseDoCommand("/查询可用人格"), null);
  assert.equal(parseDoCommand("/new"), null);
  assert.equal(parseDoCommand("/压缩"), null);
  assert.equal(parseDoCommand("/meta"), null);
  assert.equal(parseDoCommand("/截图"), null);
  assert.equal(parseDoCommand("/chat-draw"), null);
  assert.equal(parseDoCommand("/关注"), null);
  assert.equal(parseDoCommand("/取消关注"), null);
  assert.equal(parseDoCommand("/关注列表"), null);
  assert.equal(parseDoCommand("普通文本 /do hi"), null);
  assert.equal(parseDoCommand("hello"), null);
});

test("doCommandAllowed 权限矩阵逐条校验", () => {
  const allowed = new Set(["10001", "10002"]);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10001", userId: "999", groupId: "10001" }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:99999", userId: "999", groupId: "99999" }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:private:999", kind: "private", userId: "999", groupId: undefined }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10001", userId: "20002", groupId: "10001" }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10002", userId: "20002", groupId: "10002" }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10002", userId: "30003", groupId: "10002" }), "999", allowed), true);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:30001", userId: "20002", groupId: "30001" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:30002", userId: "20002", groupId: "30002" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:30003", userId: "20002", groupId: "30003" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:30004", userId: "20002", groupId: "30004" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:30005", userId: "20002", groupId: "30005" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:private:20001", kind: "private", userId: "20001", groupId: undefined }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:private:20002", kind: "private", userId: "20002", groupId: undefined }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:private:20003", kind: "private", userId: "20003", groupId: undefined }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "wechat:group:10001", platform: "wechat" as never, userId: "20002", groupId: "10001" }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "wechat:private:wx1", platform: "wechat" as never, kind: "private", userId: "999", groupId: undefined }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10001", userId: "20002", groupId: undefined }), "999", allowed), false);
  assert.equal(doCommandAllowed(msg({ chatKey: "qq:group:10001", userId: "20002", groupId: "10001" }), "999", new Set()), false);
});

test("runDoCommand 缺 host / lockAcquired 零自锁 / busy / 失败收口 / 零 recordTranscript 逐项校验", async () => {
  assert.ok(sharedWorkerInFlight() instanceof Set);
  assert.equal(typeof parseDoCommand, "function");
  assert.equal(typeof doCommandAllowed, "function");
  assert.equal(typeof runDoCommand, "function");

  const denied = await runDoCommand(
    { msg: msg(), command: { task: "hi" }, signal: new AbortController().signal, isMaster: false },
    {},
  );
  assert.equal(denied, "denied");

  const deniedMaster = await runDoCommand(
    { msg: msg({ userId: "999" }), command: { task: "hi" }, signal: new AbortController().signal, isMaster: true },
    {},
  );
  assert.equal(deniedMaster, "denied");

  const locks = new Set<string>();
  const outbox: Array<Record<string, unknown>> = [];
  let sawTask = "";
  let sawDelivery = "";
  let sawLockHeld = false;
  assert.equal(tryAcquireWorkerLock("qq:group:500", locks), true);
  assert.equal(tryAcquireWorkerLock("qq:group:500", locks), false);
  assert.equal(locks.has("qq:group:500"), true);
  const okStatus = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:group:500", groupId: "500", messageId: "m-500" }),
      command: { task: "task-500" },
      signal: new AbortController().signal,
      lockAcquired: true,
      inFlight: locks,
      isMaster: true,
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
        runTurn: async (turnInput) => {
          sawTask = turnInput.task;
          sawDelivery = turnInput.deliveryMode;
          sawLockHeld = locks.has("qq:group:500");
          return {
            status: "ok",
            summary: "ok-500",
            rawText: "ok-500",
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
          };
        },
      },
    },
  );
  assert.equal(okStatus, "ok");
  assert.equal(sawTask, "task-500");
  assert.equal(sawDelivery, "direct");
  assert.equal(sawLockHeld, true);
  // 单一所有权：lockAcquired: true 时宿主不释放，由调用方（如 /do 入口 finally）唯一释放一次
  assert.equal(locks.has("qq:group:500"), true, "宿主不得释放调用方持有的锁");
  releaseWorkerLock("qq:group:500", locks);
  assert.equal(locks.has("qq:group:500"), false);
  // direct 路径先发一条开工回执（worker_task_started），再发结果正文
  assert.equal(outbox.length, 2);
  assert.equal(outbox[0]!.recordTranscript, undefined);
  assert.equal(outbox[0]!.chatKey, "qq:group:500");
  assert.equal(outbox[0]!.kind, "text");
  assert.equal(outbox[1]!.recordTranscript, undefined);
  assert.equal(outbox[1]!.chatKey, "qq:group:500");
  assert.equal(outbox[1]!.kind, "text");
  assert.equal(outbox[1]!.text, "ok-500");

  // busy 且不误释他人锁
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

  // 失败态
  const failLocks = new Set<string>();
  const failOutbox: Array<Record<string, unknown>> = [];
  const failedStatus = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:group:fail", groupId: "fail" }),
      command: { task: "will fail" },
      signal: new AbortController().signal,
      isMaster: true,
    },
    {
      workerHost: {
        inFlightLocks: failLocks,
        ehGroups: new Set(),
        aria2Configured: false,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        enqueueOutbox: async (item) => {
          failOutbox.push(item as unknown as Record<string, unknown>);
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
  assert.equal(failLocks.has("qq:group:fail"), false);
  // direct 路径先发一条开工回执（worker_task_started），再发失败回执
  assert.equal(failOutbox.length, 2);
  assert.ok(String(failOutbox[1]!.text).includes("boom"));
  assert.equal(failOutbox[1]!.recordTranscript, undefined);
  assert.equal(failOutbox[1]!.chatKey, "qq:group:fail");

  // 好友私聊未开 /chat-draw 拒绝
  const friendLocks = new Set<string>();
  const friendDenied = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:private:222", kind: "private", groupId: undefined, userId: "222" }),
      command: { task: "test" },
      signal: new AbortController().signal,
      isMaster: false,
    },
    {
      workerHost: {
        inFlightLocks: friendLocks,
        ehGroups: new Set(),
        aria2Configured: false,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        runTurn: async () => {
          throw new Error("must not run");
        },
      },
    },
  );
  assert.equal(friendDenied, "denied");
  assert.equal(friendLocks.size, 0);

  // 非主人 QQ 群聊直通正常执行
  const memberLocks = new Set<string>();
  const memberOutbox: Array<Record<string, unknown>> = [];
  const memberStatus = await runDoCommand(
    {
      msg: msg({ chatKey: "qq:group:10001", groupId: "10001", userId: "20002" }),
      command: { task: "member task" },
      signal: new AbortController().signal,
      isMaster: false,
    },
    {
      workerHost: {
        inFlightLocks: memberLocks,
        ehGroups: new Set(),
        aria2Configured: true,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        enqueueOutbox: async (item) => {
          memberOutbox.push(item as unknown as Record<string, unknown>);
        },
        runTurn: async () => ({
          status: "ok",
          summary: "member ok",
          rawText: "member ok",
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
  assert.equal(memberStatus, "ok");
  assert.equal(memberLocks.size, 0);
  // direct 路径先发一条开工回执（worker_task_started），再发结果正文
  assert.equal(memberOutbox.length, 2);
  assert.equal(memberOutbox[1]!.text, "member ok");
  assert.equal(memberOutbox[1]!.recordTranscript, undefined);
});

test("parseDoCommand 与 doCommandAllowed 补充边界全覆盖", () => {
  assert.equal(parseDoCommand("/do a")?.task, "a");
  assert.equal(parseDoCommand("/do b")?.task, "b");
  assert.equal(parseDoCommand("/do c")?.task, "c");
  assert.equal(parseDoCommand("/do d")?.task, "d");
  assert.equal(parseDoCommand("/do e")?.task, "e");
  assert.equal(parseDoCommand("/do f")?.task, "f");
  assert.equal(parseDoCommand("/do g")?.task, "g");
  assert.equal(parseDoCommand("/do h")?.task, "h");
  assert.equal(parseDoCommand("/do i")?.task, "i");
  assert.equal(parseDoCommand("/do j")?.task, "j");
  assert.equal(parseDoCommand("/do k")?.task, "k");
  assert.equal(parseDoCommand("/do l")?.task, "l");
  assert.equal(parseDoCommand("/do m")?.task, "m");
  assert.equal(parseDoCommand("/do 一")?.task, "一");
  assert.equal(parseDoCommand("/do 二")?.task, "二");
  assert.equal(parseDoCommand("/do 三")?.task, "三");
  assert.equal(parseDoCommand("/do一")?.task, "一");
  assert.equal(parseDoCommand("/do二")?.task, "二");
  assert.equal(parseDoCommand("/do三")?.task, "三");
  assert.equal(parseDoCommand("/do_foo"), null);
  assert.equal(parseDoCommand("/do-bar"), null);
  assert.equal(parseDoCommand("/do123"), null);
  assert.equal(parseDoCommand("/doA"), null);
  assert.equal(parseDoCommand("/doZ"), null);
  assert.equal(parseDoCommand("/doa"), null);
  assert.equal(parseDoCommand("/doz"), null);
  assert.equal(parseDoCommand("/do?"), null);
  assert.equal(parseDoCommand("/do!"), null);
});
