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
import { createEngageNext, DEFAULT_FREE_BROWSE_PER_HOUR, FREE_BEAT_INCOMPLETE_SETTLE_MS, FREE_BEAT_MAX_SETTLE_DELAY_MS, FREE_BEAT_SETTLE_MS, FREE_BROWSE_JITTER, FREE_BROWSE_QUIET_MS, type EngageShardItem, type EngageTickConfig } from "../src/channel/engage-next.ts";
import { isCurfewAt } from "../src/qq/curfew.ts";
import { engageSettingsOf, loadFishConfig } from "../src/fish-config.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeClock, localAt } from "../scripts/lib/fake-clock.ts";
import { loadDefaultMessages } from "../src/prompt/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GROUP = "qq:group:42";

function shardItem(seq: number): EngageShardItem {
  return { arrivalSeq: seq, messageId: 9000 + seq, userId: 1000 + seq, nickname: `甲${seq}`, text: `消息${seq}`, at: seq };
}

/** 自主门到点时 onFreeIdle 收到的回调快照（含触发时刻）。 */
interface IdleFire {
  chatKey: string;
  at: number;
  gate: { windowId: string; topic: string; open: boolean };
}

interface Rig {
  engage: ReturnType<typeof createEngageNext>;
  clock: ReturnType<typeof fakeClock>;
  submits: { chatKey: string; items: readonly EngageShardItem[] }[];
  idles: IdleFire[];
  logs: string[];
  /** random() 被调用次数（采样一次 = 1；门开时 topic 再用 1）。 */
  randomCalls(): number;
  stop(): void;
}

interface RigOptions {
  base?: number;
  busy?: () => boolean;
  yieldTo?: () => boolean;
  /** 每 tick 现读的配置；缺省 freeBrowsePerHour=0（自主门恒关，shard 用例不受静默计时干扰）。 */
  config?: EngageTickConfig | ((chatKey: string) => EngageTickConfig);
  random?: () => number;
  /** 拍末尾静默防硬切注入：静默阈值 / 顺延硬上限（毫秒）；缺省走状态机缺省（8s / 20s，受拍长封顶）。 */
  settleMs?: number;
  maxSettleDelayMs?: number;
  /** 手动拍模式（离线回放）：tick 既不出自由拍也不开自主门。 */
  manualBeats?: boolean;
}

const IDLE_OFF: EngageTickConfig = { freeSeconds: 60, freeBrowsePerHour: 0, freeBatchMax: 50 };
/** 4 次/小时：均值 15 分钟，抖动区间 10.5–19.5 分钟。 */
const IDLE_4_PER_HOUR: EngageTickConfig = { freeSeconds: 60, freeBrowsePerHour: 4, freeBatchMax: 50 };

function rig(options: RigOptions = {}): Rig {
  const clock = fakeClock(options.base ?? localAt(10));
  const submits: { chatKey: string; items: readonly EngageShardItem[] }[] = [];
  const idles: IdleFire[] = [];
  const logs: string[] = [];
  let randomCalls = 0;
  const fixed = options.config && typeof options.config !== "function" ? options.config : undefined;
  const engage = createEngageNext({
    groups: () => [GROUP],
    busy: options.busy ?? (() => false),
    ...(options.manualBeats !== undefined ? { manualBeats: options.manualBeats } : {}),
    ...(options.yieldTo !== undefined ? { yieldTo: options.yieldTo } : {}),
    onShard: (chatKey, items) => {
      submits.push({ chatKey, items });
    },
    onFreeIdle: (chatKey, gate) => {
      idles.push({ chatKey, at: clock.now(), gate });
    },
    config: (chatKey) => (typeof options.config === "function" ? options.config(chatKey) : (fixed ?? IDLE_OFF)),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tickMs: 1_000,
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
    ...(options.maxSettleDelayMs !== undefined ? { maxSettleDelayMs: options.maxSettleDelayMs } : {}),
    random: () => {
      randomCalls += 1;
      return options.random?.() ?? 0.9;
    },
    log: (message) => {
      logs.push(message);
    },
  });
  engage.start();
  return {
    engage,
    clock,
    submits,
    idles,
    logs,
    randomCalls: () => randomCalls,
    stop: () => engage.stop(),
  };
}

/** 建相位：首 tick（dt=0）只登记 lastTickAt，静默计时从这一刻起算。 */
function phase(r: Rig): void {
  r.clock.advance(1_000);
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

test("拍末尾静默防硬切：拍边界前 2 秒发图、5 秒后补字，图与字合并进同一拍，顺延不推进 lastBeatAt", () => {
  assert.equal(FREE_BEAT_SETTLE_MS, 8_000);
  assert.equal(FREE_BEAT_MAX_SETTLE_DELAY_MS, 20_000);
  const r = rig();
  r.engage.collectShard(GROUP, shardItem(1)); // t=0 建相位：拍边界 t=60
  r.clock.advance(58_000); // t=58
  r.engage.collectShard(GROUP, { ...shardItem(2), text: "[图片 inbound/a.png]", mediaOnly: "image" }); // 拍边界前 2 秒发图
  r.clock.advance(2_000); // t=60 拍边界：2 秒前刚收图 → 顺延不切拍
  assert.equal(r.submits.length, 0, "拍边界前 2 秒内刚收到消息不得硬切");
  r.clock.advance(3_000); // t=63：5 秒后补字
  r.engage.collectShard(GROUP, shardItem(3));
  r.clock.advance(7_000); // t=70：补字后静默 7 秒 < 8 秒 → 仍顺延
  assert.equal(r.submits.length, 0, "补字后静默未满 8 秒不得切拍");
  r.clock.advance(1_000); // t=71：静默满 8 秒 → 出拍
  assert.equal(r.submits.length, 1);
  assert.deepEqual(r.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2, 3], "图与 5 秒后的补字应合并进同一拍");
  // 顺延期间不推进 lastBeatAt：新拍从出拍时刻（t=71）起算，下一边界 t=131
  r.engage.collectShard(GROUP, shardItem(4));
  r.clock.advance(59_000); // t=130
  assert.equal(r.submits.length, 1, "新拍从出拍时刻起算，60 秒内不重复提交");
  r.clock.advance(1_000); // t=131
  assert.equal(r.submits.length, 2, "新拍从出拍时刻起算满 60 秒提交");
  assert.deepEqual(r.submits[1]?.items.map((m) => m.arrivalSeq), [4]);
  r.stop();
});

