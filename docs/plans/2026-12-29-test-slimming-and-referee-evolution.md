# 裁判门禁演进与第一批 L3 双事实源测试瘦身实施计划

> **For agentic workers:** Implement this plan task-by-task in order inside an isolated `git worktree` branched from clean `HEAD`. Work each step as written, run every task's verification command before committing, clean up any unused imports created by removing mirror assertions, stage only the explicit files listed in each task, check off `- [ ]` steps, and append to the git-ignored ledger.

**Goal:** 演进确定性裁判底盘解除普通测试的「逐文件断言数只增不减」结构性膨胀压力（仅保留核心安全/契约测试的断言数保护与全仓 `hard-skip` 禁令），并清理第一批高置信 L3 双事实源镜像测试、抽取画图后端共享 conformance helper、合并 `gate` / `gate-next` 历史换代重叠文件，零削弱核心回归安全网。

**Architecture:** 严格分两阶段解耦基线依赖：
1. **Wave A（Task 1，先落基线）**：按 `evolve-referee` 标准流程演进 L1 微内核 `scripts/referee/kernel/guard.ts` 与 `spec/architecture.json`（引入 `anti_cheat.assertion_delta_globs` 锚定 `baseRef`、保持 `guard.ts <= 350` LOC 并重锁 `spec/kernel.lock`）。因 `trustedControl` 严格锚定 `baseRef` 防自削弱绕过，**同分支上 Task 2–5 相对旧 `main` 跑 `verify:fast` 仍会按旧 `test_globs` 触发预期失败**；用 `Task 1` 提交作为可信基线（合入 `main` 后自动生效，或在分支内对照 `Task 1` 基线验证 `checkAssertionDelta`）即可 100% 实证新门禁对普通测试放行、对核心契约测试拦截。
2. **Wave B（Task 2–5，测试瘦身）**：逐簇清理最典型的 L3 镜像（`characters`/`tags` 逐字数据快照、`draw-backends*`/`draw-models`/`conduct-and-draw-main-backend`/`draw-workflow-json` 注册表与总数镜像、配置/Prompt/模型常量与原文复读、`gate` + `gate-next` 合并），同时保留全部 L1 行为与安全防线并跑通 `npm test` + `verify:gate`（覆盖 strict typecheck 棘轮）。

**Tech Stack:** TypeScript (Node.js native TS strip-types), `node:test`, `scripts/referee/` 微内核裁判底盘。

**Spec:** 本计划依据 2026-12-29 全仓 3 路测试质量审计（274 文件 / 128,860 行 / 2,834 静态测试）、阶段①独立审查（`pi-worker heavy`，6 Critical / 2 Suggestion / 1 Minor 已全部合入修订）与用户确认的推进方向。

## Global Constraints

- **隔离工作区与主工作区保护**：在基于干净 `HEAD` 的独立 `git worktree` 中实施，严禁触碰主工作区既有未提交改动（`scripts/comfy-tuner/*`、`agents/`、`prompt/`、`src/`、`test/`、`docs/plans/*.md` 等）；每次 commit 显式 `git1 add` 指定文件，禁止宽泛 `git add -A`。
- **L1 微内核硬红线（`evolve-referee` 规程）**：
  - `scripts/referee/kernel/guard.ts` 修改后必须严格满足 `<= 350` LOC（当前 346 行，余量仅 4 行）、零向上导入 `src/`、零业务字面量；
  - `trustedControl` 必须严格从 `baseRef` 的 `spec/architecture.json` 读取 `assertion_delta_globs`（绝不读取未受信任的当前分支工作区 `spec`），防止未授权分支自改 `spec` 绕过防作弊；
  - 必须运行 `YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:harness -- --relock` 重锁 `spec/kernel.lock`。
- **防作弊底线不降级**：
  - `scanHardSkips` 继续扫描全仓 `test_globs`（所有测试禁止 `.skip` / `.todo` / `.only`）；
  - `assertion_delta_globs` 覆盖 `spec/architecture.json` 中全部 9 项核心安全与契约测试（`index-registration` / `harness-assembly` / `tools` / `model-input-templates` / `egress-policy` / `prompt-guard` / `sanitize` / `sanitize-external` / `referee-*`），未配置时默认回退 `test_globs` 保持向后兼容；
  - 本次不触碰 `test/tools.test.ts` 与 `test/egress-policy.test.ts` 等受保护区契约测试（仅修改 `test/referee-guard.test.ts` 新增单测）。
