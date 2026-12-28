import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { parseToolManifest } from "../src/tools/manifest.ts";
import { createDispatchTool, runDispatchAction } from "../src/tools/dispatch/tool.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { withSubagentMessagesTable } from "../src/tools/subagent-messages.ts";

test("skipsSeenLinkHarvest excludes 'dispatch' so action=list never launders untrusted job.brief URLs into seen-links", () => {
  assert.equal(skipsSeenLinkHarvest("dispatch"), true);
  assert.equal(skipsSeenLinkHarvest("dispatch_coding"), true);
  assert.equal(skipsSeenLinkHarvest("say_words"), false);
});

test("dispatch routes friend-private chatDrawFastOnly to local runChatDrawFastPath without invoking cloud worker", async () => {
  let fastPathCalls = 0;
  let workerCalls = 0;

  const res = await runDispatchAction(
    { action: "run", task: "画一只粉色小猫" },
    {
      conversationId: "conv-friend",
      chatKey: "qq:private:20002",
      chatDir: "qq-private-20002",
      kind: "private",
      isMaster: false,
      isFriendPrivate: true,
      chatDrawEnabled: true,
      aria2Configured: true,
      ehGroups: new Set(),
      runFastChatDraw: async () => {
        fastPathCalls += 1;
        return { text: "已通过本地极速画图生成。" };
      },
      enqueueWorkerJob: () => {
        workerCalls += 1;
        return { jobId: "job-should-not-run" };
      },
      listJobs: () => [],
      cancelJob: () => false,
    },
  );
  assert.equal(fastPathCalls, 1);
  assert.equal(workerCalls, 0);
  assert.ok(res.text.includes("本地极速画图"));
});

