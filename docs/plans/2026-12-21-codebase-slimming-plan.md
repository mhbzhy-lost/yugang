# 代码库瘦身与降复杂度实施计划（不含画图）

> **For agentic workers:** Implement this plan task-by-task in order (or per parallelizable wave where declared disjoint). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a dependent task before its prerequisite task's tests pass.

**Goal:** 在零削弱安全红线的前提下，消除全仓（不含画图模块与画图实验脚本）中重复实现的状态机、只读 SQLite 样板、过时历史包袱与巨型单体文件，显著降低维护复杂度并为后续 `pi-durable` 升级铺路。

**Architecture:** 计划按“纯内部去重 → 历史包袱清理 → 共享基础层收口 → 单体模块化拆分”拆为 9 个可独立验证、小步提交的任务；每项改动保持外部行为、错误码、导出路径与安全边界等价，涉及拆分的大文件在原路径保留 re-export barrel 实现零破坏迁移。所有画图相关目录与脚本（`src/tools/draw/`、`src/subagents/draw/`、`scripts/experiments/`）全程不触碰。

**Tech Stack:** TypeScript (Node >= 22.13 native TS execution, `node:test`, `node:sqlite`), `@earendil-works/pi-durable@1.7.0`, `npm test`, `npm run typecheck`, `npm run prompts`.

**Spec:** 本会话全仓粗扫与精确影响面核查结论（无单独上游 spec 文件；需求约束已完整固化于下方 Global Constraints 与 Review Focus）。

## Global Constraints

- **画图零触碰**：严禁修改或删除 `src/tools/draw/**`、`src/subagents/draw/**`、`scripts/experiments/**` 及任何画图测试。
- **核心安全红线零削弱**：保留 `src/commands/index.ts` 权限拦截顺序、工具入口 `isTriggeredByMaster` 二次核对、不可信输入 `sanitizeExternalText` / `redactSecrets` / `seen-links` 白名单与 `skipsSeenLinkHarvest` 豁免、`outbox` 两阶段状态机、路径围栏与 SSRF 校验本体、以及记忆/人设/旁听尾段的三重防自污染剥离。
- **零外部行为回归**：所有对外错误码与文案 key（`media_outside` / `media_type` / `media_missing` / `media_big` / `media_magic` / `voice_with_media`、派单回执 key）、`onebot.ts` / `prompt-inspect.ts` 的全部对外导出签名、以及 `AGENTS.md` 守卫契约（`test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/prompts.test.ts`、`test/static-tool-surface.test.ts`）必须保持通过。
- **路径与 Git 纪律**：路径唯一派生自 `src/paths.ts`；Git 优先使用 `git1`（不可用回退 `git`）；commit 遵循 `type(scope): 中文祈使句`（≤50 字、无句号、无 AI 署名）。
- **验证门禁**：改代码必须跑对应单测与全量 `npm test` + `npm run typecheck`；改工具包或 `AGENTS.md`/prompt 校验相关代码必须加跑 `npm run prompts`。

## Review Focus

以下 5 类隐蔽失效模式最容易在重构中静默引入回归，每条均已绑定到所属任务的显式测试：

1. **`rounds.ts` 并发忙态与跨候选状态漂移**（归属 Task 1）：`wasBusyOnEntry` 时首候选不得调 `setConversationModel` / 切模污染熔断器，多候选切纯文本前剥图失败须中止切换，且单候选第 2+ 次尝试 `runSubmission` 第 3 参（`attempt === 1 && lastPlacedEntryId === undefined`）与多候选（`lastPlacedEntryId === undefined`）语义不可静默抹平。
2. **`startup.ts` 条件跳过误伤旧库清理**（归属 Task 3）：当目标 `thinkingLevel` 为 `null` 而库中残留 `"high"`、或库中存在 `modelTools: { add: [...] }` / 旧 `tools: string[]` 时，必须判定“不一致”并触发 `configure` 清理，只有全字段精确相等时才跳过。
3. **`debounce.ts` 去兜底导致测试夹具或未编号历史消息静默误判**（归属 Task 4）：移除 `legacyOnly`/`loose` 后，所有入站与测试夹具必须带 `arrivalSeq` 或 `messageId`，同人不同时刻发相同文案（如两声“好”）绝不可因文本相同被误剔出背景。
4. **`fish-db-readonly.ts` 存在性策略被一刀切破坏**（归属 Task 5）：`browser-audit.ts` 库缺失需抛错，`lore-report.ts` / `prompt-inspect.ts` 需返回带 `warnings` 的降级结果，共享层绝不能擅自吞掉缺失异常或创建空库文件/改 WAL。
5. **删除停用工具包误删活跃内核或漏更四件套总数守卫**（归属 Task 6）：`src/tools/bili_video/tool.ts` 的 `buildBiliVideoReport` 被 `video(mode="card")` 复用、`src/subagents/eh/` 被 `dispatch_research(mode="eh")` 复用、`src/external/ammo-store.ts` 被 `say_words` 复用——均不可误删；且删除 8 个停用包后 `loader.ts`、`test/tools.test.ts`（48 → 40 包）、`prompt-inspect` 与 `AGENTS.md` 必须同步收敛。

---

## File Structure & Parallelization Map

### 新增文件
- `src/records/fish-db-readonly.ts`：只读打开 `var/fish.db`、`dbHasTables`、`querySessionDocs`、`queryConvDoc`、`queryWindowEntries`（Task 5）
- `test/fish-db-readonly.test.ts`：只读 SQLite 共享层单测（Task 5）
- `src/tools/video/bili-card.ts`：从停用的 `bili_video/tool.ts` 迁出的纯卡片构建内核 `buildBiliVideoReport`（Task 6）
- `src/fish/prompt-inspect/{types,fixtures,inspect,db,calibrate,matrix}.ts`：从 2,149 行单体拆出的 6 个内聚子模块，原 `src/fish/prompt-inspect.ts` 收敛为兼容 barrel（Task 7）
- `src/subagents/dispatch-common.ts`：`research` / `sandbox` / `meme-ingest` 共享的派单前导、`LiveDoc` 取 round、`chatKey` 解析、入队错误映射与崩溃日志 helper（Task 8）
- `src/qq/onebot-parse.ts`、`src/qq/inbound-media.ts`：从 2,424 行 `onebot.ts` 拆出的纯解析/格式化函数（~776 行）与入站媒体限流/SSRF 下载内核（~110 行），`src/qq/onebot.ts` 原路径 re-export（Task 9）

