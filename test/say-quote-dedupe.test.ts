/**
 * 同轮同目标引用机械去重（出口层，2026-12-22 减法计划 Task 1）：
 *  - 同一轮里连发多条（say_words / say_media / say_meme）时，同一引用目标只挂一次引用框：模型重复传同一
 *    quoteMsgId、或 @ 必答轮默认同锚点（quoteForce）都压成 quote:false / quoteForce:false；
 *  - 不同目标各自保留引用（分别回复不同的人 / 话题不受影响）；
 *  - 首引名额只在入队真正成功后记账：validateOutbound 被拒或 api.commit 抛错都不消耗，重试仍带引用。
 * 计算与记账分离（resolveDedupedRoundQuote 纯只读 / recordRoundQuoteSent 提交后写），
 * 与 say-shared.ts 的 chargeSayRound 共用同一份模块级 saidIn 轮状态——所以每个用例用独立会话 id。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { recordSent } from "../src/egress/ledger.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import { createSayMediaTool } from "../src/tools/say_media/tool.ts";
import { createSayMemeTool } from "../src/tools/say_meme/tool.ts";
import {
  chargeSayRound,
  recordRoundQuoteSent,
  releaseRoundQuoteClaim,
  resolveDedupedRoundQuote,
  type OutboundPayload,
} from "../src/tools/say-shared.ts";
import type { RoundTrigger, ToolPackageDeps } from "../src/tools/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PNG = readFileSync(join(ROOT, "test", "fixtures", "dot.png"));

let seq = 0;
/** 模块级 saidIn / 原话簿跨用例存活：每个用例独立会话 id，互不串味。 */
function freshConv(): string {
  seq += 1;
  return `conv-say-quote-dedupe-${seq}`;
}

type Seen = Pick<OutboundPayload, "quote" | "quoteId" | "quoteForce" | "items" | "media">;

function makeEnv() {
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-say-quote-"));
  mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
  writeFileSync(join(mediaRoot, "inbound", "a.png"), PNG);
  mkdirSync(join(mediaRoot, "memes"), { recursive: true });
  writeFileSync(join(mediaRoot, "memes", "m1.png"), PNG);
  writeFileSync(
    join(mediaRoot, "memes", "index.json"),
    JSON.stringify([{ file: "m1.png", caption: "猫猫鼓掌", tags: ["鼓掌"], at: 1 }]),
  );
  const prompts = loadPrompts(join(ROOT, "prompt"));
  const manifests = loadToolManifests(join(ROOT, "src/tools"), { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  /** 三个出口工具共用同一会话的轮状态；trigger 固定为本轮触发。 */
  const toolsFor = (trigger: RoundTrigger) => {
    const deps = {
      prompts,
      mediaRoot,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      chatKeyOf: () => "qq:group:1",
      memeCooldownMs: 0,
      triggerOf: () => trigger,
    } as ToolPackageDeps;
    return {
      words: createSayWordsTool(manifests.get("say_words")!, deps)!,
      media: createSayMediaTool(manifests.get("say_media")!, deps)!,
      meme: createSayMemeTool(manifests.get("say_meme")!, deps)!,
    };
  };
  return { prompts, toolsFor };
}

/** 假 api：snapshot 报本轮标识，commit 把 payload 推进 outbox；commitFailuresBefore > 0 时前几次提交抛错。 */
function makeApi(conversationId: string, round: unknown, outbox: Seen[], commitFailuresBefore = 0) {
  let calls = 0;
  let failures = commitFailuresBefore;
  return {
    conversationId,
    get callId() {
      calls += 1;
      return `call-${calls}`;
    },
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("commit boom");
      }
      return fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: outbox }) });
    },
  } as never;
}

const WINDOW: ReadonlySet<string> = new Set(["101", "102"]);
/** 群聊自由接话轮（没被 @）：quoteForce 为 false，引用只来自模型点名的 quoteMsgId。 */
const freeTrigger = (): RoundTrigger => ({ messageId: 5000, mentionsBot: false, reply: false, kind: "answer", quoteIds: WINDOW });
/** @ 必答轮：quoteForce 为 true，默认引用锚点 9001。 */
const atTrigger = (): RoundTrigger => ({ messageId: 9001, mentionsBot: true, reply: false, kind: "answer", quoteIds: WINDOW });

