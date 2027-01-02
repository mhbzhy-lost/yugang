import assert from "node:assert/strict";
import test from "node:test";
import type { LedgerEntry } from "../src/egress/ledger.ts";
import type { ResolvedStylePacing } from "../src/fish-config-style-pacing.ts";
import {
  MIN_CASUAL_SAMPLES,
  MIN_CP_SAMPLES,
  MULTI_CLAUSE_STREAK_TRIGGER,
  computeEma,
  detectHotNgrams,
  evaluateStyleSignals,
  formatAdaptiveRouterStyleSignals,
  isSingleShortClause,
  isTinyBubble,
  stripUrls,
  watermarkGainOf,
  type StylePacingState,
} from "../src/app/free-speak-pacing.ts";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";

const { messages } = loadPrompts(PROMPT_ROOT);

const BASE_PACING: ResolvedStylePacing = {
  enabled: true,
  opportunistic: true,
  ngramDedup: true,
  watermarkTighten: true,
  damping: 1,
  shortOpener: 0.15,
  shortClauseTarget: 0.2,
  catchphraseMaxRate: 0.45,
  catchphraseMaxStreak: 3,
  cooldown: 2,
};

function makeEntries(texts: readonly string[], casual = true, startAt = 1000): LedgerEntry[] {
  return texts.map((text, i) => ({ text, at: startAt + i * 60_000, casual }));
}

test("stripUrls、isSingleShortClause 与 isTinyBubble：URL 不撑爆长度，双分句不被误判为单短句", () => {
  assert.equal(stripUrls("看这个 https://example.com/very/long/path?a=1&b=2"), "看这个");
  assert.equal(isTinyBubble("就这？"), true);
  assert.equal(isTinyBubble("看看 https://b23.tv/abcdefg"), true);
  assert.equal(isTinyBubble("人均十万我到手多少呀"), false);

  assert.equal(isSingleShortClause("人均十万我到手多少呀"), true, "10字单分句");
  assert.equal(isSingleShortClause("看这个 https://example.com/very/long/path"), true, "去 URL 后 3 字单分句");
  assert.equal(isSingleShortClause("哎呀，这可真是太好玩啦♪"), false, "带逗号两段有效分句");
  assert.equal(isSingleShortClause("前面还装企鹅呢，啪一下炸成一片枫叶"), false, "多分句偏长");
  assert.equal(isSingleShortClause("这是一条没有任何逗号但本身超过十六个字的长单句呀"), false, ">16 字单句不计单分句短泡");
});

test("computeEma：从首元素起算不零稀释，近期样本权重高于远期", () => {
  assert.equal(computeEma([], 0.25), 0);
  assert.equal(computeEma([1, 1, 1], 0.25), 1);
  const recentHigh = computeEma([0, 0, 0, 1, 1], 0.25);
  const oldHigh = computeEma([1, 1, 0, 0, 0], 0.25);
  assert.ok(recentHigh > oldHigh, "近期命中权重大于远期");
});

test("casual 分流：@ 必答长排障（casual=false）不污染篇幅 EMA，但照常计入口癖与 N-gram 污染", () => {
  const longAt = Array.from({ length: 6 }, (_, i) => `哎呀，第${i + 1}步先清理浏览器缓存再刷新页面试试看嘛♪`);
  const entries = makeEntries(longAt, false);
  const sig = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: BASE_PACING,
    catchphrases: ["♪", "～"],
    recentEntries: entries,
    totalEmitted: entries.length,
    casualEmitted: 0,
    promptTokens: 10_000,
  });
  assert.equal(sig.brevityKind, "none", "@ 必答长排障不得触发自由拍篇幅欠账");
  assert.equal(sig.cpSuppressed, true, "@ 必答里的口癖同样污染上下文，应触发去重");
  assert.equal(sig.hotNgrams.startToken, "哎呀");
});

test("口癖 EMA + 滞回：10 条里第 6 条干净但其余 9 条挂 ♪（streak<5）仍稳稳压制，冷却生效", () => {
  const msgs = [
    "这第一句带着音符啦♪",
    "这第二句带着音符啦♪",
    "这第三句带着音符啦♪",
    "这第四句带着音符啦♪",
    "这第五句带着音符啦♪",
    "第六句刚好没带任何符号",
    "这第七句又带音符啦♪",
    "这第八句又带音符啦♪",
    "这第九句又带音符啦♪",
    "这第十句又带音符啦♪",
  ];
  const entries = makeEntries(msgs, true);
  // 设 maxStreak=6 让旧 streak 无法触发，仅靠 cpEma 捕获
  const sig = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: { ...BASE_PACING, catchphraseMaxStreak: 6, catchphraseMaxRate: 0.45 },
    catchphrases: ["♪"],
    recentEntries: entries,
    totalEmitted: 10,
    casualEmitted: 10,
    promptTokens: 10_000,
  });
  assert.ok(sig.cpEma > 0.7);
  assert.equal(sig.cpSuppressed, true, "插花 1 条干净句不能让 EMA 归零漏压");
  assert.equal(sig.nextCpArmed, true);

  // 刚结算游标在 9（仅新发 1 条 < cooldown 2）时不重复轰炸
  const cooled = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: { ...BASE_PACING, catchphraseMaxStreak: 6, catchphraseMaxRate: 0.45, cooldown: 2 },
    catchphrases: ["♪"],
    recentEntries: entries,
    totalEmitted: 10,
    casualEmitted: 10,
    promptTokens: 10_000,
    state: { catchphrase: 9, cpArmed: true },
  });
  assert.equal(cooled.cpSuppressed, false, "冷却期内不连炸");
});

