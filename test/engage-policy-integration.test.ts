/**
 * 群聊发言策略中间件接入自由拍流水线（Spec §4 / Plan Task 5，Review Focus #4）：
 *  - mergeSkippedRecentItems：跳拍未读补齐（过滤合集父消息、去重、不重放已读、受 freeBatchMax 封顶保最新、保留 quoted / videoRefs / mentionTargets）；
 *  - submitShardRound：策略 skip 不调 submitRound、不推进 seenSeq；下一拍 allow 补齐未读 + 尾段 [群聊旁听状态]，推理期间新到消息不被吞；
 *  - submitRound：释放 activeSubmitRounds 与 inFlight 之后回调 onRoundFinished，spokenTexts 只含真正入队的摘要（被拒调用不计）；
 *  - say_* 出站摘要：仅成功 enqueue 后带 summary，被拒调用只计数不带摘要；
 *  - runtime.ts / pipeline.ts 接线守卫。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Conversation } from "@earendil-works/pi-durable";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-engage-policy-"));
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(RT_HOME, { recursive: true });

// 隔离环境（与 async-jobs 同款）：纯 API key 本地 provider，不打网络；main 多模态 → inline 直读开启（与 vision 是否同模型无关，2026-12-22 解绑）。
// 需要非内联语境的用例把在途活跃模型压成纯文本兜底；fallback m-text 纯文本：main 失败可降级到纯文本候选（审查 F-b501b705201f）。
const model = (id: string, input: string[]) => ({
  id,
  input,
  reasoning: true,
  contextWindow: 128000,
  maxTokens: 8192,
  thinkingLevelMap: { off: "off", low: "low" },
});
const MAIN_REF = { provider: "p-cloud", modelId: "m-main" };
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: {
      main: { provider: "p-cloud", model: "m-main" },
      vision: { provider: "p-cloud", model: "m-vision" },
      fallbacks: { main: [{ provider: "p-cloud", model: "m-text" }] },
    },
    providers: {
      "p-cloud": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [model("m-main", ["text", "image"]), model("m-vision", ["text", "image"]), model("m-text", ["text"])],
      },
    },
  }, null, 2),
);
writeFileSync(
  join(RT_ROOT, "config", "auth.json"),
  JSON.stringify({ "p-cloud": { type: "api_key", key: "sk-cloud" } }),
  { mode: 0o600 },
);
writeFileSync(join(RT_ROOT, "fish.config.json"), JSON.stringify({ thinking: false, compact: { maxTokens: 900_000 } }));

const savedEnv = {
  YUGANG_ROOT: process.env.YUGANG_ROOT,
  YUGANG_HOME: process.env.YUGANG_HOME,
  YUGANG_FISH_CONFIG: process.env.YUGANG_FISH_CONFIG,
  PROMPT_ROOT: process.env.PROMPT_ROOT,
  AGENTS_ROOT: process.env.AGENTS_ROOT,
  MEDIA_ROOT: process.env.MEDIA_ROOT,
  WORKSPACE_ROOT: process.env.WORKSPACE_ROOT,
  YUGANG_CONTAINER: process.env.YUGANG_CONTAINER,
  GROUPS: process.env.GROUPS,
  MASTER_QQ: process.env.MASTER_QQ,
};
process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.PROMPT_ROOT = join(ROOT, "prompt");
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");
process.env.YUGANG_CONTAINER = "1";
// 111 是 engage 白名单群：自由拍会预登记 round-guard（ambient），onRoundFinished 必须在释放之后
process.env.GROUPS = "111";
process.env.MASTER_QQ = "10001";

const state = await import("../src/app/state.ts");
const rounds = await import("../src/app/rounds.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { loadToolManifests } = await import("../src/tools/manifest.ts");
const { mergeToolMessages } = await import("../src/tools/loader.ts");
const { createSayWordsTool } = await import("../src/tools/say_words/tool.ts");
const { DEFAULT_LIMITS } = await import("../src/egress/policy.ts");
const { LiveDoc, VideoPoolDoc } = await import("@earendil-works/pi-durable");
type Fish = import("../src/harness.ts").Fish;
type BotRoundEvent = import("../src/engage-policy/types.ts").BotRoundEvent;
type EngagePolicyDecision = import("../src/engage-policy/types.ts").EngagePolicyDecision;
type EngagePolicyEvaluateInput = import("../src/engage-policy/types.ts").EngagePolicyEvaluateInput;
type EngagePolicyMiddleware = import("../src/engage-policy/types.ts").EngagePolicyMiddleware;
type RecentChatMessage = import("../src/channel/debounce.ts").RecentChatMessage;
type EngageShardItem = import("../src/channel/engage-next.ts").EngageShardItem;

const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");
for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

after(() => {
  rmSync(WORK, { recursive: true, force: true });
});

const CHAT = "qq:group:111";
const CONV_ID = 910001;

// ───────────────────────── mergeSkippedRecentItems ─────────────────────────

const QUOTED = { id: "q-11", nickname: "戊", userId: "5", text: "被引的原话", images: [] };

function recentEntry(seq: number, text: string, extra: Partial<RecentChatMessage> = {}): RecentChatMessage {
  return { arrivalSeq: seq, messageId: `m${seq}`, userId: seq, nickname: `群友${seq}`, text, at: 1_000 + seq, ...extra };
}

function shardItem(seq: number, text: string): EngageShardItem {
  return { arrivalSeq: seq, messageId: `m${seq}`, userId: seq, nickname: `群友${seq}`, text, at: 1_000 + seq };
}

test("mergeSkippedRecentItems：补齐跳拍未读、过滤合集、去重、不重放已读且受 freeBatchMax 封顶时保最新", () => {
  const recent: RecentChatMessage[] = [
    recentEntry(9, "已读的旧消息"),
    recentEntry(11, "跳拍留下的未读 A", { quoted: QUOTED, videoRefs: ["v-1"], mentionTargets: ["己"] }),
    recentEntry(12, "合集父消息", { hasForward: true }),
    recentEntry(13, "跳拍留下的未读 B"),
    // 本拍 fresh 自己的消息也在 recent 里：绝不能重复出现
    recentEntry(14, "本拍消息"),
    // 同一条消息的重放副本（messageId 与 fresh 相同、arrivalSeq 不同）：按 messageId 去重
    recentEntry(13, "本拍消息", { messageId: "m14" }),
    // 没有 arrivalSeq 的旧流水无法证明未读：不补
    recentEntry(8, "无序号", { arrivalSeq: undefined }),
  ];
  const fresh = [shardItem(14, "本拍消息"), shardItem(15, "本拍更新消息")];

  const merged = rounds.mergeSkippedRecentItems(recent, fresh, 10, 10);
  assert.deepEqual(
    merged.map((m) => m.arrivalSeq),
    [11, 13, 14, 15],
    "已读(seq 9)、合集(12)、fresh 自身与重放副本都不补，未读按时间序拼在 fresh 之前",
  );
  const restored = merged[0]!;
  assert.equal(restored.text, "跳拍留下的未读 A");
  assert.deepEqual(restored.quoted, QUOTED, "补齐的消息保留引用原文");
  assert.deepEqual(restored.videoRefs, ["v-1"], "补齐的消息保留视频引用");
  assert.deepEqual(restored.mentionTargets, ["己"], "补齐的消息保留 @ 名片（渲染「接收对象是…」）");

  const capped = rounds.mergeSkippedRecentItems(recent, fresh, 10, 3);
  assert.deepEqual(
    capped.map((m) => m.arrivalSeq),
    [13, 14, 15],
    "超出 freeBatchMax 时优先保最新，绝不挤掉本拍 fresh",
  );
  assert.deepEqual(rounds.mergeSkippedRecentItems([], fresh, 0, 10), fresh, "没有未读时原样返回 fresh");
});

// ───────────────────────── submitShardRound / submitRound ─────────────────────────

const prompts = loadPrompts(PROMPTS);

interface SubmittedRound {
  type: string;
  content: unknown;
}
interface FinishedRound {
  chatKey: string;
  outcome: BotRoundEvent;
  /** 回调时刻会话是否仍被判忙（submitRound 自身的 activeSubmitRounds / inFlight 必须已释放） */
  busyAtCallback: boolean;
}

