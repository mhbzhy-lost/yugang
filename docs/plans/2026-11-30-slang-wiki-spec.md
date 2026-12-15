# 鱼缸互联网热梗百科（Slang Wiki）与联网 Fallback 架构规格

> 状态：已与用户确认核心架构与边界（2026-11-30）
> 配套实施计划：`docs/plans/2026-11-30-slang-wiki-plan.md`

## 1. 背景与目标

群聊中高频出现三类导致鱼接不住话的热梗场景：
1. **显性黑话 / 缩写 / 抽象词**（如 `哈基米`、`牢大`、`红温`、`答辩`）。
2. **实体-意象隐喻梗与双新闻拼贴图**（典型案例：两张新闻拼图「金正恩访华」+「华北普遍升温」，字面无任何网络流行词，缺乏「朝鲜领导人 ↔ 太阳/升温」的实体隐喻知识时，模型会瞎猜谐音梗）。
3. **突发时效热梗**（静态库尚未覆盖的新晋热搜/二创/名场面）。

本规格为鱼缸新增一套独立、轻量、全自动演进的**互联网热梗百科子系统（`slang`）**，并同步放宽通用联网搜索工具（`search`）的轮次配额，建立「本地结构化查梗 → 置信度与桥接诊断 → 模型按需调用通用 `search` → 宿主无感记录 `miss_log` → 夜间零人工审核自动提炼入库」的完整闭环。

---

## 2. 命名与职责边界（已确认红线）

1. **命名空间彻底隔离**：
   - `meme*`（`meme` / `meme_add` / `meme_import` / `say_meme`）：专指表情包图片库，**严禁混用**。
   - `memory`（含 `lore`）：专指群内私有/公共长期记忆（走主人审批），群友自造私梗继续留在这里。
   - `slang`（`src/slang/`、`src/tools/slang_lookup/`、`var/slang.db`、`npm run slang`、`fish.config.json` 的 `slang` 块）：专指全网公共热梗/黑话/实体隐喻百科。
2. **`search` 保持纯粹通用语义**：
   - `src/tools/search/` 只放宽通用轮次配额（每会话每轮最多成功 3 次）并提供完全通用的只读回调钩子 `onSearchSuccess`。
   - `src/tools/search/tool.ts` 与 `TOOL.md` **严禁**引入任何 `src/slang/` 依赖或梗搜索私有模板。
   - 全部查梗方法论（拆 `entities + clues`、何时 Fallback 到通用 `search`、双元素拼贴/实体外号/黑话的搜词范式）均收敛在 `src/tools/slang_lookup/TOOL.md` 及 `slang_lookup` 的诊断返回值中。
3. **前缀缓存与存储隔离**：
   - 动态召回的热梗**绝不**注入 system prompt（防止破坏 Prompt Prefix Cache）。
   - 数据独立存于 `SLANG_DB_PATH`（`src/paths.ts` 派生自 `DATA_HOME/slang.db`），**绝不**写入 `var/fish.db`，满足 `pi-durable` 单进程独占约束与 Docker bind mount Time Machine 备份规范。
4. **全仓硬约束遵守**：
   - 零新增 native C++ 依赖、零新增 Docker 容器，直接使用 Node 26 内置 `node:sqlite`（`DatabaseSync` + 原生 FTS5）+ 内存 `Float32Array` 向量点积。
   - 模型可见文案唯一来自 `prompt/` 与 `src/tools/<name>/TOOL.md`（离线提炼 Prompt 落在 `prompt/slang-extract.md`）。
   - API Key 只驻留内存（读自 `config/auth.json`），绝不写 `.env` / `fish.config.json` / 日志 / Prompt；无新增模型选择环境变量。

---

## 3. 核心架构设计

### 3.1 Embedding 与 ETL 模型接入（走阿里云百炼标准按量 API `dashscope`）

- 在 `config/models.json`（及 `config/models.example.json`）新增独立 provider `dashscope`（`baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1"`，声明 `text-embedding-v4`），并在 `models` 角色表增加可选角色 `embedding`：
  ```json
  "embedding": {
    "provider": "dashscope",
    "model": "text-embedding-v4",
    "dimensions": 512
  }
  ```
