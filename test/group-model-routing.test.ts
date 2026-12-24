/**
 * models.byGroup 的工具面动态解析：会话级角色按群现解析，未覆盖回落全局静态值（重启生效，不热切）。
 *  - look：inline 判定按该会话的 chatKey 走（A 群直读——本轮已 inline 的图被 look_already_inline 拒；B 群 look 模式照常转述）；视觉 / 兜底走 visionModelOf / visionFallbackModelOf，
 *    visionFallbackModelOf 返回 undefined（该群显式 vision_fallback: null）时绝不回落静态 visionFallbackModel
 *  - meme_import：把 chatKeyOf(conversationId) 传给 inlineVisionOn(chatKey)
 *  - draw（画师子代理）：模型链经 drawerChainOf(conversationId) 预解析后作为 candidates 透传 runDrawSubagent；browser：browserModelOf 按会话解析，未给回调时回落静态值
 *  - wan_gif：wanImageOf 按会话解析；返回 undefined（显式 wan_image: null）报未配置而不是回落静态 wanImage
 *  - config models_list：只读展示 byGroup（null 显示为 off），不泄露任何凭据
 *
 * 图片与配置全部放系统临时目录（真实文件头），测试结束清理；不进仓库 fixture。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createLookTool } from "../src/tools/look/tool.ts";
import { createMemeImportTool } from "../src/tools/meme_import/tool.ts";
import { createBrowserTool } from "../src/tools/browser/tool.ts";
import type { BrowserActionRequest, BrowserActionResult, BrowserClient } from "../src/browser/client.ts";
import type { SandboxClient } from "../src/sandbox/client.ts";
import { createWanGifTool } from "../src/tools/wan_gif/tool.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
/** 轮标识递增：工具内的逐轮配额 / 单飞状态都按轮记账，跨用例不得串轮。 */
let roundSeq = 0;

function loadMerged() {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

function tempMediaRoot(t: { after: (fn: () => void) => void }): string {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-group-model-"));
  for (const dir of ["inbound", "meme-inbox"]) mkdirSync(join(mediaRoot, dir), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "small.png"), PNG);
  writeFileSync(join(mediaRoot, "meme-inbox", "a.png"), PNG);
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  return mediaRoot;
}

function apiFor(conversationId: string): never {
  const round = `round-${++roundSeq}`;
  return {
    conversationId,
    callId: `call-${conversationId}`,
    submissionId: `sub-${conversationId}`,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    details: async () => {},
  } as never;
}

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
}

function messageIs(expected: string | undefined): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message === expected;
}

test("look：inline 判定按该会话的 chatKey 走——A 群直读（本轮已 inline 的图被拒）、B 群放行转述", async (t) => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models: {
      getModel: () => ({ id: "v-1", provider: "mock" }),
      streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "一只小猫" }], stopReason: "stop" }) }),
    } as never,
    visionModel: { provider: "mock", modelId: "v-1" },
    chatKeyOf: (conversationId) => (conversationId === "conv-a" ? "qq:group:111" : "qq:group:222"),
    // A 群生效的 main == vision 走 inline 直读（look 直返图块；本轮已 inline 的图不再重复附）；B 群两者不同，look 照常转述
    inlineVisionOn: (chatKey) => chatKey === "qq:group:111",
    roundInlineRefsOf: (round) => (String(round) === "round-inline-a" ? new Set(["inbound/small.png"]) : undefined),
    react: () => {},
  });
  const apiA = {
    conversationId: "conv-a",
    callId: "call-conv-a",
    submissionId: "sub-conv-a",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-inline-a"] } } : undefined),
    details: async () => {},
  } as never;

  await assert.rejects(
    () => look.execute({ ref: "inbound/small.png" } as never, apiA, ctx),
    messageIs(prompts.messages["look_already_inline"]?.replace("{{ref}}", "inbound/small.png")),
  );
  const res = (await look.execute({ ref: "inbound/small.png" } as never, apiFor("conv-b"), ctx)) as {
    output: Array<{ type: string; text?: string }>;
  };
  assert.equal(textOf(res), "一只小猫", "B 群不锁，照常转述");
});

