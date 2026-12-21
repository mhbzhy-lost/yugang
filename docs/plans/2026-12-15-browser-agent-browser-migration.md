# 浏览器控制面切换 `agent-browser` v0.45.1 与架构瘦身实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将隔离浏览器侧车底层从自建 Playwright 替换为 `vercel-labs/agent-browser` v0.45.1（Rust 原生 Linux ARM64），同时彻底清除过度设计（多人格 profile/`_shared`/revision/revoke、子代理截屏与 `browserScreenshotSend`、`/eh/fetch` 与浏览器引擎耦合、抓包双轨与无条件分片、冗余动作、`login-sync` 容器桥接胶水与 `browser-audit` delta 重放），在零妥协守住 SSRF 与脱敏红线的前提下将浏览器子系统核心代码量削减约 65%（~8.1k → ~2.8k）。

**Architecture:** `browser` 容器保留薄 HTTP 壳 + 既有 `guard-proxy.mjs`（HTTP+CONNECT+Upgrade 双层 SSRF + IP 钉连 + Clash Fake-IP 兼容）+ `ssrf.mjs`，底层浏览器动作与会话生命周期外包给单一共享 profile 的 `agent-browser@0.45.1`（基于含原生 Linux ARM64 Chromium 的固定 `@sha256:` 基础镜像与全局可读 `AGENT_BROWSER_EXECUTABLE_PATH`，每次 `runId` 切换强制 `closeSession()` 清场防跨群泄漏，新 daemon 首次启动必带完整代理与安全启动参数执行 `state load`）。`/eh/fetch` 拆为脱离浏览器引擎与单飞锁的纯 Node 受控 HTTP 客户端（含 DNS 全记录 `isBlockedIp` 防重绑定与逐跳 Cookie 重算）；抓包落沙盒仍经 `fish` 中转但简化为单轨（`snapshot` 或 `read` Markdown）+ 按需 15KB 分片；登录态同步改为原子直写单一 `0600` `storage-state.json`（远端 `--ssh` 走先读远端合并 + stdin `umask 077` 原子替换）。

**Tech Stack:** Node.js >=22.13 (native TypeScript execution, `node:test`, `node:assert/strict`), `vercel-labs/agent-browser@0.45.1` (Rust CLI + per-session daemon, Linux ARM64 Chromium), Docker Compose (`compose.yaml`, `docker/Dockerfile.browser`), `AGENTS.md` security & config contracts.

**Spec:** 本会话与用户逐项拍板确认的浏览器换型与废弃清单（2026-12-15，已合入阶段① `swarm carbon` 独立评审修订）：
1. **引擎替换**：`browser-server` 动作引擎从自建 Playwright 切换为 `agent-browser@0.45.1`，保留容器内薄 HTTP 入口 + 常量时间 Bearer 鉴权 + 20MB 请求体上限 + 全局单飞 `inFlightRun`（`409 { ok: false, error: "busy" }`）+ `guard-proxy.mjs` / `ssrf.mjs`。
2. **废弃多人格 profile + `_shared` 全家桶**：删除 `storage-merge.mjs`、`profile-meta.mjs`、离线水合（`hydrateOriginsOffline`/`collectStorageStateOffline`/`clearDomainsOffline`）、`_shared` 同步、`/profile/list`、`/profile/shared/revoke` 与 `.yugang-storage-state.json` 兼容，收敛为单一共享 profile（`/profiles/default`）。
3. **彻底移除截屏与 `browserScreenshotSend`**：从子代理动作集与侧车移除 `screenshot` 动作、删 `compose.yaml` 的 `/media/browser` 挂载、删 `fish-config` 的 `browserScreenshotSend` 受控字段（纳入退役旧键告警兼容存量配置）及全部透传与 `config` 工具特判；`say_media` 改为无条件硬拒绝 `browser/` 路径并同步清理 `TOOL.md`/`messages.json`，保留 `BROWSER_MEDIA_ROOT` 与 `sandbox_import` 静态围栏兼容历史存档。
4. **`/eh/fetch` 彻底解耦**：脱离浏览器引擎与 `browser-shared.ts` 全局单飞锁，改为纯 Node 受控 `https:` HTTP 客户端（从单一 `storage-state.json` 逐跳按当前跳域名/路径读取未过期及 `expires <= 0` 会话 cookie，支持精确与子域白名单、DNS `isBlockedIp` 校验防重绑定、≤5 跳逐跳复验、HTML ≤2MB / 图片 ≤12MB 封顶与 `resolveXSearchProxy` 代理选择）；完整保留 `eh_browse/parser.ts` 与 `<MEDIA_ROOT>/eh/` 落盘，清理 `eh_browse/messages.json` 死文案。
5. **抓包落沙盒单轨 + 按需分片**：`sandbox-sink.ts` 改为单轨 `rawContent`（普通动作步落精简 a11y 快照，`read` 动作落干净 Markdown）；≤15KB 直接写单文件 `browser/<runId>/step-NN.txt`（或 `.md`），仅超 15KB 时切分 `p1/p2`；保留双遍 `redactSecrets`、`sanitizeSandboxOutput`、URL 脱敏与 `index.json`。
6. **子代理动作集精简为 9 个**：保留 `navigate`、`click`、`type`（合并 `press`，`text`/`key`/`submit` 均非必填以支持页面级纯按键）、`scroll`、`wait`、`tabs`、`switch_tab`、`snapshot`，新增 `read`（干净 Markdown 正文）；删除 `select`、`back`、`press`、`screenshot`。
7. **简化 `login-sync`**：废弃 Netscape `cookies.txt` 解析、域过滤、`_shared`/`persona`/`revoke`/`list` 与 `docker compose exec -T browser node -e` 三通道胶水；保留本机有头登录（过 Cloudflare/Turnstile）、Playwright `storageState` / Cookie-Editor JSON 导入与剪贴板读取后清空，改为原子直写 `0600` `var/browser-profiles/default/storage-state.json`（远端 `--ssh` 先读远端合并再经 stdin 原子落盘，不依赖宿主机不可达的 `:9333` 端口）。
8. **精简 `browser-audit.ts`**：删除 120 行硬解析 `fish.db` `pi-durable` delta 编码的历史映射重放，缺 `details.chatKey` 的旧记录直接回退显示 `conversation_id`（并保留 `--chat <裸群号>` 后缀匹配覆盖）。

