import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { withContext, type BurstMessage } from "../src/channel/debounce.ts";
import { IMAGE_REF_PATTERN, planInlineImages, planRoundImages } from "../src/qq/round-images.ts";
import { assembleRoundContent } from "../src/qq/round-input.ts";
import { renderReferenceBlock, type ReferenceMessageItem } from "../src/app/group-reference.ts";
import type { ShrinkResult } from "../src/media/shrink-image.ts";
import type { IncomingMessage } from "../src/qq/onebot.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const TOOL_ROOT = join(ROOT, "src", "tools");

/** 文案表 = prompt/messages/*.jsonc + 全部工具包 messages（与生产同源）。 */
function productionMessages(): Record<string, string> {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  return prompts.messages;
}

const messages = productionMessages();

/** 媒体根：inline 规划要求图片文件真实存在（existsSync 闸）。 */
const mediaRoot = mkdtempSync(join(tmpdir(), "yg-domain-media-"));
mkdirSync(join(mediaRoot, "inbound"), { recursive: true });
/** 只在 [参考消息] 域出现的历史图：绝不自动内联。 */
const REF_ONLY = "inbound/1700000000000-ref-only.jpg";
/** 参考域历史图，但被本拍新消息引用（quoted.images）→ 属新消息域，正常内联。 */
const REF_QUOTED = "inbound/1700000000001-ref-quoted.jpg";
/** 本拍新消息直发图。 */
const NEW_OWN = "inbound/1700000000002-new-own.jpg";
for (const ref of [REF_ONLY, REF_QUOTED, NEW_OWN]) {
  writeFileSync(join(mediaRoot, ref), "fixture-bytes-never-sent-to-model");
}

/** 确定性压缩 stub：产出 `compressed-1`，原图字节永不进模型输入。 */
const shrinkStub = (_input: { file: string }): ShrinkResult => ({
  ok: true,
  buffer: Buffer.from("compressed-1"),
  mimeType: "image/jpeg",
});

const GROUP = "qq:group:659976571";

function anchorOf(partial: { userId: number; nickname: string; text: string; messageId: number; arrivalSeq: number; images?: { ref: string }[]; mentionsBot?: boolean }): IncomingMessage {
  return {
    chatKey: GROUP,
    arrivalSeq: partial.arrivalSeq,
    messageId: partial.messageId,
    userId: partial.userId,
    nickname: partial.nickname,
    text: partial.text,
    mentionsBot: partial.mentionsBot ?? false,
    mentions: [],
    images: partial.images ?? [],
    imageSegments: [],
    replyIds: [],
  } as unknown as IncomingMessage;
}

function burstLine(
  seq: number,
  messageId: number,
  userId: number,
  nickname: string,
  text: string,
  extra: Partial<BurstMessage> = {},
): BurstMessage {
  return {
    arrivalSeq: seq,
    messageId,
    userId,
    nickname,
    text,
    at: seq,
    mentionsBot: false,
    replyIds: [],
    ...extra,
  } as BurstMessage;
}

/** [参考消息] 域：两条历史未读，各带一张图。 */
const referenceItems: readonly ReferenceMessageItem[] = [
  { messageId: 81, arrivalSeq: 1, userId: 20002, nickname: "群友乙", text: `先看这张 [图片 ${REF_ONLY}]`, replyIds: [] },
  { messageId: 82, arrivalSeq: 2, userId: 20003, nickname: "群友丙", text: `还有这张 [图片 ${REF_QUOTED}]`, replyIds: [] },
];

