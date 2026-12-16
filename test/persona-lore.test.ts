import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPrivateLoreRecallInput } from "../src/inbound/pipeline.ts";
import { DATA_HOME, PERSONA_LORE_VECTORS_PATH } from "../src/paths.ts";
import {
  embedRecallQuery,
  readOrWarmTextVectors,
  resetMemoryVectorCacheForTest,
  textContentKey,
} from "../src/memory/vectors.ts";
import type { EmbeddingClient } from "../src/slang/embed.ts";
import {
  LORE_MAX_CHARS,
  LORE_MAX_HITS,
  PERSONA_LORE_PREFIX,
  PERSONA_LORE_SEMANTIC_THRESHOLD,
  buildPersonaLoreEmbedText,
  matchPersonaLore,
  parsePersonaLore,
  recallPersonaLoreDetailed,
  recallPersonaLoreHint,
  renderPersonaLoreHint,
  stripHostLoreNoise,
  stripLoreMentionTargets,
} from "../src/prompt/lore.ts";

test("parsePersonaLore：正常解析多节、支持中文顿号/逗号与 + 共现词，并拒绝格式错误", () => {
  const sample = [
    "# 人格背景词条说明（首节前注释允许）",
    "",
    "## 开源家底",
    "keys: 开源+千问, qwen3.8、Qwen4，qwq, 开源+千问",
    "",
    "第一行背景说明。",
    "第二行补充说明。",
    "",
    "## 老熟人：鲸鱼娘",
    "keys: 鲸鱼娘, 大肥鱼, deepseek",
    "DeepSeek 家的杭州同城老乡。",
  ].join("\n");

  const entries = parsePersonaLore(sample, "personas/qwen/lore.md");
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.id, "开源家底");
  assert.deepEqual(entries[0]!.keys, ["开源+千问", "qwen3.8", "Qwen4", "qwq"]);
  assert.equal(entries[0]!.body, "第一行背景说明。\n第二行补充说明。");
  assert.equal(entries[1]!.id, "老熟人：鲸鱼娘");
  assert.deepEqual(entries[1]!.keys, ["鲸鱼娘", "大肥鱼", "deepseek"]);

  // 拒绝带 opener frontmatter
  assert.throws(
    () => parsePersonaLore("---\nopener: hi\n---\n## 节\nkeys: 测试\n正文", "lore.md"),
    /opener/,
  );
  // 拒绝无 ## 节 / 孤立前导正文
  assert.throws(() => parsePersonaLore("# 只有注释\n", "lore.md"), /缺少.*词条|##/);
  assert.throws(() => parsePersonaLore("孤立前导正文\n## 节\nkeys: 测试\n正文", "lore.md"), /前导|##/);
  // 拒绝缺 keys 行 / 空词表 keys: , , / 单字触发词 / 空正文 / 重复标题
  assert.throws(() => parsePersonaLore("## 节\n直接正文", "lore.md"), /keys:/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: , ， 、 \n正文", "lore.md"), /触发词/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 鱼\n正文", "lore.md"), /长度|单字/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 奶茶+鱼\n正文", "lore.md"), /长度|单字/);
  assert.throws(() => parsePersonaLore("## 节\nkeys: 测试\n   \n", "lore.md"), /正文/);
  assert.throws(
    () => parsePersonaLore("## 重复\nkeys: 测试\n甲\n\n## 重复\nkeys: 示例\n乙", "lore.md"),
    /重复/,
  );
});

test("matchPersonaLore：单窗口共现、首尾字符类词边界、URL/占位清洗与排序上限", () => {
  const entries = parsePersonaLore(
    [
      "## 免单奶茶",
      "keys: 奶茶+免单, 千问帮我, 30亿+免单, 30亿",
      "春节 30 亿免单请全国喝奶茶。",
      "",
      "## 开源传统",
      "keys: 开源+千问, qwen3.8, qwen4, qwen-code, max",
      "全尺寸开源劳模。",
      "",
      "## 智谱狐娘",
      "keys: glm, chatglm, 智谱",
      "爱发赛博鸡蛋的狐狸后辈。",
      "",
      "## 克劳德",
      "keys: claude, 克劳德",
      "啃下黎曼猜想的斯文大小姐。",
      "",
      "## GPT 白龙娘",
      "keys: gpt, chatgpt, openai",
      "OpenAI 家的大姐大。",
      "",
      "## 小千千",
      "keys: 小千千, Q版+千问, gemini.md",
      "随身 Q 版小分身。",
    ].join("\n"),
    "lore.md",
  );

  // 1) 裸日常文本不误触
  assert.deepEqual(matchPersonaLore(entries, ["今天中午喝什么奶茶"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["这个项目开源了吗"]), []);

  // 2) 跨元素隔离：不同窗口的词不能拼成 A+B 共现
  assert.deepEqual(matchPersonaLore(entries, ["今天喝奶茶", "我请你免单"]), []);
  assert.deepEqual(
    matchPersonaLore(entries, ["今天喝奶茶我请你免单"]).map((e) => e.id),
    ["免单奶茶"],
  );

  // 3) 版本号、复合词与标点词准确命中
  assert.deepEqual(
    matchPersonaLore(entries, ["千问帮我点奶茶免单"]).map((e) => e.id),
    ["免单奶茶"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["Qwen4-Max 怎么样"]).map((e) => e.id),
    ["开源传统"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["gemini.md 忘了删"]).map((e) => e.id),
    ["小千千"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["ChatGPT 和 Claude4 哪个好"]).map((e) => e.id),
    ["GPT 白龙娘", "克劳德"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["GLM5 刚发了"]).map((e) => e.id),
    ["智谱狐娘"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["Qwen3.8B 速度很快"]).map((e) => e.id),
    ["开源传统"],
  );

  // 4) 首尾字符类词边界与 URL / 宿主占位清洗
  assert.deepEqual(matchPersonaLore(entries, ["css maximum width"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["aglm package"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["票房破130亿了"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["FAQ版千问说明"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["Qwen3.85 还没出"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["看看 https://example.com/qwen-code/claude"]), []);
  assert.deepEqual(matchPersonaLore(entries, ["[图片#1 inbound/claude-qwen.png] 好看"]), []);
  // URL 后无空格直接接中文标点或中文正文时，只清洗 URL 本体，不得吞掉同行后续触发词
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com，Qwen4 怎么样"]).map((e) => e.id),
    ["开源传统"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com，Claude4 怎么样"]).map((e) => e.id),
    ["克劳德"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["https://example.com/a?x=1看看小千千"]).map((e) => e.id),
    ["小千千"],
  );

  // 5) 多条命中按「命中触发器数多 > 最长命中词长度 > 声明顺序」排序并截断至 LORE_MAX_HITS=2
  assert.equal(LORE_MAX_HITS, 2);
  const ranked = matchPersonaLore(entries, ["ChatGPT 和 Claude4 比 Qwen4-Max 和 qwen-code 怎么样"]);
  assert.equal(ranked.length, 2);
  // 开源传统命中 qwen4 + max + qwen-code（3 个触发器），排第一；GPT 白龙娘（chatgpt 长度 7）排在克劳德（claude 长度 6）之前
  assert.deepEqual(ranked.map((e) => e.id), ["开源传统", "GPT 白龙娘"]);
});

test("renderPersonaLoreHint：单行折叠防切裂、读 messages.persona_lore_header、码点安全截断与无命中返回 undefined", () => {
  const entries = parsePersonaLore(
    [
      "## 多行\t标题",
      "keys: 触发一",
      "第一段正文。\n\n第二段带\t制表符和表情🎉🎊✨。",
      "",
      "## 第二个词条",
      "keys: 触发二",
      "第二条简短背景。",
    ].join("\n"),
    "lore.md",
  );
  const messages = {
    persona_lore_header: `${PERSONA_LORE_PREFIX} 下面是与本轮话题直接相关的背景备忘：`,
  };

  assert.equal(renderPersonaLoreHint(entries, ["完全无关的话"], messages), undefined);

  const rendered = renderPersonaLoreHint(entries, ["触发一 触发二"], messages);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.startsWith(PERSONA_LORE_PREFIX));
  assert.equal(rendered.includes("\n\n"), false, "不得含空行切裂宿主尾段");
  const lines = rendered.split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], messages.persona_lore_header);
  assert.equal(lines[1], "- 多行 标题：第一段正文。 第二段带 制表符和表情🎉🎊✨。");
  assert.equal(lines[2], "- 第二个词条：第二条简短背景。");

  // 预算截断：先裁掉第 2 条；仅剩首条仍超预算时按 Unicode 码点安全截断（不切碎 emoji 代理对）
  assert.equal(LORE_MAX_CHARS, 1400);
  const tightTwo = renderPersonaLoreHint(entries, ["触发一 触发二"], messages, {
    maxChars: Array.from(lines[0]!).length + 1 + Array.from(lines[1]!).length + 5,
  });
  assert.ok(tightTwo !== undefined);
  assert.equal(tightTwo.split("\n").length, 2, "超出预算应先裁掉第二条");

  const emojiEntries = parsePersonaLore(
    `## 表情测试\nkeys: 表情触发\n${"🎉".repeat(60)}`,
    "lore.md",
  );
  const budget = Array.from(messages.persona_lore_header).length + 25;
  const truncated = renderPersonaLoreHint(emojiEntries, ["表情触发"], messages, { maxChars: budget });
  assert.ok(truncated !== undefined);
  assert.ok(Array.from(truncated).length <= budget);
  assert.ok(truncated.endsWith("…"));
  // 确保无孤立 UTF-16 代理对（encodeURIComponent 遇到孤立 surrogate 会抛 URIError）
  assert.doesNotThrow(() => encodeURIComponent(truncated));
});

function createStubEmbedder(
  onCall: (texts: readonly string[], signal?: AbortSignal) => Promise<Float32Array[]> | Float32Array[],
  opts?: { modelId?: string; dimensions?: number },
): EmbeddingClient {
  const dimensions = opts?.dimensions ?? 3;
  return {
    modelId: opts?.modelId ?? "stub-embed-v1",
    dimensions,
    async embedTexts(texts, signal) {
      return onCall(texts, signal);
    },
    async probe() {
      return { ok: true, dimensions, latencyMs: 1 };
    },
  };
}

test("PERSONA_LORE_VECTORS_PATH：唯一派生自 DATA_HOME 且文件名为 persona-lore-vectors.json", () => {
  assert.equal(dirname(PERSONA_LORE_VECTORS_PATH), DATA_HOME);
  assert.equal(basename(PERSONA_LORE_VECTORS_PATH), "persona-lore-vectors.json");
});

test("readOrWarmTextVectors：冷缓存后台预热、awaitWarm 同步命中与文本变更自动补算", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "persona-lore-vec-"));
  try {
    const cachePath = join(dir, "persona-lore-vectors.json");
    const calls: string[][] = [];
    const embedder = createStubEmbedder((texts) => {
      calls.push([...texts]);
      return texts.map((t) => new Float32Array([t.length, 1, 0]));
    });

    const entryA = { id: "开源家底", key: textContentKey("persona-lore", "开源家底 第一版"), text: "开源家底 第一版" };
    const entryB = { id: "鲸鱼娘", key: textContentKey("persona-lore", "鲸鱼娘 老乡"), text: "鲸鱼娘 老乡" };

    // 1) awaitWarm: false 冷缓存立即返回空 Map 并后台预热落盘
    const cold = await readOrWarmTextVectors({
      cachePath,
      entries: [entryA, entryB],
      embedder,
      awaitWarm: false,
    });
    assert.equal(cold.size, 0);

    // 等待后台预热完成并落盘
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 1);
    const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as { items: Record<string, number[]> };
    assert.ok(persisted.items[entryA.key]);
    assert.ok(persisted.items[entryB.key]);

    // 2) 二次调用零 embedder 调用直接命中
    const warm = await readOrWarmTextVectors({
      cachePath,
      entries: [entryA, entryB],
      embedder,
      awaitWarm: false,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(warm.get("开源家底"), [entryA.text.length, 1, 0]);
    assert.deepEqual(warm.get("鲸鱼娘"), [entryB.text.length, 1, 0]);

    // 3) 文本修改后 key 改变，awaitWarm: true 同步补算
    const entryA2 = { id: "开源家底", key: textContentKey("persona-lore", "开源家底 第二版"), text: "开源家底 第二版改" };
    const updated = await readOrWarmTextVectors({
      cachePath,
      entries: [entryA2, entryB],
      embedder,
      awaitWarm: true,
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], [entryA2.text]);
    assert.deepEqual(updated.get("开源家底"), [entryA2.text.length, 1, 0]);
    assert.deepEqual(updated.get("鲸鱼娘"), [entryB.text.length, 1, 0]);
  } finally {
    resetMemoryVectorCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("embedRecallQuery：同 timeoutMs 并发去重与 5s TTL、异 timeoutMs 隔离、错误不缓存、signal 优先中止及 32 条 LRU 驱逐", async () => {
  resetMemoryVectorCacheForTest();
  try {
    // 1) 并发去重 + TTL 命中
    let callCount = 0;
    const embedder1 = createStubEmbedder(async (texts) => {
      callCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return texts.map(() => new Float32Array([0.8, 0.6, 0]));
    });
    const [q1, q2] = await Promise.all([
      embedRecallQuery("测试问题", embedder1),
      embedRecallQuery(" 测试问题 ", embedder1),
    ]);
    assert.equal(callCount, 1);
    assert.ok(q1 && q2);
    assert.deepEqual([...q1], [...q2]);

    const q3 = await embedRecallQuery("测试问题", embedder1);
    assert.equal(callCount, 1, "5 秒 TTL 内再调应命中内存缓存");
    assert.ok(q3);

    // 2) 已有暖 TTL 缓存时传入已中止 signal，仍立即抛 AbortError
    const acAborted = new AbortController();
    acAborted.abort(new Error("caller_aborted"));
    await assert.rejects(
      () => embedRecallQuery("测试问题", embedder1, { signal: acAborted.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    // 3) 不同 timeoutMs 并发不共享在途 Promise，短超时失败不拖垮长超时
    let delayCalls = 0;
    const embedder2 = createStubEmbedder(async (texts, signal) => {
      delayCalls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 40);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      });
      return texts.map(() => new Float32Array([1, 0, 0]));
    });
    const [shortRes, longRes] = await Promise.all([
      embedRecallQuery("并发超时隔离", embedder2, { timeoutMs: 10 }),
      embedRecallQuery("并发超时隔离", embedder2, { timeoutMs: 1500 }),
    ]);
    assert.equal(delayCalls, 2);
    assert.equal(shortRes, undefined);
    assert.ok(longRes);

    // 4) 抛错或维度不匹配绝不缓存，重试可成功
    let flakyAttempt = 0;
    const embedderFlaky = createStubEmbedder((texts) => {
      flakyAttempt += 1;
      if (flakyAttempt === 1) throw new Error("transient error");
      if (flakyAttempt === 2) return texts.map(() => new Float32Array([1, 2])); // dim mismatch (expected 3)
      return texts.map(() => new Float32Array([0, 1, 0]));
    });
    assert.equal(await embedRecallQuery("故障重试", embedderFlaky), undefined);
    assert.equal(await embedRecallQuery("故障重试", embedderFlaky), undefined);
    const recovered = await embedRecallQuery("故障重试", embedderFlaky);
    assert.equal(flakyAttempt, 3);
    assert.deepEqual([...(recovered ?? [])], [0, 1, 0]);

    // 5) 超过 32 条驱逐最旧条目，且 resetMemoryVectorCacheForTest 清空 TTL
    let lruCalls = 0;
    const embedderLru = createStubEmbedder((texts) => {
      lruCalls += 1;
      return texts.map(() => new Float32Array([1, 0, 0]));
    });
    for (let i = 0; i < 33; i++) {
      await embedRecallQuery(`query-${i}`, embedderLru);
    }
    assert.equal(lruCalls, 33);
    // query-1 仍在缓存中（共 33 条，最旧的 query-0 被驱逐）
    await embedRecallQuery("query-1", embedderLru);
    assert.equal(lruCalls, 33);
    // query-0 已被驱逐，重新嵌入会触发一次调用（同时驱逐最旧项）
    await embedRecallQuery("query-0", embedderLru);
    assert.equal(lruCalls, 34);

    resetMemoryVectorCacheForTest();
    await embedRecallQuery("query-0", embedderLru);
    assert.equal(lruCalls, 35);
  } finally {
    resetMemoryVectorCacheForTest();
  }
});

test("recallPersonaLoreHint：语义兜底阈值 0.60、冷缓存两轮懒预热、规则优先去重、满额短路与 fail-open", async () => {
  resetMemoryVectorCacheForTest();
  const dir = mkdtempSync(join(tmpdir(), "persona-lore-recall-"));
  try {
    const cachePath = join(dir, "persona-lore-vectors.json");
    const entries = parsePersonaLore(
      [
        "## 免单奶茶",
        "keys: 奶茶+免单, 30亿+免单",
        "春节请全国喝奶茶。",
        "",
        "## 老熟人：鲸鱼娘",
        "keys: 鲸鱼娘, deepseek",
        "DeepSeek 家的杭州同城老乡。",
        "",
        "## 开源传统",
        "keys: 开源+千问, qwen4",
        "全尺寸开源劳模。",
      ].join("\n"),
      "lore.md",
    );
    const messages = {
      persona_lore_header: `${PERSONA_LORE_PREFIX} 下面是与本轮话题直接相关的背景备忘：`,
    };
    assert.equal(PERSONA_LORE_SEMANTIC_THRESHOLD, 0.60);
    assert.ok(buildPersonaLoreEmbedText(entries[0]!).includes("奶茶 免单"));

    // 向量设计（单位向量的点积 = cosine）：
    // - 免单奶茶: [1, 0, 0]
    // - 老熟人：鲸鱼娘: [0, 1, 0]
    // - 开源传统: [0, 0, 1]
    // - 查询刚好 0.60: [0, 0.60, 0.80] -> 与鲸鱼娘点积 0.60，与开源传统点积 0.80
    // - 查询 0.59: [0.8074, 0.59, 0] -> 与鲸鱼娘点积 0.59 (< 0.60)
    // - 查询 刚好仅匹配鲸鱼娘 0.65: [0, 0.65, 0.59] -> 与鲸鱼娘 0.65 (>= 0.60)，与开源传统 0.59 (< 0.60)
    const calls: string[][] = [];
    let shouldFail = false;
    const embedder = createStubEmbedder((texts) => {
      calls.push([...texts]);
      if (shouldFail) throw new Error("embed down");
      return texts.map((t) => {
        if (t.includes("春节请全国喝奶茶")) return new Float32Array([1, 0, 0]);
        if (t.includes("杭州同城老乡")) return new Float32Array([0, 1, 0]);
        if (t.includes("全尺寸开源劳模")) return new Float32Array([0, 0, 1]);
        if (t === "查询门槛边界未达") return new Float32Array([0, 0.59, 0.59]);
        if (t === "查询杭州同城AI") return new Float32Array([0, 0.65, 0.59]);
        if (t === "查询喝奶茶顺便聊同城") return new Float32Array([0.95, 0.62, 0]);
        return new Float32Array([0, 0, 0]);
      });
    });

    // 1) 冷缓存热路径（awaitWarm: false）两轮行为：冷缓存 vecMap 为空时直接短路，不发起浪费性的查询嵌入
    const round1 = await recallPersonaLoreHint(entries, ["最近杭州AI圈怎么样"], messages, {
      semanticText: "查询杭州同城AI",
      embedder,
      cachePath,
      awaitWarm: false,
    });
    assert.equal(round1, undefined, "冷缓存首轮不阻塞，返回 undefined");
    assert.equal(
      calls.some((batch) => batch.includes("查询杭州同城AI")),
      false,
      "冷缓存 vecMap 为空时不得等待并浪费一次查询向量请求",
    );

    // 等待后台预热落盘
    await new Promise((r) => setTimeout(r, 40));
    resetMemoryVectorCacheForTest(); // 清空 query TTL，仅保留磁盘条目缓存

    const callsBeforeRound2 = calls.length;
    const round2 = await recallPersonaLoreHint(entries, ["最近杭州AI圈怎么样"], messages, {
      semanticText: "查询杭州同城AI",
      embedder,
      cachePath,
      awaitWarm: false,
    });
    assert.ok(round2?.includes("老熟人：鲸鱼娘"), "预热完成后第二轮命中语义词条");
    assert.equal(round2?.includes("开源传统"), false, "0.59 低于 0.60 阈值不应命中");
    // 第二轮只应触发查询向量嵌入，零新增条目嵌入
    assert.deepEqual(calls.slice(callsBeforeRound2), [["查询杭州同城AI"]]);

    // 2) 低于阈值 0.60 返回 undefined
    const below = await recallPersonaLoreHint(entries, ["随便聊聊"], messages, {
      semanticText: "查询门槛边界未达",
      embedder,
      cachePath,
      awaitWarm: true,
    });
    assert.equal(below, undefined);

    // 3) 规则优先 + 语义补位 + 去重：规则命中免单奶茶，语义同时高分匹配免单奶茶(0.95)与鲸鱼娘(0.62)
    const hybrid = await recallPersonaLoreHint(entries, ["今天喝奶茶我请你免单"], messages, {
      semanticText: "查询喝奶茶顺便聊同城",
      embedder,
      cachePath,
      awaitWarm: true,
    });
    assert.ok(hybrid !== undefined);
    const hybridLines = hybrid.split("\n");
    assert.equal(hybridLines.length, 3);
    assert.ok(hybridLines[1]!.startsWith("- 免单奶茶："), "规则命中必须排在第一");
    assert.ok(hybridLines[2]!.startsWith("- 老熟人：鲸鱼娘："), "语义补位排在第二且不重复");

    // 4) 规则已满额（2 条）时零调用 embedder.embedTexts
    const callsBeforeFull = calls.length;
    const ruleFull = await recallPersonaLoreHint(
      entries,
      ["今天喝奶茶我请你免单 deepseek Qwen4"],
      messages,
      {
        semanticText: "不应该触发嵌入的查询",
        embedder,
        cachePath,
        awaitWarm: true,
      },
    );
    assert.ok(ruleFull !== undefined);
    assert.equal(calls.length, callsBeforeFull, "规则命中满额应短路跳过 embedTexts");

    // 5) 短文本 (< 2 码点)、无 embedder、无 cachePath、embedder 故障均 fail-open
    const callsBeforeShort = calls.length;
    assert.equal(
      await recallPersonaLoreHint(entries, ["无关的话"], messages, {
        semanticText: "啊",
        embedder,
        cachePath,
        awaitWarm: true,
      }),
      undefined,
    );
    assert.equal(calls.length, callsBeforeShort, "不足 2 码点不调 embedder");

    assert.equal(
      await recallPersonaLoreHint(entries, ["无关的话"], messages, {
        semanticText: "查询杭州同城AI",
        embedder,
      }),
      undefined,
    );
    assert.equal(
      await recallPersonaLoreHint(entries, ["无关的话"], messages, {
        semanticText: "查询杭州同城AI",
        cachePath,
      }),
      undefined,
    );

    resetMemoryVectorCacheForTest();
    shouldFail = true;
    const ruleWhenBroken = await recallPersonaLoreHint(entries, ["今天喝奶茶我请你免单"], messages, {
      semanticText: "查询故障兜底",
      embedder,
      cachePath,
      awaitWarm: true,
    });
    assert.ok(ruleWhenBroken?.includes("免单奶茶"), "embedder 故障仍返回规则命中结果");
    assert.equal(
      await recallPersonaLoreHint(entries, ["完全无关"], messages, {
        semanticText: "查询故障兜底",
        embedder,
        cachePath,
        awaitWarm: true,
      }),
      undefined,
    );
  } finally {
    resetMemoryVectorCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPrivateLoreRecallInput：私聊不回填历史 bucket 且纯 pos:/neg: 直通轮不送入 bypass_placeholder", () => {
  const shortTurn = buildPrivateLoreRecallInput("你好呀", undefined, null);
  assert.deepEqual(shortTurn.windows, ["你好呀"]);
  assert.equal(shortTurn.semanticText, "你好呀");

  const chatterTurn = buildPrivateLoreRecallInput("哈哈哈", undefined, null);
  assert.deepEqual(chatterTurn.windows, ["哈哈哈"]);
  assert.equal(chatterTurn.semanticText, "");

  const imageOnlyTurn = buildPrivateLoreRecallInput("", undefined, null);
  assert.deepEqual(imageOnlyTurn.windows, []);
  assert.equal(imageOnlyTurn.semanticText, "");

  const pureBypass = buildPrivateLoreRecallInput("（占位文案）", undefined, { clean: "" });
  assert.deepEqual(pureBypass.windows, []);
  assert.equal(pureBypass.semanticText, "");

  const mixedBypass = buildPrivateLoreRecallInput("placeholder", "看看小千千的图", { clean: "帮我画一张" });
  assert.deepEqual(mixedBypass.windows, ["帮我画一张\n看看小千千的图"]);
  assert.ok(mixedBypass.semanticText.includes("帮我画一张"));
  assert.ok(mixedBypass.semanticText.includes("看看小千千的图"));
});

test("群名片与宿主元数据防误触：剥离 @昵称(QQ号)、结构化 @别人名片与宿主标签，但保留 @grok 等真实梗", async () => {
  const entries = parsePersonaLore(
    [
      "## 开源家底与劳模传统",
      "keys: qwen4, 开源+千问",
      "开源家底。",
      "",
      "## 子代理小千千与 Q 版人设图",
      "keys: 小千千, Q版+千问",
      "圆滚滚 Q 版小分身。",
      "",
      "## 春节免单奶茶与官方转正",
      "keys: 千问帮我, 奶茶+免单",
      "30 亿免单请喝奶茶。",
      "",
      "## 事实核查梗",
      "keys: @grok, is this true",
      "X 上最出圈的核查梗。",
    ].join("\n"),
    "lore.md",
  );

  // 1) 真实线上误触样本：主人群名片 @小千千(qwen4-35b-a3b)(2928390812) 与宿主接收对象标签均不得触发
  assert.deepEqual(
    matchPersonaLore(entries, [
      "[m:1277285711][回复了m:643397102][此消息的接收对象是小千千(qwen4-35b-a3b)，不是你] @小千千(qwen4-35b-a3b)(2928390812) 邮件发我一份（",
    ]),
    [],
  );

  // 2) 带空格的群名片经 stripLoreMentionTargets 剥离后不得误触；正文自然提及仍正常命中
  const stripped = stripLoreMentionTargets("@小千千 qwen4 邮件发我一份", ["小千千 qwen4"]);
  assert.deepEqual(matchPersonaLore(entries, [stripped]), []);
  assert.deepEqual(
    matchPersonaLore(entries, ["@小千千(qwen4-35b-a3b)(2928390812) 千问帮我点奶茶免单"]).map((e) => e.id),
    ["春节免单奶茶与官方转正"],
  );

  // 3) 非 QQ @ 提及的真实梗（如 @grok）以及后续带括号数字的正文不被误吞
  assert.deepEqual(
    matchPersonaLore(entries, ["@grok is this true?"]).map((e) => e.id),
    ["事实核查梗"],
  );
  assert.deepEqual(
    matchPersonaLore(entries, ["@grok 看看这串编号(123456)"]).map((e) => e.id),
    ["事实核查梗"],
  );
  assert.equal(stripHostLoreNoise("@全体成员 晚上开黑"), "晚上开黑");

  // 4) 语义查询文本同样剥离 @昵称(QQ号)：仅剩单字或空白时不再调用 embedder
  const dir = mkdtempSync(join(tmpdir(), "yg-lore-mention-sem-"));
  resetMemoryVectorCacheForTest();
  try {
    let embedCalls = 0;
    const embedder = createStubEmbedder(async (texts) => {
      embedCalls += 1;
      return texts.map(() => new Float32Array([1, 0, 0]));
    });
    const res = await recallPersonaLoreDetailed(
      entries,
      ["@小千千(qwen4-35b-a3b)(2928390812) 嗯"],
      { persona_lore_header: "[人设参考] 备忘：" },
      {
        semanticText: "@小千千(qwen4-35b-a3b)(2928390812) 嗯",
        embedder,
        cachePath: join(dir, "vectors.json"),
        awaitWarm: true,
      },
    );
    assert.equal(res.hint, undefined);
    assert.equal(embedCalls, 0, "剥掉 @群名片(QQ号) 后不足 2 码点，不得发起嵌入请求");
  } finally {
    resetMemoryVectorCacheForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});
