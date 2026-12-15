# 独立画图 Agent (`agents/`) 与机械命令 (`src/commands/`) 目录重组实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将两个独立画图 Agent 的提示词与工具 Schema JSON 从 `prompt/` 迁出到顶层 `agents/`（让 `prompt/` 彻底回归纯 Markdown），并将所有 `/xxx` 机械命令从 `src/app/runtime.ts` 与 `src/app/local-draw-command.ts` 统一归位到 `src/commands/`。

**Architecture:** 在 `src/paths.ts` 新增 `AGENTS_ROOT`（与 `PROMPT_ROOT` 对等，支持 `AGENTS_ROOT` 环境变量覆盖，并同步 `.env.example`）；`loadPrompts(root, agentsRoot?)` 保持原有 `PromptSet` 字段签名不变但从 `agents/drawer/` 与 `agents/local-draw/` 加载两个画图 Agent 的 Markdown 与 JSON Schema；在 `src/commands/` 下按职责拆分为 `draw.ts` / `meta.ts` / `eval.ts` / `memory.ts` / `admin.ts` / `index.ts`，由 `createCommandHandler(deps)` 提供统一入口，`src/app/runtime.ts` 仅保留懒取值依赖装配与 `commandsStage` 注册。

**Tech Stack:** Node 26（原生 TypeScript 类型剥离，`node --test`）、`src/paths.ts` 路径唯一派生、`scripts/prompts.ts` 文案审查脚本。

**Spec:** 本对话用户明确需求（2026-12-08）：
1. 新建顶层 `agents/` 目录存放两个独立画图 Agent（云端 `drawer` 与本地 `local-draw`），把 `prompt/` 里的 JSON 文件一并迁出，`prompt/` 不再出现 `.json`；
2. 所有 `/xxx` 机械指令（`/draw`、`/draw-direct`、`/meta`、`/评`、`/记忆`、`/查询可用人格`、`/切换人格`、`/开看图`、`/关看图`、`/压缩`）统一归位到 `src/commands/`。

## Global Constraints

- 所有运行时与配置路径唯一派生自 `src/paths.ts`（`REPO_ROOT` / `PROMPT_ROOT` / `AGENTS_ROOT`），禁止在 `src/` 或 `scripts/` 中各自拼相对路径；新增环境变量 `AGENTS_ROOT` 必须同步 `.env.example`。
- `src/index.ts` 只做注册（`test/index-registration.test.ts` 守卫），`src/harness.ts` 只做装配（`test/harness-assembly.test.ts` 守卫），两者均不破坏现有导出 `commandsStage`。
- 机械回执统一经 `fish.enqueue`（outbox）发送，不得直接调用 `emit()`；保留全部 9 种既有幂等键前缀：`eval-rej:${id}`、`cmd-draw:${id}`、`cmd-draw-work:${id}`、`cmd-draw-stage:${id}:${stage}`、`cmd-draw-direct:${id}`、`cmd-draw-direct-work:${id}`、`cmd-draw-direct-stage:${id}:${stage}`、`cmd-meta:${id}`、`cmd:${id}`、`opener:${id}`。
- 死文案守卫兼容（`test/prompts.test.ts:274-275`）：所有对 `messages` 的访问必须保留字面量 `messages["key"]` 写法，禁止改写成动态变量索引 `messages[key]`。
- 权限闸零退化：`/评` 群内非主人回 `eval_rejected`、私聊非主人静默返回 `null`；`/draw` 仅主人或 `DRAW_GROUPS` 白名单群可用；`/draw-direct`、`/meta`、`/记忆`、管理命令仅主人可用，非主人静默返回 `null` 且不剔除 `recent`。
- 提交信息遵循 `type(scope): 中文祈使句`，无 AI 署名；改代码跑 `npm test`，改 prompt/schema 跑 `npm run prompts`。
- 线上部署因涉及文件增删改名，须用 `git pull && docker compose up -d --force-recreate fish`。

## Review Focus

1. **自定义 `YUGANG_ROOT` / `PROMPT_ROOT` 环境的 `agents/` 可见性**：
   - `loadPrompts(customPromptDir)` 仅传临时 `promptRoot` 时，`agentsRoot` 默认回退到 `AGENTS_ROOT`（不得盲拼 `join(root, "..", "agents")`）。
   - 覆盖了 `YUGANG_ROOT` 的脚本与测试（`test/slang-runtime.test.ts`、`test/slang-cli.test.ts`、`scripts/itbed/launch.ts`、`scripts/news-runtime-smoke.ts`）必须同步补齐 `AGENTS_ROOT` 注入或 `agents` 软链（测试结束恢复 env）。
