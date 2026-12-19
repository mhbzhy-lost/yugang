# comfy-tuner

手机友好的 ComfyUI 快捷调参 Web 界面与服务。**纯 Python 3.8+ 标准库、零外部依赖、前端零 CDN**，
不依赖鱼缸主进程（`src/`），可独立部署在中继服务器上，经本地回环 `http://127.0.0.1:18188` 调用家中 ComfyUI。

```
scripts/comfy-tuner/
├── server.py            # HTTP 服务 + 工作流构建 + 认证 + 任务追踪 + ComfyUI 图解析器（含纯 stdlib WebSocket 客户端）
├── set_password.py      # 生成 / 重置登录口令（PBKDF2-HMAC-SHA256，原子写 auth.json，0600）
├── index.html           # 单文件前端（原生 HTML/CSS/JS，暗色工作室风格，移动端优先；含 PNG 元数据解析与「最近出图导入」）
├── presets.json         # 鱼缸 /draw 本地底模管线预设（由 export-presets.ts 导出，运行时只读）
├── export-presets.ts    # 从 src/tools/draw/ 确定性导出 presets.json（仅开发/更新时在仓库内运行）
├── test_server.py       # unittest：工作流全组合 + 预设契约 + 认证 + 端到端（内置 mock ComfyUI）
└── comfy-tuner.service  # systemd unit 模板
```

## 鱼缸 `/draw` 管线预设同步

调整 `src/tools/draw/` 底模参数后，在仓库根目录重新导出并校验 `presets.json`：

```bash
node scripts/comfy-tuner/export-presets.ts          # 生成/更新 scripts/comfy-tuner/presets.json
node scripts/comfy-tuner/export-presets.ts --check  # 校验 presets.json 与 src/tools/draw/ 一致
```

独立部署到中继服务器时，运行时只需携带 `server.py`、`index.html`、`presets.json`（以及一次性设口令用的 `set_password.py` 和 `comfy-tuner.service`），无需 `src/` 或 Node.js。`presets.json` 缺失时服务端安全降级为空列表，前端自动隐藏预设栏。

## 部署（中继服务器）

```bash
# 1. 系统用户与目录
sudo useradd --system --home-dir /var/lib/comfy-tuner --shell /usr/sbin/nologin comfy-tuner
sudo install -d -o comfy-tuner -g comfy-tuner -m 0750 /etc/comfy-tuner /var/lib/comfy-tuner
sudo cp -r scripts/comfy-tuner /opt/comfy-tuner && sudo chown -R root:root /opt/comfy-tuner

# 2. 先跑一遍测试（不依赖真实 ComfyUI）
cd /opt/comfy-tuner && sudo -u comfy-tuner python3 -m unittest discover -s . -p 'test_*.py' -v

# 3. 设置登录口令（交互输入两次，不回显；写入后服务热加载，无需重启）
sudo -u comfy-tuner python3 /opt/comfy-tuner/set_password.py
#    或管道：printf '%s\n' '口令' | sudo -u comfy-tuner python3 /opt/comfy-tuner/set_password.py
#    以 root 运行时加 --owner comfy-tuner 移交属主

# 4. ComfyUI 回环入口：在家中机器上建反向隧道，把中继的 127.0.0.1:18188 指到家中 ComfyUI
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -R 127.0.0.1:18188:127.0.0.1:8188 <user>@<relay>
#    建议用 autossh / systemd 用户单元常驻；中继 sshd 不需要开 GatewayPorts（只绑回环）

# 5. 服务
sudo cp /opt/comfy-tuner/comfy-tuner.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now comfy-tuner
sudo journalctl -u comfy-tuner -f
```

手机浏览器访问 `http://<relay>:8189`（安全组放行 8189，或前置 HTTPS 反向代理并设置
`COMFY_TUNER_COOKIE_SECURE=1`）。环境变量与 CLI 参数一一对应：

| 参数 | 环境变量 | 默认 |
| --- | --- | --- |
| `--host` | `COMFY_TUNER_HOST` | `0.0.0.0` |
| `--port` | `COMFY_TUNER_PORT` | `8189` |
| `--comfy-url` | `COMFY_TUNER_COMFY_URL` | `http://127.0.0.1:18188` |
| `--auth-file` | `COMFY_TUNER_AUTH_FILE` | `/etc/comfy-tuner/auth.json` |
| `--data-dir` | `COMFY_TUNER_DATA_DIR` | `/var/lib/comfy-tuner` |
| `--cookie-secure` | `COMFY_TUNER_COOKIE_SECURE=1` | 关 |

