import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  assert.deepEqual(modelConfig.FALLBACK_ROLES, ["main", "vision", "drawer", "browser", "worker", "news", "research", "eh", "sandbox", "repo", "coding", "planner"]);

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

/** 起一把真实接线的 config 工具（主人私聊闸放行）：exec 返回拼接后的文本回执；readRaw 读落盘后的 models.json；load 走真实 loadFishModels。 */
function makeTool(t: { after: (fn: () => void) => void }, modelsSection: Record<string, unknown>) {
  const fixture = createFixture(t, modelsSection);
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const tool = createConfigTool(manifests.get("config")!, {
    prompts,
    modelsPath: fixture.modelsPath,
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
  const exec = async (args: Record<string, unknown>): Promise<string> => {
    const res = (await tool.execute(args as never, api, ctx)) as { output: Array<{ type: string; text?: string }> };
    return res.output.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
  };
  const readRaw = () => JSON.parse(readFileSync(fixture.modelsPath, "utf8")) as { models: Record<string, any> };
  const load = () => modelConfig.loadFishModels(fixture);
  return { ...fixture, prompts, exec, readRaw, load };
}

const chainKeys = (chain: readonly { providerId: string; modelId: string }[]): string[] => chain.map((c) => `${c.providerId}/${c.modelId}`);

/** 拒绝 + 落盘逐字节不变的联合断言：所有非法输入都不得碰 models.json。 */
async function assertRejectsUnchanged(exec: (args: Record<string, unknown>) => Promise<string>, modelsPath: string, args: Record<string, unknown>, pattern: RegExp, label: string): Promise<void> {
  const before = readFileSync(modelsPath, "utf8");
  await assert.rejects(() => exec(args), pattern, label);
  assert.equal(readFileSync(modelsPath, "utf8"), before, `${label}：被拒绝的调用不得落盘`);
}

/** 临时接管 console.log 收集审计日志（宿主真实日志行），测试结束恢复。 */
function captureLogs(t: { after: (fn: () => void) => void }): string[] {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { console.log = origLog; });
  return logs;
}

test("models_fallbacks_set（全局）：有序写入 / 保序去重 / JSON 字符串兼容 / 整条覆盖 / [] 清空，落盘后 loadFishModels 正常加载且 models_list/read 一致", async (t) => {
  const { exec, readRaw, load } = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    vision: { provider: "p1", model: "m-vision" },
  });
  const logs = captureLogs(t);

  const out1 = await exec({
    action: "models_fallbacks_set",
    role: "main",
    fallbacks: [{ provider: "p2", model: "fb-1" }, { provider: "p2", model: "fb-1" }, { provider: "p3", model: "claude-fb" }],
  });
  assert.match(out1, /已把全局 main 的兜底链设为 p2\/fb-1 -> p3\/claude-fb/);
  assert.match(out1, /restart 后生效/);
  assert.deepEqual(
    readRaw().models.fallbacks,
    { main: [{ provider: "p2", model: "fb-1" }, { provider: "p3", model: "claude-fb" }] },
    "链内重复项按 provider\\0model 去重且保序，全局键落在 models.fallbacks[role]",
  );
  assert.ok(logs.includes("[鱼缸] config models fallbacks set main -> p2/fb-1 -> p3/claude-fb"), `审计日志：${logs.join(" | ")}`);

  // JSON 字符串形式的数组兼容；整条覆盖而不是追加
  const out2 = await exec({ action: "models_fallbacks_set", role: "main", fallbacks: JSON.stringify([{ provider: " p2 ", model: "flash-b" }]) });
  assert.match(out2, /全局 main 的兜底链设为 p2\/flash-b/);
  assert.deepEqual(readRaw().models.fallbacks.main, [{ provider: "p2", model: "flash-b" }], "provider / model 落盘前 trim");

  // 多角色并存；vision 链首即兼容字段 visionFallback
  await exec({ action: "models_fallbacks_set", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  await exec({ action: "models_fallbacks_set", role: "planner", fallbacks: [{ provider: "p2", model: "flash-b" }] });
  const sel = load();
  assert.deepEqual(chainKeys(sel.fallbacks.main), ["p2/flash-b"]);
  assert.deepEqual(chainKeys(sel.fallbacks.vision), ["p3/claude-fb"]);
  assert.equal(sel.visionFallback?.modelId, "claude-fb");
  assert.deepEqual(chainKeys(sel.fallbacks.planner), ["p2/flash-b"]);
  const list = await exec({ action: "models_list" });
  assert.match(list, /全局兜底：.*fallbacks\.main=p2\/flash-b.*fallbacks\.vision=p3\/claude-fb.*fallbacks\.planner=p2\/flash-b/);
  assert.ok(!list.includes("(非法)"), `不应出现 (非法)：\n${list}`);
  assert.match(await exec({ action: "read" }), /fallbacks\.vision=p3\/claude-fb/);

  // []：全局清空（文件里写 []，加载后是空数组而非缺失）
  const out3 = await exec({ action: "models_fallbacks_set", role: "main", fallbacks: [] });
  assert.match(out3, /已清空全局 main 的兜底链/);
  assert.match(out3, /restart 后生效/);
  assert.deepEqual(readRaw().models.fallbacks.main, []);
  assert.deepEqual(load().fallbacks.main, []);
  assert.match(await exec({ action: "models_list" }), /fallbacks\.main=off/);
  assert.equal(readRaw().models.byGroup, undefined, "全局写不得凭空建 byGroup");
  assert.ok(logs.includes("[鱼缸] config models fallbacks set main -> []"), "空链也记审计日志");
});

test("models_fallbacks_set（按群 174408629 / 私聊 private）：写 byGroup[g].fallbacks[role]，[] 显式禁用不回落全局，回执区分群 / 私聊，models_list 一致", async (t) => {
  const { exec, readRaw, load } = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: { main: [{ provider: "p2", model: "fb-1" }] },
    byGroup: { "174408629": { main: { provider: "p2", model: "m-browser" } } },
  });
  const logs = captureLogs(t);

  const outGroup = await exec({
    action: "models_fallbacks_set",
    group: "174408629",
    role: "main",
    fallbacks: [{ provider: "p3", model: "claude-fb" }, { provider: "p2", model: "fb-1" }],
  });
  assert.match(outGroup, /已把群 174408629 的 main 兜底链设为 p3\/claude-fb -> p2\/fb-1/);
  assert.match(outGroup, /覆盖全局兜底链/);
  assert.match(outGroup, /restart 后生效/);
  assert.deepEqual(readRaw().models.byGroup["174408629"], {
    main: { provider: "p2", model: "m-browser" },
    fallbacks: { main: [{ provider: "p3", model: "claude-fb" }, { provider: "p2", model: "fb-1" }] },
  }, "已有角色覆盖保留，fallbacks 挂在同一会话条目下");
  assert.deepEqual(readRaw().models.fallbacks, { main: [{ provider: "p2", model: "fb-1" }] }, "按群写不动全局");
  assert.ok(logs.includes("[鱼缸] config models fallbacks set byGroup[174408629].main -> p3/claude-fb -> p2/fb-1"), `审计日志：${logs.join(" | ")}`);

  const outPrivate = await exec({ action: "models_fallbacks_set", group: "private", role: "main", fallbacks: [] });
  assert.match(outPrivate, /已把私聊的 main 兜底链设为 \[\]/);
  assert.match(outPrivate, /显式禁用兜底，不回落全局/);
  assert.match(outPrivate, /restart 后生效/);
  assert.ok(!/群 /.test(outPrivate), `私聊回执不得说成群：${outPrivate}`);
  assert.deepEqual(readRaw().models.byGroup.private, { fallbacks: { main: [] } }, "没有会话条目时凭空建，且只建 fallbacks");

  // 其它平台群键同样可用
  await exec({ action: "models_fallbacks_set", group: "wechat:room1", role: "browser", fallbacks: [{ provider: "p2", model: "m-browser" }] });
  assert.deepEqual(readRaw().models.byGroup["wechat:room1"], { fallbacks: { browser: [{ provider: "p2", model: "m-browser" }] } });

  const sel = load();
  assert.deepEqual(chainKeys(modelConfig.resolveGroupModels(sel, "qq:group:174408629").fallbacks.main), ["p3/claude-fb", "p2/fb-1"], "按群覆盖全局");
  assert.deepEqual(modelConfig.resolveGroupModels(sel, "qq:private:10001").fallbacks.main, [], "私聊 [] 显式禁用，不回落全局");
  assert.deepEqual(modelConfig.resolveGroupModels(sel, "qq:private:10001#默认").fallbacks.main, [], "带人格后缀的私聊会话同样命中");
  assert.deepEqual(chainKeys(modelConfig.resolveGroupModels(sel, "qq:group:999").fallbacks.main), ["p2/fb-1"], "未覆盖的群回落全局");

  const list = await exec({ action: "models_list" });
  assert.match(list, /byGroup\[174408629\]:.*fallbacks\.main=p3\/claude-fb -> p2\/fb-1/);
  assert.match(list, /byGroup\[private\]:.*fallbacks\.main=off/);
  assert.match(list, /byGroup\[wechat:room1\]:.*fallbacks\.browser=p2\/m-browser/);
  assert.ok(!list.includes("(非法)"), `不应出现 (非法)：\n${list}`);
  assert.match(await exec({ action: "read" }), /byGroup\[private\]:.*fallbacks\.main=off/);
});

