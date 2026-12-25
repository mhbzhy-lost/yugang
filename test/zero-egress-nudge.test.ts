import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { DIRECT_EGRESS_TOOL_FAMILIES, isLeakedAmbientPlainText, shouldNudgeZeroEgress } from "../src/zero-egress-nudge.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("shouldNudgeZeroEgress：仅在 answer 轮正常结束且零出口时补跑一次", () => {
  // 典型场景：@ 或私聊必答轮，模型只吐裸文本未调 say_*
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false }),
    true,
  );

  // 已补跑过 1 次：绝不再次补跑（防死循环）
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: true }),
    false,
  );

  // 已经调过 say_*：不补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 1, alreadyNudged: false }),
    false,
  );

  // 非 answer 轮（自由拍/主动浏览/新闻）：零出口合法，绝不补跑
  for (const roundKind of ["ambient", "injection"] as const) {
    assert.equal(
      shouldNudgeZeroEgress({ roundKind, status: "done", sayCount: 0, alreadyNudged: false }),
      false,
    );
  }

  // 非正常结束（报错/取消）：走错误分支，不补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "unanswered", sayCount: 0, alreadyNudged: false }),
    false,
  );

  // 同发送者 pending 窗混入非 @ 引用鱼消息：mustAnswer=false 时绝不补跑；缺省或 true 保持补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, mustAnswer: false }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, mustAnswer: true }),
    true,
  );
});

test("shouldNudgeZeroEgress：直发画图与重启工具豁免，需回复类工具（video / draw_remote）仍补跑", () => {
  // draw_remote 已改为异步立即返回（2026-11-27），取消机械「稍等」提示，本轮须由模型调 say_words 告知群友，不再豁免零出口补跑
  assert.ok(!DIRECT_EGRESS_TOOL_FAMILIES.has("draw_remote"), "draw_remote 已改异步即时返回，不再豁免零出口补跑");
  assert.ok(!DIRECT_EGRESS_TOOL_FAMILIES.has("gpt_image"), "gpt_image 工具已删除，不应再列为直发家族");
  assert.ok(!DIRECT_EGRESS_TOOL_FAMILIES.has("wan_image"), "wan_image 工具已删除，不应再列为直发家族");

  for (const tool of DIRECT_EGRESS_TOOL_FAMILIES) {
    assert.equal(
      shouldNudgeZeroEgress({
        roundKind: "answer",
        status: "done",
        sayCount: 0,
        workingTools: new Set([tool]),
        alreadyNudged: false,
      }),
      false,
      `${tool} 应豁免零出口补跑`,
    );
  }

  // video / meme_import / meme_add / draw_remote 均需模型本轮调 say_* 回复
  for (const tool of ["video", "meme_import", "meme_add", "draw_remote"]) {
    assert.equal(
      shouldNudgeZeroEgress({
        roundKind: "answer",
        status: "done",
        sayCount: 0,
        workingTools: new Set([tool]),
        alreadyNudged: false,
      }),
      true,
      `${tool} 未调 say_* 仍应触发补跑`,
    );
  }
});

test("runtime.ts：draw_remote 改为异步投递（取消 working_draw_remote 与 210s 超时覆盖，停机优先 abort）", () => {
  const runtime = readFileSync(join(ROOT, "src/app/runtime.ts"), "utf8");
  const boot = readFileSync(join(ROOT, "src/app/boot.ts"), "utf8");

  // 家族推导只聚合本地管线变体
  assert.ok(boot.includes('const DRAW_VARIANTS = new Set(["draw_fast", "draw_interaction"])'), "家族推导应显式枚举本地变体");
  assert.ok(!boot.includes('tool.startsWith("draw_")'), "不得再用 draw_ 前缀吞并其它 draw_* 工具");

  // 异步 draw_remote 不再发机械「稍等」，不再设 210s 工具超时覆盖
  assert.ok(!boot.includes("working_draw_remote"), "异步 draw_remote 已退役 working_draw_remote 机械提示");
  assert.ok(!boot.includes("working_gpt_image"), "working_gpt_image 文案已退役");
  assert.ok(!/\bdraw_remote: \d+/.test(boot), "异步 draw_remote 立即返回，不再需要工具超时覆盖");
  assert.ok(!/\bgpt_image: \d+/.test(boot), "超时表不应再有 gpt_image");
  assert.ok(!/\bwan_image: \d+/.test(boot), "超时表不应再有 wan_image");

  // 宿主装配：热配置现读 + 适配器本体 + 异步投递（写 transcript + 冲刷）+ 停机取消信号
  assert.ok(boot.includes("drawRemote: () => fishConfig().config.drawRemote"), "应注入 drawRemote 热配置");
  assert.ok(boot.includes("drawRemoteRun"), "应透传 drawRemoteRun 适配器");
  assert.ok(boot.includes("deliverDrawRemote:"), "应注入异步出图投递回调 deliverDrawRemote");
  assert.ok(boot.includes("recordTranscript: true"), "异步出图投递应同事务写入 fish.outbound transcript");
  assert.ok(boot.includes("drawRemoteSignal: drawRemoteAbort.signal"), "应注入停机取消信号");
  const lifecycle = readFileSync(join(ROOT, "src/app/lifecycle.ts"), "utf8");
  assert.match(lifecycle, /async function drainOnStop[\s\S]*?drawRemoteAbort\.abort\(\)[\s\S]*?fish\.drain\(\)/, "drainOnStop 必须在 fish.drain 与 closeOnebot 之前先中止后台 draw_remote");
  assert.ok(!/\bgptImage\b/.test(boot), "boot 不应再构造 gptImage 通道");
});

