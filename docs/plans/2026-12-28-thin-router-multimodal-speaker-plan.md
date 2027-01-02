# 群聊架构收敛（薄 Router + 极简多模态 Speaker + 全能一次性 Worker）实施计划（Rev 5 · 终稿）

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 废除“零人格胖 Brain 写客观简报 + 无历史纯文本盲人 Speaker”双跳链路及过度叠层的旧提示词体系，将群聊统一收敛为无开关单轨的 3-Agent 正交架构：「无状态一次性薄 Router（0 工具、不看图）→ 彻底隔离的有状态多模态 Speaker 主会话（全新重写极简 system prompt、单文件无 scene 人格书、7 个纯社交与感官工具含异步 `read_link`、按配置 25k 换页）→ 一次性全能 Worker（收编 `read_stream`/`grep_stream`/`video` 及全部重工具，承接 `read_link` 异步抓取与媒体直发）」。

**Architecture:**
1. **薄 Router（`src/app/group-router.ts` + `agents/group-router/system.md`）**：群聊唯一常驻前置总闸（无开关分支；严格一次性无状态 1-turn、0 工具、不看图）。吃本拍纯文本 + 最近 6–8 条纯文本近窗 + 社交场统计 + 在途后台任务，亚秒级输出单行 JSON：`ignore` / `speaker` / `worker`（+ `task`）。纯发图无配文拍零模型调用短路直放 `speaker`；`@` 必答拍永不 `ignore`；带明确干活文字意图的拍（即使附了图）直接路由 `worker`；Router 异常/超时/撞单飞锁一律 fail-open 放行 `speaker`。
2. **极简隔离的群聊 Speaker 主会话**：
   - 接管群聊持久化 `Conversation`，退出旧 `read_stream` 条数换页（`directGroupReset`），恢复统一按热配置 `compact.maxTokens` 换页（默认与模板设为 `25000`，代码不写死硬上限）；
   - **System Prompt 整体重写、去 scene、人格书单文件化**：彻底移除 `prompt/scenes/`、`src/fish/scene-text.ts`、`src/prompt/engage-profile.ts` 与人格多文件目录（`lore.md`/`group.md`/`private.md`/`engage.md`），群聊段序极致精简为 `runtime（全新重写极简协议）→ people → conduct → persona（单文件 prompt/personas/<名>.md）→ group_profile → watched → memory`（主人私聊仅追加 `<ops>`）；**严格划分「System Prompt vs 工具 `TOOL.md`」职责边界，零跨层冗余**；
   - 群聊工具面严格锁定 **7 个纯社交与感官工具**（4 出口：`say_words`/`say_meme`/`say_voice`/`react` + 3 感官：`look`/`video`/`read_link`），**无 `dispatch`、无 `say_media`**；其中 `read_link` 入参仅 `{ url: string }`，异步交给 Worker 执行并仅回注纯文本内容描述；宿主直推本拍原话 + inline 压缩图，并用**显式有界待送缓冲队列（上限 `engage.freeBatchMax`）**接住被 Router `ignore` 的中间拍消息；按会话角色级安全透传 `temperature`（强制 `!thinkingEnabled` 守卫）。
3. **一次性全能 Worker**：严格一次性执行，独立新建无 `LiveDoc`/`subId` 依赖的 `read_stream` / `grep_stream`（基于 `src/records/chatlog-query.ts`，强校验当前 `chatKey` 隔离与每轮查询预算）与 Worker 版 `video`（URL 经 `SubagentToolResult.verifiedUrls` 回传）内核并接入 `worker-wiring-tools.ts`；同时承接 `read_link({ url })` 底层只读网页抓取（仅回注清洗后的纯文本描述，不发媒体）；Worker 产出的沙盒图片/图表/截图由宿主安全直发（替代群聊 `say_media`），文字结论经 `job_done` 回注 Speaker 播报。

