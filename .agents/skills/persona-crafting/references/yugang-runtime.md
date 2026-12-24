# 鱼缸（yugang）专属接入、实测基线、命令与上线门禁参考

> 本文档**仅适用于鱼缸（`yugang`）仓库**。脱离鱼缸使用时无需阅读本文件，仅遵循 [../SKILL.md](../SKILL.md) 与 [quant-spec-and-replay.md](quant-spec-and-replay.md) 即可；在鱼缸仓库内创建或调优人格时，必须结合本文档执行。

---

## 一、术语映射与仓内源码边界

| 通用文档术语 | 鱼缸仓内对应概念 / 实现 | 关键路径与约束 |
| --- | --- | --- |
| 聊天日志 | **原话簿**（按本地时区切日） | `var/chatlog/<YYYY-MM-DD>/qq_group_<群号>.jsonl` |
| 上游决策器 / Planner | **群聊旁听裁判**（`engage.policy: "planner"`） | `agents/engage-planner/{system.md,tool.json}` + `src/engage-policy/`；独立角色 `models.planner`，绝不偷跑 `main` |
| 是否开口的自判套话 | **开拍自判套话** | `prompt/scenes/group.md` 与 `personas/*/group.md` 严禁写「不必每条都回 / 沉默是默认」；`engage.md` 绝不进主鱼任何 system section |
| 9 必填 + 5 正交可选键解析与强校验 | `parseEngageDoc` / `personaStyleProfileOf` | `src/prompt/engage-profile.ts` + `src/prompt/index.ts`；缺必填键、未知键、重复键、5 动作之和不为 1、`tiny_ratio > short_ratio`、或 `short_ratio/tiny_ratio + long_ratio > 1` 直接拒启；可选 `tiny_ratio`（≤5 字极短词）、`rhetoric_ratio`（评委腔上限）与 `metaphor_ratio`（比喻/设喻上限） |
| 二维原声样板库 | `parsePersonaExamples` / `pickVoiceExamples` / `personaExamplesOf` | `src/prompt/examples.ts` + `src/prompt/index.ts`；`ALLOWED_PERSONA_FILES` 含 `examples.md`，启动强校验、绝不进主鱼 system section，自由拍经 FIFO 去重环轮换抽 ≤2 条进尾注 |
| 鱼八股、三家族比喻与照抄检测 | `detectFishEightLegged` / `detectForcedMetaphor` / `isParrotingExample` | `src/egress/rhetoric.ts`；评委腔四特征与三家族比喻（`explicit_simile` 通用明喻 / `analogy_frame` 对仗设喻 / `domain_metaphor` 技术×厨房战场套路暗喻，前置豁免「好像/像这种/头像/燃尽/背锅」）唯一事实源 |
| 出口单次软门禁包络 | `validateStyleEnvelope` / `RoundTrigger.styleEnvelope` | `src/egress/style-envelope.ts` + `src/tools/say-shared.ts` + `src/tools/say_words/tool.ts`；1-Strike Fail-Open、不扣 `SAY_ROUND_LIMIT`、私聊/`@` 必答轮与硬安全校验豁免（自由拍 `warm` 档亦受 `blockMetaphor` 约束）；`src/app/rounds.ts` 的 `triggerOf` 透传并合并 `skippedBacklog` 后的完整 `fresh` 原文刷进 `peerTexts` |
| 零数字执行器与精简尾注闭环 | `computeAllowedPlannerMoves` / `scheduleBeatStylePlan` / `renderPlannerGuidance` | `src/engage-policy/style-drift.ts` + `src/engage-policy/guidance.ts`；动态克隆裁剪 `move.enum`，拍前尾注精简至 ~70–100 字无冲突电报信号（`move_*` 剥离拆条/表情包重复套话，`slot=tiny` 在有 `targetMsgId` 时自动省掉 `angle`） |
| 招牌词防误杀 | `detectStyleHint` 白名单豁免 | `src/egress/style-hint.ts` + `src/app/rounds.ts`（经 `engagePolicy.allowedSignatureTokens` 放行预算内招牌词） |
| 按需背景词条 | `[人设参考]` 混合召回 | `prompt/personas/<名>/lore.md`（`keys:` 规则优先 + 单人 burst/私聊 `models.embedding` 语义兜底，独立缓存 `var/persona-lore-vectors.json`，摘要/抽取/换页/防注入四处隔离） |
| 刷新存量会话上下文 | **离线全量换页** | `scripts/compact-all.ts`（停鱼后在一次性容器执行，严禁双进程写 `var/fish.db`） |
| 裁判能看到什么 | **裁判媒体可见面两档** | `src/engage-policy/planner-agent.ts`：可见可当事实 = `[图片#N inbound/…]` 本拍缩略图（`[本拍附图]` 段，≤ 3 张、GIF ≤ 2 帧，仅 `models.planner` 有识图候选时附、独立 5s 准备超时）+ 行尾 `[引用原文] 谁：「…」`；不可见 = 裸 `[图片 …]`、`[视频 …]`、`[转发合集]`、外链正文 |
| 拍末尾静默防硬切 | `engage-next` 尾静默结算 | `src/channel/engage-next.ts`：满 `freeSeconds` 时若最近 `min(8s, 拍长/3)` 内刚收到消息则顺延等静默再切拍（把「先发图、几秒后补配文」留在同一拍），自满拍起最多顺延 `min(20s, 拍长)`；判据用状态机 `now()` 记的 `lastCollectAt`，不读 `message.at` |
| 离线回放 / 红绿灯评测 | `npm run replay`（`style:replay`）/ `style:eval` | `scripts/itbed/replay.ts`（统一真进程线上对等回放）/ `scripts/style-eval.ts`（只读评测 `chatlog`） |