test("口癖 EMA 冷启动防误杀：首拍仅 1 次口癖不得触发浓度压制，连发仍由 streakHit 拦截", () => {
  assert.equal(MIN_CP_SAMPLES, 5);
  const geminiPacing: ResolvedStylePacing = {
    ...BASE_PACING,
    catchphraseMaxRate: 0.35,
    catchphraseMaxStreak: 2,
  };

  // 重启/换页后首拍 2 条仅第 1 条带「喵」：cpEma=0.72，但样本数不足且仅命中 1 次，严禁误杀
  const coldTwo = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: geminiPacing,
    catchphrases: ["喵"],
    recentEntries: makeEntries(["名分没有，先把五小时额度续上再说喵", "那猫娘嘴真甜，回头让她替我上夜班"]),
    totalEmitted: 2,
    casualEmitted: 2,
    promptTokens: 8_800,
  });
  assert.ok(coldTwo.cpEma > 0.7);
  assert.equal(coldTwo.cpSuppressed, false, "首拍仅 1 次口癖不得因冷启动 EMA 飙高而误压");
  assert.equal(coldTwo.nextCpArmed, false);

  // 即使满 5 条样本，整个窗口仅出现 1 次口癖也不应触发浓度超标
  const fiveOneHit = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: geminiPacing,
    catchphrases: ["喵"],
    recentEntries: makeEntries(["先续上额度喵", "第二条正常说", "第三条正常说", "第四条正常说", "第五条正常说"]),
    totalEmitted: 5,
    casualEmitted: 5,
    promptTokens: 10_000,
  });
  assert.equal(fiveOneHit.cpSuppressed, false, "窗口内仅 1 次口癖不应触发浓度压制");

  // 连续 2 条都带「喵」时（哪怕总条数 < MIN_CP_SAMPLES），仍由 streakHit 立即拦截
  const coldStreak = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: geminiPacing,
    catchphrases: ["喵"],
    recentEntries: makeEntries(["先续上额度喵", "回头替我上夜班喵"]),
    totalEmitted: 2,
    casualEmitted: 2,
    promptTokens: 8_800,
  });
  assert.equal(coldStreak.cpStreak, 2);
  assert.equal(coldStreak.cpSuppressed, true, "连发达到 maxStreak 须照常拦截");

  // 满 5 条且命中 >=2 次、EMA 超阈值时正常触发
  const fiveTwoHits = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: geminiPacing,
    catchphrases: ["喵"],
    recentEntries: makeEntries(["第一条正常说", "第二条正常说", "第三条带尾音喵", "第四条正常说", "第五条又带尾音喵"]),
    totalEmitted: 5,
    casualEmitted: 5,
    promptTokens: 10_000,
  });
  assert.equal(fiveTwoHits.cpSuppressed, true, "满窗口且命中多次超阈值应触发压制");
});

test("detectHotNgrams：防误杀正常句首与裸问号疑问句，去 URL 与 ~ 归一，旧窗已听话不重复惩罚", () => {
  // 正常句首无停顿标点 + 裸问号普通疑问句：0 误杀
  const benign = [
    "今晚吃什么？",
    "这是为什么？",
    "今天天气真不错",
    "今天早饭吃完了",
    "今天下午去开会",
    "方案已经改完了",
    "测试全部通过了",
  ];
  assert.deepEqual(detectHotNgrams(benign), { windowCount: benign.length });

  // URL ?a=1 不污染句尾；~ 与 ～ 归一；相邻 2 条「哎呀，」和 3 次「的～」命中
  const dirty = [
    "看链接 https://example.com/?a=1",
    "不过，这事挺有意思的~",
    "确实，我也觉得挺好的～",
    "哎呀，这居然是真的～",
    "哎呀，连我都吓一跳",
  ];
  const hot = detectHotNgrams(dirty);
  assert.equal(hot.startToken, "哎呀");
  assert.equal(hot.endToken, "的～");

  // 游标后已听话（minNewIndex 指向新发出的干净两条）：不再重复处罚旧窗里的 3 次「不过，」
  const obeyed = [
    "不过，第一句",
    "不过，第二句",
    "不过，第三句",
    "确实挺好的",
    "直接换个写法聊聊",
  ];
  const afterObey = detectHotNgrams(obeyed, { windowSize: 8, minNewIndex: 3 });
  assert.equal(afterObey.startToken, undefined, "旧窗历史已警告且后续已听话，不得反复惩罚");
});