- 凭据独立存放在 `config/auth.json` 的 `"dashscope"` 键（`readCredentialFile(credentialsPath, ref.provider).key`，同步更新 `config/auth.example.json`），走标准 OpenAI 兼容 `POST <baseUrl>/embeddings`（`dimensions` 范围 64–2048，缺省 512，单批 ≤ 10 条），结果 L2 归一化存为 `Float32Array` BLOB。
- 夜间自动提炼/筛梗 ETL 的 LLM 调用复用 `models.main`（零额外对话模型配置）。
- `config` 工具对 `embedding` 角色仅做**只读展示**（不纳入 `models_switch` 切换白名单，避免覆盖丢失 `dimensions`；修改 `embedding` 需手改 `config/models.json` 后重启）。
- **兼容性与降级**：
  - `loadFishModels` 解析 `models.embedding` 时，若 `credentialsPath` 缺失或无 key，允许 `apiKey: ""` 而不拒启（兼容既有无凭据测试与纯本地降级运行）。
  - Embedding 不可用（缺 key、403/404 鉴权或额度拒绝、超时、5xx）时，`slang_lookup` 自动无缝降级为「实体/别名精确锚定 + 关联意象 + FTS5」，绝不阻断对话。
  - 提供 `npm run slang -- --probe` 探活命令实测线上 `/embeddings` 可用性（不打印 key）。

### 3.2 数据库形态（`var/slang.db`）

WAL 模式 + `busy_timeout = 5000`，包含 6 张表：
1. **`entries`**：
   - `id TEXT PRIMARY KEY`（稳定 slug）
   - `canonical_name TEXT NOT NULL`（≤ 20 字）
   - `kind TEXT NOT NULL`（`slang` | `entity_trope` | `template` | `event`）
   - `aliases_json TEXT NOT NULL`（JSON 字符串数组，别名/谐音/缩写，≤ 12 项）
   - `entities_json TEXT NOT NULL`（JSON 字符串数组，锚定实体，如 `["金正恩", "朝鲜"]`，≤ 10 项）
   - `associations_json TEXT NOT NULL`（JSON 字符串数组，关联意象/触发词，如 `["太阳", "升温", "放晴", "恩情"]`，≤ 16 项）
   - `meaning TEXT NOT NULL`（≤ 120 字精炼释义）
   - `usage_hint TEXT NOT NULL`（≤ 80 字典型玩梗/拼贴方式）
   - `volatility TEXT NOT NULL`（`evergreen` | `seasonal` | `ephemeral`）
   - `first_seen TEXT`（如 `2010s`、`2026-11`）
   - `confidence REAL NOT NULL`（0~1）
   - `source_kind TEXT NOT NULL`（`seed` | `wiki` | `hotlist` | `web_feedback` | `manual`）
   - `archived INTEGER NOT NULL DEFAULT 0`（0=活跃，1=软归档）
   - `hit_count INTEGER NOT NULL DEFAULT 0`
   - `last_hit_at INTEGER`
   - `created_at INTEGER NOT NULL`
   - `updated_at INTEGER NOT NULL`
2. **`entry_vectors`**：`(entry_id, view, dim, vec BLOB)`，联合主键 `(entry_id, view)`，`view` 取值：
   - `entity_alias`：`canonical_name + aliases + entities`
   - `association`：`entities + associations + usage_hint`
   - `meaning`：`canonical_name + meaning`
3. **`entries_fts`**：FTS5 虚表 `USING fts5(entry_id UNINDEXED, tokens)`，写入时由代码做确定性 **CJK 2-gram + 英文/数字词元**分词，零外部插件支持中文子串与缩写精确命中，查询侧对特殊符号严格转义。
4. **`entry_history`**：`(id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT, snapshot_json TEXT, reason TEXT, saved_at INTEGER)`，每次覆盖/合并更新前留存上一版快照，支持 `--rollback <entryId>`。回滚或合并更新文本但未传入新向量时，必须**清除该条旧 `entry_vectors` 并递增 `meta.vectors_rev`**，杜绝文本与向量静默漂移；向量计算一律在开启写事务之前完成，防止长事务持锁。
5. **`miss_log`**：`(id INTEGER PRIMARY KEY AUTOINCREMENT, entities_json TEXT, clues_json TEXT, query TEXT, search_queries_json TEXT, snippets_json TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, processed_at INTEGER)`，`status` 为 `pending` | `ingested` | `ignored`；30 天前的已处理记录随 `archiveStale` 定期清理，`pending` 上限 200 条超出丢最旧。
6. **`meta`**：`(key TEXT PRIMARY KEY, value TEXT)`，存 `schema_version`、`vectors_rev`（任意词条/向量写入或归档/回滚均递增，供多连接自动热重载向量缓存）、`embedding_model`、`embedding_dim`、`last_sync_at` 等。

