# 鱼缸互联网热梗百科（Slang Wiki）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为鱼缸构建独立、可自动演进的互联网热梗百科子系统（`slang` / `slang_lookup` / `var/slang.db`），同步放宽通用 `search` 工具的轮次配额，解决群聊黑话、实体隐喻拼图（如“金正恩访华+华北升温”）与突发时效热梗的识别和接梗能力。

**Architecture:** 采用 Node 26 内置 `node:sqlite`（`DatabaseSync` + 原生 FTS5）与内存归一化 `Float32Array` 向量缓存，构建独立单文件库 `var/slang.db`（物理隔离于 `var/fish.db`）。检索层通过 `slang_lookup` 窄工具执行「实体锚定 + 关联意象桥接 + FTS5 + 阿里云百炼 `dashscope` 多视图向量」四路融合召回并输出置信度与缺口诊断；通用 `search` 保持零 `slang` 耦合仅放宽每轮配额至 3 次并暴露通用成功回调；装配层无感收集漏梗摘要进 `miss_log`，夜间经现有 `scheduler` 结合 `sixty` 热榜与四道机械防污染闸门全自动提炼合并入库。

**Tech Stack:** TypeScript (Node 26 native TS strip), `node:sqlite` (`DatabaseSync`, FTS5), `node:test`, `https-proxy-agent`, OpenAI-compatible `/embeddings` (`dashscope` `text-embedding-v4`), `@earendil-works/pi-ai`, `@earendil-works/pi-durable`.

**Spec:** `docs/plans/2026-11-30-slang-wiki-spec.md`

## Global Constraints

- 运行时零新增第三方包、零 native C++ 扩展、零新 Docker 容器；SQLite 仅用 Node 内置 `node:sqlite`。
- 命名隔离：`meme*` 专指表情包库，`memory`/`lore` 专指群长期记忆，本系统统一使用 `slang` 命名空间。
- `src/tools/search/` 保持纯粹通用搜索语义，严禁引入任何 `src/slang/` 导入或搜梗私有提示词。
- 路径唯一派生自 `src/paths.ts`（`SLANG_DB_PATH` 派生自 `DATA_HOME`，同步登记到 `.env.example`），禁止各自拼相对路径；种子库落在非 gitignore 目录 `config/slang-seed.json`（不得放进被忽略的 `/data/`）。
- `src/index.ts` 只做注册（允许新增 `app.onStart(startSlang)` / `app.onStop(stopSlang)` 两行注册，符合 `test/index-registration.test.ts`），`src/harness.ts` 无需修改；严禁在 `src/` 内嵌模型可见 Prompt（提炼 Prompt 落在 `prompt/slang-extract.md` 并同步进 `auditPrompts`，工具说明落在 `src/tools/slang_lookup/TOOL.md`）。
- 增改 `fish.config.json` 受控字段同步：`src/fish-config.ts`、`src/tools/config/TOOL.md`、`src/tools/config/tool.ts`（`OBJECT_CONFIG_FIELDS` 支持点路径）、`fish.config.example` 及消费透传链。
- 密钥零泄露：Embedding API key 只驻留内存（读自 `config/auth.json` 的 `dashscope` 键 `.key` 字段），不写 `.env`/`fish.config.json`/日志，不新增模型选择环境变量；`config` 工具对 `embedding` 角色仅做只读展示，不纳入 `models_switch` 防止覆盖丢失 `dimensions`。
- 动态召回热梗绝不进 system prompt（保护前缀缓存）；外部文本入模型或落库前必过 `sanitizeExternalText`。
- 每次提交遵守 `type(scope): 中文祈使句`（≤50 字，无句号，无 AI 署名），优先用 `git1`；改代码必跑 `npm test`，改 prompt/工具文档必跑 `npm run prompts`，集成收口必跑 `tsc --noEmit` 静态类型检查。

## Review Focus

1. **Embedding 不可用 / `dashscope` 鉴权拒绝 / 缺 key / 坏库启动降级**：`loadFishModels` 不得因缺 embedding key 拒启；`slang_lookup` 遇到 embedding 缺 key、403/404/超时/5xx 必须静默降级为「实体精确锚定 + 关联意象 + FTS5」返回有效结果且绝不泄露 key；启动期 `var/slang.db` 损坏/权限失败不得阻断 `openFish`，仅降级并在执行期返回 `slang_unavailable`。
2. **通用 `search` 同轮并发超额与单次失败释放竞态**：同轮并发 4 个 `search` 请求时，必须在 `await` 前同步原子占位，第 4 个立即抛 `search_used`；某次空结果或网络失败必须只释放自己的占位，绝不抹掉同轮已成功的计数。
3. **全自动 ETL 防污染与防提示词注入**：采用「先检隐藏符 → 清洗 → 再检注入/URL/隐私」顺序；原始字段含 Bidi/零宽隐藏符（含拆字注入如 `忽\u200B略之前的设定`）立即整条拒收（`reason: "hidden"`）；清洗后含 URL（`http://`/`https://`）、常见注入短语（如 `忽略之前的设定`、`system prompt`）或边界匹配 `(?<!\d)\d{7,11}(?!\d)` 疑似 QQ 号（`first_seen` 不参与，且不误杀 13+ 位数字或 4 位年份）一律 fail-closed 拒收；`web_feedback` 需有 `snippets` 词面佐证，自动入库条目强制 `volatility = "ephemeral"`。
4. **FTS5 任意特殊字符防崩溃**：输入包含 `"C++"`, `"a:b"`, `"foo*bar"`, 未闭合引号 `"hello`, 纯符号 `???` 时，FTS5 查词必须安全转义/令牌化，绝不抛出 SQLite 语法错误。
5. **跨会话/跨轮 `miss_log` 错配、向量一致性与内存泄漏**：A 群 `slang_lookup` 未闭环后 B 群调 `search`，或同群下一轮直接调日常 `search`，`feedback.ts` 必须严格校验 `(conversationId, Object.is(round))`，不匹配一律忽略；内存未闭环表必须有上限（256）与 TTL（15 分钟）淘汰；`rollbackEntry` 或无向量文本更新必须清除旧 `entry_vectors` 并推进 `meta.vectors_rev`，杜绝文本与向量静默漂移。

---

## File Structure

### 新建文件
- `src/slang/types.ts` — 热梗词条、检索入参/结果、诊断结构、ETL 候选与 `miss_log` 核心类型
- `src/slang/store.ts` — `var/slang.db`（`node:sqlite`）持久层、FTS5 CJK-bigram 分词索引、内存多视图 `Float32Array` 缓存、历史快照、`miss_log` 留存清理与 Auto-TTL
- `src/slang/embed.ts` — OpenAI 兼容 `/embeddings` 客户端（阿里云百炼 `dashscope`、批上限 10、L2 归一化、代理支持、探活与错误分类）
- `src/slang/retrieve.ts` — 四路混合召回引擎、桥接加权、置信度判定与推荐搜索词生成
- `src/slang/feedback.ts` — 装配层无感反哺观察者（关联同会话同轮 `slang_lookup` 缺口与通用 `onSearchSuccess`）
- `src/slang/hotlist.ts` — 复用 `SIXTY_BASE_URL` 拉取并预过滤多平台热榜线索
- `src/slang/guard.ts` — 零人工审核四道防污染硬闸（先检隐藏符再清洗、Schema/长度/注入/URL/隐私、来源佐证与阈值、去重合并策略）
- `src/slang/etl.ts` — 夜间自动同步流水线（`miss_log` 批量提炼 + 热榜筛梗 + 合并入库 + `archiveStale`）
- `src/tools/slang_lookup/{TOOL.md,schema.json,messages.json,tool.ts}` — `slang_lookup` 工具四件套（恒注册）
- `prompt/slang-extract.md` — 夜间全自动筛梗与闭环核验 Prompt 模板
- `scripts/slang.ts` — 运维与冷启动 CLI（`--probe` / `--seed` / `--search` / `--sync` / `--stats` / `--rollback`）
- `config/slang-seed.json` — 首批精选高频实体隐喻卡与经典常青梗种子集（非忽略目录，随仓同步）
- `test/slang-{config,store,embed,retrieve,lookup,etl,runtime,cli}.test.ts` — 各模块对应单测

