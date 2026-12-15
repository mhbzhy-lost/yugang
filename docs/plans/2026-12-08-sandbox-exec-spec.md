# 受限 Bash 沙盒与隔离文件工具组（`sandbox_*`）设计规范

**日期**：2026-12-08
**状态**：已评审并修订（v3：吸收 `pi-worker heavy` 独立评审的全部 Critical 与关键 Suggestion）

## 1. 背景与目标

鱼缸目前遵循严格窄接口原则，没有任何脚本执行能力，遇到确定性数学计算、方程求解、排列组合、概率统计、日期推算、结构化文本/JSON 运算等任务时只能依靠模型心算，容易出错。

本设计为鱼缸引入一套**完全隔离的沙盒工具组**：
- **`sandbox_exec`**：在受限 Bash 沙盒中执行配置白名单内的命令（默认内置 `python3` + `sympy`/`numpy` 及基础文本/数学 CLI）；
- **`sandbox_read` / `sandbox_write` / `sandbox_edit` / `sandbox_grep`**：仅允许在当前会话专属的沙盒限定目录内读写、精确编辑与检索文件，支持「写脚本 → 执行 → 读输出/数据 → 局部修改再跑」的完整多步闭环；
- **权限物理分离**：现有主人专属仓库运维工具（`read` / `grep` / `write` / `tree`）原样保留不动，继续受 `MASTER_QQ` 硬权限闸保护；`sandbox_*` 全部为 `deferred: true`，所有群聊与主人私聊均可由鱼自主调用；
- **硬隔离安全边界**：全部 `sandbox_*` 操作均运行在独立无网 Docker sidecar 容器（`sandbox`）内，彻底断外网、不挂载仓库源码与 `var/` 数据目录、只读根文件系统、按会话独立非特权 UID 隔离、受限 CPU/内存/PID/容量配额。

## 2. 威胁模型与两层纵深防御

由于群聊消息属于不可信输入（存在 prompt injection 风险），本方案采用两层职责分明的纵深防御：

1. **配置工具面与路径围栏层**：
   - **白名单 `PATH`（wrapper 脚本）+ `rbash`**：Sidecar 启动时严格解析配置文件，在 tmpfs 挂载点 `/run/sandbox` 下创建子目录 `/run/sandbox/bin`（避免对 tmpfs 挂载点根本身做 `chmod`），为配置 `tools` 白名单中每个命令生成 `0555` 极简 exec wrapper 脚本（`#!/bin/sh\nexec '<absPath>' "$@"`）而非文件软链（保证 Python venv 经 `argv[0]` 正确找到 `pyvenv.cfg` 并激活 `sympy`/`numpy`），最后将 `/run/sandbox/bin` 置为 `0555`；
   - 执行命令使用 `/bin/bash --restricted --noprofile --norc -c <command>`，环境变量仅保留最小白名单（`PATH=<binDir>`、`HOME=<wsDir>`、`TMPDIR=<wsDir>`、`LANG=C.UTF-8`、`LC_ALL=C.UTF-8`、`PYTHONDONTWRITEBYTECODE=1`、`PYTHONIOENCODING=utf-8`、`OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1`、`NUMEXPR_NUM_THREADS=1`）；注意 `rbash` 禁用全部输出重定向（`>`、`>>`、`2>/dev/null` 等），允许管道 `|`、`2>&1` 与 heredoc `<< 'EOF'`；
   - **按会话内核级 UID 隔离工作区**：每个会话由鱼缸侧用 `SHA-256(conversationId).slice(0, 32)` 派生匿名 `sessionId`（不向 sidecar 暴露原始群号/QQ 号），映射到容器内 `/tmp/ws/<sessionId>/`；容器内 sidecar 以最小能力集合（`cap_drop: [ALL]` + 仅 `cap_add: [SETUID, SETGID, CHOWN, FOWNER]`）运行，为每个活跃会话从独立非特权 UID 池（`60000..60015`，`gid 60000`）分配专属 UID，将 `/tmp/ws/<sessionId>` 设 `chown(uid, 60000)` + `chmod 0700`，执行子进程时通过 `spawn(..., { uid, gid })` 降权到该会话专属 UID，且 `sandbox_write`/`sandbox_edit` 落盘文件同样 `chown` 给该会话 UID；从而在 Linux 内核 VFS 层彻底杜绝群 A 的 Python/脚本枚举、读取或篡改群 B 的目录，同时禁止子进程修改属 root 的 `/run/sandbox/bin`（本地非 root 单测环境下自动跳过 `chown`/`uid` 降级，另有单测验证 UID 池分配与回收逻辑）；
   - **路径围栏与防符号链接穿越**：`sandbox_read` / `sandbox_write` / `sandbox_edit` / `sandbox_grep` 及 `exec` 附带 `files` 均强制经 `resolveWorkspacePath()` 校验：禁止绝对路径、禁止 `..`、禁止 NUL 字节、禁止穿透或读写任何符号链接（对目标及祖先目录逐级 `lstatSync` + `realpathSync` 核验）；`sandbox_grep` 纯 Node.js 实现、跳过 symlink 与二进制文件，内置 `hasNestedQuantifier` 拦截 ReDoS 嵌套量词正则，并限制单行长度（`4096` 字）与扫描墙钟时间预算（`2000ms`）；
   - **禁止出站链接洗白**：`src/fish/tool-surface.ts` 对 `sandbox_*` 全部工具**跳过 `withSeenLinkHarvest`**（仍保留 `withToolTimeout` 与 `withTurnSecretHarvest`），确保沙盒输出中的任意 URL 绝不被登记进本轮 `seen-links` 白名单。
