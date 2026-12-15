# Wan 2.7 + DeltaMix 3.8B V8 二期：角色卡库、多图风格锚定与单段轻 LoRA 抛光规格书

- 日期：2026-12-15
- 前置基线：一期已上线（`docs/plans/2026-12-10-wan-v8-comfyui-hybrid-spec.md`，`yugang` `e371d2c` + `yugang-comfyui-nodes` `879ebdb`）
- 状态：**已定稿（经 2026-12-14/15 多轮实测收敛）**

---

## 1. 背景与实测收敛结论

一期已将主鱼 `draw` 工具收口至 `anima3.8b-wan`（Wan 2.7 打底 + DeltaMix 3.8B V8 `d=0.75` 双段重绘），但一期不包含角色卡与角色 LoRA。2026-12-14 至 12-15 的系列实测确定了二期终极配方：

1. **角色资产来源**：
   - AI 娘系列直接采用开源设定图库 `lmy414/ai-chan-sheets`（CC BY-NC-SA 4.0，源自 B 站 `@ZipZipPipe` 原画），离线裁去卡片边框与中文标题字样，拼成纯白无字 16:9 三视图；
   - 其余已有 Anima LoRA 的角色（如崩坏 3 / 崩铁等）无需硬造三视图——离线用 V8 LoRA 出 1 张干净白底全身正视图即可被 Wan 2.7 准确泛化到任意姿态与机位；
   - 严禁将多 MB 角色卡与风格锚点二进制图片塞进 git 仓库；静态图资产统一存放于 `DATA_HOME` 派生目录 `<DATA_HOME>/draw-cards/{characters,style-anchors}/`（通过 `src/paths.ts` 唯一派生），由同步脚本制备，线上首次使用时按内容哈希（SHA-256 前 12 位）经 ComfyUI `/upload/image` 自动上传并做进程级去重缓存。
2. **多图风格锚定打破「正确性 vs 风格化」两难**：
   - 仅喂白底三视图给 Wan 2.7 时，Wan 会产出偏平淡的规整日漫底图；若用 V8 高重绘（`d=0.75`）硬洗风格，会毁掉 Claude 复杂礼服与 DeepSeek 鲸鱼鳍耳；
   - 将 **3 张固定 V8 风格锚点图**（由 `DeltaMix 3.8B V8 single` 管线精选产出，覆盖暖阳室内 / 暮色暗调 / 晴空户外 3 种光影、人物互不相同、且**不含闪电/极端异色眼等抢戏元素**）与角色卡一并喂给 `wan2.7-image`（`[角色卡 1..N, 风格锚点 1..3]`），Wan 2.7 在构图阶段即可一次性完成 **100% 原设服装/手部/双人互动 + ~80% V8 风格与电影光影**（耗时 ~11–14s）。
3. **跳过 Stage 1 + 单段 `1.4×` V8 抛光（`40 步 / cfg 4.0 / HaDeS(101) / d = 0.40`）**：
   - 跳过 Stage 1，彻底避免 `Stage 1 (0.45) + Stage 2a (0.32)` 累计 `63%` 改写毁图；
   - 恢复 `HaDeSAnimaAttentionGuidance`（node `"101"`）并采用 `40 步 / cfg 4.0 / d = 0.40`（实际执行 16 步精修），在补足最后 20% V8 笔触与眼眸通透度的同时，100% 锁死 Claude 全套礼服、单茶杯与握伞手；`d = 0.46` 在双人场景已出现轻微漂移，故锚定 `0.40`。
4. **单段 `d = 0.40` 下轻权重 LoRA（`weight = 0.45`）无需 RS 区域隔离**：
   - 实测 0-LoRA 下 V8 会把不认识的圆润鲸鱼鳍耳抹成蝴蝶结；而 `d = 0.40` 下 Wan 底图已充当天然空间隔离器，串联两个跨作品独立 LoRA（`Elysia_Hi3_Part01_Anima-01 @ 0.45` + `aigrilsV1.0 @ 0.45`）全局叠挂、零隔离，即可让左粉发尖精灵耳与右蓝发圆鲸鱼鳍耳完美同框、零串染；
   - 命中角色有对应 Anima LoRA 时默认按 `weight = 0.45` 自动去重串联挂载（同文件如 `aigrilsV1.0.safetensors` 仅挂一次），无 LoRA 或显式设 `cardLoraWeight: 0` 的角色无缝 0-LoRA 走同一条管线；
   - 同步修复 `src/tools/tags/ai-girls.json` 中 `deepseek` 与 `deepseek_winter` 默认服装里的裸词 `whale` → `whale print`（杜绝召唤活鲸鱼）。

