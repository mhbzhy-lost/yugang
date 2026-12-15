/**
 * 自由活动模式时序测试（2026-11-06 合并：docs/plans/2026-11-06-engage-merge-free-only.md F5）。
 *
 * 状态机层用 fakeClock 驱动真实 createEngageNext；flag（lastSeenByModel）推进语义在
 * runtime.ts 私有（import 期读 env/模型配置，测试起不来），按 verify-free-mode 的先例
 * 用源码形态断言钉住接线。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createEngageNext, type EngageShardItem } from "../src/qq/engage-next.ts";
import { isCurfewAt } from "../src/qq/curfew.ts";
import { engageSettingsOf, loadFishConfig } from "../src/fish-config.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeClock, localAt } from "../scripts/lib/fake-clock.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GROUP = "qq:group:42";

function shardItem(seq: number): EngageShardItem {
  return { arrivalSeq: seq, messageId: 9000 + seq, userId: 1000 + seq, nickname: `甲${seq}`, text: `消息${seq}`, at: seq };
}

interface Rig {
  engage: ReturnType<typeof createEngageNext>;
  clock: ReturnType<typeof fakeClock>;
  submits: { chatKey: string; items: readonly EngageShardItem[] }[];
  stop(): void;
}

function rig(options: { base?: number; busy?: () => boolean; yieldTo?: () => boolean } = {}): Rig {
  const clock = fakeClock(options.base ?? localAt(10));
  const submits: { chatKey: string; items: readonly EngageShardItem[] }[] = [];
  const engage = createEngageNext({
    groups: () => [GROUP],
    busy: options.busy ?? (() => false),
    ...(options.yieldTo !== undefined ? { yieldTo: options.yieldTo } : {}),
    onShard: (chatKey, items) => {
      submits.push({ chatKey, items });
    },
    config: () => ({ freeSeconds: 60, freeBrowseChance: 0, freeBatchMax: 50 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tickMs: 1_000,
    random: () => 0.9,
  });
  engage.start();
  return {
    engage,
    clock,
    submits,
    stop: () => engage.stop(),
  };
}

test("自由拍：到期一次性提交收集器全部消息，保到达序", () => {
  const r = rig();
  r.clock.advance(2_000);
  for (const seq of [1, 2, 3]) r.engage.collectShard(GROUP, shardItem(seq));
  r.clock.advance(60_000);
  assert.equal(r.submits.length, 1);
  assert.deepEqual(r.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2, 3]);
  r.stop();
});

test("宵禁拍：有消息也不提交，消息保留到白天第一拍（2026-11-06 合并语义）", () => {
  // 凌晨 3 点起跑
  const r = rig({ base: localAt(3) });
  r.clock.advance(2_000);
  r.engage.collectShard(GROUP, shardItem(1));
  r.engage.collectShard(GROUP, shardItem(2));
  r.clock.advance(60_000);
  assert.equal(r.submits.length, 0, "宵禁内不提交 ambient 拍");
  // 推进到早上 8 点后（localAt(3) + 5h = 8 点）
  r.clock.advance(5 * 3_600_000 - 62_000);
  r.clock.advance(60_000);
  assert.equal(r.submits.length, 1, "白天第一拍要把夜里攒的消息提交");
  assert.deepEqual(r.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2], "夜里保留的消息不能丢");
  r.stop();
});

test("禁言时段边界：宵禁 00:00–08:00、午休 12:00–14:00、晚饭 18:00–19:00", () => {
  assert.equal(isCurfewAt(localAt(0, 0)), true);
  assert.equal(isCurfewAt(localAt(7, 59)), true);
  assert.equal(isCurfewAt(localAt(8, 0)), false);
  assert.equal(isCurfewAt(localAt(11, 59)), false);
  assert.equal(isCurfewAt(localAt(12, 0)), true);
  assert.equal(isCurfewAt(localAt(13, 59)), true);
  assert.equal(isCurfewAt(localAt(14, 0)), false);
  assert.equal(isCurfewAt(localAt(17, 59)), false);
  assert.equal(isCurfewAt(localAt(18, 0)), true);
  assert.equal(isCurfewAt(localAt(18, 59)), true);
  assert.equal(isCurfewAt(localAt(19, 0)), false);
});

test("午休与晚饭禁言拍：不提交自由拍也不掷空拍自主门，解禁第一拍顺延提交", () => {
  for (const [label, startHour, endHour] of [
    ["午休", 12, 14],
    ["晚饭", 18, 19],
  ] as const) {
    const clock = fakeClock(localAt(startHour, 10));
    const submits: { chatKey: string; items: readonly EngageShardItem[] }[] = [];
    let idleCount = 0;
    const engage = createEngageNext({
      groups: () => [GROUP],
      busy: () => false,
      onShard: (chatKey, items) => {
        submits.push({ chatKey, items });
      },
      onFreeIdle: () => {
        idleCount += 1;
      },
      config: () => ({ freeSeconds: 60, freeBrowseChance: 1, freeBatchMax: 50 }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      tickMs: 1_000,
      random: () => 0,
    });
    engage.start();
    // 空拍不掷自主门
    clock.advance(61_000);
    assert.equal(idleCount, 0, `${label}空拍不得触发自主门`);
    // 有消息也不提交自由拍
    engage.collectShard(GROUP, shardItem(1));
    engage.collectShard(GROUP, shardItem(2));
    clock.advance(60_000);
    assert.equal(submits.length, 0, `${label}内不得提交自由拍`);
    // 推进到解禁时刻（endHour:00）后再走一拍
    const remainMs = localAt(endHour, 0) - clock.now();
    clock.advance(remainMs + 60_000);
    assert.equal(submits.length, 1, `${label}解禁后第一拍应提交攒下的消息`);
    assert.deepEqual(submits[0]?.items.map((m) => m.arrivalSeq), [1, 2]);
    engage.stop();
  }
});

test("flag 推进：answer 与 ambient 轮只推到本轮实际覆盖序号，严禁在 await submitRound 后现读 recent 吞掉推理期间新消息", () => {
  const runtime = readFileSync(`${ROOT}src/app/rounds.ts`, "utf8");

  const flushStart = runtime.indexOf("async function flushBurst(");
  const shardStart = runtime.indexOf("async function submitShardRound(");
  assert.ok(flushStart > 0 && shardStart > flushStart, "未找到 flushBurst / submitShardRound");
  const flushBody = runtime.slice(flushStart, shardStart);
  const shardBody = runtime.slice(shardStart);

  // flushBurst（answer 轮）：只按本轮 burst + 注入背景推进水位；submitRound 之后不得再读 recent
  const flushAfterSubmit = flushBody.slice(flushBody.indexOf("await submitRound("));
  assert.ok(
    flushAfterSubmit.includes("advanceSeenSeq(conv.id, maxArrivalSeq([...burst.messages, ...roundContext.seen]))"),
    "answer 轮必须按本轮实际覆盖的 burst + roundContext.seen 推进水位",
  );
  assert.ok(
    !flushAfterSubmit.includes("recent.get("),
    "answer 轮在 await submitRound 之后绝不能再读 recent（会误标推理期间新消息为已读）",
  );

  // submitShardRound（ambient 轮）：只按本拍实际提交的 fresh 推进水位；submitRound 之后不得再读 recent
  const shardAfterSubmit = shardBody.slice(shardBody.indexOf("await submitRound("));
  assert.ok(
    shardAfterSubmit.includes("advanceSeenSeq(conv.id, maxArrivalSeq(fresh))"),
    "ambient 轮必须只按本拍实际提交的 fresh 推进水位",
  );
  assert.ok(
    !shardAfterSubmit.includes("recent.get("),
    "ambient 轮在 await submitRound 之后绝不能再读 recent（会误标推理期间新消息为已读）",
  );
});

test("水位边界回归：@ 轮推理期间新到的非 @ 消息不被误标已读，下一拍自由拍完整保留", async () => {
  const { withContext } = await import("../src/qq/debounce.ts");
  // 模拟群里先有 seq 1..9，随后 seq=10 触发 @ 轮（answerContextSize=2 只取 8,9 作背景），
  // 推理期间群友又发了 seq=11, 12（进入下一拍 shard）
  const bucketBefore = Array.from({ length: 10 }, (_, i) => ({
    arrivalSeq: i + 1,
    messageId: 1000 + i + 1,
    userId: 100 + i,
    nickname: `u${i + 1}`,
    text: `t${i + 1}`,
    at: i + 1,
  }));
  const anchor = {
    chatKey: GROUP,
    userId: 200,
    nickname: "主人",
    text: "早晚给你配了",
    mentionsBot: true,
    messageId: 1010,
    arrivalSeq: 10,
    images: [],
    imageSegments: [],
    replyIds: [],
    at: 10,
  };
  const burstMessages = [{
    arrivalSeq: 10,
    messageId: 1010,
    userId: 200,
    nickname: "主人",
    text: "早晚给你配了",
    mentionsBot: true,
    images: [],
    imageSegments: [],
    replyIds: [],
    at: 10,
  }];
  const roundContext = withContext(anchor, bucketBefore, burstMessages, {
    master: "200",
    messages: {},
    backgroundLimit: 2,
    seenSeq: 0,
  });
  const watermark = Math.max(
    ...[...burstMessages, ...roundContext.seen]
      .map((m) => m.arrivalSeq)
      .filter((s): s is number => s !== undefined),
  );
  assert.equal(watermark, 10, "水位应推进到本轮最大序号 10（seq 1..9 含被截断的 1..7 均落在水位下）");

  const nextShard = [shardItem(11), shardItem(12)];
  const fresh = nextShard.filter((m) => m.arrivalSeq === undefined || m.arrivalSeq > watermark);
  assert.deepEqual(
    fresh.map((m) => m.arrivalSeq),
    [11, 12],
    "推理期间新到的 seq 11, 12 不得被上一轮水位吞掉",
  );
});

test("纯输出任务轮（browse/remind/news）不推进 flag（源码形态断言）", () => {
  const runtime = readFileSync(`${ROOT}src/app/rounds.ts`, "utf8");
  const submitBrowse = runtime.indexOf("async function submitBrowseOpportunity");
  const submitBrowseEnd = runtime.indexOf("}", runtime.indexOf("await submitRound", submitBrowse));
  const browseBody = runtime.slice(submitBrowse, submitBrowseEnd);
  assert.ok(submitBrowse > 0, "submitBrowseOpportunity 必须存在");
  assert.ok(!browseBody.includes("advanceSeenSeq"), "自主轮不注入群消息，不得推 flag");
});

test("@ 轮背景两态：answerContextSize 缺省全量、设了截最近 N（backgroundFor 纯函数）", async () => {
  const { backgroundFor } = await import("../src/qq/debounce.ts");
  const bucket = Array.from({ length: 30 }, (_, index) => ({
    arrivalSeq: index + 1,
    userId: 100 + index,
    nickname: `u${index}`,
    text: `t${index + 1}`,
    at: 0,
  }));
  const anchor = {
    chatKey: "qq:group:42",
    userId: 7,
    nickname: "甲",
    text: "锚点",
    mentionsBot: true,
    messageId: 20,
    arrivalSeq: 20,
    images: [],
    imageSegments: [],
    replyIds: [],
    at: 0,
  };
  const burst = [
    { userId: 7, nickname: "甲", text: "锚点", at: 0, mentionsBot: true, replyIds: [], messageId: 20, arrivalSeq: 20 },
  ];
  const full = backgroundFor(anchor as never, bucket, burst);
  assert.equal(full.length, 19, "缺省全量（锚点前 19 条，seq 1-19 减 burst 内 1 条）");
  const capped = backgroundFor(anchor as never, bucket, burst, 5);
  assert.deepEqual(capped.map((line) => line.text), ["t15", "t16", "t17", "t18", "t19"], "设了 N=5 取最近 5 条");
});

test("engage.byGroup：按群覆盖校验与运行侧合并（engageSettingsOf）", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-bygroup-"));
  const path = join(dir, "fish.config.json");
  const write = (value: unknown): void => writeFileSync(path, JSON.stringify(value));
  const load = () => loadFishConfig({ path });

  write({ engage: { freeSeconds: 60, freeBrowsePerHour: 1.5, freeBatchMax: 50, byGroup: {
    "174408629": { freeSeconds: 1200, freeBatchMax: 20, answerContextSize: 20, freeBrowsePerHour: 0.5 },
    "abc": { freeSeconds: 30 },
    "999": { freeSeconds: 99999 },
    "777": { freeSeconds: 30, badKey: 1 },
  } } });
  const loaded = load();
  const c = loaded.config.engage;
  assert.equal(c.byGroup?.["174408629"]?.freeSeconds, 1200);
  assert.equal(c.byGroup?.["174408629"]?.freeBatchMax, 20);
  assert.equal(c.byGroup?.["174408629"]?.answerContextSize, 20);
  assert.equal(c.byGroup?.["abc"], undefined, "非群号键剔除");
  assert.equal(c.byGroup?.["999"]?.freeSeconds, undefined, "越界覆盖键剔除");
  assert.ok(loaded.problems.some((p) => p.includes("999 不是群号") || p.includes("999")), `非法群号要有告警：${loaded.problems}`);
  assert.ok(loaded.problems.some((p) => p.includes("badKey")), "覆盖块未知键要告警");

  // 合并语义：命中群覆盖生效，未命中回落全局；人格后缀也认前缀；私聊走全局
  const settings = (chatKey: string) => engageSettingsOf(loaded.config, chatKey);
  assert.equal(settings("qq:group:174408629").freeSeconds, 1200, "命中群覆盖");
  assert.equal(settings("qq:group:174408629#长征机").freeSeconds, 1200, "人格后缀也认");
  assert.equal(settings("qq:group:174408629").freeBatchMax, 20);
  assert.equal(settings("qq:group:174408629").answerContextSize, 20);
  assert.equal(settings("qq:group:659976571").freeSeconds, 60, "未命中群回落全局");
  assert.equal(settings("qq:group:659976571").answerContextSize, undefined, "未覆盖键回落全局（不设）");
  assert.equal(settings("qq:group:174408629").freeBrowsePerHour, 0.5, "命中群覆盖 freeBrowsePerHour");
  assert.equal(settings("qq:group:659976571").freeBrowsePerHour, 1.5, "未命中群回落全局 freeBrowsePerHour");
  assert.equal(settings("qq:private:1").freeSeconds, 60, "私聊走全局");

  // 超长拍长合法（大群降频旋钮）
  write({ engage: { freeSeconds: 1200 } });
  assert.equal(load().config.engage.freeSeconds, 1200, "freeSeconds 全局也放宽到 3600");
  assert.equal(load().config.engage.freeBrowsePerHour, 1, "不写 freeBrowsePerHour 取缺省 1");
  assert.equal(engageSettingsOf(load().config, "qq:group:42").freeBrowsePerHour, 1, "运行侧合并同样缺省 1");
});

test("engage.answerSenderHistorySize：全局与 byGroup 合法范围 0–20、越界告警剔除、engageSettingsOf 合并", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-sender-history-"));
  const path = join(dir, "fish.config.json");
  const write = (value: unknown): void => writeFileSync(path, JSON.stringify(value));
  const load = () => loadFishConfig({ path });

  // 两端都合法，向下取整
  write({ engage: { answerSenderHistorySize: 0 } });
  let loaded = load();
  assert.equal(loaded.config.engage.answerSenderHistorySize, 0, "0 = 关闭，合法");
  assert.ok(!loaded.problems.some((p) => p.includes("answerSenderHistorySize")), `0 不该告警：${loaded.problems}`);

  write({ engage: { answerSenderHistorySize: 7.9, byGroup: { "174408629": { answerSenderHistorySize: 20 }, "659976571": { answerSenderHistorySize: 3.2 } } } });
  loaded = load();
  assert.equal(loaded.config.engage.answerSenderHistorySize, 7, "向下取整");
  assert.equal(loaded.config.engage.byGroup?.["174408629"]?.answerSenderHistorySize, 20, "上界 20 合法");
  assert.equal(loaded.config.engage.byGroup?.["659976571"]?.answerSenderHistorySize, 3, "byGroup 同样向下取整");

  // 越界：全局回默认（不设）并告警；byGroup 越界只剔该键并告警
  write({ engage: { answerSenderHistorySize: 21, byGroup: { "174408629": { answerSenderHistorySize: -1 } } } });
  loaded = load();
  assert.equal(loaded.config.engage.answerSenderHistorySize, undefined, "越界全局不生效");
  assert.ok(loaded.problems.some((p) => p.includes("answerSenderHistorySize 必须在 0–20")), `越界要有告警：${loaded.problems}`);
  assert.equal(loaded.config.engage.byGroup?.["174408629"], undefined, "覆盖块全部非法则丢弃该群覆盖");
  assert.ok(loaded.problems.some((p) => p.includes("174408629") && p.includes("answerSenderHistorySize")), "byGroup 越界告警要带群号");

  // 合并：命中群覆盖优先，未覆盖回落全局；两边都不设则不带键
  write({ engage: { answerSenderHistorySize: 4, byGroup: { "174408629": { answerSenderHistorySize: 0 }, "659976571": {} } } });
  loaded = load();
  const settings = (chatKey: string) => engageSettingsOf(loaded.config, chatKey);
  assert.equal(settings("qq:group:174408629").answerSenderHistorySize, 0, "群覆盖 0 优先于全局 4");
  assert.equal(settings("qq:group:174408629#长征机").answerSenderHistorySize, 0, "人格后缀也认");
  assert.equal(settings("qq:group:659976571").answerSenderHistorySize, 4, "未覆盖键回落全局");
  write({ engage: { freeSeconds: 60 } });
  assert.ok(!("answerSenderHistorySize" in engageSettingsOf(load().config, "qq:group:42")), "两边都不设不带键");
});

test("按群拍长驱动状态机：byGroup 群按覆盖拍长提交，其它群按全局", () => {
  const clock = fakeClock(localAt(10));
  const submits: string[] = [];
  const engage = createEngageNext({
    groups: () => ["qq:group:42", "qq:group:99"],
    busy: () => false,
    onShard: (chatKey) => {
      submits.push(chatKey);
    },
    config: (chatKey: string) => (chatKey === "qq:group:99"
      ? { freeSeconds: 120, freeBrowseChance: 0, freeBatchMax: 50 }
      : { freeSeconds: 60, freeBrowseChance: 0, freeBatchMax: 50 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tickMs: 1_000,
    random: () => 0.9,
  });
  engage.start();
  clock.advance(2_000);
  engage.collectShard("qq:group:42", shardItem(1));
  engage.collectShard("qq:group:99", shardItem(1));
  clock.advance(60_000);
  assert.deepEqual(submits, ["qq:group:42"], "60 秒拍只触发全局拍长的群");
  clock.advance(60_000);
  assert.deepEqual(submits, ["qq:group:42", "qq:group:99"], "120 秒拍的群到点提交");
  engage.stop();
});