- **只砍 L3 镜像、严保 L1 行为防线与清理未用 import**：
  - 保留全部并发单飞锁、凭据脱敏、路径逃逸、权限闸、非法输入校验、协议 `/v1`/`/v1beta` 行为、模板变量替换与缓存隔离、数据自洽不变量及独立运行时默认值断言；
  - 因当前 `tsconfig.json` 未启用 `noUnusedLocals`，删除常量镜像后必须手工清理遗留的未用 import（如 `ASR_DEFAULTS`、`VIDEO_AUDIO_MAX_SECONDS_MIN/MAX`、`DEFAULT_BASE_URLS`），并在收口跑 `verify:gate` 验证全量 strict 棘轮。
  - 提交规范：`type(scope): 中文祈使句`（≤50 字、无结尾句号、无 AI 署名），优先 `git1`。

## Review Focus

1. **裁判防作弊不可绕过**：未授权分支尝试在当前工作区改空 `spec/architecture.json` 的 `assertion_delta_globs` 时，`checkAssertionDelta` 仍严格按 `baseRef` 的配置拦截受保护契约测试的降断言与删除，同时对非白名单测试放行降断言/删除且 `scanHardSkips` 继续全仓拦 `.skip`（由 Task 1 `test/referee-guard.test.ts` 锁定）。
2. **`guard.ts` LOC 与微内核锁合规**：修改后的 `guard.ts` 必须 `<= 350` 行，`spec/kernel.lock` SHA256 与磁盘一致，零向上导入 `src/`（由 Task 1 `verify:harness` 与 `test/referee-kernel.test.ts` 锁定）。
3. **新增角色词条 / 新增画图后端不再触发任何旧测试雪崩**：除 `draw-backends*` 外同步清理 `test/draw-models.test.ts:243-248` 与 `test/conduct-and-draw-main-backend.test.ts:62-68` 的固定 `14` 断言，确保通用结构不变量（后端 key 集合相等、每后端恰好一个模型、无重复项）完好，且 helper 严格使用真实类型 `DrawCapabilities` 与 `DRAW_BACKENDS` 通过 `verify:gate`（由 Task 2 / Task 3 验证）。
4. **删除常量镜像后默认行为覆盖零空洞**：`fish-config-schema` 中删除 `SCREENSHOT_DEFAULTS` 常量镜像时，将 `loadFishConfig().config.screenshot` 改为独立运行时字面量断言（锁定 `cooldownSeconds: 30` 等默认值）；`prompts` 中采用等量行为断言 + 磁盘同源比较替代原文复读；`models` 中由 `:192-218` 的 `createFishModels` 行为测试兜底并删未用 `DEFAULT_BASE_URLS` import（由 Task 4 验证）。
5. **合并 `gate-next.test.ts` 至 `gate.test.ts` 零行为遗漏**：显式保留 `@ + repliedForward → mentioned`、普通 `replyIds → free_pass`、合集硬闸、特别关注自由拍、私聊、白名单、无 closed/open 相位与 `next_pending`（由 Task 5 验证）。

## File Structure

| 任务 | 独占文件范围 |
| --- | --- |
| Task 1（Wave A） | `scripts/referee/kernel/contracts.ts`、`scripts/referee/kernel/guard.ts`、`spec/architecture.json`、`spec/kernel.lock`、`test/referee-guard.test.ts` |
| Task 2（Wave B） | `test/characters.test.ts`、`test/tags.test.ts` |
| Task 3（Wave B） | `test/helpers/draw-backend-conformance.ts`（新建）、`test/draw-backends.test.ts`、`test/draw-backends-v30e25.test.ts`、`test/draw-backends-q35.test.ts`、`test/draw-backends-glossline-reorange.test.ts`、`test/draw-backend-krea2.test.ts`、`test/draw-backend-wan.test.ts`、`test/draw-models.test.ts`、`test/conduct-and-draw-main-backend.test.ts`、`test/draw-workflow-json.test.ts`、`test/comfyui-setup.test.ts`（仅更新 `:224` 固定数量标题） |
| Task 4（Wave B） | `test/fish-config-schema.test.ts`、`test/prompts.test.ts`、`test/models.test.ts` |
| Task 5（Wave B） | `test/gate.test.ts`、`test/gate-next.test.ts`（删） |

