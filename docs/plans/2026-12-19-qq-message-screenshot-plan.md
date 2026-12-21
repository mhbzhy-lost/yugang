# 独立无网渲染 Sidecar 与 QQ 消息截图（Phase 2）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 新增仅挂载 `sandbox-net`（零外网）的 Chromium 无头渲染 sidecar `yugang-renderer`，并实现宿主侧 QQ 单/多消息高保真截图管线及「机械 `/截图` 命令 + 主鱼群聊直通工具 `screenshot_messages`」双入口。

**Architecture:** 渲染容器 `renderer-server/` 零 npm 依赖，通过 Node 26 内置 WebSocket 调 Chromium CDP（先设 440px 视口 → `Page.setDocumentContent` → 等字体与图片 `decode()` → 精确测高 → 2× DPR 截 PNG）；宿主 `src/screenshot/` 复用 Phase 1 的 OneBot 只读接口与独立头像白名单 `downloadQqAvatarBytes` 预取头像/附图转 base64，校验 PNG 后原子落盘 `MEDIA_ROOT/screenshots/` 并自动清理旧图；`/截图` 命令经 outbox（`media: result.mediaRef` 字符串）发出、`screenshot_messages` 工具归入 `GROUP_ONLY_TOOL_NAMES`（超时覆盖 45s）返回 `ref` 交主鱼 `say_media` 发出。

**Tech Stack:** TypeScript (ESM, Node 26), Chromium Headless + Chrome DevTools Protocol (CDP), `sharp`, Docker Compose (`sandbox-net` internal).

**Spec:** `docs/plans/2026-12-19-qq-message-screenshot-design.md`

## Global Constraints

- **强前置门禁**：必须在 Phase 1（`docs/plans/2026-12-19-group-data-collection-plan.md`）合入后的分支上实施，确保 `OneBot.getMessage` / `groupMsgHistory` / `groupMembersFull` / `RawOneBotMessage` 已存在。
- `yugang-renderer` 仅挂 `sandbox-net`（`internal: true`），`init: true`、`user: "501:501"`、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges: true`、`HOME=/tmp`、零宿主卷、零 named volume；镜像基础 digest 与 `Dockerfile` 逐字一致；`compose.yaml` 的 `NO_PROXY` 包含 `renderer`。
- 渲染服务默认 fail-closed 鉴权（生产缺 `RENDERER_TOKEN` 拒收 401）；严禁接收原始 HTML/JS；图片/头像 `dataUrl` 仅允许 `data:image/(png|jpeg|webp|gif);base64,...`；头像拉取走独立 `downloadQqAvatarBytes`（仅允许 `q1.qlogo.cn`）。
- 仅支持 QQ 群聊（`platformOfChatKey(chatKey) === "qq" && isGroupChatKey(chatKey)`），私聊/微信/未知会话 fail-closed；`OutboundPayload.media` 为相对 `MEDIA_ROOT` 的字符串路径（`result.mediaRef`），严禁触碰 `BROWSER_MEDIA_ROOT` 禁发红线。
- `screenshot` 热配置落实 `AGENTS.md §4` 四处同步；`screenshot_messages` 归入 `GROUP_ONLY_TOOL_NAMES`、加入 `skipsSeenLinkHarvest`、在 `boot.ts` 配置 `toolTimeoutOverrides.screenshot_messages = 45`。
- 改代码必跑 `npm test` + `npm run typecheck`，改工具文档/配置文案必跑 `npm run prompts`。

## Review Focus

1. **群友消息 XSS / 外链 / SVG dataURL 攻击 & 默认 fail-closed 鉴权**：`<script>` / `<img onerror>` / `http://` / `data:image/svg+xml` 必须被转义或拒收（400）；未配置或错误 `RENDERER_TOKEN` 一律 `401`；CDP 必须在设置 440px 视口后等待字体与图片加载再测高，超 8000px 显式标注截断 → Task 1 单测锁定。
2. **头像白名单隔离与跨群消息越权（含缺 `group_id`）**：`downloadQqAvatarBytes` 仅放行 `q1.qlogo.cn`、拒绝其它域名与私网 IP；`fetch-messages.ts` 遇到 `group_id` 缺失或不等于当前群一律拒绝；兼容 `message` 为 CQ 字符串形态 → Task 3 单测锁定。
3. **无锚点剔除命令自身 + 锚点早于最近 50 条 + 磁盘保留与共享单飞锁**：无锚点剔除 `excludeMessageId`；早于最近 50 条锚点回退按 `messageSeq` 拉取并保留锚点；PNG 魔数校验 + 原子落盘 + 超 200 张/7 天清理；双入口共享群级单飞锁 → Task 3 单测锁定。
4. **`/截图` QQ 群聊 fail-closed、scrub 顺序、冷却与 outbox 字符串契约**：私聊/微信/非白名单群发 `/截图` 必须静默 `null`；白名单群命中后同步 `scrubRecentMessage` 先于 `await conversationFor`；冷却仅限非主人、主人豁免；入 outbox 的 `media` 严格为相对字符串 `result.mediaRef` → Task 4 单测锁定。
5. **静态工具面隔离、超时预算闭合与 `pipeline.ts` 全链路接线**：`screenshot_messages` 未注入 `renderQqScreenshot` 时保持 14 群聊 / 11 私聊，注入时 15 群聊 / 11 私聊；`toolTimeoutOverrides.screenshot_messages === 45`；`src/inbound/pipeline.ts` 与 `src/app/{state,runtime,boot}.ts` 全链路贯通 → Task 5 & Task 6 单测锁定。

