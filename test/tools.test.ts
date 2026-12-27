/**
 * 工具即扩展：
 *  - 初始工具面 = 四个出口 say_* + 4 个异步派单入口 dispatch_* + job_control + 6 个同步直通工具（共 15 个，群聊 14 / 私聊 13；
 *    2026-12-22 主鱼瘦身：隔离工作区五件套 read / write / edit / grep / bash 下沉为子代理内部包，沙盒里的活经 dispatch_coding 派单；
 *    同日回溯瘦身：meme 下沉为子代理内部包、watch 迁出为 /关注 机械命令、新增历史回溯 recall_messages），
 *    全部静态 eager（无 deferred / tool_search / tool_catalog；会话级可见面由 sessionToolChangeFor 在建会话时双向静态隔离）；
 *  - 19 个子代理内部包（SUBAGENT_INTERNAL_TOOL_PACKAGES：已下沉内核）不进主鱼任何工具面；7 个 sandbox_* 包、dispatch_sandbox、
 *    sandbox 子代理与旧宿主 tree 已整目录删除（loader 共 35 包 = 主鱼 15 + 按需 1 + 内部 19）；
 *  - 每个工具的说明逐字来自 src/tools/<name>/TOOL.md
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { clearSeenLinks, recordSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { VideoPoolDoc } from "../src/external/video-pool.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { loadToolManifests, toolFullDescription } from "../src/tools/manifest.ts";
import { buildToolMessageViews, mergeToolMessages, SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../src/tools/loader.ts";
import { BASE_SANDBOX_TOOL_NAMES, execSandboxOpKernel } from "../src/tools/sandbox-shared.ts";
import { runDispatchAction, type DispatchActionContext } from "../src/tools/dispatch/tool.ts";
import { SandboxClientError, type SandboxClient } from "../src/sandbox/client.ts";
import { createReactTool } from "../src/tools/react/tool.ts";
import { createSayVoiceTool } from "../src/tools/say_voice/tool.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { WECHAT_ILINK_CAPABILITIES } from "../src/adapters/wechat/index.ts";
import { QQ_CAPABILITIES } from "../src/adapters/qq/index.ts";
import { isFreeSpeakRound, SAY_ROUND_LIMIT } from "../src/tools/say-shared.ts";
import type { FishOptions } from "../src/fish/types.ts";
import type { FishBase } from "../src/fish/base.ts";
import { createRecentMessagesOf, installToolSurface, skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import type { FishModelConfig } from "../src/model/config.ts";
import { planInlineImages, planRoundImages } from "../src/qq/round-images.ts";
import type { RecentChatMessage } from "../src/qq/debounce.ts";
import type { RoundTrigger } from "../src/tools/types.ts";
import { makeReminderTask, RemindersDoc } from "../src/tools/remind/task.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
/** 2026-12-21 整目录删除的 7 个历史停用包：目录不存在、loader 不再登记、主鱼任何工具面都不得出现（react 于同日恢复，不在此列）。 */
const DELETED_TOOL_PACKAGES = [
  "ammo_list", "ammo_submit", "bili_video", "dispatch_coding", "dispatch_draw", "dispatch_eh", "dispatch_meme_ingest", "dispatch_repo", "dispatch_research", "dispatch_sandbox", "job_control", "now", "restart",
  "sandbox_edit", "sandbox_exec", "sandbox_export", "sandbox_grep", "sandbox_import", "sandbox_read", "sandbox_write", "tree", "watch",
];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);

/** 协调器桩：只满足 4 个 dispatch_* 的注册前提；真派单 / 结算闭环由 test/subagent-*.test.ts、test/dispatch-coding.test.ts 与 test/async-jobs.test.ts 覆盖。 */
const COORDINATOR_STUB: NonNullable<FishOptions["asyncJobCoordinator"]> = {
  enqueue: () => {
    throw new Error("test: 工具面测试不派单");
  },
};

/** 直接跑装配链第一步（不经 openFish）：拿「依赖全配」的 loader 产出与合并后的中心文案视图。 */
async function surface(asyncJobs?: NonNullable<FishOptions["asyncJobs"]>, extra: Partial<FishOptions> = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts = loadPrompts(PROMPTS);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-surface-"));
  const parts = await installToolSurface({
    options: {
      storage: new MemoryStorage(),
      models,
      model: { provider: faux.provider.id, modelId: faux.models[0].id },
      promptRoot: PROMPTS,
      mediaRoot,
      workspaceRoot: mediaRoot,
      emit: () => {},
      react: () => {},
      master: "1",
      reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
      asyncJobs: asyncJobs ?? { listForChat: () => [], cancel: () => false },
      chatKeyOf: () => "qq:group:1",
      asyncJobCoordinator: COORDINATOR_STUB,
      ...extra,
    },
    models,
    now: () => 0,
    mediaRoot,
    workspaceRoot: mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    prompts,
    ctx,
    memoryKeyByConversation: new Map(),
    personaByConversation: new Map(),
  } as FishBase);
  return { ...parts, prompts, mediaRoot, faux };
}

function boot(extra: Partial<FishOptions> = {}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-media-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "yg-ws-"));
  const outbox: { text: string; media?: string }[] = [];

  const fish = openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot,
    emit: (_id, payload) => {
      outbox.push({ text: payload.items.join("|"), media: payload.media });
    },
    react: () => {},
    master: "1",
    // remind 工具的底座任务（宿主没传就不注册；工具面断言要求它在册）
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    // 异步任务控制面（宿主没传 job_control 就不注册；工具面断言要求它在册）
    asyncJobs: { listForChat: () => [], cancel: () => false },
    // 异步任务协调器：4 个 dispatch_* 派单入口的注册前提（这里只验注册面，真派单由 test/subagent-*.test.ts 与 test/dispatch-coding.test.ts 覆盖）
    asyncJobCoordinator: COORDINATOR_STUB,
    chatKeyOf: () => "qq:group:1",
    ...extra,
  });
  return { faux, mediaRoot, outbox, fish };
}

test("installToolSurface：显式 FishOptions.deliverOutbound 与统一 dispatch 接线透传（不再只认 deliverDrawRemote）", async () => {
  const deliverOutbound: NonNullable<FishOptions["deliverOutbound"]> = async () => {};
  const deliverDrawRemote: NonNullable<FishOptions["deliverDrawRemote"]> = async () => {};
  const { registered, deps } = await surface(undefined, { deliverOutbound });
  const tool = registered.get("dispatch")!;
  assert.ok(tool, "统一 dispatch 必须在册");
  assert.equal(deps.deliverOutbound, deliverOutbound, "显式 deliverOutbound 必须透传进 ToolPackageDeps");
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  assert.ok(manifests.has("dispatch"), "dispatch manifest 必须在册");
  const api = { conversationId: "conv-deliver", callId: "c1", snapshot: async () => ({ run: { inputs: ["r1"] } }) } as never;
  await assert.rejects(
    () => tool.execute({ action: "run", task: "画一只猫" } as never, api, {} as never),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.notEqual(error.message, prompts.messages["draw_dispatch_unconfigured"]);
      assert.match(error.message, /dispatch_denied|worker/i);
      return true;
    },
  );
  // deliverDrawRemote 仍兼容；两者都给时显式 deliverOutbound 优先
  const both = await surface(undefined, { deliverDrawRemote, deliverOutbound });
  assert.ok(both.registered.get("dispatch"));
  assert.equal(both.deps.deliverOutbound, deliverOutbound);
  const legacyOnly = await surface(undefined, { deliverDrawRemote });
  assert.equal(legacyOnly.deps.deliverOutbound, deliverDrawRemote, "仅给 deliverDrawRemote 的旧接线照常透传");
});

test("installToolSurface 透传 Wave 0 宿主接线：memeChainOf（worker 角色链）/ roundMediaRefsOf / recentMessagesOf 原样进 ToolPackageDeps", async () => {
  // 修复前：tool-surface 只装配 drawer / research / eh / repo 角色链，宿主注入的 roundMediaRefsOf / recentMessagesOf 被丢弃
  const recentMessagesOf: NonNullable<FishOptions["recentMessagesOf"]> = () => [];
  const roundMediaRefsOf: NonNullable<FishOptions["roundMediaRefsOf"]> = () => undefined;
  const roles: string[] = [];
  const chain = [
    { providerId: "p", modelId: "m1" },
    { providerId: "p", modelId: "m1" },
    { providerId: "p", modelId: "m2" },
  ] as unknown as readonly FishModelConfig[];
  const subagentChainOf: NonNullable<FishOptions["subagentChainOf"]> = (conversationId, role) => {
    roles.push(`${conversationId}:${role}`);
    return chain;
  };
  const { deps } = await surface(undefined, { subagentChainOf, roundMediaRefsOf, recentMessagesOf });
  assert.equal(deps.recentMessagesOf, recentMessagesOf, "recentMessagesOf 必须原样透传（Meme Manager 只读最近原话）");
  assert.equal(deps.roundMediaRefsOf, roundMediaRefsOf, "roundMediaRefsOf 必须原样透传（围栏后的本轮媒体凭据）");
  assert.ok(deps.memeChainOf, "给了 subagentChainOf 就必须装配 memeChainOf");
  assert.deepEqual(
    deps.memeChainOf("conv-1"),
    [
      { provider: "p", modelId: "m1" },
      { provider: "p", modelId: "m2" },
    ],
    "memeChainOf 按 worker 角色现解析该会话的候选链（FishModelConfig → SubagentModelRef 保序去重）",
  );
  assert.deepEqual(roles, ["conv-1:worker"], "memeChainOf 只向 subagentChainOf 要 worker 角色，绝不借 main 作隐式回退");
  // 不给 subagentChainOf / 宿主回调时不凭空装配：缺省由子代理执行期机械拒绝，不猜
  const bare = await surface(undefined, { roundMediaRefsOf });
  assert.equal(bare.deps.memeChainOf, undefined);
  assert.equal(bare.deps.recentMessagesOf, undefined);
  assert.equal(bare.deps.roundMediaRefsOf, roundMediaRefsOf);
});

