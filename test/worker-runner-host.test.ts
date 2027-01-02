import { test } from "node:test";
import assert from "node:assert/strict";
import { runWorkerTurn } from "../src/worker/runner.ts";
import { executeWorkerTurn, releaseWorkerLock, tryAcquireWorkerLock } from "../src/worker/host.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createWorkerHostDeps, resolveUnifiedWorkerCandidates } from "../src/app/worker-wiring.ts";
import { renderSubagentResultFrame } from "../src/app/async-jobs.ts";
import { SUBAGENT_ROLE_FALLBACK_CHAIN } from "../src/model/config.ts";
import type { WorkerOutboxItem } from "../src/worker/types.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createFishModels } from "../src/model/models.ts";
import type { FishModelConfig } from "../src/model/config.ts";

test("resolveUnifiedWorkerCandidates walks worker -> main without mutating SUBAGENT_ROLE_FALLBACK_CHAIN.worker", () => {
  assert.deepEqual(SUBAGENT_ROLE_FALLBACK_CHAIN.worker, ["main"]);
  const candidates = resolveUnifiedWorkerCandidates({
    worker: { provider: "p3", id: "m-worker" },
    main: { provider: "p4", id: "m-main" },
  });
  assert.deepEqual(
    candidates.map((c) => c.id),
    ["m-worker", "m-main"],
  );
  // 缺 worker 时平滑回落 main
  const partial = resolveUnifiedWorkerCandidates({
    main: { provider: "p4", id: "m-main" },
  });
  assert.deepEqual(
    partial.map((c) => c.id),
    ["m-main"],
  );
  // 显式配置 models.fallbacks.worker 时严格走 worker -> fallbacks，不混入 main（如群聊 Gemini）
  const explicit = resolveUnifiedWorkerCandidates({
    worker: { provider: "qwen-token-plan-cn", id: "deepseek-v4.1-flash-1214", thinkingLevel: "low" },
    fallbacks: [
      { provider: "zai-coding-cn", id: "glm-5.4", thinkingLevel: "low" },
      { provider: "qwen-token-plan-cn", id: "deepseek-v4.1-flash-1214", thinkingLevel: "high" },
    ],
    main: { provider: "google-vertex", id: "gemini-helium", thinkingLevel: "minimal" },
  });
  assert.deepEqual(explicit, [
    { provider: "qwen-token-plan-cn", id: "deepseek-v4.1-flash-1214", thinkingLevel: "low" },
    { provider: "zai-coding-cn", id: "glm-5.4", thinkingLevel: "low" },
  ]);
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

  // 1) 调用方已抢锁并传 lockAcquired: true -> 不自锁；锁归调用方，宿主结束后不释放（杜绝多重释放误删他人锁）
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
  assert.equal(inFlight.has("qq:group:1"), true, "lockAcquired: true 时宿主不得释放调用方的锁");
  releaseWorkerLock("qq:group:1", inFlight);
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
  assert.equal(outbox.length, 2);
  assert.equal(outbox[0]!.text, "收到，后台处理中……");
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

test("runWorkerTurn：candidate.thinkingLevel 以 reasoning 透传给 streamFn 与 models.streamSimple（主循环与 maxSteps 收尾）", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const base = {
    conversationId: "conv-thinking",
    jobId: "job-thinking",
    task: "测试思考透传",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools: [{ name: "ping", description: "ping", parameters: { type: "object", properties: {} }, execute: async () => ({ text: "pong" }) }],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1", thinkingLevel: "high" }],
  } as const;

  // (a) streamFn 路径：两处调用都收到 reasoning: "high"
  const streamFnOpts: unknown[] = [];
  let step = 0;
  await runWorkerTurn({
    ...base,
    streamFn: async function* (_m: unknown, _ctx: unknown, opts?: unknown) {
      streamFnOpts.push(opts);
      const call = { type: "toolCall" as const, id: "c", name: "ping", arguments: {} };
      if (step === 0) {
        step += 1;
        yield { type: "thinking_delta", delta: "想一想" };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } };
      } else {
        yield { type: "text_delta", delta: "好" };
        yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "好" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } };
      }
    },
  });
  assert.equal(streamFnOpts.length, 2);
  for (const opts of streamFnOpts as Array<{ signal?: unknown; reasoning?: unknown }>) {
    assert.ok(opts.signal instanceof AbortSignal);
    assert.equal(opts.reasoning, "high");
  }

  // (b) streamSimple 路径：maxSteps 收尾调用同样带 reasoning
  const simpleOpts: unknown[] = [];
  const wrapCalls: unknown[] = [];
  await runWorkerTurn({
    ...base,
    maxSteps: 1,
    models: {
      getModel: (p: string, id: string) => ({ provider: p, id }),
      streamSimple: (_m: unknown, _ctx: unknown, opts?: unknown) => {
        (opts as { tools?: unknown }).tools === undefined ? simpleOpts.push(opts) : wrapCalls.push(opts);
        return (async function* () {
          const call = { type: "toolCall" as const, id: "c", name: "ping", arguments: {} };
          yield { type: "toolcall_end", toolCall: call };
          yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } };
        })();
      },
    } as never,
  });
  assert.equal(wrapCalls.length + simpleOpts.length, 2, "主循环 + 收尾各一次");
  for (const opts of [...wrapCalls, ...simpleOpts] as Array<{ signal?: unknown; reasoning?: unknown }>) {
    assert.ok(opts.signal instanceof AbortSignal);
    assert.equal(opts.reasoning, "high");
  }
});

