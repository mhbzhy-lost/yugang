/**
 * 群聊自由拍节奏抽签（shortOpenerProbability 缺省 0.2 / conciseReplyProbability 缺省 0.25，均热配）：
 *  - 仅群聊未被 @ 的日常聊天轮抽签；私聊 / @ 必答轮 / 子代理回注轮 / worker 轮绝不抽签；
 *  - 同拍单次抽签互斥：先切 shortOpenerProbability，再切 conciseReplyProbability，一轮至多一条节奏提示；
 *  - 概率先按最近 8 条真实出站句长做温和赤字纠偏（死区 0.05 / 增益 0.5 / 单档 0.45 / 总干预上限），
 *    再由宿主做 1 拍防连推冷却（上一自由拍刚引导过则本拍 cooldown）；
 *  - 命中行经 finalizeRoundText.extraHints 并入 <system-reminder kind="round">，位于 round_action_directive 之前；
 *  - short_opener 钉 trigger.shortOpener，say_words 据此对首条气泡做机械首段拆分（逗号 / 句号去除、其他标点保留）；
 *  - submitRound 接线以源码形态钉住（同 test/voice-hints-wiring.test.ts 先例）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  effectivePacingProbabilities,
  observePacingHistory,
  pickFreeSpeakPacingHint,
  hasCatchphraseToken,
  observeCatchphraseStreak,
  DEFAULT_CATCHPHRASE_MAX_STREAK,
  pickCatchphraseSuppressHint,
  type FreeSpeakPacingDecision,
  type FreeSpeakPacingKind,
} from "../src/app/free-speak-pacing.ts";
import { finalizeRoundText } from "../src/qq/round-input.ts";
import { loadPrompts, parseCatchphrases, parsePersonaBook, personaCatchphrasesOf, renderTemplate } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool, splitShortOpenerBubble } from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const messages = loadPrompts(PROMPT_ROOT).messages;
const prompts = loadPrompts(PROMPT_ROOT);
const CATCH = messages["round_catchphrase_suppress_hint"]!;
const GEMINI = ["喵", "～"];
type CatchInput = Parameters<typeof pickCatchphraseSuppressHint>[0];
const hit = (extra: Partial<CatchInput> = {}) =>
  pickCatchphraseSuppressHint({
    isGroup: true, isSubagentResult: false, roundKind: "answer", mentionsBot: false,
    maxStreak: 3, catchphrases: GEMINI, recentTexts: [], messages, ...extra,
  });
const SHORT = messages["round_short_opener_hint"]!;
const CONCISE = messages["round_concise_reply_hint"]!;
const fixed = (value: number) => () => value;
const ROOT = new URL("..", import.meta.url);
const ROUNDS_SRC = readFileSync(new URL("src/app/rounds.ts", ROOT), "utf8");
const near = (actual: number, expected: number, epsOrMsg: number | string = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < (typeof epsOrMsg === "number" ? epsOrMsg : 1e-9), `${actual} ≉ ${expected}`);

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
  cooledDown?: boolean;
  random?: () => number;
};
const decide = (o: Roll): FreeSpeakPacingDecision => pickFreeSpeakPacingHint(
  o.isGroup ?? true,
  o.isSubagentResult ?? false,
  o.roundKind ?? "answer",
  o.mentionsBot ?? false,
  o.shortOpenerProbability ?? 0.2,
  o.conciseReplyProbability ?? 0.25,
  o.recentTexts ?? [],
  o.cooledDown ?? false,
  o.random,
  messages,
);
/** 无历史时概率恒等于基准，抽签边界可直接按基准读。 */
const kindsOf = (o: Roll): FreeSpeakPacingKind => decide(o).kind;

