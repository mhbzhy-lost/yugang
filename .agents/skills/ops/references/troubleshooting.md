# 故障排查手册

只写当前现状；每条都先核对过对应 `src/` 源码。日志行均来自鱼日志（`fish.sh log` / `docker compose logs fish`），形如 `[HH:MM:SS] [鱼缸] …` 或 `[fish] gate …`。

## 1. QQ 掉线 / 协议端恢复

**鱼自带重连，重启 native QQ 后不需要重启 `yugang-fish`。** `src/qq/onebot.ts`：

- 断线后指数退避自动重连：首次 1s，逐次翻倍封顶 30s（`min(30_000, 1000 × 2^attempt)` + 抖动），连上即清零计数。
- 心跳探测：90s 无活动即发 `get_status`，探测超时判为断链并走同一套重连。
- 重连本身**不打日志**；恢复的证据是后续不再出现 `[鱼缸] OneBot WebSocket 异常`，且新群消息恢复 `[fish] gate … -> enter:`。

判断顺序（macmini 宿主）：

1. `nc -z 127.0.0.1 3001`——WS 在听吗？不在 → 协议端问题，往下。
2. `pgrep -x QQ`——QQ 进程在吗？RSS 恒 32KB = Gatekeeper 冻死。
3. `bash scripts/qq-restart.sh`——默认只 `launchctl kickstart -k gui/$(id -u)/com.yugang.qq-native`，然后每 2s 探 3001、最多等 60s（`WS_WAIT_SECONDS`）；就绪即写 `var/qq-restart.stamp`。日志在 `var/qq-restart.log`；超时提示「QQ login may require manual QR scan」。
4. 等 1–2 个退避周期，看鱼日志是否恢复 `enter:`；**仅当** QQ 已就绪、鱼却持续没有 `enter:` 时才 `scripts/qq-restart.sh --restart-fish`（或 `docker compose restart fish`）。
5. 登录态校验：NapCat WebUI 宿主 `127.0.0.1:6099`。协议端深度恢复（不注入、登录态失效、版本漂移、Gatekeeper 拦截）→ `mac-qq-napcat` skill。

定时重启：`com.yugang.qq-restart`（`--install-launchd` 安装）每日 05:00 调 `--scheduled`，距上次成功重启 `<44h` 自动跳过（读 `var/qq-restart.stamp`）⇒ 稳定每 48h 重启一次。`--uninstall-launchd` 卸载；`--force` 忽略冷却立即重启。可用环境变量覆盖：`QQ_LAUNCHD_LABEL` / `SCHED_LAUNCHD_LABEL` / `ONEBOT_WS_PORT` / `FISH_SERVICE` / `MIN_INTERVAL_HOURS` / `WS_WAIT_SECONDS`。

`fish.sh probe` 报 `get_login_info` 超时 = 协议端没起 / 端口不对 / token 不对（`.env` 的 `ONEBOT_TOKEN` 须与 NapCat `onebot.json` 一致）；WebUI 登录状态才是唯一可信来源。

## 2. 不说话 / 话少 / 答非所问

### 2.1 先看闸：`[fish] gate <chatKey> <昵称> -> <verdict>`

`src/qq/gate.ts` 的判决**只有**这些值（日志出现别的枚举 = 文档过期，以源码为准）：

| verdict | 含义 | 要做什么 |
|---|---|---|
| `enter:private` | 主人私聊 | — |
| `enter:mentioned` | 任何人 @（含裸 @），必答、零模型调用 | — |
| `enter:free_pass` | 非 @ 群消息，进自由拍收集器（非必答，零出口合法） | — |
| `skip:stranger_private` | 陌生人私聊 | 设计如此 |
| `skip:group_not_allowed` | 群不在 `.env GROUPS` | 改 `GROUPS` 后重启 |
| `skip:next_pending` | 没被 @ 的自带 / 引用合集，零成本丢弃（id 缓存 10 分钟） | 想让它看合集就 @ 它 |
| `skip:curfew` | 宵禁闸 | 见 §2.2 禁言时段 |

