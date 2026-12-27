# prompt/

模型能看到的文字分三处：人格与宿主/共享层文案在这个目录（纯 Markdown），独立子 Agent（云端画师
`draw`、本地画图 `local-draw`、表情包管理 `meme-ingest` 等）的提示词与工具 Schema JSON 在顶层 `agents/<name>/`（经 `AGENTS_ROOT`
加载），每个工具的说明、参数 Schema、使用指南与工具专属回执文案在 `src/tools/<name>/` 四件套
（`TOOL.md` + `schema.json` + `tool.ts` + 可选 `messages.json`；格式合同见仓库 `AGENTS.md` 第 2 条）。
改动任何一处都等于改动它的行为，所以让它可 diff、可审查。
画图 Agent 原先住在本目录的 `drawer*.md` / `draw-llm*.md` / `draw-direct-*.md` 与对应 `.json` 已迁至 `agents/`，
本目录（含子目录）不再出现任何 `.json`。
画图是两个单层 Agent：云端画师 `agents/draw/`（Clean 多轮，前置 `tags` / `look` / `search` 后自己写 `layout_prompt` + `prompt`
双轨 10 键参数，旧二级云端规划器已退役）与本地 `/draw` 的 `agents/local-draw/`（含零云端出境的
loopback `look`，只把围栏读到的图发给本机模型）；表情包管理 `agents/meme-ingest/` 是 Clean 多轮 bundle（`system.md` + `tools.json`，
入队前同步取最近 15 条旁听原话拼进任务帧），不再有 Context-Fork 的 `fork.md`。

| 文件 | 去哪 | 什么时候生效 |
|---|---|---|
| `runtime.md` | system prompt 的 `runtime` section：输入信任边界、出口协议、后台任务的通用协议（画图 / 调研 / 表情包入库 / 编程排错与沙盒动手活一律派 `dispatch_*`，主鱼不直连五件套；有人 `@` / 私聊 / 明确托付的被动轮派单后立刻 `say_words` 预告在办；自由活动或自主起意的主动轮不预告、静等结果送回；不点名群聊专属工具，私聊链路同样自洽），人格与场合都无关 | 每次请求 |
| `personas/默认/persona.md` | 默认人格「阿鱼」的纯人格设定，system prompt 的 `persona` section；不写场合规则 | 每次请求 |
| `scenes/group.md` | 群聊场合规则（所有人格共用）：篇幅与口吻、去套话、归因、指向性判断、@ 与身份、群附件、自由活动群、群聊专属后台派单（`dispatch_research`）、沙盒动手活派单（`dispatch_coding`：编程 / 精确计算 / 数据处理 / 作图，结果直发群、群友可 `/coding` 追问）与表情包管理派单（`dispatch_meme_ingest`：群友可收本轮图 / 动图或纯查库改标，主人另可删图 / 扫收件箱；`gifAutoCollect` 只决定动图要不要主动打 `[收图提示]`） | 群聊会话 |
| `scenes/private.md` | 私聊场合规则（所有人格共用）：篇幅、括号动作、情感互动、尺度 | 主人私聊会话 |
| `conduct/group-standard.md` | 群聊默认道德标准，system prompt 的 `conduct` section（未命中 `uncensoredModels` 时注入） | 群聊会话 |
| `conduct/group-uncensored.md` | 群聊开放尺度标准，system prompt 的 `conduct` section（命中 `uncensoredModels` 时注入，与标准版互斥） | 群聊会话 |
| `personas/默认/group.md` / `private.md` | 默认人格的场合补丁（可选），与人格书补丁同规 | 群聊 / 私聊会话 |
| `personas/<名>/lore.md` | 人格背景词条（可选，纯 Markdown），保留在各人格目录便于维护；加载时剥离 frontmatter 与遗留 `keys:` 行后直接紧跟 `persona.md` 并入 system prompt 的 `persona` section（不再按需召回） | 每次请求（群聊与私聊共享、吃前缀缓存） |
| `personas/<名>/engage.md` | 人格群聊开口分寸（可选，纯 Markdown，9 个人格各一份）：该人格的开口门槛、沉默偏好与熟领域接茬偏置。正文拼入群聊 `persona` section 的 `## 开口分寸`（私聊绝不拼入）；frontmatter 仅保留离线观测目标与本地 `style-hint` 招牌词白名单 `signature_tokens` | 群聊会话（观测目标供 `style:eval` / `style:replay` 离线评测） |
| `ops.md` | 运维书，管理工具 `config`（含 `restart` 动作）的使用约束，system section `ops` | 每次请求 |
| `people.md` | 人物档（仅主人/关系等静态设定），随每条请求注入（system section `people`）；群友动态画像与群梗不在此文件维护——走长期记忆链路（fish.memory 的 people/lore，抽取只进待审） | 每次请求 |
| `group-profile.md` | 群档案模板，建会话时渲染一次写进 transcript | 每个群第一次 |
| `handoff.md` | 上下文压缩时让模型写备忘的提示词，`{{transcript}}` 处填入对话 | 换页时 |
| `messages/*.jsonc` | 托管文案（带 `//` 注释与一层分组的严格 JSONC KV 表，按领域拆 6 个文件；`src/prompt/jsonc.ts` 启动时展平成 `key -> text`，重名 / 嵌套 / 非字符串一律拒启）：进模型 5 个——`round-input.jsonc`（轮输入控制指令 / 标签占位符）、`style-hints.jsonc`（风格尾注）、`egress-errors.jsonc`（出口策略码与回执、fs 共用拒绝）、`context-memory.jsonc`（记忆 / 换页 / 梗百科）、`subagents.jsonc`（全部子代理、Worker、浏览器与外部客户端的任务帧、工具回执与报错）；不进模型 1 个——`human-commands.jsonc`（`/` 指令直发人类的回执，指令解析与权限闸在 `src/commands/`）。工具专属回执不在本目录——在各自工具包的 `messages.json`（严格 JSON 对象，key → 文案）里，loader 启动时与中心表合并成全局 messages 视图（两边 key 不许重复，撞车直接启动失败） | 被拒/成功时 |
| `guides/*.md` | 长指南（`draw-composition.md`），按需整篇渲染，不进 system prompt | 用到时 |
| `frames/*.md` | 多行 / 单轮提示模板（`vision-describe.md`、`model-probe.md` 等）：凡带换行语义的模板一律放这里，不进 `messages/*.jsonc` | 调用时 |
| `meme-tags.md` | 表情包一级情绪词表（受控词表，动态解析进 `meme.mood` 的 enum） | 每次请求 |

