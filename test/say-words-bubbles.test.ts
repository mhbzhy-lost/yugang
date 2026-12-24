import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { ledgerOf } from "../src/egress/ledger.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createSayWordsTool, splitGroupBubbleLines } from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

test("splitGroupBubbleLines：仅群聊 2-3 行、<=120 码点且非列表时拆成独立气泡", () => {
  assert.deepEqual(splitGroupBubbleLines("行一\n行二", true), ["行一", "行二"]);
  assert.deepEqual(splitGroupBubbleLines("  啊？  \r\n\r\n真假的\n我刚看到 ", true), ["啊？", "真假的", "我刚看到"]);

  // 私聊不拆
  assert.deepEqual(splitGroupBubbleLines("行一\n行二", false), ["行一\n行二"]);
  // 单行不拆
  assert.deepEqual(splitGroupBubbleLines("单行", true), ["单行"]);
  // 超过 3 行不拆
  const four = "一\n二\n三\n四";
  assert.deepEqual(splitGroupBubbleLines(four, true), [four]);
  // 超过 120 码点不拆
  const over120 = `${"甲".repeat(70)}\n${"乙".repeat(55)}`;
  assert.deepEqual(splitGroupBubbleLines(over120, true), [over120]);
  // 列表前缀不拆
  for (const list of ["- 第一条\n- 第二条", "* A\n* B", "• A\n• B", "· A\n· B", "1. 第一\n2. 第二", "1) 第一\n2) 第二", "1、第一\n2、第二"]) {
    assert.deepEqual(splitGroupBubbleLines(list, true), [list], `列表不应拆分: ${list}`);
  }
});

test("createSayWordsTool：群聊多行拆条入队时 quoteMsgId 与 mentions 仅挂首条，按气泡分别记入账本与摘要；私聊单条发出", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  const manifest = manifests.get("say_words")!;
  assert.ok(manifest);

  const runCase = async (convId: string, chatKey: string, text: string) => {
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
    await tool.execute({ text, quoteMsgId: "500", mentions: ["123456"] }, api as never, BACKGROUND_CONTEXT);
    return { queued, summaries, recent: ledgerOf(convId).recent.slice(), nowTs };
  };

  // 群聊 2 行：自动拆 2 条，quote 与 mentions 只挂首条，同 ts 进 ledger
  const groupRes = await runCase("conv-bubble-group", "qq:group:123", "草\n这也能行？");
  assert.equal(groupRes.queued.length, 2);
  assert.deepEqual(groupRes.queued[0]!.items, ["草"]);
  assert.equal(groupRes.queued[0]!.quoteId, "500");
  assert.deepEqual(groupRes.queued[0]!.mentions, ["123456"]);
  assert.deepEqual(groupRes.queued[1]!.items, ["这也能行？"]);
  assert.equal(groupRes.queued[1]!.quote, false);
  assert.equal(groupRes.queued[1]!.quoteId, undefined);
  assert.equal(groupRes.queued[1]!.mentions, undefined);
  assert.deepEqual(groupRes.summaries, ["草", "这也能行？"]);
  assert.deepEqual(
    groupRes.recent.map((e) => [e.text, e.at]),
    [["草", groupRes.nowTs], ["这也能行？", groupRes.nowTs]],
  );

  // 私聊 2 行：保持单条发出
  const privRes = await runCase("conv-bubble-priv", "qq:private:999", "第一行\n第二行");
  assert.equal(privRes.queued.length, 1);
  assert.deepEqual(privRes.queued[0]!.items, ["第一行\n第二行"]);
  assert.deepEqual(privRes.summaries, ["第一行\n第二行"]);
});
