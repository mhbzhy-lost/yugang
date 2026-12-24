---
name: yugang-cost-eval
description: Use when calculating, estimating, or comparing 鱼缸's API token cost over a date range, month, or git commit range/milestone (鱼缸开支测算 / 版本前后开销对比). 触发词：开支、开销、花费、成本、费用测算、账单、烧了多少钱、版本对比、更新前后开销、cost-eval、cost.ts。
---

# 鱼缸开支测算与版本对比

## Overview

用固化只读脚本 `scripts/cost.ts` 测算鱼缸在任意时间范围或 git commit 节点前后的等效按量 API 开销。脚本自动合并双源数据（`fish.db` 精确到每次主鱼调用的 `provider/model`，`var/usage/<day>/usage.jsonl` 补充 `planner` / 子代理 / `embedding` 并做双源对账），避免手工 `jq`/`rg` 漏算缓存口径或缺失模型名。

## 硬边界

- **唯一生产现场在 macmini `~/yugang` 容器栈**：通过 `home-connect` MCP 的 `home_exec(target="mac")` 在 `yugang-fish` 容器内跑 `node scripts/cost.ts`，**绝不读本地开发机 `var/`**（本地无真实线上数据）。
- **每条 `docker compose exec -T` 必须带 `</dev/null`**，防止吞掉后续命令的 stdin。
- **`yugang-fish` 容器内没有 `git` 二进制**：凡涉及 commit 范围或节点对比，**必须在 macmini 宿主机先用 `git` 解析提交时间**（格式 `hash@YYYY-MM-DDTHH:MM`），再传给容器内 `node scripts/cost.ts`。
- **严格只读、零密钥**：脚本以 `readOnly: true` 打开 `fish.db`，绝不写库、绝不读取 `config/auth.json` 或 `.env`。
- **口径必须显式说明**：
  1. 金额按官方按量 API 刊例价测算（订阅/套餐通道的 `cost` 账本字段为 `0`，本脚本测算的是等效 API 成本；本地 5090D `magnitude-local/*` 计 `¥0`）。
  2. TTS（`qwen-tts`）、ASR（`qwen-audio-3.0-asr-flash`）与云端生图（`wan2.7-image` / `gpt-image-2.6-flare`）不在 token 账本内，未计入汇总。
  3. 对比不等长窗口时，**必须对比日均开销、每小时开销、单次主调用均价与缓存命中率**，不可直接拿总金额裸比。

## Quick Reference

| 场景 | 在 macmini 执行的命令（经 `home_exec(target="mac")`） |
|---|---|
| 整月开销 | `cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/cost.ts --month 2026-12 </dev/null` |
| 近 N 天开销 | `cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/cost.ts --days 7 </dev/null` |
| 指定时间段 + 小时级明细 | `cd ~/yugang && /usr/local/bin/docker compose exec -T fish node scripts/cost.ts --from 2026-12-24 --to 2026-12-24T23:59 --hourly </dev/null` |
| 单群/私聊过滤 | 加 `--chat qq:group:<群号>` 或 `--chat qq:private:<QQ号>` |
| 机器可读 JSON | 加 `--json` |
| 自定义汇率或单价覆盖 | 加 `--usd-rate 7.1` / `--prices /app/path/to/prices.json` |

## Commit 范围与版本节点对比（标准配方）

因容器内无 `git`，在 macmini 宿主机单条命令中先解析 commit 时间为 `hash@YYYY-MM-DDTHH:MM` 再传入容器：

### 1. 单个版本节点前后对比（`--around`）

```bash
cd ~/yugang
REF="eb97379"
NODE="$(git show -s --format='%h@%cd' --date=format:'%Y-%m-%dT%H:%M' "$REF")"
/usr/local/bin/docker compose exec -T fish node scripts/cost.ts --around "$NODE" --window-hours 48 </dev/null
```

> 若该 commit 当天刚上线、需要看小时级对照，加 `--from YYYY-MM-DD --to YYYY-MM-DDT23:59 --hourly`。

### 2. 两个 Commit 之间的区间开销（`--commits` 宿主机展开）

```bash
cd ~/yugang
FROM="$(git show -s --format='%cd' --date=format:'%Y-%m-%dT%H:%M' <ref1>)"
TO="$(git show -s --format='%cd' --date=format:'%Y-%m-%dT%H:%M' <ref2>)"
/usr/local/bin/docker compose exec -T fish node scripts/cost.ts --from "$FROM" --to "$TO" </dev/null
```

### 3. 多版本节点横向阶段对比（`--split`）

```bash
cd ~/yugang
N1="$(git show -s --format='%h@%cd' --date=format:'%Y-%m-%dT%H:%M' afe3c5a)"
N2="$(git show -s --format='%h@%cd' --date=format:'%Y-%m-%dT%H:%M' cb34b7b)"
N3="$(git show -s --format='%h@%cd' --date=format:'%Y-%m-%dT%H:%M' eb97379)"
/usr/local/bin/docker compose exec -T fish node scripts/cost.ts --month 2026-12 --split "$N1,$N2,$N3" </dev/null
```

> 若用户给的是自然语言版本描述（如「移除 planner 那次更新」），先在 macmini 宿主机用 `git log --oneline -n 40` 或 `git log --grep` 定位具体 commit hash，再代入上述模板。注意：提交时间与实际 `deploy` 上线时间可能有数分钟到数小时偏移，若对比短窗口建议结合 `docker compose logs` 或 `--hourly` 确认实际生效整点。

## 固定输出结构

直接基于脚本输出向用户整理 4 部分结论，不倾倒原始 JSON：
1. **口径与总览**：时间/版本窗口、总等效开销（¥ / USD）、日均与每小时开销、主鱼 vs 辅助占比、双源对账吻合度、未计入项（TTS/ASR/生图）与套餐/本地免费说明。
2. **阶段对比表**（节点对比时必填）：各阶段的时长、日均开销、每小时开销、主调用数、缓存命中率、单次主调用均价、主导模型。
3. **模型与模块拆解**：Top 模型与辅助模块成本占比。
4. **归因与建议**：解释成本升降的主因（切模型 / 缓存命中率波动 / 活跃度变化 / 架构瘦身）及可优化方向；若有 `unpricedModels` 告警，提示补充单价。

## Common Mistakes

- **只读 `var/usage/<day>/usage.jsonl` 找 `model` 字段**：`usage.jsonl` 不含 `provider`/`model`，直接用 `scripts/cost.ts` 从 `fish.db` 联合提取，不要手工重写聚合脚本。
- **直接把 `usage.jsonl` 的 `cost` 求和当总开销**：订阅/套餐通道下 `cost` 恒为 `0`，必须经 `scripts/cost.ts` 按刊例价表重算。
- **在容器内直接传 `--around <commit>`**：`yugang-fish` 镜像不含 `git`，会报错；务必先在宿主机用 `git show` 转成 `hash@YYYY-MM-DDTHH:MM`。
- **把 `input` 当成总输入而减去 `cacheRead`**：`fish.db` 与 `usage.jsonl` 中的 `input` 已是未命中缓存输入，与 `cacheRead` 互斥，`scripts/cost.ts` 已按正确口径计算。
- **拿不等长两段窗口的总金额直接比**：必须用脚本输出的「日均开销 / 每小时开销 / 单次主调用均价」对比。