test("拍末尾静默防硬切：持续每 3 秒发消息的热聊在 60s + 20s 硬上限准时出拍，不饿死", () => {
  const r = rig();
  let seq = 0;
  const drop = (): void => {
    seq += 1;
    r.engage.collectShard(GROUP, shardItem(seq));
  };
  drop(); // t=0 建相位：拍边界 t=60，硬上限 t=80
  let firedAt: number | undefined;
  for (let t = 1; t <= 83; t += 1) {
    r.clock.advance(1_000); // tick @ t
    if (r.submits.length === 1 && firedAt === undefined) firedAt = t;
    if (t % 3 === 0) drop(); // t=3,6,…：每 3 秒一条（tick 之后同刻落消息），任何 tick 前 8 秒内都有新消息
  }
  assert.equal(r.submits.length, 1);
  assert.equal(firedAt, 80, "顺延触达 20s 硬上限（60s + 20s）必须准时出拍，不得被持续来消息饿死");
  assert.equal(r.submits[0]?.items.length, 27, "t=0,3,…,78 共 27 条全部并入这一拍");
  r.stop();
});

test("拍末尾静默防硬切：settleMs=0 禁用顺延；注入 settleMs / maxSettleDelayMs 覆盖缺省且硬上限优先", () => {
  // settleMs=0：拍边界前 2 秒收图仍在边界准时出拍
  const off = rig({ settleMs: 0 });
  off.engage.collectShard(GROUP, shardItem(1)); // t=0 建相位
  off.clock.advance(58_000);
  off.engage.collectShard(GROUP, shardItem(2)); // t=58
  off.clock.advance(2_000); // t=60
  assert.equal(off.submits.length, 1, "settleMs=0 禁用顺延，拍边界准时出拍");
  off.stop();

  // 注入 settleMs=4s / maxSettleDelayMs=6s：静默满 4 秒即出拍（未触硬上限）
  const custom = rig({ settleMs: 4_000, maxSettleDelayMs: 6_000 });
  custom.engage.collectShard(GROUP, shardItem(1)); // t=0 建相位
  custom.clock.advance(58_000);
  custom.engage.collectShard(GROUP, shardItem(2)); // t=58
  custom.clock.advance(3_000); // t=61：静默 3 秒 < 4 秒 → 顺延
  assert.equal(custom.submits.length, 0);
  custom.clock.advance(1_000); // t=62：静默满 4 秒 → 出拍
  assert.equal(custom.submits.length, 1, "注入的 settleMs 生效：静默满 4 秒即出拍");
  custom.stop();

  // 硬上限优先于 settleMs：settleMs=10s 但持续每 3 秒来消息，maxSettleDelayMs=5s → 60s + 5s 准时出拍
  const capped = rig({ settleMs: 10_000, maxSettleDelayMs: 5_000 });
  let seq = 0;
  capped.engage.collectShard(GROUP, shardItem((seq += 1))); // t=0 建相位
  let firedAt: number | undefined;
  for (let t = 1; t <= 68; t += 1) {
    capped.clock.advance(1_000);
    if (capped.submits.length === 1 && firedAt === undefined) firedAt = t;
    if (t % 3 === 0) capped.engage.collectShard(GROUP, shardItem((seq += 1)));
  }
  assert.equal(firedAt, 65, "注入的硬上限生效：60s + 5s 准时出拍");
  assert.equal(capped.submits.length, 1);
  capped.stop();
});

test("拍末尾静默防硬切：15s 短拍解耦 baseFreeMs/3，常规句尾(含左括号)静默满 8s 出拍", () => {
  assert.equal(FREE_BEAT_INCOMPLETE_SETTLE_MS, 14_000);
  const r = rig({ config: { freeSeconds: 15, freeBrowsePerHour: 0, freeBatchMax: 50 } });
  r.engage.collectShard(GROUP, shardItem(1)); // t=0 建相位：拍边界 t=15
  r.clock.advance(13_000); // t=13
  r.engage.collectShard(GROUP, { ...shardItem(2), text: "正常一句（" });
  r.clock.advance(7_000); // t=20：静默 7s < 8s → 仍顺延（不再被 15/3=5s 砍短）
  assert.equal(r.submits.length, 0, "15s 短拍静默未满 8s 不得出拍");
  r.clock.advance(1_000); // t=21：静默满 8s → 出拍
  assert.equal(r.submits.length, 1);
  assert.deepEqual(r.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2]);
  r.stop();
});

test("拍末尾静默防硬切：15s 短拍末条未完待续顺延至 14s，中途补完则回落 8s", () => {
  // 未补完：延到静默满 14s 出拍
  const wait = rig({ config: { freeSeconds: 15, freeBrowsePerHour: 0, freeBatchMax: 50 } });
  wait.engage.collectShard(GROUP, shardItem(1)); // t=0
  wait.clock.advance(13_000); // t=13
  wait.engage.collectShard(GROUP, { ...shardItem(2), text: "我跟你们说" });
  wait.clock.advance(13_000); // t=26：静默 13s < 14s → 仍顺延
  assert.equal(wait.submits.length, 0, "未完待续静默未满 14s 不得出拍");
  wait.clock.advance(1_000); // t=27：静默满 14s → 出拍
  assert.equal(wait.submits.length, 1);
  wait.stop();

  // 中途补完：t=19 补常规句，回落按 8s 静默于 t=27 出拍
  const resume = rig({ config: { freeSeconds: 15, freeBrowsePerHour: 0, freeBatchMax: 50 } });
  resume.engage.collectShard(GROUP, shardItem(1)); // t=0
  resume.clock.advance(13_000); // t=13
  resume.engage.collectShard(GROUP, { ...shardItem(2), text: "我跟你们说" });
  resume.clock.advance(6_000); // t=19：补完
  resume.engage.collectShard(GROUP, { ...shardItem(3), text: "刚才踩坑了" });
  resume.clock.advance(7_000); // t=26：静默 7s < 8s → 顺延
  assert.equal(resume.submits.length, 0);
  resume.clock.advance(1_000); // t=27：静默满 8s → 出拍
  assert.equal(resume.submits.length, 1);
  assert.deepEqual(resume.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2, 3]);
  resume.stop();
});