### 删除文件
- `src/tools/{ammo_list,ammo_submit,bili_video,dispatch_eh,dispatch_repo,now,react,restart}/`（8 个已停用工具包目录，Task 6）
- `src/subagents/repo/`、`agents/repo/` 与 `test/subagent-repo.test.ts`（已彻底停用的 repo 子代理内核、bundle 与单测，Task 6；`config/models.json` schema 中的 `"repo"` 角色名保留以向后兼容既有本机配置）

### 并行分组（用于 Execution Handoff）
- **Wave 1（完全文件不重叠，最多 5 路并行）**：`Task 1`、`Task 2`、`Task 3`、`Task 5`、`Task 9`
- **Wave 2（与 Task 6 共享测试文件，或依赖 Task 5）**：`Task 4`（先于 Task 6 避免 `test/model-input-templates.test.ts` 冲突），随后 `Task 6`（依赖 Task 5 对 `prompt-inspect.ts` 的 DB 收口）
- **Wave 3（依赖 Task 6，2 路并行）**：`Task 7`（拆 `prompt-inspect.ts`）、`Task 8`（抽 `dispatch-common.ts`，与 Task 6 共享 `test/subagent-research.test.ts`）

---

### Task 1: 统一 `src/app/rounds.ts` 单/多候选提交循环

**Depends on:** `none` *(Wave 1 可并行)*

**Files:**
- Modify: `src/app/rounds.ts:630-880`
- Test: `test/model-fallback-rounds.test.ts`, `test/round-image-strip.test.ts`, `test/failed-run-queue.test.ts`, `test/zero-egress-nudge.test.ts`, `test/quoted-images.test.ts`, `test/group-model-routing.test.ts`

**Interfaces:**
- Consumes: 既有 `runSubmission`、`canContinueOnEntry`、`retrySubmissionMode`、`shouldFallbackContinueToInput`、`shouldRetryRoundAttempt`、`classifyFallbackError`、`stripRetainedImagesForTextModel`、`compactWithGuard`、`modelCircuit`
- Produces: 单一 `candidateLoop` 提交状态机（取消 `if (candidates.length === 1) ... else ...` 约 250 行重复实现），保持 `submitRound` 签名与外部行为完全不变。

- [ ] **Step 1: 为 Review Focus #1 补齐合并边界回归测试**

在 `test/model-fallback-rounds.test.ts` 中新增/核对四条测试，锁定单候选与多候选合并后的细微语义不变量：
1. 单候选下 `attempt === MAX_MODEL_ATTEMPTS` 且 `lastClassification?.tripWeight !== "immediate"` 时先触发一次预置强制换页（不清 `placedImageEntries`、只清 `lastPlacedEntryId`），而 `tripWeight === "immediate"` 时不触发预置换页；
2. 单候选第 2 次尝试且 `lastPlacedEntryId === undefined` 时 `runSubmission` 传 `allowFreshReset = false`（仅首次 `attempt === 1` 为 `true`），而多候选切到下一候选且 `lastPlacedEntryId === undefined` 时传 `true`；
3. 多候选遇到 `model_error` 且本轮已开口（`totalSayCount > 0`）时记失败后立即中止 `candidateLoop`，绝不切换下一候选也不重试；
4. 多候选最后一位候选遭遇 `tripWeight === "normal"` 错误时仅允许同模型再试一次（`sameModelRetried`），且切到新候选时重置 `sameModelRetried = false`。

- [ ] **Step 2: 运行定向测试确认基线通过**

Run: `node --test test/model-fallback-rounds.test.ts test/round-image-strip.test.ts`
Expected: PASS（基线绿，锁定现有精确语义，后续重构不得破坏）

- [ ] **Step 3: 合并 `src/app/rounds.ts:632-875` 双分支为单一候选提交循环**

实现约束（不展开完整方法体，锁定关键策略）：
- 定义 `const isSingleCandidate = candidates.length === 1;` 与单个 `candidateLoop: for (let idx = 0; idx < candidates.length; idx++)`。
- 封装 `submitOnce(modeInput)` 共享体处理 `canContinueOnEntry` → `runSubmission("continue" | "input")` → `shouldFallbackContinueToInput` / `ConversationBusy` 回退 → `settled` / `lastPlacedEntryId` / `placedImageEntries` / `totalSayCount` 记账。
- 保留差异点作为显式策略而非复制循环：
  - 切模权限：`canSwitchNow = !compactQueue.isCompacting(convKey) && (activeSubmitRounds.get(convKey) ?? 0) <= 1`；`idx > 0 && !canConfigureModel` 时 `break candidateLoop`；每次重配前 pop 旧 `roundActiveToken` 再 push 新 token；
  - 提交计数与 `continue` 判定：单候选按 `attempt = 1..MAX_MODEL_ATTEMPTS`（`attempt > 1` 查 `stillOnPage`）；多候选保留 `totalSubmits`（`totalSubmits > 1` 查 `stillOnPage`，`totalSubmits === 1` 首轮走 `"input"`）；
  - `runSubmission` 第 3 参：`isSingleCandidate ? (attempt === 1 && lastPlacedEntryId === undefined) : (lastPlacedEntryId === undefined)`；
  - 熔断器记账对象：`isSingleCandidate ? cand.candidate : activeRef`；
  - 预置强制换页：仅在 `isSingleCandidate` 且 `attempt === MAX_MODEL_ATTEMPTS && MAX_MODEL_ATTEMPTS > 1 && lastClassification?.tripWeight !== "immediate" && !forcedCompactRan` 时执行；
  - `context_overflow`：单候选要求 `!forcedCompactRan && totalSayCount === 0` 且仅 `attempt < MAX_MODEL_ATTEMPTS` 继续；多候选要求 `!forcedCompactRan`；
  - 多候选早退与同模型重试：多候选在 `model_error` 且 `totalSayCount > 0` 时记失败后立即 `break candidateLoop`；无下一候选且 `tripWeight === "normal"` 且 `!sameModelRetried` 时设 `sameModelRetried = true` 同模型重试一次，切换下一候选时重置 `sameModelRetried = false`；
  - 保留 `shouldRetryRoundAttempt(...)` 调用点及所有 `test/round-image-strip.test.ts`、`test/zero-egress-nudge.test.ts`、`test/quoted-images.test.ts`、`test/group-model-routing.test.ts` 检查的源码关键字结构。
  - 每个候选结束前 `finally { cand.releaseProbe(); }`（外层 finally 仍保底全量释放）。

