---
name: yugang-planner-eval
description: Use when evaluating, observing, or auditing 鱼缸's group-chat engage-policy planner (群聊发言策略中间件 / 旁听裁判) — planner pass rate, skip rate, guide_fallback rate, silent_allow (放行却沉默), judge latency and token cost, or sampling skip / allow cases for false negatives / positives. 触发词：planner 评估、planner 拒绝率、planner 通过率、planner 效果、发言策略评估、旁听裁判评估、planner-eval、查 planner 日志、鱼该说话时不出声、不该插话时乱接、planner 降级、silent_allow。
---

# 群聊发言策略（Planner）决策观测（已退役）

> [!WARNING]
> 外置 `engage-policy` / `agents/engage-planner/` / `scripts/planner.ts` / `fish.sh planner` 及 `var/planner-log/` 已随「群聊窗口格式化与主模型单跳 `[潜水]` 自判」重构整体移除。
> 当前排查与离线评估请改用：
> - **风格与开口指标观测**：`npm run style:eval`（读取 `var/chatlog/`，对照 `prompt/personas/<名>/engage.md` frontmatter 目标）
> - **单跳自判回放（含发言率 / `[潜水]` 率）**：`npm run replay -- chatlog --input <chatlog> --persona <名>`（`npm run style:replay` 为同义别名，详见 `yugang-offline-replay` skill）
> - **开口分寸与提示词检查**：`npm run prompt:inspect` / `yugang-prompt-eval` skill
>
> 以下内容仅作历史归档参考，**其中 `scripts/planner.ts` 与 `fish.sh planner` 命令已不可用**。

## 硬边界与避坑

- **严格只读**：评估全程只读 `var/planner-log/<YYYY-MM-DD>.jsonl`（`scripts/planner.ts` 内部只有 `readFileSync`，不写任何文件、不碰 `fish.db`、不打印任何 key）。发现拒绝过多 / 降级频繁 / 误放行先出报告；调 `fish.config.json` 的 `engage` 参数、改 `agents/engage-planner/system.md` 提示词或换 `models.planner` 一律另行决策，本 skill 不动手。
- **先出报告再谈调参**：没有 `--report` 的数字与 `--cases` 的原话抽样，不下「planner 太严 / 太松」的结论；所有判读都以具体 case 的群友原话 + Planner reason 为据，不凭印象。
- **别认错层**：本 skill 观测的是**自由拍前的开不开口闸**（`src/engage-policy/`：`engage.policy` = `off` / `guide` / `planner`，热生效），不是入站 gate（`[fish] gate … -> skip:`，管 @ 必答 / 冷却 / 配额），也不是主鱼拿到附注后自己写什么。planner 只决定「这一拍要不要交给主鱼」，`allow` 后主鱼仍可能零出口沉默（即 `silent_allow`）。
- **日志起点**：审计日志随本功能上线后才开始写，上线前的拍没有记录；`--days 7` 报表里前几天为空属正常。`planner_model_missing` 降级 = `models.planner` 未配 / 按群 `null` 禁用，不是裁判判错，先 `fish.sh ping` 看 `planner` 角色再谈效果。
- **线上在 macmini `~/yugang` 容器内**（`yugang-fish`）。通过 `home-connect` MCP 的 `home_exec(target="mac")` 执行下列命令，**不要自己拼 `ssh`**。本地开发机 `var/` 是旧副本，本地报表没有线上评估意义。多行命令里**每条 `docker compose exec -T` 必须带 `</dev/null`**，否则 exec 会吞掉后续命令的 stdin。

## 口径速记（看报表前先对齐）

