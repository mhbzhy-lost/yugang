# Wan 2.7 + DeltaMix 3.8B V8 二期角色卡与风格锚定实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为主鱼 `anima3.8b-wan` 管线接入社区/本地角色卡库、3 张固定 V8 风格锚点与单段轻权重 LoRA 抛光（`40 步 / cfg 4.0 / HaDeS / d = 0.40`），实现 1–3 角色高还原高风格化同框且对无角色卡文生图与 `ref` 改图零回归。

**Architecture:** 跨两仓协作——先扩展 `yugang-comfyui-nodes` 的 `YugangDashScopeImage` 节点支持 6 个可选参考图槽位及多图有界 JPEG 编码；再在 `yugang` 仓内统一从 `src/paths.ts` 派生 `DRAW_CARDS_ROOT`，扩展唯一角色事实源 `src/tools/characters.ts` + `src/tools/tags/*.json`，在 `anima3.8b-wan/` 新增全显式 WYSIWYG `card.json` / `card-hd.json` 模板与动态多图/轻 LoRA 注入，最后贯通 `agents/drawer`、`cloud-drawer.ts`、`tool.ts` 与离线裁切同步脚本。

**Tech Stack:** Python 3.12 + Pillow + unittest（`yugang-comfyui-nodes`）；TypeScript + Node.js `node:test` + `sharp`（`yugang`）；ComfyUI HTTP API。

**Spec:** `docs/plans/2026-12-15-wan-v8-character-cards-spec.md`

## Global Constraints

- `YugangDashScopeImage` 保持 100% 向后兼容：0 图或单 `reference_image` 行为不变；多图支持 `reference_image` + `reference_image_2`..`reference_image_6`（共 6 槽），`match_reference_aspect` 仅以首张非 `None` 图为准；单图 ≤ `15 MiB`，多图转 JPEG q=90（长边 ≤ `1600px`）且总编码字节 ≤ `20 MiB`；SSRF/IP 钉扎/零密钥泄露不变量不变。
- 所有路径唯一派生自 `src/paths.ts`（`DRAW_CARDS_ROOT = join(DATA_HOME, "draw-cards")`），禁止在 `src/` 或 `scripts/` 各自拼相对路径。
- 角色与风格唯一事实源为 `src/tools/characters.ts` + `src/tools/tags/*.json`，禁止写第二份角色常量；同步修复 `src/tools/tags/ai-girls.json` 中 `deepseek` 与 `deepseek_winter` 默认服装的裸 `whale` → `whale print`。
- `anima3.8b-wan/` 严禁与其他后端互相 import；`card.json` / `card-hd.json` 必须全显式 WYSIWYG 0-LoRA JSON，跳过 Stage 1，`27` KSampler 锁死 `steps: 40, cfg: 4.0, sampler_name: "dpmpp_2m", scheduler: "sgm_uniform", denoise: 0.40` 且消费 `101` HaDeS；`50` 提示词模板不含 `flat cel-shaded`；动态 LoRA 统一使用 `createAnimaLoraNode(..., "remap")`（`AnimaLoRARemapTagLoader`）与无冲突号段 `"310"`..`"312"`（避开 `card-hd.json` 的 `"95"` `UpscaleModelLoader`）。
- 角色卡单次最多 3 角色（`MAX_CARD_CHARACTERS = 3`），与 `ref` 改图严格互斥；默认轻 LoRA 权重 `0.45`（合法值 `0` 或 `[0.4, 0.6]`，与 `assertValidAnimaLora` 一致；`0` 跳过），同文件 LoRA 自动去重仅挂 1 次。
- 静态参考图上传文件名必须严格匹配 `^yugang-(card|style)-[a-z0-9_-]+-[a-f0-9]{12}\.(png|jpg)$`（`.jpeg` 扫描期归一为 `jpg`），按归一化 `comfyUrl(baseUrl)` + `filename`（含 sha12）做有界进程级缓存（上限 256 条），并在 `ComfyExecutionFailed.rejectedBeforeRun` 时驱逐对应缓存自愈。
- 改代码必跑 `npm test`，改 prompt/schema 必跑 `npm run prompts`，`yugang-comfyui-nodes` 必跑 `python3.12 -m unittest discover -s tests -v`。
- Git 优先使用 `git1`，提交格式 `type(scope): 中文祈使句`（≤50 字，无句号，无 AI 署名）。

## Review Focus

1. **多图跳槽与超大参考图炸包**：调用方仅连 `reference_image` 与 `reference_image_3`（跳过 2），或 6 张高分辨率噪点图叠加超过 20 MiB 上限——`YugangDashScopeImage` 必须按槽位顺序收集非空图、不越界、并在总字节超限时 fail-closed 报错而非发给 DashScope 超时。（覆盖任务：Task 1）
2. **路径穿越与符号链接逃逸**：`tags/*.json` 里畸形 `card` 路径（`../auth.json`）或 `<DRAW_CARDS_ROOT>/characters/foo.jpg` 指向外部符号链接——`characters.ts` 校验器与 `character-cards.ts` 磁盘扫描必须双层 realpath 守卫拒绝。（覆盖任务：Task 2、Task 3）
3. **角色卡与 `ref` 改图同时传入或重复角色 key**：`drawer` 输出 `{"ref":"gen/a.png","characters":["claude"]}` 或 `{"characters":["deepseek","deepseek"]}`——校验层必须明确报错触发自纠，绝不静默丢弃其中一个或挂两份重复图。（覆盖任务：Task 5）
4. **部分资产缺失（仅有角色卡、缺风格锚点之一，或磁盘卡被删）**：`style-anchors/02.jpg` 缺失或角色卡文件在规划后执行前被删除——规划期隐藏未就绪目录、执行期 fail-closed 报错不静默退化为错图，且不影响无角色卡文生图正常出图。（覆盖任务：Task 3、Task 5）
5. **同文件多角色 LoRA 去重 + 3 异文件 LoRA + `hd: true` 无节点撞车 + `cardLoraWeight: 0` 跳过 + `fast` 组合**：Claude（`cardLoraWeight: 0`）+ DeepSeek + Qwen（共用 `aigrilsV1.0.safetensors`）同框时仅挂 1 个 `aigrilsV1.0` 节点；3 个不同 LoRA 文件 + `hd: true` 时动态 LoRA 落 `"310"`..`"312"` 绝不覆盖 `"95"` `UpscaleModelLoader`，不破坏 `PatchSageAttention → FBCache → LoRA → HaDeS → KSampler` 拓扑；`card-hd.json` 必须不含 `902` 且保留 `95–97`；`fast: true` + 角色卡不触发 `draw_fast_scope` 且复用 `card.json`（`steps = 30`、`outputNode = "38"`）。（覆盖任务：Task 4、Task 5）

