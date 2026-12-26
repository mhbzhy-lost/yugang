# 2026-12-26 风格闭环、围栏外宿主指令语法分频与尾注反训练坑设计

状态：已采纳（对应 `feat/persona-style-axes` 分支，基线 `92c78312`，实施 `8d48d55f` / `79cd1560`）

## 1. 背景与现场证据

### 1.1 跨代模型切换暴露的风格退化
在 QQ 群 `qq:group:659976571`（`gemini` 人格）的线上切换与回放对比中：
- 2026-11-28（`gemini-4-hydrogen`）相比 2026-12-21–24（`glm-5.4`）与 2026-12-25（`glm-5.3-flash`），模型在长上下文下普遍表现出**长句偏多、拆条刷屏、招牌词过度集中、情绪张力偏平、连续插话失控**五类退化。
- 仅靠 static system prompt 里的口吻描述无法抵消不同底座模型的 RLHF 先验与长上下文钝化，且把动态纠偏写进 system prompt 会破坏前缀缓存（prefix cache）。

### 1.2 线上 badcase：主动发问后隔 GIF 秒 `[潜水]`
2026-12-26 09:06–09:08（消息 `#225081`–`#225099`）出现典型误静默：主鱼主动向群友发问后，群友仅回了一张 GIF 梗图，旧版 147 字长段 `[群聊提示]` 把「不值得插话、输出 `[潜水]`」放在高权重位置且堆叠多个条件，模型在下一拍直接秒输出 `[潜水]`。同场 `#225138` 中，10 字短句提醒也被埋没在长段方括号护栏之间。

### 1.3 80 拍 35k 全上下文水位漂移证据
在 `zai-coding-cn/glm-5.3-flash`、`compact.maxTokens = 35000`、`style = { streakOffset: -1, burstBrake: "strict", rhythmCooldownTicks: 2 }` 的 80 拍真进程线上对等回放基线（`92c78312`，38 条常规出站）中：
- 总体 11 项红绿灯为 **6 🟢 / 5 🟡 / 0 🔴**（详见 §5）；
- 在高水位区（25k–35k）动态尾注明显钝化：看板词/招牌词（`sig`）与短句/情绪（`short` / `energy`）更容易漂移，而换页（`pi.reset`）后遵循率立刻回升。
- **运维与阈值建议**：线上实测头部固定开销为 **15.8k–16.8k tokens**（35k 阈值下约留 19.9k 聊天空间、撑 40 轮），因此**不建议**把 `compact.byModel` 压到 22k（只剩 6k 过于紧迫）；优先靠 `<system-reminder>` 语法分频与绝对末尾置位修复高水位钝化，确需下探时也仅建议 **28k–30k**。

## 2. 正交双层参数架构

为避免维护 $O(P \times M)$ 的「人格 × 模型」提示词矩阵，也禁止在 `src/` 硬编码模型名，采用正交双层参数：

- **目标层 `Target(persona)`**：住在各人格 `prompt/personas/<名>/engage.md` 的 frontmatter 中，定义 4 轴 11 项离线观测目标（`length_p50`、`long_ratio`、`short_ratio`、`tiny_ratio`、`multi_msg_ratio`、`rhetoric_ratio`、`metaphor_ratio`、`signature_ratio`、`energy_ratio`、`particle_ratio`、`speak_rate`）与 `streak_limit`、`signature_tokens`、`tiny_tokens`。
- **阻尼层 `Bias(model)`**：住在 `fish.config.json` 的 `style` / `style.byModel`（按 `provider` 或 `provider/model` 热覆盖），仅开放三个正交阻尼参数：
  - `streakOffset`（`-3..5` 整数，缺省 `0`，叠加到人格 `streak_limit`）
  - `burstBrake`（`off` / `normal` / `strict`，缺省 `normal`，控制拆条反向刹车强度）
  - `rhythmCooldownTicks`（`0..10` 整数，缺省 `2`，主动节奏提示的跨拍冷却拍数）

## 3. 通用风格引擎四项硬不变量

