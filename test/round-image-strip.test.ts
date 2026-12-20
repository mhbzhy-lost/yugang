import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";
import { MemoryStorage, type Conversation, type EntryId, type SettledSubmissionRecord } from "@earendil-works/pi-durable";
import { openFish } from "../src/harness.ts";
import { MEMORY_ENGAGE_KIND, renderTranscript } from "../src/compact.ts";
import {
  canContinueOnEntry,
  createWindowImageRetention,
  IMAGE_STRIP_ENTRY_KIND,
  PLANNER_RECENT_WINDOW,
  retrySubmissionMode,
  shouldFallbackContinueToInput,
  stripImagesFromMessages,
  stripRoundImages,
  stripRoundImagesWithStatus,
} from "../src/round-image-strip.ts";
import { PLANNER_RECENT_CONTEXT_MAX } from "../src/engage-policy/planner-agent.ts";

const ctx = BACKGROUND_CONTEXT;
const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));

function boot() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fish = openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0].id },
    promptRoot: PROMPTS,
    mediaRoot: mkdtempSync(join(tmpdir(), "yg-m-")),
    workspaceRoot: mkdtempSync(join(tmpdir(), "yg-w-")),
    emit: () => {},
    react: () => {},
  });
  return { faux, fish };
}

function countImageBlocks(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if ((block as { type?: unknown })?.type === "image") n += 1;
    }
  }
  return n;
}

const IMG_BLOCK_1 = { type: "image" as const, data: Buffer.from("img-1").toString("base64"), mimeType: "image/jpeg" };
const IMG_BLOCK_2 = { type: "image" as const, data: Buffer.from("img-2").toString("base64"), mimeType: "image/jpeg" };

test("stripImagesFromMessages 剥离冻结消息中的 image block 且不修改原对象", () => {
  const origContent = Object.freeze([
    Object.freeze({ type: "text" as const, text: "看图 [图片#1 inbound/a.jpg]" }),
    Object.freeze({ ...IMG_BLOCK_1 }),
  ]);
  const origMsg = Object.freeze({
    role: "user" as const,
    content: origContent,
    timestamp: 12345,
  }) as unknown as Message;

  const res = stripImagesFromMessages([origMsg]);
  assert.equal(res.changed, true);
  assert.equal(res.messages.length, 1);
  assert.notEqual(res.messages[0], origMsg, "必须返回新对象，不能原地改冻结对象");
  assert.equal(res.messages[0].role, "user");
  assert.equal((res.messages[0] as { timestamp: number }).timestamp, 12345);
  assert.deepEqual(res.messages[0].content, [{ type: "text", text: "看图 [图片#1 inbound/a.jpg]" }]);
  assert.equal(origContent.length, 2, "原冻结数组不应被改动");

  // 无 image block 时 changed === false
  const plain = { role: "user" as const, content: "纯文本", timestamp: 99 } as unknown as Message;
  assert.equal(stripImagesFromMessages([plain]).changed, false);

  // 全为 image block 时保留空文本 block，不产出空数组
  const onlyImg = { role: "user" as const, content: [IMG_BLOCK_1], timestamp: 100 } as unknown as Message;
  const onlyRes = stripImagesFromMessages([onlyImg]);
  assert.equal(onlyRes.changed, true);
  assert.deepEqual(onlyRes.messages[0].content, [{ type: "text", text: "" }]);
});

test("当轮结算立刻剥离图片：本轮模型可见、下一轮零图片重放、摘要保留原文本", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    const seenImagesPerCall: number[] = [];
    faux.setResponses([
      (reqCtx) => {
        seenImagesPerCall.push(countImageBlocks(reqCtx.messages));
        return fauxAssistantMessage([fauxToolCall("say_words", { text: "看到了" })], { stopReason: "toolUse" });
      },
      (reqCtx) => {
        seenImagesPerCall.push(countImageBlocks(reqCtx.messages));
        return fauxAssistantMessage("完");
      },
    ]);

    const sub = await conv.submit(
      {
        type: "input",
        content: [
          { type: "text", text: "> 消息起始\n[m:1] 群友: 看图 [图片#1 inbound/a.jpg]\n> 消息结束" },
          IMG_BLOCK_1,
          IMG_BLOCK_2,
        ],
        entry: { kind: MEMORY_ENGAGE_KIND },
      },
      ctx,
    );
    const settled = await sub.wait(ctx);
    assert.equal(settled.status, "done");
    assert.ok(settled.entry !== undefined);
    assert.deepEqual(seenImagesPerCall, [2, 2], "当轮工具多步推理期间模型应能看到本轮图片");

    const stripped = await stripRoundImages(conv, [settled.entry], ctx);
    assert.equal(stripped, 1);

    const viewAfter = await conv.context(ctx);
    assert.equal(countImageBlocks(viewAfter.messages), 0, "剥离后活跃上下文不应残留 image block");
    assert.match(JSON.stringify(viewAfter.messages), /\[图片#1 inbound\/a\.jpg\]/, "文本占位必须保留");
    const stripEntry = viewAfter.entries.find((e) => e.kind === IMAGE_STRIP_ENTRY_KIND);
    assert.ok(stripEntry, "应写入 fish.image_strip entry");
    assert.equal(stripEntry.model, undefined, "edit entry 严禁带 model 字段");
    assert.equal(stripEntry.head, undefined, "edit entry 严禁带 head 字段");

    // 下一轮纯文本请求：历史上下文里零图片
    let nextCallImages = -1;
    faux.setResponses([
      (reqCtx) => {
        nextCallImages = countImageBlocks(reqCtx.messages);
        return fauxAssistantMessage("ok");
      },
    ]);
    await (await conv.submit({ type: "input", content: "下一句" }, ctx)).wait(ctx);
    assert.equal(nextCallImages, 0, "下一轮送给模型的历史上下文应零图片");

    // 摘要 / 渲染仍读取原始文本（不丢内容；改查 pi.user / fish.inbound 或 engage_tick 计入 entries）
    const rendered = await renderTranscript(conv);
    assert.ok(rendered.entries > 0);
    assert.match(rendered.transcript, /下一句/);
  } finally {
    await open.close();
  }
});

