import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { runExclusive } from "../src/tools/draw/engine.ts";
import { resolveOutboundTarget } from "../src/egress/policy.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import type { ToolManifest } from "../src/tools/types.ts";
import { CHAT_DRAW_OUTBOX_GRACE_MS, createDispatchDrawTool, formatChatDrawDetail } from "../src/subagents/draw/dispatch-tool.ts";
import { runChatDrawFastPath } from "../src/subagents/draw/chat-fast-path.ts";
import type { AsyncJobCoordinator, AsyncJobHandle } from "../src/app/async-jobs.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

function makeLlmToolResponse(args: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "draw", arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makeFakeCoordinator(opts: { timeoutMs?: number } = {}) {
  const settles: Array<{ outcome: unknown; mode: string | undefined }> = [];
  const enqueued: Array<{ timeoutMs: number }> = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => { resolveDone = r; });
  const coordinator: Pick<AsyncJobCoordinator, "enqueue"> = {
    enqueue(req) {
      enqueued.push({ timeoutMs: req.timeoutMs });
      const ac = new AbortController();
      if (opts.timeoutMs) {
        setTimeout(() => ac.abort(new Error("job timeout")), opts.timeoutMs);
      }
      const handle: AsyncJobHandle = {
        jobId: "job-chat-1",
        signal: ac.signal,
        isCancelled: () => ac.signal.aborted,
        settle: async (outcome, mode) => {
          settles.push({ outcome, mode });
          resolveDone();
          return true;
        },
      } as AsyncJobHandle;
      void req;
      return handle;
    },
  };
  return { coordinator, settles, enqueued, done };
}

function loadManifest(): ToolManifest {
  const map = loadToolManifests(join(process.cwd(), "src/tools"), { memeTags: [] });
  return map.get("dispatch_draw")!;
}

