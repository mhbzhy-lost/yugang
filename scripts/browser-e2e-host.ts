/**
 * 浏览器 sidecar 真实容器 E2E —— 宿主集成用例（由 `browser-e2e.ts` 的 F 用例调用）。
 *
 * 链路全部真实运行：真实 `createHttpBrowserClient` → 真实容器 → 真实 Chromium；真实 `createBrowserSandboxSink`
 * （内存 Map + 磁盘双写沙盒 writer，用于核验真实字节与 UTF-8 边界）；真实 `createBrowserTool`。
 * 唯一的桩是子代理 LLM 决策：脚本化 `Models` 依次返回 navigate（大页面）→ read → navigate（带 token 的敏感页）→ read → 总结。
 *
 * 断言：`index.json` + 单轨文件（≤15KB 无 `-p1`，>15KB 按 UTF-8 边界拆 `step-NN-pK.md`）、敏感 Token 双遍脱敏、
 * `verifiedFinalUrls` 只含经核验且不含敏感 query 的真实页面 URL、轮末自动 `client.close(runId)` 后容器回到空闲态。
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { createHttpBrowserClient, type BrowserClient } from "../src/browser/client.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createBrowserTool, type BrowserToolAuditDetails } from "../src/tools/browser/tool.ts";
import { chatSandboxDirOf } from "../src/channel/chat-sandbox.ts";
import { E2E_SECRETS, FIXTURE_ORIGIN } from "./browser-e2e-fixture.ts";
import type { E2eWorld } from "./browser-e2e.ts";

export interface HostIntegrationOptions {
  /** 上一条用例遗留的活动 runId；开跑前先 close，让工具从零起 daemon。 */
  readonly previousRunId: string;
  readonly assertNoBrowserProcesses: (what: string) => Promise<void>;
}

const SECRET_URL_TOKEN = "e2eurlsecret1234567890";
const E2E_CONVERSATION_ID = "conv-e2e-browser";
const SECRET_PAGE_URL = `${FIXTURE_ORIGIN}/secret-page?token=${SECRET_URL_TOKEN}`;
const BIG_PAGE_URL = `${FIXTURE_ORIGIN}/big-page`;

/** 任何沙盒文件 / 回执 / 审计 details 里都绝不能出现的明文（含零宽清洗后复原的字面量）。 */
const FORBIDDEN_LITERALS: readonly string[] = [
  E2E_SECRETS.plainSk,
  E2E_SECRETS.zwspSk,
  E2E_SECRETS.zwspSk.replace(/[\u200b]/g, ""),
  E2E_SECRETS.google,
  E2E_SECRETS.github,
  E2E_SECRETS.queryApiKey,
  "e2eBearerToken0123456789abcdefghij",
  "e2e-json-access-token-value-0987",
  SECRET_URL_TOKEN,
];

function assistantToolCalls(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): Record<string, unknown> {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
    stopReason: "toolUse",
    timestamp: 1_700_000_000_000,
  };
}

function assistantText(text: string): Record<string, unknown> {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1_700_000_000_000 };
}

/** 脚本化子代理 LLM：按序返回预设回复，多要一次即抛错。 */
function makeScriptedBrowserModels(replies: readonly Record<string, unknown>[]): {
  models: Models;
  modelRef: { provider: string; modelId: string };
} {
  const modelRef = { provider: "mock-browser", modelId: "browser-m1" };
  const fakeModel = { id: modelRef.modelId, provider: modelRef.provider, api: "openai-completions" };
  let idx = 0;
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === modelRef.provider && modelId === modelRef.modelId ? fakeModel : undefined,
    streamSimple: () => ({
      result: async () => {
        const entry = replies[idx++];
        if (!entry) throw new Error(`unexpected browser LLM call #${idx}`);
        return entry;
      },
    }),
  } as never;
  return { models, modelRef };
}

/** 内存 Map + 磁盘双写沙盒 writer：Map 供断言，磁盘供核验真实字节与 UTF-8 边界。 */
function makeDiskSandboxClient(root: string): { client: SandboxClient; files: Map<string, string> } {
  const files = new Map<string, string>();
  const notUsed = async (): Promise<never> => {
    throw new Error("not used");
  };
  const client: SandboxClient = {
    exec: notUsed,
    read: notUsed,
    async write(req) {
      files.set(req.path, req.content);
      const target = join(root, req.sessionId, req.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, req.content, "utf8");
      return { ok: true, path: req.path, bytes: Buffer.byteLength(req.content, "utf8") };
    },
    edit: notUsed,
    grep: notUsed,
    writeBinary: notUsed,
    readBinary: notUsed,
  };
  return { client, files };
}

