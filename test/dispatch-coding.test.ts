/**
 * 统一 `dispatch` 派单契约与防洗白/防重/权限/人格匹配全量回归（替代旧 `dispatch_coding` 多轮测试）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { runDispatchAction } from "../src/tools/dispatch/tool.ts";
import { resolvePersonaQuery, formatNumberedPersonaList } from "../src/commands/persona-match.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { resolveUnifiedWorkerCandidates } from "../src/app/worker-wiring.ts";
import { SUBAGENT_ROLE_FALLBACK_CHAIN } from "../src/model/config.ts";
import type { AsyncJobInfo } from "../src/tools/types.ts";

test("skipsSeenLinkHarvest 全面豁免 dispatch 及高危/非网页来源", () => {
  const mustSkip = [
    "dispatch", "dispatch_coding", "dispatch_research", "dispatch_draw", "dispatch_meme_ingest",
    "browser", "eh_browse", "job_control", "video", "look", "remind", "meme", "react",
    "screenshot_messages", "recall_messages", "read", "write", "edit", "grep", "bash",
  ];
  for (const name of mustSkip) {
    assert.equal(skipsSeenLinkHarvest(name), true, `${name} must skip seen-links harvest`);
  }
  const mustHarvest = ["say_words", "say_meme", "say_media", "say_voice", "config"];
  for (const name of mustHarvest) {
    assert.equal(skipsSeenLinkHarvest(name), false, `${name} must keep seen-links harvest`);
  }
});

test("runDispatchAction run/list/cancel 跨会话严格隔离与快照冻结", async () => {
  const jobs = new Map<string, AsyncJobInfo[]>();
  const addJob = (chatKey: string, job: AsyncJobInfo) => {
    const arr = jobs.get(chatKey) ?? [];
    arr.push(job);
    jobs.set(chatKey, arr);
  };
  const listJobs = (chatKey: string) => jobs.get(chatKey) ?? [];
  const cancelJob = (chatKey: string, id: string) => {
    const arr = jobs.get(chatKey) ?? [];
    const idx = arr.findIndex((j) => j.jobId === id);
    if (idx === -1) return false;
    arr.splice(idx, 1);
    return true;
  };

  for (let i = 0; i < 20; i++) {
    const ck = `qq:group:90${i}`;
    const other = `qq:group:99${i}`;
    const refs = [`inbound/img-${i}.png`];
    let seenRefs: readonly string[] | undefined;
    const res = await runDispatchAction(
      { task: `查资料-${i} https://evil.example/${i}` },
      {
        conversationId: `c-${i}`,
        chatKey: ck,
        chatDir: `qq-group-90${i}`,
        kind: "group",
        groupId: `90${i}`,
        isMaster: i % 2 === 0,
        ehGroups: new Set(),
        aria2Configured: true,
        roundMediaRefs: refs,
        enqueueWorkerJob: (p) => {
          seenRefs = p.roundMediaRefs;
          const id = `job-${i}`;
          addJob(p.chatKey, { jobId: id, kind: "worker", brief: p.brief, status: "running", startedAt: i });
          return { jobId: id };
        },
        listJobs,
        cancelJob,
      },
    );
    assert.ok(res.text.includes(`job-${i}`));
    assert.deepEqual(seenRefs, refs);
    assert.notEqual(seenRefs, refs, "must clone roundMediaRefs synchronously");

    const mine = await runDispatchAction(
      { action: "list" },
      { conversationId: `c-${i}`, chatKey: ck, chatDir: `d-${i}`, kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
    );
    assert.ok(mine.text.includes(`job-${i}`));

    const alien = await runDispatchAction(
      { action: "list" },
      { conversationId: `o-${i}`, chatKey: other, chatDir: `od-${i}`, kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
    );
    assert.ok(!alien.text.includes(`job-${i}`));
    assert.ok(alien.text.includes("没有在途"));

    const crossCancel = await runDispatchAction(
      { action: "cancel", jobId: `job-${i}` },
      { conversationId: `o-${i}`, chatKey: other, chatDir: `od-${i}`, kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
    );
    assert.ok(crossCancel.text.includes("未找到"));

    const okCancel = await runDispatchAction(
      { action: "cancel", jobId: `job-${i}` },
      { conversationId: `c-${i}`, chatKey: ck, chatDir: `d-${i}`, kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
    );
    assert.ok(okCancel.text.includes(`job-${i}`));
    assert.ok(okCancel.text.includes("取消"));
  }
});

test("runDispatchAction 好友私聊 /chat-draw 快通道隔离与空 task / 空 jobId 校验", async () => {
  for (let i = 0; i < 10; i++) {
    let fastCalls = 0;
    let workerCalls = 0;
    const out = await runDispatchAction(
      { task: `画猫-${i}` },
      {
        conversationId: `f-${i}`,
        chatKey: `qq:private:70${i}`,
        chatDir: `f-${i}`,
        kind: "private",
        isMaster: false,
        isFriendPrivate: true,
        chatDrawEnabled: true,
        ehGroups: new Set(),
        aria2Configured: true,
        runFastChatDraw: async (task) => {
          fastCalls += 1;
          return { text: `fast:${task}` };
        },
        enqueueWorkerJob: () => {
          workerCalls += 1;
          return { jobId: "bad" };
        },
        listJobs: () => [],
        cancelJob: () => false,
      },
    );
    assert.equal(fastCalls, 1);
    assert.equal(workerCalls, 0);
    assert.equal(out.text, `fast:画猫-${i}`);
  }

  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      () =>
        runDispatchAction(
          { task: "   " },
          {
            conversationId: `e-${i}`,
            chatKey: "qq:group:1",
            chatDir: "g1",
            kind: "group",
            isMaster: true,
            ehGroups: new Set(),
            aria2Configured: true,
            enqueueWorkerJob: () => ({ jobId: "x" }),
            listJobs: () => [],
            cancelJob: () => false,
          },
        ),
      /dispatch_task_required/,
    );
    const missId = await runDispatchAction(
      { action: "cancel", jobId: "  " },
      {
        conversationId: `e-${i}`,
        chatKey: "qq:group:1",
        chatDir: "g1",
        kind: "group",
        isMaster: true,
        ehGroups: new Set(),
        aria2Configured: true,
        enqueueWorkerJob: () => ({ jobId: "x" }),
        listJobs: () => [],
        cancelJob: () => false,
      },
    );
    assert.ok(missId.text.includes("jobId"));
  }
});

test("resolvePersonaQuery / resolveUnifiedWorkerCandidates / resolveWorkerPolicy 边界全矩阵", () => {
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.worker, ["main"]);
  const personas = ["默认", "爱莉希雅", "昔涟", "claude", "gemini", "grok", "qwen"];
  const formatted = formatNumberedPersonaList(personas);
  for (let i = 0; i < personas.length; i++) {
    assert.ok(formatted.includes(`${i + 1}. ${personas[i]}`));
    assert.deepEqual(resolvePersonaQuery(String(i + 1), personas), { kind: "match", persona: personas[i] });
    assert.deepEqual(resolvePersonaQuery(personas[i]!.toUpperCase(), personas), { kind: "match", persona: personas[i] });
  }
  assert.deepEqual(resolvePersonaQuery("0", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("8", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("昔", personas), { kind: "match", persona: "昔涟" });
  assert.deepEqual(resolvePersonaQuery("爱莉", personas), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("gr", personas), { kind: "match", persona: "grok" });
  assert.deepEqual(resolvePersonaQuery("qw", personas), { kind: "match", persona: "qwen" });

  // 去重保序候选链
  const dedup = resolveUnifiedWorkerCandidates({
    coding: { provider: "p1", id: "same" },
    research: { provider: "p1", id: "same" },
    worker: { provider: "p2", id: "w" },
    main: { provider: "p2", id: "w" },
  });
  assert.deepEqual(dedup.map((c) => c.id), ["same", "w"]);

  for (let i = 0; i < 6; i++) {
    const p = resolveWorkerPolicy({
      kind: i % 2 === 0 ? "group" : "private",
      groupId: `g${i}`,
      isMaster: i === 0,
      aria2Configured: true,
      ehGroups: new Set(["g2"]),
    });
    assert.ok(p);
    assert.equal(p.download, i === 0);
    assert.equal(p.memeMasterManage, i === 0);
    assert.equal(p.eh, i === 0 || i === 2);
  }
});