---

## File Structure

### Repo 1: `/Users/leshi.zhy/yugang-comfyui-nodes`
- Modify: `nodes/yugang_cloud_image/dashscope_image.py` — 扩展 6 个参考图槽位、多图 JPEG 压缩与总字节上限
- Modify: `tests/test_cloud_image.py` — 新增多图槽位、跳槽、JPEG 编码与 20 MiB 总字节超限单测

### Repo 2: `/Users/leshi.zhy/yugang`
- Modify: `src/paths.ts` — 导出 `DRAW_CARDS_ROOT`
- Modify: `src/tools/characters.ts` — 扩展 `CharacterEntry` 可选字段（`card`, `cardSummary`, `cardV8Tags`, `cardLoraWeight`）及启动校验
- Modify: `src/tools/tags/ai-girls.json` — 修复 `deepseek` 与 `deepseek_winter` 裸 `whale` → `whale print`，为 AI 娘条目补充 `card` / `cardSummary` / `cardV8Tags` / `cardLoraWeight`
- Create: `src/tools/draw/character-cards.ts` — 磁盘安全扫描（macOS `/private/var` realpath + `lstatSync` 禁软链 + `.jpeg`→`.jpg` 归一 + TOCTOU 二次魔数校验）、风格锚点完整性检查、角色卡包解析与 LoRA 去重（复用 `resolveEntryLora`）、目录渲染
- Modify: `src/tools/draw/backends/types.ts` — `DrawCapabilities.characterCards`、`DrawBuildRequest.cardRefNames` / `cardLoras` / `cardPromptTags`
- Create: `src/tools/draw/backends/anima3.8b-wan/card.json` — 角色卡单段抛光显式 WYSIWYG 模板（40 步 / cfg 4.0 / HaDeS / d=0.40）
- Create: `src/tools/draw/backends/anima3.8b-wan/card-hd.json` — 角色卡高清显式 WYSIWYG 模板（无 902 + 95–97 1.5×）
- Modify: `src/tools/draw/backends/anima3.8b-wan/index.ts` — 模板校验、角色卡独立前置分支构图、多 `LoadImage` 槽位、`"310"`..`"312"` 轻 LoRA 串联（`AnimaLoRARemapTagLoader`）与下划线保留的 `cardPromptTags` 合并
- Modify: `src/tools/types.ts` — `ToolPackageDeps` 增加可选 `drawCardsRoot`、`drawUploadStaticRef`（单测依赖注入）
- Modify: `src/tools/draw/engine.ts` — 新增带归一化 `comfyUrl` + 有界（256 条）进程级缓存的 `uploadStaticRefImage` 与 `evictStaticRefImages`
- Modify: `src/tools/draw/prepare.ts` — `DrawArgs` / `ResolvedDrawRequest` / `BuildDrawGraphRuntime` 透传 `cardCharacters` / `cardRefNames` / `cardLoras` / `cardPromptTags`、`capabilities.characterCards` 能力门控及 `ref` 互斥校验
- Modify: `src/tools/draw/cloud-drawer.ts` — 放行 `characters`（仅 `string[]`，转为 `DrawArgs.cardCharacters` 并剔除 `characters`，`drawSessions` 落盘还原为 `characters`）、按 `capabilities.characterCards` 门控渲染 `{{characterCards}}`、跨轮 `explicitRef` 禁传 `characters` 提示、校验并解析角色卡包
- Modify: `src/tools/draw/tool.ts` — 单飞锁内按哈希上传角色卡与 3 张风格锚点并传入 `buildDrawGraph`，捕获 `ComfyExecutionFailed.rejectedBeforeRun` 时调用 `evictStaticRefImages` 自愈
- Modify: `src/tools/draw/messages.json` — 新增角色卡缺失/超限/与 `ref` 冲突回执文案（确保每条 key 在 `src/` 以字面量 `messages["<key>"]` 消费）
- Modify: `agents/drawer/tool.json` — 新增可选 `characters` 字符串数组参数（maxItems 3）
- Modify: `agents/drawer/system.md` — 新增 `{{characterCards}}` 目录占位与角色卡双轨写词守则（含跨轮 `ref` 改图禁传 `characters`）
- Modify: `src/prompt/index.ts` — 适配 `agents/drawer/system.md` 模板变量渲染契约（如需要）
- Create: `scripts/draw-cards/sync-ai-chan-sheets.ts` — `lmy414/ai-chan-sheets` 三视图自动去框去字裁切与原子落盘同步脚本
- Modify: `scripts/comfyui/manifest.json` — 更新 `yugangNodes.sha`
- Modify: `AGENTS.md` — 同步 `anima3.8b-wan` 角色卡模式与 `54` 份 JSON 数量契约
- Test: `test/characters.test.ts`, `test/draw-character-cards.test.ts`, `test/draw-workflow-json.test.ts`, `test/comfyui-setup.test.ts`, `test/draw-backend-wan.test.ts`, `test/draw-models.test.ts`, `test/prompts.test.ts`, `test/cloud-drawer.test.ts`, `test/draw-tool.test.ts`