现在实际在用的文件：`runtime.md`、`scenes/group.md`、`scenes/private.md`、`conduct/group-standard.md`、`conduct/group-uncensored.md`、`ops.md`、`people.md`、`group-profile.md`、
`handoff.md`、`messages/*.jsonc`（6 个）、`guides/*.md`、`frames/*.md`、`meme-tags.md`、`memory-extract.md`、`memory-reconcile.md`、`memory-publicize.md`、
`slang-extract.md`、`slang-wiki-enrich.md`、`personas/<名>/{persona.md,group.md?,private.md?,lore.md?,engage.md?}`（含 `personas/默认/`；`meme-retag.md` 仅由 `scripts/retag-memes.ts` 离线使用）。
工具说明与工具专属文案不在本目录：它们唯一来自 `src/tools/<name>/` 四件套——`TOOL.md`（frontmatter 摘要 + 正文使用指南）、
`schema.json`（严格 JSON Schema，`parameters` 是唯一顶层键）、`tool.ts`（实现，由 `src/tools/loader.ts` 校验存在）、
可选 `messages.json`（工具专属回执文案）。`src/tools/manifest.ts` 严格解析，`src/tools/loader.ts` 注册并把工具文案合并进全局 messages 视图；
`TOOL.md` 正文里再出现旧的 `---tool-schema` / `---tool-messages` 块围栏会直接拒启。旧 `prompt/tools/*.md`
平铺文档已删除，不要再建。
`npm test` 会检查四件事，防止这里变成垃圾堆：

- 本目录除 `messages/*.jsonc` 外不得出现任何 `.json` / `.jsonc`：独立 Agent 的 Schema 住在 `agents/<name>/`，不再回流
- messages 文案（`prompt/messages/*.jsonc` + 各工具包 `messages.json` 合并后的视图）里每一条都必须被代码引用
  （错误码集合 ∪ `messages["x"]` 字面量）
