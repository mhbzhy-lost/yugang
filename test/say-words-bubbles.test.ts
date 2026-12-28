import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { ledgerOf } from "../src/egress/ledger.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import {
  createSayWordsTool,
  resolveSayWordsBubbles,
  resolveSayWordsReplies,
  splitGroupBubbleLines,
  type SayWordsArgs,
} from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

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
