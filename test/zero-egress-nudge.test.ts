import test from "node:test";
import assert from "node:assert/strict";
import { DIRECT_EGRESS_TOOL_FAMILIES, shouldNudgeZeroEgress } from "../src/zero-egress-nudge.ts";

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

  // 未带 chatKey 的 ambient 与 injection（主动浏览轮）：零出口合法，绝不补跑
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

  // 群聊非必答 answer 轮（mustAnswer=false）：不补跑；@ 必答拍（mustAnswer=true）补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer: false }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer: true }),
    true,
  );
});

test("shouldNudgeZeroEgress：直发画图与重启工具豁免，需回复类工具（video / draw_remote）仍补跑", () => {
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

test("shouldNudgeZeroEgress 群聊与私聊：群聊自由拍 / injection 绝不补跑，仅群聊 @ 必答拍与私聊补跑", () => {
  // 群聊 ambient 自由拍（shard 主路径）：尊重发言层自主沉默，零出口合法，绝不补跑
  for (const mustAnswer of [true, false]) {
    assert.equal(
      shouldNudgeZeroEgress({ roundKind: "ambient", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer }),
      false,
      `群聊 ambient 自由拍 mustAnswer=${mustAnswer} 不得补跑`,
    );
  }
  // 已 say_* / 已 react / 已补跑过 → 不补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "ambient", status: "done", sayCount: 1, alreadyNudged: false, chatKey: "qq:group:123" }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "ambient", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", reacted: true }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "ambient", status: "done", sayCount: 0, alreadyNudged: true, chatKey: "qq:group:123" }),
    false,
  );
  // injection 主动浏览轮：零出口合法，绝不补跑
  for (const mustAnswer of [true, false]) {
    assert.equal(
      shouldNudgeZeroEgress({ roundKind: "injection", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer }),
      false,
      `群聊 injection mustAnswer=${mustAnswer} 不得补跑`,
    );
  }
  // 私聊自由拍（无 Router）：不补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "ambient", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1" }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer: false }),
    false,
    "群聊非必答 answer 轮（mustAnswer=false）不得补跑",
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:group:123", mustAnswer: true }),
    true,
    "群聊 @ 必答拍零出口补跑 1 次",
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: true, chatKey: "qq:group:123", mustAnswer: true }),
    false,
    "群聊 @ 必答拍已补跑过不再补跑",
  );
  // 私聊（主人 / 好友）与未带 chatKey 的历史口径完全一致
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1" }),
    true,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1#friend" }),
    true,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1", mustAnswer: false }),
    true,
  );
  // 私聊零出口前已贴过表情（reacted）→ 视为已回应，绝不补跑；未贴表情保持补跑
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1", reacted: true }),
    false,
  );
  assert.equal(
    shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, chatKey: "qq:private:1", reacted: false }),
    true,
  );
});