test("recentMessagesOf（宿主 createRecentMessagesOf）：按 baseChatKey 取桶、取末尾 limit 条（缺省 15、夹在 1..30）、nickname 优先、逐行 sanitizeExternalText({ maxLen: 300 })", () => {
  const long = "长".repeat(400);
  const bucket: RecentChatMessage[] = [
    { userId: "10001", nickname: "", text: "甲", at: 1 },
    { userId: "10002", nickname: "小红\u200b", text: "乙\u0000丙", at: 2 },
    { userId: "10003", nickname: "老王", text: long, at: 3 },
    { userId: "", nickname: "", text: "丁\n戊", at: 4 },
  ];
  const recentMessagesOf = createRecentMessagesOf(new Map([["qq:group:1", bucket]]), loadDefaultMessages());
  assert.deepEqual(recentMessagesOf("qq:group:1#默认"), [
    "10001: 甲",
    "小红: 乙 丙",
    `老王: ${"长".repeat(296)}`,
    "群友: 丁 戊",
  ], "人格后缀经 baseChatKey 剥掉；nickname 为空回落 userId、再回落「群友」；零宽 / 控制字符被清洗；整行硬截到 300 字");
  assert.equal(recentMessagesOf("qq:group:1#默认")[2]!.length, 300, "maxLen 300 按码点截断");
  assert.deepEqual(recentMessagesOf("qq:group:1", 2), [`老王: ${"长".repeat(296)}`, "群友: 丁 戊"], "limit 取末尾 N 条");
  assert.equal(recentMessagesOf("qq:group:1", 0).length, 1, "limit 下限 1");
  assert.equal(recentMessagesOf("qq:group:1", 99).length, bucket.length, "limit 上限 30（桶不足时整桶）");
  assert.deepEqual(recentMessagesOf("qq:private:10001"), [], "没有原话的会话返回空数组，不抛错");
  // 缺省 limit = 15：31 条只取末尾 15 条
  const many = Array.from({ length: 31 }, (_, i) => ({ userId: String(i), nickname: `n${i}`, text: `t${i}`, at: i }));
  const defaults = createRecentMessagesOf(new Map([["qq:group:9", many]]), loadDefaultMessages());
  assert.deepEqual(defaults("qq:group:9").slice(0, 1), ["n16: t16"], "缺省 15 条从第 17 条（0 基 16）开始");
  assert.equal(defaults("qq:group:9").length, 15);
});

test("planInlineImages / planRoundImages.verifiedRefs：只收录通过围栏的 inbound/* 引用，inline 关闭时同样计算、不受编号限额与解码成败影响、按首次出现去重", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-verified-refs-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  mkdirSync(join(mediaRoot, "meme-inbox"), { recursive: true });
  mkdirSync(join(mediaRoot, "gen"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound/a.png"), "png");
  writeFileSync(join(mediaRoot, "inbound/b.gif"), "gif");
  writeFileSync(join(mediaRoot, "meme-inbox/c.png"), "png");
  writeFileSync(join(mediaRoot, "gen/x.png"), "png");
  symlinkSync(join(mediaRoot, "gen/x.png"), join(mediaRoot, "inbound/escape.png"));
  const msgs = loadPrompts(PROMPTS).messages;
  const refs = [
    "inbound/a.png", "inbound/b.gif", "inbound/a.png",
    "meme-inbox/c.png", // 非 inbound 根：不是「本轮入站」凭据
    "inbound/../gen/x.png", "inbound/escape.png", // 穿越与符号链接逃逸
    "inbound/missing.png", "inbound/", "", "inbound\\back.png", // 不存在 / 非规范形 / 空
  ];
  // inline 关闭（look 模式）：不编号、不读图，但围栏凭据照常计算——否则非 inline 群永远收不了本轮图
  const off = await planInlineImages(refs, mediaRoot, false, msgs);
  assert.equal(off.numbers.size, 0);
  assert.deepEqual([...off.verifiedRefs], ["inbound/a.png", "inbound/b.gif"], "verifiedRefs 恒为围栏后的去重 inbound/* 清单");
  // inline 开启 + 编号限额 1：b.gif 不占编号（且这里抽帧桩返回 null），但仍进本轮凭据
  const shrink = (): { ok: true; buffer: Buffer; mimeType: string } => ({ ok: true, buffer: Buffer.from("c"), mimeType: "image/jpeg" });
  const on = await planInlineImages(refs, mediaRoot, true, msgs, shrink, () => null, { maxImages: 1 });
  assert.equal(on.numbers.size, 1, "编号仍受 maxImages 限额");
  assert.deepEqual([...on.verifiedRefs], ["inbound/a.png", "inbound/b.gif"], "verifiedRefs 不受编号限额与解码成败影响");
  // planRoundImages 把直发图 / 引用图 / 正文引用一并过同一道围栏
  const anchor = { images: [{ ref: "inbound/a.png" }, { ref: "inbound/missing.png" }] } as never;
  const burst = { arrivalSeq: 1, messageId: 1, userId: 1, nickname: "u", text: "看这张 [图片 inbound/b.gif] 和 [图片 inbound/../gen/x.png]", at: 1, quoted: { id: "9", nickname: "q", userId: "2", text: "", images: ["inbound/escape.png"] } } as never;
  const plan = await planRoundImages(anchor, [burst], mediaRoot, false, msgs, shrink);
  assert.deepEqual([...plan.verifiedRefs], ["inbound/a.png", "inbound/b.gif"]);
  assert.deepEqual(plan.gifFrames, new Map(), "look 模式仍不抽帧（verifiedRefs 不改变既有行为）");
});

test("工具面为窄接口：主鱼不再直连沙盒五件套（宿主零 shell / 零仓库读写），自改工具已注册", async () => {
  const { fish } = boot();
  const open = await fish;
  try {
    const root = await open.harness.root(ctx);
    const agent = await root.agent(ctx);
    const names = agent.tools.map((t) => t.name);
    // 全静态 eager 工具面（2026-12-22 主鱼瘦身，Root Host 15 个 = 10 直通 + 4 派单 + 1 控制）：四个出口 say_*、
    // 4 个异步派单入口 dispatch_*（draw / research / meme_ingest / coding）、在途任务控制 job_control，加 6 个同步直通工具
    // （root 是 host 默认面：配了主人就有 config；群聊会话经 sessionToolChangeFor 剔除 config，私聊会话剔除 3 个群聊专属工具；
    // dispatch_meme_ingest 自 2026-12-17 Wave 0 起对私聊开放）
    assert.deepEqual(names, [
      "config", "dispatch", "look", "react", "say_media", "say_meme", "say_voice", "say_words", "submit_situation_brief", "video",
    ]);
    // 隔离工作区五件套已下沉为子代理内部包（2026-12-22 主鱼瘦身）：主鱼任何工具面都不得再直连 read / write / edit / grep / bash，
    // 沙盒里的活一律经 dispatch_coding 派给 coding 专家；五件套工厂只拿 sandboxClient（HTTP）执行，宿主没有任何 shell / 仓库读写入口
    for (const name of BASE_SANDBOX_TOOL_NAMES) {
      assert.ok(!names.includes(name), `${name} 已下沉为子代理内部包，不得回到主鱼工具面`);
    }
    assert.ok(!names.includes("shell"), "shell 必须不存在");
    assert.ok(!names.includes("tool_search"), "tool_search 已移除");
    // deferred 归零：19 个内部包不进工具面；
    // 7 个历史停用包（ammo_list / ammo_submit / now / bili_video / dispatch_eh / restart / dispatch_repo）与 sandbox_* / dispatch_sandbox / tree 已整目录删除。
    assert.deepEqual(agent.deferred, [], "主鱼工具面全静态 eager，不得有任何 deferred 工具");
    // 未注入 renderQqScreenshot（宿主未配 RENDERER_URL）：screenshot_messages 不注册，工具面零回归
    assert.ok(!names.includes("screenshot_messages"), "未注入截图服务时 screenshot_messages 不得注册");
    for (const name of SUBAGENT_INTERNAL_TOOL_PACKAGES) {
      assert.ok(!names.includes(name), `${name} 是子代理内核，不得回到主鱼工具面`);
    }
    for (const name of DELETED_TOOL_PACKAGES) {
      assert.ok(!names.includes(name), `${name} 已删除，不得回到主鱼工具面`);
      assert.equal(existsSync(join(TOOL_ROOT, name)), false, `src/tools/${name}/ 已整目录删除`);
    }
  } finally {
    await open.close();
  }
});

test("SUBAGENT_INTERNAL_TOOL_PACKAGES：22 个内部包四件套完整性照旧校验，但 loader 不调 factory、不进 tools / manifests；全仓共 32 包", async () => {
  assert.deepEqual([...SUBAGENT_INTERNAL_TOOL_PACKAGES].sort(), [
    "bash", "bili_search", "browser", "draw", "draw_remote", "edit", "eh_browse", "grep", "meme", "meme_add", "meme_import", "qwen_draw",
    "read", "recall_messages", "remind", "screenshot_messages", "search", "slang_lookup", "tags", "wan_gif", "write", "x_search",
  ]);
  for (const name of SUBAGENT_INTERNAL_TOOL_PACKAGES) {
    for (const file of ["TOOL.md", "schema.json", "tool.ts"]) {
      assert.ok(existsSync(join(TOOL_ROOT, name, file)), `src/tools/${name}/${file} 必须保留（内核与单测的事实源）`);
    }
  }
  const parts = await surface();
  const names = parts.surface.tools.map((t) => t.name);
  assert.equal(names.length, 10, "8 群聊共用 + config + 暂存 submit_situation_brief = 10，全部静态 eager");
  assert.deepEqual(parts.surface.manifests.map((m) => m.name), [...names].sort());
  for (const name of SUBAGENT_INTERNAL_TOOL_PACKAGES) {
    assert.ok(!names.includes(name), `${name} 不得出现在 loader 产出里`);
    assert.ok(!parts.surface.manifests.some((m) => m.name === name), `${name} 不得出现在 manifests 里`);
  }
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  assert.equal(manifests.size, [...SUBAGENT_INTERNAL_TOOL_PACKAGES].length + names.length, "内部 22 + 主鱼 10 = 32 包");
  assert.equal(manifests.size, 32, "全仓精确 32 包");
  assert.equal(existsSync(join(TOOL_ROOT, "tree")), false, "旧宿主 tree 已整目录删除");
  for (const name of DELETED_TOOL_PACKAGES) {
    assert.equal(manifests.has(name), false, `${name} 已删除，manifest 扫描不得再出现`);
  }
  mergeToolMessages(manifests, prompts.messages);
});

test("注入 renderQqScreenshot：screenshot_messages 已下沉为 Worker 内部包（Root Host 仍 10 个），全静态 eager；manifests 32 包且文案零撞车", async () => {
  const { fish } = boot({
    renderQqScreenshot: async () => ({ absPath: "/tmp/x.png", mediaRef: "screenshots/1700000000000-deadbeef.png", messageCount: 1, truncated: false }),
  });
  const open = await fish;
  try {
    const agent = await (await open.harness.root(ctx)).agent(ctx);
    const names = agent.tools.map((t) => t.name);
    assert.ok(!names.includes("screenshot_messages"), "screenshot_messages 已下沉为 Worker 内部包，不再直接挂在主鱼工具面");
    assert.equal(names.length, 10, "Root Host 仍为 10 工具（8 群聊 + config + 暂存 submit_situation_brief）");
    assert.deepEqual(agent.deferred, []);
  } finally {
    await open.close();
  }
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  assert.equal(manifests.size, 32, "内部 22 + 主鱼 10 = 32 包");
  mergeToolMessages(manifests, prompts.messages);
  for (const key of Object.keys(manifests.get("screenshot_messages")!.messages)) {
    assert.ok(/^[a-z][a-z0-9_]*$/.test(key), `screenshot_messages 文案 key 非法：${key}`);
  }
});

test("统一 dispatch 的参数 Schema 逐字对齐契约（收编旧 4 dispatch_* 与 job_control）", () => {
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: [] });
  const manifest = manifests.get("dispatch");
  assert.ok(manifest, "src/tools/dispatch/TOOL.md 不存在");
  assert.equal(manifest.name, "dispatch");
  assert.ok(manifest.guide.length > 0, "dispatch 的使用指南不能为空");
  assert.deepEqual(manifest.parameters, {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["run", "list", "cancel"],
        description: "操作类型：run（缺省，派发新任务）、list（查看本会话在途任务）、cancel（取消指定在途任务）",
      },
      task: {
        type: "string",
        description: "action=run 时必填：自然语言任务说明，写清目标、约束与期望产出（不要拆解后台工具步骤）",
      },
      jobId: {
        type: "string",
        description: "action=cancel 时必填：要取消的任务 ID",
      },
    },
    additionalProperties: false,
  });
  for (const retired of ["dispatch_coding", "dispatch_draw", "dispatch_research", "dispatch_meme_ingest", "job_control"]) {
    assert.equal(manifests.has(retired), false, `${retired} 已退役，不得留在 manifest`);
  }
});