test("look：视觉与兜底按会话解析；visionFallbackModelOf 返回 undefined 时不回落静态兜底", async (t) => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  const lookedUp: string[] = [];
  const models = {
    getModel: (provider: string, modelId: string) => {
      lookedUp.push(`${provider}/${modelId}`);
      return { id: modelId, provider };
    },
    // B 群主视觉恒被内容审核拒（确定性失败，不重试）；其余模型正常描述
    streamSimple: (model: { provider: string; id: string }) => ({
      result: async () =>
        model.provider === "v-b" && model.id === "v-b-1"
          ? { content: [], stopReason: "error", errorMessage: '"code":1301' }
          : { content: [{ type: "text", text: "兜底看到的" }], stopReason: "stop" },
    }),
  } as never;
  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models,
    chatKeyOf: () => "qq:group:1",
    visionModel: { provider: "v-a", modelId: "v-a-1" },
    visionFallbackModel: { provider: "f-a", modelId: "f-a-1" },
    visionModelOf: () => ({ provider: "v-b", modelId: "v-b-1" }),
    // conv-off = 该群显式 vision_fallback: null
    visionFallbackModelOf: (conversationId) => (conversationId === "conv-off" ? undefined : { provider: "f-b", modelId: "f-b-1" }),
    react: () => {},
  });

  // 显式禁用兜底的群：主视觉被拒 → 直接 look_filtered，绝不去查静态兜底 f-a/f-a-1
  await assert.rejects(
    () => look.execute({ ref: "inbound/small.png" } as never, apiFor("conv-off"), ctx),
    messageIs(prompts.messages["look_filtered"]),
  );
  assert.deepEqual(lookedUp, ["v-b/v-b-1"]);

  // 配了自己兜底的群：主视觉被拒后走该群的 f-b/f-b-1 并成功
  lookedUp.length = 0;
  const res = (await look.execute({ ref: "inbound/small.png" } as never, apiFor("conv-b"), ctx)) as {
    output: Array<{ type: string; text?: string }>;
  };
  assert.equal(textOf(res), "兜底看到的");
  assert.deepEqual(lookedUp, ["v-b/v-b-1", "f-b/f-b-1"]);
});

test("meme_import：把 chatKeyOf(conversationId) 传给 inlineVisionOn(chatKey)，非 inline 群走 fallback 清单", async (t) => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  const seenChatKeys: Array<string | undefined> = [];
  const memeImport = createMemeImportTool(manifests.get("meme_import")!, {
    mediaRoot,
    prompts,
    master: "1",
    triggerOf: () => ({ mentionsBot: false, userId: 1 }),
    chatKeyOf: (conversationId) => `qq:group:${conversationId === "conv-222" ? "222" : "111"}`,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    inlineVisionOn: (chatKey) => {
      seenChatKeys.push(chatKey);
      return chatKey === "qq:group:111";
    },
  })!;
  assert.ok(memeImport, "配了 master 才有 meme_import 工具");

  const res = (await memeImport.execute({} as never, apiFor("conv-222"), ctx)) as { output: Array<{ type: string; text?: string }> };
  assert.deepEqual(seenChatKeys, ["qq:group:222"], "inlineVisionOn 必须拿到该会话的 chatKey");
  assert.ok(res.output.every((item) => item.type === "text"), "非 inline 群不附图，清单留给逐张 look");
  assert.match(textOf(res), /meme-inbox\/a\.png/);
});