- [ ] **Step 4: 运行全套关联测试与类型检查**

Run: `node --test test/model-fallback-rounds.test.ts test/round-image-strip.test.ts test/failed-run-queue.test.ts test/zero-egress-nudge.test.ts test/quoted-images.test.ts test/group-model-routing.test.ts test/engage-profile.test.ts && npm run typecheck`
Expected: 全部 PASS，0 type errors。

- [ ] **Step 5: 提交**

```bash
git1 add src/app/rounds.ts test/model-fallback-rounds.test.ts
git1 commit -m "refactor(rounds): 合并单候选与多候选提交重试循环"
```

---

### Task 2: 合并 `src/egress/policy.ts` 媒体与语音文件围栏校验

**Depends on:** `none` *(Wave 1 可并行)*

**Files:**
- Modify: `src/egress/policy.ts:276-336`
- Test: `test/policy.test.ts`, `test/sandbox-tool.test.ts`, `test/voice.test.ts`

**Interfaces:**
- Consumes: `fenceReadablePath`、`IMAGE_EXT`、`VOICE_EXT`、`MAGIC`、`EgressLimits`、`Rejection`
- Produces: 内部 `validateFencedFile(rawPath: string, limits: EgressLimits, opts: { exts: ReadonlySet<string>; checkMagic?: boolean }): Rejection | null`，对外仍导出 `validateMedia(rawPath, limits)` 与 `validateVoice(rawPath, limits)` 保持零破坏。

- [ ] **Step 1: 为 `validateVoice` 补写直接单测（覆盖全部错误码顺序）**

在 `test/policy.test.ts` 中新增 `validateVoice` 单测，覆盖：
1. 越界路径（`../a.mp3`）→ `media_outside`；
2. 符号链接指向 `mediaRoot` 之外 → `media_outside`；
3. 不允许后缀（`.png` / 无后缀）→ `media_type`（含 `vars.ext`）；
4. 不存在或目录 → `media_missing`；
5. 超 `maxMediaBytes` → `media_big`（含 `vars.size` 一位小数）；
6. 合法音频后缀且未超限 → `null`（不校验图片 magic）；
7. `validateOutbound` 同时传 `media` 与 `voice` 仍先返回 `voice_with_media`。

- [ ] **Step 2: 运行测试验证当前行为基线**

Run: `node --test test/policy.test.ts`
Expected: PASS（作为重构保护网）

- [ ] **Step 3: 在 `src/egress/policy.ts` 中抽取 `validateFencedFile` 并委托 `validateMedia` / `validateVoice`**

- 按严格顺序执行：lexical 围栏 → `fencedMediaOrOutside` → 后缀白名单 `opts.exts` → `statSync`（`isFile` → `maxMediaBytes`）→ 若 `opts.checkMagic` 为真则读前 16B 校验 `MAGIC` / `RIFF+WEBP` → 异常归 `media_missing`。
- 顺手修正 `src/egress/policy.ts:282` 已过时的注释（`look` 已直接用 `fenceReadablePath`，不复用 `validateMedia`）。

- [ ] **Step 4: 运行关联测试与类型检查**

Run: `node --test test/policy.test.ts test/sandbox-tool.test.ts test/voice.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add src/egress/policy.ts test/policy.test.ts
git1 commit -m "refactor(egress): 合并媒体与语音文件的路径围栏校验"
```

---

### Task 3: 条件化 `src/fish/startup.ts` 启动迁移

**Depends on:** `none` *(Wave 1 可并行)*

**Files:**
- Modify: `src/fish/startup.ts:46-83`
- Test: `test/startup.test.ts`, `test/static-tool-surface.test.ts`

**Interfaces:**
- Consumes: `AgentDoc`（来自 `@earendil-works/pi-durable`）、`configure`、`resolveChatModel`、`sessionToolChangeFor`、`AGENT_MAX_TURNS`
- Produces: 纯判定函数 `isAgentConfigAligned(current: AgentStateLike | undefined, target: TargetAgentConfig): boolean`（导出供单测直接覆盖），并在 `installStartupMigrations` 内仅对存在漂移的会话执行 `configure`。

- [ ] **Step 1: 为 Review Focus #2 写失败测试**

在 `test/startup.test.ts` 中新增测试覆盖 6 种场景：
1. `AgentDoc` 与目标完全一致（含 `model` / `thinkingLevel` / `maxTurns` / `tools: { remove: [...] }` 顺序无关一致 / 无 `modelTools`）→ `installStartupMigrations` 跳过 `configure`（`configured.length === 0`），且仍填充 `state.conversationModelCache`；
2. `model` 变化 → 触发 `configure`；
3. 目标 `thinkingLevel: null` 而库中残留 `"high"` → 判定不一致，触发 `configure` 并清除字段；
4. `maxTurns` 不等于 `AGENT_MAX_TURNS` 或缺失 → 触发 `configure`；
5. `tools` 为旧 `string[]`、`undefined`（当目标为 `{ remove }`）、或 `remove` 集合不同 → 触发 `configure`；目标 `tools: null` 时仅 `current.tools === undefined` 才一致；
6. 库中残留 `modelTools: { add: ["read"] }` 或任意非 `undefined` 值 → 判定不一致，触发 `configure(..., { modelTools: null })`。

同时在 `test/static-tool-surface.test.ts` 中补断言：真实 SQLite 连续重启两次，第二次无漂移不再重复写入 `AgentDoc` revision（或 `configure` 计数归零）。

- [ ] **Step 2: 运行测试确认新用例失败**

Run: `node --test test/startup.test.ts`
Expected: FAIL（当前无条件 `configure`，场景 1 断言 `configured.length === 0` 失败，且 `isAgentConfigAligned` 未导出）

