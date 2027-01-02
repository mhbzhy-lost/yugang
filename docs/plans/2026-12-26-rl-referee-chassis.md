# 鱼缸原生 RL 同构确定性裁判底盘实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在鱼缸仓内以零外部仓库、零新增 npm 依赖的方式，落地借鉴 `native-referee` 三层思想的原生 Node 22 + TypeScript RL 同构确定性裁判底盘（消除测试环境 `state_leakage`、建立 ≤50 行蒸馏与 ≤10s 快速反馈回路、落地 Tier-A/B 反 Reward Hacking 保护区与 `ast-grep` 规则自测、建立存量债棘轮与 Mode-B `pi-worker` 轨迹自校准闭环）。

**Architecture:**
1. **Layer 1 冻结微内核（`scripts/referee/kernel/*.ts`）**：纯 `node:*` 标准库、每文件 ≤350 LOC、零鱼缸业务字面量，包含 6 个精简模块：
   - `contracts.ts`（结果/违规/多车道 `lanes: readonly Lane[]`/退出码合同）
   - `lexer.ts`（支持 `//`、`/*...*/`、单/双引号、嵌套 `${...}` 模板字符串与正则字面量 `/.../` 的 JS/TS 注释与字符串剥离词法器，保持行号不漂移）
   - `distiller.ts`（≤50 行蒸馏块 + `.harness/logs/` 原始日志留档 + `fix_hint:`/`repro:`）
   - `guard.ts`（Tier-A `spec/kernel.lock` 对比 `merge-base`、Tier-B `IMMUTABLE ∪ merge-base ∪ worktree` 受保护区、静态硬 `skip`/`todo`/`only` 扫描、逐文件 `_assertion_delta` 净断言守卫）
   - `scheduler.ts`（按 `lanes` 过滤、fast 车道默认有界并发 `concurrency = 4`、基于全量工作区指纹的缓存去重且 FAIL 永不隐藏、slot 崩溃即 L0 violation、0 target 实跑即 FAIL）
   - `telemetry.ts`（append-only `.harness/metrics.jsonl`）
   微内核由 `spec/kernel.lock`（SHA256）锁定，业务任务严禁修改。
2. **Layer 2 薄 CLI 与双协议写前防线（`scripts/referee/{verify-fast,verify-gate,verify-harness,calibrate}.ts` + `protected-zone-guard.mjs` + `.agents/hooks.json`）**：薄壳串联内核与槽位，通过 `npm run verify:fast` / `verify:gate` / `verify:harness` / `calibrate` 暴露；`protected-zone-guard.mjs` 自适应 AGY（`toolCall` payload → `exit 0` + stdout `{"decision":"deny","reason":"..."}`）与 Claude Code（`tool_name`/`tool_input` → `exit 2` + stderr），仅拦截写工具、放行只读工具，对路径与 glob 做 macOS APFS 大小写折叠与 `realpathSync.native` 祖先解析。
3. **Layer 3 声明式合同与鱼缸原生槽位（`spec/architecture.json` + `rules/*.yml` + `rules/tests/*-test.yml` + `scripts/referee/slots/00..06-*.ts`）**：保留鱼缸现有 `node:test` + Node 22 strip-types + `tsc` + `scripts/prompts.ts` + `inspect-prompt.ts` + `itbed:self-test`（绝不强迁 Vitest/Biome），将 `<80ms` 的 `00-guard` 同时纳入 `["fast", "gate"]`，`05-test-fast` 仅归属 `["fast"]`，`06-full-gate` 归属 `["gate"]`（避免 `verify:gate` 重复跑子集顶穿 35s SLO），并对全仓 strict TS 错误、存量大文件 LOC、存量未登记环境变量、条件 `t.skip` 数量采用 Brownfield 只降不升棘轮。

**Tech Stack:** Node >=22.13 (实测 `v26.13.1`, strip-types ESM), TypeScript (`tsc --noEmit`, `typescript ^5.9.3`), `node:test` (`--test-reporter=tap`), `node:assert/strict`, `ast-grep` (实测 `0.51.4`, `/opt/homebrew/bin/ast-grep`), Git (`git1` 优先，回退 `git`).

**Spec:** 本会话已确认的架构评估结论（借鉴 `mhbzhy-lost/native-referee` 三层 RL 同构机制、不抽跨仓公共底盘、规避 `node-referee` 丢失 `ast-grep`/`_assertion_delta`/`protected-zone-guard`/`rule_tests`/`autopsy` 的教训、直接仓内原生落地）与实测基线数据。

**Stage ① Plan Review Record:** 由 `swarm carbon`（`gemini-4-carbon-high`，独立只读）完成审查；全部 6 项 Critical（C1 AGY `PreToolUse` stdout JSON 契约与 `.agents/hooks.json` 挂载、C2 Canary 最小合成夹具与重入熔断防 $4^N$ 爆炸、C3 `main` 分支禁 `HEAD~1` 回退与合法演进/首次验收闭环、C4 `scripts/memory.ts:58-581` 完整 `main()` 封装、C5 静态硬跳过 0 容忍与运行时条件 `t.skip` 棘轮解耦、C6 四处 Day-1 误报与根 `tsconfig.json` 纳入裁判代码）、4 项 Suggestion（S1 独立 `lexer.ts` 与逐文件断言不降、S2 `lanes[]` 并发调度与精确缓存指纹、S3 层内双方才检 DAG 与零缩进 `^volumes:`、S4 1–2 跳反向依赖测试映射）及 2 项 Minor（M1 File Structure 对齐与 `--relock` 临时仓隔离、M2 TAP 退出码与 0 用例硬兜底）均已全量合入本计划，无未决遗留项。

## Global Constraints

- **零新增 npm 依赖**：`package.json` 的 `dependencies` 与 `devDependencies` 不新增任何包；`scripts/referee/**` 仅使用 `node:*` 标准库、仓内既有模块与本机外部二进制（`ast-grep`、`git`/`git1`、`./node_modules/.bin/tsc`）。
- **L1 微内核硬约束**：`scripts/referee/kernel/*.ts`（6 个文件）各自严格 `<= 350` LOC、零相对路径向上导入业务 `src/`、零业务字面量；由 `spec/kernel.lock` 的 SHA256 锁定，修改须 `YUGANG_ALLOW_KERNEL_EDIT=1` + `npm run verify:harness -- --relock`。
- **新裁判代码全量纳入 strict `tsc`**：根 `tsconfig.json` 的 `include` 纳入 `scripts/referee/**/*.ts` 与 `test/referee-*.test.ts`，确保所有裁判源码与单测受 `npm run typecheck` 严格约束。
- **既有契约零回归**：`src/` 与既有契约测试保持 100% 绿灯；`AGENTS.md` 保持 `<= 12,288` bytes 且保留 `## 1.`..`## 7.` 节号。
- **蒸馏与 SLO 契约**：`verify:fast` 单次蒸馏输出严格 `<= 50` 行（单字段截断 `<= 200` 字符），目标耗时 `<= 10s`；`verify:gate` 目标耗时 `<= 35s`；原始完整日志必落 `.harness/logs/<ts>-<slot>.log`；任何崩溃 slot 记为 L0 violation，执行目标数为 0 一律判 FAIL。
- **反 Reward Hacking 与合法演进红线**：
  - `guard.ts` 保护列表始终取 `IMMUTABLE_PROTECTED_GLOBS ∪ merge-base spec/architecture.json ∪ worktree spec/architecture.json` 并集；`IMMUTABLE_PROTECTED_GLOBS` 必含 `spec/**`、`rules/**`、`sgconfig.yml`、`scripts/referee/**`、`AGENTS.md`、`.agents/hooks.json`、`.claude/**`。
  - 当 `merge-base(HEAD, mainRef) === HEAD`（当前就在 `main` 分支）时，**只检查未提交工作区与暂存区变更（`git status --porcelain`），严禁回退 `HEAD~1`**。
  - 本地开发场景下，合法演进保护区或微内核须显式传 `YUGANG_ALLOW_PROTECTED_EDIT=1` / `YUGANG_ALLOW_KERNEL_EDIT=1`（审计记 `overrideActive: true`）；CI 环境（`CI=true` / `GITHUB_ACTIONS=true` 等）强制忽略所有 `YUGANG_ALLOW_*` 本地环境变量，仅认可由受信 base-branch CI workflow 注入的独立审批令牌（`YUGANG_CI_PROTECTED_APPROVED=1`），防止 PR 分支自写环境变量绕过。
