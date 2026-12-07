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
  --models-dir /path/to/models \
  --proxy http://127.0.0.1:7897   # 需要代理时传入；直连省略即可
```

在当前 WSL 主机上复用既有模型目录：

```bash
bash scripts/comfyui/setup.sh install \
  --root ~/comfyui \
  --models-dir /home/mhbzhy/anima-prod/models \
  --models-dir /home/mhbzhy/anima-lab/models \
  --model-path model_patches=/home/mhbzhy/anima-lab/models_patches \
  --proxy http://127.0.0.1:7897
```

> **重要提醒（当前 WSL 主机）**：`~/anima-prod/models`、`~/anima-lab/models`、`~/anima-lab/models_patches` 仍是新环境 `~/comfyui` 的只读模型源，**不可当作旧备份直接删除**。如 Windows 侧存在历史计划任务（开机自启 ComfyUI 或定期清理 `input/yugang-ref-*` / `output/interaction/`），请同步将其指向 `~/comfyui`。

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
