# ComfyUI 等价可重入一键安装与环境收口实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 建立一套声明式锁清单 + 完整依赖锁文件 + 幂等可重入的一键安装/启停/验收脚本入口（`scripts/comfyui/`）与独立自研节点仓库（`mhbzhy-lost/yugang-comfyui-nodes`），并在当前 WSL 上于全新干净目录 `~/comfyui` 完成 8189 真图验收、二次重入验证与 8188 生产切换，同时完整保留旧 `~/anima-lab` 与 `~/anima-prod` 目录作为模型源与回滚备份。

**Architecture:** 严格职责分离——`yugang` 仓库仅存放声明式锁清单（`scripts/comfyui/manifest.json`）、冻结依赖锁文件（`scripts/comfyui/requirements.lock.txt`）、幂等可重入安装/运维入口（`scripts/comfyui/setup.sh` + 纯标准库辅助脚本 `scripts/comfyui/lib/manifest_tool.py`）与一致性守卫单测（`test/comfyui-setup.test.ts`）；全部自研节点（`yugang_pose_layout`、`yugang_composition`、`yugang_study_support`）与对 `comfyui-rs-multicharacter-sampler` 的补丁统一托管在独立私有 Git 仓库 `mhbzhy-lost/yugang-comfyui-nodes` 中，由 `manifest.json` 按 40 位 SHA 精确锁定。新环境采用单一干净目录 `<root>/{ComfyUI,.venv,.yugang-nodes,logs}`，以 `uv` 管理单一 Python 3.12 虚拟环境（`torch 2.11.0+cu130` + `comfy_kitchen` 原生 CUDA 后端 + `--highvram`），通过显式映射生成的 `extra_model_paths.yaml` 只读挂载现有模型目录，彻底消除 `venv` + `PYTHONPATH=pydeps` 与 `anima-lab`/`anima-prod` 双目录分裂历史债。

**Tech Stack:** Bash（`set -euo pipefail`，`--help`/`--dry-run` 兼容 macOS bash 3.2）、Python 3.12（`uv`、`torch 2.11.0+cu130`、`requirements.lock.txt`）、Node.js ≥ 22.13（`node --test` 原生 TS 守卫单测）、Git / GitHub CLI（`gh`）、ComfyUI `v0.44.0`。

**Spec:** 本对话已确认的需求与盘点结论（A1：安装脚本进 `yugang`，自研节点与 RS 补丁放独立 Git 仓库；A2：在当前 WSL 用 `~/comfyui` 全新跑通并切换 `8188` 生产服务，复用现有模型目录并保留 `~/anima-lab` / `~/anima-prod` 备份不删）。

## Global Constraints

- `yugang` 仓库内**严禁**存放任何自研 ComfyUI 节点源码或对第三方节点的补丁文件；完成独立仓库 `mhbzhy-lost/yugang-comfyui-nodes` 迁移后，在独立 commit 中清理 `yugang` 仓库内旧的 3 个历史文件（`scripts/comfy-nodes/yugang_pose_layout.py`、`scripts/comfy-rs-remap-patch.py`、`scripts/comfy-scene-canvas-patch.py`，已核实全仓零代码/测试引用），并将守卫测试范围覆盖 `scripts/` 全目录。
- 全部 Git 依赖（ComfyUI 主体、8 个外部插件、1 个自研节点仓）在 `manifest.json` 中**必须锁定 40 位完整 commit SHA**，clone 目标目录一律按条目 `name`（例如 `comfyui-rs-multicharacter-sampler`，不按上游仓库名）。
- Python 依赖全量可复现：PyTorch 锁定 `torch==2.11.0+cu130`、`torchvision==0.26.0+cu130`、`torchaudio==2.11.0+cu130`；WSL 首次装通并过 `uv pip check` 后导出 `scripts/comfyui/requirements.lock.txt`（含精确 `sam2@<sha>` 与全部传递依赖），后续装机统一走 `uv pip sync`。
- ComfyUI 启动参数固定无损配置 `--listen 0.0.0.0 --port 8188 --highvram`，**严禁**开启 `--use-sage-attention` 与任何 `--fast` 标志（无论带值或裸 `--fast`）；`start` 的 `--extra-args` 同样拒绝禁用参数。
- 彻底废弃 `PYTHONPATH=pydeps` 双层依赖模式；`setup.sh` 所有子命令执行前显式 `unset PYTHONPATH`，全部 Python 依赖均位于 `<root>/.venv`。
- 自研节点 `yugang_composition`、`yugang_pose_layout`、`yugang_study_support` 必须以**实体目录原子同步拷贝**（先拷入临时目录再替换，严禁软链）部署到 `<root>/ComfyUI/custom_nodes/`，确保 `yugang_composition/rs_runtime.py` 中 `Path(__file__).resolve().parent.parent / 'comfyui-rs-multicharacter-sampler'` 寻址正确。
- 生产切换采用 **8189 先行真图验收 → 临时关闭 `drawEnabled` 排空队列 → 切换 8188 → 恢复 `drawEnabled`** 流程，切换前留存旧进程 `cmdline`/`environ` 与回滚命令，且完整保留 `~/anima-lab` 与 `~/anima-prod` 不删不改。
- `yugang` 仓库测试统一使用 `src/paths.ts` 的 `REPO_ROOT` 与 `npm test`（`node --test "test/*.test.ts"`）；Git 优先使用 `git1`（回退 `git`）；提交信息遵循中文祈使句规范、禁止 AI 署名。

