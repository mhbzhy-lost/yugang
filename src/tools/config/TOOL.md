---
name: config
description: 查看、探测或修改自己的运行配置，或重启自己：fish.config.json 受控字段与 config/models.json 角色表、按群 / 私聊覆盖及角色兜底链，以及 restart；只有主人在私聊里能用，标「需重启」的改动要重启进程才生效。
---

查看和修改你自己的运行配置，三个能力：fish.config.json 的行为参数、config/models.json 的模型角色表（含按群 / 私聊覆盖）、重启自己。
只有主人在私聊里发起的轮次才能用，群里调用一律被拒。

- `read`：一次看清两边现状——受控字段的当前生效值（含生效时机）和角色表及按群覆盖现状。
- `set`：改 fish.config.json 的一个受控字段，field + value 都必填；只认下面字段表的白名单，
  表外字段和不合法的值都会被拒绝、不落盘。field 可以写顶层字段（如 `video`），也可以写点路径
  （如 `video.dailyBudget`、`engage.byGroup.174408629.freeSeconds`）；点路径只改目标子键并保留同块其它配置。
  数组字段（如 `slang.syncSlots`、`news.topics`）与含点号人格名的 `voices` 需整块设置。
  对象 value 直接传对象或 JSON 字符串都可以，例如 field=`video`、value=`{"dailyBudget":300}`，
  或 field=`video.dailyBudget`、value=300。