### 仓内硬约束（守卫测试直接拦截）
- `prompt/`（含子目录）**严禁出现任何 `.json`**；
- **`persona.md` 瘦身硬上限 ≤ 1900 字**（`test/prompts.test.ts` 动静分离守卫，超出直接报错；厚重家史、战绩、外形穿搭须拆入 `lore.md`）；
- 每人一目录 `prompt/personas/<人格名>/`（默认人格在 `prompt/personas/默认/`），`persona.md` 必选，`lore.md` / `group.md` / `private.md` / `engage.md` / `examples.md` 可选，孤儿目录、平铺旧文件、未知文件、空正文均拒启；
- 改完任何 9 键数值，**必须同步更新 `test/engage-profile.test.ts` 的 9 份人格规格断言表**；未获用户拍板定稿前，暂不把该角色写入本文件第 2 节并标「已锁定」；
- 改 `prompt/personas/<名>/group.md` 时注意 `test/prompts.test.ts` 的既有锚点断言（例如 `claude/group.md` 的 `/压住话痨本能/`），改完务必跑守卫单测。

---

## 二、仓内真实基线与主力人格定位（实测沉淀）

### 1. 14 天线上真人群友 vs 旧鱼基线（macmini 实测）
- **纯真人群友**（11,043 条，剔除 `大肥鱼/怀特/阿蓝/能工智人`）：P50 **9 字**（P90 = 25 字）、0 标点 **74.7%**、单句 **81.0%**、含逗号 **17.0%**、单条消息结束 **76.1%**；
- **旧版鱼缸**（1,828 条）：P50 **42 字**（P25 = 33 字，连四分位都高于真人 P90）、0 标点 **0.3%**、含逗号 **99.1%**、3+ 子句 **86.9%**；
- **关键洞察**：群里其它 15–17 字短机器人仍一眼 AI，根因不在字数，而在 **① 句句都是 `A，B` 完整锐评/抖机灵、零平实 `chime`/`ask`；② 复述眼前画面；③ 旁观评委站位而非参与者；④ 口癖高频刷屏**。
- **两群 56 天 103,846 条原话簿的鱼八股实证锚点**：① **IQR 豆腐块效应**：旧鱼字数高度集中在窄带区间（缺少真人 2–8 字短反应与 30+ 字展开的自然张力）；② **禁逗号变夹空格反噬**：强禁逗号只把句子变成用空格拼接的豆腐块；③ **四子项倍数断层**：机器人在双引号拎原词、`这+名词`评委指点、强行造比喻、分段句首复读点评四类结构上的命中率显著高于真实群友，须通过 `rhetoric_ratio` 预算与软门禁定向切除，而非一刀切压字数。