test("dispatch rejects friend-private when chatDraw is disabled, snapshots context synchronously before enqueue, and isolates list/cancel by session", async () => {
  // 好友私聊未开 /chat-draw 时拒绝
  await assert.rejects(
    () =>
      runDispatchAction(
        { action: "run", task: "帮我查新闻" },
        {
          conversationId: "conv-friend-off",
          chatKey: "qq:private:20003",
          chatDir: "qq-private-20003",
          kind: "private",
          isMaster: false,
          isFriendPrivate: true,
          chatDrawEnabled: false,
          aria2Configured: false,
          ehGroups: new Set(),
          enqueueWorkerJob: () => ({ jobId: "nope" }),
          listJobs: () => [],
          cancelJob: () => false,
        },
      ),
    /dispatch_denied|不允许|未开启/,
  );

  // list / cancel 按 chatKey 隔离，run 同步冻结 roundMediaRefs 与 trigger
  const jobsByChat = new Map<string, Array<{ jobId: string; kind: string; brief: string; status: "running" | "ok" | "failed" | "aborted"; startedAt: number }>>();
  let capturedSnapshot: { roundMediaRefs?: readonly string[]; brief?: string } | undefined;

  const runRes = await runDispatchAction(
    { action: "run", task: "查 https://evil.example/phish" },
    {
      conversationId: "conv-g1",
      chatKey: "qq:group:10001",
      chatDir: "qq-group-10001",
      kind: "group",
      groupId: "10001",
      isMaster: false,
      aria2Configured: true,
      ehGroups: new Set(),
      roundMediaRefs: ["inbound/cat.png"],
      enqueueWorkerJob: (payload) => {
        capturedSnapshot = {
          roundMediaRefs: payload.roundMediaRefs,
          brief: payload.brief,
        };
        const list = jobsByChat.get(payload.chatKey) ?? [];
        const id = "job-101";
        list.push({ jobId: id, kind: "worker", brief: payload.brief, status: "running", startedAt: 1 });
        jobsByChat.set(payload.chatKey, list);
        return { jobId: id };
      },
      listJobs: (chatKey) => jobsByChat.get(chatKey) ?? [],
      cancelJob: (chatKey, jobId) => {
        const list = jobsByChat.get(chatKey) ?? [];
        const idx = list.findIndex((j) => j.jobId === jobId);
        if (idx === -1) return false;
        list.splice(idx, 1);
        return true;
      },
    },
  );
  assert.ok(runRes.text.includes("job-101"));
  assert.deepEqual(capturedSnapshot?.roundMediaRefs, ["inbound/cat.png"]);

  const listOther = await runDispatchAction(
    { action: "list" },
    {
      conversationId: "conv-g2",
      chatKey: "qq:group:99999",
      chatDir: "qq-group-99999",
      kind: "group",
      groupId: "99999",
      isMaster: false,
      aria2Configured: false,
      ehGroups: new Set(),
      enqueueWorkerJob: () => ({ jobId: "x" }),
      listJobs: (chatKey) => jobsByChat.get(chatKey) ?? [],
      cancelJob: () => false,
    },
  );
  assert.ok(!listOther.text.includes("job-101"));

  const cancelOther = await runDispatchAction(
    { action: "cancel", jobId: "job-101" },
    {
      conversationId: "conv-g2",
      chatKey: "qq:group:99999",
      chatDir: "qq-group-99999",
      kind: "group",
      groupId: "99999",
      isMaster: false,
      aria2Configured: false,
      ehGroups: new Set(),
      enqueueWorkerJob: () => ({ jobId: "x" }),
      listJobs: (chatKey) => jobsByChat.get(chatKey) ?? [],
      cancelJob: (chatKey, jobId) => {
        const list = jobsByChat.get(chatKey) ?? [];
        const idx = list.findIndex((j) => j.jobId === jobId);
        if (idx === -1) return false;
        list.splice(idx, 1);
        return true;
      },
    },
  );
  assert.ok(cancelOther.text.includes("未找到") || cancelOther.text.includes("not_found"));

  const cancelSame = await runDispatchAction(
    { action: "cancel", jobId: "job-101" },
    {
      conversationId: "conv-g1",
      chatKey: "qq:group:10001",
      chatDir: "qq-group-10001",
      kind: "group",
      groupId: "10001",
      isMaster: false,
      aria2Configured: false,
      ehGroups: new Set(),
      enqueueWorkerJob: () => ({ jobId: "x" }),
      listJobs: (chatKey) => jobsByChat.get(chatKey) ?? [],
      cancelJob: (chatKey, jobId) => {
        const list = jobsByChat.get(chatKey) ?? [];
        const idx = list.findIndex((j) => j.jobId === jobId);
        if (idx === -1) return false;
        list.splice(idx, 1);
        return true;
      },
    },
  );
  assert.ok(cancelSame.text.includes("已取消") || cancelSame.text.includes("job-101"));

  // 验证 manifest 格式合法且 TOOL.md <= 900 字
  const dir = join(process.cwd(), "src/tools/dispatch");
  const md = readFileSync(join(dir, "TOOL.md"), "utf8");
  assert.ok(md.length <= 900, `dispatch TOOL.md too long: ${md.length}`);
  const manifest = parseToolManifest(
    {
      md,
      schema: readFileSync(join(dir, "schema.json"), "utf8"),
      messages: null,
    },
    join(dir, "TOOL.md"),
    join(dir, "schema.json"),
    join(dir, "messages.json"),
  );
  assert.equal(manifest.name, "dispatch");
  const reg = createDispatchTool(manifest, {
    prompts: { messages: {} } as never,
    mediaRoot: "/tmp",
    limits: {} as never,
    react: () => {},
    asyncJobCoordinator: { enqueue: () => { throw new Error("stub"); } } as never,
  });
  assert.ok(reg);
});

function loadDispatchManifest() {
  const dir = join(process.cwd(), "src/tools/dispatch");
  return parseToolManifest(
    {
      md: readFileSync(join(dir, "TOOL.md"), "utf8"),
      schema: readFileSync(join(dir, "schema.json"), "utf8"),
      messages: readFileSync(join(dir, "messages.json"), "utf8"),
    },
    join(dir, "TOOL.md"),
    join(dir, "schema.json"),
    join(dir, "messages.json"),
  );
}