## Global Constraints

- **执行顺序**：本计划推荐在计划 A（`docs/plans/2026-12-15-pi-schema-config-and-shared-lib.md`）之后执行以直接复用 `src/lib/{fs,http,redact}.ts`；若独立先行执行，Task 2/3/6 必须自备带 `mode: 0o600` + `chmodSync` 的原子写（**严禁**裸调无权限参数的 `runtime-helpers.ts:writeJsonAtomic`）、复用 `src/media/draw-remote/redact.ts:redactSecrets` 与带 `AbortSignal` 的封顶读取。
- 所有代码修改必须通过 `npm test`、`npm run prompts` 与 `npm run typecheck`，且**每个 Task 独立提交时均保持 `npm test` 与 `npm run typecheck` 全绿**（不留中间态断链提交）。
- Git 优先使用 `git1`（不可用时回退 `git`）；commit 格式 `type(scope): 中文祈使句`，≤50 字，无 AI 署名。
- `compose.yaml` 必须固定基础镜像 `@sha256:` digest、零 named volume、`TZ=Asia/Shanghai`、`NO_PROXY` 必须保留 `browser` 等全部内网服务名；`browser` 服务严禁发布宿主 `ports:`、严禁接入 `sandbox-net`、严禁挂载 `.env` / `./config` / `fish.db`。
- 删减 `fish.config.json` 受控字段（`browserScreenshotSend`）四处必同步：`src/fish-config.ts`（并加退役键告警兼容旧配置）、`src/tools/config/TOOL.md`、`fish.config.example` 及全部透传链（含 `src/tools/config/tool.ts`）。
- 失去 Playwright `context.route`（`installContextGuards`）后，**必须等价补齐六项浏览器级安全防线**：
  1. 仅允许 `http:`/`https:` 导航（拒绝 `file:`/`chrome:`/`javascript:`/`ftp:`），且**每步动作后必复核 `validateBrowserUrl(finalUrl)`**（防点击/切 tab 落入 `data:`/`blob:` 或非公网页仍抓正文）；
  2. `--proxy-bypass-list=<-loopback>` 防回环绕过代理；
  3. `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` 与 `--disable-webrtc` 防 STUN/UDP 穿透代理；
  4. 禁下载真实落地（只读 `0500` 空下载目录 `--download-path /run/no-downloads` 或会话启动后立即 CDP `Browser.setDownloadBehavior(deny)`），防止网页下载写爆 `/tmp` 256MB tmpfs；
  5. **跨 `runId` 强清场防跨群泄漏**：`runId` 切换与 `createBrowserTool` `finally` 必须调用 `closeSession()` 收掉旧 daemon，防止 A 群残留标签页被 B 群读取；
  6. 每次新 daemon 启动（若 `storage-state.json` 存在）必在**带完整代理与安全启动参数的命令**上执行 `state load`，防止无代理裸奔或 `closeSession()` 后丢失 `expires: -1` 会话 Cookie。
- 出站链接白名单红线不变：`src/fish/tool-surface.ts` 对 `browser`、`eh_browse`、`sandbox_*` 继续跳过通用 `withSeenLinkHarvest`，仅对经 `validateBrowserUrl` 与 `hasSensitiveUrlCredentials` 双重核验的 `verifiedFinalUrls` 显式调用 `recordSeenLinks`。
- **禁止**把 `agent-browser` 的 `download`、`upload`、`eval`（或任意命令直通）暴露给子代理模型。

## Review Focus

1. **容器运行态 UID `501` + `HOME=/tmp` tmpfs + `linux-arm64` 浏览器路径与 CLI 参数实测**：构建态绝不能把浏览器装进 `/root`；必须使用含原生 `linux-arm64` Chromium 的固定 digest 基础镜像并显式配置全局可读 `AGENT_BROWSER_EXECUTABLE_PATH`，且在 `Dockerfile.browser` 末尾以 UID `501` + `HOME=/tmp` 运行构建期 smoke check 实测 `agent-browser --version` 与真实启动参数，杜绝纯 stub 单测漏检未知 flag。
2. **跨群标签页清场、`state load` 代理一致性、`@ref` 前缀与 `execFile` 防卡死**：`runId` 切换必 `closeSession()`、新 daemon 首次必带完整安全参数 `state load`、`params.ref` 统一规范化补 `@`、`execFile` 设 `timeout: 25_000, maxBuffer: 8 * 1024 * 1024`、`closeSession()` 带 5s `SIGKILL` 兜底后再释放 `inFlightRun` 并返回 `409 { ok: false, error: "busy" }`。在 Task 1 测试中钉死。
3. **`ehHttpFetch` 迁入 `fish` 进程后的 DNS 重绑定与 302 跨站 Cookie 泄漏**：仅允许 `https:`、支持精确+子域白名单（`s.ehgt.org` / `*.hath.network`）、请求前 `dns.lookup({ all: true })` 拦截 `isBlockedIp`（兼容 Fake-IP/Teredo）、逐跳按当前跳 URL 重算 `Cookie` 头（不把 `exhentai.org` 凭据发往 `hath.network`）且保留 `expires <= 0` 会话 Cookie，代理走 `resolveXSearchProxy` 模式不连容器自身 loopback。在 Task 2 测试中钉死。
4. **跨模块提交零断链与存量配置/文档同步**：`ssrf.mjs`/`ssrf.ts` 中 `login-sync.ts` 依赖符号在 Task 6 重构 `login-sync.ts` 后才最终删除；Task 1 同步更新 `test/browser-config.test.ts`；Task 2 清理 `eh_browse/messages.json` 死文案；Task 5 清理 `config/tool.ts:63,225` 与 `say_media/{TOOL.md,messages.json}` 并保留 `browserScreenshotSend` 退役键兼容告警。
5. **`--ssh` 远端登录态安全合并与 `0600` 原子落盘**：不向无宿主端口映射的 `:9333` 发 HTTP 请求；远端非 `--replace` 时先读远端已有 `storage-state.json` 内存合并，再经 `ssh` + `umask 077` + `tmp && mv` 原子写 `0600`，杜绝抹掉远端其它站点 Cookie 或半截 JSON 损坏。在 Task 6 测试中钉死。