test("models_fallbacks_clear：group+role / 只传 group / 只传 role 三种语义，空对象逐级裁剪，noop 不写盘，都省略被拒，每步 loadFishModels 不因 rejectEmptyObject 炸掉", async (t) => {
  const { exec, readRaw, load, modelsPath } = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: { main: [{ provider: "p2", model: "fb-1" }], vision: [{ provider: "p3", model: "claude-fb" }] },
    byGroup: {
      "123": { main: { provider: "p2", model: "m-browser" }, fallbacks: { main: [{ provider: "p3", model: "claude-fb" }], vision: [] } },
      "456": { fallbacks: { main: [{ provider: "p3", model: "claude-fb" }] } },
    },
  });
  const logs = captureLogs(t);

  // 1) group + role：删会话单角色兜底链，该角色回落全局；会话条目还有别的角色时保留
  const out1 = await exec({ action: "models_fallbacks_clear", group: "123", role: "main" });
  assert.match(out1, /已清除群 123 的 main 兜底链覆盖/);
  assert.match(out1, /回落全局兜底链/);
  assert.match(out1, /restart 后生效/);
  assert.deepEqual(readRaw().models.byGroup["123"], { main: { provider: "p2", model: "m-browser" }, fallbacks: { vision: [] } });
  let resolved = modelConfig.resolveGroupModels(load(), "qq:group:123");
  assert.deepEqual(chainKeys(resolved.fallbacks.main), ["p2/fb-1"], "清掉覆盖后回落全局 main 兜底链");
  assert.deepEqual(resolved.fallbacks.vision, [], "同会话其它角色的覆盖不动");

  // 再清 vision：fallbacks 变空 → 删 fallbacks 键（绝不留 {}），会话条目仍有 main → 保留
  const out2 = await exec({ action: "models_fallbacks_clear", group: "123", role: "vision" });
  assert.match(out2, /已清除群 123 的 vision 兜底链覆盖/);
  assert.deepEqual(readRaw().models.byGroup["123"], { main: { provider: "p2", model: "m-browser" } }, "空 fallbacks 键必须删掉，不得留 {}");
  resolved = modelConfig.resolveGroupModels(load(), "qq:group:123");
  assert.deepEqual(chainKeys(resolved.fallbacks.vision), ["p3/claude-fb"], "vision 回落全局链");

  // 目标已不存在：noop 提示且不写盘
  const before = readFileSync(modelsPath, "utf8");
  const noop1 = await exec({ action: "models_fallbacks_clear", group: "123", role: "vision" });
  assert.match(noop1, /byGroup\[123\]\.fallbacks\.vision/);
  assert.match(noop1, /无需清除/);
  assert.equal(readFileSync(modelsPath, "utf8"), before, "noop 不写盘");
  assert.match(await exec({ action: "models_fallbacks_clear", group: "123", role: "planner" }), /byGroup\[123\]\.fallbacks\.planner.*无需清除/);
  assert.match(await exec({ action: "models_fallbacks_clear", group: "777", role: "main" }), /byGroup\[777\]\.fallbacks\.main.*无需清除/);
  assert.match(await exec({ action: "models_fallbacks_clear", group: "777" }), /byGroup\[777\]\.fallbacks.*无需清除/);
  assert.equal(readFileSync(modelsPath, "utf8"), before);

  // 2) 只传 group：删会话整块 fallbacks；会话条目变空 → 删群键；byGroup 变空 → 删 byGroup 键
  const out3 = await exec({ action: "models_fallbacks_clear", group: "456" });
  assert.match(out3, /已清除群 456 的全部兜底链覆盖/);
  assert.match(out3, /restart 后生效/);
  assert.equal(Object.hasOwn(readRaw().models.byGroup, "456"), false, "只剩 fallbacks 的会话条目清空后整条删掉");
  assert.deepEqual(readRaw().models.byGroup, { "123": { main: { provider: "p2", model: "m-browser" } } }, "123 还有 main 覆盖，会话条目保留");
  load();
  const afterGroupClear = readFileSync(modelsPath, "utf8");
  const out4 = await exec({ action: "models_fallbacks_clear", group: "123" });
  assert.match(out4, /byGroup\[123\]\.fallbacks.*无需清除/, `123 已无 fallbacks 块应 noop：${out4}`);
  assert.equal(readFileSync(modelsPath, "utf8"), afterGroupClear, "noop 不写盘");

  // 3) 只传 role：删全局该角色兜底链；最后一个角色删掉后删 models.fallbacks 键
  const out5 = await exec({ action: "models_fallbacks_clear", role: "main" });
  assert.match(out5, /已清除全局 main 的兜底链配置/);
  assert.match(out5, /restart 后生效/);
  assert.deepEqual(readRaw().models.fallbacks, { vision: [{ provider: "p3", model: "claude-fb" }] });
  assert.deepEqual(load().fallbacks.main, []);
  const out6 = await exec({ action: "models_fallbacks_clear", role: "vision" });
  assert.match(out6, /已清除全局 vision 的兜底链配置/);
  assert.equal(Object.hasOwn(readRaw().models, "fallbacks"), false, "空 models.fallbacks 键必须删掉，不得留 {}");
  const selAfter = load();
  assert.deepEqual(selAfter.fallbacks.main, []);
  assert.deepEqual(selAfter.fallbacks.vision, []);
  assert.equal(selAfter.visionFallback, undefined);
  assert.equal(Object.hasOwn(readRaw().models, "byGroup"), true, "byGroup 仍保留 123");
  assert.match(await exec({ action: "models_fallbacks_clear", role: "main" }), /fallbacks\.main.*无需清除/);
  assert.match(await exec({ action: "models_fallbacks_clear", role: "planner" }), /fallbacks\.planner.*无需清除/);

  // 私聊条目的清除回执
  await exec({ action: "models_fallbacks_set", group: "private", role: "main", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  const out7 = await exec({ action: "models_fallbacks_clear", group: "private", role: "main" });
  assert.match(out7, /已清除私聊的 main 兜底链覆盖/);
  assert.ok(!/群 /.test(out7), `私聊回执不得说成群：${out7}`);
  assert.equal(Object.hasOwn(readRaw().models.byGroup, "private"), false, "只剩 fallbacks 的私聊条目清空后删掉");
  await exec({ action: "models_fallbacks_set", group: "private", role: "main", fallbacks: [] });
  await exec({ action: "models_fallbacks_set", group: "private", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  const out8 = await exec({ action: "models_fallbacks_clear", group: "private" });
  assert.match(out8, /已清除私聊的全部兜底链覆盖/);
  assert.equal(Object.hasOwn(readRaw().models.byGroup, "private"), false);

  // 都省略：拒绝（防误清全站），不写盘
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_clear" }, /至少需要 role 或 group/, "都不填");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_clear", role: "", group: "  " }, /至少需要 role 或 group/, "空白等同没填");

  assert.ok(logs.includes("[鱼缸] config models fallbacks clear byGroup[123].main"), `审计日志：${logs.join(" | ")}`);
  assert.ok(logs.includes("[鱼缸] config models fallbacks clear byGroup[123].vision"));
  assert.ok(logs.includes("[鱼缸] config models fallbacks clear byGroup[456].fallbacks"));
  assert.ok(logs.includes("[鱼缸] config models fallbacks clear main"));
  assert.ok(logs.includes("[鱼缸] config models fallbacks clear byGroup[private].fallbacks"));
  assert.ok(!logs.some((line) => line === "[鱼缸] config models fallbacks clear byGroup[123].fallbacks"), "noop 不记清除日志");
});

