# 量化规格、双层阻尼闭环与红绿灯评测参考

本文档为 [SKILL.md](../SKILL.md) 的规格配套，定义 5 文件最小模板、`engage.md` 4 轴 14 键解析契约、`Target(persona) × Bias(model)` 运行时闭环，以及离线红绿灯精确阈值。

---

## 一、五文件最小模板

```text
prompt/personas/<人格名>/
  persona.md   # 必选：纯人格（可选 opener frontmatter、身份、正向说话方式、性格底色、老熟人、边界）
  lore.md      # 可选：较长背景故事、战绩、外形与玩梗细节（剥离遗留 keys: 后直接并入 persona 层）
  group.md     # 可选：群聊场合补丁（口吻篇幅、被 @ 应答、## 攻防）
  private.md   # 可选：私聊场合补丁（一对一距离感、情感互动与篇幅差异）
  engage.md    # 推荐：头部 4 轴量化 frontmatter（不进 LLM）+ 正文群聊开口分寸（并入群聊 scene 层，私聊不拼）
```

> 不再新建 `examples.md`（已退役）；`lore.md` 不再需要 `keys:` 触发词行（如有历史残留，加载器会自动剥离）。

### `engage.md` 最小合法写法

```markdown
---
length_p50: 20
long_ratio: 0.22
short_ratio: 0.25
tiny_ratio: 0.06
multi_msg_ratio: 0.20
rhetoric_ratio: 0.12
metaphor_ratio: 0.08
signature_ratio: 0.00
energy_ratio: 0.08
particle_ratio: 0.12
speak_rate: 0.40
streak_limit: 2
signature_tokens:
tiny_tokens: 确实, 慢着, 不太像, 懂了, 倒也是
---

<人格名>的群聊开口分寸（一句话定位与门槛）：
- 熟领域优先接：……
- 冲她来的必接：……
- 日常闲聊自然参与：……
- 安静潜水只在：纯无字表情包或没信息量的贴图刷屏（报错截图、面板、聊天记录这类有实质信息量的截图不算，看到内容就照常接）、群友之间一对一私聊、或没有上下文的单字碎语
- 未见实内容的视频或外链别编细节，先看过再接话
```

---

## 二、`engage.md` 头部 4 轴 14 键规格

位于 `engage.md` 首行 `---` 与闭合 `---` 之间，单行 `key: value`（允许空行与 `#` 注释；由 `src/prompt/engage-profile.ts` 解析，**绝不进入任何 LLM prompt**）。历史遗留的 `react_ratio` / `ask_ratio` / `chime_ratio` / `riff_ratio` / `answer_ratio` 等未知键会被宽容忽略，新写或翻新人格一律不再写入。

| 轴 | 键名 | 合法范围 | 用途（离线评测 / 本地 `style-hint`） |
| --- | --- | --- | --- |
| **篇幅与节奏** | `length_p50` | `5..120` 整数（Unicode 码点） | 常规闲聊字数中位数目标 |
| **篇幅与节奏** | `long_ratio` | `[0, 1]` 小数 | 常规闲聊 >28 字（`LONG_MSG_THRESHOLD_CHARS`）占比目标 |
| **篇幅与节奏** | `short_ratio` | `[0, 1]` 小数 | ≤10 字（`SHORT_MSG_THRESHOLD_CHARS`）短句占比目标 |
| **篇幅与节奏** | `tiny_ratio` | `[0, 1]` 小数 | ≤5 字（`TINY_MSG_THRESHOLD_CHARS`）极短词/单标点占比目标 |
| **篇幅与节奏** | `multi_msg_ratio` | `[0, 1]` 小数（兼容别名 `multi_ratio`） | 单轮拆发 ≥2 条消息的轮次占比目标（仅统计 `spokeCount ≥ 1` 的发言拍，不含纯 `react` / 潜水拍） |
| **语病上限** | `rhetoric_ratio` | `[0, 1]` 小数（单向） | 评委修辞/鱼八股四子项（引号拎原词、`这+名词`指点、强行明喻、分段句首复读）占比上限 |
| **语病上限** | `metaphor_ratio` | `[0, 1]` 小数（单向） | 硬造比喻/对仗设喻/套路暗喻占比上限 |
| **语气与辨识** | `signature_ratio` | `[0, 1]` 小数 | 招牌口癖命中占比目标（靠语感不靠口癖可设 `0.00`） |
| **语气与辨识** | `signature_tokens` | 逗号分隔，≤12 项（可留空） | 招牌词表（`～`/`~` 归一、英文不区分大小写）；喂给 `style-hint` 做高频限流与防误杀 |
| **语气与辨识** | `energy_ratio` | `[0, 1]` 小数 | 显性情绪张力占比目标（感叹号、连问号、笑声词、颜文字/emoji 等；不含普通单问号） |
| **语气与辨识** | `particle_ratio` | `[0, 1]` 小数 | 软语气词/尾音占比目标（`呀/啦/咯/捏/嗷/呐/嘛/哦/哟/诶/欸/♪/～` 等，剔除非语气实词） |
| **语气与辨识** | `tiny_tokens` | 逗号分隔，≤12 项（可留空） | 1–5 字极短拍口癖例词（如 `确实, 慢着, 倒也是`），供 `style_hint_tiny` 按人格渲染正向微示例 |
| **参与度** | `speak_rate` | `[0, 1]` 小数 | 自由拍开口率目标（`spokeBeats / totalBeats`） |
| **参与度** | `streak_limit` | `1..10` 整数（缺省 `3`） | 连续开口耐受拍数上限；运行时叠加模型阻尼 `streakOffset` 后触发连说软刹 |

