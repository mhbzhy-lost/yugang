import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { parseToolManifest } from "../src/tools/manifest.ts";
import { readFileSync } from "node:fs";
import { createDispatchTool, runDispatchAction } from "../src/tools/dispatch/tool.ts";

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
