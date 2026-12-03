---
name: yugang-meme-eval
description: Use when evaluating, observing, or auditing the recall rate, send frequency, vector cache coverage, or tagging health of 鱼缸's meme library (表情包打标/召回/发图率评估). 触发词：表情包召回率、表情包评估、发图频率、say_meme 命中率、meme 漏召、表情包向量缓存、表情包观测。
---

# 表情包打标与召回效果观测

## 硬边界与避坑

- **严格只读**：评估全程绝不写线上 `var/fish.db`、`var/media/memes/index.json` 或 `vectors.json`（`--report` 内部用 `DatabaseSync readOnly` 打开，不创建、不改 WAL）。发现脏数据或薄弱情绪档先出报告，修复另行决策。
- **线上在 macmini `~/yugang` 容器内**（`yugang-fish`）。通过 `home-connect` MCP 的 `home_exec(target="mac")` 执行下列命令，**不要自己拼 `ssh`**。本地开发机 `var/` 是旧副本，本地报表没有评估意义。
- 多行命令里**每条 `docker compose exec -T` 必须带 `</dev/null`**，否则 exec 会吞掉后续脚本的 stdin。

## 标准执行步骤（2 步）

1. 跑结构化按天报表（默认近 7 天，可按用户要求改 `--days N`，N 限 1–30；加 `--json` 出结构化 JSON）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/memes.ts --report --days 7 </dev/null
   ```

2. 按需抽查线上 `memeCooldownMinutes` 配置与容器日志里的表情包入库/异常记录（不输出任何密钥）：

   ```bash
   cd ~/yugang && /usr/local/bin/docker compose logs --tail 200 fish | grep -E "meme_add|meme_import|meme-embed|say_meme"
   ```

## 4 维健康判据与处置

| 维度 | 健康判据 | 异常处置 |
| --- | --- | --- |
| 主动发起率与 `react` 分流 | `say_meme` 占轮次比例合理，不被 `react` 完全替代 | 发起率过低且成功率高 → 属发图意愿/引导问题，非召回问题；发图过频 → 调高 `fish.config.json` 的 `memeCooldownMinutes`（如 2–3） |
| `say_meme` 成功率与失败原因 | 成功率 ≥ 85%，`nomatch` 极低 | `nomatch` 升高 → 看失败关键词明细，核对向量缓存是否已建、是否为库存缺档（如嘲讽/尴尬/赞同）或参数误用 |
| `meme` 检索闭环 | 空召回少，二级词未中时走 `fallback` 而非误报空档 | 空召回多 → 查 `recentMemeEmpties` 看「按标签」词与语义兜底表现 |
| 库存与向量缓存健康 | `dupTagEntries === 0`，向量覆盖率接近 100%（首次词面未中后按批冷启动建完） | 覆盖长期为 0 → 查 `models.embedding` key 与 `system:meme-embed` 用量；某情绪档 < 10 张 → 安排补图 |

## 固定输出模板

```markdown
## 表情包召回观测（近 N 天：YYYY-MM-DD ~ YYYY-MM-DD）

### 库存与向量底盘
库存 X 张；向量缓存 Y/X (Z%) [model/dim]；条目内重复 tag：D；薄弱情绪档：<数量 < 10 的档位>

### 按天指标
| 日期 | 轮次 | 文字 | react | say_meme (成/总, 缺/冷/他) | say_media 图 | meme 搜 (中/退/空) |

### 召回与失败诊断
- 发起率与成功率：<say_meme 占轮次 % / 成功率 % / 与 react 对比>
- 失败与漏召明细：<recentSayMemeFails / recentMemeEmpties 判读；无则写「无」>
- 向量缓存状态：<已覆盖/冷启动中/未触发>

### 下一步建议
<对应 4 维判据的具体动作；一切健康则写「维持观察，无需干预」>
```
