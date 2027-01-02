# 清理双事实源同义反复（`a = 1 → assert(a == 1)`）单测实施计划（Stage ① 审查修订版）

> **For agentic workers:** Implement this plan task-by-task (or in 4 parallel isolated workspaces/worktrees for Tasks 1–4, followed by sequential merge and final `verify:gate` verification). **行号区间仅作定位锚点，严禁按行号盲切文件**：一律按完整 `test(...)` AST 节点或步骤列明的精确断言语句编辑，每次编辑后立即跑该文件定向 `node --test` 验证语法与运行时全绿。严禁触碰 `scripts/comfy-tuner/*` 或 `spec/architecture.json` `protected_globs`，同步清理死 import，用 `git1`（回退 `git`）提交。

**Goal:** 清理全仓 98 个测试文件中约 2,500～3,200 行“双事实源 / 同义反复（`a = 1` 测 `a == 1`）”的无意义断言——包括读 `src/` 源码 grep 局部变量名、把提示词/人格口癖/`TOOL.md` 原文抄一遍、镜像复读静态常量/字典表、锁死本机路径或容器魔数，以及 1 处测试内自己测自己的伪淘汰测试——同时 100% 保留真正的运行时行为测试、安全隔离不变量与架构分层守卫。

**Architecture:** 基于全仓 291 个测试文件的三分片全量审计与 Stage ① AST 内存删除模拟核查（`pi-worker heavy` task `f35226e8-49a9-49ed-aa4c-cc1753ecbdbb`），本计划按反模式与领域边界拆分为**文件所有权 100% 正交（零共享文件、零保护区碰撞）**的 4 个任务：
1. **Task 1（31 个文件）**：按完整 `test(...)` 节点拔除 `readFileSync("src/...")` 正则匹配局部变量名、函数切块与代码字面量的伪接线单测；
2. **Task 2（17 个文件）**：拔除复读 `prompt/`、`agents/`、`TOOL.md`、`SKILL.md` 具体措辞、口癖与标点的文案死锁，同时独立剥离并保留混在同一 `test(...)` 块内的 parser 畸形输入行为测试与提示注入中和测试；
3. **Task 3（30 个文件）**：拔除纯常量、静态路由字典、画图底模登记表/比例像素表镜像复读（保留跨表集合一致性等动态关系断言），并将 `test/memory-partial.test.ts:760-784` 测试内手写 `shift()` 的伪自证重写为真实 `open.compact(conv, true)` + `drainCompactionExtracts()` 的 FIFO 淘汰行为测试；
4. **Task 4（20 个文件）**：瘦身 `test/compose-dailyhot.test.ts`、`test/renderer-compose.test.ts`、`test/sandbox-compose.test.ts`、`test/aria2-compose.test.ts` 等容器与基础设施测试——剔除具体 `sha256` 哈希字符串、端口/内存/pids 数值、`extractServiceBlock` 自测与本机硬盘路径死锁，完整保留非 root `501:501`、`read_only`、`cap_drop ALL`、`no-new-privileges`、`internal: true` / 零宿主端口、`NO_PROXY`、Landlock 安全约束、零 shell-out 与 `aria2-entrypoint.mjs` 运行时行为测试，同时清理 Worker 与 `@yugang/context` 静态导出表/常量复读。

**Tech Stack:** Node.js `>=22.13` native TS strip-types、`node:test`、`npm run prompts`、`scripts/referee/` 确定性裁判底盘（`verify:fast` / `verify:gate` / `verify:harness`）。

**Spec & Stage ① Review Record:**
- **基线审计**：`pi-worker fast` 三分片全量扫描（`c3885b28` / `ad5629a4` / `ae503749`，覆盖 291/291 文件）。
- **Stage ① Reviewer**：`pi-worker heavy`（`f35226e8-49a9-49ed-aa4c-cc1753ecbdbb`，`Kimi-K3.1-Pro` `thinking: max`），机械确认 98 个文件全部存在、唯一、跨 Task 零交集且对 `protected_globs` / `assertion_delta_globs` 零命中；提出 5 大类 Critical（含 25 处行号切块边界修正、4 处混合块变量/动态断言拆分、4 份容器安全测试最小覆盖保留、`MEMORY_PENDING_CAP` 真实 `compact + drainCompactionExtracts + candidates SUPERSEDE` 接口对齐、`tsconfig.json` `exclude` 覆盖修正）及 2 项 Suggestion，**已 100% 吸纳进本修订版**（无未决项）。

## Global Constraints

- **保护区零触碰**：严禁修改或删减 `spec/architecture.json` 中 `protected_globs` 与 `assertion_delta_globs` 覆盖的任何文件（`test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/tools.test.ts`、`test/model-input-templates.test.ts`、`test/egress-policy.test.ts`、`test/prompt-guard.test.ts`、`test/sanitize.test.ts`、`test/sanitize-external.test.ts`、`test/referee-*.test.ts`）。
- **按 AST 完整节点编辑，禁止按行号盲切**：计划中的 `:起-止` 仅作阅读定位提示；删除整个测试时必须连同 `test("...", ... => { ... });` 完整开闭括号一起移除；对混合 `test(...)` 块删除静态前半段/后半段时，必须保留或重建被保留行为断言依赖的局部变量 setup（如 `messages`、`prompts`、`NEGATIVE_12`、`mergeToolMessages`），严禁留下半截闭合或未定义标识符。
- **架构、跨表动态一致性与安全守卫严格保留**：
  1. 架构守卫：`test/no-embedded-prompts.test.ts`、`packages/context/test/boundary.test.ts:1-47`（零 I/O / 零 `src/` 反向依赖 / 零汉字）、`test/lib-shared.test.ts:148-165`（侧车零跨目录依赖）、`test/draw-backends.test.ts:86-145`（含 `:97-105` configurable backends 与 registry IDs 跨表动态集合一致性）与 `test/draw-models.test.ts:116-144,186-205,228-277,286-327`（含 `:286-301` helper 与后端 1:1 / 跨目录零互引守卫）、`test/worker-tool-specs.test.ts:51-61`（工厂 `description/parameters` 与 spec 装配一致性）。
  2. 容器与侧车安全不变量：`02-arch-contracts` **不检查** sidecar 的 `read_only`、`cap_drop`、`internal` 网络、零宿主端口、renderer 零依赖/禁 `execSync`/`spawnSync` 或 Landlock ABI/scope，因此 Task 4 瘦身 4 份 `*-compose.test.ts` 时**必须保留最小独立安全 `test(...)` 块**（严禁把任一测试文件删成 0 个 `test(...)`）。
- **死 import、定向运行与类型棘轮同步收口**：每改完一批文件必须同步清理未使用的 import/helper，并运行该批全部文件的 `node --test`（注意 `tsconfig.json:49` 显式 `exclude` 了 `test/channel-core-coupling.test.ts` 与 `test/multiplatform-concurrent.test.ts`，`npm run typecheck` 不覆盖这两个文件，必须靠定向 `node --test` + 最终 `npm run verify:gate` 的 `03-typecheck-ratchet` 双重校验）。
- **工作区无关改动隔离**：严禁触碰或暂存 `scripts/comfy-tuner/*`；`src/` 生产代码零改动；每次 commit 显式 `git1 add` 目标文件，遵循 `type(scope): 中文祈使句`（≤50 字、无句号、无 AI 署名）。

## Review Focus

