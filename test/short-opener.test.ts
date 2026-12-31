/**
 * 群聊自由拍节奏（确定性干涸计数，零随机数；shortOpenerProbability 缺省 0.2 / conciseReplyProbability 缺省 0.25，均热配）：
 *  - 仅群聊未被 @ 的日常聊天轮判定；私聊 / @ 必答轮 / 子代理回注轮 / worker 轮绝不判定；
 *  - 统一阈值 droughtThresholdOf(expectedRate)：0.1→9 / 0.2→4 / 0.25→3 / 0.3→3 / 0.5→1 / 1→0，<=0 或非有限数关闭；
 *  - 极短句达标 len <= 5、短句达标 5 < len < 18（两者严格分开），同拍互斥且极短优先；
 *  - 触发一次后游标钉到当前出站计数（ledgerSentCount），有效干涸 = min(raw, totalEmitted - lastHintAt)，绝不连炸；
 *  - 口癖压制 catchphraseMaxStreak（缺省 5）与长短句正交、独立推进游标；
 *  - 命中信号只经 Router styleSignals -> directive 下发，Speaker 轮绝不直注机械提示（直注路径与回退兜底已彻底删除）；
 *  - short_opener 钉 trigger.shortOpener，say_words 据此对首条气泡做机械首段拆分（逗号 / 句号去除、其他标点保留）；
 *  - submitRound 接线以源码形态钉住（同 test/voice-hints-wiring.test.ts 先例）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  droughtThresholdOf,
  effectiveDrought,
  pickFreeSpeakPacingHint,
  hasCatchphraseToken,
  observeCatchphraseStreak,
  DEFAULT_CATCHPHRASE_MAX_STREAK,
  pickCatchphraseSuppressHint,
  formatRouterStyleSignals,
  type CatchphraseSuppressDecision,
  type FreeSpeakPacingDecision,
  type FreeSpeakPacingKind,
  type PacingHintCursors,
} from "../src/app/free-speak-pacing.ts";
import { planRoundPacing, planRouterPacingForChat, settleRoundPacing } from "../src/app/router-pacing.ts";
import { ledgerOf, ledgerSentCount, recordSent } from "../src/egress/ledger.ts";
import { finalizeRoundText } from "../src/qq/round-input.ts";
import { loadPrompts, parseCatchphrases, parsePersonaBook, personaCatchphrasesOf, personaPacingOf } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool, splitShortOpenerBubble } from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const messages = loadPrompts(PROMPT_ROOT).messages;
const prompts = loadPrompts(PROMPT_ROOT);
const GEMINI = ["喵", "～"];
const ROOT = new URL("..", import.meta.url);
const ROUND_INPUT_SRC = readFileSync(new URL("src/qq/round-input.ts", ROOT), "utf8");
const ROUNDS_SRC = readFileSync(new URL("src/app/rounds.ts", ROOT), "utf8");
const ROUTER_PACING_SRC = readFileSync(new URL("src/app/router-pacing.ts", ROOT), "utf8");

/** 一条 n 字的气泡。 */
const bubble = (n: number) => "字".repeat(n);
const LONG = () => bubble(30);

type Roll = {
  isGroup?: boolean;
  isSubagentResult?: boolean;
  roundKind?: "answer" | "ambient" | "injection" | "worker" | "subagent_result";
  mentionsBot?: boolean;
  shortOpenerProbability?: number;
  conciseReplyProbability?: number;
  recentTexts?: readonly string[];
  totalEmitted?: number;
  cursors?: PacingHintCursors;
};
const decide = (o: Roll): FreeSpeakPacingDecision => pickFreeSpeakPacingHint({
  isGroup: o.isGroup ?? true,
  isSubagentResult: o.isSubagentResult ?? false,
  roundKind: o.roundKind ?? "answer",
  mentionsBot: o.mentionsBot ?? false,
  shortOpenerProbability: o.shortOpenerProbability ?? 0.2,
  conciseReplyProbability: o.conciseReplyProbability ?? 0.25,
  recentTexts: o.recentTexts ?? [],
  totalEmitted: o.totalEmitted ?? (o.recentTexts ?? []).length,
  cursors: o.cursors,
});
const kindsOf = (o: Roll): FreeSpeakPacingKind => decide(o).kind;

type CatchInput = Parameters<typeof pickCatchphraseSuppressHint>[0];
const hit = (extra: Partial<CatchInput> = {}) =>
  pickCatchphraseSuppressHint({
    isGroup: true, isSubagentResult: false, roundKind: "answer", mentionsBot: false,
    maxStreak: DEFAULT_CATCHPHRASE_MAX_STREAK, catchphrases: GEMINI, recentTexts: [], totalEmitted: 0, ...extra,
  });

test("droughtThresholdOf：统一干涸阈值（0.1→9 / 0.2→4 / 0.25→3 / 0.3→3 / 0.5→1 / 1→0；<=0 或非有限数关闭）", () => {
  assert.equal(droughtThresholdOf(0.1), 9);
  assert.equal(droughtThresholdOf(0.2), 4);
  assert.equal(droughtThresholdOf(0.25), 3);
  assert.equal(droughtThresholdOf(0.3), 3);
  assert.equal(droughtThresholdOf(1 - 0.7), 3, "口癖等价于干净句预期占比 0.3");
  assert.equal(droughtThresholdOf(0.5), 1);
  assert.equal(droughtThresholdOf(1), 0);
  assert.equal(droughtThresholdOf(1.5), 0, ">= 1 一律每拍必中");
  assert.equal(droughtThresholdOf(0), undefined, "0 = 关闭");
  assert.equal(droughtThresholdOf(-0.2), undefined);
  assert.equal(droughtThresholdOf(Number.NaN), undefined);
  assert.equal(droughtThresholdOf(Number.POSITIVE_INFINITY), undefined);
});

test("effectiveDrought：从未触发取原始干涸；触发后被「新出站条数」封顶，游标超前不出现负数", () => {
  assert.equal(effectiveDrought(9, 20, undefined), 9);
  assert.equal(effectiveDrought(9, 20, 20), 0);
  assert.equal(effectiveDrought(9, 23, 20), 3);
  assert.equal(effectiveDrought(2, 23, 20), 2, "原始干涸更小则取原始");
  assert.equal(effectiveDrought(5, 18, 20), 0, "潜水 / 游标超前不出现负数");
});

