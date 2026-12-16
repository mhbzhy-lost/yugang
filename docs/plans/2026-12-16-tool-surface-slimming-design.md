# 主鱼静态工具面瘦身（群聊 20 → 14 / 私聊 21 → 10）设计规格

## 1. 背景与目标

工具全面异步化后，主鱼静态挂载工具数为 **21 个（群聊 20 / 私聊 21）**，尤其私聊运行着量化本地模型（`magnitude-local`，甜点区 5–12 个）却承载了最多的 21 个工具。本设计在不引入破坏前缀缓存的 `deferred` / `tool_search`、也不新建碎片化 `dispatch_*` 的前提下，通过**「同类合并 + 按群/私聊双向静态会话隔离 + 低频直通下沉子代理内部包 + 停用无需求工具」**，实现：

- **Root Host 注册工具总数**：`21 → 15`（10 直通 + 4 派单 + 1 控制）；
- **群聊会话静态可见工具**：`20 → 14`（精确落入业内 8–15 甜点区）；
- **主人私聊静态可见工具**：`21 → 10`（精确落在量化本地模型 5–12 甜点区中心）；
- **既有重启迁移与前缀缓存**：`installStartupMigrations`（`src/fish/startup.ts:68`）每次启动原子重写所有存量会话的 `AgentDoc.tools`，零手工迁移、零运行期缓存破坏。

### 瘦身后工具矩阵（15 注册 = 9 共用 + 1 私聊专属 + 5 群聊专属）

| 分层 | 数量 | 工具清单 |
| --- | --- | --- |
| **群聊 & 私聊共用** | 9 | `say_words`、`say_media`、`say_meme`、`say_voice`、`look`、`meme`、`video`（合并 `bili_video`）、`dispatch_draw`、`job_control` |
| **私聊专属（`PRIVATE_ONLY_TOOL_NAMES`）** | 1 | `config`（合并 `restart` 为 `action: "restart"`，0 新增参数，仅主人私聊可用） |
| **群聊专属（`GROUP_ONLY_TOOL_NAMES`）** | 5 | `remind`、`watch`（主人群内点名，零破坏）、`dispatch_research`（合并 `dispatch_eh` 薄分流，内部仍挂 `slang_lookup`）、`dispatch_sandbox`、`dispatch_meme_ingest` |
| **子代理内部包（`SUBAGENT_INTERNAL_TOOL_PACKAGES`）** | 24 | 原有 23 个 + `slang_lookup`（退出主鱼工具面，仍由 `dispatch_research` 内部调用；每轮自动 `[梗参考]` 预匹配注入不受影响） |
| **停用包（`DISABLED_TOOL_PACKAGES`，保留目录与四件套校验）** | 8 | 原有 3：`ammo_list`、`ammo_submit`、`now`；新增 5：`bili_video`、`dispatch_eh`、`restart`、`dispatch_repo`、`react` |

- **群聊可见（14 个）** = 9 共用 + 5 群聊专属（`AgentDoc.tools = { remove: ["config"] }`）
- **私聊可见（10 个）** = 9 共用 + 1 私聊专属（`AgentDoc.tools = { remove: ["dispatch_meme_ingest", "dispatch_research", "dispatch_sandbox", "remind", "watch"] }`）
- **未知 / worker 会话（fail-closed）**：剔除 `PRIVATE_ONLY_TOOL_NAMES`（`{ remove: ["config"] }`），绝不把运维配置工具泄露给未知会话。
- **总目录守恒**：`15 主鱼 + 24 子代理内部 + 8 停用 = 47`（不删任何工具目录，零孤儿校验违例）。

## 2. 五项变更契约

### 2.1 `bili_video` 并入 `video`

- **Schema（`src/tools/video/schema.json`）**：保留 `url?` / `ref?`（二选一），新增三个可选字段（保持 `additionalProperties: false`）：
  - `mode?: "watch" | "card"`（缺省 `"watch"`）
  - `withComments?: boolean`（缺省 `false`，仅 `card` 核实模式生效）
  - `withDanmaku?: boolean`（缺省 `false`，仅 `card` 核实模式生效）