test("群聊 @ 拍：参考消息域图片绝不自动内联（不编号 / 不进 imageBlocks / 不进 inlineRefs），新消息域图片正常内联", async () => {
  const anchor = anchorOf({
    userId: 10001,
    nickname: "群友甲",
    text: `@鱼 这张咋样 [图片 ${NEW_OWN}]`,
    messageId: 83,
    arrivalSeq: 3,
    images: [{ ref: NEW_OWN }],
    mentionsBot: true,
  });
  const burst: readonly BurstMessage[] = [
    burstLine(3, 83, 10001, "群友甲", `@鱼 这张咋样 [图片 ${NEW_OWN}]`, { mentionsBot: true }),
    burstLine(4, 84, 10004, "群友丁", "同问", {
      quoted: { id: "82", nickname: "群友丙", userId: "20003", text: "还有这张", images: [REF_QUOTED] },
    }),
  ];

  // 与生产 runDirectBurstSpeaker 同链：backgroundLines 不传、withContext bucket 传空数组
  const plan = await planRoundImages(anchor, burst, mediaRoot, true, messages, shrinkStub, undefined, undefined);
  const round = withContext(anchor, [], plan.messages, {
    master: "",
    messages,
    seenSeq: 0,
    imageNumbers: plan.numbers,
    gifFrames: plan.gifFrames,
    sameSentByRef: plan.sameSentByRef,
  });
  const reference = renderReferenceBlock(
    referenceItems,
    messages,
    () => false,
    () => false,
    { excludedArrivalSeqs: new Set(round.seen.flatMap((line) => (line.arrivalSeq !== undefined ? [line.arrivalSeq] : []))) },
  );
  const content = assembleRoundContent(
    [reference, round.content].filter((section) => section.length > 0).join("\n\n"),
    { tags: plan.tags },
    messages,
  );
  const inlineRefs = plan.blocks.length > 0 ? [...plan.numbers.keys()] : [];

  // 参考域：原路径保留、绝不编号、绝不内联
  assert.ok(content.includes(`[图片 ${REF_ONLY}]`), "参考域图片保留 [图片 inbound/…] 原路径");
  assert.equal(plan.numbers.has(REF_ONLY), false, "参考域图片不得编号");
  assert.equal(inlineRefs.includes(REF_ONLY), false, "参考域图片不得进 roundInlineRefs");
  assert.equal(plan.blocks.length, 2, "只内联新消息域的 2 张图（直发图 + 新消息引用的旧图）");
  const inlineTags = content.match(/（图片\d+，见末尾附图[^）]*）/g) ?? [];
  assert.equal(inlineTags.length, 2, "只渲染新消息域的 2 个内联编号标签");
  assert.ok(inlineTags.every((tag) => !tag.includes(REF_ONLY)), "参考域图片正文绝不得出现内联编号");

  // 新消息域：直发图 + 新消息引用的旧图都正常内联
  assert.equal(plan.numbers.has(NEW_OWN), true, "新消息直发图必须内联");
  assert.equal(plan.numbers.has(REF_QUOTED), true, "新消息 quoted.images 引用的旧图属新消息域，必须内联");
  assert.ok(inlineRefs.includes(NEW_OWN) && inlineRefs.includes(REF_QUOTED));
  assert.ok(content.includes("（图片1，见末尾附图）") && content.includes("（图片2，见末尾附图）"), "新消息域图片按编号渲染");

  // 历史未读不得混入新消息域
  assert.equal(round.seen.every((line) => (line.arrivalSeq ?? 0) >= 3), true, "withContext 不得注入历史未读行");
  assert.equal(round.content.includes(REF_ONLY), false, "历史未读前情只留 [参考消息] 域");
});

test("群聊非 @ 拍（shard）：参考消息域走 renderReferenceBlock 保留原路径，新消息域 fresh 走 planInlineImages", async () => {
  const fresh = [
    { arrivalSeq: 3, messageId: 83, userId: 10003, nickname: "群友戊", text: `这张呢 [图片 ${NEW_OWN}]`, at: 3 },
  ];
  const refs: string[] = [];
  for (const item of fresh) {
    for (const match of item.text.matchAll(IMAGE_REF_PATTERN)) refs.push(match[1] ?? "");
    for (const ref of (item as { quoted?: { images?: readonly string[] } }).quoted?.images ?? []) refs.push(ref);
  }
  const imagePlan = await planInlineImages(refs, mediaRoot, true, messages, shrinkStub);
  const reference = renderReferenceBlock(referenceItems, messages, () => false, () => false, {});

  assert.equal(imagePlan.numbers.has(NEW_OWN), true, "新消息域图片必须内联");
  assert.equal(imagePlan.numbers.has(REF_ONLY), false, "参考域图片不得内联");
  assert.equal(imagePlan.numbers.has(REF_QUOTED), false, "参考域图片不得内联");
  assert.equal(imagePlan.blocks.length, 1);
  assert.ok(reference.includes(`[图片 ${REF_ONLY}]`) && reference.includes(`[图片 ${REF_QUOTED}]`), "参考域保留 [图片 inbound/…] 原路径");
});

test("接线守卫：群聊拍末不再剥图，双消息域图片规划只覆盖新消息域", () => {
  const src = readFileSync(join(ROOT, "src", "app", "rounds.ts"), "utf8");
  assert.doesNotMatch(src, /stripGroupImagesAtRoundEnd/, "群聊拍末剥图函数必须已删除");
  assert.doesNotMatch(src, /selectBackgroundMessages/, "rounds.ts 不得再把历史 background 注入新消息域");
  assert.equal((src.match(/await stripAllActiveImages\(/g) ?? []).length, 2, "仅保留纯文本候选入场与 failover 两处全页剥图");
});
