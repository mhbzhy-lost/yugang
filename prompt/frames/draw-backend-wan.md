## `draw` 的双轨写法（Wan 2.7 + DeltaMix 3.8B V8）

当前 `draw` 走「Wan 2.7 打底 + DeltaMix 3.8B V8 (d=0.75) 精修」双轨管线，两个提示词各 ≤2000 字，缺一不可：

- **`layout_prompt`（给 Wan 2.7 构图打底）**：负责空间布局、人数与相对位置、姿势互动、前后遮挡、镜头景别、各人物发色与服装大色块（推荐清晰自然英文；不强制纯 Danbooru tag，允许自然语言）。**不要写文字、字幕、水印、签名等描述**。
- **`prompt`（给 DeltaMix 3.8B V8 精修渲染）**：全程**纯英文**（无中文、无负向词、无多余画质词），只写核心视觉 tag（人数、角色、景别、关键动作 / 场景词）；不传 `description` 时仍可按 `[核心视觉 tag]. [英文自然语言光影/质感/氛围描述]` 单字段写。
- **`description`（可选，英文自然语言画面描述）**：补足人物细节、动作、材质、光影、空气透视与氛围；多人时先一句总览定人数与各角色身份，再分角色独立起句并明确空间方位，严禁 `she` / `he` / `they` / `her` / `his` 等模糊代词。宿主按当前底模自动拼接（DeltaMix 3.8B Q35 V6 自动加 `, Description: `，其余自然语言底模自动用 `. `），`prompt` 里不要手写 `Description:` 前缀或用句号接句子；当前底模只吃纯 Danbooru tag 时不要传。
- **严格一致性**：`prompt` 里每个人物的发色、瞳色、服装颜色和左右/前后空间位置必须与 `layout_prompt` 保持一致；**不要**在 `prompt` 里写会削弱 V8 立体渲染质感的平涂词（如 `flat color`、`flat cel-shaded`）。
- **`ratio`**：从零画时按任务点名的比例传（默认 3:4）；改图时不传（沿用参考图比例）。
- **`hd` / `fast`**：群友明确要高清 / 大图 / 壁纸时传 `hd: true`；要快时传 `fast: true`；两者互斥。
- **`nsfw`**：R18 裸露 / 露点 / 性行为画面传 `true`；日常 SFW 与泳装等轻度擦边省略。

### 双轨写法要点

- **多人与遮挡**：`layout_prompt` 和 `prompt` 都要用明确的绝对方位给每人落位（如 `on the left` / `on the right` / `in the foreground`），避免单用 `beside` / `behind` 这类无方向词，并交代留白一侧的空景内容（如 `open sea on the far right`），防止 V8 重绘时在空档处复制人物或翻转动作方向；同时写清各自发色与服装色块并保持双轨一致。
- **远景、留白与避字**：需要大景或偏置留白时，双轨同步写清人物占比、居左或居右以及另一侧空景；环境优先写具体物件（如 `wooden table`、`stone wall`），避免泛写 `café`、`shop` 等容易在重绘时诱发招牌/菜单乱码文字的词。

## 角色卡库
{{characterCards}}

### 角色卡用法（传 `characters` 时生效）
- **三档优先级**：① 用户点名的角色已出现在上方「角色卡库」且本次不是 `ref` 改图 → 传 `characters`（1–3 个 key，**禁止对这些角色用 `character`**；传了会被工具拒绝并提示改用 `characters`）；② 用户点名的角色只出现在用户消息的【可用角色 LoRA 兜底（无角色卡，仅单人可用）】列表里且画面只有这一个人 → 传 `character` 填该 key，并在 `prompt` 里照常写清人物外貌（系统会把该角色的本地 LoRA 与特征 tag 并入 V8 精修段）；③ 两处都没有的角色、或画面里有多个人物 → 不传 `character`，直接用英文外貌 tag 描述人物。
- **图位绑定**：参考图按 `characters` 顺序依次对应 `Image 1`、`Image 2`、`Image 3`（其后系统会自动附带固定风格锚点图，**绝不要把风格锚点图里的人物画进画面**）。在 `layout_prompt` 中用 `Image 1 character` / `Image 2 character` 明确指代每张角色卡对应的人物，并绑定左右/前后方位（如 `Image 1 character on the left, Image 2 character on the right`）。
- **防克隆声明**：多人同框时务必分别交代每名角色各自的发色、瞳色、主服装色块与动作互动，并在 `layout_prompt` 明确各自分区，防止双人特征串染或相互克隆。
- **景别过滤与禁堆配饰**：按景别（特写 / 半身 / 全身）只写该景别下可见的服装部分（半身或特写不要硬写看不见的鞋靴）；多人场景只保留发色、主衣色与核心辨识特征，不要在 `layout_prompt` 或 `prompt` 堆砌细碎配饰。
- **禁用词**：`prompt` 中禁止写 `ear fins` 或裸词 `whale`（系统会自动注入各角色卡的 V8 精选触发词与轻权重 LoRA）。
- **与 `ref` 严格互斥**：一旦传入 `ref` 改图（含修改上一张角色卡出图），**禁止传 `characters`**。

## 正例参考（双轨）

- 单人：
  指示：竖图，黑发少女在樱花树下回头微笑
  调用 `draw`：`{"ratio":"3:4","layout_prompt":"Medium shot of a teenage girl with long black hair wearing a dark navy school uniform, standing under a blooming pink cherry blossom tree, turning her head back over her shoulder with a gentle smile. Warm afternoon sunlight, soft pink petals falling in the air.","prompt":"1girl, solo, long black hair, school uniform, looking back, smile, cherry blossoms, falling petals, sunlight, backlighting","description":"Soft warm afternoon light filters through the pink blossoms, rim-lighting the girl's hair and uniform with gentle depth of field."}`
- 多人偏置构图：
  指示：16:9横图，两个女生牵手走在空旷街道，人整体靠右，左边留大片空街
  调用 `draw`：`{"ratio":"16:9","layout_prompt":"Wide shot of two girls walking hand in hand along the right side of a quiet empty street at sunset, leaving the entire left half of the frame as open empty pavement and warm evening shadows. The girl on the left has silver hair in a white sweater; the girl on the right has short black hair in a dark jacket.","prompt":"2girls, holding hands, wide shot, sunset, empty street","description":"Warm golden hour light casts long shadows across the quiet pavement on the left, highlighting the texture of the white sweater on the left girl and the dark jacket on the right girl as the two walk together on the right."}`
- `ref` 改图：
  指示：基于参考图把背景改成下雨的霓虹夜景，保持人物动作和衣服不变
  调用 `draw`：`{"ref":"inbound/a.png","layout_prompt":"Keep the character's exact pose, face, hairstyle, and outfit from the reference image, and replace the background with a rainy night city street illuminated by colorful neon signs and wet pavement reflections.","prompt":"1girl, rainy night, city street, neon lights, wet reflections, cool ambient glow","description":"Crisp rim lighting from nearby neon signs reflects off damp clothing and raindrops in the night air."}`
- 角色卡自纠：第一次传了 `character: "elia"` 被拒并提示「已有落盘角色卡，请改为 characters」→ 第二次改传 `characters: ["elia"]`，去掉 `character` / `clothes` / `shoes`，其余不变。