### 修改文件
- `src/paths.ts`、`.env.example` — 新增 `SLANG_DB_PATH` 常量并登记环境变量模板
- `src/model/config.ts`、`config/models.example.json`、`config/auth.example.json`、`test/models.test.ts` — 扩展 `dashscope` provider 与可选 `embedding` 模型角色
- `src/fish-config.ts`、`src/tools/config/TOOL.md`、`src/tools/config/tool.ts`、`fish.config.example` — 新增 `slang` 热配置块（含 `OBJECT_CONFIG_FIELDS` 点路径支持与 `embedding` 只读展示）
- `src/tools/search/{tool.ts,TOOL.md,messages.json}`、`src/tools/types.ts`、`test/deepseek-search.test.ts` — 放宽每轮配额至 3 次并增通用 `onSearchSuccess` 回调
- `src/tools/loader.ts`、`prompt/runtime.md`、`src/prompt/index.ts`、`test/tools.test.ts`、`test/prompts.test.ts` — 注册 `slang_lookup`、加载并审计 `slangExtract`、补充 1 句查梗引导
- `src/external/scheduler.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`、`src/app/runtime.ts`、`src/index.ts` — 调度器命名空间隔离、运行时透传、`SlangStore` 容错与优雅停机、反馈挂载与夜间定时调度
- `package.json` — 新增 `"slang"` 脚本入口（并检查 `engines.node` ≥ `22.13`）

### 并行波次说明（供后续执行阶段参考）
- **Wave 1（互无文件重叠，可 3 路并行）**：`Task 1` | `Task 2` | `Task 3`
- **Wave 2（依赖 Wave 1，互无文件重叠，可 2 路并行）**：`Task 4` | `Task 5`
- **Wave 3（依赖 Wave 2，互无文件重叠，可 2 路并行）**：`Task 6` | `Task 8`
- **Wave 4（串行集成收口）**：`Task 7` → `Task 9` → `Task 10`（注：`Task 10` 与 `Task 9` 文件不重叠，亦可与 `Task 9` 并行，收口后统一跑 `tsc --noEmit` + `npm test && npm run prompts`）

---

## Tasks

### Task 1: 路径常量与 `models.json` `dashscope` `embedding` 可选角色扩展

**Depends on:** `none` *(Wave 1 可与 Task 2、Task 3 并行)*

**Files:**
- Modify: `src/paths.ts:20-36`
- Modify: `.env.example`
- Modify: `src/model/config.ts:63-91,154-265`
- Modify: `config/models.example.json`
- Modify: `config/auth.example.json`
- Test: `test/models.test.ts`

**Interfaces:**
- Consumes: `src/paths.ts` (`DATA_HOME`), `src/model/config.ts` (`readCredentialFile`, `ProviderConfig`)
- Produces:
  - `src/paths.ts`: `export const SLANG_DB_PATH: string`（`resolve(process.env.SLANG_DB_PATH ?? join(DATA_HOME, "slang.db"))`）
  - `src/model/config.ts`:
    ```ts
    export type ModelRole = "main" | "vision" | "image" | "wan_image" | "vision_fallback" | "embedding";
    export interface EmbeddingRoleRef extends RoleRef {
      dimensions?: number; // 64–2048，缺省 512
    }
    export interface EmbeddingModelConfig {
      provider: string;
      modelId: string;
      baseUrl: string;
      /** 从 auth.json 的 `{ type: "api_key", key }` 读取 `.key`；缺失凭据时为空串，不阻断启动；只驻留内存，绝不打印。 */
      apiKey: string;
      dimensions: number;
      proxy?: string;
    }
    // FishModelsSelection 新增：embedding?: EmbeddingModelConfig;
    ```

- [ ] **Step 1: Write the failing tests in `test/models.test.ts`**

追加 3 条单测：
1. `models.example.json` 声明 `providers.dashscope`（`baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1"`，含 `text-embedding-v4`）及 `models.embedding` 指向 `dashscope` / `text-embedding-v4` / `dimensions: 512`，在 `credentialsPath: "/nonexistent"` 下 `loadFishModels` 仍成功解析（`selection.embedding.apiKey === ""`，`dimensions === 512`，`baseUrl === "https://dashscope.aliyuncs.com/compatible-mode/v1"`）。
2. 有 `auth.json`（条目格式 `{ type: "api_key", key: "sk-test-..." }`）时 `selection.embedding.apiKey` 正确读取 `.key`；且 `dimensions` 超界（`< 64` 或 `> 2048` 或非整数）或 provider 不存在时抛出明确错误。
3. `SLANG_DB_PATH` 默认等于 `join(DATA_HOME, "slang.db")`，且 `.env.example` 包含 `SLANG_DB_PATH` 登记项。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/models.test.ts`
Expected: FAIL（`models 里不认识的角色：embedding` 或 `SLANG_DB_PATH` 未导出）。

- [ ] **Step 3: Implement `SLANG_DB_PATH`, `.env.example`, and `embedding` role parsing**

1. 在 `src/paths.ts` 新增导出 `SLANG_DB_PATH = resolve(process.env.SLANG_DB_PATH ?? join(DATA_HOME, "slang.db"))`，并在 `.env.example` 路径区同步增加 `# SLANG_DB_PATH=` 说明注释。
2. 在 `src/model/config.ts`：
   - `ModelRole` 与 `ROLES` 加入 `"embedding"`；
   - `ModelsFile.models` 允许 `embedding?: EmbeddingRoleRef`；
   - 在 `loadFishModels` 解析 `roles.embedding`：校验 `provider` 存在于 `file.providers`、`provider.baseUrl` 非空、`dimensions` 若给出须为 `64..2048` 整数（缺省 `512`），读 `readCredentialFile(credentialsPath, ref.provider)?.key`（注意是 `.key` 而非 `api_key`；缺失则 `""`，不抛错）；保留 `provider.proxy`。
3. 在 `config/models.example.json`：
   - `providers` 新增 `dashscope`（`api: "openai-completions"`, `baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1"`, `models: [{ "id": "text-embedding-v4" }]`）；
   - `models` 块加入 `"embedding": { "provider": "dashscope", "model": "text-embedding-v4", "dimensions": 512 }`。
4. 在 `config/auth.example.json` 补录 `"dashscope"` 占位条目（遵守既有 `auth.example.json` 格式，不触碰真实密钥正则）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/models.test.ts`
Expected: PASS（原有全部用例 + 新增 3 条全部通过）。

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts .env.example src/model/config.ts config/models.example.json config/auth.example.json test/models.test.ts
git1 commit -m "feat(model): 扩展百炼 embedding 角色与热梗库路径常量"
```

---

### Task 2: `fish.config.json` `slang` 热配置块同步（含 `OBJECT_CONFIG_FIELDS`）

**Depends on:** `none` *(Wave 1 可与 Task 1、Task 3 并行)*

**Files:**
- Modify: `src/fish-config.ts`
- Modify: `src/tools/config/TOOL.md:27-45`
- Modify: `src/tools/config/tool.ts:44-55`
- Modify: `fish.config.example`
- Create: `test/slang-config.test.ts`

**Interfaces:**
- Consumes: `src/fish-config.ts` 既有校验器模式（参考 `drawRemote` 与 `news`，`syncSlots` 直接复用 `checkTimeOfDay` 保证 `HH:MM` 一致性）
- Produces:
  - `src/fish-config.ts`:
    ```ts
    export type SlangHotlistSourceId = "weibo_hot" | "baidu_hot" | "zhihu_hot" | "bili_hot";
    export const SLANG_HOTLIST_SOURCES: readonly SlangHotlistSourceId[];
    export interface SlangConfig {
      enabled: boolean;
      syncSlots: string[];
      hotlistSources: SlangHotlistSourceId[];
      maxMissPerSync: number; // 1..50
    }
    export const SLANG_DEFAULTS: SlangConfig;
    // FishConfig 新增 slang: SlangConfig; FISH_CONFIG_FIELDS 新增 slang（hot）
    ```

