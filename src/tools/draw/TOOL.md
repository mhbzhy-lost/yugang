---
name: draw
description: 本地 Stable Diffusion 画图/改图，快且免费；出图后自动发出。
---

用本地显卡画一张图（出图后自动发出）：快、免费，但机器关机或排队超时会失败。
用户消息里出现 **qwen-image** 关键词（或明确要「Qwen 画的」）时改用 qwen_draw——那是另一条
自然语言管线；`Krea 2 Anime-tuned` 一律用英文 danbooru tag/短语（禁止自然语言长句）；**Anima 族单人以英文 danbooru tag 为主，涉及偏左/偏右、大景留白等空间构图时可在 tag 后补 1 句简短英文自然语言描述构图与留白**；画双人/多人时推荐用「danbooru 人数 tag + 英文自然语言分句」混合写法（见下方「双人 / 多人」章节）。

画图工作流由你选择的 **底模（`model`）与模式（默认单人 / `fast` 快速 / `characters` 双人 / `ref` 改图 / 空 prompt 自定义）共同自动匹配**，无需关心底层 ComfyUI 节点。不传 `model` 时沿用主人在 `fish.config.json` 中 `drawBackend` 配置的默认底模。内置可选底模：
- Anima 族（`DeltaMix 3.8B V8` 默认、`Anima DeltaMix 2.9B V8`、`MiaoMiao_Anima_LH3D2.9B_1.0`、`NovaAnimeAMV70`、`HoocH_Hentai_v20`、`oneObsessionAnima_v40`）：单人用英文 danbooru tag，双人推荐用 `characters` + `layout`（支持 2-LoRA / 1-LoRA / 同 LoRA / 0-LoRA），3+ 人或挂 `style` 画双人用「人数 tag + 左右独立英文整句」，共享角色与画风 LoRA；其中 `MiaoMiao_Anima_LH3D2.9B_1.0` 偏 3D/2.5D 渲染质感，`oneObsessionAnima_v40` 不支持 `characters` 双人。
- Krea2 族（`Krea 2 Anime-tuned`，Krea 2 Anime-tuned）：吃英文 danbooru tag/短语（逗号分隔，支持 `-tag` 行内排除，后端内置 Capgen 自动装配为模型训练风格长句）；默认 2 步 Raw + 6 步 Turbo 混合出图，`fast` 走 8 步纯 Turbo；支持单人/快速/改图/高清，不支持 `characters` 双人与 `style`（传 `character` 时仅注入外观描述、不挂 LoRA）。

**重要（双人 vs 3+ 人/风格双人）**：
- **Anima 族双人同框（默认首选）**：直接传 `characters`（恰好 2 项）与可选 `layout`（`left_right` / `top_bottom` / `foreground_background`）、`framing`、`spacing`、`placement`。全双人统一走 RS 交叠框 + delay6 注意力隔离，同/0-LoRA 共享权重。
- **3+ 人或带全局 `style` 画双人**：因 `characters` 限 2 项且与 `style` 互斥，改走默认单管线并在 `prompt` 写 4 段式结构（详见下方「双人 / 多人」章节）。

不同底模支持的模式与能力不同；若所选底模不支持某项模式或参数（如快速模式、改图、高清、双人同框、某模式下的 style 或双人构图参数），工具会在提交前直接返回明确拒绝原因，不会静默降级——按提示换底模、去掉对应参数或调整写法后重试即可。

画法两种：
- 从零画：不填 ref，按 prompt 画；ratio 选横图/方图/竖图，默认 3:4。
- 改图：填 ref，整张图按 prompt 重画。ref 认媒体目录内的 inbound/… 或 gen/…；
  改图沿用参考图比例，ratio 不生效。

非人物题材（风景/动物/物品）建议传 `fast: true` 或在 `prompt` 写 `no humans`；双人同框（Anima 3.8B / 2.9B）用 `characters` + `layout`，3+ 人或挂 `style` 画双人走默认单管线；双人赶时间可加 `fast: true`（双人快速 RS 管线）。

看不到图的内容就别猜原图长什么样。失败时把错误告诉用户、可以改描述重试，
不要换别的工具、也不要假装画好了。用户点名云端/在线画图时不在此处。

## 先定角色，再写画面

