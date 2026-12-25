# Slice 3 扩展能力 · 渲染 / 画图 / 梗与表情 / 新闻 / 浏览器 / Compose 拓扑 黑盒行为规格（脱敏 · QQ 单平台）

- **日期**：2026-12-25
- **范围**：Slice 3 全部 6 个外部功能域（L、M、N、O、P、R-后段）
- **平台范围**：仅 QQ 单平台（不涵盖微信分支）
- **隔离状态**：已通过 Spec Sanitization Gate（零遗留源代码片段、零内部路径/类名/私有符号、零内部实现暗示）

---

## 0. 全局约定与已签批 Non-Goals 收敛

- **会话键**：群 `qq:group:<群号>`、私聊 `qq:private:<QQ号>`；格式不合法一律按拒绝处理（fail-closed）。
- **时区与日志**：时间一律本地时区（`TZ=Asia/Shanghai`）；容器与宿主一致。
- **Non-Goals 收敛约束**：
  - **画图（域 M）**：统一收敛为单一 `drawMainBackend`（热配置）+ `drawRemote.{enabled, provider, models}`（热配置）+ `gifAutoCollect`（热配置），**不保留**历史双轨开关与聊天画图双轨补丁（不保留旧双轨 `drawBackend`、`chatDraw`、`/chat-draw`、`/开看图`/`/关看图` 耦合补丁）。
  - **新闻（域 O）**：**不实现** `weeklyGroupId` 周报分支。
  - **平台（全局）**：仅实现 QQ 单平台。
  - **存储（域 R-后段）**：Compose 拓扑零 named volume，全部持久化与源码采用宿主 bind mount。

---

## 1. 实测真值表（Room 2 必须逐项核对）

| 域 | 关键项 | 实测生效值 / 契约 |
|---|---|---|
| **L** | QQ 截图渲染宽度 / 高度封顶 | **440 px** CSS 宽；高封顶 **8000 px**，超限截断并附响应头 `X-Yugang-Truncated: 1` |
| **L** | Markdown 卡片渲染宽度 / 高度封顶 | **680 px** CSS 宽；高封顶 **10000 px**，超限同样附 `X-Yugang-Truncated: 1` |
| **L** | 截图条数 | 默认 **5**（无引用锚点时）；引用回复不带条数默认 **1**；热配置 `screenshot.maxMessages` 默认 **12**（硬上限 **15**，1–15） |
| **L** | 截图群冷却 | `screenshot.cooldownSeconds` 默认 **30 s**（0 = 不限）；`/截图` 与 `screenshot_messages` **共享**冷却状态；主人豁免且不占群友冷却窗口 |
| **L** | 渲染 sidecar 请求体 / 响应体 / 超时 | 请求体 ≤ **12 MiB**；客户端响应体 ≤ **10 MiB**；服务端渲染硬超时 **18 s**；客户端硬超时 **20 s**；单飞 + 最大排队 **4**（第 6 个请求返回 `429`） |
| **L** | 截图磁盘保留 | 产物命名 `<13位毫秒时间戳>-<8位十六进制>.png`；仅清理修改时间早于 **7 天**的同类文件 |
| **M** | `drawMainBackend` | 默认 `anima3.8b-wan`（热生效）；支持 14 个内置后端：`anima3.8b-wan` / `anima3.8b` / `anima2.9b` / `miaomiao-2.9b` / `nova-2.9b` / `hooch-2.9b` / `anima2b` / `anima2b-v30` / `anima3.8b-v30e25` / `anima2b-v30e25` / `krea2` / `glossline-3.8b` / `nova-reorange-2.9b` / `anima3.8b-q35` |
| **M** | `drawRemote` | `enabled` 默认 `true`；`provider` 支持 `gpt` / `wan` / `qwen` / `gemini`（默认 `qwen`）；`models` 仅允许此 4 键且值非空；严禁写入 `apiKey`/`key`/`token`/`access`/`refresh`/`secret` 等凭据键 |
| **M** | 云端画图限制 | `prompt` 去首尾空白后非空且 ≤ **4000** 字；单张参考图 ≤ **10 MiB**；参考图张数上限 `qwen` **3** 张，其余 **5** 张；`gemini` 原始参考图合计 ≤ **15 MiB** 且**不支持 `9:19.5`**；`wan` 与 `gemini` 不收 GIF |
| **M** | 云端画图超时 | 单次 HTTP 请求硬超时 **600 s**；异步后台任务整体硬超时 **660 s** |
| **M** | 本地 ComfyUI 约束 | `COMFYUI_URL` 必须为 `http://127.0.0.1[:port]`（无 user/pass/path/query/hash）；提交超时 **15 s**，普通请求超时 **10 s**，默认轮询间隔 **1500 ms**，出图 ≤ **25 MiB** PNG；全局单飞锁 |
| **M** | 角色卡 LoRA 权重 | 默认 **0.45**；合法值 `0` 或 **[0.4, 0.6]**；单次最多 **3** 张角色卡，单张静态卡 ≤ **15 MiB** |
| **M** | `gifAutoCollect` | 默认 `false`（热生效）；仅为动图收录提示开关，不作为入库派单闸 |
| **N** | 表情包群冷却 | `memeCooldownMinutes` 默认 **8**（0–240，0 = 不限） |
| **N** | `dispatch_meme_ingest` | `task` 非空且 ≤ **2000** 字；`refs` ≤ **50**；`fromInbox: true` 仅主人可用 |
| **N** | `slang` 热配置 | `enabled` 默认 `true`；`syncSlots` 默认 `["03:30"]`（`[]` = 关闭定时同步）；`hotlistSources` 枚举 `weibo_hot`/`baidu_hot`/`zhihu_hot`/`bili_hot`；`maxMissPerSync` 默认 **20**（1–50） |
| **N** | `slang` 运行超时 | 同步任务硬超时 **10 min**；单次提炼超时 **180 s**；停机宽限 **5 s** |
| **O** | 新闻热配置 | `news.at` 默认 `"10:30"`；`news.targetGroup` 空串 = 不启用（运行时须 ∈ `GROUPS`）；`perTopicInput` 默认 **20**；`perTopicOutput` 默认 **5**；单板块 `maxOutput` 上界 **10** |
| **O** | 新闻默认五板块配额 | AI **4**（高权重直通源 `github`）/ 科技数码 **2** / 时政 **2** / 军事 **2** / 趣闻二次元 **2**（共 12 条） |
| **O** | 新闻摘要与出站间隔 | 单条摘要硬上限 **60** 码点；多板块独立消息固定间隔 **3000 ms**（原子排槽，不被全局配速拉长） |
| **P** | 浏览器热配置 | `browserEnabled` 默认 `false`；`browserMaxSteps` 默认 **12**（1–30）；`browserMaxPerRound` 默认 **2**（1–5） |
| **P** | 浏览器动作与体积上限 | 10 动作：`navigate`/`click`/`type`/`scroll`/`wait`/`tabs`/`switch_tab`/`snapshot`/`read`/`screenshot`；单次抓包 ≤ **512 KiB**；截图 ≤ **8 MiB**；任务描述 ≤ **2000** 字；服务端请求体 ≤ **20 MiB**；空闲超时 **10 min** |
| **P** | 浏览器上下文滑窗 | 送模当步观测 ≤ **24 KiB**；历史结果保留最近 **2** 张原图、最近 **3** 条完整正文 |
| **R** | Compose 拓扑 | **7** 服务：`fish`/`sixty`/`dailyhot`/`cliproxyapi`/`sandbox`/`renderer`/`browser`；**2** 网络：`default` + `sandbox-net`（`internal: true`）；**0** named volume，全宿主 bind mount；`TZ=Asia/Shanghai` |