test("draw（画师子代理）：模型链按会话经 drawerChainOf 预解析后作为 candidates 透传 runDrawSubagent，画师实际调用的就是该会话的链首；底模由 drawMainBackend 现解析而非画师参数", async (t) => {
  const { prompts } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  const STATIC = { provider: "d-a", modelId: "d-a-1" };
  const GROUP_B = { provider: "d-b", modelId: "d-b-1" };
  const { anima38bWanBackend } = await import("../src/tools/draw/backends/anima3.8b-wan/index.ts");
  const { runDrawSubagent } = await import("../src/subagents/draw/index.ts");
  const { loadAgentBundle } = await import("../src/prompt/index.ts");
  const bundle = loadAgentBundle(join(ROOT, "agents"), "draw");
  const args = { layout_prompt: "A cat sitting on a windowsill, smiling.", prompt: "1girl, cat, smile" };

  const streamed: string[] = [];
  const makeModels = (reply: unknown) => ({
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      streamed.push(`${model.provider}/${model.id}`);
      return { result: async () => reply };
    },
  }) as never;
  const toolCall = (name: string, callArgs: Record<string, unknown>) => ({
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name, arguments: callArgs }],
    api: "openai-completions",
    provider: "x",
    model: "y",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "toolUse",
    timestamp: 1,
  });
  const graphs: unknown[] = [];
  const deps = {
    prompts,
    mediaRoot,
    comfyUrl: "http://127.0.0.1:8188",
    drawBackends: new Map([["anima3.8b-wan", anima38bWanBackend]]),
    drawMainBackend: () => "anima3.8b-wan",
    drawExec: async (_url: string, graph: unknown, opts: { onSubmitted: () => void }) => {
      graphs.push(graph);
      opts.onSubmitted();
      return PNG;
    },
    drawUploadRef: async () => "yugang-ref-x.png",
    react: () => {},
  } as never;
  const deliverOutbound = async () => {};
  let seq = 0;
  const runFor = async (conversationId: string, candidates: readonly { provider: string; modelId: string }[]) => {
    seq += 1;
    return runDrawSubagent({
      conversationId,
      jobId: `job-${seq}`,
      prompt: "画一只猫",
      mode: "local",
      refs: [],
      snapshot: {},
      signal: new AbortController().signal,
      deps,
      deliverOutbound,
      systemPrompt: bundle.systemPrompt,
      specs: bundle.tools,
      models: makeModels(toolCall("draw", { ...args, model: "Krea 2 Anime-tuned" })),
      candidates,
    } as never);
  };
  // 未覆盖的会话用静态链，覆盖的会话用该群的链：画师实际 stream 的模型就是链首
  const a = await runFor("conv-a", [STATIC]);
  assert.equal(a.outcome.status, "ok");
  const b = await runFor("conv-b", [GROUP_B]);
  assert.equal(b.outcome.status, "ok");
  assert.deepEqual(streamed, ["d-a/d-a-1", "d-b/d-b-1"], "画师模型按会话的 candidates 解析，不以静态值为隐式终点");
  // 画师在参数里塞 model 不得覆盖 drawMainBackend：两张图都走 anima3.8b-wan
  assert.equal(graphs.length, 2);
  for (const g of graphs) assert.ok(Object.values(g as Record<string, { class_type: string }>).some((n) => n.class_type === "YugangDashScopeImage"), "底模仍为 anima3.8b-wan");
});

