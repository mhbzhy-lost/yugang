# Slice 1 核心主链路 · 黑盒行为规格（脱敏 · QQ 单平台）

## 0. 术语与全局约定
- **会话键**：群 `qq:group:<群号>`、私聊 `qq:private:<QQ号>`；带人格时追加 `#<人格名>`。格式不合法一律按拒绝处理（fail-closed）。
- **必答轮**：群聊被 @ 的消息组、或私聊消息触发的模型轮；**自由拍**：群聊非 @ 消息按拍合并成的轮（非必答，模型可静音）。
- 时间一律本地时区；运行日志前缀 `[鱼缸]`。
- 所有「拒绝 / 静默」= 不触发模型调用、零出站、不进摘要与长期记忆。
- 回执文案一律经出站队列发送，绝不进主模型上下文。

## 1. 实测真值表（Room 2 必须逐项核对）

| 项 | 实测生效值 |
|---|---|
| 每轮发言上限 | **6**。`say_words` / `say_media` / `say_meme` / `say_voice` 共用同一计数；**不区分** @ 轮 / 自由拍 / 私聊；配图、语音同样计数；被拒的调用不计数；计数仅在内存，重启清零；超限回「这一轮发得太密了，先停一下」 |
| 合并窗口 | 15 s，按「会话 + 发送者」键；同发送者新消息取消重计；无最长等待上限；仅内存，重启丢弃 |
| 自由拍 | 拍长 `engage.freeSeconds` 默认 60 s（15–3600，可按群覆盖）；每 1 s tick；单拍上限 `engage.freeBatchMax` 默认 50（1–200） |
| 自主开口 | `engage.freeBrowsePerHour` 默认 1（0–12，可小数，0=恒关）；目标间隔 T = (3600/rate) × (1 + (2r−1)×0.3) 秒 ∈ [0.7, 1.3]×3600/rate；且需群内安静满 12 min |
| 宵禁 | **02:00–09:00** 本地时区，左闭右开；**无配置项**；只拦自由拍提交 / 自主开口，不拦 @ 必答与私聊 |
| 出站配速 | `sendPacingSeconds` 默认 6 s（0–60，0=关）；同会话相邻两次实际发送最小间隔；发送失败回滚配速槽 |
| 出站字数 / 行数 | 无总字数上限；未被 @ 的自由接话轮单条 ≤ 4 段；`say_words` 群聊每次最多 3 条 |
| 重复检测 | 归一化（去空白 + 去 `，。！？、,.!?~～…` + 小写）后与本会话最近 **200** 条已发文本相同即拒 |
| 抄袭检测 | 与本会话最近 **40** 段思考 / 工具结果最长连续重合 ≥ **24** 字符即拒（两侧 http(s) 链接先抹掉） |
| 链接白名单 | 每轮最多 40 条，轮末清空；只认本轮工具结果里出现过的 URL 与本轮看过的 B 站视频链接；scheme 归一小写、尾部标点剔除 |
| `BYPASS_GROUPS` | 允许该群群友在 `/draw` 描述里用 `pos:` / `neg:` 直通段；主人恒允许；留空 = 仅主人 |
| `DRAW_GROUPS` | 允许该群群友使用 `/draw`；主人恒允许；留空 = 仅主人 |
| `privateWhitelist` | 非主人私聊放行，但仅 `/new`、`/查询可用人格`、`/人格`、`/切换人格 <名>` 可用，其余静默；**永不视为主人** |
| Outbox 重试 | **无重试**：发送方明确「未发出」→ 丢弃继续下一条；状态不确定 → 留在发送中不重发；发送中超龄 → 丢弃 |
| Outbox 过期 | 待发 > 600 s 丢弃；发送中宽限 = max(30 s, 配速 + 板块跨度 + 15 s) |
| 幂等键 | 会话键 + 本轮工具调用 id（多气泡再追加气泡序号）；回执 = 命令名 / 忙态 / 开场白 + 触发消息 id；已发送记账按键去重，记账失败只告警 |
| 换页阈值 | `compact.maxTokens` 默认 100000（1000–1000000）；`byModel[provider/model]` > `byModel[provider]` > 全局；按最近一次真实请求 usage 的 input + cacheRead |
| 熔断 | 硬不可用 **1 次**即熔断；瞬态错误连续 **2 次**；冷却 180 s；到期只放 1 个探针 |

