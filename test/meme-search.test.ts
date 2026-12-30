import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { recentMemeFiles, recordMemeSent } from "../src/egress/ledger.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { addMeme, type MemeEntry } from "../src/media/meme-store.ts";
import { pickMemeMatch, searchMemesByMood } from "../src/media/meme-search.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayMemeTool } from "../src/tools/say_meme/tool.ts";
import { createSayMediaTool } from "../src/tools/say_media/tool.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";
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

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPT_ROOT = join(REPO_ROOT, "prompt");
const TOOL_ROOT = join(REPO_ROOT, "src", "tools");

function makeToolEnv(mediaRoot: string, opts?: { memeEmbedder?: EmbeddingClient; now?: () => number; memeCooldownMs?: number }) {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const deps: ToolPackageDeps = {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
    chatKeyOf: () => "qq:group:1",
    now: opts?.now ?? (() => 10_000),
    memeCooldownMs: opts?.memeCooldownMs ?? 0,
    ...(opts?.memeEmbedder ? { memeEmbedder: opts.memeEmbedder } : {}),
  };
  return { prompts, manifests, deps };
}

function makeFakeApi(conversationId: string, round: string, callId = "c1") {
  const queued: unknown[] = [];
  return {
    queued,
    api: {
      conversationId,
      callId,
      async snapshot() {
        return { run: { inputs: [round] } };
      },
      async commit(change: (tx: { appendEntry: () => Promise<void>; doc: () => Promise<{ queue: unknown[] }> }) => Promise<void>) {
        await change({
          async appendEntry() {},
          async doc() {
            return { queue: queued };
          },
        });
      },
    },
  };
}

test("say_meme/TOOL.md 包含 prompt/meme-tags.md 全部 13 个一级情绪词", () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  const guide = manifests.get("say_meme")!.guide;
  for (const mood of prompts.memeTags) {
    assert.ok(guide.includes(mood), `say_meme/TOOL.md 缺少一级情绪词：${mood}`);
  }
});

test("say_meme & say_media: 发图回执附 caption、语义兜底、近期降权与 say_media 闭环记账", async () => {
  const root = makeTempMemeLib([
    { file: "m1.png", caption: "猫猫摊手无语", tags: ["无语", "猫"], at: 1 },
    { file: "m2.png", caption: "企鹅沉默无语", tags: ["无语", "企鹅"], at: 2 },
    { file: "m3.png", caption: "小猫热烈鼓掌", tags: ["赞同", "猫"], at: 3 },
  ]);
  for (const f of ["m1.png", "m2.png", "m3.png"]) {
    writeFileSync(join(root, "memes", f), TINY_PNG);
  }
  const embedder = fakeEmbedder((text) => (text.includes("鼓掌") || text.includes("拍手") ? [1, 0, 0] : [0, 1, 0]));
  let tick = 10_000;
  const { manifests, deps } = makeToolEnv(root, { memeEmbedder: embedder, now: () => (tick += 1000), memeCooldownMs: 0 });
  const sayMeme = createSayMemeTool(manifests.get("say_meme")!, deps)!;
  const sayMedia = createSayMediaTool(manifests.get("say_media")!, deps)!;
  const conv = `conv-say-meme-${Date.now()}`;

  // 1) say_meme 词面命中：回执应附 caption，且写入 recentMemeFiles
  const first = await (sayMeme as unknown as { execute: Function }).execute(
    { meme: "无语" },
    makeFakeApi(conv, "r1", "c1").api,
    {},
  );
  const firstText = first.output[0].text as string;
  assert.match(firstText, /已发到群里（.*无语.*）/);
  const sent1 = recentMemeFiles(conv)[0];
  assert.ok(sent1 === "m1.png" || sent1 === "m2.png");

  // 2) 再发一次同词「无语」：近期降权应挑另一张
  const second = await (sayMeme as unknown as { execute: Function }).execute(
    { meme: "无语" },
    makeFakeApi(conv, "r2", "c2").api,
    {},
  );
  const sent2 = recentMemeFiles(conv)[0];
  assert.notEqual(sent2, sent1);
  assert.match(second.output[0].text as string, /已发到群里（.*无语.*）/);

  // 3) 词面未中但语义命中：say_meme("拍手") 命中 m3.png 并返回其 caption
  const sem = await (sayMeme as unknown as { execute: Function }).execute(
    { meme: "拍手" },
    makeFakeApi(conv, "r3", "c3").api,
    {},
  );
  assert.match(sem.output[0].text as string, /小猫热烈鼓掌/);
  assert.equal(recentMemeFiles(conv)[0], "m3.png");

  // 4) say_media 发送 memes/m1.png 时也应同步记入 recentMemeFiles；非 memes/ 路径不记账
  await (sayMedia as unknown as { execute: Function }).execute(
    { media: "memes/m1.png" },
    makeFakeApi(conv, "r4", "c4").api,
    {},
  );
  assert.equal(recentMemeFiles(conv)[0], "m1.png");

  mkdirSync(join(root, "inbound"), { recursive: true });
  writeFileSync(join(root, "inbound", "other.png"), TINY_PNG);
  await (sayMedia as unknown as { execute: Function }).execute(
    { media: "inbound/other.png" },
    makeFakeApi(conv, "r5", "c5").api,
    {},
  );
  assert.equal(recentMemeFiles(conv)[0], "m1.png");
});

