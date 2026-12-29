/**
 * test/download-command.test.ts — /download 机械命令解析、权限闸、单飞锁、scrub、/help 与端到端回执单测。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelMessage } from "../src/channel/types.ts";
import {
  parseDownloadCommand,
  parseMechanicalDownloadOp,
  tryAcquireDownloadLock,
  releaseDownloadLock,
} from "../src/commands/download.ts";
import { renderHelpText } from "../src/commands/help.ts";
import { createCommandHandler } from "../src/commands/index.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import type { Aria2Client } from "../src/external/aria2.ts";
import type { SubagentModels } from "../src/subagents/types.ts";

const HASH_A = "0123456789abcdef0123456789abcdef01234567";
const MAGNET_A = `magnet:?xt=urn:btih:${HASH_A}&dn=TestAnime`;
const GID_A = "0123456789abcdef";

function baseMsg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    messageId: "m1",
    platform: "qq",
    chatKey: "qq:group:12345",
    kind: "group",
    userId: "10001",
    groupId: "12345",
    nickname: "主人",
    text: "/download",
    mentionsBot: true,
    replyIds: [],
    ts: Date.now(),
    ...overrides,
  } as ChannelMessage;
}

function mockAria2(): Aria2Client {
  return {
    async addMagnet() {
      return { gid: GID_A, infoHash: HASH_A, displayName: "TestAnime", duplicate: false, dir: "/downloads" };
    },
    async addHttpUrl(url, opts) {
      return { gid: GID_A, url, ...(opts?.filename ? { filename: opts.filename } : {}), duplicate: false, dir: "/downloads" };
    },
    async tellStatus(gid) {
      return {
        gid,
        status: "active",
        name: "TestAnime",
        totalLength: 1000,
        completedLength: 500,
        downloadSpeed: 100,
        uploadSpeed: 0,
        connections: 4,
        progressPercent: 50,
      };
    },
    async listTasks() {
      return { active: [], waiting: [], stopped: [] };
    },
    async removeTask(gid) {
      return { gid, removed: true };
    },
  };
}

function makeMockModels(replyText: string, seenTools?: string[][]): SubagentModels {
  let called = false;
  return {
    getModel: () => ({ id: "mock-model", provider: "mock", api: "openai-completions", name: "mock" }) as any,
    streamSimple: (_model: any, context: any) => {
      if (seenTools) seenTools.push((context.tools ?? []).map((t: any) => t.name));
      const msg = !called && context.tools?.length && /下载/.test(replyText)
        ? {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc1", name: "magnet_download", arguments: { action: "add", uri: MAGNET_A } }],
            stopReason: "toolUse",
            usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            api: "openai-completions",
            provider: "mock",
            model: "mock-model",
            timestamp: Date.now(),
          }
        : {
            role: "assistant",
            content: [{ type: "text", text: replyText }],
            stopReason: "stop",
            usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            api: "openai-completions",
            provider: "mock",
            model: "mock-model",
            timestamp: Date.now(),
          };
      called = true;
      async function* events() {
        yield { type: "done", reason: msg.stopReason, message: msg } as any;
      }
      const stream = events();
      (stream as any).result = async () => msg;
      return stream as any;
    },
  } as SubagentModels;
}

describe("parseDownloadCommand", () => {
  it("recognizes /download variants including quoted @author(QQ), NapCat @name, image prefix, and @bot", () => {
    assert.deepEqual(parseDownloadCommand("/download"), { instruction: "" });
    assert.deepEqual(parseDownloadCommand("/DOWNLOAD 查进度"), { instruction: "查进度" });
    assert.deepEqual(parseDownloadCommand("@搬运工(20002) /download", "20002"), { instruction: "" });
    assert.deepEqual(
      parseDownloadCommand("@搬运工 /download 下第一集", "20002", [{ qq: "20002", name: "搬运工", kind: "other" }]),
      { instruction: "下第一集" },
    );
    assert.deepEqual(
      parseDownloadCommand("[图片 inbound/1.png] /download", undefined, undefined, false),
      { instruction: "" },
    );
    assert.deepEqual(
      parseDownloadCommand("@鱼 /download 查队列", undefined, [{ qq: "99999", name: "鱼", kind: "bot" }], true),
      { instruction: "查队列" },
    );
    assert.notEqual(parseDownloadCommand("@搬运工(20002) /download", "20002"), null, "带号 @ 形态 + 被引作者匹配仍算本命令");
  });

  it("rejects /downloader, mismatched @author, and plain text", () => {
    assert.equal(parseDownloadCommand("/downloader"), null);
    assert.equal(parseDownloadCommand("@99999 /download", "20002"), null);
    assert.equal(
      parseDownloadCommand("@别人 /download", "20002", [{ qq: "88888", name: "别人", kind: "other" }]),
      null,
    );
    assert.equal(
      parseDownloadCommand("@别人(99999) /download", undefined, [{ qq: "99999", name: "别人", kind: "other" }, { qq: "10000", name: "鱼", kind: "bot" }], true),
      null,
    );
    assert.equal(parseDownloadCommand("帮我下载一下"), null);
  });
});

describe("createCommandHandler /download gate & execution", () => {
  function setup(opts: {
    aria2Configured?: boolean;
    models?: SubagentModels;
    chain?: Array<{ provider: string; modelId: string }>;
    fetcher?: any;
    aborted?: boolean;
    inFlight?: Set<string>;
  } = {}) {
    const prompts = loadPrompts(PROMPT_ROOT);
    const enqueued: Array<{ convId: string; payload: any }> = [];
    const scrubbed: string[] = [];
    let convCalls = 0;
    const usageRecorded: Array<{ chatKey: string; label: string; count: number }> = [];
    const ac = new AbortController();
    if (opts.aborted) ac.abort();

    const handler = createCommandHandler({
      homeDir: "/tmp/yugang-test",
      mediaRoot: "/tmp/yugang-test/media",
      master: "10001",
      drawGroups: new Set(["12345"]),
      scrubRecentMessage: (_chatKey: string, _userId: string, msgId?: string | number) => {
        scrubbed.push(String(msgId ?? ""));
      },
      conversationFor: async (chatKey: string) => {
        convCalls += 1;
        return { id: `conv-${chatKey}` } as any;
      },
      getFish: () =>
        ({
          prompts,
          enqueue: async (convId: string, payload: any) => {
            enqueued.push({ convId, payload });
          },
        }) as any,
      drainLoop: async () => {},
      drawRemoteAbort: () => ac,
      workingTextOf: () => "",
      drawStageTextOf: () => "",
      drawEnabled: () => true,
      drawBackend: () => "anima3.8b",
      comfyUrl: () => undefined,
      localDrawLlmUrl: () => undefined,
      compactNow: async () => ({ status: "skipped" }) as any,
      prepareMemoryApproval: async () => null as any,
      personaOf: () => "default",
      setPersona: async () => {},
      toggleLook: () => true,
      downloadInFlight: opts.inFlight ?? new Set<string>(),
      download: {
        aria2Config: () =>
          opts.aria2Configured === false
            ? undefined
            : { rpcUrl: "http://aria2:6800/jsonrpc", secret: "secret-123", downloadDir: "/downloads" },
        aria2Client: opts.aria2Configured === false ? undefined : mockAria2(),
        chainOf: () => opts.chain ?? [{ provider: "mock", modelId: "mock-model" }],
        models: opts.models ?? makeMockModels(`已提交 TestAnime (GID: ${GID_A})`),
        recordUsage: (chatKey: string, entries: readonly unknown[], label: string) => {
          usageRecorded.push({ chatKey, label, count: entries.length });
        },
        fetcher: opts.fetcher,
      },
    } as any);

    return { handler, enqueued, scrubbed, getConvCalls: () => convCalls, usageRecorded, prompts };
  }

  it("silently ignores non-master /download in group and private without scrubbing or opening conversation", async () => {
    const s = setup();
    const resGroup = await s.handler(baseMsg({ userId: "20002", text: "@搬运工(30003) /download", quoted: { id: "q1", userId: "30003", nickname: "搬运工", text: MAGNET_A, images: [] } }));
    const resPrivate = await s.handler(baseMsg({ userId: "20002", chatKey: "qq:private:20002", kind: "private", groupId: undefined }));
    assert.equal(resGroup, null);
    assert.equal(resPrivate, null);
    assert.equal(s.scrubbed.length, 0);
    assert.equal(s.getConvCalls(), 0);
    assert.equal(s.enqueued.length, 0);
  });

  it("replies cmd_download_busy when same chatKey already has an in-flight download", async () => {
    const inFlight = new Set<string>();
    assert.equal(tryAcquireDownloadLock("qq:group:12345", inFlight), true);
    const s = setup({ inFlight });
    const res = await s.handler(baseMsg({ text: "/download 查进度" }));
    assert.ok(res);
    assert.equal(s.scrubbed.length, 1);
    assert.equal(s.enqueued.length, 1);
    assert.equal(s.enqueued[0].payload.recordTranscript, undefined);
    assert.ok(String(s.enqueued[0].payload.key).startsWith("cmd-download"));
    assert.equal(inFlight.has("qq:group:12345"), true, "must not release lock owned by other request");
    releaseDownloadLock("qq:group:12345", inFlight);
  });

  it("fails closed when aria2 is not configured or bare /download has no source content", async () => {
    const sUnconf = setup({ aria2Configured: false });
    const rUnconf = await sUnconf.handler(baseMsg({ text: "/download 查进度" }));
    assert.match(rUnconf ?? "", /ARIA2_RPC_URL|未配置/);

    const sUsage = setup();
    const rUsage = await sUsage.handler(baseMsg({ text: "/download" }));
    assert.match(rUsage ?? "", /用法|引用/);
  });

  it("expands quoted forward with @bot, runs download subagent, records usage, and enqueues outbox receipt", async () => {
    const seenTools: string[][] = [];
    const s = setup({
      models: makeMockModels(`已提交 TestAnime (GID: ${GID_A})`, seenTools),
      fetcher: {
        async fetchMessage() {
          return { messageId: "m-fwd", nickname: "搬运工", segments: [{ type: "forward", data: { id: "fwd-1" } }] };
        },
        async fetchForwardNodes() {
          return [{ sender: { nickname: "A" }, message: [{ type: "text", data: { text: MAGNET_A } }] }];
        },
      },
    });
    const res = await s.handler(
      baseMsg({
        text: "@搬运工(20002) @鱼 /download",
        mentionsBot: true,
        mentions: [
          { qq: "20002", name: "搬运工", kind: "other" },
          { qq: "10000", name: "鱼", kind: "bot" },
        ],
        replyIds: ["m-fwd"],
        quoted: { id: "m-fwd", userId: "20002", nickname: "搬运工", text: "[聊天记录]", images: [] },
      }),
    );
    assert.match(res ?? "", /TestAnime/);
    assert.equal(s.scrubbed.length, 1);
    assert.ok(seenTools.length >= 1);
    assert.ok(seenTools.every((names) => names.length === 2 && names.join(",") === "magnet_download,http_download"));
    assert.equal(s.usageRecorded.length, 1);
    assert.equal(s.usageRecorded[0].label, "subagent:download:cmd");
    assert.equal(s.enqueued.length, 1);
    assert.equal(s.enqueued[0].payload.quoteForce, true);
    assert.equal(s.enqueued[0].payload.recordTranscript, undefined);
    assert.ok(String(s.enqueued[0].payload.key).startsWith("cmd-download:"));
  });

  it("returns [download-aborted] without enqueueing when signal is already aborted", async () => {
    const s = setup({ aborted: true });
    const res = await s.handler(baseMsg({ text: "/download 查进度" }));
    assert.equal(res, "[download-aborted]");
    assert.equal(s.enqueued.length, 0);
  });

  it("handles pure list / status / remove queries mechanically without invoking LLM and filters removed items", async () => {
    assert.deepEqual(parseMechanicalDownloadOp("下多少了", false), { kind: "list" });
    assert.deepEqual(parseMechanicalDownloadOp("查进度", false), { kind: "list" });
    assert.deepEqual(parseMechanicalDownloadOp("list", false), { kind: "list" });
    assert.deepEqual(parseMechanicalDownloadOp(`查 ${HASH_A}`, false), { kind: "status", id: HASH_A });
    assert.deepEqual(parseMechanicalDownloadOp(`取消 ${GID_A}`, false), { kind: "remove", id: GID_A });
    assert.equal(parseMechanicalDownloadOp("下多少了", true), null);
    assert.equal(parseMechanicalDownloadOp("只下第2个", false), null);

    let llmCalled = false;
    const explodingModels = {
      getModel: () => {
        llmCalled = true;
        throw new Error("should not call LLM for mechanical query");
      },
      streamSimple: () => {
        llmCalled = true;
        throw new Error("should not call LLM for mechanical query");
      },
    } as unknown as SubagentModels;

    const s = setup({ models: explodingModels });
    const res = await s.handler(baseMsg({ text: "/download 下多少了" }));
    assert.equal(llmCalled, false);
    assert.equal(res, "当前下载队列为空。");
    assert.equal(s.usageRecorded.length, 0);
    assert.equal(s.enqueued.length, 1);

    const statusRes = await s.handler(baseMsg({ text: `/download 查 ${GID_A}` }));
    assert.equal(llmCalled, false);
    assert.match(statusRes ?? "", /TestAnime.*50%/);

    const rmRes = await s.handler(baseMsg({ text: `/download 取消 ${GID_A}` }));
    assert.equal(llmCalled, false);
    assert.match(rmRes ?? "", new RegExp(GID_A));
  });
});

describe("/help visibility for /download", () => {
  it("shows /download only to master (private and group), never to non-masters", () => {
    const prompts = loadPrompts(PROMPT_ROOT);
    const common = {
      master: "10001",
      drawGroups: new Set(["12345"]),
      screenshotGroups: new Set(["12345"]),
      ehGroups: new Set(["12345"]),
      avscanGroups: new Set(["12345"]),
      codingGroups: new Set(["12345"]),
      messages: prompts.messages,
    };

    const masterPriv = renderHelpText({ ...common, msg: baseMsg({ chatKey: "qq:private:10001", kind: "private", groupId: undefined }) });
    const masterGroup = renderHelpText({ ...common, msg: baseMsg({ chatKey: "qq:group:12345", kind: "group" }) });
    const friendPriv = renderHelpText({ ...common, msg: baseMsg({ userId: "20002", chatKey: "qq:private:20002", kind: "private", groupId: undefined }) });
    const memberGroup = renderHelpText({ ...common, msg: baseMsg({ userId: "20002", chatKey: "qq:group:12345", kind: "group" }) });

    assert.match(masterPriv, /\/download/);
    assert.match(masterGroup, /\/download/);
    assert.doesNotMatch(friendPriv, /\/download/);
    assert.doesNotMatch(memberGroup, /\/download/);
  });
});
