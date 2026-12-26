/**
 * 三层拼接的装配测试：system prompt = runtime（协议）→ persona（纯人格设定）→ scene（场合规则）。
 *
 * 场合按会话 chatKey 的 kind 选 prompt/scenes/group.md 或 private.md，人格的场合补丁
 * （prompt/personas/<名>/group.md / private.md）接在通用规则之后；没有 chatKey 的会话不注入场合。
 * 装配后的真实文本直接从扩展的 section render 出来断言，不测中间变量。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { openFish, type Fish } from "../src/harness.ts";
import { makeFishExtension } from "../src/fish/extension.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { FREE_SECTION_PREFIX, sceneKindOf, sceneTextOf } from "../src/fish/scene-text.ts";
import { ChatsDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

async function boot(promptRoot: string = PROMPTS): Promise<Fish> {
  return openFish({
    storage: new MemoryStorage(),
    models: (() => {
      const m = createModels();
      m.setProvider(fauxProvider().provider);
      return m;
    })(),
    model: { provider: "faux", modelId: "faux-1" },
    promptRoot,
    master: "10001",
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-scene-media-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-scene-work-")),
    emit: () => {},
    react: () => {},
  });
}

/** 开一个映射到 chatKey 的会话（可指定人格），把某个 section 的真实渲染文本取出来。 */
async function renderSection(fish: Fish, chatKey: string | undefined, key: string, persona?: string): Promise<string | undefined> {
  const conversation = chatKey === undefined ? await fish.harness.root(ctx) : await fish.group(chatKey, undefined, persona);
  const agent = await conversation.agent(ctx);
  const section = agent.sections.find((s) => s.key === key);
  assert.ok(section, `缺少 ${key} section`);
  return await section.render({ conversationId: conversation.id } as never, ctx);
}

test("sceneKindOf：只认 chatKey 的 kind，人格后缀不影响，没有 chatKey 或非法键没有场合", () => {
  assert.equal(sceneKindOf("qq:group:42"), "group");
  assert.equal(sceneKindOf("qq:group:42#凯尔希"), "group");
  assert.equal(sceneKindOf("wechat:private:wx_1"), "private");
  assert.equal(sceneKindOf("qq:private:1#爱莉希雅"), "private");
  assert.equal(sceneKindOf(undefined), undefined);
  assert.equal(sceneKindOf(""), undefined);
  assert.equal(sceneKindOf("worker:news"), undefined);
});

test("sceneTextOf：自由活动段按搭话模式裁剪，人格补丁接在通用规则之后", () => {
  const scene = `前言\n\n${FREE_SECTION_PREFIX}：搭话协议\n\n收尾`;
  assert.equal(sceneTextOf(scene, undefined, "free"), scene);
  assert.equal(sceneTextOf(scene, undefined, "legacy"), "前言\n\n收尾");
  assert.equal(sceneTextOf(scene, "## 补丁\n- 一条", "legacy"), "前言\n\n收尾\n\n## 补丁\n- 一条");
  // 没有自由活动段的场合（私聊）原样返回，裁剪不引入新文案
  assert.equal(sceneTextOf("私聊规则", "补丁", "legacy"), "私聊规则\n\n补丁");
  // 整份就是自由活动段时不裁成空串
  assert.equal(sceneTextOf(`${FREE_SECTION_PREFIX}：只有这一段`, undefined, "legacy"), `${FREE_SECTION_PREFIX}：只有这一段`);
});