## A. OneBot v11 / NapCat 接入

### A1. 连接
- 地址取 `.env` 的 `ONEBOT_WS_URL`；`ONEBOT_TOKEN` 非空时以查询参数 `access_token=<URL 编码后的 token>` 追加（已有 `?` 则用 `&`）。
- 首次连接握手超时 15 s；失败报「连不上 OneBot WebSocket」或「OneBot WebSocket 握手超时」。**首次连接失败不自动重连**。
- 自动重连仅在「至少成功连上过一次」后启用。第 n 次重连延迟 = base + jitter：base = min(30 s, 1 s × 2^min(n,10))（1,2,4,8,16,30,30…），jitter 为 [0, min(1000, max(200, 0.2×base))) 毫秒内整数；成功后计数归零。
- 心跳：活跃超时 90 s；每 30 s 检查一次；静默满 90 s 发 `get_status` 探测（超时 10 s）；探测失败立即断链并走重连；任何收到帧都刷新活跃时间。

### A2. 出站动作调用
- 请求 `{action, params, echo}`，echo 为「yg + 递增序号」，响应按 echo 匹配。
- 响应 `retcode` 非空且非 0 → 失败「OneBot 返回 <retcode>」；单次调用超时 20 s → 「<action> 超时」；连接断开 → 所有在途调用以「连接已断开」失败。

### A3. 入站帧分类
- 带 echo 且匹配在途调用 → 动作响应。
- `post_type = meta_event` → 只记录 `self_id`（更新自身账号），不向下游发事件。
- `post_type = notice`：`friend_recall` → 撤回回调后结束；其余群通知先旁路采集（失败只记日志）；`group_upload`（含 group_id / user_id / file.id、非自己发送、且该群允许视频）→ 转换为一条群消息（文件段）；戳一戳 → 进入回戳调度；都不产生模型轮。
- `post_type = message` → 进入标准化。

### A4. 消息标准化
- `message` 可为 CQ 码字符串或段数组；同一会话入站严格按到达序号串行处理，不同会话互不阻塞；缺 group_id / user_id 的帧丢弃。
- 文本拼装：text 原样；at → 文本；image → `[图片#n]`；video → `[视频#n]`；record → `[语音#n]`；json 卡片 → `[卡片#n]`（无 id 则 `[卡片]`）；reply / forward 段只记 id；QQ 小表情 / 动画表情只在模型可见文本中原位还原为 `[斜眼笑]` / `[动画表情：名]`，不参与门闸判定；空白折叠为单空格并去首尾空白。
- 昵称：群名片 → 昵称 → 用户号字符串。
- 门闸前置：私聊消息恒视为「被 @」；裸 @（门闸文本为空）文本置为「（被 @ 了一下，没说话）」；非 @、无引用、无合集且门闸文本去掉 @ 后只剩标点 / 符号 / 空白 / 表情 → 丢弃；门闸文本为空且非 @ 无引用无合集 → 丢弃。

## B. 规则闸与路由

### B1. 准入（私聊）
1. 发送者 = `MASTER_QQ` → 放行（主人）。
2. 发送者在热配置 `privateWhitelist` → 放行（好友），命令子集见 C4。
3. 其余 → 拒绝（陌生人，静默）。

### B2. 准入（群）
- 群白名单按 `.env GROUPS`（逗号分隔）：**未配置 → 所有群拒绝**；显式空 → **所有群放行**；非空且不含该群 → 拒绝。白名单对所有人（含主人）生效。
- 群内判定顺序：① 被 @ → 放行且**必答**（进合并窗口）；② 回复合集或自带合集但未 @ → 拒绝且**不展开**；③ 其余（含「引用回复鱼但未 @」）→ 放行且**非必答**（进自由拍收集器）。
- 宵禁不在闸层拦，在自由拍提交层拦。

