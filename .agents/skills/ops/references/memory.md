# 长期记忆：审批闸与排查

行为定义在 `AGENTS.md` §5。实现链路：压缩期抽取 `src/memory/extract.ts` → 对账 / 待审 `src/memory/{reconcile,pending}.ts` → 批准 `src/fish/memory-admin.ts` / `scripts/memory.ts` → 注入 `src/fish/memory-snapshot.ts`（冷）/ `src/memory/recall.ts`（热）→ 渲染 `src/memory/render.ts`。

## 结构

| 层 | doc / key | 可见范围 | 写入 |
|---|---|---|---|
| 公共 `fish.memory` | key = 人格名（默认人格「默认」） | 该人格全部群聊会话（私聊不参与记忆） | 仅批准为「公共」且 AI 脱敏通过 |
| 私有 `fish.memory.private` | key = `人格名@chatKey`（`src/memory/scope.ts`） | 仅来源会话 | 批准为「私有」（缺省） |
| 待审 `fish.memory.pending` | 每人格一份 | — | 压缩抽取只写这里 |

- 不同人格互不可见；一个人格在所有会话共享同一份公共记忆。
- 待审每人格上限 `MEMORY_PENDING_CAP = 200`，超出淘汰最旧并打 `[鱼缸] 记忆待审淘汰 <id> <人格>`。
- 注入分冷热两层，渲染**只读、不写库**：
  - **头部稳定块**：会话级快照 `fish.memory.snapshot`（`MemorySnapshotDoc`，`schema = 2`）承载已批准群友人物画像 → system section `memory`，整页冻结；只在建会话（存量群会话首次复用或旧 schema 一次性迁移）与 `compact` 换页 `reset` 成功后刷新，保护前缀缓存。
  - **轮内动态召回**：按本轮话题现算说法 / 卡片（规则 + 可选语义向量，无 embedder 时退回纯规则）→ 当轮 user content 末尾 `[记忆参考]` 尾段；ambient 轮预算收紧到 350 字。该段在记忆抽取、剖面摘要（`stripHostRecallTail`）与换页尾巴三处被排除，不会「记忆 → 摘要 → 记忆」自污染。
- worker 会话与私聊会话（`qq:private:*`）均不参与长期记忆：不建快照、不注入、不抽取（`src/compact.ts` 正常完成私聊 `handoff` 换页；主人私聊 `/记忆` 审批通道不受影响）。

## 抽取与对账

压缩换页时（`src/compact.ts`，与摘要同用主模型）抽取一次，候选 `action ∈ {ADD, SUPERSEDE, EXPIRE}`，经去重、主体 / 敏感模式 sanitize、confidence 过滤（low 在正常轮丢弃）后对账：

- **ADD**：纯新记忆 → 只入待审，**未批准永不生效**。同人格未审待审撞车原地替换。
- **SUPERSEDE / EXPIRE**（`src/memory/reconcile.ts`）：针对**已批准**记忆的更新与淘汰，机械校验（EXPIRE 须逐字引用群友原话）+ 事务内 TOCTOU 重验后自动按所在层生效；公共层文本更新须先过 AI 脱敏，失败 fail closed。
- 失效只置 `invalidAt` + `expiredReason`，不写 `supersededBy`；条目保留可追溯，没有一键恢复。
- 日志（`src/fish/compactor.ts`）：`[鱼缸] 记忆落库 新增待审N 去重N 自动更新N 自动淘汰N 原地更新N` / `记忆无新候选` / `记忆抽取失败 <错误类型>`（不带原文）/ `无记忆 key，跳过记忆抽取`。解析失败（`parse_failed`）单独上报、不计零提取；连续零提取达阈值会用宽松复查提示词重跑本页一次（只一次，不循环）。

## 审批入口

**首选主人私聊 `/记忆`**（闸前机械通道，不进模型；解析在 `src/memory/query.ts`）：

| 指令 | 作用 |
|---|---|
| `/记忆` | 列出所有人格待审批次（来源人格、来源会话、剩余子项数、最早在前） |
| `/记忆 查看 <父id>` | 展开稳定子项 `父id#NN` 的原文与失效影响 |
| `/记忆 同意 <父id\|子项id> [公共\|私有]` | 批准；**缺省私有**。父 id = 全部剩余项；子项 id = 只批这一项 |
| `/记忆 拒绝 <父id\|全部>` | 清除一批剩余项或全部待审 |
| `/记忆 删除 <id>` | 真删除已入库的 `f-*` fact / `l-*` lore / `c-*` card（从数组移除，区别于 supersede 的 `invalidAt` 失效） |

