
/**
 * 全静态工具面 + 会话级 config / 群聊专属工具双向静态隔离（异步子代理 Plan Task 13 / Review Focus #1；
 * 2026-12-16 工具面瘦身 §2.5）：
 *  - 主鱼全部启用工具静态 eager：无 deferred、无 tool_search、无 tool_catalog section；
 *  - 群聊 / 切人格群聊 / worker / 未知键 fail-closed：`AgentDoc.tools` 落盘 `{ remove: [configReg] }`，
 *    会话投影 = 注册面 16 − config = 15 个；宿主注入 `renderQqScreenshot` 时 `screenshot_messages` 按需注册，
 *    注册面 17、群聊投影 16（2026-12-19 Phase 2 消息截图；2026-12-21 恢复 react；2026-12-22 主鱼瘦身：五件套下沉、新增 dispatch_coding）；
 *  - 私聊 / 私聊 /new：`AgentDoc.tools` 落盘 `{ remove: [...4 个群聊专属] }`，投影 = 16 − 3 = 13 个
 *    （2026-12-17 表情包管理改造 Wave 0：dispatch_meme_ingest 开放给私聊，移出 GROUP_ONLY_TOOL_NAMES）；
 *  - 旧库重启对齐：存量群聊自动剔除 config、存量私聊自动剔除已注册的群聊专属工具、deferred 归零、旧 modelTools.add 残留清空；
 *  - 启动迁移条件化：存量会话与目标全字段一致时跳过 configure，无漂移重启不再写 AgentDoc revision（Review Focus #2）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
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
import { BASE_SANDBOX_TOOL_NAMES } from "../src/tools/sandbox-shared.ts";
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

/** 群聊可见 15 = 注册面 16 − config（默认主鱼 2026-12-22 瘦身：五件套下沉、新增 dispatch_coding），按名排序。 */
const GROUP_TOOL_NAMES = [
  "dispatch_coding", "dispatch_draw", "dispatch_meme_ingest", "dispatch_research", "job_control", "look", "meme", "react", "remind",
  "say_media", "say_meme", "say_voice", "say_words", "video", "watch",
];
/** 注入 renderQqScreenshot 后群聊可见 16 = 15 + screenshot_messages（按需注册的群聊专属直通工具）。 */
const GROUP_TOOL_NAMES_WITH_SCREENSHOT = [...GROUP_TOOL_NAMES, "screenshot_messages"].sort();
/** 主人私聊可见 13 = 注册面 16 − 3 个已注册群聊专属，按名排序（含 dispatch_meme_ingest 与 2026-12-22 新增的 dispatch_coding）。 */
const PRIVATE_TOOL_NAMES = [
  "config", "dispatch_coding", "dispatch_draw", "dispatch_meme_ingest", "job_control", "look", "meme", "react",
  "say_media", "say_meme", "say_voice", "say_words", "video",
];
/** 群聊专属 4 个（集合事实源）：私聊建会话时按已注册对象静态剔除（dispatch_meme_ingest 已于 2026-12-17 Wave 0 移出，私聊可见）。 */
const GROUP_ONLY_TOOL_NAME_LIST = ["dispatch_research", "remind", "screenshot_messages", "watch"];
/** 2026-12-21 整目录删除的历史停用包：任何会话的工具面都不得再出现（react 于同日恢复为共用工具；sandbox_* / dispatch_sandbox / tree 随统一沙盒基座裁撤）。 */
const DELETED_TOOL_NAMES = [
  "ammo_list", "ammo_submit", "bili_video", "dispatch_eh", "dispatch_repo", "dispatch_sandbox", "now", "restart", "tree",
  "sandbox_edit", "sandbox_exec", "sandbox_export", "sandbox_grep", "sandbox_import", "sandbox_read", "sandbox_write",
];
/** 未注入 renderQqScreenshot 时 screenshot_messages 未注册，私聊实际落盘的 remove 只有这 3 个。 */
const PRIVATE_REMOVE_DEFAULT = ["dispatch_research", "remind", "watch"];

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

