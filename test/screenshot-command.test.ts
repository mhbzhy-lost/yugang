/**
 * 机械 `/截图` 命令入口（Phase 2 · Task 4）：`src/commands/screenshot.ts` + 路由器白名单槽位。
 *
 * 锁定 Review Focus #4：
 *  - 严格 QQ 群聊 fail-closed：任意私聊（含主人私聊）、微信群、非白名单群的非主人一律返回 null——
 *    不取会话、不 scrub、不发回执、不泄露命令存在；
 *  - 白名单 QQ 群的普通群友放行，且 `scrubRecentMessage` 同步发生在 `await conversationFor` 之前；
 *  - 非主人受群级冷却限制（主人豁免）；同群在途抛 ScreenshotInFlightError 回进行中提示；
 *  - 成功时 outbox payload 严格为 `{ items: [], media: <string ^screenshots/> , quote: false, quoteId, at, key }` + drainLoop；
 *  - 总开关关闭 / 未配置渲染服务 / 非法参数给简短提示不崩。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { loadPrompts } from "../src/prompt/index.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import {
  SCREENSHOT_COMMAND_DEFAULT_COUNT,
  SCREENSHOT_COUNT_MAX,
  createScreenshotCooldown,
  parseScreenshotCommand,
  runScreenshotCommand,
  screenshotCommandAllowed,
} from "../src/commands/screenshot.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import type { Fish } from "../src/harness.ts";
import { ScreenshotInFlightError, type RenderQqScreenshot, type ScreenshotRequest, type ScreenshotResult } from "../src/screenshot/index.ts";
import { ScreenshotFetchError } from "../src/screenshot/fetch-messages.ts";
import { RENDER_MAX_MESSAGES } from "../src/screenshot/fetch-messages.ts";
import { ScreenshotRenderError } from "../src/screenshot/client.ts";
import { SCREENSHOT_MAX_MESSAGES_MAX } from "../src/fish-config.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = loadPrompts(join(ROOT, "prompt")).messages;

const MASTER = "1";
const GROUP = "qq:group:100";
const PRIVATE = "qq:private:10001";
const WECHAT_GROUP = "wechat:group:200";

function makeMsg(text: string, over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    platform: "qq",
    kind: "group",
    groupId: "100",
    userId: "10001",
    nickname: "路人",
    text,
    mentionsBot: false,
    images: [],
    imageSegments: [],
    replyIds: [],
    messageId: "100",
    arrivalSeq: 7,
    ...over,
  } as ChannelMessage;
}

function okResult(over: Partial<ScreenshotResult> = {}): ScreenshotResult {
  return { absPath: "/tmp/media/screenshots/1700000000000-deadbeef.png", mediaRef: "screenshots/1700000000000-deadbeef.png", messageCount: 5, truncated: false, ...over };
}

interface RigOptions {
  master?: string;
  screenshotGroups?: string[];
  config?: () => { enabled: boolean; maxMessages: number; cooldownSeconds: number; defaultTheme: "light" | "dark" };
  render?: RenderQqScreenshot;
  now?: () => number;
  groupNameOf?: (chatKey: string) => string | undefined;
  cooldown?: ReturnType<typeof createScreenshotCooldown>;
  /** 固定的停机中止控制器（验证路由器把它透传给 /截图）；缺省每次调用新建。 */
  abort?: AbortController;
}