## 安全模型（全部 fail closed）

- `auth.json` 缺失 / 无效 → 除 `GET /api/health`、`GET /api/me` 外所有 `/api/*` 返回 `503 auth_not_configured`；
  按 mtime + inode 热加载，改口令无需重启，旧会话随 `cookie_secret` 更换立即失效。
- 口令：PBKDF2-HMAC-SHA256（200000 轮，随机 16 字节 salt），`hmac.compare_digest` 比对。
- 会话：HMAC-SHA256 签名 Cookie `comfy_tuner_session`（`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`），服务端不存会话表。
- 登录防爆破：按来源 IP 滑动窗口，5 分钟内失败 10 次即 `429`（带 `Retry-After`）。
  服务不信任 `X-Forwarded-For`，前置反向代理时所有请求按代理 IP 计数。
- 响应头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`，
  另加 CSP（仅允许同源与内联脚本，前端不加载任何外部资源）。
- 静态只暴露 `GET /`（`index.html`）；`job_id` 必须匹配 `^[a-f0-9-]{8,64}$`，路径含 `..`/`\` 一律 404，且不做 `%` 解码。

## API

| 方法 / 路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/health` | 否 | `200 {"ok": true}` |
| `GET /api/me` | 否 | `{"authenticated", "configured"}` |
| `POST /api/login` | 否 | `{"password"}`；成功下发签名 Cookie；`401` 口令错误、`429` 限流、`503` 未配置 |
| `POST /api/logout` | 是 | 清除 Cookie |
| `GET /api/options` | 是 | 已安装底模 / 采样器 / 调度器 / 超分器（常用项置顶）+ 队列计数 + 默认参数；ComfyUI 不可达 `502 comfy_unreachable` |
| `GET /api/presets` | 是 | 鱼缸 `/draw` 本地底模管线预设（读取同目录 `presets.json`，缺失或非法时安全降级为空列表） |
| `GET /api/status` | 是 | 轻量探活：`{"ok", "queue": {"running", "pending"}}` |
| `POST /api/generate` | 是 | 参数见下；返回 `{"job": {...}}`，`400 invalid_params` / `400 comfy_rejected` / `502` |
| `GET /api/jobs/<job_id>` | 是 | `{id, status, step, max_step, stage, elapsed_s, image_url, width, height, seed, params, error}` |
| `POST /api/interrupt` | 是 | 向 ComfyUI `POST /interrupt` |
| `GET /api/history` | 是 | 最近历史（倒序，最多 60 条） |
| `DELETE /api/history/<job_id>` | 是 | 删除记录与本地缓存图 |
| `GET /api/images/<job_id>.png` | 是 | PNG，`Cache-Control: private, max-age=86400`；`?download=1` 以下载附件返回 |
| `POST /api/parse-graph` | 是 | `{"graph": {...}}`（或 `{"prompt": "<json>"}` / `{"graph_json": "<json>"}`）→ `{params, warnings, summary}`；`400 invalid_graph` / `400 invalid_request` / `413` |
| `GET /api/comfy-history` | 是 | ComfyUI `/history?max_items=20` → `{"items": [{prompt_id, number, source, filename, subfolder, type, preview_url, params, warnings, summary}]}`（按执行编号倒序，只含 output / temp 下扩展名合法的图） |
| `GET /api/comfy-view?filename=&subfolder=&type=` | 是 | 代理 ComfyUI `/view`：`type` 仅 `output` / `temp`，`filename` 单段且仅 png / jpg / jpeg / webp，`subfolder` 仅安全相对子目录；`Cache-Control: private, max-age=3600` |

### 导入图片参数

两个入口共用后端单一权威解析器 `extract_params_from_comfy_graph(graph)`（`server.py`）：

- **导入图片参数**：浏览器本地解析 PNG 的 `tEXt` / `iTXt` / `zTXt` chunk（`DecompressionStream` 解 zTXt），只把几 KB 的 `prompt` JSON 发到
  `POST /api/parse-graph`，零大图上传；支持选图、拖拽 PNG 到页面、Ctrl/⌘+V 粘贴。QQ 保存的图会剥离元数据，此时提示改走「最近出图导入」。
