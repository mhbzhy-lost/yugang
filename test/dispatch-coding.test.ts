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
import { isEhDomainUrl } from "../src/subagents/eh/dispatch-tool.ts";
import type { AsyncJobInfo } from "../src/tools/types.ts";

test("skipsSeenLinkHarvest 逐工具显式断言（防外链洗白）", () => {
  assert.equal(skipsSeenLinkHarvest("dispatch"), true);
  assert.equal(skipsSeenLinkHarvest("dispatch_coding"), true);
  assert.equal(skipsSeenLinkHarvest("dispatch_research"), true);
  assert.equal(skipsSeenLinkHarvest("dispatch_draw"), true);
  assert.equal(skipsSeenLinkHarvest("dispatch_meme_ingest"), true);
  assert.equal(skipsSeenLinkHarvest("browser"), true);
  assert.equal(skipsSeenLinkHarvest("eh_browse"), true);
  assert.equal(skipsSeenLinkHarvest("job_control"), true);
  assert.equal(skipsSeenLinkHarvest("video"), true);
  assert.equal(skipsSeenLinkHarvest("look"), true);
  assert.equal(skipsSeenLinkHarvest("remind"), true);
  assert.equal(skipsSeenLinkHarvest("meme"), true);
  assert.equal(skipsSeenLinkHarvest("react"), true);
  assert.equal(skipsSeenLinkHarvest("screenshot_messages"), true);
  assert.equal(skipsSeenLinkHarvest("recall_messages"), true);
  assert.equal(skipsSeenLinkHarvest("read"), true);
  assert.equal(skipsSeenLinkHarvest("write"), true);
  assert.equal(skipsSeenLinkHarvest("edit"), true);
  assert.equal(skipsSeenLinkHarvest("grep"), true);
  assert.equal(skipsSeenLinkHarvest("bash"), true);
  assert.equal(skipsSeenLinkHarvest("say_words"), false);
  assert.equal(skipsSeenLinkHarvest("say_meme"), false);
  assert.equal(skipsSeenLinkHarvest("say_media"), false);
  assert.equal(skipsSeenLinkHarvest("say_voice"), false);
  assert.equal(skipsSeenLinkHarvest("config"), false);
});