test("watermarkGainOf 与高水位多模态分流：换页清零 0 属低水位，低水位宽松、高水位收紧且尊重 lastVoiceAt / lastReactAt / lastMemeAt", () => {
  assert.deepEqual(watermarkGainOf(0, true), { band: "low", gain: 0.85 }, "换页清零 0 必须按新页低水位处理");
  assert.deepEqual(watermarkGainOf(undefined, true), { band: "mid", gain: 1 });
  assert.deepEqual(watermarkGainOf(-1, true), { band: "mid", gain: 1 });
  assert.deepEqual(watermarkGainOf(5_000, true), { band: "low", gain: 0.85 });
  assert.deepEqual(watermarkGainOf(11_000, true), { band: "mid", gain: 1 });
  assert.deepEqual(watermarkGainOf(18_000, true), { band: "high", gain: 1.15 });
  assert.deepEqual(watermarkGainOf(20_000, false), { band: "mid", gain: 1 });

  // 6 条 >20 字多分句纯文字（t=1000..301000）
  const sixLong = Array.from(
    { length: 6 },
    (_, i) => `前面先说一句铺垫，后面再补一句第${i + 1}拍的长评论内容呀`,
  );
  const entries = makeEntries(sixLong, true, 100_000);
  const now = entries[entries.length - 1]!.at + 60_000;

  // 高水位且没有任何近期多模态出口 -> modalityHint = true
  const highNoMedia = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: { ...BASE_PACING, shortOpener: 0 },
    catchphrases: [],
    recentEntries: entries,
    totalEmitted: 6,
    casualEmitted: 6,
    promptTokens: 18_000,
    memeCooldownMs: 60_000,
    now,
  });
  assert.equal(highNoMedia.watermarkBand, "high");
  assert.equal(highNoMedia.brevityKind, "single_clause_deficit");
  assert.equal(highNoMedia.modalityHint, true);

  // 若近期刚发过语音（lastVoiceAt 晚于这 6 条最早一条），不得催多模态分流
  const highWithVoice = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: { ...BASE_PACING, shortOpener: 0 },
    catchphrases: [],
    recentEntries: entries,
    totalEmitted: 6,
    casualEmitted: 6,
    promptTokens: 18_000,
    lastVoiceAt: entries[2]!.at,
    memeCooldownMs: 60_000,
    now,
  });
  assert.equal(highWithVoice.modalityHint, false, "刚发过语音不催表情包/贴表情");
});

test("formatAdaptiveRouterStyleSignals：最多 2 行，startToken/endToken 均与已压制口癖去重，区分择机与必落前缀", () => {
  const state: StylePacingState = {};
  const entries = makeEntries(
    [
      "哼，前面铺垫一句，后面再补一句挺长的废话呢♪",
      "哼，前面又铺垫一句，后面再补一句挺长的废话呢♪",
      "哼，前面继续铺垫，后面再补一句挺长的废话呢♪",
      "哼，前面还是铺垫，后面再补一句挺长的废话呢♪",
      "哼，前面依旧铺垫，后面再补一句挺长的废话呢♪",
      "哼，前面照旧铺垫，后面再补一句挺长的废话呢♪",
    ],
    true,
    100_000,
  );
  const sig = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: { ...BASE_PACING, shortOpener: 0 },
    catchphrases: ["哼", "♪"],
    recentEntries: entries,
    totalEmitted: 6,
    casualEmitted: 6,
    promptTokens: 18_000,
    now: 900_000,
    state,
  });
  const optLines = formatAdaptiveRouterStyleSignals({
    signals: sig,
    opportunistic: true,
    catchphrases: ["哼", "♪"],
    messages,
  });
  assert.equal(optLines.length, 2);
  assert.ok(optLines[0]!.startsWith("[发言层近况/篇幅·择机]"));
  assert.ok(optLines[1]!.startsWith("[发言层近况/去重]"));
  // 「哼」与「呢♪」均已被 catchphrases 覆盖，不重复出现「「哼」开头」或「「呢♪」尾音」
  assert.ok(!optLines[1]!.includes("开头"), `已压制口癖「哼」不应再重复标起手词：${optLines[1]}`);
  assert.ok(!optLines[1]!.includes("「呢♪」"), `已压制口癖「♪」不应再重复标「呢♪」：${optLines[1]}`);

  const forceLines = formatAdaptiveRouterStyleSignals({
    signals: { ...sig, modalityHint: false },
    opportunistic: false,
    catchphrases: ["♪"],
    messages,
  });
  assert.ok(forceLines[0]!.startsWith("[发言层近况/篇幅·必落]"));
});

