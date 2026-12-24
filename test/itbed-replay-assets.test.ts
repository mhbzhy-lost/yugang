import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { stageMemesDir } from "../scripts/itbed/sandbox-config.ts";
import {
  extractOutboundImage,
  normalizeImageFromLastOutbound,
  reencodeOutboundImage,
  sessionKeyOf,
} from "../scripts/itbed/faux/replay-image.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("itbed stageMemesDir", () => {
  it("单向拷贝 index.json 与直接子级图片，跳过软链 / 目录 / 非图片，绝不改源目录", () => {
    const tmp = mkdtempSync(join(tmpdir(), "yg-memes-"));
    try {
      const src = join(tmp, "src");
      const dst = join(tmp, "sandbox", "memes");
      mkdirSync(join(src, "sub"), { recursive: true });
      writeFileSync(join(src, "index.json"), JSON.stringify([{ file: "a.png", caption: "c", tags: [], at: 1 }]));
      writeFileSync(join(src, "a.png"), PNG_1X1);
      writeFileSync(join(src, "b.JPG"), "x");
      writeFileSync(join(src, "c.txt"), "nope");
      writeFileSync(join(src, "sub", "d.png"), "nested");
      writeFileSync(join(tmp, "outside.png"), "outside");
      symlinkSync(join(tmp, "outside.png"), join(src, "link.png"));
      symlinkSync(join(src, "sub"), join(src, "linkdir.png"));

      const res = stageMemesDir({ sourceMemesDir: src, targetMemesDir: dst });
      assert.equal(res.indexEntries, 1);
      assert.equal(res.copied, 2);
      assert.deepEqual(readdirSync(dst).sort(), ["a.png", "b.JPG", "index.json"]);
      assert.equal(PNG_1X1.equals(readFileSync(join(dst, "a.png"))), true);
      assert.equal(lstatSync(dst).isSymbolicLink(), false, "目标是真实目录而非软链");
      // 源目录原样、未被改写成软链
      assert.deepEqual(readdirSync(src).sort(), ["a.png", "b.JPG", "c.txt", "index.json", "link.png", "linkdir.png", "sub"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("拒绝：目录不存在 / 源是软链 / index.json 非数组 / index.json 缺失", () => {
    const tmp = mkdtempSync(join(tmpdir(), "yg-memes-bad-"));
    try {
      const real = join(tmp, "real");
      mkdirSync(real);
      assert.throws(() => stageMemesDir({ sourceMemesDir: join(tmp, "missing"), targetMemesDir: join(tmp, "t1") }), /不存在/);
      symlinkSync(real, join(tmp, "link"));
      assert.throws(() => stageMemesDir({ sourceMemesDir: join(tmp, "link"), targetMemesDir: join(tmp, "t2") }), /符号链接/);
      assert.throws(() => stageMemesDir({ sourceMemesDir: real, targetMemesDir: join(tmp, "t3") }), /index\.json/);
      writeFileSync(join(real, "index.json"), "{}");
      assert.throws(() => stageMemesDir({ sourceMemesDir: real, targetMemesDir: join(tmp, "t4") }), /JSON 数组/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("faux NapCat 回放：上条出站图", () => {
  it("sessionKeyOf：群号优先，其次私聊对象", () => {
    assert.equal(sessionKeyOf({ group_id: 424242 }), "group:424242");
    assert.equal(sessionKeyOf({ user_id: 1000002 }), "private:1000002");
    assert.equal(sessionKeyOf({}), null);
  });

  it("extractOutboundImage：base64:// 与 file:// 都按魔数认扩展名，取最后一张 image 段", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "yg-outbound-"));
    try {
      const gif = await sharp(PNG_1X1).gif().toBuffer();
      const pngFile = join(tmp, "sent.png");
      writeFileSync(pngFile, PNG_1X1);
      const params = {
        group_id: 424242,
        message: [
          { type: "at", data: { qq: "all" } },
          { type: "image", data: { file: `base64://${PNG_1X1.toString("base64")}` } },
          { type: "image", data: { file: `file://${pngFile}` } },
        ],
      };
      const img = extractOutboundImage(params);
      assert.ok(img);
      assert.equal(img.ext, "png");
      assert.equal(img.bytes.equals(PNG_1X1), true);
      const last = extractOutboundImage({ group_id: 1, message: [{ type: "image", data: { file: `base64://${gif.toString("base64")}` } }] });
      assert.equal(last?.ext, "gif");
      assert.equal(extractOutboundImage({ group_id: 1, message: [{ type: "image", data: { file: "http://x/y.png" } }] }), null);
      assert.equal(extractOutboundImage({ group_id: 1, message: [{ type: "image", data: { file: "base64://bm90LWFuLWltYWdl" } }] }), null, "非图片魔数");
      assert.equal(extractOutboundImage({ group_id: 1, message: "hello" }), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("normalizeImageFromLastOutbound：true 为空选项；非法值抛错", () => {
      assert.deepEqual(normalizeImageFromLastOutbound(true), {});
      assert.deepEqual(normalizeImageFromLastOutbound({ jpegQuality: 72, resize: 280 }), { jpegQuality: 72, resize: 280 });
      assert.throws(() => normalizeImageFromLastOutbound({ jpegQuality: 0 }), /jpegQuality/);
      assert.throws(() => normalizeImageFromLastOutbound({ resize: 2 }), /resize/);
      assert.throws(() => normalizeImageFromLastOutbound({ filename: "../x.png" }), /filename/);
      assert.throws(() => normalizeImageFromLastOutbound("yes" as never), /须为 true 或对象/);
  });

  it("reencodeOutboundImage：无选项原样；jpeg+resize 产出更小的 JPEG", async () => {
    const big = await sharp({
      create: { width: 512, height: 512, channels: 3, background: { r: 200, g: 80, b: 30 } },
    })
      .png()
      .toBuffer();
    const src = { bytes: big, ext: "png" };
    const same = await reencodeOutboundImage(src, {});
    assert.equal(same.bytes.equals(big), true);
    assert.equal(same.contentType, "image/png");
    const re = await reencodeOutboundImage(src, { jpegQuality: 72, resize: 280 });
    assert.equal(re.ext, "jpg");
    assert.equal(re.contentType, "image/jpeg");
    const meta = await sharp(re.bytes).metadata();
    assert.equal(meta.format, "jpeg");
    assert.equal(meta.width, 280);
  });
});
