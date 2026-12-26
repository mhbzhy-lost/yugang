import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LATEST_BURST_SPAN_MS,
  MASTER_VOICE_HINT_PROBABILITY,
  MEME_DRY_MIN_TEXTS,
  STYLE_HINT_WINDOW_MS,
  WATCHED_VOICE_HINT_PROBABILITY,
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
  wrapSystemReminder,
  appendHostTailLine,
  buildExpressionHintLines,
  computeEffectiveStreakLimit,
  detectRhythmHints,
  detectStyleHint,
  extractAiCliche,
  extractCloserToken,
  extractOpenerToken,
  hitSignatureTokens,
  latestBeatKeyOf,
  renderMasterVoiceHint,
  renderMemeDryHint,
  renderPrivateMasterVoiceHint,
  renderRhythmHints,
  renderStreakBrakeHint,
  renderStyleHint,
  renderWatchedVoiceHint,
  solvePrdStep,
  shouldHintMasterVoice,
  shouldHintMemeDry,
  shouldHintWatchedVoice,
  isMultiTopicShard,
} from "../src/egress/style-hint.ts";
import { historyInputProjection, stripHostRecallTail } from "../src/compact.ts";
import { ledgerOf, recordMemeDryHint, recordMemeSent } from "../src/egress/ledger.ts";
import { loadPrompts } from "../src/prompt/index.ts";

const MESSAGES = {
  engage_policy_header: "[群聊旁听状态]",
  style_hint_closer: "最近两句都带「{{token}}」收尾，这句换种干脆收口。",
  style_hint_opener: "最近两句都以「{{token}}」起头，这句换个自然起手直接聊。",
  style_hint_dash: "最近两句都用了「——」，这句直接用简短口语顺着聊。",
  style_hint_cliche: "刚才用到了偏套路的常见 AI 口癖「{{token}}」，接下来直接用大白话顺着眼前聊，避开这类记账、表态、甩锅或点评套话。",
} as const;

const NOW = 1_700_000_000_000;
/** 一条出站：agoMs = 距 NOW 多少毫秒之前发出。 */
const entry = (text: string, agoMs: number) => ({ text, at: NOW - agoMs });

test("extractCloserToken: 覆盖语气尾字、特殊符号归一与外层标点剥离", () => {
  assert.equal(extractCloserToken("真拿你没办法哼"), "哼");
  assert.equal(extractCloserToken("真拿你没办法哼！"), "哼");
  assert.equal(extractCloserToken("这可不好说嘛♪"), "♪");
  assert.equal(extractCloserToken("真厉害哼！♪"), "♪");
  assert.equal(extractCloserToken("行吧♪！"), "♪");
  assert.equal(extractCloserToken("好的（）"), "（）");
  assert.equal(extractCloserToken("好的()"), "（）");
  assert.equal(extractCloserToken("好的()！"), "（）");
  assert.equal(extractCloserToken("知道啦～"), "～");
  assert.equal(extractCloserToken("知道啦~"), "～");
  assert.equal(extractCloserToken("知道啦~！"), "～");
  assert.equal(extractCloserToken("去吧。"), "吧");
  assert.equal(extractCloserToken("来啊！"), "啊");
  assert.equal(extractCloserToken("好喵  "), "喵");
  assert.equal(extractCloserToken("真的捏…"), "捏");
  assert.equal(extractCloserToken("好啦😊"), undefined);
  assert.equal(extractCloserToken("哈哈👨‍👩‍👧‍👦"), undefined);
  assert.equal(extractCloserToken("哈哈哼👨‍👩‍👧‍👦"), undefined);
  assert.equal(extractCloserToken("今天天气不错"), undefined);
  assert.equal(extractCloserToken("对了！"), undefined);
  assert.equal(extractCloserToken(""), undefined);
});

test("extractOpenerToken: 按码点提取 2-4 字引子并剥离前导引号", () => {
  assert.equal(extractOpenerToken("卧槽，这也太离谱了"), "卧槽");
  assert.equal(extractOpenerToken("「卧槽，这也太离谱了"), "卧槽");
  assert.equal(extractOpenerToken("  『哎呀』真好玩"), "哎呀");
  assert.equal(extractOpenerToken("“等等”我先看看"), "等等");
  assert.equal(extractOpenerToken("(不对) 好像反了"), "不对");
  assert.equal(extractOpenerToken("不会吧! 真的吗"), "不会吧");
  assert.equal(extractOpenerToken("说实话：我觉得行"), "说实话");
  assert.equal(extractOpenerToken("行吧，知道了"), "行吧");
  assert.equal(extractOpenerToken("有一说一，挺好"), "有一说一");
  assert.equal(extractOpenerToken("行，我知道了"), undefined);
  assert.equal(extractOpenerToken("嗯。"), undefined);
  assert.equal(extractOpenerToken("今天天气真不错啊，出门走走"), undefined);
  assert.equal(extractOpenerToken(""), undefined);
});

test("detectStyleHint: 连续 2 条同尾缀 / 同开头 / 破折号按优先级触发", () => {
  // 连续 2 条同尾缀
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "这才像话哼", at: NOW - 10_000 },
        { text: "笨蛋群友哼！", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_closer", token: "哼" },
  );

  // 特殊符号归一化碰撞
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "好呀~", at: NOW - 10_000 },
        { text: "没问题～!", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_closer", token: "～" },
  );

  // 连续 2 条同开头
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "卧槽，这操作真离谱", at: NOW - 10_000 },
        { text: "「卧槽，怎么又翻车了", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_opener", token: "卧槽" },
  );

  // 连续 2 条含 ——
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "我觉得吧——这事不太稳", at: NOW - 10_000 },
        { text: "说到底——还是看明天", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_dash", token: "——" },
  );

  // 优先级：closer > opener > dash
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "卧槽，真行——哼", at: NOW - 10_000 },
        { text: "卧槽，厉害——哼！", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_closer", token: "哼" },
  );
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "卧槽，真行——", at: NOW - 10_000 },
        { text: "卧槽，厉害——", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_opener", token: "卧槽" },
  );

  // 仅 1 条或中间夹不同句式 → null
  assert.equal(detectStyleHint([{ text: "哼", at: NOW - 1_000 }], NOW), null);
  assert.equal(
    detectStyleHint(
      [
        { text: "这才像话哼", at: NOW - 15_000 },
        { text: "行，我知道了", at: NOW - 10_000 },
        { text: "真服了哼", at: NOW - 5_000 },
      ],
      NOW,
    ),
    null,
  );
});

test("detectStyleHint: 超出 2 小时窗口与长文/多行/链接消息自动过滤", () => {
  assert.equal(STYLE_HINT_WINDOW_MS, 2 * 3600_000);
  // 第一条超 2 小时
  assert.equal(
    detectStyleHint(
      [
        { text: "哼", at: NOW - STYLE_HINT_WINDOW_MS - 1 },
        { text: "哼", at: NOW - 5_000 },
      ],
      NOW,
    ),
    null,
  );

  // 中间夹了播报/多行/长文/链接，跳过后取最近 2 条常规短聊天
  const longText = "啊".repeat(181);
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "真厉害哼", at: NOW - 40_000 },
        { text: "第一行\n第二行", at: NOW - 30_000 },
        { text: longText, at: NOW - 20_000 },
        { text: "看这个 https://example.com 哼", at: NOW - 10_000 },
        { text: "就这样哼", at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_closer", token: "哼" },
  );

  // 正好 180 码点保留（含 emoji 按码点计，不是 UTF-16 code units）
  const exactly180 = `${"😀".repeat(179)}哼`;
  assert.equal([...exactly180].length, 180);
  assert.ok(exactly180.length > 180);
  assert.deepEqual(
    detectStyleHint(
      [
        { text: "行吧哼", at: NOW - 10_000 },
        { text: exactly180, at: NOW - 5_000 },
      ],
      NOW,
    ),
    { code: "style_hint_closer", token: "哼" },
  );
});

test("renderStyleHint: 使用模板渲染且不硬编码文案", () => {
  assert.equal(
    renderStyleHint({ code: "style_hint_closer", token: "哼" }, MESSAGES),
    "最近两句都带「哼」收尾，这句换种干脆收口。",
  );
  assert.equal(
    renderStyleHint({ code: "style_hint_opener", token: "卧槽" }, MESSAGES),
    "最近两句都以「卧槽」起头，这句换个自然起手直接聊。",
  );
  assert.equal(
    renderStyleHint({ code: "style_hint_dash", token: "——" }, MESSAGES),
    "最近两句都用了「——」，这句直接用简短口语顺着聊。",
  );
  assert.equal(
    renderStyleHint({ code: "style_hint_cliche", token: "我认" }, MESSAGES),
    "刚才用到了偏套路的常见 AI 口癖「我认」，接下来直接用大白话顺着眼前聊，避开这类记账、表态、甩锅或点评套话。",
  );
  assert.equal(renderStyleHint({ code: "style_hint_closer", token: "哼" }, {}), undefined);
  assert.equal(renderStyleHint({ code: "style_hint_cliche", token: "我认" }, {}), undefined);
});

test("renderStyleHint: 真实 prompt/messages.md 的四条 style_hint_* 模板齐全且带 {{token}}", () => {
  const messages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  for (const code of ["style_hint_closer", "style_hint_opener", "style_hint_dash", "style_hint_cliche"] as const) {
    const out = renderStyleHint({ code, token: "我认" }, messages);
    assert.ok(out && out.length > 0, `${code} 缺模板`);
  }
  assert.match(renderStyleHint({ code: "style_hint_cliche", token: "记在账上" }, messages) ?? "", /「记在账上」/);
});

