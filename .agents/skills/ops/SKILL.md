---
name: yugang-ops
description: Use when operating or diagnosing 鱼缸 (the QQ group bot fish) — checking status or logs, tuning per-group engagement/free-browse configs, replaying a day's group chat (原话簿 / digest), deploying to the macmini container stack, querying model 额度 / 配额 / 余额 / quota, or troubleshooting 掉线、不说话、话少、答非所问、语音没声音、视频看不了、新闻没发、表情包导不进、记忆没记上 / 记歪 / 跨群可见 / 含敏感信息. 触发词：鱼缸、鱼、QQ 机器人、掉线、不说话、群策略、自由拍、自由行动、调配置、群里聊了什么、原话簿、用量、额度、quota、部署、deploy、协议端、NapCat、容器、重启 QQ、记忆运维、memory-ops。
---

# 鱼缸运维

## Overview

「鱼缸」是跑在 pi-durable 上的 QQ 群机器人，**生产现场只有一处**：macmini 的 `~/yugang`（OrbStack 容器栈）。
本地开发机仓库里的 `var/` 只是离线旧副本——**绝不在本地开发机或 macmini 宿主机再起第二条鱼**（双进程写同一个 `fish.db` 会撞 pi-durable 的 id 计数器，整群静默）。

| 部件 | 在哪 | 备注 |
|---|---|---|
| 鱼 `yugang-fish` | 容器，源码 bind mount `.:/app` | 改代码只需 `git pull` + `restart fish`，不重建镜像；鱼的 `restart` 工具 = 退出交给 restart 策略拉起 |
| 新闻聚合主源 `yugang-dailyhot`（imsyy/DailyHotApi 社区热榜）/ 新闻源 `yugang-60s`（微博/百度热榜 + slang）/ 订阅网关 `yugang-cliproxyapi` | 同栈容器 | 仅内网 `http://dailyhot:6688` / `http://sixty:4399` / `http://cliproxyapi:8317`，不发布宿主端口 |
| 受限沙盒 `yugang-sandbox` | 同栈无网容器（`internal: true`） | 仅内网 `http://sandbox:8090`，只读根文件系统、按会话独立 UID 隔离，承接主鱼与 Clean 子代理共用的五件套 `read` / `write` / `edit` / `grep` / `bash` |
| 隔离浏览器 `yugang-browser` | 同栈有网 agent-browser + 原生 Chromium 容器 | 仅内网 `http://browser:9333`，双层 SSRF 守卫代理，rootfs 只读、仅挂 `var/browser-profiles`（单 profile `default/`，登录态 `storage-state.json` 恒 0600），承接 `browser` 子代理；无截屏，页面内容经 Markdown / ARIA 快照落沙盒 |
| 协议端 QQ + NapCat | **宿主 native**，LaunchAgent `com.yugang.qq-native` | OneBot 正向 WS `127.0.0.1:3001`（容器经 `host.docker.internal` 连）；`com.yugang.qq-restart` 每日 05:00 触发、44h 冷却闸 ⇒ 每 48h 自动重启 QQ |
| 数据 | 宿主 `~/yugang/var/`（`./var:/data`，零 named volume） | `fish.db` / `chatlog/` / `usage/<day>/` / `media/` / `sent.json` / `cliproxyapi/` |
| ComfyUI + Magnitude | Native Ubuntu (`ubuntu-5090d`, `192.168.31.25:8188` / `8895`)，宿主 SSH 隧道 `18190` / `18195` | 本地 `draw` 与 `/draw` 前置 LLM 后端；容器内由 socat 转发到 loopback |

开发约束以仓库 `AGENTS.md` 为准（本文不重复）。部署：本地开发 → `npm test`（改 prompt / 工具说明加 `npm run prompts`）→ commit & push → `fish.sh deploy`。

## Quick Reference

`scripts/fish.sh` **只能在本地开发机跑**（经 home-connect 的 connect.sh 连 macmini；macmini 上没有该凭据）。脚本路径相对 `.agents/skills/ops/`。