2. **容器内核硬隔离层（安全底线）**：
   - **网络**：`compose.yaml` 新增 `sandbox-net`（`internal: true`），`sandbox` 服务**仅**接入 `sandbox-net`，无默认网关、无法访问外网、无法访问 `host.docker.internal`、无法解析或连接 `cliproxyapi`/`sixty`；不向宿主机发布任何端口；
   - **文件系统**：`read_only: true`；绝不挂载仓库根、`./var` 或 `./config`（避免暴露 `.env` 与 `config/auth.json`）；仅只读挂载 `./config/sandbox:/etc/sandbox:ro` 与 `./src/sandbox:/app/src/sandbox:ro`；会话工作区挂独立 `tmpfs`（`/tmp:rw,noexec,nosuid,nodev,size=128m`），白名单 wrapper 目录挂独立 `tmpfs`（`/run/sandbox:rw,nosuid,nodev,size=4m`）；
   - **权限与资源**：`cap_drop: [ALL]`、`cap_add: [SETUID, SETGID, CHOWN, FOWNER]`、`security_opt: [no-new-privileges:true]`、`pids_limit: 64`、`mem_limit: 768m`（含 128m tmpfs 余量，避免触发 OOMKill）、`cpus: 1.0`、`init: true`；
   - **进程与容量回收**：子进程 `detached: true` 独立进程组，超时或取消时 `process.kill(-pid, "SIGKILL")` 彻底清理整个进程树；单会话容量上限 `8MB` / `128` 文件，最多 `16` 个活跃会话（`16 × 8MB = 128MB` 与 `tmpfs size=128m` 对齐），空闲超过 `60` 分钟自动 TTL 清理，超 `16` 时按 LRU 先删目录再回收 UID（跳过有在途 `exec` 的会话），容器重启自动清空。

## 3. 配置契约（`config/sandbox/`）

- 模板路径：`config/sandbox/config.example.json`（提交入库）
- 本机覆盖路径：`config/sandbox/config.json`（加入 `.gitignore`）
- 容器读取优先级：`SANDBOX_CONFIG_PATH` 环境变量 → `/etc/sandbox/config.json`（若存在）→ `/etc/sandbox/config.example.json`

配置 Schema（`SandboxPolicy`）：

