# 鱼缸模型输入文本全面外置与防回流门禁实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将 `src/**/*.ts` 中所有仍硬编码在代码里、且会进入任意 LLM 输入的纯文本全部迁出，统一归口至 `prompt/`（以及豁免保留的 `agents/` 与 `src/tools/<name>/`），并新建基于 TypeScript AST + 棘轮允许表的全仓机械扫描门禁防止回流。

**Architecture:** 保留现行三处合法模型文案托管根（`prompt/` 纯 Markdown 禁 `.json`、`agents/` 独立子 Agent 与 Worker Schema、`src/tools/<name>/{TOOL.md,schema.json,messages.json}`）。在 `prompt/` 下新增 `prompt/guides/`（长指南）与 `prompt/frames/`（多行/单轮提示模板），并将原膨胀的单一 `prompt/messages.md` 拆分为 `prompt/messages/` 目录下的 6 个纯 Markdown 领域文件（5 个进模型：`round-input.md` / `style-hints.md` / `egress-errors.md` / `context-memory.md` / `subagents.md`；1 个不进模型：`human-commands.md`），由 `src/prompt/index.ts` 启动合并、跨文件重名拒启、禁止根级残留 `messages.md`；单行共享文案、任务帧字段标签与媒体占位符按领域归口至对应 `prompt/messages/*.md`（严禁含 `\n`）；工具专属回执与报错归口至各自 `src/tools/<name>/messages.json`（补建 `src/tools/dispatch/messages.json`，与中心表零撞车）；Worker 工具 Schema 唯一消费对应 `ToolManifest`（有主鱼/内部工具包者）或 `agents/worker/tools.json`（仅无独立工具包者，如 `image_search` / `fetch_image`）；只读容器侧 `src/sandbox/` 改为返回稳定英文机器码并由宿主侧 `sandbox-shared.ts` 按 `code` 映射托管文案（容器绝不挂载 `prompt/`）。代码侧彻底清除 `messages["key"] ?? "中文整句"` 双份兜底，改为严格单源读取，并新建 `test/helpers/literal-guard.ts` + `test/helpers/literal-guard.allow.json` + `test/no-embedded-prompts.test.ts` 拦截未来回流。

**Tech Stack:** TypeScript 5.9 (`tsc --noEmit`, `typescript` Compiler API for AST guard), Node.js `>=22.13` (`node:test`), `pi-durable`, 现有 `src/prompt/index.ts` / `src/tools/loader.ts` / `test/prompts.test.ts`。

