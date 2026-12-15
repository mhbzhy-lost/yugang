# Wan 2.7 + DeltaMix 3.8B V8 ComfyUI 原生混合画图管线 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将云端 Wan 2.7 打底收口进 ComfyUI 自定义节点 `YugangDashScopeImage`，在单一 WYSIWYG workflow JSON 中完成「Wan 2.7 构图打底 → DeltaMix 3.8B V8 (`denoise=0.75`) 精修」，并将鱼缸主鱼 `draw` 工具收口为唯一的双轨提示词（`layout_prompt` + `prompt`）混合管线，同时保持 `/draw`、`/draw-direct`、`draw_remote` 与现有 10 个本地底模完全不受影响。

**Architecture:** 跨两仓协作——(1) 在 `yugang-comfyui-nodes` 新增独立节点包 `nodes/yugang_cloud_image/`（零密钥入图、1K 精确比例换算、受控重定向 SSRF 防护、支持可选 `reference_image` 与 `match_reference_aspect`）；(2) 在 `yugang` 新增第 11 个独立后端 `src/tools/draw/backends/anima3.8b-wan/`（`loraFamily: "anima-wan"`，`noRetryOnExecError: true`，3 份显式 0-LoRA JSON + 薄动态注入器），将 `agents/drawer/` + `cloud-drawer.ts` 收口为锁定 `anima3.8b-wan` 的双轨规划器，并用 `CONFIGURABLE_DRAW_BACKEND_IDS` 保持 `fish.config.json` `drawBackend` 语义纯净。

**Tech Stack:** Python 3.12 (`requests` / `Pillow` / `numpy` / `torch` / `unittest`) + TypeScript / Node.js 22 (`node:test`) + ComfyUI API Workflow JSON。