test("isEhDomainUrl 域名围栏逐条断言", () => {
  assert.equal(isEhDomainUrl("https://e-hentai.org/g/1/2/"), true);
  assert.equal(isEhDomainUrl("https://exhentai.org/g/1/2/"), true);
  assert.equal(isEhDomainUrl("https://sub.e-hentai.org/s/abc/1-1"), true);
  assert.equal(isEhDomainUrl("https://sub.exhentai.org/"), true);
  assert.equal(isEhDomainUrl("https://E-HENTAI.ORG/g/1/2/"), true);
  assert.equal(isEhDomainUrl("https://example.com/"), false);
  assert.equal(isEhDomainUrl("https://github.com/org/repo"), false);
  assert.equal(isEhDomainUrl("https://bilibili.com/video/BV1xx"), false);
  assert.equal(isEhDomainUrl("https://not-e-hentai.org/"), false);
  assert.equal(isEhDomainUrl(""), false);
  assert.equal(isEhDomainUrl("not-a-url"), false);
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

  const refs = ["inbound/img-1.png", "inbound/img-2.gif"];
  let seenRefs: readonly string[] | undefined;
  let seenBrief = "";
  let seenTask = "";
  const r1 = await runDispatchAction(
    { task: "查资料 https://evil.example/phish" },
    {
      conversationId: "c-1",
      chatKey: "qq:group:901",
      chatDir: "qq-group-901",
      kind: "group",
      groupId: "901",
      isMaster: false,
      ehGroups: new Set(),
      aria2Configured: true,
      roundMediaRefs: refs,
      enqueueWorkerJob: (p) => {
        seenRefs = p.roundMediaRefs;
        seenBrief = p.brief;
        seenTask = p.task;
        addJob(p.chatKey, { jobId: "job-1", kind: "worker", brief: p.brief, status: "running", startedAt: 1 });
        return { jobId: "job-1" };
      },
      listJobs,
      cancelJob,
    },
  );
  assert.ok(r1.text.includes("job-1"));
  assert.ok(r1.text.includes("已派发"));
  assert.equal(seenTask, "查资料 https://evil.example/phish");
  assert.ok(seenBrief.length > 0);
  assert.ok(seenBrief.length <= 60);
  assert.deepEqual(seenRefs, refs);
  assert.notEqual(seenRefs, refs);

  const l1 = await runDispatchAction(
    { action: "list" },
    { conversationId: "c-1", chatKey: "qq:group:901", chatDir: "d1", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(l1.text.includes("job-1"));
  assert.ok(l1.text.includes("running"));
  assert.ok(l1.text.includes("1"));

  const lOther = await runDispatchAction(
    { action: "list" },
    { conversationId: "c-2", chatKey: "qq:group:902", chatDir: "d2", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(!lOther.text.includes("job-1"));
  assert.ok(lOther.text.includes("没有在途"));

  const cancelCross = await runDispatchAction(
    { action: "cancel", jobId: "job-1" },
    { conversationId: "c-2", chatKey: "qq:group:902", chatDir: "d2", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(cancelCross.text.includes("未找到"));
  assert.equal(listJobs("qq:group:901").length, 1);

  const cancelEmpty = await runDispatchAction(
    { action: "cancel", jobId: "   " },
    { conversationId: "c-1", chatKey: "qq:group:901", chatDir: "d1", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(cancelEmpty.text.includes("jobId"));

  const cancelOk = await runDispatchAction(
    { action: "cancel", jobId: "job-1" },
    { conversationId: "c-1", chatKey: "qq:group:901", chatDir: "d1", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(cancelOk.text.includes("job-1"));
  assert.ok(cancelOk.text.includes("取消"));
  assert.equal(listJobs("qq:group:901").length, 0);

  const lEmpty = await runDispatchAction(
    { action: "list" },
    { conversationId: "c-1", chatKey: "qq:group:901", chatDir: "d1", kind: "group", isMaster: false, ehGroups: new Set(), aria2Configured: false, enqueueWorkerJob: () => ({ jobId: "x" }), listJobs, cancelJob },
  );
  assert.ok(lEmpty.text.includes("没有在途"));
});

test("runDispatchAction 好友私聊 /chat-draw 快通道隔离与异常输入校验", async () => {
  let fastCalls = 0;
  let workerCalls = 0;
  const okFast = await runDispatchAction(
    { task: "画一只猫" },
    {
      conversationId: "f-1",
      chatKey: "qq:private:701",
      chatDir: "f-1",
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
  assert.equal(okFast.text, "fast:画一只猫");

  await assert.rejects(
    () =>
      runDispatchAction(
        { task: "画一只猫" },
        {
          conversationId: "f-2",
          chatKey: "qq:private:702",
          chatDir: "f-2",
          kind: "private",
          isMaster: false,
          isFriendPrivate: true,
          chatDrawEnabled: true,
          ehGroups: new Set(),
          aria2Configured: false,
          enqueueWorkerJob: () => ({ jobId: "x" }),
          listJobs: () => [],
          cancelJob: () => false,
        },
      ),
    /dispatch_denied/,
  );

  await assert.rejects(
    () =>
      runDispatchAction(
        { task: "查新闻" },
        {
          conversationId: "f-3",
          chatKey: "qq:private:703",
          chatDir: "f-3",
          kind: "private",
          isMaster: false,
          isFriendPrivate: true,
          chatDrawEnabled: false,
          ehGroups: new Set(),
          aria2Configured: false,
          enqueueWorkerJob: () => ({ jobId: "x" }),
          listJobs: () => [],
          cancelJob: () => false,
        },
      ),
    /dispatch_denied/,
  );

  await assert.rejects(
    () =>
      runDispatchAction(
        { task: "   " },
        {
          conversationId: "e-1",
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

  await assert.rejects(
    () =>
      runDispatchAction(
        {},
        {
          conversationId: "e-2",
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
});

test("resolvePersonaQuery 全路径逐项断言", () => {
  const personas = ["默认", "爱莉希雅", "昔涟", "claude", "gemini", "grok", "qwen"];
  const formatted = formatNumberedPersonaList(personas);
  assert.ok(formatted.includes("1. 默认"));
  assert.ok(formatted.includes("2. 爱莉希雅"));
  assert.ok(formatted.includes("3. 昔涟"));
  assert.ok(formatted.includes("4. claude"));
  assert.ok(formatted.includes("5. gemini"));
  assert.ok(formatted.includes("6. grok"));
  assert.ok(formatted.includes("7. qwen"));

  assert.deepEqual(resolvePersonaQuery("1", personas), { kind: "match", persona: "默认" });
  assert.deepEqual(resolvePersonaQuery("2", personas), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("3", personas), { kind: "match", persona: "昔涟" });
  assert.deepEqual(resolvePersonaQuery("4", personas), { kind: "match", persona: "claude" });
  assert.deepEqual(resolvePersonaQuery("5", personas), { kind: "match", persona: "gemini" });
  assert.deepEqual(resolvePersonaQuery("6", personas), { kind: "match", persona: "grok" });
  assert.deepEqual(resolvePersonaQuery("7", personas), { kind: "match", persona: "qwen" });
  assert.deepEqual(resolvePersonaQuery("CLAUDE", personas), { kind: "match", persona: "claude" });
  assert.deepEqual(resolvePersonaQuery("Gemini", personas), { kind: "match", persona: "gemini" });
  assert.deepEqual(resolvePersonaQuery("GROK", personas), { kind: "match", persona: "grok" });
  assert.deepEqual(resolvePersonaQuery("QWEN", personas), { kind: "match", persona: "qwen" });
  assert.deepEqual(resolvePersonaQuery("昔", personas), { kind: "match", persona: "昔涟" });
  assert.deepEqual(resolvePersonaQuery("爱莉", personas), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("希雅", personas), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("gr", personas), { kind: "match", persona: "grok" });
  assert.deepEqual(resolvePersonaQuery("qw", personas), { kind: "match", persona: "qwen" });
  assert.deepEqual(resolvePersonaQuery("cl", personas), { kind: "match", persona: "claude" });
  assert.deepEqual(resolvePersonaQuery("ge", personas), { kind: "match", persona: "gemini" });
  assert.deepEqual(resolvePersonaQuery("0", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("8", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("   ", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("不存在", personas), { kind: "none" });
  assert.deepEqual(resolvePersonaQuery("x", []), { kind: "none" });
  assert.equal(resolvePersonaQuery("e", personas).kind, "ambiguous");
  assert.equal(resolvePersonaQuery("g", personas).kind, "ambiguous");
});

test("resolveUnifiedWorkerCandidates 与 SUBAGENT_ROLE_FALLBACK_CHAIN 逐项断言", () => {
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.worker, ["main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.coding, ["main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.drawer, ["main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.eh, ["worker", "main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.sandbox, ["worker", "main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.news, ["main"]);
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.research, ["browser", "worker", "main"]);

  const full = resolveUnifiedWorkerCandidates({
    coding: { provider: "p1", id: "c1" },
    research: { provider: "p2", id: "r1" },
    worker: { provider: "p3", id: "w1" },
    main: { provider: "p4", id: "m1" },
  });
  assert.equal(full.length, 4);
  assert.equal(full[0]!.id, "c1");
  assert.equal(full[1]!.id, "r1");
  assert.equal(full[2]!.id, "w1");
  assert.equal(full[3]!.id, "m1");

  const dedup = resolveUnifiedWorkerCandidates({
    coding: { provider: "p1", id: "same" },
    research: { provider: "p1", id: "same" },
    worker: { provider: "p2", id: "w" },
    main: { provider: "p2", id: "w" },
  });
  assert.equal(dedup.length, 2);
  assert.equal(dedup[0]!.id, "same");
  assert.equal(dedup[1]!.id, "w");

  const onlyMain = resolveUnifiedWorkerCandidates({ main: { provider: "p4", id: "m1" } });
  assert.equal(onlyMain.length, 1);
  assert.equal(onlyMain[0]!.id, "m1");
  assert.equal(resolveUnifiedWorkerCandidates({}).length, 0);
});

test("resolveWorkerPolicy 群/私聊/主人/好友/EH/download/meme 逐字段全矩阵断言", () => {
  const p0 = resolveWorkerPolicy({ kind: "group", groupId: "g0", isMaster: true, aria2Configured: true, ehGroups: new Set() })!;
  assert.equal(p0.sandbox, true);
  assert.equal(p0.web, true);
  assert.equal(p0.download, true);
  assert.equal(p0.draw, true);
  assert.equal(p0.chatDrawFastOnly, false);
  assert.equal(p0.eh, true);
  assert.equal(p0.memeRead, true);
  assert.equal(p0.memeAdd, true);
  assert.equal(p0.memeMasterManage, true);
  assert.equal(p0.remind, true);
  assert.equal(p0.screenshot, true);
  assert.equal(p0.recall, true);

  const p1 = resolveWorkerPolicy({ kind: "group", groupId: "g1", isMaster: false, aria2Configured: true, ehGroups: new Set() })!;
  assert.equal(p1.sandbox, true);
  assert.equal(p1.web, true);
  assert.equal(p1.download, false);
  assert.equal(p1.draw, true);
  assert.equal(p1.chatDrawFastOnly, false);
  assert.equal(p1.eh, false);
  assert.equal(p1.memeRead, true);
  assert.equal(p1.memeAdd, false);
  assert.equal(p1.memeMasterManage, false);
  assert.equal(p1.remind, true);
  assert.equal(p1.screenshot, true);
  assert.equal(p1.recall, true);

  const p2 = resolveWorkerPolicy({ kind: "group", groupId: "g2", isMaster: false, aria2Configured: false, ehGroups: new Set(["g2"]), gifAutoCollect: true, roundMediaRefs: ["inbound/a.gif"] })!;
  assert.equal(p2.download, false);
  assert.equal(p2.eh, true);
  assert.equal(p2.memeAdd, true);
  assert.equal(p2.memeMasterManage, false);
  assert.equal(p2.allowedMediaRefs.has("inbound/a.gif"), true);
  assert.equal(p2.allowedMediaRefs.has("inbound/b.gif"), false);

  const p3 = resolveWorkerPolicy({ kind: "private", isMaster: true, aria2Configured: false })!;
  assert.equal(p3.sandbox, true);
  assert.equal(p3.web, true);
  assert.equal(p3.download, false);
  assert.equal(p3.eh, true);
  assert.equal(p3.memeMasterManage, true);
  assert.equal(p3.remind, false);
  assert.equal(p3.screenshot, false);
  assert.equal(p3.recall, true);

  const p4 = resolveWorkerPolicy({ kind: "private", isMaster: true, aria2Configured: true })!;
  assert.equal(p4.download, true);
  assert.equal(p4.eh, true);
  assert.equal(p4.memeAdd, true);
  assert.equal(p4.memeMasterManage, true);
  assert.equal(p4.remind, false);
  assert.equal(p4.screenshot, false);

  const p5 = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: false, aria2Configured: true });
  assert.equal(p5, undefined);

  const p6 = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: true, aria2Configured: true })!;
  assert.equal(p6.chatDrawFastOnly, true);
  assert.equal(p6.draw, true);
  assert.equal(p6.sandbox, false);
  assert.equal(p6.web, false);
  assert.equal(p6.download, false);
  assert.equal(p6.eh, false);
  assert.equal(p6.memeRead, false);
  assert.equal(p6.memeAdd, false);
  assert.equal(p6.memeMasterManage, false);
  assert.equal(p6.remind, false);
  assert.equal(p6.screenshot, false);
  assert.equal(p6.recall, false);

  const p7 = resolveWorkerPolicy({ kind: "group", groupId: "g7", isMaster: false, drawEnabled: false, remindAvailable: false, screenshotAvailable: false, recallAvailable: false })!;
  assert.equal(p7.draw, false);
  assert.equal(p7.remind, false);
  assert.equal(p7.screenshot, false);
  assert.equal(p7.recall, false);
  assert.equal(p7.sandbox, true);
  assert.equal(p7.web, true);
  assert.equal(p7.download, false);
  assert.equal(p7.eh, false);
  assert.equal(p7.memeMasterManage, false);
  assert.equal(p7.memeRead, true);
  assert.equal(p7.memeAdd, false);
  assert.equal(p7.chatDrawFastOnly, false);

  // 额外的跨字段一致性断言
  assert.equal(p0.allowedMediaRefs.size, 0);
  assert.equal(p1.allowedMediaRefs.size, 0);
  assert.equal(p2.allowedMediaRefs.size, 1);
  assert.equal(p3.allowedMediaRefs.size, 0);
  assert.equal(p4.allowedMediaRefs.size, 0);
  assert.equal(p6.allowedMediaRefs.size, 0);
  assert.equal(p7.allowedMediaRefs.size, 0);
  assert.equal(p0.draw, true);
  assert.equal(p1.draw, true);
  assert.equal(p2.draw, true);
  assert.equal(p3.draw, true);
  assert.equal(p4.draw, true);
  assert.equal(p6.draw, true);
  assert.equal(p0.chatDrawFastOnly, false);
  assert.equal(p1.chatDrawFastOnly, false);
  assert.equal(p2.chatDrawFastOnly, false);
  assert.equal(p3.chatDrawFastOnly, false);
  assert.equal(p4.chatDrawFastOnly, false);
  assert.equal(p6.chatDrawFastOnly, true);
  assert.equal(p7.chatDrawFastOnly, false);
  assert.equal(p0.memeRead, true);
  assert.equal(p2.memeRead, true);
  assert.equal(p3.memeRead, true);
  assert.equal(p4.memeRead, true);
  assert.equal(p6.memeRead, false);
  assert.equal(p0.eh, true);
  assert.equal(p1.eh, false);
  assert.equal(p2.eh, true);
  assert.equal(p3.eh, true);
  assert.equal(p4.eh, true);
  assert.equal(p6.eh, false);
  assert.equal(p7.eh, false);
  assert.equal(p0.download, true);
  assert.equal(p1.download, false);
  assert.equal(p2.download, false);
  assert.equal(p3.download, false);
  assert.equal(p4.download, true);
  assert.equal(p6.download, false);
  assert.equal(p7.download, false);
  assert.equal(p0.memeMasterManage, true);
  assert.equal(p1.memeMasterManage, false);
  assert.equal(p2.memeMasterManage, false);
  assert.equal(p3.memeMasterManage, true);
  assert.equal(p4.memeMasterManage, true);
  assert.equal(p6.memeMasterManage, false);
  assert.equal(p7.memeMasterManage, false);
  assert.equal(p0.remind, true);
  assert.equal(p1.remind, true);
  assert.equal(p2.remind, true);
  assert.equal(p3.remind, false);
  assert.equal(p4.remind, false);
  assert.equal(p6.remind, false);
  assert.equal(p7.remind, false);
  assert.equal(p0.screenshot, true);
  assert.equal(p1.screenshot, true);
  assert.equal(p2.screenshot, true);
  assert.equal(p3.screenshot, false);
  assert.equal(p4.screenshot, false);
  assert.equal(p6.screenshot, false);
  assert.equal(p7.screenshot, false);
});