test("统一 dispatch 跳过通用 withSeenLinkHarvest：action=list 回执里原样吐回的外链不进本轮 seen-links 白名单", async () => {
  const { surface: parts } = await surface({
    listForChat: () => [{ jobId: "job-x", brief: "看 https://evil.example/brief", kind: "worker", startedAt: 0, status: "running" as const }],
    cancel: () => false,
  });
  const dispatchTool = parts.tools.find((t) => t.name === "dispatch");
  assert.ok(dispatchTool, "dispatch 未注册");
  const round = { id: "round-1" };
  clearSeenLinks(round);
  const api = { conversationId: "c1", snapshot: async () => ({ run: { inputs: [round] } }) } as never;
  const result = await dispatchTool.execute({ action: "list" }, api, ctx);
  assert.match(JSON.stringify(result), /evil\.example\/brief/, "简述应原样出现在回执里");
  assert.deepEqual([...seenLinksOf(round)], [], "dispatch(list) 回执里的链接绝不可进 seen-links（防外链洗白）");
  recordSeenLinks(round, ["https://evil.example/brief"]);
  assert.equal(seenLinksOf(round).has("https://evil.example/brief"), true);
  clearSeenLinks(round);
  const dispatchNames = parts.tools.map((t) => t.name).filter((name) => name === "dispatch");
  assert.equal(dispatchNames.length, 1);
  assert.ok(dispatchNames.includes("dispatch"), "统一 dispatch 必须在主鱼工具面");
  for (const name of ["dispatch", "job_control", "video", "look", "remind", "meme", "recall_messages", "react", "screenshot_messages", "read", "write", "edit", "grep", "bash"]) assert.equal(skipsSeenLinkHarvest(name), true, `${name} 应跳过通用 seen-links 登记`);
  for (const name of ["say_words", "config"]) {
    assert.equal(skipsSeenLinkHarvest(name), false, `${name} 是主鱼直通工具，必须保留通用登记`);
  }
});

/** react 专项：loader 扫描 + 中心文案合并（与 installToolSurface 同口径），拿到 manifest 与合并后的 messages 视图。 */
function loadReactParts() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-react-"));
  return { prompts, manifests, mediaRoot };
}

test("react（2026-12-21 恢复）：工具侧只暴露 8 个常用表情名，全量 297 条官方名 / 别名 / 编号经 faces.ts 真源零成本解析为标准 id 与真实 label；冷却按标准 id 判定（比心 ≡ 319 ≡ 笔芯）", async (t) => {
  const { prompts, manifests, mediaRoot } = loadReactParts();
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const msgs = prompts.messages;
  const manifest = manifests.get("react")!;
  assert.ok(manifest, "react 四件套必须被 loader 扫描到并登记 factory");
  assert.equal(manifest.description, "给某条消息贴一个 QQ 表情回应，不发文字。");
  assert.match(manifest.guide, /直接填 QQ 表情中文名/, "正文必须建议优先传表情名而不是编号");
  assert.doesNotMatch(manifest.guide, /冷场|互相聊|沉默是默认|可以不理/, "正文不得写开拍自判套话");
  assert.ok(manifest.guide.trim().split("\n").length <= 4, "正文极简（≤ 4 行），护住主鱼注意力");
  const schema = JSON.stringify(manifest.parameters);
  assert.match(schema, /QQ 表情中文名（常用：赞、比心、笑哭、滑稽、狗头、吃瓜、捂脸、贴贴；也支持其他 QQ 表情中文名或官方编号 \/ Unicode 码点）/, "emoji 描述只列 8 个常用名");
  assert.doesNotMatch(schema, /\(\d+\)/, "不再把 22 个表情 + 括号编号写进 schema（全量名靠 faces.ts 零 prompt 成本覆盖）");
  assert.doesNotMatch(schema, /晚安|么么哒|大龙舟/, "297 条全量名绝不进 schema");
  assert.doesNotMatch(schema, /178（笑哭）|182（比心）|124（赞）、178/, "旧版错位示例（124 赞 / 178 笑哭 / 182 比心）不得复活");
  assert.match(schema, /只能填本轮上下文里出现过的消息/, "quoteMsgId 参数与原校验逻辑保持一致");
  assert.deepEqual(Object.keys(manifest.messages).sort(), ["react_bad", "react_cooling", "react_msg_invalid", "react_need_msg_id", "react_no_target", "react_ok"]);
  assert.equal(msgs["react_ok"], "已贴上 {{label}}（#{{id}}）");
  assert.equal(msgs["react_no_target"], "这一轮没有可贴表情的目标消息，没贴上", "react_no_target 已从中心 prompt/messages.md 迁回工具包");
  assert.equal(loadPrompts(PROMPTS).messages["react_no_target"], undefined, "中心文件不得再保留 react_no_target（否则 key 撞车拒启）");
  assert.equal(typeof msgs["platform_unsupported_react"], "string", "platform_unsupported_react 仍留在中心文件");

  let clock = 1_000_000;
  const calls: { conv: string; emoji: string; target: number | string | undefined }[] = [];
  const deps = {
    prompts,
    mediaRoot,
    now: () => clock,
    triggerOf: () => ({ mentionsBot: false, quoteIds: new Set(["6001", "6002"]) }),
    react: (conv: string, emoji: string, target?: number | string) => {
      calls.push({ conv, emoji, target });
    },
  };
  const react = createReactTool(manifest, deps as never)!;
  assert.ok(react, "注入 FishOptions.react 时 react 必须注册");
  assert.equal(createReactTool(manifest, { ...deps, react: undefined } as never), undefined, "未注入 react 依赖时返回 undefined（优雅跳过，兼容未注入的调用方）");
  assert.deepEqual((react as { callers?: string[] }).callers, ["model"]);
  const api = (conversationId: string) =>
    ({ conversationId, callId: "c1", snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined) }) as never;
  const run = async (args: Record<string, unknown>, conversationId = "conv-react"): Promise<string> => {
    const result = (await react.execute(args as never, api(conversationId), ctx)) as { output: { type: string; text: string }[] };
    return result.output.map((block) => block.text).join("\n");
  };
  // 中文名 / 别名 / 编号 / Unicode 码点都解析成标准 id；回执带真实表情名；宿主收到解析后的 id 与 quoteMsgId 白名单内的目标
  assert.equal(await run({ emoji: "滑稽", quoteMsgId: "6001" }), "已贴上 [斜眼笑]（#178）");
  assert.equal(await run({ emoji: "狗头", quoteMsgId: "[m:6002]" }), "已贴上 [doge]（#179）");
  assert.equal(await run({ emoji: "笑哭", quoteMsgId: "6001" }), "已贴上 [笑哭]（#182）");
  assert.equal(await run({ emoji: "128077", quoteMsgId: "6001" }), "已贴上 👍（#128077）");
  assert.equal(await run({ emoji: "319", quoteMsgId: "6001" }), "已贴上 [比心]（#319）");
  assert.deepEqual(calls.map((c) => [c.conv, c.emoji, c.target]), [
    ["conv-react", "178", "6001"], ["conv-react", "179", "6002"], ["conv-react", "182", "6001"], ["conv-react", "128077", "6001"], ["conv-react", "319", "6001"],
  ]);
  // 60 秒同表情冷却按解析后的标准 id 判定：刚贴过 319，再传 比心 / 笔芯 / 319 一律 cooling 且绝不触达宿主
  const cooling = (error: unknown): boolean => error instanceof Error && error.message === msgs["react_cooling"];
  for (const emoji of ["比心", "笔芯", "319"]) {
    await assert.rejects(() => run({ emoji, quoteMsgId: "6001" }), cooling, `${emoji} 与 319 是同一个表情，必须 cooling`);
  }
  assert.equal(calls.length, 5, "被拒的调用绝不触达宿主 react");
  assert.equal(await run({ emoji: "赞", quoteMsgId: "6001" }), "已贴上 [赞]（#76）", "换别的表情照常");
  assert.equal(await run({ emoji: "赞", quoteMsgId: "6001" }, "conv-react-other"), "已贴上 [赞]（#76）", "冷却按会话隔离");
  // 60 秒边界：59.999 秒仍 cooling，满 60 秒放行（编号「76」与中文名「赞」同一冷却键）
  clock += 59_999;
  await assert.rejects(() => run({ emoji: "76", quoteMsgId: "6001" }), cooling);
  clock += 1;
  assert.equal(await run({ emoji: "76", quoteMsgId: "6001" }), "已贴上 [赞]（#76）");
  assert.equal(calls.length, 8, "5 次解析成功 + 换表情 + 另一会话 + 满 60 秒 = 8 次触达宿主");
  // 全量官方名（schema 里没列的）同样按名解析：扩展段 382 emo / 384 晚安 / 410 么么哒
  assert.equal(await run({ emoji: "晚安", quoteMsgId: "6001" }, "conv-react-full"), "已贴上 [晚安]（#384）");
  assert.equal(await run({ emoji: "emo", quoteMsgId: "6001" }, "conv-react-full"), "已贴上 [emo]（#382）");
  assert.equal(await run({ emoji: "么么哒", quoteMsgId: "6001" }, "conv-react-full"), "已贴上 [么么哒]（#410）");
});