/** 最小 fake Fish / 会话：只记录调用顺序与 outbox 入队，不触碰任何真实存储。 */
function makeRig(options: RigOptions = {}) {
  const events: string[] = [];
  const enqueued: Array<{ id: string; payload: OutboundPayload }> = [];
  const scrubs: unknown[][] = [];
  const requests: ScreenshotRequest[] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-screenshot-cmd-"));
  mkdirSync(join(mediaRoot, "personas"));
  const conv = { id: "c-1" } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    enqueue: async (id: string, payload: OutboundPayload) => {
      events.push(`enqueue:${String(payload.key)}`);
      enqueued.push({ id, payload });
    },
  } as unknown as Fish;
  const deps: CommandHandlerDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    homeDir: mediaRoot,
    chatKeyFor: () => GROUP,
    mappingKeys: new Map<string, string>(),
    recent: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" }),
    master: options.master ?? MASTER,
    drawGroups: new Set<string>(),
    conversationFor: async (chatKey: string) => {
      events.push(`conversationFor:${chatKey}`);
      return conv;
    },
    drainLoop: async () => {
      events.push("drain");
    },
    scrubRecentMessage: (...args: unknown[]) => {
      events.push("scrub");
      scrubs.push(args);
    },
    getLocalDrawStore: () => ({}) as never,
    drawEnabled: () => true,
    drawBackend: () => "anima",
    comfyUrl: () => undefined,
    localDrawLlmUrl: () => undefined,
    drawRemoteAbort: () => options.abort ?? new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    mediaRoot,
    setLookDisabled: () => undefined,
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: true, entries: 0, chars: 0, tokens: 0 }),
    ...(options.screenshotGroups ? { screenshotGroups: new Set(options.screenshotGroups) } : {}),
    // 每个 rig 独立冷却表：避免进程级默认表在测试间泄漏
    screenshotCooldown: options.cooldown ?? createScreenshotCooldown(),
    ...(options.config ? { screenshotConfig: options.config } : {}),
    ...(options.render
      ? {
          renderQqScreenshot: (async (req: ScreenshotRequest, signal?: AbortSignal) => {
            requests.push(req);
            return options.render!(req, signal);
          }) as RenderQqScreenshot,
        }
      : {}),
    ...(options.groupNameOf ? { groupNameOf: options.groupNameOf } : {}),
  };
  const cmdDeps = { ...deps, ...(options.now ? { now: options.now } : {}) };
  return { events, enqueued, scrubs, requests, handler: createCommandHandler(deps), deps: cmdDeps };
}

const lastOf = (rig: ReturnType<typeof makeRig>, key: string): OutboundPayload => {
  const hit = rig.enqueued.filter((item) => item.payload.key === key);
  assert.equal(hit.length, 1, `应恰好入队一条 key=${key}，实际 ${JSON.stringify(rig.enqueued.map((e) => String(e.payload.key)))}`);
  return hit[0]!.payload;
};

// ─── 解析 ───

test("parseScreenshotCommand：/截图、/截图 N、/截图 N 主题、/截图 主题、别名 /screenshot；非法参数回 invalid；相似词不误拦", () => {
  assert.deepEqual(parseScreenshotCommand("/截图"), {});
  assert.deepEqual(parseScreenshotCommand("/截图   "), {});
  assert.deepEqual(parseScreenshotCommand("/截图　5"), { count: 5 }, "全角空格");
  assert.deepEqual(parseScreenshotCommand("/截图 5"), { count: 5 });
  assert.deepEqual(parseScreenshotCommand("/截图 12 深色"), { count: 12, theme: "dark" });
  assert.deepEqual(parseScreenshotCommand("/截图 3 浅色"), { count: 3, theme: "light" });
  assert.deepEqual(parseScreenshotCommand("/截图 dark"), { theme: "dark" });
  assert.deepEqual(parseScreenshotCommand("/截图 暗色"), { theme: "dark" });
  assert.deepEqual(parseScreenshotCommand("/截图 light"), { theme: "light" });
  assert.deepEqual(parseScreenshotCommand("/screenshot 3 light"), { count: 3, theme: "light" });
  assert.deepEqual(parseScreenshotCommand("/ScreenShot 4"), { count: 4 }, "大小写不敏感");
  assert.deepEqual(parseScreenshotCommand("/截图 0"), { invalid: "0" });
  assert.deepEqual(parseScreenshotCommand("/截图 abc"), { invalid: "abc" });
  assert.deepEqual(parseScreenshotCommand("/截图 5 7"), { invalid: "7" });
  assert.deepEqual(parseScreenshotCommand("/截图 5 深色 6"), { invalid: "6" });
  assert.deepEqual(parseScreenshotCommand("/截图 蓝色"), { invalid: "蓝色" });
  assert.equal(parseScreenshotCommand("/截图abc"), null, "命令名后须为空白或结束");
  assert.equal(parseScreenshotCommand("/screenshots"), null);
  assert.equal(parseScreenshotCommand("/截图仪 5"), null);
  assert.equal(parseScreenshotCommand("普通消息 /截图"), null);
  assert.equal(parseScreenshotCommand(""), null);
  assert.equal(parseScreenshotCommand("/draw 画一只猫"), null);
});