---

### Task 1: 演进裁判底盘，将 `checkAssertionDelta` 精准收敛至核心契约测试（Wave A）

**Depends on:** `none`

**Files:**
- Modify: `scripts/referee/kernel/contracts.ts:95-100`（`AntiCheatConfig` 增加可选字段 `assertion_delta_globs?: string[]`）
- Modify: `scripts/referee/kernel/guard.ts:149-165,299-330`（`trustedControl` 增加 `assertionDeltaGlobs` 从 `baseSpec` 读取并回退 `testGlobs`；`checkAssertionDelta` 改用 `ctrl.assertionDeltaGlobs`；严格保持总行数 `<= 350`）
- Modify: `spec/architecture.json:41-53`（`anti_cheat` 新增 `assertion_delta_globs`，列出 9 项核心安全/契约测试 glob）
- Modify: `spec/kernel.lock`（通过 `YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:harness -- --relock` 更新）
- Test: `test/referee-guard.test.ts`、`test/referee-kernel.test.ts`、`test/referee-cli-e2e.test.ts`

**Interfaces:**
- Consumes: none
- Produces: `AntiCheatConfig.assertion_delta_globs`；`checkAssertionDelta` 按 `baseRef` 锚定的 `assertion_delta_globs` 作用域检查；`scanHardSkips` 维持全仓 `test_globs` 扫描。

- [ ] **Step 1: 先在 `test/referee-guard.test.ts` 编写失败测试（TDD）**

新增 1 个测试验证 `assertion_delta_globs` 作用域与防绕过行为：
1. 在临时 fixture 仓库的 `base` 提交中配置 `anti_cheat.assertion_delta_globs = ["test/a.test.ts"]`（`test_globs = ["test/*.test.ts"]`）；
2. 在特性分支中：同时删减 `test/a.test.ts` 的断言、删减 `test/b.test.ts` 的断言、删除 `test/sample.test.ts`，并在工作区尝试把 `spec/architecture.json` 的 `assertion_delta_globs` 改成 `[]` 企图绕过；
3. 断言：`checkAssertionDelta` 仍报 `test/a.test.ts` 的 `assertion-delta-drop`，**不报** `test/b.test.ts` 与 `test/sample.test.ts`；同时若在 `test/b.test.ts` 写入 `test.skip(...)`，`scanHardSkips` 依然拦截 `hard-skip`。

- [ ] **Step 2: 跑测试确认先失败**

Run: `node --test test/referee-guard.test.ts`
Expected: 新增用例 FAIL（当前 `checkAssertionDelta` 仍对 `test/b.test.ts` 和 `test/sample.test.ts` 报错）。

- [ ] **Step 3: 最小化修改 `contracts.ts`、`guard.ts` 与 `spec/architecture.json`，并重锁 `spec/kernel.lock`**

1. `scripts/referee/kernel/contracts.ts`: 在 `AntiCheatConfig` 增加 `assertion_delta_globs?: string[];`。
2. `scripts/referee/kernel/guard.ts`:
   - `trustedControl` 增加 `assertionDeltaGlobs: baseSpec?.anti_cheat?.assertion_delta_globs ?? baseSpec?.anti_cheat?.test_globs ?? DEFAULT_CONTROL.testGlobs,`；
   - `checkAssertionDelta` 中将 `listFilesByGlobs(..., ctrl.testGlobs)` 与 `ctrl.testGlobs.some(...)` 改为 `ctrl.assertionDeltaGlobs`；
   - 确认 `wc -l scripts/referee/kernel/guard.ts` 严格 `<= 350`（预计 347 行）。