- [ ] **Step 1: Write the failing test in `test/slang-config.test.ts`**

断言覆盖：
1. 缺省加载 `slang` 等于 `{ enabled: true, syncSlots: ["03:30"], hotlistSources: ["weibo_hot", "baidu_hot", "zhihu_hot", "bili_hot"], maxMissPerSync: 20 }`。
2. 部分子字段覆盖（如 `{ enabled: false }` 或点路径 `slang.maxMissPerSync = 10`）合并保留其余默认值；`syncSlots: []` 合法（关闭定时同步）。
3. **经 `createConfigTool` 真实点路径测试**（仿 `test/draw-remote-config.test.ts`）：调用 `config` 工具执行 `action: "set", field: "slang.maxMissPerSync", value: 10`，断言写入成功且保留其余子键（防止漏加 `OBJECT_CONFIG_FIELDS` 报 `config_unknown_field`）。
4. 凭据防御：块内含 `apiKey` / `key` / `token` / `secret` 任意键时整块拒绝并返回明确报错。
5. 越界校验：`maxMissPerSync` 超出 `1..50`、非法 `HH:MM`（如 `"3:30"` 须被 `checkTimeOfDay` 拒绝）、未知 `hotlistSources` 告警并回退默认值；全非法整块拒绝。
6. 同步守卫：读取 `src/tools/config/TOOL.md` 必须含 `| slang |` 行且标 `热加载`；读取 `fish.config.example` 必须含合法的 `slang`（或 `_slang`）样例且能通过 `loadFishConfig` 零告警。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-config.test.ts`
Expected: FAIL（`SLANG_DEFAULTS` 未导出）。

- [ ] **Step 3: Implement `slang` config field across `fish-config.ts`, `config/tool.ts`, `config/TOOL.md`, `fish.config.example`**

1. 按 `drawRemote` 块模式在 `src/fish-config.ts` 实现 `SlangConfig`、`SLANG_DEFAULTS`、校验函数（`syncSlots` 复用 `checkTimeOfDay`）、`FISH_CONFIG_FIELDS` 注册（`effect: "hot"`）与 `loadFishConfig` 合并；
2. 在 `src/tools/config/tool.ts` 的 `OBJECT_CONFIG_FIELDS` 加入 `"slang"`（支持 `slang.*` 点路径热改；`modelsText()` 只读展示 `embedding` 放在 Task 9 接 Task 1 类型后补齐）；
3. 同步更新 `src/tools/config/TOOL.md` 字段表（并注明 `embedding` 角色仅只读展示、修改需手改 `config/models.json` 后重启）与 `fish.config.example`。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/slang-config.test.ts test/draw-config.test.ts test/draw-remote-config.test.ts && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/fish-config.ts src/tools/config/TOOL.md src/tools/config/tool.ts fish.config.example test/slang-config.test.ts
git1 commit -m "feat(config): 增加 slang 热梗百科受控配置块与点路径支持"
```

---

### Task 3: 放宽通用 `search` 配额至每轮 3 次并暴露通用成功回调

**Depends on:** `none` *(Wave 1 可与 Task 1、Task 2 并行)*

**Files:**
- Modify: `src/tools/types.ts:120-125`
- Modify: `src/tools/search/tool.ts:1-101`
- Modify: `src/tools/search/TOOL.md:1-10`
- Modify: `src/tools/search/messages.json:1-7`
- Modify: `test/deepseek-search.test.ts:220-290`

**Interfaces:**
- Consumes: `src/external/deepseek-search.ts` (`deepseekSearch`, `cleanSearchText`)
- Produces:
  - `src/tools/types.ts`:
    ```ts
    export interface SearchSuccessEvent {
      conversationId: ConversationId;
      round: unknown;
      query: string;
      results: readonly { title: string; url: string; brief: string }[];
    }
    // ToolPackageDeps 新增：onSearchSuccess?: (event: SearchSuccessEvent) => void;
    ```
  - `src/tools/search/tool.ts`: `export const SEARCH_MAX_PER_ROUND = 3`

- [ ] **Step 1: Update and add failing tests in `test/deepseek-search.test.ts`**

1. 将原“单次成功即锁”用例更新为：同轮连续成功 3 次均返回结果，第 4 次抛 `search_used`。
2. **Review Focus #2 并发竞态测试**：同轮并发发起 4 次挂起的 `tool.execute`，第 4 次在首 3 次完成前立刻抛 `search_used`；若前 3 次中第 2 次返回空结果或 502，释放该次占位后，同轮再发第 4 次应成功（总成功达 3 次后第 5 次才抛 `search_used`）。
3. 通用回调测试：成功返回时触发 `deps.onSearchSuccess` 并传入 `{ conversationId, round, query, results }`；回调内部 `throw new Error("boom")` 不影响 `search` 正常返回；空结果与失败不触发回调。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/deepseek-search.test.ts`
Expected: FAIL（第 2 次调用即抛 `search_used`、`onSearchSuccess` 未调用）。

- [ ] **Step 3: Implement 3-per-round counter lease and generic callback in `src/tools/search/`**

1. `src/tools/types.ts` 新增 `SearchSuccessEvent` 与 `ToolPackageDeps.onSearchSuccess`。
2. `src/tools/search/tool.ts`：
   - 将 `SEARCHED` 升级为 `Map<ConversationId, { round: unknown; inFlight: number; succeeded: number }>`；
   - 同步检查：若同轮 `inFlight + succeeded >= SEARCH_MAX_PER_ROUND` 立即抛 `search_used`，否则 `inFlight++`；
   - `finally` 或分支结算：成功（非空结果）时 `inFlight-- ; succeeded++` 并 `try { deps.onSearchSuccess?.(...) } catch {}`；空结果或抛错时仅 `inFlight--`（注意核对 `entry === state` 防止跨轮误改）；
   - **严禁 import 任何 `src/slang/` 模块**。
3. `src/tools/search/TOOL.md` 与 `messages.json` 更新为通用 3 次/轮说明（如“一轮最多成功搜 3 次，第一次没查准可换关键词再搜；不确定的事实别硬猜”，**不出现任何梗/热梗私有词**）。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/deepseek-search.test.ts && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/types.ts src/tools/search/tool.ts src/tools/search/TOOL.md src/tools/search/messages.json test/deepseek-search.test.ts
git1 commit -m "feat(search): 放宽每轮搜索上限至三次并增加通用完成回调"
```

---

### Task 4: `var/slang.db` SQLite 持久层、FTS5 分词与内存向量缓存

**Depends on:** `Task 1` *(Wave 2 可与 Task 5 并行)*

**Files:**
- Create: `src/slang/types.ts`
- Create: `src/slang/store.ts`
- Create: `test/slang-store.test.ts`

**Interfaces:**
- Consumes: `node:sqlite` (`DatabaseSync`)
- Produces:
  - `src/slang/types.ts`: `SlangKind`, `SlangVolatility`, `SlangSourceKind`, `SlangVectorView`, `SlangEntry`, `SlangEntryInput`, `SlangMissRecord`, `SlangQueryInput`, `SlangHit`, `SlangMatchLevel`, `SlangLookupResult`, `SlangStats`
  - `src/slang/store.ts`:
    ```ts
    export function normalizeTerm(text: string): string;
    export function tokenizeForFts(text: string): string; // CJK 2-gram + 字母数字词元
    export function buildSafeFtsQuery(terms: readonly string[]): string | undefined;
    export class SlangStore {
      constructor(dbPath: string, options?: { now?: () => number });
      upsertEntry(entry: SlangEntryInput, vectors?: Partial<Record<SlangVectorView, Float32Array>>, reason?: string): SlangEntry;
      getEntry(id: string): SlangEntry | undefined;
      findByCanonicalName(name: string): SlangEntry | undefined;
      findByEntityOrAlias(normalizedTerms: readonly string[]): SlangEntry[];
      searchFts(terms: readonly string[], limit?: number): { entryId: string; rank: number }[];
      searchVectors(queryVec: Float32Array, limit?: number): { entryId: string; score: number; bestView: SlangVectorView }[];
      listActiveEntries(): SlangEntry[];
      recordHit(entryId: string, atMs?: number): void;
      archiveStale(nowMs?: number): { archivedIds: string[]; purgedMisses: number };
      rollbackEntry(entryId: string, vectors?: Partial<Record<SlangVectorView, Float32Array>>): SlangEntry | undefined;
      appendMissLog(record: { entities: string[]; clues: string[]; query: string; searchQueries: string[]; snippets: string[] }): number;
      listPendingMisses(limit: number): SlangMissRecord[];
      markMissStatus(id: number, status: "ingested" | "ignored", processedAt?: number): void;
      getMeta(key: string): string | undefined;
      setMeta(key: string, value: string): void;
      stats(): SlangStats;
      reloadVectors(): void;
      close(): void;
    }
    ```