---

## L. QQ 消息截图

### L1. 命令入口 `/截图`（别名 `/screenshot`）
- **权限闸（fail-closed）**：仅 QQ 群聊（以会话键判定，不信任消息体自带平台字段）。主人任意 QQ 群可用；非主人仅 `GROUPS` 白名单群可用（集合为空 = 任意 QQ 群）。私聊或未知会话一律不放行。
- **语法解析**：大小写不敏感，命令名后须为空白或结束；支持 `/截图`、`/截图 <N>`、`/截图 <N> <主题>`、`/截图 <主题>`。
  - `N`：1–15 整数；超出或非数字返回用法提示。
  - 主题词：`浅色`/`light` → `light`；`深色`/`暗色`/`dark` → `dark`。
  - 默认条数：带引用锚点时 **1** 条；无引用时 **5** 条（剔除命令消息自身）。
- **状态与错误语义**：
  - 冷却仅限制非主人（主人豁免且不占冷却窗口）。
  - 同群单飞锁与工具入口共享，在途时立即拒绝并返回进行中提示。
  - 停机信号触发中止时返回中止标记，不向出站队列写入成图或回执，也不占用群冷却窗口。
  - 成功后先入队纯图消息（引用原命令），若服务端返回 `X-Yugang-Truncated: 1` 再补发一条截断提示。

### L2. 精确回执文案（`/截图` 命令）
- 用法错误：`用法：/截图 [条数 1-15] [浅色|深色]（或 /screenshot）。引用回复某条消息时从那条开始截，不带条数截 1 条；不引用则截最近几条，不带条数截 5 条。`
- 开关关闭：`消息截图功能已关闭，暂不可用。`
- 未配置：`未配置截图渲染服务（需在 .env 配置 RENDERER_URL 与 RENDERER_TOKEN）。`
- 群冷却中：`截图太频繁了，{{seconds}} 秒后再试。`
- 同群在途：`这个群的截图正在进行中，稍等一下再发。`
- 渲染/取材失败：`截图失败（{{code}}），稍后再试。`
- 截断补充：`内容过长，截图底部已被截断。`