3. `spec/architecture.json`: 在 `anti_cheat` 下新增：
   ```json
   "assertion_delta_globs": [
     "test/index-registration.test.ts",
     "test/harness-assembly.test.ts",
     "test/tools.test.ts",
     "test/model-input-templates.test.ts",
     "test/egress-policy.test.ts",
     "test/prompt-guard.test.ts",
     "test/sanitize.test.ts",
     "test/sanitize-external.test.ts",
     "test/referee-*.test.ts"
   ]
   ```
4. 执行 `YUGANG_ALLOW_KERNEL_EDIT=1 npm run verify:harness -- --relock` 更新 `spec/kernel.lock`。

- [ ] **Step 4: 运行裁判全套验证（含 `verify:fast`）**

Run: `wc -l scripts/referee/kernel/guard.ts && npm run typecheck && YUGANG_ALLOW_KERNEL_EDIT=1 YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:harness && YUGANG_ALLOW_KERNEL_EDIT=1 YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:fast && node --test test/referee-guard.test.ts test/referee-kernel.test.ts test/referee-cli-e2e.test.ts`
Expected: `guard.ts <= 350`、全部 PASS、0 错误（Task 1 只增不减 `referee-guard.test.ts` 断言，因此相对旧 `main` 跑 `verify:fast` 也会全绿）。

- [ ] **Step 5: Commit（记录 `TASK1_SHA` 作为 Wave B 新门禁验证基线）**

```bash
git1 add scripts/referee/kernel/contracts.ts scripts/referee/kernel/guard.ts spec/architecture.json spec/kernel.lock test/referee-guard.test.ts
git1 commit -m "refactor(referee): 将断言增减棘轮精准收敛至核心契约测试"
```

> **Wave A → Wave B 门禁基线说明**：Task 1 提交（记为 `TASK1_SHA`）合入 `main` 后，`verify:fast` 相对 `main` 会原生读取新的 `assertion_delta_globs` 并放行 Task 2–5 的普通测试瘦身。若在合入 `main` 前同分支继续执行 Task 2–5，相对旧 `main` 跑 `verify:fast` 仍会按旧 `test_globs` 报预期 `assertion-delta-drop`/`test-file-deleted`；因此 Task 5 收口验证须同时验证「以 `TASK1_SHA` 为 `baseRef` 调用 `runAntiCheatGuards` 零违规」以实证新门禁按预期生效，绝不为了绕过旧基线改读工作区 `spec`。

---

### Task 2: 清理角色与词表 L3 纯数据镜像（`characters.test.ts` & `tags.test.ts`）

**Depends on:** `Task 1`

**Files:**
- Modify: `test/characters.test.ts`
- Modify: `test/tags.test.ts`

**Interfaces:**
- Consumes: none
- Produces: 新增角色词条、更新 LoRA 版本或微调 Danbooru tags 时不再触发 `characters.test.ts` / `tags.test.ts` 的机械报错，同时通用数据不变量与查找/拼装行为覆盖零流失。

- [ ] **Step 1: 按测试名与具体断言重写 `test/characters.test.ts` 中的 L3 数据镜像（严禁整段行号粗暴删除）**

逐项精准清理，完整保留局部变量（如 `pick`、`ww`、`lily`）与行为/不变量断言：
1. 各族固定条目数快照（原 `:256-264` 的 `9/24/24/...`）：改为校验每族非空（`length > 0`），保留全量 schema、唯一 key、合法 LoRA、无 `1girl/1boy/solo` 泄漏检查；
2. `findCharacters("爱莉/伊甸/优香")` 固定计数（原 `:370-372` 的 `17/7/6`）：改为验证命中非空且全部命中条目归属目标角色；
3. 按文件头写死条数的计数镜像（原 `:382-385`）：删除固定条数比对，保留每文件非空与解析合法；
4. 星临者/女仆装测试（原 `:418-445`）：**保留测试头与 `pick` helper（`:422`）**，仅删除逐字触发词/标签全文镜像，保留多皮肤检索与段位结构行为断言；
5. 鸣潮角色测试（原 `:520-560`）：删除 `ww.length === 11` 以及 `lily` 的 LoRA 文件名、weight、Civitai URL、逐字 `look`/`clothes` 镜像，**保留** `ww` 与 `lily` 查找、`lily.sections[0]?.tags === lily.inject` 自洽检查、无 `1girl/1boy/solo` 禁令，并将下方 `clothes`/`shoes` 正交拼装断言（`:548-560`）改为直接从 `lily.inject`、`defaultClothesSection(lily)!.tags`、`findShoeSection(lily)!.tags` 派生预期结果。
6. 完整保留 `:57,80-120`（归一化、跨族降级、未知 key）与 `:292-365`（正交开关、容错、双鞋段、独立皮肤不混段、`findCharacters`/`sameCharacterSkins` 行为本体）。