/**
 * 装配轮引擎。传入 `conv` 时用它替换默认的「零 entry」假会话（图片剥离链路需要能落 entry、回放 contributions 并处理 write）。
 */
function setupEngine(convOverride?: Conversation) {
  const submissions: SubmittedRound[] = [];
  let duringWait: ((subId: string) => void) | undefined;
  let subSeq = 0;
  const conv = convOverride ?? ({
    id: CONV_ID,
    context: async () => ({ entries: [], head: undefined }),
    submit: async (input: { type: string; content?: unknown }) => {
      submissions.push(input);
      const subId = `sub-${++subSeq}`;
      return { id: subId, wait: async () => (duringWait?.(subId), { status: "done" }) };
    },
  } as unknown as Conversation);

  // 最小宿主鱼：真实 prompt 文案 + 记忆 / lore / 换页 / 补发全部空转
  state.setFish({
    prompts,
    recallMemoryHint: async () => undefined,
    recallPersonaLoreHint: async () => undefined,
    setConversationModel: async () => {},
    harness: { snapshot: async () => ({ models: {}, tools: {} }) },
    drain: async () => 0,
    compact: async () => ({ compacted: false, reason: "skipped" }),
  } as unknown as Fish);

  const decisions: EngagePolicyDecision[] = [];
  const evaluated: EngagePolicyEvaluateInput[] = [];
  const finished: FinishedRound[] = [];
  let engine!: ReturnType<typeof rounds.createRoundEngine>;
  const policy: EngagePolicyMiddleware = {
    evaluate: async (input) => {
      evaluated.push(input);
      return decisions.shift() ?? { action: "allow", mode: "off", reason: "policy_off" };
    },
    onInbound: () => {},
    onRoundFinished: (chatKey, outcome) => {
      finished.push({ chatKey, outcome, busyAtCallback: engine.isConversationBusy(CONV_ID) });
    },
    snapshot: () => {
      throw new Error("本测试不读快照");
    },
  };
  engine = rounds.createRoundEngine({
    conversationFor: async () => conv,
    sendBusyReplies: async () => {},
    collectShard: () => true,
    enrichRound: async () => [],
    engagePolicy: policy,
  });
  return {
    engine,
    conv,
    submissions,
    evaluated,
    finished,
    decisions,
    onWait(fn: (subId: string) => void) {
      duringWait = fn;
    },
    contentOf(index: number): string {
      const content = submissions[index]?.content;
      return typeof content === "string" ? content : JSON.stringify(content);
    },
  };
}

test("submitShardRound：策略判 skip 不调 submitRound、不推进 seenSeq；下一拍 allow 补齐未读并附 guidance；推理期间新到消息不被吞", async () => {
  const h = setupEngine();
  const GUIDANCE = "[群聊旁听状态]\n近期旁听：群友在聊周末安排。\n本拍新消息：乙在问有没有人去。\n客观场感：近 10 分钟鱼发言 0 轮 / 群友 2 条。";

  // 第 1 拍：策略 skip → 不惊动主鱼，seenSeq 不推进，round-guard 预登记照常释放
  h.decisions.push({ action: "skip", mode: "planner", reason: "topic_not_for_me" });
  state.recent.set(CHAT, [recentEntry(1, "甲：周末有人去爬山吗")]);
  const firstOutcome = await h.engine.submitShardRound(CHAT, [shardItem(1, "甲：周末有人去爬山吗")]);
  assert.equal(firstOutcome, "skipped", "策略 skip 必须返回 skipped，供 engage-next 保留静默自主计时");
  assert.equal(h.submissions.length, 0, "skip 拍绝不能调 submitRound");
  assert.equal(h.evaluated.length, 1, "每拍恰好评估一次");
  assert.equal(h.evaluated[0]?.items[0]?.arrivalSeq, 1, "评估入参是本拍增量（已过滤已读水位）");
  assert.equal(state.inFlight.isBusy(CONV_ID), false, "skip 后 ambient 预登记必须释放");

  // 第 2 拍：策略 allow + guidance → 补齐第 1 拍未读，尾段带 [群聊旁听状态]
  h.decisions.push({ action: "allow", mode: "planner", reason: "can_answer", guidance: GUIDANCE });
  state.recent.set(CHAT, [
    recentEntry(1, "甲：周末有人去爬山吗"),
    recentEntry(2, "乙：我也想去，有人一起吗"),
  ]);
  h.onWait((subId) => {
    // 推理期间群友又发了一条：进入 recent 但不在本拍 fresh 里，绝不能被标已读
    state.recent.set(CHAT, [
      recentEntry(1, "甲：周末有人去爬山吗"),
      recentEntry(2, "乙：我也想去，有人一起吗"),
      recentEntry(3, "丙：算我一个"),
    ]);
    // 模拟 say_words：一次被拒（只计数）、一次真正入队（带摘要）
    h.engine.roundView.onSayCall(subId);
    h.engine.roundView.onSayCall(subId, "周末可以啊，我也去");
  });
  const secondOutcome = await h.engine.submitShardRound(CHAT, [shardItem(2, "乙：我也想去，有人一起吗")]);
  assert.equal(secondOutcome, undefined, "策略 allow 放行返回 undefined（非 skipped）");
  assert.equal(h.submissions.length, 1, "allow 拍恰好提交一次");
  const content = h.contentOf(0);
  assert.ok(content.includes("周末有人去爬山吗"), "跳拍未读必须补齐进本轮");
  assert.ok(content.includes("我也想去"), "本拍新消息照常在");
  assert.ok(
    content.indexOf("周末有人去爬山吗") < content.indexOf("我也想去"),
    "补齐的未读按时间序排在本拍新消息之前",
  );
  assert.ok(content.includes("[群聊旁听状态]"), "planner 附注必须进 user content");
  assert.ok(content.includes(GUIDANCE), "附注原文完整进入 user content");
  const afterGuidance = content.slice(content.indexOf(GUIDANCE) + GUIDANCE.length);
  assert.ok(content.indexOf(GUIDANCE) > content.indexOf("我也想去"), "策略附注排在消息列表之后");
  assert.ok(
    !afterGuidance.includes("我也想去") && !afterGuidance.includes("爬山"),
    "策略附注之后只剩宿主脚手架（身份锚点），不再有群聊消息：附注是消息边界外的尾段",
  );
  assert.equal(h.evaluated[1]?.recent.map((m) => m.arrivalSeq).join(","), "1,2", "评估拿到的是本拍冻结的 recent 快照");
  assert.equal(state.inFlight.isBusy(CONV_ID), false, "提交结束后 ambient 预登记必须释放");
  assert.equal(h.finished.length, 1, "轮结束回调一次");
  assert.deepEqual(
    { kind: h.finished[0]?.outcome.kind, spokeCount: h.finished[0]?.outcome.spokeCount, spokenTexts: h.finished[0]?.outcome.spokenTexts },
    { kind: "ambient", spokeCount: 1, spokenTexts: ["周末可以啊，我也去"] },
    "spokenTexts 只含真正入队的摘要，被拒调用不计入 spokeCount",
  );
  assert.equal(h.finished[0]?.chatKey, CHAT);

  // 第 3 拍：只有推理期间新到的 seq 3 是增量 → 已读水位已推进到第 2 拍末条（2），前两条不再重放
  h.onWait(undefined);
  await h.engine.submitShardRound(CHAT, [shardItem(3, "丙：算我一个")]);
  assert.equal(h.submissions.length, 2);
  const third = h.contentOf(1);
  assert.ok(third.includes("算我一个"), "推理期间新到的消息下一拍完整保留（不被误标已读）");
  assert.ok(!third.includes("周末有人去爬山吗") && !third.includes("我也想去"), "已提交过的消息不重放");
  assert.ok(!third.includes("[群聊旁听状态]"), "policy_off 放行没有附注");

  // 第 4 拍：没有任何增量 → 不评估、不提交（seenSeq 已推进到第 3 拍末条）
  const evaluatedBefore = h.evaluated.length;
  await h.engine.submitShardRound(CHAT, [shardItem(3, "丙：算我一个")]);
  assert.equal(h.submissions.length, 2, "重复投递同一拍不再提交");
  assert.equal(h.evaluated.length, evaluatedBefore, "空增量不进策略评估");
  assert.equal(h.finished.length, 2, "只有真正提交过的轮才回调");
});

