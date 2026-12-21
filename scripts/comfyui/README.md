# ComfyUI 等价可重入一键安装与运维说明

本目录提供鱼缸（yugang）本地画图 ComfyUI 环境的单一声明式锁清单与幂等可重入运维入口：

- `manifest.json`：锁定 ComfyUI 主仓库、8 个外部自定义节点与独立自研节点仓（`mhbzhy-lost/yugang-comfyui-nodes`，含 `yugang_inference_patch` 推理加速节点与 `yugang_cloud_image` 云端打底节点）的 40 位精确 SHA、PyTorch `cu130` 版本、无损启动参数及全部生产节点/模型/枚举契约。
- `requirements.lock.txt`：由实机通过 `uv pip freeze` 导出的完整 Python 依赖锁文件（`uv pip sync` 精确复现）。
- `setup.sh`：单入口脚本，提供 `install` / `start` / `stop` / `restart` / `verify`。

> 自研自定义节点（`yugang_pose_layout`、`yugang_composition`、`yugang_study_support`、`yugang_inference_patch`、`yugang_cloud_image`）与对 `comfyui-rs-multicharacter-sampler` 的补丁统一托管在独立私有仓库 `git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git`，不存放于 `yugang` 仓库内。其中 `yugang_cloud_image`（`YugangDashScopeImage`）仅在 5090D 运行时现读环境变量或 `/home/mhbzhy/comfyui/.secrets.json`（`0600`），严禁将 API key 写入工作流 JSON。

## 换新机器一键复现

### 1. 前置系统包（Ubuntu / WSL2）

```bash
sudo apt update && sudo apt install -y git curl libgl1 libglib2.0-0
```

确保本机具备 NVIDIA 驱动（CUDA 13 兼容，如 5090 驱动 621+）且可拉取私有仓库 `mhbzhy-lost/yugang-comfyui-nodes`（SSH key 或 HTTPS 凭据）。

### 2. 一键安装（可随时重复执行）

```bash
bash scripts/comfyui/setup.sh install \
  --root ~/comfyui \
  --models-dir ~/comfyui/models \
  --proxy http://127.0.0.1:7897   # 需要代理时传入；直连省略即可
```

推荐将全部模型文件统一收口在 `~/comfyui/models/`（含 `diffusion_models/`、`text_encoders/`、`vae/`、`loras/`、`upscale_models/`、`model_patches/`、`ultralytics/bbox/`、`ultralytics/segm/`、`capgen/`、`sams/` 等标准子目录），使整个 ComfyUI 运行时与模型完全自包含于 `~/comfyui/` 内。如需额外挂载其它位置，可重复传入 `--models-dir <dir>` 或 `--model-path <key>=<leaf_dir>`。

> 如需在宿主侧配置自动拉起脚本（例如 `~/.config/comfy-start.sh`），可直接调用 `bash <yugang>/scripts/comfyui/setup.sh start --root ~/comfyui`，避免另行维护一套硬编码的启动参数。

### 3. 启动、验收与重启

```bash
# 启动（固定无损基线：--listen 0.0.0.0 --port 8188，默认 NORMAL_VRAM 动态卸载以兼容同卡共享显存；禁止 --fast 与 --use-sage-attention）
bash scripts/comfyui/setup.sh start --root ~/comfyui --tags-dir /path/to/yugang/src/tools/tags

# 单独验收（离线 + 在线 /system_stats + /object_info 全量节点/模型/LoRA）
bash scripts/comfyui/setup.sh verify --root ~/comfyui --url http://127.0.0.1:8188 --tags-dir /path/to/yugang/src/tools/tags

# 优雅停机 / 重启（等待队列清空）
bash scripts/comfyui/setup.sh stop --root ~/comfyui --wait-idle
bash scripts/comfyui/setup.sh restart --root ~/comfyui --wait-idle
```

### 4. Anima 推理加速节点 `yugang_inference_patch` 与 `sageattention` 依赖

