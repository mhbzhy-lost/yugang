import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createProductionWorkerToolset } from "../src/app/worker-wiring-tools.ts";
import { createHarnessRemindStore, createRuntimeToolsetDeps } from "../src/app/worker-wiring-runtime.ts";
import { pickWorkerCandidateModel, resolveUnifiedWorkerCandidates } from "../src/app/worker-wiring.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import type { ExecuteWorkerTurnInput } from "../src/worker/types.ts";
import { allToolMessages } from "./support/tool-messages.ts";

/** 最小主鱼工具包依赖桩：只给真实内核工厂构造期要读的字段，零网络。 */
function stubToolPackage(over: Partial<ToolPackageDeps> = {}): ToolPackageDeps {
  const prompts = { ...loadPrompts(PROMPT_ROOT), messages: allToolMessages() };
  return {
    prompts,
    mediaRoot: "/tmp/m",
    master: "10000",
    sandboxClient: { exec: async () => ({ ok: true }) } as never,
    ...over,
  } as unknown as ToolPackageDeps;
}

/** 逐个执行全部工具，断言没有任何回执是 `<name>_unavailable` 占位 stub。 */
async function assertNoPlaceholderStubs(toolset: ReturnType<typeof createProductionWorkerToolset>): Promise<void> {
  for (const tool of toolset.tools) {
    const result = await Promise.resolve(tool.execute({ action: "list", query: "x" } as never, { signal: new AbortController().signal } as never)).catch((e: unknown) => ({ isError: true, text: `thrown:${e instanceof Error ? e.message : String(e)}` }));
    assert.notEqual(result.text, `${tool.name}_unavailable`, `${tool.name} still a placeholder stub`);
    assert.doesNotMatch(result.text, /_unavailable$/, `${tool.name} placeholder stub`);
  }
}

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

test("createProductionWorkerToolset mounts full real toolset for master group when all services configured", async () => {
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
      toolPackage: stubToolPackage({
        searchKey: "ds-key",
        geminiSearch: { apiKey: "g-key", baseUrl: "https://example.invalid/v1beta", model: "gemini" },
        slangEnabled: () => true,
        slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, degraded: false, suggestedSearchQueries: [] }) as never,
      }),
      browserBrowse: async ({ blockedUrl }) => ({ text: blockedUrl("https://e-hentai.org/") ? "blocked" : "browse-ok" }),
      runDraw: async () => ({ status: "ok", summary: "drawn", verifiedUrls: [], mediaPaths: ["gen/a.png"], usage: [], steps: 1, durationMs: 1 }),
      chatlogRoot: "/tmp/chatlog-none",
      master: "10000",
      remindStore: {
        snapshot: async () => [],
        commitAdd: async ({ item }) => `t-${item.at}`,
        commitCancel: async () => true,
      },
      aria2: {
        addMagnet: async () => ({ gid: "1234567890abcdef" }),
        addUri: async () => ({ gid: "1234567890abcdef" }),
        tellStatus: async () => ({}),
        list: async () => ({ active: [], waiting: [], stopped: [] }),
        remove: async () => "ok",
      } as never,
      renderQqScreenshot: async () => ({ absPath: "/tmp/a.png", mediaRef: "screenshots/a.png", messageCount: 1, truncated: false }),
    },
  });

  const names = new Set(toolset.tools.map((t) => t.name));
  assert.ok(names.size > 15, `expected full toolset, got ${names.size}: ${[...names].join(",")}`);
  for (const expected of [
    "read_guide",
    "search", "bili_search", "x_search", "slang_lookup",
    "browser_browse",
    "eh_browse",
    "magnet_download", "http_download",
    "meme_search", "meme_list", "meme_add", "meme_update", "meme_remove", "meme_inbox_scan",
    "screenshot_messages", "remind",
  ]) {
    assert.ok(names.has(expected), `missing tool: ${expected}`);
  }
  for (const retired of ["read", "write", "edit", "grep", "bash", "read_stream", "grep_stream", "recall_messages"]) {
    assert.equal(names.has(retired), false, `${retired} must not mount on host /rpc/:tool`);
  }
  // 真实内核装配：检索 / EH / 表情工具来自生产工厂（描述非空、schema 为 object），不是占位 stub
  const search = toolset.tools.find((t) => t.name === "search")!;
  assert.equal((search.parameters as { type?: string }).type, "object");
  assert.ok(search.description.length > 0);
  await assertNoPlaceholderStubs(toolset);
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
  assert.equal(names.has("generate_image"), false, "production Worker toolset never mounts generate_image");
  assert.equal(names.has("eh_browse"), false, "non-EH group non-master -> no eh_browse");
  assert.equal(names.has("magnet_download"), false, "non-master -> no magnet_download");
  assert.equal(names.has("http_download"), false, "non-master -> no http_download");
  assert.equal(names.has("meme_remove"), false, "non-master -> no meme_remove");
  assert.equal(names.has("meme_inbox_scan"), false, "non-master -> no meme_inbox_scan");
});