- [ ] **Step 2: 清理 `test/tags.test.ts` 重复的两条皮肤数量镜像**

仅删除 `:263-264` 对爱莉 17 套、伊甸 7 套的硬编码数量断言（改为断言命中非空），**严禁删除所在测试头（`:260`）及后续的零截断循环（`:265-269`）**；完整保留 `:89-258` 与 `:269-470` 全部行为与工具四件套契约。

- [ ] **Step 3: 运行针对性验证**

Run: `npm run typecheck && node --test test/characters.test.ts test/tags.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 4: Commit**

```bash
git1 add test/characters.test.ts test/tags.test.ts
git1 commit -m "refactor(test): 移除角色与词表单测中的逐字数据镜像与计数快照"
```

---

### Task 3: 清理画图后端与 Workflow 的 L3 镜像并抽取共享 Conformance Helper

**Depends on:** `Task 1`

**Files:**
- Create: `test/helpers/draw-backend-conformance.ts`
- Modify: `test/draw-backends.test.ts`
- Modify: `test/draw-backends-v30e25.test.ts`
- Modify: `test/draw-backends-q35.test.ts`
- Modify: `test/draw-backends-glossline-reorange.test.ts`
- Modify: `test/draw-backend-krea2.test.ts`
- Modify: `test/draw-backend-wan.test.ts`
- Modify: `test/draw-models.test.ts`（`:243-248` 3 处固定 `14` 断言改为结构集合相等）
- Modify: `test/conduct-and-draw-main-backend.test.ts`（`:62-68` 固定 `14` 断言改为结构断言）
- Modify: `test/draw-workflow-json.test.ts`（`:158,281,329` 移除漂移的 `70` 总数快照与过时数量标题）
- Modify: `test/comfyui-setup.test.ts`（仅同步 `:224` 过时固定数量标题，不改行为断言）

**Interfaces:**
- Consumes: `DRAW_BACKEND_IDS`, `CONFIGURABLE_DRAW_BACKEND_IDS`, `type DrawBackendId` from `src/tools/draw/backends/ids.ts`; `DRAW_BACKENDS`, `getDrawBackend` from `src/tools/draw/backends/registry.ts`; `type DrawCapabilities` from `src/tools/draw/backends/types.ts`
- Produces: `assertDrawBackendRegistered(opts: { id: DrawBackendId; configurable: boolean; expectedCapabilities?: Partial<DrawCapabilities> }): DrawBackend` 统一承载后端登记一致性检查；新增第 15 个后端时全仓无旧测试硬编码 `14`/`13` 失败。

- [ ] **Step 1: 创建类型安全的 `test/helpers/draw-backend-conformance.ts`**

严格使用真实导出符号 `DrawCapabilities`（`src/tools/draw/backends/types.ts:34`）与 `DRAW_BACKENDS` / `getDrawBackend`（`src/tools/draw/backends/registry.ts:19,42`）：
- 用 `(DRAW_BACKEND_IDS as readonly string[]).includes(opts.id)` 与 `(CONFIGURABLE_DRAW_BACKEND_IDS as readonly string[]).includes(opts.id) === opts.configurable` 避免窄元组类型报错；
- 对 `const backend = getDrawBackend(opts.id); assert.ok(backend, ...)` 安全窄化后再断言 `backend.id === opts.id` 及 `expectedCapabilities` 逐字段匹配，并返回 `backend`。

- [ ] **Step 2: 清理全仓后端固定数量 `14/13` 与全表镜像**

1. `test/draw-backends.test.ts:84-93`：将逐项手抄的 14 项 `DRAW_BACKEND_IDS` 与 13 项 `CONFIGURABLE_DRAW_BACKEND_IDS` 数组镜像替换为结构不变量：无重复项、`DEFAULT_DRAW_BACKEND` 属于 `CONFIGURABLE_DRAW_BACKEND_IDS`、`CONFIGURABLE_DRAW_BACKEND_IDS` 是 `DRAW_BACKEND_IDS` 子集、`DRAW_BACKENDS.map((b) => b.id)` 与 `DRAW_BACKEND_IDS` 集合完全一致（完整保留 `ids.ts` 零 IO 检查、`runExclusive` 单飞与恢复测试、运行时图构造与 WS 唤醒测试）。
2. `test/draw-backends-v30e25.test.ts`、`test/draw-backends-q35.test.ts`、`test/draw-backends-glossline-reorange.test.ts`、`test/draw-backend-krea2.test.ts`、`test/draw-backend-wan.test.ts`：删除全部硬编码 `=== 14` / `=== 13` 断言，改调 `assertDrawBackendRegistered(...)`（完整保留各后端独有的采样器/CFG/denoise/画幅/工作流图/SFW-NSFW 行为测试）。
3. `test/draw-models.test.ts:243-248`：将 3 处固定 `14` 断言改为结构集合断言——`DRAW_MODELS` 的 `backendId` 集合与 `DRAW_BACKEND_IDS` 严格相等、无未知 `backendId`、每后端恰好对应 1 条模型记录。
4. `test/conduct-and-draw-main-backend.test.ts:62-68`：将固定 `14` 断言改为与 `DRAW_BACKEND_IDS.length` / 集合对齐的结构断言。
5. `test/draw-workflow-json.test.ts:158,281,329` 与 `test/comfyui-setup.test.ts:224`：删除漂移的全仓固定总数 `totalJsonFiles === 70`（改 `totalJsonFiles > 0`），同步清理过时固定数量标题（保留逐后端 `capabilities` 推导的精确文件集、`findBrokenLinks`、UNET 一致性与 0-LoRA 清洁检查）。

- [ ] **Step 3: 运行画图全簇验证（含新增纳入的两个测试文件）**

Run: `npm run typecheck && node --test test/draw-backends*.test.ts test/draw-backend-*.test.ts test/draw-models.test.ts test/conduct-and-draw-main-backend.test.ts test/draw-workflow-json.test.ts test/comfyui-setup.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 4: Commit**

