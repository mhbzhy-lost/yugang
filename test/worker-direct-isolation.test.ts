/**
 * Worker 直出（direct）管线与权限隔离验收：
 * - resolveWorkerPolicy 的 sendFile / sendMessage 权限面；
 * - read_link 纯只读内核绝不挂载 send_file / send_message；
 * - direct 模式出站顺序、mentions 机械注入、零 recordTranscript、媒体兜底去重、ehFiles 防双发、空结论兜底；
 * - chatSandboxRoot 解析失败时严格 fail-closed（不挂载 send_file、绝不回退全局 mediaRoot）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { executeWorkerTurn } from "../src/worker/host.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { executeReadLinkAsync } from "../src/worker/read-link-kernel.ts";
import { loadWorkerToolSpecs } from "../src/worker/specs.ts";
import { createWorkerSendFileTool } from "../src/worker/send-file.ts";
import { createWorkerSendMessageTool } from "../src/worker/send-message.ts";
import { chatSandboxRoot } from "../src/channel/chat-sandbox.ts";
import { createWorkerHostDeps } from "../src/app/worker-wiring.ts";
import type { SubagentTool } from "../src/subagents/types.ts";
import type { WorkerHostDeps, WorkerOutboxItem, WorkerRunResult } from "../src/worker/types.ts";
import type { ExecuteWorkerTurnResult } from "../src/worker/types.ts";
import { createRouterWorkerHandlers } from "../src/app/router-worker-dispatch.ts";
import type { AsyncJobCoordinator } from "../src/app/async-jobs.ts";
import type { ChannelMessage } from "../src/channel/types.ts";

const CHAT_KEY = "qq:group:9001";
const SENDER_ID = "2928390812";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_MAGIC = Buffer.from("GIF89a", "ascii");

function makeSandbox(): { sandboxRoot: string; sandboxDir: string } {
  const sandboxRoot = mkdtempSync(join(tmpdir(), "worker-direct-"));
  const sandboxDir = chatSandboxRoot(sandboxRoot, CHAT_KEY);
  assert.ok(sandboxDir, "测试 chatKey 必须能解析沙盒目录");
  mkdirSync(join(sandboxDir, "gen"), { recursive: true });
  mkdirSync(join(sandboxDir, "work"), { recursive: true });
  mkdirSync(join(sandboxDir, "screenshots"), { recursive: true });
  mkdirSync(join(sandboxDir, "eh"), { recursive: true });
  writeFileSync(join(sandboxDir, "gen", "pelican.gif"), Buffer.concat([GIF_MAGIC, Buffer.alloc(64, 1)]));
  writeFileSync(join(sandboxDir, "gen", "drawn.png"), Buffer.concat([PNG_MAGIC, Buffer.alloc(64, 2)]));
  writeFileSync(join(sandboxDir, "work", "script.py"), "print('pelican')\n");
  writeFileSync(join(sandboxDir, "screenshots", "shot.png"), Buffer.concat([PNG_MAGIC, Buffer.alloc(64, 3)]));
  writeFileSync(join(sandboxDir, "eh", "book.zip"), Buffer.alloc(128, 4));
  return { sandboxRoot, sandboxDir };
}

function okRun(overrides: Partial<WorkerRunResult> = {}): WorkerRunResult {
  return {
    status: "ok",
    summary: "",
    rawText: "## 完成",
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
    ...overrides,
  };
}

interface DirectHarness {
  readonly deps: WorkerHostDeps;
  readonly outbox: WorkerOutboxItem[];
  readonly ehDelivered: string[];
}

function makeDirectHarness(opts: {
  sandboxRoot: string;
  sandboxDir: string;
  outbox: WorkerOutboxItem[];
  ehDelivered: string[];
  runTurn: WorkerHostDeps["runTurn"];
  renderMarkdownCard?: WorkerHostDeps["renderMarkdownCard"];
  mediaPaths?: string[];
  drawDeliveredPaths?: string[];
  ehFiles?: string[];
  senderId?: string;
  chatKey?: string;
}): DirectHarness {
  const specs = loadWorkerToolSpecs();
  const messages = loadPrompts(PROMPT_ROOT).messages;
  const drawDeliveredPaths = new Set<string>(opts.drawDeliveredPaths ?? []);
  const baseDeps = {
    inFlightLocks: new Set<string>(),
    ehGroups: new Set<string>(),
    aria2Configured: false,
    sandboxRoot: opts.sandboxRoot,
    mediaRoot: opts.sandboxRoot,
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    resolveCandidates: () => [{ provider: "p1", id: "m1" }],
    systemTemplate: "date={{currentDate}}",
    enqueueOutbox: async (item: WorkerOutboxItem) => {
      opts.outbox.push(item);
    },
    ...(opts.renderMarkdownCard ? { renderMarkdownCard: opts.renderMarkdownCard } : {}),
    deliverEhFiles: async ({ files }: { files: readonly string[] }) => {
      opts.ehDelivered.push(...files);
      return [...files];
    },
    buildToolset: (ctx: {
      input: { chatKey: string; jobId: string; senderId?: string; kind: string };
      deliveredMediaPaths?: Set<string>;
      deliveredFilePaths?: Set<string>;
      deliverArtifact?: (item: { mode: "media" | "file"; relPath: string; fileName: string; key: string }) => Promise<void> | void;
      sendMessage?: (item: { text: string; mentions?: readonly string[]; key: string }) => Promise<void> | void;
    }) => {
      assert.ok(ctx.deliveredMediaPaths instanceof Set, "宿主必须向 buildToolset 传入 deliveredMediaPaths");
      assert.ok(ctx.deliveredFilePaths instanceof Set, "宿主必须向 buildToolset 传入 deliveredFilePaths");
      assert.equal(typeof ctx.deliverArtifact, "function", "宿主必须向 buildToolset 传入 deliverArtifact");
      assert.equal(typeof ctx.sendMessage, "function", "宿主必须向 buildToolset 传入 sendMessage");
      const tools: SubagentTool[] = [
        createWorkerSendFileTool({
          jobId: ctx.input.jobId,
          sandboxDir: opts.sandboxDir,
          specs,
          messages,
          deliver: ctx.deliverArtifact!,
          deliveredMediaPaths: ctx.deliveredMediaPaths!,
          deliveredFilePaths: ctx.deliveredFilePaths!,
          drawDeliveredPaths,
        }),
        createWorkerSendMessageTool({
          jobId: ctx.input.jobId,
          isGroup: true,
          ...(opts.senderId !== undefined ? { senderId: opts.senderId } : {}),
          specs,
          messages,
          verifiedUrls: new Set<string>(),
          deliver: ctx.sendMessage!,
        }),
      ];
      return {
        tools,
        verifiedUrls: new Set<string>(),
        mediaPaths: new Set<string>(opts.mediaPaths ?? []),
        filePaths: new Set<string>(),
        drawDeliveredPaths,
        ehFiles: [...(opts.ehFiles ?? [])],
        ehPasswords: {} as Record<string, string>,
      };
    },
    runTurn: opts.runTurn,
  };
  return { deps: baseDeps as unknown as WorkerHostDeps, outbox: opts.outbox, ehDelivered: opts.ehDelivered };
}

function directInput(overrides: Record<string, unknown> = {}): Parameters<typeof executeWorkerTurn>[0] {
  return {
    conversationId: "conv-direct",
    chatKey: CHAT_KEY,
    chatDir: "qq_group_9001",
    kind: "group",
    groupId: "9001",
    senderId: SENDER_ID,
    isMaster: true,
    deliveryMode: "direct",
    task: "做一只鹈鹕蹬自行车的动图",
    jobId: "j-direct",
    drawScopeId: "d-direct",
    ...overrides,
  } as unknown as Parameters<typeof executeWorkerTurn>[0];
}

test("resolveWorkerPolicy：sendFile 默认开、sendMessage 仅显式可用时开、好友仅聊图两者全关", () => {
  const group = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false });
  assert.ok(group);
  assert.equal(group.sendFile, true);
  assert.equal(group.sendMessage, false);

  const masterPrivate = resolveWorkerPolicy({ kind: "private", isMaster: true });
  assert.ok(masterPrivate);
  assert.equal(masterPrivate.sendFile, true);
  assert.equal(masterPrivate.sendMessage, false);

  const withMessage = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, sendMessageAvailable: true });
  assert.ok(withMessage);
  assert.equal(withMessage.sendMessage, true);

  const noFile = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, sendFileAvailable: false });
  assert.ok(noFile);
  assert.equal(noFile.sendFile, false);

  const friend = resolveWorkerPolicy({
    kind: "private",
    isMaster: false,
    isFriendPrivate: true,
    chatDrawEnabled: true,
  });
  assert.ok(friend);
  assert.equal(friend.sendFile, false);
  assert.equal(friend.sendMessage, false);
});

test("read_link 纯只读内核：不挂载 send_file 与 send_message", async () => {
  const hostDeps = createWorkerHostDeps({
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    systemTemplate: "date={{currentDate}}",
    ehGroups: new Set<string>(),
    aria2Configured: false,
    mediaRoot: mkdtempSync(join(tmpdir(), "worker-readlink-")),
    resolveCandidates: () => [{ provider: "p1", id: "m1" }],
  });
  let toolNames: string[] = [];
  const res = executeReadLinkAsync(
    {
      hostDeps: {
        ...hostDeps,
        runTurn: async (turnInput) => {
          toolNames = turnInput.tools.map((t) => t.name);
          return okRun({ rawText: "摘要" });
        },
      },
      onCompleted: () => {},
    },
    {
      url: "https://example.com/a",
      chatKey: CHAT_KEY,
      conversationId: "conv-readlink",
      chatDir: "qq_group_9001",
      kind: "group",
      groupId: "9001",
      senderId: SENDER_ID,
      isMaster: false,
    },
  );
  assert.equal(res.status, "accepted");
  if (res.status === "accepted") await res.done;
  assert.ok(toolNames.length > 0, "read_link 必须真的装配出工具表");
  assert.ok(!toolNames.includes("send_file"), "read_link 不得挂载 send_file");
  assert.ok(!toolNames.includes("send_message"), "read_link 不得挂载 send_message");
});

test("direct 管线：send_message / send_file / 媒体兜底 / 卡片按序直出，带 mentions 且零 recordTranscript", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  const outbox: WorkerOutboxItem[] = [];
  const ehDelivered: string[] = [];
  const harness = makeDirectHarness({
    sandboxRoot,
    sandboxDir,
    outbox,
    ehDelivered,
    mediaPaths: ["gen/pelican.gif", "gen/drawn.png", "screenshots/shot.png"],
    drawDeliveredPaths: ["gen/drawn.png"],
    ehFiles: ["work/script.py", "eh/book.zip"],
    senderId: SENDER_ID,
    renderMarkdownCard: async () => "screenshots/card.png",
    runTurn: async (turnInput) => {
      const byName = new Map(turnInput.tools.map((t) => [t.name, t]));
      const ctx = { signal: turnInput.signal, step: 1 };
      await byName.get("send_message")!.execute({ text: "收到，马上做鹈鹕蹬自行车" }, ctx);
      await byName.get("send_file")!.execute({ path: "gen/pelican.gif" }, ctx);
      await byName.get("send_file")!.execute({ path: "work/script.py", name: "pelican.py" }, ctx);
      return okRun();
    },
  });

  const res = await executeWorkerTurn(directInput(), harness.deps);
  assert.equal(res.status, "ok");

  for (const item of outbox) {
    assert.notEqual(
      (item as { recordTranscript?: boolean }).recordTranscript,
      true,
      "direct 模式任何出站都不得传 recordTranscript: true",
    );
  }

  const texts = outbox.filter((i) => i.kind === "text");
  assert.equal(texts.length, 2);
  assert.equal(texts[0]!.text, "收到，后台处理中……");
  assert.deepEqual(texts[0]!.mentions, [SENDER_ID]);
  assert.equal(texts[1]!.text, "收到，马上做鹈鹕蹬自行车");
  assert.deepEqual(texts[1]!.mentions, [SENDER_ID]);

  const mediaItems = outbox.filter((i) => i.kind === "image");
  const medias = mediaItems.map((i) => (i.media ?? i.mediaRef) as string);
  assert.deepEqual(medias, ["gen/pelican.gif", "screenshots/shot.png", "screenshots/card.png"]);
  assert.deepEqual(mediaItems[2]!.mentions, [SENDER_ID], "Markdown 卡片必须带 mentions");
  assert.deepEqual(mediaItems[0]!.mentions, undefined, "send_file 媒体直发不带 mentions");

  const files = outbox.filter((i) => i.kind === "file");
  assert.equal(files.length, 1);
  assert.equal(files[0]!.file, "work/script.py");
  assert.equal(files[0]!.fileName, "pelican.py");

  // 已被 send_file 发过的 ehFiles 不得重复走 deliverEhFiles
  assert.deepEqual(ehDelivered, ["eh/book.zip"]);
  assert.ok(res.deliveredFilePaths.includes("work/script.py"));
  assert.ok(res.deliveredFilePaths.includes("eh/book.zip"));
  assert.deepEqual([...res.deliveredMediaPaths], ["gen/pelican.gif", "screenshots/shot.png"]);
});

test("direct 管线：renderMarkdownCard 返回 undefined 或抛错时降级纯文本且带 mentions", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  for (const renderMarkdownCard of [
    async () => undefined,
    async () => {
      throw new Error("renderer down");
    },
  ]) {
    const outbox: WorkerOutboxItem[] = [];
    const harness = makeDirectHarness({
      sandboxRoot,
      sandboxDir,
      outbox,
      ehDelivered: [],
      senderId: SENDER_ID,
      renderMarkdownCard: renderMarkdownCard as WorkerHostDeps["renderMarkdownCard"],
      runTurn: async () => okRun({ rawText: "## 完成\n- 好了" }),
    });
    await executeWorkerTurn(directInput(), harness.deps);
    assert.equal(outbox.length, 2);
    assert.equal(outbox[0]!.kind, "text");
    assert.equal(outbox[0]!.text, "收到，后台处理中……");
    assert.equal(outbox[1]!.kind, "text");
    assert.equal(outbox[1]!.text, "## 完成\n- 好了");
    assert.deepEqual(outbox[1]!.mentions, [SENDER_ID]);
  }
});

test("direct 管线：失败 / 中止一律直发 worker_task_failed 且带 mentions", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  for (const run of [
    { status: "failed" as const, error: "boom" },
    { status: "aborted" as const },
  ]) {
    const outbox: WorkerOutboxItem[] = [];
    const harness = makeDirectHarness({
      sandboxRoot,
      sandboxDir,
      outbox,
      ehDelivered: [],
      senderId: SENDER_ID,
      runTurn: async () => okRun({ status: run.status, rawText: "", ...(run.error ? { error: run.error } : {}) }),
    });
    const res = await executeWorkerTurn(directInput(), harness.deps);
    assert.equal(res.status, run.status);
    const texts = outbox.filter((i) => i.kind === "text");
    assert.equal(texts.length, 2, "失败必须直发回执防静默（含开工回执）");
    assert.equal(texts[0]!.text, "收到，后台处理中……");
    assert.ok(String(texts[1]!.text).includes(run.error ?? run.status));
    assert.deepEqual(texts[1]!.mentions, [SENDER_ID]);
  }
});

test("direct 管线：ok 且空结论零交付直发 worker_task_empty；已发过文件或消息则不发", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  const emptyOutbox: WorkerOutboxItem[] = [];
  const emptyHarness = makeDirectHarness({
    sandboxRoot,
    sandboxDir,
    outbox: emptyOutbox,
    ehDelivered: [],
    senderId: SENDER_ID,
    runTurn: async () => okRun({ rawText: "   " }),
  });
  await executeWorkerTurn(directInput(), emptyHarness.deps);
  assert.equal(emptyOutbox.length, 2);
  assert.equal(emptyOutbox[0]!.kind, "text");
  assert.equal(emptyOutbox[0]!.text, "收到，后台处理中……");
  assert.equal(emptyOutbox[1]!.kind, "text");
  assert.deepEqual(emptyOutbox[1]!.mentions, [SENDER_ID]);
  assert.ok(String(emptyOutbox[1]!.text).length > 0);

  const busyOutbox: WorkerOutboxItem[] = [];
  const busyHarness = makeDirectHarness({
    sandboxRoot,
    sandboxDir,
    outbox: busyOutbox,
    ehDelivered: [],
    senderId: SENDER_ID,
    runTurn: async (turnInput) => {
      const byName = new Map(turnInput.tools.map((t) => [t.name, t]));
      await byName.get("send_message")!.execute({ text: "开工" }, { signal: turnInput.signal, step: 1 });
      return okRun({ rawText: "" });
    },
  });
  await executeWorkerTurn(directInput(), busyHarness.deps);
  assert.equal(busyOutbox.length, 2);
  assert.equal(busyOutbox[0]!.text, "收到，后台处理中……");
  assert.equal(busyOutbox[1]!.text, "开工");
});

test("chatSandboxRoot 解析失败严格 fail-closed：不挂载 send_file、不回退全局 mediaRoot", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "worker-global-media-"));
  writeFileSync(join(mediaRoot, "gen.png"), Buffer.concat([PNG_MAGIC, Buffer.alloc(32, 9)]));
  const outbox: WorkerOutboxItem[] = [];
  const hostDeps = createWorkerHostDeps({
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    systemTemplate: "date={{currentDate}}",
    ehGroups: new Set<string>(),
    aria2Configured: false,
    mediaRoot,
    sandboxRoot: mkdtempSync(join(tmpdir(), "worker-sandbox-root-")),
    resolveCandidates: () => [{ provider: "p1", id: "m1" }],
    enqueueOutbox: async (item) => {
      outbox.push(item);
    },
  });
  let toolNames: string[] = [];
  const res = await executeWorkerTurn(
    directInput({ chatKey: "not a chat key", chatDir: "bad" }),
    {
      ...hostDeps,
      runTurn: async (turnInput) => {
        toolNames = turnInput.tools.map((t) => t.name);
        return okRun({ rawText: "", mediaPaths: ["gen.png"] });
      },
    },
  );
  assert.equal(res.status, "ok");
  assert.ok(!toolNames.includes("send_file"), "沙盒根解析失败不得挂载 send_file");
  const images = outbox.filter((i) => i.kind === "image");
  assert.equal(images.length, 0, "绝不得回退全局 mediaRoot 发送媒体");
});

// ───────────────────────── 群聊 Router → Worker 与 Speaker 彻底隔离 ─────────────────────────

function routerMessage(overrides: Record<string, unknown> = {}): ChannelMessage {
  return {
    chatKey: CHAT_KEY,
    userId: SENDER_ID,
    nickname: "阿柴",
    text: "做个鹈鹕蹬自行车的动图",
    images: [{ ref: "img-a.png" }, { ref: "img-b.png" }, { ref: "img-a.png" }],
    eventTime: 1,
    ...overrides,
  } as unknown as ChannelMessage;
}

interface RouterHarness {
  readonly deps: Parameters<typeof createRouterWorkerHandlers>[0];
  readonly calls: Record<string, unknown>[];
  readonly settleCalls: { outcome: Record<string, unknown>; delivery?: string }[];
  readonly outbox: WorkerOutboxItem[];
}

function makeRouterHarness(
  opts: {
    result?: Partial<ExecuteWorkerTurnResult>;
    throwOnExecute?: boolean;
    hostUnavailable?: boolean;
  } = {},
): RouterHarness {
  const messages = loadPrompts(PROMPT_ROOT).messages;
  const calls: Record<string, unknown>[] = [];
  const settleCalls: { outcome: Record<string, unknown>; delivery?: string }[] = [];
  const outbox: WorkerOutboxItem[] = [];
  const host = {
    inFlightLocks: new Set<string>(),
    ehGroups: new Set<string>(),
    aria2Configured: false,
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    resolveCandidates: () => [{ provider: "p1", id: "m1" }],
    systemTemplate: "date={{currentDate}}",
    runTurn: async () => okRun(),
    enqueueOutbox: async (item: WorkerOutboxItem) => {
      outbox.push(item);
    },
  } as unknown as WorkerHostDeps;
  const coordinator = {
    enqueue: () => ({
      jobId: "j-router",
      signal: new AbortController().signal,
      settle: async (outcome: Record<string, unknown>, delivery?: string) => {
        settleCalls.push({ outcome, ...(delivery !== undefined ? { delivery } : {}) });
      },
    }),
  } as unknown as AsyncJobCoordinator;
  const deps = {
    workerHostOf: () => (opts.hostUnavailable ? undefined : host),
    asyncJobsOf: () => coordinator,
    conversationFor: async () => ({ id: "conv-router" }),
    messagesOf: () => messages,
    masters: { qq: "1" },
    sandboxRoot: mkdtempSync(join(tmpdir(), "router-worker-")),
    mediaRoot: mkdtempSync(join(tmpdir(), "router-media-")),
    enqueueTranscript: async () => {},
    executeWorkerTurn: async (input: unknown) => {
      calls.push(input as Record<string, unknown>);
      if (opts.throwOnExecute) throw new Error("boom-outer");
      return {
        status: "ok",
        summary: "",
        rawText: "## 完成",
        verifiedUrls: [],
        mediaPaths: [],
        filePaths: [],
        deliveredFilePaths: [],
        deliveredMediaPaths: [],
        drawDeliveredPaths: [],
        ehFiles: [],
        ehPasswords: [],
        usage: [],
        steps: 1,
        durationMs: 1,
        ...opts.result,
      } as ExecuteWorkerTurnResult;
    },
  };
  return { deps, calls, settleCalls, outbox };
}

test("Router 派活走 direct：deliveryMode / senderId / roundMediaRefs 正确，settle 以 none 释槽零回注", async () => {
  const h = makeRouterHarness();
  const handlers = createRouterWorkerHandlers(h.deps);
  const msgs = [routerMessage()];
  const res = await handlers.dispatchWorker({
    chatKey: CHAT_KEY,
    task: "做一只鹈鹕蹬自行车的动图",
    messages: msgs,
    lockAcquired: true,
  });
  assert.equal(res.status, "ok");
  assert.equal(res.summary, "", "direct 模式不产出回注摘要");
  assert.equal(h.calls.length, 1);
  const input = h.calls[0]!;
  assert.equal(input.deliveryMode, "direct");
  assert.equal(input.kind, "group");
  assert.equal(input.senderId, SENDER_ID);
  assert.equal(input.lockAcquired, true);
  assert.deepEqual(input.roundMediaRefs, ["img-a.png", "img-b.png"], "ChannelImage[] 必须映射 .ref 并去重");

  await handlers.onWorkerResult(CHAT_KEY, res, msgs);
  assert.equal(h.settleCalls.length, 1);
  assert.equal(h.settleCalls[0]!.delivery, "none", "Router 派活必须 settle(..., \"none\") 零 Speaker 回注");
  assert.deepEqual(h.settleCalls[0]!.outcome.usage, []);
  assert.deepEqual(h.settleCalls[0]!.outcome.mediaPaths, []);
  assert.equal(h.settleCalls[0]!.outcome.summary, "");
  assert.equal(h.outbox.length, 0, "宿主 direct 管线已出站时不得补发第二条回执");
});

test("Router 派活外层异常：onWorkerResult 补发 worker_task_failed（机械 @ 派活人、零 recordTranscript）并 settle none", async () => {
  const h = makeRouterHarness({ throwOnExecute: true });
  const handlers = createRouterWorkerHandlers(h.deps);
  const msgs = [routerMessage()];
  await assert.rejects(() =>
    handlers.dispatchWorker({ chatKey: CHAT_KEY, task: "t", messages: msgs, lockAcquired: true }),
  );
  await handlers.onWorkerResult(
    CHAT_KEY,
    { status: "failed", summary: "", verifiedUrls: [], mediaPaths: [], error: "boom-outer" },
    msgs,
  );
  assert.equal(h.outbox.length, 1, "外层异常必须补发失败回执防静默");
  const item = h.outbox[0]!;
  assert.equal(item.kind, "text");
  assert.ok(String(item.text).includes("boom-outer"));
  assert.deepEqual(item.mentions, [SENDER_ID], "失败回执必须机械 @ 派活人");
  assert.notEqual((item as { recordTranscript?: boolean }).recordTranscript, true);
  assert.equal(h.settleCalls.length, 1);
  assert.equal(h.settleCalls[0]!.delivery, "none");
});

test("Router 派活宿主未出站（denied / busy / host 不可用）时补发失败回执防静默", async () => {
  for (const result of [
    { status: "denied" as const, error: "worker_denied" },
    { status: "busy" as const, error: "worker_busy" },
  ]) {
    const h = makeRouterHarness({ result });
    const handlers = createRouterWorkerHandlers(h.deps);
    const msgs = [routerMessage()];
    const res = await handlers.dispatchWorker({ chatKey: CHAT_KEY, task: "t", messages: msgs, lockAcquired: true });
    await handlers.onWorkerResult(CHAT_KEY, res, msgs);
    assert.equal(h.outbox.length, 1, `${result.status} 必须补发失败回执`);
    assert.ok(String(h.outbox[0]!.text).includes(result.error));
    assert.deepEqual(h.outbox[0]!.mentions, [SENDER_ID]);
    assert.equal(h.settleCalls[0]!.delivery, "none");
  }

  const noHost = makeRouterHarness({ hostUnavailable: true });
  const handlers = createRouterWorkerHandlers(noHost.deps);
  const msgs = [routerMessage()];
  const res = await handlers.dispatchWorker({ chatKey: CHAT_KEY, task: "t", messages: msgs, lockAcquired: true });
  assert.equal(res.status, "failed");
  assert.equal(noHost.calls.length, 0);
  await handlers.onWorkerResult(CHAT_KEY, res, msgs);
  assert.equal(noHost.outbox.length, 0, "host 不可用时无出站通道，跳过补发");
  assert.equal(noHost.settleCalls.length, 0, "host 不可用时未占槽，无需释槽");
});

test("安静暖场自由拍（messages 为空）保持 inject 并缺省回注 Speaker", async () => {
  const h = makeRouterHarness();
  const handlers = createRouterWorkerHandlers(h.deps);
  const res = await handlers.dispatchWorker({
    chatKey: CHAT_KEY,
    task: "找点乐子",
    messages: [],
    lockAcquired: true,
  });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.deliveryMode, "inject");
  assert.equal(h.calls[0]!.senderId, undefined);
  assert.deepEqual(h.calls[0]!.roundMediaRefs, []);

  await handlers.onWorkerResult(CHAT_KEY, res, []);
  assert.equal(h.settleCalls.length, 1);
  assert.equal(h.settleCalls[0]!.delivery, undefined, "自由拍必须缺省回注 Speaker");
});

test("生产 wiring createWorkerHostDeps 透传 extraSecrets 到 send_message 防止凭据外发 (F-0fd148a8ab58)", async () => {
  const { sandboxRoot } = makeSandbox();
  const outbox: WorkerOutboxItem[] = [];
  const secret = "qb-secret-token-9f8e7d6c5b4a";
  const host = createWorkerHostDeps({
    models: {} as never,
    systemTemplate: "sys",
    ehGroups: new Set(),
    aria2Configured: false,
    sandboxRoot,
    mediaRoot: sandboxRoot,
    extraSecrets: [secret],
    resolveCandidates: () => [],
    enqueueOutbox: (item) => {
      outbox.push(item);
    },
  });
  const built = await host.buildToolset!({
    input: {
      conversationId: "1",
      chatKey: CHAT_KEY,
      chatDir: "qq_group_9001",
      kind: "group",
      groupId: "9001",
      senderId: SENDER_ID,
      isMaster: true,
      deliveryMode: "direct",
      task: "检查下载任务",
      jobId: "j-secret",
      drawScopeId: "draw-j-secret",
    },
    policy: resolveWorkerPolicy({ kind: "group", groupId: "9001", isMaster: true, sendMessageAvailable: true })!,
    currentDate: "2026-12-29",
    drawScopeId: "draw-j-secret",
    signal: new AbortController().signal,
    loadedGuides: new Set(),
    deliveredMediaPaths: new Set(),
    deliveredFilePaths: new Set(),
    sendMessage: (item) => {
      outbox.push({ chatKey: CHAT_KEY, kind: "text", text: item.text, mentions: item.mentions, key: item.key });
    },
  });
  const sendMsg = built.tools.find((t) => t.name === "send_message");
  assert.ok(sendMsg, "direct 模式下应挂载 send_message");
  const res = await sendMsg!.execute({ text: `正在查密码 ${secret} 的下载任务` }, { signal: new AbortController().signal, step: 1 });
  assert.notEqual(res.isError, true);
  assert.equal(outbox.length, 1);
  assert.ok(!String(outbox[0]!.text).includes(secret), "send_message 必须按 extraSecrets 脱敏");
});

test("direct 模式 send_message 投递抛错且最终正文为空时仍补发 worker_task_empty 防静默 (F-7e7f6e815809)", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  const outbox: WorkerOutboxItem[] = [];
  let calls = 0;
  const h = makeDirectHarness({
    sandboxRoot,
    sandboxDir,
    outbox,
    ehDelivered: [],
    runTurn: async (runInput) => {
      const sendMsg = runInput.tools.find((t) => t.name === "send_message")!;
      const toolRes = await sendMsg.execute({ text: "马上开始" }, { signal: runInput.signal, step: 1 });
      assert.equal(toolRes.isError, true, "enqueueOutbox 抛错时工具应报错");
      return okRun({ rawText: "   " });
    },
  });
  const deps: WorkerHostDeps = {
    ...h.deps,
    enqueueOutbox: (item) => {
      calls += 1;
      if (calls === 2) throw new Error("outbox_down");
      outbox.push(item);
    },
  };
  await executeWorkerTurn(
    {
      conversationId: "1",
      chatKey: CHAT_KEY,
      chatDir: "qq_group_9001",
      kind: "group",
      groupId: "9001",
      senderId: SENDER_ID,
      isMaster: true,
      deliveryMode: "direct",
      task: "任务",
      jobId: "j-send-err",
      drawScopeId: "draw-j-send-err",
    },
    deps,
  );
  assert.equal(outbox.length, 2, "首次 send_message 失败且正文为空时必须补发 worker_task_empty（含开工回执）");
  assert.equal(outbox[0]!.text, "收到，后台处理中……");
  assert.equal(outbox[1]!.kind, "text");
  assert.deepEqual(outbox[1]!.mentions, [SENDER_ID]);
});

test("direct 模式仅自动媒体兜底成功且正文为空时不追加 worker_task_empty 并计入 deliveredMediaPaths (F-54311be35c37)", async () => {
  const { sandboxRoot, sandboxDir } = makeSandbox();
  const outbox: WorkerOutboxItem[] = [];
  const h = makeDirectHarness({
    sandboxRoot,
    sandboxDir,
    outbox,
    ehDelivered: [],
    mediaPaths: ["screenshots/shot.png"],
    runTurn: async () => okRun({ rawText: "", mediaPaths: ["screenshots/shot.png"] }),
  });
  const outcome = await executeWorkerTurn(
    {
      conversationId: "1",
      chatKey: CHAT_KEY,
      chatDir: "qq_group_9001",
      kind: "group",
      groupId: "9001",
      senderId: SENDER_ID,
      isMaster: true,
      deliveryMode: "direct",
      task: "截个图",
      jobId: "j-auto-media",
      drawScopeId: "draw-j-auto-media",
    },
    h.deps,
  );
  assert.equal(outbox.length, 2, "自动媒体已发成功，不得再追加 worker_task_empty（仅开工回执 + 媒体）");
  assert.equal(outbox[0]!.kind, "text");
  assert.equal(outbox[0]!.text, "收到，后台处理中……");
  assert.equal(outbox[1]!.kind, "image");
  assert.equal(outbox[1]!.media, "screenshots/shot.png");
  assert.ok(outcome.deliveredMediaPaths.includes("screenshots/shot.png"), "自动媒体应记入 deliveredMediaPaths");
});