---

## Tasks

### Task 1: 扩展 `YugangDashScopeImage` 支持最多 6 张参考图与多图有界编码

**Depends on:** `none` *(independent repo `/Users/leshi.zhy/yugang-comfyui-nodes`; parallelizable with Task 2 & Task 3 in `yugang`)*

**Files:**
- Modify: `/Users/leshi.zhy/yugang-comfyui-nodes/nodes/yugang_cloud_image/dashscope_image.py:45-58,421-445,570-632`
- Test: `/Users/leshi.zhy/yugang-comfyui-nodes/tests/test_cloud_image.py`

**Interfaces:**
- Consumes: 现有 `YugangDashScopeImage` SSRF/IP 钉扎与单图 PNG 编码逻辑
- Produces:
  - `YugangDashScopeImage.INPUT_TYPES()["optional"]` 含 `reference_image` + `reference_image_2`..`reference_image_6`
  - `MAX_TOTAL_REFERENCE_BYTES = 20 * 1024 * 1024`、`MULTI_REF_MAX_LONG_EDGE = 1600`、`MULTI_REF_JPEG_QUALITY = 90`
  - `_encode_reference_images(refs: Sequence[Any]) -> tuple[tuple[int, int] | None, list[dict[str, str]]]`

- [x] **Step 1: 在 `tests/test_cloud_image.py` 编写失败单测**

覆盖 4 个用例：
1. `test_input_types_exposes_six_reference_slots`：断言 `optional` 含 `reference_image` 及 `reference_image_2`..`reference_image_6`（均为 `("IMAGE",)`）。
2. `test_multi_reference_images_order_skip_slot_and_jpeg_encoding`：连接 `reference_image`（2400×1200）和 `reference_image_3`（1600×900，跳过 slot 2），断言请求体 `content` 依次含 2 个 `data:image/jpeg;base64,...` 项 + 1 个 `text` 项；解码首张 JPEG 断言长边 `<= 1600`；`match_reference_aspect=False` 时 `size` 严格按目标 `width*height` 计算。
3. `test_single_reference_image_keeps_png_and_match_aspect`：仅连 1 张 `reference_image` + `match_reference_aspect=True`，断言仍编码为 `data:image/png;base64,...` 且按该图比例缩放（回归守卫）。
4. `test_multi_reference_total_bytes_limit_fail_closed`：monkeypatch `MAX_TOTAL_REFERENCE_BYTES = 1024` 传入 2 张参考图，断言抛出 `ValueError` 且不发起任何 HTTP POST。

- [x] **Step 2: 运行单测确认 FAIL**

Run: `cd /Users/leshi.zhy/yugang-comfyui-nodes && python3.12 -m unittest discover -s tests -v` *(本机默认 python3 为 3.15 无 numpy/Pillow/requests，须用 `python3.12`)*
Expected: 新增 4 个用例 FAIL（`reference_image_2` 缺失 / 参数未接受）。

- [x] **Step 3: 实现 6 槽参考图收集与有界多图编码**

在 `dashscope_image.py` 中：
- 新增常量 `MAX_TOTAL_REFERENCE_BYTES = 20 * 1024 * 1024`、`MULTI_REF_MAX_LONG_EDGE = 1600`、`MULTI_REF_JPEG_QUALITY = 90`；
- 实现 `_encode_reference_image(reference_image, *, as_jpeg: bool = False, max_long_edge: int | None = None) -> tuple[tuple[int, int], int, str]`，返回 `(orig_size, raw_bytes_len, data_url)`；
- 实现 `_encode_reference_images(refs: Sequence[Any]) -> tuple[tuple[int, int] | None, list[dict[str, str]]]`：过滤 `None` 后，`len == 0` 返回 `(None, [])`；`len == 1` 沿用 PNG；`len >= 2` 全部以 `as_jpeg=True, max_long_edge=MULTI_REF_MAX_LONG_EDGE` 编码并累计字节数，超过 `MAX_TOTAL_REFERENCE_BYTES` 立即 `raise ValueError`；
- 更新 `YugangDashScopeImage.INPUT_TYPES` 与 `generate(...)` 签名接入 6 个可选参数。

- [x] **Step 4: 运行单测确认全部 PASS**

Run: `cd /Users/leshi.zhy/yugang-comfyui-nodes && python3.12 -m unittest discover -s tests -v`
Expected: 全量 PASS（含原 13 条安全回归 + 新 4 条）。

- [x] **Step 5: 提交 `yugang-comfyui-nodes`**

```bash
cd /Users/leshi.zhy/yugang-comfyui-nodes
git1 add nodes/yugang_cloud_image/dashscope_image.py tests/test_cloud_image.py
git1 commit -m "feat(cloud-image): 支持最多六张参考图输入与多图有界编码"
```

---

### Task 2: 派生 `DRAW_CARDS_ROOT`、扩展角色事实源字段并修复 DeepSeek 裸 `whale` 词

**Depends on:** `none` *(disjoint from Task 1)*

**Files:**
- Modify: `src/paths.ts`
- Modify: `src/tools/characters.ts`
- Modify: `src/tools/tags/ai-girls.json:3-90`
- Test: `test/characters.test.ts`

**Interfaces:**
- Produces:
  - `src/paths.ts`: `export const DRAW_CARDS_ROOT: string`（`join(DATA_HOME, "draw-cards")`）
  - `src/tools/characters.ts`: `CharacterEntry` 新增可选 `card?: string`、`cardSummary?: string`、`cardV8Tags?: string`、`cardLoraWeight?: number`；导出常量 `DEFAULT_CARD_LORA_WEIGHT = 0.45`、`MIN_CARD_LORA_WEIGHT = 0.4`、`MAX_CARD_LORA_WEIGHT = 0.6`

- [x] **Step 1: 在 `test/characters.test.ts` 编写失败单测**