test("拍末尾静默防硬切：15s 短拍热聊持续发未完消息在 15s + 15s 硬上限准时出拍不饿死", () => {
  const r = rig({ config: { freeSeconds: 15, freeBrowsePerHour: 0, freeBatchMax: 50 } });
  let seq = 0;
  r.engage.collectShard(GROUP, { ...shardItem((seq += 1)), text: "然后" }); // t=0 建相位：拍边界 t=15，硬上限 t=30
  let firedAt: number | undefined;
  for (let t = 1; t <= 33; t += 1) {
    r.clock.advance(1_000);
    if (r.submits.length === 1 && firedAt === undefined) firedAt = t;
    if (t % 3 === 0) r.engage.collectShard(GROUP, { ...shardItem((seq += 1)), text: "然后" });
  }
  assert.equal(r.submits.length, 1);
  assert.equal(firedAt, 30, "15s 短拍持续热聊必须在 15s + 15s 硬上限准时出拍");
  r.stop();
});

test("拍末尾静默防硬切：maxSettleDelayMs 较小不反向压短未完待续尾窗，仅在拍后硬上限截断", () => {
  const r = rig({ maxSettleDelayMs: 5_000 });
  r.engage.collectShard(GROUP, shardItem(1)); // t=0 建相位：拍边界 t=60，硬上限 t=65
  r.clock.advance(58_000); // t=58
  r.engage.collectShard(GROUP, { ...shardItem(2), text: "但是" });
  r.clock.advance(6_000); // t=64：拍后 4s < 5s（静默 6s > 5s，但未完待续尾窗 14s 未被压短）
  assert.equal(r.submits.length, 0, "maxSettleDelayMs=5s 不得反向压短未完待续尾窗导致 t=63 提前切拍");
  r.clock.advance(1_000); // t=65：触达拍后 5s 硬上限 → 出拍
  assert.equal(r.submits.length, 1);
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
  // 推进到早上 8 点：仍在宵禁 [2, 9) 内，再走一拍也不提交
  r.clock.advance(5 * 3_600_000 - 62_000); // 03:00 → 08:00 前一拍边界
  r.clock.advance(60_000);
  assert.equal(r.submits.length, 0, "08:00 仍在宵禁内，不提交 ambient 拍");
  // 推进到 09:00 解禁：第一拍把夜里攒下的消息提交
  r.clock.advance(3_600_000);
  assert.equal(r.submits.length, 1, "09:00 解禁后第一拍要把夜里攒的消息提交");
  assert.deepEqual(r.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2], "夜里保留的消息不能丢");
  r.stop();
});

test("禁言时段边界：仅宵禁 02:00–09:00（左闭右开），原午休 / 晚饭时段已全面放开", () => {
  // 宵禁前：00:00–01:59 不禁言
  assert.equal(isCurfewAt(localAt(0, 0)), false);
  assert.equal(isCurfewAt(localAt(1, 59)), false);
  // 宵禁内：02:00–08:59
  assert.equal(isCurfewAt(localAt(2, 0)), true);
  assert.equal(isCurfewAt(localAt(8, 59)), true);
  // 09:00 解禁，其后全天放开（含原午休 12:00–14:00 与晚饭 18:00–19:00）
  assert.equal(isCurfewAt(localAt(9, 0)), false);
  assert.equal(isCurfewAt(localAt(11, 59)), false);
  assert.equal(isCurfewAt(localAt(12, 0)), false);
  assert.equal(isCurfewAt(localAt(13, 59)), false);
  assert.equal(isCurfewAt(localAt(14, 0)), false);
  assert.equal(isCurfewAt(localAt(17, 59)), false);
  assert.equal(isCurfewAt(localAt(18, 0)), false);
  assert.equal(isCurfewAt(localAt(18, 59)), false);
  assert.equal(isCurfewAt(localAt(19, 0)), false);
  assert.equal(isCurfewAt(localAt(23, 59)), false);
});

test("回归：原午休 / 晚饭 / 凌晨宵禁前段不再禁言，正常提交自由拍并推进静默自主计时", () => {
  for (const [label, hour, minute] of [
    ["原午休", 12, 10],
    ["原晚饭", 18, 10],
    ["原凌晨宵禁前段", 0, 10],
  ] as const) {
    const clock = fakeClock(localAt(hour, minute));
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
      // 4 次/小时（下界 10.5 分钟）配下界随机数：纯安静时应正常推进静默计时并触发自主门
      config: () => ({ freeSeconds: 60, freeBrowsePerHour: 4, freeBatchMax: 50 }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      tickMs: 1_000,
      random: () => 0,
    });
    engage.start();
    // 有消息：一拍到期即正常提交自由拍
    engage.collectShard(GROUP, shardItem(1));
    engage.collectShard(GROUP, shardItem(2));
    clock.advance(61_000);
    assert.equal(submits.length, 1, `${label}不得禁言：第一拍应提交消息`);
    assert.deepEqual(submits[0]?.items.map((m) => m.arrivalSeq), [1, 2]);
    // 纯安静：静默计时正常推进，满下界 10.5 分钟触发自主门
    clock.advance(10 * 60_000);
    assert.equal(idleCount, 0, `${label}纯安静未满下界不得触发`);
    clock.advance(31_000);
    assert.equal(idleCount, 1, `${label}纯安静满下界应触发自主门`);
    engage.stop();
  }
});