- **路由与互斥校验（`src/tools/video/tool.ts`）**：
  - `isCardMode = args.mode === "card" || (args.mode === undefined && (args.withComments === true || args.withDanmaku === true))`
  - 若 `args.mode === "watch"` 且 `args.withComments === true || args.withDanmaku === true` → 拒（`video_card_options_need_card`），禁止静默吞参数；
  - 若传 `ref` 且 `isCardMode`（或传了 `withComments`/`withDanmaku`）→ 拒（`video_card_bili_only`），群附件视频不支持 B 站核实卡片；
  - `isCardMode` 路径：
    - 接受 `url` 为裸 `BVxxxxxxxxxx`、完整 `bilibili.com/video/BV...` 链接或 `b23.tv` 短链，复用现有短链展开 + BV 号提取拿到规范 `bvid`（非 B 站视频如 opus 或非法链接报 `video_card_invalid`）；
    - 直接调用 `src/tools/bili_video/tool.ts` 导出的共享内核 `buildBiliVideoReport(client, { bvid, withComments: args.withComments === true, withDanmaku: args.withDanmaku === true }, signal)`（继续共享 `getBiliClient()` 单例与 `video.dailyBudget`）；
    - **前置闸与错误处理边界**：
      - `browseMaxViewsPerRound` 前置检查必须跳过 `isCardMode`（仅非 `card` 模式检查 `viewedResourceCount(round) >= maxViews`），否则本轮看满视频后会误拦核实卡片；
      - 三条参数校验错误（`video_card_options_need_card`、`video_card_bili_only`、`video_card_invalid`）必须在 `try` 外直接抛出（与 `video_source_choice` 同位），禁止落入 `catch` 被 `videoErrorText` 吞成泛化文案 `video_failed`；
      - **不消耗 `browseMaxViewsPerRound`，不调用 `recordViewedVideo` / `rememberViewedVideoTitle`**（保持 `say_words` 分享前必须真正看过视频的硬闸不变）；
      - 网络/预算/风控等运行期异常沿用 `videoErrorText` 统一分诊。
  - `watch` 路径（缺省）：与现状 100% 一致。
- **停用与兼容**：`bili_video` 加入 `DISABLED_TOOL_PACKAGES`；保留 `src/tools/bili_video/` 目录与 `buildBiliVideoReport` 导出，不删原目录与单测。

### 2.2 `dispatch_eh` 并入 `dispatch_research`（薄分流路径）

- **Schema（`src/tools/dispatch_research/schema.json`）**：保留 `task`（必填，≤2000 字）与 `urls?`（最多 5 条），新增可选字段（保持 `additionalProperties: false`）：
  - `mode?: "general" | "eh"`（缺省 `"general"`）
- **EH 路由与安全围栏（`src/subagents/research/dispatch-tool.ts`）**：
  - 从 `src/subagents/eh/dispatch-tool.ts` 导出 `isEhDomainUrl(raw: unknown): boolean`（去首尾空白与方括号，经 `new URL` 复用 `src/tools/eh_browse/eh-http.ts` 的 `EH_HOST_RULES_HTML` 保持域名单一事实源）与 `executeEhDispatch(...)`；
  - 分流顺序（**必须先于 `validateBrowserUrl` 逐条规范化**，避免 `mode: "general"` + EH 域名被放行或 EH URL 被提前改写）：
    1. 若 `args.mode === "general"` 但 `args.urls` 中任一条命中 `isEhDomainUrl` → 拒（`research_eh_mode_required`），防止把 EH 链接绕道送入普通有网浏览器；
    2. 若 `args.mode === "eh"`，或（`args.mode === undefined` 且 `args.urls` 中任一条命中 `isEhDomainUrl`）→ 走 **EH 分支**：
       - `urls` 允许空（0 条，按关键词搜索 EH）或恰好 1 条且必须通过 `canonicalEhUrl` 校验为 `/g/` 画廊或 `/s/` 阅读页；多于 1 条、混入非 EH 站点或非法子路径一律报 `research_eh_url_bad`；
       - 委托给 `executeEhDispatch(ehArgs, api, context, mappedDeps, ehBundle, ehSay)`——完整保留 `EH_DISPATCH_TASK_MAX`（1000 字，文案明确标「1000 字以内」而非 2000 字）、`browserEnabled()` 热闸、`ehChainOf` 模型链、`agents/eh/` 专用 bundle、`kind: "eh"` 单飞槽、`runEhSubagent`（受控 Cookie 内存 fetch）、`mediaPaths` 回注与 `onEhJobSettled`；
       - **完整 11 键映射**：`mappedDeps = { ...deps, prompts: { ...deps.prompts, messages: { ...deps.prompts.messages, ...ehKeyMap } } }` 必须覆盖全部 11 个 `eh_dispatch_*` 键（含运行期 `failureOf` 直读 `input.deps.prompts.messages` 的 `eh_dispatch_timeout` 与 `eh_dispatch_no_output`），避免硬超时回注退化为裸 key。
    3. 其余（`mode` 为 `undefined` / `"general"` 且无 EH 域名 URL）→ 走既有 `dispatch_research` 路径（再做 `validateBrowserUrl`），零行为变化。
  - **文案防撞车**：在 `src/tools/dispatch_research/messages.json` 中使用 `research_eh_*` 键（共 11 个，含 `research_eh_timeout`），与停用包 `dispatch_eh/messages.json` 的 `eh_dispatch_*` 零冲突。