1. **混合 `test(...)` 块拆分后零未定义变量、零误删动态行为**：重点核查 `test/group-router.test.ts`（spoof 中和独立成块并自建 fixture）、`test/prompts.test.ts`（`:427-434` `parseDrawModelGuides` 畸形输入抛错独立成块）、`test/subagent-eh.test.ts`（保留 `shapeOf` 同形校验）、`test/news-dailyhot.test.ts`（保留 `:250-253` 与 `:257-279` 动态枚举/配置加载）、`test/screenshot-host.test.ts`（保留 `:263-269,272-278,296-302` 运行时格式化与跨表校验）——分别由 Task 2 / Task 3 锁定。
2. **25 处易切偏边界零语法损坏与零误伤邻接行为测试**：Task 1–4 严格按完整 `test(...)` 标题或精确语句级边界编辑，改后单文件 `node --test` 100% 通过。
3. **4 份容器安全测试文件均保留最小非空安全不变量且无 0-test 空文件**：`compose-dailyhot.test.ts`、`renderer-compose.test.ts`、`sandbox-compose.test.ts`、`aria2-compose.test.ts` 各自至少包含 1–3 个独立安全/行为测试并全绿（由 Task 4 锁定）。
4. **`MEMORY_PENDING_CAP` 真实触发 `compactor` `autoPublic -> pending` FIFO 淘汰**：使用 `compact: { maxTokens: 1 }` + 预置公有 `MemoryDoc` fact + faux 返回 `candidates` `SUPERSEDE` 该公有 fact + `await open.compact(conv, true)` + `await open.drainCompactionExtracts()`，证明满额 `MEMORY_PENDING_CAP` 时最旧待审被生产 `src/fish/compactor.ts:367-375` 淘汰（由 Task 3 锁定）。
5. **保护区零改动且 `verify:gate`（含 `00-guard` / `03-typecheck-ratchet` / `04-prompts` / `06-full-gate`）一次性全绿**（由收口门禁锁定）。

## File Structure

四个任务文件所有权完全正交（共 98 个测试文件，全部 Modify、0 Delete、0 `src/` 文件、0 重叠文件）：

| 任务 | 职责边界 | 文件数 |
| --- | --- | --- |
| **Task 1** | 拔除 31 个行为测试文件中的 `readFileSync("src/...")` 源码字面量 grep 伪接线块 | 31 |
| **Task 2** | 拔除 17 个文件中的 `prompt/` / `agents/` / `TOOL.md` / `SKILL.md` 措辞与标点死锁（独立保留混合块内的行为断言） | 17 |
| **Task 3** | 拔除 30 个文件中的纯常量 / 静态字典 / 画图比例表镜像复读，并重写 `MEMORY_PENDING_CAP` 为真实 `compactor` FIFO 行为测试 | 30 |
| **Task 4** | 瘦身 4 份容器测试（去魔数/自测、保安全隔离）并清理其余 16 个文件中的本机路径与静态导出/常量复读 | 20 |

---

### Task 1: 拔除 `readFileSync("src/...")` 源码字面量 grep 伪接线测试（31 个文件）

**Depends on:** `none`（可与 Task 2–4 并行）

**Files（行号仅作定位提示，按完整 `test(...)` 节点或精确语句编辑）:**
- Modify: `test/async-jobs.test.ts`（定位 `:679-685` 及 `:1114`）
- Modify: `test/channel-core-coupling.test.ts`（定位 `:226-238` 完整静态块及 `:395`）
- Modify: `test/commands-worker-and-persona.test.ts`（定位 `:190-194` 及 `:199-204`）
- Modify: `test/context-envelope.test.ts`（定位 `:52-64`）
- Modify: `test/debounce.test.ts`（定位 `:586-608`）
- Modify: `test/draw-tool.test.ts`（定位 `:1166-1175`）
- Modify: `test/engage-free.test.ts`（定位 `:355-384`、`:444-452`、`:887-888`、`:898-913`、`:916`）
- Modify: `test/group-direct-round.test.ts`（定位 `:753-795`、`:1219-1221`）
- Modify: `test/group-image-domain-isolation.test.ts`（定位 `:176-182`）
- Modify: `test/group-member-meta.test.ts`（定位 `:911-933`、`:943-968`）
- Modify: `test/group-model-routing.test.ts`（定位 `:447-492`、`:581-587`）
- Modify: `test/image-compression.test.ts`（定位 `:167-174`）
- Modify: `test/lib-shared.test.ts`（定位 `:167-231`）
- Modify: `test/local-draw-command.test.ts`（定位 `:447-468`、`:689-724`）
- Modify: `test/look-base64.test.ts`（定位 `:403-430`）
- Modify: `test/look-metadata.test.ts`（定位 `:176-196` 及 `:204-207`）
- Modify: `test/meme-suggest.test.ts`（定位 `:552-565`）
- Modify: `test/multiplatform-concurrent.test.ts`（定位 `:790-814`）
- Modify: `test/news-agent.test.ts`（定位 `:730`、`:738-761`）
- Modify: `test/private-chat-coalescing.test.ts`（定位 `:445-461`）
- Modify: `test/quoted-images.test.ts`（定位 `:208-214`）
- Modify: `test/recall-messages-kernel.test.ts`（定位 `:54-56`、`:522-531`）
- Modify: `test/round-guard.test.ts`（定位 `:80-108`）
- Modify: `test/round-image-strip.test.ts`（定位 `:390-414`、`:632-718`）
- Modify: `test/screenshot-command.test.ts`（定位 `:420-421`、`:425-428`、`:431-447`）
- Modify: `test/screenshot-integration.test.ts`（定位 `:405-443`）
- Modify: `test/screenshot-tool.test.ts`（定位 `:350-355`、`:358-371`）
- Modify: `test/short-opener.test.ts`（定位 `:202-250`）
- Modify: `test/snapshot-module.test.ts`（定位 `:285-312`）
- Modify: `test/voice-hints-wiring.test.ts`（定位 `:88-128`）
- Modify: `test/zero-egress-nudge.test.ts`（定位 `:56-59`、`:91-115`、`:191-203`）

**Interfaces:**
- Consumes: 现有各模块导出行为 API（不修改任何 `src/` 文件）
- Produces: 31 个纯运行时行为验证测试文件（零业务源码局部变量 grep、零死 import）

- [ ] **Step 1: 精确清理轮次引擎、群聊路由与防抖相关 16 个文件的源码 grep 块**