另有 `shard:closed_drop`：收集器不收（窗口已关 / 竞态），宁少勿答，留日志丢弃。

### 2.2 消息进模型的两条通道

- **@ 必答轮**：按「群 + 发送者」攒 **10 秒静默**（`src/qq/debounce.ts`，固定 10000ms），静默满才整组提交；同发送者新消息重置计时并并组，不同发送者各自独立。引用锚点 = 整组最后一条。主人 `/` 指令与私聊**不走**这条延时。
- **自由拍（非 @）**：`src/channel/engage-next.ts` 每 `engage.freeSeconds`（缺省 60s，15–3600）一拍，把这段时间全部发送者的非 @ 消息合成一轮 ambient；单拍上限 `engage.freeBatchMax`（缺省 50，1–200，超出丢最旧）。空拍不提交；另有一条与拍长解耦的静默计时：纯安静累计到 `engage.freeBrowsePerHour`（缺省 1 次/小时，0–12，间隔 ±30% 抖动；群聊活跃即重置、禁言时段暂停、不欠账）的采样间隔即起「主动交流机会」轮（`src/app/runtime.ts`）。
- **宵禁时段**（`src/channel/curfew.ts`，本地时区，左闭右开）：仅宵禁 02:00–09:00，其余时段（含原午休 / 晚饭）无发言时段限制。宵禁内不提交拍、不掷自主门，消息留收集器到解禁第一拍；**@ 必答不受影响**。

自由拍日志：`自由活动模式启动 <chatKey>`（群首次进拍）/ `自由拍 <chatKey> 提交 N 条` / `自由拍 <chatKey> 超限丢弃 N 条` / `自由拍 <chatKey> 自主门开` → `主动轮提交（browse 门开）` 或 `主动轮放弃（忙）` / `自由拍丢弃 <chatKey> N 条（<原因>）`（stop 时丢弃）。
没有 `提交` 行的三种正常原因：空拍、禁言时段、本拍撞上在途轮 / 换页 / 有人正在攒 @ 组（让行，下一拍补上）。连续多拍都没有才异常。

### 2.3 答非所问

| 现象 | 看哪里 |
|---|---|
| 回得太快 | 只有 `/` 指令回执与私聊例外；其余群消息都应经 10 秒窗口 |
| 只回半句 / 拆成两轮 | 同发送者 10 秒内应并组；日志同一发送者短时间两次完整轮才是异常 |
| 引用错人 | 查 `fish.outbox` 的 `quoteId` 与本轮触发消息是否一致 |
| 前面几句当没看见 | @ 轮背景 = 已读标记到锚点的全部未读（recent 30 条封顶）；设了 `engage.answerContextSize` 才截最近 N 条，被截的当看过（设计如此） |
| 完全没回 | `会话忙，丢弃待定组 N` = 撞上换页；`在途环境轮，丢弃待定组` = 非必答组让行；`在途环境轮，@ 轮排队等待` → `@ 轮等待未清，转忙碌语`。待定窗口只在内存，重启即丢（宁少勿答） |

### 2.4 轮内：没答上来 / 零出口

- `这一轮没答上来：<原因>`：模型调用失败（key / 余额 / 网关 / 超时），先 §3。`模型错误，轮内重试 n/N` 是轮内自愈。
- `零出口轮：模型没调 say_*，提醒补跑 1 次`：必答轮（@ / 私聊）模型正常结束却没调任何 `say_*`，宿主追加一条提醒补跑一次（`src/zero-egress-nudge.ts`）；`提醒补跑后仍未调 say_*` = 仍未开口。**普通正文永不自动发送**。ambient / 主动轮 / 新闻轮零出口合法，不打这行。
- 群里冒出「我去…稍等」「新表情到货」：重耗时工具执行时宿主经 outbox 发的机械提示（`prompt/messages/*.jsonc` 的 `working_*`），不是模型发言。