覆盖：
1. `parseCharacterEntry` 接受合法 `card`（如 `"deepseek.jpg"`）、`cardSummary`、`cardV8Tags`、`cardLoraWeight: 0.45`（及 `0`）；
2. `parseCharacterEntry` 拒绝非法 `card`（`"../secret.jpg"`、`"sub/a.png"`、`"a.gif"`）和越界 `cardLoraWeight`（`-0.1`、`0.3`、`0.65`、`NaN` — 非零必须满足 `0.4 <= w <= 0.6`）；
3. `ai-girls.json` 全 `aigirls` 组（含 `deepseek` 与 `deepseek_winter`）不再包含裸词 `whale`（正则守卫 `/(?:^|,)\s*whale\s*(?:,|$)/i` 不命中），且 `deepseek` / `claude` 等 AI 娘条目带有合法 `card` 与 `cardSummary`；
4. `DRAW_CARDS_ROOT` 等于 `join(DATA_HOME, "draw-cards")`。

- [x] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/characters.test.ts`
Expected: 新增断言 FAIL。

- [x] **Step 3: 实现 `DRAW_CARDS_ROOT`、`CharacterEntry` 校验与 `ai-girls.json` 更新**

- `src/paths.ts`：新增 `export const DRAW_CARDS_ROOT = join(DATA_HOME, "draw-cards");`；
- `src/tools/characters.ts`：增加 `CARD_FILE_RE = /^[a-z0-9][a-z0-9_-]*\.(?:png|jpg|jpeg)$/`、`DEFAULT_CARD_LORA_WEIGHT = 0.45`、`MIN_CARD_LORA_WEIGHT = 0.4`、`MAX_CARD_LORA_WEIGHT = 0.6` 及严格校验（`w === 0 || (w >= 0.4 && w <= 0.6)`）；
- `src/tools/tags/ai-girls.json`：
  - 将 `deepseek`（`:52`）与 `deepseek_winter`（`:77`）默认服装中的裸词 `whale` 均改为 `whale print`；
  - 为 `claude` / `deepseek` / `qwen` / `glm` / `kimi` / `gpt` / `gemini` / `grok` 补充基于 `lmy414/ai-chan-sheets` 原设提炼的 `card`、`cardSummary`（拆清基础外貌/服装/鞋靴）、`cardV8Tags`（不含 `ear fins` 与裸 `whale`），其中 `claude` 设 `cardLoraWeight: 0`（因 `claude_girl` 旧 LoRA 与原设黑束腰存在偏差，0-LoRA 配合原设三视图已在实测中 100% 精准）。

- [x] **Step 4: 运行单测与 prompt 校验**

Run: `node --test test/characters.test.ts && npm run prompts`
Expected: PASS。

- [x] **Step 5: 提交**

```bash
git1 add src/paths.ts src/tools/characters.ts src/tools/tags/ai-girls.json test/characters.test.ts
git1 commit -m "feat(characters): 增加角色卡元数据字段并修正鲸鱼娘裸词"
```

---

### Task 3: 实现角色卡资产加载器、安全校验与 LoRA 去重解析（`character-cards.ts`）

**Depends on:** `Task 2`

**Files:**
- Create: `src/tools/draw/character-cards.ts`
- Test: `test/draw-character-cards.test.ts`

**Interfaces:**
- Consumes: `DRAW_CARDS_ROOT` (`src/paths.ts`), `CHARACTERS` / `DEFAULT_CARD_LORA_WEIGHT` / `MAX_CARD_LORA_WEIGHT` (`src/tools/characters.ts`), `DrawLoraRef` (`src/tools/draw/backends/types.ts`)
- Produces (`src/tools/draw/character-cards.ts`):
  - `export const MAX_CARD_CHARACTERS = 3`
  - `export const REQUIRED_STYLE_ANCHORS = ["01", "02", "03"] as const`
  - `export interface DiskAsset { readonly id: string; readonly absPath: string; readonly ext: "png" | "jpg"; readonly sha256: string; readonly bytes: Buffer }`
  - `export interface AvailableCardEntry { readonly entry: CharacterEntry; readonly cardPath: string; readonly cardExt: "png" | "jpg" }`
  - `export interface AvailableCardCatalog { readonly ready: boolean; readonly cards: readonly AvailableCardEntry[]; readonly byKey: ReadonlyMap<string, AvailableCardEntry>; readonly styleAnchors: readonly { readonly id: string; readonly absPath: string; readonly ext: "png" | "jpg" }[] }`
  - `export interface ResolvedCardBundle { readonly keys: readonly string[]; readonly characterAssets: readonly DiskAsset[]; readonly styleAssets: readonly DiskAsset[]; readonly cardLoras: readonly DrawLoraRef[]; readonly cardV8Tags: readonly string[] }`
  - `export function loadAvailableCharacterCards(cardsRoot?: string, entries?: readonly CharacterEntry[]): AvailableCardCatalog`
  - `export function formatCardCatalogForDrawer(catalog: AvailableCardCatalog): string`
  - `export function resolveCardBundle(keys: readonly string[], catalog: AvailableCardCatalog): ResolvedCardBundle`

- [x] **Step 1: 编写失败单测 `test/draw-character-cards.test.ts`**

覆盖：
1. 空目录或缺少任意一张风格锚点（如缺 `02.jpg`）→ `catalog.ready === false`，`formatCardCatalogForDrawer` 返回无可用角色卡说明；
2. 3 张风格锚点齐全 + 放 `deepseek.jpg`、`claude.jpg`、`qwen.jpg` → `catalog.ready === true`，仅列出磁盘实际存在的角色；
3. **安全守卫（Review Focus #2）**：`characters/evil.jpg` 为指向目录外文件的 symlink → 被 `realpathSync` 边界检查拒绝，不出现在 `catalog` 且 `resolveCardBundle` 报错；
4. **重复与超限（Review Focus #3）**：`["deepseek", "deepseek"]` 与 4 个角色均抛错；
5. **LoRA 去重与 `cardLoraWeight: 0`（Review Focus #5）**：`["claude", "deepseek", "qwen"]` 解析后，`claude`（`cardLoraWeight: 0`）不挂 LoRA，`deepseek` 与 `qwen` 共用 `aigrilsV1.0.safetensors` 去重后 `cardLoras` 仅含 1 项 `{ file: "aigrilsV1.0.safetensors", weight: 0.45 }`；
6. **规划后文件被删（Review Focus #4）**：构造 `catalog` 后删除 `deepseek.jpg`，调用 `resolveCardBundle` 抛明确缺失错误（fail-closed）。

- [x] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/draw-character-cards.test.ts`
Expected: FAIL（模块不存在）。

