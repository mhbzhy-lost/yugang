# 新闻板块演进（按板块独立配额、GitHub 高权重与分板块 3 秒间隔播报）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将每日新闻升级为 5 板块差异化配额（`AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2`）、接入 `github`（高权重直通候选池前排且设占比上限防挤爆普通源）与 `dgtle` 并压低 AI 商业财务噪音、取消总篇幅 1200 字硬截断并改为每板块独立消息以 3 秒固定间隔发送。

**Architecture:**
1. **配置与取数层**：在 `news-services.ts` / `news-config.ts` / `news-client.ts` 接入 DailyHot `/github` 与 `/dgtle`，为 `NewsTopicConfig` 增加可选 `maxOutput`（每板块条数上限）与 `prioritySources`（高权重直通源，须为 `sources` 子集）。`collectForTopics` 将 `prioritySources` 过 `exclude` 后无条件置于候选池最前排；当同 topic 还有非 priority 普通源产出候选时，高权重段先拿最多 `Math.max(1, Math.floor(cap / 2))` 条（确保沙盒 60 条下 GitHub 最多 30 条全量进入、内联 20 条下最多 10 条不饿死主流媒体），其余普通源在 `hits` 与 `fallback` 各自组内按源轮转（round-robin）填满剩余槽位，若普通源不足再回填剩余 `priorityItems`。
2. **编辑与渲染层**：把按 topic 独立的配额与重点来源透传到沙盒索引、内联降级任务头、编辑提示词（`agents/news/system.md` 强化 GitHub 权重、压低财报/估值/股价噪音）与 `validateNewsDigest`（保留每条摘要 1–60 字严控）；`renderNewsBroadcast` 移除 1200 字总篇幅硬截断，改为按非空板块输出 `messages: string[]`（首板块附日期头、末板块附收尾语），同时保留 `text` 拼接字段兼容旧账本。
3. **出站节流层**：为 `OutboundPayload` / `OutboundSendOptions` / `SendOptions` 增加可选 `itemIntervalMs?: number`，由新闻发布器在多板块消息时设为 `3000`。`OneBot.sendGroup` 对带 `itemIntervalMs` 的多条批次**一次性原子预占整批时间槽**（首条遵守全局 `sendPacingSeconds`，第 2..N 条按固定 `itemIntervalMs` 顺序排列且不叠加随机抖动，并发普通消息自然排在整批末条之后，彻底杜绝插队拉长间隔）；`drain` 结合首条全局 `sendPacingSeconds` 与 `itemIntervalMs * (items.length - 1)` 动态计算 `stuckMs` 防止合法等待被误判中断。

**Tech Stack:** Node.js (ESM + `--experimental-strip-types`), TypeScript, `node:test`, `node:assert/strict`, `pi-durable`, DailyHotApi (`yugang-dailyhot:6688`).

**Spec:** 本会话用户确认需求（无独立设计文档）：
- 板块与条数：保留 5 板块，按 `AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2` 分配（共 12 条）。
- 源与去噪：接入 DailyHot `/github`（高权重直通入池）与 `/dgtle`；AI 板块轻度排除纯财报/IPO/股价/融资/估值等标题词，编辑提示词要求 AI 板块优先留 1–2 条 GitHub 硬核项目并压低公司财务八卦。
- 篇幅与发送：取消总篇幅 1200 字硬上限（仅保留每条摘要 ≤ 60 字与各板块条数上限）；每个有内容的板块作为独立消息发送，相邻板块间隔固定 3 秒（`3000ms`）。

## Global Constraints

- **仓库维护契约（`AGENTS.md`）**：改代码必须跑 `npm test`，改 prompt 或工具说明必须跑 `npm run prompts`。
- **Git**：优先使用 `git1`，不可用时回退 `git`；提交格式 `type(scope): 中文祈使句`，不含 AI 署名。
- **配置与文档同步**：`src/news-config.ts` / `src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example`、`README.md` 与消费链路透传（`news-runtime.ts` / `news-agent.ts` / `news-sandbox.ts`）必须同步更新。
- **提示词边界**：模型可见文案只放 `agents/news/system.md` / `prompt/messages.md` / `src/tools/config/TOOL.md`，禁止在 `src/` 内嵌提示词；`agents/news/system.md` 必须继续包含全部 4 个 `NEWS_AGENT_TOOL_NAMES` 与 `{{persona}}` / `{{max}}` 占位符。
- **向后兼容与有意行为变更**：
  - 老配置不写 `maxOutput` / `prioritySources` 时合法且回落 `perTopicOutput`；
  - 多普通源合并改为组内按源轮转（`interleaveBySource`）是**有意行为变更**（防止单一高频媒体垄断候选池；单源 topic 仍与旧顺序等价）；
  - 老 durable 账本 `NewsBroadcast` 缺 `messages` 时发布器回退 `[broadcast.text]` 且不附 `itemIntervalMs`；
  - 普通出站不传 `itemIntervalMs` 时完全沿用全局 `sendPacingSeconds` 与随机抖动。
- **工作区安全**：当前主工作区存在与本任务无关的未提交改动（`react` 恢复等），执行阶段必须在基于 `HEAD` 新建的独立 `git worktree` 中进行，不得触碰主工作区未提交文件。

## Review Focus

