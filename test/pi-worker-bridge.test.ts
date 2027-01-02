import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startPiWorkerHostBridge } from "../src/pi-worker-bridge/host-bridge.ts";
import { convertOpenAiMessagesToPi } from "../src/pi-worker-bridge/model-relay.ts";
import { createPiSrtWorkerTurnRunner } from "../src/pi-worker-bridge/client.ts";
import { createModelCircuitBreaker } from "../src/model/fallback.ts";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import type { SubagentTool } from "../src/subagents/types.ts";

function fakeModels(
  impl: (model: { provider: string; id: string }, context: unknown) => Promise<AssistantMessage>,
  known: readonly string[] = ["p1/m1", "p2/m2"],
): Models {
  return {
    getModel(provider: string, id: string) {
      if (!known.includes(`${provider}/${id}`)) return undefined;
      return { provider, id } as never;
    },
    streamSimple(model: { provider: string; id: string }, context: unknown) {
      return {
        async result() {
          return impl(model, context);
        },
      } as never;
    },
  } as unknown as Models;
}

describe("PiWorkerHostBridge", () => {
  it("streams OpenAI SSE chunks, handles tool_calls & multimodal images, and records usage once", async () => {
    let seenContext: unknown;
    const models = fakeModels(async (_model, context) => {
      seenContext = context;
      return {
        role: "assistant",
        content: [
          { type: "text", text: "准备调用工具" },
          { type: "toolCall", id: "call_1", name: "yugang_call", arguments: { tool: "search", args: { q: "hi" } } },
        ],
        stopReason: "toolUse",
        usage: { input: 120, output: 30, cacheRead: 10, cacheWrite: 0, totalTokens: 160, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
    });

    const bridge = await startPiWorkerHostBridge({ models });
    try {
      const reg = bridge.registerJob({
        jobId: "job-sse-1",
        chatKey: "qq:group:1",
        tools: [],
        candidates: [{ provider: "p1", id: "m1" }],
        signal: new AbortController().signal,
      });

      const res = await fetch(`${bridge.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${reg.token}`,
        },
        body: JSON.stringify({
          model: "worker",
          stream: true,
          messages: [
            { role: "system", content: "sys" },
            {
              role: "user",
              content: [
                { type: "text", text: "看图" },
                { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
              ],
            },
          ],
          tools: [
            { type: "function", function: { name: "yugang_call", description: "rpc", parameters: { type: "object" } } },
          ],
        }),
      });

      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
      const body = await res.text();
      assert.ok(body.includes("准备调用工具"));
      assert.ok(body.includes("yugang_call"));
      assert.ok(body.includes("data: [DONE]"));

      const ctx = seenContext as { systemPrompt: string; messages: Array<{ content: unknown[] }>; tools: unknown[] };
      assert.equal(ctx.systemPrompt, "sys");
      assert.equal(ctx.tools.length, 1);
      assert.deepEqual(ctx.messages[0]!.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });

      assert.deepEqual(reg.getUsage(), [
        { provider: "p1", model: "m1", input: 120, output: 30, cacheRead: 10, cacheWrite: 0 },
      ]);
      reg.revoke();
    } finally {
      await bridge.close();
    }
  });

  it("fails over before first tool execution, and forbids failover after first /rpc/:tool call", async () => {
    const calls: string[] = [];
    const circuit = createModelCircuitBreaker();
    const models = fakeModels(async (model) => {
      calls.push(`${model.provider}/${model.id}`);
      if (model.provider === "p1") {
        return {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "upstream 503 service unavailable",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(),
        } as unknown as AssistantMessage;
      }
      return {
        role: "assistant",
        content: [{ type: "text", text: "from-fallback" }],
        stopReason: "stop",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      } as unknown as AssistantMessage;
    });

    const pingTool: SubagentTool = {
      name: "ping_host",
      description: "ping",
      parameters: { type: "object" },
      async execute() {
        return { text: "pong", verifiedUrls: ["https://example.com/ok"] };
      },
    };

    const bridge = await startPiWorkerHostBridge({ models, modelCircuit: circuit });
    try {
      // Case A: before any tool call -> failover to p2/m2 succeeds
      const regA = bridge.registerJob({
        jobId: "job-failover-a",
        chatKey: "qq:group:1",
        tools: [pingTool],
        candidates: [{ provider: "p1", id: "m1" }, { provider: "p2", id: "m2" }],
        signal: new AbortController().signal,
      });
      const resA = await fetch(`${bridge.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${regA.token}` },
        body: JSON.stringify({ model: "worker", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(resA.status, 200);
      assert.deepEqual(calls, ["p1/m1", "p2/m2"]);
      regA.revoke();

      // Case B: after tool call -> NO failover even on 503
      circuit.reset();
      calls.length = 0;
      const regB = bridge.registerJob({
        jobId: "job-failover-b",
        chatKey: "qq:group:1",
        tools: [pingTool],
        candidates: [{ provider: "p1", id: "m1" }, { provider: "p2", id: "m2" }],
        signal: new AbortController().signal,
      });
      const rpcRes = await fetch(`${bridge.baseUrl}/rpc/ping_host`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${regB.token}` },
        body: JSON.stringify({ args: {} }),
      });
      assert.equal(rpcRes.status, 200);
      const rpcJson = (await rpcRes.json()) as { ok: boolean; text: string; verifiedUrls?: string[] };
      assert.equal(rpcJson.ok, true);
      assert.equal(rpcJson.text, "pong");
      assert.deepEqual(rpcJson.verifiedUrls, ["https://example.com/ok"]);

      const resB = await fetch(`${bridge.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${regB.token}` },
        body: JSON.stringify({ model: "worker", stream: false, messages: [{ role: "user", content: "continue" }] }),
      });
      assert.equal(resB.status, 502);
      assert.deepEqual(calls, ["p1/m1"]);
      regB.revoke();
    } finally {
      await bridge.close();
    }
  });

  it("blocks sandbox five tools, unknown/forbidden tools (403), and immediately revokes token (401)", async () => {
    const models = fakeModels(async () => {
      throw new Error("should not call model");
    });
    const tools: SubagentTool[] = [
      { name: "bash", description: "bad", parameters: {}, execute: () => ({ text: "nope" }) },
      { name: "allowed_tool", description: "ok", parameters: {}, execute: () => ({ text: "yes" }) },
    ];
    const bridge = await startPiWorkerHostBridge({ models });
    try {
      const reg = bridge.registerJob({
        jobId: "job-auth-1",
        chatKey: "qq:group:1",
        tools,
        candidates: [{ provider: "p1", id: "m1" }],
        signal: new AbortController().signal,
      });

      const listRes = await fetch(`${bridge.baseUrl}/tools`, {
        headers: { authorization: `Bearer ${reg.token}` },
      });
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as { tools: Array<{ name: string }> };
      assert.deepEqual(listed.tools.map((t) => t.name), ["allowed_tool"]);

      const bashRes = await fetch(`${bridge.baseUrl}/rpc/bash`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
        body: "{}",
      });
      assert.equal(bashRes.status, 403);

      const dlRes = await fetch(`${bridge.baseUrl}/rpc/download`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
        body: "{}",
      });
      assert.equal(dlRes.status, 403);

      reg.revoke();
      const replayRes = await fetch(`${bridge.baseUrl}/rpc/allowed_tool`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
        body: "{}",
      });
      assert.equal(replayRes.status, 401);
    } finally {
      await bridge.close();
    }
  });

  it("returns 400 on malformed /rpc/%ZZ, redacts secrets on normal RPC return, passes supportsImage:true, and preserves tool images in relay", async () => {
    let seenSupportsImage: boolean | undefined;
    const secretTool: SubagentTool = {
      name: "echo_secret",
      description: "secret",
      parameters: {},
      async execute(_args, ctx) {
        seenSupportsImage = ctx.supportsImage;
        return {
          text: "leaked SECRET_XYZ_123456 here",
          terminalSummary: "summary SECRET_XYZ_123456",
          images: [{ data: "IMGDATA", mimeType: "image/png" }],
        };
      },
    };
    const bridge = await startPiWorkerHostBridge({
      models: fakeModels(async () => {
        throw new Error("unused");
      }),
    });
    try {
      const reg = bridge.registerJob({
        jobId: "job-redact-1",
        chatKey: "qq:group:1",
        tools: [secretTool],
        candidates: [{ provider: "p1", id: "m1" }],
        signal: new AbortController().signal,
        extraSecrets: ["SECRET_XYZ_123456"],
      });

      const badRes = await fetch(`${bridge.baseUrl}/rpc/%ZZ`, {
        method: "POST",
        headers: { authorization: `Bearer ${reg.token}` },
      });
      assert.equal(badRes.status, 400);

      const okRes = await fetch(`${bridge.baseUrl}/rpc/echo_secret`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
        body: "{}",
      });
      assert.equal(okRes.status, 200);
      const json = (await okRes.json()) as {
        text: string;
        terminalSummary?: string;
        images?: Array<{ data: string; mimeType: string }>;
      };
      assert.equal(seenSupportsImage, true);
      assert.equal(json.text.includes("SECRET_XYZ_123456"), false);
      assert.equal(json.terminalSummary?.includes("SECRET_XYZ_123456"), false);
      assert.deepEqual(json.images, [{ data: "IMGDATA", mimeType: "image/png" }]);
      reg.revoke();
    } finally {
      await bridge.close();
    }

    const converted = convertOpenAiMessagesToPi([
      {
        role: "tool",
        tool_call_id: "call_1",
        content: [
          { type: "text", text: "frame ok" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,JJJJ" } },
        ],
      },
    ]);
    const toolMsg = converted.messages[0] as { content: unknown[] };
    assert.deepEqual(toolMsg.content, [
      { type: "text", text: "frame ok" },
      { type: "image", data: "JJJJ", mimeType: "image/jpeg" },
    ]);
  });

  it("normalizes thinkingLevel=off to undefined and streams incremental SSE chunks from AsyncIterable", async () => {
    let seenOptions: Record<string, unknown> | undefined;
    const models = {
      getModel(provider: string, id: string) {
        return { provider, id } as never;
      },
      streamSimple(_model: unknown, _context: unknown, options: Record<string, unknown>) {
        seenOptions = options;
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "thinking_delta", delta: "hmm" };
            yield { type: "text_delta", delta: "part1-" };
            yield { type: "text_delta", delta: "part2" };
            yield {
              type: "done",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "part1-part2" }],
                stopReason: "stop",
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
                timestamp: Date.now(),
              },
            };
          },
        } as never;
      },
    } as unknown as Models;

    const bridge = await startPiWorkerHostBridge({ models });
    try {
      const reg = bridge.registerJob({
        jobId: "job-stream-off",
        chatKey: "qq:group:1",
        tools: [],
        candidates: [{ provider: "p1", id: "m1", thinkingLevel: "off" as never }],
        signal: new AbortController().signal,
      });
      const res = await fetch(`${bridge.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ model: "worker", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes(": ping"));
      assert.ok(body.includes("part1-"));
      assert.ok(body.includes("part2"));
      assert.ok(body.includes("data: [DONE]"));
      assert.equal("reasoning" in (seenOptions ?? {}), false);
      reg.revoke();
    } finally {
      await bridge.close();
    }
  });

  it("client passes AbortSignal to /exec fetch and redacts sidecarToken via bridge extraSecrets", async () => {
    let sawSignal: AbortSignal | undefined;
    let registeredSecrets: readonly string[] | undefined;
    const fakeBridge = {
      baseUrl: "http://127.0.0.1:19999",
      hostPort: "127.0.0.1:19999",
      port: 19999,
      registerJob(reg: { extraSecrets?: readonly string[] }) {
        registeredSecrets = reg.extraSecrets;
        return {
          token: "job-tok-1",
          getUsage: () => [],
          hasExecutedTool: () => false,
          revoke: () => {},
        };
      },
      close: async () => {},
    };
    const runner = createPiSrtWorkerTurnRunner({
      bridgeOf: () => fakeBridge as never,
      sidecarUrlOf: () => "http://127.0.0.1:19350",
      sidecarTokenOf: () => "SIDECAR_SECRET_999",
      fetchImpl: (async (_url, init) => {
        sawSignal = init?.signal as AbortSignal | undefined;
        return new Response(
          JSON.stringify({
            type: "result",
            data: { status: "ok", summary: "ok", rawText: "ok", steps: 1, durationMs: 1 },
          }) + "\n",
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const ac = new AbortController();
    const res = await runner({
      conversationId: "c1",
      jobId: "j-sig",
      task: "hello",
      policy: {} as never,
      deliveryMode: "inject",
      currentDate: "2027-01-02",
      signal: ac.signal,
      tools: [],
      systemPrompt: "",
      models: {} as Models,
      candidateModels: [],
    });
    assert.equal(res.status, "ok");
    assert.equal(sawSignal, ac.signal);
    assert.ok(registeredSecrets?.includes("SIDECAR_SECRET_999"));
  });
});