## Review Focus

1. **软链导致 `rs_runtime.py` 寻址失效**：`yugang_composition/rs_runtime.py` 通过 `Path(__file__).resolve().parent.parent / 'comfyui-rs-multicharacter-sampler'` 兜底加载 RS 包；若自研节点以 symlink 挂入 `custom_nodes/`，`.resolve()` 会跳回 `.yugang-nodes/nodes/` 导致运行时报错。`setup.sh` 必须实体原子拷贝，`verify --offline` 必须检测并拒绝 symlink（单测用假 root 覆盖）。
2. **`ultralytics_bbox` / `capgen` / `loras` 模型键漏映射**：`FaceDetailer` 加载 `bbox/face_yolov8m.pt` 依赖 `extra_model_paths.yaml` 的 `ultralytics_bbox` 键；`Krea2AnimeCapgen` 依赖 `capgen` 键；`requireGraphLoras` 校验 `LoraLoader` 下拉列表中的角色/风格 LoRA。必须采用显式映射表 + `--model-path <key>=<dir>`，并在 `verify` 中按类调用 `/object_info/<class>` 核对全部底模、CLIP、VAE、upscaler、`bbox/face_yolov8m.pt` 及 `src/tools/tags/*.json` LoRA。
3. **第三方插件依赖污染 `torch+cu130`、`opencv` 与 `sam2`**：所有 `requirements.txt` 必须在同一次 `uv` 解析中配合 constraints（钉死 `torch`/`torchvision`/`torchaudio` 为 `cu130`、`sam2` 锁 SHA 且设 `SAM2_BUILD_CUDA=0` + `--no-build-isolation-package sam2`、钉死 `opencv-python` 与 `opencv-python-headless` 同版本并在装完后 `--reinstall-package opencv-python-headless` + 验证 `import cv2`），完成后 `uv pip check` 并冻结为 `requirements.lock.txt`。
4. **重入脏工作区误报、`.venv` 误清空与补丁顺序依赖**：运行时产生的 untracked 文件（`impact-pack.ini`、`__pycache__` 等）不应触发脏工作区拦截（仅以 `git diff --quiet HEAD` 判定已跟踪变更）；`.venv/bin/python` 已是 3.12 时跳过 `uv venv`；必须先同步 `.yugang-nodes` 再同步外部插件（由系统 `python3` 调 `apply.py --check`），服务运行中拒绝 `install`（除非 `--allow-running`）。
5. **代理回环与端口误判**：传 `--proxy` 时自动把 `127.0.0.1,localhost,::1` 并入 `NO_PROXY`，`manifest_tool.py` 访问本机地址显式使用 `ProxyHandler({})`；SSH 设 `BatchMode=yes -o ConnectTimeout=10`、`GIT_TERMINAL_PROMPT=0`；`start` 启动前必须校验端口空闲并以绝对路径 `<root>/ComfyUI/main.py` 启动，轮询 `/system_stats` 时断言 `argv[0]` 以 `<root>` 开头且目标 PID 存活。

---

### Task 1: 建立独立自研节点与 RS 补丁仓库 `mhbzhy-lost/yugang-comfyui-nodes`

**Depends on:** `none`

**Files:**
- Create (in new private repo `mhbzhy-lost/yugang-comfyui-nodes`):
  - `.gitignore`（忽略 `__pycache__/`、`*.pyc`、`.DS_Store`）
  - `README.md`
  - `nodes/yugang_pose_layout/__init__.py`
  - `nodes/yugang_composition/__init__.py`
  - `nodes/yugang_composition/geometry.py`
  - `nodes/yugang_composition/rs_runtime.py`
  - `nodes/yugang_composition/scene_img2img.py`
  - `nodes/yugang_composition/scene_project.py`
  - `nodes/yugang_study_support/__init__.py`
  - `nodes/yugang_study_support/study_metadata.py`
  - `nodes/yugang_study_support/LICENSE`
  - `patches/comfyui-rs-multicharacter-sampler/yugang_rs_img2img.py`
  - `patches/comfyui-rs-multicharacter-sampler/apply.py`
  - `tests/fixtures/rs_v1_1_3/{regional_lora.py,nodes.py,__init__.py}`（从上游 `721d57ab98e80dc6854d4f49758bc9c456bb925c` 提取的真实原始文件夹具）
  - `tests/test_apply_patch.py`

