/**
 * Task 5：`/coding` 闸前命令处理器、唯一路由器接线与动态表情状态灯（Review Focus #5）。
 *
 *  - 权限：主人任意会话可用；非主人仅 QQ 平台 .env GROUPS 白名单群可用，微信群同 ID / 非白名单 QQ 群 / 私聊非主人一律静默 null；
 *  - 隔离与单飞：白名单命中后在首个 await 前同步 scrub → tryAcquireCodingLock → conversationFor；并发第二条回 coding_in_flight；
 *  - 子命令：/coding new|reset 重置并销毁沙盒（不扣冷却）；裸 /coding 有引用 / 附图放行，否则 usage_hint；
 *  - 双段出站：状态灯 托腮 → 闪电 → 茶 → OK，首段早发 -lead，卡片 -card，降级纯文本 -text；渲染器未配置 / 任何
 *    ScreenshotRenderError 优雅降级为保留换行的清洗纯文本；所有 fish.enqueue 绝不带 recordTranscript。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadPrompts } from "../src/prompt/index.ts";
import { createCommandHandler, type CommandHandlerDeps } from "../src/commands/index.ts";
import {
  CODING_STATUS_EMOJIS,
  codingCommandAllowed,
  isCodingCommandText,
  parseCodingCommand,
  resetSharedCodingCooldownForTest,
  resetSharedCodingInFlightForTest,
  runCodingCommand,
  sharedCodingCooldown,
  sharedCodingInFlight,
  type CodingHostDeps,
} from "../src/commands/coding.ts";
import type { CodingPhase, RunCodingTurnInput, RunCodingTurnResult } from "../src/coding/runner.ts";
import { CodingSessionStore } from "../src/coding/session-store.ts";
import { DEFAULT_CODING_CONFIG } from "../src/fish-config.ts";
import { createScreenshotCooldown } from "../src/screenshot/cooldown.ts";
import { ScreenshotRenderError } from "../src/screenshot/client.ts";
import { resolveQqEmojiInput } from "../src/screenshot/faces.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { Fish } from "../src/harness.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = loadPrompts(join(ROOT, "prompt")).messages;

const MASTER = "10001";
const GROUP = "qq:group:123";
const OTHER_GROUP = "qq:group:456";
const PRIVATE = "qq:private:20001";
const WECHAT_GROUP = "wechat:group:123";

function makeMsg(text: string, over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    chatKey: GROUP,
    platform: "qq",
    kind: "group",
    groupId: "123",
    userId: "20001",
    nickname: "群友甲",
    text,
    mentionsBot: false,
    images: [],
    replyIds: [],
    messageId: "m1",
    ...over,
  } as ChannelMessage;
}

interface Script {
  readonly result?: Partial<RunCodingTurnResult>;
  readonly phases?: readonly CodingPhase[];
  readonly lead?: string;
  readonly error?: string;
}

interface RigOptions {
  master?: string;
  codingGroups?: string[];
  config?: Partial<typeof DEFAULT_CODING_CONFIG>;
  script?: Script;
  render?: (() => Promise<{ mediaRef: string }>) | "throw" | "unconfigured";
  now?: () => number;
  /** 让 conversationFor 悬而未决（deferred），用于单飞顺序验证。 */
  deferConversationFor?: boolean;
  /** 让首次 conversationFor 抛异常（之后恢复正常），用于验证单飞锁不因取会话失败而泄漏。 */
  rejectConversationFor?: boolean;
}