test("端到端：真实 createFishModels（zai 协议）收到 reasoning=high 时请求体为 thinking.enabled + reasoning_effort:high", async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "glm-5.4", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.write(chunk({ role: "assistant", content: "好的" }, null));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const cfg: FishModelConfig = {
      providerId: "zai-coding-cn",
      modelId: "glm-5.4",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "openai-completions",
      // 与本机 models.json 的 glm-5.4 条目同形状：reasoning + zai thinkingFormat + supportsReasoningEffort + thinkingLevelMap
      models: [{
        id: "glm-5.4",
        name: "glm-5.4",
        reasoning: true,
        input: ["text"],
        contextWindow: 8192,
        maxTokens: 512,
        thinkingLevelMap: { low: "low", high: "high", max: "max", off: null, minimal: null, medium: null, xhigh: null },
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: "max_tokens", thinkingFormat: "zai", supportsStrictMode: true, zaiToolStream: true },
      }],
      key: "test-key",
      keySource: "test",
      configSource: "test",
      credentialsPath: "test",
    };
    const models = createFishModels(cfg);
    const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
    const run = (thinkingLevel: "high" | "off" | undefined) =>
      runWorkerTurn({
        conversationId: "conv-zai",
        jobId: "job-zai",
        task: "hi",
        policy,
        deliveryMode: "inject",
        currentDate: "2026-12-26",
        signal: new AbortController().signal,
        systemPrompt: "date={{currentDate}}",
        tools: [],
        models,
        candidateModels: [{ provider: "zai-coding-cn", id: "glm-5.4", ...(thinkingLevel ? { thinkingLevel } : {}) }],
      });
    const res = await run("high");
    assert.equal(res.status, "ok", res.error);
    assert.deepEqual((bodies[0] as { thinking: unknown }).thinking, { type: "enabled", clear_thinking: false });
    assert.equal((bodies[0] as { reasoning_effort: unknown }).reasoning_effort, "high");
    // "off"：显式归一为 undefined，防止 pi-ai 在 thinkingLevelMap.off=null 时把 "off" 向上 clamp 成 low
    await run("off");
    assert.deepEqual((bodies[1] as { thinking: unknown }).thinking, { type: "disabled" });
    assert.equal("reasoning_effort" in (bodies[1] as object), false);
    // 未指定：thinking disabled
    await run(undefined);
    assert.deepEqual((bodies[2] as { thinking: unknown }).thinking, { type: "disabled" });
    assert.equal("reasoning_effort" in (bodies[2] as object), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Task2: 单步工具卡死只杀单步并返错，Worker 保留前序 verifiedUrls 继续完成交付", async () => {
  let turn = 0;
  let stallToolResultText = "";
  const outer = new AbortController();
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const res = await runWorkerTurn({
    conversationId: "conv-stall",
    jobId: "job-stall",
    task: "先搜后查",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: outer.signal,
    toolStallIdleMs: 40,
    systemPrompt: "date={{currentDate}}",
    tools: [
      {
        name: "search",
        description: "search",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ text: "found", verifiedUrls: ["https://example.com/a"] }),
      },
      {
        name: "slow_hang",
        description: "hangs",
        parameters: { type: "object", properties: {} },
        execute: () => new Promise(() => {}),
      },
    ],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* (_m: unknown, ctx: unknown) {
      const msgs = (ctx as { messages: Array<{ role: string; content?: Array<{ text?: string }> }> }).messages;
      const last = msgs[msgs.length - 1];
      if (last?.role === "toolResult" && turn === 2) {
        stallToolResultText = last.content?.[0]?.text ?? "";
      }
      turn += 1;
      if (turn === 1) {
        const call = { type: "toolCall" as const, id: "c1", name: "search", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
      } else if (turn === 2) {
        const call = { type: "toolCall" as const, id: "c2", name: "slow_hang", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
      } else {
        yield { type: "text_delta", delta: "基于第1步结果收尾" };
        yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "基于第1步结果收尾" }], stopReason: "stop" } };
      }
    },
  });
  assert.equal(outer.signal.aborted, false);
  assert.equal(res.status, "ok");
  assert.equal(res.rawText, "基于第1步结果收尾");
  assert.deepEqual(res.verifiedUrls, ["https://example.com/a"]);
  assert.match(stallToolResultText, /slow_hang.*无响应/);
});