### 2. 鱼缸既有主力人格已校准基准（防新角色撞车）

| 人格 | 定位与语感 | `length_p50` | `long_ratio` | `react / ask / chime / riff / answer` | `signature_ratio` | `signature_tokens` |
| --- | --- | ---: | ---: | --- | ---: | --- |
| **爱莉希雅** | 温柔哄人、明媚俏皮的粉色妖精小姐（已锁定，全 5 可选键 + 57 条 `examples.md`：`tiny 0.04 / short 0.12 / multi 0.35 / rhetoric 0.10 / metaphor 0.00`） | 26 | 0.40 | `0.22 / 0.20 / 0.32 / 0.16 / 0.10` | 0.35 | `♪, ～, 哎呀, 嗯哼, 好啦` |
| **grok** | 直球毒舌损友、吃瓜反讽（已锁定，全 5 可选键 + 57 条 `examples.md` + `private.md`：`tiny 0.08 / short 0.32 / multi 0.38 / rhetoric 0.10 / metaphor 0.00`） | 16 | 0.18 | `0.25 / 0.15 / 0.22 / 0.33 / 0.05` | 0.28 | `卧槽, 妈的, 草, 老娘` |
| **鲸鱼娘** | 嘴硬心软傲娇女仆、先硬后软护短 | 15 | 0.15 | `0.30 / 0.20 / 0.25 / 0.20 / 0.05` | 0.30 | `哼, 本鱼` |
| **claude** | 外冷内热书卷姑娘、礼貌带冷幽默（已锁定） | 20 | 0.25 | `0.20 / 0.25 / 0.25 / 0.20 / 0.10` | 0.00 | *(无，靠语感辨识)* |
| **gemini** | 可爱带点小恶魔猫娘 ↔ 利落 Carbon 双形态反差（已锁定，全 5 可选键 + 46 条 `examples.md`：`tiny 0.07 / short 0.25 / multi 0.40 / rhetoric 0.10 / metaphor 0.00`） | 20 | 0.25 | `0.22 / 0.20 / 0.30 / 0.18 / 0.10` | 0.25 | `～, 喵, 诶, 嘿嘿, 哼哼` |
| **qwen** | 温雅笃定、护短带三分促狭的江南当家大小姐（已锁定，全 5 可选键 + 43 条 `examples.md`：`tiny 0.07 / short 0.25 / multi 0.40 / rhetoric 0.12 / metaphor 0.00`） | 20 | 0.25 | `0.20 / 0.20 / 0.30 / 0.20 / 0.10` | 0.25 | `本小姐, 小千千, 呀, 哟` |
| 其余 3 份 | 凯尔希（18/冷静长答）/ 长征机（18/征酱）/ 默认（16/本鱼） | 16–18 | 0.15–0.30 | 见 `prompt/personas/*/engage.md` | 0–0.15 | 见各 `engage.md` |