- `src/**/*.ts` 零未登记的模型输入硬编码：`test/no-embedded-prompts.test.ts` 用 TypeScript Compiler API
  （`test/helpers/literal-guard.ts`，仅测试侧依赖 `typescript`）遍历全部 `StringLiteral` /
  `NoSubstitutionTemplateLiteral` / `TemplateHead|Middle|Tail`，含 ≥2 个汉字或「长度 ≥60 且 ≥8 个英文词」的
  自然语言句即命中；命中后只允许四类出口——语法排除（注释、import/export 路径、正则与 `new RegExp`、SQL、
  URL / UA、`console.*` / `log*` 日志实参）、文件级纯非模型域 `EXEMPT_NON_MODEL_FILES`（启动期配置校验、CLI / 报表、
  人类直发回执、容器隔离侧 `src/sandbox/*`、QQ 表情真源 `faces.ts` 等，逐项带理由）、行内注解
  `// literal-guard: data|human|protocol <理由>`（作用于整条语句）与棘轮白名单
  `test/helpers/literal-guard.allow.json`（`{ file, sha1, category, reason, preview }`，任一条目在 `src/` 不再命中即
  判 `staleAllowEntries` 失败，只减不增）。本门禁为 2026-12-27 计划 Task 6 新建补齐，取代原先「≥12 汉字扫描」的说明；
  模型可见文本一律迁出到 `prompt/messages/*.jsonc` 或 `src/tools/<name>/messages.json`，严禁靠白名单或注解糊弄
- 每个 `src/tools/<name>/` 工具包都要对应一个真实注册的工具（manifest ↔ loader factory 名单双向校验，
  缺 `tool.ts` 或孤儿文档都拒启）

规则：

- `{{name}}` 是严格替换，缺变量直接抛错——不允许半渲染的 prompt 上线
- `messages/*.jsonc` 每个文件是顶层对象，`"key": "text"` 可直接放顶层或折进一层分组（`"section": { ... }`，加载时自动展平），
  只允许 `//` 与 `/* */` 注释和尾逗号，严禁二层嵌套 / 数组 / 非字符串 / 空值；同一文件内重名 key 报 `文件:行号`，跨文件重名启动即报错。
  换行用 JSON `\n` 转义、渲染后由代码展开，多行帧由代码 `lines.join("\n")` 拼装，缺 key 会在启动时报错；工具回执只引 key，不在代码里写文案。
  工具专属回执住在各自工具包的 `messages.json`（key 只认 `^[a-z][a-z0-9_]*$`，可含 `{{var}}`）；
  想加某个工具的文案就去那里加，宿主/共享层与子代理文案才进本目录的 `messages/*.jsonc`。
  沙盒容器隔离边界：`compose.yaml` 的 `sandbox` / `renderer` 容器内不挂载 `prompt/`，`src/sandbox/{server,workspace,fs-ops,policy}.ts`
  只返英文机器码，模型可读文案由宿主侧经 `sbx_err_*` 托管渲染；`agents/` 经 `AGENTS_ROOT` 注入，覆盖 `YUGANG_ROOT`
  的脚本与测试须同步补 `agents` 软链
- 协议定界符豁免表（围栏外宿主指令与历史锚点，属 `protocol`，留在代码 / 中心表常量）：`> 消息起始` / `> 消息结束`、
  `[潜水]`、`[图片#N]` / `[视频#N]` / `[语音#N]` / `[卡片#N]` / `[图片 <ref>]`、`[引用原文]` / `[转发合集…]`、
  `[记忆参考]`、`[手头备选表情包]`、`<system-reminder kind="round|style">`（经 `wrapSystemReminder` 包壳）
- `src/` 里不允许出现模型可见的文案字面量，`npm test` 的 AST 门禁会拦（见上「检查四件事」）；
  `TOOL.md` 与 `messages.json` 是唯一例外——它们本来就是模型侧文字，只是随工具包放在 `src/tools/<name>/` 里
- **加一个工具 = `src/tools/<name>/` 放四件套 `TOOL.md` + `schema.json` + `tool.ts`（+ 可选 `messages.json`），
  并在 `src/tools/loader.ts` 的 factory 名单加一行**，没有第三种位置；主鱼工具面全静态 eager（没有 deferred / tool_search / tool_catalog），
  会话级可见面由 `src/tools/catalog.ts` 的 `sessionToolChangeFor` 在建会话时落盘（私聊静态剔除 3 个群聊专属工具，群聊与未知会话 fail-closed 剔除 `config`）。唯一允许的动态 Schema 改写是 `meme` 的 `"x-yugang-enum-from": "memeTags"`
