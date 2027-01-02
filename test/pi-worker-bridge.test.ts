import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startPiWorkerHostBridge } from "../src/pi-worker-bridge/host-bridge.ts";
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
});
