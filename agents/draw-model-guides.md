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
- **R18 / NSFW 裸露与性行为双模式**：涉及全裸、露点或性行为互动时必须传 `nsfw: true`（日常 SFW 与泳装等轻度擦边不要传），由宿主自动切换尾压 `flat colors, masterpiece, absurdres` 与去油负向；此时 `prompt` 只写简洁核心 tag（人物外貌/状态、`(sex)` 等核心互动、表情与基础场景），**不要写 `explicit`**；复杂双人构图仍需写 `description`，但**必须严格限定为 35–60 词纯空间/体位/手位/视角白描**（只写谁在哪、动作与手部落点、视线表情、衣着与基础场景），**严禁写任何光影、阴影、肤质、汗光或氛围文学描写**（如 `warm/golden lighting`、`dramatic shadows`、`rim light`、`glistening/glowing skin`、`beads of sweat`、`passionate`、`rich highlights`），防止画风滑向暗沉油腻。

## DeltaMix 3.8B V8

- **核心要素全部进 `prompt`，`description` 自然流畅**：`DeltaMix 3.8B V8` 走单路 Qwen3 0.6B 编码器，用户点名的全部核心视觉要素（人数、`solo`、景别 / 机位、核心动态与表情如 `dynamic pose` / `smile` / `looking away`、关键发色与服装主色、核心道具、天气与主要光源 / 装饰）必须直接用常见英文 Danbooru tag（小写空格，勿把 `16:9` / `3:4` 等画幅比例写进 `prompt`，未要求特写时不硬加 `upper body`）锚定在 `prompt` 里；`description` 用 2–3 句自然连贯的英文画面描写（约 55–95 词）补足动作、空间方位、光影与景深，忠实展开用户要求的画面与自然伴随环境，不硬套机械分段模板，不额外编造多余道具或强行改变未指定的衣服颜色，不堆质量词、不用 `(tag:1.3)` 重度加权，不在 `prompt` 里手写 `Description:` 或用句号接句子。
- **防道具克隆与明确道具状态**：单个手持物在 `prompt` 和 `description` 中各自自然提一次即可，避免在多个分句反复重复或在背景堆砌同类复数物件；道具处于收起或搁置状态时写明状态词（如 `closed umbrella`），勿裸写泛词诱发悬浮或双份道具；双手动作保持物理合理，不写互相冲突的持握动作。
- **正向状态与避乱码招牌**：正向槽严禁使用 `instead of`、`not looking at`、`without`、`no ...` 等否定对比措辞（`no humans` 除外），一律改写为正向可见状态（如 `looking away`）；街景、店面、霓虹都市等场景不要写 `signage`、`neon signs`、`menu board`、`chalkboard`、`shop signs` 等极易出乱码的文字牌词，改写具体的建筑门面与真实光影（如 `glass storefront`、`warm interior light`、`neon lights`、`wet reflections`、`light particles`），避免滥用贴出平面圆斑的 `colorful bokeh` 或生硬的 `(medium)` 媒介标签。
- **多人零代词与主客清晰**：多人场景绝不写 `solo`，按用户描述写清每人各自的发色、发型与服装配饰差异（忠于用户已指定的身份服装，不擅自混搭突兀款式）；`description` 逐人写清左右方位，**严禁** `she` / `he` / `they` / `her` / `his` / `their` / `them`，统一用固定外貌称呼或 `the two`；不对等互动（甲替乙做某事）须把主动动作和指定表情写在同一句并明确绑定在施动者身上。
