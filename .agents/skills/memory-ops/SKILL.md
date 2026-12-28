---
name: yugang-memory-ops
description: Use when inspecting or repairing 鱼缸 (QQ 群机器人 fish) 的长期记忆与人物画像 — 检查记忆库、查记忆、查人物画像、删记忆、删画像、清理错误记忆、清理敏感记忆、晋升公有记忆、向量预热、memory-ops、记忆没记上、记歪了、跨群可见。触发词：记忆运维、memory-ops、查记忆、查画像、删记忆、删画像、晋升公有、向量预热、记忆库巡检。
---

# 鱼缸记忆与人物画像运维

生产现场唯一：macmini `~/yugang`（容器栈）。本地 `var/` 只是离线旧副本，**绝不在本地或宿主机起第二条鱼**。
所有命令都走 `scripts/memory.ts`；`fish.sh memory` 只转发**只读**参数，写库参数一律拦截并打印停鱼模板。

## 四条铁律（先读，再动手）

1. **抽取只发生在换页**：记忆从「被换掉的旧页对话」抽取（`src/memory/extract.ts`），不是每轮都抽；没换页就没有新记忆。
2. **人物画像是静态快照**：走会话级 `fish.memory.snapshot` → system section `memory`，整页冻结，只在建会话与换页 `reset` 后刷新；改了画像要等下一次换页才进 prompt。
3. **说法 / 卡片是纯向量动态召回**：`lore` + `cards` 走语义向量（`src/memory/recall.ts`），**入库即算向量**；没配 `models.embedding` 或向量未命中 = 当轮不注入（不再有规则硬匹配兜底）。
4. **默认进人格私有库，公有必须人工晋升**：换页抽取的新记忆直接原子写入 `fish.memory.private`（key=`人格名@chatKey`）；公有层 `fish.memory` **绝不自动改写文本**，只能由人用 `--promote` / `--promote-person` 过 AI 脱敏后原子搬迁。

## 手册 1：在线只读巡检（免停鱼，可随时跑）

```bash
# 路径 A：本地开发机经 home-connect（推荐）
.agents/skills/ops/scripts/fish.sh memory --profiles                       # 全部人物画像盘点
.agents/skills/ops/scripts/fish.sh memory --profiles --persona <人格> --chat qq:group:<群号>
.agents/skills/ops/scripts/fish.sh memory --memories --persona <人格> --json
.agents/skills/ops/scripts/fish.sh memory --pending                        # 存量待审（遗留）
.agents/skills/ops/scripts/fish.sh memory --report --days 7                # 召回效果只读观测
.agents/skills/ops/scripts/fish.sh memory --warm-vectors                   # 只读 DB，离线补齐私有+公有库向量缓存
```

```bash
# 路径 B：没有 connect.sh 时用 home_exec(target="mac") 直连 macmini
cd ~/yugang
/usr/local/bin/docker compose exec -T fish node scripts/memory.ts --profiles --persona <人格> </dev/null
/usr/local/bin/docker compose exec -T fish node scripts/memory.ts --memories --chat qq:group:<群号> --json </dev/null
/usr/local/bin/docker compose exec -T fish node scripts/memory.ts --report --days 7 </dev/null
/usr/local/bin/docker compose exec -T fish node scripts/memory.ts --warm-vectors </dev/null
```

- `docker compose exec -T` 会吞 stdin：每条命令都要加 `</dev/null`。
- `--profiles` / `--memories` 的 `--chat` 只过滤私有层；给了 `--persona` 时公共层 doc 会一并列出（便于对照）。
- `--warm-vectors` 只写向量缓存文件、不写 `fish.db`，可在活鱼时跑；缺 `models.embedding` 会直接报错退出。

## 手册 2：安全删除错误记忆 / 人物画像（必须停鱼）

标准停机四步，**严禁在活鱼态加 `--force` 绕过护栏**（外部写库会让线上进程撞 pi-durable id 计数器 → 会话判损坏、整群静默）：