test("meme-search: 按批 checkpoint 落盘、维度变更重建、孤儿清理与单条坏缓存自愈", async () => {
  const entries: MemeEntry[] = Array.from({ length: 12 }, (_, i) => ({
    file: `f${i}.png`,
    caption: `表情说明${i}`,
    tags: ["开心"],
    at: i + 1,
  }));
  const root = makeTempMemeLib(entries);

  // 第 1 批（10 条）成功，第 2 批（2 条）模拟超时抛错：第 1 批结果应已 checkpoint 落盘
  let batchNo = 0;
  const partialEmbedder: EmbeddingClient = {
    modelId: "m-v1",
    dimensions: 3,
    async embedTexts(texts) {
      if (texts.length === 1) return [new Float32Array([1, 0, 0])];
      batchNo++;
      if (batchNo >= 2) throw new Error("timeout on batch 2");
      return texts.map(() => new Float32Array([1, 0, 0]));
    },
    async probe() {
      return { ok: true, dimensions: 3, latencyMs: 1 };
    },
  };
  const firstTry = await pickMemeMatch({ mediaRoot: root, keyword: "完全不匹配词面", embedder: partialEmbedder });
  assert.equal(firstTry, undefined);
  const checkpointed = JSON.parse(readFileSync(join(root, "memes", "vectors.json"), "utf8")) as {
    items: Record<string, unknown>;
  };
  assert.equal(Object.keys(checkpointed.items).length, 10, "首批 10 条应已 checkpoint 落盘");

  // 切换模型维度（3→4）且写入孤儿 key + 单条 vec:null：应重建并清理孤儿
  writeFileSync(
    join(root, "memes", "vectors.json"),
    JSON.stringify({
      version: 1,
      modelId: "m-v2",
      dimensions: 4,
      items: {
        "gone.png": { hash: "old", vec: [1, 0, 0, 0] },
        "f0.png": { hash: "bad", vec: null },
      },
    }),
  );
  const embedV2 = fakeEmbedder(() => [1, 0, 0, 0], { modelId: "m-v2", dimensions: 4 });
  const rebuilt = await pickMemeMatch({ mediaRoot: root, keyword: "完全不匹配词面", embedder: embedV2 });
  assert.equal(rebuilt?.mode, "semantic");
  const savedV2 = JSON.parse(readFileSync(join(root, "memes", "vectors.json"), "utf8")) as {
    modelId: string;
    dimensions: number;
    items: Record<string, { vec: number[] }>;
  };
  assert.equal(savedV2.modelId, "m-v2");
  assert.equal(savedV2.dimensions, 4);
  assert.equal(savedV2.items["gone.png"], undefined);
  assert.equal(savedV2.items["f0.png"]?.vec.length, 4);
});

