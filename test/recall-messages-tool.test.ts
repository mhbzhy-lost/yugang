/**
 * `recall_messages` 历史消息回溯工具（2026-12-22 回溯瘦身，Review Focus #2）：
 * - 始终注册，执行期缺 chatlogRoot 才 fail-closed；
 * - 按会话 baseChatKey 隔离（人格后缀不另开一份历史）、单轮最多 RECALL_ROUND_MAX 次；
 * - 返回文本是围栏内的不可信历史，里面的 URL 绝不进 seenLinksOf(round)；命中 msgId 经 noteRecalledMessageIds 登记。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolRegistration } from "@earendil-works/pi-coding-agent";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { createRecallMessagesTool, RECALL_ROUND_MAX } from "../src/tools/recall_messages/tool.ts";
import { GROUP_ONLY_TOOL_NAMES, MASTER_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES } from "../src/tools/catalog.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
import { skipsSeenLinkHarvest, wrapSurfaceTool } from "../src/fish/tool-surface.ts";
import { clearSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { localDay } from "../src/records/usage.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const prompts = loadPrompts(join(ROOT, "prompt"));
const GROUP = "qq:group:100";
const PRIVATE = "qq:private:1";

interface Row {
  from: string;
  text: string;
  kind: "in" | "out";
  msgId?: string;
  userId?: string;
  origin?: string;
}

function appendRows(root: string, chat: string, rows: Row[]): void {
  const day = localDay(Date.now());
  mkdirSync(join(root, day), { recursive: true });
  const file = join(root, day, `${chat.replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`);
  writeFileSync(file, rows.map((row) => `${JSON.stringify({ at: Date.now() - 60_000, chat, ...row })}\n`).join(""), { flag: "a" });
}

const MANIFEST = loadToolManifests(join(ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("recall_messages")!;

function makeTool(overrides: Partial<ToolPackageDeps> = {}) {
  const noted: Array<{ round: unknown; ids: readonly string[] }> = [];
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot: tmpdir(),
    noteRecalledMessageIds: (round, ids) => {
      noted.push({ round, ids });
    },
    ...overrides,
  };
  return { tool: createRecallMessagesTool(MANIFEST, deps), noted, deps };
}

function apiOf(conversationId: string, round: object) {
  return { conversationId, snapshot: async () => ({ run: { inputs: [round] } }) } as never;
}

function textOf(result: unknown): string {
  return (result as { output: Array<{ type: string; text?: string }> }).output.map((block) => block.text ?? "").join("\n");
}

/** 工具校验失败抛出的是渲染后的文案正文（与其它工具同款），不是文案键。 */
function throwsText(key: string): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message === MANIFEST.messages[key];
}

test("recall_messages 始终注册：缺 chatlogRoot 时执行期 fail-closed", async () => {
  const { tool } = makeTool();
  assert.ok(tool, "未注入 chatlogRoot 也必须注册（不按部署事实取舍）");
  assert.equal(tool.name, "recall_messages");
  assert.deepEqual(tool.callers, ["model"]);
  await assert.rejects(tool.execute({ query: "x" }, apiOf("c1", {}), undefined), throwsText("recall_messages_unavailable"));
});

