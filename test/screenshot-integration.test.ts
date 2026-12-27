/**
 * 全链路接线（Phase 2 · Task 6）：真实 `renderer-server`（Chromium 以桩替代）+ 桩 OneBot + 宿主编排层，
 * 把两个入口从入站一直走到 PNG 落盘与 outbox，并钉死接线契约（Review Focus #5）。
 *  A. 群友引用消息发 `/截图 2 暗色` → createInboundPipeline → createCommandHandler → createQqScreenshotService
 *     → HTTP POST /render/qq-messages（Bearer）→ PNG 落盘 screenshots/ → outbox `payload.media` 为相对字符串；
 *  B. 主鱼在 QQ 群调用 `screenshot_messages` 拿到 `ref`，随后 `say_media(ref)` 成功入 outbox（文件真实存在）；
 *  C. 宿主按 `RENDERER_URL` 构造服务：未配置 / 空白即 undefined（fail-closed），token 原样透传鉴权，
 *     `maxMessages` 懒取值（`/截图` 的条数封顶靠它每次现读热配置）；
 *  D. 源码级守卫：`boot.ts` 的 `toolTimeoutOverrides.screenshot_messages === 45`，pipeline / runtime / boot 的字段透传。
 * 全程不依赖网络、Docker 与 Chromium（渲染端打本机 http，头像 / 附图走桩）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createRendererServer } from "../renderer-server/server.mjs";
import { createInboundPipeline, createMessageCtx } from "../src/inbound/pipeline.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { GroupMemberRecord, RawOneBotMessage } from "../src/qq/types.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import type { Fish } from "../src/harness.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { execScreenshotKernel } from "../src/worker/kernels.ts";
import { loadToolSurface } from "../src/tools/loader.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import { createQqScreenshotService, resetScreenshotInFlightForTest, type RenderQqScreenshot, type ScreenshotOneBot } from "../src/screenshot/index.ts";
import { createScreenshotServiceFromEnv, type ScreenshotServiceHostDeps } from "../src/app/screenshot-wiring.ts";
import { allToolMessages } from "./support/tool-messages.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = allToolMessages();

const GROUP = "qq:group:100";
const MASTER = "1";
const MEMBER = "20002";
const TOKEN = "test-tok";

/** 1×1 透明 PNG 的真实字节（魔数校验用）。 */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MEDIA_REF_RE = /^screenshots\/\d{13}-[0-9a-f]{8}\.png$/;

const COORDINATOR_STUB = { enqueue: () => { throw new Error("test: 截图集成测试不派单"); } } as unknown as NonNullable<ToolPackageDeps["asyncJobCoordinator"]>;

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): void {
  server.closeAllConnections?.();
  server.close();
}

// ─── 桩 ───

/** 当前群（groupId 100）的一条原始文本消息：message_seq = Number(id)，sender 张三。 */
function rawMsg(id: string): RawOneBotMessage {
  return {
    message_id: id,
    message_seq: Number(id),
    time: 1_700_000_000 + Number(id),
    group_id: "100",
    user_id: "2000",
    sender: { user_id: "2000", nickname: "张三", role: "member" },
    message: [{ type: "text", data: { text: `消息${id}` } }],
  };
}

/** 桩 OneBot：群里只有 seq 1..50 这 50 条历史（锚点总在最近窗口内），无成员表。 */
function fakeOneBot(): ScreenshotOneBot {
  return {
    getMessage: async (id) => {
      const n = Number(id);
      return Number.isInteger(n) && n >= 1 && n <= 50 ? rawMsg(String(n)) : null;
    },
    groupMsgHistory: async (_groupId, o = {}) => {
      assert.equal(o.messageSeq, undefined, "锚点在最近 50 条内，不得走 messageSeq 回退拉取");
      const count = o.count ?? 20;
      return Array.from({ length: count }, (_, i) => rawMsg(String(i + 1)));
    },
    groupMembersFull: async () => [] as GroupMemberRecord[],
  };
}

function makeMsg(text: string, over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    platform: "qq",
    kind: "group",
    groupId: "100",
    userId: MEMBER,
    nickname: "路人",
    text,
    mentionsBot: true,
    images: [],
    imageSegments: [],
    replyIds: [],
    messageId: "900",
    arrivalSeq: 7,
    ...over,
  } as ChannelMessage;
}