- 群内 `/记忆` 只回引导语，无副作用。
- 公共批准先做 AI 脱敏（`prompt/memory-publicize.md`，与抽取同模型）：只改写所选 patch 的 facts / lore / cards 文本，重过机械过滤并强制结构同构；失败即 `cmd_memory_publicize_failed` 不落库（可重试或改批私有）。脱敏只在内存 prepare，最终事务校验原始 patch fingerprint；等待期间子项集合变化 → `cmd_memory_changed` 回滚。
- 目标事实不在所选层 / 已失效 → `cmd_memory_expire_mismatch` / `cmd_memory_supersede_mismatch`，换另一轨道再批。

CLI（`scripts/memory.ts`；查看走 node:sqlite 只读连接，不实例化鱼）：

```bash
npm run memory                                        # 每人格：公共 doc + 各私有 doc 摘要
npm run memory -- --persona <人格> [--json]           # 该人格详情（--json 含 memoryKey 与私有层）
npm run memory -- --chat qq:group:<群号>               # 解析该会话当前人格再查
npm run memory -- --pending [--json]                  # 待审队列（逐批展开子项与失效影响）
npm run memory -- --report [--days 3] [--json]        # 召回效果只读观测
npm run memory -- --approve <父id|子项id> [公共|私有]   # 写库；公共先 AI 脱敏
npm run memory -- --reject <父id|全部>                 # 写库
npm run memory -- --delete <id>                        # 写库；真删除 f-* / l-* / c-*；日志 `[鱼缸] 记忆删除 <id> <doc>`
```

> **写库护栏**：pi-durable 的 id 计数器是进程内存值，外部写库后线上鱼下一次提交会撞号（`ID … already belongs to …`）→ 会话判损坏、整群静默直到重启。`--approve/--reject/--delete` 检测到活鱼（宿主 `pgrep` + 容器 `yugang-fish`）直接拒绝（退出码 2）；`--force` 强写后**必须** `fish.sh deploy`。生产审批走私聊 `/记忆`。

## 排查

1. **没记上**
   - 先确认压缩发生过：`/压缩` 回执，或日志 `记忆落库 新增待审N …`。
   - `记忆无新候选` = 模型判定这段对话没有值得记的（正常）；`记忆抽取失败` = 抽取链路失败（看错误类型：多为模型 / key / 超时）；`无记忆 key` = worker 会话，设计隔离。
   - 抽到了但没生效：**待审未批准**——`npm run memory -- --pending` 或私聊 `/记忆` 看；忘了批就一直在待审里。看到 `记忆待审淘汰` 说明超 200 条上限被挤掉。
2. **记歪了**
   - `--persona` 看该 subject 的 facts 与来源：`stated` = 本人明说、`observed` = 鱼看到、`reported` = 转述且带转述人；「来自 …」是来源会话。
   - 旧事实被取代后渲染带 `失效@时间 → 新id`（审计链，不再注入但条目保留）。淘汰与排序是 `at + hits` 的纯机械组合，渲染期零写入；fact 与卡片带 `YYYY-MM` 时间锚点。
   - 纠正：待审里的 `/记忆 拒绝 <id>`；已入库的 `/记忆 删除 <id>` 或 `--delete <id>`（`f-*` / `l-*` / `c-*`）。
3. **为什么那个群知道私聊里的事**
   - 只有批准为**公共**的记忆才跨会话浮现；私有只进来源会话的 `人格名@chatKey`。分不清哪层用 `--json` 看 `private` 列表。公共 = 该人格全部会话可见，批准时要主动选。
4. **记忆里有敏感信息**
   - 待审：`/记忆 拒绝 <id>` 或 `--reject <id>`。
   - 已入库（含公共化脱敏误伤）：`/记忆 删除 <id>`（主人私聊）或 `--delete <id>`，支持 `f-*` fact / `l-*` lore / `c-*` card；日志只带 id 与所在 doc，内容不进日志。
   - 批量 / 结构化清理：停容器 → 备份 `var/fish.db` → 人工处理。脚本写入口只有 `--approve` / `--reject` / `--delete`，不要加别的写功能。
