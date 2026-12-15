# 移除评价机制、人物画像迁入头部记忆与私聊记忆隔离 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 彻底移除无用的 `/评` 评价机制（含 `feedback` 数据/审批/渲染链路），将已批准的人物画像（`people`）迁入头部 `<memory>` 快照（整页冻结、仅建会话与压缩换页刷新，保护前缀缓存），轮内 `[记忆参考]` 瘦身为纯 `lore + cards`，并彻底禁止私聊（`qq:private:*`）参与长期记忆。

**Architecture:** 复用既有会话级 `MemorySnapshotDoc` + `section("memory")` 整页冻结基础设施，将 `renderStableMemorySection` 从渲染 `feedback` 切换为渲染 `state.people`（单人 ≤5 条最近有效事实 + 风格/口头禅、去重末尾重复的 `（YYYY-MM）` 锚点、总预算 2,500 字）；`recallDynamicMemoryHint` 与 `selectRuleDynamicMemory` 去除 `presentPeople` / `mentionedPeople`，仅保留 `lore` + `cards` 的规则/语义混合召回与冷却去重；通过 `isPrivateChatKey` 在会话登记、启动预热、`<memory>` section 与压缩抽取四层同时 fail-closed 隔离私聊。

**Tech Stack:** TypeScript (ESM / Node 26), `@earendil-works/pi-durable`, `node:test`, `node:sqlite`.

**Spec:** 本对话已拍板需求（2026-12-14）：
1. 彻底移除评价机制（`/评` 命令与 `feedback` 记忆链路）。
2. 人物画像（`people`）迁入头部 `<memory>`，仅在建会话与压缩换页时刷新，防止破坏前缀缓存；单人最多 5 条最近有效事实 + 风格/口头禅，头部总预算 2,500 字，顺手去重末尾重复的 `（YYYY-MM）` 时间锚点。
3. 轮内尾部 `[记忆参考]` 仅召回 `lore`（群里的说法）+ `cards`（事件卡片），不再重复注入人物画像。
4. 私聊（`qq:private:*`）彻底不参与长期记忆：不抽取、不注入、不建快照（换页仍正常做 `handoff`）。

## Global Constraints

- **验收命令**：每步相关单测通过；全部任务完成后必跑 `npm test` 与 `npm run prompts`（改 prompt 或工具文案必跑）。
- **持久化向后兼容**：`MemoryDoc`、`MemoryPrivateDoc`、`MemoryPendingDoc`、`MemorySnapshotDoc` 的 `version: 1` 一律**不得升号**；旧 `var/fish.db` 中可能残留的 `feedback` 字段、`fish.eval` entry、历史私聊 `MemorySnapshotDoc` / `MemoryPrivateDoc` 不得引发启动崩溃、反序列化报错或记忆泄漏。
- **文案契约**：所有模型可见文案统一放 `prompt/`（`prompt/messages.md`），禁止在 `src/` 内嵌文案、禁止保留未消费的死文案 key；`memory_recall_header` 仍必须以 `[记忆参考]` 开头，供 `stripHostRecallTail` / `compact.ts` 剥离。
- **Git 提交规范**：`type(scope): 中文祈使句`，不含 AI 署名；不直接修改生产 `macmini` 数据。
- **并行性判断**：4 个任务共享 `src/memory/model.ts`、`src/memory/render.ts`、`prompt/messages.md`、`test/fish-assembly.test.ts`，存在强顺序依赖，**仅适合 Serial（串行）执行**，不可并行拆分。

## Review Focus

