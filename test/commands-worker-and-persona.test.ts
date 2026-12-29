import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolvePersonaQuery } from "../src/commands/persona-match.ts";
import { doCommandAllowed, parseDoCommand, runDoCommand, sharedWorkerInFlight } from "../src/commands/worker.ts";
import { isFriendPrivateSelfCommand, runAdminCommand, runFriendPrivateCommand } from "../src/commands/admin.ts";
import { releaseWorkerLock, tryAcquireWorkerLock } from "../src/worker/host.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { PromptSet } from "../src/prompt/index.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";

test("resolvePersonaQuery supports no-space, index 1..N, case-insensitive, unique prefix/substring, and ambiguity listing", () => {
  const list = ["默认", "爱莉希雅", "昔涟", "claude", "gemini", "grok"];
  assert.deepEqual(resolvePersonaQuery("3", list), { kind: "match", persona: "昔涟" });
  assert.deepEqual(resolvePersonaQuery("1", list), { kind: "match", persona: "默认" });
  assert.deepEqual(resolvePersonaQuery("99", list), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("Claude", list), { kind: "match", persona: "claude" });
  assert.deepEqual(resolvePersonaQuery("爱莉", list), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("不存在", list), { kind: "none" });
  const ambig = resolvePersonaQuery("e", list);
  assert.equal(ambig.kind, "ambiguous");
  if (ambig.kind === "ambiguous") {
    assert.ok(ambig.candidates.includes("claude"));
    assert.ok(ambig.candidates.includes("gemini"));
  }
});

test("parseDoCommand & doCommandAllowed enforce group @bot rule and reject legacy /coding", () => {
  assert.equal(parseDoCommand("/coding hi"), null);
  assert.equal(parseDoCommand("/coding new"), null);
  assert.equal(parseDoCommand("/do"), null);
  const direct = parseDoCommand("/do 帮我总结一下", undefined, undefined, true);
  assert.deepEqual(direct, { task: "帮我总结一下" });
  const noSpace = parseDoCommand("/do帮我画只猫", undefined, undefined, true);
  assert.deepEqual(noSpace, { task: "帮我画只猫" });

  const baseMsg = (over: Partial<ChannelMessage>): ChannelMessage => ({
    platform: "qq",
    chatKey: "qq:group:10001",
    kind: "group",
    messageId: "m1",
    userId: "20002",
    senderName: "群友",
    text: "/do hi",
    mentionsBot: false,
    timestamp: Date.now(),
    ...over,
  } as ChannelMessage);
  assert.equal(doCommandAllowed(baseMsg({ userId: "999", kind: "private", chatKey: "qq:private:999" }), "999", new Set()), true);
  assert.equal(doCommandAllowed(baseMsg({ groupId: "10001" }), "999", new Set(["10001"])), true);
  assert.equal(doCommandAllowed(baseMsg({ groupId: "10001" }), "999", new Set(["99999"])), false);
});

test("runDoCommand passes lockAcquired: true (no self-deadlock) and never sets recordTranscript", async () => {
  const inFlight = new Set<string>();
  const outbox: Array<Record<string, unknown>> = [];
  let sawLockAcquired = false;

  assert.equal(tryAcquireWorkerLock("qq:group:10001", inFlight), true);
  const status = await runDoCommand(
    {
      msg: {
        platform: "qq",
        chatKey: "qq:group:10001",
        kind: "group",
        messageId: "m10",
        userId: "999",
        senderName: "主人",
        text: "/do 查天气",
        mentionsBot: true,
        timestamp: Date.now(),
      } as ChannelMessage,
      command: { task: "查天气" },
      signal: new AbortController().signal,
      lockAcquired: true,
      inFlight,
      isMaster: true,
    },
    {
      workerHost: {
        inFlightLocks: inFlight,
        ehGroups: new Set(),
        aria2Configured: false,
        models: { getModel: () => ({}) } as never,
        resolveCandidates: () => [],
        systemTemplate: "d={{currentDate}}",
        enqueueOutbox: async (item) => {
          outbox.push(item as unknown as Record<string, unknown>);
        },
        runTurn: async () => {
          sawLockAcquired = inFlight.has("qq:group:10001");
          return {
            status: "ok",
            summary: "晴",
            rawText: "晴",
            verifiedUrls: [],
            mediaPaths: [],
            filePaths: [],
            drawDeliveredPaths: [],
            ehFiles: [],
            ehPasswords: [],
            usage: [],
            steps: 1,
            durationMs: 5,
            firstParagraphSent: false,
          };
        },
      },
    },
  );
  assert.equal(status, "ok");
  assert.equal(sawLockAcquired, true);
  // lockAcquired: true → 锁的唯一所有权归调用方，宿主（finally / 看门狗）绝不释放
  assert.equal(inFlight.has("qq:group:10001"), true, "宿主不得释放调用方持有的锁");
  releaseWorkerLock("qq:group:10001", inFlight);
  assert.equal(inFlight.has("qq:group:10001"), false);
  for (const item of outbox) {
    assert.equal(item.recordTranscript, undefined);
  }
  assert.ok(sharedWorkerInFlight() instanceof Set);
});