const quoteOf = (p: Seen | undefined) => ({
  quote: p?.quote,
  ...(p?.quoteId !== undefined ? { quoteId: p.quoteId } : {}),
  ...(p?.quoteForce !== undefined ? { quoteForce: p.quoteForce } : {}),
});
const CTX = {} as never;

test("① 同轮两次 say_words 传相同 quoteMsgId：首条带引用、次条压掉引用框；换轮后同一目标可再引用", async () => {
  const { toolsFor } = makeEnv();
  const conv = freshConv();
  const { words } = toolsFor(freeTrigger());
  const outbox: Seen[] = [];
  const api = makeApi(conv, "round-1", outbox);

  await words.execute({ text: "第一条回复", quoteMsgId: "101" } as never, api, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "101", quoteForce: false }, "首条照常挂引用");

  await words.execute({ text: "第二条补刀", quoteMsgId: "101" } as never, api, CTX);
  assert.deepEqual(quoteOf(outbox[1]), { quote: false, quoteForce: false }, "同轮同目标第二条不再挂引用框");

  // [m:101] 包装与裸 101 是同一个目标
  await words.execute({ text: "第三条还写包装", quoteMsgId: "[m:101]" } as never, api, CTX);
  assert.deepEqual(quoteOf(outbox[2]), { quote: false, quoteForce: false }, "包装形态的同一 id 同样被压掉");

  // 换轮：引用名额随轮重置
  const api2 = makeApi(conv, "round-2", outbox);
  await words.execute({ text: "新轮再引用", quoteMsgId: "101" } as never, api2, CTX);
  assert.deepEqual(quoteOf(outbox[3]), { quote: true, quoteId: "101", quoteForce: false }, "新轮同一目标可再次引用");
});

test("② @ 必答轮连调两次 say_words 不传 quoteMsgId：首条强制引用锚点，次条不再重复引用", async () => {
  const { toolsFor } = makeEnv();
  const conv = freshConv();
  const { words } = toolsFor(atTrigger());
  const outbox: Seen[] = [];
  const api = makeApi(conv, "round-at", outbox);

  await words.execute({ text: "被@先答" } as never, api, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: false, quoteId: 9001, quoteForce: true }, "首条由出口层强制引用 @ 的那条");

  await words.execute({ text: "被@再补一句" } as never, api, CTX);
  assert.deepEqual(quoteOf(outbox[1]), { quote: false, quoteForce: false }, "同锚点第二条压掉引用框");
});

test("③ 同轮分别引用不同目标：两条各自保留引用（自由轮与 @ 轮皆然）", async () => {
  const { toolsFor } = makeEnv();
  const outbox: Seen[] = [];

  const convFree = freshConv();
  const free = toolsFor(freeTrigger());
  const apiFree = makeApi(convFree, "r-free", outbox);
  await free.words.execute({ text: "回甲的话题", quoteMsgId: "101" } as never, apiFree, CTX);
  await free.words.execute({ text: "回乙的话题", quoteMsgId: "102" } as never, apiFree, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "101", quoteForce: false });
  assert.deepEqual(quoteOf(outbox[1]), { quote: true, quoteId: "102", quoteForce: false }, "第二条点名另一条消息时照常挂引用");

  // @ 轮：首条点名窗口消息 101，次条不传 → 落回锚点 9001，与 101 是不同目标，照常强制引用
  const convAt = freshConv();
  const at = toolsFor(atTrigger());
  const apiAt = makeApi(convAt, "r-at", outbox);
  await at.words.execute({ text: "先回窗口里那条", quoteMsgId: "101" } as never, apiAt, CTX);
  await at.words.execute({ text: "再回@我的人" } as never, apiAt, CTX);
  assert.deepEqual(quoteOf(outbox[2]), { quote: true, quoteId: "101", quoteForce: true });
  assert.deepEqual(quoteOf(outbox[3]), { quote: false, quoteId: 9001, quoteForce: true }, "不同目标的必答引用不被压掉");
});