test("文案：两条节奏指令均为严厉第二人称命令式、纯正向、零方括号零圆括号，且是两条不同文案", () => {
  assert.equal(SHORT, "起手指令：本轮你若开口，第一条气泡必须先发一个语义完整的极短口语反应，参考角色档案「极短」一档的简短尺度自然说完整，后续气泡条数与长度不限。");
  assert.equal(CONCISE, "篇幅指令：本轮你若开口，必须用十来个字左右的短句直接接话，参考角色档案「短句」一档的精炼尺度，点到为止。");
  for (const line of [SHORT, CONCISE]) {
    assert.ok(line.includes("本轮你若开口") && line.includes("必须"), "严厉第二人称命令式");
    assert.doesNotMatch(line, /不要|禁止|不得|严禁|不能|勿/);
    assert.doesNotMatch(line, /[（）()\[\]]/);
  }
  assert.notEqual(CONCISE, SHORT);
});

test("同拍单次抽签：无历史按基准切互斥区间（0.3 / 0.4 → 0.29 起手、0.30 / 0.69 中句、0.70 自由），只消耗一次随机数", () => {
  const p = { shortOpenerProbability: 0.3, conciseReplyProbability: 0.4 };
  assert.deepEqual(decide({ ...p, random: fixed(0.29) }).hints, [SHORT]);
  assert.equal(kindsOf({ ...p, random: fixed(0.29) }), "short_opener");
  assert.deepEqual(decide({ ...p, random: fixed(0.3) }), { kind: "concise_reply", hints: [CONCISE], eligible: true, effShort: 0.3, effConcise: 0.4, obsShort: 0, obsConcise: 0, historyCount: 0 });
  assert.equal(kindsOf({ ...p, random: fixed(0.69) }), "concise_reply");
  assert.equal(kindsOf({ ...p, random: fixed(0.7) }), "none");
  assert.equal(kindsOf({ ...p, random: fixed(0) }), "short_opener");
  assert.equal(kindsOf({ ...p, random: fixed(0.999) }), "none");
  let draws = 0;
  decide({ ...p, random: () => { draws += 1; return 0.5; } });
  assert.equal(draws, 1, "一轮只抽一次");
  assert.ok(["short_opener", "concise_reply", "none"].includes(kindsOf({ ...p })), "缺省 Math.random 不抛错");
});

test("缺省低频克制档 0.2 / 0.25：无历史 → 20% 起手 / 25% 中句 / 55% 自由发挥", () => {
  assert.equal(kindsOf({ random: fixed(0.19) }), "short_opener");
  assert.equal(kindsOf({ random: fixed(0.2) }), "concise_reply");
  assert.equal(kindsOf({ random: fixed(0.44) }), "concise_reply");
  assert.equal(kindsOf({ random: fixed(0.45) }), "none");
  assert.equal(kindsOf({ random: fixed(0.999) }), "none");
});

test("概率边界：0 关闭、区间互斥可调；两项皆 0 恒 none；任一档 1 必中（且不受冷却阻塞）", () => {
  assert.equal(kindsOf({ shortOpenerProbability: 0, conciseReplyProbability: 0, random: fixed(0) }), "none");
  assert.equal(kindsOf({ shortOpenerProbability: 0, random: fixed(0.1) }), "concise_reply", "起手关闭时全部让给中句");
  assert.equal(kindsOf({ conciseReplyProbability: 0, random: fixed(0.2) }), "none");
  assert.equal(kindsOf({ shortOpenerProbability: 0.6, conciseReplyProbability: 0.3, random: fixed(0.55) }), "short_opener");
  assert.equal(kindsOf({ shortOpenerProbability: 0.6, conciseReplyProbability: 0.3, random: fixed(0.6) }), "concise_reply");
  assert.equal(kindsOf({ shortOpenerProbability: 0.6, conciseReplyProbability: 0.3, random: fixed(0.9) }), "none");
  assert.equal(kindsOf({ shortOpenerProbability: 1, conciseReplyProbability: 1, random: fixed(0.999) }), "short_opener");
  assert.equal(kindsOf({ conciseReplyProbability: 1, random: fixed(0.999) }), "concise_reply");
  assert.equal(kindsOf({ shortOpenerProbability: 1, cooledDown: true, random: fixed(0.999) }), "short_opener", "必中档不受冷却阻塞");
  assert.equal(kindsOf({ conciseReplyProbability: 1, cooledDown: true, random: fixed(0.999) }), "concise_reply");
});