function makeRig(options: RigOptions = {}) {
  resetSharedCodingInFlightForTest();
  const clock = options.now ?? Date.now;
  resetSharedCodingCooldownForTest(clock);
  const events: string[] = [];
  const enqueued: OutboundPayload[] = [];
  const scrubs: unknown[][] = [];
  const reacts: Array<{ chatKey: string; messageId: string; emojiId: string }> = [];
  const destroyed: string[] = [];
  const turnInputs: RunCodingTurnInput[] = [];
  const renderCalls: unknown[] = [];
  const usageCalls: Array<{ chatKey: string; entries: readonly unknown[]; label: string }> = [];
  const mediaRoot = "/tmp/yg-coding-media";

  const store = new CodingSessionStore({ now: clock, onDestroyScope: (key) => void destroyed.push(key) });
  const script = options.script ?? {};
  const runCodingTurn = async (input: RunCodingTurnInput): Promise<RunCodingTurnResult> => {
    events.push("runCodingTurn");
    turnInputs.push(input);
    for (const phase of script.phases ?? ["thinking", "tooling"]) await input.onPhase?.(phase);
    if (script.lead !== undefined && input.onLeadParagraph) await input.onLeadParagraph(script.lead);
    const fullMarkdown = script.result?.fullMarkdown ?? "```rust\nfn main() {}\n```\n\n结论：锁顺序反转。";
    const lead = script.lead;
    return {
      status: "ok",
      fullMarkdown,
      sanitizedPlainText: script.result?.sanitizedPlainText ?? (lead ? `${lead}\n\n结论：锁顺序反转。` : fullMarkdown),
      ...(lead !== undefined ? { leadSentText: lead } : {}),
      shouldRenderCard: script.result?.shouldRenderCard ?? true,
      inlineImages: script.result?.inlineImages ?? {},
      verifiedUrls: [],
      appendedMessages: [{ role: "user", content: input.prompt, timestamp: 0 }] as Message[],
      activeModel: { provider: "p", modelId: "m" },
      usage: [{ provider: "p", model: "m", input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }],
      steps: 1,
      ...(script.error ? { status: "failed" as const, error: script.error } : {}),
      ...script.result,
    };
  };
  const renderOption = options.render ?? (async () => ({ mediaRef: "screenshots/1-abc.png" }));
  const renderMarkdownCard = renderOption === "unconfigured"
    ? undefined
    : async (payload: unknown, signal?: AbortSignal) => {
        renderCalls.push({ payload, signal });
        if (renderOption === "throw") throw new ScreenshotRenderError("screenshot_renderer_unauthorized");
        return renderOption(payload, signal);
      };

  const conv = { id: "c-1" } as unknown as Conversation;
  let releaseConversation!: () => void;
  const gate = options.deferConversationFor ? new Promise<void>((resolve) => { releaseConversation = resolve; }) : undefined;
  let conversationForCalls = 0;
  const fish = {
    prompts: { messages },
    enqueue: async (id: string, payload: OutboundPayload) => {
      assert.ok(!("recordTranscript" in payload), "fish.enqueue 绝不传 recordTranscript");
      events.push(`enqueue:${payload.key}`);
      enqueued.push(payload);
    },
  } as unknown as Fish;

  const coding: CodingHostDeps = {
    config: () => ({ ...DEFAULT_CODING_CONFIG, ...options.config }),
    store,
    candidatesOf: () => [{ provider: "p", modelId: "m" }],
    models: { getModel: () => ({}), streamSimple: () => { throw new Error("不该调模型"); } } as never,
    mediaRoot,
    runCodingTurn,
    ...(renderMarkdownCard ? { renderMarkdownCard } : {}),
    reactToMessage: async (chatKey, messageId, emojiId) => {
      reacts.push({ chatKey, messageId, emojiId });
      events.push(`react:${emojiId}`);
    },
    recordUsage: (chatKey, entries, label) => void usageCalls.push({ chatKey, entries, label }),
    inFlight: new Set<string>(),
    cooldown: sharedCodingCooldown(),
    now: clock,
  };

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
    codingGroups: new Set(options.codingGroups ?? ["123"]),
    coding,
    conversationFor: async (chatKey: string) => {
      events.push(`conversationFor:${chatKey}`);
      conversationForCalls += 1;
      if (options.rejectConversationFor && conversationForCalls === 1) throw new Error("conversation_for_failed");
      // 只悬住第一条（在途的首任务）：后续调用立即返回，模拟判忙路径「await conversationFor 后回执」
      if (gate && conversationForCalls === 1) await gate;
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
    drawRemoteAbort: () => new AbortController(),
    workingTextOf: () => "",
    drawStageTextOf: () => "",
    mediaRoot,
    setLookDisabled: () => undefined,
    conversationBusy: () => false,
    compactWithGuard: async () => ({ compacted: true, entries: 0, chars: 0, tokens: 0 }),
  };
  return {
    events,
    enqueued,
    scrubs,
    reacts,
    destroyed,
    turnInputs,
    renderCalls,
    usageCalls,
    store,
    handler: createCommandHandler(deps),
    releaseConversation: () => releaseConversation(),
  };
}

const keysOf = (rig: ReturnType<typeof makeRig>): string[] => rig.enqueued.map((p) => String(p.key));

/* ───────────── 解析与权限 ───────────── */