```json
{
  "tools": {
    "python3": "/opt/sandbox-venv/bin/python3",
    "bc": "/usr/bin/bc",
    "jq": "/usr/bin/jq",
    "awk": "/usr/bin/awk",
    "sed": "/usr/bin/sed",
    "sort": "/usr/bin/sort",
    "uniq": "/usr/bin/uniq",
    "wc": "/usr/bin/wc",
    "tr": "/usr/bin/tr",
    "cut": "/usr/bin/cut",
    "head": "/usr/bin/head",
    "tail": "/usr/bin/tail",
    "cat": "/bin/cat",
    "printf": "/usr/bin/printf"
  },
  "limits": {
    "defaultTimeoutMs": 10000,
    "maxTimeoutMs": 20000,
    "maxOutputBytes": 16384,
    "maxScriptBytes": 32768,
    "maxFiles": 8,
    "maxConcurrent": 2,
    "maxWorkspaceBytes": 8388608,
    "maxWorkspaceFiles": 128,
    "workspaceTtlMs": 3600000,
    "maxSessions": 16,
    "maxReadBytes": 32768
  }
}
```

校验规则（任一不满足则启动 fail closed 抛错）：
- `tools` 为非空对象，每个 key 匹配 `^[a-zA-Z0-9._-]+$` 且不为 `.` 或 `..`；每个 value 必须为绝对路径、不含单引号/换行/控制字符、存在且可执行（`fs.accessSync(p, X_OK)`）；
- `limits` 全部为正整数且满足范围约束：`1000 <= defaultTimeoutMs <= maxTimeoutMs <= 60000`，`1024 <= maxOutputBytes <= 131072`，`1024 <= maxScriptBytes <= 262144`，`1 <= maxFiles <= 32`，`1 <= maxConcurrent <= 8`，`65536 <= maxWorkspaceBytes <= 67108864`，`8 <= maxWorkspaceFiles <= 512`，`60000 <= workspaceTtlMs <= 86400000`，`1 <= maxSessions <= 128`，`1024 <= maxReadBytes <= 131072`。

## 4. Sidecar HTTP 协议（`src/sandbox/server.ts`）

监听 `0.0.0.0:${SANDBOX_PORT ?? 8090}`，零第三方 npm 依赖（仅使用 Node 26 内置模块，且不 import `src/sandbox/` 以外的仓内文件）：

所有写/读/执行接口均要求合法 `sessionId`（`^[a-z0-9]{16,64}$`），请求体硬上限 `Math.max(limits.maxScriptBytes * 2, 131072)` 字节（超限 `413`），未知路径 `404`，非法方法 `405`，校验失败 `400 { "error": string }`，未预期异常统一兜底 `500 { "error": "internal_error" }`（绝不崩进程）：

1. `GET /health` → `200 { ok: true, tools: string[], limits: SandboxLimits }`
2. `POST /exec`
   - 请求：`{ sessionId: string, command: string, files?: { name: string, content: string }[], timeoutMs?: number }`
   - 并发上限：在途 `exec >= limits.maxConcurrent` 返回 `429 { error: "sandbox_busy" }`；
   - 在会话目录 `/tmp/ws/<sessionId>` 内以该会话专属 UID 执行（若有 `files`，先经路径围栏与配额校验写入；若连接提前关闭则中止子进程组）；
   - 响应 `200`：`{ exitCode, signal, timedOut, stdout, stderr, truncated, durationMs, allowedTools }`
3. `POST /fs/read`
   - 请求：`{ sessionId: string, path: string, startLine?: number, endLine?: number }`
   - 响应 `200`：`{ path, content, totalLines, startLine, endLine, truncated }`（单次上限 400 行 / `limits.maxReadBytes`，拒绝二进制文件与 symlink）
4. `POST /fs/write`
   - 请求：`{ sessionId: string, path: string, content: string }`
   - 自动创建安全相对子目录，校验单文件不超 `maxScriptBytes` 且总工作区不超 `maxWorkspaceBytes` / `maxWorkspaceFiles`，同目录临时文件原子 rename 落盘并对齐会话 UID；
   - 响应 `200`：`{ path, bytes }`
5. `POST /fs/edit`
   - 请求：`{ sessionId: string, path: string, oldText: string, newText: string, replaceAll?: boolean }`
   - `oldText` 非空且必须匹配；`replaceAll !== true` 时命中多处返回 `400 { error: "edit_ambiguous" }`；校验新总配额后原子写回；
   - 响应 `200`：`{ path, replacements, bytes }`