test("submitRound：释放 activeSubmitRounds 与 inFlight 之后回调 onRoundFinished，零发言轮 spokeCount=0", async () => {
  const h = setupEngine();
  await h.engine.submitRound({
    chatKey: CHAT,
    conv: h.conv,
    content: "群里有人 @ 你：在吗",
    trigger: { mentionsBot: true, kind: "answer", messageId: 1 },
    reply: false,
  });
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0]?.outcome.kind, "answer");
  assert.equal(h.finished[0]?.outcome.spokeCount, 0, "模型没调 say_*：零发言");
  assert.deepEqual(h.finished[0]?.outcome.spokenTexts, []);
  assert.equal(h.finished[0]?.busyAtCallback, false, "回调发生在轮级登记全部释放之后");
  assert.equal(typeof h.finished[0]?.outcome.at, "number");
  assert.equal(h.finished[0]?.outcome.status, "done", "正常结束的轮回报 status=done");
});

test("submitRound：轮结束回报透传 status——模型报错 / 轮前异常为 error，提交被中止为 aborted（审计据此区分「模型选择沉默」与「报错」）", async () => {
  // 模型报错会经共享熔断器记账（HTTP 502 判硬不可用），用例结束后复位，避免污染后续用例的候选链
  try {
    // 模型报错：pi-durable 以 status=unanswered + reason=model_error 结算
    let subSeq = 0;
    const failing = {
      id: CONV_ID,
      context: async () => ({ entries: [], head: undefined }),
      submit: async () => ({ id: `sub-${++subSeq}`, wait: async () => ({ status: "unanswered", reason: "model_error", detail: "HTTP 502 Bad Gateway" }) }),
    } as unknown as Conversation;
    const h1 = setupEngine(failing);
    await h1.engine.submitRound({
      chatKey: CHAT,
      conv: h1.conv,
      content: "在吗",
      trigger: { mentionsBot: true, kind: "answer", messageId: 1 },
      reply: false,
    });
    assert.equal(h1.finished.length, 1, "报错轮同样要回报");
    assert.equal(h1.finished[0]?.outcome.status, "error");
    assert.equal(h1.finished[0]?.outcome.spokeCount, 0);

    // 提交被中止：status=unanswered + reason=aborted
    const aborted = {
      id: CONV_ID,
      context: async () => ({ entries: [], head: undefined }),
      submit: async () => ({ id: "s-abort", wait: async () => ({ status: "unanswered", reason: "aborted" }) }),
    } as unknown as Conversation;
    const h2 = setupEngine(aborted);
    await h2.engine.submitRound({ chatKey: CHAT, conv: h2.conv, content: "在吗", trigger: { mentionsBot: true, kind: "answer", messageId: 1 }, reply: false });
    assert.equal(h2.finished[0]?.outcome.status, "aborted");

    // 轮前异常（提交本身抛错）：submitRound 向上抛，但轮回报仍落 status=error 而非被当成沉默
    const broken = {
      id: CONV_ID,
      context: async () => ({ entries: [], head: undefined }),
      submit: async () => {
        throw new Error("db locked");
      },
    } as unknown as Conversation;
    const h3 = setupEngine(broken);
    await assert.rejects(
      h3.engine.submitRound({ chatKey: CHAT, conv: h3.conv, content: "在吗", trigger: { mentionsBot: true, kind: "answer", messageId: 1 }, reply: false }),
      /db locked/,
    );
    assert.equal(h3.finished.length, 1);
    assert.equal(h3.finished[0]?.outcome.status, "error", "轮前异常归 error");
    assert.equal(h3.finished[0]?.outcome.spokeCount, 0);
    assert.equal(state.inFlight.isBusy(CONV_ID), false, "异常路径同样释放预登记");
  } finally {
    // 502 会把候选链上每个模型（main 与 m-text 兜底）都记成硬不可用，整体复位而非只清 main
    state.modelCircuit.reset();
  }
});

// ───────────────────────── say_* 出站摘要 ─────────────────────────

test("say_words：出站摘要只在校验通过并成功入队后随 onSayCall(round, summary) 传入，被拒调用只计数不带摘要", async () => {
  const mediaRoot = join(RT_HOME, "media");
  mkdirSync(mediaRoot, { recursive: true });
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const outbox: { items: string[] }[] = [];
  const calls: unknown[][] = [];
  const say = createSayWordsTool(manifests.get("say_words")!, {
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    prompts,
    now: () => 1_000,
    onSayCall: (roundId, summary) => {
      calls.push(summary === undefined ? [roundId] : [roundId, summary]);
    },
  })!;
  const api = {
    conversationId: String(CONV_ID),
    callId: "call",
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: ["r-1"] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        appendEntry: async () => ({ id: 1 }),
        doc: async (doc: unknown) => (doc === VideoPoolDoc ? { items: [] } : { queue: outbox }),
      }),
  };
  const long = "好".repeat(300);

  // 被拒：空文本在计数之后被拒，绝不带摘要
  await assert.rejects(() => say.execute({ text: "   " } as never, api as never, {} as never));
  assert.deepEqual(calls, [["r-1"]], "被拒调用只计一次开口，不带摘要");
  assert.equal(outbox.length, 0);

  // 成功：计数 + 摘要（截断 120 字）
  await say.execute({ text: long } as never, { ...api, callId: "call-2" } as never, {} as never);
  assert.equal(outbox.length, 1);
  assert.deepEqual(calls[1], ["r-1"], "成功路径进入 execute 时同样先计数");
  assert.deepEqual(calls[2], ["r-1", "好".repeat(120)], "成功入队后随 onSayCall 传入截断到 120 字的摘要");
});

// ───────────────────────── 接线守卫 ─────────────────────────

test("接线守卫：runtime.ts 装配策略中间件并注入轮引擎与入站管线；pipeline.ts 回写 hasForward / quoted 并回调 onPolicyInbound", () => {
  const runtimeSrc = readFileSync(join(ROOT, "src", "app", "runtime.ts"), "utf8");
  assert.ok(runtimeSrc.includes("createEngagePolicyMiddleware("), "runtime.ts 必须装配策略中间件");
  const engineCall = runtimeSrc.slice(runtimeSrc.indexOf("createRoundEngine({"));
  assert.ok(engineCall.includes("engagePolicy,"), "策略中间件必须注入 createRoundEngine");
  const pipelineCall = runtimeSrc.slice(runtimeSrc.indexOf("createInboundPipeline({"));
  assert.ok(pipelineCall.includes("onPolicyInbound:"), "onPolicyInbound 必须注入 createInboundPipeline");
  assert.ok(runtimeSrc.includes("engage.policy=planner 但未配置 models.planner"), "启动必须提示 planner 未配置的降级");

  const pipelineSrc = readFileSync(join(ROOT, "src", "inbound", "pipeline.ts"), "utf8");
  assert.ok(pipelineSrc.includes("hasForward: true"), "合集父消息必须标 hasForward 进 recent");
  assert.ok(pipelineSrc.includes("deps.onPolicyInbound?.("), "入站必须回调 onPolicyInbound");
});

// ───────────────────────── 轮末立即剥图与失败兜底（2026-12-22 退役滞留滑窗） ─────────────────────────

/**
 * 能落 entry、按真实 `Message[]` 形态回放 contributions、应用 `fish.image_strip` write 的假会话（entry id 从 1 递增）。
 *  - `events`：有序事件日志（`input#<entry>` / `input#-`（不落 entry 的 input，如零出口补跑）/ `continue` / `write:[ids]`）；
 *  - `faults`：故障注入——`context` / `submit` / `status` 各自剩余抛错次数、`unanswered` 剩余次数（write 结算返回 unanswered 且不生效）、
 *    `waitResults`：按序覆盖 wait 结算（模拟 model_error 触发 failover）。
 *  - 与真实 pi-durable 一致：write 只有在 status 结算非 unanswered 且不抛错后才视为生效。
 */
