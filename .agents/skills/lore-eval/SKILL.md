---
name: yugang-lore-eval
description: Use when evaluating, observing, or auditing the recall rate, precision, false positives, vector cache coverage, rule-vs-semantic split, or miss diagnostics of 鱼缸's persona Lorebook (人格背景词条 lore.md / [人设参考] 召回观测). 触发词：lore 召回率、人设参考评估、lore 评估、背景词条命中率、lore 漏召、lore 误触、人设向量缓存、lore-eval。
---

# 人格背景词条（Lorebook）召回效果观测

## 硬边界与避坑

- **严格只读**：评估全程绝不写线上 `var/fish.db`、`var/persona-lore-vectors.json` 或修改 `prompt/personas/*/lore.md`（`scripts/lore.ts --report` / `--search` 内部用 `DatabaseSync(..., { readOnly: true })` 打开且绝不写向量缓存）。发现误触、漏召或陈旧向量先出报告，修改另行决策。
- **别认错层**：本 skill 观测的是**人格按需背景词条**（`prompt/personas/<名>/lore.md` → 当轮 user 尾段 `[人设参考]`，向量缓存在 `var/persona-lore-vectors.json`），不是群私有长期记忆 `fish.memory`（`[记忆参考]`），也不是全网热梗百科 `var/slang.db`（`[热梗参考]`）。
- **分清两类入口召回口径**：多人自由拍 `shard` 为防跨发言人串味**仅走逐消息 `keys:` 规则**，不跑语义兜底；单人 `burst` 与私聊才开启「`keys:` 规则优先 + `models.embedding` 余弦 ≥ `0.60` 语义兜底」（热路径冷缓存首轮跳过查询向量并后台预热）。且 `[人设参考]` 仅在入站前匹配一次，不二次扫描工具返回正文。
- **线上在 macmini `~/yugang` 容器内**（`yugang-fish`）。通过 `home-connect` MCP 的 `home_exec(target="mac")` 执行下列命令，**不要自己拼 `ssh`**。本地开发机 `var/` 是旧副本，本地报表没有线上评估意义。
- 多行命令里**每条 `docker compose exec -T` 必须带 `</dev/null`**，否则 exec 会吞掉后续命令的 stdin。

## 标准执行步骤（3 步）

1. 跑结构化按天报表（默认近 7 天，可按需要改 `--days N` 限 1–30、按 `--persona <名>` 过滤或加 `--json`）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/lore.ts --report --days 7 </dev/null
   ```

2. 抽查容器日志里的实时命中归因（规则 vs 语义兜底分数、冷缓存短路与语义降级告警）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose logs --tail 300 fish | grep -E "persona-lore|记忆语义召回降级"
   ```

3. 对可疑漏召或疑似误报的具体原话，单点复现规则命中与全词条语义余弦分数（严格只读，不写缓存）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/lore.ts --search "<query>" --persona <名> </dev/null
   ```

## 4 维健康判据与处置

| 维度 | 健康判据 | 异常处置 |
| --- | --- | --- |
| 触发率与零误触 | 总体触发率保持低频克制（日常闲聊默认沉默），Top 命中抽样与原话话题高度一致 | 泛词在无关闲聊误触 → 把裸词改为 `A+B` 复合触发词并补入 `test/prompts.test.ts` 零误触回归集 |
| 规则与语义兜底协同 | 专名/显性梗稳定走规则命中；单人 `burst`/私聊口语意译靠语义兜底补位，日志无持续 `记忆语义召回降级` | 语义擦肩而过（`0.52–0.59`）→ 用 `--search` 看分数，润色词条标题/首句语义词或补复合 `keys:`；持续降级 → 查 `models.embedding` 连通性与额度 |
| 向量缓存覆盖与陈旧键 | 活跃人格词条向量覆盖率接近 100%，无长期停在 `0%` 或大量 `staleKeys` | 改过 `lore.md` 正文后出现 `staleKeys` 属正常（下轮单人触发自动补算新 key）；长期 `0%` → 确认容器 `models.embedding` 已配置且发生过单人 `burst`/私聊预热 |
| 词条覆盖与场景盲区 | 核心词条在对应话题出现时能命中；需要跨图/视频/热评一眼认出的高频实体（如老熟人）已常驻 `persona.md` | 长期 0 命中词条核对是否从未被聊到或 `keys:` 过窄；若为视频/图片/热评里频繁出现却无入站关键词的实体 → 评估是否应放回常驻 `persona.md` |

## 固定输出模板

每次执行按此骨架输出，保证不同轮次可直接横向对比：

```markdown
## 人格背景词条（Lorebook）召回观测（近 N 天：YYYY-MM-DD ~ YYYY-MM-DD）

### 词条底盘与向量缓存
配置人格 P 个 / 总词条 T 条；向量缓存覆盖 C/T (Z%) [model/dim]；陈旧/孤儿键 S 条；未覆盖人格：<清单或「无」>

### 按天与按人格指标
| 日期 | 用户轮 | 命中轮 | 命中率 | 注入词条数 |
| --- | --- | --- | --- | --- |

| 人格 | 词条数 | 用户轮 (群/私) | 命中轮 | 命中率 | 0 命中词条数 |
| --- | --- | --- | --- | --- | --- |

### 规则 vs 语义归因与误报 / 漏召诊断
- 日志归因（`persona-lore`）：<规则命中 / 语义兜底分数分布 / `cold_cache_skip` / 降级次数；尚无日志则写「容器近期日志暂无命中行」>
- 误报抽样：<Top 词条与最近命中上下文核对；无则写「未发现」>
- 漏召 / 0 命中：<0 命中词条与 `--search` 单点复现结论；无则写「未发现」>

### 下一步建议
<对应 4 维判据的具体动作；一切健康则写「维持观察，无需干预」>
```