test("外部换页后 canContinueOnEntry 必须返回 false，避免 continue 误答 handoff 摘要（I-1）", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 content_filter_1301" }),
    ]);
    const attempt1 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "原消息" }, IMG_BLOCK_1],
      entry: { kind: MEMORY_ENGAGE_KIND },
    }, ctx)).wait(ctx);
    assert.ok(attempt1.entry !== undefined);

    // 换页前：原 entry 仍在活跃页，可安全 continue
    assert.equal(await canContinueOnEntry(conv, attempt1.entry, ctx), true);
    assert.equal(await canContinueOnEntry(conv, undefined, ctx), false);

    // 外部换页（例如主人 /压缩 或并发轮完成换页）：原 entry 已出活跃页，绝不能 continue 去答 handoff
    await conv.reset("（前情摘要）", ctx);
    assert.equal(await canContinueOnEntry(conv, attempt1.entry, ctx), false);
  } finally {
    await open.close();
  }
});

test("只改当轮不动更早历史 + 幂等性 + 跨页忽略", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    faux.setResponses([fauxAssistantMessage("r1"), fauxAssistantMessage("r2")]);
    const s1 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "第一轮" }, IMG_BLOCK_1],
    }, ctx)).wait(ctx);
    const s2 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "第二轮" }, IMG_BLOCK_2],
    }, ctx)).wait(ctx);
    assert.ok(s1.entry !== undefined && s2.entry !== undefined);

    // 仅剥第 2 轮，第 1 轮历史图片必须原样保留
    assert.equal(await stripRoundImages(conv, [s2.entry], ctx), 1);
    const view1 = await conv.context(ctx);
    assert.equal(countImageBlocks(view1.messages), 1, "第 1 轮图片不应被触碰");
    const stripCount1 = view1.entries.filter((e) => e.kind === IMAGE_STRIP_ENTRY_KIND).length;
    assert.equal(stripCount1, 1);

    // 幂等重调：不再写多余 entry
    assert.equal(await stripRoundImages(conv, [s2.entry], ctx), 0);
    const view2 = await conv.context(ctx);
    assert.equal(view2.entries.filter((e) => e.kind === IMAGE_STRIP_ENTRY_KIND).length, 1);

    // 换页后对旧页 entry 调用：安静返回 0
    await conv.reset("handoff", ctx);
    assert.equal(await stripRoundImages(conv, [s1.entry, s2.entry], ctx), 0);
    const view3 = await conv.context(ctx);
    assert.equal(view3.entries.filter((e) => e.kind === IMAGE_STRIP_ENTRY_KIND).length, 0);
  } finally {
    await open.close();
  }
});

test("并发忙态非阻塞入队，unanswered 写入返回 0", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    faux.setResponses([fauxAssistantMessage("r1")]);
    const s1 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "轮A" }, IMG_BLOCK_1],
    }, ctx)).wait(ctx);
    assert.ok(s1.entry !== undefined);

    // 启动一个挂起的并发轮 B，使会话保持 busy
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    let bStarted!: () => void;
    const waitBStart = new Promise<void>((resolve) => { bStarted = resolve; });

    faux.setResponses([
      async () => {
        bStarted();
        await gateB;
        return fauxAssistantMessage("rB");
      },
    ]);
    const subB = await conv.submit({ type: "input", content: "轮B" }, ctx);
    await waitBStart;

    // 忙态下剥图必须立即返回 1（已入队），绝不阻塞等 B 完成
    const t0 = Date.now();
    const n = await stripRoundImages(conv, [s1.entry], ctx);
    const elapsed = Date.now() - t0;
    assert.equal(n, 1);
    assert.ok(elapsed < 500, `忙态剥图不应阻塞等待在途轮（耗时 ${elapsed}ms）`);

    releaseB();
    await subB.wait(ctx);
    // B 结束后提交下一轮前，排队的 strip 写已生效（或随边界先于新输入落盘）
    let nextImages = -1;
    faux.setResponses([
      (reqCtx) => {
        nextImages = countImageBlocks(reqCtx.messages);
        return fauxAssistantMessage("rC");
      },
    ]);
    await (await conv.submit({ type: "input", content: "轮C" }, ctx)).wait(ctx);
    assert.equal(nextImages, 0, "入队的 strip 写必须在下一次推理前生效");

    // 伪造 unanswered 返回 0
    const fakeConv = {
      context: async () => ({
        entries: [{ id: 1 as EntryId, kind: "pi.user" }],
        contributions: [[{ role: "user", content: [{ type: "text", text: "hi" }, IMG_BLOCK_1], timestamp: 1 }]],
      }),
      submit: async () => ({
        status: async () => ({ status: "unanswered", reason: "stale" }),
      }),
    } as unknown as Conversation;
    assert.equal(await stripRoundImages(fakeConv, [1 as EntryId], ctx), 0);
  } finally {
    await open.close();
  }
});