function imageAwareConv() {
  type Message = { role: "user"; content: unknown };
  type Entry = { id: number; kind: string; messages: Message[] };
  type Edit = { target: number; action: string; messages: Message[] };
  const entries: Entry[] = [];
  const writes: { kind: string; targets: number[] }[] = [];
  const events: string[] = [];
  const faults = { context: 0, submit: 0, status: 0, unanswered: 0, waitResults: [] as Array<Record<string, unknown>> };
  const applyEdits = (kind: string, edits: Edit[]): number[] => {
    const targets: number[] = [];
    for (const edit of edits) {
      if (edit.action !== "replace") continue;
      const entry = entries.find((e) => e.id === edit.target);
      if (!entry) continue;
      entry.messages = edit.messages;
      targets.push(edit.target);
    }
    writes.push({ kind, targets });
    events.push(`write:[${targets.join(",")}]`);
    return targets;
  };
  let subSeq = 0;
  /** 每次 wait 结算前的钩子（故障在模型推理期间武装，只命中结算处的剥离）。 */
  let waitHook: ((subId: string) => void) | undefined;
  const imageBlockCount = (entryId: number): number =>
    (entries.find((e) => e.id === entryId)?.messages ?? [])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => (block as { type?: unknown })?.type === "image").length;
  const conv = {
    id: CONV_ID,
    context: async () => {
      if (faults.context > 0) {
        faults.context -= 1;
        throw new Error("context boom");
      }
      return {
        entries: entries.map((e) => ({ id: e.id, kind: e.kind })),
        contributions: entries.map((e) => e.messages),
        head: undefined,
      };
    },
    submit: async (input: { type: string; content?: unknown; entry?: { kind: string; edits?: unknown } }) => {
      const subId = `sub-${++subSeq}`;
      let entryId: number | undefined;
      let pending: { kind: string; edits: Edit[] } | undefined;
      if (input.type === "input") {
        // 与真实 conv.submit 一致：不带 entry 的提交（如 continue 回退、零出口补跑）不落 entry
        if (input.entry) {
          entryId = entries.length + 1;
          entries.push({ id: entryId, kind: "pi.user", messages: [{ role: "user", content: input.content }] });
          events.push(`input#${entryId}`);
        } else {
          events.push("input#-");
        }
      } else if (input.type === "continue") {
        events.push("continue");
      } else if (input.type === "write" && input.entry?.kind === "fish.image_strip") {
        if (faults.submit > 0) {
          faults.submit -= 1;
          throw new Error("submit boom");
        }
        pending = { kind: input.entry.kind, edits: (input.entry.edits ?? []) as Edit[] };
      }
      return {
        id: subId,
        wait: async () => {
          waitHook?.(subId);
          const rec = faults.waitResults.shift() ?? { status: "done", ...(entryId !== undefined ? { entry: entryId } : {}) };
          return rec;
        },
        status: async () => {
          if (faults.status > 0) {
            faults.status -= 1;
            throw new Error("status boom");
          }
          if (pending !== undefined && faults.unanswered > 0) {
            faults.unanswered -= 1;
            pending = undefined;
            return { status: "unanswered" };
          }
          if (pending !== undefined) applyEdits(pending.kind, pending.edits);
          return { status: "done" };
        },
      };
    },
  } as unknown as Conversation;
  return {
    conv,
    writes,
    events,
    faults,
    imageBlockCount,
    onWait(fn: ((subId: string) => void) | undefined) {
      waitHook = fn;
    },
  };
}

/** 带图轮的提交助手：固定 answer 触发，可选会话（默认群聊）。 */
function imageRound(
  h: ReturnType<typeof setupEngine>,
  text: string,
  imageBlocks: unknown[],
  chatKey: string = CHAT,
): Promise<string> {
  return h.engine.submitRound({
    chatKey,
    conv: h.conv,
    content: text,
    trigger: { mentionsBot: true, kind: "answer", messageId: 1 },
    reply: false,
    imageBlocks: imageBlocks as never,
  });
}
const IMG = (tag: string) => ({ type: "image" as const, data: Buffer.from(tag).toString("base64"), mimeType: "image/jpeg" });
function recentRange(from: number, to: number): RecentChatMessage[] {
  const list: RecentChatMessage[] = [];
  for (let seq = from; seq <= to; seq++) list.push(recentEntry(seq, `消息${seq}`));
  return list;
}

test("submitRound：群聊与私聊统一轮末立即剥图（退役 Planner 10 条滞留滑窗），每轮恰好一次 image_strip write 且在途登记照常释放", async () => {
  const fake = imageAwareConv();
  const h = setupEngine(fake.conv);
  const PRIVATE = "qq:private:10001";

  // 群聊第 1 轮：带图 → 轮结束立刻剥离（不再按 recent 窗口滞留）
  state.recent.set(CHAT, recentRange(1, 3));
  await imageRound(h, "看这张图", [IMG("a")]);
  assert.deepEqual(fake.writes.map((w) => w.targets), [[1]], "群聊带图轮轮末恰好一次 image_strip write，只剥本轮 entry");
  assert.equal(fake.imageBlockCount(1), 0, "第 1 轮的 image block 轮末即剥离");
  assert.equal(state.inFlight.isBusy(CONV_ID), false, "轮结束后在途登记必须释放");

  // 群聊第 2 轮：多图轮同样轮末全部剥离，不残留任何跨拍 image block
  state.recent.set(CHAT, recentRange(3, 12));
  await imageRound(h, "再看这两张", [IMG("b"), IMG("c")]);
  assert.deepEqual(fake.writes.at(-1)?.targets, [2], "第 2 轮只剥自己的 entry");
  assert.equal(fake.imageBlockCount(2), 0);

  // 私聊轮：与群聊同一套轮末立即剥图
  await imageRound(h, "私聊发图", [IMG("d")], PRIVATE);
  assert.deepEqual(fake.writes.at(-1)?.targets, [3], "私聊带图轮轮末立即剥离");
  assert.equal(fake.imageBlockCount(3), 0);

  // 纯文本轮：没有带图 entry 时不写空 image_strip（noop 绝不提交空 edits）
  await imageRound(h, "纯文本轮", []);
  assert.equal(fake.writes.length, 3, "纯文本轮不产生 image_strip write");
  assert.equal(h.finished.length, 3, "群聊轮照常回报策略层（私聊轮不回报）");
});

// ───────────────────────── 跳拍待补齐队列（审查 F-4ffb63b2c032 / F-0eda16c1329e） ─────────────────────────