---

### Task 1: 重构 `browser-server/` 为薄 HTTP 壳 + `guard-proxy.mjs` + `agent-browser@0.45.1` 引擎

**Depends on:** `none` *(基础任务，Task 2、4、6 依赖其新协议与容器结构)*

**Files:**
- Delete: `browser-server/profile-meta.mjs`
- Create: `browser-server/agent-browser-runner.mjs`
- Modify: `browser-server/server.mjs`
- Modify: `docker/Dockerfile.browser`
- Modify: `compose.yaml:164-202`
- Test: `test/browser-agent-runner.test.ts` (Create), `test/browser-config.test.ts` (Modify), `test/browser-shared-credentials.test.ts` (Delete), `test/browser-server-wait.test.ts` (Delete)

*(注：`browser-server/storage-merge.mjs` 与 `browser-server/ssrf.mjs` / `src/browser/ssrf.ts` 中的旧登录态符号在 Task 6 重构 `login-sync.ts` 后统一删除，确保 Task 1–5 每次提交全仓 `npm test` 与 `typecheck` 零断链。)*

**Interfaces:**
- Consumes: `browser-server/guard-proxy.mjs` (`startGuardProxy`), `browser-server/ssrf.mjs` (`validateBrowserUrl`, `validateRunId`, `isBlockedHost`, `isBlockedIp`)
- Produces:
  - `browser-server/agent-browser-runner.mjs`:
    - `export const ALLOWED_ACTIONS = ["navigate", "click", "type", "scroll", "wait", "tabs", "switch_tab", "snapshot", "read"] as const`
    - `export function normalizeRef(ref: unknown): string | undefined`（校验非空 ref 标识，统一补全 `@` 前缀如 `"e12"` → `"@e12"`，已有 `"@"` 不重复加）
    - `export function buildAgentBrowserArgs(opts: { profileDir: string; proxyUrl: string; downloadDir: string; executablePath?: string; session?: string }): string[]`（包含 `--session default`、`--profile`、`--proxy`、`--download-path <只读 0500 目录>`、`--content-boundaries`、以及经构建期实测核验的 `--args`：`--no-sandbox,--disable-gpu,--proxy-bypass-list=<-loopback>,--force-webrtc-ip-handling-policy=disable_non_proxied_udp,--disable-webrtc`；支持 `executablePath` 经 env `AGENT_BROWSER_EXECUTABLE_PATH` 透传）
    - `export type ActionResult = { ok: true; action: string; requestUrl?: string; finalUrl: string; title: string; status?: number; content: string; contentKind: "snapshot" | "markdown"; tabs?: Array<{ index: number; url: string; title: string; active: boolean }> } | { ok: false; action: string; requestUrl?: string; error: string }`
    - `export function createAgentBrowserRunner(opts: { profileDir: string; stateFilePath: string; proxyUrl: string; downloadDir: string; execCli?: CliExecutor }): { executeAction(req): Promise<ActionResult>; closeSession(): Promise<void> }`
      - 每次 `execFile` 设 `timeout: 25_000`、`maxBuffer: 8 * 1024 * 1024` 与 `signal`；
      - `runId` 变化或新 daemon 首次启动时：先确保旧 session 已 `closeSession()` 清场；若 `stateFilePath` 存在，先以**完整 `buildAgentBrowserArgs`** 启动并执行 `state load <stateFilePath>`（不依赖 `mtime` 跳过，保证 `expires: -1` 会话 Cookie 在重开 daemon 后必定加载）；
      - `type` 动作运行时校验：传了 `text` 要求 `ref`/`selector` 执行 `fill` + 可选 `key`/`submit`；未传 `text` 仅传 `key` 允许无 `ref`/`selector` 直接页面级 `press <key>`；两者均空报错；
      - 每步动作结束后必执行 `get url` 并复核 `validateBrowserUrl(finalUrl)`，非合法公网 `http(s)` URL 立即报错不返回页面正文；输出截断至 `512KB`；
      - `closeSession()` 调 `agent-browser --session default close` 并配 5s 硬超时 `SIGKILL` 兜底，串行化等待退出后再返回。
  - `browser-server/server.mjs` HTTP 端点（非 `/health` 全强制常量时间 Bearer 鉴权 + 20MB body 上限 + `inFlightRun` 单飞互斥返回 `409 { ok: false, error: "busy" }`）：
    - `GET /health` → `{ ok: true, engine: "agent-browser" }`
    - `POST /session/action` → `{ runId, step, action, params }`（无 `persona` 参数，支持 9 动作；`runId` 切换时自动先 `closeSession()` 清场）
    - `POST /session/abort` → `{ runId }`（校验 `runId`，调用 `runner.closeSession()` 并在 `finally` 释放 `inFlightRun`）
    - `POST /session/close` → `{ runId }`（正常收口并释放 `inFlightRun`）