test("Task2: 工具持续 heartbeat 续命不被误杀", async () => {
  let turn = 0;
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const res = await runWorkerTurn({
    conversationId: "conv-hb",
    jobId: "job-hb",
    task: "长工具心跳",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    toolStallIdleMs: 45,
    systemPrompt: "date={{currentDate}}",
    tools: [
      {
        name: "steady",
        description: "steady",
        parameters: { type: "object", properties: {} },
        execute: async (_args, ctx) => {
          for (let i = 0; i < 4; i += 1) {
            await new Promise((r) => setTimeout(r, 20));
            ctx.heartbeat?.();
          }
          return { text: "steady-ok" };
        },
      },
    ],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* () {
      turn += 1;
      if (turn === 1) {
        const call = { type: "toolCall" as const, id: "c1", name: "steady", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
      } else {
        yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "心跳续命成功" }], stopReason: "stop" } };
      }
    },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.rawText, "心跳续命成功");
});

test("Task2: SSE 流静音单步重试 1 次；工具后仍静音进零工具收尾总结；外部 abort 严守 aborted", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;

  // 1) 首轮遇 SSE 首包无响应超时 → 单步重试 1 次即成功
  let calls1 = 0;
  const r1 = await runWorkerTurn({
    conversationId: "conv-sse-retry",
    jobId: "job-sse-retry",
    task: "试探",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools: [],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* () {
      calls1 += 1;
      if (calls1 === 1) {
        yield { type: "done", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "SSE 首包无响应超时（25s）" } };
        return;
      }
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "重试成功" }], stopReason: "stop" } };
    },
  });
  assert.equal(r1.status, "ok");
  assert.equal(r1.rawText, "重试成功");
  assert.equal(calls1, 2);

  // 2) 工具已执行后第 2 步两次流均静音 → 进零工具收尾总结轮并回收成果
  let calls2 = 0;
  const r2 = await runWorkerTurn({
    conversationId: "conv-sse-wrap",
    jobId: "job-sse-wrap",
    task: "工具后静音",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    streamTtftIdleMs: 35,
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
    streamFn: async function* (_m: unknown, ctx: unknown) {
      calls2 += 1;
      const tools = (ctx as { tools?: unknown[] }).tools ?? [];
      if (calls2 === 1) {
        const call = { type: "toolCall" as const, id: "c1", name: "ping", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
        return;
      }
      if (tools.length > 0) {
        // 第 2 步和它的单步重试均静音挂死
        await new Promise(() => {});
      }
      // 零工具收尾总结轮成功返回
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "已回收前序成果" }], stopReason: "stop" } };
    },
  });
  assert.equal(r2.status, "ok");
  assert.equal(r2.rawText, "已回收前序成果");
  assert.equal(calls2, 4);

  // 3) 已执行过工具后外部 input.signal abort → 必须返回 aborted，绝不误报 failed 且不重试/不收尾
  const extCtrl = new AbortController();
  let calls3 = 0;
  const r3 = await runWorkerTurn({
    conversationId: "conv-ext-abort",
    jobId: "job-ext-abort",
    task: "外部取消",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: extCtrl.signal,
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
      calls3 += 1;
      if (calls3 === 1) {
        const call = { type: "toolCall" as const, id: "c1", name: "ping", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
        return;
      }
      extCtrl.abort("cancel");
      throw new Error("aborted_mid_stream");
    },
  });
  assert.equal(r3.status, "aborted");
  assert.equal(calls3, 2);
});

