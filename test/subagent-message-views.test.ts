/**
 * 子代理文案视图（阶段三审查簇 A / D）：生产侧把 `fish.prompts`（openFish 真实产出的中心视图，不含 22 个
 * SUBAGENT_INTERNAL_TOOL_PACKAGES 的 messages.json）直接交给 Worker / /eh / /draw / 新闻子代理 / 本地画图 look 时，
 * 任何回执都不得抛「缺少文案 key」。
 *  - 本测试绝不调用 allToolMessages() / toolMessages()：文案表只来自真实 openFish()（或 loadPrompts()）。
 *  - 同时守住隔离：内部包文案只进子代理视图，fish.prompts.messages 中心视图零污染（test/prompts.test.ts 同口径）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { loadAgentBundle, loadPrompts } from "../src/prompt/index.ts";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { SUBAGENT_INTERNAL_TOOL_PACKAGES, internalToolMessages, subagentMessagesFor, withSubagentMessagesTable } from "../src/tools/loader.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { createProductionWorkerToolset } from "../src/app/worker-wiring-tools.ts";
import { createDrawSubagentTools } from "../src/subagents/draw/tools.ts";
import { createNewsSearchTool } from "../src/external/news-agent.ts";
import { LocalDrawSessionStore, lookLocalDrawImage, planLocalDraw } from "../src/tools/draw/local-llm.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import type { SubagentToolContext } from "../src/subagents/types.ts";

/** 只取严格内部包（SUBAGENT_INTERNAL_TOOL_PACKAGES）的 key 做隔离断言；look 是 active 工具包，中心视图本就含其文案。 */
const INTERNAL_KEYS = ["search_used", "bili_search_nokey", "bili_search_empty", "eh_browse_sample_pages", "eh_browse_action_bad", "tags_none", "draw_remote_disabled"];
const MISSING_KEY_RE = /缺少文案|Missing (?:prompt )?message|missing message key/i;

function bootFishOptions(storage: MemoryStorage, mediaRoot: string, workspaceRoot: string) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    storage,
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPT_ROOT,
    mediaRoot,
    workspaceRoot,
    emit: () => {},
    react: () => {},
    master: "10001",
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: { enqueue: () => {
      throw new Error("test: 子代理文案视图测试不派单");
    } },
  };
}

function dirs() {
  const dir = mkdtempSync(join(tmpdir(), "yg-subagent-views-"));
  const mediaRoot = join(dir, "media");
  const workspaceRoot = join(dir, "ws");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  return { dir, mediaRoot, workspaceRoot };
}

const ctxOf = (): SubagentToolContext => ({ signal: new AbortController().signal, step: 1 }) as SubagentToolContext;

function okToolResponse(args: unknown): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "draw", arguments: JSON.stringify(args) } }] } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function tagsToolResponse(calls: Array<{ id?: string; args: unknown }>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: calls.map((c, i) => ({ id: c.id ?? `call_tags_${i}`, type: "function", function: { name: "tags", arguments: JSON.stringify(c.args) } })),
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makePngWithText(entries: Array<{ keyword: string; text: string }>): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const texts = entries.map(({ keyword, text }) => chunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(text, "utf8")])));
  return Buffer.concat([sig, chunk("IHDR", Buffer.alloc(13)), ...texts, chunk("IEND", Buffer.alloc(0))]);
}

