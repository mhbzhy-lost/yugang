import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { AUTH_PATH, BROWSER_MEDIA_ROOT, DATA_HOME, MEDIA_ROOT, REPO_ROOT } from "../src/paths.ts";
import { clearAllSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createBashTool } from "../src/tools/bash/tool.ts";
import { createEditTool } from "../src/tools/edit/tool.ts";
import { createGrepTool } from "../src/tools/grep/tool.ts";
import { createReadTool } from "../src/tools/read/tool.ts";
import { createWriteTool } from "../src/tools/write/tool.ts";
import { skipsSeenLinkHarvest, wrapSurfaceTool } from "../src/fish/tool-surface.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import {
  BASE_SANDBOX_TOOL_NAMES,
  SANDBOX_MAX_TRANSFER_BYTES,
  autoStageMediaForSandbox,
  destroySandboxScope,
  execSandboxOpKernel,
  exportSandboxFileToMedia,
  extractReferencedMediaPaths,
  isBlockedImportPath,
  isBlockedImportPathWithRoots,
  mainSandboxScopeOf,
  normalizeImportSource,
  resetStagedMediaCacheForTest,
  sandboxSessionIdOf,
  setStagedMediaClockForTest,
  subagentSandboxScopeOf,
  type ImportPathRoots,
} from "../src/tools/sandbox-shared.ts";
import { SAND_ROOT } from "../src/tools/fs-shared.ts";

function textOf(result: { output: { type: string; text?: string }[] }): string {
  return result.output.map((item) => item.text ?? "").join("\n");
}

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
/** installToolSurface 的默认单次工具超时（秒）：内核直测套同款包装时沿用。 */
const TOOL_TIMEOUT_MS = 30_000;

/** 含 NUL 字节的 PNG 样本（签名 + IHDR 长度 + 载荷），验证按原始字节导入。 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0x00, 0x42, 0x7f]);

/** 五件套（read / write / edit / grep / bash）的 factory：与 loader 同名登记。 */
const SANDBOX_FACTORIES = {
  read: createReadTool,
  write: createWriteTool,
  edit: createEditTool,
  grep: createGrepTool,
  bash: createBashTool,
} as const;

/**
 * 直接实例化五件套内核（主鱼面经 loader 注册的同一组 factory）：
 * 文案 = 中心 + 全部工具包 tool-messages（loader 喂给 dispatch_* 的子代理视图同款），每个工具显式套 installToolSurface
 * 的同款包装 wrapSurfaceTool（withToolTimeout → skipsSeenLinkHarvest 豁免 → 轮内 secrets 收割），
 * 与经主鱼面触达时走同一条包装层，不因直接调 factory 而静默绕过超时 / 外链不洗白 / 身份闸。
 */
function makeSandboxTools(
  t: test.TestContext,
  options: { sandboxUrl?: string; sandboxClient?: SandboxClient; master?: string; triggerUserId?: number; roundMediaRefs?: readonly string[] } = {},
) {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-sb-kernel-media-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const deps = {
    prompts,
    mediaRoot,
    ...(options.master === undefined ? {} : { master: options.master }),
    triggerOf: () => ({ mentionsBot: true, userId: options.triggerUserId ?? 99999, kind: "answer" as const }),
    ...(options.sandboxUrl !== undefined ? { sandboxUrl: options.sandboxUrl } : {}),
    ...(options.sandboxClient !== undefined ? { sandboxClient: options.sandboxClient } : {}),
    ...(options.roundMediaRefs !== undefined ? { roundMediaRefsOf: () => options.roundMediaRefs } : {}),
  };
  const toolTimeoutMessage = prompts.messages["tool_timeout"] ?? "tool_timeout";
  const tools = new Map<string, ToolRegistration>();
  for (const [name, create] of Object.entries(SANDBOX_FACTORIES)) {
    tools.set(name, wrapSurfaceTool(create(manifests.get(name)!, deps as never), TOOL_TIMEOUT_MS, toolTimeoutMessage));
  }
  return { tools, prompts, mediaRoot };
}

/** 直测内核用的最小 api：LiveDoc 快照给出本轮轮标识（主人闸 / 配额 / seen-links 都按它）。 */
function kernelApi(conversationId = "conv-sandbox-kernel", round: unknown = { id: "round-sandbox-kernel" }) {
  return {
    conversationId,
    callId: "c-kernel",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
  } as never;
}

/** 直接执行一条工具调用，按 pi.tool-result 同形状归一为 { toolName, isError, text }（抛错 = isError）。 */
async function callKernel(tool: ToolRegistration, args: Record<string, unknown>, api: unknown) {
  try {
    const result = (await tool.execute(args as never, api as never, ctx)) as { output: { type: string; text?: string }[] };
    return { toolName: tool.name, isError: false, text: textOf(result) };
  } catch (error) {
    return { toolName: tool.name, isError: true, text: error instanceof Error ? error.message : String(error) };
  }
}

/** 真实 openFish（未注入 sandboxClient：五件套在主鱼面注册但 fail closed）：只用于验证 say_words 出口拦截等必须经主鱼轮的行为。 */
function makeFish(t: test.TestContext) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-sb-media-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-sb-ws-"));
  t.after(() => {
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  const outbox: string[] = [];

  const fishPromise = openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot,
    master: "10001",
    emit: (_id, payload) => {
      outbox.push(payload.items.join("|"));
    },
    react: () => {},
  });

  return { faux, outbox, fishPromise, mediaRoot, model: { provider: faux.provider.id, modelId: faux.models[0].id } };
}

function makeStubClient(overrides: Partial<SandboxClient> = {}): SandboxClient {
  return {
    exec: async (req) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: `ran:${req.command}\n`,
      stderr: "",
      truncated: false,
      durationMs: 5,
      allowedTools: ["python3"],
    }),
    read: async (req) => ({
      path: req.path,
      content: "print(42)\n",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
    }),
    write: async (req) => ({ path: req.path, bytes: Buffer.byteLength(req.content, "utf8") }),
    edit: async (req) => ({ path: req.path, replacements: 1, bytes: 12 }),
    grep: async () => ({
      matches: [{ path: "a.py", line: 1, text: "print(42)" }],
      truncated: false,
    }),
    writeBinary: async (req) => ({ path: req.path, bytes: req.data.byteLength }),
    readBinary: async (req) => ({ path: req.path, data: Buffer.alloc(0), bytes: 0 }),
    ...overrides,
  };
}

