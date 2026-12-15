# Wan 2.7 + DeltaMix 3.8B V8 ComfyUI 原生混合画图管线规格（一期）

> **日期**：2026-12-10
> **范围**：主鱼 `draw` 工具全量切换为单一 ComfyUI 原生混合管线（`YugangDashScopeImage` Wan 2.7 打底 → `DeltaMix 3.8B V8` `denoise=0.75` 精修）；`/draw`、`/draw-direct`、`draw_remote` 保持独立不受影响。

## 1. 目标与非目标

### 目标
1. **端到端单一 ComfyUI Workflow**：云端 Wan 2.7 打底与本地 `DeltaMix 3.8B V8` 重绘精修全部表达在同一份 WYSIWYG ComfyUI workflow JSON 中，既可在 ComfyUI Web UI 独立运行，也由鱼缸经现有 `execGraph` 薄提交。鱼缸不再额外编排 Wan HTTP 调用、落盘中转或二次上传。
2. **主鱼 `draw` 收口为唯一管线**：主鱼直接调用 `draw`（经 `agents/drawer/` 云端规划器）只走这一条 `anima3.8b-wan`（`Wan + DeltaMix 3.8B V8`）管线，不再暴露 10 底模选择、底模别名、RS 双人分区参数及 LoRA 字段。
3. **双轨提示词**：云端规划器同时输出 `layout_prompt`（给 Wan 2.7 的构图/姿势/遮挡/视角/色彩分布自然语言描述）与 `prompt`（给 DeltaMix 3.8B V8 的纯英文画面与光影质感描述），在构图准确度与 V8 质感之间解耦。
4. **耗时与质量基线**：沿用实测验证通过的 `denoise = 0.75`、`Stage 1 = 30 步`（fast 26 步）+ `1.4× 16 步 (d=0.32)` + 远景条件式 `FaceDetailer (d=0.34, area<4%)`，单图端到端耗时 ~55–65 秒（远低于 3 分钟红线）。

### 非目标（一期明确不做）
- 不做角色 LoRA、画风 LoRA、角色三视图设定卡（归二期）。
- 不做 ControlNet、不做手部局部重绘修复（归二期）。
- 不改动 `/draw`（`agents/local-draw/`）、`/draw-direct`、`draw_remote`、`qwen_draw` 与现有 10 个本地底模后端的运行契约。
- 不给 `Wan + DeltaMix 3.8B V8` 添加别名（`DRAW_MODEL_ALIASES` 不新增条目）。

---

## 2. 跨仓架构与组件边界

### 2.1 ComfyUI 自定义节点仓（`mhbzhy-lost/yugang-comfyui-nodes`）

新增独立节点包 `nodes/yugang_cloud_image/`，注册节点 **`YugangDashScopeImage`**（分类 `yugang_cloud_image`）。

#### 节点接口
- **必填输入（`required`）**：
  - `model`: `(["wan2.7-image", "qwen-image-3.0-pro"], {"default": "wan2.7-image"})`
  - `prompt`: `("STRING", {"default": "", "multiline": True})`
  - `width`: `("INT", {"default": 1248, "min": 256, "max": 2560, "step": 8})`
  - `height`: `("INT", {"default": 1664, "min": 256, "max": 2560, "step": 8})`
  - `seed`: `("INT", {"default": 1234566, "min": 0, "max": 0xffffffffffffffff})`
  - `match_reference_aspect`: `("BOOLEAN", {"default": False})`
  - `base_url`: `("STRING", {"default": "https://token-plan.maas.qianwenaiapi.com", "multiline": False})`
  - `timeout_sec`: `("INT", {"default": 180, "min": 10, "max": 600})`
- **可选输入（`optional`）**：
  - `reference_image`: `("IMAGE",)` — 可选参考图 tensor（一期用于 `ref` 改图模式；二期复用为角色设定卡输入）。
- **输出**：
  - `RETURN_TYPES = ("IMAGE",)`，`RETURN_NAMES = ("image",)` — 形状 `[1, out_h, out_w, 3]`、`float32`、值域 `[0.0, 1.0]`。