- `models_list` / `models_probe` / `models_switch` / `models_clear` / `models_disable` / `models_fallbacks_set` / `models_fallbacks_clear`：看（含全局与按群 `fallbacks` 兜底链）、真实探测、切换、清除、按群禁用 models 角色表，以及整条改写 / 清除角色兜底链
  （15 个可写角色：`main` / `vision` / `vision_fallback` / `drawer` / `browser` / `wan_image` / `image`，加 8 个子代理角色 `worker` / `news` / `research` / `eh` / `sandbox` / `repo` / `coding` / `speaker`，加只读的 `embedding` 与 `asr`），全部改动均需 `restart` 后生效：
  - `models_switch`：切全局角色或带 `group` 切按会话覆盖（`group` 是会话键：QQ 群用裸数字群号，其他平台用 `<platform>:<id>`，全部平台的主人私聊统一写 `"private"`——含各人格的私聊会话；未覆盖的角色回落全局）。对话角色（`main` / `vision` / `vision_fallback` / `drawer` / `browser` / `worker` / `news` / `research` / `eh` / `sandbox` / `repo` / `coding`）的 provider 与 model 必须来自 `models_list` 的结果（`speaker` 同样须先探测），切换前先用 `models_probe` 探测目标，成功才切换；`wan_image`（百炼 Wan 图生视频通道，供 `wan_gif` 使用）与 `image`（兼容保留的旧图片透传角色）是非对话透传通道，切换时不校验模型名，也不用对话探测。
  - `models_clear`：传 `group` + `role` 清除该会话单角色覆盖（回落全局），只传 `group` 清除该会话全部覆盖，只传 `role` 清除全局可选角色（不允许清除全局 `main` 与 `embedding`）；`group` 同样可以是 `"private"`。
  - `models_disable`：传 `group` + `role` 在 `models.byGroup[group]` 写入 `null` 显式禁用，阻止该会话回落全局（仅限 `vision_fallback` 或 `wan_image`）；`group` 同样可以是 `"private"`。
  - `models_fallbacks_set`：整条改写某个角色的有序兜底链（主模型失败 / 熔断时按顺序挨个试），`role` + `fallbacks` 必填：`fallbacks` 是候选数组（每项 `{provider, model}`，均须来自 `models_list`，重复项自动去重保留顺序），也可以传它的 JSON 字符串；带 `group` 写该会话的 `byGroup[group].fallbacks[role]`（覆盖全局，`group` 同样可以是 `"private"`），省略 `group` 写全局 `fallbacks[role]`。传 `[]` 表示清空全局兜底链，或在指定会话显式禁用该角色兜底（不回落全局）。只支持 `main` / `vision` / `drawer` / `browser` / `worker` / `news` / `research` / `eh` / `sandbox` / `repo` / `coding` / `speaker` 这 12 个角色；同一作用域的 `vision_fallback` 与 `fallbacks.vision` 互斥——要改用兜底链写法，先用 `models_clear` 清掉旧的 `vision_fallback`。切换兜底链前先用 `models_probe` 逐个探测候选模型。
  - `models_fallbacks_clear`：清除兜底链配置，`role` 与 `group` 至少填一个（都不填会被拒绝，防止误清全站兜底链）：`group` + `role` 删该会话单角色兜底链（该角色回落全局兜底链）；只传 `group` 删该会话整块 `fallbacks`（全部角色回落全局）；只传 `role` 删全局该角色兜底链。清空后会自动裁掉空的 `fallbacks` / 会话条目 / `byGroup`，不会留下重启拒启的空对象；目标本来就不存在时只提示、不写盘。
  - `models_list` 按会话键逐行列出覆盖与兜底链（如 `byGroup[174408629]`、`byGroup[private]`），`null` 与 `[]` 显示为 `off`。私聊主模型要换本地模型时写 `group: "private"`，全局 `main` 保持不动，群聊不受影响；私聊的兜底链若要回落到线上模型，用 `models_fallbacks_set`（`group: "private"`）写入候选链，想恢复继承全局就 `models_fallbacks_clear`（`group: "private"` + `role`）。
  - `drawer` 是本地 `draw` 工具背后云端专职画图 Agent 用的模型，`browser` 是隔离浏览器子代理使用的模型，省略即回退 `main`。8 个子代理角色都是可选的：`worker` 是通用子代理的缺省模型，`news` 给独立新闻 Agent，`research` 给调研与浏览 Agent，`eh` / `sandbox` / `repo` 分别给 EH、沙盒、主人代码助理 Agent，`coding` 给群聊 `/coding` 直通助手（编程问答，回答直通群、不进长期记忆），`speaker` 给群聊零工具纯文本发声角色（可配百炼 `qwen-flash-character` 等纯文本角色扮演模型；不配时与 `main` 同一模型，候选链自动回落该会话 `main` + `fallbacks.main`）；不配时按固定回落链走（`news` / `coding` 回落 `main`，`research` 回落 `browser` → `worker` → `main`，其余回落 `worker` → `main`，全部最终兜到该群 `main`），想单独指定就配对应角色。远程生图 `draw_remote` 由 fish.config.json 的 `drawRemote` 热配置决定（主人要换通道就 `set drawRemote.provider`，换模型就 `set drawRemote.models.<通道>`，不要用 `models_switch` 去切 `image`）。`embedding` 全局独占且仅作只读展示，如需修改请手动编辑 `config/models.json` 后重启。`asr` 是语音转写通道（`models_list` 里显示 `asr=<provider>/<model>`，写 `null` 显示 `asr=off`，没配显示 `asr=(未配置)`），与 `embedding` 同为全局独占的只读角色：主人要开关或调时长上限就 `set asr.enabled` / `set asr.maxSeconds`（热生效；`asr.enabled` 是全局 ASR 总开关，关了连看视频的音轨转写一起停，视频音轨自己的开关与时长上限在 `video.audioEnabled` / `video.audioMaxSeconds`），要换识别模型请手动编辑 `config/models.json` 的 `models.asr` 后重启，不要用 `models_switch`。

- `restart`：重启自己，让代码、配置、人格书的改动生效。只在主人明确让你重启时用；它没有其它参数，也不能和 `set` / `models_switch` 等改配置的参数
  混在一次调用里（混带会被整体拒绝、不重启）——先把配置改好，再单独调一次 `restart`。想解释为什么重启、
  重启前想交代什么，先把要说的话说完再调它（调了之后 1.5 秒进程退出）。重启完成后宿主会自动向这个会话发一条固定确认，
  不需要（也没法）提前留话。