test("extractAiCliche: 强套话逐类命中并报规则 token（表态认栽 / 赛博记账 / 甩锅背锅 / 辩证评委腔 / 交底过渡词）", () => {
  const expectStrong = (cases: readonly (readonly [string, string])[]) => {
    for (const [text, token] of cases) assert.deepEqual(extractAiCliche(text), { token, strength: "strong" }, text);
  };
  // 表态认栽：只认句末 / 标点前的裸「我认（了）」
  expectStrong([
    ["行，我认", "我认"],
    ["这份执着我认了", "我认"],
    ["这份执着我认了~脸颊递过去哦", "我认"],
    ["我认了啦", "我认"],
    ["我认了哼", "我认"],
    ["这波我认捏", "我认"],
    ["这回我认？", "我认"],
    ["被你拿捏了，认栽", "认栽"],
    ["好好好，认账", "认账"],
    ["算你狠", "算你狠"],
    ["算你赢", "算你赢"],
    ["先说好，我只讲大实话", "先说好"],
    ["丑话说前头", "丑话说前头"],
    ["丑话说在前头", "丑话说在前头"],
    ["话先放这", "话先放这"],
    ["话放这儿", "话放这"],
  ]);
  // 赛博记账
  expectStrong([
    ["这笔记在账上", "记在账上"],
    ["先记账上", "记账上"],
    ["又给我记账呢", "记账"],
    ["记小本本啦", "小本本"],
    ["先记下", "先记下"],
    ["记下啦", "记下啦"],
    ["先欠着", "先欠着"],
    ["概不赊账", "概不赊账"],
    ["这顿算我头上", "算我头上"],
    ["算你头上", "算你头上"],
    ["纠个小账", "纠个小账"],
    ["前朝的账", "前朝的账"],
    ["又翻旧账", "翻旧账"],
  ]);
  // 甩锅背锅
  expectStrong([
    ["这锅不背", "这锅不背"],
    ["我不背这锅", "不背这锅"],
    ["抢着背锅", "抢着背锅"],
    ["又开始甩锅了", "甩锅"],
    ["让我背锅", "背锅"],
    ["这锅谁的", "这锅谁"],
  ]);
  // 辩证 / 评委腔
  expectStrong([
    ["不是我不想去而是真没空", "不是……而是"],
    ["与其纠结不如开干", "与其……不如"],
    ["一码归一码", "一码归一码"],
    ["归根结底", "归根结底"],
    ["总而言之", "总而言之"],
    ["综上所述", "综上所述"],
    ["从某种意义上说", "从某种意义"],
    ["严格来说", "严格来说"],
    ["本质上来说", "本质上来说"],
    ["平心而论", "平心而论"],
    ["不得不说", "不得不说"],
    ["值得一提的是", "值得一提的是"],
    ["换句话说", "换句话说"],
  ]);
  // 交底过渡词：讲真只认句末 / 标点前的裸词
  expectStrong([
    ["说白了就是懒", "说白了"],
    ["有一说一，挺好", "有一说一"],
    ["实话实说", "实话实说"],
    ["不瞒你说", "不瞒你说"],
    ["说实话", "说实话"],
    ["老实说", "老实说"],
    ["讲真，", "讲真"],
    ["讲真的，绝了", "讲真"],
  ]);
  // 同一条消息命中多条：按规则顺序只报第一条（强套话永远压过弱网感词）
  assert.deepEqual(extractAiCliche("这波拉满，说白了就是我认"), { token: "我认", strength: "strong" });
  assert.deepEqual(extractAiCliche("好家伙，不是我不想而是没空"), { token: "不是……而是", strength: "strong" });
  assert.equal(extractAiCliche("今天天气不错"), undefined);
  assert.equal(extractAiCliche(""), undefined);
});

test("extractAiCliche: 强套话防误伤（我认识 / 我认真 / 账号 / 转账 / 火锅 / 讲真话 等日常词均不命中）", () => {
  for (const text of [
    "我认识他",
    "我认真看了",
    "我认出这是谁",
    "我认得这几个字",
    "我认错人了",
    "我认同这个说法",
    "我认为不行",
    "我认的错我自己改",
    "账号密码",
    "转账记录",
    "结账了吗",
    "对账对不上",
    "报账单",
    "吃火锅",
    "电饭锅",
    "铁锅炖大鹅",
    "锅里还有",
    "讲真话",
    "讲真心话",
  ]) {
    assert.equal(extractAiCliche(text), undefined, text);
  }
});

test("extractAiCliche: 弱网感词命中报 soft，含X量报实际命中词", () => {
  for (const [text, token] of [
    ["气氛拉满", "拉满"],
    ["这含金量还在上升", "含金量"],
    ["含妈量过高", "含妈量"],
    ["浓度超标", "浓度超标"],
    ["仪式感", "仪式感"],
    ["宿命感", "宿命感"],
    ["松弛感", "松弛感"],
    ["氛围感", "氛围感"],
    ["破碎感", "破碎感"],
    ["既视感", "既视感"],
    ["好家伙", "好家伙"],
    ["这波不亏", "这波"],
    ["属实离谱", "属实"],
    ["实属", "实属"],
    ["压压惊", "压压惊"],
    ["领先版本", "领先版本"],
    ["敬你是条汉子", "敬你是条汉子"],
    ["盖章认证", "盖章"],
    ["极其管够", "管够"],
    ["翘尾巴了", "翘尾巴"],
    ["尾巴都要翘上天", "尾巴都要翘"],
    ["见好就收", "见好就收"],
    ["浅尝辄止", "浅尝辄止"],
    ["话糙理不糙", "话糙理不糙"],
  ] as const) {
    assert.deepEqual(extractAiCliche(text), { token, strength: "soft" }, text);
  }
});

test("detectStyleHint: 强套话只要最新一小波命中即触发 style_hint_cliche（单条也触发），干净发言不触发", () => {
  assert.deepEqual(detectStyleHint([entry("行，我认", 1_000)], NOW), { code: "style_hint_cliche", token: "我认" });
  assert.deepEqual(
    detectStyleHint([entry("今天天气不错", 60_000), entry("这笔先记在账上", 1_000)], NOW),
    { code: "style_hint_cliche", token: "记在账上" },
  );
  assert.deepEqual(
    detectStyleHint([entry("哈哈哈", 60_000), entry("小本本记好了", 1_000)], NOW),
    { code: "style_hint_cliche", token: "小本本" },
  );
  assert.deepEqual(
    detectStyleHint([entry("哈哈哈", 60_000), entry("这锅不背", 1_000)], NOW),
    { code: "style_hint_cliche", token: "这锅不背" },
  );
  assert.deepEqual(
    detectStyleHint([entry("哈哈哈", 60_000), entry("说白了就是懒", 1_000)], NOW),
    { code: "style_hint_cliche", token: "说白了" },
  );
  assert.deepEqual(
    detectStyleHint([entry("哈哈哈", 60_000), entry("不是我不想去而是没空", 1_000)], NOW),
    { code: "style_hint_cliche", token: "不是……而是" },
  );
  assert.equal(detectStyleHint([entry("今天天气不错", 60_000), entry("晚上吃啥", 1_000)], NOW), null);
  // 日常词不误伤：整段只有「我认识」「火锅」时静默
  assert.equal(detectStyleHint([entry("我认识他", 60_000), entry("晚上吃火锅", 1_000)], NOW), null);
});

test("detectStyleHint: 既有 closer / opener / dash 优先级保持兼容，不被 cliché 抢占；被白名单放过后 cliché 仍能在下一优先级触发", () => {
  assert.deepEqual(
    detectStyleHint([entry("这才像话哼", 60_000), entry("行，我认哼", 1_000)], NOW),
    { code: "style_hint_closer", token: "哼" },
  );
  assert.deepEqual(
    detectStyleHint([entry("卧槽，记在账上", 60_000), entry("卧槽，这锅不背", 1_000)], NOW),
    { code: "style_hint_opener", token: "卧槽" },
  );
  assert.deepEqual(
    detectStyleHint([entry("我觉得——我认", 60_000), entry("说到底——记在账上", 1_000)], NOW),
    { code: "style_hint_dash", token: "——" },
  );
  assert.deepEqual(
    detectStyleHint([entry("真拿你没办法哼", 60_000), entry("我认了哼", 1_000)], NOW, { allowSignatureTokens: ["哼"] }),
    { code: "style_hint_cliche", token: "我认" },
  );
});

test("detectStyleHint: 同轮拆条兼容——第一条含强口癖、第二条正常短句（相隔 ≤ 15s）仍命中；15s 外的旧口癖不再提醒", () => {
  assert.equal(LATEST_BURST_SPAN_MS, 15_000);
  assert.deepEqual(
    detectStyleHint([entry("行，这波我认", 3_000), entry("下次一定", 1_000)], NOW),
    { code: "style_hint_cliche", token: "我认" },
  );
  // 同一轮两条 at 完全相同（recordSent 以同一 now 入账）
  assert.deepEqual(
    detectStyleHint([entry("好，我认了", 2_000), entry("极其大度", 2_000)], NOW),
    { code: "style_hint_cliche", token: "我认" },
  );
  // 口癖落在最新一小波之外：下一次干净发言后立即停止提醒
  assert.equal(detectStyleHint([entry("行，这波我认", 20_000), entry("下次一定", 1_000)], NOW), null);
  // 恰好 15s：算同一小波
  assert.deepEqual(
    detectStyleHint([entry("记在账上了", 15_000), entry("嘿嘿", 0)], NOW),
    { code: "style_hint_cliche", token: "记在账上" },
  );
  // 同轮拆条不改变 closer / opener / dash 的「最近 2 条」判定
  assert.deepEqual(
    detectStyleHint([entry("行，我认", 3_000), entry("下次一定哼", 1_000), entry("知道啦哼", 0)], NOW),
    { code: "style_hint_closer", token: "哼" },
  );
});