#### 关键行为与安全红线
1. **密钥零入图**：节点绝不接受 `api_key` widget。执行时按以下优先级读取密钥：
   1. 环境变量 `YUGANG_DASHSCOPE_API_KEY`
   2. 环境变量 `DASHSCOPE_TOKEN_PLAN_API_KEY`
   3. 凭据文件（`YUGANG_COMFYUI_SECRETS_FILE` 环境变量指定，缺省 `/home/mhbzhy/comfyui/.secrets.json`，权限 `0600`），支持 `{"qwen-token-plan-cn": {"api_key": "..."}}` 或 `{"dashscope_api_key": "..."}` 结构。
   密钥缺失直接抛 `RuntimeError("YugangDashScopeImage: missing DashScope API key")`；所有日志与异常消息严禁出现密钥明文（脱敏替换）。
   - 凭据文件权限提醒：在 POSIX 环境下若 `.secrets.json` 存在 group/other 权限位（`mode & 0o077 != 0`），记录一条脱敏 warning 日志提示收紧为 `0600`。
2. **协议、请求体与 SSRF 防护**：与鱼缸 [src/media/wan-image.ts](file:///Users/leshi.zhy/yugang/src/media/wan-image.ts) 对齐：
   - 去除 `base_url` 尾部 `/` 及 `/compatible-mode/v1` 后缀，请求 `POST ${base_url}/api/v1/services/aigc/multimodal-generation/generation`。
   - `base_url` 白名单校验：默认只允许 `https://` 且 host 属于 `{token-plan.maas.qianwenaiapi.com, dashscope.aliyuncs.com, dashscope-intl.aliyuncs.com}`，且禁止指向私网/环回/链路本地 IP；仅在环境变量 `YUGANG_DASHSCOPE_ALLOW_TEST_URL=1` 时放行 `http://127.0.0.1` / `http://localhost`（供单测本地 mock server）。
   - **禁止隐式重定向**：`POST` 固定 `allow_redirects=False`；图片下载 `GET` 固定 `allow_redirects=False`，若遇 301/302/303/307/308 最多手动跟随 3 跳且**每跳**均校验 `https://`、host 白名单（`*.aliyuncs.com`、`*.qianwenaiapi.com`）与非私网/环回/链路本地 IP（`YUGANG_DASHSCOPE_ALLOW_TEST_URL=1` 除外）。
   - 请求体：`{"model": model, "input": {"messages": [{"role": "user", "content": [*ref_items, {"text": prompt}]}]}, "parameters": {"watermark": False, "size": f"{wan_w}*{wan_h}"}}`。
   - 若传入 `reference_image`：取第 0 帧转换为 PNG 字节，校验 ≤ 15 MiB，编码为 `data:image/png;base64,...` 放在 `content` 数组首位。**数据出境说明**：`ref` 改图模式会将参考图（含群聊入站图片）上传至阿里云百炼 `wan2.7-image` 接口。
3. **1K 档精确比例尺寸换算与输出缩放（16 对齐 + HD 4096 防爆）**：
   - 当 `reference_image is not None and match_reference_aspect is True` 时，以参考图宽高 `(ref_w, ref_h)` 为比例基准（先将比例 `r = ref_w / ref_h` 钳制在百炼合法区间 `[0.25, 4.0]` 内），以传入的 `target_pixels = width * height` 为像素预算（保证 `fast+ref` 沿用 ~1MP 预算、`single+ref` 沿用 ~2MP 预算），计算 **16 对齐** 的 `(out_w, out_h)`，且**长边硬上限 ≤ 1936**（保证 `hd` 累计 2.1× 后 `1936 × 2.1 = 4065 ≤ 4096`，不会触发 `engine.ts:271` 4096 PNG 拒收）；否则 `(out_w, out_h) = (width, height)`。
   - 请求百炼的 `wan_w*wan_h` 固定落在 1K 计费档 `[1280*1280, 1440*1440]`（`1_638_400 .. 2_073_600`）：常见比例按容差 `abs(r - table_r) / table_r <= 0.015` 匹配直查表（`1:1→1280*1280`、`3:4→1080*1440`、`4:3→1440*1080`、`2:3→1088*1632`、`3:2→1632*1088`、`9:16→1080*1920`、`16:9→1920*1080`、`9:19.5→960*2080`），其余非标比例按钳制后的宽高比在 `1_950_000` 像素附近对齐 16 的倍数并校验落入 1K 区间。
   - 下载返回的 `output.choices[].message.content[].image` URL（受控跳转 + 上限 `25 MiB` + Pillow 校验合法图片魔数），以 `LANCZOS` 缩放到精确 `(out_w, out_h)` 转 RGB float32 tensor 返回。
4. **缓存与重抽**：不覆写 `IS_CHANGED` 为 `NaN`，完全依托 ComfyUI 原生入参缓存——独立在 ComfyUI Web UI 调下游 V8 参数时固定 `seed` 命中缓存免调 Wan；鱼缸运行时每次 `buildGraph` 为节点 `"50"` 生成随机 `seed`（未显式传 `request.seed` 时），确保连续出图不会命中旧构图缓存。
5. **非重试幂等（双层防重 POST）**：节点内部单次执行最多 `POST` 一次，遇 5xx/超时/下载失败直接抛错不重试；鱼缸侧配合 `DrawBackend.noRetryOnExecError = true` 与 `ComfyExecutionFailed.rejectedBeforeRun` 区分「提交前 4xx 拒收（可复位重试）」与「已入队执行失败/作业消失（保持 `submitted=true`，本轮拒绝二次 POST）」。

---

### 2.2 鱼缸后端层（`src/tools/draw/backends/anima3.8b-wan/`）

遵循 `AGENTS.md` §6「一模型一独立管线、全显式 WYSIWYG 0-LoRA JSON + 极薄动态注入器」：

- **标识与注册**：
  - `DRAW_BACKEND_IDS` 新增 `"anima3.8b-wan"`（共 11 个后端）；同时导出 `CONFIGURABLE_DRAW_BACKEND_IDS`（排除 `"anima3.8b-wan"` 的 10 个独立本地底模，供 `fish-config.ts` `drawBackend` 校验与 `config/TOOL.md` / `fish.config.example` 守卫使用，避免 `drawBackend` 被误设为只服务主鱼的混合管线）。
  - `DRAW_MODEL_KEYS` / `DRAW_MODELS` 新增 `"Wan + DeltaMix 3.8B V8"`（`backendId: "anima3.8b-wan"`, `file: "DeltaMix 3.8B V8.safetensors"`）。
  - `DRAW_MODEL_ALIASES` **不新增别名**。
  - `DRAW_MODELS_BY_FILE` 改为先到先得（保留 `"DeltaMix 3.8B V8.safetensors" → "DeltaMix 3.8B V8"`，避免同文件名覆写破坏现有解析）。
  - `loraFamily: "anima-wan"`（非 `"anima"`）：使 `/draw`（`buildAnimaCatalogVars` 与 `animaOnly: true`）及 `/draw-direct` 自动排除它、零侵入保持原 9 个本地 Anima 底模行为不变。
  - `ratioSizes`：全 8 档 16 对齐且单边 ≤ 1936（`9:19.5` 取 `[896, 1936]`，满足 `1936 × 2.1 = 4065 ≤ 4096`，其余 7 档与 `anima3.8b` 一致）。
  - `extraModelFileFields`: `{ UltralyticsDetectorProvider: ["model_name"] }`；`noRetryOnExecError: true`。
  - `capabilities`: `modes: { single: true, fast: true, ref: true, multi: false }`, `hd: true`, `styleModes: []`, `framing: false`, `spacing: false`, `layout: false`, `placement: false`。
- **3 份显式 WYSIWYG 0-LoRA JSON**：
  - `single-fast.json`：`"50": YugangDashScopeImage`（`width: 864, height: 1152, prompt: "{{LAYOUT_PROMPT}}, flat cel-shaded anime illustration, clean outlines, no text, no calligraphy, no watermark"`）→ `"51": VAEEncode` → `"7": KSampler`（`steps: 26, cfg: 4.5, sampler_name: "dpmpp_2m", scheduler: "sgm_uniform", denoise: 0.75`；挂 `901` SageAttn + `902` FBCache fast 档 + `101` HaDeS）→ `"43": VAEDecode` → `"90"/"91"/"92"` 1.4× 放大 → `"70": VAEEncode` → `"72": KSampler`（`steps: 16, cfg: 3, denoise: 0.32`）→ `"73": VAEDecode` → `"9": PreviewImage`。
  - `single.json`：`"50": YugangDashScopeImage`（`width: 1248, height: 1664`）→ `"51": VAEEncode` → `"11": KSampler`（`steps: 30, cfg: 4.5, denoise: 0.75`；挂 `901` + `902` single 档 + `101`）→ `"14": VAEDecode` → `"21"/"22"/"23"` 1.4× → `"24": VAEEncode` → `"27": KSampler`（`steps: 16, cfg: 3, denoise: 0.32`）→ `"28": VAEDecode` → `"210"-"213"` 远景条件式 `FaceDetailer`（`steps: 16, cfg: 3, denoise: 0.34, area<4%`）→ `"38": SaveImage`。
  - `single-hd.json`：同 `single.json`（无 `902` FBCache）+ `"95"/"96"/"97"` 1.5× 纯像素放大（累计 `2.1×`）→ `"38": SaveImage`。
- **双轨槽位与动态注入**：
  - `anima-primitives.ts` 新增无状态原语 `LAYOUT_PROMPT_SLOT = "{{LAYOUT_PROMPT}}"` 与 `renderLayoutPromptTemplate(template, layoutPrompt)`（严格替换槽位、不引入任何采样参数/默认词）。
  - `DrawBuildRequest` 与 `ResolvedDrawRequest` 新增可选 `layoutPrompt?: string`；`DrawArgs` 新增可选 `layout_prompt?: string`。
  - `anima3.8b-wan/index.ts` 动态注入：`layoutPrompt`（缺省回退 `request.prompt`）写入 `"50".inputs.prompt`、`"50".inputs.width/height` 与每次随机 `seed`（未显式传 `request.seed` 时用 `randomBytes(4).readUInt32BE(0)`）、`prompt` 写入 V8 正向节点（**严禁自动补 `1girl, solo, ` 前缀**，避免覆盖多人/风景构图；保留 `pos`/`neg` 仅作用在 V8 正负向节点）、`FaceDetailer` 面积上限计算。
  - 一期 0-LoRA 契约：仅拒绝 `role?.lora !== undefined` 或 `style !== undefined`；对不带 `lora` 的纯 `role`（如 `comfyui-setup.test.ts` 传入的 dummyRole）静默忽略不报错。
  - `mode === "ref"`：按 `fast` / `hd` 选 `single-fast.json` / `single.json` / `single-hd.json`（`fast` 模式下按 `fitFastBaseSize` 计算 `"50"` 宽高，使 `fast+ref` 沿用 ~1MP 像素预算），注入 `"52": LoadImage`（校验 `^yugang-ref-[a-f0-9-]{36}\.png$`），连线 `"50".inputs.reference_image = ["52", 0]` 并置 `"50".inputs.match_reference_aspect = true`。
  - 启动校验 `validateStartup()` 核对 3 份 JSON 节点契约、加速不变量及 `denoise === 0.75`。

---

### 2.3 主鱼 `draw` 工具与云端规划器收口

- **唯一管线锁定**：`planCloudDraw`（`src/tools/draw/cloud-drawer.ts`）固定将目标后端锁定为 `"anima3.8b-wan"`（常量 `MAIN_DRAW_BACKEND_ID = "anima3.8b-wan"` / `MAIN_DRAW_MODEL_KEY = "Wan + DeltaMix 3.8B V8"`），忽略/移除 `model` 选择参数与全底模目录渲染。
- **`agents/drawer/tool.json` 收敛为 6 个清晰参数**：
  - `layout_prompt`（必填，string，≤2000 字）：给 Wan 2.7 的构图、姿势、遮挡、视角、空间落位与发色/服饰色彩分布描述（推荐清晰自然英文；不强制纯 Danbooru tag，允许自然语言，禁文字/字幕/水印描述）。
  - `prompt`（必填，string，≤2000 字）：给 DeltaMix 3.8B V8 的纯英文画面与光影质感描述（`[核心视觉 tag]. [英文自然语言光影/质感/氛围描述]`，保持与 `layout_prompt` 人物发色、衣色、左右/前后位置一致，不写与 V8 冲突的平涂词）。
  - `ratio`（可选，8 档比例，默认 `"3:4"`；`ref` 改图时忽略）。
  - `ref`（可选，`inbound/...` 或历史 `gen/...`，延续原白名单硬绑定）。
  - `hd`（可选 boolean，2.1× 高清，与 `fast` 互斥）。
  - `fast`（可选 boolean，快速档，与 `hd` 互斥）。
  - `additionalProperties: false`，`required: ["layout_prompt", "prompt"]`。
- **`agents/drawer/system.md` 重写**：
  - 专为「Wan 2.7 打底 + DeltaMix 3.8B V8 (d=0.75) 精修」双轨规划器编写，不再包含 `{{models}}` / `{{characters}}` / `{{styles}}` 模板占位符（无无用目录噪音，前缀缓存更稳、token 更省）。
  - 明确双轨分工：
    - `layout_prompt` 专注空间构图、前后遮挡、人数互动、视角景别、人物发色与服装大色块；
    - `prompt` 专注人物特征与衣色对齐、V8 光影质感、空气透视、材质细节；
    - `ref` 改图时在 `layout_prompt` 写清基于参考图改什么、保留什么，在 `prompt` 写改后画面的 V8 质感描述。
- **`src/tools/draw/TOOL.md` 与 `src/tools/draw/schema.json`**：
  - 保持主鱼可见 3 参数（`instruction` / `ref` / `reset`）不变；
  - 更新描述，移除底模切换、角色/画风 LoRA 查表和 RS 双人模式引导，聚焦清晰中文画面、构图、遮挡、视角、比例与快速/高清说明。
- **不变量保留**：
  - `planCloudDraw` 仍强制校验：`prompt` 纯英文硬闸（`assertPureEnglishTags`）且 `maxPromptLength = 2000`（与 `layout_prompt` 上限 2000 统一；校验失败文案登记为 `src/tools/draw/messages.json` 的 `draw_layout_prompt`）、`layout_prompt` 非空且 ≤ 2000 字、`ref` 白名单硬绑定、单轮自纠最多 1 次、上游错误正文不回显主模型。
  - `drawSessions`（`src/tools/draw/tool.ts`）上下文字符预算从默认 `6000` 提升至 `12000`，确保双轨提示词增量会话可保留多轮历史上下文。
  - `/draw`（`local-llm.ts` + `agents/local-draw/*`）、`/draw-direct`、`draw_remote`、`qwen_draw` 与 `agents/draw-model-guides.md` 全部原样保留。

---

### 2.4 5090D 部署清单与运维契约

- `scripts/comfyui/manifest.json`：
  - 更新 `yugangNodes.sha` 为包含 `yugang_cloud_image` 的新 40 位提交 SHA；
  - `yugangNodes.dirs` 追加 `"yugang_cloud_image"`；
  - `requiredClassTypes` 追加 `"YugangDashScopeImage"`。
- `ubuntu-5090d` 本机凭据与网络边界：
  - 从 `macmini` `~/yugang/config/auth.json` 的 `qwen-token-plan-cn` 同步 API key 到 `ubuntu-5090d` `/home/mhbzhy/comfyui/.secrets.json`（权限 `0600`，不进任何 git 仓库与 ComfyUI 目录）。
  - 注：5090D ComfyUI 保持现有监听方式以便局域网 Web UI 调试（后续如需收紧 8188 仅本机监听或加每日调用配额，可作为运维加固项另行启用）。
- 端到端实测验证：
  - 将 `src/tools/draw/backends/anima3.8b-wan/single.json` 替换槽位后直接提交到 `ubuntu-5090d:8188/prompt`，验证 ComfyUI 独立端到端出图成功、耗时 < 90s、无密钥泄漏。