test("默认人格：群聊拼 group 规则，私聊拼 private 规则，runtime 与 persona 不随场合变", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await boot();
  try {
    const root = await fish.harness.root(ctx);
    const keys = (await root.agent(ctx)).sections.map((s) => s.key);
    // 层次顺序：按稳定性严格递减 runtime → people → scene → conduct → ops → persona → group_profile → memory → watched
    assert.deepEqual(
      keys,
      ["runtime", "people", "scene", "conduct", "ops", "persona", "group_profile", "memory", "watched"],
      `section 顺序不符：${keys.join(" -> ")}`,
    );
    assert.ok(!keys.includes("tool_catalog"), "不得再有 tool_catalog section");

    const groupChat = "qq:group:4242";
    const groupScene = await renderSection(fish, groupChat, "scene");
    assert.match(groupScene ?? "", /^群聊场合：/);
    // scene section 只渲染纯通用群聊规则（不含人格补丁与 engage.md），跨全群跨人格共享前缀缓存
    const defaultPatch = prompts.personaScenes.group ?? "\u0000";
    const defaultEngage = prompts.personaEngages?.["默认"] ?? "";
    assert.equal(groupScene?.includes(defaultPatch), false, "scene section 不得再包含人格群聊补丁");
    assert.equal(groupScene?.includes("## 开口分寸"), false, "scene section 不得再包含 ## 开口分寸");
    assert.doesNotMatch(groupScene ?? "", /私聊场合/);
    // openFish 默认没有 engagementOf → legacy：自由活动段（含主动交流机会）完整裁掉
    assert.doesNotMatch(groupScene ?? "", new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
    assert.doesNotMatch(groupScene ?? "", /主动交流机会/);
    assert.match(sceneTextOf(prompts.scenes.group, undefined, "free"), new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
    assert.match(sceneTextOf(prompts.scenes.group, undefined, "free"), /主动交流机会/);
    assert.equal(await renderSection(fish, groupChat, "runtime"), prompts.runtime);
    // 默认人格的群聊补丁（personas/默认/group.md）与开口分寸（engage.md）依次并入群聊 persona section
    const groupPersona = await renderSection(fish, groupChat, "persona");
    assert.ok(groupPersona?.startsWith(prompts.persona), "group persona 应以 persona.md 开头");
    assert.ok(groupPersona?.includes(defaultPatch), "personas/默认/group.md 应拼进默认人格的群聊 persona section");
    assert.ok(defaultEngage.length > 0 && groupPersona?.endsWith(`## 开口分寸\n${defaultEngage}`), "personas/默认/engage.md 应作为 ## 开口分寸 拼在默认人格群聊 persona 末尾");
    assert.match(groupPersona ?? "", /收场即翻篇/);

    const privateChat = "qq:private:10001";
    const privateScene = await renderSection(fish, privateChat, "scene");
    assert.equal(privateScene, prompts.scenes.private);
    assert.equal(await renderSection(fish, privateChat, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, privateChat, "persona"), prompts.persona);

    // 没有场合的会话（root / worker）：scene section 占位为空，runtime 与 persona 照常（persona 只含 [body, lore]）
    assert.equal(await renderSection(fish, undefined, "scene"), undefined);
    assert.equal(await renderSection(fish, undefined, "persona"), prompts.persona);
  } finally {
    await fish.close();
  }
});

test("人格书：同一本设定拼群聊规则（带该人格的群聊补丁）或私聊规则，补丁只在对应场合出现", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await boot();
  try {
    const name = "凯尔希";
    const book = prompts.personas[name]!;
    const overlay = book.scenes?.group;
    assert.ok(overlay, `personas/${name}/group.md 没加载`);

    const groupScene = await renderSection(fish, "qq:group:4242", "scene", name);
    // scene section 只渲染纯通用群聊规则（不含人格补丁与 engage.md）
    assert.match(groupScene ?? "", /^群聊场合：/);
    assert.equal((groupScene ?? "").includes(overlay!), false, "scene section 不应包含人格群聊补丁");
    assert.equal((groupScene ?? "").includes("## 开口分寸"), false, "scene section 不应包含 ## 开口分寸");

    const groupPersona = await renderSection(fish, "qq:group:4242", "persona", name);
    // persona section 拼装：[body, lore, groupPatch, ## 开口分寸\nengage]
    const expectedBasePersona = [book.body, book.lore].filter((text): text is string => Boolean(text)).join("\n\n");
    assert.ok((groupPersona ?? "").startsWith(expectedBasePersona), "群聊 persona 应以 [body, lore] 开头");
    assert.ok((groupPersona ?? "").includes(overlay!), "群聊补丁应并入群聊 persona section");
    assert.ok(book.engage && (groupPersona ?? "").endsWith(`## 开口分寸\n${book.engage}`), "人格 engage.md 应作为 ## 开口分寸 拼在群聊 persona 末尾");

    const privateScene = await renderSection(fish, "qq:private:10001", "scene", name);
    // 没写 private 补丁的人格：私聊只拼通用规则，群聊补丁不得漏进来
    assert.equal(book.scenes?.private, undefined);
    assert.equal(privateScene, prompts.scenes.private);
    assert.equal(await renderSection(fish, "qq:private:10001", "persona", name), expectedBasePersona);
  } finally {
    await fish.close();
  }
});

