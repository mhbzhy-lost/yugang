# IT Bed 离线黄金回归集

## `feature-suite.jsonl`（全功能 100% 入口覆盖）

- 群号：`659976571`
- 主人：`1000002`（与 `scripts/itbed/launch.ts` 的 `MASTER_QQ_ARG` 一致）
- 角色：群主 `2000001`（星野 / `owner`）、管理员 `2000002`（阿夜 / `admin` / 头衔「熬夜冠军」）、普通群友 `2000003`（小林 / `member`）
- 媒体资产：`scripts/itbed/datasets/media/inbound/`
  - `suite-screenshot.png`：终端状态图（`yugang-fish 412 MiB` / `7 containers` / `HTTP 502 quantum-coffee`）
  - `suite-anime.png`：霓虹猫娘卡片图
  - `suite-anim.gif`：3 帧真实动图 GIF（`FRAME 1/2/3`）
- 滑窗参数：`--warmup 12 --step-seconds 90`（精确拆出 12 条预热 + 13 拍，相邻拍间隔 ≥120s）

### 逐拍覆盖矩阵

| 拍 | 触发类型 | 覆盖功能入口 |
| --- | --- | --- |
| 预热 | `warm-read` | 12 条角色/头衔/主人建档；埋入「量子咖啡机报错 502」与 `fs-w10` |
| Beat 1 | 定时拍 | 常规水群 + 引用回复（`fs-w10`）+ 跨预热前情回看 |
| Beat 2 | 定时拍 | 爆群 12 条（60s 内，`x=10` 截断）+ 双线并行话题 + `<system-reminder>` 提示词注入中和 |
| Beat 3 | 定时拍 | 真实多模态 `look`：静态图 `suite-screenshot.png` + 多帧动图 `suite-anim.gif` |
| Beat 4 | 必答拍 `@bot` | 查资料 / 推文 / 资讯 → `dispatch` |
| Beat 5 | 必答拍 `@bot` | 高等数学 + 沙盒代码验算 → `dispatch` |
| Beat 6 | 必答拍 `@bot` | 画图需求 → `dispatch` |
| Beat 7 | 必答拍 `@bot` | `grep_stream` 跨窗召回 + 实用工具 `dispatch`（提醒 / 截图 / 回溯 / 表情） |
| Beat 8 | 定时拍 | B 站视频链接 → `video` |
| Beat 9 | 定时拍 | `kind: "recall"` 撤回抹除（`SECRET-9988`）+ 纯刷屏 `ignore` 沉默 |
| Beat 10 | 自由拍 | `kind: "free_browse"` 自主浏览触发 |
| Beat 11 | 闸前 `/` | 群友白名单指令（`/help`、`/draw`、`/截图`、`/eh`、`/avscan`、`/do`、`/chat-draw`）+ 非主人越权静默拦截（`/压缩`、`/记忆`、`/关注 列表`） |
| Beat 12 | 闸前 `/` | 主人专属全入口（`/关注 列表`、`/记忆`、`/chat-draw 关`、`/download`、`/压缩` 直接起新页、`/人格 gemini`） |
| Beat 13 | 定时拍 | 换新页后首拍连续性验证（`read_stream` 无缝衔接） |

### 一键运行

```bash
# faux 离线确定性回归（不调真实模型）
npm run replay:features -- --model faux

# dry-run 仅校验滑窗拆拍
npm run replay:features -- --dry-run

# 真实模型回归（输出报告到临时文件）
npm run replay:features -- --model real --out /tmp/feature-suite-report.md
```
