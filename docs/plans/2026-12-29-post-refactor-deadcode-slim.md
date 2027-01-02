# 重构后全仓 Deadcode 与过时代码大瘦身实施计划

> **For agentic workers:** Implement this plan task-by-task in order (or in parallel across disjoint dependency groups inside isolated `git worktree`s). Work each step as written, run the exact verification command for every task before committing, check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before its dependencies pass. Never stage unrelated files (`git add -A src/ test/` is forbidden); stage only the explicit files listed in each task.

**Goal:** 彻底清除大重构（薄 Router + 多模态 Speaker + 全能一次性 Worker + 单文件人格 + 机械换页 + 纯向量记忆）遗留的死代码、传递死簇、已退役技能与过时文档/一次性脚本，同时保持全量测试、提示词校验与裁判门禁全绿。

**Architecture:** 在独立隔离的 `git worktree`（基于干净 `HEAD` 分支）中按依赖顺序执行 6 个任务单元：先拆除独立传递死簇（`ammo`+`fish-config.coding`、`context-fork`、旧 `tools/meme`+`research` 内未挂载 `browser` 分支、`app/rounds`+`memory/render`），再清理剩余零引用导出/仅测试续命包装（按精确签名与返回形态将有价值的回归断言迁移至现行 API，绝不裸删安全覆盖）与 TS 编译器级非导出死逻辑，最后同步退役 Skills、过时文档与废脚本并跑全量门禁收口。

**Tech Stack:** TypeScript (Node.js native TS strip-types), `node:test`, `@earendil-works/pi-durable`, `@earendil-works/pi-schema`, `ast-grep`（`verify:harness`）。

**Spec:** 本计划依据 2026-12-29 全仓只读盘点、深度语义审计、阶段①独立审查（`pi-worker heavy`）及用户拍板范围（纳入 T1 确凿死代码、T2 全部传递死簇含彻底移除 `ammo.dailyBudget` 回退、T3 文档/Skills 与 4 个一次性废脚本 + `__pycache__`；不删 T4 历史实验归档 `scripts/experiments/` 与 `experiments/`）。

## Global Constraints

- **隔离工作区与脏改动保护**：必须在基于干净 `HEAD` 的独立 `git worktree` 中实施，绝不触碰主工作区既有的未提交改动（`scripts/comfy-tuner/{presets.json,server.py,test_server.py}`、`src/tools/characters.ts`、`src/tools/tags/*`、`test/characters.test.ts`、`test/tags.test.ts` 与未跟踪的 `docs/plans/*.md`）；仅在主工作区/目标路径清理未跟踪编译垃圾 `scripts/comfy-tuner/__pycache__/`。所有 commit 均显式指定文件列表，**禁止宽泛使用 `git add -A src/ test/`**。
- **严禁误删活底座**：
  - 必须保留 `models.coding`（`config/models.json` 角色与 `/do` / Worker 模型路由，含 `test/coding-config.test.ts` 的 `models.coding` 用例与 `src/tools/config/TOOL.md` 对 `models.coding` 的角色说明），仅删除 `fish.config.json` 的 `coding` 热配置块；
  - 必须保留 `src/tools/browser/`、`browserEnabled`/`browserMaxSteps`/`browserMaxPerRound`、`scripts/browser-e2e-host.ts`（`npm run test:browser-e2e`）、Worker `browser_browse` 及 `src/subagents/research/tools.ts:151-166` 的跨模块活跃 helper `researchBrowserClientOf`（被 `src/app/worker-wiring-runtime.ts:15,128` 消费）；
  - 必须保留 `src/subagents/context-envelope.ts` 中被 `draw`/`eh` 使用的活跃导出，以及 `test/context-envelope.test.ts:119-174` 的活跃契约覆盖（仅删 `snapshotDispatchContextEnvelope`）；
  - 必须保留 `src/tools/characters.ts` 的 `loraBook`（被实验脚本活跃消费）、`src/tools/draw/backends/anima3.8b-q35/index.ts:65` 的活跃常量 `UNET_NODE_ID`、`src/app/subagent-result-frame.ts:15` 的活跃常量 `ASYNC_JOB_BRIEF_MAX`（负责 `sanitizeJobBrief` 60 字截断）、`src/inbound/pipeline.ts:213` 的 `mappingKeys`（透传给 `news-runtime.ts:177`）、`EngagementMode = "legacy" | "free"`（prompt 裁剪使用）、11 个具名测试隔离钩子及 `shutdownImageWorker`；
  - 必须保留 `src/media/meme-search.ts`、`src/media/meme-store.ts`（仅删 `hasMemeMd5`/`findMemeByMd5`）、`say_meme`、`meme_add`、`meme_import` 与 Worker `meme_search`/`meme_list`；
  - 对 `test/helpers/literal-guard.ts` 与 `test/support/authoritative-templates.ts` 中仅同文件内部使用的辅助符号，**只去 `export` 修饰符、绝不删除符号定义**。
- **测试覆盖只迁不降**：对具备真实安全/业务价值的死包装测试，按各任务明确写定的目标签名、返回解包方式与 fixture 约束迁移至现行生产 API，禁止削弱回归覆盖。
- **AST 棘轮与 Prompt 门禁只减不增**：删除含白名单条目的文件或死分支后，同步清理 `test/helpers/literal-guard.allow.json` 中对应的陈旧条目；任何修改 `prompt/`、`AGENTS.md` 或 `TOOL.md` 的任务必须通过 `npm run prompts`。
- **提交规范**：遵循 `type(scope): 中文祈使句`（≤50 字、无结尾句号、无 AI 署名），优先使用 `git1`，不可用时回退 `git`。

## Review Focus

以下 5 类最容易在瘦身重构中引发隐性回归的风险点，已分别锚定到对应任务的验收测试中：

1. **删除 `ammo` 簇与 `ammo.dailyBudget` 回退后，存量含旧 `ammo` 键的 `fish.config.json` 行为**：确保 `loadFishConfig` 对已移除顶层 `ammo` 块按未知键策略安全处理且不污染 `video.dailyBudget`（由 Task 1 `test/fish-config-schema.test.ts` 验证）。
2. **删除 `fish.config.coding` 热配置块时误伤 `models.coding`**：确保 `resolveSubagentModelChain(resolved, "coding")` 与 `/do` 路由不受任何影响（由 Task 1 `test/coding-config.test.ts` 验证）。
3. **删除 `src/tools/meme/` 整包、`x-yugang-enum-from` 与 research `browser` 分支后，工具注册、内部包计数与 Worker `browser_browse` 接线断裂**：确保 33 包双向校验、内部 23 包断言、`test/subagent-meme-ingest.test.ts`、Worker `browser_browse`（`researchBrowserClientOf`）及 `npm run prompts` 全绿（由 Task 3 对应测试集验证）。
4. **删除 `applyGroupInjectionGuard` / `stripRoundImages` / `resolveCharacter` / `handleFriendPrivateCommand` / `latestRequestTokens` 等旧包装时丢失安全或核心功能回归测试**：确保按精确返回形态与 fixture 迁移后的测试完整覆盖注入防护、图片剥离、角色/风格解析、私聊权限与 token 统计（由 Task 5 完整测试集验证）。
5. **删除文件与白名单条目后 `literal-guard` 棘轮或 `verify:harness` 报路径缺失/陈旧白名单**：确保 `test/no-embedded-prompts.test.ts`、`npm run verify:fast`、`npm run verify:harness` 与全量 `npm test` 零失败（由 Task 1/3/6 逐步及最终全量验收验证）。