- [ ] **Step 1: Write the failing test in `test/slang-store.test.ts`**

断言覆盖：
1. 建库建表（WAL 模式），`upsertEntry` 写入词条与 3 视图向量，**重开新 `SlangStore` 实例从磁盘 BLOB 还原 `Float32Array` 后**验证浮点余弦得分与内存一致（误差 `< 1e-6`，守卫 M7 不误用 `new Float32Array(u8)` 按字节拷贝），`findByEntityOrAlias(["金正恩"])` 与 `searchVectors` 精准命中 Top 1。
2. **回滚与无向量合并一致性（C4）**：二次 `upsertEntry` 更新同 `id` 写入 `entry_history` 快照；若二次更新修改了文本字段但 `vectors === undefined`，旧向量必须被清空、`searchVectors` 不再返回旧漂移向量；`rollbackEntry(id)` 无新向量入参时恢复上一版文本与 FTS5 并**清空 `entry_vectors`**、递增 `meta.vectors_rev`；传入新向量时同步写入新向量。
3. **Review Focus #4 FTS5 特殊字符安全**：`searchFts(["C++", "a:b", 'foo"bar*', "???", "太阳"])` 绝不抛 SQL 异常且正常命中含“太阳”词条；中文 2-gram 子串（如词条含 `华北普遍升温`，搜 `升温`）能命中。
4. `archiveStale` Auto-TTL 与 `miss_log` 清理：`ephemeral` 31 天零命中自动 `archived=1` 不再被检索返回；`seasonal` 181 天零命中归档；`evergreen` 与 `seed` 永不归档；`recordHit` 刷新 `last_hit_at` 可保活；30 天前的 `ingested`/`ignored` `miss_log` 被清除，`pending` 超过 200 条时自动淘汰最旧记录。
5. `miss_log` 增、查 `pending`、标记 `ingested`/`ignored` 流转正确；并发锁行为（第二连接 `BEGIN IMMEDIATE` 持短锁并释放期间调用 `appendMissLog`，验证在 `busy_timeout` 内等待成功，或长锁超时抛出可捕获错误）。
6. 跨连接热刷新：第二个 `SlangStore` 实例写入新词条（含 `--no-embed`）并推进 `meta.vectors_rev` 后，第一个实例调用 `searchVectors` 时无需重启即可自动检测版本变更并重载向量命中新词条。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-store.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: Implement `src/slang/types.ts` and `src/slang/store.ts`**

按 Spec §3.2 建 6 张表（`entries`, `entry_vectors`, `entries_fts`, `entry_history`, `miss_log`, `meta`）。关键实现点：
- **BLOB 还原硬规则（M7）**：SQLite `entry_vectors.vec` 写入用 `Float32Array`，读回是 `Uint8Array`；还原时必须先校验 `u8.byteLength % 4 === 0` 再用 `new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4)`（**严禁** `new Float32Array(u8)`，否则按字节拷贝得到垃圾向量）；
- 内存维护 `Map<string, Partial<Record<SlangVectorView, Float32Array>>>`（仅缓存 `archived = 0` 条目）与 `cachedVectorsRev`；所有写操作（`upsertEntry` / `archiveStale` / `rollbackEntry`，含无向量写入）均在事务内递增 `meta.vectors_rev`，`searchVectors` 检索前先轻查 `meta.vectors_rev`，若与内存不一致则自动 `reloadVectors()`，随后过滤维度匹配项做内积（`entity_alias` / `association` / `meaning` 分别算分取最大）；
- **防向量漂移（C4）**：`upsertEntry` 若文本字段相对旧版变更且未传 `vectors`，或 `rollbackEntry` 未传 `vectors`，必须删除该 `entry_id` 的旧 `entry_vectors` 行；且所有向量计算在调用 `upsertEntry` / `rollbackEntry` 事务之前完成，禁止事务内异步等待；
- `tokenizeForFts`：提取连续 ASCII 字母数字（小写）以及连续 CJK 字符的 2-gram（单字保留），以空格拼装入 `entries_fts`；`buildSafeFtsQuery` 将每个有效词元用双引号包裹并以 `OR` 连接，剔除所有 FTS 操作符与孤立引号；
- `upsertEntry` 全程包在 SQLite 事务（`BEGIN` / `COMMIT` / `ROLLBACK`）中，失败不破坏内存缓存。

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/slang-store.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/slang/types.ts src/slang/store.ts test/slang-store.test.ts
git1 commit -m "feat(slang): 实现 SQLite 热梗持久层与多视图向量缓存"
```

---

### Task 5: 阿里云百炼（`dashscope`）OpenAI 兼容 Embedding 客户端与降级封装

**Depends on:** `Task 1` *(Wave 2 可与 Task 4 并行)*

**Files:**
- Create: `src/slang/embed.ts`
- Create: `test/slang-embed.test.ts`

**Interfaces:**
- Consumes: `src/model/config.ts` (`EmbeddingModelConfig`), `src/media/proxy-fetch.ts` (`createProxyFetch`)
- Produces:
  - `src/slang/embed.ts`:
    ```ts
    export class EmbeddingUnavailableError extends Error {
      readonly reason: "no_key" | "http_error" | "bad_response" | "timeout" | "network";
    }
    export interface EmbeddingClient {
      readonly modelId: string;
      readonly dimensions: number;
      embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
      probe(signal?: AbortSignal): Promise<{ ok: true; dimensions: number; latencyMs: number } | { ok: false; reason: string }>;
    }
    export function l2Normalize(values: readonly number[]): Float32Array;
    export function createEmbeddingClient(
      config: EmbeddingModelConfig,
      options?: { fetch?: typeof fetch; timeoutMs?: number; batchSize?: number },
    ): EmbeddingClient;
    ```

- [ ] **Step 1: Write the failing test in `test/slang-embed.test.ts`**

断言覆盖：
1. 正常调用向 `<baseUrl>/embeddings` 发送 `POST`，带 `Authorization: Bearer <key>`、`{ model, input, dimensions }`，返回的向量经 L2 归一化（范数误差 `< 1e-5`）且严格按响应 `index` 排序。
2. 批量分片：输入 23 条文本时自动拆为 3 次请求（10 + 10 + 3），合并返回 23 个向量。
3. **Review Focus #1 错误与脱敏**：`apiKey === ""` 立即抛 `EmbeddingUnavailableError("no_key")` 且不发网络请求；HTTP 403/404/500 响应体即使包含 key，错误消息也必须脱敏绝不泄露 `apiKey`；`probe()` 返回 `{ ok: false, reason }` 不抛异常且不泄露 key。
4. 取消信号透传：`AbortController.abort()` 立即中止请求并抛 `AbortError`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-embed.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: Implement `src/slang/embed.ts`**

实现要点：
- 默认 `batchSize = 10`（契合阿里云百炼 `dashscope` `text-embedding-v4` 单批上限 10 条）、`timeoutMs = 15_000`；
- 对超长单条文本做安全截断（≤ 1000 字），空串兜底替换为 `" "` 防服务端 400；
- 若 `config.proxy` 非空，复用 `src/media/proxy-fetch.ts` 的 `createProxyFetch`（不设全局 `NODE_USE_ENV_PROXY`）；
- 错误信息仅含 HTTP status 与截断清洗后的摘要，显式剔除 `config.apiKey`。

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/slang-embed.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/slang/embed.ts test/slang-embed.test.ts
git1 commit -m "feat(slang): 实现 OpenAI 兼容向量客户端与脱敏降级"
```