test("runAdminCommand / runFriendPrivateCommand：/人格 序号与无空格切换、旧命令不再命中；好友私聊只放行 /new 与 /人格", async () => {
  const personas = ["默认", "claude", "昔涟"];
  const store: Record<string, string> = {};
  const fish = {
    personas,
    prompts: { messages: loadDefaultMessages() } as unknown as PromptSet,
    openers: { 昔涟: "嗨" },
    sessionToolChangeFor: () => ({}),
    harness: {
      commit: async (fn: (tx: { doc: () => Promise<{ personas?: Record<string, string> }> }) => Promise<void>) => {
        await fn({ doc: async () => ({ personas: store }) });
      },
    },
  };
  const deps = {
    getFish: () => fish,
    ctx: {} as never,
    mediaRoot: "/tmp/nonexistent-personas",
    conversationBusy: () => false,
  };
  const conv = { id: 1, reset: async () => {} } as never;
  const msgOf = (text: string, over: Partial<ChannelMessage> = {}): ChannelMessage =>
    ({
      platform: "qq",
      chatKey: "qq:group:10001",
      kind: "group",
      messageId: "m1",
      userId: "999",
      senderName: "主人",
      text,
      mentionsBot: true,
      timestamp: Date.now(),
      ...over,
    }) as ChannelMessage;

  // 无参数列出带序号清单
  const listRes = await runAdminCommand(deps as never, conv, msgOf("/人格"));
  assert.ok(listRes.text.includes("1."));
  assert.ok(listRes.text.includes("2."));

  // 无空格切换
  const noSpaceRes = await runAdminCommand(deps as never, conv, msgOf("/人格昔涟"));
  assert.ok(noSpaceRes.text.includes("昔涟"));
  assert.equal(store["qq:group:10001"], "昔涟");

  // 序号切换（默认=1）
  const idxRes = await runAdminCommand(deps as never, conv, msgOf("/人格 1"));
  assert.ok(idxRes.text.includes("默认"));
  assert.equal(store["qq:group:10001"], "默认");

  // 好友私聊也支持 /人格 序号与无空格；非私聊 / 非自控命令一律 null（绝不触达 /压缩 等运维命令）
  const friendRes = await runFriendPrivateCommand(deps as never, conv, msgOf("/人格昔涟", { chatKey: "qq:private:20002", kind: "private" }));
  assert.ok(friendRes?.text.includes("昔涟"));
  assert.equal(store["qq:private:20002"], "昔涟");
  assert.equal(
    await runFriendPrivateCommand(deps as never, conv, msgOf("/压缩", { chatKey: "qq:private:20002", kind: "private" })),
    null,
    "好友私聊不触达 /压缩",
  );
  assert.equal(await runFriendPrivateCommand(deps as never, conv, msgOf("/人格昔涟")), null, "群聊不走好友私聊入口");

  // 已移除的旧命令不再命中（落到 cmd_unknown 文案）
  assert.equal((await runAdminCommand(deps as never, conv, msgOf("/开看图"))).text.includes("不认识的指令"), true);
  assert.equal((await runAdminCommand(deps as never, conv, msgOf("/关看图"))).text.includes("不认识的指令"), true);
  assert.equal((await runAdminCommand(deps as never, conv, msgOf("/查询可用人格"))).text.includes("不认识的指令"), true);

  // 路由守卫：commands/index.ts ②g 只在「非主人 + 好友私聊白名单 + 自控命令」三重命中时放行 runFriendPrivateCommand
  const indexSrc = readFileSync("src/commands/index.ts", "utf8");
  assert.match(
    indexSrc,
    /if \(!isMaster && isPrivateChatKey\(msg\.chatKey\) && deps\.isFriendPrivate\?\.\(msg\.chatKey\) === true && isFriendPrivateSelfCommand\(msg\.text\)\) \{[\s\S]*?runFriendPrivateCommand\(deps, conv, msg\)/,
  );
  assert.equal(isFriendPrivateSelfCommand("/压缩"), false);
  assert.equal(isFriendPrivateSelfCommand("/人格昔涟"), true);
});

test("loc-ratchet holds for src/commands/index.ts (<=618) and src/app/runtime.ts (<=549)", () => {
  const indexLines = readFileSync("src/commands/index.ts", "utf8").split("\n").length - 1;
  const runtimeLines = readFileSync("src/app/runtime.ts", "utf8").split("\n").length - 1;
  assert.ok(indexLines <= 618, `src/commands/index.ts exceeded 618 LOC: ${indexLines}`);
  assert.ok(runtimeLines <= 549, `src/app/runtime.ts exceeded 549 LOC: ${runtimeLines}`);
});