1. **高权重源（`github`）既不漏筛也不挤爆普通源**：无中文关键词的 `github` 热门项目（如 `antirez/ds4`）必须直通前排；当 `github` 条数超过 `cap / 2` 且存在普通源候选时，最多先占 `floor(cap / 2)`（内联 20 → 10，沙盒 60 → 30），留足空间给普通媒体，且 `github` 单源宕机时平滑降级到普通源（Task 1 测试锁定）。
2. **沙盒与内联降级双路径均精确拿到分板块配额**：即使运行时已预先调用 `buildNewsCandidateInput` 传入 `options.candidates`，无沙盒或沙盒写盘失败降级内联时，子代理任务文本仍清晰列出各板块专属上限与重点来源，且 `validateNewsDigest` 严格按板块独立上限校验（Task 2 测试锁定）。
3. **旧 durable 账本无 `messages` 字段的恢复兼容**：重启恢复旧账本里仅含 `{ text, links }` 的 `NewsBroadcast` 时，`createNewsPublisher.enqueue` 必须回退 `items: [broadcast.text]` 且不附 `itemIntervalMs`（Task 2 / Task 3 测试锁定）。
4. **`itemIntervalMs: 3000` 与并发普通发送、全局 `sendPacingSeconds`（6s / 0s）的交互**：整批原子预占时间槽，第 1 条尊重全局配速，第 2..N 条严格间隔 `3000ms`（不被全局 6s 拉长、不被全局 0s 刷屏、不被并发普通群消息插队打断），末条发完后正常刷新 `#lastSentAt` 且中途失败正确回滚末槽并带 `sentIds`（Task 3 测试锁定）。
5. **`drain` 卡死阈值兼顾首条全局配速与多板块总跨度**：当 `sendPacingSeconds = 60` 且新闻含多板块（如 5 板块 × 3s = 12s）或板块数较多（如 10 板块 × 3s = 27s）导致发送段耗时超过 30 秒时，`drainConversation` 按 `Math.max(STUCK_SENDING_MS, firstPacingMs + extraSpanMs + 15_000)` 判定，绝不把合法等待中的队首误判中断丢弃（Task 3 测试锁定）。

---

## File Structure

- **Task 1（源扩展、板块独立配额与高权重保底入池）**
  - Modify: `src/external/news-services.ts`（新增 DailyHot 源 `github` → `/github`、`dgtle` → `/dgtle`）
  - Modify: `src/news-config.ts`（`NEWS_SOURCES`、`NewsTopicConfig` 新增可选 `maxOutput`/`prioritySources`、`NEWS_DEFAULTS.topics` 升级为 5 板块差异化配额与源/词表、`checkNewsTopics` 校验）
  - Modify: `src/external/news-client.ts`（`NEWS_SOURCE_IDS`、`NEWS_SOURCE_LABELS`、`NewsTopicQuery.prioritySources`、`collectForTopics` 高权重保底直通 + 占比上限 + 普通源轮转）
  - Modify: `src/fish-config.ts`（`NEWS_TOPIC_SCHEMA` 与注释同步）
  - Modify: `fish.config.example`（`news.topics` 与 `_news` 注释同步）
  - Modify: `src/tools/config/TOOL.md`（`news` 字段表说明同步，明确 `prioritySources` 须为 `sources` 子集）
  - Modify: `README.md`（更新 `news.topics` 新字段与 27 源说明）
  - Test: `test/news-dailyhot.test.ts`、`test/news-client.test.ts`、`test/fish-config-schema.test.ts`

- **Task 2（按板块独立配额透传、无总长截断分板块渲染与编辑提示词）**
  - Modify: `src/external/news-broadcast.ts`（导出 `NEWS_ITEM_SUMMARY_MAX_CHARS = 60`、`NEWS_SECTION_INTERVAL_MS = 3_000`、`topicOutputLimitOf`、`topicLimitsOf`、`prioritySourcesByTopicOf`；`validateNewsDigest` 支持可选 `topicLimits`；`renderNewsBroadcast` 取消 1200 字硬截断，按非空板块产出 `{ text, messages, links }`）
  - Modify: `src/external/news-runs.ts`（`NewsBroadcast` 增加可选 `messages?: string[]`）
  - Modify: `src/external/news-sandbox.ts`（`news/index.md` 更新排序说明并按板块展示独立条数上限与重点来源；`buildNewsSandboxTask` 逐板块标明上限）
  - Modify: `src/external/news-agent.ts`（`NewsSubagentOptions` 增加可选 `topicLimits` / `prioritySourcesByTopic`，透传至沙盒、内联降级任务头与 `validateNewsDigest`）
  - Modify: `src/external/news-runtime.ts`（从单次 `getNewsConfig()` 快照构造 `topicLimits` 与 `prioritySourcesByTopic` 传入 `runNewsSubagent`；`createNewsPublisher.enqueue` 优先取 `broadcast.messages` 并对旧账本回退 `[broadcast.text]`）
  - Modify: `agents/news/system.md`（升级编辑选材原则：按板块独立上限交稿、AI 板块高权重保留 1–2 条 GitHub 开源项目并压低商业财务八卦、数码聚焦硬件、军事宁缺毋滥）
  - Modify: `prompt/messages.md`（更新 `news_*` 注释，去掉已废弃的 1200 字裁剪说明）
  - Modify: `README.md`（更新新闻播报小节，去掉 ≤1200 字裁剪描述，说明分板块独立消息与 3 秒间隔）
  - Test: `test/news-preparation.test.ts`、`test/news-agent.test.ts`、`test/news-runtime-module.test.ts`

- **Task 3（多条消息固定间隔 `itemIntervalMs` 全链路透传与 3 秒原子排槽节流）**
  - Modify: `src/tools/say-shared.ts`（`OutboundPayload` 增加可选 `itemIntervalMs?: number`）
  - Modify: `src/fish/types.ts`（`FishOptions` 增加可选 `sendPacingSeconds?: () => number`）
  - Modify: `src/app/runtime.ts`（`openFish` 注入 `sendPacingSeconds: () => currentConfig().sendPacingSeconds`）
  - Modify: `src/fish/drain.ts`（向 `options.emit` 透传 `itemIntervalMs`；结合 `sendPacingSeconds` 与 `itemIntervalMs * (items.length - 1)` 动态计算 `stuckMs`）
  - Modify: `src/app/emit.ts`（仅向 `adapter.sendText` 透传 `itemIntervalMs`，绝不透传给 `sendImage`）
  - Modify: `src/channel/types.ts`（`OutboundSendOptions` 增加可选 `itemIntervalMs?: number`）
  - Modify: `src/qq/types.ts`（`SendOptions` 增加可选 `itemIntervalMs?: number`）
  - Modify: `src/adapters/qq/index.ts`（拆分 `textSendOptionsOf` 与 `imageSendOptionsOf`，仅文本发送透传 `itemIntervalMs`）
  - Modify: `src/qq/onebot.ts`（新增 `#pacedSendBatch` 原子预占整批槽位；`sendGroup` 指定 `itemIntervalMs` 时首条守全局配速、第 2..N 条固定间隔且防并发插队、不叠随机抖动、中途失败准确回滚槽位并附 `sentIds`）
  - Modify: `src/external/news-runtime.ts`（`createNewsPublisher.enqueue` 在 `items.length > 1` 时附带 `itemIntervalMs: NEWS_SECTION_INTERVAL_MS`）
  - Test: `test/qq-adapter.test.ts`、`test/news-runtime-module.test.ts`、`test/news-broadcast-pacing.test.ts`（Create）