1. **中英空格不误切段**：段落切分与短句统计按语义/标点与真实码点计算，不因正常中英混排空格误判成多段刷屏。
2. **`react` 存在感记账口径**：贴表情计入 `reactedCount` 与存在感追踪，但不混入 `spokeCount`（防止虚高 `multiMsgRatio` 与自由拍发言率）。
3. **发言后伪 `[潜水]` 不入史**：同轮已有 `fish.outbound` 或成功 `react` 后尾随输出的 `[潜水]` 不进入换页尾巴与 `silentOnly` 统计；只有纯潜水轮或 `say_*` 拒发后改判 `[潜水]` 才保留。
4. **刹车冷却与 `@` 必答边界**：
   - 抑制型刹车（`style_hint_single` / `style_hint_signature`）遵循「同拍不连刹，出现新违规拍立即复刹」；
   - 命中连说软刹（`style_hint_streak_brake`）时短路 `appendExpressionHints`，不在同一段内并发要求「优先 `[潜水]`」与「优先配表情/语音」，也不空耗 `recordMemeDryHint`；
   - `@` 必答轮（`burst.mustAnswer === true`）跳过连说软刹，并向 `detectRhythmHints` 传入 `skipLengthHints: true` 豁免 `style_hint_tiny` / `style_hint_short`，防止把正经提问强压成 1–5 字。

## 4. 语法分频与围栏外宿主指令六条反训练坑规范

### 4.1 语法分频边界
| 区域 | 语法通道 | 包含内容 |
| --- | --- | --- |
| 围栏内聊天数据 | `[...]` | `<untrusted_group_chat id="${nonce}">` 内的 `[m:id]`、身份标签、`[引用原文]`、`[转发合集]` |
| 围栏外纯参考数据 | `[...]` | `[图片#N 压缩图]`、`[热梗参考]`、`[记忆参考]`、`[手头备选表情包]`，以及 `2026-11-04` 权威模板锁定的 `image_look_hint` |
| 围栏外普通轮宿主控制指令 | `<system-reminder>` | Block 1（`kind="round"`）：媒体/附件提醒、自由旁听自判、身份锚点/注入告警、在途任务、聊图模式；Block 2（`kind="style"`）：动态风格与表达干预；以及零出口补跑 `zero_egress_nudge*` |
| 单用途事件/主动帧 | 原模板显式豁免 | `reminder_due*`、`subagent_*_frame`、`ctx_browse_*` |

### 4.2 六条反训练坑规范
1. **中段埋没 → 两段式 XML + 绝对末尾**：由 `src/qq/round-input.ts` 的唯一共享纯函数 `finalizeRoundText` 统一拼装（生产 `src/app/rounds.ts`、`src/fish/prompt-inspect/inspect.ts`、`scripts/e2e-prompt-behavior.ts` 三端共用，消除漂移）。常规护栏一次性包进 `<system-reminder kind="round" [id="${nonce}"]>`；动态风格干预经 `SubmitRoundInput.hostStyleTailLines` 传入并一次性包进绝对末尾的 `<system-reminder kind="style" [id="${nonce}"]>`，吃满 Recency Bias。
2. **方括号同构稀释 → XML 控制标签分频**：移除围栏外普通轮指令的 `[图片提示]` / `[视频提示]` / `[外链提示]` / `[合集提示]` / `[收图提示]` / `[群聊提示]` / `[身份锚点]` / `[在途任务]` / `[聊图测试模式]` / `[宿主提醒]` / `[语音提示]` / `[群聊旁听状态]` 方括号头。删除 `engage_policy_header`，`appendHostTailLine` 遇空 `header` 直接抛错防静默吞掉整段尾注。
3. **白噪音饱和 → 文案瘦身与触发收紧**：
   - `group_self_gate_hint` 压缩至 56 字正向首句（「自由旁听：有人接你话茬、冲你说话或有梗可接就开口；纯群友互聊或没话接输出 `[潜水]`。已发消息或贴表情后勿再输出 `[潜水]`。」）；
   - `round_inline_image_hint` 压缩至 64 字核心护栏；
   - `isMultiTopicShard` 收紧为：去重发言人 ≥2 且（≥2 个不同拍外 `replyIds` / ≥3 人且 ≥4 条 / ≥3 条且跨 ≥120s）。
