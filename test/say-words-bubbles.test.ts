import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { ledgerOf } from "../src/egress/ledger.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import {
  createSayWordsTool,
  resolveSayWordsBubbles,
  splitGroupBubbleLines,
  type SayWordsArgs,
} from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

test("schema.json required=[messages] 且 minItems=1 / maxItems=3", () => {
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  const manifest = manifests.get("say_words")!;
  assert.ok(manifest);
  assert.deepEqual(manifest.parameters.required, ["messages"]);
  const msgProp = (manifest.parameters.properties as Record<string, { type?: string; minItems?: number; maxItems?: number }>)["messages"]!;
  assert.equal(msgProp.type, "array");
  assert.equal(msgProp.minItems, 1);
  assert.equal(msgProp.maxItems, 3);
});

test("splitGroupBubbleLines 与 resolveSayWordsBubbles：messages 数组优先、群聊最多 3 条、兼容旧 text", () => {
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
});

test("createSayWordsTool：messages 多气泡原子入队，quoteMsgId/mentions 仅挂首条，兼容旧 text", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  const manifest = manifests.get("say_words")!;

  const runCase = async (convId: string, chatKey: string, args: SayWordsArgs) => {
    const queued: OutboundPayload[] = [];
    const summaries: string[] = [];
    const nowTs = 1_766_000_000_000;
    const tool = createSayWordsTool(manifest, {
      prompts,
      limits: DEFAULT_LIMITS,
      now: () => nowTs,
      chatKeyOf: () => chatKey,
      membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
      triggerOf: () => ({
        messageId: "500",
        mentionsBot: true,
        userId: "123456",
        kind: "answer",
        quoteIds: new Set(["500"]),
      }),
      onSayCall: (_round, summary) => {
        if (summary !== undefined) summaries.push(summary);
      },
    })!;
    const box = { queue: queued };
    const api = {
      conversationId: convId,
      callId: "c1",
      snapshot: async () => ({ run: { inputs: ["r1"] } }),
      commit: async (fn: (tx: unknown) => Promise<void>) => {
        await fn({
          doc: async () => box,
          appendEntry: async () => {},
        });
      },
    };
    await tool.execute(args, api as never, BACKGROUND_CONTEXT);
    return { queued, summaries, recent: ledgerOf(convId).recent.slice(), nowTs };
  };

  // messages 2 条气泡：quote 与 mentions 只挂首条，同 ts 进 ledger
  const multi = await runCase("conv-arr-multi", "qq:group:123", {
    messages: ["草", "这也能行？"],
    quoteMsgId: "500",
    mentions: ["123456"],
  });
  assert.equal(multi.queued.length, 2);
  assert.deepEqual(multi.queued[0]!.items, ["草"]);
  assert.equal(multi.queued[0]!.quoteId, "500");
  assert.deepEqual(multi.queued[0]!.mentions, ["123456"]);
  assert.deepEqual(multi.queued[1]!.items, ["这也能行？"]);
  assert.equal(multi.queued[1]!.quote, false);
  assert.equal(multi.queued[1]!.quoteId, undefined);
  assert.equal(multi.queued[1]!.mentions, undefined);
  assert.deepEqual(multi.summaries, ["草", "这也能行？"]);
  assert.deepEqual(multi.recent.map((e) => [e.text, e.at]), [["草", multi.nowTs], ["这也能行？", multi.nowTs]]);

  // messages 单条
  const single = await runCase("conv-arr-single", "qq:group:123", { messages: ["行吧"] });
  assert.equal(single.queued.length, 1);
  assert.deepEqual(single.queued[0]!.items, ["行吧"]);

  // 群聊超 3 条截取前 3 条
  const capped = await runCase("conv-arr-cap", "qq:group:123", { messages: ["一", "二", "三", "四"] });
  assert.deepEqual(capped.queued.map((p) => p.items[0]), ["一", "二", "三"]);

  // 旧 text 兼容（群聊换行拆条）
  const legacy = await runCase("conv-arr-legacy", "qq:group:123", { text: "行一\n行二" });
  assert.deepEqual(legacy.queued.map((p) => p.items[0]), ["行一", "行二"]);

  // 私聊旧 text 保持单条
  const priv = await runCase("conv-arr-priv", "qq:private:999", { text: "第一行\n第二行" });
  assert.equal(priv.queued.length, 1);
  assert.deepEqual(priv.queued[0]!.items, ["第一行\n第二行"]);
});