### L3. 工具入口 `screenshot_messages`
- **注册与闸**：宿主未配置 `RENDERER_URL` 时不注册本工具。执行期复核：`screenshot.enabled === false` 拒；非 QQ 群聊拒。
- **锚点白名单（fail-closed）**：`anchor_message_id`（接受 `[m:123]` 或 `123`）必须命中以下三者之一，否则拒绝：
  1. 本轮注入窗口内的消息 ID 集合；
  2. 本群近期流水出现过的消息 ID 集合；
  3. 本轮经历史回溯工具查出的消息 ID 集合。
- **参数夹紧与冷却**：`count` 按 `min(screenshot.maxMessages, 15, max(1, floor(requested)))` 夹紧；非主人与 `/截图` 共享同一群级冷却窗口。
- **精确回执文案（工具）**：
  - 开关关闭：`消息截图功能已被主人关闭，暂时用不了。`
  - 非群聊：`只能截当前 QQ 群的聊天记录，这里没有可截的群。`
  - 锚点越界：`anchor_message_id 只能填本轮 [m:…] 锚点里出现过的消息 id、本群近期聊天里出现过的消息 id，或本轮你刚用 recall_messages 查到的历史消息 id（{{id}} 不在可截范围内）；更早的对话先用 recall_messages 查清起点再截。`
  - 同群在途：`这个群的截图正在进行中，等它发完再试。`
  - 群冷却中：`这个群的截图刚发过，{{seconds}} 秒后才能再截；先用文字转述，别重复截图。`
  - 失败：`截图失败（{{code}}），稍后再试或先用文字转述。`
  - 成功：`截图已生成（{{count}} 条消息）：ref={{ref}}。请用 say_media 带上这个 ref 发出去。`
  - 截断补充：`注意：内容过长，截图底部已被截断。`

### L4. Renderer Sidecar HTTP 契约
- **环境变量**：`RENDERER_URL`（如 `http://renderer:9340`）、`RENDERER_TOKEN`（Bearer 鉴权令牌）。
- **`GET /health`**（免鉴权）：返回 `200 { ok: true, engine: "chromium-cdp", authConfigured: boolean }`。缺 `RENDERER_TOKEN` 时**照常启动监听**（避免容器重启循环），但所有渲染请求一律返回 `401`。
- **`POST /render/qq-messages`**（宽 440 px，高封顶 8000 px）与 **`POST /render/markdown`**（宽 680 px，高封顶 10000 px）：
  - 鉴权：`Authorization: Bearer <token>`（大小写严格匹配 `Bearer `，常量时间比较）；缺或不符返回 `401`。
  - 请求体：`application/json`，上限 **12 MiB**，超限返回 `413` 并断开连接；非法 JSON 或校验失败返回 `400`。
  - 并发：两路由共用**单飞 + 最大排队 4**；队列满（第 6 个并发请求）立即返回 `429`。客户端中途断开时，排队项立即摘除不拉起渲染，在途任务立即中止。
  - 超时与错误：单次渲染硬超时 **18 s**，超时返回 `504`；渲染异常或空图返回 `503`（不泄露内部错误详情）。
  - 成功响应：`200`，`Content-Type: image/png`，`Cache-Control: no-store`；高度被截断时附响应头 `X-Yugang-Truncated: 1`。
- **客户端校验**：禁用重定向（`redirect: error`）；硬超时 **20 s**；响应体 ≤ **10 MiB**；必须校验 `Content-Type` 以 `image/png` 开头且文件头为 PNG 魔数，否则拒写盘并返回稳定错误码（`screenshot_renderer_unauthorized` / `screenshot_renderer_payload_too_large` / `screenshot_renderer_busy` / `screenshot_renderer_timeout` / `screenshot_renderer_bad_request` / `screenshot_renderer_bad_content_type` / `screenshot_renderer_too_large` / `screenshot_renderer_not_png` / `screenshot_renderer_aborted` / `screenshot_renderer_unreachable` / `screenshot_renderer_failed`）。

---

## M. 画图（本地 ComfyUI / 云端远程 / GIF）

### M1. 收敛后的配置契约
- **`drawMainBackend`**（热生效）：默认值 `anima3.8b-wan`，合法值为 14 个内置后端枚举之一（见 §1 真值表）。
- **`drawRemote`**（热生效）：
  - `enabled`：布尔，默认 `true`；关闭时工具入口立即拒绝，后台提交前再复核一次。
  - `provider`：枚举 `gpt` / `wan` / `qwen` / `gemini`（默认 `qwen`）。
  - `models`：仅接受上述 4 键，值为非空字符串；局部覆盖与默认值浅合并。
  - 凭据禁令：块内禁止出现 `apiKey` / `key` / `token` / `access` / `refresh` / `secret` 等凭据键（命中整块拒绝）。
  - 通道映射：`gpt` → 网关 `cliproxyapi-codex`；`wan` 与 `qwen` → `qwen-token-plan-cn`；`gemini` → `cliproxyapi-gemini`。凭据从独立模型配置与认证文件热读取。