- [x] **Step 3: 实现 `src/tools/draw/character-cards.ts`**

- 先对 `<cardsRoot>/characters` 与 `<cardsRoot>/style-anchors` 取 `realpathSync`（兼容 macOS `/private/var`），用 `lstatSync().isFile()` 直接拒绝符号链接并核验真实路径严格位于各自根目录内且为普通文件（≤ `15 MiB`），同时将 `.jpeg` 统一归一为 `ext: "jpg"`；
- `resolveCardBundle` 读字节时二次复核 `lstatSync().isFile()` + `realpathSync` 边界 + PNG/JPEG 魔数（闭合 TOCTOU），并计算 `sha256`（前 12 位用于确定性上传名）；
- 复用 `resolveEntryLora(entry, { backendId: "anima3.8b-wan", loraFamily: "anima" })`（`src/tools/characters.ts`）解析 Anima LoRA，再用 `entry.cardLoraWeight ?? DEFAULT_CARD_LORA_WEIGHT` 覆写权重并按 `file` 去重取最大权重（跳过 `effectiveWeight === 0`），按顺序收集非空 `cardV8Tags`。

- [x] **Step 4: 运行单测确认 PASS**

Run: `node --test test/draw-character-cards.test.ts`
Expected: PASS。

- [x] **Step 5: 提交**

```bash
git1 add src/tools/draw/character-cards.ts test/draw-character-cards.test.ts
git1 commit -m "feat(draw): 新增角色卡资产安全加载与轻 LoRA 去重解析器"
```

---

### Task 4: 新增 `anima3.8b-wan` 角色卡显式模板（`card.json` / `card-hd.json`）与构图逻辑

**Depends on:** `Task 2` *(disjoint from Task 3; can run after Task 2)*

**Files:**
- Modify: `src/tools/draw/backends/types.ts:34-73`
- Create: `src/tools/draw/backends/anima3.8b-wan/card.json`
- Create: `src/tools/draw/backends/anima3.8b-wan/card-hd.json`
- Modify: `src/tools/draw/backends/anima3.8b-wan/index.ts`
- Modify: `test/draw-workflow-json.test.ts:34-46,200-350`
- Modify: `test/comfyui-setup.test.ts:105-120`
- Modify: `test/draw-backend-wan.test.ts`

**Interfaces:**
- Consumes: `createAnimaLoraNode`, `assertValidAnimaLora`, `escapeInjected`, `normalizeTagForm`, `stripRoleSubjectTags` (`src/tools/draw/backends/anima-primitives.ts`)
- Produces:
  - `DrawCapabilities.characterCards?: boolean`（`anima3.8b-wan` 为 `true`）
  - `DrawBuildRequest.cardRefNames?: readonly string[]`、`DrawBuildRequest.cardLoras?: readonly DrawLoraRef[]`、`DrawBuildRequest.cardPromptTags?: readonly string[]`
  - `anima3.8b-wan/index.ts` 支持角色卡前置独立分支构图（`card.json` / `card-hd.json`）、构图期保留下划线合并 `cardPromptTags`（仅拼入 `"25"`、不进 `"212"` `FaceDetailer`，放行全角触发词如 `aigirls（deepseek）` 不触发 drawer 纯英文硬闸）及启动期全 5 份模板强校验

- [x] **Step 1: 在 `test/draw-backend-wan.test.ts`、`test/draw-workflow-json.test.ts` 与 `test/comfyui-setup.test.ts` 编写失败单测**

覆盖：
1. `test/draw-workflow-json.test.ts`：`expectedJsonFiles` 对 `capabilities.characterCards === true` 的后端要求精确存在 `card.json` 与 `card-hd.json`（总计 `54` 份 JSON 零坏链、零孤儿）；
2. `test/comfyui-setup.test.ts`：扫描正则扩展为 `/^(?:single|multi|card)(?:-fast|-hd)?\.json$/`，更新 `staticWorkflowCount === 54`，并在 `collectRuntimeGraphs()` 纳入角色卡运行时图；
3. `test/draw-backend-wan.test.ts`：
   - 更新 `anima38bWanBackend.capabilities` 的 `deepEqual` 断言含 `characterCards: true`；
   - 传入 `cardRefNames: ["yugang-card-claude-0123456789ab.jpg", "yugang-style-01-abcdef012345.jpg", ...]` 时，选用 `card.json`：无 node `"11"`/`"51"`、`"50"` 直连 `"22"`、`"50".inputs.prompt` 不含 `flat cel-shaded`、`"50".inputs.match_reference_aspect === false`、`"52"`..`"57"` 顺序接入 `reference_image`..`reference_image_6`、`"27"` 锁死 `steps: 40, cfg: 4.0, denoise: 0.40, model: ["101", 0]`、`outputNode === "38"`；
   - `fast: true` + `cardRefNames`：不落入 `SINGLE_FAST_TEMPLATE`、`steps === 30`、`denoise === 0.40`、按 `fitFastBaseSize` 缩放 `"50"`、`outputNode === "38"`；`fast && hd` 抛出异常；
   - `hd: true` + `cardRefNames`：选用 `card-hd.json`（无 `"902"`、保留 `"95"`–`"97"`）；
   - **`3` 个异文件 `cardLoras` + `hd: true` 零撞车断言**：依次写入 `"310"`, `"311"`, `"312"`（`AnimaLoRARemapTagLoader`）串联接 `"101"` 与 `"213"` 及 CLIP `"25"/"26"/"212"/"213"`，且 `"95"` 仍为 `UpscaleModelLoader`、`"96".inputs.upscale_model` 仍指向 `["95", 0]`；权重 `< 0.4` 或 `> 0.6` 或非法文件名抛出异常；
   - `cardPromptTags` 包含 `aigirls（deepseek）, Ely_One` 时，合并到 `"25"` 且下划线与全角括号完整保留，`"212"` `FaceDetailer` 仍仅为 `"detailed eyes, detailed face"`；
   - `mode === "ref"` 与 `cardRefNames` 同传抛出异常；非法 `cardRefNames`（如 `../x.jpg` 或 `> 6` 张）抛出异常；
   - 无 `cardRefNames` 时 `single` / `fast` / `hd` / `ref` 行为 100% 不变（回归守卫）。

