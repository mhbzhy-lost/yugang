# 进模型 · 子代理与后台任务：定时提醒到点、在途任务尾段、子代理回注帧。
# 左边是代码里的 key，右边是文本；一行一条，`{{var}}` 经 renderTemplate 严格替换（缺变量抛错）。跨文件重名 key 启动即报错。
# 定时任务到点注入轮（src/tools/remind/，fish.reminder durable task 的 due 相位）：
# {{note}}=要做的事、{{by}}=谁让设的（task 侧兜底「大家」）。单行模板（messages.md 一行一条），
# 分行由 \n 转义在渲染后展开；到点必答。
reminder_due: [定时任务到点]\n发起人：{{by}}{{mentionHint}}\n事项：{{note}}
reminder_due_targeted: [定时任务到点]\n发起人：{{by}}\n提醒对象：{{target}}{{mentionHint}}\n事项：{{note}}
reminder_due_cross: [定时任务到点]\n发起人：{{by}}{{mentionHint}}\n记录人格：{{persona}}\n事项：{{note}}
reminder_due_cross_targeted: [定时任务到点]\n发起人：{{by}}\n记录人格：{{persona}}\n提醒对象：{{target}}{{mentionHint}}\n事项：{{note}}
reminder_due_mention: （请用 mentions: ["{{userId}}"] @ 对方）
# 异步子代理（src/app/async-jobs.ts，2026-12-15 工具全面异步化）：
# inflight_jobs_hint 拼在当轮 user 尾部（> 消息结束 / 身份锚点之后，绝不进 system；compact.ts 的 HOST_TAIL_STRIP_PREFIXES 与
# prompt-guard 据首 token [在途任务] 剥离 / 中和），{{items}} 为逐条简述行（inflight_jobs_line，简述经 sanitizeExternalText maxLen 60
# 并中和伪造宿主标签）；
# subagent_result_frame / subagent_result_failed_frame 是回注轮（entry kind fish.subagent_result，trigger.kind=subagent_result、
# userId 必空）的整段 user 文本：{{brief}}=派单时清洗过的任务简述，{{summary}}=<untrusted_subagent_result> 边界包裹的脱敏摘要。
# 单行模板，分行由 \n 转义在渲染后展开。两帧都按「谁起的头」区分：有人托付的任务要开口（说结论 / 简短报失败），
# 主鱼自己主动逛着起意派的任务没新东西就沉默、失败就忽略（与 prompt/runtime.md 后台任务段、dispatch_draw/TOOL.md 同一口径，不互相转指）。
inflight_jobs_hint: 在途任务：\n{{items}}
inflight_jobs_line: - {{brief}}
subagent_result_frame: [子代理回执] 任务「{{brief}}」已完成：\n{{summary}}
subagent_result_failed_frame: [子代理回执] 任务「{{brief}}」失败：{{summary}}
subagent_draw_delivered_frame: [子代理回执] 自主画图「{{brief}}」已直接发送（缩略图附末尾）：{{summary}}
subagent_result_files_hint: \n产出文件（已落盘，勿用 say_media 或 look 发送/读取）：\n{{files}}
subagent_result_files_delivered_hint: \n产出文件（宿主已直接发送，勿重复发送）：\n{{files}}
# Worker 专属回执帧（src/worker/、src/app/worker-wiring-*.ts）；缩进与拼接留在代码
worker_draw_delivered: 已生成图片并准备交付。
worker_image_search_empty: 没搜到匹配的图片结果。
worker_image_search_untitled: （无标题）
worker_image_search_site: [{{site}}]
worker_image_search_score: (score={{score}})
worker_image_search_source_page: 来源页：{{url}}
worker_image_search_direct_url: 图片直链：{{url}}
worker_image_search_origin_url: 原图地址：{{url}}
worker_image_search_thumbnail: 缩略图：{{url}}
worker_image_search_alt: 图注：{{alt}}
worker_image_search_brief: 摘要：{{brief}}
worker_browser_obs_summary: 摘要：{{summary}}
worker_browser_obs_summary_empty: （无）
worker_browser_obs_steps: 动作数：{{steps}}
worker_browser_obs_verified_url: 核验网址：{{url}}
worker_browser_obs_index_file: 沙盒索引：{{file}}
worker_browser_obs_sandbox_files: 沙盒抓包文件（共 {{count}} 个）：{{files}}
worker_browser_obs_hint: 提示：可用 read / grep 翻看抓包正文，用 look 查看截图（browser/ 目录截图不可直接 say_media 发送）。
worker_browser_obs_warnings: 告警：{{warnings}}
worker_browser_obs_error: 错误：{{error}}
