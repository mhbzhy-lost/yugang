import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SlangStore } from "../src/slang/store.ts";
import { l2Normalize, type EmbeddingClient } from "../src/slang/embed.ts";
import { importWikiDataset, type RawWikiMeme } from "../src/slang/wiki-import.ts";
import {
  DEFAULT_MOEGIRL_API,
  DEFAULT_MOEGIRL_CATEGORIES,
  cleanMoegirlWikitext,
  fetchMoegirlDataset,
} from "../src/slang/moegirl.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "yg-slang-moegirl-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const REALISTIC_WIKITEXT = [
  "{{用梗适度|请适度玩梗}}",
  "{{消歧义|此处指网络梗}}",
  "<!-- 隐藏注释不应出现 -->",
  "{{用语信息",
  "|image=例图.jpg",
  "|用语名称=鸡你太美",
  "|其他表述=只因你太美、基尼太美／鸡因你太美",
  '|流行出处=[[蔡徐坤]]在《偶像练习生》的自我介绍<ref name="a">某报道 https://news.example.com/x</ref>',
  "|流行时间=2019年",
  "|相关条目=[[蔡徐坤]]、[[背带裤]]",
  "}}",
  "'''鸡你太美'''是歌曲《只因你太美》的{{rubyh|空耳|kōng ěr}}歌词，后成为{{黑幕|律师函警告}}相关鬼畜素材。",
  "[[File:例子.jpg|thumb|250px|带[[嵌套链接]]的图注]]",
  "== 出处 ==",
  "详见[https://example.com/report 公开报道]与[[偶像练习生]]。",
  "[[Category:中国网络流行语句]]",
].join("\n");