### B3. 合并窗口（@ 路径）
- 键 = 会话 + 发送者；15 s 静默合并；同发送者新消息取消旧计时重计；不同发送者互不干扰。
- 整组最后到达的一条为引用锚点；组内任一条 @ 鱼 → 整组必答；任一条回复了他人 → 开口时带引用样式。
- 窗口首次绑定会话与人格，期间切人格不影响该组归属；pending 仅内存，重启丢弃不补发。

### B4. 自由拍（非 @ 路径）
- 每群一个收集器；每 1 s tick 现读配置；拍长 `engage.freeSeconds`（可按群覆盖）；到拍把全部发送者消息合成一轮。
- 背压：会话忙（在途轮 / 换页 / 收图）→ 本拍不提交、消息留到下一拍；有正在攒的 @ 组 → 让行；提交失败 → 整拍原子回收进队首并入下一拍（**绝不丢**）。
- 宵禁 [02:00, 09:00) 不提交拍，消息留存顺延到解禁。
- 单拍上限 `engage.freeBatchMax`，超出丢最旧并计数日志（唯一有损点）。
- 拍末防硬切：满拍时若最近 min(8 s, 拍长/3) 内有新消息 → 顺延；自满拍起最多顺延 min(20 s, 拍长)。

### B5. 自主开口计时
- 按群累计静默时长，累计到 T 开门（窗口 id 前缀 `free-`）；开门即清零（无结转）；群活跃（拍放行 / 让行 / @ 轮）清零；未读缓冲 / 在途评估 / 会话忙 / 宵禁只暂停不重置；单 tick 增量封顶 10 s；需距群内最近一条消息安静满 12 min。
- 旁听状态词（窗口头）：被 @ → 「有人@了你」；连续未开口拍数 > 0 → 「已连续潜水 N 拍」；连续开口拍数 > 0 → 「已连续接话 N 拍」；否则「旁听中」。开口或贴表情 = 开口（潜水清零、接话 +1），否则潜水 +1、接话清零；切人格重置。
- 自由拍模型可不调发言工具直接输出静音标记 `[潜水]`（零出口、不补跑）；@ 必答轮与私聊不可静音。

### B6. 名单语义
- `BYPASS_GROUPS`：仅影响 `/draw` 的 `pos:` / `neg:` 直通；主人恒允许；留空 = 仅主人。
- `DRAW_GROUPS`：仅影响群友能否用 `/draw`；主人恒允许；留空 = 仅主人。
- `/draw` 回执：用法「用法：/draw <自然语言描述>…」；总开关关 → 「本地画图总开关已关闭，暂不可用。」；未配置本地服务 → 「未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。」；在途 → 「当前已有画图任务进行中，请稍后再试。」

## C. 会话与人格

### C1. 会话
- 一群一会话：映射键 = 会话键（默认人格）或 `会话键#人格名`；人格持久化于会话级文档，缺省「默认」；悬空人格名（目录不存在）回退「默认」。
- 群档案（群名 / 成员等）首次见到时抓取一次。

### C2. 人格
- 9 个，按本地化排序：claude、gemini、grok、qwen、凯尔希、爱莉希雅、长征机、鲸鱼娘、默认。
- 每个人格目录：人格正文（必须）、可选背景词条、可选群聊 / 私聊补丁（不得带开场白）、开口分寸、可选开场白（前 6 个有，长征机 / 鲸鱼娘 / 默认 无）。
- 切换成功 → 持久化，回「切换完成，当前人格：X」，有人格图则附 `personas/<名>.png`，有开场白则无引用补发一条。

