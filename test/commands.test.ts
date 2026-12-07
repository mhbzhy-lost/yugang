/**
 * src/commands/ 机械命令模块测试：/meta 识别与 PNG 元数据提取（Review Focus #4）。
 * 路由器 createCommandHandler 的权限矩阵与幂等键测试在同文件后续追加（Review Focus #3 / #5）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrompts } from "../src/prompt/index.ts";
import { IMAGE_REF_PATTERN, extractMetaReplyItems, isMetaCommand } from "../src/commands/meta.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const messages = loadPrompts(join(ROOT, "prompt")).messages;

/** 构造最小合法 PNG（含指定 tEXt 块，CRC 占位，decodePngText 不验 CRC）。 */
function makePngWithText(entries: Array<{ keyword: string; text: string }>): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = chunk("IHDR", Buffer.alloc(13));
  const texts = entries.map(({ keyword, text }) =>
    chunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(text, "utf8")])),
  );
  const iend = chunk("IEND", Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, ...texts, iend]);
}

test("isMetaCommand：/meta 大小写不敏感，带 [图片 ...] 占位符仍识别；带额外正文或普通文本不识别", () => {
  assert.equal(isMetaCommand("/meta"), true);
  assert.equal(isMetaCommand("/META"), true);
  assert.equal(isMetaCommand("[图片 inbound/a.png] /meta"), true);
  assert.equal(isMetaCommand("[图片 inbound/a.png][图片 inbound/b.png]  /Meta "), true);
  assert.equal(isMetaCommand("/meta foo"), false, "带额外正文不是纯 /meta");
  assert.equal(isMetaCommand("/metadata"), false, "前缀相似词不得误判");
  assert.equal(isMetaCommand("hello"), false);
  assert.equal(isMetaCommand(""), false);
  // 自带独立常量：与 round-images.ts / runtime.ts 的 inline 图引用占位符同式，但不从 runtime.ts 导入（零循环依赖）
  assert.equal(String(IMAGE_REF_PATTERN), String(/\[图片 (inbound\/[^\]\s]+)\]/g));
});

test("extractMetaReplyItems：无图片引用回 cmd_meta_usage；引用图优先于正文占位符；缺图回 fence 错误文案", () => {
  // 无任何图片引用：用法文案
  assert.deepEqual(
    extractMetaReplyItems({ text: "/meta", mediaRoot: join(ROOT, "var", "no-such-media-root"), messages }),
    [messages["cmd_meta_usage"]],
  );

  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-meta-"));
  mkdirSync(join(mediaRoot, "inbound"));
  writeFileSync(
    join(mediaRoot, "inbound", "a.png"),
    makePngWithText([{ keyword: "parameters", text: "1girl, solo\nNegative prompt: lowres\nSteps: 20" }]),
  );

  // 正文里的 [图片 inbound/a.png] 占位符
  const inline = extractMetaReplyItems({ text: "[图片 inbound/a.png] /meta", mediaRoot, messages });
  assert.equal(inline.length, 1);
  assert.ok(inline[0]!.startsWith("正向 Prompt：\n1girl, solo"), inline[0]);

  // 引用图优先于正文占位符（正文指向不存在的图也不影响）
  const quoted = extractMetaReplyItems({
    text: "[图片 inbound/missing.png] /meta",
    quotedImages: ["inbound/a.png"],
    mediaRoot,
    messages,
  });
  assert.ok(quoted[0]!.startsWith("正向 Prompt：\n1girl, solo"), quoted[0]);

  // 文件缺失：readLookImage 的 fence 错误原样作为回执（带 ref），不抛出
  const missing = extractMetaReplyItems({ text: "[图片 inbound/nope.png] /meta", mediaRoot, messages });
  assert.equal(missing.length, 1);
  assert.match(missing[0]!, /inbound\/nope\.png/);
});
