---
name: tags
description: 查 danbooru tag 的写法与热度，以及角色/画风 LoRA 词表；支持批量查词、分类过滤、中文动作/视角词自动映射与双人/遮挡构图速查；画图前先查这里。
---

## 查 LoRA（角色 / 画风）

不传 keyword（或传 lora）返回一张**平铺总表**：`key · 名字 · 建议权重`。角色、画风、
以后新增的 LoRA 都在同一张表里 —— 要挑 LoRA 就直接查空，不要猜「风格」「角色」这类分类词。

想画某个角色或某种画风，再用它的 key 或中文名查一次，回执会给出：
LoRA 文件名、建议权重、适配底模、来源、触发词、基础外观、官方服装 tag 分段，
以及几条 danbooru 同名词条作参考。

draw 的用法：

- 单人角色：`character=<key>`，自动挂角色 LoRA 并注入该角色的触发词与基础外观；
- 双人角色：Anima 3.8B / 2.9B 首选 `characters`（两项分别写 `description` 与可选 `character`）+ `layout`（`left_right` / `top_bottom` / `foreground_background`）、`framing`（`normal` / `wide` / `very_wide`，初次远景用 `wide`，再远切 `very_wide`）、`spacing`（`together` / `apart`）、`placement`（`center` / `left` / `center_left` / `center_right` / `right` 5 档阶梯，再靠左/右一点移一格），全双人统一走 RS 交叠框 + delay6 注意力隔离（同 LoRA/0-LoRA 共享权重注意力隔离）；
- 画风：`style=<key>`，只挂风格 LoRA，不改 prompt；draw 默认新画质管线、fast 与 ref 均生效（不支持与 `characters` 同传）；
- 服装：回执里的服装段不会自动注入，想穿哪套就抄进 prompt 或 `characters[].description`。

查不到时回执会给「相近的条目」，照着换关键词再查，不要凭记忆编 key。

## 查 danbooru tag

查 tag 的准确写法和热度。英文 tag 直接查。常见的中文动作 / 视角 / 遮挡词会自动映射成标准
danbooru tag 并排在最前（如 背人→piggyback、背后抱→hug_from_behind、公主抱→princess_carry、
膝枕→lap_pillow、牵手→holding_hands、依偎→cuddling、侧视图→from_side、俯视→from_above、
仰视→from_below、背影→from_behind、特写→portrait、全身→full_body、远景→wide_shot）；
其它中文概念先自己翻成英文再来查（比如「猫耳」→ cat_ears）。
按 `_` 切开后完整词段命中的 tag 排在子串命中之前（查 side 时 from_side / on_side 排在 outside 之前）。
返回最热的十条，热度越高在 prompt 里越有效。查不到就换近义词。

## 批量查词与分类过滤

- `keywords=[...]`：一次查多个角色、动作、视角或服装词（≤10 项），省去多次调用；按 `【词】` 分段返回，
  每段规则与单个 keyword 相同（LoRA 条目 / 构图速查原样给出，danbooru 每段最多 5 条）。
  与 `keyword` 同传时合并去重，`keyword` 排最前。
- `category`：只看 danbooru 词表的指定分类——`general`（动作 / 服装 / 视角）、`character`（角色）、
  `artist`（画师）、`copyright`（作品）、`meta`（风格 / 元信息）；不影响 LoRA 条目与构图速查。

## 双人 / 遮挡构图速查

`tags(keyword="双人")` 或 `tags(keyword="遮挡")`（也认 多人、互动、视角、构图、姿势、pose、camera 等）
返回 Anima 双人 / 遮挡构图速查手册：4 段式结构公式、左右并排 / 背人 / 背后抱 / 床上侧卧四类拓扑的
标准 danbooru 词与空间锚定句式、其它常用双人互动词、常用视角词，以及 1-LoRA 三类用法。
画复杂双人互动或遮挡前先查一次，再按手册里的标准写法写 draw 的 prompt。