按完整 `test(...)` 节点或精确断言行移除以下静态复读，**严守 Stage ① 核实的邻接边界**：
- `test/round-image-strip.test.ts`：删除 `:390-414` 与 `:632-718` 两个读 `rounds.ts`/`round-image-strip.ts` 源码正则的完整 `test(...)` 块（**切勿触碰 `:720` 开始的 `stripInlineImageHintOnly` 行为测试**）。
- `test/zero-egress-nudge.test.ts`：在第二个 `test(...)` 中仅删 `:56-59` 静态成员枚举断言（**保留 `:61-68` 遍历 `DIRECT_EGRESS_TOOL_FAMILIES` 调用 `shouldNudgeZeroEgress` 的运行时循环**）；完整删除 `:91-115`（`runtime.ts：draw_remote 改为异步投递` 源码 grep 块）与 `:191-203`（`zero_egress_nudge 文案已在 round-input.jsonc 定义并接入 rounds.ts` 源码 grep 块）。
- `test/round-guard.test.ts`：完整删除末尾两个 `runtime.ts / rounds.ts 接线契约` 源码 grep `test(...)` 块（约 `:80-108`）；保留 `shouldRetryRoundAttempt` 与 `createInFlightTracker` 行为测试。
- `test/engage-free.test.ts`：完整删除 `:355-384`、`:444-452`、`:898-913` 三个读 `rounds.ts`/`runtime.ts` 源码的 `test(...)` 块（**切勿切入 `:915` 起的行为测试**），并单点删除 `:887-888` 与 `:916` 的默认常量相等断言行。
- `test/group-direct-round.test.ts`：完整删除 `:753-795` 静态常量/Schema/文件存在性复读 `test(...)` 块，以及 `:1219-1221` 读 `src/app/state.ts` 源码正则行。
- `test/group-image-domain-isolation.test.ts`：完整删除 `:176-182` 末尾读 `rounds.ts` 源码的 `test(...)` 块。
- `test/group-member-meta.test.ts`：完整删除 `:911-933`（文案与 `system.md` 关键词复读块）与 `:943-968`（读 `state.ts`/`runtime.ts` 等源码 grep 块），**完整保留 `:934-942` 的运行时装配断言及其闭合括号**。
- `test/group-model-routing.test.ts`：完整删除 `:447-492` 源码 grep 块；在末尾测试中**仅删 `:581-587` 源码 `readFileSync` 断言行，保留 `:493-580` `inlineVisionOn` 行为逻辑与 `:588` 测试闭合括号**。
- `test/short-opener.test.ts`：完整删除 `:202-250` 读 `round-input.ts`/`rounds.ts`/`router-pacing.ts` 源码的 `test(...)` 块。
- `test/voice-hints-wiring.test.ts`：完整删除 `:88-128` 读 `rounds.ts`/`pipeline.ts` 源码的 `test(...)` 块；保留 `:39-86` 掷骰与 `finalizeRoundText` 行为测试。
- `test/private-chat-coalescing.test.ts`：完整删除 `:445-461` 两个读 `runtime.ts`/`rounds.ts` 源码的 `test(...)` 块（**切勿删 `:463` 下一行为测试声明**）。
- `test/quoted-images.test.ts`：完整删除 `:208-214` 读 `rounds.ts` 源码的 `test(...)` 块。
- `test/debounce.test.ts`：完整删除 `:586-608` 读 `state.ts`/`runtime.ts`/`rounds.ts` 源码的 `test(...)` 块。
- `test/context-envelope.test.ts`：完整删除 `:52-64` 读 5 个 `src/` 文件源码的 `test(...)` 块。
- `test/async-jobs.test.ts`：完整删除 `:679-685` 读 `src/index.ts` 字符串块，并在末尾仅删 `:1114` 的 `assert.equal(ASYNC_JOB_DEFAULT_TIMEOUT_MS, 0)` 单行（**切勿删 `:1113` 测试声明**）。
- `test/commands-worker-and-persona.test.ts`：在末尾块内仅删 `:190-194`（读 `src/commands/index.ts` 正则行）和 `:199-204`（读 `index.ts`/`runtime.ts` 行数统计块），**保留 `:195-198` 运行时自命令断言及外层测试闭合**。
同步清理上述 16 个文件不再使用的 import。

- [ ] **Step 2: 定向运行前半批 16 个测试文件**

Run: `node --test test/round-image-strip.test.ts test/zero-egress-nudge.test.ts test/round-guard.test.ts test/engage-free.test.ts test/group-direct-round.test.ts test/group-image-domain-isolation.test.ts test/group-member-meta.test.ts test/group-model-routing.test.ts test/short-opener.test.ts test/voice-hints-wiring.test.ts test/private-chat-coalescing.test.ts test/quoted-images.test.ts test/debounce.test.ts test/context-envelope.test.ts test/async-jobs.test.ts test/commands-worker-and-persona.test.ts`
Expected: PASS（0 fail）。

- [ ] **Step 3: 精确清理媒体、命令、多平台与底座相关 15 个文件的源码 grep 块**

按完整节点或精确语句移除以下静态复读，**严守 Stage ① 核实的邻接边界**：
- `test/lib-shared.test.ts`：完整删除 `:167-231` 两处硬编码 26 个业务文件 grep import 与正则代码行的迁移测试块；**完整保留 `:1-165`（含 `:148-165` 侧车零跨目录/零第三方包架构边界测试）**。
- `test/channel-core-coupling.test.ts`：按完整 `test(...)` 块或完整断言语句删除 `:228-236`（`restart_done` 文案复读与旧目录不存在断言，若独占整个 `test(...)` 则连同开闭壳完整删除，绝不留空壳）及 `:395`（`SAND_ROOT` 常量相等单行）。
- `test/multiplatform-concurrent.test.ts`：完整删除末尾 `:790-814` 读 `pipeline.ts`/`state.ts`/`lifecycle.ts`/`emit.ts` 源码的 `test(...)` 块。
- `test/local-draw-command.test.ts`：完整删除 `:447-468` 与 `:689-724` 读 `commands/index.ts`/`pipeline.ts`/`runtime.ts` 源码的 `test(...)` 块。
- `test/draw-tool.test.ts`：仅删 `:1166-1175` 读 `src/tools/draw/tool.ts` 源码计数块（**切勿删前一个 pending 并发测试的闭合括号**）。
- `test/image-compression.test.ts`：完整删除 `:167-174` 读 `src/tools/look/tool.ts` 源码的 `test(...)` 块。
- `test/look-base64.test.ts`：完整删除 `:403-430` 读 `rounds.ts`/`boot.ts`/`pipeline.ts` 源码的 `test(...)` 块。
- `test/look-metadata.test.ts`：完整删除 `:176-196` 源码顺序 grep `test(...)` 块；**完整保留 `:198-203` 下一测试开头必需的 `mergeToolMessages` setup**，仅删该测试内部 `:204-207` 的静态 `look/messages.json` 文案正则断言行，保留后续视觉模型提示分流运行时断言。
- `test/meme-suggest.test.ts`：完整删除 `:552-565` 读 `runtime.ts`/`meme-suggest.ts` 源码正则的 `test(...)` 块。
- `test/news-agent.test.ts`：在 `:729-767` 区域**完整保留 `:731-737` `loadFishConfig` 真实加载行为断言**，仅删 `:730` 与 `:738-761` 扫描源码退役标识符及配置文案复读部分（保持所在 `test(...)` 开闭括号完整）。
- `test/recall-messages-kernel.test.ts`：仅删 `:54-56` 常量相等复读行，并完整删除末尾 `:522-531` 读 `src/app/state.ts` 源码的 `test(...)` 块。
- `test/screenshot-command.test.ts`：仅删 `:420-421`、`:425-428` 静态常量/文案/源码正则行（保留 `:422-424` 解析边界与所在测试闭合），并完整删除 `:431-447` 源码 grep `test(...)` 块。
- `test/screenshot-integration.test.ts`：完整删除 `:405-443` 读 `boot.ts`/`pipeline.ts`/`runtime.ts`/`state.ts` 源码的 `test(...)` 块。
- `test/screenshot-tool.test.ts`：仅删 `:350-355` 源码变量名匹配行（**保留 `:356` 所在测试闭合括号**），并完整删除 `:358-371` 复读 `schema.json` / `TOOL.md` 的末尾 `test(...)` 块。
- `test/snapshot-module.test.ts`：完整删除 `:285-312` 读 `state.ts`/`runtime.ts`/`index.ts` 源码的 `test(...)` 块。
同步清理上述 15 个文件不再使用的 import。

- [ ] **Step 4: 定向运行后半批 15 个文件（含 `tsconfig.json` `exclude` 的两个文件）+ `typecheck` 并提交 Task 1**