test("④ 首条被 validateOutbound 拒绝或 api.commit 抛错后重试同一 quoteMsgId：重试仍带引用（首引名额未被提前消耗）", async () => {
  const { toolsFor, prompts } = makeEnv();
  const outbox: Seen[] = [];

  // (a) 出口校验拒绝（与本会话原话簿撞重复）：发生在入队前，不得记账
  const convA = freshConv();
  const a = toolsFor(freeTrigger());
  recordSent(convA, ["重复的文案"], 1);
  const apiA = makeApi(convA, "r-a", outbox);
  await assert.rejects(
    () => a.words.execute({ text: "重复的文案", quoteMsgId: "101" } as never, apiA, CTX),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["duplicate"] ?? "duplicate"),
  );
  assert.equal(outbox.length, 0, "被拒的尝试没有入队");
  await a.words.execute({ text: "重写的文案", quoteMsgId: "101" } as never, apiA, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "101", quoteForce: false }, "重试首条仍正常带引用");
  await a.words.execute({ text: "之后的补刀", quoteMsgId: "101" } as never, apiA, CTX);
  assert.deepEqual(quoteOf(outbox[1]), { quote: false, quoteForce: false }, "成功入队一次之后才开始去重");

  // (b) 提交抛错（事务失败）：发生在开口计数之后，同样不得记账
  const convB = freshConv();
  const b = toolsFor(freeTrigger());
  const apiB = makeApi(convB, "r-b", outbox, 1);
  await assert.rejects(
    () => b.words.execute({ text: "提交失败的文案", quoteMsgId: "102" } as never, apiB, CTX),
    /commit boom/,
  );
  await b.words.execute({ text: "重试的文案", quoteMsgId: "102" } as never, apiB, CTX);
  assert.deepEqual(quoteOf(outbox[2]), { quote: true, quoteId: "102", quoteForce: false }, "提交失败不消耗首引名额");
});

test("⑤ say_words / say_media / say_meme 同轮同目标组合：仅首条带引用，跨工具记账双向生效", async () => {
  const { toolsFor } = makeEnv();
  const outbox: Seen[] = [];

  // 文字 → 表情包（同目标 101）
  const convWM = freshConv();
  const wm = toolsFor(freeTrigger());
  const apiWM = makeApi(convWM, "r-wm", outbox);
  await wm.words.execute({ text: "先说话", quoteMsgId: "101" } as never, apiWM, CTX);
  await wm.meme.execute({ meme: "鼓掌", quoteMsgId: "101" } as never, apiWM, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "101", quoteForce: false });
  assert.equal(outbox[1]?.media, "memes/m1.png");
  assert.deepEqual(quoteOf(outbox[1]), { quote: false, quoteForce: false }, "表情包不再重复挂同一目标的引用框");

  // 图片 → 文字（同目标 102）；图片点名另一目标 101 时照常引用
  const convMW = freshConv();
  const mw = toolsFor(freeTrigger());
  const apiMW = makeApi(convMW, "r-mw", outbox);
  await mw.media.execute({ media: "inbound/a.png", quoteMsgId: "102" } as never, apiMW, CTX);
  assert.deepEqual(quoteOf(outbox[2]), { quote: true, quoteId: "102", quoteForce: false });
  await mw.words.execute({ text: "图片之后再说", quoteMsgId: "102" } as never, apiMW, CTX);
  assert.deepEqual(quoteOf(outbox[3]), { quote: false, quoteForce: false }, "文字不再重复挂图片已引用的目标");
  await mw.media.execute({ media: "inbound/a.png", quoteMsgId: "101" } as never, apiMW, CTX);
  assert.deepEqual(quoteOf(outbox[4]), { quote: true, quoteId: "101", quoteForce: false }, "另一目标的图片照常引用");

  // 表情包 → 文字（@ 轮默认锚点）：表情包先占了锚点，随后的文字不再强制引用
  const convMA = freshConv();
  const ma = toolsFor(atTrigger());
  const apiMA = makeApi(convMA, "r-ma", outbox);
  await ma.meme.execute({ meme: "鼓掌" } as never, apiMA, CTX);
  assert.deepEqual(quoteOf(outbox[5]), { quote: false, quoteId: 9001, quoteForce: true });
  await ma.words.execute({ text: "表情包之后说话" } as never, apiMA, CTX);
  assert.deepEqual(quoteOf(outbox[6]), { quote: false, quoteForce: false }, "表情包已引用过的锚点，文字不再重复");
});

