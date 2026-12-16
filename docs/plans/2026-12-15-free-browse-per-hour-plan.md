# 自由行动按小时期望抖动调度（`freeBrowsePerHour`）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将自由活动模式的空拍自主开口从按拍伯努利概率（`freeBrowseChance`）演进为按小时期望次数 + ±30% 抖动区间调度（`freeBrowsePerHour`），与 `freeSeconds` 拍长解耦，群活跃时顺手重置、禁言时段暂停且绝不追债连发。

**Architecture:** 在 `src/fish-config.ts` 中以 `freeBrowsePerHour`（0–12，缺省 1）替换 `freeBrowseChance` 并同步白名单文档与示例模板；在 `src/channel/engage-next.ts` 的 1 秒 `tick()` 中分离消息收集拍（`freeBeat`）与静默自主计时（`tickIdle`），新增 `noteActivity(chatKey)`；在 `src/app/runtime.ts` 与 `src/app/rounds.ts` 通过既有 deps 惰性注入完成无环接线，并同步全仓测试与 smoke/itbed 场景配置。

**Tech Stack:** TypeScript (Node native test runner `node --test`, `npm run typecheck`), `@earendil-works/pi-schema`, `fakeClock` 确定性时钟测试。

**Spec:** [2026-12-15-free-browse-per-hour-design.md](file:///Users/mhbzhy/yugang/docs/plans/2026-12-15-free-browse-per-hour-design.md)

## Global Constraints

- 改代码必跑 `npm test` 与 `npm run typecheck`，改工具文档/prompt（`src/tools/config/TOOL.md`、`prompt/messages.md`）必跑 `npm run prompts`（`AGENTS.md`）。
- 增改 `fish.config.json` 受控字段四处必同步：`src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example`、消费链透传（`src/channel/engage-next.ts`、`src/app/runtime.ts`、`src/app/rounds.ts`）。
- 保持 `src/channel/engage-next.ts` 平台无关，严禁 import `src/app/*`；`src/app/rounds.ts` 仅经 `RoundEngineDeps` 回调通知 `engageNext`，不引入循环依赖。
- 严禁修改当前工作区里无关的未提交文件（如 `.agents/skills/ops/SKILL.md` 等）；实施必须在独立 git worktree/分支上进行。
- Git commit 格式：`type(scope): 中文祈使句`，不含 AI 署名。

## Review Focus

1. **高频配置防连发（无追债）**：`freeBrowsePerHour = 4`（均值 15 分钟）且在启动即忙 50 分钟（无静默累计）或持续群聊后突然安静 10 分钟，不得为了「凑一小时四次」而在 10 分钟内触发多次（±30% 下界为 10.5 分钟，10 分钟内严格 0 次；连续安静期相邻两次触发间隔恒 $\ge 10.5$ 分钟）→ 由 Task 2 测试钉住。
2. **与 `freeSeconds` 解耦无量化偏差**：`freeSeconds = 600`（10 分钟一拍）且 `freeBrowsePerHour = 4`（±30% 区间 10.5–19.5 分钟）时，按 `random = 0.5`（目标 15 分钟）必须在第 15 分钟（建相位后 900s）触发，而非被拍长拖到第 20 分钟 → 由 Task 2 测试钉住。
3. **休眠/时钟跳跃防解醒齐射与暂停边界精确**：`tick()` 顶层先算 `dt = state.lastTickAt === undefined ? 0 : Math.min(Math.max(0, at - state.lastTickAt), Math.max(tickMs * 5, 10_000))` 并无条件更新 `state.lastTickAt = at`（`ensureState` 不初始化 `lastTickAt`）；既防首 tick NaN 穿透，又防休眠跳变或跨禁言/解忙首 tick 误累加 10 秒 → 由 Task 2 测试钉住。
4. **热改配置不突袭补发**：`freeBrowsePerHour` 从 `0.5`（已静默累计 30 分钟）热改为 `4`（均值 15 分钟）时，必须清零已累计时间并按新速率重抽目标间隔，不得因旧累计 > 新目标而当场误触发；改为 `0` 时立即停用并清 `videoBrowseGateOf` → 由 Task 2 测试钉住。
5. **旧键 `freeBrowseChance` 兼容性、拒写与全仓关闭场景迁移**：存量配置含 `engage.freeBrowseChance` 或 `engage.byGroup.<g>.freeBrowseChance` 时只告警忽略、保留同块合法字段（不拒启）；经 `config` 工具点路径 `set` 写入旧键时必须精准拒盘不改动原文件；`scripts/itbed/scenarios/*.json` 与 `scripts/news-*-smoke.ts` 中意图关闭自主门的 `freeBrowseChance: 0` 全部迁为 `freeBrowsePerHour: 0` 避免静默变为缺省 `1` → 由 Task 1 与 Task 3 钉住。

---

### Task 1: 配置 Schema、文档与模板迁移（`freeBrowseChance` → `freeBrowsePerHour`）

**Depends on:** `none`

**Files:**
- Modify: `src/fish-config.ts:36-105,136-141,649-745`
- Modify: `src/tools/config/TOOL.md:31-32`
- Modify: `fish.config.example:1-10,80-82`
- Test: `test/fish-config-schema.test.ts:275-286,440-451`
- Test: `test/engage-free.test.ts:273-310`

**Interfaces:**
- Consumes: `src/fish-config-schema.ts`（`checkSoftObjectBlock` / `coerceNumericInput` / `num`）
- Produces:
  - `EngageConfig.freeBrowsePerHour: number`（移除 `freeBrowseChance`）
  - `EngageGroupOverride.freeBrowsePerHour?: number`（移除 `freeBrowseChance`）
  - `EngageSettings.freeBrowsePerHour: number`（移除 `freeBrowseChance`）
  - `ENGAGE_DEFAULTS = { freeSeconds: 60, freeBrowsePerHour: 1, freeBatchMax: 50 }`
  - `engageSettingsOf(config, chatKey)` 返回合并后的 `freeBrowsePerHour`

- [ ] **Step 1: Write the failing tests**

在 `test/fish-config-schema.test.ts` 中：
1. 将第 284 行 `freeBrowseChance: "0.1"` 改为测试 `freeBrowsePerHour` 小数保留与数字串兼容：
```ts
const parsedEngage = okValue(spec("engage").check({ freeBrowsePerHour: "1.5", freeSeconds: "61.9" })) as EngageConfig;
assert.equal(parsedEngage.freeBrowsePerHour, 1.5);
assert.equal(parsedEngage.freeSeconds, 61);
```
2. 追加用例校验 `freeBrowsePerHour` 合法区间 `0–12`（`0`、`0.5`、`1.5`、`12` 合法，`-0.1`、`12.1` 越界告警回默认 `1`），以及旧键 `freeBrowseChance` 产生 `engage.freeBrowseChance 不是受控字段，已忽略` 告警且同块合法字段（如 `freeSeconds`）保留；
3. 在 `config set 联动` 用例 **L449 的 `assert.deepEqual(saved.engage, ...)` 之后** 追加（确保 `engage` 与 `byGroup["123"]` 已建档，使 `targetProblem` 路径与既有 L446/L449 断言互不干扰）：
```ts
assert.match(await runSet(tool, "engage.byGroup.123.freeBrowsePerHour", "1.5"), /已把 engage 改成/);
assert.equal(
  await setRejection(tool, "engage.byGroup.123.freeBrowsePerHour", 13),
  "engage.byGroup.123.freeBrowsePerHour 的值不合法：engage.byGroup.123.freeBrowsePerHour 必须在 0–12，已剔除该键",
);
assert.equal(
  await setRejection(tool, "engage.freeBrowseChance", 0.1),
  "engage.freeBrowseChance 的值不合法：engage.freeBrowseChance 不是受控字段，已忽略",
);
```
在 `test/engage-free.test.ts` 的 `engage.byGroup` 用例（L273–310）中：将 `freeBrowseChance` 替换为 `freeBrowsePerHour` 并断言 `byGroup` 覆盖（如 `1.5`、`0.5`）与全局回落（缺省 `1`）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/fish-config-schema.test.ts`
Expected: FAIL（`freeBrowsePerHour` 不是受控字段 / 校验文案断言失败）。

- [ ] **Step 3: Implement config schema, `TOOL.md`, and `fish.config.example` updates**

1. 修改 `src/fish-config.ts`：
   - `EngageConfig` / `EngageGroupOverride` / `EngageSettings`：`freeBrowseChance` 替换为 `freeBrowsePerHour`（注释说明：纯安静非禁言状态下每小时期望自主开口次数，0–12，缺省 1，0 = 恒关，±30% 抖动间隔、群活跃重置、禁言暂停）；
   - `engageSettingsOf`：`freeBrowsePerHour: override?.freeBrowsePerHour ?? config.engage.freeBrowsePerHour`；
   - `ENGAGE_DEFAULTS`：`{ freeSeconds: 60, freeBrowsePerHour: 1, freeBatchMax: 50 }`；
   - `ENGAGE_RANGES`：`freeBrowsePerHour: [0, 12]`（删 `freeBrowseChance`）；
   - `ENGAGE_RANGE_TEXT`：`freeBrowsePerHour: "freeBrowsePerHour 必须在 0–12"`；
   - `engageNumericField`：保留小数特例改为 `key === "freeBrowsePerHour"`；
   - `checkEngageBlock` 字段表与 `byGroup` schema 同步改为 `freeBrowsePerHour`；
   - 同步更新文件内 L138、L649、L659 等残留 `freeBrowseChance` 注释。
2. 修改 `src/tools/config/TOOL.md` 第 31–32 行：`engage` 行改为 `freeBrowsePerHour 0–12（纯安静非禁言状态下每小时期望自主开口次数，允许小数，缺省 1，0 = 恒关，按 ±30% 抖动间隔均匀触发、群聊活跃时顺手重置、禁言时段暂停计时）`；`video` 行对应更新为 `engage.freeBrowsePerHour`。
3. 修改 `fish.config.example`：`engage.freeBrowsePerHour: 1`，并同步 `_engage` 与 `_video` 注释。

- [ ] **Step 4: Run tests and prompt check to verify they pass**

Run: `node --test test/fish-config-schema.test.ts && node --test --test-name-pattern="engage\\.byGroup" test/engage-free.test.ts && npm run prompts`
Expected: 两条单测全绿，`npm run prompts` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add src/fish-config.ts src/tools/config/TOOL.md fish.config.example test/fish-config-schema.test.ts test/engage-free.test.ts
git commit -m "feat(config): 以按小时期望 freeBrowsePerHour 替代 freeBrowseChance"
```

---

### Task 2: 自由行动抖动区间静默调度状态机（`engage-next`）

**Depends on:** `Task 1`

**Files:**
- Modify: `src/channel/engage-next.ts:1-320`
- Modify: `src/qq/engage-next.ts:1-6`
- Test: `test/engage-free.test.ts:1-375`
- Test: `test/model-input-templates.test.ts:230-280,758-768`
- Test: `test/channel-pipeline.test.ts:169-202`

**Interfaces:**
- Consumes: `isCurfewAt`（`src/channel/curfew.ts`）、`VIDEO_TOPICS`（`src/external/video-browse.ts`）
- Produces:
  - `export const FREE_BROWSE_JITTER = 0.3;`
  - `export const DEFAULT_FREE_BROWSE_PER_HOUR = 1;`
  - `EngageTickConfig`: `{ freeSeconds?: number; freeBrowsePerHour?: number; freeBatchMax?: number }`
  - `EngageNextDeps.onFreeIdle?(chatKey: string, gate: { windowId: string; topic: string; open: true }): void | Promise<void>`
  - `EngageNext.noteActivity(chatKey: string): void`
  - `src/qq/engage-next.ts` 同步 re-export `FREE_BROWSE_JITTER`、`DEFAULT_FREE_BROWSE_PER_HOUR`

- [ ] **Step 1: Write the failing tests**

1. 在 `test/channel-pipeline.test.ts:179` 将 `freeBrowseChance: 0` 改为 `freeBrowsePerHour: 0`。
2. 在 `test/engage-free.test.ts` 中：
   - 更新既有 `rig()` / 午休晚饭用例 / 按群拍长用例中 `freeBrowseChance` 为 `freeBrowsePerHour`（`0` 或 `1.5`）；
   - 新增以下 6 组确定性测试（注意 `fakeClock` 首 tick `dt=0`，统一采用「先 `advance(1_000)` 建相位后再推目标时长」或双向夹逼 `advance(N - 1_000)` 断言 0 → `advance(1_000)` 断言 1）：
     - **抖动区间与解耦拍长**：`freeSeconds = 600`（10 分钟一拍）、`freeBrowsePerHour = 4`（均值 15 分钟），`start()` 后先 `advance(1_000)` 建相位，再验证：
       - `random = () => 0` → `advance(629_000)` 为 0 次，`advance(1_000)`（630s = 10.5 分钟）触发第 1 次；
       - `random = () => 0.5` → `advance(899_000)` 为 0 次，`advance(1_000)`（900s = 15 分钟，不被 600s 拍长拖到 20 分钟）触发第 1 次；
       - `random = () => 1` → `advance(1_169_000)` 为 0 次，`advance(1_000)`（1170s = 19.5 分钟）触发第 1 次；
       - 触发后 `videoBrowseGateOf(GROUP)` 返回 `{ windowId: "free-...", topic, open: true }`。
     - **高频防连发（无追债）**：`freeBrowsePerHour = 4`、`random = () => 0`（取最短下界 10.5 分钟），**`start()` 时即设 `busy = true`**（零前置累计，模拟持续忙或群聊后转安静）维持 50 分钟，再切 `busy = false` 进入纯安静 10 分钟（`600_000ms`）→ `idles.length === 0`；再推进 60 分钟，记录每次触发时刻并断言相邻间隔全部严格 `>= 630_000ms`（任意 10 分钟窗口至多 1 次）。
     - **顺手重置（三种活跃来源）**：`freeBrowsePerHour = 4`、`random = () => 0.5`（目标 15 分钟）：
       - 建相位并安静 14 分钟后 `collectShard` 收到非 `@` 消息 → 计时清零；等该拍提交完再静默 14 分钟仍不触发，满 15 分钟才触发；
       - 建相位并安静 14 分钟后 `yieldTo` 变为 `true` 过 1 tick 再恢复 `false` → 计时清零；
       - 建相位并安静 14 分钟后调用 `engage.noteActivity(GROUP)` → 计时清零且 `videoBrowseGateOf(GROUP) === undefined`；对未建相位的私聊 `noteActivity("qq:private:1")` 静默无副作用。
     - **禁言时段暂停与解禁防齐射**：`freeBrowsePerHour = 4`、`random = () => 0.5`（目标 15 分钟）：
       - 11:50:00 启动，推进到 12:00:00（约累计 10 分钟），再跨 12:00–14:00 午休（零触发、零累加）；14:00:00 解禁后推进 4 分钟仍为 0 次，推进到 14:06:00（已过 14:05:01 触发点）恰好 1 次（非 14:00 瞬间齐射）；
       - 03:00:00（宵禁中）启动，推进到 08:00:00 期间 `randomCalls() === 0` 且 `idles.length === 0`；08:00:00 解禁后推进 14 分钟仍为 0 次，满 15 分钟（`08:15:01` 前后）才触发第 1 次。
     - **时钟跳跃封顶（手动 timer 模式）**：沿用 `test/channel-pipeline.test.ts:171-186` 的手动 `now` + `timer.flush()` 模式，建相位后将 `now` 单步跳跃 +3 小时再 `flush()`，断言单次 `dt` 被封顶（`<= 10_000ms`），`idles.length === 0`。
     - **热改配置**：
       - `freeBrowsePerHour` 从 `0.5`（建相位后静默累计 30 分钟）热改为 `4`（均值 15 分钟）→ 立即清零并按新速率重抽，紧接着推进 10 分钟仍为 0 次（不立刻补发），满 15 分钟才触发；
       - 热改为 `0` → 永不触发且 `videoBrowseGateOf(GROUP) === undefined`；
       - 省略 `freeBrowsePerHour` 时按 `DEFAULT_FREE_BROWSE_PER_HOUR`（`1`，`random = 0.5` → 60 分钟）兜底。
3. 在 `test/model-input-templates.test.ts`（L237、L253–278、L762–764）中：
   - L237 改为 `freeBrowsePerHour: 0`；
   - `triggerFreeBrowse()` 改用 `freeBrowsePerHour: 4` + `random: () => 0` + `clock.advance(632_000)` 触发 `onFreeIdle`；
   - 同步更新 L253、L278、L762、L764 的注释与描述文案（去除 `freeBrowseChance`）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/engage-free.test.ts test/model-input-templates.test.ts`
Expected: FAIL（`noteActivity` 未定义 / `freeBrowsePerHour` 未消费 / 触发时机不符）。

- [ ] **Step 3: Implement jittered renewal idle scheduler in `src/channel/engage-next.ts` & re-export in `src/qq/engage-next.ts`**

在 `src/channel/engage-next.ts` 中：
1. 导出 `FREE_BROWSE_JITTER = 0.3` 与 `DEFAULT_FREE_BROWSE_PER_HOUR = 1`；
2. 更新 `EngageTickConfig`（`freeBrowsePerHour?: number`）、`EngageNextDeps.onFreeIdle`（`gate: { windowId: string; topic: string; open: true }`）、`EngageNext`（新增 `noteActivity(chatKey: string): void`），同步修正文件头与 `videoBrowseGateOf` 的 JSDoc（标明为观测查询接口）；
3. `GroupPhase` 新增 `lastTickAt?: number`、`idleElapsedMs?: number`、`idleTargetMs?: number`、`idleRate?: number`（`ensureState` **不**初始化 `lastTickAt`）；
4. 实现辅助逻辑：`freeMsOf(cfg)`、`freeBrowsePerHourOf(cfg)`、`sampleIdleMs(rate)`、`resetIdle(state)`、`openBrowseGate(chatKey, state, at)`；
5. `freeBeat(chatKey, state, at)` 仅负责非空 `shard` 提交：成功分支先 `clearBrowseGate` + `resetIdle` + `flushShard` 并返回 `true`，其余返回 `false`；
6. `tick()` 对每个群只读一次 `const cfg = deps.config(chatKey)`，先无条件算并推进：
   ```ts
   const dt = state.lastTickAt === undefined ? 0 : Math.min(Math.max(0, at - state.lastTickAt), maxTickDtMs);
   state.lastTickAt = at;
   ```
   随后若到期则跑 `const flushed = freeBeat(chatKey, state, at)`；若 `!flushed` 再跑 `tickIdle(chatKey, state, at, dt, cfg)`（严格遵守规格 §3.2）；
7. `collectShard` 入队时调用 `resetIdle(state)` + `clearBrowseGate(state)`；
8. `noteActivity(chatKey)` 对已存在相位调用 `resetIdle(state)` + `clearBrowseGate(state)`；
9. 在 `src/qq/engage-next.ts` 中同步导出 `FREE_BROWSE_JITTER` 与 `DEFAULT_FREE_BROWSE_PER_HOUR`。

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run: `node --test test/engage-free.test.ts test/model-input-templates.test.ts test/channel-pipeline.test.ts && npm run typecheck`
Expected: 三个测试文件全绿，且 `npm run typecheck` 退出码 0（Task 3 前若有 `runtime.ts` 报错将在 Task 3 解决——注意 `runtime.ts` 是否在 `tsconfig.json` 内，若 `typecheck` 报 `runtime.ts:136` 则确认仅此 1 处并留待 Task 3 立即清零）。

- [ ] **Step 5: Commit**

```bash
git add src/channel/engage-next.ts src/qq/engage-next.ts test/engage-free.test.ts test/model-input-templates.test.ts test/channel-pipeline.test.ts
git commit -m "feat(engage): 按小时期望与抖动区间实现无欠账自由行动调度"
```

---

### Task 3: 运行时接线、全仓脚本/文档同步与全量回归

**Depends on:** `Task 2`

**Files:**
- Modify: `src/app/rounds.ts`（`RoundEngineDeps`、`flushBurst`、`submitRound`）
- Modify: `src/app/runtime.ts:91-140`
- Modify: `scripts/verify-free-mode.ts:49-255,335-346`
- Modify: `scripts/itbed/scenarios/answer.json:4`
- Modify: `scripts/itbed/scenarios/model-failure.json:4`
- Modify: `scripts/itbed/scenarios/zero-output.json:4`
- Modify: `scripts/news-runtime-smoke.ts:27`
- Modify: `scripts/news-real-model-smoke.ts:353`
- Modify: `README.md:109,116,386`、`prompt/messages.md:143`、`.agents/skills/ops/references/troubleshooting.md:46`、`src/external/video-browse.ts:5`、`scripts/local-driver.ts:183`（文档与注释同步）
- Test: `test/engage-free.test.ts`（追加 runtime/rounds 接线源码形态守卫）

**Interfaces:**
- Consumes:
  - `EngageSettings.freeBrowsePerHour`（Task 1）
  - `EngageNext.noteActivity(chatKey)` & `EngageTickConfig.freeBrowsePerHour`（Task 2）
- Produces:
  - `RoundEngineDeps.noteActivity?: (chatKey: string) => void`
  - `runtime.ts` 将 `freeBrowsePerHour` 透传给 `createEngageNext` 并将 `noteActivity` 注入 `createRoundEngine`

- [ ] **Step 1: Write the failing tests**

在 `test/engage-free.test.ts` 追加源码形态回归测试：
```ts
test("runtime 与 rounds 接线：透传 freeBrowsePerHour 并在非自主浏览轮调用 noteActivity 重置静默计时", () => {
  const runtime = readFileSync(`${ROOT}src/app/runtime.ts`, "utf8");
  assert.ok(runtime.includes("freeBrowsePerHour: s.freeBrowsePerHour"), "runtime 必须透传 freeBrowsePerHour");
  assert.ok(!runtime.includes("freeBrowseChance"), "runtime 不得残留 freeBrowseChance");
  assert.ok(runtime.includes("noteActivity: (chatKey) => engageNext.noteActivity(chatKey)"), "runtime 必须向 roundEngine 注入 noteActivity");

  const rounds = readFileSync(`${ROOT}src/app/rounds.ts`, "utf8");
  assert.ok(rounds.includes("noteActivity?: (chatKey: string) => void"), "RoundEngineDeps 必须声明 noteActivity");
  assert.ok(rounds.includes("noteActivity?.(anchor.chatKey)"), "flushBurst 入口必须顺手重置静默计时");
  assert.ok(
    rounds.includes("trigger.browseWindow === undefined") && rounds.includes("noteActivity?.(chatKey)"),
    "submitRound 必须对非自主浏览轮调用 noteActivity",
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-free.test.ts`
Expected: FAIL（`runtime.ts` 仍传 `freeBrowseChance` 且未注入 `noteActivity`）。

- [ ] **Step 3: Wire `runtime.ts`, `rounds.ts`, migrate scripts/docs, and update `verify-free-mode.ts`**

1. 修改 `src/app/rounds.ts`：
   - 在 `RoundEngineDeps` 中新增 `noteActivity?: (chatKey: string) => void;` 并从 `deps` 解构；
   - 在 `flushBurst` 开头（`anchor` 取出后）调用 `noteActivity?.(anchor.chatKey);`；
   - 在 `submitRound` 中 `assertNewsAdmission(chatKey, conv, trigger);` 之后，若 `trigger.browseWindow === undefined` 则调用 `noteActivity?.(chatKey);`。
2. 修改 `src/app/runtime.ts`：
   - `createRoundEngine({...})` 注入 `noteActivity: (chatKey) => engageNext.noteActivity(chatKey)`；
   - `createEngageNext` 的 `config` 回调改为返回 `{ freeSeconds: s.freeSeconds, freeBrowsePerHour: s.freeBrowsePerHour, freeBatchMax: s.freeBatchMax }`。
3. 迁移五处关闭自主门的脚本配置（防止旧键被忽略后静默变为缺省 `1`）：
   - `scripts/itbed/scenarios/answer.json:4`、`model-failure.json:4`、`zero-output.json:4`：`"freeBrowseChance": 0` → `"freeBrowsePerHour": 0`；
   - `scripts/news-runtime-smoke.ts:27`、`scripts/news-real-model-smoke.ts:353`：`freeBrowseChance: 0` → `freeBrowsePerHour: 0`。
4. 更新 `scripts/verify-free-mode.ts`：
   - `freeRig` 参数 `chance` → `perHour` / `omitPerHour` → 透传 `freeBrowsePerHour`；
   - 更新 `f1`（校验 `freeBrowsePerHour` 0–12、缺省 `1`、旧 `freeBrowseChance` 告警）、`f3`、`f4`（按 `freeBrowsePerHour` 抖动计时、宵禁零随机数、有消息重置、忙暂停、省略按 `1` 兜底）；
   - 修复 `f5`（读取 `src/channel/engage-next.ts` 而非薄 re-export `src/qq/engage-next.ts`）与 `f9`（删除 L341–342 已随 2026-11-06 合并过时的 `runtime` 断言，替换为 `noteActivity` 注入断言），使 `node scripts/verify-free-mode.ts` 全项 PASS。
5. 同步文档与注释（不碰未提交的 `.agents/skills/ops/SKILL.md`）：
   - `README.md:109,116,386`、`prompt/messages.md:143`、`.agents/skills/ops/references/troubleshooting.md:46`、`src/external/video-browse.ts:5`、`scripts/local-driver.ts:183` 将残留的 `freeBrowseChance` 说明同步为 `freeBrowsePerHour`。

- [ ] **Step 4: Run full verification suite**

Run:
1. `node scripts/verify-free-mode.ts`
2. `npm run typecheck`
3. `npm run prompts`
4. `npm test`
Expected: 四条命令全部退出码 0，零失败。

- [ ] **Step 5: Commit**

```bash
git add src/app/rounds.ts src/app/runtime.ts scripts/verify-free-mode.ts scripts/itbed/scenarios/answer.json scripts/itbed/scenarios/model-failure.json scripts/itbed/scenarios/zero-output.json scripts/news-runtime-smoke.ts scripts/news-real-model-smoke.ts README.md prompt/messages.md .agents/skills/ops/references/troubleshooting.md src/external/video-browse.ts scripts/local-driver.ts test/engage-free.test.ts
git commit -m "feat(runtime): 接线按小时自由行动配置并同步脚本与文档"
```

---

## Independent Plan Review Record

- **Reviewer:** `pi-worker heavy`（只读，`zai-coding-cn / glm-5.4`，`thinking: max`，任务 `318888dd-7676-411e-bf84-87704009db02`）
- **Findings Resolved:** 全部 3 项 Critical（C1 `test/channel-pipeline.test.ts` + `npm run typecheck`、C2 `verify-free-mode.ts` F9 过时断言、C3 itbed 与 news-smoke 5 处 `freeBrowseChance: 0` 迁移）、8 项 Suggestion（S1 `lastTickAt` 更新与防首 tick NaN、S2 `fakeClock` 推进精确对齐、S3 `fish-config-schema.test.ts` 追加位置、S4 高频防连发测试写法、S5 文档/注释清理、S6 单 tick 读一次 config、S7 手动 timer 测时钟跳跃、S8 `noteActivity` 置于 `assertNewsAdmission` 后）及 5 项 Minor（M1–M5）均已吸收进本计划与设计规格。
- **Deferred / Unresolved:** 无；`.agents/skills/ops/SKILL.md:76` 因工作区存在其他任务未提交修改，按隔离约束留待合并回 `main` 后一并同步。

## Deployment Follow-up（合并推送后由主代理执行，不写入业务分支测试）

1. 合并分支并推送 `origin/main`（同时同步 `.agents/skills/ops/SKILL.md:76,82` 的配置说明）；
2. 更新 macmini 线上 `~/yugang/fish.config.json` 的 `engage` 块：**移除全局与 `byGroup` 内各群全部旧 `freeBrowseChance` 键**，写入全局 `freeBrowsePerHour: 1` 及按群覆盖：
   - 崩坏🐶窝（`174408629`）：`freeSeconds: 600, freeBrowsePerHour: 1.5`
   - 飞行雪绒歌友会（`659976571`）：`freeSeconds: 60, freeBrowsePerHour: 1.5`
   - 同一片苍穹下（`184875934`）：`freeSeconds: 600, freeBrowsePerHour: 0.5`
3. 执行 `.agents/skills/ops/scripts/fish.sh deploy` 完成标准停鱼离线压缩并重建拉起，核验 `loadFishConfig()` 零告警（`problems: []`）及启动横幅。