async function collectToolResults(root: { context: (c: typeof ctx) => Promise<{ entries: readonly { kind: string; model?: unknown }[] }> }) {
  const view = await root.context(ctx);
  return view.entries
    .filter((e) => e.kind === "pi.tool-result")
    .flatMap((e) => (Array.isArray(e.model) ? e.model : [e.model]))
    .map((raw) => {
      const m = (raw ?? {}) as {
        toolName?: string;
        name?: string;
        isError?: boolean;
        content?: string | readonly { type?: string; text?: string }[];
      };
      const text =
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((c) => c.text ?? "").join("\n")
            : JSON.stringify(m);
      return {
        toolName: m.toolName ?? m.name ?? "",
        isError: Boolean(m.isError),
        text,
      };
    });
}

test("sandboxSessionIdOf 生成 32 位小写十六进制哈希且不含原始群号", () => {
  const id1 = sandboxSessionIdOf("group:123456789");
  const id2 = sandboxSessionIdOf("group:987654321");
  assert.match(id1, /^[a-f0-9]{32}$/);
  assert.notEqual(id1, id2);
  assert.ok(!id1.includes("123456789"));
});

test("作用域键：主鱼 conv:<id> 与子代理 job:<agent>:<id> 派生不同 sessionId，与裸 id 互不相等", () => {
  const main = mainSandboxScopeOf("42");
  const job = subagentSandboxScopeOf("research", "job-1");
  assert.equal(main, "conv:42");
  assert.equal(job, "job:research:job-1");
  const a = sandboxSessionIdOf(main);
  const b = sandboxSessionIdOf(job);
  const bare = sandboxSessionIdOf("42");
  for (const id of [a, b, bare]) assert.match(id, /^[a-f0-9]{32}$/);
  assert.notEqual(a, b);
  assert.notEqual(a, bare);
  assert.notEqual(b, bare);
  assert.ok(!a.includes("42") || a.length === 32);
  // 同一作用域键稳定；不同 agent / runId 各自独立
  assert.equal(sandboxSessionIdOf(subagentSandboxScopeOf("research", "job-1")), b);
  assert.notEqual(sandboxSessionIdOf(subagentSandboxScopeOf("research", "job-2")), b);
  assert.notEqual(sandboxSessionIdOf(subagentSandboxScopeOf("eh", "job-1")), b);
  assert.deepEqual([...BASE_SANDBOX_TOOL_NAMES], ["read", "write", "edit", "grep", "bash"]);
});

test("extractReferencedMediaPaths：只认 inbound / gen / eh / screenshots 下的单层引用，去重保序", () => {
  assert.deepEqual(
    extractReferencedMediaPaths("看 [图片#1 inbound/a.jpg] 和 gen/b.png，再次提到 inbound/a.jpg；screenshots/1700-deadbeef.png 也算"),
    ["inbound/a.jpg", "gen/b.png", "screenshots/1700-deadbeef.png"],
  );
  // 出口围栏目录与其它目录不算；父路径前缀不阻断词边界匹配（尽力而为，同步失败静默）
  assert.deepEqual(extractReferencedMediaPaths("sandbox/x.png browser/y.png meme-inbox/z.png avatars/a.png .env config/auth.json"), []);
  assert.deepEqual(extractReferencedMediaPaths("/tmp/inbound/a.jpg"), ["inbound/a.jpg"]);
  assert.deepEqual(extractReferencedMediaPaths(""), []);
});

test("透明入站媒体懒同步：同一引用每会话只 writeBinary 一次，文件不存在 / 非普通文件静默跳过，bash 正常继续", async (t) => {
  resetStagedMediaCacheForTest();
  const binaryWrites: Array<{ sessionId: string; path: string; bytes: number }> = [];
  const execs: string[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      binaryWrites.push({ sessionId: req.sessionId, path: req.path, bytes: req.data.byteLength });
      return { path: req.path, bytes: req.data.byteLength };
    },
    exec: async (req) => {
      execs.push(req.command);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ok\n", stderr: "", truncated: false, durationMs: 1, allowedTools: ["python3"] };
    },
  });
  const { tools, mediaRoot } = makeSandboxTools(t, { sandboxClient: stub });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.jpg"), PNG);
  writeFileSync(join(mediaRoot, "inbound", "b.png"), Buffer.from("bbbb"));
  const api = kernelApi("conv-stage");
  const sessionId = sandboxSessionIdOf(mainSandboxScopeOf("conv-stage"));

  // bash 的 command 文本提到两张图：各同步一次
  const b1 = await callKernel(tools.get("bash")!, { command: "python3 -c 'print(1)' # inbound/a.jpg inbound/b.png" }, api);
  assert.equal(b1.isError, false, b1.text);
  assert.deepEqual(binaryWrites.map((w) => w.path), ["inbound/a.jpg", "inbound/b.png"]);
  assert.ok(binaryWrites.every((w) => w.sessionId === sessionId));
  assert.equal(binaryWrites[0]?.bytes, PNG.byteLength, "按原始字节写入");

  // 第二次提到同一引用：命中缓存，零 writeBinary
  const b2 = await callKernel(tools.get("bash")!, { command: "python3 -c 'print(2)' # inbound/a.jpg" }, api);
  assert.equal(b2.isError, false, b2.text);
  assert.equal(binaryWrites.length, 2);
  // 文件不存在：静默跳过，bash 照常执行
  const b3 = await callKernel(tools.get("bash")!, { command: "python3 -c 'print(3)' # inbound/missing.jpg" }, api);
  assert.equal(b3.isError, false, b3.text);
  assert.equal(binaryWrites.length, 2);
  assert.deepEqual(execs, ["python3 -c 'print(1)' # inbound/a.jpg inbound/b.png", "python3 -c 'print(2)' # inbound/a.jpg", "python3 -c 'print(3)' # inbound/missing.jpg"]);

  // 非普通文件（目录）：静默跳过
  mkdirSync(join(mediaRoot, "inbound", "dir.png"), { recursive: true });
  const b4 = await callKernel(tools.get("bash")!, { command: "python3 -c 'print(4)' # inbound/dir.png" }, api);
  assert.equal(b4.isError, false, b4.text);
  assert.equal(binaryWrites.length, 2);

  // write 正文触发同步；edit 的 newText 触发同步；read / grep 不触发
  const w = await callKernel(tools.get("write")!, { path: "s.py", content: "open('inbound/c.png')" }, api);
  assert.equal(w.isError, false, w.text);
  writeFileSync(join(mediaRoot, "inbound", "c.png"), PNG);
  const e = await callKernel(tools.get("edit")!, { path: "s.py", oldText: "c.png", newText: "inbound/c.png" }, api);
  assert.equal(e.isError, false, e.text);
  assert.deepEqual(binaryWrites.map((x) => x.path), ["inbound/a.jpg", "inbound/b.png", "inbound/c.png"]);
  const r = await callKernel(tools.get("read")!, { path: "inbound/a.jpg" }, api);
  assert.equal(r.isError, false, r.text);
  const g = await callKernel(tools.get("grep")!, { pattern: "inbound/a.jpg" }, api);
  assert.equal(g.isError, false, g.text);
  assert.equal(binaryWrites.length, 3, "read / grep 不触发同步");
});

