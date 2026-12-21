# 量化风格资产、滑窗闭环与离线回放参考

本文档为 [SKILL.md](../SKILL.md) 的配套技术参考，详述 `engage.md` 头部 9 键的精确规格、滑窗偏差闭环算法、离线评测红绿灯判据，以及在鱼缸仓库（`yugang`）中的具体执行命令。非鱼缸项目可按同口径移植或直接将 9 键作为人工调参靶表。

---

## 一、五文件最小模板示例（可跨框架复用）

```text
personas/<角色名>/
  persona.md   # 必选：纯人格（身份、正向说话方式、性格底色、老熟人、边界）
  lore.md      # 可选：按需背景词条（## 标题 + keys:，不进 system prompt）
  group.md     # 可选：群聊补丁（口吻篇幅、熟领域、被 @ 应答、## 攻防）
  private.md   # 可选：私聊补丁（一对一距离感、情感互动、篇幅）
  engage.md    # 推荐：头部 9 键量化目标 + 给决策器/Planner 读的开口策略正文
```

### `engage.md` 最小合法写法

```markdown
---
length_p50: 20
long_ratio: 0.25
react_ratio: 0.20
ask_ratio: 0.25
chime_ratio: 0.25
riff_ratio: 0.20
answer_ratio: 0.10
signature_ratio: 0.25
signature_tokens: 抱歉, ……, 您
---

<角色名>的群聊开口倾向（一句话定位与门槛）：
- 熟领域优先接：……
- 冲她来的必接：……
- 日常闲聊自然参与：……
- 沉默只在：纯无字刷图、群友之间一对一私聊、无上下文的单字碎语
- 说话动作与切入：只给极短落脚点，留给主模型按人格自然发挥；日常闲聊在 `react` / `ask` / `chime` / `riff` 间均衡轮换，正经解答选 `answer`
```

---

## 二、头部 9 键精确校验规格（鱼缸 `src/prompt/engage-profile.ts`）

- 必须位于 `engage.md` 顶部首行 `---` 与闭合 `---` 之间，严格单行 `key: value`，允许空行与 `#` 注释；
- 9 个键**必须齐全且不可出现未知键或重复键**，剥离 frontmatter 后正文不得为空；
- 数值约束：
  - `length_p50`：`5..120` 整数（按 Unicode 码点计字数）；
  - `long_ratio` / `*_ratio` / `signature_ratio`：`[0, 1]` 区间小数；
  - `react_ratio + ask_ratio + chime_ratio + riff_ratio + answer_ratio` 之和须为 `1.0`（容差 `±0.011`）；
  - `signature_tokens`：中英文逗号分隔，最多 12 个，`~` 自动归一为 `～` 并去重，可留空（留空时 `signature_ratio` 通常设 `0.00`）。

### 四类典型人格参考档位

| 风格类型 | 参考角色 | `length_p50` | `long_ratio` | `react / ask / chime / riff / answer` | `signature_ratio` | `signature_tokens` |
| --- | --- | ---: | ---: | --- | ---: | --- |
| 温柔哄人型 | 爱莉希雅 | 32 | 0.55 | `0.20 / 0.15 / 0.35 / 0.15 / 0.15` | 0.45 | `♪, ～` |
| 直球损友型 | grok | 16 | 0.18 | `0.25 / 0.15 / 0.20 / 0.35 / 0.05` | 0.35 | `卧槽, 妈的, 草` |
| 傲娇嘴硬型 | 鲸鱼娘 | 15 | 0.15 | `0.30 / 0.20 / 0.25 / 0.20 / 0.05` | 0.30 | `哼, 本鱼` |
| 书卷冷幽默型 | claude | 20 | 0.25 | `0.20 / 0.25 / 0.25 / 0.20 / 0.10` | 0.00–0.25 | *(空 或 `抱歉, ……, 您`)* |

---

## 三、运行时滑窗偏差闭环（`src/engage-policy/style-drift.ts`）

若非鱼缸项目想复刻这套「不靠硬截断、靠软反馈自平衡」机制，核心只有 3 条纯函数判定（只采样常规群聊非 `answer` 的单行首句，保留最新 10 条，冷启动最少 3 条样本才触发）：

1. **动作偏斜（`riffOver`）**：带 `move` 样本 ≥ 3 且 `实际 riff 占比 > riff_ratio + 0.15` → 从 `react / ask / chime` 中按 `目标 - 实际` 降序选前 2 个欠缺动作，作为客观事实喂给上游 Planner，促使下一拍自然换动作；
2. **篇幅漂移（`lengthOver`）**：`实际 >28 字占比 > long_ratio + 0.20` 或 `实测 P50 > length_p50 × 1.5` → 仅当本拍 `move ∈ {react, ask, chime}` 时，给主模型追加一行温和平缓的篇幅提示（引导控制在 `length_p50` 上下或拆条）；**`answer` 与 `riff` 轮豁免**，保证正经解答与大梗能说透；
3. **招牌词保护与限流（`signatureOver`）**：
   - 未超标时：出口句式防重复检查（`style-hint`）对 `signature_tokens` 放行，避免人格口癖刚连用 2 次就被误杀；
   - `实际命中占比 > signature_ratio + 0.15` 且最新一条也命中时：撤销白名单并提示本句自然换说法，防止口癖刷屏。

---

## 四、离线红绿灯评测标准（`scripts/style-eval.ts`）

| 指标 | 🟢 绿灯 | 🟡 黄灯 | 🔴 红灯 |
| --- | --- | --- | --- |
| P50 字数 | `|实测 - 目标| ≤ max(6, 目标 × 0.35)` | 超出绿灯但在 `max(12, 目标 × 0.70)` 内 | 更偏离 |
| `>28` 字占比 | `|实测 - 目标| ≤ 0.12` | `≤ 0.24` | `> 0.24` |
| 各 `move` 占比 | `|实测 - 目标| ≤ 0.10` | `≤ 0.20` | `> 0.20` |
| 招牌词占比 | `|实测 - 目标| ≤ 0.10` | `≤ 0.20` | `> 0.20` |

---

## 五、鱼缸仓库实操命令速查

### 1. 准备多场景真实语料与试跑检查

```bash
# 查看离线回放全部参数
node scripts/style-replay.ts --help

# 不调模型试跑：核对提取拍数、首尾拍样本与加载到的 9 键目标
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 20 --dry-run
```

### 2. 跑真实模型离线回放（纯内存，不碰 `var/fish.db`、不发 QQ）

```bash
# 建议先配齐本地 config/models.json 的 main 与 planner（与生产模型一致）
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 20 \
  --exclude-from "大肥鱼|怀特|阿蓝|能工智人|鲸鲸" \
  --out /tmp/claude-r1.md
```

### 3. 评测线上近 N 天真实表现

```bash
# 本地或容器内只读扫描 chatlog + planner-log 输出红绿灯表
npm run style:eval -- --days 2
npm run style:eval -- --days 7 --group 659976571 --persona 鲸鱼娘
```

### 4. 上线前静态门禁

```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
node --test test/prompts.test.ts test/engage-profile.test.ts test/prompt-inspect.test.ts
npm test
```