- [ ] **Step 1: Write the failing test**

Create `test/browser-agent-runner.test.ts`，覆盖：
1. `buildAgentBrowserArgs` 断言强制包含 `--proxy`、`--profile`、`--download-path`、`--content-boundaries`、`--proxy-bypass-list=<-loopback>`、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`、`--disable-webrtc`；
2. 动作白名单拒绝 `screenshot`、`select`、`back`、`press`、`download`、`upload`、`eval`；
3. `navigate` 拒绝 `file:///etc/passwd`、`chrome://settings`、`javascript:alert(1)`、`http://127.0.0.1:8090`、`http://dailyhot:6688`；动作后 `finalUrl` 若落入 `data:`/`blob:`/`http://127.0.0.1/` 被后置 `validateBrowserUrl` 拦截；
4. `normalizeRef("e12") === "@e12"`、`normalizeRef("@e12") === "@e12"`；
5. 注入 stub `execCli` 验证：
   - `type` 支持有 `text`（要求 `ref`/`selector`）与无 `text` 仅传 `key: "Escape"`（页面级 `press`）；
   - `read` 返回 `contentKind: "markdown"`，其余交互动作返回 `contentKind: "snapshot"`，超 512KB 截断；
   - `runId` 从 `run-a` 切到 `run-b` 必定先调用 `closeSession()` 清场，且新 daemon 首次启动若 `storage-state.json` 存在必带完整 `--proxy`/`--args` 执行 `state load`；
   - 超时或 `/session/abort` 必定触发 `closeSession()` 并释放 `inFlightRun`（后续请求不再 `409`）；并发冲突返回 `409 { ok: false, error: "busy" }`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-agent-runner.test.ts`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../browser-server/agent-browser-runner.mjs`

- [ ] **Step 3: Implement `agent-browser-runner.mjs`, slim `server.mjs`, update Docker/Compose & `test/browser-config.test.ts`**

- 删除 `browser-server/profile-meta.mjs`；
- 实现 `browser-server/agent-browser-runner.mjs` 与薄壳 `browser-server/server.mjs`（~300–400 行，保留 `startGuardProxy`、Bearer 常量时间鉴权、20MB 请求体封顶、单飞锁 409 busy；删除 Playwright import、离线水合、`_shared` 路由、`/eh/fetch` 与截屏落盘）；
- 更新 `docker/Dockerfile.browser`：
  - 基于含原生 Linux ARM64 Chromium 的固定 `@sha256:` 基础镜像（如 `node:24-bookworm-slim@sha256:...` + `apt-get install -y chromium` + `npm i -g agent-browser@0.45.1`），设置全局可读的 `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium` 与只读 `0500` 空目录 `/run/no-downloads`；
  - 在 `Dockerfile.browser` 末尾增加以 `USER 501:501`、`HOME=/tmp` 运行的构建期 smoke check（实跑 `agent-browser --version` 并校验 `buildAgentBrowserArgs` 参数可被真实 CLI 接受，杜绝 `clap` 未知参数线上炸锅）；
- 更新 `compose.yaml` 的 `browser` 服务：移除 `./var/media/browser:/media/browser` 挂载，将 `PLAYWRIGHT_BROWSERS_PATH` 替换为 `AGENT_BROWSER_EXECUTABLE_PATH: /usr/bin/chromium`，保持 `user: "501:501"`、`HOME: /tmp`、`cap_drop: [ALL]`、零 `ports:`；
- 同步更新 `test/browser-config.test.ts`（适配 `Dockerfile.browser` 与 `compose.yaml` 新契约，保留无 `ports:` 与 `NO_PROXY` 守卫），删除 `test/browser-shared-credentials.test.ts` 与 `test/browser-server-wait.test.ts`。

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/browser-agent-runner.test.ts test/browser-ssrf.test.ts test/browser-config.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add browser-server/agent-browser-runner.mjs browser-server/server.mjs docker/Dockerfile.browser compose.yaml test/browser-agent-runner.test.ts test/browser-config.test.ts
git1 rm browser-server/profile-meta.mjs test/browser-shared-credentials.test.ts test/browser-server-wait.test.ts
git1 commit -m "refactor(browser): 侧车切换 agent-browser 并废弃多人格与离线水合"
```

---

### Task 2: `/eh/fetch` 彻底脱离浏览器引擎与单飞锁

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/eh_browse/eh-http.ts`
- Modify: `src/tools/eh_browse/tool.ts`
- Modify: `src/tools/eh_browse/messages.json`
- Modify: `src/tools/eh_browse/TOOL.md`
- Modify: `src/tools/types.ts`（`ToolPackageDeps` 增加可选 `ehFetch` 注入钩子）
- Test: `test/browser-eh-fetch.test.ts`, `test/eh-browse.test.ts`