// =====================================================================================
// pickMemeMatch：「一级词 + 自由词」钉住一级情绪池选图（池内词面 → 池内语义 → 池内避重随机）
// =====================================================================================

/** 一级情绪词唯一事实源（prompt/meme-tags.md），测试不自造词表。 */
const MOODS = loadPrompts(PROMPT_ROOT).memeTags;

/**
 * 固定夹具：尴尬池两张（p1 带「捂脸」）+ 池外一张（无语档、同样带「捂脸」）。
 * 池外 out.png 在词面与语义上都比池内更能打，用来验证「绝不越池」。
 */
function makeMoodPoolLib(): string {
  return makeTempMemeLib([
    { file: "p1.png", caption: "捂脸尴尬", tags: ["尴尬", "捂脸"], at: 1 },
    { file: "p2.png", caption: "尴尬地挠头冒汗", tags: ["尴尬"], at: 2 },
    { file: "out.png", caption: "捂脸无语", tags: ["无语", "捂脸"], at: 3 },
  ]);
}

/**
 * 语义夹具：查询「掩面」与池外 out.png 最贴（sim 1.0），池内 p1 次之（0.9），p2 再次（0.6）。
 * 全库语义会选 out.png；钉池后只能在 p1 / p2 里选，且语义最贴的是 p1。
 */
function makeMaskEmbedder(onTexts?: (texts: readonly string[]) => void): EmbeddingClient {
  return fakeEmbedder(
    (text) => {
      if (text === "掩面" || text.includes("无语")) return [1, 0, 0];
      if (text.includes("捂脸")) return [0.9, 0.436, 0];
      if (text.includes("挠头")) return [0.6, 0.8, 0];
      return [0, 0, 1];
    },
    { onCall: onTexts },
  );
}

test("pickMemeMatch 一级词 + 自由词：池内词面命中走 lexical，且不调 embedder", async () => {
  const root = makeMoodPoolLib();
  let embedCalls = 0;
  const embedder = makeMaskEmbedder(() => {
    embedCalls++;
  });

  const hit = await pickMemeMatch({ mediaRoot: root, keyword: "尴尬 捂脸", embedder, primaryMoods: MOODS, random: () => 0 });
  assert.equal(hit?.entry.file, "p1.png");
  assert.equal(hit?.mode, "lexical");
  assert.equal(embedCalls, 0, "池内词面已命中，不该白发远端 embedding");
});

test("pickMemeMatch 一级词 + 自由词字面未中：钉在一级情绪池内走 semanticSearchPool，绝不越池选到池外更高分的图", async () => {
  const root = makeMoodPoolLib();
  const seenTexts: string[] = [];
  const embedder = makeMaskEmbedder((texts) => {
    seenTexts.push(...texts);
  });

  // 修复前：全库词面打分里一级词「尴尬」+2 直接截胡（p1/p2 平分盲抽），语义兜底永远不触发
  const hit = await pickMemeMatch({ mediaRoot: root, keyword: "尴尬 掩面", embedder, primaryMoods: MOODS, random: () => 0 });
  assert.equal(hit?.entry.file, "p1.png", "应在尴尬池内选出语义最贴的 p1，而不是池外 sim 更高的 out.png");
  assert.equal(hit?.mode, "semantic");
  assert.ok(seenTexts.includes("掩面"), "语义查询只送自由词");
  assert.ok(!seenTexts.includes("尴尬 掩面"), "一级词不混进池内语义查询");
  const embedCallsBefore = seenTexts.length;

  // 对照：不传 primaryMoods 走旧路径，同一关键词被全库词面（一级词 +2）截胡，根本不进语义
  const legacy = await pickMemeMatch({ mediaRoot: root, keyword: "尴尬 掩面", embedder, random: () => 0 });
  assert.equal(legacy?.mode, "lexical");
  assert.equal(seenTexts.length, embedCallsBefore, "旧路径不调 embedder");

  // 对照：关键词不含一级词时不受池约束，全库语义会选到池外 out.png——证明钉池确实改变了选图范围
  const full = await pickMemeMatch({ mediaRoot: root, keyword: "掩面", embedder, primaryMoods: MOODS, random: () => 0 });
  assert.equal(full?.entry.file, "out.png");
  assert.equal(full?.mode, "semantic");
});

