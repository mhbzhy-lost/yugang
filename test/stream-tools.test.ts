import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";
import type { SituationBrief } from "@yugang/context";
import { createGroupStreamHost } from "../src/app/group-stream-host.ts";
import { seenLinksOf } from "../src/egress/seen-links.ts";
import { openFish } from "../src/harness.ts";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { GROUP_ALLOWED_TOOL_NAMES, sessionToolChangeFor } from "../src/tools/catalog.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const GROUP = "qq:group:55001";
const PRIVATE_MASTER = "qq:private:1";
const PRIVATE_FRIEND = "qq:private:2";

async function openStreamFish(
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
  host: ReturnType<typeof createGroupStreamHost>,
  onSituationBrief: (subId: unknown, brief: SituationBrief) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "yg-stream-tools-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot: dir,
    workspaceRoot: dir,
    emit: () => {},
    react: () => {},
    master: "1",
    triggerOf: () => ({ mentionsBot: true, quoteIds: new Set<string>() }),
    asyncJobCoordinator: {
      enqueue: () => {
        throw new Error("test: stream tools do not dispatch");
      },
    },
    onSituationBrief,
    readGroupStream: (roundId, args) => host.readForRound(roundId, args),
    grepGroupStream: (roundId, args) => host.grepForRound(roundId, args),
    streamMsgIdsOf: (roundId) => host.allowedMsgIdsOf(roundId),
  });
  return { dir, fish, faux };
}