test("stashSkippedShardItems / mergeSkippedShardItems：按 arrivalSeq / messageId 去重、剔除已读、按时间序、受 freeBatchMax 封顶保最新且不挤掉本拍", () => {
  const item = (seq: number, extra: Partial<EngageShardItem> = {}): EngageShardItem => ({ ...shardItem(seq, `消息${seq}`), ...extra });
  // 入队：已读（<= seenSeq）不进；同 arrivalSeq 或同 messageId 的重放副本不重复；按时间序；超 maxItems 保最新
  const queue = rounds.stashSkippedShardItems([], [item(5), item(3), item(4), item(4, { messageId: "m4-dup" })], 3, 10);
  assert.deepEqual(queue.map((m) => m.arrivalSeq), [4, 5], "seq 3 已读不入队；同 arrivalSeq 的副本不重复；按 arrivalSeq 时间序");
  const queue2 = rounds.stashSkippedShardItems(queue, [item(2), item(6), item(6, { text: "重放副本" }), item(7, { messageId: "m6" })], 3, 10);
  assert.deepEqual(queue2.map((m) => m.arrivalSeq), [4, 5, 6], "seq 2 已读；与队列同 arrivalSeq / 同 messageId 的重放副本不再入队");
  const capped = rounds.stashSkippedShardItems(queue2, [item(8), item(9)], 3, 4);
  assert.deepEqual(capped.map((m) => m.arrivalSeq), [5, 6, 8, 9], "超过 freeBatchMax 时丢最旧保最新");
  // 合并：队列项剔除已读与本拍重复后按时间序拼在 incoming 之前；整体超限保最新、绝不因队列挤掉 incoming
  const merged = rounds.mergeSkippedShardItems(capped, [item(10), item(11, { messageId: "m6" })], 5, 10);
  assert.deepEqual(merged.map((m) => m.arrivalSeq), [8, 9, 10, 11], "seq 5 已被水位覆盖；与 incoming 同 messageId 的队列项（seq 6）让位给本拍；队列按时间序拼在本拍之前");
  const mergedCapped = rounds.mergeSkippedShardItems(capped, [item(10), item(11)], 0, 3);
  assert.deepEqual(mergedCapped.map((m) => m.arrivalSeq), [9, 10, 11], "整体超 freeBatchMax：保最新，incoming 完整保留");
  assert.deepEqual(rounds.mergeSkippedShardItems([], [item(9)], 0, 10).map((m) => m.arrivalSeq), [9], "队列为空时原样返回 incoming");
  // 完整字段保真：payload / replyIds / quoted / videoRefs / mentionTargets 原样保留
  const rich = item(11, { payload: { pos: "masterpiece", neg: "lowres" }, replyIds: ["m9"], quoted: QUOTED, videoRefs: ["v-1"], mentionTargets: ["己"] });
  const kept = rounds.mergeSkippedShardItems(rounds.stashSkippedShardItems([], [rich], 0, 10), [item(12)], 0, 10)[0]!;
  assert.deepEqual(kept, rich, "跳拍条目必须是同一个完整对象（含 payload / replyIds）");
});

test("跳拍未读 30 分钟保鲜闸与 [发送于…] 协同：超过 30 分钟的隔夜跳拍消息淘汰不接茬，20 分钟内的旧跳拍补齐并打 [发送于…]", async () => {
  const h = setupEngine();
  const baseNow = Date.now();
  const staleAt = baseNow - 8 * 3_600_000; // 8 小时前（隔夜夜宵）
  const recentOldAt = baseNow - 20 * 60_000; // 20 分钟前（<=30m 保鲜，>=15m 打发送时间标签）
  const freshAt = baseNow - 5_000; // 5 秒前（实时新拍）

  // 纯函数边界：30m 内保留，>30m 淘汰
  const atBoundary = baseNow - rounds.SKIPPED_SHARD_MAX_AGE_MS;
  const pastBoundary = atBoundary - 1;
  const q1 = rounds.stashSkippedShardItems(
    [],
    [
      { ...shardItem(1, "超期 1ms"), at: pastBoundary },
      { ...shardItem(2, "恰好 30m"), at: atBoundary },
    ],
    0,
    10,
  );
  const m1 = rounds.mergeSkippedShardItems(q1, [{ ...shardItem(3, "本拍"), at: baseNow }], 0, 10);
  assert.deepEqual(m1.map((x) => x.arrivalSeq), [2, 3], "超过 30 分钟淘汰，<=30 分钟保留");

  // 端到端 submitShardRound：第 1 拍（8 小时前）skip → 第 2 拍（20 分钟前）skip → 第 3 拍（当前）allow
  h.decisions.push({ action: "skip", mode: "planner", reason: "quiet_night" });
  state.recent.set(CHAT, [{ ...recentEntry(1, "夜猫：我想夜宵"), at: staleAt }]);
  await h.engine.submitShardRound(CHAT, [{ ...shardItem(1, "夜猫：我想夜宵"), at: staleAt }]);

  h.decisions.push({ action: "skip", mode: "planner", reason: "still_watching" });
  state.recent.set(CHAT, [
    { ...recentEntry(1, "夜猫：我想夜宵"), at: staleAt },
    { ...recentEntry(2, "早班：刚买完豆浆"), at: recentOldAt },
  ]);
  await h.engine.submitShardRound(CHAT, [{ ...shardItem(2, "早班：刚买完豆浆"), at: recentOldAt }]);
  assert.equal(h.submissions.length, 0);

  h.decisions.push({ action: "allow", mode: "planner", reason: "morning_greeting" });
  state.recent.set(CHAT, [
    { ...recentEntry(1, "夜猫：我想夜宵"), at: staleAt },
    { ...recentEntry(2, "早班：刚买完豆浆"), at: recentOldAt },
    { ...recentEntry(3, "群友：早安各位"), at: freshAt },
  ]);
  await h.engine.submitShardRound(CHAT, [{ ...shardItem(3, "群友：早安各位"), at: freshAt }]);
  assert.equal(h.submissions.length, 1);
  const content = h.contentOf(0);
  assert.ok(!content.includes("我想夜宵"), "超过 30 分钟的隔夜跳拍消息绝不能并入清晨新拍");
  assert.match(content, /\[m:m2\]\[发送于\d{2}:\d{2}(?:|\s.*)\] 群友2\(2\): 早班：刚买完豆浆/, "20 分钟前的未过期跳拍补齐并携带 [发送于…]");
  assert.match(content, /\[m:m3\] 群友3\(3\): 群友：早安各位/, "5 秒内的本拍消息不带 [发送于…]");
});

test("submitShardRound 待补齐队列：freeBatchMax=50 > recentCap=30 时 45 条 skip + 5 条 allow 主鱼收到全部 50 条；超 freeBatchMax 截断保最新", async () => {
  const h = setupEngine();
  const item = (seq: number): EngageShardItem => shardItem(seq, `「消息${seq}」`);
  const seqs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  // 第 1 拍：45 条 → skip；recent 只留最近 30 条（模拟真实容量 recentCap=30）
  h.decisions.push({ action: "skip", mode: "planner", reason: "topic_not_for_me" });
  state.recent.set(CHAT, recentRange(16, 45));
  await h.engine.submitShardRound(CHAT, seqs(1, 45).map(item));
  assert.equal(h.submissions.length, 0, "skip 拍不惊动主鱼");
  // 第 2 拍：5 条 → allow（默认放行：覆盖热改配置切回 guide / off 后的下一拍）
  state.recent.set(CHAT, recentRange(21, 50));
  await h.engine.submitShardRound(CHAT, seqs(46, 50).map(item));
  assert.equal(h.submissions.length, 1, "allow 拍恰好提交一次");
  const content = h.contentOf(0);
  for (const seq of seqs(1, 50)) assert.ok(content.includes(`「消息${seq}」`), `第 ${seq} 条不能丢（recent 只剩 30 条也必须从待补齐队列补回）`);
  assert.ok(content.indexOf("「消息1」") < content.indexOf("「消息45」") && content.indexOf("「消息45」") < content.indexOf("「消息46」"), "按时间序：跳拍未读在本拍新消息之前");
  // 截断：60 条 skip + 5 条 allow → freeBatchMax=50 保最新（66..115），最旧的 65 条明确丢弃
  h.decisions.push({ action: "skip", mode: "planner", reason: "topic_not_for_me" });
  state.recent.set(CHAT, recentRange(86, 115));
  await h.engine.submitShardRound(CHAT, seqs(51, 110).map(item));
  assert.equal(h.submissions.length, 1);
  await h.engine.submitShardRound(CHAT, seqs(111, 115).map(item));
  assert.equal(h.submissions.length, 2);
  const capped = h.contentOf(1);
  for (const seq of seqs(66, 115)) assert.ok(capped.includes(`「消息${seq}」`), `截断后第 ${seq} 条必须在`);
  for (const seq of seqs(51, 65)) assert.ok(!capped.includes(`「消息${seq}」`), `超出 freeBatchMax 的第 ${seq} 条按上限明确截断`);
  assert.ok(!capped.includes("「消息45」"), "已提交过的消息不重放");
  // 水位联动：allow 拍推进到 115 后，队列里 <= 115 的条目全部淘汰（再来一拍只剩增量）
  const before = h.evaluated.length;
  await h.engine.submitShardRound(CHAT, seqs(111, 115).map(item));
  assert.equal(h.submissions.length, 2, "重复投递同一拍不再提交");
  assert.equal(h.evaluated.length, before, "空增量不进策略评估");
});