/** 端到端 rig：真实 renderer-server（Chromium 以桩替代，记录收到的 HTML）+ 真实截图服务 + 临时 MEDIA_ROOT。 */
async function makeRig(t: { after: (fn: () => void) => void }) {
  resetScreenshotInFlightForTest();
  const rendered: Array<{ html: string; width: number; maxHeight: number }> = [];
  const server = createRendererServer({
    token: TOKEN,
    renderHtmlToPng: async (html, opts) => {
      rendered.push({ html, width: opts.width, maxHeight: opts.maxHeight });
      return { png: PNG_1X1, truncated: false };
    },
  });
  const url = await listen(server);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-screenshot-it-"));
  mkdirSync(join(mediaRoot, "screenshots"));
  t.after(() => {
    closeServer(server);
    rmSync(mediaRoot, { recursive: true, force: true });
  });
  const hostDeps = (maxMessages: () => number): ScreenshotServiceHostDeps => ({
    onebot: fakeOneBot(),
    maxMessages,
    screenshotsRoot: join(mediaRoot, "screenshots"),
    avatarsRoot: join(mediaRoot, "avatars"),
    // 头像 / 附图走桩：本测试零外网
    loadAvatar: async () => undefined,
    downloadMedia: async () => new Uint8Array(PNG_1X1),
  });
  const render = createQqScreenshotService({ ...hostDeps(() => 12), rendererUrl: url, rendererToken: TOKEN });
  return { url, mediaRoot, rendered, render, hostDeps };
}

/** 入站管线 rig：主人 1、群 100 在白名单；记录 scrub / 取会话 / drain 顺序与 outbox 入队。 */
function makePipeline(opts: { mediaRoot: string; render: RenderQqScreenshot; groupNameOf?: (chatKey: string) => string | undefined }) {
  const events: string[] = [];
  const enqueued: Array<{ id: string; payload: OutboundPayload }> = [];
  const conv = { id: "conv-100" } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    enqueue: async (id: string, payload: OutboundPayload) => {
      events.push(`enqueue:${String(payload.key)}`);
      enqueued.push({ id, payload });
    },
  } as unknown as Fish;
  const pipeline = createInboundPipeline({
    getFish: () => fish,
    ctx: {} as never,
    masters: { qq: MASTER },
    groupsByPlatform: { qq: ["100"] },
    bypassGroups: [],
    drawGroups: [],
    homeDir: opts.mediaRoot,
    mediaRoot: opts.mediaRoot,
    registry: { onMessage: () => {} } as never,
    isAuthorizedChatSource: () => true,
    rawMemoryText: new WeakMap(),
    memoryTextOf: (t) => t,
    recent: new Map(),
    recentCap: () => 30,
    rememberBySender: () => {},
    scrubRecentMessage: () => {
      events.push("scrub");
    },
    nameToQq: new Map(),
    chatlog: { append: () => {} },
    fishConfig: () => ({ config: { drawEnabled: true, drawBackend: "default" } } as never),
    drawRemoteAbort: new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    chatKeyFor: () => GROUP,
    mappingKeys: new Map(),
    publicizePendingForApproval: async () => ({ status: "missing" as const }),
    conversationFor: async (chatKey: string) => {
      events.push(`conversationFor:${chatKey}`);
      return conv;
    },
    conversationBusy: () => false,
    sendBusyReplies: async () => {},
    compactWithGuard: async () => {
      throw new Error("unused");
    },
    drainLoop: async () => {
      events.push("drain");
    },
    collectShard: () => false,
    inlineVisionOn: () => false,
    submitRound: async () => "done",
    onFlushBurst: async () => {},
    // ── Task 6 新增的四个透传字段 ──
    screenshotGroups: new Set(["100"]),
    screenshotConfig: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }),
    renderQqScreenshot: opts.render,
    groupNameOf: opts.groupNameOf ?? (() => undefined),
  });
  return { pipeline, events, enqueued };
}

/** 最小工具 api：LiveDoc 快照给出本轮 round（triggerOf 据此解析 quoteIds 窗口），commit 只记录。 */
function makeApi(committed: unknown[] = []) {
  const round = { id: "r-shot" };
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

const freshCtx = (): Context => ({ ...BACKGROUND_CONTEXT, abortSignal: new AbortController().signal }) as Context;

const textOf = (result: unknown): string =>
  ((result as { output?: Array<{ text?: string }> })?.output ?? []).map((item) => item.text ?? "").join("");

function toolNamed(tools: readonly ToolRegistration[], name: string) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `工具面必须含 ${name}`);
  return tool;
}