test("detectStyleHint: 弱网感词单条不触发；近 6 条累计 ≥ 2 条且最新一小波命中才触发（报最新命中的词）", () => {
  // 单次出现：正常玩梗，不误报
  assert.equal(detectStyleHint([entry("哈哈哈", 60_000), entry("气氛拉满", 1_000)], NOW), null);
  // 隔几条再来一次，且最新一条命中 → 触发
  assert.deepEqual(
    detectStyleHint([entry("气氛拉满", 120_000), entry("吃了吗", 90_000), entry("哈哈哈", 60_000), entry("好家伙", 1_000)], NOW),
    { code: "style_hint_cliche", token: "好家伙" },
  );
  // 连着两条同一弱词
  assert.deepEqual(
    detectStyleHint([entry("这波不亏", 5_000), entry("这波血赚", 1_000)], NOW),
    { code: "style_hint_cliche", token: "这波" },
  );
  // 累计够 2 条，但最新一小波干净 → 不提醒
  assert.equal(
    detectStyleHint([entry("气氛拉满", 120_000), entry("哈哈哈", 90_000), entry("好家伙", 60_000), entry("吃了吗", 1_000)], NOW),
    null,
  );
  // 同轮拆条：弱词在第一条、第二条干净，窗口内另一条弱词凑够 2 → 仍触发并报第一条的词
  assert.deepEqual(
    detectStyleHint([entry("气氛拉满", 60_000), entry("哈哈哈", 30_000), entry("极其管够", 3_000), entry("嘿嘿", 1_000)], NOW),
    { code: "style_hint_cliche", token: "管够" },
  );
  // 窗口只看近 6 条：第 7 条的弱词不计
  assert.equal(
    detectStyleHint(
      [entry("气氛拉满", 70_000), entry("a", 60_000), entry("b", 50_000), entry("c", 40_000), entry("d", 30_000), entry("e", 20_000), entry("好家伙", 1_000)],
      NOW,
    ),
    null,
  );
  // 强套话永远优先于弱网感词
  assert.deepEqual(
    detectStyleHint([entry("气氛拉满", 60_000), entry("好家伙", 5_000), entry("记在账上", 1_000)], NOW),
    { code: "style_hint_cliche", token: "记在账上" },
  );
});

test("detectStyleHint: 白名单内招牌起手词连续 2 条豁免，连续 3 条都以它起头时触发 style_hint_opener", () => {
  const wow2 = [entry("卧槽，这都行", 5_000), entry("卧槽，离谱", 1_000)];
  assert.equal(detectStyleHint(wow2, NOW, { allowSignatureTokens: ["卧槽"] }), null, "白名单挡得住两句");
  const wow3 = [entry("卧槽，又是这题", 9_000), entry("卧槽，这都行", 5_000), entry("卧槽，离谱", 1_000)];
  assert.deepEqual(detectStyleHint(wow3, NOW, { allowSignatureTokens: ["卧槽"] }), { code: "style_hint_opener", token: "卧槽" }, "挡不住刷屏");
  // 第 3 条换了起手 → 仍按白名单豁免
  assert.equal(
    detectStyleHint([entry("妈的，又是这题", 9_000), entry("卧槽，这都行", 5_000), entry("卧槽，离谱", 1_000)], NOW, { allowSignatureTokens: ["卧槽", "妈的"] }),
    null,
  );
  // 非白名单 opener 连续 2 条照常提醒（既有行为）
  assert.deepEqual(detectStyleHint(wow2, NOW), { code: "style_hint_opener", token: "卧槽" });
});

test("detectStyleHint: 口癖按 token 过人格招牌词白名单（不是按整条消息）", () => {
  assert.equal(detectStyleHint([entry("行，我认", 1_000)], NOW, { allowSignatureTokens: ["我认"] }), null);
  assert.deepEqual(
    detectStyleHint([entry("卧槽，我认了", 1_000)], NOW, { allowSignatureTokens: ["卧槽"] }),
    { code: "style_hint_cliche", token: "我认" },
  );
  assert.equal(
    detectStyleHint([entry("气氛拉满", 60_000), entry("拉满", 1_000)], NOW, { allowSignatureTokens: ["拉满"] }),
    null,
  );
});

test("appendHostTailLine: 复用 [群聊旁听状态] 单段且可被 stripHostRecallTail 整段剥离", () => {
  const line = renderStyleHint({ code: "style_hint_closer", token: "哼" }, MESSAGES);

  const merged = appendHostTailLine("[群聊旁听状态]\n建议切入：顺着聊", line, MESSAGES.engage_policy_header);
  assert.equal(
    merged,
    "[群聊旁听状态]\n建议切入：顺着聊\n最近两句都带「哼」收尾，这句换种干脆收口。",
  );
  assert.ok(!merged?.includes("\n\n"));

  const wrapped = appendHostTailLine(undefined, line, MESSAGES.engage_policy_header);
  assert.equal(
    wrapped,
    "[群聊旁听状态]\n最近两句都带「哼」收尾，这句换种干脆收口。",
  );

  // 空行剥离测试
  const sampleInput = `> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束\n\n${merged}`;
  assert.equal(stripHostRecallTail(sampleInput), "> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束");

  const sampleBurst = `> 消息起始\n[m:1] 群友(1): 在吗\n> 消息结束\n\n${wrapped}`;
  assert.equal(stripHostRecallTail(sampleBurst), "> 消息起始\n[m:1] 群友(1): 在吗\n> 消息结束");

  // 无 extraLine 时原样返回
  assert.equal(appendHostTailLine("[群聊旁听状态]\n原有", undefined, MESSAGES.engage_policy_header), "[群聊旁听状态]\n原有");
  assert.equal(appendHostTailLine(undefined, undefined, MESSAGES.engage_policy_header), undefined);
});

test("shouldHintMemeDry：近 2 小时连续 5 条常规短文字期间无表情包/贴表情且未在冷却期时触发，否则不触发", () => {
  assert.equal(MEME_DRY_MIN_TEXTS, 5);
  const fiveTexts = [
    entry("第一句", 50_000),
    entry("第二句", 40_000),
    entry("第三句", 30_000),
    entry("第四句", 20_000),
    entry("第五句", 10_000),
  ];

  assert.equal(shouldHintMemeDry(fiveTexts.slice(1), { memeCooldownMs: 0 }, NOW), false, "仅 4 条不触发");
  assert.equal(shouldHintMemeDry(fiveTexts, { lastMemeAt: undefined, memeCooldownMs: 0 }, NOW), true, "5 条无冷却无表情触发");
  assert.equal(shouldHintMemeDry(fiveTexts, { lastMemeAt: NOW - 30_000, memeCooldownMs: 0 }, NOW), false, "第 3 条之后发过 say_meme 不触发");
  assert.equal(shouldHintMemeDry(fiveTexts, { lastReactAt: NOW - 30_000, memeCooldownMs: 0 }, NOW), false, "第 3 条之后贴过 react 不触发");
  assert.equal(
    shouldHintMemeDry(fiveTexts, { lastMemeAt: NOW - 60_000, memeCooldownMs: 8 * 60_000 }, NOW),
    false,
    "仍在 memeCooldownMs 冷却期内不触发",
  );
  // 5 条中 1 条超窗口 / 含 URL / 换行 / 超 180 字，合格数不足 5
  assert.equal(
    shouldHintMemeDry([entry("旧消息", STYLE_HINT_WINDOW_MS + 1), ...fiveTexts.slice(1)], { memeCooldownMs: 0 }, NOW),
    false,
  );
  assert.equal(
    shouldHintMemeDry([entry("带链接 https://example.com", 50_000), ...fiveTexts.slice(1)], { memeCooldownMs: 0 }, NOW),
    false,
  );
  assert.equal(
    shouldHintMemeDry([entry("多行\n消息", 50_000), ...fiveTexts.slice(1)], { memeCooldownMs: 0 }, NOW),
    false,
  );
  assert.equal(
    shouldHintMemeDry([entry("啊".repeat(181), 50_000), ...fiveTexts.slice(1)], { memeCooldownMs: 0 }, NOW),
    false,
  );
});

test("WATCHED_VOICE_HINT_PROBABILITY 与 shouldHintWatchedVoice：默认 10%，非群聊 / 无语音能力 / 无特别关注发言者恒不触发（即使 random 为 0），边界按严格 < 比较", () => {
  assert.equal(WATCHED_VOICE_HINT_PROBABILITY, 0.1);
  const all = { isGroup: true, hasVoiceCapability: true, hasWatchedSpeaker: true };
  assert.equal(shouldHintWatchedVoice({ ...all, isGroup: false, random: () => 0 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, hasVoiceCapability: false, random: () => 0 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, hasWatchedSpeaker: false, random: () => 0 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, random: () => 0.099 }), true);
  assert.equal(shouldHintWatchedVoice({ ...all, random: () => 0.1 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, random: () => 0.5 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, probability: 0, random: () => 0 }), false);
  assert.equal(shouldHintWatchedVoice({ ...all, probability: 1, random: () => 0.999 }), true);
});

test("buildExpressionHintLines：组合输出顺序稳定，非群聊直接空数组", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const fiveTexts = [
    entry("一", 50_000),
    entry("二", 40_000),
    entry("三", 30_000),
    entry("四", 20_000),
    entry("五", 10_000),
  ];
  const expectedWatched = renderWatchedVoiceHint(realMessages)!;
  const expectedMemeDry = renderMemeDryHint(realMessages)!;
  assert.deepEqual(
    buildExpressionHintLines({
      isGroup: true,
      hasVoiceCapability: true,
      hasWatchedSpeaker: true,
      random: () => 0.05,
      recent: fiveTexts,
      memeState: { memeCooldownMs: 0 },
      now: NOW,
      messages: realMessages,
    }),
    [expectedWatched, expectedMemeDry],
  );
  assert.deepEqual(
    buildExpressionHintLines({
      isGroup: true,
      hasVoiceCapability: false,
      hasWatchedSpeaker: true,
      recent: fiveTexts,
      memeState: { memeCooldownMs: 0 },
      now: NOW,
      messages: realMessages,
    }),
    [expectedMemeDry],
  );
  assert.deepEqual(
    buildExpressionHintLines({
      isGroup: false,
      hasVoiceCapability: true,
      hasWatchedSpeaker: true,
      recent: fiveTexts,
      memeState: { memeCooldownMs: 0 },
      now: NOW,
      messages: realMessages,
    }),
    [],
  );
});

test("renderMemeDryHint 与 renderWatchedVoiceHint 拼入 appendHostTailLine 后无空行且可被 stripHostRecallTail 完整剥离", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const header = realMessages["engage_policy_header"] ?? "[群聊旁听状态]";
  const watchedLine = renderWatchedVoiceHint(realMessages);
  const memeDryLine = renderMemeDryHint(realMessages);
  assert.ok(watchedLine && watchedLine.length > 0 && !watchedLine.includes("\n"), "engage_policy_watched_voice 必须为非空单行");
  assert.ok(memeDryLine && memeDryLine.length > 0 && !memeDryLine.includes("\n"), "style_hint_meme_dry 必须为非空单行");

  let guidance: string | undefined = "[群聊旁听状态]\n建议切入：顺着聊";
  guidance = appendHostTailLine(guidance, watchedLine, header);
  guidance = appendHostTailLine(guidance, memeDryLine, header);
  assert.ok(guidance?.startsWith("[群聊旁听状态]\n"), "仍以 engage_policy_header 开头");
  assert.ok(!guidance?.includes("\n\n"), "内部不得出现空行");

  const sampleInput = `> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束\n\n${guidance}`;
  assert.equal(stripHostRecallTail(sampleInput), "> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束");
});