// ─── 权限闸 ───

test("screenshotCommandAllowed：仅 QQ 群聊；主人任意 QQ 群放行；白名单为空放行任意 QQ 群；非白名单群非主人拒绝", () => {
  const master = MASTER;
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { userId: MASTER, groupId: "999" }), new Set(["100"]), master), true, "主人任意 QQ 群");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图"), new Set(["100"]), master), true, "白名单群");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图"), new Set<string>(), master), true, "白名单为空 = 任意 QQ 群");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图"), new Set(["200"]), master), false, "非白名单群非主人");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: PRIVATE, kind: "private" }), new Set<string>(), master), false, "私聊（连主人私聊也不开）");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: PRIVATE, kind: "private", userId: MASTER }), new Set<string>(), master), false);
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200" }), new Set<string>(), master), false, "微信群 fail-closed");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200", userId: MASTER }), new Set<string>(), master), false, "微信群里 QQ 主人号不算主人");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { platform: "wechat" }), new Set<string>(), master), true, "以 chatKey 为准：消息上冗余的 platform 字段不参与判定");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: "qq:group:100#傲娇" }), new Set(["100"]), master), true, "带人格后缀的 chatKey 先剥后缀再判定");
  assert.equal(screenshotCommandAllowed(makeMsg("/截图", { chatKey: "garbage" }), new Set<string>(), master), false, "非法 chatKey fail-closed");
});

// ─── 路由器 ───

test("路由器：非白名单群的非主人 / 任意私聊（含主人私聊）/ 微信群发 /截图 一律静默 null：零会话、零 scrub、零入队、零渲染", async () => {
  const cases: Array<{ rig: ReturnType<typeof makeRig>; msg: ChannelMessage; label: string }> = [];
  const denied = makeRig({ screenshotGroups: ["200"], render: async () => okResult() });
  cases.push({ rig: denied, msg: makeMsg("/截图"), label: "非白名单群非主人" });
  const privateMaster = makeRig({ render: async () => okResult() });
  cases.push({ rig: privateMaster, msg: makeMsg("/截图", { chatKey: PRIVATE, kind: "private", userId: MASTER }), label: "主人私聊" });
  cases.push({ rig: privateMaster, msg: makeMsg("/截图", { chatKey: PRIVATE, kind: "private" }), label: "群友私聊" });
  cases.push({ rig: privateMaster, msg: makeMsg("/screenshot 5 dark", { chatKey: PRIVATE, kind: "private", userId: MASTER }), label: "主人私聊带参" });
  cases.push({ rig: privateMaster, msg: makeMsg("/截图 3", { chatKey: WECHAT_GROUP, platform: "wechat", groupId: "200", userId: MASTER }), label: "微信群（即使 userId 是 QQ 主人号）" });
  const noGroups = makeRig({ render: async () => okResult() });
  cases.push({ rig: noGroups, msg: makeMsg("/截图", { chatKey: PRIVATE, kind: "private", userId: MASTER }), label: "未配置 screenshotGroups 时私聊仍拒绝" });
  for (const c of cases) {
    assert.equal(await c.rig.handler(c.msg), null, c.label);
    assert.deepEqual(c.rig.events, [], `${c.label}：不得取会话 / scrub / 入队`);
    assert.equal(c.rig.requests.length, 0, `${c.label}：不得渲染`);
  }
});

