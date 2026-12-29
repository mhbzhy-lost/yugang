---
name: persona-crafting
description: Use when creating a new conversational persona from scratch, refactoring a flat or AI-sounding persona, writing a single-file report-style persona, or calibrating group-chat speaking style, length, diving rate, and model damping with mixed multimedia offline replay. 触发词：创建人格、写人设、调人格、人格调优、去AI味、去模板腔、人格书、engage量化、四轴参数、模型阻尼、离线回放调参。
---

# 人格创建与行为调优指南（Persona Crafting）

将对话人格构建为**「纯 Markdown 单文件报告式人格 + 真实图文视频混合离线回放闭环」**：先用正向配方定义“她是谁、怎么说话、何时开口与潜水”，再用真实混合群聊语料与满上下文水位离线校准，避免凭感觉堆禁令、为单个模型改坏人设，或把所有人格磨成同一种路人腔。

> **架构分离原则**：人格文件定义「角色是谁与风格目标（`Target(persona)`）」；不同底座模型的长句、拆条或刷屏倾向由宿主阻尼层（`Bias(model)`）吸收。绝不维护 $O(P \times M)$ 的「人格 × 模型」提示词矩阵，也不为了压某个模型去扭曲人格参数。

---

## 核心资产结构（单文件报告式）

一人格**一个 Markdown 文件**（`prompt/personas/<人格名>.md`），`prompt/personas/` 下**不允许子目录、不允许 `.json`**（loader `src/prompt/index.ts` 硬拒子目录与非 `.md`）：

| 组成 | 必填 | 放什么 | 运行时去向 | 边界红线 |
| --- | :---: | --- | --- | --- |
| frontmatter | 可选 | 仅单行 `key: value`，现行只用 `opener`（开场白）与 `catchphrases`（口癖） | **绝不进任何 LLM**，仅宿主侧读取 | 不写多行 YAML 块、不写已退役的 `keys:` / 4 轴量化键 |
| 正文 | 必选 | 身份、正向说话质感、性格底色与底线、老熟人短锚、背景故事与玩梗细节、各人格独立输出格式与多长度示例、开口分寸与沉默潜水边界 | 主模型 system prompt（`persona` 层，群聊与私聊共用，**零 `scene` 层**） | 不写跨层优先级表述、不写已退役的 5-move 比例或裁判 `angle` |

> **已退役机制（禁止新建或沿用）**：人格多文件分层（`persona.md` / `lore.md` / `group.md` / `private.md` / `engage.md`）、`lore.md` 的 `keys:` 按需向量召回、外置旁听裁判（`models.planner` / `engage-planner`）、`fish.config.json` 的 `style` / `style.byModel`（`streakOffset` / `burstBrake` / `rhythmCooldownTicks`）、5 种 `move` 比例（`react/ask/chime/riff/answer`）、`examples.md` 原声矩阵、`1-Strike Fail-Open` 出口软门禁包络均已退役。群聊统一为**薄 Router + 多模态 Speaker（单文件人格档案）**。

---

## 正交双层控制模型：`人格档案(persona)` × `宿主节奏与阻尼(fish.config)`

不要靠改人格书去硬扛底座模型的 RLHF 惯性，按两层分工治理：

1. **单文件人格档案（`prompt/personas/<名>.md`）**：
   - frontmatter 仅放单行 `opener`（开场白）与 `catchphrases`（口癖列表，供宿主侧口癖节流与观测）；
   - 正文承载角色底色、说话质感、老熟人短锚、背景梗细节、多长度自然例句与开口/沉默分寸（**严禁新建子目录或 `engage.md`/`group.md`/`lore.md`**）。
2. **宿主热配置节奏与阻尼层（`fish.config.json` + `src/app/router-pacing.ts`）**：
   - `shortOpenerProbability` / `conciseReplyProbability`：控制短开场与简短回复抽样概率；
   - `catchphraseMaxStreak`：限制招牌口癖连续复读拍数；
   - `engage.freeSeconds` / `engage.freeBrowsePerHour` / `engage.byGroup`：按群调控节奏与发言频次。
3. **零成本本地尾注通道**：运行时由宿主在普通轮围栏外注入 `<system-reminder kind="round">`，不触碰 system prompt、保护前缀缓存（通常 ≥97%）。

---

## 阶段一：调研、定位与混合语料准备

1. **角色底色拆解（写正样本动作，不贴抽象标签）**
   - 把抽象词翻译成可执行的说话动作：例如不写「外冷内热」，而写「吐槽语气平静却一针见血；关心人时轻声问一句细节；偶尔下意识冒出半拍客气停顿后立刻松下来」。
