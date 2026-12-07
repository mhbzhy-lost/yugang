# ComfyUI 等价可重入一键安装与运维说明

本目录提供鱼缸（yugang）本地画图 ComfyUI 环境的单一声明式锁清单与幂等可重入运维入口：

- `manifest.json`：锁定 ComfyUI 主仓库、8 个外部自定义节点与独立自研节点仓（`mhbzhy-lost/yugang-comfyui-nodes`）的 40 位精确 SHA、PyTorch `cu130` 版本、无损启动参数及全部生产节点/模型/枚举契约。
- `requirements.lock.txt`：由实机通过 `uv pip freeze` 导出的完整 Python 依赖锁文件（`uv pip sync` 精确复现）。
- `setup.sh`：单入口脚本，提供 `install` / `start` / `stop` / `restart` / `verify`。

> 自研自定义节点（`yugang_pose_layout`、`yugang_composition`、`yugang_study_support`）与对 `comfyui-rs-multicharacter-sampler` 的补丁统一托管在独立私有仓库 `git@github.com:mhbzhy-lost/yugang-comfyui-nodes.git`，不存放于 `yugang` 仓库内。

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
# 启动（固定无损基线：--listen 0.0.0.0 --port 8188 --highvram，禁止 --fast 与 --use-sage-attention）
bash scripts/comfyui/setup.sh start --root ~/comfyui --tags-dir /path/to/yugang/src/tools/tags

# 单独验收（离线 + 在线 /system_stats + /object_info 全量节点/模型/LoRA）
bash scripts/comfyui/setup.sh verify --root ~/comfyui --url http://127.0.0.1:8188 --tags-dir /path/to/yugang/src/tools/tags

# 优雅停机 / 重启（等待队列清空）
bash scripts/comfyui/setup.sh stop --root ~/comfyui --wait-idle
bash scripts/comfyui/setup.sh restart --root ~/comfyui --wait-idle
```