function bootOptions(storage: FishOptions["storage"], mediaRoot: string, workspaceRoot: string, screenshot = false): FishOptions {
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
    // 消息截图服务（Phase 2）：注入即按需注册 screenshot_messages（群聊专属）；本测试不真渲染
    ...(screenshot
      ? {
          renderQqScreenshot: async () => ({
            absPath: join(mediaRoot, "screenshots", "1700000000000-deadbeef.png"),
            mediaRef: "screenshots/1700000000000-deadbeef.png",
            messageCount: 1,
            truncated: false,
          }),
        }
      : {}),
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
  assert.deepEqual([...names].sort(), GROUP_TOOL_NAMES, `${label}：群聊工具面必须恰好是 15 个（默认主鱼 16 − config）`);
  for (const name of BASE_SANDBOX_TOOL_NAMES) assert.ok(!names.includes(name), `${label}：五件套 ${name} 已下沉为子代理内部包，群聊工具面不得出现`);
  for (const name of ["config", "slang_lookup", "tool_search", ...DELETED_TOOL_NAMES]) {
    assert.ok(!names.includes(name), `${label}：群聊工具面不得含 ${name}`);
  }
}

function assertGroupToolNamesWithScreenshot(names: readonly string[], label: string) {
  assert.deepEqual([...names].sort(), GROUP_TOOL_NAMES_WITH_SCREENSHOT, `${label}：注入截图服务后群聊工具面必须恰好是 16 个（15 + screenshot_messages）`);
  for (const name of ["config", "slang_lookup", "tool_search", ...DELETED_TOOL_NAMES]) {
    assert.ok(!names.includes(name), `${label}：群聊工具面不得含 ${name}`);
  }
}