test("flag 推进：answer 与 ambient 轮只推到本轮实际覆盖序号，严禁在 await submitRound 后现读 recent 吞掉推理期间新消息", () => {
  const runtime = readFileSync(`${ROOT}src/app/rounds.ts`, "utf8");

  const burstStart = runtime.indexOf("async function runDirectBurstSpeaker(");
  const shardStart = runtime.indexOf("async function runDirectShardSpeaker(");
  assert.ok(burstStart > 0 && shardStart > burstStart, "未找到 runDirectBurstSpeaker / runDirectShardSpeaker");
  const flushBody = runtime.slice(burstStart, shardStart);
  const shardBody = runtime.slice(shardStart, runtime.indexOf("const fallbackWorkerLocks", shardStart));

  const flushLastSubmit = flushBody.slice(flushBody.lastIndexOf("await submitRound("));
  assert.ok(
    flushLastSubmit.includes("advanceSeenSeq(conv.id, maxArrivalSeq([...messages, ...roundContext.seen]))"),
    "answer 轮必须按本轮实际覆盖的 messages + roundContext.seen 推进水位",
  );
  assert.ok(
    !flushLastSubmit.includes("recent.get("),
    "answer 轮在 await submitRound 之后绝不能再读 recent（会误标推理期间新消息为已读）",
  );

  const shardLastSubmit = shardBody.slice(shardBody.lastIndexOf("await submitRound("));
  assert.ok(
    shardLastSubmit.includes("advanceSeenSeq(conv.id, maxArrivalSeq(fresh))"),
    "ambient 轮必须只按本拍实际提交的 fresh 推进水位",
  );
  assert.ok(
    !shardLastSubmit.includes("recent.get("),
    "ambient 轮在 await submitRound 之后绝不能再读 recent（会误标推理期间新消息为已读）",
  );
});

test("水位边界回归：@ 轮推理期间新到的非 @ 消息不被误标已读，下一拍自由拍完整保留", async () => {
  const { withContext } = await import("../src/channel/debounce.ts");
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
    messages: loadDefaultMessages(),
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
  const { backgroundFor } = await import("../src/channel/debounce.ts");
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
      ? { freeSeconds: 120, freeBrowsePerHour: 0, freeBatchMax: 50 }
      : { freeSeconds: 60, freeBrowsePerHour: 0, freeBatchMax: 50 }),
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

// ─── 静默计时驱动的自主门（freeBrowsePerHour：按小时期望次数 + ±30% 抖动，无欠账） ───

test("手动拍模式（manualBeats=true）：freeBrowsePerHour=12 时跳钟既不触发 onShard 也不触发 onFreeIdle（F-225f54263294）", () => {
  const r = rig({ config: { freeSeconds: 60, freeBrowsePerHour: 12, freeBatchMax: 50 }, random: () => 0, manualBeats: true });
  phase(r);
  r.engage.collectShard(GROUP, shardItem(1));
  // 12/h → 下界 2.6 分钟；跳 3 小时远超拍长与自主门间隔
  r.clock.advance(3 * 60 * 60_000);
  assert.equal(r.submits.length, 0, "手动拍模式绝不自动出自由拍");
  assert.equal(r.idles.length, 0, "手动拍模式绝不自动开自主门");
  assert.equal(r.randomCalls(), 0, "不采样自主门间隔");
  assert.equal(r.engage.videoBrowseGateOf(GROUP), undefined, "无浏览门");
  r.stop();
});

test("抖动区间与解耦拍长：freeBrowsePerHour=4 → 间隔 10.5 / 15 / 19.5 分钟，不被 600s 拍长拖慢", () => {
  for (const [r0, minutes] of [[0, 10.5], [0.5, 15], [1, 19.5]] as const) {
    const r = rig({ config: { freeSeconds: 600, freeBrowsePerHour: 4, freeBatchMax: 50 }, random: () => r0 });
    phase(r);
    const target = minutes * 60_000;
    r.clock.advance(target - 1_000);
    assert.equal(r.idles.length, 0, `random=${r0}：到点前 1 秒不得触发`);
    r.clock.advance(1_000);
    assert.equal(r.idles.length, 1, `random=${r0}：静默满 ${minutes} 分钟应触发第 1 次`);
    const gate = r.engage.videoBrowseGateOf(GROUP);
    assert.ok(gate, "触发后应可观测到浏览门");
    assert.equal(gate.open, true);
    assert.match(gate.windowId, /^free-[0-9a-f]{16}$/);
    assert.equal(gate.topic, r.idles[0]!.gate.topic);
    assert.equal(r.submits.length, 0, "纯安静无 shard 提交");
    r.stop();
  }
});

test("高频防连发（无追债）：持续忙 50 分钟后转安静，首次不早于下界 10.5 分钟，相邻间隔全部 ≥ 630s", () => {
  let busy = true;
  const r = rig({ base: localAt(9), busy: () => busy, config: IDLE_4_PER_HOUR, random: () => 0 });
  r.clock.advance(50 * 60_000); // 持续忙：暂停累计、零触发、零采样
  assert.equal(r.idles.length, 0);
  assert.equal(r.randomCalls(), 0, "忙期不消耗随机数");
  busy = false;
  r.clock.advance(10 * 60_000); // 转安静 10 分钟：未到下界 10.5 分钟
  assert.equal(r.idles.length, 0, "转安静后 10 分钟内不得触发");
  const start = r.clock.now();
  r.clock.advance(60 * 60_000);
  assert.equal(r.idles.length, 6, `一小时内恰好 6 次（10:00:30 起每 630s 一次）：${r.idles.length}`);
  const times = r.idles.map((fire) => fire.at);
  assert.equal(times[0]! - start, 30_000, "忙期不得积攒「欠账」：首次在转安静后满下界 10.5 分钟");
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i]! - times[i - 1]! >= 630_000, `相邻间隔 ${times[i]! - times[i - 1]!} 不得小于下界 630s`);
  }
  r.stop();
});

