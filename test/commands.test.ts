/**
 * src/commands/ 机械命令模块测试：
 * - /meta 识别与 PNG 元数据提取（Review Focus #4）；
 * - createCommandHandler 统一路由器的拦截顺序、权限矩阵、全部幂等键与 /切换人格 回执顺序
 *   （Review Focus #3 / #5），用最小 fake Fish + 注入的 draw 执行器做纯行为测试，不起真实 harness。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage, type Conversation } from "@earendil-works/pi-durable";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import type { runLocalDrawCommand, runLocalDrawDirectCommand } from "../src/commands/draw.ts";
import { IMAGE_REF_PATTERN, extractMetaReplyItems, isMetaCommand } from "../src/commands/meta.ts";
import { openFish, type Fish } from "../src/harness.ts";
import type { IncomingMessage } from "../src/qq/onebot.ts";
import type { RecentChatMessage } from "../src/channel/debounce.ts";
import type { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import { ChatsDoc } from "../src/store.ts";
import type { MemoryApprovalPreparation } from "../src/memory/index.ts";
import { allToolMessages } from "./support/tool-messages.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = allToolMessages();

/** 构造最小合法 PNG（含指定 tEXt 块，CRC 占位，decodePngText 不验 CRC）。 */
function makePngWithText(entries: Array<{ keyword: string; text: string }>): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = chunk("IHDR", Buffer.alloc(13));
  const texts = entries.map(({ keyword, text }) =>
    chunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(text, "utf8")])),
  );
  const iend = chunk("IEND", Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, ...texts, iend]);
}

test("isMetaCommand：/meta 大小写不敏感，带 [图片 ...] 占位符仍识别；带额外正文或普通文本不识别", () => {
  assert.equal(isMetaCommand("/meta"), true);
  assert.equal(isMetaCommand("/META"), true);
  assert.equal(isMetaCommand("[图片 inbound/a.png] /meta"), true);
  assert.equal(isMetaCommand("[图片 inbound/a.png][图片 inbound/b.png]  /Meta "), true);
  assert.equal(isMetaCommand("/meta foo"), false, "带额外正文不是纯 /meta");
  assert.equal(isMetaCommand("/metadata"), false, "前缀相似词不得误判");
  assert.equal(isMetaCommand("hello"), false);
  assert.equal(isMetaCommand(""), false);
  // 自带独立常量：与 round-images.ts / runtime.ts 的 inline 图引用占位符同式，但不从 runtime.ts 导入（零循环依赖）
  assert.equal(String(IMAGE_REF_PATTERN), String(/\[图片 (inbound\/[^\]\s]+)\]/g));
});

test("extractMetaReplyItems：无图片引用回 cmd_meta_usage；引用图优先于正文占位符；缺图回 fence 错误文案", () => {
  // 无任何图片引用：用法文案
  assert.deepEqual(
    extractMetaReplyItems({ text: "/meta", mediaRoot: join(ROOT, "var", "no-such-media-root"), messages }),
    [messages["cmd_meta_usage"]],
  );

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-meta-"));
  mkdirSync(join(mediaRoot, "inbound"));
  writeFileSync(
    join(mediaRoot, "inbound", "a.png"),
    makePngWithText([{ keyword: "parameters", text: "1girl, solo\nNegative prompt: lowres\nSteps: 20" }]),
  );

  // 正文里的 [图片 inbound/a.png] 占位符
  const inline = extractMetaReplyItems({ text: "[图片 inbound/a.png] /meta", mediaRoot, messages });
  assert.equal(inline.length, 1);
  assert.ok(inline[0]!.startsWith("正向 Prompt：\n1girl, solo"), inline[0]);

  // 引用图优先于正文占位符（正文指向不存在的图也不影响）
  const quoted = extractMetaReplyItems({
    text: "[图片 inbound/missing.png] /meta",
    quotedImages: ["inbound/a.png"],
    mediaRoot,
    messages,
  });
  assert.ok(quoted[0]!.startsWith("正向 Prompt：\n1girl, solo"), quoted[0]);

  // 文件缺失：readLookImage 的 fence 错误原样作为回执（带 ref），不抛出
  const missing = extractMetaReplyItems({ text: "[图片 inbound/nope.png] /meta", mediaRoot, messages });
  assert.equal(missing.length, 1);
  assert.match(missing[0]!, /inbound\/nope\.png/);
});

