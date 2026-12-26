import { test } from "node:test";
import assert from "node:assert/strict";
import { runWorkerTurn } from "../src/worker/runner.ts";
import { executeWorkerTurn, releaseWorkerLock, tryAcquireWorkerLock } from "../src/worker/host.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createWorkerHostDeps, resolveUnifiedWorkerCandidates } from "../src/app/worker-wiring.ts";
import { renderSubagentResultFrame } from "../src/app/async-jobs.ts";
import { SUBAGENT_ROLE_FALLBACK_CHAIN } from "../src/model/config.ts";
import type { WorkerOutboxItem } from "../src/worker/types.ts";

test("resolveUnifiedWorkerCandidates walks coding -> research -> worker -> main without mutating SUBAGENT_ROLE_FALLBACK_CHAIN.worker", () => {
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.worker, ["main"]);
  const candidates = resolveUnifiedWorkerCandidates({
    coding: { provider: "p1", id: "m-coding" },
    research: { provider: "p2", id: "m-research" },
    worker: { provider: "p3", id: "m-worker" },
    main: { provider: "p4", id: "m-main" },
  });
  assert.deepEqual(
    candidates.map((c) => c.id),
    ["m-coding", "m-research", "m-worker", "m-main"],
  );
  // 缺 coding/research 时平滑回落 worker -> main
  const partial = resolveUnifiedWorkerCandidates({
    worker: { provider: "p3", id: "m-worker" },
    main: { provider: "p4", id: "m-main" },
  });
  assert.deepEqual(
    partial.map((c) => c.id),
    ["m-worker", "m-main"],
  );
});

test("runWorkerTurn runs one-shot (no history), freezes currentDate, keeps systemPrompt & tools byte-identical across steps, forbids failover after tool execution, and redacts aria2Secret", async () => {
  const seenSystems: string[] = [];
  const seenToolsJson: string[] = [];
  const calledModels: string[] = [];
  const secret = "super-secret-aria2-token-xyz";
  let stepIndex = 0;

  const policy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: true,
    aria2Configured: true,
  })!;

  const res = await runWorkerTurn({
    conversationId: "conv-1",
    jobId: "job-1",
    task: "帮我查一下",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    signal: new AbortController().signal,
    systemPrompt: "今日日期：{{currentDate}}。你是后台 Worker。",
    tools: [
      {
        name: "dummy",
        description: "dummy tool",
        parameters: { type: "object", properties: { q: { type: "string" } } },
        execute: async () => ({ text: `ok secret=${secret}` }),
      },
    ],
    models: {
      getModel: (provider: string, id: string) => ({ provider, id }),
    } as never,
    candidateModels: [
      { provider: "p1", id: "m-primary" },
      { provider: "p2", id: "m-backup" },
    ],
    extraSecrets: [secret],
    streamFn: async function* (model: unknown, context: unknown) {
      const m = model as { id: string };
      const ctx = context as { systemPrompt: string; tools: unknown[] };
      calledModels.push(m.id);
      seenSystems.push(ctx.systemPrompt);
      seenToolsJson.push(JSON.stringify(ctx.tools));
      stepIndex += 1;
      if (stepIndex === 1) {
        yield {
          type: "tool_call",
          id: "tc-1",
          name: "dummy",
          args: { q: "hi" },
        };
        yield {
          type: "done",
          text: "",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        };
      } else {
        yield {
          type: "done",
          text: `完成，token 是 ${secret}`,
          usage: { input: 12, output: 6, cacheRead: 10, cacheWrite: 0 },
        };
      }
    },
  });

  assert.equal(res.status, "ok");
  assert.equal(seenSystems.length, 2);
  assert.equal(seenSystems[0], seenSystems[1]);
  assert.ok(seenSystems[0]!.includes("2026-12-26"));
  assert.equal(seenToolsJson[0], seenToolsJson[1]);
  assert.ok(!res.summary.includes(secret));
  assert.ok(!res.rawText.includes(secret));
  assert.ok(res.summary.includes("<untrusted_subagent_result>"));
  assert.deepEqual(calledModels, ["m-primary", "m-primary"]);

  // 工具执行后上游报错：严禁 failover 到备选模型
  let failStep = 0;
  const failModels: string[] = [];
  const noFailover = await runWorkerTurn({
    conversationId: "conv-2",
    jobId: "job-2",
    task: "测试工具后禁 failover",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    signal: new AbortController().signal,
    systemPrompt: "今日日期：{{currentDate}}",
    tools: [
      {
        name: "dummy",
        description: "dummy tool",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ text: "mutated" }),
      },
    ],
    models: {
      getModel: (provider: string, id: string) => ({ provider, id }),
    } as never,
    candidateModels: [
      { provider: "p1", id: "m-primary" },
      { provider: "p2", id: "m-backup" },
    ],
    extraSecrets: [secret],
    streamFn: async function* (model: unknown) {
      failModels.push((model as { id: string }).id);
      failStep += 1;
      if (failStep === 1) {
        yield { type: "tool_call", id: "tc-1", name: "dummy", args: {} };
        yield { type: "done", text: "" };
      } else {
        throw new Error(`upstream 500 token=${secret}`);
      }
    },
  });
  assert.equal(noFailover.status, "failed");
  assert.ok(!failModels.includes("m-backup"), "must NOT failover after tool execution");
  assert.ok(!(noFailover.error ?? "").includes(secret), "error must redact aria2Secret");
});

