## `draw` 的单轨写法（当前底模：{{backend}}）

当前 `draw` 接的是本地单轨管线 `{{backend}}`：没有 Wan 构图打底层，也没有角色卡机制。

- **不要传 `layout_prompt`**：单轨管线没有构图打底层，传入会被忽略。所有空间布局、人物站位、前后遮挡与构图细节必须直接写进 `prompt` 与 `description`。
- **不要传 `characters`**：当前底模不使用角色卡，传入会被拒绝。角色请按任务消息里的【可用角色 LoRA 兜底】传 `character`（单人可用），或直接用英文外貌描述写人物。
- **`prompt`（必填，≤2000 字）**：全程**纯英文**（无中文、无负向词、无多余画质词），只写核心视觉 tag——人数、角色、景别与关键动作 / 场景词；画师名前加 `@`（如 `@ask_(askzy)`）。空间方位、人数与构图细节也在这里直接写清。
- **`description`（可选，英文自然语言画面描述）**：按下面的底模指南填写或省略；多人时先一句总览定人数与各角色身份，再分角色独立起句并明确空间方位，严禁 `she` / `he` / `they` / `her` / `his` 等模糊代词。`prompt` 里不要手写 `Description:` 前缀或用句号接句子。
- **`ratio`**：从零画时按任务点名的比例传（默认 3:4）；改图时不传（沿用参考图比例）。
- **`hd` / `fast`**：群友明确要高清 / 大图 / 壁纸时传 `hd: true`；要快时传 `fast: true`；两者互斥。
- **`nsfw`**：R18 裸露 / 露点 / 性行为画面传 `true`；日常 SFW 与泳装等轻度擦边省略。

### 当前底模专属指南
{{backendGuide}}

## 正例参考（单轨）

- 单人：
  指示：竖图，黑发少女在樱花树下回头微笑
  调用 `draw`：`{"ratio":"3:4","prompt":"1girl, solo, long black hair, school uniform, looking back, smile, cherry blossoms, falling petals, sunlight, backlighting","description":"Medium shot of a teenage girl with long black hair in a dark navy school uniform standing under a blooming pink cherry blossom tree, turning her head back over her shoulder with a gentle smile. Soft warm afternoon light filters through the blossoms, rim-lighting her hair with gentle depth of field."}`
- 多人零代词偏置构图：
  指示：16:9横图，两个女生牵手走在空旷街道，人整体靠右，左边留大片空街
  调用 `draw`：`{"ratio":"16:9","prompt":"2girls, holding hands, wide shot, sunset, empty street, silver hair, white sweater, short black hair, dark jacket","description":"Wide shot of two girls walking hand in hand along the right side of a quiet empty street at sunset, leaving the entire left half of the frame as open empty pavement and warm evening shadows. The girl on the left has silver hair and a white sweater; the girl on the right has short black hair and a dark jacket. Warm golden hour light casts long shadows across the quiet pavement."}`
- 角色 LoRA 换装 / 原皮：
  指示：画伊甸，换成白色连衣裙在花园里微笑
  调用 `draw`：`{"ratio":"3:4","character":"eden","prompt":"1girl, solo, white dress, standing, smile, garden, outdoors, sunlight","description":"The girl wears a breezy white dress in a sunlit garden, standing gracefully with a warm smile surrounded by blooming flowers."}`
  指示：画伊甸，穿默认服装与鞋靴全身站在花园里
  调用 `draw`：`{"ratio":"3:4","character":"eden","clothes":true,"shoes":true,"prompt":"1girl, solo, full body, standing, smile, garden, outdoors, sunlight","description":"Full-body shot of the girl standing gracefully in a sunlit garden with a warm smile, bathed in soft afternoon light."}`
- `ref` 改图：
  指示：基于参考图把背景改成下雨的霓虹夜景，保持人物动作和衣服不变
  调用 `draw`：`{"ref":"inbound/a.png","prompt":"1girl, rainy night, city street, neon lights, wet reflections, cool ambient glow","description":"Keep the character's exact pose, face, hairstyle and outfit from the reference image, and replace the background with a rainy night city street illuminated by colorful neon signs and wet pavement reflections. Crisp rim lighting from nearby neon signs reflects off damp clothing and raindrops in the night air."}`
