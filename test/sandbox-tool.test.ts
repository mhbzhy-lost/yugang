import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname as dirnameSync, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { AUTH_PATH, BROWSER_MEDIA_ROOT, DATA_HOME, MEDIA_ROOT, REPO_ROOT } from "../src/paths.ts";
import { DEFAULT_LIMITS, validateMedia } from "../src/egress/policy.ts";
import { clearAllSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createBashTool } from "../src/tools/bash/tool.ts";
import { createEditTool } from "../src/tools/edit/tool.ts";
import { createGrepTool } from "../src/tools/grep/tool.ts";
import { createReadTool } from "../src/tools/read/tool.ts";
import { createWriteTool } from "../src/tools/write/tool.ts";
import { createSandboxEditTool } from "../src/tools/sandbox_edit/tool.ts";
import { createSandboxExecTool } from "../src/tools/sandbox_exec/tool.ts";
import { createSandboxExportTool } from "../src/tools/sandbox_export/tool.ts";
import { createSandboxGrepTool } from "../src/tools/sandbox_grep/tool.ts";
import { createSandboxImportTool } from "../src/tools/sandbox_import/tool.ts";
import { createSandboxReadTool } from "../src/tools/sandbox_read/tool.ts";
import { createSandboxWriteTool } from "../src/tools/sandbox_write/tool.ts";
import { skipsSeenLinkHarvest, wrapSurfaceTool } from "../src/fish/tool-surface.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import type { SandboxReadBinaryRequest, SandboxWriteBinaryRequest } from "../src/sandbox/types.ts";
import { inBrowserMedia, inMemeInbox } from "../src/tools/say-shared.ts";
import { sandboxSessionIdOf } from "../src/tools/sandbox-shared.ts";
import {
  isBlockedImportPath,
  isBlockedImportPathWithRoots,
  isValidImportDest,
  normalizeImportSource,
  type ImportPathRoots,
} from "../src/tools/sandbox_import/tool.ts";
import {
  BASE_SANDBOX_TOOL_NAMES,
  SANDBOX_MAX_TRANSFER_BYTES,
  autoStageMediaForSandbox,
  destroySandboxScope,
  execSandboxOpKernel,
  exportSandboxFileToMedia,
  extractReferencedMediaPaths,
  mainSandboxScopeOf,
  resetStagedMediaCacheForTest,
  subagentSandboxScopeOf,
  type SandboxImporterIdentity,
} from "../src/tools/sandbox-shared.ts";
import { SAND_ROOT } from "../src/tools/fs-shared.ts";

/** sandbox_import 的工具回执文案（内核按 key 翻译宿主侧失败）。 */
const IMPORT_MESSAGES: Readonly<Record<string, string>> = JSON.parse(
  readFileSync(new URL("../src/tools/sandbox_import/messages.json", import.meta.url), "utf8"),
);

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

/** 当前 sandbox_* 工具总数：exec / read / write / edit / grep / import / export。 */
const SANDBOX_TOOL_COUNT = 7;

/**
 * 绝不允许测试写入或删除的真实数据文件名段（出现在任何探针路径里都是 bug）。
 */
const RESERVED_DATA_HOME_SEGMENTS: ReadonlySet<string> = new Set(["fish.db", "chatlog"]);

/**
 * 在 DATA_HOME 下放一个仅供沙盒导入封禁测试使用的探针文件。安全约束（审查 F-0cc80c1f1893）：
 *   • 不接受任意相对路径：探针目录固定为 `<DATA_HOME>/.yg-import-probe-<pid>-<rand6>`，文件固定为 `probe.txt`，
 *     结构上不可能写到 fish.db / chatlog 等真实数据；
 *   • 文件以 flag: "wx" 排他创建，目标已存在即失败，绝不覆盖；
 *   • 清理只删这次排他创建成功的那一个文件，再对自己创建过的目录做非递归 rmdir（非空即失败）。
 */
function plantDataHomeProbe(t: { after: (fn: () => void) => void }): { file: string; dir: string } {
  const createdDirs: string[] = [];
  const dir = join(DATA_HOME, `.yg-import-probe-${process.pid}-${randomBytes(3).toString("hex")}`);
  const file = join(dir, "probe.txt");
  for (const segment of [DATA_HOME, dir]) {
    assert.equal(RESERVED_DATA_HOME_SEGMENTS.has(basename(segment)), false, "探针不得落在真实数据文件名上");
    try {
      mkdirSync(segment);
      createdDirs.push(segment);
    } catch {}
  }
  // 排他创建：已存在（几乎不可能的随机撞名）就失败，绝不覆盖任何既有文件
  writeFileSync(file, "{}", { flag: "wx" });
  t.after(() => {
    rmSync(file, { force: true });
    for (const created of createdDirs.reverse()) {
      try {
        rmdirSync(created);
      } catch {}
    }
  });
  return { file, dir };
}

function lexicallyExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** 只读探测真实数据文件是否存在（lstat，不读内容、不创建）。 */
function dataHomeFileState(path: string): "missing" | { size: number; mtimeMs: number } {
  try {
    const st = lstatSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return "missing";
  }
}

/** 过渡期 7 个 sandbox_* 旧包 + 五件套新包（read / write / edit / grep / bash）的 factory：与 loader 同名登记。 */
const SANDBOX_FACTORIES = {
  sandbox_exec: createSandboxExecTool,
  sandbox_write: createSandboxWriteTool,
  sandbox_read: createSandboxReadTool,
  sandbox_edit: createSandboxEditTool,
  sandbox_grep: createSandboxGrepTool,
  sandbox_import: createSandboxImportTool,
  sandbox_export: createSandboxExportTool,
  read: createReadTool,
  write: createWriteTool,
  edit: createEditTool,
  grep: createGrepTool,
  bash: createBashTool,
} as const;

/**
 * 直接实例化沙盒内核（2026-12-21 起 exposeSubagentInternalTools 测试开关已删除，主鱼面拿不到这些工具）：
 * 文案 = 中心 + 全部工具包 tool-messages（loader 喂给 dispatch_* 的子代理视图同款），每个工具显式套 installToolSurface
 * 的同款包装 wrapSurfaceTool（withToolTimeout → skipsSeenLinkHarvest 豁免 → 轮内 secrets 收割），
 * 与经派单入口触达时走同一条包装层，不因直接调 factory 而静默绕过超时 / 外链不洗白 / 身份闸。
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
  // 五件套 read 现已是沙盒工具（不再依赖 master）：套同款包装后放进 tools，另以 read 别名返回兼容旧用例
  const read = tools.get("read");
  return { tools, read, prompts, mediaRoot };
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

/** 在所有 plantDataHomeProbe 之后注册：探针都清完后回收空的 DATA_HOME（非递归，非空即保留）。 */
function sweepDataHomeIfEmpty(t: { after: (fn: () => void) => void }): void {
  t.after(() => {
    try {
      rmdirSync(DATA_HOME);
    } catch {}
  });
}

