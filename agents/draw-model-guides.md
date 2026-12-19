# 底模专属使用指南

一节一个底模：二级标题必须精确匹配画图 Agent 底模目录里的底模 key（如 `oneObsessionAnima_v30`）。
未列出的底模没有额外指南，按系统提示的默认写法（Anima 槽位：核心 tag + 英文自然语言画面描述）。
每节正文会缩进附在 `/draw` 与云端 `drawer` 底模目录对应条目的正下方，只写该底模区别于默认写法的硬性要求。

## oneObsessionAnima_v30

- 严格只写纯英文逗号分隔的 Danbooru tag，不写英文自然语言句子；全部画面内容都写进 `prompt`，不要传 `description` 字段（该底模没有自然语言槽，传了会被拒绝）；不确定准确 tag 时先调 `tags` 查表（没有 `tags` 工具可用时改用有把握的常见 tag）。
- 禁止自行添加色彩、光照、氛围等影响画风的词（如 `sunlight`、`backlighting`、`warm lighting`、`dappled sunlight`、`light rays`、`lens flare`、`colorful`、`vibrant`、`cinematic lighting`、`flat colors` 等），除非用户明确要求；只忠实写人物、动作 / 体位、表情、衣着、镜头与基础场景词。

## DeltaMix 3.8B Q35 V6

- 必须用「核心短 tag, Description: 英文自然语言完整句子」混写，并拆成两个字段分别填：`prompt` 只写核心短 tag（人数、角色基础词、画风与镜头景别等，供 0.6B 锚定画风与特征），`description` 用流畅英文自然语言完整句子写主体、动作、服饰、环境与光影（供 Qwen 3.5 4B 接管构图与语义）。宿主会自动以 `, Description: ` 把两个字段机械拼接，不要在 `prompt` 里手写 `Description:` 前缀，也不要用句号 `.` 把自然语言直接接在 tag 后面。
- 复杂构图与多人场景：`description` 先用一句总览定人数与各角色身份，再给每个角色独立起句并显式写绝对/相对空间方位（如 `on the left` / `top right` / `in the foreground` / `behind`）；多人时严禁使用模糊代词（`she` / `he` / `they` / `her` / `his`），每个动作、表情与手持物必须重复明确角色名或固定外貌称呼以防属性串台。
- 避免 `(tag:1.3)` 类重度括号加权，改用自然语言细节与焦点描写强调主体；`prompt` 与 `description` 合计控制在约 250–350 英文词以内（不超过 512 token 窗口），把核心主体与空间布局放在前段，次要环境细节放后段。