- [ ] **Step 3: 在 `src/fish/startup.ts` 实现 `isAgentConfigAligned` 并在事务内条件化调用 `configure`**

实现约束：
- **在 `harness.commit(async (tx) => { ... })` 事务内通过 `tx.doc(AgentDoc, id)` 读取现有草稿判等**（不要用 `harness.snapshot(AgentDoc, ...)`，既避免破坏不区分 token 的 `fakeHarness` 测试桩，也避免读-改之间 TOCTOU）；全对齐的会话跳过 `configure`（`configured.length === 0`，事务本身不产生任何 `AgentDoc` 写入 revision）。
- `tools` 比较时，把目标 `{ remove: ToolRegistration[] }` 映射为排序去重后的 `tool.name` 字符串数组，与 `current.tools.remove` 排序后逐项比较。
- 无论是否跳过 `configure`，都要更新 `state.conversationModelCache` 保证内存缓存预热完整。

- [ ] **Step 4: 运行关联测试与类型检查**

Run: `node --test test/startup.test.ts test/static-tool-surface.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add src/fish/startup.ts test/startup.test.ts test/static-tool-surface.test.ts
git1 commit -m "refactor(startup): 仅在会话配置漂移时重写 AgentDoc"
```

---

### Task 4: 去除 `src/channel/debounce.ts` 的 `legacyOnly`/`loose` 旧流水兜底

**Depends on:** `none` *(Wave 2，先于 Task 6 避免与 `test/model-input-templates.test.ts` 冲突)*

**Files:**
- Modify: `src/channel/debounce.ts:268-366`
- Modify (test fixtures): `test/debounce.test.ts:165-185`, `test/qq.test.ts:191-217`, `test/quoted-images.test.ts:70-85`, `test/model-input-templates.test.ts:111-127,449-457,674`, `test/platform-isolation-fixes.test.ts:174-188`

**Interfaces:**
- Consumes: `DebounceMessage`、`RecentChatMessage`、`BurstMessage`
- Produces: 精简后的 `isLaterArrival`、`anchorIndex`、`burstMatcher`（仅按 `arrivalSeq` / `messageId` 精确匹配，移除 `loose` / `legacyOnly` 同人同话误删路径）；保持 `DebounceMessage.arrivalSeq?: number` 与 `RecentChatMessage.arrivalSeq?: number` 兼容 `mergeSkippedRecentItems` 与 `tools.test.ts`（不强制改坏不经 debounce 的辅助类型），但在 debounce 匹配路径上彻底移除 `loose` 文本回退。

- [ ] **Step 1: 为 Review Focus #3 写失败测试并补齐缺失 `arrivalSeq` 的测试夹具**

1. 在 `test/debounce.test.ts` 中：
   - 将 L170-181 原先验证“无 id 无 seq 靠同人同话误兜底”的 `legacyOnly` 用例，改写为正向防误删断言：当群背景和当前 burst 都是同一人说相同文本（如“好”），即使历史行缺 `arrivalSeq` 和 `messageId`，也不按文本 `loose` 匹配误删背景；有 `arrivalSeq` 或 `messageId` 时精确剔除自身。
2. 检查并给以下测试夹具补齐显式 `arrivalSeq`（确保全部经过 `withContext` 的用例都有确定顺序）：
   - `test/qq.test.ts:191-217`
   - `test/quoted-images.test.ts:70-85`
   - `test/model-input-templates.test.ts:111-127`（`incoming()` helper 支持自增或默认 `arrivalSeq`）
   - `test/platform-isolation-fixes.test.ts:174-188`

- [ ] **Step 2: 运行测试确认 `test/debounce.test.ts` 新防误删断言失败**

Run: `node --test test/debounce.test.ts`
Expected: FAIL（旧 `loose` 逻辑仍会把缺 seq/id 的同人同话背景误删）

- [ ] **Step 3: 精简 `src/channel/debounce.ts:268-366`**

- `burstMatcher`：删除 `loose` `Set` 与 `legacyOnly` 标志，仅按 `messageId` 和 `arrivalSeq` 精确判定；两者均无时返回 `false`（宁可保留背景，绝不按文本误删）。
- `anchorIndex`：保留 `arrivalSeq` 优先 → `messageId` 次之，移除 L288-293 按同 `userId` 扫最后一条的猜位置兜底（未命中直接返回 `bucket.length`）。
- 保留 `sameLine` 与 `mergeSkippedRecentItems`（`test/engage-policy-integration.test.ts:135-136` 显式测无序号行被 `mergeSkippedRecentItems` 过滤的契约，不越界改动）。

- [ ] **Step 4: 运行全套关联测试与类型检查**

Run: `node --test test/debounce.test.ts test/qq.test.ts test/quoted-images.test.ts test/model-input-templates.test.ts test/platform-isolation-fixes.test.ts test/engage-policy-integration.test.ts test/engage-free.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add src/channel/debounce.ts test/debounce.test.ts test/qq.test.ts test/quoted-images.test.ts test/model-input-templates.test.ts test/platform-isolation-fixes.test.ts
git1 commit -m "refactor(debounce): 移除无序号旧流水的同人同话兜底匹配"
```

---

### Task 5: 抽取 `src/records/fish-db-readonly.ts` 收口只读 SQLite 查询

**Depends on:** `none` *(Wave 1 可并行)*

**Files:**
- Create: `src/records/fish-db-readonly.ts`
- Create: `test/fish-db-readonly.test.ts`
- Modify: `src/fish/prompt-inspect.ts:1112-1142,1186,1231-1277,1328,1380-1393,1620`
- Modify: `src/memory/report.ts:162-205,278`
- Modify: `scripts/memory.ts:198-226,464`
- Modify: `src/prompt/lore-report.ts:466-500,619`
- Modify: `src/slang/report.ts:216-218,310-313,462`
- Modify: `src/records/browser-audit.ts:286-292`
- Test: `test/fish-db-readonly.test.ts`, `test/prompt-inspect.test.ts`, `test/memory-report.test.ts`, `test/lore-report.test.ts`, `test/slang-report.test.ts`, `test/browser-audit.test.ts`