2. **`prompt/` 清零 `.json` 守卫**：`prompt/` 下（含子目录）以后不得再混入任何 `.json` 文件，由 `test/prompts.test.ts` 递归断言守卫。
3. **非主人触发 `/评` 与 `/draw` 的顺序边界**：`createCommandHandler` 拦截顺序必须严格保持：① 非 `/` 且非 `/meta` 放行 → ② 非主人 `/评`（群内拒回、私聊静默）→ ③ `/draw`（主人或 `DRAW_GROUPS` 白名单群；非白名单非主人返回 `null`）→ ④ 非主人拦截返回 `null` → ⑤ 解析 `conv`（切换人格前定回执落点）→ ⑥ 主人 `/draw-direct` → ⑦ 主人 `/meta` → ⑧ 主人 `/评` / `/记忆` / 管理命令 / 未知 `/xxx`。
4. **`/meta` 带图片占位符识别 & 零循环依赖**：消息含 `[图片 ...]` 占位符时（如 `[图片 inbound/a.png] /meta`）仍须识别为 `/meta`；`src/commands/meta.ts` 自带 `IMAGE_REF_PATTERN` 常量，禁止从 `src/app/runtime.ts` 导入。
5. **运行时懒取值与 `/切换人格` 回执/开场白顺序**：`runtime.ts` 中 `fish`（在 `bootRuntime` 才赋值）与 `localDrawStore`（声明在后方）必须通过 getter（`getFish: () => fish`、`getLocalDrawStore: () => localDrawStore` 等）或懒创建传入 `createCommandHandler`，避免启动时拿到 `undefined` 或触发 TDZ；`/切换人格` 先取旧 `conv` 再写 `ChatsDoc`，回执（含 `media`）与 `opener`（无图无引用、键 `opener:${id}`）按序入队。

---

## File Structure

| 路径 | 动作 | 职责 |
|---|---|---|
| `agents/drawer/{system.md,retry.md,tool.json}` | Create (move) | 云端专职画图 Agent 提示词、自纠词与全底模 Schema |
| `agents/local-draw/{system.md,retry.md,tool.json,direct-system.md,direct-tool.json}` | Create (move) | 本地轻量画图 Agent（`/draw` 与 `/draw-direct`）提示词、自纠词与 Schema |
| `prompt/{drawer*,draw-llm*,draw-direct-*}` | Delete | 8 个旧文件迁入 `agents/`，使 `prompt/` 成为纯 Markdown 目录 |
| `src/paths.ts`, `.env.example` | Modify | 新增并导出 `AGENTS_ROOT`，同步 `.env.example` |
| `src/prompt/index.ts` | Modify | `loadPrompts(root, agentsRoot?)` 改为从 `agentsRoot` 读独立 Agent；区分 `read()` 错误提示；新增 `auditAgents(agentsRoot)`；`auditPrompts(root)` 只审 `prompt/` |
| `scripts/prompts.ts` | Modify | 单列 `== 独立 Agent（agents/）` 一节输出 `auditAgents(AGENTS_ROOT)`，更新头注释 |
| `scripts/itbed/launch.ts`, `scripts/news-runtime-smoke.ts` | Modify | 补齐 `agents` 软链（与 `prompt` 同步） |
| `test/slang-runtime.test.ts`, `test/slang-cli.test.ts`, `test/tags.test.ts`, `test/draw-models.test.ts`, `test/prompts.test.ts` | Modify | 补齐 `AGENTS_ROOT` 环境变量 / 迁移路径断言 / 守卫 `prompt/` 零 JSON |
| `src/commands/draw.ts` | Create (move) | `/draw` 与 `/draw-direct` 解析、白名单、`scrubRecentMessageFromMaps` 与执行器（迁自 `src/app/local-draw-command.ts`） |
| `src/app/local-draw-command.ts` | Delete | 迁入 `src/commands/draw.ts` |
| `src/commands/meta.ts` | Create | `/meta` 命令识别（含独立 `IMAGE_REF_PATTERN`）与 PNG 正向 prompt 提取 |
| `src/commands/eval.ts` | Create | `/评` 指令解析、结构化历史/引用链装配与评价落库 |
| `src/commands/memory.ts` | Create | `/记忆` 审批命令调度（含私聊公共轨道脱敏） |
| `src/commands/admin.ts` | Create | `/查询可用人格`、`/切换人格`、`/开看图`、`/关看图`、`/压缩`、未知 `/xxx` |
| `src/commands/index.ts` | Create | `createCommandHandler(deps)` 统一路由器与公共导出 |
| `src/app/runtime.ts` | Modify | 删除内联命令实现，以懒取值 getter 装配 `createCommandHandler(...)` |
| `test/commands.test.ts`, `test/local-draw-command.test.ts`, `test/look-metadata.test.ts`, `test/runtime-hardening.test.ts` | Create/Modify | 全命令路由、权限矩阵、9 种幂等键与更新后的接线守卫测试 |
| `AGENTS.md`, `prompt/README.md` | Modify | 同步 `agents/` 与 `src/commands/` 架构边界文档 |

