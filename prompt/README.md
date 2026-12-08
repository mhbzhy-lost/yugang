# prompt/

模型能看到的文字分三处：人格与宿主/共享层文案在这个目录（纯 Markdown），独立子 Agent（云端画图
`drawer`、本地画图 `local-draw`）的提示词与工具 Schema JSON 在顶层 `agents/<name>/`（经 `AGENTS_ROOT`
加载），每个工具的说明、参数 Schema、使用指南与工具专属回执文案在 `src/tools/<name>/` 四件套
（`TOOL.md` + `schema.json` + `tool.ts` + 可选 `messages.json`；格式合同见仓库 `AGENTS.md` 第 2 条）。
改动任何一处都等于改动它的行为，所以让它可 diff、可审查。
画图 Agent 原先住在本目录的 `drawer*.md` / `draw-llm*.md` / `draw-direct-*.md` 与对应 `.json` 已迁至 `agents/`，
本目录（含子目录）不再出现任何 `.json`。

| 文件 | 去哪 | 什么时候生效 |
|---|---|---|
| `runtime.md` | system prompt 的 `runtime` section：输入信任边界、出口协议、渐进加载，人格无关 | 每次请求 |
| `persona.md` | system prompt 的 `persona` section | 每次请求 |
| `ops.md` | 运维书，管理工具（`config` / `restart`）的使用约束，system section `ops` | 每次请求 |
| `people.md` | 人物档（仅主人/关系等静态设定），随每条请求注入（system section `people`）；群友动态画像与群梗不在此文件维护——走长期记忆链路（fish.memory 的 people/lore，抽取只进待审） | 每次请求 |
| `group-profile.md` | 群档案模板，建会话时渲染一次写进 transcript | 每个群第一次 |
| `handoff.md` | 上下文压缩时让模型写备忘的提示词，`{{transcript}}` 处填入对话 | 换页时 |
| `messages.md` | 宿主/共享层文案：出口策略码与回执、fs 共用拒绝、section 标签（含 tool_catalog 模板行）、`ctx_*` 标注、`/` 指令回执（指令解析与权限闸在 `src/commands/`，这里只存文案）。工具专属回执不在本文件——在各自工具包的 `messages.json`（严格 JSON 对象，key → 文案）里，loader 启动时合并成全局 messages 视图（两边 key 不许重复，撞车直接启动失败） | 被拒/成功时 |
| `meme-tags.md` | 表情包一级情绪词表（受控词表，动态解析进 `meme.mood` 的 enum） | 每次请求 |

现在实际在用的文件：`runtime.md`、`persona.md`、`ops.md`、`people.md`、`group-profile.md`、
`handoff.md`、`messages.md`、`meme-tags.md`、`memory-extract.md`、`memory-reconcile.md`、`memory-publicize.md`、
`news-digest.md`、`slang-extract.md`、`slang-wiki-enrich.md`、`personas/*.md`（`meme-retag.md` 仅由 `scripts/retag-memes.ts` 离线使用）。
工具说明与工具专属文案不在本目录：它们唯一来自 `src/tools/<name>/` 四件套——`TOOL.md`（frontmatter 摘要 + 正文使用指南）、
`schema.json`（严格 JSON Schema，`parameters` 是唯一顶层键）、`tool.ts`（实现，由 `src/tools/loader.ts` 校验存在）、
可选 `messages.json`（工具专属回执文案）。`src/tools/manifest.ts` 严格解析，`src/tools/loader.ts` 注册并把工具文案合并进全局 messages 视图；
`TOOL.md` 正文里再出现旧的 `---tool-schema` / `---tool-messages` 块围栏会直接拒启。旧 `prompt/tools/*.md`
平铺文档已删除，不要再建。
`npm test` 会检查三件事，防止这里变成垃圾堆：

- 本目录（含子目录）不得出现任何 `.json`：独立 Agent 的 Schema 住在 `agents/<name>/`，不再回流
- messages 文案（`messages.md` + 各工具包 `messages.json` 合并后的视图）里每一条都必须被代码引用
  （错误码集合 ∪ `messages["x"]` 字面量）
- 每个 `src/tools/<name>/` 工具包都要对应一个真实注册的工具（manifest ↔ loader factory 名单双向校验，
  缺 `tool.ts` 或孤儿文档都拒启）

规则：

- `{{name}}` 是严格替换，缺变量直接抛错——不允许半渲染的 prompt 上线
- `messages.md` 一行一条 `key: text`，缺 key 会在启动时报错；工具回执只引 key，不在代码里写文案。
  工具专属回执住在各自工具包的 `messages.json`（key 只认 `^[a-z][a-z0-9_]*$`，可含 `{{var}}`）；
  想加某个工具的文案就去那里加，宿主/共享层文案才进本目录的 `messages.md`
- `src/` 里不允许出现大段 prompt 字面量，`npm test` 会扫描（阈值：单条字面量 ≥ 12 个汉字）；
  `TOOL.md` 是唯一例外——它本来就是模型侧文字，只是随工具包放在 `src/tools/<name>/` 里
- **加一个工具 = `src/tools/<name>/` 放四件套 `TOOL.md` + `schema.json` + `tool.ts`（+ 可选 `messages.json`），
  并在 `src/tools/loader.ts` 的 factory 名单加一行**，没有第三种位置；除四个 `say_*` / `react` / `tool_search` 外都默认 deferred，
  模型先 `tool_search` 搜到才能用。唯一允许的动态 Schema 改写是 `meme` 的 `"x-yugang-enum-from": "memeTags"`
- 想要看到实际渲染结果（含全部工具包、runtime、tool_catalog 与 eager/deferred）：`npm run prompts`

## pi-durable 自带注入的处理

- **compaction 已禁用**（`settings.compaction.enabled = false`）。否则上下文超限时库会中途注入一段
  它自己的总结提示词，我们既看不到也改不了。
- **system prompt 的 section 全部来自本项目扩展**。pi-durable 不添加任何内置 section，
  transcript 里的 `pi.system` 只会出现 `runtime` / `persona` / `tool_catalog` / `ops` / `people`
  / `watched`（后两者按需占位）。表情包库存不进 system：动态库存提前注入会让
  openai-completions 前缀缓存整轮失效，改为引导模型直接调 `meme` 检索（见其 TOOL.md）。
- 剩下两处库内固定文本无法覆盖，已记录在此以备审查：
  - `Tool result unavailable: history ends before this call completed.`（上下文被截断时的占位）
  - 工具被 harness 拦下时写入的 `<harness>[error] ...</harness>` 包裹格式