Run: `node --test test/lib-shared.test.ts test/channel-core-coupling.test.ts test/multiplatform-concurrent.test.ts test/local-draw-command.test.ts test/draw-tool.test.ts test/image-compression.test.ts test/look-base64.test.ts test/look-metadata.test.ts test/meme-suggest.test.ts test/news-agent.test.ts test/recall-messages-kernel.test.ts test/screenshot-command.test.ts test/screenshot-integration.test.ts test/screenshot-tool.test.ts test/snapshot-module.test.ts && npm run typecheck`
Expected: 全部 PASS。

```bash
G=$(command -v git1 || echo git)
"$G" add test/async-jobs.test.ts test/channel-core-coupling.test.ts test/commands-worker-and-persona.test.ts test/context-envelope.test.ts test/debounce.test.ts test/draw-tool.test.ts test/engage-free.test.ts test/group-direct-round.test.ts test/group-image-domain-isolation.test.ts test/group-member-meta.test.ts test/group-model-routing.test.ts test/image-compression.test.ts test/lib-shared.test.ts test/local-draw-command.test.ts test/look-base64.test.ts test/look-metadata.test.ts test/meme-suggest.test.ts test/multiplatform-concurrent.test.ts test/news-agent.test.ts test/private-chat-coalescing.test.ts test/quoted-images.test.ts test/recall-messages-kernel.test.ts test/round-guard.test.ts test/round-image-strip.test.ts test/screenshot-command.test.ts test/screenshot-integration.test.ts test/screenshot-tool.test.ts test/short-opener.test.ts test/snapshot-module.test.ts test/voice-hints-wiring.test.ts test/zero-egress-nudge.test.ts
"$G" commit -m "test(core): 清理源码字符串匹配型伪接线单测"
```

---

### Task 2: 拔除 Prompt / 人格书 / `TOOL.md` / `SKILL.md` 措辞死锁与子代理文案复读（17 个文件）

**Depends on:** `none`（可与 Task 1、3、4 并行）

**Files（行号仅作定位提示，按完整节点与混合块拆分细则编辑）:**
- Modify: `test/agent-bundle-and-kernels.test.ts`（定位 `:121-124`）
- Modify: `test/browser-agent.test.ts`（定位 `:119-169`）
- Modify: `test/compact.test.ts`（定位 `:1286-1296`）
- Modify: `test/download-subagent.test.ts`（定位 `:123-137`）
- Modify: `test/group-router.test.ts`（定位 `:99-202` 混合块拆分、`:537-539`）
- Modify: `test/meme-search.test.ts`（定位 `:273-280`）
- Modify: `test/pi-worker-skills.test.ts`（定位 `:38-49`、`:150-176`）
- Modify: `test/prompts.test.ts`（定位 `:387-435` 混合块拆分、`:468-502`、`:583-644`、`:943-1008`、`:1038-1079`、`:1147-1192`）
- Modify: `test/remind-cross-persona.test.ts`（定位 `:37-38`）
- Modify: `test/style-guard-models.test.ts`（定位 `:59-68`）
- Modify: `test/subagent-draw.test.ts`（定位 `:353-373`）
- Modify: `test/subagent-eh.test.ts`（定位 `:324-437` 混合块精细瘦身）
- Modify: `test/subagent-frames-external.test.ts`（定位 `:95-127`）
- Modify: `test/subagent-meme-ingest.test.ts`（定位 `:240-247`）
- Modify: `test/subagent-research.test.ts`（定位 `:252-267`）
- Modify: `test/tags.test.ts`（定位 `:430-522`）
- Modify: `test/watch-command.test.ts`（定位 `:277-290`）

**Interfaces:**
- Consumes: `loadPrompts`、`parseDrawModelGuides`、`loadAgentBundle`（`src/prompt/index.ts`），`renderRouterUserPrompt` / `parseGroupRouterOutput`（`src/app/group-router.ts`）
- Produces: 解除提示词措辞/口癖/标点死锁且 100% 保留 parser 畸形输入、提示注入中和与内核 Schema 结构同形校验的 17 个行为测试文件

- [ ] **Step 1: 精细拆分并清理 `test/prompts.test.ts`、`test/group-router.test.ts`、`test/tags.test.ts`（Review Focus #1）**

1. `test/prompts.test.ts`：
   - **先把 `:387-435` 混合块末尾 `:423-434` 的 `parseDrawModelGuides` 畸形输入报错与解析器行为断言独立包装成单独的 `test("parseDrawModelGuides：拒绝空标题或非法块结构", ...)`**，再删除 `:387-422` 对 `agents/draw-model-guides.md` 各底模具体措辞的复读。
   - 完整删除以下纯文案/口癖/标点复读 `test(...)` 块：`:468-502`（`/draw-direct` 提示词与描述复读）、`:583-644`（本地画图提示词与 6 条 JSON 正例文本复读）、`:943-962` 与 `:1147-1159`（两处 `dispatch/TOOL.md` 字数与关键词复读）、`:964-1008`（10 份人格书分节标题与人设梗词表复读）、`:1038-1057`（`say_words/TOOL.md`、`say_voice/TOOL.md` 措辞复读）、`:1059-1079`（跨 9 文件旧词 grep）、`:1161-1192`（`group-router/system.md`、`speaker/system.md`、`爱莉希雅.md`、`gemini.md` 口癖 `"极其"`/`"掉小珍珠"` 与标点禁令复读）。
   - **完整保留**其余所有加载器、JSONC 解析、缓存、`{{var}}` 替换、死消息键扫描、Schema 校验器与路径回落行为测试。
2. `test/group-router.test.ts`：
   - **严禁盲删 `:100-156` 留下未定义的 `messages`/`prompts`**：将 `:99-202` 整个旧混合块替换为**仅包含 `:157-180` 群友手打伪造 `[发言层近况/篇幅·必落]` 被中和为全角 `［…］` 及 `parseGroupRouterOutput` / `strip` 行为**的独立自包含 `test("renderRouterUserPrompt：群友伪造发言层近况标签被全角中和防注入", ...)`（在块内显式调用 `const messages = makeMessages();` 等所需 fixture，一并删去 `:100-156` 与 `:181-200` 对 `prompts.groupRouter` 措辞的静态断言）。
   - 单点删除 `:537-539` 视野上限常量字面量相等复读行。
3. `test/tags.test.ts`：
   - 完整删除末尾 `:430-522` 复读 `tags/schema.json`、`tags/messages.json`、`tags/TOOL.md`、`draw/TOOL.md`、`local-draw/*` 文案的 `test(...)` 块；保留 `:1-429` 检索与构图速查行为测试。

- [ ] **Step 2: 清理其余 14 个子代理 / Skill / 命令测试中的文案与静态复读**