### C3. 命令路由顺序
`/draw` → `/截图` → `/eh` → `/avscan` → `/coding` → `/help`（别名 `/帮助`）→ `/chat-draw` → 好友私聊子集 → 非主人静默 → 主人专属（`/draw-direct`、`/meta`、`/记忆`、`/关注*`、`/人格`、`/new`、`/压缩`、`/开看图`、`/关看图`、未知 `/xxx`）。`/记忆`、`/关注*`、`/eh`、`/avscan`、`/coding`、`/截图`、`/chat-draw` 属其它域，Slice 1 只保留路由槽位与权限（非主人静默）。

### C4. 命令语义与回执
| 命令 | 权限 | 行为 / 回执 |
|---|---|---|
| `/help` `/帮助` | 主人任意平台；好友私聊；群需在宿主注入的 `/help` 允许群名单内（未注入 = 全拒；空 = 全放；非空须含该群）且非主人 30 s 冷却（冷却中静默） | 强引用回执；按场景三段文案（主人私聊 / 好友私聊 / 群聊 + 主人专属行），命令清单按各命令权限动态裁剪 |
| `/查询可用人格` `/人格` | 主人任意；好友私聊 | 「可用人格：{{list}}（用 /切换人格 <名> 切换）」 |
| `/切换人格 <名>` `/人格 <名>` | 主人任意；好友私聊 | 命中 → 见 C2；未命中 → 「没有这个人格：X。{{list}}」 |
| `/new` | 仅私聊（主人或好友） | 群聊 → 「/new 仅支持在私聊中使用；群聊换页请用 /压缩。」；忙 → 「正在忙，稍等一下再叫我」；成功 → 重置会话 + 重写工具面 + 销毁工作区，回「已开启全新的空白私聊会话，之前的对话已清空。」 |
| `/压缩` | 仅主人 | 强制换页；忙 → 忙态回执；成功 → 「已压缩：{{tokens}} tokens 换成新页（原 {{entries}} 条/{{chars}} 字）」；无可压 → 「这个会话没什么可压的」 |
| `/meta` | 仅主人 | 正文（剥掉 `[图片 xxx]` 占位后）恰为 `/meta`，大小写不敏感；取引用图，其次占位符图；读 PNG 文本块元数据 ≤ 25 MiB；无图 → 「请引用一张 PNG 图片发 /meta，或发 PNG 图时附带 /meta，即可直接提取正向 prompt（不经过主模型）。」 |
| `/开看图` `/关看图` | 仅主人 | 「已开看图」/「已关看图。网关视觉服务恢复后用 /开看图 重新打开」 |
| 未知 `/xxx` | 仅主人 | 「不认识的指令：{{cmd}}。可用：/help、/查询可用人格、/切换人格 <名>、/记忆、/压缩、/new（仅私聊）、/开看图、/关看图、/eh、/avscan」 |
- 好友私聊子集：仅 `/new`、`/查询可用人格`、`/人格`、`/切换人格 <名>`、`/人格 <名>`；其它静默。

## D. 编排与出口

### D1. 唯一出口
- 只有 `say_words` / `say_media` / `say_meme` / `say_voice` 能由模型主动发言，且仅模型可调；每轮合计上限 6（见真值表）。
- 未调用发言工具的正文、thinking、工具调用结果**永不出境**、不进摘要。
- 宿主直发（画图成品、机械回执等）一律经 outbox 入队；任何工具不得直接发送。

### D2. `say_words`
- `messages` 数组：群聊只保留前 3 条；私聊不限条数。
- 单条且群聊、2–3 行、≤ 120 码点、无列表前缀（`-` `*` `•` `·` `1.` `1)` `1、`）→ 自动拆成多条气泡；引用与 @ 只挂首条。
- 幂等键：多气泡 `会话:调用id:序号`，单条 `会话:调用id`。