test("submitShardRound 待补齐队列：主人非 @ 内联画图直通 payload 与批内 replyIds 跨 skip 拍保真（submitRound 收到 bypass，列表渲染 [回复了m:id]）", async () => {
  const h = setupEngine();
  h.decisions.push({ action: "skip", mode: "planner", reason: "topic_not_for_me" });
  const drawItem: EngageShardItem = { ...shardItem(1, "主人：画一只猫"), payload: { pos: "masterpiece, best quality", neg: "lowres" } };
  const replyItem: EngageShardItem = { ...shardItem(2, "群友乙：这个我也要"), replyIds: ["m1"] };
  state.recent.set(CHAT, [recentEntry(1, "主人：画一只猫"), recentEntry(2, "群友乙：这个我也要")]);
  await h.engine.submitShardRound(CHAT, [drawItem, replyItem]);
  assert.equal(h.submissions.length, 0);
  let bypass: { pos?: string; neg?: string } | undefined;
  h.onWait((subId) => {
    bypass = h.engine.roundView.bypassOf(subId);
  });
  await h.engine.submitShardRound(CHAT, [shardItem(3, "群友丙：第三条")]);
  assert.equal(h.submissions.length, 1);
  assert.deepEqual(bypass, { pos: "masterpiece, best quality", neg: "lowres" }, "跳拍丢失的直通 payload 必须原样进入 submitRound 的 bypass");
  const content = h.contentOf(0);
  assert.ok(content.includes("画一只猫") && content.includes("这个我也要") && content.includes("第三条"));
  assert.ok(content.includes("[回复了m:m1]"), "批内回复关系（replyIds）必须随跳拍条目保真");
  assert.ok(content.indexOf("画一只猫") < content.indexOf("这个我也要") && content.indexOf("这个我也要") < content.indexOf("第三条"));
});

// ───────────────────────── 纯文本候选与轮末剥图失败残留（审查 F-b501b705201f） ─────────────────────────

/** 让上一轮的轮末剥图失败（context 抛错，模型 wait 期间武装），留下一张仍在活跃页的残留图。 */
async function roundWithFailedStrip(h: ReturnType<typeof setupEngine>, fake: ReturnType<typeof imageAwareConv>, text: string): Promise<void> {
  fake.onWait(() => {
    fake.faults.context = 1;
  });
  await imageRound(h, text, [IMG("a")]);
  fake.onWait(undefined);
  assert.equal(fake.imageBlockCount(1), 1, "前置：上一轮轮末剥图失败，残留图仍在活跃页");
}

test("纯文本候选切换：上一轮残留图 + 本轮纯文本无新图，主模型失败切纯文本兜底前先补剥残留图；补剥失败则中止切换且兜底集合保留", async () => {
  // 场景 A：切换前先 write:[1]，再跑纯文本候选；纯文本模型绝收不到历史 image block
  {
    const fake = imageAwareConv();
    const h = setupEngine(fake.conv);
    state.recent.set(CHAT, recentRange(1, 3));
    await roundWithFailedStrip(h, fake, "看这张图");
    const firstRoundEvents = fake.events.length;
    const firstRoundWrites = fake.writes.length;
    // 第 2 轮：无新图；main 报「不支持图片」→ failover 到纯文本 m-text
    fake.faults.waitResults.push({ status: "errored", reason: "model_error", detail: "model takes no image input" });
    await imageRound(h, "接着聊", []);
    const events = fake.events.slice(firstRoundEvents);
    const mainRun = events.indexOf("input#2");
    const stripWrite = events.indexOf("write:[1]");
    assert.ok(mainRun !== -1, "主模型先跑了一次");
    assert.ok(stripWrite > mainRun, `切到纯文本候选前必须先补剥残留图（事件：${events.join(" → ")}）`);
    const afterWrite = events[stripWrite + 1];
    assert.ok(afterWrite === "continue" || afterWrite?.startsWith("input#"), `纯文本候选在补剥之后才开跑（事件：${events.join(" → ")}）`);
    assert.deepEqual(fake.writes.slice(firstRoundWrites).map((w) => w.targets), [[1]], "补剥恰好一次 write，只剥残留的 entry 1");
    assert.equal(fake.imageBlockCount(1), 0, "残留图被补剥");
    assert.equal(fake.imageBlockCount(2), 0);
  }
  // 场景 B：补剥失败（context 抛错两次：切换前与轮末各命中一次）→ 中止切换（纯文本候选从不开跑），兜底集合保留 → 下一轮轮末重剥成功
  {
    const fake = imageAwareConv();
    const h = setupEngine(fake.conv);
    state.recent.set(CHAT, recentRange(1, 3));
    await roundWithFailedStrip(h, fake, "看这张图");
    const firstRoundEvents = fake.events.length;
    fake.faults.waitResults.push({ status: "errored", reason: "model_error", detail: "model takes no image input" });
    fake.onWait(() => {
      fake.faults.context = 2;
    });
    await imageRound(h, "接着聊", []);
    fake.onWait(undefined);
    const events = fake.events.slice(firstRoundEvents);
    assert.ok(!events.includes("continue") && events.filter((e) => e.startsWith("input#")).length === 1, "补剥失败必须中止切换：纯文本候选从不开跑");
    assert.equal(fake.writes.length, 0, "没有成功的剥离");
    assert.equal(fake.imageBlockCount(1), 1, "残留图仍在活跃页");
    // 第 3 轮：上轮保留的兜底集合让 entry 1 在轮末被重剥并确认出队；本轮自己的图同样轮末剥离
    await imageRound(h, "第三张", [IMG("c")]);
    assert.deepEqual(fake.writes.at(-1)?.targets, [1, 3], "兜底集合未丢：下一轮轮末连同本轮 entry 一起剥离");
    assert.equal(fake.imageBlockCount(1), 0);
    assert.equal(fake.imageBlockCount(3), 0);
  }
});

test("首选即纯文本（主模型熔断顶上）：开跑前先补剥上一轮剥图失败的残留图，再提交纯文本轮", async () => {
  const fake = imageAwareConv();
  const h = setupEngine(fake.conv);
  state.recent.set(CHAT, recentRange(1, 3));
  await roundWithFailedStrip(h, fake, "看这张图");
  const firstRoundEvents = fake.events.length;
  // 硬不可用 1 次熔断：main 开路，本轮首选候选即纯文本 m-text
  state.modelCircuit.recordFailure(MAIN_REF, { failover: true, tripWeight: "immediate", kind: "unavailable" });
  try {
    await imageRound(h, "接着聊", []);
    const events = fake.events.slice(firstRoundEvents);
    assert.ok(events[0] === "write:[1]", `开跑前先补剥残留图（实际事件：${events.join(" → ")}）`);
    assert.equal(fake.imageBlockCount(1), 0, "残留图在纯文本候选开跑前被补剥");
  } finally {
    state.modelCircuit.recordSuccess(MAIN_REF);
  }
});

// ───────────────────────── 轮末剥图失败兜底（审查 F-14ecbc65620d / F-fd875fccd638 / F-2d7a1a444b54） ─────────────────────────

test("轮末剥图失败保护：context / submit / status 抛错与 unanswered 四种路径下图留活跃页且兜底集合不丢，下一轮轮末幂等补剥并确认出队", async () => {
  for (const fault of ["context", "submit", "status", "unanswered"] as const) {
    const fake = imageAwareConv();
    const h = setupEngine(fake.conv);
    state.recent.set(CHAT, recentRange(1, 3));
    // 第 1 轮：带图，故障在模型 wait 期间武装（只命中轮末的剥离）→ 活跃页仍有图且必须留入兜底集合
    fake.onWait(() => {
      fake.faults[fault] = 1;
    });
    await imageRound(h, "第一张", [IMG("a")]);
    fake.onWait(undefined);
    assert.equal(fake.imageBlockCount(1), 1, `${fault}：轮末剥离失败，entry 1 的图仍在活跃页`);
    assert.equal(fake.writes.filter((w) => w.targets.includes(1)).length, 0, `${fault}：没有成功的剥离`);
    // 第 2 轮（纯文本，无新图）：轮末兜底重剥上次失败的 entry 1 并确认出队
    await imageRound(h, "接着聊", []);
    assert.deepEqual(fake.writes.at(-1)?.targets, [1], `${fault}：下一轮轮末幂等补剥 entry 1`);
    assert.equal(fake.imageBlockCount(1), 0, `${fault}：补剥成功后活跃页无图`);
    assert.equal(fake.imageBlockCount(2), 0);
    assert.equal(state.inFlight.isBusy(CONV_ID), false, `${fault}：在途登记照常释放`);
    // 第 3 轮：已确认出队的 entry 不再重复剥离（只剩本轮 entry 3）
    const writesBefore = fake.writes.length;
    await imageRound(h, "第三张", [IMG("c")]);
    assert.equal(fake.writes.length, writesBefore + 1);
    assert.deepEqual(fake.writes.at(-1)?.targets, [3], `${fault}：确认出队后不会把 entry 1 再列一次`);
    assert.equal(fake.imageBlockCount(3), 0);
  }
});

