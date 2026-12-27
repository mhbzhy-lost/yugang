import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { buildWorkerToolset } from "../src/worker/tools.ts";
import { createBlackboxBrowserTool } from "../src/worker/blackbox-browser.ts";
import { createBlackboxDrawTool } from "../src/worker/blackbox-draw.ts";
import { execRecallKernel, execRemindKernel, execScreenshotKernel } from "../src/worker/kernels.ts";
import { execLocalDrawKernel, isDrawScopeUncertain } from "../src/tools/draw/tool.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { readFileSync } from "node:fs";

// remind 内核吃的是 remind 工具包自己的 tool-messages（非主鱼中心视图）。
const REMIND_MESSAGES = JSON.parse(readFileSync(new URL("../src/tools/remind/messages.json", import.meta.url), "utf8")) as Record<string, string>;

function makeTempMedia(): string {
  const dir = mkdtempSync(join(tmpdir(), "yg-worker-tools-"));
  mkdirSync(join(dir, "inbound"), { recursive: true });
  mkdirSync(join(dir, "memes"), { recursive: true });
  mkdirSync(join(dir, "meme-inbox"), { recursive: true });
  writeFileSync(join(dir, "inbound", "a.gif"), Buffer.from("GIF89a"));
  writeFileSync(join(dir, "inbound", "other.gif"), Buffer.from("GIF89a"));
  return dir;
}

