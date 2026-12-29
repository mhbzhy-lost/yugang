import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { ledgerOf } from "../src/egress/ledger.ts";
import { clearSeenLinks, recordSeenLinks } from "../src/egress/seen-links.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import {
  createSayWordsTool,
  resolveSayWordsBubbles,
  resolveSayWordsReplies,
  splitGroupBubbleLines,
  stripTrailingPeriod,
  type SayWordsArgs,
} from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";
import { SAY_ROUND_LIMIT } from "../src/tools/say-shared.ts";

test("schema.json required=[replies] 且 replies/messages 均为 minItems=1 / maxItems=3", () => {
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  const manifest = manifests.get("say_words")!;
  assert.ok(manifest);
  assert.deepEqual(manifest.parameters.required, ["replies"]);
  const repliesProp = (manifest.parameters.properties as Record<string, {
    type?: string;
    minItems?: number;
    maxItems?: number;
    items?: {
      type?: string;
      required?: string[];
      properties?: Record<string, { type?: string; minItems?: number; maxItems?: number }>;
    };
  }>)["replies"]!;
  assert.equal(repliesProp.type, "array");
  assert.equal(repliesProp.minItems, 1);
  assert.equal(repliesProp.maxItems, 3);
  assert.deepEqual(repliesProp.items?.required, ["messages"]);
  const msgProp = repliesProp.items?.properties?.["messages"];
  assert.equal(msgProp?.type, "array");
  assert.equal(msgProp?.minItems, 1);
  assert.equal(msgProp?.maxItems, 3);
});

test("splitGroupBubbleLines 与 resolveSayWordsBubbles/Replies：replies 优先、过滤空项、群聊封顶 3 项/3 条、兼容旧形态", () => {
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["两小时？？", "我缓存都过期了"] }, true), ["两小时？？", "我缓存都过期了"]);
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["  一句  ", "", "   "] }, true), ["一句"]);
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["一", "二", "三", "四"] }, true), ["一", "二", "三"]);
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["一", "二", "三", "四"] }, false), ["一", "二", "三", "四"]);
  // messages 优先于 text
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["新"], text: "旧" }, true), ["新"]);
  // 旧 text 单串仍走换行兜底
  assert.deepEqual(resolveSayWordsBubbles({ text: "行一\n行二" }, true), ["行一", "行二"]);
  assert.deepEqual(resolveSayWordsBubbles({ text: "行一\n行二" }, false), ["行一\n行二"]);
  assert.deepEqual(splitGroupBubbleLines("一\n二\n三\n四", true), ["一\n二\n三\n四"]);
  for (const list of ["- A\n- B", "* A\n* B", "1. 第一\n2. 第二"]) {
    assert.deepEqual(splitGroupBubbleLines(list, true), [list]);
  }

  // resolveSayWordsReplies
  assert.deepEqual(
    resolveSayWordsReplies(
      {
        replies: [
          { messages: ["  ", ""], quoteMsgId: "500" },
          { messages: ["一", "二", "三", "四"], quoteMsgId: "501", mentions: ["123456"] },
          { messages: ["乙"], quoteMsgId: "502" },
          { messages: ["丙"], quoteMsgId: "503" },
          { messages: ["丁"], quoteMsgId: "504" },
        ],
      },
      true,
    ),
    [
      { bubbles: ["一", "二", "三"], quoteMsgId: "501", quote: undefined, mentions: ["123456"] },
      { bubbles: ["乙"], quoteMsgId: "502", quote: undefined, mentions: [] },
      { bubbles: ["丙"], quoteMsgId: "503", quote: undefined, mentions: [] },
    ],
  );
  // 兼容旧扁平 messages 与 text
  assert.deepEqual(
    resolveSayWordsReplies({ messages: ["旧一", "旧二"], quoteMsgId: "500", mentions: ["123456"] }, true),
    [{ bubbles: ["旧一", "旧二"], quoteMsgId: "500", quote: undefined, mentions: ["123456"] }],
  );
  assert.deepEqual(
    resolveSayWordsReplies({ text: "行一\n行二" }, true),
    [{ bubbles: ["行一", "行二"], quoteMsgId: undefined, quote: undefined, mentions: [] }],
  );
});