// ───────────────────────── 媒体 / 链接语境条件提示（结构化事实 → appendConditionalRoundHints） ─────────────────────────

const MSG = prompts.messages;
const SHARE = "【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3";
const COMMENT = "我、我不怕你了，我已经，已经上班了";

/** 每个用例独立引擎，并清掉上一个用例遗留的 recent 快照（模块级 state 跨引擎共享，不清会把别人的背景带进本拍）。 */
function isolatedEngine() {
  state.recent.delete(CHAT);
  return setupEngine();
}

/** `</untrusted_group_chat>` 之后的可信区：宿主条件提示只能出现在这里（消息区内的字面量已被中和）。 */
function trustedTailOf(content: string): string {
  const closeIdx = content.indexOf("</untrusted_group_chat>");
  return closeIdx >= 0 ? content.slice(closeIdx) : content;
}

test("submitShardRound 媒体语境：非内联静态图补 look 提示 + round_look_image_hint；直发 GIF 两者皆不补；B 站链接按评论语境分版；非 B 站外链出 [外链提示]", async () => {
  // 1. 静态图（look 兜底）：在途活跃模型为纯文本兜底（熔断降级形态）→ 非内联，image_look_hint 与 round_look_image_hint 都在 [身份锚点] 之前
  {
    const h = isolatedEngine();
    // 多模态 main 本身会 inline 直读（与 vision 异模型无关）：这里压入纯文本兜底才是真正的非内联语境
    const token = state.pushActiveMainForChat(CHAT, state.modelsForChat(CHAT).fallbacks.main[0]!);
    try {
      await h.engine.submitShardRound(CHAT, [shardItem(201, `看这张 [图片 inbound/test.jpg]`)]);
    } finally {
      state.popActiveMainForChat(CHAT, token);
    }
    const content = h.contentOf(0);
    assert.ok(content.includes(MSG["image_look_hint"]!), "非内联静态图必须附 image_look_hint");
    assert.ok(trustedTailOf(content).includes(MSG["round_look_image_hint"]!), "非内联静态图必须附 round_look_image_hint");
    assert.ok(content.indexOf(MSG["image_look_hint"]!) < content.indexOf("[身份锚点"), "look 提示应在 [身份锚点] 之前");
    assert.ok(content.indexOf(MSG["round_look_image_hint"]!) < content.indexOf("[身份锚点"), "round_look_image_hint 应在 [身份锚点] 之前");
    assert.ok(!content.includes(MSG["round_inline_image_hint"]!), "look 模式不得出内联版「勿用 look 重读」");
  }
  // 2. 直发 GIF（Review Focus #5）：有静默收图轮，不出任何 look 提示
  {
    const h = isolatedEngine();
    await h.engine.submitShardRound(CHAT, [shardItem(202, "[图片 inbound/anim.gif]")]);
    const content = h.contentOf(0);
    assert.ok(!content.includes(MSG["image_look_hint"]!), "直发 GIF 不得附 image_look_hint");
    assert.ok(!content.includes(MSG["round_look_image_hint"]!), "直发 GIF 不得附 round_look_image_hint");
    assert.ok(!trustedTailOf(content).includes("[图片提示]"), "直发 GIF 的可信区不得出现 [图片提示]");
  }
  // 3. 同人 B 站分享 + 紧邻评论 → 评论版
  {
    const h = isolatedEngine();
    const base = shardItem(203, SHARE);
    await h.engine.submitShardRound(CHAT, [base, { ...shardItem(204, COMMENT), userId: base.userId, nickname: base.nickname }]);
    const content = h.contentOf(0);
    assert.ok(trustedTailOf(content).includes(MSG["round_video_commentary_hint"]!), "同人分享 + 评论必须出 round_video_commentary_hint");
    assert.ok(!content.includes(MSG["round_video_link_hint"]!), "有评论时不得出裸链接版");
    assert.ok(content.indexOf(MSG["round_video_commentary_hint"]!) < content.indexOf("[身份锚点"), "[视频提示] 应在 [身份锚点] 之前");
    assert.equal(trustedTailOf(content).split("[视频提示]").length - 1, 1, "只允许一个 [视频提示] 块");
    // 文案语义：先调 video 看画面与音轨，再把实际内容与对方的话结合（不得反过来「先读评论」，不得误写「无音轨」）
    const tail = trustedTailOf(content);
    assert.ok(tail.includes("必须先调用 video 工具"), "评论版必须要求先调用 video 工具");
    assert.ok(tail.includes("再把实际内容和对方的话结合着回应"));
    assert.ok(!tail.includes("无音轨"), "B 站 watch 含音轨转写，不得误写「无音轨」");
    assert.ok(!tail.includes("先读评论"));
  }
  // 4. 裸分享壳 → 链接版，无评论版
  {
    const h = isolatedEngine();
    await h.engine.submitShardRound(CHAT, [shardItem(205, "【标题-哔哩哔哩】 https://b23.tv/z16YfC3")]);
    const content = h.contentOf(0);
    assert.ok(trustedTailOf(content).includes(MSG["round_video_link_hint"]!), "裸分享壳必须出 round_video_link_hint");
    assert.ok(!content.includes(MSG["round_video_commentary_hint"]!), "裸分享壳不得出评论版");
  }
  // 5. 非 B 站外链（群聊）→ [外链提示]，无 [视频提示]
  {
    const h = isolatedEngine();
    await h.engine.submitShardRound(CHAT, [shardItem(206, "https://v.douyin.com/abc123/ 笑死")]);
    const content = h.contentOf(0);
    assert.ok(trustedTailOf(content).includes(MSG["round_external_link_hint"]!), "群聊非 B 站外链必须出 [外链提示]");
    assert.ok(!trustedTailOf(content).includes("[视频提示]"), "外链不是 B 站视频链接，不得出 [视频提示]");
    // 文案语义：按需派 dispatch_research（带浏览器/沙盒能力）去查，没看到内容绝不凭标题硬圆；不得禁止 sandbox/browser
    const tail = trustedTailOf(content);
    assert.ok(tail.includes("dispatch_research"));
    assert.ok(tail.includes("绝不凭标题硬圆"));
    assert.ok(!tail.includes("绝不用 sandbox/browser"), "不得与用户意图相反地禁止 sandbox/browser");
  }
});