```bash
cd ~/yugang
/usr/local/bin/docker compose stop fish                                   # ① 停鱼
cp var/fish.db var/fish.db.bak-$(date +%Y%m%d-%H%M%S)                     # ② 备份
/usr/local/bin/docker compose run --rm --no-deps -T fish \
  node --env-file-if-exists=.env scripts/memory.ts --delete <f-*|l-*|c-*> </dev/null   # ③ 写库（见下表）
/usr/local/bin/docker compose up -d fish                                  # ④ 启鱼
```

| 目标 | 参数 |
|---|---|
| 删一条已入库记忆 | `--delete <f-*\|l-*\|c-*>`（全局按唯一 id 在公共+私有层定位） |
| 删整份人物画像 | `--delete-person <subject> --persona <名> (--chat <chatKey> \| --public)` |
| 清画像单个字段 | `--clear-profile <subject> <style\|catchphrases\|names> [值] --persona <名> (--chat <chatKey> \| --public)` |

- 作用域**二选一必填**：缺 `--persona`、缺 `--chat`/`--public`、同时给两者，一律退出码 1（fail-closed）。
- 删除一般记忆（facts / lore / cards）**即时生效**（下轮动态召回即可见）；删除画像要等**下一次换页**才从快照消失，必要时停鱼后跑 `scripts/compact-all.ts` 强制换页。
- 日志只打 id / subject / doc key，**不打印记忆正文**。

## 手册 3：人工晋升私有记忆 / 画像到公有层（必须停鱼）

```bash
cd ~/yugang
/usr/local/bin/docker compose stop fish
cp var/fish.db var/fish.db.bak-$(date +%Y%m%d-%H%M%S)
/usr/local/bin/docker compose run --rm --no-deps -T fish \
  node --env-file-if-exists=.env scripts/memory.ts --promote <id> </dev/null
# 或整份画像：
/usr/local/bin/docker compose run --rm --no-deps -T fish \
  node --env-file-if-exists=.env scripts/memory.ts --promote-person <subject> --persona <名> --chat <chatKey> </dev/null
/usr/local/bin/docker compose up -d fish
```

- 语义：**fail-closed AI 脱敏**（`publicizePatch`，纯画像同样必须过模型）→ 校验通过后**同一事务**写公有 `fish.memory`（保留原始 `at`）**并从私有源移除已晋升条目** → 提交后立即预热公有库向量（fail-open）。
- 脱敏失败 / 私有源在脱敏期间变化 = 零写入（不会留下「公有一份 + 私有一份」的双份渲染）。
- 晋升后该条目对**该人格全部会话**可见——确认脱敏结果再执行。

## 手册 4：存量待审清理（遗留数据）

新架构下新记忆不再进待审，但线上遗留 `fish.memory.pending` 仍需清理：

```bash
/usr/local/bin/docker compose stop fish
/usr/local/bin/docker compose run --rm --no-deps -T fish node scripts/memory.ts --reject 全部 </dev/null
/usr/local/bin/docker compose up -d fish
```

`--approve <父id|子项id> [公共|私有]` 仅用于清历史批次；公共轨道同样要过 AI 脱敏。

## 排查速查

| 症状 | 先看 |
|---|---|
| 没记上 | 有没有换页（`记忆落库 私有直入是/否 新增待审N …`）；`记忆抽取失败 <类型>` = 模型/key/超时；`私有直入否` = 该会话没有私有层 key，全部转待审 |
| 记歪了 | `--profiles` / `--memories` 定位 subject 与 doc key，再按手册 2 精准删 |
| 别的群知道这个群的事 | 只可能是**人工晋升过**的公有条目；`--memories --json` 比对公共层与各私有层 |
| 敏感信息进了公共层 | 停鱼 → `--delete <id>` 或 `--clear-profile`；必要时整人 `--delete-person` |
| 说法/卡片召不回 | `--warm-vectors` 补齐向量；确认 `models.embedding` 已配 |

## Common Mistakes

- 活鱼态加 `--force` 写库：会让线上会话撞号损坏、整群静默，直到重启。**停鱼 → 备份 → 一次性容器写库 → 启鱼**。
- 忘了 `--persona` / 作用域：写模式直接 fail-closed 退出，不是「猜一个」。
- 以为删了画像立刻生效：画像走静态快照，等下一次换页（或离线 `compact-all.ts`）。
- 以为记忆会自己进公共层：不会。公有层只能人工 `--promote`。