test("轮内 model_error 重试走 type:continue 不重复落盘图片", async () => {
  assert.equal(retrySubmissionMode(true), "continue");
  assert.equal(retrySubmissionMode(false), "input");
  assert.equal(shouldFallbackContinueToInput({ status: "unanswered", reason: "nothing_to_answer" } as unknown as SettledSubmissionRecord), true);
  assert.equal(shouldFallbackContinueToInput({ status: "unanswered", reason: "model_error" } as unknown as SettledSubmissionRecord), false);

  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    const reqImages: number[] = [];
    faux.setResponses([
      (reqCtx) => {
        reqImages.push(countImageBlocks(reqCtx.messages));
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 content_filter_1301" });
      },
      (reqCtx) => {
        reqImages.push(countImageBlocks(reqCtx.messages));
        return fauxAssistantMessage("重试成功");
      },
    ]);

    const first = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "带图消息" }, IMG_BLOCK_1],
      entry: { kind: MEMORY_ENGAGE_KIND },
    }, ctx)).wait(ctx);
    assert.equal(first.status, "unanswered");
    assert.ok(first.entry !== undefined);

    const retry = await (await conv.submit({ type: "continue" }, ctx)).wait(ctx);
    assert.equal(retry.status, "done");
    assert.deepEqual(reqImages, [1, 1], "第 2 次 continue 重试仍完整携带第 1 次的原图");

    const view = await conv.context(ctx);
    const userEntries = view.entries.filter((e) => e.kind === MEMORY_ENGAGE_KIND || e.kind === "pi.user");
    assert.equal(userEntries.length, 1, "重试不应多写重复 pi.user entry");

    assert.equal(await stripRoundImages(conv, [first.entry], ctx), 1);
    assert.equal(countImageBlocks((await conv.context(ctx)).messages), 0);
  } finally {
    await open.close();
  }
});

test("强制换页后第 3 次尝试落在新页的图片也必须被剥离", async () => {
  const { faux, fish } = boot();
  const open = await fish;
  try {
    const conv = await open.harness.root(ctx, {
      agent: { model: { provider: faux.provider.id, modelId: faux.models[0].id } },
    });

    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 content_filter_1301" }),
      fauxAssistantMessage("新页成功"),
    ]);

    const attempt1 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "图1" }, IMG_BLOCK_1],
      entry: { kind: MEMORY_ENGAGE_KIND },
    }, ctx)).wait(ctx);
    assert.ok(attempt1.entry !== undefined);

    // 模拟第 3 次前强制换页
    await conv.reset("机械换页", ctx);
    const attempt3 = await (await conv.submit({
      type: "input",
      content: [{ type: "text", text: "图1" }, IMG_BLOCK_1],
    }, ctx)).wait(ctx);
    assert.equal(attempt3.status, "done");
    assert.ok(attempt3.entry !== undefined);

    // 传入旧页 entry1 与新页 entry3：仅剥离新页 entry3
    assert.equal(await stripRoundImages(conv, [attempt1.entry, attempt3.entry], ctx), 1);
    assert.equal(countImageBlocks((await conv.context(ctx)).messages), 0);
  } finally {
    await open.close();
  }
});