// ── createCommandHandler：拦截顺序、权限矩阵与幂等键（Review Focus #3 / #5）──────────────

const MASTER = "1" as unknown as number;
const GROUP = "qq:group:100";
const PRIVATE = "qq:private:10001";

type Payload = Record<string, unknown>;

/** 最小入站消息：群消息缺省，按需覆盖 chatKey / userId / messageId 等。 */
function makeMsg(text: string, over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    chatKey: GROUP,
    groupId: 100,
    userId: 10001,
    nickname: "路人",
    text,
    mentionsBot: true,
    images: [],
    imageSegments: [],
    replyIds: [],
    messageId: "100",
    arrivalSeq: 7,
    ...over,
  } as IncomingMessage;
}

interface RigOptions {
  master?: number;
  drawGroups?: string[];
  busy?: boolean;
  publicize?: "ok" | "failed" | "missing";
  runLocalDraw?: typeof runLocalDrawCommand;
  runLocalDrawDirect?: typeof runLocalDrawDirectCommand;
  onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>;
}

/** 最小 fake Fish / harness / 会话：只记录调用顺序与 outbox 入队，不触碰任何真实存储。 */
function makeRig(options: RigOptions = {}) {
  const events: string[] = [];
  const enqueued: Array<{ id: string; payload: Payload }> = [];
  const scrubs: unknown[][] = [];
  const chats: { personas?: Record<string, string> } = {};
  const pending = { entries: [] as unknown[] };
  const appended: Array<{ entry: unknown; conversationId: unknown; data: unknown }> = [];
  const memoryReplies: unknown[][] = [];
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-commands-"));
  mkdirSync(join(mediaRoot, "personas"));
  writeFileSync(join(mediaRoot, "personas", "傲娇.png"), Buffer.from([137, 80, 78, 71]));

  const tx = {
    doc: async (doc: unknown) => (doc === ChatsDoc ? chats : pending),
    appendEntry: async (entry: unknown, conversationId: unknown, input: { data: unknown }) => {
      appended.push({ entry, conversationId, data: input.data });
    },
    entry: async () => undefined,
  };
  const conv = {
    id: "c-1",
    context: async () => ({ entries: [] }),
    reset: async (handoff: string | undefined) => {
      events.push(`reset:${handoff === undefined ? "clean" : "handoff"}`);
    },
  } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    personas: ["默认", "傲娇"],
    openers: { 傲娇: "哼，来了啊" } as Record<string, string>,
    sessionToolChangeFor: (chatKey: string | undefined) => {
      events.push(`sessionToolChangeFor:${chatKey}`);
      return null;
    },
    harness: {
      commit: async (fn: (t: typeof tx) => Promise<void>) => {
        events.push("commit");
        await fn(tx);
      },
      snapshot: async () => undefined,
      conversation: async () => undefined,
    },
    enqueue: async (id: string, payload: Payload) => {
      events.push(`enqueue:${String(payload.key)}`);
      enqueued.push({ id, payload });
    },
    memoryCommandReply: async (...args: unknown[]) => {
      events.push("memoryCommandReply");
      memoryReplies.push(args);
      return `[memory ${(args[1] as { kind: string }).kind}]`;
    },
  } as unknown as Fish;

  const deps: CommandHandlerDeps = {
    getFish: () => fish,
    ctx: {} as Context,
    homeDir: mediaRoot,
    chatKeyFor: () => GROUP,
    mappingKeys: new Map<string, string>(),
    recent: new Map<string, readonly RecentChatMessage[]>(),
    publicizePendingForApproval: async (id: string) => {
      events.push(`publicize:${id}`);
      const status = options.publicize ?? "ok";
      return status === "ok"
        ? { status: "ok", preparation: { synthetic: true } as unknown as MemoryApprovalPreparation }
        : { status };
    },
    master: String(options.master ?? MASTER),
    drawGroups: new Set(options.drawGroups ?? []),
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
    getLocalDrawStore: () => ({}) as unknown as LocalDrawSessionStore,
    drawEnabled: () => true,
    drawBackend: () => "anima",
    comfyUrl: () => undefined,
    localDrawLlmUrl: () => undefined,
    drawRemoteAbort: () => new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    mediaRoot,
    setLookDisabled: (disabled: boolean) => {
      events.push(`setLookDisabled:${disabled}`);
    },
    conversationBusy: () => options.busy ?? false,
    compactWithGuard: async () => {
      events.push("compact");
      return { compacted: true, entries: 3, chars: 100, tokens: 50 };
    },
    ...(options.runLocalDraw ? { runLocalDraw: options.runLocalDraw } : {}),
    ...(options.runLocalDrawDirect ? { runLocalDrawDirect: options.runLocalDrawDirect } : {}),
    ...(options.onPersonaSwitched ? { onPersonaSwitched: options.onPersonaSwitched } : {}),
  };

  return { events, enqueued, scrubs, chats, pending, appended, memoryReplies, mediaRoot, handler: createCommandHandler(deps) };
}