---

## File Structure & Parallelism

```
Task 1 (renderer-server/ + Dockerfile.renderer + compose.yaml + .env.example) ──┐
Task 2 (screenshot 热配置四处同步 + paths.ts + downloadQqAvatarBytes)         ──┼──► Task 3 (src/screenshot/* 宿主组装与客户端)
                                                                                │       ├──► Task 4 (commands/screenshot.ts + index.ts) ──┐
                                                                                │       └──► Task 5 (tools/screenshot_messages/* + catalog) ┴──► Task 6 (pipeline/state/runtime/boot 接线与全量验收)
```

- **Wave A（可并行，文件严格零重叠）**：
  - Task 1：`renderer-server/{template,cdp,server}.mjs`、`docker/Dockerfile.renderer`、`compose.yaml`、`.env.example`、`test/renderer-server.test.ts`、`test/renderer-compose.test.ts`、`test/models.test.ts`（如需同步 `NO_PROXY` 列表）
  - Task 2：`src/paths.ts`、`src/media/video-download.ts`、`src/fish-config.ts`、`fish.config.example`、`src/tools/config/TOOL.md`、`test/fish-config-schema.test.ts`、`test/video-download.test.ts`
- **Wave B（依赖 Wave A）**：
  - Task 3：`src/screenshot/{faces,avatar-cache,fetch-messages,client,index}.ts`、`test/screenshot-host.test.ts`
- **Wave C（依赖 Wave B，可并行，文件严格零重叠）**：
  - Task 4：`src/commands/screenshot.ts`、`src/commands/index.ts`、`test/screenshot-command.test.ts`
  - Task 5：`src/tools/screenshot_messages/*`、`src/tools/types.ts`、`src/tools/loader.ts`、`src/tools/catalog.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`、`test/screenshot-tool.test.ts`、`test/static-tool-surface.test.ts`、`test/tools.test.ts`
- **Wave D（收口）**：
  - Task 6：`src/inbound/pipeline.ts`、`src/app/state.ts`、`src/app/runtime.ts`、`src/app/boot.ts`、`AGENTS.md`、`test/screenshot-integration.test.ts`

---

### Task 1: 无网渲染服务 `renderer-server/`、`Dockerfile.renderer` 与 `compose.yaml`

**Depends on:** `none`

**Files:**
- Create: `renderer-server/template.mjs`
- Create: `renderer-server/cdp.mjs`
- Create: `renderer-server/server.mjs`
- Create: `docker/Dockerfile.renderer`
- Modify: `compose.yaml:35-95,175-225`
- Modify: `.env.example:160-175`
- Test: `test/renderer-server.test.ts` (Create)
- Test: `test/renderer-compose.test.ts` (Create)
- Modify: `test/models.test.ts`（如 `NO_PROXY` 断言需包含 `renderer`）

