# 线上 Sidecar 与运维脚本脱敏行为规格

> **性质**：Room 1 脱敏外部规格。仅描述线上容器镜像 digest、Sidecar HTTP 外部协议契约、环境变量与运维命令行为，不含任何遗留源码、私有符号或内部路径。

---

## 1. 线上容器镜像与固定 Digest 清单

容器栈包含 7 个服务，均以非特权用户 `501:501`（与宿主机一致）运行，零 named volume，数据统一经宿主机 bind mount 挂载。

| 服务 | 容器名 | 线上镜像 / 基础镜像（含固定 `sha256` Digest） | 监听端口 | 网络隔离 |
| --- | --- | --- | --- | --- |
| `fish` | `yugang-fish` | 构建自 `node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`（tag: `yugang-fish:latest`） | —（出站连 OneBot WS） | `default` + `sandbox-net` |
| `sixty` | `yugang-60s` | `vikiboss/60s@sha256:4fb543c55bb0187325c564f6fc7759dbb6cb701229748f59fcd6589a6e8d11f4` | `4399`（仅内网） | `default` |
| `dailyhot` | `yugang-dailyhot` | `ghcr.io/imsyy/dailyhotapi@sha256:748fc79d29a422f512018e8a58ef1a0e20306dd6254637933960573fa37b1e5e` | `6688`（仅内网） | `default` |
| `cliproxyapi` | `yugang-cliproxyapi` | `eceasy/cli-proxy-api@sha256:fd49f56bfcfbfc424709e501f4f8c9ff6e28ff8d8d039eb75d28850201511879` | `8317`（仅内网） | `default` |
| `sandbox` | `yugang-sandbox` | 构建自 `node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`（tag: `yugang-sandbox:latest`） | `8090`（仅内网） | `sandbox-net`（`internal: true`） |
| `renderer` | `yugang-renderer` | 构建自 `node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`（tag: `yugang-renderer:latest`） | `9340`（仅内网） | `sandbox-net`（`internal: true`） |
| `browser` | `yugang-browser` | 构建自 `node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`（tag: `yugang-browser:latest`） | `9333`（仅内网） | `default` |

