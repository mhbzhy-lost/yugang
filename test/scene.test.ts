/**
 * 极简段序与单文件无 scene 人格书装配测试：
 * - 群聊：runtime → people → conduct → anti_cliche → style_guard → persona → group_profile → watched → memory（零 scene / group_brain）
 * - 主人私聊：runtime → people → conduct → ops → persona → watched（零 group_profile / memory）
 * - 好友私聊：runtime → people → conduct → persona → watched（零 ops / group_profile / memory）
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
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openFish, type Fish } from "../src/harness.ts";
import { makeFishExtension } from "../src/fish/extension.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { ChatsDoc } from "../src/store.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

async function boot(promptRoot: string = PROMPTS, styleGuardModels: readonly string[] = []): Promise<Fish> {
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
    styleGuardModels: () => styleGuardModels,
  });
}

async function renderSection(fish: Fish, chatKey: string | undefined, key: string, persona?: string): Promise<string | undefined> {
  const conversation = chatKey === undefined ? await fish.harness.root(ctx) : await fish.group(chatKey, undefined, persona);
  const agent = await conversation.agent(ctx);
  const section = agent.sections.find((s) => s.key === key);
  assert.ok(section, `缺少 ${key} section`);
  return await section.render({ conversationId: conversation.id } as never, ctx);
}

test("极简 section 顺序：群聊注入 runtime/people/conduct/anti_cliche/style_guard/persona/group_profile/watched/memory，无 scene/group_brain", async () => {
  const prompts = loadPrompts(PROMPTS);
  const fish = await boot();
  try {
    const root = await fish.harness.root(ctx);
    const keys = (await root.agent(ctx)).sections.map((s) => s.key);
    assert.deepEqual(
      keys,
      ["runtime", "people", "conduct", "anti_cliche", "style_guard", "ops", "persona", "group_profile", "watched", "memory"],
      `section 顺序不符：${keys.join(" -> ")}`,
    );
    assert.equal(keys.includes("scene"), false);
    assert.equal(keys.includes("group_brain"), false);
    assert.equal(keys.includes("tool_catalog"), false);

    const groupChat = "qq:group:4242";
    assert.equal(await renderSection(fish, groupChat, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, groupChat, "conduct"), prompts.conduct.groupStandard);
    assert.equal(await renderSection(fish, groupChat, "anti_cliche"), undefined, "未命中 styleGuardModels：anti_cliche 不注入");
    assert.equal(await renderSection(fish, groupChat, "style_guard"), undefined, "未命中 styleGuardModels：style_guard 不注入");
    assert.equal(await renderSection(fish, groupChat, "ops"), undefined);
    assert.equal(await renderSection(fish, groupChat, "persona"), prompts.persona);

    const masterPrivate = "qq:private:10001";
    assert.equal(await renderSection(fish, masterPrivate, "runtime"), prompts.runtime);
    assert.equal(await renderSection(fish, masterPrivate, "conduct"), prompts.conduct.privateMaster);
    assert.equal(await renderSection(fish, masterPrivate, "anti_cliche"), undefined);
    assert.equal(await renderSection(fish, masterPrivate, "style_guard"), undefined);
    assert.equal(await renderSection(fish, masterPrivate, "ops"), prompts.ops);
    assert.equal(await renderSection(fish, masterPrivate, "persona"), prompts.persona);

    const friendPrivate = "qq:private:20002";
    assert.equal(await renderSection(fish, friendPrivate, "conduct"), prompts.conduct.privateFriend);
    assert.equal(await renderSection(fish, friendPrivate, "anti_cliche"), undefined);
    assert.equal(await renderSection(fish, friendPrivate, "style_guard"), undefined);
    assert.equal(await renderSection(fish, friendPrivate, "ops"), undefined);
    assert.equal(await renderSection(fish, friendPrivate, "persona"), prompts.persona);
  } finally {
    await fish.close();
  }
});

test("弱模型拐杖门控：命中 styleGuardModels 才注入 anti_cliche / style_guard，强模型与私聊零注入", async () => {
  const prompts = loadPrompts(PROMPTS);
  const groupChat = "qq:group:5151";
  const off = await boot(PROMPTS, []);
  try {
    assert.equal(await renderSection(off, groupChat, "anti_cliche"), undefined, "空数组：anti_cliche 不注入");
    assert.equal(await renderSection(off, groupChat, "style_guard"), undefined, "空数组：style_guard 不注入");
  } finally {
    await off.close();
  }

  const on = await boot(PROMPTS, ["faux/faux-1"]);
  try {
    assert.equal(await renderSection(on, groupChat, "anti_cliche"), prompts.antiCliche, "命中：anti_cliche 注入");
    assert.equal(await renderSection(on, groupChat, "style_guard"), prompts.styleGuard, "命中：style_guard 注入");
    assert.equal(await renderSection(on, "qq:private:10001", "style_guard"), undefined, "私聊永不注入 style_guard");
    assert.equal(await renderSection(on, "qq:private:10001", "anti_cliche"), undefined, "私聊永不注入 anti_cliche");
  } finally {
    await on.close();
  }
});

test("单文件人格书：全部人格书直接渲染至 persona section，支持 uncensored conduct 切换", async () => {
  const prompts = loadPrompts(PROMPTS);
  const name = "凯尔希";
  const book = prompts.personas[name]!;
  assert.ok(book.body.length > 0);
  assert.ok(book.opener);

  const chatMap: Record<string, string> = {
    "1": "qq:group:100",
    "2": "qq:private:10001",
  };
  const ext = makeFishExtension(
    `fish:${name}`,
    { body: book.body },
    {
      tools: [],
      prompts,
      hasMaster: true,
      isMasterPrivateOf: (k) => k === "qq:private:10001",
      memoryKeyOf: () => undefined,
      chatKeyOf: (id) => chatMap[id],
      engagementOf: () => "free",
      isUncensoredModelOf: () => true,
    },
  );
  const conductSection = ext.sections?.find((s) => s.key === "conduct");
  const personaSection = ext.sections?.find((s) => s.key === "persona");
  assert.ok(conductSection && personaSection);
  assert.equal(await conductSection.render({ conversationId: 1 } as never, ctx), prompts.conduct.groupUncensored);
  assert.equal(await conductSection.render({ conversationId: 2 } as never, ctx), prompts.conduct.privateMaster);
  assert.equal(await personaSection.render({ conversationId: 1 } as never, ctx), book.body);
});

test("单文件人格目录校验：缺失默认.md、子目录残留、空正文均在加载期报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-single-persona-"));
  cpSync(PROMPTS, dir, { recursive: true });
  loadPrompts(dir);

  // 子目录残留拒启
  const strayDir = join(dir, "personas", "旧目录");
  mkdirSync(strayDir, { recursive: true });
  writeFileSync(join(strayDir, "persona.md"), "旧格式");
  assert.throws(() => loadPrompts(dir), /不允许子目录|单文件/);
  rmSync(strayDir, { recursive: true, force: true });

  // 空正文拒启
  writeFileSync(join(dir, "personas", "空人格.md"), "---\nopener: 你好\n---\n");
  assert.throws(() => loadPrompts(dir), /没有正文/);
  rmSync(join(dir, "personas", "空人格.md"));

  // 缺默认.md 拒启
  rmSync(join(dir, "personas", "默认.md"));
  assert.throws(() => loadPrompts(dir), /默认\.md/);
  rmSync(dir, { recursive: true, force: true });
});

test("cold-start ChatsDoc fallback resolves group conduct & private ops cleanly", async () => {
  const prompts = loadPrompts(PROMPTS);
  const ext = makeFishExtension(
    "fish:test",
    { body: prompts.persona },
    {
      tools: [],
      prompts,
      hasMaster: true,
      isMasterPrivateOf: (k) => k === "qq:private:999",
      memoryKeyOf: () => undefined,
      chatKeyOf: () => undefined,
      engagementOf: () => "free",
    },
  );
  const conductSection = ext.sections?.find((s) => s.key === "conduct");
  const opsSection = ext.sections?.find((s) => s.key === "ops");
  assert.ok(conductSection && opsSection);

  const fakeChats = {
    chats: {
      "qq:group:100": 101,
      "qq:private:999": 104,
      "worker:news": 105,
    },
  };
  const read = { snapshot: async (doc: unknown) => (doc === ChatsDoc ? fakeChats : undefined) };

  assert.equal(await conductSection.render({ conversationId: 101, read } as never, ctx), prompts.conduct.groupStandard);
  assert.equal(await conductSection.render({ conversationId: 104, read } as never, ctx), prompts.conduct.privateMaster);
  assert.equal(await conductSection.render({ conversationId: 105, read } as never, ctx), undefined);
  assert.equal(await opsSection.render({ conversationId: 104, read } as never, ctx), prompts.ops);
  assert.equal(await opsSection.render({ conversationId: 101, read } as never, ctx), undefined);
});
