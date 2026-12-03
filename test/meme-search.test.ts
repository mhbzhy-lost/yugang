import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recentMemeFiles, recordMemeSent } from "../src/egress/ledger.ts";
import { addMeme, type MemeEntry } from "../src/media/meme-store.ts";
import { pickMemeMatch, searchMemesByMood } from "../src/media/meme-search.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";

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

function makeTempMemeLib(entries: MemeEntry[]): string {
  const root = mkdtempSync(join(tmpdir(), "yg-meme-search-"));
  mkdirSync(join(root, "memes"), { recursive: true });
  writeFileSync(join(root, "memes", "index.json"), JSON.stringify(entries, null, 2));
  return root;
}

function fakeEmbedder(
  mapVec: (text: string) => number[],
  opts?: { modelId?: string; dimensions?: number; onCall?: (texts: readonly string[]) => void; throwErr?: Error },
): EmbeddingClient {
  const modelId = opts?.modelId ?? "test-embed-v1";
  const dimensions = opts?.dimensions ?? 3;
  return {
    modelId,
    dimensions,
    async embedTexts(texts, signal) {
      opts?.onCall?.(texts);
      if (signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (opts?.throwErr) throw opts.throwErr;
      return texts.map((t) => {
        const raw = mapVec(t);
        const norm = Math.hypot(...raw) || 1;
        return new Float32Array(raw.map((x) => x / norm));
      });
    },
    async probe() {
      return { ok: true, dimensions, latencyMs: 1 };
    },
  };
}

// 1x1 PNG 合法字节头，供 addMeme 入库测试
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("addMeme: 入库时对 tags 做大小写无关去重并保留首次写法", async () => {
  const root = mkdtempSync(join(tmpdir(), "yg-meme-add-"));
  mkdirSync(join(root, "inbound"), { recursive: true });
  const src = join(root, "inbound", "t.png");
  writeFileSync(src, TINY_PNG);

  const res = await addMeme({
    mediaRoot: root,
    source: src,
    caption: "测试去重",
    tags: ["无语", " 无语 ", "Q版", "q版", "", " 猫 "],
    now: 1000,
  });
  assert.equal(res.status, "added");
  if (res.status === "added") {
    assert.deepEqual(res.entry.tags, ["无语", "Q版", "猫"]);
  }
});

test("searchMemesByMood: 二级滤空时回退 mood_fallback，一级池为空时返回 empty", async () => {
  const root = makeTempMemeLib([
    { file: "m1.png", caption: "猫猫卖萌", tags: ["卖萌", "猫"], at: 1 },
    { file: "m2.png", caption: "兔兔卖萌", tags: ["卖萌", "兔子"], at: 2 },
  ]);

  const fallback = await searchMemesByMood({
    mediaRoot: root,
    mood: "卖萌",
    tags: ["不存在的标签"],
    random: () => 0,
  });
  assert.equal(fallback.mode, "mood_fallback");
  assert.equal(fallback.entries.length, 2);

  const empty = await searchMemesByMood({
    mediaRoot: root,
    mood: "嘲讽",
    tags: ["冷笑"],
  });
  assert.equal(empty.mode, "empty");
  assert.equal(empty.entries.length, 0);
});

test("searchMemesByMood: 按标签词面未中时走语义向量兜底并受阈值控制", async () => {
  const root = makeTempMemeLib([
    { file: "clap.png", caption: "小猫热烈鼓掌叫好", tags: ["赞同", "猫"], at: 1 },
    { file: "sleep.png", caption: "趴桌睡觉", tags: ["摆烂", "睡觉"], at: 2 },
  ]);

  const embedder = fakeEmbedder((text) => {
    if (text.includes("鼓掌") || text.includes("拍手")) return [1, 0, 0];
    if (text.includes("睡觉")) return [0, 1, 0];
    return [0, 0, 1];
  });

  const hit = await searchMemesByMood({
    mediaRoot: root,
    mood: "按标签",
    tags: ["拍手"],
    embedder,
  });
  assert.equal(hit.mode, "semantic");
  assert.equal(hit.entries[0]?.file, "clap.png");

  const miss = await searchMemesByMood({
    mediaRoot: root,
    mood: "按标签",
    tags: ["毫不相干的宇宙飞船"],
    embedder,
  });
  assert.equal(miss.mode, "empty");
});

test("pickMemeMatch: 空白词不调 embedder、空串 tag 不假命中、近期发送降权", async () => {
  const root = makeTempMemeLib([
    { file: "a.png", caption: "无语1", tags: ["无语", ""], at: 1 },
    { file: "b.png", caption: "无语2", tags: ["无语"], at: 2 },
    { file: "c.png", caption: "无语3", tags: ["无语"], at: 3 },
  ]);

  let embedCalls = 0;
  const embedder = fakeEmbedder(() => [1, 0, 0], {
    onCall: () => {
      embedCalls++;
    },
  });

  assert.equal(await pickMemeMatch({ mediaRoot: root, keyword: "   ", embedder }), undefined);
  assert.equal(embedCalls, 0);

  // 空串 tag 不应匹配无关词
  const noFalseHit = await pickMemeMatch({ mediaRoot: root, keyword: "完全不匹配" });
  assert.equal(noFalseHit, undefined);

  // 近期降权：a、b 刚发过时应优先选未发过的 c
  const unseen = await pickMemeMatch({
    mediaRoot: root,
    keyword: "无语",
    recentFiles: ["a.png", "b.png"],
    random: () => 0,
  });
  assert.equal(unseen?.entry.file, "c.png");
  assert.equal(unseen?.mode, "lexical");

  // 全部都发过时，选最久远的（recentFiles 末尾）
  const oldest = await pickMemeMatch({
    mediaRoot: root,
    keyword: "无语",
    recentFiles: ["c.png", "a.png", "b.png"],
    random: () => 0,
  });
  assert.equal(oldest?.entry.file, "b.png");
});

test("pickMemeMatch: 语义兜底、非 abort 异常 fail-open、外部 abort 上抛与坏 vectors.json 自愈", async () => {
  const root = makeTempMemeLib([
    { file: "cool.png", caption: "戴墨镜自信耍帅", tags: ["得意", "墨镜"], at: 1 },
  ]);
  // 写入损坏的 vectors.json，验证不会抛异常并自动重建
  writeFileSync(join(root, "memes", "vectors.json"), "{broken json!!!");

  const goodEmbedder = fakeEmbedder((text) => (text.includes("墨镜") || text.includes("炫酷") ? [1, 0, 0] : [0, 1, 0]));
  const hit = await pickMemeMatch({ mediaRoot: root, keyword: "炫酷", embedder: goodEmbedder });
  assert.equal(hit?.mode, "semantic");
  assert.equal(hit?.entry.file, "cool.png");

  // 验证 vectors.json 已被重建为合法 JSON
  const saved = JSON.parse(readFileSync(join(root, "memes", "vectors.json"), "utf8")) as { modelId: string; items: Record<string, unknown> };
  assert.equal(saved.modelId, "test-embed-v1");
  assert.ok(saved.items["cool.png"]);

  // 非 abort 异常静默降级
  const failingEmbedder = fakeEmbedder(() => [1, 0, 0], { throwErr: new Error("upstream 503") });
  const degraded = await pickMemeMatch({ mediaRoot: root, keyword: "炫酷", embedder: failingEmbedder });
  assert.equal(degraded, undefined);

  // 外部 signal 已 abort 时原样上抛 AbortError
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => pickMemeMatch({ mediaRoot: root, keyword: "炫酷", embedder: goodEmbedder, signal: ac.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});