test("达标范围严格分开：极短句 len <= 5、短句 5 < len < 18（边界 5 / 6 / 17 / 18），发极短句不重置短句干涸", () => {
  const shortOnly = { shortOpenerProbability: 0.2, conciseReplyProbability: 0 }; // 阈值 4
  const conciseOnly = { shortOpenerProbability: 0, conciseReplyProbability: 0.25 }; // 阈值 3
  // 极短句：尾部连续 4 条非极短才触发
  assert.equal(kindsOf({ ...shortOnly, recentTexts: [LONG(), LONG(), LONG()] }), "none");
  assert.equal(kindsOf({ ...shortOnly, recentTexts: [LONG(), LONG(), LONG(), LONG()] }), "short_opener");
  assert.equal(kindsOf({ ...shortOnly, recentTexts: [LONG(), LONG(), LONG(), LONG(), bubble(5)] }), "none", "尾部 5 字达标极短句，干涸归 0");
  assert.equal(kindsOf({ ...shortOnly, recentTexts: [LONG(), LONG(), LONG(), LONG(), bubble(6)] }), "short_opener", "6 字不算极短句");
  // 短句：尾部连续 3 条非短句才触发；极短句（<= 5）不算短句达标
  assert.equal(kindsOf({ ...conciseOnly, recentTexts: [LONG(), LONG(), bubble(5)] }), "concise_reply", "尾部 3 条都不算短句（极短句不达标）");
  assert.equal(kindsOf({ ...conciseOnly, recentTexts: [LONG(), LONG(), bubble(6)] }), "none", "6 字算短句达标");
  assert.equal(kindsOf({ ...conciseOnly, recentTexts: [LONG(), LONG(), bubble(17)] }), "none", "17 字算短句达标");
  assert.equal(kindsOf({ ...conciseOnly, recentTexts: [LONG(), LONG(), bubble(18)] }), "concise_reply", "18 字不算短句");
  assert.equal(kindsOf({ ...conciseOnly, recentTexts: [bubble(5), bubble(5), bubble(5)] }), "concise_reply", "连发极短句不重置短句干涸计数");
  // 空白气泡不计数、也不吃干涸
  assert.equal(kindsOf({ ...shortOnly, recentTexts: ["", "  ", LONG(), LONG(), LONG(), LONG()] }), "short_opener", "空白气泡不计入达标也不计入干涸");
  assert.equal(kindsOf({ ...shortOnly, recentTexts: [LONG(), LONG(), LONG(), "", "  "] }), "none", "尾部空白气泡不算出站句");
  // 按码点计数
  assert.equal(kindsOf({ ...shortOnly, recentTexts: ["😀😀😀😀😀😀", LONG(), LONG(), LONG()] }), "short_opener", "按码点计，6 个 emoji 不算极短句");
});

test("预期占比 → 阈值：0.1→9 / 0.2→4 / 0.25→3；0 关闭、1 每拍必中；吃全量 recent 不截 8 条滑窗", () => {
  const dry = (rate: number, n: number) => kindsOf({ shortOpenerProbability: rate, conciseReplyProbability: 0, recentTexts: Array.from({ length: n }, LONG) });
  assert.equal(dry(0.1, 8), "none");
  assert.equal(dry(0.1, 9), "short_opener");
  assert.equal(dry(0.2, 3), "none");
  assert.equal(dry(0.2, 4), "short_opener");
  assert.equal(dry(0.25, 2), "none");
  assert.equal(dry(0.25, 3), "short_opener");
  assert.equal(dry(0, 50), "none", "0 = 关闭，永不触发");
  assert.equal(dry(1, 0), "short_opener", "1 = 每拍必中（无历史也触发）");
  assert.equal(dry(1, 1), "short_opener");
  assert.equal(kindsOf({ shortOpenerProbability: 0, conciseReplyProbability: 0, recentTexts: [LONG()] }), "none", "两档皆 0 恒 none");
  assert.equal(kindsOf({ shortOpenerProbability: 0, conciseReplyProbability: 1, recentTexts: [LONG()] }), "concise_reply", "短句档 1 = 每拍必中");
  // 已彻底取消 cooldown 与随机抽签：无冷却档、无随机入参
  assert.equal(kindsOf({ shortOpenerProbability: 0.2, conciseReplyProbability: 0.25, recentTexts: [LONG(), LONG(), LONG(), LONG()] }), "short_opener", "触发只取决于干涸计数");
});

test("同拍互斥、极短优先：两档同时达标只生效 short_opener，且结算只推进极短游标", () => {
  const base = { isGroup: true, isSubagentResult: false, roundKind: "answer" as const, mentionsBot: false, shortOpenerProbability: 0.2, conciseReplyProbability: 0.25, maxStreak: 0, catchphrases: [] };
  const plan = planRoundPacing({ ...base, recentTexts: [LONG(), LONG(), LONG(), LONG()], totalEmitted: 4 });
  assert.equal(plan.pacing.kind, "short_opener");
  assert.equal(plan.pacing.shortDrought, 4);
  assert.equal(plan.pacing.conciseDrought, 4);
  const cursors = new Map<string, PacingHintCursors>();
  const original = console.log;
  console.log = () => {};
  try {
    settleRoundPacing({ chatKey: "qq:group:1", convKey: "c-mutex", plan, cursors, totalEmitted: 4 });
  } finally {
    console.log = original;
  }
  assert.deepEqual(cursors.get("c-mutex"), { short: 4 }, "只推进极短游标，短句游标不动");

  const conciseOnly = planRoundPacing({ ...base, shortOpenerProbability: 0, recentTexts: [LONG(), LONG(), LONG()], totalEmitted: 3 });
  assert.equal(conciseOnly.pacing.kind, "concise_reply");
  const none = planRoundPacing({ ...base, recentTexts: [LONG()], totalEmitted: 1 });
  assert.equal(none.pacing.kind, "none");
});