test("runtime.ts submitRound 接线契约：重试走 continue 回退、nudge 固定 input、finally 顺序正确", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  const start = src.indexOf("async function submitRound(");
  const end = src.indexOf("async function compactWithGuard(", start);
  assert.ok(start !== -1 && end > start);
  const body = src.slice(start, end);

  assert.match(body, /canContinueOnEntry\(/, "重试循环应通过 canContinueOnEntry 校验原 entry 仍在活跃页");
  assert.match(body, /retrySubmissionMode\(/, "重试循环应接入 retrySubmissionMode");
  assert.match(body, /ConversationBusy/, "应处理 continue 的 ConversationBusy 回退");
  assert.match(body, /shouldFallbackContinueToInput\(/, "应处理 continue 的 nothing_to_answer 回退");
  assert.match(body, /runSubmission\("input",\s*submitContentOf\(nudgeText,\s*\[\]\)/, "zero_egress_nudge 必须固定使用 input 模式");

  // 验证 finally 块内顺序：stripRoundImages -> releaseTrackedInFlight；跨层 scope 队列已移除
  const innerFinally = body.indexOf("// 当轮结算立刻剥离");
  assert.notEqual(innerFinally, -1, "未找到内层 finally 块");
  const finallyBlock = body.slice(innerFinally, innerFinally + 800);
  // 图片结算已收敛为 settleImageRetention（内部走两阶段 stripRoundImagesWithStatus → confirmStripped），finally 里仍先结算再释放在途登记
  const idxStrip = finallyBlock.indexOf("settleImageRetention(");
  const idxRelease = finallyBlock.indexOf("releaseTrackedInFlight()");
  assert.ok(idxStrip !== -1 && idxRelease !== -1, "finally 块缺少关键清理调用");
  assert.ok(idxStrip < idxRelease, "finally 顺序必须为 stripRoundImages → releaseTrackedInFlight");
  assert.doesNotMatch(body, /pushScope|shiftScope|scopeToken/, "动态记忆召回已改为 recallMemoryHint，submitRound 不应再操作 scope 队列");
});

const eid = (n: number): EntryId => n as EntryId;

test("WindowImageRetention：peek 非破坏、confirm 只移除已确认项；在 Planner 10 条窗口内保留带图 entry，滑出窗口或总 block 数超过 3 时精确列出待剥离项", () => {
  const retention = createWindowImageRetention();
  const K = "conv-A";
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "未知会话没有待剥离项");
  assert.deepEqual(retention.peekAll(K), [], "未知会话 peekAll 为空");

  // 1. seq=10（1 block）仍在窗口内（floor=8 ≤ 10）：不剥离
  retention.record(K, [eid(1)], 10, 1);
  assert.deepEqual(retention.peekExpired(K, 8, 3), [], "窗口内不剥离");
  // 2. 群消息推进到 floor=11：seq=10 滑出 10 条窗口 → 列出；未 confirm 前仍在队列（剥离失败可重试）
  assert.deepEqual(retention.peekExpired(K, 11, 3), [eid(1)], "滑出窗口才列出");
  assert.deepEqual(retention.peekAll(K), [eid(1)], "peek 非破坏：未 confirm 前仍被跟踪");
  assert.deepEqual(retention.peekExpired(K, 11, 3), [eid(1)], "未 confirm 时下一次 peek 仍列出同一项");
  retention.confirmStripped(K, [eid(1)]);
  assert.deepEqual(retention.peekExpired(K, 11, 3), [], "confirm 后出队");
  assert.deepEqual(retention.peekAll(K), [], "confirm 后队列为空");

  // 3. 窗口内依次记录 1+1+1+1 个 block（共 4 > 3）：列最旧 1 轮，保留最新 3 个 block
  retention.record(K, [eid(21)], 1, 1);
  retention.record(K, [eid(22)], 2, 1);
  retention.record(K, [eid(23)], 3, 1);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "3 个 block 恰好在预算内");
  retention.record(K, [eid(24)], 4, 1);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [eid(21)], "超预算：从队首列最旧一轮");
  assert.deepEqual(retention.peekAll(K), [eid(21), eid(22), eid(23), eid(24)], "列出 ≠ 移除：未 confirm 前全部仍被跟踪");
  retention.confirmStripped(K, [eid(21)]);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "回到预算内不再列");
  assert.deepEqual(retention.peekAll(K), [eid(22), eid(23), eid(24)], "保留的是最新 3 个 block（按入队顺序）");
  retention.clear(K);

  // 4. 单轮一次性进来 8 个 block（> 3）：连同旧滞留与本轮全部列出立刻剥离（不滞留超限大图）
  retention.record(K, [eid(31)], 1, 1);
  retention.record(K, [eid(32), eid(33)], 2, 8);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [eid(31), eid(32), eid(33)], "单轮超限：旧滞留与本轮全部列出");
  retention.confirmStripped(K, [eid(31), eid(32), eid(33)]);
  assert.deepEqual(retention.peekAll(K), [], "超限大图不滞留");
  // 部分确认：只确认成功的 entry，其余仍被列出且预算按剩余重算
  retention.record(K, [eid(34), eid(35)], 1, 2);
  retention.record(K, [eid(36)], 2, 2);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [eid(34), eid(35)], "2 + 2 + 2 = 6 > 3：最旧 entry 先出");
  retention.confirmStripped(K, [eid(34)]);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [eid(35)], "未确认的 entry 仍被列出，预算按剩余重算（2 + 2 = 4 > 3）");
  retention.confirmStripped(K, [eid(35)]);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "剩 2 ≤ 3");
  assert.deepEqual(retention.peekAll(K), [eid(36)]);
  retention.clear(K);
  // 单轮恰为 3 个 block：可以滞留；再来 1 个 block 才把最旧的挤出去
  retention.record(K, [eid(37)], 1, 3);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "单轮 3 个 block 不超限");
  retention.record(K, [eid(38)], 2, 1);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [eid(37)], "4 > 3：挤掉最旧一轮");
  retention.clear(K);

  // 5. peekAll 按入队顺序列出全部滞留 entry（私聊 / 无序号 / 纯文本兜底：立刻剥离），非破坏
  retention.record(K, [eid(41)], 1, 1);
  retention.record(K, [eid(42), eid(43)], 2, 2);
  assert.deepEqual(retention.peekAll(K), [eid(41), eid(42), eid(43)], "peekAll 按入队顺序列出全部");
  assert.deepEqual(retention.peekAll(K), [eid(41), eid(42), eid(43)], "peekAll 非破坏");
  retention.confirmStripped(K, retention.peekAll(K));
  assert.deepEqual(retention.peekAll(K), [], "全部确认后队列为空");
  assert.deepEqual(retention.peekExpired(K, 100, 3), [], "confirm 后不再有待剥离项");
});

