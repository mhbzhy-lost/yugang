/**
 * Worker 工具 Schema 单源化（双源清零）：
 *  - 无独立工具包的 Worker 专属工具唯一来自 agents/worker/tools.json；
 *  - 已有工具包者（look / meme_add / recall_messages / screenshot_messages / remind）唯一来自 ToolManifest；
 *  - Worker 回报帧与超轮收尾 prompt 唯一来自 prompt/ 文案资产。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentBundle, loadPromptText } from "../src/prompt/index.ts";
import { AGENTS_ROOT, PROMPT_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { lookupGuide } from "../src/tools/tags/guides.ts";
import { createReadGuideTool } from "../src/worker/guides.ts";
import { createBlackboxBrowserTool } from "../src/worker/blackbox-browser.ts";
import { createBlackboxDrawTool } from "../src/worker/blackbox-draw.ts";
import {
  createWorkerFetchImageTool,
  createWorkerImageSearchTool,
  createWorkerLookTool,
} from "../src/worker/image-tools.ts";
import { buildWorkerToolset, loadDomainToolSpecs } from "../src/worker/tools.ts";
import { resolveWorkerPolicy } from "../src/worker/policy.ts";
import { runWorkerTurn } from "../src/worker/runner.ts";

const workerSpecs = loadAgentBundle(AGENTS_ROOT, "worker").tools;
const specOf = (name: string) => {
  const spec = workerSpecs.find((t) => t.name === name);
  assert.ok(spec, `agents/worker/tools.json 缺 ${name}`);
  return spec;
};

function expectSameAsSpec(tool: { name: string; description: string; parameters: unknown }, name: string): void {
  const spec = specOf(name);
  assert.equal(tool.description, spec.description, `${name} description 必须逐字来自 agents/worker/tools.json`);
  assert.deepEqual(tool.parameters, spec.parameters, `${name} parameters 必须逐字来自 agents/worker/tools.json`);
}

test("agents/worker/tools.json：含 Worker 专属 look / image_search / fetch_image，不含已有工具包的 meme_add 与悬空的 meme_update", () => {
  const names = workerSpecs.map((t) => t.name);
  for (const required of ["look", "read_guide", "browser_browse", "generate_image", "saucenao", "meme_search", "meme_list", "meme_inbox_scan", "meme_remove", "magnet_download", "http_download", "image_search", "fetch_image"]) {
    assert.ok(names.includes(required), `缺 ${required}`);
  }
  for (const forbidden of ["mode", "meme_add", "meme_update", "eh_browse"]) {
    assert.ok(!names.includes(forbidden), `${forbidden} 不应在 agents/worker/tools.json 里重复声明`);
  }
  // read_guide 以代码现行文案为准
  assert.match(specOf("read_guide").description, /调用领域工具前先读取对应指南/);
});

test("Worker 专属工具工厂：description / parameters 逐字来自 agents/worker/tools.json", () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-wtspec-"));
  try {
    expectSameAsSpec(createReadGuideTool({ policy: resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })! }), "read_guide");
    expectSameAsSpec(createBlackboxBrowserTool({ runBrowse: async () => ({ text: "ok" }) }), "browser_browse");
    expectSameAsSpec(
      createBlackboxDrawTool({ conversationId: "c", drawScopeId: "s", drawDeliveredPaths: new Set(), runDraw: async () => ({}) as never }),
      "generate_image",
    );
    expectSameAsSpec(createWorkerImageSearchTool({ apiKey: "k", mediaRoot }), "image_search");
    expectSameAsSpec(createWorkerFetchImageTool({ mediaRoot }), "fetch_image");
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("Worker 专属 look Schema 与 execute 一致：仅 ref，不声明主鱼专属的 mode", () => {
  const spec = specOf("look");
  assert.deepEqual(Object.keys(spec.parameters.properties ?? {}), ["ref"]);
});

test("buildWorkerToolset：所有工具 description / parameters 逐字来自领域 tools.json / agents/worker/tools.json 或 ToolManifest（不采信手写文案）", () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-wtspec-"));
  const manifests = [...loadToolManifests(join(PROMPT_ROOT, "..", "src", "tools"), { memeTags: ["开心"] }).values()];
  const manifestOf = (name: string) => {
    const m = manifests.find((x) => x.name === name);
    assert.ok(m, `缺 ${name} 的 ToolManifest`);
    return m;
  };
  const handmade = { type: "object", properties: {}, additionalProperties: false };
  try {
    const policy = resolveWorkerPolicy({
      kind: "group",
      groupId: "1",
      isMaster: true,
      aria2Configured: true,
      ehGroups: new Set(),
      gifAutoCollect: true,
      roundMediaRefs: [],
    })!;
    assert.ok(policy.recall && policy.screenshot && policy.remind && policy.web && policy.draw);
    const toolset = buildWorkerToolset({
      policy,
      conversationId: "conv",
      chatKey: "qq:private:1",
      jobId: "job",
      drawScopeId: "scope",
      currentDate: "2026-12-27",
      signal: new AbortController().signal,
      agentsRoot: AGENTS_ROOT,
      promptRoot: PROMPT_ROOT,
      manifests,
      mediaRoot,
      memeTags: ["开心"],
      messages: {},
      browserTool: createBlackboxBrowserTool({ runBrowse: async () => ({ text: "ok" }) }),
      drawTool: createBlackboxDrawTool({ conversationId: "conv", drawScopeId: "scope", drawDeliveredPaths: new Set(), runDraw: async () => ({}) as never }),
      ehTools: [{ name: "saucenao", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) }],
      downloadTools: [
        { name: "magnet_download", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) },
        { name: "http_download", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) },
      ],
      memeDeps: { allowedRefs: new Set() },
      extraTools: [
        createWorkerLookTool({
          deps: {
            prompts: { messages: { look_cmd_off: "off" } },
            mediaRoot,
            models: {},
            visionModel: { provider: "p", modelId: "m" },
          } as never,
          conversationId: "conv",
          lookDisabled: () => false,
          describe: async () => ({ ok: true, text: "t" }),
        }),
        { name: "recall_messages", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) },
        { name: "screenshot_messages", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) },
        { name: "remind", description: "手写描述", parameters: handmade, execute: async () => ({ text: "" }) },
      ],
    });

    const names = toolset.tools.map((t) => t.name);
    for (const expected of ["read_guide", "browser_browse", "generate_image", "saucenao", "magnet_download", "http_download", "meme_search", "meme_list", "meme_inbox_scan", "meme_remove", "look", "recall_messages", "screenshot_messages", "remind"]) {
      assert.ok(names.includes(expected), `工具面缺 ${expected}`);
    }
    assert.ok(names.includes("meme_add"), "主人策略应带 meme_add（桩，Schema 取 ToolManifest）");
    const domainSpecs = loadDomainToolSpecs(AGENTS_ROOT);
    for (const name of ["saucenao", "magnet_download", "http_download", "meme_search"]) {
      const tool = toolset.tools.find((t) => t.name === name)!;
      const domain = domainSpecs.get(name)!;
      assert.equal(tool.description, domain.description, `${name} description 必须保留领域 tools.json 的完整说明`);
      assert.deepEqual(tool.parameters, domain.parameters, `${name} parameters 必须保留领域 tools.json 的完整约束`);
      assert.notDeepEqual(tool.parameters, handmade);
    }
    for (const tool of toolset.tools) {
      if (domainSpecs.has(tool.name)) continue;
      const spec = workerSpecs.find((t) => t.name === tool.name);
      if (spec) {
        expectSameAsSpec(tool, tool.name);
        continue;
      }
      assert.equal(tool.description, manifestOf(tool.name).description, `${tool.name} description 必须来自 ToolManifest`);
      assert.deepEqual(tool.parameters, manifestOf(tool.name).parameters, `${tool.name} parameters 必须来自 ToolManifest`);
    }
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("Worker 图片工具：注入的 messages 贯穿渲染，且不再被空表阻断默认表回落", async () => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-wtspec-msg-"));
  try {
    const injected = createWorkerImageSearchTool({ apiKey: "k", mediaRoot, messages: { worker_image_search_empty: "自定义空结果" }, searchImage: async () => [] });
    const res = await injected.execute({ query: "猫" }, { signal: new AbortController().signal, step: 1 });
    assert.equal(res.text, "自定义空结果");
    const emptyTable = createWorkerImageSearchTool({ apiKey: "k", mediaRoot, messages: {}, searchImage: async () => [] });
    const fallback = await emptyTable.execute({ query: "猫" }, { signal: new AbortController().signal, step: 1 });
    assert.ok(fallback.text && fallback.text !== "自定义空结果" && !/缺少文案 key/.test(fallback.text));
    const fetchTool = createWorkerFetchImageTool({ mediaRoot, messages: {} });
    const missingUrl = await fetchTool.execute({}, { signal: new AbortController().signal, step: 1 });
    assert.ok(missingUrl.isError && !/缺少文案 key/.test(missingUrl.text));
  } finally {
    rmSync(mediaRoot, { recursive: true, force: true });
  }
});

test("Worker 回报帧与超轮收尾 prompt 读 prompt/ 资产（不硬编码）", async () => {
  const draw = createBlackboxDrawTool({
    conversationId: "conv-frame",
    drawScopeId: "scope-frame",
    drawDeliveredPaths: new Set(),
    runDraw: async () => ({ status: "ok", summary: "", verifiedUrls: [], mediaPaths: [], usage: [], steps: 1, durationMs: 1 }) as never,
  });
  const delivered = await draw.execute({ prompt: "cat" }, { signal: new AbortController().signal, step: 1 });
  const { loadDefaultMessages } = await import("../src/prompt/index.ts");
  assert.equal(delivered.text, loadDefaultMessages()["worker_draw_delivered"]);
  assert.ok(delivered.text && delivered.text.length > 0);

  const policy = resolveWorkerPolicy({ kind: "group", groupId: "1", isMaster: false, aria2Configured: false })!;
  const seenToolCounts: number[] = [];
  let wrapUser: unknown;
  const res = await runWorkerTurn({
    conversationId: "conv-wrap-frame",
    jobId: "job-wrap-frame",
    task: "调研任务",
    policy,
    deliveryMode: "inject",
    currentDate: "2026-12-26",
    maxSteps: 1,
    signal: new AbortController().signal,
    systemPrompt: "date={{currentDate}}",
    tools: [{ name: "search", description: "search", parameters: { type: "object", properties: {} }, execute: async () => ({ text: "result" }) }],
    models: { getModel: (p: string, id: string) => ({ provider: p, id }) } as never,
    candidateModels: [{ provider: "p1", id: "m1" }],
    streamFn: async function* (_model: unknown, ctx: unknown) {
      const c = ctx as { tools: unknown[]; messages: { role: string; content: unknown }[] };
      seenToolCounts.push(c.tools.length);
      if (c.tools.length > 0) {
        const call = { type: "toolCall" as const, id: "c1", name: "search", arguments: {} };
        yield { type: "toolcall_end", toolCall: call };
        yield { type: "done", message: { role: "assistant", content: [call], stopReason: "toolUse", usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 } } };
      } else {
        wrapUser = c.messages.at(-1);
        yield { type: "text_delta", delta: "收尾。" };
        yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "收尾。" }], stopReason: "stop", usage: { input: 6, output: 4, cacheRead: 0, cacheWrite: 0 } } };
      }
    },
  });
  assert.deepEqual(seenToolCounts, [1, 0]);
  assert.equal(res.status, "ok");
  assert.equal(
    (wrapUser as { role: string; content: string }).role === "user" && (wrapUser as { content: string }).content,
    loadPromptText("frames/worker-max-turns.md"),
  );
});

test("lookupGuide(keyword, promptRoot) 读自定义根下的 guides/draw-composition.md", () => {
  const root = mkdtempSync(join(tmpdir(), "yg-guide-"));
  try {
    mkdirSync(join(root, "guides"));
    writeFileSync(join(root, "guides", "draw-composition.md"), "【自定义构图速查】 CUSTOM GUIDE BODY\n");
    assert.equal(lookupGuide("双人", root), "【自定义构图速查】 CUSTOM GUIDE BODY");
    assert.equal(lookupGuide(" Pose ", root), "【自定义构图速查】 CUSTOM GUIDE BODY");
    assert.equal(lookupGuide("cat_ears", root), null);
    assert.equal(lookupGuide("双人"), loadPromptText("guides/draw-composition.md"));
    assert.match(lookupGuide("双人")!, /Anima 双人 \/ 遮挡构图速查/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ReviewFix(F-bbd5af432f3e & F-6b6cd7b6584d): buildWorkerToolset 透传 stallIdleMs，且 Worker 的 search Schema 来自 worker/research-tools.json 而非 eh/tools.json", () => {
  const policy = resolveWorkerPolicy({
    kind: "group",
    groupId: "1",
    isMaster: true,
    ehGroups: new Set(["1"]),
    aria2Configured: false,
    drawEnabled: true,
  })!;
  const toolset = buildWorkerToolset({
    policy,
    conversationId: "conv-fix",
    chatKey: "qq:group:1",
    jobId: "job-fix",
    drawScopeId: "draw-fix",
    currentDate: "2026-12-29",
    signal: new AbortController().signal,
    mediaRoot: "/tmp/m",
    memeTags: [],
    messages: {},
    drawTool: {
      name: "generate_image",
      description: "draw",
      parameters: { type: "object", properties: {} },
      stallIdleMs: Infinity,
      execute: async () => ({ text: "ok" }),
    },
    ehTools: [
      {
        name: "eh_browse",
        description: "eh",
        parameters: { type: "object", properties: {} },
        stallIdleMs: Infinity,
        execute: async () => ({ text: "ok" }),
      },
    ],
    researchTools: [
      {
        name: "search",
        description: "stub",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ text: "ok" }),
      },
    ],
  });
  const byName = new Map(toolset.tools.map((t) => [t.name, t]));
  assert.equal(byName.get("generate_image")?.stallIdleMs, Infinity, "wrapTool 必须透传 generate_image 的 stallIdleMs:Infinity");
  assert.equal(byName.get("eh_browse")?.stallIdleMs, Infinity, "wrapTool 必须透传 eh_browse 的 stallIdleMs:Infinity");
  const search = byName.get("search")!;
  assert.doesNotMatch(search.description, /最多成功 3 次|EH 标签/, "Worker search 描述不得被 agents/eh/tools.json 覆盖");
  const scopeDesc = ((search.parameters.properties as Record<string, { description?: string }>)?.scope?.description) ?? "";
  assert.match(scopeDesc, /自动回落 DeepSeek/, "Worker search scope 必须来自 agents/worker/research-tools.json");
});