---

### Task 1: 新建 `agents/` 目录与 `AGENTS_ROOT` 加载/审查链路（`prompt/` 清零 `.json`）

**Depends on:** `none` *(与 Task 2 文件完全无重叠，可并行或串行优先执行)*

**Files:**
- Create: `agents/drawer/{system.md,retry.md,tool.json}`, `agents/local-draw/{system.md,retry.md,tool.json,direct-system.md,direct-tool.json}`
- Delete: `prompt/{drawer.md,drawer-retry.md,drawer-tool.json,draw-llm.md,draw-llm-retry.md,draw-llm-tool.json,draw-direct-llm.md,draw-direct-tool.json}`
- Modify: `src/paths.ts:35-45`, `.env.example:80-92`
- Modify: `src/prompt/index.ts:1-155,180-218`
- Modify: `scripts/prompts.ts:1-40`, `scripts/itbed/launch.ts:335-348`, `scripts/news-runtime-smoke.ts:18-32`
- Modify: `src/tools/draw/cloud-drawer.ts:1-10`（更新注释中的旧路径）
- Modify: `test/prompts.test.ts`, `test/draw-models.test.ts:184-198`, `test/tags.test.ts:428-450`, `test/slang-runtime.test.ts:50-75`, `test/slang-cli.test.ts:385-395`

**Interfaces:**
- Consumes: `REPO_ROOT`, `PROMPT_ROOT` from `src/paths.ts`
- Produces:
  - `export const AGENTS_ROOT: string` in `src/paths.ts`
  - `export function loadPrompts(root: string, agentsRoot?: string): PromptSet` in `src/prompt/index.ts`（`agentsRoot` 缺省时默认 `AGENTS_ROOT`）
  - `export function auditAgents(agentsRoot?: string): Array<{ file: string; bytes: number; sha256: string }>` in `src/prompt/index.ts`

- [ ] **Step 1: 在 `test/prompts.test.ts` 写入失败测试**