- [x] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/draw-backend-wan.test.ts test/draw-workflow-json.test.ts test/comfyui-setup.test.ts`
Expected: 新增断言 FAIL。

- [x] **Step 3: 创建 `card.json` / `card-hd.json` 并更新 `anima3.8b-wan/index.ts`**

- `card.json`：基于 `single.json` 裁剪掉 Stage 1（`"7"`, `"8"`, `"11"`, `"14"`, `"51"`），`"50"` 输出直连 `"22"`，`"50".inputs.prompt` 设为 `"{{LAYOUT_PROMPT}}, detailed Japanese anime illustration, rich cinematic lighting, delicate shading, crisp clean line art, no text, no calligraphy, no watermark"`，`"27"` 设 `model: ["101", 0]`、`steps: 40`、`cfg: 4.0`、`denoise: 0.40`；
- `card-hd.json`：同 `card.json` 去掉 `"902"`（`"101"` 与 `"213"` 直接消费 `"901"`）并追加 `"95"`–`"97"` 纯像素 `1.5×` 接入 `"38"`；
- `anima3.8b-wan/index.ts`：
  - 校验全 5 份模板（`validateAnima38bWanTemplates` + `validateSelfCheck`）；
  - 当 `request.cardRefNames && request.cardRefNames.length > 0` 时，**先于常规 `isFast`/`single` 路径独立分支构图**（拒绝 `mode === "ref"` 与 `isFast && isHd`，固定返回 `outputNode: "38"`, `outputType: "output"`；`isFast` 缩放 `"50"` 并设 `g["27"].inputs.steps = 30`）；
  - 校验 `CARD_NAME_RE = /^yugang-(card|style)-[a-z0-9_-]+-[a-f0-9]{12}\.(png|jpg)$/`、槽位上限 6、串联轻 LoRA 使用 `createAnimaLoraNode(..., "remap")` 与号段 `"310"`..`"312"`（校验 `weight >= 0.4 && weight <= 0.6`）；
  - 合并 `cardPromptTags` 走 `escapeInjected(normalizeTagForm(stripRoleSubjectTags(tag)))`（禁止走 `normalizeAnimaPrompt` 抹除 `_`），仅并入 `g["25"]`，保持 `g["212"]` 为纯 `"detailed eyes, detailed face"`。

- [x] **Step 4: 运行单测确认 PASS**

Run: `node --test test/draw-backend-wan.test.ts test/draw-workflow-json.test.ts test/comfyui-setup.test.ts test/draw-models.test.ts`
Expected: PASS。

- [x] **Step 5: 提交**

```bash
git1 add src/tools/draw/backends/types.ts src/tools/draw/backends/anima3.8b-wan/ test/draw-workflow-json.test.ts test/comfyui-setup.test.ts test/draw-backend-wan.test.ts
git1 commit -m "feat(draw): 为 anima3.8b-wan 新增角色卡单段抛光显式模板与构图分支"
```

---

### Task 5: 贯通 `engine.ts` 内容哈希上传、`prepare.ts`、`cloud-drawer.ts`、`tool.ts` 与 `agents/drawer/`

**Depends on:** `Task 3`, `Task 4`

**Files:**
- Modify: `src/tools/types.ts`
- Modify: `src/tools/draw/engine.ts`
- Modify: `src/tools/draw/prepare.ts`
- Modify: `src/tools/draw/cloud-drawer.ts`
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/draw/messages.json`
- Modify: `agents/drawer/tool.json`
- Modify: `agents/drawer/system.md`
- Modify: `src/prompt/index.ts` *(仅当 `drawer` 加载需要保留 `{{characterCards}}` 占位)*
- Test: `test/cloud-drawer.test.ts`, `test/draw-tool.test.ts`, `test/draw-models.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Consumes: Task 3 (`loadAvailableCharacterCards`, `formatCardCatalogForDrawer`, `resolveCardBundle`), Task 4 (`cardRefNames`, `cardLoras`, `cardPromptTags`, `capabilities.characterCards`)
- Produces:
  - `src/tools/types.ts`: `ToolPackageDeps` 新增可选 `drawCardsRoot?: string`、`drawUploadStaticRef?: typeof uploadStaticRefImage`
  - `src/tools/draw/engine.ts`: `export async function uploadStaticRefImage(baseUrl: string, bytes: Buffer, filename: string, signal?: AbortSignal): Promise<string>`（使用 `comfyUrl(baseUrl)` 归一化 key `${base}::${filename}`、上限 256 条有界 `Map`，失败清缓存）与 `export function evictStaticRefImages(baseUrl: string, filenames: readonly string[]): void`
  - `agents/drawer/tool.json`: 新增可选 `characters: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 }`
  - `cloud-drawer.ts`: `PlanCloudDrawInput` 新增可选 `drawCardsRoot?: string`；按 `backend.capabilities.characterCards` 门控渲染 `{{characterCards}}`；校验 `characters`（仅 `string[]`）与 `ref` 互斥、解析 `ResolvedCardBundle`，映射到 `DrawArgs.cardCharacters` 并剔除传入 `resolveDrawRequest` 的 `characters`（防触发 `prepare.ts` RS 校验与 `draw_fast_scope`），同时在写入 `drawSessions` 的 `argsJson` 时还原键名为 `characters`；`explicitRef` 提示块明确「改图时禁止传 `characters`」
  - `tool.ts`: 单飞锁内通过 `drawUploadStaticRef ?? uploadStaticRefImage` 依次上传 `characterAssets` + `styleAssets` 并传给 `buildDrawGraph`；捕获 `ComfyExecutionFailed` 且 `rejectedBeforeRun === true` 时调用 `evictStaticRefImages` 自愈

- [x] **Step 1: 在 `test/cloud-drawer.test.ts`、`test/draw-tool.test.ts`、`test/draw-models.test.ts` 与 `test/prompts.test.ts` 编写/更新失败单测**

覆盖：
1. `test/draw-models.test.ts` 与 `test/prompts.test.ts`：同步 `agents/drawer/tool.json` 7 参数断言（含 `"characters"`）；
2. `test/cloud-drawer.test.ts`：
   - 磁盘有可用角色卡 + 3 风格锚点且 `anima3.8b-wan` 支持 `characterCards` 时，将角色目录注入 `agents/drawer` systemPrompt，接受 `characters: ["claude", "deepseek"]` 并解析出对应 `cardBundle`（含去重 `cardLoras` 与 `cardV8Tags`），且 `fast: true` + `characters` 正常通过不触发 `draw_fast_scope`，落盘 `drawSessions` 历史保留 `characters` 键名；
   - 拒绝 `characters` 与 `ref` 同传、拒绝非 `string[]`（更新原 RS 对象数组旧测试）、拒绝重复 key、拒绝未知 key、拒绝 `> 3` 个角色，触发 1 次自纠；
   - `explicitRef` 提示块包含改图禁止传 `characters` 的引导（更新 `:157` 断言）；
   - 热切到不支持 `capabilities.characterCards` 的后端或未部署角色卡目录时，隐藏角色卡目录且无角色卡文生图正常通过（向后兼容）；
3. `test/draw-tool.test.ts`：
   - 通过 `drawCardsRoot` + `drawUploadStaticRef` 注入测试角色卡请求在单飞锁内按 `yugang-card-<key>-<sha12>.jpg` / `yugang-style-<id>-<sha12>.jpg` 上传，产出 `card.json` 图含 `reference_image`..`reference_image_N` 与轻 LoRA；
   - 本地 `http.createServer` 实测 `uploadStaticRefImage`：同一文件二次调用命中缓存仅 POST 1 次 `/upload/image`；上传失败自动清缓存可重试；`evictStaticRefImages`（及 `tool.ts` 捕获 `rejectedBeforeRun`）后再次调用会重新 POST。

- [x] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/cloud-drawer.test.ts test/draw-tool.test.ts test/draw-models.test.ts test/prompts.test.ts`
Expected: 新增断言 FAIL。