/** 假 MediaWiki API：按分类逐页返回 categorymembers，按 titles 返回 revisions 正文。 */
function makeMediaWikiFetch(fixture: {
  categoryPages: Record<string, { titles: string[]; cmcontinue?: string }[]>;
  revisions: Record<string, string | undefined>;
  failFirstRevisions?: boolean;
}): { fetchImpl: typeof fetch; categoryUrls: string[]; revisionUrls: string[] } {
  const categoryCursor = new Map<string, number>();
  const categoryUrls: string[] = [];
  const revisionUrls: string[] = [];
  let revisionCalls = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const params = url.searchParams;
    if (params.get("list") === "categorymembers") {
      categoryUrls.push(url.toString());
      const cat = params.get("cmtitle")!;
      const idx = categoryCursor.get(cat) ?? 0;
      categoryCursor.set(cat, idx + 1);
      const page = fixture.categoryPages[cat]?.[idx] ?? { titles: [] };
      return new Response(
        JSON.stringify({
          query: { categorymembers: page.titles.map((title) => ({ title })) },
          ...(page.cmcontinue ? { continue: { cmcontinue: page.cmcontinue } } : {}),
        }),
        { status: 200 },
      );
    }
    if (params.get("prop") === "revisions") {
      revisionCalls += 1;
      revisionUrls.push(url.toString());
      if (fixture.failFirstRevisions && revisionCalls === 1) {
        return new Response("upstream boom", { status: 500 });
      }
      const titles = (params.get("titles") ?? "").split("|").filter(Boolean);
      const pages: Record<string, unknown> = {};
      titles.forEach((title, i) => {
        const content = fixture.revisions[title];
        pages[String(i + 1)] =
          content === undefined
            ? { title, missing: "" }
            : { pageid: i + 1, title, revisions: [{ slots: { main: { "*": content } } }] };
      });
      return new Response(JSON.stringify({ query: { pages } }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  return { fetchImpl, categoryUrls, revisionUrls };
}

const STANDARD_FIXTURE = {
  categoryPages: {
    "Category:甲": [
      { titles: ["梗甲", "梗乙", "梗甲/存档", "!!!", "长".repeat(26)], cmcontinue: "c1" },
      { titles: ["梗丙"] },
    ],
    "Category:乙": [{ titles: ["梗甲", "梗丁"] }],
  },
  revisions: {
    梗甲: REALISTIC_WIKITEXT,
    梗乙: "#REDIRECT [[梗甲]]",
    梗丙: "太短",
    梗丁: "这是一条足够长的纯文本释义，用于验证没有用语信息模板的普通条目也能进入数据集。",
  } as Record<string, string | undefined>,
};

test("cleanMoegirlWikitext: 用语信息提取、别名切分与 Wikitext 轻清洗", () => {
  const { infoboxAliases, summary } = cleanMoegirlWikitext(REALISTIC_WIKITEXT);
  assert.deepEqual(infoboxAliases, ["只因你太美", "基尼太美", "鸡因你太美"]);
  for (const needle of ["鸡你太美", "蔡徐坤", "空耳", "律师函警告", "偶像练习生", "2019年", "背带裤", "公开报道"]) {
    assert.ok(summary.includes(needle), `summary 应包含 ${needle}：${summary}`);
  }
  for (const banned of ["kōng", "[[", "{{", "<ref", "https://", "File:", "隐藏注释", "请适度玩梗", "thumb", "=="]) {
    assert.ok(!summary.includes(banned), `summary 不应包含 ${banned}：${summary}`);
  }
  assert.ok([...summary].length <= 700);

  // 超长正文截断到 700 字
  const long = cleanMoegirlWikitext("长".repeat(3000));
  assert.equal([...long.summary].length, 700);
  assert.deepEqual(long.infoboxAliases, []);

  // 非字符串/空输入安全返回
  assert.deepEqual(cleanMoegirlWikitext(""), { infoboxAliases: [], summary: "" });
});

test("fetchMoegirlDataset: 分页 cmcontinue、跨分类去重、子页/纯符号/超长过滤、REDIRECT 与残页跳过", async () => {
  const { fetchImpl, categoryUrls } = makeMediaWikiFetch(STANDARD_FIXTURE);
  const dataset = await fetchMoegirlDataset({
    categories: ["Category:甲", "Category:乙"],
    fetchImpl,
    delayMs: 0,
  });
  assert.deepEqual(dataset.map((d) => d.meme), ["梗甲", "梗丁"]);
  assert.ok(categoryUrls.some((u) => u.includes("cmcontinue=c1")), "应跟随 continue.cmcontinue 翻页");

  const first = dataset[0]!;
  assert.equal(first.sourceCategory, "Category:甲");
  assert.deepEqual(first.infoboxAliases, ["只因你太美", "基尼太美", "鸡因你太美"]);
  assert.ok(first.origin.includes("甲"), "origin 应附分类标签");
  assert.ok(first.origin.includes("只因你太美"), "origin 应附 infoboxAliases");
  assert.ok(first.meaning.includes("鸡你太美"));
  assert.ok(dataset[1]!.meaning.length >= 15);

  // 默认常量导出正确
  assert.equal(DEFAULT_MOEGIRL_API, "https://moegirl.uk/api.php");
  assert.equal(DEFAULT_MOEGIRL_CATEGORIES.length, 8);
  assert.ok(DEFAULT_MOEGIRL_CATEGORIES.includes("Category:中国网络流行语句"));
  assert.ok(DEFAULT_MOEGIRL_CATEGORIES.includes("Category:空耳歌词"));
});

test("fetchMoegirlDataset: skipTitle 断点续传不重拉正文，limit 在 revisions 前截断", async () => {
  const skipped = makeMediaWikiFetch(STANDARD_FIXTURE);
  const dataset = await fetchMoegirlDataset({
    categories: ["Category:甲", "Category:乙"],
    fetchImpl: skipped.fetchImpl,
    delayMs: 0,
    skipTitle: (title) => title === "梗甲",
  });
  assert.deepEqual(dataset.map((d) => d.meme), ["梗丁"]);
  for (const url of skipped.revisionUrls) {
    assert.ok(!url.includes(encodeURIComponent("梗甲")), "已导入标题不得再发 revisions 请求");
  }

  const limited = makeMediaWikiFetch(STANDARD_FIXTURE);
  const limitedDataset = await fetchMoegirlDataset({
    categories: ["Category:甲", "Category:乙"],
    fetchImpl: limited.fetchImpl,
    delayMs: 0,
    skipTitle: (title) => title === "梗甲",
    limit: 1,
  });
  assert.equal(limited.revisionUrls.length, 1, "limit 应在拉取正文前截断");
  assert.ok(limited.revisionUrls[0]!.includes(encodeURIComponent("梗乙")));
  assert.deepEqual(limitedDataset, [], "唯一候选是 REDIRECT，应被跳过");
});

test("fetchMoegirlDataset: 单批 revisions 失败自动重试 1 次", async () => {
  const { fetchImpl, revisionUrls } = makeMediaWikiFetch({ ...STANDARD_FIXTURE, failFirstRevisions: true });
  const dataset = await fetchMoegirlDataset({
    categories: ["Category:甲", "Category:乙"],
    fetchImpl,
    delayMs: 0,
  });
  assert.equal(revisionUrls.length, 2, "失败批应重试一次");
  assert.deepEqual(dataset.map((d) => d.meme), ["梗甲", "梗丁"]);
});

test("端到端: fetchMoegirlDataset -> importWikiDataset({ idPrefix: moegirl }) 稳定主键与 payload 透传", async () => {
  const { fetchImpl } = makeMediaWikiFetch(STANDARD_FIXTURE);
  const dataset = await fetchMoegirlDataset({
    categories: ["Category:甲", "Category:乙"],
    fetchImpl,
    delayMs: 0,
  });
  const store = new SlangStore(join(WORK, "moegirl-e2e.db"));
  try {
    const prompts: string[] = [];
    const enrichBatch = async (prompt: string): Promise<string> => {
      prompts.push(prompt);
      const items = dataset.filter((d) => prompt.includes(d.meme));
      return JSON.stringify(
        items.map((d, i) => ({
          id: String(i),
          canonical_name: d.meme,
          kind: "slang",
          aliases: d.infoboxAliases ?? [],
          entities: ["蔡徐坤"],
          associations: ["篮球", "背带裤"],
          meaning: "歌曲空耳衍生的鬼畜梗",
          usage_hint: "调侃鬼畜视频时使用",
        })),
      );
    };
    const embedder: EmbeddingClient = {
      modelId: "text-embedding-v4",
      dimensions: 4,
      async embedTexts(texts) {
        return texts.map((t) => l2Normalize([t.length, 1, 0.5, 0.1]));
      },
      async probe() {
        return { ok: true, dimensions: 4, latencyMs: 1 };
      },
    };
    const report = await importWikiDataset({
      store,
      dataset,
      promptTemplate: readFileSync(join(ROOT, "prompt", "slang-wiki-enrich.md"), "utf8"),
      enrichBatch,
      embedder,
      idPrefix: "moegirl",
      batchSize: 20,
      concurrency: 1,
    });
    assert.equal(report.ingested, 2);
    assert.equal(report.vectorized, 2);
    assert.ok(prompts[0]!.includes("infoboxAliases"), "payload 应透传 infoboxAliases");
    assert.ok(prompts[0]!.includes("sourceCategory"), "payload 应透传 sourceCategory");

    const entry = store.findByCanonicalName("梗甲")!;
    assert.match(entry.id, /^wiki-moegirl-[0-9a-f]{12}$/);
    assert.equal(entry.sourceKind, "wiki");
    assert.equal(entry.volatility, "evergreen");
    assert.ok(entry.aliases.includes("只因你太美"));
    assert.ok(store.hasVectors(entry.id));

    // 断点续传：skipTitle 用库里 wiki+向量 判定，二次运行不发 revisions
    const second = makeMediaWikiFetch(STANDARD_FIXTURE);
    const resumed = await fetchMoegirlDataset({
      categories: ["Category:甲", "Category:乙"],
      fetchImpl: second.fetchImpl,
      delayMs: 0,
      skipTitle: (title) => {
        const existing = store.findByCanonicalName(title);
        return existing?.sourceKind === "wiki" && store.hasVectors(existing.id);
      },
    });
    assert.deepEqual(resumed, []);
    for (const url of second.revisionUrls) {
      assert.ok(!url.includes(encodeURIComponent("梗甲")) && !url.includes(encodeURIComponent("梗丁")), "已完整导入的标题不得重拉正文");
    }
  } finally {
    store.close();
  }
});

test("CLI --help 列出 --import-moegirl 子命令", () => {
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "slang.ts"), "--help"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--import-moegirl/);
  assert.match(res.stdout, /--categories/);
});