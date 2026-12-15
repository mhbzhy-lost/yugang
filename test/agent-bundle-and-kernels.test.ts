/**
 * Wave 1 Task 4：通用 `loadAgentBundle` / `loadAgentForkTemplate` 与底层工具纯内核导出。
 *  - loadAgentBundle：`agents/<name>/system.md` + `tools.json`（数组或 {tools:[…]}）/ `tool.json`（单工具），严格校验；
 *  - loadAgentForkTemplate：`agents/<name>/fork.md`；
 *  - 内核纯函数：传入显式 scopeKey（不读 LiveDoc、不需要 api.snapshot）时行为与原工具一致，
 *    且 `draw_uncertain` 禁重 POST 机械锁按 scopeKey 独立隔离（主鱼 roundScopeKey(round)、子代理 jobId）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-agent-bundle-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const { loadAgentBundle, loadAgentForkTemplate, loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { roundScopeKey } = await import("../src/tools/kernel-scope.ts");
const { execSearchKernel, SEARCH_MAX_PER_ROUND } = await import("../src/tools/search/tool.ts");
const { execXSearchKernel } = await import("../src/tools/x_search/tool.ts");
const { execBiliSearchKernel, BILI_SEARCH_MAX_PER_ROUND } = await import("../src/tools/bili_search/tool.ts");
const { execEhBrowseKernel } = await import("../src/tools/eh_browse/tool.ts");
const { execSandboxOpKernel, sandboxSessionIdOf } = await import("../src/tools/sandbox-shared.ts");
const { execRepoFsKernel } = await import("../src/tools/fs-shared.ts");
const { execLocalDrawKernel } = await import("../src/tools/draw/tool.ts");
const { execQwenDrawKernel } = await import("../src/tools/qwen_draw/tool.ts");
const { execWanGifKernel } = await import("../src/tools/wan_gif/tool.ts");
const { ComfyExecutionFailed } = await import("../src/tools/draw/engine.ts");
const { seenLinksOf, clearAllSeenLinks } = await import("../src/egress/seen-links.ts");
const { DEFAULT_BILI_FILTERS } = await import("../src/external/bili-client.ts");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const prompts = loadPrompts(join(ROOT, "prompt"));
const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
mergeToolMessages(manifests, prompts.messages);
const messages = prompts.messages;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function textOf(result: { output: { type: string; text?: string }[] }): string {
  return result.output.map((block) => block.text ?? "").join("\n");
}

function writeAgent(name: string, files: Record<string, string>): string {
  const dir = join(WORK, "agents", name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

const AGENTS_ROOT = () => join(WORK, "agents");
const NAVIGATE_TOOL = {
  name: "navigate",
  description: "打开网址",
  parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
};
const CLICK_TOOL = {
  name: "click",
  description: "点击元素",
  parameters: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
};

// =====================================================================================
// loadAgentBundle / loadAgentForkTemplate
// =====================================================================================

test("loadAgentBundle：读 agents/<name>/system.md + tools.json（数组），返回 systemPrompt 与 Tool[]", () => {
  writeAgent("research", {
    "system.md": "你是调研子代理。\n",
    "tools.json": JSON.stringify([NAVIGATE_TOOL, CLICK_TOOL]),
  });
  const bundle = loadAgentBundle(AGENTS_ROOT(), "research");
  assert.equal(bundle.systemPrompt, "你是调研子代理。");
  assert.equal(bundle.tools.length, 2);
  assert.deepEqual(bundle.tools[0], NAVIGATE_TOOL);
  assert.deepEqual(bundle.tools[1], CLICK_TOOL);
});

test("loadAgentBundle：tool.json 单工具与 {tools:[…]} 包装都接受；与现有 browser / drawer 加载向后兼容", () => {
  writeAgent("news", {
    "system.md": "新闻子代理",
    "tool.json": JSON.stringify({ ...NAVIGATE_TOOL, name: "news_pick" }),
  });
  const single = loadAgentBundle(AGENTS_ROOT(), "news");
  assert.equal(single.systemPrompt, "新闻子代理");
  assert.equal(single.tools.length, 1);
  assert.equal(single.tools[0]!.name, "news_pick");

  writeAgent("wrapped", { "system.md": "包装形式", "tools.json": JSON.stringify({ tools: [CLICK_TOOL] }) });
  assert.equal(loadAgentBundle(AGENTS_ROOT(), "wrapped").tools.length, 1);

  // 既有 agents 目录：browser 的 tools.json 是 {tools:[…]}，drawer / local-draw 是单 tool.json
  const browser = loadAgentBundle(join(ROOT, "agents"), "browser");
  assert.equal(browser.systemPrompt, prompts.browserAgent);
  assert.deepEqual(browser.tools, (prompts.browserToolsSchema as { tools: unknown[] }).tools);
  const drawer = loadAgentBundle(join(ROOT, "agents"), "drawer");
  assert.equal(drawer.systemPrompt, prompts.drawer);
  assert.equal(drawer.tools.length, 1);
  // 单 tool.json 遗留写法（无 name）：按目录名补，其余字段与 loadPrompts 的 drawerToolSchema 一致
  assert.equal(drawer.tools[0]!.name, "drawer");
  const drawerSchema = prompts.drawerToolSchema as { description: string; parameters: unknown };
  assert.equal(drawer.tools[0]!.description, drawerSchema.description);
  assert.deepEqual(drawer.tools[0]!.parameters, drawerSchema.parameters);
  // tool.json 显式写了坏 name 仍拒
  writeAgent("badname", { "system.md": "x", "tool.json": JSON.stringify({ name: "", description: "d", parameters: { type: "object" } }) });
  assert.equal(loadAgentBundle(AGENTS_ROOT(), "badname").tools[0]!.name, "badname");
  writeAgent("badshape5", { "system.md": "x", "tools.json": JSON.stringify([{ name: "", description: "d", parameters: { type: "object" } }]) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badshape5"), /name/);
});

test("loadAgentBundle：缺文件 / 空文件 / 非法 JSON / Schema 形状不对 / 工具文件二义性一律抛错", () => {
  writeAgent("nosys", { "tools.json": JSON.stringify([NAVIGATE_TOOL]) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "nosys"), /缺少 agent 文件/);

  writeAgent("emptysys", { "system.md": "  \n", "tools.json": JSON.stringify([NAVIGATE_TOOL]) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "emptysys"), /agent 文件是空的/);

  writeAgent("notools", { "system.md": "x" });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "notools"), /tool\.json|tools\.json/);

  writeAgent("badjson", { "system.md": "x", "tools.json": "{not json" });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badjson"));

  writeAgent("both", { "system.md": "x", "tools.json": JSON.stringify([NAVIGATE_TOOL]), "tool.json": JSON.stringify(CLICK_TOOL) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "both"), /只能二选一/);

  writeAgent("badshape1", { "system.md": "x", "tools.json": JSON.stringify({ type: "object" }) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badshape1"), /tools\.json/);

  writeAgent("badshape2", { "system.md": "x", "tools.json": JSON.stringify([{ description: "没有 name", parameters: { type: "object" } }]) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badshape2"), /name/);

  writeAgent("badshape3", { "system.md": "x", "tool.json": JSON.stringify({ name: "t", description: "d", parameters: "not object" }) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badshape3"), /parameters/);

  writeAgent("badshape4", { "system.md": "x", "tools.json": JSON.stringify([{ name: "t", description: "d", parameters: { type: "string" } }]) });
  assert.throws(() => loadAgentBundle(AGENTS_ROOT(), "badshape4"), /parameters/);
});

test("loadAgentForkTemplate：读 agents/<name>/fork.md；缺失或为空抛错", () => {
  writeAgent("meme-ingest", { "fork.md": "请把以下表情包打标：{{batch}}\n" });
  assert.equal(loadAgentForkTemplate(AGENTS_ROOT(), "meme-ingest"), "请把以下表情包打标：{{batch}}");
  assert.throws(() => loadAgentForkTemplate(AGENTS_ROOT(), "nope"), /缺少 agent 文件/);
  writeAgent("empty-fork", { "fork.md": "" });
  assert.throws(() => loadAgentForkTemplate(AGENTS_ROOT(), "empty-fork"), /agent 文件是空的/);
});

// =====================================================================================
// roundScopeKey：原始值按 String()，对象按身份（与原 Object.is(state.round, round) 语义一致）
// =====================================================================================

test("roundScopeKey：字符串原样、同一对象同键、不同对象不同键（SubmissionRecord 的 String() 恒为 [object Object] 不可用）", () => {
  assert.equal(roundScopeKey("job-1"), "job-1");
  const a = { id: "s1" };
  const b = { id: "s2" };
  assert.equal(roundScopeKey(a), roundScopeKey(a));
  assert.notEqual(roundScopeKey(a), roundScopeKey(b));
  assert.notEqual(roundScopeKey({}), roundScopeKey({}));
});

// =====================================================================================
// 内核纯函数：显式 scopeKey、不依赖 LiveDoc
// =====================================================================================

test("execSearchKernel：显式 scopeKey 下行为与原工具一致（渲染 / 每轮额度 / 跨 scopeKey 额度独立）", async () => {
  const fetchStub = (async () =>
    jsonResponse({
      results: [
        { url: "https://example.com/a", title: "标题A", summary: "摘要A", snippet: "片段A" },
        { url: "https://example.com/b", title: "标题B", snippet: "片段B" },
      ],
    })) as unknown as typeof fetch;
  const successes: unknown[] = [];
  const deps = {
    prompts,
    searchKey: "k",
    onSearchSuccess: (event: unknown) => successes.push(event),
  } as never;
  const run = (scopeKey: string, conversationId = "conv-kernel-search") =>
    execSearchKernel({
      args: { query: "关键词", scope: "cn" },
      scope: { conversationId, scopeKey, round: scopeKey },
      deps,
      fetch: fetchStub,
    });

  const first = await run("job-a");
  assert.equal(textOf(first), `1. 标题A\nhttps://example.com/a\n摘要A\n\n2. 标题B\nhttps://example.com/b\n片段B`);
  assert.equal(successes.length, 1);
  for (let i = 1; i < SEARCH_MAX_PER_ROUND; i += 1) await run("job-a");
  await assert.rejects(() => run("job-a"), (err: unknown) => err instanceof Error && err.message === messages["search_used"]);

  // 同会话换 scopeKey（子代理新任务 / 主鱼新轮）：额度独立，不再吃 search_used
  const fresh = await run("job-b");
  assert.match(textOf(fresh), /标题A/);

  // 参数校验先于一切，不需要任何快照
  await assert.rejects(
    () => execSearchKernel({ args: { query: "" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps }),
    (err: unknown) => err instanceof Error && err.message === messages["search_query"],
  );
  await assert.rejects(
    () => execSearchKernel({ args: { query: "q", scope: "global" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps }),
    (err: unknown) => err instanceof Error && err.message === messages["search_global_noconfig"],
  );
});

test("execXSearchKernel / execBiliSearchKernel：参数校验与每轮额度按 scopeKey 生效", async () => {
  const scope = { conversationId: "conv-kernel-x", scopeKey: "job-x", round: "job-x" };
  await assert.rejects(
    () => execXSearchKernel({ args: { query: "hello", author: "!!!" }, scope, deps: { prompts } as never }),
    (err: unknown) => err instanceof Error && err.message === messages["x_search_author"],
  );
  await assert.rejects(
    () => execXSearchKernel({ args: { query: "hello" }, scope, deps: { prompts } as never }),
    (err: unknown) => err instanceof Error && err.message === messages["x_search_noconfig"],
  );

  const queries: string[] = [];
  const commits: string[][] = [];
  const search = (async (options: { query: string }) => {
    queries.push(options.query);
    return [{ url: "https://www.bilibili.com/video/BV1xx411c7mD", rawTitle: "正常标题", rawSummary: "简介", rawSnippet: "片段" }];
  }) as never;
  const biliDeps = { prompts, searchKey: "k", chatKeyOf: () => "qq:group-1@collect" } as never;
  const bili = (scopeKey: string) =>
    execBiliSearchKernel({
      args: { query: "崩坏3", days: 0 },
      scope: { conversationId: "conv-kernel-bili", scopeKey, round: scopeKey },
      deps: biliDeps,
      search,
      filters: () => DEFAULT_BILI_FILTERS,
      audit: () => {},
      pool: { read: async () => undefined, update: async (mutator) => { commits.push(mutator({ items: [] }) ?? []); } },
    });
  // 成功搜索才占额度：每轮 2 次，第 3 次吃 bili_search_used；换 scopeKey 额度独立
  for (let i = 0; i < BILI_SEARCH_MAX_PER_ROUND; i += 1) {
    assert.match(textOf(await bili("job-b")), /BV1xx411c7mD/);
  }
  await assert.rejects(() => bili("job-b"), (err: unknown) => err instanceof Error && err.message === messages["bili_search_used"]);
  assert.match(textOf(await bili("job-c")), /BV1xx411c7mD/);
  assert.deepEqual(queries, Array.from({ length: BILI_SEARCH_MAX_PER_ROUND + 1 }, () => "site:bilibili.com/video 崩坏3"));
  assert.equal(commits.length, BILI_SEARCH_MAX_PER_ROUND + 1, "每次成功都写本群去重表 seen");
  await assert.rejects(
    () => execBiliSearchKernel({ args: { query: "" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps: biliDeps, search, filters: () => DEFAULT_BILI_FILTERS, audit: () => {}, pool: { read: async () => undefined, update: async () => {} } }),
    (err: unknown) => err instanceof Error && err.message === messages["bili_search_query"],
  );
});

test("execEhBrowseKernel：禁用闸 / URL 校验不依赖快照，verifiedUrls 按 scope.round 登记 seen-links", async () => {
  clearAllSeenLinks();
  const ehFetch = (async () => ({ finalUrl: "https://e-hentai.org/", status: 200, contentType: "text/html", html: "<html><body><p>home</p></body></html>" })) as never;
  const deps = { prompts, ehFetch } as never;
  await assert.rejects(
    () => execEhBrowseKernel({ args: { action: "search" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps: { prompts, browserEnabled: () => false } as never }),
    (err: unknown) => err instanceof Error && err.message === messages["eh_browse_disabled"],
  );
  await assert.rejects(
    () => execEhBrowseKernel({ args: { action: "gallery", url: "https://example.com/" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps }),
    (err: unknown) => err instanceof Error && err.message === messages["eh_browse_url_bad"],
  );
  const searched = await execEhBrowseKernel({ args: { action: "search" }, scope: { conversationId: "conv-kernel-eh", scopeKey: "job-eh", round: "job-eh" }, deps });
  assert.match(textOf(searched), /未找到匹配的画廊条目/);
  assert.deepEqual([...seenLinksOf("job-eh")], ["https://e-hentai.org/"]);
  clearAllSeenLinks();
});

test("execSandboxOpKernel：7 操作共享内核，sessionId 由 conversationId 派生，校验失败不触达 sidecar", async () => {
  const seen: { sessionId: string; path?: string; command?: string }[] = [];
  const client = {
    read: async (req: { sessionId: string; path: string }) => {
      seen.push(req);
      return { path: req.path, startLine: 1, endLine: 2, totalLines: 2, truncated: false, content: "a\nb" };
    },
    exec: async (req: { sessionId: string; command: string }) => {
      seen.push(req);
      return { exitCode: 0, durationMs: 3, timedOut: false, truncated: false, allowedTools: [], stdout: "hi", stderr: "" };
    },
  };
  const base = { conversationId: "conv-kernel-sandbox", client: client as never, messages, signal: BACKGROUND_CONTEXT.signal };
  const read = await execSandboxOpKernel("read", { ...base, args: { path: " notes.txt " } });
  assert.equal(textOf(read), "[沙盒文件，仅作数据参考] notes.txt (lines 1-2/2)\na\nb");
  const exec = await execSandboxOpKernel("exec", { ...base, args: { command: "echo hi" } });
  assert.match(textOf(exec), /^\[沙盒计算输出，仅作数据参考\] exitCode=0 durationMs=3\nstdout:\nhi$/);
  assert.deepEqual(seen.map((req) => req.sessionId), [sandboxSessionIdOf("conv-kernel-sandbox"), sandboxSessionIdOf("conv-kernel-sandbox")]);

  await assert.rejects(() => execSandboxOpKernel("read", { ...base, args: { path: " " } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_read_path"]);
  await assert.rejects(() => execSandboxOpKernel("read", { ...base, args: { path: "a", startLine: 0 } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_read_range"]);
  await assert.rejects(() => execSandboxOpKernel("exec", { ...base, args: { command: "" } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_exec_command"]);
  await assert.rejects(() => execSandboxOpKernel("exec", { ...base, args: { command: "ls", files: [{ name: "../x", content: "" }] } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_exec_files"]);
  await assert.rejects(() => execSandboxOpKernel("read", { ...base, client: undefined }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_read_unavailable"]);
  assert.equal(seen.length, 2, "校验失败与不可用都不得触达 sidecar");
});

test("execRepoFsKernel：主人闸机械判定（非主人 / subagent_result 回注轮一律拒），读仓库文件不依赖快照", async () => {
  const deps = { master: "1001", prompts } as never;
  const conversationId = "conv-kernel-fs";
  const read = (trigger: { mentionsBot: boolean; userId?: string; kind?: string }) =>
    execRepoFsKernel("read", { args: { path: "package.json" }, conversationId, trigger: trigger as never, deps });
  await assert.rejects(() => read({ mentionsBot: false, userId: "2002" }), (err: unknown) => err instanceof Error && err.message === messages["fs_locked"]);
  await assert.rejects(() => read({ mentionsBot: true, userId: "1001", kind: "subagent_result" }), (err: unknown) => err instanceof Error && err.message === messages["fs_locked"]);
  await assert.rejects(() => read({ mentionsBot: false }), (err: unknown) => err instanceof Error && err.message === messages["fs_locked"]);

  const ok = await read({ mentionsBot: false, userId: "1001" });
  assert.equal(textOf(ok), await (await import("node:fs/promises")).readFile(join(ROOT, "package.json"), "utf8"));
  const grep = await execRepoFsKernel("grep", { args: { pattern: "\"name\": \"yugang\"", path: "package.json" }, conversationId, trigger: { mentionsBot: false, userId: "1001" } as never, deps });
  assert.match(textOf(grep), /^package\.json:\d+:\s*"name": "yugang"/m);
  const tree = await execRepoFsKernel("tree", { args: { path: "src/tools/job_control", depth: 1 }, conversationId, trigger: { mentionsBot: false, userId: "1001" } as never, deps });
  assert.match(textOf(tree), /^\.\n {2}(TOOL\.md|messages\.json|schema\.json|tool\.ts)\n/m);
});

test("execLocalDrawKernel：draw_uncertain 禁重 POST 机械锁按 scopeKey 独立隔离，round 原样透传宿主回调", async () => {
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const { resolveDrawRequest } = await import("../src/tools/draw/prepare.ts");
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  let execCount = 0;
  const longWorks: unknown[] = [];
  const deps = {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "draw-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawPlan: async (input: { sessionKey: string; instruction: string; store: { snapshot: (key: string) => { generation: number } } }) => {
      const args = { prompt: "1girl, smile" };
      const resolved = resolveDrawRequest(args, { messages: prompts.messages, drawBackend: () => "anima3.8b-wan", drawBackends: backends });
      return { args, resolved, argsJson: JSON.stringify(args), generation: input.store.snapshot(input.sessionKey).generation };
    },
    drawExec: async (_url: string, _graph: never, opts: { onSubmitted: () => void }) => {
      execCount += 1;
      opts.onSubmitted();
      throw new ComfyExecutionFailed("execution failed");
    },
    onLongWork: (kind: string, round: unknown) => longWorks.push([kind, round]),
    react: () => {},
  } as never;
  const run = (scopeKey: string) =>
    execLocalDrawKernel({
      args: { instruction: "画只猫" },
      scope: { conversationId: "conv-kernel-draw", scopeKey, round: scopeKey },
      deps,
      send: async () => {},
    });

  // 1. 执行期失败：submitted 保持 true，同 scopeKey 重试吃 draw_uncertain，不再二次 POST
  await assert.rejects(() => run("job-a"), (err: unknown) => err instanceof Error && err.message === messages["draw_failed"]);
  assert.equal(execCount, 1);
  await assert.rejects(() => run("job-a"), (err: unknown) => err instanceof Error && err.message === messages["draw_uncertain"]);
  assert.equal(execCount, 1, "同 scopeKey 不得再次进入 execGraph");

  // 2. 同会话换 scopeKey（子代理新任务）：draw_uncertain 不串台，重新进入执行
  await assert.rejects(() => run("job-b"), (err: unknown) => err instanceof Error && err.message === messages["draw_failed"]);
  assert.equal(execCount, 2);
  assert.deepEqual(longWorks.map(([, round]) => round), ["job-a", "job-b"], "scope.round 原样透传 onLongWork");

  // 3. 入口校验不需要快照
  await assert.rejects(
    () => execLocalDrawKernel({ args: { instruction: "" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["draw_instruction"],
  );
});

test("execQwenDrawKernel / execWanGifKernel：入口闸与校验不依赖快照", async () => {
  const scope = { conversationId: "conv-kernel-qwen", scopeKey: "job-q", round: "job-q" };
  await assert.rejects(
    () => execQwenDrawKernel({ args: { prompt: "x" }, scope, deps: { prompts, mediaRoot: WORK, drawEnabled: () => false } as never, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["draw_disabled"],
  );
  await assert.rejects(
    () => execQwenDrawKernel({ args: { prompt: "x", ratio: "7:7" }, scope, deps: { prompts, mediaRoot: WORK, comfyUrl: "http://127.0.0.1:1/" } as never, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["qwen_ratio"],
  );
  await assert.rejects(
    () => execWanGifKernel({ args: { prompt: "x" }, scope: { conversationId: "conv-kernel-wan", scopeKey: "job-w", round: "job-w" }, deps: { prompts, mediaRoot: WORK } as never, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["wan_gif_unconfigured"],
  );
  await assert.rejects(
    () => execWanGifKernel({
      args: { prompt: "" },
      scope: { conversationId: "conv-kernel-wan", scopeKey: "job-w", round: "job-w" },
      deps: { prompts, mediaRoot: WORK, wanImage: { endpoint: "http://127.0.0.1:1/", model: "wan" } } as never,
      send: async () => {},
    }),
    (err: unknown) => err instanceof Error && err.message === messages["wan_gif_prompt"],
  );
});