**Interfaces:**
- Consumes: `node:sqlite` (`DatabaseSync`)
- Produces (`src/records/fish-db-readonly.ts`):
  - `openFishDbReadOnly(dbPath: string): DatabaseSync`（仅封装 `new DatabaseSync(dbPath, { readOnly: true })`；**不做** `existsSync` 吞错，保留调用方各自缺失策略）
  - `dbHasTables(db: DatabaseSync, tableNames: readonly string[]): boolean`
  - `encodeIndexedText(value: string): string` / `decodeIndexedText(raw: string | null): string | null`（集中收口 `pi-durable 1.7` JSON 编码字符串，未来升 `1.8+` schema v3 只改这一处！）
  - `querySessionDocs(db: DatabaseSync, kind: string, family: number): Array<{ key: string | null; value: unknown }>`
  - `queryConversationDoc(db: DatabaseSync, kind: string, conversationId: number): unknown | undefined`
  - `queryAllConversationDocs(db: DatabaseSync, kind: string): Array<{ ownerId: number; value: unknown }>`
  - `queryWindowEntries(db: DatabaseSync, sinceMs: number): Array<{ id: number; conversationId: number; record: string }>`

- [ ] **Step 1: 为 Review Focus #4 写 `test/fish-db-readonly.test.ts` 失败测试**