| 字段 | 含义 |
|---|---|
| 拍（beat） | 一次自由拍评估 = 一条 `decision`；带唯一 `beatId`，放行拍的轮回报 `outcome` 靠它关联（跨午夜也能对上） |
| 模式 | `planner`（裁判判定）/ `guide`（只附客观场感放行）/ `off`（直接放行）/ `guide_fallback`（planner 模式下无模型、超时、报错、未调工具、参数非法 → 安全降级放行） |
| planner 通过率 | `planner` 判 `reply` 的拍 / `planner` 拍（裁判愿意接话的比例） |
| 拒绝率 | `skip` / 全部拍（只有 `planner` 模式会 skip；skip 不惊动主鱼、不推进已读水位） |
| 降级率 | `guide_fallback` / (`planner` + `guide_fallback`)，健康应接近 0 |
| 放行开口率 | 放行后 `outcome.spokeCount > 0` / 已回报的放行拍；`silent_allow` = 放行却沉默（主鱼自己选了不说话或出口被拒），`未回报` = 在途 / 尚未落盘 |
| 裁判耗时 | 只统计触碰裁判的拍（`planner` + `guide_fallback`）的 `elapsedMs`，P50 / P95 nearest-rank |
| 拍晚切 | 拍满 `freeSeconds` 后若最近约 `min(8s, 拍长/3)` 内刚收到消息，`engage-next` 会顺延等静默再切拍（把「先发图、几秒后补配文」留在同一拍），自满拍起最多顺延 `min(20s, 拍长)`；主鱼忙、被让行或宵禁时不顺延。`decision` 的 `at` 因此可能比「上一拍 + freeSeconds」晚最多 20s——是设计行为不是裁判卡顿，`elapsedMs` 不含顺延 |

## 裁判能看到什么（判读 skip / allow 前先对齐可见面）

- **可见、可当事实**：`[本拍附图]` 段里的缩略图（正文对应 `[图片#N inbound/…]`，最多 3 张、GIF 最多 2 帧，仅当 `models.planner` 配了识图候选时才附，附图准备有独立 5s 超时，超时降级纯文本）；行尾 `[引用原文] 谁：「…」`（引用的原始消息，方括号已全角化）。
- **不可见**：裸 `[图片 …]`（无 `#N`）、`[视频 …]`、`[转发合集]`、外部链接正文——裁判只有占位符或标题。
- **对判读的影响**：
  - skip 抽样里群友发的是裸 `[图片 …]`（裁判看不见）→ 裁判 skip 属正常，不计假阴性；若群里频繁出现「群友贴图求助但裁判盲」，先查 `models.planner` 是否配了识图候选，不要先改裁判提示词；
  - skip 抽样里群友贴的是**可见**的报错截图 / 面板 / 聊天记录（带缩略图）且明显在求助 → 记假阴性，对照该人格 `prompt/personas/<名>/engage.md` 是否把沉默条件写成「无配文截图一律跳过」；
  - allow 抽样里 `angle` 写出了视频 / 外链的具体剧情、或「图里画了什么」而材料里只有占位符 → 记**越界脑补**，对照 `agents/engage-planner/system.md` 的媒体两档规则与 `prompt/messages.md` 的 `engage_policy_planner_line` 纠偏文案是否生效。

## 标准执行步骤（3 步）

1. 跑近 7 天结构化报表（可按需改 `--days N` 限 1–30、按 `--group <群号>` 过滤或加 `--json`）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/planner.ts --report --days 7 </dev/null
   ```

2. 查**假阴性**（该接话却被 planner 拒绝）：抽样最近 3 天的 skip，逐条看群友原话是否明显在 @ / 点名 / 追问主鱼、或落在人格熟领域：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/planner.ts --cases skip --days 3 --limit 20 </dev/null
   ```