| 入口 | 做什么 |
|---|---|
| `scripts/fish.sh status` | 数据目录 / 幂等表条数 / 数据库大小 / 原话簿天数与最近三天各会话条数 |
| `scripts/fish.sh digest [日期] [群号]` | 复盘某天某个群：每人发言数、活跃时段、最后 8 条 |
| `scripts/fish.sh usage [日期]` | 当天用量：按群 tokens（in / out / cache）与计费 |
| `scripts/fish.sh probe` | QQ 侧验收：连 OneBot、报鱼号与所在群 |
| `scripts/fish.sh ping` | `models.main` 连通性 + 用量（不打印 key） |
| `scripts/fish.sh quota [provider] [--json]` | DeepSeek / ZAI 剩余额度与余额（容器内执行） |
| `scripts/fish.sh log [N]` | 鱼日志尾部 N 行（`docker compose logs --tail N fish`） |
| `scripts/fish.sh memes` | 表情包库状态 |
| `scripts/fish.sh memory [参数]` | 记忆**只读**巡检（`--profiles` / `--memories` / `--pending` / `--report` / `--warm-vectors` / `--persona` / `--chat` / `--json`）；写库参数一律拦截并打印停鱼模板，写库流程见 `yugang-memory-ops` skill |
| `scripts/fish.sh browser [参数]` | 隔离浏览器审计查询（`--days` / `--chat` / `--persona` / `--run` / `--limit`，容器内执行） |
| `scripts/fish.sh deploy [--no-compact]` | **标准部署**：`git fetch` → 停鱼 `docker compose stop fish` → `reset --hard` → 离线全量压缩换页（`scripts/compact-all.ts`，失败停在安全停机态）→ `docker compose up -d --force-recreate fish`；紧急跳过压缩传 `--no-compact` |
| `scripts/fish.sh compact [参数]` | 在一次性容器内跑离线全量压缩（`scripts/compact-all.ts`，仅在停鱼后或加 `--dry-run` 使用） |
| `scripts/fish.sh <任意命令>` | 原样透传到 macmini 仓库根执行，如 `fish.sh npm test` |
| `scripts/fish-logs.sh [-m 分钟] [-g 群号] [-n 行数]` | 只读一次拉齐最近消息 / durable 事件 / 在途任务 / 鱼日志 / 协议端日志 |
| `scripts/draw-stack.sh start\|status\|stop` | **画图共存栈启停**（`ubuntu-5090d`）：`start` 严格按「清场显存 → 启动并 1 步全分辨率预热 ComfyUI（`--highvram`，16 GiB 私有显存底线，预热 ~14–15 GB）→ 再加载 Magnitude（Export Q4_K_M / 64K）」顺序执行，防止 Magnitude 先抢满 30 GB 导致 ComfyUI OOM |

`deploy` 约 15–20 秒，**后台异步跑**，别与 `npm test` / `git push` 串成一条阻塞命令；完成后看 `[鱼缸] 已连接，模型 …` 横幅确认存活。

没有 connect.sh（走 home-connect MCP）时，用 `home_exec(target="mac")` 在 macmini 直接执行：

```bash
cd ~/yugang
/usr/local/bin/docker compose ps                                                   # 六容器状态
/usr/local/bin/docker compose logs -f fish                                         # 鱼日志
/usr/local/bin/docker compose exec -T fish node scripts/doctor.ts </dev/null       # 容器内体检
/usr/local/bin/docker compose exec -T fish node scripts/quota.ts </dev/null        # 额度（可加 provider / --json）
# 标准部署（每次部署前必须停鱼离线压缩换页，杜绝压缩期 QQ 入站或双进程写库；非交互 SSH 不带代理 env，先读 .env 并强制 HTTP/1.1 走 7897 代理防直连 GitHub 超时/HTTP2 断流）：
set -a && [ -f .env ] && . ./.env; set +a && git -c http.version=HTTP/1.1 fetch origin main && /usr/local/bin/docker compose stop fish && git reset --hard FETCH_HEAD && /usr/local/bin/docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts </dev/null && /usr/local/bin/docker compose up -d --force-recreate fish
bash scripts/qq-restart.sh                     # 仅重启 native QQ 并等 3001 就绪（鱼自动重连）
bash scripts/qq-restart.sh --scheduled         # launchd 每日 05:00 调用：距上次成功 <44h 自动跳过
bash scripts/qq-restart.sh --install-launchd   # 安装 / 更新 com.yugang.qq-restart（--uninstall-launchd 卸载）
```