function assertPngOnDisk(mediaRoot: string, mediaRef: string): void {
  assert.match(mediaRef, MEDIA_REF_RE);
  const abs = join(mediaRoot, mediaRef);
  assert.ok(existsSync(abs), `截图必须真实落盘：${abs}`);
  assert.ok(readFileSync(abs).subarray(0, 8).equals(PNG_MAGIC), "落盘文件必须带 PNG 魔数");
}

// ─── A. 机械 /截图：入站管线 → 命令 → 服务 → 渲染端 → 落盘 → outbox ───

test("A. 群友引用消息发 /截图 2 暗色：scrub 先于取会话，Bearer 打到渲染端，暗色 HTML 含群名与锚点起 2 条，PNG 落盘，outbox media 为相对字符串", async (t) => {
  const rig = await makeRig(t);
  const { pipeline, events, enqueued } = makePipeline({
    mediaRoot: rig.mediaRoot,
    render: rig.render,
    groupNameOf: (chatKey) => (chatKey === GROUP ? "鱼塘" : undefined),
  });

  const mctx = createMessageCtx(
    makeMsg("/截图 2 暗色", {
      replyIds: ["30"],
      quoted: { id: "30", nickname: "张三", userId: "2000", text: "消息30", images: [] },
    }),
  );
  let nextCalled = false;
  await pipeline.commandsStage(mctx, async () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false, "机械命令命中后不再往下传（不进模型）");
  assert.deepEqual(
    events.filter((e) => e === "scrub" || e.startsWith("conversationFor")),
    ["scrub", "conversationFor:qq:group:100"],
    "命中即同步 scrub recent，且发生在 await conversationFor 之前",
  );

  // 渲染端：恰好 1 次 POST；服务端配了 token，能渲染成功即证明宿主带了 Bearer test-tok
  assert.equal(rig.rendered.length, 1);
  assert.equal(rig.rendered[0]!.width, 440);
  assert.equal(rig.rendered[0]!.maxHeight, 8000);
  const html = rig.rendered[0]!.html;
  assert.match(html, /data-theme="dark"/, "「暗色」映射为 dark 主题");
  assert.match(html, /鱼塘/, "顶栏群名经 groupNameOf 注入");
  assert.match(html, /消息30/, "锚点必在");
  assert.match(html, /消息31/, "从锚点向后取第 2 条");
  assert.doesNotMatch(html, /消息29|消息32/, "只截锚点起的 2 条");

  // 落盘 + outbox：严格 { items: [], media: <相对字符串>, quote: false, quoteId, at, key }
  assert.equal(enqueued.length, 1, "只入队一条纯图（无截断提示）");
  assert.equal(enqueued[0]!.id, "conv-100");
  const payload = enqueued[0]!.payload;
  assert.equal(typeof payload.media, "string");
  assert.deepEqual(payload, {
    items: [],
    media: payload.media,
    quote: false,
    quoteId: "900",
    at: payload.at,
    key: "cmd-screenshot:900",
  });
  assertPngOnDisk(rig.mediaRoot, String(payload.media));
  assert.equal(events.at(-1), "drain", "入队后 drainLoop 发送");
});

// ─── B. 主鱼工具：screenshot_messages → ref → say_media 入 outbox ───