## File Structure

| 任务 | 独占修改/删除范围（边界清晰） |
| --- | --- |
| Task 1 | `src/external/ammo-store.ts`（删）、`src/tools/say_words/tool.ts`、`src/tools/say-shared.ts`、`src/fish-config.ts`、`fish.config.example`、`src/tools/config/TOOL.md`、`src/channel/curfew.ts`、`test/helpers/literal-guard.allow.json`（ammo/say-shared 条目）、`test/fish-config-schema.test.ts`、`test/coding-config.test.ts`、`test/chat-draw-config.test.ts` |
| Task 2 | `src/subagents/runner.ts`、`src/subagents/types.ts`、`src/subagents/context-envelope.ts`、`src/prompt/index.ts`、`test/context-envelope.test.ts`（**仅删 snapshot 用例，保留活跃契约**）、`test/subagent-runner.test.ts`、`test/agent-bundle-and-kernels.test.ts`、`test/subagent-budget.test.ts` |
| Task 3 | `src/tools/meme/**`（删）、`src/tools/loader.ts`、`src/tools/subagent-messages.ts`、`src/tools/types.ts`、`src/tools/manifest.ts`、`src/subagents/research/tools.ts`（**保留 `researchBrowserClientOf`**）、`agents/worker/research-tools.json`、`test/helpers/literal-guard.allow.json`（meme 条目）、`test/meme-search.test.ts`、`test/subagent-meme-ingest.test.ts`、`test/subagent-message-views.test.ts`、`test/tools.test.ts`、`test/prompts.test.ts`、`test/subagent-research.test.ts`、`test/static-tool-surface.test.ts`、`scripts/real-model-smoke.ts`（若引用 `tools/meme`） |
| Task 4 | `src/app/rounds.ts`、`src/app/group-router.ts`、`src/app/replay-hooks.ts`、`src/app/state.ts`、`src/app/async-jobs.ts`（仅未用 import，保留 `ASYNC_JOB_BRIEF_MAX` 源定义）、`src/app/runtime.ts`、`src/app/worker-wiring-tools.ts`、`src/app/subagent-result-frame.ts`、`src/memory/render.ts`、`src/memory/model.ts`、`src/memory/vectors.ts`、`src/fish/memory-admin.ts`、`test/debounce.test.ts`、`test/group-member-meta.test.ts`、`test/group-router.test.ts`、`test/style-replay-mock.test.ts`、`test/memory-partial.test.ts`、`test/compact.test.ts`（仅 `renderDynamicMemoryHint` 处） |
| Task 5 | `packages/context/src/types.ts`、`src/commands/{admin,avscan,download,watch,index}.ts`、`src/compact.ts`、`src/channel/model-input.ts`、`src/egress/{ledger,rhetoric}.ts`、`src/external/{video-pool,x-search,news-runtime}.ts`、`src/media/meme-store.ts`、`src/model/config.ts`、`src/qq/{bypass,onebot,round-images,round-input}.ts`、`src/round-image-strip.ts`、`src/sandbox/fs-ops.ts`、`src/screenshot/{index,client}.ts`、`src/adapters/wechat/ilink-crypto.ts`、`src/tools/{index,sandbox-shared,characters}.ts`、`src/tools/meme_import/shared.ts`、`src/tools/draw/{cloud-args,comfy,models,local-llm}.ts`、`src/tools/draw/backends/{anima3.8b-v30e25,anima3.8b,anima3.8b-q35,glossline-3.8b,krea2}/index.ts`、`src/worker/types.ts`、`test/helpers/literal-guard.ts`、`test/support/authoritative-templates.ts` 及对应受影响单测 |
| Task 6 | `.agents/skills/{lore-eval,planner-eval}/`（删）、`.agents/skills/{ops,persona-crafting,evolve-referee,prompt-eval}/SKILL.md`、`README.md`、`AGENTS.md`、`src/prompt/messages.ts`（注释）、`scripts/{copy-qoder-key.py,comfy-ref-cleanup.ps1,comfy-restart-windows.ps1,retag-memes.ts}`（删）、`scripts/comfy-tuner/__pycache__/`（清） |

---

### Task 1: 清理 `ammo` 整簇、`fish-config.coding` 与 `say-shared` 死导出

**Depends on:** `none` *(可与 Task 2、Task 4 并发执行；三者文件完全不重叠)*

**Files:**
- Delete: `src/external/ammo-store.ts`
- Modify: `src/tools/say_words/tool.ts`（移除 `ExternalAmmoDoc`、`ammo-store` 与 `say-shared` ammo import、参数字段 `ammoId` 及 `:331-375` 恒 fail-closed 分支）
- Modify: `src/tools/say-shared.ts`（移除 `:238-255` `styleStrikesIn`/`hasSpokenInRound`/`tryConsumeStyleStrike`、`:360-438` 全部 ammo 分享门/宵禁/前缀/登记函数、`:508` `pickMeme`）
- Modify: `src/fish-config.ts`（移除 `AmmoConfig`/`AMMO_DEFAULTS`/`checkAmmoSlots`/`checkAmmoBlock`/`:1568-1572` `ammo.dailyBudget` 回退；移除 `CodingConfig`/`DEFAULT_CODING_CONFIG`/`CODING_*`/`checkCodingBlock`；移除死函数 `isChatDrawGroupAllowed:1343`，保留 `chatDraw.allowedGroups` 字段）
- Modify: `fish.config.example`（移除 `ammo` 与 `coding` 热配置示例块）
- Modify: `src/tools/config/TOOL.md`（移除 `:40` `ammo` 行与 `:57` `coding` 热配置行；保留 `:17/:18/:21/:24` 的 `models.coding` 角色说明，并将 `:24` 中 `coding` 角色描述改为 `/do` Worker 语义）
- Modify: `src/channel/curfew.ts:12-13`（更新过时 ammo 注释）
- Modify: `test/helpers/literal-guard.allow.json`（删除 `src/external/ammo-store.ts` 全部 6 条及 `src/tools/say-shared.ts` 中被删除代码对应的白名单条目）
- Test: `test/fish-config-schema.test.ts`、`test/coding-config.test.ts`、`test/chat-draw-config.test.ts`、`test/no-embedded-prompts.test.ts`