test("createProductionWorkerToolset: no toolPackage -> kernels stay unmounted (fail-closed), zero placeholder stubs", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true, ehGroups: new Set(["10001"]), aria2Configured: true, drawEnabled: true })!;
  const toolset = createProductionWorkerToolset({ input: makeInput(), policy, currentDate: "2026-12-26", drawScopeId: "d", signal: new AbortController().signal, deps: { mediaRoot: "/tmp/m" } });
  const names = new Set(toolset.tools.map((t) => t.name));
  for (const absent of ["search", "eh_browse", "meme_search", "browser_browse", "generate_image", "magnet_download", "remind"]) {
    assert.equal(names.has(absent), false, `${absent} must not mount without its real kernel deps`);
  }
  assert.equal(names.has("recall_messages"), false);
  assert.equal(names.has("screenshot_messages"), true);
  await assertNoPlaceholderStubs(toolset);
});

type FakeItem = import("../src/tools/remind/task.ts").ReminderItem;

test("remind 内核走 remindStore 真实快照 / 事务：add 写入、list 读回、cancel 取消", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true, remindAvailable: true })!;
  const items: FakeItem[] = [];
  const toolset = createProductionWorkerToolset({
    input: makeInput(),
    policy,
    currentDate: "2026-12-26",
    drawScopeId: "d",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
      remindStore: {
        snapshot: async () => items,
        commitAdd: async ({ item }) => {
          items.push({ ...item, id: "1" });
          return "1";
        },
        commitCancel: async (id, now) => {
          const it = items.find((i) => i.id === id && i.canceledAt === undefined);
          if (!it) return false;
          it.canceledAt = now;
          return true;
        },
      },
    },
  });
  const remind = toolset.tools.find((t) => t.name === "remind")!;
  // schema 复用 remind 工具包（含 by / target / target_user_id / repeat），不再漏曝参数
  const remindProps = (remind.parameters as { properties: Record<string, unknown> }).properties;
  for (const key of ["action", "clock_time", "offset_minutes", "note", "by", "by_user_id", "target", "target_user_id", "repeat", "id"]) {
    assert.ok(key in remindProps, `remind schema 缺 ${key}`);
  }
  const ctx = { signal: new AbortController().signal } as never;
  const added = await remind.execute({ action: "add", note: "喝水", offset_minutes: 30, target: "大肥鱼" } as never, ctx);
  assert.equal(added.isError, undefined, added.text);
  assert.equal(items.length, 1);
  // senderId / persona / membersOf 正确透传：无 toolPackage 时 membersOf 缺省，senderId 仍作 byUserId
  assert.equal(items[0]!.byUserId, "999");
  assert.equal(items[0]!.targetUserId, undefined);
  assert.match((await remind.execute({ action: "list" } as never, ctx)).text, /喝水/);
  const canceled = await remind.execute({ action: "cancel", id: "1" } as never, ctx);
  assert.equal(canceled.isError, undefined, canceled.text);
  assert.ok(items[0]!.canceledAt !== undefined);
  assert.equal((await remind.execute({ action: "cancel", id: "1" } as never, ctx)).isError, true);
});