> **并行性说明**：Task 1 → Task 2 → Task 3 存在串行接口依赖（Task 2 消费 Task 1 的 `NewsTopicConfig.maxOutput` / `prioritySources`；Task 3 消费 Task 2 的 `NewsBroadcast.messages` 与 `NEWS_SECTION_INTERVAL_MS`），必须严格**串行**执行。

---

### Task 1: 接入 `github` / `dgtle` 源、板块独立配额与高权重保底入池

**Depends on:** `none`

**Files:**
- Modify: `src/external/news-services.ts:19-57`
- Modify: `src/news-config.ts:16-160`
- Modify: `src/external/news-client.ts:97-205,778-837`
- Modify: `src/fish-config.ts:890-907`
- Modify: `fish.config.example:21-58,86`
- Modify: `src/tools/config/TOOL.md:41`
- Modify: `README.md:345-347`
- Test: `test/news-dailyhot.test.ts`、`test/news-client.test.ts`、`test/fish-config-schema.test.ts`

**Interfaces:**
- Produces:
  - `DAILYHOT_ROUTES` 新增 `github: "/github"`、`dgtle: "/dgtle"`（总计 19 路由）
  - `NEWS_SOURCES` / `NEWS_SOURCE_IDS` 新增 `"github"`、`"dgtle"`（总计 27 源）；`NEWS_SOURCE_LABELS` 映射 `github: "GitHub"`、`dgtle: "数字尾巴"`
  - `NewsTopicConfig` 新增可选字段：`maxOutput?: number`（整数 `1–10`）、`prioritySources?: string[]`（须为本 topic `sources` 子集）
  - `NEWS_DEFAULTS.topics` 顺序与配额固定为：
    1. `AI`（`maxOutput: 4`，`sources: ["github", "36kr", "ithome", "sspai", "geekpark"]`，`prioritySources: ["github"]`）
    2. `科技数码`（`maxOutput: 2`，`sources: ["dgtle", "ifanr", "ithome", "sspai", "geekpark", "36kr"]`）
    3. `时政`（`maxOutput: 2`，`sources: ["thepaper", "qq_news", "sina_news"]`）
    4. `军事`（`maxOutput: 2`，`sources: ["thepaper", "qq_news", "sina_news", "toutiao", "weibo_hot"]`）
    5. `趣闻二次元`（`maxOutput: 2`，保留既有 9 源、23 关键词、8 排除词）
  - `NewsTopicQuery` 新增可选字段：`prioritySources?: readonly string[]`

- [ ] **Step 1: Write failing tests for new sources, topic `maxOutput`/`prioritySources` validation, and bounded priority + round-robin pooling**

在 `test/news-dailyhot.test.ts` 更新并补充断言：
- `DAILYHOT_ROUTES` 含 `github: "/github"` 与 `dgtle: "/dgtle"`（共 19 键）；`newsSourceLabelOf("github") === "GitHub"`、`newsSourceLabelOf("dgtle") === "数字尾巴"`；
- `NEWS_DEFAULTS.topics.map((t) => [t.name, t.maxOutput])` 严格等于 `[["AI", 4], ["科技数码", 2], ["时政", 2], ["军事", 2], ["趣闻二次元", 2]]`；
- `AI` 板块 `sources` 首项为 `"github"`、`prioritySources` 等于 `["github"]`、`exclude` 包含 `"财报"` / `"IPO"` / `"股价"` / `"融资"` / `"估值"` 且**不含** `"上市"`；`科技数码` 含 `"dgtle"`；
- 保留对 `fish.config.example` 的 `news.topics` `deepEqual NEWS_DEFAULTS.topics` 断言。

在 `test/news-client.test.ts` 新增 4 个用例（覆盖 Review Focus #1）：
- `prioritySources 直通候选池最前排`：构造 `github` 返回 2 条纯英文且不含中文关键词的条目（含 `{ title: "ds4", desc: "DeepSeek 4 Flash and PRO local inference engine for Metal, CUDA and ROCm", url: "https://github.com/antirez/ds4" }`），`36kr` 返回 10 条均含 `"AI"` 关键词的条目，`perTopicInput: 5`、`prioritySources: ["github"]`；断言输出前 2 条必为 `github`（含 `ds4`），其余 3 条来自 `36kr`。
- `prioritySources 占比上限防挤爆普通源（内联 20 与沙盒 60 两组）`：
  - 内联 `perTopicInput: 20`：`github` 返回 25 条、`36kr` 返回 15 条；断言输出共 20 条，前 10 条为 `github`、后 10 条为 `36kr`（GitHub 不挤爆普通源）；若 `36kr` 只返回 4 条，则输出共 20 条，含 `36kr` 全部 4 条 + `github` 回填至 16 条；
  - 沙盒 `perTopicInput: 60`：`github` 返回 40 条、`36kr` 返回 40 条；断言输出共 60 条，前 30 条为 `github`、后 30 条为 `36kr`。
- `prioritySources 仍遵守 exclude 过滤且宕机时平滑降级`：`github` 返回 500 失败、`36kr` 正常返回，断言不抛错且 AI 板块正常返回 `36kr` 条目；若 `github` 条目标题命中 `exclude` 则仍被剔除。
- `多普通源命中词按源轮转防单一高频源垄断`：无 `prioritySources`、`sources: ["36kr", "geekpark"]`、`36kr` 返回 5 条均命中关键词、`geekpark` 返回 5 条均命中关键词、`perTopicInput: 4`；断言结果包含来自 `36kr` 和 `geekpark` 各 2 条（交替入池）。

