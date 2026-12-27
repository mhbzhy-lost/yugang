# 不进模型 · 人类机械回执：`/` 闸前指令、/记忆 审批、/download、/draw、/截图、/coding、/eh、/avscan、/help、/人格、/压缩、/new、
# /chat-draw 开关回执；working_* / draw_stage_* 稍等提示；新闻播报成品模板；compact_fallback_log 宿主日志。
# 左边是代码里的 key，右边是文本；一行一条，`{{var}}` 经 renderTemplate 严格替换（缺变量抛错）。跨文件重名 key 启动即报错。
busy_reply: 正在忙，稍等一下再叫我
# `/关注`（特别关注）机械命令回执（2026-12-22 自 src/tools/watch 迁入工具面之外；仅主人、仅群聊）
watch_is_master: 你是我的主人，不入特别关注名单——名单只收群友
watch_group_only: 特别关注只管群里的群友，私聊里没有可关注的人
watch_need_id: 得给我那个人的号（QQ 号或微信 id），空的或带空格的不算
watch_need_note: 说说要我记什么——怎么称呼他、该留意什么
watch_added: 记住了：{{who}}——{{note}}
watch_removed: 不再关注 {{userId}} 了
watch_not_found: 本来就没记过 {{userId}}
watch_empty: 现在没特别关注的人
watch_unknown_member: {{userId}} 不在这个群里，号可能抄错了，先核准再记
watch_no_members: 拿不到群成员名单，暂时没法校验号码，稍后再试
# 新闻机械播报成品模板：独立新闻 Agent（agents/news/）只负责选材改写，不调用 say_*；宿主按 sourceRef
# 渲染 canonical 链接，无总篇幅截断——每个非空板块渲染成一条独立消息（首条带日期头、末条带收尾语，板块间
# 固定 3 秒间隔发送），每条摘要 ≤60 字；行首保持出口策略接受的符号。
news_header: 「{{date}} 新闻速递」
news_topic: ▸ {{topic}}
news_item: · {{summary}}（{{source}}）{{url}}
news_closing: ——{{closing}}
# 重耗时工具执行中的宿主机械提示（工具 execute 入口经 outbox 发出，不是模型发言）：
# 只在 answer 轮发（有人正在等）；ambient / injection / 自己逛的破窗轮不发——没人问，
# 冒一句「稍等」像和空气说话（src/working-receipt.ts 是唯一判定）。
# 2026-12-15 工具全面异步化后主鱼画图 / 收表情都走 dispatch_*（受理后由主鱼自行 say_words，不发机械提示）：
# working_draw* 与 draw_stage_* 只服务 /draw、/draw-direct 机械命令，working_video / working_restart 仍由直通工具触发（后者走 config 的 restart），
# working_qwen_draw / working_meme_import / working_meme_add 仅余旧内核单测引用。
working_video: 我去把这个视频翻出来看看，稍等
working_draw: 在画了，单人一张大概两分钟，稍等一下下
working_draw_fast: 快速模式起笔，一分钟出头就好，稍等
working_draw_interaction: 在画了，精修工序比较多，大概两分钟，稍等一下下
working_qwen_draw: Qwen 在画了，分辨率高的话要一分钟上下，稍等
working_meme_import: 新表情到货，我一张张过目
working_meme_add: 正在把新表情收进柜子，一张张来
working_restart: 我去重启一下，马上回来
draw_stage_sketch: 初稿画好了，正在一阶放大细化，别急
draw_stage_refine: 一阶细化完成，正在二阶精修光影和纹理
draw_stage_detail: 精修差不多了，正在做最后细节收尾，马上出图
cmd_compacted: 已压缩：{{tokens}} tokens 换成新页（原 {{entries}} 条/{{chars}} 字）
cmd_compact_skip: 这个会话没什么可压的
cmd_new_ok: 已开启全新的空白私聊会话，之前的对话已清空。
cmd_new_private_only: /new 仅支持在私聊中使用；群聊换页请用 /压缩。
# 主人经 config(action=restart) 重启后，宿主启动恢复（src/app/lifecycle.ts）按 restart.notice.json 向原会话发的固定确认；
# 2026-12-16 随 restart 并入 config 从工具包 messages.json 迁入中心（停用包不再持有 tool-messages）
restart_done: 重启完成，配置已生效。
cmd_switched: 切换完成，当前人格：{{persona}}
cmd_bad_persona: 没有这个人格：{{persona}}。{{list}}
cmd_unknown: 不认识的指令：{{cmd}}。可用：/help、/人格、/压缩、/new（仅私聊）、/do、/eh、/avscan、/download、/draw、/截图
# /download 闸前机械命令回执（src/commands/download.ts 消费）
cmd_download_usage: 用法：/download <磁力链接 | http(s) 直链 | 指令>（如查进度、列队列、移除 <GID>），或引用含磁力/直链/合集的消息回复 /download
cmd_download_not_configured: /download 未配置 aria2 RPC（需同时设置 ARIA2_RPC_URL 与 ARIA2_RPC_SECRET）
cmd_download_busy: 当前会话已有正在处理的 /download 任务，请稍后再试
cmd_download_no_model: 没有可用的下载子代理模型（请检查 config/models.json）
cmd_download_failed: /download 执行失败：{{reason}}
cmd_download_empty: /download 子代理未返回有效内容
help_scene_master_private: 当前场景：主人私聊（全量权限）
help_scene_friend_private: 当前场景：好友私聊（独立会话，不参与长期记忆）
help_scene_group: 当前场景：群聊
help_commands_line: 可用指令：{{commands}}
help_capabilities_line: 可用能力：{{capabilities}}
help_master_extra_line: 主人专属指令：{{commands}}
# /记忆 审批指令（闸前机械通道，主人私聊；群内只回引导语）的文案；缺省轨道=私有
cmd_memory_group: 记忆审批在私聊里做，单独发我 /记忆 就行
cmd_memory_usage: 用法：/记忆 看待审；/记忆 查看 <父id>；/记忆 同意 <父id|子项id> [公共|私有]；/记忆 拒绝 <父id|全部>；/记忆 删除 <id>
cmd_memory_empty: 现在没有待审的记忆
cmd_memory_list_header: 待审 {{count}} 批 / 最早 {{age}}前（同意缺省并入私有；公共=该人格全部会话可见）
cmd_memory_entry: [{{id}}] {{persona}} · {{origin}} · {{age}}前 · 剩余 {{count}} 项 · {{digest}}
cmd_memory_detail_header: [{{id}}] {{persona}} · {{origin}} · 剩余 {{count}} 项
cmd_memory_item: [{{id}}] {{digest}}
cmd_memory_supersede_note:   将失效：{{id}} {{text}}
cmd_memory_supersede_item_note:   将随本项失效：{{id}} {{text}}
cmd_memory_supersede_only_note:   仅失效、无替代：{{id}} {{text}}
cmd_memory_expire_note:   淘汰：{{id}} {{text}}（依据「{{quote}}」）
cmd_memory_expire_mismatch: 这条淘汰的目标事实不在{{track}}层（或已失效），没有做任何改动：{{id}}；换另一个轨道再批
cmd_memory_supersede_mismatch: 这条取代的目标事实不在{{track}}层（或已失效），没有做任何改动：{{id}}；换另一个轨道再批
cmd_memory_changed: 这批待审在脱敏期间发生了变化，没有做任何改动：{{id}}；请重新查看后再批准
cmd_memory_more: 还有 {{count}} 条更新的没显示，先处理完这些再列
cmd_memory_ok: 已批准 {{id}} 并入{{track}}记忆：{{digest}}；剩余 {{count}} 项（0 即本批已审完）
cmd_memory_publicize_failed: 这条公共记忆的 AI 脱敏没有通过，没有入库：可以重发一次 /记忆 同意 {{id}} 公共，或改批私有
cmd_memory_missing: 没有这条待审：{{id}}
cmd_memory_no_origin: 这条没有来源会话，落不了私有，显式选公共再试：{{id}}
cmd_memory_rejected: 已拒绝：{{id}}
cmd_memory_rejected_all: 已拒绝全部 {{count}} 条待审
cmd_memory_deleted: 已删除记忆 {{id}}（{{doc}}）
cmd_memory_delete_missing: 没有这条记忆：{{id}}
# 换页降级告警（compact.ts 降级换页成功后由 index.ts 打）：宿主日志文案，不打印内容。
compact_fallback_log: 换页摘要失败，降级机械换页 {{chatKey}} {{reason}}
cmd_draw_usage: 用法：/draw <自然语言描述>（本地无审查 Anima 直出，支持多轮增量精调）；发 /draw reset（或 /draw 重置 / /draw 新图）可清空本会话上下文。
cmd_draw_reset: 已清空本会话的 /draw 画图上下文，下一条将从全新画面开始。
cmd_draw_disabled: 本地画图总开关已关闭，暂不可用。
cmd_draw_unconfigured: 未配置本地画图服务（需在 .env 配置合法的 127.0.0.1 COMFYUI_URL 与 LOCAL_DRAW_LLM_URL）。
cmd_draw_busy: 当前已有画图任务进行中，请稍后再试。
cmd_draw_llm_unreachable: 本地画图模型服务不可达，请检查 llama-server 与本机隧道状态。
cmd_draw_llm_timeout: 本地画图模型响应超时，请稍后重试。
cmd_draw_invalid_args: 本地画图模型未能生成合法的 Anima 画图参数，请换种描述或 /draw reset 后重试。
cmd_draw_comfy_failed: 本地 ComfyUI 出图失败，请查看鱼日志排查。
cmd_draw_direct_usage: 用法：/draw-direct [角色/服装/画风/比例/底模/快速/高清 等中文参数，可选] pos: <英文正向提示词> [neg: <英文负向提示词>]；提示词由你直给、本地模型只挑参数，pos: 必填，neg: 可选，支持中英文冒号与多行。
# 机械 /截图 命令回执（src/commands/screenshot.ts 消费；仅 QQ 群聊，经无网渲染 sidecar 出图）：
cmd_screenshot_usage: 用法：/截图 [条数 1-15] [浅色|深色]（或 /screenshot）。引用回复某条消息时从那条开始截，不带条数截 1 条；不引用则截最近几条，不带条数截 5 条。
cmd_screenshot_disabled: 消息截图功能已关闭，暂不可用。
cmd_screenshot_unconfigured: 未配置截图渲染服务（需在 .env 配置 RENDERER_URL 与 RENDERER_TOKEN）。
cmd_screenshot_cooldown: 截图太频繁了，{{seconds}} 秒后再试。
cmd_screenshot_busy: 这个群的截图正在进行中，稍等一下再发。
cmd_screenshot_failed: 截图失败（{{code}}），稍后再试。
cmd_screenshot_truncated: 内容过长，截图底部已被截断。
# 机械 /coding 直通命令回执（src/commands/coding.ts 消费；编程问答直通、不进主鱼上下文与长期记忆）：
coding_disabled: /coding 直通助手已关闭，暂不可用。
coding_usage_hint: 用法：/coding <问题或代码>（或 /coding new 重置会话）。也可以引用消息或附带图片（如报错截图）再发 /coding 让它分析。
coding_in_flight: 这个会话的 /coding 还在跑，等它回完再发。
coding_cooldown: /coding 太频繁了，{{seconds}} 秒后再试。
coding_reset_done: 已重置本会话的 /coding 上下文，下一条从全新会话开始。
coding_failed: /coding 没跑成：{{reason}}
coding_empty: 这次 /coding 没有拿到可发送的回答，换个问法再试。
coding_reason_timeout: 超时了，没跑完
coding_reason_max_steps: 步数超限，问题太复杂
coding_reason_aborted: 被中止了
coding_reason_model_missing: 没有可用的模型
coding_reason_unknown: 出了点问题
cmd_meta_usage: 请引用一张 PNG 图片发 /meta，或发 PNG 图时附带 /meta，即可直接提取正向 prompt（不经过主模型）。
# 机械 /eh 直通命令回执（src/commands/eh.ts 消费；绕开主鱼审查直调本地 EH 子代理，经 outbox 直发）：
cmd_eh_usage: 用法：/eh <检索描述> 或 /eh <画廊/阅读页链接> [说明]（直通 EH 检索子代理，不经过主鱼审查）。
cmd_eh_task_long: /eh 任务描述太长了，请精简到 {{max}} 字以内。
cmd_eh_working: 收到，正在直通 EH 检索，稍等一下。
cmd_eh_disabled: EH 浏览总开关已关闭，暂不可用。
cmd_eh_busy: 这个群已有 /eh 任务在跑，等它跑完再试。
cmd_eh_no_model: 未配置 EH 子代理模型（config/models.json）。
cmd_eh_failed: EH 检索没跑成：{{reason}}
cmd_eh_empty: 这次 EH 检索没有拿到可发送的内容或图片。
# 机械 /avscan 截图搜番命令回执（src/commands/avscan.ts 消费；闸前直通压图后调 avscan.cc，经 outbox 回纯文字 + 链接、不发图）：
cmd_avscan_usage: 用法：引用一张图发 /avscan，或发图时附带 /avscan，即可用截图搜番（不经过主模型）。
cmd_avscan_usage_extra: /avscan 不接受额外参数，直接引用一张图发 /avscan，或发图时附带 /avscan 即可。
cmd_avscan_cooldown: 搜番太频繁了，{{seconds}} 秒后再试。
cmd_avscan_busy: 这个群的搜番正在进行中，稍等一下再发。
cmd_avscan_image_invalid: 这张图处理不了：{{reason}}
cmd_avscan_empty: 没搜到匹配的番号，换一张更清晰的截图试试。
cmd_avscan_rate_limited: AVScan 请求太频繁被限流了，过几分钟再试。
cmd_avscan_timeout: AVScan 响应超时，稍后再试。
cmd_avscan_failed: AVScan 识别失败（{{code}}），稍后再试。
cmd_avscan_result_header: AVScan 识别结果（前 {{count}} 条）：
cmd_avscan_result_item: {{n}}. {{code}}{{similarity}}{{time}}
cmd_avscan_result_similarity: ｜{{percent}}%
cmd_avscan_result_time: ｜命中 {{time}}
# 聊图极速测试模式开关回执与轮次尾注（src/commands/admin.ts 与 src/app/rounds.ts 消费）：
cmd_chat_draw_on: 本会话已开启聊图测试模式（每次文字回复搭配一张 10 秒极速本地生图），再发 /chat-draw 可随时关闭。
cmd_chat_draw_off: 本会话已关闭聊图测试模式，恢复普通聊天。