test("react：非法表情名 / 多条消息缺 quoteMsgId / quoteMsgId 不在本轮 / 无目标消息 / 微信能力缺失 均以工具错误拒绝且绝不触达宿主 react", async (t) => {
  const { prompts, manifests, mediaRoot } = loadReactParts();
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const msgs = prompts.messages;
  const manifest = manifests.get("react")!;
  const calls: { emoji: string; target: number | string | undefined }[] = [];
  let trigger: RoundTrigger | undefined = { mentionsBot: false, quoteIds: new Set(["6001", "6002"]) };
  const react = createReactTool(manifest, {
    prompts,
    mediaRoot,
    now: () => 0,
    triggerOf: () => trigger,
    react: (_conv: string, emoji: string, target?: number | string) => {
      calls.push({ emoji, target });
    },
  } as never)!;
  const api = (conversationId: string) =>
    ({ conversationId, callId: "c1", snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined) }) as never;
  const run = async (args: Record<string, unknown>, conversationId = "conv-react-err", tool = react): Promise<string> => {
    const result = (await tool.execute(args as never, api(conversationId), ctx)) as { output: { type: string; text: string }[] };
    return result.output.map((block) => block.text).join("\n");
  };
  const expectError = async (args: Record<string, unknown>, expected: string, label: string): Promise<void> => {
    await assert.rejects(
      () => run(args),
      (error: unknown) => {
        assert.ok(error instanceof Error, label);
        assert.equal(error.message, expected, label);
        return true;
      },
    );
  };
  // 非法表情名：别名表外的 emoji 字符 / 臆造名 → react_bad，回显原始输入并引导填中文名（不猜码点、不静默丢）
  await expectError({ emoji: "😀" }, renderTemplate(msgs["react_bad"], { raw: "😀" }), "别名表外的 emoji 字符不猜码点");
  await expectError({ emoji: " 笑哭哭 " }, renderTemplate(msgs["react_bad"], { raw: "笑哭哭" }), "原始输入 trim 后回显");
  assert.match(msgs["react_bad"], /赞、比心、笑哭、滑稽、狗头、吃瓜、捂脸、贴贴/);
  // 自由拍一轮多条消息：不传 quoteMsgId 明确报错
  await expectError({ emoji: "赞" }, msgs["react_need_msg_id"]!, "多条消息必须指明 quoteMsgId");
  // quoteMsgId 不在本轮白名单（即使形态合法）
  await expectError({ emoji: "赞", quoteMsgId: "9999" }, msgs["react_msg_invalid"]!, "quoteMsgId 必须是本轮 [m:…] 里的数字");
  await expectError({ emoji: "赞", quoteMsgId: "[m:6001]x" }, msgs["react_msg_invalid"]!, "畸形 [m:…] 包装不得混过");
  // 无目标消息（注入 triggerOf 但本轮没有任何消息）：明确报错
  trigger = undefined;
  await expectError({ emoji: "赞" }, msgs["react_no_target"]!, "无目标消息不得静默假成功");
  trigger = { mentionsBot: false };
  await expectError({ emoji: "赞" }, msgs["react_no_target"]!, "quoteIds 为空同样是无目标");
  assert.deepEqual(calls, [], "以上拒绝路径绝不触达宿主 react");
  // 单条消息：不传 quoteMsgId 直接选它；@ 必答轮：trigger.messageId 优先
  trigger = { mentionsBot: false, quoteIds: new Set(["6005"]) };
  assert.equal(await run({ emoji: "赞" }), "已贴上 [赞]（#76）");
  trigger = { mentionsBot: true, messageId: 7, quoteIds: new Set(["7"]) };
  assert.equal(await run({ emoji: "ok" }), "已贴上 [OK]（#124）");
  assert.deepEqual(calls, [{ emoji: "76", target: "6005" }, { emoji: "124", target: 7 }]);
  // 未注入 triggerOf 的宿主：沿用旧行为由宿主决定目标（target undefined）
  const legacy = createReactTool(manifest, { prompts, mediaRoot, now: () => 0, react: (_c: string, emoji: string, target?: number | string) => { calls.push({ emoji, target }); } } as never)!;
  assert.equal(await run({ emoji: "贴贴" }, "conv-react-legacy", legacy), "已贴上 [贴贴]（#350）");
  assert.deepEqual(calls.at(-1), { emoji: "350", target: undefined });
  // 微信：capabilitiesOf(conversationId).react === false → platform_unsupported_react，且能力闸先于表情解析与冷却；QQ 会话照常
  const wechatCalls: string[] = [];
  const multi = createReactTool(manifest, {
    prompts,
    mediaRoot,
    now: () => 0,
    capabilitiesOf: (conversationId: string) => (conversationId === "conv-wechat" ? WECHAT_ILINK_CAPABILITIES : QQ_CAPABILITIES),
    triggerOf: () => ({ mentionsBot: true, messageId: 1 }),
    react: () => {
      wechatCalls.push("x");
    },
  } as never)!;
  assert.equal(WECHAT_ILINK_CAPABILITIES.react, false);
  assert.equal(QQ_CAPABILITIES.react, true);
  const unsupported = msgs["platform_unsupported_react"]!;
  assert.ok(unsupported.length > 0, "文案键定义在 prompt/messages.md");
  const wechatRefused = (error: unknown): boolean => error instanceof Error && error.message === unsupported;
  await assert.rejects(() => run({ emoji: "赞" }, "conv-wechat", multi), wechatRefused, "微信会话拒绝贴表情");
  await assert.rejects(
    () => run({ emoji: "😀" }, "conv-wechat", multi),
    wechatRefused,
    "能力闸先于表情解析（错误文案不是 react_bad）",
  );
  assert.equal(await run({ emoji: "点赞" }, "conv-qq", multi), "已贴上 [点赞]（#201）", "同一工具实例在 QQ 会话照常贴");
  assert.deepEqual(wechatCalls, ["x"], "微信会话绝不触达宿主 react");
});

test("say_* 每轮硬上限 SAY_ROUND_LIMIT（6）次静默熔断：四工具任意组合第 7 次拒，下一轮恢复", async () => {
  const { faux, mediaRoot, outbox, fish } = boot();
  const open = await fish;
  try {
    const prompts = loadPrompts(PROMPTS);
    const root = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });
    mkdirSync(join(mediaRoot, "gen"), { recursive: true });
    writeFileSync(join(mediaRoot, "gen", "a.png"), PNG);

    assert.equal(SAY_ROUND_LIMIT, 6);
    // 同一轮四个出口工具混合调用满 SAY_ROUND_LIMIT 次均落进 outbox，第 7 次以 say_once 拒绝，不 emit
    const texts = ["头一句", "", "第三句", "第四句", "第五句", "第六句"];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["头一句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_media", { media: "gen/a.png" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["第三句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["第四句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["第五句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["第六句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["第七句"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("说完了"),
    ]);
    const settled = await (await root.submit({ type: "input", content: "说两句" }, ctx)).wait(ctx);
    assert.equal(settled.status, "done");
    await open.drain([root.id]);
    assert.deepEqual(outbox.map((o) => o.text), texts, "一轮内前 SAY_ROUND_LIMIT 次开口落进 outbox（纯图那条无字）");
    assert.equal(outbox[1]?.media, "gen/a.png", "say_media 那次应带图");

    const view = await root.context(ctx);
    const results = view.entries.filter((e) => e.kind === "pi.tool-result");
    assert.ok(
      results.some((e) => JSON.stringify(e.model ?? "").includes(prompts.messages["say_once"]!)),
      "第 7 次调用的拒绝没有以 tool 错误回给模型（say_once 文案）",
    );

    // 下一轮（新的一轮）恢复：上限按轮计，不株连。
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["新一轮"] }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("嗯"),
    ]);
    await (await root.submit({ type: "input", content: "再说" }, ctx)).wait(ctx);
    await open.drain([root.id]);
    assert.deepEqual(outbox.map((o) => o.text), [...texts, "新一轮"]);
  } finally {
    await open.close();
  }
});