test("MASTER_VOICE_HINT_PROBABILITY 与 shouldHintMasterVoice：默认 10%，无语音能力 / 非主人恒不触发（即使 random 为 0），边界按严格 < 比较", () => {
  assert.equal(MASTER_VOICE_HINT_PROBABILITY, 0.1);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: false, hasMasterSpeaker: true, random: () => 0 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: false, random: () => 0 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: false, hasMasterSpeaker: false, random: () => 0 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: true, random: () => 0.099 }), true);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: true, random: () => 0.1 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: true, random: () => 0.5 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: true, probability: 0, random: () => 0 }), false);
  assert.equal(shouldHintMasterVoice({ hasVoiceCapability: true, hasMasterSpeaker: true, probability: 1, random: () => 0.999 }), true);
});

test("buildExpressionHintLines：[主人] 与 [特别关注] 语音提醒同一套 10% 概率、同拍只掷一次骰子（特别关注优先、不叠加、不回退掷主人骰）；未传 hasMasterSpeaker / 非群聊保持原行为", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const expectedMaster = renderMasterVoiceHint(realMessages)!;
  const expectedWatched = renderWatchedVoiceHint(realMessages)!;
  const base = {
    isGroup: true,
    hasVoiceCapability: true,
    hasWatchedSpeaker: false,
    recent: [],
    memeState: { memeCooldownMs: 0 },
    now: NOW,
    messages: realMessages,
  };
  const withMaster = { ...base, hasMasterSpeaker: true };
  // 仅主人 + 命中概率（0.05 < 0.1）→ 只出主人语音提醒
  assert.deepEqual(buildExpressionHintLines({ ...withMaster, random: () => 0.05 }), [expectedMaster]);
  // 恰好 0.1 不算命中（严格 <）→ 空
  assert.deepEqual(buildExpressionHintLines({ ...withMaster, random: () => 0.1 }), []);
  // 既有特别关注又有主人 + 骰子命中（0.05 < 0.1）：特别关注优先，同拍只出特别关注一条（无重复、不出主人）
  const both = buildExpressionHintLines({ ...withMaster, hasWatchedSpeaker: true, random: () => 0.05 });
  assert.deepEqual(both, [expectedWatched]);
  assert.equal(both.filter((line) => line === expectedWatched).length, 1);
  assert.ok(!both.includes(expectedMaster));
  // 既有特别关注又有主人 + 骰子未命中（恰好 0.1，严格 <）：两条都不出，且 random 只被调用 1 次——绝不回退去掷主人骰子（不会双掷到 19%）
  let rolls = 0;
  const bothMiss = buildExpressionHintLines({
    ...withMaster,
    hasWatchedSpeaker: true,
    random: () => {
      rolls += 1;
      return 0.1;
    },
  });
  assert.deepEqual(bothMiss, []);
  assert.equal(rolls, 1);
  // 只有特别关注 + 骰子未命中（恰好 0.1）→ 不含特别关注语音提醒
  assert.deepEqual(buildExpressionHintLines({ ...base, hasWatchedSpeaker: true, random: () => 0.1 }), []);
  // 未传 hasMasterSpeaker（存量调用）→ 不触发主人语音提醒
  assert.deepEqual(buildExpressionHintLines({ ...base, random: () => 0 }), []);
  // 非群聊恒空数组
  assert.deepEqual(buildExpressionHintLines({ ...withMaster, isGroup: false, random: () => 0 }), []);
});

test("renderMasterVoiceHint 与 renderPrivateMasterVoiceHint：非空单行；群聊版并入宿主尾段无空行且被 stripHostRecallTail 剥离；私聊版以「语音提醒：」开头、包进 <system-reminder> 后被完整剥离且不进换页附件", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const masterLine = renderMasterVoiceHint(realMessages);
  const privateLine = renderPrivateMasterVoiceHint(realMessages);
  assert.ok(masterLine && masterLine.length > 0 && !masterLine.includes("\n"), "engage_policy_master_voice 必须为非空单行");
  assert.ok(privateLine && privateLine.length > 0 && !privateLine.includes("\n"), "private_master_voice_hint 必须为非空单行");
  assert.ok(privateLine.startsWith("语音提醒："), "private_master_voice_hint 必须以「语音提醒：」开头");

  // 群聊版：经 appendHostTailLine 并入 [群聊旁听状态]（历史兼容格式），内部无空行，整段被剥离
  const guidance = appendHostTailLine("[群聊旁听状态]\n建议切入：顺着聊", masterLine, realMessages["engage_policy_header"] ?? "[群聊旁听状态]");
  assert.ok(guidance?.startsWith("[群聊旁听状态]\n"), "仍以 engage_policy_header 开头");
  assert.ok(!guidance?.includes("\n\n"), "内部不得出现空行");
  assert.equal(
    stripHostRecallTail(`> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束\n\n${guidance}`),
    "> 消息起始\n[m:1] 群友(1): 你好\n> 消息结束",
  );

  // 私聊版：包进 <system-reminder kind="style"> 接在 > 消息结束 之后，被完整剥离，且不进换页尾巴附件
  const privateInput = `> 消息起始\n[m:1] 主人(1): 在吗\n> 消息结束\n\n${wrapSystemReminder([privateLine], { kind: "style" })}`;
  assert.equal(stripHostRecallTail(privateInput), "> 消息起始\n[m:1] 主人(1): 在吗\n> 消息结束");
  const projection = historyInputProjection(privateInput);
  assert.deepEqual(projection, { messages: ["[m:1] 主人(1): 在吗"], attachments: [] });
  assert.ok(!projection.attachments.some((part) => part.includes("语音提醒：")));
});

test("shouldHintMemeDry：say_media 写入 recentMemes 经 lastMediaMemeAt 阻断冷场判定且不触发冷却分支", () => {
  const convId = "test-media-meme-dry";
  const fiveTexts = [
    entry("一", 50_000),
    entry("二", 40_000),
    entry("三", 30_000),
    entry("四", 20_000),
    entry("五", 10_000),
  ];
  // 第 3 条之后经 say_media 发了一张表情包（只写 recentMemes，不写 lastMemeAt）
  recordMemeSent(convId, "memes/cat.png", NOW - 25_000);
  const ledger = ledgerOf(convId);
  assert.equal(ledger.lastMemeAt, undefined, "say_media 不应写入 lastMemeAt");
  assert.equal(
    shouldHintMemeDry(
      fiveTexts,
      { lastMediaMemeAt: ledger.recentMemes?.at(-1)?.at, memeCooldownMs: 8 * 60_000 },
      NOW,
    ),
    false,
    "窗口内已有 say_media 发出的表情包时不再误判纯文字冷场",
  );
  // 若该 say_media 表情包早于这 5 条文字（即使仍在 8 分钟冷却窗口内），不触发冷却分支，仍正常提示
  assert.equal(
    shouldHintMemeDry(
      fiveTexts,
      { lastMediaMemeAt: NOW - 60_000, memeCooldownMs: 8 * 60_000 },
      NOW,
    ),
    true,
    "lastMediaMemeAt 不得触发 memeCooldownMs 冷却语义",
  );
});

test("shouldHintMemeDry：lastHintAt 防止同一干燥窗口逐轮重复施压，累计 5 条全新短文字后才重新提示", () => {
  const convId = "test-meme-dry-hint-cooldown";
  const baseTexts = [
    entry("1", 50_000),
    entry("2", 40_000),
    entry("3", 30_000),
    entry("4", 20_000),
    entry("5", 10_000),
  ];
  assert.equal(shouldHintMemeDry(baseTexts, { memeCooldownMs: 0 }, NOW), true);

  recordMemeDryHint(convId, NOW);
  const lastHintAt = ledgerOf(convId).lastMemeDryHintAt;
  assert.equal(lastHintAt, NOW);

  // 追加第 6..9 条全新纯文字：最近 5 条中最早一条仍早于 lastHintAt → 全部返回 false
  const texts = [...baseTexts];
  for (let i = 1; i <= 4; i++) {
    texts.push({ text: `新${i}`, at: NOW + i * 1_000 });
    assert.equal(
      shouldHintMemeDry(texts, { lastHintAt, memeCooldownMs: 0 }, NOW + i * 1_000),
      false,
      `第 ${5 + i} 条时仍应抑制重复轻推`,
    );
  }
  // 追加第 10 条：最近 5 条全部严格晚于 lastHintAt → 重新返回 true
  texts.push({ text: "新5", at: NOW + 5_000 });
  assert.equal(
    shouldHintMemeDry(texts, { lastHintAt, memeCooldownMs: 0 }, NOW + 5_000),
    true,
    "累计满 5 条全新合格短文字后应允许再次轻推",
  );
});

test("hitSignatureTokens：~ / ～ 归一、英文不分大小写、任一命中即 true、空白名单恒 false", () => {
  assert.equal(hitSignatureTokens("好耶～", ["♪", "～"]), true);
  assert.equal(hitSignatureTokens("好耶~", ["♪", "～"]), true);
  assert.equal(hitSignatureTokens("好耶~", ["♪", "~"]), true);
  assert.equal(hitSignatureTokens("LOL 笑死", ["lol"]), true);
  assert.equal(hitSignatureTokens("lol 笑死", ["LOL"]), true);
  assert.equal(hitSignatureTokens("这没啥", ["哼", "本鱼"]), false);
  assert.equal(hitSignatureTokens("本鱼觉得行", ["哼", "本鱼"]), true);
  assert.equal(hitSignatureTokens("随便", []), false);
  assert.equal(hitSignatureTokens("随便", ["", " "]), false);
});