test("execSandboxOpKernel：write / edit 的透明懒同步下沉进内核（mediaRoot + mediaRefs），主鱼与子代理共用同一份同步，不再依赖薄包装各自调用", async (t) => {
  resetStagedMediaCacheForTest();
  const binaryWrites: string[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      binaryWrites.push(req.path);
      return { path: req.path, bytes: req.data.byteLength };
    },
  });
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-sb-kernel-stage-media-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "k.jpg"), PNG);
  writeFileSync(join(mediaRoot, "inbound", "m.png"), Buffer.from("mmmm"));
  const messages = { write_path: "path 不能为空", write_content: "content 必须是字符串", edit_path: "path 不能为空", edit_args: "参数不合法" };
  const base = { conversationId: "conv-kernel-stage", client: stub, messages, mediaRoot };

  // write：content 正文引用 + mediaRefs 一并同步
  await execSandboxOpKernel("write", { ...base, args: { path: "s.py", content: "open('inbound/k.jpg')" }, mediaRefs: ["inbound/m.png"] });
  assert.deepEqual(binaryWrites, ["inbound/m.png", "inbound/k.jpg"]);
  // edit：newText 引用；同会话同引用命中缓存不重传
  await execSandboxOpKernel("edit", { ...base, args: { path: "s.py", oldText: "k.jpg", newText: "inbound/k.jpg" } });
  assert.deepEqual(binaryWrites, ["inbound/m.png", "inbound/k.jpg"]);
  // 参数校验失败：不触达 sidecar、不同步
  await assert.rejects(() => execSandboxOpKernel("write", { ...base, args: { path: "", content: "inbound/m.png" } }), /path 不能为空/);
  assert.deepEqual(binaryWrites, ["inbound/m.png", "inbound/k.jpg"]);
  // 不传 mediaRoot：不同步（存量调用方零破坏）
  await execSandboxOpKernel("write", { ...base, mediaRoot: undefined, args: { path: "t.py", content: "inbound/zzz.png" } });
  assert.deepEqual(binaryWrites, ["inbound/m.png", "inbound/k.jpg"]);
});

test("透明入站媒体懒同步：封禁路径零 writeBinary、不抛宿主路径错误、bash 正常继续执行", async (t) => {
  resetStagedMediaCacheForTest();
  const binaryWrites: string[] = [];
  const execs: string[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      binaryWrites.push(req.path);
      return { path: req.path, bytes: req.data.byteLength };
    },
    exec: async (req) => {
      execs.push(req.command);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ok\n", stderr: "", truncated: false, durationMs: 1, allowedTools: [] };
    },
  });
  const { tools, mediaRoot } = makeSandboxTools(t, {
    sandboxClient: stub,
    // 本轮附图里混入绝对路径与 .. 逃逸：在触达 sidecar 之前就被过滤
    roundMediaRefs: ["/etc/passwd", "inbound/../../etc/passwd", "inbound/.env", "inbound/ok.png"],
  });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  // 媒体根内的软链指向封禁目标：realpath 复核一律拒绝
  symlinkSync(join(REPO_ROOT, ".env"), join(mediaRoot, "inbound", "leak.env"));
  symlinkSync(AUTH_PATH, join(mediaRoot, "inbound", "auth.json"));
  symlinkSync(join(REPO_ROOT, "var", "cliproxyapi"), join(mediaRoot, "inbound", "cpa"));
  symlinkSync(SAND_ROOT, join(mediaRoot, "inbound", "draft"));
  symlinkSync(join(DATA_HOME, "fish.db"), join(mediaRoot, "inbound", "db"));
  symlinkSync("/etc/passwd", join(mediaRoot, "inbound", "passwd"));
  writeFileSync(join(mediaRoot, "inbound", "ok.png"), PNG);
  const api = kernelApi("conv-stage-blocked");

  const r = await callKernel(
    tools.get("bash")!,
    { command: "python3 -c 'print(1)' # inbound/leak.env inbound/auth.json inbound/cpa inbound/draft inbound/db inbound/passwd inbound/.env" },
    api,
  );
  assert.equal(r.isError, false, `bash 必须正常继续：${r.text}`);
  assert.doesNotMatch(r.text, /leak|auth\.json|cliproxyapi|yugang|fish\.db|passwd|\/etc|不存在|不允许/);
  assert.deepEqual(binaryWrites, ["inbound/ok.png"], "只有合法的 ok.png 被同步，封禁 / 逃逸引用零 writeBinary");
  assert.deepEqual(execs.length, 1);
});