test("browser：browserModelOf 按会话解析，未给回调回落静态 browserModel", async (t) => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  const STATIC = { provider: "b-a", modelId: "b-a-1" };
  const GROUP_B = { provider: "b-b", modelId: "b-b-1" };
  const streamed: string[] = [];
  let replies: unknown[] = [];
  const models = {
    getModel: (provider: string, modelId: string) => ({ id: modelId, provider, api: "openai-completions" }),
    streamSimple: (model: { provider: string; id: string }) => {
      streamed.push(`${model.provider}/${model.id}`);
      const entry = replies.shift();
      return {
        result: async () => {
          if (!entry) throw new Error("unexpected browser LLM call");
          return entry;
        },
      };
    },
  } as never;
  const browserClient: BrowserClient = {
    async action(req: BrowserActionRequest): Promise<BrowserActionResult> {
      return {
        ok: true,
        action: req.action,
        finalUrl: `https://example.com/${req.step}`,
        title: "T",
        snapshot: `- text "ok ${req.step}"`,
        text: "正文",
      };
    },
    async abort() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
  };
  const sandboxClient: SandboxClient = {
    write: async (req: { path: string; content: string }) => ({ path: req.path, bytes: Buffer.byteLength(req.content, "utf8") }),
  } as never;
  const deps = {
    prompts,
    mediaRoot,
    models,
    browserModel: STATIC,
    browserEnabled: () => true,
    browserMaxSteps: () => 6,
    browserMaxPerRound: () => 5,
    browserClient,
    sandboxClient,
    sessionScopeOf: (id: string) => ({ chatKey: `qq:group:${id}`, persona: "爱莉希雅" }),
    triggerOf: () => ({ mentionsBot: true, userId: 10001 }),
    react: () => {},
  };
  const staticTool = createBrowserTool(manifests.get("browser")!, deps);
  const routedTool = createBrowserTool(manifests.get("browser")!, {
    ...deps,
    browserModelOf: (conversationId) => (conversationId === "conv-b" ? GROUP_B : STATIC),
  });
  const navigate = {
    role: "assistant",
    content: [{ type: "toolCall", id: "n1", name: "navigate", arguments: { url: "https://example.com/1" } }],
    stopReason: "toolUse",
    timestamp: 1_700_000_000_000,
  };
  const done = { role: "assistant", content: [{ type: "text", text: "完成" }], stopReason: "stop", timestamp: 1_700_000_000_000 };

  for (const [tool, conversationId, expected] of [
    [staticTool, "conv-b", "b-a/b-a-1"],
    [routedTool, "conv-a", "b-a/b-a-1"],
    [routedTool, "conv-b", "b-b/b-b-1"],
  ] as const) {
    streamed.length = 0;
    replies = [navigate, done];
    const res = (await tool.execute({ task: "查一下网页" } as never, apiFor(conversationId), ctx)) as {
      output: Array<{ text: string }>;
    };
    assert.match(res.output[0]!.text, /完成/);
    assert.deepEqual([...new Set(streamed)], [expected], `子代理必须用 ${expected} 跑`);
  }
});

test("wan_gif：wanImageOf 按会话解析；返回 undefined（显式 wan_image: null）报未配置而不是回落静态 wanImage", async (t) => {
  const { prompts, manifests } = loadMerged();
  const mediaRoot = tempMediaRoot(t);
  // 本地假 Wan 端点：只记下请求带的凭据，一律 400（确定性失败，不重试）
  const seenAuth: string[] = [];
  const server = createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channel = (apiKey: string) => ({ apiKey, baseUrl, model: "wan3.0-video" });
  let longWork = 0;
  const wanGif = createWanGifTool(manifests.get("wan_gif")!, {
    prompts,
    mediaRoot,
    wanImage: channel("A-KEY"),
    // conv-off = 该群显式 wan_image: null
    wanImageOf: (conversationId) => (conversationId === "conv-off" ? undefined : channel(conversationId === "conv-b" ? "B-KEY" : "A-KEY")),
    onLongWork: () => {
      longWork++;
    },
    react: () => {},
  });

  // 显式禁用的群：入口即拒，不发请求、不触发 onLongWork
  await assert.rejects(
    () => wanGif.execute({ prompt: "挥手" } as never, apiFor("conv-off"), ctx),
    messageIs(prompts.messages["wan_gif_unconfigured"]),
  );
  assert.deepEqual(seenAuth, []);
  assert.equal(longWork, 0);

  // 配了自己通道的群：请求带的是该群的凭据
  await assert.rejects(
    () => wanGif.execute({ prompt: "挥手" } as never, apiFor("conv-b"), ctx),
    messageIs(prompts.messages["wan_gif_failed"]),
  );
  assert.deepEqual(seenAuth, ["Bearer B-KEY"]);
});

