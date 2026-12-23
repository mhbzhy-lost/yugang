/**
 * 「半描述 + 半量化人格资产 + 在线滑窗偏差闭环 + 离线红绿灯评测与灌数据回放」（2026-12-20）：
 *  1. `parseEngageDoc`：engage.md 顶部 frontmatter 严格解析（9 键白名单 / 越界 / 和不为 1 / 缺闭合 / 坏格式 / 未知键 / 缺键一律拒启），
 *     无 frontmatter 向后兼容；9 份真实 engage.md 全部合法、正文不含 frontmatter、`personaStyleProfileOf` 回退默认；
 *  2. `SocialStateTracker`：只收 ambient 非 answer 的单行首句为风格样本（保最新 10 条），move 随 BotRoundEvent 透传；
 *  3. `computeStyleDrift` / `renderPlannerDriftNotes` / `renderFishDriftLines`：冷启动不触发、riff 超标推欠缺动作、
 *     篇幅超标按人格 P50 触发且不伤 answer、招牌词超标才推；主鱼文案只经 messages 模板；
 *  4. `detectStyleHint` 带 `allowSignatureTokens`：人格招牌词不误杀（卧槽 / ♪ / ~ 归一 / 英文不分大小写）；
 *  5. 中间件：放行拍按 beatId 回填 move 进滑窗样本；偏差闭环真实接入裁判 `[客观场感]` 与主鱼 `[群聊旁听状态]`；
 *     `allowedSignatureTokens` 未超标放行、超标收回；
 *  6. `scripts/style-eval.ts` 与 `scripts/style-replay.ts` 纯函数 + `--dry-run` 冒烟；
 *  7. runtime.ts / rounds.ts 接线守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { Api, AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import {
  BEAT_MOVES_KEEP,
  buildPlannerTask,
  computeAllowedPlannerMoves,
  computeStyleDrift,
  createEngagePolicyMiddleware,
  createSocialStateTracker,
  ENGAGE_PLANNER_TOOL_NAME,
  hitSignatureTokens,
  lengthDriftAppliesTo,
  loadEngagePlannerBundle,
  renderFishDriftLines,
  renderPlannerDriftNotes,
  renderPlannerGuidance,
  runEngagePlanner,
  scheduleBeatStylePlan,
  STYLE_WINDOW_KEEP,
  validateEngageDecision,
  type EngageReplyMove,
  type PolicyChatMessage,
  type StyleSample,
} from "../src/engage-policy/index.ts";
import {
  iqrRatioOf,
  quantileOf,
  STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES,
  STYLE_DRIFT_FISH_MAX_LINES,
  STYLE_DRIFT_MIN_SAMPLES,
} from "../src/engage-policy/style-drift.ts";
import { detectStyleHint } from "../src/egress/style-hint.ts";
import { detectFishEightLegged, detectForcedMetaphor } from "../src/egress/rhetoric.ts";
import {
  ENGAGE_PROFILE_KEYS,
  ENGAGE_PROFILE_OPTIONAL_KEYS,
  LONG_MSG_THRESHOLD_CHARS,
  SHORT_MSG_THRESHOLD_CHARS,
  TINY_MSG_THRESHOLD_CHARS,
  parseEngageDoc,
  parsePersonaExamples,
  personaStyleProfileOf,
  pickVoiceExamples,
  VOICE_LENGTH_TIERS,
  type PersonaStyleProfile,
} from "../src/prompt/index.ts";
import { loadPrompts, personaEngageOf } from "../src/prompt/index.ts";
import { REPO_ROOT } from "../src/paths.ts";
import {
  buildBeatAttributions,
  buildStyleSamples,
  evaluateStyleGroup,
  evaluateStyleLogs,
  groupMatcherOf,
  isRegularOutbound,
  lightOfMetaphorRatio,
  lightOfP50,
  lightOfRatio,
  lightOfTinyRatio,
  loadChatlogOutbound,
  parseStyleEvalArgs,
  renderStyleEvalReport,
  styleEvalLightSummary,
  type StyleEvalSample,
} from "../scripts/style-eval.ts";
import {
  buildReplayBeatsFromChatlog,
  buildReplayStyleSample,
  chatKeyOfGroup,
  createReplayRoundCollector,
  excludeRegexOf,
  groupOfFileName,
  parseChatlogLine,
  parseReplayArgs,
  renderReplayReport,
  type ReplayChatlogLine,
} from "../scripts/style-replay.ts";

const PROMPTS = join(REPO_ROOT, "prompt");
const NOW = 1_700_000_000_000;
const CHAT = "qq:group:900001";
const messages = loadPrompts(PROMPTS).messages;

// ───────────────────────── 夹具 ─────────────────────────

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

const PROFILE: PersonaStyleProfile = {
  lengthP50: 16,
  longRatio: 0.15,
  moves: { react: 0.3, ask: 0.2, chime: 0.25, riff: 0.2, answer: 0.05 },
  signatureRatio: 0.2,
  signatureTokens: ["哼", "本鱼"],
};

function sample(text: string, move?: EngageReplyMove, at = NOW): StyleSample {
  return { at, chars: [...text].length, ...(move ? { move } : {}), text };
}

function shortMoves(moves: readonly EngageReplyMove[]): StyleSample[] {
  return moves.map((move, i) => sample(`短句${i}号`, move, NOW + i));
}

const longText = "这是一条明显超过二十八个字的常规闲聊长句子用来触发篇幅偏差闭环的测试样本";
assert.ok([...longText].length > LONG_MSG_THRESHOLD_CHARS);

// ───────────────────────── 1. parseEngageDoc ─────────────────────────

test("parseEngageDoc：无 frontmatter 向后兼容只返回正文；空文档抛错", () => {
  assert.deepEqual(parseEngageDoc("开口策略：有话头就接。", "x.md"), { body: "开口策略：有话头就接。" });
  assert.deepEqual(parseEngageDoc("\n\n  开口策略：有话头就接。  \n", "x.md"), { body: "开口策略：有话头就接。"});
  assert.throws(() => parseEngageDoc("   \n\t\n", "personas/X/engage.md"), /personas\/X\/engage\.md 没有正文/);
  // 正文里的分隔线不当作 frontmatter（只认顶部第一个非空行）
  const hr = "第一行\n---\n第二行";
  assert.deepEqual(parseEngageDoc(hr, "x.md"), { body: hr });
});

test("parseEngageDoc：9 键全合法时解析出 profile、剥离 frontmatter、正文不含 ---", () => {
  const parsed = parseEngageDoc(`---\n${FRONT}\n---\n\n鲸鱼娘的开口倾向：\n- 有话头就接\n`, "personas/鲸鱼娘/engage.md");
  assert.equal(parsed.body, "鲸鱼娘的开口倾向：\n- 有话头就接");
  assert.equal(parsed.body.includes("---"), false, "frontmatter 绝不进正文（绝不进 {{engage}}）");
  assert.deepEqual(parsed.profile, PROFILE);
  assert.equal("profile" in parsed, true);
});

test("parseEngageDoc：空行与 # 注释忽略；CRLF 兼容；BOM 兼容", () => {
  const crlf = `\uFEFF---\r\n# 量化资产\r\n\r\n${FRONT.replace(/\n/g, "\r\n")}\r\n---\r\n正文\r\n`;
  const parsed = parseEngageDoc(crlf, "x.md");
  assert.equal(parsed.body, "正文");
  assert.deepEqual(parsed.profile, PROFILE);
});

test("parseEngageDoc：未知键 / 缺键 / 重复键 / 坏格式 / 缺闭合 / 剥离后无正文 一律抛错并带 sourceLabel", () => {
  const label = "personas/测试人格/engage.md";
  // 未知键
  assert.throws(
    () => parseEngageDoc(`---\n${FRONT}\nfoo: 1\n---\n正文`, label),
    new RegExp(`${label} frontmatter 不认识的键「foo」`),
  );
  // 旧 opener 键同样拒启（frontmatter 只放量化资产）
  assert.throws(() => parseEngageDoc(`---\nopener: 你好\n---\n正文`, label), /不认识的键「opener」/);
  // 缺键
  const missing = FRONT.split("\n").filter((line) => !line.startsWith("riff_ratio"));
  assert.throws(() => parseEngageDoc(`---\n${missing.join("\n")}\n---\n正文`, label), /缺少键：riff_ratio/);
  // 重复键
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\nlength_p50: 20\n---\n正文`, label), /键重复：「length_p50」/);
  // 坏格式（非 key: value、值缺失）
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\n这不是键值对\n---\n正文`, label), /第 11 行不是单行 key: value/);
  assert.throws(() => parseEngageDoc(`---\nlength_p50\n---\n正文`, label), /第 2 行不是单行 key: value/);
  // 缺闭合 ---
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\n正文没有闭合`, label), /缺少闭合 ---/);
  // 剥离后无正文
  assert.throws(() => parseEngageDoc(`---\n${FRONT}\n---\n\n   \n`, label), /剥离 frontmatter 后没有正文/);
});

test("parseEngageDoc：数值校验——length_p50 为 5..120 整数、ratio 在 [0,1]、五个 move ratio 之和约等于 1、招牌词上限 12", () => {
  const label = "x.md";
  const withLine = (key: string, value: string): string =>
    FRONT.split("\n").map((line) => (line.startsWith(`${key}:`) ? `${key}: ${value}` : line)).join("\n");
  // length_p50
  for (const bad of ["4", "121", "16.5", "-1", "abc", "1e2"]) {
    assert.throws(() => parseEngageDoc(`---\n${withLine("length_p50", bad)}\n---\n正文`, label), /length_p50 必须是 5\.\.120 的整数/, `length_p50=${bad}`);
  }
  assert.equal(parseEngageDoc(`---\n${withLine("length_p50", "5")}\n---\n正文`, label).profile?.lengthP50, 5);
  assert.equal(parseEngageDoc(`---\n${withLine("length_p50", "120")}\n---\n正文`, label).profile?.lengthP50, 120);
  // ratio 越界
  assert.throws(() => parseEngageDoc(`---\n${withLine("long_ratio", "1.01")}\n---\n正文`, label), /long_ratio 必须在 \[0, 1\]/);
  assert.throws(() => parseEngageDoc(`---\n${withLine("long_ratio", "-0.1")}\n---\n正文`, label), /long_ratio 必须在 \[0, 1\]/);
  assert.throws(() => parseEngageDoc(`---\n${withLine("signature_ratio", "0.5abc")}\n---\n正文`, label), /signature_ratio 必须在 \[0, 1\]/);
  assert.equal(parseEngageDoc(`---\n${withLine("long_ratio", "0")}\n---\n正文`, label).profile?.longRatio, 0);
  assert.equal(parseEngageDoc(`---\n${withLine("long_ratio", "1")}\n---\n正文`, label).profile?.longRatio, 1);
  // 五个 move ratio 之和：容差 ±0.011
  assert.doesNotThrow(() => parseEngageDoc(`---\n${withLine("react_ratio", "0.299")}\n---\n正文`, label), "和 0.999 在容差内");
  assert.throws(() => parseEngageDoc(`---\n${withLine("react_ratio", "0.25")}\n---\n正文`, label), /五个 \*_ratio 之和必须约为 1（容差 ±0\.011），收到 0\.950/);
  assert.throws(() => parseEngageDoc(`---\n${withLine("react_ratio", "0.36")}\n---\n正文`, label), /收到 1\.060/);
  // signature_tokens：中英文逗号切分、trim、去空、~ 归一去重、空值为 []、上限 12
  assert.deepEqual(parseEngageDoc(`---\n${withLine("signature_tokens", "♪, ～ ,~，哈基米,哈基米")}\n---\n正文`, label).profile?.signatureTokens, ["♪", "～", "哈基米"]);
  assert.deepEqual(parseEngageDoc(`---\n${withLine("signature_tokens", "")}\n---\n正文`, label).profile?.signatureTokens, []);
  assert.deepEqual(parseEngageDoc(`---\n${withLine("signature_tokens", " , ， ")}\n---\n正文`, label).profile?.signatureTokens, []);
  assert.deepEqual(parseEngageDoc(`---\n${withLine("signature_tokens", Array.from({ length: 12 }, (_, i) => `词${i}`).join(","))}\n---\n正文`, label).profile?.signatureTokens?.length, 12);
  assert.throws(
    () => parseEngageDoc(`---\n${withLine("signature_tokens", Array.from({ length: 13 }, (_, i) => `词${i}`).join(","))}\n---\n正文`, label),
    /signature_tokens 最多 12 个，收到 13 个/,
  );
  assert.equal(ENGAGE_PROFILE_KEYS.length, 9);
});

test("parseEngageDoc：支持正交可选 5 键（tiny_ratio / short_ratio / multi_msg_ratio / rhetoric_ratio / metaphor_ratio）与越界/子集互斥校验", () => {
  const label = "x.md";
  assert.equal(TINY_MSG_THRESHOLD_CHARS, 5);
  assert.equal(SHORT_MSG_THRESHOLD_CHARS, 10);
  assert.equal(ENGAGE_PROFILE_KEYS.length, 9);
  assert.deepEqual(ENGAGE_PROFILE_OPTIONAL_KEYS, ["tiny_ratio", "short_ratio", "multi_msg_ratio", "rhetoric_ratio", "metaphor_ratio"]);

  // 未声明可选 5 键时，返回对象不得挂 undefined 属性键
  const base = parseEngageDoc(`---\n${FRONT}\n---\n正文`, label).profile!;
  assert.equal(Object.hasOwn(base, "tinyRatio"), false);
  assert.equal(Object.hasOwn(base, "shortRatio"), false);
  assert.equal(Object.hasOwn(base, "multiMsgRatio"), false);
  assert.equal(Object.hasOwn(base, "rhetoricRatio"), false);
  assert.equal(Object.hasOwn(base, "metaphorRatio"), false);

  // 完整写入 5 键时精确解析
  const full = parseEngageDoc(
    `---\n${FRONT}\ntiny_ratio: 0.08\nshort_ratio: 0.30\nmulti_msg_ratio: 0.45\nrhetoric_ratio: 0.18\nmetaphor_ratio: 0.02\n---\n正文`,
    label,
  ).profile!;
  assert.equal(full.tinyRatio, 0.08);
  assert.equal(full.shortRatio, 0.3);
  assert.equal(full.multiMsgRatio, 0.45);
  assert.equal(full.rhetoricRatio, 0.18);
  assert.equal(full.metaphorRatio, 0.02);

  // 仅写单个可选键也合法，未写者仍不挂属性键
  const partial = parseEngageDoc(`---\n${FRONT}\nshort_ratio: 0.25\n---\n正文`, label).profile!;
  assert.equal(Object.hasOwn(partial, "tinyRatio"), false);
  assert.equal(partial.shortRatio, 0.25);
  assert.equal(Object.hasOwn(partial, "multiMsgRatio"), false);
  assert.equal(Object.hasOwn(partial, "rhetoricRatio"), false);

  const tinyOnly = parseEngageDoc(`---\n${FRONT}\ntiny_ratio: 0.06\n---\n正文`, label).profile!;
  assert.equal(tinyOnly.tinyRatio, 0.06);
  assert.equal(Object.hasOwn(tinyOnly, "shortRatio"), false);

  // 边界合法值
  const boundary = parseEngageDoc(
    `---\n${FRONT}\nshort_ratio: 0.85\nmulti_msg_ratio: 1\nrhetoric_ratio: 0\n---\n正文`,
    label,
  ).profile!;
  assert.equal(boundary.shortRatio, 0.85);
  assert.equal(boundary.multiMsgRatio, 1);
  assert.equal(boundary.rhetoricRatio, 0);
  assert.equal(
    parseEngageDoc(`---\n${FRONT}\nrhetoric_ratio: 1\n---\n正文`, label).profile?.rhetoricRatio,
    1,
  );

  // 越界、废弃键与互斥拒启
  assert.throws(
    () => parseEngageDoc(`---\n${FRONT}\nshort_ratio: 1.1\n---\n正文`, label),
    /short_ratio 必须在 \[0, 1\]/,
  );
  assert.throws(
    () => parseEngageDoc(`---\n${FRONT}\nmulti_msg_ratio: 1.2\n---\n正文`, label),
    /multi_msg_ratio 必须在 \[0, 1\]/,
  );
  for (const bad of ["1.05", "-0.1", ".2"]) {
    assert.throws(
      () => parseEngageDoc(`---\n${FRONT}\nrhetoric_ratio: ${bad}\n---\n正文`, label),
      new RegExp(`${label} frontmatter 的 rhetoric_ratio 必须在 \\[0, 1\\]`),
      `rhetoric_ratio=${bad}`,
    );
  }
  assert.throws(
    () => parseEngageDoc(`---\n${FRONT}\nlength_iqr_ratio: 0.55\n---\n正文`, label),
    /不认识的键「length_iqr_ratio」/,
  );
  const long30 = FRONT.replace("long_ratio: 0.15", "long_ratio: 0.30");
  assert.throws(
    () => parseEngageDoc(`---\n${long30}\nshort_ratio: 0.80\n---\n正文`, label),
    /short_ratio.*long_ratio/,
  );
  // F-3b28cea27518：严格容差 1e-9，拒绝 0.5005 + 0.50 = 1.0005，放行 0.30 + 0.70 = 1.0
  const long50 = FRONT.replace("long_ratio: 0.15", "long_ratio: 0.50");
  assert.throws(
    () => parseEngageDoc(`---\n${long50}\nshort_ratio: 0.5005\n---\n正文`, label),
    /short_ratio.*long_ratio/,
  );
  const long70 = FRONT.replace("long_ratio: 0.15", "long_ratio: 0.70");
  assert.equal(parseEngageDoc(`---\n${long70}\nshort_ratio: 0.30\n---\n正文`, label).profile?.shortRatio, 0.3);
  assert.throws(
    () => parseEngageDoc(`---\n${long70}\ntiny_ratio: 0.35\n---\n正文`, label),
    /tiny_ratio.*long_ratio/,
  );
  assert.throws(
    () => parseEngageDoc(`---\n${FRONT}\ntiny_ratio: 0.30\nshort_ratio: 0.25\n---\n正文`, label),
    /tiny_ratio.*不得大于 short_ratio/,
  );
});

test("parsePersonaExamples 与 pickVoiceExamples：二维原声矩阵强校验、轮换去重与同档回退", () => {
  assert.deepEqual(VOICE_LENGTH_TIERS, ["tiny", "micro", "single", "burst", "warm"]);
  const label = "personas/试作/examples.md";
  const doc = [
    "# 试作原声样板",
    "<!-- 单行注释允许 -->",
    "",
    "## tiny · react",
    "- ？",
    "- 散了散了",
    "- 我不知道啊",
    "",
    "## micro · react",
    "- ……倒也是",
    "- 「诶慢着」",
    "- 好离谱",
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
  assert.equal(matrix.entries.length, 10);
  assert.equal(matrix.byTierMove["tiny:react"]?.length, 3);
  assert.equal(matrix.byTierMove["micro:react"]?.length, 3);
  assert.equal(matrix.byTier.micro.length, 3);
  assert.equal(matrix.byTierMove["burst:ask"]?.[0]?.bubbles.join("|"), "诶，慢着|后来呢");
  assert.equal(matrix.byTierMove["burst:ask"]?.[1]?.bubbles.join("|"), "先等下|你这是在哪个界面看到的");
  assert.equal(matrix.byTierMove["warm:answer"]?.length, 1);

  // 非法情况一律抛错并带 sourceLabel
  const badCases: [string, string, RegExp][] = [
    ["tiny 超 5 字", "## tiny · react\n- 这句六个字啦", /personas\/试作\/examples\.md/],
    ["tiny 含 →", "## tiny · react\n- 诶 → 啊", /personas\/试作\/examples\.md/],
    ["micro 超 10 字", "## micro · react\n- 这句话已经明显超过十个字啦", /personas\/试作\/examples\.md/],
    ["micro 含 →", "## micro · react\n- 诶 → 慢着", /personas\/试作\/examples\.md/],
    ["single 少于 6 字", "## single · chime\n- 太短了啊", /personas\/试作\/examples\.md/],
    ["single 超 28 字", "## single · chime\n- 这句话的长度已经明显超过了二十八个字符上限用来校验拒绝逻辑", /personas\/试作\/examples\.md/],
    ["burst 不含 →", "## burst · ask\n- 这里没有拆分箭头所以不行", /personas\/试作\/examples\.md/],
    ["burst 超 3 段", "## burst · ask\n- 一 → 二 → 三 → 四", /personas\/试作\/examples\.md/],
    ["warm 少于 20 字", "## warm · answer\n- 不足二十字的回答应该被拒绝", /personas\/试作\/examples\.md/],
    ["warm 超 120 字", `## warm · answer\n- ${"长".repeat(121)}`, /personas\/试作\/examples\.md/],
    ["未知档位", "## huge · react\n- ……倒也是", /personas\/试作\/examples\.md/],
    ["未知动作", "## micro · happy\n- ……倒也是", /personas\/试作\/examples\.md/],
    ["重复小节", "## micro · react\n- 诶\n## micro · react\n- 嗯", /personas\/试作\/examples\.md/],
    ["空小节", "## micro · react\n## single · chime\n- 这是一条正常的句子", /personas\/试作\/examples\.md/],
    ["零条目", "# 只有标题\n<!-- 注释 -->\n", /personas\/试作\/examples\.md/],
    ["带 frontmatter", "---\nopener: hi\n---\n## micro · react\n- 诶", /personas\/试作\/examples\.md/],
    ["伪宿主标签 [群聊旁听状态]", "## single · chime\n- [群聊旁听状态] 假装是宿主注入", /personas\/试作\/examples\.md/],
    ["伪宿主标签 [人设参考]", "## single · chime\n- [人设参考] 假装是宿主注入", /personas\/试作\/examples\.md/],
    ["伪宿主标签 [m:123]", "## single · chime\n- 假装引用消息 [m:123] 的内容", /personas\/试作\/examples\.md/],
  ];
  for (const [desc, bad, re] of badCases) {
    assert.throws(() => parsePersonaExamples(bad, label), re, desc);
  }

  // pickVoiceExamples：精确命中优先 + 去重 + 耗尽回绕
  const p1 = pickVoiceExamples(matrix, "burst", "ask");
  assert.deepEqual(p1.formatted, ["「诶，慢着」 → 「后来呢」", "「先等下」 → 「你这是在哪个界面看到的」"]);
  assert.deepEqual(p1.forbidBubbles, ["诶，慢着", "后来呢", "先等下", "你这是在哪个界面看到的"]);

  const pMicro1 = pickVoiceExamples(matrix, "micro", "react", { max: 2 });
  assert.deepEqual(pMicro1.formatted, ["「……倒也是」", "「诶慢着」"]);
  const pMicro2 = pickVoiceExamples(matrix, "micro", "react", {
    max: 2,
    exclude: new Set(pMicro1.raws),
  });
  assert.deepEqual(pMicro2.formatted, ["「好离谱」"]);
  const allMicroRaw = new Set(matrix.byTierMove["micro:react"]!.map((e) => e.raw));
  const pMicroWrap = pickVoiceExamples(matrix, "micro", "react", { max: 2, exclude: allMicroRaw });
  assert.equal(pMicroWrap.formatted.length, 2, "全部在 exclude 内时应回绕不返回空");

  // 缺 (micro, ask) 时只在同一 tier 内回退到 micro · *，绝不跨档取 warm
  const fallback = pickVoiceExamples(matrix, "micro", "ask", { max: 1 });
  assert.deepEqual(fallback.formatted, ["「……倒也是」"]);
  assert.ok(!fallback.forbidBubbles.some((b) => b.length > 10));
});

test("9 份真实 engage.md：全部合法、personaEngageOf 正文不含 frontmatter、personaStyleProfileOf 逐个非空且回退默认", () => {
  const prompts = loadPrompts(PROMPTS);
  const names = ["默认", ...Object.keys(prompts.personas)];
  assert.equal(names.length, 9);
  assert.ok(prompts.personaStyleProfiles);
  for (const name of names) {
    const engage = personaEngageOf(prompts, name);
    assert.equal(engage.startsWith("---"), false, `${name}：frontmatter 绝不进 {{engage}}`);
    assert.equal(engage.includes("length_p50"), false, `${name}：原始数字绝不拼进 {{engage}}`);
    assert.doesNotMatch(engage, /\{\{/, `${name}：正文不得残留模板变量`);
    const profile = personaStyleProfileOf(prompts, name);
    assert.ok(profile, `${name}：engage.md 必须带量化 frontmatter`);
    const sum = Object.values(profile.moves).reduce((s, n) => s + n, 0);
    assert.ok(Math.abs(sum - 1) <= 0.011, `${name}：五个 move ratio 之和约为 1，收到 ${sum}`);
    assert.ok(profile.lengthP50 >= 5 && profile.lengthP50 <= 120);
  }
  // 规格：9 份的具体数值（防手滑改错）；gemini 与 qwen 带正交可选控制键
  type ExpectedRow = [
    number, number, number, number, number, number, number, number, string[],
    { readonly tinyRatio?: number; readonly shortRatio?: number; readonly multiMsgRatio?: number; readonly rhetoricRatio?: number; readonly metaphorRatio?: number }?,
  ];
  const expected: Record<string, ExpectedRow> = {
    鲸鱼娘: [15, 0.15, 0.3, 0.2, 0.25, 0.2, 0.05, 0.3, ["哼", "本鱼"]],
    爱莉希雅: [26, 0.4, 0.22, 0.2, 0.32, 0.16, 0.1, 0.35, ["♪", "～", "哎呀", "嗯哼", "好啦"], { tinyRatio: 0.04, shortRatio: 0.12, multiMsgRatio: 0.35, rhetoricRatio: 0.1, metaphorRatio: 0 }],
    grok: [16, 0.18, 0.25, 0.15, 0.22, 0.33, 0.05, 0.28, ["卧槽", "妈的", "草", "老娘"], { tinyRatio: 0.08, shortRatio: 0.32, multiMsgRatio: 0.38, rhetoricRatio: 0.1, metaphorRatio: 0 }],
    凯尔希: [18, 0.3, 0.15, 0.1, 0.35, 0.05, 0.35, 0, []],
    长征机: [18, 0.2, 0.25, 0.2, 0.25, 0.2, 0.1, 0.15, ["征酱"]],
    qwen: [20, 0.25, 0.2, 0.2, 0.3, 0.2, 0.1, 0.25, ["本小姐", "小千千", "呀", "哟"], { tinyRatio: 0.07, shortRatio: 0.25, multiMsgRatio: 0.4, rhetoricRatio: 0.12, metaphorRatio: 0 }],
    claude: [20, 0.25, 0.2, 0.25, 0.25, 0.2, 0.1, 0, []],
    gemini: [20, 0.25, 0.25, 0.2, 0.3, 0.15, 0.1, 0.25, ["～", "喵", "诶", "嘿嘿", "哼哼"], { tinyRatio: 0.07, shortRatio: 0.25, multiMsgRatio: 0.4, rhetoricRatio: 0.1, metaphorRatio: 0.08 }],
    默认: [16, 0.15, 0.3, 0.2, 0.25, 0.2, 0.05, 0.15, ["本鱼"]],
  };
  for (const [name, [p50, long, react, ask, chime, riff, answer, sig, tokens, extra]] of Object.entries(expected)) {
    const profile = personaStyleProfileOf(prompts, name);
    assert.deepEqual(profile, {
      lengthP50: p50,
      longRatio: long,
      moves: { react, ask, chime, riff, answer },
      signatureRatio: sig,
      signatureTokens: tokens,
      ...(extra ?? {}),
    }, `${name} 的量化资产`);
  }
  const geminiEngage = personaEngageOf(prompts, "gemini");
  for (const key of ["tiny_ratio", "short_ratio", "multi_msg_ratio", "rhetoric_ratio", "metaphor_ratio"]) {
    assert.equal(geminiEngage.includes(key), false, `gemini：${key} 绝不泄入 {{engage}}`);
  }
  // qwen、gemini、爱莉希雅 与 grok 已开启 metaphor_ratio: 0，其 examples.md 全部样板气泡必须零比喻与零鱼八股自污染
  for (const personaName of ["qwen", "gemini", "爱莉希雅", "grok"] as const) {
    const matrix = prompts.personas[personaName]?.examples;
    assert.ok(matrix, `${personaName} 应带 examples.md`);
    for (const entry of matrix!.entries) {
      for (const bubble of entry.bubbles) {
        assert.equal(detectForcedMetaphor(bubble), null, `${personaName}/examples.md 含比喻自污染：${bubble}`);
        assert.equal(detectFishEightLegged(bubble), null, `${personaName}/examples.md 含鱼八股自污染：${bubble}`);
      }
    }
  }
  // 回退：未登记人格名 / 未给名 → 默认人格；没有 personaStyleProfiles 的字面量 → undefined
  assert.equal(personaStyleProfileOf(prompts, "不存在的人格"), personaStyleProfileOf(prompts, "默认"));
  assert.equal(personaStyleProfileOf(prompts), personaStyleProfileOf(prompts, "默认"));
  assert.equal(personaStyleProfileOf({} as never), undefined);
  assert.equal(personaStyleProfileOf({ personaStyleProfiles: {} } as never), undefined);
  assert.equal(personaStyleProfileOf({ personaStyleProfiles: { 凯尔希: PROFILE } } as never, "凯尔希"), PROFILE);
  // 默认人格 book 也挂了 styleProfile（PromptSet 填充同步）
  assert.ok((prompts as { personaStyleProfiles?: Record<string, unknown> }).personaStyleProfiles?.["默认"]);
});

test("engage.md frontmatter 坏了整仓拒启：loadPrompts 在人格目录层面抛错（未知键 / 和不为 1）", () => {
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
    assert.throws(() => loadPrompts(dir), /personas\/qwen\/engage\.md frontmatter 不认识的键「bogus」/);
    writeFileSync(target, `---\n${FRONT.replace("react_ratio: 0.30", "react_ratio: 0.50")}\n---\n正文`);
    assert.throws(() => loadPrompts(dir), /五个 \*_ratio 之和必须约为 1/);
    // 没写 frontmatter 的旧 engage.md 仍可加载（向后兼容），只是没有量化资产
    writeFileSync(target, "千问的开口策略：有话头就接。");
    const loaded = loadPrompts(dir);
    assert.equal(personaEngageOf(loaded, "qwen"), "千问的开口策略：有话头就接。");
    assert.equal(personaStyleProfileOf(loaded, "qwen"), personaStyleProfileOf(loaded, "默认"), "没写 frontmatter 的人格回退默认人格的资产");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 2. SocialStateTracker 风格样本 ─────────────────────────

test("SocialStateTracker：只收 ambient 非 answer 的单行首句为风格样本（无链接、≤180 码点），保最新 10 条，move 随事件透传", () => {
  const tracker = createSocialStateTracker();
  assert.equal(STYLE_WINDOW_KEEP, 10);
  assert.deepEqual(tracker.recentStyleSamples?.(CHAT) ?? [], []);
  const ev = (over: Partial<Parameters<typeof tracker.recordBotRound>[1]>): Parameters<typeof tracker.recordBotRound>[1] =>
    ({ at: NOW, kind: "ambient", spokeCount: 1, spokenTexts: ["短句"], ...over }) as Parameters<typeof tracker.recordBotRound>[1];
  tracker.recordBotRound(CHAT, ev({ move: "riff" }));
  assert.deepEqual(tracker.recentStyleSamples?.(CHAT), [{ at: NOW, chars: 2, move: "riff", text: "短句" }]);
  // answer 不收；@ 轮（kind answer）不收；news / injection 不收；沉默轮不收
  tracker.recordBotRound(CHAT, ev({ move: "answer", spokenTexts: ["正经回答"] }));
  tracker.recordBotRound(CHAT, ev({ kind: "answer", spokenTexts: ["被 @ 了"] }));
  tracker.recordBotRound(CHAT, ev({ kind: "news", spokenTexts: ["新闻播报"] }));
  tracker.recordBotRound(CHAT, ev({ spokeCount: 0, spokenTexts: [] }));
  assert.equal(tracker.recentStyleSamples?.(CHAT)?.length, 1);
  // 多行 / 含链接 / 超长 不收；首句为空时取下一条
  tracker.recordBotRound(CHAT, ev({ spokenTexts: ["第一行\n第二行"] }));
  tracker.recordBotRound(CHAT, ev({ spokenTexts: ["看这个 https://example.com/x"] }));
  tracker.recordBotRound(CHAT, ev({ spokenTexts: ["字".repeat(181)] }));
  tracker.recordBotRound(CHAT, ev({ at: NOW + 1, spokenTexts: ["   ", "  第二句哼  "] }));
  assert.deepEqual(tracker.recentStyleSamples?.(CHAT)?.at(-1), { at: NOW + 1, chars: 4, text: "第二句哼" }, "首句空白取下一条并 trim");
  assert.equal(tracker.recentStyleSamples?.(CHAT)?.length, 2);
  // 无 move 的放行（guide）也收，只是不带 move
  assert.equal("move" in (tracker.recentStyleSamples?.(CHAT)?.at(-1) ?? {}), false);
  // 保最新 10 条；分群隔离
  for (let i = 0; i < 15; i++) tracker.recordBotRound(CHAT, ev({ at: NOW + 10 + i, move: "ask", spokenTexts: [`第${i}句`] }));
  const samples = [...(tracker.recentStyleSamples?.(CHAT) ?? [])];
  assert.equal(samples.length, STYLE_WINDOW_KEEP);
  assert.equal(samples[0]?.text, "第5句");
  assert.equal(samples.at(-1)?.text, "第14句");
  assert.deepEqual(tracker.recentStyleSamples?.("qq:group:other") ?? [], []);
  // 返回拷贝：调用方改不到内部状态
  samples.push({ at: 0, chars: 0, text: "篡改" });
  assert.equal(tracker.recentStyleSamples?.(CHAT)?.length, STYLE_WINDOW_KEEP);
});

test("SocialStateTracker：过滤 [图片] 与 [表情包:...] 占位符，多条拆发记 messageChars，recentRoundSpokeCounts 不漏纯非文字轮", () => {
  const tracker = createSocialStateTracker();
  assert.deepEqual(tracker.recentRoundSpokeCounts?.(CHAT) ?? [], []);
  const ev = (over: Partial<Parameters<typeof tracker.recordBotRound>[1]>): Parameters<typeof tracker.recordBotRound>[1] =>
    ({ at: NOW, kind: "ambient", spokeCount: 1, spokenTexts: [], ...over }) as Parameters<typeof tracker.recordBotRound>[1];

  // 1 轮拆发 2 条短文本
  tracker.recordBotRound(CHAT, ev({ at: NOW, spokeCount: 2, spokenTexts: ["啊？", "真的假的你别骗我"], move: "chime" }));
  assert.deepEqual(tracker.recentStyleSamples?.(CHAT), [
    { at: NOW, chars: 2, move: "chime", text: "啊？", messageChars: [2, 8], messageTexts: ["啊？", "真的假的你别骗我"] },
  ]);
  assert.deepEqual(tracker.recentRoundSpokeCounts?.(CHAT), [2]);

  // 1 轮「1 条文字 + 1 张图 + 1 张表情包」→ 样本无 messageChars（仅 1 条有效文字），轮计数仍记 3
  tracker.recordBotRound(CHAT, ev({ at: NOW + 1, spokeCount: 3, spokenTexts: ["笑死我了", "[图片]", "[表情包:无语]"] }));
  const sample2 = tracker.recentStyleSamples?.(CHAT)?.at(-1)!;
  assert.equal(sample2.chars, 4);
  assert.equal(sample2.text, "笑死我了");
  assert.equal(Object.hasOwn(sample2, "messageChars"), false);
  assert.deepEqual(tracker.recentRoundSpokeCounts?.(CHAT), [2, 3]);

  // 1 轮纯表情包 & 1 轮纯双图 → 不污染 styleSamples，但 recentRoundSpokeCounts 照记
  tracker.recordBotRound(CHAT, ev({ at: NOW + 2, spokeCount: 1, spokenTexts: ["[表情包:无语]"] }));
  tracker.recordBotRound(CHAT, ev({ at: NOW + 3, spokeCount: 2, spokenTexts: ["[图片]", "[图片]"] }));
  assert.equal(tracker.recentStyleSamples?.(CHAT)?.length, 2);
  assert.deepEqual(tracker.recentRoundSpokeCounts?.(CHAT), [2, 3, 1, 2]);

  // answer 轮 / 沉默轮 / @ 轮不进 recentRoundSpokeCounts
  tracker.recordBotRound(CHAT, ev({ at: NOW + 4, spokeCount: 2, spokenTexts: ["正经回答", "补充"], move: "answer" }));
  tracker.recordBotRound(CHAT, ev({ at: NOW + 5, kind: "answer", spokeCount: 2, spokenTexts: ["被@回复", "第二条"] }));
  tracker.recordBotRound(CHAT, ev({ at: NOW + 6, spokeCount: 0, spokenTexts: [] }));
  assert.deepEqual(tracker.recentRoundSpokeCounts?.(CHAT), [2, 3, 1, 2]);

  // 裁剪：保最新 STYLE_WINDOW_KEEP 条，且返回拷贝
  for (let i = 0; i < 12; i++) {
    tracker.recordBotRound(CHAT, ev({ at: NOW + 10 + i, spokeCount: (i % 3) + 1, spokenTexts: ["[图片]"] }));
  }
  const counts = [...(tracker.recentRoundSpokeCounts?.(CHAT) ?? [])];
  assert.equal(counts.length, STYLE_WINDOW_KEEP);
  counts.push(99);
  assert.equal(tracker.recentRoundSpokeCounts?.(CHAT)?.length, STYLE_WINDOW_KEEP);

  // recentStyleSamples 返回拷贝时 messageChars 也需独立拷贝
  const copied = tracker.recentStyleSamples?.(CHAT) ?? [];
  assert.deepEqual(copied[0]?.messageChars, [2, 8]);
});

// ───────────────────────── 3. 偏差闭环纯函数 ─────────────────────────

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

test("computeStyleDrift：冷启动——无 profile 或样本 < 3 一律 { active: false }", () => {
  assert.deepEqual(computeStyleDrift([], PROFILE), { active: false });
  assert.deepEqual(computeStyleDrift(shortMoves(["react", "ask"]), PROFILE), { active: false });
  assert.deepEqual(computeStyleDrift(shortMoves(["react", "ask", "chime"]), undefined), { active: false });
  assert.equal(STYLE_DRIFT_MIN_SAMPLES, 3);
});

test("computeStyleDrift：riff 超标推欠缺动作（react / ask / chime 里按目标 − 实际降序取前 2 个差值 > 0）", () => {
  const samples = shortMoves(["riff", "riff", "riff", "chime"]); // riff 75% > 20% + 15%
  const drift = computeStyleDrift(samples, PROFILE);
  assert.equal(drift.active, true);
  assert.equal(drift.riffOver, true);
  assert.equal(drift.sampleCount, 4);
  // chime 25% 实际 vs 目标 25% → 差 0 不推；react / ask 差值 > 0 → 按差值降序 react(0.30) > ask(0.20)
  assert.deepEqual(drift.underusedMoves, ["react", "ask"]);
  // 未超标：riff 25% ≤ 35%
  const ok = computeStyleDrift(shortMoves(["riff", "react", "ask", "chime"]), PROFILE);
  assert.equal(ok.riffOver, false);
  assert.deepEqual(ok.underusedMoves, []);
  // 带 move 样本不足 3（即便总样本 ≥ 3）不判 riff
  const mixed: StyleSample[] = [sample("a", "riff"), sample("b", "riff"), sample("c", undefined), sample("d", undefined)];
  assert.equal(computeStyleDrift(mixed, PROFILE).riffOver, false);
  // 欠缺动作不足 2 个时只给 1 个
  const skewed = { ...PROFILE, moves: { react: 0.0, ask: 0.0, chime: 0.0, riff: 0.0, answer: 1.0 } };
  assert.deepEqual(computeStyleDrift(shortMoves(["riff", "riff", "riff", "riff"]), skewed).underusedMoves, []);
});

test("computeStyleDrift：篇幅超标按占比或 P50 倍数判定；招牌词超标需最新一条也命中", () => {
  const longs = Array.from({ length: 4 }, (_, i) => sample(`${longText}${i}`, "chime", NOW + i));
  const drift = computeStyleDrift(longs, PROFILE);
  assert.equal(drift.lengthOver, true);
  assert.equal(drift.actualLongRatio, 1);
  assert.ok(drift.actualP50! > Math.round(16 * 1.5));
  // 占比未超（≤ 0.35）但中位数 > 24 → 仍判超标
  const midLength = Array.from({ length: 8 }, (_, i) => sample(i < 2 ? longText : "字".repeat(30), "chime", NOW + i));
  assert.equal(computeStyleDrift(midLength, PROFILE).lengthOver, true, "P50 30 > 16×1.5=24");
  // 达标
  const shorts = Array.from({ length: 6 }, (_, i) => sample(`短句${i}`, "react", NOW + i));
  const ok = computeStyleDrift(shorts, PROFILE);
  assert.equal(ok.lengthOver, false);
  assert.equal(ok.actualP50, 3);
  assert.equal(ok.actualLongRatio, 0);
  // 招牌词：占比 50% > 20% + 15% 且最新一条命中 → 超标；最新一条未命中 → 不超标
  const sig = [sample("哼，行吧", "react"), sample("本鱼不干", "ask"), sample("随便", "chime"), sample("再来一句哼", "react")];
  assert.equal(computeStyleDrift(sig, PROFILE).signatureOver, true);
  const sigNotLatest = [sample("哼，行吧", "react"), sample("本鱼不干", "ask"), sample("再来一句哼", "chime"), sample("随便", "react")];
  assert.equal(computeStyleDrift(sigNotLatest, PROFILE).signatureOver, false);
  // 占比未超（25% ≤ 35%）即便最新命中也不超标
  const sigLow = [sample("普通", "react"), sample("普通", "ask"), sample("普通", "chime"), sample("最后一句哼", "react")];
  assert.equal(computeStyleDrift(sigLow, PROFILE).signatureOver, false);
  // 没配招牌词的人格永不判招牌词超标
  assert.equal(computeStyleDrift(sig, { ...PROFILE, signatureTokens: [], signatureRatio: 0 }).signatureOver, false);
});

test("renderPlannerDriftNotes：零数字铁律下恒返回空数组（动作配额改由 allowedMoves 机械裁剪）", () => {
  const ok = computeStyleDrift(shorts6(), PROFILE);
  assert.deepEqual(renderPlannerDriftNotes(ok, PROFILE), []);
  assert.deepEqual(renderPlannerDriftNotes({ active: false }, PROFILE), []);
  assert.deepEqual(renderPlannerDriftNotes({ active: false }, undefined), []);
  const riffOver = computeStyleDrift(shortMoves(["riff", "riff", "riff", "chime"]), PROFILE);
  assert.deepEqual(renderPlannerDriftNotes(riffOver, PROFILE), []);
  const longs = Array.from({ length: 4 }, (_, i) => sample(`${longText}${i}`, "chime", NOW + i));
  const both = computeStyleDrift([...shortMoves(["riff", "riff", "riff", "chime"]), ...longs], PROFILE);
  assert.deepEqual(renderPlannerDriftNotes(both, PROFILE), []);
});

function shorts6(): StyleSample[] {
  return Array.from({ length: 6 }, (_, i) => sample(`短句${i}`, "react", NOW + i));
}

test("renderFishDriftLines：零数字定性篇幅提示只对 react / ask / chime 触发，绝不对 answer 触发；招牌词提示渲染 tokens", () => {
  const longs = Array.from({ length: 4 }, (_, i) => sample(`${longText}${i}`, "chime", NOW + i));
  const lengthOver = computeStyleDrift(longs, PROFILE);
  assert.equal(lengthOver.lengthOver, true);
  for (const move of ["react", "ask", "chime"] as const) {
    const lines = renderFishDriftLines(lengthOver, PROFILE, move, messages);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^近期常规闲聊偏长/);
    assert.doesNotMatch(lines[0]!, /[0-9%]/);
  }
  assert.deepEqual(renderFishDriftLines(lengthOver, PROFILE, "answer", messages), [], "answer 绝不触发篇幅提示");
  assert.deepEqual(renderFishDriftLines(lengthOver, PROFILE, undefined, messages), [], "未给 move 不触发篇幅提示");
  assert.equal(lengthDriftAppliesTo("answer"), false);
  assert.equal(lengthDriftAppliesTo("riff"), false);
  assert.equal(lengthDriftAppliesTo("chime"), true);
  // 招牌词：任意 move 都可触发，tokens 以「、」连接
  const sig = computeStyleDrift([sample("哼，行吧", "react"), sample("本鱼不干", "ask"), sample("随便", "chime"), sample("再来一句哼", "answer")], PROFILE);
  assert.equal(sig.signatureOver, true);
  assert.deepEqual(renderFishDriftLines(sig, PROFILE, "answer", messages), ["最近招牌口吻「哼、本鱼」出现偏密，这句先自然换个说法。"]);
  // 两者同时超标：篇幅在前、招牌词在后
  const both = computeStyleDrift([sample(longText, "chime"), sample("哼" + longText, "chime"), sample(longText, "react"), sample(longText + "本鱼", "ask")], PROFILE);
  assert.equal(both.lengthOver, true);
  assert.equal(both.signatureOver, true);
  const bothLines = renderFishDriftLines(both, PROFILE, "chime", messages);
  assert.equal(bothLines.length, 2);
  assert.match(bothLines[0]!, /^近期常规闲聊偏长/);
  assert.equal(bothLines[1], "最近招牌口吻「哼、本鱼」出现偏密，这句先自然换个说法。");
  // 不超标 / 冷启动 / 无 profile → []
  assert.deepEqual(renderFishDriftLines(computeStyleDrift(shorts6(), PROFILE), PROFILE, "react", messages), []);
  assert.deepEqual(renderFishDriftLines({ active: false }, PROFILE, "react", messages), []);
  assert.deepEqual(renderFishDriftLines(lengthOver, undefined, "react", messages), []);
  // 模板缺失 → 不渲染不抛错
  assert.deepEqual(renderFishDriftLines(both, PROFILE, "chime", {}), []);
  // 模板坏（缺变量）→ 只返回空数组，不抛
  assert.deepEqual(renderFishDriftLines(both, PROFILE, "chime", { engage_policy_drift_signature: "缺变量 {{tokens}} 与 {{other}}" }), []);
});

test("quantileOf 与 iqrRatioOf：R-7 精确分位且抗单条离群长句", () => {
  assert.equal(quantileOf([], 0.5), 0);
  assert.equal(quantileOf([7], 0.25), 7);
  assert.equal(iqrRatioOf([]), 0);
  assert.equal(iqrRatioOf([0, 0, 0]), 0);
  const uniform = [18, 19, 20, 20, 21, 21, 22, 22, 23, 80];
  assert.equal(quantileOf(uniform, 0.25), 20);
  assert.equal(quantileOf(uniform, 0.5), 21);
  assert.equal(quantileOf(uniform, 0.75), 22);
  assert.ok(Math.abs(iqrRatioOf(uniform) - 2 / 21) < 1e-6);

  const varied = [3, 5, 8, 14, 18, 22, 26, 31, 40, 48];
  assert.ok(Math.abs(iqrRatioOf(varied) - 1.0125) < 1e-6);
});

test("computeStyleDrift：shortLow 单义独立触发、actualIqrRatio 纯观测、multiMsgLow / multiMsgHigh 与冷启动/未配置不触发", () => {
  assert.equal(STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES, 5);
  assert.equal(STYLE_DRIFT_FISH_MAX_LINES, 2);
  const GEMINI_PROFILE: PersonaStyleProfile = {
    lengthP50: 22,
    longRatio: 0.3,
    moves: { react: 0.25, ask: 0.2, chime: 0.3, riff: 0.15, answer: 0.1 },
    signatureRatio: 0.3,
    signatureTokens: ["～", "喵"],
    shortRatio: 0.3,
    multiMsgRatio: 0.45,
  };
  const makeByLens = (lens: readonly number[], move: EngageReplyMove = "chime"): StyleSample[] =>
    lens.map((len, i) => ({ at: NOW + i, chars: len, move, text: "字".repeat(len) }));

  // 未配可选 2 键 → 3 项均为 false
  const plain = computeStyleDrift(makeByLens([18, 19, 20, 21, 22]), PROFILE, { roundSpokeCounts: [1, 1, 1, 1, 1] });
  assert.equal(plain.shortLow, false);
  assert.equal(plain.multiMsgLow, false);
  assert.equal(plain.multiMsgHigh, false);

  // 配了但样本仅 4 条（< 5）→ 3 项均为 false
  const cold = computeStyleDrift(makeByLens([18, 19, 20, 21]), GEMINI_PROFILE, { roundSpokeCounts: [1, 1, 1, 1] });
  assert.equal(cold.shortLow, false);
  assert.equal(cold.multiMsgLow, false);
  assert.equal(cold.multiMsgHigh, false);

  // 5 条无极短句 + 5 轮单发 → shortLow: true, multiMsgLow: true, multiMsgHigh: false
  const noShort = computeStyleDrift(makeByLens([18, 19, 20, 21, 22]), GEMINI_PROFILE, { roundSpokeCounts: [1, 1, 1, 1, 1] });
  assert.equal(noShort.shortLow, true);
  assert.equal(noShort.multiMsgLow, true);
  assert.equal(noShort.multiMsgHigh, false);
  assert.equal(noShort.actualMultiMsgRatio, 0);
  assert.equal(noShort.actualBurstMean, 1);

  // 1 指标 ⇄ 1 动作：无 ≤10 字句（shortRatio=0 < 0.30-0.12）即单义触发 shortLow，同时仍输出实测 actualIqrRatio 供观测
  const variedNoShort = computeStyleDrift(makeByLens([11, 12, 22, 35, 45]), GEMINI_PROFILE, { roundSpokeCounts: [1, 2, 1, 2, 1] });
  assert.equal(variedNoShort.shortLow, true);
  assert.equal(variedNoShort.actualShortRatio, 0);
  assert.ok((variedNoShort.actualIqrRatio ?? 0) >= 0.55);

  // 5 轮高频连发 → multiMsgHigh: true, multiMsgLow: false
  const highBurst = computeStyleDrift(makeByLens([4, 8, 18, 28, 36]), GEMINI_PROFILE, { roundSpokeCounts: [3, 2, 3, 2, 2] });
  assert.equal(highBurst.multiMsgHigh, true);
  assert.equal(highBurst.multiMsgLow, false);
  assert.equal(highBurst.actualMultiMsgRatio, 1);
  assert.equal(highBurst.actualBurstMean, 2.4);

  // 健康样本（含 2/5=0.40 极短句）+ 多条率 40% → 全 false
  const healthy = computeStyleDrift(makeByLens([4, 8, 18, 28, 36]), GEMINI_PROFILE, { roundSpokeCounts: [1, 2, 1, 2, 1] });
  assert.equal(healthy.shortLow, false);
  assert.equal(healthy.multiMsgLow, false);
  assert.equal(healthy.multiMsgHigh, false);

  // 多条拆发 messageChars 展开统计
  const multiSamples: StyleSample[] = [
    { at: NOW, chars: 2, move: "chime", text: "啊？", messageChars: [2, 8] },
    { at: NOW + 1, chars: 20, move: "chime", text: "字".repeat(20), messageChars: [20, 35] },
    { at: NOW + 2, chars: 40, move: "chime", text: "字".repeat(40) },
  ];
  const expanded = computeStyleDrift(multiSamples, GEMINI_PROFILE);
  assert.equal(expanded.active, true);
  assert.equal(expanded.actualShortRatio, 0.4);
  assert.equal(expanded.shortLow, false);

  // F-413367df049a：纯非文字滑窗（0 条文字样本 + 5 轮单发）仍激活 multiMsgLow，不误报文字侧偏差
  const nonTextOnly = computeStyleDrift([], GEMINI_PROFILE, { roundSpokeCounts: [1, 1, 1, 1, 1] });
  assert.equal(nonTextOnly.active, true);
  assert.equal(nonTextOnly.multiMsgLow, true);
  assert.equal(nonTextOnly.multiMsgHigh, false);
  assert.equal(nonTextOnly.actualMultiMsgRatio, 0);
  assert.equal(nonTextOnly.actualBurstMean, 1);
  assert.equal(nonTextOnly.lengthOver, false);
  assert.equal(nonTextOnly.shortLow, false);
  assert.equal(nonTextOnly.riffOver, false);
  assert.equal(nonTextOnly.signatureOver, false);
  assert.deepEqual(renderFishDriftLines(nonTextOnly, GEMINI_PROFILE, "chime", messages), [
    messages["engage_policy_drift_multi_low"]!,
  ]);
});

test("renderFishDriftLines：新模板按 move 门控（绝不对 answer 触发），lengthOver 优先于 shortLow，单拍最多 2 条封顶", () => {
  const GEMINI_PROFILE: PersonaStyleProfile = {
    lengthP50: 22,
    longRatio: 0.3,
    moves: { react: 0.25, ask: 0.2, chime: 0.3, riff: 0.15, answer: 0.1 },
    signatureRatio: 0.3,
    signatureTokens: ["～", "喵"],
    shortRatio: 0.3,
    multiMsgRatio: 0.45,
  };
  const shortAndLow = { active: true, shortLow: true, multiMsgLow: true };
  assert.deepEqual(renderFishDriftLines(shortAndLow, GEMINI_PROFILE, "chime", messages), [
    messages["engage_policy_drift_short"]!,
    messages["engage_policy_drift_multi_low"]!,
  ]);
  // lengthOver 优先于 shortLow 互斥
  const bothLen = { active: true, lengthOver: true, shortLow: true, multiMsgHigh: true };
  const bothLines = renderFishDriftLines(bothLen, GEMINI_PROFILE, "chime", messages);
  assert.equal(bothLines.length, 2);
  assert.match(bothLines[0]!, /^近期常规闲聊偏长/);
  assert.equal(bothLines[1], messages["engage_policy_drift_multi_high"]!);
  // 优先级封顶：lengthOver + multiMsgLow + signatureOver 同时命中时仅输出前 2 条（length + multi_low）
  const triple = { active: true, lengthOver: true, multiMsgLow: true, signatureOver: true };
  const tripleLines = renderFishDriftLines(triple, GEMINI_PROFILE, "chime", messages);
  assert.equal(tripleLines.length, STYLE_DRIFT_FISH_MAX_LINES);
  assert.match(tripleLines[0]!, /^近期常规闲聊偏长/);
  assert.equal(tripleLines[1], messages["engage_policy_drift_multi_low"]!);
  // answer 与未给 move 一律不触发篇幅、极短句、多条提醒
  assert.deepEqual(renderFishDriftLines({ active: true, lengthOver: true, shortLow: true, multiMsgLow: true, multiMsgHigh: true }, GEMINI_PROFILE, "answer", messages), []);
  assert.deepEqual(renderFishDriftLines({ active: true, shortLow: true, multiMsgLow: true }, GEMINI_PROFILE, undefined, messages), []);
  // 每条新模板码点数 ≤ 120 且正交（multi_low 不再混提表情包）
  assert.equal(messages["engage_policy_drift_multi_low"]?.includes("表情包"), false);
  for (const key of ["engage_policy_drift_short", "engage_policy_drift_multi_low", "engage_policy_drift_multi_high"] as const) {
    const tpl = messages[key] ?? "";
    assert.ok(tpl.length > 0 && [...tpl].length <= 120, `${key} 长度必须在 1..120 码点`);
    assert.equal(tpl.includes("\n"), false, `${key} 必须是单行模板`);
  }
});

test("buildPlannerTask：driftNotes 非空时以「；」接在 [客观场感] 末尾并压成单行；缺省不追加", () => {
  const items: PolicyChatMessage[] = [{ messageId: 1, userId: "u1", nickname: "甲", text: "有人吗", at: NOW }];
  const base = buildPlannerTask({ items, recent: [], snapshot: createSocialStateTracker().snapshot(CHAT, NOW), botSpeaks: [] });
  assert.match(base, /\[客观场感\]\n近 10 分钟：/);
  assert.equal(base.includes("风格偏差"), false);
  const withNotes = buildPlannerTask({
    items,
    recent: [],
    snapshot: createSocialStateTracker().snapshot(CHAT, NOW),
    botSpeaks: [],
    driftNotes: ["风格偏差： riff 偏多", "风格偏差：\n偏长"],
  });
  const objective = withNotes.split("[客观场感]\n")[1]!;
  assert.match(objective, /；风格偏差： riff 偏多；风格偏差： 偏长$/);
  assert.equal(objective.includes("\n"), false, "driftNotes 压成单行，不多出一行");
  const empty = buildPlannerTask({ items, recent: [], snapshot: createSocialStateTracker().snapshot(CHAT, NOW), botSpeaks: [], driftNotes: [] });
  assert.equal(empty, base);
});

test("renderPlannerGuidance：extraLines 追加在 move / angle / target 之后、内部无空行、压成单行", () => {
  const snapshot = createSocialStateTracker().snapshot(CHAT, NOW);
  const g = renderPlannerGuidance(snapshot, { move: "chime", angle: "顺着接一句", targetMsgId: "m1", extraLines: ["近期常规闲聊偏长，这次大约 16 字上下顺口说完就行。", "多行\n第二行"] }, messages);
  assert.ok(g);
  const lines = g!.split("\n");
  assert.equal(lines[0], "[群聊旁听状态]");
  assert.match(lines[1]!, /^说话方式倾向：用大白话/);
  assert.equal(lines[2], "建议切入：顺着接一句（仅作参考，以实看内容为准）");
  assert.equal(lines[3], "重点可接消息 [m:m1]");
  assert.equal(lines[4], "近期常规闲聊偏长，这次大约 16 字上下顺口说完就行。");
  assert.equal(lines[5], "多行 第二行");
  assert.equal(lines.length, 6);
  // 不传 extraLines 与旧行为一致
  const legacy = renderPlannerGuidance(snapshot, { move: "chime", angle: "顺着接一句", targetMsgId: "m1" }, messages);
  assert.equal(legacy!.split("\n").length, 4);
});

// ───────────────────────── 4. style-hint 招牌词白名单 ─────────────────────────

test("detectStyleHint 带 allowSignatureTokens：人格招牌词不误杀（卧槽 / ♪ / ～ 归一 / 英文大小写），非白名单照常提醒", () => {
  const entry = (text: string, at: number) => ({ text, at });
  // closer：♪ 连句两次
  const melody = [entry("好耶♪", NOW - 2_000), entry("行吧♪", NOW - 1_000)];
  assert.deepEqual(detectStyleHint(melody, NOW), { code: "style_hint_closer", token: "♪" });
  assert.equal(detectStyleHint(melody, NOW, { allowSignatureTokens: ["♪", "～"] }), null, "爱莉希雅的 ♪ 是人格本色");
  // ～ / ~ 归一
  const wave = [entry("好耶～", NOW - 2_000), entry("行吧~", NOW - 1_000)];
  assert.deepEqual(detectStyleHint(wave, NOW), { code: "style_hint_closer", token: "～" });
  assert.equal(detectStyleHint(wave, NOW, { allowSignatureTokens: ["~"] }), null);
  // opener：卧槽 连句两次（grok）
  const wow = [entry("卧槽，这都行", NOW - 2_000), entry("卧槽，离谱", NOW - 1_000)];
  assert.deepEqual(detectStyleHint(wow, NOW), { code: "style_hint_opener", token: "卧槽" });
  assert.equal(detectStyleHint(wow, NOW, { allowSignatureTokens: ["卧槽", "妈的"] }), null);
  // 英文不分大小写
  const lol = [entry("LOL 笑死", NOW - 2_000), entry("LOL 真的", NOW - 1_000)];
  assert.deepEqual(detectStyleHint(lol, NOW), { code: "style_hint_opener", token: "LOL" });
  assert.equal(detectStyleHint(lol, NOW, { allowSignatureTokens: ["lol"] }), null);
  // 白名单不命中的 token 照常提醒（鲸鱼娘的「本鱼」不是 closer particle，不干扰「哼」）
  const hum = [entry("真拿你没办法哼", NOW - 2_000), entry("知道了哼", NOW - 1_000)];
  assert.deepEqual(detectStyleHint(hum, NOW, { allowSignatureTokens: ["本鱼"] }), { code: "style_hint_closer", token: "哼" });
  assert.equal(detectStyleHint(hum, NOW, { allowSignatureTokens: ["哼", "本鱼"] }), null);
  // 白名单命中 closer 后继续看下一优先级（opener / dash 仍可触发）
  const mixed = [entry("卧槽——离谱", NOW - 2_000), entry("卧槽——真的", NOW - 1_000)];
  assert.equal(detectStyleHint(mixed, NOW, { allowSignatureTokens: ["卧槽"] })?.code, "style_hint_dash", "closer / opener 被白名单放过后，破折号提醒仍生效");
  // 空白名单 / 缺省 options 与接入前行为一致
  assert.equal(detectStyleHint(melody, NOW, {})?.code, "style_hint_closer");
  assert.equal(detectStyleHint(melody, NOW, { allowSignatureTokens: [] })?.code, "style_hint_closer");
});

// ───────────────────────── 5. 中间件 ─────────────────────────

type StreamCall = { systemPrompt?: string; messages: Message[]; tools?: unknown[] };
type Reply = AssistantMessage | ((call: { index: number; context: StreamCall }) => AssistantMessage | Promise<AssistantMessage>);
const REF = { provider: "faux", modelId: "faux-1" };

function asst(content: unknown, stopReason: string, u?: Usage): AssistantMessage {
  return { role: "assistant", content, stopReason, api: "faux", provider: "faux", model: "faux-1", usage: u, timestamp: NOW } as unknown as AssistantMessage;
}
function toolCall(id: string, name: string, args: unknown): AssistantMessage {
  return asst([{ type: "toolCall", id, name, arguments: args }], "toolUse");
}
function makeFakeModels(replies: Reply[]) {
  const calls: Array<{ context: StreamCall }> = [];
  const models = {
    getModel: (provider: string, modelId: string) =>
      provider === REF.provider && modelId === REF.modelId ? { id: modelId, provider, api: "openai-completions", reasoning: true } : undefined,
    streamSimple: (_model: { id: string; provider: string }, context: StreamCall) => {
      const index = calls.length;
      calls.push({ context });
      return {
        result: async () => {
          const reply = replies[index];
          if (!reply) throw new Error(`unexpected extra LLM call #${index}`);
          return typeof reply === "function" ? reply({ index, context }) : reply;
        },
      };
    },
  };
  return { models: models as never, calls };
}
function lastUserText(list: Message[]): string {
  const last = [...list].reverse().find((m) => m.role === "user");
  assert.ok(last, "应有 user 消息");
  const content = last.content;
  return typeof content === "string" ? content : content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");
}
function msg(id: number, text = `消息${id}`): PolicyChatMessage {
  return { messageId: id, userId: 10000 + id, nickname: `群友${id}`, text, at: NOW - 1_000 };
}
/** 一次 evaluate 只消耗一跳（校验通过即 stop 早退），所以每个决策只放一条 toolCall 回复。 */
const replyWith = (move: EngageReplyMove): AssistantMessage => toolCall("c1", ENGAGE_PLANNER_TOOL_NAME, { action: "reply", reason: "r", move });
const skipWith = (reason = "无需介入"): AssistantMessage => toolCall("c1", ENGAGE_PLANNER_TOOL_NAME, { action: "no_reply", reason });
const plan = (...replies: AssistantMessage[]) => makeFakeModels(replies);
function makeDeps(models: unknown, overrides: Record<string, unknown> = {}) {
  return {
    modeOf: () => "planner" as const,
    plannerCandidatesOf: () => [REF],
    personaTextOf: () => "测试人格",
    personaStyleProfileOf: () => PROFILE,
    models: models as never,
    messages,
    now: () => NOW,
    ...overrides,
  };
}

