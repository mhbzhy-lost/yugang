
/**
 * 全静态工具面 + 会话级 config / 群聊专属工具双向静态隔离（异步子代理 Plan Task 13 / Review Focus #1；
 * 2026-12-16 工具面瘦身 §2.5）：
 *  - 主鱼全部启用工具静态 eager：无 deferred、无 tool_search、无 tool_catalog section；
 *  - 群聊 / 切人格群聊 / worker / 未知键 fail-closed：`AgentDoc.tools` 落盘 `{ remove: [configReg] }`，
 *    会话投影 = 注册面 15 − config = 14 个；
 *  - 私聊 / 私聊 /new：`AgentDoc.tools` 落盘 `{ remove: [...4 个群聊专属] }`，投影 = 共用 10 + config = 11 个
 *    （2026-12-17 表情包管理改造 Wave 0：dispatch_meme_ingest 开放给私聊，移出 GROUP_ONLY_TOOL_NAMES）；
 *  - 旧库重启对齐：存量群聊自动剔除 config、存量私聊自动剔除 4 个群聊专属、deferred 归零、旧 modelTools.add 残留清空。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, configure, MemoryStorage, type Conversation, type ToolRegistration } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCommandHandler } from "../src/commands/index.ts";
import { openFish, type Fish } from "../src/harness.ts";
import { GROUP_ONLY_TOOL_NAMES, MASTER_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES, sessionToolChangeFor } from "../src/tools/catalog.ts";
import { loadToolSurface } from "../src/tools/index.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import type { FishOptions } from "../src/fish/types.ts";

const ctx = BACKGROUND_CONTEXT;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const GROUP = "qq:group:10001";
const PRIVATE = "qq:private:1";
const MASTER = "1";

/** 群聊可见 14 = 注册面 15 − config（10 共用 + 4 群聊专属），按名排序。 */
const GROUP_TOOL_NAMES = [
  "dispatch_draw", "dispatch_meme_ingest", "dispatch_research", "dispatch_sandbox", "job_control", "look", "meme", "remind",
  "say_media", "say_meme", "say_voice", "say_words", "video", "watch",
];
/** 主人私聊可见 11 = 10 共用 + config，按名排序（2026-12-17 Wave 0 起含 dispatch_meme_ingest）。 */
const PRIVATE_TOOL_NAMES = [
  "config", "dispatch_draw", "dispatch_meme_ingest", "job_control", "look", "meme", "say_media", "say_meme", "say_voice", "say_words", "video",
];
/** 群聊专属 4 个：私聊建会话时静态剔除（dispatch_meme_ingest 已于 2026-12-17 Wave 0 移出，私聊可见）。 */
const GROUP_ONLY_TOOL_NAME_LIST = ["dispatch_research", "dispatch_sandbox", "remind", "watch"];

/** 协调器桩：只满足 4 个 dispatch_* 的注册前提，本测试不派单。 */
const COORDINATOR_STUB: NonNullable<FishOptions["asyncJobCoordinator"]> = {
  enqueue: () => {
    throw new Error("test: 静态工具面测试不派单");
  },
};

function dirs() {
  const dir = mkdtempSync(join(tmpdir(), "yg-static-surface-"));
  const mediaRoot = join(dir, "media");
  const workspaceRoot = join(dir, "ws");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  return { dir, mediaRoot, workspaceRoot };
}

function bootOptions(storage: FishOptions["storage"], mediaRoot: string, workspaceRoot: string): FishOptions {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    storage,
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot,
    emit: () => {},
    react: () => {},
    master: MASTER,
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: COORDINATOR_STUB,
  };
}

async function agentDocOf(fish: Fish, conversationId: Conversation["id"]) {
  return fish.harness.snapshot(AgentDoc, conversationId, ctx);
}

/** 会话实际投影给模型的工具名（enabled + model 可调 + modelTools 选中）。 */
async function toolNamesOf(conversation: Conversation): Promise<string[]> {
  return (await conversation.agent(ctx)).tools.map((tool) => tool.name);
}