**Interfaces:**
- Consumes: WSL 当前线上 8188 进程实际加载的 custom_nodes 目录（先从 `/proc/<pid>/{cwd,cmdline,environ}` 动态确认 `--base-directory /home/mhbzhy/anima-prod`，并与 `~/anima-lab/ComfyUI/custom_nodes` 两侧做 diff 核对，以线上实载版本为准）。
- Produces:
  - 远端私有 Git 仓库 `git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git`（HTTPS `https://github.com/mhbzhy-lost/yugang-comfyui-nodes.git`）及其精确 40 位 commit SHA。
  - 仅依赖 Python 3 标准库的 CLI：`python3 patches/comfyui-rs-multicharacter-sampler/apply.py <rs_node_dir> [--check]`
    - 无 `--check`：规范化行尾为 `\n`，幂等打齐全部 3 处定制（1. `regional_lora.py` 的 `_yugang_remap_blocks` 补丁；2. `nodes.py` 的 `_initial_latent` 与 `_sample_latent(..., noise_mask=None, denoise=1.)` 补丁；3. 同步 `yugang_rs_img2img.py` 并在 `__init__.py` 注册 `YugangRSMaskedImg2Img`）；写盘前在内存中用 `compile(..., 'exec')` 校验语法（不调 `py_compile` 避免生成 `__pycache__`，也不在 RS 仓库内生成 `.pre-*` 备份文件）；全部通过后原子写盘，返回退出码 `0`；锚点不唯一或缺失返回退出码 `2` 且不修改任何文件。
    - 带 `--check`：只读核验 3 处代码补丁 marker/代码块与 `yugang_rs_img2img.py` 字节内容一致，全部一致返回 `0`，任一缺失、半补丁或内容漂移返回 `1`。

- [ ] **Step 1: 从 WSL 线上实载目录核实并导出自研节点与 RS 补丁源码**

先现查 WSL 运行中的 ComfyUI PID，读取 `/proc/<pid>/{cwd,cmdline,environ}` 确认实际加载路径为 `/home/mhbzhy/anima-prod/custom_nodes`，并对 `anima-prod` 与 `anima-lab` 两侧同名自研节点做 diff 确认差异；导出 3 个自研节点有效文件与 `yugang_rs_img2img.py`（排除 `__pycache__`、`*.pre-*`、`*.before-*`）；同时将 WSL 的 `comfyui-rs-multicharacter-sampler` 与上游 `raspie10032/ComfyUI_RS_MultiCharacter_Sampler@721d57ab98e80dc6854d4f49758bc9c456bb925c` 做整目录 `diff -rq`（忽略 CRLF、`__pycache__`、`*.pre-*`），确认无这 3 处之外的隐藏定制（若发现额外差异一并纳入 `apply.py`）。

- [ ] **Step 2: 准备上游 `v1.1.3` 真实夹具并编写失败单测 `tests/test_apply_patch.py`**

测试覆盖：
1. `test_apply_idempotent_and_check_passes`：在上游 `721d57ab` 真实夹具副本上首次运行 `apply.py` 退出 `0`、`--check` 退出 `0`、不产生 `__pycache__` 或 `.pre-*` 文件；二次运行仍退出 `0` 且三文件字节不变；
2. `test_check_fails_on_unpatched_and_half_patched`：未打补丁与仅打了其中 1 处（半补丁状态）时 `--check` 均返回 `1`；在半补丁目录上重跑 `apply.py` 可补齐剩余部分并返回 `0`；
3. `test_check_fails_on_yugang_rs_img2img_drift`：篡改目标目录中 `yugang_rs_img2img.py` 任意字节后 `--check` 返回 `1`，重跑 `apply.py` 恢复一致并返回 `0`；
4. `test_crlf_and_missing_anchor_fail_closed`：夹具转 CRLF 后仍能正常打补丁；破坏锚点后退出 `2` 且原文件零改动。

- [ ] **Step 3: 运行单测确认红灯**

Run: `python3 -m unittest discover -s tests -v`
Expected: FAIL（`apply.py` 尚未实现）

- [ ] **Step 4: 实现 `apply.py`、`.gitignore` 与 `README.md`**

按 Interfaces 实现内存 `compile()` 校验、原子写入与 `--check` 全项核对。

- [ ] **Step 5: 运行单测确认全绿**

Run: `python3 -m unittest discover -s tests -v`
Expected: PASS（全部用例通过）

- [ ] **Step 6: 校验 `gh auth status`，创建私有仓库 `mhbzhy-lost/yugang-comfyui-nodes` 并推送首个 commit，记录精确 40 位 SHA**

Run:
```bash
gh auth status
git1 init -b main
git1 add .
git1 commit -m "feat: 初始化鱼缸 ComfyUI 自研节点与 RS 补丁仓库"
gh repo create mhbzhy-lost/yugang-comfyui-nodes --private --source=. --remote=origin --push
git1 rev-parse HEAD
```
Expected: 推送成功并输出 40 位 `YUGANG_NODES_SHA`。

---

### Task 2: 在 `yugang` 仓库创建声明式锁清单 `scripts/comfyui/manifest.json`、清理旧补丁脚本并建立全图一致性守卫单测

**Depends on:** `Task 1`（需要 `YUGANG_NODES_SHA`）

**Files:**
- Create: `scripts/comfyui/manifest.json`
- Create: `test/comfyui-setup.test.ts`
- Delete (独立 commit，用户确认后执行): `scripts/comfy-nodes/yugang_pose_layout.py`、`scripts/comfy-rs-remap-patch.py`、`scripts/comfy-scene-canvas-patch.py`