**Interfaces:**
- Consumes: `src/browser/ssrf.ts` (`validateBrowserUrl`, `isBlockedIp`), `src/lib/http.ts` (`readBytesCapped`, `readBodyCapped`), `src/media/proxy-fetch.ts` (`createProxyFetch`), `src/external/x-search.ts`（或同源 `resolveProxyUrl` 逻辑，容器内优先 `HTTPS_PROXY` 避开宿主机 loopback `BROWSER_PROXY`）, `src/paths.ts` (`BROWSER_PROFILES_ROOT`)
- Produces:
  - `src/tools/eh_browse/eh-http.ts`:
    - `export const EH_HTML_HOST_RULES = ["e-hentai.org", "exhentai.org"] as const`
    - `export const EH_IMAGE_HOST_RULES = ["e-hentai.org", "exhentai.org", "ehgt.org", "hath.network"] as const`
    - `export function isAllowedEhHost(hostname: string, mode: "html" | "image"): boolean`（精确匹配 `hostname === rule` 或子域后缀 `hostname.endsWith("." + rule)`，放行 `s.ehgt.org`、`*.hath.network`）
    - `export function readEhCookiesFromState(stateFilePath: string, targetUrl: URL): string`（按当跳 `targetUrl` 的 `hostname`、`pathname` 与 `secure` 匹配 `var/browser-profiles/default/storage-state.json` 中 cookie；**将 `expires === undefined || expires <= 0` 视为有效会话 Cookie**；绝不把 `exhentai.org` 凭据发给 `hath.network` 或其他站点）
    - `export async function ehHttpFetch(opts: { url: string; mode: "html" | "image"; stateFilePath?: string; proxyUrl?: string; timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch; lookupImpl?: typeof dns.lookup }): Promise<{ finalUrl: string; status: number; contentType: string; html?: string; bytes?: Buffer }>`
      - **仅允许 `https:` URL**；
      - 每跳均校验 `validateBrowserUrl` + `isAllowedEhHost` + `dns.lookup(host, { all: true })` 拦截任何命中 `isBlockedIp` 的解析记录（上游代理模式下仅豁免 `198.18.0.0/15` Fake-IP 与 `2001::/32` Teredo 噪声，防 `*.hath.network` DNS Rebinding 打穿 `fish` 侧 `sandbox-net`/`127.0.0.1:18190`）；
      - `redirect: "manual"` 最多 5 跳，**每跳按当跳 `URL` 重算 `Cookie` 请求头**；
      - HTML ≤2MB / 图片 ≤12MB 封顶读取；不经过 `browser-shared.ts` 全局单飞锁。

- [ ] **Step 1: Write the failing test**

更新 `test/browser-eh-fetch.test.ts` 与 `test/eh-browse.test.ts`，覆盖：
1. `isAllowedEhHost` 放行 `e-hentai.org`、`s.ehgt.org`、`abc.hath.network`，拒绝 `evil-e-hentai.org`；
2. `readEhCookiesFromState` 保留 `expires: -1` 会话 Cookie、丢弃已过期 Cookie，且对 `abc.hath.network` 绝不附加 `exhentai.org` Cookie；
3. `ehHttpFetch` 拒绝 `http:` 明文、非白名单域与 DNS 解析命中 `127.0.0.1` / `172.18.0.5` 的恶意 `*.hath.network` 域名；
4. 302 重定向到内网/非白名单域立即拒绝；302 从 `exhentai.org` 跳到 `abc.hath.network` 时第二跳请求不带 `exhentai.org` Cookie；超 5 跳拒；超 2MB HTML / 超 12MB 图片取消流并报错；
5. `eh_browse` 工具经 `deps.ehFetch` 离线可测，且与 `browser` 工具并发时不互斥。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-eh-fetch.test.ts test/eh-browse.test.ts`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/tools/eh_browse/eh-http.ts`

- [ ] **Step 3: Implement `eh-http.ts`, decouple `eh_browse`, clean dead messages**

- 实现 `src/tools/eh_browse/eh-http.ts`；
- 修改 `src/tools/eh_browse/tool.ts` 改调 `deps.ehFetch ?? ehHttpFetch`，移除 `tryAcquireBrowserLock` 与 `createHttpBrowserClient` 依赖；保持 `parser.ts`、`detectImageExtFromBytes`、`isEhPlaceholderImage`、`recordSeenLinks` 与 `<MEDIA_ROOT>/eh/` 落盘不变；
- 清理 `src/tools/eh_browse/messages.json` 中已无引用的死文案（如 `eh_browse_busy` / `eh_browse_unavailable`，满足 `test/prompts.test.ts:396` 死文案守卫），更新 `src/tools/eh_browse/TOOL.md:3` 去掉“复用 browser 侧车”表述；
- 在 `src/tools/types.ts` 的 `ToolPackageDeps` 中增加可选 `ehFetch?: typeof ehHttpFetch`。

- [ ] **Step 4: Run tests, prompt check, and typecheck**

Run: `node --test test/browser-eh-fetch.test.ts test/eh-browse.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/eh_browse/ src/tools/types.ts test/browser-eh-fetch.test.ts test/eh-browse.test.ts
git1 commit -m "refactor(eh_browse): 拆离浏览器引擎与单飞锁为独立受控 HTTP 客户端"
```

---

### Task 3: 同步更新 `sandbox-sink.ts`（单轨 + 按需分片）、`client.ts`、`agent.ts`、`agents/browser/` 与 `tools/browser/`

**Depends on:** `Task 1`, `Task 2` *(合并原 Task 3 与 Task 4 为单次原子切换提交，彻底消除 `saveStepCapture`、`client.ts` 与 `agent.ts` 的中间态 `typecheck` 断链)*

**Files:**
- Modify: `src/browser/client.ts`
- Modify: `src/browser/sandbox-sink.ts`
- Modify: `agents/browser/tools.json`
- Modify: `agents/browser/system.md`
- Modify: `src/browser/agent.ts`
- Modify: `src/tools/browser/tool.ts`
- Modify: `src/tools/browser/TOOL.md`
- Modify: `src/records/browser-audit.ts:34`（兼容历史库可选 `screenshotRelPath?: string`，防删字段后 `typecheck` 报 `TS2339`）
- Test: `test/browser-sandbox-sink.test.ts` (Create), `test/browser-agent.test.ts` (Modify), `test/browser-tool.test.ts` (Modify)