**Spec:**
- 审计基线：[model-input-text-audit.md](file:///Users/leshi.zhy/.gemini/antigravity/brain/6fe0dc71-a8cd-4eae-91f4-794b832e10d8/model-input-text-audit.md)
- 既有契约：`AGENTS.md` §2、`prompt/README.md`、`docs/decisions/2026-11-04-model-input-templates.md`、`docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md`、`compose.yaml`（sandbox 容器只读隔离契约）
- 用户已拍板边界：`agents/` 与 `src/tools/<name>/{TOOL.md,schema.json,messages.json}` 豁免保留，不强行搬进 `prompt/`；`prompt/messages.md` 拆为 `prompt/messages/` 6 个按「是否进模型 × 领域」划分的 `.md` 文件；其余一切进入 LLM 输入的纯文本不得嵌在 `src/**/*.ts` 代码中。

## Global Constraints

1. **托管目录与单行硬规则**：`prompt/`（含子目录 `guides/`、`frames/`、`messages/`）严禁出现任何 `.json` 文件；`prompt/messages/*.md` 严格单行 `key: text`，跨文件重名 key 直接拒启，根级不得残留旧 `prompt/messages.md`；**含换行或 `\n` 语义的多行模板一律进入 `prompt/frames/*.md` 或 `prompt/guides/*.md`**，不准塞进 `prompt/messages/*.md`；路径唯一经 `src/paths.ts` 派生，`loadDefaultMessages` / `loadPromptText` 缓存键使用 `path.resolve(promptRoot)` 隔离，测试覆盖 `YUGANG_ROOT` 时须同步设 `PROMPT_ROOT`。
2. **模板严格替换与双向零死 key**：所有 `{{var}}` 经 `renderTemplate` 严格替换，缺变量直接抛错；`prompt/messages/*.md`、active 工具 `messages.json`、以及 22 个 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 内部包 `messages.json` 全部纳入零撞车、零空值、零死 key 机械校验。
3. **三类消息视图严格归属**（防止运行时缺 key）：
   - **主鱼中心视图**（`prompt/messages/*.md` 合并视图 + active 工具 `messages.json` 含 `dispatch`）：供主鱼会话、`src/qq/`、`src/channel/`、`src/fish/`、`src/compact.ts`、`src/memory/`、`src/slang/`、`src/external/news-*`、`src/app/`、独立无 `subagentMessages` 注入的底层模块（`src/media/`、`src/asr.ts`、`src/tools/characters.ts` 等），以及 `src/subagents/*/dispatch-tool.ts` 外层派单壳消费。
   - **子代理视图**（中心视图拷贝 + 22 个 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 的 `messages.json`）：经 `src/tools/loader.ts` 喂给 `dispatch` 派单链路内核，以及经 `worker-wiring-tools.ts` 的 `cachedPromptMeta` 合并喂给 Worker 内核；仅运行时确能拿到该视图的工具内核可将专属文案放入对应内部包 `messages.json`。
   - **无参透传原则**：凡已有 `messages` 或 `promptRoot` 入参的函数**必须透传**，禁止绕过入参调无参 `loadDefaultMessages()`（防渲染走 `options.promptRoot`、解析走默认 `PROMPT_ROOT` 的双根分裂）；无参 `loadDefaultMessages()` 仅限真正无注入的纯叶子模块（且绝不用于容器内 `src/sandbox/`）。
4. **容器隔离铁律**：`compose.yaml:139-169` 的 `sandbox` 服务仅挂载 `./var/sandbox` 与 `./config/sandbox:ro`，运行 `/app/src/sandbox/server.ts`，容器内无 `prompt/` 挂载；`src/sandbox/**` **严禁 import `src/prompt` 或 `src/paths`**，容器侧只返回稳定英文机器错误码（`code`），由宿主侧 `src/tools/sandbox-shared.ts` 按 `code` 映射到托管文案。
5. **协议定界符与锚点单源豁免口径**：纯语法协议定界符、双向解析锚点与英文机器状态码（`<untrusted_group_chat>`、`<untrusted_private_chat>`、`<untrusted_subagent_result>`、`<system-reminder kind="round|style">`、`[m:id]`、`> 消息起始` / `> 消息结束`、`[潜水]`、`[图片提示]`、`[本轮要求]`、`[身份锚点`、`[热梗参考]`、`[记忆参考]`、`prompt-guard.ts` 伪造标签正则与全角中和映射、英文机器码 `unknown_tool:` / `empty_summary:` / `max_steps_exceeded:` / `max_turns_exceeded:` / `model_missing:` / `dispatch_denied:` / `dispatch_task_required:` / `sandbox_unavailable:` 等）登记在显式协议白名单与 `prompt/README.md`；代码侧共用单一协议常量，测试强制断言 `prompt/messages.md` 对应模板以对应锚点开头；复合错误格式（如 `dispatch_denied:` + 中文说明）拆为 `${code}: ${requireMessage(messages, ...)}`。
6. **不改受保护裁判底盘与生产零 devDep 依赖**：机械门禁落在 `test/helpers/literal-guard.ts`、`test/helpers/literal-guard.allow.json` 与 `test/no-embedded-prompts.test.ts`（随 `npm test` 与 `npm run verify:gate` 自动执行），不触碰 `scripts/referee/`、`rules/`、`spec/architecture.json`，也不在 `src/` 引入 `typescript` 等 `devDependencies`。
7. **权威模板字节级零回归**：`test/model-input-templates.test.ts`（`2026-11-04` 14 场景）、`test/compact.test.ts`（保留终审 #8 机械降级 `TIME_HEADER_FALLBACK` 无中文不卡死换页）、`test/style-hint.test.ts` 必须全绿零漂移；原断言“传 `{}` 走硬编码中文兜底”的旧单测显式升级为“缺 key fail-fast”契约。
8. **必跑验证**：每个 Task 结束必跑定向测试 + `npm run typecheck`；最终全量验收必跑 `npm test`、`npm run typecheck`、`npm run prompts`、`npm run prompt:inspect -- --matrix --all-personas`、`npm run verify:fast`。

## Review Focus

1. **容器无 `prompt/` 挂载导致 sandbox sidecar 崩溃（C1）**：`src/sandbox/{server,workspace,fs-ops,policy}.ts` 运行在独立无仓根挂载容器内，任何对 `src/prompt` 或 `src/paths` 的导入都会导致容器启动 `ERR_MODULE_NOT_FOUND` 或 `ENOENT`。→ 锁定架构边界与静态禁止导入测试于 **Task 5**。
2. **生产路径传 `{}` 导致 `stripInlineImageHintOnly` 静默吞错回归（C2）**：`src/qq/round-input.ts:394-396` 原无 `messages` 参数且内部调用 `findChatBounds(lines, {})`，在 `src/app/rounds.ts:841-844` 的 `try/catch` 内一旦因缺 key 抛错会被吞成 warn 导致历史图提示剥离静默失效。→ 锁定必传 `messages` + `message_list_start/end` 入 `prompt/messages.md` + `{}` 抛错测试于 **Task 4**。
3. **旧单测把 `{}` 兜底当契约与本次目标冲突（C3）**：`test/prompt-guard.test.ts:632-657`、`test/group-member-meta.test.ts:581-589` 及约 30 处 `messages: {}` 测试需逐一审计，区分“验证 fail-fast 抛错”与“正常夹具显式传 `loadDefaultMessages()`”。→ 锁定盘点与改造于 **Task 4**。
4. **内部工具包死 key 腐烂与 `subagentMessages` 视图错配（S2/S7）**：`test/prompts.test.ts:548-559` 原未对 22 个内部包做死 key 校验，且误把主鱼中心消费的 key 放进内部包会运行时缺 key、误把中心已有 key 复制进 `dispatch/messages.json` 会触发 `mergeToolMessages` 启动撞车。→ 锁定内部包死 key 校验与全链路生产视图错误分支测试于 **Task 1 & Task 5**。
5. **AST 门禁在 3491 处合法中文中卡死或误放行模型文案（C4）**：仓库含大量合法中文数据表/配置校验/SQL/UA，门禁必须按 AST 节点精确区分语法排除、非模型文件域、行内注解 `// literal-guard: data|human|protocol` 与棘轮白名单 `test/helpers/literal-guard.allow.json`（0 未登记违规 + 0 过期条目，禁止把面向模型文案放进白名单）。→ 锁定正负例与棘轮单测于 **Task 6**。

---

## File Structure Overview

- **拆分重构的 `prompt/messages/` 目录（替代原单一 `prompt/messages.md`）**：
  - `prompt/messages/round-input.md`（进模型：消息行标签、引用/合集/图片/GIF 占位、窗口状态、时间锚点、`kind="round"` 护栏、零出口补跑、主动交流机会）
  - `prompt/messages/style-hints.md`（进模型：`kind="style"` 动态风格与表达尾注）
  - `prompt/messages/egress-errors.md`（进模型：`say_*` 出口策略拒发码、平台能力拒绝、工具超时）
  - `prompt/messages/context-memory.md`（进模型：换页剖面卡片、长期记忆/召回、特别关注头、热梗参考、表情包候选尾段）
  - `prompt/messages/subagents.md`（进模型：定时提醒到点、在途任务、子代理回注帧、统一上下文信封、独立子代理/Worker 任务帧与回报字段、新闻沙盒与交稿校验、`sbx_*` 沙盒码映射、底层媒体报错与回放 mock）
  - `prompt/messages/human-commands.md`（不进模型：全部 `/` 机械命令人类回执、`working_*` / `draw_stage_*` 稍等提示、新闻发群成品模板、`compact_fallback_log`）
  - Delete: `prompt/messages.md`
- **新建资产文件（`prompt/`）**：
  - `prompt/guides/draw-composition.md`：Anima 双人/遮挡构图速查手册（迁自 `src/tools/tags/guides.ts`）
  - `prompt/frames/vision-describe.md`：单轮识图 user prompt
  - `prompt/frames/model-probe.md`：模型健康探针 user prompt
  - `prompt/frames/worker-max-turns.md`：Worker 达最大工具轮数后的收尾指令
  - `prompt/frames/draw-edit-guidance.md`：画师子代理改图模式指令
  - `prompt/frames/draw-role-recall.md`：无角色卡本地 LoRA 兜底段模板
  - `prompt/frames/draw-history.md`：画图会话历史上下文块模板
  - `prompt/frames/news-sandbox-task.md`：新闻编辑沙盒模式任务模板
  - `prompt/frames/news-sandbox-index.md`：新闻编辑沙盒索引说明段模板
  - `prompt/frames/worker-meme-tags-section.md`：Worker `read_guide("meme")` 附带的一级情绪词表多行节模板（避免含 `\n` 进 `messages.md`）
- **新建工具文案文件（`src/tools/`）**：
  - `src/tools/dispatch/messages.json`：补齐唯一缺失 `messages.json` 的主鱼派单工具包（只放 dispatch 独有 key，不与 `prompt/messages.md` 重复）
- **新建测试门禁文件（`test/`）**：
  - `test/helpers/literal-guard.ts`：基于 TypeScript Compiler API 的 `src/` 模型输入硬编码字面量扫描器
  - `test/helpers/literal-guard.allow.json`：结构化节点级棘轮允许表（仅限合法 data/human/protocol 残余，只减不增）
  - `test/no-embedded-prompts.test.ts`：全仓门禁测试 + 棘轮防过期测试 + 扫描器正负例单测
- **核心修改文件**：
  - `src/prompt/index.ts`、`test/prompts.test.ts`、`prompt/messages.md`、`agents/worker/tools.json`、`prompt/README.md`、`AGENTS.md`
  - 任务 2–5 涉及的 `src/tools/`、`src/worker/`、`src/subagents/`、`src/external/`、`src/browser/`、`src/coding/`、`src/commands/`、`src/app/`、`src/qq/`、`src/channel/`、`src/fish/`、`src/compact.ts`、`src/memory/`、`src/slang/`、`src/inbound/`、`src/screenshot/`、`src/sandbox/`、`src/media/`、`src/model/probe.ts`、`src/asr.ts`、`src/zero-egress-nudge.ts`

---

### Task 1: Prompt 资产加载底座（`prompt/messages/` 6 文件拆分、`guides/`、`frames/`、`requireMessage` 与内部包死 key 校验）

**Depends on:** `none`

**Files:**
- Delete: `prompt/messages.md`
- Create: `prompt/messages/round-input.md`
- Create: `prompt/messages/style-hints.md`
- Create: `prompt/messages/egress-errors.md`
- Create: `prompt/messages/context-memory.md`
- Create: `prompt/messages/subagents.md`
- Create: `prompt/messages/human-commands.md`
- Create: `prompt/guides/draw-composition.md`
- Create: `prompt/frames/vision-describe.md`
- Create: `prompt/frames/model-probe.md`
- Create: `prompt/frames/worker-max-turns.md`
- Create: `prompt/frames/worker-meme-tags-section.md`
- Create: `prompt/frames/draw-edit-guidance.md`
- Create: `prompt/frames/draw-role-recall.md`
- Create: `prompt/frames/draw-history.md`
- Create: `prompt/frames/news-sandbox-task.md`
- Create: `prompt/frames/news-sandbox-index.md`
- Modify: `src/prompt/index.ts`
- Modify: `scripts/prompts.ts`
- Modify: `test/prompts.test.ts`
- Modify: `test/group-member-meta.test.ts`（L926 改读 `prompt/messages/round-input.md` 或 `loadPrompts(PROMPTS).messages`）
- Modify: `test/news-agent.test.ts`（L750 改读 `prompt/messages/human-commands.md` 或 `loadPrompts(PROMPTS).messages`）
- Modify: `test/watch-command.test.ts`（L277 改读 `prompt/messages/human-commands.md` + `context-memory.md` 或 `loadPrompts(PROMPTS).messages`）

**Interfaces:**
- Consumes: `PROMPT_ROOT` from `src/paths.ts`, `renderTemplate` / `parseMessageTable` / `auditPrompts` in `src/prompt/index.ts`
- Produces:
  - `PROMPT_MESSAGE_FILES = ["round-input.md", "style-hints.md", "egress-errors.md", "context-memory.md", "subagents.md", "human-commands.md"] as const`、`PROMPT_GUIDE_FILES`、`PROMPT_FRAME_FILES` in `src/prompt/index.ts`
  - `loadMessageDir(dir: string): Record<string, string>`（严格只允许 `PROMPT_MESSAGE_FILES` 内的 `.md` 文件，拒绝未知文件与 `.json`，拒绝跨文件重复 key 并报出两个文件名与行号；`loadPrompts` 同时拒绝根级残留旧 `prompt/messages.md`）
  - `PromptSet.guides?: Readonly<Record<PromptGuideKey, string>>` 与 `PromptSet.frames?: Readonly<Record<PromptFrameKey, string>>`（接口上标可选，保持测试/脚本字面构造 `PromptSet` 零破坏；`loadPrompts()` 运行时始终完整填充）
  - `loadPromptText(relPath: string, promptRoot?: string): string`（按 `path.resolve(promptRoot ?? PROMPT_ROOT)` 隔离缓存，文件缺失或空内容抛错）
  - `loadDefaultMessages(promptRoot?: string): Readonly<Record<string, string>>`（读取 `prompt/messages/` 合并表；仅 `resolve(promptRoot ?? PROMPT_ROOT) === resolve(PROMPT_ROOT)` 时命中缓存，自定义临时 `promptRoot` 现读不污染缓存，对齐 `cachedPromptMeta` 策略）
  - `requireMessage(messages: Readonly<Record<string, string>> | undefined, key: string, promptRoot?: string): string`（`messages !== undefined` 时严格要求 `Object.hasOwn(messages, key)` 且非空，缺 key（包括传入 `{}`）直接 `throw new Error(\`缺少文案 key：${key}\`)`；仅 `messages === undefined` 时回落 `loadDefaultMessages(promptRoot)`）
  - `renderPromptMessage(messages: Readonly<Record<string, string>> | undefined, key: string, vars: Record<string, string>, promptRoot?: string): string`
  - `test/prompts.test.ts` 中 `referencedMessageKeys(source)` 扩展识别 `requireMessage` / `renderPromptMessage` / `loadDefaultMessages`

- [ ] **Step 1: 编写失败单测**

在 `test/prompts.test.ts` 新增断言：
1. `loadPrompts(PROMPTS)` 完整加载 `messages/` 全部 6 个文件（key 集合与原 252 条完全等价、跨文件重名 key 抛错、未知文件或残留根级 `messages.md` 拒启）、`guides["draw-composition"]` 与 9 个 `frames`，且 `auditPrompts(PROMPTS)` 列出全部 `messages/*.md`、`guides/*.md` 与 `frames/*.md`；
2. `loadPromptText("frames/vision-describe.md", customRoot)` 在不同 `promptRoot` 下独立读取不串缓存，空文件/缺文件抛错；
3. `requireMessage({ foo: "bar" }, "foo") === "bar"`；`requireMessage({}, "message_group_header")` 与 `requireMessage({ foo: "bar" }, "missing")` 均抛 `/缺少文案 key/`；`requireMessage(undefined, "message_group_header") === "群里有新消息啦。"`；
4. `referencedMessageKeys` 识别 `requireMessage(m, "k1")`、`renderPromptMessage(m, "k2", {})`、`loadDefaultMessages()["k3"]`。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test test/prompts.test.ts`
Expected: FAIL（`prompt/messages/` 与新增符号尚未实现）

- [ ] **Step 3: 拆分 `prompt/messages.md` → `prompt/messages/*.md` 并创建 `prompt/guides/` 与 `prompt/frames/` 共 10 个纯 Markdown 文件**

1. 将原 `prompt/messages.md` 的 252 条 key 按「是否进模型 × 领域」一字不差迁移至 `prompt/messages/{round-input,style-hints,egress-errors,context-memory,subagents,human-commands}.md`，删除原 `prompt/messages.md`；
2. 逐字创建 10 个纯 Markdown 资产文件（变量占位严格 `{{var}}`，零 `.json`）：
   - `prompt/guides/draw-composition.md` ← `src/tools/tags/guides.ts:27-50`
   - `prompt/frames/vision-describe.md` ← `描述这张图`
   - `prompt/frames/model-probe.md` ← `只回复两个字：在的`
   - `prompt/frames/worker-max-turns.md` ← `src/worker/runner.ts:316`
   - `prompt/frames/worker-meme-tags-section.md` ← `## 一级情绪词表（prompt/meme-tags.md）\n{{tags}}`
   - `prompt/frames/draw-edit-guidance.md` ← `src/subagents/draw/index.ts:162`
   - `prompt/frames/draw-role-recall.md` ← `src/tools/draw/cloud-args.ts:202`（含 `{{items}}`）
   - `prompt/frames/draw-history.md` ← `src/tools/draw/cloud-args.ts:217`（含 `{{turns}}`）
   - `prompt/frames/news-sandbox-task.md` ← `src/external/news-sandbox.ts:219-240`
   - `prompt/frames/news-sandbox-index.md` ← `src/external/news-sandbox.ts:132-139`

- [ ] **Step 4: 实现 `src/prompt/index.ts` 底座，更新 `scripts/prompts.ts` 与 3 个直读盘单测**

- 在 `src/prompt/index.ts` 中实现 `loadMessageDir`、`loadPromptText`、`loadDefaultMessages`、`requireMessage`、`renderPromptMessage` 与 `auditPrompts` 登记；
- 更新 `scripts/prompts.ts` 的展示标签（`prompt/messages/`）以及直接 `readFileSync` 旧路径的 3 个测试（`test/group-member-meta.test.ts:926`、`test/news-agent.test.ts:750`、`test/watch-command.test.ts:277`）；
- 更新 `test/prompts.test.ts` 的 `referencedMessageKeys(source)` 以识别新 helper。

- [ ] **Step 5: 运行测试与类型检查验证通过**

Run: `node --test test/prompts.test.ts test/group-member-meta.test.ts test/news-agent.test.ts test/watch-command.test.ts test/model-input-templates.test.ts && npm run typecheck && npm run prompts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git1 add prompt/messages/ prompt/messages.md prompt/guides/ prompt/frames/ src/prompt/index.ts scripts/prompts.ts test/prompts.test.ts test/group-member-meta.test.ts test/news-agent.test.ts test/watch-command.test.ts
git1 commit -m "feat(prompt): 拆分 messages 领域目录并增加指南与任务帧托管底座"
```

---

### Task 2: P0 迁出——作画构图指南、单轮 LLM Prompt 与 Worker 工具 Schema / 回报帧

**Depends on:** `Task 1`

**Files:**
- Modify: `agents/worker/tools.json`
- Modify: `prompt/messages/subagents.md`
- Modify: `src/tools/tags/guides.ts`
- Modify: `src/tools/tags/tool.ts`
- Modify: `src/tools/tags/messages.json`
- Modify: `src/media/describe.ts`
- Modify: `src/coding/tools.ts`
- Modify: `src/model/probe.ts`
- Modify: `src/worker/runner.ts`
- Modify: `src/worker/guides.ts`
- Modify: `src/worker/blackbox-browser.ts`
- Modify: `src/worker/blackbox-draw.ts`
- Modify: `src/worker/tools.ts`
- Modify: `src/worker/image-tools.ts`
- Modify: `src/app/worker-wiring-tools.ts`
- Modify: `src/app/worker-wiring-runtime.ts`
- Test: `test/prompts.test.ts`, `test/worker-tools.test.ts`, `test/tags*.test.ts`

**Interfaces:**
- Consumes: `loadPromptText`, `requireMessage`, `renderPromptMessage`, `loadAgentBundle` from `src/prompt/index.ts`; `ToolManifest` from `src/tools/types.ts`
- Produces:
  - Worker 侧**双源清零原则**：已有工具包者（`look`、`meme_add`、`recall_messages`、`screenshot_messages`、`remind`）唯一从对应 `ToolManifest`（`TOOL.md` + `schema.json`）读取 description 与 parameters，**不**在 `agents/worker/tools.json` 重复声明；无独立工具包的 Worker 专属工具（`read_guide`、`browser_browse`、`generate_image`、`saucenao`、`meme_search`、`meme_list`、`meme_inbox_scan`、`meme_remove`、`magnet_download`、`http_download`、`image_search`、`fetch_image`）唯一从 `agents/worker/tools.json` 读取（清理或核实无实现的悬空条目 `meme_update`）；
  - `lookupGuide(keyword: string, promptRoot?: string): string | null` 读取 `prompt/guides/draw-composition.md`。

- [ ] **Step 1: 编写失败单测**

新增/扩展断言：
1. `lookupGuide("双人", customPromptRoot)` 返回 `customPromptRoot/guides/draw-composition.md` 正文；
2. `agents/worker/tools.json` 包含 `image_search` 与 `fetch_image`（不含与 `TOOL.md` 重复的 `meme_add` / `look`），且 `buildWorkerToolset` 产出的所有工具 `description` 与 `parameters` 逐字来自 `agents/worker/tools.json` 或对应 `ToolManifest`；
3. `src/worker/runner.ts` 超轮收尾 user message 逐字等于 `loadPromptText("frames/worker-max-turns.md")`。

- [ ] **Step 2: 运行定向测试确认失败**

Run: `node --test test/prompts.test.ts test/worker*.test.ts test/tags*.test.ts`
Expected: FAIL

- [ ] **Step 3: 迁出指南、单轮 Prompt 与 Worker 工具 Schema/观测文案**

1. `src/tools/tags/guides.ts`：删掉 900 字 `COMPOSITION_GUIDE`，改调 `loadPromptText("guides/draw-composition.md", promptRoot)`；`src/tools/tags/tool.ts:129,164` 迁入 `src/tools/tags/messages.json`（`tags_parts_with_shoes`、`tags_parts_basic`）。
2. `src/media/describe.ts:74`、`src/coding/tools.ts:333` 改读 `loadPromptText("frames/vision-describe.md")`；`src/model/probe.ts:42` 改读 `loadPromptText("frames/model-probe.md")`。
3. `agents/worker/tools.json`：新增 `image_search`、`fetch_image` 完整 tool spec；核实 `meme_update` 若无生产实现且无测试强绑定则移除（否则在注释/测试中显式说明）。
4. `src/worker/{guides,blackbox-browser,blackbox-draw,tools,image-tools}.ts` 与 `src/app/worker-wiring-tools.ts`：
   - 统一经 `workerToolSpec(specs, name)` 从 `agents/worker/tools.json` 取 `read_guide`、`browser_browse`、`generate_image`、`image_search`、`fetch_image` 及 stub 表情工具的 description/parameters；
   - `look`（含 `src/worker/image-tools.ts:393-396`）、`meme_add`、`recall_messages`、`screenshot_messages`、`remind` 一律从 `manifestByName.get(name)` 取 `manifest.description` 与 `manifest.parameters`；
   - `src/app/worker-wiring-tools.ts:285` 的 `?? "screenshot_messages_disabled"` 改由 `requireMessage` 读取 `src/tools/screenshot_messages/messages.json`（或中心视图对应 key）；
   - `src/worker/guides.ts:49` 改用 `renderTemplate(loadPromptText("frames/worker-meme-tags-section.md", promptRoot), { tags })`；
   - `src/worker/blackbox-draw.ts:70`、`src/worker/image-tools.ts:104-121`、`src/app/worker-wiring-runtime.ts:103-114` 的返回/观测文案迁入 `prompt/messages/subagents.md`（`worker_*` / `image_search_*`）；
   - `src/worker/runner.ts:316` 改读 `loadPromptText("frames/worker-max-turns.md")`。

- [ ] **Step 4: 运行定向测试与类型/提示词校验**

Run: `node --test test/prompts.test.ts test/worker*.test.ts test/tags*.test.ts test/draw*.test.ts && npm run typecheck && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add agents/worker/tools.json prompt/messages/subagents.md src/tools/tags/ src/media/describe.ts src/coding/tools.ts src/model/probe.ts src/worker/ src/app/worker-wiring-tools.ts src/app/worker-wiring-runtime.ts test/
git1 commit -m "refactor(prompt): 迁出作画指南、单轮提示词与 Worker 工具文案"
```

---

### Task 3: P0 迁出——独立子代理任务帧、上下文信封、新闻沙盒与交稿校验

**Depends on:** `Task 2`

**Files:**
- Modify: `prompt/messages/subagents.md`
- Modify: `src/tools/draw/messages.json`
- Modify: `src/subagents/context-envelope.ts`
- Modify: `src/subagents/draw/index.ts`
- Modify: `src/subagents/draw/tools.ts`
- Modify: `src/tools/draw/cloud-args.ts`
- Modify: `src/tools/draw/local-llm.ts`
- Modify: `src/tools/draw/character-cards.ts`
- Modify: `src/tools/characters.ts`
- Modify: `src/external/news-sandbox.ts`
- Modify: `src/external/news-broadcast.ts`
- Modify: `src/subagents/eh/index.ts`
- Modify: `src/subagents/research/index.ts`
- Modify: `src/subagents/research/tools.ts`
- Modify: `src/subagents/meme-ingest/index.ts`
- Modify: `src/subagents/download/index.ts`
- Modify: `src/browser/agent.ts`
- Modify: `src/coding/runner.ts`
- Modify: `src/coding/tools.ts`
- Modify: `src/commands/coding.ts`
- Modify: `src/commands/download-input.ts`
- Modify: `src/app/replay-tool-policy.ts`
- Test: 对应子代理 / news / draw / coding / browser / replay 单测

**Interfaces:**
- Consumes: `loadPromptText`, `requireMessage`, `renderPromptMessage` from `src/prompt/index.ts`
- Produces:
  - 全部子代理 user task frame、结果回报帧、上下文信封、`validateNewsDigest` 错误文案与回放 mock 全部外置；有 `messages` / `promptRoot` 入参处一律透传，遵循 Global Constraint 3 的视图归属表

- [ ] **Step 1: 补充渲染快照与自定义 `promptRoot` 响应测试**

锁定 `renderContextEnvelopeBlock`、`buildNewsSandboxTask`、`validateNewsDigest`、`buildDrawHistoryBlock` 等改前改后逐字一致，并断言修改临时 `promptRoot` 中的 `frames/news-sandbox-task.md` / `frames/draw-edit-guidance.md` 时输出随之变化。

- [ ] **Step 2: 运行定向测试确认新测试失败**

Run: `node --test test/news*.test.ts test/draw*.test.ts test/subagent*.test.ts test/browser*.test.ts test/coding*.test.ts test/download*.test.ts test/eh*.test.ts test/meme-ingest*.test.ts`
Expected: 新 `promptRoot` 测试 FAIL。

- [ ] **Step 3: 按视图归属表迁出全部子代理任务帧与新闻/画图/回放文案**

严格遵守 Global Constraint 1（含 `\n` 不进 `messages.md`，用多行模板或行列表 `join("\n")` 组合）与 Global Constraint 3（视图归属）：
1. **统一上下文信封**（`src/subagents/context-envelope.ts`）→ `prompt/messages/subagents.md`（`envelope_*`）。
2. **Draw 链路**：
   - `src/subagents/draw/index.ts`：改图指令读 `prompt/frames/draw-edit-guidance.md`；任务帧单行标签与底模提示（`画图任务`、`模式：`、`参考图：`、`比例：`、`要求：`、`【底模写法提示】…`）→ 能拿 `subagentMessages` 者入 `src/tools/draw/messages.json`（无注入独立路径走 `prompt/messages/subagents.md`，不混用）。
   - `src/tools/draw/cloud-args.ts`：读 `prompt/frames/draw-role-recall.md`、`prompt/frames/draw-history.md`，单行轮次/条目模板放 `prompt/messages/subagents.md`（因 `cloud-args.ts` 纯函数无 `subagentMessages` 入参，或新增可选 `messages` 透传）。
   - `src/tools/draw/local-llm.ts`（含 L442/L452 英文报错、L172-221 能力标签、L596-597、L1027-1033）、`src/tools/draw/character-cards.ts:214-249`、`src/tools/characters.ts:373,380`、`src/subagents/draw/tools.ts:491-548`：统一按调用链可达视图归口（`deps.prompts.messages` 可达处入 `src/tools/draw/messages.json`，独立函数入 `prompt/messages/subagents.md`）。
3. **News 链路**（无 `subagentMessages`，统一归 `prompt/frames/` + `prompt/messages/subagents.md`）：
   - `src/external/news-sandbox.ts`：读 `prompt/frames/news-sandbox-task.md` 与 `prompt/frames/news-sandbox-index.md`，单行字段头（`news_sandbox_*`）入 `prompt/messages/subagents.md`。
   - `src/external/news-broadcast.ts`：`news_day_header_prefix`、`news_date_unknown`、`news_priority_hint` 及 `validateNewsDigest` 全部 ~15 条 `news_validate_*` 入 `prompt/messages/subagents.md`。
4. **EH / Research / Meme-Ingest / Download / Browser / Coding / Replay** → `prompt/messages/subagents.md`（前缀 `subagent_eh_*`、`subagent_research_*`、`subagent_meme_*`、`subagent_download_*`、`subagent_browser_*`、`subagent_coding_*`、`replay_mock_*`；注意多行段落用 `lines.push(...)` + `.join("\n")` 拼装，单条 key 绝不含换行）。

- [ ] **Step 4: 运行全套相关测试与提示词/类型校验**

Run: `node --test test/prompts.test.ts test/news*.test.ts test/draw*.test.ts test/subagent*.test.ts test/browser*.test.ts test/coding*.test.ts test/download*.test.ts test/eh*.test.ts test/meme-ingest*.test.ts test/model-input-templates.test.ts && npm run typecheck && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add prompt/messages/subagents.md src/tools/draw/messages.json src/subagents/ src/tools/draw/ src/tools/characters.ts src/external/news-sandbox.ts src/external/news-broadcast.ts src/browser/agent.ts src/coding/ src/commands/coding.ts src/commands/download-input.ts src/app/replay-tool-policy.ts test/
git1 commit -m "refactor(prompt): 迁出独立子代理任务帧与新闻沙盒校验文案"
```

---

### Task 4: P1 & P3 清除——主会话输入链零 `??` 兜底、协议锚点单源、换页/记忆/热梗与媒体占位符收口

**Depends on:** `Task 3`

**Files:**
- Modify: `prompt/messages/round-input.md`
- Modify: `prompt/messages/context-memory.md`
- Modify: `prompt/messages/subagents.md`
- Modify: `src/qq/round-input.ts`
- Modify: `src/app/rounds.ts`（L843 为 `stripInlineImageHintOnly` 传入 `fish.prompts.messages`）
- Modify: `src/channel/model-input.ts`
- Modify: `src/channel/group-presence.ts`
- Modify: `src/tools/remind/task.ts`
- Modify: `src/worker/kernels.ts`
- Modify: `src/app/async-jobs.ts`
- Modify: `src/fish/extension.ts`
- Modify: `src/fish/group.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/compact.ts`
- Modify: `src/zero-egress-nudge.ts`
- Modify: `src/memory/render.ts`
- Modify: `src/memory/known.ts`
- Modify: `src/memory/scope.ts`
- Modify: `src/slang/moegirl.ts`
- Modify: `src/qq/onebot-parse.ts`
- Modify: `src/qq/onebot.ts`
- Modify: `src/qq/round-images.ts`
- Modify: `src/inbound/pipeline.ts`
- Modify: `src/screenshot/faces.ts`
- Modify: `src/screenshot/fetch-messages.ts`
- Modify: `src/screenshot/group-name.ts`
- Modify: `src/subagents/runner.ts`
- Modify: `src/tools/types.ts`
- Modify: `test/prompt-guard.test.ts`、`test/group-member-meta.test.ts`、`test/round-image-strip.test.ts` 及盘点出的其余传 `messages: {}` 单测

**Interfaces:**
- Consumes: `requireMessage`, `renderPromptMessage`, `loadDefaultMessages` from `src/prompt/index.ts`
- Produces:
  - `stripInlineImageHintOnly(content: string, messages: MessageTable): string`（必传 `messages`，不再内部硬传 `{}`）
  - 统一协议锚点常量（`[潜水]`、`[图片提示]`、`[本轮要求]`、`[身份锚点`、`> 消息起始`、`> 消息结束`、`[热梗参考]`、`[记忆参考]`），渲染与解析共用且与 `prompt/messages.md` 对齐
  - `compact.ts:798-800` 回读正则由 `prompt/messages.md` 的状态词动态转义构造（同时保留 `TIME_HEADER_FALLBACK` 无中文机械降级，守住终审 #8）

- [ ] **Step 1: 盘点 `test/` 中全部 `messages: {}` 用例并编写/更新失败测试（落位 C2、C3、S4、S5）**

1. 先执行 `grep -rn "messages:\s*{}" test/`（及 `renderMessageLine.*{}`、`stripInlineImageHintOnly(`），逐条记录并分类：
   - 显式测试旧 `DEFAULT_*` 兜底契约的两处：`test/prompt-guard.test.ts:632-657` 与 `test/group-member-meta.test.ts:581-589` → 明确改写为 `assert.throws(..., /缺少文案 key/)` 断言（废除源码双份中文兜底契约）；
   - `test/round-image-strip.test.ts`（含 L562-563/650-651/706/721）→ 同步 `stripInlineImageHintOnly(content, messages)` 必传签名并补测传入 `{}` 时抛 `/缺少文案 key/`；
   - 其余构造正常渲染夹具偷懒传 `{}` 的用例 → 显式改传 `loadDefaultMessages()`。
2. 新增协议锚点一致性断言：校验 `prompt/messages.md` 对应文案与共享协议锚点（`[本轮要求]`、`[潜水]`、`message_list_start/end`、`memory_ref_header` 等）完全匹配，且 `compact.ts` 的渲染与 `extractPreviousProfile` 回读在自定义状态词下仍闭环。

- [ ] **Step 2: 运行定向测试确认失败**

Run: `node --test test/model-input-templates.test.ts test/prompt-guard.test.ts test/group-member-meta.test.ts test/compact.test.ts test/style-hint.test.ts test/round-image-strip.test.ts`
Expected: 新增 fail-fast / 签名校验测试 FAIL。

- [ ] **Step 3: 清除全部 P1 `??` 兜底并迁出 P3 自然语言标签与媒体占位符**

1. **P1 彻底清零**：
   - `prompt/messages/round-input.md` 补入 `message_list_start: > 消息起始`、`message_list_end: > 消息结束`、`persona_current_fallback: 当前人格`；
   - `src/qq/round-input.ts`：删除 `DEFAULT_INLINE_IMAGE_HINT`、`DEFAULT_EXTERNAL_LINK_HINT`、`DEFAULT_FORWARD_ATTACHMENT_HINT`、`DEFAULT_GROUP_SELF_GATE_HINT`、`DEFAULT_IDENTITY_ANCHOR` 及全部 `??` 中文兜底；`stripInlineImageHintOnly(content, messages)` 改为必传 `messages`（同步 `src/app/rounds.ts:841-844` 传入 `fish.prompts.messages`）；`图片：` / `外链：` / `合集：` / `自由旁听：` 去重/剥离前缀从对应 `messages` 首个全角冒号前派生；
   - `src/channel/model-input.ts`：删除 `MESSAGE_LIST_START`/`MESSAGE_LIST_END` 外的全部 ~25 处 `?? "中文"` 兜底，统一走 `requireMessage` / `renderPromptMessage`（`findChatBounds` 读 `requireMessage(messages, "message_list_start/end")`）；
   - `src/tools/remind/task.ts:276-291`、`src/worker/kernels.ts:232-342`、`src/app/async-jobs.ts:491` 清除全部 `??` 中文模板。
2. **P3 系统拼接、存在感、换页/记忆/热梗与媒体占位符**：
   - `src/fish/{extension,group,tool-surface}.ts`、`src/tools/types.ts:396`、`src/channel/group-presence.ts:53-56` → 归入 `prompt/messages/round-input.md`（系统拼接/存在感/默认称呼）或 `context-memory.md`（已有 `messages` 处透传）；
   - `src/compact.ts` & `src/zero-egress-nudge.ts`：状态词/说话人前缀/媒体兜底入 `prompt/messages/context-memory.md`，`compact.ts:798-800` 回读正则由 `messages` 状态词动态转义构造；`[潜水]` 共享单一协议常量并在测试中锁定与 `prompt/messages/round-input.md` 一致；保留 `TIME_HEADER_FALLBACK` 无中文降级；
   - `src/memory/{render,known}.ts`、`src/slang/moegirl.ts` → `prompt/messages/context-memory.md`；`src/qq/{onebot-parse,onebot,round-images}.ts`、`src/inbound/pipeline.ts`、`src/screenshot/{faces,fetch-messages,group-name}.ts`（保留 `faces.ts` QQ 表情映射真源数据表，只迁出占位模板）→ `prompt/messages/round-input.md`；`src/subagents/runner.ts`（`[图片 $1]` / `[本拍附图]`）→ `prompt/messages/subagents.md`。凡有 `messages` 入参处一律透传，纯无注入叶子模块用 `loadDefaultMessages()`。

- [ ] **Step 4: 运行全量核心回归测试与类型检查**

Run: `node --test test/prompts.test.ts test/model-input-templates.test.ts test/prompt-guard.test.ts test/group-member-meta.test.ts test/compact.test.ts test/style-hint.test.ts test/round-image-strip.test.ts test/memory*.test.ts test/slang*.test.ts test/onebot*.test.ts test/screenshot*.test.ts && npm run typecheck && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add prompt/messages/ src/qq/ src/app/rounds.ts src/app/async-jobs.ts src/channel/ src/tools/remind/task.ts src/tools/types.ts src/worker/kernels.ts src/fish/ src/compact.ts src/zero-egress-nudge.ts src/memory/ src/slang/moegirl.ts src/inbound/pipeline.ts src/screenshot/ src/subagents/runner.ts test/
git1 commit -m "refactor(prompt): 清除主会话输入冗余兜底并统一托管结构标签与媒体占位符"
```

---

### Task 5: P2 归口——补建 `dispatch/messages.json`、容器码映射与全部工具包回执收口

**Depends on:** `Task 4`

**Files:**
- Create: `src/tools/dispatch/messages.json`
- Modify: `prompt/messages/subagents.md`（多工具共享的 `sbx_*` 沙盒码映射与无 `subagentMessages` 底层媒体/下载/ASR 报错，避开历史 `sandbox_*` 工具名）
- Modify: `prompt/messages/egress-errors.md`（若需补充共享出口/工具错误）
- Modify: `src/tools/dispatch/tool.ts`
- Modify: `src/tools/sandbox-shared.ts` + `src/tools/{read,write,edit,grep,bash}/messages.json`
- Modify: `src/sandbox/{client,fs-ops,policy,server,workspace}.ts`（容器侧改返英文机器码，零 `prompt` 导入）
- Modify: `src/tools/eh_browse/{tool,parser,eh-http,zip}.ts` + `src/tools/eh_browse/messages.json` + `src/subagents/eh/tools.ts`
- Modify: `src/tools/{search,browser,look,meme,slang_lookup,video,x_search,bili_search,config,say_meme,say_media,remind}/` 各自 `tool.ts` 与 `messages.json`
- Modify: `src/tools/meme_import/shared.ts` + `src/tools/meme_import/messages.json`
- Modify: `src/subagents/{meme-ingest,download}/tools.ts`
- Modify: `src/media/draw-remote/{gemini,gpt,wan,index}.ts`、`src/media/{describe,video-audio}.ts`、`src/asr.ts`
- Test: `test/tools.test.ts`、`test/prompts.test.ts`、`test/sandbox*.test.ts`、`test/dispatch*.test.ts`

**Interfaces:**
- Consumes: `requireMessage`, `renderPromptMessage`, `loadDefaultMessages` from `src/prompt/index.ts`; `mergeToolMessages` from `src/tools/loader.ts`
- Produces:
  - 全部 31 个工具包 100% 具备 `messages.json`（含 `src/tools/dispatch/messages.json`），且**中心视图 + 22 个内部工具包全部纳入零死 key 与零撞车校验**；
  - 容器侧 `src/sandbox/**` 静态禁止导入 `src/prompt` / `src/paths`，错误以稳定英文 `code`（`bad_path` / `not_found` / `symlink_blocked` / `is_directory` / `not_regular_file` / `size_exceeded` / `bad_args` / `auth_failed` 等）返回，宿主 `sandbox-shared.ts` 映射为 `sbx_*` 托管文案。

- [ ] **Step 1: 编写失败单测（覆盖 31 包 `messages.json` 齐全、容器零 `prompt` 导入、内部包死 key 校验、生产视图错误分支无 `缺少文案 key`）**

在 `test/tools.test.ts` 与 `test/prompts.test.ts` 新增断言：
1. 枚举 `src/tools/*/` 全部 31 个工具包，每个均含合法非空 `messages.json`；
2. 静态检查 `src/sandbox/**/*.ts` 的 import 语句，断言零引用 `src/prompt` 与 `src/paths`；
3. 扩展 `test/prompts.test.ts` 死 key 检查覆盖 22 个 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 内部包的 `messages.json`；
4. 用生产 `loadToolSurface` 产出的真实中心/子代理视图，调用 `dispatch` 各分支（`list`/`cancel`/`run` 缺参/拒绝/忙/失败）与 `sandbox-shared` 各错误码分支，断言零 `缺少文案 key`。

- [ ] **Step 2: 运行定向测试验证失败**

Run: `node --test test/tools.test.ts test/prompts.test.ts test/dispatch*.test.ts test/sandbox*.test.ts`
Expected: FAIL

- [ ] **Step 3: 落地 `dispatch/messages.json`、容器码映射与全部工具包回执收口**

1. **新建 `src/tools/dispatch/messages.json`**：把 `src/tools/dispatch/tool.ts` 全部回执迁入；复合错误拆成 `${code}: ${requireMessage(messages, "...")}`（如 `dispatch_denied: ${requireMessage(messages, "dispatch_denied_session")}`）；若中心 `prompt/messages/*.md` 已有同名 dispatch key 则**移动而非复制**，防 `mergeToolMessages` 撞车。
2. **沙盒容器隔离改造（C1 + S7 + M2）**：
   - `src/sandbox/{server,workspace,fs-ops,policy}.ts`：所有对客户端返回的报错携带稳定英文 `code` + 中性参数（如路径/数字），绝不 import `src/prompt` 或 `src/paths`；
   - `src/tools/sandbox-shared.ts`：复用五件套既有 `<op>_unavailable` / `<op>_failed` key 并清掉所有 `??` 中文兜底；共用的沙盒返回头、空结果、截断及 `err.code` 映射文案迁入 `prompt/messages/subagents.md`，统一使用 **`sbx_*` 前缀**（避开 `test/prompts.test.ts` 禁止残留的旧 `sandbox_*` 工具名）；`src/sandbox/client.ts` 宿主 HTTP 错误同走 `sbx_*`。
3. **其余工具包与底层媒体模块归口**：
   - 能拿到 `fish.prompts.messages` / `subagentMessages` 的各工具包（`eh_browse`、`search`、`browser`、`look`、`meme`、`meme_import`、`slang_lookup`、`video`、`x_search`、`bili_search`、`config`、`say_meme`、`say_media`、`remind`、`subagents/{eh,meme-ingest,download}/tools.ts`）逐一归入各自 `messages.json` 或（多处共用时）`prompt/messages/subagents.md` / `egress-errors.md`，清掉所有 `?? "中文"` 与直写报错；
   - 无 `subagentMessages` 注入的独立底层模块（`src/media/draw-remote/{gemini,gpt,wan,index}.ts`、`src/media/{describe,video-audio}.ts`、`src/asr.ts`）统一归入 `prompt/messages/subagents.md`，经 `renderPromptMessage(undefined, ...)` 消费。

- [ ] **Step 4: 运行全量单测、类型检查与提示词审计**

Run: `npm test && npm run typecheck && npm run prompts`
Expected: 全量单测 PASS（中心 + 22 个内部包均 0 死 key、0 撞车、0 `缺少文案 key`）。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/ prompt/messages/ src/sandbox/ src/subagents/ src/media/ src/asr.ts test/
git1 commit -m "refactor(tools): 补全 dispatch 与全部工具包回执文案托管及沙盒容器解耦"
```

---

### Task 6: 新建 TypeScript AST + 棘轮防回流门禁并同步文档

**Depends on:** `Task 2`, `Task 3`, `Task 4`, `Task 5`

**Files:**
- Create: `test/helpers/literal-guard.ts`
- Create: `test/helpers/literal-guard.allow.json`
- Create: `test/no-embedded-prompts.test.ts`
- Modify: `prompt/README.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: `typescript` Compiler API (`ts.createSourceFile`, `ts.ScriptTarget.Latest`)
- Produces:
  - `scanEmbeddedPromptLiterals(srcRoot: string, options?: LiteralGuardOptions): LiteralGuardReport`
  - `scanSourceTextForEmbeddedPrompts(relPath: string, sourceText: string, options?: LiteralGuardOptions): LiteralViolation[]`
  - `test/helpers/literal-guard.allow.json`：按 `{ file, sha1, category: "data" | "human" | "protocol", reason, preview }` 记录与模型文案同文件或非模型域中必然合法的数据/词表/人类面字面量，强制执行 **0 未登记违规 + 0 过期条目** 的棘轮门禁

- [ ] **Step 1: 编写失败测试 `test/no-embedded-prompts.test.ts`**

覆盖以下 4 组断言：
1. **合成负例（必拦截）**：
   - 字符串字面量含 ≥2 个汉字（如 `"请分析这张图"`、`"未找到结果"`）→ 报错并给精确 `file:line`；
   - `NoSubstitutionTemplateLiteral` 与 `TemplateExpression` 分段含 ≥2 个汉字（如 `` `状态：${x}` ``）→ 报错；
   - 长度 ≥60 字符且含 ≥8 个英文词的自然语言指令（如 `"prompt must contain complete English Danbooru tags..."`）→ 报错；
2. **合成正例（不误报）**：
   - 注释、`import`/`export` 路径、正则字面量、`new RegExp(...)`、SQL/PRAGMA 语句、HTTP URL / User-Agent 串、`console.*` / `log(` / `logger.*` 调用参数 → 0 违规；
   - 含行内注解 `// literal-guard: data|human|protocol <理由>` 的合法词表/常量（如 `WEEKDAYS`、`GUIDE_TOPICS`）→ 0 违规；
   - 登记在 `EXEMPT_NON_MODEL_FILES` 中的纯非模型文件（如 `src/records/*`、`src/sandbox/{server,workspace,fs-ops,policy}.ts`）→ 0 违规；
3. **棘轮防过期断言**：`test/helpers/literal-guard.allow.json` 中每条记录都必须在当前 `src/` 真实命中（存在任何未命中的过期条目即失败），且 `category` 仅允许 `"data" | "human" | "protocol"`（严禁出现面向模型提示词）；
4. **全仓门禁断言**：对真实 `src/` 执行 `scanEmbeddedPromptLiterals(SRC_ROOT)`，断言 `unallowedViolations.length === 0` 且 `staleAllowEntries.length === 0`。

- [ ] **Step 2: 运行测试验证失败**

Run: `node --test test/no-embedded-prompts.test.ts`
Expected: FAIL（`test/helpers/literal-guard.ts` 尚未创建）

- [ ] **Step 3: 实现 `test/helpers/literal-guard.ts`、完成剩余全仓清查并生成最小 `literal-guard.allow.json`**

1. 基于 `ts.createSourceFile` 实现 AST 扫描器：
   - 语法层排除：注释、`ImportDeclaration`/`ExportDeclaration`、`RegExpLiteral`、`new RegExp(...)`、SQL/PRAGMA 特征串、URL / `Mozilla/5.0` UA 串、显式日志调用；
   - 文件级 `EXEMPT_NON_MODEL_FILES`（纯非模型文件，逐项附理由：`src/prompt/*`、`src/records/*`、`src/lib/*`、`src/model/{config-schema,config,models,quota,fallback}.ts`、`src/browser/login-sync.ts`、`src/tools/{loader,manifest}.ts`、`src/egress/{policy,rhetoric,style-hint}.ts`、`src/commands/{admin,help,watch,screenshot,worker}.ts` 等纯人类直发回执、`src/app/{lifecycle,emit}.ts`、`src/sandbox/{server,workspace,fs-ops,policy}.ts` 容器隔离侧、`src/screenshot/faces.ts` QQ 表情真源词典等）；
   - 节点级豁免：支持 `// literal-guard: data|human|protocol <理由>`（用于同文件内的 `WEEKDAYS`、`GUIDE_TOPICS`、`LOW_SIGNAL_FILLERS`、`prompt-guard.ts` 中和表等）与 `test/helpers/literal-guard.allow.json` 棘轮白名单；
2. 跑通全仓扫描，逐条审查每一项命中：
   - **凡属 Task 2–5 漏网的模型输入文本**：必须就地迁出到 `prompt/` 或工具 `messages.json`，**绝不写入 `allow.json`**；
   - **确属纯数据词表 / 人类配置校验 / 协议锚点**：加行内 `// literal-guard:` 注解或记入 `allow.json`（每条带精确分类与原因），压到 `unallowedViolations === 0` 且 `staleAllowEntries === 0`。

- [ ] **Step 4: 同步文档 `prompt/README.md` 与 `AGENTS.md`**

- 更新 `prompt/README.md`：记录 `prompt/messages/` 6 文件领域拆分（进模型 5 文件 + 人类回执 `human-commands.md`）、新增 `prompt/guides/`、`prompt/frames/` 目录及单行 `messages/*.md` 规则；将原过期的“≥12 汉字扫描”说明更正为**本次新建落地的 TS AST + 棘轮门禁**（`test/helpers/literal-guard.ts` + `test/no-embedded-prompts.test.ts`），并列明豁免的协议定界符与容器隔离边界；
- 核对并微调 `AGENTS.md` §2（严格保持 ≤12 KB），同步 `prompt/messages/`、`prompt/guides/`、`prompt/frames/` 与 AST 门禁说明。

- [ ] **Step 5: 运行全量验收门禁**

Run:
```bash
npm test && npm run typecheck && npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run verify:fast
```
Expected: 全部 0 报错通过，`test/no-embedded-prompts.test.ts` 报告 0 未登记违规、0 过期允许项，`AGENTS.md` 体积 ≤12 KB。

- [ ] **Step 6: Commit**

```bash
git1 add test/helpers/literal-guard.ts test/helpers/literal-guard.allow.json test/no-embedded-prompts.test.ts prompt/README.md AGENTS.md
git1 commit -m "test(prompt): 新建模型输入硬编码 AST 棘轮门禁并同步文档"
```

---

## Execution & Parallelism Notes

- **依赖拓扑**：`Task 1` → `Task 2` → `Task 3` → `Task 4` → `Task 5` → `Task 6`（Task 2–5 均涉及更新 `prompt/messages.md` 且受 `test/prompts.test.ts` 零死 key 与零撞车守卫约束，**推荐采用串行执行**，每步绿色提交，避免合并冲突与死 key 交叉报错）。
- **分支与工作区**：执行前须在独立 feature 分支或独立 `git worktree` 中开工，严禁在主分支直接改动。

## Stage ① Independent Plan Review Log

- **Reviewer**: `pi-worker` (`tier: "heavy"`, `readOnly: true`, model `zai-coding-cn/glm-5.4`, taskId `01c75b81-bab1-4ab6-a1ed-1dc7befbf069`)
- **初审结论**: `Blocked`（检出 4 项 Critical：C1–C4；7 项 Suggestion：S1–S7；5 项 Minor：M1–M5）
- **修订采纳情况（全部闭环，零未决 Critical）**：
  - **C1（已采纳）**：`src/sandbox/` 容器侧改返稳定英文机器码，宿主 `sandbox-shared.ts` 按 `code` 映射 `sbx_*` 托管文案，并补静态禁导入 `src/prompt`/`src/paths` 单测；
  - **C2（已采纳）**：`stripInlineImageHintOnly(content, messages)` 改为必传 `messages`（`src/app/rounds.ts:843` 传 `fish.prompts.messages`），`message_list_start/end` 正式入 `prompt/messages.md`；
  - **C3（已采纳）**：显式改写 `test/prompt-guard.test.ts:632-657` 与 `test/group-member-meta.test.ts:581-589` 为 fail-fast 抛错断言，并要求全量盘点 `test/` 约 30 处 `messages: {}`；
  - **C4（已采纳）**：Task 6 升级为 AST 语法排除 + 文件级非模型域 + 行内 `// literal-guard: data|human|protocol` + `test/helpers/literal-guard.allow.json` 只减不增棘轮门禁；
  - **S1–S7 & M1–M5（全部采纳）**：补齐 Worker `look` 与 `TOOL.md` 单源去重、新增三类视图归属表与 22 个内部包死 key 校验、透传优先避免双根分裂、协议锚点单源校验、`compact.ts` 动态回读正则与复合错误拆解、`messages.md` 禁换行硬规则、复用五件套既有 key 与 `sbx_*` 前缀、`prompt/README.md` 标明门禁为新建补齐。