- [x] **Step 3: 实现端到端接线与提示词更新**

- `src/tools/types.ts`：`ToolPackageDeps` 补充 `drawCardsRoot?: string` 与 `drawUploadStaticRef?: typeof uploadStaticRefImage`；
- `src/tools/draw/engine.ts`：实现 `uploadStaticRefImage`（`overwrite: "true"` + 校验 `CARD_NAME_RE` + 归一化 `comfyUrl(baseUrl)` + 上限 256 条 FIFO 驱逐，catch 时 `delete`）与 `evictStaticRefImages`；
- `src/tools/draw/prepare.ts`：区分 `cardCharacters?: readonly string[]`（与 RS `characters: DrawMultiPartInput[]` 互不冲突，不受 `draw_fast_scope` 拦截），增加 `!backend.capabilities.characterCards` 拒绝 `cardCharacters` 门控，透传 `cardRefNames` / `cardLoras` / `cardPromptTags` 到 `buildDrawGraph`；
- `src/tools/draw/cloud-drawer.ts`：
  - `KNOWN_KEYS` 增加 `"characters"`（仅接受 `string[]`，与 `ref` 互斥；解析后转存 `DrawArgs.cardCharacters` 并从传给 `resolveDrawRequest` 的对象剔除 `characters`，`drawSessions` 落盘还原为 `characters`）；
  - 仅在 `backend.capabilities.characterCards` 为真时加载并渲染 `{{characterCards}}`，否则传空目录提示；
  - `buildUserContent` 的 `explicitRef` 提示块明确「填 `ref` 改图时（含改上一张角色卡图）禁止传 `characters`」；
  - 将 `resolveCardBundle` 挂入 `CloudDrawPlanResult`，保持 `assertPureEnglishTags` 仅校验 drawer 原始英文 `prompt`，避免 `cardV8Tags` 中的全角触发词（`aigirls（deepseek）`）触发误拦截；
- `src/tools/draw/tool.ts`：单飞锁内通过 `deps.drawUploadStaticRef ?? uploadStaticRefImage` 上传 `cardBundle.characterAssets` + `cardBundle.styleAssets` 并透传 `cardRefNames` / `cardLoras` / `cardPromptTags`；捕获 `ComfyExecutionFailed` 且 `rejectedBeforeRun` 时调用 `evictStaticRefImages` 自愈；
- `agents/drawer/tool.json`、`agents/drawer/system.md`、`src/tools/draw/messages.json`：补齐 schema、双轨角色卡写词守则（含跨轮改图禁传 `characters`）与报错回执（确保新增的每条 `messages.json` key 均在 `src/` 以字面量 `messages["<key>"]` 消费，通过 `test/prompts.test.ts` 死文案守卫）。