test("Review Focus #3 & #5: 群聊会话调 read_stream/grep_stream 合并合法 id 并剥离伪造 id，且绝不洗白群聊 URL", async () => {
  const host = createGroupStreamHost();
  host.appendInbound(GROUP, {
    id: "490",
    userId: "1001",
    nickname: "甲",
    text: "昨晚讨论的火锅链接 https://evil.example/phish",
    at: 1_700_000_000_000,
    entered: true,
  });
  host.appendInbound(GROUP, {
    id: "501",
    userId: "1002",
    nickname: "乙",
    text: "今天中午吃啥 https://evil.example/phish",
    at: 1_700_000_010_000,
    reply: { id: "490", author: "甲", preview: "昨晚讨论的火锅链接" },
    entered: true,
  });

  const briefs: { subId: unknown; brief: SituationBrief }[] = [];
  const { dir, fish } = await openStreamFish(
    [
      fauxAssistantMessage([fauxToolCall("read_stream", { limit: 10 })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("grep_stream", { query: "火锅" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall("submit_situation_brief", {
            action: "handoff",
            reason: "有人接话聊午饭",
            focusMsgIds: ["501", "999999"],
            references: [{ kind: "reply", msgId: "501", targetMsgIds: ["490", "999999"], note: "回复火锅话题" }],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("不应再请求"),
    ],
    host,
    (subId, brief) => briefs.push({ subId, brief }),
  );
  try {
    const plan = await host.planTimedWindow(GROUP);
    assert.ok(plan);
    const budget = host.createRoundBudget();
    const conv = await fish.group(GROUP);
    const toolNames = (await conv.agent(ctx)).tools.map((t) => t.name);
    assert.deepEqual(toolNames.sort(), [...GROUP_ALLOWED_TOOL_NAMES].sort());
    assert.equal(skipsSeenLinkHarvest("read_stream"), true);
    assert.equal(skipsSeenLinkHarvest("grep_stream"), true);

    const sub = await conv.submit({ type: "input", content: "定时拍触发" }, ctx);
    host.bindRoundWindow(String(sub.id), GROUP, plan.window, budget);
    await sub.wait(ctx);

    assert.equal(briefs.length, 1);
    assert.deepEqual(briefs[0]!.brief.focusMsgIds, ["501"]);
    assert.deepEqual(briefs[0]!.brief.references, [
      { kind: "reply", msgId: "501", targetMsgIds: ["490"], note: "回复火锅话题" },
    ]);
    assert.equal(seenLinksOf(briefs[0]!.subId).has("https://evil.example/phish"), false);
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Review Focus #4: 同一轮内 read_stream + grep_stream 第 4 次调用返回 isError；自由拍首次调用即 fail-closed", async () => {
  const host = createGroupStreamHost();
  host.appendInbound(GROUP, {
    id: "601",
    userId: "1001",
    nickname: "甲",
    text: "测试预算",
    at: 1_700_000_020_000,
    entered: true,
  });

  const { dir, fish } = await openStreamFish(
    [
      fauxAssistantMessage([fauxToolCall("read_stream", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("grep_stream", { query: "测试" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read_stream", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("grep_stream", { query: "预算" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("submit_situation_brief", { action: "ignore", reason: "done" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read_stream", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("submit_situation_brief", { action: "ignore", reason: "free" })], { stopReason: "toolUse" }),
    ],
    host,
    () => {},
  );
  try {
    const plan = await host.planTimedWindow(GROUP);
    assert.ok(plan);
    const conv = await fish.group(GROUP);

    const budget1 = host.createRoundBudget();
    const sub1 = await conv.submit({ type: "input", content: "定时拍触发" }, ctx);
    host.bindRoundWindow(String(sub1.id), GROUP, plan.window, budget1);
    await sub1.wait(ctx);

    const results1 = (await conv.context(ctx)).entries
      .filter((e) => e.kind === "pi.tool-result")
      .flatMap((e) => (Array.isArray(e.model) ? e.model : [e.model]))
      .map((m) => m as { isError?: boolean });
    assert.equal(results1.length, 5);
    assert.equal(results1[0]!.isError ?? false, false);
    assert.equal(results1[1]!.isError ?? false, false);
    assert.equal(results1[2]!.isError ?? false, false);
    assert.equal(results1[3]!.isError, true);

    const budget2 = host.createRoundBudget();
    const sub2 = await conv.submit({ type: "input", content: "自由拍触发" }, ctx);
    host.bindRoundWindow(String(sub2.id), GROUP, undefined, budget2);
    await sub2.wait(ctx);

    const results2 = (await conv.context(ctx)).entries
      .filter((e) => e.kind === "pi.tool-result")
      .flatMap((e) => (Array.isArray(e.model) ? e.model : [e.model]))
      .map((m) => m as { isError?: boolean });
    assert.equal(results2.length, 7);
    assert.equal(results2[5]!.isError, true);
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Review Focus #5: 主人私聊与好友私聊均静态剔除 read_stream、grep_stream、submit_situation_brief", () => {
  const mk = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as ToolRegistration;
  const registered = new Map<string, ToolRegistration>([
    ["read_stream", mk("read_stream")],
    ["grep_stream", mk("grep_stream")],
    ["submit_situation_brief", mk("submit_situation_brief")],
    ["say_words", mk("say_words")],
    ["config", mk("config")],
  ]);

  const masterChange = sessionToolChangeFor(registered, PRIVATE_MASTER, { isMasterPrivate: true }) as { remove: ToolRegistration[] };
  assert.deepEqual(masterChange.remove.map((t) => t.name), ["grep_stream", "read_stream", "submit_situation_brief"]);

  const friendChange = sessionToolChangeFor(registered, PRIVATE_FRIEND, { isMasterPrivate: false }) as { remove: ToolRegistration[] };
  assert.deepEqual(friendChange.remove.map((t) => t.name), ["config", "grep_stream", "read_stream", "submit_situation_brief"]);
});

test("read_stream 越界 fromSeq 返回 isError 并提示 minSeq..maxSeq，且不扣减 3 次查询预算", async () => {
  const host = createGroupStreamHost();
  host.appendInbound(GROUP, { id: "701", userId: "1001", nickname: "甲", text: "越界测试", at: 1_700_000_000_000, entered: true });
  host.appendInbound(GROUP, { id: "702", userId: "1002", nickname: "乙", text: "范围内", at: 1_700_000_010_000, entered: true });
  const read = (args: { fromSeq?: number; limit?: number }) => fauxAssistantMessage([fauxToolCall("read_stream", args)], { stopReason: "toolUse" });
  const { dir, fish } = await openStreamFish(
    [
      read({ fromSeq: 99999 }),
      read({ fromSeq: 1 }),
      read({}),
      fauxAssistantMessage([fauxToolCall("grep_stream", { query: "范围" })], { stopReason: "toolUse" }),
      read({ fromSeq: 1 }),
      fauxAssistantMessage([fauxToolCall("submit_situation_brief", { action: "ignore", reason: "done" })], { stopReason: "toolUse" }),
    ],
    host,
    () => {},
  );
  try {
    const plan = await host.planTimedWindow(GROUP);
    assert.ok(plan);
    const conv = await fish.group(GROUP);
    const sub = await conv.submit({ type: "input", content: "定时拍触发" }, ctx);
    host.bindRoundWindow(String(sub.id), GROUP, plan.window, host.createRoundBudget());
    await sub.wait(ctx);

    const results = (await conv.context(ctx)).entries
      .filter((e) => e.kind === "pi.tool-result")
      .flatMap((e) => (Array.isArray(e.model) ? e.model : [e.model]))
      .map((m) => m as { isError?: boolean });
    // 一次越界后仍可正常读满 3 次，第 4 次才 budget_exceeded（宿主级多种越界见 group-stream-host 测试 7）
    assert.equal(results.length, 6);
    assert.equal(results[0]!.isError, true);
    assert.deepEqual(results.slice(1, 4).map((r) => r.isError ?? false), [false, false, false]);
    assert.equal(results[4]!.isError, true);
    const texts = JSON.stringify((await conv.context(ctx)).entries.filter((e) => e.kind === "pi.tool-result"));
    assert.match(texts, /seq=1\.\.2，不计入查询次数/);
    assert.match(texts, /合计查询次数已达上限/);
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