test("路由器：QQ 白名单群普通群友 /截图 放行——同步 scrub 先于 await conversationFor，再渲染入 outbox 并 drain；media 严格为 screenshots/ 相对字符串", async () => {
  const seen: Array<{ req: ScreenshotRequest; signal: AbortSignal | undefined }> = [];
  const rig = makeRig({
    screenshotGroups: ["100"],
    render: async (req, signal) => {
      seen.push({ req, signal });
      return okResult();
    },
    groupNameOf: (chatKey) => (chatKey === GROUP ? "鱼塘" : undefined),
  });
  const ac = new AbortController();
  const result = await rig.handler(makeMsg("/截图 5", { arrivalSeq: 9 }), ac.signal as never);
  assert.equal(result, "[screenshot]");
  assert.deepEqual(rig.scrubs, [[GROUP, "10001", "100", 9]], "命中 /截图 必须先剔除 recent（命令原文不进云端）");
  assert.deepEqual(rig.events, ["scrub", `conversationFor:${GROUP}`, "enqueue:cmd-screenshot:100", "drain"], "scrub 必须同步发生在 conversationFor 之前");
  const payload = lastOf(rig, "cmd-screenshot:100");
  assert.deepEqual(payload.items, []);
  assert.equal(typeof payload.media, "string");
  assert.match(payload.media!, /^screenshots\/\d+-[0-9a-f]+\.png$/);
  assert.equal(payload.media, "screenshots/1700000000000-deadbeef.png");
  assert.equal(payload.quote, false);
  assert.equal(payload.quoteId, "100");
  assert.equal(typeof payload.at, "number");
  assert.equal(payload.key, "cmd-screenshot:100");
  assert.equal(rig.requests.length, 1);
  assert.deepEqual({ ...rig.requests[0], count: rig.requests[0]!.count }, { groupId: "100", excludeMessageId: "100", count: 5, theme: "light", groupName: "鱼塘" });
});

test("路由器：引用回复时以被引消息为锚点（count 缺省 1）；无引用缺省最近 5 条；主题缺省取 screenshot.defaultTheme；非法参数回用法", async () => {
  const quoted = makeMsg("/截图", { quoted: { id: "88", nickname: "甲", userId: "2", text: "原文", images: [] }, replyIds: ["88"] });
  const rig = makeRig({
    config: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "dark" }),
    render: async () => okResult({ messageCount: 1 }),
  });
  await rig.handler(quoted);
  assert.deepEqual({ ...rig.requests[0] }, { groupId: "100", anchorMessageId: "88", excludeMessageId: "100", count: 1, theme: "dark" });

  const noQuote = makeRig({
    config: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 0, defaultTheme: "dark" }),
    render: async () => okResult(),
  });
  await noQuote.handler(makeMsg("/截图"));
  assert.equal(noQuote.requests[0]!.anchorMessageId, undefined);
  assert.equal(noQuote.requests[0]!.count, SCREENSHOT_COMMAND_DEFAULT_COUNT);
  assert.equal(SCREENSHOT_COMMAND_DEFAULT_COUNT, 5);
  assert.equal(noQuote.requests[0]!.theme, "dark");
  await noQuote.handler(makeMsg("/截图 4 浅色", { messageId: "101", arrivalSeq: 8 }));
  assert.equal(noQuote.requests[1]!.count, 4);
  assert.equal(noQuote.requests[1]!.theme, "light");

  const bad = makeRig({ render: async () => okResult() });
  const usage = await bad.handler(makeMsg("/截图 蓝色"));
  assert.equal(usage, messages["cmd_screenshot_usage"]);
  assert.equal(bad.requests.length, 0, "非法参数不渲染");
  const p = lastOf(bad, "cmd-screenshot:100");
  assert.deepEqual(p.items, [messages["cmd_screenshot_usage"]]);
  assert.equal(p.quote, true);
  assert.equal(p.quoteForce, true);
  assert.equal("media" in p && p.media !== undefined, false, "文字回执不带图");
});