test("顺手重置：非 @ 群消息被放行（onShard 非 skipped）后清零静默计时，该拍提交后再静默满 15 分钟才触发", () => {
  const r = rig({ config: IDLE_4_PER_HOUR, random: () => 0.5 });
  phase(r);
  r.clock.advance(14 * 60_000);
  assert.equal(r.idles.length, 0);
  r.engage.collectShard(GROUP, shardItem(1)); // 安静 14 分钟时来消息 → 缓冲期暂停累计
  r.clock.advance(60_000); // 该拍提交（60s 拍长），默认 onShard 返回 void（非 skipped）→ 清零
  assert.equal(r.submits.length, 1, "消息应随下一拍提交");
  assert.equal(r.idles.length, 0);
  r.clock.advance(14 * 60_000); // 提交后再安静 14 分钟
  assert.equal(r.idles.length, 0, "重置后 14 分钟不得触发");
  r.clock.advance(60_000 + 1_000);
  assert.equal(r.idles.length, 1, "重置后满 15 分钟才触发");
  r.stop();
});

test("策略 skip 不清零静默计时：同步 / 异步返回 skipped 均保留原累计，评估与缓冲期仅暂停不误触发", async () => {
  // 1. 同步返回 "skipped"：静默 14 分钟时来消息，缓冲 1 分钟暂停、拍返回 skipped 后只差最后 1 分钟即开门
  const syncClock = fakeClock(localAt(10));
  let syncSubmits = 0;
  let syncIdles = 0;
  const syncEngage = createEngageNext({
    groups: () => [GROUP],
    busy: () => false,
    onShard: () => {
      syncSubmits += 1;
      return "skipped";
    },
    onFreeIdle: () => {
      syncIdles += 1;
    },
    config: () => IDLE_4_PER_HOUR,
    now: syncClock.now,
    setTimer: syncClock.setTimer,
    clearTimer: syncClock.clearTimer,
    tickMs: 1_000,
    random: () => 0.5,
  });
  syncEngage.start();
  syncClock.advance(1_000); // 建相位（dt=0）
  syncClock.advance(14 * 60_000); // 已静默 14 分钟（目标 15 分钟）
  assert.equal(syncIdles, 0);
  syncEngage.collectShard(GROUP, shardItem(1));
  syncClock.advance(59_000); // 缓冲期内暂停累计，不得在未读消息待判时误开自主门
  assert.equal(syncSubmits, 0);
  assert.equal(syncIdles, 0, "有未读 shard 缓冲时不得提前开自主门");
  syncClock.advance(1_000); // 60s 拍到期，onShard 返回 "skipped"
  assert.equal(syncSubmits, 1);
  assert.equal(syncIdles, 0);
  syncClock.advance(59_000); // 续计到 14 分 59 秒仍未满 15 分钟
  assert.equal(syncIdles, 0);
  syncClock.advance(1_000); // 恰好补足剩下的 1 分钟（总静默 15 分钟）触发
  assert.equal(syncIdles, 1, "skip 后应从原 14 分钟续计，补满剩余 1 分钟即开自主门");
  syncEngage.stop();

  // 2. 异步返回 Promise<"skipped">：评估挂起期间暂停累计，resolve("skipped") 后无缝续计；resolve(undefined) 则清零
  const asyncClock = fakeClock(localAt(10));
  let asyncIdles = 0;
  let resolveShard: ((v: "skipped" | void) => void) | undefined;
  const asyncEngage = createEngageNext({
    groups: () => [GROUP],
    busy: () => false,
    onShard: () => new Promise<"skipped" | void>((resolve) => {
      resolveShard = resolve;
    }),
    onFreeIdle: () => {
      asyncIdles += 1;
    },
    config: () => IDLE_4_PER_HOUR,
    now: asyncClock.now,
    setTimer: asyncClock.setTimer,
    clearTimer: asyncClock.clearTimer,
    tickMs: 1_000,
    random: () => 0.5,
  });
  asyncEngage.start();
  asyncClock.advance(1_000); // 建相位
  asyncClock.advance(14 * 60_000);
  asyncEngage.collectShard(GROUP, shardItem(1));
  asyncClock.advance(60_000); // 触发 onShard（Promise 挂起）
  assert.ok(resolveShard, "onShard 应已触发");
  asyncClock.advance(5 * 60_000); // 评估未决期间暂停，不得误触发
  assert.equal(asyncIdles, 0, "异步 onShard 评估期间必须暂停静默计时");
  resolveShard!("skipped");
  await Promise.resolve();
  asyncClock.advance(60_000); // 仅需补齐剩余 1 分钟即开门
  assert.equal(asyncIdles, 1, "异步 skipped 后应无缝续计触发自主门");

  // 再次攒到 14 分钟，这次 onShard 异步放行（resolve(undefined)）→ 必须清零静默计时
  asyncClock.advance(14 * 60_000);
  resolveShard = undefined;
  asyncEngage.collectShard(GROUP, shardItem(2));
  asyncClock.advance(60_000);
  assert.ok(resolveShard);
  resolveShard!(undefined);
  await Promise.resolve();
  asyncClock.advance(14 * 60_000);
  assert.equal(asyncIdles, 1, "异步放行后应清零，14 分钟内不得触发");
  asyncClock.advance(60_000 + 1_000);
  assert.equal(asyncIdles, 2, "异步放行清零后满 15 分钟才再次触发");
  asyncEngage.stop();
});