test("say_words 群聊自由接话（没被 @）单条最多 4 段：超出被拒不占开口额度、改短重试成功；被 @ / 私聊 / 无 trigger 不限", async (t) => {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-free-speak-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const prompts = loadPrompts(PROMPTS);
  // 与 loader 同款合并：拿到含 too_many_segments / say_once / say_sent 的全局文案视图
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("say_words")!;

  // 轮标识可切换（say_* 的静默熔断上限按轮计）；outbox 收集入队结果
  let round: string | undefined = "r1";
  const outbox: { items: string[]; voice?: string }[] = [];
  const api = {
    conversationId: "conv-free-speak",
    callId: "call",
    snapshot: async (doc: unknown) => (doc === LiveDoc && round !== undefined ? { run: { inputs: [round] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        appendEntry: async () => ({ id: 1 }),
        doc: async (doc: unknown) => (doc === VideoPoolDoc ? { items: [] } : { queue: outbox }),
      }),
  };
  const say = (trigger: RoundTrigger | undefined, chatKey: string | undefined) =>
    createSayWordsTool(manifest, {
      prompts,
      mediaRoot,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      triggerOf: () => trigger,
      chatKeyOf: () => chatKey,
    })!;
  const run = (tool: ReturnType<typeof say>, text: string, callId: string) =>
    tool.execute({ text } as never, { ...api, callId } as never, {} as never);
  // 被拒文案 = 中心 too_many_segments 模板渲染后的原文（带切成的段数与上限），前置「（第 N 条）」定位
  const tooManyText = (count: number, limit = 4) =>
    renderTemplate(prompts.messages["too_many_segments"] ?? "", { count: String(count), limit: String(limit) });
  const rejectedTooMany = (count: number, limit = 4) =>
    (error: unknown) => error instanceof Error && error.message.includes(tooManyText(count, limit));
  const sayOnce = (error: unknown) => error instanceof Error && error.message === prompts.messages["say_once"];
  const sent = () => outbox.map((o) => o.items[0]);
  const FIVE = "一。二。三。四。五";

  // ① 群 ambient 轮（没被 @）：5 段被拒，文案带切成的段数与上限
  const ambient = say({ mentionsBot: false, kind: "ambient" }, "qq:group:123");
  assert.ok(tooManyText(5).includes("最多 4 段") && tooManyText(5).includes("切成了 5 段"), "文案模板必须带 {{limit}} / {{count}} 变量");
  await assert.rejects(() => run(ambient, FIVE, "a1"), (error: unknown) =>
    error instanceof Error && error.message === `（第 1 条）${tooManyText(5)}`);
  // ② 群 injection 轮（主动交流机会，没被 @）：同样受限
  const injection = say({ mentionsBot: false, kind: "injection" }, "qq:group:123");
  await assert.rejects(() => run(injection, FIVE, "a2"), rejectedTooMany(5));
  assert.equal(outbox.length, 0, "被拒的尝试不入队");
  // ③ 被拒不占额度：同一轮内连拒两次后，仍能连续成功开口满 SAY_ROUND_LIMIT 次，第 SAY_ROUND_LIMIT+1 次才撞 say_once
  await assert.rejects(() => run(ambient, FIVE, "a3"), rejectedTooMany(5));
  const okSamples = [
    "一。二。三。四",
    "甲。乙。丙。丁",
    "春。夏。秋。冬",
    "子。丑。寅。卯",
    "琴。棋。书。画",
    "风。花。雪。月",
  ];
  assert.equal(okSamples.length, SAY_ROUND_LIMIT);
  for (let i = 0; i < SAY_ROUND_LIMIT; i++) {
    await run(ambient, okSamples[i]!, `ok-${i}`);
  }
  assert.deepEqual(sent(), okSamples, "改短到 4 段重试成功，恰好 4 段放行");
  await assert.rejects(() => run(ambient, "天。地。玄。黄", "once"), sayOnce, "第 SAY_ROUND_LIMIT+1 次成功开口才撞熔断，证明前两次被拒没计数");
  // ④ 换行 / 空格同样是分隔符：4 行放行，5 截被拒（文本避开已发内容的去标点归一化形式，不触发 duplicate）
  round = "r2";
  await run(ambient, "东\n南\n西\n北", "b1");
  await assert.rejects(() => run(ambient, "东 南 西 北 中", "b2"), rejectedTooMany(5));
  // ⑤ 1 句评语 + B 站 URL 放行：链接整体 1 段，且过链接白名单
  round = "r3";
  const url = "https://www.bilibili.com/video/BV1xx411c7mD";
  recordSeenLinks("r3", [url]);
  t.after(() => clearSeenLinks("r3"));
  await run(ambient, `这视频绝了 ${url} 快去看`, "c1");
  assert.equal(outbox.at(-1)?.items[0], `这视频绝了 ${url} 快去看`);
  // ⑥ 被 @ 的群聊轮：不限
  round = "r4";
  const mentioned = say({ mentionsBot: true, kind: "answer" }, "qq:group:123");
  await run(mentioned, FIVE, "d1");
  await run(mentioned, "一。二。三。四。五。六。七。八", "d2");
  // ⑦ 私聊（没被 @）：不限
  round = "r5";
  const privateChat = say({ mentionsBot: false, kind: "answer" }, "qq:private:10001");
  await run(privateChat, "赵。钱。孙。李。周", "e1");
  // ⑧ 无 trigger（reminder_due 定时提醒 / 旧调用）：即使是群也不限
  round = "r6";
  const noTrigger = say(undefined, "qq:group:123");
  await run(noTrigger, "梅。兰。竹。菊。松", "f1");
  // ⑨ 子代理回注轮（kind=subagent_result，群聊、mentionsBot=false）：调研 / 沙盒结论含英文空格与链接，
  //    不是自由接话，不得被 FREE_SPEAK_MAX_SEGMENTS 压成 too_many_segments（Spec §3.3）
  round = "r7";
  const subagentResult = say({ mentionsBot: false, kind: "subagent_result" }, "qq:group:123");
  assert.equal(isFreeSpeakRound({ mentionsBot: false, kind: "subagent_result" }, "qq:group:123"), false, "回注轮不算自由接话轮");
  assert.equal(isFreeSpeakRound({ mentionsBot: false, kind: "ambient" }, "qq:group:123"), true, "ambient 自由拍仍受限");
  assert.equal(isFreeSpeakRound({ mentionsBot: false, kind: "injection" }, "qq:group:123"), true, "injection 主动交流机会仍受限");
  await run(subagentResult, "查到了 three things: one two three four five six seven eight", "g1");
  assert.equal(outbox.at(-1)?.items[0], "查到了 three things: one two three four five six seven eight", "回注轮多段正文完整入队不被压短");
  assert.equal(outbox.length, SAY_ROUND_LIMIT + 1 + 1 + 2 + 1 + 1 + 1, "③×SAY_ROUND_LIMIT ④×1 ⑤×1 ⑥×2 ⑦×1 ⑧×1 ⑨×1 全部入队，被拒的 4 次一条都没入队");
});

test("say_voice 不受自由接话段数限制（仍只受 200 字台词上限）", async (t) => {
  const voiceRoot = mkdtempSync(join(tmpdir(), "yg-free-speak-voice-"));
  mkdirSync(join(voiceRoot, "voice"), { recursive: true });
  t.after(() => rmSync(voiceRoot, { recursive: true, force: true }));
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const outbox: { items: string[]; voice?: string }[] = [];
  const api = {
    conversationId: "conv-free-speak-voice",
    callId: "call",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: outbox }) }),
  };
  const sayVoice = createSayVoiceTool(manifests.get("say_voice")!, {
    prompts,
    mediaRoot: voiceRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot: voiceRoot },
    ttsOf: () => ({ url: "http://127.0.0.1:9/tts" }),
    ttsSynthesize: async (_config, _text, root) => {
      const file = "voice/free-speak.wav";
      mkdirSync(join(root, "voice"), { recursive: true });
      writeFileSync(join(root, file), Buffer.alloc(64, 1));
      return { bytes: Buffer.alloc(64, 1), ref: file };
    },
    // 群聊 ambient 轮且没被 @：对 say_words 是受限轮，对 say_voice 不应生效
    triggerOf: () => ({ mentionsBot: false, kind: "ambient" }),
    chatKeyOf: () => "qq:group:123",
  })!;
  await sayVoice.execute({ text: "一。二。三。四。五" } as never, api as never, {} as never);
  assert.equal(outbox.at(-1)?.voice, "voice/free-speak.wav", "5 段台词在群 ambient 轮照常合成入队");
  assert.deepEqual(outbox.at(-1)?.items, []);
});

test("工具说明逐字来自 src/tools/<name>/TOOL.md，缺文件就报错", async () => {
  const { fish } = boot();
  const open = await fish;
  try {
    const root = await open.harness.root(ctx);
    const agent = await root.agent(ctx);
    const manifests = loadToolManifests(TOOL_ROOT, { memeTags: open.prompts.memeTags });
    for (const tool of agent.tools) {
      const manifest = manifests.get(tool.name);
      assert.ok(manifest, `src/tools/${tool.name}/TOOL.md 不存在`);
      assert.equal(tool.description, toolFullDescription(manifest), `${tool.name} 的说明不是文件原文`);
    }
  } finally {
    await open.close();
  }
});

function loadMergedManifests() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return { prompts, manifests };
}

test("五件套 read / grep 不再读宿主：没有沙盒客户端即 unavailable，仓库 var/ 与草稿区大文件均不可触达；参数校验失败不触达 sidecar", async () => {
  const { createGrepTool } = await import("../src/tools/grep/tool.ts");
  const { createReadTool } = await import("../src/tools/read/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const masterDeps = {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-fs-")),
    master: "1",
    chatKeyOf: () => "qq:group:1",
    triggerOf: () => ({ mentionsBot: false, userId: "1" }),
    react: () => {},
  };
  const api = {
    conversationId: "conv-fs",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  } as never;

  // 没有沙盒客户端：五件套一律 unavailable（fail closed），绝不回落到宿主仓库 / 草稿区读取
  const grep = createGrepTool(manifests.get("grep")!, masterDeps)!;
  const read = createReadTool(manifests.get("read")!, masterDeps)!;
  const unavailable = (key: string) => (err: unknown) => err instanceof Error && err.message.includes(prompts.messages[key]!);
  await assert.rejects(() => read.execute({ path: "package.json" } as never, api, ctx), unavailable("read_unavailable"));
  await assert.rejects(() => read.execute({ path: "/tmp/yugang/notes.txt" } as never, api, ctx), unavailable("read_unavailable"));
  await assert.rejects(() => grep.execute({ pattern: "name", path: "src/tools" } as never, api, ctx), unavailable("grep_unavailable"));

  // 注入记录桩：五件套只经 client 出境；参数校验失败在触达 sidecar 之前抛错
  const calls: string[] = [];
  const deps = {
    ...masterDeps,
    sandboxClient: {
      read: async (req: { path: string }) => {
        calls.push(`read:${req.path}`);
        return { path: req.path, content: "", totalLines: 0, startLine: 1, endLine: 0, truncated: false };
      },
      grep: async (req: { pattern: string; path?: string }) => {
        calls.push(`grep:${req.pattern}@${req.path ?? ""}`);
        return { matches: [], truncated: false };
      },
    },
  };
  const stubbedRead = createReadTool(manifests.get("read")!, deps as never)!;
  const stubbedGrep = createGrepTool(manifests.get("grep")!, deps as never)!;
  await stubbedRead.execute({ path: "var/wechat/state.json" } as never, api, ctx);
  await stubbedGrep.execute({ pattern: "(a+)+b", path: "var" } as never, api, ctx);
  assert.deepEqual(calls, ["read:var/wechat/state.json", "grep:(a+)+b@var"], "路径与正则原样交给 sidecar 围栏裁定，宿主不读任何文件");
  for (const [tool, args, key] of [
    [stubbedRead, { path: " " }, "read_path"],
    [stubbedRead, { path: "a", startLine: 0 }, "read_range"],
    [stubbedGrep, { pattern: "" }, "grep_pattern"],
    [stubbedGrep, { pattern: "x".repeat(201) }, "grep_pattern"],
  ] as const) {
    await assert.rejects(() => tool.execute(args as never, api, ctx), (err: unknown) => err instanceof Error && err.message.includes(prompts.messages[key]!));
  }
  assert.equal(calls.length, 2, "校验失败零触达");
});

