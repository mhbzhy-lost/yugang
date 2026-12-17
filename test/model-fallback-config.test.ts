import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import * as modelConfig from "../src/model/config.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createConfigTool } from "../src/tools/config/tool.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MASTER_QQ = "10001";

function createFixture(t: { after: (fn: () => void) => void }, modelsSection: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "yg-fb-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const credentialsPath = join(dir, "auth.json");
  const data = {
    models: modelsSection,
    providers: {
      p1: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/p1/v1",
        models: [
          { id: "m-main", input: ["text", "image"] },
          { id: "m-vision", input: ["text", "image"] },
          { id: "m-text", input: ["text"] },
          { id: "m-drawer", input: ["text"] },
          { id: "flash-a", input: ["text"] },
        ],
      },
      p2: {
        api: "openai-responses",
        baseUrl: "https://example.invalid/p2/v1",
        models: [
          { id: "fb-1", input: ["text"] },
          { id: "fb-2", input: ["text", "image"] },
          { id: "m-browser", input: ["text"] },
          { id: "flash-b", input: ["text"] },
          { id: "local-small", input: ["text"] },
        ],
      },
      p3: {
        api: "anthropic-messages",
        baseUrl: "https://example.invalid/p3",
        models: [
          { id: "claude-fb", input: ["text", "image"] },
        ],
      },
    },
  };
  writeFileSync(modelsPath, `${JSON.stringify(data, null, 2)}\n`);
  writeFileSync(
    credentialsPath,
    `${JSON.stringify({
      p1: { type: "api_key", key: "sk-test-p1-secret" },
      p2: { type: "api_key", key: "sk-test-p2-secret" },
      p3: { type: "api_key", key: "sk-test-p3-secret" },
    }, null, 2)}\n`,
  );
  return { dir, modelsPath, credentialsPath };
}

test("FALLBACK_ROLES 与全局 models.fallbacks：多级有序解析、对象复用及主角色/重复项去重", (t) => {
  assert.deepEqual(modelConfig.FALLBACK_ROLES, ["main", "vision", "drawer", "browser", "worker", "news", "research", "eh", "sandbox", "repo", "planner"]);

  const { modelsPath, credentialsPath } = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    vision: { provider: "p1", model: "m-vision" },
    drawer: { provider: "p1", model: "m-drawer" },
    browser: { provider: "p2", model: "m-browser" },
    fallbacks: {
      main: [
        { provider: "p1", model: "m-main" }, // 与主模型重复，应剔除
        { provider: "p2", model: "fb-1" },
        { provider: "p2", model: "fb-1" }, // 链内重复，应剔除
        { provider: "p3", model: "claude-fb" },
      ],
      vision: [
        { provider: "p2", model: "fb-2" },
        { provider: "p3", model: "claude-fb" },
      ],
      drawer: [
        { provider: "p2", model: "fb-1" },
      ],
      browser: [],
    },
  });

  const selection = modelConfig.loadFishModels({ modelsPath, credentialsPath });
  assert.deepEqual(
    selection.fallbacks.main.map((m) => `${m.providerId}/${m.modelId}`),
    ["p2/fb-1", "p3/claude-fb"],
  );
  assert.deepEqual(
    selection.fallbacks.vision.map((m) => `${m.providerId}/${m.modelId}`),
    ["p2/fb-2", "p3/claude-fb"],
  );
  assert.deepEqual(
    selection.fallbacks.drawer.map((m) => `${m.providerId}/${m.modelId}`),
    ["p2/fb-1"],
  );
  assert.deepEqual(selection.fallbacks.browser, []);
  // 同 {provider, model} 复用同一 FishModelConfig 实例
  assert.equal(selection.fallbacks.main[0], selection.fallbacks.drawer[0]);
  assert.equal(selection.fallbacks.main[1], selection.fallbacks.vision[1]);
  assert.equal(selection.visionFallback, selection.fallbacks.vision[0]);
});

test("vision_fallback 兼容归一及同作用域冲突拒启", (t) => {
  const legacy = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    vision: { provider: "p1", model: "m-vision" },
    vision_fallback: { provider: "p2", model: "fb-2" },
  });
  const sel = modelConfig.loadFishModels({ modelsPath: legacy.modelsPath, credentialsPath: legacy.credentialsPath });
  assert.equal(sel.visionFallback?.modelId, "fb-2");
  assert.deepEqual(sel.fallbacks.vision.map((m) => m.modelId), ["fb-2"]);

  const globalConflict = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    vision_fallback: { provider: "p2", model: "fb-2" },
    fallbacks: { vision: [{ provider: "p3", model: "claude-fb" }] },
  });
  assert.throws(
    () => modelConfig.loadFishModels({ modelsPath: globalConflict.modelsPath, credentialsPath: globalConflict.credentialsPath }),
    /vision_fallback.*fallbacks\.vision/,
  );

  const groupConflict = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    byGroup: {
      "123456": {
        vision_fallback: null,
        fallbacks: { vision: [{ provider: "p3", model: "claude-fb" }] },
      },
    },
  });
  assert.throws(
    () => modelConfig.loadFishModels({ modelsPath: groupConflict.modelsPath, credentialsPath: groupConflict.credentialsPath }),
    /vision_fallback.*fallbacks\.vision/,
  );
});