6. `POST /fs/grep`
   - 请求：`{ sessionId: string, pattern: string, path?: string, isRegex?: boolean, maxMatches?: number }`
   - `pattern` 1–200 字，`isRegex: true` 时经 `hasNestedQuantifier` 拦截高危嵌套量词，`maxMatches` 钳制在 `[1, 50]`（默认 `30`），单条命中 `text` 截断到 `300` 字，扫描预算 `2000ms`；纯 Node.js 遍历普通文本文件（跳过 symlink 与二进制文件）；
   - 响应 `200`：`{ matches: { path: string, line: number, text: string }[], truncated: boolean }`

## 5. 鱼缸工具包契约（`src/tools/sandbox_*/`）

- **5 个工具包**（全部 `deferred: true`，不进 `EAGER_TOOLS`；保留 `test/tools.test.ts` 对宿主 `bash`/`shell` 不存在以及原有主人 `read`/`grep`/`write`/`tree` 的全部断言）：
  1. `sandbox_exec`（`command`, `files?`, `timeoutSeconds?`）
  2. `sandbox_read`（`path`, `startLine?`, `endLine?`）
  3. `sandbox_write`（`path`, `content`）
  4. `sandbox_edit`（`path`, `oldText`, `newText`, `replaceAll?`）
  5. `sandbox_grep`（`pattern`, `path?`, `isRegex?`, `maxMatches?`）
- **恒注册 + 缺配置执行期报错**：5 个 factory 均恒返回有效 `ToolRegistration`；若 `deps.sandboxUrl` 与测试桩均缺失，执行期抛出各工具的 `*_unavailable` 错误文案；每条 `messages.json` key 必须在对应 `tool.ts` 中以字面量 `deps.prompts.messages["<key>"]` 引用。
- **轮内限额**（`src/tools/sandbox-shared.ts`）：
  - `sandbox_exec`：每会话每轮最多 `SANDBOX_EXEC_MAX_PER_ROUND = 5` 次；
  - `sandbox_read` / `sandbox_write` / `sandbox_edit` / `sandbox_grep`：共享每会话每轮最多 `SANDBOX_FS_MAX_PER_ROUND = 20` 次；
  - 全部采用与 `search` 一致的 `LiveDoc` 轮标识绑定 + 同步原子占位，失败/取消释放占位，缺轮标识 fail closed。
- **输出清洗、脱敏与出站防护**：
  - `src/sandbox/client.ts` 对沙盒返回文本（`stdout`/`stderr`、`read` 内容、`grep` 命中行）统一经 `sanitizeSandboxOutput`（剔除 bidi/零宽/除 `\n\t` 外控制字符，按码点截断）与 `redactSecrets` 密钥脱敏；
  - `src/fish/tool-surface.ts` 对 `sandbox_*` 跳过 `withSeenLinkHarvest`，防止通过沙盒洗白任意外链；
  - `createSandboxClient` 对只读 `/fs/read`、`/fs/grep` 的瞬时连接拒绝（`ECONNREFUSED`）允许 1 次 300ms 退避重试，缓解 `depends_on` 启动竞态。
- **环境变量、装配与契约同步**：
  - `SANDBOX_URL`（可选，容器内由 `compose.yaml` 设为 `http://sandbox:8090`；`.env.example` 补充注释）；
  - `compose.yaml` 的 `fish.NO_PROXY` 追加 `sandbox`，`fish.depends_on` 追加 `sandbox`（保持 `- <name>` 列表语法兼容 `test/models.test.ts:499`）；
  - `FishOptions` / `ToolPackageDeps` / `src/fish/tool-surface.ts` / `src/app/runtime.ts` 透传 `sandboxUrl` 与测试注入钩子 `sandboxClient`；
  - 修订 `AGENTS.md` 第 2 节窄接口禁令、第 4 节 `NO_PROXY` 清单与第 7 节容器部署说明（首次启用需 `docker compose build sandbox && docker compose up -d`）。