在 `test/fish-config-schema.test.ts` 新增用例：
- `news.topics` 合法 `maxOutput: 4` 与 `prioritySources: ["github"]` 原样保留；
- 非法 `maxOutput`（如 `0`、`11`、`1.5`、`"4"`）告警并忽略该字段（不丢弃整条 topic）；
- `prioritySources` 含不在本 topic `sources` 内的源（如 `{ sources: ["36kr"], prioritySources: ["github"] }`）时告警并剔除非法项，去重保留合法项。

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/news-dailyhot.test.ts test/news-client.test.ts test/fish-config-schema.test.ts`
Expected: FAIL（`DAILYHOT_ROUTES` 缺 `github`/`dgtle`、`maxOutput`/`prioritySources` 未知键告警、`ds4` 未直通前排 / 占比上限未生效）。

- [ ] **Step 3: Implement new sources, topic config schema, defaults, bounded priority pooling, and config/docs sync**

1. `src/external/news-services.ts`：`DailyHotSourceId` 与 `DAILYHOT_ROUTES` 增加 `github: "/github"`、`dgtle: "/dgtle"`。
2. `src/news-config.ts`：
   - `NEWS_SOURCES` 追加 `"github"`、`"dgtle"`；
   - `NewsTopicConfig` 增加可选 `maxOutput?: number`、`prioritySources?: string[]`；`NEWS_TOPIC_KEYS` 追加 `"maxOutput"`、`"prioritySources"`；
   - `checkNewsTopics` 校验 `maxOutput`（`typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10`，非法记 `${at}.maxOutput 必须是 1–10 的整数，已忽略`）与 `prioritySources`（须为字符串数组且仅保留出现在本 topic `sources` 内的项并去重；非数组记 `${at}.prioritySources 必须是字符串数组，已忽略`；存在不在本 topic `sources` 内的项记 `${at}.prioritySources 有来源不在本 topic 的 sources 内，已剔除`；合法且非空时挂在输出 topic 上）；
   - 更新 `NEWS_DEFAULTS.topics` 为 5 板块（AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2）：
     - `AI`: `sources: ["github", "36kr", "ithome", "sspai", "geekpark"]`, `prioritySources: ["github"]`, `maxOutput: 4`, `keywords: ["AI", "人工智能", "大模型", "机器学习", "AIGC", "LLM", "Agent", "智能体", "DeepSeek", "Claude", "GPT", "Gemini", "OpenAI", "Anthropic", "开源", "推理", "inference", "算力"]`, `exclude: ["财报", "季报", "IPO", "股价", "市值", "营收", "净利", "净利润", "亏损", "融资", "估值", "募资", "套现", "减持"]`
     - `科技数码`: `sources: ["dgtle", "ifanr", "ithome", "sspai", "geekpark", "36kr"]`, `maxOutput: 2`, `keywords: ["科技", "数码", "手机", "芯片", "发布会", "相机", "电脑", "耳机", "显卡", "硬件"]`, `exclude: ["财报", "季报", "IPO", "股价", "市值", "营收", "净利", "净利润"]`
     - `时政`: `sources: ["thepaper", "qq_news", "sina_news"]`, `maxOutput: 2`, `keywords: ["时政", "国内", "国际", "外交", "政策"]`, `exclude: []`
     - `军事`: `sources: ["thepaper", "qq_news", "sina_news", "toutiao", "weibo_hot"]`, `maxOutput: 2`, `keywords: ["军事", "国防", "军演", "战机", "军舰"]`, `exclude: []`
     - `趣闻二次元`: `maxOutput: 2`，其余 `sources`/`keywords`/`exclude` 保持不变。
3. `src/external/news-client.ts`：
   - `NEWS_SOURCE_IDS` 与 `NEWS_SOURCE_LABELS` 追加 `github: "GitHub"`、`dgtle: "数字尾巴"`；
   - `NewsTopicQuery` 增加 `prioritySources?: readonly string[]`；
   - `collectForTopics` 改造入池算法（去重键仍为 `${item.url}\n${item.title}`）：
     - 解析本 topic 合法且属于 `sources` 的 `priorityList`（去重）与 `regularSources`；
     - `priorityDeduped`：按 `priorityList` 顺序收集经 `exclude` 过滤并去重后的高权重条目（不要求命中 `keywords`）；
     - `regularDeduped`：对 `regularSources` 逐源过 `exclude`，分别按源拆分 `hits`（命中 `keywords`）与 `fallback`，再分别用 `interleaveBySource` 跨源轮转，合并后按同一去重键去重（同时跳过已出现在 `priorityDeduped` 前段的同篇条目）；
     - 占比均衡合并：
       - 若 `regularDeduped.length === 0`，直接取 `priorityDeduped.slice(0, cap)`；
       - 否则 `priorityTake = Math.min(priorityDeduped.length, Math.max(1, Math.floor(cap / 2)))`；先取 `priorityDeduped.slice(0, priorityTake)`，再从 `regularDeduped`（跳过已取去重键）补至 `cap`，若仍未满 `cap`，再用 `priorityDeduped.slice(priorityTake)` 补齐余位。
4. 同步更新 `src/fish-config.ts`（`NEWS_TOPIC_SCHEMA` 注释与结构）、`fish.config.example`（`news.topics` 与 `_news` 注释）、`src/tools/config/TOOL.md`（`news` 白名单说明，明确 `prioritySources` 须同时列入 `sources`）、`README.md:345-347`（同步新字段与源清单）。

- [ ] **Step 4: Run targeted tests and prompt checks**

Run: `node --test test/news-dailyhot.test.ts test/news-client.test.ts test/fish-config-schema.test.ts test/deps.test.ts && npm run prompts`
Expected: PASS（全部通过且零告警）。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/news-services.ts src/news-config.ts src/external/news-client.ts src/fish-config.ts fish.config.example src/tools/config/TOOL.md README.md test/news-dailyhot.test.ts test/news-client.test.ts test/fish-config-schema.test.ts
git1 commit -m "feat(news): 接入 GitHub 与数字尾巴源并支持分板块配额与高权重入池"
```

---

### Task 2: 透传板块独立配额、无总长截断分板块渲染与编辑提示词升级

**Depends on:** `Task 1`