test("WindowImageRetention 按 entry 精确记账：同一轮 2 个各含 2 张图的 entry 合计 4 blocks，超预算先弹较旧 entry", () => {
  const retention = createWindowImageRetention();
  const K = "conv-retry";
  // continue → nothing_to_answer → input 回退：同一轮留下 2 个带图 entry，每个都带完整的 imageBlocks（2 张）
  retention.record(K, [eid(1), eid(2)], 7, 2);
  assert.deepEqual(retention.peekAll(K), [eid(1), eid(2)]);
  assert.deepEqual(retention.peekExpired(K, 7, 3), [eid(1)], "2 + 2 = 4 > 3：先弹较旧的失败重试 entry，活跃残留 ≤ 3 blocks");
  retention.confirmStripped(K, [eid(1)]);
  assert.deepEqual(retention.peekExpired(K, 7, 3), [], "剩 1 个 entry 2 blocks 在预算内");
  assert.deepEqual(retention.peekAll(K), [eid(2)]);
});

test("WindowImageRetention：严格去重保持入队顺序、windowFloorSeq 未知名不按窗口剥离、按会话隔离、clear 只清不返回、默认预算 3", () => {
  const retention = createWindowImageRetention();
  const K = "conv-B";

  // 严格去重：已在队列里的 entryId 不重复入队；整条都是旧 id 的记录直接跳过（不占预算）
  retention.record(K, [eid(1)], 10, 1);
  retention.record(K, [eid(1), eid(2)], 11, 2);
  retention.record(K, [eid(1)], 12, 5);
  assert.deepEqual(retention.peekExpired(K, 0, 3), [], "去重后总 block = 1 + 2 ≤ 3，全旧 id 的第三条不计 5 个 block");
  assert.deepEqual(retention.peekAll(K), [eid(1), eid(2)], "按首次出现顺序列出、无重复");
  retention.clear(K);

  // windowFloorSeq 未知（recent 为空 / 无 arrivalSeq）：不按窗口剥离，只受预算约束
  retention.record(K, [eid(5)], 3, 1);
  assert.deepEqual(retention.peekExpired(K, undefined, 3), [], "窗口下界未知时不能把窗口内的图提前剥掉");
  retention.record(K, [eid(6)], 4, 3);
  assert.deepEqual(retention.peekExpired(K, undefined), [eid(5)], "第三参缺省 = 3：预算仍然生效");
  retention.confirmStripped(K, [eid(5)]);
  assert.deepEqual(retention.peekAll(K), [eid(6)], "清场进入下一组");
  retention.clear(K);

  // 按会话隔离：另一个会话的记录互不可见
  retention.record("conv-C", [eid(7)], 1, 1);
  assert.deepEqual(retention.peekExpired(K, 100, 3), [], "conv-B 的列出结果不含 conv-C 的记录");
  assert.deepEqual(retention.peekExpired("conv-C", 100, 3), [eid(7)]);
  retention.clear("conv-C");

  // clear（换页成功后）：只清不返回
  retention.record(K, [eid(8)], 1, 1);
  assert.equal(retention.clear(K), undefined);
  assert.deepEqual(retention.peekAll(K), [], "clear 后队列为空");

  // 列出顺序：先按窗口列出（跨多条、保持入队顺序），再按预算从队首列
  retention.record(K, [eid(61), eid(62)], 1, 1);
  retention.record(K, [eid(63)], 2, 1);
  retention.record(K, [eid(64)], 3, 2);
  retention.record(K, [eid(65)], 100, 2);
  assert.deepEqual(
    retention.peekExpired(K, 3, 3),
    [eid(61), eid(62), eid(63), eid(64)],
    "先按窗口列出 seq 1、2（maxArrivalSeq < 下界）；seq 3 恰在下界保留，但余 2 + 2 > 3 → 再从队首列出 64",
  );
  retention.confirmStripped(K, [eid(61), eid(62), eid(63), eid(64)]);
  assert.deepEqual(retention.peekAll(K), [eid(65)], "只留最新的 2 个 block");
});