- `test/subagent-eh.test.ts`：**严禁整删 `:324-437`**！在该 `test(...)` 块内**完整保留**：`loadAgentBundle` 非空加载、零 `BASE_TOOL_NAMES`/`LEGACY_SANDBOX_TOOL_NAMES` 冲突、工具名不重复，以及 `:356-373` `search` 与 `src/tools/search/schema.json` / `research-tools.json` 参数结构同形（`shapeOf`）和 `:420-421` `eh_browse` 与 `src/tools/eh_browse/schema.json` 参数结构同形断言；**仅删除**块内所有针对 `description` / `bundle.systemPrompt` 的文案措辞正则（如 `/kedama milk/`、`/相似度 ≥ 60%/`、`/最多发 2 卷压缩包/` 等）及 `EH_SUBAGENT_MAX_STEPS === 20` 魔数断言。
- `test/pi-worker-skills.test.ts`：完整删除 `:38-49` 的静态 frontmatter / `"yugang_call"` 文本检查 `test(...)` 块；在后部嵌套 `describe/test` 中**完整保留 `:106-149` RPC 行为测试与 `:177-178` 外层闭合括号，仅删 `:150-176` 硬编码 4 份 `SKILL.md` 工具名 `.includes` 的静态子测试块**。
- `test/subagent-draw.test.ts`：**连同 `:353-354` 测试开壳一起完整删除 `:353-373`** 复读 `DRAW_SUBAGENT_TOOL_NAMES` / `DRAW_SUBAGENT_MAX_STEPS=8` / `DISPATCH_SCHEMA` 的静态 `test(...)` 块。
- `test/browser-agent.test.ts`：完整删除 `:119-169` 复读 `agents/browser/system.md` 关键词与 `tools.json` 字段表的静态 `test(...)` 块。
- `test/agent-bundle-and-kernels.test.ts`：仅删 `:121-124` 复读 `agents/draw` 工具名列表与占位符字面量行（保留所在测试其余加载器校验）。
- `test/download-subagent.test.ts`：完整删除 `:123-137` 复读 `DOWNLOAD_SUBAGENT_TOOL_NAMES` 与 `system.md` 关键词的静态 `test(...)` 块。
- `test/subagent-meme-ingest.test.ts`：完整删除 `:240-247` 复读 `MEME_MANAGER_TOOL_NAMES` 顺序的静态块（若在混合块内则仅删静态断言行并保留后续权限隔离行为断言）。
- `test/subagent-research.test.ts`：完整删除 `:252-267` 复读 `RESEARCH_SUBAGENT_TOOL_NAMES` 与 `research-tools.json` 名称相等的 `test(...)` 块。
- `test/subagent-frames-external.test.ts`：完整删除 `:95-127` 扫源码禁用词与 `subagents.jsonc` 单行格式的静态 `test(...)` 块。
- `test/compact.test.ts`：完整删除 `:1286-1296` 复读 `round-input.jsonc` 文案与 `speaker/system.md` 关键词的 `test(...)` 块。
- `test/meme-search.test.ts`：完整删除 `:273-280` 断言 `say_meme/TOOL.md` 包含 13 个情绪词的 `test(...)` 块。
- `test/style-guard-models.test.ts`：完整删除 `:59-68` 匹配 `prompts.groupRouter` 标题与 `existsSync("prompt/style-guard.md")` 的静态 `test(...)` 块。
- `test/watch-command.test.ts`：完整删除 `:277-290` 复读 `watch_*` 消息键存在性与已删旧目录的 `test(...)` 块。
- `test/remind-cross-persona.test.ts`：仅删 `:37-38` 单独断言 `prompts.messages` 存在两个 key 的冗余行（保留紧接 `:41-58` `renderReminderDue` 行为断言）。
同步清理上述 17 个文件不再使用的 import。

- [ ] **Step 3: 运行全部 17 个测试文件 + `npm run prompts` + `npm run typecheck` 并提交 Task 2**

Run: `node --test test/agent-bundle-and-kernels.test.ts test/browser-agent.test.ts test/compact.test.ts test/download-subagent.test.ts test/group-router.test.ts test/meme-search.test.ts test/pi-worker-skills.test.ts test/prompts.test.ts test/remind-cross-persona.test.ts test/style-guard-models.test.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/subagent-frames-external.test.ts test/subagent-meme-ingest.test.ts test/subagent-research.test.ts test/tags.test.ts test/watch-command.test.ts && npm run prompts && npm run typecheck`
Expected: 全部 PASS。

```bash
G=$(command -v git1 || echo git)
"$G" add test/agent-bundle-and-kernels.test.ts test/browser-agent.test.ts test/compact.test.ts test/download-subagent.test.ts test/group-router.test.ts test/meme-search.test.ts test/pi-worker-skills.test.ts test/prompts.test.ts test/remind-cross-persona.test.ts test/style-guard-models.test.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/subagent-frames-external.test.ts test/subagent-meme-ingest.test.ts test/subagent-research.test.ts test/tags.test.ts test/watch-command.test.ts
"$G" commit -m "test(prompt): 移除提示词与工具文案字面量死锁单测"
```

---

### Task 3: 拔除纯常量 / 静态字典 / 画图比例表镜像复读并重写 `MEMORY_PENDING_CAP` 为真实 `compactor` 行为测试（30 个文件）

**Depends on:** `none`（可与 Task 1、2、4 并行）

**Files（行号仅作定位提示，按完整节点与精确语句编辑）:**
- Modify: `test/characters.test.ts`（定位 `:782-785`）
- Modify: `test/coding-config.test.ts`（定位 `:112-163`、`:322-323`）
- Modify: `test/dispatch-coding.test.ts`（定位 `:292-295`）
- Modify: `test/draw-backend-krea2.test.ts`（定位 `:23`）
- Modify: `test/draw-backend-wan.test.ts`（定位 `:26-54`）
- Modify: `test/draw-backends-glossline-reorange.test.ts`（定位 `:90-115`）
- Modify: `test/draw-backends-q35.test.ts`（定位 `:108-145`、`:799-811`）
- Modify: `test/draw-backends-v30e25.test.ts`（定位 `:106-127`、`:481-482`）
- Modify: `test/draw-backends.test.ts`（仅定位 `:85`）
- Modify: `test/draw-config.test.ts`（定位 `:107-109`、`:174-202`）
- Modify: `test/draw-models.test.ts`（定位 `:27-115`、`:145-184`、`:206-227`、`:278-285`、`:328-373`）
- Modify: `test/draw-remote-config.test.ts`（定位 `:87-113`、`:391-431`）
- Modify: `test/draw-remote-media.test.ts`（定位 `:519-531`、`:1629-1630`）
- Modify: `test/eh-browse.test.ts`（定位 `:756-761`）
- Modify: `test/fish-config-schema.test.ts`（定位 `:834-848`、`:899-915`）
- Modify: `test/fish-config.test.ts`（定位 `:21`、`:25-28`）
- Modify: `test/gif-frames.test.ts`（定位 `:15-16`）
- Modify: `test/memory-partial.test.ts`（定位 `:760-784`）
- Modify: `test/model-sse-timeout.test.ts`（定位 `:55-58`）
- Modify: `test/news-client.test.ts`（定位 `:56-60`）
- Modify: `test/news-dailyhot.test.ts`（定位 `:46-121`、`:254-256`）
- Modify: `test/onebot-collection.test.ts`（定位 `:46-49`）
- Modify: `test/repeat-echo.test.ts`（定位 `:45-51`）
- Modify: `test/screenshot-host.test.ts`（定位 `:226-262`、`:271`、`:279`）
- Modify: `test/slang-lookup.test.ts`（定位 `:94`、`:601-612`）
- Modify: `test/slang-moegirl.test.ts`（定位 `:145-148`）
- Modify: `test/subagent-liveness.test.ts`（定位 `:16-20`）
- Modify: `test/subagent-model-roles.test.ts`（定位 `:149-162`）
- Modify: `test/video-audio.test.ts`（定位 `:271`）
- Modify: `test/voice.test.ts`（定位 `:848-850`）

**Interfaces:**
- Consumes: `openFish`、`open.group(chatKey)`、`open.compact(conv, true)`、`open.drainCompactionExtracts()`（参照 `test/memory-auto-apply.test.ts:39-57,81-108,270-325`），`MEMORY_PENDING_CAP`（`src/memory/pending.ts`）
- Produces: 真实触发 `src/fish/compactor.ts:367-375` 待审上限 FIFO 淘汰的回归单测，以及清理静态抄表后的 30 个行为测试文件

- [ ] **Step 1: 重写 `test/memory-partial.test.ts:760-784` 为真实 `compactor` `MEMORY_PENDING_CAP` FIFO 淘汰行为测试（Review Focus #4）**