---

## 2. 目标与边界

### 目标
1. **`yugang-comfyui-nodes`**：扩展 `YugangDashScopeImage` 节点支持最多 6 张可选参考图（`reference_image` + `reference_image_2`..`reference_image_6`），保持单图/无图完全向后兼容，对多图场景做 JPEG 编码与总字节数有界限流，维持全套 SSRF/IP 钉扎/零密钥泄露安全不变量。
2. **`yugang` 角色卡资产与元数据层**：
   - 在 `src/paths.ts` 派生 `DRAW_CARDS_ROOT`（`<DATA_HOME>/draw-cards`），禁止业务代码拼相对路径；
   - 扩展 `src/tools/characters.ts` 与 `src/tools/tags/*.json`（唯一事实源，严禁第二份常量），为角色条目增加可选 `card`、`cardSummary`、`cardV8Tags`、`cardLoraWeight` 字段，并修复 `ai-girls.json` DeepSeek 裸 `whale` 词；
   - 提供资产读取/校验/目录渲染模块 `src/tools/draw/character-cards.ts`（扫描磁盘真实存在的角色卡与 3 张风格锚点，缺失时优雅降级不阻断启动）与离线导入裁切脚本 `scripts/draw-cards/sync-ai-chan-sheets.ts`。
3. **`anima3.8b-wan` 双模式工作流**：
   - 保留现有 `single-fast.json` / `single.json` / `single-hd.json`（无角色卡文生图与 `ref` 改图零回归）；
   - 新增两份全显式 WYSIWYG 0-LoRA 模板 `card.json` 与 `card-hd.json`（跳 Stage 1、`50` 直连 `22` 4x-AnimeSharp → `23` 1.4× → `24` VAEEncode → `27` KSampler 40 步 / cfg 4.0 / d=0.40 接 `101` HaDeS → `213` 条件式 FaceDetailer → `38` SaveImage；`card-hd.json` 无 902 并追加 `95–97` 纯像素 1.5×）；
   - `anima3.8b-wan/index.ts` 在 `cardRefNames` 非空时先于常规 `isFast`/`single` 分支独立切入角色卡构图：按顺序挂载 `LoadImage` 节点 `"52"`..`"57"`（最多 3 张角色卡 + 3 张风格锚点）到 `"50"` 的 `reference_image`..`reference_image_6`（`match_reference_aspect: false`），并按 `cardLoras` 去重串联 `AnimaLoRARemapTagLoader` 节点（`createAnimaLoraNode(..., "remap")`，使用无冲突号段 `"310"`..`"312"`，默认权重 `0.45`，避开 `card-hd.json` 的 `"95"` `UpscaleModelLoader`）注入 `902/901 → LoRAs → 101 → 27` 与 `213`；
   - 同步更新 `test/draw-workflow-json.test.ts`、`test/comfyui-setup.test.ts`（按 `capabilities.characterCards` 校验 `card.json` + `card-hd.json`，总计 `54` 份静态模板）与 `scripts/comfyui/manifest.json`（更新 `yugangNodes.sha`）。