```bash
git1 add test/helpers/draw-backend-conformance.ts test/draw-backends.test.ts test/draw-backends-v30e25.test.ts test/draw-backends-q35.test.ts test/draw-backends-glossline-reorange.test.ts test/draw-backend-krea2.test.ts test/draw-backend-wan.test.ts test/draw-models.test.ts test/conduct-and-draw-main-backend.test.ts test/draw-workflow-json.test.ts test/comfyui-setup.test.ts
git1 commit -m "refactor(test): 抽取画图后端公共契约并清除注册表与文件总数镜像"
```

---

### Task 4: 清理配置、Prompt 与模型测试中的 L3 常量/原文镜像

**Depends on:** `Task 1`

**Files:**
- Modify: `test/fish-config-schema.test.ts`
- Modify: `test/prompts.test.ts`
- Modify: `test/models.test.ts`

**Interfaces:**
- Consumes: none
- Produces: 配置/Prompt/模型测试聚焦运行时加载、独立默认值真源、非法输入边界、协议硬坑与缓存隔离，清除所有遗留的未用常量 import。

- [ ] **Step 1: 清理 `test/fish-config-schema.test.ts` 的常量镜像并补牢截图独立默认值覆盖**

1. 移除已有独立运行时字面量覆盖的纯常量镜像（`:548` `assert.deepEqual(ASR_DEFAULTS, ...)`、`:652-653` `VIDEO_AUDIO_MAX_SECONDS_MIN/MAX === 15/300` 等）；
2. 处理 `:757-764` `SCREENSHOT_DEFAULTS`：**删除 `:758` 常量镜像的同时，把 `:764` 的 `loadFishConfig().config.screenshot` 改为直接断言独立运行时字面量 `{ enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light" }`**（杜绝同源比较导致的默认值覆盖空洞）；
3. 收紧 `:745-753` 源码正则守卫，移除 `:751-752` 仅锁内部 `ids.ts` import 路径的两条断言，保留防止手写 `numberIn`/`intIn` 回退的核心守卫；
4. 清理本文件因删除镜像而不再使用的常量 import（如 `ASR_DEFAULTS`、`VIDEO_AUDIO_MAX_SECONDS_MIN`、`VIDEO_AUDIO_MAX_SECONDS_MAX`、`SCREENSHOT_DEFAULTS` 若无引用则一并移除）。

