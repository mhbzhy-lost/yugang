import assert from "node:assert/strict";
import test from "node:test";
import {
  STYLE_HINT_WINDOW_MS,
  detectStyleHint,
  extractCloserToken,
  extractOpenerToken,
  renderStyleHint,
} from "../src/egress/style-hint.ts";
import { appendGuidanceLine } from "../src/engage-policy/guidance.ts";
import { stripHostRecallTail } from "../src/compact.ts";

const MESSAGES = {
  engage_policy_header: "[群聊旁听状态]",
  style_hint_closer: "最近两句都带「{{token}}」收尾，这句换种干脆收口。",
  style_hint_opener: "最近两句都以「{{token}}」起头，这句换个自然起手直接聊。",
  style_hint_dash: "最近两句都用了「——」，这句直接用简短口语顺着聊。",
} as const;

const NOW = 1_700_000_000_000;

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
  assert.equal(renderStyleHint({ code: "style_hint_closer", token: "哼" }, {}), undefined);
});

test("appendGuidanceLine: 复用 [群聊旁听状态] 单段且可被 stripHostRecallTail 整段剥离", () => {
  const line = renderStyleHint({ code: "style_hint_closer", token: "哼" }, MESSAGES);

  const merged = appendGuidanceLine("[群聊旁听状态]\n建议切入：顺着聊", line, MESSAGES);
  assert.equal(
    merged,
    "[群聊旁听状态]\n建议切入：顺着聊\n最近两句都带「哼」收尾，这句换种干脆收口。",
  );
  assert.ok(!merged?.includes("\n\n"));

  const wrapped = appendGuidanceLine(undefined, line, MESSAGES);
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
  assert.equal(appendGuidanceLine("[群聊旁听状态]\n原有", undefined, MESSAGES), "[群聊旁听状态]\n原有");
  assert.equal(appendGuidanceLine(undefined, undefined, MESSAGES), undefined);
});
