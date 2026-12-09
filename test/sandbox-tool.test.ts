import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import { sandboxSessionIdOf } from "../src/tools/sandbox-shared.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function makeBoot(
  t: test.TestContext,
  options: {
    sandboxUrl?: string;
    sandboxClient?: SandboxClient;
    master?: string;
    triggerUserId?: number;
  } = {},
) {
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
    master: options.master ?? "10001",
    ...(options.sandboxUrl !== undefined ? { sandboxUrl: options.sandboxUrl } : {}),
    ...(options.sandboxClient !== undefined ? { sandboxClient: options.sandboxClient } : {}),
    triggerOf: () => ({
      mentionsBot: true,
      userId: options.triggerUserId ?? 99999,
      kind: "answer",
    }),
    emit: (_id, payload) => {
      outbox.push(payload.items.join("|"));
    },
    react: () => {},
  });

  return { faux, outbox, fishPromise, model: { provider: faux.provider.id, modelId: faux.models[0].id } };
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

async function runToolTurn(
  fishPromise: ReturnType<typeof openFish>,
  faux: ReturnType<typeof fauxProvider>,
  model: { provider: string; modelId: string },
  toolCalls: ReturnType<typeof fauxToolCall>[],
) {
  const open = await fishPromise;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "sandbox" })],
        { stopReason: "toolUse" },
      ),
      ...toolCalls.map((call) => fauxAssistantMessage([call], { stopReason: "toolUse" })),
      fauxAssistantMessage("done"),
    ]);
    const settled = await (await root.submit({ type: "input", content: "算一下" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    const toolResults = await collectToolResults(root);
    return { toolResults, open };
  } finally {
    await open.close();
  }
}

test("sandboxSessionIdOf 生成 32 位小写十六进制哈希且不含原始群号", () => {
  const id1 = sandboxSessionIdOf("group:123456789");
  const id2 = sandboxSessionIdOf("group:987654321");
  assert.match(id1, /^[a-f0-9]{32}$/);
  assert.notEqual(id1, id2);
  assert.ok(!id1.includes("123456789"));
});

test("未配置 sandboxUrl 与 sandboxClient 时 5 个工具均报 unavailable", async (t) => {
  const { faux, fishPromise, model } = makeBoot(t);
  const { toolResults } = await runToolTurn(fishPromise, faux, model, [
    fauxToolCall("sandbox_exec", { command: "python3 -c 'print(1)'" }),
    fauxToolCall("sandbox_write", { path: "a.py", content: "1" }),
    fauxToolCall("sandbox_read", { path: "a.py" }),
    fauxToolCall("sandbox_edit", { path: "a.py", oldText: "1", newText: "2" }),
    fauxToolCall("sandbox_grep", { pattern: "2" }),
  ]);

  const sandboxResults = toolResults.filter((r) => r.toolName.startsWith("sandbox_"));
  assert.equal(sandboxResults.length, 5);
  for (const r of sandboxResults) {
    assert.equal(r.isError, true, `${r.toolName} 应报错`);
    assert.match(r.text, /沙盒/);
  }
});

test("普通群友轮 5 个沙盒工具正常协作且主人专属 read 仍受 MASTER_QQ 拦截", async (t) => {
  const seenSessions = new Set<string>();
  const stub = makeStubClient({
    write: async (req) => {
      seenSessions.add(req.sessionId);
      return { path: req.path, bytes: req.content.length };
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

  const { faux, fishPromise, model } = makeBoot(t, { sandboxClient: stub, master: "10001", triggerUserId: 99999 });
  const open = await fishPromise;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "sandbox", limit: 10 }), fauxToolCall("tool_search", { query: "read", limit: 10 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("sandbox_write", { path: "s.py", content: "print(2**10)" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("sandbox_exec", { command: "python3 s.py" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("sandbox_edit", { path: "s.py", oldText: "10", newText: "11" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("sandbox_read", { path: "s.py" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("sandbox_grep", { pattern: "42" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read", { path: "package.json" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    ]);
    const settled = await (await root.submit({ type: "input", content: "算一下" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    const results = await collectToolResults(root);
    for (const name of ["sandbox_write", "sandbox_exec", "sandbox_edit", "sandbox_read", "sandbox_grep"]) {
      const hit = results.find((r) => r.toolName === name);
      assert.ok(hit, `应有 ${name} 调用结果`);
      assert.equal(hit.isError, false, `${name} 应成功：${hit.text}`);
    }
    const hostRead = results.find((r) => r.toolName === "read");
    assert.ok(hostRead);
    assert.equal(hostRead.isError, true, "非主人轮调用宿主 read 必须被拒");
    assert.equal(seenSessions.size, 1);
  } finally {
    await open.close();
  }
});

test("sandbox_exec 轮内上限 5 次，且 busy/unavailable 失败释放占位不占额度", async (t) => {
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

  const { faux, fishPromise, model } = makeBoot(t, { sandboxClient: stub });
  // 前 2 次失败释放占位 + 5 次成功 + 第 8 次应报轮内上限
  const calls = Array.from({ length: 8 }, (_, i) => fauxToolCall("sandbox_exec", { command: `printf ${i}` }));
  const { toolResults } = await runToolTurn(fishPromise, faux, model, calls);
  const execResults = toolResults.filter((r) => r.toolName === "sandbox_exec");
  assert.equal(execResults.length, 8);
  assert.equal(execResults[0]?.isError, true);
  assert.equal(execResults[1]?.isError, true);
  for (let i = 2; i < 7; i++) {
    assert.equal(execResults[i]?.isError, false, `第 ${i + 1} 次应成功`);
  }
  assert.equal(execResults[7]?.isError, true, "第 6 次成功额度应被拒");
});

test("sandbox_* 输出的 URL 绝不进入 seen-links 白名单（防链接洗白）", async (t) => {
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

  const { faux, outbox, fishPromise, model } = makeBoot(t, { sandboxClient: stub });
  const open = await fishPromise;
  try {
    const root = await open.harness.root(ctx, { agent: { model } });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "sandbox" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("sandbox_exec", { command: "printf url" })], { stopReason: "toolUse" }),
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