主人没让改就别自己动。改完回话说清楚改了什么、什么时候生效；标「需重启」的字段
要提醒主人用本工具的 `restart`。每次改动都会留审计日志。

fish.config.json 受控字段白名单（生效时机逐字段标注）：

| 字段 | 类型 | 生效时机 | 说明与取值 |
| --- | --- | --- | --- |
| engage | 对象 | 热加载 | 搭话参数（2026-11-06 起只有自由活动模式，开窗两态已退役），只认六个键：freeSeconds 15–3600（自由拍长，秒，缺省 60——多久进群看一眼；大群可拉到 1200 = 20 分钟）、freeBrowsePerHour 0–12（纯安静非禁言状态下每小时期望自主开口次数，允许小数，缺省 1，0 = 恒关，按 ±30% 抖动间隔均匀触发、群聊活跃时顺手重置、禁言时段暂停计时）、freeBatchMax 1–200（单拍收集上限，条，缺省 50，超出丢最旧并留日志）、answerContextSize 1–100（可选，@ 轮背景条数；不设 = 全量未读补到已读标记，设了 = 最近 N 条再剔已读，受 recent 30 条实际容量约束）、answerSenderHistorySize 0–20（可选，@ 轮额外补读 @ 发起者本人的最近 N 条历史消息，0 或不设 = 关闭，同受已读标记过滤（不输入早于 flag 的消息），与群背景去重后按真实到达顺序排列）、byGroup（对象：群号 → 覆盖参数，键目前仅认 QQ 纯数字群号，为该群单独覆盖上述参数，未覆盖键/群回落全局——大群差异化调参的入口）；旧键 policy 已废弃忽略；未知键告警并忽略，全部非法才整块拒绝。搭话群表直接取 .env GROUPS |
| video | 对象 | 热加载 | 视频浏览与看视频参数，只认四个键：browseMaxViewsPerRound 1–20（单个浏览轮内实际观看视频的次数上限，缺省 5）、dailyBudget 10–500（B 站每日请求总预算，次，缺省 60，热灌共享客户端）、audioEnabled（true/false，缺省 true；看 B 站 / QQ 群视频时是否转写音轨，false = 零音轨下载 / 零 ffmpeg / 零 ASR 请求）、audioMaxSeconds（15–300 的整数，缺省 180，单个视频最多转写开头多少秒音轨；超出部分不转写，返回里标明「仅前 M:SS，共 M:SS」）；音轨转写还需 asr.enabled 与 models.asr 凭据同时就位。自主行动频率在 engage.freeBrowsePerHour（video.browseChance 已随开窗模式退役删除）；未知键告警并忽略，全部非法才整块拒绝 |
| ammo | 对象 | 热加载 | 已停用的旧 B 站弹药管线兼容字段：仍受理与校验（旧配置不报错），但不再驱动 worker 逛轮/弹药分享；仅 dailyBudget 在 video.dailyBudget 缺省时作回退。旧键：slots / browseMinutes / ttlHours / dailyBudget / maxPicksPerRun / refillTarget |
| news | 对象 | 热加载 | 新闻播报参数，只认五个键：at（HH:MM 开始取料时点，缺省 10:30）、targetGroup（纯数字群号，空串 = 不启用；必须是 GROUPS 白名单内的群号，域校验在运行时）、topics（topic 数组，每条只认 name / sources / prioritySources / keywords / exclude / maxOutput 六键：sources 枚举 60s/jiemian/huxiu/ithome/people/zhihu_daily/weibo_hot/baidu_hot/36kr/geekpark/ifanr/sspai/thepaper/qq_news/sina_news/toutiao/yystv/bilibili_hot/zhihu_hot/acfun/ngabbs/miyoushe/genshin/starrail/honkai/github/dgtle（后 19 个走自建 DailyHotApi 聚合服务；people 人民网已停更，仅为兼容老配置保留）；prioritySources 可选，必须是本 topic sources 的子集，这些源的条目不经关键词命中直接进候选池最前排、占比最多 floor(perTopicInput/2)，不在 sources 内的项剔除并告警；maxOutput 可选，板块级输出上限 1–10 的整数，缺省回落 perTopicOutput，非法只告警忽略该字段；坏 topic 整条剔除并告警。显式给 topics 就整体覆盖缺省五板块，固定顺序与配额 AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2（AI 以 GitHub 热门项目为高权重直通源并轻度排除财报 / IPO / 股价 / 融资 / 估值等纯商业财务噪音；科技数码并入数字尾巴；趣闻二次元并入 AcFun / NGA / 米游社 / 原神 / 星穹铁道 / 崩坏3 六个二次元二游源））、perTopicInput 1–20（每 topic 送模型输入上限，条；沙盒自主翻阅模式下宿主内部放宽到 60 条）、perTopicOutput 1–5（每 topic 输出上限，条；板块给了 maxOutput 时以板块为准）；取料带 72 小时机械时效闸，超期旧闻整条剔除；未知键告警并忽略，全部非法才整块拒绝 |
| sendPacingSeconds | 数值 | 热加载 | 0–60，出站配速：同会话相邻两条物理消息实际发送的最小间隔（秒），每条消息发送前生效，0 = 关闭 |
| compact | 对象 | 热加载 | 群聊与私聊统一按真实模型 tokens 换页：最近一次真实模型请求的 input+cacheRead tokens ≥ maxTokens（1000–1000000，缺省 25000）即在完整轮次结束后触发，不截断消息；换页直接保留最后 ≤10 条原话切片、不做 LLM 摘要压缩，长期记忆后台异步抽取；byModel（provider 或 provider/model → 阈值，精确模型键优先）可覆盖。旧 groupReadMessages / maxEntries / maxChars 已停用，写了只给停用提示、不报错 |
| memeCooldownMinutes | 数值 | 热加载 | 0–240，表情包跨轮冷却（分钟） |
| voiceHintProbability | 数值 | 热加载 | 0–1，语音轻推概率（缺省 0.2）：群聊 [特别关注] / [主人] 与私聊 [主人] 发言的轮次按此概率在本轮 round 块附一条 say_voice 提醒；0 = 关闭，1 = 每轮必推；平台不支持语音或人格未配音色时始终不推 |
| shortOpenerProbability | 数值 | 热加载 | 0–1，极短词起手概率（缺省 0.2）：群聊未被 @ 的自由拍按此概率在本轮 round 块附一条起手指令，要求本轮若开口第一条气泡必须先发 5 字以内极短词、后续气泡不限；@ 必答轮、私聊与子代理回注轮不抽签；与 conciseReplyProbability 同拍单次抽签互斥，并按最近 8 条真实出站句长温和纠偏、上一拍刚引导过则本拍冷却跳过；0 = 关闭，1 = 每轮必推 |
| conciseReplyProbability | 数值 | 热加载 | 0–1，十来个字中句正向引导概率（缺省 0.25）：与 shortOpenerProbability 同拍单次抽签互斥，群聊未被 @ 的自由拍未中起手时按本概率在本轮 round 块附一条「十来个字左右短句直接接话」的正向指令，无字数硬限制；@ 必答轮、私聊与子代理回注轮不抽签；0 = 关闭，1 = 每轮必推 |
| catchphraseMaxStreak | 整数 | 热加载 | 0–10，口癖连发上限（缺省 3）：仅人格 frontmatter 声明了 catchphrases 的会话生效，群聊未被 @ 的自由拍按最近真实出站尾部连续带口癖 / 装饰尾音的条数判定，达到本值即在本轮 round 块附一条负向口癖禁令（任一拍不带口癖计数立刻归 0，与句长抽签正交）；0 = 关闭负向压制 |
| gifAutoCollect | 布尔 | 热加载 | 群内 GIF 自动打收图提醒主动顺手收图的开关：缺省 false = 不主动提醒，直发动图同静态图；true 时 ambient 轮给直发动图附双边收录标记、meme_add 允许鱼自己判断收不收。只是提示开关，不是派单闸——谁能派 dispatch_meme_ingest 由主人身份与本轮凭据决定 |
| drawEnabled | 布尔 | 热加载 | 本地画图总开关（资源闸）：缺省 true；false 时 draw 入口即拒、真正提交前再复核一次，热生效不重启，用来临时让出 GPU。COMFYUI_URL 仍只作连接地址 |
| drawBackend | 字符串 | 热加载 | 仅用于 `/draw` 与 `/draw-direct` 的本地单轨底模后端，支持 anima3.8b / anima2.9b / miaomiao-2.9b / nova-2.9b / hooch-2.9b / anima2b / anima2b-v30 / anima3.8b-v30e25 / anima2b-v30e25 / krea2 / glossline-3.8b / nova-reorange-2.9b / anima3.8b-q35（13 个本地单轨底模），缺省 anima3.8b；改完下一次调用即生效，不用重启。同进程热切多套 ComfyUI 管线时可能出现显存驻留/it/s 漂移（ComfyUI dynamic VRAM 特性） |
| drawMainBackend | 字符串 | 热加载 | 主鱼 `draw` 工具使用的 ComfyUI workflow 管线（14 个内置管线，与主模型完全解耦），支持 anima3.8b-wan / anima3.8b / anima2.9b / miaomiao-2.9b / nova-2.9b / hooch-2.9b / anima2b / anima2b-v30 / anima3.8b-v30e25 / anima2b-v30e25 / krea2 / glossline-3.8b / nova-reorange-2.9b / anima3.8b-q35，缺省 anima3.8b-wan；改完下一次调用即生效，不用重启 |
| drawRemote | 对象 | 热加载 | 远程生图（draw_remote）配置，只认三个键：enabled（true/false，缺省 true；false = draw_remote 入口即拒、提交前再复核一次，用来临时停掉远程生图）、provider（当前通道，仅支持 gpt / wan / qwen / gemini，缺省 qwen；改完下一次调用就生效，不用重启）、models（对象：通道 → 模型名，只认 gpt / wan / qwen / gemini 四个键，值必须是非空字符串，缺省 gpt-image-2.6-flare / wan2.7-image / qwen-image-3.0-pro / gemini-3.1-flash-image；只写一个通道不会冲掉其它通道，点路径写法如 `drawRemote.models.gemini`、`drawRemote.models.qwen`）。各通道的端点与凭据仍读 config/models.json 与 config/auth.json，这一块里出现 apiKey / key / token / access / refresh / secret 之类的键会整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| slang | 对象 | 热加载 | 互联网热梗百科（slang）配置，只认四个键：enabled（true/false，缺省 true；false = slang_lookup 入口即拒）、syncSlots（HH:MM 时点数组，缺省 ["03:30"]，空数组 [] = 关闭定时同步）、hotlistSources（热榜筛梗来源枚举数组，仅支持 weibo_hot / baidu_hot / zhihu_hot / bili_hot，缺省全选）、maxMissPerSync（1–50，缺省 20，每次同步批量处理的待提炼 miss_log 上限）。严禁出现 apiKey / key / token / access / refresh / secret 等凭据键，出现即整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| asr | 对象 | 热加载 | 语音转写（ASR）热配置，只认两个键：enabled（true/false，缺省 true；false = 全局 ASR 总开关关闭：收到语音不发起任何网络请求、占位回落 `[语音]`，video 工具的音轨转写也一并停用）、maxSeconds（5–300 的整数，缺省 60，单条语音允许识别的最大秒数，超出严格拒收、不静默截断；只管入站语音，视频音轨时长上限在 video.audioMaxSeconds）。改完下一条入站语音即生效；识别模型在 config/models.json 的 `models.asr`（全局独占，与 `embedding` 同为只读展示），凭据只读 config/auth.json。严禁出现 apiKey / key / token / access / refresh / secret 等凭据键，出现即整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| screenshot | 对象 | 热加载 | QQ 消息截图热配置（群聊 `/截图` 命令与 `screenshot_messages` 工具共用），只认四个键：enabled（true/false，缺省 true；false = 总开关关闭：`/截图` 与 `screenshot_messages` 一律拒绝，不发起任何请求）、maxMessages（1–15 的整数，缺省 12，单张截图最多渲染的消息条数）、cooldownSeconds（0–600 的整数，缺省 30，同一群两次截图的最短间隔，0 = 不限）、defaultTheme（light / dark，缺省 light，未指定主题时用）。改完下一次截图即生效；渲染端点与令牌（`RENDERER_URL` / `RENDERER_TOKEN`）只读 .env，不在这里配。严禁出现 apiKey / key / token / access / refresh / secret 等凭据键，出现即整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| coding | 对象 | 热加载 | `/coding` 直通助手与主鱼 `dispatch_coding` 派单共用的热配置（编程问答：回答直通、不进主鱼上下文与长期记忆），只认四个键：enabled（true/false，缺省 true；false = 总开关关闭：`/coding` 一律回未开启提示、`dispatch_coding` 一律拒单，不发起任何请求）、cooldownSeconds（0–600 的整数，缺省 30，只管非主人两次 `/coding` 的最短间隔，0 = 不限；主人豁免，`dispatch_coding` 派单不受它限制）、idleResetMinutes（5–240 的整数，缺省 30，会话闲置多少分钟后自动开新帖并销毁旧沙盒）、defaultTheme（light / dark，缺省 dark，Markdown 卡片缺省主题）。改完下一次 `/coding` 或 `dispatch_coding` 即生效；权限不在这里（主人任意会话可用，非主人仅 .env GROUPS 白名单 QQ 群可用），单次硬超时与内嵌图上限是代码常量；模型在 config/models.json 的 `models.coding`（可选，缺省回退 main），凭据只读 config/auth.json，不在这里配。严禁出现 apiKey / key / token / access / refresh / secret 等凭据键，出现即整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| chatDraw | 对象 | 热加载 | 聊图极速模式（10 秒单阶段本地出图伴随模式）按会话热配置，只认两个键：enabledChats（baseChatKey 字符串数组，不含 `#人格` 后缀，如 `qq:group:123456` / `qq:private:789012`，缺省 `[]` 全关）与 allowedGroups（允许非主人群友自己发 `/chat-draw` 开关聊图的 QQ 群号白名单，纯数字字符串数组，缺省 `[]`）。严禁出现 apiKey / key / token / access / refresh / secret 等凭据键，出现即整块拒绝、不落盘；未知键告警并忽略，全部非法才整块拒绝 |
| download | 对象 | 热加载 | `/download` 磁力下载热配置，只认 `dir`（字符串，缺省 `""`）：空串直落默认根目录（容器栈 `/downloads` → 宿主 `/Volumes/WD HC320/下载`）；支持点路径 `download.dir` 热改。相对子目录（如 `yugang` / `anime`）拼在根目录下；容器栈绝对路径仅允许 `/downloads` 或 `/downloads/...`（外接非容器 aria2 可填合法非系统根绝对路径）。严禁 `.` / `..` 路径段、反斜杠、控制字符或凭据键 |
| browserEnabled | 布尔 | 热加载 | 隔离浏览器子代理总开关：缺省 false；true 时允许 browser 工具调度 Playwright 侧车，改完下一轮生效 |
| browserMaxSteps | 数值 | 热加载 | 1–30 的整数（缺省 12），隔离浏览器子代理单次调用最大动作步数 |
| browserMaxPerRound | 数值 | 热加载 | 1–5 的整数（缺省 2），单轮内允许调用 browser 工具的最大次数 |
| voices | 对象 | 热加载 | 人格 → 语音配置（含点号人格名需整块设置），支持两种 engine：默认 `gpt-sovits`（单实例热切：`url`/`gptModel`/`sovitsModel`/`referWav`/`referText` 必填，`referLanguage` 默认 zh）或 `qwen-tts`（云端 SpeechSynthesizer：`engine: "qwen-tts"`、`url`/`model`/`voice` 必填，`provider` 默认 `qwen-token-plan-cn` 从 `config/auth.json` 读 key、`language` 默认 zh、`instruction` 可选、`hotFix` 可选即音色级热修正）；两者均支持可选 `speed`（0.5–2）。严禁把 apiKey 写入 fish.config.json，缺字段会 fail closed |
| voiceHotFix | 对象 | 热加载 | qwen-tts 全局热修正表（所有 qwen-tts 音色共享，热生效，改完下一条语音即用新表）：只认两个键 `pronunciation`（词语 → 拼音，纠音，如 `{"露馅": "lou4 xian4"}`）与 `replace`（原词 → 合成前替换文本，如 `{"B站": "哔哩哔哩"}`），单表最多 200 条，键与值都必须是非空字符串；`{}` = 清空全局表；顶层出现其它键（含 apiKey / token）整块拒绝不落盘。单音色覆盖写在 `voices.<人格>.hotFix`（同词以音色表为准）；可点路径单词设置，如 `voiceHotFix.pronunciation.露馅` |
| weeklyGroupId | 字符串 | 热加载 | 周报群号（纯数字），空串 = 不发；下次周报触发时按新值执行 |
| privateWhitelist | 数组 | 热加载 | 允许私聊的非主人 QQ 号白名单（纯数字字符串数组，缺省 `[]`，去重保留顺序，改完下一条消息即热生效，数组字段需整块设置）；好友私聊走独立会话与好友模板、仅开放 9 个基础/理解与聊图工具与 `/help` / `/new` / `/人格` / `/chat-draw`，绝不提权为主人 |
| thinking | 布尔 | 需重启 | 思考开关：false = 关思考，true = 该模型最低可用档。各 provider 的字段差异由 config/models.json 的 thinkingLevelMap 映射；关不掉时启动日志会告警 |
| repeatEcho | 布尔 | 热加载 | 群聊机械复读（+1）彩蛋总开关：缺省 `true`；两位不同群友严格相邻发同一条短纯文本（≤40 字、无图/语音/@/链接/命令）时延迟 5 秒机械复读一次，改完下一条消息即热生效（关掉后等待中的延迟发送一并取消） |
| routerReplyHint | 布尔 | 热加载 | Router 放行 speaker 时是否附带温和回复参考建议：缺省 `false`（关闭态对 Router prompt 与 Speaker 轮输入零字符影响）；`true` 时 Router 输入追加建议协议、`route=speaker` 的 JSON 可带非空 `hint`（清洗后按码点截断 120），Speaker 轮尾 `<system-reminder kind="round">` 多一行回复参考建议，仅作温和建议，改完下一条消息即热生效 |
| toolTimeoutSeconds | 数值 | 需重启 | 5–600，单次工具调用超时（秒） |
| uncensoredModels | 数组 | 需重启 | 群聊启用开放尺度标准（`conduct/group-uncensored.md`）的主模型列表，缺省 `[]`（未命中走默认 `conduct/group-standard.md`）；每项支持 `provider/modelId`、`provider/*` 或 `provider`，空数组合法，去重保留顺序，启动时冻结生效，改完需重启（数组字段需整块设置） |