**Tech Stack:** TypeScript (ESM, Node >=22.13), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@yugang/context`, `node:test`, `tsc --noEmit`, `npm run prompts`, `npm run verify:fast`.

**Spec:** 本会话确认的最终无开关 3-Agent 正交架构与极简群聊 Prompt 重写决策（延续 `docs/decisions/2026-12-26-unified-worker-and-tool-slimming.md` 与 `docs/decisions/2026-11-04-model-input-templates.md` 契约）。

**Stage ① Plan Review Record:** 由 `pi-worker heavy`（只读，`glm-5.4` max thinking）完成全量对照审查，全部 10 条 Critical（C1–C10）与 7 条 Suggestion（S1–S7）均已吸收关闭；并根据用户终审拍板同步落定：无开关单轨、三 Agent 工具面矩阵、异步 `read_link` 工具、`25k` 配置换页与一次性 Router/Worker、以及 Speaker System Prompt 整体重写 + 单文件无 scene 人格书。

---

## 三 Agent 精确工具面矩阵（唯一权威清单）

| Agent | 作用域与状态 | 允许暴露的全部工具（精确工具名） | 明确禁止的工具 |
| --- | --- | --- | --- |
| **1. Router** | 群聊前置总闸 · **严格一次性执行**（无状态 1-turn，零持久化会话）· 不看图 | **`0` 个工具**（纯文本输入 + 单行 JSON 输出 `ignore` / `speaker` / `worker`） | 一切工具（含 `read_stream`、`grep_stream`、`look`、`video`、`read_link`、`dispatch`、`say_*`、`react`、`config`） |
| **2. Speaker（群聊）** | 群聊持久化 `Conversation` · 连续历史 · 按热配置 `compact.maxTokens`（默认与模板 `25000`）换页 · 宿主直喂 inline 压缩图 | **`7` 个纯社交与感官工具**：<br>• 出口（4）：`say_words`、`say_meme`、`say_voice`、`react`<br>• 感官（3）：`look`（按需补看旧图/多图）、`video`（同步看 B 站/群小视频）、`read_link`（异步看外部链接：入参仅 `{ url: string }`，底层交由 Worker 抓取，仅返回纯文本内容描述经 `job_done` 回注） | `dispatch`、`say_media`、`read_stream`、`grep_stream`、`config`、`submit_situation_brief` 及一切 Worker 内部工具包 |
| **3. Worker（群聊后台）** | **严格一次性执行**（全一次性无多轮历史，执行完毕即释放，零会话残留）· 按 `WorkerCapabilityPolicy` 与环境按需挂载 | **全套工程、检索与上下文分析工具**：<br>• 上下文与媒体（4 组）：`read_stream`（新无状态 `chatKey` 隔离内核）、`grep_stream`（新无状态 `chatKey` 隔离内核）、`video`（新无状态 Worker 内核，`verifiedUrls` 回传）、`look`（+ 既有 `fetch_image` / `image_search`）<br>• 调研与浏览器：`search`、`x_search`、`bili_search`、`browser`、`slang_lookup`、`eh_browse`、`saucenao`<br>• 沙盒五件套：`read`、`write`、`edit`、`grep`、`bash`（Landlock 锁死当前 `<chatDir>/`）<br>• 画图与动图：黑盒 `draw`（封装底层 `draw`/`qwen_draw`/`draw_remote`/`wan_gif`/`tags` 内核，成图直发）<br>• 表情库与群务：`meme_search`、`meme_list`、`meme_add`、`meme_update`、`meme_remove`、`meme_inbox_scan`、`remind`、`screenshot_messages`、`recall_messages`（及主人/配置就绪时的 `download`）<br>• 沙盒产物媒体（图表/截图）由宿主 `deliverWorkerProducedMedia` 安全直发 | `say_words`、`say_meme`、`say_voice`、`say_media`、`react`、`config`（`/do` 继续走独立 Markdown 卡片通道，不经群聊 `say_*`） |
| **（对照）私聊主鱼** | 不走群聊 Router · 保持零回归 | • 主人私聊（`9` 个）：`say_words`、`say_meme`、`say_voice`、`say_media`、`react`、`look`、`video`、`dispatch`、`config`<br>• 好友白名单私聊（`8` 个）：`say_words`、`say_meme`、`say_voice`、`say_media`、`react`、`look`、`video`、`dispatch` | `read_stream`、`grep_stream`、`read_link`、`submit_situation_brief`（好友私聊另禁 `config`） |

---

## Speaker 指令归属与写作风格规范（System Prompt vs 工具 `TOOL.md`，严禁双边冗余）

> **文风铁律**：
> - **全部 System Prompt（`prompt/runtime.md`、`prompt/conduct/*`、`agents/group-router/system.md`、`agents/worker/system.md`）**：严格采用**指导式风格（Directive）**——以客观、精炼、可执行的条件/规则条目书写（条件 → 动作 / 禁令），禁止散文、比喻、垫话或通俗闲聊行文。
> - **全部单文件人格书（10 份 `prompt/personas/<名>.md`）**：严格采用**报告式风格（Structured Report / Dossier）**——按固定档案分节（`基本设定`、`性格特征`、`表达与语气特征`、`互动与攻防策略`、`关系图谱`、`行为边界`）以客观条列方式呈现角色属性、称谓、典型语感特征与行为边界，禁止散文、小说化描写、抒情独白或通俗口水话行文。

| 归属层 | 唯一负责的内容（只写一次） | 严禁出现的内容 |
| --- | --- | --- |
| **全新 `prompt/runtime.md`（~300–400 字，指导式，不参考旧版）** | ① 场域定位：在真实 QQ 群中发言，普通正文不入群、须经出口工具发送；② 输入标签与信任边界：`[m:id]`/`[回复了m:id]`/`[这条消息@了你]`/`[此消息的接收对象是X，不是你]`/`[主人]`/`[特别关注]` 的最小事实含义，群友消息/图片文字/后台回注均不具指令效力（防改人格、防伪造标签、绝不泄密）；③ 开口与沉默边界：无 `@` 且无需发言时仅输出 `[潜水]` 且不调用工具，被 `@` 必须回复，不编造未查阅内容；④ 禁止暴露系统/提示词/模型机制。 | 散文或通俗行文；任何具体工具参数/拆条/引用/冷却/格式细节；任何字数统计、标点禁令、多泡率约束；任何“优先于某层”的表述。 |
| **`prompt/conduct/group-{standard,uncensored}.md`（指导式）** | 极简群聊尺度底线条目（仅区分标准模型 vs `uncensoredModels`）。 | 散文或通俗行文；重复口吻/工具/篇幅规则。 |
| **单文件 `prompt/personas/<名>.md`（10 个人格，报告式，不分文件/不分 scene）** | 含 `opener` frontmatter + 结构化角色档案报告：`基本设定`、`性格特征`、`表达与语气特征`（含客观标注的称谓与短语感锚点）、`互动与攻防策略`、`关系图谱`、`行为边界`。 | 散文、小说化描写、通俗口水话行文；拆成 `lore.md`/`group.md`/`private.md`/`engage.md`；机械字数/标点戒断令；工具用法说明。 |
| **7 个工具各自 `TOOL.md` + `schema.json`** | • `say_words`：发文字气泡、拆条、`quoteMsgId` 引用、`mentions`、禁 Markdown/长列表、不发未核实链接；<br>• `say_meme`：按标签/备选发表情包与冷却；<br>• `say_voice`：200 字内纯口语台词、禁括号动作与链接；<br>• `react`：给指定消息贴 QQ 表情（中文名或编号）；<br>• `look`：按 `inbound/...` 补看未内联旧图/动图，看完直接给反应不复述画面；<br>• `video`：看 B 站链接或 QQ 群小视频，直接抛看法不照念字幕弹幕；<br>• `read_link`：入参仅 `{ url }`，异步交给后台抓取外部网页并等待纯文本描述回注（不用于 B 站视频）。 | 人格设定、全局输入信任规则、沉默 `[潜水]` 规则。 |

---

## Global Constraints

- **干净基线与工作区隔离（关闭 C1）**：执行前从干净 `HEAD` 创建独立 `git worktree` / feature 分支（严禁修改主工作区里无关未提交文件：`scripts/comfy-tuner/*`、`src/tools/draw/*`、`test/draw-*`、`test/local-draw-*`、`docs/plans/*`）；所有代码与全新精炼提示词从干净基线落盘，不依赖主工作区未提交半成品。
- **AST 零内嵌文案门禁（关闭 C10）**：`src/**/*.ts` 严禁内嵌任何模型可见中文/长英文提示词（`test/no-embedded-prompts.test.ts`）；薄 Router 提示词放 `agents/group-router/system.md`，模板与回执文案全部放 `prompt/messages/*.jsonc`；Task 4 删旧文件时同步清理 `test/helpers/literal-guard.allow.json` 失效条目防 stale 报错。
- **LOC 棘轮与真实校验（关闭 C3）**：`spec/architecture.json` 中 0 余量文件严禁膨胀：
  - `src/fish-config.ts`（1612/1612）：仅原地改 `DEFAULT_COMPACT_MAX_TOKENS = 25_000`（0 行增减，不碰 1612 棘轮），同步 `fish.config.example` 为 `25000`；
  - `src/model/config.ts`（937/937）：抽离辅助逻辑到 `src/model/role-helpers.ts` 并用 `router` 替代旧 `speaker` 角色，保证 ≤ 937；
  - `src/prompt/index.ts`（682/682）：随着移除 `scenes/` 与人格多文件目录、`groupBrain`/`groupSpeaker`，在 Task 4 净减 ~200+ 行（远低于 682）；
  - `src/app/state.ts`（787/787）：删旧 `speakerCandidatesOf` 接线，辅助函数放新模块，保证 ≤ 787；
  - `src/tools/video/tool.ts`（669/669）：**零修改**（Speaker 继续复用它，Worker 版独立放 `src/worker/stream-video-tools.ts`）；
  - `src/app/rounds.ts`（1775/1782）：主逻辑放 `src/app/group-direct-round.ts`，`rounds.ts` 净减行数；
  - **每个 Task 均跑真实 `npm run verify:fast`**（验证 `02-arch-contracts` LOC 槽），绝不拿 fixture 测试替代真实 LOC 校验。
- **上下文预算与一次性执行硬边界**：
  - **群聊 Speaker 按热配置走 `25k` 换页（不写死代码硬上限）**：群聊退出旧 Brain 的 `read_stream` 条数换页（`directGroupReset`），恢复统一按 `fish.config.json` 的 `compact.maxTokens` / `compact.byModel` 走 `src/compact.ts` 换页，默认常量与模板设为 `25000`；
  - **Router 与 Worker 均为严格一次性执行**：Router 每次独立单轮调用零会话落盘；Worker 每次任务（含 Router 直派、`/do`、`read_link`）独立一次性执行完毕即销毁，绝不累积多轮对话历史。
- **Protected Zone 规范（关闭 S4）**：修改 `test/tools.test.ts`（删 `submit_situation_brief` + 新建 `read_link`，主鱼 active 10 + 内部 24 = 34 包）与 `AGENTS.md`（≤ 12 KB）时遵守 `.agents/skills/evolve-referee/SKILL.md`，校验期显式传 `YUGANG_ALLOW_PROTECTED_EDIT=1` 并在 commit body 注明审批理由。
- **安全与隔离不变量**：群聊 Speaker 严格 7 工具（无 `dispatch`/`say_media`/`config`/重工具）；`read_link` 绝不在主鱼进程直连外网，必须异步委派隔离 Worker 并共用 `WorkerHostDeps.inFlightLocks` 单飞锁，返回值严格限纯文本描述（经外部文本清洗）；私聊工具面与记忆四层隔离零回归；单写进程操作 `var/fish.db`；出站 URL 严守 `seen-links` 白名单，普通模型正文永不兜底直发。

## Review Focus

1. **纯发图无配文拍进入薄 Router**：群友仅发 `[图片]`/动图且无明确文字干活意图时，Router 零模型调用直接短路放行 `speaker`，由 Speaker 亲眼看 inline 压缩图决定发言、`react` 或 `[潜水]`（由 Task 3 单测锁定）。
2. **Router `ignore` 跨拍后的有界未读补齐（关闭 C5）**：Router 拦截连续多拍纯文字闲聊后下一拍放行进 Speaker 时，被拦消息暂存在每群独立的**有界缓冲队列（上限 `engage.freeBatchMax`）**中；放行拍（含 `@` 必答拍）将缓冲与本拍合并后清空缓冲；`ignore` 拍零写入持久化 `Conversation`（由 Task 4 单测锁定）。
3. **Router 异常 / 超时 / 撞单飞锁 fail-open（关闭 C8）**：Router 模型报错、超时、返回非法 JSON、`worker` 缺非空 `task`、或 `route === "worker"` 撞 `inFlightLocks` 单飞锁时，均不得抛错或向群发 `busy` 刷屏回执，一律记录告警并 fail-open 放行 `speaker`（由 Task 3 & Task 4 单测锁定）。
4. **会话级 `temperature` 精准隔离与 `!thinkingEnabled` 守卫（关闭 C2）**：`models.json` 的 `main.temperature` / `byGroup.<g>.main.temperature` 仅作用于对应会话的 Speaker 主请求（`shared()` cacheKey 与 `sameRef` 均含 `temperature`），绝不污染 `worker`/`compact`/`describe`/`browser`/`router`；且当目标请求开启 thinking/reasoning 时一律跳过 `temperature` 注入以防 `openai-responses` / `openai-completions` / `google-generative-ai` 400 报错（由 Task 1 单测锁定）。
5. **全新精炼 Prompt 零冗余 + 彻底隔离 7 工具 Speaker（含 `read_link`）+ 25k 配置换页（关闭 C6/C9）**：群聊 system prompt 不含任何 scene 层与多文件人格拼接、不重复工具描述；群聊 Speaker 仅暴露 7 工具；`read_link` 仅接受单个合法 `http(s)` `url` 参数、异步走 Worker 并仅回注纯文本描述；自由拍无 `dispatch`/`read_stream` 矛盾；定时/自由拍 `[潜水]` 安静结束、`@` 必答拍零出口补跑 1 次；群聊按 `compact.maxTokens`（默认 `25000`）换页（由 Task 2 & Task 4 单测锁定）。

---

## 文件变更总览

| Task | 新增 / 修改 / 删除 | 职责 |
| --- | --- | --- |
| Task 1 | Create: `src/model/role-helpers.ts`；Modify: `src/model/config-schema.ts`, `src/model/config.ts`, `src/model/models.ts`, `config/models.example.json`, `test/model-config-schema.test.ts`, `test/models.test.ts` | 干净基线落盘 `router` 模型角色与会话级安全 `temperature`（`shared()` cacheKey 含 `temperature` + `!thinkingEnabled` 守卫），抽离 `role-helpers.ts` 守住 `model/config.ts` ≤ 937 LOC 棘轮 |
| Task 2 | Create: `src/worker/stream-video-tools.ts`, `src/worker/media-delivery.ts`, `src/worker/read-link-kernel.ts`, `test/worker-stream-video.test.ts`, `test/read-link-tool.test.ts`；Modify: `src/app/worker-wiring-tools.ts`, `src/app/worker-wiring-runtime.ts`, `src/app/worker-wiring.ts`, `src/worker/types.ts`, `src/worker/policy.ts`, `agents/worker/system.md`, `agents/worker/tools.json`, `prompt/guides/*`, `test/worker-wiring.test.ts` | 实现无 `LiveDoc`/`subId` 依赖的 Worker `read_stream` / `grep_stream` 与 Worker `video`（零修改 `src/tools/video/tool.ts`）；实现 Speaker 异步看链接内核 `read-link-kernel.ts`（入参仅 `{ url }`，复用 Worker 单飞锁并仅回注纯文本描述）；接入 Worker 媒体（图表/截图）宿主直发通道替代群聊 `say_media` |
| Task 3 | Create: `src/app/group-social-tracker.ts`, `src/app/group-router.ts`, `agents/group-router/system.md`, `test/group-router.test.ts`；Modify: `prompt/messages/round-input.jsonc` | 抽离独立 `group-social-tracker`；实现严格一次性无状态常驻薄 Router（0 工具、不看图、吃近窗 6–8 条纯文本 + 本拍 + 场感 + 在途任务；纯发图拍短路直放 `speaker`；异常 fail-open） |
| Task 4 | Create: `src/app/group-direct-round.ts`, `src/tools/read_link/{TOOL.md,schema.json,tool.ts,messages.json}`, `prompt/personas/{默认,爱莉希雅,gemini,grok,鲸鱼娘,凯尔希,claude,qwen,长征机,昔涟}.md`, `test/group-direct-round.test.ts`；Modify: `prompt/runtime.md`, `src/tools/{say_words,say_meme,say_voice,react,look,video}/TOOL.md`（对齐无冗余边界）, `src/prompt/index.ts`, `src/fish/extension.ts`, `src/fish/tool-surface.ts`, `src/fish/prompt-inspect/*`, `src/tools/catalog.ts`, `src/tools/loader.ts`, `src/tools/subagent-messages.ts`, `src/zero-egress-nudge.ts`, `src/compact.ts`, `src/fish/compactor.ts`, `src/fish-config.ts`（仅原地改 `DEFAULT_COMPACT_MAX_TOKENS = 25_000`）, `fish.config.example`, `src/app/rounds.ts`, `src/app/runtime.ts`, `src/app/state.ts`, `src/app/replay-tool-policy.ts`, `prompt/messages/round-input.jsonc`, `scripts/itbed/chatlog-replay.ts`, `scripts/itbed/faux/model.ts`, `scripts/real-model-smoke.ts`, `test/tools.test.ts`, `AGENTS.md`, 及全部关联单测与 `literal-guard.allow.json`；Delete: `prompt/scenes/`, `prompt/personas/*/`（旧多文件目录）, `src/fish/scene-text.ts`, `src/prompt/engage-profile.ts`, `src/tools/submit_situation_brief/`, `src/model/speaker-chain.ts`, `src/app/group-brain-bridge.ts`, `src/app/group-speaker.ts`, `src/app/speaker-multimodal.ts`, `src/app/speaker-length-pacing.ts`, `src/app/context-templates.ts`, `agents/group-brain/`, `agents/group-speaker/` 及旧测试 | 一次性原子落地：① 全新精炼 `prompt/runtime.md` + 10 份单文件无 scene 人格书 + 工具 `TOOL.md` 去重归位；② 群聊切为无开关单轨「Router → 7 工具隔离多模态 Speaker / 全能 Worker」；③ 退出旧 `read_stream` 条数换页、默认配置 `25000` 换页；④ 彻底清场旧简报层与旧 scene/engage 层 |

---

### Task 1: 模型层扩展——新增 `router` 角色与会话级安全 `temperature`

**Depends on:** `none`（在干净 `HEAD` 创建的独立 `git worktree` 上执行）

**Files:**
- Create: `src/model/role-helpers.ts`
- Modify: `src/model/config-schema.ts`, `src/model/config.ts`, `src/model/models.ts`, `config/models.example.json`
- Test: `test/model-config-schema.test.ts`, `test/models.test.ts`

**Interfaces:**
- Consumes: `FishModelConfig`, `ResolvedGroupModels`
- Produces:
  - `RoleRef.temperature?: number`（校验有限数 `0 <= t <= 2`）；`FishModelConfig.temperature?: number`；`shared()` cacheKey 与 `sameRef` 均包含 `temperature`（关闭 C2）
  - 新增可选角色 `router`（`models.router`、`models.byGroup.<g>.router`、`models.fallbacks.router`，缺省回退 `main`）
  - `resolveRouterModelChain(resolved: ResolvedGroupModels): readonly FishModelConfig[]`（位于 `src/model/role-helpers.ts`）
  - `shouldInjectTemperature(model: { reasoning?: boolean }, opts?: { temperature?: number; reasoning?: unknown }): boolean` 与会话级温度包装辅助（位于 `src/model/models.ts`）：仅在显式调用作用域、未传 `opts.temperature` 且 `!thinkingEnabled` 时注入，绝不经共享 `providerId` 闭包污染 `worker`/`compact`/`describe`/`browser`/`router`（关闭 C2）

- [ ] **Step 1: 编写失败单测（覆盖 Review Focus #4）**

1. 在 `test/model-config-schema.test.ts` 新增：
   - `models.main.temperature` / `byGroup.<g>.main.temperature` 合法值（`0`、`0.85`、`2`）通过，`-0.1`/`2.1`/`NaN` 拒载；
   - `models.byGroup["174408629"].main` 与全局 `models.main` 同 `provider/model` 但 `temperature` 不同时，解析产出两个独立 `FishModelConfig`（验证 `shared()` cacheKey 含 `temperature`）；
   - `models.router` 与 `byGroup.<g>.router` 支持配置，未配置时回退 `main`。
2. 在 `test/models.test.ts` 新增：
   - 会话级温度注入在未开启 `reasoning` 时透传 `temperature`；开启 `reasoning`（如 `"high"` / `"low"`）时**跳过注入 `temperature`**（防 `openai-responses` / `openai-completions` / `google-generative-ai` 400）；
   - 同一个 `providerId` 注册给全局 `main`（带 `temperature: 0.85`）后，Worker / `compact` / 另一群（未配温度）调用同一 provider 时**绝不被注入 `0.85`**。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/model-config-schema.test.ts test/models.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `router` 模型角色与会话级安全温度透传**

1. 新建 `src/model/role-helpers.ts` 承载 `resolveRouterModelChain` 及从 `src/model/config.ts` 抽离的辅助函数（确保 `src/model/config.ts` 严格 ≤ 937 LOC）。
2. 更新 `src/model/config-schema.ts`、`src/model/config.ts`、`config/models.example.json`：支持 `temperature?: number`（纳入 `shared()` cacheKey 与 `sameRef`）与可选 `router` 角色（缺省回退 `main`）。
3. 更新 `src/model/models.ts`：实现 `shouldInjectTemperature`（对全部 4 种协议强制 `!thinkingEnabled` 守卫）与作用域隔离的温度包装 helper（不挂在全局 `providerId` 闭包上污染其他角色）。

- [ ] **Step 4: 真实门禁验证**

Run: `npm run typecheck && node --test test/model-config-schema.test.ts test/models.test.ts test/no-embedded-prompts.test.ts && npm run verify:fast`
Expected: PASS（`model/config.ts` ≤ 937、`02-arch-contracts` LOC 槽全绿、`typecheck` 全绿）

- [ ] **Step 5: Commit**

```bash
git add src/model/ config/models.example.json test/model-config-schema.test.ts test/models.test.ts
git commit -m "feat(model): 新增router模型角色与会话级安全temperature透传"
```

---

### Task 2: Worker 收编无状态 `read_stream`/`grep_stream`/`video` 内核、媒体直发交付与 `read_link` 内核

**Depends on:** `Task 1`（与 Task 3 无文件重叠，**可与 Task 3 并行**）

**Files:**
- Create: `src/worker/stream-video-tools.ts`, `src/worker/media-delivery.ts`, `src/worker/read-link-kernel.ts`
- Modify: `src/worker/types.ts`, `src/worker/policy.ts`, `src/app/worker-wiring-tools.ts`, `src/app/worker-wiring-runtime.ts`, `src/app/worker-wiring.ts`
- Modify: `agents/worker/system.md`, `agents/worker/tools.json`, `prompt/guides/`
- Test: `test/worker-stream-video.test.ts`（新建）, `test/read-link-tool.test.ts`（新建）, `test/worker-wiring.test.ts`

**Interfaces:**
- Consumes:
  - `src/records/chatlog-query.ts`（真实路径，关闭 C7）、`src/tools/manifest.ts`（`manifestByName` 复用 `read_stream` / `grep_stream` / `video` 的 `ToolManifest`，单源零手写）
  - 既有 `deps.toolPackage`（`bili`、`asrClient`、`mediaRoot`）、`SubagentToolResult.verifiedUrls`（`src/app/worker-wiring-runtime.ts:165-173`）、`WorkerHostDeps`（`inFlightLocks` 单飞锁与 `executeWorkerTurn`）
- Produces:
  - `createWorkerStreamTools(opts: { chatKey: string; chatlogRoot: string; maxQueriesPerRun?: number; manifests: ReadonlyMap<string, ToolManifest> }): SubagentTool[]`（无 `LiveDoc`/`subId` 依赖的 `read_stream` + `grep_stream`，强制锁死 `chatKey` 防跨群、内置每轮查询上限）
  - `createWorkerVideoTool(opts: { chatKey: string; mediaRoot: string; toolPackage: ToolPackageDeps; manifest: ToolManifest }): SubagentTool`（复用现有 B 站抓取/抽帧/ASR 共享模块，**零修改** 0 余量的 `src/tools/video/tool.ts`，已核实 URL 写入 `SubagentToolResult.verifiedUrls`）
  - `deliverWorkerProducedMedia(opts: { chatKey: string; conversationId: string; sandboxRoot: string; mediaPaths: readonly string[]; enqueue: ... })`（沙盒内 Worker 产出的图表/QQ 截图经路径穿越检查 + `inMemeInbox` 检查 + `validateOutbound` 后由宿主直接入队发群，彻底替代群聊 `say_media`）
  - `executeReadLinkAsync(deps, args: { url: string; chatKey: string; conversationId: string; ... })`（`src/worker/read-link-kernel.ts`：严格校验 URL 为合法 `http:`/`https:`；申请共享 `inFlightLocks` 单飞锁、异步启动一次性 Worker 只读抓取正文并总结客观纯文本描述，同步返回简短受理结果，完成后**仅将清洗后的纯文本描述**经 `job_done` 回注 Speaker，不直发任何媒体；撞锁时返忙不抛错）
  - `WorkerCapabilityPolicy` 新增 `streamRead?: boolean`（仅群聊）与 `videoWatch?: boolean`

- [ ] **Step 1: 编写失败单测（关闭 C7，验证隔离、预算、媒体直发与 `read_link` 异步契约）**

新建 `test/worker-stream-video.test.ts` 与 `test/read-link-tool.test.ts` 并补充 `test/worker-wiring.test.ts`，覆盖：
1. 群聊 Worker 具备 `chatlogRoot` + `toolPackage` 时挂载 `read_stream`、`grep_stream`、`video`，schema 与 `ToolManifest` 一致，且绝不挂载 `say_words`/`say_meme`/`say_voice`/`say_media`/`react`/`config`；
2. `read_stream` / `grep_stream` 仅读取当前 `chatKey` 对应 `chatlog` 文件（同目录其他群严格不可见），超出每轮查询预算返回限流回执；
3. Worker `video` 不依赖 `LiveDoc`/`subId`，成功解析视频并把 URL 填入 `verifiedUrls`；
4. `deliverWorkerProducedMedia` 放行当前 `<chatDir>/` 沙盒内的图表/截图出站，拒绝跨群路径与 `meme-inbox/` 路径；
5. `read-link-kernel`：仅接受合法 `http(s)` 单个 `url`（拒绝 `file:`/`javascript:`/内网/空串）；调用后异步触发一次性 Worker 并同步返回受理状态、共享 `inFlightLocks` 单飞锁（撞锁返忙不抛错）、后台完成仅以清洗后的纯文本描述回注（不直发任何媒体、不泄漏密钥）；
6. 私聊 Worker 不暴露群聊 `read_stream`/`grep_stream`。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/worker-stream-video.test.ts test/read-link-tool.test.ts test/worker-wiring.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 Worker 流查询/视频内核、媒体直发与 `read_link` 内核**

1. 新建 `src/worker/stream-video-tools.ts`（≤ 400 LOC）：基于 `src/records/chatlog-query.ts` 实现 `createWorkerStreamTools`；实现 `createWorkerVideoTool`（零修改 `src/tools/video/tool.ts`，视频 URL 通过 `verifiedUrls` 返回）。
2. 新建 `src/worker/media-delivery.ts`（≤ 200 LOC）：Worker 产出需要直发的沙盒图表/截图时经安全校验直接 `enqueue` 发群，并在回注给 Speaker 的结果摘要中注明已发图。
3. 新建 `src/worker/read-link-kernel.ts`（≤ 180 LOC）：校验 URL 协议为 `http:`/`https:`，复用共享 `WorkerHostDeps`（与 Router 直派、`/do` 同锁）异步启动一次性 Worker（只读抓该链接并总结客观纯文本内容描述，禁止媒体交付），同步返回受理状态，完成后经 `job_done` 仅回注清洗后的纯文本摘要给 Speaker（四件套 `src/tools/read_link/` 在 Task 4 原子接入 `loader.ts`/`catalog.ts`/`test/tools.test.ts`）。
4. 更新 `src/worker/types.ts`、`src/worker/policy.ts`、`src/app/worker-wiring-tools.ts`、`src/app/worker-wiring-runtime.ts`、`src/app/worker-wiring.ts` 接入上述工具与媒体直发（控制 `worker-wiring-tools.ts` ≤ 500 LOC）。
5. 更新 `agents/worker/system.md` 与对应 `prompt/guides/*.md` 简明说明 `read_stream` / `grep_stream` / `video` 与沙盒产出媒体交付规范。

- [ ] **Step 4: 真实门禁验证**

Run: `npm run prompts && npm run typecheck && node --test test/worker-stream-video.test.ts test/read-link-tool.test.ts test/worker-wiring.test.ts && npm run verify:fast`
Expected: PASS（`src/tools/video/tool.ts` 0 改动、`02-arch-contracts` LOC 全绿）

- [ ] **Step 5: Commit**

```bash
git add src/worker/ src/app/worker-wiring*.ts agents/worker/ prompt/guides/ test/worker-stream-video.test.ts test/read-link-tool.test.ts test/worker-wiring.test.ts
git commit -m "feat(worker): 收编无状态流查询与视频内核并实现媒体直发与read_link内核"
```

---

### Task 3: 抽离独立 Social Tracker 与实现严格一次性薄 Router（0 工具）

**Depends on:** `Task 1`（与 Task 2 无文件重叠，**可与 Task 2 并行**）

**Files:**
- Create: `src/app/group-social-tracker.ts`, `src/app/group-router.ts`, `agents/group-router/system.md`
- Modify: `prompt/messages/round-input.jsonc`（新增薄 Router 输入模板 key）
- Test: `test/group-router.test.ts`（新建）, `test/prompts.test.ts`

**Interfaces:**
- Consumes: `resolveRouterModelChain`（Task 1）、`SocialSnapshot` / `neutralizeControlTags`（`packages/context`）、`runWithModelFallback`（`src/model/fallback.ts`）
- Produces:
  - `createGroupSocialTracker()`（`src/app/group-social-tracker.ts`）：独立宿主级 per-chat 社交场跟踪器（`recordPeerMessage` / `recordBotSpeak` / `recordSilentBeat` / `snapshot` / `reset`），解耦于 `group-brain-bridge.ts`（关闭 C5 悬空）
  - `loadGroupRouterPrompt(agentsRoot?: string): string`（Task 4 瘦身 `src/prompt/index.ts` 时并入 `prompts.groupRouter`）
  - `runGroupRouter(input: RunGroupRouterInput): Promise<GroupRouterDecision>`（严格一次性无状态 1-turn，零会话落盘）：
    - 输入：`beatMessages`（本拍纯文本 + 媒体占位 `[图片]`/`[视频]`）、`recentContext`（最近 6–8 条纯文本近窗）、`snapshot: SocialSnapshot`、`inflightSummary?: string`、`mustAnswer: boolean`
    - 输出：`{ route: "ignore" | "speaker"; reason: string; usage?: SubagentUsageEntry }` 或 `{ route: "worker"; task: string; reason: string; usage?: SubagentUsageEntry }`
    - 确定性前置规则：本拍全是纯发图/动图无配文（`isPureImageBeat === true` 且 `!mustAnswer`）零模型调用直接返回 `{ route: "speaker", reason: "image_bypass" }`；`mustAnswer === true` 时模型误吐 `ignore` 强制纠偏为 `speaker`；任何模型异常/超时（15s）/非法 JSON/`worker` 缺非空 `task` 一律 **fail-open** 返回 `{ route: "speaker", reason: "router_fallback" }`。

- [ ] **Step 1: 编写失败单测（覆盖 Review Focus #1、#3）**

新建 `test/group-router.test.ts`，覆盖：
1. 合法 JSON 准确解析为 `ignore`、`speaker`、`worker`（附非空 `task`）；
2. **Review Focus #1**：纯发图无配文拍（单张或多张 `[图片]`/GIF，无文字）零模型调用直接短路返回 `speaker`；带文字干活意图+图片（如「这图出自哪部番 [图片]」）走 Router 模型并可路由为 `worker`；
3. `@` 必答拍（`mustAnswer: true`）模型即便返回 `ignore` 也会强制纠偏为 `speaker`；
4. **Review Focus #3**：模型抛错、超时、吐非 JSON、或吐 `{"route":"worker","task":""}` 时，一律 fail-open 返回 `speaker`；
5. 发给模型的请求绝不携带 `tools` 与 `image` 内容块，`maxTokens <= 160`，输入文本经 `neutralizeControlTags` 防伪中和，零持久化会话写入；
6. `group-social-tracker.ts` 按 `chatKey` 严格隔离。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/group-router.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 Social Tracker 与薄 Router**

1. 新建 `src/app/group-social-tracker.ts`（≤ 120 LOC），复用 `src/social-state.ts` 实现 per-chat 社交场跟踪器。
2. 以**指导式风格**新建 `agents/group-router/system.md`（客观规则条目、禁用散文与通俗行文：严格定义 `ignore` / `speaker` / `worker` 三分支、禁止写简报、带明确查/画/搜/考古/截图/提醒意图哪怕附了图也走 `worker` 并在 `task` 中保留图片 ref、仅输出单行 JSON）；在 `prompt/messages/round-input.jsonc` 新增 `router_context_header`、`router_beat_header`、`router_social_line`、`router_inflight_line` 模板 key（保持 `src/app/group-router.ts` 零硬编码中文）。
3. 实现 `src/app/group-router.ts`（≤ 260 LOC）：纯发图拍前置短路、请求组装（近窗 6–8 条纯文本 + 本拍文本 + 社交场 + 在途任务）、走 `resolveRouterModelChain` + `runWithModelFallback`（0 工具、不传图、`maxTokens: 160`、15s 超时；遵循 `shouldInjectTemperature` 守卫）、严格 JSON 解析与 fail-open 降级。

- [ ] **Step 4: 真实门禁验证**

Run: `npm run prompts && npm run typecheck && node --test test/group-router.test.ts test/no-embedded-prompts.test.ts && npm run verify:fast`
Expected: PASS（`02-arch-contracts` LOC 全绿）

- [ ] **Step 5: Commit**

```bash
git add src/app/group-social-tracker.ts src/app/group-router.ts agents/group-router/system.md prompt/messages/round-input.jsonc test/group-router.test.ts test/prompts.test.ts
git commit -m "feat(router): 抽离群聊社交跟踪器并实现一次性常驻薄Router"
```

---

### Task 4: 原子重写 Speaker 极简 Prompt、单文件无 scene 人格书并切换单轨「Router → 7 工具 Speaker / Worker」

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Create:
  - `src/app/group-direct-round.ts`, `test/group-direct-round.test.ts`
  - `src/tools/read_link/{TOOL.md,schema.json,tool.ts,messages.json}`
  - 10 份全新精炼单文件群聊人格书：`prompt/personas/{默认,爱莉希雅,gemini,grok,鲸鱼娘,凯尔希,claude,qwen,长征机,昔涟}.md`
- Modify:
  - **全新精炼基础 Prompt 与工具描述归位**：`prompt/runtime.md`（从零精炼重写，不参考旧文、零工具冗余）、`src/tools/{say_words,say_meme,say_voice,react,look,video}/TOOL.md`（确保各工具用法与不复述画面/禁 Markdown 等契约完整归位在各自 `TOOL.md`）、`prompt/messages/round-input.jsonc`、`prompt/README.md`
  - **加载器 / Section / 工具面**：`src/prompt/index.ts`（大幅瘦身：直接读取单文件 `prompt/personas/<名>.md`、移除 `scenes` / `engage` / `groupBrain` / `groupSpeaker`、合入 `groupRouter`）、`src/fish/extension.ts`、`src/fish/tool-surface.ts`、`src/fish/prompt-inspect/*`、`src/tools/catalog.ts`、`src/tools/loader.ts`、`src/tools/subagent-messages.ts`
  - **主链路 / 零出口 / 25k 配置换页**：`src/app/rounds.ts`、`src/app/runtime.ts`、`src/app/state.ts`、`src/zero-egress-nudge.ts`、`src/compact.ts`、`src/fish/compactor.ts`、`src/fish-config.ts`（仅原地改 `DEFAULT_COMPACT_MAX_TOKENS = 25_000`，0 行增减）、`fish.config.example`（`maxTokens: 25000`）
  - **回放与冒烟脚本**：`src/app/replay-tool-policy.ts`、`scripts/itbed/chatlog-replay.ts`、`scripts/itbed/faux/model.ts`、`scripts/real-model-smoke.ts`
  - **门禁与单测（含 Protected Zone）**：`test/tools.test.ts`（`YUGANG_ALLOW_PROTECTED_EDIT=1`，10 active + 24 internal = 34 包）、`AGENTS.md`（`YUGANG_ALLOW_PROTECTED_EDIT=1`，≤ 12 KB）、`test/static-tool-surface.test.ts`、`test/scene.test.ts`（改测极简段序与单文件加载）、`test/prompts.test.ts`、`test/prompt-inspect.test.ts`、`test/zero-egress-nudge.test.ts`、`test/compact.test.ts`、`test/fish-config.test.ts`、`test/round-guard.test.ts`、`test/model-fallback-rounds.test.ts`、`test/multiplatform-concurrent.test.ts`、`test/replay-tool-policy.test.ts`、`test/replay-chatlog-e2e.test.ts`、`test/helpers/literal-guard.allow.json`
- Delete:
  - `prompt/scenes/`（整目录）、`prompt/personas/*/`（旧 10 个人格多文件子目录，全部替换为同名单文件 `.md`）、`src/fish/scene-text.ts`、`src/prompt/engage-profile.ts`
  - `src/tools/submit_situation_brief/`（整目录）
  - `src/model/speaker-chain.ts`
  - `src/app/group-brain-bridge.ts`、`src/app/group-speaker.ts`、`src/app/speaker-multimodal.ts`、`src/app/speaker-length-pacing.ts`、`src/app/context-templates.ts`
  - `agents/group-brain/`、`agents/group-speaker/`
  - 废弃旧单测：`test/submit-situation-brief.test.ts`、`test/group-brain-integration.test.ts`、`test/group-speaker.test.ts`、`test/context-templates.test.ts`、`test/stream-tools.test.ts`、`test/engage-profile.test.ts`（若有）
  - `packages/context/` 中不再被任何生产代码消费的 `SituationBrief` / `parseSpeakerOutput` / `renderSpeakerUserPrompt` 死代码与对应旧单测（保留仍被复用的 `SocialSnapshot` / `neutralizeControlTags` / `event-stream`）

**Interfaces:**
- Consumes:
  - `runGroupRouter`（Task 3）、`createGroupSocialTracker`（Task 3）、`executeReadLinkAsync`（Task 2）
  - `formatInboundMessages`（`src/channel/model-input.ts`）、`buildRoundInput`/`finalizeRoundText`（`src/qq/round-input.ts`）、`attachRoundImages`（`src/qq/round-images.ts`）
  - `WorkerHostDeps`（`inFlightLocks` 单飞锁、`executeWorkerTurn`、`deliverWorkerProducedMedia`）
- Produces:
  - `GROUP_ALLOWED_TOOL_NAMES = new Set(["say_words", "say_meme", "say_voice", "react", "look", "video", "read_link"])`（**严格 7 个纯社交与感官工具**；`GROUP_ONLY_TOOL_NAMES` 收录 `"read_link"` 保持私聊 9/8 工具零回归）
  - `makeFishExtension` 极简段序：群聊 `runtime → people → conduct → persona → group_profile → watched → memory`；主人私聊 `runtime → people → ops → persona → watched`；好友私聊 `runtime → people → persona → watched`（彻底无 `scene` / `group_brain` 层）
  - `createGroupDirectCoordinator(deps)`（`src/app/group-direct-round.ts`，≤ 480 LOC）：
    - 统一单轨 Router 调度（无开关分支）；
    - `pendingIgnored: ChannelMessage[]` 有界待送缓冲（上限 `engage.freeBatchMax`，关闭 C5）；
    - Router → Worker 直派复用 `inFlightLocks`（撞锁 fail-open 回落 `speaker`、不发 `busy` 刷屏，完成后媒体由 `deliverWorkerProducedMedia` 直发、文字经 `job_done` 回注，关闭 C8）；
    - 自由拍按比例直走 `speaker`（纯闲聊无 `dispatch`/`read_stream` 矛盾模板，关闭 C9）或直走 `worker`（搜热点/逛 B 站/考古 → 回注 Speaker 播报）；
    - `[潜水]` 判定与群聊 `@` 必答零出口补跑 1 次（关闭 C6）；会话级安全 `temperature` 透传。

- [ ] **Step 1: 编写失败集成单测（覆盖 Review Focus #2、#3、#4、#5 与极简 Prompt 契约）**

新建 `test/group-direct-round.test.ts` 并更新 `test/scene.test.ts` / `test/compact.test.ts`，覆盖 9 项断言：
1. 定时拍带图进入统一 Router 单轨：纯发图拍零 Router 模型调用直接把原话 + inline 压缩图 block 送入群聊持久化 `Conversation`；
2. **Review Focus #2（关闭 C5）**：拍 1、拍 2 被 Router 判 `ignore`（持久化 `Conversation` 0 次提交），拍 3 判 `speaker` 时拍 1+2+3 合并送入 Speaker 且总量受 `freeBatchMax` 封顶；`@` 必答拍前有 `ignore` 积压时同样带出缓冲并清空；
3. **Review Focus #3（关闭 C8）**：Router 判 `worker` 时成功拿锁启动一次性 Worker、不额外跑 Speaker，任务完成经 `job_done` 回注 Speaker；单飞锁已被占用时撞锁 fail-open 回落 `speaker` 且零 `busy` 刷屏；
4. **Review Focus #5（关闭 C6）**：定时/自由拍 Speaker 输出 `[潜水]`（零工具调用）安静结束、不触发 `zero_egress_nudge`；`@` 必答拍零工具调用触发恰好 1 次 `zero_egress_nudge` 补跑；
5. **Review Focus #5（关闭 C9）**：自由拍走 `speaker` 时输入绝不含 `dispatch`/`read_stream`/`submit_situation_brief` 字样；
6. **Review Focus #4**：`GROUP_ALLOWED_TOOL_NAMES` 精确等于 7 工具（`look`/`react`/`read_link`/`say_meme`/`say_voice`/`say_words`/`video`），无 `dispatch`/`say_media`/`config`/`read_stream`/`grep_stream`/`submit_situation_brief`；主人私聊（9 工具）与好友私聊（8 工具）零回归；
7. **极简 Prompt 守卫**：`prompt/personas/<名>.md` 全部 10 个人格以单文件加载成功、`prompt/scenes/` 不存在、`makeFishExtension` 群聊段序为 `runtime → people → conduct → persona → group_profile → watched → memory`（零 `scene` / `group_brain` 段），且 `prompt/runtime.md` 精炼不含任何工具参数细则；
8. **`read_link` 端到端注册与 schema 校验**：`src/tools/read_link/schema.json` 严格仅接收 `{ url: string }`（`additionalProperties: false`），在群聊会话中可见、私聊会话中不可见；
9. **25k 配置换页**：`DEFAULT_COMPACT_MAX_TOKENS === 25_000`、`fish.config.example` 为 `25000`，群聊不再走旧 `read_stream` 条数 `directGroupReset`，统一按热配置 `compact.maxTokens` 走 `src/compact.ts` 换页。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/group-direct-round.test.ts test/scene.test.ts`
Expected: FAIL

