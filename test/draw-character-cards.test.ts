/**
 * 角色卡资产加载、安全校验与轻 LoRA 去重测试（Plan Task 3）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CHARACTERS, type CharacterEntry } from "../src/tools/characters.ts";
import {
  CardAssetError,
  MAX_CARD_CHARACTERS,
  REQUIRED_STYLE_ANCHORS,
  formatCardCatalogForDrawer,
  loadAvailableCharacterCards,
  resolveCardBundle,
} from "../src/tools/draw/character-cards.ts";
import { assertJpegCardFilename, findSourceForKey } from "../scripts/draw-cards/sync-ai-chan-sheets.ts";

const MINIMAL_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const MINIMAL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
]);

function makeCardsFixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "yugang-cards-"));
  mkdirSync(join(root, "characters"), { recursive: true });
  mkdirSync(join(root, "style-anchors"), { recursive: true });
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function writeStyleAnchors(root: string, opts: { skip?: string } = {}): void {
  if (opts.skip !== "01") writeFileSync(join(root, "style-anchors", "01.jpg"), MINIMAL_JPEG);
  if (opts.skip !== "02") writeFileSync(join(root, "style-anchors", "02.jpeg"), MINIMAL_JPEG);
  if (opts.skip !== "03") writeFileSync(join(root, "style-anchors", "03.png"), MINIMAL_PNG);
}

test("空目录或缺少任意风格锚点时目录未就绪", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    const emptyCatalog = loadAvailableCharacterCards(root);
    assert.equal(emptyCatalog.ready, false);
    assert.equal(emptyCatalog.cards.length, 0);
    assert.equal(formatCardCatalogForDrawer(emptyCatalog), "当前未配置角色卡");

    // 仅有角色卡但缺 02 风格锚点
    writeFileSync(join(root, "characters", "deepseek.jpg"), MINIMAL_JPEG);
    writeStyleAnchors(root, { skip: "02" });
    const partialCatalog = loadAvailableCharacterCards(root);
    assert.equal(partialCatalog.ready, false);
    assert.equal(partialCatalog.styleAnchors.length, 2);
    assert.equal(formatCardCatalogForDrawer(partialCatalog), "当前未配置角色卡");
    assert.throws(() => resolveCardBundle(["deepseek"], partialCatalog), /风格锚点|未就绪/);

    // 目录根本不存在也不抛错阻断启动
    const missingCatalog = loadAvailableCharacterCards(join(root, "nonexistent"));
    assert.equal(missingCatalog.ready, false);
    assert.equal(formatCardCatalogForDrawer(missingCatalog), "当前未配置角色卡");
  } finally {
    cleanup();
  }
});

test("3 张风格锚点与部分角色卡落盘时仅暴露已落盘角色并归一 .jpeg", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    writeFileSync(join(root, "characters", "claude.jpg"), MINIMAL_JPEG);
    writeFileSync(join(root, "characters", "deepseek.jpg"), MINIMAL_JPEG);
    writeFileSync(join(root, "characters", "qwen.jpg"), MINIMAL_JPEG);

    const catalog = loadAvailableCharacterCards(root);
    assert.equal(MAX_CARD_CHARACTERS, 3);
    assert.deepEqual(REQUIRED_STYLE_ANCHORS, ["01", "02", "03"]);
    assert.equal(catalog.ready, true);
    assert.deepEqual(
      catalog.cards.map((c) => c.entry.key),
      ["claude", "deepseek", "qwen"],
    );
    assert.deepEqual(
      catalog.styleAnchors.map((a) => ({ id: a.id, ext: a.ext })),
      [
        { id: "01", ext: "jpg" },
        { id: "02", ext: "jpg" },
        { id: "03", ext: "png" },
      ],
    );

    const rendered = formatCardCatalogForDrawer(catalog);
    assert.match(rendered, /claude/);
    assert.match(rendered, /deepseek/);
    assert.match(rendered, /qwen/);
    assert.doesNotMatch(rendered, /grok/);
  } finally {
    cleanup();
  }
});

test("拒绝指向目录外或符号链接的角色卡与风格锚点（Review Focus #2）", () => {
  const { root, cleanup } = makeCardsFixture();
  const outside = mkdtempSync(join(tmpdir(), "yugang-outside-"));
  try {
    const secretFile = join(outside, "secret.jpg");
    writeFileSync(secretFile, MINIMAL_JPEG);
    writeStyleAnchors(root);
    writeFileSync(join(root, "characters", "claude.jpg"), MINIMAL_JPEG);

    const evilEntry: CharacterEntry = {
      ...CHARACTERS.find((e) => e.key === "deepseek")!,
      key: "evil",
      card: "evil.jpg",
    };
    symlinkSync(secretFile, join(root, "characters", "evil.jpg"));

    const catalog = loadAvailableCharacterCards(root, [...CHARACTERS, evilEntry]);
    assert.equal(catalog.ready, true);
    assert.equal(catalog.byKey.has("evil"), false);
    assert.throws(() => resolveCardBundle(["evil"], catalog), /未知|未就绪/);
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("拒绝重复角色 key、空数组与超过 3 个角色（Review Focus #3）", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    for (const key of ["claude", "deepseek", "qwen", "glm"]) {
      writeFileSync(join(root, "characters", `${key}.jpg`), MINIMAL_JPEG);
    }
    const catalog = loadAvailableCharacterCards(root);
    assert.throws(() => resolveCardBundle([], catalog), /1–3|至少/);
    assert.throws(() => resolveCardBundle(["deepseek", "deepseek"], catalog), /重复/);
    assert.throws(() => resolveCardBundle(["claude", "deepseek", "qwen", "glm"], catalog), /最多 3/);
  } finally {
    cleanup();
  }
});

test("LoRA 去重合并与 cardLoraWeight: 0 跳过及 V8 tag 收集（Review Focus #5）", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    for (const key of ["claude", "deepseek", "qwen"]) {
      writeFileSync(join(root, "characters", `${key}.jpg`), MINIMAL_JPEG);
    }
    const catalog = loadAvailableCharacterCards(root);
    const bundle = resolveCardBundle(["claude", "deepseek", "qwen"], catalog);

    assert.deepEqual(bundle.keys, ["claude", "deepseek", "qwen"]);
    assert.equal(bundle.characterAssets.length, 3);
    assert.equal(bundle.styleAssets.length, 3);
    assert.match(bundle.characterAssets[0]!.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(bundle.cardLoras, [
      { file: "claude_girl_anima_lora_clean.safetensors", weight: 0.45 },
      { file: "aigrilsV1.0.safetensors", weight: 0.45 },
    ]);
    assert.equal(bundle.cardV8Tags.length, 3);
    assert.match(bundle.cardV8Tags[0]!, /claude_girl/);
    assert.match(bundle.cardV8Tags[1]!, /aigirls（deepseek）/);
    assert.match(bundle.cardV8Tags[2]!, /aigirls（qwen）/);

    // 显式 cardLoraWeight: 0 跳过挂载，同文件不同权重取最大值
    const zeroClaude: CharacterEntry = {
      ...CHARACTERS.find((e) => e.key === "claude")!,
      cardLoraWeight: 0,
    };
    const customQwen: CharacterEntry = {
      ...CHARACTERS.find((e) => e.key === "qwen")!,
      cardLoraWeight: 0.55,
    };
    const customEntries = CHARACTERS.map((e) =>
      e.key === "claude" ? zeroClaude : e.key === "qwen" ? customQwen : e,
    );
    const catalog2 = loadAvailableCharacterCards(root, customEntries);
    const bundle2 = resolveCardBundle(["claude", "deepseek", "qwen"], catalog2);
    assert.deepEqual(bundle2.cardLoras, [{ file: "aigrilsV1.0.safetensors", weight: 0.55 }]);
  } finally {
    cleanup();
  }
});

test("规划后磁盘文件被删除或替换为非图片内容时 fail-closed（Review Focus #4）", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    writeFileSync(join(root, "characters", "deepseek.jpg"), MINIMAL_JPEG);
    writeFileSync(join(root, "characters", "claude.jpg"), MINIMAL_JPEG);
    const catalog = loadAvailableCharacterCards(root);

    unlinkSync(join(root, "characters", "deepseek.jpg"));
    assert.throws(
      () => resolveCardBundle(["deepseek"], catalog),
      (err: unknown) => err instanceof CardAssetError && /读取|不存在|ENOENT|不可用/.test(err.message),
    );

    // 替换为伪造非 JPEG 文本
    writeFileSync(join(root, "characters", "claude.jpg"), "not a jpeg");
    assert.throws(
      () => resolveCardBundle(["claude"], catalog),
      (err: unknown) => err instanceof CardAssetError && /格式|魔数|图片/.test(err.message),
    );
  } finally {
    cleanup();
  }
});

test("扫描期魔数校验降级跳过伪造图片（F-56f26a1ad9e3）", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    // PNG 字节错存为 .jpg、非图片文本存为 .jpg
    writeFileSync(join(root, "characters", "claude.jpg"), MINIMAL_PNG);
    writeFileSync(join(root, "characters", "deepseek.jpg"), "not an image");
    writeFileSync(join(root, "characters", "qwen.jpg"), MINIMAL_JPEG);

    const catalog = loadAvailableCharacterCards(root);
    assert.equal(catalog.ready, true);
    assert.deepEqual(catalog.cards.map((c) => c.entry.key), ["qwen"]);

    // 风格锚点 01.jpg 被替换成 PNG 字节时整个目录降级为未就绪
    writeFileSync(join(root, "style-anchors", "01.jpg"), MINIMAL_PNG);
    const badAnchorCatalog = loadAvailableCharacterCards(root);
    assert.equal(badAnchorCatalog.ready, false);
  } finally {
    cleanup();
  }
});

test("未显式配 card/cardV8Tags 的非 style 条目按 key.jpg/.jpeg/.png 自动探测并回退 inject（F-9290e39d4240）", () => {
  const { root, cleanup } = makeCardsFixture();
  try {
    writeStyleAnchors(root);
    // elysia 已在 honkai3rd.json 显式配置 card: elysia.jpg
    writeFileSync(join(root, "characters", "elysia.jpg"), MINIMAL_JPEG);
    // 无显式 card 与 cardV8Tags 的条目（如 yuuka）自动按 .png 回退探测并回退 inject
    const yuukaBare: CharacterEntry = {
      ...CHARACTERS.find((e) => e.key === "yuuka")!,
      card: undefined,
      cardSummary: undefined,
      cardV8Tags: undefined,
    };
    writeFileSync(join(root, "characters", "yuuka.png"), MINIMAL_PNG);

    const entries = CHARACTERS.map((e) => (e.key === "yuuka" ? yuukaBare : e));
    const catalog = loadAvailableCharacterCards(root, entries);
    assert.equal(catalog.ready, true);
    assert.ok(catalog.byKey.has("elysia"));
    assert.ok(catalog.byKey.has("yuuka"));
    assert.equal(catalog.byKey.get("yuuka")?.cardExt, "png");

    const bundle = resolveCardBundle(["elysia", "yuuka"], catalog);
    assert.match(bundle.cardV8Tags[0]!, /ElysiaHi3/);
    assert.equal(bundle.cardV8Tags[1], yuukaBare.inject);

    const rendered = formatCardCatalogForDrawer(catalog);
    assert.match(rendered, /elysia/);
    assert.match(rendered, /yuuka/);
  } finally {
    cleanup();
  }
});

test("sync-ai-chan-sheets 匹配范围隔离与非 JPEG 后缀拒绝（F-47f873a708c5 & F-4ea95b762b32）", () => {
  const sourceRoot = "/tmp/claude-sheets-cache";
  const files = [
    "/tmp/claude-sheets-cache/other/unknown_sheet.png",
    "/tmp/claude-sheets-cache/sub/deepseek_v2.png",
  ];
  assert.equal(findSourceForKey(files, sourceRoot, "claude", ["克劳德"]), undefined);
  assert.equal(
    findSourceForKey(files, sourceRoot, "deepseek", ["鲸鱼娘"]),
    "/tmp/claude-sheets-cache/sub/deepseek_v2.png",
  );

  assert.doesNotThrow(() => assertJpegCardFilename("claude.jpg"));
  assert.doesNotThrow(() => assertJpegCardFilename("claude.JPEG"));
  assert.throws(() => assertJpegCardFilename("claude.png"), /\.jpg\/\.jpeg/);
});
