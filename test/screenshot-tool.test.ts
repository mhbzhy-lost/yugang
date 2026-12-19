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

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));
const GROUP = "qq:group:100";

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
    ...(render ? { renderQqScreenshot: render } : {}),
    ...extra,
  } as ToolPackageDeps;
  const loaded = await loadToolSurface(deps);
  return { surface: loaded, deps, prompts, mediaRoot };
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

test("screenshot_messages 归入 GROUP_ONLY_TOOL_NAMES（5 个）且在 skipsSeenLinkHarvest 豁免名单", () => {
  assert.ok(GROUP_ONLY_TOOL_NAMES.has("screenshot_messages"));
  assert.equal(GROUP_ONLY_TOOL_NAMES.size, 5);
  assert.equal(skipsSeenLinkHarvest("screenshot_messages"), true, "回执里的 URL 绝不进本轮 seen-links 白名单");
});

test("四件套：schema.json 无顶层 oneOf / allOf / anyOf，TOOL.md 描述提到群聊与 say_media 发图", () => {
  const prompts = loadPrompts(PROMPTS);
  const manifest = [...loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags }).values()].find((m) => m.name === "screenshot_messages")!;
  assert.ok(manifest);
  assert.deepEqual(Object.keys(manifest.parameters).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  const raw = JSON.parse(readFileSync(join(TOOL_ROOT, "screenshot_messages", "schema.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  assert.deepEqual(Object.keys((raw["parameters"] as object)).filter((k) => ["oneOf", "allOf", "anyOf"].includes(k)), []);
  assert.match(manifest.guide, /群聊/);
  assert.match(manifest.guide, /say_media/);
  assert.ok(Object.keys(manifest.messages).length >= 5);
});
