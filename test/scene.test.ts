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

test("默认人格：群聊零 scene / conduct / persona，拼 group_brain；私聊拼 private 规则，runtime 不随场合变", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await boot();
  try {
    const root = await fish.harness.root(ctx);
    const keys = (await root.agent(ctx)).sections.map((s) => s.key);
    // 层次顺序：按稳定性严格递减 runtime → people → group_brain → scene → ops → persona → group_profile → watched → memory（memory 置末升序追加吃缓存）
    assert.deepEqual(
      keys,
      ["runtime", "people", "group_brain", "scene", "ops", "persona", "group_profile", "watched", "memory"],
      `section 顺序不符：${keys.join(" -> ")}`,
    );
    assert.ok(!keys.includes("tool_catalog"), "不得再有 tool_catalog section");

    const groupChat = "qq:group:4242";
    // 群聊已单轨切入零人格主鱼：零 scene / conduct / persona 残留，只拼 group_brain
    assert.equal(await renderSection(fish, groupChat, "scene"), undefined, "群聊不得再拼 scene");
    assert.equal((await (await fish.group(groupChat, undefined).then((c) => c.agent(ctx))).sections.map((s) => s.key)).includes("conduct"), false, "conduct section 已整体移除");
    assert.equal(await renderSection(fish, groupChat, "persona"), undefined, "群聊不得再拼 persona / lore / engage");
    assert.equal(await renderSection(fish, groupChat, "group_brain"), prompts.groupBrain);
    assert.equal(await renderSection(fish, groupChat, "runtime"), prompts.runtime);

    const privateChat = "qq:private:10001";
    assert.equal(await renderSection(fish, privateChat, "scene"), prompts.scenes.private);
    assert.equal(await renderSection(fish, privateChat, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, privateChat, "persona"), prompts.persona);
    assert.equal(await renderSection(fish, privateChat, "group_brain"), undefined, "私聊不得拼 group_brain");

    // 没有场合的会话（root / worker）：scene section 占位为空，runtime 与 persona 照常（persona 只含 [body, lore]）
    assert.equal(await renderSection(fish, undefined, "scene"), undefined);
    assert.equal(await renderSection(fish, undefined, "persona"), prompts.persona);
  } finally {
    await fish.close();
  }
});

test("人格书：群聊对全部人格零 persona 残留且 group_brain 同文，私聊拼 [body, lore] 与 private 规则", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await boot();
  try {
    const name = "凯尔希";
    const book = prompts.personas[name]!;
    const overlay = book.scenes?.group;
    assert.ok(overlay, `personas/${name}/group.md 没加载`);

    // 群聊：人格书、场合补丁、engage.md 一律不进 system prompt；group_brain 跨人格同文
    assert.equal(await renderSection(fish, "qq:group:4242", "persona", name), undefined, "群聊不得拼人格书");
    const groupBrain = await renderSection(fish, "qq:group:4242", "group_brain", name);
    assert.equal(groupBrain, prompts.groupBrain);
    assert.equal((groupBrain ?? "").includes(book.body.slice(0, 40)), false, "group_brain 不得混入人格书正文");
    assert.equal((groupBrain ?? "").includes(overlay!), false, "group_brain 不得混入人格群聊补丁");

    const privateScene = await renderSection(fish, "qq:private:10001", "scene", name);
    // 没写 private 补丁的人格：私聊只拼通用规则，群聊补丁不得漏进来
    assert.equal(book.scenes?.private, undefined);
    assert.equal(privateScene, prompts.scenes.private);
    const expectedBasePersona = [book.body, book.lore].filter((text): text is string => Boolean(text)).join("\n\n");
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

test("section(scene) 冷启动回退：群聊三种键形式一律零 scene，私聊拼 private 规则，worker 与未登记会话返回 undefined", async () => {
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

  // 群聊三种键形式（free / legacy / 人格后缀）单轨后一律零 scene
  assert.equal(await sceneSection.render({ conversationId: 101, read } as never, ctx), undefined);
  assert.equal(await sceneSection.render({ conversationId: 102, read } as never, ctx), undefined);
  assert.equal(await sceneSection.render({ conversationId: 103, read } as never, ctx), undefined);

  // 私聊
  const s104 = await sceneSection.render({ conversationId: 104, read } as never, ctx);
  assert.match(s104 ?? "", /^私聊场合：/);

  // worker 与未登记会话仍返回 undefined
  assert.equal(await sceneSection.render({ conversationId: 105, read } as never, ctx), undefined);
  assert.equal(await sceneSection.render({ conversationId: 999, read } as never, ctx), undefined);
});

test("makeFishExtension：conduct section 已整体移除，群聊键 scene 亦返回 undefined；sections 以 memory 收尾", async () => {
  const prompts = loadPrompts(PROMPTS);
  const chatMap: Record<string, string> = {
    "1": "qq:group:100",
    "2": "qq:private:200",
  };

  const ext = makeFishExtension(
    "fish:conduct-test",
    { body: prompts.persona, scenes: prompts.personaScenes },
    {
      tools: [],
      prompts,
      memoryKeyOf: () => undefined,
      chatKeyOf: (id) => chatMap[id],
      engagementOf: () => "legacy",
      isUncensoredModelOf: () => true,
    },
  );
  const sectionKeys = (ext.sections ?? []).map((s) => s.key);
  const sceneSection = ext.sections?.find((s) => s.key === "scene");
  assert.ok(sceneSection, "缺少 scene section");
  assert.equal(sectionKeys.includes("conduct"), false, "conduct section 已随群聊单轨切换整体移除");
  assert.equal(sectionKeys.includes("scene"), true, "scene section 保留给私聊");
  assert.equal(sectionKeys[sectionKeys.length - 1], "memory", "memory 应位于 extension sections 末尾以最大化前缀缓存");
  assert.equal(sectionKeys.indexOf("group_brain"), sectionKeys.indexOf("people") + 1, "group_brain 应紧跟在 people 之后");

  // 群聊零人格主鱼：无论模型是否开放模式都不再有 conduct；worker / 未登记会话 scene 也不占位
  assert.equal(await sceneSection.render({ conversationId: 105 } as never, ctx), undefined);
});