> 校验铁律：空文档、缺闭合 `---`、剥离后正文为空、重复键、数值越界、或 `signature_tokens` / `tiny_tokens` 超过 12 个时启动即抛错。

### 五类性格原型参数参考

| 性格原型 | `length_p50` | `long / short / tiny` | `multi` | `energy / particle` | `speak_rate` / `streak` | `signature_ratio` |
| --- | ---: | --- | ---: | --- | --- | ---: |
| 温柔治愈型（如爱莉希雅） | 22 | `0.30 / 0.20 / 0.06` | 0.22 | `0.30 / 0.40` | `0.60` / `3` | 0.35 |
| 元气俏皮型（如 gemini） | 20 | `0.25 / 0.25 / 0.07` | 0.25 | `0.25 / 0.30` | `0.55` / `3` | 0.25 |
| 直球损友型（如 grok） | 16 | `0.18 / 0.32 / 0.08` | 0.25 | `0.25 / 0.15` | `0.60` / `3` | 0.28 |
| 书卷冷幽默型（如 claude） | 20 | `0.22 / 0.25 / 0.06` | 0.20 | `0.08 / 0.12` | `0.40` / `2` | 0.00 |
| 冷面寡言型（如凯尔希） | 18 | `0.30 / 0.25 / 0.08` | 0.10 | `0.03 / 0.05` | `0.25` / `1` | 0.00 |

---

## 三、运行时正交阻尼与 `<system-reminder>` 尾注闭环

1. **模型阻尼三参数（`fish.config.json` 的 `style` / `style.byModel`）**
   - `streakOffset`（`-3..5`，缺省 `0`）：`effectiveStreakLimit = clamp(persona.streak_limit + streakOffset, 1, 10)`；连说触顶后触发 `style_hint_streak_brake`（且短路表情/语音提醒，防止同轮互相打架）。
   - `burstBrake`（`off | normal | strict`，缺省 `normal`）：控制拆条反向刹车 `style_hint_single` 的敏感度。
   - `rhythmCooldownTicks`（`0..10`，缺省 `2`）：主动节奏提醒（`style_hint_short` / `style_hint_tiny` / `style_hint_energy_dry` 等）的跨拍冷却拍数；抑制型刹车（`style_hint_single` / `style_hint_signature`）遵循“同拍不连刹，出现新违规拍立即复刹”。
2. **两段式围栏外指令位置**
   - Block 1（`<system-reminder kind="round" [id="${nonce}"]>`）：媒体/附件提醒、自由旁听自判、身份锚点/注入告警、在途任务；
   - Block 2（`<system-reminder kind="style" [id="${nonce}"]>`）：动态风格尾注，**固定处于整条输入的绝对末尾**，吃满 Recency Bias；
   - `@` 必答轮自动豁免连说软刹与短句/极短词压缩（`skipLengthHints: true`），避免把认真提问硬压成 5 字。
3. **存在感与潜水统计不变量**
   - `react` 贴表情计入存在感，不计入 `spokeCount`（不虚高多条率与发言率）；
   - 同轮已 `say_*` 或 `react` 后附带输出的 `[潜水]` 不入史、不计潜水拍。

---

## 四、离线红绿灯精确阈值（与 `scripts/style-eval.ts` 同源）

> 口径说明：常规出站样本排除 `/` 命令回执、`pos:`/`neg:` 直通词、带 `http(s)://` 链接的播报和空文本；**不包含潜水拍**，因此评测时必须把 `speak_rate`（及潜水率）与长度指标一起看。

| 指标 | 🟢 绿灯 | 🟡 黄灯 | 🔴 红灯 |
| --- | --- | --- | --- |
| P50 字数 | `\|实测 - 目标\| ≤ max(3, round(目标 × 0.30))` | `≤ max(6, round(目标 × 0.60))` | 更偏离 |
| `>28` 字占比（`long_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| `≤10` 字短句占比（`short_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| `≤5` 字极短词占比（`tiny_ratio`，非对称） | `目标 ≤ 实测 ≤ 目标 + 0.12` | `[目标 × 0.5, 目标)` 或 `(目标 + 0.12, 目标 + 0.22]` | `0%`、`< 目标 × 0.5` 或 `> 目标 + 0.22` |
| 单轮多条率（`multi_msg_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 评委修辞占比（`rhetoric_ratio`，单向） | `实测 - 目标 ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 比喻占比（`metaphor_ratio`，单向紧门限） | `实测 - 目标 ≤ 0.05` | `≤ 0.12` | `> 0.12` |
| 招牌词占比（`signature_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 情绪张力占比（`energy_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 软语气词占比（`particle_ratio`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 自由拍开口率（`speak_rate`） | `\|实测 - 目标\| ≤ 0.10` | `≤ 0.20` | `> 0.20` |

> 纯观测指标（无红绿灯目标）：字数参差度 `IQR = (p75 - p25) / p50`、0 标点占比、逗号占比、单段占比、非文字表达率（`(say_meme + say_voice + react) / spokeBeats`）。