test("pickMemeMatch 一级词 + 自由词：无 embedder 或池内语义未达阈值时，兜底在一级情绪池内避重随机而非 nomatch / 越池", async () => {
  // a) 无 embedder：自由词「捂脸」只在池外 out.png 字面命中，也不许越池；池内按近期避重选
  const rootA = makeTempMemeLib([
    { file: "p1.png", caption: "尴尬地挠头", tags: ["尴尬"], at: 1 },
    { file: "p2.png", caption: "尴尬冒汗", tags: ["尴尬"], at: 2 },
    { file: "out.png", caption: "捂脸无语", tags: ["无语", "捂脸"], at: 3 },
  ]);
  const a = await pickMemeMatch({
    mediaRoot: rootA,
    keyword: "尴尬 捂脸",
    primaryMoods: MOODS,
    recentFiles: ["p1.png"],
    random: () => 0,
  });
  assert.equal(a?.entry.file, "p2.png", "p1 刚发过，池内避重选 p2；池外字面命中的 out.png 不入选");
  assert.equal(a?.mode, "lexical");
  // 对照旧路径：全库词面把 out.png（+2）与 p1/p2（+2）拉平，会越池选到 out.png
  const legacyA = await pickMemeMatch({ mediaRoot: rootA, keyword: "尴尬 捂脸", recentFiles: ["p1.png"], random: () => 0 });
  assert.equal(legacyA?.entry.file, "out.png");

  // b) 有 embedder 但池内语义全部低于阈值：确实尝试过语义，仍兜底在池内避重随机，mode lexical
  const rootB = makeMoodPoolLib();
  let embedCalls = 0;
  const orthogonal = fakeEmbedder(
    (text) => (text === "飞船" ? [1, 0, 0] : [0, 1, 0]),
    {
      onCall: () => {
        embedCalls++;
      },
    },
  );
  const b = await pickMemeMatch({
    mediaRoot: rootB,
    keyword: "尴尬 飞船",
    embedder: orthogonal,
    primaryMoods: MOODS,
    recentFiles: ["p1.png"],
    random: () => 0,
  });
  assert.equal(b?.entry.file, "p2.png");
  assert.equal(b?.mode, "lexical");
  assert.ok(embedCalls > 0, "确实尝试过池内语义兜底");
});

test("pickMemeMatch：不传 primaryMoods / 无一级词 / 无自由词 / 该一级词库存为空时完全沿用全库旧逻辑", async () => {
  const root = makeMoodPoolLib();
  let embedCalls = 0;
  const embedder = makeMaskEmbedder(() => {
    embedCalls++;
  });

  // 不传 primaryMoods：「无语」全库词面命中，out.png 是唯一无语档
  const noMoods = await pickMemeMatch({ mediaRoot: root, keyword: "无语", random: () => 0 });
  assert.equal(noMoods?.entry.file, "out.png");
  assert.equal(noMoods?.mode, "lexical");

  // 传了 primaryMoods 但关键词不含一级词：「捂脸」全库词面，p1 与 out 同分，按近期避重选 p1（不看池）
  const freeOnly = await pickMemeMatch({
    mediaRoot: root,
    keyword: "捂脸",
    primaryMoods: MOODS,
    recentFiles: ["out.png"],
    random: () => 0,
  });
  assert.equal(freeOnly?.entry.file, "p1.png");
  assert.equal(freeOnly?.mode, "lexical");

  // 只有一级词、无自由词：等同旧逻辑，不进池内语义，不调 embedder
  const moodOnly = await pickMemeMatch({
    mediaRoot: root,
    keyword: "尴尬",
    embedder,
    primaryMoods: MOODS,
    recentFiles: ["p1.png"],
    random: () => 0,
  });
  assert.equal(moodOnly?.entry.file, "p2.png");
  assert.equal(moodOnly?.mode, "lexical");
  assert.equal(embedCalls, 0);

  // 两个一级词、无自由词：同样走全库词面
  const twoMoods = await pickMemeMatch({ mediaRoot: root, keyword: "尴尬 无语", primaryMoods: MOODS, random: () => 0 });
  assert.equal(twoMoods?.mode, "lexical");

  // 该一级词在库里 0 张（嘲讽档空）：池为空，落回全库旧逻辑，自由词「捂脸」仍能全库命中
  const emptyMood = await pickMemeMatch({
    mediaRoot: root,
    keyword: "嘲讽 捂脸",
    primaryMoods: MOODS,
    recentFiles: ["out.png"],
    random: () => 0,
  });
  assert.equal(emptyMood?.entry.file, "p1.png");
  assert.equal(emptyMood?.mode, "lexical");
});