**Interfaces:**
- Consumes: none（独立无网 sidecar，零跨目录代码依赖）
- Produces:
  - `renderer-server/template.mjs`: `export function validateRenderPayload(input)`, `export function renderQqMessagesHtml(payload)`
  - `renderer-server/cdp.mjs`: `export function renderHtmlToPngViaCdp(html, opts): Promise<{ png: Buffer; height: number; truncated: boolean }>`
  - `renderer-server/server.mjs`: `export function createRendererServer(opts?: { token?: string; allowNoAuthForTest?: boolean; renderHtmlToPng?: (html: string, opts: { width: number; maxHeight: number; signal?: AbortSignal }) => Promise<{ png: Buffer; truncated: boolean }>; maxQueue?: number; maxBodyBytes?: number })`
  - HTTP: `GET /health` → `{ ok: true, engine: "chromium-cdp" }`; `POST /render/qq-messages` → `image/png`（超长时附 `X-Yugang-Truncated: 1`）

- [ ] **Step 1: Write failing tests in `test/renderer-server.test.ts` and `test/renderer-compose.test.ts`**

测试覆盖：
1. `test/renderer-server.test.ts`：
   - **Review Focus #1**：消息文本/昵称/头衔/引用含 `<script>alert(1)</script>` 与 `<img src=x onerror=1>` 时输出 HTML 全部实体转义、含 CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'`；`avatarDataUrl` 或附图传 `http://evil.com/a.png` 或 `data:image/svg+xml;base64,...` 返回 `400`；合法 `light`/`dark` 主题渲染群名、徽章、引用块、`@` 高亮、QQ 表情标签与 `emojiLikes` 胶囊；
   - **Review Focus #1（鉴权与并发）**：未传 `token` 且未开 `allowNoAuthForTest` 时默认 fail-closed 返回 `401`；错 Bearer 返回 `401`；`GET /health` 免鉴权返回 `200`；超 12 MiB 返回 `413`；排队超过 `maxQueue` 返回 `429`；正常返回 `200` + `image/png` + 截断头 `X-Yugang-Truncated: 1`（当 `truncated: true`）。
   - 验证 `cdp.mjs` 导出的 CDP 指令序列构造/顺序辅助函数：先 `Emulation.setDeviceMetricsOverride(width=440)` → `Page.setDocumentContent` → 等待 `document.fonts.ready` & `img.decode()` 并测高 → 再次 `Emulation.setDeviceMetricsOverride(width=440, height=clamped)` → `Page.captureScreenshot`。
2. `test/renderer-compose.test.ts`：
   - 断言 `docker/Dockerfile.renderer` 使用与 `Dockerfile` 相同的 `node:26-slim@sha256:...` digest、安装 `chromium` + `fonts-noto-cjk` + `fonts-noto-color-emoji` + `procps`、创建 uid/gid `501`、设置 `HOME=/tmp`；
   - 断言 `compose.yaml` 中 `renderer` 配置 `init: true`、仅挂 `sandbox-net`（不挂 `default`）、`read_only: true`、`cap_drop: ALL`、`no-new-privileges: true`、无 volumes、`fish` 的 `NO_PROXY` 包含 `renderer`、`RENDERER_URL=http://renderer:9340`、`depends_on` 含 `renderer`；`.env.example` 包含 `RENDERER_URL` 与 `RENDERER_TOKEN`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/renderer-server.test.ts test/renderer-compose.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `renderer-server/{template,cdp,server}.mjs`, `docker/Dockerfile.renderer`, `compose.yaml`, `.env.example`**

- `renderer-server/template.mjs`：强校验 payload + 浅/深色 QQ 气泡静态 HTML 模板（严格 HTML 转义 + CSP）。
- `renderer-server/cdp.mjs`：按 Spec §3.2 实现独立进程组 Chromium 启动、`440px` 视口先设 → `setDocumentContent` → 等字体与图片 `decode()` → 测高夹紧 `80..8000` → 2× DPR 截 PNG、`finally` 强杀整个进程组并清临时目录。
- `renderer-server/server.mjs`：默认 fail-closed 常量时间 Bearer 鉴权、12 MiB 请求体上限、单飞 + 最多排队 4、18s 渲染超时。
- `docker/Dockerfile.renderer`、`compose.yaml`、`.env.example` 按 Spec §3.1 补齐。

- [ ] **Step 4: Run tests and compose guard tests**

Run: `node --test test/renderer-server.test.ts test/renderer-compose.test.ts test/sandbox-compose.test.ts test/browser-config.test.ts test/compose-dailyhot.test.ts test/models.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add renderer-server/ docker/Dockerfile.renderer compose.yaml .env.example test/renderer-server.test.ts test/renderer-compose.test.ts test/models.test.ts
git1 commit -m "feat(renderer): 新增独立无网 Chromium 渲染 sidecar 与 QQ 消息模板"
```