### 2.5 整群彻底不说话：先看 outbox 队首（`src/fish/drain.ts`）

| 日志 | 含义 |
|---|---|
| `丢弃中断的发送 Ns` | 队首停在 `sending` 超过 **30 秒**（`STUCK_SENDING_MS`），丢弃不重发，会话自愈 |
| `丢弃过期消息（Ns 前）` | 排队超过 10 分钟的消息直接丢弃 |
| `发送未发出，丢弃队首：…` | OneBot 未连接等「确定未送出」（`notSent`），直接丢 |
| `发送失败，保留 sending 不重试：…` | 发送异常 = 状态不确定，保留 `sending` 不翻回 `queued`（宁少勿答），等 30 秒自愈；该会话 drain 停止，其它会话不受影响 |
| `补发 N 条` / `退出前补发 N 条` | 启动 / 退出时只补 `queued`；`sending` 不补 |
| `ID … already belongs to …` + `Session failed after a storage error` | 外部脚本写库撞号，**必须重启鱼**（见 `memory.md` 写库护栏） |

## 3. 模型不通与额度

```bash
scripts/fish.sh ping                 # models.main：provider / model / baseUrl / 凭据状态（只报已加载 / N 字符）+ 最小补全耗时与用量
scripts/fish.sh quota [provider]     # deepseek（/user/balance）、zai-coding-cn（小时 / 周额度）；订阅渠道与其余 provider 标 unsupported，缺 key 标 unconfigured
scripts/fish.sh npm run creds show   # 每个 provider 有没有 key、多少字符
```

- `没有拿到 key` → `npm run creds import` 或手写 `config/auth.json`。
- `400 … unsupported field "max_completion_tokens"` → 该 provider 缺 `compat.maxTokensField: "max_tokens"`。
- 换模型：主人私聊让鱼用 `config` 的 `models_probe` 先探测（真实最小请求、不改配置），成功再 `models_switch`（可带 `group` 写 `models.byGroup` 按群覆盖；用 `models_disable` 为指定群写 `null` 显式禁用 `vision_fallback` / `wan_image`；用 `models_clear` 清除群覆盖或全局可选角色），然后 `restart` 生效；或直接编辑 `config/models.json` 后重启。
- 订阅渠道（Codex / Claude / Gemini）经 `cliproxyapi` sidecar；凭据过期见 `SKILL.md`「订阅网关登录刷新」。核对四大协议 `baseUrl` 与 `compose.yaml` 的 `NO_PROXY`。
- `ping` 把 `stopReason: error/aborted` 判失败，不会把网关错误文本误判为通。

## 4. 语音（`say_voice`）

排查顺序：

1. 鱼日志 / 模型侧 `voice_off`（「现在还没有语音能力」）：该会话人格在 `fish.config.json` 的 `voices` 里没条目。**没配就是没语音**，不兜底。
2. `voice_too_long`：单条 > 200 字（`VOICE_MAX_CHARS`），模型应改用文字。
3. `[鱼缸] 语音合成失败` → 模型收到 `voice_failed`：
   - `qwen-tts`（主路径）：`config/auth.json` 缺 `provider`（缺省 `qwen-token-plan-cn`）的 key → 运行时 `readAuthKey` 取不到，合成 401/403；`url` / `model` / `voice` 缺一在热加载时就被 `checkVoices` 拒；上游返回的阿里云公网 OSS 默认端口 `http://` 链接会自动安全升级为 `https://` 再走 DNS + TLS 校验，非公网阿里云 OSS 的 `http://` 仍以 `tts_download_blocked:blocked_scheme` 拒收。云端 URL 不受容器网络影响。
   - `gpt-sovits`（兼容引擎）：`lsof -i :9884` 看服务在不在，`launchctl kickstart -k gui/$(id -u)/com.yugang.tts.elysia4`；`~/tts/tts.log` 有 `LookupError … Resource 'cmudict' not found` = NLTK 数据丢了：`~/tts/GPT-SoVITS/.venv/bin/python -m nltk.downloader -d ~/nltk_data cmudict`（症状是 200 + 0 字节空音频）。
