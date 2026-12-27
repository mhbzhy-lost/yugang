# 进模型 · 出口与安全回执：四个 say_* 的策略码、fs 共用拒绝、平台能力拒绝、工具超时（以工具错误返回给模型，不静默丢弃）。
# 左边是代码里的 key，右边是文本；一行一条，`{{var}}` 经 renderTemplate 严格替换（缺变量抛错）。跨文件重名 key 启动即报错。
# 出口共享：四个 say_* 的策略码、回执与轮内状态
say_sent: 已发到群里
say_once: 这一轮发得太密了，先停一下
empty: 空消息，没什么可说的
too_long: 太长了（{{length}} 字，上限 {{limit}}），压成一句群里的话
too_many_segments: 没被 @ 自由接话时单条最多 {{limit}} 段（按标点、换行、空格切成了 {{count}} 段），精简到 {{limit}} 段以内再发即可
markdown: 不要用 {{what}}
secret: {{what}}
duplicate: 刚说过一样的话，换个说法或者别说
provenance: 这段是从思考或工具结果里抄的（连续 {{overlap}} 字重合），自己重说一遍
media_outside: 图片路径不在媒体目录里
media_missing: 找不到这个图片文件
media_type: 不支持的图片格式：{{ext}}
media_big: 图片太大了（{{size}}MB）
media_magic: 文件头不是图片，拒绝发送
voice_with_media: 语音不能和图片、表情包一起发，选一个
file_with_media: 文件不能和图片、语音、表情包一起发，选一个
quote_msg_invalid: quoteMsgId 对不上这一轮里的任何消息（要用 [m:…] 里的数字），这次没发出去，修正后重发即可
say_link_not_allowed: 这个链接不是你这轮工具结果里出现过的（{{url}}），不要自己编链接；要看某个视频就先用 video 打开，链接会由它返回
# 平台能力显式拒绝（多平台）：会话所在平台没有该能力时以工具错误返回，不静默降级、不拖出 TypeError
platform_unsupported_react: 这个平台不支持贴表情回应，这次没贴，也不要再试
platform_unsupported_voice: 这个平台不支持发语音，这次没发出去；想说的改用文字说，不要再试语音
# 工具超时（host 侧注入，不属于任何单个工具）
tool_timeout: 这个工具卡住超过半分钟了，先别重试，换个办法或者说句话