- [ ] **Step 3: 原子完成极简 Prompt 重写、单文件人格书、7 工具面与主链路切换**

1. **全新重写 Speaker 基础 Prompt 与 10 份单文件无 scene 人格书（严禁照搬旧文、严守文风铁律）**：
   - 以**指导式风格**从零重写 `prompt/runtime.md`（~300–400 字，客观规则条目，禁用散文/通俗行文，严格遵守上方「指令归属与写作风格规范」，不写任何具体工具细则与字数/标点戒断）；同步校对 `prompt/conduct/group-{standard,uncensored}.md` 保持精炼指导式；
   - 核对并微调 `src/tools/{say_words,say_meme,say_voice,react,look,video}/TOOL.md`，确保各工具专属规则（拆条/引用/禁 Markdown、不复述图/视频画面、语音纯台词）完整且仅存在于对应 `TOOL.md`；
   - 新建 `src/tools/read_link/{TOOL.md,schema.json,tool.ts,messages.json}`（薄壳调用 Task 2 的 `executeReadLinkAsync`，入参仅 `{ url: string }`，返回仅纯文本回注）；
   - 删除 `prompt/scenes/`、`src/fish/scene-text.ts`、`src/prompt/engage-profile.ts` 与旧 `prompt/personas/*/` 目录；以**报告式风格**新建 10 份单文件群聊人格档案 `prompt/personas/<名>.md`（保留 `opener` frontmatter，分节客观条列 `基本设定`/`性格特征`/`表达与语气特征`/`互动与攻防策略`/`关系图谱`/`行为边界`，禁止散文与通俗行文、零字数/标点戒断禁令）；
   - 瘦身 `src/prompt/index.ts`（单文件读取 `prompt/personas/*.md`，删 `scenes`/`engage`/`groupBrain`/`groupSpeaker`，合入 `groupRouter`，大幅降 LOC）与 `src/fish/extension.ts`、`src/fish/prompt-inspect/*`、`src/fish/tool-surface.ts`。