- **`gifAutoCollect`**（热生效）：布尔，默认 `false`。仅控制群内动图是否主动打收录提示，不影响主人扫收件箱或群友请求入库派单权限。
- **Non-Goals**：不保留历史 `drawBackend` 双轨键，不保留 `/chat-draw` 与看图双轨开关补丁。

### M2. `/draw` 与 `/draw-direct` 命令契约
- **身份与群名单**：
  - `DRAW_GROUPS`：允许该群群友使用 `/draw`；主人恒允许；留空 = 仅主人。
  - `BYPASS_GROUPS`：允许该群群友在 `/draw` 描述中携带 `pos:`/`neg:` 直通段；主人恒允许；留空 = 仅主人。
  - `/draw-direct`：**仅主人**可用；直通段本身即命令体（支持中英文冒号、任意顺序、多行，重复同名标记追加到尾部）。
- **`/draw` 解析**：大小写不敏感；允许剥离 `[图片 xxx]` 占位符后判定；不匹配 `/drawing` 或 `/draw-direct`；命令体恰为 `reset`/`重置`/`新图`/`清空` 时清空本会话增量上下文；最多提取 **6** 张安全 `inbound/` 附图供本地模型查看。
- **精确回执文案（`/draw` 与 `/draw-direct`）**：
  - `/draw` 用法：`用法：/draw <自然语言描述>（本地无审查 Anima 直出，支持多轮增量精调）；发 /draw reset（或 /draw 重置 / /draw 新图）可清空本会话上下文。`
  - `/draw` 重置：`已清空本会话的 /draw 画图上下文，下一条将从全新画面开始。`
  - 开关关闭：`本地画图总开关已关闭，暂不可用。`
  - 未配置：`未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。`
  - 单飞忙：`当前已有画图任务进行中，请稍后再试。`
  - 本地模型不可达：`本地画图模型服务不可达，请检查 llama-server 与本机隧道状态。`
  - 本地模型超时：`本地画图模型响应超时，请稍后重试。`
  - 参数非法：`本地画图模型未能生成合法的 Anima 画图参数，请换种描述或 /draw reset 后重试。`
  - ComfyUI 失败：`本地 ComfyUI 出图失败，请查看鱼日志排查。`
  - `/draw-direct` 用法：`用法：/draw-direct [角色/服装/画风/比例/底模/快速/高清 等中文参数，可选] pos: <英文正向提示词> [neg: <英文负向提示词>]；提示词由你直给、本地模型只挑参数，pos: 必填，neg: 可选，支持中英文冒号与多行。`

### M3. 本地 ComfyUI 外部协议与并发契约
- **端点校验**：`COMFYUI_URL` 必须为 `http://127.0.0.1[:port]`（无用户名/密码/子路径/查询串/锚点），否则视为未配置。
- **并发**：所有本地出图共用**全局单飞锁**，并发提交直接触发忙态拒绝。
- **提交/监听/轮询**：
  - 普通 HTTP 请求超时 **10 s**（禁用重定向），提交任务超时 **15 s**。
  - 建立 `ws://127.0.0.1:<port>/ws?clientId=<id>` 监听执行阶段（`sketch` / `refine` / `detail`）及终止事件（`execution_success` / `execution_error` / `execution_interrupted` / 输出节点 `executed` / `executing: null`）。
  - 轮询历史与队列默认间隔 **1500 ms**，WebSocket 终止或断连立即唤醒轮询，超过截止时间报超时错误。
  - 成品图像上限 **25 MiB**，校验 PNG 魔数，落盘至会话沙盒 `gen/` 目录。

### M4. 云端异步画图 `draw_remote` 与派单 `dispatch_draw`
- **同步预检顺序（全部先于提交与占槽）**：
  1. 总开关与停机态复核；
  2. 群级单飞（同群最多 **1** 个在途）与同轮防重（单轮最多提交 **1** 次）；
  3. 参考图安全围栏：仅认 `inbound/`、`gen/` 相对路径（不跟随符号链接）；按真实魔数与扩展名双核验；`gpt`/`qwen` 支持 `png`/`jpg`/`webp`/`gif`，`wan`/`gemini` 不收 `gif`；单张 ≤ **10 MiB**；张数 `qwen` ≤ **3**，其余 ≤ **5**；`gemini` 合计 ≤ **15 MiB**；
  4. `prompt` 去首尾空白后非空且 ≤ **4000** 字；
  5. 比例校验：`gemini` 不支持 `9:19.5`（同步阶段拒绝，不锁轮）；`gpt` 安全忽略比例；`wan`/`qwen` 支持 `1:1`/`3:4`/`4:3`/`9:16`/`16:9`/`9:19.5`；
  6. 模型配置与认证凭据存在性校验。