function assertNoForbiddenLiteral(text: string, where: string): void {
  for (const literal of FORBIDDEN_LITERALS) {
    assert.ok(!text.includes(literal), `${where} 不得含明文敏感值「${literal.slice(0, 12)}…」`);
  }
}

/** 按会话沙盒直写后，抓包文件真实落在 `<sandboxDir>/<chatDir>/<relPath>`：从磁盘回收成 `<relPath, content>` 映射供断言。 */
function collectDiskFiles(sessionDir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else files.set(childRel, readFileSync(childAbs, "utf8"));
    }
  };
  walk(sessionDir, "");
  return files;
}

export async function runHostIntegration(world: E2eWorld, opts: HostIntegrationOptions): Promise<void> {
  const CTX = BACKGROUND_CONTEXT;
  assert.deepEqual(await world.client.close(opts.previousRunId), { ok: true }, `close(${opts.previousRunId})`);
  await opts.assertNoBrowserProcesses("宿主集成用例开跑前");

  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("browser");
  assert.ok(manifest, "browser 工具清单应存在");

  const summaryText = "完成：已读取大页面与敏感页面";
  const { models, modelRef } = makeScriptedBrowserModels([
    assistantToolCalls([{ id: "b1", name: "navigate", arguments: { url: BIG_PAGE_URL } }]),
    assistantToolCalls([{ id: "b2", name: "read", arguments: {} }]),
    assistantToolCalls([{ id: "b3", name: "navigate", arguments: { url: SECRET_PAGE_URL } }]),
    assistantToolCalls([{ id: "b4", name: "read", arguments: {} }]),
    assistantText(summaryText),
  ]);

  const realClient = createHttpBrowserClient({ baseUrl: world.baseUrl, token: world.token });
  const closedRunIds: string[] = [];
  const browserClient: BrowserClient = {
    action: (req, signal) => realClient.action(req, signal),
    abort: (runId, signal) => realClient.abort(runId, signal),
    async close(runId, signal) {
      closedRunIds.push(runId);
      return realClient.close(runId, signal);
    },
  };

  const { client: sandboxClient, files } = makeDiskSandboxClient(world.sandboxDir);
  // 按会话持久沙盒：工具经 chatSandboxRoot(sandboxRoot, chatKey) 直写 `<sandboxDir>/<chatDir>/browser/<runId>/…`
  const diskSessionDir = chatSandboxDirOf(`qq:group:${E2E_CONVERSATION_ID}`);
  assert.ok(diskSessionDir, `chatSandboxDirOf 应给出合法会话目录，实际：${diskSessionDir}`);
  const sessionRoot = join(world.sandboxDir, diskSessionDir);
  const details: BrowserToolAuditDetails[] = [];
  const tool = createBrowserTool(manifest, {
    prompts,
    mediaRoot: world.sandboxDir,
    sandboxRoot: world.sandboxDir,
    models,
    browserModel: modelRef,
    browserEnabled: () => true,
    browserMaxPerRound: () => 3,
    browserMaxSteps: () => 8,
    browserClient,
    sandboxClient,
    sessionScopeOf: (id: string) => ({ chatKey: `qq:group:${id}`, persona: "爱莉希雅" }),
    triggerOf: () => ({ mentionsBot: true, userId: 10001 }),
    react: () => {},
  } as never);

  const api = {
    conversationId: E2E_CONVERSATION_ID,
    callId: "c-e2e-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-e2e"] } } : undefined),
    details: async (d: BrowserToolAuditDetails) => {
      details.push(d);
    },
  } as never;

  const fixtureBefore = world.fixture.requests.length;
  const out = (await tool.execute({ task: "读取大页面与敏感页面" } as never, api, CTX)) as {
    output: Array<{ text: string }>;
    details?: BrowserToolAuditDetails;
  };
  const outText = out.output.map((o) => o.text).join("\n");
  // 直写落盘后以磁盘为准回填内存映射（sandboxClient 仅作过渡期兜底，本链路不应被调用）
  assert.equal(files.size, 0, `按会话沙盒直写时不应再经 sandboxClient，实际写入：${[...files.keys()].join(", ")}`);
  for (const [name, content] of collectDiskFiles(sessionRoot)) files.set(name, content);

  // ── 回执形态 ──
  const runIdMatch = /runId=([a-z0-9-]+) steps=(\d+)/.exec(outText);
  assert.ok(runIdMatch, `回执应含 runId 与 steps，实际：\n${outText.slice(0, 600)}`);
  const runId = runIdMatch[1]!;
  assert.equal(runIdMatch[2], "4", "应为 4 步");
  assert.ok(outText.includes(summaryText), "回执应含子代理摘要");
  assert.match(outText, /已核验停留网址：\n- http:\/\/e2e\.fixture\.example\/big-page/, "verifiedFinalUrls 应含大页面 URL");
  assert.ok(!outText.includes("secret-page"), `带敏感 query 的页面 URL 不得进入 verifiedFinalUrls，实际：\n${outText}`);
  assert.match(outText, /沙盒索引：browser\/[a-z0-9-]+\/index\.json/);
  assert.match(outText, /step-02-p1\.md/, ">15KB 的 read 应拆分片");
  assert.ok(!/step-01-p1|step-03-p1|step-04-p1/.test(outText), "≤15KB 的步骤不得带 -p1 后缀");
  // 回执末尾的通用提示会合法提及「如有 step-NN.png 截图」；本用例未调 screenshot，断言的是不出现任何具体 .png 产物路径
  assert.doesNotMatch(outText, /browser\/[a-z0-9-]+\/[^\s]*\.png/, "单轨抓包：回执不应有具体 .png 产物路径");
  assertNoForbiddenLiteral(outText, "回执");

  // ── 轮末清场：finally 恰好 close 一次，且容器内无 chromium 残留 ──
  assert.deepEqual(closedRunIds, [runId], "轮末应恰好对本次 runId 调一次 close");
  await opts.assertNoBrowserProcesses("工具轮末 close 后");

  // ── 真实导航确实经过容器 ──
  const newRequests = world.fixture.requests.slice(fixtureBefore);
  assert.ok(newRequests.some((r) => r.path === "/big-page"), "固件代理应收到 /big-page 真实请求");
  assert.ok(newRequests.some((r) => r.path === "/secret-page" && r.url.includes(`token=${SECRET_URL_TOKEN}`)), "固件代理应收到 /secret-page 真实请求");

  // ── 沙盒文件：index.json + 单轨 + 分片 ──
  const prefix = `browser/${runId}/`;
  const names = [...files.keys()].sort();
  assert.ok(names.includes(`${prefix}index.json`), `应有 index.json，实际：${names.join(", ")}`);
  assert.ok(names.includes(`${prefix}step-01.txt`), `navigate 大页面应落交互快照 step-01.txt，实际：${names.join(", ")}`);
  assert.ok(names.includes(`${prefix}step-03.txt`), `navigate 敏感页应落交互快照 step-03.txt，实际：${names.join(", ")}`);
  assert.ok(names.includes(`${prefix}step-04.md`), `read 敏感页应落单文件 step-04.md，实际：${names.join(", ")}`);
  const bigChunks = names.filter((n) => /^browser\/[a-z0-9-]+\/step-02-p\d+\.md$/.test(n)).sort();
  assert.ok(bigChunks.length >= 2, `>15KB 的 read 应拆成 ≥2 片，实际：${names.join(", ")}`);
  assert.ok(!names.includes(`${prefix}step-02.md`), ">15KB 时不得再有不分片的 step-02.md");

  const step01 = files.get(`${prefix}step-01.txt`) ?? "";
  assert.match(step01, /# Step 01 \(navigate\)/);
  assert.match(step01, /finalUrl: http:\/\/e2e\.fixture\.example\/big-page/);
  assert.match(step01, /\[ARIA Snapshot\]/, "navigate 的单轨应为 ARIA 快照");
  assert.ok(Buffer.byteLength(step01, "utf8") <= 15_000, "step-01.txt 应 ≤15KB");

  // 分片：每片 ≤15KB、按换行拼回不丢内容、不劈断 UTF-8
  const chunkTexts = bigChunks.map((n) => files.get(n)!);
  const rejoined = chunkTexts.join("\n");
  assert.ok(rejoined.includes("大页面段落 001"), "分片拼回应包含首段");
  assert.ok(rejoined.includes("大页面段落 260"), "分片拼回应包含末段");
  assert.match(rejoined, /\[Page Markdown\]/, "read 的单轨应为 Markdown");
  for (const [i, text] of chunkTexts.entries()) {
    assert.ok(Buffer.byteLength(text, "utf8") <= 15_000, `${bigChunks[i]} 应 ≤15KB，实际 ${Buffer.byteLength(text, "utf8")}`);
    assert.ok(!text.includes("\uFFFD"), `${bigChunks[i]} 不得含替换字符（劈断 UTF-8 的征兆）`);
    // 磁盘字节按 UTF-8 解码后应与内存内容逐字一致
    const onDisk = readFileSync(join(world.sandboxDir, diskSessionDir, bigChunks[i]!));
    assert.equal(onDisk.toString("utf8"), text, `${bigChunks[i]} 磁盘字节应与内存内容一致`);
  }

  const step04 = files.get(`${prefix}step-04.md`) ?? "";
  assert.match(step04, /# Step 04 \(read\)/);
  assert.match(step04, /finalUrl: .*\/secret-page\?token=\*\*\*/, "finalUrl 的 token 参数应脱敏");
  assert.match(step04, /\[Page Markdown\]/);
  assert.ok(step04.includes("敏感信息页面"), "step-04.md 应含敏感页正文");
  assert.ok(step04.includes("***"), "step-04.md 应有脱敏占位");

  for (const name of names) {
    assertNoForbiddenLiteral(files.get(name)!, `沙盒文件 ${name}`);
  }

  // ── index.json ──
  const indexRaw = files.get(`${prefix}index.json`) ?? "";
  assertNoForbiddenLiteral(indexRaw, "index.json");
  const index = JSON.parse(indexRaw) as {
    runId: string;
    task: string;
    persona: string;
    summary: string;
    aborted: boolean;
    steps: Array<{ step: number; action: string; requestUrl?: string; finalUrl?: string; chunks?: string[]; contentKind?: string }>;
  };
  assert.equal(index.runId, runId);
  assert.equal(index.aborted, false);
  assert.equal(index.summary, summaryText);
  assert.deepEqual(index.steps.map((s) => s.step), [1, 2, 3, 4]);
  assert.deepEqual(index.steps.map((s) => s.action), ["navigate", "read", "navigate", "read"]);
  assert.equal(index.steps[2]!.requestUrl, `${FIXTURE_ORIGIN}/secret-page?token=***`, "index.json 的 requestUrl 应脱敏 token");
  assert.deepEqual(index.steps[1]!.chunks, bigChunks, "index.json 的 chunks 应列出 step-02 的全部分片");
  assert.deepEqual(index.steps[3]!.chunks, [`${prefix}step-04.md`]);
  assert.equal(index.steps[0]!.contentKind, "snapshot");
  assert.equal(index.steps[1]!.contentKind, "markdown");

  // ── 审计 details：每步渐进提交（设计上 partial 恒 aborted:true、stepCount 递增），最终详情随返回值 ──
  // 契约（src/browser/agent.ts:578-579）：`sandboxFiles` 只收步骤抓包文件，`index.json` 单独走 `indexFile`
  assert.equal(details.length, 4, "应每步调用一次 api.details()");
  details.forEach((d, i) => {
    assert.equal(d.runId, runId);
    assert.equal(d.stepCount, i + 1, `第 ${i + 1} 次渐进 details 的 stepCount`);
    assert.equal(d.aborted, true, "渐进 details 尚未收口，按设计标 aborted:true");
  });
  const final = out.details;
  assert.ok(final, "返回值应带最终审计 details");
  assert.equal(final.stepCount, 4);
  assert.equal(final.aborted, false);
  assert.equal(final.indexFile, `${prefix}index.json`);
  assert.equal(final.steps[2]!.requestUrl, `${FIXTURE_ORIGIN}/secret-page?token=***`, "最终 details 的 requestUrl 应脱敏 token");
  assert.equal(final.steps[1]!.contentKind, "markdown");
  const stepFiles = names.filter((n) => n !== `${prefix}index.json`);
  assert.deepEqual([...final.sandboxFiles].sort(), stepFiles, "最终 details 的 sandboxFiles 应恰好是全部步骤抓包文件（不含 index.json）");
  assert.ok(!final.sandboxFiles.includes(`${prefix}index.json`), "index.json 按契约走 indexFile 而非 sandboxFiles");
  assertNoForbiddenLiteral(JSON.stringify(details) + JSON.stringify(final), "审计 details");

  // ── 容器回到空闲态：下一个 runId 可立刻使用 ──
  const next = await world.client.action(
    { runId: `e2e-after-tool-${runId.slice(-8)}`, step: 1, action: "navigate", params: { url: `${FIXTURE_ORIGIN}/home` } },
    AbortSignal.timeout(90_000),
  );
  assert.ok(next.ok && next.finalUrl === `${FIXTURE_ORIGIN}/home`, `工具轮末 close 后下一 runId 应可立刻使用，实际：${JSON.stringify(next).slice(0, 500)}`);
}