---

### Task 2: `screenshot` 热配置四处同步（前半）、路径常量与头像白名单下载内核

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts:38-50`
- Modify: `src/media/video-download.ts:20-55,210-260`
- Modify: `src/fish-config.ts:310-390,985-1085`
- Modify: `fish.config.example`
- Modify: `src/tools/config/TOOL.md`
- Modify: `test/fish-config-schema.test.ts`
- Modify: `test/video-download.test.ts`

**Interfaces:**
- Consumes: `MEDIA_ROOT` (`src/paths.ts:39`), `src/media/video-download.ts` SSRF 下载内核
- Produces:
  - `src/paths.ts`: `export const SCREENSHOTS_MEDIA_ROOT: string`, `export const AVATARS_MEDIA_ROOT: string`
  - `src/media/video-download.ts`: `export const ALLOWED_QQ_AVATAR_DOMAINS = ["q1.qlogo.cn"] as const`, `export function downloadQqAvatarBytes(url: string, maxBytes?: number, opts?: { timeoutMs?: number; signal?: AbortSignal; lookup?: LookupFn }): Promise<Uint8Array>`
  - `src/fish-config.ts`: `ScreenshotConfig`, `SCREENSHOT_DEFAULTS`, `FishConfig.screenshot`, `FISH_CONFIG_FIELDS` 中的 `screenshot`（`effect: "hot"`）

- [ ] **Step 1: Write failing tests in `test/fish-config-schema.test.ts` and `test/video-download.test.ts`**

测试覆盖：
1. `test/fish-config-schema.test.ts`：默认 `enabled: true, maxMessages: 12, cooldownSeconds: 30, defaultTheme: "light"`；合法范围与点路径局部更新通过；非法值（`0`/`16`/`3.5`/`-1`/`601`/`"blue"`/`"yes"`）告警回退默认。
2. **Review Focus #2**：`test/video-download.test.ts`：`downloadQqAvatarBytes` 放行 `https://q1.qlogo.cn/g?b=qq&nk=10001&s=100`，拒绝 `http://q1.qlogo.cn/...`、`https://evil.example/a.jpg`、`https://qpic.cn/...`、带非 443 端口、解析到私网 IP（`127.0.0.1` / `10.0.0.1`）及超过 `512 KiB` 的响应。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/fish-config-schema.test.ts test/video-download.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement path constants, `downloadQqAvatarBytes`, and `screenshot` hot config**

- `src/paths.ts` 新增 `SCREENSHOTS_MEDIA_ROOT = join(MEDIA_ROOT, "screenshots")`、`AVATARS_MEDIA_ROOT = join(MEDIA_ROOT, "avatars")`。
- `src/media/video-download.ts` 复用既有 SSRF + DNS 固定连接下载内核导出 `ALLOWED_QQ_AVATAR_DOMAINS` 与 `downloadQqAvatarBytes`（默认 `maxBytes = 512 * 1024`、`timeoutMs = 4_000`、仅 `https:`）。
- `src/fish-config.ts`、`fish.config.example`、`src/tools/config/TOOL.md` 同步 `screenshot` 热配置。

- [ ] **Step 4: Run config, download, and prompt guards**

Run: `node --test test/fish-config-schema.test.ts test/video-download.test.ts test/draw-config.test.ts && npm run typecheck && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts src/media/video-download.ts src/fish-config.ts fish.config.example src/tools/config/TOOL.md test/fish-config-schema.test.ts test/video-download.test.ts
git1 commit -m "feat(config): 新增消息截图热配置、媒体路径与头像白名单下载"
```

---

### Task 3: 宿主消息截图编排层 `src/screenshot/*`

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Create: `src/screenshot/faces.ts`
- Create: `src/screenshot/avatar-cache.ts`
- Create: `src/screenshot/fetch-messages.ts`
- Create: `src/screenshot/client.ts`
- Create: `src/screenshot/index.ts`
- Test: `test/screenshot-host.test.ts` (Create)

**Interfaces:**
- Consumes:
  - Phase 1 `OneBot.getMessage`, `groupMsgHistory`, `groupMembersFull`, `parseCqSegments` (`src/qq/onebot.ts`)
  - `downloadQqAvatarBytes`, `downloadQqMediaBytes` (`src/media/video-download.ts`), `sniffImageMagic` (`src/media/image-ops.ts`), `sharp`
  - `SCREENSHOTS_MEDIA_ROOT`, `AVATARS_MEDIA_ROOT` (`src/paths.ts`)