test("resolveDedupedRoundQuote / recordRoundQuoteSent：无轮标识或不会挂引用框时不认领；记账只写回同一轮", () => {
  const conv = freshConv();

  // 没有轮标识：既不去重也不认领（原样返回引用字段）
  assert.deepEqual(resolveDedupedRoundQuote(conv, undefined, { quote: true, quoteId: "1" }, false, true), {
    quote: true,
    quoteId: "1",
    quoteForce: false,
  });
  recordRoundQuoteSent(conv, undefined, "1");
  assert.deepEqual(resolveDedupedRoundQuote(conv, undefined, { quote: true, quoteId: "1" }, false, true), {
    quote: true,
    quoteId: "1",
    quoteForce: false,
  });

  // 不会挂引用框（模型没点名、也非必答）：不认领，引用字段原样透传
  chargeSayRound(conv, "r0", "once");
  assert.deepEqual(resolveDedupedRoundQuote(conv, "r0", { quote: false, quoteId: 7 }, false, true), {
    quote: false,
    quoteId: 7,
    quoteForce: false,
  });
  assert.equal("claimedTarget" in resolveDedupedRoundQuote(conv, "r0", { quote: false, quoteId: 7 }, false, true), false);

  // 同步原子认领 → 并发第 2 次直接去重；仅释放后才可重新认领（F-64e89bc3446c）
  const first = resolveDedupedRoundQuote(conv, "r0", { quote: true, quoteId: "9" }, false, true);
  assert.equal(first.claimedTarget, "9");
  assert.deepEqual(resolveDedupedRoundQuote(conv, "r0", { quote: true, quoteId: "9" }, false, true), {
    quote: false,
    quoteForce: false,
  });
  releaseRoundQuoteClaim(conv, "r0", first.claimedTarget);
  const retried = resolveDedupedRoundQuote(conv, "r0", { quote: true, quoteId: "9" }, false, true);
  assert.equal(retried.claimedTarget, "9");
  recordRoundQuoteSent(conv, "r0", retried.claimedTarget);
  assert.deepEqual(resolveDedupedRoundQuote(conv, "r0", { quote: true, quoteId: "9" }, false, true), {
    quote: false,
    quoteForce: false,
  });

  // 换轮：名额随轮重置；旧轮晚到的记账不得污染新轮
  chargeSayRound(conv, "r1", "once");
  recordRoundQuoteSent(conv, "r0", "9");
  assert.equal(resolveDedupedRoundQuote(conv, "r1", { quote: true, quoteId: "9" }, false, true).claimedTarget, "9");
  assert.equal(resolveDedupedRoundQuote(conv, "r1", { quote: true, quoteId: "9" }, false, true).quote, false);
});