- `docker compose exec -T` **会吞 stdin**：多行脚本里每条都要加 `</dev/null`，否则后面的命令被吃掉。
- `dailyhot` 新闻聚合侧车上线 / SSRF 黑名单变更：标准 `fish.sh deploy` 拉到含 `dailyhot` 的 `compose.yaml` 后经 `fish.depends_on` 自动拉起并使 `DAILYHOT_BASE_URL` / `NO_PROXY` 生效；但 `browser-server/ssrf.mjs` 是构建期 `COPY` 进 `browser` 镜像的，改了 SSRF 黑名单必须 `/usr/local/bin/docker compose build browser && /usr/local/bin/docker compose up -d browser` 重建侧车才生效。验活：`/usr/local/bin/docker compose exec -T fish node -e "fetch('http://dailyhot:6688/36kr').then(r=>r.json()).then(j=>{if(j.code!==200||!Array.isArray(j.data))process.exit(1);console.log('dailyhot ok')})" </dev/null`
- 订阅网关登录刷新（凭据落 `var/cliproxyapi/auth/`）：推荐直接放入已登录的 auth JSON；或一次性临时映射回调端口无头登录——
  `docker compose run --rm -it -p 127.0.0.1:1455:1455 cliproxyapi ./CLIProxyAPI -config /data/config.yaml -no-browser -codex-login`
  （Claude 端口 54545 / `-claude-login`，Antigravity 8085 / `-antigravity-login`），详见 `config/cliproxyapi.example.yaml`。

## 配置速查

全部是本机文件（已 gitignore，模板进仓库），路径唯一派生自 `src/paths.ts`：

| 文件 | 放什么 | 关键点 |
|---|---|---|
| `.env`（模板 `.env.example`） | **必填五项** `ONEBOT_WS_URL` / `ONEBOT_TOKEN` / `MASTER_QQ` / `GROUPS` / `PROTOCOL_QQ`；可选 `COMFYUI_URL`（仅 127.0.0.1）、`LOCAL_DRAW_LLM_URL`、`DRAW_GROUPS` / `BYPASS_GROUPS`、`X_SEARCH_PROXY`、路径覆盖 | **行为参数不在这里**。容器内地址由 `compose.yaml` 覆盖（`ONEBOT_WS_URL=ws://host.docker.internal:3001`、代理、`TZ=Asia/Shanghai`） |
| `fish.config.json`（模板 `fish.config.example`） | 行为参数，mtime **热加载**（写坏保留上一份有效值） | 受控字段 = `src/fish-config.ts` 的 `FISH_CONFIG_FIELDS`。热生效：`engage`（`freeSeconds` 15–3600 / `freeBrowsePerHour` 0–12 / `freeBatchMax` 1–200 / `answerContextSize` / `answerSenderHistorySize` / `byGroup`）、`video`、`news`、`slang`、`drawRemote`、`drawEnabled`、`drawBackend`、`browserEnabled`、`browserMaxSteps`、`browserMaxPerRound`、`compact`（`maxTokens` 缺省 35000，`byModel` 按 provider 或 provider/model 覆盖）、`sendPacingSeconds`、`memeCooldownMinutes`、`gifAutoCollect`、`voices`、`weeklyGroupId`；需重启：`thinking`（true/false）、`toolTimeoutSeconds`。字段语义看 `src/tools/config/TOOL.md` 白名单表 |
| `config/models.json`（模板 `config/models.example.json`） | `providers.<id>`（`api` / `baseUrl` / `compat` / `proxy` / `models[]`）+ `models` 角色表 `main` / `vision` / `vision_fallback` / `drawer` / `browser` / `wan_image` / `embedding`（`image` 兼容保留，`wan_image` 供 `wan_gif`）+ 可选 `models.byGroup`（按群覆盖 + 全局回落，`vision_fallback` / `wan_image` 支持 `null` 显式禁用，`embedding` 全局独占） | 没有任何模型类 env 变量；可经主人私聊 `config` 工具的 `models_switch` / `models_clear` / `models_disable` 管理，均需 `restart` 生效。远程生图通道由 `fish.config.json` 的 `drawRemote` 决定，不看 `models.image` |
| `config/auth.json`（模板 `config/auth.example.json`，0600） | 纯 API key：`providerId → { key }`（含语音用的 `qwen-token-plan-cn`） | `npm run creds show` 只报长度；key 只驻内存，绝不进 prompt / 日志 / 仓库 |