async function deferredNamesOf(conversation: Conversation): Promise<string[]> {
  return (await conversation.agent(ctx)).deferred.map((tool) => tool.name);
}

function assertGroupToolNames(names: readonly string[], label: string) {
  assert.deepEqual([...names].sort(), GROUP_TOOL_NAMES, `${label}：群聊工具面必须恰好是 14 个（10 共用 + 4 群聊专属）`);
  for (const name of ["config", "react", "restart", "slang_lookup", "bili_video", "dispatch_eh", "dispatch_repo", "tool_search"]) {
    assert.ok(!names.includes(name), `${label}：群聊工具面不得含 ${name}`);
  }
}

function assertPrivateToolNames(names: readonly string[], label: string) {
  assert.deepEqual([...names].sort(), PRIVATE_TOOL_NAMES, `${label}：私聊工具面必须恰好是 11 个（10 共用 + config）`);
  assert.ok(names.includes("dispatch_meme_ingest"), `${label}：dispatch_meme_ingest 自 2026-12-17 Wave 0 起对私聊开放`);
  for (const name of [...GROUP_ONLY_TOOL_NAME_LIST, "react", "restart", "slang_lookup", "bili_video", "dispatch_eh", "dispatch_repo"]) {
    assert.ok(!names.includes(name), `${label}：私聊工具面不得含 ${name}`);
  }
}