test("config models_list 只读展示 byGroup 分群覆盖（null 显示为 off），且不泄露任何凭据", async (t) => {
  const { prompts, manifests } = loadMerged();
  const dir = mkdtempSync(join(tmpdir(), "yg-group-model-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const SECRET = "SECRET-MUST-NOT-LEAK-0123456789";
  writeFileSync(
    modelsPath,
    JSON.stringify({
      models: {
        main: { provider: "gw", model: "Fast" },
        vision: { provider: "gw", model: "Eye" },
        byGroup: {
          "123456": { main: { provider: "other", model: "Painter" }, vision_fallback: null },
          "wechat:wx-1": { main: { provider: "gw", model: "Fast" }, wan_image: null },
          "999": {},
          "888": "bad-entry",
          "777": { main: "bad-ref" },
        },
      },
      providers: {
        gw: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET, models: [{ id: "Fast" }, { id: "Eye" }] },
        other: { api: "openai-completions", baseUrl: "http://127.0.0.1:10/v1", models: [{ id: "Painter" }] },
      },
    }),
  );
  const MASTER = "10001";
  const PRIVATE = "private-conv";
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    mediaRoot: dir,
    master: MASTER,
    modelsPath,
    chatKeyOf: (conversationId) => (conversationId === PRIVATE ? `qq:private:${MASTER}` : "qq:group:42"),
    triggerOf: () => ({ mentionsBot: false, userId: Number(MASTER) }),
  })!;
  assert.ok(tool, "配了 master 才有 config 工具");

  const api = {
    conversationId: PRIVATE,
    callId: "c1",
    submissionId: "sub-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-config"] } } : undefined),
  } as never;
  const res = (await tool.execute({ action: "models_list" } as never, api, {} as never)) as {
    output: Array<{ type: string; text: string }>;
  };
  const text = textOf(res);
  const lines = text.split("\n");
  // 全局角色行照旧
  assert.match(lines[0]!, /main=gw\/Fast; vision=gw\/Eye; vision_fallback=\(未配置\)/);
  // 每群一行，只列该群覆盖的角色；null 显示为 off
  assert.ok(lines.includes("byGroup[123456]: main=other/Painter, vision_fallback=off"), text);
  assert.ok(lines.includes("byGroup[wechat:wx-1]: main=gw/Fast, wan_image=off"), text);
  assert.ok(lines.includes("byGroup[999]: (空对象，重启会拒启)"), "空群条目应显式告警以便排障");
  assert.ok(lines.includes("byGroup[888]: (非法条目)"), "非对象群条目不按字符下标展开");
  assert.ok(lines.includes("byGroup[777]: main=(非法)"), "非对象角色值安全标为非法");
  assert.ok(!text.includes("undefined/undefined"), "不得出现 undefined/undefined");
  assert.ok(!text.includes(SECRET), "models_list 不得回显任何凭据");
});