严格对齐 `src/fish/types.ts:350` 与 `src/memory/extract.ts:171-201`（参照 `test/memory-auto-apply.test.ts:39-57,81-108,270-325`）：
1. 去掉 `assert.equal(MEMORY_PENDING_CAP, 200)` 与测试内手写的 `while (...) pending.entries.shift()`；改为 `assert.ok(Number.isInteger(MEMORY_PENDING_CAP) && MEMORY_PENDING_CAP > 0)`。
2. 在该测试内创建带 `compact: { maxTokens: 1 }` 和 `fauxProvider` 的独立 `openFish` 实例（配置 `PROMPT_ROOT` 以启用真实 `compactor`）。
3. 事务预置：
   - 在公有 `MemoryDoc`（key = `"默认"`）写入 1 条现有公有事实 `id: "f-pub-cap-seed"`（`subject: "qq:1001"`, `text: "住在杭州"`）；
   - 在 `MemoryPendingDoc`（key = `"默认"`）预置**恰好 `MEMORY_PENDING_CAP` 条**旧待审（`p-cap-0` .. `p-cap-${MEMORY_PENDING_CAP - 1}`）。
4. 向 `const conv = await fish.group("qq:group:100")` 提交 1 条真实群聊入站轮次（包含 `fish.inbound` data `{ chatKey: "qq:group:100", userId: "1001", nickname: "小明", text: "现在搬去上海了" }`），设置 `faux.setResponses([fauxAssistantMessage(JSON.stringify({ candidates: [{ action: "SUPERSEDE", type: "fact", factId: "f-pub-cap-seed", text: "搬去上海了", source: "stated", confidence: "high" }], skipped: 0 }))])`（对公有 fact 的 `SUPERSEDE` 会走 `autoPublic -> pending` 入队新待审）。
5. 调用 `const res = await fish.compact(conv, true); assert.equal(res.compacted, true); await fish.drainCompactionExtracts();`。
6. 读取 `MemoryPendingDoc` 快照断言：`entries.length === MEMORY_PENDING_CAP`、`entries[0]?.id === "p-cap-1"`（最旧 `p-cap-0` 已被生产 `compactor` FIFO 淘汰），且最新末尾待审 `entries.at(-1)` 携带 `"搬去上海了"`。
Run: `node --test test/memory-partial.test.ts`
Expected: PASS。

- [ ] **Step 2: 精确清理画图系列 11 个文件中的底模登记表、比例像素表与配置文档复读**

严守 Stage ① 核查的边界与保留项：
- `test/draw-models.test.ts`：删除 `:27-115`（14 底模映射表抄写）、`:145-184` 与 `:206-227`（`draw-model-guides.md` 措辞与 `TAG_ONLY_DRAW_BACKENDS` 抄表）、**仅删 `:278-285` 目录名列表静态断言（完整保留 `:286-301` 被后续架构守卫复用的 helper 与 import/public-layer 检查逻辑！）**、以及 `:328-373`（Schema 描述复读）；完整保留 `:116-144,186-205,228-277,286-327` 别名解析、指南拼接与架构守卫测试。
- `test/draw-backends.test.ts`：**仅删 `:85` `DEFAULT_DRAW_BACKEND` 字面量相等单行**；**完整保留 `:86-145`（含 `:97-105` configurable backends 与 registry IDs 跨表动态集合一致性校验）**及后续全部模板/构图测试。
- `test/draw-backend-krea2.test.ts`：仅删 `:23` `KREA2_RATIO_SIZES["9:19.5"]` 字面量像素相等单行。
- `test/draw-backend-wan.test.ts`：仅删 `:26-54` 静态元信息与 `ANIMA38B_WAN_RATIO_SIZES` 整表抄写（**切勿删 `:55` 起的全档尺寸运行时循环**）。
- `test/draw-backends-glossline-reorange.test.ts`：删除 `:90-115` 静态登记表与字段复读块。
- `test/draw-backends-q35.test.ts`：完整删除 `:108-145` 静态元信息与 `RATIO_SIZES` 抄表块；在后部测试中**保留 `:798` 测试声明与共享的 `NEGATIVE_12`（`:812-823`），仅删 `:799-811` 读 `backends/anima3.8b-q35/index.ts` 源码正则行**。
- `test/draw-backends-v30e25.test.ts`：删除 `:106-127` 静态登记表复读块及 `:481-482` 比例字面量相等行。
- `test/draw-config.test.ts`：**完整保留 `:101-106` `loadFishConfig` 真实加载行为，仅删 `:107-109` 默认字面量相等行**；完整删除 `:174-202` 读 `config/TOOL.md`、`fish.config.example` 与 `src/fish-config.ts` 文本复读块。
- `test/draw-remote-config.test.ts`：完整删除 `:87-113`（默认模型表抄写块）与 `:391-431`（`config/TOOL.md` / `fish.config.example` 文案复读块）。
- `test/draw-remote-media.test.ts`：完整删除 `:519-531`（`DRAW_REMOTE_PROVIDER_IDS` 静态映射表抄写块）及 `:1629-1630` 超时常数相等单行。
- `test/characters.test.ts`：仅删 `:782-785` 对 `DRAW_CARDS_ROOT` 及 `DEFAULT/MIN/MAX_CARD_LORA_WEIGHT` 常量字面量的复读（若独占完整 `test(...)` 则连壳删除）。

- [ ] **Step 3: 精确清理其余 18 个文件中的静态常量、字典与配置复读**

- `test/news-dailyhot.test.ts`：完整删除 `:46-121` `DAILYHOT_ROUTES` / `NEWS_DEFAULTS` 整表抄写 `test(...)` 块；在 `:250-279` 块中**仅删 `:254-256` `fish.config.example` 静态镜像断言，完整保留 `:250-253` 默认 sources 动态枚举校验与 `:257-279` `loadFishConfig` 加载行为断言**。
- `test/screenshot-host.test.ts`：**严禁从 `:240` 中间切开对象**！在该测试块中仅删 `:226-262` 的静态镜像字典表 `expected` 与数量魔数断言 `:271`、`:279`；**完整保留 `:263-269`、`:272-278`、`:296-302` 的 QQ face 运行时格式化与跨表关系校验**。
- `test/fish-config.test.ts`：**保留测试开闭壳（`:20`、`:29-30`）与 `loadFishConfig` 加载行为行，仅删 `:21`（`DEFAULT_COMPACT_MAX_TOKENS === 25000`）与 `:25-28` 纯默认数字字面量相等行**。
- `test/voice.test.ts`：**仅删 `:848-850` 集合长度常量断言行，完整保留 `:847` 测试声明与 `:851` 起的清洗函数运行时遍历循环**。
- `test/news-client.test.ts`：删除 `:56-60` 静态 URL 前缀与 `NEWS_MAX_REDIRECTS === 3` 常量复读块。
- `test/coding-config.test.ts`：完整删除 `:112-163`（角色枚举、`SUBAGENT_ROLE_FALLBACK_CHAIN` 与 `config/*` 文案复读块）及 `:322-323` `ROLE_THINKING_LEVELS` 枚举相等行。
- `test/dispatch-coding.test.ts`：仅删 `:292-295` `SUBAGENT_ROLE_FALLBACK_CHAIN` 数组抄写行。
- `test/eh-browse.test.ts`：仅删 `:756-761` 6 行 `EH_PACK_*` 常量字面量相等断言。
- `test/fish-config-schema.test.ts`：完整删除 `:834-848` 与 `:899-915` 读 `fish.config.example` / `config/TOOL.md` 的两个文本复读 `test(...)` 块。
- `test/gif-frames.test.ts`：仅删 `:15-16` 两个常量相等单行。
- `test/model-sse-timeout.test.ts`：完整删除 `:55-58` 两个超时常数相等复读块。
- `test/onebot-collection.test.ts`：完整删除 `:46-49` `EVENTS_DIR`/`SNAPSHOTS_DIR` 路径拼接复读块。
- `test/repeat-echo.test.ts`：完整删除 `:45-51` 5 个默认常量字面量复读块。
- `test/slang-lookup.test.ts`：仅删 `:94` 集合包含常量行，并完整删除 `:601-612` `TOOL.md`/`speaker/system.md` 关键词复读块。
- `test/slang-moegirl.test.ts`：完整删除 `:145-148` `DEFAULT_MOEGIRL_*` 静态常量复读块。
- `test/subagent-liveness.test.ts`：完整删除 `:16-20` 3 个默认超时常量复读块。
- `test/subagent-model-roles.test.ts`：完整删除 `:149-162` 4 个静态角色枚举集合复读块。
- `test/video-audio.test.ts`：仅删 `:271` `VIDEO_AUDIO_DEFAULT_MAX_SECONDS === 180` 单行（保留 `:272-280` 默认回退行为）。
同步清理上述 30 个文件不再使用的 import。