1. **旧库残留 `feedback` 与 `fish.eval` 兼容**：旧 `var/fish.db` 的 `MemoryDoc` 含 `feedback: [...]`、旧 transcript 含 `kind: "fish.eval"` entry 时，加载、`applyPatch`、压缩换页（`compact`）与 `scripts/memory.ts` 只读查看均不得抛错，且旧 `feedback` 不再注入头部 `<memory>`。
2. **存量私聊残留快照防泄漏**：旧 `var/fish.db` 中已存在的 `qq:private:*` 会话可能已有 `MemorySnapshotDoc`（`text` 非空）与 `MemoryPrivateDoc`；即使重启后未重建会话，`section("memory")`、`recallMemoryHint`、`warmMemoryMappings` 与 `compactor` 均须对私聊严格 fail-closed（零注入、零抽取），同时私聊 `handoff` 换页与 `scene`（`scenes/private.md`）照常工作。
3. **头部 `<memory>` 整页冻结保缓存**：群聊中途批准新人物记忆（或自动更新人物事实）后，当页 `section("memory")` 输出必须保持字节级不变，直至 `compact` 换页 `reset` 成功后由 `onAfterReset → refreshMemorySnapshot` 更新。
4. **重复年份锚点与超预算边界**：旧 fact 文本末尾自带 `（2026-11）` 或 `(2026-11)` 时不拼出 `（2026-11）（2026-11）`；无别名人物（`names: []`）不拼出 `qq:123（qq:123）` 重复标识；人物总数超 2,500 字总预算时按完整行从尾裁剪，不留孤立标题、不截断半行或 UTF-16 代理对。
5. **非主人发 `/评` 的静默行为与权限闸顺序**：移除 `/评` 后，非主人发 `/评 ...` 不再回 `eval_rejected`，统一落入「非主人其余 `/` 命令静默返回 `null`」闸门，且不得破坏 `/draw` 白名单与主人专属命令的拦截顺序。

---

### Task 1: 移除 `/评` 指令与 `feedback` 评价全链路

**Depends on:** `none`

