# Phase 2 设计方案：独立无网渲染 Sidecar 与 QQ 单/多消息高保真截图

> 日期：2026-12-19（已按 Stage ① 独立只读审查修订）  
> 前置依赖：`docs/plans/2026-12-19-group-data-collection-design.md`（Phase 1 必须先合入，提供 `OneBot.getMessage`、`OneBot.groupMsgHistory`、`OneBot.groupMembersFull`、`RawOneBotMessage` 与 `face`/`mface` 元数据）  
> 目标：新增独立无网无头浏览器渲染 sidecar（`yugang-renderer`），以固定受控模板把 QQ 单条或多条连续群聊消息渲染为高保真 PNG 长图（支持浅色/深色主题、头像、群头衔/等级徽章、引用块、`@` 高亮、QQ 表情徽章、内嵌图片与贴表情回应胶囊），并通过「机械 `/截图` 命令 + 主鱼群聊工具 `screenshot_messages`」双入口开放使用。

---

## 1. 背景与安全设计原则

NapCat 官方明确不支持原生消息截图（NapCatQQ#390，因无头协议端不驱动 NTQQ 前端 UI 渲染层）。社区成熟方案为无头浏览器渲染 HTML/CSS → PNG。

鱼缸的安全边界要求：
1. **绝不给有网容器开截屏回传出口**：现有 `yugang-browser` 挂载 `default` 外网、且 `browser/` 媒体目录被 `say_media` 无条件禁发（`src/tools/say_media/tool.ts:57-64`）。本次不破坏这条隔离红线，而是新增**独立无网渲染 sidecar `yugang-renderer`**，仅挂载 `sandbox-net`（`internal: true`），容器内零外网、零宿主卷挂载、只读根文件系统。
2. **绝不接受任意 HTML/JS 注入**：渲染服务仅暴露窄接口 `POST /render/qq-messages`，只接受强 Schema 校验的结构化消息 JSON；所有文本严格 HTML 转义；所有图片/头像由宿主经独立 SSRF 白名单预取为 `data:image/(png|jpeg|webp|gif);base64,...` 传入；页面注入严格 CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'`，彻底消除 XSS 与 SSRF 风险。
3. **产物落在独立受控目录 + 自动清理**：PNG 经魔数校验后原子写入 `<MEDIA_ROOT>/screenshots/<ts>-<rand>.png`（由 `src/paths.ts` 派生），不触碰 `browser/` 或 `meme-inbox/`，完全兼容 `say_media` 及 outbox 6 MiB 自动转文件分流；每次写入后自动清理超过 7 天或超出最新 200 张的旧截图，防磁盘无限膨胀。
4. **严格 QQ 群聊 fail-closed**：`/截图` 与 `screenshot_messages` **仅支持 QQ 群聊**（`platformOfChatKey(chatKey) === "qq" && isGroupChatKey(chatKey)`）；私聊、微信与未知会话一律拒绝/静默，消除 `groupId` 模型矛盾。

---

## 2. 架构总览

```
  入口 A：QQ 群友/主人发 `/截图 [N] [主题]`       入口 B：主鱼在 QQ 群调用 `screenshot_messages`
             │                                              │
             └──────────────► 宿主编排层 `src/screenshot/` ◄──────────────┘
                                │  1. 调 OneBot getMessage / groupMsgHistory / groupMembersFull
                                │  2. 宿主独立白名单预取头像（downloadQqAvatarBytes 仅允许 q1.qlogo.cn）与附图（sharp ≤640px）
                                │  3. POST http://renderer:9340/render/qq-messages（JSON + dataURL + Bearer）
                                ▼
                     独立无网 sidecar `yugang-renderer`（sandbox-net, internal: true）
                                │  固定 QQ 模板（严格 HTML 转义 + CSP）
                                │  Chromium --headless 经 CDP：先设 440px 视口 → setContent → 等字体与 img.decode() → 测高 → 2x DPR 截 PNG
                                ▼
                     宿主校验 PNG 魔数 → 原子写入 `MEDIA_ROOT/screenshots/<ts>-<rand>.png`
                                │
             ┌──────────────────┴──────────────────┐
             ▼                                     ▼
     命令入口：fish.enqueue(..., { media: mediaRef })   工具入口：返回 ref，主鱼自行 say_media
```

---

## 3. 独立无网渲染 Sidecar（`yugang-renderer`）