test("触发后从当前出站计数重新起算：模型没听话继续发长句或潜水，都必须再发满阈值句才可能再 hint", () => {
  const p = { shortOpenerProbability: 0.2, conciseReplyProbability: 0 }; // 阈值 4
  const texts = Array.from({ length: 12 }, LONG);
  assert.equal(kindsOf({ ...p, recentTexts: texts, totalEmitted: 12 }), "short_opener");
  assert.equal(kindsOf({ ...p, recentTexts: [...texts, LONG()], totalEmitted: 13, cursors: { short: 12 } }), "none", "刚提示过又发长句也不连炸");
  assert.equal(decide({ ...p, recentTexts: Array.from({ length: 15 }, LONG), totalEmitted: 15, cursors: { short: 12 } }).shortDrought, 3);
  assert.equal(kindsOf({ ...p, recentTexts: Array.from({ length: 16 }, LONG), totalEmitted: 16, cursors: { short: 12 } }), "short_opener", "再发满 4 条才再触发");
  assert.equal(kindsOf({ ...p, recentTexts: texts, totalEmitted: 12, cursors: { short: 12 } }), "none", "潜水不发新气泡不触发");
});

test("账本 sentCount：recordSent 逐条累计非空文本，超过 recent 200 条截断上限后干涸游标仍精准", () => {
  const conv = "c-ledger-sent-count";
  const l = ledgerOf(conv);
  recordSent(conv, ["  ", "", "好"], 1);
  assert.equal(l.sentCount, 1, "空白气泡不计数");
  assert.equal(ledgerSentCount(l), 1);
  for (let i = 0; i < 260; i += 1) recordSent(conv, [LONG()], 2);
  assert.equal(l.recent.length, 200, "recent 仍截断到 200 条");
  assert.equal(l.sentCount, 261);
  assert.equal(ledgerSentCount(l), 261, "sentCount 不受截断影响");

  const direct = ledgerOf("c-ledger-direct");
  direct.recent.push({ text: "好", at: 1 }, { text: " ", at: 1 });
  assert.equal(ledgerSentCount(direct), 1, "兼容直接 push recent 的测试");

  const p = { shortOpenerProbability: 0.2, conciseReplyProbability: 0 };
  const recentOf = () => ledgerOf(conv).recent.map((entry) => entry.text);
  assert.equal(kindsOf({ ...p, recentTexts: recentOf(), totalEmitted: ledgerSentCount(ledgerOf(conv)), cursors: { short: 261 } }), "none");
  recordSent(conv, [LONG(), LONG(), LONG(), LONG()], 3);
  assert.equal(kindsOf({ ...p, recentTexts: recentOf(), totalEmitted: ledgerSentCount(ledgerOf(conv)), cursors: { short: 261 } }), "short_opener", "截断后仍按 sentCount 精准重新起算");
});

test("范围限定：@ 必答轮 / 私聊 / 子代理回注轮 / worker 轮即使两档预期占比为 1 也绝不判定", () => {
  const all = { shortOpenerProbability: 1, conciseReplyProbability: 1, recentTexts: [LONG()] };
  const out = { kind: "none", eligible: false, shortDrought: 0, conciseDrought: 0, shortThreshold: undefined, conciseThreshold: undefined, historyCount: 0 };
  assert.deepEqual(decide({ ...all, mentionsBot: true }), out, "@ 轮不判定");
  assert.deepEqual(decide({ ...all, isGroup: false }), out, "私聊不判定");
  assert.deepEqual(decide({ ...all, isSubagentResult: true }), out, "回注轮不判定");
  assert.deepEqual(decide({ ...all, roundKind: "worker" }), out, "worker 轮不判定");
  assert.equal(kindsOf({ ...all, roundKind: "injection" }), "short_opener", "群聊主动交流机会拍属于日常聊天自由拍");
  assert.equal(kindsOf({ ...all, roundKind: "ambient" }), "short_opener");
});

test("hasCatchphraseToken / observeCatchphraseStreak：全角波浪与半角归一、大小写不敏感、只数尾部连续命中（忽略空白气泡）", () => {
  assert.equal(hasCatchphraseToken("好耶～", GEMINI), true);
  assert.equal(hasCatchphraseToken("好耶~", GEMINI), true, "半角波浪同算");
  assert.equal(hasCatchphraseToken("好的。", GEMINI), false);
  assert.equal(hasCatchphraseToken("好的", []), false);
  assert.equal(hasCatchphraseToken("LOL", ["lol"]), true);
  assert.deepEqual(observeCatchphraseStreak([], GEMINI), { n: 0, streak: 0 });
  assert.deepEqual(observeCatchphraseStreak(["", "  ", "喵", "好~", "好的"], GEMINI), { n: 3, streak: 0 }, "末条未命中即 0，不再往前数");
  assert.deepEqual(observeCatchphraseStreak(["", "好的", "喵", "好~", "", "  "], GEMINI), { n: 3, streak: 2 }, "空白气泡跳过");
  assert.deepEqual(observeCatchphraseStreak([...Array.from({ length: 9 }, () => "喵~")], GEMINI), { n: 9, streak: 9 }, "不设 8 条出窗上限");
  assert.deepEqual(observeCatchphraseStreak(["好", "好~"], []), { n: 2, streak: 0 });
});