test("createProductionWorkerToolset remind：透传 toolPackage 的 persona 与 membersOf（唯一昵称对上号、非成员 target_user_id 拒绝）", async () => {
  const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true, remindAvailable: true })!;
  const items: FakeItem[] = [];
  const pkg = stubToolPackage() as { sessionScopeOf?: unknown; membersOf?: unknown };
  let askedConv: string | undefined;
  const toolset = createProductionWorkerToolset({
    input: makeInput(),
    policy,
    currentDate: "2026-12-26",
    drawScopeId: "d",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
      toolPackage: {
        ...pkg,
        sessionScopeOf: () => ({ chatKey: "qq:group:10001", persona: "grok" }),
        membersOf: async (convId: string) => {
          askedConv = convId;
          return [{ nickname: "大肥鱼", userId: "123456" }, { nickname: "主人", userId: "999" }];
        },
      } as never,
      remindStore: {
        snapshot: async () => items,
        commitAdd: async ({ item, payload }) => {
          items.push({ ...item, id: "1" });
          return (payload as { persona?: string }).persona ?? "no-persona";
        },
        commitCancel: async () => true,
      },
    },
  });
  const remind = toolset.tools.find((t) => t.name === "remind")!;
  const ctx = { signal: new AbortController().signal } as never;
  const added = await remind.execute({ action: "add", note: "喝水", offset_minutes: 30, target: "大肥鱼" } as never, ctx);
  assert.match(added.text, /编号 grok/, "persona 经 sessionScopeOf 透传");
  assert.equal(askedConv, "conv-prod-1");
  assert.deepEqual([items[0]!.byUserId, items[0]!.targetUserId], ["999", "123456"]);
  const rejected = await remind.execute({ action: "add", note: "x", offset_minutes: 30, target_user_id: "99999" } as never, ctx);
  assert.equal(rejected.isError, true);
  assert.equal(items.length, 1);
});

test("createHarnessRemindStore：经 harness.snapshot / commit 写 RemindersDoc 并 tx.createTask", async () => {
  const doc = { items: [] as FakeItem[] };
  const created: unknown[] = [];
  let commitCalls = 0;
  const harness = {
    snapshot: async () => doc,
    commit: async (fn: (tx: unknown) => unknown) => {
      commitCalls += 1;
      await fn({ doc: async () => doc, createTask: async (_task: unknown, input: unknown) => (created.push(input), 7) });
    },
  } as never;
  let convId = 0;
  const store = createHarnessRemindStore({ harness, ctx: {} as never, conversationIdOf: async () => (++convId as never), task: {} as never });
  assert.deepEqual(await store.snapshot(), []);
  const payload = { note: "n", at: 1, repeat: "none" as const, by: "b" };
  assert.equal(await store.commitAdd({ item: { ...payload, createdAt: 1 }, payload }), "7");
  assert.equal(doc.items[0]!.id, "7");
  assert.deepEqual(created, [payload]);
  assert.equal(await store.commitCancel("7", 99), true);
  assert.equal(doc.items[0]!.canceledAt, 99);
  assert.equal(await store.commitCancel("nope", 99), false);
  assert.equal(commitCalls, 3);
});