4. **圆括号降权 → 零圆括号**：围栏外全部普通轮控制指令与 `style_hint_*` / `engage_policy_*` 严禁出现中英文圆括号 `（）()`，词项边界改用 `「…」`。
5. **缺正向微示例 → 给出可模仿正向锚点**：`style_hint_tiny` 保留人格 `tiny_tokens` 正向例词；`style_hint_energy_dry` 采用人格中性情绪线索（「感叹！、笑声或反问？」）；`style_hint_short` 明确「10 字以内」。
6. **堆叠否定与冲突 → 正向单义指令**：`style_hint_dash` 去掉「句号」冲突引导，改为直接逗号/空格断句；`zero_egress_nudge*` 在 `prompt/messages.md` 存纯文本，由代码经 `wrapSystemReminder` 包壳（避免字面 `\n` 泄漏）。

### 4.3 安全、剥图与换页闭环
- **零主 system prompt 变动**：本改造不触碰 `prompt/runtime.md`、`prompt/scenes/*.md`、`prompt/personas/**`、`prompt/conduct/*.md`，日常零前缀缓存损耗（`src/tools/{dispatch_meme_ingest,config,meme_add}/TOOL.md` 同步把悬空的 `[收图提示]` 改为 `收图提醒`）。
- **防伪强化**：`src/channel/prompt-guard.ts` 将 XML 控制标签正则升级为 `system[\w-]*`，中和 `<system-reminder>` / `<system_reminder>` / `<systemreminder>` 与任意大小写/属性变体，同时保留旧方括号防伪兼容。
- **换页剥离**：`src/compact.ts` 的 `stripHostRecallTail` 先整块剥离 `<system-reminder\b[^>]*>[\s\S]*?</system-reminder>`，逐行仅删孤立闭合标签 `</system-reminder>`，未闭合开头残块交由 `HOST_TAIL_STRIP_PREFIXES` 的 `"<system-reminder"` 整段清除，同时保留全部旧方括号前缀兼容存量 `fish.db`。
- **降级剥图隔离**：`stripInlineImageHintOnly` 与 `rewriteInlineHintToLookFallback` 仅操作 `<system-reminder kind="round"...>`（及旧 `[图片提示]` 段落），绝不触碰 `kind="style"`；私聊仅有 `kind="style"` 时仍把 `image_look_hint` 插在任何 `<system-reminder` 之前以守住 Block 2 绝对末尾位置。

## 5. 验收门禁与 80 拍 35k 全上下文回放对照表

固定参数：`gemini` @ `qq:group:659976571`，`zai-coding-cn/glm-5.3-flash`，`--max-beats 80`，`compact.maxTokens = 35000`，`style = { streakOffset: -1, burstBrake: "strict", rhythmCooldownTicks: 2 }`。

> **离线回放优先原则**：绝大多数机制、水位漂移与接茬问题必须在上线前由离线回放暴露（80 拍 35k 全上下文分水位回放 + badcase 场景回归集，含 2026-12-26 09:06–09:08 主动发问隔 GIF 后秒 `[潜水]` 案例）；线上仅做语气微调与新 badcase 采集反哺回放集。

