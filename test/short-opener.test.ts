/**
 * 群聊自适应风格软纠偏编排、闭环按维结算、接线守卫与 say_words 机械拆气泡测试：
 *  - 保留 droughtThresholdOf / effectiveDrought / hasCatchphraseToken / observeCatchphraseStreak 基础原语断言；
 *  - 验证 planRouterPacingForChat 正交合成模型与人格参数及 stylePacing.enabled=false 跳过；
 *  - 验证 settleRoundPacing 精准按 applied 落袋子维度结算（不饿死 tiny_deficit、暂缓拍零推进、换页复位滞回态）；
 *  - 验证 rounds.ts 硬/软解耦接线（强模型走软纠偏不触发硬拆气泡、弱模型仅在落袋 brevity 时挂 shortOpener、轮末落账后结算、flushBurst/reset 清理）；
 *  - 保留人格 frontmatter 解析、splitShortOpenerBubble 与 say_words 机械拆气泡守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  DEFAULT_CATCHPHRASE_MAX_STREAK,
  droughtThresholdOf,
  effectiveDrought,
  evaluateStyleSignals,
  hasCatchphraseToken,
  observeCatchphraseStreak,
  type StylePacingState,
} from "../src/app/free-speak-pacing.ts";
import { summarizePacingLog } from "../scripts/itbed/chatlog-replay.ts";
import {
  planRouterPacingForChat,
  resetHysteresisOnCompact,
  settleRoundPacing,
} from "../src/app/router-pacing.ts";
import { DEFAULT_STYLE_PACING } from "../src/fish-config-style-pacing.ts";
import { ledgerOf, ledgerSentCount, recordSent } from "../src/egress/ledger.ts";
import { finalizeRoundText } from "../src/qq/round-input.ts";
import { loadPrompts, parseCatchphrases, parsePersonaBook, personaCatchphrasesOf, personaPacingOf } from "../src/prompt/index.ts";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool, splitShortOpenerBubble } from "../src/tools/say_words/tool.ts";
import type { OutboundPayload } from "../src/tools/say-shared.ts";

const prompts = loadPrompts(PROMPT_ROOT);
const messages = prompts.messages;
const GEMINI = ["喵", "～"];
const ROOT = new URL("..", import.meta.url);
const ROUND_INPUT_SRC = readFileSync(new URL("src/qq/round-input.ts", ROOT), "utf8");
const ROUNDS_SRC = readFileSync(new URL("src/app/rounds.ts", ROOT), "utf8");
const ROUTER_PACING_SRC = readFileSync(new URL("src/app/router-pacing.ts", ROOT), "utf8");

const LONG_CLAUSE = () => "前面先铺垫一句，后面再补一句凑够三十个字的长回复呀";

test("droughtThresholdOf：统一干涸阈值（0.1→9 / 0.2→4 / 0.25→3 / 0.5→1 / 1→0；<=0 关闭）", () => {
  assert.equal(droughtThresholdOf(0.1), 9);
  assert.equal(droughtThresholdOf(0.2), 4);
  assert.equal(droughtThresholdOf(0.25), 3);
  assert.equal(droughtThresholdOf(0.5), 1);
  assert.equal(droughtThresholdOf(1), 0);
  assert.equal(droughtThresholdOf(1.5), 0);
  assert.equal(droughtThresholdOf(0), undefined);
  assert.equal(droughtThresholdOf(-0.2), undefined);
  assert.equal(droughtThresholdOf(Number.NaN), undefined);
});

test("effectiveDrought：从未触发取原始干涸；触发后被新出站条数封顶，不出现负数", () => {
  assert.equal(effectiveDrought(9, 20, undefined), 9);
  assert.equal(effectiveDrought(9, 20, 20), 0);
  assert.equal(effectiveDrought(9, 23, 20), 3);
  assert.equal(effectiveDrought(2, 23, 20), 2);
  assert.equal(effectiveDrought(5, 18, 20), 0);
});

test("hasCatchphraseToken / observeCatchphraseStreak：全角波浪归一、大小写不敏感、只数尾部连续命中", () => {
  assert.equal(DEFAULT_CATCHPHRASE_MAX_STREAK, 5);
  assert.equal(hasCatchphraseToken("好耶～", GEMINI), true);
  assert.equal(hasCatchphraseToken("好耶~", GEMINI), true);
  assert.equal(hasCatchphraseToken("好的。", GEMINI), false);
  assert.equal(hasCatchphraseToken("LOL", ["lol"]), true);
  assert.deepEqual(observeCatchphraseStreak(["", "好的", "喵", "好~", "", "  "], GEMINI), { n: 3, streak: 2 });
});

test("账本 sentCount：recordSent 逐条累计非空文本，超过 200 条截断上限后计数精准", () => {
  const conv = "c-ledger-sent-count-v2";
  const l = ledgerOf(conv);
  recordSent(conv, ["  ", "", "好"], 1);
  assert.equal(l.sentCount, 1);
  for (let i = 0; i < 260; i += 1) recordSent(conv, [LONG_CLAUSE()], 2);
  assert.equal(l.recent.length, 200);
  assert.equal(ledgerSentCount(l), 261);
});

test("planRouterPacingForChat 与 settleRoundPacing：暂缓零结算、按 applied 精准子维结算（不饿死 tiny_deficit）、换页复位滞回态", async () => {
  const convId = "c-adaptive-settle";
  const l = ledgerOf(convId);
  l.recent.length = 0;
  l.sentCount = 0;
  l.casualSentCount = 0;
  l.lastPromptTokens = 11_000;
  for (let i = 0; i < 5; i += 1) {
    recordSent(convId, [`哎呀，第${i + 1}拍先说一句，后面再补一句凑够长回复喵`], 1000 + i * 1000, undefined, undefined, true);
  }

  const states = new Map<string, StylePacingState>();
  const baseConfig = {
    stylePacing: { ...DEFAULT_STYLE_PACING, cooldown: 2 },
    shortOpenerProbability: 0.15, // 阈值 6 -> 第 5 拍尚未达 tiny_deficit，仅 single_clause_deficit 武装
    conciseReplyProbability: 0.25,
    catchphraseMaxStreak: 3,
    memeCooldownMinutes: 8,
  };

  // enabled=false 时直接返回 undefined
  const disabled = await planRouterPacingForChat("qq:group:1", {
    conversationFor: async () => ({ id: convId }),
    personaOf: () => "gemini",
    catchphrasesOf: () => GEMINI,
    pacingOf: () => ({}),
    activeModelOf: () => ({ providerId: "google-vertex", modelId: "gemini-helium" }),
    ledgerOf,
    stateOf: (k) => states.get(k),
    config: {
      ...baseConfig,
      stylePacing: { ...baseConfig.stylePacing, byModel: { "google-vertex/gemini-helium": { enabled: false } } },
    },
    messages,
  });
  assert.equal(disabled, undefined, "byModel.enabled=false 彻底跳过软纠偏");

  const plan = (await planRouterPacingForChat("qq:group:1", {
    conversationFor: async () => ({ id: convId }),
    personaOf: () => "gemini",
    catchphrasesOf: () => GEMINI,
    pacingOf: () => ({}),
    activeModelOf: () => ({ providerId: "google-vertex", modelId: "gemini-helium" }),
    ledgerOf,
    stateOf: (k) => states.get(k),
    config: baseConfig,
    messages,
  }))!;
  assert.ok(plan);
  assert.equal(plan.signals.brevityKind, "single_clause_deficit");
  assert.equal(plan.signals.cpSuppressed, true);
  assert.equal(plan.styleLines.length, 2);

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (line: string) => { logs.push(line); };
  try {
    // 1. Router 暂缓（无 directive）：滞回态落盘，但零冷却游标推进
    settleRoundPacing({
      chatKey: "qq:group:1",
      convKey: convId,
      plan,
      directive: undefined,
      applied: undefined,
      states,
      totalEmitted: 6,
      casualEmitted: 6,
      hardGuard: false,
    });
    assert.deepEqual(states.get(convId), { singleClauseArmed: true, cpArmed: true }, "暂缓拍零游标推进");
    assert.match(logs[0]!, /\[鱼缸\] pacing qq:group:1 kind=single_clause_deficit band=mid .* applied=none /);
    assert.match(logs[0]!, /^(?:\[\d{2}:\d{2}:\d{2}\]\s+)?\[鱼缸\] pacing \S+ kind=(\S+) (?:shortDrought|effShort|band)=/, "兼容 chatlog-replay PACING_LOG_RE");

    // 2. Router 只落袋 dedup（正经话题暂缓 brevity）：只推 catchphrase / ngram，不动 singleClause / short
    settleRoundPacing({
      chatKey: "qq:group:1",
      convKey: convId,
      plan,
      directive: "建议换个开头，别用哎呀和喵",
      applied: ["dedup"],
      states,
      totalEmitted: 6,
      casualEmitted: 6,
      hardGuard: false,
    });
    assert.equal(states.get(convId)?.catchphrase, 6);
    assert.equal(states.get(convId)?.ngram, 6);
    assert.equal(states.get(convId)?.ngramFreshFrom, 5, "鲜度基线钉在轮前 totalEmitted，使当轮违抗气泡仍落入鲜度窗");
    assert.equal(states.get(convId)?.singleClause, undefined, "未落袋 brevity 不推 singleClause");
    assert.equal(states.get(convId)?.short, undefined, "未触发 tiny_deficit 绝不推 short");

    // 2b. cooldown=0 且当轮违抗再发一条「哎呀，…」：解耦 ngramFreshFrom 后紧邻下一拍仍能抓到（F-70a465ae34e5）
    recordSent(convId, ["哎呀，当轮还是违抗继续用了哎呀开头"], 7000, undefined, undefined, true);
    const nextAfterDisobey = evaluateStyleSignals({
      isGroup: true,
      isSubagentResult: false,
      roundKind: "answer",
      mentionsBot: false,
      pacing: { ...plan.resolved, cooldown: 0 },
      catchphrases: GEMINI,
      recentEntries: ledgerOf(convId).recent,
      totalEmitted: ledgerSentCount(ledgerOf(convId)),
      casualEmitted: ledgerSentCount(ledgerOf(convId)),
      promptTokens: 11_000,
      state: states.get(convId),
    });
    assert.equal(nextAfterDisobey.hotNgrams.startToken, "哎呀", "cooldown=0 时当轮违抗气泡不得被排除在鲜度窗外");

    // 3. Router 落袋 brevity（本拍是 single_clause_deficit，未触发 tiny_deficit）：只推 singleClause，绝不饿死 short！
    settleRoundPacing({
      chatKey: "qq:group:1",
      convKey: convId,
      plan,
      directive: "这拍单个短分句接梗即可",
      applied: ["brevity"],
      states,
      totalEmitted: 7,
      casualEmitted: 7,
      hardGuard: false,
    });
    assert.equal(states.get(convId)?.singleClause, 7);
    assert.equal(states.get(convId)?.short, undefined, "single_clause_deficit 落袋绝不可顺带清零未触发的 short 游标");

    // 4. 换页复位滞回态：保留游标不动，清除 singleClauseArmed / cpArmed
    resetHysteresisOnCompact(states, convId);
    assert.equal(states.get(convId)?.singleClauseArmed, false);
    assert.equal(states.get(convId)?.cpArmed, false);
    assert.equal(states.get(convId)?.singleClause, 7, "保留单调冷却游标");
    assert.equal(states.get(convId)?.catchphrase, 6, "保留单调冷却游标");
  } finally {
    console.log = origLog;
  }
});

test("接线守卫：硬/软解耦、统一 Router systemPrompt、轮末落账后结算与清理", () => {
  const submitBody = ROUNDS_SRC.slice(ROUNDS_SRC.indexOf("async function submitRound("), ROUNDS_SRC.indexOf("async function compactWithGuard("));
  assert.doesNotMatch(submitBody, /planRoundPacing\(/, "直注路径已彻底删除");
  assert.doesNotMatch(submitBody, /extraHints/, "无直注口");
  assert.match(submitBody, /const routerPlan = input\.mustAnswer !== true \? pendingRouterPacing\.get\(chatKey\) : undefined;/);
  assert.match(submitBody, /const hardStyleGuardOn = deps\.isStyleGuardModelOf\?\.\(chatKey\) === true;/);
  assert.match(submitBody, /hardStyleGuardOn &&[\s\S]{0,160}?tiny_deficit[\s\S]{0,160}?input\.routerApplied\.includes\("brevity"\)/, "仅命中 styleGuardModels 且落袋 brevity 时才挂机械 shortOpener");
  assert.ok(submitBody.indexOf("await drainLoop();") < submitBody.indexOf("settleRoundPacing("), "游标结算必须在 drainLoop 落账之后执行，防当轮多气泡自耗冷却");
  assert.match(submitBody, /if \(hadEgress\) \{[\s\S]{0,120}?settleRoundPacing\(/, "零出站静默拍不得推进冷却游标（F-d91127ec4217）");

  // summarizePacingLog 严格按 applied= 字段区分暂缓拍与真实干预（F-a3e034a522f4）
  const replayStats = summarizePacingLog([
    "[12:00:01] [鱼缸] pacing qq:group:1 kind=single_clause_deficit band=mid shortEma=0.00 cpEma=0.80 catchphrase=suppress streak=4 ngram=s:哎呀 applied=none opt=1 hardGuard=0",
    "[12:00:02] [鱼缸] pacing qq:group:1 kind=single_clause_deficit band=mid shortEma=0.00 cpEma=0.80 catchphrase=suppress streak=4 ngram=s:哎呀 applied=dedup opt=1 hardGuard=0",
    "[12:00:03] [鱼缸] pacing qq:group:1 kind=tiny_deficit band=mid shortEma=0.00 cpEma=0.20 catchphrase=none streak=0 ngram=none applied=brevity opt=1 hardGuard=0",
    "[12:00:04] [鱼缸] pacing qq:group:1 kind=concise_reply shortDrought=3 conciseDrought=3 shortThreshold=4 conciseThreshold=3 n=5 catchphrase=suppress streak=5 maxStreak=5",
  ].join("\n"));
  assert.deepEqual(replayStats, {
    freeBeats: 4,
    shortOpener: 1,
    conciseReply: 1, // 仅第 4 条旧日志计入；前两条 applied=none / dedup 不虚增
    cooldown: 0,
    splits: 0,
    catchphraseSuppress: 2, // 第 2 条 applied=dedup + 第 4 条旧日志；第 1 条 applied=none 不计
  });

  assert.match(ROUNDS_SRC, /const activeMain = effectiveMainForChat\(input\.chatKey\);/, "活跃模型解析与 isStyleGuardForChat 同源");
  assert.match(ROUNDS_SRC, /const softPacingOn = resolveStylePacing\(cfg, activeMain\)\.enabled;/, "软纠偏门控独立于 styleGuardModels");
  assert.match(ROUNDS_SRC, /systemPrompt: routerPrompts\.groupRouter,/, "所有群共用统一 Router systemPrompt 吃满跨群前缀缓存");
  assert.doesNotMatch(ROUNDS_SRC, /groupRouterStyleGuard/, "已移除旧 style-guard.md 动态拼接");
  assert.match(ROUNDS_SRC, /return softPacingOn \? decision : stripRouterStyleDirective\(decision\);/);
  assert.match(ROUNDS_SRC, /resetHysteresisOnCompact\(pacingStates, String\(conv\.id\)\)/, "换页成功同步复位滞回态");
  assert.match(ROUTER_PACING_SRC, /\[鱼缸\] pacing \$\{input\.chatKey\} kind=\$\{signals\.brevityKind\} band=\$\{signals\.watermarkBand\}/);
});

test("单一 Router 链路：finalizeRoundText 已无 extraHints 直注口，routerDirective 独立成行并入 round 块", () => {
  assert.doesNotMatch(ROUND_INPUT_SRC, /extraHints/, "round-input.ts 已删除 extraHints 直注口");
  const out = finalizeRoundText("普通聊两句", {
    messages,
    isGroup: true,
    isSubagentResult: false,
    persona: "爱莉希雅",
    routerReplyHint: "回应阿蓝",
    routerDirective: "建议这拍单分句简短接梗",
  });
  assert.ok(out.includes("消息关联与前情参考：回应阿蓝"));
  assert.ok(out.includes("表达建议：建议这拍单分句简短接梗"));
});

test("人格 frontmatter catchphrases 与节奏覆写：合法解析、缺省省略、非法抛错", () => {
  assert.deepEqual(parseCatchphrases("喵, ～、/喵"), ["喵", "～"]);
  assert.deepEqual(parsePersonaBook("---\nshortOpener: 0.05\nconciseReply: 0.25\nshortClauseTarget: 0.2\ncatchphraseMaxRate: 0.4\ncatchphraseMaxStreak: 7\n---\n# 正文"), {
    body: "# 正文",
    shortOpener: 0.05,
    conciseReply: 0.25,
    shortClauseTarget: 0.2,
    catchphraseMaxRate: 0.4,
    catchphraseMaxStreak: 7,
  });
  for (const bad of ["shortOpener: 1.5", "shortOpener: -0.1", "conciseReply: 2", "shortClauseTarget: 1.2", "catchphraseMaxRate: -0.1", "catchphraseMaxStreak: 11", "catchphraseMaxStreak: 2.5"]) {
    assert.throws(() => parsePersonaBook(`---\n${bad}\n---\n# 正文`), /frontmatter/);
  }
  assert.deepEqual(personaCatchphrasesOf(prompts, "gemini"), ["喵", "～"]);
  assert.deepEqual(personaPacingOf(prompts, "爱莉希雅"), { shortOpener: 0.15, catchphraseMaxStreak: 3, catchphraseMaxRate: 0.45 });
  assert.deepEqual(personaPacingOf(prompts, "gemini"), { catchphraseMaxStreak: 2, catchphraseMaxRate: 0.35 });
  for (const none of ["昔涟", "鲸鱼娘", "凯尔希", "claude", "grok", "qwen", "长征机", "默认", "不存在"]) {
    assert.deepEqual(personaPacingOf(prompts, none), {}, none);
  }
});

test("splitShortOpenerBubble 与 say_words：shortOpener 机械拆气泡仅对命中 styleGuardModels 生效", async () => {
  assert.deepEqual(splitShortOpenerBubble("好家伙，向日葵一交出去"), ["好家伙", "向日葵一交出去"]);
  assert.deepEqual(splitShortOpenerBubble("诶？绕一大圈居然轮到我"), ["诶？", "绕一大圈居然轮到我"]);
  assert.equal(splitShortOpenerBubble("好"), undefined);
  assert.equal(splitShortOpenerBubble("https://example.com/a,b"), undefined);

  const manifests = loadToolManifests(join(REPO_ROOT, "src/tools"), { memeTags: [] });
  mergeToolMessages(manifests, prompts.messages);
  const manifest = manifests.get("say_words")!;
  const mediaRoot = join(REPO_ROOT, "var", "sandbox", "test-media");

  const runSay = async (convId: string, guard: boolean, shortOpener: boolean, text: string) => {
    const queued: OutboundPayload[] = [];
    const tool = createSayWordsTool(manifest, {
      prompts,
      limits: { ...DEFAULT_LIMITS, mediaRoot },
      mediaRoot,
      now: () => 1_766_000_000_000,
      chatKeyOf: () => "qq:group:10001",
      membersOf: async () => [{ userId: "123456", nickname: "阿蓝" }],
      isStyleGuardModelOf: () => guard,
      triggerOf: () => ({ messageId: "500", mentionsBot: false, userId: "123456", kind: "ambient", shortOpener }),
    })!;
    const api = {
      conversationId: convId,
      callId: "c1",
      snapshot: async () => ({ run: { inputs: ["r1"] } }),
      commit: async (fn: (tx: unknown) => Promise<void>) => {
        await fn({ doc: async () => ({ queue: queued }), appendEntry: async () => {} });
      },
    };
    await tool.execute({ replies: [{ messages: [text] }] } as never, api as never, BACKGROUND_CONTEXT);
    return queued.map((p) => p.items);
  };

  assert.deepEqual(await runSay("so-weak-on", true, true, "好家伙，真离谱呀"), [["好家伙"], ["真离谱呀"]], "弱模型命中 shortOpener 机械拆泡");
  assert.deepEqual(await runSay("so-strong-off", false, true, "好家伙，真离谱呀"), [["好家伙，真离谱呀"]], "强模型未命中 styleGuardModels 绝不机械拆泡");
});