test("appendHostTailLine：合并单段无空行、自动补 header、空行/空白/缺 header 兜底", () => {
  assert.equal(
    appendHostTailLine("[群聊提示]\n已有内容", "  新行一\n\n新行二  ", "[群聊提示]"),
    "[群聊提示]\n已有内容\n新行一 新行二",
  );
  assert.equal(
    appendHostTailLine("已有无头行", "补充", "[群聊提示]"),
    "[群聊提示]\n已有无头行\n补充",
  );
  assert.equal(
    appendHostTailLine(undefined, "补充", "[群聊提示]"),
    "[群聊提示]\n补充",
  );
  assert.equal(appendHostTailLine("[群聊提示]\n原有", "   \n  ", "[群聊提示]"), "[群聊提示]\n原有");
  assert.equal(appendHostTailLine(undefined, undefined, "[群聊提示]"), undefined);
  assert.throws(() => appendHostTailLine("原有", "补充", ""), /header/);
});

test("detectRhythmHints 与 renderRhythmHints：招牌词按拍抑制、仅禁重复词、遵守 signatureRatio 与短句互斥", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const allow = ["喵", "～", "嘿嘿"];

  // 1. 仅 1 拍命中不触发；同拍拆条 2 条（≤15s）分别带不同招牌词也不触发
  assert.deepEqual(detectRhythmHints([entry("今天挺好喵", 10_000)], NOW, { allowSignatureTokens: allow, rng: () => 1 }), []);
  assert.deepEqual(detectRhythmHints([entry("普通一句", 30_000), entry("今天挺好喵", 10_000)], NOW, { allowSignatureTokens: allow, rng: () => 1 }), []);
  assert.deepEqual(
    detectRhythmHints([entry("今天是平安夜喵", 12_000), entry("合法看戏时间～", 10_000)], NOW, { allowSignatureTokens: allow, rng: () => 1 }),
    [],
    "同一拍内拆发两条气泡不得误触发招牌词禁用",
  );

  // 2. 连续 2 个不同拍（>15s）用不同招牌词不触发；连续 2 拍重复同一个词只禁那个重复词
  assert.deepEqual(
    detectRhythmHints([entry("好耶~", 40_000), entry("嘿嘿喵", 10_000)], NOW, { allowSignatureTokens: allow, rng: () => 1 }),
    [],
    "连续 2 拍使用不同招牌词不构成同词刷屏",
  );
  const repeatedSig = detectRhythmHints(
    [entry("好耶喵", 40_000), entry("嘿嘿喵", 10_000)],
    NOW,
    { allowSignatureTokens: allow, rng: () => 1 },
  );
  assert.deepEqual(repeatedSig, [{ code: "style_hint_signature", tokens: ["喵"] }]);
  const renderedSig = renderRhythmHints(repeatedSig, realMessages);
  assert.equal(renderedSig.length, 1);
  assert.ok(renderedSig[0]!.includes("喵"), renderedSig[0]);

  // 3. 连续 3 个不同拍全带招牌词（哪怕不同词）时提醒最新拍的词；但若未超 signatureRatio 仍不触发
  const threeDiffBeats = [entry("好耶~", 90_000), entry("嘿嘿", 50_000), entry("来咯喵", 10_000)];
  assert.deepEqual(
    detectRhythmHints(threeDiffBeats, NOW, { allowSignatureTokens: allow, rng: () => 1, targets: { signatureRatio: 0.25 } }),
    [{ code: "style_hint_signature", tokens: ["喵"] }],
  );
  assert.deepEqual(
    detectRhythmHints(
      [entry("普通一", 250_000), entry("普通二", 200_000), entry("普通三", 150_000), entry("普通四", 100_000), entry("好耶喵", 50_000), entry("嘿嘿喵", 10_000)],
      NOW,
      { allowSignatureTokens: allow, rng: () => 1, targets: { signatureRatio: 0.4 } },
    ),
    [],
    "滑窗占比 2/6=33% 未超过 signatureRatio=0.40 时不触发",
  );
});

