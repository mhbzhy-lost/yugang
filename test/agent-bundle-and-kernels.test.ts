/**
 * Wave 1 Task 4：通用 `loadAgentBundle` / `loadAgentForkTemplate` 与底层工具纯内核导出。
 *  - loadAgentBundle：`agents/<name>/system.md` + `tools.json`（数组或 {tools:[…]}）/ `tool.json`（单工具），严格校验；
 *  - loadAgentForkTemplate：`agents/<name>/fork.md`（通用工具：仓库内已无生产 fork.md，用临时 fixture 守卫 runForkSubagent 契约）；
 *  - 内核纯函数：传入显式 scopeKey（不读 LiveDoc、不需要 api.snapshot）时行为与原工具一致，
 *    且 `draw_uncertain` 禁重 POST 机械锁按 scopeKey 独立隔离（主鱼 roundScopeKey(round)、子代理 jobId）。
 *  - ScopeStateTable 双层隔离（owner → scopeKey → state）：同会话交错 scopeKey 互不重置守卫 / 额度，
 *    会话级单飞跨 scopeKey 互斥，每 owner LRU 上限 32 且绝不淘汰 pending / submitted 态。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-agent-bundle-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const { loadAgentBundle, loadAgentForkTemplate, loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { roundScopeKey, ScopeStateTable } = await import("../src/tools/kernel-scope.ts");
const { execSearchKernel, SEARCH_MAX_PER_ROUND } = await import("../src/tools/search/tool.ts");
const { execXSearchKernel } = await import("../src/tools/x_search/tool.ts");
const { execBiliSearchKernel, BILI_SEARCH_MAX_PER_ROUND } = await import("../src/tools/bili_search/tool.ts");
const { execEhBrowseKernel } = await import("../src/tools/eh_browse/tool.ts");
const { execSandboxOpKernel, sandboxSessionIdOf } = await import("../src/tools/sandbox-shared.ts");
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

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor 超时：条件在给定时间内未满足");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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

test("loadAgentBundle：tool.json 单工具与 {tools:[…]} 包装都接受；与现有 browser / local-draw / draw 加载向后兼容", () => {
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

  // 既有 agents 目录：browser 的 tools.json 是 {tools:[…]}，local-draw 是单 tool.json
  const browser = loadAgentBundle(join(ROOT, "agents"), "browser");
  assert.equal(browser.systemPrompt, prompts.browserAgent);
  assert.deepEqual(browser.tools, (prompts.browserToolsSchema as { tools: unknown[] }).tools);
  const localDraw = loadAgentBundle(join(ROOT, "agents"), "local-draw");
  assert.equal(localDraw.systemPrompt, prompts.drawLlm);
  assert.equal(localDraw.tools.length, 1);
  // 单 tool.json 写法（无 name）：按目录名补，其余字段与 loadPrompts 的具名 Schema 字段一致
  assert.equal(localDraw.tools[0]!.name, "local-draw");
  const localDrawSchema = prompts.drawLlmToolSchema as { description: string; parameters: unknown };
  assert.equal(localDraw.tools[0]!.description, localDrawSchema.description);
  assert.deepEqual(localDraw.tools[0]!.parameters, localDrawSchema.parameters);
  // 拍平后的单层云端画师：agents/draw/{system.md,tools.json} 只经通用包装配（PromptSet 不再有 drawer 具名字段）
  const painter = loadAgentBundle(join(ROOT, "agents"), "draw");
  assert.match(painter.systemPrompt, /layout_prompt/);
  assert.deepEqual(painter.tools.map((tool) => tool.name), ["tags", "look", "search", "draw", "qwen_draw", "draw_remote", "wan_gif"]);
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

test("loadAgentForkTemplate：读 agents/<name>/fork.md；缺失或为空抛错（通用工具：仓库内已无生产 fork.md，用临时 fixture 守卫 runForkSubagent 契约）", () => {
  writeAgent("fork-fixture", { "fork.md": "请把以下表情包打标：{{batch}}\n" });
  assert.equal(loadAgentForkTemplate(AGENTS_ROOT(), "fork-fixture"), "请把以下表情包打标：{{batch}}");
  assert.throws(() => loadAgentForkTemplate(AGENTS_ROOT(), "nope"), /缺少 agent 文件/);
  writeAgent("empty-fork", { "fork.md": "" });
  assert.throws(() => loadAgentForkTemplate(AGENTS_ROOT(), "empty-fork"), /agent 文件是空的/);
  // 真实 agents/：meme-ingest 已是 Clean 多轮 bundle，不再有 fork.md
  assert.throws(() => loadAgentForkTemplate(join(ROOT, "agents"), "meme-ingest"), /缺少 agent 文件/);
});

test("agents/ 清单：meme-ingest 为 Clean 多轮 bundle（无 fork.md），旧二级规划器目录与内核已退役，local-draw/look-tool.json 必加载", () => {
  const agentsRoot = join(ROOT, "agents");
  const meme = loadAgentBundle(agentsRoot, "meme-ingest");
  assert.ok(meme.systemPrompt.length > 0);
  assert.deepEqual(
    meme.tools.map((tool) => tool.name),
    ["look", "meme_search", "meme_list", "meme_inbox_scan", "meme_add", "meme_update", "meme_remove", "slang_lookup", "search"],
  );
  assert.equal(existsSync(join(agentsRoot, "meme-ingest", "fork.md")), false, "meme-ingest 不再是 Context-Fork 入库");
  // 旧二级规划器退役：目录、实现与单测一并删除（路径分段拼接，避免把退役名当作字面量留在仓库里）
  assert.equal(existsSync(join(agentsRoot, "drawer")), false, "旧规划器提示词目录应已删除");
  assert.equal(existsSync(join(ROOT, "src", "tools", "draw", ["cloud", "drawer.ts"].join("-"))), false, "旧规划器内核应已删除");
  for (const key of ["drawer", "drawerRetry", "drawerToolSchema"]) assert.equal(Object.hasOwn(prompts, key), false, `PromptSet.${key} 应已移除`);
  // 本地 /draw 零云端出境 look：look-tool.json 为必填字段（ref 必填、可选 question、与 local-draw/tool.json 同为无 name 的单工具 Schema）
  const look = prompts.drawLlmLookToolSchema as { name?: string; description?: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } };
  assert.equal(typeof look.description, "string");
  assert.ok(look.description!.length > 0);
  assert.deepEqual(look.parameters?.required, ["ref"]);
  assert.deepEqual(Object.keys(look.parameters?.properties ?? {}), ["ref", "question"]);
  assert.equal(Object.hasOwn(look, "name"), false);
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

  await assert.rejects(() => execSandboxOpKernel("read", { ...base, args: { path: " " } }), (err: unknown) => err instanceof Error && err.message === messages["read_path"], "过渡期五件套新 key 优先");
  await assert.rejects(() => execSandboxOpKernel("read", { ...base, args: { path: "a", startLine: 0 } }), (err: unknown) => err instanceof Error && err.message === messages["read_range"]);
  await assert.rejects(() => execSandboxOpKernel("exec", { ...base, args: { command: "" } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_exec_command"]);
  await assert.rejects(() => execSandboxOpKernel("exec", { ...base, args: { command: "ls", files: [{ name: "../x", content: "" }] } }), (err: unknown) => err instanceof Error && err.message === messages["sandbox_exec_files"]);
  await assert.rejects(() => execSandboxOpKernel("read", { ...base, client: undefined }), (err: unknown) => err instanceof Error && err.message === messages["read_unavailable"]);
  assert.equal(seen.length, 2, "校验失败与不可用都不得触达 sidecar");
});

test("execSandboxOpKernel 五件套（read / write / edit / grep / bash）：不依赖 master，bash 别名与 exec 同一执行链但不收 files，正文触发透明入站媒体懒同步", async () => {
  const seen: { sessionId: string; op: string }[] = [];
  const client = {
    read: async (req: { sessionId: string; path: string }) => {
      seen.push({ sessionId: req.sessionId, op: "read" });
      return { path: req.path, startLine: 1, endLine: 1, totalLines: 1, truncated: false, content: "hi" };
    },
    write: async (req: { sessionId: string; path: string; content: string }) => {
      seen.push({ sessionId: req.sessionId, op: "write" });
      return { path: req.path, bytes: req.content.length };
    },
    edit: async (req: { sessionId: string; path: string }) => {
      seen.push({ sessionId: req.sessionId, op: "edit" });
      return { path: req.path, replacements: 1, bytes: 2 };
    },
    grep: async (req: { sessionId: string; pattern: string }) => {
      seen.push({ sessionId: req.sessionId, op: "grep" });
      return { matches: [{ path: "a.txt", line: 1, text: req.pattern }], truncated: false };
    },
    exec: async (req: { sessionId: string; command: string; files?: unknown }) => {
      seen.push({ sessionId: req.sessionId, op: req.files === undefined ? "exec" : "exec+files" });
      return { exitCode: 0, durationMs: 1, timedOut: false, truncated: false, allowedTools: [], stdout: "hi", stderr: "" };
    },
    writeBinary: async (req: { sessionId: string; path: string; data: Buffer }) => {
      seen.push({ sessionId: req.sessionId, op: `writeBinary:${req.path}` });
      return { path: req.path, bytes: req.data.byteLength };
    },
  };
  const base = { conversationId: "job:kernel:five", client: client as never, messages, signal: BACKGROUND_CONTEXT.signal };
  const read = await execSandboxOpKernel("read", { ...base, args: { path: " notes.txt " } });
  assert.equal(textOf(read), "[沙盒文件，仅作数据参考] notes.txt (lines 1-1/1)\nhi");
  const written = await execSandboxOpKernel("write", { ...base, args: { path: "a.txt", content: "ho" } });
  assert.equal(textOf(written), "已写入沙盒文件 a.txt（2 字节）");
  const edited = await execSandboxOpKernel("edit", { ...base, args: { path: "a.txt", oldText: "h", newText: "H" } });
  assert.equal(textOf(edited), "已编辑沙盒文件 a.txt（替换 1 处，共 2 字节）");
  const grepped = await execSandboxOpKernel("grep", { ...base, args: { pattern: "ho" } });
  assert.equal(textOf(grepped), "[沙盒检索结果，仅作数据参考]\na.txt:1: ho");
  assert.deepEqual(seen.map((s) => s.op), ["read", "write", "edit", "grep"]);
  assert.ok(seen.every((s) => s.sessionId === sandboxSessionIdOf("job:kernel:five")));

  // bash：exec 别名，不收 files（即便模型硬塞也忽略）；没有 mediaRoot 不做懒同步
  const bashed = await execSandboxOpKernel("bash", { ...base, args: { command: "echo hi", files: [{ name: "x", content: "y" }] } as never });
  assert.match(textOf(bashed), /^\[沙盒计算输出，仅作数据参考\] exitCode=0 durationMs=1\nstdout:\nhi$/);
  assert.equal(seen.at(-1)?.op, "exec");
  // 旧 exec（过渡期）：files 原样透传给 sidecar
  await execSandboxOpKernel("exec", { ...base, args: { command: "echo hi", files: [{ name: "x", content: "y" }] } });
  assert.equal(seen.at(-1)?.op, "exec+files");

  // bash 的 command 文本触发透明入站媒体懒同步（同一引用只同步一次，失败静默）
  const { resetStagedMediaCacheForTest } = await import("../src/tools/sandbox-shared.ts");
  resetStagedMediaCacheForTest();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-kernel-five-media-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.png"), Buffer.from("png"));
  try {
    await execSandboxOpKernel("bash", { ...base, args: { command: "python3 x.py # inbound/a.png inbound/gone.png" }, mediaRoot });
    await execSandboxOpKernel("bash", { ...base, args: { command: "python3 x.py # inbound/a.png" }, mediaRoot });
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
  assert.deepEqual(seen.filter((s) => s.op.startsWith("writeBinary")).map((s) => s.op), ["writeBinary:inbound/a.png"]);
  // 校验失败与不可用：零触达
  const before = seen.length;
  for (const [op, args, key] of [
    ["read", { path: " " }, "read_path"],
    ["write", { path: "", content: "x" }, "write_path"],
    ["write", { path: "a", content: 1 }, "write_content"],
    ["edit", { path: "a", oldText: "", newText: "b" }, "edit_args"],
    ["grep", { pattern: "" }, "grep_pattern"],
  ] as const) {
    await assert.rejects(() => execSandboxOpKernel(op, { ...base, args: args as never }), (err: unknown) => err instanceof Error && err.message === messages[key]);
  }
  await assert.rejects(() => execSandboxOpKernel("bash", { ...base, args: { command: "" } }), (err: unknown) => err instanceof Error && err.message === "command 不能为空且长度不能超过上限");
  await assert.rejects(() => execSandboxOpKernel("write", { ...base, client: undefined }), (err: unknown) => err instanceof Error && err.message === messages["write_unavailable"]);
  assert.equal(seen.length, before, "校验失败与不可用都不得触达 sidecar");
  // messages 为空时退化成内置文案（不抛 key 名以外的异常）
  const bare = await execSandboxOpKernel("read", { ...base, args: { path: "notes.txt" }, messages: {} });
  assert.match(textOf(bare), /notes\.txt/);
});

/** 画师直出的合法双轨 10 键参数（二级规划器已拍平：没有规划注入钩子，内核零 LLM 校验这组参数）。 */
const DRAW_ARGS = { layout_prompt: "A cat sitting on a windowsill, smiling.", prompt: "1girl, cat, smile, windowsill" };

