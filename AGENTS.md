# AGENTS.md

本仓库维护契约与导航地图（严格 ≤12 KB，保证首屏零截断）。
改代码必跑 `npm test` + `npm run typecheck`；改 prompt 或工具说明必跑 `npm run prompts`。
Git 优先使用 `git1`，不可用时回退 `git`。所有运行时与配置路径唯一派生自 `src/paths.ts`（`REPO_ROOT` / `DATA_HOME` / `PROMPT_ROOT` / `AGENTS_ROOT`），严禁各自拼相对路径；覆盖 `YUGANG_ROOT` 的脚本与测试须同步补齐 `agents` 软链或 `AGENTS_ROOT` 注入。

## 文档与细则去向地图

| 文档 | 唯一事实源内容 |
| --- | --- |
| `README.md` | 系统全貌、架构图、功能清单与快速上手 |
| `prompt/README.md` | Prompt 三来源、分层拼接、工具包四件套与校验细则 |
| `packages/context/` | `@yugang/context` 零 I/O 上下文内核（简报校验、场感状态、Speaker 提示词渲染与输出解析） |
| `docs/decisions/2026-11-03-engagement-next-water.md` | 自由水群事件分片、去重与沉默边界决策 |
| `docs/decisions/2026-11-04-model-input-templates.md` | 模型输入消息行标签、图片/合集/换页模板权威合同 |
| `docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md` | 人格 4 轴 × 模型 3 参数风格闭环与 `<system-reminder>` 围栏外指令分频决策 |
| `docs/decisions/2026-12-26-unified-worker-and-tool-slimming.md` | 主鱼 8 工具瘦身、全一次性全能二级 Worker 与命令面精简决策 |
| `.agents/skills/ops/SKILL.md` | 线上 macmini 容器部署、协议端、额度、TTS 与排障 |
| `.agents/skills/offline-replay/SKILL.md` | 线上对等离线回放（`npm run replay` / `npm run style:replay`） |
| `.agents/skills/evolve-referee/SKILL.md` | 确定性裁判底盘（`spec/architecture.json`、保护区演进与棘轮下调） |

## 1. 入口与装配边界

- **`src/index.ts` 只做注册**：仅保留 `app.use(...)` / `app.onFlush(...)` / `app.onStart/onStop(...)` 与启动调用，业务放 `src/app/runtime.ts`（`test/index-registration.test.ts` 守卫）。
- **`src/harness.ts` 只做装配**：仅保留 `.install(...)` 链式调用，新能力放 `src/fish/`（`test/harness-assembly.test.ts` 守卫）。
- **机械 `/` 指令统一放 `src/commands/`**：`src/commands/index.ts` 是唯一路由器，拦截顺序即权限闸（`/draw` → `/截图` → `/eh` → `/avscan` → `/do` → `/help` → `/chat-draw` → 好友私聊自控 → 非主人静默 → 主人命令含 `/download`），严禁调换。`/do` 命中放行后必须在首个 `await` 前**同步依次**执行 `scrubRecentMessage` 与原子 `tryAcquireWorkerLock(chatKey)`（`finally` 释放，与主鱼 `dispatch` 共用同一份 `WorkerHostDeps.inFlightLocks` 单飞锁），撞锁经 outbox 回忙回执绝不返回 `null`，所有回执经 `fish.enqueue` 出站、绝不传 `recordTranscript: true`。
- **分群隔离**：一群一 Conversation、一群一持久化沙盒目录 `./var/sandbox/<chatDir>/`（`src/channel/chat-sandbox.ts`），禁止跨群共享会话或工作目录。

## 2. Prompt 与工具包契约