test("models_fallbacks_set / clear 非法输入拦截：不支持的角色、未知 provider / model、缺字段、坏群键、非数组 fallbacks、坏 JSON 字符串、坏 byGroup 形状，一律拒绝且不落盘", async (t) => {
  const { exec, modelsPath, readRaw } = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: { main: [{ provider: "p2", model: "fb-1" }] },
  });
  const before = readFileSync(modelsPath, "utf8");

  // 不支持兜底链的角色：set 与 clear 都拒，并点名 11 个合法角色
  for (const role of ["vision_fallback", "wan_image", "image", "embedding", "asr", "typo", "MAIN"]) {
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role, fallbacks: [{ provider: "p2", model: "fb-1" }] }, /role 只能是 main \/ vision \/ drawer \/ browser \/ worker \/ news \/ research \/ eh \/ sandbox \/ repo \/ coding \/ planner/, `set 应拒绝 ${role}`);
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_clear", role }, /role 只能是/, `clear 应拒绝 ${role}`);
  }
  // 12 个受支持角色全部放行（各写一次空链）
  for (const role of modelConfig.FALLBACK_ROLES) {
    await exec({ action: "models_fallbacks_set", role, fallbacks: [] });
    assert.deepEqual(readRaw().models.fallbacks[role], []);
  }
  writeFileSync(modelsPath, before);

  // 缺参（空串 / 空白等同没填）
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main" }, /需要 role 与 fallbacks/, "缺 fallbacks");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", fallbacks: [] }, /需要 role 与 fallbacks/, "缺 role");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "  ", fallbacks: [] }, /需要 role 与 fallbacks/, "role 空白");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: null }, /需要 role 与 fallbacks/, "fallbacks=null");

  // 非数组 / 坏 JSON 字符串
  for (const bad of ["p2/fb-1", {}, 42, true, "", "[oops", '{"a":1}', "null"]) {
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: bad }, /必须是有序数组|不是合法的 JSON/, `非数组 fallbacks ${JSON.stringify(bad)}`);
  }
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: ["p2/fb-1"] }, /fallbacks\[0\] 必须是非空的 \{ provider, model \} 对象/, "元素是字符串");
  // 缺 provider / model、空串、非字符串、null
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ model: "fb-1" }] }, /fallbacks\[0\].*\{ provider, model \}/, "缺 provider");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "p2" }] }, /fallbacks\[0\].*\{ provider, model \}/, "缺 model");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "p2", model: "fb-1" }, { provider: "  ", model: "fb-1" }] }, /fallbacks\[1\].*\{ provider, model \}/, "provider 空白");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "p2", model: 7 }] }, /fallbacks\[0\].*\{ provider, model \}/, "model 非字符串");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [null] }, /fallbacks\[0\].*\{ provider, model \}/, "元素为 null");

  // 未知 provider / model（复用 models_switch 文案；trim 后精确匹配，大小写敏感）
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "nope", model: "fb-1" }] }, /providers 里没有 nope/, "未知 provider");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "P2", model: "fb-1" }] }, /providers 里没有 P2/, "provider 大小写敏感");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "p2", model: "nope-model" }] }, /nope-model/, "未知 model");
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "main", fallbacks: [{ provider: "p3", model: "FB-1" }] }, /FB-1/, "model 大小写敏感");
  // 坏候选夹在好候选后面也不得部分落盘
  await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", role: "vision", fallbacks: [{ provider: "p2", model: "fb-2" }, { provider: "nope", model: "x" }] }, /providers 里没有 nope/, "好候选后的坏候选");

  // 坏群键（与 models_switch 同口径）
  for (const badGroup of ["qq:123", "qq:group:123", "123#爱莉希雅", "unknown:1", "Private", "PRIVATE"]) {
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_set", group: badGroup, role: "main", fallbacks: [] }, /群键/, `set 应拒绝群键 ${badGroup}`);
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_clear", group: badGroup, role: "main" }, /群键/, `clear 应拒绝群键 ${badGroup}`);
    await assertRejectsUnchanged(exec, modelsPath, { action: "models_fallbacks_clear", group: badGroup }, /群键/, `clear 整块应拒绝群键 ${badGroup}`);
  }

  // byGroup / fallbacks 形状损坏：拒绝修改而不是盲写
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "p1", model: "m-main" }, byGroup: [] }, providers: {} }));
  await assert.rejects(() => exec({ action: "models_fallbacks_set", group: "123", role: "main", fallbacks: [] }), /models\.byGroup 形状损坏/);
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "p1", model: "m-main" }, byGroup: { "123": "oops" } }, providers: {} }));
  await assert.rejects(() => exec({ action: "models_fallbacks_set", group: "123", role: "main", fallbacks: [] }), /models\.byGroup\["123"\] 形状损坏/);
  await assert.rejects(() => exec({ action: "models_fallbacks_clear", group: "123", role: "main" }), /models\.byGroup\["123"\] 形状损坏/);
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "p1", model: "m-main" }, byGroup: { "123": { fallbacks: [] } } }, providers: {} }));
  await assert.rejects(() => exec({ action: "models_fallbacks_set", group: "123", role: "main", fallbacks: [] }), /models\.byGroup\["123"\]\.fallbacks 形状损坏/);
  await assert.rejects(() => exec({ action: "models_fallbacks_clear", group: "123", role: "main" }), /models\.byGroup\["123"\]\.fallbacks 形状损坏/);
  writeFileSync(modelsPath, JSON.stringify({ models: { main: { provider: "p1", model: "m-main" }, fallbacks: [] }, providers: {} }));
  await assert.rejects(() => exec({ action: "models_fallbacks_set", role: "main", fallbacks: [] }), /models\.fallbacks 形状损坏/);
  await assert.rejects(() => exec({ action: "models_fallbacks_clear", role: "main" }), /models\.fallbacks 形状损坏/);
});