test("B. 主鱼在 QQ 群调用 screenshot_messages 拿到 ref，随后 say_media(ref) 成功入 outbox（同一服务、真实落盘）", async (t) => {
  const rig = await makeRig(t);
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const loaded = await loadToolSurface({
    prompts,
    mediaRoot: rig.mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot: rig.mediaRoot },
    react: () => {},
    master: MASTER,
    reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
    asyncJobs: { listForChat: () => [], cancel: () => false },
    asyncJobCoordinator: COORDINATOR_STUB,
    chatKeyOf: () => GROUP,
    triggerOf: () => ({ mentionsBot: true, reply: true, messageId: "900", quoteIds: new Set<string>() }),
    screenshotCooldown: { remainingSeconds: () => 0, mark: () => {} }, // 本文件只验证接线，冷却语义在 screenshot-tool.test.ts
    renderQqScreenshot: rig.render,
    screenshotConfig: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }),
    groupNameOf: (chatKey) => (chatKey === GROUP ? "鱼塘" : undefined),
  } as ToolPackageDeps);

  const shotRes = await execScreenshotKernel(
    { count: 3, theme: "light" },
    {
      chatKey: GROUP,
      isMaster: false,
      master: MASTER,
      recalledMessageIds: new Set<string>(),
      screenshotCooldown: { remainingSeconds: () => 0, mark: () => {} } as never,
      renderQqScreenshot: rig.render,
      screenshotConfig: () => ({ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }),
      groupName: "鱼塘",
      messages,
    },
  );
  assert.equal(shotRes.isError, undefined, shotRes.text);
  const out = shotRes.text;
  const ref = /screenshots\/\d{13}-[0-9a-f]{8}\.png/.exec(out)?.[0];
  assert.ok(ref, `回执必须含 ref：${out}`);

  // 无锚点：最近 3 条（seq 6..8），浅色，群名经 groupNameOf
  assert.equal(rig.rendered.length, 1);
  const html = rig.rendered[0]!.html;
  assert.match(html, /data-theme="light"/);
  assert.match(html, /鱼塘/);
  for (const id of [6, 7, 8]) assert.match(html, new RegExp(`消息${id}`));
  assert.doesNotMatch(html, /消息5|消息9/);
  assertPngOnDisk(rig.mediaRoot, ref);

  // ref 直接通过 say_media 的出口校验（文件真实存在、不在 browser/ 禁发区）并入 outbox
  const committed: Array<{ queue: Array<{ media?: string }> }> = [];
  const sayMedia = toolNamed(loaded.tools, "say_media");
  await sayMedia.execute({ media: ref }, makeApi(committed), freshCtx());
  assert.equal(committed.length, 1, "say_media 必须接受截图 ref 并入队");
  assert.equal(committed[0]!.queue[0]!.media, ref);
});

// ─── C. 宿主按 RENDERER_URL 构造服务（fail-closed） ───

test("C. createScreenshotServiceFromEnv：RENDERER_URL 或 RENDERER_TOKEN 任一未配置即 undefined（缺令牌按未配置收敛，绝不半配置启动）；URL 与 token 去空白透传；maxMessages 懒取值热配置", async (t) => {
  const rig = await makeRig(t);
  const deps = rig.hostDeps(() => 12);

  assert.equal(createScreenshotServiceFromEnv({}, deps), undefined);
  assert.equal(createScreenshotServiceFromEnv({ RENDERER_URL: "" }, deps), undefined);
  assert.equal(createScreenshotServiceFromEnv({ RENDERER_URL: "   \t ", RENDERER_TOKEN: "x" }, deps), undefined, "有 token 没 URL 同样不构造");
  // 缺 token：按未配置收敛——不构造服务（screenshot_messages 不注册、/截图 回 cmd_screenshot_unconfigured），而不是构造后每次 401
  assert.equal(createScreenshotServiceFromEnv({ RENDERER_URL: rig.url }, deps), undefined, "有 URL 没 token 不构造");
  assert.equal(createScreenshotServiceFromEnv({ RENDERER_URL: rig.url, RENDERER_TOKEN: "   " }, deps), undefined, "token 全空白视同未配置");
  assert.equal(rig.rendered.length, 0, "未构造服务自然零渲染");
  assert.match(read("src/app/screenshot-wiring.ts"), /if\s*\(!rendererUrl\s*\|\|\s*!rendererToken\)\s*return undefined/, "缺 URL 或缺 token 必须统一返回 undefined");

  // URL / token 去空白后透传：Bearer 鉴权通过；maxMessages 每次现读（热配置）
  let limit = 3;
  const wired = createScreenshotServiceFromEnv({ RENDERER_URL: ` ${rig.url} `, RENDERER_TOKEN: ` ${TOKEN} ` }, rig.hostDeps(() => limit));
  assert.equal(typeof wired, "function");
  const first = await wired!({ groupId: "100", count: 99, theme: "light" });
  assert.equal(first.messageCount, 3, "count 按 maxMessages() 封顶");
  assert.equal(rig.rendered.length, 1);
  limit = 5;
  const second = await wired!({ groupId: "100", count: 99, theme: "light" });
  assert.equal(second.messageCount, 5, "maxMessages 是懒取值：改配置下一次截图即生效");
  // 热配置被改成超过渲染端硬上限：服务层仍按 15 封顶（与 /截图 的 SCREENSHOT_COUNT_MAX 同口径）
  const capped = await createScreenshotServiceFromEnv({ RENDERER_URL: rig.url, RENDERER_TOKEN: TOKEN }, rig.hostDeps(() => 50))!({ groupId: "100", count: 99, theme: "light" });
  assert.equal(capped.messageCount, 15, "maxMessages=50 不得超过 RENDER_MAX_MESSAGES=15");
  assert.notEqual(first.mediaRef, second.mediaRef, "两次截图各落各的文件");
  assertPngOnDisk(rig.mediaRoot, first.mediaRef);
  assertPngOnDisk(rig.mediaRoot, second.mediaRef);
});