test("createSayWordsTool：replies 多话题原子入队、独立引用门禁、跨项复读与准确序号", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("say_words")!;

  const makeHarness = (convId: string, chatKey: string, opts?: { mentionsBot?: boolean }) => {
    const queued: OutboundPayload[] = [];
    const summaries: string[] = [];
    let commitCount = 0;
    const nowTs = 1_766_000_000_000;
    const tool = createSayWordsTool(manifest, {
      prompts,
      limits: DEFAULT_LIMITS,
      now: () => nowTs,
      chatKeyOf: () => chatKey,
      membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
      triggerOf: () => ({
        messageId: "500",
        mentionsBot: opts?.mentionsBot ?? false,
        userId: "123456",
        kind: "answer",
        quoteIds: new Set(["500", "501"]),
      }),
      onSayCall: (_round, summary) => {
        if (summary !== undefined) summaries.push(summary);
      },
    })!;
    const box = { queue: queued };
    let callSeq = 0;
    const api = {
      conversationId: convId,
      get callId() {
        callSeq += 1;
        return `c${callSeq}`;
      },
      snapshot: async () => ({ run: { inputs: ["r1"] } }),
      commit: async (fn: (tx: unknown) => Promise<void>) => {
        commitCount += 1;
        await fn({
          doc: async () => box,
          appendEntry: async () => {},
        });
      },
    };
    return {
      run: async (args: SayWordsArgs) => {
        await tool.execute(args, api as never, BACKGROUND_CONTEXT);
        return { queued, summaries, commitCount, recent: ledgerOf(convId).recent.slice(), nowTs };
      },
      queued,
      summaries,
      get commitCount() {
        return commitCount;
      },
    };
  };

  // 2 项 replies 带互不相同 quoteMsgId：首项 2 气泡、次项 1 气泡 → 一次原子 commit，ledger.replyGroup 区分同组与跨组
  const multiTopic = await makeHarness("conv-replies-multi", "qq:group:123").run({
    replies: [
      { messages: ["草", "这也能行？"], quoteMsgId: "500", mentions: ["123456"] },
      { messages: ["另一件事我刚看到"], quoteMsgId: "501" },
    ],
  });
  assert.equal(multiTopic.commitCount, 1, "多话题必须单次原子 commit 入队");
  assert.equal(multiTopic.queued.length, 3);
  assert.deepEqual(multiTopic.queued[0]!.items, ["草"]);
  assert.equal(multiTopic.queued[0]!.quoteId, "500");
  assert.deepEqual(multiTopic.queued[0]!.mentions, ["123456"]);
  assert.deepEqual(multiTopic.queued[1]!.items, ["这也能行？"]);
  assert.equal(multiTopic.queued[1]!.quote, false);
  assert.equal(multiTopic.queued[1]!.mentions, undefined);
  assert.deepEqual(multiTopic.queued[2]!.items, ["另一件事我刚看到"]);
  assert.equal(multiTopic.queued[2]!.quoteId, "501");
  assert.deepEqual(multiTopic.summaries, ["草", "这也能行？", "另一件事我刚看到"]);
  assert.equal(multiTopic.recent.length, 3);
  assert.ok(multiTopic.recent[0]!.replyGroup);
  assert.equal(multiTopic.recent[0]!.replyGroup, multiTopic.recent[1]!.replyGroup);
  assert.notEqual(multiTopic.recent[0]!.replyGroup, multiTopic.recent[2]!.replyGroup);

  // 群聊 2 项 replies 任一项缺 quoteMsgId（或仅传 quote: true）→ 拒绝且不消耗 chargeSayRound
  const missingQuote = makeHarness("conv-replies-no-quote", "qq:group:123");
  await assert.rejects(
    () =>
      missingQuote.run({
        replies: [
          { messages: ["话题一"], quoteMsgId: "500" },
          { messages: ["话题二"] },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["say_multi_reply_quote_required"]!),
  );
  await assert.rejects(
    () =>
      missingQuote.run({
        replies: [
          { messages: ["话题一"], quoteMsgId: "500" },
          { messages: ["话题二"], quote: true },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["say_multi_reply_quote_required"]!),
  );
  assert.equal(missingQuote.queued.length, 0);
  // 校验失败不耗额度，随后合法调用仍放行
  await missingQuote.run({ replies: [{ messages: ["重试放行"] }] });
  assert.equal(missingQuote.queued.length, 1);

  // 群聊 2 项 replies 指向同一 quoteMsgId（含 [m:500] 包装）→ 拒绝且不消耗额度
  const dupQuote = makeHarness("conv-replies-dup-quote", "qq:group:123");
  await assert.rejects(
    () =>
      dupQuote.run({
        replies: [
          { messages: ["话题一"], quoteMsgId: "500" },
          { messages: ["话题二"], quoteMsgId: "[m:500]" },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes("500"),
  );
  assert.equal(dupQuote.queued.length, 0);
  await dupQuote.run({ replies: [{ messages: ["重试放行"] }] });
  assert.equal(dupQuote.queued.length, 1);

  // 单项 replies 拆 2 条 messages 不带 quoteMsgId：正常放行
  const singleTopicBurst = await makeHarness("conv-replies-single-burst", "qq:group:123").run({
    replies: [{ messages: ["草", "确实离谱"] }],
  });
  assert.equal(singleTopicBurst.queued.length, 2);

  // 第 2 项第 1 条触发 too_many_segments：报错序号必须准确指出全局第 2 条
  const badSeg = makeHarness("conv-replies-seg-idx", "qq:group:123");
  await assert.rejects(
    () =>
      badSeg.run({
        replies: [
          { messages: ["短句"], quoteMsgId: "500" },
          { messages: ["一，二，三，四，五，六，七"], quoteMsgId: "501" },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes("（第 2 条）"),
  );
  assert.equal(badSeg.queued.length, 0);

  // 同次调用跨项复读：被 duplicate 拦截且序号指向第 2 条
  const intraDup = makeHarness("conv-replies-intra-dup", "qq:group:123");
  await assert.rejects(
    () =>
      intraDup.run({
        replies: [
          { messages: ["完全一样"], quoteMsgId: "500" },
          { messages: ["完全一样"], quoteMsgId: "501" },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes("（第 2 条）") && e.message.includes(prompts.messages["duplicate"]!),
  );
  assert.equal(intraDup.queued.length, 0);

  // 兼容旧 text（群聊换行拆条、私聊保持单条）
  const legacy = await makeHarness("conv-arr-legacy", "qq:group:123").run({ text: "行一\n行二" });
  assert.deepEqual(legacy.queued.map((p) => p.items[0]), ["行一", "行二"]);
  const priv = await makeHarness("conv-arr-priv", "qq:private:999").run({ text: "第一行\n第二行" });
  assert.equal(priv.queued.length, 1);
  assert.deepEqual(priv.queued[0]!.items, ["第一行\n第二行"]);

  // F-079652c9a0df：空气泡项不得被静默丢弃以绕过 say_multi_reply_quote_required
  const emptyItemBypass = makeHarness("conv-replies-empty-item", "qq:group:123");
  await assert.rejects(
    () =>
      emptyItemBypass.run({
        replies: [
          { messages: ["   "], quoteMsgId: "500" },
          { messages: ["无引用"] },
        ],
      }),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["empty"]!),
  );
  assert.equal(emptyItemBypass.queued.length, 0);

  // F-079652c9a0df：mentions 中的空串不得被静默滤除，必须触发 say_mention_bad
  const emptyMention = makeHarness("conv-replies-empty-mention", "qq:group:123");
  await assert.rejects(
    () =>
      emptyMention.run({
        replies: [{ messages: ["正常"], mentions: [""] }],
      }),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["say_mention_bad"]!),
  );
  assert.equal(emptyMention.queued.length, 0);
});

test("say_words：群聊自由拍单条气泡上限 40 字——超限逐条报错、不入队、不扣开口额度；@ / 私聊 / 回注不限", async (t) => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("say_words")!;
  const mediaRoot = join(REPO_ROOT, "var", "sandbox", "test-media");
  const LONG = "字".repeat(41);
  const OK40 = "字".repeat(40);

  const makeHarness = (
    convId: string,
    opts: { chatKey: string; trigger?: { mentionsBot: boolean; kind: string } },
  ) => {
    const queued: OutboundPayload[] = [];
    const tool = createSayWordsTool(manifest, {
      prompts,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      mediaRoot,
      now: () => 1_766_000_000_000,
      chatKeyOf: () => opts.chatKey,
      triggerOf: () =>
        opts.trigger === undefined
          ? undefined
          : ({ messageId: "500", userId: "123456", quoteIds: new Set(["500"]), ...opts.trigger } as never),
    })!;
    let callSeq = 0;
    const api = {
      conversationId: convId,
      get callId() {
        callSeq += 1;
        return `c${callSeq}`;
      },
      snapshot: async () => ({ run: { inputs: ["r1"] } }),
      commit: async (fn: (tx: unknown) => Promise<void>) => {
        await fn({ doc: async () => ({ queue: queued }), appendEntry: async () => {} });
      },
    };
    return {
      queued,
      run: (args: SayWordsArgs) => tool.execute(args, api as never, BACKGROUND_CONTEXT),
    };
  };

  // ① 群聊自由拍：41 字被拒，报错逐条定位；不入队；改短到 40 字重发成功
  const free = makeHarness("conv-free-40", { chatKey: "qq:group:123", trigger: { mentionsBot: false, kind: "ambient" } });
  await assert.rejects(
    () => free.run({ replies: [{ messages: [LONG] }] }),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes("第1条「") &&
      e.message.includes("40 字") &&
      e.message.includes("未发出"),
  );
  assert.equal(free.queued.length, 0, "被拒的尝试不入队");

  // ② 一次调用 2 条同时超限：一次报错列出全部超限项
  const twoOver = makeHarness("conv-free-40-two", { chatKey: "qq:group:123", trigger: { mentionsBot: false, kind: "ambient" } });
  await assert.rejects(
    () => twoOver.run({ replies: [{ messages: [LONG, OK40, "字".repeat(45)] }] }),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes("第1条「") &&
      e.message.includes("第3条「") &&
      e.message.includes("、"),
  );
  assert.equal(twoOver.queued.length, 0);

  // ③ 改短到 40 字重发成功，且被拒不扣开口额度：两次被拒后仍能连续成功开口满 SAY_ROUND_LIMIT 次，第 N+1 次才撞 say_once
  await assert.rejects(() => free.run({ replies: [{ messages: [LONG] }] }), Error);
  await free.run({ replies: [{ messages: [OK40] }] });
  assert.deepEqual(free.queued.map((p) => p.items[0]), [OK40], "改短到 40 字重发成功");
  const okSamples = ["甲".repeat(40), "乙".repeat(40), "丙".repeat(40), "丁".repeat(40), "戊".repeat(40)];
  for (let i = 0; i < okSamples.length; i++) {
    await free.run({ replies: [{ messages: [okSamples[i]!] }] });
  }
  assert.deepEqual(free.queued.map((p) => p.items[0]), [OK40, ...okSamples]);
  assert.equal(free.queued.length, SAY_ROUND_LIMIT);
  await assert.rejects(
    () => free.run({ replies: [{ messages: ["庚".repeat(40)] }] }),
    (e: unknown) => e instanceof Error && e.message === prompts.messages["say_once"],
    "第 SAY_ROUND_LIMIT+1 次成功开口才撞熔断，证明被拒没计数",
  );

  // ④ 带长 URL 但正文 ≤40 字：链接不计入，放行
  const url = "https://example.com/watch/abcdefghijklmnopqrstuvwxyz0123456789";
  recordSeenLinks("r1", [url]);
  t.after(() => clearSeenLinks("r1"));
  const withUrl = makeHarness("conv-free-40-url", { chatKey: "qq:group:123", trigger: { mentionsBot: false, kind: "ambient" } });
  await withUrl.run({ replies: [{ messages: [`这视频绝了 ${url} 快去看`] }] });
  assert.deepEqual(withUrl.queued.map((p) => p.items[0]), [`这视频绝了 ${url} 快去看`]);

  // ⑤ @ 必答拍 / 私聊 / 子代理回注拍：不受 40 字限制
  const at = makeHarness("conv-at-40", { chatKey: "qq:group:123", trigger: { mentionsBot: true, kind: "answer" } });
  await at.run({ replies: [{ messages: [LONG] }] });
  assert.deepEqual(at.queued.map((p) => p.items[0]), [LONG]);

  const priv = makeHarness("conv-priv-40", { chatKey: "qq:private:999", trigger: { mentionsBot: false, kind: "answer" } });
  await priv.run({ replies: [{ messages: [LONG] }] });
  assert.deepEqual(priv.queued.map((p) => p.items[0]), [LONG]);

  const subagent = makeHarness("conv-subagent-40", {
    chatKey: "qq:group:123",
    trigger: { mentionsBot: false, kind: "subagent_result" },
  });
  await subagent.run({ replies: [{ messages: [LONG] }] });
  assert.deepEqual(subagent.queued.map((p) => p.items[0]), [LONG]);
});

test("stripTrailingPeriod 与 resolveSayWordsBubbles：硬去除气泡末尾单个中文句号并保留合法标点", () => {
  assert.equal(stripTrailingPeriod("好呀。"), "好呀");
  assert.equal(stripTrailingPeriod("改完了。你试试看。"), "改完了。你试试看");
  assert.equal(stripTrailingPeriod("等等喵。  "), "等等喵");
  // 保留省略/无语式连续句号、单独一个句号、问号感叹号波浪号、省略号与英文句点
  assert.equal(stripTrailingPeriod("。。。"), "。。。");
  assert.equal(stripTrailingPeriod("行吧。。"), "行吧。。");
  assert.equal(stripTrailingPeriod("。"), "。");
  assert.equal(stripTrailingPeriod("诶？"), "诶？");
  assert.equal(stripTrailingPeriod("冲啊！"), "冲啊！");
  assert.equal(stripTrailingPeriod("好耶～"), "好耶～");
  assert.equal(stripTrailingPeriod("算了……"), "算了……");
  assert.equal(stripTrailingPeriod("node.js."), "node.js.");

  assert.deepEqual(resolveSayWordsBubbles({ messages: ["好呀。", "行吧。。", "。"] }, true), ["好呀", "行吧。。", "。"]);
  assert.deepEqual(resolveSayWordsBubbles({ text: "第一行。\n第二行。" }, true), ["第一行", "第二行"]);
  assert.deepEqual(resolveSayWordsBubbles({ messages: ["私聊也去掉。"] }, false), ["私聊也去掉"]);
});