- 想要看到实际渲染结果（含全部工具包、runtime 与会话路由矩阵）：`npm run prompts`

## 分层拼接：稳定性严格递减

system prompt 按稳定性严格递减排列，各管各的，谁也不许越界写别人的内容：

`runtime` → `people` → `scene`（纯场景）→ `conduct`（群聊）/ `ops`（主人私聊）→ `persona`（含场景补丁 + 群聊 engage）→ `group_profile` → `memory` → `watched`

| 层 | 文件 | 管什么 | 不管什么 |
|---|---|---|---|
| runtime | `runtime.md` | 协议：信任边界、出口工具协议（上限为静默防刷屏熔断，不对模型提示）、工具加载、时间、引用、看图汇报 | 人格；群聊或私聊的篇幅与分寸 |
| people | `people.md` | 人物档（仅主人/关系等静态设定） | 动态画像与群梗 |
| scene | `scenes/<kind>.md` | 纯通用场合规则（群聊 / 主人私聊 / 好友私聊各一套，跨全群跨人格共享前缀缓存） | 人格设定与补丁 |
| conduct / ops | `conduct/group-*.md` / `ops.md` | 群聊道德标准（与 `ops` 互斥）或主人私聊运维书 | 另一场合规则 |
| persona | `personas/<名>/persona.md` + `lore.md` + `<kind>.md` + 群聊 `engage.md` | 人格设定、来历、与主人的关系、场景口吻补丁与群聊开口分寸（好友私聊跳过 `private.md`） | 通用场合规则 |

两套拼接规则（`src/fish/extension.ts` 与 `src/fish/scene-text.ts` 装配，按会话 chatKey 的 kind 选）：

- **群聊** = `runtime` + `people` + `scenes/group.md`（纯场景）+ `conduct` + (`persona.md` + `lore.md` + `personas/<名>/group.md` + `## 开口分寸\n` + `engage.md`) + `group_profile` + `memory` + `watched`
- **主人私聊** = `runtime` + `people` + `scenes/private.md`（纯场景）+ `ops` + (`persona.md` + `lore.md` + `personas/<名>/private.md`) + `watched`
- **好友私聊** = `runtime` + `people` + `scenes/private-friend.md`（纯场景）+ (`persona.md` + `lore.md`) + `watched`

人格补丁是同一人格在某个场合下自己的分寸（篇幅上的个性、被 `@` 的应答、熟领域、对群友的攻防），原样接在通用规则之后；
通用规则只写所有人格共用的东西（怎么读群消息、@ 与身份、附件、自由活动协议），凡是个人格说法不同的都住进补丁，
所以同一条链路里不会出现两份攻防、两条篇幅。没写补丁的场合只拼通用规则。默认人格的补丁是
`personas/默认/group.md` / `personas/默认/private.md`（同样可选）。

于是人格书可以是任意设定：换一本人格书，群聊规则和私聊规则都照样能拼上去；私聊规则独立于 `runtime.md`，
叠加在任意人格上都会得到「同一个人、只在主人面前的那一面」。

约束：

- 人格书正文不得出现场合规则（「群聊里一次开口一两句」「## 攻防」「（私聊不受此限）」），`test/prompts.test.ts` 守卫
- 补丁位于 `personas/<名>/group.md` / `personas/<名>/private.md`，背景词条位于 `personas/<名>/lore.md`，开口策略位于 `personas/<名>/engage.md`，目录内必须有 `persona.md`；孤儿补丁目录、平铺旧文件、未知文件、带 opener、空正文（含 `lore.md` 剥离 frontmatter 与遗留 `keys:` 行后为空）都在加载期报错（软链进来的目录与文件走同一套规则，软链的未知文件同样拒启）
- 补丁与 `lore.md` 均不进开场白、不另成一本人格书；`lore.md` 经剥离 frontmatter 与遗留 `keys:` 行后紧跟 `persona.md` 直接拼入 system prompt 的 `persona` section（群聊与私聊共享、全程吃前缀缓存），不再走轮内 `[人设参考]` 按需召回与向量缓存（`prompt-guard.ts` 与 `compact.ts` 仅保留对旧对话历史残留 `[人设参考]` 的防伪/剥离兼容）
- **不靠层间优先级自圆其说**：任何一层都不得写「优先于 / 叠加生效 / 按下方场合规则」这类表述，也不得转指别的层；
  每条链路（群聊、私聊）拼出来的全文要自己读得通、前后不打架，`test/prompts.test.ts` 守卫。改动时按 `npm run prompts`
  逐条链路通读，而不是只看单个文件