// ─── D. 源码级接线守卫（state / runtime / boot 无法在单测里 import） ───

const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

test("D. boot.ts：toolTimeoutOverrides.dispatch === 40，且 openFish 注入 renderQqScreenshot / screenshotConfig / groupNameOf", () => {
  const boot = read("src/app/boot.ts");
  const overrides = /toolTimeoutOverrides:\s*\{([\s\S]*?)\n\s*\},/.exec(boot);
  assert.ok(overrides, "toolTimeoutOverrides 字面量必须存在");
  assert.equal(/\bdispatch:\s*(\d+)\b/.exec(overrides[1])?.[1], "40");
  // baseOptions 字面量很长且含嵌套函数：取「const baseOptions」到「openFish(...collectFishOptions(baseOptions))」之间的整段
  const start = boot.indexOf("const baseOptions");
  const end = boot.indexOf("openFish(runtimeRegistry.collectFishOptions(baseOptions))");
  assert.ok(start >= 0 && end > start, "baseOptions 必须经 collectFishOptions 交给 openFish");
  const base = boot.slice(start, end);
  for (const key of ["renderQqScreenshot", "screenshotConfig", "groupNameOf"]) {
    assert.match(base, new RegExp(`\\b${key}\\b`), `openFish 选项必须注入 ${key}`);
  }
});

test("D. pipeline.ts 把四个 screenshot 字段透传给 createCommandHandler；runtime.ts 注入 state 的服务 / 热配置 / 群名；state.ts 按 RENDERER_URL 构造服务", () => {
  const pipeline = read("src/inbound/pipeline.ts");
  const handler = /createCommandHandler\(\{([\s\S]*?)\n\s*\}\);/.exec(pipeline);
  assert.ok(handler, "pipeline 必须装配 createCommandHandler");
  for (const key of ["screenshotGroups", "screenshotConfig", "renderQqScreenshot", "groupNameOf"]) {
    assert.match(handler[1]!, new RegExp(`\\b${key}\\b`), `createCommandHandler 必须收到 ${key}`);
    assert.match(pipeline, new RegExp(`\\b${key}\\?:`), `InboundPipelineDeps 必须声明可选字段 ${key}`);
  }

  const runtime = read("src/app/runtime.ts");
  assert.match(runtime, /screenshotGroups:\s*new Set\(state\.config\.groups\)/);
  assert.match(runtime, /screenshotConfig:\s*\(\)\s*=>\s*state\.fishConfig\(\)\.config\.screenshot\b/);
  assert.match(runtime, /renderQqScreenshot:\s*state\.qqScreenshotService\b/);
  assert.match(runtime, /groupNameOf:\s*state\.groupNameOf\b/);

  const state = read("src/app/state.ts");
  assert.match(state, /createScreenshotServiceFromEnv\(process\.env,/);
  assert.match(state, /maxMessages:\s*\(\)\s*=>\s*fishConfig\(\)\.config\.screenshot\.maxMessages/);
  // 顶栏群名缓存：按 baseChatKey 归一（createScreenshotGroupNameCache）、兜底假群名不缓存、group_name 变更事件即时刷新
  assert.match(state, /createScreenshotGroupNameCache\(\)/);
  assert.match(state, /if \(event\.kind === "group_name"\) \{[\s\S]{0,500}screenshotGroupNames\.remember\(/, "onGroupNotice 收到 group_name 必须刷新缓存");
  assert.match(state, /screenshotGroupNames\.invalidate\(/, "空名 / 假名变更必须让缓存失效");
  assert.doesNotMatch(state, /screenshotGroupNames\.set\(/, "缓存写入统一经 group-name 模块（归一 + 假群名过滤），不得旁路 Map.set");
});