test("executeWorkerTurn honors lockAcquired token (no self-deadlock), releases lock on abort watchdog, and delivers cards / EH zip / drawDeliveredPaths", async () => {
  const inFlight = new Set<string>();
  const outbox: WorkerOutboxItem[] = [];
  let ehDelivered = false;

  const baseDeps = {
    inFlightLocks: inFlight,
    ehGroups: new Set<string>(),
    aria2Configured: true,
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    resolveCandidates: () => [{ provider: "p1", id: "m1" }],
    systemTemplate: "date={{currentDate}}",
    enqueueOutbox: async (item: WorkerOutboxItem) => {
      outbox.push(item);
    },
    renderMarkdownCard: async () => "rendered/card.png",
    deliverEhFiles: async ({ files }: { files: readonly string[] }) => {
      ehDelivered = files.length > 0;
      return [...files];
    },
    buildToolset: () => ({
      tools: [],
      verifiedUrls: new Set(["https://example.com/ok"]),
      mediaPaths: new Set(["gen/pic.png"]),
      filePaths: new Set<string>(),
      drawDeliveredPaths: new Set(["gen/pic.png"]),
      ehFiles: ["eh/book.zip"],
      ehPasswords: { "eh/book.zip": "pw123" },
    }),
    runTurn: async () => ({
      status: "ok" as const,
      summary: "<untrusted_subagent_result>## 结果\n- 好了</untrusted_subagent_result>",
      rawText: "## 结果\n- 好了",
      verifiedUrls: ["https://example.com/ok"],
      mediaPaths: ["gen/pic.png"],
      filePaths: [],
      drawDeliveredPaths: ["gen/pic.png"],
      ehFiles: ["eh/book.zip"],
      ehPasswords: [{ "eh/book.zip": "pw123" }],
      usage: [],
      steps: 1,
      durationMs: 20,
      firstParagraphSent: false,
    }),
  };

  // 1) 调用方已抢锁并传 lockAcquired: true -> 不自锁且结束后释放
  assert.equal(tryAcquireWorkerLock("qq:group:1", inFlight), true);
  assert.equal(tryAcquireWorkerLock("qq:group:1", inFlight), false);
  const directRes = await executeWorkerTurn(
    {
      conversationId: "conv-1",
      chatKey: "qq:group:1",
      chatDir: "qq-group-1",
      kind: "group",
      groupId: "1",
      isMaster: true,
      deliveryMode: "direct",
      task: "打包并汇报",
      jobId: "j-direct",
      drawScopeId: "d-direct",
      lockAcquired: true,
    },
    baseDeps,
  );
  assert.equal(directRes.status, "ok");
  assert.equal(inFlight.has("qq:group:1"), false);
  assert.equal(ehDelivered, true);
  assert.ok(outbox.length > 0);
  for (const item of outbox) {
    assert.equal((item as { recordTranscript?: boolean }).recordTranscript, undefined);
  }

  // 2) 未传 lockAcquired 且锁已被占用 -> 返回 busy
  assert.equal(tryAcquireWorkerLock("qq:group:2", inFlight), true);
  const busyRes = await executeWorkerTurn(
    {
      conversationId: "conv-2",
      chatKey: "qq:group:2",
      chatDir: "qq-group-2",
      kind: "group",
      groupId: "2",
      isMaster: true,
      deliveryMode: "inject",
      task: "并发任务",
      jobId: "j-busy",
      drawScopeId: "d-busy",
    },
    baseDeps,
  );
  assert.equal(busyRes.status, "busy");
  releaseWorkerLock("qq:group:2", inFlight);

  // 3) renderSubagentResultFrame 使用 drawDeliveredPaths 而非仅靠 kind === "draw"
  const frame = renderSubagentResultFrame(
    {
      status: "ok",
      brief: "画一只猫",
      summary: "已画好",
      kind: "worker",
      drawDeliveredPaths: ["gen/pic.png"],
    } as never,
    {
      subagent_result_frame: "RES:{{brief}}|{{summary}}",
      subagent_draw_delivered_frame: "DRAW:{{brief}}|{{summary}}",
      subagent_result_failed_frame: "FAIL:{{brief}}|{{summary}}",
    },
  );
  assert.equal(frame, "DRAW:画一只猫|已画好");
});