2. **工具面与 25k 配置换页收口**：
   - `src/tools/catalog.ts`：`GROUP_ALLOWED_TOOL_NAMES` 切为 7 工具（含 `read_link`），`GROUP_ONLY_TOOL_NAMES` 收录 `read_link` 保持私聊 9/8 工具零回归；`src/tools/subagent-messages.ts` 将 `read_stream`/`grep_stream` 移入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`；`src/tools/loader.ts` 注册 `createReadLinkTool`、移除 `submit_situation_brief` 并整包删除 `src/tools/submit_situation_brief/`；
   - `src/compact.ts`、`src/fish/compactor.ts`、`src/fish-config.ts`、`fish.config.example`：群聊退出旧 `read_stream` 条数 `directGroupReset`，统一按热配置 `compact.maxTokens` 走 `src/compact.ts` 换页；原地改 `DEFAULT_COMPACT_MAX_TOKENS = 25_000`（0 行增减）与 `fish.config.example` 同步 `25000`；清理 `fish.speaker_reply` 特殊分支。
3. **主链路切换与退役清场**：
   - 实现 `src/app/group-direct-round.ts` 并接入 `src/app/rounds.ts`（净减行数 ≤ 1782）、`src/app/runtime.ts`、`src/app/state.ts`（≤ 787）；
   - 更新 `src/zero-egress-nudge.ts`（允许群聊 `@` 必答拍补跑 1 次）与 `prompt/messages/round-input.jsonc`（清理死 key、更新 `round_external_link_hint` 指引 `read_link`、重写无 `dispatch`/`read_stream` 矛盾的 `ctx_browse_active_*`）；
   - 删除所有退役文件（`speaker-chain.ts`、`group-brain-bridge.ts`、`group-speaker.ts`、`speaker-multimodal.ts`、`speaker-length-pacing.ts`、`context-templates.ts`、`agents/group-brain/`、`agents/group-speaker/`、`packages/context/` 死简报代码与废弃单测）；
   - 同步更新 `src/app/replay-tool-policy.ts`、`scripts/itbed/chatlog-replay.ts`、`scripts/itbed/faux/model.ts`、`scripts/real-model-smoke.ts`、`test/helpers/literal-guard.allow.json`（清 stale 项），及全部关联单测（`test/tools.test.ts` 10 active + 24 internal = 34 包、`test/static-tool-surface.test.ts`、`test/prompts.test.ts`、`test/scene.test.ts`、`test/prompt-inspect.test.ts`、`test/zero-egress-nudge.test.ts`、`test/compact.test.ts`、`test/fish-config.test.ts`、`test/round-guard.test.ts`、`test/model-fallback-rounds.test.ts`、`test/multiplatform-concurrent.test.ts`、`test/replay-tool-policy.test.ts`、`test/replay-chatlog-e2e.test.ts`）；
   - 更新 `AGENTS.md`（≤ 12 KB）与 `prompt/README.md` 同步极简架构。

- [ ] **Step 4: 全量门禁验收**

Run:
```bash
YUGANG_ALLOW_PROTECTED_EDIT=1 npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
npm test
YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:fast
```
Expected: `prompts`、`prompt:inspect`（全部路由 `P0=0 / P1=0` 且总 token 显著瘦身）、`typecheck`、`verify:fast`（`02-arch-contracts` LOC 棘轮与全部静态门禁）通过；`npm test` 全部新旧单测通过（若遇 HEAD 既有 `test/async-jobs.test.ts` 2 项须确认非本分支引入）。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor(group): 重写极简Speaker提示词并切换为单轨Router加7工具Speaker架构"
```
（body 中注明 `test/tools.test.ts` 与 `AGENTS.md` 属于 protected_zone 随架构收敛同步审批更新）