**Files:**
- Modify: `src/external/news-broadcast.ts:1-252`
- Modify: `src/external/news-runs.ts:16-20`
- Modify: `src/external/news-sandbox.ts:64-215`
- Modify: `src/external/news-agent.ts:77-248`
- Modify: `src/external/news-runtime.ts:74-96,143-216`
- Modify: `agents/news/system.md:1-29`
- Modify: `prompt/messages.md:112-117`
- Modify: `README.md:128-143`
- Test: `test/news-preparation.test.ts`、`test/news-agent.test.ts`、`test/news-runtime-module.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `NewsTopicConfig.maxOutput` / `prioritySources`、`NEWS_DEFAULTS.topics`
- Produces:
  - `src/external/news-broadcast.ts`:
    - `export const NEWS_ITEM_SUMMARY_MAX_CHARS = 60;`
    - `export const NEWS_SECTION_INTERVAL_MS = 3_000;`
    - `export function topicOutputLimitOf(topic: string, fallback: number, topicLimits?: ReadonlyMap<string, number>): number`
    - `export function topicLimitsOf(topics: readonly Pick<NewsTopicConfig, "name" | "maxOutput">[]): Map<string, number>`
    - `export function prioritySourcesByTopicOf(topics: readonly Pick<NewsTopicConfig, "name" | "prioritySources">[]): Map<string, readonly string[]>`
    - `renderNewsBroadcast(day, digest, index, messages): { text: string; messages: string[]; links: string[] }`（无总篇幅硬截断，每个非空板块一条独立消息：首板块顶部带 `news_header`，末板块底部带 `news_closing`；`text = messages.join("\n\n")`；0 条有效内容返回 `{ text: "", messages: [], links: [] }`）
    - `validateNewsDigest(raw, feeds, candidates, perTopicOutput, topicLimits?): NewsDigestValidation`
  - `src/external/news-runs.ts`:
    - `NewsBroadcast` 增加可选 `messages?: string[]`
  - `src/external/news-agent.ts`:
    - `NewsSubagentOptions` 增加可选 `topicLimits?: ReadonlyMap<string, number>`、`prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>`
    - `buildNewsAgentTask(candidates, options?)`：无 `options` 时仍原样返回 `candidates.prompt`（向后兼容既有测试）；传入 `options`（`feeds` / `perTopicOutput` / `topicLimits` / `prioritySourcesByTopic`）时在内联清单顶部附带各板块独立上限与重点来源说明，保证**无论 `candidates` 是否预构建，无沙盒与沙盒降级两条内联路径都能看到分板块配额**。

- [ ] **Step 1: Write failing tests for per-topic quota validation, multi-message broadcast rendering, sandbox & inline fallback quota visibility, and legacy broadcast fallback**

在 `test/news-preparation.test.ts` 更新并新增用例：
- `validateNewsDigest 支持按 topic 独立上限`：`topicLimits = new Map([["AI", 4], ["军事", 2]])`、`perTopicOutput = 5` 时：AI 提交 4 条通过、提交 5 条拒绝（错因含 `AI` 与 `4`）；军事提交 2 条通过、提交 3 条拒绝（错因含 `军事` 与 `2`）；未在 `topicLimits` 的板块回落 `perTopicOutput`；单条 `summary` 超 60 字（`NEWS_ITEM_SUMMARY_MAX_CHARS`）仍被拒绝。
- `renderNewsBroadcast 取消总长截断并按非空板块输出独立 messages`：
  - 构造 5 板块共 12 条（每条均合法 ≤60 字摘要，配合真实长度 URL 使总字数 > 1800 字，先过 `validateNewsDigest` 校验再渲染），断言 `rendered.messages.length === 5`、`rendered.links.length === 12`（全部 5 个板块均完整保留）；
  - `messages[0]` 以 `「2026-11-07 新闻速递」\n▸ AI\n` 开头且不含 `——`；
  - `messages[1..3]` 各自以 `▸ <板块>\n` 开头，不含日期头也不含收尾语；
  - `messages[4]` 以 `▸ 趣闻二次元\n` 开头并以 `\n——<closing>` 结尾；
  - `rendered.text === rendered.messages.join("\n\n")`；
  - 仅有 1 个非空板块时 `messages.length === 1`，同时含日期头与收尾语；
  - 全空或全部 `sourceRef` 无效时返回 `{ text: "", messages: [], links: [] }`。

在 `test/news-agent.test.ts` 更新并新增用例（覆盖 Review Focus #2）：
- 沙盒模式下传入 `topicLimits` 与 `prioritySourcesByTopic` 时：`news/index.md` 标出各板块专属条数上限（如 `最多 4 条`、`最多 2 条`）、重点来源（`GitHub`）及更新后的排序说明（不含过时“其余按源序追加”冲突文案），initial task 逐板块标明上限，`submit_news_digest` 强制校验各板块独立上限；
- **内联模式（未传 `sandboxClient`）与沙盒写盘失败降级模式**：即使预先传入 `options.candidates = buildNewsCandidateInput(feeds)`，模型收到的 user task 仍包含各板块专属上限（如 `AI（最多 4 条）`、`科技数码（最多 2 条）`）与重点来源提示；
- `agents/news/system.md` 仍包含全部 4 个 `NEWS_AGENT_TOOL_NAMES`、`{{persona}}`、`{{max}}`，且包含 GitHub 开源优先与过滤财报/估值/股价噪音的指引；
- `publisher.enqueue` 断言多板块 `messages` 作为多条 `items` 入队。

在 `test/news-runtime-module.test.ts` 新增用例（覆盖 Review Focus #3）：
- `createNewsPublisher.enqueue`：当 `broadcast` 含 `messages: ["板块1", "板块2"]` 时，`fish.enqueue` 收到 `items: ["板块1", "板块2"]`；当旧账本 `broadcast` 只有 `{ text: "旧早报", links: [...] }`（无 `messages`）时，回退 `items: ["旧早报"]`。

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/news-preparation.test.ts test/news-agent.test.ts test/news-runtime-module.test.ts`
Expected: FAIL（`renderNewsBroadcast` 仍受 1200 字截断且无 `messages`、`validateNewsDigest` 忽略 `topicLimits`、预构建 `candidates` 内联降级路径看不到分板块配额）。