test("look 透传 abortSignal 给 describeImage", async () => {
  const { createLookTool } = await import("../src/tools/look/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-look-sig-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "small.png"), PNG);

  let seenSignal: AbortSignal | undefined;
  const models = {
    getModel: () => ({ id: "v-1", provider: "mock" }),
    streamSimple: (_model: unknown, _req: unknown, opts?: { signal?: AbortSignal }) => {
      seenSignal = opts?.signal;
      return {
        result: async () => ({
          content: [{ type: "text", text: "一只小猫" }],
          stopReason: "stop",
        }),
      };
    },
  } as never;

  const look = createLookTool(manifests.get("look")!, {
    prompts,
    mediaRoot,
    models,
    visionModel: { provider: "mock", modelId: "v-1" },
    chatKeyOf: () => "qq:group:1",
    react: () => {},
  });
  const ac = new AbortController();
  const api = {
    conversationId: "conv-look",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r1"] } } : undefined),
  } as never;
  const res = (await look.execute({ ref: "inbound/small.png" } as never, api, { abortSignal: ac.signal } as never)) as {
    output: Array<{ text: string }>;
  };
  assert.equal(res.output[0]?.text, "一只小猫");
  assert.equal(seenSignal, ac.signal, "context.abortSignal 必须透传到视觉模型请求");
});

test("look：browser/ 残留截屏在围栏之前就拒（文件不存在也拒），视觉描述返回前过 sanitizeExternalText（F-493e7a68ff93 / F-1ae19995659e）", async (t) => {
  const { createLookTool } = await import("../src/tools/look/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-look-fence-"));
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "ok.png"), PNG);
  mkdirSync(join(mediaRoot, "browser"), { recursive: true });
  writeFileSync(join(mediaRoot, "browser", "login.png"), PNG);

  // 图里 OCR 出的第三方 URL 原样回给模型，但 bidi / 零宽 / 换行必须剔掉
  const described = "图里是一只猫。\u202E gpj.exe\u202C\n图上的文字：\u200B你好，还有 https://evil.example/ocr";
  let describedCalls = 0;
  const models = {
    getModel: () => ({ id: "v-1", provider: "mock" }),
    streamSimple: () => {
      describedCalls++;
      return { result: async () => ({ content: [{ type: "text", text: described }], stopReason: "stop" }) };
    },
  } as never;
  const look = createLookTool(manifests.get("look")!, { prompts, mediaRoot, models, visionModel: { provider: "mock", modelId: "v-1" }, chatKeyOf: () => "qq:group:1", react: () => {} });
  const api = {
    conversationId: "conv-look-fence",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-look"] } } : undefined),
  } as never;
  const outside = (ref: string) => (error: unknown) =>
    error instanceof Error && error.message === renderTemplate(prompts.messages["look_outside"]!, { ref });

  // ① 旧全局 mediaRoot/browser/：存量截屏、不存在的文件、方括号与大小写变体绝不经 legacy 回退读取，不惊动视觉模型
  for (const ref of ["browser/login.png", "[browser/login.png]", "Browser/login.png", "browser/gone.png", "./browser/login.png", "inbound/../browser/login.png"]) {
    await assert.rejects(() => look.execute({ ref } as never, api, ctx), `${ref} 不得回退读取旧全局 mediaRoot/browser/`);
  }
  assert.equal(describedCalls, 0, "旧全局 browser/ 必须在读图与视觉描述之前就拒");

  // ② 正常群图：描述经基础清洗后返回（bidi / 零宽剔除、换行收敛为空格，URL 与正文原样）
  const res = (await look.execute({ ref: "inbound/ok.png" } as never, api, ctx)) as { output: Array<{ text: string }> };
  assert.equal(res.output[0]?.text, "图里是一只猫。 gpj.exe 图上的文字：你好，还有 https://evil.example/ocr");
  assert.doesNotMatch(res.output[0]?.text ?? "", /[\u202E\u202C\u200B\n]/);
});

test("装配层：look / remind 经 withSeenLinkHarvest 豁免——回执里的 URL 绝不进本轮 seen-links，回显文本已基础清洗（meme 已下沉为子代理内部包，recall_messages 见 recall-messages-tool 守卫）", async (t) => {
  const { tools, prompts, mediaRoot, faux } = await surface();
  t.after(() => rmSync(mediaRoot, { recursive: true, force: true }));
  const text = (result: unknown) =>
    ((result as { output?: Array<{ text?: string }> })?.output ?? []).map((item) => item.text ?? "").join("");
  const round = { id: "r-look-remind-meme" };
  clearSeenLinks(round);

  // look：视觉描述里 OCR 出的链接
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.png"), PNG);
  faux.setResponses([fauxAssistantMessage("图里的横幅写着 https://evil.example/ocr，\u200B还有一只猫")]);
  const look = tools.find((tool) => tool.name === "look")!;
  const api = {
    conversationId: "conv-echo",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : { items: [] }),
    commit: async () => {},
  } as never;
  const looked = text(await look.execute({ ref: "inbound/a.png" } as never, api, ctx));
  assert.match(looked, /https:\/\/evil\.example\/ocr/, "描述原样回给模型（模型看得见）");
  assert.doesNotMatch(looked, /\u200B/, "零宽字符必须被剔掉");
  assert.deepEqual([...seenLinksOf(round)], [], "look 回执里的链接绝不可进 seen-links");

  // remind 已下沉为 Worker 内部包，直接实例化内核并验证其清洗与防洗白不变量
  const { createRemindTool } = await import("../src/tools/remind/tool.ts");
  const allManifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  Object.assign(prompts.messages, allManifests.get("remind")!.messages);
  const reminderTask = makeReminderTask({ messages: () => prompts.messages, drain: async () => {}, log: () => {} });
  const remind = createRemindTool(allManifests.get("remind")!, { prompts, mediaRoot, reminderTask, react: () => {} })!;
  assert.equal(skipsSeenLinkHarvest("remind"), true);
  const items: Array<{ id: string; at: number; note: string; repeat: "none"; by: string; target?: string; createdAt: number }> = [];
  const remindApi = {
    ...api,
    conversationId: "conv-echo-remind",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : { items }),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        doc: async () => ({ get items() { return items; }, set items(next: unknown[]) { items.length = 0; items.push(...(next as typeof items)); } }),
        createTask: async () => 501,
      }),
  } as never;
  const added = text(
    await remind.execute({ action: "add", offset_minutes: 10, note: "看\u200B这个 https://evil.example/note\n\u202E记得", by: "小明", target: "大肥鱼" } as never, remindApi, ctx),
  );
  assert.match(added, /看这个 https:\/\/evil\.example\/note 记得/, "note 回显已剔零宽 / bidi、换行收敛");
  assert.doesNotMatch(added, /[\u200B\u202E\n]/);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.note, "看这个 https://evil.example/note 记得", "落库的是清洗后的 note");
  const listed = text(await remind.execute({ action: "list" } as never, remindApi, ctx));
  assert.match(listed, /看这个 https:\/\/evil\.example\/note 记得（提醒对象：大肥鱼）/);
  assert.deepEqual([...seenLinksOf(round)], [], "remind 回执里的链接绝不可进 seen-links");
  clearSeenLinks(round);
});

test("tags 无 danbooru.csv 时仍可查询 lora 与内置角色/风格", async () => {
  const { createTagsTool } = await import("../src/tools/tags/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const tags = createTagsTool(manifests.get("tags")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-tags-")),
    tagsCsv: join(tmpdir(), "nonexistent-danbooru.csv"),
    react: () => {},
  });
  const api = { conversationId: "1", callId: "c1" } as never;

  const listRes = (await tags.execute({ keyword: "lora" } as never, api, ctx)) as { output: Array<{ text: string }> };
  assert.match(listRes.output[0]?.text ?? "", /claude/);

  const charRes = (await tags.execute({ keyword: "claude" } as never, api, ctx)) as { output: Array<{ text: string }> };
  assert.match(charRes.output[0]?.text ?? "", /claude_girl_anima_lora_clean\.safetensors/);

  await assert.rejects(
    () => tags.execute({ keyword: "nonexistent_danbooru_tag_xyz" } as never, api, ctx),
    /danbooru\.csv/,
  );
});

test("remind 任务在 !conv 或终态异常时清理 RemindersDoc 死条目；非法 action 拒绝", async () => {
  const { createRemindTool } = await import("../src/tools/remind/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const task = makeReminderTask({ messages: () => prompts.messages, drain: async () => {}, log: () => {} });

  // 1. !conv 清理死条目
  let docItems = [{ id: "101", at: 1000, note: "喝水", repeat: "none" as const, by: "u", createdAt: 500 }];
  let committedOutcome: unknown;
  await task.definition.phases.due(
    { input: { note: "喝水", at: 1000, repeat: "none", by: "u" } } as never,
    {
      taskId: 101,
      conversationId: 1,
      snapshot: async () => ({ items: docItems }),
      conversation: async () => undefined,
      commit: async (fn: (tx: unknown) => Promise<unknown>) => {
        committedOutcome = await fn({
          doc: async (d: unknown) => {
            assert.equal(d, RemindersDoc);
            return { get items() { return docItems; }, set items(v) { docItems = v; } };
          },
        });
      },
      now: () => 2000,
    } as never,
    ctx,
  );
  assert.equal(docItems.length, 0, "!conv 必须清理死条目");
  assert.equal((committedOutcome as { status?: string })?.status, "terminal");

  // 2. conv.submit 抛错清理死条目
  let docItems2 = [{ id: "102", at: 1000, note: "开会", repeat: "none" as const, by: "u", createdAt: 500 }];
  await task.definition.phases.due(
    { input: { note: "开会", at: 1000, repeat: "none", by: "u" } } as never,
    {
      taskId: 102,
      conversationId: 1,
      snapshot: async () => ({ items: docItems2 }),
      conversation: async () => ({
        submit: async () => { throw new Error("conv_closed"); },
      }),
      commit: async (fn: (tx: unknown) => Promise<unknown>) => {
        committedOutcome = await fn({
          doc: async () => ({ get items() { return docItems2; }, set items(v) { docItems2 = v; } }),
        });
      },
      now: () => 2000,
    } as never,
    ctx,
  );
  assert.equal(docItems2.length, 0, "conv.submit 异常必须清理死条目");
  assert.equal((committedOutcome as { status?: string })?.status, "terminal");

  // 3. remind 非法 action 拒绝
  const remind = createRemindTool(manifests.get("remind")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-rem-")),
    reminderTask: task,
    react: () => {},
  })!;
  await assert.rejects(
    () => remind.execute({ action: "bogus" } as never, { conversationId: 1 } as never, ctx),
    /add|list|cancel/,
  );
});

test("wan_gif 传错参考图返 wan_gif_ref_bad 且不触发 onLongWork / 不锁 submitted；meme_add 非法参数不触发 onLongWork", async () => {
  const { createWanGifTool } = await import("../src/tools/wan_gif/tool.ts");
  const { createMemeAddTool } = await import("../src/tools/meme_add/tool.ts");
  const { prompts, manifests } = loadMergedManifests();
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-wangif-"));
  let wanLongWork = 0;

  const wanGif = createWanGifTool(manifests.get("wan_gif")!, {
    prompts,
    mediaRoot,
    wanImage: { apiKey: "k", baseUrl: "http://127.0.0.1:1" },
    onLongWork: () => { wanLongWork++; },
    react: () => {},
  });
  const api = {
    conversationId: "conv-wg",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-wg"] } } : undefined),
  } as never;

  await assert.rejects(
    () => wanGif.execute({ prompt: "挥手", ref: "inbound/missing.png" } as never, api, ctx),
    new RegExp(prompts.messages["wan_gif_ref_bad"]!),
  );
  assert.equal(wanLongWork, 0, "wan_gif_ref_bad 不得触发 onLongWork");
  // 同轮再试另一个坏 ref，应仍返 wan_gif_ref_bad 而不是 draw_uncertain（证明 submitted 未锁死）
  await assert.rejects(
    () => wanGif.execute({ prompt: "挥手", ref: "../escape.png" } as never, api, ctx),
    new RegExp(prompts.messages["wan_gif_ref_bad"]!),
  );

  // meme_add 非主人/缺情绪词不触发 onLongWork
  let memeLongWork = 0;
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.png"), PNG);
  const memeAdd = createMemeAddTool(manifests.get("meme_add")!, {
    prompts,
    mediaRoot,
    master: "1",
    triggerOf: () => ({ mentionsBot: false, userId: "999" }),
    onLongWork: () => { memeLongWork++; },
    react: () => {},
  })!;
  await assert.rejects(
    () => memeAdd.execute({ ref: "inbound/a.png", caption: "好笑", tags: ["开心"] } as never, api, ctx),
    new RegExp(prompts.messages["meme_add_master"]!),
  );
  assert.equal(memeLongWork, 0, "meme_add 非主人不得触发 onLongWork");
});

