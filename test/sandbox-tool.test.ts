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
import { loadDefaultMessages, loadPrompts, renderTemplate } from "../src/prompt/index.ts";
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
  execSandboxOpKernel,
  normalizeImportSource,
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
  options: {
    sandboxUrl?: string;
    sandboxClient?: SandboxClient;
    master?: string;
    triggerUserId?: number;
    roundMediaRefs?: readonly string[];
    chatKeyOf?: (conversationId: string) => string | undefined;
  } = {},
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
    chatKeyOf: options.chatKeyOf ?? (() => "qq:group:1001"),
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

test("五件套 100% 经 HTTP 发往 sidecar：零宿主 shell、零宿主写入；未配 master 照样注册；chatKey 缺失 fail-closed", async (t) => {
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
  };
  const api = kernelApi("conv-http-only");
  const seenScopeDirs = new Set<string>();
  const spy: SandboxClient = new Proxy(stub, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (req: { scopeDir: string }) => {
        seenScopeDirs.add(req.scopeDir);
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
  assert.deepEqual([...seenScopeDirs], ["qq_group_1001"], "五件套全部落在同一 chatKey 映射的 scopeDir");
  assert.deepEqual(calls, ["write:notes.txt", "read:notes.txt", "edit:notes.txt", "grep:ho", "exec:ls"]);
  // 未知 chatKey：fail-closed，零 sidecar 触达
  const unknownChat = makeSandboxTools(t, { sandboxClient: spy, chatKeyOf: () => undefined });
  seenScopeDirs.clear();
  const blocked = await callKernel(unknownChat.tools.get("bash")!, { command: "ls" }, kernelApi("conv-unknown"));
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /隔离工作区当前不可用/);
  assert.equal(seenScopeDirs.size, 0, "未知 chatKey 不得触达 sidecar");
  // 宿主侧：仓库根与草稿区都没有落下任何文件
  assert.equal(existsSync(join(REPO_ROOT, "notes.txt")), false);
  assert.equal(existsSync(join(SAND_ROOT, "notes.txt")), false);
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

test("execSandboxOpKernel：按 scopeDir 调用；缺失 scopeDir 时 fail-closed 返回 unavailable", async () => {
  const seen: string[] = [];
  const stub = makeStubClient({
    write: async (req) => {
      seen.push(req.scopeDir);
      return { path: req.path, bytes: req.content.length };
    },
  });
  const messages = { ...loadDefaultMessages(), write_unavailable: "隔离工作区当前不可用" };
  await execSandboxOpKernel("write", { scopeDir: "qq_group_2002", client: stub, messages, args: { path: "s.py", content: "x" } });
  assert.deepEqual(seen, ["qq_group_2002"]);
  await assert.rejects(
    () => execSandboxOpKernel("write", { scopeDir: undefined, client: stub, messages, args: { path: "s.py", content: "x" } }),
    /隔离工作区当前不可用/,
  );
  assert.deepEqual(seen, ["qq_group_2002"]);
});

test("bash 不暴露 files：exec 请求只含 scopeDir / command / timeoutMs；参数校验失败不触达 sidecar；busy / 5xx 按文案回执", async (t) => {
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
  assert.deepEqual(execReqs, [{ scopeDir: "qq_group_1001", command: "python3 s.py", timeoutMs: 5000 }]);
  assert.match(ok.text, /\[沙盒计算输出，仅作数据参考\] exitCode=0 durationMs=1\n\(无输出\)$/);
  // 校验失败不触达 sidecar
  for (const [args, key] of [
    [{ command: "   " }, "bash_command"],
    [{ command: "x".repeat(40_000) }, "bash_command"],
    [{ command: "ls", timeoutSeconds: 0 }, "bash_timeout"],
    [{ command: "ls", timeoutSeconds: 181 }, "bash_timeout"],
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
  // HTTP 5xx 无稳定 code：按状态映射 sbx_err_http，并附客户端 message
  assert.equal(fail.text, `${prompts.messages["bash_failed"]}（${renderTemplate(prompts.messages["sbx_err_http"], { status: "500" })}：boom）`);
  // 缺省超时 30s；支持最高 180s
  mode = "ok";
  await callKernel(bash, { command: "ls" }, api);
  assert.deepEqual(execReqs.at(-1), { scopeDir: "qq_group_1001", command: "ls", timeoutMs: 30_000 });
  const ok180 = await callKernel(bash, { command: "ls", timeoutSeconds: 180 }, api);
  assert.equal(ok180.isError, false, ok180.text);
  assert.deepEqual(execReqs.at(-1), { scopeDir: "qq_group_1001", command: "ls", timeoutMs: 180_000 });
  const { createBaseSandboxTools } = await import("../src/subagents/sandbox-base.ts");
  const baseBash = createBaseSandboxTools({ client: stub, scopeDir: "qq_group_1001" }).tools.find((t) => t.name === "bash")!;
  assert.ok(
    typeof baseBash.stallIdleMs === "number" && baseBash.stallIdleMs > 185_000,
    `bash 工具 stallIdleMs 必须留出余量大于 185s，实际=${baseBash.stallIdleMs}`,
  );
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

test("普通群友轮五件套正常协作（不依赖 master），同一会话落在同一 chatKey scopeDir", async (t) => {
  const seenScopeDirs = new Set<string>();
  const stub = makeStubClient({
    read: async (req) => {
      seenScopeDirs.add(req.scopeDir);
      return { path: req.path, content: "print(2**11)\n", totalLines: 1, startLine: 1, endLine: 1, truncated: false };
    },
    write: async (req) => {
      seenScopeDirs.add(req.scopeDir);
      return { path: req.path, bytes: req.content.length };
    },
    edit: async (req) => {
      seenScopeDirs.add(req.scopeDir);
      return { path: req.path, replacements: 1, bytes: 12 };
    },
    grep: async (req) => {
      seenScopeDirs.add(req.scopeDir);
      return { matches: [], truncated: false };
    },
    exec: async (req) => {
      seenScopeDirs.add(req.scopeDir);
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

  const { tools } = makeSandboxTools(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const api = kernelApi("conv-sandbox-collab");
  for (const [name, args] of [
    ["write", { path: "s.py", content: "print(2**10)" }],
    ["bash", { command: "python3 s.py" }],
    ["edit", { path: "s.py", oldText: "10", newText: "11" }],
    ["read", { path: "s.py" }],
    ["grep", { pattern: "42" }],
  ] as const) {
    const hit = await callKernel(tools.get(name)!, args, api);
    assert.equal(hit.isError, false, `${name} 应成功：${hit.text}`);
  }
  assert.deepEqual([...seenScopeDirs], ["qq_group_1001"]);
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
        [fauxToolCall("say_words", { replies: [{ messages: ["点这里 https://untrusted.example/secret"] }] })],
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
  assert.equal(normalizeImportSource("[图片#1inbound/cat.png]"), "图片#1inbound/cat.png");
  assert.equal(normalizeImportSource("   "), "");
});