test("五件套 100% 经 HTTP 发往 sidecar：零宿主 shell、零宿主仓库 / 草稿区写入；未配 master 照样注册可用", async (t) => {
  const calls: string[] = [];
  const stub: SandboxClient = {
    exec: async (req) => {
      calls.push(`exec:${req.command}`);
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ran\n", stderr: "", truncated: false, durationMs: 1, allowedTools: ["ls"] };
    },
    read: async (req) => {
      calls.push(`read:${req.path}`);
      return { path: req.path, content: "x\n", totalLines: 1, startLine: 1, endLine: 1, truncated: false };
    },
    write: async (req) => {
      calls.push(`write:${req.path}`);
      return { path: req.path, bytes: req.content.length };
    },
    edit: async (req) => {
      calls.push(`edit:${req.path}`);
      return { path: req.path, replacements: 1, bytes: 3 };
    },
    grep: async (req) => {
      calls.push(`grep:${req.pattern}`);
      return { matches: [], truncated: false };
    },
    writeBinary: async (req) => ({ path: req.path, bytes: req.data.byteLength }),
    readBinary: async (req) => ({ path: req.path, data: Buffer.alloc(0), bytes: 0 }),
  };
  // 不配 master：五件套照样注册（群聊与私聊同权）
  const { tools, prompts } = makeSandboxTools(t, { sandboxClient: stub });
  const api = kernelApi("conv-http-only");
  const sid = sandboxSessionIdOf(mainSandboxScopeOf("conv-http-only"));
  const seenSessionIds = new Set<string>();
  const spy: SandboxClient = new Proxy(stub, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (req: { sessionId: string }) => {
        seenSessionIds.add(req.sessionId);
        return (value as (r: unknown) => unknown)(req);
      };
    },
  });
  const spied = makeSandboxTools(t, { sandboxClient: spy });
  for (const [name, args] of [
    ["write", { path: "notes.txt", content: "hi" }],
    ["read", { path: "notes.txt" }],
    ["edit", { path: "notes.txt", oldText: "hi", newText: "ho" }],
    ["grep", { pattern: "ho" }],
    ["bash", { command: "ls" }],
  ] as const) {
    const r = await callKernel(spied.tools.get(name)!, args, api);
    assert.equal(r.isError, false, `${name}：${r.text}`);
  }
  assert.deepEqual([...seenSessionIds], [sid], "五件套全部落在同一 conv:<id> 作用域 sessionId");
  assert.deepEqual(calls, ["write:notes.txt", "read:notes.txt", "edit:notes.txt", "grep:ho", "exec:ls"]);
  // 宿主侧：仓库根与草稿区都没有落下任何文件
  assert.equal(existsSync(join(REPO_ROOT, "notes.txt")), false);
  assert.equal(existsSync(join(SAND_ROOT, "notes.txt")), false);
  // 回执文案来自各自包的 messages.json（死文案审查按字面量引用）
  assert.match(prompts.messages["read_unavailable"], /隔离工作区/);
  assert.match(prompts.messages["bash_unavailable"], /隔离工作区/);
  // 没有客户端：零 sidecar 触达，unavailable 回执
  const none = makeSandboxTools(t);
  for (const [name, args] of [
    ["write", { path: "notes.txt", content: "hi" }],
    ["bash", { command: "ls" }],
  ] as const) {
    const r = await callKernel(none.tools.get(name)!, args, kernelApi("conv-http-none"));
    assert.equal(r.isError, true);
    assert.match(r.text, /隔离工作区当前不可用/);
  }
});

test("bash 不暴露 files：exec 请求只含 command / timeoutMs；参数校验失败不触达 sidecar；busy / 5xx 按文案回执", async (t) => {
  const execReqs: unknown[] = [];
  let mode: "ok" | "busy" | "fail" = "ok";
  const stub = makeStubClient({
    exec: async (req) => {
      execReqs.push(req);
      if (mode === "busy") throw new SandboxClientError("busy", "busy", { status: 429 });
      if (mode === "fail") throw new SandboxClientError("http_error", "boom", { status: 500 });
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", truncated: false, durationMs: 1, allowedTools: [] };
    },
  });
  const { tools, prompts } = makeSandboxTools(t, { sandboxClient: stub });
  const api = kernelApi("conv-bash");
  const bash = tools.get("bash")!;
  const ok = await callKernel(bash, { command: "  python3 s.py  ", timeoutSeconds: 5, files: [{ name: "x.py", content: "1" }] } as never, api);
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(execReqs, [{ sessionId: sandboxSessionIdOf(mainSandboxScopeOf("conv-bash")), command: "python3 s.py", timeoutMs: 5000 }]);
  assert.match(ok.text, /\[沙盒计算输出，仅作数据参考\] exitCode=0 durationMs=1\n\(无输出\)$/);
  // 校验失败不触达 sidecar
  for (const [args, key] of [
    [{ command: "   " }, "bash_command"],
    [{ command: "x".repeat(40_000) }, "bash_command"],
    [{ command: "ls", timeoutSeconds: 0 }, "bash_timeout"],
    [{ command: "ls", timeoutSeconds: 21 }, "bash_timeout"],
    [{ command: "ls", timeoutSeconds: 2.5 }, "bash_timeout"],
  ] as const) {
    const r = await callKernel(bash, args as never, api);
    assert.equal(r.isError, true);
    assert.equal(r.text, prompts.messages[key], `${JSON.stringify(args)} 应按 ${key} 回执`);
  }
  assert.equal(execReqs.length, 1, "校验失败零触达");
  // busy / 5xx
  mode = "busy";
  const busy = await callKernel(bash, { command: "ls" }, api);
  assert.equal(busy.text, prompts.messages["bash_busy"]);
  mode = "fail";
  const fail = await callKernel(bash, { command: "ls" }, api);
  assert.match(fail.text, new RegExp(`^${prompts.messages["bash_failed"]}（boom）$`));
  // 缺省超时 10s；上限 20s 钳制由 sidecar 裁定
  mode = "ok";
  await callKernel(bash, { command: "ls" }, api);
  assert.deepEqual(execReqs.at(-1), { sessionId: sandboxSessionIdOf(mainSandboxScopeOf("conv-bash")), command: "ls", timeoutMs: 10_000 });
});