- [ ] **Step 4: 运行全部 30 个测试文件 + `npm run typecheck` 并提交 Task 3**

Run: `node --test test/characters.test.ts test/coding-config.test.ts test/dispatch-coding.test.ts test/draw-backend-krea2.test.ts test/draw-backend-wan.test.ts test/draw-backends-glossline-reorange.test.ts test/draw-backends-q35.test.ts test/draw-backends-v30e25.test.ts test/draw-backends.test.ts test/draw-config.test.ts test/draw-models.test.ts test/draw-remote-config.test.ts test/draw-remote-media.test.ts test/eh-browse.test.ts test/fish-config-schema.test.ts test/fish-config.test.ts test/gif-frames.test.ts test/memory-partial.test.ts test/model-sse-timeout.test.ts test/news-client.test.ts test/news-dailyhot.test.ts test/onebot-collection.test.ts test/repeat-echo.test.ts test/screenshot-host.test.ts test/slang-lookup.test.ts test/slang-moegirl.test.ts test/subagent-liveness.test.ts test/subagent-model-roles.test.ts test/video-audio.test.ts test/voice.test.ts && npm run typecheck`
Expected: 全部 PASS。

```bash
G=$(command -v git1 || echo git)
"$G" add test/characters.test.ts test/coding-config.test.ts test/dispatch-coding.test.ts test/draw-backend-krea2.test.ts test/draw-backend-wan.test.ts test/draw-backends-glossline-reorange.test.ts test/draw-backends-q35.test.ts test/draw-backends-v30e25.test.ts test/draw-backends.test.ts test/draw-config.test.ts test/draw-models.test.ts test/draw-remote-config.test.ts test/draw-remote-media.test.ts test/eh-browse.test.ts test/fish-config-schema.test.ts test/fish-config.test.ts test/gif-frames.test.ts test/memory-partial.test.ts test/model-sse-timeout.test.ts test/news-client.test.ts test/news-dailyhot.test.ts test/onebot-collection.test.ts test/repeat-echo.test.ts test/screenshot-host.test.ts test/slang-lookup.test.ts test/slang-moegirl.test.ts test/subagent-liveness.test.ts test/subagent-model-roles.test.ts test/video-audio.test.ts test/voice.test.ts
"$G" commit -m "test(config): 清理静态常量字典复读并补齐待审淘汰真实行为单测"
```

---

### Task 4: 瘦身容器测试（去魔数/自测、保安全隔离）并清理本机路径与静态导出/常量复读（20 个文件）

**Depends on:** `none`（可与 Task 1–3 并行）

**Files（全部 Modify，严禁产生 0-test 空文件）:**
- Modify: `test/compose-dailyhot.test.ts`
- Modify: `test/aria2-compose.test.ts`
- Modify: `test/renderer-compose.test.ts`
- Modify: `test/sandbox-compose.test.ts`
- Modify: `test/browser-agent-runner.test.ts`（定位 `:219-227`）
- Modify: `test/browser-config.test.ts`（定位 `:141-147`、`:188-254`）
- Modify: `test/models.test.ts`（定位 `:850-892`、`:916-933`、`:1032-1042`）
- Modify: `test/qbittorrent-client.test.ts`（定位 `:247-257`）
- Modify: `test/recall-messages-tool.test.ts`（定位 `:117`）
- Modify: `test/renderer-markdown.test.ts`（定位 `:75-82`）
- Modify: `test/renderer-server.test.ts`（定位 `:285`）
- Modify: `test/replay-tool-policy.test.ts`（定位 `:39`）
- Modify: `test/round-images.test.ts`（定位 `:145-146`、`:244`）
- Modify: `test/scheduler-hardening.test.ts`（定位 `:63`）
- Modify: `test/worker-send-file.test.ts`（定位 `:62-101`）
- Modify: `test/worker-send-message.test.ts`（定位 `:38-64`）
- Modify: `test/worker-tool-specs.test.ts`（仅定位 `:39-49`、`:63-66`）
- Modify: `packages/context/test/boundary.test.ts`（定位 `:49-59`）
- Modify: `packages/context/test/event-stream.test.ts`（定位 `:58`）
- Modify: `packages/context/test/system-reminder.test.ts`（定位 `:6-7`）

**Interfaces:**
- Consumes: `docker/aria2-entrypoint.mjs`、`compose.yaml`、`docker/Dockerfile.*`、`docker/landlock-exec.c`、`renderer-server/*.mjs`
- Produces: 4 份高信噪比容器安全隔离测试（零具体哈希字符串/内存/端口数值复读、零辅助函数自测）与 16 份去除了本机路径和导出表复读的行为测试文件

- [ ] **Step 1: 重写瘦身 4 份 `*-compose.test.ts`（去魔数与自测，100% 保留唯一安全隔离不变量，Review Focus #3）**

1. `test/compose-dailyhot.test.ts`（**Modify，不删除文件**）：
   - 删除 `DAILYHOT_IMAGE` 具体 `sha256:748fc79d...` 字符串死锁、`:58-95` `extractServiceBlock` 辅助函数自测、`:127-143` 正则抠 `browser-server/ssrf.mjs` 源码（`test/browser-ssrf.test.ts` 已行为覆盖）、`:145-151` `.env.example` 文本复读；
   - **保留 1 个精简安全隔离 `test(...)`**：`compose.yaml` `dailyhot` 服务不发布宿主机 `ports:`、不挂 `volumes:`、不接入 `internal` 的 `sandbox-net`，且 `fish` 服务 `NO_PROXY` 包含 `dailyhot`。
2. `test/renderer-compose.test.ts`：
   - 删除具体 `sha256:e6bedef...` 字面量、字体/软件包列表、`RENDERER_PORT=9340`、`pids_limit: 256`、`mem_limit`、`.env.example` 文本复读；
   - **保留 2 个精简安全隔离 `test(...)`**：① `Dockerfile.renderer` 与 `compose.yaml` `renderer` 服务以非特权 `501:501` 运行、零第三方 `npm install/ci`、零 `src/` 打包、只挂 `sandbox-net`（`internal: true`）、`read_only: true`、`cap_drop: ALL`、`no-new-privileges:true`、零宿主机端口与零卷；② 保留原 `:143-168` 的 `renderer-server/*.mjs` 严禁引入 `exec`/`execSync`/`spawnSync` shell-out 与 `compose.yaml` `fish`/`pi-worker` `NO_PROXY` 内网接线检查。
