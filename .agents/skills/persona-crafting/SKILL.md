---
name: persona-crafting
description: Use when creating a new conversational persona from scratch, refactoring a flat or AI-sounding persona, separating persona, lore, scene, and engagement layers, or calibrating group-chat speaking style, length, diving rate, and model damping with mixed multimedia offline replay. 触发词：创建人格、写人设、调人格、人格调优、去AI味、去模板腔、人格书、engage量化、四轴参数、模型阻尼、离线回放调参。
---

# 人格创建与行为调优指南（Persona Crafting）

将对话人格构建为**「纯 Markdown 五文件分层 + 人格 4 轴目标 × 模型 3 参数正交阻尼 + 真实图文视频混合离线回放闭环」**：先用正向配方定义“她是谁、怎么说话、何时开口与潜水”，再用真实混合群聊语料与满上下文水位离线校准，避免凭感觉堆禁令、为单个模型改坏人设，或把所有人格磨成同一种路人腔。

> **架构分离原则**：人格文件定义「角色是谁与风格目标（`Target(persona)`）」；不同底座模型的长句、拆条或刷屏倾向由宿主阻尼层（`Bias(model)`）吸收。绝不维护 $O(P \times M)$ 的「人格 × 模型」提示词矩阵，也不为了压某个模型去扭曲人格参数。

---

## 核心资产结构（5 文件分层）

一人格一独立目录（`prompt/personas/<人格名>/`），全部为纯 Markdown（**禁止**目录内放 `.json`）：

| 文件 | 必填 | 放什么 | 运行时去向 | 边界红线 |
| --- | :---: | --- | --- | --- |
| `persona.md` | 必选 | 纯人格：顶部可选 `opener:` frontmatter、身份、正向说话质感、性格底色与底线、老熟人短锚、边界 | 主模型 system prompt（`persona` 层） | 绝不写群聊字数、攻防或是否潜水规则 |
| `lore.md` | 可选 | 较长背景故事、来历、战绩、外形与玩梗细节 | 剥离 frontmatter / 遗留 `keys:` 后，**直接紧跟 `persona.md` 并入 `persona` 层** | 仅作后台底色，声明“没人提不主动背设定”；**不再做按需向量召回** |
| `group.md` | 可选 | 群聊场合补丁：群聊口吻与篇幅习惯、被 `@` 应答、`## 攻防` | 群聊 system prompt（`scene` 层） | 不写与 `persona.md` 互相转指或「优先于」的跨层表述 |
| `private.md` | 可选 | 私聊场合补丁：一对一距离感、情感互动与篇幅差异 | 私聊 system prompt（`scene` 层） | 不带 `opener` frontmatter |
| `engage.md` | 推荐 | **正文**：开口分寸、熟领域、必接信号、沉默潜水边界；**头部 frontmatter**：4 轴 11 项离线观测目标 + `streak_limit` / `signature_tokens` / `tiny_tokens` | **正文**并入群聊 `scene` 层（**私聊绝不拼入**）；**frontmatter 绝不进任何 LLM**，仅喂本地 `style-hint` 与离线评测 | 沉默边界必须豁免有实质信息量的无配文截图（报错/面板/聊天记录）；**不再写已退役的 5-move 比例或裁判 `angle`** |

> **已退役机制（禁止新建或沿用）**：外置旁听裁判（`models.planner` / `engage-planner`）、5 种 `move` 比例（`react/ask/chime/riff/answer`）、`examples.md` 原声矩阵、`1-Strike Fail-Open` 出口软门禁包络、`lore.md` 的 `keys:` 按需向量召回均已退役。群聊统一为**单跳窗口 + 主模型自判 `[潜水]`**。

---

## 正交双层控制模型：`Target(persona)` × `Bias(model)`

不要靠改人格书去硬扛底座模型的 RLHF 惯性，按两层分工治理：

1. **人格目标层 `Target(persona)`（`engage.md` frontmatter）**：定义角色 4 轴风格目标——
   - **篇幅与节奏轴**：`length_p50`、`long_ratio`（>28 字）、`short_ratio`（≤10 字）、`tiny_ratio`（≤5 字）、`multi_msg_ratio`（单轮拆发 ≥2 条）
   - **语病上限轴（单向）**：`rhetoric_ratio`（评委腔/鱼八股）、`metaphor_ratio`（硬造比喻/设喻）
   - **语气与辨识度轴**：`signature_ratio` + `signature_tokens`、`energy_ratio`（显性情绪张力）、`particle_ratio`（软语气词/尾音）、`tiny_tokens`（1–5 字极短拍口癖例词）
   - **参与度轴**：`speak_rate`（自由拍开口率）、`streak_limit`（连续发言耐受拍数，1..10）
2. **模型阻尼层 `Bias(model)`（宿主 `style` / `style.byModel`）**：仅用 3 个正交参数适配不同模型——
   - `streakOffset`（`-3..5`，叠加到人格 `streak_limit`）
   - `burstBrake`（`off | normal | strict`，拆条反向刹车强度）
   - `rhythmCooldownTicks`（`0..10`，主动节奏尾注冷却拍数；**切勿设 0**，过密会稀释尾注权重）