**Interfaces:**
- Consumes:
  - `src/paths.ts`（`REPO_ROOT`）
  - `src/tools/draw/models.ts`（`DRAW_MODELS`）、`src/tools/draw/backends/index.ts`（全部 8 个后端 `buildGraph`）、`src/tools/qwen_draw/comfy.ts`（`makeQwenGraph`）、`src/tools/characters.ts` 与 `src/tools/tags/*.json`（全部 LoRA 文件名）
  - Task 1 产出的 `YUGANG_NODES_SHA`
- Produces:
  - `scripts/comfyui/manifest.json` 固定 Schema：
    - `schemaVersion`: `1`
    - `python`: `{ "version": "3.12" }`
    - `uv`: `{ "version": "<WSL 实测 uv 版本>" }`
    - `pytorch`: `{ "indexUrl": "https://download.pytorch.org/whl/cu130", "cudaTag": "cu130", "packages": ["torch==2.11.0+cu130", "torchvision==0.26.0+cu130", "torchaudio==2.11.0+cu130"] }`
    - `lockFile`: `"requirements.lock.txt"`
    - `pipPolicy`: `{ "sam2Repo": "https://github.com/facebookresearch/sam2.git", "sam2Sha": "<精确 40 位 SHA>", "opencvPreference": "opencv-python-headless", "noBuildIsolationPackages": ["sam2"] }`
    - `comfyui`: `{ "repo": "https://github.com/Comfy-Org/ComfyUI.git", "tag": "v0.44.0", "sha": "2c75dc1b379a59e0880619d029607af5169a62ef" }`
    - `launch`: `{ "listen": "0.0.0.0", "port": 8188, "args": ["--highvram"], "forbiddenFlags": ["--use-sage-attention", "--fast", "fp16_accumulation", "cublas_ops"] }`
    - `modelSubdirMap`: 显式确定性目录映射表（将标准名与旧兼容名明确映射到 ComfyUI `extra_model_paths.yaml` 键）：
      - `diffusion_models` / `Stable-diffusion` → `diffusion_models`
      - `checkpoints` / `Stable-diffusion` → `checkpoints`
      - `text_encoders` / `text_encoder` → `text_encoders`
      - `vae` / `VAE` → `vae`
      - `loras` / `Lora` → `loras`
      - `controlnet` / `ControlNet` → `controlnet`
      - `upscale_models` / `ESRGAN` → `upscale_models`
      - `model_patches` → `model_patches`
      - `ultralytics/bbox` → `ultralytics_bbox`
      - `ultralytics/segm` → `ultralytics_segm`
      - `capgen` → `capgen`
    - `customNodes`: 8 个外部插件精确 40 位 SHA（clone 目录名一律取 `name`，不调用各插件 `install.py`）：
      - `ComfyUI-Anima-Remap` @ `ad6a2c4af587b434f452932a0b1cb67199dcbdc5`
      - `ComfyUI-Impact-Pack` @ `eace4a9059908330936c6514f35f5e0c84935394`（`requirements: "requirements.txt"`）
      - `ComfyUI-Impact-Subpack` @ `50c7b71a6a224734cc9b21963c6d1926816a97f1`（`requirements: "requirements.txt"`）
      - `ComfyUI-Krea2-Anime-Capgen` @ `9f070fc75ef70eb014b0013344ffa2e3d9138c52`
      - `HaDeS-Anima-Suite` @ `3c0a60363fab44828270128f6180e9066342c904`
      - `RES4LYF` @ `cb2c312d979b3ab4aaca97a3b70f892f4be554f4`（`requirements: "requirements.txt"`）
      - `comfyui-autocomplete-plus-plus-plus` @ `b3f316c5cf2e2c1c7cbf2b51e2a875c784f2144f`（`optional: true`）
      - `comfyui-rs-multicharacter-sampler` @ `721d57ab98e80dc6854d4f49758bc9c456bb925c`（`patchedBy: "patches/comfyui-rs-multicharacter-sampler/apply.py"`）
    - `yugangNodes`: `{ "repo": "git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git", "httpsRepo": "https://github.com/mhbzhy-lost/yugang-comfyui-nodes.git", "sha": "<YUGANG_NODES_SHA>", "dirs": ["yugang_pose_layout", "yugang_composition", "yugang_study_support"] }`
    - `requiredClassTypes`: 生产工作流真实生成的**全部** `class_type`（含全部内置节点、`TextEncodeQwenImage21`、`RSMultiCharacterInteraction` 与全部 16+ 自定义节点，由单测直接调 `buildGraph` + `makeQwenGraph` 守卫）
    - `requiredNodeEnums`: `{ "CLIPLoader": { "type": ["stable_diffusion", "krea2", "qwen_image"] }, "KSampler": { "sampler_name": ["dpmpp_2m", "er_sde", "euler_ancestral", "euler"], "scheduler": ["sgm_uniform", "simple", "normal"] } }`（按真实构图收集的所有采样器/调度器精确对齐）
    - `requiredModels`: 按节点映射核验的固定模型清单（`UNETLoader.unet_name`、`CLIPLoader.clip_name`、`VAELoader.vae_name`、`UpscaleModelLoader.model_name`、`UltralyticsDetectorProvider.model_name` 含 `"bbox/face_yolov8m.pt"`）