- **模型可见文案只有三个来源**：`prompt/`（除 `messages/*.jsonc` 外纯 Markdown、禁混 `.json`：`messages/*.jsonc` 为带注释的一层分组 KV 表，托管全部轮输入 / 风格 / 出口回执 / 记忆 / 子代理文案与人类回执，`guides/*.md` 放长指南，`frames/*.md` 放带换行的提示模板）、`agents/<name>/`（独立子 Agent 提示词与工具 Schema，含 `agents/draw-model-guides.md`）、`src/tools/<name>/`（`TOOL.md` + `messages.json`）。禁止在 `src/` 内嵌人格、协议或工具说明；`{{var}}` 严格替换，缺变量抛错。沙盒容器侧 `src/sandbox/*` 不挂 `prompt/`，只返机器码、宿主侧渲染。
- **AST 棘轮门禁**：`test/no-embedded-prompts.test.ts` + `test/helpers/literal-guard.ts` 用 TypeScript Compiler API 扫 `src/**/*.ts` 全部字符串 / 模板分段（≥2 汉字或长英文指令句即命中），只放行语法排除、`EXEMPT_NON_MODEL_FILES`、行内 `// literal-guard: data|human|protocol <理由>` 与 `literal-guard.allow.json`（按 `file+sha1` 只减不增）。模型可见文本一律迁出到 `prompt/messages/*.jsonc` 或工具包 `messages.json`，严禁用白名单或注解糊弄。
- **system prompt 稳定度递减拼接**：群聊主鱼（零人格认知大脑）为 `runtime`（协议）→ `people`（主人档）→ `group_brain`（`agents/group-brain/system.md`）→ `group_profile` → `memory`（页内冻结）→ `watched`（热变置末），交棒后由零工具纯净 Speaker（`persona` + `lore` + `group` 补丁 + `engage` + `conduct` + `agents/group-speaker/system.md`）发声；主人私聊为 `runtime` → `people` → `scenes/private.md` → `ops` → `persona` → `watched`；好友私聊为 `runtime` → `people` → `scenes/private-friend.md` → `persona` → `watched`。各层不得写层间优先级表述或互相转指。
- **围栏外宿主指令分频**：围栏内消息行与纯参考数据（`[图片#N 压缩图]` / `[热梗参考]` / `[记忆参考]` / `[手头备选表情包]`）保留 `[...]`；围栏外普通轮控制指令统一经 `src/qq/round-input.ts` 的 `finalizeRoundText` 打包为 `<system-reminder kind="round" [id]>`（群聊零风格尾注）；`zero_egress_nudge*` 仅作用于私聊并经 `wrapSystemReminder` 包壳。
- **工具包四件套与双向校验**：`src/tools/<name>/` 含 `TOOL.md` / `schema.json` / `tool.ts`（+ 可选 `messages.json`），须在 `src/tools/loader.ts` 登记（`test/tools.test.ts` 守卫）。主鱼工具面全静态 eager（群聊 6 纯认知工具：`read_stream` / `grep_stream` / `look` / `video` / `dispatch` / `submit_situation_brief`，私聊不变，好友私聊 `dispatch` 锁死本地 `/chat-draw` 快通道）；`remind` / `screenshot_messages` / `recall_messages` 已下沉至 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（共 22 内部包）；唯一动态 Schema 改写是 `meme` 的 `"x-yugang-enum-from": "memeTags"`。
- **窄接口禁令与三大隔离 sidecar**：宿主/主鱼进程严禁引入 shell、脚本解释器、通用仓库写工具或 MCP server。唯一豁免：`compose.yaml` 的无网 `sandbox`（Landlock 锁死当前 `<chatDir>/`）、有网 `browser`（双层 SSRF 守卫代理 + 单 profile `default/`）、无网 `renderer`（`/render/qq-messages` 与 `/render/markdown`，fail-closed Bearer 鉴权）。五件套 `read` / `write` / `edit` / `grep` / `bash` 已下沉为子代理内部包，后台重活与组合操作一律经主鱼唯一 `dispatch` 或人类 `/do` 派给全能一次性二级 Worker。
- **全能一次性二级 Worker 与 `/do` 直通入口**：`src/worker/` + `src/commands/worker.ts` + `src/app/worker-wiring*.ts`（全一次性无多轮历史，靠引用消息与 `<chatDir>/` 沙盒文件接续；复用 `TOOL.md` 两层结构与 3 份领域 SOP 经 `read_guide` 按需读取，`/do` 回答经独立出站通道发 Markdown 卡片或纯文本）。

## 3. 出口与安全红线

- **唯一主动出口**：主鱼对外发言只经 `say_*`（`SAY_ROUND_LIMIT = 6`），机械指令与回执走 `fish.enqueue`（outbox）；普通模型正文**永不兜底直发**。
- **不可信输入与外链白名单**：外部文本经 `src/external/sanitize.ts` 与 `src/channel/prompt-guard.ts` 清洗中和（含 `system[\w-]*` XML 控制标签防伪）；出站 URL 严守 `seen-links` 白名单，沙盒与工具摘要输出不得洗白外链。
- **Fail-closed 权限闸**：群白名单、主人身份、平台能力（如 `react` / `voice`）、`config` 仅私聊且核 `isTriggeredByMaster`、密钥零泄露（禁止进日志、出站消息或 prompt）。