test("范围限定：@ 必答轮 / 私聊 / 子代理回注轮 / worker 轮即使两项概率为 1 也绝不抽签", () => {
  const all = { shortOpenerProbability: 1, conciseReplyProbability: 1 };
  const out = { kind: "none", hints: [], eligible: false, effShort: 0, effConcise: 0, obsShort: 0, obsConcise: 0, historyCount: 0 };
  assert.deepEqual(decide({ ...all, mentionsBot: true, random: fixed(0) }), out, "@ 轮不抽签");
  assert.deepEqual(decide({ ...all, isGroup: false, random: fixed(0) }), out, "私聊不抽签");
  assert.deepEqual(decide({ ...all, isSubagentResult: true, random: fixed(0) }), out, "回注轮不抽签");
  assert.deepEqual(decide({ ...all, roundKind: "worker", random: fixed(0) }), out, "worker 轮不抽签");
  assert.equal(kindsOf({ ...all, roundKind: "injection" }), "short_opener", "群聊主动交流机会拍属于日常聊天自由拍");
  assert.equal(kindsOf({ ...all, roundKind: "ambient" }), "short_opener");
  let touched = false;
  decide({ ...all, mentionsBot: true, random: () => { touched = true; return 0; } });
  assert.equal(touched, false, "不抽签的轮连随机数都不消耗");
});

test("observePacingHistory：只取最近 8 条、去首尾空白、空串不计；<= 5 字极短、6..18 字中短句", () => {
  assert.deepEqual(observePacingHistory([]), { n: 0, obsShort: 0, obsConcise: 0 });
  assert.deepEqual(observePacingHistory(["", "   "]), { n: 0, obsShort: 0, obsConcise: 0 });
  assert.deepEqual(observePacingHistory([" 哈哈 ", "这就非常的离谱了啊", LONG()]), { n: 3, obsShort: 1 / 3, obsConcise: 1 / 3 });
  assert.deepEqual(observePacingHistory(["😀", bubble(6), bubble(18), bubble(19)]), { n: 4, obsShort: 1 / 4, obsConcise: 2 / 4 }, "按码点计，6 与 18 都算中短句");
  const nine = [...Array.from({ length: 8 }, () => bubble(1)), LONG()];
  assert.deepEqual(observePacingHistory(nine), { n: 8, obsShort: 0.875, obsConcise: 0 }, "只取最近 8 条，窗口外最旧一条不计");
  const eight = Array.from({ length: 9 }, () => bubble(1));
  assert.deepEqual(observePacingHistory(eight), { n: 8, obsShort: 1, obsConcise: 0 });
});

test("effectivePacingProbabilities：无历史回落基准；0 彻底关闭；1 必中且不被历史与上限稀释", () => {
  const eff = effectivePacingProbabilities;
  assert.deepEqual(eff(0.2, 0.25, []), { short: 0.2, concise: 0.25, obsShort: 0, obsConcise: 0 });
  assert.deepEqual(eff(0.2, 0.25, ["", " "]), { short: 0.2, concise: 0.25, obsShort: 0, obsConcise: 0 }, "全空串等同无历史");
  const longHistory = Array.from({ length: 8 }, LONG);
  assert.deepEqual(eff(0, 0.25, longHistory), { short: 0, concise: 0.375, obsShort: 0, obsConcise: 0 }, "起手 0 恒 0，中句仍按赤字纠偏并封顶基准 × 1.5");
  assert.equal(eff(0, 1, longHistory).concise, 1, "起手关闭 + 中句 1 → 必中");
  assert.deepEqual(eff(1, 1, longHistory), { short: 1, concise: 1, obsShort: 0, obsConcise: 0 });
  assert.equal(eff(1, 0.25, longHistory).short, 1);
  assert.equal(eff(0.2, 0, longHistory).concise, 0, "中句 0 恒 0");
  assert.deepEqual(eff(0, 0, longHistory), { short: 0, concise: 0, obsShort: 0, obsConcise: 0 });
});