要画作品里的角色时，先查 tags（不传关键词会拿到平铺总表），把返回的 key 填进
character（双人/多人见下方「双人 / 多人」章节）。本工具不列角色清单，也不要自己拼 key。

- 词表里有这个角色：把 key 填进 character，由当前后端自动挂载匹配的 LoRA（若当前底模没有对应 LoRA，则自动降级为注入该角色的基础外观 tag）并注入外观描述。prompt 只写动作、表情、构图、场景和服装，不要再写发色、瞳色、耳朵、头饰这些官方特征，也不要重复写角色 tag。
- 词表里没有的角色：可以把角色 tag 写进 prompt（先查 tags 拿准确写法和热度），外貌细节
  写清楚，并告诉用户没有这个角色的专属 LoRA，画的是接近的样子。
- 没点名具体角色：画面里的人就是普通人，外貌在 prompt 里写清楚。

官方服装不会自动注入。想要某套衣服，查该角色的条目，把服装段抄进 prompt；想随便穿就不抄。

## 画面与风格

prompt 写画面本身：`Krea 2 Anime-tuned` 一律用英文 danbooru tag/短语、逗号分隔（后端 Capgen 自动装配，支持 `-tag` 排除，不要写自然语言长句，也不要堆质量词）；Anima 族单人以英文 danbooru tag/短语为主（普通 tag 如 cat_ears 查 tags 词表拿准写法和热度），**若用户明确要求单人偏左/偏右或大面积环境留白，可在 tag 末尾补 1 句简短英文自然语言点明人物落位与留白方向**（如 `On the right side of the frame, she stands alone by the railing; a vast empty sunlit street stretches across the left side.`），但不宜写多段长文以免注意力发散；Anima 族双人/多人改用下方「人数 tag + 左右独立英文整句」结构以防串色。
**进本工具的全部文本（prompt 与 characters[].description）一律使用英文，不要写中文**：本地文本编码器对中文条件化极弱，两句相近中文会互相吞并，写中文等于没写。
质量地板与负向词表都由工具后端内置、自动拼进采样，**prompt 只写画面内容，不要重复质量词，也不要在 prompt 写负向**。

用户明确说「自定义画图」时 prompt 传空字符串（内容交给角色词表/内置前缀）。
`style=<风格 key>` 挂全局画风 LoRA（不注入 tag，风格与角色 LoRA 权重由词表预设，模型不可调）；部分模式或底模不支持挂画风或没有该画风的对应 LoRA，遇拒时按回执提示去掉 `style` 或改用英文画风词描述。

不要在正向里写「不要什么」。
用户明确要其它特定画风时自己在 prompt 写风格词，或查风格 LoRA 词表有没有对应条目；
参考实测反例：soft gradient、soft volumetric lighting、light rays、
light particles 会把整图压成 pastel 洗白；detailed skin shading、subtle shadow 单独用出喷枪渐变皮肤
（欧美油腻感）。

用户明确要「高清大图 / 超级清楚 / 分辨率大点 / 当壁纸」时传 `hd: true`（更高分辨率输出，
明显更慢）；平时不传。

用户明确要「快一点 / 赶时间 / 随便画画」时传 `fast: true`（速度更快、细节略少）；平时不传。`fast` 不能与 `hd` 同时传；双人 `characters` 也可叠加 `fast: true`，走双人快速 RS 管线（跳过二段精修、速度大幅提升）。

## 双人 / 多人（`characters` + `layout` 与 4 段式写法）

### 方式 A：双人同框 `characters` + `layout`（Anima 3.8B / 2.9B 首选）
传 `characters`（恰好 2 项，`characters[0]` 对应左 / 左下前 / 左前景，`characters[1]` 对应右 / 右上后 / 右后景）与 `layout`：
- `layout: "left_right"`（默认）：左右并排 / 对坐（`On the left, ... / On the right, ...`）。
- `layout: "top_bottom"`：上下 / 背人（`characters[0]` 在左下前 `In the lower-left foreground, ...`，`characters[1]` 在右上后 `In the upper-right, ...`）。
- `layout: "foreground_background"`：前后景 / 背后抱 / 侧卧遮挡（`characters[0]` 在左前景 `In the left foreground, ...`，`characters[1]` 在右后景 `In the right background, ...`）。