test("byGroup.fallbacks：省略继承全局，null/[] 显式禁用，非空数组覆盖，vision_fallback: null 覆盖全局 fallbacks.vision", (t) => {
  const { modelsPath, credentialsPath } = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    vision: { provider: "p1", model: "m-vision" },
    fallbacks: {
      main: [{ provider: "p2", model: "fb-1" }, { provider: "p3", model: "claude-fb" }],
      vision: [{ provider: "p2", model: "fb-2" }],
      drawer: [{ provider: "p2", model: "fb-1" }],
    },
    byGroup: {
      "111": {
        main: { provider: "p2", model: "fb-1" },
      },
      "222": {
        fallbacks: {
          main: null,
          vision: [],
          drawer: [{ provider: "p3", model: "claude-fb" }],
        },
      },
      "333": {
        vision_fallback: null,
      },
      "444": {
        fallbacks: {
          vision: [{ provider: "p3", model: "claude-fb" }],
        },
      },
    },
  });

  const sel = modelConfig.loadFishModels({ modelsPath, credentialsPath });

  // 111：main 被覆盖成 p2/fb-1，全局 main fallback 继承后自动剔除重复的 p2/fb-1
  const g111 = modelConfig.resolveGroupModels(sel, "qq:group:111");
  assert.deepEqual(g111.fallbacks.main.map((m) => `${m.providerId}/${m.modelId}`), ["p3/claude-fb"]);
  assert.deepEqual(g111.fallbacks.vision.map((m) => `${m.providerId}/${m.modelId}`), ["p2/fb-2"]);

  // 222：null 与 [] 均显式禁用，不回落全局；drawer 覆盖；未写的 browser 继承空链
  const g222 = modelConfig.resolveGroupModels(sel, "qq:group:222");
  assert.deepEqual(g222.fallbacks.main, []);
  assert.deepEqual(g222.fallbacks.vision, []);
  assert.equal(g222.visionFallback, undefined);
  assert.deepEqual(g222.fallbacks.drawer.map((m) => `${m.providerId}/${m.modelId}`), ["p3/claude-fb"]);

  // 333：旧 vision_fallback: null 覆盖全局 fallbacks.vision
  const g333 = modelConfig.resolveGroupModels(sel, "qq:group:333");
  assert.deepEqual(g333.fallbacks.vision, []);
  assert.equal(g333.visionFallback, undefined);

  // 444：fallbacks.vision 覆盖全局并同步更新兼容字段 visionFallback
  const g444 = modelConfig.resolveGroupModels(sel, "qq:group:444");
  assert.deepEqual(g444.fallbacks.vision.map((m) => `${m.providerId}/${m.modelId}`), ["p3/claude-fb"]);
  assert.equal(g444.visionFallback?.modelId, "claude-fb");
});

test("models.fallbacks 与 byGroup.fallbacks 非法输入 fail-fast", (t) => {
  const base = { main: { provider: "p1", model: "m-main" } };
  const cases: Array<{ name: string; extra: Record<string, unknown>; pattern: RegExp }> = [
    { name: "全局 fallbacks 非对象", extra: { fallbacks: [] }, pattern: /fallbacks/ },
    { name: "全局 fallbacks 含 embedding", extra: { fallbacks: { embedding: [{ provider: "p1", model: "m-main" }] } }, pattern: /embedding/ },
    { name: "全局 fallbacks 含 wan_image", extra: { fallbacks: { wan_image: [{ provider: "p1", model: "m-main" }] } }, pattern: /wan_image/ },
    { name: "全局 fallbacks 含未知角色 typo", extra: { fallbacks: { typo: [{ provider: "p1", model: "m-main" }] } }, pattern: /typo/ },
    { name: "全局 fallbacks.main 非数组", extra: { fallbacks: { main: { provider: "p2", model: "fb-1" } } }, pattern: /数组/ },
    { name: "全局 fallbacks.main 为 null", extra: { fallbacks: { main: null } }, pattern: /null|数组/ },
    { name: "全局 fallbacks.main 元素缺 model", extra: { fallbacks: { main: [{ provider: "p2" }] } }, pattern: /provider.*model/ },
    { name: "全局 fallbacks.main 元素缺 provider", extra: { fallbacks: { main: [{ model: "fb-1" }] } }, pattern: /provider.*model/ },
    { name: "全局 fallbacks.main 不存在的 provider", extra: { fallbacks: { main: [{ provider: "nope", model: "x" }] } }, pattern: /providers 里/ },
    { name: "byGroup.fallbacks 为空对象", extra: { byGroup: { "123": { fallbacks: {} } } }, pattern: /不能为空/ },
    { name: "byGroup.fallbacks 含未知角色", extra: { byGroup: { "123": { fallbacks: { typo: [] } } } }, pattern: /typo/ },
    { name: "byGroup.fallbacks.main 非数组", extra: { byGroup: { "123": { fallbacks: { main: "p2/fb-1" } } } }, pattern: /数组/ },
  ];
  for (const c of cases) {
    const { modelsPath, credentialsPath } = createFixture(t, { ...base, ...c.extra });
    assert.throws(
      () => modelConfig.loadFishModels({ modelsPath, credentialsPath }),
      c.pattern,
      `${c.name} 应抛错`,
    );
  }
});