- **异步语义与失败分类**：
  - 预检通过后立即返回受理回执，释放当前对话轮；后台任务拥有独立取消控制器（整体硬超时 **660 s**，单次 HTTP **600 s**）。
  - 失败区分未提交（`submitted=false`：参数/鉴权/明确 4xx 拒答，可重试）与已提交结果不明（`submitted=true`：5xx/超时/断网，禁止同轮重提防重复出图）。
  - 错误文本出站前必须脱敏清洗，绝不回传原始凭据或内部栈。
- **精确回执文案（`draw_remote`）**：
  - 开关关闭：`远程画图已被主人关闭，暂时用不了`
  - 同群在途：`这个群还有一张远程画图正在画，等这张画完再提下一张`
  - 同轮重复：`这轮已经提交过远程画图任务了，不用再画`
  - 比例不支持：`当前通道（{{provider}}）不支持 {{aspect_ratio}} 比例：gemini 通道不支持 9:19.5（手机竖屏壁纸），可改用 9:16，或让主人把通道换成 qwen / wan`
  - 参考图拒收：`参考图 {{ref}} 用不了：只能是媒体目录里的图片文件（png/jpg/webp/gif，部分通道不认 gif），单张 10MB 以内、最多 5 张（qwen 通道最多 3 张），不能是目录外的路径或链接`
  - 已受理：`已交给在线画师（{{provider}}）后台绘制，画好会自动发到群里；现在用 say_words 简短告诉群友已经开始画了，不用等出图，也不要再调 say_media`
- **`dispatch_draw`**：主鱼同步受理后交给后台画图子代理执行并回注结果，需宿主装配异步任务协调器否则不注册。

### M5. 角色卡 LoRA 匹配与提示词注入语义
- 单次最多加载 **3** 张角色卡；静态卡文件仅允许小写字母/数字/下划线/连字符的 `png`/`jpg`/`jpeg`（单张 ≤ **15 MiB**，不跟随符号链接）。
- 角色卡轻 LoRA 权重：默认 **0.45**，仅允许 `0`（禁用）或 **[0.4, 0.6]**；超出范围配置校验拒绝。
- 多角色匹配时对轻 LoRA 去重并合并对应角色视觉标签注入生成请求。

---

## N. 表情包库 / 梗百科

### N1. `say_meme` 检索与群冷却
- **冷却**：热配置 `memeCooldownMinutes` 默认 **8**（合法范围 0–240，0 = 不限）。触发前置与异步挑图返回后**双次复核**冷却。
- **检索语义**：
  - 支持建议令牌（形如 `[m1]`/`m2`）直接命中本轮推荐项；未命中直接报错。
  - 普通关键词按「词面优先 + 语义向量兜底 + 近期已发图降权」挑选；存在一级情绪词时钉在对应情绪池内选图。
  - 路径围栏：挑选出的路径禁止逃逸或落在 `meme-inbox/` 待收目录内。
- **记账与回执**：共用每轮发言上限计数（6 次）；发送成功后记录近期表情包集合、冷却时间戳与图像指纹（指纹计算失败不阻断回执）。
- **精确回执文案**：
  - 冷却中：`表情包刚用过，隔一会儿再翻柜子，这句先用文字说`
  - 无匹配：`库里没有贴这个关键词的，换个词或者直接用文字`
  - 成功：`已发到群里（{{caption}}）`

### N2. `dispatch_meme_ingest` 入库与去重
- **权限矩阵**：
  - `fromInbox: true`（扫收件箱）：**仅主人**。
  - 非主人显式指定 `refs`：每个引用必须是本轮真实附过的 `inbound/<file>` 单层图片/动图（不受 `gifAutoCollect` 限制）。
  - 空 `refs`（纯查库/改标/删图）：人人可派。
- **参数与围栏**：`task` 去首尾空白后非空且 ≤ **2000** 字；`refs` 最多 **50** 张；仅认单层 `inbound/<file>` 或 `meme-inbox/<file>`（校验文件头、后缀、大小、不跟随符号链接）。
- **并发与生命周期**：同群同类型作业单飞；异步后台运行，超时时间 = 运行器自身超时 + **60 s**；收尾时清理本任务临时清单，成功或失败回注主鱼，停机中止不回注。结果按 `added` / `duplicates` / `updated` / `removed` / `failed` 分类结算，支持去重跳过。