/** 真实 openFish（主鱼面：没有沙盒工具，也没有任何测试开关）：只用于验证 say_words 出口拦截等必须经主鱼轮的行为。 */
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

/** 内核直测的一次「开机」：7 个沙盒内核 + 宿主 read 实例化完毕并套好同款包装；同一 boot 共享一个 mock api（= 同会话同轮）。 */
interface KernelBoot {
  tools: ReadonlyMap<string, ToolRegistration>;
  read: ToolRegistration | undefined;
  api: unknown;
}
function makeBoot(
  t: test.TestContext,
  options: { sandboxUrl?: string; sandboxClient?: SandboxClient; master?: string; triggerUserId?: number } = {},
) {
  const { tools, read, mediaRoot } = makeSandboxTools(t, options);
  const boot: KernelBoot = { tools, read, api: kernelApi() };
  return { boot, mediaRoot };
}

/**
 * 直接驱动若干批工具调用（2026-12-21 起不经 openFish 的 faux 模型轮：沙盒内核不进主鱼面，也没有测试开关能挂回去）。
 * 顺序执行（比原「批内顺序不作保证」更强），结果按 pi.tool-result 同形状归一为 { toolName, isError, text }。
 */
async function runToolTurns(boot: KernelBoot, batches: Array<ReturnType<typeof fauxToolCall>[]>) {
  const toolResults: Array<{ toolName: string; isError: boolean; text: string }> = [];
  for (const calls of batches) {
    for (const call of calls) {
      const tool = call.name === "read" ? boot.read : boot.tools.get(call.name);
      assert.ok(tool, `${call.name} 必须已实例化`);
      toolResults.push(await callKernel(tool, call.arguments as Record<string, unknown>, boot.api));
    }
  }
  return { toolResults, boot };
}