test("vision_fallback ↔ fallbacks.vision 同作用域互斥（全局与 byGroup 双向）：拦截时指向对应清除动作，清掉另一边后写入成功且可加载", async (t) => {
  // 全局：已有 vision_fallback → set vision 拒绝并提示 models_clear；清掉后放行
  const global = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    vision_fallback: { provider: "p2", model: "fb-2" },
  });
  await assertRejectsUnchanged(global.exec, global.modelsPath,
    { action: "models_fallbacks_set", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] },
    /models\.vision_fallback 已配置.*fallbacks\.vision.*先用 models_clear/, "全局 vision_fallback 在，set vision 拒绝");
  assert.equal(global.readRaw().models.fallbacks, undefined, "拒绝不得写盘");
  await global.exec({ action: "models_clear", role: "vision_fallback" });
  await global.exec({ action: "models_fallbacks_set", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  assert.deepEqual(global.load().fallbacks.vision.map((m) => m.modelId), ["claude-fb"]);

  // 全局：已有 fallbacks.vision → models_switch vision_fallback 拒绝并提示 models_fallbacks_clear；清掉后放行
  const globalRev = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    fallbacks: { vision: [{ provider: "p2", model: "fb-2" }] },
  });
  await assertRejectsUnchanged(globalRev.exec, globalRev.modelsPath,
    { action: "models_switch", role: "vision_fallback", provider: "p3", model: "claude-fb" },
    /models\.fallbacks\.vision 已配置.*先用 models_fallbacks_clear/, "全局 fallbacks.vision 在，switch vision_fallback 拒绝");
  await globalRev.exec({ action: "models_fallbacks_clear", role: "vision" });
  assert.equal(Object.hasOwn(globalRev.readRaw().models, "fallbacks"), false);
  await globalRev.exec({ action: "models_switch", role: "vision_fallback", provider: "p3", model: "claude-fb" });
  assert.equal(globalRev.load().visionFallback?.modelId, "claude-fb");

  // 全局 vision_fallback: null 等同省略：set vision 放行且可加载（与 loadFishModels 口径一致）
  const globalNull = makeTool(t, { main: { provider: "p1", model: "m-main" }, vision_fallback: null });
  await globalNull.exec({ action: "models_fallbacks_set", role: "vision", fallbacks: [{ provider: "p2", model: "fb-2" }] });
  assert.equal(globalNull.readRaw().models.vision_fallback, null, "不改写旧键");
  assert.equal(globalNull.load().visionFallback?.modelId, "fb-2");

  // byGroup：已有 vision_fallback → set vision 拒绝；清掉后放行
  const group = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    byGroup: { "123": { vision_fallback: { provider: "p2", model: "fb-2" } } },
  });
  await assertRejectsUnchanged(group.exec, group.modelsPath,
    { action: "models_fallbacks_set", group: "123", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] },
    /byGroup\["123"\]\.vision_fallback 已配置.*先用 models_clear（group=123, role=vision_fallback）/, "群 vision_fallback 在，set vision 拒绝");
  await group.exec({ action: "models_clear", group: "123", role: "vision_fallback" });
  await group.exec({ action: "models_fallbacks_set", group: "123", role: "vision", fallbacks: [{ provider: "p3", model: "claude-fb" }] });
  assert.deepEqual(group.load().byGroup?.["123"]?.fallbacks?.vision?.map((m) => m.modelId), ["claude-fb"]);

  // byGroup vision_fallback: null：loadByGroup 只要键在就拒启（见上方 groupConflict 用例），所以 set 也必须拦
  const groupNull = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    byGroup: { "123": { vision_fallback: null } },
  });
  await assertRejectsUnchanged(groupNull.exec, groupNull.modelsPath,
    { action: "models_fallbacks_set", group: "123", role: "vision", fallbacks: [] },
    /byGroup\["123"\]\.vision_fallback 已配置（写 null 也算）/, "群 vision_fallback: null 同样拦截");

  // byGroup：已有 fallbacks.vision → models_switch / models_disable vision_fallback 拒绝并提示 models_fallbacks_clear；清掉后放行
  const groupRev = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    byGroup: { "123": { fallbacks: { vision: [{ provider: "p2", model: "fb-2" }] } } },
  });
  await assertRejectsUnchanged(groupRev.exec, groupRev.modelsPath,
    { action: "models_switch", group: "123", role: "vision_fallback", provider: "p3", model: "claude-fb" },
    /byGroup\["123"\]\.fallbacks\.vision 已配置.*先用 models_fallbacks_clear（group=123, role=vision）/, "群 fallbacks.vision 在，switch 拒绝");
  await assertRejectsUnchanged(groupRev.exec, groupRev.modelsPath,
    { action: "models_disable", group: "123", role: "vision_fallback" },
    /byGroup\["123"\]\.fallbacks\.vision 已配置.*models_fallbacks_clear/, "群 fallbacks.vision 在，disable 拒绝");
  await groupRev.exec({ action: "models_fallbacks_clear", group: "123", role: "vision" });
  assert.equal(groupRev.readRaw().models.byGroup, undefined, "唯一角色清掉后会话条目与 byGroup 一起裁掉");
  await groupRev.exec({ action: "models_switch", group: "123", role: "vision_fallback", provider: "p3", model: "claude-fb" });
  assert.equal(modelConfig.resolveGroupModels(groupRev.load(), "qq:group:123").visionFallback?.modelId, "claude-fb");

  // 互斥只在同作用域内：全局 vision_fallback 不拦群 fallbacks.vision，反之亦然
  const cross = makeTool(t, {
    main: { provider: "p1", model: "m-main" },
    vision_fallback: { provider: "p2", model: "fb-2" },
    byGroup: { "123": { fallbacks: { vision: [{ provider: "p3", model: "claude-fb" }] } } },
  });
  assert.equal(modelConfig.resolveGroupModels(cross.load(), "qq:group:123").visionFallback?.modelId, "claude-fb", "群链覆盖全局 vision_fallback");
  assert.equal(modelConfig.resolveGroupModels(cross.load(), "qq:group:9").visionFallback?.modelId, "fb-2", "其他群仍用全局 vision_fallback");
});