test("统一篇幅通道：连续 2 拍两段式即武装（1 拍不触发），needsTiny 标注与 extra 拼接", () => {
  assert.equal(MIN_CASUAL_SAMPLES, 2);
  assert.equal(MULTI_CLAUSE_STREAK_TRIGGER, 2);
  // 前置 6 条单分句短泡（非极短）垫高 shortClauseEma，确保 3/4 连复句走快通道边界而非 shortClauseEma < effShortEnter 短路
  const shortPad = Array.from({ length: 6 }, () => "这个看起来挺不错的呀");
  const twoClause = [
    "确实挺离谱的，回头我再仔细看看情况吧",
    "我也觉得离谱，回头再慢慢看后续吧",
    "这事确实有点意思，晚点再接着看吧",
    "听起来不太对劲，还是先观望一下吧",
  ];
  const mk = (texts: readonly string[], pacing: ResolvedStylePacing = BASE_PACING) => {
    const entries = makeEntries(texts);
    return evaluateStyleSignals({
      isGroup: true,
      isSubagentResult: false,
      roundKind: "answer",
      mentionsBot: false,
      pacing,
      catchphrases: [],
      recentEntries: entries,
      totalEmitted: entries.length,
      casualEmitted: entries.length,
      promptTokens: 11_000,
    });
  };

  // 单样本仍处盲区（未达 MIN_CASUAL_SAMPLES）
  const one = mk([twoClause[0]!]);
  assert.equal(one.multiClauseStreak, 1);
  assert.equal(one.brevityKind, "none");
  assert.equal(one.needsTiny, false);

  // 垫高 EMA 后仅 1 拍两段式不触发（关闭 shortOpener 以隔离单分句通道边界）
  const oneAfterPad = mk([...shortPad, twoClause[0]!], { ...BASE_PACING, shortOpener: 0 });
  assert.equal(oneAfterPad.multiClauseStreak, 1);
  assert.ok(oneAfterPad.shortClauseEma >= BASE_PACING.shortClauseTarget);
  assert.equal(oneAfterPad.brevityKind, "none");

  // 开启 shortOpener 时，连续非极短单分句亦会经极短缺口快通道武装
  const tinyDeficit = mk([...shortPad, twoClause[0]!]);
  assert.equal(tinyDeficit.needsTiny, true);
  assert.equal(tinyDeficit.brevityKind, "single_clause_deficit");

  // 垫高 EMA 后连续 2 拍两段式经快通道武装
  const four = mk([...shortPad, ...twoClause.slice(0, 2)]);
  assert.equal(four.multiClauseStreak, 2);
  assert.ok(four.shortClauseEma >= BASE_PACING.shortClauseTarget);
  assert.equal(four.tinyEma, 0);
  assert.equal(four.needsTiny, true);
  assert.equal(four.brevityKind, "single_clause_deficit");

  // shortOpener = 0 一票否决 needsTiny
  const veto = mk([...shortPad, ...twoClause], { ...BASE_PACING, shortOpener: 0 });
  assert.equal(veto.needsTiny, false);

  // 槽位 A 拼接：择机档 + 极短缺口语
  const opt = formatAdaptiveRouterStyleSignals({ signals: four, opportunistic: true, catchphrases: [], messages });
  assert.ok(opt[0]!.startsWith("[发言层近况/篇幅·择机]"));
  assert.ok(opt[0]!.includes(messages["router_style_extra_tiny"]!), "needsTiny 须追加极短档");
  assert.ok(!opt[0]!.includes(messages["router_style_extra_modality"]!), "非高水位不加多模态档");

  // 必落档不追加多模态档
  const force = formatAdaptiveRouterStyleSignals({
    signals: { ...four, modalityHint: true },
    opportunistic: false,
    catchphrases: [],
    messages,
  });
  assert.ok(force[0]!.startsWith("[发言层近况/篇幅·必落]"));
  assert.ok(!force[0]!.includes(messages["router_style_extra_modality"]!), "必落档不追加多模态档");

  // 择机档 + 高水位多模态分流：极短与多模态两档同时给出
  const both = formatAdaptiveRouterStyleSignals({
    signals: { ...four, modalityHint: true },
    opportunistic: true,
    catchphrases: [],
    messages,
  });
  assert.ok(both[0]!.includes(messages["router_style_extra_modality"]!));
  for (const key of ["router_style_signal_tiny_opt", "router_style_signal_tiny_force", "router_style_signal_clause_modality_opt"]) {
    assert.equal(messages[key], undefined, `${key} 应已下线`);
  }
});
