/**
 * engage.md 简化解析（`parseEngageDoc` / `personaSignatureTokensOf`）与原声样板库（`parsePersonaExamples` / `pickVoiceExamples`）单测。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectFishEightLegged, detectForcedMetaphor } from "../src/egress/rhetoric.ts";
import {
  DEFAULT_STREAK_LIMIT,
  LONG_MSG_THRESHOLD_CHARS,
  SHORT_MSG_THRESHOLD_CHARS,
  TINY_MSG_THRESHOLD_CHARS,
  VOICE_LENGTH_TIERS,
  hasEmotionalEnergy,
  hasSoftParticle,
  loadPrompts,
  parseEngageDoc,
  parsePersonaExamples,
  personaEngageOf,
  personaSignatureTokensOf,
  personaStyleProfileOf,
  personaTinyTokensOf,
  pickVoiceExamples,
} from "../src/prompt/index.ts";
import { REPO_ROOT } from "../src/paths.ts";

const PROMPTS = join(REPO_ROOT, "prompt");

const FRONT = [
  "length_p50: 16",
  "long_ratio: 0.15",
  "react_ratio: 0.30",
  "ask_ratio: 0.20",
  "chime_ratio: 0.25",
  "riff_ratio: 0.20",
  "answer_ratio: 0.05",
  "signature_ratio: 0.20",
  "signature_tokens: 哼, 本鱼",
].join("\n");

test("parseEngageDoc：无 frontmatter 向后兼容返回空 signatureTokens / tinyTokens；空文档抛错", () => {
  assert.deepEqual(parseEngageDoc("开口分寸：有话头就接。", "x.md"), { body: "开口分寸：有话头就接。", signatureTokens: [], tinyTokens: [] });
  assert.deepEqual(parseEngageDoc("\n\n  开口分寸：有话头就接。  \n", "x.md"), { body: "开口分寸：有话头就接。", signatureTokens: [], tinyTokens: [] });
  assert.throws(() => parseEngageDoc("   \n\t\n", "personas/X/engage.md"), /personas\/X\/engage\.md 没有正文/);
  const hr = "第一行\n---\n第二行";
  assert.deepEqual(parseEngageDoc(hr, "x.md"), { body: hr, signatureTokens: [], tinyTokens: [] });
});

test("parseEngageDoc：解析观测目标与 signature_tokens / tiny_tokens，宽容忽略已退役 move 比例与未知旧键", () => {
  const parsed = parseEngageDoc(`---\n${FRONT}\n---\n\n鲸鱼娘的开口分寸：\n- 有话头就接\n`, "personas/鲸鱼娘/engage.md");
  assert.equal(parsed.body, "鲸鱼娘的开口分寸：\n- 有话头就接");
  assert.equal(parsed.body.includes("---"), false, "frontmatter 绝不进正文");
  assert.deepEqual(parsed.signatureTokens, ["哼", "本鱼"]);
  assert.deepEqual(parsed.tinyTokens, []);
  assert.deepEqual(parsed.profile, { lengthP50: 16, longRatio: 0.15, signatureRatio: 0.2, signatureTokens: ["哼", "本鱼"] });

  const onlySig = parseEngageDoc("---\nsignature_tokens: ♪, ～ ,~，哈基米,哈基米\n---\n正文", "x.md");
  assert.deepEqual(onlySig, { body: "正文", signatureTokens: ["♪", "～", "哈基米"], tinyTokens: [] });

  const onlyTiny = parseEngageDoc("---\ntiny_tokens: 哼, 才不是, 哼\n---\n正文", "x.md");
  assert.deepEqual(onlyTiny, { body: "正文", signatureTokens: [], tinyTokens: ["哼", "才不是"] });
  assert.throws(
    () => parseEngageDoc(`---\ntiny_tokens: ${Array.from({ length: 13 }, (_, i) => `词${i}`).join(",")}\n---\n正文`, "x.md"),
    /tiny_tokens 最多 12 个，收到 13 个/,
  );

  const withAlias = parseEngageDoc("---\nmulti_ratio: 0.40\nfoo: bar\n---\n正文", "x.md");
  assert.deepEqual(withAlias.profile, { multiMsgRatio: 0.4, signatureTokens: [] });

  assert.deepEqual(parseEngageDoc("---\nsignature_tokens:  , ， \n---\n正文", "x.md").signatureTokens, []);
  assert.equal(parseEngageDoc(`---\nsignature_tokens: ${Array.from({ length: 12 }, (_, i) => `词${i}`).join(",")}\n---\n正文`, "x.md").signatureTokens.length, 12);
  assert.throws(
    () => parseEngageDoc(`---\nsignature_tokens: ${Array.from({ length: 13 }, (_, i) => `词${i}`).join(",")}\n---\n正文`, "x.md"),
    /signature_tokens 最多 12 个，收到 13 个/,
  );
  assert.throws(() => parseEngageDoc("---\nlength_p50: 200\n---\n正文", "x.md"), /length_p50/);
  assert.throws(() => parseEngageDoc("---\nlong_ratio: 1.5\n---\n正文", "x.md"), /long_ratio/);
});

test("parseEngageDoc：空行与 # 注释忽略；CRLF 兼容；BOM 兼容", () => {
  const crlf = `\uFEFF---\r\n# 招牌词\r\n\r\n${FRONT.replace(/\n/g, "\r\n")}\r\n---\r\n正文\r\n`;
  const parsed = parseEngageDoc(crlf, "x.md");
  assert.equal(parsed.body, "正文");
  assert.deepEqual(parsed.signatureTokens, ["哼", "本鱼"]);
});

test("parseEngageDoc：缺闭合 / 剥离后无正文 / 重复 signature_tokens 一律抛错并带 sourceLabel", () => {
  const label = "personas/测试人格/engage.md";
  assert.throws(() => parseEngageDoc("---\nsignature_tokens: 哼\nsignature_tokens: 本鱼\n---\n正文", label), /键重复：「signature_tokens」/);
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\n正文没有闭合`, label), /缺少闭合 ---/);
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\n---\n\n   \n`, label), /剥离 frontmatter 后没有正文/);
});

test("parsePersonaExamples 与 pickVoiceExamples：二维原声矩阵强校验、轮换去重与同档回退", () => {
  assert.deepEqual(VOICE_LENGTH_TIERS, ["tiny", "micro", "single", "burst", "warm"]);
  assert.equal(TINY_MSG_THRESHOLD_CHARS, 5);
  assert.equal(SHORT_MSG_THRESHOLD_CHARS, 10);
  assert.equal(LONG_MSG_THRESHOLD_CHARS, 28);
  const label = "personas/试作/examples.md";
  const doc = [
    "# 试作原声样板",
    "<!-- 单行注释允许 -->",
    "",
    "## tiny · react",
    "- ？",
    "- 散了散了",
    "",
    "## micro · react",
    "- ……倒也是",
    "- 「诶慢着」",
    "",
    "## single · chime",
    "- 换我大概也会先存个档再试",
    "",
    "## burst · ask",
    "- 「诶，慢着」→「后来呢」",
    "- 先等下 -> 你这是在哪个界面看到的",
    "",
    "## warm · answer",
    "- 我刚试着捋了一下这个报错，大概率不是你参数传错了，而是上游缓存把旧状态留了下来，清掉重跑一次看看会不会好转。",
  ].join("\n");

  const matrix = parsePersonaExamples(doc, label);
  assert.equal(matrix.entries.length, 8);
  assert.equal(matrix.byTierMove["burst:ask"]?.[0]?.bubbles.join("|"), "诶，慢着|后来呢");
  const p1 = pickVoiceExamples(matrix, "burst", "ask");
  assert.deepEqual(p1.formatted, ["「诶，慢着」 → 「后来呢」", "「先等下」 → 「你这是在哪个界面看到的」"]);
  assert.throws(() => parsePersonaExamples("## tiny · react\n- 这句六个字啦", label), /personas\/试作\/examples\.md/);
});

test("10 份真实 engage.md：全部合法、personaEngageOf 正文不含 frontmatter、personaSignatureTokensOf 逐个可取且回退默认", () => {
  const prompts = loadPrompts(PROMPTS);
  const names = ["默认", ...Object.keys(prompts.personas)];
  assert.equal(names.length, 10);
  for (const name of names) {
    const engage = personaEngageOf(prompts, name);
    assert.equal(engage.startsWith("---"), false, `${name}：frontmatter 绝不进正文`);
    assert.equal(engage.includes("length_p50"), false, `${name}：原始数字绝不进正文`);
    assert.doesNotMatch(engage, /\{\{/, `${name}：正文不得残留模板变量`);
  }
  const expectedTokens: Record<string, string[]> = {
    鲸鱼娘: ["哼", "本鱼"],
    爱莉希雅: ["♪", "～", "哎呀", "哦", "对不对", "不是吗", "嗯哼", "好啦"],
    grok: ["卧槽", "妈的", "草", "老娘"],
    凯尔希: [],
    昔涟: ["♪", "人家", "伙伴", "嘻", "锵锵", "呀"],
    长征机: ["征酱"],
    qwen: ["本小姐", "小千千", "呀", "哟"],
    claude: [],
    gemini: ["～", "喵", "诶", "嘿嘿", "哼哼"],
    默认: ["本鱼"],
  };
  for (const [name, tokens] of Object.entries(expectedTokens)) {
    assert.deepEqual(personaSignatureTokensOf(prompts, name), tokens, `${name} 的 signature_tokens`);
    const profile = personaStyleProfileOf(prompts, name);
    assert.ok(profile?.lengthP50 !== undefined && profile.longRatio !== undefined, `${name} 应保留观测目标`);
  }
  const expectedTinyTokens: Record<string, string[]> = {
    默认: ["？", "行吧", "离谱", "笑死", "懂了"],
    claude: ["确实", "慢着", "不太像", "懂了", "倒也是"],
    gemini: ["？", "诶？", "想得美", "真假的", "才没有"],
    grok: ["就这？", "真假的", "离谱", "草", "卧槽"],
    qwen: ["倒也是", "慢着", "后来呢？", "行吧", "哟"],
    凯尔希: ["知道了", "去睡", "办完了", "没必要", "不成立"],
    昔涟: ["嘻", "锵锵！", "催更！", "记下了", "真巧", "好呀"],
    爱莉希雅: ["对不对？", "夸夸你哦", "真的呀？", "哎呀", "嗯哼", "好啦"],
    长征机: ["确实", "懂了", "行吧", "涉密", "原来如此"],
    鲸鱼娘: ["哼", "才不是", "勉强", "算你识相", "懂了"],
  };
  for (const [name, tokens] of Object.entries(expectedTinyTokens)) {
    assert.deepEqual(personaTinyTokensOf(prompts, name), tokens, `${name} 的 tiny_tokens`);
  }
  assert.deepEqual(personaTinyTokensOf(prompts, "不存在的人格"), personaTinyTokensOf(prompts, "默认"));
  assert.deepEqual(personaTinyTokensOf(prompts), personaTinyTokensOf(prompts, "默认"));
  assert.deepEqual(personaTinyTokensOf({} as never), []);
  for (const [personaName, book] of Object.entries(prompts.personas)) {
    const matrix = book.examples;
    if (!matrix) continue;
    for (const entry of matrix.entries) {
      for (const bubble of entry.bubbles) {
        assert.equal(detectForcedMetaphor(bubble), null, `${personaName}/examples.md 含比喻自污染：${bubble}`);
        assert.equal(detectFishEightLegged(bubble), null, `${personaName}/examples.md 含鱼八股自污染：${bubble}`);
      }
    }
  }
  assert.deepEqual(personaSignatureTokensOf(prompts, "不存在的人格"), personaSignatureTokensOf(prompts, "默认"));
  assert.deepEqual(personaSignatureTokensOf(prompts), personaSignatureTokensOf(prompts, "默认"));
  assert.deepEqual(personaSignatureTokensOf({} as never), []);

  // 4 维新增参数：全部 9 份 engage.md 均已声明且区分度合理
  for (const name of names) {
    const profile = personaStyleProfileOf(prompts, name);
    assert.ok(profile?.energyRatio !== undefined, `${name} 缺 energyRatio`);
    assert.ok(profile?.particleRatio !== undefined, `${name} 缺 particleRatio`);
    assert.ok(profile?.speakRate !== undefined, `${name} 缺 speakRate`);
    assert.ok(profile?.streakLimit !== undefined, `${name} 缺 streakLimit`);
  }
  const gem = personaStyleProfileOf(prompts, "gemini")!;
  const cla = personaStyleProfileOf(prompts, "claude")!;
  const kal = personaStyleProfileOf(prompts, "凯尔希")!;
  assert.ok(gem.energyRatio! > cla.energyRatio! && cla.energyRatio! > kal.energyRatio!);
  assert.ok(gem.streakLimit! > kal.streakLimit!);
});

test("parseEngageDoc：4 维新字段解析校验（energy_ratio / particle_ratio / speak_rate / streak_limit）", () => {
  assert.equal(DEFAULT_STREAK_LIMIT, 3);
  const label = "personas/测试4维/engage.md";
  const parsed = parseEngageDoc(
    "---\nenergy_ratio: 0.25\nparticle_ratio: 0.30\nspeak_rate: 0.55\nstreak_limit: 2\n---\n正文",
    label,
  );
  assert.deepEqual(parsed.profile, {
    energyRatio: 0.25,
    particleRatio: 0.3,
    speakRate: 0.55,
    streakLimit: 2,
    signatureTokens: [],
  });
  assert.throws(() => parseEngageDoc("---\nenergy_ratio: 1.2\n---\n正文", label), /personas\/测试4维\/engage\.md.*energy_ratio/);
  assert.throws(() => parseEngageDoc("---\nparticle_ratio: -0.1\n---\n正文", label), /personas\/测试4维\/engage\.md.*particle_ratio/);
  assert.throws(() => parseEngageDoc("---\nspeak_rate: 1.5\n---\n正文", label), /personas\/测试4维\/engage\.md.*speak_rate/);
  assert.throws(() => parseEngageDoc("---\nstreak_limit: 0\n---\n正文", label), /personas\/测试4维\/engage\.md.*streak_limit/);
  assert.throws(() => parseEngageDoc("---\nstreak_limit: 11\n---\n正文", label), /personas\/测试4维\/engage\.md.*streak_limit/);
  assert.throws(() => parseEngageDoc("---\nstreak_limit: 2.5\n---\n正文", label), /personas\/测试4维\/engage\.md.*streak_limit/);
  assert.throws(() => parseEngageDoc("---\nstreak_limit: 2\nstreak_limit: 3\n---\n正文", label), /键重复：「streak_limit」/);
});

test("hasEmotionalEnergy 与 hasSoftParticle：显性情绪与软语气词检测边界", () => {
  for (const s of ["喂！怎么回事", "真的假的？？", "什么鬼？！", "哈哈笑死", "太惨了😭", "呜呜QAQ", "好耶:D", "嘿嘿^_^"]) {
    assert.equal(hasEmotionalEnergy(s), true, `应判为有情绪张力：${s}`);
  }
  for (const s of ["哪个接口报错？", "这棵跌停圣诞树真别致", "foo_bar(1)", "知道了"]) {
    assert.equal(hasEmotionalEnergy(s), false, `不应误判为有情绪张力：${s}`);
  }
  for (const s of ["快交代呀", "看看嘛～", "诶，慢着", "好巧哦♪", "哎哟喂"]) {
    assert.equal(hasSoftParticle(s), true, `应判为有软语气词：${s}`);
  }
  for (const s of ["大约 3~5 分钟", "这事你拿捏得挺准", "声嘶力竭地呐喊", "知道了", "捏造事实", "咯血", "唢呐"]) {
    assert.equal(hasSoftParticle(s), false, `不应误判为有软语气词：${s}`);
  }
});

test("engage.md 剥离后无正文整仓拒启；宽容忽略旧 frontmatter 键；无 frontmatter 仍可加载", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-engage-profile-"));
  try {
    const cp = (src: string, dest: string): void => {
      mkdirSync(dest, { recursive: true });
      for (const entry of readdirSync(src)) {
        const full = join(src, entry);
        if (statSync(full).isDirectory()) cp(full, join(dest, entry));
        else writeFileSync(join(dest, entry), readFileSync(full));
      }
    };
    cp(PROMPTS, dir);
    const target = join(dir, "personas", "qwen", "engage.md");
    writeFileSync(target, `---\n${FRONT}\nbogus: 1\n---\n正文`);
    assert.deepEqual(personaSignatureTokensOf(loadPrompts(dir), "qwen"), ["哼", "本鱼"]);
    writeFileSync(target, `---\n${FRONT}\n---\n   \n`);
    assert.throws(() => loadPrompts(dir), /剥离 frontmatter 后没有正文/);
    writeFileSync(target, "千问的开口分寸：有话头就接。");
    const loaded = loadPrompts(dir);
    assert.equal(personaEngageOf(loaded, "qwen"), "千问的开口分寸：有话头就接。");
    assert.deepEqual(personaSignatureTokensOf(loaded, "qwen"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
