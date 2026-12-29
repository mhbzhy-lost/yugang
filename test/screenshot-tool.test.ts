/**
 * 主鱼群聊直通工具 `screenshot_messages`（Phase 2 · Task 5）：四件套 + 入口 fail-closed + 静态工具面隔离。
 *
 * 锁定 Review Focus #5：
 *  - 未注入 `renderQqScreenshot` 时 factory 返回 undefined（工具面保持 14 群聊 / 11 私聊零回归）；注入时注册并归入 GROUP_ONLY_TOOL_NAMES；
 *  - `screenshot.enabled === false` 明确提示不调渲染器；非 QQ 群聊（私聊 / 微信 / chatKey 未知）兜底拒绝；
 *  - 正常调用把 `count` 按 `screenshot.maxMessages` 封顶、透传工具 `context.abortSignal`、锚点只认本轮 quoteIds 窗口，
 *    返回 `ref: screenshots/...` + `messageCount`（含截断提示），且 `ref` 直接通过 `say_media` 的出口校验并入 outbox；
 *  - `screenshot_messages` 在 `skipsSeenLinkHarvest` 豁免名单（回执里的 URL 绝不进出站白名单）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { GROUP_ONLY_TOOL_NAMES } from "../src/tools/catalog.ts";
import { loadToolSurface } from "../src/tools/loader.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { createScreenshotMessagesTool } from "../src/tools/screenshot_messages/tool.ts";
import { skipsSeenLinkHarvest } from "../src/fish/tool-surface.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import { ScreenshotInFlightError, type RenderQqScreenshot, type ScreenshotRequest, type ScreenshotResult } from "../src/screenshot/index.ts";
import { ScreenshotRenderError } from "../src/screenshot/client.ts";
import { createScreenshotCooldown } from "../src/commands/screenshot.ts";
import { resetSharedScreenshotCooldownForTest, sharedScreenshotCooldown, type ScreenshotCooldown } from "../src/screenshot/cooldown.ts";
import { recent, recentMessageIdsOf } from "../src/app/state.ts";

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const GROUP = "qq:group:100";

/** 永不拦截的冷却表（既有用例不验证冷却语义时用）。 */
const NO_COOLDOWN: ScreenshotCooldown = { remainingSeconds: () => 0, mark: () => {} };

const COORDINATOR_STUB = { enqueue: () => { throw new Error("test: 截图工具测试不派单"); } } as unknown as NonNullable<ToolPackageDeps["asyncJobCoordinator"]>;

function okResult(over: Partial<ScreenshotResult> = {}): ScreenshotResult {
  return { absPath: "/tmp/media/screenshots/1700000000000-deadbeef.png", mediaRef: "screenshots/1700000000000-deadbeef.png", messageCount: 12, truncated: false, ...over };
}

async function surface(render: RenderQqScreenshot | undefined, extra: Partial<ToolPackageDeps> = {}) {
  const prompts = loadPrompts(PROMPTS);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-screenshot-tool-"));
  mkdirSync(join(mediaRoot, "screenshots"));
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    react: () => {},
    master: "1",
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: COORDINATOR_STUB,
    chatKeyOf: () => GROUP,
    triggerOf: () => ({ mentionsBot: true, reply: true, messageId: "100", quoteIds: new Set(["88", "89"]) }),
    // 既有用例不关心冷却：注入永不拦截的冷却表，避免进程级共享表在测试间泄漏（冷却语义由下面的专门测试验证）
    screenshotCooldown: NO_COOLDOWN,
    ...(render ? { renderQqScreenshot: render } : {}),
    ...extra,
  } as ToolPackageDeps;
  const loaded = await loadToolSurface(deps);
  const allManifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  const shotManifest = allManifests.get("screenshot_messages");
  if (shotManifest) Object.assign(prompts.messages, shotManifest.messages);
  const shotTool = shotManifest ? createScreenshotMessagesTool(shotManifest, deps) : undefined;
  return {
    surface: {
      ...loaded,
      tools: shotTool ? [...loaded.tools, shotTool] : loaded.tools,
    },
    deps,
    prompts,
    mediaRoot,
  };
}