- [ ] **Step 3: Implement per-topic limits, multi-message rendering, sandbox/inline metadata, and prompt/docs update**

1. `src/external/news-runs.ts`：`NewsBroadcast` 增加可选 `messages?: string[]`。
2. `src/external/news-broadcast.ts`：
   - 导出 `NEWS_ITEM_SUMMARY_MAX_CHARS = 60`、`NEWS_SECTION_INTERVAL_MS = 3_000`、`topicOutputLimitOf`、`topicLimitsOf`、`prioritySourcesByTopicOf`；
   - 移除 `NEWS_BROADCAST_MAX_CHARS` 硬截断，改造 `renderNewsBroadcast(day, digest, index, messages)`：
     - 过滤出含有效 `index.get(item.sourceRef)` 条目的非空板块；若全部为空或缺少核心模板则返回 `{ text: "", messages: [], links: [] }`；
     - 为每个非空板块组装单条消息：`[...(isFirst ? [headerLine] : []), topicLine, ...entryLines, ...(isLast && closingLine ? [closingLine] : [])].join("\n")`；
     - 返回 `{ text: sectionMessages.join("\n\n"), messages: sectionMessages, links }`。
   - `validateNewsDigest` 增加可选第 5 参数 `topicLimits?: ReadonlyMap<string, number>`，按 `topicOutputLimitOf(topic, perTopicOutput, topicLimits)` 校验板块条数上限，摘要长度校验复用 `NEWS_ITEM_SUMMARY_MAX_CHARS`。
3. `src/external/news-sandbox.ts`：
   - `NewsSandboxWriteOptions` 与 `buildNewsSandboxTask` options 新增可选 `topicLimits?: ReadonlyMap<string, number>`、`prioritySourcesByTopic?: ReadonlyMap<string, readonly string[]>`；
   - `renderIndexFile` 更新排序说明为真实口径（「条目排序：配置了重点来源的板块优先置顶该来源条目，其余普通来源按关键词命中优先并跨源轮转兜底。」），在各板块下注明专属上限（`- 上限：最多 N 条`）与重点来源（`- 重点来源：GitHub`）；
   - `buildNewsSandboxTask` 在板块列表逐行标明各自上限（`- ${topic.topic}（最多 ${limit} 条）：...`）。
4. `src/external/news-agent.ts`：
   - `NewsSubagentOptions` 新增可选 `topicLimits`、`prioritySourcesByTopic`，透传给 `writeNewsCandidatesToSandbox`、`buildNewsSandboxTask` 与 `validateNewsDigest`；
   - `buildNewsAgentTask(candidates, options?)`：无 `options` 时直接返回 `candidates.prompt`；传入 `options` 且存在 `topicLimits` 或 `prioritySourcesByTopic` 时，在候选清单顶部插入板块配额与重点来源导览行（`withNewsDayHeader` 之后），确保内联与沙盒降级路径（即便调用方预先传入 `candidates`）均可见分板块配额。
5. `src/external/news-runtime.ts`：
   - 在 `agent` 回调读取 `const news = getNewsConfig()`，算出 `topicLimitsOf(news.topics)` 与 `prioritySourcesByTopicOf(news.topics)` 传给 `runNewsSubagent`；
   - `renderNewsBroadcast` 返回 `{ text, messages, links }` 直接作为 `NewsBroadcast`；检查 `!broadcast.text || broadcast.links.length === 0`；
   - `createNewsPublisher.enqueue` 取 `const items = broadcast.messages && broadcast.messages.length > 0 ? broadcast.messages : [broadcast.text];` 入队。
6. `agents/news/system.md`、`prompt/messages.md`、`README.md`：
   - 更新 `agents/news/system.md`：
     - 保留 `{{persona}}`、`{{max}}` 与全部 4 个工具名（`sandbox_read` / `sandbox_grep` / `search` / `submit_news_digest`）；
     - 在「编辑底线」增加分板块选材准绳：
       - AI 板块优先看 `GitHub` 开源热点（推理引擎、新模型、Agent / 工程框架与高星实用工具，有够格项目时尽量留出 1–2 条）、重磅模型与技术突破；主动剔除或压低 AI 公司财报、估值、融资、股价、高管口水仗等纯商业财务新闻（除非涉及重大行业格局变动）；
       - 科技数码侧重硬件新品、芯片、影像、终端设备与实测体验，不与 AI 重复；
       - 军事板块宁缺毋滥，不把普通航天、科考或社会奇闻硬塞进军事；
     - 在「提交规则」说明每个板块按任务中标注的各自条数上限交稿（未单独标注的板块最多 `{{max}}` 条），每条 `summary` 不超过 60 字。
   - 更新 `prompt/messages.md:112-113` 注释与 `README.md:128-143`（说明无总长 1200 字截断、按非空板块独立消息渲染、板块间 3 秒间隔、每条摘要 ≤60 字）。

- [ ] **Step 4: Run targeted tests and prompt checks**

Run: `node --test test/news-preparation.test.ts test/news-agent.test.ts test/news-runtime-module.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS（全部通过）。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/news-broadcast.ts src/external/news-runs.ts src/external/news-sandbox.ts src/external/news-agent.ts src/external/news-runtime.ts agents/news/system.md prompt/messages.md README.md test/news-preparation.test.ts test/news-agent.test.ts test/news-runtime-module.test.ts
git1 commit -m "feat(news): 按板块独立消息无总长截断渲染并升级编辑选材提示词"
```

---

### Task 3: 出站多条固定间隔 `itemIntervalMs` 全链路透传与板块间 3 秒原子排槽节流

**Depends on:** `Task 2`