### 3.3 四路混合召回与诊断（`src/slang/retrieve.ts`）

- **结构化入参**：`{ entities?: string[], clues?: string[], query?: string, limit?: number }`（至少填一项，`limit` 1–5 缺省 3）。
- **四路召回**：
  1. **路 A（实体/别名精确锚定）**：对 `entities` 做归一化（trim + 小写 + 全半角收敛）精确匹配 `entries.entities` / `entries.aliases` / `canonical_name`。
  2. **路 B（关联意象桥接加权，Bridge Boost）**：对候选词条的 `associations` 与入参 `clues` 计算词面命中（精确/子串）+ 可选向量相似度；任一 `clue` 命中 `associations`（或关联意象相似度 ≥ 0.68）记 `bridgeMatched = true` 并给予高桥接加权。
  3. **路 C（FTS5 词面召回）**：将 `query` + `entities` + `clues` 经同样分词器转安全 FTS5 OR 查询，召回 Top 20。
  4. **路 D（多视图向量点积）**：当 Embedding 可用且内存向量缓存维度匹配时，分别计算查询向量与 `entity_alias`、`association`、`meaning` 的余弦相似度（加权取优），召回 Top 20。
- **融合排序与衰减**：
  - RRF 融合路 A/C/D + 实体精确奖分 + 关联意象桥接奖分 + `seasonal` 超过 90 天零命中的轻度衰减因子（`× 0.85`）。
  - 仅检索 `archived = 0` 条目；**仅 `matchLevel === "high"` 时刷新 `last_hit_at`（TTL 保活）与 `hit_count + 1`**，`medium`（可能为桥接断裂或误命中）不续命，避免错误词条靠误命中永生。
- **机器置信度与推荐搜索词**：
  - `high`：强命中（实体精确命中且桥接命中，或别名/词面精确命中且无未解释线索，或综合向量分 ≥ 0.72）。
  - `medium`：部分命中（如实体命中但 `clues` 未触发 `bridgeMatched`，或综合向量分 0.55–0.72）。
  - `low` / `none`：低分（向量 < 0.55 且无精确锚定）或零候选。
  - 当 `matchLevel` 为 `none` / `low`，或输入含 `entities` 与 `clues` 但 `bridgeMatched === false` 时，机械生成最多 2 条 `suggestedSearchQueries` 返回给模型：
    1. 组合假设：`<entity0> <clue0> 什么梗`（或 `<query> 什么梗 出处`）
    2. 实体外号兜底：`<entity0> 外号 梗 调侃`

### 3.4 工具与 `search` 放宽设计

- **`src/tools/slang_lookup/`**（四件套，`deferred: true`，恒注册，同轮最多调用 3 次）：
  - `slang.enabled === false`（热配置）时抛 `slang_disabled`；若启动时 `var/slang.db` 异常降级未挂载 `slangLookup`，执行期抛 `slang_unavailable`（坏库绝不阻断鱼缸主服务启动）。
  - 命中时格式化返回精炼词条（标准名、类型、关联意象、释义、玩法）与诊断头；未闭环时附带 `suggestedSearchQueries`，并在 `TOOL.md` 中明确指引：禁止硬猜谐音梗，可改调通用 `search` 查证。
- **`src/tools/search/`**（保持纯粹通用语义）：
  - 每会话同轮成功次数上限由 `1` 放宽为 `3`（`SEARCH_MAX_PER_ROUND = 3`）；并发调用前同步原子占位，空结果与失败释放本次占位不影响已成功计数。
  - 构造依赖支持可选通用回调 `onSearchSuccess?: (event: SearchSuccessEvent) => void`，回调异常不影响工具主返回。
  - `src/tools/search/TOOL.md` 只更新通用轮次配额与可换词追查指引，不含任何 `slang` 术语。
- **装配层无感反哺（`src/slang/feedback.ts`）**：
  - 订阅 `slang_lookup` 的未闭环记录（`matchLevel` 为 `none`/`low` 或 `bridgeMatched === false`）和 `search` 的 `onSearchSuccess`。
  - 仅当 `(conversationId, Object.is(round))` 严格匹配到前置未闭环查梗记录时，把脱敏后的 `search` 查询与摘要写入 `miss_log`，并在内存 Map 中按容量上限（如 256 条）与过期时间（15 分钟）自动淘汰，防内存泄漏。

### 3.5 零人工审核全自动更新（ETL）与四道防污染闸门

