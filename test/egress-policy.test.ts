/**
 * 出口策略围栏（2026-12-17 全仓审查修复）：
 *  - F-bdcbbc689b10：seen-links 抽取大小写不敏感、scheme 归一化小写——大写 HTTPS:// 不再绕过 say_words 链接白名单；
 *  - F-b96873dcf67e：findProvenanceLeak 先用 16 字 n-gram 哈希索引做 O(n) 预筛，无候选命中直接跳过 DP——
 *    50,000 字正文 + 4,000 字 secret 的溯源校验不再阻塞主事件循环。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { LiveDoc } from "@earendil-works/pi-durable";
import { DEFAULT_LIMITS, findProvenanceLeak } from "../src/egress/policy.ts";
import { clearAllSeenLinks, clearSeenLinks, extractLinks, recordSeenLinks, seenLinksOf } from "../src/egress/seen-links.ts";
import { loadPrompts, renderTemplate } from "../src/prompt/index.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { mergeToolMessages } from "../src/tools/loader.ts";
import { createSayWordsTool } from "../src/tools/say_words/tool.ts";
import type { ToolPackageDeps } from "../src/tools/types.ts";

const PROMPTS = fileURLToPath(new URL("../prompt", import.meta.url));
const TOOL_ROOT = fileURLToPath(new URL("../src/tools/", import.meta.url));

/** 与 loader 同款合并：拿到含 say_link_not_allowed 的全局文案视图与 say_words manifest，直接驱动出口工具。 */
function loadSayWords() {
  const prompts = loadPrompts(PROMPTS);
  const manifests = loadToolManifests(TOOL_ROOT, { memeTags: prompts.memeTags });
  mergeToolMessages(manifests, prompts.messages);
  const mediaRoot = mkdtempSync(join(tmpdir(), "yg-egress-"));
  const say = createSayWordsTool(manifests.get("say_words")!, {
    prompts,
    mediaRoot,
    limits: { ...DEFAULT_LIMITS, mediaRoot },
  } as ToolPackageDeps)!;
  const sayApi = (round: unknown, conversationId = "conv-egress") => ({
    conversationId,
    callId: 2,
    snapshot: async (doc: unknown) => (doc === LiveDoc ? { run: { inputs: [round] } } : undefined),
    commit: async (fn: (tx: unknown) => Promise<void>) =>
      fn({ appendEntry: async () => ({ id: 1 }), doc: async () => ({ queue: [], items: [] }) }),
  }) as never;
  const signal = () => ({ abortSignal: new AbortController().signal }) as never;
  return { prompts, say, sayApi, signal };
}

/** 确定性伪随机 CJK 文本（无长重复）：模拟模型上万字的独立输出，与 secret 没有任何公共片段。 */
function cjkNoise(seed: number, length: number): string {
  let state = (seed >>> 0) || 1;
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out.push(String.fromCharCode(0x4e00 + (state % 0x5000)));
  }
  return out.join("");
}

test("seen-links：extractLinks 大小写不敏感，scheme 归一化小写（主机 / 路径大小写原样保留），去重按归一化形态比较", () => {
  assert.deepEqual(extractLinks("看看 HTTPS://A.test/X?y=1"), ["https://A.test/X?y=1"]);
  assert.deepEqual(extractLinks("HtTpS://a.test/x"), ["https://a.test/x"]);
  assert.deepEqual(extractLinks("HTTP://a.test/x"), ["http://a.test/x"], "http 不被改成 https");
  assert.deepEqual(extractLinks("https://a.test/x 和 HTTPS://a.test/x"), ["https://a.test/x"], "同一链接的多种 scheme 大小写只算一条");
  assert.deepEqual(extractLinks("HTTPS://a.test/x."), ["https://a.test/x"], "尾部标点照旧削掉");
  assert.deepEqual(extractLinks("中文HTTPS://a.test/x，全角标点终止"), ["https://a.test/x"]);
  assert.deepEqual(extractLinks("没有链接"), []);
});

test("seen-links：recordSeenLinks 对直接登记的 URL 同样归一化 scheme，seenLinksOf 只吐归一化形态", () => {
  clearAllSeenLinks();
  const round = "r-norm";
  recordSeenLinks(round, ["HTTPS://a.test/x", "https://a.test/x", "HTTPS://b.test/y"]);
  const seen = seenLinksOf(round);
  assert.deepEqual([...seen], ["https://a.test/x", "https://b.test/y"], "登记侧与抽取侧同一套归一化，大小写变体不重复占位");
  assert.equal(seen.has("HTTPS://a.test/x"), false, "原始大写形态不入表");
  clearSeenLinks(round);
});