test("buildWorkerToolset strips unauthorized tools and enforces meme_add allowedMediaRefs & read_guide gate", async () => {
  const mediaRoot = makeTempMedia();
  try {
    const manifests = [...loadToolManifests(join(process.cwd(), "src/tools"), {
      memeTags: ["开心", "疑惑"],
    }).values()];
    const policy = resolveWorkerPolicy({
      kind: "group",
      groupId: "10001",
      isMaster: false,
      ehGroups: new Set(["99999"]),
      gifAutoCollect: true,
      roundMediaRefs: ["inbound/a.gif"],
      aria2Configured: true,
    })!;

    const toolset = buildWorkerToolset({
      policy,
      conversationId: "conv-member",
      chatKey: "qq:group:10001",
      jobId: "job-1",
      drawScopeId: "draw-job-1",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      agentsRoot: AGENTS_ROOT,
      promptRoot: PROMPT_ROOT,
      manifests,
      mediaRoot,
      memeTags: ["开心", "疑惑"],
      messages: {},
      memeDeps: {
        store: {
          dir: join(mediaRoot, "memes"),
          list: () => [],
          search: () => [],
          add: async () => ({ status: "added", entry: { file: "x.gif", caption: "c", tags: ["开心"] } }),
          update: () => ({ status: "ok", entry: { file: "x.gif", caption: "c", tags: ["开心"] } }),
          remove: () => ({ status: "ok" }),
        } as never,
        allowedRefs: new Set(["inbound/a.gif"]),
        master: false,
      },
      ehTools: [
        {
          name: "eh_browse",
          description: "eh",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ text: "eh ok", verifiedUrls: ["https://e-hentai.org/g/1/2/"] }),
        },
      ],
      downloadTools: [
        {
          name: "magnet_download",
          description: "magnet",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ text: "mag ok" }),
        },
        {
          name: "http_download",
          description: "http",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ text: "http ok", verifiedUrls: ["https://cdn.example.com/file.zip"] }),
        },
      ],
    });

    const names = new Set(toolset.tools.map((t) => t.name));
    assert.equal(names.has("magnet_download"), false);
    assert.equal(names.has("http_download"), false);
    assert.equal(names.has("meme_remove"), false);
    assert.equal(names.has("meme_inbox_scan"), false);
    assert.equal(names.has("eh_browse"), false);
    assert.equal(names.has("read_guide"), true);
    assert.equal(names.has("meme_add"), true);

    const memeAdd = toolset.tools.find((t) => t.name === "meme_add")!;
    // 未读 read_guide("meme") 前被轻门禁拦截
    const gated = await memeAdd.execute(
      { ref: "inbound/a.gif", caption: "test｜测试", tags: ["开心"] },
      { signal: new AbortController().signal, step: 1 },
    );
    assert.equal(gated.isError, true);
    assert.ok(gated.text.includes("read_guide"));

    // 先读取指南
    const readGuide = toolset.tools.find((t) => t.name === "read_guide")!;
    const guideRes = await readGuide.execute(
      { topic: "meme" },
      { signal: new AbortController().signal, step: 2 },
    );
    assert.equal(guideRes.isError, undefined);

    // 越界 ref 被硬拒
    const blockedRef = await memeAdd.execute(
      { ref: "inbound/other.gif", caption: "test｜测试", tags: ["开心"] },
      { signal: new AbortController().signal, step: 3 },
    );
    assert.equal(blockedRef.isError, true);
    assert.ok(blockedRef.text.includes("allowed") || blockedRef.text.includes("范围") || blockedRef.text.includes("ref"));
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("blackbox generate_image pins single drawScopeId per turn and hard-blocks retry when isDrawScopeUncertain is true", async () => {
  const mediaRoot = makeTempMedia();
  const convId = "conv-draw-uncertain-" + Date.now();
  const scopeId = "scope-draw-1";
  let postCount = 0;

  try {
    // 模拟一次已提交但超时失败的画图调用，使 isDrawScopeUncertain(convId, scopeId) 为 true
    await assert.rejects(() =>
      execLocalDrawKernel({
        args: {
          layout_prompt: "a cute cat sitting on a desk, soft sunlight",
          prompt: "1cat, desk, sunlight, anime",
        },
        scope: { conversationId: convId, scopeKey: scopeId, round: scopeId },
        deps: {
          mediaRoot,
          comfyUrl: "http://127.0.0.1:8188",
          prompts: { messages: {} } as never,
          drawExec: async (_url: string, _graph: unknown, opts?: { onSubmitted?: () => void }) => {
            postCount += 1;
            opts?.onSubmitted?.();
            throw new Error("socket hang up");
          },
        } as never,
        send: async () => {},
      }),
    );
    assert.equal(postCount, 1);
    assert.equal(isDrawScopeUncertain(convId, scopeId), true);

    let subagentCalls = 0;
    const drawTool = createBlackboxDrawTool({
      conversationId: convId,
      drawScopeId: scopeId,
      drawDeliveredPaths: new Set<string>(),
      runDraw: async () => {
        subagentCalls += 1;
        return {
          status: "ok",
          summary: "done",
          verifiedUrls: [],
          mediaPaths: ["gen/test.png"],
          usage: [],
          steps: 1,
          durationMs: 10,
        };
      },
    });

    const retry = await drawTool.execute(
      { prompt: "a cute cat" },
      { signal: new AbortController().signal, step: 2 },
    );
    assert.equal(retry.isError, true);
    assert.equal(retry.text, "draw_uncertain_no_retry");
    assert.equal(subagentCalls, 0);
    assert.equal(postCount, 1);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("blackbox browser_browse blocks EH domains and verifiedUrls rejects EH/download/sandbox URLs", async () => {
  const mediaRoot = makeTempMedia();
  try {
    let capturedBlockedUrl: ((url: string) => boolean) | undefined;
    const browseTool = createBlackboxBrowserTool({
      runBrowse: async (args) => {
        capturedBlockedUrl = args.blockedUrl;
        return {
          text: "ok",
          verifiedUrls: ["https://example.com/clean", "https://e-hentai.org/g/123/abc/"],
        };
      },
    });

    // startUrl 命中 EH 域直接拦截
    const ehBlocked = await browseTool.execute(
      { task: "open gallery", startUrl: "https://e-hentai.org/g/1/2/" },
      { signal: new AbortController().signal, step: 1 },
    );
    assert.equal(ehBlocked.isError, true);
    assert.ok(ehBlocked.text.includes("eh"));

    // 正常公网 URL 透传 blockedUrl: isEhDomainUrl，且过滤返回里的 EH URL
    const okRes = await browseTool.execute(
      { task: "open article", startUrl: "https://example.com/article" },
      { signal: new AbortController().signal, step: 2 },
    );
    assert.equal(okRes.isError, undefined);
    assert.ok(capturedBlockedUrl);
    assert.equal(capturedBlockedUrl!("https://exhentai.org/g/1/2/"), true);
    assert.equal(capturedBlockedUrl!("https://example.com/page"), false);
    assert.deepEqual(okRes.verifiedUrls, ["https://example.com/clean"]);

    const policy = resolveWorkerPolicy({
      kind: "group",
      groupId: "10001",
      isMaster: true,
      aria2Configured: true,
    })!;
    const toolset = buildWorkerToolset({
      policy,
      conversationId: "conv-url-filter",
      chatKey: "qq:group:10001",
      jobId: "job-url",
      drawScopeId: "draw-url",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      agentsRoot: AGENTS_ROOT,
      promptRoot: PROMPT_ROOT,
      manifests: [],
      mediaRoot,
      memeTags: ["开心"],
      messages: {},
      researchTools: [
        {
          name: "search",
          description: "search",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            text: "results",
            verifiedUrls: ["https://news.example.com/1", "https://e-hentai.org/g/99/ff/"],
          }),
        },
      ],
      ehTools: [
        {
          name: "eh_browse",
          description: "eh",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            text: "eh results",
            verifiedUrls: ["https://exhentai.org/g/1/2/"],
          }),
        },
      ],
      downloadTools: [
        {
          name: "http_download",
          description: "http_download",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            text: "queued",
            verifiedUrls: ["https://dl.example.com/archive.zip"],
          }),
        },
      ],
      sandboxTools: [
        {
          name: "bash",
          description: "bash",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            text: "curl output",
            verifiedUrls: ["https://sandbox.example.com/spoof"],
          }),
        },
      ],
    });

    const readGuide = toolset.tools.find((t) => t.name === "read_guide")!;
    await readGuide.execute({ topic: "eh" }, { signal: new AbortController().signal, step: 1 });
    await readGuide.execute({ topic: "download" }, { signal: new AbortController().signal, step: 1 });
    await toolset.tools.find((t) => t.name === "search")!.execute({}, { signal: new AbortController().signal, step: 2 });
    await toolset.tools.find((t) => t.name === "eh_browse")!.execute({}, { signal: new AbortController().signal, step: 2 });
    await toolset.tools.find((t) => t.name === "http_download")!.execute({}, { signal: new AbortController().signal, step: 2 });
    await toolset.tools.find((t) => t.name === "bash")!.execute({}, { signal: new AbortController().signal, step: 2 });

    assert.deepEqual([...toolset.verifiedUrls], ["https://news.example.com/1"]);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("decoupled kernels execute recall_messages -> screenshot_messages and remind without ToolExecutionApi or LiveDoc", async () => {
  const recalledIds = new Set<string>();
  const recallRes = await execRecallKernel(
    { query: "明天开会" },
    {
      chatKey: "qq:group:10001",
      chatlogRoot: undefined,
      recalledMessageIds: recalledIds,
      queryHistory: () => ({
        items: [{ messageId: "m-42" }],
        foundAnchor: true,
        matchedMessageIds: ["m-42"],
        formattedBody: "<untrusted_chat_history>[m:m-42] 明天开会</untrusted_chat_history>",
      }),
    },
  );
  assert.equal(recallRes.isError, undefined);
  assert.ok(recalledIds.has("m-42"));

  let renderedAnchor: string | undefined;
  const shotRes = await execScreenshotKernel(
    { anchor_message_id: "m-42", count: 3, theme: "dark" },
    {
      chatKey: "qq:group:10001",
      isMaster: false,
      master: "999",
      recalledMessageIds: recalledIds,
      renderQqScreenshot: async (req) => {
        renderedAnchor = req.anchorMessageId;
        return { absPath: "/tmp/s1.png", mediaRef: "screenshot/s1.png", messageCount: 3, truncated: false };
      },
      messages: REMIND_MESSAGES,
    },
  );
  assert.equal(shotRes.isError, undefined);
  assert.equal(renderedAnchor, "m-42");
  assert.ok(shotRes.text.includes("screenshot/s1.png"));

  const createdTasks: unknown[] = [];
  const docItems: Array<Record<string, unknown>> = [];
  const reminderTask = makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} });
  const remindRes = await execRemindKernel(
    { action: "add", offset_minutes: 30, note: "喝水提醒" },
    {
      conversationId: 1,
      now: Date.UTC(2026, 11, 26, 10, 0, 0),
      reminderTask,
      messages: REMIND_MESSAGES,
      snapshotReminders: async () => docItems as never,
      commitAdd: async ({ item, payload }) => {
        docItems.push(item as unknown as Record<string, unknown>);
        createdTasks.push(payload);
        return "task-1";
      },
      commitCancel: async () => false,
    },
  );
  assert.equal(remindRes.isError, undefined);
  assert.equal(createdTasks.length, 1);
  assert.equal(docItems.length, 1);
  assert.ok(remindRes.text.includes("task-1") || remindRes.text.includes("喝水提醒"));
});