const lastOf = (rig: ReturnType<typeof makeRig>, key: string): Payload => {
  const hit = rig.enqueued.filter((item) => item.payload.key === key);
  assert.equal(hit.length, 1, `应恰好入队一条 key=${key}，实际 ${JSON.stringify(rig.enqueued.map((e) => e.payload.key))}`);
  return hit[0]!.payload;
};

test("非主人 /评：群内与私聊均静默返回 null 且零入队（已移除 /评）", async () => {
  const rig = makeRig();
  assert.equal(await rig.handler(makeMsg("/评 好 test")), null);
  assert.equal(rig.enqueued.length, 0);
  assert.deepEqual(rig.events, []);

  const silent = makeRig();
  assert.equal(await silent.handler(makeMsg("/评 好 test", { chatKey: PRIVATE })), null);
  assert.equal(silent.enqueued.length, 0);
  assert.deepEqual(silent.events, []);
});

test("非主人 /draw：DRAW_GROUPS 白名单群放行（scrub 同步先于取会话 → 执行 → 发图，键 cmd-draw:${id}）；非白名单群返回 null 且零入队零 scrub", async () => {
  const seen: unknown[] = [];
  const rig = makeRig({
    drawGroups: ["100"],
    runLocalDraw: async (deps, ctx) => {
      seen.push({ deps, ctx });
      return { media: "draw/cat.png" };
    },
  });
  const result = await rig.handler(makeMsg("/draw 画一只猫", { arrivalSeq: 7 }));
  assert.equal(result, "[draw]");
  assert.deepEqual(rig.scrubs, [[GROUP, 10001, "100", 7]], "命中 /draw 必须先剔除 recent（原文不进云端）");
  const payload = lastOf(rig, "cmd-draw:100");
  assert.deepEqual(payload.items, []);
  assert.equal(payload.media, "draw/cat.png");
  assert.equal(payload.quote, false);
  assert.equal(payload.quoteId, "100");
  assert.deepEqual(rig.events, ["scrub", "conversationFor:" + GROUP, "enqueue:cmd-draw:100", "drain"], "命中 /draw 后必须同步 scrub（不得 await 之后再剔，杜绝异步泄漏窗口）再取会话");
  const call = seen[0] as { deps: { drawEnabled: () => boolean; drawBackend: () => string; comfyUrl: string | undefined }; ctx: { sessionKey: string; bypass: unknown; command: unknown; imageRefs?: string[] } };
  assert.equal(call.ctx.sessionKey, `${GROUP}:10001`, "群内 /draw 按人分会话");
  assert.deepEqual(call.ctx.command, { kind: "draw", text: "画一只猫" });
  assert.equal(call.ctx.bypass, null);
  assert.deepEqual(call.ctx.imageRefs ?? [], [], "纯文字 /draw 没有可看图片");
  assert.equal(call.deps.drawEnabled(), true);
  assert.equal(call.deps.drawBackend(), "anima");
  assert.equal(call.deps.comfyUrl, undefined);

  const denied = makeRig({ drawGroups: ["999"], runLocalDraw: async () => { throw new Error("非白名单群不得执行 /draw"); } });
  assert.equal(await denied.handler(makeMsg("/draw 画一只猫")), null);
  assert.equal(denied.enqueued.length, 0);
  assert.equal(denied.scrubs.length, 0);
  assert.deepEqual(denied.events, []);
});