**Files:**
- Modify: `src/tools/say-shared.ts:24-42`
- Modify: `src/fish/types.ts`（`FishOptions` 增加可选 `sendPacingSeconds?: () => number`）
- Modify: `src/app/runtime.ts`（`openFish` 透传 `sendPacingSeconds`）
- Modify: `src/fish/drain.ts:43-143`
- Modify: `src/app/emit.ts:47-68`
- Modify: `src/channel/types.ts:198-203`
- Modify: `src/qq/types.ts:191-200`
- Modify: `src/adapters/qq/index.ts:130-134,181-210`
- Modify: `src/qq/onebot.ts:953-1038`
- Modify: `src/external/news-runtime.ts:74-96`
- Test: `test/qq-adapter.test.ts`、`test/news-runtime-module.test.ts`
- Create: `test/news-broadcast-pacing.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `NEWS_SECTION_INTERVAL_MS = 3_000`、`NewsBroadcast.messages`
- Produces:
  - `OutboundPayload.itemIntervalMs?: number`
  - `OutboundSendOptions.itemIntervalMs?: number`
  - `SendOptions.itemIntervalMs?: number`
  - `FishOptions.sendPacingSeconds?: () => number`
  - `OneBot.sendGroup(groupId, texts, options)`：当 `options.itemIntervalMs` 为有限非负数且 `texts.length > 0` 时，经 `#pacedSendBatch` **一次性原子预占整批槽位**（`slot_0 = max(now, prev + globalPacingMs)`、`slot_k = slot_0 + k * itemIntervalMs`，立即将 `#lastSentAt` 设为 `slot_{n-1}`），不叠 `delay()` 抖动；并发普通发送自动排在整批之后，中途失败若无人后继预占则将 `#lastSentAt` 回滚到上一成功槽（第 0 条失败则回滚到 `previous`）并附带 `sentIds`
  - `createNewsPublisher.enqueue`：`items.length > 1` 时附带 `itemIntervalMs: NEWS_SECTION_INTERVAL_MS`（`3000`），单条（含旧账本回退）不附带

- [ ] **Step 1: Write failing tests for `itemIntervalMs` propagation, atomic batch pacing under concurrent sends, image isolation, and `drain` stuck-window extension**

1. 在 `test/qq-adapter.test.ts` 新增用例：
   - `sendText` 传入 `{ itemIntervalMs: 3000 }` 时，`client.sendGroup` 收到的 `SendOptions` 精确透传 `itemIntervalMs: 3000`；未传时不包含该键；
   - `sendImage` 即使收到 `{ itemIntervalMs: 3000 }`，`client.sendImageGroup` 收到的 options 绝不包含 `itemIntervalMs`。
2. 在 `test/news-runtime-module.test.ts` 扩展 `createNewsPublisher` 测试：
   - 多板块 `broadcast.messages`（长度 ≥ 2）入队时，`fish.enqueue` 收到 `payload.items === broadcast.messages` 且 `payload.itemIntervalMs === 3000`；
   - 单板块或旧账本（无 `messages`）入队时，`payload.itemIntervalMs === undefined`。
3. 新建 `test/news-broadcast-pacing.test.ts`（用短时间常量如 `itemIntervalMs: 40` / 全局 `pacingSeconds: 0.14` 保持单测 < 1s，覆盖 Review Focus #4、#5）：
   - **全局 `sendPacingSeconds` 更大（0.14s = 140ms）+ 并发普通群消息插队测试**：
     - 先发 1 条普通消息刷新 `#lastSentAt`；
     - 立即并发发起 `sendGroup(g, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 })`；
     - 在板块 1 发出后、板块 2 等待期间，并发发起一条普通 `sendGroup(g, ["插队回复"])`；
     - 断言：
       1. 发出顺序严格为 `["板块1", "板块2", "板块3", "插队回复"]`（绝不插队进板块之间）；
       2. 板块 1 等足全局配速（距前一条 ≥ 120ms）；
       3. 板块 2 距板块 1、板块 3 距板块 2 均约 `40ms`（远低于 140ms，不被全局配速拉长，也不叠加随机抖动）；
       4. `"插队回复"` 距板块 3 ≥ 120ms（遵守全局配速）。
   - **全局 `sendPacingSeconds = 0`（关闭全局配速）场景**：
     - 调 `sendGroup(g, ["板块1", "板块2", "板块3"], { itemIntervalMs: 40 })`，断言板块间仍严格间隔 ≥ 35ms（不被全局 0s 打成刷屏）。
   - **中途失败槽位回滚与 `sentIds`**：
     - 第 2 条抛错时，错误带 `sentIds` 含第 1 条 ID，且 `#lastSentAt` 回滚到第 1 条槽位（后续消息无需等本应发第 3 条的未来槽位）。
   - **`installDrain` 透传 `itemIntervalMs` 与 `stuckMs`（兼顾首条全局配速 + 板块间跨度）**：
     - 队首带 `items: ["A", "B"]`, `itemIntervalMs: 3000` 时，`options.emit` 收到 `itemIntervalMs: 3000`；
     - 队首处于 `status: "sending"`、全局 `sendPacingSeconds: () => 60`、5 板块 `itemIntervalMs: 3000`（总预计 `60_000 + 12_000 + 15_000 = 87_000ms`）：`age = 50_000ms` 时 `drainConversation` **不**丢弃队首；`age = 88_000ms` 时才按中断丢弃；
     - 队首处于 `status: "sending"`、10 板块 `itemIntervalMs: 3000`、全局 `sendPacingSeconds: () => 0`（`27_000 + 15_000 = 42_000ms`）：`age = 35_000ms` 时不丢弃，`age = 43_000ms` 时按中断丢弃。

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/qq-adapter.test.ts test/news-runtime-module.test.ts test/news-broadcast-pacing.test.ts`
Expected: FAIL（`itemIntervalMs` 未透传、并发普通发送可插队进批次、`drain` 在 35s/50s 提前误丢队首）。

- [ ] **Step 3: Implement `itemIntervalMs` propagation, `#pacedSendBatch` atomic slot reservation, and `drain` `stuckMs`**

