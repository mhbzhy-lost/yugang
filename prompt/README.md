# prompt/

模型可见文本唯一来自三处：
1. `prompt/`：群聊尺度、单文件报告式人格档案、压缩/抽取提示词与 `messages/*.jsonc`；
2. `agents/<name>/`：活跃 Agent（`speaker`、`group-router`、`worker`、`draw`、`local-draw`、`browser`、`news`、`eh`、`download`）的系统提示词与工具 Schema JSON（经 `AGENTS_ROOT` 加载）；
3. `src/tools/<name>/`：每个工具的四件套（`TOOL.md` + `schema.json` + `tool.ts` + 可选 `messages.json`）。

本目录除 `messages/*.jsonc` 外禁止出现 `.json` / `.jsonc` 文件。

## 文风与职责边界

- **System Prompt（指导式风格）**：`agents/speaker/system.md`、`conduct/private*.md`、`agents/group-router/system.md`、`agents/worker/system.md` 均采用客观、精炼的条件/规则条目，禁止散文与通俗行文；不写跨人格通用的发言格式套话，不重复各工具 `TOOL.md` 的用法细则。
- **单文件人格档案（报告式风格）**：`personas/<名>.md`（含 `personas/默认.md`，共 10 份单文件，保留 `opener` frontmatter）采用结构化角色档案（`基本设定`/`性格特征`/`表达与输出特征`/`代表性台词或发言示例`/`互动与攻防策略`/`关系图谱`/`行为边界`），正文不写统计数字而附极短/短/中/长四档示例（有原作角色严格摘取原作原文，社区角色按设定编写），禁止散文与多文件/scene 拆层。
- **工具描述归位**：拆条、引用、不复述画面、语音纯台词、异步外链等工具协议仅写在各自 `src/tools/<name>/TOOL.md` 中，零跨层冗余。

## 分层拼接（稳定度递减）

- **群聊 Speaker**：`runtime`（`agents/speaker/system.md`）→ `people` → `anti_cliche`（`anti-cliche.md`）→ `style_guard`（`style-guard.md`）→ `persona`（单文件 `personas/<名>.md`）→ `group_profile` → `watched` → `memory`（零 `conduct` 层，群聊尺度由人格书自带）；`anti_cliche` 与 `style_guard` 仅在主模型命中冷启 `styleGuardModels` 时注入；`conduct`（`private.md` / `private-friend.md`）仅私聊注入。
- **Router 同源人格与可选字段**：`agents/group-router/system.md` 基础协议保持恒定，`hint`（本拍消息拓扑解缠 + 超视距前情摘要）与 `directive` / `applied`（软风格纠偏择机落袋协议）统一常驻；运行期在尾部追加同源完整 `<persona>`（`prompt/personas/<名>.md` 正文）以吃满单群/同人格前缀缓存，并按候选模型识图能力门控当拍低清静态图预览；软纠偏信号是否注入由热配置 `stylePacing.enabled` 门控。
- **主人私聊**：`runtime` → `people` → `conduct`（`private.md`）→ `ops` → `persona` → `watched`
- **好友私聊**：`runtime` → `people` → `conduct`（`private-friend.md`）→ `persona` → `watched`

## 文件清单

| 文件 | 用途 |
| --- | --- |
| `agents/speaker/system.md` | Speaker / 主鱼极简运行时协议（场域与出口、输入标签与信任边界、出口必答边界、安全红线） |
| `conduct/private.md` / `private-friend.md` | 私聊场合协议（两份互斥，主人私聊 / 好友白名单私聊；群聊无 `conduct` 层） |
| `anti-cliche.md` | 表达禁忌（去模板腔与 AI 味），仅群聊注入 `anti_cliche` section |
| `style-guard.md` | 弱模型静态拐杖（自由拍字数 / 切段 / 看完就接话），仅命中 `styleGuardModels` 的群注入 `style_guard` section |
| `personas/<名>.md` | 10 份单文件报告式人格档案（含 `默认.md`） |
| `ops.md` | 主人私聊运维工具 `config` 使用约束 |
| `people.md` | 静态人物档（主人与基础关系） |
| `group-profile.md` | 群档案模板 |
| `memory-*.md` / `slang-*.md` | 记忆抽取/去重/脱敏与热梗百科提炼提示词 |
| `messages/*.jsonc` | 5 份带注释 JSONC 托管文案表（`round-input` / `egress-errors` / `context-memory` / `subagents` / `human-commands`） |
| `guides/*.md` / `frames/*.md` | 长指南与多行单轮模板 |
| `meme-tags.md` / `meme-suggest.md` | 表情包一级情绪词表与前置预判模板 |

## 校验与门禁

- `npm run prompts`：审计全部 prompt / agent 文件与同源初始会话路由矩阵（P0 门禁）。
- `npm test`：校验 `messages/*.jsonc` 零死键、`src/**/*.ts` AST 零未登记内嵌文案、工具包四件套双向完整与无跨层优先级表述。