**Interfaces:**
- Consumes: Task 1 侧车 9 动作单轨契约、Task 2 已解耦的 `eh_browse`、`src/sandbox/client.ts` (`SandboxClient`, `sanitizeSandboxOutput`)、`src/lib/redact.ts` (`redactSecretsTwice`, `redactSecrets`)
- Produces:
  - `src/browser/client.ts`：移除 `ehFetch`、`persona`、`snapshot`/`text`/`screenshotRelPath`；`BrowserActionResult` 改为单轨 `{ ok: true; action: string; requestUrl?: string; finalUrl: string; title: string; status?: number; content?: string; contentKind?: "snapshot" | "markdown"; tabs?: BrowserTabInfo[] }` 并在 `action()` 中解析透传 `content` 与 `contentKind`；`close(runId?: string, signal?: AbortSignal)` 改为发 `{ runId }`。
  - `src/browser/sandbox-sink.ts`：`saveStepCapture(step, meta, rawContent?, contentKind?, signal?)`——清洗后 ≤15KB 写单文件 `browser/<runId>/step-NN.md`（`markdown`）或 `step-NN.txt`（`snapshot`），>15KB 按需切分 `step-NN-p1.<ext>`、`p2.<ext>`…；保留双遍脱敏、URL 敏感参数脱敏与 `index.json`。
  - `agents/browser/tools.json`：恰好 9 个动作——`navigate`、`click`、`type`（`properties: { ref, selector, text, key, submit }`，**无 `required`** 以兼容页面级纯按键与禁止顶层 `oneOf`/`anyOf` 约束）、`scroll`、`wait`、`tabs`、`switch_tab`、`snapshot`、`read`。
  - `src/browser/agent.ts` & `src/tools/browser/tool.ts`：移除 `screenshots` 收集、`screenshotRelPath`、`allowScreenshotSend` 分支与向 sidecar 传 `persona`；`createBrowserTool` 在 `finally` 中调用 `client.close(runId)` 确保每轮结束清场；单轨 4KB 观测截断；仅对 `verifiedFinalUrls` 显式调用 `recordSeenLinks`。

- [ ] **Step 1: Write the failing tests**

1. Create `test/browser-sandbox-sink.test.ts`：断言 ≤15KB 单文件无 `-p1` 后缀、>15KB 按需分片不截断多字节中文、双遍脱敏捕获零宽打断密钥、缺 client 时优雅降级返回 `warning`。
2. 更新 `test/browser-agent.test.ts` 与 `test/browser-tool.test.ts`：
   - 断言 `agents/browser/tools.json` 恰好声明 9 个动作（含 `read`、`tabs`、`switch_tab`，无 `screenshot`/`select`/`back`/`press`），且 `type` 无 `required`；
   - 断言 `createHttpBrowserClient` 正确解析 `content` + `contentKind` 并在 `close(runId)` 发送 `{ runId }`；
   - 断言 `runBrowserSubagent` `read` 落 `.md`、普通步落 `.txt`、单轨 4KB 截断、`createBrowserTool` `finally` 必调 `client.close(runId)` 且回执无截屏提示。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement updates across `client.ts`, `sandbox-sink.ts`, `agents/browser/*`, `agent.ts`, `tools/browser/*`**

按上方 Interfaces 同步落地全部改动，并将 `src/records/browser-audit.ts:34` 类型定义为 `BrowserToolAuditDetails["steps"][number] & { readonly screenshotRelPath?: string }` 以兼容旧库历史记录。

- [ ] **Step 4: Run tests, prompt check, and typecheck**

Run: `node --test test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts test/browser-audit.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/browser/client.ts src/browser/sandbox-sink.ts src/browser/agent.ts agents/browser/ src/tools/browser/ src/records/browser-audit.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts
git1 commit -m "refactor(browser): 统一单轨抓包落沙盒、九动作子代理与轮末清场"
```

---

### Task 4: 移除 `browserScreenshotSend` 配置面与透传链（保留存量兼容与硬拒绝围栏）

**Depends on:** `Task 3`

**Files:**
- Modify: `src/fish-config.ts` (and `src/fish-config-schema.ts` if Plan A already landed)
- Modify: `src/tools/config/TOOL.md`
- Modify: `src/tools/config/tool.ts:63, 225`
- Modify: `fish.config.example`
- Modify: `src/fish/types.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/tools/say_media/tool.ts`
- Modify: `src/tools/say_media/TOOL.md:6`
- Modify: `src/tools/say_media/messages.json:3`
- Test: `test/browser-screenshot-send.test.ts` (Modify)

**Interfaces:**
- Consumes: `src/tools/say-shared.ts` (`inBrowserMedia`), `src/paths.ts` (`BROWSER_MEDIA_ROOT` — **保留不删**)
- Produces:
  - `src/fish-config.ts`：从 `FishConfig` 与 `FISH_CONFIG_FIELDS` 移除 `browserScreenshotSend`、`BrowserScreenshotSendConfig`、`BROWSER_SCREENSHOT_SEND_DEFAULTS`、`isBrowserScreenshotSendAllowed`；将其加入 `parseFile` 退役键列表（遇到旧配置只收集告警「`browserScreenshotSend` 已随浏览器截屏功能下线，可删除」，不报错拒启）。
  - `src/tools/say_media/tool.ts`：命中 `inBrowserMedia` 无条件报错拒绝，同步更新 `say_media/TOOL.md:6` 与 `say_media/messages.json:3` 为固定拒绝文案（不引导模型去开不存在的开关）。

- [ ] **Step 1: Write the failing test**