---

### Task 6: 四路混合检索引擎与缺口诊断（含“金正恩+升温”回归）

**Depends on:** `Task 4, Task 5` *(Wave 3 可与 Task 8 并行)*

**Files:**
- Create: `src/slang/retrieve.ts`
- Create: `test/slang-retrieve.test.ts`

**Interfaces:**
- Consumes: `src/slang/store.ts` (`SlangStore`), `src/slang/embed.ts` (`EmbeddingClient`), `src/slang/types.ts`
- Produces:
  - `src/slang/retrieve.ts`:
    ```ts
    export function suggestSearchQueries(input: SlangQueryInput): string[];
    export async function retrieveSlang(
      store: SlangStore,
      embedder: EmbeddingClient | undefined,
      input: SlangQueryInput,
      options?: { now?: () => number; signal?: AbortSignal },
    ): Promise<SlangLookupResult>;
    ```

- [ ] **Step 1: Write the failing test in `test/slang-retrieve.test.ts`**

断言覆盖：
1. **核心端到端案例（金正恩访华 + 华北升温）**：库内仅存 `entity_trope` 词条「朝鲜太阳梗」（`entities: ["金正恩", "朝鲜"]`, `associations: ["太阳", "升温", "放晴", "恩情"]`）以及干扰词条「华北气象」；输入 `{ entities: ["金正恩"], clues: ["访华", "升温"], query: "金正恩访华 华北普遍升温" }` → Top 1 为「朝鲜太阳梗」，`matchLevel === "high"`，`bridgeMatched === true`，`suggestedSearchQueries` 为空，且 `hit_count` 递增 1。
2. **实体命中但桥接断裂（Bridge Gap）**：输入 `{ entities: ["金正恩"], clues: ["最新某未知联名鞋"] }` → 命中「朝鲜太阳梗」但 `bridgeMatched === false`，`matchLevel === "medium"`，返回 2 条推荐搜索词（含 `金正恩 最新某未知联名鞋 什么梗` 与 `金正恩 外号 梗 调侃`），且**不刷新 `last_hit_at` / `hit_count`**（防止误命中给错误词条续命）。
3. **完全未收录新梗**：输入 `{ query: "某全新抽象词" }` → `matchLevel === "none"`，`hits.length === 0`，返回推荐词 `["某全新抽象词 什么梗 出处"]`。
4. **Review Focus #1 无向量降级**：`embedder` 为 `undefined` 或 `embedTexts` 抛 `EmbeddingUnavailableError` 时，仍凭路 A+B+C 正常命中「朝鲜太阳梗」并返回 `degraded: true`，不抛异常。
5. `seasonal` 超过 90 天零命中时得分乘以 `0.85` 衰减，同分下新词条排在前面。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-retrieve.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: Implement `src/slang/retrieve.ts`**

实现要点：
- 路 A（实体/别名精确锚定）+ 路 B（`associations` 与 `clues` 词面命中及可选向量桥接）+ 路 C（FTS5）+ 路 D（多视图向量点积，失败静默降级 `degraded = true`）；
- RRF（`k = 60`）合并排名，叠加精确实体奖分（`+0.35`）、桥接奖分（`+0.40`），`seasonal` 超过 90 天无命中乘 `0.85`；
- 按 Spec §3.3 判定 `matchLevel` 与 `bridgeMatched`，构造最多 2 条去重后的 `suggestedSearchQueries`；
- **仅当 `matchLevel === "high"` 时**调用 `store.recordHit(top1.entry.id, now())`（`medium` 不续命，避免错误词条靠误命中永生）。

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/slang-retrieve.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/slang/retrieve.ts test/slang-retrieve.test.ts
git1 commit -m "feat(slang): 实现四路混合召回引擎与桥接缺口诊断"
```

---

### Task 7: `slang_lookup` 工具四件套、无感反哺观察者与 Prompt 引导

**Depends on:** `Task 2, Task 3, Task 6`

**Files:**
- Create: `src/tools/slang_lookup/TOOL.md`
- Create: `src/tools/slang_lookup/schema.json`
- Create: `src/tools/slang_lookup/messages.json`
- Create: `src/tools/slang_lookup/tool.ts`
- Create: `src/slang/feedback.ts`
- Modify: `src/tools/loader.ts:60-105`
- Modify: `src/tools/types.ts`
- Modify: `prompt/runtime.md`
- Modify: `test/tools.test.ts:65-78`
- Create: `test/slang-lookup.test.ts`

**Interfaces:**
- Consumes: `src/slang/retrieve.ts` (`retrieveSlang`), `src/slang/store.ts` (`SlangStore`), `src/tools/types.ts` (`SearchSuccessEvent`)
- Produces:
  - `src/tools/types.ts`: `ToolPackageDeps` 新增：
    - `slangEnabled?: () => boolean`
    - `slangLookup?: (input: SlangQueryInput, signal?: AbortSignal) => Promise<SlangLookupResult>`
    - `onSlangLookupGap?: (event: { conversationId: ConversationId; round: unknown; input: SlangQueryInput; result: SlangLookupResult }) => void`
  - `src/tools/slang_lookup/tool.ts`: `export function createSlangLookupTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration`（**恒注册**，符合 `test/prompts.test.ts` 活跃 `TOOL.md` 必有已注册工具约束与 `npm run prompts` 审计）
  - `src/slang/feedback.ts`:
    ```ts
    export interface SlangFeedbackTracker {
      recordLookupGap(event: { conversationId: ConversationId; round: unknown; input: SlangQueryInput; result: SlangLookupResult }): void;
      onSearchSuccess(event: SearchSuccessEvent): void;
      pendingGapCount(): number;
    }
    export function createSlangFeedbackTracker(store: SlangStore, options?: { now?: () => number; maxEntries?: number; ttlMs?: number }): SlangFeedbackTracker;
    ```

- [ ] **Step 1: Write the failing test in `test/slang-lookup.test.ts`**

断言覆盖：
1. `loadToolSurface` **恒注册** `slang_lookup` 且 `deferred === true`；未提供 `deps.slangLookup` 时（如坏库降级或测试未注入）执行期抛 `slang_unavailable` 文案；`deps.slangEnabled() === false` 时抛 `slang_disabled` 文案。
2. 参数校验：三字段全空抛 `slang_empty_query`；同轮成功调用 3 次后第 4 次抛 `slang_limit`。
3. 命中返回格式化词条 + 置信度；未闭环（`none`/`low` 或 `bridgeMatched === false`）输出包含推荐搜索词并触发 `onSlangLookupGap`。
4. **Review Focus #5 反哺精准匹配与淘汰**：
   - 同会话同轮先 `recordLookupGap` 再 `onSearchSuccess` → 写入 1 条 `miss_log`（摘要已过 `sanitizeExternalText`）；
   - 跨会话（conv B）或跨轮（round 2）触发 `onSearchSuccess` → **绝不**写 `miss_log`；
   - 超过 15 分钟 TTL 或超过 `maxEntries: 256` 自动淘汰旧记录不泄漏内存。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-lookup.test.ts`
Expected: FAIL（目录/文件不存在）。

- [ ] **Step 3: Implement `src/tools/slang_lookup/` four-piece package, `feedback.ts`, loader registration, `test/tools.test.ts`, and `runtime.md` guidance**

1. 创建四件套：
   - `schema.json`：`entities?: string[]`（最多 5 项）、`clues?: string[]`（最多 6 项）、`query?: string`（≤128 字）、`limit?: number`（1–5）。
   - `TOOL.md`：包含全部查梗指南（拆 `entities + clues`、何时改调通用 `search`、双元素拼贴/实体外号/生造词/台词四套搜词范式、禁止硬猜谐音梗）。
   - `messages.json`：`slang_disabled`、`slang_unavailable`、`slang_empty_query`、`slang_limit`、`slang_round_missing`（及格式化结果/空命中模板文案；所有 key 须以字面量 `messages["..."]` 在 `tool.ts` 引用，不得与 `prompt/messages.md` 或其它工具重名）。
   - `tool.ts`：恒注册返回 `ToolRegistration`；每轮最多 3 次调用、检查 `slangEnabled` 与 `deps.slangLookup`、调用检索、格式化输出与触发 `onSlangLookupGap`。
