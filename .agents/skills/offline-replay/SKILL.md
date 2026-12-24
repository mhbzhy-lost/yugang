---
name: yugang-offline-replay
description: Use when running production-parity offline replays of 鱼缸 (src/index.ts in isolated sandbox), authoring or debugging scenario JSON files (steps/inject/expects/toolPolicy/memesDir/imageFromLastOutbound), running historical chatlog style replays, or verifying /chat-draw offline. 触发词：离线回放、offline replay、回放测试、编写回放场景、scenario.json、模拟线上回放、chat-draw 离线测、工具 mock/real、npm run replay、itbed。
---

# 鱼缸统一离线回放（`npm run replay`）

唯一线上对等离线回放入口：`scripts/itbed/replay.ts`（`npm run replay`）。
每次回放都在隔离的 `<sandbox>/runtime` 中启动**真实的 `src/index.ts`** 进程，连向本地 `faux/napcat.ts`（零真实 QQ 流量、零仓库 `var/` 污染），所有功能（`/chat-draw`、`/切换人格`、私聊、白名单群等）一律通过注入真实入站 OneBot 消息触发，无场景开关 hack。

> 编写新场景 JSON 的完整字段契约（`steps` / `inject` / `expects` / `imageFromLastOutbound` / 防假绿写法）见 [references/scenario-authoring.md](references/scenario-authoring.md)。

## 前置条件与环境

- **Node 版本**：需 Node `>=22.13`（如本机默认 PATH 命中旧版 Node，前置 `PATH="/usr/bin:$PATH"`）。
- **真模型模式（`--model real` 或 `<provider>/<model>`）**：本机仓库须具备 gitignored 的 `config/models.json` 与 `config/auth.json`（回放器仅拷贝 `models.json` 并软链 `auth.json`，不修改仓库文件）。
- **假模型模式（`--model faux`，缺省）**：无需 API key，自动拉起本地确定性 `faux/model.ts`。

## 常用命令

### 1. 消息流场景回放（文件或 `stdin`）

```bash
# 运行已有场景文件
npm run replay -- <scenario.json>
npm run replay -- scripts/itbed/scenarios/chat-draw-toggle.json

# 通过 stdin 临时运行（用 "-" 占位，无需落盘文件）
npm run replay -- - --keep-sandbox <<'EOF'
{ "name": "ad_hoc", "model": "real", "steps": [...], "expects": [...] }
EOF

# 常用 CLI 覆盖（CLI 优先于 scenario JSON 同名字段）
npm run replay -- <scenario.json> \
  --model faux|real|<provider>/<model> \
  --tool-default real|mock --mock-tools <csv> --real-tools <csv> \
  --memes-dir <dir> --assets-dir <dir> \
  --faux-draw --comfy-url <url> --local-draw-llm-url <url> \
  --keep-sandbox --sandbox-root <dir> --timeout-ms 300000
```

### 2. `/chat-draw` 离线端到端验证

```bash
# 真模型 + 本地画图 faux 侧车（faux/local-draw-llm.ts + faux/comfyui.ts）
npm run replay -- scripts/itbed/scenarios-real/chat-draw.json --faux-draw --keep-sandbox

# 真模型 + 5090D 真实画图透传（ComfyUI 8188 + Magnitude 8895；loopback 根地址，严禁带 /v1）
# 同时传入两个真实端点且未显式加 --faux-draw 时，自动关闭闲置 faux 画图侧车
npm run replay -- scripts/itbed/scenarios-real/chat-draw.json \
  --comfy-url http://127.0.0.1:8188 --local-draw-llm-url http://127.0.0.1:8895 --keep-sandbox

# 连续快打私聊合并 + 真实出图验证
npm run replay -- scripts/itbed/scenarios-real/chat-draw-burst.json \
  --comfy-url http://127.0.0.1:8188 --local-draw-llm-url http://127.0.0.1:8895 --keep-sandbox
```

### 3. 历史原话簿风格回放

```bash
npm run replay -- chatlog --input <chatlog.jsonl|dir> --persona <名> [--beats 15] [--out report.md]
npm run style:replay -- --input <path> --persona <名> --dry-run
```

默认策略为 `--tool-default mock --real-tools say_words,say_media,say_meme,react`（传 `--media-root` 时自动追加 `look`，并仅拷贝被引图片至 sandbox 私有 `assets/`，绝不软链或修改源媒体目录）。

### 4. 确定性回归测试

```bash
npm run itbed:self-test   # driver / assert / parseScenario 纯逻辑自测（不拉进程）
npm run itbed:all         # 顺序跑 scripts/itbed/scenarios/*.json 全部假模型回归
npm run itbed:smoke       # 最小冒烟闭环
```

## 场景目录与现有样例

| 目录 | 定位 | 现有代表样例 |
| --- | --- | --- |
| `scripts/itbed/scenarios/` | 确定性假模型（`model: "faux"`），零 API 费用，纳入 `itbed:all` | `answer.json`、`chat-draw-toggle.json`、`model-failure.json`、`zero-output.json` |
| `scripts/itbed/scenarios-real/` | 真模型 / 真侧车端到端实测 | `chat-draw.json`、`chat-draw-burst.json`（私聊快打合并）、`meme-suggest-same-image.json`（表情预判 + 同图 dHash） |