4. **`agents/drawer` 与 `cloud-drawer.ts` / `tool.ts` 端到端接线**：
   - 主鱼 `draw` 工具对外 3 参数（`instruction` / `ref?` / `reset?`）不变；
   - `agents/drawer/tool.json` 新增可选 `characters?: string[]`（最多 3 个已落盘角色卡 key，且与 `ref` 互斥）；
   - `agents/drawer/system.md` 新增 `{{characterCards}}` 静态目录与角色卡双轨写词规则（图位绑定、防克隆声明、景别过滤不可见鞋靴、禁写 `ear fins`、多人禁堆细碎配饰）；
   - `src/tools/draw/tool.ts` 在单飞锁内将命中的角色卡 + 3 张风格锚点按内容哈希上传至 ComfyUI（带进程级 `(comfyUrl, sha256)` 缓存），透传 `cardRefNames` 与 `cardLoras` 给 `buildDrawGraph`；角色卡或风格锚点缺失时 fail-closed 返回明确错误，不静默退化错图。

### 非目标
- 不改动 `/draw`、`/draw-direct`、`draw_remote` 及其他 10 个本地画图后端；
- 不引入任何 ControlNet-LLLite 或自训权重；
- 不支持 `ref` 改图与 `characters` 角色卡同时使用（首期明确互斥，避免 `match_reference_aspect` 与 `reference_image` 槽位语义冲突）；
- 不把多 MB 角色卡/风格锚点图片提交进 git 仓库。

---

## 3. 关键参数与不变量（Global Constraints）

| 项 | 锁定值 / 约束 |
| --- | --- |
| 最大并发角色卡数 | `MAX_CARD_CHARACTERS = 3`（最多 3 角色同框） |
| 风格锚点数 | 固定 `3` 张（`01.jpg` / `02.jpg` / `03.jpg`），均存在时随角色卡一起挂载；缺图时 fail-closed |
| `YugangDashScopeImage` 参考槽位 | `reference_image` + `reference_image_2` .. `reference_image_6`（共 6 槽） |
| `YugangDashScopeImage` 参考图大小限制 | 单图 ≤ `15 MiB`；多图（≥2 张）自动转 JPEG q=90 且长边 ≤ `1600px`，总编码字节 ≤ `20 MiB` |
| `card.json` / `card-hd.json` 核心参数 | 跳过 Stage 1；`"27"` KSampler 锁死 `steps: 40`、`cfg: 4.0`、`sampler_name: "dpmpp_2m"`、`scheduler: "sgm_uniform"`、`denoise: 0.40`；`"27".inputs.model = ["101", 0]`（HaDeS `nag_scale: 3, nag_alpha: 0.35, nag_tau: 2.5, start: 0, end: 0.65`） |
| 角色卡默认 LoRA 权重 | `DEFAULT_CARD_LORA_WEIGHT = 0.45`（合法值：`0` 或 `[0.4, 0.6]`，与 `assertValidAnimaLora` 下限一致；`0` 表示跳过挂载；同 LoRA 文件名自动去重取最大权重挂 1 次） |
| 角色卡 `fast: true` 行为 | 复用 `card.json`，`fitFastBaseSize` 缩放 Wan 输入画幅、`"27".inputs.steps = 30`（保持 `d = 0.40` 与 HaDeS，固定 `outputNode: "38"`；`fast && hd` 互斥拒绝） |
| `card.json` Wan 提示词模板 | `"{{LAYOUT_PROMPT}}, detailed Japanese anime illustration, rich cinematic lighting, delicate shading, crisp clean line art, no text, no calligraphy, no watermark"`（严禁 `flat cel-shaded`） |
| 静态参考图上传命名校验 | `^yugang-(card\|style)-[a-z0-9_-]+-[a-f0-9]{12}\.(png\|jpg)$`（与 `yugang-ref-<uuid>.png` 严格分流，禁路径穿越；`.jpeg` 扫描期归一为 `jpg`） |
| `ref` 与 `characters` 关系 | 严格互斥；同传时校验阶段直接拒绝；跨轮改图（含改上一张角色卡图）时明确提示禁止传 `characters` |
| 路径基准 | `DRAW_CARDS_ROOT = join(DATA_HOME, "draw-cards")` 唯一派生自 `src/paths.ts` |
| 安全与提交约束 | 零明文密钥泄露；代码改动必跑 `npm test`，prompt/schema 改动必跑 `npm run prompts` |

---

## 4. 关键接口设计

