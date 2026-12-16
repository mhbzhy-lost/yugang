# 自由行动按小时期望抖动调度（`freeBrowsePerHour`）设计规格

## 1. 背景与目标

当前自由活动模式的空拍自主开口机制（`engage.freeBrowseChance`）在每个空拍上执行独立伯努利抽签（`random() < p`），存在两个结构性缺陷：

1. **短时间扎堆与长尾失联**：几何分布的众数是最短间隔（紧接下一拍就再次命中），导致同一群可能短时间连发两次，又可能数小时毫无动静。
2. **与拍长耦合**：相同 `freeBrowseChance` 在 `freeSeconds = 60` 与 `freeSeconds = 600` 下对应 10 倍的实际频率差异，调读消息频率会连带改变主动搭话频率。

本设计将 `engage.freeBrowseChance` 演进为 **按小时期望 + 无欠账抖动区间调度（Jittered Renewal）** 的 `engage.freeBrowsePerHour`，实现：

- 直接按「纯安静非禁言状态下每小时期望次数 $\lambda$」配置（支持全局与 `engage.byGroup` 按群覆盖）；
- 彻底杜绝短时间连续扎堆与「攒欠账补发」；
- 与 `freeSeconds` 拍长完全正交解耦；
- 群里出现正常消息或 `@` / 播报等对话活动时顺手重置静默倒计时；
- 禁言时段暂停累计、不欠账，避免解禁瞬间各群齐射。

## 2. 配置契约（`fish.config.json`）

- **新增受控字段**：`engage.freeBrowsePerHour` 与 `engage.byGroup.<群号>.freeBrowsePerHour`
  - **类型与区间**：数值（数字串兼容，保留小数不取整），合法范围 `0–12`；`0` = 恒关。
  - **默认值**：`ENGAGE_DEFAULTS.freeBrowsePerHour = 1`（纯安静状态下平均每小时 1 次）。
  - **生效时机**：热加载（`effect: "hot"`），每秒 `tick()` 现读 `engageSettingsOf()`。
  - **告警文案**：
    - 全局越界：`engage.freeBrowsePerHour 必须在 0–12，已回默认`
    - 按群越界：`engage.byGroup.<群号>.freeBrowsePerHour 必须在 0–12，已剔除该键`
- **旧字段 `freeBrowseChance` 退役**：
  - 从 `EngageConfig` / `EngageGroupOverride` / `EngageSettings` / `ENGAGE_DEFAULTS` / `ENGAGE_RANGES` / `checkEngageBlock` 移除；
  - 存量 `fish.config.json` 若仍含 `freeBrowseChance`，由现有 `checkSoftObjectBlock` / `checkEngageByGroup` 统一产出 `engage[.byGroup.<群号>].freeBrowseChance 不是受控字段，已忽略` 告警（不拒启、不静默吞）；
  - 通过 `config` 工具点路径写入 `engage.freeBrowseChance` 或 `engage.byGroup.<g>.freeBrowseChance` 时，经既有 `targetProblem` 机制拒绝落盘。
- **四处同步要求**（`AGENTS.md` §4）：
  1. `src/fish-config.ts`
  2. `src/tools/config/TOOL.md`（更新 `engage` 与 `video` 两行，需跑 `npm run prompts`）
  3. `fish.config.example`（`engage` 样例与 `_engage` / `_video` 注释）
  4. 消费链路：`src/channel/engage-next.ts`、`src/qq/engage-next.ts`、`src/app/runtime.ts`、`src/app/rounds.ts`

## 3. 调度算法与不变量（`src/channel/engage-next.ts`）

### 3.1 抖动区间采样（无欠账）

- 内置常量：`FREE_BROWSE_JITTER = 0.3`（±30% 均匀抖动），`DEFAULT_FREE_BROWSE_PER_HOUR = 1`。
- 给定 `rate = freeBrowsePerHour > 0`：
  - 基准间隔 $M = \dfrac{3{,}600{,}000}{\text{rate}}\text{ ms}$；
  - 采样目标间隔：
    $$T = M \cdot \bigl(1 + (2r - 1) \cdot 0.3\bigr) \in [0.7M,\, 1.3M],\quad r = \mathrm{clamp}(\mathrm{random}(), 0, 1)$$
  - 长期纯安静期望：$\mathbb{E}[T] = M \implies$ 长期期望频率严格等于 $\text{rate}$ 次/小时。
  - **典型值示例**：
    - `rate = 1.5`（40 分钟期望）：每次间隔严格落在 `28–52` 分钟；
    - `rate = 0.5`（2 小时期望）：每次间隔严格落在 `84–156` 分钟；
    - `rate = 4`（15 分钟期望）：每次间隔严格落在 `10.5–19.5` 分钟，任意 10 分钟窗口内物理上至多触发 1 次。

### 3.2 独立于 `freeSeconds` 的静默计时循环

在现有 1 秒 `tick()` 中，为每个白名单群分别推进两套正交逻辑：