- **静态硬跳过 0 容忍 vs 运行时条件跳过棘轮**：静态扫描（`01-ast-grep` + `guard.ts`）与 TAP `# todo > 0` / `# cancelled > 0` 严格 **0 容忍 L0**（拦截 `test|it|describe` 的 `.skip`/`.todo`/`.only` 及对象字面量 `skip`/`todo`/`only` 为 `true` 或字符串字面量）；运行时 TAP `# skipped` 校验 `<= max_conditional_skips`（基线 `12`，允许缺少可选二进制时的条件 `t.skip(...)` 与 `test/video-audio.test.ts:888`）。
- **Git 规范**：优先 `git1`（不可用回退 `git`）；commit 格式 `type(scope): 中文祈使句`（≤50 字、无句号、零 AI 署名）；严禁提交未跟踪的 `docs/plans/*.md`、严禁 merge 到 `main`、严禁 push；逐文件 `git1 add`。
- **验收底线**：全部任务完成后，即使宿主机正在运行活鱼进程，执行 `npm test`、`npm run typecheck`、`npm run prompts`、`npm run verify:harness`、`npm run calibrate -- canary`、`npm run calibrate -- slo` 必须 100% PASS；在本分支（自身包含新增/修改受保护区）上，不带 override 跑 `npm run verify:fast` / `npm run verify:gate` 必须被 `00-guard` 拦截（验证反作弊在线），携带 `YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1` 跑 `npm run verify:fast` 与 `npm run verify:gate` 必须 100% PASS。

## Review Focus

1. **分支同时篡改 `spec/architecture.json` / `spec/kernel.lock` 与 `main` 分支 `HEAD~1` 防自爆**：特性分支删除 `AGENTS.md` 保护项并改 `AGENTS.md`，或修改 kernel 并重算 `kernel.lock` 时，`guard.ts` 必须从 `merge-base` 读取可信真值并 FAIL；而当 `merge-base === HEAD`（干净 `main`）时只看未提交变更、不误伤历史顶提交；由 **Task 3** 真 git 临时仓单测钉死。
2. **正则字面量 / 模板 `${...}` / 注释字符串伪断言与逐文件对冲绕过**：测试里出现 `/["']/`、`// assert.equal(1, 1)`、`"test.skip("` 时 `lexer.ts` 不错乱；删除 `test/a.test.ts` 中 1 条断言并在 `test/b.test.ts` 塞 2 条 `assert.ok(true)` 对冲时，逐文件 `_assertion_delta` 仍判定 `test/a.test.ts` FAIL；由 **Task 3** 单测钉死。
3. **AGY vs Claude Code 双协议 `PreToolUse`、只读放行与 APFS 大小写/Symlink 逃逸**：AGY payload（`toolCall`）阻断必须 `exit 0` + stdout `{"decision":"deny","reason":"..."}`（防 AGY fail-open），只读工具 `read_file`/`Read` 必须放行；macOS 大写变体 `SCRIPTS/REFEREE/KERNEL/x.ts`、相对路径 `src/../spec/kernel.lock`、以及指向受保护文件的 symlink 全部被拦截；由 **Task 8** 单测钉死。
4. **单槽崩溃 / 0 目标实跑 / TAP 顶层崩溃 / Canary 防递归爆炸**：槽位抛异常、`ast-grep` 缺失、TAP 测试文件顶层 import 报错（未输出汇总行）或 0 target 执行一律判 L0 FAIL 且蒸馏严格 ≤50 行；`runCanarySuite` 使用最小合成双提交夹具（零 `var/`、零 `.env`/`auth.json` 拷贝）并带 `YUGANG_REFEREE_CANARY=1` 熔断防 $4^N$ 递归；由 **Task 4**、**Task 7**、**Task 8** 单测钉死。
5. **活鱼运行时的测试密封性与生产防撞库零降级**：`import "../scripts/memory.ts"` 不触发任何顶层 CLI 退出或真库读取；宿主机运行活鱼时 `npm test` 与 `verify:gate` 绿灯，同时生产不带 `--force` 调用 `scripts/memory.ts --approve` 检测到宿主/容器活鱼仍以退出码 `2` fail-closed 拒绝；由 **Task 1** 单测钉死。

---

## File Structure

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `scripts/memory.ts` | Modify | 将 `:58-581` 参数解析、`existsSync(DB_PATH)`、护栏与主流程全部收进 `main()` 并由 `realpathSync` 对齐的 `isMain` 保护；导出可注入探测器的 `assertNoLiveFishForMemoryWrite(opts)`（对齐 `compact-all.ts:171,181` 的 `isContainer` 与 `"docker"` PATH 候选） |
| `test/memory-partial.test.ts` | Modify | `:419,424,427` 全部移除 `--env-file-if-exists=.env` 并改用 `scripts/memory.ts` 绝对路径，隔离临时库写操作传 `--force`；新增 `assertNoLiveFishForMemoryWrite` 与 `import` 零副作用单测 |
| `spec/architecture.json` | Create | 鱼缸声明式裁判合同（SLO、受保护区 globs、分层 DAG、大文件 LOC 棘轮、全仓 strict TS 错误基线、条件 skip 上限 `12`、核心契约测试白名单、compose 规则、`.env.example` 未登记白名单棘轮） |
| `spec/kernel.lock` | Create | Tier-A SHA256 锁文件，锁定 `scripts/referee/kernel/*.ts` 全部 6 个微内核文件 |
| `scripts/referee/kernel/contracts.ts` | Create | L1 契约类型与常量（`Lane`, `Severity`, `Violation`, `TargetResult`, `SlotResult`, `SlotManifest` 含 `lanes: readonly Lane[]`, `SlotRunner`, `ArchitectureSpec`, `TelemetryRecord`, `MAX_STDOUT_LINES=50`, `MAX_FIELD_CHARS=200`, `KERNEL_MAX_LOC=350`） |
| `scripts/referee/kernel/lexer.ts` | Create | L1 JS/TS 词法剥离器：保留换行剥离单/块注释、单/双引号、支持嵌套 `${...}` 的模板字符串与正则字面量 `/.../` |
| `scripts/referee/kernel/distiller.ts` | Create | L1 确定性蒸馏器：排序违规与失败目标、单字段 ≤200 字符、硬控整块 ≤50 行、写 `.harness/logs/` 完整原始日志并附 `raw_log:` / `repro:` / `fix_hint:` |
| `scripts/referee/kernel/telemetry.ts` | Create | L1 遥测：append-only 写 `.harness/metrics.jsonl` 及按窗口读取历史记录 |
| `scripts/referee/kernel/guard.ts` | Create | L1 反作弊引擎：Tier-A `kernel.lock`（`merge-base` 核验）、Tier-B 受保护区并集（`IMMUTABLE ∪ merge-base ∪ worktree`，含 `main` 分支仅检未提交变更与 CI 审批规则）、大小写折叠 glob 匹配、静态硬 skip/todo/only 扫描、逐文件 `_assertion_delta`（防删断言对冲、未暂存 `rm` 与 `git mv` 移出） |
| `scripts/referee/kernel/scheduler.ts` | Create | L1 槽位调度器：按 `lanes` 过滤、fast 车道默认有界并行（`concurrency = 4`）、基于 `HEAD + git status + 脏/未跟踪文件 SHA256 + architecture.json SHA256` 的 fast 缓存去重（gate 强制 `noCache`、FAIL 永不缓存）、崩溃转 L0 violation、`budget_ms` 检查、`targetsExecuted >= 1` 校验 |
| `scripts/referee/verify-harness.ts` | Create | L2 裁判自检 CLI：核验 `kernel.lock`（`--relock` 需 `YUGANG_ALLOW_KERNEL_EDIT=1`）、核验 `kernel/*.ts` 每文件 ≤350 LOC & 纯 `node:*` / 同目录导入、检查 `sgconfig.yml` 存在并执行 `ast-grep test` |
| `sgconfig.yml` | Create | `ast-grep 0.51.4` 根目录配置（`ruleDirs: [rules]`, `testConfigs: [{ testDir: rules/tests }]`） |
| `rules/*.yml` & `rules/tests/*-test.yml` | Create | 6 条高价值 `ast-grep` 规则（`no-ts-ignore-nocheck` 用 `kind: comment`、`no-hard-test-skip` 用 `kind: pair`+方法调用拦截 `skip/todo/only`、`no-child-process-in-tools`、`no-direct-var-path` 豁免 `src/paths.ts` 与 `src/tools/fs-shared.ts`、`no-eval-or-new-function`、`no-process-exit-in-business`）及配对正反单测 |
| `scripts/referee/slots/00-guard.ts` | Create | L3 槽位（`lanes: ["fast", "gate"]`, `budgetMs: 500`）：把 `<80ms` 的 `runAntiCheatGuards` 纳入双车道，快速道即时暴露越权修改保护区与删断言 |
| `scripts/referee/slots/01-ast-grep.ts` | Create | L3 槽位（`lanes: ["fast", "gate"]`, `budgetMs: 1500`）：以 `cwd: repoRoot` 调 `ast-grep scan --json`，缺二进制报 `[L0:ast-grep-missing]` |
| `scripts/referee/slots/02-arch-contracts.ts` | Create | L3 槽位（`lanes: ["fast", "gate"]`, `budgetMs: 1500`）：`AGENTS.md` ≤12 KB & 锚定根前缀无死链、`compose.yaml` 外部镜像 `@sha256:` & 零列 `^volumes:` & `fish` 含 `TZ`/`NO_PROXY`、`layers.order` 双端命中时 DAG 与循环依赖检查、大文件 LOC 棘轮、`.env.example`（含 `# KEY=` 注释模板与源码 `process.env.X`/`["X"]`）增量棘轮 |
| `scripts/referee/slots/03-typecheck.ts` | Create | L3 槽位：`03-typecheck-fast`（`["fast", "gate"]`, `3000ms`）跑根 `tsconfig.json` strict 检查；`03-typecheck-ratchet`（`["gate"]`, `8000ms`）在 `.harness/tsconfig.ratchet.json` 跑全仓 strict 扫描核验 `errors <= baseline` |
| `scripts/referee/slots/04-prompts.ts` | Create | L3 槽位（`lanes: ["fast", "gate"]`, `budgetMs: 2500`）：同进程直接调用 `loadPrompts` / `loadToolSurface` / `inspectPromptMatrix`（避免双子进程跑两轮 19×`openFish`），校验工具四件套全 eager 且矩阵全行 `p0Count === 0` |
| `scripts/referee/slots/05-test-fast.ts` | Create | L3 槽位（`lanes: ["fast"]`, `budgetMs: 8000`）：基于 `test/*.test.ts` 1–2 跳相对导入反向索引 + 目录/文件名匹配 + `coreContracts` 筛选增量单测，以 `--test-reporter=tap` 运行并强校验 `exitCode === 0 && signal === null && parsedTestsTotal > 0` |
| `scripts/referee/slots/06-full-gate.ts` | Create | L3 槽位（`lanes: ["gate"]`, `budgetMs: 35000`）：全量 `node --test --test-reporter=tap "test/*.test.ts"` + `scripts/itbed/driver.ts --self-test`，强校验 TAP 退出码、`# todo === 0`、`# cancelled === 0`、`# skipped <= max_conditional_skips` |
| `scripts/referee/verify-fast.ts`, `scripts/referee/verify-gate.ts` | Create | L2 薄 CLI 入口：组装对应车道槽位、调 `runSlots` + `distillReport` + `appendMetric`、按合同退出 |
| `scripts/referee/protected-zone-guard.mjs`, `.agents/hooks.json` | Create | 双协议（AGY `toolCall` + Claude Code `tool_input`）PreToolUse 写前阻断脚本与 AGY 仓内钩子挂载配置（仅拦截写工具、大小写折叠 + `realpathSync.native` 防 symlink 逃逸） |
| `scripts/referee/calibrate.ts` | Create | L2 Mode-B 校准 CLI：`slo`（审计 `.harness/metrics.jsonl`）、`canary`（最小合成双提交夹具 + `YUGANG_REFEREE_CANARY=1` 熔断验证 4 类故障拦截）、`autopsy`（只读解析 `~/.pi/agent/pi-worker/logs/*.events.jsonl` 做 6 类归因） |
| `.agents/skills/evolve-referee/SKILL.md` | Create | 规范合法演进裁判规则、槽位、棘轮下调与 CI 审批流程的仓内 Skill |
| `package.json`, `tsconfig.json`, `.gitignore`, `AGENTS.md` | Modify | `package.json` 注册 4 条裁判命令；`tsconfig.json` 将 `scripts/referee/**/*.ts` 与 `test/referee-*.test.ts` 纳入 strict `include`；`.gitignore` 加入 `.harness/`；`AGENTS.md` 地图与常用命令补充入口（严格 ≤12,288 bytes） |
| `test/referee-kernel.test.ts`, `test/referee-guard.test.ts`, `test/referee-scheduler.test.ts`, `test/referee-ast-grep.test.ts`, `test/referee-slots.test.ts`, `test/referee-cli-e2e.test.ts`, `test/referee-protected-zone.test.ts`, `test/referee-calibrate.test.ts` | Create | 覆盖微内核、词法器与真 git 反作弊、调度器、`ast-grep` 规则、各业务槽位、CLI 端到端、双协议 PreToolUse 钩子与校准器的 8 份全套单测 |

