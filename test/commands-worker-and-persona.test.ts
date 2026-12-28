import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolvePersonaQuery } from "../src/commands/persona-match.ts";
import { doCommandAllowed, parseDoCommand, runDoCommand, sharedWorkerInFlight } from "../src/commands/worker.ts";
import { handleAdminCommand, handleFriendPrivateCommand } from "../src/commands/admin.ts";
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

test("handleAdminCommand upgrades /人格 (no-space & index) and drops /开看图 /关看图 /查询可用人格", () => {
  const prompts = {
    personas: {
      昔涟: { body: "x", opener: "嗨" },
      claude: { body: "c" },
    },
    messages: loadDefaultMessages(),
  } as unknown as PromptSet;
  let currentPersona = "默认";
  const adminDeps = {
    prompts,
    personaOf: () => currentPersona,
    setPersona: (_ck: string, p: string) => {
      currentPersona = p;
    },
    personasDir: "/tmp/nonexistent-personas",
    isLookDisabled: () => false,
    setLookDisabled: () => {},
    compactNow: () => {},
    resetChat: () => {},
  };
  const msgOf = (text: string): ChannelMessage =>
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
    }) as ChannelMessage;

  // 无参数列出带序号清单
  const listRes = handleAdminCommand(msgOf("/人格"), adminDeps as never);
  assert.ok(listRes?.text.includes("1."));
  assert.ok(listRes?.text.includes("2."));

  // 无空格切换
  const noSpaceRes = handleAdminCommand(msgOf("/人格昔涟"), adminDeps as never);
  assert.ok(noSpaceRes?.text.includes("昔涟"));
  assert.equal(currentPersona, "昔涟");

  // 序号切换（默认=1, claude=2, 昔涟=3 — 按字典序或默认置顶）
  const idxRes = handleAdminCommand(msgOf("/人格 1"), adminDeps as never);
  assert.ok(idxRes?.text.includes("默认"));
  assert.equal(currentPersona, "默认");

  // 好友私聊也支持 /人格 序号与无空格
  const friendRes = handleFriendPrivateCommand(msgOf("/人格昔涟"), adminDeps as never);
  assert.ok(friendRes?.text.includes("昔涟"));

  // 已移除的旧命令不再命中
  assert.equal(handleAdminCommand(msgOf("/开看图"), adminDeps as never)?.text.includes("未知"), true);
  assert.equal(handleAdminCommand(msgOf("/关看图"), adminDeps as never)?.text.includes("未知"), true);
  assert.equal(handleAdminCommand(msgOf("/查询可用人格"), adminDeps as never)?.text.includes("未知"), true);
});

test("loc-ratchet holds for src/commands/index.ts (<=618) and src/app/runtime.ts (<=549)", () => {
  const indexLines = readFileSync("src/commands/index.ts", "utf8").split("\n").length - 1;
  const runtimeLines = readFileSync("src/app/runtime.ts", "utf8").split("\n").length - 1;
  assert.ok(indexLines <= 618, `src/commands/index.ts exceeded 618 LOC: ${indexLines}`);
  assert.ok(runtimeLines <= 549, `src/app/runtime.ts exceeded 549 LOC: ${runtimeLines}`);
});