1. **消息收集拍（`freeBeat`）**：仍按 `at - lastBeatAt >= freeSeconds * 1000` 触发；仅负责在非忙、不让行、非禁言且 `shard` 非空时调用 `flushShard` 提交 ambient 轮，并顺手重置该群静默计时与清浏览门。空拍不再掷骰、不再回调 `onFreeIdle`。
2. **静默自主行动计时（`tickIdle`）**：
   - **单次读配置复用**：`tick()` 对每个 `chatKey` 仅调用一次 `const cfg = deps.config(chatKey)`，分别传入 `freeBeat` 与 `tickIdle`（避免每 tick 双倍触发 `syncBiliBudget()` + `loadFishConfig()`）。
   - **无条件更新 `lastTickAt` 且防首 tick NaN**：在 `tick()` 顶层先计算 `const dt = state.lastTickAt === undefined ? 0 : Math.min(Math.max(0, at - state.lastTickAt), Math.max(tickMs * 5, 10_000)); state.lastTickAt = at;`（`ensureState` 不初始化 `lastTickAt`，且无论 `tickIdle` 在哪个分支返回都已推进 `lastTickAt`，避免首 tick NaN 穿透、休眠跳跃或跨宵禁/解忙首 tick 误累加 10 秒）。
   - 若本 tick 刚刚经 `freeBeat` 刷新提交了消息拍，则跳过本 tick 的 `tickIdle`（避免同 tick 累计或提前消耗随机数）。
   - **`rate <= 0` 或非有限数**：重置静默计时并清空浏览门（`videoBrowseGateOf` 返回 `undefined`），返回。
   - **群里有未读消息或待发 `@` 组**（`shard.messages.length > 0 || yieldTo(chatKey) === true`）：顺手重置静默计时并清空浏览门，返回。
   - **会话忙或禁言时段**（`busy(chatKey) || isCurfewAt(at)`）：**暂停**累计（不加 `dt`、不消耗 `random()`、不触发），返回。注：只有不经消息到达的 `busy`（如换页/收图）会保留先前的静默累计；正常群聊忙期已由 `collectShard`/`noteActivity` 重置。
   - **`dt <= 0`**：返回（首 tick 建相位不提前消耗 `random()`）。
   - **懒采样与热改检测**：若 `idleTargetMs === undefined` 或 `idleRate !== rate`（配置热改），置 `idleRate = rate`、`idleElapsedMs = 0`、`idleTargetMs = sampleIdleMs(rate)`。
   - **累计与触发**：`idleElapsedMs += dt`；若 `idleElapsedMs < idleTargetMs` 则返回；到点后：
     1. 生成浏览门 `gate = { windowId: "free-" + sha256(chatKey + "@" + at).slice(0, 16), topic, open: true }` 并写入相位（供 `videoBrowseGateOf` 观测查询）；
     2. 立即清空静默计时器（`idleElapsedMs = 0; idleTargetMs = undefined; idleRate = undefined`，**无余数结转、无欠账**）；
     3. 打日志 `自由拍 ${chatKey} 自主门开` 并异步容错调用 `deps.onFreeIdle?.(chatKey, gate)`。

### 3.3 活跃活动顺手重置（无环依赖）

- `EngageNext` 接口新增 `noteActivity(chatKey: string): void`：仅当 `phases.has(chatKey)` 时清空该群静默计时并清空浏览门（不懒建相位，私聊与域外群零副作用；不改动 `lastBeatAt` 与 `shard`）。
- 触发点：
  1. `collectShard(chatKey, message)` 内部：非 `@` 群消息入队即顺手重置静默计时并清浏览门；
  2. `freeBeat` 提交非空 `shard` 时：重置静默计时并清浏览门；
  3. `tickIdle` 见到 `yieldTo(chatKey) === true` 时：重置静默计时并清浏览门；
  4. `src/app/rounds.ts` 经 `RoundEngineDeps.noteActivity`（由 `src/app/runtime.ts` 注入 `(chatKey) => engageNext.noteActivity(chatKey)`，无环无 TDZ）：
     - `flushBurst(burst)` 入口调用 `noteActivity?.(anchor.chatKey)`（`@` 组到达即重置）；
     - `submitRound(input)` 在 `assertNewsAdmission(chatKey, conv, trigger)` 之后且 `input.trigger.browseWindow === undefined` 时调用 `noteActivity?.(input.chatKey)`（覆盖 `@` 轮、ambient 轮、新闻播报轮等全部非自主浏览轮，同时不误清当前自主浏览轮的 `videoBrowseGateOf`，也不在 news freeze 拒盘前提前副作用）。

## 4. 线上生产配置切换（部署阶段）

代码合并部署后，同步更新 macmini `~/yugang/fish.config.json` 的 `engage` 块（移除旧 `freeBrowseChance`）：
- 全局默认：`freeBrowsePerHour: 1`
- 崩坏🐶窝（`174408629`）：`freeSeconds: 600, freeBrowsePerHour: 1.5`（40 分钟期望，28–52 分钟抖动）
- 飞行雪绒歌友会（`659976571`）：`freeSeconds: 60, freeBrowsePerHour: 1.5`（40 分钟期望，28–52 分钟抖动）
- 同一片苍穹下（`184875934`）：`freeSeconds: 600, freeBrowsePerHour: 0.5`（2 小时期望，84–156 分钟抖动）