`characters` 调用规则：
1. **顶层 `prompt` 与 `description` 分工**：公共互动（如 `holding hands, walking together`）与大环境主写顶层 `prompt`（非 `2girls` 时显式写如 `1girl, 1boy` 或 `2boys`）；每人 `description` 只聚焦本人外貌（无 LoRA 时）/ 服饰 / 神态 / 简短姿态，不要抄写背景或构图词，也不要在两人里堆砌长段重复互动动作（防止宽屏生出第三人）。
2. **角色 LoRA 填写**：有 LoRA 的角色填 `characters[i].character=<key>`（无需在 description 重复官方发色/瞳色），普通人或跨族降级角色省略 `character` 并把外貌写进 `description`。
3. **统一 RS 注意力隔离**：全双人统一走 RS 交叠框 + delay6 注意力隔离（同/0-LoRA 共享权重）。`characters` 与顶层 `character`、`style`、`ref` 互斥；可与 `fast` 叠加走双人快速 RS 管线（跳过二段精修、速度大幅提升），但仍不能与 `hd` 同时传。

**四向构图速查（`framing` × `spacing` × `placement`）**：
- **景别三级递进（`framing`）**：`normal`（默认中近景）→ `wide`（初次要求远景/全景/大景时的默认档，全身+大景且脸部清晰）→ `very_wide`（追问「再远一点 / 人更小 / 风景更大 / 超远景」时微调升级，风景占绝对主体，勿额外手写 `very wide shot` / `close-up`）。注意 `very_wide` 易默认出背影，要正面露脸/朝镜头走来须把 `looking at viewer, front view`（或 `three-quarter view` / `walking towards viewer`）写进**顶层 `prompt`**（只写在单人 `description` 拧不过超远景背影先验）；明确要背影才写 `from behind`。
- **居中贴近/互动（默认）**：`framing="normal"` + `spacing="together"` + `placement="center"`（均可省略）。
- **居中远景 / 超远景**：`framing="wide"`（初次远景）或 `framing="very_wide"`（更远，人物压到画面下方约 1/3 高、头顶自动压顶空景）+ `spacing="together"` + `placement="center"`。
- **水平落位 5 档阶梯（`placement`）**：`left`（靠左 / 左侧）↔ `center_left`（居中偏左 / 稍微偏左）↔ `center`（居中，默认）↔ `center_right`（居中偏右 / 稍微偏右）↔ `right`（靠右 / 右侧）。用户说「再靠左一点 / 再靠右一点」时沿阶梯移动一格（如 `placement="center"` → `placement="center_left"`、`placement="center_left"` → `placement="left"`、`placement="center_right"` → `placement="right"`），不要直接跳到两端；不可只写在 prompt 里不传 `placement`（区域框仍会强行居中）。
- **整体偏左 / 偏右（另一侧大景留白）**：必传 `placement="left"` 或 `placement="right"`（大景配合 `framing="wide"`，要再远切 `framing="very_wide"`）；非居中落位时另一侧会自动铺空景留白框，顶层 `prompt` 写清另一侧大片环境并注明空旷/少人（如 `wide quiet street`），不要写 `centered`、`symmetrical` 或 `crowd` / `pedestrians`（防留白区长路人）。
- **分列画面两边（中间留景）**：`spacing="apart"`（`placement="center"` 保持默认），大景配合 `framing="wide"` 或 `framing="very_wide"`。
- **正例（16:9 偏右牵手逛街）**：`ratio="16:9"`, `framing="wide"`, `spacing="together"`, `placement="right"`, `prompt: "2girls, holding hands, walking together, wide quiet street taking up the left side of the frame, girls on the right side, warm sunlight"`, `characters: [{ character: "...", description: "white cardigan, gentle smile" }, { character: "...", description: "dark jacket, looking at partner" }]`。

### 方式 B：3+ 人、挂 `style` 画双人，或不支持 `characters` 的底模（4 段式 `prompt`）
当画 3+ 人、需要挂全局 `style` 画双人、或所选底模不支持 `characters` 时，不传 `characters`，**不要把两个人的外貌词混成一锅逗号 tag 汤**，严格按以下 4 段式英文结构写 `prompt`：