## 4. 模型、凭据与配置

- **本机配置与模板分离**：`.env`、`config/models.json`、`config/auth.json`、`fish.config.json` 含本机状态或凭据，绝不提交；**新增任何环境变量必须同步更新 `.env.example`**。
- **唯一角色入口**：模型配置集中在 `config/models.json`，切换与降级复用共享熔断器（一旦执行过任意工具即禁止 failover）。
- **四大标准协议与 `baseUrl` 硬坑**：
  - `openai-completions` / `openai-responses`：**必须带 `/v1`**；
  - `anthropic-messages`：**不带 `/v1`**；
  - `google-generative-ai`：**必须带 `/v1beta`**。
- **`compose.yaml` 硬规范**：镜像固定 `@sha256:` digest、零 named volume（数据全 bind mount）、显式 `TZ` 与 `NO_PROXY`。
- **`fish.config.json` 受控字段**：热配置校验集中在 `src/fish-config.ts`；新增或修改字段须同步校验逻辑、`src/tools/config/TOOL.md`、`fish.config.example` 与对应单测。

## 5. 存储、压缩、记忆与并发不变量

- **单写进程**：严禁双进程同时写 `var/fish.db`；维护/回放/排查只用只读连接或隔离沙盒。
- **禁用内置 compaction**：pi-durable 内置总结提示词已关闭，上下文换页**唯一**走 `src/compact.ts`（按 token 阈值、完整轮次结束后触发、`stripHostRecallTail` 整块剥离 `<system-reminder>` 与旧方括号尾段）。
- **长期记忆隔离**：记忆抽取只读 `data.text`（排除工具调用与宿主尾段），跨私聊严格四层隔离，群聊记忆入库走审批闸。
- **画图并发与防重提交**：画图任务全局单飞；**提交状态不明（超时 / 5xx / 断网）时当前轮严禁重试 POST**，防止重复出图烧卡。
- **群聊交棒与本地切日**：群聊三触发（定时/必答/自由）用极短输入唤醒，主鱼经 `read_stream`/`grep_stream` 自主拉取纯日志 JSONL（每拍≤3次），每拍经 `submit_situation_brief` 终止本轮（`ignore` 沉默 / `handoff` 唤零工具 Speaker，`@` 拍未交棒回退简报兜底，`fish.speaker_reply` 仅作被动回写防与 `fish.outbound` 双计）；日切/用量/原话簿统一用 `localDay()`（禁 UTC 切日）。

## 6. 媒体与领域关键不变量

- **本地画图**：一模型一管线，底模差异写进 `agents/draw-model-guides.md`（不写进 `src/`）；去噪与采样约束由 `test/draw-*.test.ts` 守卫。
- **角色 LoRA**：1 皮肤 = 1 条目，真源在 `src/tools/characters.ts`。
- **表情包与 QQ 表情**：表情词表 `prompt/meme-tags.md` 不进 system prompt；QQ 贴表情真源在 `src/screenshot/faces.ts`（中文名/别名/官方编号/Unicode → 标准 id + 真实 label）。
- **QQ 截图与语音**：未配 `RENDERER_URL` / `RENDERER_TOKEN` 时 Worker 禁用 `screenshot_messages`、`/do` 降级纯文本；语音音色与凭据严格 fail-closed 隔离。

## 7. 常用命令

```bash
npm test                                    # 全量单测（改代码必跑）
npm run typecheck                           # TypeScript 类型检查
npm run prompts                             # 校验全部 prompt 与工具四件套（改文案必跑）
npm run prompt:inspect -- --matrix --all-personas  # 同源初始会话路由矩阵与 P0/P1 诊断
npm run style:replay                        # 真进程线上对等风格回放（见 offline-replay skill）
npm run verify:fast                         # 快速裁判车道（≤10s / ≤50 行）
npm run verify:gate                         # 全量门禁车道（含 strict 棘轮与 itbed 自测）
npm run verify:harness                      # 校验微内核锁、LOC 与 ast-grep 规则单测
npm run calibrate -- slo                    # 审计近期 SLO、canary 或 pi-worker 轨迹
.agents/skills/ops/scripts/fish.sh deploy   # 线上部署（部署前必须停鱼并离线压缩换页）
```