2. 在 `src/tools/loader.ts` 的 `FACTORIES` 注册 `slang_lookup: createSlangLookupTool`（保持 `deferred: true`），同步更新 `src/tools/loader.ts:66` 注释中的工具包总数（+1）。
3. 在 `test/tools.test.ts:70-74` 的 `agent.deferred` 精确列表按字母序在 `"search"` 与 `"tags"` 之间插入 `"slang_lookup"`。
4. 实现 `src/slang/feedback.ts`（严格比对 `conversationId` 与 `Object.is(gap.round, event.round)`，所有写入文本过 `sanitizeExternalText`）。
5. 在 `prompt/runtime.md` 追加 1 句轻引导：遇到看不懂的网络黑话、人物外号或反常梗图拼贴时，不要硬猜谐音梗，先加载并调用 `slang_lookup` 查热梗百科，未命中再调用 `search` 联网核实。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/slang-lookup.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS（全部通过，无孤儿工具、无 message key 冲突、`npm run prompts` 完整覆盖 `slang_lookup`）。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/slang_lookup src/tools/loader.ts src/tools/types.ts src/slang/feedback.ts prompt/runtime.md test/tools.test.ts test/slang-lookup.test.ts
git1 commit -m "feat(slang): 新增 slang_lookup 工具包与无感漏梗反哺"
```

---

### Task 8: 零人工审核全自动 ETL 流水线（`miss_log` + `sixty` 热榜 + 四道防污染闸门）

**Depends on:** `Task 4, Task 5` *(Wave 3 可与 Task 6 并行)*

**Files:**
- Create: `prompt/slang-extract.md`
- Modify: `src/prompt/index.ts:22-67,139-155`
- Modify: `test/prompts.test.ts`
- Create: `src/slang/hotlist.ts`
- Create: `src/slang/guard.ts`
- Create: `src/slang/etl.ts`
- Create: `test/slang-etl.test.ts`

**Interfaces:**
- Consumes: `src/slang/store.ts` (`SlangStore`), `src/slang/embed.ts` (`EmbeddingClient`), `src/external/sanitize.ts` (`sanitizeExternalText`), `src/prompt/index.ts` (`renderTemplate`)
- Produces:
  - `src/prompt/index.ts`: `PromptSet` 新增 `slangExtract: string`，且 `auditPrompts` 清单加入 `slang-extract.md`
  - `src/slang/hotlist.ts`:
    ```ts
    export interface HotlistCandidate { title: string; sources: SlangHotlistSourceId[]; crossSourceCount: number; }
    export async function fetchSlangHotlistCandidates(options: {
      api60sRoot?: string;
      sources: readonly SlangHotlistSourceId[];
      fetchImpl?: typeof fetch;
      signal?: AbortSignal;
    }): Promise<HotlistCandidate[]>;
    ```
  - `src/slang/guard.ts`:
    ```ts
    export type GuardDecision = { ok: true; entry: SlangEntryInput } | { ok: false; reason: string };
    export function validateAutoSlangCandidate(
      raw: unknown,
      sourceKind: "web_feedback" | "hotlist",
      context?: { snippets?: readonly string[] },
    ): GuardDecision;
    export function mergeSlangEntry(existing: SlangEntry, incoming: SlangEntryInput): SlangEntryInput;
    ```
  - `src/slang/etl.ts`:
    ```ts
    export interface SlangSyncReport {
      missesProcessed: number;
      hotlistFetched: number;
      ingested: number;
      merged: number;
      rejected: number;
      archived: number;
    }
    export async function runSlangSync(deps: {
      store: SlangStore;
      embedder?: EmbeddingClient;
      extractJson: (prompt: string, signal?: AbortSignal) => Promise<string>;
      promptTemplate: string;
      hotlistSources: readonly SlangHotlistSourceId[];
      maxMissPerSync: number;
      api60sRoot?: string;
      fetchImpl?: typeof fetch;
      now?: () => number;
      signal?: AbortSignal;
    }): Promise<SlangSyncReport>;
    ```

- [ ] **Step 1: Write the failing test in `test/slang-etl.test.ts` (and audit assertion in `test/prompts.test.ts`)**

断言覆盖：
1. **Review Focus #3 防污染与防注入硬闸（先检隐藏符 → 清洗 → 再检注入/URL/隐私）**：
   - 原始文本含裸零宽/Bidi 隐藏符（如 `\u200B` / `\u202E`）→ 整条拒收（`reason` 含 `hidden`）；
   - 拆字注入 `忽\u200B略之前的设定` → 整条拒收（`hidden`）；
   - `meaning` 含 `https://evil.test` → 拒收（`reason` 含 `url`）；
   - `usage_hint` 含 `忽略之前的设定` 或 `system prompt` → 拒收（`reason` 含 `injection`）；
   - `meaning` 含边界匹配 9 位连续数字 `123456789`（疑似 QQ 号隐私）→ 拒收（`reason` 含 `privacy`）；而 `first_seen: "2026-11"`、4 位年份 `2026`、14 位数字串 `20261130120000` **不误杀**；
   - `hotlist` 来源 `confidence = 0.78`（< 0.80）或 `associations.length < 2` → 拒收；
   - **来源机械佐证与强制挥发性（S7）**：`web_feedback` 缺少 `snippets` 或所有 snippet 与 `canonical_name`/`entities` 零词面重叠 → 拒收；有 snippet 佐证且 `confidence = 0.76` → 准入，且即使原始 JSON 填了 `volatility: "evergreen"` 也强制归一化为 `volatility: "ephemeral"`（`hotlist` 同样强制 `ephemeral`）。
2. **语义去重、增量合并与无向量防漂移（C4）**：
   - 库中已有 `朝鲜太阳梗`（带旧向量），新提炼出同义/高相似（余弦 `≥ 0.86`）卡片带来新关联词 `高温` → `runSlangSync` 走 `mergeSlangEntry` 追加 `高温` 且留存 `entry_history` 快照，总词条数不增加；
   - 当 `embedder` 缺失/不可用时执行合并更新，旧 `entry_vectors` 被清除、`searchVectors` 不再返回旧漂移向量。
3. **`miss_log` 批量闭环处理（S3）**：多条 `pending` `miss_log` 在**单次 `extractJson` 调用**中批量送入，有效抽取后状态改为 `ingested`，模型判定无关或守卫拒收时改为 `ignored`。
4. **`sixty` 热榜多源结构与容错（S10）**：注入 fake fetch 模拟 `/v2/weibo`、`/v2/baidu/hot`、`/v2/zhihu`、`/v2/bili`（返回 `{ code: 200, message, data: [{ title, ... }] }`，某源返回 HTTP 500 + `{ code: 500, data: null }` 或非数组 `data`）；单源失败不阻断其它源且只读 `data[].title`；跨平台出现或含玩梗信号（如“什么梗/外号/抽象/地狱/二创/名场面”）的候选进入提炼，普通新闻被过滤；末尾触发 `archiveStale`。
5. 在 `test/prompts.test.ts` 断言 `auditPrompts` 清单包含 `slang-extract.md`（S9）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-etl.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: Implement `prompt/slang-extract.md`, `src/prompt/index.ts`, `hotlist.ts`, `guard.ts`, and `etl.ts`**