test("detectRhythmHints：按拍统计 PRD 三独立卡池、tiny/short 1 拍冷却、与 signature 互斥", () => {
  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  const allow = ["喵", "～", "嘿嘿"];
  const longText = "我刚刚看了一下这段代码感觉整体思路还挺清晰的不过细节还能再压短";

  // 零出站不触发
  assert.deepEqual(detectRhythmHints([], NOW, { rng: () => 0 }), []);

  // solvePrdStep：精确期望 1/E[N] 收敛到目标（误差 < 1e-4），边界值与缓存
  for (const target of [0.07, 0.25, 0.4]) {
    const c = solvePrdStep(target);
    assert.ok(c > 0 && c <= 1, `c=${c}`);
    let expect = 1;
    let survive = 1;
    for (let n = 2; n <= Math.ceil(1 / c) + 1; n++) {
      survive *= 1 - Math.min(1, (n - 1) * c);
      if (survive <= 0) break;
      expect += survive;
    }
    assert.ok(Math.abs(1 / expect - target) < 1e-4, `target=${target} 实得 ${1 / expect}`);
    assert.equal(solvePrdStep(target), c);
  }
  assert.equal(solvePrdStep(0), 0);
  assert.equal(solvePrdStep(-1), 0);
  assert.equal(solvePrdStep(1), 1);

  // 稀有度优先级：rng=0 时三池同时命中只出 tiny
  const fourLong = [240_000, 180_000, 120_000, 60_000].map((at) => entry(longText, at));
  assert.deepEqual(detectRhythmHints(fourLong, NOW, { rng: () => 0 }), [{ code: "style_hint_tiny" }]);
  assert.deepEqual(detectRhythmHints(fourLong, NOW, { rng: () => 0, targets: { shortRatio: 0.25, multiMsgRatio: 0.35 } }), [{ code: "style_hint_short" }]);
  assert.deepEqual(detectRhythmHints(fourLong, NOW, { rng: () => 0, targets: { multiMsgRatio: 0.35 } }), [{ code: "style_hint_burst" }]);
  assert.deepEqual(detectRhythmHints(fourLong, NOW, { rng: () => 0, targets: {} }), []);
  assert.deepEqual(detectRhythmHints(fourLong, NOW, { rng: () => 0, targets: { tinyRatio: 0, shortRatio: 0.25 } }), [{ code: "style_hint_short" }]);

  // 1 拍冷却：上一拍刚发完短句（kShort=0），即使 rng=0 本拍也绝不连续触发 short；极短句同理
  assert.deepEqual(
    detectRhythmHints([entry(longText, 60_000), entry("红包警告", 10_000)], NOW, { rng: () => 0, targets: { shortRatio: 0.25 } }),
    [],
    "刚发过短句（kShort=0）下一拍不得连续触发 style_hint_short",
  );
  assert.deepEqual(
    detectRhythmHints([entry(longText, 60_000), entry("嗯", 10_000)], NOW, { rng: () => 0, targets: { tinyRatio: 0.07, shortRatio: 0.25 } }),
    [],
    "刚发过极短句（kTiny=0 且 kShort=0）下一拍均不得连续触发",
  );

  // 同拍拆 3 条长气泡只算 1 拍，不会把 kShort 一次顶 +3
  const oneBurstThreeBubbles = [entry(longText, 12_000), entry(longText, 11_000), entry(longText, 10_000)];
  const shortMidRng = solvePrdStep(0.25) * 1.5;
  assert.deepEqual(
    detectRhythmHints(oneBurstThreeBubbles, NOW, { rng: () => shortMidRng, targets: { shortRatio: 0.25 } }),
    [],
    "1 拍 3 条气泡 kShort=1 概率仅 1c，不得按 3 条膨胀到 3c",
  );

  // tiny 不被 7–10 字饿死：连续 7 字只清零 kShort，kTiny 累积到硬保底必出 tiny
  const seven = "这句刚好七个字";
  assert.equal([...seven].length, 7);
  const hardPity = Math.ceil(1 / solvePrdStep(0.07));
  let tinyAt = -1;
  for (let k = 1; k <= hardPity; k++) {
    // 间隔 30s（> 15s 拆条窗口），确保全部留在 2 小时统计窗口内。
    const arr = Array.from({ length: k }, (_, i) => entry(seven, 30_000 * (k - i)));
    const codes = detectRhythmHints(arr, NOW, { rng: () => 0.9999, targets: { tinyRatio: 0.07 } });
    if (codes.length > 0) {
      assert.deepEqual(codes, [{ code: "style_hint_tiny" }]);
      tinyAt = k;
      break;
    }
  }
  assert.equal(tinyAt, hardPity, "kTiny = ceil(1/c) 时概率达到 1 触发硬保底");

  // 拆条池带 1 拍冷却：最近一拍刚拆条（kBurst=0）即使 rng=0 本拍也不连续触发；单条连拍后 kBurst=1 按 1c 抽签、kBurst=2 按 2c 抽签
  const split = [entry(longText, 60_000), entry(longText, 50_000)];
  const burstMidRng = solvePrdStep(0.35) * 1.5;
  assert.deepEqual(detectRhythmHints(split, NOW, { rng: () => 0, targets: { multiMsgRatio: 0.35 } }), [], "刚拆过条（kBurst=0）有 1 拍冷却");
  assert.deepEqual(detectRhythmHints([...split, entry(longText, 30_000)], NOW, { rng: () => burstMidRng, targets: { multiMsgRatio: 0.35 } }), [], "kBurst=1 概率仅 1c");
  assert.deepEqual(detectRhythmHints([...split, entry(longText, 30_000), entry(longText, 10_000)], NOW, { rng: () => burstMidRng, targets: { multiMsgRatio: 0.35 } }), [{ code: "style_hint_burst" }]);

  // renderRhythmHints：style_hint_tiny 按人格 tinyTokens 渲染例词；空数组降级 style_hint_tiny_plain
  assert.equal(
    renderRhythmHints([{ code: "style_hint_tiny" }], realMessages, { tinyTokens: ["知道了", "去睡"] })[0],
    "本拍极短回复：若发言只回 1–5 字，例如 「知道了」「去睡」，直接接词不造句。",
  );
  assert.equal(
    renderRhythmHints([{ code: "style_hint_tiny" }], realMessages, { tinyTokens: [] })[0],
    "本拍极短回复：若发言只回 1–5 字，直接接词不造句。",
  );
  assert.equal(
    renderRhythmHints([{ code: "style_hint_tiny" }], realMessages)[0],
    "本拍极短回复：若发言只回 1–5 字，直接接词不造句。",
  );
  // 拆条反向刹车：连续 ≥2 拍都拆发 ≥2 条气泡时直接产出 style_hint_single 并阻断 burst（tiny/short 仍优先于 single）
  const twoBurstBeats = [
    entry(longText, 90_000),
    entry(longText, 85_000),
    entry(longText, 20_000),
    entry(longText, 15_000),
  ];
  assert.deepEqual(
    detectRhythmHints(twoBurstBeats, NOW, { rng: () => 0, targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
    "连续 2 拍拆发 >=2 条应触发 style_hint_single 并阻断 burst",
  );
  // 滑窗超标刹车：即使交替 2-1-2 未连拆两拍，近 3 拍拆条占比 2/3 > 0.25 也必须触发 style_hint_single 并阻断 burst
  const alternatingBurstBeats = [
    entry(longText, 120_000),
    entry(longText, 115_000),
    entry(longText, 60_000),
    entry(longText, 20_000),
    entry(longText, 15_000),
  ];
  assert.deepEqual(
    detectRhythmHints(alternatingBurstBeats, NOW, { rng: () => 0, targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
    "滑窗拆条占比超标（2/3 > 0.25）即使非连续也应触发 style_hint_single 并阻断 burst",
  );
  // F-2fcdb64d9d8c：multiMsgRatio = 0 表示「禁拆条」，> 0 的写法会让 0 档刹车全部失效
  assert.deepEqual(
    detectRhythmHints(alternatingBurstBeats, NOW, { rng: () => 1, targets: { multiMsgRatio: 0 } }),
    [{ code: "style_hint_single" }],
    "normal 档 multiMsgRatio = 0：[拆, 单, 拆] 滑窗 2/3 超标必须触发 style_hint_single",
  );
  const singleNewestBurstOlder = [
    entry(longText, 120_000),
    entry(longText, 115_000),
    entry(longText, 60_000),
    entry(longText, 55_000),
    entry(longText, 15_000),
  ];
  assert.deepEqual(
    detectRhythmHints(singleNewestBurstOlder, NOW, { rng: () => 1, burstBrake: "strict", targets: { multiMsgRatio: 0 } }),
    [{ code: "style_hint_single" }],
    "strict 档 multiMsgRatio = 0：[单(最新), 拆, 拆] 滑窗超标必须触发 style_hint_single",
  );
  assert.deepEqual(
    detectRhythmHints(twoBurstBeats, NOW, { rng: () => 0, targets: { tinyRatio: 0.07, multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_tiny" }],
    "tiny 优先级高于 style_hint_single",
  );
  assert.deepEqual(
    detectRhythmHints(twoBurstBeats, NOW, { rng: () => 0, targets: { shortRatio: 0.25, multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_short" }],
    "short 优先级高于 style_hint_single",
  );
  assert.equal(
    renderRhythmHints([{ code: "style_hint_single" }], realMessages)[0],
    "本拍单气泡发送：同一话题在 replies 的 messages 里只发 1 条完整的话，不拆条。",
  );

  // 招牌词归零轻拉回：signatureRatio >= 0.15 且连续 4 拍零命中触发 style_hint_signature_dry 并带 tokens
  const fourPlainBeats = Array.from({ length: 4 }, (_, i) => entry(longText, 60_000 * (4 - i)));
  assert.deepEqual(
    detectRhythmHints(fourPlainBeats, NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { signatureRatio: 0.15 },
    }),
    [{ code: "style_hint_signature_dry", tokens: allow }],
  );
  // 不满 4 拍 / signatureRatio < 0.15 / allow 为空 均不触发
  assert.deepEqual(
    detectRhythmHints(fourPlainBeats.slice(1), NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { signatureRatio: 0.15 },
    }),
    [],
  );
  assert.deepEqual(
    detectRhythmHints(fourPlainBeats, NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { signatureRatio: 0.1 },
    }),
    [],
  );
  assert.deepEqual(
    detectRhythmHints(fourPlainBeats, NOW, {
      allowSignatureTokens: [],
      rng: () => 1,
      targets: { signatureRatio: 0.25 },
    }),
    [],
  );
  // 与 tiny 互斥
  assert.deepEqual(
    detectRhythmHints(fourPlainBeats, NOW, {
      allowSignatureTokens: allow,
      rng: () => 0,
      targets: { tinyRatio: 0.07, signatureRatio: 0.25 },
    }),
    [{ code: "style_hint_tiny" }],
  );
  assert.equal(
    renderRhythmHints([{ code: "style_hint_signature_dry", tokens: ["喵", "～"] }], realMessages)[0],
    "最近几拍口吻偏平，本拍自然带回你的标志口吻，例如 「喵」、「～」。",
  );

  // 连说软刹 renderStreakBrakeHint：默认 limit=3（<3 返回 undefined，>=3 渲染 count）
  assert.equal(renderStreakBrakeHint(0, realMessages), undefined);
  assert.equal(renderStreakBrakeHint(1, realMessages), undefined);
  assert.equal(renderStreakBrakeHint(2, realMessages), undefined);
  assert.equal(
    renderStreakBrakeHint(3, realMessages),
    "你已连续插话 3 拍，本拍优先输出 [潜水] 留白，除非有人直接叫你或紧接你刚才的话茬。",
  );
  assert.equal(computeEffectiveStreakLimit(3, 0), 3);
  assert.equal(computeEffectiveStreakLimit(1, -3), 1);
  assert.equal(computeEffectiveStreakLimit(undefined, 1), 4);
  assert.ok(renderStreakBrakeHint(2, realMessages, 2)?.includes("2"));

  // 接线守卫：rounds.ts 仅在自由拍（!burst.mustAnswer 与 submitShardRound）注入连说软刹，@ 必答轮绝不注入
  const roundsSrc = readFileSync(fileURLToPath(new URL("../src/app/rounds.ts", import.meta.url)), "utf8");
  assert.equal((roundsSrc.match(/renderStreakBrakeHint\(/g) ?? []).length, 2, "flushBurst 自由拍与 submitShardRound 两处");
  assert.match(roundsSrc, /!burst\.mustAnswer[\s\S]{0,120}renderStreakBrakeHint\(/, "flushBurst 必须仅在 !burst.mustAnswer 时注入连说刹车");
  // F-b16ebc9d0aff：命中连说软刹的那一拍不得再并发追加表情/语音轻推（否则同段同时要求 [潜水] 与配 say_meme），也不空耗 recordMemeDryHint
  assert.equal(
    (roundsSrc.match(/streakBraked \? hostStyleLines : appendExpressionHints\(/g) ?? []).length,
    2,
    "flushBurst 与 submitShardRound 两处 appendExpressionHints 必须受 streakBraked 短路",
  );
  assert.equal((roundsSrc.match(/streakBraked = streakLine !== undefined;/g) ?? []).length, 2, "两处均记录 streakBraked");
  assert.match(roundsSrc, /skipLengthHints:\s*burst\.mustAnswer/, "flushBurst 必须对 @ 必答轮传 skipLengthHints: burst.mustAnswer");
  assert.match(roundsSrc, /hostStyleTailLines/, "flushBurst / submitShardRound 必须经 hostStyleTailLines 透传动态尾注");

  // 互斥与共存：tiny 触发时绝不同时禁招牌词；short 不再屏蔽招牌词抑制；burst 触发时可与 signature 共存并被 stripHostRecallTail 整段剥离
  const twoSigLong = [entry(`${longText}喵`, 60_000), entry(`${longText}喵`, 10_000)];
  assert.deepEqual(
    detectRhythmHints(twoSigLong, NOW, { allowSignatureTokens: allow, rng: () => 0 }),
    [{ code: "style_hint_tiny" }],
    "tiny 触发时互斥跳过 style_hint_signature",
  );
  assert.deepEqual(
    detectRhythmHints(twoSigLong, NOW, { allowSignatureTokens: allow, rng: () => 0, targets: { shortRatio: 0.25 } }),
    [{ code: "style_hint_signature", tokens: ["喵"] }, { code: "style_hint_short" }],
    "short 不再屏蔽 style_hint_signature",
  );
  const both = detectRhythmHints(twoSigLong, NOW, {
    allowSignatureTokens: allow,
    rng: () => 0,
    targets: { multiMsgRatio: 0.35 },
  });
  assert.deepEqual(both, [{ code: "style_hint_signature", tokens: ["喵"] }, { code: "style_hint_burst" }]);
  const renderedBoth = renderRhythmHints(both, realMessages);
  assert.equal(renderedBoth.length, 2);
  assert.ok(renderedBoth[0]!.includes("喵"), renderedBoth[0]);
  let tail: string | undefined;
  for (const line of renderedBoth) tail = appendHostTailLine(tail, line, realMessages["engage_policy_header"] ?? "[群聊旁听状态]");
  assert.equal(
    stripHostRecallTail(`> 消息起始\n[m:1] 甲(1): 嗨\n> 消息结束\n\n${tail}`),
    "> 消息起始\n[m:1] 甲(1): 嗨\n> 消息结束",
  );
});

test("detectRhythmHints: 跨话题单气泡按 replyGroup 区分，不误判 burst 或触发 style_hint_single", () => {
  const longText = "今天天气真不错大家准备去哪里玩啊";
  // 连续 2 拍每拍 2 条不同 replyGroup（跨话题各发 1 条）→ 不算 burst，不触发 style_hint_single
  const crossTopic = [
    { text: `${longText}一`, at: NOW - 60_000, replyGroup: "c1:0" },
    { text: `${longText}二`, at: NOW - 60_000, replyGroup: "c1:1" },
    { text: `${longText}三`, at: NOW - 10_000, replyGroup: "c2:0" },
    { text: `${longText}四`, at: NOW - 10_000, replyGroup: "c2:1" },
  ];
  assert.deepEqual(
    detectRhythmHints(crossTopic, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 } }),
    [],
    "跨话题各发 1 条不应被误判为连续 burst",
  );

  // 连续 2 拍每拍同一 replyGroup 含 >=2 条 → 真 burst，触发 style_hint_single
  const sameGroupBurst = [
    { text: `${longText}一`, at: NOW - 60_000, replyGroup: "c1:0" },
    { text: `${longText}二`, at: NOW - 60_000, replyGroup: "c1:0" },
    { text: `${longText}三`, at: NOW - 10_000, replyGroup: "c2:0" },
    { text: `${longText}四`, at: NOW - 10_000, replyGroup: "c2:0" },
  ];
  assert.deepEqual(
    detectRhythmHints(sameGroupBurst, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
  );

  // 兼容无 replyGroup 的旧条目：同拍 >=2 条仍算 burst
  const legacyBurst = [
    { text: `${longText}一`, at: NOW - 60_000 },
    { text: `${longText}二`, at: NOW - 60_000 },
    { text: `${longText}三`, at: NOW - 10_000 },
    { text: `${longText}四`, at: NOW - 10_000 },
  ];
  assert.deepEqual(
    detectRhythmHints(legacyBurst, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
  );
});

test("detectRhythmHints：主动池跨拍冷却（抽签前过滤不饿死）、抑制刹车新拍立即复刹、burstBrake 三档与 energy_dry 互斥", () => {
  const longText = "今天天气真不错大家准备去哪里玩啊";
  const allow = ["喵", "～"];

  // 1) 主动池跨拍冷却 + 抽签前过滤
  const oneLong = [entry(longText, 10_000)];
  const coolingShort = new Map([["style_hint_short" as const, { tickSeq: 10 }]]);
  assert.deepEqual(
    detectRhythmHints(oneLong, NOW, {
      rng: () => 0,
      targets: { shortRatio: 0.25, multiMsgRatio: 0.25 },
      cooldown: { tickSeq: 11, cooldownTicks: 2, lastHints: coolingShort },
    }),
    [{ code: "style_hint_burst" }],
    "short 冷却中应在抽签前过滤，不饿死后续 burst 池",
  );
  assert.deepEqual(
    detectRhythmHints(oneLong, NOW, {
      rng: () => 0,
      targets: { shortRatio: 0.25 },
      cooldown: { tickSeq: 12, cooldownTicks: 2, lastHints: coolingShort },
    }),
    [],
    "tickSeq 12 - 10 <= 2 仍在冷却期内",
  );
  assert.deepEqual(
    detectRhythmHints(oneLong, NOW, {
      rng: () => 0,
      targets: { shortRatio: 0.25 },
      cooldown: { tickSeq: 13, cooldownTicks: 2, lastHints: coolingShort },
    }),
    [{ code: "style_hint_short" }],
    "tickSeq 13 - 10 > 2 恢复允许",
  );

  // 2) burstBrake 三档（off / normal / strict）与 strict 超集性质
  const oneBurst = [
    { text: `${longText}一`, at: NOW - 10_000, beatId: "b1", replyGroup: "c1:0" },
    { text: `${longText}二`, at: NOW - 10_000, beatId: "b1", replyGroup: "c1:0" },
  ];
  const threeBurst = [
    { text: `${longText}1`, at: NOW - 120_000, beatId: "b1", replyGroup: "c1:0" },
    { text: `${longText}2`, at: NOW - 120_000, beatId: "b1", replyGroup: "c1:0" },
    { text: `${longText}3`, at: NOW - 60_000, beatId: "b2", replyGroup: "c2:0" },
    { text: `${longText}4`, at: NOW - 60_000, beatId: "b2", replyGroup: "c2:0" },
    { text: `${longText}5`, at: NOW - 10_000, beatId: "b3", replyGroup: "c3:0" },
    { text: `${longText}6`, at: NOW - 10_000, beatId: "b3", replyGroup: "c3:0" },
  ];
  assert.deepEqual(
    detectRhythmHints(threeBurst, NOW, { rng: () => 1, burstBrake: "off", targets: { multiMsgRatio: 0.25 } }),
    [],
    "off 档连拆 3 拍不出 style_hint_single",
  );
  assert.deepEqual(
    detectRhythmHints(oneBurst, NOW, { rng: () => 1, burstBrake: "normal", targets: { multiMsgRatio: 0.25 } }),
    [],
    "normal 档仅拆 1 拍不出 style_hint_single",
  );
  assert.deepEqual(
    detectRhythmHints(oneBurst, NOW, { rng: () => 1, burstBrake: "strict", targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
    "strict 档首拍拆条即刹",
  );
  assert.deepEqual(
    detectRhythmHints(oneBurst, NOW, { rng: () => 1, burstBrake: "strict", targets: { multiMsgRatio: 0 } }),
    [{ code: "style_hint_single" }],
    "strict 档兼容 multiMsgRatio === 0",
  );
  const fourOfFiveBurst = [
    { text: `${longText}0`, at: NOW - 240_000, beatId: "b0" },
    ...threeBurst,
    { text: `${longText}7`, at: NOW - 5_000, beatId: "b4", replyGroup: "c4:0" },
    { text: `${longText}8`, at: NOW - 5_000, beatId: "b4", replyGroup: "c4:0" },
  ];
  assert.deepEqual(
    detectRhythmHints(fourOfFiveBurst, NOW, { rng: () => 1, burstBrake: "strict", targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
    "strict 档是 normal 超集",
  );

  // 3) 抑制刹车冷却区分「无新出站拍」vs「新违规出站拍」
  assert.equal(latestBeatKeyOf(oneBurst, NOW), "b1");
  assert.deepEqual(
    detectRhythmHints(oneBurst, NOW, {
      rng: () => 1,
      burstBrake: "strict",
      targets: { multiMsgRatio: 0.25 },
      cooldown: {
        tickSeq: 6,
        cooldownTicks: 2,
        lastHints: new Map([["style_hint_single", { tickSeq: 5, lastBeatKey: "b1" }]]),
      },
    }),
    [],
    "无新出站拍（潜水）时冷却跳过",
  );
  assert.deepEqual(
    detectRhythmHints(oneBurst, NOW, {
      rng: () => 1,
      burstBrake: "strict",
      targets: { multiMsgRatio: 0.25 },
      cooldown: {
        tickSeq: 6,
        cooldownTicks: 2,
        lastHints: new Map([["style_hint_single", { tickSeq: 5, lastBeatKey: "b0" }]]),
      },
    }),
    [{ code: "style_hint_single" }],
    "出现新违规出站拍 b1 时无视冷却立即复刹",
  );
  // 3b) F-9111e1992a2f：刹车后模型遵从发出合规单气泡新拍 → 滑窗占比未降回前不得无冷却连刹；新拍仍拆条才立即复刹
  const brakeRec = { tickSeq: 5, lastBeatKey: "b1" };
  const cooled = { tickSeq: 6, cooldownTicks: 2, lastHints: new Map([["style_hint_single", brakeRec]]) };
  const beatEntry = (beatId: string, agoMs: number) => ({ text: longText, at: NOW - agoMs, beatId });
  const twoSplitOneSingle = [beatEntry("b0", 120_000), beatEntry("b0", 115_000), beatEntry("b1", 60_000), beatEntry("b2", 20_000), beatEntry("b2", 15_000)];
  const alternatingThenCompliant = [...twoSplitOneSingle, beatEntry("b3", 5_000)];
  const alternatingThenBurst = [...twoSplitOneSingle, beatEntry("b3", 6_000), beatEntry("b3", 5_000)];
  assert.deepEqual(
    detectRhythmHints(alternatingThenCompliant, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 }, cooldown: cooled }),
    [],
    "新拍合规单气泡：滑窗仍超标但无新违规，冷却窗口内跳过",
  );
  assert.deepEqual(
    detectRhythmHints(alternatingThenCompliant, NOW, { rng: () => 1, burstBrake: "strict", targets: { multiMsgRatio: 0.25 }, cooldown: cooled }),
    [],
    "strict 档新拍合规单气泡同样受冷却跳过",
  );
  assert.deepEqual(
    detectRhythmHints(alternatingThenBurst, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 }, cooldown: cooled }),
    [{ code: "style_hint_single" }],
    "新拍仍拆条：无视冷却立即复刹",
  );
  assert.deepEqual(
    detectRhythmHints(alternatingThenCompliant, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 }, cooldown: { ...cooled, tickSeq: 8 } }),
    [{ code: "style_hint_single" }],
    "冷却窗口（2 拍）过后滑窗仍超标照常再刹",
  );
  // signature 抑制刹车同口径：上一拍 b1 已因连续命中招牌词被刹，新拍 b2 不带招牌词则不再连刹
  const sigBrakeCooldown = {
    tickSeq: 6,
    cooldownTicks: 2,
    lastHints: new Map([["style_hint_signature", { tickSeq: 5, lastBeatKey: "b1" }]]),
  };
  const sigThenClean = [
    { text: `${longText}喵`, at: NOW - 60_000, beatId: "b0" },
    { text: `${longText}喵`, at: NOW - 30_000, beatId: "b1" },
    { text: longText, at: NOW - 5_000, beatId: "b2" },
  ];
  assert.deepEqual(
    detectRhythmHints(sigThenClean, NOW, { allowSignatureTokens: allow, rng: () => 1, cooldown: sigBrakeCooldown }),
    [],
    "新拍不带招牌词：signature 刹车受冷却跳过",
  );
  const sigThenSig = [
    { text: `${longText}喵`, at: NOW - 60_000, beatId: "b0" },
    { text: `${longText}喵`, at: NOW - 30_000, beatId: "b1" },
    { text: `${longText}喵`, at: NOW - 5_000, beatId: "b2" },
  ];
  assert.deepEqual(
    detectRhythmHints(sigThenSig, NOW, { allowSignatureTokens: allow, rng: () => 1, cooldown: sigBrakeCooldown }),
    [{ code: "style_hint_signature", tokens: ["喵"] }],
    "新拍仍连续命中招牌词：无视冷却立即复刹",
  );

  // 4) signature_dry 与 energy_dry 互斥及 tiny 屏蔽
  const fourPlain = Array.from({ length: 4 }, (_, i) => entry(longText, 60_000 * (4 - i)));
  assert.deepEqual(
    detectRhythmHints(fourPlain, NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { energyRatio: 0.3 },
    }),
    [{ code: "style_hint_energy_dry" }],
  );
  assert.deepEqual(
    detectRhythmHints(fourPlain, NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { energyRatio: 0.12 },
    }),
    [],
  );
  assert.deepEqual(
    detectRhythmHints(fourPlain, NOW, {
      allowSignatureTokens: allow,
      rng: () => 1,
      targets: { signatureRatio: 0.25, energyRatio: 0.3 },
    }),
    [{ code: "style_hint_signature_dry", tokens: allow }],
    "signature_dry 与 energy_dry 同时满足时优先 signature_dry 且仅出 1 条",
  );
  assert.deepEqual(
    detectRhythmHints(fourPlain, NOW, {
      allowSignatureTokens: allow,
      rng: () => 0,
      targets: { tinyRatio: 0.07, signatureRatio: 0.25, energyRatio: 0.3 },
    }),
    [{ code: "style_hint_tiny" }],
    "tiny 屏蔽 signature_dry 与 energy_dry",
  );
});

test("isMultiTopicShard: 收紧阈值（>=2 拍外引用 / >=3 人且 >=4 条 / >=2 人且 >=3 条且跨 >=120s）", () => {
  // 单人连发 4 条（含 number/string userId 混用）→ false
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: 10001, at: 1_000 },
      { messageId: 2, userId: "10001", at: 2_000 },
      { messageId: 3, userId: " 10001 ", at: 3_000 },
      { messageId: 4, userId: "10001", at: 150_000 },
    ]),
    false,
  );
  // 2 人各发 1 条且间隔 < 120s、无 >=2 拍外引用 → false
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 20_000 },
    ]),
    false,
  );
  // 同拍双人接龙：甲回复拍外 100，乙回复拍内 101 → 拍外去重后仅 1 个目标 → false
  assert.equal(
    isMultiTopicShard([
      { messageId: 101, userId: "10001", replyIds: ["100"], at: 1_000 },
      { messageId: 102, userId: "10002", replyIds: ["101"], at: 5_000 },
    ]),
    false,
  );
  // 2 人发 3 条且 < 120s、无 >=2 拍外引用 → false
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 2_000 },
      { messageId: 3, userId: "10001", at: 3_000 },
    ]),
    false,
  );
  // 2 人各发 1 条跨 150s（items.length < 3）→ false
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 151_000 },
    ]),
    false,
  );
  // 2 人 3 条且跨 >= 120s → true
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 2_000 },
      { messageId: 3, userId: "10001", at: 122_000 },
    ]),
    true,
  );
  // 3 人各 1 条 → false；3 人 4 条 → true
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 2_000 },
      { messageId: 3, userId: "10003", at: 3_000 },
    ]),
    false,
  );
  assert.equal(
    isMultiTopicShard([
      { messageId: 1, userId: "10001", at: 1_000 },
      { messageId: 2, userId: "10002", at: 2_000 },
      { messageId: 3, userId: "10003", at: 3_000 },
      { messageId: 4, userId: "10001", at: 4_000 },
    ]),
    true,
  );
  // 2 人各发 1 条且指向 2 个不同拍外 replyIds → true
  assert.equal(
    isMultiTopicShard([
      { messageId: 101, userId: "10001", replyIds: ["100"], at: 1_000 },
      { messageId: 102, userId: "10002", replyIds: ["200"], at: 5_000 },
    ]),
    true,
  );
});