test("flushBurst（@ 必答轮）：同人背景视频 + burst 评论、引用 B 站视频 + 评论 都出 round_video_commentary_hint——语境按结构化 [...background, ...burst.messages] 判定（Review Focus #5）", async () => {
  const anchorOf = (seq: number, text: string, extra: Record<string, unknown> = {}) => ({
    chatKey: CHAT, platform: "qq", kind: "group", groupId: "111", userId: "1001", nickname: "群友",
    text, mentionsBot: true, messageId: `m${seq}`, arrivalSeq: seq, images: [], imageSegments: [], replyIds: [], ...extra,
  } as never);
  // a. 同人背景视频（recent seq 1）+ burst 评论（seq 2）：按到达顺序紧邻同人 → 评论版
  {
    const h = isolatedEngine();
    state.recent.set(CHAT, [recentEntry(1, SHARE, { userId: "1001", nickname: "群友", messageId: "m1" })]);
    const anchor = anchorOf(2, COMMENT);
    await h.engine.flushBurst({
      chatKey: CHAT, userId: "1001", messages: [{ ...anchor, at: 0 }], lastReceivedAt: 0, mustAnswer: true, quoteFromReply: false, anchor, binding: h.conv,
    } as never);
    const content = h.contentOf(0);
    assert.ok(h.submissions.length >= 1, "@ 轮必须提交（mustAnswer 零出口补跑会再追加提醒轮）");
    assert.ok(content.includes("https://b23.tv/z16YfC3"), "背景视频链接应进入消息区");
    assert.ok(trustedTailOf(content).includes(MSG["round_video_commentary_hint"]!), "同人背景视频 + burst 评论必须出 round_video_commentary_hint");
    assert.ok(!content.includes(MSG["round_video_link_hint"]!));
  }
  // b. 引用 B 站视频 + 本条评论：引用即语境（不必同人）
  {
    const h = isolatedEngine();
    const anchor = anchorOf(1, COMMENT, { quoted: { id: "q-1", nickname: "戊", userId: "5", text: "https://b23.tv/z16YfC3", images: [] } });
    await h.engine.flushBurst({
      chatKey: CHAT, userId: "1001", messages: [{ ...anchor, at: 0 }], lastReceivedAt: 0, mustAnswer: true, quoteFromReply: false, anchor, binding: h.conv,
    } as never);
    const content = h.contentOf(0);
    assert.ok(trustedTailOf(content).includes(MSG["round_video_commentary_hint"]!), "引用视频 + 评论必须出 round_video_commentary_hint");
    assert.ok(content.indexOf(MSG["round_video_commentary_hint"]!) < content.indexOf("[身份锚点"));
  }
  // c. 裸 @ 轮（无视频 / 链接）：零条件提示
  {
    const h = isolatedEngine();
    const anchor = anchorOf(1, "@鱼 在吗");
    await h.engine.flushBurst({
      chatKey: CHAT, userId: "1001", messages: [{ ...anchor, at: 0 }], lastReceivedAt: 0, mustAnswer: true, quoteFromReply: false, anchor, binding: h.conv,
    } as never);
    const tail = trustedTailOf(h.contentOf(0));
    assert.ok(!tail.includes("[图片提示]") && !tail.includes("[视频提示]") && !tail.includes("[外链提示]"), "裸 @ 轮零条件提示");
  }
  // d. 仅引用一条群视频消息（quoted.videos，无自身 videoRefs / 无 B 站链接）+ 本条评论：语境判定为真（见 prompt-guard 单测），
  //    但被引视频未授权给本轮 video（rounds.ts 只用各条自身 videoRefs 绑定可下载 ref，填了也会 video_ref_denied），
  //    故 [视频提示] 槽位不开——提示只在模型真能调 video 时出现，不得引导它去调一个必然被拒的 ref
  {
    const h = isolatedEngine();
    const anchor = anchorOf(1, COMMENT, { quoted: { id: "q-9", nickname: "戊", userId: "5", text: "", images: [], videos: [{ ref: "qqvideo:v9", name: "clip.mp4" }] } });
    await h.engine.flushBurst({
      chatKey: CHAT, userId: "1001", messages: [{ ...anchor, at: 0 }], lastReceivedAt: 0, mustAnswer: true, quoteFromReply: false, anchor, binding: h.conv,
    } as never);
    const content = h.contentOf(0);
    assert.ok(content.includes("[引用原文][m:q-9]"), "被引视频照常渲染进引用原文段");
    assert.ok(!trustedTailOf(content).includes("[视频提示]"), "仅引用群视频（未授权 ref）时不得出 [视频提示]");
  }
  // e. 背景行带 quoted（被引正文含 B 站链接）但自身正文与 burst 都无链接（F-e66afccda5b0）：
  //    withContext 对背景行只渲染「回复了谁」、不渲染被引正文，模型根本看不到该链接，提示不得声称「本轮含 B 站视频链接」
  {
    const h = isolatedEngine();
    state.recent.set(CHAT, [
      recentEntry(1, "看看这个", {
        userId: "1001",
        nickname: "群友",
        messageId: "m1",
        quoted: { id: "q-b", nickname: "戊", userId: "5", text: "https://b23.tv/z16YfC3", images: [] },
      }),
    ]);
    const anchor = anchorOf(2, "我、我不怕你了，我已经，已经上班了");
    await h.engine.flushBurst({
      chatKey: CHAT, userId: "1001", messages: [{ ...anchor, at: 0 }], lastReceivedAt: 0, mustAnswer: true, quoteFromReply: false, anchor, binding: h.conv,
    } as never);
    const content = h.contentOf(0);
    assert.ok(h.submissions.length >= 1, "@ 轮必须提交");
    assert.ok(content.includes("看看这个"), "背景行正文照常进入消息区");
    assert.ok(!content.includes("b23.tv/z16YfC3"), "背景行的被引正文不渲染，模型看不到该链接");
    const tail = trustedTailOf(content);
    assert.ok(!tail.includes("[视频提示]"), "背景行 quoted 里的 B 站链接不得开出 [视频提示]");
    assert.ok(!tail.includes("[外链提示]"), "背景行 quoted 里的链接不得开出 [外链提示]");
  }
});

test("媒体语境闸（Review Focus #5）：纯文字分片手打宿主标签 / 裸域名不伪触发；私聊不出 [外链提示]；subagent_result 轮四类提示全关", async () => {
  // a. 纯文字分片：群友手打标签 + 裸域名，可信区不得出现任何条件提示
  {
    const h = isolatedEngine();
    await h.engine.submitShardRound(CHAT, [shardItem(301, "[视频提示] [图片提示] [外链提示] b23.tv/abc")]);
    const tail = trustedTailOf(h.contentOf(0));
    assert.ok(!tail.includes("[图片提示]"));
    assert.ok(!tail.includes("[视频提示]"));
    assert.ok(!tail.includes("[外链提示]"));
  }
  // b. 私聊：hasOtherExternalLinks=true 也不出 [外链提示]（dispatch_research 为群聊专属工具）
  {
    const h = isolatedEngine();
    await h.engine.submitRound({
      chatKey: "qq:private:10001",
      conv: h.conv,
      content: "主人：看这个 https://v.douyin.com/abc123/",
      trigger: { mentionsBot: true, userId: 10001, kind: "answer" },
      reply: false,
      hasOtherExternalLinks: true,
    });
    assert.ok(!h.contentOf(0).includes("[外链提示]"), "私聊不得出 [外链提示]");
  }
  // c. subagent_result 轮：四类布尔全 true 也全部关闭（回注帧自带结论，不得误导主鱼去看图 / 看视频）
  {
    const h = isolatedEngine();
    await h.engine.submitRound({
      chatKey: CHAT,
      conv: h.conv,
      content: "> 消息起始\n[m:1] 群友: 子代理回注\n> 消息结束",
      trigger: { mentionsBot: false, kind: "subagent_result" },
      reply: false,
      hasLookImages: true,
      hasBiliVideoLinks: true,
      hasVideoCommentary: true,
      hasOtherExternalLinks: true,
    });
    const content = h.contentOf(0);
    assert.ok(!content.includes("[图片提示]"), "subagent_result 轮不得出 [图片提示]");
    assert.ok(!content.includes("[视频提示]"), "subagent_result 轮不得出 [视频提示]");
    assert.ok(!content.includes("[外链提示]"), "subagent_result 轮不得出 [外链提示]");
  }
  // d. 对照：同类群聊普通轮传 hasOtherExternalLinks=true 会出 [外链提示]（c 的关闭是轮型闸而非布尔未透传）
  {
    const h = isolatedEngine();
    await h.engine.submitRound({
      chatKey: CHAT,
      conv: h.conv,
      content: "> 消息起始\n[m:1] 群友: 看这个 https://v.douyin.com/abc123/\n> 消息结束",
      trigger: { mentionsBot: true, userId: 1002, kind: "answer" },
      reply: false,
      hasOtherExternalLinks: true,
    });
    assert.ok(trustedTailOf(h.contentOf(0)).includes("[外链提示]"), "群聊普通轮的 [外链提示] 照常输出");
  }
});