test("中间件：放行拍按 beatId 回填 move 进滑窗风格样本；无 beatId / 未登记 beatId 不带 move；FIFO 上限 64", async () => {
  assert.equal(BEAT_MOVES_KEEP, 64);
  const mw = createEngagePolicyMiddleware(makeDeps(plan(replyWith("riff")).models));
  const d1 = await mw.evaluate({ chatKey: CHAT, items: [msg(1)], recent: [], now: NOW });
  assert.equal(d1.action, "allow");
  assert.equal(d1.move, "riff");
  mw.onRoundFinished(CHAT, { at: NOW + 1, kind: "ambient", spokeCount: 1, spokenTexts: ["短句哼"], beatId: d1.beatId });
  const samples = mw.snapshot(CHAT, NOW);
  assert.ok(samples, "snapshot 可读");
  // 直接读 tracker 不可得：经 allowedSignatureTokens 侧面验证样本已入库（最新一条命中「哼」但样本 < 4 不超标 → 白名单仍放行）
  assert.deepEqual(mw.allowedSignatureTokens?.(CHAT, PROFILE), ["哼", "本鱼"]);
  // 无 beatId 的轮：不带 move，但仍是合法样本
  mw.onRoundFinished(CHAT, { at: NOW + 2, kind: "ambient", spokeCount: 1, spokenTexts: ["本鱼觉得行"] });
  // 未知 beatId：不伪造 move
  mw.onRoundFinished(CHAT, { at: NOW + 3, kind: "ambient", spokeCount: 1, spokenTexts: ["再来一句"], beatId: "beat-unknown" });
  // 调用方已自带 move：以调用方为准
  mw.onRoundFinished(CHAT, { at: NOW + 4, kind: "ambient", spokeCount: 1, spokenTexts: ["自带动作"], beatId: "beat-x", move: "answer" });
  // 4 条样本里 2 条命中招牌词 = 50% > 35%，但最新一条「自带动作」未命中 → 不超标 → 白名单仍放行
  assert.deepEqual(mw.allowedSignatureTokens?.(CHAT, PROFILE), ["哼", "本鱼"]);
  // 再来一条命中最新的 → 超标 → 收回白名单
  mw.onRoundFinished(CHAT, { at: NOW + 5, kind: "ambient", spokeCount: 1, spokenTexts: ["哼"] });
  assert.deepEqual(mw.allowedSignatureTokens?.(CHAT, PROFILE), [], "招牌词超标时收回白名单，交还 style-hint");
  // 无 profile / 没配招牌词：白名单恒空
  assert.deepEqual(mw.allowedSignatureTokens?.(CHAT, undefined), []);
  assert.deepEqual(mw.allowedSignatureTokens?.(CHAT, { ...PROFILE, signatureTokens: [] }), []);
  assert.deepEqual(mw.allowedSignatureTokens?.("qq:group:nosamples", PROFILE), ["哼", "本鱼"]);
  // FIFO：放行 65 拍不同 beatId 后最早一条被挤出（不抛错即可）
  const many = createEngagePolicyMiddleware(makeDeps(plan(...Array.from({ length: 70 }, () => toolCall("c", ENGAGE_PLANNER_TOOL_NAME, { action: "reply", reason: "r", move: "ask" }))).models));
  for (let i = 0; i < 70; i++) {
    const d = await many.evaluate({ chatKey: CHAT, items: [msg(1000 + i)], recent: [], now: NOW + i });
    assert.ok(d.beatId);
  }
  many.onRoundFinished(CHAT, { at: NOW + 100, kind: "ambient", spokeCount: 1, spokenTexts: ["x"], beatId: "beat-first" });
});

