/**
 * 自由活动模式（engage.freeGroups）自检脚本——计划 docs/plans/2026-11-05-engage-free-mode.md 的 T8，
 * 2026-12-15 随「自主开口按小时期望次数」改造（docs/plans/2026-12-15-free-browse-per-hour-design.md）同步 F1/F4/F5/F9。
 *
 * 按终态 F1…F10 逐项断言并打印 PASS/FAIL，任一 FAIL 以非零码退出。
 * 只 import 纯模块（配置、状态机、模式判定、prompt 裁剪、渲染、config 工具的安全域纯函数）；
 * **不 import `src/app/runtime.ts`**——它在 import 期读 env 与模型配置，脚本起不来。
 *
 * 跑法：node scripts/verify-free-mode.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFishConfig } from "../src/fish-config.ts";
import { createEngageNext, DEFAULT_FREE_BROWSE_PER_HOUR, FREE_BROWSE_JITTER, type EngageShardItem } from "../src/qq/engage-next.ts";
import { engageModeOf } from "../src/qq/engage-mode.ts";
import { sceneTextOf } from "../src/fish/scene-text.ts";
import { renderOpenMessageList, renderOpenQuotedText } from "../src/qq/round-input.ts";
import { fakeClock, localAt } from "./lib/fake-clock.ts";

const ROOT = join(import.meta.dirname, "..");
const GROUP = "qq:group:42";

let failures = 0;
function check(name: string, body: () => void | Promise<void>): Promise<void> {
  const done = (ok: boolean, error?: unknown): void => {
    if (ok) {
      console.log(`[${name}] PASS`);
      return;
    }
    failures += 1;
    console.error(`[${name}] FAIL ${error instanceof Error ? error.message : String(error)}`);
  };
  try {
    const result = body();
    if (result instanceof Promise) return result.then(() => done(true), (error: unknown) => done(false, error));
    done(true);
  } catch (error) {
    done(false, error);
  }
  return Promise.resolve();
}

/** 收集器里的一条（到达序 = seq，文本带序号便于断言顺序）。 */
function shardItem(seq: number): EngageShardItem {
  return { arrivalSeq: seq, messageId: 9000 + seq, userId: 1000 + seq, nickname: `甲${seq}`, text: `消息${seq}`, at: seq };
}