- [x] **Step 4: 运行全量测试与 prompt 守卫**

Run: `npm run prompts && npm test`
Expected: 全量 PASS，零报错。

- [x] **Step 5: 提交**

```bash
git1 add src/tools/types.ts src/tools/draw/ agents/drawer/ src/prompt/ test/
git1 commit -m "feat(draw): 接通主鱼角色卡规划、静态参考图缓存上传与轻 LoRA 渲染"
```

---

### Task 6: 编写 `lmy414/ai-chan-sheets` 角色卡自动裁切同步脚本并更新清单与维护契约

**Depends on:** `Task 1`, `Task 5`

**Files:**
- Create: `scripts/draw-cards/sync-ai-chan-sheets.ts`
- Modify: `scripts/comfyui/manifest.json`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: `DRAW_CARDS_ROOT` (`src/paths.ts`), `sharp`
- Produces: 可重复运行的 CLI `node scripts/draw-cards/sync-ai-chan-sheets.ts --source <dir> [--only deepseek,claude]`，把 `lmy414/ai-chan-sheets` 三视图自动去框去字裁切为纯白 16:9（长边 `1600px`，JPEG q=92）原子落盘至 `<DRAW_CARDS_ROOT>/characters/<key>.jpg`

- [x] **Step 1: 实现 `scripts/draw-cards/sync-ai-chan-sheets.ts`**

- 使用 `DRAW_CARDS_ROOT` 派生输出目录（不硬编码路径）；
- 复用已验证的三列最大非白区间检测 + `sharp` 分步 `extract → trim → resize → composite(1600×900 纯白底)` 逻辑，支持 `--source <local-clone-dir>` 与 `--dry-run` 校验；
- 写盘走同目录临时文件 + `renameSync` 原子替换，防止在线同步时被运行中的 `fish` 读到半截文件；
- 对已存在的非 AI 娘手工卡（如 `elysia.jpg`）不做破坏性清理。

- [x] **Step 2: 更新 `scripts/comfyui/manifest.json` 与 `AGENTS.md`**

- `scripts/comfyui/manifest.json` 的 `yugangNodes.sha` 更新为 Task 1 提交的 SHA；
- `AGENTS.md §6` 同步更新 `anima3.8b-wan` 的角色卡单段抛光模式、`54` 份显式 JSON 数量与 `<DATA_HOME>/draw-cards` 说明。

- [x] **Step 3: 运行全量验证**

Run: `npx tsc --noEmit && npm run prompts && npm test`
Expected: 全绿零错。

- [x] **Step 4: 提交**

```bash
git1 add scripts/draw-cards/sync-ai-chan-sheets.ts scripts/comfyui/manifest.json AGENTS.md docs/plans/2026-12-15-wan-v8-character-cards-spec.md docs/plans/2026-12-15-wan-v8-character-cards.md
git1 commit -m "chore(draw): 新增社区角色卡裁切同步脚本并更新清单与维护文档"
```

---

## Plan Review Record (Stage ①)

- **Reviewer:** `swarm carbon`（`gemini-4-carbon-high`，独立只读审查，2026-12-15）
- **全部已合入修订**：
  - **Critical 1–4**：动态 LoRA 节点号段改为 `"310"`..`"312"` 消除 `card-hd.json` `"95"` `UpscaleModelLoader` 撞车；`cardLoraWeight` 合法值收口为 `0 || [0.4, 0.6]` 并统一为 `AnimaLoRARemapTagLoader`；`cloud-drawer.ts` 映射 `cardCharacters` 剥离 `characters` 规避 `prepare.ts` `draw_fast_scope`/RS 校验，`anima3.8b-wan/index.ts` 角色卡分支前置独立构图；修正测试文件名并补全 `comfyui-setup`/`draw-models`/`prompts`/`cloud-drawer`/`draw-backend-wan` 强守卫测试更新与死文案约束。
  - **Suggestion 1–5**：`cardPromptTags` 改走 `escapeInjected(normalizeTagForm(stripRoleSubjectTags))` 保下划线且不注入 `"212"`；新增 `drawCardsRoot`/`drawUploadStaticRef` 依赖注入；`character-cards.ts` 增加 macOS `/private/var` `realpathSync` + `lstatSync` + TOCTOU 二次魔数校验 + `.jpeg` 归一；`uploadStaticRefImage` 归一化 `comfyUrl`、限 256 条并增加 `evictStaticRefImages` 自愈；补齐跨轮 `ref` 禁传 `characters` 提示与 `capabilities.characterCards` 能力门控。
  - **Minor 1–3**：同步修复 `deepseek_winter` 裸 `whale` 词；统一字段名并复用 `resolveEntryLora`；注明 `python3.12` 验证命令与裁切脚本原子 `renameSync` 写盘。

## Execution & Deployment Notes (Post-Merge)

1. 本计划中 **Task 1（`yugang-comfyui-nodes`）** 与 **Task 2→3 / Task 2→4（`yugang`）** 文件所有权完全互斥，具备并行条件；但因 `yugang` 内任务耦合较紧密且仅 5 个任务，推荐 **串行执行**（或先完成 Task 1 后串行跑完 `yugang` Task 2–6）。
2. 全部分支验收通过并合并后，按以下顺序上线：
   - 同步 `yugang-comfyui-nodes` 到 `ubuntu-5090d` 并重启 ComfyUI（同时 `draw-stack.sh start` 恢复 Magnitude）；
   - 在 `macmini` 制备 `var/draw-cards/characters/*.jpg`（首批 AI 娘 + 爱莉希雅）及 3 张干净无闪电 V8 风格锚点 `var/draw-cards/style-anchors/{01,02,03}.jpg`；
   - 运行 `.agents/skills/ops/scripts/fish.sh deploy` 完成上线并做单角/双角/无角 3 路端到端抽检。