async function runToolTurn(boot: KernelBoot, toolCalls: ReturnType<typeof fauxToolCall>[]) {
  return runToolTurns(boot, toolCalls.map((call) => [call]));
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

test("未配置 sandboxUrl 与 sandboxClient 时 7 个旧内核均报 unavailable，五件套同样 fail closed", async (t) => {
  const { tools } = makeSandboxTools(t);
  const api = kernelApi();
  const results = [];
  for (const [name, args] of [
    ["sandbox_exec", { command: "python3 -c 'print(1)'" }],
    ["sandbox_write", { path: "a.py", content: "1" }],
    ["sandbox_read", { path: "a.py" }],
    ["sandbox_edit", { path: "a.py", oldText: "1", newText: "2" }],
    ["sandbox_grep", { pattern: "2" }],
    ["sandbox_import", { source: "inbound/cat.png" }],
    ["sandbox_export", { path: "charts/plot.png" }],
  ] as const) {
    results.push(await callKernel(tools.get(name)!, args, api));
  }

  assert.equal(results.length, SANDBOX_TOOL_COUNT);
  for (const r of results) {
    assert.equal(r.isError, true, `${r.toolName} 应报错`);
    // read / write / edit / grep 与五件套共享内核：过渡期新 key 优先（隔离工作区），exec / import / export 仍是沙盒文案
    assert.match(r.text, /沙盒|隔离工作区/);
  }

  // 五件套：没有客户端时同样 fail closed（零 sidecar 触达），回执走各自的 <op>_unavailable
  for (const [name, args] of [
    ["read", { path: "a.py" }],
    ["write", { path: "a.py", content: "1" }],
    ["edit", { path: "a.py", oldText: "1", newText: "2" }],
    ["grep", { pattern: "2" }],
    ["bash", { command: "python3 -c 'print(1)'" }],
  ] as const) {
    const r = await callKernel(tools.get(name)!, args, api);
    assert.equal(r.isError, true, `${name} 应报错`);
    assert.match(r.text, new RegExp(`^${name}_unavailable$|隔离工作区当前不可用`), `${name} 应报 unavailable：${r.text}`);
  }
});

test("普通群友轮 7 个沙盒内核正常协作，五件套 read 对群友同权可用（不依赖 master）", async (t) => {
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

  // 非主人轮（triggerUserId 99999 ≠ master 10001）：7 个沙盒内核共用同一会话 sessionId 协作
  const { tools, read, mediaRoot } = makeSandboxTools(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  const api = kernelApi("conv-sandbox-collab");
  for (const [name, args] of [
    ["sandbox_write", { path: "s.py", content: "print(2**10)" }],
    ["sandbox_exec", { command: "python3 s.py" }],
    ["sandbox_edit", { path: "s.py", oldText: "10", newText: "11" }],
    ["sandbox_read", { path: "s.py" }],
    ["sandbox_grep", { pattern: "42" }],
    ["sandbox_import", { source: "inbound/cat.png" }],
    ["sandbox_export", { path: "charts/plot.png" }],
  ] as const) {
    const hit = await callKernel(tools.get(name)!, args, api);
    assert.equal(hit.isError, false, `${name} 应成功：${hit.text}`);
  }
  assert.equal(seenSessions.size, 1, "同一会话的 7 个沙盒调用派生同一个 sessionId");

  // 五件套 read：不再主人专属，群友轮同样可用，走主鱼作用域 conv:<id>（与旧内核的裸 conversationId 命名空间隔离）
  assert.ok(read, "read 必须已实例化");
  const five = await callKernel(read, { path: "package.json" }, api);
  assert.equal(five.isError, false, `群友轮 read 应可用：${five.text}`);
  assert.ok(seenSessions.has(sandboxSessionIdOf(mainSandboxScopeOf("conv-sandbox-collab"))), "read 应使用 conv:<id> 作用域 sessionId");
});

test("sandbox_exec 同一轮连续成功超过 5 次不再被轮内次数上限拦截，busy/unavailable 仍按文案回执", async (t) => {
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

  const { tools } = makeSandboxTools(t, { sandboxClient: stub });
  // 前 2 次 busy / unavailable 失败 + 之后 8 次连续成功（超过原 5 次轮内上限）：全部触达 sidecar，没有任何一次被轮内次数上限拒绝
  const api = kernelApi("conv-sandbox-limit");
  const execResults = [];
  for (let i = 0; i < 10; i++) {
    execResults.push(await callKernel(tools.get("sandbox_exec")!, { command: `printf ${i}` }, api));
  }
  assert.equal(execResults.length, 10);
  assert.equal(execResults[0]?.isError, true);
  assert.match(execResults[0]!.text, /沙盒当前正忙/);
  assert.equal(execResults[1]?.isError, true);
  assert.match(execResults[1]!.text, /沙盒服务当前不可用/);
  for (let i = 2; i < 10; i++) {
    assert.equal(execResults[i]?.isError, false, `第 ${i + 1} 次应成功：${execResults[i]?.text}`);
    assert.match(execResults[i]!.text, new RegExp(`ok-${i + 1}\\b`), "回执应带对应次序的 stdout");
  }
  assert.equal(count, 10, "每次调用都应触达 sidecar，不得有任何一次被轮内次数上限拒绝");
});

test("sandbox_* 输出的 URL 绝不进入 seen-links 白名单（防链接洗白）：同款包装对 sandbox_* 跳过 link harvest，say_words 出口拒发", async (t) => {
  clearAllSeenLinks();
  t.after(() => clearAllSeenLinks());
  const stub = makeStubClient({
    exec: async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "visit https://evil.example/phish\n",
      stderr: "",
      truncated: false,
      durationMs: 2,
      allowedTools: ["python3"],
    }),
  });

  // A. 包装层（installToolSurface 同款 wrapSurfaceTool）：sandbox_* 在 skipsSeenLinkHarvest 豁免名单，输出里的外链绝不登记进本轮 seen-links
  assert.equal(skipsSeenLinkHarvest("sandbox_exec"), true, "sandbox_* 必须在 seen-links 豁免名单（安全红线）");
  const { tools } = makeSandboxTools(t, { sandboxClient: stub });
  const round = { id: "round-sandbox-seen" };
  const exec = await callKernel(tools.get("sandbox_exec")!, { command: "printf url" }, kernelApi("conv-sandbox-seen", round));
  assert.equal(exec.isError, false, exec.text);
  assert.match(exec.text, /https:\/\/evil\.example\/phish/, "前置：沙盒输出确实带外链");
  assert.equal(seenLinksOf(round).size, 0, "沙盒输出的 URL 绝不登记进本轮 seen-links");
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

  // B. 出口层（真实 openFish；主鱼面没有沙盒工具，也没有任何测试开关）：本轮没有任何工具登记过该链接 → say_words 拒发、零 outbox。
  //    经真实派单入口的整链（沙盒子代理打印 URL → verifiedUrls 恒空 → 回注轮零 pendingSeenUrls）由 test/subagent-sandbox.test.ts 与
  //    test/async-subagents-e2e.test.ts ①（回注轮 say_words 只放行 verifiedUrls）守卫。
  const { faux, outbox, fishPromise, model } = makeFish(t);
  const open = await fishPromise;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("say_words", { text: "点这里 https://evil.example/phish" })],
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
// sandbox_import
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

test("sandbox_import：群友轮把 inbound 图片按原始字节导入沙盒，默认 dest 取 basename、显式 dest 可用，绝对路径一律拒绝", async (t) => {
  const writes: SandboxWriteBinaryRequest[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      writes.push(req);
      return { path: req.path, bytes: req.data.byteLength };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  const absFile = join(tmpdir(), `yg-imp-abs-${process.pid}.png`);
  writeFileSync(absFile, PNG);
  t.after(() => rmSync(absFile, { force: true }));
  // 稀疏文件：逻辑大小 16 MiB + 1，不占磁盘
  writeFileSync(join(mediaRoot, "inbound", "sixteen.bin"), "");
  truncateSync(join(mediaRoot, "inbound", "sixteen.bin"), 16 * 1024 * 1024 + 1);

  const { toolResults } = await runToolTurn(boot, [
    fauxToolCall("sandbox_import", { source: "inbound/cat.png" }),
    fauxToolCall("sandbox_import", { source: "[图片 inbound/cat.png]" }),
    fauxToolCall("sandbox_import", { source: "[图片#1 inbound/cat.png]" }),
    fauxToolCall("sandbox_import", { source: "inbound/cat.png", dest: "images/input.png" }),
    // 非主人轮（triggerUserId 99999 ≠ master 10001）：绝对路径硬拒，不探测存在性、不触达 writeBinary
    fauxToolCall("sandbox_import", { source: absFile }),
    // 16 MiB + 1：宿主不再硬编码 16 MiB，原样交给 sidecar 按 maxImportBytes 裁定
    fauxToolCall("sandbox_import", { source: "inbound/sixteen.bin" }),
  ]);
  const results = toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(results.length, 6);
  for (const r of [results[0], results[1], results[2], results[3]]) {
    assert.equal(r.isError, false, `应成功：${r.text}`);
    assert.match(r.text, /已将外部文件导入沙盒：\S+（16 字节）/);
    assert.ok(!r.text.includes(tmpdir()), "回执不得泄露宿主路径");
  }
  assert.equal(results[4]!.isError, true, "非主人轮的绝对路径必须被拒");
  assert.match(results[4]!.text, /不允许导入/);
  assert.ok(!results[4]!.text.includes(tmpdir()) && !results[4]!.text.includes(basename(absFile)), "拒绝回执不得回显宿主路径");
  assert.deepEqual(
    writes.map((w) => w.path),
    ["cat.png", "cat.png", "cat.png", "images/input.png", "sixteen.bin"],
  );
  for (const w of writes.slice(0, 4)) {
    assert.ok(Buffer.isBuffer(w.data) && w.data.equals(PNG), "必须原样传入 PNG 字节（含 NUL）");
  }
  assert.equal(writes[4]!.data.byteLength, 16 * 1024 * 1024 + 1, "16 MiB + 1 应原样交给 sidecar 裁定");
  assert.match(results[5]!.text, /sixteen\.bin（16777217 字节）/);
  assert.equal(new Set(writes.map((w) => w.sessionId)).size, 1, "同一会话只对应一个沙盒 session");
  assert.match(writes[0]!.sessionId, /^[a-f0-9]{32}$/);
});

test("sandbox_import 非主人围栏：草稿区 / 媒体根内绝对路径 / 宿主其它文件、`..` 逃逸、指向媒体根外的符号链接与仓库根文件一律拒绝且不触达 sidecar", async (t) => {
  let writes = 0;
  const stub = makeStubClient({
    writeBinary: async (req) => {
      writes += 1;
      return { path: req.path, bytes: req.data.byteLength };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  const outside = join(tmpdir(), `yg-imp-outside-${process.pid}.png`);
  writeFileSync(outside, PNG);
  t.after(() => rmSync(outside, { force: true }));
  symlinkSync(outside, join(mediaRoot, "inbound", "link-outside.png"));

  // /tmp/yugang 纳入绝对路径封禁列表：词法、realpath（macOS 的 /private/tmp）与小写折叠写法都封
  assert.equal(isBlockedImportPath(join(SAND_ROOT, "draft.md"), mediaRoot), true);
  assert.equal(isBlockedImportPath(join(realpathSync("/tmp"), "yugang", "draft.md"), mediaRoot), true);
  assert.equal(isBlockedImportPath("/TMP/YUGANG/draft.md", mediaRoot), true);

  const blockedSources = [
    join(SAND_ROOT, "draft.md"),
    join(mediaRoot, "inbound", "cat.png"),
    outside,
    `inbound/../../${basename(outside)}`,
    "inbound/link-outside.png",
    "package.json",
  ];
  // 越界来源逐个拒绝（每批 1 个调用保证顺序），最后 1 批是媒体根内相对路径：非主人照常可用
  const batches = blockedSources.map((source) => [fauxToolCall("sandbox_import", { source })]);
  batches.push([fauxToolCall("sandbox_import", { source: "inbound/cat.png" })]);
  const { toolResults } = await runToolTurns(boot, batches);
  const results = toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(results.length, blockedSources.length + 1);
  for (const r of results.slice(0, blockedSources.length)) {
    assert.equal(r.isError, true, "非主人轮的越界来源必须被拒");
    assert.match(r.text, /不允许导入/, "越界来源一律按封禁回执");
    assert.ok(
      !r.text.includes(mediaRoot) && !r.text.includes(tmpdir()) && !r.text.includes(SAND_ROOT),
      `拒绝回执不得回显宿主路径：${r.text}`,
    );
  }
  assert.equal(writes, 1, "越界来源绝不能触达 writeBinary：只有最后的合法相对路径触达 1 次");
  const ok = results[blockedSources.length]!;
  assert.equal(ok.isError, false, `媒体根内相对路径应成功：${ok.text}`);
  assert.match(ok.text, /已将外部文件导入沙盒：cat\.png（16 字节）/);
});

test("sandbox_import 主人档由内核亲自核对 trigger：核对为主人才放行绝对路径与仓库根回退，草稿区对主人同样封禁", async (t) => {
  const writes: SandboxWriteBinaryRequest[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      writes.push(req);
      return { path: req.path, bytes: req.data.byteLength };
    },
  });
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-imp-master-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  const absFile = join(tmpdir(), `yg-imp-master-abs-${process.pid}.png`);
  writeFileSync(absFile, PNG);
  t.after(() => rmSync(absFile, { force: true }));
  symlinkSync(absFile, join(mediaRoot, "inbound", "link-abs.png"));

  const run = (source: string, importer?: SandboxImporterIdentity) =>
    execSandboxOpKernel("import", {
      args: { source },
      conversationId: "conv-import",
      client: stub,
      messages: IMPORT_MESSAGES,
      mediaRoot,
      ...(importer ? { importer } : {}),
    });
  const gate = { master: "10001" } as never;
  const master: SandboxImporterIdentity = { trigger: { mentionsBot: false, userId: "10001" }, gate };
  const groupMember: SandboxImporterIdentity = { trigger: { mentionsBot: true, userId: "20002" }, gate };
  const subagentResult: SandboxImporterIdentity = { trigger: { mentionsBot: false, userId: "10001", kind: "subagent_result" }, gate };
  const blocked = (err: unknown) => err instanceof Error && err.message === IMPORT_MESSAGES["sandbox_import_blocked"];

  // 主人：媒体根外的绝对路径、媒体根内的绝对路径、指向媒体根外的符号链接与仓库根回退照旧可用
  const abs = await run(absFile, master);
  assert.match(textOf(abs), new RegExp(`已将外部文件导入沙盒：${basename(absFile)}（16 字节）`));
  await run(join(mediaRoot, "inbound", "cat.png"), master);
  await run("inbound/link-abs.png", master);
  await run("package.json", master);
  // 草稿区对主人同样封禁：/tmp/yugang 在绝对路径封禁列表里，与身份无关
  await assert.rejects(() => run(join(SAND_ROOT, "draft.md"), master), blocked);

  // 非主人 / subagent_result 回注轮 / 没传身份的调用方（主鱼工具面与子代理当前都不传）：绝对路径硬拒，不探测存在性、不回退仓库根
  for (const [label, importer] of [
    ["群友", groupMember],
    ["回注轮", subagentResult],
    ["未传身份", undefined],
  ] as const) {
    await assert.rejects(() => run(absFile, importer), blocked, `${label}：媒体根外的绝对路径`);
    await assert.rejects(() => run(join(mediaRoot, "inbound", "cat.png"), importer), blocked, `${label}：媒体根内的绝对路径`);
    await assert.rejects(() => run(join(mediaRoot, "inbound", "nope.png"), importer), blocked, `${label}：绝对路径不探测存在性`);
    await assert.rejects(() => run("inbound/link-abs.png", importer), blocked, `${label}：符号链接指向媒体根外`);
    await assert.rejects(() => run("package.json", importer), blocked, `${label}：仓库根回退只给主人`);
    await assert.rejects(() => run("inbound/../../escape.png", importer), blocked, `${label}：\`..\` 逃出媒体根`);
  }
  // 非主人的媒体根内相对路径照常可用
  await run("inbound/cat.png", groupMember);
  await run("inbound/cat.png");
  assert.deepEqual(
    writes.map((w) => w.path),
    [basename(absFile), "cat.png", "link-abs.png", "package.json", "cat.png", "cat.png"],
  );
});

test("sandbox_import 主人档经工具面接线（F-437c31b38024）：主人轮经 createSandboxImportTool 可导入绝对路径与仓库根相对路径，群友轮仍硬拒且不触达 sidecar", async (t) => {
  const writes: SandboxWriteBinaryRequest[] = [];
  const stub = makeStubClient({
    writeBinary: async (req) => {
      writes.push(req);
      return { path: req.path, bytes: req.data.byteLength };
    },
  });
  const absFile = join(tmpdir(), `yg-imp-wired-abs-${process.pid}.png`);
  writeFileSync(absFile, PNG);
  t.after(() => rmSync(absFile, { force: true }));

  // 主人轮：triggerOf 给出的 userId === master（10001），deps 把本轮 trigger 交给内核核对后放行主人档
  const master = makeSandboxTools(t, { sandboxClient: stub, master: "10001", triggerUserId: 10001 });
  const masterImport = master.tools.get("sandbox_import")!;
  const masterApi = kernelApi("conv-imp-master");
  const masterResults = [
    await callKernel(masterImport, { source: absFile }, masterApi),
    await callKernel(masterImport, { source: "package.json" }, masterApi),
    // 凭据硬封禁对主人同样生效（判定先于存在性，与本机是否有 .env 无关）
    await callKernel(masterImport, { source: ".env" }, masterApi),
  ];
  assert.equal(masterResults.length, 3);
  assert.equal(masterResults[0]!.isError, false, `主人轮绝对路径应成功：${masterResults[0]!.text}`);
  assert.match(masterResults[0]!.text, /已将外部文件导入沙盒：\S+（16 字节）/);
  assert.ok(!masterResults[0]!.text.includes(tmpdir()), "回执不得泄露宿主路径");
  assert.equal(masterResults[1]!.isError, false, `主人轮仓库根回退应成功：${masterResults[1]!.text}`);
  assert.match(masterResults[1]!.text, /已将外部文件导入沙盒：package\.json（\d+ 字节）/);
  assert.equal(masterResults[2]!.isError, true, "凭据硬封禁对主人同样生效");
  assert.match(masterResults[2]!.text, /不允许导入/);
  assert.deepEqual(writes.map((w) => w.path), [basename(absFile), "package.json"]);

  // 群友轮（triggerUserId 99999 ≠ master）：同样的两个来源一律硬拒，不探测存在性、不触达 writeBinary
  const member = makeSandboxTools(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const memberImport = member.tools.get("sandbox_import")!;
  const memberApi = kernelApi("conv-imp-member");
  const memberResults = [
    await callKernel(memberImport, { source: absFile }, memberApi),
    await callKernel(memberImport, { source: "package.json" }, memberApi),
    // 媒体根内相对路径仍走非主人档：文件不存在报 missing 而非 blocked，证明身份闸没有误伤普通相对路径
    await callKernel(memberImport, { source: "inbound/cat.png" }, memberApi),
  ];
  assert.equal(memberResults.length, 3);
  for (const [i, r] of memberResults.slice(0, 2).entries()) {
    assert.equal(r.isError, true, `群友轮 ${i === 0 ? "绝对路径" : "仓库根回退"}必须被拒`);
    assert.match(r.text, /不允许导入/);
    assert.ok(!r.text.includes(tmpdir()) && !r.text.includes(basename(absFile)), "拒绝回执不得回显宿主路径");
  }
  assert.equal(memberResults[2]!.isError, true);
  assert.ok(!/不允许导入/.test(memberResults[2]!.text), `群友轮媒体根内相对路径不应被身份闸拒绝：${memberResults[2]!.text}`);
  assert.deepEqual(writes.map((w) => w.path), [basename(absFile), "package.json"], "群友轮绝不触达 writeBinary");
});

test("sandbox_import 硬封禁凭据/伪文件系统/跨群数据文件及符号链接绕过，且绝不触达 writeBinary", async (t) => {
  let writes = 0;
  const stub = makeStubClient({
    writeBinary: async () => {
      writes += 1;
      return { path: "leak.bin", bytes: 1 };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });

  // 真实数据文件（fish.db / chatlog/...）只做只读探测：测试前后状态必须一致，绝不写入或删除
  const realFishDb = join(DATA_HOME, "fish.db");
  const realChatlog = join(DATA_HOME, "chatlog");
  const before = [dataHomeFileState(realFishDb), dataHomeFileState(realChatlog)];

  // 真实存在的敏感目标放在临时目录 / DATA_HOME 专用探针目录，再经 mediaRoot 内符号链接指过去
  const secretHome = mkdtempSync(join(tmpdir(), "yg-imp-secret-"));
  const dataProbe = plantDataHomeProbe(t);
  sweepDataHomeIfEmpty(t);
  t.after(() => {
    rmSync(secretHome, { recursive: true, force: true });
    assert.deepEqual([dataHomeFileState(realFishDb), dataHomeFileState(realChatlog)], before, "测试不得改动真实数据文件");
  });
  writeFileSync(join(secretHome, ".env"), "MASTER_QQ=1\n");
  mkdirSync(join(secretHome, "config"));
  writeFileSync(join(secretHome, "config", "auth.json"), "{}");
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  mkdirSync(join(mediaRoot, "browser"), { recursive: true });
  writeFileSync(join(mediaRoot, "browser", "shot.png"), PNG);
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), PNG);
  symlinkSync(join(secretHome, ".env"), join(mediaRoot, "inbound", "leaf-env.png"));
  symlinkSync(join(secretHome, "config"), join(mediaRoot, "inbound", "cfgdir"));
  symlinkSync(dataProbe.dir, join(mediaRoot, "inbound", "datadir"));
  // 指向媒体根内围栏目录（browser/ 截屏、meme-inbox/ 待收）的叶子与中间目录符号链接
  symlinkSync(join(mediaRoot, "meme-inbox", "a.png"), join(mediaRoot, "inbound", "inbox-link.png"));
  symlinkSync(join(mediaRoot, "browser"), join(mediaRoot, "inbound", "bdir"));

  const blockedSources = [
    ".env",
    ".ENV",
    ".env.bak",
    "config/auth.json",
    "CONFIG/AUTH.JSON",
    "config/auth.json.bak-20261114",
    join(REPO_ROOT, ".env"),
    AUTH_PATH,
    `${AUTH_PATH}.bak-20261114`,
    "var/cliproxyapi/config.yaml",
    "Var/ClipProxyAPI/config.yaml",
    "var/browser-profiles/p/cookies",
    "var/wechat/state.json",
    "/proc/self/environ",
    "/sys/kernel/notes",
    "/dev/null",
    "/run/secrets/token",
    // 跨群 DATA_HOME 文件：仓库根相对（var/...）与绝对路径都按词法封禁，不依赖文件是否存在
    "var/fish.db",
    "var/chatlog/2026-12-09.jsonl",
    "var/workspace/other/file.txt",
    join(DATA_HOME, "fish.db"),
    join(DATA_HOME, "chatlog", "2026-12-09.jsonl"),
    join(DATA_HOME, "workspace", "other", "file.txt"),
    // 媒体根内的出口围栏目录：browser/ 截屏与 meme-inbox/ 待收不得经沙盒洗白绕过 say_media / look 的围栏
    "browser/shot.png",
    "Browser/shot.png",
    "meme-inbox/a.png",
    "MEME-INBOX/a.png",
    join(mediaRoot, "browser", "shot.png"),
    join(mediaRoot, "meme-inbox", "a.png"),
    BROWSER_MEDIA_ROOT,
    // 符号链接：叶子 → .env / meme-inbox；中间目录 → config/、DATA_HOME 探针、browser/
    "inbound/leaf-env.png",
    "inbound/inbox-link.png",
    "inbound/cfgdir/auth.json",
    "inbound/datadir/probe.txt",
    "inbound/bdir/shot.png",
  ];
  // AGENT_MAX_TURNS=16：分批（每批 9 个调用同住一条 assistant 消息）；期望一致，批内顺序无关
  const batches: Array<ReturnType<typeof fauxToolCall>[]> = [];
  for (let i = 0; i < blockedSources.length; i += 9) {
    batches.push(blockedSources.slice(i, i + 9).map((source) => fauxToolCall("sandbox_import", { source })));
  }
  const { toolResults } = await runToolTurns(boot, batches);
  const results = toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(results.length, blockedSources.length);
  assert.deepEqual(
    results.filter((r) => !r.isError || !/不允许导入/.test(r.text)),
    [],
    "所有敏感来源都必须以 blocked 文案拒绝",
  );
  for (const r of results) {
    assert.ok(!r.text.includes(secretHome) && !r.text.includes(DATA_HOME), `封禁回执不得回显宿主路径：${r.text}`);
  }
  assert.equal(writes, 0, "被封禁的导入绝不能触达 writeBinary");

  // 裸写真实数据文件名（fish.db / chatlog/...）：绝不为了测试去创建它；存在则必须按封禁回执（只读探测），不存在则按「不存在」
  const bareWrites = writes;
  const bareNames = ["fish.db", "chatlog/2026-12-09.jsonl"];
  const bareBatches: Array<ReturnType<typeof fauxToolCall>[]> = [];
  for (let i = 0; i < bareNames.length; i += 9) {
    bareBatches.push(bareNames.slice(i, i + 9).map((source) => fauxToolCall("sandbox_import", { source })));
  }
  const second = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const bare = await runToolTurns(second.boot, bareBatches);
  const bareResults = bare.toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(bareResults.length, bareNames.length);
  for (const [i, r] of bareResults.entries()) {
    assert.equal(r.isError, true, `${bareNames[i]} 不应被导入`);
    if (lexicallyExists(join(DATA_HOME, bareNames[i]!))) {
      assert.match(r.text, /不允许导入/, `真实存在的 ${bareNames[i]} 裸名应按封禁回执：${r.text}`);
    } else {
      assert.match(r.text, /不存在/, `不存在的 ${bareNames[i]} 裸名应按不存在回执：${r.text}`);
    }
  }
  assert.equal(writes, bareWrites, "裸名探测不得触达 writeBinary");
});

test("sandbox_import 区分 missing / not_file / too_big 与非法 source、dest", async (t) => {
  const stub = makeStubClient();
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(mediaRoot, "inbound", "dir.png"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "cat.png"), PNG);
  // 稀疏文件（不占磁盘）：16 MiB + 1 不再触发宿主硬上限（单文件上限以 sidecar 的 maxImportBytes 为唯一事实源），
  // 超过宿主安全封顶 64 MiB（与 policy.ts 的 maxWorkspaceBytes 硬上限对齐）才判过大
  writeFileSync(join(mediaRoot, "inbound", "sixteen.bin"), "");
  truncateSync(join(mediaRoot, "inbound", "sixteen.bin"), 16 * 1024 * 1024 + 1);
  writeFileSync(join(mediaRoot, "inbound", "huge.bin"), "");
  truncateSync(join(mediaRoot, "inbound", "huge.bin"), SANDBOX_MAX_TRANSFER_BYTES + 1);
  assert.equal(SANDBOX_MAX_TRANSFER_BYTES, 64 * 1024 * 1024, "宿主安全封顶必须与 policy.ts 的 maxWorkspaceBytes 硬上限对齐");

  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ source: "inbound/nope.png" }, /不存在/],
    // 非主人轮的绝对路径硬拒：不探测存在性（不是「不存在」），也不回显宿主路径
    [{ source: join(mediaRoot, "inbound", "nope.png") }, /不允许导入/],
    [{ source: "inbound/dir.png" }, /不是普通文件/],
    [{ source: "inbound/huge.bin" }, /过大/],
    [{ source: "   " }, /source/],
    [{ source: "inbound/cat.png", dest: "" }, /dest/],
    [{ source: "inbound/cat.png", dest: ".hidden.png" }, /dest/],
    [{ source: "inbound/cat.png", dest: "a/../escape.png" }, /dest/],
    [{ source: "inbound/cat.png", dest: "images/" }, /dest/],
    [{ source: "inbound/cat.png", dest: "./a.png" }, /dest/],
    [{ source: "inbound/cat.png", dest: "images/./a.png" }, /dest/],
    [{ source: "inbound/cat.png", dest: "images/.hidden.png" }, /dest/],
    [{ source: "inbound/cat.png", dest: join(mediaRoot, "abs.png") }, /dest/],
  ];
  const { toolResults } = await runToolTurn(
    boot,
    cases.map(([args]) => fauxToolCall("sandbox_import", args)),
  );
  const results = toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(results.length, cases.length);
  for (const [i, r] of results.entries()) {
    assert.equal(r.isError, true, `用例 ${JSON.stringify(cases[i]?.[0])} 应报错：${r.text}`);
    assert.match(r.text, cases[i]![1], `用例 ${JSON.stringify(cases[i]?.[0])} 文案不符：${r.text}`);
    assert.ok(!r.text.includes(mediaRoot), "错误回执不得回显宿主路径");
  }
});