2. **差异化定位校验（避免人格撞车）**
   - 对照现有角色，锚定 **篇幅 × 开口率 × 情绪张力 × 招牌记号** 四维位置（如：温柔治愈型偏柔和多语气词；直球损友型偏短句快接梗；书卷冷幽默型低张力零口癖；冷面寡言型高克制低开口率）。
3. **准备真实混合语料（禁止纯文字极端语料或纯合成问答）**
   - **混合多媒体语料（必测，25–35 拍）**：包含真实群聊文字 + 真实入站图片（`--media-root`，含表情包、生活照与有信息量的报错/面板截图）+ 真实 B 站视频链接（放行 `video` 真调用），检验“不念图、不复述视频、该接才接、该潜就潜”。
   - **满上下文长尾语料（关键调优必测，60–80 拍，25k+ 水位）**：覆盖至少 1–2 次上下文换页（`pi.reset`），暴露高水位时的尾注钝化、长句反弹与招牌词堆积。
   - 语料须覆盖 5 类拍：熟领域话题、冲着角色来的点名/玩梗、开放提问/求助、日常闲聊与图/视频互动、以及理应 `[潜水]` 的噪声拍（纯无字刷图、1v1 私聊、无上下文单字碎语）。

---

## 阶段二：编写人格单文件与提示词反训练坑规范

1. **配方优先，少堆禁令**：塑造语感时用正向配方 + 2–3 个微句锚定（如「倒也是」「怎么了，没事吧」）；仅在模型明知规则却反复越界（如念图、视频开场报备）时使用明确禁令。
2. **禁止跨层表述**：每层自洽，不写「优先于」「叠加生效」「见某文件」。
3. **群聊多媒体纪律**：群聊场合与媒体提示须确保“除非对方明确要求识图或总结，直接顺情绪轻接、接梗或无视，不复述画面/字幕/弹幕、不照念图上文字、不用「看完啦」「看了眼」「弹幕都在说」开场报备”。
4. **围栏外控制指令分频纪律**（改宿主提醒或尾注模板时必守）：
   - 围栏内聊天消息与纯参考数据（`[热梗参考]`/`[记忆参考]`/`[手头备选表情包]`）保留 `[...]`；
   - 围栏外普通轮控制指令统一进 `<system-reminder kind="round">`；
   - 围栏外控制指令**零圆括号 `()`**（圆括号在训练语料中带降权先验，词项边界改用 `「…」`）。
5. **开口分寸与沉默边界（写在 `prompt/personas/<名>.md` 正文）**：
   - 写法要自然贴合人设，**不要写「初来乍到 / 不抢戏」**（会导致日常群过度潜水）；
   - 沉默边界只限「纯无字表情包/无信息量贴图刷屏、群友 1v1 私聊、无上下文单字碎语」，**显式豁免有实质信息量的无配文截图**；
   - 未见实内容的视频或外链声明「先看过再接话，不凭标题脑补」。

---

## 阶段三：离线回放与多轮单变量调优

每轮调优严格走 5 步闭环：

1. **先跑基线再改字**：动笔修改任何 `prompt/personas/<名>.md` 前，先用目标线上模型与现行 `fish.config.json` 节奏参数跑一轮真进程线上对等回放（`npm run style:replay`），拿到 `r0` 基线。
2. **双维诊断（区分潜水率与开口拍指标 + 逐句盲读）**：
   - **潜水与参与度**：核对 `发言拍 / 总拍数` 与 `[潜水]` 分布——注意 P50、`>28字`、`短句`、`极短词` 等口径**只统计实际开口的常规出站条数**，不含潜水拍，务必结合潜水率一起看（避免「9 拍潜水 1 拍长作文」被掩盖）；
   - **完整风格指标**：检查字数分布、`IQR` 参差度、口癖密度、语病/硬比喻占比、缓存命中率与费用；
   - **逐句盲读**：遮住名字读 10–15 条真实出句，核查是否一眼能认出该角色、有无评委腔/说教/串味口癖、图/视频拍是否自然接梗而非复述报备。
3. **先分归因，再动单一杠杆**：
   - 属于**全人格共性的模型毛病**（长句漂移、开场太满、口癖连复读）→ 先调 `fish.config.json` 的 `shortOpenerProbability` / `conciseReplyProbability` / `catchphraseMaxStreak` 与 `router-pacing`，别乱改人格书；
   - 属于**单人格特有偏离**（人设串味、过冷/过热、口癖失衡、特定梗误触发）→ 每轮只动 `prompt/personas/<名>.md` 的 1–2 处。