test("带图 /draw：[图片 ...] 占位符前缀经入口闸放行，scrub 同步先于取会话，ctx.imageRefs 只收 inbound/*（占位符 + 引用图），手打 gen/ 与 ../ 被丢弃；带占位符前缀的 /draw-direct 不剥不放行", async () => {
  const seen: unknown[] = [];
  const rig = makeRig({
    drawGroups: ["100"],
    runLocalDraw: async (_deps, ctx) => {
      seen.push(ctx);
      return { media: "draw/cat.png" };
    },
  });
  const result = await rig.handler(
    makeMsg("[图片 inbound/1700000000000-abc123.jpg] /draw 照这张画一只猫[图片 gen/1700000000000-abcd.png]", {
      arrivalSeq: 8,
      quoted: { id: "99", nickname: "路人", userId: "10002", text: "原图", images: ["inbound/1700000000000-q0001.png", "gen/forged.png", "../etc/passwd"] },
    }),
    { clean: "[图片 inbound/1700000000000-abc123.jpg] /draw 照这张画一只猫", pos: "1girl, cat" },
  );
  assert.equal(result, "[draw]");
  assert.deepEqual(rig.events, ["scrub", "conversationFor:" + GROUP, "enqueue:cmd-draw:100", "drain"]);
  assert.deepEqual(rig.scrubs, [[GROUP, 10001, "100", 8]], "原文（含占位符）在取会话之前已从 recent 剔除");
  const ctx = seen[0] as { command: unknown; imageRefs?: string[]; bypass: unknown };
  assert.deepEqual(ctx.command, { kind: "draw", text: "照这张画一只猫" }, "占位符（含手打的 gen/）全部剥掉，不进本地 LLM 正文");
  assert.deepEqual(ctx.imageRefs, ["inbound/1700000000000-abc123.jpg", "inbound/1700000000000-q0001.png"], "只收占位符与引用图里的 inbound/*");
  assert.deepEqual(ctx.bypass, { pos: "1girl, cat" });

  // 非白名单群发带图 /draw：仍走原聊天链路（返回 null、零 scrub、零入队），占位符原样留给主鱼
  const denied = makeRig({ drawGroups: ["999"], runLocalDraw: async () => { throw new Error("非白名单群不得执行 /draw"); } });
  assert.equal(await denied.handler(makeMsg("[图片 inbound/a.png] /draw 画一只猫")), null);
  assert.deepEqual(denied.events, []);
  assert.equal(denied.scrubs.length, 0);

  // 带占位符前缀的 /draw-direct：不剥占位符、不按直通拦截（主人也不行），静默放行到普通聊天链路
  const text = "[图片 inbound/a.png] /draw-direct pos: 1girl";
  {
    const passthrough = makeRig({
      runLocalDrawDirect: async () => { throw new Error("不得按 /draw-direct 拦截"); },
    });
    assert.equal(await passthrough.handler(makeMsg(text, { userId: MASTER })), null, text);
    assert.deepEqual(passthrough.events, [], text);
    assert.equal(passthrough.enqueued.length, 0, text);
    assert.equal(passthrough.scrubs.length, 0, text);
  }
});

test("bypass 剥离：splitBypass 的 pos / neg 直接映射为 LocalDrawBypass（丢弃 clean 文本），空段不传", async () => {
  const seen: unknown[] = [];
  const rig = makeRig({ runLocalDraw: async (_deps, ctx) => { seen.push(ctx.bypass); return { text: "ok" }; } });
  const result = await rig.handler(makeMsg("/draw 画一只猫", { userId: MASTER }), { clean: "/draw 画一只猫", pos: "p", neg: "n" });
  assert.equal(result, "ok");
  assert.deepEqual(seen, [{ pos: "p", neg: "n" }]);
  const payload = lastOf(rig, "cmd-draw:100");
  assert.deepEqual(payload.items, ["ok"]);
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteForce, true);
  assert.equal("media" in payload, false);
});