test("顺手重置：yieldTo 为 true 的 tick 清零静默计时", () => {
  let yielding = false;
  const r = rig({ yieldTo: () => yielding, config: IDLE_4_PER_HOUR, random: () => 0.5 });
  phase(r);
  r.clock.advance(14 * 60_000);
  assert.equal(r.idles.length, 0);
  yielding = true;
  r.clock.advance(1_000); // 让行 1 tick → 清零
  yielding = false;
  r.clock.advance(14 * 60_000);
  assert.equal(r.idles.length, 0, "让行 tick 重置后 14 分钟不得触发");
  r.clock.advance(60_000 + 1_000);
  assert.equal(r.idles.length, 1, "让行 tick 重置后满 15 分钟才触发");
  r.stop();
});

test("noteActivity：已建相位的群清零静默计时并清浏览门；未建相位的私聊零副作用", () => {
  const r = rig({ config: IDLE_4_PER_HOUR, random: () => 0.5 });
  phase(r);
  r.clock.advance(15 * 60_000); // 满 15 分钟触发第 1 次，浏览门可见
  assert.equal(r.idles.length, 1);
  assert.ok(r.engage.videoBrowseGateOf(GROUP), "触发后浏览门可观测");
  r.engage.noteActivity(GROUP);
  assert.equal(r.engage.videoBrowseGateOf(GROUP), undefined, "noteActivity 清浏览门");
  r.engage.noteActivity("qq:private:1");
  assert.ok(!r.logs.some((line) => line.includes("qq:private:1")), "未建相位的会话不得懒建相位");
  r.clock.advance(14 * 60_000);
  assert.equal(r.idles.length, 1, "重置后 14 分钟不得触发");
  r.clock.advance(60_000 + 1_000);
  assert.equal(r.idles.length, 2, "重置后满 15 分钟才触发第 2 次");
  r.stop();
});

test("禁言时段暂停与解禁防齐射：跨宵禁 02:00–09:00 零触发零累加，解禁后只补足剩余静默（09:05:01）", () => {
  const r = rig({ base: localAt(1, 50), config: IDLE_4_PER_HOUR, random: () => 0.5 });
  r.clock.advance(10 * 60_000); // 01:50 → 02:00:00，已安静累计约 10 分钟
  assert.equal(r.idles.length, 0);
  r.clock.advance(7 * 3_600_000); // 跨宵禁 02:00–09:00
  assert.equal(r.idles.length, 0, "宵禁内零触发");
  assert.equal(r.randomCalls(), 1, "宵禁内不重抽（只有入睡前那一次采样）");
  r.clock.advance(4 * 60_000); // 09:04:00
  assert.equal(r.idles.length, 0, "解禁后不得瞬间齐射（累计被暂停而非清零，仍差 5 分钟）");
  r.clock.advance(2 * 60_000); // 09:06:00
  assert.equal(r.idles.length, 1, "解禁后补足剩余静默恰好触发 1 次");
  assert.equal(r.idles[0]!.at, localAt(9, 5) + 1_000, "触发点 = 解禁 + (15 分钟 − 入睡前累计)");
  r.stop();
});

test("宵禁中启动：到 09:00 解禁前零随机零触发，解禁后满 15 分钟才触发第 1 次", () => {
  const r = rig({ base: localAt(3), config: IDLE_4_PER_HOUR, random: () => 0.5 });
  r.clock.advance(6 * 3_600_000 - 1_000); // 03:00 → 08:59:59
  assert.equal(r.randomCalls(), 0, "宵禁内不采样");
  assert.equal(r.idles.length, 0, "宵禁内零触发");
  r.clock.advance(1_000 + 14 * 60_000); // 09:14:00
  assert.equal(r.idles.length, 0, "解禁后 14 分钟不得触发");
  r.clock.advance(60_000 + 2_000); // 09:15:02
  assert.equal(r.idles.length, 1, "解禁后满 15 分钟才触发");
  assert.equal(r.idles[0]!.at, localAt(9, 14) + 59_000);
  r.stop();
});

test("时钟跳跃封顶：手动 now 单步 +3 小时，单次 dt 封顶 10 秒不触发", () => {
  let now = localAt(14, 30);
  let timer: { flush: () => void } | undefined;
  const idles: number[] = [];
  const engage = createEngageNext({
    groups: () => [GROUP],
    busy: () => false,
    onShard: () => {},
    onFreeIdle: () => {
      idles.push(now);
    },
    config: () => IDLE_4_PER_HOUR,
    now: () => now,
    setTimer: (flush) => {
      timer = { flush };
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      timer = undefined;
    },
    tickMs: 1_000,
    random: () => 0.5,
  });
  engage.start();
  now += 1_000;
  timer!.flush(); // 建相位（dt=0）
  now += 1_000;
  timer!.flush(); // 采样（15 分钟）并累计 1 秒
  now += 3 * 3_600_000;
  timer!.flush(); // 单步跳跃 3 小时（14:30 → 17:30，非禁言）
  assert.equal(idles.length, 0, "时钟跳跃不得一次性累满 15 分钟");
  // 封顶值精确为 10 秒：累计 11 秒后，再走 888 秒仍不触发、第 889 秒到点
  for (let i = 0; i < 888; i++) {
    now += 1_000;
    timer!.flush();
  }
  assert.equal(idles.length, 0, "封顶后累计 899 秒仍不触发");
  now += 1_000;
  timer!.flush();
  assert.equal(idles.length, 1, "封顶后累计满 900 秒才触发");
  engage.stop();
});

test("热改配置：速率 0.5 → 4 立即清零重抽且不补发，满新速率 15 分钟才触发", () => {
  let perHour = 0.5;
  const r = rig({ config: () => ({ freeSeconds: 60, freeBrowsePerHour: perHour, freeBatchMax: 50 }), random: () => 0.5 });
  phase(r);
  r.clock.advance(30 * 60_000); // 0.5/h 的目标间隔是 120 分钟：安静 30 分钟不触发
  assert.equal(r.idles.length, 0);
  assert.equal(r.randomCalls(), 1);
  perHour = 4;
  r.clock.advance(1_000); // 下一 tick 发现速率变化：清零 + 重抽
  assert.equal(r.randomCalls(), 2, "热改后必须重抽一次");
  r.clock.advance(10 * 60_000);
  assert.equal(r.idles.length, 0, "热改后不得按旧累计立刻补发");
  r.clock.advance(4 * 60_000);
  assert.equal(r.idles.length, 0, "热改后 14 分钟仍不触发");
  r.clock.advance(60_000 + 1_000);
  assert.equal(r.idles.length, 1, "热改后满 15 分钟（新速率）才触发");
  r.stop();
});