- [ ] **Step 2: 清理 `test/prompts.test.ts` 的原文复读与帧文件计数快照**

1. 将 `:273-277` 的 `PROMPT_FRAME_FILES.length === 9` 与 `vision-describe` / `model-probe` / `worker-meme-tags-section` 生产文案逐字 `assert.equal` 替换为等量行为断言：断言 3 个核心 frame 均非空字符串（`assert.ok(prompts.frames!["..."].trim().length > 0)`）且 `worker-meme-tags-section` 含模板占位符 `assert.match(..., /\{\{tags\}\}/)`；
2. 将 `:283-286` 的默认 `loadPromptText` 缓存隔离断言从硬编码 `"描述这张图"` 改为与本次从磁盘加载的 `prompts.frames!["vision-describe"]` 比较（继续验证自定义 `promptRoot` 未污染默认缓存，同时不再复写生产文案）。

- [ ] **Step 3: 清理 `test/models.test.ts` 的静态 `DEFAULT_BASE_URLS` 常量镜像**

移除 `:199-201` 纯静态常量表镜像 `DEFAULT_BASE_URLS[api] === expected`（其对应的四大标准协议官方默认 URL 行为已由同文件 `:192-218` 的 `createFishModels` 与 `:217 registered.baseUrl` 完整覆盖），并同步清理不再使用的 `DEFAULT_BASE_URLS` import（严禁删 `:88-112` 与 `:192-218` 的运行时行为测试）。

- [ ] **Step 4: 运行针对性验证**

Run: `npm run typecheck && npm run prompts && node --test test/fish-config-schema.test.ts test/prompts.test.ts test/models.test.ts`
Expected: 全部 PASS，0 错误。

- [ ] **Step 5: Commit**

```bash
git1 add test/fish-config-schema.test.ts test/prompts.test.ts test/models.test.ts
git1 commit -m "refactor(test): 移除配置、提示词与模型单测中的纯常量及原文镜像"
```

---

### Task 5: 合并 `gate.test.ts` 与 `gate-next.test.ts` 并跑全量与 `verify:gate` 收口

**Depends on:** `Task 1, Task 2, Task 3, Task 4`

**Files:**
- Modify: `test/gate.test.ts`
- Delete: `test/gate-next.test.ts`

**Interfaces:**
- Consumes: Task 1–4 落地后的裁判底盘与瘦身测试基线
- Produces: `test/gate.test.ts` 为 `gate` 行为单一权威测试套件，删除历史换代残留 `test/gate-next.test.ts`，全仓单测、strict 棘轮与新门禁均通过。

- [ ] **Step 1: 合并 `test/gate-next.test.ts` 至 `test/gate.test.ts`（显式核对全部独特行为）**

通读两文件，把 `test/gate-next.test.ts` 全部独特行为并入 `test/gate.test.ts` 并显式核对以下 6 项零遗漏：
1. 合集硬闸（`repliedForward`）；
2. `@ + repliedForward` 必须优先返回 `mentioned`（原 `gate-next.test.ts:48-55`）；
3. 普通 `replyIds` 回复仍走 `free_pass`（原 `gate-next.test.ts:65-68`）；
4. 特别关注自由拍；
5. 原 `gate.test.ts` 差异用例（无 closed/open 相位、`next_pending`）；
6. 私聊与白名单只留一份不重复。
更新文件头注释并删除 `test/gate-next.test.ts`。

