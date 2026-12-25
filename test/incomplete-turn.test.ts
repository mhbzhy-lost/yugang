import assert from "node:assert/strict";
import test from "node:test";
import { isLikelyIncompleteMessage } from "../src/channel/incomplete-turn.ts";

test("isLikelyIncompleteMessage: 识别未完标点、未闭合引号(含全角弯引号)、句末连词与独立铺垫短句", () => {
  for (const s of [
    "我刚看了一下，",
    "等下：",
    "其实我觉得…",
    "等等...",
    "他刚才说了「先别急",
    "他刚才原话是“先别管",
    "我本来想去，但是",
    "然后",
    "顺便",
    "就是说",
    "我跟你们说",
    "话说",
    "问个事呀",
  ]) {
    assert.equal(isLikelyIncompleteMessage(s), true, `应判为未说完: ${s}`);
  }
});

test("isLikelyIncompleteMessage: 豁免常规短句、日常附和词(就是)、QQ 句尾左括号与纯媒体占位", () => {
  for (const s of [
    "",
    "   ",
    "草",
    "确实",
    "就是",
    "确实，就是",
    "哈哈哈哈",
    "ok",
    "claude本体小小的也很可爱（",
    "这波真行(",
    "「已经闭合了」",
    "“已经闭合了”",
    "《已经闭合了》",
    "[图片 inbound/123.jpg]",
    "[视频 qqvideo:abc]",
    "今天天气不错，但是我懒得出门",
  ]) {
    assert.equal(isLikelyIncompleteMessage(s), false, `不应误判为未说完: ${s}`);
  }
});