test("中间件：零数字机械调度闭环——riff 超标动态裁剪 allowedMoves（不向裁判塞数字）；主鱼收到档位与例句尾注", async () => {
  // 第 1 拍放行 riff 后（actual 100% >= target 20% 且刚用过 riff），第 2 拍即拔除 riff，裁判改选 ask
  const fake = plan(replyWith("riff"), replyWith("ask"));
  const mw = createEngagePolicyMiddleware(makeDeps(fake.models));
  const d1 = await mw.evaluate({ chatKey: CHAT, items: [msg(1)], recent: [], now: NOW });
  assert.equal(d1.action, "allow");
  assert.equal(d1.move, "riff");
  mw.onRoundFinished(CHAT, { at: NOW + 500, kind: "ambient", spokeCount: 1, spokenTexts: ["短句0"], beatId: d1.beatId });
  assert.equal(lastUserText(fake.calls[0]!.context.messages).includes("风格偏差"), false);

  // 第 2 拍：riff 刚用过且超标 → 动态拔除 riff 枚举，裁判改选 ask
  const d2 = await mw.evaluate({ chatKey: CHAT, items: [msg(2)], recent: [], now: NOW + 2_000 });
  const task2 = lastUserText(fake.calls[1]!.context.messages);
  assert.equal(task2.includes("风格偏差"), false);
  const moveEnum2 = ((fake.calls[1]!.context.tools?.[0]?.parameters as { properties?: { move?: { enum?: string[] } } } | undefined)?.properties?.move?.enum) ?? [];
  assert.equal(moveEnum2.includes("riff"), false, "第 2 拍 riff 超标应从枚举中拔除");
  assert.ok(moveEnum2.includes("ask"));
  assert.equal(d2.action, "allow");
  assert.equal(d2.move, "ask");
  assert.ok(d2.allowedMoves && !d2.allowedMoves.includes("riff"));
  assert.doesNotMatch(d2.guidance ?? "", /近期常规闲聊偏长|招牌口吻/);
  assert.match(d2.guidance ?? "", /说话方式倾向：.*短问/);
});