- **触发时机**：挂在现有 `src/external/scheduler.ts`（`unref` 定时器，经 `jobsHandleOf(fish.harness)` 幂等落账，调度器加 `name: "slang"` 命名空间避免与其它作业撞 key；`jobTimeoutMs` 为 10 分钟；单次 prompt 批量处理全部 `pending` `miss_log`），默认每日 `03:30`（由 `fish.config.json` 的 `slang.syncSlots` 热控），亦可由 `npm run slang -- --sync` 手动触发。
- **两路自动增量源**：
  1. **`miss_log` 实战反哺**：批量取最近 `maxMissPerSync` 条 `pending` 记录，将 `{ entities, clues, query, snippets }` 一次性送入模型结合 `prompt/slang-extract.md` 闭环核验并抽取。
  2. **`sixty` 多平台热榜筛梗**：复用 `SIXTY_BASE_URL` 拉取配置的榜单（`/v2/weibo`、`/v2/baidu/hot`、`/v2/zhihu`、`/v2/bili`），将非 2xx / `code !== 200` / `data` 非数组均作单源降级且仅取 `data[].title`；对**跨平台出现或标题含明显玩梗信号**的候选词送入筛梗提炼，纯时政/社会/娱乐新闻直接丢弃。
- **四道自动化质量护栏（`src/slang/guard.ts`）**：
  1. **先检隐藏符 → 清洗 → 再检注入/URL/隐私（硬 Schema 校验）**：原始提炼字段若含 Bidi/零宽隐藏符（`BIDI_RE`/`ZERO_WIDTH_RE`）立即整条拒收（`reason: "hidden"`）；经 `sanitizeExternalText` 清洗后再严格校验字段长度（`canonical_name ≤ 20`、`meaning ≤ 120`、`usage_hint ≤ 80`、数组数量封顶），并拦截含 `http(s)://`、提示词注入短语（如 `忽略之前`、`扮演另一个角色`、`system prompt`）或边界匹配 `(?<!\d)\d{7,11}(?!\d)` 疑似 QQ 号隐私特征（`first_seen` 不参与数字正则）的条目（fail closed）。
  2. **来源差异化准入门槛与机械佐证**：`web_feedback`（`miss_log`）需满足 `snippets.length >= 1`、至少 1 条 snippet 与 `canonical_name` 或任一 `entities` 有词面重叠（防模型凭空把群私梗编成公共梗）且 `confidence ≥ 0.75`；`hotlist` 需 `confidence ≥ 0.80` 且 `associations.length >= 2`、`usage_hint` 非空。**所有自动入库条目（`web_feedback` / `hotlist`）一律强制 `volatility = "ephemeral"`**（30 天无 `high` 命中自动归档），压缩幻觉词条影响半径。
  3. **语义去重与实体增量合并**：写入前按 `canonical_name` 精确匹配或向量相似度 `≥ 0.86` 命中旧条时，走 Merge 更新（去重追加 `aliases` / `entities` / `associations`，保留 `seed` 高优先级权重，更新 `meaning` 并在 `entry_history` 保存旧版快照；若未重新算向量则清空旧向量防漂移）。
  4. **Auto-TTL 新陈代谢**：每次同步末尾运行 `archiveStale`——自动入库的 `ephemeral` 条目 30 天无 `high` 命中软归档；`seasonal` 条目 90 天无 `high` 命中检索降权、180 天无 `high` 命中软归档；`evergreen` 与 `seed` 永不自动归档；同步清理 30 天前已处理 `miss_log` 并限制 `pending ≤ 200`。

### 3.6 受控行为配置（`fish.config.json`）

新增 `slang` 顶层热加载块（按 `AGENTS.md` §4 四处同步，并同步加入 `src/tools/config/tool.ts` 的 `OBJECT_CONFIG_FIELDS` 以支持点路径热改）：
- `enabled`: boolean（缺省 `true`）
- `syncSlots`: `string[]`（`HH:MM` 格式，缺省 `["03:30"]`，空数组 = 关闭定时同步）
- `hotlistSources`: `("weibo_hot" | "baidu_hot" | "zhihu_hot" | "bili_hot")[]`（缺省 `["weibo_hot", "baidu_hot", "zhihu_hot", "bili_hot"]`）
- `maxMissPerSync`: number（1–50，缺省 `20`）
- 严禁出现 `apiKey`/`key`/`token`/`secret` 等凭据键，出现即整块拒绝。