test("parseCodingCommand：识别 /coding、/coding new、/coding reset，兼容 [图片 ...] 占位符、引用 @ 前缀与 @鱼 前缀；不支持 stop", () => {
  assert.deepEqual(parseCodingCommand("/coding 看看这段为什么死锁"), { kind: "ask", prompt: "看看这段为什么死锁" });
  assert.deepEqual(parseCodingCommand("/coding"), { kind: "empty" });
  assert.deepEqual(parseCodingCommand("  /coding   "), { kind: "empty" });
  assert.deepEqual(parseCodingCommand("/coding new"), { kind: "reset" });
  assert.deepEqual(parseCodingCommand("/CODING reset"), { kind: "reset" });
  assert.deepEqual(parseCodingCommand("/coding stop"), { kind: "ask", prompt: "stop" }, "不支持 stop：当普通提问");
  assert.deepEqual(parseCodingCommand("/coding2 x"), null);
  assert.deepEqual(parseCodingCommand("hello /coding"), null);
  assert.deepEqual(parseCodingCommand("/codingx"), null);
  assert.deepEqual(parseCodingCommand("[图片 inbound/a.png] /coding 分析报错"), { kind: "ask", prompt: "分析报错" });
  assert.deepEqual(parseCodingCommand("@群友乙(20002) /coding 看看", "20002"), { kind: "ask", prompt: "看看" }, "引用回复自动 @ 被引作者：精确匹配才剥离");
  assert.deepEqual(parseCodingCommand("@路人 /coding 看看", "20002"), null, "普通 @某人 /coding 不算本命令");
  assert.deepEqual(parseCodingCommand("@鱼 /coding 看看", undefined, true), { kind: "ask", prompt: "看看" }, "@鱼 前缀（mentionsBot）剥离");
  assert.deepEqual(parseCodingCommand("@鱼 /coding 看看", undefined, false), null, "没 @ 鱼却以 @ 开头：不算本命令");
  assert.deepEqual(parseCodingCommand("@鱼 [图片 inbound/a.png] /coding", undefined, true), { kind: "empty" }, "@鱼 前缀 + 图片占位符 + 裸命令");
  assert.deepEqual(parseCodingCommand("[图片 inbound/a.png] @鱼 /coding 分析", undefined, true), { kind: "ask", prompt: "分析" }, "图片占位符 + @鱼 前缀同时存在");
  assert.equal(isCodingCommandText("/coding x"), true);
  assert.equal(isCodingCommandText("/codingx"), false);
});

test("codingCommandAllowed：主人任意会话 true；非主人仅 QQ 平台且群号 ∈ codingGroups；微信群同 ID / 私聊 / 未知平台一律 false", () => {
  const groups = new Set(["123"]);
  assert.equal(codingCommandAllowed(makeMsg("/coding", { userId: MASTER, chatKey: PRIVATE, kind: "private", groupId: undefined }), MASTER, groups), true, "主人私聊");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { userId: MASTER, chatKey: OTHER_GROUP, groupId: "456" }), MASTER, groups), true, "主人任意群");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { chatKey: WECHAT_GROUP, platform: "wechat" }), { qq: MASTER, wechat: "20001" }, groups), true, "多平台主人在微信群");
  assert.equal(codingCommandAllowed(makeMsg("/coding"), MASTER, groups), true, "白名单群友");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { chatKey: OTHER_GROUP, groupId: "456" }), MASTER, groups), false, "非白名单群");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { chatKey: PRIVATE, kind: "private", groupId: undefined }), MASTER, groups), false, "私聊非主人");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { chatKey: WECHAT_GROUP, platform: "wechat", userId: MASTER }), MASTER, groups), false, "微信群同 ID：QQ 主人号在微信群不算主人，且非 QQ 平台");
  assert.equal(codingCommandAllowed(makeMsg("/coding"), MASTER, new Set()), false, "空白名单 fail-closed");
  assert.equal(codingCommandAllowed(makeMsg("/coding"), MASTER, undefined), false, "未注入白名单 fail-closed");
  assert.equal(codingCommandAllowed(makeMsg("/coding", { chatKey: "unknown:group:123", platform: "qq" as never }), MASTER, groups), false, "未知平台 fail-closed");
});

/* ───────────── Review Focus #5：路由器权限、隔离与单飞 ───────────── */

