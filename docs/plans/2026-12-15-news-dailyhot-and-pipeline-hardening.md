# 每日新闻接入 DailyHotApi 社区侧车与播报链路硬化实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 引入 `ghcr.io/imsyy/dailyhotapi` 社区热榜聚合 Docker sidecar 接管每日新闻主力采集源（保留 `yugang-60s` 服务梗百科与微博/百度热榜），并硬化外部 URL 清洗、松绑 `news_prepare` 跨 topic 校验与精准报错、消除 500 字连坐截断。

**Architecture:** 容器侧新增固定多架构 `@sha256` digest 的 `dailyhot` 内网 sidecar（`http://dailyhot:6688`，不发布宿主端口，同步入 `NO_PROXY` 与浏览器 SSRF 黑名单）；新闻客户端新增声明式 DailyHotApi 统一 JSON 适配器并保留旧 8 源枚举完全兼容，将默认 5 个 topic 切至经线上实测稳定短链的高质量源；播报链路方面，硬化 `sanitizeUrl`（用非全局正则）拒绝含换行/空白/控制字符的脏链接，`validateNewsDigest` 改为全局候选编号去重校验并输出定位到板块与条目的中文错因，`renderNewsBroadcast` 放宽预算至 1200 字且单条超限跳过不连坐截断后续板块。

**Tech Stack:** Node.js (native TypeScript execution, `node:test`, `node:assert/strict`), Docker Compose (`ghcr.io/imsyy/dailyhotapi` multi-arch `amd64/arm64`), `AGENTS.md` prompt & config contracts (`npm test`, `npm run prompts`).

**Spec:** 本对话确认的「方案 B」架构与 2026-12-15 线上故障根因分析：
1. 采集侧接入社区 Docker sidecar `ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e`，保留现有 `sixty` (`yugang-60s`) 不破坏 `src/slang/` 的 `/v2/weibo`、`/v2/baidu/hot`、`/v2/zhihu`、`/v2/bili`。
2. 保留旧 8 个 `NEWS_SOURCES` 枚举向后兼容，新增 11 个实测可用的 DailyHotApi 源并更新 `NEWS_DEFAULTS.topics`，默认盘告别 HTTP 404 的 `jiemian` 与易吐脏微信链接的 `60s`。
3. 硬化 `sanitizeUrl` 拦截中间含换行/控制符/空白的畸形链接（无正则状态泄漏）。
4. 放宽 `validateNewsDigest` 允许引用候选清单任意有效 `sourceRef`（全篇不重即可），并输出带板块/条目定位的精确中文错误；放宽 `NEWS_BROADCAST_MAX_CHARS` 至 `1200`，`renderNewsBroadcast` 单条超预算时跳过单条不连坐砍掉后续板块。

## Global Constraints

- 所有代码修改必须通过 `npm test`（全量单测不依赖网络与真实 key）；改动 `prompt/` 或 `src/tools/*/TOOL.md` 必须通过 `npm run prompts` 与 `test/model-input-templates.test.ts`（含权威夹具 `test/fixtures/model-input-templates.md` 同步）。
- Git 优先使用 `git1`（不可用时回退 `git`）；commit 格式 `type(scope): 中文祈使句`，≤50 字，无 AI 署名。
- 增改 `fish.config.json` 受控字段四处必同步：`src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example` 及消费链路（`src/external/news-client.ts`）。
- 新增环境变量（`DAILYHOT_BASE_URL`）必须同步 `.env.example`。
- `compose.yaml` 必须固定镜像 `@sha256:` digest、零 named volume、`TZ=Asia/Shanghai`、`NO_PROXY` 必须包含 `dailyhot` 与既有 `cliproxyapi` / `sixty` / `sandbox` / `browser` / `host.docker.internal`。
- 浏览器 SSRF 防护 `browser-server/ssrf.mjs` 的 `BLOCKED_HOSTNAMES` 必须同步拉黑 `"dailyhot"` 与 `"yugang-dailyhot"`（且因 `docker/Dockerfile.browser` 在构建期 `COPY ssrf.mjs`，上线时必须重建 `browser` 镜像）。
- 禁止在 `src/` 代码里内嵌人格、运行时协议或工具使用说明；文案修改归位到 `prompt/news-digest.md` 与 `src/tools/news_prepare/TOOL.md`。
- 不改动 `src/slang/` 现有 `sixty` 依赖路径，保持梗百科热榜同步零回归。

## Review Focus