test("wrapSystemReminder / appendHostTailLine 空头抛错 / skipLengthHints / 反训练坑文案守卫", () => {
  assert.equal(SYSTEM_REMINDER_OPEN, "<system-reminder>");
  assert.equal(SYSTEM_REMINDER_CLOSE, "</system-reminder>");
  assert.equal(
    wrapSystemReminder(["行1", "", "  行2  "], { kind: "style", id: "a1b2" }),
    '<system-reminder kind="style" id="a1b2">\n行1\n行2\n</system-reminder>',
  );
  assert.equal(wrapSystemReminder(["", "   "], { kind: "style" }), "");
  assert.equal(wrapSystemReminder("单行"), "<system-reminder>\n单行\n</system-reminder>");

  assert.throws(() => appendHostTailLine(undefined, "内容", ""), /header/);
  const normalized = appendHostTailLine("<system-reminder>\n旧行", "新行", "<system-reminder>", "</system-reminder>");
  assert.equal(normalized, "<system-reminder>\n旧行\n新行\n</system-reminder>");
  assert.equal((normalized?.match(/<system-reminder>/g) ?? []).length, 1);

  const longText = "我刚刚看了一下这段代码感觉整体思路还挺清晰的不过细节还能再压短";
  const fourLong = [240_000, 180_000, 120_000, 60_000].map((at) => entry(longText, at));
  assert.deepEqual(
    detectRhythmHints(fourLong, NOW, { rng: () => 0, skipLengthHints: true, targets: { tinyRatio: 0.07, shortRatio: 0.25 } }),
    [],
    "skipLengthHints=true 时跳过 style_hint_tiny 与 style_hint_short",
  );
  assert.deepEqual(
    detectRhythmHints(fourLong, NOW, { rng: () => 0, skipLengthHints: true }),
    [{ code: "style_hint_burst" }],
    "skipLengthHints=true 时不影响 style_hint_burst",
  );
  assert.deepEqual(
    detectRhythmHints([entry(`${longText}喵`, 60_000), entry(`${longText}喵`, 10_000)], NOW, {
      allowSignatureTokens: ["喵"],
      rng: () => 0,
      skipLengthHints: true,
      targets: { tinyRatio: 0.07, shortRatio: 0.25 },
    }),
    [{ code: "style_hint_signature", tokens: ["喵"] }],
    "skipLengthHints=true 时仍保留招牌词检查",
  );

  const realMessages = loadPrompts(fileURLToPath(new URL("../prompt", import.meta.url))).messages;
  assert.equal(realMessages["engage_policy_header"], undefined, "engage_policy_header 应已删除");
  for (const key of Object.keys(realMessages)) {
    if (key.startsWith("style_hint_") || key.startsWith("engage_policy_")) {
      const val = realMessages[key] ?? "";
      assert.doesNotMatch(val, /[（）()]/, `${key} 不得含中英文圆括号：${val}`);
    }
  }
  assert.ok(!realMessages["style_hint_dash"]?.includes("句号"), "style_hint_dash 不应提及句号");
  assert.match(realMessages["style_hint_short"] ?? "", /[89] 字以内|10 字以内/, "style_hint_short 应明确短句字数硬上限");
  assert.ok(realMessages["style_hint_energy_dry"]?.includes("感叹") && realMessages["style_hint_energy_dry"]?.includes("笑声"));
  assert.match(renderRhythmHints([{ code: "style_hint_signature", tokens: ["喵", "～"] }], realMessages)[0] ?? "", /「喵」、「～」/);
});