test("Review Focus #5：非主人非白名单 / 私聊非主人 / 微信群同 ID 发 /coding 一律静默 null（不调模型、不剔 recent、不回执、不取会话）", async () => {
  for (const [msg, label] of [
    [makeMsg("/coding 看看", { chatKey: OTHER_GROUP, groupId: "456" }), "非白名单 QQ 群"],
    [makeMsg("/coding 看看", { chatKey: PRIVATE, kind: "private", groupId: undefined }), "私聊非主人"],
    [makeMsg("/coding 看看", { chatKey: WECHAT_GROUP, platform: "wechat" }), "微信群同 ID"],
    [makeMsg("[图片 inbound/a.png] /coding 分析报错", { chatKey: WECHAT_GROUP, platform: "wechat", images: [{ ref: "inbound/a.png" } as never] }), "微信群带图"],
    [makeMsg("@鱼 /coding 看看", { chatKey: OTHER_GROUP, groupId: "456", mentionsBot: true }), "非白名单群 @鱼"],
  ] as const) {
    const rig = makeRig();
    assert.equal(await rig.handler(msg), null, label);
    assert.deepEqual(rig.events, [], `${label}：零副作用`);
    assert.equal(rig.turnInputs.length, 0);
  }
});

test("Review Focus #5：主人在私聊与任意群可用；白名单群友 @鱼 /coding 与 [图片 ...] /coding 可用；命中即同步 scrub", async () => {
  const cases: Array<[ChannelMessage, string]> = [
    [makeMsg("/coding 为什么死锁", { userId: MASTER, chatKey: PRIVATE, kind: "private", groupId: undefined }), "主人私聊"],
    [makeMsg("/coding 为什么死锁", { userId: MASTER, chatKey: OTHER_GROUP, groupId: "456" }), "主人非白名单群"],
    [makeMsg("@鱼 /coding 看看", { mentionsBot: true }), "白名单群友 @鱼"],
    [makeMsg("[图片 inbound/a.png] /coding 分析报错", { images: [{ ref: "inbound/a.png" } as never] }), "带图占位符"],
  ];
  for (const [msg, label] of cases) {
    const rig = makeRig();
    const out = await rig.handler(msg);
    assert.notEqual(out, null, label);
    assert.equal(rig.scrubs.length, 1, `${label}：同步剔除 recent 一次`);
    assert.equal(rig.scrubs[0]![0], msg.chatKey);
    assert.equal(rig.turnInputs.length, 1, `${label}：调了运行器`);
    assert.equal(rig.turnInputs[0]!.chatKey, msg.chatKey);
    assert.equal(rig.turnInputs[0]!.prompt.startsWith("为什么死锁") || rig.turnInputs[0]!.prompt === "看看" || rig.turnInputs[0]!.prompt === "分析报错", true);
  }
  const withImage = makeRig();
  await withImage.handler(makeMsg("[图片 inbound/a.png] /coding 分析报错", { images: [{ ref: "inbound/a.png" } as never] }));
  assert.deepEqual(withImage.turnInputs[0]!.ownImages, ["inbound/a.png"]);
});

test("Review Focus #5：严格顺序 scrub → acquire → conversationFor；首条悬在 conversationFor 时第二条 /coding 与 /coding new 立即判忙回 coding_in_flight，不污染在途会话", async () => {
  const rig = makeRig({ deferConversationFor: true });
  const first = rig.handler(makeMsg("/coding 第一问", { messageId: "m1" }));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(rig.events, ["scrub", `conversationFor:${GROUP}`], "scrub 在首个 await 之前同步完成");

  const second = await rig.handler(makeMsg("/coding 第二问", { messageId: "m2" }));
  assert.equal(second, messages["coding_in_flight"]);
  assert.deepEqual(rig.enqueued[0]!.items, [messages["coding_in_flight"]]);
  assert.match(String(rig.enqueued[0]!.key), /^cmd-coding-inflight:/);
  assert.equal(rig.scrubs.length, 2, "第二条命令同样同步剔除 recent（命令原文不进云端）");
  assert.equal(rig.store.size(), 0, "判忙路径不碰 CodingSessionStore");

  const resetWhileBusy = await rig.handler(makeMsg("/coding new", { messageId: "m3" }));
  assert.equal(resetWhileBusy, messages["coding_in_flight"]);
  assert.equal(rig.destroyed.length, 0, "判忙的 /coding new 不销毁在途会话的沙盒");

  rig.releaseConversation();
  const out = await first;
  assert.notEqual(out, null);
  assert.equal(rig.turnInputs.length, 1, "只有第一条真的跑了");
  assert.equal(rig.store.size(), 1);
  assert.equal(rig.store.prepareTurn(GROUP, 60_000).turnCount, 1, "在途会话历史完好");

  // 首条结束后锁已释放：下一条不再判忙
  const rig2 = makeRig({ deferConversationFor: true });
  const a = rig2.handler(makeMsg("/coding a", { messageId: "m1" }));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await rig2.handler(makeMsg("/coding b", { messageId: "m2" })), messages["coding_in_flight"]);
  rig2.releaseConversation();
  await a;
  rig2.releaseConversation = () => undefined;
  const rig3 = makeRig();
  assert.notEqual(await rig3.handler(makeMsg("/coding c", { messageId: "m9" })), null);
  void resetSharedCodingInFlightForTest();
});