function assertPrivateToolNames(names: readonly string[], label: string) {
  assert.deepEqual([...names].sort(), PRIVATE_TOOL_NAMES, `${label}：私聊工具面必须恰好是 13 个（默认主鱼 16 − 3 个已注册群聊专属）`);
  for (const name of BASE_SANDBOX_TOOL_NAMES) assert.ok(!names.includes(name), `${label}：五件套 ${name} 已下沉为子代理内部包，私聊工具面不得出现`);
  assert.ok(names.includes("dispatch_coding"), `${label}：dispatch_coding 对私聊同样可见（2026-12-22 主鱼瘦身新增的共用派单入口）`);
  assert.ok(!names.includes("dispatch_sandbox"), `${label}：dispatch_sandbox 已裁撤`);
  assert.ok(names.includes("dispatch_meme_ingest"), `${label}：dispatch_meme_ingest 自 2026-12-17 Wave 0 起对私聊开放`);
  assert.ok(names.includes("react"), `${label}：react 贴表情对私聊开放（2026-12-21 恢复）`);
  for (const name of [...GROUP_ONLY_TOOL_NAME_LIST, "slang_lookup", ...DELETED_TOOL_NAMES]) {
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
    // screenshot_messages 按需注册：未注入 renderQqScreenshot 时不在注册面（注入态由下方专门用例覆盖）
    if (name !== "screenshot_messages") assert.ok(surface.tools.some((tool) => tool.name === name), `群聊专属工具 ${name} 必须仍在注册面`);
  }
  assert.deepEqual(surface.tools.map((tool) => tool.name), [...GROUP_TOOL_NAMES, "config"].sort(), "注册面 16 = 群聊 15 + config");
  // 重新 loadPrompts：上一次 loadToolSurface 已把工具文案就地并入 prompts.messages，复用会报 key 冲突
  const withShot = await loadToolSurface({
    prompts: loadPrompts(PROMPTS),
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    react: () => {},
    master: MASTER,
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: COORDINATOR_STUB,
    renderQqScreenshot: async () => ({ absPath: "", mediaRef: "screenshots/0-00000000.png", messageCount: 1, truncated: false }),
  });
  assert.ok(withShot.tools.some((tool) => tool.name === "screenshot_messages"), "注入 renderQqScreenshot 后 screenshot_messages 必须在注册面");
  for (const tool of withShot.tools) assert.notEqual(tool.deferred, true, `${tool.name} 不得打 deferred: true（含按需注册的 screenshot_messages）`);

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
  assert.equal(GROUP_ONLY_TOOL_NAMES.size, 4, "群聊专属工具恰好 4 个（2026-12-19 Phase 2 新增 screenshot_messages；2026-12-21 裁撤 dispatch_sandbox）");
  assert.equal(GROUP_ONLY_TOOL_NAMES.has("dispatch_meme_ingest"), false, "dispatch_meme_ingest 已移出群聊专属集合（Wave 0）");
  // 私聊里 dispatch_meme_ingest 的注册对象不被剔除
  const memeReg = { name: "dispatch_meme_ingest", description: "meme", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  // 注入截图服务后 screenshot_messages 注册：私聊同样剔除（按注册对象引用、字典序稳定）
  const shotReg = { name: "screenshot_messages", description: "screenshot", parameters: { type: "object", properties: {} } } as unknown as ToolRegistration;
  const withShot = new Map<string, ToolRegistration>([...registered, ["screenshot_messages", shotReg]]);
  const shotChange = sessionToolChangeFor(withShot, PRIVATE);
  assert.deepEqual(shotChange, { remove: [remindReg, shotReg, watchReg] }, "私聊必须同时剔除 screenshot_messages 注册对象");
  const groupChange = sessionToolChangeFor(withShot, GROUP);
  assert.ok(!(groupChange as { remove: readonly ToolRegistration[] }).remove.includes(shotReg), "群聊不剔除群聊专属工具（含 screenshot_messages）");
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

test("主人私聊会话：AgentDoc 落盘 { remove: [4 个群聊专属] }，投影 = 共用 12 + config = 13 个（含 dispatch_meme_ingest 与 dispatch_coding）", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot));
    try {
      const conv = await fish.group(PRIVATE);
      const doc = await agentDocOf(fish, conv.id);
      assert.deepEqual(doc?.tools, { remove: PRIVATE_REMOVE_DEFAULT }, "私聊 AgentDoc.tools 必须落盘 { remove: [...4 个群聊专属] }");
      const names = await toolNamesOf(conv);
      assertPrivateToolNames(names, "主人私聊");
      assert.deepEqual(await deferredNamesOf(conv), []);

      // 带人格后缀的私聊会话同样只留 13 个
      const personaConv = await fish.group(PRIVATE, undefined, "claude");
      assert.deepEqual((await agentDocOf(fish, personaConv.id))?.tools, { remove: PRIVATE_REMOVE_DEFAULT });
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

      assert.deepEqual((await agentDocOf(fish, conv.id))?.tools, { remove: PRIVATE_REMOVE_DEFAULT }, "/new 后私聊 AgentDoc.tools 必须回到私聊口径");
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
      assert.deepEqual(alignedPrivate?.tools, { remove: PRIVATE_REMOVE_DEFAULT }, "存量私聊重启后自动剔除 4 个群聊专属工具");
      assert.equal(alignedPrivate?.modelTools, undefined);
      const privateNames = await toolNamesOf(priv);
      assertPrivateToolNames(privateNames, "重启对齐后的存量私聊");
      assert.ok(privateNames.includes("dispatch_coding"), "dispatch_coding 对私聊同样可见（五件套已下沉为子代理内部包，2026-12-22 主鱼瘦身）");
      assert.deepEqual(await deferredNamesOf(priv), []);
    } finally {
      await fish2.close();
      await storage2.close(ctx);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 同一 SQLite 库上启动一次鱼（openFish 即跑 installStartupMigrations），用完关闭；返回 fish 供用例建会话 / 读文档。
 * AgentDoc 的 checkpointWhen 恒真：每次 create / 变更都落一行 base revision，故 revision 行数即 AgentDoc 写入次数。
 */
async function bootOnDb(dbPath: string, mediaRoot: string, workspaceRoot: string, use?: (fish: Fish) => Promise<void>): Promise<void> {
  const storage = await openNodeSqliteStorage(dbPath);
  const fish = await openFish(bootOptions(storage, mediaRoot, workspaceRoot));
  try {
    await use?.(fish);
  } finally {
    await fish.close();
    await storage.close(ctx);
  }
}

/** var/fish.db 中全部 pi.agent 文档的 revision 行数（只读打开，绝不写库；`documents.kind` 列存的是 JSON 编码的字符串）。 */
function agentDocRevisions(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM document_revisions r JOIN documents d ON d.id = r.document_id WHERE d.kind = ?")
      .get(JSON.stringify("pi.agent")) as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

test("启动迁移幂等：无漂移重启不写 AgentDoc revision，只有漂移会话才被重写", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  const dbPath = join(dir, "fish.db");
  try {
    // 第一次启动：建群聊 + 私聊会话（建会话即落盘目标形态）
    await bootOnDb(dbPath, mediaRoot, workspaceRoot, async (fish) => {
      await fish.group(GROUP);
      await fish.group(PRIVATE);
    });
    const created = agentDocRevisions(dbPath);

    // 第二次启动：存量会话与目标全字段一致 → 跳过 configure，revision 数不变
    await bootOnDb(dbPath, mediaRoot, workspaceRoot);
    const afterAlignedRestart = agentDocRevisions(dbPath);
    assert.equal(afterAlignedRestart, created, "无漂移重启不得重复写入 AgentDoc revision");

    // 注入旧库漂移（tools 全量 + tool_search 时代的 modelTools.add）：必须真的落 revision，否则下方的计数断言没有分辨力
    await bootOnDb(dbPath, mediaRoot, workspaceRoot, async (fish) => {
      const group = await fish.group(GROUP);
      await fish.harness.commit(async (tx) => {
        await configure(tx, group.id, { tools: null, modelTools: { add: [{ name: "look" } as ToolRegistration] } });
      }, ctx);
    });
    const afterDrift = agentDocRevisions(dbPath);
    assert.ok(afterDrift > afterAlignedRestart, "前置：注入漂移必须落 revision");

    // 第三次启动：漂移会话被重写 → revision 增加；文档回到目标形态
    await bootOnDb(dbPath, mediaRoot, workspaceRoot);
    const afterRealigned = agentDocRevisions(dbPath);
    assert.ok(afterRealigned > afterDrift, "漂移会话必须被 configure 重写");
    await bootOnDb(dbPath, mediaRoot, workspaceRoot, async (fish) => {
      const group = await fish.group(GROUP);
      const doc = await agentDocOf(fish, group.id);
      assert.deepEqual(doc?.tools, { remove: ["config"] }, "漂移会话重启后回到 { remove: [\"config\"] }");
      assert.equal(doc?.modelTools, undefined, "modelTools.add 残留被清空");
    });
    // 第四次启动（上面校验文档的那次）：对齐后再重启 revision 数不变
    assert.equal(agentDocRevisions(dbPath), afterRealigned, "对齐后的再次重启不得再写 AgentDoc revision");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("注入 renderQqScreenshot：群聊可见 15（含 screenshot_messages，静态 eager）、私聊落盘 { remove: [5 个群聊专属] } 仍 11 个；Root Host 16 个", async () => {
  const { dir, mediaRoot, workspaceRoot } = dirs();
  try {
    const fish = await openFish(bootOptions(new MemoryStorage(), mediaRoot, workspaceRoot, true));
    try {
      const group = await fish.group(GROUP);
      assert.deepEqual((await agentDocOf(fish, group.id))?.tools, { remove: ["config"] });
      const names = await toolNamesOf(group);
      assertGroupToolNamesWithScreenshot(names, "注入截图服务的群聊");
      assert.deepEqual(await deferredNamesOf(group), []);

      const priv = await fish.group(PRIVATE);
      assert.deepEqual((await agentDocOf(fish, priv.id))?.tools, { remove: GROUP_ONLY_TOOL_NAME_LIST }, "私聊必须剔除全部 5 个群聊专属（含 screenshot_messages）");
      assertPrivateToolNames(await toolNamesOf(priv), "注入截图服务的主人私聊");
      assert.deepEqual(await deferredNamesOf(priv), []);

      const root = await fish.harness.root(ctx);
      const rootNames = (await root.agent(ctx)).tools.map((tool) => tool.name).sort();
      assert.deepEqual(rootNames, [...GROUP_TOOL_NAMES_WITH_SCREENSHOT, "config"].sort(), "Root Host 不经会话隔离：17 个全量");
    } finally {
      await fish.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