test("Task2: 默认步数墙放宽至 40（25 步不提前撞墙），且 executeWorkerTurn 默认无总时长墙、显式 abortTimeoutMs 仍生效", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  let step = 0;
  const r25 = await runWorkerTurn({
    conversationId: "conv-25",
    jobId: "job-25",
    task: "多步任务",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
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
      step += 1;
      if (step <= 25) {
        const call = { type: "toolCall" as const, id: `c-${step}`, name: "ping", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
      } else {
        yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "25步顺利完成" }], stopReason: "stop" } };
      }
    },
  });
  assert.equal(r25.status, "ok");
  assert.equal(r25.steps, 25);
  assert.equal(r25.rawText, "25步顺利完成");

  // executeWorkerTurn 显式传 abortTimeoutMs: 40 仍按入参超时并释锁
  const inFlight = new Set<string>();
  const aborted = await executeWorkerTurn(
    {
      conversationId: "conv-explicit-to",
      chatKey: "qq:group:to1",
      chatDir: "qq_group_to1",
      kind: "group",
      groupId: "to1",
      isMaster: false,
      deliveryMode: "inject",
      task: "显式超时测试",
      jobId: "job-to1",
      drawScopeId: "draw-to1",
      abortTimeoutMs: 40,
    },
    {
      inFlightLocks: inFlight,
      ehGroups: new Set(),
      aria2Configured: false,
      models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
      resolveCandidates: () => [{ provider: "p1", id: "m1" }],
      systemTemplate: "date={{currentDate}}",
      buildToolset: () => ({
        tools: [],
        verifiedUrls: new Set<string>(),
        mediaPaths: new Set<string>(),
        filePaths: new Set<string>(),
        drawDeliveredPaths: new Set<string>(),
        ehFiles: new Set<string>(),
        ehPasswords: {},
      }) as never,
      runTurn: async (inp) => {
        await new Promise<void>((resolve) => {
          inp.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          status: "aborted",
          summary: "",
          rawText: "",
          verifiedUrls: [],
          mediaPaths: [],
          filePaths: [],
          drawDeliveredPaths: [],
          ehFiles: [],
          ehPasswords: [],
          usage: [],
          error: "aborted",
          steps: 0,
          durationMs: 40,
          firstParagraphSent: false,
        };
      },
    },
  );
  assert.equal(aborted.status, "aborted");
  assert.equal(inFlight.has("qq:group:to1"), false);
});