3. **零成本本地尾注通道**：运行时由本地规则检测连发、超长、招牌词集中、情绪/短句干涸与连说，在普通轮绝对末尾输出 `<system-reminder kind="style">`，不触碰 system prompt、保护前缀缓存（通常 ≥97%）。

---

## 阶段一：调研、定位与混合语料准备

1. **角色底色拆解（写正样本动作，不贴抽象标签）**
   - 把抽象词翻译成可执行的说话动作：例如不写「外冷内热」，而写「吐槽语气平静却一针见血；关心人时轻声问一句细节；偶尔下意识冒出半拍客气停顿后立刻松下来」。
2. **差异化定位校验（避免人格撞车）**
   - 对照现有角色，锚定 **篇幅 × 开口率 × 情绪张力 × 招牌记号** 四维位置（如：温柔治愈型 P50 22 / 开口 60% / 高语气词；直球损友型 P50 16 / 开口 60% / 粗口癖；书卷冷幽默型 P50 20 / 开口 40% / 低张力零口癖；冷面寡言型 P50 18 / 开口 25% / `streak_limit: 1`）。
3. **准备真实混合语料（禁止纯文字极端语料或纯合成问答）**
   - **混合多媒体语料（必测，25–35 拍）**：包含真实群聊文字 + 真实入站图片（`--media-root`，含表情包、生活照与有信息量的报错/面板截图）+ 真实 B 站视频链接（放行 `video` 真调用），检验“不念图、不复述视频、该接才接、该潜就潜”。
   - **满上下文长尾语料（关键调优必测，60–80 拍，35k 水位）**：覆盖至少 1–2 次上下文换页（`pi.reset`），暴露 25k–35k 高水位时的尾注钝化、长句反弹与招牌词堆积。
   - 语料须覆盖 5 类拍：熟领域话题、冲着角色来的点名/玩梗、开放提问/求助、日常闲聊与图/视频互动、以及理应 `[潜水]` 的噪声拍（纯无字刷图、1v1 私聊、无上下文单字碎语）。

---

## 阶段二：编写 5 文件与提示词反训练坑规范

1. **配方优先，少堆禁令**：塑造语感时用正向配方 + 2–3 个微句锚定（如「倒也是」「怎么了，没事吧」）；仅在模型明知规则却反复越界（如念图、视频开场报备）时使用明确禁令。
2. **禁止跨层表述**：每层自洽，不写「优先于」「叠加生效」「见某文件」。
3. **群聊多媒体纪律**：群聊场合与媒体提示须确保“除非对方明确要求识图或总结，直接顺情绪轻接、接梗或无视，不复述画面/字幕/弹幕、不照念图上文字、不用「看完啦」「看了眼」「弹幕都在说」开场报备”。
4. **围栏外控制指令分频纪律**（改宿主提醒或尾注模板时必守）：
   - 围栏内聊天消息与纯参考数据（`[热梗参考]`/`[记忆参考]`/`[手头备选表情包]`）保留 `[...]`；
   - 围栏外普通轮控制指令统一进 `<system-reminder kind="round">`，动态风格尾注置绝对末尾 `<system-reminder kind="style">`；
   - 围栏外控制指令**零圆括号 `()`**（圆括号在训练语料中带降权先验，词项边界改用 `「…」`）。
5. **`engage.md` 写作要点**：
   - 正文给主模型直接当群聊「开口分寸」读，写法要自然贴合人设，**不要写「初来乍到 / 不抢戏」**（会导致日常群过度潜水）；
   - 沉默边界只限「纯无字表情包/无信息量贴图刷屏、群友 1v1 私聊、无上下文单字碎语」，**显式豁免有实质信息量的无配文截图**；
   - 未见实内容的视频或外链声明「先看过再接话，不凭标题脑补」。

---

## 阶段三：离线回放与多轮单变量调优

每轮调优严格走 5 步闭环：

1. **先跑基线再改字**：动笔修改任何人格文件前，先用目标线上模型（如 `zai-coding-cn/glm-5.3-flash`）与对应 `style.byModel` 阻尼参数跑一轮真进程线上对等回放，拿到 `r0` 基线。
2. **双维诊断（区分潜水率与开口拍指标 + 逐句盲读）**：
   - **潜水与参与度**：核对 `发言拍 / 总拍数` 与 `[潜水]` 分布——注意 P50、`>28字`、`短句`、`极短词` 等口径**只统计实际开口的常规出站条数**，不含潜水拍，务必结合潜水率一起看（避免「9 拍潜水 1 拍长作文」被掩盖）；
   - **完整红绿灯表**：检查 4 轴全部 11 项红黄绿灯 + `IQR` 参差度 + 缓存命中率 + 费用；
   - **逐句盲读**：遮住名字读 10–15 条真实出句，核查是否一眼能认出该角色、有无评委腔/说教/串味口癖、图/视频拍是否自然接梗而非复述报备。