测试覆盖：
1. `openFishDbReadOnly` 面对不存在路径直接抛错且不创建文件或 `-wal`/`-shm`；
2. `dbHasTables` 准确判断单表/多表存在性；
3. `querySessionDocs` 返回同一 `document_id` 最新 `seq` 的 `base` revision，跳过 `retired_at IS NOT NULL`，兼容 `key_value` 为 `NULL` 与非空 JSON 编码字符串；且当数据库缺少 `documents` 或 `document_revisions` 表时安全返回 `[]`（不抛 SQLite 缺表错，保留 `memory/report.ts:163-166` 的降级语义）；
4. `queryConversationDoc` / `queryAllConversationDocs` 只读最新未 retire 的 conversation 文档（缺 `documents`/`document_revisions` 表时分别安全返回 `undefined` / `[]`）；
5. `queryWindowEntries` 按 `json_extract(record, '$.model[0].timestamp') >= sinceMs` 过滤并按 `id ASC` 返回；
6. 只读模式下尝试写库抛错（确保绝不写入 `var/fish.db`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/fish-db-readonly.test.ts`
Expected: FAIL（模块尚不存在）

- [ ] **Step 3: 实现 `src/records/fish-db-readonly.ts` 并接入 6 个只读消费端**

- 实现上述 7 个最小导出函数，保持零外部依赖（仅 `node:sqlite`）。
- 逐一替换以下重复查询（保留各调用方原有文件不存在策略与领域专属 SQL，如 `browser-audit.ts` 的 `json_each`、`slang/report.ts` 的 `slang.db` 查询、`scripts/memes.ts` 的 kind 集合扫描）：
  - `src/fish/prompt-inspect.ts`（删除本地 `dbHasTables`/`querySessionDocsFromDb`，复用 `openFishDbReadOnly`/`queryConversationDoc`/`queryAllConversationDocs`）
  - `src/memory/report.ts`（替换 `sessionDocs`、`readWindowEntries` 的 SQL 与 `openFishDbReadOnly`）
  - `scripts/memory.ts`（替换 `readDb` 内重复 `sessionDocs`，L464 旧版计数复用 `encodeIndexedText("fish.memory")`）
  - `src/prompt/lore-report.ts`（替换 `hasTable`、`collectFish` 窗口 SQL 与 `openFishDbReadOnly`）
  - `src/slang/report.ts`（替换 `dbHasTables`、fish entries 窗口 SQL 与 `openFishDbReadOnly`）
  - `src/records/browser-audit.ts`（替换 `openFishDbReadOnly` 与 `dbHasTables(db, ["entries"])`）

- [ ] **Step 4: 运行全套报表/审计测试与类型检查**

Run: `node --test test/fish-db-readonly.test.ts test/prompt-inspect.test.ts test/memory-report.test.ts test/memory-partial.test.ts test/lore-report.test.ts test/slang-report.test.ts test/browser-audit.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add src/records/fish-db-readonly.ts test/fish-db-readonly.test.ts src/fish/prompt-inspect.ts src/memory/report.ts scripts/memory.ts src/prompt/lore-report.ts src/slang/report.ts src/records/browser-audit.ts
git1 commit -m "refactor(records): 抽取 fish.db 只读 SQLite 查询共享层"
```

---

### Task 6: 清理 8 个已停用工具包、`repo` 死内核/bundle 与 `exposeSubagentInternalTools`

**Depends on:** `Task 4`, `Task 5` *(Wave 2，独占修改 `loader.ts`、`prompt-inspect.ts` 及共用测试)*

**Files:**
- Create: `src/tools/video/bili-card.ts`（迁出 `buildBiliVideoReport` 纯内核）
- Delete: `src/tools/ammo_list/`, `src/tools/ammo_submit/`, `src/tools/bili_video/`, `src/tools/dispatch_eh/`, `src/tools/dispatch_repo/`, `src/tools/now/`, `src/tools/react/`, `src/tools/restart/`, `src/subagents/repo/`, `agents/repo/`, `test/subagent-repo.test.ts`
- Modify: `src/tools/video/tool.ts:65`, `src/tools/loader.ts`, `src/tools/types.ts:24,401,406-410`, `src/tools/catalog.ts`, `src/fish/types.ts:230,233`, `src/fish/tool-surface.ts:179,196,199`, `src/app/boot.ts:297`, `src/fish/prompt-inspect.ts:54,182-183,1090-1091`, `scripts/inspect-prompt.ts:195`, `AGENTS.md`
- Modify (tests): `test/tools.test.ts`, `test/prompts.test.ts`, `test/model-input-templates.test.ts`, `test/video-share.test.ts`, `test/subagent-research.test.ts`, `test/channel-core-coupling.test.ts`, `test/browser-tool.test.ts`, `test/sandbox-tool.test.ts`, `test/slang-lookup.test.ts`, `test/slang-runtime.test.ts`, `test/prompt-inspect.test.ts`, `test/static-tool-surface.test.ts`

**Interfaces:**
- Consumes: `src/external/bili-client.ts`, `src/external/sanitize.ts`, `src/subagents/eh/`（保留，由 `dispatch_research` 使用）, `src/external/ammo-store.ts`（保留，由 `say_words` 使用）
- Produces:
  - `src/tools/video/bili-card.ts` 导出 `buildBiliVideoReport(client, args, signal)`；
  - `src/tools/loader.ts` 删除 `DISABLED_TOOL_PACKAGES` 与 `exposeSubagentInternalTools`，`FACTORIES` 收敛为 **40 包**（15 主鱼 + 1 按需 `screenshot_messages` + 24 子代理内部包）；
  - **保留** `src/fish/tool-surface.ts:238-242` 的 `tool_search` / `deferred === true` 启动期 fail-closed 守卫（仅 4 行零开销安全兜底，经评审决定不拆除）；
  - **保留** `src/model/config-schema.ts` / `src/model/config.ts` / `src/tools/config/schema.json` 中的 `"repo"` 角色名兼容，避免既有本机 `config/models.json` 含 `repo` 键时拒启。

- [ ] **Step 1: 迁出 `buildBiliVideoReport` 到 `src/tools/video/bili-card.ts` 并切换调用方**

1. 将 `src/tools/bili_video/tool.ts:36-180`（`fmtDuration`、`fmtDate`、`parseDanmakuXml`、`pickHighEnergy`、`buildBiliVideoReport`）移入 `src/tools/video/bili-card.ts`；
2. 将 `src/tools/video/tool.ts:65` 与 `test/video-share.test.ts` 的导入路径改为 `bili-card.ts`；
3. 运行 `node --test test/video-share.test.ts` 确认绿。

- [ ] **Step 2: 迁移使用 `exposeSubagentInternalTools` 的 4 个测试文件（不丢失集成包装覆盖）**

将以下 4 个测试文件完全移除 `exposeSubagentInternalTools: true`，改为直接实例化工具或走对应 `dispatch_*` 派单入口；**关键约束**：凡原用例验证 `withToolTimeout`、`skipsSeenLinkHarvest`（外链不进 `seen-links` 白名单）或权限闸等 `installToolSurface` 集成包装行为的断言，必须改经对应包装器（或真实 `dispatch_*` 入口）保留同等集成覆盖，不得因直接调用 factory 而静默绕过：
- `test/browser-tool.test.ts:349,581`
- `test/sandbox-tool.test.ts:164`
- `test/slang-lookup.test.ts:65,89-107`
- `test/slang-runtime.test.ts:171,231,256-260,505,511`

Run: `node --test test/browser-tool.test.ts test/sandbox-tool.test.ts test/slang-lookup.test.ts test/slang-runtime.test.ts`
Expected: 全部 PASS。

- [ ] **Step 3: 删除 8 个已停用工具包目录与 `src/subagents/repo/` / `agents/repo/`，同步清理全链路引用**

1. 删除 8 个停用工具包目录及 `src/subagents/repo/`、`agents/repo/`、`test/subagent-repo.test.ts`；**保留** `src/subagents/eh/`、`test/subagent-eh.test.ts`、`src/external/ammo-store.ts`、`src/tools/config/restart.ts` 及中心 `prompt/messages.md` 的 `restart_done` / `react_no_target`；
2. 更新 `src/tools/loader.ts`：移除 8 个 factory import/登记、`DISABLED_TOOL_PACKAGES` 导出与 `exposeSubagentInternalTools` 逻辑；
3. 清理 `repo` 回调/透传死链路与 `exposeSubagentInternalTools`：`src/tools/types.ts:24,401,406-410`（删 `DispatchRepoExtraDeps` / `onRepoJobSettled` / `exposeSubagentInternalTools`）、`src/tools/catalog.ts` 注释、`src/fish/types.ts:230,233`（删 `onRepoJobSettled` / `exposeSubagentInternalTools`）、`src/fish/tool-surface.ts:179,196,199`（删 `repoChainOf` / `onRepoJobSettled` / `exposeSubagentInternalTools`；**保留 L238-242 `tool_search`/`deferred` 运行时守卫**）、`src/app/boot.ts:297`（删 `onRepoJobSettled` 回调）；
4. 更新 `src/fish/prompt-inspect.ts`（仅删除 `DISABLED_TOOL_PACKAGES` 导入及 `disabledPackages` 字段；**保留**观测工具的 `deferred_tools_present` / `tool_catalog_section_present` 诊断项与 `scripts/prompts.ts` 校验）与 `scripts/inspect-prompt.ts:195` 打印；
5. 同步更新 `test/tools.test.ts`（48 → 40 包、删 disabled 循环）、`test/prompts.test.ts`（L66 移除 `"repo"` bundle 名，移除 `DISABLED_TOOL_PACKAGES` 过滤）、`test/model-input-templates.test.ts`、`test/video-share.test.ts`、`test/subagent-research.test.ts`、`test/channel-core-coupling.test.ts`（旧 `createRestartTool`/`createReactTool` 断言改为验证 `config(action="restart")` 或移除已删工具用例）、`test/prompt-inspect.test.ts`；在 `test/static-tool-surface.test.ts` 确认保留静态断言“无 `tool_search`、无 `deferred: true`、不含已删 8 个旧工具名”；
6. 同步更新 `AGENTS.md` 第 2 节关于工具包总数（40 包、不再保留 `DISABLED_TOOL_PACKAGES`）的契约描述。

- [ ] **Step 4: 运行全量验证（含 `npm run prompts`）**

Run: `npm run prompts && npm run typecheck && npm test`
Expected: `prompts` 校验通过（主鱼工具面 15/16 不变）、`typecheck` 0 errors、全部单测 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add -A
git1 commit -m "refactor(tools): 清理停用工具包与历史测试后门开关"
```

---

### Task 7: 拆分 `src/fish/prompt-inspect.ts`（2,149 行）为子模块目录 + 兼容 barrel

**Depends on:** `Task 5`, `Task 6` *(Wave 3，与 Task 8 可并行)*