/** 自由模式的状态机壳：默认白天、恒关（freeBrowsePerHour=0）、一拍 60 秒、上限 50。 */
function freeRig(options: {
  base?: number;
  busy?: () => boolean;
  yieldTo?: () => boolean;
  freeOf?: () => boolean;
  perHour?: number;
  omitPerHour?: boolean;
  config?: () => Record<string, number>;
  random?: () => number;
  onShard?: (chatKey: string, items: readonly EngageShardItem[]) => void | Promise<void>;
} = {}) {
  const clock = fakeClock(options.base ?? localAt(10));
  const submits: { chatKey: string; items: readonly EngageShardItem[] }[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const idles: { windowId: string; topic: string; open: boolean }[] = [];
  let randomCalls = 0;
  const engage = createEngageNext({
    groups: () => [GROUP],
    busy: options.busy ?? (() => false),
    ...(options.yieldTo !== undefined ? { yieldTo: options.yieldTo } : {}),
    onShard: (chatKey, items) => {
      submits.push({ chatKey, items });
      return options.onShard?.(chatKey, items);
    },
    onFreeIdle: (_chatKey, gate) => {
      idles.push(gate);
    },
    config: () =>
      options.config?.() ?? {
        freeSeconds: 60,
        ...(options.omitPerHour === true ? {} : { freeBrowsePerHour: options.perHour ?? 0 }),
        freeBatchMax: 50,
      },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tickMs: 1_000,
    random: () => {
      randomCalls += 1;
      return options.random?.() ?? 0;
    },
    log: (message) => logs.push(message),
    onError: (error) => {
      errors.push(error instanceof Error ? error.message : String(error));
    },
  });
  return {
    engage,
    clock,
    submits,
    logs,
    idles,
    errors,
    randomCalls: () => randomCalls,
    /** 建相位：首 tick（dt=0）只登记时刻，静默计时从这一刻起算。 */
    phase(): void {
      clock.advance(1_000);
    },
    /** 推进到「相位建立 + 一拍到期」：先跑 2 秒建相位，再跑一拍。 */
    beat(seconds = 60): void {
      clock.advance(2_000);
      clock.advance(seconds * 1_000);
    },
  };
}

/** F1：engage 键的校验、默认值（freeBrowsePerHour 0–12 保留小数、缺省 1、旧键 freeBrowseChance 只告警忽略）与 byGroup 越界剔键。 */
async function f1(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "yugang-free-"));
  const path = join(dir, "fish.config.json");
  const write = (value: unknown): void => writeFileSync(path, JSON.stringify(value));
  const load = () => loadFishConfig({ path });

  write({ engage: { freeSeconds: 30, freeBrowsePerHour: 1.5, freeBatchMax: 10, answerContextSize: 20 } });
  const valid = load();
  assert.equal(valid.config.engage.freeSeconds, 30);
  assert.equal(valid.config.engage.freeBrowsePerHour, 1.5, "freeBrowsePerHour 保留小数不取整");
  assert.equal(valid.config.engage.freeBatchMax, 10);
  assert.equal(valid.config.engage.answerContextSize, 20);

  // 区间两端合法：0 = 恒关，12 = 上界
  write({ engage: { freeBrowsePerHour: 0 } });
  assert.equal(load().config.engage.freeBrowsePerHour, 0, "0 = 恒关，合法");
  write({ engage: { freeBrowsePerHour: 12 } });
  assert.equal(load().config.engage.freeBrowsePerHour, 12, "12 = 上界，合法");

  write({ engage: { freeSeconds: 30 } });
  assert.equal(load().config.engage.answerContextSize, undefined, "answerContextSize 缺省不设（全量未读）");

  write({ engage: { answerContextSize: 0, freeSeconds: 30 } });
  const badCtx = load();
  assert.equal(badCtx.config.engage.answerContextSize, undefined, "越界 answerContextSize 回默认（不设）");
  assert.equal(badCtx.problems.filter((p) => p.includes("answerContextSize")).length, 1);

  write({ engage: { freeGroups: ["42"] } });
  assert.equal(load().problems.filter((p) => p.includes("freeGroups 不是受控字段")).length, 1, "freeGroups 已废弃必须告警");

  write({ engage: { freeSeconds: 5, freeBrowsePerHour: 13, freeBatchMax: 0 } });
  const allBad = load();
  assert.equal(allBad.problems.filter((p) => p.includes("至少要有一个合法参数")).length, 1, "全非法整块拒绝");

  write({ engage: { freeSeconds: 30, freeBrowsePerHour: 13, freeBatchMax: 0 } });
  const bad = load();
  assert.equal(bad.config.engage.freeSeconds, 30);
  assert.equal(bad.config.engage.freeBrowsePerHour, 1, "越界回默认 1");
  assert.equal(bad.config.engage.freeBatchMax, 50, "越界回默认");
  assert.equal(bad.problems.filter((p) => p.includes("已回默认")).length, 2, "每个非法键各一条告警");

  // 按群越界只剔该键并带群号告警；合法覆盖保留
  write({ engage: { byGroup: { "42": { freeBrowsePerHour: 0.5 }, "43": { freeBrowsePerHour: 12.1 } } } });
  const byGroup = load();
  assert.equal(byGroup.config.engage.byGroup?.["42"]?.freeBrowsePerHour, 0.5);
  assert.equal(byGroup.config.engage.byGroup?.["43"], undefined, "越界的群覆盖被剔除");
  assert.ok(byGroup.problems.includes("engage.byGroup.43.freeBrowsePerHour 必须在 0–12，已剔除该键"), "byGroup 越界告警要带群号");

  // 旧键退役：存量配置含 freeBrowseChance 只告警忽略、不拒启，不静默变为其它值
  write({ engage: { freeBrowseChance: 0.03, freeSeconds: 30 } });
  const legacy = load();
  assert.equal(legacy.config.engage.freeBrowsePerHour, 1, "旧键被忽略后取缺省 1");
  assert.equal(legacy.config.engage.freeSeconds, 30, "同块合法字段保留");
  assert.equal(legacy.problems.filter((p) => p === "engage.freeBrowseChance 不是受控字段，已忽略").length, 1, "旧键必须告警");

  write({});
  const defaults = load();
  assert.equal(defaults.config.engage.freeSeconds, 60);
  assert.equal(defaults.config.engage.freeBrowsePerHour, 1, "缺省 1 次/小时");
  assert.equal(defaults.config.engage.freeBatchMax, 50);
  assert.equal(defaults.config.engage.answerContextSize, undefined);
}