test("modelSupportsImage：按 input 含 image 且在四大标准协议内判定", (t) => {
  const { modelsPath, credentialsPath } = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: {
      main: [{ provider: "p2", model: "fb-1" }, { provider: "p3", model: "claude-fb" }],
    },
  });
  const sel = modelConfig.loadFishModels({ modelsPath, credentialsPath });
  assert.equal(modelConfig.modelSupportsImage(sel.main), true);
  assert.equal(modelConfig.modelSupportsImage(sel.fallbacks.main[0]!), false);
  assert.equal(modelConfig.modelSupportsImage(sel.fallbacks.main[1]!), true);
  assert.equal(
    modelConfig.modelSupportsImage({ ...sel.main, api: "custom-invalid" as never }),
    false,
  );
});

test("config 工具：models_list/read 干净渲染全局与 byGroup fallbacks（含 off），且拦截同作用域 vision_fallback 冲突写入", async (t) => {
  const { modelsPath } = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: {
      main: [{ provider: "p2", model: "fb-1" }],
      vision: [{ provider: "p2", model: "fb-2" }],
    },
    byGroup: {
      "123456": {
        fallbacks: {
          main: null,
          vision: [],
          drawer: [{ provider: "p3", model: "claude-fb" }],
        },
      },
    },
  });
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);

  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    modelsPath,
    master: MASTER_QQ,
    chatKeyOf: () => `qq:private:${MASTER_QQ}`,
    triggerOf: () => ({ userId: MASTER_QQ, senderName: "主人" }),
  } as never)!;
  const api = {
    conversationId: "conv-master-private",
    callId: "call-1",
    submissionId: "sub-1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["round-1"] } } : undefined),
    details: async () => {},
  } as never;

  const listRes = (await tool.execute({ action: "models_list" } as never, api, ctx)) as { output: Array<{ type: string; text?: string }> };
  const listOut = listRes.output.map((i) => i.text ?? "").join("\n");
  assert.ok(!listOut.includes("(非法)"), `不应出现 (非法)：\n${listOut}`);
  assert.match(listOut, /fallbacks\.main=p2\/fb-1/);
  assert.match(listOut, /fallbacks\.vision=p2\/fb-2/);
  assert.match(listOut, /byGroup\[123456\]:.*fallbacks\.main=off.*fallbacks\.vision=off.*fallbacks\.drawer=p3\/claude-fb/);

  // 全局已有 fallbacks.vision 时，models_switch vision_fallback 必须报错且不写坏配置
  const before = readFileSync(modelsPath, "utf8");
  await assert.rejects(
    () => tool.execute({ action: "models_switch", role: "vision_fallback", provider: "p2", model: "fb-2" } as never, api, ctx),
    /fallbacks\.vision/,
  );
  // 同群已有 byGroup[123456].fallbacks.vision 时，models_switch 与 models_disable 均拦截
  await assert.rejects(
    () => tool.execute({ action: "models_switch", group: "123456", role: "vision_fallback", provider: "p2", model: "fb-2" } as never, api, ctx),
    /fallbacks\.vision/,
  );
  await assert.rejects(
    () => tool.execute({ action: "models_disable", group: "123456", role: "vision_fallback" } as never, api, ctx),
    /fallbacks\.vision/,
  );
  assert.equal(readFileSync(modelsPath, "utf8"), before);
});