/* ───────────── 子命令与边界 ───────────── */

test("/coding new 与 /coding reset：清空历史、销毁沙盒作用域、回 coding_reset_done，不扣冷却、不调模型", async () => {
  const rig = makeRig();
  await rig.handler(makeMsg("/coding 先问一句", { messageId: "m1" }));
  assert.equal(rig.store.size(), 1);
  const scopeKey = [...rig.destroyed];
  assert.deepEqual(scopeKey, [], "正常回合不销毁");

  const rig2 = makeRig();
  await rig2.handler(makeMsg("/coding 先问一句", { messageId: "m1" }));
  const out = await rig2.handler(makeMsg("/coding new", { messageId: "m2" }));
  assert.equal(out, messages["coding_reset_done"]);
  assert.deepEqual(rig2.enqueued.at(-1)!.items, [messages["coding_reset_done"]]);
  assert.equal(rig2.store.size(), 0, "历史已清空");
  assert.equal(rig2.destroyed.length, 1, "旧沙盒作用域被销毁");
  assert.match(rig2.destroyed[0]!, /^coding:qq:group:123:\d+$/);
  assert.equal(rig2.turnInputs.length, 1, "reset 不调模型");
  assert.equal(rig2.renderCalls.length, 1, "reset 不渲染");
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 30), 30, "reset 不新开冷却窗口，也不回滚首条非主人已占的窗口");
  const resetAlias = makeRig();
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 30), 0, "没有任何提问时 reset 不占冷却");
  assert.equal(await resetAlias.handler(makeMsg("/coding reset", { messageId: "m2" })), messages["coding_reset_done"]);
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 30), 0, "reset 本身不扣冷却");
});

test("裸 /coding：有引用消息或附图时正常放行分析；既无正文又无引用 / 附图回 coding_usage_hint（不扣冷却、不调模型）", async () => {
  const quoted = makeMsg("/coding", { quoted: { id: "q1", userId: "5", nickname: "乙", text: "这段代码为什么 panic", images: [] } as never });
  const rig = makeRig();
  const out = await rig.handler(quoted);
  assert.notEqual(out, null);
  assert.equal(rig.turnInputs.length, 1);
  assert.equal(rig.turnInputs[0]!.quoted?.text, "这段代码为什么 panic");
  assert.equal(rig.turnInputs[0]!.prompt.length > 0, true, "无正文时给模型一句最小任务说明");

  const withImage = makeRig();
  await withImage.handler(makeMsg("/coding", { images: [{ ref: "inbound/a.png" } as never] }));
  assert.equal(withImage.turnInputs.length, 1);
  assert.deepEqual(withImage.turnInputs[0]!.ownImages, ["inbound/a.png"]);

  const bare = makeRig();
  const hint = await bare.handler(makeMsg("/coding", { messageId: "m0" }));
  assert.equal(hint, messages["coding_usage_hint"]);
  assert.deepEqual(bare.enqueued.map((p) => p.items[0]), [messages["coding_usage_hint"]]);
  assert.equal(bare.turnInputs.length, 0);
  assert.equal(bare.store.size(), 0);
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 30), 0);
});

test("非主人受 coding.cooldownSeconds 冷却（主人豁免）；执行失败回滚冷却；coding.enabled=false 回 coding_disabled", async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const rig = makeRig({ now, config: { cooldownSeconds: 60 } });
  await rig.handler(makeMsg("/coding 一", { messageId: "m1" }));
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 60), 60, "非主人成功后计入冷却");
  clock += 10_000;
  const cooled = await rig.handler(makeMsg("/coding 二", { messageId: "m2" }));
  assert.equal(cooled, messages["coding_cooldown"].replace("{{seconds}}", "50"));
  assert.equal(rig.turnInputs.length, 1, "冷却期内不调模型");

  const masterRig = makeRig({ now, config: { cooldownSeconds: 60 } });
  await masterRig.handler(makeMsg("/coding 一", { messageId: "m1", userId: MASTER }));
  await masterRig.handler(makeMsg("/coding 二", { messageId: "m2", userId: MASTER }));
  assert.equal(masterRig.turnInputs.length, 2, "主人豁免冷却");
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 60), 0, "主人不占群友的冷却窗口");

  const failRig = makeRig({ now, script: { error: "timeout" } });
  const failed = await failRig.handler(makeMsg("/coding 一", { messageId: "m1" }));
  assert.equal(failed, messages["coding_failed"].replace("{{reason}}", messages["coding_reason_timeout"]));
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 60), 0, "执行失败回滚冷却");
  assert.equal(failRig.store.size(), 1, "会话已 prepare（空历史）");
  assert.equal(failRig.store.prepareTurn(GROUP, 60_000).turnCount, 0, "失败不写历史");

  const disabled = makeRig({ config: { enabled: false } });
  const out = await disabled.handler(makeMsg("/coding x", { messageId: "m1" }));
  assert.equal(out, messages["coding_disabled"]);
  assert.equal(disabled.turnInputs.length, 0);
  assert.equal(sharedCodingCooldown().remainingSeconds("123", 30), 0);
});