### 4.1 `yugang-comfyui-nodes/nodes/yugang_cloud_image/dashscope_image.py`
- `INPUT_TYPES()["optional"]`：
  ```python
  "optional": {
      "reference_image": ("IMAGE",),
      "reference_image_2": ("IMAGE",),
      "reference_image_3": ("IMAGE",),
      "reference_image_4": ("IMAGE",),
      "reference_image_5": ("IMAGE",),
      "reference_image_6": ("IMAGE",),
  }
  ```
- `generate(..., reference_image=None, reference_image_2=None, ..., reference_image_6=None)`：
  - 按槽位顺序收集所有非 `None` 参考图（允许跳槽，如只连 1 和 2）；
  - `ref_size` 取第一张非 `None` 图的尺寸，仅在 `match_reference_aspect=True` 时影响目标宽高比；
  - 单张图沿用 PNG 编码（向后兼容）；多张图（`len(refs) >= 2`）每张按长边 `<= 1600` LANCZOS 缩放 + JPEG quality=90 编码为 `data:image/jpeg;base64,...`，累计字节数超 `MAX_TOTAL_REFERENCE_BYTES = 20 * 1024 * 1024` 时抛 `ValueError`。

### 4.2 `src/tools/characters.ts` 与 `src/tools/tags/*.json`
- `CharacterEntry` 新增可选字段：
  ```ts
  readonly card?: string;
  readonly cardSummary?: string;
  readonly cardV8Tags?: string;
  readonly cardLoraWeight?: number;
  ```
- 校验规则：
  - `card` 必须匹配 `/^[a-z0-9][a-z0-9_-]*\.(?:png|jpg|jpeg)$/`（禁止 `/`、`..`）；
  - `cardLoraWeight` 如存在，必须为 `0` 或位于 `[0.4, 0.6]`（与 `assertValidAnimaLora` 启动/构图双向一致）；
  - `cardSummary` / `cardV8Tags` 如存在，必须为非空字符串。

### 4.3 `src/tools/draw/character-cards.ts`
- `loadAvailableCharacterCards(cardsRoot?: string): AvailableCardCatalog`：
  - 扫描 `CHARACTERS` 中声明了 `card` 且磁盘上 `<cardsRoot>/characters/<card>` 真实存在（先对根目录 `realpathSync` 兼容 macOS `/private/var`，用 `lstatSync().isFile()` 直接拒绝符号链接，并将 `.jpeg` 归一为 `ext: "jpg"`）的条目；
  - 同时检查 `<cardsRoot>/style-anchors/{01,02,03}.jpg`（允许 `.png`/`.jpeg`）是否齐全；
  - 只有 `styleAnchors.length === 3`、至少有 1 张角色卡落盘且当前 `drawMainBackend` 具备 `capabilities.characterCards === true` 时，才向 `agents/drawer` 暴露角色卡目录（否则 `{{characterCards}}` 渲染为「当前未配置角色卡」，保持一期纯文生图行为完全不受影响）。
- `resolveCardBundle(keys: readonly string[], catalog: AvailableCardCatalog): ResolvedCardBundle`：
  - 校验 `1 <= keys.length <= 3`、去重（重复角色 key 报错）、全部存在于 `catalog.byKey` 且风格锚点齐全；
  - 读字节时二次复核 `lstatSync().isFile()` + `realpathSync` 边界 + PNG/JPEG 魔数（闭合 TOCTOU）；
  - 复用 `resolveEntryLora(entry, { backendId: "anima3.8b-wan", loraFamily: "anima" })` 解析 Anima LoRA 并覆写 `entry.cardLoraWeight ?? DEFAULT_CARD_LORA_WEIGHT`；
  - 返回有序 `characterAssets`、`styleAssets`、去重合并后的 `cardLoras: readonly DrawLoraRef[]`（同 `file` 取最高权重，跳过 `weight === 0`）、以及需要自动注入 V8 `prompt` 的 `cardV8Tags: readonly string[]`。

### 4.4 `src/tools/draw/backends/types.ts` & `anima3.8b-wan/index.ts`
- `DrawCapabilities` 新增可选 `readonly characterCards?: boolean`（仅 `anima3.8b-wan` 为 `true`）；
- `DrawBuildRequest` 新增可选：
  ```ts
  readonly cardRefNames?: readonly string[];
  readonly cardLoras?: readonly DrawLoraRef[];
  readonly cardPromptTags?: readonly string[];
  ```