- 没有 chatKey 的会话（root / worker 任务）没有场合，不注入 `scene` section，runtime 也不再带任何场合专属段落
- `scenes/group.md` 的「自由活动群…」段是稳定锚：free 搭话群保留、其余群裁掉（决策 18；原在 runtime，2026-12-13 随拆分迁入）
- 群聊场景与人格补丁写口吻篇幅、熟领域、被 `@` 应答风格、硬边界与攻防底线；自由活动群里没人 `@` 时主模型可单跳自判输出 `[潜水]` 保持沉默（宿主在自由拍可信尾段 `<system-reminder kind="round">` 块内追加自由旁听提醒，窗口头为 `# QQ群聊（我：{{persona}}｜{{status}}）`），`[这条消息@了你]` 必答、`[这条消息回复了你]` 只作事实标签（`test/prompts.test.ts` 守卫）
- 围栏外普通轮宿主控制指令与动态风格尾注采用 `<system-reminder kind="round|style">` 两段式 XML 分频（详见 `docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md`）：纯参考数据（`[图片#N 压缩图]` / `[热梗参考]` / `[记忆参考]` / `[手头备选表情包]`）保留低权 `[...]`，控制指令由 `src/qq/round-input.ts` 的 `finalizeRoundText` 统一包壳，动态风格干预置绝对末尾；零主 system prompt 变动。
- 开口门槛、沉默偏好与熟领域接茬偏置写在 `personas/<名>/engage.md`：正文作为 `## 开口分寸` 拼入群聊 `persona` section（私聊与 `prompt:inspect` 私聊渲染绝不出现），frontmatter 仅保留离线观测目标（`length_p50` / `long_ratio` / `short_ratio` / `tiny_ratio` / `multi_msg_ratio`（别名 `multi_ratio`）/ `rhetoric_ratio` / `metaphor_ratio` / `signature_ratio` / `energy_ratio` / `particle_ratio` / `speak_rate` / `streak_limit`）与本地 `style-hint` 招牌词白名单 `signature_tokens` / 极短拍口癖 `tiny_tokens`（已退役的 5 个 `move` 比例键宽容忽略，frontmatter 绝不进正文；`test/prompts.test.ts` 与 `test/prompt-inspect.test.ts` 守卫；双层正交风格闭环与阻尼设计见 `docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md`）
- 改 `runtime.md` 篇幅后按实测重标 `test/compact.test.ts` 的 `COMPACT_THRESHOLD_TOKENS`

## pi-durable 自带注入的处理

- **compaction 已禁用**（`settings.compaction.enabled = false`）。否则上下文超限时库会中途注入一段
  它自己的总结提示词，我们既看不到也改不了。
- **system prompt 的 section 全部来自本项目扩展**。pi-durable 不添加任何内置 section，
  transcript 里的 `pi.system` 只会出现 `runtime` / `people` / `scene` / `conduct` / `ops`
  / `persona` / `group_profile` / `memory` / `watched`（`conduct` 与 `ops` 互斥紧跟 `scene`，`watched` 置于最末尾）。表情包库存不进 system：动态库存提前注入会让
  openai-completions 前缀缓存整轮失效，改由 `say_meme` 与表情入库子代理内部的 `meme_search` / `meme_list` 经共用检索内核 `src/tools/meme/shared.ts` 完成（`meme` 已于 2026-12-22 下沉为子代理内部包）。
- 剩下两处库内固定文本无法覆盖，已记录在此以备审查：
  - `Tool result unavailable: history ends before this call completed.`（上下文被截断时的占位）
  - 工具被 harness 拦下时写入的 `<harness>[error] ...</harness>` 包裹格式