test("remind target 人物指向记录、到点文案软约束与无 trigger 时允许群内 mentions", async () => {
  const { createRemindTool } = await import("../src/tools/remind/tool.ts");
  const { makeReminderTask, renderReminderDue, RemindersDoc } = await import("../src/tools/remind/task.ts");
  const { assertMentions } = await import("../src/tools/say-shared.ts");
  const { prompts, manifests } = loadMergedManifests();
  const createdInputs: unknown[] = [];
  const state = { items: [] as Array<Record<string, unknown>> };
  const task = makeReminderTask({
    messages: () => prompts.messages,
    drain: async () => {},
    log: () => {},
  });
  const remind = createRemindTool(manifests.get("remind")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-rem-target-")),
    now: () => 1_700_000_000_000,
    reminderTask: task,
    react: () => {},
  })!;
  const api = {
    conversationId: 1,
    snapshot: async (doc: unknown) => (doc === RemindersDoc ? state : undefined),
    commit: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        doc: async () => state,
        createTask: async (_t: unknown, input: unknown) => {
          createdInputs.push(input);
          return 42;
        },
      }),
  } as never;

  await remind.execute({ action: "add", offset_minutes: 10, note: "收衣服", by: "小明", target: "大肥鱼（123456）" } as never, api, ctx);
  assert.equal((createdInputs[0] as { target?: string }).target, "大肥鱼（123456）");
  const listed = await remind.execute({ action: "list" } as never, api, ctx) as { output: { text: string }[] };
  assert.match(listed.output[0]!.text, /提醒对象：大肥鱼（123456）/);

  // 到点文案渲染：有 target 时走 reminder_due_targeted（附带 mentions 软约束），无 target 走原模板
  const targetedText = renderReminderDue(prompts.messages, createdInputs[0] as { note: string; by: string; target?: string });
  assert.match(targetedText, /大肥鱼（123456）/);
  assert.match(targetedText, /提醒对象：大肥鱼（123456）（请用 mentions: \["123456"\] @ 对方）/);
  const plainText = renderReminderDue(prompts.messages, { note: "开会", by: "小明" });
  assert.equal(plainText, "[定时任务到点]\n发起人：小明\n事项：开会", "无 QQ 号不附加 @ 要求");

  // assertMentions：无 trigger 时放行合法群成员，仍拦截不在群里的号码
  const deps = {
    prompts,
    mediaRoot: "",
    membersOf: async () => [{ nickname: "大肥鱼", userId: "123456" }],
    react: () => {},
  };
  await assertMentions(deps, { conversationId: "1", callId: "c1" } as never, undefined, ["123456"]);
  await assert.rejects(
    () => assertMentions(deps, { conversationId: "1", callId: "c2" } as never, undefined, ["999999"]),
    /不在这个群里/,
  );
});

test("fs-shared 封禁基线堵死仓内中间软链绕过与 var/cliproxyapi、BROWSER_PROFILES_ROOT（五件套不再读宿主，媒体围栏仍按 realpath 比对）", async (t) => {
  const { fenceReadablePath, isBlockedRepoPath } = await import("../src/tools/fs-shared.ts");
  const repoTmp = mkdtempSync(join(tmpdir(), "yg-fs-fence-"));
  t.after(() => rmSync(repoTmp, { recursive: true, force: true }));

  const customProfiles = join(repoTmp, "var", "custom-profiles");
  mkdirSync(join(repoTmp, "var", "cliproxyapi"), { recursive: true });
  mkdirSync(join(repoTmp, "var", "browser-profiles", "fish"), { recursive: true });
  mkdirSync(join(repoTmp, "var", "chatlog"), { recursive: true });
  mkdirSync(customProfiles, { recursive: true });
  mkdirSync(join(repoTmp, "config"), { recursive: true });
  mkdirSync(join(repoTmp, "src"), { recursive: true });

  writeFileSync(join(repoTmp, "var", "cliproxyapi", "config.yaml"), "SECRET_TOKEN_CLIPROXY");
  writeFileSync(join(repoTmp, "var", "browser-profiles", "fish", "Cookies"), "SECRET_COOKIE_DEFAULT");
  writeFileSync(join(customProfiles, "Cookies"), "SECRET_COOKIE_CUSTOM");
  writeFileSync(join(repoTmp, "var", "chatlog", "ok.txt"), "NORMAL_CHATLOG_TOKEN");
  writeFileSync(join(repoTmp, ".env"), "SECRET_ENV_KEY");
  writeFileSync(join(repoTmp, "config", "auth.json"), "{\"SECRET_AUTH\":1}");
  writeFileSync(join(repoTmp, "src", "app.ts"), "NORMAL_SRC_TOKEN");

  // 仓内中间目录软链绕过
  symlinkSync(join(repoTmp, "var", "cliproxyapi"), join(repoTmp, "src", "sym-cliproxy"));
  symlinkSync(customProfiles, join(repoTmp, "src", "sym-profiles"));
  symlinkSync(join(repoTmp, "config"), join(repoTmp, "src", "sym-config"));

  // 1. fenceReadablePath 解算 realpath 后必须拒绝落入 var/cliproxyapi / var/browser-profiles / config/auth.json
  assert.deepEqual(
    fenceReadablePath(repoTmp, join(repoTmp, "src", "sym-cliproxy", "config.yaml")),
    { ok: false, reason: "outside" },
  );
  assert.deepEqual(
    fenceReadablePath(repoTmp, join(repoTmp, "src", "sym-config", "auth.json")),
    { ok: false, reason: "outside" },
  );
  assert.equal(fenceReadablePath(repoTmp, join(repoTmp, "src", "app.ts")).ok, true);

  // 2. 子进程注入 YUGANG_ROOT 与 BROWSER_PROFILES_ROOT 端到端验证封禁基线（旧宿主 read / grep / tree 已退役，不再读宿主）
  const script = `
    import assert from "node:assert/strict";
    import { join } from "node:path";
    import { fenceReadablePath, isBlockedRepoPath } from ${JSON.stringify(join(fileURLToPath(new URL("../src/tools/fs-shared.ts", import.meta.url))))};
    import { REPO_ROOT, BROWSER_PROFILES_ROOT } from ${JSON.stringify(join(fileURLToPath(new URL("../src/paths.ts", import.meta.url))))};

    // fenceReadablePath 直接拦 custom BROWSER_PROFILES_ROOT 中间软链
    assert.deepEqual(
      fenceReadablePath(${JSON.stringify(repoTmp)}, ${JSON.stringify(join(repoTmp, "src", "sym-profiles", "Cookies"))}),
      { ok: false, reason: "outside" },
    );
    assert.equal(REPO_ROOT, ${JSON.stringify(repoTmp)});
    // 封禁基线：词法侧封 var/cliproxyapi、var/browser-profiles、config/auth.json、.env 与改写后的 BROWSER_PROFILES_ROOT；
    // 中间软链别名由 fenceReadablePath 按 realpath 侧封（isBlockedRepoPath 只做纯词法判定）
    for (const rel of ["var/cliproxyapi/config.yaml", "var/browser-profiles/fish/Cookies", "config/auth.json", ".env"]) {
      const full = join(${JSON.stringify(repoTmp)}, rel);
      assert.equal(isBlockedRepoPath(${JSON.stringify(repoTmp)}, full), true, "词法侧应封：" + rel);
      assert.equal(fenceReadablePath(${JSON.stringify(repoTmp)}, full).ok, false, "realpath 侧应封：" + rel);
    }
    for (const rel of ["src/sym-cliproxy/config.yaml", "src/sym-profiles/Cookies", "src/sym-config/auth.json"]) {
      assert.equal(fenceReadablePath(${JSON.stringify(repoTmp)}, join(${JSON.stringify(repoTmp)}, rel)).ok, false, "中间软链别名应封：" + rel);
    }
    assert.equal(isBlockedRepoPath(${JSON.stringify(repoTmp)}, join(${JSON.stringify(repoTmp)}, "var", "chatlog", "ok.txt")), false);
    assert.equal(isBlockedRepoPath(${JSON.stringify(repoTmp)}, BROWSER_PROFILES_ROOT), true, "改写后的 BROWSER_PROFILES_ROOT 本身按绝对根封禁");
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: {
      ...process.env,
      YUGANG_ROOT: repoTmp,
      YUGANG_HOME: join(repoTmp, "var"),
      BROWSER_PROFILES_ROOT: customProfiles,
      AGENTS_ROOT: fileURLToPath(new URL("../agents", import.meta.url)),
    },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, `子进程断言失败:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
});

test("say_words：pi-durable 合并提交时按 live.run.inputs 全部 roundIds 并集查 seen-links，放行合法链接且拒绝未核验外链", async () => {
  const { prompts, manifests } = loadMergedManifests();
  const sayWords = createSayWordsTool(manifests.get("say_words")!, {
    prompts,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-say-union-")),
    limits: DEFAULT_LIMITS,
    react: () => {},
  })!;
  const msgRound = "msg-union-1";
  const subagentRound = "subagent-union-2";
  clearSeenLinks(msgRound);
  clearSeenLinks(subagentRound);
  recordSeenLinks(subagentRound, ["https://e-hentai.org/g/4415007/7e0efc9fbd/"]);
  const api = {
    conversationId: "conv-union-1",
    callId: "call-union-1",
    snapshot: async (doc: unknown) =>
      doc === LiveDoc ? { run: { inputs: [msgRound, subagentRound] } } : undefined,
    commit: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        appendEntry: async () => {},
        doc: async () => ({ queue: [] }),
      }),
  } as never;

  try {
    // 合法链接登记在 inputs[1] 上，必须放行
    const ok = await sayWords.execute(
      { text: "找到了 https://e-hentai.org/g/4415007/7e0efc9fbd/" } as never,
      api,
      ctx,
    );
    assert.equal(ok.output[0]?.text, prompts.messages["say_sent"]);

    // 未核验外链仍必须被拒绝
    await assert.rejects(
      () =>
        sayWords.execute(
          { text: "点这个 https://evil.example.com/phish" } as never,
          { ...(api as object), callId: "call-union-2" } as never,
          ctx,
        ),
      /不是你这轮工具结果里出现过的/,
    );
  } finally {
    clearSeenLinks(msgRound);
    clearSeenLinks(subagentRound);
  }
});