test("shouldNudgeZeroEgress + isLeakedAmbientPlainText：自由拍仅在漏吐非 [潜水] 正文且未贴表情时补跑 1 次", () => {
  for (const okSilent of ["", "   ", "[潜水]", " [潜水] ", "[潜水]。"]) {
    assert.equal(isLeakedAmbientPlainText(okSilent), false, `合法沉默不应判定为漏发: ${JSON.stringify(okSilent)}`);
  }
  for (const leaked of [
    "诶，罗斯福10号，圣诞夜来瓶修道士啤酒",
    "[say_meme 抱歉 无语 趴着]",
    "哈哈哈哈 [潜水]",
  ]) {
    assert.equal(isLeakedAmbientPlainText(leaked), true, `实质正文应判定为漏发: ${JSON.stringify(leaked)}`);
  }

  // 自由拍漏发实质正文且未调 say_* / react（即便 mustAnswer=false）→ 补跑 1 次
  assert.equal(
    shouldNudgeZeroEgress({
      roundKind: "ambient",
      status: "done",
      sayCount: 0,
      alreadyNudged: false,
      mustAnswer: false,
      leakedPlainText: true,
      reacted: false,
    }),
    true,
  );

  // 已贴表情（react）或已补跑或未漏发（[潜水]）→ 绝不补跑
  assert.equal(
    shouldNudgeZeroEgress({
      roundKind: "ambient",
      status: "done",
      sayCount: 0,
      alreadyNudged: false,
      mustAnswer: false,
      leakedPlainText: true,
      reacted: true,
    }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({
      roundKind: "ambient",
      status: "done",
      sayCount: 0,
      alreadyNudged: true,
      mustAnswer: false,
      leakedPlainText: true,
      reacted: false,
    }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({
      roundKind: "ambient",
      status: "done",
      sayCount: 0,
      alreadyNudged: false,
      mustAnswer: false,
      leakedPlainText: false,
      reacted: false,
    }),
    false,
  );
  // injection 轮即便 leakedPlainText=true 也不补跑
  assert.equal(
    shouldNudgeZeroEgress({
      roundKind: "injection",
      status: "done",
      sayCount: 0,
      alreadyNudged: false,
      leakedPlainText: true,
    }),
    false,
  );
});

test("zero_egress_nudge 文案已在 messages.md 定义并接入 runtime.ts", () => {
  const prompts = loadPrompts(join(ROOT, "prompt"));
  assert.ok(prompts.messages["zero_egress_nudge"]?.includes("say_words"));
  assert.ok(prompts.messages["zero_egress_nudge_ambient"]?.includes("say_words"));
  assert.ok(prompts.messages["zero_egress_nudge_ambient"]?.includes("[潜水]"));

  const rounds = readFileSync(join(ROOT, "src/app/rounds.ts"), "utf8");
  assert.ok(rounds.includes("shouldNudgeZeroEgress("));
  assert.ok(rounds.includes("mustAnswer: burst.mustAnswer"));
  assert.ok(rounds.includes('messages["zero_egress_nudge"]'));
  assert.ok(rounds.includes('messages["zero_egress_nudge_ambient"]'));
  assert.ok(prompts.messages["group_window_header"]?.includes("{{persona}}"));
  assert.ok(prompts.messages["group_self_gate_hint"]?.includes("[潜水]"));
});