私有仓 `nodes/yugang_inference_patch/`（`__init__.py` + `patch_sage_attention.py` + `patch_anima_fbcache.py`）提供两个**按模型生效**（而非全局启动参数）的推理加速补丁节点，由 `src/tools/draw/backends/anima3.8b/` 与 `anima2b/` 生成的工作流显式挂接；`manifest.json` 以 `yugangNodes.dirs` + `requiredClassTypes`（`PatchSageAttention` / `AnimaFirstBlockCache`）+ `requiredNodeEnums.PatchSageAttention.backend` 锁定契约，`setup.sh install` 实体拷贝、`verify` 离线/在线双层核验。

| 节点 | 作用 | yugang 使用范围 |
| --- | --- | --- |
| `PatchSageAttention`（`backend: "sage"`） | 把该模型的注意力后端切换为 SageAttention2 INT8（权重保持 BF16，1:1 肉眼几乎无损，RTX 5090 D 实测提速约 19%） | Anima V8 全部模式（`single` / `fast` / `ref` / `multi` / 姿态互动）与 Anima 2B 全部模式（`single` / `fast` / `ref`），紧随 `UNETLoader` 之后、LoRA 链之前 |
| `AnimaFirstBlockCache` | Anima（Cosmos MiniTrainDIT）首块残差跳步缓存，BF16 无损权重，对画质有肉眼可见的轻微影响 | 仅 `fast` 模式（V8 `residual_diff_threshold 0.10`；`start_percent 0.15` / `end_percent 0.90` / `max_consecutive_skips 2`），`single` / 非 `fast` 严禁开启 |

红线：全程保持 `UNETLoader` `weight_dtype: "default"`（BF16），严禁 FP8 与 SageAttention3（FP4，对 Anima 3.8B 画质退化明显）；默认以无损 `NORMAL_VRAM`（不加 `--highvram`）启动，允许与同卡常驻推理进程（如 Magnitude）安全共享显存，**不得**开启全局 `--use-sage-attention`（`launch.forbiddenFlags` 已拦截），加速只允许经上述节点按模型注入。

`sageattention` 当前不在 `requirements.lock.txt` 内（已在 `manifest.json` 的 `pipPolicy.sageAttentionRepo` / `sageAttentionSha` 锁定 `thu-ml/SageAttention@68de3797d163b89d28f9a38026c3b7313f6940d2`），需在实机单独处理：

1. 在实机（RTX 5090 D，CUDA 13 / PyTorch `cu130`）的 `~/comfyui/.venv` 内编译安装 SageAttention 2.x（INT8 内核，依赖 lock 已含的 `triton`；实机已装 `sageattention==2.2.0`）。
2. **安装后必须同步导出 lock**：`uv pip freeze --python ~/comfyui/.venv/bin/python > scripts/comfyui/requirements.lock.txt` 并提交回本仓库。否则 `setup.sh install` 的 `uv pip sync requirements.lock.txt` 会把 sageattention 当作多余包卸载，`verify-offline` 也会报 `venv freeze differs from lockfile`。禁止在本机臆造 lock 条目，版本号只能来自实机 `uv pip freeze`。
3. 缺少 sageattention 时 `PatchSageAttention` 不报错，只在 ComfyUI 日志中 `logging.warning` 并回退 PyTorch SDPA（出图正常但无提速）；`setup.sh verify` 的离线阶段会对 venv 做 import 探测并以 `WARN: sageattention ...` 提示（仅告警，不改变退出码）。

更新节点时的注意事项：`PatchSageAttention` 依赖 ComfyUI 内部 API `comfy.ldm.modules.attention.get_attention_function`（当前锁定 `v0.44.0`），`AnimaFirstBlockCache` 依赖 Cosmos MiniTrainDIT 的 `blocks` / `t_embedder` / `final_layer` 结构，两者仅在实机验证通过后才能更新 `comfyui.sha` 与节点源码；向私有仓 `nodes/` 新增目录或修改节点后，必须把私有仓新 commit 的 40 位 SHA 回填到 `manifest.json` 的 `yugangNodes.sha`，否则 `setup.sh install` 会在同步 `.yugang-nodes` 后因 `Missing yugang node source directory` 中止。