test("⑥ 多项 replies 在 commit 抛错或第 2 项校验被拒时全量释放引用占位且不提前入队", async () => {
  const { toolsFor, prompts } = makeEnv();
  const outbox: Seen[] = [];

  // (a) commit 抛错：两条目标 101 / 102 的引用占位均须释放，重试仍各自保留引用
  const convA = freshConv();
  const a = toolsFor(freeTrigger());
  const apiA = makeApi(convA, "r-multi-a", outbox, 1);
  await assert.rejects(
    () =>
      a.words.execute(
        {
          replies: [
            { messages: ["回复甲"], quoteMsgId: "101" },
            { messages: ["回复乙"], quoteMsgId: "102" },
          ],
        } as never,
        apiA,
        CTX,
      ),
    /commit boom/,
  );
  assert.equal(outbox.length, 0);
  await a.words.execute(
    {
      replies: [
        { messages: ["重试甲"], quoteMsgId: "101" },
        { messages: ["重试乙"], quoteMsgId: "102" },
      ],
    } as never,
    apiA,
    CTX,
  );
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "101", quoteForce: false });
  assert.deepEqual(quoteOf(outbox[1]), { quote: true, quoteId: "102", quoteForce: false });

  // (b) 第 2 项 validateOutbound 被拒（撞历史重复）：第 1 项既不入队也不占 quotedTargets 与轮次额度
  const convB = freshConv();
  const b = toolsFor(freeTrigger());
  recordSent(convB, ["历史说过的话"], 1);
  const apiB = makeApi(convB, "r-multi-b", outbox);
  await assert.rejects(
    () =>
      b.words.execute(
        {
          replies: [
            { messages: ["第一项正常"], quoteMsgId: "101" },
            { messages: ["历史说过的话"], quoteMsgId: "102" },
          ],
        } as never,
        apiB,
        CTX,
      ),
    (e: unknown) => e instanceof Error && e.message.includes(prompts.messages["duplicate"] ?? "duplicate"),
  );
  assert.equal(outbox.length, 2, "第 2 项校验失败时第 1 项绝不能提前入队");
  await b.words.execute(
    {
      replies: [
        { messages: ["重新回复甲"], quoteMsgId: "101" },
        { messages: ["重新回复乙"], quoteMsgId: "102" },
      ],
    } as never,
    apiB,
    CTX,
  );
  assert.deepEqual(quoteOf(outbox[2]), { quote: true, quoteId: "101", quoteForce: false });
  assert.deepEqual(quoteOf(outbox[3]), { quote: true, quoteId: "102", quoteForce: false });
});

test("⑦ 同轮跨话题 A -> B -> A 切回原目标时保留引用框；commit 异常逆序回滚恢复 prevTarget", async () => {
  const { toolsFor } = makeEnv();
  const outbox: Seen[] = [];

  // 先 say_meme(102)，再 say_words(replies: [101, 102])：切回 102 时必须保留引用框
  const convABA = freshConv();
  const aba = toolsFor(freeTrigger());
  const apiABA = makeApi(convABA, "r-aba", outbox);
  await aba.meme.execute({ meme: "鼓掌", quoteMsgId: "102" } as never, apiABA, CTX);
  assert.deepEqual(quoteOf(outbox[0]), { quote: true, quoteId: "102", quoteForce: false });
  await aba.words.execute(
    {
      replies: [
        { messages: ["先聊甲话题"], quoteMsgId: "101" },
        { messages: ["切回乙话题"], quoteMsgId: "102" },
      ],
    } as never,
    apiABA,
    CTX,
  );
  assert.deepEqual(quoteOf(outbox[1]), { quote: true, quoteId: "101", quoteForce: false });
  assert.deepEqual(quoteOf(outbox[2]), { quote: true, quoteId: "102", quoteForce: false }, "切回 102 必须保留引用框");

  // 回滚验证：先成功认领 102，再尝试 replies: [101, 102] 但 commit 抛错 → 逆序回滚后 lastQuotedTarget 必须恢复为 102
  const convRb = freshConv();
  chargeSayRound(convRb, "r-rb", "once");
  const c0 = resolveDedupedRoundQuote(convRb, "r-rb", { quote: true, quoteId: "102" }, false, true);
  assert.equal(c0.quote, true);
  const c1 = resolveDedupedRoundQuote(convRb, "r-rb", { quote: true, quoteId: "101" }, false, true);
  assert.equal(c1.quote, true);
  // 模拟抛错逆序回滚 c1
  releaseRoundQuoteClaim(convRb, "r-rb", c1.claimedTarget, (c1 as { prevTarget?: string }).prevTarget);
  // 紧接着再引用 102，应因恢复了 lastQuotedTarget="102" 而被紧邻去重压掉
  const c2 = resolveDedupedRoundQuote(convRb, "r-rb", { quote: true, quoteId: "102" }, false, true);
  assert.equal(c2.quote, false, "回滚后 lastQuotedTarget 应恢复为 102");
});