test("路由器：主人任意 QQ 群放行且豁免冷却；非主人冷却内连发第二次回冷却提示且不渲染；cooldownSeconds=0 不限", async () => {
  let now = 1_700_000_000_000;
  const cooldown = createScreenshotCooldown(() => now);
  const cfg = () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" as const });
  const rig = makeRig({ screenshotGroups: ["100"], config: cfg, render: async () => okResult(), cooldown, now: () => now });
  // 群友第一次
  assert.equal(await rig.handler(makeMsg("/截图", { messageId: "100" })), "[screenshot]");
  // 群友 10s 后第二次：冷却拒绝
  now += 10_000;
  assert.equal(await rig.handler(makeMsg("/截图", { messageId: "101" })), messages["cmd_screenshot_cooldown"].replace("{{seconds}}", "20"));
  assert.equal(rig.requests.length, 1, "冷却拒绝不渲染");
  assert.deepEqual(lastOf(rig, "cmd-screenshot:101").items, [messages["cmd_screenshot_cooldown"].replace("{{seconds}}", "20")]);
  // 主人在冷却内：豁免
  assert.equal(await rig.handler(makeMsg("/截图", { messageId: "102", userId: MASTER })), "[screenshot]");
  assert.equal(rig.requests.length, 2);
  // 群友 31s 后（距自己上次 30s+）：放行
  now += 21_000;
  assert.equal(await rig.handler(makeMsg("/截图", { messageId: "103" })), "[screenshot]");
  assert.equal(rig.requests.length, 3);
  // 不同群各自冷却
  assert.equal(await rig.handler(makeMsg("/截图", { messageId: "104", chatKey: "qq:group:300", groupId: "300" })), null, "300 不在白名单：静默");
  const anyGroup = makeRig({ screenshotGroups: [], config: cfg, render: async () => okResult(), cooldown: createScreenshotCooldown(() => now) });
  assert.equal(await anyGroup.handler(makeMsg("/截图", { messageId: "200", chatKey: "qq:group:300", groupId: "300" })), "[screenshot]", "白名单为空：任意 QQ 群");

  const free = makeRig({ screenshotGroups: ["100"], config: () => ({ ...cfg(), cooldownSeconds: 0 }), render: async () => okResult(), cooldown: createScreenshotCooldown(() => now) });
  assert.equal(await free.handler(makeMsg("/截图", { messageId: "300" })), "[screenshot]");
  assert.equal(await free.handler(makeMsg("/截图", { messageId: "301" })), "[screenshot]", "cooldownSeconds=0 不限频");
});

test("路由器：同群在途（ScreenshotInFlightError）回进行中提示；取材 / 渲染失败回带错误码的失败提示；均不入图、不崩", async () => {
  let call = 0;
  const rig = makeRig({
    screenshotGroups: ["100"],
    config: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 0, defaultTheme: "light" }),
    render: async () => {
      call += 1;
      if (call === 1) throw new ScreenshotInFlightError();
      if (call === 2) throw new ScreenshotFetchError("screenshot_anchor_group_mismatch");
      if (call === 3) throw new ScreenshotRenderError("screenshot_renderer_busy");
      if (call === 4) throw new Error("unexpected");
      return okResult({ truncated: true });
    },
  });
  const busy = await rig.handler(makeMsg("/截图", { messageId: "100" }));
  assert.equal(busy, messages["cmd_screenshot_busy"]);
  const anchor = await rig.handler(makeMsg("/截图", { messageId: "101" }));
  assert.equal(anchor, messages["cmd_screenshot_failed"].replace("{{code}}", "screenshot_anchor_group_mismatch"));
  const renderer = await rig.handler(makeMsg("/截图", { messageId: "102" }));
  assert.equal(renderer, messages["cmd_screenshot_failed"].replace("{{code}}", "screenshot_renderer_busy"));
  const unknown = await rig.handler(makeMsg("/截图", { messageId: "103" }));
  assert.equal(unknown, messages["cmd_screenshot_failed"].replace("{{code}}", "screenshot_failed"));
  assert.equal(rig.enqueued.filter((e) => e.payload.media !== undefined).length, 0, "失败路径绝不入图");
  // 截断：先发图再补一条截断提示
  const truncated = await rig.handler(makeMsg("/截图", { messageId: "104" }));
  assert.equal(truncated, "[screenshot]");
  const shot = lastOf(rig, "cmd-screenshot:104");
  assert.equal(typeof shot.media, "string");
  assert.deepEqual(lastOf(rig, "cmd-screenshot-note:104").items, [messages["cmd_screenshot_truncated"]]);
  assert.deepEqual(rig.events.slice(-3), ["enqueue:cmd-screenshot:104", "enqueue:cmd-screenshot-note:104", "drain"]);
});