- Produces:
  - `src/screenshot/index.ts`:
    - `export interface ScreenshotRequest { groupId: string; anchorMessageId?: string; excludeMessageId?: string; count: number; theme: "light" | "dark"; groupName?: string; }`
    - `export interface ScreenshotResult { absPath: string; mediaRef: string; messageCount: number; truncated: boolean; }`
    - `export class ScreenshotInFlightError extends Error`
    - `export function createQqScreenshotService(deps: QqScreenshotServiceDeps): (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>`

- [ ] **Step 1: Write failing tests in `test/screenshot-host.test.ts`**

测试覆盖：
1. `avatar-cache.ts`：合法 `userId` 调用 `downloadQqAvatarBytes` 并按 `sniffImageMagic` 保留真实 MIME（PNG/JPEG/WebP）原子写盘缓存 24h；非法 `userId` 或下载失败/非图魔数静默返回 `undefined`。
2. **Review Focus #2（跨群与缺 `group_id` fail-closed + CQ 字符串兼容）**：`fetch-messages.ts` 在 `groupId: "100"` 传入属于 `group_id: 200` 或缺失 `group_id` 的 `anchorMessageId` 时一律抛错拒绝；`msg.message` 为 CQ 字符串 `[CQ:face,id=277] 哈哈` 时正确解析 `face` 与正文。
3. **Review Focus #3（切片、排除命令自身、附图上限与磁盘清理）**：
   - 单条模式保留 `emoji_likes_list` 与 1 层同群引用预览；
   - 无锚点截最近 3 条时剔除 `excludeMessageId`；
   - 有锚点位于最近 50 条内时从锚点向后连续取 `count` 条；锚点早于最近 50 条时回退按 `messageSeq` 拉取并保留锚点；
   - 附图硬上限（单条 ≤ 2、整图 ≤ 6），下载失败降级 `[图片]`；
   - `client.ts` 对非 PNG 响应拒写盘且无残留 `.tmp`；合法 PNG 原子落盘 `SCREENSHOTS_MEDIA_ROOT` 并按 7 天 / 200 张上限清理旧图；
   - **双入口共享单飞锁**：同群并发调用第二次立即抛 `ScreenshotInFlightError`，不同群互不阻塞。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/screenshot-host.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `src/screenshot/{faces,avatar-cache,fetch-messages,client,index}.ts`**