### N3. `slang` 梗百科定时同步与检索
- **热配置**：
  - `slang.enabled`：布尔，默认 `true`；关闭时 `slang_lookup` 工具入口立即拒绝。
  - `slang.syncSlots`：`HH:MM` 字符串数组，默认 `["03:30"]`；空数组 `[]` 表示关闭定时同步；部分非法项剔除并告警，全部非法回退默认值。
  - `slang.hotlistSources`：枚举 `weibo_hot` / `baidu_hot` / `zhihu_hot` / `bili_hot`（默认全选）。
  - `slang.maxMissPerSync`：整数 **1–50**，默认 **20**，控制每次同步最多提炼多少条未命中词条。
  - 严禁在配置块内出现凭据键（命中整块拒绝）。
- **容错与调度**：梗百科数据库打开失败仅打印告警并降级，**绝不阻断主服务启动**。同步任务硬超时 **10 min**，单次模型提炼超时 **180 s**，停机宽限 **5 s**；提炼走共享熔断与模型兜底链。

### N4. CLI 契约：`npm run memes` 与 `npm run slang`
- **`npm run memes`**（严格只读，绝不写入数据文件）：
  - `npm run memes status`：输出表情包库概况。
  - `npm run memes -- --report [--days 7] [--json]`：输出召回漏斗报表。
- **`npm run slang`**（运维与冷启动 CLI，不进鱼的工具面）：
  - `--probe`：探测外部依赖与模型连通性。
  - `--seed [path] [--no-embed]`：导入种子词条。
  - `--search "<query>" [--entities a,b] [--clues c,d] [--limit 3]`：检索梗百科。
  - `--sync`：手动触发一次增量同步。
  - `--import-chime [pathOrUrl] [--limit N] [--batch-size N] [--concurrency N] [--no-embed] [--force] [--skip-llm]`
  - `--import-moegirl [--categories a,b] [--api <url>] [--limit N] [--batch-size N] [--concurrency N] [--no-embed] [--force] [--skip-llm]`
  - `--stats` / `--report [--days N] [--json]` / `--clean-broad-tags [--dry-run] [--no-embed]` / `--re-enrich-broken [--dry-run] [--limit N] [--batch-size N] [--no-embed]` / `--rebuild-edges` / `--rollback <entryId>`。

---

## O. 新闻播报

### O1. 配置与每日调度
- **`news.at`**：`HH:MM`（本地时区），默认 `"10:30"`。
- **`news.targetGroup`**：纯数字群号，空串 = 不启用；运行时须命中 `.env GROUPS` 白名单。
- **`news.perTopicInput`**：默认 **20**；**`news.perTopicOutput`**：默认 **5**。
- **`news.topics`**：每项含 `name`（非空）、`sources`（来源枚举非空子集）、可选 `prioritySources`（须为 `sources` 子集，占比最多 `floor(perTopicInput/2)` 且至少 1）、`keywords`、`exclude`、可选 `maxOutput`（整数 **1–10**）。
- **默认五板块（共 12 条）**：
  1. `AI`（配额 4，来源 `github`/`36kr`/`ithome`/`sspai`/`geekpark`，直通源 `github`，排除财报/IPO/股价/融资/估值）；
  2. `科技数码`（配额 2，来源 `dgtle`/`ifanr`/`ithome`/`sspai`/`geekpark`/`36kr`）；
  3. `时政`（配额 2，来源 `thepaper`/`qq_news`/`sina_news`）；
  4. `军事`（配额 2，来源 `thepaper`/`qq_news`/`sina_news`/`toutiao`/`weibo_hot`）；
  5. `趣闻二次元`（配额 2，来源 `bilibili_hot`/`acfun`/`ngabbs`/`yystv`/`miyoushe`/`genshin`/`starrail`/`honkai`/`weibo_hot`，排除明星/综艺/出轨/官宣恋情/红毯/颁奖礼/八卦/热搜第一）。
- **Non-Goal**：不实现 `weeklyGroupId` 周报。

### O2. 数据拉取（`sixty` + `dailyhot`）
- **`sixty`**：内网地址 `http://sixty:4399`，提供 `60s` / `weibo_hot` / `baidu_hot` / `zhihu_daily` 等源及梗百科热榜。
- **`dailyhot`**：内网地址 `http://dailyhot:6688`（DailyHotApi），提供社区聚合热榜（`36kr`/`geekpark`/`ifanr`/`sspai`/`thepaper`/`qq_news`/`sina_news`/`toutiao`/`yystv`/`bilibili_hot`/`zhihu_hot`/`acfun`/`ngabbs`/`miyoushe`/`genshin`/`starrail`/`honkai`/`github`/`dgtle` 等）。
- 候选行格式化为 `[ref] (来源 · 日期) 标题 — 简介`（绝不带 URL）；日期按 `+08:00` 格式化为 `YYYY-MM-DD`，未知日期标 `日期未知`；头部带 `播报日期：` 前缀。