- `anima3.8b-wan/index.ts`：
  - 当 `request.cardRefNames && request.cardRefNames.length > 0` 时，先于常规 `isFast`/`single` 路径独立构图：
    - 拒绝 `request.mode === "ref"`（与用户 `ref` 互斥）与 `isFast && isHd`；
    - 校验 `cardRefNames.length <= 6`，每项匹配 `CARD_NAME_RE`；
    - 选用 `isHd ? CARD_HD_TEMPLATE : CARD_TEMPLATE`，固定 `outputNode: "38"`, `outputType: "output"`；
    - `isFast` 时使用 `fitFastBaseSize` 缩放 `"50"` 画幅并将 `"27".inputs.steps = 30`；
    - 挂载 `"52"`..`"57"` `LoadImage` → `"50".inputs.reference_image` / `reference_image_2`..`6`，固定 `"50".inputs.match_reference_aspect = false`；
    - 若 `request.cardLoras?.length`，依次串联 `createAnimaLoraNode(..., "remap")`（`AnimaLoRARemapTagLoader`，节点 `"310"`, `"311"`, `"312"`，避开 `card-hd.json` 的 `"95"` `UpscaleModelLoader`，校验 `weight >= 0.4 && weight <= 0.6`），输出接 `"101"`（HaDeS）和 `"213"`（FaceDetailer），CLIP 接 `"25"`, `"26"`, `"212"`, `"213"`；
    - 若 `request.cardPromptTags?.length`，在构图期（`assertPureEnglishTags` 校验完 drawer 原始英文 `prompt` 之后）经 `escapeInjected(normalizeTagForm(stripRoleSubjectTags(tag)))` 处理（严禁走会抹除 `_` 的 `normalizeAnimaPrompt`，保留下划线触发词与全角 `aigirls（deepseek）`）后去重拼入 `"25"`；`"212"` `FaceDetailer` 保持 `"detailed eyes, detailed face"` 不注入角色瞳色词以防多人串色；
    - 阶段追踪 `stageMap: { refine: ["22", "27"], detail: isHd ? ["213", "96"] : ["213"] }`。

---

## 5. 离线资产准备与部署闭环

1. **脚本 `scripts/draw-cards/sync-ai-chan-sheets.ts`**：
   - 从本地 clone 或 `gh api` 读取 `lmy414/ai-chan-sheets` 的 3 视图原图，自动检测并裁去外框与「正面/左侧/背面/像素」标签，拼成纯白 1920×1080（输出 JPEG q=92 ≤1600px）写入 `<DRAW_CARDS_ROOT>/characters/<key>.jpg`；
   - 首批导入并核验 AI 娘核心角色（`deepseek`, `claude`, `qwen`, `glm`, `kimi`, `gpt`, `gemini`, `grok`），同时支持手工放入 `elysia.jpg` 等单张白底全身图。
2. **固定 3 张 V8 风格锚点**：
   - 离线由 `DeltaMix 3.8B V8 single` 精选 3 张无闪电/无强抢戏元素的不同光影图，存入 `macmini:~/yugang/var/draw-cards/style-anchors/{01,02,03}.jpg`（经 `compose.yaml` 现有 `var/` bind mount 自动映射进容器，零额外卷配置）。
3. **跨机部署顺序**：
   1. `yugang-comfyui-nodes` 提交推送 → 同步到 `ubuntu-5090d:/home/mhbzhy/comfyui/ComfyUI/custom_nodes/yugang_cloud_image` → 重启 ComfyUI（同时用 `draw-stack.sh start` 恢复 Magnitude）→ 验证 `/object_info/YugangDashScopeImage` 暴露 6 个参考图槽位；
   2. `yugang` 合并推送 → 在 `macmini` 制备 `var/draw-cards/{characters,style-anchors}` → 走标准部署入口 `.agents/skills/ops/scripts/fish.sh deploy` → 端到端实测单角/双角出图与无角回归。