- **语音**：`voices[人格名]` 是唯一音色来源，**无兜底**，没配 = 该人格没有语音（`voice_off`）。主路径 `engine: "qwen-tts"`（`url` / `model` / `voice` 必填，`provider` 缺省 `qwen-token-plan-cn`，key 由宿主运行时从 `config/auth.json` 现读注入内存）；本地 GPT-SoVITS（省略 engine 或 `gpt-sovits`：`url` / `gptModel` / `sovitsModel` / `referWav` / `referText` 必填）为兼容引擎。把 `apiKey` 写进 `fish.config.json` 会被整块拒绝。
- 四大协议 `baseUrl`：`openai-completions` / `openai-responses` 带 `/v1`；`anthropic-messages` **不带** `/v1`；`google-generative-ai` **必须带** `/v1beta`。`compose.yaml` 的 `NO_PROXY` 必须含 `cliproxyapi` / `sixty` / `dailyhot` / `sandbox` / `browser` / `host.docker.internal`。
- 已删除、写了只告警的旧键：`thinkingLevel`（改 `thinking`）、`engage.freeBrowseChance`（改 `engage.freeBrowsePerHour`）、`ambientMinIntervalSeconds` / `watchAmbientChance` / `engagement`、`ambientChance` / `ambientChanceByGroup`、`salvagePlainReply`、`compact.maxEntries` / `maxChars`、`browserScreenshotSend`（浏览器截屏直发已下线，`browser/` 目录下的截图没有直发出口）。

### 群搭话策略速调（模糊说法 → `engage` 参数）

全部写在 macmini `~/yugang/fish.config.json` 的 `engage`（全局默认）与 `engage.byGroup.<群号>`（单群覆盖，未写键回落全局），**mtime 热加载，下一秒即生效，无需重启**。

- **机制速记（免翻 `src/channel/engage-next.ts`）**：
  - `freeSeconds`（读消息拍长）与 `freeBrowsePerHour`（安静时主动启动频率）**完全解耦**；
  - 没新消息且未到主动计时时**绝不触发 agent turn**；
  - 主动启动采用**无欠账 ±30% 均匀抖动间隔**（均值 `M = 60 / rate` 分钟，每次在 `[0.7M, 1.3M]` 内抽签），绝不为了凑期望在短时间内连发；群里只要有新消息 / `@` / 播报立刻**顺手重置计时**；宵禁时段（本地 `02:00–09:00`，左闭右开）**暂停不累加**且不提交普通消息拍（`@` 必答照常），其余时段无发言时段限制。

| 用户的模糊说法 | 对应字段（`engage` 或 `engage.byGroup.<群号>`） | 换算公式 / 常用档位 |
|---|---|---|
| 「每 N 分钟看一眼群里新消息 / 自由拍 N 分钟」 | `freeSeconds`（15–3600，秒） | `N × 60`（小群 `60`–`180`，大群降频 `600`–`1200`） |
| 「安静时每小时自己启动 / 主动找话题 X 次」 | `freeBrowsePerHour`（0–12，可小数，`0` = 关） | 直接填 `X` |
| 「大概每 T 分钟（或 H 小时）自己启动一次」 | `freeBrowsePerHour` | `60 / T` 或 `1 / H`：15 分钟=`4`（10.5–19.5 分）、30 分钟=`2`（21–39 分）、40 分钟=`1.5`（28–52 分）、1 小时=`1`（42–78 分）、2 小时=`0.5`（84–156 分）、4 小时=`0.25`（2.8–5.2 时） |
| 「大群一次最多读最近 K 条普通消息」 | `freeBatchMax`（1–200，条） | 直接填 `K`（超出丢最旧） |
| 「被 `@` 时最多带多少条群背景 / 发起人最近几条」 | `answerContextSize`（1–100）/ `answerSenderHistorySize`（0–20） | 不设 = 全量未读；`answerSenderHistorySize: 0` = 关 |

- **调参三步**：① `scripts/fish.sh probe` 查群名对应群号；② 在 macmini 原子改写 `~/yugang/fish.config.json`（或主人私聊用 `config` 工具点路径 `set`，如 `engage.byGroup.<群号>.freeBrowsePerHour`；不要写已废弃的 `freeBrowseChance`）；③ 在 `fish` 容器内跑 `loadFishConfig()` + `engageSettingsOf(r.config, "qq:group:<群号>")` 核验 `problems: []` 与三群生效值。

## 故障分流