const round = { id: "r-shot" };

/** 最小工具 api：LiveDoc 快照给出本轮 round（triggerOf 据此解析 quoteIds 窗口），commit 只记录。 */
function makeApi(committed: unknown[] = []) {
  return {
    conversationId: "conv-shot",
    callId: "c1",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : {}),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      await fn({
        appendEntry: async () => undefined,
        doc: async () => {
          const box = { queue: [] as unknown[] };
          committed.push(box);
          return box;
        },
      });
    },
  } as never;
}

/** 工具执行上下文：带上 abortSignal 以验证工具把它原样透传到渲染服务。 */
const ctxWith = (signal: AbortSignal): Context => ({ ...BACKGROUND_CONTEXT, abortSignal: signal }) as Context;
const freshCtx = (): Context => ctxWith(new AbortController().signal);

/** 文案里含 [m:…]、（）等正则元字符，断言时必须转义。 */
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const textOf = (result: unknown): string =>
  ((result as { output?: Array<{ text?: string }> })?.output ?? []).map((item) => item.text ?? "").join("");

function toolNamed(tools: readonly ToolRegistration[], name: string): ToolRegistration {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `工具面必须含 ${name}`);
  return tool;
}

// ─── 注册前提 ───

test("缺 renderQqScreenshot 时 factory 返回 undefined，工具面不含 screenshot_messages（14 群聊 / 11 私聊零回归）", async () => {
  const prompts = loadPrompts(PROMPTS);
  const manifest = [...loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags }).values()].find((m) => m.name === "screenshot_messages");
  assert.ok(manifest, "四件套目录必须被 loader 扫到");
  const bare = createScreenshotMessagesTool(manifest, { prompts, mediaRoot: "/tmp" } as ToolPackageDeps);
  assert.equal(bare, undefined);
  const { surface: loaded } = await surface(undefined);
  assert.equal(loaded.tools.some((t) => t.name === "screenshot_messages"), false, "未注入渲染服务时不注册");
});

// ─── 入口闸 ───

test("screenshot.enabled=false 回明确提示且不调渲染器；非 QQ 群聊（私聊 / 微信 / 未知 chatKey）兜底拒绝", async () => {
  const calls: ScreenshotRequest[] = [];
  const render: RenderQqScreenshot = async (req) => { calls.push(req); return okResult(); };
  const off = await surface(render, { screenshotConfig: () => ({ enabled: false, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }) });
  const tool = toolNamed(off.surface.tools, "screenshot_messages");
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), freshCtx()), new RegExp(off.prompts.messages["screenshot_messages_disabled"]));
  assert.equal(calls.length, 0);

  for (const chatKey of ["qq:private:1", "wechat:group:200", "not-a-chat-key", "worker:research:1", undefined]) {
    const rig = await surface(render, { chatKeyOf: () => chatKey });
    const t = toolNamed(rig.surface.tools, "screenshot_messages");
    await assert.rejects(t.execute({ count: 3 }, makeApi(), freshCtx()), new RegExp(rig.prompts.messages["screenshot_messages_group_only"]), String(chatKey));
  }
  assert.equal(calls.length, 0, "任何拒绝路径都不得触达渲染服务");
});

// ─── 正常调用 ───

