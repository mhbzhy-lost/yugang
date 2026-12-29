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
  ehFiles?: string[];
  senderId?: string;
  chatKey?: string;
}): DirectHarness {
  const specs = loadWorkerToolSpecs();
  const messages = loadPrompts(PROMPT_ROOT).messages;
  const drawDeliveredPaths = new Set<string>(["gen/drawn.png"]);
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
  assert.equal(texts.length, 1);
  assert.equal(texts[0]!.text, "收到，马上做鹈鹕蹬自行车");
  assert.deepEqual(texts[0]!.mentions, [SENDER_ID]);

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
  assert.deepEqual([...res.deliveredMediaPaths], ["gen/pelican.gif"]);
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
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.kind, "text");
    assert.equal(outbox[0]!.text, "## 完成\n- 好了");
    assert.deepEqual(outbox[0]!.mentions, [SENDER_ID]);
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
    assert.equal(texts.length, 1, "失败必须直发回执防静默");
    assert.ok(String(texts[0]!.text).includes(run.error ?? run.status));
    assert.deepEqual(texts[0]!.mentions, [SENDER_ID]);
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
  assert.equal(emptyOutbox.length, 1);
  assert.equal(emptyOutbox[0]!.kind, "text");
  assert.deepEqual(emptyOutbox[0]!.mentions, [SENDER_ID]);
  assert.ok(String(emptyOutbox[0]!.text).length > 0);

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
  assert.equal(busyOutbox.length, 1);
  assert.equal(busyOutbox[0]!.text, "开工");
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