/** F2：collectShard 懒建相位总是收；无 onPhase/silenceOf 兼容 API。 */
async function f2(): Promise<void> {
  const rig = freeRig();
  assert.equal(rig.engage.collectShard(GROUP, shardItem(1)), true, "相位没建也该收");
  assert.equal(typeof (rig.engage as { isOpen?: unknown }).isOpen, "undefined", "isOpen API 已随开窗模式退役");
  rig.engage.start();
  rig.clock.advance(300_000);
  assert.equal(rig.submits.length, 1, "收集器里的消息该被提交");
  rig.engage.stop();
}

/** F3：60 秒一拍合并、跨拍不合并、freeSeconds 热改下一拍生效、热加入白名单立刻接管。 */
async function f3(): Promise<void> {
  let freeSeconds = 60;
  const rig = freeRig({ config: () => ({ freeSeconds, freeBrowsePerHour: 0, freeBatchMax: 50 }) });
  rig.engage.start();
  rig.clock.advance(2_000);
  for (const seq of [1, 2, 3, 4, 5]) rig.engage.collectShard(GROUP, shardItem(seq));
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 1);
  assert.deepEqual(rig.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2, 3, 4, 5]);
  rig.engage.collectShard(GROUP, shardItem(6));
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 2);
  assert.deepEqual(rig.submits[1]?.items.map((m) => m.arrivalSeq), [6]);
  freeSeconds = 15;
  rig.engage.collectShard(GROUP, shardItem(7));
  rig.clock.advance(15_000);
  assert.equal(rig.submits.length, 3, "热改后下一拍必须按新拍长触发");
  assert.deepEqual(rig.submits[2]?.items.map((m) => m.arrivalSeq), [7]);
  rig.engage.stop();
}