test("热改配置：改为 0 永不触发并清浏览门", () => {
  let perHour = 4;
  const r = rig({ base: localAt(14), config: () => ({ freeSeconds: 60, freeBrowsePerHour: perHour, freeBatchMax: 50 }), random: () => 0.5 });
  phase(r);
  r.clock.advance(15 * 60_000);
  assert.equal(r.idles.length, 1, "先触发一次让浏览门可见");
  assert.ok(r.engage.videoBrowseGateOf(GROUP));
  perHour = 0;
  r.clock.advance(1_000);
  assert.equal(r.engage.videoBrowseGateOf(GROUP), undefined, "热改为 0 清浏览门");
  r.clock.advance(3 * 3_600_000);
  assert.equal(r.idles.length, 1, "热改为 0 后永不触发");
  r.stop();
});

test("热改配置：省略 freeBrowsePerHour 按 DEFAULT_FREE_BROWSE_PER_HOUR（1/h，random 0.5 → 60 分钟）兜底", () => {
  assert.equal(DEFAULT_FREE_BROWSE_PER_HOUR, 1);
  assert.equal(FREE_BROWSE_JITTER, 0.3);
  const r = rig({ base: localAt(14), config: { freeSeconds: 60, freeBatchMax: 50 }, random: () => 0.5 });
  phase(r);
  r.clock.advance(59 * 60_000);
  assert.equal(r.idles.length, 0, "59 分钟不触发");
  r.clock.advance(60_000 + 1_000);
  assert.equal(r.idles.length, 1, "缺省速率 1/h → 60 分钟触发");
  r.stop();
});

test("runtime 与 rounds 接线：透传 freeBrowsePerHour 并在非自主浏览轮调用 noteActivity 重置静默计时", () => {
  const runtime = readFileSync(`${ROOT}src/app/runtime.ts`, "utf8");
  assert.ok(runtime.includes("freeBrowsePerHour: s.freeBrowsePerHour"), "runtime 必须透传 freeBrowsePerHour");
  assert.ok(!runtime.includes("freeBrowseChance"), "runtime 不得残留 freeBrowseChance");
  assert.ok(runtime.includes("noteActivity: (chatKey) => engageNext.noteActivity(chatKey)"), "runtime 必须向 roundEngine 注入 noteActivity");

  const rounds = readFileSync(`${ROOT}src/app/rounds.ts`, "utf8");
  assert.ok(rounds.includes("noteActivity?: (chatKey: string) => void"), "RoundEngineDeps 必须声明 noteActivity");
  assert.ok(rounds.includes("noteActivity?.(anchor.chatKey)"), "flushBurst 入口必须顺手重置静默计时");
  assert.ok(
    rounds.includes("trigger.browseWindow === undefined") && rounds.includes("noteActivity?.(chatKey)"),
    "submitRound 必须对非自主浏览轮调用 noteActivity",
  );
  assert.ok(runtime.includes("quietMs: FREE_BROWSE_QUIET_MS"), "runtime 必须传入短冷场闸 FREE_BROWSE_QUIET_MS");
  assert.ok(rounds.includes('if (!outcome.spoke) return "skipped"'), "submitShardRound 潜水拍必须返回 skipped 不重置周期");
});

test("周期时钟 + 短冷场闸（quietMs）：零星潜水不饿死周期，热聊不插队，冷场满 quietMs 顺势开门", () => {
  assert.equal(FREE_BROWSE_QUIET_MS, 12 * 60_000);
  const clock = fakeClock(localAt(10));
  let idles = 0;
  let shardOutcome: "skipped" | void = "skipped";
  const engage = createEngageNext({
    groups: () => [GROUP],
    busy: () => false,
    onShard: () => shardOutcome,
    onFreeIdle: () => {
      idles += 1;
    },
    config: () => ({ freeSeconds: 60, freeBrowsePerHour: 1, freeBatchMax: 50 }), // 周期 60 分钟（random=0.5）
    quietMs: FREE_BROWSE_QUIET_MS, // 冷场闸 12 分钟
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tickMs: 1_000,
    random: () => 0.5,
  });
  engage.start();
  clock.advance(1_000); // 建相位

  // 零星发言：第 20 分、40 分、55 分各来 1 条消息，鱼均 [潜水]（skipped）
  clock.advance(20 * 60_000);
  engage.collectShard(GROUP, shardItem(1));
  clock.advance(60_000); // 第 21 分提交并 skipped
  clock.advance(19 * 60_000); // 第 40 分（累计静默 39 分）
  engage.collectShard(GROUP, shardItem(2));
  clock.advance(60_000); // 第 41 分提交并 skipped
  clock.advance(14 * 60_000); // 第 55 分（累计静默 53 分）
  engage.collectShard(GROUP, shardItem(3));
  clock.advance(60_000); // 第 56 分提交并 skipped
  assert.equal(idles, 0);

  // 再过 7 分钟（第 63 分）：累计静默满 60 分钟周期已就绪，但距第 55 分消息仅 8 分钟 < 12 分钟冷场闸 → 绝不插队
  clock.advance(7 * 60_000);
  assert.equal(idles, 0, "周期已就绪但距最近消息不足 quietMs，不得提前开门");

  // 再过 3 分钟（第 66 分，距第 55 分消息 11 分钟）：仍未满 12 分钟
  clock.advance(3 * 60_000);
  assert.equal(idles, 0, "距最近消息 11 分钟仍未满 12 分钟冷场闸");

  // 再过 1 分钟（第 67 分，距第 55 分消息满 12 分钟）：冷场闸放行，顺势开门
  clock.advance(60_000);
  assert.equal(idles, 1, "满 12 分钟冷场后应顺势开门");

  // 等待冷场期间若鱼真正开口说话（onShard 返回 void），取消就绪态并重置完整 60 分钟周期
  clock.advance(55 * 60_000);
  engage.collectShard(GROUP, shardItem(4));
  clock.advance(60_000); // skipped（第 56 分，累计 55 分）
  clock.advance(6 * 60_000); // 累计 61 分就绪，但距消息 7 分钟 < 12 分钟，被冷场闸按住
  assert.equal(idles, 1);
  shardOutcome = undefined; // 鱼真正开口
  engage.collectShard(GROUP, shardItem(5));
  clock.advance(60_000); // 提交并开口 → 清零周期
  clock.advance(20 * 60_000); // 即使安静满 20 分钟（> 12 分钟冷场闸），因周期已重置也不得触发
  assert.equal(idles, 1, "鱼开口后必须取消就绪态并重置完整周期");
  clock.advance(40 * 60_000); // 补满 60 分钟周期 → 再次触发
  assert.equal(idles, 2, "重置后满完整周期应再次触发");

  engage.stop();
});