### 3.1 容器与 `compose.yaml` 规范
- **`docker/Dockerfile.renderer`**：
  - 复用与 `Dockerfile` / `Dockerfile.sandbox` / `Dockerfile.browser` 完全一致的固定 digest 基础镜像：`FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`；
  - `apt-get install` 安装：`chromium`、`fonts-noto-cjk`、`fonts-noto-color-emoji`、`procps`；
  - 创建固定非特权用户与组 `501:501`（`groupadd -g 501 renderer && useradd -u 501 -g 501 -m -s /usr/sbin/nologin renderer`，与 `Dockerfile.browser` 同构）；
  - 设置 `ENV HOME=/tmp XDG_CONFIG_HOME=/tmp XDG_CACHE_HOME=/tmp RENDERER_PORT=9340 CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium TZ=Asia/Shanghai`（保证 `read_only: true` 下 Chromium 与 fontconfig 缓存写 `/tmp` 不报 EROFS）；
  - 零第三方 npm 依赖（直接用 Node 26 内置 `http`、`crypto`、`child_process`、`fetch`、`WebSocket` 驱动 Chromium CDP）；
  - `COPY renderer-server/ /app/renderer-server/`；构建期冒烟校验 `chromium --version` 与 `template.mjs` 模块加载。
- **`compose.yaml` 新增 `renderer` 服务**：
  - `init: true`（回收 Chromium 派生子进程防僵尸进程）；
  - `networks: [sandbox-net]`（仅内网 `internal: true`，彻底无外网）；
  - `read_only: true`、`cap_drop: [ALL]`、`no-new-privileges: true`、`user: "501:501"`、`pids_limit: 128`、`mem_limit: 1g`、`shm_size: "512m"`、`tmpfs: /tmp:size=256m,mode=1777`；
  - 零宿主卷挂载、零 named volume；
  - `environment`: `RENDERER_PORT=9340`、`RENDERER_TOKEN=${RENDERER_TOKEN:-}`、`CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`、`HOME=/tmp`、`TZ=Asia/Shanghai`；
  - `healthcheck`: 请求 `http://127.0.0.1:9340/health`；
  - `fish` 服务：`NO_PROXY` 追加 `renderer`、增加 `RENDERER_URL=http://renderer:9340`、`RENDERER_TOKEN=${RENDERER_TOKEN:-}`、`depends_on` 增加 `renderer: { condition: service_healthy }`。

### 3.2 HTTP 协议与 CDP 渲染实现（`renderer-server/`）
- `GET /health` → `200 { ok: true, engine: "chromium-cdp" }`（免鉴权供 Docker healthcheck）。
- `POST /render/qq-messages`：
  - **默认 fail-closed 鉴权**：服务端启动要求非空 `RENDERER_TOKEN`（常量时间校验 `Authorization: Bearer <token>`，未配置或未通过一律返回 `401`；仅测试工厂 `createRendererServer({ allowNoAuthForTest: true })` 允许免鉴权单测）；
  - 请求体上限 `12 MiB`；并发控制：单飞（`concurrency = 1`），排队上限 `4`，超队返回 `429`；单次渲染硬超时 `18s`；
  - Payload 强校验：`theme` 仅 `"light" | "dark"`；`messages` 长度 `1..15`；`dataUrl` 仅允许 `/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/`；
  - **Chromium 进程组与 CDP 正确测高顺序（关键修复）**：
    1. 以 `{ detached: true }` 启动独立进程组：`chromium --headless --no-sandbox --disable-gpu --disable-dev-shm-usage --disable-extensions --disable-background-networking --disable-sync --disable-crash-reporter --no-first-run --proxy-server=http://127.0.0.1:1 --remote-debugging-port=0 --user-data-dir=/tmp/yugang-cdp-<rand> about:blank`；
    2. 监听 stderr 提取 `DevTools listening on ws://127.0.0.1:<port>/devtools/browser/...`，拉取 `/json/list` 拿到首个 page target 的 `webSocketDebuggerUrl`；
    3. **先设目标逻辑宽度** `Emulation.setDeviceMetricsOverride({ width: 440, height: 900, deviceScaleFactor: 2, mobile: false })`；
    4. 调 `Page.getFrameTree` 取 `frameId`，调 `Page.setDocumentContent({ frameId, html })`；
    5. 调 `Runtime.evaluate({ awaitPromise: true, returnByValue: true, expression: ... })` **等待 `document.fonts.ready` 与全部 `<img>` 完成 `decode()`**，再在 `440px` 最终排版下精确测量 `Math.ceil(document.documentElement.scrollHeight)`；
    6. 若 `measuredHeight > 8000`，夹紧至 `8000` 并在响应头 `X-Yugang-Truncated: 1` 标注（同时底部渲染「内容过长已截断」提示条，不静默截断）；
    7. 再次调 `Emulation.setDeviceMetricsOverride({ width: 440, height: clampedHeight, deviceScaleFactor: 2, mobile: false })` 并调用 `Page.captureScreenshot({ format: "png", captureBeyondViewport: true })`，返回 `image/png` 原始字节；
    8. `finally` 中必关 WS、对整个进程组 `process.kill(-child.pid, "SIGTERM")`（2s 后仍存活则 `SIGKILL`），并递归清理 `/tmp/yugang-cdp-<rand>`。