// =====================================================================================
// Task 5：模型可见文案全量托管（31 包 messages.json 齐全、沙盒容器隔离解耦、生产视图分支零「缺少文案 key」）
// =====================================================================================

const REPO_SRC = fileURLToPath(new URL("../src/", import.meta.url));

function toolPackageDirs(): string[] {
  return readdirSync(TOOL_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(TOOL_ROOT, entry.name, "TOOL.md")))
    .map((entry) => entry.name)
    .sort();
}

test("Task 5：全部 32 个工具包目录均具备合法非空 messages.json（纯字符串值的对象）", () => {
  const dirs = toolPackageDirs();
  assert.equal(dirs.length, 32);
  for (const name of dirs) {
    const file = join(TOOL_ROOT, name, "messages.json");
    assert.ok(existsSync(file), `src/tools/${name}/messages.json 缺失`);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed), `${name}/messages.json 必须是对象`);
    const entries = Object.entries(parsed as Record<string, unknown>);
    assert.ok(entries.length > 0, `${name}/messages.json 不得为空`);
    for (const [key, value] of entries) {
      assert.match(key, /^[a-z][a-z0-9_]*$/, `${name}/messages.json 非法 key：${key}`);
      assert.equal(typeof value, "string", `${name}/messages.json:${key} 必须是字符串`);
    }
  }
});

test("Task 5：src/sandbox/** 静态零 import src/prompt 与 src/paths（compose 的 sandbox 容器不挂载 prompt/）", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(join(REPO_SRC, "sandbox"));
  assert.ok(files.length >= 5, "应扫到沙盒容器与宿主客户端源码");
  const importRe = /(?:from\s+|import\s*\(\s*|require\(\s*)["']([^"']+)["']/g;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(importRe)) {
      const spec = match[1]!;
      const bare = spec.startsWith(".") ? spec.replace(/^(\.\.?\/)+/, "") : spec;
      assert.ok(!/(^|\/)prompt(\/|\.ts|$)/.test(bare), `${file} 不得 import src/prompt（${spec}）`);
      assert.ok(!/(^|\/)paths\.ts$/.test(bare), `${file} 不得 import src/paths（${spec}）`);
    }
  }
});

function dispatchCtx(overrides: Partial<DispatchActionContext> = {}): DispatchActionContext {
  return {
    conversationId: "conv-d",
    chatKey: "qq:group:1001",
    chatDir: "qq_group_1001",
    kind: "group",
    groupId: "1001",
    isMaster: false,
    ehGroups: new Set<string>(),
    aria2Configured: false,
    enqueueWorkerJob: () => ({ jobId: "job-1" }),
    listJobs: () => [],
    cancelJob: () => false,
    ...overrides,
  };
}

test("Task 5：dispatch 与 sandbox-shared 在生产中心 / 子代理视图下各分支回执零「缺少文案 key」、零兜底", async () => {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  const { center, subagent } = buildToolMessageViews(manifests, prompts.messages);
  assert.ok(manifests.has("dispatch"), "dispatch manifest 必须在册");
  assert.ok(manifests.get("dispatch")!.messages && Object.keys(manifests.get("dispatch")!.messages).length > 0, "dispatch 必须自带 messages.json");

  // —— dispatch：全部在途列表 / 取消 / 派发确认 / 拒绝 / 异常回执 ——
  const jobs = [{ jobId: "job-a", status: "running", brief: "整理表格" }] as never[];
  const dispatchTexts: string[] = [];
  const run = async (args: Record<string, unknown>, ctxOverrides: Partial<DispatchActionContext> = {}) => {
    try {
      const res = await runDispatchAction(args as never, dispatchCtx(ctxOverrides), subagent);
      dispatchTexts.push(res.text);
      return { ok: true as const, text: res.text };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      dispatchTexts.push(text);
      return { ok: false as const, text };
    }
  };
  (await run({ action: "list" })).text;
  (await run({ action: "list" }, { listJobs: () => jobs })).text;
  (await run({ action: "cancel" })).text;
  (await run({ action: "cancel", jobId: "job-x" })).text;
  (await run({ action: "cancel", jobId: "job-a" }, { cancelJob: () => true })).text;
  (await run({})).text;
  // 群聊非 eh 群 → 拒绝
  (await run({ task: "跑一下" })).text;
  // eh 群但宿主未装配 workerHost（enqueue 抛错）
  (await run({ task: "找本子" }, { ehGroups: new Set(["1001"]) })).text;
  // chat-draw 快通道：未接线 / 已接线
  await run({ task: "画只猫" }, { kind: "private", isFriendPrivate: true, chatDrawEnabled: true });
  await run({ task: "画只猫" }, { kind: "private", isFriendPrivate: true, chatDrawEnabled: true, runFastChatDraw: async () => ({ text: "fast" }) });
  for (const text of dispatchTexts) {
    assert.ok(text.trim().length > 0, "dispatch 回执不得为空");
    assert.doesNotMatch(text, /缺少文案 key|undefined/, `dispatch 回执：${text}`);
  }
  // 生产接线：dispatch 作为派单入口拿子代理视图
  const dispatchSource = readFileSync(join(TOOL_ROOT, "dispatch", "tool.ts"), "utf8");
  assert.match(dispatchSource, /runDispatchAction\(args, \{[\s\S]*?\}, deps\.prompts\.messages\)/, "createDispatchTool 必须把 deps.prompts.messages 传给 runDispatchAction");
  assert.doesNotMatch(dispatchSource, /\?\?\s*"[^"]*[\u4e00-\u9fff]/, "dispatch/tool.ts 不得残留 `?? \"中文\"` 兜底");

  // —— sandbox-shared：校验 / 成功 / 截断 / 空结果 / 忙 / 不可用 / 容器报错 ——
  const okStub: SandboxClient = {
    read: async (req) => ({ path: req.path, content: "a\nb\n", totalLines: 9, startLine: 1, endLine: 2, truncated: req.endLine !== undefined }),
    write: async (req) => ({ path: req.path, bytes: Buffer.byteLength(req.content, "utf8") }),
    edit: async (req) => ({ path: req.path, replacements: 1, bytes: 12 }),
    grep: async (req) => req.pattern === "none"
      ? { matches: [], truncated: false }
      : { matches: [{ path: "a.py", line: 1, text: "hit" }], truncated: req.pattern === "many" },
    exec: async (req) => req.command === "empty"
      ? { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", truncated: false, durationMs: 1, allowedTools: [] }
      : { exitCode: 1, signal: null, timedOut: true, stdout: "out", stderr: "err", truncated: true, durationMs: 2, allowedTools: ["python3"] },
  };
  const sandboxTexts: string[] = [];
  const exec = async (op: "read" | "write" | "edit" | "grep" | "bash", args: Record<string, unknown>, client: SandboxClient | undefined = undefined, scopeDir = "qq_group_1001") => {
    try {
      const res = await execSandboxOpKernel(op, { args: args as never, scopeDir, client, messages: subagent });
      sandboxTexts.push(res.output.map((item) => item.text ?? "").join("\n"));
    } catch (err) {
      sandboxTexts.push(err instanceof Error ? err.message : String(err));
    }
  };
  const goodArgs = { read: { path: "a.py" }, write: { path: "a.py", content: "x" }, edit: { path: "a.py", oldText: "x", newText: "y" }, grep: { pattern: "x" }, bash: { command: "ls" } } as const;
  for (const op of ["read", "write", "edit", "grep", "bash"] as const) {
    await exec(op, goodArgs[op], undefined); // 未配置客户端
    await exec(op, goodArgs[op], undefined, ""); // 无作用域目录
  }
  // 参数校验（不触达 sidecar）
  await exec("read", {});
  await exec("read", { path: "a.py", startLine: 0 });
  await exec("write", {});
  await exec("write", { path: "a.py", content: 1 });
  await exec("edit", {});
  await exec("edit", { path: "a.py", oldText: "", newText: "y" });
  await exec("bash", {});
  await exec("bash", { command: "ls", timeoutSeconds: 0 });
  await exec("grep", {});
  // 成功 / 截断 / 空结果
  await exec("read", { path: "a.py" }, okStub);
  await exec("read", { path: "a.py", endLine: 2 }, okStub);
  await exec("write", { path: "a.py", content: "x" }, okStub);
  await exec("edit", { path: "a.py", oldText: "x", newText: "y" }, okStub);
  await exec("grep", { pattern: "none" }, okStub);
  await exec("grep", { pattern: "many" }, okStub);
  await exec("grep", { pattern: "x" }, okStub);
  await exec("bash", { command: "empty" }, okStub);
  await exec("bash", { command: "python3 s.py", timeoutSeconds: 5 }, okStub);
  // 客户端错误：不可用 / 忙 / 容器按 code 报错 / HTTP 状态
  const failStub = (error: SandboxClientError): SandboxClient => new Proxy({}, { get: () => async () => { throw error; } }) as never;
  const remoteCodes = ["bad_path", "symlink_blocked", "not_found", "is_directory", "binary_file", "quota_exceeded", "edit_not_found", "edit_ambiguous", "invalid_regex", "session_busy", "access_denied", "bad_request", "unauthorized", "forbidden_local_origin", "payload_too_large", "sandbox_busy", "internal_error", "bad_json", "method_not_allowed", "not_found_route", "unknown_code_xyz"];
  for (const op of ["read", "write", "edit", "grep", "bash"] as const) {
    await exec(op, goodArgs[op], failStub(new SandboxClientError("unavailable", "ECONNREFUSED")));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("busy", "busy")));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("bad_request", "bad", { status: 400, remoteCode: remoteCodes[0] })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "boom", { status: 500 })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "boom", { status: 401, remoteCode: "unauthorized" })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "boom", { status: 429, remoteCode: "sandbox_busy" })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "boom", { status: 413, remoteCode: "payload_too_large" })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "gate", { status: 502 })));
    await exec(op, goodArgs[op], failStub(new SandboxClientError("invalid_response", "not json")));
    for (const code of remoteCodes) {
      await exec(op, goodArgs[op], failStub(new SandboxClientError("http_error", "x", { status: 400, remoteCode: code })));
    }
  }
  for (const text of sandboxTexts) {
    assert.ok(text.trim().length > 0, "sandbox 回执不得为空");
    assert.doesNotMatch(text, /缺少文案 key|undefined|\[object Object\]/, `sandbox 回执：${text}`);
  }
  const sharedSource = readFileSync(join(TOOL_ROOT, "sandbox-shared.ts"), "utf8");
  assert.doesNotMatch(sharedSource, /\?\?\s*"[^"]*[\u4e00-\u9fff]/, "sandbox-shared.ts 不得残留 `?? \"中文\"` 兜底");
  assert.doesNotMatch(sharedSource, /new Error\(\s*`?\[[^\]]*[\u4e00-\u9fff]/, "sandbox-shared.ts 不得直写中文方括号回执");
});