test("createRuntimeToolsetDeps：主鱼 toolDeps 缺席只给最小依赖；aria2 只从 env 同源解析，缺席内核不挂载", () => {
  const mk = (getToolDeps: () => ToolPackageDeps | undefined, env: NodeJS.ProcessEnv) =>
    createRuntimeToolsetDeps({ getToolDeps, harnessOf: () => undefined, ctx: {} as never, conversationIdOf: async () => 1 as never, renderQqScreenshot: undefined, env, agentsRoot: AGENTS_ROOT })(makeInput());
  const bare = mk(() => undefined, {});
  assert.equal(bare.toolPackage, undefined);
  assert.equal(bare.aria2, undefined);
  assert.equal(typeof bare.chatlogRoot, "string");
  const withAria = mk(() => stubToolPackage(), { ARIA2_RPC_URL: "http://127.0.0.1:6800/jsonrpc", ARIA2_RPC_SECRET: "s3cr3t" });
  assert.ok(withAria.aria2, "aria2 client resolved from env");
  assert.equal(withAria.aria2Secret, "s3cr3t");
  assert.equal(withAria.browserBrowse, undefined, "browser model/client absent -> browser kernel not mounted");
  assert.equal(withAria.runDraw, undefined, "deliverOutbound absent -> draw kernel not mounted");
  assert.equal(withAria.remindStore, undefined, "harness absent -> remind store not mounted");
});

test("pickWorkerCandidateModel: 兼容 FishModelConfig(providerId/modelId) 与 ModelRef(provider/id)", () => {
  const fromFishConfig = pickWorkerCandidateModel({ providerId: "qwen-token-plan-cn", modelId: "qwen3.8-flash" });
  assert.deepEqual(fromFishConfig, { provider: "qwen-token-plan-cn", id: "qwen3.8-flash" });
  const fromRef = pickWorkerCandidateModel({ provider: "zai-coding-cn", modelId: "glm-5.4" });
  assert.deepEqual(fromRef, { provider: "zai-coding-cn", id: "glm-5.4" });
  const chain = resolveUnifiedWorkerCandidates({
    worker: fromRef,
    main: fromFishConfig,
  });
  assert.deepEqual(chain, [
    { provider: "zai-coding-cn", id: "glm-5.4" },
    { provider: "qwen-token-plan-cn", id: "qwen3.8-flash" },
  ]);
});