1. `src/tools/say-shared.ts`：`OutboundPayload` 增加可选 `itemIntervalMs?: number`。
2. `src/fish/types.ts`：`FishOptions` 增加可选 `sendPacingSeconds?: () => number`；`src/app/runtime.ts` 在 `openFish` 传入 `sendPacingSeconds: () => currentConfig().sendPacingSeconds`。
3. `src/fish/drain.ts`：
   - 抽取 `stuckMsOf(head)`：
     ```ts
     const rawPacing = options.sendPacingSeconds?.() ?? 0;
     const firstPacingMs = Number.isFinite(rawPacing) && rawPacing > 0 ? rawPacing * 1000 : 0;
     const extraSpanMs =
       typeof head.itemIntervalMs === "number" && Number.isFinite(head.itemIntervalMs) && head.itemIntervalMs > 0 && head.items.length > 1
         ? head.itemIntervalMs * (head.items.length - 1)
         : 0;
     const stuckMs = Math.max(STUCK_SENDING_MS, firstPacingMs + extraSpanMs + 15_000);
     ```
     在 `head.status === "sending"` 判断与两处 `scheduleStuckRedrain` 均使用 `stuckMs`；
   - 向 `options.emit` 透传 `...(head.itemIntervalMs !== undefined ? { itemIntervalMs: head.itemIntervalMs } : {})`。
4. `src/app/emit.ts`：向 `adapter.sendText` 构造的 `textOptions` 透传 `...(payload.itemIntervalMs !== undefined ? { itemIntervalMs: payload.itemIntervalMs } : {})`；传给 `adapter.sendImage` 的 `options` 保持不含 `itemIntervalMs`。
5. `src/channel/types.ts`：`OutboundSendOptions` 增加可选 `itemIntervalMs?: number`。
6. `src/qq/types.ts`：`SendOptions` 增加可选 `itemIntervalMs?: number`。
7. `src/adapters/qq/index.ts`：拆分 `textSendOptionsOf`（透传 `quote` / `mentions` / `itemIntervalMs`）与 `imageSendOptionsOf`（仅透传 `quote` / `mentions`），确保 `sendImage` 绝不传递 `itemIntervalMs`。
8. `src/qq/onebot.ts`：
   - 保留单条 `#pacedSend` 不变；新增私有方法 `#pacedSendBatch<T>(chatKey: string, count: number, intervalMs: number, sendAt: (index: number) => Promise<T>): Promise<T[]>`：
     - 同步读取 `previous = this.#lastSentAt.get(chatKey)`、全局 `pacingMs = Math.max(0, finitePacingSeconds * 1000)`、`now = Date.now()`；
     - 一次性算出全批时间槽：`slot0 = previous === undefined || pacingMs <= 0 ? now : Math.max(now, previous + pacingMs)`，`slots[k] = slot0 + k * intervalMs`（`k = 0..count-1`），`lastSlot = slots[count - 1]!`；
     - **同步立即写入** `this.#lastSentAt.set(chatKey, lastSlot)`（使任何并发普通消息排到本批之后，杜绝插队）；
     - 顺序发送每一条：等待 `slots[k] - Date.now()`（> 0 时 `await sleep`），调 `sendAt(k)`，成功后触发 `this.#markSent(chatKey)`；
     - 任一条 `k` 抛错时：若 `this.#lastSentAt.get(chatKey) === lastSlot`，将 `#lastSentAt` 回滚到 `k === 0 ? previous : slots[k - 1]`（`previous === undefined` 时 `delete`），然后原样抛出错误（由 `sendGroup` 附带已成功的 `sentIds`）。
   - `sendGroup`：当 `typeof options.itemIntervalMs === "number" && Number.isFinite(options.itemIntervalMs) && options.itemIntervalMs >= 0 && texts.length > 0` 时，走 `#pacedSendBatch`（不叠加 `sleep(delay())` 随机抖动），仍保持首条挂 `quote`/`mentions` 与中途失败附 `sentIds` + 清除 `notSent` 语义；否则走原有逐条 `#pacedSend` + `delay()` 路径。
9. `src/external/news-runtime.ts`：`createNewsPublisher.enqueue` 在 `items.length > 1` 时附带 `itemIntervalMs: NEWS_SECTION_INTERVAL_MS`。

- [ ] **Step 4: Run full test suite and prompt check**

Run: `npm test && npm run prompts`
Expected: PASS（全仓单元测试与 prompt 契约检查全部通过，零回归）。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/say-shared.ts src/fish/types.ts src/app/runtime.ts src/fish/drain.ts src/app/emit.ts src/channel/types.ts src/qq/types.ts src/adapters/qq/index.ts src/qq/onebot.ts src/external/news-runtime.ts test/qq-adapter.test.ts test/news-runtime-module.test.ts test/news-broadcast-pacing.test.ts
git1 commit -m "feat(news): 支持多板块独立消息按 3 秒固定间隔发送"
```

---

## Stage ① Independent Plan Review Record

- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro`，只读审查，任务 ID `4ec081a4-6810-4785-a913-517cd05f80de`）
- **Adopted Findings（全部 5 Critical + 4 Suggestion + 1 Nit 均已修订落盘）：**
  - **Critical #1**：为 `prioritySources` 增加 `Math.max(1, Math.floor(cap / 2))` 占比上限（普通源不足时再回填），防止 GitHub 返回 >20 条时在内联模式挤爆普通 AI 媒体，补内联 20 / 沙盒 60 双测试。
  - **Critical #2**：通过 `buildNewsAgentTask(candidates, options?)` 在内联/降级路径顶部注入分板块配额与重点来源，解决 `news-job` 预构建 `candidates` 导致降级路径丢失分板块配额的问题。
  - **Critical #3**：在 Global Constraints 中明确多普通源 `interleaveBySource` 为有意行为变更（单源保持不变），消除文档与实现口径矛盾。
  - **Critical #4**：`OneBot.sendGroup` 改为 `#pacedSendBatch` 一次性原子预占整批时间槽，防止并发普通群消息插队将板块间隔从 3 秒拉长到 9 秒+，并补充并发插队与失败回滚测试。
  - **Critical #5**：`FishOptions` 增加可选 `sendPacingSeconds` 给 `installDrain`，`stuckMs` 同时涵盖首条全局配速与多板块跨度，避免 `sendPacingSeconds = 60` 时 30 秒误杀队首。
  - **Suggestions #1–#4 & Nit**：同步更新 `news-sandbox.ts` 排序说明、拆分 `qq-adapter` 文本/图片 options 构造器、在 `TOOL.md` 明确 `prioritySources` 须列于 `sources`、将 `README.md` 纳入更新清单、测试 fixture 使用合规 ≤60 字摘要。
- **Unresolved Findings:** 无。