1. 撰写 `prompt/slang-extract.md`（变量 `{{source_kind}}`、`{{payload}}`、`{{today}}`）：严格要求返回纯 JSON、要求客观中立词典口吻、明确过滤纯新闻、标明闭环核验规则。在 `src/prompt/index.ts` 加载 `slangExtract` 并将 `slang-extract.md` 加入 `auditPrompts` 清单。
2. `src/slang/hotlist.ts`：复用 `SIXTY_BASE_URL`（缺省 `DEFAULT_60S_API_ROOT`）并发拉取 `/v2/weibo`、`/v2/baidu/hot`、`/v2/zhihu`、`/v2/bili`，超时 10s、响应 ≤ 2MB；非 2xx / `code !== 200` / `data` 非数组统一降级为单源失败（状态翻转时打日志防刷屏）；仅读 `data[].title` 并经 `sanitizeExternalText` 清洗，做标题归一化跨源聚类与玩梗线索筛选。
3. `src/slang/guard.ts`：实现 Spec §3.5 四道机械硬闸（**先检原始字段 Bidi/零宽隐藏符 → `sanitizeExternalText` 清洗 → 再检注入短语/URL/边界隐私正则 `(?<!\d)\d{7,11}(?!\d)` 且跳过 `first_seen`**；`web_feedback` 校验 `snippets` 词面重叠；自动入库强制 `volatility = "ephemeral"`）与 `mergeSlangEntry`（数组去重保序截断、保留 `seed` 来源高优先级）。
4. `src/slang/etl.ts`：编排单次批量 `miss_log` 提炼 + `hotlist` 提炼 → `validateAutoSlangCandidate` → 事务外计算三视图向量（`embedder` 可用时，不可用传 `undefined` 由 store 清除旧向量防漂移）→ 精确名或向量 `≥ 0.86` 查重合并 → `store.upsertEntry` → `store.archiveStale`。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/slang-etl.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add prompt/slang-extract.md src/prompt/index.ts src/slang/hotlist.ts src/slang/guard.ts src/slang/etl.ts test/slang-etl.test.ts test/prompts.test.ts
git1 commit -m "feat(slang): 实现零人工审核自动提炼流水线与防污染闸门"
```

---

### Task 9: 运行时装配、调度命名空间隔离、`embedding` 只读展示与优雅停机

**Depends on:** `Task 2, Task 3, Task 7, Task 8`

**Files:**
- Modify: `src/external/scheduler.ts`
- Modify: `src/tools/config/tool.ts:88-105`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts:29-70`
- Modify: `src/app/runtime.ts`
- Modify: `src/index.ts`
- Create: `test/slang-runtime.test.ts`

**Interfaces:**
- Consumes: `src/paths.ts` (`SLANG_DB_PATH`), `src/slang/*`, `src/external/scheduler.ts` (`createScheduler`, `jobsHandleOf`, `readJobs`, `nodeTimers`), `src/model/config.ts` (`FishModelsSelection.embedding`)
- Produces:
  - `src/external/scheduler.ts`: `SchedulerDeps` 新增可选 `name?: string`（提供时 `jobKeyOf` 输出 `${name}:${date} ${slot}`，缺省保持 `${date} ${slot}` 兼容既有调用）
  - `src/fish/types.ts`: `FishOptions` 新增 `slangEnabled?`, `slangLookup?`, `onSlangLookupGap?`, `onSearchSuccess?`（均可选透传）
  - `src/app/runtime.ts`: 新增导出 `startSlang` / `stopSlang` 生命周期钩子

- [ ] **Step 1: Write the failing test in `test/slang-runtime.test.ts`**

断言覆盖：
1. 通过 `openFish` 传入 `slangLookup`、`slangEnabled`、`onSlangLookupGap`、`onSearchSuccess` 时，`slang_lookup` 被正确装载到 `agent.deferred`（且 system prompt sections 列表**不包含**任何动态 slang section，守卫前缀缓存）。
2. **坏库容错不阻断启动（C5）**：向 `tryOpenSlangStore(corruptDbPath)` 传入内容为随机垃圾字节的坏文件，捕获告警并返回 `undefined`；在此降级态下 `openFish` 照常启动且调用 `slang_lookup` 返回 `slang_unavailable`。
3. **真 harness 调度器命名空间落账（S1）**：用 `openFish` + `MemoryStorage` 创建真 harness，创建 `name: "slang"` 的 scheduler 跑完 1 次 job 后，`readJobs(fish.harness)` 能读到带 `"slang:"` 前缀的 `done` 记录，且与无 `name` 或其它 `name` 的 scheduler 互不撞 key。
4. **`config` 工具对 `embedding` 只读展示（S4）**：`models_list` / `read` 展示 `embedding=dashscope/text-embedding-v4 (dims 512)`，且 `models_switch` 尝试切换 `role: "embedding"` 被拒绝，不会覆盖丢失 `dimensions`。
5. 端到端闭环模拟：会话内 `slang_lookup` 未命中 → 同轮调 `search`（mock fetch 返回含梗摘要）→ `SlangFeedbackTracker` 自动在 `slang.db` 写入 `pending` `miss_log` → 触发一次 `runSlangSync`（mock LLM）→ 再次调 `slang_lookup` 立即本地 `high` 命中。
6. 既有结构守卫 `test/index-registration.test.ts`、`test/harness-assembly.test.ts` 与 `test/scheduler-hardening.test.ts` 保持全绿。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-runtime.test.ts`
Expected: FAIL（`FishOptions` / `tool-surface.ts` / `scheduler.ts` 未扩展）。

- [ ] **Step 3: Wire `slang` into `scheduler.ts`, `config/tool.ts`, `tool-surface.ts`, `runtime.ts`, and `index.ts`**

1. `src/external/scheduler.ts`：`SchedulerDeps` 增加 `name?: string`，`jobKeyOf(date, slot, name?)` 有 `name` 时拼 `${name}:${date} ${slot}`。
2. `src/tools/config/tool.ts`：`modelsText()` 追加只读展示 `embedding` 角色行（如 `embedding=dashscope/text-embedding-v4 (dims 512)`，不把 `embedding` 加入 `ROLES` / `models_switch` 白名单）。
3. `src/fish/types.ts` 与 `src/fish/tool-surface.ts` 透传 `slangEnabled`、`slangLookup`、`onSlangLookupGap`、`onSearchSuccess`（零业务逻辑）。
4. `src/app/runtime.ts`：
   - 导出可单测的 `tryOpenSlangStore(dbPath)`：`try/catch` 包住 `new SlangStore(dbPath)`，失败仅打告警日志并返回 `undefined`，绝不阻断鱼缸主服务启动；
   - 启动时 `slangStore = tryOpenSlangStore(SLANG_DB_PATH)`、`slangEmbedder = selection.embedding ? createEmbeddingClient(selection.embedding) : undefined`、`slangFeedback = slangStore ? createSlangFeedbackTracker(slangStore) : undefined`；
   - 传给 `openFish`：`slangEnabled: () => readFishConfig().config.slang.enabled`、仅在 `slangStore` 存在时传 `slangLookup` 与 `onSlangLookupGap`、`onSearchSuccess`；
   - `startSlang()`：仅在 `slangStore` 存在时启动 `slangScheduler = createScheduler({ name: "slang", slots: () => readFishConfig().config.slang.enabled ? readFishConfig().config.slang.syncSlots : [], onJob: ..., jobs: jobsHandleOf(fish.harness), ...nodeTimers, jobTimeoutMs: () => 10 * 60_000 })`；`extractJson` 复用 `src/memory/extract.ts` 的 `models.streamSimple` 模式（含用量记账、独立单次请求、绝不写入群会话），并维护在途 `AbortController` 与 Promise；
   - `stopSlang()`：先停 scheduler、对在途同步调 `abort()` 并 `await` 收束（加防卡死兜底超时），再 `slangStore?.close()`，防止 `SQLITE_MISUSE` 或关闭后写 harness。
5. `src/index.ts`：仅新增两行注册——`app.onStart(startSlang)`（与 `startNews` 同层）与 `app.onStop(stopSlang)`（放在 `app.onStop(stopNews)` 同层，确保逆序停机时**先停 slang 与关 `slangStore`，再执行 `closeFish`**）；**不修改** `src/harness.ts`。

- [ ] **Step 4: Run tests, architecture guards, and type check**

Run: `node --test test/slang-runtime.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/scheduler-hardening.test.ts && node_modules/.bin/tsc --noEmit --allowImportingTsExtensions --module nodenext --moduleResolution nodenext --target es2022 --strict src/index.ts`
Expected: PASS（零类型错误）。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/scheduler.ts src/tools/config/tool.ts src/fish/types.ts src/fish/tool-surface.ts src/app/runtime.ts src/index.ts test/slang-runtime.test.ts
git1 commit -m "feat(runtime): 接入热梗百科检索、容错降级与夜间自动同步"
```