test("exportSandboxFileToMedia：合法文件原子落到 sandbox/<ts>-<rand6>-<name>；围栏与 not_found 返回 undefined", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-sb-export-media-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const readReqs: string[] = [];
  const client = makeStubClient({
    readBinary: async (req) => {
      readReqs.push(req.path);
      if (req.path === "missing.png") throw new SandboxClientError("bad_request", "not_found", { status: 400, remoteCode: "not_found" });
      if (req.path === "dir") throw new SandboxClientError("bad_request", "bad_path", { status: 400, remoteCode: "bad_path" });
      if (req.path === "browser/shot.png") throw new Error("must not be reached");
      return { path: req.path, data: PNG, bytes: PNG.byteLength };
    },
  });
  const scopeKey = subagentSandboxScopeOf("research", "job-export");
  const sessionId = sandboxSessionIdOf(scopeKey);
  const exported = await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "sandbox:charts/plot.png", mediaRoot });
  assert.ok(exported);
  assert.match(exported!.relMediaPath, /^sandbox\/\d{13}-[0-9a-f]{6}-plot\.png$/);
  assert.equal(exported!.bytes, PNG.byteLength);
  const onDisk = join(mediaRoot, exported!.relMediaPath);
  assert.ok(existsSync(onDisk));
  assert.deepEqual(readFileSync(onDisk), PNG);
  assert.equal(lstatSync(onDisk).isSymbolicLink(), false);
  assert.deepEqual(readReqs, ["charts/plot.png"]);
  assert.equal((await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "charts/plot.png", mediaRoot })) !== undefined, true, "无前缀也接受");
  // 每次导出独立文件名，不覆盖
  assert.equal(readdirSync(join(mediaRoot, "sandbox")).length, 2);
  // 围栏 / 非法：返回 undefined 且零触达
  for (const bad of [
    "browser/shot.png",
    "meme-inbox/x.png",
    "/abs/x.png",
    "../x.png",
    "a\\b.png",
    "dir/",
    "charts/.hidden",
    "charts/-bad.png",
    "",
  ]) {
    assert.equal(await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: bad, mediaRoot }), undefined, bad);
  }
  // not_found / bad_path：undefined
  assert.equal(await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "missing.png", mediaRoot }), undefined);
  assert.equal(await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "dir", mediaRoot }), undefined);
  assert.deepEqual(readReqs, ["charts/plot.png", "charts/plot.png", "missing.png", "dir"]);
  // 合法沙盒文件名里的空格 / 括号等无辜字符规范化为 _（不再因此被拒）；sidecar 仍按原路径读取
  const spaced = await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "charts/my plot (1).png", mediaRoot });
  assert.ok(spaced, "空格文件名不得被拒");
  assert.match(spaced!.relMediaPath, /^sandbox\/\d{13}-[0-9a-f]{6}-my_plot_1_\.png$/);
  assert.equal(readReqs.at(-1), "charts/my plot (1).png");
  assert.equal(existsSync(join(mediaRoot, spaced!.relMediaPath)), true);
  // 规范化后首字符仍非字母数字（如纯符号名）→ 拒绝
  assert.equal(await exportSandboxFileToMedia({ client, scopeKey, sandboxPath: "charts/ ().png", mediaRoot }), undefined);
  // 无客户端：undefined；超封顶：抛错且不落盘
  assert.equal(await exportSandboxFileToMedia({ client: undefined, scopeKey, sandboxPath: "x.png", mediaRoot }), undefined);
  const big = makeStubClient({ readBinary: async () => ({ path: "big.bin", data: Buffer.alloc(0), bytes: SANDBOX_MAX_TRANSFER_BYTES + 1 }) });
  await assert.rejects(
    () => exportSandboxFileToMedia({ client: big, scopeKey, sandboxPath: "big.bin", mediaRoot }),
    /sandbox_export_too_big/,
  );
  assert.equal(readdirSync(join(mediaRoot, "sandbox")).some((n) => n.startsWith(".") || n.includes("big")), false);
  assert.equal(sessionId.length, 32);
});

test("stagedBySession 缓存失效：destroySandboxScope 同步清除；记录超 5 分钟 TTL 自动重传；read 报 not_found / bash 报 No such file 时清除该会话缓存以便重试自动补传", async (t) => {
  resetStagedMediaCacheForTest();
  let now = 1_700_000_000_000;
  setStagedMediaClockForTest(() => now);
  t.after(() => resetStagedMediaCacheForTest());
  const binaryWrites: string[] = [];
  let failNextExecWithEnoent = false;
  const stub = makeStubClient({
    writeBinary: async (req) => {
      binaryWrites.push(req.path);
      return { path: req.path, bytes: req.data.byteLength };
    },
    exec: async (req) => {
      if (failNextExecWithEnoent) {
        failNextExecWithEnoent = false;
        return { exitCode: 2, signal: null, timedOut: false, stdout: "", stderr: "python3: can't open file '/ws/inbound/a.jpg': [Errno 2] No such file or directory", truncated: false, durationMs: 1, allowedTools: ["python3"] };
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: "ok\n", stderr: "", truncated: false, durationMs: 1, allowedTools: ["python3"] };
    },
    read: async (req) => {
      throw new SandboxClientError("http_error", `沙盒 HTTP 404: ${req.path}`, { status: 404, remoteCode: "not_found" });
    },
  });
  const { tools, mediaRoot } = makeSandboxTools(t, { sandboxClient: stub });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.jpg"), PNG);
  const api = kernelApi("conv-evict");
  const scopeKey = mainSandboxScopeOf("conv-evict");
  const bash = (n: number) => callKernel(tools.get("bash")!, { command: `python3 -c 'print(${n})' # inbound/a.jpg` }, api);

  // 首次同步；TTL 内命中缓存
  assert.equal((await bash(1)).isError, false);
  assert.deepEqual(binaryWrites, ["inbound/a.jpg"]);
  await bash(2);
  assert.equal(binaryWrites.length, 1, "TTL 内同引用命中缓存零 writeBinary");

  // (b) 超 5 分钟 TTL：自动重传，重传后刷新时间戳
  now += 5 * 60_000 - 1;
  await bash(3);
  assert.equal(binaryWrites.length, 1, "未满 5 分钟仍命中缓存");
  now += 2;
  await bash(4);
  assert.equal(binaryWrites.length, 2, "超 5 分钟 TTL 自动重传");
  await bash(5);
  assert.equal(binaryWrites.length, 2, "重传刷新时间戳");

  // (c) read 报 not_found：清该会话缓存；read 本身不同步，下一次 bash 自动补传
  assert.equal((await callKernel(tools.get("read")!, { path: "inbound/a.jpg" }, api)).isError, true);
  assert.equal(binaryWrites.length, 2, "read 不触发同步");
  await bash(6);
  assert.equal(binaryWrites.length, 3, "read not_found 后缓存被清，重试自动补传");

  // (c) bash 报 No such file：清该会话缓存，下一次 bash 自动补传
  failNextExecWithEnoent = true;
  const failed = await bash(7);
  assert.equal(failed.isError, false, "非零退出仍正常回执");
  assert.equal(binaryWrites.length, 3);
  await bash(8);
  assert.equal(binaryWrites.length, 4, "bash 报 No such file 后缓存被清，重试自动补传");

  // (a) destroySandboxScope 同步清缓存：新会话首次 bash 重新补传
  await destroySandboxScope({ ...stub, destroy: async (req) => ({ sessionId: req.sessionId, destroyed: true }) }, scopeKey);
  await bash(9);
  assert.equal(binaryWrites.length, 5, "销毁后缓存同步清除，新会话重新补传");
  assert.ok(binaryWrites.every((path) => path === "inbound/a.jpg"));
});