## 编写新场景快速模板

完整字段说明（全部 `inject` 快捷字段、`expects` DSL 与防假绿清单）见 [references/scenario-authoring.md](references/scenario-authoring.md)：

```json
{
  "name": "my_scenario_name",
  "model": "real",
  "fauxDraw": false,
  "timeoutMs": 300000,
  "groups": ["424242"],
  "masterQq": "1000002",
  "memesDir": "var/media/memes",
  "configOverride": {
    "privateWhitelist": ["1000101"],
    "chatDraw": { "allowedGroups": ["424242"] },
    "engage": { "freeBrowsePerHour": 0 }
  },
  "toolPolicy": {
    "default": "mock",
    "real": ["say_words", "say_media", "say_meme", "react", "dispatch_draw"]
  },
  "steps": [
    { "inject": { "kind": "private", "userId": 1000002, "text": "/chat-draw" }, "awaitIdle": true },
    { "inject": { "kind": "private", "userId": 1000002, "text": "第一句" }, "awaitMs": 1500 },
    { "inject": { "kind": "private", "userId": 1000002, "text": "第二句" }, "awaitIdle": true, "idleTimeoutMs": 180000 },
    { "inject": { "kind": "private", "userId": 1000002, "imageFromLastOutbound": { "jpegQuality": 72, "resize": 280 }, "text": "这张图眼熟吗" }, "awaitIdle": true }
  ],
  "expects": [
    { "kind": "tool", "desc": "真实派单出图", "match": { "fields": { "tool": "dispatch_draw", "mode": "real", "ok": true } } },
    { "kind": "outbound", "desc": "真实图片段出站（防假绿）", "match": "\"type\":\"image\"" },
    { "kind": "log", "desc": "触发私聊忙时合并", "match": "私聊合并" },
    { "kind": "none", "desc": "未发送机械忙碌语", "match": "正在忙，稍等一下再叫我" }
  ]
}
```

## 常见误区与排障

| 现象 / 误区 | 正确做法 |
| --- | --- |
| 只断言 `dispatch_draw` `ok: true` 导致出图超时仍“假绿” | 必须补一条 `outbound` 断言匹配 `"type":"image"`（faux 与真实 ComfyUI 均以 `base64://` image 段出站） |
| 传了 `--local-draw-llm-url http://127.0.0.1:8895/v1` 被拒 | `LOCAL_DRAW_LLM_URL` 与 `COMFYUI_URL` 仅接受 `http://127.0.0.1:<port>` 根地址，不得带 `/v1` |
| 5090D 首次 `/chat-draw` 回放全在 10s 超时跳过 | 本地 Magnitude（8895）模型冷启动加载显存会顶满 10s 硬超时；预热或重跑一次热态即可（正常 ~7s） |
| 混淆 `--memes-dir` 与 `chatlog --media-root` | 场景模式挂载表情库用 `memesDir` / `--memes-dir`（源目录须含真实文件 `index.json`）；注入测试图片目录用 `assetsDir` / `--assets-dir`；`--media-root` 仅用于 `chatlog` 子命令 |
| 场景跑过自动清沙盒看不到详情 | 加 `--keep-sandbox` 保留 `var/itbed/scenarios/<slug>/`（失败时默认自动保留） |

## 证据文件与边界说明

- `outbound.jsonl`：faux NapCat 捕获的完整出站动作（`send_group_msg` / `send_private_msg` / `set_msg_emoji_like`；图片为 `base64://`）。
- `tool-calls.jsonl`：**仅记录主鱼工具面**的调用轨迹（`tool` / `mode` / `ok` / 脱敏后 `argsSummary` 与 `resultSummary`）；子代理内部工具不出现在此文件中。
- `logs/fish.log`：真实 `src/index.ts` 日志（含 `[鱼缸] 私聊合并 ...`、`画师后台任务 ... delivered（plan=...ms, comfy=...ms, total=...ms）`、`同图命中` 等可断言观测行）。
- `var/sandbox/<chatDir>/gen/`：该会话真实生成的 PNG 落盘目录。
- Token 与等效费用汇总：读取 sandbox `var/usage` 与 `scripts/cost.ts` 单价表计算。

## 安全与隔离红线

- **Fail-closed**：回放钩子与 `127.0.0.1` Bearer 鉴权控制面仅在 `YUGANG_REPLAY=1` 且 `YUGANG_CONTAINER !== "1"` 时激活；生产容器内设 `YUGANG_REPLAY=1` 直接拒启。
- **时钟边界**：`/clock` 仅覆盖 `roundNow` / `engage` / `style-hint`；`FishOptions.now`、drain、remind 与用量落账均保持真实 `Date.now()`。
- **凭据隔离**：绝不复制 `.env` 或 `config/auth.json` 内容进 sandbox（真模型模式仅软链 `auth.json` 并拷贝 `models.json`）；启动器显式清空宿主泄漏的 `COMFYUI_URL` / `LOCAL_DRAW_LLM_URL` / `RENDERER_URL` / `SANDBOX_URL` / `BROWSER_*`。
- **禁止修改真实媒体目录**：`--memes-dir` / `--media-root` 仅单向拷贝进 sandbox 私有目录，拒绝符号链接。