**Files:**
- Create: `src/fish/prompt-inspect/types.ts`
- Create: `src/fish/prompt-inspect/fixtures.ts`
- Create: `src/fish/prompt-inspect/inspect.ts`
- Create: `src/fish/prompt-inspect/db.ts`
- Create: `src/fish/prompt-inspect/calibrate.ts`
- Create: `src/fish/prompt-inspect/matrix.ts`
- Modify: `src/fish/prompt-inspect.ts`（收敛为纯 re-export barrel，保持 4 个外部调用方零改 import）
- Test: `test/prompt-inspect.test.ts`, `test/lore-report.test.ts`, `scripts/prompts.ts`

**Interfaces:**
- Consumes: `src/records/fish-db-readonly.ts`（Task 5）、`src/tools/catalog.ts`
- Produces: `src/fish/prompt-inspect.ts` 原样重导全部既有导出符号（`GROUP_ONLY_TOOL_NAMES`、`PRIVATE_ONLY_TOOL_NAMES`、全部 type/interface、`estimateApproxTokens`、`defaultGroupProfileFixture`、`defaultWatchedFixture`、`defaultMemoryFixture`、`buildDiagnostics`、`inspectInitialSessionPrompt`、`readDbInspectFixtures`、`listDbConversations`、`extractDurablePromptFromDb`、`calibratePromptFromDb`、`inspectPromptMatrix`）。

- [ ] **Step 1: 锁定 barrel 导出清单基线**

在 `test/prompt-inspect.test.ts` 中确认（或补充一条轻量断言）上述对外函数导出均存在于 `../src/fish/prompt-inspect.ts`。
Run: `node --test test/prompt-inspect.test.ts`
Expected: PASS。

- [ ] **Step 2: 按职责拆分为 6 个子模块并用 `structuredClone` 替换手写 JSON 深拷贝**

- `types.ts`：常量与全部 interface/type；
- `fixtures.ts`：`estimateApproxTokens` 与默认夹具函数（替换 `JSON.parse(JSON.stringify(...))` 为 `structuredClone`）；
- `inspect.ts`：`createCapturingModels`、`resolveEntryKinds`、`buildDiagnostics`、`inspectInitialSessionPrompt`、`sha256Short`；
- `db.ts`：`readDbInspectFixtures`、`listDbConversations`、`extractDurablePromptFromDb`（复用 `src/records/fish-db-readonly.ts`）；
- `calibrate.ts`：`calibratePromptFromDb` 及 diff 辅助；
- `matrix.ts`：`inspectPromptMatrix`；
- `src/fish/prompt-inspect.ts`：只保留 `export *` / `export { ... }` barrel 重导（≤ 60 行）。

- [ ] **Step 3: 运行关联测试、脚本校验与类型检查**

Run: `node --test test/prompt-inspect.test.ts test/lore-report.test.ts && npm run prompts && npm run typecheck`
Expected: 全部 PASS，`scripts/prompts.ts` 与 `scripts/inspect-prompt.ts` 零修改直接工作。

- [ ] **Step 4: 提交**

```bash
git1 add src/fish/prompt-inspect.ts src/fish/prompt-inspect/ test/prompt-inspect.test.ts
git1 commit -m "refactor(prompt-inspect): 拆分超长观测模块为按职责子模块"
```

---

### Task 8: 抽取 `src/subagents/dispatch-common.ts` 瘦身活跃派单壳（不含 `draw`）

**Depends on:** `Task 6` *(Wave 3，与 Task 7 可并行；绝不触碰 `src/subagents/draw/dispatch-tool.ts`)*

**Files:**
- Create: `src/subagents/dispatch-common.ts`
- Modify: `src/subagents/research/dispatch-tool.ts`
- Modify: `src/subagents/sandbox/dispatch-tool.ts`
- Modify: `src/subagents/meme-ingest/dispatch-tool.ts`
- Test: `test/subagent-research.test.ts`, `test/subagent-sandbox.test.ts`, `test/subagent-meme-ingest.test.ts`, `test/async-subagents-e2e.test.ts`

**Interfaces:**
- Consumes: `LiveDoc`、`AsyncJobBusyError`、`AsyncJobsStoppedError`、`loadAgentBundle`、`renderTemplate`
- Produces (`src/subagents/dispatch-common.ts`):
  - `readCurrentRound(api, conversationId, context, opts?: { swallowError?: boolean }): Promise<LiveRound | undefined>`
  - `resolveDispatchChatKey(deps, conversationId, opts?: { preferScope?: boolean }): string | undefined`
  - `enqueueOrMapError(coordinator, job, say, errorKeys: { busy: string; stopped: string }): AsyncJobHandle`
  - `logSubagentCrash(kind: string, error: unknown, maxLen?: number): void`
  - `loadDispatchBoilerplate(manifest, deps, agentName, opts?: { mergeManifestMessages?: boolean })`（返回 `{ coordinator, bundle, messages, say } | undefined`）

- [ ] **Step 1: 为共享派单 helper 补齐/核对行为基线**

运行 3 个活跃派单与 E2E 测试确认当前行为全绿：
Run: `node --test test/subagent-research.test.ts test/subagent-sandbox.test.ts test/subagent-meme-ingest.test.ts test/async-subagents-e2e.test.ts`
Expected: 全部 PASS。

- [ ] **Step 2: 实现 `src/subagents/dispatch-common.ts` 并接入 `research` / `sandbox` / `meme-ingest`**

实现约束：
- 严格保留三者差异：
  - `sandbox` 读取 `LiveDoc` 传 `swallowError: true`（缺 round 放行），`research` / `meme-ingest` 传 `swallowError: false`（缺 round 硬拒）；
  - `meme-ingest` 传 `mergeManifestMessages: true`，且保留其三分支受理回执和崩溃时 `clearMemeImportJob`；
  - `settle` 策略各异，保持在各自文件中，不做过度抽象；
  - **绝不修改 `src/subagents/draw/dispatch-tool.ts`**。

- [ ] **Step 3: 运行关联测试与类型检查**