test("pickMemeMatch：primaryMoods 两侧大小写 / 空白折叠后精确匹配，且只认整词不做子串匹配", async () => {
  const root = makeTempMemeLib([
    { file: "x.png", caption: "smile", tags: ["joy"], at: 1 },
    { file: "y.png", caption: "laugh out loud", tags: ["joyful"], at: 2 },
  ]);
  // 「 JOY 」带空白与大写仍精确命中 x.png 的 joy 池（y 的「joyful」是另一个词，不入池）；
  // 自由词 laugh 池内 0 命中、无 embedder → 池内避重仍选 x.png
  const cased = await pickMemeMatch({
    mediaRoot: root,
    keyword: "JOY laugh",
    primaryMoods: [" Joy "],
    random: () => 0,
  });
  assert.equal(cased?.entry.file, "x.png");
  assert.equal(cased?.mode, "lexical");
  // 旧路径对照：全库词面里 y.png（joyful ⊃ joy +2、caption laugh +1 = 3 分）压过 x.png
  const legacy = await pickMemeMatch({ mediaRoot: root, keyword: "JOY laugh", random: () => 0 });
  assert.equal(legacy?.entry.file, "y.png");

  // 「joyful」不是一级词（子串不算精确命中）：不钉池，与不传 primaryMoods 的全库旧逻辑结果一致
  const substring = await pickMemeMatch({
    mediaRoot: root,
    keyword: "joyful laugh",
    primaryMoods: ["joy"],
    random: () => 0,
  });
  const substringLegacy = await pickMemeMatch({ mediaRoot: root, keyword: "joyful laugh", random: () => 0 });
  assert.equal(substring?.entry.file, "y.png");
  assert.deepEqual(substring, substringLegacy);
});

test("say_meme 工具透传 prompts.memeTags：一级词 + 自由词时钉在该情绪池内选图", async () => {
  const root = makeMoodPoolLib();
  for (const f of ["p1.png", "p2.png", "out.png"]) {
    writeFileSync(join(root, "memes", f), TINY_PNG);
  }
  let embedCalls = 0;
  const embedder = makeMaskEmbedder(() => {
    embedCalls++;
  });
  const { manifests, deps } = makeToolEnv(root, { memeEmbedder: embedder });
  const sayMeme = createSayMemeTool(manifests.get("say_meme")!, deps)!;
  const conv = `conv-say-meme-pool-${Date.now()}`;

  // 修复前：「尴尬 掩面」被全库词面里一级词的 +2 截胡，在 p1/p2 间盲抽且从不调 embedder
  const res = await (sayMeme as unknown as { execute: Function }).execute(
    { meme: "尴尬 掩面" },
    makeFakeApi(conv, "r1").api,
    {},
  );
  assert.match(res.output[0].text as string, /已发到群里（捂脸尴尬）/);
  assert.equal(recentMemeFiles(conv)[0], "p1.png");
  assert.ok(embedCalls > 0, "池内词面 0 命中后确实走了语义兜底");
});