覆盖 Review Focus #1 与 #2：
1. 递归扫描 `PROMPTS`，断言零 `.json` 文件；
2. 断言 `auditAgents(AGENTS_ROOT)` 包含全部 8 个 `drawer/*` 与 `local-draw/*` 相对路径，且 `auditPrompts(PROMPTS)` 不再包含已迁出的 8 个旧文件；
3. 断言将 `PROMPTS` 复制到临时目录后仅传 `loadPrompts(tmpPromptDir)`（不传第二参数、临时目录旁无 `agents/`）仍能正常加载 `drawer` / `drawLlm` / `drawDirectLlm` 与三份 Schema（回落 `AGENTS_ROOT`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/prompts.test.ts`
Expected: FAIL（`prompt/` 仍有 3 个 `.json`，且 `auditAgents` / `AGENTS_ROOT` 尚未导出）

- [ ] **Step 3: 迁移 8 个文件至 `agents/drawer/` 与 `agents/local-draw/`**

使用 `git mv` 保留历史：
- `prompt/drawer.md` → `agents/drawer/system.md`
- `prompt/drawer-retry.md` → `agents/drawer/retry.md`
- `prompt/drawer-tool.json` → `agents/drawer/tool.json`
- `prompt/draw-llm.md` → `agents/local-draw/system.md`
- `prompt/draw-llm-retry.md` → `agents/local-draw/retry.md`
- `prompt/draw-llm-tool.json` → `agents/local-draw/tool.json`
- `prompt/draw-direct-llm.md` → `agents/local-draw/direct-system.md`
- `prompt/draw-direct-tool.json` → `agents/local-draw/direct-tool.json`

- [ ] **Step 4: 更新路径、加载器、脚本与所有引用旧路径/覆盖 `YUGANG_ROOT` 的位置**

1. `src/paths.ts` 新增 `export const AGENTS_ROOT = resolve(process.env.AGENTS_ROOT ?? join(REPO_ROOT, "agents"));`；`.env.example` 在 `# PROMPT_ROOT=` 下方补充 `# AGENTS_ROOT=` 注释说明。
2. `src/prompt/index.ts`：
   - `loadPrompts(root: string, agentsRoot: string = AGENTS_ROOT): PromptSet` 从 `agentsRoot` 读取 8 个 Agent 文件；
   - `read(path, label = "prompt")` 区分 `prompt` 与 `agent` 缺失/空文件报错文案；
   - `auditPrompts(root)` 仅审计 `prompt/` 下的文件；新增 `auditAgents(agentsRoot = AGENTS_ROOT)` 审计 `agents/` 下 8 个文件；更新文件头与字段注释。
3. `scripts/prompts.ts` 新增 `== 独立 Agent（agents/）` 一节输出 `auditAgents(AGENTS_ROOT)`，更新头注释（「两处」→「三处」）。
4. 补齐 `YUGANG_ROOT` 覆盖环境的 `agents` 可见性：
   - `scripts/itbed/launch.ts:340` 软链列表补 `"agents"`；
   - `scripts/news-runtime-smoke.ts:22-26` 补 `agents` 软链；
   - `test/slang-runtime.test.ts:58-62` 设置并保存/恢复 `process.env.AGENTS_ROOT = join(REPO_ROOT, "agents")`；
   - `test/slang-cli.test.ts:389-390` 子进程 env 补 `AGENTS_ROOT: join(REPO_ROOT, "agents")`。
5. 更新直接读取旧路径的测试与注释：
   - `test/draw-models.test.ts:184,191` 改为 `agents/drawer/tool.json`；
   - `test/tags.test.ts:429,431,444` 改为 `agents/drawer/tool.json` 与 `agents/drawer/system.md`；
   - `src/tools/draw/cloud-drawer.ts:5` 更新注释路径。

- [ ] **Step 5: 运行全量单测与 `npm run prompts` 验证绿树**

Run: `npm test && npm run prompts`
Expected: 全量单测 PASS（退出码 0），`npm run prompts` 输出包含 `== 独立 Agent（agents/）` 8 个文件。

- [ ] **Step 6: 提交 Task 1**

```bash
git add agents/ prompt/ src/paths.ts .env.example src/prompt/index.ts scripts/prompts.ts scripts/itbed/launch.ts scripts/news-runtime-smoke.ts src/tools/draw/cloud-drawer.ts test/prompts.test.ts test/draw-models.test.ts test/tags.test.ts test/slang-runtime.test.ts test/slang-cli.test.ts
git commit -m "refactor(agents): 独立画图 Agent 迁入 agents 目录并清零 prompt 下 JSON"
```

---

### Task 2: 迁出 `/draw`、`/draw-direct` 与 `/meta` 到 `src/commands/draw.ts` 与 `src/commands/meta.ts`

**Depends on:** `none` *(与 Task 1 文件完全无重叠)*

**Files:**
- Create: `src/commands/draw.ts`
- Create: `src/commands/meta.ts`
- Delete: `src/app/local-draw-command.ts`
- Modify: `src/app/runtime.ts:24-35`（更新 import 路径指向 `../commands/draw.ts`）
- Modify: `test/local-draw-command.test.ts:10-20`
- Create: `test/commands.test.ts`