test("正常调用：count 按 screenshot.maxMessages 封顶、透传工具 abortSignal、群名经 groupNameOf、返回 ref 与 messageCount", async () => {
  const calls: Array<{ req: ScreenshotRequest; signal: AbortSignal | undefined }> = [];
  const render: RenderQqScreenshot = async (req, signal) => { calls.push({ req, signal }); return okResult({ messageCount: req.count }); };
  const rig = await surface(render, {
    screenshotConfig: () => ({ enabled: true, maxMessages: 7, cooldownSeconds: 30, defaultTheme: "dark" }),
    groupNameOf: (chatKey) => (chatKey === GROUP ? "鱼塘" : undefined),
  });
  const tool = toolNamed(rig.surface.tools, "screenshot_messages");
  const signal = new AbortController().signal;
  const out = textOf(await tool.execute({ count: 99, theme: "light" }, makeApi(), ctxWith(signal)));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.req, { groupId: "100", count: 7, theme: "light", groupName: "鱼塘" });
  assert.equal(calls[0]!.signal, signal, "工具 context.abortSignal 原样透传到渲染服务");
  assert.match(out, /screenshots\/1700000000000-deadbeef\.png/);
  assert.match(out, /7/);
  assert.equal(out, rig.prompts.messages["screenshot_messages_done"].replace("{{count}}", "7").replace("{{ref}}", "screenshots/1700000000000-deadbeef.png"));

  // 缺省：count 缺省 5、theme 缺省 defaultTheme
  await tool.execute({}, makeApi(), ctxWith(signal));
  assert.deepEqual(calls[1]!.req, { groupId: "100", count: 5, theme: "dark", groupName: "鱼塘" });
  // 非法 theme 回落 defaultTheme；count 非法（0 / NaN / 负数）归 1
  await tool.execute({ count: 0, theme: "blue" as never }, makeApi(), ctxWith(signal));
  assert.deepEqual(calls[2]!.req, { groupId: "100", count: 1, theme: "dark", groupName: "鱼塘" });
});

test("锚点 anchor_message_id 只认本轮 quoteIds 窗口（支持 [m:123] 包装）；不在窗口的拒绝且不调渲染器", async () => {
  const calls: ScreenshotRequest[] = [];
  const render: RenderQqScreenshot = async (req) => { calls.push(req); return okResult({ messageCount: 1 }); };
  const rig = await surface(render);
  const tool = toolNamed(rig.surface.tools, "screenshot_messages");
  await tool.execute({ anchor_message_id: "[m:88]", count: 3 }, makeApi(), freshCtx());
  assert.deepEqual(calls[0], { groupId: "100", anchorMessageId: "88", count: 3, theme: "light" });
  await assert.rejects(
    tool.execute({ anchor_message_id: "777" }, makeApi(), freshCtx()),
    new RegExp(escapeRe(rig.prompts.messages["screenshot_messages_anchor_not_in_window"].replace("{{id}}", "777"))),
  );
  assert.equal(calls.length, 1, "窗口外的锚点不得触达渲染服务");
  // 本轮没有 trigger / quoteIds（如旧调用）：任何锚点都拒绝，无锚点照常
  const noTrigger = await surface(render, { triggerOf: () => undefined });
  const t2 = toolNamed(noTrigger.surface.tools, "screenshot_messages");
  await assert.rejects(t2.execute({ anchor_message_id: "88" }, makeApi(), freshCtx()), new RegExp(escapeRe(noTrigger.prompts.messages["screenshot_messages_anchor_not_in_window"].replace("{{id}}", "88"))));
  assert.equal((await t2.execute({ count: 2 }, makeApi(), freshCtx())).output!.length, 1);
});

