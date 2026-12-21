# 鱼缸（yugang）专属接入、命令与上线门禁参考

> 本文档**仅适用于鱼缸（`yugang`）仓库**。脱离鱼缸使用时无需阅读本文件，仅遵循 [../SKILL.md](../SKILL.md) 与 [quant-spec-and-replay.md](quant-spec-and-replay.md) 即可。

---

## 一、仓内文件与源码映射

| 模块 | 鱼缸仓内路径 | 说明 |
| --- | --- | --- |
| 人格目录 | `prompt/personas/<人格名>/` | `persona.md` 必选，`lore.md` / `group.md` / `private.md` / `engage.md` 可选；仓内**禁止**在 `prompt/` 出现任何 `.json` |
| 9 键解析与强校验 | `src/prompt/engage-profile.ts` | `parseEngageDoc` 严格校验 9 键齐全、无未知键、无重复键、剥离 frontmatter 后有正文；不合规启动即拒启 |
| 滑窗偏差闭环 | `src/engage-policy/style-drift.ts` | `STYLE_DRIFT_MIN_SAMPLES = 3`、窗口 10 条；只对 `react/ask/chime` 触发篇幅提示，绝不压 `answer` |
| 招牌词防误杀 | `src/egress/style-hint.ts` | 经 `engagePolicy.allowedSignatureTokens(...)` 豁免预算内招牌词 |
| 离线回放脚本 | `scripts/style-replay.ts` | 纯 `MemoryStorage` 内存回放，绝不碰 `var/fish.db`、绝不发 QQ，强制校验本地已配 `models.planner` |
| 离线红绿灯评测 | `scripts/style-eval.ts` | 关联 `chatlog` 与 `planner-log` 输出红绿灯表 |
| 量化资产守卫测试 | `test/engage-profile.test.ts` | 锁定 9 份人格 `engage.md` 规格表，改完 9 键数值须同步更新断言 |

---

## 二、鱼缸主力人格已校准基准（参考）

| 人格 | `length_p50` | `long_ratio` | `react / ask / chime / riff / answer` | `signature_ratio` | `signature_tokens` |
| --- | ---: | ---: | --- | ---: | --- |
| 爱莉希雅 | 32 | 0.55 | `0.20 / 0.15 / 0.35 / 0.15 / 0.15` | 0.45 | `♪, ～` |
| grok | 16 | 0.18 | `0.25 / 0.15 / 0.20 / 0.35 / 0.05` | 0.35 | `卧槽, 妈的, 草` |
| 鲸鱼娘 | 15 | 0.15 | `0.30 / 0.20 / 0.25 / 0.20 / 0.05` | 0.30 | `哼, 本鱼` |
| claude | 20–22 | 0.25–0.30 | `0.20 / 0.25 / 0.25 / 0.20 / 0.10` | 0.00–0.25 | *(可留空或 `抱歉, ……, 您`)* |

---

## 三、鱼缸实操命令速查

### 1. 试跑与离线回放（本地，纯只读）

```bash
# 查看全部选项
node scripts/style-replay.ts --help

# 不调模型试跑：核对提取拍数、首尾拍样本与加载到的 9 键目标
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 20 --dry-run

# 真实模型离线回放（建议本地 config/models.json 的 main 与 planner 与生产一致；多群建议串行跑防代理超时）
npm run style:replay -- \
  --input /path/to/qq_group_659976571.jsonl \
  --persona claude --group 659976571 --beats 20 \
  --exclude-from "大肥鱼|怀特|阿蓝|能工智人|鲸鲸" \
  --out /tmp/claude-r1.md
```

### 2. 线上真实表现红绿灯复查

```bash
# 本地或容器内只读扫描 chatlog + planner-log
npm run style:eval -- --days 2
npm run style:eval -- --days 7 --group 659976571 --persona 鲸鱼娘
```

### 3. 上线前仓内门禁（缺一不可）

```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
node --test test/prompts.test.ts test/engage-profile.test.ts test/prompt-inspect.test.ts
npm test
```

### 4. 部署到 macmini 必须离线换页

改动 `prompt/` 下任意人格文件后，部署时须按 `yugang-ops` skill 走「停鱼 → 拉代码 → 离线全量换页 `scripts/compact-all.ts` → 重建 `yugang-fish`」，确保已有群会话立即切到新版 system prompt；跑 1–2 天后再用 `node scripts/style-eval.ts --days 2` 复核线上真实红绿灯。
