import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PROMPT_ROOT} from "../src/paths.ts";
import {loadPrompts} from "../src/prompt/index.ts";
import {runExclusive} from "../src/tools/draw/engine.ts";
import {resolveOutboundTarget} from "../src/egress/policy.ts";
import {runChatDrawFastPath} from "../src/subagents/draw/chat-fast-path.ts";

import type {OutboundPayload} from "../src/tools/say-shared.ts";
import type {ConversationId} from "@earendil-works/pi-durable";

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
    assert.ok(res.durationMs >= (res.planMs ?? 0) + (res.comfyMs ?? 0) - 1, "total 覆盖 plan + comfy 阶段");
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
    assert.ok(res.planMs !== undefined && res.comfyMs !== undefined, "失败结算同样带阶段耗时");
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
    assert.ok(res.planMs !== undefined && res.planMs > 0 && res.durationMs >= res.planMs, "超时跳过仍回传 plan 阶段与总耗时");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