- [ ] **Step 1: 编写失败单测 `test/comfyui-setup.test.ts`（通过真实 `buildGraph` + `makeQwenGraph` 校验零漂移）**

断言覆盖：
1. `manifest.json` 合法性：所有 SHA 为 40 位小写 hex；`comfyui-rs-multicharacter-sampler` 条目 `name` 严格等于 `"comfyui-rs-multicharacter-sampler"`；`pytorch` 锁 `cu130`；`launch.args` 含 `--highvram` 且不含任何 `forbiddenFlags`（含裸 `--fast`）；
2. **动态构图守卫**：遍历 `DRAW_MODELS` 全部 8 个后端，按各后端 `capabilities` 调用 `buildGraph`（覆盖 `single`/`fast`/`ref`/`multi` × `hd` × `role`/`style`）以及 `makeQwenGraph`（`fast: false/true`），提取生成的**全部** `class_type`、全部模型文件名（`unet_name`/`clip_name`/`vae_name`/`model_name`）、全部 `CLIPLoader.type` / `sampler_name` / `scheduler`，断言全部被 `manifest.json` 覆盖；
3. **无自研节点/补丁残留守卫**：扫描 `scripts/` 全目录（`REPO_ROOT/scripts`），断言不存在 `NODE_CLASS_MAPPINGS`、`_yugang_remap_blocks` 或补丁 marker（在 Step 5 清理完旧 3 个文件后变绿）。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/comfyui-setup.test.ts`
Expected: FAIL（`scripts/comfyui/manifest.json` 尚未创建）

- [ ] **Step 3: 编写 `scripts/comfyui/manifest.json`**

先查询当前 WSL `uv --version` 与 `sam2` 上游最新稳定 SHA 填入 `manifest.json`，再补齐精确 `requiredClassTypes`、`requiredNodeEnums`、`requiredModels`、`modelSubdirMap` 与全部 SHA。

- [ ] **Step 4: 清理旧 3 个历史补丁/节点文件（单独 commit，满足 A1 单一事实源约束）**

```bash
git1 rm scripts/comfy-nodes/yugang_pose_layout.py scripts/comfy-rs-remap-patch.py scripts/comfy-scene-canvas-patch.py
git1 commit -m "chore(draw): 移除已迁入独立仓库的 ComfyUI 节点与补丁脚本"
```

- [ ] **Step 5: 运行单测确认绿灯并提交 manifest 与守卫测试**

Run: `node --test test/comfyui-setup.test.ts`
Expected: PASS

```bash
git1 add scripts/comfyui/manifest.json test/comfyui-setup.test.ts
git1 commit -m "feat(draw): 添加 ComfyUI 环境锁清单与全图一致性守卫测试"
```

---

### Task 3: 实现幂等可重入一键安装、启停与验收入口 `scripts/comfyui/setup.sh` 与 `lib/manifest_tool.py`

**Depends on:** `Task 2`

**Files:**
- Create: `scripts/comfyui/lib/manifest_tool.py`（纯 Python 3 标准库辅助脚本）
- Create: `scripts/comfyui/setup.sh`（可执行 `+x`，`--help`/`--dry-run` 兼容 macOS bash 3.2）
- Create: `scripts/comfyui/README.md`
- Modify: `test/comfyui-setup.test.ts`

**Interfaces:**
- Consumes: `scripts/comfyui/manifest.json`、`scripts/comfyui/requirements.lock.txt`（可选，存在时优先 `uv pip sync`）、`yugang-comfyui-nodes` 的 `apply.py` CLI、`src/tools/tags/*.json`（可选 `--tags-dir` 供 `verify` 核对 LoRA）。
- Produces:
  - `scripts/comfyui/lib/manifest_tool.py` 子命令：
    - `render-extra-paths --manifest <json> [--models-dir <dir>]... [--model-path <key>=<dir>]... --out <yaml>`：按 `manifest.modelSubdirMap` 生成确定性 `extra_model_paths.yaml`（含 `ultralytics_bbox`、`ultralytics_segm`、`capgen`、`model_patches` 等）；若某个 `--models-dir` 一个子目录都未匹配直接报错退出 2；多个目录含同名底模/LoRA 时打印优先级告警；绝不硬编码用户名路径。
    - `fingerprint --manifest <json> --root <dir> [--lock-file <file>] [--skip-optional]`：计算 `manifest.pytorch` + `requirements.lock.txt`（若存在）+ `ComfyUI/requirements.txt` + 所有已装插件及自研节点的 `requirements.txt` 规范化 SHA-256。
    - `check-launch-args --manifest <json> --args ...`：校验启动参数不含任何 `forbiddenFlags`（含裸 `--fast`）。
    - `verify-offline --manifest <json> --root <dir> [--skip-optional]`：校验 `.venv/bin/python` 3.12、`torch==2.11.0+cu130`、`comfy_kitchen` CUDA 后端探测（在子进程中 `import comfy.quant_ops, comfy_kitchen as ck; b = ck.list_backends()["cuda"]; assert b["available"] and not b["disabled"]`）、全部必选仓库 SHA（`--skip-optional` 跳过未装可选插件）、3 个自研节点为实体目录非 symlink、RS 补丁 `apply.py --check` 返回 `0`、以及若存在 `requirements.lock.txt` 则比对 `uv pip freeze`。
    - `verify-online --manifest <json> --url <http://127.0.0.1:PORT> [--root <dir>] [--tags-dir <dir>] [--allow-missing-models]`：使用 `urllib.request.build_opener(urllib.request.ProxyHandler({}))` 绕过代理访问本机；核对 `/system_stats`（`pytorch_version == 2.11.0+cu130`、含 `--highvram`、无禁用参数、传 `--root` 时断言 `argv[0]` 以 `<root>` 开头）；按类查询 `/object_info/<class>` 核对全部 `requiredClassTypes`、`requiredNodeEnums`、`requiredModels`（含 `bbox/face_yolov8m.pt`）以及若传 `--tags-dir` 则核对 `LoraLoader` 包含全部 `tags/*.json` 登记的 LoRA。
  - `scripts/comfyui/setup.sh <subcommand> [options]`：
    - 公共规范：入口即 `unset PYTHONPATH`；若传 `--proxy <url>` 则导出 `http_proxy`/`https_proxy`/`HTTP_PROXY`/`HTTPS_PROXY` 并将 `127.0.0.1,localhost,::1` 并入 `NO_PROXY`/`no_proxy`；全局设 `GIT_TERMINAL_PROMPT=0` 与 `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=10"`；校验 `shasum -a 256` 回退兼容 macOS。
    - `install [--root ~/comfyui] [--models-dir <dir>]... [--model-path <key>=<dir>]... [--proxy <url>] [--force-deps] [--skip-optional] [--allow-running] [--dry-run]`：
      - 若未传 `--dry-run` 且 `<root>` 已有运行中 ComfyUI 进程，除非传 `--allow-running` 否则拒绝执行；
      - 严格执行顺序：
        1. `ensure_uv`（查 `PATH` 与 `~/.local/bin/uv`，缺失时按 `manifest.uv.version` 指定版本安装或清晰报错）；
        2. 同步 `yugang-comfyui-nodes` 到 `<root>/.yugang-nodes`（自动先试 SSH，失败且允许回退则试 `httpsRepo`，支持 `YUGANG_NODES_REPO` 覆盖；先 clone 到临时目录再 `mv`，已存在时更新 `origin` url，仅以 `git diff --quiet HEAD` 判定跟踪文件脏状态）；
        3. 同步 `ComfyUI` 到 `<root>/ComfyUI` 与 8 个外部插件到 `<root>/ComfyUI/custom_nodes/<name>`（对有 `patchedBy` 的插件先用系统 `python3` 调 `.yugang-nodes/<patchedBy> --check`，通过且 SHA 匹配直接跳过，否则 `git reset --hard <sha> && git clean -fd` 后打补丁；无 `patchedBy` 插件如跟踪文件脏则 fail closed；残缺仓库自动清理重拉）；
        4. 实体原子拷贝 3 个自研节点（先 `cp -a` 到 `.tmp-<dir>` 再替换目标目录，严禁软链）；
        5. 幂等建 venv（若 `<root>/.venv/bin/python` 已存在且版本为 `3.12.*` 则跳过 `uv venv`，否则 `uv venv --clear --python 3.12`）；
        6. 依赖安装（对比 `.install-stamp.json` 指纹，一致且 `torch==2.11.0+cu130` 正常且无 `--force-deps` 直接跳过）：
           - 若存在 `scripts/comfyui/requirements.lock.txt` 且未传 `--re-resolve`：执行 `uv pip sync` + 校验；
           - 否则（首次生成锁文件或 `--re-resolve`）：先装 `torch==2.11.0+cu130 torchvision==0.26.0+cu130 torchaudio==2.11.0+cu130` → 生成 constraints 文件钉死 torch 套件与 `sam2@<sha>` 及统一 opencv 版本 → 在**同一次** `uv pip install` 中合并传入全部 `-r`（`ComfyUI/requirements.txt` 与所有已装插件/自研节点的 `requirements.txt`）并设 `SAM2_BUILD_CUDA=0`、`--no-build-isolation-package sam2` → 执行 `--reinstall-package opencv-python-headless` 并验证 `import cv2` 与 `uv pip check` → 写入 `.install-stamp.json`；
        7. 若传了 `--models-dir` 或 `--model-path`，调用 `manifest_tool.py render-extra-paths` 生成 `<root>/ComfyUI/extra_model_paths.yaml`（未传且已有则保留）；
        8. 调用 `verify --offline` 收口。
    - `start [--root ~/comfyui] [--listen 0.0.0.0] [--port 8188] [--extra-args "..."]`：先用 `manifest_tool.py check-launch-args` 拦截禁用参数；若自身 PID 存活且 `/system_stats` 归属 `<root>` 则报告已运行退出 0；若目标端口被其他进程占用直接报错退出 1；以绝对路径 `setsid nohup <root>/.venv/bin/python <root>/ComfyUI/main.py --listen ... --port ... --highvram ...` 脱离启动，轮询 `/system_stats` 确认 `argv[0]` 以 `<root>` 开头且 PID 存活，最后跑 `verify-online`。
    - `stop [--root ~/comfyui] [--wait-idle]`：读取 `<root>/comfyui.pid` 并核验 `/proc/<pid>/cmdline` 确实属于 `<root>/ComfyUI/main.py`（防 PID 复用误杀）；若 `--wait-idle` 则轮询 `/queue` 清空；向整个进程组发 `SIGTERM`，超时后发 `SIGKILL`，清理 PID 文件。
    - `restart`：`stop` + `start`。
    - `verify [--root ~/comfyui] [--url http://127.0.0.1:8188] [--tags-dir <dir>] [--offline] [--skip-optional] [--allow-missing-models]`。

- [ ] **Step 1: 在 `test/comfyui-setup.test.ts` 中补充针对 `setup.sh` 与 `manifest_tool.py` 的全部失败单测**

测试覆盖（全部离线运行，不依赖网络，macOS 与 Linux 均通过）：
1. `bash -n scripts/comfyui/setup.sh` 语法通过，`setup.sh --help` 输出全部 5 个子命令；
2. `--dry-run` 零副作用测试：在临时 `PATH` 中放入假 `git`/`uv`/`curl`（被调用即 `exit 99`），跑 `setup.sh install --dry-run --root <tmp>` 断言退出 `0` 且 `<tmp>` 保持空目录；
3. `file://` 本地 bare repo 离线同步测试：覆盖干净跳过、跟踪文件脏改 fail closed、untracked 文件不误报、已打补丁跳过、半补丁自动 reset 后重打、残缺 clone 自动删掉重拉、origin URL 变更自动 `set-url`；
4. `render-extra-paths` 测试：验证生成 `ultralytics_bbox`/`ultralytics_segm`/`capgen`/`diffusion_models`/`loras`/`upscale_models`/`model_patches`，验证 `--model-path` 叶子目录显式映射，验证空目录零匹配退出非 0，验证无硬编码 `/home/mhbzhy`；
5. `verify-online` mock HTTP server 测试：全齐通过、禁用 `--fast` / `--use-sage-attention` 失败、缺少任一 `requiredClassTypes`/`requiredNodeEnums`/`requiredModels`/`tags/*.json` LoRA 失败、端口属于其它 root（`argv[0]` 不匹配）失败；
6. `verify-offline` 测试：含 symlink 自研节点的假 root 返回非 0；`comfy_kitchen` CUDA 后端探测逻辑用 mock 模块测试 `disabled=True` 报错、`disabled=False` 通过；
7. `fingerprint` 确定性与变更敏感测试。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/comfyui-setup.test.ts`
Expected: FAIL（`setup.sh` 与 `manifest_tool.py` 尚未创建）

- [ ] **Step 3: 实现 `scripts/comfyui/lib/manifest_tool.py`、`scripts/comfyui/setup.sh` 与 `scripts/comfyui/README.md`**

`README.md` 明确写清：
- 换新机前置系统包（`sudo apt install -y libgl1 libglib2.0-0 git curl`）；
- 一键安装 / 二次重入 / 8189 灰度验收 / 启动 / 停止 / 验收命令示例；
- 当前 WSL 上 `~/anima-prod` 与 `~/anima-lab` 为新环境的模型只读源，**不可当作旧备份直接删除**，以及 Windows 侧如有历史计划任务（开机自启或清理 `input/yugang-ref-*` / `output/interaction/`）需指向 `~/comfyui`。

- [ ] **Step 4: 运行单测与全量 `npm test` 确认绿灯**

Run:
```bash
node --test test/comfyui-setup.test.ts
npm test
```
Expected: 全部单测零失败。

- [ ] **Step 5: Commit**

```bash
git1 add scripts/comfyui/ test/comfyui-setup.test.ts
git1 commit -m "feat(draw): 增加 ComfyUI 等价可重入一键安装与验收脚本"
```

---

### Task 4: 在 WSL 用 `~/comfyui` 实测一键安装、冻结 `requirements.lock.txt`、8189 真图验收并平滑切换 8188 生产服务

**Depends on:** `Task 3`

**Files:**
- Create (in `yugang` repo, exported from verified WSL `.venv`): `scripts/comfyui/requirements.lock.txt`
- Remote (WSL):
  - Create: `~/comfyui/`（全新干净生产安装目录）
  - Preserve untouched: `~/anima-lab/`、`~/anima-prod/`

**Interfaces:**
- Consumes: `scripts/comfyui/{setup.sh,manifest.json,lib/manifest_tool.py}` 与 `mhbzhy-lost/yugang-comfyui-nodes`。
- Produces:
  - 冻结的 `scripts/comfyui/requirements.lock.txt` 提交进 `yugang` 并推送至 `origin/main`；
  - 运行在 `~/comfyui` 上的 `8188` 生产 ComfyUI 实例，通过 4 类真实出图验证、在线 `verify`、二次重入验证与 macmini `18190` 隧道验收。

- [ ] **Step 1: 核验 WSL 拉取私有仓 `mhbzhy-lost/yugang-comfyui-nodes` 能力并同步安装器到 WSL**

测试 WSL 下 `git ls-remote git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git`（不可用时上报并确认凭据方案，不硬编码 token）。

- [ ] **Step 2: 在 WSL 执行首次干净安装到 `~/comfyui`（`home_exec_bg`）并导出冻结 `requirements.lock.txt`**

```bash
bash ~/comfyui-installer/setup.sh install \
  --root ~/comfyui \
  --models-dir /home/mhbzhy/anima-prod/models \
  --models-dir /home/mhbzhy/anima-lab/models \
  --model-path model_patches=/home/mhbzhy/anima-lab/models_patches \
  --proxy http://127.0.0.1:7897
```
装完后运行 `~/comfyui/.venv/bin/python -c 'import cv2, torch, comfy_kitchen'` 与 `uv pip check --python ~/comfyui/.venv/bin/python`，然后用 `uv pip freeze --python ~/comfyui/.venv/bin/python` 导出完整依赖锁文件回写 `yugang` 仓库的 `scripts/comfyui/requirements.lock.txt`，跑 `npm test` 并独立 commit 推送。

- [ ] **Step 3: 同步含 `requirements.lock.txt` 的安装器到 WSL，验证真正的可重入性（二次重跑 `setup.sh install`）**

Expected: 退出码 `0`，`.venv` 不重建、依赖指纹命中跳过重装、全部 Git 仓库与 RS 补丁检查通过，数秒内完成。

- [ ] **Step 4: 在 `8189` 端口启动新实例并执行 4 类真实出图验收**

在 `8189` 端口启动 `~/comfyui`（不影响当前 `8188` 生产进程）：
1. 运行 `setup.sh verify --root ~/comfyui --url http://127.0.0.1:8189 --tags-dir <synced tags>` → 退出码 `0`（确认 `2.11.0+cu130`、`--highvram`、`comfy_kitchen` CUDA 后端、全部节点与枚举、全部模型与 LoRA 可见）；
2. 向 `127.0.0.1:8189` 提交 4 个最小真实出图任务验收（均取有效输出图，无异常）：
   - `anima3.8b` `single`（触发远景小脸 FaceDetailer，验证 `bbox/face_yolov8m.pt` + Impact-Pack）；
   - `anima3.8b` `multi`（RS 双人 + 角色 LoRA，验证 `_yugang_remap_blocks` 跨插件调用 `Anima-Remap` 的 `anima_common`）；
   - `krea2` + `hd`（验证 `Krea2AnimeCapgen` 读取 `capgen` 模型与 `fp8_scaled` 加载）；
   - `qwen_draw` `fast`（验证 `TextEncodeQwenImage21` 与 `qwen_image_2.1_turbo_int8_convrot`）。
3. 4 类全通后停止 `8189` 临时实例。

- [ ] **Step 5: 平滑切换 `8188` 生产服务并记录回滚信息**

1. 现查旧 `8188` 进程 PID，将其 `/proc/<pid>/{cwd,cmdline,environ}` 写入 `~/comfyui/logs/rollback-prev-comfyui.txt` 并生成一键回滚命令；
2. 临时将 macmini 上鱼缸的 `drawEnabled` 设为 `false`（热配置）或等待 `127.0.0.1:8188/queue` 清空且无在途任务；
3. 停止旧 `8188` 进程；
4. 执行 `bash ~/comfyui-installer/setup.sh start --root ~/comfyui --port 8188`；
5. 恢复 macmini `drawEnabled` 为 `true`（如第 2 步关闭过）。

- [ ] **Step 6: 生产最终验收**

1. WSL 执行 `setup.sh verify --root ~/comfyui --url http://127.0.0.1:8188` → 退出码 `0`；
2. macmini 执行 `curl -sf http://127.0.0.1:18190/system_stats` → 确认 `pytorch_version == 2.11.0+cu130`、`argv[0]` 为 `/home/mhbzhy/comfyui/ComfyUI/main.py` 且含 `--highvram`；
3. 核实 `~/anima-lab` 与 `~/anima-prod` 完好保留。

---

## Plan Review Record

- **Independent Plan Reviewer:** `plan-reviewer`（`claude-opus-5-5-high`，Swarm 只读审查，2026-12-07）
- **Findings Applied:** 全部 7 条 Critical（C1–C7）、12 条 Suggestion（S1–S12）与 9 条 Minor（M1–M9）均已修订融入本计划。
  - 注：C7（删除 `yugang` 中既有 3 个旧补丁/节点文件：`scripts/comfy-nodes/yugang_pose_layout.py`、`scripts/comfy-rs-remap-patch.py`、`scripts/comfy-scene-canvas-patch.py`，已核实全仓零代码/测试引用）待用户于阶段②一并确认；其余各项已全部落地计划。
- **Deferred Findings:** 无（Windows 侧计划任务因当前不在家庭 LAN 无法直连，已核实 WSL 侧无 crontab/systemd/rc 自启，并在 README 与 Task 4 验收清单中注明）。