### O3. 组装与 3 s 固定间隔原子排槽出站
- 单条摘要硬上限 **60** 码点。
- **URL 白名单**：成品链接仅由宿主按有效 `sourceRef` 索引回填；`sourceRef` 失效则跳过该条；无任何有效条目的板块整体跳过（不留孤立标题）；全空则不发送早报。
- **分条规则**：每个非空板块一条独立消息；首板块顶部带日期头，末板块底部带收尾语。
- **出站间隔**：整批板块消息以 **3000 ms（3 s）**固定间隔原子排槽发送，不被全局发言配速拉长。

### O4. CLI 契约：`npm run smoke:news`
- 使用隔离 SQLite 与凭据副本，调用真实模型跑通抓料 → 改写 → 出站入队 → 排空全链路，产出结构化 JSONL 证据文件。
- 可选参数指定运行子集（如 `N1,N2,N3`），缺省全跑。

---

## P. 浏览器 Sidecar

### P1. 配置与配额
- **`browserEnabled`**：布尔，默认 `false`（热生效）；关闭时调用立即拒绝。
- **`browserMaxSteps`**：整数 **1–30**，默认 **12**（热生效）。
- **`browserMaxPerRound`**：整数 **1–5**，默认 **2**（热生效）；单轮调用达上限即拒绝。
- **任务与上下文上限**：`task` 非空且 ≤ **2000** 字；送模当步观测 ≤ **24 KiB**；历史工具结果滑动窗口保留最近 **2** 张原图与最近 **3** 条完整正文。
- **精确回执文案**：
  - 开关关闭：`隔离浏览器功能当前已关闭，需要先由主人开启 browserEnabled`
  - 不可用：`隔离浏览器服务当前不可用（未配置侧车服务地址）`
  - 模型缺失：`隔离浏览器子代理模型未配置或未挂载`
  - 任务非法：`task 不能为空且长度不能超过 2000 字`
  - 网址非法：`startUrl 必须是合法的公网 http/https 网址`
  - EH 拦截：`startUrl 是 EH 站点，不能经普通浏览器打开：EH 画廊 / 阅读页只能由主鱼以 dispatch_research 的 mode: eh 派单；这里请改用 search 换其它来源`
  - 轮次不可用：`当前轮次不可用，无法执行浏览器任务`
  - 单轮配额超限：`这一轮浏览器调用次数已达上限，先整理已有结果吧`
  - 单飞忙：`当前已有其他浏览器任务正在运行，请稍后再试`

### P2. Browser Sidecar HTTP 契约
- **环境变量**：`BROWSER_SERVER_URL`（如 `http://browser:9333`）、`BROWSER_SERVER_TOKEN`、`BROWSER_PROXY`。
- **`GET /health`**（免鉴权）：返回 `200 { ok: true, engine: "agent-browser" }`。
- **鉴权与单飞**：`Authorization: Bearer <token>`（常量时间比较）；请求体上限 **20 MiB**；单飞互斥（并发冲突返回 `409 busy` / `stale_run`）；空闲超时 **10 min**。
- **会话端点**：
  - `POST /session/action`：参数 `{ runId, action, step, params }`，`runId` 匹配 `^[a-z0-9-]{8,64}$`。
  - `POST /session/abort`：参数 `{ runId }`，中止在途动作并释放单飞。
  - `POST /session/close`：参数 `{ runId }`，正常收口并释放单飞。
- **允许的 10 个动作**：`navigate`、`click`、`type`、`scroll`、`wait`、`tabs`、`switch_tab`、`snapshot`、`read`、`screenshot`。
  - `read` 只读取当前活动标签页，**拒绝携带 `url` 参数**。
  - `click` / `type` 须提供合法 `ref` 或 `selector`；`switch_tab` 的 `index` 须为非负整数；`wait` 的 `load` 仅允许 `load` / `domcontentloaded` / `networkidle`。
  - 单次抓包上限 **512 KiB**；单次截图上限 **8 MiB**（校验 PNG 魔数）。

### P3. URL 安全边界（SSRF 守卫）
- 仅允许公网 `http://` / `https://` URL。
- 禁止访问环回、私网（`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8` 等）、链路本地、云元数据域名（`metadata.google.internal`/`metadata.goog`）以及所有内部服务名与后缀（`localhost`、`host.docker.internal`、`fish`/`sixty`/`dailyhot`/`cliproxyapi`/`sandbox`/`browser`/`napcat`、`.localhost`/`.local`/`.internal`/`.localdomain`）。
- 禁止无点单标签主机名；防御十六进制/八进制/十进制/简写 IPv4 与 IPv6 映射地址绕过。
- `dns_lookup_failed` 在 60 s 滑窗内第 5 次起返回 `403`（开启严格模式时一律 fail-closed）。
- 上游代理模式下，宿主机代理亦须配置私网/环回/链路本地 REJECT 规则。

