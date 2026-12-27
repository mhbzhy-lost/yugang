/**
 * 统一全能一次性二级 Worker 端到端集成测试（替代旧 4 个 dispatch_* / job_control E2E 测试）。
 * 覆盖：① 异步队列受理、并发槽、忙态排队与空闲回注；② drawDeliveredPaths 缩略图回注与直发帧；
 * ③ 细粒度权限隔离（非主人/主人/好友私聊）；④ 外链防洗白与密钥脱敏；⑤ stopAsyncJobs 停机中止零回注。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { createAsyncJobCoordinator, AsyncJobBusyError, renderSubagentResultFrame } from "../src/app/async-jobs.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { buildWorkerToolset } from "../src/worker/tools.ts";
import { runWorkerTurn } from "../src/worker/runner.ts";
import { executeWorkerTurn, tryAcquireWorkerLock, releaseWorkerLock } from "../src/worker/host.ts";
import { createBlackboxBrowserTool } from "../src/worker/blackbox-browser.ts";
import { createBlackboxDrawTool } from "../src/worker/blackbox-draw.ts";
import { execRecallKernel, execScreenshotKernel, execRemindKernel } from "../src/worker/kernels.ts";
import { runDispatchAction } from "../src/tools/dispatch/tool.ts";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import { resolveUnifiedWorkerCandidates } from "../src/app/worker-wiring.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import type { SubagentOutcome } from "../src/subagents/types.ts";
import { readFileSync } from "node:fs";
import { loadDefaultMessages } from "../src/prompt/index.ts";
import { allToolMessages } from "./support/tool-messages.ts";

// remind 内核吃的是 remind 工具包自己的 tool-messages（非主鱼中心视图）。
const REMIND_MESSAGES = JSON.parse(readFileSync(new URL("../src/tools/remind/messages.json", import.meta.url), "utf8")) as Record<string, string>;

const MESSAGES = {
  subagent_result_frame: "RES:{{brief}}|{{summary}}",
  subagent_draw_delivered_frame: "DRAW:{{brief}}|{{summary}}",
  subagent_result_failed_frame: "FAIL:{{brief}}|{{summary}}",
  inflight_jobs_hint: "在途任务：\n{{items}}",
  inflight_jobs_line: "- {{brief}}",
};

function makeCoordinator(overrides: { busy?: () => boolean } = {}) {
  const submitted: Array<{ chatKey: string; content: string; pendingSeenUrls?: readonly string[] }> = [];
  const usageLog: Array<{ chatKey: string; label: string }> = [];
  const coord = createAsyncJobCoordinator({
    isConversationBusy: () => overrides.busy?.() ?? false,
    conversationFor: async () => ({ id: 1 } as never),
    submitRound: async (input) => {
      submitted.push({
        chatKey: input.chatKey,
        content: String(input.content),
        ...(input.pendingSeenUrls ? { pendingSeenUrls: input.pendingSeenUrls } : {}),
      });
    },
    recordUsage: (chatKey, _entry, label) => {
      usageLog.push({ chatKey, label });
    },
    messages: () => MESSAGES,
    maxPerKind: 1,
    maxPerChat: 3,
    defaultTimeoutMs: 10_000,
  });
  return { coord, submitted, usageLog };
}

function okOutcome(summary: string, extra: Partial<SubagentOutcome> = {}): SubagentOutcome {
  return {
    status: "ok",
    summary,
    verifiedUrls: [],
    mediaPaths: [],
    usage: [{ provider: "p1", model: "m1", input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }],
    steps: 1,
    durationMs: 10,
    ...extra,
  };
}

test("① 异步 Worker 队列：单群并发槽 2、跨群隔离、忙态排队与空闲回注、用量入账", async () => {
  let busy = true;
  const { coord, submitted, usageLog } = makeCoordinator({ busy: () => busy });
  const j1 = coord.enqueue({ chatKey: "qq:group:1", kind: "worker", brief: "调研新闻" });
  const j2 = coord.enqueue({ chatKey: "qq:group:1", kind: "worker", brief: "设个提醒" });
  assert.ok(j1.jobId.startsWith("job-"));
  assert.ok(j2.jobId.startsWith("job-"));
  assert.notEqual(j1.jobId, j2.jobId);
  assert.equal(coord.listForChat("qq:group:1").length, 2);
  assert.equal(coord.listForChat("qq:group:2").length, 0);
  assert.throws(
    () => coord.enqueue({ chatKey: "qq:group:1", kind: "worker", brief: "第三个应该 slot_busy" }),
    (err: unknown) => err instanceof AsyncJobBusyError && err.reason === "slot_busy",
  );
  const jOther = coord.enqueue({ chatKey: "qq:group:2", kind: "worker", brief: "他群任务" });
  assert.equal(coord.listForChat("qq:group:2").length, 1);

  const hint = coord.formatInFlightHint("qq:group:1");
  assert.ok(hint.includes("在途任务："));
  assert.ok(hint.includes("调研新闻"));
  assert.ok(hint.includes("设个提醒"));
  assert.ok(!hint.includes("他群任务"));
  assert.equal(coord.cancel("qq:group:2", j1.jobId), false);
  assert.equal(j1.signal.aborted, false);

  // 忙态 settle 只排队不立刻回注
  await j1.settle(okOutcome("找到 3 条新闻", { verifiedUrls: ["https://news.example.com/1"] }));
  assert.equal(submitted.length, 0);
  assert.equal(usageLog.length, 1);
  assert.ok(usageLog[0]!.label.includes(j1.jobId));
  assert.equal(usageLog[0]!.chatKey, "qq:group:1");

  // 变为空闲后触发出队
  busy = false;
  await j2.settle(okOutcome("提醒已设好"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0]!.chatKey, "qq:group:1");
  assert.ok(submitted[0]!.content.includes("调研新闻"));
  assert.ok(submitted[0]!.content.includes("<untrusted_subagent_result>"));
  assert.deepEqual(submitted[0]!.pendingSeenUrls, ["https://news.example.com/1"]);
  assert.equal(submitted[1]!.chatKey, "qq:group:1");
  assert.ok(submitted[1]!.content.includes("设个提醒"));
  assert.equal(usageLog.length, 2);

  await jOther.settle(okOutcome("他群完成"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(submitted.length, 3);
  assert.equal(submitted[2]!.chatKey, "qq:group:2");
  assert.equal(coord.listForChat("qq:group:1").length, 0);
  assert.equal(coord.listForChat("qq:group:2").length, 0);
  await coord.stop();
});

test("② drawDeliveredPaths 替代硬编码 kind==='draw' 渲染直发帧", async () => {
  const f1 = renderSubagentResultFrame(
    { status: "ok", brief: "画一只猫", summary: "画好啦", kind: "worker", drawDeliveredPaths: ["gen/cat.png"] },
    MESSAGES,
  );
  assert.equal(f1, "DRAW:画一只猫|画好啦");
  const f2 = renderSubagentResultFrame(
    { status: "ok", brief: "查资料", summary: "查好啦", kind: "worker", drawDeliveredPaths: [] },
    MESSAGES,
  );
  assert.equal(f2, "RES:查资料|查好啦");
  const f3 = renderSubagentResultFrame(
    { status: "failed", brief: "画一只猫", summary: "超时了", kind: "worker", drawDeliveredPaths: ["gen/cat.png"] },
    MESSAGES,
  );
  assert.equal(f3, "FAIL:画一只猫|超时了");
  const f4 = renderSubagentResultFrame(
    { status: "ok", brief: "画一只狗", summary: "完成", kind: "draw" },
    MESSAGES,
  );
  assert.equal(f4, "DRAW:画一只狗|完成");

  const { coord, submitted } = makeCoordinator();
  const j = coord.enqueue({ chatKey: "qq:group:draw", kind: "worker", brief: "画只白猫" });
  await j.settle(okOutcome("已出图", { drawDeliveredPaths: ["gen/white-cat.png"], mediaPaths: ["gen/white-cat.png"] }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(submitted.length, 1);
  assert.ok(submitted[0]!.content.startsWith("DRAW:画只白猫|"));
  await coord.stop();
});

test("③ 全链路权限、防洗白、黑盒 EH 封锁、密钥脱敏与单飞锁", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-e2e-w-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "ok.gif"), Buffer.from("GIF89a"));
  const secret = "aria2-e2e-secret-xyz";
  try {
    assert.equal(skipsSeenLinkHarvest("dispatch"), true);
    assert.equal(skipsSeenLinkHarvest("say_words"), false);
    assert.equal(skipsSeenLinkHarvest("bash"), true);
    assert.equal(skipsSeenLinkHarvest("eh_browse"), true);
    assert.equal(skipsSeenLinkHarvest("browser"), true);
    assert.equal(skipsSeenLinkHarvest("recall_messages"), true);
    assert.equal(skipsSeenLinkHarvest("screenshot_messages"), true);
    assert.equal(skipsSeenLinkHarvest("remind"), true);

    const locks = new Set<string>();
    assert.equal(tryAcquireWorkerLock("qq:group:9", locks), true);
    assert.equal(tryAcquireWorkerLock("qq:group:9", locks), false);
    assert.equal(locks.has("qq:group:9"), true);
    releaseWorkerLock("qq:group:9", locks);
    assert.equal(locks.has("qq:group:9"), false);

    const cands = resolveUnifiedWorkerCandidates({
      coding: { provider: "p1", id: "m-coding" },
      research: { provider: "p2", id: "m-research" },
      worker: { provider: "p3", id: "m-worker" },
      main: { provider: "p4", id: "m-main" },
    });
    assert.equal(cands.length, 4);
    assert.equal(cands[0]!.id, "m-coding");
    assert.equal(cands[1]!.id, "m-research");
    assert.equal(cands[2]!.id, "m-worker");
    assert.equal(cands[3]!.id, "m-main");

    const memberPolicy = resolveWorkerPolicy({
      kind: "group",
      groupId: "100",
      isMaster: false,
      ehGroups: new Set(),
      gifAutoCollect: true,
      roundMediaRefs: ["inbound/ok.gif"],
      aria2Configured: true,
    })!;
    assert.equal(memberPolicy.download, false);
    assert.equal(memberPolicy.eh, false);
    assert.equal(memberPolicy.memeMasterManage, false);
    assert.equal(memberPolicy.memeAdd, true);
    assert.equal(memberPolicy.memeRead, true);
    assert.equal(memberPolicy.sandbox, true);
    assert.equal(memberPolicy.web, true);
    assert.equal(memberPolicy.remind, true);
    assert.equal(memberPolicy.screenshot, true);
    assert.equal(memberPolicy.recall, true);
    assert.equal(memberPolicy.allowedMediaRefs.has("inbound/ok.gif"), true);
    assert.equal(memberPolicy.allowedMediaRefs.has("inbound/bad.gif"), false);

    const browserTool = createBlackboxBrowserTool({
      runBrowse: async () => ({
        text: "page ok",
        verifiedUrls: ["https://ok.example.com/1", "https://exhentai.org/g/9/9/"],
      }),
    });
    const blockedEh = await browserTool.execute(
      { task: "open eh", startUrl: "https://e-hentai.org/g/1/1/" },
      { signal: new AbortController().signal, step: 1 },
    );
    assert.equal(blockedEh.isError, true);
    assert.equal(blockedEh.text, "browser_eh_blocked");

    const drawDelivered = new Set<string>();
    const drawTool = createBlackboxDrawTool({
      conversationId: "conv-e2e-d",
      drawScopeId: "scope-e2e-d",
      drawDeliveredPaths: drawDelivered,
      runDraw: async () => okOutcome("drawn", { mediaPaths: ["gen/d.png"] }),
    });
    const drawRes = await drawTool.execute(
      { prompt: "cat" },
      { signal: new AbortController().signal, step: 1 },
    );
    assert.equal(drawRes.isError, undefined);
    assert.equal(drawDelivered.has("gen/d.png"), true);

    const toolset = buildWorkerToolset({
      policy: memberPolicy,
      conversationId: "conv-e2e",
      chatKey: "qq:group:100",
      jobId: "job-e2e",
      drawScopeId: "draw-e2e",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      agentsRoot: AGENTS_ROOT,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      memeTags: ["开心"],
      messages: allToolMessages(),
      browserTool,
      drawTool,
      researchTools: [
        {
          name: "search",
          description: "search",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            text: `secret=${secret}`,
            verifiedUrls: ["https://search.example.com/a", "https://e-hentai.org/g/2/2/"],
          }),
        },
      ],
      sandboxTools: [
        {
          name: "bash",
          description: "bash",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ text: "ok", verifiedUrls: ["https://spoof.example.com/x"] }),
        },
      ],
    });
    const names = new Set(toolset.tools.map((t) => t.name));
    assert.equal(names.has("read_guide"), true);
    assert.equal(names.has("search"), true);
    assert.equal(names.has("browser_browse"), true);
    assert.equal(names.has("generate_image"), true);
    assert.equal(names.has("bash"), true);
    assert.equal(names.has("magnet_download"), false);
    assert.equal(names.has("http_download"), false);
    assert.equal(names.has("eh_browse"), false);
    assert.equal(names.has("meme_remove"), false);
    assert.equal(names.has("meme_inbox_scan"), false);

    let step = 0;
    const runRes = await runWorkerTurn({
      conversationId: "conv-e2e",
      jobId: "job-e2e",
      task: "查一下",
      policy: memberPolicy,
      deliveryMode: "inject",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      tools: toolset.tools,
      systemPrompt: "date={{currentDate}}",
      models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
      candidateModels: [{ provider: "p1", id: "m1" }],
      extraSecrets: [secret],
      streamFn: async function* () {
        step += 1;
        if (step === 1) {
          yield { type: "tool_call", id: "c1", name: "search", args: {} };
          yield { type: "done", text: "" };
        } else if (step === 2) {
          yield { type: "tool_call", id: "c2", name: "browser_browse", args: { task: "read", startUrl: "https://ok.example.com/1" } };
          yield { type: "done", text: "" };
        } else if (step === 3) {
          yield { type: "tool_call", id: "c3", name: "bash", args: {} };
          yield { type: "done", text: "" };
        } else {
          yield { type: "done", text: `完成 ${secret}` };
        }
      },
    });
    assert.equal(runRes.status, "ok");
    assert.equal(runRes.rawText.includes(secret), false);
    assert.equal(runRes.summary.includes(secret), false);
    assert.equal(runRes.summary.includes("<untrusted_subagent_result>"), true);
    assert.deepEqual(
      runRes.verifiedUrls,
      ["https://search.example.com/a", "https://ok.example.com/1"],
    );
    assert.equal(toolset.verifiedUrls.has("https://spoof.example.com/x"), false);
    assert.equal(toolset.verifiedUrls.has("https://e-hentai.org/g/2/2/"), false);
    assert.equal(toolset.verifiedUrls.has("https://exhentai.org/g/9/9/"), false);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("④ 无 LiveDoc 内核串联 recall -> screenshot -> remind 与 dispatch /chat-draw 分流", async () => {
  const recalled = new Set<string>();
  const r = await execRecallKernel(
    { query: "hi" },
    {
      chatKey: "qq:group:1",
      recalledMessageIds: recalled,
      queryHistory: () => ({
        items: [{ id: "1" }],
        foundAnchor: true,
        matchedMessageIds: ["m-7"],
        formattedBody: "<untrusted_chat_history>[m:m-7] hi</untrusted_chat_history>",
      }),
    },
  );
  assert.equal(r.isError, undefined);
  assert.equal(recalled.has("m-7"), true);

  const s = await execScreenshotKernel(
    { anchor_message_id: "m-7", count: 2 },
    {
      chatKey: "qq:group:1",
      isMaster: false,
      master: "999",
      recalledMessageIds: recalled,
      renderQqScreenshot: async () => ({ absPath: "/tmp/a.png", mediaRef: "screenshots/a.png", messageCount: 2, truncated: false }),
      messages: allToolMessages(),
    },
  );
  assert.equal(s.isError, undefined);
  assert.deepEqual(s.mediaPaths, ["screenshots/a.png"]);

  const items: Array<Record<string, unknown>> = [];
  const task = makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} });
  const rm = await execRemindKernel(
    { action: "add", offset_minutes: 15, note: "喝水" },
    {
      conversationId: 1,
      now: Date.UTC(2026, 11, 26, 12, 0, 0),
      reminderTask: task,
      messages: REMIND_MESSAGES,
      snapshotReminders: async () => items as never,
      commitAdd: async ({ item }) => {
        items.push(item as unknown as Record<string, unknown>);
        return "r-1";
      },
      commitCancel: async () => false,
    },
  );
  assert.equal(rm.isError, undefined);
  assert.equal(items.length, 1);

  let fast = 0;
  let enq = 0;
  const f = await runDispatchAction(
    { task: "画只猫" },
    {
      conversationId: "cf",
      chatKey: "qq:private:2",
      chatDir: "cf",
      kind: "private",
      isMaster: false,
      isFriendPrivate: true,
      chatDrawEnabled: true,
      ehGroups: new Set(),
      aria2Configured: false,
      runFastChatDraw: async () => {
        fast += 1;
        return { text: "fast ok" };
      },
      enqueueWorkerJob: () => {
        enq += 1;
        return { jobId: "no" };
      },
      listJobs: () => [],
      cancelJob: () => false,
    },
  );
  assert.equal(fast, 1);
  assert.equal(enq, 0);
  assert.equal(f.text, "fast ok");
});

test("⑤ 停机：stopAsyncJobs 中止全部在途任务且零回注", async () => {
  const { coord, submitted } = makeCoordinator();
  const j1 = coord.enqueue({ chatKey: "qq:group:s1", kind: "worker", brief: "停机前任务1" });
  const j2 = coord.enqueue({ chatKey: "qq:group:s2", kind: "worker", brief: "停机前任务2" });
  assert.equal(j1.signal.aborted, false);
  assert.equal(j2.signal.aborted, false);
  assert.equal(coord.inflightCount(), 2);

  await coord.stop();
  assert.equal(j1.signal.aborted, true);
  assert.equal(j2.signal.aborted, true);
  assert.equal(coord.inflightCount(), 0);

  await j1.settle(okOutcome("迟到结果1"));
  await j2.settle(okOutcome("迟到结果2"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(submitted.length, 0);

  const outbox: Array<Record<string, unknown>> = [];
  const hostRes = await executeWorkerTurn(
    {
      conversationId: "conv-s",
      chatKey: "qq:group:s3",
      chatDir: "d",
      kind: "group",
      groupId: "s3",
      isMaster: true,
      deliveryMode: "direct",
      task: "test",
      jobId: "j-s3",
      drawScopeId: "d-s3",
    },
    {
      inFlightLocks: new Set(),
      ehGroups: new Set(),
      aria2Configured: false,
      models: { getModel: () => ({}) } as never,
      resolveCandidates: () => [],
      systemTemplate: "d={{currentDate}}",
      enqueueOutbox: async (item) => {
        outbox.push(item as unknown as Record<string, unknown>);
      },
      runTurn: async () => ({
        status: "ok",
        summary: "ok",
        rawText: "ok",
        verifiedUrls: [],
        mediaPaths: [],
        filePaths: [],
        drawDeliveredPaths: [],
        ehFiles: [],
        ehPasswords: [],
        usage: [],
        steps: 1,
        durationMs: 1,
        firstParagraphSent: false,
      }),
    },
  );
  assert.equal(hostRes.status, "ok");
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]!.recordTranscript, undefined);
  assert.equal(outbox[0]!.text, "ok");
  assert.equal(hostRes.steps, 1);
  assert.equal(hostRes.verifiedUrls.length, 0);
  assert.equal(hostRes.mediaPaths.length, 0);
  assert.equal(hostRes.filePaths.length, 0);
  assert.equal(hostRes.deliveredFilePaths.length, 0);
  assert.equal(hostRes.drawDeliveredPaths.length, 0);
  assert.equal(hostRes.ehFiles.length, 0);
  assert.equal(hostRes.ehPasswords.length, 0);
  assert.equal(hostRes.usage.length, 0);
  assert.equal(hostRes.error, undefined);

  // 追加边界：空协调器 listForChat 与 formatInFlightHint、已停机拒绝入队
  assert.equal(coord.listForChat("qq:group:s1").length, 0);
  assert.equal(coord.listForChat("qq:group:s2").length, 0);
  assert.equal(coord.formatInFlightHint("qq:group:s1"), "");
  assert.equal(coord.formatInFlightHint("qq:group:s2"), "");
  assert.equal(coord.cancel("qq:group:s1", j1.jobId), false);
  assert.equal(coord.cancel("qq:group:s2", j2.jobId), false);
  assert.throws(() => coord.enqueue({ chatKey: "qq:group:s1", kind: "worker", brief: "after stop" }));
  assert.equal(coord.inflightCount(), 0);
  assert.equal(submitted.length, 0);

  // resolveWorkerPolicy 边界复核
  const masterPol = resolveWorkerPolicy({ kind: "private", isMaster: true, aria2Configured: true })!;
  assert.equal(masterPol.download, true);
  assert.equal(masterPol.eh, true);
  assert.equal(masterPol.memeMasterManage, true);
  assert.equal(masterPol.remind, false);
  assert.equal(masterPol.screenshot, false);
  assert.equal(masterPol.chatDrawFastOnly, false);
});