**Interfaces:**
- Consumes: `readLookImage`, `formatPngMetadata`, `splitOutboundText` from `src/tools/look/tool.ts`
- Produces:
  - `src/commands/draw.ts`: 原 `src/app/local-draw-command.ts` 全部真实导出（`parseDrawCommand`, `parseDrawDirectCommand`, `drawCommandAllowed`, `scrubRecentMessageFromMaps`, `runLocalDrawCommand`, `runLocalDrawDirectCommand`, `DrawCommand`, `DrawDirectCommand`, `LocalDrawCommandDeps`, `LocalDrawDirectCommandDeps`, `LocalDrawPipelineContext`, `LocalDrawCommandResult`, `LocalDrawBypass`, `RecentScrubEntry`）
  - `src/commands/meta.ts`:
    - `export const IMAGE_REF_PATTERN: RegExp`（独立定义，不从 `runtime.ts` 导入）
    - `export function isMetaCommand(rawText: string): boolean`
    - `export function extractMetaReplyItems(input: { text: string; quotedImages?: readonly string[]; mediaRoot: string; messages: Record<string, string> }): string[]`

- [ ] **Step 1: 在 `test/commands.test.ts` 写入 `/meta` 的失败测试**

覆盖 Review Focus #4：
- `isMetaCommand("/meta")` / `isMetaCommand("/META")` / `isMetaCommand("[图片 inbound/a.png] /meta")` 返回 `true`；
- `isMetaCommand("/meta foo")` / `isMetaCommand("hello")` 返回 `false`；
- `extractMetaReplyItems` 无图片引用时返回 `messages["cmd_meta_usage"]` 文案。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/commands.test.ts`
Expected: FAIL（`../src/commands/meta.ts` 不存在）

- [ ] **Step 3: 迁移 `src/app/local-draw-command.ts` → `src/commands/draw.ts` 并实现 `src/commands/meta.ts`**

1. `git mv src/app/local-draw-command.ts src/commands/draw.ts`（其内部 `../tools/...`、`../prompt/...` 相对路径深度不变）；更新 `src/app/runtime.ts` 与 `test/local-draw-command.test.ts` 的 import 路径。
2. 在 `src/commands/meta.ts` 实现 `IMAGE_REF_PATTERN`、`isMetaCommand(rawText)`（剥离 `/\[图片\s+[^\]]+\]/g` 后匹配 `/^\/meta$/i`）与 `extractMetaReplyItems(...)`（保留字面量 `messages["cmd_meta_usage"]` / `messages["look_metadata_empty"]` / `messages["look_metadata_invalid"]`，使用 `src/tools/look/tool.ts` 的 `readLookImage`、`formatPngMetadata`、`splitOutboundText`）。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test test/commands.test.ts test/local-draw-command.test.ts`
Expected: PASS

- [ ] **Step 5: 提交 Task 2**

```bash
git add src/commands/draw.ts src/commands/meta.ts src/app/local-draw-command.ts src/app/runtime.ts test/local-draw-command.test.ts test/commands.test.ts
git commit -m "refactor(commands): 迁出 draw 与 meta 机械命令至 src/commands"
```

---

### Task 3: 迁出 `/评`、`/记忆`、管理命令与统一路由器到 `src/commands/` 并收口 `src/app/runtime.ts`

**Depends on:** `Task 2`

**Files:**
- Create: `src/commands/eval.ts`
- Create: `src/commands/memory.ts`
- Create: `src/commands/admin.ts`
- Create: `src/commands/index.ts`
- Modify: `src/app/runtime.ts:1680-2225,2695-2705`
- Modify: `test/commands.test.ts`
- Modify: `test/local-draw-command.test.ts:440-455,670-692`, `test/look-metadata.test.ts:144-156`, `test/runtime-hardening.test.ts:328-340`