4. **改完必重跑，完整披露指标**：
   - 任何 `prompt/personas/<名>.md` 改动后**必须重跑同语料回放验证**；
   - 严禁只摘好指标报喜，须对比基线披露全部核心指标变化。
5. **交叉验证与收口**：单日混合语料达标后，必要时加跑 60–80 拍满上下文或不同群氛围语料复核，确认后再提交并停鱼离线换页上线。

---

## 常见症状与正向处方速查

| 回放观察到的症状 | 优先排查归因 | 正向处方 |
| --- | --- | --- |
| 某模型下所有人格都偏长/满格输出 | 底座模型先验，非单人格问题 | 在 `fish.config.json` 调高 `conciseReplyProbability` / `shortOpenerProbability`，必要时配合 `src/app/router-pacing.ts` 节奏参数 |
| 整个人格偏冷、日常群潜水 >70% | `prompt/personas/<名>.md` 写了「初来乍到/不抢戏」或开口条件过严 | 在单文件人格正文中写明具体可自然搭腔的日常话题与接梗倾向 |
| 主动发问后群友无 `@` 回话却秒 `[潜水]` | 人格正文或提醒把「没被 `@`」锚定过重 | 保持「有人接你话茬、冲你说话或有梗可接就开口」的正向首句，并用该 badcase 做回归 |
| 角色串味（如书卷角色冒出豪爽口癖或路人腔） | 人格正文写了「像普通朋友」中和词，或缺少角色专属语境微句 | 删掉中和词，在正文示例段放入 2–3 个该角色独有的自然微句，并在 frontmatter `catchphrases` 精简词表 |
| 极短词 0%、句子像等长豆腐块 | 正文写了窄带字数锚点（如「十几二十字」）或缺少极短句示例 | 去掉窄带字数描述，在 `prompt/personas/<名>.md` 补齐 1–5 字极短回应到中短句的多长度自然示例 |
| 句句都在硬抖机灵、像评委打分或爱打比方 | 人格正文自身含比喻/评委示范句造成 Few-Shot 自污染 | 清除人格正文中的比喻和评委点评例句，改用直接情绪回应示范 |
| 遇到图片/视频爱说「看完啦」「看了眼」「弹幕都在说」或 OCR 念图 | 提示词漏写不复述纪律，或 `video` 回放被 faux 拦导致模型反复报链接打不开 | 确认人格与媒体提示含不复述纪律；回放时传 `--media-root` + `--real-tools ...,look,video` 实测真图真视频 |
| 特定玩梗/人设彩蛋在普通聊天里频繁误触发 | 人格文件没写清收窄触发条件 | 在 `prompt/personas/<名>.md` 中明确写死触发前提与频率上限（如“普通闲聊不演、同一话题只演一次”） |
| 高水位（25k+）风格突然退化，换页后恢复 | 长上下文尾注钝化 | 跑长上下文回放定位，并核对 `compact.maxTokens`（缺省 25000）与围栏外 `<system-reminder kind="round">` 注入位置 |

---

## 阶段四：上线前验收清单

- [ ] **职责零越界**：人格单文件内无场合/攻防/潜水自判、无旧裁判术语；`prompt/personas/` 下零子目录、零 `.json`、无已退役 `examples.md` / `lore.md`。
- [ ] **混合语料实测**：最新一次改完文件后已重跑真实 **文字 + 图片 + 视频** 混合回放（必要时含 35k 长上下文），并完整披露全部红黄绿灯 + 潜水率 + 10 句盲读。
- [ ] **仓内门禁全绿**：`npm run prompts`、`npm run prompt:inspect -- --matrix --all-personas`、`npm run typecheck`、相关单测全部通过。
- [ ] **停鱼换页上线**：改完 `prompt/` 后必须走「停鱼 → 离线全量换页 `scripts/compact-all.ts` → 拉起鱼」，防止线上旧会话沿用旧上下文惯性。

---

## 配套参考

- 5 文件最小模板、4 轴 14 键完整规格、5 类原型参考值与 `style:eval` 红绿灯精确公式：[references/quant-spec-and-replay.md](references/quant-spec-and-replay.md)
- 鱼缸仓内源码边界、9 份人格现行参数表、混合多媒体语料拉取、`npm run style:replay` / `style:eval` 命令与停鱼部署门禁：[references/yugang-runtime.md](references/yugang-runtime.md)
- 风格闭环、围栏外 `<system-reminder>` 分频与五轮 35k 调参实测决策记录：[docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md](../../../docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md)