test("路由器：screenshot.enabled=false 或未配置 renderQqScreenshot 给简短提示不崩、不渲染", async () => {
  const off = makeRig({ screenshotGroups: ["100"], config: () => ({ enabled: false, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }), render: async () => okResult() });
  assert.equal(await off.handler(makeMsg("/截图", { messageId: "100" })), messages["cmd_screenshot_disabled"]);
  assert.equal(off.requests.length, 0);
  const unconfigured = makeRig({ screenshotGroups: ["100"] });
  assert.equal(await unconfigured.handler(makeMsg("/截图", { messageId: "100" })), messages["cmd_screenshot_unconfigured"]);
  assert.equal(unconfigured.requests.length, 0);
  // 主人私聊：即便功能关闭也是静默 null，而不是提示（不泄露）
  const offPrivate = makeRig({ config: () => ({ enabled: false, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }), render: async () => okResult() });
  assert.equal(await offPrivate.handler(makeMsg("/截图", { chatKey: PRIVATE, kind: "private", userId: MASTER })), null);
  assert.deepEqual(offPrivate.events, []);
});

test("runScreenshotCommand：直接调用也严格按 OutboundPayload.media 字符串入 outbox；信号透传到 renderQqScreenshot", async () => {
  const enqueued: Array<{ id: string; payload: OutboundPayload }> = [];
  const conv = { id: "c-9" } as unknown as Conversation;
  let gotSignal: AbortSignal | undefined;
  const fish = { prompts: { messages }, enqueue: async (id: string, payload: OutboundPayload) => { enqueued.push({ id, payload }); } } as unknown as Fish;
  const ac = new AbortController();
  const out = await runScreenshotCommand(
    { msg: makeMsg("/截图 2", { messageId: "77" }), conv, args: { count: 2, theme: "dark" }, cmdKey: "77", signal: ac.signal },
    {
      getFish: () => fish,
      master: MASTER,
      screenshotGroups: new Set(["100"]),
      config: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 0, defaultTheme: "light" }),
      render: async (_req, signal) => { gotSignal = signal; return okResult({ truncated: false }); },
      drainLoop: async () => undefined,
      cooldown: createScreenshotCooldown(),
    },
  );
  assert.equal(out, "[screenshot]");
  assert.equal(gotSignal, ac.signal);
  assert.equal(enqueued[0]!.id, "c-9");
  assert.equal(enqueued[0]!.payload.media, "screenshots/1700000000000-deadbeef.png");
  assert.equal(enqueued.length, 1, "未截断不补提示");
});

test("路由器：/截图 透传 drawRemoteAbort().signal；停机中止后 render 成功 / 失败 / 尚未开始都回 [screenshot-aborted] 且零入队、不占冷却", async () => {
  const abort = new AbortController();
  const seen: Array<AbortSignal | undefined> = [];
  const rig = makeRig({ screenshotGroups: ["100"], abort, render: async (_req, signal) => { seen.push(signal); return okResult(); } });
  assert.equal(await rig.handler(makeMsg("/截图 2", { messageId: "100" })), "[screenshot]");
  assert.equal(seen[0], abort.signal, "路由器必须把停机中止信号透传给 /截图（与 /draw 同源）");

  // 停机发生在渲染成功之后：不入队成图、不补截断提示、不 drain
  const late = new AbortController();
  const rig2 = makeRig({ screenshotGroups: ["100"], abort: late, render: async () => { late.abort(); return okResult({ truncated: true }); } });
  const before = rig2.enqueued.length;
  assert.equal(await rig2.handler(makeMsg("/截图", { messageId: "101" })), "[screenshot-aborted]");
  assert.equal(rig2.enqueued.length, before, "中止后绝不向 outbox 入队成图 / 截断提示");
  assert.equal(rig2.events.includes("drain"), false, "中止后不 drain");
  // 停机发生在渲染失败时：不回失败回执
  const fail = new AbortController();
  const rig3 = makeRig({ screenshotGroups: ["100"], abort: fail, render: async () => { fail.abort(); throw new ScreenshotFetchError("screenshot_anchor_not_found"); } });
  assert.equal(await rig3.handler(makeMsg("/截图", { messageId: "102" })), "[screenshot-aborted]");
  assert.equal(rig3.enqueued.length, 0, "中止后不回失败提示");
  // 停机发生在命令开始前（用法 / 未配置等回执也不发）
  const early = new AbortController();
  early.abort();
  const rig4 = makeRig({ abort: early, render: async () => okResult() });
  assert.equal(await rig4.handler(makeMsg("/截图 蓝色", { messageId: "103" })), "[screenshot-aborted]");
  assert.equal(await rig4.handler(makeMsg("/截图", { messageId: "104" })), "[screenshot-aborted]");
  assert.equal(rig4.enqueued.length, 0, "已停机时任何回执都不入队");
  // 被中止的调用不 mark 冷却：群友的冷却窗口不被停机中止的调用占用
  let now = 1_700_000_000_000;
  const cd = createScreenshotCooldown(() => now);
  const abortedUpfront = new AbortController();
  abortedUpfront.abort();
  const abortedRig = makeRig({ screenshotGroups: ["100"], abort: abortedUpfront, cooldown: cd, now: () => now, render: async () => okResult() });
  assert.equal(await abortedRig.handler(makeMsg("/截图", { messageId: "105" })), "[screenshot-aborted]");
  const rig6 = makeRig({ screenshotGroups: ["100"], cooldown: cd, now: () => now, render: async () => okResult() });
  assert.equal(await rig6.handler(makeMsg("/截图", { messageId: "106" })), "[screenshot]", "被中止的调用不占用群友的冷却窗口");
  now += 1_000;
  assert.equal(await rig6.handler(makeMsg("/截图", { messageId: "107" })), messages["cmd_screenshot_cooldown"].replace("{{seconds}}", "29"), "正常成功路径仍 mark 冷却");
});

