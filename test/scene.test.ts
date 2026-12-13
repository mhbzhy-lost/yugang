/**
 * 三层拼接的装配测试：system prompt = runtime（协议）→ persona（纯人格设定）→ scene（场合规则）。
 *
 * 场合按会话 chatKey 的 kind 选 prompt/scenes/group.md 或 private.md，人格的场合补丁
 * （prompt/personas/<名>.group.md / <名>.private.md）接在通用规则之后；没有 chatKey 的会话不注入场合。
 * 装配后的真实文本直接从扩展的 section render 出来断言，不测中间变量。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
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
    // 层次顺序：协议 → 人格 → 场合 → 工具目录
    assert.ok(keys.indexOf("runtime") < keys.indexOf("persona"));
    assert.ok(keys.indexOf("persona") < keys.indexOf("scene"));
    assert.ok(keys.indexOf("scene") < keys.indexOf("tool_catalog"));

    const groupChat = "qq:group:4242";
    const groupScene = await renderSection(fish, groupChat, "scene");
    assert.match(groupScene ?? "", /^群聊场合：/);
    // 默认人格的群聊补丁（persona.group.md）接在通用规则之后；私聊没写补丁就只有通用规则
    assert.ok(groupScene?.endsWith(prompts.personaScenes.group ?? "\u0000"), "persona.group.md 没拼进默认人格的群聊");
    assert.match(groupScene ?? "", /收场即封账/);
    assert.doesNotMatch(groupScene ?? "", /私聊场合/);
    // openFish 默认没有 engagementOf → legacy：自由活动段（含主动交流机会）完整裁掉
    assert.doesNotMatch(groupScene ?? "", new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
    assert.doesNotMatch(groupScene ?? "", /主动交流机会/);
    assert.match(sceneTextOf(prompts.scenes.group, undefined, "free"), new RegExp(`^${FREE_SECTION_PREFIX}：`, "m"));
    assert.match(sceneTextOf(prompts.scenes.group, undefined, "free"), /主动交流机会/);
    assert.equal(await renderSection(fish, groupChat, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, groupChat, "persona"), prompts.persona);

    const privateChat = "qq:private:10001";
    const privateScene = await renderSection(fish, privateChat, "scene");
    assert.equal(privateScene, prompts.scenes.private);
    assert.equal(await renderSection(fish, privateChat, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, privateChat, "persona"), prompts.persona);

    // 没有场合的会话（root / worker）：scene section 占位为空，runtime 与 persona 照常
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
    assert.ok(overlay, `${name}.group.md 没加载`);

    const groupScene = await renderSection(fish, "qq:group:4242", "scene", name);
    // 通用群聊规则在前，人格补丁在后
    assert.match(groupScene ?? "", /^群聊场合：/);
    assert.ok((groupScene ?? "").endsWith(overlay!), "群聊补丁应原样接在通用规则之后");
    assert.match(await renderSection(fish, "qq:group:4242", "persona", name) ?? "", new RegExp(`^${book.body.slice(0, 20)}`));

    const privateScene = await renderSection(fish, "qq:private:10001", "scene", name);
    // 没写 private 补丁的人格：私聊只拼通用规则，群聊补丁不得漏进来
    assert.equal(book.scenes?.private, undefined);
    assert.equal(privateScene, prompts.scenes.private);
    assert.equal(await renderSection(fish, "qq:private:10001", "persona", name), book.body);
  } finally {
    await fish.close();
  }
});

test("场合补丁：孤儿补丁、带 opener、空正文都在加载期报错", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-scene-prompt-"));
  cpSync(PROMPTS, dir, { recursive: true });
  // 基线：原样拷贝能加载
  loadPrompts(dir);

  const orphan = join(dir, "personas", "不存在.group.md");
  writeFileSync(orphan, "## 补丁\n- 一条");
  assert.throws(() => loadPrompts(dir), /没有对应的人格书/);
  rmSync(orphan);

  const withOpener = join(dir, "personas", "凯尔希.private.md");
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
      manifests: [],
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

test("sceneTextOf：本地模型群聊补丁（groupNscw）仅在 local+group 且非空时拼入通用规则与人格补丁之间", () => {
  const scene = "群聊通用规则";
  const overlay = "## 人格补丁";
  const nscw = "本地大尺度补丁";

  // local + group：位于通用规则与人格补丁之间
  assert.equal(
    sceneTextOf(scene, overlay, "legacy", { groupNscw: nscw, providerKind: "local", kind: "group" }),
    `${scene}\n\n${nscw}\n\n${overlay}`,
  );
  assert.equal(
    sceneTextOf(scene, undefined, "legacy", { groupNscw: nscw, providerKind: "local", kind: "group" }),
    `${scene}\n\n${nscw}`,
  );

  // cloud 或 private：不拼入 groupNscw
  assert.equal(
    sceneTextOf(scene, overlay, "legacy", { groupNscw: nscw, providerKind: "cloud", kind: "group" }),
    `${scene}\n\n${overlay}`,
  );
  assert.equal(
    sceneTextOf(scene, overlay, "legacy", { groupNscw: nscw, providerKind: "local", kind: "private" }),
    `${scene}\n\n${overlay}`,
  );

  // groupNscw 为 undefined / "" / 纯空白：不拼出多余换行
  for (const empty of [undefined, "", "   \n\t  "]) {
    assert.equal(
      sceneTextOf(scene, overlay, "legacy", { groupNscw: empty, providerKind: "local", kind: "group" }),
      `${scene}\n\n${overlay}`,
    );
    assert.equal(
      sceneTextOf(scene, undefined, "legacy", { groupNscw: empty, providerKind: "local", kind: "group" }),
      scene,
    );
  }
});

test("makeFishExtension：providerKindOf 为 local 时群聊注入 groupNscw、私聊不注入，缺省按 cloud 不注入", async () => {
  const prompts = loadPrompts(PROMPTS);
  assert.ok(prompts.scenes.groupNscw.trim().length > 0, "scenes/group-nscw.md 不得为空");
  const nscwHead = prompts.scenes.groupNscw.split("\n")[0]!;

  const chatMap: Record<string, string> = {
    "1": "qq:group:100",
    "2": "qq:private:200",
  };

  const localExt = makeFishExtension(
    "fish:local-test",
    { body: prompts.persona, scenes: prompts.personaScenes },
    {
      tools: [],
      prompts,
      manifests: [],
      memoryKeyOf: () => undefined,
      chatKeyOf: (id) => chatMap[id],
      engagementOf: () => "legacy",
      providerKindOf: () => "local",
    },
  );
  const localScene = localExt.sections?.find((s) => s.key === "scene");
  assert.ok(localScene, "缺少 scene section");

  const localGroup = await localScene.render({ conversationId: 1 } as never, ctx);
  assert.ok(localGroup?.includes(nscwHead), "local 群聊应注入 groupNscw");
  const localPrivate = await localScene.render({ conversationId: 2 } as never, ctx);
  assert.ok(!localPrivate?.includes(nscwHead), "local 私聊不得注入 groupNscw");

  // 未传 providerKindOf 时默认 cloud，群聊与私聊均不注入 groupNscw
  const defaultExt = makeFishExtension(
    "fish:default-test",
    { body: prompts.persona, scenes: prompts.personaScenes },
    {
      tools: [],
      prompts,
      manifests: [],
      memoryKeyOf: () => undefined,
      chatKeyOf: (id) => chatMap[id],
      engagementOf: () => "legacy",
    },
  );
  const defaultScene = defaultExt.sections?.find((s) => s.key === "scene");
  assert.ok(defaultScene, "缺少 scene section");

  const defaultGroup = await defaultScene.render({ conversationId: 1 } as never, ctx);
  assert.ok(!defaultGroup?.includes(nscwHead), "缺省 providerKindOf（cloud）群聊不得注入 groupNscw");
});