test("runWorkerTurn speaks real @earendil-works/pi-ai streamSimple events (text_delta.delta / toolcall_end.toolCall / done.message / toolResult) and fails on maxSteps", async () => {
  const seenRoles: string[] = [];
  let step = 0;
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const res = await runWorkerTurn({
    conversationId: "conv-piai",
    jobId: "job-piai",
    task: "测试真实 pi-ai 事件",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools: [
      {
        name: "ping",
        description: "ping",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ text: "pong" }),
      },
    ],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* (_model: unknown, ctx: unknown) {
      const messages = (ctx as { messages: Array<{ role: string }> }).messages;
      for (const m of messages) seenRoles.push(m.role);
      step += 1;
      if (step === 1) {
        const call = { type: "toolCall" as const, id: "call-1", name: "ping", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [call],
            stopReason: "toolUse",
            usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 },
          },
        };
      } else {
        yield { type: "text_delta", delta: "收到 " };
        yield { type: "text_delta", delta: "pong！" };
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "收到 pong！" }],
            stopReason: "stop",
            usage: { input: 7, output: 4, cacheRead: 2, cacheWrite: 0 },
          },
        };
      }
    },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.rawText, "收到 pong！");
  assert.ok(seenRoles.includes("toolResult"), "must feed back ToolResultMessage with role: 'toolResult'");
  assert.equal(res.usage.length, 2);

  // maxSteps 耗尽必须返回 status: "failed", error: "max_steps"
  const maxRes = await runWorkerTurn({
    conversationId: "conv-max",
    jobId: "job-max",
    task: "无限工具循环",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    maxSteps: 2,
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools: [
      {
        name: "ping",
        description: "ping",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ text: "pong" }),
      },
    ],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* () {
      const call = { type: "toolCall" as const, id: `c-${Math.random()}`, name: "ping", arguments: {} };
      yield { type: "toolcall_end", toolCall: call };
      yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
    },
  });
  assert.equal(maxRes.status, "failed");
  assert.ok(maxRes.error?.includes("max_steps"));
});