test("锚点白名单扩充：命中本群近期流水（recentMessageIdsOf）或本轮 recall_messages 查出的历史消息（recalledMessageIdsOf）时放行渲染", async () => {
  const calls: ScreenshotRequest[] = [];
  const render: RenderQqScreenshot = async (req) => {
    calls.push(req);
    return okResult();
  };
  // ① 上一拍群友引用过的鱼出站 1264750191：不在本轮 quoteIds（88 / 89），但在本群近期流水里 → 放行
  const recentRig = await surface(render, { recentMessageIdsOf: (chatKey) => (chatKey === GROUP ? new Set(["1264750191"]) : new Set<string>()) });
  await toolNamed(recentRig.surface.tools, "screenshot_messages").execute({ anchor_message_id: "[m:1264750191]", count: 4 }, makeApi(), freshCtx());
  assert.deepEqual(calls[0], { groupId: "100", anchorMessageId: "1264750191", count: 4, theme: "light" });

  // ② 刚经 recall_messages 查出的 20 分钟前消息：本轮 quoteIds 里没有，靠本轮登记的回溯 id 放行
  const recalledRig = await surface(render, { recalledMessageIdsOf: (r) => (r === round ? new Set(["555"]) : undefined) });
  await toolNamed(recalledRig.surface.tools, "screenshot_messages").execute({ anchor_message_id: "555" }, makeApi(), freshCtx());
  assert.equal(calls[1]?.anchorMessageId, "555");

  // ③ 陌生 id / 跨群 id（只在别的群的近期流水里）/ 上一轮残留的回溯 id（本轮 recalledMessageIdsOf 为 undefined）一律拒绝且不调渲染器
  const strangerRig = await surface(render, {
    recentMessageIdsOf: (chatKey) => (chatKey === GROUP ? new Set(["1264750191"]) : new Set(["999"])),
    recalledMessageIdsOf: (r) => (r === round ? undefined : new Set(["777"])),
  });
  const t3 = toolNamed(strangerRig.surface.tools, "screenshot_messages");
  const renderedBefore = calls.length;
  const reject = (id: string) =>
    new RegExp(escapeRe(strangerRig.prompts.messages["screenshot_messages_anchor_not_in_window"].replace("{{id}}", id)));
  await assert.rejects(t3.execute({ anchor_message_id: "777" }, makeApi(), freshCtx()), reject("777"));
  await assert.rejects(t3.execute({ anchor_message_id: "999" }, makeApi(), freshCtx()), reject("999"));
  await assert.rejects(t3.execute({ anchor_message_id: "888888" }, makeApi(), freshCtx()), reject("888888"));
  // 没有 trigger（旧调用形态）：即便近期流水 / 回溯名单里有也 fail closed
  const noTriggerRig = await surface(render, {
    triggerOf: () => undefined,
    recentMessageIdsOf: () => new Set(["88"]),
    recalledMessageIdsOf: () => new Set(["555"]),
  });
  await assert.rejects(toolNamed(noTriggerRig.surface.tools, "screenshot_messages").execute({ anchor_message_id: "555" }, makeApi(), freshCtx()), reject("555"));
  assert.equal(calls.length, renderedBefore, "被拒的锚点不得触达渲染器");
});

test("state.recentMessageIdsOf：按 baseChatKey 收集本群近期流水的 messageId 与 quoted.id（空桶 / 未知群为空集）", () => {
  const saved = new Map(recent);
  try {
    recent.clear();
    recent.set("qq:group:100", [
      { messageId: 1264750188, userId: "1", nickname: "甲", text: "在吗", at: 1 },
      {
        messageId: "77",
        userId: "20002",
        nickname: "乙",
        text: "这是谁说的",
        at: 2,
        quoted: { id: "1264750191", userId: "1", nickname: "鱼", text: "鱼出站", images: [] },
      },
      { userId: "3", nickname: "丙", text: "没有 id 的旧流水", at: 3 },
    ]);
    const expected = ["1264750188", "1264750191", "77"];
    assert.deepEqual([...recentMessageIdsOf("qq:group:100")].sort(), expected);
    // 带人格后缀的会话键与基键同桶
    assert.deepEqual([...recentMessageIdsOf("qq:group:100#傲娇")].sort(), expected);
    assert.equal(recentMessageIdsOf("qq:group:200").size, 0);
  } finally {
    recent.clear();
    for (const [key, value] of saved) recent.set(key, value);
  }
});

test("截断时回执附截断提示；同群在途回进行中提示；渲染 / 取材失败回带错误码的失败提示——均不崩", async () => {
  let n = 0;
  const render: RenderQqScreenshot = async () => {
    n += 1;
    if (n === 1) return okResult({ truncated: true });
    if (n === 2) throw new ScreenshotInFlightError();
    if (n === 3) throw new ScreenshotRenderError("screenshot_renderer_busy");
    if (n === 4) throw new Error("unexpected");
    return okResult();
  };
  const rig = await surface(render);
  const tool = toolNamed(rig.surface.tools, "screenshot_messages");
  const ctx = freshCtx();
  const truncated = textOf(await tool.execute({ count: 3 }, makeApi(), ctx));
  assert.ok(truncated.includes(rig.prompts.messages["screenshot_messages_truncated"]));
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), ctx), new RegExp(rig.prompts.messages["screenshot_messages_in_flight"]));
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), ctx), new RegExp(rig.prompts.messages["screenshot_messages_failed"].replace("{{code}}", "screenshot_renderer_busy")));
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), ctx), new RegExp(rig.prompts.messages["screenshot_messages_failed"].replace("{{code}}", "screenshot_failed")));
});