test("非主人 /draw-direct、/meta、/记忆、/压缩、/切换人格：一律静默返回 null，零入队、零 scrub、零状态写入", async () => {
  for (const text of ["/draw-direct pos: 1girl", "/meta", "/记忆", "/压缩", "/切换人格 傲娇", "/查询可用人格", "/关看图"]) {
    const rig = makeRig({ runLocalDrawDirect: async () => { throw new Error(`非主人不得执行 ${text}`); } });
    assert.equal(await rig.handler(makeMsg(text)), null, text);
    assert.equal(rig.enqueued.length, 0, text);
    assert.equal(rig.scrubs.length, 0, text);
    assert.deepEqual(rig.events, [], text);
    assert.deepEqual(rig.chats, {}, text);
  }
});

test("主人 /draw-direct：先取回执落点会话、scrub 先于执行，回执强引用且键 cmd-draw-direct:${id}", async () => {
  const seen: unknown[] = [];
  const rig = makeRig({
    runLocalDrawDirect: async (_deps, ctx) => { seen.push(ctx.command); return { text: "出图完成" }; },
  });
  const result = await rig.handler(makeMsg("/draw-direct pos: 1girl", { userId: MASTER, arrivalSeq: 9 }));
  assert.equal(result, "出图完成");
  assert.deepEqual(seen, [{ kind: "draw-direct", header: "", pos: "1girl" }]);
  assert.deepEqual(rig.scrubs, [[GROUP, MASTER, "100", 9]]);
  assert.deepEqual(rig.events, ["conversationFor:" + GROUP, "scrub", "enqueue:cmd-draw-direct:100", "drain"]);
  const payload = lastOf(rig, "cmd-draw-direct:100");
  assert.deepEqual(payload.items, ["出图完成"]);
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteId, "100");
  assert.equal(payload.quoteForce, true);

  const mediaRig = makeRig({ runLocalDrawDirect: async () => ({ media: "draw/x.png" }) });
  assert.equal(await mediaRig.handler(makeMsg("/draw-direct pos: 1girl", { userId: MASTER })), "[draw]");
  const mediaPayload = lastOf(mediaRig, "cmd-draw-direct:100");
  assert.deepEqual(mediaPayload.items, []);
  assert.equal(mediaPayload.media, "draw/x.png");
  assert.equal(mediaPayload.quote, false);
});

test("主人 /meta：scrub 后提取，回执强引用且键 cmd-meta:${id}（含 [图片 ...] 占位符的 /meta 仍走此通道而非未知指令）", async () => {
  const rig = makeRig();
  const result = await rig.handler(makeMsg("[图片 inbound/a.png] /meta", { userId: MASTER }));
  // 临时 mediaRoot 里没有这张图：readLookImage 的 fence 错误原样作为回执（带 ref），证明走的是 /meta 通道
  assert.match(result ?? "", /inbound\/a\.png/);
  assert.notEqual(result, renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "[图片" }), "占位符前缀的 /meta 不得落入未知指令");
  assert.deepEqual(rig.scrubs, [[GROUP, MASTER, "100", 7]]);
  assert.deepEqual(rig.events, ["conversationFor:" + GROUP, "scrub", "enqueue:cmd-meta:100", "drain"]);
  const payload = lastOf(rig, "cmd-meta:100");
  assert.deepEqual(payload.items, [result]);
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteForce, true);

  const plain = makeRig();
  assert.equal(await plain.handler(makeMsg("/meta", { userId: MASTER })), messages["cmd_meta_usage"]);
  assert.deepEqual(lastOf(plain, "cmd-meta:100").items, [messages["cmd_meta_usage"]]);
});