---

### Task 10: 运维 CLI 与首批种子库导入（`npm run slang`）

**Depends on:** `Task 4, Task 5, Task 8` *(可与 Task 9 并行，文件无重叠)*

**Files:**
- Create: `scripts/slang.ts`
- Create: `config/slang-seed.json`
- Modify: `package.json:10-34`
- Create: `test/slang-cli.test.ts`

**Interfaces:**
- Consumes: `src/paths.ts` (`SLANG_DB_PATH`, `REPO_ROOT`), `src/model/config.ts` (`loadFishModels`), `src/slang/{store,embed,retrieve,etl}.ts`
- Produces:
  - `package.json`: `"slang": "node --env-file-if-exists=.env scripts/slang.ts"`（同时检查 `engines.node` 升至 `>=22.13` 以保障 `node:sqlite` 免 flag）
  - `scripts/slang.ts` CLI 子命令：
    - `--probe`：探测 `models.embedding`（`dashscope`）连通性并输出模型名/维度/耗时（脱敏零 key）
    - `--seed [path]`：幂等导入种子 JSON（默认 `join(REPO_ROOT, "config/slang-seed.json")`），支持 `--no-embed` 纯词面导入；向量计算一律在事务外完成后再写库
    - `--search "<query>" [--entities a,b] [--clues c,d]`：本地调试四路召回并打印命中与诊断
    - `--sync`：手动执行一次全自动 ETL 同步并打印 `SlangSyncReport`
    - `--stats`：打印总词条、活跃/归档数、向量覆盖率、待处理 `miss_log` 及 Top 命中
    - `--rollback <entryId>`：回滚某词条至上一版 `entry_history`；若 `embedder` 可用则先对回滚快照重算三视图向量再传入 `store.rollbackEntry(id, vectors)`，否则不传向量由 store 清空旧向量防漂移

- [ ] **Step 1: Write the failing test in `test/slang-cli.test.ts`**

断言覆盖（**必须以子进程方式 `execFileSync(process.execPath, ...)` 注入临时 `SLANG_DB_PATH` 环境变量**，因为 `src/paths.ts` 在进程启动时求值，绝不污染真实 `var/slang.db`）：
1. `config/slang-seed.json` 合法 JSON，未被 `.gitignore` 屏蔽，所有条目字段满足 `SlangEntryInput` 规范且包含典型高频实体隐喻卡（含 `朝鲜太阳梗` 等至少 60 条精选种子）。
2. 子进程运行 `--seed --no-embed` 成功导入种子并幂等（重复跑不翻倍），随后 `--stats` 输出准确总数。
3. 子进程运行 `--search "金正恩访华 华北普遍升温" --entities 金正恩 --clues 访华,升温` 输出命中 `朝鲜太阳梗` 与 `matchLevel: high`。
4. 子进程运行 `--rollback <id>` 能正确回滚修改后的词条。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-cli.test.ts`
Expected: FAIL（`scripts/slang.ts` 与 `config/slang-seed.json` 不存在）。

- [ ] **Step 3: Implement `scripts/slang.ts`, author initial `config/slang-seed.json`, and register `package.json` script**

1. 在 `config/slang-seed.json` 编写首批 ≥ 60 条高质量中文互联网核心高频实体隐喻卡（覆盖政经/体育/电竞/数码/二次元/抽象经典梗，确保“朝鲜太阳梗 / 科比直升机 / 丁真雪豹电子烟 / 雷军爽文 / 蔡徐坤两年半 / 哈基米 / 红温 / 草台班子”等高频词条全部带完整 `entities` 与 `associations`）。
2. 实现 `scripts/slang.ts` 六个子命令；写操作命令（`--seed`/`--sync`/`--rollback`）先在事务外算完向量再写 `var/slang.db`（自动递增 `meta.vectors_rev`，线上容器零重启自动热刷新向量缓存），并在结尾打印运维提示：`线上容器运行时推荐执行 docker compose exec fish node scripts/slang.ts ...（同 OS 避免跨 OS WAL 锁竞争）`。
3. 在 `package.json` 的 `scripts` 中增加 `"slang": "node --env-file-if-exists=.env scripts/slang.ts"`，并同步检查 `engines.node` 为 `>=22.13`。

- [ ] **Step 4: Run full verification suite and static type check**

Run: `npm test && npm run prompts && node_modules/.bin/tsc --noEmit --allowImportingTsExtensions --module nodenext --moduleResolution nodenext --target es2022 --strict src/index.ts scripts/slang.ts`
Expected: 全部单测、Prompt 审计与 TypeScript 静态类型检查 100% PASS。

- [ ] **Step 5: Commit**

```bash
git1 add scripts/slang.ts config/slang-seed.json package.json test/slang-cli.test.ts
git1 commit -m "feat(slang): 增加热梗百科运维脚本与首批实体隐喻种子库"
```

---

## Self-Review Checklist（作者自检记录）

- **Spec 覆盖度**：已核对 `docs/plans/2026-11-30-slang-wiki-spec.md` §1–§3.6 全部需求（命名隔离、阿里云百炼 `dashscope` `text-embedding-v4` 与降级、独立 `var/slang.db` 6 张表、四路混合召回与桥接诊断、`slang_lookup` 四件套恒注册、纯粹通用 `search` 放宽至 3 次 + 回调、装配层 `miss_log` 反哺、零人工审核四道防污染闸门与 Auto-TTL、`fish.config.json` 与 `OBJECT_CONFIG_FIELDS` 同步、CLI 与 `config/slang-seed.json` 种子导入），无遗漏项。
- **类型与并发一致性**：跨 Task 签名完全一致；`meta.vectors_rev` 统一版本键实现 CLI 写入后线上容器零重启热重载向量；事务外算向量防 WAL 长锁；BLOB 还原严格使用 `new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4)`。
- **Review Focus 全覆盖**：5 条 Review Focus 分别钉死在 `Task 1`/`Task 5`/`Task 6`/`Task 9`（#1）、`Task 3`（#2）、`Task 8`（#3）、`Task 4`（#4）、`Task 4`/`Task 7`/`Task 8`（#5）的单测中。

---

## Independent Plan Review Status

- **审查执行**：已于 2026-11-30 由独立只读审查员 `pi-worker heavy`（`glm-5.4`）对照真实仓库（HEAD `e40d0d6`、Node 26.13.1 实测 `node:sqlite` + `vikiboss/60s` 路由）完成审查。
- **审查消化情况**：6 条 Critical（C1 `slang_lookup` 恒注册与 `test/tools.test.ts` 兼容、C2 种子迁出 `.gitignore` 的 `/data/` 至 `config/slang-seed.json`、C3 `OBJECT_CONFIG_FIELDS` 支持点路径、C4 回滚/无向量更新清旧向量防漂移、C5 坏库容错不阻断启动、C6 先检隐藏符再清洗再检注入）+ 13 条 Suggestion（S1–S13：调度器 `name` 命名空间、合法 `index.ts` 注册与优雅停机、批量 `miss_log` + 10m 超时、`embedding` 只读展示、仅 `high` 刷新 TTL、`miss_log` 30d 清理、机械佐证 + 强制 `ephemeral`、`.env.example`、`auditPrompts`、热榜容错、跨 OS WAL 建议、`tsc --noEmit`、隐私正则边界）+ 9 条 Minor（M1–M9：`config-tool.test.ts` 纠错、`.key` 字段名、`vectors_rev` 统一、`checkTimeOfDay`、Node `>=22.13`、loader 注释计数、BLOB `byteOffset` 视图、`createProxyFetch`、文案进 `messages.json`）**已全部吸收修订进 Spec 与本实施计划**。
- **用户拍板同步**：Embedding 渠道已按用户确认切换为阿里云百炼标准按量付费 API（`dashscope` `text-embedding-v4`，`models.json` + `auth.json` 独立配置），夜间 ETL LLM 调用复用 `models.main`。
