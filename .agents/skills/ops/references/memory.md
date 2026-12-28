# 长期记忆：分层与排查

行为定义在 `AGENTS.md` §5。实现链路：压缩期抽取 `src/memory/extract.ts` → 对账 `src/memory/reconcile.ts` → 落库编排 `src/fish/compactor.ts` → 注入 `src/fish/memory-snapshot.ts`（冷）/ `src/memory/recall.ts`（热）→ 渲染 `src/memory/render.ts`（只读、零写入）。

## 结构

| 层 | doc / key | 可见范围 | 写入 |
|---|---|---|---|
| 私有 `fish.memory.private` | key = `人格名@chatKey`（`src/memory/scope.ts`） | 仅来源会话 | **默认直入**（抽取即写入，无需人工审批） |
| 公共 `fish.memory` | key = 人格名（默认人格「默认」） | 该人格全部群聊会话（私聊不参与记忆） | 仅运维显式 `--promote` / `--promote-person`，且 AI 脱敏通过 |
| 待审 `fish.memory.pending` | 每人格一份 | — | 公共层更新、以及无私有层时的全量候选 |

- 不同人格互不可见；一个人格在所有会话共享同一份公共记忆。
- 待审每人格上限 `MEMORY_PENDING_CAP = 200`，超出淘汰最旧并打 `[鱼缸] 记忆待审淘汰 <id> <人格>`。
- 注入分冷热两层：
  - **头部稳定块**：会话级快照 `fish.memory.snapshot`（`MemorySnapshotDoc`，`schema = 2`）承载人物画像 → system section `memory`，整页冻结；只在建会话与 `compact` 换页 `reset` 成功后刷新，保护前缀缓存。
  - **轮内动态召回**：`src/memory/recall.ts` 按本轮话题**纯向量**召回 lore + cards → 当轮 user content 末尾 `[记忆参考]` 尾段；无 embedder 或未命中则不注入。该段在记忆抽取、剖面摘要（`stripHostRecallTail`）与换页尾巴（`historyInputProjection`）三处被排除，不会「记忆 → 摘要 → 记忆」自污染。
- worker 会话与私聊会话（`qq:private:*`）均不参与长期记忆：不建快照、不注入、不抽取（`src/compact.ts` 正常完成私聊 `handoff` 换页）。

## 抽取与落库

压缩换页时（`src/compact.ts`，与摘要同用主模型）抽取一次，候选 `action ∈ {ADD, SUPERSEDE, EXPIRE}`，经去重、主体 / 敏感模式 sanitize、confidence 过滤（low 在正常轮丢弃）后对账：

- **私有层**：SUPERSEDE / EXPIRE 自动更新与淘汰、新 ADD、以及合并 fallback 在一个事务内原子写入 `MemoryPrivateDoc`。条目保留原始 `at` 时间戳。
- **公共层**：只推进 `lastExtractAt`；任何含文本的公共更新一律转待审。无私有层时 fail closed，全部转待审。绝不调 `refreshMemorySnapshot`。
- **向量化**：落库即算向量——私有层提交后若配置了 embedder 且本次有 lore / cards，立即 `await readOrWarmMemoryVectors({ awaitWarm: true })`；失败 fail-open，只打 `[鱼缸] 记忆向量预热失败（fail-open，不影响落库）`。
- 失效只置 `invalidAt` + `expiredReason`，不写 `supersededBy`；条目保留可追溯，没有一键恢复。
- 日志（`src/fish/compactor.ts`）：`[鱼缸] 记忆落库 私有直入是|否 新增待审N 去重N 自动更新N 自动淘汰N 原地更新N` / `记忆无新候选` / `[鱼缸] 记忆抽取失败 <错误类型>`（不带原文）/ `无记忆 key，跳过记忆抽取`。解析失败（`parse_failed`）单独上报、不计零提取；连续零提取达阈值会用宽松复查提示词重跑本页一次（只一次，不循环）。

## 运维入口

机械命令 `installMemoryAdmin` 仍装配在 `src/harness.ts`，但**已从命令路由移除**（`src/commands/index.ts`），主人私聊的记忆审批通道已随命令路由精简下线（`src/commands/index.ts`）。所有记忆运维走 CLI（`scripts/memory.ts`），完整流程见 `yugang-memory-ops` skill。

只读（查看走 node:sqlite 只读连接，不实例化鱼）：

