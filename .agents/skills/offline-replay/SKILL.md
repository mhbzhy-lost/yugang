---
name: yugang-offline-replay
description: Use when running production-parity offline replays of 鱼缸 (src/index.ts in isolated sandbox) with declarative per-tool mock/real policies, historical chatlog style replays, or offline /chat-draw verification. 触发词：离线回放、offline replay、回放测试、模拟线上回放、chat-draw 离线测、工具 mock/real、npm run replay、itbed。
---

# 鱼缸统一离线回放（`npm run replay`）

唯一线上对等离线回放入口：`scripts/itbed/replay.ts`（`npm run replay`）。
每次回放都在隔离的 `<sandbox>/runtime` 中启动**真实的 `src/index.ts`** 进程，连向本地 `faux/napcat.ts`（零真实 QQ 流量、零仓库 `var/` 污染），所有功能（`/chat-draw`、`/切换人格`、私聊、白名单群等）一律通过注入真实入站 OneBot 消息触发，无场景开关 hack。

## 常用命令

### 1. 消息流场景回放

```bash
npm run replay -- <scenario.json>
npm run replay -- scripts/itbed/scenarios/chat-draw-toggle.json
npm run replay -- <scenario.json> --model faux|real|<provider>/<model> \
  --tool-default real|mock --mock-tools <csv> --real-tools <csv> \
  --faux-draw --keep-sandbox --timeout-ms 300000
```

### 2. `/chat-draw` 离线端到端验证

```bash
# 真模型 + 本地画图 faux 侧车（faux/local-draw-llm.ts + faux/comfyui.ts）
npm run replay -- scripts/itbed/scenarios-real/chat-draw.json --faux-draw

# 真模型 + 5090 D 真实画图透传
npm run replay -- scripts/itbed/scenarios-real/chat-draw.json \
  --comfy-url http://127.0.0.1:8188 --local-draw-llm-url http://127.0.0.1:8080
```

### 3. 历史原话簿风格回放

```bash
npm run replay -- chatlog --input <chatlog.jsonl|dir> --persona <名> [--beats 15] [--out report.md]
npm run style:replay -- --input <path> --persona <名> --dry-run
```

默认策略为 `--tool-default mock --real-tools say_words,say_media,say_meme,react`（传 `--media-root` 时自动追加 `look`，并仅拷贝被引图片至 sandbox 私有 `assets/`，绝不软链或修改源媒体目录）。

### 4. 确定性回归测试

```bash
npm run itbed:self-test
npm run itbed:all
npm run itbed:smoke
```

## 证据文件与边界说明

- `outbound.jsonl`：faux NapCat 捕获的完整出站动作（含 `send_group_msg` / `send_private_msg` / `set_msg_emoji_like`）。
- `tool-calls.jsonl`：**仅记录主鱼工具面**的调用轨迹（`tool` / `mode` / `ok` / 脱敏后 `argsSummary` 与 `resultSummary`）；子代理内部工具不出现在此文件中。
- `logs/fish.log`：真实 `src/index.ts` 日志。
- Token 与等效费用汇总：读取 sandbox `var/usage` 与 `scripts/cost.ts` 单价表计算。

## 安全与隔离红线

- **Fail-closed**：回放钩子与 `127.0.0.1` Bearer 鉴权控制面仅在 `YUGANG_REPLAY=1` 且 `YUGANG_CONTAINER !== "1"` 时激活；生产容器内设 `YUGANG_REPLAY=1` 直接拒启。
- **时钟边界**：`/clock` 仅覆盖 `roundNow` / `engage` / `style-hint`；`FishOptions.now`、drain、remind 与用量落账均保持真实 `Date.now()`。
- **凭据隔离**：绝不复制 `.env` 或 `config/auth.json` 内容进 sandbox（真模型模式仅软链 `auth.json` 并拷贝 `models.json`）；启动器显式清空宿主泄漏的 `COMFYUI_URL` / `LOCAL_DRAW_LLM_URL` / `RENDERER_URL` / `SANDBOX_URL` / `BROWSER_*`。
- **禁止修改真实媒体目录**：`--media-root` 仅单向拷贝被引文件进 sandbox 私有目录。