test("engage.casualSpeakChance：缺省 0.2、小数与 0/1 边界合法、越界告警回默认、byGroup 覆盖合并", () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-casual-chance-"));
  const path = join(dir, "fish.config.json");
  const write = (value: unknown): void => writeFileSync(path, JSON.stringify(value));
  const load = () => loadFishConfig({ path });

  // 缺省 0.2
  write({});
  assert.equal(load().config.engage.casualSpeakChance, 0.2, "完全不写 engage 也取缺省 0.2");
  write({ engage: { freeSeconds: 60 } });
  assert.equal(load().config.engage.casualSpeakChance, 0.2, "不写该键取缺省 0.2");
  assert.equal(engageSettingsOf(load().config, "qq:group:42").casualSpeakChance, 0.2, "运行侧合并同样缺省 0.2");

  // 小数不取整
  write({ engage: { casualSpeakChance: 0.35 } });
  let loaded = load();
  assert.equal(loaded.config.engage.casualSpeakChance, 0.35, "小数保留不取整");
  assert.ok(!loaded.problems.some((p) => p.includes("casualSpeakChance")), `合法值不该告警：${loaded.problems}`);

  // 两端边界合法
  write({ engage: { casualSpeakChance: 0 } });
  loaded = load();
  assert.equal(loaded.config.engage.casualSpeakChance, 0, "下界 0 合法（恒关）");
  assert.ok(!loaded.problems.some((p) => p.includes("casualSpeakChance")), `0 不该告警：${loaded.problems}`);
  write({ engage: { casualSpeakChance: 1 } });
  loaded = load();
  assert.equal(loaded.config.engage.casualSpeakChance, 1, "上界 1 合法（恒放行）");
  assert.ok(!loaded.problems.some((p) => p.includes("casualSpeakChance")), `1 不该告警：${loaded.problems}`);

  // 越界：告警并回默认
  write({ engage: { freeSeconds: 60, casualSpeakChance: -0.1 } });
  loaded = load();
  assert.equal(loaded.config.engage.casualSpeakChance, 0.2, "越界 -0.1 回默认 0.2");
  assert.ok(loaded.problems.some((p) => p.includes("casualSpeakChance 必须在 0–1")), `越界要有告警：${loaded.problems}`);
  write({ engage: { freeSeconds: 60, casualSpeakChance: 1.2 } });
  loaded = load();
  assert.equal(loaded.config.engage.casualSpeakChance, 0.2, "越界 1.2 回默认 0.2");
  assert.ok(loaded.problems.some((p) => p.includes("casualSpeakChance 必须在 0–1")), `越界要有告警：${loaded.problems}`);

  // byGroup 覆盖合并
  write({ engage: { casualSpeakChance: 0.5, byGroup: { "174408629": { casualSpeakChance: 0 }, "659976571": { casualSpeakChance: 0.75 } } } });
  loaded = load();
  assert.equal(loaded.config.engage.byGroup?.["174408629"]?.casualSpeakChance, 0, "byGroup 覆盖键合法");
  assert.equal(loaded.config.engage.byGroup?.["659976571"]?.casualSpeakChance, 0.75, "byGroup 小数同样不取整");
  assert.equal(engageSettingsOf(loaded.config, "qq:group:174408629").casualSpeakChance, 0, "命中群覆盖");
  assert.equal(engageSettingsOf(loaded.config, "qq:group:174408629#长征机").casualSpeakChance, 0, "人格后缀也认");
  assert.equal(engageSettingsOf(loaded.config, "qq:group:659976571").casualSpeakChance, 0.75, "命中另一群覆盖");
  assert.equal(engageSettingsOf(loaded.config, "qq:group:42").casualSpeakChance, 0.5, "未命中群回落全局");
  assert.equal(engageSettingsOf(loaded.config, "qq:private:1").casualSpeakChance, 0.5, "私聊走全局");

  // byGroup 越界只剔该键并告警
  write({ engage: { casualSpeakChance: 0.5, byGroup: { "174408629": { casualSpeakChance: 1.5 } } } });
  loaded = load();
  assert.equal(loaded.config.engage.byGroup?.["174408629"], undefined, "覆盖块全部非法则丢弃该群覆盖");
  assert.ok(
    loaded.problems.some((p) => p.includes("174408629") && p.includes("casualSpeakChance")),
    `byGroup 越界告警要带群号：${loaded.problems}`,
  );
  assert.equal(engageSettingsOf(loaded.config, "qq:group:174408629").casualSpeakChance, 0.5, "丢弃覆盖后回落全局");
});