test("主人 /切换人格：先取旧会话再写 ChatsDoc，回执（带人设图、强引用、键 cmd:${id}）先于开场白（无图无引用、键 opener:${id}）", async () => {
  const rig = makeRig();
  const result = await rig.handler(makeMsg("/人格 傲娇", { userId: MASTER }));
  assert.equal(result, renderTemplate(messages["cmd_switched"] ?? "", { persona: "傲娇" }));
  assert.equal(rig.chats.personas?.[GROUP], "傲娇", "切换只写 ChatsDoc.personas 状态");
  assert.deepEqual(rig.events, [
    "conversationFor:" + GROUP,
    "commit",
    "enqueue:cmd:100",
    "enqueue:opener:100",
    "drain",
  ]);
  const receipt = lastOf(rig, "cmd:100");
  assert.deepEqual(receipt.items, [result]);
  assert.equal(receipt.media, "personas/傲娇.png");
  assert.equal(receipt.quote, true);
  assert.equal(receipt.quoteForce, true);
  const opener = lastOf(rig, "opener:100");
  assert.deepEqual(opener.items, ["哼，来了啊"]);
  assert.equal(opener.quote, false);
  assert.equal("media" in opener, false);
  assert.equal("quoteId" in opener, false);

  // 切回默认人格：无人设图、无开场白 → 只发一条回执
  const plain = makeRig();
  const switched = await plain.handler(makeMsg("/切换人格 默认", { userId: MASTER }));
  assert.equal(switched, renderTemplate(messages["cmd_switched"] ?? "", { persona: "默认" }));
  assert.equal(plain.enqueued.length, 1);
  assert.equal("media" in plain.enqueued[0]!.payload, false);

  // 未知人格：不写状态、只回 cmd_bad_persona
  const bad = makeRig();
  const reply = await bad.handler(makeMsg("/人格 不存在", { userId: MASTER }));
  assert.equal(reply, renderTemplate(messages["cmd_bad_persona"] ?? "", { persona: "不存在", list: "1. 默认\n2. 傲娇" }));
  assert.deepEqual(bad.chats, {});
  assert.deepEqual(bad.events, ["conversationFor:" + GROUP, "enqueue:cmd:100", "drain"]);
});

test("主人 /切换人格：调用 onPersonaSwitched 刷新活跃人格 watch，异常仅告警不中断回执，未知人格不触发", async () => {
  const calls: Array<[string, string]> = [];
  const rig = makeRig({
    onPersonaSwitched: async (chatKey, persona) => {
      calls.push([chatKey, persona]);
    },
  });
  const ok = await rig.handler(makeMsg("/切换人格 傲娇", { userId: MASTER }));
  assert.equal(ok, renderTemplate(messages["cmd_switched"] ?? "", { persona: "傲娇" }));
  assert.deepEqual(calls, [[GROUP, "傲娇"]]);

  // 回调抛错不得中断已落库的切换回执
  const failing = makeRig({
    onPersonaSwitched: async () => {
      throw new Error("watch snapshot boom");
    },
  });
  const okAfterErr = await failing.handler(makeMsg("/切换人格 傲娇", { userId: MASTER }));
  assert.equal(okAfterErr, renderTemplate(messages["cmd_switched"] ?? "", { persona: "傲娇" }));
  assert.equal(failing.chats.personas?.[GROUP], "傲娇");
  assert.equal(lastOf(failing, "cmd:100").items?.[0], okAfterErr);

  // 未知人格不得触发 onPersonaSwitched
  const badCalls: Array<[string, string]> = [];
  const bad = makeRig({
    onPersonaSwitched: async (chatKey, persona) => {
      badCalls.push([chatKey, persona]);
    },
  });
  await bad.handler(makeMsg("/切换人格 不存在", { userId: MASTER }));
  assert.deepEqual(badCalls, []);
});

test("主人 /压缩：会话在途回 busy_reply 且不换页；空闲时经 compactWithGuard 回 cmd_compacted", async () => {
  const busy = makeRig({ busy: true });
  assert.equal(await busy.handler(makeMsg("/压缩", { userId: MASTER })), messages["busy_reply"]);
  assert.deepEqual(busy.events, ["conversationFor:" + GROUP, "enqueue:cmd:100", "drain"]);
  assert.deepEqual(lastOf(busy, "cmd:100").items, [messages["busy_reply"]]);

  const idle = makeRig();
  const compacted = await idle.handler(makeMsg("/压缩", { userId: MASTER }));
  assert.equal(compacted, renderTemplate(messages["cmd_compacted"] ?? "", { entries: "3", chars: "100", tokens: "50" }));
  assert.deepEqual(idle.events, ["conversationFor:" + GROUP, "compact", "enqueue:cmd:100", "drain"]);
});