test("阶段③ F-1ad9e1ef6350：conversationFor 抛异常时单飞锁立即释放（try/finally 覆盖取会话），同 chatKey 下一条 /coding 不再被判忙", async () => {
  resetSharedCodingInFlightForTest();
  const rig = makeRig({ rejectConversationFor: true });
  await assert.rejects(rig.handler(makeMsg("/coding 第一问", { messageId: "m1" })), /conversation_for_failed/, "异常原样透出，不被吞成静默");
  assert.equal(sharedCodingInFlight().has(GROUP), false, "取会话失败也必须释放锁，不泄漏");
  assert.equal(rig.turnInputs.length, 0, "异常发生在取会话：运行器没跑");
  assert.deepEqual(rig.enqueued, [], "异常路径零入队");
  assert.deepEqual(rig.reacts, [], "异常路径不贴状态灯");

  const out = await rig.handler(makeMsg("/coding 第二问", { messageId: "m2" }));
  assert.notEqual(out, messages["coding_in_flight"], "同 chatKey 的下一条不再判忙");
  assert.equal(rig.turnInputs.length, 1, "第二条正常进入运行器");
  assert.equal(sharedCodingInFlight().has(GROUP), false, "正常收口后锁同样释放");
});

/* ───────────── 双段出站与降级 ───────────── */

test("长代码块回答：状态灯依次 托腮 → 闪电 → 茶 → OK，首段以 -lead 早发，完整 Markdown 渲染后以 media=screenshots/... 的 -card 入队", async () => {
  const rig = makeRig({ script: { lead: "核心结论：锁顺序反转。", phases: ["thinking", "tooling"] } });
  const out = await rig.handler(makeMsg("/coding 为什么死锁", { messageId: "m1" }));
  assert.equal(out, "[coding]");
  assert.deepEqual(rig.reacts.map((r) => r.emojiId), [
    resolveQqEmojiInput(CODING_STATUS_EMOJIS.thinking)!.id,
    resolveQqEmojiInput(CODING_STATUS_EMOJIS.tooling)!.id,
    resolveQqEmojiInput(CODING_STATUS_EMOJIS.rendering)!.id,
    resolveQqEmojiInput(CODING_STATUS_EMOJIS.done)!.id,
  ]);
  assert.deepEqual(rig.reacts.map((r) => r.emojiId), ["212", "54", "171", "124"], "标准 QQ 表情 id");
  assert.ok(rig.reacts.every((r) => r.chatKey === GROUP && r.messageId === "m1"));
  assert.deepEqual(keysOf(rig), [`cmd-coding:${GROUP}:m1-lead`, `cmd-coding:${GROUP}:m1-card`]);
  assert.deepEqual(rig.enqueued[0]!.items, ["核心结论：锁顺序反转。"]);
  assert.equal(rig.enqueued[0]!.quote, true, "首段引用命令消息");
  assert.deepEqual(rig.enqueued[1]!.items, []);
  assert.equal(rig.enqueued[1]!.media, "screenshots/1-abc.png");
  assert.equal(rig.enqueued[1]!.quote, false);
  assert.equal(rig.enqueued[1]!.quoteId, "m1");
  assert.equal(rig.renderCalls.length, 1);
  const payload = (rig.renderCalls[0] as { payload: { markdown: string; theme: string; images: unknown } }).payload;
  assert.match(payload.markdown, /fn main/);
  assert.equal(payload.theme, "dark", "卡片主题取 coding.defaultTheme");
  assert.deepEqual(payload.images, {});
  assert.equal(rig.usageCalls.length, 1);
  assert.equal(rig.usageCalls[0]!.label, "coding");
  assert.equal(rig.store.prepareTurn(GROUP, 60_000).turnCount, 1, "成功回合写回历史");
  assert.ok(rig.events.indexOf("react:212") < rig.events.indexOf("runCodingTurn") || rig.events.indexOf("react:212") >= 0);
});