test("models.planner：全局可选 / fallbacks.planner 保序去重 / 全局与 byGroup null 显式禁用，候选链绝不隐式回退 main", (t) => {
  const chainKeys = (chain: readonly { providerId: string; modelId: string }[]): string[] => chain.map((c) => `${c.providerId}/${c.modelId}`);

  // 1. 未配 planner：候选链恒为空（即便 main 与 fallbacks.main 都在），绝不偷跑 main
  const none = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: { main: [{ provider: "p2", model: "fb-1" }] },
  });
  const selNone = modelConfig.loadFishModels(none);
  assert.equal(selNone.planner, undefined);
  assert.deepEqual(resolvePlannerModelChainKeys(selNone), []);

  // 2. 全局 planner + fallbacks.planner：按序去重；候选链返回 { provider, modelId } 形状
  const global = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    planner: { provider: "p1", model: "flash-a" },
    fallbacks: { planner: [{ provider: "p2", model: "flash-b" }, { provider: "p1", model: "flash-a" }] },
  });
  const selGlobal = modelConfig.loadFishModels(global);
  assert.equal(`${selGlobal.planner!.providerId}/${selGlobal.planner!.modelId}`, "p1/flash-a");
  assert.deepEqual(chainKeys(selGlobal.fallbacks.planner), ["p2/flash-b"], "与主选重复的兜底项剔除");
  assert.deepEqual(resolvePlannerModelChainKeys(selGlobal), ["p1/flash-a", "p2/flash-b"]);

  // 3. 全局 planner: null（显式禁用）：即便 fallbacks.planner 有配置也为空，且其他角色照常解析
  const globalNull = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    planner: null,
    fallbacks: { planner: [{ provider: "p2", model: "flash-b" }] },
  });
  const selNull = modelConfig.loadFishModels(globalNull);
  assert.equal(selNull.planner, undefined);
  assert.deepEqual(resolvePlannerModelChainKeys(selNull), []);
  assert.equal(selNull.main.modelId, "m-main", "planner 禁用不影响 main");

  // 4. byGroup[g].planner = null：仅该群禁用（不回落全局 planner，也不误跑 fallbacks.planner）
  const groupNull = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    planner: { provider: "p1", model: "flash-a" },
    fallbacks: { planner: [{ provider: "p2", model: "flash-b" }] },
    byGroup: { "100": { planner: null } },
  });
  const selGroupNull = modelConfig.loadFishModels(groupNull);
  assert.deepEqual(resolvePlannerModelChainKeys(selGroupNull, "qq:group:100"), [], "该群显式禁用");
  assert.deepEqual(resolvePlannerModelChainKeys(selGroupNull, "qq:group:200"), ["p1/flash-a", "p2/flash-b"], "其他群不受影响");

  // 5. byGroup[g].planner 覆盖 + fallbacks.planner: [] 禁用兜底：仅返回覆盖主选
  const groupOverride = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    planner: { provider: "p1", model: "flash-a" },
    fallbacks: { planner: [{ provider: "p2", model: "flash-b" }] },
    byGroup: { "200": { planner: { provider: "p2", model: "local-small" }, fallbacks: { planner: [] } } },
  });
  const selGroupOverride = modelConfig.loadFishModels(groupOverride);
  assert.deepEqual(resolvePlannerModelChainKeys(selGroupOverride, "qq:group:200"), ["p2/local-small"]);
  assert.deepEqual(resolvePlannerModelChainKeys(selGroupOverride, "qq:group:100"), ["p1/flash-a", "p2/flash-b"], "未覆盖的群照常走全局链");

  // 6. 非法形状拒启：planner 缺 model / byGroup planner 缺 provider
  const badGlobal = createFixture(t, { main: { provider: "p1", model: "m-main" }, planner: { provider: "p1" } });
  assert.throws(() => modelConfig.loadFishModels(badGlobal), /models\.planner/);
  const badGroup = createFixture(t, { main: { provider: "p1", model: "m-main" }, byGroup: { "100": { planner: { model: "flash-a" } } } });
  assert.throws(() => modelConfig.loadFishModels(badGroup), /planner/);
});

function resolvePlannerModelChainKeys(selection: Parameters<typeof modelConfig.resolvePlannerModelChain>[0], chatKey?: string): string[] {
  return modelConfig.resolvePlannerModelChain(selection, chatKey).map((c) => `${c.provider}/${c.modelId}`);
}

test("F-9c5ec08c8b72：全局 models.vision_fallback: null 等同省略，不与 fallbacks.vision 互斥拒启", (t) => {
  const { modelsPath, credentialsPath } = createFixture(t, {
    main: { provider: "p1", model: "m-main" },
    vision: { provider: "p1", model: "m-vision" },
    vision_fallback: null,
    fallbacks: { vision: [{ provider: "p2", model: "fb-2" }, { provider: "p3", model: "claude-fb" }] },
  });
  const sel = modelConfig.loadFishModels({ modelsPath, credentialsPath });
  assert.equal(sel.visionFallback?.modelId, "fb-2", "链首即兼容字段 visionFallback");
  assert.deepEqual(
    sel.fallbacks.vision.map((m) => `${m.providerId}/${m.modelId}`),
    ["p2/fb-2", "p3/claude-fb"],
    "fallbacks.vision 必须以整条有序链为准",
  );
});
