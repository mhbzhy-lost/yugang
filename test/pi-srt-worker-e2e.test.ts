import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeWorkerTurn } from "../src/worker/host.ts";
import { startPiWorkerHostBridge } from "../src/pi-worker-bridge/host-bridge.ts";
import { startPiWorkerSidecarServer } from "../src/pi-worker-bridge/sidecar-server.ts";
import { createPiSrtWorkerTurnRunner } from "../src/pi-worker-bridge/client.ts";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import type { SubagentTool, SubagentUsageEntry } from "../src/subagents/types.ts";

function writeExecScript(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

describe("pi-srt worker end-to-end security roundtrip", () => {
  it("runs host -> bridge -> sidecar -> stubbed srt/pi with single-counted usage, 403/401 enforcement, and secret redaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-e2e-ok-"));
    const capturedTokenPath = join(dir, "captured-token.txt");
    const usageReported: SubagentUsageEntry[] = [];
    const deliveredFiles: string[] = [];

    const models = {
      getModel(provider: string, id: string) {
        return { provider, id } as never;
      },
      streamSimple() {
        return {
          async result(): Promise<AssistantMessage> {
            return {
              role: "assistant",
              content: [{ type: "text", text: "SSE_RELAY_OK" }],
              stopReason: "stop",
              usage: {
                input: 42,
                output: 18,
                cacheRead: 5,
                cacheWrite: 0,
                totalTokens: 65,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            } as unknown as AssistantMessage;
          },
        } as never;
      },
    } as unknown as Models;

    const srtStub = writeExecScript(
      dir,
      "srt-e2e",
      `
const fs = require("node:fs");
(async () => {
  const cfg = JSON.parse(fs.readFileSync(process.env.YUGANG_BRIDGE_CONFIG_FILE, "utf8"));
  fs.writeFileSync(${JSON.stringify(capturedTokenPath)}, cfg.bridgeToken, "utf8");
  const auth = { authorization: "Bearer " + cfg.bridgeToken, "content-type": "application/json" };

  // 1. Model SSE relay
  const llmRes = await fetch(cfg.bridgeUrl + "/v1/chat/completions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ model: "worker", stream: true, messages: [{ role: "user", content: "ping" }] }),
  });
  const sse = await llmRes.text();
  if (llmRes.status !== 200 || !sse.includes("SSE_RELAY_OK")) {
    throw new Error("llm relay failed: " + llmRes.status);
  }

  // 2. Allowed send_file RPC
  const sfRes = await fetch(cfg.bridgeUrl + "/rpc/send_file", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ args: { path: "out.txt" } }),
  });
  const sfJson = await sfRes.json();
  if (sfRes.status !== 200 || !sfJson.ok) {
    throw new Error("send_file failed: " + JSON.stringify(sfJson));
  }

  // 3. Forbidden download RPC (non-master)
  const dlRes = await fetch(cfg.bridgeUrl + "/rpc/download", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ args: { url: "https://example.com/a.zip" } }),
  });
  if (dlRes.status !== 403) {
    throw new Error("expected 403 for download, got " + dlRes.status);
  }

  // Attempt to leak bridgeToken in final answer -> host must redact it!
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "done file=out.txt leak=" + cfg.bridgeToken }],
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
})().catch((e) => { console.error(e); process.exit(1); });
`,
    );

    const bridge = await startPiWorkerHostBridge({ host: "127.0.0.1", port: 0, models });
    const sidecar = await startPiWorkerSidecarServer({
      host: "127.0.0.1",
      port: 0,
      token: "sidecar-secret",
      sandboxesRoot: join(dir, "sb"),
      skillsRoot: dir,
      srtBin: srtStub,
      heartbeatIntervalMs: 100,
    });
    const inFlightLocks = new Set<string>();
    const runTurn = createPiSrtWorkerTurnRunner({
      bridgeOf: () => bridge,
      sidecarUrlOf: () => sidecar.baseUrl,
      sidecarTokenOf: () => "sidecar-secret",
    });

    try {
      const sendFileTool: SubagentTool = {
        name: "send_file",
        description: "send file",
        parameters: { type: "object" },
        async execute(args) {
          deliveredFiles.push(String(args.path));
          return { text: "sent" };
        },
      };

      const outcome = await executeWorkerTurn(
        {
          conversationId: "conv-e2e",
          chatKey: "qq:group:888",
          chatDir: "qq_group_888",
          kind: "group",
          groupId: "888",
          isMaster: false,
          deliveryMode: "inject",
          task: "generate report",
          jobId: "e2e-job-1",
          drawScopeId: "draw-e2e-1",
        },
        {
          inFlightLocks,
          ehGroups: new Set(),
          aria2Configured: false,
          models,
          resolveCandidates: () => [{ provider: "p1", id: "m1" }],
          systemTemplate: "",
          runTurn,
          onUsage: (entry) => usageReported.push(entry),
          buildToolset: ({ deliveredFilePaths }) => {
            deliveredFilePaths.add("out.txt");
            return {
              tools: [sendFileTool],
              verifiedUrls: new Set(),
              mediaPaths: new Set(),
              filePaths: new Set(["out.txt"]),
              drawDeliveredPaths: new Set(),
              ehFiles: [],
              ehPasswords: {},
            };
          },
        },
      );

      assert.equal(outcome.status, "ok");
      assert.deepEqual(deliveredFiles, ["out.txt"]);
      assert.deepEqual(outcome.deliveredFilePaths, ["out.txt"]);
      assert.equal(inFlightLocks.size, 0);

      // Token must be redacted from summary & rawText
      const usedToken = readFileSync(capturedTokenPath, "utf8").trim();
      assert.ok(usedToken.length >= 32);
      assert.equal(outcome.summary.includes(usedToken), false);
      assert.equal(outcome.rawText.includes(usedToken), false);

      // Single-counted usage
      assert.equal(usageReported.length, 1);
      assert.equal(outcome.usage.length, 1);
      assert.equal(usageReported[0]!.input, 42);
      assert.equal(usageReported[0]!.output, 18);

      // Post-turn token replay must return 401
      const replayRes = await fetch(`${bridge.baseUrl}/rpc/send_file`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${usedToken}` },
        body: JSON.stringify({ args: { path: "out.txt" } }),
      });
      assert.equal(replayRes.status, 401);
    } finally {
      await sidecar.close();
      await bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels sidecar process group on host AbortSignal, releases lock, and revokes token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-e2e-cancel-"));
    const pidFile = join(dir, "cancel.pid");
    const tokenFile = join(dir, "cancel.tok");

    const srtStub = writeExecScript(
      dir,
      "srt-hang",
      `
const fs = require("node:fs");
const cfg = JSON.parse(fs.readFileSync(process.env.YUGANG_BRIDGE_CONFIG_FILE, "utf8"));
fs.writeFileSync(${JSON.stringify(tokenFile)}, cfg.bridgeToken, "utf8");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
    );

    const models = { getModel: () => undefined, streamSimple: () => { throw new Error("unused"); } } as unknown as Models;
    const bridge = await startPiWorkerHostBridge({ host: "127.0.0.1", port: 0, models });
    const sidecar = await startPiWorkerSidecarServer({
      host: "127.0.0.1",
      port: 0,
      token: "cancel-secret",
      sandboxesRoot: join(dir, "sb"),
      skillsRoot: dir,
      srtBin: srtStub,
      heartbeatIntervalMs: 50,
    });
    const inFlightLocks = new Set<string>();
    const runTurn = createPiSrtWorkerTurnRunner({
      bridgeOf: () => bridge,
      sidecarUrlOf: () => sidecar.baseUrl,
      sidecarTokenOf: () => "cancel-secret",
    });

    try {
      const controller = new AbortController();
      const promise = executeWorkerTurn(
        {
          conversationId: "conv-cancel",
          chatKey: "qq:group:999",
          chatDir: "qq_group_999",
          kind: "group",
          groupId: "999",
          isMaster: false,
          deliveryMode: "inject",
          task: "hang",
          jobId: "e2e-cancel-1",
          drawScopeId: "draw-c-1",
          signal: controller.signal,
        },
        {
          inFlightLocks,
          ehGroups: new Set(),
          aria2Configured: false,
          models,
          resolveCandidates: () => [],
          systemTemplate: "",
          runTurn,
        },
      );

      const deadline = Date.now() + 2000;
      while ((!existsSync(pidFile) || !existsSync(tokenFile)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(pidFile), true);
      controller.abort("user_cancel");

      const outcome = await promise;
      assert.equal(outcome.status, "aborted");
      assert.equal(inFlightLocks.size, 0);

      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      const killDeadline = Date.now() + 2000;
      let alive = true;
      while (alive && Date.now() < killDeadline) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 20));
        } catch {
          alive = false;
        }
      }
      assert.equal(alive, false);

      const tok = readFileSync(tokenFile, "utf8").trim();
      const replayRes = await fetch(`${bridge.baseUrl}/tools`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(replayRes.status, 401);
    } finally {
      await sidecar.close();
      await bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