/** F4：自主门由静默计时驱动——按 freeBrowsePerHour 抖动区间到点开门、恒关与宵禁零随机数、有消息重置、忙暂停、省略按 1 兜底。 */
async function f4(): Promise<void> {
  // 4 次/小时 + random=0 → 抖动下界 10.5 分钟（630s）：建相位后 629s 不开、630s 开
  const open = freeRig({ perHour: 4, random: () => 0 });
  open.engage.start();
  open.phase();
  open.clock.advance(629_000);
  assert.equal(open.idles.length, 0, "抖动下界前 1 秒不得开门");
  open.clock.advance(1_000);
  assert.equal(open.idles.length, 1, "静默满抖动下界 630s 应开门回调一次");
  const gate = open.engage.videoBrowseGateOf(GROUP);
  assert.equal(gate?.open, true);
  assert.ok(gate?.windowId.startsWith("free-"), "windowId 必须是 free- 前缀");
  assert.ok((gate?.topic.length ?? 0) > 0);
  open.engage.stop();

  // 抖动上界：random=1 → 1.3 × 15 分钟 = 19.5 分钟（1170s）
  const upper = freeRig({ perHour: 4, random: () => 1 });
  upper.engage.start();
  upper.phase();
  upper.clock.advance(1_169_000);
  assert.equal(upper.idles.length, 0, "抖动上界前 1 秒不得开门");
  upper.clock.advance(1_000);
  assert.equal(upper.idles.length, 1, "静默满抖动上界 1170s 应开门");
  upper.engage.stop();

  const closed = freeRig({ perHour: 0, random: () => 0 });
  closed.engage.start();
  closed.phase();
  closed.clock.advance(60 * 60_000);
  assert.equal(closed.idles.length, 0, "freeBrowsePerHour=0 恒关");
  assert.equal(closed.randomCalls(), 0, "恒关不采样");
  assert.equal(closed.engage.videoBrowseGateOf(GROUP), undefined);
  closed.engage.stop();

  const curfew = freeRig({ base: localAt(3), perHour: 4, random: () => 0 });
  curfew.engage.start();
  curfew.clock.advance(61_000);
  assert.equal(curfew.idles.length, 0, "宵禁内不开门不回调");
  assert.equal(curfew.randomCalls(), 0, "宵禁内不消耗随机数");
  assert.equal(curfew.engage.videoBrowseGateOf(GROUP), undefined);
  // 宵禁拍有消息也不提交（2026-11-06 合并：夜里不主动起 ambient 轮）
  curfew.engage.collectShard(GROUP, shardItem(1));
  curfew.clock.advance(60_000);
  assert.equal(curfew.submits.length, 0, "宵禁内不提交 ambient 拍");
  // 整段宵禁（03:00 起到 09:00 前，已走 61s + 60s）零随机零触发
  curfew.clock.advance(6 * 3_600_000 - 122_000);
  assert.equal(curfew.randomCalls(), 0, "整段宵禁不消耗随机数");
  assert.equal(curfew.idles.length, 0, "整段宵禁零触发");
  curfew.engage.stop();

  const withMessages = freeRig({ perHour: 4, random: () => 0 });
  withMessages.engage.start();
  withMessages.phase();
  withMessages.clock.advance(10 * 60_000); // 安静 10 分钟（离下界还差 30 秒）
  withMessages.engage.collectShard(GROUP, shardItem(1)); // 来消息 → 静默计时清零
  withMessages.clock.advance(60_000); // 该拍提交（提交顺手再清一次）
  assert.equal(withMessages.submits.length, 1);
  assert.equal(withMessages.idles.length, 0, "有消息即重置，不得按入队前的累计开门");
  withMessages.clock.advance(10 * 60_000); // 提交后 10 分钟：距入队已超 10.5 分钟，但计时已从提交重算
  assert.equal(withMessages.idles.length, 0, "入队前的累计已清零：提交后 10 分钟不开门");
  withMessages.clock.advance(30_000 + 1_000); // 提交后满下界 630s
  assert.equal(withMessages.idles.length, 1, "提交后静默满下界 630s 才开门");
  assert.equal(withMessages.engage.videoBrowseGateOf(GROUP)?.open, true);
  withMessages.engage.stop();

  const busy = freeRig({ perHour: 4, busy: () => true, random: () => 0 });
  busy.engage.start();
  busy.phase();
  busy.clock.advance(30 * 60_000);
  assert.equal(busy.idles.length, 0, "忙时暂停不到点");
  assert.equal(busy.randomCalls(), 0, "忙时不采样");
  assert.equal(busy.engage.videoBrowseGateOf(GROUP), undefined);
  busy.engage.stop();

  // 宿主没传 freeBrowsePerHour 时状态机必须按 DEFAULT_FREE_BROWSE_PER_HOUR（1）兜底（不是恒关）
  assert.equal(DEFAULT_FREE_BROWSE_PER_HOUR, 1);
  assert.equal(FREE_BROWSE_JITTER, 0.3);
  const fallback = freeRig({ omitPerHour: true, random: () => 0.5 });
  fallback.engage.start();
  fallback.phase();
  fallback.clock.advance(59 * 60_000);
  assert.equal(fallback.idles.length, 0, "缺省速率 1/h：59 分钟不开门");
  fallback.clock.advance(60_000 + 1_000);
  assert.equal(fallback.idles.length, 1, "缺省速率必须是 1 次/小时（60 分钟）");
  fallback.engage.stop();
}