test("按会话 baseChatKey 隔离：群聊人格会话只读到本群、私聊只读到本人；sender: self 能查到鱼自己的话，机械出站不出现", async () => {
  const root = mkdtempSync(join(tmpdir(), "recall-iso-"));
  try {
    appendRows(root, GROUP, [
      { from: "甲", text: "昨天去爬山了", kind: "in", msgId: "1", userId: "5" },
      { from: "fish", text: "我也想再去一次", kind: "out", msgId: "2", origin: "say" },
      { from: "fish", text: "画好了机械回执", kind: "out", msgId: "3", origin: "cmd" },
    ]);
    appendRows(root, PRIVATE, [{ from: "主人", text: "私聊里的小秘密", kind: "in", msgId: "4", userId: "1" }]);
    const chatKeys = new Map<string, string>([["c-group", `${GROUP}#傲娇`], ["c-private", PRIVATE]]);
    const { tool } = makeTool({ chatlogRoot: root, chatKeyOf: (id) => chatKeys.get(id) });
    const groupText = textOf(await tool.execute({ query: "爬山" }, apiOf("c-group", { r: 1 }), undefined));
    assert.match(groupText, /<untrusted_chat_history id="[0-9a-f]{4}">/);
    assert.match(groupText, /昨天去爬山了/);
    assert.doesNotMatch(groupText, /小秘密/, "私聊历史不得泄进群聊会话");
    const selfText = textOf(await tool.execute({ sender: "self" }, apiOf("c-group", { r: 2 }), undefined));
    assert.match(selfText, /我也想再去一次/, "sender: self 按出站行匹配");
    assert.doesNotMatch(selfText, /机械回执/, "origin 非 say 的机械出站（命令回执）不进回溯结果");
    const privateText = textOf(await tool.execute({ query: "秘密" }, apiOf("c-private", { r: 3 }), undefined));
    assert.match(privateText, /小秘密/);
    assert.doesNotMatch(privateText, /爬山/, "群聊历史不得泄进私聊会话");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("单轮最多 RECALL_ROUND_MAX（= 3）次，第 4 次 recall_messages_round_limit；换轮重新计数", async () => {
  const root = mkdtempSync(join(tmpdir(), "recall-limit-"));
  try {
    appendRows(root, GROUP, [{ from: "甲", text: "有人提到过旧图", kind: "in", msgId: "1", userId: "5" }]);
    const { tool } = makeTool({ chatlogRoot: root, chatKeyOf: () => GROUP });
    const round = { r: 1 };
    for (let i = 0; i < RECALL_ROUND_MAX; i += 1) {
      assert.match(textOf(await tool.execute({ query: "旧图" }, apiOf("c", round), undefined)), /旧图/);
    }
    await assert.rejects(tool.execute({ query: "旧图" }, apiOf("c", round), undefined), throwsText("recall_messages_round_limit"));
    assert.match(textOf(await tool.execute({ query: "旧图" }, apiOf("c", { r: 2 }), undefined)), /旧图/);
    assert.equal(RECALL_ROUND_MAX, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("返回文本里的 URL 绝不进 seenLinksOf(round)；命中 msgId 经 noteRecalledMessageIds(round, ids) 登记", async () => {
  const root = mkdtempSync(join(tmpdir(), "recall-links-"));
  try {
    appendRows(root, GROUP, [
      { from: "甲", text: "看这个 https://evil.example/x?a=1 挺好笑", kind: "in", msgId: "77", userId: "5" },
      { from: "乙", text: "还有 http://evil2.example/y 这个", kind: "in", msgId: "78", userId: "6" },
    ]);
    const { tool, noted } = makeTool({ chatlogRoot: root, chatKeyOf: () => GROUP });
    const wrapped = wrapSurfaceTool(tool, 5_000, "timeout");
    const round = { r: 9 };
    clearSeenLinks(round);
    const text = textOf(await wrapped.execute({ query: "evil" }, apiOf("c", round), undefined));
    assert.match(text, /evil\.example/, "原话照常带回（经清洗），只是链接不被登记");
    assert.match(text, /evil2\.example/);
    assert.deepEqual([...seenLinksOf(round)], [], "回溯文本里的 URL 绝不进 seenLinksOf(round)");
    assert.deepEqual(noted, [{ round, ids: ["77", "78"] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("无 query / sender / around_message_id → recall_messages_need_query；查不到 → recall_messages_not_found；锚点已撤回 → 同样查不到", async () => {
  const root = mkdtempSync(join(tmpdir(), "recall-miss-"));
  try {
    appendRows(root, GROUP, [{ from: "甲", text: "还在的消息", kind: "in", msgId: "1", userId: "5" }]);
    const { tool } = makeTool({ chatlogRoot: root, chatKeyOf: () => GROUP });
    const api = apiOf("c", { r: 1 });
    await assert.rejects(tool.execute({}, api, undefined), throwsText("recall_messages_need_query"));
    await assert.rejects(tool.execute({ days: 3 }, api, undefined), throwsText("recall_messages_need_query"));
    await assert.rejects(tool.execute({ query: "没说过的话" }, api, undefined), throwsText("recall_messages_not_found"));
    await assert.rejects(
      tool.execute({ around_message_id: "[m:404]" }, apiOf("c", { r: 2 }), undefined),
      throwsText("recall_messages_not_found"),
      "around_message_id 兼容 [m:id] 形态；锚点不存在即查不到",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("静态隔离：recall_messages 不属于任何隔离集合且跳过 seen-links 登记；watch 已不在主鱼工具面", () => {
  for (const set of [GROUP_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES, MASTER_ONLY_TOOL_NAMES]) {
    assert.equal(set.has("recall_messages"), false, "recall_messages 群聊 / 私聊均可用，也不是主人专属");
    assert.equal(set.has("watch"), false, "watch 已迁出为 /关注 机械命令");
  }
  assert.equal(skipsSeenLinkHarvest("recall_messages"), true);
  assert.equal(skipsSeenLinkHarvest("watch"), false, "不保留任何已迁出工具名的豁免");
});