**Files:**
- Delete: `src/commands/eval.ts`
- Modify: `src/commands/index.ts:1-46,162-290`
- Modify: `src/inbound/pipeline.ts:256-288`（仅移除专供 `EvalCommandDeps` 且无其他消费方的字段，保留 `homeDir`/`chatKeyFor`/`mappingKeys`/`recent` 中被其余命令或管线使用的部分）
- Modify: `src/fish/tool-surface.ts:123,140`（移除启动必检文案 key `"memory_feedback_missing_quote"`；`"memory_people_header"` 在 Task 2 移除）
- Modify: `src/fish/compactor.ts:34-40`（`writeMemoryDraft` 移除 `next.feedback` 写回，仅保留清理遗留 `feedback` 字段：`delete (draft as { feedback?: unknown }).feedback`）
- Modify: `src/fish/docs.ts`、`src/fish/drain.ts`、`src/harness.ts`（移除仅服务 `/评` 定位的 `SentmapDoc` 定义、每条发消息额外提交的 `fish.sentmap` 写账逻辑与导出；旧库残留 `fish.sentmap` 孤儿行不影响 pi-durable 启动）
- Modify: `src/memory/model.ts`（移除 `FeedbackFactMeta`、`FeedbackContextItem`、`EvalTargetSnapshot`、`FeedbackMeta`、`MemoryEvalEntry`、`MEMORY_EVAL_KIND`、`FEEDBACK_*` 常量、`MemoryFact.kind/meta`、`MemoryState.feedback`、`MemoryPatch.feedback`、`MEMORY_CAPS.feedback*`）
- Modify: `src/memory/patch.ts`（移除 `feedback` 拷贝、入库、淘汰与仅给 feedback 用的 `byAgeHits`）
- Modify: `src/memory/pending.ts`（移除 `buildFeedbackPending`、`PendingMemoryEntry.feedback/feedbackContext`、`effectivePendingPatch` / `summarizePatch` / `summarizePendingItem` / `splitPendingPatch` 中的 feedback 分支）
- Modify: `src/memory/reconcile.ts:264,267`（移除 `entry.feedback` 与 `p.feedback` 过滤分支）
- Modify: `src/memory/extract.ts:123`（移除 `patch.feedback?.length` 计数项）
- Modify: `src/memory/merge.ts`、`src/memory/publicize.ts`、`src/memory/approval.ts`、`src/memory/query.ts`、`src/memory/render.ts`（移除 `renderFeedbackLines`，使 `renderStableMemorySection` 暂时返回 `undefined` 留待 Task 2 接入 `people`）、`src/memory/report.ts`（移除 `MemoryLibraryStats.feedback` 及对应输出行）、`src/memory/index.ts`
- Modify: `src/compact.ts`（移除 `MEMORY_EVAL_KIND` / `fish.eval` 转录白名单分支）
- Modify: `src/fish/memory-admin.ts`（移除 feedback 相关导入与 `memory_feedback_missing_quote` 展示逻辑）
- Modify: `scripts/memory.ts`、`scripts/verify-memory-expire.ts`（移除 feedback 展示与 F8 feedback 回归用例）
- Modify: `prompt/messages.md:160-169,194-195`（更新 `cmd_unknown` 去掉 `/评`；删除 `eval_rejected`、`eval_receipt`、`eval_unknown_target`、`memory_feedback_missing_quote`）
- Test: `test/commands.test.ts`、`test/memory-partial.test.ts`、`test/compact.test.ts`、`test/memory-report.test.ts`、`test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `CommandHandlerDeps` 不再继承 `EvalCommandDeps`；`createCommandHandler` 拦截顺序变为：`① 非 / 且非 /meta → ② /draw 白名单 → ③ 非主人静默 → ④ 取回执落点 → ⑤ /draw-direct → ⑥ /meta → ⑦ 主人 /记忆、管理命令与未知 /xxx`。
  - `MemoryState`（`version: 1`）不再包含 `feedback` 字段；旧 JSON 带 `feedback` 字段经 `applyPatch` / `mergeMemoryStates` 处理不报错且不透传。

- [ ] **Step 1: 编写/更新失败测试（锁定移除 `/评`、旧库残留 `feedback` 兼容与非主人静默）**

在 `test/commands.test.ts` 中：
- 移除 `parseEvalCommand` 与主人 `/评` 用例；
- 将「非主人群内发 `/评 差 ...` 回 `eval_rejected`」改为断言返回 `null`（静默放行，不入 outbox）；
- 新增主人发 `/评 好 干得好` 返回 `cmd_unknown` 且回执不含 `/评`。

在 `test/memory-partial.test.ts` 中：
- 移除旧 `buildFeedbackPending` / `feedback` 公共化 / `feedback` 渲染测试；
- 新增兼容性断言：传入携带遗留 `feedback: [{ id: "f-old", ... }]` 的 `MemoryState`（强制类型断言模拟旧 `fish.db` 反序列化对象）调用 `applyPatch` 与 `mergeMemoryStates` 不抛错，且返回结果不含 `feedback` 字段。

- [ ] **Step 2: 运行定向测试确认失败**

Run: `node --test test/commands.test.ts test/memory-partial.test.ts`
Expected: FAIL（旧 `/评` 仍被拦截、`feedback` 仍被透传或编译失败）

- [ ] **Step 3: 移除 `src/commands/eval.ts` 及全链路 `feedback` / `/评` 实现与文案**

按上方 Files 清单逐文件清理：
1. 删除 `src/commands/eval.ts`，更新 `src/commands/index.ts` 与 `src/inbound/pipeline.ts`（注意检查 `chatKeyFor` / `mappingKeys` / `recent` / `homeDir` 在 `MemoryCommandDeps`、`AdminCommandDeps`、`drawDepsOf` 的引用，仅删真正不再被 `CommandHandlerDeps` 消费的属性）。
2. 清理 `src/memory/*`（含 `reconcile.ts:264,267`、`extract.ts:123`）、`src/compact.ts`、`src/fish/compactor.ts:34-40`、`src/fish/memory-admin.ts`、`src/fish/tool-surface.ts:140`、`scripts/memory.ts`、`scripts/verify-memory-expire.ts` 的 `feedback` / `MemoryEvalEntry` / `fish.eval` 逻辑；保持 `MemoryDoc` / `MemoryPrivateDoc` / `MemoryPendingDoc` / `MemorySnapshotDoc` 的 `version: 1` 不变。
3. 移除仅给 `/评` 用的 `SentmapDoc` 定义与 `src/fish/drain.ts` 的 sentmap 写账（同步清理 `src/harness.ts` 导出及相关单测，检查 `test/harness-assembly.test.ts` 守卫）。
4. 更新 `prompt/messages.md` 删除 `eval_rejected`、`eval_receipt`、`eval_unknown_target`、`memory_feedback_missing_quote`，更新 `cmd_unknown` 文案。
5. 同步更新 `test/compact.test.ts`、`test/memory-report.test.ts`、`test/fish-assembly.test.ts`（先移除其中 `buildFeedbackPending` 导入与依赖 feedback 的断言，Task 2 再用 `people` 重建快照冻结断言）。

- [ ] **Step 4: 运行单测与提示词检查**

Run: `npm test && npm run prompts`
Expected: 全部 PASS，无未使用的 `messages.md` key 报错。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor(memory): 移除 /评 评价指令与 feedback 记忆链路"
```

---

### Task 2: 人物画像迁入头部 `<memory>` 快照，轮内 `[记忆参考]` 瘦身为纯 `lore + cards`

**Depends on:** `Task 1`

**Files:**
- Modify: `src/store.ts:117-139`（`MemorySnapshotState` 新增可选 `schema?: number`，保持 `MemorySnapshotDoc` `version: 1` 不变；导出 `MEMORY_SNAPSHOT_SCHEMA = 2` 用于存量群会话从旧 feedback 快照一次性迁移到人物画像快照）
- Modify: `src/fish/memory-snapshot.ts:95-115`（`refreshMemorySnapshot` 写入 `snap.schema = MEMORY_SNAPSHOT_SCHEMA`；`ensureMemorySnapshot` 改为仅当 `snap !== undefined && snap.refreshedAt !== 0 && snap.schema === MEMORY_SNAPSHOT_SCHEMA` 时跳过，使存量旧 v1 空快照或残留 feedback 快照在升级后启动时一次性重算为人物画像，之后整页严格冻结直至压缩换页）
- Modify: `src/fish/tool-surface.ts:123`（移除启动必检文案 key `"memory_people_header"`）
- Modify: `src/memory/model.ts`（`MEMORY_CAPS` 增加 `stableRenderChars: 2500`、`stableFactsPerPerson: 5`、`stableCharsPerPerson: 300`；清理不再使用的 `renderChars` 若无外部调用方则评估去留）
- Modify: `src/memory/render.ts`
- Modify: `src/memory/recall.ts`
- Modify: `src/memory/report.ts`（`observed.sections` 收敛为 `{ lore, cards }`，未知小标题行重置 `activeSec = undefined` 以兼容旧日志而不依赖已删文案 key；离线回放继续消费 `recallDynamicMemoryHint`）
- Modify: `src/memory/index.ts`（同步导出表）
- Modify: `prompt/messages.md:170-178`（更新 `memory_section_header` 与 `memory_recall_header`；删除已不再渲染的 `memory_people_header` 与 `memory_mentioned_people_header`）
- Test: `test/memory-partial.test.ts`、`test/memory-recall.test.ts`（或仓库内现有动态召回测试文件）、`test/fish-assembly.test.ts`、`test/memory-report.test.ts`

**Interfaces:**
- Produces:
  - `renderStableMemorySection(state: MemoryState, messages: Record<string, string>): string | undefined`
    - 仅渲染 `state.people`（按 `updatedAt` 降序、同值按 `subject` 字典序稳定排列）；
    - 每人仅取有效事实（`invalidAt === undefined`）按 `at` 降序前 `MEMORY_CAPS.stableFactsPerPerson`（5）条；
    - 展示名：取 `person.names` 最后一个非空元素；若存在且与 `person.subject` 不同，格式为 `- ${display}（${subject}）：...`，否则 `- ${subject}：...`；
    - 时间锚点去重：若 `sectionSafe(fact.text)` 末尾已匹配 `/[（(]\d{4}-\d{2}[）)]$/`，不再追加 `（${monthAnchor(fact.at)}）`；
    - 每人附带 `风格：...` 与 `口头禅：...`（有则拼），单人上限 `MEMORY_CAPS.stableCharsPerPerson`（300 字，超限时从后丢整段，仅剩首段仍超限时按码点安全截断）；
    - 无有效可渲染人物返回 `undefined`；有内容时首行拼 `messages["memory_section_header"]`，整块受 `MEMORY_CAPS.stableRenderChars`（2500 字）约束按完整行从尾裁剪（裁剪后若只剩标题行则返回 `undefined`）。
  - `DynamicMemorySelection`：`{ lore: readonly MemoryLore[]; cards: readonly MemoryCard[] }`
  - `selectRuleDynamicMemory(state, scope, options)` & `recallDynamicMemoryHint(state, scope, messages, options)`：不再返回或渲染 `presentPeople` / `mentionedPeople`；`answer` 与 `ambient` 模式均只召回 `lore`（≤5，词面优先 + 语义阈值 `0.56`）与 `cards`（≤2，关键词或 `card.subjects` 命中在场发言人优先 + 语义阈值 `0.54`），保留冷却去重与 `ambient` 350 字预算。

- [ ] **Step 1: 编写失败测试（覆盖头部人物渲染、锚点去重、超预算整行裁切、动态召回仅含 `lore + cards`、整页冻结仅压缩刷新）**

在 `test/memory-partial.test.ts` 新增/更新用例：
- `renderStableMemorySection` 渲染全部有效 `people`，按 `updatedAt` 降序，单人最多取最近 5 条有效事实（排除 `invalidAt !== undefined`），包含别名与 `（qq:...）`，无别名时不重复 `qq:...（qq:...）`；
- 事实文本末尾自带 `（2026-11）` 或 `(2026-12)` 时不重复追加时间锚点；
- 超出 `MEMORY_CAPS.stableRenderChars`（2500）时按完整行从尾裁剪，不出现半行截断或孤立标题；
- `renderDynamicMemoryHint` / `recallDynamicMemoryHint` 命中在场发言人或正文提及人名时**不输出**人物画像块，仅输出命中的 `lore` 与 `cards`（`cards` 仍支持通过 `card.subjects` 命中在场发言人）。

在 `test/fish-assembly.test.ts` 重建快照冻结用例（以 `people` 替代旧 `feedback`）：
- 建会话后 `section("memory")` 包含已批准人物画像；
- 存量旧版快照（`refreshedAt > 0` 但无 `schema` 字段，如旧空串或残留旧 `feedback` 文本）经 `ensureMemorySnapshot` 会一次性刷新为最新人物画像并写 `schema = 2`，再次调用 `ensureMemorySnapshot` 不再覆盖；
- 页内批准新人物记忆后，`section("memory")` 保持原快照不变（保护前缀缓存）；
- 触发 `compact` 换页 `reset` 后，`onAfterReset → refreshMemorySnapshot` 刷新快照，新页 `section("memory")` 出现新人物画像。

- [ ] **Step 2: 运行定向测试确认失败**

Run: `node --test test/memory-partial.test.ts test/fish-assembly.test.ts`
Expected: FAIL（`renderStableMemorySection` 返回 `undefined`，动态召回仍输出在场人物）

- [ ] **Step 3: 实现头部人物渲染、动态召回瘦身、报表与文案更新**

1. 在 `src/memory/model.ts` 添加 `stableRenderChars: 2500`、`stableFactsPerPerson: 5`、`stableCharsPerPerson: 300`。
2. 在 `src/memory/render.ts` 实现新的 `renderStableMemorySection`（含 `formatFactWithAnchor` 年份去重、无别名去重、单人 300 字截断与整块 2500 字整行尾裁）；收敛 `DynamicMemorySelection`、`selectRuleDynamicMemory`、`renderBlockEntriesFromSelection`、`renderMemory` 移除 `presentPeople` / `mentionedPeople` 与不再使用的死函数。
3. 在 `src/memory/recall.ts` 移除 `presentPeople`、`mentionedPeople`、`isNameMentioned`、`latestDisplayName` 等人物召回分支，保留 `lore` + `cards` 规则 + 语义补位与冷却去重（`ambient` 模式保持 `MEMORY_AMBIENT_RENDER_CHARS = 350` 预算）。
4. 在 `src/store.ts` 与 `src/fish/memory-snapshot.ts` 接入 `MEMORY_SNAPSHOT_SCHEMA = 2`（保持 `MemorySnapshotDoc` `version: 1` 不变），并在 `src/fish/tool-surface.ts:123` 移除 `"memory_people_header"` 必检项。
5. 在 `src/memory/report.ts` 收敛 `observed.sections` 为 `{ lore, cards }`，对旧日志中不认识的非列表小标题行置 `activeSec = undefined` 防止误计；同步更新 `formatMemoryReport` 与 `test/memory-report.test.ts`。
6. 在 `prompt/messages.md` 更新 `memory_section_header`、`memory_recall_header`，删除 `memory_people_header` 与 `memory_mentioned_people_header`。
7. 同步更新仓库内全部受影响的召回测试（如 `test/memory-recall*.test.ts`、`test/memory-cooldown*.test.ts`）。

- [ ] **Step 4: 运行全量单测与提示词检查**

Run: `npm test && npm run prompts`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(memory): 迁入人物画像到头部快照并精简动态召回"
```

---

### Task 3: 彻底禁止私聊（`qq:private:*`）参与长期记忆

**Depends on:** `Task 2`

**Files:**
- Modify: `src/fish/group.ts:98-119`
- Modify: `src/fish/memory-snapshot.ts:37-48,80-128`
- Modify: `src/fish/extension.ts:91-107`
- Modify: `src/fish/compactor.ts:182-206`
- Test: `test/fish-assembly.test.ts`、`test/compact.test.ts`

**Interfaces:**
- Consumes: `isPrivateChatKey` from `src/channel/address.ts`
- Produces:
  - 凡 `isPrivateChatKey(chatKey)` 为真：
    - `group()` 不写入 `memoryKeyByConversation`，不调用 `ensureMemorySnapshot` / `refreshMemorySnapshot`（仍写入 `chatKeyByConversation`）；
    - `warmMemoryMappings()` 写入 `chatKeyByConversation`，跳过 `memoryKeyByConversation` 与快照补刷列表；
    - `section("memory")` 解析 `chatKey` 后遇 `isPrivateChatKey(chatKey)` 直接返回 `undefined`（忽略旧库残留 `MemorySnapshotDoc`）；
    - `readMergedMemory` / `recallMemoryHint` / `refreshMemorySnapshot` 均对私聊 fail-closed；
    - `compactor` 的 `memoryKeyOf` 对私聊返回 `undefined`（`compact.ts` 跳过记忆抽取、照常执行 `handoff` 换页），`savePendingMemories` 对 `isPrivateChatKey(originChatKey)` 增加纵深防御早退。

- [ ] **Step 1: 编写失败测试（私聊零记忆四重验证）**

在 `test/fish-assembly.test.ts` 新增用例：
1. 私聊会话（`qq:private:2928390812`）创建与复用时：不写 `MemorySnapshotDoc`，`section("memory")` 返回 `undefined`（即使同人格存在公共记忆或历史 `MemoryPrivateDoc`）；
2. 预先在旧库中为私聊会话写入非空 `MemorySnapshotDoc`，重启预热（`warmMemoryMappings`）并调用 `section("memory")` 与 `recallMemoryHint`：两者均严格返回 `undefined`；
3. 私聊会话触发 `compact` 换页：`handoff` 摘要换页成功，且记忆抽取回调不被调用、`MemoryPendingDoc` 与 `MemoryPrivateDoc` 零新增；同时 `scenes/private.md` 仍正常注入 `section("scene")`。

- [ ] **Step 2: 运行定向测试确认失败**

Run: `node --test test/fish-assembly.test.ts`
Expected: FAIL（私聊当前仍注册 `memoryKeyByConversation`、初始化快照并触发记忆抽取）

- [ ] **Step 3: 实现私聊长期记忆四层 fail-closed 隔离**

按 Files 清单修改 `src/fish/group.ts`、`src/fish/memory-snapshot.ts`、`src/fish/extension.ts`、`src/fish/compactor.ts`。

- [ ] **Step 4: 运行全量单测**

Run: `npm test`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(memory): 禁止私聊会话参与长期记忆抽取与注入"
```

---

### Task 4: 文档同步与全量验收

**Depends on:** `Task 3`

**Files:**
- Modify: `AGENTS.md:13,55`
- Modify: `README.md`（长期记忆与 `fish.memory.snapshot` 描述处）
- Modify: `.agents/skills/ops/references/memory.md`（同步头部稳定块改为人物画像、轮内动态召回仅说法/卡片、私聊不参与记忆、移除 `/评` 提及）
- Modify: `src/store.ts:117-131`（同步 `MemorySnapshotState` / `MemorySnapshotDoc` 注释为人物画像快照）

- [ ] **Step 1: 同步更新文档与注释**

确保 `AGENTS.md` 第 1 节命令拦截顺序（去 `/评`）、第 5 节长期记忆双层机制（头部稳定块 = 群友人物画像、整页冻结仅建会话与压缩换页刷新；轮内动态召回 = 说法与卡片；私聊不参与长期记忆）、`README.md`、`.agents/skills/ops/references/memory.md`、`src/store.ts` 注释全部与代码实现一致。

- [ ] **Step 2: 运行全量回归与提示词审查**

Run: `npm test && npm run prompts`
Expected: 全部 PASS，零告警、零未注册/死文案。

- [ ] **Step 3: 核查工作区无遗留引用**

Run: `rg -n "parseEvalCommand|eval_rejected|eval_receipt|eval_unknown_target|memory_feedback_missing_quote|buildFeedbackPending|FeedbackFactMeta|MemoryEvalEntry" src/ prompt/ test/ scripts/`
Expected: 无任何匹配（退出码 1）。

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "docs(memory): 同步长期记忆头部人物画像与私聊隔离文档"
```

---

## Independent Plan Review Log

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, model `glm-5.4`, taskId `341b0063-bdf8-467d-8abf-d06eeb1e0191`)
- **Applied Findings (all 3 Criticals fixed inline before execution):**
  1. `src/fish/tool-surface.ts:123,140` 启动必检文案 key 列表含 `"memory_people_header"` 与 `"memory_feedback_missing_quote"`，已补入 Task 1 & Task 2 清理清单（否则删 key 后拒启）。
  2. Task 1 补齐 `src/fish/compactor.ts:34-40`、`src/memory/reconcile.ts:264,267`、`src/memory/extract.ts:123` 三处 `feedback` 引用，并明确移除仅服务 `/评` 的 `SentmapDoc`（`src/fish/drain.ts` 每条出站消息省去一次无用事务）。
  3. 存量群会话 `MemorySnapshotDoc`（已有 `refreshedAt > 0` 但 `text: ""` 或残留旧 `feedback`）：新增 `MemorySnapshotState.schema?: number`（`MEMORY_SNAPSHOT_SCHEMA = 2`，不升 `version: 1`），升级首次启动经 `ensureMemorySnapshot` 一次性重算为人物画像，之后整页严格冻结至压缩换页。
- **Verified Safe:** 私聊 `/记忆` 审批通道不依赖私聊自身的 `memoryKeyByConversation`；`known.ts`、`vectors.ts`、`RoundScope`、`runtime.ts` 无隐藏破坏。