test("pickCatchphraseSuppressHint：缺省上限 5；尾部连续 5 条带口癖压制一次，4 条 / 中断 / 关闭 / 范围外 / 无口癖表不触发", () => {
  assert.equal(DEFAULT_CATCHPHRASE_MAX_STREAK, 5);
  assert.deepEqual(hit(), { suppressed: false, eligible: true, streak: 0, effStreak: 0, historyCount: 0, maxStreak: 5 }, "无历史不触发");
  const four = hit({ recentTexts: ["喵~", "好耶～", "喵", "哼~"], totalEmitted: 4 });
  assert.equal(four.suppressed, false, "连续 4 条不触发");
  assert.equal(four.streak, 4);
  const five = hit({ recentTexts: ["好的", "喵~", "好耶～", "喵", "哼~", "喵"], totalEmitted: 6 });
  assert.equal(five.suppressed, true);
  assert.equal(five.streak, 5);
  assert.equal(hit({ recentTexts: ["喵~", "好耶～", "喵", "好的", "喵~", "好耶～", "喵"], totalEmitted: 7 }).suppressed, false, "中间断一次归 0，尾部仅 3 条不触发");
  assert.equal(hit({ recentTexts: ["好的", "喵", "好耶~", "哼~"], maxStreak: 6, totalEmitted: 4 }).suppressed, false, "上限 6 时连续 3 条不触发");
  assert.equal(hit({ recentTexts: ["喵", "好耶~", "哼~"], maxStreak: 2, totalEmitted: 3 }).suppressed, true, "上限 2 时连续 3 条触发");
  assert.deepEqual(hit({ recentTexts: ["喵", "喵", "喵"], maxStreak: 0, totalEmitted: 3 }), { suppressed: false, eligible: true, streak: 3, effStreak: 3, historyCount: 3, maxStreak: 0 }, "0 = 关闭");
  assert.equal(hit({ recentTexts: ["喵"], mentionsBot: true }).suppressed, false, "@ 轮不触发");
  assert.equal(hit({ recentTexts: ["喵"], isGroup: false }).eligible, false, "私聊不触发");
  assert.equal(hit({ recentTexts: ["喵"], isSubagentResult: true }).eligible, false, "回注轮不触发");
  assert.equal(hit({ recentTexts: ["喵"], roundKind: "worker" }).eligible, false, "worker 轮不触发");
  assert.equal(hit({ recentTexts: ["喵"], catchphrases: [] }).eligible, false, "无口癖表人格零触发");
  for (const kind of ["ambient", "injection"] as const) assert.equal(hit({ recentTexts: ["喵"], roundKind: kind }).eligible, true, `${kind} 属于自由拍`);
});

test("口癖压制触发后从当前出站计数重新起算（绝不连炸），且与长短句干涸正交", () => {
  const withStreak = (n: number) => Array.from({ length: n }, () => "喵~");
  assert.equal(hit({ recentTexts: withStreak(9), totalEmitted: 9 }).suppressed, true);
  assert.equal(hit({ recentTexts: withStreak(10), totalEmitted: 10, cursors: { catchphrase: 9 } }).suppressed, false, "压制一次后立刻归零");
  assert.equal(hit({ recentTexts: withStreak(13), totalEmitted: 13, cursors: { catchphrase: 9 } }).suppressed, false, "再发 4 条仍不压制");
  assert.equal(hit({ recentTexts: withStreak(14), totalEmitted: 14, cursors: { catchphrase: 9 } }).suppressed, true, "再发满 5 条才再压制");
  assert.equal(hit({ recentTexts: withStreak(9), totalEmitted: 9, cursors: { catchphrase: 9 } }).suppressed, false, "潜水不触发");
  // 正交：长短句游标不影响口癖判定
  const plan = planRoundPacing({
    isGroup: true, isSubagentResult: false, roundKind: "answer", mentionsBot: false,
    shortOpenerProbability: 0.2, conciseReplyProbability: 0.25, maxStreak: 5, catchphrases: GEMINI,
    recentTexts: withStreak(9), totalEmitted: 9, cursors: { short: 9, concise: 9 },
  });
  assert.equal(plan.pacing.kind, "none", "长短句游标封顶后不触发");
  assert.equal(plan.catchphrase.suppressed, true, "口癖独立触发");
});

test("planRoundPacing / settleRoundPacing：判据同源（全量账本 + 出站计数 + 口癖表），单一 Router 路径无 via 后缀；范围外轮不结算不打日志", () => {
  const base = { isGroup: true, isSubagentResult: false, roundKind: "ambient" as const, mentionsBot: false, shortOpenerProbability: 1, conciseReplyProbability: 0.25, maxStreak: 5, catchphrases: GEMINI };
  const plan = planRoundPacing({ ...base, recentTexts: ["喵", "喵", "喵", "喵", "喵"], totalEmitted: 5 });
  assert.equal(plan.pacing.kind, "short_opener");
  assert.equal(plan.catchphrase.suppressed, true);
  assert.deepEqual(plan.catchphrases, GEMINI);

  const logs: string[] = [];
  const original = console.log;
  console.log = (line: string) => { logs.push(line); };
  try {
    const cursors = new Map<string, PacingHintCursors>();
    settleRoundPacing({ chatKey: "qq:group:1", convKey: "c1", plan, cursors, totalEmitted: 5 });
    assert.deepEqual(cursors.get("c1"), { short: 5, catchphrase: 5 }, "极短与口癖各自推进游标，同拍达标的短句不推进");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /^\[鱼缸\] pacing qq:group:1 kind=short_opener shortDrought=0 conciseDrought=5 shortThreshold=0 conciseThreshold=3 n=5 catchphrase=suppress streak=5 maxStreak=5$/);
    // 与 scripts/itbed/chatlog-replay.ts PACING_LOG_RE 同口径：干预率与口癖压制次数仍可统计
    assert.match(logs[0]!, /^(?:\[\d{2}:\d{2}:\d{2}\]\s+)?\[鱼缸\] pacing \S+ kind=(\S+) (?:shortDrought|effShort)=/);

    logs.length = 0;
    settleRoundPacing({ chatKey: "qq:group:1", convKey: "c1", plan, cursors, totalEmitted: 9 });
    assert.deepEqual(cursors.get("c1"), { short: 9, catchphrase: 9 });
    assert.equal(logs[0]!.endsWith("maxStreak=5"), true, "日志行尾零 via 后缀");

    // Router 判 ignore / worker：预判被丢弃、根本不结算 → 游标不动、无日志
    logs.length = 0;
    const untouched = new Map<string, PacingHintCursors>();
    assert.equal(untouched.size, 0);
    assert.equal(logs.length, 0, "router_ignore 不结算");

    // 范围外轮（@ 必答 / 私聊 / 回注）不动游标也不打日志
    const ineligible = planRoundPacing({ ...base, mentionsBot: true, recentTexts: ["喵", "喵", "喵", "喵", "喵"], totalEmitted: 5 });
    settleRoundPacing({ chatKey: "qq:group:1", convKey: "c2", plan: ineligible, cursors: untouched, totalEmitted: 5 });
    assert.equal(logs.length, 0);
    assert.equal(untouched.size, 0);
  } finally {
    console.log = original;
  }
});