**Interfaces:**
- Consumes: none
- Produces: `FishConfig` 不再含 `ammo` / `coding` 字段；`src/fish-config.ts` 保留 `chatDraw.allowedGroups` 与 `video.dailyBudget` 独立语义；`src/tools/say-shared.ts` 仅暴露活跃出口辅助函数。

- [ ] **Step 1: 删除 `src/external/ammo-store.ts` 并清理 `say_words` / `say-shared` 死分支**

删除 `src/external/ammo-store.ts`。从 `src/tools/say_words/tool.ts` 移除 `ExternalAmmoDoc`、`applyAmmoClaim`/`ammoVideoUrlOf`、`ammoShareGateOf`/`ammoCurfewAt`/`prefixAmmoLink`、`registerAmmoShare` 导入、接口字段 `ammoId` 及 `if (ammoId.length > 0)` 整段死分支，简化后续 `ammoId.length === 0` 恒真判断（保留普通文本出口、外链白名单与 BV 号追踪）。从 `src/tools/say-shared.ts` 移除 `styleStrikesIn`、`hasSpokenInRound`、`tryConsumeStyleStrike`、`pickMeme` 及 `AmmoShareGate` / `AmmoShareHost` / `wireAmmoShareHost` / `ammoShareGateOf` / `ammoCurfewAt` / `prefixAmmoLink` / `registerAmmoShare` / `takeAmmoShare`。更新 `src/channel/curfew.ts:12-13` 注释。

- [ ] **Step 2: 清理 `src/fish-config.ts` 的 `ammo`、`coding` 热配置块与 `isChatDrawGroupAllowed`**

删除 `AmmoConfig`、`AMMO_DEFAULTS`、`checkAmmoSlots`、`checkAmmoBlock`、`config.ammo` 注册/合并逻辑及 `:1568-1572` 的 `ammo.dailyBudget → video.dailyBudget` 兼容回退；删除 `CodingConfig`、`CODING_*` 常量、`DEFAULT_CODING_CONFIG`、`checkCodingBlock` 与 `config.coding` 注册/合并；删除 `isChatDrawGroupAllowed` 函数（保留 `isChatDrawEnabled` 与 `chatDraw.allowedGroups`）。同步删除 `fish.config.example` 中 `ammo` 与 `coding` 示例块，以及 `src/tools/config/TOOL.md:40`（ammo 行）与 `:57`（coding 热配置行）；同步更新 `:24` 中 `models.coding` 说明为 `/do` Worker 角色语义。

- [ ] **Step 3: 同步测试与 `literal-guard.allow.json`**

清理 `test/helpers/literal-guard.allow.json` 中 `src/external/ammo-store.ts`（6 条）与 `src/tools/say-shared.ts` 中因删代码失效的条目。更新 `test/fish-config-schema.test.ts`（移除 `ammo`/`coding` 字段与回退断言，新增用例验证存量含 `ammo` 键的文件不再回退覆盖 `video.dailyBudget` 且 `video.dailyBudget` 保持默认/显式值）；更新 `test/coding-config.test.ts`（仅移除 `fish.config.coding` 热配置块测试，完整保留 `models.coding` 与 `resolveSubagentModelChain(..., "coding")` 测试）；更新 `test/chat-draw-config.test.ts`（移除 `isChatDrawGroupAllowed` 直测，保留 `chatDraw.allowedGroups` 与 `isChatDrawEnabled` 校验）。

- [ ] **Step 4: 运行针对性验证**

Run: `npm run typecheck && npm run prompts && node --test test/fish-config-schema.test.ts test/coding-config.test.ts test/chat-draw-config.test.ts test/no-embedded-prompts.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/external/ammo-store.ts src/tools/say_words/tool.ts src/tools/say-shared.ts src/fish-config.ts fish.config.example src/tools/config/TOOL.md src/channel/curfew.ts test/helpers/literal-guard.allow.json test/fish-config-schema.test.ts test/coding-config.test.ts test/chat-draw-config.test.ts
git1 commit -m "refactor(config): 移除已停用的 ammo 弹药分享与 coding 热配置死代码"
```

---

### Task 2: 清理 `context-fork` 传递死簇

**Depends on:** `none` *(可与 Task 1、Task 4 并发执行)*

**Files:**
- Modify: `src/subagents/runner.ts`（移除 `runForkSubagent`、`FORK_TOOL_BLOCKED_TEXT` 及仅服务 fork 的常量/辅助函数，保留 `runCleanSubagent` 与通用工具执行器）
- Modify: `src/subagents/types.ts`（移除 `ForkContextSnapshot`、`ForkSubagentOptions` 及顶部过时 fork 注释）
- Modify: `src/subagents/context-envelope.ts`（仅移除 `snapshotDispatchContextEnvelope`，保留 `renderContextEnvelopeBlock`、`quotedTextOfRound` 等活跃导出）
- Modify: `src/prompt/index.ts:194-196`（移除 `loadAgentForkTemplate`）
- Modify: `test/context-envelope.test.ts`（**禁止整删**：仅删除 `snapshotDispatchContextEnvelope` 导入、常量断言与对应测试，**完整保留 `:119-174` 的 `renderContextEnvelopeBlock`、`quotedTextOfRound` 与 `roundQuotedTextOf` 接线测试**）
- Test: `test/context-envelope.test.ts`、`test/subagent-runner.test.ts`、`test/agent-bundle-and-kernels.test.ts`、`test/subagent-budget.test.ts`

**Interfaces:**
- Consumes: none
- Produces: `src/subagents/runner.ts` 仅保留 Clean-Start 子代理运行器；`src/subagents/context-envelope.ts` 及 `test/context-envelope.test.ts` 完整保留 `draw`/`eh` 与 `quotedTextOfRound` 活跃契约。

- [ ] **Step 1: 删除 `context-fork` 生产死代码**

在 `src/subagents/runner.ts` 删除 `runForkSubagent`（`:449` 起）以及仅由其引用的 `FORK_TOOL_BLOCKED_TEXT`、`DEFAULT_FORK_MAX_TURNS`、`DEFAULT_FORK_TIMEOUT_MS` 等 fork 专用常量/导入；在 `src/subagents/types.ts` 删除 `ForkContextSnapshot`、`ForkSubagentOptions` 及对应类型导入；在 `src/subagents/context-envelope.ts` 仅删除 `snapshotDispatchContextEnvelope`；在 `src/prompt/index.ts` 删除 `loadAgentForkTemplate`。

- [ ] **Step 2: 精准清理对应 fork 死测试并保留活跃覆盖**