### D3. 出站校验（逐条气泡，trim 后按序）
1. 空（全空白且无媒体 / 语音 / 文件）→「空消息，没什么可说的」
2. 段数（仅群聊未被 @ 的自由接话轮）：单条 > 4 段 → 拒。段 = 按空白 / Unicode 标点 / `~` `～` 切分；URL 整体一段；成对引号、书名号、括号本身不切；数字内标点、千分位、百分号、字母数字间连字符、字母间撇号不切。@ 轮、私聊、子代理回注轮不限。
3. Markdown：行首 `#`～`######`、``` 代码块、行首 `-` `*` `+` `1.` `1)`、表格行 `|…|`、`**加粗**`、行首 `>` → 「不要用 {{what}}」
4. 密钥 / 路径：`sk-` + ≥8 位；`/Users/`、`/home/`、`~/` 路径；`ey` 前缀 ≥10 位 token；`Bearer ` + ≥10 位 → 「里面有疑似 API key」/「里面有本机绝对路径」/「里面有本机路径」/「里面有疑似 token」/「里面有鉴权头」
5. 重复 → 「刚说过一样的话，换个说法或者别说」
6. 抄袭 → 「这段是从思考或工具结果里抄的（连续 N 字重合），自己重说一遍」
- 校验失败一律以工具错误返回模型，**禁止静默丢弃**。

### D4. 媒体 / 语音 / 文件
- 图：png / jpg / jpeg / gif / webp，校验文件头魔数；语音：wav / mp3 / silk / amr；文件：zip / cbz / tar / gz / tgz / txt / md / json / csv / pdf；≤ 32 MiB。
- 必须在允许根内：越界或软链越界 → 拒；`meme-inbox/` 硬拒；不存在 → 拒；文件头不符 → 拒。
- 语音与媒体互斥；文件与媒体 / 语音互斥。

### D5. @ / 引用 / 链接
- 主动 @：去重；`all` 禁；id 非空无空白 ≤ 64；最多 3 个；必须是本群成员（名单拿不到 fail-closed）。
- 引用：被 @ 或触发消息本身是回复 → 强制引用本轮触发消息；模型可指定本轮窗口内 `[m:N]` 消息 id，否则拒；同轮同目标只挂一次引用框。
- 链接：文本中每个 http(s) URL 必须在本轮白名单内，否则「这个链接不是你这轮工具结果里出现过的（…）」。

### D6. 零出口补跑
- 仅「@ 必答轮」结束且零发言、未补跑过、无直发类工具调用时追加一次提醒；群聊 pending 窗混入非 @ 消息 → 非必答不补跑；自由拍不补跑；静默轮（自动收表情包）禁止发言。

### D7. Outbox 两阶段
1. 入队即持久化，状态「待发」，attempts = 0。
2. 冲刷按会话串行。队首：
   - 「发送中」且年龄 ≤ 宽限 → 不动，排补冲定时器；
   - 「发送中」超龄 → **丢弃不重发**（日志「丢弃中断的发送 Ns」）；
   - 「待发」超 600 s → 丢弃（「丢弃过期消息」）；
   - 否则先原子标「发送中」再发。
3. 发送结果：明确未发出 → 丢弃继续；状态不确定 → 留在发送中不重发；成功 → 已发记账（幂等键去重）→ 摘除。
4. 多板块固定间隔整批原子排槽（新闻 3 s）。崩溃恢复：重启后处于「发送中」的记录按宽限规则判定，**绝不重发**。

## E. 配置与模型路由

### E1. `fish.config.json`
- 每次 取值检查 mtime，变了即重读（热）；文件不存在 → 内置默认；JSON 解析失败 → 沿用上一份好配置并告警 `[鱼缸] 配置 fish.config.json 解析失败：…`；非对象 → 「fish.config.json 不是对象，整份忽略」。
- 启动打印 `[鱼缸] 配置来源 <path>|内置默认`；热更新打印 `[鱼缸] 配置已热更新（file|default）`；问题逐条 `[鱼缸] 配置 <problem>` 告警但**不拒启**。
- 逐字段校验：非法值告警保留缺省；未知键告警；凭据样键名（apiKey / key / token / access / refresh / secret）出现在受控块任意一层 → **整块拒绝**。
- 退役键（salvagePlainReply / ambientChance / engagement / thinkingLevel 等）只告警。

| 字段 | 合法域 | 默认 | 生效 |
|---|---|---|---|
| `engage.freeSeconds` | 15–3600 | 60 | 热 |
| `engage.freeBrowsePerHour` | 0–12（可小数） | 1 | 热 |
| `engage.freeBatchMax` | 1–200 | 50 | 热 |
| `engage.answerContextSize` | 1–100 | 可选 | 热 |
| `engage.answerSenderHistorySize` | 0–20 | 可选 | 热 |
| `engage.byGroup` | 按群只覆盖显式键 | — | 热 |
| `sendPacingSeconds` | 0–60 | 6 | 热 |
| `thinking` | 布尔 | false | **重启** |
| `compact.maxTokens` | 1000–1000000 | 100000 | 热 |
| `compact.byModel` | `provider` 或 `provider/model` → tokens | 内置 `{cliproxyapi-claude: 90000}`，显式 `{}` 清空 | 热 |
| `toolTimeoutSeconds` | 5–600 | 30 | **重启** |
| `memeCooldownMinutes` | 0–240 | 8 | 热 |
| `uncensoredModels` | `provider` / `provider/*` / `provider/model` | — | **重启** |
| `drawRemote.enabled` / `provider` | 布尔 / gpt·wan·qwen·gemini | true / qwen | 热 |
| `slang.enabled` / `syncSlots` / `maxMissPerSync` | 布尔 / HH:mm 数组 / 1–50 | true / 03:30 / 20 | 热 |
| `asr.enabled` / `maxSeconds` | 布尔 / 5–300 | true / 60 | 热 |
| `screenshot.*` | enabled / maxMessages 1–15 / cooldownSeconds 0–600 / defaultTheme light·dark | true / 12 / 30 / light | 热 |
| `coding.*` | enabled / cooldownSeconds 0–600 / idleResetMinutes 5–240 / defaultTheme | true / 30 / 30 / dark | 热 |
| `privateWhitelist` | `^[1-9][0-9]{0,23}$` 字符串或数字数组 | [] | 热 |
| `voices[人格名]` | engine 枚举 | **无兜底，缺则 fail-closed** | 热 |
| `browserEnabled` / `browserMaxSteps` / `browserMaxPerRound` | 布尔 / 1–30 / 1–5 | false / 12 / 2 | 热 |
| `drawEnabled` / `drawBackend` / `drawMainBackend` | 布尔 / 枚举 | true / — / anima3.8b-wan | 热 |

### E2. `.env`
- 必填：`ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`MASTER_QQ`、`GROUPS`（空 = 所有群）、`PROTOCOL_QQ`。
- `QQ_ENABLED` 默认开（显式 `false` 才关）；`YUGANG_CONTAINER=1` 为容器单一开关；`COMFYUI_URL` 只认 `127.0.0.1`；`RENDERER_URL` 与 `RENDERER_TOKEN` 缺一即未配置。
- 已删除的行为变量（`COOLDOWN_MS` / `DAILY_QUOTA` / `QUIET_HOURS` 等）写了不生效；宵禁无配置项。

### E3. `config/models.json` 与 `config/auth.json`
- 顶层 `{models, providers}`；文件缺失 → 「找不到模型配置：<path>（先 cp 一份 config/models.example.json）」；`models` 非对象 → 「config/models.json 缺少 models（至少要写 models.main）」；未知角色 → 「models 里不认识的角色：<key>」。
- 角色引用 `{provider, model}` 必须成对非空；可选角色 `null` 等同省略；`vision` / `drawer` / `browser` / 子代理角色缺省 = `main`；`vision_fallback` 与 `fallbacks.vision` 互斥 → 「models.vision_fallback 与 models.fallbacks.vision 不能同时配置」。
- `byGroup` 键：QQ 群裸数字 / 其他 `<platform>:<id>` / 私聊精确小写 `private`；不合法 → 「models.byGroup 的群键「…」不合法：QQ 群请直接用裸数字群号…」；条目必须非空对象；`embedding` / `asr` 写进 byGroup 直接拒启。
- provider 不存在 → 「<where> 的 provider 不在 providers 里：…」；协议 baseUrl：openai-completions / openai-responses 带 `/v1`，anthropic 不带 `/v1`，google 带 `/v1beta`；代理只认 `providers.<id>.proxy`。
- 凭据只读 `config/auth.json`（`{type:"api_key", key}`）；缺失时角色 key 为空串**不阻断启动、运行时 fail-closed**（`wan_image` 例外：启动即抛「<where> 没有可用 API key：<authpath>」）；`creds show` 只报「已加载 N 字符」。

### E4. 兜底链与共享熔断
- 候选链 = 主模型在前 + `fallbacks.<role>` 去重保序；为空 → 「<label>: 缺少可用候选模型」；全败 → 「<label>: 全部候选模型尝试失败」。
- 熔断键 provider/modelId，**进程级共享**（跨角色跨会话）。错误分类：
  - 调用方取消（非 5xx）/ 上下文溢出 / 400 参数非法 → **不切不熔断**
  - 图片能力不匹配 / 内容审核（1301 / content_filter / 400+safety）→ 切、不熔断
  - **硬不可用 1 次即熔断**：连接拒绝 / 不可达 / DNS 失败 / 超时 / 连接重置 / fetch failed / socket hang up / SSE 首包无响应 / HTTP 401 402 403 502 503 504 520–524 / insufficient_quota / 余额不足；404 / 422 → 切并立即熔断
  - **瞬态连续 2 次熔断**：429 / 1302 / rate limit / 500 501 505 / overloaded / SSE 流中断 / 其它未知
- 冷却 180 s；到期 half-open 只放 1 个探针；探针成功 → 关闭并记「模型熔断恢复」；失败 → 重新打开；全链打开时按到期最早顺序降级尝试，**绝不全部拒发**；成功一次清零失败计数。
- 日志：「[鱼缸] <label> 降级 A -> B（kind）」「[鱼缸] 模型熔断打开 key（kind，冷却 Ns）」「[鱼缸] 模型探活失败，重新熔断 …」

## F-前段. 换页压缩
- **触发**：仅在完整轮结束后，最近一次真实请求 usage 的 input + cacheRead ≥ 阈值（`byModel[provider/model]` → `byModel[provider]` → `maxTokens`）；未超不换页；usage 未知不换页；强制（`/压缩` 或离线脚本）无视阈值；即使越阈也先处理完整消息。
- **降级**：页内无可摘要文本（只有背景板轮）→ 直接机械换页；否则生成剖面卡片（便宜模型 + `fallbacks.main`）最多 3 次尝试（上游错误切兜底；JSON 形状 / 逐字校验失败留在健康模型重试）；仍败 → 机械降级：新页 = 机械时间头 + 被压缩页尾部最近 **50** 条原文，日志「换页摘要失败，降级机械换页 <会话键> <reason>」。事务性：卡片校验通过才 reset，失败保留原页。
- **剖面卡片契约**：模型只输出一个 JSON `{threads:[{quote, anchor, status: open|done}], promises:[{quote, status}], mood}`；threads ≤ 5，quote 逐字抄 ≤ 15 字（机械上限 40），anchor 为 `[m:数字]`；promises ≤ 5；mood ≤ 30 字；quote 必须逐字命中本页原文或上一页剖面，否则整条丢；卡片总长 ≤ 300 字，超出按 已完结 → 话头 → 承诺 顺序丢条目，最后截氛围行。
- **渲染**：「（前情 {{count}} 条 · {{start}} ~ {{end}}）」、「活跃成员：{{members}}」（top ≤ 5）、「进行中的话头/梗：」「你的未完话头与承诺：」，条目「- 「{{quote}}」{{anchor}}（进行中|已完结|未兑现|已兑现）」、「氛围：{{mood}}」；出站条目标注 [已发送画图成品] / [已发送图片] / [已发送语音]；卡片后空一行接尾部 50 条原文（机械截取）。上一页剖面字段级合并（仍开着的逐字带入、完结标 done、本页零命中的旧 open 条目淘汰）。
- 摘要只收群友原话与已发送出口；记忆抽取随换页执行，其失败**不阻塞**换页。

## R-基础. 运维 CLI
| 命令 | 输入 | 可观测输出 | 退出码 |
|---|---|---|---|
| `npm run doctor` | 无 | 逐行 `✓ <label>` / `✗ <label>  ← <fix>`：Node ≥ 22、node_modules、.env、至少一个平台、ONEBOT_WS_URL / MASTER_QQ / GROUPS / ONEBOT_TOKEN（空则提示「没设 token 也能跑，但本机其它进程能连进来」）、协议端、WS 可达（2.5 s）、config/models.json、config/auth.json、新闻探活（仅配 targetGroup，60 s）、ffmpeg、图像后端、容器内 socat / heif-convert / ComfyUI 隧道（6 s）；末行「全都齐了，npm start」或「还有 N 项要补」 | 恒 0 |
| `npm run ping` | 无 | 各角色 main / vision / vision_fallback / drawer / browser / wan_image / image / embedding（未配显示「(未配置)」）、byGroup、baseUrl、key「已加载 N 字符 ← 来源路径」、「context : N \| maxTokens: N \| input: text+image」；对 main 跑一次最小补全，成功打印「耗时」「回复」「用量 : in / out / 计费」「✓ 通了」 | 失败 1 |
| `npm start` | 无 | 启动前检测到容器鱼在跑 → stderr「[鱼缸] ✗ 容器鱼在跑（…），拒绝在宿主机再起一条——两边写同一个 var/fish.db 会撞号。」；正常：「[鱼缸] 配置来源 …」「[鱼缸] 启动连接态 qq 已连接|未连接」「[鱼缸] 已连接，模型 p/m，工具 a、b、…」「[鱼缸] 平台 qq 已连接」「[鱼缸] 视觉 p/m，兜底 …」「[鱼缸] 凭据 已加载 N 字符（来源）」；退出前「[鱼缸] 退出前补发 N 条」 | 拒启 1 |
| `npm run compact:all` | `--dry-run` / `--force` / `--best-effort` / `--only <逗号会话键>`（可 `--only=`） | 默认检测到活鱼（宿主或容器）即拒跑：「检测到 N 个正在运行的鱼进程：…请先停鱼：docker compose stop fish 或使用 --dry-run 只读预演；确需强行执行请加 --force.」；`--dry-run` 仅 stderr「ℹ 检测到 N 个…不会写库」；`--force` stderr「⚠ 已按 --force 绕过活鱼护栏：写完必须重启鱼…」；输出「共 N 个目标会话（--dry-run 预演）」，末行「汇总：compacted=A / skipped=B / failed=C（共 N 个）」或「[dry-run] 汇总：will_compact=A / skipped=B / failed=C（共 N 个）」 | failed>0 且无 `--best-effort` → 1 |

## Non-Goals 确认表
| 编号 | 内容 | Slice 1 处理 |
|---|---|---|
| NG-05 | 微信分支 | **不实现**，仅 QQ 单平台（OneBot v11） |
| NG-01 | 废弃兼容键（`engage.policy` / `planner` / `_xxx`） | 不实现；配置里出现不报错即可，无任何行为 |
| NG-02 | 旧全局媒体目录 7 天只读回退 | 不实现 |
| NG-03 | `ammo` / `now` / `bili_video` 工具 | 不实现 |
| NG-04 | `weeklyGroupId` | 不实现 |
| NG-09 | 双套冗余模块 | 不实现，每能力单一实现 |
| NG-10 | `experiments/` | 不实现 |
| NG-06 / NG-11 / NG-12 / NG-13 | 收敛项 | 按本规格收敛后的单一链路实现，不保留双轨 |