/** F5：开窗两态退役后的源码形态（读真正实现 src/channel/engage-next.ts，不是薄 re-export）：无 onPhase/recentOf/backlogOf deps。 */
async function f5(): Promise<void> {
  const engage = readFileSync(join(ROOT, "src", "channel", "engage-next.ts"), "utf8");
  for (const gone of ["onPhase", "recentOf", "backlogOf", "enterClosed", "enterOpen", "scheduleShard", "handOffToWindow", "EngagePhase"]) {
    assert.ok(!engage.includes(gone), `engage-next.ts 不应再出现 ${gone}`);
  }
  assert.ok(engage.includes("freeBeat"), "freeBeat 是唯一拍驱动");
  assert.ok(engage.includes("tickIdle"), "静默自主计时由 tickIdle 独立推进");
  assert.ok(engage.includes("noteActivity(chatKey)"), "群聊活跃顺手重置经 noteActivity");
}

/** F6：背压不丢（忙时整拍顺延）、提交失败整拍回收、有 @ 组时让行。 */
async function f6(): Promise<void> {
  let busy = true;
  const rig = freeRig({ busy: () => busy });
  rig.engage.start();
  rig.clock.advance(2_000);
  rig.engage.collectShard(GROUP, shardItem(1));
  rig.engage.collectShard(GROUP, shardItem(2));
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 0, "忙时不提交");
  rig.engage.collectShard(GROUP, shardItem(3));
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 0);
  busy = false;
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 1);
  assert.deepEqual(rig.submits[0]?.items.map((m) => m.arrivalSeq), [1, 2, 3]);
  rig.engage.stop();

  let rejectOnce = true;
  const recycling = freeRig({
    onShard: () => {
      if (rejectOnce) {
        rejectOnce = false;
        return Promise.reject(new Error("boom"));
      }
      return undefined;
    },
  });
  recycling.engage.start();
  recycling.clock.advance(2_000);
  recycling.engage.collectShard(GROUP, shardItem(1));
  recycling.clock.advance(60_000);
  await Promise.resolve();
  recycling.clock.advance(60_000);
  assert.equal(recycling.submits.length, 2, "失败那拍要被回收重提");
  assert.deepEqual(recycling.submits[1]?.items.map((m) => m.arrivalSeq), [1]);
  recycling.engage.stop();

  let yieldNow = true;
  const yielding = freeRig({ yieldTo: () => yieldNow });
  yielding.engage.start();
  yielding.clock.advance(2_000);
  yielding.engage.collectShard(GROUP, shardItem(1));
  yielding.clock.advance(60_000);
  assert.equal(yielding.submits.length, 0, "有 pending @ 组时让行");
  yieldNow = false;
  yielding.clock.advance(60_000);
  assert.equal(yielding.submits.length, 1);
  assert.deepEqual(yielding.submits[0]?.items.map((m) => m.arrivalSeq), [1]);
  yielding.engage.stop();
}

/** F7：单拍超限丢最旧、只提交最近 N 条并留丢弃条数日志。 */
async function f7(): Promise<void> {
  const rig = freeRig();
  rig.engage.start();
  rig.clock.advance(2_000);
  for (let seq = 1; seq <= 200; seq += 1) rig.engage.collectShard(GROUP, shardItem(seq));
  rig.clock.advance(60_000);
  assert.equal(rig.submits.length, 1);
  assert.equal(rig.submits[0]?.items.length, 50);
  assert.equal(rig.submits[0]?.items[0]?.arrivalSeq, 151, "留下的必须是最新 50 条");
  assert.equal(rig.submits[0]?.items[49]?.arrivalSeq, 200);
  assert.ok(rig.logs.some((line) => line.includes("超限丢弃 150 条")), "丢弃条数必须进日志");
  rig.engage.stop();
}

/** F8：群聊场合文案按模式分流，且 prompt 里确实有这一段。 */
async function f8(): Promise<void> {
  const base = "前言\n\n自由活动群：B\n\n结尾";
  const free = sceneTextOf(base, undefined, "free");
  assert.ok(free.includes("自由活动群"), "free 保留自由活动段");
  const legacy = sceneTextOf(base, undefined, "legacy");
  assert.ok(!legacy.includes("自由活动群"), "legacy 裁掉自由活动段");
  const prompt = readFileSync(join(ROOT, "prompt", "scenes", "group.md"), "utf8");
  assert.ok(prompt.split("\n").some((line) => line.startsWith("自由活动群")), "prompt/scenes/group.md 缺少自由活动群段");
}