test("场合补丁：孤儿目录、带 opener、空正文、平铺旧文件与未知文件都在加载期报错", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-scene-prompt-"));
  cpSync(PROMPTS, dir, { recursive: true });
  // 基线：原样拷贝能加载
  loadPrompts(dir);

  // 孤儿补丁目录（只有 group.md 缺 persona.md）
  const orphanDir = join(dir, "personas", "不存在");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, "group.md"), "## 补丁\n- 一条");
  assert.throws(() => loadPrompts(dir), /缺少 persona\.md/);
  rmSync(orphanDir, { recursive: true, force: true });

  // 平铺旧 .md 文件
  const flatOld = join(dir, "personas", "旧格式.group.md");
  writeFileSync(flatOld, "## 补丁\n- 一条");
  assert.throws(() => loadPrompts(dir), /不允许平铺文件/);
  rmSync(flatOld);

  // 目录内未知 .md 文件
  const unknown = join(dir, "personas", "凯尔希", "extra.md");
  writeFileSync(unknown, "未知文件");
  assert.throws(() => loadPrompts(dir), /包含未允许的文件/);
  rmSync(unknown);

  // 带 opener 或空正文的场合补丁
  const withOpener = join(dir, "personas", "凯尔希", "private.md");
  writeFileSync(withOpener, "---\nopener: 你好\n---\n\n## 补丁");
  assert.throws(() => loadPrompts(dir), /不能带 opener/);
  writeFileSync(withOpener, "---\nopener: 你好\n---\n");
  assert.throws(() => loadPrompts(dir), /没有正文/);

  writeFileSync(withOpener, "## 只有你和 Doctor\n- 话可以比群里多");
  const loaded = loadPrompts(dir);
  assert.equal(loaded.personas["凯尔希"]?.scenes?.private, "## 只有你和 Doctor\n- 话可以比群里多");
  assert.match(loaded.personas["凯尔希"]!.scenes?.group ?? "", /在群里/);
  // 私聊补丁不另成一本人格书，也不动 opener
  assert.equal(loaded.personas["凯尔希.private"], undefined);
  assert.ok(loaded.personas["凯尔希"]?.opener);
});