test("createProductionWorkerToolset: search / bili_search / x_search / slang_lookup 解除单工具调用次数上限（连续 5 次不拒）", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        results: [
          {
            title: "测试视频_哔哩哔哩_bilibili",
            url: "https://www.bilibili.com/video/BV1xx411c7mD",
            snippet: "简介片段",
            summary: "摘要",
          },
          {
            title: "普通网页",
            url: "https://example.com/item",
            snippet: "摘要",
            summary: "摘要",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  let connectHits = 0;
  const heldConnectSockets: import("node:stream").Duplex[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flushHeldConnects = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    while (heldConnectSockets.length > 0) {
      const sock = heldConnectSockets.pop()!;
      try {
        sock.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        sock.end();
      } catch {
        sock.destroy();
      }
    }
  };
  const proxyServer = createServer((_req, res) => {
    res.writeHead(502);
    res.end("bad gateway");
  });
  proxyServer.on("connect", (_req, clientSocket) => {
    connectHits += 1;
    heldConnectSockets.push(clientSocket);
    if (heldConnectSockets.length >= 5) {
      flushHeldConnects();
    } else if (!flushTimer) {
      flushTimer = setTimeout(flushHeldConnects, 400);
      flushTimer.unref();
    }
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxyServer.address() as AddressInfo).port;
  const xSearchProxy = `http://127.0.0.1:${proxyPort}`;

  try {
    const policy = resolveWorkerPolicy({
      kind: "group",
      groupId: "10001",
      isMaster: true,
      ehGroups: new Set(),
      aria2Configured: false,
      drawEnabled: false,
    })!;

    let slangCalls = 0;
    const toolset = createProductionWorkerToolset({
      input: makeInput({ jobId: "job-unlimited-1" }),
      policy,
      currentDate: "2026-12-26",
      drawScopeId: "draw-unlimited-1",
      signal: new AbortController().signal,
      deps: {
        mediaRoot: "/tmp/m",
        toolPackage: stubToolPackage({
          searchKey: "test-key",
          xSearchProxy,
          geminiSearch: { apiKey: "g-key", baseUrl: "https://example.invalid/v1beta", model: "gemini" },
          slangEnabled: () => true,
          slangLookup: async () => {
            slangCalls += 1;
            return {
              hits: [
                {
                  score: 0.9,
                  entry: {
                    id: "s1",
                    canonicalName: "测试梗",
                    kind: "slang",
                    aliases: [],
                    entities: [],
                    associations: [],
                    meaning: "测试释义",
                    usageHint: "",
                  },
                },
              ],
              matchLevel: "high",
              bridgeMatched: true,
              degraded: false,
              suggestedSearchQueries: [],
            } as never;
          },
        }),
      },
    });

    const ctx = { signal: new AbortController().signal } as never;
    const byName = new Map(toolset.tools.map((t) => [t.name, t]));
    const search = byName.get("search")!;
    const biliSearch = byName.get("bili_search")!;
    const xSearch = byName.get("x_search")!;
    const slangLookup = byName.get("slang_lookup")!;

    for (let i = 1; i <= 5; i += 1) {
      const sRes = await search.execute({ query: `q${i}`, scope: "cn" } as never, ctx);
      assert.equal(sRes.isError, undefined, `search #${i} failed: ${sRes.text}`);

      const bRes = await biliSearch.execute({ query: `b${i}`, days: 0 } as never, ctx);
      assert.equal(bRes.isError, undefined, `bili_search #${i} failed: ${bRes.text}`);

      const lRes = await slangLookup.execute({ query: `梗${i}` } as never, ctx);
      assert.equal(lRes.isError, undefined, `slang_lookup #${i} failed: ${lRes.text}`);
    }
    assert.equal(slangCalls, 5);

    // x_search: 并发发起 5 次直拉（在 settle 前使 inFlight 达到 5），若 unlimitedQuotas 未生效第 4、5 次必在入代理前报 x_search_used
    const xResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        xSearch.execute({ query: `https://x.com/tester/status/${1000000001 + idx}` } as never, ctx),
      ),
    );
    for (const [idx, xRes] of xResults.entries()) {
      assert.doesNotMatch(xRes.text, /x_search_used|搜满|上限|额度/, `x_search #${idx + 1} hit quota limit: ${xRes.text}`);
    }
    assert.equal(connectHits, 5, "5 次并发 x_search 调用必须全部越过额度闸到达代理");
  } finally {
    flushHeldConnects();
    globalThis.fetch = prevFetch;
    proxyServer.closeAllConnections?.();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test("createRuntimeToolsetDeps: 仅配置 browserServerUrl（无 browserClient）时仍正确挂载 browser_browse，并按能力挂载 image_search / fetch_image / look", () => {
  const fakeModels = {
    getModel: (provider: string, id: string) => (provider === "qwen" && id === "m" ? { provider, id } : undefined),
  } as never;
  const toolPkg = stubToolPackage({
    searchKey: "ds-key",
    browserServerUrl: "http://browser:9333",
    browserServerToken: "tok",
    browserModel: { provider: "qwen", modelId: "m" },
    visionModel: { provider: "qwen", modelId: "m" },
    models: fakeModels,
  });
  const deps = createRuntimeToolsetDeps({
    getToolDeps: () => toolPkg,
    harnessOf: () => undefined,
    ctx: {} as never,
    conversationIdOf: async () => 1 as never,
    renderQqScreenshot: undefined,
    env: {},
    agentsRoot: AGENTS_ROOT,
  })(makeInput());
  assert.ok(deps.browserBrowse, "browser_browse must mount from browserServerUrl even when browserClient is undefined");

  const policy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    drawEnabled: false,
  })!;
  const toolset = createProductionWorkerToolset({
    input: makeInput({ isMaster: false }),
    policy,
    currentDate: "2026-12-27",
    drawScopeId: "d",
    signal: new AbortController().signal,
    deps,
  });
  const names = new Set(toolset.tools.map((t) => t.name));
  assert.equal(names.has("browser_browse"), true);
  assert.equal(names.has("image_search"), true);
  assert.equal(names.has("fetch_image"), true);
  assert.equal(names.has("look"), true);
});

test("pickWorkerCandidateModel / resolveUnifiedWorkerCandidates：透传 thinkingLevel，worker 与 main 同模型时保留 worker 的 high", () => {
  const fromFishConfig = pickWorkerCandidateModel({ providerId: "zai-coding-cn", modelId: "glm-5.4", thinkingLevel: "high" });
  assert.deepEqual(fromFishConfig, { provider: "zai-coding-cn", id: "glm-5.4", thinkingLevel: "high" });
  const fromRef = pickWorkerCandidateModel({ provider: "p", id: "m", thinkingLevel: "low" });
  assert.deepEqual(fromRef, { provider: "p", id: "m", thinkingLevel: "low" });
  assert.deepEqual(pickWorkerCandidateModel({ ref: { provider: "p", modelId: "m", thinking: "medium" } }), { provider: "p", id: "m", thinkingLevel: "medium" });
  assert.deepEqual(pickWorkerCandidateModel({ providerId: "p", modelId: "m" }), { provider: "p", id: "m" }, "无 thinking 不挂字段");

  const main = pickWorkerCandidateModel({ providerId: "zai-coding-cn", modelId: "glm-5.4" })!;
  const chain = resolveUnifiedWorkerCandidates({ worker: fromFishConfig, main });
  assert.deepEqual(chain, [{ provider: "zai-coding-cn", id: "glm-5.4", thinkingLevel: "high" }], "同 provider:id 去重后保留首个（worker）的 thinkingLevel");
  assert.deepEqual(resolveUnifiedWorkerCandidates({ main }), [main], "只有 main 时不凭空产生 thinkingLevel");
});

test("Task5: realResearchTools 按 probeResearchChannels 裁剪未就绪通道（无 geminiSearch 时不挂载 x_search）", () => {
  const policy = resolveWorkerPolicy({
    kind: "group",
    groupId: "10001",
    isMaster: false,
    ehGroups: new Set(),
    aria2Configured: false,
    drawEnabled: false,
  })!;
  const withoutGemini = createProductionWorkerToolset({
    input: makeInput({ jobId: "job-no-gemini" }),
    policy,
    currentDate: "2026-12-29",
    drawScopeId: "draw-no-gemini",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
      toolPackage: stubToolPackage({
        searchKey: "ds-key",
        slangEnabled: () => true,
        slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, degraded: false, suggestedSearchQueries: [] }) as never,
      }),
    },
  });
  const namesNoGemini = new Set(withoutGemini.tools.map((t) => t.name));
  assert.equal(namesNoGemini.has("search"), true);
  assert.equal(namesNoGemini.has("bili_search"), true);
  assert.equal(namesNoGemini.has("slang_lookup"), true);
  assert.equal(namesNoGemini.has("x_search"), false, "未配置 geminiSearch 时不得假暴露 x_search");

  const withGemini = createProductionWorkerToolset({
    input: makeInput({ jobId: "job-with-gemini" }),
    policy,
    currentDate: "2026-12-29",
    drawScopeId: "draw-with-gemini",
    signal: new AbortController().signal,
    deps: {
      mediaRoot: "/tmp/m",
      toolPackage: stubToolPackage({
        searchKey: "ds-key",
        geminiSearch: { apiKey: "g-key", baseUrl: "https://example.invalid/v1beta", model: "gemini" },
        slangEnabled: () => true,
        slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, degraded: false, suggestedSearchQueries: [] }) as never,
      }),
    },
  });
  const namesWithGemini = new Set(withGemini.tools.map((t) => t.name));
  assert.equal(namesWithGemini.has("x_search"), true);
});