test("阶段③ F-0cfc5b00efc9：渲染卡片入参 Markdown 先过 verifiedUrls 白名单：幻觉 URL 不进渲染端，沙盒产图相对路径 / 代码块 / 已核验 Markdown 链接完整保留", async () => {
  const fullMarkdown = [
    "结论：锁顺序反转。",
    "",
    "[文档](https://verified.example/doc) 与 [幻觉](https://hallucinated.example/bug)",
    "",
    "![图](plot.png)",
    "",
    "```rust",
    "fn main() {}",
    "```",
  ].join("\n");
  const rig = makeRig({ script: { result: { fullMarkdown, verifiedUrls: ["https://verified.example/doc"] }, phases: ["thinking"] } });
  const out = await rig.handler(makeMsg("/coding 为什么死锁", { messageId: "m1" }));
  assert.equal(out, "[coding]");
  assert.equal(rig.renderCalls.length, 1);
  const payload = (rig.renderCalls[0] as { payload: { markdown: string; images: unknown } }).payload;
  assert.doesNotMatch(payload.markdown, /hallucinated\.example/, "未核验的第三方 URL 不进渲染端");
  assert.match(payload.markdown, /\[文档\]\(https:\/\/verified\.example\/doc\)/, "已核验链接的 Markdown 链接完整保留（含闭合括号）");
  assert.match(payload.markdown, /!\[图\]\(plot\.png\)/, "沙盒产图相对路径原样保留");
  assert.match(payload.markdown, /```rust\nfn main\(\) \{\}\n```/, "代码块结构原样保留");
  assert.deepEqual(payload.images, {});
});

test("简短纯文本回答（shouldRenderCard=false）：首段未早发则直接发 -text；首段已覆盖全文则不重复发第二条，零渲染请求", async () => {
  const rig = makeRig({ script: { result: { fullMarkdown: "短回答：就是这样。", sanitizedPlainText: "短回答：就是这样。", shouldRenderCard: false }, phases: ["thinking"] } });
  const out = await rig.handler(makeMsg("/coding 短问", { messageId: "m1" }));
  assert.equal(out, "短回答：就是这样。");
  assert.deepEqual(keysOf(rig), [`cmd-coding:${GROUP}:m1-text`]);
  assert.deepEqual(rig.enqueued[0]!.items, ["短回答：就是这样。"]);
  assert.equal(rig.renderCalls.length, 0, "不渲染");

  const covered = makeRig({ script: { lead: "短回答：就这样。", result: { fullMarkdown: "短回答：就这样。", sanitizedPlainText: "短回答：就这样。", shouldRenderCard: false }, phases: ["thinking"] } });
  const out2 = await covered.handler(makeMsg("/coding 短问", { messageId: "m1" }));
  assert.equal(out2, "[coding]");
  assert.deepEqual(keysOf(covered), [`cmd-coding:${GROUP}:m1-lead`], "首段已覆盖全文：不重复发第二条");
  assert.equal(covered.renderCalls.length, 0);
  assert.deepEqual(covered.reacts.map((r) => r.emojiId), ["212", "124"], "状态灯仍正常收口");
});