1. **人数 tag 开头**：必须以 danbooru 人数 tag 开头（如 `2girls,`、`1girl, 1boy,`、`2boys,`），确保后端不补 `1girl, solo`。
2. **场景一句话**：用一句简短英文交代场景与光线（如 `standing together in a sunlit cafe.`）。
3. **每人独立整句 + 左右空间定位**：分别用 `On the left, ...` 和 `On the right, ...` 起句，每人独占一条完整英文句，各自绑定明确且互相区分的主导发色、瞳色与服装（如 `On the left, the girl on the left has long lavender hair and wears a dark gothic dress. On the right, the boy on the right has short black hair and wears a white shirt and dark jacket.`）。
4. **互动一句话**：最后用一句英文写两人的动作、视线与表情（如 `They are holding hands and smiling warmly at each other.`）。

**空间锚定按遮挡关系选**：左右并排或对坐用 `On the left / On the right`；遇到背人、背后抱、床上侧卧这类大面积前后 / 上下遮挡时，`On the left / On the right` 会把两人拉成并排，改用对应的相对空间锚定（`Carrying her in front / Riding on her back`、`Standing in front / Hugging her from behind`、`In the foreground / Behind her`），并在人数 tag 后紧跟动作与视角词：
- 背人 `piggyback`：`Carrying her in front, ... / Riding on her back, ...`
- 微侧背后抱 `hug_from_behind, three-quarter view`：`Standing in front, ... / Hugging her from behind, partially visible behind her shoulder, wrapping arms around her waist, ...`
- 床上侧卧 `lying, on_side, from_side, cuddling`：`In the foreground closer to the viewer, ... / Lying closely behind her, ...`

被遮住的人也要写全主导发色、瞳色与服装。画复杂双人互动 / 遮挡前，先调 `tags(keyword="双人")`（或 `tags(keywords=[...])` 一次查多个动作 / 视角词）核准标准 Danbooru 动作与视角词，再按上面的句式写 prompt。

**1-LoRA 与单 LoRA 多角色写法要点（方式 B 顶层 `character=<key>` 仅适用于 3+ 人或不支持 `characters` 的底模；Anima 3.8B / 2.9B 双人首选方式 A 的 `characters[i].character=<key> + layout`）**：
- **① 角色 LoRA + 普通/无 LoRA 角色**：Anima 3.8B / 2.9B 双人首选方式 A（仅给该人填 `characters[i].character=<key>`）；若走方式 B 单管线（3+ 人或不支持 `characters` 的底模），传顶层 `character=<该角色 key>`（后端会自动把触发词与基础外观前置到人数 tag 之后），在对应侧句首显式点名该角色名与位置（如 `On the left, castorice_(honkai:_star_rail), the girl on the left wears ...`），另一侧独立整句写清**与 LoRA 角色反差明确**的发色、瞳色与服装。
- **② 单 LoRA 多角色（同 `.safetensors` 靠触发词区分）**：先查 `tags` 确认两名角色是否共用同一 `.safetensors`（如 `ai-girls` 里的 `deepseek` 与 `kimi`，或同角色双形态）。Anima 3.8B / 2.9B 双人首选方式 A，可都填各自 `characters[i].character=<key>`（后端自动走共享权重 RS 注意力区域隔离）；若走方式 B 单管线，任选一人填进顶层 `character` 加载该共享 LoRA，**把另一人的触发词与外观从 `tags` 抄进另一侧独立整句**，两侧句首各自点名对应触发词与位置，不要混写在同一句里。
- **③ 风格化 LoRA + 双人（不带角色信息）**：传顶层 `style=<风格 key>`（不传 `character`），`prompt` 仍按上方 4 段式左右独立整句，分别写清两人的角色名（若为底模原生认识的角色）及各自完整外貌与服装。
- 构图原则：优先左右横向分离或前中后景分离站位，避免把两人的衣饰或动作词混写在同一句里；紧贴或重度遮挡会显著抬高串色风险。

出图后宿主自动经 outbox 发出，不用再调 say_media 重发；只有回执说自动发送失败时，才用 say_media 把 gen/ 图补发。
一轮最多画一次；确认提交失败或预检被拒不消耗次数，提交状态不明时本轮不能重试。