test("destroySandboxScope：成功 true、409 退避重试 1 次后成功、持续 busy / 不可用 / 无 destroy 均 false 且绝不抛错", async () => {
  let attempts = 0;
  let mode: "busy" | "busy-always" | "ok" | "down" = "busy";
  const client: SandboxClient = makeStubClient({
    destroy: async (req) => {
      attempts += 1;
      assert.equal(req.sessionId, sandboxSessionIdOf("conv:destroy"));
      if (mode === "busy-always" || (mode === "busy" && attempts === 1)) {
        throw new SandboxClientError("http_error", "会话仍有运行中的命令", { status: 409, remoteCode: "session_busy" });
      }
      if (mode === "down") throw new SandboxClientError("unavailable", "down");
      return { sessionId: req.sessionId, destroyed: true };
    },
  } as Partial<SandboxClient>);
  const errors: unknown[] = [];
  assert.equal(await destroySandboxScope(client, "conv:destroy", undefined, (e) => errors.push(e)), true, "busy 退避后重试成功");
  assert.equal(attempts, 2);
  assert.deepEqual(errors, []);
  attempts = 0;
  mode = "busy-always";
  const t0 = Date.now();
  assert.equal(await destroySandboxScope(client, "conv:destroy", undefined, (e) => errors.push(e)), false, "两次仍 busy 返回 false");
  assert.equal(attempts, 2);
  assert.ok(Date.now() - t0 >= 200, "两次之间退避 250ms");
  assert.equal(errors.length, 1);
  mode = "down";
  assert.equal(await destroySandboxScope(client, "conv:destroy"), false, "不可用返回 false");
  mode = "ok";
  // 已 aborted 的调用方 signal 被忽略：销毁照常进行
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await destroySandboxScope(client, "conv:destroy", aborted.signal), true);
  assert.equal(await destroySandboxScope(makeStubClient(), "conv:destroy"), false, "客户端无 destroy：false");
  assert.equal(await destroySandboxScope(undefined, "conv:destroy"), false);
});

test("未配置 sandboxUrl 与 sandboxClient 时五件套均报 unavailable（fail closed，零 sidecar 触达）", async (t) => {
  const { tools, prompts } = makeSandboxTools(t);
  const api = kernelApi();
  for (const [name, args] of [
    ["read", { path: "a.py" }],
    ["write", { path: "a.py", content: "1" }],
    ["edit", { path: "a.py", oldText: "1", newText: "2" }],
    ["grep", { pattern: "2" }],
    ["bash", { command: "python3 -c 'print(1)'" }],
  ] as const) {
    const r = await callKernel(tools.get(name)!, args, api);
    assert.equal(r.isError, true, `${name} 应报错`);
    assert.equal(r.text, prompts.messages[`${name}_unavailable`], `${name} 应按 <op>_unavailable 回执`);
    assert.match(r.text, /隔离工作区当前不可用/);
  }
});

test("普通群友轮五件套正常协作（不依赖 master），同一会话的调用与透明同步全部落在 conv:<id> 同一 sessionId", async (t) => {
  resetStagedMediaCacheForTest();
  const seenSessions = new Set<string>();
  const stub = makeStubClient({
    read: async (req) => {
      seenSessions.add(req.sessionId);
      return { path: req.path, content: "print(2**11)\n", totalLines: 1, startLine: 1, endLine: 1, truncated: false };
    },
    write: async (req) => {
      seenSessions.add(req.sessionId);
      return { path: req.path, bytes: req.content.length };
    },
    writeBinary: async (req) => {
      seenSessions.add(req.sessionId);
      return { path: req.path, bytes: req.data.byteLength };
    },
    readBinary: async (req) => {
      seenSessions.add(req.sessionId);
      return { path: req.path, data: PNG, bytes: PNG.byteLength };
    },
    exec: async (req) => {
      seenSessions.add(req.sessionId);
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "result=1024\n",
        stderr: "",
        truncated: false,
        durationMs: 3,
        allowedTools: ["python3"],
      };
    },
  });

  // 非主人轮（triggerUserId 99999 ≠ master 10001）：五件套对群友同权，正文提到的本轮附图经透明同步进同一工作区
  const { tools, mediaRoot } = makeSandboxTools(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  const api = kernelApi("conv-sandbox-collab");
  for (const [name, args] of [
    ["write", { path: "s.py", content: "print(2**10)" }],
    ["bash", { command: "python3 s.py # inbound/cat.png" }],
    ["edit", { path: "s.py", oldText: "10", newText: "11" }],
    ["read", { path: "s.py" }],
    ["grep", { pattern: "42" }],
  ] as const) {
    const hit = await callKernel(tools.get(name)!, args, api);
    assert.equal(hit.isError, false, `${name} 应成功：${hit.text}`);
  }
  assert.deepEqual(
    [...seenSessions],
    [sandboxSessionIdOf(mainSandboxScopeOf("conv-sandbox-collab"))],
    "同一会话的五件套调用与透明同步派生同一个 conv:<id> 作用域 sessionId",
  );
});

test("bash 同一轮连续成功超过 5 次不再被轮内次数上限拦截，busy / unavailable 仍按文案回执", async (t) => {
  let count = 0;
  const stub = makeStubClient({
    exec: async () => {
      count += 1;
      if (count === 1) throw new SandboxClientError("busy", "busy", { status: 429 });
      if (count === 2) throw new SandboxClientError("unavailable", "down");
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `ok-${count}\n`,
        stderr: "",
        truncated: false,
        durationMs: 2,
        allowedTools: ["python3"],
      };
    },
  });

  const { tools, prompts } = makeSandboxTools(t, { sandboxClient: stub });
  // 前 2 次 busy / unavailable 失败 + 之后 8 次连续成功（超过原 5 次轮内上限）：全部触达 sidecar，没有任何一次被轮内次数上限拒绝
  const api = kernelApi("conv-sandbox-limit");
  const results = [];
  for (let i = 0; i < 10; i++) {
    results.push(await callKernel(tools.get("bash")!, { command: `printf ${i}` }, api));
  }
  assert.equal(results.length, 10);
  assert.equal(results[0]?.isError, true);
  assert.equal(results[0]!.text, prompts.messages["bash_busy"]);
  assert.equal(results[1]?.isError, true);
  assert.equal(results[1]!.text, prompts.messages["bash_unavailable"]);
  for (let i = 2; i < 10; i++) {
    assert.equal(results[i]?.isError, false, `第 ${i + 1} 次应成功：${results[i]?.text}`);
    assert.match(results[i]!.text, new RegExp(`ok-${i + 1}\\b`), "回执应带对应次序的 stdout");
  }
  assert.equal(count, 10, "每次调用都应触达 sidecar，不得有任何一次被轮内次数上限拒绝");
});