### 3.3 视觉模板（`renderer-server/template.mjs`）
1:1 贴近 QQ NT 群聊视觉（`440px` 逻辑宽、`2×` DPR 输出 `880px` 宽高清 PNG）：
- 支持 `light`（`#F2F2F2` 背景 + 白色气泡）与 `dark`（`#111111` 背景 + `#262626` 气泡）两套主题；
- 可选顶栏（群名 + 日期范围）；
- 每条消息：左侧 `38×38` 圆形头像（无头像时用 `userId` 哈希底色 + 首字占位）；顶行含角色/头衔/等级彩色徽章（群主橙、管理员蓝、专属头衔紫、群等级绿）+ 发送者名片 + 发送时间；气泡内支持引用条、正文换行、蓝色 `@昵称` 高亮、QQ 小表情徽章、商城表情标签、内嵌圆角图片（≤ 2 张/条）、语音条、视频/卡片/转发精简卡片；气泡下方展示 `emojiLikes` 贴表情胶囊；
- 所有文本严格 `escapeHtml`，内置 CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'`，零 `<script>`、零外链。

---

## 4. 宿主组装层（`src/screenshot/`）

### 4.1 路径派生（`src/paths.ts`）
- `SCREENSHOTS_MEDIA_ROOT = join(MEDIA_ROOT, "screenshots")`
- `AVATARS_MEDIA_ROOT = join(MEDIA_ROOT, "avatars")`

### 4.2 独立安全头像下载与缓存（`src/media/video-download.ts` + `src/screenshot/avatar-cache.ts`）
- **修复白名单缺口**：在 `src/media/video-download.ts` 新增导出 `ALLOWED_QQ_AVATAR_DOMAINS = ["q1.qlogo.cn"] as const` 与 `downloadQqAvatarBytes(url, maxBytes, opts)`（复用同源 SSRF 引擎：仅 `https:` + 443 + `q1.qlogo.cn` 精确匹配 + DNS 全量公网校验 + 连接固定 + ≤ 3 跳重定向重验 + 流式字节封顶 `512 KiB` + 单次超时 `4s`）；
- `src/screenshot/avatar-cache.ts`：
  - 仅允许纯数字 `userId`，拼接 `https://q1.qlogo.cn/g?b=qq&nk=${userId}&s=100`；
  - `sniffImageMagic` 校验真实图片格式（支持 `jpeg`/`png`/`webp`/`gif`）并返回真实 MIME；
  - 原子写盘（`.tmp.<pid>.<rand>` → `renameSync`）缓存到 `AVATARS_MEDIA_ROOT/<userId>.<ext>`，TTL 24 小时；下载或校验失败静默降级返回 `undefined`。