重写 `test/browser-screenshot-send.test.ts`：
1. 存量 `fish.config.json` 含 `browserScreenshotSend: true` 或 `{ default: true, byGroup: { "123": true } }` 时，`loadFishConfig` 不抛错、不含该受控字段，且 `problems` 含 `browserScreenshotSend` 退役告警；
2. `config` 工具 `set browserScreenshotSend true` 被白名单拒绝；
3. `say_media` 对 `browser/run1/step-01.png` 无条件报错拒绝，且 `sandbox_import` 仍拒绝导入 `MEDIA_ROOT/browser/` 文件。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-screenshot-send.test.ts`
Expected: FAIL

- [ ] **Step 3: Remove `browserScreenshotSend` across all synced layers + `config/tool.ts` + `say_media` copy**

同步清理 `fish-config*.ts`、`config/TOOL.md`、`config/tool.ts:63,225`、`fish.config.example`、`fish/types.ts`、`tools/types.ts`、`app/boot.ts`、`app/runtime.ts`、`fish/tool-surface.ts`、`say_media/{tool.ts,TOOL.md,messages.json}`；保留 `src/paths.ts:BROWSER_MEDIA_ROOT` 与 `say-shared.ts:inBrowserMedia` / `sandbox_import` 静态围栏。

- [ ] **Step 4: Run tests, prompt check, and typecheck**

Run: `node --test test/browser-screenshot-send.test.ts test/browser-config.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/fish-config*.ts src/tools/config/ fish.config.example src/fish/ src/tools/ src/app/ test/browser-screenshot-send.test.ts
git1 commit -m "refactor(browser): 移除截屏群发配置开关并固化媒体硬拒绝围栏"
```

---

### Task 5: 重构 `login-sync.ts` 与 `scripts/browser-login.ts`（单 profile `0600` 原子直写 + 清理剩余 `_shared`/persona 符号与文档）

**Depends on:** `Task 1`

**Files:**
- Delete: `browser-server/storage-merge.mjs`
- Modify: `browser-server/ssrf.mjs`（删除剩余 `SHARED_PROFILE_NAME`/`RESERVED_PERSONA_NAMES`/`normalizeDomainRule`/`domainMatches`/`sanitizePersonaDirName`）
- Modify: `src/browser/ssrf.ts`（同步精简 re-export）
- Modify: `src/browser/login-sync.ts`
- Modify: `scripts/browser-login.ts`
- Modify: `src/paths.ts:38`（更新注释去掉“按人格隔离”）
- Modify: `.agents/skills/browser-login/SKILL.md`
- Modify: `.agents/skills/browser-login/references/reference.md`（同步更新为单 profile 流程，移除已废弃参数与 `/profile/list` 脚本）
- Modify: `.agents/skills/ops/SKILL.md:18, 81`（移除 `var/media/browser` 描述、补入 `browserScreenshotSend` 退役键）
- Modify: `AGENTS.md`（同步浏览器单 profile 与无截屏契约）
- Test: `test/browser-login-sync.test.ts`, `test/browser-ssrf.test.ts`

**Interfaces:**
- Consumes: `src/lib/fs.ts` (`writeJsonAtomic` with `{ fileMode: 0o600, dirMode: 0o700 }`；若先于计划 A 执行则内置同款 `flag:"wx"` + `chmodSync(..., 0o600)` 原子写), `src/paths.ts` (`BROWSER_PROFILES_ROOT`)
- Produces:
  - `src/browser/login-sync.ts`（压减至 ~250 行）：
    - `validateStorageState(raw: unknown): StorageStatePayload`（校验 Playwright `storageState` JSON：`cookies[]` + `origins[]`；保留会话 Cookie 的 `expires: -1`）
    - `parseExternalCookiesJson(rawText: string): StorageStatePayload`（支持 Playwright `storageState` JSON 与 Cookie-Editor JSON 数组；拒绝 Netscape `cookies.txt` 纯文本并给出清晰中文提示）
    - `mergeStorageStatesSimple(existing: StorageStatePayload | undefined, incoming: StorageStatePayload): StorageStatePayload`（按 `(name,domain,path)` 合并 cookies 与按 origin 合并 localStorage，保留多站点互补登录态）
    - `summarizeStorageState(state: StorageStatePayload): StorageStateSummary`（仅统计域名与条数，绝不输出 cookie value）
    - `writeSharedStorageState(state: StorageStatePayload, options?: { profileDir?: string; replace?: boolean }): { path: string; summary: StorageStateSummary }`（原子写 `var/browser-profiles/default/storage-state.json`，严格 `0600` 权限，不依赖宿主机不可达的 `:9333` 端口——下轮新 `runId` 启动 daemon 自动 `state load` 热生效）
    - `pushStorageStateOverSsh(state: StorageStatePayload, options: { sshTarget: string; remoteRoot?: string; replace?: boolean; execRunner?: ... }): Promise<{ summary: StorageStateSummary }>`（非 `--replace` 时先经 `ssh` 读取远端现有 `storage-state.json` 内存合并，再经 `ssh <host> 'umask 077 && mkdir -p ... && cat > ...tmp && mv ...tmp .../storage-state.json'` 通过 `stdin` 原子落盘 `0600`，避免 `scp` 覆盖其它站点或半截写入）

- [ ] **Step 1: Write the failing test**

重写 `test/browser-login-sync.test.ts` 并精简 `test/browser-ssrf.test.ts`：
1. `parseExternalCookiesJson` 接受 Playwright `storageState` JSON 与 Cookie-Editor JSON 数组，拒绝 Netscape `cookies.txt` 纯文本；
2. `mergeStorageStatesSimple` 合并两站点登录态保留双方 cookie 与 `expires: -1` 会话 cookie；
3. `writeSharedStorageState` 落盘权限 `0600`、不留 `.tmp`、`summarizeStorageState` 输出绝不含任何 cookie value 明文；
4. `pushStorageStateOverSsh`（注入 stub `execRunner`）断言非 `--replace` 时先读远端合并再经 stdin `umask 077 && tmp && mv` 原子写，`--replace` 跳过读取直接覆盖。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-login-sync.test.ts`
Expected: FAIL