test("中间件：篇幅超标时主鱼 [群聊旁听状态] 追加零数字定性 drift 行（react 触发、answer 不触发、riff 不触发）且挂 styleEnvelope", async () => {
  const fake = makeFakeModels([
    replyWith("chime"),
    replyWith("react"),
    replyWith("ask"),
    replyWith("riff"),
    ({ context }) => {
      const e = ((context.tools?.[0]?.parameters as { properties?: { move?: { enum?: EngageReplyMove[] } } })?.properties?.move?.enum) ?? [];
      return replyWith(e.includes("react") ? "react" : e.includes("chime") ? "chime" : e[0]!);
    },
    replyWith("answer"),
    replyWith("riff"),
  ]);
  const mw = createEngagePolicyMiddleware(makeDeps(fake.models));
  for (let i = 0; i < 4; i++) {
    const d = await mw.evaluate({ chatKey: CHAT, items: [msg(i + 1)], recent: [], now: NOW + i * 1_000 });
    assert.equal(d.action, "allow");
    mw.onRoundFinished(CHAT, { at: NOW + i * 1_000 + 500, kind: "ambient", spokeCount: 1, spokenTexts: [`${longText}${i}`], beatId: d.beatId });
  }
  // 4 条样本：chime/react/ask/riff 各 1 (25%)，react 目标 30% 可选；先检查 d5
  const d5 = await mw.evaluate({ chatKey: CHAT, items: [msg(5)], recent: [], now: NOW + 5_000 });
  assert.equal(d5.move, "react");
  assert.ok(d5.guidance);
  const lines = d5.guidance!.split("\n");
  assert.equal(lines[0], "[群聊旁听状态]");
  assert.match(lines[1]!, /^说话方式倾向：.*直觉反应/);
  assert.match(lines[2]!, /^近期常规闲聊偏长/, "零数字 drift 行紧跟在 move 之后、整段无空行");
  assert.doesNotMatch(lines[2]!, /[0-9%]/);
  assert.match(lines[3]!, /^近 10 分钟你已插话 4 次/, "dense 态客观场感照旧排在 drift 行之后");
  assert.equal(d5.guidance!.includes("\n\n"), false);
  assert.equal(lastUserText(fake.calls[4]!.context.messages).includes("风格偏差"), false);
  assert.equal(d5.scheduledSlot, "single");
  assert.ok(d5.styleEnvelope);
  assert.equal(d5.styleEnvelope!.tier, "single");
  // answer：不拿篇幅提示，tier=warm，无长度压缩包络
  const d6 = await mw.evaluate({ chatKey: CHAT, items: [msg(6)], recent: [], now: NOW + 6_000 });
  assert.equal(d6.move, "answer");
  assert.equal(d6.scheduledSlot, "warm");
  assert.equal(d6.styleEnvelope, undefined);
  assert.doesNotMatch(d6.guidance ?? "", /近期常规闲聊偏长/);
  assert.match(d6.guidance ?? "", /说话方式倾向：把话说清/);
  // riff：把 riff 占比拉到低于 target 20% 后验证 riff 也不拿篇幅提示
  mw.onRoundFinished(CHAT, { at: NOW + 6_500, kind: "ambient", spokeCount: 1, spokenTexts: [`${longText}4`], move: "react" });
  mw.onRoundFinished(CHAT, { at: NOW + 6_600, kind: "ambient", spokeCount: 1, spokenTexts: [`${longText}5`], move: "chime" });
  const d7 = await mw.evaluate({ chatKey: CHAT, items: [msg(7)], recent: [], now: NOW + 7_000 });
  assert.equal(d7.move, "riff");
  assert.doesNotMatch(d7.guidance ?? "", /近期常规闲聊偏长/);
});