test("死区 0.05：|基准 - 实测| <= 0.05 视为健康区间，保持基准不抖动", () => {
  // 0.25 / 0.5 的历史：obsShort = 0.25（差 0.05，死区内）、obsConcise = 0.5（差 0.25，超出）
  const texts = [bubble(2), LONG(), bubble(10), bubble(10)];
  const r = effectivePacingProbabilities(0.2, 0.25, texts);
  assert.equal(r.short, 0.2, "起手在死区内保持基准");
  assert.equal(r.obsShort, 0.25);
  // 分布已贴近目标（obs 0.25 / 0.25）→ 双双回落基准
  const balanced = effectivePacingProbabilities(0.2, 0.25, [bubble(2), bubble(10), LONG(), LONG()]);
  assert.deepEqual([balanced.short, balanced.concise], [0.2, 0.25]);
  // 分布略偏（obs 0.125 / 0.25）仍在死区：0.2 - 0.125 = 0.075 > 0.05 会纠偏；0.125 的样本只用于说明边界由绝对差决定
  const edge = effectivePacingProbabilities(0.2, 0.25, [bubble(3), bubble(10), bubble(10), LONG()]);
  near(edge.obsShort, 0.25);
  near(edge.obsConcise, 0.5);
  assert.equal(edge.short, 0.2);
  near(edge.concise, 0.25 + 0.5 * (0.25 - 0.5));
});

test("温和增益 0.5：最近全是长句 → 双档各补一半赤字并受总干预上限约束（0.2 / 0.25 → 约 12% / 15%）", () => {
  const longHistory = Array.from({ length: 8 }, LONG);
  const r = effectivePacingProbabilities(0.2, 0.25, longHistory);
  assert.deepEqual([r.obsShort, r.obsConcise], [0, 0]);
  near(r.short, 0.3 * 0.55 / 0.675);
  near(r.concise, 0.375 * 0.55 / 0.675);
  near(r.short + r.concise, 0.55, "总干预上限 max(0.55, min(0.9, 0.45)) = 0.55");
  assert.ok(r.short > 0.2 && r.concise > 0.25, "长句惯性时双双温和拉高");
  assert.ok(r.short <= 0.45 && r.concise <= 0.45, "单档不超过 0.45");
});

test("防短句惯性：最近极短词偏多（obsShort 0.6 / obsConcise 0.2）→ 起手压到 0；中句在死区内保持基准", () => {
  const texts = [bubble(2), bubble(2), bubble(2), LONG(), bubble(10)];
  const r = effectivePacingProbabilities(0.2, 0.25, texts);
  near(r.obsShort, 0.6);
  near(r.obsConcise, 0.2);
  near(r.short, 0, "极短词说多了 → 起手概率压到 0");
  assert.equal(r.concise, 0.25, "|0.25 - 0.2| = 0.05 在死区内，保持基准不抖动");
  // 中句明显不足（obsConcise 0）时才温和拉高到 0.375（单档封顶 min(0.45, 0.25 × 1.5)）
  const lacking = effectivePacingProbabilities(0.2, 0.25, [bubble(2), bubble(2), bubble(2), LONG(), LONG()]);
  near(lacking.short, 0);
  near(lacking.concise, 0.375);
  assert.ok(lacking.concise <= 0.375, "单档封顶 min(0.45, 0.25 × 1.5)");
  assert.ok(r.concise <= 0.375, "单档封顶 min(0.45, 0.25 × 1.5)");
});

test("单档上限 0.45 与总干预上限随基准和变化（基准和 0.7 → 上限 0.7）", () => {
  const longHistory = Array.from({ length: 8 }, LONG);
  const r = effectivePacingProbabilities(0.4, 0.3, longHistory);
  near(r.short, 0.35, "0.4 + 0.5 × 0.4 = 0.6 封顶 0.45，再随总上限等比缩放");
  near(r.concise, 0.35, "0.3 + 0.5 × 0.3 = 0.45，同样缩放");
  near(r.short + r.concise, 0.7, "总干预上限 = max(0.55, min(0.9, 0.7))，等比缩放");
});