test("section(scene) 冷启动回退：chatKeyOf 为空时从 ChatsDoc.chats 还原 chatKey，worker 与未登记会话仍返回 undefined", async () => {
  const prompts = loadPrompts(PROMPTS);
  const ext = makeFishExtension(
    "fish:test",
    { body: prompts.persona, scenes: prompts.personaScenes },
    {
      tools: [],
      prompts,
      memoryKeyOf: () => undefined,
      chatKeyOf: () => undefined,
      engagementOf: (chatKey) => (chatKey === "qq:group:100" ? "free" : "legacy"),
    },
  );
  const sceneSection = ext.sections?.find((s) => s.key === "scene");
  assert.ok(sceneSection, "缺少 scene section");

  const fakeChats = {
    chats: {
      "qq:group:100": 101,
      "凯尔希@qq:group:200": 102,
      "qq:group:300#凯尔希": 103,
      "qq:private:999": 104,
      "worker:news": 105,
    },
  };
  const read = {
    snapshot: async (doc: unknown) => (doc === ChatsDoc ? fakeChats : undefined),
  };

  // 普通群（free 模式）
  const s101 = await sceneSection.render({ conversationId: 101, read } as never, ctx);
  assert.match(s101 ?? "", /^群聊场合：/);
  assert.match(s101 ?? "", new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
  assert.match(s101 ?? "", /主动交流机会/);

  // 人格前缀形式（凯尔希@qq:group:200，legacy 模式）
  const s102 = await sceneSection.render({ conversationId: 102, read } as never, ctx);
  assert.match(s102 ?? "", /^群聊场合：/);
  assert.doesNotMatch(s102 ?? "", new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
  assert.doesNotMatch(s102 ?? "", /主动交流机会/);

  // 人格后缀形式（qq:group:300#凯尔希，legacy 模式）
  const s103 = await sceneSection.render({ conversationId: 103, read } as never, ctx);
  assert.match(s103 ?? "", /^群聊场合：/);

  // 私聊
  const s104 = await sceneSection.render({ conversationId: 104, read } as never, ctx);
  assert.match(s104 ?? "", /^私聊场合：/);

  // worker 与未登记会话仍返回 undefined
  assert.equal(await sceneSection.render({ conversationId: 105, read } as never, ctx), undefined);
  assert.equal(await sceneSection.render({ conversationId: 999, read } as never, ctx), undefined);
});

test("makeFishExtension：群聊按 isUncensoredModelOf 选择 conduct section（标准 vs 开放）并紧跟 scene 后，私聊绝不注入 conduct", async () => {
  const prompts = loadPrompts(PROMPTS);
  assert.ok(prompts.conduct.groupStandard.trim().length > 0, "conduct/group-standard.md 不得为空");
  assert.ok(prompts.conduct.groupUncensored.trim().length > 0, "conduct/group-uncensored.md 不得为空");
  const stdHead = prompts.conduct.groupStandard.split("\n")[0]!;
  const uncHead = prompts.conduct.groupUncensored.split("\n")[0]!;

  const chatMap: Record<string, string> = {
    "1": "qq:group:100",
    "2": "qq:private:200",
  };
  let uncensored = false;

  const ext = makeFishExtension(
    "fish:conduct-test",
    { body: prompts.persona, scenes: prompts.personaScenes },
    {
      tools: [],
      prompts,
      memoryKeyOf: () => undefined,
      chatKeyOf: (id) => chatMap[id],
      engagementOf: () => "legacy",
      isUncensoredModelOf: () => uncensored,
    },
  );
  const conductSection = ext.sections?.find((s) => s.key === "conduct");
  const sceneSection = ext.sections?.find((s) => s.key === "scene");
  assert.ok(conductSection, "缺少 conduct section");
  assert.ok(sceneSection, "缺少 scene section");
  const sectionKeys = (ext.sections ?? []).map((s) => s.key);
  assert.equal(sectionKeys.indexOf("conduct"), sectionKeys.indexOf("scene") + 1, "conduct 应紧跟在 scene 之后");
  assert.equal(sectionKeys[sectionKeys.length - 1], "watched", "watched 应位于 extension sections 末尾");

  // 默认未命中 uncensoredModels：群聊注入标准版，私聊不注入
  const stdGroup = await conductSection.render({ conversationId: 1 } as never, ctx);
  assert.equal(stdGroup, prompts.conduct.groupStandard);
  assert.ok(stdGroup?.includes(stdHead));
  assert.equal(await conductSection.render({ conversationId: 2 } as never, ctx), undefined, "私聊不得注入 conduct");

  // 命中 uncensoredModels：群聊注入开放版，私聊仍不注入
  uncensored = true;
  const uncGroup = await conductSection.render({ conversationId: 1 } as never, ctx);
  assert.equal(uncGroup, prompts.conduct.groupUncensored);
  assert.ok(uncGroup?.includes(uncHead));
  assert.equal(await conductSection.render({ conversationId: 2 } as never, ctx), undefined, "开放模式下私聊仍不得注入 conduct");

  // worker / 未登记会话也不注入 conduct
  assert.equal(await conductSection.render({ conversationId: 999 } as never, ctx), undefined);
});

test("conduct 跟随当前会话实际运行模型（AgentDoc.model）：fallback 切模与回切自动切换两份准则", async () => {
  const prompts = loadPrompts(PROMPTS);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: "magnitude-local", modelId: "local-qwen" },
    uncensoredModels: () => ["magnitude-local/*"],
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-conduct-media-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-conduct-work-")),
    emit: () => {},
    react: () => {},
  });
  try {
    const conv = await fish.group("qq:group:659976571");
    const conductSection = fish.settings.extensions[0]?.sections?.find((s) => s.key === "conduct");
    assert.ok(conductSection, "缺少 conduct section");

    const renderConduct = async () =>
      conductSection.render(
        {
          conversationId: conv.id,
          read: {
            snapshot: async (doc: unknown, idOrCtx: unknown, maybeCtx?: unknown) =>
              doc === AgentDoc
                ? fish.harness.snapshot(AgentDoc, idOrCtx as never, maybeCtx as never)
                : fish.harness.snapshot(doc as never, idOrCtx as never),
          },
        } as never,
        ctx,
      );

    // 初始主模型（本地无审查）→ 开放版准则
    assert.equal(await renderConduct(), prompts.conduct.groupUncensored);

    // fallback 切到线上模型 → 自动切回标准版准则
    await fish.setConversationModel(conv.id, { model: { provider: "zai-coding-cn", modelId: "glm-5.4" } });
    assert.equal(await renderConduct(), prompts.conduct.groupStandard);

    // 探针恢复切回本地模型 → 自动恢复开放版准则
    await fish.setConversationModel(conv.id, { model: { provider: "magnitude-local", modelId: "local-qwen" } });
    assert.equal(await renderConduct(), prompts.conduct.groupUncensored);
  } finally {
    await fish.close();
  }
});
