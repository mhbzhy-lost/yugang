import assert from "node:assert/strict";
import { test } from "node:test";
import { PROMPT_ROOT } from "../src/paths.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { renderSocialLine } from "../src/app/context-templates.ts";

test("renderSocialLine 渲染窗口分钟数、条数、活跃人数、我方占比、安静拍数与一对一状态（active / idle）", () => {
  const { messages } = loadPrompts(PROMPT_ROOT);

  const activeLine = renderSocialLine(
    {
      windowMs: 10 * 60_000,
      messageCount: 18,
      activeSpeakers: 3,
      selfShare: 0.222,
      consecutiveQuietBeats: 2,
      oneOnOne: { active: true, alternations: 4, speakers: ["alice", "bob"] },
      recentSelfUtterances: [],
    },
    messages,
  );
  assert.ok(!activeLine.endsWith("\n"), "renderSocialLine 应去掉尾换行");
  assert.match(activeLine, /10 分钟/);
  assert.match(activeLine, /18 条/);
  assert.match(activeLine, /3 人/);
  assert.match(activeLine, /0\.22/);
  assert.match(activeLine, /2 拍/);
  assert.match(activeLine, /交替 4 次/);

  const idleLine = renderSocialLine(
    {
      windowMs: 5 * 60_000,
      messageCount: 0,
      activeSpeakers: 0,
      selfShare: 0,
      consecutiveQuietBeats: 0,
      oneOnOne: { active: false, alternations: 0, speakers: [] },
      recentSelfUtterances: [],
    },
    messages,
  );
  assert.ok(!idleLine.endsWith("\n"), "renderSocialLine 应去掉尾换行");
  assert.match(idleLine, /5 分钟/);
  assert.match(idleLine, /0 条/);
  assert.match(idleLine, /0 人/);
  assert.match(idleLine, /0\.00/);
  assert.match(idleLine, /0 拍/);
  assert.match(idleLine, /一对一：无/);
});