test("接线守卫：会话级回调从 boot → FishOptions → tool-surface 透传到工具面，inline 判定带会话的 chatKey", () => {
  const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
  // 工具面：五个会话级回调缺一个，对应角色就静默退回全局静态值
  const surface = read("src/fish/tool-surface.ts");
  for (const key of ["visionModelOf", "visionFallbackModelOf", "drawerModelOf", "browserModelOf", "wanImageOf"]) {
    assert.ok(surface.includes(`options.${key} ? { ${key}: options.${key} }`), `tool-surface 必须透传 ${key}`);
  }
  // 启动装配：全部经 chatKeyFor(conversationId) → modelsForChat(chatKey) 现解析
  const boot = read("src/app/boot.ts");
  assert.match(
    boot,
    /modelForChat: \(chatKey\) => \{\s*const main = modelsForChat\(chatKey\)\.main;\s*return \{\s*model: modelRefOf\(main\),\s*thinkingLevel: resolveThinking\(fishConfig\(\)\.config\.thinking, main\),\s*\};/,
    "modelForChat 必须按该群主模型同步重算 thinkingLevel",
  );
  for (const key of ["visionModelOf", "drawerModelOf", "browserModelOf", "wanImageOf"]) {
    assert.match(boot, new RegExp(`${key}: \\(conversationId\\) => .*modelsForChat\\(chatKeyFor\\(conversationId\\)\\)`), `boot 必须接线 ${key}`);
  }
  assert.match(boot, /visionFallbackModelOf: \(conversationId\) => \{[\s\S]*?modelsForChat\(chatKeyFor\(conversationId\)\)\.visionFallback;[\s\S]*?return fallback \? modelRefOf\(fallback\) : undefined;/);
  assert.match(boot, /inlineVisionOn: \(chatKey\) => inlineVisionOn\(chatKey\)/);
  assert.match(boot, /limits: \(conversationId\) => \{[\s\S]*?modelsForChat\([\s\S]*?\)\.main;/, "换页阈值按该会话生效的 main 计算");
  assert.match(
    boot,
    /modelOf: \(conversationId\) => \{[\s\S]*?modelsGroupOverrideKey\(chatKey\)[\s\S]*?modelSelection\.byGroup\?.\[groupKey\]\?\.main[\s\S]*?overrideMain \? modelRefOf\(overrideMain\) : undefined;/,
    "compact.modelOf 仅在群覆盖 main 时返回分群模型，未覆盖返回 undefined 回落全局 compact.model/memoryModel",
  );
  assert.match(
    boot,
    /chatKeys\.set\(idKey, baseChatKey\(chatKey\)\)[\s\S]*?mappingKeys\.set\(idKey, chatKey\)/,
    "bootRuntime 须在 restoreSessions 前预热 chatKeys / mappingKeys",
  );
  // 宿主事实：inline 比对该会话生效的 main / vision；群聊与私聊入站都带 chatKey
  const state = read("src/app/state.ts");
  assert.match(state, /export function modelsForChat\(chatKey\?: string\): ResolvedGroupModels \{\s*return resolveGroupModels\(modelSelection, chatKey\);/);
  assert.match(state, /export const inlineVisionOn = \(chatKey\?: string\): boolean => \{\s*const resolved = modelsForChat\(chatKey\);/);
  assert.match(read("src/app/rounds.ts"), /inlineVisionOn\(anchor\.chatKey\)/);
  assert.match(read("src/app/rounds.ts"), /inlineVisionOn\(chatKey\)/);
  const pipeline = read("src/inbound/pipeline.ts");
  assert.match(pipeline, /inlineVisionOn: \(chatKey\?: string\) => boolean;/);
  assert.match(pipeline, /planRoundImages\(\s*anchor,\s*burstMessages,\s*mediaRoot,\s*inlineVisionOn\(chatKey\),\s*fish\.prompts\.messages,/);
});

/**
 * inline 直读是单轨模型的原生能力：只看该会话实际生效的 main 是否原生识图，与 `models.vision` 是否同模型无关
 * （主模型自带识图时 vision 角色只服务 look / 抽帧等旁路，不该反过来锁住入站附图直读）。
 * `paths.ts` 在导入期按 `YUGANG_ROOT` 求值，本文件顶层已加载工具链，故起隔离子进程加载真实 `state.ts` 求值。
 */
test("inlineVisionOn：只看该会话主模型原生识图，与 vision 角色是否同模型解绑；main / 在途活跃模型纯文本或 /关看图 一律 false", (t) => {
  const work = mkdtempSync(join(tmpdir(), "yg-inline-vision-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const rtRoot = join(work, "rt-root");
  const rtHome = join(work, "rt-home");
  mkdirSync(join(rtRoot, "config"), { recursive: true });
  mkdirSync(join(rtHome, "media"), { recursive: true });
  mkdirSync(join(rtHome, "workspace"), { recursive: true });
  // 全局：main 多模态、vision 是另一个视觉模型；群 111：本地多模态 main + 另一个 vision；群 222：纯文本 main
  const multi = { id: "m-multi", input: ["text", "image"], reasoning: false, contextWindow: 128000, maxTokens: 8192 };
  const eye = { id: "m-eye", input: ["text", "image"], reasoning: false, contextWindow: 128000, maxTokens: 8192 };
  const text = { id: "m-text", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 8192 };
  const provider = (models: unknown[]) => ({ api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models });
  writeFileSync(
    join(rtRoot, "config", "models.json"),
    JSON.stringify({
      models: {
        main: { provider: "p-cloud", model: "m-multi" },
        vision: { provider: "p-cloud", model: "m-eye" },
        byGroup: {
          "111": { main: { provider: "p-local", model: "m-multi" }, vision: { provider: "p-cloud", model: "m-eye" } },
          "222": { main: { provider: "p-text", model: "m-text" } },
        },
      },
      providers: {
        "p-cloud": provider([multi, eye]),
        "p-local": provider([multi]),
        "p-text": provider([text]),
      },
    }, null, 2),
  );
  writeFileSync(
    join(rtRoot, "config", "auth.json"),
    JSON.stringify({
      "p-cloud": { type: "api_key", key: "sk-cloud-0000000000000000" },
      "p-local": { type: "api_key", key: "sk-local-0000000000000000" },
      "p-text": { type: "api_key", key: "sk-text-00000000000000000" },
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(rtRoot, "fish.config.json"), JSON.stringify({ thinking: true, compact: { maxTokens: 900_000 } }));
  const outPath = join(work, "out.json");
  const script = `
    const { writeFileSync } = await import("node:fs");
    const state = await import("./src/app/state.ts");
    const look = await import("./src/tools/look/tool.ts");
    const out = {};
    out.globalMainMultiVisionOther = state.inlineVisionOn();
    out.g111MainMultiVisionOther = state.inlineVisionOn("qq:group:111");
    out.g222TextMain = state.inlineVisionOn("qq:group:222");
    // 在途轮活跃模型栈顶为纯文本（熔断降级到纯文本兜底的形态）：该群 main 再多模态也必须关
    const token = state.pushActiveMainForChat("qq:group:111", state.modelsForChat("qq:group:222").main);
    out.g111ActiveText = state.inlineVisionOn("qq:group:111");
    state.popActiveMainForChat("qq:group:111", token);
    out.g111AfterPop = state.inlineVisionOn("qq:group:111");
    look.setLookDisabled(true);
    out.g111LookOff = state.inlineVisionOn("qq:group:111");
    look.setLookDisabled(false);
    out.g111LookBackOn = state.inlineVisionOn("qq:group:111");
    writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(out));
    process.exit(0);
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: {
      ...process.env,
      YUGANG_ROOT: rtRoot,
      YUGANG_HOME: rtHome,
      YUGANG_FISH_CONFIG: join(rtRoot, "fish.config.json"),
      PROMPT_ROOT: join(ROOT, "prompt"),
      AGENTS_ROOT: join(ROOT, "agents"),
      MEDIA_ROOT: join(rtHome, "media"),
      WORKSPACE_ROOT: join(rtHome, "workspace"),
      GROUPS: "111,222",
      MASTER_QQ: "10001",
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(res.status, 0, `隔离子进程应正常退出\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const out = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, boolean>;
  assert.equal(out.globalMainMultiVisionOther, true, "全局 main 多模态而 vision 是另一模型：原生直读应开");
  assert.equal(out.g111MainMultiVisionOther, true, "byGroup main 多模态而 vision 是另一模型：按该群 main 判定，应开");
  assert.equal(out.g222TextMain, false, "main 纯文本：应关");
  assert.equal(out.g111ActiveText, false, "在途活跃模型纯文本（降级到纯文本兜底）：应关");
  assert.equal(out.g111AfterPop, true, "在途轮释放后恢复按该群 main 判定");
  assert.equal(out.g111LookOff, false, "/关看图：应关");
  assert.equal(out.g111LookBackOn, true, "恢复看图：应重新按该群 main 判定");
  // 源码守卫：判定体内不得再比对 vision 角色（解绑后 vision 只服务 look / 抽帧旁路）
  const stateSrc = readFileSync(join(ROOT, "src/app/state.ts"), "utf8");
  const body = /export const inlineVisionOn = \(chatKey\?: string\): boolean => \{([\s\S]*?)\n\};/.exec(stateSrc)?.[1] ?? "";
  assert.ok(body.length > 0, "应能定位 inlineVisionOn 函数体");
  assert.doesNotMatch(body, /\.vision\b/, "inlineVisionOn 不得再依赖 models.vision");
  // 词法围栏随摘要缓存一起迁出：isInboundImageRef 的唯一归宿是 src/qq/round-images.ts，看图摘要缓存模块整链退役
  assert.match(
    readFileSync(join(ROOT, "src/qq/round-images.ts"), "utf8"),
    /export function isInboundImageRef\(ref: string\): boolean/,
    "isInboundImageRef 应迁入 src/qq/round-images.ts",
  );
  assert.ok(!existsSync(join(ROOT, "src/media/image-digest-cache.ts")), "看图摘要缓存模块应整链退役");
});