test("中间件：未提供 personaStyleProfileOf / 读失败 / tracker 未实现 recentStyleSamples 时偏差闭环按冷启动不触发，决策不受影响", async () => {
  const base = makeDeps(plan(replyWith("react")).models);
  const noDeps = createEngagePolicyMiddleware({ ...base, personaStyleProfileOf: undefined });
  const failing = createEngagePolicyMiddleware({ ...base, personaStyleProfileOf: async () => { throw new Error("boom"); } });
  const legacyTracker = createEngagePolicyMiddleware({
    ...base,
    // 用一个没实现 recentStyleSamples 的 tracker 替身不可注入（中间件内部自建），改为验证 allowedSignatureTokens 在无样本群不抛
    plannerCandidatesOf: () => [REF],
  });
  for (const mw of [noDeps, failing, legacyTracker]) {
    for (let i = 0; i < 5; i++) {
      const d = await mw.evaluate({ chatKey: CHAT, items: [msg(i + 1)], recent: [], now: NOW + i });
      assert.equal(d.action, "allow");
      assert.doesNotMatch(d.guidance ?? "", /近期常规闲聊偏长|招牌口吻/);
      mw.onRoundFinished(CHAT, { at: NOW + i, kind: "ambient", spokeCount: 1, spokenTexts: [longText], beatId: d.beatId });
    }
    assert.doesNotThrow(() => mw.allowedSignatureTokens?.(CHAT, PROFILE));
  }
  // personaStyleProfileOf 允许 async
  const lazy = createEngagePolicyMiddleware({ ...base, personaStyleProfileOf: async () => PROFILE });
  const d = await lazy.evaluate({ chatKey: CHAT, items: [msg(1)], recent: [], now: NOW });
  assert.equal(d.action, "allow");
  assert.deepEqual(lazy.allowedSignatureTokens?.(CHAT, PROFILE), ["哼", "本鱼"]);
});

// ───────────────────────── 6a. style-eval 纯函数 ─────────────────────────

test("style-eval：groupMatcherOf / isRegularOutbound / lights", () => {
  const m = groupMatcherOf("659976571")!;
  assert.equal(m("qq:group:659976571"), true);
  assert.equal(m("qq:group:659976571#鲸鱼娘"), true);
  assert.equal(m("qq:group:123"), false);
  assert.equal(groupMatcherOf("qq:group:42")!("qq:group:42"), true);
  assert.equal(groupMatcherOf("qq:group:42#grok")!("qq:group:42"), true);
  assert.equal(groupMatcherOf(undefined), undefined);
  assert.equal(groupMatcherOf("") , undefined);
  // 常规出站过滤
  assert.equal(isRegularOutbound("今天天气不错"), true);
  assert.equal(isRegularOutbound("  /draw 一只猫"), false, "命令回执");
  assert.equal(isRegularOutbound("pos: 1girl, solo"), false, "直通词");
  assert.equal(isRegularOutbound("neg: lowres"), false);
  assert.equal(isRegularOutbound("[screenshot-aborted]"), false, "机械码");
  assert.equal(isRegularOutbound("新闻 https://example.com/a"), false, "带链接播报");
  assert.equal(isRegularOutbound("   "), false);
  // 灯
  assert.equal(lightOfP50(16, 16).light, "green");
  assert.equal(lightOfP50(19, 16).light, "green", "±3 字内 🟢");
  assert.equal(lightOfP50(22, 16).light, "yellow", "±6 字内 🟡");
  assert.equal(lightOfP50(30, 16).light, "red");
  assert.equal(lightOfP50(8, 16).light, "yellow");
  assert.equal(lightOfP50(8, undefined).light, "none");
  assert.equal(lightOfRatio(0.25, 0.2).light, "green");
  assert.equal(lightOfRatio(0.35, 0.2).light, "yellow");
  assert.equal(lightOfRatio(0.5, 0.2).light, "red");
  assert.equal(lightOfRatio(0, 0.35).light, "red", "过低同样算偏离");
  assert.equal(lightOfRatio(0, 0.2).light, "yellow", "差 0.20 恰在 🟡 边界");
  assert.equal(lightOfRatio(0.1, undefined).light, "none");
});

test("style-eval：buildBeatAttributions 按 beatId 关联 decision / outcome，只收 spokeCount > 0 且非异常轮；buildStyleSamples 按 move 归因", () => {
  const dec = (beatId: string, move: EngageReplyMove, persona = "鲸鱼娘") => ({
    v: 1 as const, kind: "decision" as const, beatId, ts: NOW - 30_000, at: "x", chatKey: CHAT, persona, mode: "planner" as const, action: "allow" as const, reason: "r", move,
    elapsedMs: 10, snapshot: { botSpeaksInWindow: 0, peerMsgsInWindow: 1, botSharePercent: 0, consecutiveQuietBeats: 0, peerMsgsSinceLastBotSpeak: 1 }, recentCount: 0,
  });
  const outc = (beatId: string, over: Record<string, unknown> = {}) => ({
    v: 1 as const, kind: "outcome" as const, beatId, ts: NOW, at: "x", chatKey: CHAT, spokeCount: 1, firstSpoken: "短句哼", ...over,
  });
  const records = [dec("b1", "riff"), outc("b1"), dec("b2", "ask"), outc("b2", { status: "error" }), outc("b3"), dec("b4", "chime"), outc("b4", { spokeCount: 0 })];
  const beats = buildBeatAttributions(records);
  assert.deepEqual([...beats.keys()], ["b1"], "异常轮 / 无 decision / 沉默轮都不算放行拍");
  assert.equal(beats.get("b1")?.move, "riff");
  assert.equal(beats.get("b1")?.persona, "鲸鱼娘");
  // 样本归因：文本指纹优先
  const lines = [
    { at: NOW - 500, chat: CHAT, text: "短句哼", kind: "out" as const },
    { at: NOW - 400, chat: CHAT, text: "没归因的一句", kind: "out" as const },
    { at: NOW - 300, chat: CHAT, text: "pos: 1girl", kind: "out" as const },
  ];
  const samples = buildStyleSamples(lines, CHAT, new Map([[CHAT, [...beats.values()]]]));
  assert.equal(samples.length, 2, "直通词不进常规样本");
  assert.equal(samples[0]?.move, "riff");
  assert.equal(samples[1]?.move, undefined);
  assert.equal(samples[0]?.chars, 3);
  assert.equal(samples[0]?.zeroPunct, true);
  assert.equal(samples[0]?.singleParagraph, true);
  // 时间窗兜底：拍无指纹时按 (fromTs − 2s, toTs + 3s] 归因
  const noPrint = buildBeatAttributions([dec("b9", "ask"), outc("b9", { firstSpoken: undefined })]);
  const byTime = buildStyleSamples([{ at: NOW - 100, chat: CHAT, text: "随便", kind: "out" }], CHAT, new Map([[CHAT, [...noPrint.values()]]]));
  assert.equal(byTime[0]?.move, "ask");
});