test("execRemindKernel add：senderId 自动作 byUserId、target_user_id 透传、非成员 fail-closed 返回 isError", async () => {
  const members = [{ userId: "10001", nickname: "小明" }, { userId: "123456", nickname: "大肥鱼" }];
  const added: Array<{ item: Record<string, unknown>; payload: Record<string, unknown> }> = [];
  const deps = {
    conversationId: 7,
    now: Date.UTC(2026, 11, 26, 10, 0, 0),
    persona: "grok",
    senderId: "10001",
    reminderTask: {},
    messages: REMIND_MESSAGES,
    membersOf: async () => members,
    snapshotReminders: async () => [],
    commitAdd: async ({ item, payload }: never) => {
      added.push({ item: item as never, payload: payload as never });
      return "t-1";
    },
    commitCancel: async () => false,
  } as never;
  const ok = await execRemindKernel({ action: "add", offset_minutes: 30, note: "收衣服", target: "大肥鱼" }, deps);
  assert.equal(ok.isError, undefined, ok.text);
  assert.deepEqual(added[0]!.payload, {
    note: "收衣服", at: Date.UTC(2026, 11, 26, 10, 30, 0), repeat: "none", by: "小明", byUserId: "10001", target: "大肥鱼", targetUserId: "123456", persona: "grok",
  });
  assert.equal((added[0]!.item as { targetUserId?: string }).targetUserId, "123456");

  const rejected = await execRemindKernel({ action: "add", offset_minutes: 30, note: "x", target_user_id: "99999" }, deps);
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /target_user_id/);
  const badBy = await execRemindKernel({ action: "add", offset_minutes: 30, note: "x", by_user_id: "all" }, deps);
  assert.equal(badBy.isError, true);
  assert.equal(added.length, 1, "拒绝后不得写入");
});