**Spec:** [docs/plans/2026-12-10-wan-v8-comfyui-hybrid-spec.md](file:///Users/leshi.zhy/yugang/docs/plans/2026-12-10-wan-v8-comfyui-hybrid-spec.md)

## Independent Plan Review Record

- **Reviewer:** `plan-reviewer` (`claude-opus-5-5-high`, read-only)
- **Resolved findings (applied to Spec & Plan):**
  - **C1 / S1 / S2 / S3 / M1 / M2**：节点 `width`/`height` 上限提升至 `2560`；`anima3.8b-wan` `ratioSizes["9:19.5"] = [896, 1936]`（全 8 档 16 对齐且 `max * 2.1 <= 4096`）；`match_reference_aspect=True` 按入参 `width * height` 为像素预算（保 `fast+ref` ~1MP）、比例钳制 `[0.25, 4.0]`、16 对齐、长边 ≤ 1936；直查表容差 `<= 1.5%`，单测用真正非标比例 `1000x1300`。
  - **C2**：`ComfyExecutionFailed` 新增 `rejectedBeforeRun` 标志（仅 `POST /prompt` 4xx 为 `true`），`DrawBackend` 新增 `noRetryOnExecError?: boolean`（`anima3.8b-wan` 置 `true`），`tool.ts` 在执行期失败/作业消失时保持 `state.submitted = true`，杜绝同轮二次 POST Wan。
  - **C3**：`ids.ts` 导出 `CONFIGURABLE_DRAW_BACKEND_IDS`（10 个独立本地底模，排除 `anima3.8b-wan`），`fish-config.ts` 与 `test/draw-config.test.ts` 对齐之，防误配 `drawBackend`。
  - **C4**：将 `yugang` 后端注册与 `agents/drawer/` 收口合入原子全绿提交节奏（Task 2 + Task 3 同支线收口全量 `npm test && npm run typecheck && npm run prompts` 绿灯，绝不留红提交），并补齐 `test/draw-backends.test.ts`、`test/draw-config.test.ts`、`test/comfyui-setup.test.ts`。
  - **S4 / S5 / S6 / S8 / S9 / M3–M6 / M7 / M8 / M9**：统一 `prompt` 与 `layout_prompt` 上限 2000 字；显式禁止 `anima3.8b-wan` 自动补 `1girl, solo, `；节点 `POST`/`GET` 禁隐式重定向并逐跳校验白名单与非私网 IP；每次 `buildGraph` 随机化节点 `"50"` `seed`；`anima3.8b-wan` 声明 `extraModelFileFields` 并忽略无 `lora` 的纯 `role`；新增 `src/tools/draw/messages.json` 的 `draw_layout_prompt`；`drawSessions` 字符预算提到 `12000`；更新 `cloud-drawer.ts:122` 与 `test/prompts.test.ts:234`、`test/tags.test.ts`（RS 四向与 LoRA 断言改指 `agents/local-draw/`）；`manifest.json` `dirs` 尾部追加、`requiredClassTypes` 字母序；Spec 明确 `ref` 改图数据出境与 `.secrets.json` 权限告警。
- **Intentionally deferred:**
  - **S7（ComfyUI 8188 监听收紧与每日配额）**：5090D 局域网需保留 ComfyUI Web UI 访问，暂不改动 `manifest.json` 启动参数，后续按需作为独立运维加固项处理。
  - **M8（`doctor` 检查 5090D 副本轮换漂移）**：归入后续运维增强，不阻塞一期上线。

## Global Constraints

- Stage 1 重绘强度锁定 `denoise = 0.75`（`single.json` / `single-hd.json` 30 步，`single-fast.json` 26 步；`cfg = 4.5`、`dpmpp_2m` / `sgm_uniform`）；Stage 2a `denoise = 0.32`（16 步，≤ 0.40）；FaceDetailer `denoise = 0.34`（16 步，≤ 0.38，面积 `<4%`）。
- 密钥零泄露：DashScope API key 严禁写入 workflow JSON、节点 widget、PNG 元数据、仓库模板或日志/异常消息，只在 5090D 节点执行期现读环境变量或 `0600` 凭据文件。
- 鱼缸主鱼 `draw` 唯一管线锁定为 `anima3.8b-wan`（model key `"Wan + DeltaMix 3.8B V8"`，**不加任何别名**）；`/draw`（`agents/local-draw/`）、`/draw-direct`、`draw_remote`、`qwen_draw` 与原 10 个底模保持原有契约不变。
- 一期不做角色 LoRA、画风 LoRA、三视图角色卡、ControlNet 或手部局部修复；`anima3.8b-wan` 保持 0-LoRA 静态基线与 `modes.multi = false`，**严禁**对 `prompt` 自动补 `1girl, solo, ` 前缀。
- 严守 `AGENTS.md` 契约：一模型一独立管线、后端目录间零互相 import、禁止 `createAnimaFamilyBackend`、`anima-primitives.ts` 不含采样参数或模板默认词、修改代码必跑 `npm test`、修改 prompt/工具文案必跑 `npm run prompts`；Git 优先 `git1`，提交格式 `type(scope): 中文祈使句`（≤50 字，无句号，无 AI 署名）。

## Review Focus

1. **`DRAW_MODELS_BY_FILE` 同文件名覆盖风险**：`resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")` 必须继续返回 `"DeltaMix 3.8B V8"`（`anima3.8b`）而非被后项覆盖。（钉死于 Task 2）
2. **主鱼 `planCloudDraw` 误输出旧多模/LoRA 键、漏填 `layout_prompt` 或执行期报错二次 POST**：旧键必须被剥离且始终强绑定 `anima3.8b-wan`；缺 `layout_prompt` 走自纠；`ComfyExecutionFailed(rejectedBeforeRun=false)` 绝不复位 `state.submitted`（防同轮重 POST Wan），仅 4xx `rejectedBeforeRun=true` 复位。（钉死于 Task 2）
3. **`ref` 改图比例失真、超长边爆 4096、路径注入与 `fast+ref` 像素预算**：`anima3.8b-wan` `ref` 校验 `refInputName` 正则，连 `"52" -> "50".reference_image` 且置 `match_reference_aspect = true`；节点按传入 `width*height` 为预算、钳制比例 `[0.25, 4.0]`、16 对齐且长边 ≤ 1936；非 `ref` 全 8 档 `ratioSizes` 也满足 `<= 1936` 且在节点 `[256, 2560]` 范围内。（钉死于 Task 1 & Task 2）
4. **节点 SSRF（含 302 重定向）、密钥回显泄漏与不重 POST**：非白名单 `base_url`、内网 IP、非 `https://` 或跨白名单 302 重定向下载 URL 一律拒绝；上游错误正文回显 key 必脱敏；5xx 仅 POST 1 次。（钉死于 Task 1）
5. **`/draw`、`/draw-direct` 与 `fish.config.json` `drawBackend` 隔离防泄漏**：`buildAnimaCatalogVars()` 不含 `Wan + DeltaMix 3.8B V8`；`animaOnly: true` 遇 `anima3.8b-wan` 自动安全回落 `anima3.8b`；`fish-config.ts` `checkDrawBackend("anima3.8b-wan")` 拒绝。（钉死于 Task 2）

---

### Task 1: `yugang-comfyui-nodes` 新增 `yugang_cloud_image` 节点包与离线单测

**Depends on:** `none` *(独立仓库 `git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git`，与 `yugang` 仓完全无文件重叠，可与 Task 2 并行实施)*

**Files:**
- Create: `/Users/leshi.zhy/yugang-comfyui-nodes/nodes/yugang_cloud_image/__init__.py`
- Create: `/Users/leshi.zhy/yugang-comfyui-nodes/nodes/yugang_cloud_image/dashscope_image.py`
- Modify: `/Users/leshi.zhy/yugang-comfyui-nodes/README.md`
- Test: `/Users/leshi.zhy/yugang-comfyui-nodes/tests/test_cloud_image.py`

**Interfaces:**
- Consumes: DashScope 原生多模态生图 HTTP 协议 `POST ${base_url}/api/v1/services/aigc/multimodal-generation/generation`（Spec §2.1）。
- Produces:
  - ComfyUI 节点类 `YugangDashScopeImage`（`NODE_CLASS_MAPPINGS["YugangDashScopeImage"]`），入参 `(model, prompt, width, height, seed, match_reference_aspect, base_url, timeout_sec, reference_image=None)`（`width`/`height` 范围 `256..2560`），出参 `(IMAGE,)`（`[1, out_h, out_w, 3]` float32 tensor）；
  - 纯函数 `compute_target_and_wan_size(width, height, ref_size, match_reference_aspect)`、`resolve_api_key(...)`、`validate_base_url(...)`、`validate_download_url(...)`。

- [ ] **Step 1: 准备独立仓库工作分支**

Clone `git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git` 到 `/Users/leshi.zhy/yugang-comfyui-nodes`（若已存在则 `git1 fetch origin`），基于 `origin/main` 建分支 `feat/cloud-image-node`，跑基线单测：
Run: `python3 -m unittest discover -s tests -v`
Expected: 现有 `test_apply_patch.py` 全绿。

- [ ] **Step 2: 编写 `tests/test_cloud_image.py` 失败单测**

用 Python `unittest` + 标准库 `http.server.ThreadingHTTPServer`（配合 `YUGANG_DASHSCOPE_ALLOW_TEST_URL=1`，无 `torch` 环境走 numpy/fake tensor 适配，有 `torch` 测真实 tensor）覆盖：
1. `test_size_mapping_1k_ratios`: `1248x1664 -> wan 1080*1440 / out 1248x1664`、`1664x1248 -> wan 1440*1080 / out 1664x1248`、`1904x1072 -> wan 1920*1080 / out 1904x1072`（验证 1.5% 模糊容差）、`896x1936 -> wan 960*2080 / out 896x1936`；真正非标比例 `1000x1300`（10:13，不命中查表）满足 `1280*1280 <= wan_w*wan_h <= 1440*1440` 且 16 对齐。
2. `test_match_reference_aspect_and_clamps`:
   - 满分辨 `single+ref`：`width=1248, height=1664, ref_size=(1600, 900), match_reference_aspect=True` → `out_w > out_h`、16 对齐、`out_w <= 1936`、像素积接近 `1248*1664`；
   - 快速 `fast+ref`：`width=864, height=1152, ref_size=(1600, 900), match_reference_aspect=True` → 像素积接近 `864*1152`（~1MP 而非 2MP）；
   - 极端细长参考图 `ref_size=(400, 3000)`（比例 1:7.5 超出 `[0.25, 4.0]`）→ `wan_w/wan_h` 被钳制在 `[0.25, 4.0]` 且 `out_h <= 1936`（`1936 * 2.1 <= 4096`）。
3. `test_api_key_resolution_and_redaction`: 依次验证 `YUGANG_DASHSCOPE_API_KEY` > `DASHSCOPE_TOKEN_PLAN_API_KEY` > `YUGANG_COMFYUI_SECRETS_FILE` JSON（支持 `qwen-token-plan-cn.api_key` 与 `dashscope_api_key`）；缺失时抛 `RuntimeError`；上游返回 401/500 且响应体原样回显 key 时，异常消息绝不含密钥明文。
4. `test_ssrf_and_redirect_blocking`: `http://169.254.169.254`、`file:///etc/passwd`、`https://evil.example.com` 被 `validate_base_url` 拒绝；含 `/compatible-mode/v1` 尾缀的合法 `base_url` 自动剥离；下载链接返回 302 跳转到非白名单/内网地址 `http://169.254.169.254/latest` 时被直接拒绝（不跟随非法跳转）；POST 返回 302 时同样拒绝（`allow_redirects=False`）。
5. `test_end_to_end_mock_generation_and_non_retry`:
   - 无参考图时校验请求体含 `model`、`parameters.watermark=False`、`parameters.size` 且输出图像 tensor 为 `[1, height, width, 3]` float32 `[0.0, 1.0]`；
   - 带 `reference_image` + `match_reference_aspect=True` 时 `content[0]` 为 `{"image": "data:image/png;base64,..."}` 且输出尺寸匹配参考图比例；
   - 上游返回 500 时 `call_count == 1`（绝不重试）；
   - `INPUT_TYPES()` 中 `required`/`optional` 不含 `api_key`，且 `width`/`height` `max >= 2560`。

- [ ] **Step 3: 运行单测确认 RED**

Run: `python3 -m unittest tests/test_cloud_image.py -v`
Expected: FAIL (`ModuleNotFoundError`)。

- [ ] **Step 4: 实现 `nodes/yugang_cloud_image/dashscope_image.py` 与 `__init__.py`**

严格按 Spec §2.1 实现（无新增外部依赖，仅用标准库 + `requests`/`PIL`/`numpy`/`torch`；当环境未安装 `torch` 时降级返回兼容 numpy 数组供无 GPU 单测，生产 ComfyUI 环境必返 `torch.Tensor`），并更新 `README.md`。

- [ ] **Step 5: 运行全量单测确认 GREEN 并提交**

Run: `python3 -m unittest discover -s tests -v`
Expected: 全部测试 PASS（0 failures / 0 errors）。

```bash
git1 add nodes/yugang_cloud_image tests/test_cloud_image.py README.md
git1 commit -m "feat(cloud-image): 新增百炼 Wan 2.7 ComfyUI 原生生图节点"
```
输出并记录 40 位 SHA（`git1 rev-parse HEAD`）。

---

### Task 2: `yugang` 后端 `anima3.8b-wan`、双轨提示词、主鱼 `draw` 收口与全量测试绿灯

**Depends on:** `none` *(在 `yugang` 独立工作区/分支与 Task 1 并行实施；Task 3 合入后回填 Task 1 真实 40 位 SHA)*

**Files:**
- Modify: `src/tools/draw/backends/anima-primitives.ts`（新增 `LAYOUT_PROMPT_SLOT`、`renderLayoutPromptTemplate`）
- Modify: `src/tools/draw/backends/types.ts`（`DrawBuildRequest.layoutPrompt?: string`、`DrawBackend.noRetryOnExecError?: boolean`）
- Modify: `src/tools/draw/engine.ts`（`ComfyExecutionFailed` 新增 `readonly rejectedBeforeRun: boolean`，仅 HTTP 4xx 拒收为 `true`）
- Modify: `src/tools/draw/tool.ts`（`noRetryOnExecError` 守护不复位 `state.submitted`；`drawSessions` 字符预算提到 `12000`）
- Modify: `src/tools/draw/prepare.ts`（`DrawArgs.layout_prompt?: string`、`ResolvedDrawRequest.layoutPrompt?: string`、`validateDrawArgs` 校验 `layout_prompt` 与 `maxPromptLength`、`buildDrawGraph` 透传 `layoutPrompt`）
- Modify: `src/tools/draw/messages.json`（新增 `draw_layout_prompt` 文案 key）
- Modify: `src/tools/draw/backends/ids.ts`（`DRAW_BACKEND_IDS` 追加 `"anima3.8b-wan"`，导出 `CONFIGURABLE_DRAW_BACKEND_IDS` 排除 `"anima3.8b-wan"`）
- Modify: `src/fish-config.ts`（`checkDrawBackend` 改用 `CONFIGURABLE_DRAW_BACKEND_IDS`）
- Modify: `src/tools/draw/models.ts`（追加 `"Wan + DeltaMix 3.8B V8"`，无别名；`DRAW_MODELS_BY_FILE` 首项优先）
- Modify: `src/tools/draw/backends/registry.ts`（按 `DRAW_BACKEND_IDS` 同序注册 `anima38bWanBackend`）
- Create: `src/tools/draw/backends/anima3.8b-wan/single-fast.json`
- Create: `src/tools/draw/backends/anima3.8b-wan/single.json`
- Create: `src/tools/draw/backends/anima3.8b-wan/single-hd.json`
- Create: `src/tools/draw/backends/anima3.8b-wan/index.ts`
- Modify: `agents/drawer/tool.json`
- Modify: `agents/drawer/system.md`
- Modify: `src/tools/draw/cloud-drawer.ts`
- Modify: `src/tools/draw/TOOL.md`
- Modify: `src/tools/draw/schema.json`
- Modify: `src/prompt/index.ts`（仅同步 `drawer` 字段注释）
- Modify: `scripts/comfyui/manifest.json`（`yugangNodes.dirs` 尾部追加 `"yugang_cloud_image"`、`requiredClassTypes` 字母序追加 `"YugangDashScopeImage"`；`yugangNodes.sha` 在 Task 3 集成时填 Task 1 最终 SHA）
- Modify: `scripts/comfyui/README.md`、`AGENTS.md`
- Create: `test/draw-backend-wan.test.ts`
- Modify: `test/draw-models.test.ts`、`test/draw-workflow-json.test.ts`、`test/draw-backends.test.ts`、`test/draw-config.test.ts`、`test/cloud-drawer.test.ts`、`test/draw-tool.test.ts`、`test/prompts.test.ts`、`test/tags.test.ts`、`test/comfyui-setup.test.ts`

**Interfaces:**
- Consumes: Spec §2.1–§2.4 锁定的 `YugangDashScopeImage` 节点名与字段签名。
- Produces:
  - `LAYOUT_PROMPT_SLOT = "{{LAYOUT_PROMPT}}"`、`renderLayoutPromptTemplate(template: string, layoutPrompt: string): string`
  - `CONFIGURABLE_DRAW_BACKEND_IDS`（10 个独立本地底模 ID）
  - `anima38bWanBackend: DrawBackend`（`id: "anima3.8b-wan"`, `loraFamily: "anima-wan"`, `noRetryOnExecError: true`, `extraModelFileFields: { UltralyticsDetectorProvider: ["model_name"] }`）
  - `MAIN_DRAW_BACKEND_ID = "anima3.8b-wan"`、`MAIN_DRAW_MODEL_KEY = "Wan + DeltaMix 3.8B V8"`（`cloud-drawer.ts`）
  - `ComfyExecutionFailed(message, { rejectedBeforeRun?: boolean })`

- [ ] **Step 1: 编写 `test/draw-backend-wan.test.ts` 并更新核心单测确认 RED**

覆盖全部功能与 5 条 Review Focus：
1. `test/draw-backend-wan.test.ts`：
   - `single` / `single-hd` / `fast` / `ref`（含 `fast: true`、`hd: true`）图结构与参数：`g["50"].class_type === "YugangDashScopeImage"`、`g["50"].inputs.model === "wan2.7-image"`、`denoise === 0.75`、`steps === 30`（fast 26）、Stage 2a `16` 步 `0.32`、FaceDetailer `16` 步 `0.34`、SageAttn + FBCache 锁定档位；
   - **S5 防补词守卫**：输入 `"2girls, standing on a cliff"` 或 `"coastal landscape, no humans"` 时，V8 正向提示词**绝不**出现 `1girl, solo`；
   - **S9 随机 seed 守卫**：未传 `seed` 连续调两次 `buildGraph`，节点 `"50"` 的 `seed` 不相同；
   - **C1 / S1 尺寸守卫**：`anima38bWanBackend.ratioSizes` 全 8 档均 16 对齐、落在 `[256, 2560]` 且 `Math.round(Math.max(w, h) * 2.1) <= 4096`；
   - **Review Focus 3（ref 守卫）**：合法 `refInputName` 注入 `g["52"]` (`LoadImage`) 并连 `g["50"].inputs.reference_image = ["52", 0]`、`match_reference_aspect === true`；非法 `refInputName` 抛错；`fast+ref` 按 `fitFastBaseSize` 设置 `"50"` 宽高；
   - **M3 0-LoRA 兼容**：传 `role: { inject: "blue hair" }`（无 `lora`）不报错且不注 LoRA；传 `role.lora` 或 `style` 明确抛错；`mode: "multi"` 明确抛错；
   - **Review Focus 1 & 5**：`resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")?.backendId === "anima3.8b"`、`DRAW_MODEL_ALIASES["Wan + DeltaMix 3.8B V8"] === undefined`、`buildAnimaCatalogVars().models` 不含 `"Wan + DeltaMix 3.8B V8"`、`resolveDrawRequest({ prompt: "1girl" }, { messages: {}, animaOnly: true, drawBackend: () => "anima3.8b-wan" }).backend.id === "anima3.8b"`。
2. `test/draw-tool.test.ts` 新增 **C2 防重 POST 测试**：
   - `anima3.8b-wan` 执行期抛 `new ComfyExecutionFailed("execution failed")`（`rejectedBeforeRun=false`）后，同轮再调 `draw` 必须抛 `draw_uncertain`（`state.submitted` 保持 `true`）；
   - 若抛 `new ComfyExecutionFailed("rejected", { rejectedBeforeRun: true })`（HTTP 4xx 提交前拒收），同轮允许重试（`state.submitted` 复位为 `false`）。
3. `test/draw-config.test.ts`：**C3 守卫**——`CONFIGURABLE_DRAW_BACKEND_IDS` 同步 `config/TOOL.md` 与 `fish.config.example`，且 `checkDrawBackend("anima3.8b-wan").ok === false`。
4. `test/cloud-drawer.test.ts`：**Review Focus 2 守卫**——双轨规划（`layout_prompt` + `prompt`）、2000 字上限（含 1500 字 prompt 通过）、旧键（`model`/`character`/`characters`/`layout`）剥离并始终锁定 `anima3.8b-wan`、缺 `layout_prompt` 触发自纠、`layout_prompt` 允许中文而 `prompt` 保持纯英文硬闸、`ref` 白名单与 `explicitRef` 强覆写（移除旧 `不要传 characters` 提示断言）。
5. 同步更新 `test/draw-models.test.ts`（11 后端、`agents/drawer/tool.json` 6 参数）、`test/draw-workflow-json.test.ts`（54 份 JSON、`{{LAYOUT_PROMPT}}` 静态存在与运行时零泄漏）、`test/draw-backends.test.ts`（11 个 ID 顺序）、`test/prompts.test.ts`（`drawer` 无 `{{models}}` 且含双轨说明，`/draw` & `/draw-direct` 不变）、`test/tags.test.ts`（RS 四向构图断言改对 `agents/local-draw/`，`draw/TOOL.md` 断言同步）、`test/comfyui-setup.test.ts`（54 份 JSON、`yugang_cloud_image`、`YugangDashScopeImage`）。

Run: `node --test test/draw-backend-wan.test.ts test/cloud-drawer.test.ts`
Expected: FAIL（新后端与新接口尚未实现）。

- [ ] **Step 2: 实现后端与引擎层（`anima-primitives.ts`、`types.ts`、`engine.ts`、`tool.ts`、`prepare.ts`、`messages.json`、`ids.ts`、`fish-config.ts`、`models.ts`、`registry.ts`、`backends/anima3.8b-wan/*`）**

严格按 Spec §2.2 与 Global Constraints 实现：
- `anima3.8b-wan/index.ts` 不 import 任何其它后端目录，不使用 `createAnimaFamilyBackend`，不自动补 `1girl, solo, `，启动期校验 3 份 JSON 契约、`denoise === 0.75` 与加速档位。
- `LocalDrawSessionStore` 若需自定义 `maxChars`，给构造函数加可选 `maxChars = 6000` 参数并在 `tool.ts` 传 `12000`（不改变 `local-llm.ts` 默认 6000 行为）。

- [ ] **Step 3: 实现主鱼 `draw` 与云端规划器收口（`agents/drawer/*`、`cloud-drawer.ts`、`src/tools/draw/{TOOL.md, schema.json}`、`src/prompt/index.ts`）以及 `manifest.json` / `AGENTS.md` / `scripts/comfyui/README.md`**

按 Spec §2.3 & §2.4 实现。

- [ ] **Step 4: 全量回归验证 GREEN 并提交**

Run: `npm run typecheck && npm run prompts && npm test`
Expected: `tsc --noEmit` 零报错、`npm run prompts` 零报错、`npm test` 全量 100% PASS（0 failures）。

```bash
git1 status -s
git1 add src/ agents/ scripts/comfyui/ test/ AGENTS.md
git1 commit -m "feat(draw): 新增 Wan+V8 ComfyUI 原生后端并收口主鱼双轨管线"
```

---

### Task 3: 跨仓集成（合并分支、回填 `yugangNodes.sha`、全量复检）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `scripts/comfyui/manifest.json`（将 `yugangNodes.sha` 更新为 Task 1 提交的精确 40 位 SHA）

- [ ] **Step 1: 合并 `yugang` worker 改动到目标工作分支并回填 `yugangNodes.sha`**

将 Task 2 分支合并到当前 `yugang` 特性分支，将 `scripts/comfyui/manifest.json` 的 `yugangNodes.sha` 更新为 Task 1 的精确 40 位 SHA（`git1 -C /Users/leshi.zhy/yugang-comfyui-nodes rev-parse HEAD`），确保 `git status` 干净。

- [ ] **Step 2: 跑全量回归验证并提交 SHA 同步**

Run: `npm run typecheck && npm run prompts && npm test`
Expected: 全量 PASS（0 failures）。

```bash
git1 add scripts/comfyui/manifest.json
git1 commit -m "chore(comfyui): 锁定含 yugang_cloud_image 的节点仓 SHA"
```

---

### Task 4: 独立验收审查（Stage ③ `pi-worker heavy` + `code-review` 插件）

**Depends on:** `Task 3`

- [ ] **Step 1: 由主 Agent 调 `code_review_inventory` 建账切片，派发 `pi-worker` (`tier: "heavy"`, `readOnly: true`) 执行整分支独立代码审查**

覆盖 `yugang` 全量 diff（`BASE..HEAD`）及 `yugang-comfyui-nodes` 新增节点代码，重点核验本计划 5 条 Review Focus 与 `AGENTS.md` 红线。
- Critical / Important 发现 → 做且仅做一次范围收敛修复（RED→GREEN + 全量测试）；
- Minor 发现 → 记入延后清单随最终汇报交付。

---

### Task 5: 5090D 节点部署、独立 Workflow 端到端实测与 macmini 上线（验收绿灯后执行）

**Depends on:** `Task 4`

- [ ] **Step 1: 推送 `yugang-comfyui-nodes` 并在 5090D 部署 `yugang_cloud_image`**

同步更新 `ubuntu-5090d:/home/mhbzhy/comfyui/.yugang-nodes` 并原子拷贝 `nodes/yugang_cloud_image` 至 `/home/mhbzhy/comfyui/ComfyUI/custom_nodes/yugang_cloud_image`。

- [ ] **Step 2: 同步 Token Plan 凭据到 5090D（零明文回显）**

将 `macmini` `~/yugang/config/auth.json` 的 `qwen-token-plan-cn` key 写入 `ubuntu-5090d:/home/mhbzhy/comfyui/.secrets.json`（`chmod 0600`，仅输出字节长度）。

- [ ] **Step 3: 重启 5090D 画图栈并验证独立 ComfyUI Workflow 端到端出图**

1. 运行 `bash /Users/leshi.zhy/yugang/.agents/skills/ops/scripts/draw-stack.sh start`。
2. 核验 `curl -s http://127.0.0.1:8188/object_info/YugangDashScopeImage` 返回合法节点定义且无 `api_key` widget。
3. 读取 `src/tools/draw/backends/anima3.8b-wan/single.json` 替换双轨槽位后直接 `POST` 到 `http://127.0.0.1:8188/prompt`，验证出图成功、耗时 < 90s，发私聊给主人确认。

- [ ] **Step 4: 合并/推送 `yugang` 并部署 `macmini`**

`macmini` 执行 `git pull --ff-only && docker compose up -d --force-recreate fish`，确认 `yugang-fish` `Up (healthy)`。
