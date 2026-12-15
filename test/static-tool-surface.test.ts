
/**
 * 全静态工具面 + 会话级 config 静态隔离（异步子代理 Plan Task 13 / Review Focus #1）：
 *  - 主鱼全部启用工具静态 eager：无 deferred、无 tool_search、无 tool_catalog section；
 *  - 群聊 / 切人格群聊 / worker / 未知键 fail-closed：`AgentDoc.tools` 落盘 `{ remove: [configReg] }`，
 *    会话投影含全部群聊工具且不含 config；
 *  - 私聊 / 私聊 /new：`AgentDoc.tools` 不落字段（全量），投影含 config；
 *  - 旧库重启对齐：存量群聊自动剔除 config、deferred 归零、旧 modelTools.add 残留清空。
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
import { PRIVATE_ONLY_TOOL_NAMES, sessionToolChangeFor } from "../src/tools/catalog.ts";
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

/** 协调器桩：只满足 6 个 dispatch_* 的注册前提，本测试不派单。 */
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
  for (const required of ["say_words", "say_media", "say_meme", "say_voice", "look", "react", "remind", "slang_lookup",
    "dispatch_draw", "dispatch_eh", "dispatch_meme_ingest", "dispatch_research", "dispatch_sandbox", "dispatch_repo", "job_control"]) {
    assert.ok(names.includes(required), `${label}：群聊工具面缺 ${required}`);
  }
  assert.ok(!names.includes("config"), `${label}：群聊工具面不得含 config`);
  assert.ok(!names.includes("tool_search"), `${label}：不得再有 tool_search`);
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

test("sessionToolChangeFor：私聊返回 null，群聊 / worker / 未知键 fail-closed 返回 { remove: [configReg] }", () => {
  const configReg = { name: "config", description: "config", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const sayReg = { name: "say_words", description: "say", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const registered = new Map<string, ToolRegistration>([["config", configReg], ["say_words", sayReg]]);

  assert.deepEqual(PRIVATE_ONLY_TOOL_NAMES, new Set(["config"]));
  assert.equal(sessionToolChangeFor(registered, PRIVATE), null);
  assert.equal(sessionToolChangeFor(registered, `${PRIVATE}#claude`), null, "带人格后缀的私聊键仍按私聊判定");
  assert.equal(sessionToolChangeFor(registered, "wechat:private:wxid_abc"), null, "跨平台私聊键同样判定为私聊");

  for (const key of [GROUP, `${GROUP}#claude`, "worker:research:1", "not-a-chat-key", undefined]) {
    const change = sessionToolChangeFor(registered, key);
    assert.deepEqual(change, { remove: [configReg] }, `键 ${String(key)} 必须 fail-closed 剔除 config`);
    assert.ok(Array.isArray((change as { remove: readonly ToolRegistration[] }).remove), "必须是 { remove: ToolRegistration[] } 形态，绝不传 string[]");
    assert.equal((change as { remove: readonly ToolRegistration[] }).remove[0], configReg, "按注册对象引用剔除，不按名字");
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

test("主人私聊会话：AgentDoc 不落 tools 字段（全量），投影含 config", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      const conv = await fish.group(PRIVATE);
      const doc = await agentDocOf(fish, conv.id);
      assert.equal(doc?.tools, undefined, "私聊不落 tools 字段（null 清除 → 跟随 host 全量）");
      const names = await toolNamesOf(conv);
      assert.ok(names.includes("config"), "主人私聊必须含 config");
      assert.ok(names.includes("say_words"));
      assert.deepEqual(await deferredNamesOf(conv), []);

      // 带人格后缀的私聊会话同样全量
      const personaConv = await fish.group(PRIVATE, undefined, "claude");
      assert.equal((await agentDocOf(fish, personaConv.id))?.tools, undefined);
      assert.ok((await toolNamesOf(personaConv)).includes("config"), "私聊人格会话必须含 config");
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("私聊 /new：重置后工具面仍全量含 config、AgentDoc.tools 不落字段", async () => {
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

      assert.equal((await agentDocOf(fish, conv.id))?.tools, undefined, "/new 后私聊 AgentDoc.tools 必须回到全量（不落字段）");
      assert.ok((await toolNamesOf(conv)).includes("config"), "/new 后私聊工具面必须含 config");
      assert.deepEqual(await deferredNamesOf(conv), []);
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("旧库重启对齐：存量群聊剔除 config、deferred 归零、旧 modelTools.add 残留清空；私聊保持全量", async () => {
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
      assert.equal(alignedPrivate?.tools, undefined, "存量私聊重启后保持全量");
      assert.equal(alignedPrivate?.modelTools, undefined);
      const privateNames = await toolNamesOf(priv);
      assert.ok(privateNames.includes("config"), "存量私聊重启后仍含 config");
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