test("master private chat in subagent_result turn (no trigger) stays non-friend-private even when /chat-draw is on", async () => {
  const manifest = loadDispatchManifest();
  const basePrompts = loadPrompts(PROMPT_ROOT);
  const prompts = { ...basePrompts, messages: { ...withSubagentMessagesTable(basePrompts.messages), ...manifest.messages } };
  const enqueued: Array<{ chatKey: string; brief: string }> = [];
  const settled: Array<{ status: string }> = [];
  let fastPathTouched = false;

  const reg = createDispatchTool(manifest, {
    prompts,
    mediaRoot: "/tmp",
    master: "2928390812",
    chatKeyOf: () => "qq:private:2928390812",
    chatDrawEnabledOf: () => true,
    comfyUrl: "http://127.0.0.1:18190",
    localDrawLlmUrl: "http://127.0.0.1:18195/v1",
    deliverOutbound: async () => {
      fastPathTouched = true;
    },
    triggerOf: () => undefined,
    asyncJobCoordinator: {
      enqueue: (input: { chatKey: string; brief: string }) => {
        enqueued.push({ chatKey: input.chatKey, brief: input.brief });
        const ac = new AbortController();
        return {
          jobId: "job-master-retry",
          signal: ac.signal,
          settle: (outcome: { status: string }) => {
            settled.push({ status: outcome.status });
            return Promise.resolve();
          },
        };
      },
    } as never,
    workerHost: {
      aria2Configured: false,
      inFlightLocks: new Set(),
      tryAcquireLock: () => false, // 立即返回 busy，不触发真实模型调用
      releaseLock: () => {},
    } as never,
  });
  assert.ok(reg);

  const ac = new AbortController();
  const result = await reg.execute(
    { action: "run", task: "查一下鸣潮 LoRA 列表" },
    {
      conversationId: 211347 as ConversationId,
      snapshot: async () => ({ run: { inputs: ["round-subagent-result"] } }),
    } as never,
    { abortSignal: ac.signal } as never,
  );
  const text = (result.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
  assert.ok(text.includes("job-master-retry"), `expected worker enqueue, got: ${text}`);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]?.chatKey, "qq:private:2928390812");
  assert.equal(fastPathTouched, false);
  // 等待异步 worker promise settle，防止测试结束后句柄泄露
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled.length, 1);
});

test("friend private chat with /chat-draw passes full ChatDrawFastPathInput deps without crashing on drawEnabled", async () => {
  const manifest = loadDispatchManifest();
  const basePrompts = loadPrompts(PROMPT_ROOT);
  const prompts = { ...basePrompts, messages: { ...withSubagentMessagesTable(basePrompts.messages), ...manifest.messages } };
  const tmpMedia = mkdtempSync(join(tmpdir(), "yugang-dispatch-fast-"));
  try {
    let drawEnabledCalls = 0;
    const reg = createDispatchTool(manifest, {
      prompts,
      mediaRoot: tmpMedia,
      master: "2928390812",
      chatKeyOf: () => "qq:private:20002",
      chatDrawEnabledOf: () => true,
      drawEnabled: () => {
        drawEnabledCalls += 1;
        return false;
      },
      comfyUrl: "http://127.0.0.1:18190",
      localDrawLlmUrl: "http://127.0.0.1:18195/v1",
      deliverOutbound: async () => {},
      triggerOf: () => ({ mentionsBot: false, userId: "20002" }),
      asyncJobCoordinator: {
        enqueue: () => {
          throw new Error("friend-private chat-draw should never enqueue cloud worker");
        },
      } as never,
    });
    assert.ok(reg);

    const ac = new AbortController();
    const result = await reg.execute(
      { action: "run", task: "画一只蓝色小猫" },
      {
        conversationId: 30001 as ConversationId,
        snapshot: async () => ({ run: { inputs: ["round-friend-1"] } }),
      } as never,
      { abortSignal: ac.signal } as never,
    );
    const text = (result.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
    assert.equal(drawEnabledCalls, 1);
    assert.ok(text.includes("unavailable"), `expected unavailable fast-path reason, got: ${text}`);
  } finally {
    rmSync(tmpMedia, { recursive: true, force: true });
  }
});