1. **多行/含空格/含 NUL 的脏 URL 经 `sanitizeUrl` 逃逸或跨调用状态泄漏**：上游返回类似 `http://mp.weixin.qq.com/s?__biz=).concat(...\n  if (res) ...` 或含 `\0` 的损坏链接时，`sanitizeUrl` 必须使用**无 `/g` 标志**的正则连续多次稳定返回 `undefined` 丢弃该条目，绝不能产生 `lastIndex` 交替放行；首尾带空白的正常 URL（如 `"  https://example.com/a  "`）仍应正常 trim 后通过。
2. **DailyHotApi 局部失败、非法主 URL 回退与时间/空数组语义**：单个路由返回 HTML、`code !== 200`、`data: []` 或 `data` 非数组时，必须判单源失败并记录健康状态（`ok === false`），不得阻断其它健康源；单条记录主 `url` 非空但非法（如 `javascript:` 或脏多行）而 `mobileUrl` 合法时，应自动回退合法 `mobileUrl`，两者均非法才丢弃；毫秒 `timestamp` 与信封 `updateTime` 必须准确解析为 UTC ISO `publishedAt`。
3. **跨 topic 引用与重复引用边界**：双 topic 夹具（如 AI=`[0]`、军事=`[1]`）中把 `[1]` 归入 AI 板块应判合法并通过；但若同一 `sourceRef` 跨板块或同板块重复出现，或引用不存在编号（如 `"999"`），必须拒绝并在中文 `reason` 中明确指出 `sourceRef` 与所在板块/条目序号。
4. **单条超预算不连坐，但全空必须返回空结果**：`renderNewsBroadcast` 中若第 2 板块第 1 条超长放不下，必须跳过该条继续渲染同板块后续条目及第 3 板块，且无可用条目的板块不得留下孤立的 `▸ 板块名` 标题；若所有条目都超预算一条也放不下，必须返回 `{ text: "", links: [] }`（触发宿主 `render_empty`，禁止发出只有标题和收尾的空早报）。
5. **配置向后兼容、权威模板同步与 SSRF/Compose 契约**：存量 `fish.config.json` 写旧源名（`60s`/`jiemian`/`people`/`weibo_hot`）继续零告警通过；修改 `prompt/news-digest.md` 必须同步更新 `test/fixtures/model-input-templates.md`；`compose.yaml` 结构（`dailyhot` digest/无宿主端口/`depends_on`/`DAILYHOT_BASE_URL`/`NO_PROXY`）与 `browser-server/ssrf.mjs` 黑名单同步受测。

---

### Task 1: 硬化 `sanitizeUrl` 拒绝含空白/换行/控制字符的畸形链接

**Depends on:** `none` *(可与 Task 3 / Task 4 并行；Task 2 依赖此任务提供的 URL 防脏语义)*

**Files:**
- Modify: `src/external/sanitize.ts:27-66`
- Create: `test/sanitize.test.ts`

**Interfaces:**
- Consumes: `src/external/sanitize.ts` 现有常量 `BIDI_RE`, `ZERO_WIDTH_RE`, `EXTERNAL_URL_MAX`
- Produces:
  - 新增模块私有非全局正则 `const HAS_CONTROL_OR_SPACE_RE = /[\u0000-\u001F\u007F-\u009F\s]/;`（严禁带 `/g` 标志，防 `lastIndex` 跨调用状态泄漏）
  - `sanitizeUrl(url: string): string | undefined` — 允许首尾空白 trim；trim 并去 bidi/零宽后若命中 `HAS_CONTROL_OR_SPACE_RE` 直接返回 `undefined`；最终 `parsed.toString().length > EXTERNAL_URL_MAX` 也返回 `undefined`。

- [ ] **Step 1: Write the failing test**

Create `test/sanitize.test.ts`:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeExternalText, sanitizeUrl } from "../src/external/sanitize.ts";

test("sanitizeUrl：正常链接允许首尾空白与 http/https 规范化", () => {
  assert.equal(sanitizeUrl("  https://www.ithome.com/1/041/862.htm  "), "https://www.ithome.com/1/041/862.htm");
  assert.equal(sanitizeUrl("http://example.com/a?x=1&y=2"), "http://example.com/a?x=1&y=2");
  assert.equal(sanitizeUrl("javascript:alert(1)"), undefined);
});

test("sanitizeUrl：拒绝中间含换行、制表符、空格、NUL 或 JS 碎片的脏链接且无跨调用正则状态泄漏", () => {
  const broken60s =
    "http://mp.weixin.qq.com/s?__biz=).concat(res && res.biz || ''));\r\n" +
    "            if (res && res.err_msg && res.err_msg.indexOf('ok') > -1) {\r\n" +
    "              var bizMap = getBizMap();\r\n" +
    "            }&mid=mmbizwap:Monitor&sn=";
  assert.equal(sanitizeUrl(broken60s), undefined);
  assert.equal(sanitizeUrl("https://example.com/a b"), undefined);
  assert.equal(sanitizeUrl("https://example.com/a\tb"), undefined);
  assert.equal(sanitizeUrl("https://example.com/a\nb"), undefined);
  // 连续 3 次调用同一含 NUL 链接，验证无 /g lastIndex 状态泄漏
  const nulUrl = "https://example.com/\u0000bad";
  assert.equal(sanitizeUrl(nulUrl), undefined);
  assert.equal(sanitizeUrl(nulUrl), undefined);
  assert.equal(sanitizeUrl(nulUrl), undefined);
});

test("sanitizeUrl：编码后超过 EXTERNAL_URL_MAX 返回 undefined", () => {
  const longQuery = "https://example.com/?q=" + "测".repeat(800);
  assert.equal(sanitizeUrl(longQuery), undefined);
});

