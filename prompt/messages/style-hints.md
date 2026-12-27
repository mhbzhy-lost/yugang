# 进模型 · 群聊事前动态风格与表达尾注（src/egress/style-hint.ts 消费，架构决策见 docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md）：
# 统一由宿主包进 `<system-reminder kind="style" ...>` 置绝对末尾，零额外 LLM 往返、零圆括号降权。
# 左边是代码里的 key，右边是文本；一行一条，`{{var}}` 经 renderTemplate 严格替换（缺变量抛错）。跨文件重名 key 启动即报错。
# 群聊事前动态风格与表达尾注（src/egress/style-hint.ts 消费，架构决策见 docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md）：
# 统一由宿主包进 `<system-reminder kind="style" ...>` 置绝对末尾，零额外 LLM 往返、零圆括号降权。
style_hint_closer: 换个收口，别再用「{{token}}」结尾。
style_hint_opener: 换个开头，别再用「{{token}}」起手。
style_hint_dash: 本拍不用破折号「——」，直接用逗号或空格断句。
style_hint_cliche: 换句大白话说事，避开套话「{{token}}」。
style_hint_meme_dry: 本拍优先配一张 say_meme 表情包或用 react 贴个表情。
style_hint_signature: 本拍换个口吻，停用招牌词 {{tokens}}，直接用平常话接。
style_hint_tiny: 本拍极短回复：若发言只回 1–5 字，例如 {{examples}}，直接接词不造句。
style_hint_tiny_plain: 本拍极短回复：若发言只回 1–5 字，直接接词不造句。
style_hint_short: 本拍必须短句：若发言严格控制在 8 字以内，只发 1 个单句、不用逗号，砍掉铺垫直接抛结论。
style_hint_burst: 本拍分条连发：同一话题的 messages 拆成 2–3 条短气泡发出。
style_hint_single: 本拍单气泡发送：同一话题在 replies 的 messages 里只发 1 条完整的话，不拆条。
engage_policy_multi_topic: 本拍有多条并行话题：每项 replies 只接一件事；接多个无关话题就拆独立项并各自挂 quoteMsgId，最多 2 项。
style_hint_signature_dry: 最近几拍口吻偏平，本拍自然带回你的标志口吻，例如 {{tokens}}。
style_hint_energy_dry: 最近几拍语气偏平，本拍放开情绪，自然带点感叹！、笑声或反问？，按你自己的口吻来。
style_hint_streak_brake: 连插提醒：你已连续插话 {{count}} 拍；除非被点名或追问，本拍输出 [潜水]。
engage_policy_watched_voice: 本轮有 [特别关注] 群友发言且已配语音：若回应且 200 字内无链接/代码，优先用 say_voice 发语音搭话，台词里直接叫对方称呼、不用文字引用。
engage_policy_master_voice: 本轮有 [主人] 发言且已配语音：若回应且 200 字内无链接/代码，可顺手用 say_voice 发语音搭话，台词里直接叫对方称呼、不用文字引用。
private_master_voice_hint: 语音提醒：当前人格已配语音；本轮若适合语音回应且 200 字内无链接或代码，可顺手用 say_voice 发语音回复主人，只写说出口的台词、不带括号动作。