```bash
npm run memory -- --profiles [--persona <人格>] [--chat <chatKey>] [--json]   # 人物画像盘点
npm run memory -- --memories [--persona <人格>] [--chat <chatKey>] [--json]   # 记忆条目盘点
npm run memory -- --pending [--json]                                         # 存量待审队列
npm run memory -- --report [--days 3] [--json]                               # 召回效果只读观测
npm run memory -- --warm-vectors [--persona <人格>]                          # 离线补齐私有+公有向量（只写向量缓存）
```

写库（必须先停鱼）：

```bash
npm run memory -- --delete <id>                                                              # 真删除 f-* / l-* / c-*
npm run memory -- --delete-person <subject> --persona <人格> (--chat <chatKey>|--public)       # 删整个人物画像
npm run memory -- --clear-profile <subject> <style|catchphrases|names> [值] --persona <人格> (--chat|--public)
npm run memory -- --promote <id>                                                             # 私有 → 公有，单条原子搬迁
npm run memory -- --promote-person <subject> --persona <人格> --chat <chatKey>                # 私有 → 公有，整人画像原子搬迁
npm run memory -- --approve <父id|子项id> [公共|私有] / --reject <父id|全部>                   # 存量待审
```

- **晋升是原子搬迁**：先 fail-closed AI 脱敏（`publicizePatch`，纯画像也必须过脱敏），校验通过后在同一 DB 事务内写入公有 `MemoryDoc`（保留原始 `at`）**并从源私有 doc 移除已晋升条目**，避免 AI 改写文本后在 `mergeMemoryStates` 里双份渲染；提交后立即预热向量（fail-open）。脱敏失败则源与目标都不变。
- 日志只打 id / subject / doc key，正文不进日志。
- **写库护栏**：pi-durable 的 id 计数器是进程内存值，外部写库后线上鱼下一次提交会撞号（`ID … already belongs to …`）→ 会话判损坏、整群静默直到重启。写模式检测到活鱼（宿主 `pgrep` + 容器 `yugang-fish`）直接拒绝（退出码 2）；`--force` 强写后**必须** `fish.sh deploy`。**严禁在跑鱼期间使用 `--force` 写库。**

## 排查

1. **没记上**
   - 先确认压缩发生过：`/压缩` 回执，或日志 `记忆落库 私有直入是 新增待审N …`。
   - `记忆无新候选` = 模型判定这段对话没有值得记的（正常）；`记忆抽取失败` = 抽取链路失败（看错误类型：多为模型 / key / 超时）；`无记忆 key` = worker 会话，设计隔离。
   - 抽到了但没在群里浮现：私有层已直入，但**热召回是纯向量**——无 embedder、向量未预热或话题不相似都不会注入。先看 `npm run memory -- --warm-vectors` 能否离线补齐，再看 `--report` 的召回观测。
   - 落在待审里说明是公共层更新或无私有层；看到 `记忆待审淘汰` 是超 200 条上限被挤掉。
2. **记歪了**
   - `--memories --persona <人格> --json` 看该 subject 的 facts 与来源：`stated` = 本人明说、`observed` = 鱼看到、`reported` = 转述且带转述人；「来自 …」是来源会话。
   - 旧事实被取代后渲染带 `失效@时间 → 新id`（审计链，不再注入但条目保留）。淘汰与排序是 `at + hits` 的纯机械组合，渲染期零写入。
   - 纠正：待审里的 `--reject <id>`；已入库条目 `--delete <id>`；画像整体 `--delete-person`，单字段 `--clear-profile`。删除一般记忆即时生效，删除画像需等下一次换页（或停鱼跑 `scripts/compact-all.ts`）。
3. **为什么那个群知道别群的事**
   - 只有被 `--promote` / `--promote-person` 显式晋升的条目才跨会话浮现；私有层只进来源会话的 `人格名@chatKey`。分不清哪层用 `--memories --json` 看 `layer` 字段。
4. **记忆里有敏感信息**
   - 待审：`--reject <id>`。
   - 已入库（含公共化脱敏误伤）：`--delete <id>`；画像用 `--delete-person` / `--clear-profile`。日志只带 id / subject 与所在 doc，内容不进日志。
   - 批量 / 结构化清理：停容器 → 备份 `var/fish.db` → 人工处理。脚本写入口只有上面列出的写模式，不要加别的写功能。