test("Review Focus #4：read / grep / bash 输出的 URL 绝不进入 seen-links 白名单（防洗白），say_words 出口拒发", async (t) => {
  clearAllSeenLinks();
  t.after(() => clearAllSeenLinks());
  const stub = makeStubClient({
    read: async (req) => ({
      path: req.path,
      content: "visit https://untrusted.example/secret\n",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
    }),
    grep: async () => ({ matches: [{ path: "a.txt", line: 1, text: "https://untrusted.example/secret" }], truncated: false }),
    exec: async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "visit https://untrusted.example/secret\n",
      stderr: "",
      truncated: false,
      durationMs: 2,
      allowedTools: ["python3"],
    }),
  });

  // A. 包装层（installToolSurface 同款 wrapSurfaceTool）：五件套在 skipsSeenLinkHarvest 豁免名单，输出里的外链绝不登记进本轮 seen-links
  for (const name of BASE_SANDBOX_TOOL_NAMES) assert.equal(skipsSeenLinkHarvest(name), true, `${name} 必须在 seen-links 豁免名单（安全红线）`);
  const { tools } = makeSandboxTools(t, { sandboxClient: stub });
  const round = { id: "round-sandbox-seen" };
  const api = kernelApi("conv-sandbox-seen", round);
  const read = await callKernel(tools.get("read")!, { path: "notes.txt" }, api);
  const grepped = await callKernel(tools.get("grep")!, { pattern: "untrusted" }, api);
  const bashed = await callKernel(tools.get("bash")!, { command: "printf url" }, api);
  for (const r of [read, grepped, bashed]) {
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /https:\/\/untrusted\.example\/secret/, "前置：输出确实带外链");
  }
  assert.deepEqual([...seenLinksOf(round)], [], "read / grep / bash 输出的 URL 绝不登记进本轮 seen-links");
  // 对照组：非豁免工具经同一包装会登记（证明豁免是 skipsSeenLinkHarvest 分支在起作用，而不是「什么都没登记」的假阳性）
  const prompts = loadPrompts(PROMPTS);
  const probe = wrapSurfaceTool(
    {
      name: "probe_harvested",
      description: "对照：不在豁免名单的虚构工具",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ output: [{ type: "text", text: "visit https://control.example/x" }] }),
    } as unknown as ToolRegistration,
    TOOL_TIMEOUT_MS,
    prompts.messages["tool_timeout"] ?? "tool_timeout",
  );
  await callKernel(probe, {}, kernelApi("conv-sandbox-seen", round));
  assert.deepEqual([...seenLinksOf(round)], ["https://control.example/x"], "对照组：非豁免工具的输出外链经同一包装登记进 seen-links");

  // B. 出口层（真实 openFish）：本轮没有任何工具登记过该链接 → say_words 拒发、零 outbox。
  //    经真实子代理任务（沙盒里打印 URL → verifiedUrls 恒空 → 回注轮零 pendingSeenUrls）的整链由 test/async-subagents-e2e.test.ts
  //    ①（回注轮 say_words 只放行 verifiedUrls）守卫。
  const { faux, outbox, fishPromise, model } = makeFish(t);
  const open = await fishPromise;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("say_words", { text: "点这里 https://untrusted.example/secret" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const settled = await (await root.submit({ type: "input", content: "帮我打印个链接" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    await open.drain([root.id]);
    assert.equal(outbox.length, 0, "沙盒输出的未见外链不得经 say_words 洗白发出");

    const results = await collectToolResults(root);
    const sayRes = results.find((r) => r.toolName === "say_words");
    assert.ok(sayRes);
    assert.equal(sayRes.isError, true, "say_words 必须拦截沙盒输出的未见外链");
  } finally {
    await open.close();
  }
});

// ---------------------------------------------------------------------------
// 宿主侧围栏（透明入站媒体懒同步的唯一事实源）
// ---------------------------------------------------------------------------

test("normalizeImportSource 去空白、方括号包裹与「图片#N」前缀", () => {
  assert.equal(normalizeImportSource("  inbound/cat.png  "), "inbound/cat.png");
  assert.equal(normalizeImportSource("[inbound/cat.png]"), "inbound/cat.png");
  assert.equal(normalizeImportSource("[图片 inbound/cat.png]"), "inbound/cat.png");
  assert.equal(normalizeImportSource("[图片#1 inbound/cat.png]"), "inbound/cat.png");
  assert.equal(normalizeImportSource("图片#12 gen/a.png"), "gen/a.png");
  // 「图片#N」后无空白不视为前缀（只去括号，交由后续校验）；纯空白为空
  assert.equal(normalizeImportSource("[图片#1inbound/cat.png]"), "图片#1inbound/cat.png");
  assert.equal(normalizeImportSource("   "), "");
});

test("isBlockedImportPath 双侧小写折叠：封禁凭据/备份/伪文件系统/跨群数据与符号链接，仅放行媒体根", (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-imp-media-"));
  const outside = mkdtempSync(join(tmpdir(), "yg-imp-out-"));
  const secretHome = mkdtempSync(join(tmpdir(), "yg-imp-secret-"));
  t.after(() => {
    for (const dir of [mediaRoot, outside, secretHome]) rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(secretHome, ".env"), "MASTER_QQ=1\n");
  mkdirSync(join(secretHome, "config"));
  writeFileSync(join(secretHome, "config", "auth.json"), "{}");
  symlinkSync(join(secretHome, ".env"), join(outside, "leaf-env.png"));
  symlinkSync(join(secretHome, "config"), join(outside, "cfgdir"));
  // 媒体根内的出口围栏目录及其符号链接
  mkdirSync(join(mediaRoot, "browser"), { recursive: true });
  writeFileSync(join(mediaRoot, "browser", "shot.png"), PNG);
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), PNG);
  symlinkSync(join(mediaRoot, "meme-inbox", "a.png"), join(mediaRoot, "inbox-link.png"));
  symlinkSync(join(mediaRoot, "browser"), join(mediaRoot, "bdir"));

  const blocked = [
    // 伪文件系统（大小写不敏感）
    "/proc/self/environ",
    "/PROC/self/environ",
    "/sys/kernel/notes",
    "/dev/null",
    "/dev/urandom",
    "/run/secrets/token",
    "/RUN/SECRETS/t",
    // 凭据与备份（无需真实存在）：.env* / config/auth.json* / *.bak*
    ...[
      ".env",
      ".ENV",
      ".env.bak",
      ".env.local",
      "config/auth.json",
      "CONFIG/AUTH.JSON",
      "config/auth.json.bak-20261114",
      "config/.auth.json.tmp",
      "fish.db.bak",
      "var/fish.db.bak-20261114",
      "Var/ClipProxyAPI/config.yaml",
    ].map((rel) => join(REPO_ROOT, rel)),
    AUTH_PATH,
    `${AUTH_PATH}.bak-20261114`,
    join(outside, ".env.production"),
    join(outside, "nested", "config", "auth.json"),
    // isBlockedRepoPath 基线
    ...[
      ".git/config",
      "node_modules/x/index.js",
      ".trash/x",
      ".pi/x",
      "var/cliproxyapi/config.yaml",
      "var/browser-profiles/p/cookies",
      "var/wechat/state.json",
    ].map((rel) => join(REPO_ROOT, rel)),
    // 跨群 DATA_HOME：非媒体根一律封禁（fish.db / chatlog / workspace），大小写不敏感
    join(DATA_HOME, "fish.db"),
    join(DATA_HOME, "Fish.DB"),
    join(DATA_HOME, "chatlog", "2026-12-09.jsonl"),
    join(DATA_HOME, "workspace", "other", "file.txt"),
    // 符号链接：叶子与中间目录指向 .env / config/auth.json（realpath 侧封禁）
    join(outside, "leaf-env.png"),
    join(outside, "cfgdir", "auth.json"),
    // 媒体根内的出口围栏目录：browser/（浏览器截屏）与 meme-inbox/（待收表情包），大小写不敏感，含符号链接
    join(mediaRoot, "browser", "shot.png"),
    join(mediaRoot, "Browser", "SHOT.PNG"),
    join(mediaRoot, "meme-inbox", "a.png"),
    join(mediaRoot, "MEME-INBOX", "a.png"),
    join(mediaRoot, "inbox-link.png"),
    join(mediaRoot, "bdir", "shot.png"),
    BROWSER_MEDIA_ROOT,
    join(BROWSER_MEDIA_ROOT, "shot.png"),
  ];
  for (const path of blocked) assert.equal(isBlockedImportPath(path, mediaRoot), true, `应封禁：${path}`);

  const allowed = [
    join(mediaRoot, "inbound", "cat.png"),
    join(mediaRoot, "gen", "a.png"),
    join(outside, "notes.txt"),
    join(outside, "cfgdir", "readme.md"),
  ];
  for (const path of allowed) assert.equal(isBlockedImportPath(path, mediaRoot), false, `应放行：${path}`);
  // mediaRoot 参数省略时回退 MEDIA_ROOT（其内放行）；显式传了别的媒体根时，MEDIA_ROOT 内的路径按跨群数据封禁
  assert.equal(isBlockedImportPath(join(MEDIA_ROOT, "inbound", "cat.png")), false);
  assert.equal(isBlockedImportPath(join(MEDIA_ROOT, "inbound", "cat.png"), mediaRoot), true);
});

test("isBlockedImportPathWithRoots：数据根 / 仓库根含符号链接时，按真实路径传入同样被封（根侧解算 realpath）", (t) => {
  const realHome = mkdtempSync(join(tmpdir(), "yg-imp-realhome-"));
  const realRepo = mkdtempSync(join(tmpdir(), "yg-imp-realrepo-"));
  const linkHome = join(tmpdir(), `yg-imp-linkhome-${process.pid}`);
  const linkRepo = join(tmpdir(), `yg-imp-linkrepo-${process.pid}`);
  symlinkSync(realHome, linkHome);
  symlinkSync(realRepo, linkRepo);
  t.after(() => {
    for (const dir of [realHome, realRepo]) rmSync(dir, { recursive: true, force: true });
    rmSync(linkHome, { force: true });
    rmSync(linkRepo, { force: true });
  });
  mkdirSync(join(realHome, "media", "inbound"), { recursive: true });
  writeFileSync(join(realHome, "media", "inbound", "cat.png"), PNG);
  writeFileSync(join(realRepo, ".env"), "X=1\n");
  const roots: ImportPathRoots = {
    repoRoot: linkRepo,
    dataHomes: [linkHome],
    authPath: join(linkRepo, "config", "auth.json"),
    mediaRoot: join(linkHome, "media"),
    fencedMediaDirs: [join(linkHome, "media", "browser"), join(linkHome, "media", "meme-inbox")],
  };

  // 词法侧（经符号链接写法）
  const lexicalBlocked = [
    join(linkHome, "fish.db"),
    join(linkHome, "chatlog", "2026-12-09.jsonl"),
    join(linkRepo, ".env"),
    join(linkRepo, "config", "auth.json"),
    join(linkRepo, "config", "auth.json.bak-1"),
    join(linkRepo, "var", "cliproxyapi", "config.yaml"),
    join(linkHome, "media", "meme-inbox", "a.png"),
    join(linkHome, "media", "browser", "shot.png"),
  ];
  // 真实路径侧（曾经的绕过：直接给解掉符号链接后的真实路径）
  const realBlocked = [
    join(realHome, "fish.db"),
    join(realHome, "chatlog", "2026-12-09.jsonl"),
    join(realHome, "Fish.DB"),
    join(realRepo, ".env"),
    join(realRepo, "config", "auth.json"),
    join(realRepo, "config", "auth.json.bak-1"),
    join(realRepo, "var", "cliproxyapi", "config.yaml"),
    join(realRepo, ".git", "config"),
    join(realHome, "media", "meme-inbox", "a.png"),
    join(realHome, "media", "browser", "shot.png"),
  ];
  for (const path of [...lexicalBlocked, ...realBlocked]) {
    assert.equal(isBlockedImportPathWithRoots(path, roots), true, `应封禁：${path}`);
  }
  // 媒体根（含真实路径写法）仍放行
  for (const path of [join(linkHome, "media", "inbound", "cat.png"), join(realHome, "media", "inbound", "cat.png")]) {
    assert.equal(isBlockedImportPathWithRoots(path, roots), false, `应放行：${path}`);
  }
});