4. 合成成功但没发出：出口闸错误码（`validateOutbound`）——`say_once`（本轮静默防刷屏上限 `SAY_ROUND_LIMIT = 6` 触顶）、结构 / 溯源校验拒绝，与 `say_words` 同一套；入队后按 §2.5 看 outbox。

配置缺字段在热加载时告警并拒掉该音色（`tts_profile_incomplete` / `tts_reference_incomplete`），不会让服务端沿用上一人格状态。

## 5. 视频 / 合并转发 / 新闻 / 表情包导入

### 合集（合并转发）
- 没 @ 的合集一律 `skip:next_pending`（自带与引用都一样）；想让它看就 @。
- `补展开最近合集` = 展开成功，内容在该轮 user 消息最前面。
- 背景栏里的合集永远是 `[转发合集（内容略）]`，防连发撑爆上下文——设计如此。

### 群视频看不了
- 短视频与群文件先登记为 `[视频 qqvideo:… 文件名]`，`video` 填 `ref`；B 站填 `url`，二选一。附件按群登记、按人格会话记已见，24h 过期、每群最多 200 项（`src/media/inbound-video.ts`）；不认识 / 过期的 ref 不能靠手写路径绕过。
- 只抽关键画面，无声音 / 完整台词；下载上限 100 MiB、只取前 30 分钟、最多 6 帧（`src/media/video.ts`）。
- 核对：协议是否真收到 `video` / `file` / `group_upload`（`视频附件登记失败` 日志）、`VIDEO_PYTHON`（PyAV）、视觉模型状态。坏文件 / 超限 / 下载 / 抽帧 / 描述失败都有明确工具错误。

### 新闻没发
`news.at` 是开始备料，不是播报时刻；`news.preparationMinutes` 窗口内目标群只处理新闻：@ 收到「正在准备新闻哦，请稍后。」且不补答，非 @ 留自由拍——设计如此。目标群必须 ∈ `.env GROUPS`。

日志顺序（`src/external/news-job.ts`）：`新闻备料尝试 <day> <group> N/4` → `新闻备料完成` → `新闻已入队` → `新闻发送核对 … sent=N outbox=…`。失败码：`attempts_exhausted`（首次 + 最多 3 次重试耗尽）、`news_timeout`（越过 publishAt）、`missed_window`（重启后超过 2 小时的陈旧成品，不补发）。入队 ≠ 送达：`outbox=queued/sending` 要结合 §2.5 队首规则看。

### 表情包导入
主人把图放进 `<MEDIA_ROOT>/meme-inbox/`（固定目录，只认 jpg / jpeg / png / gif / webp 的**直接子文件**），让鱼导入：`meme_import` 登记 → 逐张 `look` → 结合群聊逐张 `meme_add`。

1. `fish.sh memes` 看库存与索引路径。
2. `meme_import` 回执：`meme_import_nodir`（目录不存在）/ `meme_import_denied`（不可读）/ `meme_import_linkdir`（是符号链接）/ `meme_import_empty`（没有可收图）。
3. `meme_import_master`：这一轮不是主人触发，导入只给主人。
4. `meme_add_import_outside`：这张不在**本轮**清单（清单只活当前 round，换轮 / 异常 / 中断即清）；重新 `meme_import`。每批最多 50 张，`cursor` 续批。
5. 看图额度：普通轮 `look` 最多 2 张，导入轮按清单放宽（上限 50）；`/关看图` 后连导入轮也看不了（`/开看图` 恢复）。
6. 重复图按 md5 去重，库里已有就不会再入——预期行为。
7. 群里来的 `.gif`：`gifAutoCollect=false`（缺省）时随 ambient 轮进上下文并附「值得收就用 meme_add 收它」双边标记，收不收当轮判断；`meme-inbox/` 里的动图必须走导入清单。