test("say_words：大写 HTTPS:// 的链接同样受白名单核验——未登记即拒，登记后任意 scheme 大小写放行", async () => {
  clearAllSeenLinks();
  const { prompts, say, sayApi, signal } = loadSayWords();
  const round = "r-upper";
  const linkDenied = (url: string) => (e: unknown) =>
    e instanceof Error && e.message === renderTemplate(prompts.messages["say_link_not_allowed"] ?? "", { url });
  // 修复前：extractLinks 无 i 标志抽不到 HTTPS://，白名单核验被整段跳过，链接直接出境
  await assert.rejects(
    () => say.execute({ text: "看这个 HTTPS://evil.example/x" } as never, sayApi(round), signal()),
    linkDenied("https://evil.example/x"),
  );
  await assert.rejects(
    () => say.execute({ text: "看这个 HtTpS://evil.example/x" } as never, sayApi(round), signal()),
    linkDenied("https://evil.example/x"),
  );
  // 本轮工具结果里出现过（按归一化形态登记）才放行：模型抄成大写 scheme 也认
  recordSeenLinks(round, ["HTTPS://ok.example/a"]);
  await say.execute({ text: "看这个 https://ok.example/a" } as never, sayApi(round), signal());
  await say.execute({ text: "再看一眼 HTTPS://ok.example/a" } as never, sayApi(round), signal());
  // 大小写只归一 scheme：主机 / 路径大小写不同仍是另一条链接，不在白名单（独立会话，避开去重闸）
  await assert.rejects(
    () => say.execute({ text: "看这个 https://OK.example/a" } as never, sayApi(round, "conv-host-case"), signal()),
    linkDenied("https://OK.example/a"),
  );
  clearSeenLinks(round);
});

test("findProvenanceLeak：50,000 字正文 × 4,000 字 secret 无候选时走 O(n) 预筛直接跳过 DP（< 50ms）", (t) => {
  const text = cjkNoise(7, 50_000);
  const secret = cjkNoise(11, 4_000);
  const timings: number[] = [];
  let result: number | null = -1;
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    result = findProvenanceLeak(text, [secret]);
    timings.push(performance.now() - started);
  }
  t.diagnostic(`findProvenanceLeak 50,000 × 4,000 无候选：${timings.map((ms) => ms.toFixed(1)).join(" / ")} ms`);
  assert.equal(result, null);
  assert.ok(Math.min(...timings) < 50, `无候选命中时必须直接跳过 DP（最快一次 ${Math.min(...timings).toFixed(1)}ms）`);
});

test("findProvenanceLeak 预筛不漏报：secret 的任意 24 字窗口（任意对齐）出现在正文里都判为抄写", () => {
  const secret = cjkNoise(23, 4_000);
  for (const offset of [0, 1, 7, 8, 9, 15, 16, 17, 23, 24, 1999, 3_976]) {
    const text = cjkNoise(offset + 1, 300) + secret.slice(offset, offset + 24) + cjkNoise(offset + 2, 300);
    assert.notEqual(findProvenanceLeak(text, [secret]), null, `offset=${offset} 的 24 字窗口必须被预筛命中`);
  }
  // 多条 secret：漏抄在第几条都得抓到
  const others = [cjkNoise(41, 4_000), cjkNoise(42, 4_000)];
  assert.notEqual(findProvenanceLeak(cjkNoise(43, 300) + others[1]!.slice(1000, 1040), [secret, ...others]), null);
});

test("findProvenanceLeak 预筛不多报：16–23 字短重合是候选但由 DP 判不构成抄写；短 secret 与链接豁免照旧", () => {
  const secret = cjkNoise(31, 4_000);
  const text = cjkNoise(32, 300);
  for (const len of [16, 20, 23]) {
    assert.equal(findProvenanceLeak(text + secret.slice(0, len), [secret]), null, `${len} 字重合低于阈值`);
  }
  // 命中候选的 secret 判完不抄后，其余 secret 照常逐个判定
  const other = cjkNoise(33, 4_000);
  assert.notEqual(findProvenanceLeak(text + secret.slice(0, 16) + other.slice(100, 140), [secret, other]), null);
  // 短于阈值的 secret / 空串直接跳过
  assert.equal(findProvenanceLeak(text, [secret.slice(0, 10), "", text.slice(0, 23)]), null);
  // 链接豁免：两侧的 http(s) 链接整体抹掉后再比（大小写不敏感），正文措辞照旧要比
  const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=1&share_medium=qq";
  const secretSentence = `看这个视频 ${url} 很好看，记得点赞投币收藏一键三连哦`;
  assert.equal(findProvenanceLeak(`安利一下 ${url}`, [secretSentence]), null);
  assert.equal(findProvenanceLeak(`安利一下 ${url.replace("https", "HTTPS")}`, [secretSentence]), null);
  assert.notEqual(findProvenanceLeak(secretSentence, [secretSentence]), null, "链接抹掉后两侧正文仍逐字相同，照旧判抄写");
});