### 4.3 消息取材与段转换（`src/screenshot/fetch-messages.ts`）
- **跨群 fail-closed**：调用 `onebot.getMessage(anchorMessageId)` 取得单条消息时，若返回为空或 **`msg.group_id` 缺失 / `String(msg.group_id) !== String(groupId)`**，一律直接拒绝（严禁把缺 `group_id` 当成同群）；
- **消息段兼容**：兼容 `msg.message` 为 `OneBotSegment[]` 或 CQ 字符串（调用 `parseCqSegments` 解析）；
- **单条与多条定位**：
  - 单条（`anchorMessageId` 非空且 `count === 1`）：直接使用已校验同群的 `anchorMsg`（自带 `emoji_likes_list`），若含 `reply` 段最多水合 1 层同群引用预览；
  - 多条（`count` 夹紧 `1..maxMessages`）：
    - 有 `anchorMessageId`：先校验同群并取 `anchorSeq = anchorMsg.message_seq`；先拉最新 `50` 条 `groupMsgHistory(groupId, { count: 50 })`（Phase 1 已归一化升序），查找 `anchorMessageId` 索引，命中则切片 `[idx, idx + count)`；若锚点早于最近 50 条，则以 `{ messageSeq: anchorSeq, count }` 拉取历史并确保 `anchorMsg` 包含在内（按 `message_seq` 升序去重后截至 `count` 条）；
    - 无 `anchorMessageId`：拉 `groupMsgHistory(groupId, { count: Math.min(50, count + 5) })`，剔除 `excludeMessageId`（触发命令自身），取末尾 `count` 条；
- **成员元数据与附图组装（总预算可控）**：
  - 群成员元数据（`role`/`title`/`level`/`card`/`nickname`）按群做 10 分钟内存缓存（调 Phase 1 `groupMembersFull`）；
  - 头像与附图并发受限（并发 ≤ 3）且共享宿主预取预算 `8s`（总超时传递 `signal`）；内嵌图片单条 ≤ 2 张、整图 ≤ 6 张，经 `downloadQqMediaBytes`（≤ 6 MiB）拉取并用 `sharp` 缩至宽 ≤ 640px JPEG（quality 82）转 `data:image/jpeg;base64,...`，失败优雅降级 `[图片]`；
  - `face` 段经 `src/screenshot/faces.ts`（~100 常用 QQ 表情映射表）转为 `[狗头]`/`[流汗]` 等，未命中回退 `[表情#id]`。

### 4.4 渲染客户端、磁盘保留与双入口单飞锁（`src/screenshot/client.ts` + `src/screenshot/index.ts`）
- `client.ts`：POST `${rendererUrl}/render/qq-messages`（带 `Authorization: Bearer ${token}`），超时 `20s`，响应上限 `10 MiB`，校验 `Content-Type` 与 `sniffImageMagic === "png"`，原子写盘 `SCREENSHOTS_MEDIA_ROOT/<ts>-<rand>.png`，写入后异步/顺手清理超过 7 天或超出最新 200 张的旧文件，返回 `{ absPath, mediaRef: "screenshots/<filename>", messageCount, truncated }`；
- `index.ts`：在 `createQqScreenshotService` 内部维护**跨双入口共享的群级单飞锁（`inFlightByGroup`）**，防止命令与主鱼工具同时对同一群并发渲染。

---

## 5. 双入口、超时预算与配置四处同步

### 5.1 机械命令入口（`src/commands/screenshot.ts` + `src/commands/index.ts`）
- 触发语法：`/截图` | `/截图 <N>` | `/截图 <N> <浅色|深色|暗色|light|dark>` | `/截图 <浅色|深色|暗色|light|dark>`（兼容别名 `/screenshot`）。
- **权限闸与平台 fail-closed（严守 `AGENTS.md §1`）**：
  - 仅 QQ 群聊开放：`platformOfChatKey(ctx.chatKey) === "qq" && isGroupChatKey(ctx.chatKey)`，且群 ∈ `.env GROUPS`（或 `GROUPS` 为空）或发送者为主人；**私聊、微信与未知会话一律返回 `null`（不泄露、不 scrub）**；
  - 在 `src/commands/index.ts` 紧邻 `/draw` 白名单槽位（位于「非主人其余静默」闸之前），命中后**同步** `scrubRecentMessage`（在 `await conversationFor` 之前）；
  - 非主人受群级冷却 `screenshot.cooldownSeconds`（默认 `30s`）限制，主人豁免冷却；共享群级单飞锁；
  - **正确 outbox 契约（关键修复）**：对照 `src/tools/say-shared.ts:24-42` 与 `src/app/emit.ts:56-59`，`OutboundPayload.media` 为相对 `MEDIA_ROOT` 的字符串路径，发出写法严格为：
    `fish.enqueue(conv.id, { items: [], media: result.mediaRef, quote: false, quoteId: ctx.messageId, at: Date.now(), key: \`cmd-screenshot:\${cmdKey}\` })` + `await deps.drainLoop()`（纯图不带文字，沿用 `sendDrawResult` 纯图惯例）。

