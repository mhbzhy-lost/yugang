---
name: draw
description: 本地 Stable Diffusion 画图/改图，快且免费；出图后自动发出。
---

用本地显卡画一张图（出图后自动发出）：快、免费，但机器关机或排队超时会失败。
用户消息里出现 **qwen-image** 关键词（或明确要「Qwen 画的」）时改用 qwen_draw——那是另一条
自然语言管线；本地底模（Anima 族与 `Krea 2 Anime-tuned`）一律吃英文 danbooru tag，别写成自然语言长句。

画图工作流由你选择的 **底模（`model`）与模式（默认新画质管线 / `fast` 快速 / `ref` 改图 / 空 prompt 自定义）共同自动匹配**，无需关心底层 ComfyUI 节点。不传 `model` 时沿用主人在 `fish.config.json` 中 `drawBackend` 配置的默认底模。内置可选底模：
- Anima 族（`DeltaMix 3.8B V8` 默认、`Anima DeltaMix 2.9B V8`、`MiaoMiao_Anima_LH3D2.9B_1.0`、`NovaAnimeAMV70`、`HoocH_Hentai_v20`、`oneObsessionAnima_v40`）：吃英文 danbooru tag，共享角色与画风 LoRA；其中 `MiaoMiao_Anima_LH3D2.9B_1.0` 偏 3D/2.5D 渲染质感。
- Krea2 族（`Krea 2 Anime-tuned`，Krea 2 Anime-tuned）：吃英文 danbooru tag/短语（逗号分隔，支持 `-tag` 行内排除，后端内置 Capgen 自动装配为模型训练风格长句）；默认 2 步 Raw + 6 步 Turbo 混合出图，`fast` 走 8 步纯 Turbo；支持单人/快速/改图/高清，不支持 `style`（传 `character` 时仅注入外观描述、不挂 LoRA）。

**重要（双人/多人诉求）**：双人专用管线（`characters` / `framing` / `spacing`）当前已在入口暂时屏蔽，**切勿传 `characters`**。任何单人、双人、多人或场景诉求都一律直接走默认已验证的新画质管线——双人/多人时在 `prompt` 里明确写出人数与各自外貌、站位和互动即可（如 `2girls, ...`、`1girl, 1boy, ...`）。

不同底模支持的模式与能力不同；若所选底模不支持某项模式或参数（如快速模式、改图、高清、双人同框、某模式下的 style 或双人构图参数），工具会在提交前直接返回明确拒绝原因，不会静默降级——按提示换底模、去掉对应参数或调整写法后重试即可。

画法两种：
- 从零画：不填 ref，按 prompt 画；ratio 选横图/方图/竖图，默认 3:4。
- 改图：填 ref，整张图按 prompt 重画。ref 认媒体目录内的 inbound/… 或 gen/…；
  改图沿用参考图比例，ratio 不生效。

非人物题材（风景/动物/物品）建议传 `fast: true` 或在 `prompt` 写 `no humans`；人物、双人或多人互动需求一律走默认新画质管线（不传 `characters`）。

看不到图的内容就别猜原图长什么样。失败时把错误告诉用户、可以改描述重试，
不要换别的工具、也不要假装画好了。用户点名云端/在线画图时不在此处。

## 先定角色，再写画面

要画作品里的角色时，先查 tags（不传关键词会拿到平铺总表），把返回的 key 填进
character；双人填 characters[].character。本工具不列角色清单，也不要自己拼 key。

- 词表里有这个角色：把 key 填进 character，由当前后端自动挂载匹配的 LoRA（若当前底模没有对应 LoRA，则自动降级为注入该角色的基础外观 tag）并注入外观描述。prompt 只写动作、表情、构图、场景和服装，不要再写发色、瞳色、耳朵、头饰这些官方特征，也不要重复写角色 tag。
- 词表里没有的角色：可以把角色 tag 写进 prompt（先查 tags 拿准确写法和热度），外貌细节
  写清楚，并告诉用户没有这个角色的专属 LoRA，画的是接近的样子。
- 没点名具体角色：画面里的人就是普通人，外貌在 prompt 里写清楚。

官方服装不会自动注入。想要某套衣服，查该角色的条目，把服装段抄进 prompt；想随便穿就不抄。

## 画面与风格

prompt 写画面本身：全部本地底模都用英文 danbooru tag/短语、逗号分隔（普通 tag 如 cat_ears 查 tags 词表拿准写法和热度；`Krea 2 Anime-tuned` 由后端 Capgen 自动装配，支持 `-tag` 排除，无需手写自然语言长句，也不要堆质量词）。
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

用户明确要「快一点 / 赶时间 / 随便画画」时传 `fast: true`（速度更快、细节略少）；平时不传。`fast` 不能与 `hd`、双人 `characters` 同时传。

## 双人 / 多人（当前走默认新管线）

双人专用参数 `characters`、`framing`、`spacing` 当前已暂时屏蔽，传入会被入口拒绝。画双人或多人时直接走默认管线：在 `prompt` 开头写明人数（如 `2girls`、`1girl, 1boy`），分别写清两人的发色、瞳色、服装、左右站位与互动关系（用 `and` 显式绑定特征防串味）；若需指定一名角色 LoRA，仍可传顶层 `character`。

出图后宿主自动经 outbox 发出，不用再调 say_media 重发；只有回执说自动发送失败时，才用 say_media 把 gen/ 图补发。
一轮最多画一次；确认提交失败或预检被拒不消耗次数，提交状态不明时本轮不能重试。