- **停用与兼容**：`dispatch_eh` 从 `SUBAGENT_DISPATCH_TOOL_PACKAGES` 移至 `DISABLED_TOOL_PACKAGES`；`SUBAGENT_INTERNAL_TOOL_PACKAGES`（含 `eh_browse`）、`models.eh` 与 `agents/eh/` 全部保留。

### 2.3 `slang_lookup` 下沉为子代理内部包

- `slang_lookup` 移入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（`src/tools/loader.ts`，23 → 24 个）：
  - 主鱼群聊与私聊均不再挂载 `slang_lookup`；
  - `src/subagents/research/tools.ts`（`RESEARCH_SUBAGENT_TOOL_NAMES`）已内置 `slang_lookup`，`loader.ts` 自动将其 `messages.json` 归入 `subagentDeps` 供 `dispatch_research` 内部使用；
  - `slangModule` 的每轮自动 `[梗参考]` 预匹配注入、定时热榜/miss_log 同步与 `fish.config.json` 的 `slang` 配置块均保持原样不受影响；
  - `src/tools/slang_lookup/` 目录、单测与 `exposeSubagentInternalTools` 兼容开关原样保留。

### 2.4 `restart` 并入 `config`（`action: "restart"`），并停用 `dispatch_repo` 与 `react`

- **`restart` 并入 `config`**：
  - 新建 `src/tools/config/restart.ts` 导出 `scheduleMasterRestart(deps, api, context)`（保留 `onLongWork("restart", round)`、`restart.notice.json` 落盘、`YUGANG_CONTAINER=1` 退容器 vs 宿主机 respawn、延迟退出，支持可选测试退出钩子 `deps.onRestartExit`）；停用的 `src/tools/restart/tool.ts` 改为从 `../config/restart.ts` 复用，避免活跃包反向 import 停用包；
  - `src/tools/config/schema.json`：`action` 枚举追加 `"restart"`（**0 新增属性**）；
  - `src/tools/config/tool.ts`：在已有的「私聊 + 主人」双硬闸通过后，处理 `args.action === "restart"` 调用 `scheduleMasterRestart`；
  - `src/tools/config/TOOL.md` 与 `messages.json`（`config_restart_reminder`）同步为 `config(action="restart")`；
  - **宿主重启回执迁移**：`restart_done`（由 `src/app/lifecycle.ts:131` 读取）迁入中心文件 `prompt/messages.md` 并删除 `src/tools/restart/messages.json`（可选文件，保证全量 47 包 `mergeToolMessages` 零冲突，且重启回执不退化）；
  - `restart` 加入 `DISABLED_TOOL_PACKAGES` 并从 `MASTER_ONLY_TOOL_NAMES` 移除。
