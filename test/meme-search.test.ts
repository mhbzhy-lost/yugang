import test from "node:test";
import assert from "node:assert/strict";
import { recentMemeFiles, recordMemeSent } from "../src/egress/ledger.ts";

test("ledger: recordMemeSent 按最近优先去重记录并按 keep 截断且分群隔离", () => {
  const convA = `test-meme-ledger-a-${Date.now()}`;
  const convB = `test-meme-ledger-b-${Date.now()}`;

  assert.deepEqual(recentMemeFiles(convA), []);

  recordMemeSent(convA, "a.png", 100, 3);
  recordMemeSent(convA, "b.png", 200, 3);
  recordMemeSent(convA, "c.png", 300, 3);
  assert.deepEqual(recentMemeFiles(convA), ["c.png", "b.png", "a.png"]);

  // 重复发送同一张图时移到最前，不产生重复项，也不把其它近期图挤出窗口
  recordMemeSent(convA, "a.png", 400, 3);
  assert.deepEqual(recentMemeFiles(convA), ["a.png", "c.png", "b.png"]);

  // 超出 keep 时丢掉最旧项
  recordMemeSent(convA, "d.png", 500, 3);
  assert.deepEqual(recentMemeFiles(convA), ["d.png", "a.png", "c.png"]);

  // 不同会话互相隔离
  recordMemeSent(convB, "x.png", 600, 3);
  assert.deepEqual(recentMemeFiles(convB), ["x.png"]);
  assert.deepEqual(recentMemeFiles(convA), ["d.png", "a.png", "c.png"]);
});