test("PLANNER_RECENT_WINDOW 与 Planner 近期群聊窗口同源且为 10", () => {
  assert.equal(PLANNER_RECENT_WINDOW, 10);
  assert.equal(PLANNER_RECENT_WINDOW, PLANNER_RECENT_CONTEXT_MAX, "图片滞留窗口必须与 Planner 读取的最近 N 条群消息一致，不得各自漂移");
});

/** 单测用的最小假会话：一个带图 entry + 一个纯文本 entry；write 的结算结果可配置。 */
function stripStatusConv(options: { writeStatus?: string; fail?: "context" | "submit" | "status" }) {
  const withImage: Message = { role: "user", content: [{ type: "text", text: "看图" }, { type: "image", data: new Uint8Array([1]), mimeType: "image/jpeg" }] } as Message;
  const plain: Message = { role: "user", content: [{ type: "text", text: "纯文本" }] } as Message;
  const writes: { kind: string; edits: number }[] = [];
  let stripped = false;
  const conv = {
    id: 7,
    context: async () => {
      if (options.fail === "context") throw new Error("context boom");
      return {
        entries: [{ id: 1, kind: "pi.user" }, { id: 2, kind: "pi.user" }],
        contributions: [stripped ? [plain] : [withImage], [plain]],
        head: undefined,
      };
    },
    submit: async (input: { type: string; entry?: { kind: string; edits?: unknown[] } }) => {
      if (options.fail === "submit") throw new Error("submit boom");
      const isWrite = input.type === "write";
      if (isWrite) writes.push({ kind: input.entry?.kind ?? "", edits: input.entry?.edits?.length ?? 0 });
      return {
        id: writes.length + 1,
        wait: async () => ({ status: "done" }),
        status: async () => {
          if (options.fail === "status") throw new Error("status boom");
          if (isWrite && options.writeStatus !== "unanswered") stripped = true;
          return { status: isWrite ? (options.writeStatus ?? "done") : "done" };
        },
      };
    },
  } as unknown as Conversation;
  return { conv, writes, isStripped: () => stripped };
}

test("stripRoundImagesWithStatus：noop / ok / unanswered 三态；stripRoundImages 保持返回 number 兼容", async () => {
  // 无目标 → noop
  const empty = stripStatusConv({});
  assert.deepEqual(await stripRoundImagesWithStatus(empty.conv, [], BACKGROUND_CONTEXT), { status: "noop", stripped: 0 });
  // 目标 entry 已无图 / 已换页离开活跃页 → noop（可安全确认移除）
  const plainOnly = stripStatusConv({});
  assert.deepEqual(await stripRoundImagesWithStatus(plainOnly.conv, [eid(2), eid(99)], BACKGROUND_CONTEXT), { status: "noop", stripped: 0 });
  assert.equal(plainOnly.writes.length, 0, "noop 绝不提交空 edits");
  // done → ok
  const ok = stripStatusConv({});
  assert.deepEqual(await stripRoundImagesWithStatus(ok.conv, [eid(1)], BACKGROUND_CONTEXT), { status: "ok", stripped: 1 });
  assert.equal(ok.isStripped(), true);
  assert.deepEqual(await stripRoundImagesWithStatus(ok.conv, [eid(1)], BACKGROUND_CONTEXT), { status: "noop", stripped: 0 }, "幂等：已剥离再调为 noop");
  // queued（忙态入队）→ ok
  const queued = stripStatusConv({ writeStatus: "queued" });
  assert.deepEqual(await stripRoundImagesWithStatus(queued.conv, [eid(1)], BACKGROUND_CONTEXT), { status: "ok", stripped: 1 });
  // unanswered → 不可确认移除
  const unanswered = stripStatusConv({ writeStatus: "unanswered" });
  assert.deepEqual(await stripRoundImagesWithStatus(unanswered.conv, [eid(1)], BACKGROUND_CONTEXT), { status: "unanswered", stripped: 0 });
  assert.equal(unanswered.isStripped(), false, "unanswered 视为未剥离");
  // 三种抛错路径原样抛出（由调用方决定保留跟踪）
  for (const fail of ["context", "submit", "status"] as const) {
    const broken = stripStatusConv({ fail });
    await assert.rejects(stripRoundImagesWithStatus(broken.conv, [eid(1)], BACKGROUND_CONTEXT), /boom/, `${fail} 抛错必须上抛`);
  }
  // 兼容：stripRoundImages 仍返回 number
  const compat = stripStatusConv({});
  assert.equal(await stripRoundImages(compat.conv, [eid(1)], BACKGROUND_CONTEXT), 1);
  assert.equal(await stripRoundImages(compat.conv, [eid(1)], BACKGROUND_CONTEXT), 0, "幂等再剥返回 0");
  const unansweredCompat = stripStatusConv({ writeStatus: "unanswered" });
  assert.equal(await stripRoundImages(unansweredCompat.conv, [eid(1)], BACKGROUND_CONTEXT), 0, "unanswered 返回 0");
});