test("条数上限统一收口为 15：SCREENSHOT_COUNT_MAX = RENDER_MAX_MESSAGES = SCREENSHOT_MAX_MESSAGES_MAX；/截图 16 回用法，/截图 15 放行；用法文案写 1-15", () => {
  assert.equal(SCREENSHOT_COUNT_MAX, 15);
  assert.equal(RENDER_MAX_MESSAGES, 15);
  assert.equal(SCREENSHOT_MAX_MESSAGES_MAX, 15);
  assert.deepEqual(parseScreenshotCommand("/截图 15"), { count: 15 });
  assert.deepEqual(parseScreenshotCommand("/截图 16"), { invalid: "16" });
  assert.deepEqual(parseScreenshotCommand("/截图 50"), { invalid: "50" }, "旧的 50 上限已废除");
  assert.match(messages["cmd_screenshot_usage"], /条数 1-15/);
  assert.doesNotMatch(messages["cmd_screenshot_usage"], /1-50/);
  const src = readFileSync(join(ROOT, "src/screenshot/index.ts"), "utf8");
  assert.doesNotMatch(src, /clampCount\(maxMessagesOf\(\),\s*50\)/, "服务层不得再以 50 封顶 maxMessages");
});

test("接线守卫：/截图 在 /draw 之后、非主人静默闸之前经 screenshotCommandAllowed 校验并同步 scrub；runtime.ts 不内联命令逻辑", () => {
  const src = readFileSync(join(ROOT, "src/commands/index.ts"), "utf8");
  const drawIdx = src.indexOf("parseDrawCommand(msg.text)");
  const parseIdx = src.indexOf("parseScreenshotCommand(msg.text)");
  const allowIdx = src.indexOf("screenshotCommandAllowed(msg, deps.screenshotGroups");
  const masterIdx = src.indexOf("if (!isMaster) return null;");
  assert.ok(drawIdx > 0 && parseIdx > drawIdx, "/截图 槽位紧随 /draw 之后");
  assert.ok(allowIdx > parseIdx && allowIdx < masterIdx, "/截图 必须在非主人静默闸之前经 screenshotCommandAllowed 校验");
  const block = src.slice(parseIdx, masterIdx);
  const scrubIdx = block.indexOf("deps.scrubRecentMessage(msg.chatKey, msg.userId, msg.messageId, msg.arrivalSeq)");
  const convIdx = block.indexOf("await deps.conversationFor(msg.chatKey)");
  assert.ok(scrubIdx > 0 && convIdx > scrubIdx, "命中 /截图 后必须同步 scrub 再 await conversationFor");
  assert.match(block, /return runScreenshotCommand\(/, "命令逻辑必须在 src/commands/screenshot.ts");
  assert.match(block, /signal:\s*deps\.drawRemoteAbort\(\)\.signal/, "路由器必须把停机中止信号透传给 runScreenshotCommand");
  const runtimeSrc = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  assert.doesNotMatch(runtimeSrc, /\/截图|parseScreenshotCommand/, "runtime.ts 只做依赖装配，不得内联 /截图 解析");
});