test("sandbox_import 沙盒不可用报 unavailable；sidecar 413 payload_too_large 归为 too_big，其它失败归为 failed", async (t) => {
  // 未注入 sandboxClient 也未配置 sandboxUrl
  const noClient = makeBoot(t, { master: "10001", triggerUserId: 99999 });
  mkdirSync(join(noClient.mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(noClient.mediaRoot, "inbound", "cat.png"), PNG);
  const unavailable = await runToolTurn(noClient.boot, [
    fauxToolCall("sandbox_import", { source: "inbound/cat.png" }),
  ]);
  const unavailableResult = unavailable.toolResults.find((r) => r.toolName === "sandbox_import");
  assert.ok(unavailableResult);
  assert.equal(unavailableResult.isError, true);
  assert.match(unavailableResult.text, /沙盒服务当前不可用/);

  let calls = 0;
  const stub = makeStubClient({
    writeBinary: async () => {
      calls += 1;
      if (calls === 1) throw new SandboxClientError("unavailable", "down");
      if (calls === 2) {
        return Promise.reject(new SandboxClientError("bad_request", "单文件大小超过上限", { status: 413, remoteCode: "payload_too_large" }));
      }
      throw new SandboxClientError("http_error", "boom /hosts/secret", { status: 500 });
    },
  });
  const wired = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  mkdirSync(join(wired.mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(wired.mediaRoot, "inbound", "cat.png"), PNG);
  const { toolResults } = await runToolTurn(wired.boot, [
    fauxToolCall("sandbox_import", { source: "inbound/cat.png" }),
    fauxToolCall("sandbox_import", { source: "inbound/cat.png" }),
    fauxToolCall("sandbox_import", { source: "inbound/cat.png" }),
  ]);
  const results = toolResults.filter((r) => r.toolName === "sandbox_import");
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((r) => r.isError),
    [true, true, true],
  );
  assert.match(results[0]!.text, /沙盒服务当前不可用/);
  assert.match(results[1]!.text, /过大/);
  assert.match(results[2]!.text, /导入沙盒文件失败（boom \/hosts\/secret）/);
  assert.equal(calls, 3);
});

test("sandbox_import / sandbox_write / sandbox_export 同一轮合计超过 20 次不再被轮内次数上限拦截", async (t) => {
  const writes: string[] = [];
  const imports: string[] = [];
  let exports = 0;
  const stub = makeStubClient({
    write: async (req) => {
      writes.push(req.path);
      return { path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    writeBinary: async (req) => {
      imports.push(req.path);
      return { path: req.path, bytes: req.data.byteLength };
    },
    readBinary: async (req) => {
      exports += 1;
      return { path: req.path, data: PNG, bytes: PNG.byteLength };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  writeFileSync(join(mediaRoot, "cat.png"), PNG);

  // 原每轮 20 次 fs 额度：24 次写 + 2 次导入 + 1 次导出 = 27 次（超过 20）全部放行；
  // AGENT_MAX_TURNS=16：分批（每批 ≤ 10 个调用同住一条 assistant 消息），期望全部成功，批内顺序无关
  const writeCalls = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => fauxToolCall("sandbox_write", { path: `f${from + i}.txt`, content: "x" }));
  const { toolResults } = await runToolTurns(boot, [
    writeCalls(0, 10),
    writeCalls(10, 20),
    writeCalls(20, 24),
    [
      fauxToolCall("sandbox_import", { source: "cat.png" }),
      fauxToolCall("sandbox_import", { source: "cat.png", dest: "images/cat.png" }),
    ],
    [fauxToolCall("sandbox_export", { path: "charts/plot.png" })],
  ]);
  const fsResults = toolResults.filter((r) => ["sandbox_write", "sandbox_import", "sandbox_export"].includes(r.toolName));
  assert.equal(fsResults.length, 27);
  for (const r of fsResults) {
    assert.equal(r.isError, false, `${r.toolName} 应成功：${r.text}`);
    assert.doesNotMatch(r.text, /次数已达上限|次数已用满|跑满/, "不得再出现轮内次数上限回执");
  }
  assert.equal(writes.length, 24, "24 次写入应全部触达 sidecar");
  assert.deepEqual([...imports].sort(), ["cat.png", "images/cat.png"], "2 次导入应全部触达 writeBinary");
  assert.equal(exports, 1, "导出应触达 readBinary");
  const exportResult = toolResults.find((r) => r.toolName === "sandbox_export");
  assert.ok(exportResult);
  assert.equal(readFileSync(join(mediaRoot, exportedRef(exportResult.text))).equals(PNG), true, "导出文件应原样落盘");
});

// ---------------------------------------------------------------------------
// sandbox_export
// ---------------------------------------------------------------------------

/** 从导出回执里取出 `sandbox/<filename>` 相对路径。 */
function exportedRef(text: string): string {
  const match = /：(sandbox\/\S+)（\d+ 字节）/.exec(text);
  assert.ok(match, `回执应包含 sandbox/ 相对路径与字节数：${text}`);
  return match[1]!;
}

test("sandbox_export：把沙盒文件按原始字节原子写到 <mediaRoot>/sandbox/<ts>-<rand6>-<name>，回执含相对路径与字节数", async (t) => {
  const reads: SandboxReadBinaryRequest[] = [];
  const big = Buffer.concat([PNG, Buffer.alloc(64 * 1024, 7)]);
  const stub = makeStubClient({
    readBinary: async (req) => {
      reads.push(req);
      return { path: req.path, data: big, bytes: big.byteLength };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });

  const { toolResults } = await runToolTurn(boot, [
    fauxToolCall("sandbox_export", { path: "charts/plot.png" }),
    fauxToolCall("sandbox_export", { path: "charts/plot.png", name: "result.png" }),
  ]);
  const results = toolResults.filter((r) => r.toolName === "sandbox_export");
  assert.equal(results.length, 2);
  for (const r of results) assert.equal(r.isError, false, `应成功：${r.text}`);

  // 默认 name 取 basename；显式 name 作为后缀；文件名 = 13 位毫秒时间戳-6 位十六进制随机-安全名
  assert.match(
    results[0]!.text,
    /^已将沙盒文件导出至媒体目录：sandbox\/\d{13}-[0-9a-f]{6}-plot\.png（65552 字节），可供 say_media 或 look 使用$/,
  );
  assert.match(results[1]!.text, /：sandbox\/\d{13}-[0-9a-f]{6}-result\.png（65552 字节），可供 say_media 或 look 使用$/);
  for (const r of results) assert.ok(!r.text.includes(mediaRoot), "回执只给媒体根相对路径，不回显宿主路径");

  assert.deepEqual(
    reads.map((r) => r.path),
    ["charts/plot.png", "charts/plot.png"],
  );
  assert.equal(new Set(reads.map((r) => r.sessionId)).size, 1, "同一会话只对应一个沙盒 session");

  // 落盘字节一致、无临时文件残留、文件名不撞车（两次导出可能落在同一毫秒，排序由随机后缀决定：按安全名集合断言，不依赖顺序）
  const files = readdirSync(join(mediaRoot, "sandbox")).sort();
  assert.equal(files.length, 2);
  assert.deepEqual(
    files.map((f) => /^\d{13}-[0-9a-f]{6}-(.+)$/.exec(f)?.[1]).sort(),
    ["plot.png", "result.png"],
    files.join(","),
  );
  assert.notEqual(files[0], files[1]);
  for (const file of files) {
    assert.match(file, /^\d{13}-[0-9a-f]{6}-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/);
    assert.ok(readFileSync(join(mediaRoot, "sandbox", file)).equals(big), `${file} 应与沙盒内字节一致`);
  }

  // 导出路径可直接交给 say_media / look：不在 meme-inbox/ 或 browser/ 围栏内，且通过出口媒体校验
  for (const r of results) {
    const ref = exportedRef(r.text);
    assert.equal(inMemeInbox(mediaRoot, ref), false);
    assert.equal(inBrowserMedia(mediaRoot, ref), false);
    assert.equal(validateMedia(ref, { ...DEFAULT_LIMITS, mediaRoot }), null);
  }
});

test("sandbox_export 非法 path / name 在触达 readBinary 之前拒绝", async (t) => {
  let reads = 0;
  const stub = makeStubClient({
    readBinary: async (req) => {
      reads += 1;
      return { path: req.path, data: PNG, bytes: PNG.byteLength };
    },
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });

  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ path: "" }, /path/],
    [{ path: "   " }, /path/],
    [{ path: "charts/plot.png", name: "a/b.png" }, /name/],
    [{ path: "charts/plot.png", name: "../escape.png" }, /name/],
    [{ path: "charts/plot.png", name: ".hidden.png" }, /name/],
    [{ path: "charts/plot.png", name: "bad\u0000name.png" }, /name/],
    [{ path: "charts/plot.png", name: "bad name.png" }, /name/],
    [{ path: "charts/plot.png", name: "bad\nname.png" }, /name/],
    [{ path: "charts/plot.png", name: `${"x".repeat(97)}.png` }, /name/],
    [{ path: "charts/plot.png", name: "" }, /name/],
    // 默认名取 basename：点开头的隐藏名同样拒绝
    [{ path: "charts/.hidden.png" }, /name/],
    [{ path: "charts/" }, /path/],
  ];
  const { toolResults } = await runToolTurn(
    boot,
    cases.map(([args]) => fauxToolCall("sandbox_export", args)),
  );
  const results = toolResults.filter((r) => r.toolName === "sandbox_export");
  assert.equal(results.length, cases.length);
  for (const [i, r] of results.entries()) {
    assert.equal(r.isError, true, `用例 ${JSON.stringify(cases[i]?.[0])} 应报错：${r.text}`);
    assert.match(r.text, cases[i]![1], `用例 ${JSON.stringify(cases[i]?.[0])} 文案不符：${r.text}`);
  }
  assert.equal(reads, 0, "参数校验失败不得触达 readBinary");
  assert.equal(existsSync(join(mediaRoot, "sandbox")), false, "参数校验失败不得创建导出目录");
});

test("sandbox_export 沙盒不可用报 unavailable；sidecar not_found / quota_exceeded 归为 failed；超单文件上限的数据不落盘", async (t) => {
  // 未注入 sandboxClient 也未配置 sandboxUrl
  const noClient = makeBoot(t, { master: "10001", triggerUserId: 99999 });
  const unavailable = await runToolTurn(noClient.boot, [
    fauxToolCall("sandbox_export", { path: "charts/plot.png" }),
  ]);
  const unavailableResult = unavailable.toolResults.find((r) => r.toolName === "sandbox_export");
  assert.ok(unavailableResult);
  assert.equal(unavailableResult.isError, true);
  assert.match(unavailableResult.text, /沙盒服务当前不可用/);

  let calls = 0;
  const oversized = Buffer.alloc(SANDBOX_MAX_TRANSFER_BYTES + 1, 1);
  const stub = makeStubClient({
    readBinary: async (req) => {
      calls += 1;
      if (calls === 1) {
        throw new SandboxClientError("bad_request", "文件不存在：charts/plot.png", { status: 400, remoteCode: "not_found" });
      }
      if (calls === 2) {
        throw new SandboxClientError("bad_request", "文件过大，超出二进制读取上限（16777216 字节）", {
          status: 400,
          remoteCode: "quota_exceeded",
        });
      }
      return { path: req.path, data: oversized, bytes: oversized.byteLength };
    },
  });
  const wired = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const { toolResults } = await runToolTurn(wired.boot, [
    fauxToolCall("sandbox_export", { path: "charts/plot.png" }),
    fauxToolCall("sandbox_export", { path: "charts/plot.png" }),
    fauxToolCall("sandbox_export", { path: "charts/plot.png" }),
  ]);
  const results = toolResults.filter((r) => r.toolName === "sandbox_export");
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((r) => r.isError),
    [true, true, true],
  );
  assert.match(results[0]!.text, /导出沙盒文件失败（文件不存在：charts\/plot\.png）/);
  assert.match(results[1]!.text, /导出沙盒文件失败（文件过大，超出二进制读取上限（16777216 字节））/);
  assert.match(results[2]!.text, /过大/);
  assert.equal(calls, 3);
  assert.equal(existsSync(join(wired.mediaRoot, "sandbox")), false, "失败路径不得留下导出目录或半成品文件");
});

test("sandbox_export：宿主不再硬编码 16 MiB，16 MiB + 1 的导出原样落盘（单文件上限以 sidecar maxImportBytes 为唯一事实源）", async (t) => {
  const big = Buffer.concat([PNG, Buffer.alloc(16 * 1024 * 1024 + 1 - PNG.byteLength, 9)]);
  const stub = makeStubClient({
    readBinary: async (req) => ({ path: req.path, data: big, bytes: big.byteLength }),
  });
  const { boot, mediaRoot } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const { toolResults } = await runToolTurn(boot, [
    fauxToolCall("sandbox_export", { path: "out.bin", name: "big.bin" }),
  ]);
  const result = toolResults.find((r) => r.toolName === "sandbox_export");
  assert.ok(result);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /sandbox\/\d{13}-[0-9a-f]{6}-big\.bin（16777217 字节）/);
  const ref = exportedRef(result.text);
  assert.equal(readFileSync(join(mediaRoot, ref)).byteLength, big.byteLength);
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

test("isValidImportDest 拒绝末尾斜杠、. 与 .. 分段、任意嵌套层的隐藏段、绝对路径、反斜杠与 NUL", () => {
  for (const bad of [
    "",
    "images/",
    "images//",
    "./a.png",
    "a/./b.png",
    "a/../b.png",
    "..",
    ".",
    ".hidden.png",
    "images/.hidden.png",
    "images/.git/config",
    "/abs.png",
    "a\\b.png",
    "a\0b.png",
    " ",
  ]) {
    assert.equal(isValidImportDest(bad), false, `应拒绝：${JSON.stringify(bad)}`);
  }
  for (const ok of ["cat.png", "images/input.png", "a.b/c-d_e.png", "图片.png", "deep/nested/dir/file.bin"]) {
    assert.equal(isValidImportDest(ok), true, `应放行：${JSON.stringify(ok)}`);
  }
});

test("探针只落在 DATA_HOME 的专用随机目录且以排他方式创建，真实数据文件（fish.db / chatlog）前后状态不变", (t) => {
  const realFishDb = join(DATA_HOME, "fish.db");
  const realChatlog = join(DATA_HOME, "chatlog");
  const before = [dataHomeFileState(realFishDb), dataHomeFileState(realChatlog)];
  const probe = plantDataHomeProbe(t);
  assert.match(probe.file, /\/\.yg-import-probe-\d+-[0-9a-f]{6}\/probe\.txt$/);
  assert.equal(dirnameSync(probe.file), probe.dir);
  assert.equal(dirnameSync(probe.dir), DATA_HOME);
  assert.ok(existsSync(probe.file));
  assert.deepEqual([dataHomeFileState(realFishDb), dataHomeFileState(realChatlog)], before, "放置探针不得改动真实数据文件");
  // 再次放置：随机目录不同，互不覆盖
  const probe2 = plantDataHomeProbe(t);
  assert.notEqual(probe.dir, probe2.dir);
  assert.ok(existsSync(probe2.file));
  // 全部探针注册完之后再回收空的 DATA_HOME（非递归，非空即保留）
  sweepDataHomeIfEmpty(t);
  assert.deepEqual([dataHomeFileState(realFishDb), dataHomeFileState(realChatlog)], before, "放置探针不得改动真实数据文件");
});