test("ReviewFix(F-c9ddd8afcd3b & F-d8de57a7c1a4): 末步恰逢外部 abort 必须返回 aborted；收尾流中途报错不得把半截 wrapText 判 ok", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;

  // 1) F-c9ddd8afcd3b: maxSteps=1，工具执行期间外部 signal 被取消 → 不得落入 worker_max_steps
  const ext = new AbortController();
  const resAbort = await runWorkerTurn({
    conversationId: "conv-last-abort",
    jobId: "job-last-abort",
    task: "末步取消",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    maxSteps: 1,
    signal: ext.signal,
    systemPrompt: "date={{currentDate}}",
    tools: [
      {
        name: "ping",
        description: "ping",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          ext.abort("user_cancel");
          return { text: "pong" };
        },
      },
    ],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* () {
      const call = { type: "toolCall" as const, id: "c1", name: "ping", arguments: {} };
      yield { type: "toolcall_end", toolCall: call };
      yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
    },
  });
  assert.equal(resAbort.status, "aborted");

  // 2) F-d8de57a7c1a4: 收尾流吐了半句 text_delta 后报错/静音 → 绝不能返回 status:"ok" 交付截断半句
  const resTruncWrap = await runWorkerTurn({
    conversationId: "conv-trunc-wrap",
    jobId: "job-trunc-wrap",
    task: "收尾中断",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    maxSteps: 1,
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
    streamFn: async function* (_m: unknown, ctx: unknown) {
      const tools = (ctx as { tools?: unknown[] }).tools ?? [];
      if (tools.length > 0) {
        const call = { type: "toolCall" as const, id: "c1", name: "ping", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse" } };
      } else {
        yield { type: "text_delta", delta: "截断的半句话" };
        yield { type: "error", error: { message: "upstream_reset" } };
      }
    },
  });
  assert.equal(resTruncWrap.status, "failed");
  assert.equal(resTruncWrap.rawText, "");
});
test("runWorkerTurn: model.input 含 image 时透传 supportsImage=true、把 res.images 写进 toolResult content，并在超上限时滑动剥离最早的图块（保留全部文本）", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true })!;
  const seenSupports: (boolean | undefined)[] = [];
  let lastMessages: Array<{ role?: string; content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> }> = [];
  let step = 0;

  const res = await runWorkerTurn({
    conversationId: "conv-img",
    jobId: "job-img",
    task: "看图",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    systemPrompt: "你是后台 Worker。",
    tools: [
      {
        name: "look",
        description: "look",
        parameters: { type: "object", properties: {} },
        execute: async (_args: Record<string, unknown>, ctx: { supportsImage?: boolean }) => {
          seenSupports.push(ctx.supportsImage);
          const n = seenSupports.length;
          return { text: `seen-${n}`, images: [{ data: `IMG${n}`, mimeType: "image/jpeg" }] };
        },
      },
    ] as never,
    models: {
      getModel: (provider: string, id: string) => ({ provider, id, input: ["text", "image"] }),
    } as never,
    candidateModels: [{ provider: "p1", id: "m-img" }],
    streamFn: async function* (_model: unknown, context: unknown) {
      step += 1;
      lastMessages = JSON.parse(JSON.stringify((context as { messages: unknown[] }).messages)) as typeof lastMessages;
      if (step === 1) {
        for (let i = 1; i <= 12; i += 1) yield { type: "tool_call", id: `tc-${i}`, name: "look", args: {} };
        yield { type: "done", text: "", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      } else {
        yield { type: "done", text: "完成", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      }
    },
  });

  assert.equal(res.status, "ok", res.error ?? "");
  assert.equal(seenSupports.length, 12);
  assert.ok(seenSupports.every((s) => s === true), "model.input 含 image 必须透传 supportsImage=true");

  const toolResults = lastMessages.filter((m) => m.role === "toolResult");
  assert.equal(toolResults.length, 12);
  const imageBlocks = toolResults.flatMap((m) => (m.content ?? []).filter((b) => b.type === "image"));
  assert.equal(imageBlocks.length, 10, "滑动裁剪后只保留最近 10 张图");
  assert.deepEqual(
    imageBlocks.map((b) => b.data),
    ["IMG3", "IMG4", "IMG5", "IMG6", "IMG7", "IMG8", "IMG9", "IMG10", "IMG11", "IMG12"],
  );
  assert.deepEqual(imageBlocks.map((b) => b.mimeType), Array.from({ length: 10 }, () => "image/jpeg"));
  // 全部文本块保留；被剥离的早期 toolResult 只剩文本
  const texts = toolResults.map((m) => (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(texts, Array.from({ length: 12 }, (_, i) => `seen-${i + 1}`));
  assert.equal((toolResults[0]!.content ?? []).filter((b) => b.type === "image").length, 0);
  assert.equal((toolResults[1]!.content ?? []).filter((b) => b.type === "image").length, 0);
  // text 块在 image 块之前
  for (const m of toolResults.filter((x) => (x.content ?? []).some((b) => b.type === "image"))) {
    assert.equal(m.content![0]!.type, "text");
  }
});

test("runWorkerTurn: model.input 仅 text 时透传 supportsImage=false", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true })!;
  const seenSupports: (boolean | undefined)[] = [];
  let step = 0;

  const res = await runWorkerTurn({
    conversationId: "conv-noimg",
    jobId: "job-noimg",
    task: "看图",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    systemPrompt: "你是后台 Worker。",
    tools: [
      {
        name: "look",
        description: "look",
        parameters: { type: "object", properties: {} },
        execute: async (_args: Record<string, unknown>, ctx: { supportsImage?: boolean }) => {
          seenSupports.push(ctx.supportsImage);
          return { text: "ok" };
        },
      },
    ] as never,
    models: {
      getModel: (provider: string, id: string) => ({ provider, id, input: ["text"] }),
    } as never,
    candidateModels: [{ provider: "p1", id: "m-text" }],
    streamFn: async function* () {
      step += 1;
      if (step === 1) {
        yield { type: "tool_call", id: "tc-1", name: "look", args: {} };
        yield { type: "done", text: "", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      } else {
        yield { type: "done", text: "完成", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      }
    },
  });

  assert.equal(res.status, "ok", res.error ?? "");
  assert.deepEqual(seenSupports, [false]);
});