| 指标 | 目标 | 改造前基线（`92c78312`） | 改造后实测（`28a04771`） |
| --- | --- | --- | --- |
| 常规出站条数 / 开口率 | 55% | 38 条 / 41%（🟡） | **47 条 / 48%（🟢）** |
| P50 字数 | 20 | 24（🟢） | 25（🟢） |
| >28 字占比 | 25% | 39%（🟡） | 36%（🟡） |
| 短句占比（≤10 字） | 25% | 16%（🟢） | **2%（🔴）** |
| 极短词占比（≤5 字） | 7% | 8%（🟢） | **2%（🔴）** |
| 评委修辞占比 | 10% | 16%（🟢） | **9%（🟢）** |
| 比喻占比 | 8% | 0%（🟢） | **2%（🟢）** |
| 招牌词占比 | 25% | 42%（🟡） | 36%（🟡） |
| 情绪张力占比 | 25% | 13%（🟡） | **30%（🟢）** |
| 语气词占比 | 30% | 34%（🟢） | 34%（🟢） |
| 多条率 | 25% | 36%（🟡，均 1.36 条） | **28%（🟢，均 1.31 条）** |
| 红绿灯汇总 | — | **6 🟢 / 5 🟡 / 0 🔴** | **7 🟢 / 2 🟡 / 2 🔴** |
| 缓存命中率 | — | 97.4% | **97.8%** |
| 等效费用 / 每拍均价 | — | ¥0.75 / ¥0.0094 | ¥0.84 / ¥0.01 |
| `pi.reset` 摘要残留 `<system-reminder>` / 伪 `[潜水]` | 0 | — | **0 / 0**（2 次换页） |
| 出站元语言泄露 `system-reminder` | 0 | — | **0**（47 条出站） |
| `fish.engage_tick` 结构（`roundBlocks!=1` / 围栏外指令方括号 / `style` 非绝对末尾） | 0 / 0 / 0 | — | **0 / 0 / 0**（80 拍） |

### 5.1 改造后分水位与长度提醒遵循率（只读审计 `var/fish.db`）

| 水位区间 | Ticks | 出站条数 | ≤10 字 | ≤5 字 | >28 字 | `sig` | `energy` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `<15k`（P1） | 1 | 0 | — | — | — | — | — |
| `15k–25k`（P1） | 19 | 15 | 7% | 7% | 27% | 47% | 60% |
| `25k–35k`（P1） | 20 | 11 | 0% | 0% | 36% | **18%** | **45%** |
| `P2+`（换页后） | 40 | 21 | 0% | 0% | 43% | 38% | 43% |

- **`style_hint_tiny` 遵循率**：触发 3 拍 → 开口 1 拍（1 条），**1/1（100%）命中 ≤5 字**（实测 `3` 字）。
- **`style_hint_short` 遵循率**：触发 15 拍 → 开口 9 拍（11 条），**0/11（0%）命中 ≤10 字**（字数分布 `32,25,20,28,32,23,20,29,19,27,34`）。后续可在不回退 `<system-reminder>` 架构的前提下，重点排查/强化 `style_hint_short` 条件式措辞（「若发言压在 10 字以内」）对 `glm-5.3-flash` 的约束力度。
- **保留沙盒路径**：`/var/folders/27/6bnn8n7d4px6s33fvdpns89c0000gn/T/yugang-chatlog-replay-kYgmrs`。

## 6. 明确拒绝的方案与机械回归防线

### 6.1 明确拒绝的方案
- **去掉群消息行 `[m:id]` 标签**：破坏 `docs/decisions/2026-11-04-model-input-templates.md` 权威合同与引用/合集定位，收益为零。
- **把参考数据塞进 `<system-reminder>`**：`[热梗参考]` / `[记忆参考]` / `[手头备选表情包]` 属低权参考数据，混入控制标签会重新稀释控制指令权重。
- **维护 $O(P \times M)$ 的人格×模型提示词矩阵**：维护爆炸，且无法通过 `prompt:inspect` 保持单源一致性。

### 6.2 机械回归防线
- `test/prompt-guard.test.ts`：`system[\w-]*` 防伪、`finalizeRoundText` 双块共享 nonce 与防引用误去重/防 `[记忆参考]` 劫持、围栏外全部普通轮控制指令零方括号/零圆括号/无 `——` 守卫。
- `test/compact.test.ts`：单块/双块/含空行/孤立闭合/未闭合 `<system-reminder>` 剥离与边界内群友手打字面保留。
- `test/style-hint.test.ts`：`wrapSystemReminder`、`appendHostTailLine` 空 header 抛错、`skipLengthHints`、`isMultiTopicShard` 收紧阈值、`engage_policy_header` 零残留与文案反训练坑守卫。
- `test/round-image-strip.test.ts`：双块隔离下的 `stripInlineImageHintOnly` 与 `rewriteInlineHintToLookFallback`（含私聊仅 `kind="style"` 边界）及 `zero_egress_nudge*` 包壳接线守卫。
- `test/model-input-templates.test.ts`：`2026-11-04` 权威模板逐字回归。