**Interfaces:**
- Consumes: `src/commands/draw.ts`, `src/commands/meta.ts`, `src/memory/index.ts` (`parseMemoryCommand`, `buildFeedbackPending`, `MemoryEvalEntry`, `MEMORY_PENDING_CAP`, `MEMORY_INBOUND_KIND`)
- Produces:
  - `src/commands/eval.ts`:
    - `export interface EvalCommandDeps`（显式字段：`getFish: () => Fish`, `ctx: Context`, `homeDir: string`, `chatKeyFor: (convId: ConversationId) => string | undefined`, `mappingKeys: ReadonlyMap<string, string>`, `recent: ReadonlyMap<string, readonly RecentMessage[]>`）
    - `export function parseEvalCommand(text: string): { direction: "好" | "差"; masterText: string } | undefined`
    - `export async function runEvalCommand(deps: EvalCommandDeps, conv: Conversation, msg: IncomingMessage, cmd: { direction: "好" | "差"; masterText: string }): Promise<string>`
  - `src/commands/memory.ts`:
    - `export interface MemoryCommandDeps`（`getFish: () => Fish`, `publicizePendingForApproval: (id: string) => Promise<...>`）
    - `export async function runMemoryCommand(deps: MemoryCommandDeps, msg: IncomingMessage, cmd: MemoryCommand): Promise<string>`
  - `src/commands/admin.ts`:
    - `export interface AdminCommandDeps`（`getFish: () => Fish`, `ctx: Context`, `mediaRoot: string`, `setLookDisabled: (disabled: boolean) => void`, `conversationBusy: (convId: ConversationId) => boolean`, `compactWithGuard: (conv: Conversation, force: boolean, chatKey: string) => Promise<...>`）
    - `export async function runAdminCommand(deps: AdminCommandDeps, conv: Conversation, msg: IncomingMessage): Promise<{ text: string; media?: string; opener?: string }>`
  - `src/commands/index.ts`:
    - `export interface CommandHandlerDeps extends EvalCommandDeps, MemoryCommandDeps, AdminCommandDeps`（另含：`master: string`, `drawGroups: ReadonlySet<string>`, `conversationFor: (chatKey: string) => Promise<Conversation>`, `drainLoop: () => Promise<void>`, `scrubRecentMessage: (chatKey: string, userId: string, messageId?: string, arrivalSeq?: number) => void`, `getLocalDrawStore: () => LocalDrawSessionStore`, `drawEnabled: () => boolean`, `drawBackend: () => string`, `comfyUrl: () => string | undefined`, `localDrawLlmUrl: () => string | undefined`, `drawRemoteAbort: () => AbortController`, `workingTextOf: (variant: DrawWorkingVariant) => string`, `drawStageTextOf: (stage: DrawProgressStage) => string`；可选测试注入 `runLocalDraw?` / `runLocalDrawDirect?`）
    - `export function createCommandHandler(deps: CommandHandlerDeps): (msg: IncomingMessage, bypass?: ReturnType<typeof splitBypass> | null) => Promise<string | null>`

- [ ] **Step 1: 在 `test/commands.test.ts` 增补路由器、权限矩阵与幂等键失败测试**