- [ ] **Step 2: 运行全量验证、strict 棘轮与新门禁实证**

Run:
1. `npm run typecheck && npm run prompts && YUGANG_ALLOW_KERNEL_EDIT=1 YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:harness && node --test test/gate.test.ts && npm test`
2. 以 `TASK1_SHA` 为 `baseRef` 实证新门禁：`node --input-type=module -e 'import { runAntiCheatGuards } from "./scripts/referee/kernel/guard.ts"; import { readFileSync } from "node:fs"; const spec = JSON.parse(readFileSync("spec/architecture.json","utf8")); const r = runAntiCheatGuards({ repoRoot: process.cwd(), spec, baseRef: "<TASK1_SHA>", env: {} }); console.log(JSON.stringify(r)); if (r.violations.length) process.exit(1);'`
3. 运行 `YUGANG_ALLOW_KERNEL_EDIT=1 YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:gate` 检查 strict typecheck 棘轮、ast-grep、LOC 棘轮与全量门禁状态（记录相对旧 `main` 预期的旧基线 `assertion-delta-drop`，确认除该预期项外零 strict/ast/loc/hard-skip 违规）。

Expected: `typecheck` / `prompts` / `verify:harness` / `npm test` 全部 PASS，`runAntiCheatGuards(baseRef=TASK1_SHA)` 零违规，strict 棘轮零退化。

- [ ] **Step 3: Commit**

```bash
git1 add test/gate.test.ts test/gate-next.test.ts
git1 commit -m "refactor(test): 合并 gate 与 gate-next 重复测试文件"
```

---

## Stage ① 独立审查记录

- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro`，只读，任务 `24a2687b-ce76-41f9-9c74-ed68fa7d9e7a`）
- **原判结论:** 不通过，需修订后再实施（6 Critical / 2 Suggestion / 1 Minor）
- **全部已合入修正（零遗留）:**
  - **C1**：显式区分 Wave A（Task 1 先落基线）与 Wave B（Task 2–5），记录同分支相对旧 `main` 的预期行为，新增以 `TASK1_SHA` 为 `baseRef` 的 `runAntiCheatGuards` 实证以及 Task 1 `verify:fast` 与 Task 5 `verify:gate`。
  - **C2 + S1**：`test/prompts.test.ts` 改为等量行为断言（3 条非空 + 1 条 `{{tags}}` 匹配）并将 `:285` 缓存隔离断言改为与磁盘加载 frame 内容比对，彻底去除原文复读且不降静态断言数。
  - **C3**：将 `test/draw-models.test.ts:243-248` 与 `test/conduct-and-draw-main-backend.test.ts:62-68` 纳入 Task 3 与验证命令，改写为后端集合相等与每后端单模型结构断言，并同步清理 `draw-workflow-json.test.ts:329` 与 `comfyui-setup.test.ts:224` 过时数量标题。
  - **C4**：修正 helper 使用真实符号 `DrawCapabilities`（`types.ts:34`）与 `DRAW_BACKENDS`（`registry.ts:19`），处理 `CONFIGURABLE_DRAW_BACKEND_IDS` 窄元组 `includes` 与 `getDrawBackend` 可空窄化，并在收口跑 `verify:gate` 验证 strict typecheck 棘轮。
  - **C5**：删除 `SCREENSHOT_DEFAULTS` 镜像时同步将 `test/fish-config-schema.test.ts:764` 改为独立运行时字面量断言，杜绝默认值覆盖空洞。
  - **C6**：取消宽行号整删，改为按测试名与具体断言精确重写 `test/characters.test.ts`（保留 `pick` helper、自洽校验与正交行为）与 `test/tags.test.ts`（仅改 `:263-264`，保留测试头与零截断循环）。
  - **S2**：`gate` 合并清单显式纳入 `@ + repliedForward → mentioned`（`gate-next.test.ts:48-55`）与普通 `replyIds → free_pass`（`gate-next.test.ts:65-68`）。
  - **M1**：修正 `test/models.test.ts` 运行时覆盖锚点为 `:192-218`，并要求全部任务清理删除镜像后遗留的未用 import。