3. `test/sandbox-compose.test.ts`：
   - 删除 Python 科学计算包名列表、`gcc` 编译参数字符串、`mem_limit: 768m`、`pids_limit` 具体数值、`size=256m` 容量字面量与 `src/sandbox/*.ts` import 复读；
   - **保留 2 个精简安全隔离 `test(...)`**：① `Dockerfile.sandbox` 非特权 `USER 501:501` + `landlock-exec --probe` 构建自检，且 `docker/landlock-exec.c` 强制 ABI>=6、信号/抽象套接字隔离、禁建 symlink/FIFO/socket/char/block 特殊节点、`PR_SET_NO_NEW_PRIVS` 与失败退出码 `126`；② `compose.yaml` `sandbox` 服务位于 `internal: true` 的 `sandbox-net`、`user: "501:501"`、`read_only: true`、`cap_drop: ALL`、零 `cap_add`、`no-new-privileges:true`、`/tmp` `noexec`。
4. `test/aria2-compose.test.ts`：
   - **原封不动保留 `:32-95` `docker/aria2-entrypoint.mjs` 真实子进程行为测试**；
   - 将 `:13-29` 与 `:97-149` 合并重写为 **1 个精简安全隔离 `test(...)`**：`Dockerfile.aria2` 非特权 `USER 501:501`，`compose.yaml` `aria2` 服务 `read_only: true`、`cap_drop: ALL`、`no-new-privileges:true`、零宿主机 `ports:`、不接入 `sandbox-net`（删除具体 digest 字面量、`spec/architecture.json` 重复复读、`.env.example` 与内存数值复读）。

- [ ] **Step 2: 清理其余 16 个文件中的本机路径、模板字面量、导出表与单行常量复读**

- `test/qbittorrent-client.test.ts`：完整删除末尾 `:247-257` 读 `compose.yaml` 硬匹配本机路径 `/Volumes/WD HC320/下载` 的 `test(...)` 块。
- `test/models.test.ts`：完整删除 `:850-892`（读 `compose.yaml` / `cliproxyapi.example.yaml` / `models.example.json` 静态文本块）、`:916-933`（模板 `dashscope` 静态字段块）、`:1032-1042`（`SLANG_DB_PATH` 常量与 `.env.example` 文本块）。
- `test/browser-config.test.ts`：完整删除 `:141-147`（多行 `config/schema.json` `role.enum` 静态断言）及 `:188-254`（读 `Dockerfile*`/`compose.yaml`/`.env.example` 静态文本块）。
- `test/browser-agent-runner.test.ts`：完整删除 `:219-227` 读 `docker/Dockerfile.browser` 正则比对 `--args` 字符串的 `test(...)` 块。
- `packages/context/test/boundary.test.ts`：**完整保留 `:1-47` 三个零 I/O / 零 `src/` 反向依赖 / 零硬编码 CJK 架构边界测试**；仅完整删除 `:49-59` 复读 `index.ts` 导出函数名列表的 `test(...)` 块，并移除未使用的 `import * as context`。
- `packages/context/test/event-stream.test.ts`：仅删 `:58` `assert.equal(DEFAULT_MAX_EVENTS, 1000)` 单行。
- `packages/context/test/system-reminder.test.ts`：仅删 `:6-7` `SYSTEM_REMINDER_OPEN`/`CLOSE` 常量字面量相等两行。
- `test/worker-tool-specs.test.ts`：仅完整删除 `:39-49`（工具名清单与描述关键词复读块）与 `:63-66`（`look` 参数键名静态复读块）；**完整保留 `:51-61` 工厂 `expectSameAsSpec` 装配一致性测试及 `:68-232` `buildWorkerToolset` 全部测试**。
- `test/worker-send-file.test.ts`：完整删除 `:62-101` 常量字面量、`tools.json` Schema 相等与 `subagents.jsonc` key 存在性静态块；保留 `:102-270` 行为测试。
- `test/worker-send-message.test.ts`：完整删除 `:38-64` 常量字面量、`tools.json` Schema 与 `subagents.jsonc` key 存在性静态块；保留 `:65-151` 行为测试。
- `test/renderer-markdown.test.ts`：完整删除 `:75-82` 6 个渲染常量字面量相等复读块。
- `test/renderer-server.test.ts`：仅删 `:285` `assert.deepEqual(CSP_DIRECTIVES, [...])` 单行。
- `test/recall-messages-tool.test.ts`：仅删 `:117` `assert.equal(RECALL_ROUND_MAX, 3)` 单行。
- `test/replay-tool-policy.test.ts`：仅删 `:39` `assert.deepEqual(REPLAY_DEFAULT_REAL_TOOLS, [...])` 单行。
- `test/round-images.test.ts`：仅删 `:145-146` 与 `:244` 对 `INLINE_OCR_*` 常量字面量相等行。
- `test/scheduler-hardening.test.ts`：仅删 `:63` `assert.equal(JOBS_TTL_DAYS, 8)` 单行。
同步清理上述 20 个文件不再使用的 import。

- [ ] **Step 3: 运行全部 20 个测试文件 + `npm run typecheck` + `npm run verify:fast` 并提交 Task 4**

Run: `node --test test/compose-dailyhot.test.ts test/aria2-compose.test.ts test/renderer-compose.test.ts test/sandbox-compose.test.ts test/browser-agent-runner.test.ts test/browser-config.test.ts test/models.test.ts test/qbittorrent-client.test.ts test/recall-messages-tool.test.ts test/renderer-markdown.test.ts test/renderer-server.test.ts test/replay-tool-policy.test.ts test/round-images.test.ts test/scheduler-hardening.test.ts test/worker-send-file.test.ts test/worker-send-message.test.ts test/worker-tool-specs.test.ts packages/context/test/boundary.test.ts packages/context/test/event-stream.test.ts packages/context/test/system-reminder.test.ts && npm run typecheck && npm run verify:fast`
Expected: 全部 PASS。

```bash
G=$(command -v git1 || echo git)
"$G" add test/compose-dailyhot.test.ts test/aria2-compose.test.ts test/renderer-compose.test.ts test/sandbox-compose.test.ts test/browser-agent-runner.test.ts test/browser-config.test.ts test/models.test.ts test/qbittorrent-client.test.ts test/recall-messages-tool.test.ts test/renderer-markdown.test.ts test/renderer-server.test.ts test/replay-tool-policy.test.ts test/round-images.test.ts test/scheduler-hardening.test.ts test/worker-send-file.test.ts test/worker-send-message.test.ts test/worker-tool-specs.test.ts packages/context/test/boundary.test.ts packages/context/test/event-stream.test.ts packages/context/test/system-reminder.test.ts
"$G" commit -m "test(infra): 移除容器魔数本机路径与导出表重复断言"
```

---

### Final Gate Verification（合并收口后必跑）

- [ ] **运行全量单测、排除项定向单测与裁判全量门禁**

Run: `node --test test/channel-core-coupling.test.ts test/multiplatform-concurrent.test.ts && /usr/bin/time -p npm test && npm run verify:gate && npm run verify:harness`
Expected:
- `npm test` 全绿（`0 fail / 0 cancelled / 0 todo`），墙钟 `<= 20s`；
- `npm run verify:gate` `PASS`（`00-guard`、`01-ast-grep`、`02-arch-contracts`、`03-typecheck-ratchet`、`04-prompts`、`06-full-gate` 全绿且 `< 35s`）；
- `npm run verify:harness` `PASS`；
- `git1 status -sb` 除用户原有未提交的 `scripts/comfy-tuner/*` 外干净无残留。