test("降级：RENDERER_URL 未配置或 renderMarkdownCard 抛任何 ScreenshotRenderError（除外部 abort）→ 发保留换行缩进的清洗纯文本；首段已发只补发剩余正文", async () => {
  const plain = "核心结论。\n\n```rust\nfn main() {\n    println!(1);\n}\n```";
  for (const render of ["unconfigured", "throw"] as const) {
    const rig = makeRig({ render, script: { lead: "核心结论。", result: { fullMarkdown: plain, sanitizedPlainText: plain }, phases: ["thinking", "tooling"] } });
    const out = await rig.handler(makeMsg("/coding 为什么死锁", { messageId: "m1" }));
    assert.equal(out, "[coding]");
    assert.deepEqual(keysOf(rig), [`cmd-coding:${GROUP}:m1-lead`, `cmd-coding:${GROUP}:m1-text`], `render=${render}`);
    assert.equal(rig.enqueued[1]!.items[0], "```rust\nfn main() {\n    println!(1);\n}\n```", "只补发剩余正文，保留换行与缩进");
    assert.equal(rig.renderCalls.length, render === "throw" ? 1 : 0);
    assert.deepEqual(rig.reacts.map((r) => r.emojiId), render === "throw" ? ["212", "54", "171", "124"] : ["212", "54", "124"], "降级时状态灯仍收口到 done（未配置渲染器不经 rendering）");
  }
  for (const code of ["screenshot_renderer_timeout", "screenshot_renderer_unauthorized", "screenshot_renderer_too_large", "screenshot_renderer_bad_png", "screenshot_renderer_http_429", "screenshot_renderer_http_503"]) {
    const rig = makeRig({ render: (async () => { throw new ScreenshotRenderError(code); }) as never, script: { result: { fullMarkdown: plain, sanitizedPlainText: plain }, phases: ["thinking"] } });
    const out = await rig.handler(makeMsg("/coding x", { messageId: "m1" }));
    assert.equal(out, plain, `${code}：降级发全文（无首段时单条 -text 原样返回）`);
    assert.equal(rig.enqueued.at(-1)!.items[0], plain, `${code}：降级发全文`);
    assert.match(String(rig.enqueued.at(-1)!.key), /-text$/);
  }
  // 渲染期间外部 abort：零入队
  resetSharedCodingCooldownForTest();
  const abort = new AbortController();
  const abortedOut = await runCodingCommand(
    { msg: makeMsg("/coding x", { messageId: "m1" }), conv: { id: "c" } as never, command: { kind: "ask", prompt: "x" }, signal: abort.signal },
    {
      getFish: () => ({ prompts: { messages }, enqueue: async () => { assert.fail("abort 后不得入队"); } }) as unknown as Fish,
      drainLoop: async () => undefined,
      master: MASTER,
      config: () => DEFAULT_CODING_CONFIG,
      store: new CodingSessionStore(),
      candidatesOf: () => [],
      models: {} as never,
      mediaRoot: "/tmp/x",
      runCodingTurn: async () => ({ status: "ok", fullMarkdown: "```js\n```", sanitizedPlainText: "```js\n```", shouldRenderCard: true, inlineImages: {}, verifiedUrls: [], appendedMessages: [], usage: [], steps: 0 }),
      renderMarkdownCard: (async () => { abort.abort(); throw new ScreenshotRenderError("screenshot_renderer_aborted"); }) as never,
    },
  );
  assert.equal(abortedOut, "[coding-aborted]");
});

test("表情状态灯：平台无 react 能力或调用失败时静默忽略，不影响回答出站", async () => {
  resetSharedCodingCooldownForTest();
  const out = await runCodingCommand(
    { msg: makeMsg("/coding x", { messageId: "m1" }), conv: { id: "c" } as never, command: { kind: "ask", prompt: "x" } },
    {
      getFish: () => ({ prompts: { messages }, enqueue: async () => undefined }) as unknown as Fish,
      drainLoop: async () => undefined,
      master: MASTER,
      config: () => DEFAULT_CODING_CONFIG,
      store: new CodingSessionStore(),
      candidatesOf: () => [],
      models: {} as never,
      mediaRoot: "/tmp/x",
      runCodingTurn: async (input) => {
        await input.onPhase?.("thinking");
        return { status: "ok", fullMarkdown: "短回答", sanitizedPlainText: "短回答", shouldRenderCard: false, inlineImages: {}, verifiedUrls: [], appendedMessages: [], usage: [], steps: 0 };
      },
      reactToMessage: async () => { throw new Error("platform_unsupported_react"); },
    },
  );
  assert.equal(out, "短回答");
});

test("闲置到期自动开新帖并销毁旧作用域；历史跨回合累积给运行器", async () => {
  let clock = 1_000_000;
  const rig = makeRig({ now: () => clock, config: { idleResetMinutes: 30 } });
  await rig.handler(makeMsg("/coding 一", { messageId: "m1" }));
  clock += 10 * 60_000;
  await rig.handler(makeMsg("/coding 二", { messageId: "m2" }));
  assert.equal(rig.turnInputs[1]!.history.length, 1, "未闲置到期：带上一轮历史");
  assert.deepEqual(rig.destroyed, []);
  clock += 31 * 60_000;
  await rig.handler(makeMsg("/coding 三", { messageId: "m3" }));
  assert.equal(rig.turnInputs[2]!.history.length, 0, "闲置到期：新帖空历史");
  assert.equal(rig.destroyed.length, 1, "旧作用域被销毁");
  assert.notEqual(rig.turnInputs[2]!.scopeKey, rig.turnInputs[1]!.scopeKey);
});