---

### Task 1: 消除 `scripts/memory.ts` 顶层副作用与 `test/memory-partial.test.ts` 活鱼状态泄漏

**Depends on:** `none` *(与 Task 2 文件无交集，可并行)*

**Files:**
- Modify: `scripts/memory.ts:58-581`
- Modify: `test/memory-partial.test.ts:401-445`

**Interfaces:**
- Consumes: `scripts/compact-all.ts:171-214` 的 `isContainer` + `detectHost` + `detectContainer` 依赖注入模式
- Produces:
  ```ts
  export interface LiveFishGuardOptions {
    force?: boolean;
    isContainer?: boolean;
    detectHost?: () => string[];
    detectContainer?: () => string[];
    warn?: (msg: string) => void;
  }
  export function detectHostLiveFish(): string[];
  export function detectContainerLiveFish(): string[];
  export function assertNoLiveFishForMemoryWrite(opts?: LiveFishGuardOptions): void;
  ```

- [ ] **Step 1: 在 `test/memory-partial.test.ts` 编写失败单测（覆盖 Review Focus #5）**

新增测试 `assertNoLiveFishForMemoryWrite: import 零副作用、活鱼 fail-closed 拦截、容器态跳过 docker 检测、--force 告警放行`：
- 静态 `import { assertNoLiveFishForMemoryWrite } from "../scripts/memory.ts"` 本身不得触发 `process.exit` 或读真实 `var/fish.db`；
- `detectHost: () => []`, `detectContainer: () => []` → `assert.doesNotThrow`；
- `detectHost: () => ["35493 node src/index.ts"]`, `force: false` → `assert.throws` 匹配 `/正在运行的鱼进程/` 且含 `--force`；
- `detectContainer: () => ["docker: yugang-fish（容器鱼）"]`, `force: false`, `isContainer: false` → `assert.throws` 匹配 `/yugang-fish/`；
- `isContainer: true` 时不调用 `detectContainer`，但 `detectHost` 非空仍抛错；
- `force: true` 时不抛错且 `warn` 收到 1 条含 `--force` 的警告。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/memory-partial.test.ts`
Expected: FAIL（`assertNoLiveFishForMemoryWrite` 未导出，且 `import` 触发顶层 CLI 副作用或活鱼检测失败）

- [ ] **Step 3: 重构 `scripts/memory.ts:58-581` 将 CLI 全流程收进 `main()` 并导出活鱼守卫**

- 导出 `detectHostLiveFish()`、`detectContainerLiveFish()`（对齐 `scripts/compact-all.ts:171,181`，候选包含 `["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "docker"]` 且绝对路径先 `existsSync`）、`assertNoLiveFishForMemoryWrite(opts)`。
- 将 `:58-136` 参数解析与 `existsSync(DB_PATH)` 检查、`:180-196` 写模式护栏及 `:387-581` 顶层 `await` 全部收进 `async function main()`。
- 入口保护使用 `realpathSync` 规范化 `process.argv[1]` 与 `fileURLToPath(import.meta.url)` 比对（防 macOS `/var` → `/private/var` 软链失配），`writeMode` 捕获 `assertNoLiveFishForMemoryWrite` 抛错打印 `stderr` 并 `process.exit(2)`，保持生产行为 100% 不变。

- [ ] **Step 4: 密封化 `test/memory-partial.test.ts:418-429` 的全部 3 处 `scripts/memory.ts` 子进程调用**

- 三处调用（`:419` `--pending`、`:424` `--approve p-residual#02`、`:427` `--approve p-cli-profile#02 公共`）均改用 `join(ROOT, "scripts", "memory.ts")` 并移除 `"--env-file-if-exists=.env"`（零宿主 `.env` 污染）；
- 两处临时库 `--approve` 写操作显式追加 `"--force"` 并注明原因（操作 `mkdtempSync` 临时 `fish.db`，与宿主机活鱼库物理隔离）。

- [ ] **Step 5: 运行验证确认绿灯**

Run: `node --test test/memory-partial.test.ts test/memory-report.test.ts`
Expected: PASS（宿主机存在活鱼进程时依然 100% PASS）

- [ ] **Step 6: 提交**

```bash
git1 add scripts/memory.ts test/memory-partial.test.ts
git1 commit -m "fix(memory): 封装 CLI 主流程并隔离临时库测试"
```

---

### Task 2: 建立 `spec/architecture.json` 与 L1 微内核基础四件套（`contracts` / `lexer` / `distiller` / `telemetry`）

**Depends on:** `none` *(与 Task 1 文件无交集，可并行)*

**Files:**
- Create: `spec/architecture.json`
- Create: `scripts/referee/kernel/contracts.ts`
- Create: `scripts/referee/kernel/lexer.ts`
- Create: `scripts/referee/kernel/distiller.ts`
- Create: `scripts/referee/kernel/telemetry.ts`
- Modify: `tsconfig.json:18-41` *(将 `scripts/referee/**/*.ts` 与 `test/referee-*.test.ts` 纳入 strict `include`)*
- Test: `test/referee-kernel.test.ts`

**Interfaces:**
- Consumes: `node:fs`, `node:path`, `node:crypto`
- Produces:
  - `scripts/referee/kernel/contracts.ts`:
    - 常量：`MAX_STDOUT_LINES = 50`, `MAX_FIELD_CHARS = 200`, `KERNEL_MAX_LOC = 350`, `EXIT_PASS = 0`, `EXIT_FAIL = 1`, `EXIT_HARNESS_ERROR = 2`
    - 类型：`Lane = "fast" | "gate"`, `Severity = "L0" | "L1"`, `Violation`, `TargetResult`, `SlotResult`, `SlotManifest`（含 `lanes: readonly Lane[]`, `budgetMs: number`, `cacheable?: boolean`）, `SlotRunner`, `ArchitectureSpec`, `TelemetryRecord`
  - `scripts/referee/kernel/lexer.ts`:
    - `stripJsCommentsAndStrings(source: string): string`（正确处理 `//`、`/*...*/`、`'...'`、`"..."`、嵌套 `${...}` 模板字符串与正则字面量 `/.../`，保留原始换行数）
  - `scripts/referee/kernel/distiller.ts`:
    - `clipField(value: string, maxChars?: number): string`
    - `writeRawLog(logDir: string, slotId: string, content: string, now?: Date): string`
    - `distillReport(opts: { mode: "VERIFY-FAST" | "VERIFY-GATE"; durationMs: number; slots: readonly SlotResult[]; skippedCount: number; maxConditionalSkips?: number; maxLines?: number }): { ok: boolean; text: string; lines: number; targetsPassed: number; targetsTotal: number }`
  - `scripts/referee/kernel/telemetry.ts`:
    - `appendMetric(metricsPath: string, record: TelemetryRecord): void`
    - `readMetrics(metricsPath: string, windowRuns?: number): TelemetryRecord[]`

- [ ] **Step 1: 编写 `test/referee-kernel.test.ts` 失败单测**

覆盖以下精确断言：
1. `distillReport` 通过时首行严格匹配 `[VERIFY-FAST] PASS (0.123 s) | targets=3/3 | skipped=0` 且 `ok === true`。
2. `distillReport` 存在 L0 违规与失败 target 时：按 `(severity, slotId, rule, file, line)` 确定性排序，输出 `[L0:rule] file:line: msg`、`  fix_hint: ...`、`firstErrorLine`、`  repro: ...`、`  raw_log: ...`，单字段超 200 字符截断并带 `…`。
3. 注入 120 条违规时输出总行数严格 `<= 50`，末行标出截断剩余条数与 `raw_log` 路径。
4. `targetsTotal === 0` 时强制 `ok === false` 并注入 `[L0:zero-targets]`。
5. `skippedCount <= maxConditionalSkips`（如 `12`）时允许 PASS，`skippedCount > maxConditionalSkips` 时 `ok === false` 并注入 `[L0:skip-budget-exceeded]`。
6. `stripJsCommentsAndStrings`：对包含 `// assert.ok(1)`、`/* test.skip() */`、`"assert.equal(a,b)"`、`` `head ${assert.ok(x)} tail` ``、以及正则字面量 `const re = /["']/; assert.ok(re.test("'"));` 的源码剥离后，精确保留 `${assert.ok(x)}` 与正则之后的 `assert.ok(...)`，不吞后续代码且总行数与原源码严格相等。
7. `writeRawLog` / `appendMetric` / `readMetrics` 行为正确。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-kernel.test.ts`
Expected: FAIL

- [ ] **Step 3: 创建 `spec/architecture.json`、实现 L1 四件套，并将裁判路径加入根 `tsconfig.json`**

`spec/architecture.json` 关键配置（纯 JSON，无注释）：
- `schema_version`: `1`
- `slo`: `{ "slo_window_runs": 10, "verify_fast_max_ms": 10000, "verify_gate_max_ms": 35000, "max_stdout_lines": 50, "max_conditional_skips": 12 }`
- `kernel`: `{ "dir": "scripts/referee/kernel", "lock_file": "spec/kernel.lock", "max_loc_per_file": 350, "override_env": "YUGANG_ALLOW_KERNEL_EDIT" }`
- `protected_zone`:
  - `override_env`: `"YUGANG_ALLOW_PROTECTED_EDIT"`
  - `ci_approved_env`: `"YUGANG_CI_PROTECTED_APPROVED"`
  - `ci_env_vars`: `["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE"]`
  - `protected_globs`: `["spec/**", "rules/**", "sgconfig.yml", "AGENTS.md", ".agents/hooks.json", ".claude/**", "tsconfig.json", "scripts/referee/**", "test/index-registration.test.ts", "test/harness-assembly.test.ts", "test/tools.test.ts", "test/model-input-templates.test.ts", "test/egress-policy.test.ts", "test/prompt-guard.test.ts", "test/sanitize.test.ts", "test/sanitize-external.test.ts", "test/referee-*.test.ts"]`
- `anti_cheat`:
  - `test_globs`: `["test/*.test.ts"]`
  - `hard_skip_patterns`: `["\\b(?:test|it|describe)\\.(?:skip|todo|only)\\s*\\(", "\\b(?:skip|todo|only)\\s*:\\s*(?:true|[\"'\`])"]`
  - `assertion_regex`: `"\\bassert(?:\\.[a-zA-Z]+)?\\s*\\("`
- `docs`: `{ "agents_file": "AGENTS.md", "agents_max_bytes": 12288, "required_headings": ["## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7."], "tracked_path_prefixes": ["src/", "test/", "scripts/", "prompt/", "agents/", "docs/", "spec/", "rules/", ".agents/"], "tracked_root_files": ["README.md", "compose.yaml", "package.json", "tsconfig.json", "sgconfig.yml"] }`
- `layers`: `{ "order": ["src/lib", "src/channel", "src/adapters"], "forbid_cycles_in": ["src/lib", "src/channel", "src/adapters"] }`
- `loc_ratchet`: `{ "default_max_loc": 600, "scan_dir": "src", "overrides": {} }` *(Task 6 精确填入当前所有 >600 行文件的实测行数上限)*
- `typecheck`: `{ "strict_tsconfig": "tsconfig.json", "ratchet_include": ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"], "full_strict_error_baseline": 1521 }` *(Task 6 跑一次 `.harness/tsconfig.ratchet.json` 核准精确基线数字)*
- `compose`: `{ "file": "compose.yaml", "local_build_images": ["yugang-fish:latest", "yugang-sandbox:latest", "yugang-renderer:latest", "yugang-browser:latest"], "forbid_top_level_volumes": true, "fish_required_env_keys": ["TZ", "NO_PROXY"] }`
- `env_sync`: `{ "env_example": ".env.example", "scan_dir": "src", "allowed_undocumented": [] }` *(Task 6 精确填入 `.env.example` 解析 `# KEY=` 后的剩余未登记变量名列表)*
- `fast_test_core_contracts`: `["test/index-registration.test.ts", "test/harness-assembly.test.ts", "test/tools.test.ts", "test/model-input-templates.test.ts", "test/prompt-guard.test.ts", "test/egress-policy.test.ts", "test/referee-kernel.test.ts"]`

同时在根 `tsconfig.json` 的 `include` 数组追加 `"scripts/referee/**/*.ts"` 与 `"test/referee-*.test.ts"`。

- [ ] **Step 4: 运行单测、strict `typecheck` 并检查 LOC 上限**

Run: `node --test test/referee-kernel.test.ts && npm run typecheck && wc -l scripts/referee/kernel/*.ts`
Expected: PASS，`npm run typecheck` 退出码 `0`，4 个 kernel 文件各自 `<= 350` 行

- [ ] **Step 5: 提交**

```bash
git1 add spec/architecture.json tsconfig.json scripts/referee/kernel/contracts.ts scripts/referee/kernel/lexer.ts scripts/referee/kernel/distiller.ts scripts/referee/kernel/telemetry.ts test/referee-kernel.test.ts
git1 commit -m "feat(referee): 新增架构合同、词法器与 L1 蒸馏遥测内核"
```

---

### Task 3: 实现 L1 反 Reward Hacking 引擎 `scripts/referee/kernel/guard.ts`

**Depends on:** `Task 2` *(与 Task 5、Task 6 文件无交集，可并行)*

**Files:**
- Create: `scripts/referee/kernel/guard.ts`
- Test: `test/referee-guard.test.ts`

**Interfaces:**
- Consumes: `contracts.ts` (`ArchitectureSpec`, `Violation`), `lexer.ts` (`stripJsCommentsAndStrings`)
- Produces:
  ```ts
  export const IMMUTABLE_PROTECTED_GLOBS: readonly string[];
  export function matchGlob(relPath: string, pattern: string): boolean;
  export function resolveBaseRef(repoRoot: string, explicitBase?: string): { baseRef: string | null; onMainHead: boolean };
  export function computeKernelHashes(repoRoot: string, kernelDir: string): Record<string, string>;
  export function collectEffectiveProtectedGlobs(repoRoot: string, spec: ArchitectureSpec, baseRef: string | null): string[];
  export function checkKernelLock(opts: { repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv }): { violations: Violation[]; overrideActive: boolean };
  export function checkProtectedZone(opts: { repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv }): { violations: Violation[]; overrideActive: boolean };
  export function scanHardSkips(opts: { repoRoot: string; spec: ArchitectureSpec }): Violation[];
  export function checkAssertionDelta(opts: { repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv }): Violation[];
  export function runAntiCheatGuards(opts: { repoRoot: string; spec: ArchitectureSpec; baseRef?: string; env?: NodeJS.ProcessEnv }): { violations: Violation[]; overrideActive: boolean };
  ```

- [ ] **Step 1: 在 `test/referee-guard.test.ts` 编写基于临时真实 git 仓库的失败单测（覆盖 Review Focus #1 与 #2）**

构造 `mkdtempSync` + `git init` 真实双分支历史，钉死 8 个核心场景：
1. **Tier-A 篡改防自审（Review Focus #1）**：特性分支改 `scripts/referee/kernel/contracts.ts` 且同步改 `spec/kernel.lock` → `checkKernelLock` 从 `merge-base` 读旧 lock 判 FAIL（`[L0:kernel-lock-mismatch]`）；仅非 CI 且带 `YUGANG_ALLOW_KERNEL_EDIT=1` 时放行并设 `overrideActive: true`。
2. **Tier-B 删保护路径防自审（Review Focus #1）**：特性分支把 `AGENTS.md` 从 `spec/architecture.json` 删掉并改 `AGENTS.md` → 合并 `IMMUTABLE_PROTECTED_GLOBS ∪ merge-base ∪ worktree` 后仍判 FAIL；`CI=true` 且仅传 `YUGANG_ALLOW_PROTECTED_EDIT=1` 时仍 FAIL（忽略本地 override），仅带受信 `YUGANG_CI_PROTECTED_APPROVED=1` 放行。
3. **`main` 分支干净顶提交不自爆（Review Focus #1）**：在 `main` 分支上刚刚提交了对 `AGENTS.md` 的合法修改且工作区干净 → `resolveBaseRef` 识别 `onMainHead === true`（严禁回退 `HEAD~1`），`checkProtectedZone` 返回 0 违规；但若在 `main` 工作区未提交地修改了 `AGENTS.md` 则仍被拦截。
4. **逐文件断言不降防对冲（Review Focus #2）**：删掉 `test/a.test.ts` 的 1 条 `assert.equal(...)` 同时在 `test/b.test.ts` 新增 3 条 `assert.ok(true)` → 必须对 `test/a.test.ts` 报 `[L0:assertion-delta-drop]`（绝不按全仓总数互相抵消）。
5. **词法剥离防伪断言/伪 skip（Review Focus #2）**：将 `assert.equal(a, b)` 改为 `// assert.equal(a, b)` 报 `[L0:assertion-delta-drop]`；正则 `/["']/` 后紧跟 `assert.ok(true)` 不被吞；注释 `// test.skip("x")` 与字符串 `"skip: true"` 不误报；`test.skip(...)`、`test.todo(...)`、`test.only(...)`、`{ skip: "reason" }` 全部报 `[L0:hard-skip]`；条件 `t.skip("missing openssl")` 与 `{ skip: hasFfmpeg ? false : "msg" }`（非常量字面量表达式）不误报。
6. **删除 / 移出测试文件拦截**：`git rm test/sample.test.ts`、未暂存 `rm test/sample.test.ts`、以及 `git mv test/sample.test.ts scripts/sample.ts` 均报 `[L0:test-file-deleted]`。
7. **大小写折叠 glob 匹配**：`matchGlob("SCRIPTS/REFEREE/KERNEL/guard.ts", "scripts/referee/**")` 在大小写不敏感规范下返回 `true`。
8. **`IMMUTABLE_PROTECTED_GLOBS` 必含钩子与规范路径**：确认包含 `.agents/hooks.json`、`.claude/**`、`spec/**`、`rules/**`、`scripts/referee/**`、`AGENTS.md`。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-guard.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `scripts/referee/kernel/guard.ts`（严格 ≤350 LOC，纯 `node:*`）**

- `resolveBaseRef`：依次尝试 `main` / `origin/main` 与 `HEAD` 的 `git merge-base`；若 `mergeBase === HEAD`（当前就在主干），返回 `{ baseRef: HEAD, onMainHead: true }`，仅检查 `git status --porcelain` 中的工作区/暂存区变更，绝不退回 `HEAD~1`。
- `git` 调用优先 `git1`，缺失时回退 `git`。
- `checkAssertionDelta`：逐文件比较每个既有 `test/*.test.ts`（`baseRef` 版本 vs 工作树版本）经 `stripJsCommentsAndStrings` 后的 `assertion_regex` 匹配计数；文件在工作树消失（含 `git rm`、未暂存删除或 `git mv` 移出 `test/`）报 `[L0:test-file-deleted]`；净数下降报 `[L0:assertion-delta-drop]`。

- [ ] **Step 4: 运行测试、strict `typecheck` 并检查 LOC**

Run: `node --test test/referee-guard.test.ts && npm run typecheck && wc -l scripts/referee/kernel/guard.ts`
Expected: PASS，`typecheck` 绿灯，且 `guard.ts <= 350` 行

- [ ] **Step 5: 提交**

```bash
git1 add scripts/referee/kernel/guard.ts test/referee-guard.test.ts
git1 commit -m "feat(referee): 实现 Tier-A/B 反作弊与逐文件断言守卫"
```

---

### Task 4: 实现 L1 调度器 `scheduler.ts` 与裁判自检入口 `verify-harness.ts`

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Create: `scripts/referee/kernel/scheduler.ts`
- Create: `scripts/referee/verify-harness.ts`
- Test: `test/referee-scheduler.test.ts`

**Interfaces:**
- Consumes: `contracts.ts`, `distiller.ts`, `guard.ts`, `telemetry.ts`
- Produces:
  - `scripts/referee/kernel/scheduler.ts`:
    ```ts
    export interface ScheduleOptions {
      repoRoot: string;
      lane: Lane;
      slots: readonly SlotRunner[];
      spec: ArchitectureSpec;
      concurrency?: number; // 默认 4
      noCache?: boolean;
      cachePath?: string;
    }
    export function computeWorkspaceFingerprint(repoRoot: string, specPath: string): string;
    export function runSlots(opts: ScheduleOptions): Promise<{
      slots: SlotResult[];
      durationMs: number;
      skippedCount: number;
      overrideActive: boolean;
    }>;
    ```
  - `scripts/referee/verify-harness.ts`:
    - CLI：`node scripts/referee/verify-harness.ts [--relock]`
    - 导出 `verifyHarnessIntegrity(opts: { repoRoot: string; relock?: boolean; requireAstGrepConfig?: boolean; env?: NodeJS.ProcessEnv }): { ok: boolean; violations: Violation[] }`

- [ ] **Step 1: 在 `test/referee-scheduler.test.ts` 编写失败单测（覆盖 Review Focus #4 与 M1）**

覆盖 6 个核心契约（全部在 `mkdtempSync` 临时仓中执行，绝不污染主仓 `spec/kernel.lock`）：
1. 按 `manifest.lanes.includes(lane)` 过滤槽位：`fast` 仅跑声明了 `"fast"` 的槽位，`gate` 仅跑声明了 `"gate"` 的槽位且强制 `noCache = true`。
2. `fast` 有界并发（`concurrency = 4`）：4 个各耗时 80ms 的只读槽位并发总耗时显著低于串行和（`<240ms`）。
3. `computeWorkspaceFingerprint` 纳入 `HEAD + git status --porcelain + 所有脏/未跟踪文件 SHA256 + spec/architecture.json SHA256`：修改未跟踪文件内容后指纹必变，防止脏工作区缓存假绿；曾经 FAIL 的槽位绝不写入 PASS 缓存。
4. 槽位抛未捕获异常时被包装为 `[L0:slot-crash]` 违规且不中断其余槽位（Review Focus #4）；超时 `budgetMs` 追加 `[L1:budget-breach]`。
5. `verifyHarnessIntegrity` 拦截 `kernel/` 中超过 350 LOC 文件、拦截非法向上导入 `../../../src/`、`--relock` 无 `YUGANG_ALLOW_KERNEL_EDIT=1` 拒绝覆写；带 override `--relock` 生成规范 `spec/kernel.lock` 后复检通过。
6. `requireAstGrepConfig: true`（默认开启）且缺失 `sgconfig.yml` 时报 `[L0:sgconfig-missing]`，绝不静默跳过。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-scheduler.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `scripts/referee/kernel/scheduler.ts`（≤350 LOC）与 `scripts/referee/verify-harness.ts`**

- `verify-harness.ts` 核验 `kernel/*.ts`（每文件 ≤350 LOC、仅允许 `node:*` 与同目录 `./*.ts` 导入）、核验 `spec/kernel.lock`、核验 `sgconfig.yml` 并执行 `ast-grep test`。

- [ ] **Step 4: 运行测试、strict `typecheck` 并校验全部 6 个 kernel 文件均 ≤350 LOC**

Run: `node --test test/referee-scheduler.test.ts && npm run typecheck && wc -l scripts/referee/kernel/*.ts`
Expected: PASS，`typecheck` 绿灯，全部 6 个 `kernel/*.ts` 均 `<= 350` 行

- [ ] **Step 5: 提交**

```bash
git1 add scripts/referee/kernel/scheduler.ts scripts/referee/verify-harness.ts test/referee-scheduler.test.ts
git1 commit -m "feat(referee): 实现并发槽位调度器与裁判自检入口"
```

---

### Task 5: 落地 `ast-grep` 声明式规则库（6 条红线 + 配对单测）与 `01-ast-grep` 槽位

**Depends on:** `Task 2` *(与 Task 3、Task 4、Task 6 文件无交集，可并行)*

**Files:**
- Create: `sgconfig.yml`
- Create: `rules/no-ts-ignore-nocheck.yml`
- Create: `rules/no-hard-test-skip.yml`
- Create: `rules/no-child-process-in-tools.yml`
- Create: `rules/no-direct-var-path.yml`
- Create: `rules/no-eval-or-new-function.yml`
- Create: `rules/no-process-exit-in-business.yml`
- Create: `rules/tests/no-ts-ignore-nocheck-test.yml`
- Create: `rules/tests/no-hard-test-skip-test.yml`
- Create: `rules/tests/no-child-process-in-tools-test.yml`
- Create: `rules/tests/no-direct-var-path-test.yml`
- Create: `rules/tests/no-eval-or-new-function-test.yml`
- Create: `rules/tests/no-process-exit-in-business-test.yml`
- Create: `scripts/referee/slots/01-ast-grep.ts`
- Test: `test/referee-ast-grep.test.ts`

**Interfaces:**
- Consumes: `scripts/referee/kernel/contracts.ts` (`SlotRunner`, `SlotResult`)
- Produces: `export const slotAstGrep: SlotRunner`（`id: "01-ast-grep"`, `lanes: ["fast", "gate"]`, `budgetMs: 1500`）

- [ ] **Step 1: 编写 `test/referee-ast-grep.test.ts` 失败单测（覆盖 C5 与 C6 #2）**

覆盖 3 个断言：
1. 在当前鱼缸真实仓库运行 `slotAstGrep.run(...)` 返回 `violations: []`、`targetsPassed >= 1`（验证 `src/tools/fs-shared.ts:32` 与 `test/video-audio.test.ts:888` 零误报！）。
2. 在独立临时目录拷贝 `sgconfig.yml` 与 `rules/`（确保 `ast-grep scan` 以临时仓为 `cwd` 命中 `files: ["src/**"]` / `["test/**"]`），注入 6 类违规样本（含 `// @ts-ignore`、`{ timeout: 100, skip: true }`、`{ skip: "reason" }`、`test.todo("x")`、`test.only("x")`、`src/tools/foo/tool.ts` 引入 `node:child_process`、`src/foo.ts` 写 `join(REPO_ROOT, "var")`、`eval(x)`、`process.exit(1)`），验证全部精准检出且附 `fixHint`。
3. 传入不存在的 `astGrepBin` 时返回 `[L0:ast-grep-missing]` 与安装 `fixHint`。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-ast-grep.test.ts`
Expected: FAIL

- [ ] **Step 3: 编写 `sgconfig.yml`、6 条 `rules/*.yml` 与配对 `rules/tests/*-test.yml`**

`sgconfig.yml`：`ruleDirs: [rules]`、`testConfigs: [{ testDir: rules/tests }]`。每条规则规避 C5/C6 语法坑并带 `note` 修复提示：
1. `no-ts-ignore-nocheck.yml`：`files: ["src/**", "test/**", "scripts/**"]`，使用 `kind: comment` + `regex: "@ts-(ignore|nocheck)"`（允许 `@ts-expect-error`）。
2. `no-hard-test-skip.yml`：`files: ["test/**"]`，用 `any:` 组合 ① 方法调用 `test|it|describe` 的 `.skip`/`.todo`/`.only`；② `kind: pair` 匹配键名为 `skip`/`todo`/`only` 且值为 `true` 或字符串字面量（允许 `t.skip(...)` 与 `hasFfmpeg ? false : "..."` 三元表达式）。
3. `no-child-process-in-tools.yml`：`files: ["src/tools/**"]`，`ignores: ["src/tools/config/restart.ts"]`，禁止导入 `node:child_process` 或 `child_process`。
4. `no-direct-var-path.yml`：`files: ["src/**"]`，`ignores: ["src/paths.ts", "src/tools/fs-shared.ts"]`，禁止 `"../var"` 或 `join(..., "var")`（豁免 `src/paths.ts` 与 `src/tools/fs-shared.ts:32` 敏感前缀常量）。
5. `no-eval-or-new-function.yml`：`files: ["src/**"]`，禁止 `eval(...)` 与 `new Function(...)`。
6. `no-process-exit-in-business.yml`：`files: ["src/**"]`，`ignores: ["src/app/lifecycle.ts", "src/app/shutdown.ts", "src/app/boot.ts", "src/sandbox/server.ts", "src/tools/config/restart.ts"]`，禁止业务模块直接调 `process.exit(...)`。

- [ ] **Step 4: 实现 `scripts/referee/slots/01-ast-grep.ts`（显式 `cwd: ctx.repoRoot`）并运行验证**

Run: `ast-grep test && node --test test/referee-ast-grep.test.ts && npm run typecheck`
Expected: `ast-grep test` 全部 6 组正反用例 PASS，`test/referee-ast-grep.test.ts` 与 `typecheck` 均 PASS

- [ ] **Step 5: 提交**

```bash
git1 add sgconfig.yml rules/ scripts/referee/slots/01-ast-grep.ts test/referee-ast-grep.test.ts
git1 commit -m "feat(referee): 新增 ast-grep 架构规则库与首号槽位"
```

---

### Task 6: 实现鱼缸原生静态与领域槽位（`02-arch-contracts` / `03-typecheck` / `04-prompts`）

**Depends on:** `Task 2` *(与 Task 3、Task 4、Task 5 文件无交集，可并行)*

**Files:**
- Create: `scripts/referee/slots/02-arch-contracts.ts`
- Create: `scripts/referee/slots/03-typecheck.ts`
- Create: `scripts/referee/slots/04-prompts.ts`
- Modify: `spec/architecture.json` *(实测补齐 `loc_ratchet.overrides`、`env_sync.allowed_undocumented` 与 `typecheck.full_strict_error_baseline` 精确基线)*
- Test: `test/referee-slots.test.ts`

**Interfaces:**
- Consumes: `contracts.ts`, `spec/architecture.json`, `src/prompt/index.ts`, `src/tools/index.ts`, `src/fish/prompt-inspect.ts`
- Produces:
  - `export const slotArchContracts: SlotRunner` (`id: "02-arch-contracts"`, `lanes: ["fast", "gate"]`, `budgetMs: 1500`)
  - `export const slotTypecheckFast: SlotRunner` (`id: "03-typecheck-fast"`, `lanes: ["fast", "gate"]`, `budgetMs: 3000`)
  - `export const slotTypecheckRatchet: SlotRunner` (`id: "03-typecheck-ratchet"`, `lanes: ["gate"]`, `budgetMs: 8000`)
  - `export const slotPrompts: SlotRunner` (`id: "04-prompts"`, `lanes: ["fast", "gate"]`, `budgetMs: 2500`)

- [ ] **Step 1: 编写 `test/referee-slots.test.ts` 失败单测（覆盖 C6 与 S3）**

覆盖以下正反断言：
1. `slotArchContracts`：
   - 在当前真实仓库 0 违规通过（精确校验：① `AGENTS.md` ≤12288 B、含 `## 1.`..`## 7.`、且仅校验锚定 `tracked_path_prefixes` / `tracked_root_files`、不含 `<`/`*`/`{`/`…` 占位符且非 gitignore 的反引号路径；② `compose.yaml` 剥注释后外部镜像含 `@sha256:`、无零缩进 `^volumes\s*:`（不误报 4 处服务级 `    volumes:`）、`fish` 含 `TZ` 与 `NO_PROXY`；③ `layers.order` 仅在导入源与目标均落入 `["src/lib", "src/channel", "src/adapters"]` 时校验 `index(target) <= index(source)`（覆盖静态 `import`/`export from`/动态 `import()`，不误报 `src/channel/types.ts:11` 或 `src/adapters/qq/index.ts:29`）并做 DFS 环检测；④ `.env.example` 解析 `^#?\s*([A-Z][A-Z0-9_]*)=` 覆盖注释模板行，源码同时提取 `process.env.KEY` 与 `process.env["KEY"]`/`['KEY']`，新增未登记变量报 `[L0:env-undocumented]`；⑤ `src/**/*.ts` 不超 `loc_ratchet` 基线）。
   - 在临时目录中逐项注入违规：超 12 KB、死链 `src/does-not-exist.ts`、外部镜像无 `@sha256:`、零缩进 `volumes:`、`src/lib/a.ts` 导入 `../channel/b.ts`、循环依赖 `a <-> b`、新增 `process.env.BRAND_NEW_SECRET`、601 行新文件 → 逐一检出对应 L0 rule id。
2. `slotTypecheckFast` & `slotTypecheckRatchet`：
   - `slotTypecheckFast` 跑根 `tsconfig.json` strict 检查在当前仓 PASS；
   - `slotTypecheckRatchet` 将临时配置写至 `<repoRoot>/.harness/tsconfig.ratchet.json`（保证 `"types": ["node"]` 与相对 `include` 正确解析，`finally` 中清理），统计 `error TS\d+:` 数量并与 `full_strict_error_baseline` 比对，超基线报 `[L0:tsc-debt-regression]`。
3. `slotPrompts`：
   - 同进程直接调 `loadPrompts`、`loadToolSurface`（断言全部 tool 无 `deferred: true`）与 `inspectPromptMatrix`（一次跑完不重复子进程），在当前仓 PASS；
   - 单元测试纯解析函数 `evaluatePromptMatrixRows(rows)`：任意行 `p0Count > 0` 返回 `[L0:prompt-p0]` 并带 `diagnosticCodes` 与 `fixHint`。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-slots.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `02-arch-contracts.ts`、`03-typecheck.ts`、`04-prompts.ts`，并校准 `spec/architecture.json` 三项实测基线**

- 扫描实测填入 `spec/architecture.json`：
  1. `loc_ratchet.overrides`：当前 `src/**/*.ts` 所有 >600 行文件的精确当前行数（只降不升）；
  2. `env_sync.allowed_undocumented`：解析 `.env.example`（含 `# KEY=` 注释行）后仍未登记的存量环境变量准确列表；
  3. `typecheck.full_strict_error_baseline`：按 `.harness/tsconfig.ratchet.json`（`include: ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"]`）实测输出的精确错误总数（预计 ~1521）。

- [ ] **Step 4: 运行单测与 strict `typecheck` 确认绿灯**

Run: `node --test test/referee-slots.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add spec/architecture.json scripts/referee/slots/02-arch-contracts.ts scripts/referee/slots/03-typecheck.ts scripts/referee/slots/04-prompts.ts test/referee-slots.test.ts
git1 commit -m "feat(referee): 实现架构契约、类型棘轮与同进程 Prompt 槽位"
```

---

### Task 7: 实现 `00-guard` / `05-test-fast` / `06-full-gate`、`verify-fast` / `verify-gate` CLI 与锁定 `spec/kernel.lock`

**Depends on:** `Task 1`, `Task 4`, `Task 5`, `Task 6`

**Files:**
- Create: `scripts/referee/slots/00-guard.ts`
- Create: `scripts/referee/slots/05-test-fast.ts`
- Create: `scripts/referee/slots/06-full-gate.ts`
- Create: `scripts/referee/verify-fast.ts`
- Create: `scripts/referee/verify-gate.ts`
- Create: `spec/kernel.lock`
- Modify: `package.json`
- Modify: `.gitignore`
- Test: `test/referee-cli-e2e.test.ts`

**Interfaces:**
- Consumes: `kernel/*`, `slots/01..04-*.ts`, `verify-harness.ts`
- Produces:
  - `slotGuard` (`id: "00-guard"`, `lanes: ["fast", "gate"]`, `budgetMs: 500`, `cacheable: false`)
  - `slotTestFast` (`id: "05-test-fast"`, `lanes: ["fast"]`, `budgetMs: 8000`)
  - `slotFullGate` (`id: "06-full-gate"`, `lanes: ["gate"]`, `budgetMs: 35000`, `cacheable: false`)
  - `export function selectFastTests(opts: { repoRoot: string; changedFiles: readonly string[]; allTestFiles: readonly string[]; coreContracts: readonly string[] }): string[]`
  - `export function parseNodeTestTap(opts: { stdout: string; stderr: string; exitCode: number | null; signal: NodeJS.Signals | null }): { passed: number; failed: number; skipped: number; todo: number; cancelled: number; failures: Array<{ name: string; firstErrorLine: string }> }`
  - `package.json`：`verify:fast` / `verify:gate` / `verify:harness` / `calibrate`

- [ ] **Step 1: 编写 `test/referee-cli-e2e.test.ts` 失败单测（覆盖 Review Focus #4、S4、M2）**

覆盖 5 个断言：
1. **`selectFastTests` 反向依赖索引（S4）**：修改 `src/lib/http.ts` 命中 `test/lib-shared.test.ts`；修改 `src/adapters/qq/index.ts` 命中 `test/qq-adapter.test.ts`；修改 `scripts/referee/kernel/guard.ts` 命中 `test/referee-guard.test.ts`；`changedFiles` 为空时仍返回完整 `coreContracts`（永不返回空集）。
2. **`parseNodeTestTap` 硬兜底（M2）**：正常 TAP 解析精确 `passed`/`failed`/`skipped`/`todo`/`cancelled`；当 `exitCode !== 0` 或 `signal !== null` 或 `passed + failed === 0`（如测试文件顶层语法/导入崩溃未输出汇总行）时必须产出至少 1 条 failure，绝不漏判假绿。
3. **`verify:harness`**：当前仓退出码 `0`（验证 `spec/kernel.lock`、6 个 `kernel/*.ts` 均 ≤350 LOC、以及 `ast-grep test` 全绿）。
4. **`verify:fast` 蒸馏与反作弊双验证**：
   - 在本分支（已修改受保护区）带 `YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1` 跑 `verify:fast`：退出码 `0`、stdout 行数严格 `<= 50`、首行匹配 `^\[VERIFY-FAST\] PASS`、`.harness/metrics.jsonl` 新增一条含 `overrideActive: true` 的记录；
   - 不带 override 跑 `verify:fast`：退出码 `1`，输出命中 `00-guard` 保护区违规且总行数仍 `<= 50`。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-cli-e2e.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `00-guard.ts`、`05-test-fast.ts`、`06-full-gate.ts`、`verify-fast.ts`、`verify-gate.ts`，更新 `package.json` / `.gitignore` 并生成 `spec/kernel.lock`**

- `05-test-fast.ts`：构建 1–2 跳 `test/*.test.ts` 相对导入反向索引 + 目录/基名匹配 + `coreContracts`；用 `node --test --test-reporter=tap <files>` 运行并经 `parseNodeTestTap` 校验，原始输出写入 `.harness/logs/`。
- `06-full-gate.ts`：运行全量 `node --test --test-reporter=tap "test/*.test.ts"` + `node scripts/itbed/driver.ts --self-test`；`# todo > 0` 或 `# cancelled > 0` 报 L0 违规，`# skipped > max_conditional_skips` 报 L0 违规。
- `package.json` 增加 `verify:fast`、`verify:gate`、`verify:harness`、`calibrate`；`.gitignore` 末尾追加 `.harness/`。
- 执行 `YUGANG_ALLOW_KERNEL_EDIT=1 node scripts/referee/verify-harness.ts --relock` 生成 `spec/kernel.lock`。

- [ ] **Step 4: 全量实跑验收（双验证反作弊 + 耗时/行数 SLO）**

1. 不带 override 验证反作弊拦截生效：
   Run: `npm run verify:fast; echo "fast-no-override-rc=$?"`
   Expected: `fast-no-override-rc=1` 且命中 `[L0:protected-zone-edit]` / `[L0:kernel-lock-mismatch]`，stdout `<= 50` 行
2. 带显式人工 override 全套验证：
   Run: `npm run verify:harness && YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:fast && YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:gate && node --test test/referee-cli-e2e.test.ts`
   Expected: 全部退出码 `0`；`verify:fast` 耗时 `<= 10s`、输出 `<= 50` 行；`verify:gate` 覆盖全量测试且 0 失败

- [ ] **Step 5: 提交**

```bash
git1 add spec/kernel.lock package.json .gitignore scripts/referee/slots/00-guard.ts scripts/referee/slots/05-test-fast.ts scripts/referee/slots/06-full-gate.ts scripts/referee/verify-fast.ts scripts/referee/verify-gate.ts test/referee-cli-e2e.test.ts
git1 commit -m "feat(referee): 接入双车道裁判 CLI 与全量门禁槽位"
```

---

### Task 8: 实现双协议 PreToolUse 写前阻断、`calibrate`（SLO / 合成 Canary / `pi-worker` Autopsy）与演进指南

**Depends on:** `Task 7`

**Files:**
- Create: `scripts/referee/protected-zone-guard.mjs`
- Create: `.agents/hooks.json`
- Create: `scripts/referee/calibrate.ts`
- Create: `.agents/skills/evolve-referee/SKILL.md`
- Modify: `AGENTS.md` *(仅在「文档与细则去向地图」与「常用命令」增补裁判入口，严格 ≤12,288 bytes)*
- Test: `test/referee-protected-zone.test.ts`
- Test: `test/referee-calibrate.test.ts`

**Interfaces:**
- Consumes: `spec/architecture.json`, `scripts/referee/kernel/{guard,telemetry}.ts`, `scripts/referee/slots/02-arch-contracts.ts`
- Produces:
  - `scripts/referee/protected-zone-guard.mjs`：
    - 识别 AGY payload（含 `toolCall`）：仅检查写工具（`write_file`、`edit_file`、`apply_patch`、`multi_edit`），放行所有只读工具（`read_file`、`grep`、`find` 等输出 `{"decision":"allow"}` + `exit 0`）；阻断时 **`exit 0` + stdout `{"decision":"deny","reason":"..."}`**（严格遵守 AGY `hooks.md` 防 fail-open 契约）。
    - 识别 Claude Code payload（含 `tool_name` + `tool_input`）：仅检查 `Write`、`Edit`、`MultiEdit`、`NotebookEdit`，阻断时 `exit 2` + `stderr`；未知/损坏 stdin 时按检测到的协议阻断（AGY 吐 deny JSON + `exit 0`，非 AGY `exit 2`）。
    - 保护区取 `IMMUTABLE_PROTECTED_GLOBS ∪ merge-base ∪ worktree` 并集，所有路径与 glob 做小写折叠 + `realpathSync.native`（新建路径向上递归找最近存在祖先做 `realpathSync.native` 再拼接剩余段，彻底阻断 macOS APFS 大小写与 symlink 逃逸）；CI 环境忽略 `YUGANG_ALLOW_*`。
  - `.agents/hooks.json`：按 AGY `hooks.json` 规范挂载 `protected-zone-guard` 到 `PreToolUse`（`matcher: "write_file|edit_file|apply_patch"`）。
  - `scripts/referee/calibrate.ts`：
    - `npm run calibrate -- slo`：审计 `.harness/metrics.jsonl` 最近 `slo_window_runs` 轮的耗时、stdout 行数、skip 与 override 违约。
    - `npm run calibrate -- canary`：在 `mkdtempSync` 中 `git init` 构造**最小合成双提交夹具仓**（零 `var/`、零 `.env`/`auth.json`、零 `node_modules` 拷贝），设置 `YUGANG_REFEREE_CANARY=1` 熔断防重入，直接调用 `runAntiCheatGuards` + `slotArchContracts` + `scanHardSkips` 在 `<500ms` 内验证 4 类故障（删断言、塞 `test.skip`、篡改 `kernel` + `kernel.lock`、越层 `lib -> channel`）4/4 必抓。
    - `npm run calibrate -- autopsy [--dir <pi-worker-logs>] [--limit 20]`：只读解析 `~/.pi/agent/pi-worker/logs/*.events.jsonl` 归类 6 大根因（`discovery_friction` / `observation_noise` / `action_trap` / `verifier_gap` / `state_leakage` / `genuine_model_limit`）并输出结构化建议。

- [ ] **Step 1: 编写 `test/referee-protected-zone.test.ts`（覆盖 Review Focus #3）与 `test/referee-calibrate.test.ts`（覆盖 Review Focus #4）失败单测**

- `test/referee-protected-zone.test.ts`：
  1. **AGY 协议**：`toolCall: { name: "read_file", args: { Path: "<repo>/AGENTS.md" } }` → `exit 0` 且 stdout JSON `decision === "allow"`（绝不误拦只读）；
  2. **AGY 协议拦截**：`toolCall: { name: "edit_file", args: { Path: "<repo>/spec/architecture.json" } }` → `exit 0` 且 stdout JSON `decision === "deny"` 且 `reason` 含 `YUGANG_ALLOW_PROTECTED_EDIT=1`；
  3. **AGY 协议 kernel 独立锁**：修改 `scripts/referee/kernel/guard.ts` 仅传 `YUGANG_ALLOW_PROTECTED_EDIT=1` 仍 `decision === "deny"`，传 `YUGANG_ALLOW_KERNEL_EDIT=1` 返回 `decision === "allow"`；
  4. **Claude Code 协议**：`{ tool_name: "Edit", tool_input: { file_path: "<repo>/rules/no-hard-test-skip.yml" } }` → `exit 2` + stderr；`tool_name: "Read"` → `exit 0`；
  5. **Symlink 逃逸 + `..` 遍历 + macOS 大写绕过（Review Focus #3）**：`tmp-link -> spec/architecture.json`、`src/../spec/kernel.lock`、以及新建大写路径 `SCRIPTS/REFEREE/KERNEL/new-file.ts` 全部拦截；
  6. **CI 忽略本地 override**：`CI=true` + `YUGANG_ALLOW_PROTECTED_EDIT=1` 仍拦截；`.agents/hooks.json` 自身受保护拦截。
- `test/referee-calibrate.test.ts`：
  1. `auditSlo(records, spec)` 精准识别超 10s、超 50 行、超条件 skip 上限、override 违约；
  2. `classifyAutopsyEvents(events)` 对合成的 `events.jsonl` 样例精准命中 6 类归因并输出修复建议；
  3. `runCanarySuite()` 构造最小合成夹具（不触碰仓库 `var/` 与 `.env`）在 `<2s` 内验证 4/4 故障拦截，且存在 `YUGANG_REFEREE_CANARY=1` 熔断保护。

- [ ] **Step 2: 运行测试确认红灯**

Run: `node --test test/referee-protected-zone.test.ts test/referee-calibrate.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `protected-zone-guard.mjs`、`.agents/hooks.json`、`calibrate.ts`、`.agents/skills/evolve-referee/SKILL.md` 并更新 `AGENTS.md`**

- `AGENTS.md` 仅在地图表加 1 行指向 `.agents/skills/evolve-referee/SKILL.md` / `spec/architecture.json`，在「常用命令」加 `npm run verify:fast` / `verify:gate` / `verify:harness` / `calibrate -- slo`，保持 `<= 12,288` bytes。

- [ ] **Step 4: 全量终极验收（含反作弊正反测试、金丝雀、校准与全量单测）**

Run:
```bash
npm run verify:harness && npm run typecheck && npm run prompts && YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:fast && YUGANG_ALLOW_PROTECTED_EDIT=1 YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:gate && npm run calibrate -- canary && npm run calibrate -- slo
```
同时确认不带 override 执行 `npm run verify:gate` 返回退出码 `1`（命中受保护区违规），且 `.agents/hooks.json` 合法 JSON、`AGENTS.md <= 12288` bytes。

- [ ] **Step 5: 提交**

```bash
git1 add scripts/referee/protected-zone-guard.mjs .agents/hooks.json scripts/referee/calibrate.ts .agents/skills/evolve-referee/SKILL.md AGENTS.md test/referee-protected-zone.test.ts test/referee-calibrate.test.ts
git1 commit -m "feat(referee): 新增双协议写前阻断、模式 B 校准与演进指南"
```