test("ref 可直接通过 say_media 校验并入 outbox（相对 MEDIA_ROOT 的 screenshots/ 路径，不在 browser/ 禁发区）", async (t) => {
  const rig = await surface(async () => okResult());
  t.after(() => rmSync(rig.mediaRoot, { recursive: true, force: true }));
  // say_media 出口校验要求文件真实存在（相对 MEDIA_ROOT），这里补一张最小 PNG
  writeFileSync(join(rig.mediaRoot, "screenshots", "1700000000000-deadbeef.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
  const tool = toolNamed(rig.surface.tools, "screenshot_messages");
  const out = textOf(await tool.execute({ count: 3 }, makeApi(), freshCtx()));
  const ref = /screenshots\/\d+-[0-9a-f]+\.png/.exec(out)?.[0];
  assert.ok(ref, `回执必须含 ref：${out}`);
  const committed: Array<{ queue: Array<{ media?: string }> }> = [];
  const sayMedia = toolNamed(rig.surface.tools, "say_media");
  await sayMedia.execute({ media: ref }, makeApi(committed), freshCtx());
  assert.equal(committed.length, 1, "say_media 必须接受截图 ref 并入队");
  assert.equal(committed[0]!.queue[0]!.media, ref);
});

// ─── 静态隔离 ───

test("screenshot_messages 已下沉为 Worker 内部工具（不在 GROUP_ONLY_TOOL_NAMES 中）且在 skipsSeenLinkHarvest 豁免名单", () => {
  assert.equal(GROUP_ONLY_TOOL_NAMES.has("screenshot_messages"), false);
  assert.deepEqual([...GROUP_ONLY_TOOL_NAMES], ["read_link"]);
  assert.equal(skipsSeenLinkHarvest("screenshot_messages"), true, "回执里的 URL 绝不进本轮 seen-links 白名单");
});

test("screenshot_messages 与 /截图 共用群级冷却：非主人触发轮在 cooldownSeconds 内被拒（回冷却提示、不渲染）、主人触发轮豁免；冷却表跨入口共享", async (t) => {
  let now = 1_700_000_000_000;
  resetSharedScreenshotCooldownForTest(() => now);
  t.after(() => resetSharedScreenshotCooldownForTest());
  const cfg = () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" as const });
  let rendered = 0;
  const render: RenderQqScreenshot = async () => { rendered += 1; return okResult(); };
  // 本测试显式用共享表（普通 rig 缺省各自独立表）
  const sharedCooldown = sharedScreenshotCooldown();
  const triggerOf = (userId: string): NonNullable<ToolPackageDeps["triggerOf"]> => () => ({ mentionsBot: true, messageId: "100", userId, quoteIds: new Set<string>() });
  const memberRig = await surface(render, { screenshotConfig: cfg, master: "1", triggerOf: triggerOf("20002"), screenshotCooldown: sharedCooldown });
  t.after(() => rmSync(memberRig.mediaRoot, { recursive: true, force: true }));
  const tool = toolNamed(memberRig.surface.tools, "screenshot_messages");
  const cooldownMsg = (seconds: string): string => memberRig.prompts.messages["screenshot_messages_cooldown"].replace("{{seconds}}", seconds);
  // 第一次放行并 mark
  assert.match(textOf(await tool.execute({ count: 3 }, makeApi(), freshCtx())), /截图已生成/);
  assert.equal(rendered, 1);
  // 10s 后同一群友再触发：冷却拒绝，不触达渲染器
  now += 10_000;
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), freshCtx()), new RegExp(escapeRe(cooldownMsg("20"))));
  assert.equal(rendered, 1, "冷却拒绝不渲染");
  // 触发者身份未知（trigger 缺 userId）：fail-closed 按非主人处理，同样受限
  const unknownRig = await surface(render, { screenshotConfig: cfg, master: "1", triggerOf: () => ({ mentionsBot: true }), screenshotCooldown: sharedCooldown });
  t.after(() => rmSync(unknownRig.mediaRoot, { recursive: true, force: true }));
  await assert.rejects(toolNamed(unknownRig.surface.tools, "screenshot_messages").execute({ count: 3 }, makeApi(), freshCtx()), new RegExp(escapeRe(cooldownMsg("20"))));
  // 主人触发轮：豁免冷却（不占用也不受限于群友的冷却窗口）
  const masterRig = await surface(render, { screenshotConfig: cfg, master: "1", triggerOf: triggerOf("1"), screenshotCooldown: sharedCooldown });
  t.after(() => rmSync(masterRig.mediaRoot, { recursive: true, force: true }));
  assert.match(textOf(await toolNamed(masterRig.surface.tools, "screenshot_messages").execute({ count: 3 }, makeApi(), freshCtx())), /截图已生成/);
  assert.equal(rendered, 2, "主人豁免");
  // 冷却表跨入口共享：机械 /截图 刚在群里发过（经共享表 mark），主鱼工具随后在冷却内被拒
  now += 5_000;
  sharedScreenshotCooldown().mark("100");
  now += 5_000;
  await assert.rejects(tool.execute({ count: 3 }, makeApi(), freshCtx()), new RegExp(escapeRe(cooldownMsg("25"))), "/截图 刚发过，工具必须被同一张冷却表拒绝");
  assert.equal(rendered, 2);
  // 冷却过后放行；cooldownSeconds=0 不限
  now += 31_000;
  assert.match(textOf(await tool.execute({ count: 3 }, makeApi(), freshCtx())), /截图已生成/);
  const freeRig = await surface(render, { screenshotConfig: () => ({ ...cfg(), cooldownSeconds: 0 }), master: "1", triggerOf: triggerOf("20002"), screenshotCooldown: sharedCooldown });
  t.after(() => rmSync(freeRig.mediaRoot, { recursive: true, force: true }));
  const freeTool = toolNamed(freeRig.surface.tools, "screenshot_messages");
  assert.match(textOf(await freeTool.execute({ count: 3 }, makeApi(), freshCtx())), /截图已生成/);
  assert.match(textOf(await freeTool.execute({ count: 3 }, makeApi(), freshCtx())), /截图已生成/, "cooldownSeconds=0 不限频");
  // 进程级共享表与 /截图 命令缺省表是同一个实例（命令不注入 cooldown 时用它）
  const cmdSrc = readFileSync(join(ROOT_DIR, "src/commands/screenshot.ts"), "utf8");
  assert.match(cmdSrc, /deps\.cooldown\s*\?\?\s*sharedScreenshotCooldown\(\)/, "/截图 缺省必须用共享冷却表");
  const toolSrc = readFileSync(join(ROOT_DIR, "src/tools/screenshot_messages/tool.ts"), "utf8");
  assert.match(toolSrc, /sharedScreenshotCooldown\(\)/, "screenshot_messages 必须用共享冷却表");
  assert.equal(typeof createScreenshotCooldown, "function");
});

test("四件套：schema.json 无顶层 oneOf / allOf / anyOf，TOOL.md 描述提到群聊与宿主自动发群", () => {
  const prompts = loadPrompts(PROMPTS);
  const manifest = [...loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags }).values()].find((m) => m.name === "screenshot_messages")!;
  assert.ok(manifest);
  assert.deepEqual(Object.keys(manifest.parameters).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  const raw = JSON.parse(readFileSync(join(TOOL_ROOT, "screenshot_messages", "schema.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  assert.deepEqual(Object.keys((raw["parameters"] as object)).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  assert.match(manifest.guide, /群聊/);
  assert.match(manifest.guide, /宿主会自动把它发到群里/);
  assert.doesNotMatch(manifest.guide, /say_media/, "Worker 工具面没有 say_media，指南不得残留幽灵工具");
  assert.doesNotMatch(manifest.messages["screenshot_messages_done"] ?? "", /say_media/);
  assert.ok(Object.keys(manifest.messages).length >= 5);
});