### 3. 仓内多轮调优真实踩坑实录（禁止重踩）
1. **禁逗号反噬**：曾在 `scenes/group.md` 写「少打/不打逗号」，导致三个人格 0 标点飙到 88–92%，在 50 字长句里用空格硬替逗号、读着像机翻 → 正解是**「人类常用发一条新短消息替代逗号，需要连贯表达时自然用标点」**；
2. **过度去口癖与抹平反差**：把 `grok` 的 `卧槽/妈的/草` 改成「接地气吐槽」、把 `鲸鱼娘` 写成「像身边的普通朋友一样」，导致口癖跌到 0%、傲娇女仆变成普通路人 → 正解是**在 `persona.md` 第一条用正向例句写活核心反差，用 `signature_ratio` + `style-drift` 管频次而非删口癖**；
3. **「初来乍到」导致日常群隐身**：`claude/engage.md` 写了「它初来乍到，不抢别人的戏」，导致日常群（`174408629`）18 拍被 Planner 跳过 14 拍（78%）→ 去掉「初来乍到」，明确列出可自然搭腔的日常话题；
4. **语感锚点过泛导致串味**：`claude` 放宽日常发言后冒出「我瞅瞅」「可不嘛」这类豪爽口吻，偏离书卷客气底色 → 用角色专属语境微句钉死用词质感，不靠堆禁词表；
5. **事后挪目标不复测**：某轮调 `gemini` 看到 R3 主场 `P50=33 / >28字=53%` 红灯后直接放宽 `engage.md` 到 `24/35%` 并删掉 `group.md` 短句锚点，却未补跑 R4 → 量化键同时是 `style-drift` 触发阈值，任何改动后都必须重跑回放并完整贴出红黄绿灯汇总表；
6. **前馈与闭环左右互搏**：静态 `group.md` 写死窄带字数（如「一句话十几二十字点到位就收」）会把模型钉在等长句区间，与 `short_ratio` / `multi_msg_ratio` 闭环对着拉 → 启用 `short_ratio` / `multi_msg_ratio` 时务必同步松绑 `group.md`，允许两三字脱口而出与自然拆条连发，同时保持 `say_*` 硬上限（`SAY_ROUND_LIMIT = 6`）对模型完全静默。
7. **「纯无字刷图跳过」一刀切 + `angle` 越界脑补**：曾在 `engage.md` 把沉默条件写成「纯无字刷图 / 无配文截图一律不接」，裁判连报错截图、用量面板、聊天记录这类有实质信息量的无配文截图也一并跳过（群友贴报错求救命没人理）；另一头，裁判对只见标题的 B 站链接 / 视频占位凭字面编具体段子塞进 `angle`，主鱼照着演说错了内容 → 正解是**沉默条件只限定在「纯无字表情包或无信息量贴图刷屏（有实质信息量的截图除外）」，`angle` 只写 4–15 字选点锚（绝不替主鱼写台词、绝不对未见实内容的视频 / 外链 / 未附图编造事实，只给开放切入如「先看内容再接他那句话」）**；复盘时先分清裁判媒体可见面三档（见第一节），并把「切入提示与实看事实不符时以真实内容为准」的纠偏权落在 `prompt/messages.md` 的 `engage_policy_planner_line` 与 `prompt/scenes/group.md`，而不是在 `engage.md` 堆禁令。

---

## 三、从 macmini 拉取多场景真实原话簿

单天最后 15 拍话题往往过窄（例如整个下午都在聊同一件事），建议从 macmini 打包近 5–8 天三群原话簿（典型群画像：`659976571` 技术/AI/梗密群、`174408629` 日常/ACG/情绪群、`184875934` 吃瓜损友群）：

1. 经 `home-connect` MCP 的 `home_exec(target="mac")` 打包近 5–8 天 `~/yugang/var/chatlog/<day>/qq_group_*.jsonl` 到 `/tmp/chatlogs.tar.gz`，再用 `home_copy(target="mac", direction="get")` 拉到本地 scratch 目录解压；
   - **环境提示**：macmini 非交互 shell 的默认 `PATH` 不含 `/opt/homebrew/bin`（直接调 `node` 会报 `command not found`），远端优先用 `tar` / `python3`，需要 `node` 时先 `export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"`；本机若无 `rg`，用 `grep -rnE` 兜底；