test("1 拍防连推冷却：上一自由拍刚引导过 → 本拍 cooldown 且不消耗随机数；必中档不受冷却", () => {
  const p = { shortOpenerProbability: 0.3, conciseReplyProbability: 0.4 };
  let touched = false;
  const cooled = decide({ ...p, cooledDown: true, random: () => { touched = true; return 0; } });
  assert.equal(cooled.kind, "cooldown");
  assert.deepEqual(cooled.hints, []);
  assert.equal(cooled.eligible, true);
  assert.equal(touched, false, "冷却拍直接跳过抽签");
  near(cooled.effShort, 0.3, "冷却拍仍上报有效概率供观测");
  assert.equal(kindsOf({ ...p, cooledDown: false, random: fixed(0) }), "short_opener");
});

test("finalizeRoundText：节奏指令并入 round 块、位于 round_action_directive 之前、只出现一次", () => {
  const list = "以下为群聊新消息：\n> 消息起始\n[m:1] 张三(10001): 晚上吃啥\n> 消息结束";
  for (const hint of [SHORT, CONCISE]) {
    const out = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01", extraHints: [hint] });
    const roundOpen = out.indexOf('<system-reminder kind="round"');
    const roundClose = out.indexOf("</system-reminder>", roundOpen);
    const hintIdx = out.indexOf(hint);
    assert.ok(roundOpen > 0 && hintIdx > roundOpen && hintIdx < roundClose, `节奏指令必须在 round 块内：\n${out}`);
    assert.ok(hintIdx < out.indexOf(messages["round_action_directive"]!), "节奏指令排在 round_action_directive 之前");
    assert.equal(out.split(hint).length, 2, "只出现一次");
  }

  const none = finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01" });
  assert.equal(none.includes(SHORT) || none.includes(CONCISE), false, "未传 extraHints 不插行");
  assert.equal(finalizeRoundText(list, { messages, isGroup: true, persona: "爱莉希雅", nonce: "s01", extraHints: ["  "] }), none, "空白行不插");
});