| 症状 | 先看一眼 | 详见 |
|---|---|---|
| 群里彻底没反应；`probe` 超时；日志无新 `[fish] gate` | 宿主 `nc -z 127.0.0.1 3001`、`pgrep -x QQ` | `references/troubleshooting.md` §1；QQ 起不来 / NapCat 不注入 / 登录态失效 → `mac-qq-napcat` skill |
| 有消息进来但不回 / 话少 / 答非所问 / 回得快或慢 | `[fish] gate … -> skip:` / `enter:`、`自由拍 … 提交`、`这一轮没答上来`、`零出口轮`（外置 planner 已退役，自由拍由主模型单跳自判 `[潜水]`） | `references/troubleshooting.md` §2；风格观测/回放 → `npm run style:eval` / `npm run replay -- chatlog`（详见 `yugang-offline-replay` skill） |
| 模型报错、`ping` 失败、额度 / 余额 | `fish.sh ping`、`fish.sh quota`、`npm run creds show` | `references/troubleshooting.md` §3 |
| 语音没声音 | `voices` 配置、`[鱼缸] 语音合成失败` | `references/troubleshooting.md` §4 |
| 视频看不了 / 合并转发不展开 / 新闻没发 / 表情包导不进 | 工具错误码 + 对应日志行 | `references/troubleshooting.md` §5 |
| 鱼记不住 / 记歪了 / 别的群知道私聊的事 / 要删敏感记忆 / 要晋升公有记忆 | `fish.sh memory --profiles` / `--memories` / `--pending` / `--report` | `references/memory.md`；写库与晋升流程见 `yugang-memory-ops` skill |
| 表情包召回率 / 发图率 / 打标质量 | — | `yugang-meme-eval` skill |
| 梗百科召回 / 预匹配误报 / `slang_lookup` 漏召 | — | `yugang-slang-eval` skill |
| 鱼该接话时不出声 / 不该插话时乱接 / 风格与潜水率回放 | 外置 `planner` / `fish.sh planner` 已退役，改为单跳群聊窗口 + 主模型自判 `[潜水]` | `npm run style:eval` / `npm run replay -- chatlog`（`yugang-offline-replay` skill） |

## Common Mistakes

- **双进程写同一个 `var/fish.db`**：容器鱼在跑时，宿主机 `npm run up` / `deploy` / `start` 会被护栏拒绝——别绕。`scripts/memory.ts` 的写模式（`--delete` / `--delete-person` / `--clear-profile` / `--promote` / `--promote-person` / `--approve` / `--reject`）检测到活鱼同样拒绝（退出码 2）；**不要对活鱼加 `--force`**，按 `yugang-memory-ops` 的停鱼四步走。
- **`ubuntu-5090d` 给 Magnitude 换模型必须同步改 8895 shim**：鱼缸经 `18195 → 8895` 走 `~/magnitude_openai_shim.py`，该脚本会把所有请求强行覆写为硬编码的 `DEFAULT_MODEL`；只跑 `magnitude models load` 不改 `DEFAULT_MODEL` 并 `sudo systemctl restart magnitude-openai-shim.service`，来一条鱼缸请求就会立刻把新模型 `Replacement` 顶回旧模型（完整步骤见 `home-ai-service` skill）。
- **只重启 QQ 时不要顺手重启鱼**：`src/qq/onebot.ts` 自带指数退避重连（1s→30s）与 90s `get_status` 心跳探测，native QQ 起来后鱼自动重连；`scripts/qq-restart.sh` 默认也只动 QQ。
- **不要删 `var/sent.json`**（幂等表，删了崩溃恢复会重复发）、不要手改 `var/fish.db`（transcript 与 pi-durable 状态一体）。
- `这一轮没答上来` 多数是模型 / 额度 / 网关问题，先 `ping` / `quota`，不要靠重启。
- 协议端失联时 fish healthcheck 仍显示 healthy（它只 `pgrep` 进程），排查先探 3001。
- **macmini 非交互 SSH `git fetch` 超时或报 `Error in the HTTP2 framing layer`**：非交互 SSH 不会加载系统代理，直接 `git fetch` 会裸连 `github.com:443` 卡 75 秒超时或 HTTP/2 断流；部署前须加载 `~/yugang/.env`（`HTTPS_PROXY=http://127.0.0.1:7897`）并加 `-c http.version=HTTP/1.1`（`fish.sh deploy` 已内置）。
- `docker compose exec -T` 在多行命令里要加 `</dev/null`。