test("真实 openFish 中心视图：子代理视图补齐内部包文案且绝不污染 fish.prompts.messages", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const fish = await openFish(bootFishOptions(new MemoryStorage(), mediaRoot, workspaceRoot) as never);
  try {
    const center = fish.prompts.messages;
    const internal = internalToolMessages();
    for (const key of INTERNAL_KEYS) assert.ok(key in internal, `内部包文案表应含 ${key}`);
    assert.ok(Object.keys(internal).length > 300, "内部包文案表应已加载");
    for (const key of ["search_used", "eh_browse_sample_pages", "tags_none", "draw_remote_disabled", "look_metadata_empty"]) {
      assert.ok(key in internal, `内部包文案表缺 ${key}`);
    }
    assert.equal(INTERNAL_KEYS.some((key) => key in center), false, "中心视图不得含任何内部包文案（主鱼模型可见面零污染）");

    const view = subagentMessagesFor(fish.prompts);
    assert.notEqual(view, center);
    for (const key of Object.keys(internal)) assert.equal(view[key], internal[key], `子代理视图缺 ${key}`);
    assert.equal(subagentMessagesFor(fish.prompts), view, "同 root 同中心表复用缓存");
    assert.equal(withSubagentMessagesTable(view), view, "已补齐的表零拷贝");
    assert.equal(INTERNAL_KEYS.some((key) => key in center), false, "subagentMessagesFor 不得回写中心视图");
    assert.equal(SUBAGENT_INTERNAL_TOOL_PACKAGES.size, 23);
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Worker 生产工具集（toolPackage 只带中心视图）：search / slang_lookup / eh_browse 执行链路 0 缺少文案 key", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const fish = await openFish(bootFishOptions(new MemoryStorage(), mediaRoot, workspaceRoot) as never);
  try {
    const pkg = {
      prompts: fish.prompts,
      mediaRoot,
      master: "10001",
      searchKey: "dummy-key",
      slangEnabled: () => true,
      slangLookup: async () => ({ hits: [], matchLevel: "none", bridgeMatched: false, degraded: false, suggestedSearchQueries: [] }),
      sandboxClient: { exec: async () => ({ ok: true }) },
    } as unknown as ToolPackageDeps;
    const policy = resolveWorkerPolicy({ kind: "group", groupId: "10001", isMaster: true, ehGroups: new Set(["10001"]), aria2Configured: false, drawEnabled: false, remindAvailable: false, screenshotAvailable: false, recallAvailable: false })!;
    const toolset = createProductionWorkerToolset({
      input: { conversationId: "conv-view-1", chatKey: "qq:group:10001", chatDir: "qq_group_10001", kind: "group", groupId: "10001", senderId: "1", isMaster: true, deliveryMode: "inject", task: "子代理文案视图", jobId: "job-view-1", drawScopeId: "draw-view-1" },
      policy,
      currentDate: "2026-12-27",
      drawScopeId: "draw-view-1",
      signal: new AbortController().signal,
      deps: { mediaRoot, toolPackage: pkg },
    });
    const table = new Map(toolset.tools.map((t) => [t.name, t]));
    for (const name of ["search", "slang_lookup", "eh_browse"]) assert.ok(table.get(name), `Worker 工具集缺 ${name}`);

    const badQuery = await table.get("search")!.execute({ query: "" }, ctxOf());
    assert.equal(badQuery.isError, true, "非法空查询应 isError");
    assert.doesNotMatch(badQuery.text, MISSING_KEY_RE);
    assert.ok(badQuery.text.length > 0);

    const slang = await table.get("slang_lookup")!.execute({ keyword: "" }, ctxOf()).catch((e: unknown) => ({ isError: true, text: String(e) }));
    assert.doesNotMatch(String(slang.text), MISSING_KEY_RE);

    const badUrl = await table.get("eh_browse")!.execute({ action: "search", url: "not-a-url" }, ctxOf());
    assert.equal(badUrl.isError, true);
    assert.doesNotMatch(badUrl.text, MISSING_KEY_RE);
    assert.equal(INTERNAL_KEYS.some((key) => key in fish.prompts.messages), false, "生产装配后中心视图仍零污染");
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("画师子代理（createDrawSubagentTools）与本地 /draw 规划（planLocalDraw）只传中心视图：tags 查词与中文 description 自纠 0 缺少文案 key", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const csvDir = mkdtempSync(join(tmpdir(), "yg-subagent-views-tags-"));
  const csvPath = join(csvDir, "danbooru.csv");
  writeFileSync(csvPath, ['backlighting,0,50000,""', 'wlop,1,12000,""'].join("\n") + "\n");
  const fish = await openFish(bootFishOptions(new MemoryStorage(), mediaRoot, workspaceRoot) as never);
  try {
    // 画师子代理：tags 内核直接读 deps.prompts.messages
    const drawTools = createDrawSubagentTools({
      deps: { prompts: fish.prompts, mediaRoot, tagsCsv: csvPath } as unknown as ToolPackageDeps,
      specs: loadAgentBundle(AGENTS_ROOT, "draw").tools,
      conversationId: "conv-draw-view",
      jobId: "job-draw-view",
      snapshot: { bypass: undefined, trigger: undefined },
      deliverOutbound: async () => {},
      visibleTools: ["tags"],
    });
    const tags = drawTools.tools.find((t) => t.name === "tags")!;
    const hit = await tags.execute({ keyword: "backlighting", category: "general" }, ctxOf());
    assert.doesNotMatch(hit.text, MISSING_KEY_RE);
    assert.match(hit.text, /backlighting/);
    const miss = await tags.execute({ keyword: "no_such_tag_xyz" }, ctxOf());
    assert.doesNotMatch(miss.text, MISSING_KEY_RE);
    assert.match(miss.text, /没找到「no_such_tag_xyz」/);

    // 本地 /draw：LLM 第 1 轮查词，第 2 轮 draw 的 description 夹中文 → 机械拦截自纠，第 3 轮纯英文通过
    let step = 0;
    const retryNotes: string[] = [];
    const planned = await planLocalDraw({
      chatKey: "view-cjk",
      userText: "画一个逆光的少女",
      llmUrl: "http://127.0.0.1:8895",
      prompts: fish.prompts,
      tagsCsv: csvPath,
      store: new LocalDrawSessionStore(),
      fetchImpl: async (_url, init) => {
        step += 1;
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> };
        const last = body.messages.at(-1);
        if (step > 1 && last?.role === "user" && typeof last.content === "string") retryNotes.push(last.content);
        if (step === 1) return tagsToolResponse([{ id: "tc_tags", args: { keyword: "backlighting", category: "general" } }]);
        if (step === 2) return okToolResponse({ prompt: "1girl, solo, backlighting", description: "阳光下的海滩，女孩回头微笑" });
        return okToolResponse({ prompt: "1girl, solo, backlighting", description: "A girl looking back with a smile on a sunlit beach." });
      },
    });
    assert.equal(step, 3, "查词 → 中文 description 被拦 → 自纠通过");
    assert.match(planned.args.prompt, /backlighting/);
    assert.equal(retryNotes.some((note) => MISSING_KEY_RE.test(note)), false, `自纠回注不得含缺 key：${retryNotes.join(" | ")}`);
    assert.match(retryNotes.join("\n"), /description contains Chinese characters/, "自纠回注应点名 description 含中文");
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(csvDir, { recursive: true, force: true });
  }
});

test("新闻子代理 search 工具只传中心视图：零结果回执 0 缺少文案 key", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const fish = await openFish(bootFishOptions(new MemoryStorage(), mediaRoot, workspaceRoot) as never);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const spec = loadAgentBundle(AGENTS_ROOT, "news").tools.find((t) => t.name === "search")!;
    const tool = createNewsSearchTool({ searchKey: "sk-test", toolMessages: fish.prompts.messages }, spec, "news-scope-view")!;
    assert.ok(tool);
    const res = await tool.execute({ query: "不存在的新闻" }, ctxOf());
    assert.doesNotMatch(res.text, MISSING_KEY_RE);
    assert.ok(res.text.length > 0);
    assert.equal(createNewsSearchTool({ searchKey: "   ", toolMessages: {} }, spec, "k"), undefined, "空白 key 视同未配置");
  } finally {
    globalThis.fetch = realFetch;
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lookLocalDrawImage 只传 loadPrompts()：PNG 元数据与视觉描述 0 报错（簇 D 回退 key 拼写）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-subagent-views-look-"));
  mkdirSync(join(dir, "inbound"), { recursive: true });
  writeFileSync(join(dir, "inbound", "a.png"), makePngWithText([{ keyword: "prompt", text: "1girl, solo, silver hair" }]));
  try {
    const out = await lookLocalDrawImage({
      ref: "inbound/a.png",
      question: "发色与瞳色",
      allowedRefs: ["inbound/a.png"],
      mediaRoot: dir,
      llmUrl: "http://127.0.0.1:8895",
      prompts: loadPrompts(PROMPT_ROOT),
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "银发红瞳少女" } }] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    assert.match(out, /银发红瞳少女/);
    assert.match(out, /正向 Prompt：\n1girl, solo, silver hair/, "PNG 元数据随看图结果一并给出");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
