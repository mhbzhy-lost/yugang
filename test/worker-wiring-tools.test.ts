import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createProductionWorkerToolset } from "../src/app/worker-wiring-tools.ts";
import type { ExecuteWorkerTurnInput } from "../src/worker/types.ts";

function makeInput(over: Partial<ExecuteWorkerTurnInput> = {}): ExecuteWorkerTurnInput {
  return {
    conversationId: "conv-prod-1",
    chatKey: "qq:group:10001",
    chatDir: "qq_group_10001",
    kind: "group",
    groupId: "10001",
    senderId: "999",
    isMaster: true,
    deliveryMode: "inject",
    task: "测试生产装配",
    jobId: "job-prod-1",
    drawScopeId: "draw-prod-1",
    ...over,
  };
}

test("createProductionWorkerToolset mounts full real toolset for master group when all services configured", () => {
  const policy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: true,
    ehGroups: new Set(["10001"]),
    aria2Configured: true,
    drawEnabled: true,
    remindAvailable: true,
    screenshotAvailable: true,
    recallAvailable: true,
  })!;

  const toolset = createProductionWorkerToolset({
    input: makeInput(),
    policy,
    currentDate: "2026-12-26",
    drawScopeId: "draw-prod-1",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
      sandboxClient: { exec: async () => ({ ok: true }) } as never,
      browserServerUrl: "http://127.0.0.1:9222",
      aria2Configured: true,
      aria2: {
        addMagnet: async () => ({ gid: "1234567890abcdef" }),
        addUri: async () => ({ gid: "1234567890abcdef" }),
        tellStatus: async () => ({}),
        list: async () => ({ active: [], waiting: [], stopped: [] }),
        remove: async () => "ok",
      } as never,
      renderQqScreenshot: async () => ({ absPath: "/tmp/a.png", mediaRef: "screenshots/a.png", messageCount: 1, truncated: false }),
      reminderTask: {},
    },
  });

  const names = new Set(toolset.tools.map((t) => t.name));
  assert.ok(names.size > 15, `expected full toolset, got ${names.size}: ${[...names].join(",")}`);
  for (const expected of [
    "read_guide",
    "read", "write", "edit", "grep", "bash",
    "search", "bili_search", "x_search", "slang_lookup",
    "browser_browse",
    "generate_image",
    "eh_browse",
    "magnet_download", "http_download",
    "meme_search", "meme_list", "meme_add", "meme_update", "meme_remove", "meme_inbox_scan",
    "recall_messages", "screenshot_messages", "remind",
  ]) {
    assert.ok(names.has(expected), `missing tool: ${expected}`);
  }
});

test("createProductionWorkerToolset fails closed when non-master or optional services unconfigured", () => {
  const memberPolicy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    ehGroups: new Set(),
    aria2Configured: false,
    drawEnabled: false,
    gifAutoCollect: false,
  })!;

  const toolset = createProductionWorkerToolset({
    input: makeInput({ isMaster: false }),
    policy: memberPolicy,
    currentDate: "2026-12-26",
    drawScopeId: "draw-member-1",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
    },
  });

  const names = new Set(toolset.tools.map((t) => t.name));
  assert.equal(names.has("read_guide"), true);
  assert.equal(names.has("bash"), false, "no sandbox URL/client -> no sandbox tools");
  assert.equal(names.has("browser_browse"), false, "no browser URL -> no browser_browse");
  assert.equal(names.has("generate_image"), false, "drawEnabled=false -> no generate_image");
  assert.equal(names.has("eh_browse"), false, "non-EH group non-master -> no eh_browse");
  assert.equal(names.has("magnet_download"), false, "non-master -> no magnet_download");
  assert.equal(names.has("http_download"), false, "non-master -> no http_download");
  assert.equal(names.has("meme_remove"), false, "non-master -> no meme_remove");
  assert.equal(names.has("meme_inbox_scan"), false, "non-master -> no meme_inbox_scan");
});