### P4. CLI 契约：`npm run browser:login`
- 用法：
  - `npm run browser:login -- [--url <startUrl>] [--proxy <url>] [--channel chrome] [--replace] [--ssh <host>]`
  - `npm run browser:login -- --from-clipboard [--replace] [--ssh <host>]`
  - `npm run browser:login -- --from-file <path> [--delete-file] [--replace] [--ssh <host>]`
- 行为：导出 `storageState`（JSON）原子落盘到 `var/browser-profiles/default/storage-state.json`，权限严格 `0600`；支持经 `--ssh` 通过 stdin 管道远端落盘。Cookie 正文绝不进命令行参数、日志或错误提示；不支持纯文本 `cookies.txt`。

---

## R-后段. 完整 Docker Compose 拓扑与剩余运维 CLI

### R1. 7 服务 Compose 拓扑契约
- **双网络隔离**：
  - `default`：需经宿主代理访问外网的服务及主控。
  - `sandbox-net`（`internal: true`）：彻底断外网，不可达宿主机或外网。
- **零 named volume，全 bind mount**：`docker compose down -v` 不得误删任何持久化数据；所有容器运行 UID:GID 与宿主一致（`501:501`）；时区统一 `TZ=Asia/Shanghai`。

| 服务 | 容器名 | 所属网络 | 端口/暴露 | 关键隔离与挂载契约 |
|---|---|---|---|---|
| `fish` | `yugang-fish` | `default` + `sandbox-net` | 不发布宿主端口 | `depends_on` 其余 6 服务；`init: true`；挂仓库源码 `.:/app`、独立 Linux 依赖 `./.node_modules-linux:/app/node_modules`、数据 `./var:/data`；`ONEBOT_WS_URL=ws://host.docker.internal:3001`；`NO_PROXY` 含 `localhost,127.0.0.1,::1,napcat,sixty,dailyhot,cliproxyapi,sandbox,browser,renderer,host.docker.internal` 及 B 站域名；保持 `COMFYUI_URL` 指向 `127.0.0.1` |
| `sixty` | `yugang-60s` | `default` | 内网 `:4399` | 固定镜像 digest；不发布宿主端口；供新闻热榜与梗百科 |
| `dailyhot` | `yugang-dailyhot` | `default` | 内网 `:6688` | 固定镜像 digest；不发布宿主端口；社区聚合热榜 |
| `cliproxyapi` | `yugang-cliproxyapi` | `default` | 内网 `:8317` | 固定镜像 digest；不发布宿主端口；仅挂 `./var/cliproxyapi:/data` |
| `sandbox` | `yugang-sandbox` | 仅 `sandbox-net` | 内网 `:8090` | `read_only`、`cap_drop: ALL`、`no-new-privileges`、`pids_limit: 64`、`mem_limit: 768m`、`cpus: 1.0`；仅挂 `./var/sandbox:/sandbox` 等最小只读配置；带 `/health` 检查 |
| `renderer` | `yugang-renderer` | 仅 `sandbox-net` | 内网 `:9340` | `read_only`、`cap_drop: ALL`、`no-new-privileges`、`pids_limit: 256`、`mem_limit: 1g`、`shm_size: 512m`；**零宿主卷**；带 `/health` 检查 |
| `browser` | `yugang-browser` | 仅 `default` | 内网 `:9333` | `read_only`、`cap_drop: ALL`、`no-new-privileges`、`pids_limit: 256`、`mem_limit: 2g`、`shm_size: 1gb`；仅挂 `./var/browser-profiles:/profiles`（严禁挂 `.env`/`config`/`fish.db`）；带 `/health` 检查 |

### R2. 剩余运维 CLI 外部契约
- **`npm run creds`**：
  - `creds show`（默认）：只输出各 provider 是否有 key、长度与来源，**绝不打印明文 key**；损坏 JSON 仅报文件路径，不打印原始解析异常。
  - `creds import [--from <path>] [--force]`：导入凭据至 `config/auth.json`（权限 `0600`）。
  - `creds clear`：删除本地凭据文件。
- **`npm run quota`**：
  - `npm run quota -- [provider] [--json]`：查询已配置 provider 额度/余额（真实查询 `deepseek` / `zai-coding-cn`；订阅制或无接口标 `unsupported`，缺凭据标 `unconfigured`）。
  - 结构化 JSON 不含任何密钥/token；退出码：全部正常/`unsupported`/`unconfigured` → `0`，任一错误或指定 provider 不存在 → `1`。
- **`npm run tts`**：
  - `npm run tts` / `npm run tts status`：列出活跃实例（取自 `fish.config.json` 中 `voices[*].url` 端口）状态表格，异常时退出码 `1`。
  - `npm run tts up` / `npm run tts down`：仅操作活跃集（遗留实例不触碰）；`up` 等待模型加载 ≤ **90 s**（探测超时 500 ms，轮询间隔 2 s）。本地无配置文件时 `status`/`up` 提示后退出码 `0`，`down` 拒绝并退出码 `1`。