test("接线守卫：submitRound 只消费 Router 预判、绝不直注机械提示；仅 short_opener 钉 shortOpener", () => {
  const body = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function submitRound("), ROUNDS_SRC.indexOf("async function compactWithGuard("));
  assert.match(ROUNDS_SRC, /fishConfig\(\)\.config\.shortOpenerProbability/, "起手预期占比必须实时取热配");
  assert.match(ROUNDS_SRC, /fishConfig\(\)\.config\.conciseReplyProbability/, "中句预期占比必须实时取热配");
  assert.match(ROUNDS_SRC, /fishConfig\(\)\.config\.catchphraseMaxStreak/, "口癖连发上限实时取热配");
  assert.doesNotMatch(body, /planRoundPacing\(/, "直注路径已彻底删除，submitRound 不再自行预判");
  assert.doesNotMatch(body, /extraHints/, "无直注口");
  assert.match(body, /const routerPlan = input\.mustAnswer !== true \? pendingRouterPacing\.get\(chatKey\) : undefined;/, "非必答拍消费 Router 预判（与 styleGuardModels 无关）");
  assert.match(body, /if \(routerPlan\) pendingRouterPacing\.delete\(chatKey\);/, "消费即清，防跨拍复用");
  assert.match(body, /const routerMechanical = routerPlan !== undefined && \(routerPlan\.pacing\.kind !== "none" \|\| routerPlan\.catchphrase\.suppressed\);/, "机械信号命中判定");
  assert.match(body, /if \(routerPlan\) \{[\s\S]{0,200}?settleRoundPacing\(\{ chatKey, convKey, plan: routerPlan, cursors: pacingHintCursors, totalEmitted: ledgerSentCount\(ledgerOf\(convKey\)\) \}\);/, "仅 Router 预判拍结算游标与观测日志");
  assert.match(body, /\.\.\.\(routerMechanical && input\.routerDirective \? \{ routerDirective: input\.routerDirective \} : \{\}\),/, "硬要求只在机械信号命中时透传；Router 漏吐 directive 绝不回退直注");
  assert.match(body, /\.\.\.\(routerPlan\?\.pacing\.kind === "short_opener" \? \{ shortOpener: true \} : \{\}\),/, "仅 short_opener 触发机械拆气泡（Router 拍同样透传）");
  assert.match(body, /const activePersona = personaOf\(mappingKeys\.get\(String\(conv\.id\)\) \?\? chatKey\);/);
  assert.match(body, /persona: activePersona,/, "同一人格用于 round 渲染");
  assert.match(ROUNDS_SRC, /const pacingHintCursors = new Map<string, PacingHintCursors>\(\);/);
  assert.match(ROUNDS_SRC, /import \{[^}]*ledgerOf[^}]*ledgerSentCount[^}]*\} from "\.\.\/egress\/ledger\.ts";/);
  assert.doesNotMatch(ROUNDS_SRC, /lastGuidedFreePacing/, "旧 1 拍冷却 Set 已彻底移除");
  assert.doesNotMatch(ROUNDS_SRC, /shortOpenerRandom/, "随机抽签入参已彻底移除");
  // 判定与日志整体外提到 router-pacing.ts（rounds.ts LOC 棘轮），判据与日志字段逐项一致
  assert.match(ROUTER_PACING_SRC, /recentTexts: input\.recentTexts/, "吃全量 recent，不截 8 条滑窗");
  assert.match(ROUTER_PACING_SRC, /totalEmitted: input\.totalEmitted/);
  assert.match(ROUTER_PACING_SRC, /if \(!pacing\.eligible\) return;/, "范围外轮不结算、不打日志");
  assert.match(ROUTER_PACING_SRC, /if \(pacing\.kind === "short_opener"\) cursors\.short = input\.totalEmitted;/, "极短游标按出站计数重新起算");
  assert.match(ROUTER_PACING_SRC, /if \(pacing\.kind === "concise_reply"\) cursors\.concise = input\.totalEmitted;/, "短句游标独立推进");
  assert.match(ROUTER_PACING_SRC, /if \(catchphrase\.suppressed\) cursors\.catchphrase = input\.totalEmitted;/, "口癖游标独立推进");
  assert.match(ROUTER_PACING_SRC, /\[鱼缸\] pacing \$\{input\.chatKey\} kind=\$\{pacing\.kind\} shortDrought=\$\{pacing\.shortDrought\} conciseDrought=\$\{pacing\.conciseDrought\}/, "观测日志格式固定");
  assert.match(ROUTER_PACING_SRC, /catchphrase=\$\{catchphrase\.suppressed \? "suppress" : "none"\} streak=\$\{catchphrase\.streak\} maxStreak=\$\{catchphrase\.maxStreak\}`\);/, "行尾带口癖连发字段，单一 Router 路径无 via 后缀");
  assert.doesNotMatch(ROUTER_PACING_SRC, /input\.via|via=router/, "via 字段已彻底删除");
  assert.doesNotMatch(ROUTER_PACING_SRC, /cooledDown|isPacingGuided|PACING_HISTORY_WINDOW/, "旧滑窗 / 冷却 / 抽签代码已彻底清理");
});

test("Router 改道接线守卫：命中 styleGuardModels 的群非必答自由拍才预判并喂 styleSignals；router_ignore / router_worker 丢弃预判、不结算游标", () => {
  assert.match(ROUNDS_SRC, /const styleGuardOn = deps\.isStyleGuardModelOf\?\.\(input\.chatKey\) === true;/, "弱模型拐杖总闸");
  assert.match(ROUNDS_SRC, /const plan = styleGuardOn && !input\.mustAnswer \? await planRouterPacingForChat\(input\.chatKey, \{/, "仅命中 styleGuardModels 才预判");
  assert.match(ROUNDS_SRC, /totalEmittedOf: \(convKey\) => ledgerSentCount\(ledgerOf\(convKey\)\), cursorsOf: \(convKey\) => pacingHintCursors\.get\(convKey\),/, "Router 预判判据同源");
  assert.match(ROUNDS_SRC, /if \(plan\) pendingRouterPacing\.set\(input\.chatKey, plan\);/);
  assert.match(ROUNDS_SRC, /\.\.\.\(plan \? \{ styleSignals: formatRouterStyleSignals\(\{ pacing: plan\.pacing, catchphrase: plan\.catchphrase, catchphrases: plan\.catchphrases, messages: input\.messages \}\) \} : \{\}\),/, "信号只进 Router 输入");
  assert.match(ROUNDS_SRC, /if \(plan && decision\.route !== "speaker"\) pendingRouterPacing\.delete\(input\.chatKey\);/, "Router 未放行 speaker 即丢弃预判，不结算游标");
  assert.doesNotMatch(ROUNDS_SRC, /stripRouterReplyHint/, "hint 常驻常开：不再有输出侧 hint 剥离硬闸");
  assert.match(ROUNDS_SRC, /return styleGuardOn \? decision : stripRouterStyleDirective\(decision\);/, "未命中 styleGuardModels 时输出侧硬闸剥离 directive（hint 不动）");
  assert.match(ROUNDS_SRC, /systemPrompt: styleGuardOn[\s\S]{0,160}?routerPrompts\.groupRouterStyleGuard/, "style-guard.md 仅命中 styleGuardModels 时动态拼入 Router systemPrompt");
});

test("formatRouterStyleSignals：short_opener / concise_reply / 口癖压制单条与叠加，无信号返回空数组，空白行过滤", () => {
  const pacingOf = (kind: FreeSpeakPacingKind): FreeSpeakPacingDecision => ({ kind, eligible: true, shortDrought: 4, conciseDrought: 3, shortThreshold: 4, conciseThreshold: 3, historyCount: 3 });
  const catchOf = (suppressed: boolean): CatchphraseSuppressDecision => ({ suppressed, eligible: true, streak: suppressed ? 5 : 0, effStreak: suppressed ? 5 : 0, historyCount: 3, maxStreak: 5 });
  const fmt = (kind: FreeSpeakPacingKind, suppressed: boolean, msgs: Readonly<Record<string, string>> = messages) =>
    formatRouterStyleSignals({ pacing: pacingOf(kind), catchphrase: catchOf(suppressed), catchphrases: GEMINI, messages: msgs });
  const SHORT_SIG = messages["router_style_signal_short_opener"]!;
  const CONCISE_SIG = messages["router_style_signal_concise_reply"]!;
  const CATCH_SIG = messages["router_style_signal_catchphrase"]!.replaceAll("{{tokens}}", "「喵」、「～」");

  assert.deepEqual(fmt("none", false), [], "无信号");
  assert.deepEqual(fmt("short_opener", false), [SHORT_SIG]);
  assert.deepEqual(fmt("concise_reply", false), [CONCISE_SIG]);
  assert.deepEqual(fmt("none", true), [CATCH_SIG], "口癖压制独立于节奏档");
  assert.deepEqual(fmt("short_opener", true), [SHORT_SIG, CATCH_SIG], "叠加：节奏在前、口癖在后");
  assert.deepEqual(fmt("concise_reply", true), [CONCISE_SIG, CATCH_SIG]);
  assert.deepEqual(fmt("short_opener", false, { ...messages, router_style_signal_short_opener: "   " }), [], "空白文案过滤");
  for (const key of ["router_style_signal_short_opener", "router_style_signal_concise_reply", "router_style_signal_catchphrase"]) {
    const text = messages[key]!;
    assert.match(text, /^\[发言层近况\]/, `${key} 是给 Router 的极短近况事实行`);
    assert.equal(text.includes("directive"), true, `${key} 必须指向硬要求字段 directive`);
    assert.doesNotMatch(text, /[（）()]/, `${key} 不得含圆括号`);
  }
  assert.equal(messages["router_reply_hint_instruction"], undefined, "hint 常驻常开后动态触发开关已删除");
  assert.equal(messages["router_directive_instruction"], undefined, "长协议已沉淀进静态 group-router/system.md");
  // hint 协议常驻基础 prompt；directive 协议归 style-guard.md 按 styleGuardModels 动态拼入
  assert.ok(prompts.groupRouter.includes("## 可选字段 hint"), "基础 group-router/system.md 常驻 hint 协议");
  for (const token of ["[输出建议]", "[发言层近况]", "directive"]) {
    assert.equal(prompts.groupRouter.includes(token), false, `基础 group-router/system.md 不得再承载 ${token} 协议`);
  }
  assert.ok(prompts.groupRouterStyleGuard.includes("[发言层近况]"), "style-guard.md 承载 directive 协议");
});

test("单一 Router 链路：finalizeRoundText 已无 extraHints 直注口，routerDirective 独立成行并入 round 块", () => {
  const list = "以下为群聊新消息：\n> 消息起始\n[m:1] 张三(10001): 晚上吃啥\n> 消息结束";
  const none = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01" });
  const withDirective = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01", routerDirective: "若开口说话则用极短句起手" });
  const roundOpen = withDirective.indexOf('<system-reminder kind="round"');
  const roundClose = withDirective.indexOf("</system-reminder>", roundOpen);
  const idx = withDirective.indexOf("若开口说话则用极短句起手");
  assert.ok(roundOpen > 0 && idx > roundOpen && idx < roundClose, `directive 必须在 round 块内：\n${withDirective}`);
  assert.equal(withDirective.split("若开口说话则用极短句起手").length, 2, "只出现一次");
  for (const dead of ["起手指令", "篇幅指令", "口癖指令"]) assert.equal(none.includes(dead), false, `无直注口：不传即零机械提示行（${dead}）`);
  assert.doesNotMatch(ROUND_INPUT_SRC, /extraHints/, "直注口已彻底删除");
});

test("人格 frontmatter catchphrases：逗号 / 顿号 / 斜杠切分、去重保序、空省略；仅 4 个人格声明口癖表", () => {
  assert.deepEqual(parseCatchphrases("喵, ～、喵 /♪"), ["喵", "～", "♪"]);
  assert.deepEqual(parseCatchphrases(" , 、/ "), []);
  assert.deepEqual(parseCatchphrases(undefined), []);
  assert.deepEqual(parsePersonaBook("---\nopener: 你好\ncatchphrases: 喵, ～, 喵\n---\n# 正文"), { body: "# 正文", opener: "你好", catchphrases: ["喵", "～"] });
  assert.deepEqual(parsePersonaBook("---\ncatchphrases: ,,\n---\n# 正文"), { body: "# 正文" }, "全空时省略字段");
  assert.deepEqual(parsePersonaBook("# 无 frontmatter"), { body: "# 无 frontmatter" });
  assert.deepEqual(personaCatchphrasesOf(prompts, "gemini"), GEMINI);
  assert.deepEqual(personaCatchphrasesOf(prompts, "爱莉希雅"), ["♪", "～", "♡"]);
  assert.deepEqual(personaCatchphrasesOf(prompts, "昔涟"), ["♪"]);
  assert.deepEqual(personaCatchphrasesOf(prompts, "鲸鱼娘"), ["本鱼", "哼"]);
  for (const none of ["凯尔希", "claude", "grok", "qwen", "长征机", "默认", "不存在"]) assert.deepEqual(personaCatchphrasesOf(prompts, none), [], none);
  for (const key of ["round_short_opener_hint", "round_concise_reply_hint", "round_catchphrase_suppress_hint"]) {
    assert.equal(messages[key], undefined, `直注文案键已彻底删除：${key}`);
  }
});

test("人格 frontmatter 节奏覆写：合法解析、缺省省略、非法 / 越界直接抛错（纯宿主侧，绝不进模型）", () => {
  assert.deepEqual(parsePersonaBook("---\nshortOpener: 0.05\nconciseReply: 0.25\ncatchphraseMaxStreak: 7\n---\n# 正文"), { body: "# 正文", shortOpener: 0.05, conciseReply: 0.25, catchphraseMaxStreak: 7 });
  assert.deepEqual(parsePersonaBook("---\nshortOpener:\ncatchphraseMaxStreak:\n---\n# 正文"), { body: "# 正文" }, "空串省略字段");
  assert.deepEqual(parsePersonaBook("---\nopener: 你好\n---\n# 正文"), { body: "# 正文", opener: "你好" }, "未声明即省略（deepEqual 兼容）");
  assert.deepEqual(parsePersonaBook("---\nshortOpener: 0\ncatchphraseMaxStreak: 0\n---\n# 正文"), { body: "# 正文", shortOpener: 0, catchphraseMaxStreak: 0 }, "0 合法（0 = 关闭）");
  for (const bad of ["shortOpener: 1.5", "shortOpener: -0.1", "shortOpener: abc", "shortOpener: NaN", "shortOpener: Infinity", "conciseReply: 2", "conciseReply: -1", "conciseReply: nope", "catchphraseMaxStreak: 11", "catchphraseMaxStreak: -1", "catchphraseMaxStreak: 2.5", "catchphraseMaxStreak: 五"]) {
    assert.throws(() => parsePersonaBook(`---\n${bad}\n---\n# 正文`), /frontmatter/, `非法值必须抛错：${bad}`);
  }
  assert.deepEqual(personaPacingOf(prompts, "爱莉希雅"), { shortOpener: 0.15, catchphraseMaxStreak: 3, catchphraseMaxRate: 0.45 });
  assert.deepEqual(personaPacingOf(prompts, "gemini"), { catchphraseMaxStreak: 2, catchphraseMaxRate: 0.35 });
  for (const none of ["昔涟", "鲸鱼娘", "凯尔希", "claude", "grok", "qwen", "长征机", "默认", "不存在"]) assert.deepEqual(personaPacingOf(prompts, none), {}, none);
});

test("planRouterPacingForChat：人格 frontmatter 节奏覆写优先于全局缺省值", async () => {
  const texts = Array.from({ length: 8 }, LONG);
  const deps = {
    conversationFor: async () => ({ id: "c-pacing" }),
    personaOf: () => "爱莉希雅",
    catchphrasesOf: () => GEMINI,
    recentTextsOf: () => texts,
    totalEmittedOf: () => 8,
    cursorsOf: () => undefined,
    shortOpenerProbability: 0.2,
    conciseReplyProbability: 0.25,
    maxStreak: 5,
  };
  const base = await planRouterPacingForChat("qq:group:1", deps);
  assert.equal(base.pacing.shortThreshold, 4, "无覆写时取全局缺省");
  assert.equal(base.catchphrase.maxStreak, 5);

  const overridden = await planRouterPacingForChat("qq:group:1", { ...deps, pacingOf: () => ({ shortOpener: 0.5, conciseReply: 0, catchphraseMaxStreak: 7 }) });
  assert.equal(overridden.pacing.shortThreshold, 1, "frontmatter 覆写优先");
  assert.equal(overridden.pacing.conciseThreshold, undefined, "0 = 关闭");
  assert.equal(overridden.catchphrase.maxStreak, 7);

  const empty = await planRouterPacingForChat("qq:group:1", { ...deps, pacingOf: () => ({}) });
  assert.equal(empty.pacing.shortThreshold, 4, "未声明项回落全局缺省");
  assert.equal(empty.catchphrase.maxStreak, 5);
});

test("splitShortOpenerBubble：逗号 / 句号去除，其他标点保留在极短 opener 末尾", () => {
  assert.deepEqual(splitShortOpenerBubble("好家伙，向日葵一交出去"), ["好家伙", "向日葵一交出去"]);
  assert.deepEqual(splitShortOpenerBubble("笑死, 这也太离谱"), ["笑死", "这也太离谱"]);
  assert.deepEqual(splitShortOpenerBubble("行。那就这么办"), ["行", "那就这么办"]);
  assert.deepEqual(splitShortOpenerBubble("诶？绕一大圈居然轮到我"), ["诶？", "绕一大圈居然轮到我"]);
  assert.deepEqual(splitShortOpenerBubble("卧槽！这也太离谱了"), ["卧槽！", "这也太离谱了"]);
  assert.deepEqual(splitShortOpenerBubble("哈哈……真离谱"), ["哈哈……", "真离谱"]);
  assert.deepEqual(splitShortOpenerBubble("欸——你认真的"), ["欸——", "你认真的"]);
  assert.deepEqual(splitShortOpenerBubble("真的吗！？不敢信"), ["真的吗！？", "不敢信"]);
  assert.deepEqual(splitShortOpenerBubble("嗯~那就这样"), ["嗯~", "那就这样"]);
});

test("splitShortOpenerBubble：极短 / 首段 >= 5 字 / 数字小数点 / 未闭合成对符号 / URL 一律不拆", () => {
  assert.equal(splitShortOpenerBubble("天呐"), undefined);
  assert.equal(splitShortOpenerBubble("天呐，"), undefined, "无后段不拆");
  assert.equal(splitShortOpenerBubble("好家伙真的，太离谱了"), undefined);
  assert.equal(splitShortOpenerBubble("3.14是圆周率"), undefined);
  assert.equal(splitShortOpenerBubble("12:30出发吧各位"), undefined);
  assert.equal(splitShortOpenerBubble("GPT-5出来了终于"), undefined);
  assert.equal(splitShortOpenerBubble("「喂，别跑」"), undefined);
  assert.equal(splitShortOpenerBubble("（好，那就这样）"), undefined);
  assert.equal(splitShortOpenerBubble("https://example.com/a，b"), undefined);
  assert.equal(splitShortOpenerBubble("，开头就是标点"), undefined);
});

test("splitShortOpenerBubble(text, 2)：单字起手必拆（排除数字编号/顿号枚举/冒号/2字以上）", () => {
  assert.deepEqual(splitShortOpenerBubble("诶？要退订的是我？不准退喵", 2), ["诶？", "要退订的是我？不准退喵"]);
  assert.deepEqual(splitShortOpenerBubble("草，这也行啊", 2), ["草", "这也行啊"]);
  assert.deepEqual(splitShortOpenerBubble("哇……这也太离谱了", 2), ["哇……", "这也太离谱了"]);
  assert.equal(splitShortOpenerBubble("笑死，这哪是发向日葵", 2), undefined, "2字起手非 hint 拍不拆");
  assert.equal(splitShortOpenerBubble("猫、狗、兔我都喜欢", 2), undefined, "顿号枚举不拆");
  assert.equal(splitShortOpenerBubble("1. 第一步先重启", 2), undefined, "数字编号不拆");
  assert.equal(splitShortOpenerBubble("我：你先别急", 2), undefined, "冒号不拆");
});

test("say_words：shortOpener 命中拆 1–4 字，未命中时群聊自由拍单字必拆、2–4 字不拆，@ 必答拍不拆", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("say_words")!;
  const mediaRoot = join(REPO_ROOT, "var", "sandbox", "test-media");

  const makeHarness = (convId: string, opts?: { shortOpener?: boolean; mentionsBot?: boolean }) => {
    const queued: OutboundPayload[] = [];
    const logs: string[] = [];
    const tool = createSayWordsTool(manifest, {
      prompts,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      mediaRoot,
      now: () => 1_766_000_000_000,
      chatKeyOf: () => "qq:group:10001",
      membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
      triggerOf: () => ({
        messageId: "500",
        mentionsBot: opts?.mentionsBot ?? true,
        userId: "123456",
        kind: opts?.mentionsBot === false ? "ambient" : "answer",
        quoteIds: new Set(["500"]),
        ...(opts?.shortOpener !== undefined ? { shortOpener: opts.shortOpener } : {}),
      }),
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
      logs,
      run: async (args: Parameters<typeof tool.execute>[0]) => {
        const original = console.log;
        console.log = (line: string) => { logs.push(line); };
        try {
          await tool.execute(args, api as never, BACKGROUND_CONTEXT);
        } finally {
          console.log = original;
        }
        return queued;
      },
    };
  };
  const args = { replies: [{ messages: ["好家伙，向日葵一交出去", "后续一条"], quoteMsgId: "500", mentions: ["123456"] }] };

  const on = makeHarness("c-short-opener-on", { shortOpener: true });
  const split = await on.run(args);
  assert.deepEqual(split.map((p) => p.items), [["好家伙"], ["向日葵一交出去"], ["后续一条"]]);
  assert.deepEqual(split.map((p) => p.mentions), [["123456"], undefined, undefined], "mentions 只挂第一条");
  assert.equal(split[0]!.quote, true);
  assert.ok(split.slice(1).every((p) => p.quote === false), "quote 只挂第一条");
  assert.notEqual(split[0]!.key, split[1]!.key);
  assert.deepEqual(on.logs.filter((line) => line.startsWith("[鱼缸] pacing-split ")), ["[鱼缸] pacing-split qq:group:10001 opener=3 rest=7"]);

  const off = makeHarness("c-short-opener-off");
  const plain = await off.run(args);
  assert.deepEqual(plain.map((p) => p.items), [["好家伙，向日葵一交出去"], ["后续一条"]], "未注入指令绝不拆 2–4 字");
  assert.deepEqual(off.logs, [], "未拆不打 pacing-split");
  const explicitOff = makeHarness("c-short-opener-false", { shortOpener: false });
  assert.deepEqual((await explicitOff.run(args)).map((p) => p.items), plain.map((p) => p.items));

  const freeSingle = makeHarness("c-free-single-char", { mentionsBot: false });
  const singleSplit = await freeSingle.run({ replies: [{ messages: ["诶？要退订的是我？不准退喵"] }] });
  assert.deepEqual(singleSplit.map((p) => p.items), [["诶？"], ["要退订的是我？不准退喵"]], "群聊自由拍单字必拆");
  assert.deepEqual(freeSingle.logs.filter((line) => line.startsWith("[鱼缸] pacing-split ")), ["[鱼缸] pacing-split qq:group:10001 opener=2 rest=11"]);

  const freeTwo = makeHarness("c-free-two-char", { mentionsBot: false });
  const twoPlain = await freeTwo.run({ replies: [{ messages: ["笑死，这哪是发向日葵"] }] });
  assert.deepEqual(twoPlain.map((p) => p.items), [["笑死，这哪是发向日葵"]], "群聊自由拍未中 hint 不拆 2 字");

  const atSingle = makeHarness("c-at-single-char", { mentionsBot: true });
  const atPlain = await atSingle.run({ replies: [{ messages: ["诶？要退订的是我？不准退喵"] }] });
  assert.deepEqual(atPlain.map((p) => p.items), [["诶？要退订的是我？不准退喵"]], "@ 必答拍不触发单字拆");
});