- **最近出图导入**：`GET /api/comfy-history` 列出 ComfyUI 最近 20 条有图历史（涵盖 `/draw` 的 temp 图、主鱼画图与调参台自己的 output 图），
  `source` 标签推断为 `tuner` / `draw-fast` / `draw-single(-hd)` / `draw-multi(-hd)` / `draw-wan(-fast)` / `temp` / `comfy`；点卡片即回填全部参数。
- 解析范围：`UNETLoader.unet_name`、Q35 双编码链（`AnimaQ35V3ClipLoader.clip_format` → `q35_mode`）、主采样器（`KSampler` /
  `KSamplerAdvanced` / `SamplerCustomAdvanced` + `CFGGuider` + `KSamplerSelect` + `BasicScheduler` + `RandomNoise`）的
  steps / cfg / sampler / scheduler / seed、`CLIPTextEncode.text` / `AnimaQ35V3Prompt.prompt` 正负向、`EmptySD3LatentImage` 尺寸、
  `PatchSageAttention` → `sage_attention`、`ModelSamplingAuraFlow` / `ModelSamplingFlux` → `shift`、二阶段 `ImageUpscaleWithModel` +
  `ImageScaleBy`（4x 模型 × 4、2x × 2）或纯 `ImageScaleBy` → `lanczos`、`upscale_steps` / `upscale_denoise`。
  越界值截断到调参台范围；LoRA / FaceDetailer / 参考图 / 二阶段后多余放大等未映射节点逐条写入 `warnings`，绝不静默。

`/api/generate` 参数：`unet_name`、`positive`、`negative`（≤ 8000 字）、`sampler_name`（`er_sde`）、`scheduler`（`beta`）、
`steps`（1–80，35）、`cfg`（1–15，4）、`shift`（空 = 底模原生；0.5–12 时挂 `ModelSamplingAuraFlow`）、
`width` / `height`（256–2560，自动向下对齐到 8）、`seed`（`-1` 随机，返回实际值）、`sage_attention`（默认关）、
`upscaler`（`none` / `lanczos` / 已装超分模型名）、`upscale_factor`（1.0–2.5，1.2）、`upscale_steps`（4–60，24）、
`upscale_denoise`（0.05–0.70，0.38）。

工作流：`1 UNETLoader` → 可选 `901 PatchSageAttention` → 可选 `98 ModelSamplingAuraFlow` → `11 KSampler(denoise=1)` →
`14 VAEDecode` → 可选放大（`21/22/23`）+ `24 VAEEncode` → `27 KSampler` 二次采样 → `28 VAEDecode` → `38 SaveImage`。
CLIP / VAE 按 `unet_name` 自动匹配：默认 Anima 族（`qwen_3_06b_base` + `qwen_image_vae`）、
`qwen_image`（`qwen3vl_8b_int8_convrot` + `qwen_image_2.1_vae_bf16`）、`krea2`（`qwen3vl_4b_fp8_scaled` + `qwen_image_vae`）。

任务追踪：优先纯 stdlib RFC6455 WebSocket（`/ws?clientId=`）拿实时 `progress` / `executing`，断线自动降级为
轮询 `/queue` + `/history/<prompt_id>`；完成后从 `/view` 拉图落盘到 `<data-dir>/images/<job_id>.png`，
`<data-dir>/history.json` 只保留最近 60 条并清理更早的 PNG。

## 已知限制

- 历史缩略图直接复用原图（纯标准库无法高效缩放 PNG），依赖浏览器懒加载与 `max-age=86400` 缓存；「最近出图」预览同理（`max-age=3600`，卡片懒加载）。
- 调参台二阶段沿用一阶段 cfg；导入时若原图二阶段 cfg 不同只在提示里说明，不改变 `/api/generate` 契约。
- `GET /api/comfy-history` 依赖 ComfyUI `/history?max_items=N`；旧版 ComfyUI 忽略该参数返回全量时由服务端截取前 20 条。
- 限流按直连 IP 计数；若前置反向代理，请让代理只监听本机或自行在代理层限流。
- 服务重启后在跑的任务无法续接，重启后统一标记为 `interrupted`（ComfyUI 侧仍会跑完，可在 ComfyUI 输出目录找到）。