test("runtime.ts 接线契约：两阶段非破坏剥离、纯文本候选无条件先剥滞留旧图、强制换页清 placedImageEntries、backlog 与水位联动", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  // SubmitRoundInput.maxArrivalSeq 可选
  const inputIface = src.slice(src.indexOf("export interface SubmitRoundInput {"), src.indexOf("export interface RoundEngineDeps {"));
  assert.match(inputIface, /maxArrivalSeq\?: number/, "SubmitRoundInput 应声明可选 maxArrivalSeq");

  const engineStart = src.indexOf("export function createRoundEngine(");
  const submitStart = src.indexOf("async function submitRound(", engineStart);
  const compactStart = src.indexOf("async function compactWithGuard(", submitStart);
  const burstStart = src.indexOf("async function flushBurst(", compactStart);
  const shardStart = src.indexOf("async function submitShardRound(", burstStart);
  assert.ok(engineStart !== -1 && submitStart > engineStart && compactStart > submitStart && burstStart > compactStart && shardStart > burstStart);
  const engineHead = src.slice(engineStart, submitStart);
  const submitBody = src.slice(submitStart, compactStart);
  const compactBody = src.slice(compactStart, burstStart);
  const burstBody = src.slice(burstStart, shardStart);
  const shardBody = src.slice(shardStart, src.indexOf("\nasync function ", shardStart + 1));

  assert.match(engineHead, /const imageRetention = createWindowImageRetention\(\)/, "轮引擎应持有一份纯内存图片滞留追踪器");
  // 两阶段：先 peek / record，再 stripRoundImagesWithStatus，仅 ok / noop 才 confirmStripped；finally 里不再出现破坏性 drain / pop
  const settle = submitBody.slice(submitBody.indexOf("const settleImageRetention"), submitBody.indexOf("let lastPlacedEntryId"));
  assert.match(settle, /imageRetention\.record\(convKey, placedImageEntries, input\.maxArrivalSeq,/, "群聊带图轮先按 entry 登记到滞留队列");
  assert.match(settle, /imageRetention\.peekExpired\(convKey, windowFloorSeq, 3\)/, "按窗口下界与 3 个 block 预算列出待剥离项");
  assert.match(settle, /imageRetention\.peekAll\(convKey\)/, "私聊 / 无 maxArrivalSeq / 纯文本兜底列出全部滞留项立刻剥离");
  assert.match(settle, /imageRetention\.record\(convKey, placedImageEntries, 0,/, "immediate 分支剥离失败时本轮带图 entry 以 maxArrivalSeq 0 登记待下轮重试");
  assert.doesNotMatch(submitBody, /imageRetention\.(drainAll|popExpired)\(/, "运行时不得使用破坏性 drain / pop（剥离失败会丢跟踪）");
  assert.match(submitBody, /stripRoundImagesWithStatus\(/, "剥离必须拿明确状态");
  assert.match(submitBody, /outcome\.status === "unanswered"/, "unanswered 不可确认移除");
  assert.match(submitBody, /imageRetention\.confirmStripped\(convKey, entryIds\)/, "仅 ok / noop 后确认出队");
  assert.match(submitBody, /PLANNER_RECENT_WINDOW/, "窗口下界取 recent 末尾 PLANNER_RECENT_WINDOW 条");
  // 纯文本候选：切换条件不再绑定 activeImageBlocks.length；无论本轮有无新图都先安全剥离滞留旧图，失败中止切换
  assert.doesNotMatch(submitBody, /!modelSupportsImage\(next\.candidate\.config\) && activeImageBlocks\.length > 0/, "切换纯文本候选的前置剥离不得绑定本轮有新图");
  const failover = submitBody.slice(submitBody.indexOf("if (classification.failover && next && canSwitchToNext) {"));
  const failoverBlock = failover.slice(0, failover.indexOf("sameModelRetried = false;"));
  assert.match(failoverBlock, /if \(!modelSupportsImage\(next\.candidate\.config\)\) \{/, "只要下一候选是纯文本就进入前置剥离");
  assert.match(failoverBlock, /stripRetainedImagesForTextModel\([^)]*\)\)\) break candidateLoop;/, "滞留旧图剥离失败 / 未确认必须中止切换");
  assert.match(failoverBlock, /if \(activeImageBlocks\.length > 0\) \{/, "仅本轮有新图才剥本轮 entry 与改写提示");
  // 首选即纯文本（单候选与多候选共用同一候选环）：开跑前先安全剥离滞留旧图
  assert.ok(/if \(!modelSupportsImage\(activeCfg\)\) \{\s*imageFallbackStripped = true;\s*await stripRetainedImagesForTextModel\(/.test(submitBody), "候选环（含单候选）开跑前剥离");
  assert.ok((submitBody.match(/await stripRetainedImagesForTextModel\(/g) ?? []).length >= 2, "候选环开跑 + failover 两处都要走安全剥离（单候选与多候选共用同一候选环）");
  // 强制换页成功：旧页的 placedImageEntries 同步清空（不再按 entry 记账）——单候选与多候选共用同一处 context_overflow 换页
  assert.equal(
    (submitBody.match(/cleared\.compacted\) \{\s*lastPlacedEntryId = undefined;\s*(?:\/\/[^\n]*\n\s*)?placedImageEntries\.length = 0;/g) ?? []).length,
    1,
    "context_overflow 强制换页成功要清空 placedImageEntries",
  );
  // 单候选末次尝试前的预置换页是另一处：成功时只清 lastPlacedEntryId、不动 placedImageEntries（两处语义刻意不同，合并循环时不得抹平）
  const forcedCompactBlocks = [...submitBody.matchAll(/if \(cleared\.compacted\) \{([\s\S]*?)\n\s*\}/g)].map((m) => m[1]!);
  assert.equal(forcedCompactBlocks.length, 2, "预置换页（单候选）+ context_overflow 换页两处");
  assert.equal(forcedCompactBlocks.filter((block) => block.includes("placedImageEntries.length = 0;")).length, 1, "仅 context_overflow 换页成功清空 placedImageEntries");
  const presetCompact = forcedCompactBlocks.find((block) => !block.includes("placedImageEntries")) ?? "";
  assert.match(presetCompact, /lastPlacedEntryId = undefined;/, "单候选预置换页成功只清 lastPlacedEntryId、不清 placedImageEntries");
  // 窗口下界在 submitRound 的结算闭包里读当前 recent（flushBurst / submitShardRound 在 await submitRound 之后不得读 recent）
  assert.match(submitBody, /recent\.get\(chatKey\)[^;]*\.slice\(-PLANNER_RECENT_WINDOW\)/, "窗口下界应取当前 recent 末尾 PLANNER_RECENT_WINDOW 条");
  // finally 顺序契约：结算（剥离）必须在释放在途登记之前
  const settleFinally = submitBody.slice(submitBody.indexOf("// 当轮结算立刻剥离"), submitBody.indexOf("// 当轮结算立刻剥离") + 800);
  assert.ok(settleFinally.indexOf("await settleImageRetention();") !== -1 && settleFinally.indexOf("await settleImageRetention();") < settleFinally.indexOf("releaseTrackedInFlight()"), "finally 中图片结算必须在释放在途登记之前");
  assert.ok(burstBody.indexOf("recent.get(") < burstBody.indexOf("await submitRound("), "flushBurst 读取 recent 必须在 await submitRound 之前");
  assert.ok(!shardBody.slice(shardBody.indexOf("await submitRound(")).includes("recent.get("), "submitShardRound 在 await submitRound 之后不得读 recent");
  // flushBurst / submitShardRound 传入本轮覆盖的最大 arrivalSeq
  assert.match(burstBody, /maxArrivalSeq: maxArrivalSeq\(\[...burst\.messages, ...roundContext\.seen\]\)/, "answer 轮应传入 burst + 注入背景的最大 arrivalSeq");
  assert.match(shardBody, /maxArrivalSeq: maxArrivalSeq\(fresh\)/, "ambient 轮应传入本拍 fresh 的最大 arrivalSeq");
  // 换页成功后清空该会话队列
  const compactGuard = compactBody.slice(compactBody.indexOf("const result = await fish.compact(conv, force);"));
  assert.match(compactGuard, /if \(result\.compacted\) imageRetention\.clear\(String\(conv\.id\)\)/, "换页成功后应清空该会话的图片滞留队列");

  // ── 跳拍待补齐队列（审查 F-4ffb63b2c032）：skip 入队完整条目、allow 合并、advanceSeenSeq 时按水位清理 ──
  assert.match(engineHead, /const skippedBacklog = new Map<string, EngageShardItem\[\]>\(\)/, "按会话隔离的内存待补齐队列");
  assert.match(engineHead, /function advanceSeenSeq\([^)]*\)[^{]*\{[\s\S]*?skippedBacklog/, "advanceSeenSeq 必须同步淘汰待补齐队列里已被水位覆盖的条目");
  const gate = src.slice(src.indexOf("async function gateShardBeat("), shardStart);
  assert.ok(gate.length > 0 && gate.length < src.length - shardStart + 2000, "未找到 gateShardBeat");
  assert.match(gate, /decision\.action === "skip"\) \{[\s\S]*?stashSkippedShardItems\(/, "skip 拍把完整 incoming（含 payload / replyIds）入队，而不是直接丢给 recent 重建");
  assert.match(gate, /mergeSkippedShardItems\(/, "allow 拍先合并待补齐队列");
  assert.ok(gate.indexOf("mergeSkippedShardItems(") < gate.indexOf("mergeSkippedRecentItems("), "队列里的完整条目优先于从 recent 重建的降级副本");
});