test("createWorkerHostDeps provides real default buildToolset/deliverEhFiles, forwards chatKey, and host direct mode strips unverified URLs", async () => {
  const seenChatKeys: string[] = [];
  const usageChatKeys: string[] = [];
  const cardTexts: string[] = [];
  const outbox: WorkerOutboxItem[] = [];

  const hostDeps = createWorkerHostDeps({
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    systemTemplate: "date={{currentDate}}",
    ehGroups: new Set(["g-eh"]),
    aria2Configured: true,
    mediaRoot: "/tmp/m",
    resolveCandidates: (chatKey) => {
      seenChatKeys.push(chatKey ?? "");
      return [{ provider: "p1", id: "m1" }];
    },
    onUsage: (_entry, chatKey) => {
      usageChatKeys.push(chatKey ?? "");
    },
    renderMarkdownCard: async (md, ck) => {
      cardTexts.push(`${ck}:${md}`);
      return "screenshots/card.png";
    },
    enqueueOutbox: async (item) => {
      outbox.push(item);
    },
  });
  assert.equal(typeof hostDeps.buildToolset, "function");
  assert.equal(typeof hostDeps.deliverEhFiles, "function");

  const directRes = await executeWorkerTurn(
    {
      conversationId: "conv-filter",
      chatKey: "qq:group:42",
      chatDir: "qq_group_42",
      kind: "group",
      groupId: "42",
      isMaster: true,
      deliveryMode: "direct",
      task: "检查 https://user-link.example.com/a",
      jobId: "j-filter",
      drawScopeId: "d-filter",
    },
    {
      ...hostDeps,
      buildToolset: () => ({
        tools: [],
        verifiedUrls: new Set(["https://verified.example.com/ok"]),
        mediaPaths: new Set(),
        filePaths: new Set(),
        drawDeliveredPaths: new Set(),
        ehFiles: [],
        ehPasswords: {},
      }),
      runTurn: async (turnInput) => {
        turnInput.onUsage?.({ provider: "p1", model: "m1", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
        return {
          status: "ok",
          summary: "ok",
          rawText: "已核验 https://verified.example.com/ok 和用户 https://user-link.example.com/a 以及未核验 https://evil.unverified.example/phish",
          verifiedUrls: ["https://verified.example.com/ok"],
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
  );
  assert.equal(directRes.status, "ok");
  assert.deepEqual(seenChatKeys, ["qq:group:42"]);
  assert.deepEqual(usageChatKeys, ["qq:group:42"]);
  assert.equal(cardTexts.length, 1);
  assert.ok(cardTexts[0]!.startsWith("qq:group:42:"));
  assert.ok(cardTexts[0]!.includes("https://verified.example.com/ok"));
  assert.ok(cardTexts[0]!.includes("https://user-link.example.com/a"));
  assert.ok(!cardTexts[0]!.includes("https://evil.unverified.example/phish"));
  assert.equal(outbox.length, 1);
});

test("runWorkerTurn maxSteps wrap-up: (a) non-empty summary returns ok preserving verifiedUrls; (b) empty wrap-up falls back to failed max_steps", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const tools = [
    {
      name: "search",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        text: "result",
        verifiedUrls: ["https://example.com/verified-1"],
      }),
    },
  ];

  // (a) 耗尽 maxSteps 后无工具收尾返回非空正文 -> ok + 保留 verifiedUrls
  const seenToolCounts: number[] = [];
  const okWrap = await runWorkerTurn({
    conversationId: "conv-wrap-ok",
    jobId: "job-wrap-ok",
    task: "调研任务",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    maxSteps: 2,
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools,
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* (_model: unknown, ctx: unknown) {
      const toolList = (ctx as { tools: unknown[] }).tools;
      seenToolCounts.push(toolList.length);
      if (toolList.length > 0) {
        const call = { type: "toolCall" as const, id: `c-${seenToolCounts.length}`, name: "search", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [call],
            stopReason: "toolUse",
            usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 },
          },
        };
      } else {
        yield { type: "text_delta", delta: "基于已有检索结果整理：完成。" };
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "基于已有检索结果整理：完成。" }],
            stopReason: "stop",
            usage: { input: 6, output: 4, cacheRead: 0, cacheWrite: 0 },
          },
        };
      }
    },
  });
  assert.deepEqual(seenToolCounts, [1, 1, 0]);
  assert.equal(okWrap.status, "ok");
  assert.equal(okWrap.rawText, "基于已有检索结果整理：完成。");
  assert.deepEqual(okWrap.verifiedUrls, ["https://example.com/verified-1"]);
  assert.equal(okWrap.usage.length, 3);

  // (b) 耗尽 maxSteps 后收尾仍无正文（只吐 toolCall） -> failed + max_steps
  const failWrap = await runWorkerTurn({
    conversationId: "conv-wrap-empty",
    jobId: "job-wrap-empty",
    task: "无限工具循环",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    maxSteps: 2,
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools,
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* () {
      const call = { type: "toolCall" as const, id: `c-${Math.random()}`, name: "search", arguments: {} };
      yield { type: "toolcall_end", toolCall: call };
      yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
    },
  });
  assert.equal(failWrap.status, "failed");
  assert.ok(failWrap.error?.includes("max_steps"));
});