test("groupIntoBeats / latestBurstOf: 相邻两条均有不同 beatId 时即使间隔<=15s也不得折成单拍", () => {
  const longText = "今天天气真不错大家准备去哪里玩啊";
  // 间隔仅 10s（<= 15s），但 beatId 分别为 r1 与 r2 → 两拍各自 burst，必须触发 style_hint_single
  const closeDifferentBeats = [
    { text: `${longText}一`, at: NOW - 15_000, replyGroup: "c1:0", beatId: "r1" },
    { text: `${longText}二`, at: NOW - 15_000, replyGroup: "c1:0", beatId: "r1" },
    { text: `${longText}三`, at: NOW - 5_000, replyGroup: "c2:0", beatId: "r2" },
    { text: `${longText}四`, at: NOW - 5_000, replyGroup: "c2:0", beatId: "r2" },
  ];
  assert.deepEqual(
    detectRhythmHints(closeDifferentBeats, NOW, { rng: () => 1, targets: { multiMsgRatio: 0.25 } }),
    [{ code: "style_hint_single" }],
  );

  // latestBurstOf 不应跨 beatId 吸附上一拍的强套话
  const clichePrevBeat = [
    { text: "行，我认了", at: NOW - 15_000, beatId: "r1" },
    { text: "今天天气不错", at: NOW - 5_000, beatId: "r2" },
  ];
  assert.equal(detectStyleHint(clichePrevBeat, NOW), null, "上一拍(r1)强套话不得在间隔<=15s时跨拍吸附进 r2");
});

test("detectRhythmHints / latestBeatKeyOf: 按说话条数回看（不按 2 小时清零），跨数小时/跨天照常累积 kTiny 与 kEnergy", () => {
  const longText = "今天天气真不错大家准备去哪里玩啊";
  // 每拍间隔 5 小时（全部早于 2 小时窗口之外），模拟低频群跨两天连说 5 拍长句零感叹
  const sparseBeats = Array.from({ length: 5 }, (_, i) => ({
    text: `${longText}${i}`,
    at: NOW - (5 - i) * 5 * 3600_000,
    beatId: `sparse-${i}`,
  }));
  assert.equal(latestBeatKeyOf(sparseBeats, NOW), "sparse-4", "latestBeatKeyOf 跨小时同样命中最近合格拍");
  assert.deepEqual(
    detectRhythmHints(sparseBeats, NOW, { rng: () => 0, targets: { tinyRatio: 0.07 } }),
    [{ code: "style_hint_tiny" }],
    "跨多小时无 2h 清零，kTiny=5 时照常可触发 style_hint_tiny",
  );
  assert.deepEqual(
    detectRhythmHints(sparseBeats, NOW, { rng: () => 1, targets: { energyRatio: 0.25 } }),
    [{ code: "style_hint_energy_dry" }],
    "跨多小时连说 5 拍平句照常触发 style_hint_energy_dry",
  );
});

test("detectStyleHint: 过度显式回指/垫词（倒是/这句/这话/这题/这标题）按弱口癖处理，单次放行、累计>=2触发", () => {
  assert.equal(detectStyleHint([entry("这句说得对", 1_000)], NOW), null, "单次出现不误报");
  assert.deepEqual(
    detectStyleHint([entry("这句属实扎心", 30_000), entry("这句说得对", 1_000)], NOW),
    { code: "style_hint_cliche", token: "这句" },
  );
  assert.deepEqual(
    detectStyleHint([entry("这账倒是不亏", 30_000), entry("这点倒是真的", 1_000)], NOW),
    { code: "style_hint_cliche", token: "倒是" },
  );
});