test("chatDrawEnabledOf 为 false 时走原画师路径，不触发 chat 受理文案", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-off-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const { coordinator } = makeFakeCoordinator();
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      comfyUrl: "http://127.0.0.1:8188",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      chatDrawEnabledOf: () => false,
      chatKeyOf: () => "qq:group:100",
      asyncJobCoordinator: coordinator,
      deliverOutbound: async () => undefined,
      drawerChainOf: () => [], // 若走原路径会在 drawerChainOf 空链处抛 draw_dispatch_no_model
    });
    assert.ok(tool);
    await assert.rejects(
      () =>
        tool.execute(
          { prompt: "画一只猫" },
          {
            conversationId: 1 as ConversationId,
            snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
          } as never,
          {} as never,
        ),
      /画师模型没配置好|draw_dispatch_no_model/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("chatDrawEnabledOf 为 true 但缺配置时同步抛 draw_dispatch_unavailable 且不占槽", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-unavail-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    let enqueued = false;
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      comfyUrl: "http://127.0.0.1:8188",
      // 缺少 localDrawLlmUrl
      chatDrawEnabledOf: () => true,
      chatKeyOf: () => "qq:group:100",
      asyncJobCoordinator: {
        enqueue: () => {
          enqueued = true;
          throw new Error("should not enqueue");
        },
      },
      deliverOutbound: async () => undefined,
    });
    assert.ok(tool);
    await assert.rejects(
      () =>
        tool.execute(
          { prompt: "画一只猫" },
          {
            conversationId: 1 as ConversationId,
            snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
          } as never,
          {} as never,
        ),
      /目前没有可用的画图通道|draw_dispatch_unavailable/,
    );
    assert.equal(enqueued, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 成功写入按会话沙盒 gen/ 并静默直发", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-ok-"));
  const sandboxRoot = join(tmp, "sandbox");
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const delivered: Array<{ convId: ConversationId; payloads: OutboundPayload[] }> = [];
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:private:999#鲸鱼娘",
      jobId: "job-1",
      prompt: "笑着招手",
      persona: "鲸鱼娘",
      signal: new AbortController().signal,
      deps: {
        prompts,
        mediaRoot: tmp,
        sandboxRoot,
        comfyUrl: "http://127.0.0.1:8188",
      },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async (convId, payloads) => {
        delivered.push({ convId, payloads });
      },
      fetchImpl: async () =>
        makeLlmToolResponse({ prompt: "1girl, solo, waving, smile", character: "deepseek" }),
      execGraphImpl: async (_url, graph, opts) => {
        assert.equal(opts.outputNode, "9");
        assert.equal(opts.outputType, "temp");
        assert.equal(graph["72"], undefined);
        opts.onSubmitted?.("p1");
        return PNG_BYTES;
      },
    });
    assert.equal(res.status, "delivered");
    assert.equal(res.delivered.length, 1);
    assert.equal(delivered.length, 1);
    const genRef = res.delivered[0]!;
    assert.match(genRef, /^gen\/.*\.png$/);
    const resolved = resolveOutboundTarget({
      sandboxRoot,
      mediaRoot: tmp,
      chatKey: "qq:private:999#鲸鱼娘",
      relPath: genRef,
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.deepEqual(readFileSync(resolved.real), PNG_BYTES);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 共享 10s 总超时并在已提交后 best-effort POST /interrupt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-timeout-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    let interruptCalled = false;
    let interruptContentType = "";
    let interruptBody = "";
    let delivered = false;
    const started = Date.now();
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-timeout",
      prompt: "test timeout",
      timeoutMs: 450,
      signal: new AbortController().signal,
      deps: {
        prompts,
        mediaRoot: tmp,
        sandboxRoot: join(tmp, "sandbox"),
        comfyUrl: "http://127.0.0.1:8188",
      },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => {
        delivered = true;
      },
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/interrupt") && init?.method === "POST") {
          interruptCalled = true;
          const headers = new Headers(init.headers);
          interruptContentType = headers.get("content-type") ?? "";
          interruptBody = typeof init.body === "string" ? init.body : "";
          return new Response("{}", { status: 200 });
        }
        await new Promise((r) => setTimeout(r, 120));
        return makeLlmToolResponse({ prompt: "1girl, solo, smile" });
      },
      execGraphImpl: async (_url, _graph, opts) => {
        opts.onSubmitted?.("p2");
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 600);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          }, { once: true });
        });
        return PNG_BYTES;
      },
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 700, `shared deadline should abort around 450ms, got ${elapsed}ms`);
    assert.equal(interruptCalled, true);
    assert.equal(interruptContentType, "application/json");
    assert.equal(interruptBody, "{}");
    assert.equal(delivered, false);
    assert.equal(res.status, "skipped");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 遇 GPU 锁忙立即 ComfyBusy 跳过且不排队", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-busy-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    let releaseLock!: () => void;
    const lockHeld = runExclusive(() => new Promise<void>((r) => { releaseLock = r; }));
    let delivered = false;
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-busy",
      prompt: "test busy",
      signal: new AbortController().signal,
      deps: {
        prompts,
        mediaRoot: tmp,
        sandboxRoot: join(tmp, "sandbox"),
        comfyUrl: "http://127.0.0.1:8188",
      },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => {
        delivered = true;
      },
      fetchImpl: async () => makeLlmToolResponse({ prompt: "1girl, solo, smile" }),
      execGraphImpl: async () => PNG_BYTES,
    });
    releaseLock();
    await lockHeld;
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "busy");
    assert.equal(delivered, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath LLM 500 静默失败不抛出", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-err-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-err",
      prompt: "test err",
      signal: new AbortController().signal,
      deps: {
        prompts,
        mediaRoot: tmp,
        sandboxRoot: join(tmp, "sandbox"),
        comfyUrl: "http://127.0.0.1:8188",
      },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => undefined,
      fetchImpl: async () => new Response("boom", { status: 500 }),
      execGraphImpl: async () => PNG_BYTES,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.delivered.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("dispatch_draw 聊图模式受理回 draw_dispatch_chat_accepted 且结算显式传 none", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-dispatch-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const { coordinator, settles, enqueued, done } = makeFakeCoordinator();
    const settledEvents: Array<{ status: string; failure?: string; detail?: string }> = [];
    let resolveSettled!: () => void;
    const settledDone = new Promise<void>((r) => { resolveSettled = r; });
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      onDrawJobSettled: (event) => {
        settledEvents.push(event);
        resolveSettled();
      },
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      comfyUrl: "http://127.0.0.1:1", // 不可达，后台必失败，仍应 settle(..., "none")
      localDrawLlmUrl: "http://127.0.0.1:1",
      chatDrawEnabledOf: () => true,
      chatKeyOf: () => "qq:group:100",
      chatDrawTimeoutMs: 50,
      asyncJobCoordinator: coordinator,
      deliverOutbound: async () => undefined,
    });
    assert.ok(tool);
    const out = await tool.execute(
      { prompt: "画一只猫" },
      {
        conversationId: 1 as ConversationId,
        snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
      } as never,
      {} as never,
    );
    const text = (out.output[0] as { text: string }).text;
    assert.ok(text.includes("静默受理"));
    await done;
    await settledDone;
    assert.equal(settles.length, 1);
    assert.equal(settles[0]?.mode, "none");
    // 协调器作业硬超时 = 聊图截止 + outbox 排队余量（不再是 +5s）
    assert.deepEqual(enqueued, [{ timeoutMs: 50 + CHAT_DRAW_OUTBOX_GRACE_MS }]);
    assert.equal(settledEvents.length, 1);
    assert.equal(settledEvents[0]!.status, "failed");
    assert.match(settledEvents[0]!.detail ?? "", /^.*, plan=\d+ms, total=\d+ms$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("dispatch_draw 私聊聊图模式同步等待出图结算完毕后再返回（避免本地主模型与画图抢卡）", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-private-sync-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const { coordinator, settles } = makeFakeCoordinator();
    const settledEvents: Array<{ status: string }> = [];
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      onDrawJobSettled: (event) => {
        settledEvents.push({ status: event.status });
      },
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      comfyUrl: "http://127.0.0.1:1",
      localDrawLlmUrl: "http://127.0.0.1:1",
      chatDrawEnabledOf: () => true,
      chatKeyOf: () => "qq:private:999",
      chatDrawTimeoutMs: 50,
      asyncJobCoordinator: coordinator,
      deliverOutbound: async () => undefined,
    });
    assert.ok(tool);
    const out = await tool.execute(
      { prompt: "画一只猫" },
      {
        conversationId: 2 as ConversationId,
        snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
      } as never,
      {} as never,
    );
    const text = (out.output[0] as { text: string }).text;
    assert.ok(text.includes("静默受理"));
    // 无需 await done：私聊同步模式下，tool.execute 返回瞬间即已完成 settle 与观察回调
    assert.equal(settles.length, 1);
    assert.equal(settles[0]?.mode, "none");
    assert.equal(settledEvents.length, 1);
    assert.equal(settledEvents[0]!.status, "failed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("dispatch_draw 聊图模式下显式 mode=gif 不进极速文生图分支，回落标准通道校验", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-fallthrough-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const { coordinator } = makeFakeCoordinator();
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      comfyUrl: "http://127.0.0.1:8188",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      chatDrawEnabledOf: () => true,
      chatKeyOf: () => "qq:group:100",
      asyncJobCoordinator: coordinator,
      deliverOutbound: async () => undefined,
    });
    assert.ok(tool);
    await assert.rejects(
      tool.execute(
        { prompt: "做个动图", mode: "gif" },
        {
          conversationId: 1 as ConversationId,
          snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
        } as never,
        {} as never,
      ),
      /gif/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("好友白名单私聊未开启 /chat-draw 或带非本地 mode 时，dispatch_draw 硬拒绝防白嫖常规画师", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-friend-gate-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const { coordinator } = makeFakeCoordinator();
    const manifest = loadManifest();
    const tool = createDispatchDrawTool(manifest, {
      prompts,
      mediaRoot: tmp,
      sandboxRoot: join(tmp, "sandbox"),
      master: "99999",
      comfyUrl: "http://127.0.0.1:8188",
      localDrawLlmUrl: "http://127.0.0.1:8895",
      chatDrawEnabledOf: () => false,
      chatKeyOf: () => "qq:private:22222",
      asyncJobCoordinator: coordinator,
      deliverOutbound: async () => undefined,
    });
    assert.ok(tool);
    await assert.rejects(
      tool.execute(
        { prompt: "帮我画张图" },
        {
          conversationId: 1 as ConversationId,
          snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [{ id: "r1" }] } } : undefined),
        } as never,
        {} as never,
      ),
      /仅在开启 \/chat-draw/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 落盘后 deliverOutbound 跨过 10s 线仍 delivered，且不被误判 timeout", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-slowdeliver-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-slow",
      prompt: "慢出站",
      signal: new AbortController().signal,
      timeoutMs: 1500,
      deps: { prompts, mediaRoot: tmp, sandboxRoot: join(tmp, "sandbox"), comfyUrl: "http://127.0.0.1:8188" },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => {
        await new Promise((r) => setTimeout(r, 1700)); // outbox 配速排队跨过截止线
      },
      fetchImpl: async () => makeLlmToolResponse({ prompt: "1girl, solo, waving", character: "deepseek" }),
      execGraphImpl: async (_url, _graph, opts) => {
        opts.onSubmitted?.("p1");
        return PNG_BYTES;
      },
    });
    assert.equal(res.status, "delivered");
    assert.equal(res.reason, undefined);
    assert.equal(res.planMs !== undefined && res.comfyMs !== undefined, true);
    assert.ok(res.durationMs >= 1700);
    assert.ok(formatChatDrawDetail(res).match(/^plan=\d+ms, comfy=\d+ms, total=\d+ms$/));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 落盘后 deliverOutbound 抛错按 failed 带真实原因（deliver_failed），不归因 timeout", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-delfail-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-delfail",
      prompt: "出站炸",
      signal: new AbortController().signal,
      timeoutMs: 1500,
      deps: { prompts, mediaRoot: tmp, sandboxRoot: join(tmp, "sandbox"), comfyUrl: "http://127.0.0.1:8188" },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => {
        await new Promise((r) => setTimeout(r, 1700));
        throw new Error("outbox_full");
      },
      fetchImpl: async () => makeLlmToolResponse({ prompt: "1girl, solo, waving", character: "deepseek" }),
      execGraphImpl: async () => PNG_BYTES,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "deliver_failed: outbox_full");
    assert.equal(res.outcome.status, "failed");
    assert.match(formatChatDrawDetail(res), /^deliver_failed: outbox_full, plan=\d+ms, comfy=\d+ms, total=\d+ms$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runChatDrawFastPath 超时跳过时回传 reason=timeout 与 plan 阶段耗时", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "yugang-cd-planto-"));
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const res = await runChatDrawFastPath({
      conversationId: "1",
      deliverConversationId: 1 as ConversationId,
      chatKey: "qq:group:100",
      jobId: "job-planto",
      prompt: "规划超时",
      signal: new AbortController().signal,
      timeoutMs: 400,
      deps: { prompts, mediaRoot: tmp, sandboxRoot: join(tmp, "sandbox"), comfyUrl: "http://127.0.0.1:8188" },
      localDrawLlmUrl: "http://127.0.0.1:8895",
      deliverOutbound: async () => undefined,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      execGraphImpl: async () => {
        throw new Error("should not reach comfy");
      },
    });
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "timeout");
    assert.equal(res.comfyMs, undefined);
    const detail = formatChatDrawDetail(res);
    assert.match(detail, /^timeout, plan=\d+ms, total=\d+ms$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