test("主人 /评：已移除，落入 cmd_unknown 且回执不含 /评", async () => {
  const rig = makeRig();
  const result = await rig.handler(makeMsg("/评 好 干得好", { userId: MASTER }));
  assert.equal(result, renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/评" }));
  assert.doesNotMatch(messages["cmd_unknown"] ?? "", /\/评/);
  assert.equal(rig.appended.length, 0);
  assert.equal(rig.pending.entries.length, 0);
  assert.deepEqual(lastOf(rig, "cmd:100").items, [result]);
});

test("主人 /记忆：路由已移除（保留后台长期记忆内核），统一落入 cmd_unknown", async () => {
  const group = makeRig();
  const guided = await group.handler(makeMsg("/记忆", { userId: MASTER }));
  assert.equal(guided, renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/记忆" }));
  assert.deepEqual(group.memoryReplies, [], "/记忆 已从命令路由器移除，不调用 memoryCommandReply");
  assert.deepEqual(group.events, ["conversationFor:" + GROUP, "enqueue:cmd:100", "drain"]);

  const failed = makeRig({ publicize: "failed" });
  const rejected = await failed.handler(makeMsg("/记忆 同意 abc 公共", { userId: MASTER, chatKey: PRIVATE }));
  assert.equal(rejected, renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/记忆" }));
  assert.deepEqual(failed.memoryReplies, [], "未命中旧命令");
  assert.deepEqual(failed.events, ["conversationFor:" + PRIVATE, "enqueue:cmd:100", "drain"]);

  const ok = makeRig({ publicize: "ok" });
  assert.equal(await ok.handler(makeMsg("/记忆 同意 abc 公共", { userId: MASTER, chatKey: PRIVATE })), renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/记忆" }));
  assert.equal(ok.memoryReplies.length, 0);
  assert.equal(ok.events.includes("publicize:abc"), false);

  const privateTrack = makeRig({ publicize: "failed" });
  assert.equal(await privateTrack.handler(makeMsg("/记忆 同意 abc", { userId: MASTER, chatKey: PRIVATE })), renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/记忆" }));
  assert.equal(privateTrack.events.includes("publicize:abc"), false);
});

test("主人管理命令与未知指令：/人格、已移除旧命令（/查询可用人格、/开看图、/关看图）、/未知指令 都经 outbox 强引用回执（键 cmd:${id}）", async () => {
  const personas = makeRig();
  const listOut = await personas.handler(makeMsg("/人格", { userId: MASTER }));
  assert.ok(listOut?.includes("1. 默认") && listOut?.includes("2. 傲娇"));
  assert.deepEqual(lastOf(personas, "cmd:100").items, [listOut]);

  const legacyList = makeRig();
  assert.equal(await legacyList.handler(makeMsg("/查询可用人格", { userId: MASTER })), renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/查询可用人格" }));

  const off = makeRig();
  assert.equal(await off.handler(makeMsg("/关看图", { userId: MASTER })), renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/关看图" }));
  assert.equal(off.events.includes("setLookDisabled:true"), false);
  const on = makeRig();
  assert.equal(await on.handler(makeMsg("/开看图", { userId: MASTER })), renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/开看图" }));
  assert.equal(on.events.includes("setLookDisabled:false"), false);

  const unknown = makeRig();
  const reply = await unknown.handler(makeMsg("/未知指令", { userId: MASTER }));
  assert.equal(reply, renderTemplate(messages["cmd_unknown"] ?? "", { cmd: "/未知指令" }));
  const payload = lastOf(unknown, "cmd:100");
  assert.deepEqual(payload.items, [reply]);
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteId, "100");
  assert.equal(payload.quoteForce, true);
  assert.equal(unknown.enqueued.length, 1, "未知指令不补发开场白");

  // 非 `/` 开头的普通文本与纯占位 `/meta` 之外的任何消息都放行给闸前链路
  const pass = makeRig();
  assert.equal(await pass.handler(makeMsg("今天天气不错", { userId: MASTER })), null);
  assert.deepEqual(pass.events, []);
});

test("/new：仅主人且仅私聊可用；非主人静默、群聊拒绝对话零改动、在途回 busy_reply、私聊空闲做空 reset", async () => {
  // 1. 非主人（群聊或私聊）一律静默放行 null
  const nonMasterGroup = makeRig();
  assert.equal(await nonMasterGroup.handler(makeMsg("/new", { userId: 10001 })), null);
  assert.deepEqual(nonMasterGroup.events, []);
  const nonMasterPrivate = makeRig();
  assert.equal(await nonMasterPrivate.handler(makeMsg("/new", { userId: 10001, chatKey: PRIVATE })), null);
  assert.deepEqual(nonMasterPrivate.events, []);

  // 2. 主人在群聊发 /new：回 cmd_new_private_only，不调 reset、不 commit
  const group = makeRig();
  assert.equal(await group.handler(makeMsg("/new", { userId: MASTER, chatKey: GROUP })), messages["cmd_new_private_only"]);
  assert.deepEqual(group.events, ["conversationFor:" + GROUP, "enqueue:cmd:100", "drain"]);

  // 3. 主人私聊会话在途发 /new：回 busy_reply，不调 reset
  const busy = makeRig({ busy: true });
  assert.equal(await busy.handler(makeMsg("/new", { userId: MASTER, chatKey: PRIVATE })), messages["busy_reply"]);
  assert.deepEqual(busy.events, ["conversationFor:" + PRIVATE, "enqueue:cmd:100", "drain"]);

  // 4. 主人私聊空闲发 /new（含大小写 /New）：执行无 handoff 的干净 reset 并按私聊口径重写工具面
  const idle = makeRig();
  assert.equal(await idle.handler(makeMsg("/New", { userId: MASTER, chatKey: PRIVATE })), messages["cmd_new_ok"]);
  assert.deepEqual(idle.events, [
    "conversationFor:" + PRIVATE, "reset:clean", "commit", "sessionToolChangeFor:" + PRIVATE, "enqueue:cmd:100", "drain",
  ]);
  assert.deepEqual(lastOf(idle, "cmd:100").items, [messages["cmd_new_ok"]]);
});

test("/new 真实 openFish 闭环：清空私聊上下文，工具面按私聊口径保持全量，下一轮重建干净 baseline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-cmd-new-"));
  const mediaRoot = join(dir, "media");
  const workspaceRoot = join(dir, "ws");
  mkdirSync(mediaRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });

  const faux = fauxProvider({ provider: "test-faux" });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["旧会话收到"] }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
    fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: ["新会话你好"] }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const modelRef = { provider: faux.provider.id, modelId: faux.models[0]!.id };

  const outbox: string[] = [];
  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: modelRef,
    promptRoot: join(ROOT, "prompt"),
    mediaRoot,
    workspaceRoot,
    master: String(MASTER),
    chatKeyOf: () => PRIVATE,
    emit: async (_id, payload) => {
      outbox.push(...payload.items);
    },
    react: async () => {},
  });

  try {
    const conv = await fish.group(PRIVATE, undefined, "claude");
    await (await conv.submit({ type: "input", content: "第一轮旧私聊内容：暗号9527" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await fish.drain();

    const beforeView = await conv.context(BACKGROUND_CONTEXT);
    assert.ok(beforeView.messages.some((m) => JSON.stringify(m).includes("暗号9527")), "重置前应含旧对话");

    const handler = createCommandHandler({
      getFish: () => fish,
      ctx: BACKGROUND_CONTEXT,
      homeDir: dir,
      mediaRoot,
      master: String(MASTER),
      drawGroups: new Set(),
      conversationFor: async () => conv,
      drainLoop: async () => {
        await fish.drain();
      },
      scrubRecentMessage: () => {},
      getLocalDrawStore: () => ({ clear: () => {} }) as unknown as LocalDrawSessionStore,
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
    });

    const reply = await handler(makeMsg("/new", { userId: MASTER, chatKey: PRIVATE }));
    assert.equal(reply, messages["cmd_new_ok"]);

    const afterReset = await conv.context(BACKGROUND_CONTEXT);
    assert.equal(afterReset.messages.length, 0, "/new 后模型可见上下文必须完全清空（无剖面、无旧消息）");

    // 下一轮新消息提交：完全不包含旧会话暗号，且重新建立干净 baseline system
    await (await conv.submit({ type: "input", content: "全新一轮开始" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await fish.drain();
    const freshView = await conv.context(BACKGROUND_CONTEXT);
    assert.equal(freshView.messages.some((m) => JSON.stringify(m).includes("暗号9527")), false, "新会话绝不能残留旧暗号");
    assert.ok(freshView.messages.some((m) => m.role === "system"), "新会话首轮应重新生成干净 baseline system");
    assert.ok(freshView.messages.some((m) => JSON.stringify(m).includes("全新一轮开始")));
  } finally {
    await fish.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