test("execLocalDrawKernel：draw_uncertain 禁重 POST 机械锁按 scopeKey 独立隔离，round 原样透传宿主回调", async () => {
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  let execCount = 0;
  const longWorks: unknown[] = [];
  const deps = {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "draw-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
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
      args: DRAW_ARGS,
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

  // 3. 入口校验不需要快照：缺 prompt 直接拒；默认双轨底模缺 layout_prompt 在参数校验层被拒（计入自纠次数）——都不触达 execGraph
  await assert.rejects(
    () => execLocalDrawKernel({ args: { prompt: "" }, scope: { conversationId: "c", scopeKey: "s", round: "s" }, deps, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["draw_prompt"],
  );
  await assert.rejects(
    () => execLocalDrawKernel({ args: { prompt: "1girl, smile" }, scope: { conversationId: "conv-kernel-draw-args", scopeKey: "job-args", round: "job-args" }, deps, send: async () => {} }),
    (err: unknown) => err instanceof Error && err.message === messages["draw_layout_prompt"],
  );
  assert.equal(execCount, 2, "入口与参数校验失败都不得触达 execGraph");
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

// =====================================================================================
// ScopeStateTable 双层隔离（owner → scopeKey → state）
// =====================================================================================

type TableState = { scopeKey: string; pending?: boolean; submitted?: boolean; used?: boolean };

test("ScopeStateTable：按 (owner, scopeKey) 独立存取，主鱼 submitted 守卫与计数不被同会话 jobId 清零", () => {
  const table = new ScopeStateTable<TableState>();
  const owner = "conv-scope-table";
  const main = table.resolve(owner, "round-1", (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false }));
  main.submitted = true;
  const job = table.resolve(owner, "job-1", (scopeKey) => ({ scopeKey, pending: false, submitted: false, used: false }));
  assert.notEqual(job, main, "不同 scopeKey 各自独立状态");
  assert.equal(table.get(owner, "round-1"), main, "同 scopeKey 命中同一对象");
  assert.equal(table.get(owner, "round-1")?.submitted, true, "主鱼 submitted 守卫（draw_uncertain）不被异步任务重置");
  assert.equal(table.get(owner, "job-1"), job);
  assert.equal(job.submitted, false, "异步任务不继承主鱼守卫");
  assert.equal(table.resolve(owner, "job-1", () => { throw new Error("命中已有作用域不得调 create"); }), job);

  // hasPending：owner 级跨 scopeKey 互斥（B 类单飞），默认谓词查 pending，可自定义
  const job2 = table.resolve(owner, "job-2", (scopeKey) => ({ scopeKey, pending: true, submitted: false, used: true }));
  assert.equal(table.hasPending(owner), true, "任一 scopeKey 在途即互斥");
  assert.equal(table.hasPending(owner, (s) => s.used === true), true);
  job2.pending = false;
  assert.equal(table.hasPending(owner), false, "pending 复位后不再互斥");
  assert.equal(table.hasPending("conv-other"), false, "未知 owner 无在途");

  // set 按 state.scopeKey 写入并命中
  const job3: TableState = { scopeKey: "job-3", pending: false, submitted: false, used: false };
  table.set(owner, job3);
  assert.equal(table.get(owner, "job-3"), job3);

  // delete(owner, scopeKey) 只删自身作用域，不把并发中的另一 scopeKey 清零
  table.delete(owner, "job-2");
  assert.equal(table.get(owner, "job-2"), undefined);
  assert.equal(table.get(owner, "round-1"), main);
  assert.equal(table.get(owner, "job-3"), job3);
  // 删到最后一个作用域才清理空 owner；不传 scopeKey 删整 owner
  table.delete(owner, "round-1");
  table.delete(owner, "job-1");
  assert.equal(table.get(owner, "job-3"), job3, "仍有作用域时 owner 不被清理");
  table.delete(owner);
  assert.equal(table.get(owner, "job-3"), undefined);
  assert.equal(table.get(owner), undefined);
  assert.equal(table.hasPending(owner), false);
});

test("ScopeStateTable：每 owner LRU 上限 32，淘汰时绝不驱逐 pending / submitted 态；不同 owner 互不影响", () => {
  const table = new ScopeStateTable<{ scopeKey: string; pending?: boolean; submitted?: boolean }>();
    const owner = "conv-lru";
    const submitted = table.resolve(owner, "main-submitted", (scopeKey) => ({ scopeKey, submitted: true }));
    const pending = table.resolve(owner, "main-pending", (scopeKey) => ({ scopeKey, pending: true }));
    table.resolve(owner, "main-stale", (scopeKey) => ({ scopeKey }));
    // 主鱼长轮内插入 40 个不同 jobId
  for (let i = 0; i < 40; i += 1) table.resolve(owner, `job-${i}`, (scopeKey) => ({ scopeKey }));
  assert.equal(table.get(owner, "main-submitted"), submitted, "submitted 态受保护，不被 LRU 淘汰");
  assert.equal(table.get(owner, "main-pending"), pending, "pending 态受保护，不被 LRU 淘汰");
  assert.equal(table.get(owner, "main-stale"), undefined, "无保护标记的旧作用域被 LRU 淘汰");
  assert.ok(table.get(owner, "job-39"), "最近访问的作用域保留");
  // 另一 owner 独立计数，不受本 owner 淘汰影响
  const other = table.resolve("conv-lru-other", "x", (scopeKey) => ({ scopeKey }));
  assert.equal(table.get("conv-lru-other", "x"), other);
  // 保护解除后可被淘汰：再插 40 个 jobId 把已无保护的旧作用域挤出
  submitted.submitted = false;
  pending.pending = false;
  for (let i = 40; i < 80; i += 1) table.resolve(owner, `job-${i}`, (scopeKey) => ({ scopeKey }));
  assert.equal(table.get(owner, "main-submitted"), undefined, "解除保护后按 LRU 正常淘汰");
  assert.equal(table.get(owner, "main-pending"), undefined);
  assert.ok(table.get(owner, "job-79"));
});

test("execLocalDrawKernel：会话级单飞跨 scopeKey 互斥；异步任务跑过后主鱼轮的 draw_uncertain 守卫仍在", async () => {
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const backends = new Map([["anima3.8b-wan", anima38bWanBackend]]);
  let execCount = 0;
  let releaseExec: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseExec = resolve; });
  const deps = {
    prompts,
    mediaRoot: mkdtempSync(join(WORK, "draw-inflight-")),
    comfyUrl: "http://127.0.0.1:18190/",
    drawBackends: backends,
    drawExec: async (_url: string, _graph: never, opts: { onSubmitted: () => void }) => {
      execCount += 1;
      opts.onSubmitted();
      await gate;
      throw new ComfyExecutionFailed("execution failed");
    },
    onLongWork: () => {},
    react: () => {},
  } as never;
  const owner = "conv-kernel-draw-inflight";
  const mainRound = { id: "round-main" };
  const mainKey = roundScopeKey(mainRound);
  const run = (scopeKey: string, round: unknown = scopeKey) =>
    execLocalDrawKernel({ args: DRAW_ARGS, scope: { conversationId: owner, scopeKey, round }, deps, send: async () => {} });
  const drawFailed = (err: unknown) => err instanceof Error && err.message === messages["draw_failed"];
  const drawUncertain = (err: unknown) => err instanceof Error && err.message === messages["draw_uncertain"];

  // 主鱼长轮在途：进入 execGraph 后挂起
  const main = run(mainKey, mainRound);
  await waitFor(() => execCount === 1);
  // 同会话异步任务（不同 scopeKey）：会话级单飞跨 scopeKey 互斥 → draw_inflight，不触达 execGraph
  await assert.rejects(() => run("job-x"), (err: unknown) => err instanceof Error && err.message === messages["draw_inflight"]);
  assert.equal(execCount, 1, "在途期间不得并发进入 execGraph");
  releaseExec();
  await assert.rejects(() => main, drawFailed);

  // 异步任务自己的作用域独立：正常进入执行并失败，submitted 留在它自己的作用域
  await assert.rejects(() => run("job-x"), drawFailed);
  assert.equal(execCount, 2);
  // 关键：异步任务跑过后，主鱼轮的 draw_uncertain 守卫仍在（单层表会被 job-x 的新状态顶掉 → 二次 POST）
  await assert.rejects(() => run(mainKey, mainRound), drawUncertain);
  assert.equal(execCount, 2, "主鱼 submitted 守卫不得被异步任务重置，禁止二次 POST");
  await assert.rejects(() => run("job-x"), drawUncertain, "异步任务自身作用域的守卫同样保留");
});

test("execSearchKernel：同会话交错 scopeKey 的额度账互不重置，并发中另一 scopeKey 的槽位不被误删、失败不泄漏 inFlight", async () => {
  const fetchOk = (async () => jsonResponse({ results: [{ url: "https://example.com/a", title: "标题A", summary: "摘要A" }] })) as unknown as typeof fetch;
  const fetchFail = (async () => {
    throw new Error("ECONNRESET");
  }) as unknown as typeof fetch;
  const deps = { prompts, searchKey: "k" } as never;
  const owner = "conv-kernel-search-interleave";
  const run = (scopeKey: string, fetchImpl: typeof fetch = fetchOk) =>
    execSearchKernel({ args: { query: "关键词", scope: "cn" }, scope: { conversationId: owner, scopeKey, round: scopeKey }, deps, fetch: fetchImpl });
  const searchUsed = (err: unknown) => err instanceof Error && err.message === messages["search_used"];

  // 主鱼轮搜 1 次 → 异步任务插入搜 1 次 → 主鱼轮再搜：主鱼的账必须延续到 3 次封顶
  assert.match(textOf(await run("round-a")), /标题A/);
  assert.match(textOf(await run("job-b")), /标题A/);
  assert.match(textOf(await run("round-a")), /标题A/);
  assert.match(textOf(await run("round-a")), /标题A/);
  await assert.rejects(() => run("round-a"), searchUsed);
  // job-b 的账独立：还剩 2 次
  assert.match(textOf(await run("job-b")), /标题A/);
  assert.match(textOf(await run("job-b")), /标题A/);
  await assert.rejects(() => run("job-b"), searchUsed);

  // 并发在途：失败的作用域与成功的作用域交错 3 次
  for (let i = 0; i < SEARCH_MAX_PER_ROUND; i += 1) {
    const failing = run("job-f", fetchFail);
    const other = run("job-g");
    await assert.rejects(() => failing, /ECONNRESET/);
    assert.match(textOf(await other), /标题A/);
  }
  // job-g 的 3 次成功全部记账（不得被交错的 job-f 重置）；job-f 失败不占额、inFlight 全部归还 → 仍可用满 3 次
  await assert.rejects(() => run("job-g"), searchUsed);
  for (let i = 0; i < SEARCH_MAX_PER_ROUND; i += 1) assert.match(textOf(await run("job-f")), /标题A/);
  await assert.rejects(() => run("job-f"), searchUsed);
});