- `faces.ts`：内置常用 QQ `face` ID 映射表与 `formatQqFace(id)`。
- `avatar-cache.ts`：调用 `downloadQqAvatarBytes`，`sniffImageMagic` 验魔数，原子写盘 `AVATARS_MEDIA_ROOT/<userId>.<ext>` 并按 24h TTL 复用。
- `fetch-messages.ts`：实现严格同群校验（缺 `group_id` 即拒）、CQ 字符串兼容、10 分钟群成员缓存、总预取预算 `8s`（透传 `signal`）、`sharp` 缩图转 base64 dataURL。
- `client.ts` + `index.ts`：POST `${rendererUrl}/render/qq-messages`（`Authorization: Bearer`、`20s` 超时、`10 MiB` 上限）、校验 PNG 魔数、原子落盘与 7 天/200 张清理、内置跨双入口共享的 `inFlightByGroup` 单飞锁。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/screenshot-host.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/screenshot/ test/screenshot-host.test.ts
git1 commit -m "feat(screenshot): 实现宿主 QQ 消息取材、头像缓存与无网渲染客户端"
```

---

### Task 4: 机械 `/截图` 命令入口与 QQ 群权限/冷却/单飞闸

**Depends on:** `Task 3`

**Files:**
- Create: `src/commands/screenshot.ts`
- Modify: `src/commands/index.ts:1-215`
- Test: `test/screenshot-command.test.ts` (Create)

**Interfaces:**
- Consumes: `ScreenshotResult`, `ScreenshotRequest`, `ScreenshotInFlightError` (`src/screenshot/index.ts`), `ScreenshotConfig` (`src/fish-config.ts`), `platformOfChatKey`, `isGroupChatKey` (`src/channel/address.ts`)
- Produces:
  - `src/commands/screenshot.ts`:
    - `export function parseScreenshotCommand(text: string): { count?: number; theme?: "light" | "dark"; invalid?: string } | null`
    - `export function screenshotCommandAllowed(ctx, allowedGroups, master): boolean`
    - `export function runScreenshotCommand(ctx, args, deps): Promise<void>`
  - `CommandHandlerDeps`（`src/commands/index.ts`）新增可选依赖 `screenshotGroups?: ReadonlySet<string>`、`screenshotConfig?: () => ScreenshotConfig`、`renderQqScreenshot?: (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>`、`groupNameOf?: (chatKey: string) => string | undefined`

- [ ] **Step 1: Write failing tests in `test/screenshot-command.test.ts`**

测试覆盖：
1. `parseScreenshotCommand` 解析 `/截图`、`/截图 5`、`/截图 5 暗色`、`/截图 dark`、`/screenshot 3 light`，非法参数返回 `invalid`。
2. **Review Focus #4（QQ 群聊 fail-closed、scrub 顺序、冷却与 outbox 字符串契约）**：
   - 非白名单群的非主人、任意私聊（含主人私聊）、微信群发 `/截图` 一律返回 `null`（不调 `conversationFor`、不 `scrubRecentMessage`、不发回执）；
   - QQ 白名单群普通群友发 `/截图` 放行，且 `scrubRecentMessage` 同步发生在 `await conversationFor` 之前；
   - 群友在 `cooldownSeconds` 内连发第二次被拒并回执冷却提示，主人豁免冷却；
   - 捕获 `ScreenshotInFlightError` 返回进行中提示；
   - 成功时调用 `fish.enqueue(conv.id, { items: [], media: result.mediaRef, quote: false, quoteId: ctx.messageId, at: ..., key: ... })`（断言 `typeof payload.media === "string"` 且匹配 `^screenshots/`）+ `drainLoop()`；
   - `screenshot.enabled === false` 或未配置 `renderQqScreenshot` 时给简短提示不崩。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/screenshot-command.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `src/commands/screenshot.ts` and hook into `src/commands/index.ts`**

- `src/commands/screenshot.ts`：强制校验 `platformOfChatKey(ctx.chatKey) === "qq" && isGroupChatKey(ctx.chatKey)`，实现群白名单判定、群级冷却（主人豁免）、引用锚点与 `excludeMessageId` 组装、严格按 `OutboundPayload.media: string` 入 outbox。
- `src/commands/index.ts`：在步骤 1 放行 `/截图` & `/screenshot`，在紧邻 `/draw` 之后、非主人静默闸之前增加 `/截图` 白名单分发分支（不破坏后续非主人静默与主人命令顺序）。

- [ ] **Step 4: Run command tests**

Run: `node --test test/screenshot-command.test.ts test/commands.test.ts test/local-draw-command.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/commands/screenshot.ts src/commands/index.ts test/screenshot-command.test.ts
git1 commit -m "feat(commands): 新增 /截图 QQ 群聊命令与冷却保护"
```

---

### Task 5: 主鱼群聊工具 `screenshot_messages` 四件套与静态工具面隔离

**Depends on:** `Task 3`

**Files:**
- Create: `src/tools/screenshot_messages/TOOL.md`
- Create: `src/tools/screenshot_messages/schema.json`
- Create: `src/tools/screenshot_messages/messages.json`
- Create: `src/tools/screenshot_messages/tool.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/tools/loader.ts:90-145`
- Modify: `src/tools/catalog.ts:40-50`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts:80-190,240-260`
- Modify: `test/static-tool-surface.test.ts`
- Modify: `test/tools.test.ts`
- Test: `test/screenshot-tool.test.ts` (Create)

**Interfaces:**
- Consumes: `ScreenshotRequest`, `ScreenshotResult` (`src/screenshot/index.ts`), `ScreenshotConfig` (`src/fish-config.ts`)
- Produces:
  - `src/tools/screenshot_messages/tool.ts`: `export function createScreenshotMessagesTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined`
  - `ToolPackageDeps` / `FishOptions` 新增可选字段 `renderQqScreenshot?: (req: ScreenshotRequest, signal?: AbortSignal) => Promise<ScreenshotResult>`、`screenshotConfig?: () => ScreenshotConfig`、`groupNameOf?: (chatKey: string) => string | undefined`
  - `GROUP_ONLY_TOOL_NAMES` 新增 `"screenshot_messages"`（群聊专属 5 个）

- [ ] **Step 1: Write failing tests in `test/screenshot-tool.test.ts` and update `test/static-tool-surface.test.ts` & `test/tools.test.ts`**

测试覆盖：
1. `test/screenshot-tool.test.ts`：
   - 缺 `deps.renderQqScreenshot` 时 `createScreenshotMessagesTool` 返回 `undefined`；
   - `screenshot.enabled === false` 时返回明确提示不调用渲染器；
   - 非 QQ 群聊（私聊/微信/未知 chatKey）兜底拒绝；
   - 正常调用将 `count` 按 `screenshot.maxMessages` 封顶、透传工具 `signal`、返回 `ref: "screenshots/..."` 与 `messageCount`（含截断提示），且 `ref` 可直接通过 `say_media` 校验。
2. **Review Focus #5**：更新 `test/static-tool-surface.test.ts` 与 `test/tools.test.ts`：
   - 未注入 `renderQqScreenshot` 时保持既有 14 群聊 / 11 私聊零回归；注入 `renderQqScreenshot` 桩时群聊可见工具含 `screenshot_messages`（15 个）、私聊静态剔除全部 5 个 `GROUP_ONLY_TOOL_NAMES`（私聊仍 11 个）；
   - `screenshot_messages` 在 `skipsSeenLinkHarvest` 集合中。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/screenshot-tool.test.ts test/static-tool-surface.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `src/tools/screenshot_messages/` four-piece package and register across loader/catalog/tool-surface**

- 编写四件套：`TOOL.md`、`schema.json`（无顶层 `oneOf`/`allOf`/`anyOf`）、`messages.json`（每个 key 均在 `tool.ts` 中真实引用，通过 `test/prompts.test.ts` 死文案守卫）、`tool.ts`（入口二次核验 `platformOfChatKey === "qq" && isGroupChatKey`，透传 `signal`）。
- 登记 `src/tools/loader.ts` `FACTORIES`，加入 `src/tools/catalog.ts` `GROUP_ONLY_TOOL_NAMES`，透传 `src/fish/types.ts` → `src/fish/tool-surface.ts`（并加入 `skipsSeenLinkHarvest`）。

- [ ] **Step 4: Run tool surface, prompt, and schema guards**

Run: `node --test test/screenshot-tool.test.ts test/static-tool-surface.test.ts test/tools.test.ts test/prompts.test.ts && npm run typecheck && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/screenshot_messages/ src/tools/types.ts src/tools/loader.ts src/tools/catalog.ts src/fish/types.ts src/fish/tool-surface.ts test/screenshot-tool.test.ts test/static-tool-surface.test.ts test/tools.test.ts
git1 commit -m "feat(tools): 新增 screenshot_messages 群聊直通工具并接入静态隔离"
```

---

### Task 6: 全链路接线（含 `pipeline.ts` 与超时覆盖）及全量验收

**Depends on:** `Task 4`, `Task 5`

**Files:**
- Modify: `src/inbound/pipeline.ts:95-145,310-325`
- Modify: `src/app/state.ts:210-240,540-580`
- Modify: `src/app/runtime.ts:280-330`
- Modify: `src/app/boot.ts`（透传 `renderQqScreenshot` / `screenshotConfig` / `groupNameOf` 及 `toolTimeoutOverrides.screenshot_messages = 45`）
- Modify: `AGENTS.md`（同步工具面与 `yugang-renderer` sidecar 契约）
- Test: `test/screenshot-integration.test.ts` (Create)

**Interfaces:**
- Consumes: `createQqScreenshotService` (`src/screenshot/index.ts`), `SCREENSHOTS_MEDIA_ROOT`, `AVATARS_MEDIA_ROOT` (`src/paths.ts`)
- Produces: 仅在配置了 `RENDERER_URL` 时创建 `qqScreenshotService` 并完整透传至 `pipeline.ts` → `commands` 与 `boot.ts` → `openFish`

- [ ] **Step 1: Write failing integration test in `test/screenshot-integration.test.ts`**

测试覆盖：
- 启动本地 `createRendererServer({ token: "test-tok", renderHtmlToPng: stubPng })` + 桩 `OneBot`，端到端验证：
  1. 群友引用消息发 `/截图 2 暗色` → `createInboundPipeline` → `createCommandHandler` → `createQqScreenshotService` → HTTP POST `/render/qq-messages`（带 Bearer）→ PNG 落盘 `screenshots/` → 入 outbox 且 `payload.media` 为相对字符串 `"screenshots/..."`；
  2. 主鱼在 QQ 群调用 `screenshot_messages` 拿到 `ref`，随后调用 `say_media(ref)` 成功入 outbox；
  3. **Review Focus #5**：断言 `boot.ts` 中 `toolTimeoutOverrides.screenshot_messages === 45`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/screenshot-integration.test.ts`
Expected: FAIL。

- [ ] **Step 3: Wire `pipeline.ts`, `state.ts`, `runtime.ts`, `boot.ts`, and update `AGENTS.md`**

- `src/inbound/pipeline.ts`：`InboundPipelineDeps` 新增可选字段 `screenshotGroups`、`screenshotConfig`、`renderQqScreenshot`、`groupNameOf` 并透传给 `createCommandHandler`。
- `src/app/state.ts`：读取 `RENDERER_URL`、`RENDERER_TOKEN`，仅在 `rendererUrl` 非空时实例化 `qqScreenshotService = createQqScreenshotService(...)`。
- `src/app/runtime.ts`：在 `createInboundPipeline` 注入 `screenshotGroups: new Set(state.config.groups)`、`screenshotConfig: () => state.fishConfig().screenshot`、`renderQqScreenshot: state.qqScreenshotService`、`groupNameOf`。
- `src/app/boot.ts`：在 `openFish` 注入 `renderQqScreenshot`、`screenshotConfig`、`groupNameOf`，并在 `toolTimeoutOverrides` 中加入 `screenshot_messages: 45`。
- 同步更新 `AGENTS.md`。

- [ ] **Step 4: Run full test suite, typecheck, and prompt validation**

Run: `npm test && npm run typecheck && npm run prompts`
Expected: 全部 PASS、零类型错误、提示词与工具契约全绿。

- [ ] **Step 5: Commit**

```bash
git1 add src/inbound/pipeline.ts src/app/state.ts src/app/runtime.ts src/app/boot.ts AGENTS.md test/screenshot-integration.test.ts
git1 commit -m "feat(app): 接线无网渲染服务与消息截图双入口"
```

---

## Stage ① 计划评审记录

- **评审员**：`pi-worker heavy`（`Kimi-K3.1-Pro`，只读审查，2026-12-19）
- **已全部合入的关键修订**：
  1. 显式锁定 Phase 1 为前置合入依赖，并在 `src/media/video-download.ts` 新增独立 `ALLOWED_QQ_AVATAR_DOMAINS = ["q1.qlogo.cn"]` 与 `downloadQqAvatarBytes`（解决既有 `downloadQqMediaBytes` 白名单不含 `q1.qlogo.cn` 的阻断点）；
  2. 修正 outbox `media` 契约：改为相对 `MEDIA_ROOT` 的字符串 `media: result.mediaRef`（对齐 `OutboundPayload` 与 `emit.ts`）；
  3. 补齐 `src/inbound/pipeline.ts`（`InboundPipelineDeps` → `createCommandHandler`）接线链路；
  4. 明确 `/截图` 与 `screenshot_messages` 均为 **QQ 群聊专属 fail-closed**（私聊/微信/未知会话一律拒/静默），消除 `groupId`-only 矛盾；
  5. 闭合超时预算：在 `boot.ts` 的 `toolTimeoutOverrides` 加入 `screenshot_messages: 45`，宿主页预取 8s + 渲染 20s 全链路透传 `signal`；
  6. 修正 `cdp.mjs` 测高顺序：先设 `440px` 视口 → `setDocumentContent` → 等待 `document.fonts.ready` 与 `<img>.decode()` → 测高 → 2× DPR 截 PNG，超 8000px 显式 `X-Yugang-Truncated: 1`；
  7. 补齐 `Dockerfile.renderer`（创建 uid/gid 501、`HOME=/tmp`）与 `compose.yaml`（`init: true`）、进程组 `process.kill(-pid)` 清理、`RENDERER_TOKEN` 默认 fail-closed 401、跨双入口共享群级单飞锁、缺 `group_id` fail-closed、CQ 字符串兼容、头像原子写盘与真实 MIME 保持、截图目录 7 天 / 200 张磁盘保留清理；
  8. 明确部署后在 macmini 执行真实 Chromium 冒烟验收与僵尸进程检查。
- **未决遗留项**：无。