test("全量静态 Eager：无 deferred、无 tool_search、无 tool_catalog section", async () => {
  assert.equal(existsSync(join(TOOL_ROOT, "tool_search")), false, "src/tools/tool_search/ 整包必须删除");

  // loader 产出（依赖全配）：全部非 deferred，manifests 里没有 tool_search
  const prompts = loadPrompts(PROMPTS);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-static-loader-"));
  const surface = await loadToolSurface({
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    react: () => {},
    master: MASTER,
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: COORDINATOR_STUB,
  });
  assert.equal(surface.tools.some((tool) => tool.name === "tool_search"), false, "loader 不得再注册 tool_search");
  assert.equal(surface.manifests.some((manifest) => manifest.name === "tool_search"), false, "manifests 不得再有 tool_search");
  for (const tool of surface.tools) {
    assert.notEqual(tool.deferred, true, `${tool.name} 不得打 deferred: true`);
  }
  for (const name of PRIVATE_ONLY_TOOL_NAMES) {
    assert.ok(surface.tools.some((tool) => tool.name === name), `私聊专属工具 ${name} 必须仍在注册面`);
  }
  for (const name of GROUP_ONLY_TOOL_NAMES) {
    assert.ok(surface.tools.some((tool) => tool.name === name), `群聊专属工具 ${name} 必须仍在注册面`);
  }
  assert.deepEqual(surface.tools.map((tool) => tool.name), [...GROUP_TOOL_NAMES, "config"].sort(), "注册面 15 = 群聊 14 + config");

  // 真实装配：host 默认面（root）deferred 为空；扩展里没有 tool_catalog section
  const { dir, mediaRoot: media, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), media, workspaceRoot));
    try {
      const root = await fish.harness.root(ctx);
      const agent = await root.agent(ctx);
      assert.deepEqual(agent.deferred, [], "root 会话不得有任何 deferred 工具");
      assert.equal(agent.tools.some((tool) => tool.name === "tool_search"), false);
      assert.ok(agent.tools.some((tool) => tool.name === "config"), "root 是 host 默认面：配了主人就有 config");
      for (const extension of fish.settings.extensions) {
        assert.ok(!extension.sections.some((section) => section.key === "tool_catalog"), "不得再有 tool_catalog section");
      }
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sessionToolChangeFor：私聊返回 { remove: [4 个群聊专属] }，群聊 / worker / 未知键 fail-closed 返回 { remove: [configReg] }；dispatch_meme_ingest 不再被私聊剔除", () => {
  const configReg = { name: "config", description: "config", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const sayReg = { name: "say_words", description: "say", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const watchReg = { name: "watch", description: "watch", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const remindReg = { name: "remind", description: "remind", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  // 注册顺序故意与字典序相反：remove 必须按 tool.name 字典序稳定排序
  const registered = new Map<string, ToolRegistration>([["config", configReg], ["watch", watchReg], ["say_words", sayReg], ["remind", remindReg]]);

  assert.deepEqual(PRIVATE_ONLY_TOOL_NAMES, new Set(["config"]));
  assert.deepEqual(MASTER_ONLY_TOOL_NAMES, new Set(["config", "watch"]));
  assert.deepEqual([...GROUP_ONLY_TOOL_NAMES].sort(), GROUP_ONLY_TOOL_NAME_LIST);
  assert.equal(GROUP_ONLY_TOOL_NAMES.size, 4, "群聊专属工具恰好 4 个");
  assert.equal(GROUP_ONLY_TOOL_NAMES.has("dispatch_meme_ingest"), false, "dispatch_meme_ingest 已移出群聊专属集合（Wave 0）");
  // 私聊里 dispatch_meme_ingest 的注册对象不被剔除
  const memeReg = { name: "dispatch_meme_ingest", description: "meme", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const withMeme = new Map<string, ToolRegistration>([["dispatch_meme_ingest", memeReg], ["say_words", sayReg]]);
  assert.equal(sessionToolChangeFor(withMeme, PRIVATE), null, "私聊只注册了共用工具时无可剔除项 → null（全量）");
  for (const key of [PRIVATE, `${PRIVATE}#claude`, "wechat:private:wxid_abc"]) {
    const change = sessionToolChangeFor(registered, key);
    assert.deepEqual(change, { remove: [remindReg, watchReg] }, `私聊键 ${key} 必须剔除全部群聊专属注册对象（按名排序）`);
    assert.equal((change as { remove: readonly ToolRegistration[] }).remove[0], remindReg, "按注册对象引用剔除，不按名字");
  }
  // 私聊里没有可剔除的群聊专属工具（如未配主人时 watch / remind 未注册且协调器缺失）：remove 为空 → null（全量）
  assert.equal(sessionToolChangeFor(new Map([["config", configReg], ["say_words", sayReg]]), PRIVATE), null);

  for (const key of [GROUP, `${GROUP}#claude`, "worker:research:1", "not-a-chat-key", undefined]) {
    const change = sessionToolChangeFor(registered, key);
    assert.deepEqual(change, { remove: [configReg] }, `键 ${String(key)} 必须 fail-closed 剔除 config`);
    assert.ok(Array.isArray((change as { remove: readonly ToolRegistration[] }).remove), "必须是 { remove: ToolRegistration[] } 形态，绝不传 string[]");
    assert.equal((change as { remove: readonly ToolRegistration[] }).remove[0], configReg, "按注册对象引用剔除，不按名字");
    assert.ok(!(change as { remove: readonly ToolRegistration[] }).remove.includes(watchReg), `键 ${String(key)}：群聊 / worker / 未知键不剔除群聊专属工具`);
  }
  // 未配主人时 config 未注册：没有可剔除的私聊专属工具，remove 为空（全量）
  assert.deepEqual(sessionToolChangeFor(new Map(), GROUP), { remove: [] });
});

test("新建群聊会话：AgentDoc 落盘 { remove: [config] }，投影含全部群聊工具且不含 config", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      const conv = await fish.group(GROUP);
      const doc = await agentDocOf(fish, conv.id);
      assert.deepEqual(doc?.tools, { remove: ["config"] }, "群聊 AgentDoc.tools 必须落盘 { remove: [\"config\"] }");
      const names = await toolNamesOf(conv);
      assertGroupToolNames(names, "新建群聊");
      assert.deepEqual(await deferredNamesOf(conv), []);
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("切人格新建群会话同样不含 config", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      const conv = await fish.group(GROUP, undefined, "claude");
      assert.deepEqual((await agentDocOf(fish, conv.id))?.tools, { remove: ["config"] });
      assertGroupToolNames(await toolNamesOf(conv), "切人格群聊");
      assert.deepEqual(await deferredNamesOf(conv), []);
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chatKey 未知 / worker 会话 fail-closed：同样剔除 config", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      for (const key of ["worker:research:1", "not-a-chat-key"]) {
        const conv = await fish.group(key);
        assert.deepEqual((await agentDocOf(fish, conv.id))?.tools, { remove: ["config"] }, `键 ${key}`);
        const names = await toolNamesOf(conv);
        assert.ok(!names.includes("config"), `键 ${key}：未知会话不得含 config`);
        assert.ok(names.includes("say_words"), `键 ${key}：其余工具照常启用`);
      }
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("主人私聊会话：AgentDoc 落盘 { remove: [4 个群聊专属] }，投影 = 共用 10 + config = 11 个（含 dispatch_meme_ingest）", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      const conv = await fish.group(PRIVATE);
      const doc = await agentDocOf(fish, conv.id);
      assert.deepEqual(doc?.tools, { remove: GROUP_ONLY_TOOL_NAME_LIST }, "私聊 AgentDoc.tools 必须落盘 { remove: [...4 个群聊专属] }");
      const names = await toolNamesOf(conv);
      assertPrivateToolNames(names, "主人私聊");
      assert.deepEqual(await deferredNamesOf(conv), []);

      // 带人格后缀的私聊会话同样只留 11 个
      const personaConv = await fish.group(PRIVATE, undefined, "claude");
      assert.deepEqual((await agentDocOf(fish, personaConv.id))?.tools, { remove: GROUP_ONLY_TOOL_NAME_LIST });
      assertPrivateToolNames(await toolNamesOf(personaConv), "私聊人格会话");
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("私聊 /new：重置后工具面仍按私聊口径（共用 10 + config）、AgentDoc.tools 落盘 { remove: [4 个群聊专属] }", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish({ ...bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot), chatKeyOf: () => PRIVATE });
    try {
      const conv = await fish.group(PRIVATE, undefined, "claude");
      // 先把会话改成群聊口径，确认 /new 会按私聊口径重写回全量（而不是沿用群聊的 remove）
      await fish.harness.commit(async (tx) => {
        await configure(tx, conv.id, { tools: { remove: [{ name: "config" } as ToolRegistration] } });
      }, ctx);
      assert.deepEqual((await agentDocOf(fish, conv.id))?.tools, { remove: ["config"] });

      const handler = createCommandHandler({
        getFish: () => fish,
        ctx,
        homeDir: dir,
        mediaRoot,
        master: MASTER,
        drawGroups: new Set(),
        conversationFor: async () => conv,
        drainLoop: async () => {},
        scrubRecentMessage: () => {},
        getLocalDrawStore: () => ({ clear: () => {} }) as never,
        drawEnabled: () => false,
        drawBackend: () => "anima2b-v30",
        comfyUrl: () => undefined,
        localDrawLlmUrl: () => undefined,
        drawRemoteAbort: () => new AbortController(),
        workingTextOf: () => "",
        drawStageTextOf: () => "",
        chatKeyFor: () => PRIVATE,
        mappingKeys: new Map(),
        recent: new Map(),
        publicizePendingForApproval: async () => ({ status: "missing" }),
        setLookDisabled: () => {},
        conversationBusy: () => false,
        compactWithGuard: async () => ({ compacted: false, reason: "empty", entries: 0, chars: 0 }),
      } as never);
      const msg = {
        chatKey: PRIVATE,
        userId: Number(MASTER),
        nickname: "主人",
        text: "/new",
        mentionsBot: false,
        images: [],
        imageSegments: [],
        replyIds: [],
        messageId: "100",
        arrivalSeq: 7,
      } as never;
      const reply = await handler(msg);
      assert.equal(reply, fish.prompts.messages["cmd_new_ok"], "/new 应回执成功文案");

      assert.deepEqual((await agentDocOf(fish, conv.id))?.tools, { remove: GROUP_ONLY_TOOL_NAME_LIST }, "/new 后私聊 AgentDoc.tools 必须回到私聊口径");
      assertPrivateToolNames(await toolNamesOf(conv), "/new 后私聊");
      assert.deepEqual(await deferredNamesOf(conv), []);
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("旧库重启对齐：存量群聊剔除 config、存量私聊剔除 4 个群聊专属、deferred 归零、旧 modelTools.add 残留清空", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const dbPath = join(dir, "fish.db");
  try {
    // 第一次启动：建群聊 + 私聊会话，并把 AgentDoc 改回旧库形态（tools 全量 + tool_search 时代加载的 modelTools.add）
    const storage1 = await openNodeSqliteStorage(dbPath);
    const fish1 = await openFish(bootOptions(storage1, mediaRoot, workspaceRoot));
    let groupConv: Conversation;
    let privateConv: Conversation;
    try {
      groupConv = await fish1.group(GROUP);
      privateConv = await fish1.group(PRIVATE);
      // 旧库残留用注册对象形态写回（configure 的 AgentChange 合同）：tools 全量 + tool_search 时代加载的 modelTools.add
      const legacyLoaded = ["look", "config", "read"].map((name) => ({ name } as ToolRegistration));
      await fish1.harness.commit(async (tx) => {
        await configure(tx, groupConv.id, { tools: null, modelTools: { add: legacyLoaded } });
        await configure(tx, privateConv.id, { tools: null, modelTools: { add: legacyLoaded } });
      }, ctx);
      const legacyGroup = await agentDocOf(fish1, groupConv.id);
      assert.equal(legacyGroup?.tools, undefined, "前置：旧库群聊 tools 为全量");
      assert.deepEqual(legacyGroup?.modelTools, { add: ["look", "config", "read"] }, "前置：旧库残留 modelTools.add");    } finally {
      await fish1.close();
      await storage1.close(ctx);
    }

    // 第二次启动（同一库）：installStartupMigrations 对齐存量会话
    const storage2 = await openNodeSqliteStorage(dbPath);
    const fish2 = await openFish(bootOptions(storage2, mediaRoot, workspaceRoot));
    try {
      const group = await fish2.group(GROUP);
      const priv = await fish2.group(PRIVATE);
      assert.equal(group.id, groupConv.id, "重启后映射回同一个群聊会话");
      assert.equal(priv.id, privateConv.id, "重启后映射回同一个私聊会话");

      const alignedGroup = await agentDocOf(fish2, group.id);
      assert.deepEqual(alignedGroup?.tools, { remove: ["config"] }, "存量群聊重启后自动剔除 config");
      assert.equal(alignedGroup?.modelTools, undefined, "旧库 modelTools.add 残留必须清空");
      assertGroupToolNames(await toolNamesOf(group), "重启对齐后的存量群聊");
      assert.deepEqual(await deferredNamesOf(group), [], "存量群聊 deferred 必须归零");

      const alignedPrivate = await agentDocOf(fish2, priv.id);
      assert.deepEqual(alignedPrivate?.tools, { remove: GROUP_ONLY_TOOL_NAME_LIST }, "存量私聊重启后自动剔除 4 个群聊专属工具");
      assert.equal(alignedPrivate?.modelTools, undefined);
      const privateNames = await toolNamesOf(priv);
      assertPrivateToolNames(privateNames, "重启对齐后的存量私聊");
      assert.ok(!privateNames.includes("read"), "read 已是子代理内核，不得回到主鱼面");
      assert.deepEqual(await deferredNamesOf(priv), []);
    } finally {
      await fish2.close();
      await storage2.close(ctx);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