test("restart 混带 fallbacks 参数被 config_restart_alone 拒绝（不触发重启、不落盘）；schema 的 fallbacks / action 枚举 / 文案登记完整", async (t) => {
  const { exec, modelsPath, prompts } = makeTool(t, { main: { provider: "p1", model: "m-main" } });
  const aloneText = prompts.messages["config_restart_alone"];
  assert.equal(typeof aloneText, "string");
  const before = readFileSync(modelsPath, "utf8");
  for (const fallbacks of [[], [{ provider: "p2", model: "fb-1" }], "[]"]) {
    await assert.rejects(
      () => exec({ action: "restart", fallbacks }),
      (error: unknown) => error instanceof Error && error.message === aloneText,
      `restart 混带 fallbacks=${JSON.stringify(fallbacks)} 必须被 config_restart_alone 拒绝`,
    );
  }
  assert.equal(readFileSync(modelsPath, "utf8"), before);
  assert.equal(existsSync(fileURLToPath(new URL("../var/restart.notice.json", import.meta.url))), false, "仓库 var/ 不留重启通知");

  const manifests = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags });
  const parameters = manifests.get("config")!.parameters as { properties: Record<string, any> };
  const action = parameters.properties["action"];
  assert.ok(action.enum.includes("models_fallbacks_set") && action.enum.includes("models_fallbacks_clear"), "action 枚举登记两个新动作");
  assert.match(action.description, /models_fallbacks_set/);
  assert.match(parameters.properties["role"].description, /兜底链只支持/);
  assert.match(parameters.properties["group"].description, /全局兜底链/);
  const fallbacks = parameters.properties["fallbacks"];
  assert.equal(fallbacks.type, "array");
  assert.deepEqual(fallbacks.items.required, ["provider", "model"]);
  assert.match(fallbacks.description, /models_fallbacks_set 必填/);
  // 新回执 key 全部登记在 config 专属 messages.json，且不与中心 / 其它工具重名
  for (const key of [
    "models_fallbacks_bad_role", "models_fallbacks_set_missing", "models_fallbacks_clear_missing", "models_fallbacks_bad_type",
    "models_fallbacks_bad_json", "models_fallbacks_bad_item", "models_fallbacks_conflict_global", "models_fallbacks_conflict_group",
    "models_fallbacks_conflict_switch_global", "models_fallbacks_conflict_switch_group", "models_fallbacks_set_global_done",
    "models_fallbacks_set_global_off", "models_fallbacks_set_group_done", "models_fallbacks_set_group_off",
    "models_fallbacks_set_private_done", "models_fallbacks_set_private_off", "models_fallbacks_clear_group_role_done",
    "models_fallbacks_clear_private_role_done", "models_fallbacks_clear_group_all_done", "models_fallbacks_clear_private_all_done",
    "models_fallbacks_clear_global_done",
  ]) {
    assert.equal(typeof manifests.get("config")!.messages[key], "string", `config/messages.json 缺回执 ${key}`);
  }
});