/** F9：模式判定（free|legacy）与 runtime 接线形态（透传 freeBrowsePerHour、注入 noteActivity、不残留旧键）。 */
async function f9(): Promise<void> {
  assert.equal(engageModeOf("qq:group:42", ["42"]), "free");
  assert.equal(engageModeOf("qq:group:7", ["42"]), "legacy", "域外群号 legacy");
  assert.equal(engageModeOf("qq:private:1", ["42"]), "legacy");
  const runtime = readFileSync(join(ROOT, "src", "app", "runtime.ts"), "utf8");
  assert.ok(runtime.includes("freeBrowsePerHour: s.freeBrowsePerHour"), "runtime 必须透传 freeBrowsePerHour");
  assert.ok(!runtime.includes("freeBrowseChance"), "runtime 不得残留 freeBrowseChance（旧键被忽略会静默变为缺省 1）");
  assert.ok(runtime.includes("noteActivity: (chatKey) => engageNext.noteActivity(chatKey)"), "runtime 必须向 roundEngine 注入 noteActivity");
  const rounds = readFileSync(join(ROOT, "src", "app", "rounds.ts"), "utf8");
  assert.ok(rounds.includes("noteActivity?.(anchor.chatKey)"), "flushBurst 入口必须顺手重置静默计时");
  assert.ok(rounds.includes("trigger.browseWindow === undefined") && rounds.includes("noteActivity?.(chatKey)"), "submitRound 必须对非自主浏览轮调用 noteActivity");
  const tool = readFileSync(join(ROOT, "src", "tools", "config", "tool.ts"), "utf8");
  assert.ok(!tool.includes("freeGroupsOutsideEnv"), "freeGroups 安全域闸已随字段退役删除");
}

/** F10：批内回复关系渲染（[回复了m:id] + 列表后 [引用原文]，批内图仍是 inbound 路径）。 */
async function f10(): Promise<void> {
  const messages: Record<string, string> = {};
  const list = renderOpenMessageList(
    [
      { messageId: 1, userId: 1, nickname: "甲", text: "在回你", replyIds: ["100"] },
      { messageId: 2, userId: 2, nickname: "乙", text: "[图片 inbound/x.png]" },
    ],
    messages,
    () => false,
    () => false,
  );
  assert.ok(list.includes("[回复了m:100]"), "批内回复关系要渲染");
  assert.ok(list.includes("[图片 inbound/x.png]"), "批内图保持 inbound 路径");
  assert.ok(!list.includes("[引用原文]"), "引用原文是列表后的附加段");
  const quoted = renderOpenQuotedText(
    [
      { messageId: 1, userId: 1, nickname: "甲", text: "在回你", quoted: { id: "100", nickname: "丙", userId: "3", text: "原文内容", images: [] } },
      { messageId: 2, userId: 2, nickname: "乙", text: "又引一次", quoted: { id: "100", nickname: "丙", userId: "3", text: "原文内容", images: [] } },
    ],
    messages,
  );
  assert.ok(quoted.includes("[引用原文][m:100]"));
  assert.ok(quoted.includes("原文内容"));
  assert.equal(quoted.split("[引用原文]").length - 1, 1, "同一被引消息只渲染一次");
  const plain = renderOpenQuotedText([{ messageId: 3, userId: 3, nickname: "丁", text: "没引用" }], messages);
  assert.equal(plain, "");
}

async function main(): Promise<void> {
  await check("F1", f1);
  await check("F2", f2);
  await check("F3", f3);
  await check("F4", f4);
  await check("F5", f5);
  await check("F6", f6);
  await check("F7", f7);
  await check("F8", f8);
  await check("F9", f9);
  await check("F10", f10);
  if (failures > 0) {
    console.error(`自由活动模式自检失败：${failures} 项`);
    process.exitCode = 1;
    return;
  }
  console.log("自由活动模式自检全部通过");
}

await main();