在 `test/context-envelope.test.ts` 仅移除 `snapshotDispatchContextEnvelope` 相关用例与导入，**保留 `:119-174` 的 `renderContextEnvelopeBlock` / `quotedTextOfRound` / 接线测试**；在 `test/subagent-runner.test.ts` 移除 `runForkSubagent` 测试段（保留 `runCleanSubagent` 测试）；在 `test/agent-bundle-and-kernels.test.ts` 移除 `loadAgentForkTemplate` 导入与用例；检查 `test/subagent-budget.test.ts` 移除 fork 专用断言并保留 clean subagent budget 断言。

- [ ] **Step 3: 运行针对性验证**

Run: `npm run typecheck && node --test test/context-envelope.test.ts test/subagent-runner.test.ts test/agent-bundle-and-kernels.test.ts test/subagent-budget.test.ts test/prompts.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 4: Commit**

```bash
git1 add src/subagents/runner.ts src/subagents/types.ts src/subagents/context-envelope.ts src/prompt/index.ts test/context-envelope.test.ts test/subagent-runner.test.ts test/agent-bundle-and-kernels.test.ts test/subagent-budget.test.ts
git1 commit -m "refactor(subagents): 移除已退役的 context-fork 子代理路径"
```

---

### Task 3: 清理旧 `src/tools/meme/` 整包、`x-yugang-enum-from` 与 `research` 未挂载 `browser` 分支

**Depends on:** `Task 1` *(共用 `test/helpers/literal-guard.allow.json`)*

**Files:**
- Delete: `src/tools/meme/TOOL.md`、`src/tools/meme/schema.json`、`src/tools/meme/messages.json`、`src/tools/meme/tool.ts`、`src/tools/meme/shared.ts`
- Modify: `src/tools/loader.ts`（移除 `createMemeTool` 导入与 `FACTORIES.meme` 项；同步更新 `:24-36`、`:80`、`:130` 过时注释为当前全仓 33 包、内部 23 包、Speaker 7 / 主人 9 / 好友 8 工具面）
- Modify: `src/tools/subagent-messages.ts`（从 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 移除 `"meme"`，由 24 项收敛为 23 项）
- Modify: `src/tools/types.ts` & `src/tools/manifest.ts`（移除仅服务 `meme/schema.json` 的 `ENUM_FROM_KEY`、`EnumFromContextKey` 与 `x-yugang-enum-from` 动态词表重写逻辑；保留 `loadToolManifests` 其余 5 层校验）
- Modify: `src/subagents/research/tools.ts`（移除 `worker-wiring-tools.ts` 永不挂载的 `browser` 工具 case、`acquireBrowserSlot`、`BROWSER_SLOTS` 及无其他读取方的 browser tracker 写入，并将 `RESEARCH_SUBAGENT_TOOL_NAMES` 收敛为 4 个检索内核；**严禁删除 `:151-166` 的 `researchBrowserClientOf`**，其被 `src/app/worker-wiring-runtime.ts:15,128` 的 Worker `browser_browse` 活跃调用；**绝不修改** `src/tools/browser/` 与 `browserMaxPerRound`）
- Modify: `agents/worker/research-tools.json`（删除 `:208-264` 的 `browser` 工具 Schema 项，与 4 个检索内核保持一致）
- Modify: `test/helpers/literal-guard.allow.json`（删除 `src/tools/meme/tool.ts` 条目）
- Modify: `scripts/real-model-smoke.ts`（若引用 `tools/meme` 则同步移除）
- Test: `test/meme-search.test.ts`、`test/subagent-meme-ingest.test.ts`（`:46` 将 `toolMessages("meme", ...)` 迁离已删除的 `src/tools/meme/messages.json`，改用现存消息源或显式 fixture）、`test/subagent-message-views.test.ts`（`:120` 内部包计数 `24 → 23`）、`test/tools.test.ts`、`test/prompts.test.ts`、`test/subagent-research.test.ts`（断言收敛为精确 4 个检索工具）、`test/static-tool-surface.test.ts`、`test/worker-wiring-tools.test.ts`、`test/no-embedded-prompts.test.ts`

**Interfaces:**
- Consumes: Task 1 清理后的 `test/helpers/literal-guard.allow.json`
- Produces: 全仓工具包收敛为 33 包（10 主鱼候选包 + 23 内部包）；`loadToolManifests` 不再含 `x-yugang-enum-from` 特殊分支；`createResearchSubagentTools` 与 `agents/worker/research-tools.json` 严格对齐 4 个检索内核；`researchBrowserClientOf`、`src/tools/browser/` 与 `browserMaxPerRound` 保持原样可用。

- [ ] **Step 1: 删除 `src/tools/meme/` 整包并同步 `loader` / `manifest` / `subagent-messages`**

删除 `src/tools/meme/` 整个目录。在 `src/tools/loader.ts` 删除 `createMemeTool` 与 `meme` 登记，并将顶部注释更新为实际 33 包（内部 23 包）与当前主鱼工具面口径。在 `src/tools/subagent-messages.ts` 删除 `"meme"`。在 `src/tools/types.ts` 与 `src/tools/manifest.ts` 移除 `ENUM_FROM_KEY`、`EnumFromContextKey` 与 `x-yugang-enum-from` 词表重写（如 `loadToolManifests` 的可选 `context` 参数不再被使用，保持签名向后兼容或同步精简调用点并确保 `npm run typecheck` 通过；**保留** `src/prompt/index.ts`、`src/media/meme-suggest.ts`、`src/worker/tools.ts` 与 `src/app/worker-wiring-tools.ts` 中的 `memeTags` 正常消费）。

- [ ] **Step 2: 精简 `src/subagents/research/tools.ts` 与 `agents/worker/research-tools.json` 未挂载的 `browser` 分支**

删除 `agents/worker/research-tools.json:208-264` 的 `browser` Schema。在 `src/subagents/research/tools.ts` 删除 `browser` 工具名、`browser` case、`acquireBrowserSlot`、`BROWSER_SLOTS` 及仅服务该分支的局部状态；**明确保留 `:151-166` 的 `researchBrowserClientOf`**（供 `src/app/worker-wiring-runtime.ts:15,128` 消费）、4 个检索内核（`search` / `bili_search` / `x_search` / `slang_lookup`）、`src/tools/browser/` 全文件与 `browserMaxPerRound`。

- [ ] **Step 3: 同步全部受影响单测、`literal-guard.allow.json` 与烟测脚本**

从 `test/helpers/literal-guard.allow.json` 删除 `src/tools/meme/tool.ts` 条目；在 `test/meme-search.test.ts` 删除 `createMemeTool` 用例段（完整保留 `searchMemesByMood` 检索测试）；更新 `test/subagent-meme-ingest.test.ts:46` 移除对 `toolMessages("meme", ...)` 的文件读取依赖；更新 `test/subagent-message-views.test.ts:120` 内部包数量断言 `24 → 23`；在 `test/tools.test.ts`、`test/static-tool-surface.test.ts`、`test/prompts.test.ts` 同步 33 包计数、移除 `meme` 包及 `x-yugang-enum-from` 专项用例（保留 `say_meme` 与表情词表不进 system prompt 的断言）；在 `test/subagent-research.test.ts` 移除旧 research `browser` 分支用例并将工具列表断言更新为精确 4 个检索工具；检查并更新 `scripts/real-model-smoke.ts` 若有 `tools/meme` 引用。

- [ ] **Step 4: 运行针对性验证**

Run: `npm run typecheck && npm run prompts && node --test test/meme-search.test.ts test/subagent-meme-ingest.test.ts test/subagent-message-views.test.ts test/tools.test.ts test/prompts.test.ts test/subagent-research.test.ts test/static-tool-surface.test.ts test/worker-wiring-tools.test.ts test/browser-tool.test.ts test/browser-config.test.ts test/no-embedded-prompts.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/meme src/tools/loader.ts src/tools/subagent-messages.ts src/tools/types.ts src/tools/manifest.ts src/subagents/research/tools.ts agents/worker/research-tools.json scripts/real-model-smoke.ts test/helpers/literal-guard.allow.json test/meme-search.test.ts test/subagent-meme-ingest.test.ts test/subagent-message-views.test.ts test/tools.test.ts test/prompts.test.ts test/subagent-research.test.ts test/static-tool-surface.test.ts
git1 commit -m "refactor(tools): 移除闲置 meme 工具包与 research 未挂载 browser 分支"
```

---

### Task 4: 清理 `app/rounds` 旧算法、`memory/render` rule-only 聚合与 `app/*` 死导出

**Depends on:** `none` *(可与 Task 1、Task 2 并发执行)*

**Files:**
- Modify: `src/app/rounds.ts`（按函数边界移除 `mergeSkippedRecentItems:269`、`stashSkippedShardItems:321`、`mergeSkippedShardItems:353`、`removePendingIds:432` 及未用 import `renderTemplate`/`resolveInlineImageRef`；四函数间夹有活代码，不可按整段行区间删除）
- Modify: `src/app/group-router.ts`（移除 `isPureImageBeat:164` 及仅被其调用的 `stripMediaPlaceholders` / `MEDIA_PLACEHOLDER_RE` 若无他用）
- Modify: `src/app/replay-hooks.ts:200`（移除 `recordReplaySpeakerEvent`）
- Modify: `src/app/state.ts:128,638`（移除 `hasFish`、`platformConnected`）
- Modify: `src/app/async-jobs.ts:33-35`（仅移除未用 `stripSandboxPrefix` 导入；核实 `:35` 对 `ASYNC_JOB_BRIEF_MAX` 的再导出若全仓无外部引用则移除该再导出，**严禁删除 `src/app/subagent-result-frame.ts:15` 的源定义与 `sanitizeJobBrief` 60 字截断**）
- Modify: `src/app/runtime.ts:19,21`（移除未用 import 块）
- Modify: `src/app/worker-wiring-tools.ts:18`（移除未用 `createAria2Client` 导入）
- Modify: `src/app/subagent-result-frame.ts:17,71,80`（移除 `renderResultFilesHint` 未使用的第 4 参数 `messages` 及其两处调用传参；保留 `:15` `ASYNC_JOB_BRIEF_MAX`）
- Modify: `src/memory/render.ts`（移除 `renderDynamicSelection:279`、`renderDynamicMemoryHint:290`、`renderMemory:300`、`renderMemorySection:334` 及由此失去调用者的私有函数 `renderDynamicBlocks`/`dynamicHeaders`/`trimLinesFromTail`；保留 `renderDynamicSelectionWithKeys`、`monthAnchor`、`renderStableMemorySection` 及 `recall.ts`/`report.ts` 共享底层）
- Modify: `src/memory/model.ts:226`（移除 `MEMORY_GIF_KIND`）
- Modify: `src/memory/vectors.ts:352,381`（移除 `buildTextMapFromCache`、`readOrWarmTextVectors`；保留 `buildMemoryMapFromCache`、`readOrWarmMemoryVectors`、`resetMemoryVectorCacheForTest`）
- Modify: `src/fish/memory-admin.ts:25`（移除死常量 `MEMORY_PENDING_CAP`）
- Test: `test/debounce.test.ts`、`test/group-member-meta.test.ts`、`test/group-router.test.ts`、`test/style-replay-mock.test.ts`、`test/memory-partial.test.ts`、`test/compact.test.ts`（仅 `renderDynamicMemoryHint` 引用处）

**Interfaces:**
- Consumes: none
- Produces: `src/app/*` 与 `src/memory/*` 仅保留薄 Router + 多模态 Speaker + `recallDynamicMemoryHint` 现行路径。

- [ ] **Step 1: 清理 `src/app/*` 死算法、死导出与未用导入**

按函数边界精准删除 `src/app/rounds.ts` 的 4 个旧 skipped/pending 函数与 2 个未用 import；删除 `src/app/group-router.ts` 的 `isPureImageBeat`（若 `stripMediaPlaceholders` / `MEDIA_PLACEHOLDER_RE` 随之无引用一并删除）；删除 `src/app/replay-hooks.ts` 的 `recordReplaySpeakerEvent`、`src/app/state.ts` 的 `hasFish`/`platformConnected`、`src/app/async-jobs.ts` 的未用 `stripSandboxPrefix` 导入（及确认无消费者的 `ASYNC_JOB_BRIEF_MAX` 再导出，保留 `subagent-result-frame.ts:15` 源定义）、`src/app/runtime.ts` 的未用 import、`src/app/worker-wiring-tools.ts` 的 `createAria2Client` 导入、`src/app/subagent-result-frame.ts` 的未使用 `messages` 参数。

- [ ] **Step 2: 清理 `src/memory/*` 与 `src/fish/memory-admin.ts` 死代码**

在 `src/memory/render.ts` 删除 `renderDynamicSelection`、`renderDynamicMemoryHint`、`renderMemory`、`renderMemorySection` 以及仅由它们调用的私有辅助函数（核实 `src/memory/recall.ts` 与 `src/memory/report.ts` 仍正常编译）；删除 `src/memory/model.ts` 的 `MEMORY_GIF_KIND`、`src/memory/vectors.ts` 的 `buildTextMapFromCache` 与 `readOrWarmTextVectors`、`src/fish/memory-admin.ts` 的 `MEMORY_PENDING_CAP`。

- [ ] **Step 3: 清理并迁移对应单测**

更新 `test/debounce.test.ts`（删除 4 个 skipped/pending helper 直测，保留活跃 debounce/batch 集成测试）、`test/group-member-meta.test.ts`（删除 `mergeSkippedRecentItems` 用例）、`test/group-router.test.ts`（删除 `isPureImageBeat` 直测，保留纯图片消息经 Router 分流的用例）、`test/style-replay-mock.test.ts`（移除 `recordReplaySpeakerEvent` 直测）、`test/memory-partial.test.ts` 与 `test/compact.test.ts`（将 `renderDynamicMemoryHint`/`renderMemory` 断言迁至 `renderDynamicSelectionWithKeys`/`recallDynamicMemoryHint` 或移除重复旧接口测试）。

- [ ] **Step 4: 运行针对性验证**

Run: `npm run typecheck && node --test test/debounce.test.ts test/group-member-meta.test.ts test/group-router.test.ts test/style-replay-mock.test.ts test/memory-*.test.ts test/compact.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/app/rounds.ts src/app/group-router.ts src/app/replay-hooks.ts src/app/state.ts src/app/async-jobs.ts src/app/runtime.ts src/app/worker-wiring-tools.ts src/app/subagent-result-frame.ts src/memory/render.ts src/memory/model.ts src/memory/vectors.ts src/fish/memory-admin.ts test/debounce.test.ts test/group-member-meta.test.ts test/group-router.test.ts test/style-replay-mock.test.ts test/memory-partial.test.ts test/compact.test.ts
git1 commit -m "refactor(app,memory): 移除旧轮次分片、纯图短路与规则记忆聚合死代码"
```

---

### Task 5: 清理剩余 T1 零引用导出、B 类死包装（含精确测试迁移）与 TS 非导出死逻辑

**Depends on:** `Task 1, Task 4` *(共用 `test/coding-config.test.ts` 与 `test/compact.test.ts`)*

**Files:**
- Modify: `packages/context/src/types.ts:90,106,115`（移除 `SpeakerInputPacket`、`ParsedSpeakerOutput`、`SituationBriefValidation`）
- Modify: `src/commands/admin.ts:101`（移除 `handleFriendPrivateCommand`）、`src/commands/avscan.ts:129`（移除 `sharedAvscanCooldown`）、`src/commands/index.ts:65`（移除 `AVSCAN_DEFAULT_COOLDOWN_SECONDS`）、`src/commands/download.ts:172`（移除 `isDownloadCommandText`）、`src/commands/watch.ts:101`（移除 `isWatchCommandText`）
- Modify: `src/compact.ts:537,557,569`（导出纯函数 `latestRequestTokensFromView` 供测试直测，移除死包装 `latestRequestTokens:557` 与只写不读局部变量 `spokeInCurrentTurn:569`）
- Modify: `src/channel/model-input.ts`（移除 `MessageBlockParts`）
- Modify: `src/egress/ledger.ts:120`（移除 `recordMemeDryHint` 与 `lastMemeDryHintAt`）、`src/egress/rhetoric.ts:231`（移除 `isParrotingExample`）
- Modify: `src/external/video-pool.ts:107`（移除 `videoUrlOf`）、`src/external/x-search.ts:102`（移除 `parseXLink`）、`src/external/news-runtime.ts:18,20,28,31,145`（移除死函数 `newsStore` 与 4 个未用类型导入）
- Modify: `src/media/meme-store.ts:149,274`（移除 `hasMemeMd5`、`findMemeByMd5`）
- Modify: `src/model/config.ts:74`（移除 `SUBAGENT_MODEL_ROLES`）
- Modify: `src/qq/bypass.ts:16,19`（移除 `POS_RE`、`NEG_RE`）、`src/qq/onebot.ts:16,18`（移除未用导入）、`src/qq/round-images.ts:8,168,416`（移除 `GIF_FRAME_LONG_SIDE`、`isInboundImageRef`、`planPrivateRoundImages`）、`src/qq/round-input.ts:4,667`（移除未用 `detectPromptInjection` 导入与死导出 `applyGroupInjectionGuard`）
- Modify: `src/round-image-strip.ts:158`（移除 `stripRoundImages`）
- Modify: `src/sandbox/fs-ops.ts:50,217`（移除 `resolveMaxImportBytes` 与未使用参数 `relPath`）
- Modify: `src/screenshot/index.ts:94`（移除 `screenshotInFlightGroups`）、`src/screenshot/client.ts:25`（移除 `SCREENSHOT_MAX_FILES`）
- Modify: `src/adapters/wechat/ilink-crypto.ts:71`（移除 `signUploadFileKey`）
- Modify: `src/tools/index.ts:17`（移除 `createTools`）、`src/tools/sandbox-shared.ts:47`（移除 `validateExportPath`）、`src/tools/meme_import/shared.ts:46,97,101`（移除 `memeImportManifestOf`/`memeImportJobRefs`/`memeImportJobHas`）
- Modify: `src/tools/characters.ts:276,406,457,496,517,528,532`（移除死内部函数 `similarity` 与死导出 `findSection`/`sectionInject`/`resolveCharacter`/`styleBook`/`characterKeys`/`styleKeys`；**保留** `loraBook`、`levenshtein`、`resolveCharacterParts`、`sectionsInject`、`resolveStyle`）
- Modify: `src/tools/draw/cloud-args.ts:38`（`CloudDrawArgKey`）、`src/tools/draw/comfy.ts:38`（`runComfy`）、`src/tools/draw/models.ts:175`（`resolveDrawModelByFile`）、`src/tools/draw/local-llm.ts:7,12`（未用导入）、`src/tools/draw/backends/anima3.8b-q35/index.ts:96-97`（仅移除 `Q35_POSITIVE_TEMPLATE`/`Q35_NEGATIVE_BASELINE`，**严禁删除 `:65` 的活跃常量 `UNET_NODE_ID`**）、`src/tools/draw/backends/anima3.8b-v30e25/index.ts:106`（`UNET_NODE_ID`，已核实 0 引用）、`src/tools/draw/backends/anima3.8b/index.ts:116`（`UNET_NODE_ID`，已核实 0 引用）、`src/tools/draw/backends/glossline-3.8b/index.ts:108`（`UNET_NODE_ID`，已核实 0 引用）、`src/tools/draw/backends/krea2/index.ts:51`（`KREA2_RAW_MODEL_FILE`）
- Modify: `src/worker/types.ts:16,53`（移除 `WorkerGuideTopic`、`WorkerRunUsage`）
- Modify: `test/helpers/literal-guard.ts`（**仅移除 `export` 修饰符、保留定义与内部调用**：`ALLOW_FILE`、`sha1Literal`、`isExemptNonModelFile`、`MODEL_BOUNDARY_PREFIXES`）、`test/support/authoritative-templates.ts`（**仅移除 `export` 修饰符、保留定义与内部调用**：`readAuthoritativeSource`）
- Test: 迁移并更新全部受影响单测（见 Step 2 精确明细）

**Interfaces:**
- Consumes: Task 1 与 Task 4 清理后的测试基线
- Produces: 全仓 A 类 33 项、B 类 30 项与有效 TS `noUnused` 死逻辑清零，`latestRequestTokensFromView` 成为清晰的纯函数测试入口，且所有核心安全/功能回归测试完整保留。

- [ ] **Step 1: 删除所有 A 类零引用导出、TS 非导出死逻辑并收窄 test helper 导出**

批量移除上述清单中 0 测试引用的全部符号与未用导入（注意：保留 `anima3.8b-q35/index.ts:65` 的 `UNET_NODE_ID`，仅删 `anima3.8b-v30e25`、`anima3.8b`、`glossline-3.8b` 中确凿 0 引用的 `UNET_NODE_ID`；对 `test/helpers/literal-guard.ts` 与 `test/support/authoritative-templates.ts` **仅去掉 `export` 关键字、保留定义与内部调用**）。

- [ ] **Step 2: 按精确签名与语义迁移回归测试，再移除剩余 B 类死包装导出**

逐组完成迁移与删除：
1. **`handleFriendPrivateCommand`（`src/commands/admin.ts:101`）**：在 `test/commands-worker-and-persona.test.ts` 新增独立好友私聊 fixture（`chatKey: "qq:private:..."` + mock `conv` / `fish` / `harness.commit`）并 `await runFriendPrivateCommand(...)`，同时经 `src/commands/index.ts:476-494` 路由验证好友放行与非好友拦截，再删除旧同步包装。
2. **`isDownloadCommandText` / `isWatchCommandText`**：`test/download-command.test.ts:127` 改为 `parseDownloadCommand(...) !== null`（保留 quoted user / mentions / mentionsBot 用例）；`test/watch-command.test.ts:150-153` 改为现行 `parseWatchCommand(...) !== null`（或实际导出的现行解析入口）。
3. **`latestRequestTokens`（`src/compact.ts:557`）**：先导出 `src/compact.ts:537` 的活跃纯函数 `latestRequestTokensFromView`，将 `test/compact.test.ts:189-291` 改为构造 `ContextView` 直接测试 `latestRequestTokensFromView`，再删除死包装 `latestRequestTokens`。
4. **`parseXLink`（`src/external/x-search.ts:102`）**：因 `parseXStatusUrl` 仅解析 `/status/<id>`、与通用链接规范化语义不等价，删除死函数 `parseXLink` 及 `test/x-search.test.ts:206-225` 针对旧通用解析的专项测试，完整保留所有 `parseXStatusUrl` 安全与状态链接测试。
5. **`applyGroupInjectionGuard`（`src/qq/round-input.ts:667`）**：将 `test/prompt-guard.test.ts:217-1114` 与 `test/quoted-images.test.ts:285-309` 迁移至 `finalizeRoundText`，固定 `nonce`、`roundNow` 与非必需 hints，按完整输出（含 `round_action_directive`）更新尾部断言，保留全部注入防护安全用例。
6. **`stripRoundImages`（`src/round-image-strip.ts:158`）**：将 `test/round-image-strip.test.ts:129-475,673` 与 `test/model-fallback-rounds.test.ts:426` 迁至 `stripRoundImagesWithStatus`，解包 `{ status, stripped }` 并补充 `ok` / `noop` / `unanswered` 状态断言。
7. **`resolveCharacter` / `sectionInject` / `styleBook`（`src/tools/characters.ts`）**：将 `test/characters.test.ts` 与 `test/tags.test.ts:282-289` 迁至 `resolveCharacterParts`（收窄 discriminated union `res.ok === true` 后取 `res.resolved`）/ `sectionsInject` / `resolveStyle`。
8. **其余旧符号直测**：清理 `SUBAGENT_MODEL_ROLES`（`test/coding-config.test.ts`、`test/subagent-model-roles.test.ts`）、`POS_RE`/`NEG_RE`（`test/bypass.test.ts`）、`isInboundImageRef`（`test/round-images.test.ts`、`test/group-model-routing.test.ts`）、`planPrivateRoundImages`（`test/platform-isolation-fixes.test.ts`）、`SCREENSHOT_MAX_FILES`（`test/screenshot-host.test.ts`）、`findMemeByMd5`（`test/meme-import.test.ts`）、`signUploadFileKey`（`test/wechat-ilink-client.test.ts`）、`runComfy`（`test/draw-backends.test.ts`）、`resolveDrawModelByFile`（`test/draw-models.test.ts`、`test/draw-backend-wan.test.ts`、`test/draw-backends-q35.test.ts`）、`Q35_POSITIVE_TEMPLATE`/`Q35_NEGATIVE_BASELINE`（`test/draw-backends-q35.test.ts`、`test/draw-tool.test.ts`、`test/local-draw-llm.test.ts`）、`KREA2_RAW_MODEL_FILE`（`test/draw-workflow-json.test.ts`、`test/draw-backend-krea2.test.ts`），完整保留 workflow golden 与业务行为覆盖。

- [ ] **Step 3: 运行类型检查与全量单测**

Run: `npm run typecheck && npm run verify:fast && npm test`
Expected: `typecheck` 0 错误、`verify:fast` 与全量 `npm test` 全部 PASS（覆盖所有被迁移与未列出的测试文件）。

- [ ] **Step 4: Commit（显式列明文件，严禁宽泛 `git add -A src/ test/`）**

```bash
git1 status --short
# 核对变更仅限本 Task 清单内文件后，按明确路径暂存并提交：
git1 add packages/context/src/types.ts src/commands/admin.ts src/commands/avscan.ts src/commands/index.ts src/commands/download.ts src/commands/watch.ts src/compact.ts src/channel/model-input.ts src/egress/ledger.ts src/egress/rhetoric.ts src/external/video-pool.ts src/external/x-search.ts src/external/news-runtime.ts src/media/meme-store.ts src/model/config.ts src/qq/bypass.ts src/qq/onebot.ts src/qq/round-images.ts src/qq/round-input.ts src/round-image-strip.ts src/sandbox/fs-ops.ts src/screenshot/index.ts src/screenshot/client.ts src/adapters/wechat/ilink-crypto.ts src/tools/index.ts src/tools/sandbox-shared.ts src/tools/meme_import/shared.ts src/tools/characters.ts src/tools/draw/cloud-args.ts src/tools/draw/comfy.ts src/tools/draw/models.ts src/tools/draw/local-llm.ts src/tools/draw/backends/anima3.8b-q35/index.ts src/tools/draw/backends/anima3.8b-v30e25/index.ts src/tools/draw/backends/anima3.8b/index.ts src/tools/draw/backends/glossline-3.8b/index.ts src/tools/draw/backends/krea2/index.ts src/worker/types.ts test/helpers/literal-guard.ts test/support/authoritative-templates.ts test/commands-worker-and-persona.test.ts test/download-command.test.ts test/watch-command.test.ts test/compact.test.ts test/x-search.test.ts test/prompt-guard.test.ts test/quoted-images.test.ts test/round-image-strip.test.ts test/model-fallback-rounds.test.ts test/characters.test.ts test/tags.test.ts test/coding-config.test.ts test/subagent-model-roles.test.ts test/bypass.test.ts test/round-images.test.ts test/group-model-routing.test.ts test/platform-isolation-fixes.test.ts test/screenshot-host.test.ts test/meme-import.test.ts test/wechat-ilink-client.test.ts test/draw-backends.test.ts test/draw-models.test.ts test/draw-backend-wan.test.ts test/draw-backends-q35.test.ts test/draw-tool.test.ts test/local-draw-llm.test.ts test/draw-workflow-json.test.ts test/draw-backend-krea2.test.ts
git1 commit -m "refactor(core): 清理重构残留零引用导出、死包装与无用局部逻辑"
```

---

### Task 6: 清理已退役 Skills、过时文档与一次性废脚本，跑全量门禁收口

**Depends on:** `Task 1, Task 2, Task 3, Task 4, Task 5`

**Files:**
- Delete: `.agents/skills/lore-eval/`（整目录）、`.agents/skills/planner-eval/`（整目录）
- Delete: `scripts/copy-qoder-key.py`、`scripts/comfy-ref-cleanup.ps1`、`scripts/comfy-restart-windows.ps1`、`scripts/retag-memes.ts`
- Clean (untracked in main workspace): `scripts/comfy-tuner/__pycache__/`（绝不修改 `scripts/comfy-tuner/` 下任何源码或 JSON）
- Modify: `.agents/skills/ops/SKILL.md:77,116`（`:77` 移除 `ammo（兼容保留）`；`:116` 移除已退役 `yugang-lore-eval` 引用）
- Modify: `.agents/skills/persona-crafting/SKILL.md:21,106`（更新为单文件报告式人格档案流程，移除 `lore.md` 多文件指导）
- Modify: `.agents/skills/evolve-referee/SKILL.md:16`（移除不存在的 `.claude/**`）
- Modify: `.agents/skills/prompt-eval/SKILL.md:95`（更新单测路径为 `test/prompt-inspect.test.ts` / `test/prompts.test.ts`）
- Modify: `README.md`（删除 `:26`/`:64-65`/`:95-103`/`:139`/`:219-220`/`:250`/`:302`/`:352`/`:360` 过时 `/coding` / `dispatch_coding` / `src/coding/` / `agents/coding/` / `engage-planner` / `fish.config.coding` / `ammo` 兼容回退描述，重写 `:24-31` 工具面口径与 `agents/` 清单对齐薄 Router + 多模态 Speaker + `/do` Worker 现状）
- Modify: `AGENTS.md`（移除 `:37` 过时的「纯发图拍短路直放」，更新 `:35` 工具包总数 `24 包 → 23 包`、`34 包 → 33 包` 并移除已删除的 `meme` `x-yugang-enum-from` 动态改写说明；保持严格 ≤12 KB）
- Modify: `src/prompt/messages.ts:29`（注释「6 个领域文件」→「5 个领域文件」）

**Interfaces:**
- Consumes: Task 1–5 全部落地后的最终代码面
- Produces: 文档、Skills、脚本与代码 100% 一致，全仓门禁全绿。

- [ ] **Step 1: 删除已退役 Skills、一次性废脚本与 `__pycache__`**

删除 `.agents/skills/lore-eval/`、`.agents/skills/planner-eval/`、`scripts/copy-qoder-key.py`、`scripts/comfy-ref-cleanup.ps1`、`scripts/comfy-restart-windows.ps1`、`scripts/retag-memes.ts`（以及清理主工作区未跟踪的 `scripts/comfy-tuner/__pycache__/`）。

- [ ] **Step 2: 同步活跃 Skills、`README.md`、`AGENTS.md` 与注释**

按上方精确行号更新 4 份活跃 `SKILL.md`、`README.md`、`AGENTS.md`（核对字节数 ≤12 KB）与 `src/prompt/messages.ts:29`。

- [ ] **Step 3: 运行全量验证与门禁套件**

Run: `npm run typecheck && npm run prompts && npm run verify:fast && npm run verify:harness && npm test`
Expected: 全部 PASS，0 错误，`npm test` 全部测试通过；`wc -c AGENTS.md` ≤ 12288。

- [ ] **Step 4: Commit**

```bash
git1 add .agents/skills README.md AGENTS.md src/prompt/messages.ts scripts/copy-qoder-key.py scripts/comfy-ref-cleanup.ps1 scripts/comfy-restart-windows.ps1 scripts/retag-memes.ts
git1 commit -m "chore(docs,skills): 清理已退役技能、过时文档与一次性废弃脚本"
```

---

## Stage ① 独立审查记录

- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro`，只读，任务 `1a4241da-135a-4737-a13c-c0c385f6b623`）
- **原判结论:** `Changes requested`（初稿存在 10 Critical / 4 Suggestion / 3 Minor）
- **全部已合入修正（零遗留）:**
  - Critical ×10：改为局部清理 `test/context-envelope.test.ts` 保留 `:119-174` 活跃覆盖；Task 3 纳入 `test/subagent-meme-ingest.test.ts:46`、`agents/worker/research-tools.json:208-264`、`test/subagent-message-views.test.ts:120`（`24→23`）与 `AGENTS.md` 同步 `24→23`；Task 5 明确保留 Q35 `UNET_NODE_ID`、仅移除 `literal-guard.ts` / `authoritative-templates.ts` 的 `export` 修饰符；更正 `download` 迁移目标为 `parseDownloadCommand(...) !== null`、明确导出 `latestRequestTokensFromView`、`parseXLink` 改为删除旧通用单测并保留 `parseXStatusUrl`、补齐 `runFriendPrivateCommand` 异步私聊 fixture 与路由权限校验要求。
  - Suggestion ×4：补齐 `stripRoundImagesWithStatus` / `resolveCharacterParts` / `finalizeRoundText` 的精确返回形态与断言迁移规则；Task 3 明确保留跨模块活跃 helper `researchBrowserClientOf`；补齐 `src/tools/config/TOOL.md:57`、`.agents/skills/ops/SKILL.md:77`、`README.md:139,360`；明确在干净隔离 `git worktree` 中实施并禁止宽泛 `git add -A src/ test/` 以保护主工作区脏改动（含 `src/tools/characters.ts` / `src/tools/tags/*` 等）。
  - Minor ×3：修正 `ASYNC_JOB_BRIEF_MAX` 保留源定义；修正 `glossline-3.8b/index.ts` 路径（并核实 `anima3.8b/index.ts:116` 同为 0 引用）；Task 5 验证命令升级为 `npm run typecheck && npm run verify:fast && npm test`。
