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

// 隔离环境（与 async-jobs 同款）：纯 API key 本地 provider，不打网络；main 与 vision 不同模型 → inline 直读关闭
const model = (id: string, input: string[]) => ({
  id,
  input,
  reasoning: true,
  contextWindow: 128000,
  maxTokens: 8192,
  thinkingLevelMap: { off: "off", low: "low" },
});
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: { main: { provider: "p-cloud", model: "m-main" }, vision: { provider: "p-cloud", model: "m-vision" } },
    providers: {
      "p-cloud": {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9/v1",
        models: [model("m-main", ["text"]), model("m-vision", ["text", "image"])],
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
 * 装配轮引擎。传入 `conv` 时用它替换默认的「零 entry」假会话（图片滞留链路需要能落 entry、回放 contributions 并处理 write）。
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
  await h.engine.submitShardRound(CHAT, [shardItem(1, "甲：周末有人去爬山吗")]);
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
  await h.engine.submitShardRound(CHAT, [shardItem(2, "乙：我也想去，有人一起吗")]);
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

// ───────────────────────── 群聊图片按 Planner 窗口延迟剥离（Spec §3.7 / Task 7） ─────────────────────────

/** 能落 entry、按真实 `Message[]` 形态回放 contributions、应用 `fish.image_strip` write 的假会话（entry id 从 1 递增）。 */
function imageAwareConv() {
  type Message = { role: "user"; content: unknown };
  type Entry = { id: number; kind: string; messages: Message[] };
  const entries: Entry[] = [];
  const writes: { kind: string; targets: number[] }[] = [];
  let subSeq = 0;
  const imageBlockCount = (entryId: number): number =>
    (entries.find((e) => e.id === entryId)?.messages ?? [])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => (block as { type?: unknown })?.type === "image").length;
  const conv = {
    id: CONV_ID,
    context: async () => ({
      entries: entries.map((e) => ({ id: e.id, kind: e.kind })),
      contributions: entries.map((e) => e.messages),
      head: undefined,
    }),
    submit: async (input: { type: string; content?: unknown; entry?: { kind: string; edits?: unknown } }) => {
      const subId = `sub-${++subSeq}`;
      let entryId: number | undefined;
      if (input.type === "input") {
        // 与真实 conv.submit 一致：不带 entry 的提交（如 continue 回退、零出口补跑）不落 entry
        if (input.entry) {
          entryId = entries.length + 1;
          entries.push({ id: entryId, kind: "pi.user", messages: [{ role: "user", content: input.content }] });
        }
      } else if (input.type === "write" && input.entry?.kind === "fish.image_strip") {
        const edits = (input.entry.edits ?? []) as { target: number; action: string; messages: Message[] }[];
        const targets: number[] = [];
        for (const edit of edits) {
          if (edit.action !== "replace") continue;
          const entry = entries.find((e) => e.id === edit.target);
          if (!entry) continue;
          entry.messages = edit.messages;
          targets.push(edit.target);
        }
        writes.push({ kind: input.entry.kind, targets });
      }
      return {
        id: subId,
        wait: async () => ({ status: "done", ...(entryId !== undefined ? { entry: entryId } : {}) }),
        status: async () => ({ status: "done" }),
      };
    },
  } as unknown as Conversation;
  return { conv, writes, imageBlockCount };
}

test("submitRound：群聊带图轮按 Planner 10 条窗口延迟剥离，滑出窗口 / 预算超限 / 无 maxArrivalSeq 才剥离", async () => {
  const fake = imageAwareConv();
  const h = setupEngine(fake.conv);
  const IMG = (tag: string) => ({ type: "image" as const, data: Buffer.from(tag).toString("base64"), mimeType: "image/jpeg" });
  const recentOf = (from: number, to: number): RecentChatMessage[] => {
    const list: RecentChatMessage[] = [];
    for (let seq = from; seq <= to; seq++) list.push(recentEntry(seq, `消息${seq}`));
    return list;
  };
  const round = (text: string, imageBlocks: unknown[], maxArrivalSeq?: number) =>
    h.engine.submitRound({
      chatKey: CHAT,
      conv: h.conv,
      content: text,
      trigger: { mentionsBot: true, kind: "answer", messageId: 1 },
      reply: false,
      imageBlocks: imageBlocks as never,
      ...(maxArrivalSeq !== undefined ? { maxArrivalSeq } : {}),
    });

  // 第 1 轮：带图（seq 1–3）→ 轮结束仍在 Planner 窗口内，绝不剥离
  state.recent.set(CHAT, recentOf(1, 3));
  await round("看这张图", [IMG("a")], 3);
  assert.equal(fake.writes.length, 0, "窗口内不写 image_strip");
  assert.equal(fake.imageBlockCount(1), 1, "第 1 轮的 image block 保留");
  assert.equal(state.inFlight.isBusy(CONV_ID), false, "轮结束后在途登记必须释放");

  // 第 2 轮：recent 推进到 3–12（下界 3）→ 第 1 轮 maxArrivalSeq=3 仍在窗口内；本轮 2 个 block，滞留合计 3 ≤ 3
  state.recent.set(CHAT, recentOf(3, 12));
  await round("再看这张", [IMG("b"), IMG("c")], 12);
  assert.equal(fake.writes.length, 0, "两轮共 3 个 block 都在窗口内：不剥离");
  assert.equal(fake.imageBlockCount(1), 1);
  assert.equal(fake.imageBlockCount(2), 2);

  // 第 3 轮：recent 推进到 13–22（下界 13）→ 第 1、2 轮滑出窗口，一次 write 剥离 entry 1、2；本轮保留
  state.recent.set(CHAT, recentOf(13, 22));
  await round("第三张", [IMG("d")], 22);
  assert.equal(fake.writes.length, 1, "滑出窗口后恰好一次 image_strip write");
  assert.deepEqual(fake.writes[0]?.targets, [1, 2], "只剥离滑出窗口的两轮");
  assert.equal(fake.imageBlockCount(1), 0);
  assert.equal(fake.imageBlockCount(2), 0);
  assert.equal(fake.imageBlockCount(3), 1, "本轮自己的图仍在窗口内，保留");

  // 第 4 轮：单轮一次 8 个 block（> 3）→ 连同滞留的第 3 轮一起当轮立刻剥离（不滞留超限大图）
  await round("八张合集", Array.from({ length: 8 }, (_, i) => IMG(`e${i}`)), 22);
  assert.equal(fake.writes.length, 2, "预算超限当轮结算立刻剥离");
  assert.deepEqual(fake.writes[1]?.targets, [3, 4], "旧滞留与超限本轮全部弹出");
  assert.equal(fake.imageBlockCount(3), 0);
  assert.equal(fake.imageBlockCount(4), 0);

  // 第 5 轮：群聊但没传 maxArrivalSeq（自主浏览 / 回注轮等）→ 维持当轮立刻剥离，行为不变
  await round("无序号轮", [IMG("f")]);
  assert.equal(fake.writes.length, 3);
  assert.deepEqual(fake.writes[2]?.targets, [5], "无 maxArrivalSeq 当轮立刻剥离");
  assert.equal(fake.imageBlockCount(5), 0);
  assert.equal(h.finished.length, 5, "每一轮都正常回报策略层");
});