test("style-eval：evaluateStyleGroup 对照人格目标出红绿灯；evaluateStyleLogs 读夹具目录并按群输出", () => {
  const samples = [
    ...Array.from({ length: 6 }, (_, i): StyleEvalSample => ({ at: NOW + i, chars: 16 + i, singleParagraph: true, zeroPunct: i % 2 === 0, move: i < 2 ? "react" : i < 4 ? "ask" : "chime", text: `样本${i}` })),
  ];
  const g = evaluateStyleGroup(samples, PROFILE, CHAT, "鲸鱼娘");
  assert.equal(g.samples, 6);
  assert.equal(g.p50.actual, 19, "16..21 的中位数 (18+19)/2 四舍五入为 19");
  assert.equal(g.p50.target, 16);
  assert.equal(g.p50.light, "green");
  assert.equal(g.long.actual, 0);
  assert.equal(g.long.light, "green");
  assert.equal(g.zeroPunct.actual, 0.5);
  assert.equal(g.zeroPunct.light, "none");
  assert.equal(g.singleParagraph.light, "none");
  assert.equal(g.moveSamples, 6);
  assert.equal(g.moves.react.actual, 2 / 6);
  assert.equal(g.moves.react.light, "green");
  assert.equal(g.moves.chime.light, "green");
  assert.equal(g.moves.riff.actual, 0);
  assert.equal(g.moves.riff.light, "yellow", "riff 目标 20% 实测 0%：差 0.20 恰在 🟡 边界（> 0.20 才 🔴，见 lights 用例）");
  assert.equal(g.signature.actual, 0);
  assert.equal(g.signature.light, "yellow", "招牌词目标 20% 实测 0%：差 0.2 ≤ 0.2 🟡");
  // move 归因不足 4 → move 目标列全为 —
  const few = evaluateStyleGroup(samples.slice(0, 2), PROFILE, CHAT, "鲸鱼娘");
  assert.equal(few.moves.react.light, "none");
  assert.equal(few.moves.react.target, undefined);
  // 无 profile：目标列全为 —
  const noProfile = evaluateStyleGroup(samples, undefined, CHAT, "默认");
  assert.equal(noProfile.hasProfile, false);
  assert.equal(noProfile.p50.light, "none");

  const dir = mkdtempSync(join(tmpdir(), "yg-style-eval-"));
  try {
    const chatlogDir = join(dir, "chatlog");
    const plannerDir = join(dir, "planner-log");
    const day = localDayOf(NOW);
    mkdirSync(join(chatlogDir, day), { recursive: true });
    mkdirSync(plannerDir, { recursive: true });
    const file = join(chatlogDir, day, "qq_group_900001.jsonl");
    const outLines = ["短句哼", "本鱼觉得这个事情真的很有意思所以多说两句看看长度", "/draw 一只猫", "pos: 1girl", "新闻 https://x.y/z", "普通一句"];
    writeFileSync(file, outLines.map((text) => JSON.stringify({ at: NOW - 60_000, chat: CHAT, from: "fish", text, kind: "out" })).join("\n") + "\n");
    writeFileSync(join(chatlogDir, day, "qq_group_900002.jsonl"), JSON.stringify({ at: NOW - 60_000, chat: "qq:group:900002", from: "fish", text: "别的群", kind: "out" }) + "\n");
    writeFileSync(join(chatlogDir, day, "broken.jsonl"), "{not json\n" + JSON.stringify({ at: 1, chat: "x" }) + "\n");
    const decision = (beatId: string, move: EngageReplyMove) => ({ v: 1, kind: "decision", beatId, ts: NOW - 61_000, at: "x", chatKey: CHAT, persona: "鲸鱼娘", mode: "planner", action: "allow", reason: "r", move, elapsedMs: 1, snapshot: { botSpeaksInWindow: 0, peerMsgsInWindow: 1, botSharePercent: 0, consecutiveQuietBeats: 0, peerMsgsSinceLastBotSpeak: 1 }, recentCount: 0 });
    writeFileSync(join(plannerDir, `${day}.jsonl`), [
      decision("b1", "riff"),
      { v: 1, kind: "outcome", beatId: "b1", ts: NOW - 59_000, at: "x", chatKey: CHAT, spokeCount: 1, firstSpoken: "短句哼" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const loaded = loadChatlogOutbound(chatlogDir, [day]);
    assert.equal(loaded.byChat.get(CHAT)?.length, 6);
    assert.equal(loaded.badLines, 2, "坏行 + 形状不对各计 1");
    assert.equal(loadChatlogOutbound(chatlogDir, [day], { groupMatch: groupMatcherOf("900002") }).byChat.get(CHAT), undefined);

    const report = evaluateStyleLogs({ now: NOW, days: 1, chatlogDir, plannerLogDir: plannerDir, prompts: loadPrompts(PROMPTS) });
    assert.equal(report.groups.length, 2);
    const g1 = report.groups.find((g) => g.chatKey === CHAT)!;
    assert.equal(g1.persona, "鲸鱼娘", "按 planner-log 该群最新人格匹配");
    assert.equal(g1.samples, 3, "常规出站只有 3 条（排除命令 / 直通词 / 链接）");
    assert.equal(g1.moveSamples, 1);
    assert.equal(g1.moves.riff.actual, 1);
    const g2 = report.groups.find((g) => g.chatKey === "qq:group:900002")!;
    assert.equal(g2.persona, "默认");
    assert.ok(report.warnings.some((w) => w.includes("qq:group:900002") && w.includes("按「默认」")));
    // --group / --persona 过滤
    const filtered = evaluateStyleLogs({ now: NOW, days: 1, chatlogDir, plannerLogDir: plannerDir, group: "900001", persona: "grok", prompts: loadPrompts(PROMPTS) });
    assert.equal(filtered.groups.length, 1);
    assert.equal(filtered.groups[0]!.persona, "grok");
    assert.equal(filtered.groups[0]!.p50.target, 16, "grok 的 P50 目标");
    // 渲染
    const text = renderStyleEvalReport(report);
    assert.match(text, /-- 群 qq:group:900001（人格：鲸鱼娘；常规出站 3 条，move 归因 1 条）/);
    assert.match(text, /P50 字数/);
    assert.match(text, />28字占比/);
    assert.match(text, /0标点占比/);
    assert.match(text, /单段占比/);
    assert.match(text, /react 占比\(样本不足\)/);
    assert.match(text, /riff 占比\(样本不足\)/);
    assert.match(text, /招牌词占比\(哼\/本鱼\)/);
    assert.match(text, /🟢|🟡|🔴/);
    const lights = styleEvalLightSummary(report);
    assert.equal(lights.green + lights.yellow + lights.red > 0, true);
    // 空目录安全
    const empty = evaluateStyleLogs({ now: NOW, days: 1, chatlogDir: join(dir, "nope"), plannerLogDir: join(dir, "nope2"), prompts: loadPrompts(PROMPTS) });
    assert.equal(empty.groups.length, 0);
    assert.ok(empty.warnings.some((w) => w.includes("原话簿目录不存在")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function localDayOf(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

test("style-eval：parseStyleEvalArgs 缺省与校验；CLI --help 与空目录冒烟", () => {
  const args = parseStyleEvalArgs([]);
  assert.equal(args.days, 7);
  assert.equal(args.json, false);
  assert.equal(args.group, undefined);
  const full = parseStyleEvalArgs(["--days=3", "--chatlog-dir", "/a", "--planner-log-dir", "/b", "--group", "659976571", "--persona", "grok", "--json"]);
  assert.deepEqual(full, { days: 3, chatlogDir: "/a", plannerLogDir: "/b", group: "659976571", persona: "grok", json: true });
  assert.throws(() => parseStyleEvalArgs(["--days", "0"]), /--days 必须是 1\.\.30/);
  assert.throws(() => parseStyleEvalArgs(["--days", "31"]), /--days 必须是 1\.\.30/);
  assert.throws(() => parseStyleEvalArgs(["--days"]), /参数 --days 缺少值/);
  assert.throws(() => parseStyleEvalArgs(["--group"]), /参数 --group 缺少值/);
  assert.throws(() => parseStyleEvalArgs(["--days", "1", "--days", "2"]), /参数重复：--days/);
  assert.throws(() => parseStyleEvalArgs(["--nope"]), /不认识的参数：--nope/);
  const help = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "style-eval.ts"), "--help"], { encoding: "utf8", cwd: REPO_ROOT });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /npm run style:eval/);
  const empty = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "style-eval.ts"), "--chatlog-dir", "/tmp/yg-none", "--planner-log-dir", "/tmp/yg-none2", "--json"], { encoding: "utf8", cwd: REPO_ROOT });
  assert.equal(empty.status, 0, empty.stderr);
  const parsed = JSON.parse(empty.stdout) as { groups: unknown[]; warnings: string[] };
  assert.equal(parsed.groups.length, 0);
});

// ───────────────────────── 6b. style-replay 纯函数 ─────────────────────────

const FIXTURE_LINES: ReplayChatlogLine[] = [
  { at: 1766040000000, chat: "qq:group:659976571", from: "群友甲", text: "/draw 一只猫", kind: "in", userId: "1001", msgId: "1" },
  { at: 1766040001000, chat: "qq:group:659976571", from: "群友甲", text: "今天发布会看了吗", kind: "in", userId: "1001", msgId: "2" },
  { at: 1766040005000, chat: "qq:group:659976571", from: "大肥鱼", text: "看了看了", kind: "in", userId: "2002", msgId: "3" },
  { at: 1766040020000, chat: "qq:group:659976571", from: "群友乙", text: "看了，价格太离谱", kind: "in", userId: "1003", msgId: "4" },
  { at: 1766040022000, chat: "qq:group:659976571", from: "fish", text: "卧槽这价格也太离谱了吧", kind: "out" },
  { at: 1766040300000, chat: "qq:group:659976571", from: "群友丙", text: "晚上有人打游戏吗", kind: "in", userId: "1004", msgId: "5" },
  { at: 1766040301000, chat: "qq:group:659976571", from: "群友甲", text: "来来来", kind: "in", userId: "1001", msgId: "6" },
  { at: 1766040900000, chat: "qq:group:659976571", from: "群友乙", text: "晚安了各位", kind: "in", userId: "1003", msgId: "7" },
  { at: 1766040900500, chat: "qq:group:888", from: "别的群", text: "别的群的消息", kind: "in", userId: "9", msgId: "8" },
];

test("style-replay：buildReplayBeatsFromChatlog 过滤 / 命令、非入站、已知 bot、异群，按 gap 聚合成拍并封顶", () => {
  const beats = buildReplayBeatsFromChatlog(FIXTURE_LINES, { chatKey: "qq:group:659976571", excludeFrom: excludeRegexOf("大肥鱼|怀特|阿蓝|能工智人"), gapMs: 120_000 });
  assert.equal(beats.length, 3);
  assert.deepEqual(beats.map((b) => b.messages.map((m) => m.messageId)), [["2", "4"], ["5", "6"], ["7"]]);
  assert.equal(beats[0]!.index, 1);
  assert.equal(beats[0]!.at, 1766040001000);
  assert.equal(beats[0]!.messages[0]!.nickname, "群友甲");
  assert.equal(beats[0]!.messages[0]!.userId, "1001");
  // 封顶取最新
  assert.deepEqual(buildReplayBeatsFromChatlog(FIXTURE_LINES, { gapMs: 120_000, maxBeats: 2 }).map((b) => b.index), [3, 4], "封顶取最新（换群即新拍后共 4 拍）");
  // 不排除 bot / 不按群过滤
  const all = buildReplayBeatsFromChatlog(FIXTURE_LINES, { gapMs: 120_000 });
  assert.equal(all.length, 4, "别的群独立成拍");
  assert.equal(all[0]!.messages.length, 3, "大肥鱼 未被排除时进拍");
  // gap 极小 → 每条一拍
  assert.equal(buildReplayBeatsFromChatlog(FIXTURE_LINES, { gapMs: 1 }).length, 7);
  // 空输入
  assert.deepEqual(buildReplayBeatsFromChatlog([], { gapMs: 1000 }), []);
});

test("style-replay：parseChatlogLine / excludeRegexOf / groupOfFileName / chatKeyOfGroup / parseReplayArgs", () => {
  assert.deepEqual(parseChatlogLine(JSON.stringify({ at: 1, chat: "c", from: "f", text: "t", kind: "in", msgId: 42 })), { at: 1, chat: "c", from: "f", text: "t", kind: "in", msgId: "42" });
  assert.equal(parseChatlogLine("{bad"), undefined);
  assert.equal(parseChatlogLine(JSON.stringify({ at: 1, chat: "c", text: "t", kind: "weird" })), undefined);
  assert.equal(parseChatlogLine(JSON.stringify({ at: "1", chat: "c", text: "t", kind: "in" })), undefined);
  // 原话簿 v2 的 role / title 透传为 senderRole / senderTitle（F-6436e42e1ae7）：回放裁判与主鱼才能看到 [群主] / [头衔:…]
  assert.deepEqual(
    parseChatlogLine(JSON.stringify({ at: 1, chat: "c", from: "f", text: "t", kind: "in", role: "admin", title: "谷孝子" })),
    { at: 1, chat: "c", from: "f", text: "t", kind: "in", senderRole: "admin", senderTitle: "谷孝子" },
  );
  assert.deepEqual(
    parseChatlogLine(JSON.stringify({ at: 1, chat: "c", text: "t", kind: "in", role: "robot", title: 42, nickname: "" })),
    { at: 1, chat: "c", from: "", text: "t", kind: "in", nickname: "" },
    "非法 role / 非 string title 忽略",
  );
  const replay = buildReplayBeatsFromChatlog(
    [{ at: 1, chat: "c", from: "f", text: "t", kind: "in", senderRole: "owner", senderTitle: "谷孝子" }],
    { gapMs: 1000 },
  );
  assert.deepEqual(replay[0]!.messages[0], { messageId: "1-f-0", userId: "f", nickname: "f", text: "t", at: 1, senderRole: "owner", senderTitle: "谷孝子" }, "回放消息透传身份与头衔");
  // eventAt 真实发送墙钟透传（支持毫秒与 10 位秒级时间戳，重排合成 at 时保留真实时刻）
  assert.equal(
    parseChatlogLine(JSON.stringify({ at: 1797900000000, eventAt: 1797869433000, chat: "c", from: "f", text: "我想夜宵", kind: "in" }))?.eventAt,
    1797869433000,
  );
  assert.equal(
    parseChatlogLine(JSON.stringify({ at: 1797900000000, eventAt: 1797869433, chat: "c", from: "f", text: "我想夜宵", kind: "in" }))?.eventAt,
    1797869433000,
    "10 位秒级 eventAt 归一为毫秒",
  );
  assert.equal(
    parseChatlogLine(JSON.stringify({ at: 1, eventAt: "bad", chat: "c", from: "f", text: "t", kind: "in" }))?.eventAt,
    undefined,
  );
  const replayWithEventAt = buildReplayBeatsFromChatlog(
    [{ at: 1797900000000, eventAt: 1797869433000, chat: "c", from: "f", text: "我想夜宵", kind: "in" }],
    { gapMs: 1000 },
  );
  assert.equal(replayWithEventAt[0]!.at, 1797900000000, "beat.at 保持单调合成时间供裁判滑窗");
  assert.equal(replayWithEventAt[0]!.messages[0]!.eventAt, 1797869433000, "消息保留真实发送墙钟 eventAt");
  assert.equal(excludeRegexOf("大肥鱼|怀特")!.test("大肥鱼"), true);
  assert.equal(excludeRegexOf("大肥鱼, 阿蓝，能工智人")!.test("能工智人"), true);
  assert.equal(excludeRegexOf("大肥鱼, 阿蓝，能工智人")!.test("群友甲"), false);
  assert.equal(excludeRegexOf("((("), undefined, "非法片段全部忽略");
  assert.equal(excludeRegexOf(""), undefined);
  assert.equal(groupOfFileName("/x/2026-12-18/qq_group_659976571.jsonl"), "659976571");
  assert.equal(groupOfFileName("/x/659976571.jsonl"), "659976571");
  assert.equal(groupOfFileName("/x/abc.jsonl"), undefined);
  assert.equal(chatKeyOfGroup("659976571"), "qq:group:659976571");
  assert.equal(chatKeyOfGroup("qq:group:659976571#grok"), "qq:group:659976571");
  assert.equal(chatKeyOfGroup("qq:group:42"), "qq:group:42");
  // 参数
  assert.throws(() => parseReplayArgs([]), /缺少 --input/);
  assert.throws(() => parseReplayArgs(["--input", "/a"]), /缺少 --persona/);
  const args = parseReplayArgs(["--input", "/a", "--persona", "鲸鱼娘"]);
  assert.deepEqual(args, { input: "/a", persona: "鲸鱼娘", beats: 15, group: "659976571", gapSeconds: 120, excludeFrom: "大肥鱼|怀特|阿蓝|能工智人", dryRun: false });
  const full = parseReplayArgs(["--input=/a", "--persona=grok", "--beats", "3", "--group", "42", "--gap-seconds", "30", "--exclude-from", "x|y", "--dry-run", "--out", "/r.md"]);
  assert.deepEqual(full, { input: "/a", persona: "grok", beats: 3, group: "42", gapSeconds: 30, excludeFrom: "x|y", dryRun: true, out: "/r.md" });
  assert.throws(() => parseReplayArgs(["--input", "/a", "--persona", "g", "--beats", "0"]), /--beats 必须是 1\.\.500/);
  assert.throws(() => parseReplayArgs(["--input", "/a", "--persona", "g", "--gap-seconds", "0"]), /--gap-seconds 必须是 1\.\.86400/);
  assert.throws(() => parseReplayArgs(["--input", "/a", "--persona", "g", "--bogus"]), /不认识的参数：--bogus/);
});

test("style-replay：--dry-run 冒烟（不调模型）：目录 / 单文件 / 未登记人格 / 无可回放拍", () => {
  const dir = mkdtempSync(join(tmpdir(), "yg-style-replay-"));
  try {
    const dayDir = join(dir, "2026-12-18");
    mkdirSync(dayDir, { recursive: true });
    const file = join(dayDir, "qq_group_659976571.jsonl");
    writeFileSync(file, FIXTURE_LINES.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const run = (args: string[]) => spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "style-replay.ts"), ...args], { encoding: "utf8", cwd: REPO_ROOT });
    const r1 = run(["--input", dir, "--persona", "鲸鱼娘", "--dry-run"]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /过滤后提取 3 拍/);
    assert.match(r1.stdout, /量化目标：P50 15 字 \/ >28 字 15% \/ react 30% · ask 20% · chime 25% · riff 20% · answer 5% \/ 招牌词 30%（哼、本鱼）/);
    assert.match(r1.stdout, /--dry-run：首拍样本[\s\S]*群友甲：今天发布会看了吗[\s\S]*--dry-run：末拍样本[\s\S]*群友乙：晚安了各位/);
    assert.match(r1.stdout, /--dry-run：将回放 3 拍（不调模型）/);
    const r2 = run(["--input", file, "--persona", "grok", "--beats", "2", "--dry-run"]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /过滤后提取 2 拍/);
    assert.match(r2.stdout, /招牌词 28%（卧槽、妈的、草、老娘）/);
    const r3 = run(["--input", file, "--persona", "不存在的人格", "--dry-run"]);
    assert.equal(r3.status, 2);
    assert.match(r3.stderr, /未登记/);
    const r4 = run(["--input", file, "--persona", "grok", "--group", "777", "--dry-run"]);
    assert.equal(r4.status, 2);
    assert.match(r4.stderr, /没有任何可回放的群友消息拍/);
    const help = run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /npm run style:replay/);
    const missing = run([]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /缺少 --input/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 7. 接线守卫 ─────────────────────────

test("接线守卫：runtime.ts 注入 personaStyleProfileOf；rounds.ts 把 allowSignatureTokens 传给 detectStyleHint；package.json 登记 style:eval / style:replay", () => {
  const runtimeSrc = readFileSync(join(REPO_ROOT, "src", "app", "runtime.ts"), "utf8");
  assert.ok(runtimeSrc.includes("personaStyleProfileOf:"), "runtime.ts 必须给策略中间件注入人格量化资产");
  assert.ok(runtimeSrc.includes("personaStyleProfileOf(state.getFish().prompts"), "量化资产只从 prompts + 会话快照生效名取");
  const roundsSrc = readFileSync(join(REPO_ROOT, "src", "app", "rounds.ts"), "utf8");
  assert.equal((roundsSrc.match(/allowSignatureTokens: signatureAllowlistOf\(/g) ?? []).length, 2, "flushBurst 与 submitShardRound 两处都传白名单");
  assert.ok(roundsSrc.includes("engagePolicy?.allowedSignatureTokens?.(chatKey, profile)"), "白名单经中间件按当前滑窗裁定");
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["style:eval"], "node scripts/style-eval.ts");
  assert.equal(pkg.scripts["style:replay"], "node scripts/style-replay.ts");
  // 主鱼文案只有 messages.md 一处来源（字面量 key，供死文案守卫识别）
  const drift = readFileSync(join(REPO_ROOT, "src", "engage-policy", "style-drift.ts"), "utf8");
  assert.ok(drift.includes('messages["engage_policy_drift_length"]'));
  assert.ok(drift.includes('messages["engage_policy_drift_signature"]'));
  assert.ok(drift.includes('messages["engage_policy_drift_short"]'));
  assert.ok(drift.includes('messages["engage_policy_drift_multi_low"]'));
  assert.ok(drift.includes('messages["engage_policy_drift_multi_high"]'));
  // src/ 零硬编码人格名（engage 差异全部由各人格 frontmatter 驱动）
  for (const file of ["src/engage-policy/style-drift.ts", "src/engage-policy/index.ts", "src/egress/style-hint.ts", "src/prompt/engage-profile.ts", "src/app/rounds.ts"]) {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const name of ["鲸鱼娘", "爱莉希雅", "grok", "凯尔希", "长征机", "qwen", "claude", "gemini"]) {
      // 排除注释与字符串字面量里的示例说明：只断言代码路径里没有把人格名当分支条件
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      assert.equal(new RegExp(`["'\`]${name}["'\`]\\s*(?::|===|!==|\\|\\||&&)`).test(code), false, `${file} 不得以人格名「${name}」作分支`);
    }
  }
  // messages.md 五条 drift 模板紧跟在 engage_policy_move_answer 之后
  const messagesSrc = readFileSync(join(PROMPTS, "messages.md"), "utf8");
  const moveAnswer = messagesSrc.indexOf("engage_policy_move_answer:");
  const driftLength = messagesSrc.indexOf("engage_policy_drift_length:");
  const driftSig = messagesSrc.indexOf("engage_policy_drift_signature:");
  const driftShort = messagesSrc.indexOf("engage_policy_drift_short:");
  const driftMultiLow = messagesSrc.indexOf("engage_policy_drift_multi_low:");
  const driftMultiHigh = messagesSrc.indexOf("engage_policy_drift_multi_high:");
  assert.ok(
    moveAnswer > 0 && driftLength > moveAnswer && driftSig > driftLength
      && driftShort > driftSig && driftMultiLow > driftShort && driftMultiHigh > driftMultiLow,
    "全部 5 条 drift 模板紧跟在 move_answer 之后",
  );
  assert.doesNotMatch(messages["engage_policy_drift_length"] ?? "", /[0-9%]|\{\{targetP50\}\}/);
  assert.doesNotMatch(messages["engage_policy_drift_short"] ?? "", /[0-9%]/);
  assert.match(messages["engage_policy_drift_signature"] ?? "", /\{\{tokens\}\}/);
  assert.ok(roundsSrc.includes("styleEnvelope"), "rounds.ts 必须透传 styleEnvelope");
});

test("Task 3：零数字文案铁律、computeAllowedPlannerMoves 动态裁剪、runEngagePlanner 不污染 bundle 且拒省 move、scheduleBeatStylePlan 与例句轮换", async () => {
  // 1. 零数字断言（显式排除合法含 200 字的 watched_voice / master_voice）
  for (const [key, val] of Object.entries(messages)) {
    if (key === "engage_policy_watched_voice" || key === "engage_policy_master_voice") continue;
    if (
      key.startsWith("engage_policy_move_") ||
      key.startsWith("engage_policy_slot_") ||
      key === "engage_policy_examples_line" ||
      key.startsWith("engage_policy_drift_") ||
      key.startsWith("style_gate_")
    ) {
      assert.doesNotMatch(val, /[0-9%]|\{\{targetP50\}\}/, `${key} 不得含阿拉伯数字、% 或 {{targetP50}}`);
    }
  }

  // 2. computeAllowedPlannerMoves
  const noRiff: PersonaStyleProfile = {
    ...PROFILE,
    moves: { react: 0.4, ask: 0.25, chime: 0.3, riff: 0, answer: 0.05 },
  };
  assert.equal(computeAllowedPlannerMoves([], undefined, noRiff).includes("riff"), false);

  const allZeroRegular: PersonaStyleProfile = {
    ...PROFILE,
    moves: { react: 0, ask: 0, chime: 0, riff: 0, answer: 1 },
  };
  assert.deepEqual(computeAllowedPlannerMoves([], undefined, allZeroRegular), ["answer"]);

  // 上一拍刚用 riff 且 actual >= target → 拔除 riff
  assert.equal(
    computeAllowedPlannerMoves(shortMoves(["riff", "react"]), ["riff"], PROFILE).includes("riff"),
    false,
  );
  // 滑窗 riff 达 normTarget + 0.05（如 2/5 = 40% >= 20%/95% + 5%）→ 拔除 riff
  assert.equal(
    computeAllowedPlannerMoves(shortMoves(["riff", "riff", "react", "ask", "chime"]), ["chime"], PROFILE).includes("riff"),
    false,
  );
  // 归一化分母校验：4 常规动作均匀各 1 次（各 25%）匹配 0.2:0.2:0.2:0.2（answer=0.2）时不误判全员超标，仅拔刚用过的 riff
  const uniformRegular = shortMoves(["react", "ask", "chime", "riff"]);
  const tightMoves: PersonaStyleProfile = {
    ...PROFILE,
    moves: { react: 0.2, ask: 0.2, chime: 0.2, riff: 0.2, answer: 0.2 },
  };
  assert.deepEqual(
    computeAllowedPlannerMoves(uniformRegular, ["riff"], tightMoves),
    ["react", "ask", "chime", "answer"],
  );
  // 极端 3 个常规动作全超标（各 2/6 = 33.3% >= 25%+5%，仅 react=0% 未超）：至少补齐至 min(2, configured) 个常规动作 + answer，防裁判被迫选 answer
  const skewedThree = shortMoves(["ask", "ask", "chime", "chime", "riff", "riff"]);
  const fallbackMoves = computeAllowedPlannerMoves(skewedThree, ["chime"], tightMoves);
  assert.ok(fallbackMoves.includes("answer"));
  assert.ok(fallbackMoves.includes("react"));
  assert.equal(fallbackMoves.length, 3);

  // 多气泡加权对齐 style-eval：单轮拆 3 条 chime 气泡时按气泡数计入配额（3/5 = 60% >= normTarget + 5%），及时拔除 chime 防单动作借 burst 刷屏飙红
  const multiBubbleSamples: StyleSample[] = [
    { at: NOW, chars: 10, move: "ask", text: "问一句" },
    { at: NOW + 1, chars: 8, move: "riff", text: "吐槽一句" },
    { at: NOW + 2, chars: 12, move: "chime", text: "第一条", messageChars: [12, 10, 14] },
  ];
  assert.equal(
    computeAllowedPlannerMoves(multiBubbleSamples, ["riff"], PROFILE).includes("chime"),
    false,
    "多气泡 chime 已占 3/5 气泡配额，应按气泡权重拔除",
  );
  // answer 配额锁：recentMoves 中 answer 已达 answer_ratio + 5% 或刚连用 answer 超配额时拔除 answer，破除常规样本冻结导致的连续 answer 死锁
  assert.equal(
    computeAllowedPlannerMoves(uniformRegular, ["react", "ask", "chime", "answer"], PROFILE).includes("answer"),
    false,
    "answer_ratio=5% 时近 4 拍已用 1 次 answer（25%）应拔除 answer 防连拍死锁",
  );
  const kaltsitLike: PersonaStyleProfile = {
    ...PROFILE,
    moves: { react: 0.15, ask: 0.1, chime: 0.35, riff: 0.05, answer: 0.35 },
  };
  assert.equal(
    computeAllowedPlannerMoves(uniformRegular, ["react", "ask", "chime", "riff", "answer"], kaltsitLike).includes("answer"),
    true,
    "高 answer_ratio（35%）人格近 5 拍仅 1 次 answer（20%）时保留 answer",
  );
  // RECENT_MOVES_KEEP = 10（步进 0.10）：answer_ratio=10% 人格用过 1 次 answer 后
  const answer10: PersonaStyleProfile = { ...PROFILE, moves: { react: 0.25, ask: 0.2, chime: 0.3, riff: 0.15, answer: 0.1 } };
  const windowOf = (last: EngageReplyMove): EngageReplyMove[] => [
    ...Array.from({ length: 9 }, () => "react" as const),
    last,
  ];
  assert.equal(
    computeAllowedPlannerMoves(uniformRegular, windowOf("answer"), answer10).includes("answer"),
    false,
    "刚选完 answer 的紧邻下一拍（1/10 = 0.10 >= 0.10）照常防连拍死锁拔除 answer",
  );
  assert.equal(
    computeAllowedPlannerMoves(
      uniformRegular,
      ["react", "react", "react", "react", "react", "react", "react", "react", "answer", "react"],
      answer10,
    ).includes("answer"),
    true,
    "隔了一拍非 answer 后（1/10 = 0.10 < 0.15）可重新响应群友追问，不再被连续裁掉",
  );
  assert.equal(
    computeAllowedPlannerMoves(
      uniformRegular,
      ["react", "react", "react", "react", "react", "react", "react", "react", "answer", "answer"],
      answer10,
    ).includes("answer"),
    false,
    "10 拍内 2 次 answer（0.20 >= 0.15）继续裁剪",
  );

  // 3. runEngagePlanner 克隆 enum 不污染原 bundle；拒绝省略 move / 被裁剪 move / 非法 move
  const beforeEnum = [...((loadEngagePlannerBundle().tool.parameters.properties as { move: { enum: string[] } }).move.enum)];
  const fake = makeFakeModels([
    toolCall("c1", ENGAGE_PLANNER_TOOL_NAME, { action: "reply", reason: "r" }), // 省略 move
    toolCall("c2", ENGAGE_PLANNER_TOOL_NAME, { action: "reply", reason: "r", move: "ask" }),
  ]);
  const res1 = await runEngagePlanner({
    persona: "测试",
    modelChain: [REF],
    models: fake.models,
    items: [msg(1)],
    recent: [],
    snapshot: createSocialStateTracker().snapshot(CHAT, NOW),
    botSpeaks: [],
    allowedMoves: ["ask", "chime", "answer"],
  });
  assert.equal(res1.ok, true);
  if (res1.ok) assert.equal(res1.decision.move, "ask");
  assert.deepEqual(
    (fake.calls[0]!.context.tools?.[0]?.parameters as { properties: { move: { enum: string[] } } }).properties.move.enum,
    ["ask", "chime", "answer"],
  );
  assert.deepEqual(
    (loadEngagePlannerBundle().tool.parameters.properties as { move: { enum: string[] } }).move.enum,
    beforeEnum,
    "不得原地污染 loadEngagePlannerBundle 缓存对象",
  );
  assert.equal(validateEngageDecision({ action: "reply", reason: "r" }, new Set(), ["ask", "chime", "answer"]).ok, false);
  assert.equal(validateEngageDecision({ action: "reply", reason: "r", move: "riff" }, new Set(), ["ask", "chime", "answer"]).ok, false);
  assert.equal(validateEngageDecision({ action: "reply", reason: "r", move: "foo" }, new Set(), ["ask", "chime", "answer"]).ok, false);

  // 4. scheduleBeatStylePlan 欠账脉冲 + answer 防照抄极简包络 + 例句轮换
  const matrix = parsePersonaExamples(
    [
      "## micro · react",
      "- 一号短",
      "- 二号短",
      "- 三号短",
      "## burst · ask",
      "- 先等下 → 这是哪来的",
      "## warm · answer",
      "- 这是一条足够长的温柔正经回答原声样本，专门用来验证 answer 拍依然受防照抄保护。",
    ].join("\n"),
    "test-examples.md",
  );
  const fullProfile: PersonaStyleProfile = {
    ...PROFILE,
    shortRatio: 0.3,
    multiMsgRatio: 0.45,
    rhetoricRatio: 0.15,
  };
  // 冷启动最小样本门槛（审查 F-490b9ea34c01）：0–2 个样本不判欠账，非 answer 平滑落 single（绝不误落 burst）
  const coldStartPlan = scheduleBeatStylePlan({
    samples: [],
    roundSpokeCounts: [],
    profile: fullProfile,
    move: "chime",
    matrix,
    messages,
  });
  assert.equal(coldStartPlan.tier, "single", "零样本冷启动非 answer 必须落 single，不得因 ratioOf(x, 0) = 0 误落 burst");
  assert.equal(
    scheduleBeatStylePlan({ samples: [sample("好呀")], roundSpokeCounts: [1], profile: fullProfile, move: "chime", matrix, messages }).tier,
    "single",
    "1 个样本同样不判欠账",
  );
  assert.equal(
    scheduleBeatStylePlan({ samples: [sample("好呀"), sample("嗯呢")], roundSpokeCounts: [1, 1], profile: fullProfile, move: "chime", matrix, messages }).tier,
    "single",
    "2 个样本同样不判欠账",
  );
  // 欠账夹具补足 ≥3 个基准样本（STYLE_DRIFT_MIN_SAMPLES）：3 条长句 → shortRatio 欠账 → micro
  const longSamples = [sample(longText), sample(`${longText}乙`), sample(`${longText}丙`)];
  const microPlan = scheduleBeatStylePlan({
    samples: longSamples,
    roundSpokeCounts: [2, 2, 2],
    profile: fullProfile,
    move: "react",
    matrix,
    messages,
  });
  assert.equal(microPlan.tier, "micro");
  assert.equal(microPlan.envelope?.maxSegments, 1);
  assert.equal(microPlan.envelope?.maxChars, 10);
  assert.equal(microPlan.envelope?.forbidBubbles?.length, 2);

  // 补够短句样本后退回 single
  const singlePlan = scheduleBeatStylePlan({
    samples: [sample("好呀"), sample("嗯呢"), sample("倒也是")],
    roundSpokeCounts: [2, 2],
    profile: fullProfile,
    move: "react",
    matrix,
    messages,
  });
  assert.equal(singlePlan.tier, "single");

  // multiMsgHigh 超标且在 single 档时输出反向收单条提示（抑制上下文连发惯性）
  const multiHighPlan = scheduleBeatStylePlan({
    samples: [sample("好呀"), sample("嗯呢"), sample("倒也是")],
    roundSpokeCounts: [2, 2, 2, 2, 2],
    profile: fullProfile,
    move: "chime",
    matrix,
    messages,
  });
  assert.equal(multiHighPlan.tier, "single");
  assert.ok(multiHighPlan.guidanceLines.includes(messages["engage_policy_drift_multi_high"]!));

  // tinyRatio 欠账脉冲：已有 7–9 字短句（shortRatio 已达标）但缺 ≤5 字极短词时，精准选出 tiny（maxChars: 5）
  const tinyProfile: PersonaStyleProfile = { ...fullProfile, tinyRatio: 0.08 };
  const tinyMatrix = parsePersonaExamples(
    ["## tiny · react", "- ？", "- 散了散了", "## micro · react", "- 倒也是这个道理"].join("\n"),
    "test-tiny.md",
  );
  const tinyPlan = scheduleBeatStylePlan({
    samples: [sample("哪头吃的更多呀"), sample("想聊天直说就行嘛"), sample("这话听着在理呀")],
    roundSpokeCounts: [2, 1],
    profile: tinyProfile,
    move: "react",
    matrix: tinyMatrix,
    messages,
  });
  assert.equal(tinyPlan.tier, "tiny");
  assert.equal(tinyPlan.envelope?.maxChars, 5);
  assert.equal(tinyPlan.envelope?.maxSegments, 1);

  // lightOfTinyRatio：带硬下限的非对称红绿灯（0% 必红灯，达标绿灯，过高红灯防水友化）
  assert.equal(lightOfTinyRatio(0, 0.07).light, "red");
  assert.equal(lightOfTinyRatio(0.02, 0.07).light, "red");
  assert.equal(lightOfTinyRatio(0.05, 0.07).light, "yellow");
  assert.equal(lightOfTinyRatio(0.07, 0.07).light, "green");
  assert.equal(lightOfTinyRatio(0.15, 0.07).light, "green");
  assert.equal(lightOfTinyRatio(0.22, 0.07).light, "yellow");
  assert.equal(lightOfTinyRatio(0.32, 0.07).light, "red");

  // multiMsgRatio 欠账高于 short 时选出 burst
  const burstPlan = scheduleBeatStylePlan({
    samples: [sample("好呀"), sample("嗯呢"), sample("倒也是")],
    roundSpokeCounts: [1, 1, 1],
    profile: fullProfile,
    move: "ask",
    matrix,
    messages,
  });
  assert.equal(burstPlan.tier, "burst");
  assert.equal(burstPlan.envelope?.splitBurstMinChars, Math.max(12, Math.round(fullProfile.lengthP50 * 0.75)));

  // rhetoric 超预算 → blockRhetoric: true；未超 → false/undefined
  const rhetPlan = scheduleBeatStylePlan({
    samples: [{ at: NOW, chars: 12, move: "chime", text: "这职业焦虑倒挺实在", rhetoric: true }],
    roundSpokeCounts: [1],
    profile: fullProfile,
    move: "chime",
    matrix,
    messages,
  });
  assert.equal(rhetPlan.envelope?.blockRhetoric, true);

  // metaphorRatio: 0 首拍起常驻开启 blockMetaphor（含 warm 拍），并在非 tiny 拍常驻注入精简去比喻尾注（tiny 拍限 5 字不重复注入）
  const noMetaphorProfile: PersonaStyleProfile = { ...fullProfile, metaphorRatio: 0, tinyRatio: 0.2 };
  const warmNoMetaPlan = scheduleBeatStylePlan({
    samples: [],
    roundSpokeCounts: [],
    profile: noMetaphorProfile,
    move: "answer",
    matrix,
    messages,
  });
  assert.equal(warmNoMetaPlan.tier, "warm");
  assert.equal(warmNoMetaPlan.envelope?.blockMetaphor, true);
  assert.equal(
    warmNoMetaPlan.guidanceLines.includes(messages["engage_policy_slot_metaphor_plain"]!),
    true,
    "非 tiny 拍常驻注入精简直呼原名提醒，从源头压住换壳借喻构思",
  );
  const tinyNoMetaPlan = scheduleBeatStylePlan({
    samples: [sample("哪头吃的更多呀"), sample("想聊天直说就行嘛"), sample("这话听着在理呀")],
    roundSpokeCounts: [2],
    profile: noMetaphorProfile,
    move: "react",
    messages,
  });
  assert.equal(tinyNoMetaPlan.tier, "tiny");
  assert.equal(tinyNoMetaPlan.envelope?.blockMetaphor, true);
  assert.equal(
    tinyNoMetaPlan.guidanceLines.includes(messages["engage_policy_slot_metaphor_plain"]!),
    false,
    "tiny 拍极短词无须塞去比喻行",
  );

  // answer 拍有 warm · answer 例句时仍产出仅含 { tier: "warm", forbidBubbles } 的极简包络
  const warmPlan = scheduleBeatStylePlan({
    samples: [{ at: NOW, chars: 12, move: "chime", text: "这职业焦虑倒挺实在", rhetoric: true }],
    roundSpokeCounts: [1],
    profile: fullProfile,
    move: "answer",
    matrix,
    messages,
  });
  assert.equal(warmPlan.tier, "warm");
  assert.deepEqual(warmPlan.envelope, {
    tier: "warm",
    forbidBubbles: ["这是一条足够长的温柔正经回答原声样本，专门用来验证 answer 拍依然受防照抄保护。"],
  });
  // answer 无例句时 envelope 为 undefined
  const warmNoMatrix = scheduleBeatStylePlan({
    samples: [],
    profile: fullProfile,
    move: "answer",
    messages,
  });
  assert.equal(warmNoMatrix.envelope, undefined);
});

test("validateEngageDecision 仍然只认五种 move（与量化资产的五个 move ratio 一一对应）", () => {
  for (const move of ["react", "ask", "chime", "riff", "answer"] as const) {
    assert.equal(validateEngageDecision({ action: "reply", reason: "r", move }, new Set()).ok, true);
  }
  assert.equal(validateEngageDecision({ action: "reply", reason: "r", move: "shout" }, new Set()).ok, false);
  assert.deepEqual(Object.keys(PROFILE.moves).sort(), ["answer", "ask", "chime", "react", "riff"]);
});

test("evaluateStyleGroup 与 renderStyleEvalReport：配置正交可选 2 键时输出极短句/参差度(纯观测)/多条率指标，未配置时保持既有输出", () => {
  const GEMINI_PROFILE: PersonaStyleProfile = {
    lengthP50: 22,
    longRatio: 0.3,
    moves: { react: 0.25, ask: 0.2, chime: 0.3, riff: 0.15, answer: 0.1 },
    signatureRatio: 0.3,
    signatureTokens: ["～", "喵"],
    shortRatio: 0.3,
    multiMsgRatio: 0.45,
  };
  const lens = [3, 5, 8, 14, 18, 22, 26, 31, 40, 48];
  const samples: StyleEvalSample[] = lens.map((len, i) => ({
    at: NOW + i,
    chars: len,
    singleParagraph: true,
    zeroPunct: true,
    move: "chime",
    text: "字".repeat(len),
  }));
  const g = evaluateStyleGroup(samples, GEMINI_PROFILE, CHAT, "gemini", { roundSpokeCounts: [1, 2, 1, 2, 1] });
  assert.deepEqual(g.shortRatio, { actual: 0.3, target: 0.3 });
  assert.equal(typeof g.lengthIqrRatio, "number");
  assert.ok(Math.abs(g.lengthIqrRatio! - 1.0125) < 1e-6);
  assert.deepEqual(g.multiMsgRatio, { actual: 0.4, target: 0.45, burstMean: 1.4 });

  const rendered = renderStyleEvalReport({
    window: { fromDay: "2026-12-21", toDay: "2026-12-21", days: 1 },
    chatlogDir: "(test)",
    plannerLogDir: "(test)",
    warnings: [],
    groups: [g],
  });
  assert.match(rendered, /极短句/);
  assert.match(rendered, /参差度/);
  assert.match(rendered, /多条率/);

  // 未配置可选 3 键的普通人格：字段为 undefined 且输出不含这些标签
  const plain = evaluateStyleGroup(samples, PROFILE, CHAT, "鲸鱼娘", { roundSpokeCounts: [1, 2, 1, 2, 1] });
  assert.equal(plain.shortRatio, undefined);
  assert.equal(plain.lengthIqrRatio, undefined);
  assert.equal(plain.multiMsgRatio, undefined);
  const plainText = renderStyleEvalReport({
    window: { fromDay: "2026-12-21", toDay: "2026-12-21", days: 1 },
    chatlogDir: "(test)",
    plannerLogDir: "(test)",
    warnings: [],
    groups: [plain],
  });
  assert.doesNotMatch(plainText, /极短句|参差度|多条率/);
});

test("style-replay：createReplayRoundCollector 按 emit 调用计数（含纯非文字消息），buildReplayStyleSample 按轮合并并过滤占位符", () => {
  const collector = createReplayRoundCollector();
  collector.onEmit({ items: ["啊？"] });
  collector.onEmit({ items: [] }); // say_meme / say_media / say_voice
  collector.onEmit({ items: ["真的假的"] });
  const round = collector.drain();
  assert.equal(round.spokeCount, 3, "空 items 的 emit 调用同样计 1 次开口");
  assert.deepEqual(round.spokenTexts, ["啊？", "真的假的"]);
  assert.equal(collector.drain().spokeCount, 0, "drain 后复位");

  // 合并多条文本并过滤占位符
  assert.deepEqual(
    buildReplayStyleSample(NOW, ["啊？", "[图片]", "[表情包:无语]", "真的假的你别骗我"], "chime"),
    { at: NOW, chars: 2, move: "chime", text: "啊？", messageChars: [2, 8], messageTexts: ["啊？", "真的假的你别骗我"] },
  );
  // 单条有效文字不挂 messageChars / messageTexts
  const single = buildReplayStyleSample(NOW, ["笑死我了", "[图片]"], "react")!;
  assert.equal(single.chars, 4);
  assert.equal(Object.hasOwn(single, "messageChars"), false);
  assert.equal(Object.hasOwn(single, "messageTexts"), false);
  // 多气泡招牌词落在第 2 条气泡时，computeStyleDrift 仍按全量气泡精确触发 signatureOver（与 style-eval 同口径）
  const multiSigSamples = [1, 2, 3, 4].map((i) =>
    buildReplayStyleSample(NOW + i, ["第一句无尾缀", `第二句带本鱼${i}`], "chime")!,
  );
  assert.equal(computeStyleDrift(multiSigSamples, PROFILE).signatureOver, true, "招牌词挂在第 2 气泡时也必须计入 signatureOver");
  // 纯非文字占位符返回 undefined
  assert.equal(buildReplayStyleSample(NOW, ["[图片]", "[表情包:无语]"], "react"), undefined);

  // F-99b43ec4454a + F-0af72bab0c1d：onSayCall 捕获 say_voice 台词与占位符，且已记账时不与 onEmit 重复计数
  collector.onSayCall(undefined); // resolveSayContext 入口钩子（被拒也可能触发），不计 spokeCount
  collector.onSayCall("哈哈"); // say_voice 真实入队台词
  collector.onSayCall("[图片]"); // say_media
  collector.onSayCall("[表情包:无语]"); // say_meme
  collector.onEmit({ items: ["不应重复计数的兜底文本"] });
  const viaSayCall = collector.drain();
  assert.equal(viaSayCall.spokeCount, 3);
  assert.deepEqual(viaSayCall.spokenTexts, ["哈哈", "[图片]", "[表情包:无语]"]);
  const voiceSample = buildReplayStyleSample(NOW, viaSayCall.spokenTexts, "chime")!;
  assert.equal(voiceSample.chars, 2);
  assert.equal(voiceSample.text, "哈哈");
  assert.equal(Object.hasOwn(voiceSample, "messageChars"), false);

  // F-a5e0eaaf4954 + F-7d63eaef9736：renderReplayReport 对纯媒体轮输出「非文字消息 ×2」而非「沉默」
  const emptyGroup = evaluateStyleGroup([], PROFILE, CHAT, "鲸鱼娘");
  const reportText = renderReplayReport({
    persona: "鲸鱼娘",
    chatKey: CHAT,
    profile: PROFILE,
    beats: [{ index: 1, at: NOW, messages: [{ messageId: "m1", userId: "u1", nickname: "甲", text: "看图", at: NOW }] }],
    runs: [
      {
        beat: { index: 1, at: NOW, messages: [{ messageId: "m1", userId: "u1", nickname: "甲", text: "看图", at: NOW }] },
        decision: { action: "allow", mode: "planner", reason: "ok", move: "react" },
        driftActive: false,
        styleHint: undefined,
        spoken: [],
        spokeCount: 2,
        status: "done",
      },
      {
        beat: { index: 2, at: NOW + 1_000, messages: [{ messageId: "m2", userId: "u1", nickname: "甲", text: "没人", at: NOW + 1_000 }] },
        decision: { action: "allow", mode: "planner", reason: "ok", move: "react" },
        driftActive: false,
        styleHint: undefined,
        spoken: [],
        spokeCount: 0,
        status: "done",
      },
    ],
    group: emptyGroup,
    files: 1,
    badLines: 0,
  });
  assert.match(reportText, /主鱼：非文字消息 ×2（done）/);
  assert.match(reportText, /主鱼：沉默（done）/);
});

test("Task 4：evaluateStyleLogs 归因 multiMsgRatio；evaluateStyleGroup 鱼八股四子项、逗号占比与 styleEvalLightSummary 计灯；style-replay 轨迹", () => {
  // 1. evaluateStyleLogs 归因 roundSpokeCounts
  const dir = mkdtempSync(join(tmpdir(), "yg-style-eval-"));
  try {
    const chatlogDir = join(dir, "chatlog");
    const plannerLogDir = join(dir, "planner-log");
    const now = Date.parse("2026-12-20T12:00:00+08:00");
    const day = "2026-12-20";
    mkdirSync(join(chatlogDir, day), { recursive: true });
    mkdirSync(plannerLogDir, { recursive: true });

    const outLines = [
      { at: now + 1000, chat: CHAT, from: "鱼", text: "第一拍两条之一", kind: "out" },
      { at: now + 2000, chat: CHAT, from: "鱼", text: "第二拍一条", kind: "out" },
      { at: now + 3000, chat: CHAT, from: "鱼", text: "第三拍两条之一", kind: "out" },
      { at: now + 4000, chat: CHAT, from: "鱼", text: "第四拍一条", kind: "out" },
    ];
    writeFileSync(join(chatlogDir, day, "qq_group_900001.jsonl"), outLines.map((x) => JSON.stringify(x)).join("\n") + "\n");

    const beats = [
      { beatId: "b1", ts: now + 500, move: "react", spokeCount: 2, firstSpoken: "第一拍两条之一" },
      { beatId: "b2", ts: now + 1500, move: "chime", spokeCount: 1, firstSpoken: "第二拍一条" },
      { beatId: "b3", ts: now + 2500, move: "ask", spokeCount: 2, firstSpoken: "第三拍两条之一" },
      { beatId: "b4", ts: now + 3500, move: "riff", spokeCount: 1, firstSpoken: "第四拍一条" },
    ];
    const records: unknown[] = [];
    for (const b of beats) {
      records.push({
        v: 1,
        kind: "decision",
        beatId: b.beatId,
        ts: b.ts,
        at: "2026-12-20 12:00:00",
        chatKey: CHAT,
        persona: "试作",
        mode: "planner",
        action: "allow",
        reason: "ok",
        move: b.move,
        elapsedMs: 10,
        snapshot: { botSpeaksInWindow: 0, peerMsgsInWindow: 1, botSharePercent: 0, consecutiveQuietBeats: 0, peerMsgsSinceLastBotSpeak: 1 },
        recentCount: 1,
        items: [{ userId: "u1", nickname: "甲", text: "原话" }],
      });
      records.push({
        v: 1,
        kind: "outcome",
        beatId: b.beatId,
        ts: b.ts + 600,
        at: "2026-12-20 12:00:01",
        chatKey: CHAT,
        spokeCount: b.spokeCount,
        firstSpoken: b.firstSpoken,
        status: "done",
      });
    }
    writeFileSync(join(plannerLogDir, `${day}.jsonl`), records.map((x) => JSON.stringify(x)).join("\n") + "\n");

    const promptsWithProfile = {
      ...loadPrompts(PROMPTS),
      personaStyleProfiles: {
        试作: { ...PROFILE, multiMsgRatio: 0.5, shortRatio: 0.25, rhetoricRatio: 0.15 },
      },
    };
    const report = evaluateStyleLogs({
      days: 1,
      now: now + 10_000,
      chatlogDir,
      plannerLogDir,
      persona: "试作",
      prompts: promptsWithProfile,
    });
    assert.equal(report.groups.length, 1);
    assert.deepEqual(report.groups[0]!.multiMsgRatio, { actual: 0.5, target: 0.5, burstMean: 1.5 });
    const rendered = renderStyleEvalReport(report);
    assert.match(rendered, /逗号占比/);
    assert.match(rendered, /评委修辞占比/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. evaluateStyleGroup 鱼八股四子项、单向红绿灯与 styleEvalLightSummary
  const s = (text: string, i: number, peerTexts?: readonly string[]): StyleEvalSample => ({
    at: NOW + i,
    chars: [...text].length,
    singleParagraph: true,
    zeroPunct: false,
    move: "chime",
    text,
    ...(peerTexts ? { peerTexts } : {}),
  });
  const rhetSamples = [
    s("“三季”都出来了，看来这张嘴该收着点", 0, ["他们竟然出三季了"]), // quoted_echo
    s("这胆子比养龟还大", 1), // forced_simile
    s("……倒也是", 2),
    s("好呀", 3),
    s("行", 4),
    s("哈哈", 5),
    s("真的", 6),
    s("嗯呢", 7),
    s("对", 8),
    s("好嘞", 9),
  ];
  const profileWithRhet: PersonaStyleProfile = { ...PROFILE, rhetoricRatio: 0.15, shortRatio: 0.8, multiMsgRatio: 0.5 };
  const gGreen = evaluateStyleGroup(rhetSamples, profileWithRhet, CHAT, "试作", { roundSpokeCounts: [1, 2] });
  assert.equal(gGreen.commaRatio.actual, 0.1);
  assert.equal(gGreen.commaRatio.light, "none");
  assert.equal(gGreen.rhetoric.actual, 0.2);
  assert.equal(gGreen.rhetoric.light, "green"); // 0.20 - 0.15 = 0.05 <= 0.10
  assert.equal(gGreen.rhetoricBreakdown.quoted_echo, 1);
  assert.equal(gGreen.rhetoricBreakdown.forced_simile, 1);
  assert.equal(gGreen.rhetoricBreakdown.demonstrative_judge, 0);
  assert.equal(gGreen.rhetoricBreakdown.prefix_parrot, 0);

  const gGreenLower = evaluateStyleGroup(
    [s("……倒也是", 0), s("好呀", 1), s("嗯呢", 2), s("对", 3), s("行", 4), s("哈哈", 5), s("真的", 6), s("好嘞", 7), s("可以", 8), s("这胆子比养龟还大", 9)],
    profileWithRhet,
    CHAT,
    "试作",
  );
  assert.equal(gGreenLower.rhetoric.actual, 0.1);
  assert.equal(gGreenLower.rhetoric.light, "green"); // 单向不罚更平实

  const gNoTarget = evaluateStyleGroup(rhetSamples, PROFILE, CHAT, "试作");
  assert.equal(gNoTarget.rhetoric.light, "none");

  const gYellow = evaluateStyleGroup(
    [s("这胆子比养龟还大", 0), s("这职业焦虑倒挺实在", 1), s("好呀", 2), s("行", 3), s("嗯", 4), s("对", 5)],
    profileWithRhet,
    CHAT,
    "试作",
  );
  // 2/6 = 0.333, 0.333 - 0.15 = 0.183 ∈ (0.10, 0.20] → yellow
  assert.equal(gYellow.rhetoric.light, "yellow");

  const gRed = evaluateStyleGroup(
    [s("这胆子比养龟还大", 0), s("这职业焦虑倒挺实在", 1), s("这自我安慰属实到位", 2), s("“三季”都出来了", 3), s("行", 4)],
    profileWithRhet,
    CHAT,
    "试作",
  );
  assert.equal(gRed.rhetoric.light, "red");

  const summary = styleEvalLightSummary({
    window: { fromDay: "2026-12-20", toDay: "2026-12-20", days: 1 },
    chatlogDir: "x",
    plannerLogDir: "y",
    warnings: [],
    groups: [gGreen],
  });
  // gGreen 计入：p50 + long + signature + 5 moves + rhetoric + shortRatio + multiMsgRatio = 11 盏灯（未设 metaphorRatio 不计灯）
  assert.equal(summary.green + summary.yellow + summary.red, 11);
  assert.equal(lightOfMetaphorRatio(0.04, 0).light, "green");
  assert.equal(lightOfMetaphorRatio(0.10, 0).light, "yellow");
  assert.equal(lightOfMetaphorRatio(0.19, 0).light, "red");
  assert.equal(lightOfMetaphorRatio(0.19, undefined).light, "none");

  // 3. createReplayRoundCollector 采集软门禁轨迹
  const collector = createReplayRoundCollector();
  collector.onStyleGateRejected({ code: "style_gate_micro", text: "过长的话" });
  const drained = collector.drain();
  assert.equal(drained.gateRejections.length, 1);
  assert.equal(drained.gateRejections[0]!.code, "style_gate_micro");
});

test("审查修复回归：scheduleBeatStylePlan 截断同步、style-eval skip backlog 与指纹时间窗/多气泡归因、style-replay allow 后合入 backlog", () => {
  // 1. F-7b020deb42d3：burst + blockRhetoric 超 3 行截断时，被截掉的第 2 条例句不得进入 forbidBubbles / pickedRawExamples
  const longBurstMatrix = parsePersonaExamples(
    [
      "## burst · chime",
      "- 这是一条足够长用来触发单行长度超限拆行的第一气泡甲 → 这是一条足够长用来触发单行长度超限拆行的第二气泡乙",
      "- 这是另一条足够长用来触发单行长度超限拆行的第三气泡丙 → 这是另一条足够长用来触发单行长度超限拆行的第四气泡丁",
    ].join("\n"),
    "test-burst-truncate.md",
  );
  const burstTruncProfile: PersonaStyleProfile = {
    ...PROFILE,
    multiMsgRatio: 0.8,
    rhetoricRatio: 0,
  };
  const burstTruncPlan = scheduleBeatStylePlan({
    samples: [{ at: NOW, chars: 10, move: "chime", text: "短一点" }, sample("再短一点"), sample("还要再短些")],
    roundSpokeCounts: [1, 1, 1],
    profile: burstTruncProfile,
    move: "chime",
    matrix: longBurstMatrix,
    messages,
  });
  assert.equal(burstTruncPlan.tier, "burst");
  assert.equal(burstTruncPlan.envelope?.blockRhetoric, true);
  assert.equal(burstTruncPlan.guidanceLines.length, 3);
  assert.equal(burstTruncPlan.pickedRawExamples.length, 1);
  assert.deepEqual(burstTruncPlan.envelope?.forbidBubbles, [
    "这是一条足够长用来触发单行长度超限拆行的第一气泡甲",
    "这是一条足够长用来触发单行长度超限拆行的第二气泡乙",
  ]);
  assert.ok(!burstTruncPlan.envelope?.forbidBubbles?.includes("这是另一条足够长用来触发单行长度超限拆行的第三气泡丙"));

  // 2. F-7be8d99c4926：buildBeatAttributions 把此前连续 skip 拍的 items 合并进后续 allow 拍 peerTexts（上限 20 条）并清空 pending
  const baseDec = (beatId: string, ts: number, action: "allow" | "skip", itemTexts: string[], move?: EngageReplyMove) => ({
    v: 1 as const,
    kind: "decision" as const,
    beatId,
    ts,
    at: "2026-12-20 12:00:00",
    chatKey: CHAT,
    persona: "试作",
    mode: "planner" as const,
    action,
    reason: "r",
    ...(move !== undefined ? { move } : {}),
    elapsedMs: 10,
    snapshot: { botSpeaksInWindow: 0, peerMsgsInWindow: 1, botSharePercent: 0, consecutiveQuietBeats: 0, peerMsgsSinceLastBotSpeak: 1 },
    recentCount: itemTexts.length,
    items: itemTexts.map((text, idx) => ({ userId: `u${idx}`, nickname: `甲${idx}`, text })),
  });
  const baseOut = (beatId: string, ts: number, spokeCount: number, firstSpoken: string) => ({
    v: 1 as const,
    kind: "outcome" as const,
    beatId,
    ts,
    at: "2026-12-20 12:00:01",
    chatKey: CHAT,
    spokeCount,
    firstSpoken,
    status: "done" as const,
  });
  const skipTexts = Array.from({ length: 22 }, (_, i) => `跳拍${i}`);
  const backlogBeats = buildBeatAttributions([
    // 故意乱序输入，验证按 chatKey 时间升序处理
    baseDec("allow-2", NOW + 30_000, "allow", ["第二轮本拍"], "react"),
    baseOut("allow-2", NOW + 31_000, 1, "回第二轮"),
    baseDec("allow-1", NOW + 10_000, "allow", ["第一轮本拍"], "chime"),
    baseOut("allow-1", NOW + 11_000, 1, "回第一轮"),
    baseDec("skip-1", NOW + 1_000, "skip", skipTexts.slice(0, 12)),
    baseDec("skip-2", NOW + 2_000, "skip", skipTexts.slice(12)),
  ]);
  assert.deepEqual(
    backlogBeats.get("allow-1")?.peerTexts,
    [...skipTexts.slice(2), "第一轮本拍"],
    "pending 队列上限 20 条，保留最新 20 条 + 本拍 items",
  );
  assert.deepEqual(
    backlogBeats.get("allow-2")?.peerTexts,
    ["第二轮本拍"],
    "allow 消费后清空 pending，不泄漏到下一拍",
  );

  // 3. F-717a3ce4dbb9：指纹匹配必须受时间窗 [fromTs - 2000, toTs + 3000] 约束，防止跨天重复短句错绑
  const DAY_MS = 86_400_000;
  const dupBeats = buildBeatAttributions([
    baseDec("d1", NOW, "allow", ["天一"], "react"),
    baseOut("d1", NOW + 1_000, 1, "确实"),
    baseDec("d2", NOW + DAY_MS, "allow", ["天二"], "chime"),
    baseOut("d2", NOW + DAY_MS + 1_000, 1, "确实"),
  ]);
  const dupSamples = buildStyleSamples(
    [
      { at: NOW + DAY_MS + 500, chat: CHAT, text: "确实", kind: "out" },
      { at: NOW + 2 * DAY_MS, chat: CHAT, text: "确实", kind: "out" },
    ],
    CHAT,
    new Map([[CHAT, [...dupBeats.values()]]]),
  );
  assert.equal(dupSamples[0]?.move, "chime", "第二天同文应命中第二天拍而非错绑第一天");
  assert.deepEqual(dupSamples[0]?.peerTexts, ["天二"]);
  assert.equal(dupSamples[1]?.move, undefined, "时间窗外的同文不得错绑历史拍");

  // 4. F-b2b64c5347c7：多气泡拍（spokeCount > 1）的后续气泡在时间窗内归因到同一拍并继承 move 与 peerTexts
  const multiBeats = buildBeatAttributions([
    baseDec("m1", NOW, "allow", ["群友说了个梗"], "ask"),
    baseOut("m1", NOW + 2_000, 2, "第一句"),
  ]);
  const multiSamples = buildStyleSamples(
    [
      { at: NOW + 500, chat: CHAT, text: "第一句", kind: "out" },
      { at: NOW + 1_500, chat: CHAT, text: "第二句补刀", kind: "out" },
    ],
    CHAT,
    new Map([[CHAT, [...multiBeats.values()]]]),
  );
  assert.equal(multiSamples[0]?.move, "ask");
  assert.deepEqual(multiSamples[0]?.peerTexts, ["群友说了个梗"]);
  assert.equal(multiSamples[1]?.move, "ask", "同一多气泡拍的后续气泡应归因到同一拍");
  assert.deepEqual(multiSamples[1]?.peerTexts, ["群友说了个梗"]);

  // 5. F-b8b608a3f18a：style-replay 传给 evaluate 的是当拍 beatItems，allow 后才过滤 >30m 过期项并合并 validBacklog 喂给主鱼
  const replaySrc = readFileSync(join(REPO_ROOT, "scripts", "style-replay.ts"), "utf8");
  const evalCallIdx = replaySrc.indexOf("engagePolicy.evaluate({ chatKey, items: beatItems,");
  const filterIdx = replaySrc.indexOf("const validBacklog = backlog.filter(");
  const mergeIdx = replaySrc.indexOf("const items: ReplayPolicyMessage[] = [...validBacklog, ...beatItems].slice(-10);");
  assert.ok(evalCallIdx > 0, "style-replay evaluate 必须只传当拍 beatItems");
  assert.ok(filterIdx > evalCallIdx && mergeIdx > filterIdx, "backlog 必须在 evaluate 返回 allow 后过滤过期项再与 beatItems 合并");
});


test("F-615297cbbd74 RECENT_MOVES_KEEP=10 下 answer_ratio=0.05 人格的 answer 裁剪：单次 answer 仅冷却 4 拍，10 拍内 2 次才锁窗；0.10 人格防连答且隔拍可答", () => {
  const answer05: PersonaStyleProfile = { ...PROFILE, moves: { react: 0.4, ask: 0.25, chime: 0.3, riff: 0, answer: 0.05 } };
  const answer10: PersonaStyleProfile = { ...PROFILE, moves: { react: 0.25, ask: 0.2, chime: 0.3, riff: 0.15, answer: 0.1 } };
  const moves = (...xs: EngageReplyMove[]): EngageReplyMove[] => [...xs];
  const allows = (recent: EngageReplyMove[], profile: PersonaStyleProfile): boolean =>
    computeAllowedPlannerMoves([], recent, profile).includes("answer");
  const react = (n: number): EngageReplyMove[] => Array.from({ length: n }, () => "react" as const);

  // ── 0.05 人格 ──
  assert.equal(allows([], answer05), true, "冷启动可 answer");
  assert.equal(allows(moves("answer"), answer05), false, "刚 answer 的紧邻下一拍防连答（与观测拍数无关）");
  assert.equal(allows(moves("react", "answer"), answer05), false, "刚 answer 的紧邻下一拍防连答（0.10 >= 0.05）");
  assert.equal(allows(moves("react", "react", "answer"), answer05), false, "冷却第 2 拍");
  assert.equal(allows(moves("react", "react", "react", "answer"), answer05), false, "冷却第 3 拍");
  assert.equal(allows(moves(...react(4), "answer"), answer05), false, "冷却第 4 拍（slice(-4) 仍含 answer）");
  assert.equal(allows(moves("answer", ...react(3)), answer05), false, "answer 后第 4 拍仍在冷却（slice(-4) 含 answer）");
  assert.equal(allows(moves("answer", ...react(4)), answer05), true, "满 4 拍后第 5 拍放开（不再连禁 9 拍）");
  assert.equal(allows(moves("answer", ...react(9)), answer05), true, "满窗 10 拍仅 1 次 answer（0.10 < 0.15）照常允许");
  assert.equal(allows(moves(...react(8), "answer", "answer"), answer05), false, "刚连答：防连答");
  assert.equal(allows(moves(...react(7), "answer", "react", "answer"), answer05), false, "冷却期内");
  assert.equal(allows(moves(...react(5), "answer", ...react(4), "answer"), answer05), false, "10 拍内 2 次（0.20 > 0.15）锁窗");
  assert.equal(allows(moves("answer", ...react(5), "answer", ...react(4)), answer05), false, "2 次仍在窗内（0.20 > 0.15）持续锁窗");
  assert.equal(allows(moves("answer", ...react(9)), answer05), true, "1 次滑出窗口前仍仅 1 次：允许");
  // 冷启动前几拍分母取满窗 10：前 2 拍 1 次 answer 不至于过度锁死
  assert.equal(allows(moves("react", "react", "react", "react", "react", "answer"), answer05), false, "6 拍内 1 次 answer 处于冷却");
  assert.equal(allows(moves("answer", ...react(5)), answer05), true, "6 拍内 1 次 answer 过了冷却：0.10 < 0.15 允许");

  // ── 0.10 人格（兼容既有用例）──
  assert.equal(allows(moves(...react(9), "answer"), answer10), false, "1/10 = 0.10 >= 0.10：紧邻下一拍防连答");
  assert.equal(allows(moves(...react(8), "answer", "react"), answer10), true, "隔一拍后 0.10 < 0.15 可再答");
  assert.equal(allows(moves(...react(8), "answer", "answer"), answer10), false, "10 拍内 2 次（0.20 > 0.15）锁窗");
});