test("pickMemeMatch & searchMemesByMood: 词面阶梯打分，精确 tag / 完整命中严格压过短 tag 反向包含", async () => {
  const root = makeTempMemeLib([
    {
      file: "fox-whale.jpg",
      caption: "蓝紫长发狐狸耳朵女仆「狐狸鲸」，开心张嘴笑",
      tags: ["卖萌", "开心", "狐狸", "鲸鱼", "女仆"],
      at: 1,
    },
    {
      file: "fox-bow.gif",
      caption: "狐狸角色鞠躬致意的可爱表情",
      tags: ["卖萌", "狐狸", "致意"],
      at: 2,
    },
    {
      file: "boil-water.gif",
      caption: "粉发狐耳少女拿水壶往红白狐狸面具嘴里倒开水，正版「狐狸嘴里倒开水」恶作剧梗",
      tags: ["调侃", "狐狸", "倒开水", "狐狸嘴里倒开水"],
      at: 3,
    },
  ]);

  // 即使随机值变化、甚至 boil-water 刚发过，精确 tag 命中也必须严格压过只含短 tag「狐狸」的图
  for (const r of [0, 0.25, 0.5, 0.99]) {
    const hit = await pickMemeMatch({
      mediaRoot: root,
      keyword: "狐狸嘴里倒开水",
      recentFiles: ["boil-water.gif"],
      random: () => r,
    });
    assert.equal(hit?.entry.file, "boil-water.gif");
    assert.equal(hit?.mode, "lexical");
  }

  // searchMemesByMood 按标签检索同样优先返回精确命中
  const byMood = await searchMemesByMood({
    mediaRoot: root,
    mood: "按标签",
    tags: ["狐狸嘴里倒开水"],
    random: () => 0,
  });
  assert.equal(byMood.mode, "exact");
  assert.equal(byMood.entries[0]?.file, "boil-water.gif");

  // 阶梯顺序：tag 精确(25) > tag 包含查询词(20) > caption 包含查询词(10) > 短 tag 反向覆盖(1..9)
  const tierRoot = makeTempMemeLib([
    { file: "sub-low.png", caption: "普通图", tags: ["狐狸"], at: 1 },
    { file: "sub-high.png", caption: "普通图", tags: ["狐狸", "倒开水"], at: 2 },
    { file: "sub-overlap.png", caption: "普通图", tags: ["开水", "倒开水"], at: 3 },
    { file: "cap-hit.png", caption: "正版狐狸倒开水名场面", tags: ["调侃"], at: 4 },
    { file: "tag-sup.png", caption: "普通图", tags: ["正版狐狸倒开水"], at: 5 },
  ]);

  // tag 包含查询词(20) > caption 包含查询词(10)
  const t1 = await pickMemeMatch({ mediaRoot: tierRoot, keyword: "狐狸倒开水", random: () => 0 });
  assert.equal(t1?.entry.file, "tag-sup.png");

  // 无 tag 包含查询词时：caption 完整包含(10) > 短 tag 反向覆盖(最高 9)
  const capRoot = makeTempMemeLib([
    { file: "sub-full.png", caption: "普通图", tags: ["狐狸", "倒开水"], at: 1 },
    { file: "cap-hit.png", caption: "正版狐狸倒开水名场面", tags: ["调侃"], at: 2 },
  ]);
  const t2 = await pickMemeMatch({ mediaRoot: capRoot, keyword: "狐狸倒开水", random: () => 0 });
  assert.equal(t2?.entry.file, "cap-hit.png");

  // 均仅短 tag 反向覆盖时：去重覆盖率更高者胜出（5/5 > 3/5 > 2/5，重叠 tag「开水」+「倒开水」不重复加倍）
  const subRoot = makeTempMemeLib([
    { file: "sub-low.png", caption: "普通图", tags: ["狐狸"], at: 1 },
    { file: "sub-overlap.png", caption: "普通图", tags: ["开水", "倒开水"], at: 2 },
    { file: "sub-high.png", caption: "普通图", tags: ["狐狸", "倒开水"], at: 3 },
  ]);
  const t3 = await pickMemeMatch({ mediaRoot: subRoot, keyword: "狐狸倒开水", random: () => 0 });
  assert.equal(t3?.entry.file, "sub-high.png");
});