3. **先分归因，再动单一杠杆**：
   - 属于**全人格共性的模型毛病**（长句漂移、连发刷屏、连说停不下来）→ 先调 `style.byModel` 三参数，别乱改人格书；
   - 属于**单人格特有偏离**（人设串味、过冷/过热、口癖失衡、特定梗误触发）→ 每轮只动 1–2 处对应人格文件。
4. **改完必重跑，完整披露红黄绿灯**：
   - 任何 `persona.md` / `group.md` / `engage.md` 改动后**必须重跑同语料回放验证**；
   - 严禁看到红灯后直接放宽 `engage.md` 目标线而不重跑，严禁只摘绿灯报喜。
5. **交叉验证与收口**：单日混合语料达标后，必要时加跑 60–80 拍 35k 满上下文或不同群氛围语料复核，确认后再提交并停鱼离线换页上线。

---

## 常见症状与正向处方速查

| 回放观察到的症状 | 优先排查归因 | 正向处方 |
| --- | --- | --- |
| 某模型下所有人格都偏长/连发刷屏 | 底座模型先验，非单人格问题 | 在 `fish.config.json` `style.byModel` 调 `burstBrake: "strict"`、`streakOffset: -1`、`rhythmCooldownTicks: 2`（切勿 `cd=0`） |
| 整个人格偏冷、日常群潜水 >70% | `engage.md` 写了「初来乍到/不抢戏」或 `speak_rate` / `streak_limit` 过低 | 在 `engage.md` 写明具体可自然搭腔的日常话题；必要时提高 `streak_limit` |
| 主动发问后群友无 `@` 回话却秒 `[潜水]` | `engage.md` 或提醒把「没被 `@`」锚定过重 | 保持「有人接你话茬、冲你说话或有梗可接就开口」的正向首句，并用该 badcase 做回归 |
| 角色串味（如书卷角色冒出豪爽口癖或路人腔） | `persona.md` 写了「像普通朋友」中和词，或缺少角色专属语境微句 | 删掉中和词，在 `## 怎么说话` 放入 2–3 个该角色独有的自然微句与 `tiny_tokens` |
| 极短词 0%、句子像等长豆腐块 | `group.md` 写了窄带字数锚点（如「十几二十字」），或 `tiny_tokens` 留空/不自然 | 去掉 `group.md` 窄带字数描述；在 `engage.md` 配齐 5 个贴合角色语感的 1–5 字 `tiny_tokens` |
| 句句都在硬抖机灵、像评委打分或爱打比方 | `persona.md` / `group.md` 自身含比喻示范句造成 Few-Shot 自污染，或 `rhetoric_ratio` / `metaphor_ratio` 偏宽 | 清除 `persona.md` / `group.md` 中的比喻和评委点评例句；在 `engage.md` 压紧 `rhetoric_ratio` / `metaphor_ratio` |
| 遇到图片/视频爱说「看完啦」「看了眼」「弹幕都在说」或 OCR 念图 | 提示词漏写不复述纪律，或 `video` 回放被 faux 拦导致模型反复报链接打不开 | 确认 `group.md` / 媒体提示含不复述纪律；回放时传 `--media-root` + `--real-tools ...,look,video` 实测真图真视频 |
| 特定玩梗/人设彩蛋在普通聊天里频繁误触发 | `lore.md` 或 `persona.md` 没写清收窄触发条件 | 在 `lore.md` 明确写死触发前提与频率上限（如“普通闲聊不演、同一话题只演一次”） |
| 高水位（25k–35k）风格突然退化，换页后恢复 | 长上下文尾注钝化 | 跑 60–80 拍 35k 回放定位；确认动态尾注位于绝对末尾 `<system-reminder kind="style">` 且无圆括号稀释 |

---

## 阶段四：上线前验收清单

- [ ] **职责零越界**：`persona.md` 无场合/攻防/潜水自判；`engage.md` 正文无旧裁判术语且私聊不拼入；目录内零 `.json`、无已退役 `examples.md`。
- [ ] **混合语料实测**：最新一次改完文件后已重跑真实 **文字 + 图片 + 视频** 混合回放（必要时含 35k 长上下文），并完整披露全部红黄绿灯 + 潜水率 + 10 句盲读。
- [ ] **仓内门禁全绿**：`npm run prompts`、`npm run prompt:inspect -- --matrix --all-personas`、`npm run typecheck`、相关单测全部通过。
- [ ] **停鱼换页上线**：改完 `prompt/` 后必须走「停鱼 → 离线全量换页 `scripts/compact-all.ts` → 拉起鱼」，防止线上旧会话沿用旧上下文惯性。

---

## 配套参考

- 5 文件最小模板、4 轴 14 键完整规格、5 类原型参考值与 `style:eval` 红绿灯精确公式：[references/quant-spec-and-replay.md](references/quant-spec-and-replay.md)
- 鱼缸仓内源码边界、9 份人格现行参数表、混合多媒体语料拉取、`npm run style:replay` / `style:eval` 命令与停鱼部署门禁：[references/yugang-runtime.md](references/yugang-runtime.md)
- 风格闭环、围栏外 `<system-reminder>` 分频与五轮 35k 调参实测决策记录：[docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md](../../../docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md)