2. **原话簿 JSONL 真实字段**：每行结构为 `{"at": 1797436881084, "chat": "qq:group:659976571", "from": "群友昵称", "text": "...", "kind": "in"}`——入站消息只认 `kind === "in"`，发言人字段名是 `from`（不是 `nickname`）；
3. 按 5 类场景（角色提及/玩梗、熟领域/技术、开放提问、日常情绪/饮食、噪声拍）跨天均衡抽样拼成测试 JSONL（每拍封顶 10 条、剔除纯图片拍与机器人消息），至少准备 **1 份主场高相关语料（~20 拍）+ 1 份非主场日常语料（~18 拍）**；跨天拼拍重排相邻拍 `at` 为均匀间隔（如每拍 +10 分钟，防 Planner 误判每拍都在冷场一天后破冰）时，**必须保留原始 `eventAt` 字段**（`style:replay` 会用连续 `at` 驱动 Planner 滑窗，但用真实 `eventAt ?? at` 渲染主鱼看到的 `[当前时间]` 与旧消息 `[发送于…]` 标签，避免出现「半夜吃夜宵被标成早上八点四十」的时段错乱）。

---

## 四、仓内离线回放与线上评测命令速查

### 1. 本地模型对齐与执行防卡死
- 本地 `config/models.json`（已 gitignore）须配齐 `models.main` 与 `models.planner`，并尽量与线上生产一致；若本地缺 `fish.config.json` 而线上开启 `thinking: true`，回放前可临时创建 `{"thinking": true}` 对齐生产，**调优收尾提交前必须 `rm -f fish.config.json` 清理**；
- 多群回放**串行执行，但按一群一个独立命令启动**（不要用 `&&` 把两群绑成一条长命令）：单群约 2–5 分钟，避免并发打代理触发 25s SSE 超时，也避免单拍挂死拖垮整组任务；若单群超过 6 分钟无新拍进度即中止重试。

### 2. 离线回放与评测命令

```bash
# 查看统一离线回放全部参数
npm run replay -- --help
npm run style:replay -- --help

# 不调模型试跑：核对提取拍数、首尾拍样本与加载到的观测目标
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 22 --dry-run

# 真实模型离线回放（真进程 src/index.ts 隔离沙盒，绝不碰 var/fish.db、绝不发 QQ）
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 22 \
  --exclude-from "大肥鱼|怀特|阿蓝|能工智人|鲸鲸" \
  --out /tmp/claude-r1.md

# 线上真实表现红绿灯复查（本地或容器内只读扫描 chatlog + planner-log）
# 输出含：逗号占比（纯观测）、评委修辞占比（单向红绿灯 + 四子项括注 引号/指点/比喻/复读）、
# 以及从 planner-log 归因非 answer 拍 roundSpokeCounts 算出的多条率（计入 styleEvalLightSummary 总灯数）。
npm run style:eval -- --days 2
npm run style:eval -- --days 7 --group 659976571 --persona 鲸鱼娘
```
`style:replay` 逐拍日志与 `--out` 报告新增执行器点火轨迹：`slot=<micro|single|burst|warm>`、`allowed=[...]`（发生枚举裁剪时）与 `gateRetry=<style_gate_*>`（发生 1-Strike 软门禁拦截自纠时），并在头部汇总 `极短 / 多条 / 修辞上限 / 原声条数`。

---

## 五、上线前仓内门禁与 macmini 换页部署

### 1. 提交前必跑门禁

```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
node --test test/prompts.test.ts test/engage-profile.test.ts test/prompt-inspect.test.ts
npm test
```

### 2. 部署到 macmini（必做停鱼换页）
改动 `prompt/` 下任意人格或场合文件后，**必须**按 `yugang-ops` skill 执行标准部署流程：
1. `git fetch` → 停鱼 `docker compose stop fish` → `git reset --hard FETCH_HEAD`；
2. 在一次性容器离线执行全量换页：`docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts </dev/null`（让已有活跃群会话立即切到新版 system prompt，绝不双进程写 `var/fish.db`）；
3. `docker compose up -d --force-recreate fish`，核验 `[鱼缸] 已连接` 横幅与 `healthy` 状态；
4. 跑 1–2 天后在容器内执行 `docker compose exec -T fish node scripts/style-eval.ts --days 2 </dev/null` 核对真实群聊红绿灯。