覆盖 Review Focus #3 与 #5：
- `parseEvalCommand("/评 好 很有梗")` 返回 `{ direction: "好", masterText: "很有梗" }`；`parseEvalCommand("/评 嗯")` 返回 `undefined`；
- `createCommandHandler` 权限矩阵与全部关键幂等键：
  - 非主人群内发 `/评 好 test` → `enqueue` 回 `eval_rejected`（key `eval-rej:${id}`）并返回非空；
  - 非主人私聊发 `/评 好 test` → 返回 `null` 且零 `enqueue`；
  - 非主人在 `DRAW_GROUPS` 白名单群发 `/draw 画一只猫` → 触发 `scrubRecentMessage` 与 `runLocalDraw`，发图/回执（key `cmd-draw:${id}`）；在非白名单群发 `/draw 画一只猫` → 返回 `null` 且零 `enqueue`、零 `scrub`；
  - 非主人发 `/draw-direct`、`/meta`、`/压缩` → 返回 `null` 且零 `enqueue`、零 `scrub`；
  - 主人发 `/draw-direct` → `scrub` 先于执行，发图/回执 key `cmd-draw-direct:${id}`；
  - 主人发 `/meta` → `scrub` 后提取，回执 key `cmd-meta:${id}`；
  - 主人发 `/切换人格 <有效人格>`（在临时 `mediaRoot` 预建 `personas/<p>.png` 并配置 `opener`）→ 先 `conversationFor` 再写 `ChatsDoc`，第一次 `enqueue` 带 `media` 与 `quoteForce: true`（key `cmd:${id}`），第二次 `enqueue` 发 `opener`（无 `media`、不引用、key `opener:${id}`）；
  - 主人发 `/压缩` 在 `conversationBusy` 返回 `true` 时回 `busy_reply`；
  - 主人发 `/未知指令` → 经 `enqueue` 回 `cmd_unknown`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/commands.test.ts`
Expected: FAIL（`../src/commands/index.ts` / `eval.ts` 不存在）

- [ ] **Step 3: 实现 `src/commands/{eval,memory,admin,index}.ts`、收口 `src/app/runtime.ts` 并更新既有接线守卫测试**

1. 实现 `src/commands/eval.ts`、`src/commands/memory.ts`、`src/commands/admin.ts` 与 `src/commands/index.ts`（所有 `messages["..."]` 保持字面量索引以通过死文案守卫；保留全部 9 种幂等键；router 在分派 `/draw-direct` / `/meta` / `eval` / `memory` / `admin` 前先解析 `conv`）。
2. `src/app/runtime.ts` 删除原 `parseEvalCommand` / `runEvalCommand` / `handleCommand` 实现，将 `createCommandHandler({ getFish: () => fish, getLocalDrawStore: () => localDrawStore, ... })` 实例化在所有依赖声明之后（或在 `commandsStage` 内懒初始化），`commandsStage` 导出与签名不变。
3. 更新 3 个读源码文本的接线守卫测试，将其改为指向 `src/commands/index.ts` / `src/commands/admin.ts`（并由 `test/commands.test.ts` 的行为测试双重兜底）：
   - `test/local-draw-command.test.ts:440-455,670-692`
   - `test/look-metadata.test.ts:144-156`
   - `test/runtime-hardening.test.ts:328-340`

- [ ] **Step 4: 运行全量单测验证零回归**

Run: `npm test`
Expected: PASS（全量单测退出码 0，无任何源码守卫或死文案报错）

- [ ] **Step 5: 提交 Task 3**

```bash
git add src/commands/ src/app/runtime.ts test/commands.test.ts test/local-draw-command.test.ts test/look-metadata.test.ts test/runtime-hardening.test.ts
git commit -m "refactor(commands): 归集全部机械命令至 src/commands 并收口 runtime"
```

---

### Task 4: 更新 `AGENTS.md` 与 `prompt/README.md` 契约并执行全量集成验证

**Depends on:** `Task 1`, `Task 3`

**Files:**
- Modify: `AGENTS.md:10-28`
- Modify: `prompt/README.md`

**Interfaces:**
- Consumes: Task 1 (`agents/` + `AGENTS_ROOT`) 与 Task 3 (`src/commands/`) 的最终目录结构
- Produces: 与代码现实一致的仓库维护契约文档

- [ ] **Step 1: 更新 `AGENTS.md` 与 `prompt/README.md`**

1. `AGENTS.md`：
   - 路径基准补充 `AGENTS_ROOT`；
   - 第 1 节补充「机械 `/` 指令统一放 `src/commands/`，`src/app/runtime.ts` 只做懒依赖装配」；
   - 第 2 节补充「模型可见文案三个来源：`prompt/`（主鱼纯 Markdown，禁止 `.json`）、`agents/<name>/`（独立子 Agent 的 `system.md` / `retry.md` / `tool.json`）、`src/tools/<name>/`（工具包四件套）」。
2. `prompt/README.md`：移除已迁出的画图 Agent 文件清单，注明独立 Agent 已迁至 `agents/`。

- [ ] **Step 2: 跑全量集成验收**

Run: `npm test && npm run prompts`
Expected: PASS（全量单测退出码 0，`npm run prompts` 退出码 0 且列出 `prompt/`、`agents/` 与全部已启用工具包）

- [ ] **Step 3: 提交 Task 4**

```bash
git add AGENTS.md prompt/README.md
git commit -m "docs(agents): 同步 agents 与 src/commands 目录边界契约"
```

---

## Plan Review Record

- **Reviewer:** `plan-rev-layout`（`claude-opus-5-5-high`，只读独立审查）
- **Status:** 已完成并全部消化修订：
  - 已采纳全部 5 条 Critical（C1 `YUGANG_ROOT` 覆盖脚本/测试补 `agents` 软链与 `AGENTS_ROOT`、C2 `test/tags.test.ts` 旧路径、C3 3 个源码守卫测试迁移 + 白名单群行为测试、C4 `fish`/`localDrawStore` 懒取值防 `undefined`/TDZ、C5 Task 1 跑全量 `npm test`）、全部 8 条 Suggestion（S1–S8）与全部 5 条 Minor（M1–M5）。
  - 保留 `AGENTS_ROOT` 命名（与现有 `PROMPT_ROOT` / `MEDIA_ROOT` / `WORKSPACE_ROOT` 同风格，不改名为 `YUGANG_AGENTS_ROOT`）。
