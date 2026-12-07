/**
 * src/commands/ 机械命令模块测试：
 * - /meta 识别与 PNG 元数据提取（Review Focus #4）；
 * - createCommandHandler 统一路由器的拦截顺序、权限矩阵、全部幂等键与 /切换人格 回执顺序
 *   （Review Focus #3 / #5），用最小 fake Fish + 注入的 draw 执行器做纯行为测试，不起真实 harness。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import { parseEvalCommand } from "../src/commands/eval.ts";
import type { runLocalDrawCommand, runLocalDrawDirectCommand } from "../src/commands/draw.ts";
import { IMAGE_REF_PATTERN, extractMetaReplyItems, isMetaCommand } from "../src/commands/meta.ts";
import type { Fish } from "../src/harness.ts";
import type { IncomingMessage } from "../src/qq/onebot.ts";
import type { RecentChatMessage } from "../src/qq/debounce.ts";
import type { LocalDrawSessionStore } from "../src/tools/draw/local-llm.ts";
import { ChatsDoc } from "../src/store.ts";
import { MemoryEvalEntry, type MemoryApprovalPreparation } from "../src/memory/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = loadPrompts(join(ROOT, "prompt")).messages;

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
    mentionsBot: false,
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
  const conv = { id: "c-1", context: async () => ({ entries: [] }) } as unknown as Conversation;
  const fish = {
    prompts: { messages },
    personas: ["默认", "傲娇"],
    openers: { 傲娇: "哼，来了啊" } as Record<string, string>,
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
  };

  return { events, enqueued, scrubs, chats, pending, appended, memoryReplies, mediaRoot, handler: createCommandHandler(deps) };
}

const lastOf = (rig: ReturnType<typeof makeRig>, key: string): Payload => {
  const hit = rig.enqueued.filter((item) => item.payload.key === key);
  assert.equal(hit.length, 1, `应恰好入队一条 key=${key}，实际 ${JSON.stringify(rig.enqueued.map((e) => e.payload.key))}`);
  return hit[0]!.payload;
};

test("parseEvalCommand：/评 好|差 <文字> 严格解析，方向必填、正文必填", () => {
  assert.deepEqual(parseEvalCommand("/评 好 很有梗"), { direction: "好", masterText: "很有梗" });
  assert.deepEqual(parseEvalCommand("  /评 差  太水了  "), { direction: "差", masterText: "太水了" });
  assert.equal(parseEvalCommand("/评 嗯"), undefined, "方向缺失不是 /评 指令");
  assert.equal(parseEvalCommand("/评 好"), undefined, "正文缺失不是 /评 指令");
  assert.equal(parseEvalCommand("/评价 好 a"), undefined, "命令名边界");
  assert.equal(parseEvalCommand("今天 /评 好 a"), undefined, "必须行首");
});

test("非主人 /评：群内回 eval_rejected（幂等键 eval-rej:${id}，强引用），私聊静默返回 null 且零入队", async () => {
  const rig = makeRig();
  const rejected = await rig.handler(makeMsg("/评 好 test"));
  assert.equal(rejected, messages["eval_rejected"]);
  const payload = lastOf(rig, "eval-rej:100");
  assert.deepEqual(payload.items, [messages["eval_rejected"]]);
  assert.equal(payload.quote, true);
  assert.equal(payload.quoteId, "100");
  assert.equal(payload.quoteForce, true);
  assert.equal(rig.enqueued.length, 1);
  assert.deepEqual(rig.events, ["conversationFor:" + GROUP, "enqueue:eval-rej:100", "drain"], "非主人 /评 不得进入 isMaster 闸后的任何通道");

  const silent = makeRig();
  assert.equal(await silent.handler(makeMsg("/评 好 test", { chatKey: PRIVATE })), null);
  assert.equal(silent.enqueued.length, 0);
  assert.deepEqual(silent.events, []);
});

test("非主人 /draw：DRAW_GROUPS 白名单群放行（scrub → 执行 → 发图，键 cmd-draw:${id}）；非白名单群返回 null 且零入队零 scrub", async () => {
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
  assert.deepEqual(rig.events, ["conversationFor:" + GROUP, "scrub", "enqueue:cmd-draw:100", "drain"]);
  const call = seen[0] as { deps: { drawEnabled: () => boolean; drawBackend: () => string; comfyUrl: string | undefined }; ctx: { sessionKey: string; bypass: unknown; command: unknown } };
  assert.equal(call.ctx.sessionKey, `${GROUP}:10001`, "群内 /draw 按人分会话");
  assert.deepEqual(call.ctx.command, { kind: "draw", text: "画一只猫" });
  assert.equal(call.ctx.bypass, null);
  assert.equal(call.deps.drawEnabled(), true);
  assert.equal(call.deps.drawBackend(), "anima");
  assert.equal(call.deps.comfyUrl, undefined);

  const denied = makeRig({ drawGroups: ["999"], runLocalDraw: async () => { throw new Error("非白名单群不得执行 /draw"); } });
  assert.equal(await denied.handler(makeMsg("/draw 画一只猫")), null);
  assert.equal(denied.enqueued.length, 0);
  assert.equal(denied.scrubs.length, 0);
  assert.deepEqual(denied.events, []);
});

test("bypass 剥离：splitBypass 的 stash / pstash / nstash 分别映射为 LocalDrawBypass 的 bypass / pbypass / nbypass", async () => {
  const seen: unknown[] = [];
  const rig = makeRig({ runLocalDraw: async (_deps, ctx) => { seen.push(ctx.bypass); return { text: "ok" }; } });
  const result = await rig.handler(makeMsg("/draw 画一只猫", { userId: MASTER }), { clean: "/draw 画一只猫", stash: "s", pstash: "p", nstash: "n" });
  assert.equal(result, "ok");
  assert.deepEqual(seen, [{ bypass: "s", pbypass: "p", nbypass: "n" }]);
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
  const result = await rig.handler(makeMsg("/切换人格 傲娇", { userId: MASTER }));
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
  const reply = await bad.handler(makeMsg("/切换人格 不存在", { userId: MASTER }));
  assert.equal(reply, renderTemplate(messages["cmd_bad_persona"] ?? "", { persona: "不存在", list: "默认、傲娇" }));
  assert.deepEqual(bad.chats, {});
  assert.deepEqual(bad.events, ["conversationFor:" + GROUP, "enqueue:cmd:100", "drain"]);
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

test("主人 /评（范围型）：同一提交写 fish.eval entry 与待审 patch，回执经 outbox（键 cmd:${id}）", async () => {
  const rig = makeRig();
  const result = await rig.handler(makeMsg("/评 好 很有梗", { userId: MASTER }));
  assert.equal(result, renderTemplate(messages["eval_receipt"] ?? "", {
    direction: "好评",
    type: "范围型",
    target: "今日发言 0 条（本会话） · 会话流水 0 条（含自己）",
  }));
  assert.deepEqual(rig.events, ["conversationFor:" + GROUP, "commit", "enqueue:cmd:100", "drain"]);
  assert.equal(rig.appended.length, 1);
  assert.equal(rig.appended[0]!.entry, MemoryEvalEntry, "评价事件写 fish.eval entry（书记性、不进模型上下文）");
  assert.equal((rig.appended[0]!.data as { direction: string }).direction, "好");
  assert.equal(rig.pending.entries.length, 1, "评价包进待审管道（未批准不落库）");
  assert.deepEqual(lastOf(rig, "cmd:100").items, [result]);

  // 指向型 /评（带非空 replyIds）：访问 SentmapDoc，未命中时降级并附 eval_unknown_target（防 import type 擦除 ReferenceError）
  const pointed = makeRig();
  const pointedResult = await pointed.handler(makeMsg("/评 差 这句跑偏了", { userId: MASTER, replyIds: ["m-99"] }));
  assert.match(pointedResult ?? "", /指向型/);
  assert.ok((pointedResult ?? "").includes(messages["eval_unknown_target"] ?? ""), "sentmap 未命中时应降级并附 eval_unknown_target");
  assert.equal(pointed.appended.length, 1);
  assert.equal((pointed.appended[0]!.data as { degraded?: boolean }).degraded, true);
});

test("主人 /记忆：群内只经 memoryCommandReply 回引导语；私聊公共批准先过 AI 脱敏，失败 fail closed 回 cmd_memory_publicize_failed", async () => {
  const group = makeRig();
  const guided = await group.handler(makeMsg("/记忆", { userId: MASTER }));
  assert.equal(guided, "[memory list]");
  assert.deepEqual(group.memoryReplies, [[GROUP, { kind: "list" }]], "群内 /记忆 无副作用，只经 memoryCommandReply 回引导语（不触发脱敏）");
  assert.deepEqual(group.events, ["conversationFor:" + GROUP, "memoryCommandReply", "enqueue:cmd:100", "drain"]);

  const failed = makeRig({ publicize: "failed" });
  const rejected = await failed.handler(makeMsg("/记忆 同意 abc 公共", { userId: MASTER, chatKey: PRIVATE }));
  assert.equal(rejected, renderTemplate(messages["cmd_memory_publicize_failed"] ?? "", { id: "abc" }));
  assert.deepEqual(failed.memoryReplies, [], "脱敏失败不得执行批准");
  assert.deepEqual(failed.events, ["conversationFor:" + PRIVATE, "publicize:abc", "enqueue:cmd:100", "drain"]);

  const ok = makeRig({ publicize: "ok" });
  assert.equal(await ok.handler(makeMsg("/记忆 同意 abc 公共", { userId: MASTER, chatKey: PRIVATE })), "[memory approve]");
  assert.equal(ok.memoryReplies.length, 1);
  assert.equal(ok.memoryReplies[0]!.length, 3, "脱敏通过的 preparation 随命令进入最终事务");
  assert.deepEqual(ok.memoryReplies[0]![1], { kind: "approve", id: "abc", track: "公共" });

  // 私有批准与群内批准都不触发脱敏
  const privateTrack = makeRig({ publicize: "failed" });
  assert.equal(await privateTrack.handler(makeMsg("/记忆 同意 abc", { userId: MASTER, chatKey: PRIVATE })), "[memory approve]");
  assert.equal(privateTrack.events.includes("publicize:abc"), false);
});

test("主人管理命令与未知指令：/查询可用人格、/开看图、/关看图、/未知指令 都经 outbox 强引用回执（键 cmd:${id}）", async () => {
  const personas = makeRig();
  assert.equal(await personas.handler(makeMsg("/查询可用人格", { userId: MASTER })), renderTemplate(messages["cmd_personas"] ?? "", { list: "默认、傲娇" }));
  assert.deepEqual(lastOf(personas, "cmd:100").items, [renderTemplate(messages["cmd_personas"] ?? "", { list: "默认、傲娇" })]);

  const off = makeRig();
  assert.equal(await off.handler(makeMsg("/关看图", { userId: MASTER })), messages["cmd_look_off"]);
  assert.ok(off.events.includes("setLookDisabled:true"));
  const on = makeRig();
  assert.equal(await on.handler(makeMsg("/开看图", { userId: MASTER })), messages["cmd_look_on"]);
  assert.ok(on.events.includes("setLookDisabled:false"));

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