Run: `node --test test/subagent-research.test.ts test/subagent-sandbox.test.ts test/subagent-meme-ingest.test.ts test/async-subagents-e2e.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 4: 提交**

```bash
git1 add src/subagents/dispatch-common.ts src/subagents/research/dispatch-tool.ts src/subagents/sandbox/dispatch-tool.ts src/subagents/meme-ingest/dispatch-tool.ts
git1 commit -m "refactor(subagents): 抽取活跃派单工具公共骨架"
```

---

### Task 9: 拆分 `src/qq/onebot.ts` 纯解析与入站下载内核 + 清理 `state.ts` 死别名

**Depends on:** `none` *(Wave 1 可并行)*

**Files:**
- Create: `src/qq/onebot-parse.ts`（迁出 `onebot.ts:1648-2424` 无状态纯解析与格式化函数，~776 行）
- Create: `src/qq/inbound-media.ts`（迁出 `onebot.ts:1537-1646` `BoundedSemaphore` / `fetchInbound` / `fetchBounded` 与相关常量、`DnsLookup` 类型，~110 行）
- Modify: `src/qq/onebot.ts`（从两子模块导入并原路径 `export { ... }` 保零破坏）
- Modify: `src/app/state.ts:135-137`（删除无调用方的死别名 `runtimeFish`；保留顶层时间戳日志避免模块求值期启动日志丢失时间戳）
- Modify: `src/app/runtime.ts:39`（移除 `runtimeFish` 重导出）
- Test: `test/onebot*.test.ts`, `test/qq.test.ts`, `test/index-registration.test.ts`, `test/screenshot-integration.test.ts`, `test/runtime-hardening.test.ts`

**Interfaces:**
- Consumes: `src/browser/ssrf.ts`（`validateBrowserUrl` / `isBlockedIp`）
- Produces:
  - `src/qq/onebot-parse.ts`：导出 `withAccessToken`、`parseShareCard`、`parseGroupNotice`、`parseEvent`、`buildGroupTextSegments`、`buildGroupImageSegments` 及 CQ/@/时间线纯解析函数；
  - `src/qq/inbound-media.ts`：导出 `DnsLookup`、`BoundedSemaphore`、`fetchInbound`、`fetchBounded`（完整保留并发信号量、`lookup` 注入、无域名白名单的公网 IP 校验、禁重定向、流式封顶）；
  - `src/qq/onebot.ts`：保持原有全部导出符号零变更。

- [ ] **Step 1: 运行 QQ / OneBot 与运行时测试建立基线**

Run: `node --test test/onebot*.test.ts test/qq.test.ts test/index-registration.test.ts test/screenshot-integration.test.ts test/runtime-hardening.test.ts`
Expected: 全部 PASS。

- [ ] **Step 2: 拆出 `src/qq/onebot-parse.ts` 与 `src/qq/inbound-media.ts` 并在 `onebot.ts` 原路径 re-export**

- 只搬运纯函数与独立下载内核，**不动** WebSocket 生命周期、合并转发展开、语音转写私有缓存以及任何安全模型（不套用 `video-download.ts` 的 QQ 域名白名单）。
- 在 `src/qq/onebot.ts` 原样 re-export 迁出的公开函数与类型，保证外部 `src/app/state.ts`、`src/screenshot/fetch-messages.ts`、`scripts/{ops,probe,protocol}.ts` 及所有 `test/` 零修改。

- [ ] **Step 3: 清理 `src/app/state.ts` 与 `src/app/runtime.ts` 中的死别名 `runtimeFish`**

- 删除 `src/app/state.ts:135-137` 的 `runtimeFish` 定义与 `src/app/runtime.ts:39` 的 re-export；
- `state.ts:96-102` 的时间戳日志补丁保持原位（因 `state.ts` 模块求值期即输出启动日志，移入 `bootRuntime()` 会丢失早期时间戳）。

- [ ] **Step 4: 运行全套关联测试与类型检查**

Run: `node --test test/onebot*.test.ts test/qq.test.ts test/index-registration.test.ts test/screenshot-integration.test.ts test/runtime-hardening.test.ts test/platform-isolation-fixes.test.ts && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git1 add src/qq/onebot.ts src/qq/onebot-parse.ts src/qq/inbound-media.ts src/app/state.ts src/app/runtime.ts
git1 commit -m "refactor(qq): 拆分 onebot 纯解析与入站下载模块并清理死别名"
```

---

## 最终集成验证（全部 Task 完成后执行）

```bash
npm run prompts && npm run typecheck && npm test
```
Expected: 零报错、全量测试通过，且 `git1 status` 中 `src/tools/draw/`、`src/subagents/draw/`、`scripts/experiments/` 无任何改动。

---

## 阶段 ① 独立计划评审记录

- **Reviewer**：`pi-worker heavy`（`Kimi-K3.1-Pro` / `thinking: high` / `readOnly: true`），2026-12-21 完成。
- **已全部采纳并修订的 Finding**：
  1. **[Critical]** Task 6 删 `src/subagents/repo/` 遗漏 `onRepoJobSettled` / `repoChainOf` 消费链（`src/fish/types.ts:230`、`src/fish/tool-surface.ts:179,196`、`src/app/boot.ts:297`）→ 已补齐至 Task 6 改动列表与步骤，并明确保留 `models.json` schema 中的 `"repo"` 角色兼容。
  2. **[Suggestion]** Task 1 合并循环须显式锁定多候选 `totalSubmits`、`totalSayCount > 0` 早退与 `sameModelRetried` → 已补进 Task 1 Step 1 回归测试与 Step 3 约束。
  3. **[Suggestion]** Task 5 `querySessionDocs` / `queryConversationDoc` 须保留 `documents`/`document_revisions` 缺表安全降级（原 `memory/report.ts:163-166`）→ 已纳入 Task 5 Step 1 缺表单测与实现契约。
  4. **[Suggestion]** Task 6 移除 `tool-surface.ts:238-242` 的 4 行 `tool_search`/`deferred` 运行时 fail-closed 守卫性价比过低 → 采纳保留，不再删除这 4 行守卫。
  5. **[Suggestion]** Task 6 迁移 4 个 `exposeSubagentInternalTools` 测试时不得静默绕过 `installToolSurface` 的超时/`skipsSeenLinkHarvest`/权限包装 → 已加硬约束至 Task 6 Step 2。
  6. **[Minor]** 删除 `src/subagents/repo/` 时同步清理孤儿 `agents/repo/` 及 `test/prompts.test.ts:66` → 已合入 Task 6。
- **未解决项**：无。