- **`dispatch_repo` 与 `react` 整包停用**：
  - `dispatch_repo` 从 `SUBAGENT_DISPATCH_TOOL_PACKAGES` 与 `MASTER_ONLY_TOOL_NAMES` 移除，加入 `DISABLED_TOOL_PACKAGES`；保留 `src/tools/dispatch_repo/` 与 `src/subagents/repo/` 目录、内核及 `test/subagent-repo.test.ts` 单测；
  - `react` 加入 `DISABLED_TOOL_PACKAGES`；保留 `src/tools/react/` 目录与四件套完整性校验（不删宿主 `FishOptions.react` 必需回调以避免破坏既有测试签名）；`src/fish/tool-surface.ts:180` 核心工具硬校验列表移除 `"react"`（仅保留 4 个 `say_*`）；将宿主 `src/app/emit.ts:97` 引用的 `react_no_target` 迁入 `prompt/messages.md` 并从 `src/tools/react/messages.json` 移除该键（保证 47 包全量合并零冲突）。主鱼群聊与私聊均不再挂载 `react`。

### 2.5 双向会话静态工具隔离（`PRIVATE_ONLY_TOOL_NAMES` + `GROUP_ONLY_TOOL_NAMES`）

- **`src/tools/catalog.ts`**：
  - `MASTER_ONLY_TOOL_NAMES = new Set(["config", "watch"])`
  - `PRIVATE_ONLY_TOOL_NAMES = new Set(["config"])`
  - `GROUP_ONLY_TOOL_NAMES = new Set(["remind", "watch", "dispatch_research", "dispatch_sandbox", "dispatch_meme_ingest"])`
  - `sessionToolChangeFor(registered, chatKey)`：
    - 若 `chatKey !== undefined && isPrivateChatKey(chatKey)`：从 `registered` 收集所有 `GROUP_ONLY_TOOL_NAMES.has(tool.name)` 的注册对象并按 `tool.name` 字典序排序，非空返回 `{ remove: groupOnlyRegs }`，为空返回 `null`；
    - 其余（群聊 / worker / 未知键，fail-closed）：收集所有 `PRIVATE_ONLY_TOOL_NAMES.has(tool.name)` 的注册对象并按 `tool.name` 字典序排序，返回 `{ remove: privateOnlyRegs }`。
  - **私聊 `/new`、建会话与旧库启动对齐**：`src/commands/admin.ts:74-76`、建会话 `src/fish/group.ts:101` 与 `src/fish/startup.ts:46-72` 均已统一调用 `sessionToolChangeFor(registered, key)`，重启后存量私聊自动收敛到 10 个工具、存量群聊自动收敛到 14 个工具。
- **`src/fish/prompt-inspect.ts` 路由诊断同步**：
  - 引入并 re-export `GROUP_ONLY_TOOL_NAMES`；
  - `deferred` 残留判定按会话 `kind` 精确排除预期静态剔除集合（`kind === "private"` 排除 `GROUP_ONLY_TOOL_NAMES`；`kind !== "private"` 排除 `PRIVATE_ONLY_TOOL_NAMES`）；
  - `buildDiagnostics` 新增可选参数 `groupOnlyTools?: readonly string[]`（保持既有直接调用测试向后兼容），对称增加私聊泄露 `GROUP_ONLY_TOOL_NAMES` 判 P0 的门禁。

## 3. Prompt、文档与检验同步

- `prompt/runtime.md:5,9,11`：去掉 `react` 贴表情表述、去掉独立「翻 EH」「看自己的代码」与主鱼直调 `slang_lookup` 的指引，明确遇到看不懂的黑话/梗图直接派 `dispatch_research` 核实（内部会查梗百科+联网），EH 画廊/检索亦归入 `dispatch_research`；同时排查 `prompt/scenes/`、`prompt/personas/` 与 `prompt/messages.md` 中残留的 `react` 工具调用指引并清理；
- `prompt/ops.md`：重启改为 `config` 的 `restart` action，移除陈旧的仓库读写表述；
- `AGENTS.md` & `README.md`：更新主鱼工具面口径为「10 直通 + 4 派单 + 1 控制 = 15 个注册工具（群聊 14 / 私聊 10），`PRIVATE_ONLY_TOOL_NAMES = [config]`，`GROUP_ONLY_TOOL_NAMES` = 5 个群聊专属工具，`SUBAGENT_INTERNAL_TOOL_PACKAGES` = 24 个（含 `slang_lookup`），`DISABLED_TOOL_PACKAGES` = 8 个停用包（含 `react`）」；
- 所有工具面计数与路由守卫单测、`scripts/prompts.ts`、`scripts/real-model-smoke.ts` 全部同步；必跑 `npm run typecheck`、`npm run prompts`、`npm test`、`npm run itbed:smoke`。
