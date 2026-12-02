---
name: yugang-slang-eval
description: Use when evaluating, observing, or auditing the recall rate, precision, false positives, miss_log feedback, or related-edge effectiveness of 鱼缸's meme encyclopedia (梗百科 / slang wiki). 触发词：梗百科召回率、热梗评估、召回效果、预匹配误报、slang 评估、slang_lookup 命中率、漏召排查。
---

# 热梗百科召回效果评估

## 硬边界与避坑

- **严格只读**：评估全程绝不写线上 `var/fish.db` / `var/slang.db`（`--report` 内部用
  `DatabaseSync readOnly` 打开，不创建、不改 WAL）。禁止顺手跑 `--sync` / `--seed` /
  `--clean-broad-tags` 等写库子命令来"顺便修一下"——修复是另行决策的动作，先出报告。
- **别认错库**：`slang`（热梗百科）在 `var/slang.db`，是全网公共梗词库；`src/memory`
  的群私有记忆 `lore` 在 `var/fish.db`，两者完全无关。评估梗百科不要翻记忆审批那套。
- **线上在 macmini `~/yugang` 容器内**（`yugang-fish`）。通过 `home-connect` MCP 的
  `home_exec(target="mac")` 执行下列命令，**不要自己拼 `ssh`**。本地开发机 `var/` 是旧副本，
  本地报表没有评估意义。
- 多行命令里**每条 `docker compose exec -T` 必须带 `</dev/null`**，否则 exec 会吞掉
  后续脚本的 stdin，多步命令只剩第一步。

## 标准执行步骤（3 步）

1. 跑结构化按天报表（默认近 3 天，可按用户要求改 `--days N`，N 限 1–30；`--json` 出结构化数据）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/slang.ts --report --days 3 </dev/null
   ```

2. 抽查容器日志中的实时预匹配、同步与向量降级告警：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose logs --tail 200 fish | grep -E "slang prematch|slang sync|降级|embedding"
   ```

3. 如发现具体漏召或可疑误报词，单点复现定位原因（四路混合召回带诊断输出）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/slang.ts --search "<query>" [--entities ...] [--clues ...] </dev/null
   ```

## 4 维健康判据与处置

| 维度 | 健康判据 | 异常处置 |
| --- | --- | --- |
| 预匹配精准率 | 抽查 Top 触发词的上下文抽样，触发词确实是群友在聊的梗 | 平台词 / 宿主标记 / 自重叠误报 → 补 `src/slang/broad-tags.ts` 泛化词表或修 `src/slang/prematch.ts` 匹配逻辑 |
| `slang_lookup` 闭环质量 | 高置信（high/medium）占比高，且 `degraded === 0` | 有降级 → 核对报表里的向量覆盖率与 embedding 连通性（`--probe`）；none/low 偏多 → 用 `--search` 复现看四路得分 |
| 漏召绕过与 miss_log 反哺 | 热梗问题走 `slang_lookup`；`miss_log` 新增能被 sync 转化为 ingested | 对比同期 `search` 明细：热梗词绕过 `slang_lookup` 直接 search = 漏召信号；pending 长期堆积 = sync 反哺失灵 |
| 关联边与词库健康 | `multiLookupTurns` 显示 1 跳追查在被使用；半成品少、边覆盖率合理 | 泛化 tag 污染 → `--clean-broad-tags`；半成品多 → `--re-enrich-broken`；边稀疏 → `--rebuild-edges`（均为写操作，先报告再另行执行） |

## 固定输出模板

每次执行按此骨架输出，保证口径一致：

```markdown
## 热梗百科召回评估（近 N 天：YYYY-MM-DD ~ YYYY-MM-DD）

### 词库底盘
活跃 X / 归档 Y；向量覆盖 X/X (Z%)；关联边 E 条 / 有边词条 W；miss_log 累计 pending/ingested/ignored = a/b/c

### 按天指标
| 日期 | 用户轮 | 预匹配轮/条 | lookup high/med/low/none/err | 降级 | search | 多查轮 | miss 新增 |
| --- | --- | --- | --- | --- | --- | --- | --- |

### 误报 / 漏召诊断
- 误报：<Top 触发词 + 上下文抽样判读；无则写"未发现">
- 漏召：<同期 search 里绕过 slang_lookup 的热梗词；无则写"未发现">
- 降级 / 反哺：<degraded 计数与 miss_log 转化情况>

### 下一步建议
<对应 4 维判据的具体动作；一切健康则写"维持观察，无需干预">
```