3. 查**假阳性**（不该接却放行、放行后主鱼又沉默）：先看 `silent_allow`（放行却沉默，主鱼用脚投票的「不该接」），再看 `allow`（planner 放行的 reason / angle 是否站得住、`angle` 是否只写 4–15 字选点锚而没有替主鱼写台词或对不可见的视频 / 外链编内容、主鱼接得是否自然）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/planner.ts --cases silent_allow --days 3 --limit 15 </dev/null
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/planner.ts --cases allow --days 3 --limit 15 </dev/null
   ```

   补充：降级频繁时加 `--cases fallback --days 3 --limit 20` 看 `reason` 前缀（`planner_model_missing` / `planner_failed` / `planner_aborted` / `planner_no_decision`）；本地开发机也可用 `.agents/skills/ops/scripts/fish.sh planner --report --days 7` 直达容器。

## 4 维健康判据与处置

| 维度 | 健康判据 | 异常处置 |
| --- | --- | --- |
| 通过率 / 拒绝率 | planner 通过率落在群活跃度相称的区间（日常闲聊为主、被点名 / 追问 / 熟领域话题能放行），skip 抽样里的原话大多是「确实不必接」 | skip 抽样里频繁出现明显对主鱼说话 / 追问 / 熟领域原话 → 先核对 `models.planner` 是否就是预期模型（报表「模型」行），再评估润色 `agents/engage-planner/system.md` 的 reply 依据（另行决策，改后跑 `npm run prompts`）；通过率极高且群友嫌刷屏 → 评估 `engage.byGroup.<群号>.freeSeconds` 降频而非改裁判 |
| 放行开口转化 | 放行开口率高，`silent_allow` 占放行拍比例低；silent_allow 抽样里的原话确实是「接不接都行」 | silent_allow 偏高且原话本该好接 → 多半是主鱼层问题（人格 / 场合规则 / 出口被拒），转 `yugang-prompt-eval` 或看 `零出口轮` 日志，不要改裁判；silent_allow 的原话明显不该放行 → 同「假阳性」处理 |
| 降级率与延迟 | 降级率接近 0；裁判耗时 P95 远低于 20s 超时；token 以 cacheRead 为主（system prompt 命中前缀缓存） | `planner_model_missing` → `fish.sh ping` 核 `planner` 角色与 `models.byGroup`；`planner_failed` / `planner_aborted` 持续 → 查 `models.planner` 连通性 / 额度（`fish.sh quota`）与熔断日志；`planner_no_decision` 频繁 → 裁判未调 `submit_engage_decision`，核对模型工具调用能力或换 `planner` 模型；P95 逼近 20s → 换更快的 `planner` 模型 |
| 假阴性 / 假阳性抽检 | skip 与 allow 抽样各看 15–20 条，判错（明显该接却 skip / 明显不该接却放行）占比低且无系统性偏向，allow 的 `angle` 无对不可见视频 / 外链的越界脑补 | 单群系统性偏向 → 先看按群明细的 Top 拒绝原因是否同一类套话（如一律「闲聊无需介入」），对应补 system.md 的 reply 依据；全局偏向 → 对比换 `planner` 模型前后的报表；`angle` 频繁脑补不可见内容 → 核对 `agents/engage-planner/system.md` 的媒体三档规则是否仍在、`models.planner` 是否换成了不遵守长指令的模型 |

## 固定输出模板

每次执行按此骨架输出，保证不同轮次可直接横向对比：

```markdown
## Planner 决策观测（近 N 天：YYYY-MM-DD ~ YYYY-MM-DD）

### 总览
总拍数 B（planner P / guide G / guide_fallback F / off O）；planner 通过 A/P (X%)；拒绝 S/B (Y%)；降级 F (Z%)；
放行后开口 S1/S2 (W%)；silent_allow S3；未回报 S4；裁判耗时 P50 …ms / P95 …ms；token in … / out … / cacheRead …；模型 <provider/model ×n>

### 按天与按群
| 日期 | 拍数 | planner 通过 | 拒绝 | 降级 | 开口 | silent_allow | P95 |
| --- | --- | --- | --- | --- | --- | --- | --- |

| 群 | 主要人格 | 拍数 | 通过率 | 拒绝率 | 降级率 | 开口率 | Top 拒绝原因 | Top 降级原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |

### 假阴性 / 假阳性抽检
- skip 抽样（近 3 天 K 条）：<明显该接却被拒的条数与原话摘录；无则写「未发现」>
- silent_allow 抽样（K 条）：<原话是否本该好接、偏向主鱼层还是裁判层；无则写「未发现」>
- allow 抽样（K 条）：<reason / angle 是否站得住、有无对不可见视频 / 外链的越界脑补、主鱼接话是否自然；无则写「未发现」>
- 降级归因：<Top 降级原因前缀与对应处置；降级率 0 则写「无降级」>

### 下一步建议
<对应 4 维判据的具体动作（调 engage 参数 / 换 planner 模型 / 润色 system.md / 转 prompt-eval）；一切健康则写「维持观察，无需干预」>
```