test("接线守卫：submitRound 实时读两项热配与账本 recent、传 trigger.mentionsBot 与冷却标记，仅 short_opener 钉 shortOpener，并打观测日志", () => {
  const body = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function submitRound("), ROUNDS_SRC.indexOf("async function compactWithGuard("));
  assert.match(body, /fishConfig\(\)\.config\.shortOpenerProbability/, "起手概率必须实时取热配");
  assert.match(body, /fishConfig\(\)\.config\.conciseReplyProbability/, "中句概率必须实时取热配");
  assert.match(body, /ledgerOf\(convKey\)\.recent\.slice\(-PACING_HISTORY_WINDOW\)\.map\(\(entry\) => entry\.text\)/, "赤字纠偏喂最近真实出站气泡");
  assert.match(body, /pickFreeSpeakPacingHint\(isGroup, isSubagentResult, roundKind, trigger\.mentionsBot, /);
  assert.match(body, /lastGuidedFreePacing\.has\(convKey\), input\.shortOpenerRandom, fish\.prompts\.messages\)/, "冷却标记传入抽签");
  assert.match(body, /if \(pacing\.eligible && !isPacingGuided\(pacing\.kind\)\) lastGuidedFreePacing\.delete\(convKey\);/, "未引导的自由拍清冷却");
  assert.match(body, /if \(pacing\.eligible && isPacingGuided\(pacing\.kind\)\) lastGuidedFreePacing\.add\(convKey\);/, "刚引导过才进入冷却");
  assert.match(body, /extraHints: \[\.\.\.pacing\.hints, \.\.\.catchphrase\.hints\],/, "口癖指令与节奏指令正交合并");
  assert.match(body, /\.\.\.\(pacing\.kind === "short_opener" \? \{ shortOpener: true \} : \{\}\),/, "仅 short_opener 触发机械拆气泡");
  assert.match(body, /\[鱼缸\] pacing \$\{chatKey\} kind=\$\{pacing\.kind\} effShort=\$\{pacing\.effShort\.toFixed\(2\)\} effConcise=\$\{pacing\.effConcise\.toFixed\(2\)\} obsShort=\$\{pacing\.obsShort\.toFixed\(2\)\} obsConcise=\$\{pacing\.obsConcise\.toFixed\(2\)\} n=\$\{pacing\.historyCount\}/, "观测日志格式固定");
  assert.match(body, /n=\$\{pacing\.historyCount\} catchphrase=\$\{catchphrase\.suppressed \? "suppress" : "none"\} streak=\$\{catchphrase\.streak\} maxStreak=\$\{catchphrase\.maxStreak\}/, "观测日志行尾带口癖连发字段");
  assert.match(body, /const maxStreak = fishConfig\(\)\.config\.catchphraseMaxStreak;/, "口癖连发上限实时取热配");
  assert.match(body, /maxStreak, catchphrases: personaCatchphrasesOf\(fish\.prompts, activePersona\), recentTexts: ledgerOf\(convKey\)\.recent\.slice\(-Math\.max\(PACING_HISTORY_WINDOW, maxStreak\)\)\.map\(\(entry\) => entry\.text\), messages: fish\.prompts\.messages/, "口癖表取当前会话人格、出站窗口取 max(8, maxStreak)");
  assert.match(body, /mentionsBot: trigger\.mentionsBot, maxStreak,/, "@ 标记传入");
  assert.match(body, /const activePersona = personaOf\(mappingKeys\.get\(String\(conv\.id\)\) \?\? chatKey\);/);
  assert.match(body, /persona: activePersona,/, "同一人格用于 round 渲染与口癖表");
  assert.match(ROUNDS_SRC, /const lastGuidedFreePacing = new Set<string>\(\);/);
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
  for (const t of GEMINI) assert.equal(CATCH.includes(t), false, "文案里不得硬编码具体口癖");
  assert.equal(renderTemplate(CATCH, { tokens: "「喵」「～」" }), "口癖指令：本轮你若开口，严禁使用「喵」「～」等口癖或装饰尾音，必须用干净自然的普通口语和常规标点收尾。");
  assert.equal(/[()\[\]（）【】]/.test(CATCH), false, "文案不含圆括号 / 方括号");
});

test("hasCatchphraseToken / observeCatchphraseStreak：全角波浪与半角归一、大小写不敏感、只数尾部连续命中（忽略空白气泡）", () => {
  assert.equal(hasCatchphraseToken("好耶～", GEMINI), true);
  assert.equal(hasCatchphraseToken("好耶~", GEMINI), true, "半角波浪同算");
  assert.equal(hasCatchphraseToken("好的。", GEMINI), false);
  assert.equal(hasCatchphraseToken("好的", []), false);
  assert.equal(hasCatchphraseToken("LOL", ["lol"]), true);
  assert.equal(DEFAULT_CATCHPHRASE_MAX_STREAK, 3);
  assert.deepEqual(observeCatchphraseStreak([], GEMINI), { n: 0, streak: 0 });
  assert.deepEqual(observeCatchphraseStreak(["", "  ", "喵", "好~", "好的"], GEMINI), { n: 3, streak: 0 }, "末条未命中即 0，不再往前数");
  assert.deepEqual(observeCatchphraseStreak(["", "好的", "喵", "好~", "", "  "], GEMINI), { n: 3, streak: 2 }, "空白气泡跳过");
  assert.deepEqual(observeCatchphraseStreak([...Array.from({ length: 9 }, () => "喵~")], GEMINI), { n: 9, streak: 9 }, "不设 8 条出窗上限");
  assert.deepEqual(observeCatchphraseStreak(["好", "好~"], []), { n: 2, streak: 0 });
});

test("pickCatchphraseSuppressHint：连续 3 条触发并替换 {{tokens}}，连续 2 条 / 中断 / 关闭 / 范围外 / 无口癖表不触发", () => {
  const ineligible = { suppressed: false, eligible: false, hints: [], streak: 0, historyCount: 0, maxStreak: 3 };
  const over = hit({ recentTexts: ["好的", "喵~", "好耶～", "喵"] });
  const hint = CATCH.replace("{{tokens}}", "「喵」、「～」");
  assert.match(CATCH, /^口癖指令：本轮你若开口，严禁使用\{\{tokens\}\}等口癖或装饰尾音，必须用干净自然的普通口语和常规标点收尾。$/, "严厉禁止文案不变");
  assert.deepEqual(hit(), { ...ineligible, eligible: true }, "无历史不触发");
  assert.deepEqual(hit({ recentTexts: ["喵~", "好耶～"] }), { suppressed: false, eligible: true, hints: [], streak: 2, historyCount: 2, maxStreak: 3 }, "连续 2 条不触发");
  assert.equal(over.suppressed, true);
  assert.deepEqual(over.hints, [hint]);
  assert.deepEqual(over, { suppressed: true, eligible: true, hints: [hint], streak: 3, historyCount: 4, maxStreak: 3 });
  assert.equal(hit({ recentTexts: ["喵~", "好耶～", "喵", "好的", "喵~", "好耶～"] }).suppressed, false, "中间断一次归 0，尾部仅 2 条不触发");
  assert.equal(hit({ recentTexts: ["好的", "喵", "好耶~", "哼~"], maxStreak: 4 }).suppressed, false, "连续 3 条但上限 4 不触发");
  assert.equal(hit({ recentTexts: ["喵", "好耶~", "哼~"], maxStreak: 2 }).suppressed, true, "上限 2 时连续 3 条触发");
  assert.deepEqual(hit({ recentTexts: ["喵", "喵", "喵"], maxStreak: 0 }), { suppressed: false, eligible: true, hints: [], streak: 3, historyCount: 3, maxStreak: 0 }, "0 = 关闭");
  assert.equal(hit({ recentTexts: ["好"], mentionsBot: true }).suppressed, false, "@ 轮不触发");
  assert.equal(hit({ recentTexts: ["好"], isGroup: false }).eligible, false, "私聊不触发");
  assert.deepEqual(hit({ recentTexts: ["好"], isSubagentResult: true }), ineligible, "回注轮不触发");
  assert.deepEqual(hit({ recentTexts: ["好"], roundKind: "worker" }), ineligible, "worker 轮不触发");
  assert.deepEqual(hit({ recentTexts: ["好"], catchphrases: [] }), ineligible, "无口癖表人格零触发");
  assert.deepEqual(hit({ maxStreak: 0, catchphrases: [] }), { ...ineligible, maxStreak: 0 }, "无口癖表即使 maxStreak=0 也不触发");
  for (const kind of ["ambient", "injection"] as const) assert.equal(hit({ recentTexts: ["喵"], roundKind: kind }).eligible, true, `${kind} 属于自由拍`);
  assert.equal(`streak=${over.streak} maxStreak=${over.maxStreak}`, "streak=3 maxStreak=3", "submitRound 接线日志行尾字段");
  const inRound = finalizeRoundText("以下为群聊新消息：\n> 消息起始\n[m:1] 张三(10001): 晚上吃啥\n> 消息结束", { messages, isGroup: true, persona: "gemini", nonce: "s02", extraHints: [SHORT, ...over.hints] });
  const open = inRound.indexOf('<system-reminder kind="round"');
  assert.ok(open > 0 && inRound.indexOf(SHORT) > open && inRound.indexOf(hint) > inRound.indexOf(SHORT) && inRound.indexOf(hint) < inRound.indexOf("</system-reminder>", open), "节奏指令在前、口癖指令紧随其后，均在 round 块内");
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