- [ ] **Step 3: Refactor `login-sync.ts`, `scripts/browser-login.ts`, delete `storage-merge.mjs`, clean `ssrf` & docs**

- 精简 `src/browser/login-sync.ts` 与 `scripts/browser-login.ts`（保留本机有头 Chromium 登录、`--from-file`、`--delete-file`、macOS 剪贴板读取后立即 `pbcopy ""` 清空、`--replace`、`--ssh`；删除 `--shared`/`--persona`/`--domains`/`--revoke`/`--list`/`--fish` 与 `docker compose exec node -e` 三通道）；
- 删除 `browser-server/storage-merge.mjs`，同步精简 `browser-server/ssrf.mjs` 与 `src/browser/ssrf.ts`；
- 同步更新 `src/paths.ts:38`、`.agents/skills/browser-login/{SKILL.md,references/reference.md}`、`.agents/skills/ops/SKILL.md:18,81` 与 `AGENTS.md`。

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/browser-login-sync.test.ts test/browser-ssrf.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add browser-server/ssrf.mjs src/browser/ssrf.ts src/browser/login-sync.ts scripts/browser-login.ts src/paths.ts .agents/skills/ AGENTS.md test/browser-login-sync.test.ts test/browser-ssrf.test.ts
git1 rm browser-server/storage-merge.mjs
git1 commit -m "refactor(browser): 简化登录态为单 profile 原子落盘并清理共享凭据残留"
```

---

### Task 6: 精简 `src/records/browser-audit.ts` 并全量集成验收

**Depends on:** `Task 3`, `Task 4`, `Task 5`

**Files:**
- Modify: `src/records/browser-audit.ts`
- Test: `test/browser-audit.test.ts`

**Interfaces:**
- Consumes: `node:sqlite` (`DatabaseSync` 只读打开 `var/fish.db`)
- Produces: `queryBrowserAudit`、`formatBrowserAudit`（签名不变；缺 `details.chatKey` 的历史条目直接回退 `conversation_id`、`persona` 回退 `"默认"`，不再读取 `pi.session-doc` / `documents.record` 的 `fish.chats` 映射与 delta 编码）

- [ ] **Step 1: Write the failing test**

更新 `test/browser-audit.test.ts`：
1. 更新 `createFullPiDurableDb` 中原依赖 `fish.chats` 回填的 3 处旧用例（`L185-187`/`L324-338`/`L440-446` 断言缺 `details.chatKey` 时回退 `conversation_id` 与 `"默认"`，调整 `L363-432` 与删除 `L472-539` delta 重放测试）；
2. **显式保留并补充** `--chat 100` 裸群号后缀匹配测试：命中 `qq:group:100` 且绝不误命中 `qq:group:1000`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/browser-audit.test.ts`
Expected: FAIL (existing code still replays `fish.chats` instead of falling back to `conversation_id`)

- [ ] **Step 3: Remove `fish.chats` & delta replay from `src/records/browser-audit.ts`**

删除 `applySimpleChatsDelta`、`extractChatsStateFromRecord`、`loadChatsMapping`（原 ~95–224 行），`parseBrowserEntry` 缺 `details.chatKey` 时直接回退 `String(row.conversation_id)`。

- [ ] **Step 4: Run full repository verification suite**

Run: `npm test && npm run prompts && npm run typecheck`
Expected: PASS (all unit tests, prompt/manifest contracts, and TypeScript checks green)

- [ ] **Step 5: Commit**

```bash
git1 add src/records/browser-audit.ts test/browser-audit.test.ts
git1 commit -m "refactor(records): 移除浏览器审计中对 pi-durable delta 的手工重放"
```

---

## Independent Plan Review Log

- **Reviewer:** `swarm carbon` (`gemini-4-carbon-high`, read-only `reviewer-browser`)
- **Applied findings:**
  - Critical 1–5 全部合入（`client.ts` 单轨 `content`/`contentKind` + `close(runId)` + `ActionResult` 完整联合类型；解决 5 处跨模块断链与漏改文件；`Dockerfile.browser` 原生 ARM64 Chromium + `AGENT_BROWSER_EXECUTABLE_PATH` + UID 501/`HOME=/tmp` 构建期 smoke check；`ehHttpFetch` 仅 `https:` + 子域匹配 + DNS `isBlockedIp` 防重绑定 + 逐跳 Cookie 重算 + `expires <= 0` 会话 Cookie + `ToolPackageDeps.ehFetch`；跨 `runId` 必 `closeSession()` 清场 + 新 daemon 必带完整代理/安全参数 `state load` + 只读禁下载目录 + 动作后 `finalUrl` 复核 + `normalizeRef` 补 `@` + `execFile` 8MB/25s 与 5s `SIGKILL` 兜底 + `409 busy`）。
  - Suggestion 1–3 & Minor 1–2 全部合入（移除不可达的宿主机 HTTP reload、远端 `--ssh` 改先读合并 + stdin `umask 077` 原子落盘、内置 `0600` 原子写；`type` 取消 `required` 支持页面级纯按键；同步更新 `test/browser-audit.test.ts` 全部 3 处回填用例并保留裸群号匹配测试；同步清理 `say_media`/`eh_browse` 文案、`browser-login/references/reference.md`、`ops/SKILL.md` 与 `paths.ts:38`）。
- **Deferred findings:** 无。
