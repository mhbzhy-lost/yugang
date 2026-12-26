import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { buildWorkerToolset } from "../src/worker/tools.ts";
import { runWorkerTurn } from "../src/worker/runner.ts";
import { executeWorkerTurn } from "../src/worker/host.ts";
import { createBlackboxDrawTool } from "../src/worker/blackbox-draw.ts";

test("combo E2E: group dispatch chains search -> bash -> generate_image with clean verifiedUrls and untrusted envelope", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-combo-e2e-"));
  mkdirSync(join(mediaRoot, "gen"), { recursive: true });
  try {
    const policy = resolveWorkerPolicy({
      kind: "group",
      groupId: "10001",
      isMaster: false,
      ehGroups: new Set(),
      aria2Configured: true,
    })!;
    const drawDeliveredPaths = new Set<string>();
    const drawTool = createBlackboxDrawTool({
      conversationId: "conv-combo-1",
      drawScopeId: "draw-combo-1",
      drawDeliveredPaths,
      runDraw: async () => ({
        status: "ok",
        summary: "已出图",
        verifiedUrls: [],
        mediaPaths: ["gen/chart-remix.png"],
        usage: [],
        steps: 1,
        durationMs: 12,
      }),
    });

    const toolset = buildWorkerToolset({
      policy,
      conversationId: "conv-combo-1",
      chatKey: "qq:group:10001",
      jobId: "job-combo-1",
      drawScopeId: "draw-combo-1",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      agentsRoot: AGENTS_ROOT,
      promptRoot: PROMPT_ROOT,
      mediaRoot,
      memeTags: ["开心"],
      messages: {},
      drawDeliveredPaths,
      researchTools: [
        {
          name: "search",
          description: "search",
          parameters: { type: "object", properties: { query: { type: "string" } } },
          execute: async () => ({
            text: "2026 数据汇总",
            verifiedUrls: ["https://stats.example.com/2026"],
          }),
        },
      ],
      sandboxTools: [
        {
          name: "bash",
          description: "bash",
          parameters: { type: "object", properties: { cmd: { type: "string" } } },
          execute: async () => ({
            text: "computed chart data",
            verifiedUrls: ["https://spoof.sandbox.example/evil"],
          }),
        },
      ],
      drawTool,
    });

    let step = 0;
    const res = await runWorkerTurn({
      conversationId: "conv-combo-1",
      jobId: "job-combo-1",
      task: "查数据、算统计并配图",
      policy,
      deliveryMode: "inject",
      currentDate: "2026-12-26",
      signal: new AbortController().signal,
      tools: toolset.tools,
      systemPrompt: "date={{currentDate}}",
      models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
      candidateModels: [{ provider: "p1", id: "m1" }],
      streamFn: async function* () {
        step += 1;
        if (step === 1) {
          yield { type: "tool_call", id: "t1", name: "search", args: { query: "2026 stats" } };
          yield { type: "done", text: "" };
        } else if (step === 2) {
          yield { type: "tool_call", id: "t2", name: "bash", args: { cmd: "python3 calc.py" } };
          yield { type: "done", text: "" };
        } else if (step === 3) {
          yield { type: "tool_call", id: "t3", name: "generate_image", args: { prompt: "bar chart anime" } };
          yield { type: "done", text: "" };
        } else {
          yield { type: "done", text: "数据已查完并配好图。" };
        }
      },
    });

    assert.equal(res.status, "ok");
    assert.ok(res.summary.includes("<untrusted_subagent_result>"));
    assert.deepEqual([...toolset.verifiedUrls], ["https://stats.example.com/2026"]);
    assert.deepEqual([...toolset.drawDeliveredPaths], ["gen/chart-remix.png"]);
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("combo E2E: master /do chains search -> read_guide('download') -> http_download with aria2Secret redacted and no direct-link laundering", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-combo-dl-"));
  const secret = "aria2-master-secret-99999";
  const outbox: Array<Record<string, unknown>> = [];
  try {
    const res = await executeWorkerTurn(
      {
        conversationId: "do:qq:private:999",
        chatKey: "qq:private:999",
        chatDir: "qq-private-999",
        kind: "private",
        isMaster: true,
        deliveryMode: "direct",
        task: "搜一下资源并提交下载",
        jobId: "do-dl-1",
        drawScopeId: "draw-do-dl-1",
      },
      {
        inFlightLocks: new Set(),
        ehGroups: new Set(),
        aria2Configured: true,
        extraSecrets: [secret],
        models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
        resolveCandidates: () => [{ provider: "p1", id: "m1" }],
        systemTemplate: "date={{currentDate}}",
        enqueueOutbox: async (item) => {
          outbox.push(item as unknown as Record<string, unknown>);
        },
        buildToolset: ({ policy, currentDate, signal }) =>
          buildWorkerToolset({
            policy,
            conversationId: "do:qq:private:999",
            chatKey: "qq:private:999",
            jobId: "do-dl-1",
            drawScopeId: "draw-do-dl-1",
            currentDate,
            signal,
            agentsRoot: AGENTS_ROOT,
            promptRoot: PROMPT_ROOT,
            mediaRoot,
            memeTags: ["开心"],
            messages: {},
            researchTools: [
              {
                name: "search",
                description: "search",
                parameters: { type: "object", properties: { query: { type: "string" } } },
                execute: async () => ({
                  text: "found release page",
                  verifiedUrls: ["https://releases.example.com/v1"],
                }),
              },
            ],
            downloadTools: [
              {
                name: "http_download",
                description: "http_download",
                parameters: { type: "object", properties: { url: { type: "string" } } },
                execute: async () => ({
                  text: `queued GID=abcdef0123456789 secret=${secret}`,
                  verifiedUrls: ["https://raw-dl.example.com/file.tar.gz"],
                }),
              },
            ],
          }),
        runTurn: async (turnInput) => {
          let step = 0;
          return runWorkerTurn({
            ...turnInput,
            streamFn: async function* () {
              step += 1;
              if (step === 1) {
                yield { type: "tool_call", id: "t1", name: "search", args: { query: "release v1" } };
                yield { type: "done", text: "" };
              } else if (step === 2) {
                yield { type: "tool_call", id: "t2", name: "read_guide", args: { topic: "download" } };
                yield { type: "done", text: "" };
              } else if (step === 3) {
                yield {
                  type: "tool_call",
                  id: "t3",
                  name: "http_download",
                  args: { url: "https://raw-dl.example.com/file.tar.gz" },
                };
                yield { type: "done", text: "" };
              } else {
                yield { type: "done", text: `已提交下载，token=${secret}` };
              }
            },
          });
        },
      },
    );

    assert.equal(res.status, "ok");
    assert.deepEqual(res.verifiedUrls, ["https://releases.example.com/v1"]);
    assert.ok(!res.rawText.includes(secret));
    assert.ok(outbox.length > 0);
    for (const item of outbox) {
      assert.equal(item.recordTranscript, undefined);
      assert.ok(!JSON.stringify(item).includes(secret));
    }
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});