**通用约束**：
- 时区统一 `TZ=Asia/Shanghai`，区域设置 `LANG=C.UTF-8`。
- `fish` 容器内 `NO_PROXY` 必须包含：`localhost,127.0.0.1,::1,napcat,sixty,dailyhot,cliproxyapi,sandbox,browser,renderer,host.docker.internal,.bilibili.com,.hdslb.com,.bilivideo.com,.bilivideo.cn,.bilivideo.net,.b23.tv`。
- `sandbox`、`renderer`、`browser` 均启用 `init: true`、`read_only: true`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`。
- `sandbox` 与 `renderer` 仅接入 `internal: true` 的 `sandbox-net`，彻底断外网；`browser` 仅接入 `default` 网络，经宿主机上游代理出公网。

---

## 2. 三个自建 Sidecar HTTP 外部协议与环境契约

### 2.1 `sandbox`（受限无网执行沙盒，`:8090`）

**定位与安全边界**：
- 提供跨会话隔离的受限命令执行与工作区文件操作（`read`/`write`/`edit`/`grep`/`bash`）。
- 仅挂载共享沙盒工作根 `/sandbox`（每会话独立 `scopeDir` 子目录）、只读白名单配置目录 `/etc/sandbox:ro`；禁止挂载仓库根、主数据库、媒体目录或凭据目录。
- Linux 下强制启用内核级 Landlock LSM 跨会话隔离（启动时执行 `--probe` 自检，失败则 fail-closed 退出码 `126`）。
- 容器资源限额：`pids_limit: 64`、`mem_limit: 768m`、`cpus: 1.0`；`/tmp`（256m, `noexec,nosuid,nodev`）与 `/run/sandbox`（4m, `exec,nosuid,nodev`）使用 `tmpfs`。

**环境变量**：
- `SANDBOX_PORT`（默认 `8090`）
- `SANDBOX_WORK_ROOT`（默认 `/sandbox`）
- `SANDBOX_BIN_PARENT`（默认 `/run/sandbox`）
- `SANDBOX_LANDLOCK_BIN`（默认 `/usr/local/bin/landlock-exec`）
- `SANDBOX_TOKEN`（可选；配置后除 `/health` 外所有端点校验 `Authorization: Bearer <token>` 常量时间比较，未匹配返回 `401`；未配置时仅靠内网 + 禁止本地回环来源访问保护）

**HTTP 端点**：
- `GET /health`（免鉴权）：返回 `{ ok: true, tools: string[], limits: Limits }`。非 `GET` 返回 `405`。
- 除 `/health` 外的所有端点均为 `POST` JSON（非 `POST` 返回 `405`，未知路径返回 `404`；请求体上限为 `max(maxScriptBytes * 2, 131072)` 字节，超限返回 `413`）：
  1. `POST /exec`
     - 请求：`{ scopeDir: string, command: string, files?: Array<{ name: string, content: string }>, timeoutMs?: number }`
     - 并发上限 `maxConcurrent`（默认 `2`），满载返回 `429 { error: "sandbox_busy" }`；客户端中途断开立即 abort 子进程。
     - 响应 `200`：`{ exitCode: number | null, signal: string | null, timedOut: boolean, stdout: string, stderr: string, truncated: boolean, durationMs: number, allowedTools: string[] }`
  2. `POST /fs/read`
     - 请求：`{ scopeDir: string, path: string, startLine?: number, endLine?: number }`
     - 响应 `200`：`{ path: string, content: string, totalLines: number, startLine: number, endLine: number, truncated: boolean }`
  3. `POST /fs/write`
     - 请求：`{ scopeDir: string, path: string, content: string }`
     - 响应 `200`：`{ path: string, bytes: number }`
  4. `POST /fs/edit`
     - 请求：`{ scopeDir: string, path: string, oldText: string, newText: string, replaceAll?: boolean }`
     - 响应 `200`：`{ path: string, replacements: number, bytes: number }`
  5. `POST /fs/grep`
     - 请求：`{ scopeDir: string, pattern: string, path?: string, isRegex?: boolean, maxMatches?: number }`
     - 响应 `200`：`{ matches: Array<{ path: string, line: number, text: string }>, truncated: boolean }`

**默认白名单工具与限额**：
- 允许命令：`python3`、`bc`、`jq`、`awk`、`sed`、`sort`、`uniq`、`wc`、`tr`、`cut`、`head`、`tail`、`cat`、`printf`、`ls`。
- 默认限额：
  - `defaultTimeoutMs`: `10000`、`maxTimeoutMs`: `20000`
  - `maxOutputBytes`: `16384`、`maxReadBytes`: `32768`
  - `maxScriptBytes`: `32768`、`maxFiles`: `8`
  - `maxConcurrent`: `2`
  - `maxWorkspaceBytes`: `268435456`（256 MiB）、`maxImportBytes`: `16777216`（16 MiB）、`maxWorkspaceFiles`: `2048`
  - `workspaceTtlMs`: `3600000`（1 小时）、`maxSessions`: `128`
- **工作区围栏**：所有路径操作必须限制在 `scopeDir` 对应工作区目录内；每 60 秒后台清理过期会话目录。
- **错误响应**：JSON 解析失败 `400 bad_json`、参数或路径非法 `400 bad_request`、本地来源请求 `403 forbidden_local_origin`、鉴权失败 `401 unauthorized`、体积超限 `413 payload_too_large`、并发满载 `429 sandbox_busy`、内部异常 `500 internal_error`。

---

### 2.2 `renderer`（无网高保真截图渲染服务，`:9340`）

**定位与安全边界**：
- 基于无头 Chromium CDP 将 HTML 模板渲染为 PNG 图片，零外部网络、零宿主卷。
- 容器资源限额：`pids_limit: 256`、`mem_limit: 1g`、`shm_size: 512m`；`/tmp`（256m, `noexec,nosuid,mode=1777`）使用 `tmpfs`。
- 启动时先清扫 `/tmp/yugang-cdp-*` 残留临时目录，再开始监听 `0.0.0.0:<port>`。

**环境变量**：
- `RENDERER_PORT`（默认 `9340`）
- `RENDERER_TOKEN`（Bearer 鉴权令牌。未配置时**不拒绝启动**，`/health` 正常返回 `authConfigured: false` 以避免容器重启循环；所有渲染请求 fail-closed 一律返回 `401`）
- `CHROMIUM_EXECUTABLE_PATH`（默认 `/usr/bin/chromium`）

**鉴权与并发模型**：
- 鉴权：严格匹配 `Authorization: Bearer <token>`（scheme 大小写敏感），常量时间比较；缺失或不匹配返回 `401 { error: "unauthorized" }`。
- 请求体上限：`12 MiB`（`12 * 1024 * 1024` 字节），超限返回 `413 { error: "payload too large" }` 并主动断开连接。
- 并发控制：**全路由共用单飞 + 有界排队**——任一时刻最多 `1` 个在途渲染，最多排队 `4` 个请求；第 `6` 个并发请求立即返回 `429 { error: "renderer busy" }`。
- 断开回收：客户端在排队期间断开则出队跳过不拉起浏览器；运行期间断开则立即 `abort` 在途 Chromium。
- 单次渲染超时：`18s`（`18000ms`），超时返回 `504 { error: "render timeout" }`；空图或渲染失败返回 `503`（不泄露内部错误栈）。

**HTTP 端点**：
1. `GET /health`（免鉴权）：返回 `{ ok: true, engine: "chromium-cdp", authConfigured: boolean }`。
2. `POST /render/qq-messages`（QQ 单/多消息气泡卡片）
   - 视口参数：CSS 宽 `440px`、`deviceScaleFactor: 2`、最小高度 `80px`、封顶高度 `8000px`。
   - 成功响应：`200`、`content-type: image/png`、`cache-control: no-store`；超出 `8000px` 截断并附响应头 `X-Yugang-Truncated: 1`。
3. `POST /render/markdown`（Markdown / 代码卡片）
   - 视口参数：CSS 宽 `680px`、`deviceScaleFactor: 2`、封顶高度 `10000px`。
   - 输入限制：正文上限 `120000` 字符、内嵌图片上限 `8` 张、单张图片 dataURL 上限 `8500000` 字符、标题 `80` / 副标题 `120` / 页脚 `120` 字符。
   - 成功响应：`200`、`content-type: image/png`、`cache-control: no-store`；超出 `10000px` 截断并附响应头 `X-Yugang-Truncated: 1`。

---

### 2.3 `browser`（隔离浏览器 Sidecar，`:9333`）

**定位与安全边界**：
- 单一持久化 profile（挂载 `/profiles`）+ 双层 SSRF 守卫代理，通过 `agent-browser` CLI 驱动 Chromium。
- 监听 `0.0.0.0:<port>`，绝不挂载 `.env`、模型配置或主数据库。
- 容器资源限额：`pids_limit: 256`、`mem_limit: 2g`、`shm_size: 1gb`；`/tmp`（256m, `nosuid,nodev`）使用 `tmpfs`。
- 启动时自动清理 profile 目录中残留的 Chrome 单例锁（`SingletonLock`/`SingletonSocket`/`SingletonCookie`）。

**环境变量**：
- `BROWSER_PORT`（线上 Compose 设 `9333`；服务端默认兜底 `8091`）
- `BROWSER_SERVER_TOKEN`（必填；未配置时拒绝启动）
- `BROWSER_PROFILES_ROOT`（默认 `/profiles`）
- `BROWSER_PROXY`（上游 HTTP 代理地址；容器侧守卫代理保留字面量黑名单、无点单标签主机名拒绝 `403` 及 DNS 失败滑动窗口护栏）
- `AGENT_BROWSER_EXECUTABLE_PATH`（默认 `/usr/bin/chromium`）

**鉴权与单飞互斥**：
- 鉴权：除 `GET /health` 外，均须校验 `Authorization: Bearer <token>`（SHA-256 摘要 + 常量时间比较），失败返回 `401 { ok: false, error: "unauthorized" }`。
- 请求体上限：`20 MiB`，超限返回 `413 { ok: false, error: "body_too_large" }`。
- 单飞互斥：同一时刻只允许一个在途 `runId`；并发新请求返回 `409 { ok: false, error: "busy" }`。
- 已退役 `runId`：被 `abort` 或 `close` 的 `runId` 记入有界集合（上限 `4096`），后续同 `runId` 动作一律返回 `409 { ok: false, error: "stale_run" }`。
- 空闲回收：连续 `10 min`（`600000ms`）无在途活动时自动关闭浏览器会话回收内存。

**HTTP 端点**：
1. `GET /health`（免鉴权）：返回 `{ ok: true, engine: "agent-browser" }`。
2. `POST /session/action`
   - 请求：`{ runId: string, action: string, step: number (0..1000), params: object }`
   - 允许的 `10` 个动作：`navigate`、`click`、`type`、`scroll`、`wait`、`tabs`、`switch_tab`、`snapshot`、`read`、`screenshot`。
   - 单次 CLI 超时 `25s`、输出缓冲上限 `8 MiB`、文本捕获上限 `512 KiB`、截图上限 `8 MiB`、关闭超时 `5s`。
   - 响应：`200` 返回动作结果 JSON；参数非法 `400`；冲突/过期 `409`；内部错误 `500`。
3. `POST /session/abort`
   - 请求：`{ runId: string }`
   - 行为：标记 `runId` 退役、中止在途控制器、关闭会话并释放单飞；若存在其他 `runId` 在途则返回 `409 busy`。返回 `200 { ok: true }`。
4. `POST /session/close`
   - 请求：`{ runId: string }`
   - 行为：正常收口标记 `runId` 退役、关闭会话并释放单飞；若存在其他 `runId` 在途则返回 `409 busy`。返回 `200 { ok: true }`。

---

## 3. 运维与部署脚本外部契约

> **防双实例不变量**：同一份数据库严禁宿主机鱼进程与容器鱼进程同时运行。容器形态下禁止在容器内或有容器鱼在跑时执行宿主机 `deploy`/`up`/`down`。

### 3.1 `deploy`（生产部署流水线）

宿主机标准部署顺序（容器形态推荐步骤）：
1. **停鱼**：向旧实例发送 `SIGTERM`，最多等待 `16s` 优雅排空出站队列；超时则 `SIGKILL` 强制结束，并确认进程完全退出（消除双写风险）。
2. **拉代码**：`git fetch origin main` 并校验工作区干净（存在未提交改动则拒绝覆盖退出），随后 `git reset --hard FETCH_HEAD`。
3. **离线 `compact:all`**：在确认无活鱼进程的前提下，执行离线全量会话换页压缩（支持 `--dry-run` 预演、`--only <chatKey>` 定向、`--best-effort` 容错、`--force` 显式绕过活鱼检查）。
4. **重建与启动容器**：仅运行时依赖变更时执行 `docker compose build fish`，随后 `docker compose up -d` 重建并拉起容器栈（日常纯代码变更仅需重启 `fish`）。
5. **存活核验**：确认新实例存活并输出已连接/就绪日志；若配套依赖（如新闻源）暂未就绪仅告警不阻塞主进程启动。

### 3.2 `up`（启动）

- 校验必填环境变量（`QQ_ENABLED` 非 `false` 时要求 `MASTER_QQ`）。
- 宿主机护栏：若检测到 `YUGANG_CONTAINER=1` 或 `yugang-fish` 容器正在运行，直接拒绝启动并提示改用 `docker compose`。
- 依次检查/等待 OneBot v11 WebSocket 就绪、按需检查 `sixty` 新闻源、启动主进程并写入单一事实源 PID 文件（`var/up.pid`）。
- 收到 `SIGINT`/`SIGTERM` 时转发 `SIGTERM` 给子进程并清理 PID 文件。

### 3.3 `down`（优雅停止）

- 容器形态拒绝执行并提示使用 `docker compose stop fish`。
- 读取 `var/up.pid` 并严格校验十进制正整数及进程身份（防 PID 复用误杀）。
- 发送 `SIGTERM` 并最多等待 `16s` 优雅退出；超时再校验身份后 `SIGKILL`。
- 兜底扫描仍严格匹配的残留进程并逐一收掉，最后清理陈旧 PID 文件。

### 3.4 `ops`（只读运维与健康检查）

支持以下子命令：
- `ops status`：展示数据目录路径、幂等表条数、数据库体积、聊天日志天数与最近 3 天会话/消息统计、用量记录天数。
- `ops digest [YYYY-MM-DD] [chatKey]`：按天/会话汇总消息量、发言数、最活跃成员与时段样本。
- `ops usage [YYYY-MM-DD]`：按天与会话汇总 token 消耗（`in`/`out`/`cache`）及计费金额。
- `ops browser [--days 7] [--chat <key>] [--persona <name>] [--run <runId>] [--limit 20]`：查询隔离浏览器审计日志。
- `ops probe`：向 OneBot v11 WS 发起轻量探测（`get_login_info` + `get_group_list`），10s 超时，验证机器人身份与群列表。
- 容器栈健康检查：`docker compose ps` 查看 `fish`、`sixty`、`dailyhot`、`cliproxyapi`、`sandbox`、`renderer`、`browser` 存活与 `healthcheck` 状态（`sandbox:8090/health`、`renderer:9340/health`、`browser:9333/health` 均每 30s 探测一次、超时 5s、重试 3 次）。