test("sanitizeExternalText：保留基本清洗与截断行为", () => {
  assert.equal(sanitizeExternalText("  你好\n\t世界\u200B  ", { maxLen: 10 }), "你好 世界");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/sanitize.test.ts`
Expected: FAIL — `broken60s`、`"https://example.com/a b"`、`nulUrl` 等未返回 `undefined`。

- [ ] **Step 3: Implement hardened `sanitizeUrl` in `src/external/sanitize.ts`**

1. 在 `CONTROL_RE` 旁新增非全局检测正则 `const HAS_CONTROL_OR_SPACE_RE = /[\u0000-\u001F\u007F-\u009F\s]/;`。
2. 更新 `sanitizeUrl(url: string): string | undefined`：
   - `if (typeof url !== "string") return undefined;`
   - `const candidate = url.trim().replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();`
   - `if (candidate.length === 0 || candidate.length > EXTERNAL_URL_MAX || HAS_CONTROL_OR_SPACE_RE.test(candidate)) return undefined;`
   - `new URL(candidate)` 并校验 `http:` / `https:`；
   - `const normalized = parsed.toString(); if (normalized.length > EXTERNAL_URL_MAX) return undefined; return normalized;`

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/sanitize.test.ts test/x-search.test.ts`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/sanitize.ts test/sanitize.test.ts
git1 commit -m "fix(news): 拒绝含空白与控制字符的异常外部链接"
```

---

### Task 2: 接入 DailyHotApi 社区聚合源并更新默认新闻源配置

**Depends on:** `Task 1` *(依赖 Task 1 的 `sanitizeUrl` 防脏语义；与 Task 3 / Task 4 文件完全不重叠)*

**Files:**
- Modify: `src/external/news-client.ts:1-191,309-318,394-497,523-540`
- Modify: `src/fish-config.ts:141-200`
- Modify: `fish.config.example:22-56,84`
- Modify: `src/tools/config/TOOL.md:33`
- Create: `test/news-dailyhot.test.ts`

**Interfaces:**
- Consumes: `sanitizeExternalText`, `sanitizeUrl` (`src/external/sanitize.ts`)
- Produces:
  - `src/external/news-client.ts`:
    - `export const DEFAULT_DAILYHOT_API_ROOT = "http://127.0.0.1:6688"`
    - `NewsClientOptions.dailyhotRoot?: string`（解析顺序：`options.dailyhotRoot ?? (process.env.DAILYHOT_BASE_URL || DEFAULT_DAILYHOT_API_ROOT)`，去尾部 `/`）
    - `DailyHotSourceId`: `"36kr" | "geekpark" | "ifanr" | "sspai" | "thepaper" | "qq_news" | "sina_news" | "toutiao" | "yystv" | "bilibili_hot" | "zhihu_hot"`
    - `NewsSourceId`: 原 8 源 + 上述 11 个 `DailyHotSourceId`（共 19 个），`NEWS_SOURCE_IDS` 与 `NEWS_SOURCE_LABELS` 完整映射：
      - `"36kr": "36氪"`, `geekpark: "极客公园"`, `ifanr: "爱范儿"`, `sspai: "少数派"`, `thepaper: "澎湃"`, `qq_news: "腾讯新闻"`, `sina_news: "新浪新闻"`, `toutiao: "今日头条"`, `yystv: "游研社"`, `bilibili_hot: "B站"`, `zhihu_hot: "知乎热榜"`
    - `DAILYHOT_ROUTES: Readonly<Record<DailyHotSourceId, string>>`:
      - `"36kr": "/36kr"`, `geekpark: "/geekpark"`, `ifanr: "/ifanr"`, `sspai: "/sspai"`, `thepaper: "/thepaper"`, `qq_news: "/qq-news"`, `sina_news: "/sina-news"`, `toutiao: "/toutiao"`, `yystv: "/yystv"`, `bilibili_hot: "/bilibili"`, `zhihu_hot: "/zhihu"`
  - `src/fish-config.ts`:
    - `NEWS_SOURCES`: 包含上述全部 19 个源枚举（旧 8 源保留兼容，新 11 源追加）。
    - `NEWS_DEFAULTS.topics`:
      - `AI`: `sources: ["36kr", "geekpark", "ithome", "huxiu"]`
      - `时政`: `sources: ["thepaper", "qq_news", "toutiao", "people"]`
      - `军事`: `sources: ["sina_news", "qq_news", "thepaper"]`
      - `科技数码`: `sources: ["ithome", "ifanr", "sspai", "36kr"]`
      - `趣闻二次元`: `sources: ["yystv", "bilibili_hot", "zhihu_hot", "weibo_hot", "baidu_hot"]`（保留原 `keywords` 与 `exclude`）

- [ ] **Step 1: Write the failing test**

Create `test/news-dailyhot.test.ts`:

```ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createNewsClient,
  NEWS_SOURCE_IDS,
  newsSourceLabelOf,
} from "../src/external/news-client.ts";
import { loadFishConfig, NEWS_DEFAULTS, NEWS_SOURCES } from "../src/fish-config.ts";

test("NEWS_SOURCES 与 NEWS_SOURCE_IDS 枚举严格一致且默认 topics 避开 jiemian 与 60s", () => {
  assert.deepEqual([...NEWS_SOURCES].sort(), [...NEWS_SOURCE_IDS].sort());
  for (const legacy of ["60s", "jiemian", "huxiu", "ithome", "people", "zhihu_daily", "weibo_hot", "baidu_hot"]) {
    assert.ok(NEWS_SOURCES.includes(legacy), `应向后兼容旧源 ${legacy}`);
  }
  const defaultSources = new Set(NEWS_DEFAULTS.topics.flatMap((t) => t.sources));
  assert.equal(defaultSources.has("jiemian"), false);
  assert.equal(defaultSources.has("60s"), false);
  for (const s of ["36kr", "geekpark", "thepaper", "qq_news", "sina_news", "yystv", "bilibili_hot"]) {
    assert.ok(defaultSources.has(s), `默认 topics 应包含 ${s}`);
  }
  assert.equal(newsSourceLabelOf("36kr"), "36氪");
  assert.equal(newsSourceLabelOf("thepaper"), "澎湃");
  assert.equal(newsSourceLabelOf("yystv"), "游研社");
});

test("DailyHotApi 适配器解析标准 JSON、非法主 URL 回退 mobileUrl、解析时间戳并处理空数组/HTML 降级", async () => {
  const fixedNow = new Date("2026-12-15T02:30:00.000Z");
  const seenUrls: string[] = [];
  const client = createNewsClient({
    dailyhotRoot: "http://dailyhot.test:6688/",
    now: () => fixedNow,
    fetchImpl: (async (url: string | URL) => {
      const target = String(url);
      seenUrls.push(target);
      if (target === "http://dailyhot.test:6688/36kr") {
        return new Response(
          JSON.stringify({
            code: 200,
            updateTime: "2026-12-15T01:00:00.000Z",
            data: [
              {
                id: "1",
                title: "ChatGPT 发布新特性",
                desc: "桌面操控能力升级",
                url: "https://www.36kr.com/p/1001",
                timestamp: 1797281265271,
              },
              {
                id: "2",
                title: "仅含 mobileUrl 的条目",
                mobileUrl: "https://m.36kr.com/p/1002",
              },
              {
                id: "3",
                title: "主 URL 非法但 mobileUrl 合法",
                url: "javascript:alert(1)",
                mobileUrl: "https://m.36kr.com/p/1003",
                timestamp: "not-a-date",
              },
              {
                id: "4",
                title: "双 URL 均脏应被丢弃",
                url: "http://mp.weixin.qq.com/s?a=1\nvar x=2;",
                mobileUrl: "https://m.36kr.com/bad space",
              },
              {
                id: "5",
                title: "",
                url: "https://www.36kr.com/p/empty",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === "http://dailyhot.test:6688/geekpark") {
        return new Response("<html lang='zh'>反爬拦截</html>", { status: 200 });
      }
      if (target === "http://dailyhot.test:6688/ifanr") {
        return new Response(JSON.stringify({ code: 200, data: [] }), { status: 200 });
      }
      if (target === "http://dailyhot.test:6688/sspai") {
        return new Response(JSON.stringify({ code: 200, data: null }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch,
  });

  const feeds = await client.collectForTopics(
    [{ name: "AI", sources: ["36kr", "geekpark", "ifanr", "sspai"], keywords: [], exclude: [] }],
    { perTopicInput: 10 },
  );
  assert.deepEqual(seenUrls.sort(), [
    "http://dailyhot.test:6688/36kr",
    "http://dailyhot.test:6688/geekpark",
    "http://dailyhot.test:6688/ifanr",
    "http://dailyhot.test:6688/sspai",
  ]);
  assert.equal(feeds.length, 1);
  assert.deepEqual(
    feeds[0]!.items,
    [
      {
        title: "ChatGPT 发布新特性",
        url: "https://www.36kr.com/p/1001",
        source: "36kr",
        publishedAt: new Date(1797281265271).toISOString(),
      },
      {
        title: "仅含 mobileUrl 的条目",
        url: "https://m.36kr.com/p/1002",
        source: "36kr",
        publishedAt: "2026-12-15T01:00:00.000Z",
      },
      {
        title: "主 URL 非法但 mobileUrl 合法",
        url: "https://m.36kr.com/p/1003",
        source: "36kr",
        publishedAt: fixedNow.toISOString(),
      },
    ],
  );
  assert.equal(client.health()["36kr"]?.ok, true);
  assert.equal(client.health()["geekpark"]?.ok, false);
  assert.equal(client.health()["ifanr"]?.ok, false);
  assert.equal(client.health()["sspai"]?.ok, false);
});

test("存量配置仍写旧源名（60s/jiemian/people）与新源名均可正常加载", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yugang-news-cfg-"));
  const cfgPath = path.join(dir, "fish.config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        news: {
          topics: [
            { name: "旧源兼容", sources: ["60s", "jiemian", "people"], keywords: [], exclude: [] },
            { name: "新源", sources: ["36kr", "thepaper", "yystv"], keywords: [], exclude: [] },
          ],
        },
      }),
    );
    const loaded = loadFishConfig(cfgPath);
    assert.equal(loaded.warnings.length, 0);
    assert.equal(loaded.config.news.topics.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/news-dailyhot.test.ts`
Expected: FAIL — `NEWS_SOURCES` 缺少新源、`createNewsClient` 不识别 `dailyhotRoot` 与 `36kr`。

- [ ] **Step 3: Implement DailyHotApi adapter & config updates**

1. 在 `src/external/news-client.ts`：
   - 新增 `export const DEFAULT_DAILYHOT_API_ROOT = "http://127.0.0.1:6688";`、`DailyHotSourceId` 与 `DAILYHOT_ROUTES`。
   - 扩展 `NewsSourceId`、`NEWS_SOURCE_IDS`、`NEWS_SOURCE_LABELS` 覆盖原 8 源 + 新 11 源。
   - 在 `NewsClientOptions` 增加 `dailyhotRoot?: string`；在 `createNewsClient` 解析 `const dailyhotRoot = (options.dailyhotRoot ?? (process.env.DAILYHOT_BASE_URL || DEFAULT_DAILYHOT_API_ROOT)).replace(/\/+$/, "");`。
   - 新增 `parseDailyHot(json: unknown, source: DailyHotSourceId): CollectedItem[]`：
     - 校验 `numOf(envelope["code"]) === 200`；校验 `Array.isArray(envelope["data"])`（非数组直接抛 `${source} 无可用条目`）；
     - 遍历 `envelope["data"]`，对 URL 依次取首个通过 `sanitizeUrl` 的候选：`const url = sanitizeUrl(strOf(r["url"])) ?? sanitizeUrl(strOf(r["mobileUrl"]))`（主 `url` 非空但非法时可正确回退合法 `mobileUrl`）；
     - `date` 优先取 `r["timestamp"]`（有值时交给 `toIsoDate`，无值时回退 `envelope["updateTime"]`，再非法时 `toIsoDate` 自动回退 `now()`）；
     - 经 `toItem(source, strOf(r["title"]), url ?? "", date, r["desc"])`，达 `NEWS_MAX_ITEMS_PER_SOURCE` 截断；
     - 若 `out.length === 0` 抛 `new Error(\`${source} 无可用条目\`)`（使空数组 / 全脏记录标记该源为 `ok: false`）。
   - 在 `fetchRaw` 中对 `DailyHotSourceId` 分发到 `parseDailyHot(await requestJson(\`${dailyhotRoot}${route}\`), source)`。
2. 在 `src/fish-config.ts`：
   - 更新 `NEWS_SOURCES` 同步加入 11 个新源（保持旧 8 源不变）。
   - 更新 `NEWS_DEFAULTS.topics` 为本 Task Interfaces 规定的 5 个 topic 组合。
3. 同步更新 `fish.config.example`（第 22–56 行默认 `topics` 与第 84 行 `_news` 注释枚举列表）和 `src/tools/config/TOOL.md`（第 33 行 `news` 白名单表 `sources` 枚举列表）。

- [ ] **Step 4: Run tests and prompt checks**

Run: `node --test test/news-dailyhot.test.ts test/news-preparation.test.ts && npm run prompts`
Expected: PASS，且 `npm run prompts` 零报错。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/news-client.ts src/fish-config.ts fish.config.example src/tools/config/TOOL.md test/news-dailyhot.test.ts
git1 commit -m "feat(news): 接入 DailyHotApi 聚合源并升级默认新闻源"
```

---

### Task 3: 松绑 `validateNewsDigest` 跨区限制、输出精确错因、修复 `renderNewsBroadcast` 连坐截断并同步 Prompt 与权威夹具

**Depends on:** `none` *(与 Task 1、Task 2、Task 4 文件完全不重叠，可并行执行)*

**Files:**
- Modify: `src/external/news-broadcast.ts:8,14-63,115-163`
- Modify: `prompt/news-digest.md:14-22`
- Modify: `src/tools/news_prepare/TOOL.md:6-12`
- Modify: `test/fixtures/model-input-templates.md:198-225`
- Modify: `test/news-preparation.test.ts:417-440`

**Interfaces:**
- Consumes: `renderTemplate` (`src/prompt/index.ts`), `sanitizeExternalText` (`src/external/sanitize.ts`), `newsSourceLabelOf` (`src/external/news-client.ts`)
- Produces:
  - `export const NEWS_BROADCAST_MAX_CHARS = 1200;`
  - `validateNewsDigest(raw, feeds, candidates, perTopicOutput)`:
    - 允许任意存在于 `candidates.index` 中的 `sourceRef`（跨 topic 归类合法）；
    - 全篇禁止重复引用同一 `sourceRef`；
    - 拒绝时 `reason` 为明确中文错因，含板块名/条目序号/出错 `sourceRef`。
  - `renderNewsBroadcast(day, digest, index, messages, budgetChars = NEWS_BROADCAST_MAX_CHARS)`:
    - 在 `itemBudget` 内按板块与条目顺序遍历；
    - 若某条目（或板块首条 + 板块标题）超出剩余预算，跳过该条目继续尝试同板块后续条目及后续板块；
    - 板块内若 0 条可放入，不写入该板块标题，继续尝试后续板块；
    - 仅当最终 0 条被放入（`links.length === 0`）时返回 `{ text: "", links: [] }`。

- [ ] **Step 1: Write the failing tests in `test/news-preparation.test.ts`**

在 `test/news-preparation.test.ts:417-440` 更新并补充独立双/三 topic 夹具（**不依赖单条 `FEEDS`**）的断言：
1. 构造双 topic 夹具 `multiFeeds`（`AI`: `[0] https://example.com/ai`，`军事`: `[1] https://example.com/mil`）：
   - 跨 topic 引用合法：把 `sourceRef: "1"` 放进 `AI` 板块、`军事` 留空 items → `validateNewsDigest` 返回 `ok === true`，`renderNewsBroadcast` 正常输出 `https://example.com/mil`；
   - 未知 `sourceRef: "999"` → `ok === false`，`reason` 包含 `"999"` 与 `"AI"`；
   - 跨板块重复引用同一 `sourceRef: "0"` → `ok === false`，`reason` 包含 `"重复"` 与 `"0"`；
   - summary 超 60 字或含 `https://` → `ok === false`，`reason` 包含 `"AI"` 与 `"第 1 条"`；
   - closing 超 30 字 → `ok === false`，`reason` 包含 `"closing"`；
   - 缺少 `军事` 板块 → `ok === false`，`reason` 包含 `"军事"`。
2. `renderNewsBroadcast` 不连坐截断与空兜底测试：
   - 预算 `260`：第 1 板块（AI）1 条短链 + 第 2 板块（军事）1 条 220 字符超长链接（放不下）+ 第 3 板块（趣闻）1 条短链 → 渲染结果包含 AI 与趣闻两条、跳过军事板块且**不留下孤立的 `▸ 军事` 标题**、`rendered.links` 长度为 2 且总长 `<= 260`。
   - 同板块内第 1 条超预算、第 2 条短链放得下 → 渲染结果包含该板块标题与第 2 条。
   - 所有条目均超预算 → 返回 `{ text: "", links: [] }`（不能发出只有头部和收尾的空早报）。
   - 默认预算 `NEWS_BROADCAST_MAX_CHARS === 1200`（多板块 6 条正常短链新闻完整保留，不被旧 500 上限腰斩）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/news-preparation.test.ts`
Expected: FAIL — 跨 topic 引用仍被拒、报错仍为 `"source_or_summary"`、超长板块仍 `break` 连坐截断后续板块。

- [ ] **Step 3: Implement `news-broadcast.ts`, update Prompt & authoritative fixture**

1. `src/external/news-broadcast.ts`：
   - 将 `NEWS_BROADCAST_MAX_CHARS` 从 `500` 改为 `1200`。
   - 重写 `renderNewsBroadcast` 的板块循环：
     - 对每个 `section`，按 `index.get(item.sourceRef)` 映射有效 `entries`，空则 `continue`；
     - 构造 `topicLine = renderTemplate(topicTpl, { topic: section.topic })`，以 `topicAdded = false` 遍历 `entries`：
       - 若 `!topicAdded`：检查 `used + (lines.length > 0 ? 1 : 0) + topicLine.length + 1 + entry.line.length <= itemBudget`，放得下则依次 `add(topicLine, itemBudget)`、`topicAdded = true`、`add(entry.line, itemBudget)` 并 `links.push(entry.url)`；放不下则 `continue` 试下一条；
       - 若 `topicAdded`：直接 `add(entry.line, itemBudget)`，成功则 `links.push(entry.url)`，失败则 `continue`；
     - 循环结束后若 `links.length === 0`，直接 `return { text: "", links: [] }`；否则 `add(closingLine, budgetChars)` 并返回 `{ text: lines.join("\n"), links }`。
   - 重写 `validateNewsDigest`：
     - 顶层 / section / item 形状错误返回明确中文原因；
     - 板块检查区分未知/重复板块（`"未知或重复板块「${topic}」"`）与条数超限（`"板块「${topic}」条数超过上限 ${perTopicOutput}"`）；
     - 条目校验依次检查：
       1. `summary` 非法 → `` `板块「${topic}」第 ${idx + 1} 条 summary 须为 1–60 字且不含链接` ``；
       2. `!candidates.index.has(sourceRef)` → `` `板块「${topic}」第 ${idx + 1} 条引用了不存在的 sourceRef "${sourceRef}"` ``（不再检查 `allowedRefs.has(sourceRef)`，允许跨 topic 归类）；
       3. `usedRefs.has(sourceRef)` → `` `板块「${topic}」第 ${idx + 1} 条重复引用了 sourceRef "${sourceRef}"` ``；
     - 缺板块 → `` `缺少板块「${feed.topic}」` ``；空稿 → `"至少需要保留 1 条新闻"`；closing 非法 → `"closing 超过 30 字或包含链接"`。
2. 同步更新三处文案（逐字一致）：
   - `prompt/news-digest.md:19`：`- sourceRef 填候选清单中任意条目的方括号编号，全篇不能重复；若某条更适合别的 topic，可直接归入对应 topic；`
   - `src/tools/news_prepare/TOOL.md:9`：同步改为允许填候选清单中任意条目的方括号编号，全篇不得重复；
   - `test/fixtures/model-input-templates.md:218`：逐字同步为与 `prompt/news-digest.md:19` 完全一致的行。

- [ ] **Step 4: Run tests and prompt verification**

Run: `node --test test/news-preparation.test.ts test/news-runtime-module.test.ts test/model-input-templates.test.ts && npm run prompts`
Expected: PASS，且 `npm run prompts` 零报错。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/news-broadcast.ts prompt/news-digest.md src/tools/news_prepare/TOOL.md test/fixtures/model-input-templates.md test/news-preparation.test.ts
git1 commit -m "fix(news): 松绑跨板块引用、细化校验报错并消除连坐截断"
```

---

### Task 4: 容器编排接入 `dailyhot` 侧车、SSRF 防护与文档同步

**Depends on:** `none` *(与 Task 1、Task 2、Task 3 文件完全不重叠，可并行执行)*

**Files:**
- Modify: `compose.yaml:12,39-44,55-67,91-99`
- Modify: `.env.example:76-85,124-129`
- Modify: `browser-server/ssrf.mjs:6-24`
- Modify: `test/browser-ssrf.test.ts:121-131`
- Create: `test/compose-dailyhot.test.ts`
- Modify: `AGENTS.md`（§4 `NO_PROXY` 清单）
- Modify: `README.md:124-131,334,348`
- Modify: `.agents/skills/ops/SKILL.md:16,80`

**Interfaces:**
- Consumes: `ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e`（实测多架构 OCI index，含 `linux/amd64` 与 `linux/arm64`，容器内端口 `6688`）
- Produces:
  - `compose.yaml` 新增 `dailyhot` 服务（`container_name: yugang-dailyhot`，内网 `http://dailyhot:6688`，无宿主端口，无 named volume，`TZ: Asia/Shanghai`），`fish` 服务 `depends_on` 加入 `dailyhot`，注入 `DAILYHOT_BASE_URL: http://dailyhot:6688`，`NO_PROXY` 追加 `dailyhot`。
  - `browser-server/ssrf.mjs` 的 `BLOCKED_HOSTNAMES` 显式包含 `"dailyhot"` 与 `"yugang-dailyhot"`（防御性显式拉黑，避免未来放宽单段主机名拦截规则时遗漏）。

- [ ] **Step 1: Write the failing compose structure test and add SSRF regression guard**

1. Create `test/compose-dailyhot.test.ts`，断言：
   - `compose.yaml` 包含 `dailyhot:` 服务、`ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e`、`container_name: yugang-dailyhot`、`TZ: Asia/Shanghai` 且该服务段无 `ports:`；
   - `fish` 服务包含 `- dailyhot`（`depends_on`）、`DAILYHOT_BASE_URL: http://dailyhot:6688`、`NO_PROXY` 含 `dailyhot`；
   - `browser-server/ssrf.mjs` 源码中 `BLOCKED_HOSTNAMES` 显式包含 `"dailyhot"` 与 `"yugang-dailyhot"`。
2. 在 `test/browser-ssrf.test.ts:124` 紧下方补充 `"http://dailyhot:6688/"` 与 `"http://yugang-dailyhot:6688/"` 防御性回归用例（注：因单段主机名本就被拦截，该两条为回归锁，由 `compose-dailyhot.test.ts` 锁死显式黑名单条目）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/compose-dailyhot.test.ts`
Expected: FAIL — `compose.yaml` 尚未配置 `dailyhot` 服务，`browser-server/ssrf.mjs` 尚未显式包含 `"dailyhot"` / `"yugang-dailyhot"`。

- [ ] **Step 3: Update `compose.yaml`, `browser-server/ssrf.mjs`, `.env.example`, `AGENTS.md`, `README.md`, `.agents/skills/ops/SKILL.md`**

1. `browser-server/ssrf.mjs:6-24`：在 `"yugang-60s"` 后加入 `"dailyhot"`、`"yugang-dailyhot"`。
2. `compose.yaml`：
   - 顶部注释由五容器更新为六容器，补充 `dailyhot（社区热榜聚合新闻源）`；
   - `fish.depends_on` 加入 `dailyhot`；
   - `fish.environment` 在 `SIXTY_BASE_URL` 下方加入 `DAILYHOT_BASE_URL: http://dailyhot:6688`；
   - `fish.environment.NO_PROXY` 加入 `dailyhot`；
   - 在 `sixty:` 服务块后新增 `dailyhot:` 服务块：
     ```yaml
       dailyhot:
         # 社区热榜聚合新闻源（imsyy/DailyHotApi 多架构 OCI index，amd64/arm64）。
         # 仅内网暴露 http://dailyhot:6688，不发布宿主端口；与 sixty 互补（sixty 保留供 slang 与微博/百度热榜）。
         image: ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e
         container_name: yugang-dailyhot
         restart: unless-stopped
         environment:
           TZ: Asia/Shanghai
     ```
3. `.env.example`：在 `SIXTY_BASE_URL` 注释段落下方新增 `DAILYHOT_BASE_URL` 说明（缺省 `http://127.0.0.1:6688`，容器内由 compose 覆盖为 `http://dailyhot:6688`），并同步容器形态注记段。
4. `AGENTS.md` §4、`README.md`（新闻源描述、`≤1200 字` 成品上限、`news.topics` 枚举及容器栈列表）、`.agents/skills/ops/SKILL.md`（容器总览与 `NO_PROXY` 清单）同步更新。

- [ ] **Step 4: Run tests and validate compose syntax**

Run: `node --test test/compose-dailyhot.test.ts test/browser-ssrf.test.ts && (command -v docker >/dev/null && docker compose config --quiet || true)`
Expected: PASS（两个测试文件全绿；本机若有 docker 则 compose 校验零报错）。

- [ ] **Step 5: Commit**

```bash
git1 add compose.yaml .env.example browser-server/ssrf.mjs test/browser-ssrf.test.ts test/compose-dailyhot.test.ts AGENTS.md README.md .agents/skills/ops/SKILL.md
git1 commit -m "chore(compose): 新增 dailyhot 新闻聚合侧车并补齐 SSRF 隔离"
```

---

### Final Verification & Deployment Checklist (Post-Merge)

全部 4 个 Task 合并完成后，执行最终全量验收：
1. `npm test` — 全量单测通过（零跳过/零失败）。
2. `npm run prompts` — Prompt 与工具包清单检查通过。
3. 线上部署（获用户确认后执行，严格遵守停鱼离线换页顺序与 `Dockerfile.browser` 重建要求）：
   - `git1 push origin main`
   - 先核对线上 `fish.config.json` 的 `news` 块（当前已查为 `{ "targetGroup": "659976571" }`，走默认 `NEWS_DEFAULTS`；若后续曾显式覆盖旧 `topics` 需先评估是否同步更新）
   - 执行标准部署 `.agents/skills/ops/scripts/fish.sh deploy`（拉取含 `dailyhot` 的新 `compose.yaml` → 停鱼 → 离线换页 → `up -d --force-recreate fish`，经 `depends_on` 自动拉起 `yugang-dailyhot` 并使 `DAILYHOT_BASE_URL` / `NO_PROXY` 生效）
   - 在 macmini 上校验 `docker compose config --quiet` 并运行 JSON 探针验证内网 `dailyhot` 真实返回：
     `/usr/local/bin/docker compose exec -T fish node -e "fetch('http://dailyhot:6688/36kr').then(r=>r.json()).then(j=>{if(j.code!==200||!Array.isArray(j.data)||j.data.length===0)process.exit(1);console.log('dailyhot ok',j.data.length)})" </dev/null`
   - 重建并重启 `browser` 侧车使新 `browser-server/ssrf.mjs` 黑名单生效（`Dockerfile.browser` 在构建期 `COPY ssrf.mjs`）：
     `/usr/local/bin/docker compose build browser && /usr/local/bin/docker compose up -d browser`

---

### Independent Plan Review Log

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, model `Kimi-K3.1-Pro`, taskId `24207a72-dfea-4298-9137-b7ec884e379d`)
- **Resolved findings (all 12 applied inline):**
  - Critical #1（`CONTROL_RE` 带 `/g` 导致 `.test()` 跨调用 `lastIndex` 状态泄漏）→ 改用非全局正则 `HAS_CONTROL_OR_SPACE_RE` 并加连续 3 次 NUL 断言。
  - Critical #2（DailyHot 测试 `keywords` 语义歧义）→ 改为 `keywords: []` 清晰覆盖 `mobileUrl` 回退。
  - Critical #3（单条 `FEEDS` 无法测试跨 topic 放行）→ 显式构造双/三 topic 夹具。
  - Critical #4（漏改逐字权威夹具 `test/fixtures/model-input-templates.md`）→ 已纳入 Task 3 的文件、测试与 commit 清单。
  - Critical #5（部署顺序倒置）→ 调整为先执行标准部署拉取新 `compose.yaml` 并随 `depends_on` 拉起 `dailyhot`，再做 JSON 探针验活。
  - Suggestion #6–#9（主 URL 非法回退 `mobileUrl`、核对线上 `fish.config.json` 显式 `topics`、补 `publishedAt` 与空 `data` 失败测试、补 `compose` 结构测试与 JSON 探针）→ 全部吸收进对应 Task 与部署清单。
  - Minor #10–#12（修正 SSRF 断言性质描述、明确重建 `browser` 镜像、同步 `README.md`）→ 全部吸收进 Task 4 与部署清单。
- **Unresolved / Deferred:** 无。