### 5.2 主鱼工具入口（`src/tools/screenshot_messages/` 四件套）
- 目录：`src/tools/screenshot_messages/{TOOL.md, schema.json, tool.ts, messages.json}`；
- 注册与隔离：
  - 登记到 `src/tools/loader.ts` 的 `FACTORIES`；
  - 加入 `src/tools/catalog.ts` 的 `GROUP_ONLY_TOOL_NAMES`（群聊专属 5 个、私聊静态剔除保持 11 个）；
  - 加入 `src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest`；
  - **工具超时预算闭合（关键修复）**：在 `src/app/boot.ts` 的 `toolTimeoutOverrides` 为 `screenshot_messages` 配置 `45` 秒（覆盖 `8s` 预取 + 排队 + `20s` 渲染，避免默认 `30s` 误杀），并把外层工具 `signal` 透传到 `renderQqScreenshot(req, signal)`；
  - 未配置 `RENDERER_URL`（`deps.renderQqScreenshot` 为空）时 factory 返回 `undefined`；工具入口二次核验 `platformOfChatKey(chatKey) === "qq" && isGroupChatKey(chatKey)`；
  - 返回 `ref: "screenshots/<name>.png"`、`messageCount` 与是否截断提示——**不直接调 `emit()`**，由主鱼按需调 `say_media(ref)` 发图。

### 5.3 配置四处同步（`AGENTS.md §4`）
1. `src/fish-config.ts`：`ScreenshotConfig`（`enabled: true`, `maxMessages: 12`, `cooldownSeconds: 30`, `defaultTheme: "light"`），`checkScreenshotBlock`，`FISH_CONFIG_FIELDS` 登记 `screenshot`（`effect: "hot"`），`DEFAULTS` 补齐；
2. `src/tools/config/TOOL.md`：白名单表新增 `screenshot` 行；
3. `fish.config.example`：新增 `screenshot` 字段与注释；
4. 透传链：`FishOptions` / `ToolPackageDeps` / `src/fish/tool-surface.ts` / `src/inbound/pipeline.ts`（`InboundPipelineDeps` 透传到 `createCommandHandler`）/ `src/app/state.ts` / `src/app/runtime.ts` / `src/app/boot.ts`；
5. `.env.example`：新增 `RENDERER_URL`、`RENDERER_TOKEN`。

---

## 6. 验证与线上部署门禁

- 离线单测（不依赖 Docker / 网络）：
  - `test/renderer-server.test.ts`：HTML 转义（XSS）、CSP 头、`dataUrl` 校验、fail-closed 401 鉴权、413 超限、429 队列满、正常 PNG 返回、`X-Yugang-Truncated`；
  - `test/renderer-compose.test.ts`：`Dockerfile.renderer`（digest/uid 501/`HOME=/tmp`/中文字体+Emoji 字体）、`compose.yaml`（`init: true`、`sandbox-net` 独占、`read_only`、`cap_drop`、无 volumes、`NO_PROXY` 含 `renderer`）、`.env.example`；
  - `test/screenshot-host.test.ts`：`downloadQqAvatarBytes`（仅 `q1.qlogo.cn` 白名单）、`avatar-cache` 原子缓存与多格式 MIME 保持、`fetch-messages` 跨群拒查（含缺 `group_id` fail-closed）/ CQ 字符串兼容 / 单条 / 锚点前后切片 / 排除命令本身 / 附图上限、`client.ts` PNG 校验 + 原子落盘 + 磁盘保留清理、`index.ts` 双入口共享群级单飞锁；
  - `test/screenshot-command.test.ts` & `test/screenshot-tool.test.ts` & `test/screenshot-integration.test.ts`；
  - 同步既有守卫测试：`test/static-tool-surface.test.ts`、`test/tools.test.ts`、`test/prompts.test.ts`、`test/fish-config-schema.test.ts`、`test/models.test.ts`。
- 线上真实 Chromium 验收（部署阶段在 macmini 执行）：
  - `/usr/local/bin/docker compose build renderer && /usr/local/bin/docker compose up -d renderer`；
  - 向 `http://renderer:9340/render/qq-messages` 发送含中文 + Emoji + base64 头像的最小烟测请求，核验返回有效 PNG 且容器内零僵尸 `chromium` 进程；
  - 标准停鱼压缩部署 `fish.sh deploy`，在测试群实测 `/截图` 与 `/截图 5 暗色`。
