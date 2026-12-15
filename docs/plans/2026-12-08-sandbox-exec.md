# 受限 Bash 沙盒与隔离文件工具组（`sandbox_*`）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为鱼缸新增基于独立无网 Docker sidecar 容器的受限 Bash 沙盒与限定目录文件工具组（`sandbox_exec`、`sandbox_read`、`sandbox_write`、`sandbox_edit`、`sandbox_grep`），按群/会话通过独立非特权 UID 隔离短期持久化工作区，同时保持现有主人专属仓库工具（`read`/`grep`/`write`/`tree`）权限不变。

**Architecture:** 沙盒服务端（`src/sandbox/{types,policy,workspace,fs-ops,runner,server}.ts`）零第三方依赖，在独立只读无网容器 `sandbox` 中启动，依据 `config/sandbox/config.json` 在 `/run/sandbox/bin` 生成只读 exec wrapper 脚本（保证 Python venv 正确激活）、按 `sessionId` 分配独立非特权 UID 维护带容量与 TTL 配额的 `/tmp/ws/<sessionId>`（`0700`）工作区，并以 `bash --restricted --noprofile --norc` 降权执行命令；鱼缸主进程通过 `src/sandbox/client.ts` 经内网 `sandbox-net` 调用 sidecar HTTP API 并清洗脱敏输出，通过 5 个标准四件套工具包（`src/tools/sandbox_*/`，全部 `deferred: true`，且跳过 `withSeenLinkHarvest`）暴露给模型。

**Tech Stack:** Node.js 26（原生 TypeScript 执行 + `node:test` / `node:http` / `node:child_process` / `node:crypto`）、Docker Compose（`internal: true` 网络 + 只读容器 + `tmpfs` + 最小 capabilities）、Python 3（venv + `sympy` + `numpy`）、`bash --restricted`。

**Spec:** [docs/plans/2026-12-08-sandbox-exec-spec.md](file:///Users/mhbzhy/yugang/docs/plans/2026-12-08-sandbox-exec-spec.md)

## Global Constraints

- `src/sandbox/{types,policy,workspace,fs-ops,runner,server}.ts` 严禁引入任何 npm 第三方依赖，也严禁 import `src/sandbox/` 目录以外的仓内文件（保证 sidecar 仅只读挂载 `./src/sandbox:/app/src/sandbox:ro` 即可自包含运行）。
- `sandbox` 容器绝不挂载仓库根、`./var` 或 `./config`（避免暴露 `.env` 与 `config/auth.json`）；仅只读挂载 `./config/sandbox:/etc/sandbox:ro` 与 `./src/sandbox:/app/src/sandbox:ro`。
- `compose.yaml` 零 named volume，固定基础镜像 `@sha256:` digest，`fish.NO_PROXY` 包含 `sandbox`，`fish.depends_on` 保持 `- <name>` 列表语法（兼容 `test/models.test.ts:499` 正则）。
- 5 个工具名固定为 `sandbox_edit` / `sandbox_exec` / `sandbox_grep` / `sandbox_read` / `sandbox_write`（全部 `deferred: true`，不进 `EAGER_TOOLS`，跳过 `withSeenLinkHarvest`），保留 `test/tools.test.ts:63-64` 对 `bash`/`shell` 不存在的断言；每个工具 `messages.json` 的每条 key 必须在对应 `tool.ts` 中以字面量 `deps.prompts.messages["<key>"]` 引用（通过 `test/prompts.test.ts:340` 正则死文案扫描）。
- 现有主人专属工具 `read`/`grep`/`write`/`tree` 的行为与 `MASTER_QQ` 权限闸零改动。
- 所有修改完成后必须通过 `npm test` 与 `npm run prompts`；Git commit 遵守 `type(scope): 中文祈使句` 且无 AI 署名。

## Review Focus

1. **`rbash` 逃逸与 venv wrapper 激活**：命令尝试 `/bin/ls`、`PATH=/usr/bin; ls`、`cd /`、`echo x > out.txt` 时均被 `rbash` 拒绝；`buildWhitelistBinDir` 生成的 exec wrapper（而非软链）在真实 venv（或脚本验证 `argv[0]`）中能正确保留目标路径以激活 `pyvenv.cfg`（Task 1 + Task 3 测试钉死）。
2. **后台孙进程超时清理与客户端断连中止**：脚本派生子进程触发超时时，用 `process.kill(-pid, "SIGKILL")` 杀掉整个进程组不挂死；设置 `OPENBLAS_NUM_THREADS=1` / `OMP_NUM_THREADS=1` 防多线程撞 `pids_limit`（Task 3 测试钉死）。
3. **跨会话 UID 隔离、符号链接穿越与 ReDoS 防护**：`WorkspaceManager` 为不同会话分配独立 UID 并在回收前先删目录；工作区内指向外部文件的 symlink 被 `read`/`write`/`edit` 抛 `symlink_blocked` 且被 `grep` 跳过；`grep` 拒绝 `(a+)+$` 嵌套量词正则并限制行长与时间预算（Task 2 + Task 3 测试钉死）。
4. **出站链接防洗白、配额、海量输出与恶意文本防御**：`sandbox_*` 输出中的 URL 绝不被 `withSeenLinkHarvest` 登记进 `seen-links` 白名单；超 `maxWorkspaceBytes`/`maxWorkspaceFiles` 拒写；海量 stdout 刷屏在 runner 截断并继续排空流防死锁；client 清洗 bidi/零宽/危险控制字符（保留 `\n`/`\t`）并 `redactSecrets` 脱敏（Task 2 + Task 3 + Task 4 + Task 5 测试钉死）。
5. **异常态占位释放、会话隔离与取消透传**：`sandboxUrl` 未配置、`429`/断网/`AbortSignal` 取消时释放轮内占位并返回明确错误；不同 `conversationId` 经 `SHA-256` 映射为独立 `sessionId` 不泄露原始群号（Task 5 测试钉死）。

---

### Task 1: 沙盒共享类型、配置模板与策略校验引擎

**Depends on:** `none`

**Files:**
- Create: `src/sandbox/types.ts`
- Create: `src/sandbox/policy.ts`
- Create: `config/sandbox/config.example.json`
- Modify: `.gitignore`（追加 `config/sandbox/config.json`）
- Test: `test/sandbox-policy.test.ts`

**Interfaces:**
- Consumes: 仅 Node 内置模块（`node:fs`, `node:path`）
- Produces:
  - `src/sandbox/types.ts`: `SandboxLimits`, `SandboxPolicy`, `SandboxFileInput`, `SandboxExecRequest`, `SandboxExecResult`, `SandboxHealthResult`, `SandboxReadRequest`, `SandboxReadResult`, `SandboxWriteRequest`, `SandboxWriteResult`, `SandboxEditRequest`, `SandboxEditResult`, `SandboxGrepRequest`, `SandboxGrepMatch`, `SandboxGrepResult`
  - `src/sandbox/policy.ts`:
    - `SESSION_ID_PATTERN = /^[a-z0-9]{16,64}$/`
    - `parseSandboxPolicy(raw: unknown, options?: { checkExecutable?: (path: string) => boolean }): SandboxPolicy`
    - `loadSandboxPolicy(configPath: string, options?: { checkExecutable?: (path: string) => boolean }): SandboxPolicy`
    - `resolveSandboxConfigPath(env?: NodeJS.ProcessEnv, configDir?: string): string`
    - `buildWhitelistBinDir(policy: SandboxPolicy, binParentDir: string): string`（在 `binParentDir` 下创建/重建 `bin` 子目录，为每个白名单命令写入 `#!/bin/sh\nexec '<absPath>' "$@"` 可执行 wrapper 脚本，最后 `chmod 0o555` 子目录 `bin`，不对挂载点根 `binParentDir` 做 `chmod`）
    - `validateSessionId(raw: unknown): string`
    - `validateExecRequest(raw: unknown, limits: SandboxLimits): { sessionId: string; command: string; files: SandboxFileInput[]; timeoutMs: number }`

- [ ] **Step 1: 编写失败测试 `test/sandbox-policy.test.ts`**

覆盖：
1. `parseSandboxPolicy` 接受 `config/sandbox/config.example.json`（注入 `checkExecutable: () => true`）；
2. `parseSandboxPolicy` 拒绝空 `tools`、非法工具名（含 `/`、`..`、空格）、非绝对路径、含单引号/换行路径、不可执行路径、越界 `limits`；
3. `buildWhitelistBinDir` 在 `binParentDir/bin` 生成 `0555` exec wrapper 脚本并清理旧残留；执行生成的 wrapper 验证 `argv[0]` 指向真实目标路径（模拟 venv 激活条件，Review Focus #1）；
4. `validateSessionId` 接受 16–64 位小写字母数字，拒绝短串、大写、含 `/` 或 `..`；
5. `validateExecRequest` 校验 `sessionId`、`command`、`files` 数量/总字节上限，并将 `timeoutMs` 钳制到 `[1000, limits.maxTimeoutMs]`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-policy.test.ts`
Expected: FAIL

- [ ] **Step 3: 创建 `config/sandbox/config.example.json` 并更新 `.gitignore`**

按 Spec 第 3 节写入完整默认配置模板（含 `maxWorkspaceBytes: 8388608`、`maxSessions: 16`）；`.gitignore` 追加 `config/sandbox/config.json`。

- [ ] **Step 4: 实现 `src/sandbox/types.ts` 与 `src/sandbox/policy.ts`**

严格零第三方依赖、零跨目录 import；`buildWhitelistBinDir` 始终操作子目录 `join(binParentDir, "bin")`，重建前若存在则先 `chmodSync(binDir, 0o755)`，写 `0o555` exec wrapper 后再 `chmodSync(binDir, 0o555)`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/sandbox-policy.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git1 add src/sandbox/types.ts src/sandbox/policy.ts config/sandbox/config.example.json .gitignore test/sandbox-policy.test.ts
git1 commit -m "feat(sandbox): 增加沙盒策略校验与白名单配置模板"
```

---

### Task 2: 会话工作区管理（含 UID 隔离）、路径围栏与安全文件操作

**Depends on:** `Task 1`

**Files:**
- Create: `src/sandbox/workspace.ts`
- Create: `src/sandbox/fs-ops.ts`
- Test: `test/sandbox-fs.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `src/sandbox/types.ts`、`src/sandbox/policy.ts`
- Produces:
  - `src/sandbox/workspace.ts`:
    - `SandboxFsError`（`code: "bad_path" | "symlink_blocked" | "not_found" | "is_directory" | "binary_file" | "quota_exceeded" | "edit_not_found" | "edit_ambiguous" | "invalid_regex"`）
    - `SessionWorkspace`（`{ sessionId: string; dir: string; uid?: number; gid?: number }`）
    - `resolveWorkspacePath(wsDir: string, relPath: string, options?: { allowMissing?: boolean; allowDir?: boolean }): { absPath: string; relPath: string }`
    - `WorkspaceManager`（构造支持 `{ workRoot, limits, isolateUid?: boolean, uidBase?: number, gid?: number }`；`ensureSession(sessionId): SessionWorkspace`、`markActive(sessionId)`、`markIdle(sessionId)`、`assertWriteQuota(wsDir, targetAbsPath, nextBytes)`、`alignOwnership(ws, targetPath)`、`cleanupExpired(now?)`）
  - `src/sandbox/fs-ops.ts`:
    - `hasNestedQuantifier(pattern: string): boolean`
    - `sandboxReadFile(wsDir: string, req: { path: string; startLine?: number; endLine?: number }, limits: SandboxLimits): SandboxReadResult`
    - `sandboxWriteFile(ws: SessionWorkspace, req: { path: string; content: string }, limits: SandboxLimits, manager: WorkspaceManager): SandboxWriteResult`
    - `sandboxEditFile(ws: SessionWorkspace, req: { path: string; oldText: string; newText: string; replaceAll?: boolean }, limits: SandboxLimits, manager: WorkspaceManager): SandboxEditResult`
    - `sandboxGrepFiles(wsDir: string, req: { pattern: string; path?: string; isRegex?: boolean; maxMatches?: number }, limits: SandboxLimits): SandboxGrepResult`

- [ ] **Step 1: 编写失败测试 `test/sandbox-fs.test.ts`**

覆盖：
1. `write` → `read`（分段与截断）→ `edit`（单处替换、多处命中抛 `edit_ambiguous`、`replaceAll: true` 全替换、未命中抛 `edit_not_found`）→ `grep`（字面量与正则、指定子目录、`maxMatches` 与单行 `300` 字截断）；
2. **路径逃逸与符号链接穿越拦截**（Review Focus #3）：`../a.py`、`/etc/passwd`、含 `\0` 均抛 `bad_path`；工作区内建指向外部文件的 symlink 后，`read`/`write`/`edit` 均抛 `symlink_blocked`，`grep` 跳过 symlink；
3. **ReDoS 正则拦截**（Review Focus #3）：`isRegex: true` 传 `(a+)+$`、`(a*)*b` 抛 `invalid_regex`，合法正则正常命中；
4. **二进制文件拒绝**：含 `\0` 文件在 `read` 抛 `binary_file`，在 `grep` 跳过；
5. **配额、UID 池分配与 TTL/LRU 清理**（Review Focus #3 & #4）：超 `maxWorkspaceBytes`/`maxWorkspaceFiles` 抛 `quota_exceeded`；不同会话获得不同 UID，LRU/TTL 淘汰时先删目录再回收 UID，活跃会话不被清理。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-fs.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/sandbox/workspace.ts` 与 `src/sandbox/fs-ops.ts`**

关键实现点：
- `WorkspaceManager` 在 `isolateUid` 为 `true`（容器内 `process.getuid?.() === 0` 自动开启）时，为每个会话从 `[uidBase, uidBase + limits.maxSessions)` 分配唯一 UID、`chownSync(dir, uid, gid)` + `chmodSync(dir, 0o700)`；原子写入后对新建目录和目标文件 `alignOwnership`；淘汰会话时先 `rmSync` 再释放 UID；
- `sandboxGrepFiles` 内置 `hasNestedQuantifier`、单行截断 `4096` 字再匹配、输出每条 `text` 截断 `300` 字、单次扫描时间预算 `2000ms` 超时设 `truncated: true`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/sandbox-fs.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/sandbox/workspace.ts src/sandbox/fs-ops.ts test/sandbox-fs.test.ts
git1 commit -m "feat(sandbox): 实现会话工作区 UID 隔离、路径围栏与安全文件操作"
```

---

### Task 3: 受限 Bash 执行器与完整 Sidecar HTTP 服务

**Depends on:** `Task 2`

**Files:**
- Create: `src/sandbox/runner.ts`
- Create: `src/sandbox/server.ts`
- Test: `test/sandbox-runner.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `types.ts`/`policy.ts`、Task 2 的 `workspace.ts`/`fs-ops.ts`
- Produces:
  - `src/sandbox/runner.ts`:
    - `execInSandbox(req: { sessionId: string; command: string; files: readonly SandboxFileInput[]; timeoutMs: number }, options: { policy: SandboxPolicy; binDir: string; manager: WorkspaceManager; bashPath?: string; signal?: AbortSignal }): Promise<SandboxExecResult>`
  - `src/sandbox/server.ts`:
    - `createSandboxServer(options: { policy: SandboxPolicy; binDir: string; workRoot: string; bashPath?: string; isolateUid?: boolean }): { server: http.Server; manager: WorkspaceManager; close: () => Promise<void> }`
    - 模块作为主入口直接运行时自动加载配置、在 `SANDBOX_BIN_PARENT ?? "/run/sandbox"` 下构建白名单 `bin`、启动定期清理定时器并监听 `0.0.0.0:${SANDBOX_PORT ?? 8090}`。

- [ ] **Step 1: 编写失败测试 `test/sandbox-runner.test.ts`**

在临时目录用本机真实 `bash` + 可用的脚本解释器（优先解析本机 `python3`，缺失时优雅跳过 python3 用例并用 `sh`/`printf` 仍覆盖全部核心断言）构建最小 `policy`，覆盖：
1. **端到端工作区协作闭环**：HTTP `POST /fs/write` → `POST /exec` → `POST /fs/edit` → `POST /exec` → `POST /fs/read` → `POST /fs/grep`，并验证不同 `sessionId` 相互隔离；
2. 未配置白名单命令（如 `ls`）返回非零退出码；
3. **`rbash` 逃逸与重定向拦截**（Review Focus #1）：`/bin/ls`、`cd /`、`echo x > out.txt` 返回非零退出码；`PATH=/usr/bin; ls` 输出含 readonly/restricted 且不执行 `ls`；
4. **超时与进程组清理**（Review Focus #2）：启动带子进程的 sleep 脚本设 `timeoutMs: 1000`，在 ~1–2s 内返回 `timedOut: true` 且不挂死；验证 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1` 注入；
5. **输出截断与管道排空**（Review Focus #4）：输出远超 `maxOutputBytes`（测 `1024`）时返回 `truncated: true`、`Buffer.byteLength(stdout) <= 1024` 且子进程正常退出不阻塞；
6. **HTTP 边界校验**：`GET /health` 返回 `200`；非法 JSON / 非法 `sessionId` / symlink 穿越 / ReDoS 正则返回 `400`；超大请求体返回 `413`；并发超 `maxConcurrent: 1` 返回 `429 { error: "sandbox_busy" }`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-runner.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/sandbox/runner.ts` 与 `src/sandbox/server.ts`**

关键实现点：
- `execInSandbox` 进入时 `manager.markActive(sessionId)`、`finally` 中 `manager.markIdle(sessionId)`；当 `ws.uid !== undefined` 时 `spawn` 传入 `uid: ws.uid, gid: ws.gid`；env 含 `OPENBLAS_NUM_THREADS: "1"`, `OMP_NUM_THREADS: "1"`, `NUMEXPR_NUM_THREADS: "1"`；输出达 `maxOutputBytes` 后继续消费流（不 `pause()`）避免子进程写管道阻塞死锁；监听外部 `signal`（含 HTTP 客户端断开）触发进程组 `SIGKILL`；
- `createSandboxServer` 外层统一 `try/catch` 返回 `500 { error: "internal_error" }`；请求体上限 `Math.max(policy.limits.maxScriptBytes * 2, 131072)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/sandbox-runner.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/sandbox/runner.ts src/sandbox/server.ts test/sandbox-runner.test.ts
git1 commit -m "feat(sandbox): 实现受限 bash 执行器与完整 HTTP sidecar 服务"
```

---

### Task 4: 鱼缸侧 Sandbox HTTP 客户端与输出清洗脱敏

**Depends on:** `Task 1`（与 Task 2/3 无文件重叠，可并行）

**Files:**
- Create: `src/sandbox/client.ts`
- Test: `test/sandbox-client.test.ts`

**Interfaces:**
- Consumes: `src/sandbox/types.ts`、`src/media/draw-remote/redact.ts`（`collectSecrets`, `redactSecrets`）
- Produces:
  - `src/sandbox/client.ts`:
    - `SandboxClientError`（`kind: "unavailable" | "busy" | "bad_request" | "http_error" | "invalid_response"`, `status?: number`, `remoteCode?: string`）
    - `SandboxClient` 接口（`exec`, `read`, `write`, `edit`, `grep`）
    - `sanitizeSandboxOutput(text: string, maxChars?: number): string`
    - `createSandboxClient(options: { baseUrl: string; fetch?: typeof fetch; extraSecrets?: readonly string[]; retryDelayMs?: number }): SandboxClient`

- [ ] **Step 1: 编写失败测试 `test/sandbox-client.test.ts`**

覆盖：
1. `sanitizeSandboxOutput` 保留 `\n` 与 `\t`，剔除 bidi（`\u202E`）、零宽字符（`\u200B`）与 C0 控制字符（`\u0007`），按 Unicode 码点截断不劈开代理对；
2. `createSandboxClient` 的 5 个方法分别请求 `/exec`、`/fs/read`、`/fs/write`、`/fs/edit`、`/fs/grep`，并对 `stdout`/`stderr`、`read.content`、`grep.matches[].text` 执行 `sanitizeSandboxOutput` + `redactSecrets`（Review Focus #4）；
3. `429` 映射为 `busy`、`400`/`413` 映射为 `bad_request`（保留 `remoteCode`）、`5xx` 映射为 `http_error`、畸形 JSON 映射为 `invalid_response`、网络异常映射为 `unavailable`、已中止 `AbortSignal` 原样抛出 `AbortError`；
4. 只读方法（`read`/`grep`）遇 `ECONNREFUSED` 瞬时失败自动短退避重试 1 次成功，而 `exec`/`write`/`edit` 不盲目重试。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-client.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/sandbox/client.ts`**

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/sandbox-client.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/sandbox/client.ts test/sandbox-client.test.ts
git1 commit -m "feat(sandbox): 增加沙盒 HTTP 客户端与输出清洗脱敏"
```

---

### Task 5: 5 个沙盒工具包四件套、跳过链接收获与运行时装配接入

**Depends on:** `Task 4`

**Files:**
- Create: `src/tools/sandbox-shared.ts`
- Create: `src/tools/sandbox_exec/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/sandbox_read/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/sandbox_write/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/sandbox_edit/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/sandbox_grep/{TOOL.md,schema.json,messages.json,tool.ts}`
- Modify: `src/tools/loader.ts`（`FACTORIES` 新增 5 个 `sandbox_*` 工具）
- Modify: `src/tools/types.ts`（`ToolPackageDeps` 新增 `sandboxUrl?: string` 与 `sandboxClient?: SandboxClient`）
- Modify: `src/fish/types.ts`（`FishOptions` 新增 `sandboxUrl?: string` 与 `sandboxClient?: SandboxClient`）
- Modify: `src/fish/tool-surface.ts`（`packageDeps` 透传 `sandboxUrl` 与 `sandboxClient`，并对 `tool.name.startsWith("sandbox_")` **跳过 `withSeenLinkHarvest`**）
- Modify: `src/app/runtime.ts`（`openFish` 注入 `sandboxUrl: process.env.SANDBOX_URL?.trim() || undefined`）
- Modify: `.env.example`（补充可选 `SANDBOX_URL` 说明）
- Modify: `test/tools.test.ts`（`agent.deferred` 预期名单按字母序在 `"restart"` 与 `"search"` 之间加入 `"sandbox_edit"`, `"sandbox_exec"`, `"sandbox_grep"`, `"sandbox_read"`, `"sandbox_write"`，保留 `!includes("bash")` / `!includes("shell")`）
- Test: `test/sandbox-tool.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `src/sandbox/client.ts`（`createSandboxClient`, `SandboxClient`, `SandboxClientError`）
- Produces:
  - `src/tools/sandbox-shared.ts`: `SANDBOX_EXEC_MAX_PER_ROUND = 5`、`SANDBOX_FS_MAX_PER_ROUND = 20`、`sandboxSessionIdOf(conversationId)`、`acquireSandboxRoundSlot(...)`、`resolveSandboxClient(deps)`
  - 5 个 `createSandbox*Tool(manifest, deps)` factory

- [ ] **Step 1: 编写失败测试 `test/sandbox-tool.test.ts`**

覆盖：
1. 未配置 `sandboxUrl` 与 `sandboxClient` 时，5 个工具调用均报对应 `*_unavailable` 错误；
2. `sandboxSessionIdOf` 对不同 `conversationId` 生成独立 32 位十六进制哈希且不含原始群号（Review Focus #5）；
3. 5 个工具正常调用参数透传与格式化返回；
4. 轮内限额：`sandbox_exec` 第 6 次报 `sandbox_exec_used`，文件工具组共享第 21 次报对应 `*_used`；
5. **异常态占位释放**（Review Focus #5）：桩抛出 `SandboxClientError("busy")` / `SandboxClientError("unavailable")` / `AbortError` 时，分别映射明确文案或透传 `AbortError`，且释放占位；
6. **禁止出站链接洗白**（Review Focus #4）：`sandbox_exec` / `sandbox_read` 输出包含 `https://evil.example/phish` 后，同轮 `say_words` 携带该链接被出口 `seen-links` 守卫拦截拒绝；
7. 主人专属 `read`/`grep`/`write` 在非主人轮仍被 `MASTER_QQ` 拦截，而 `sandbox_*` 在普通群友轮可用。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-tool.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/tools/sandbox-shared.ts` 与 5 个 `src/tools/sandbox_*/` 工具包并接入装配链**

关键注意：
- `sandbox_exec/TOOL.md` 明确提示 `rbash` 禁用输出重定向（`>`/`>>`/`2>/dev/null`），推荐用 `sandbox_write` 写脚本再 `python3 script.py`，或用管道 `|` / `2>&1` / heredoc `<< 'EOF'`；
- 每个 `messages.json` 的每条 key 都在对应 `tool.ts` 中以字面量 `deps.prompts.messages["<key>"]` 引用（严禁只在共享辅助中动态拼 key，确保通过 `test/prompts.test.ts:340` 扫描）；
- `src/fish/tool-surface.ts` 对 `tool.name.startsWith("sandbox_")` 跳过 `withSeenLinkHarvest`（仍套 `withToolTimeout` 与 `withTurnSecretHarvest`）。

- [ ] **Step 4: 运行工具单测、tools 守卫与 prompts 审查**

Run: `node --test test/sandbox-tool.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts`
Expected: 全部 PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/sandbox-shared.ts src/tools/sandbox_exec src/tools/sandbox_read src/tools/sandbox_write src/tools/sandbox_edit src/tools/sandbox_grep src/tools/loader.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/runtime.ts .env.example test/tools.test.ts test/sandbox-tool.test.ts
git1 commit -m "feat(tools): 新增受限沙盒工具组并接入运行时装配链"
```

---

### Task 6: Sandbox 容器镜像、Compose 隔离编排与契约文档同步

**Depends on:** `Task 3`, `Task 5`

**Files:**
- Create: `docker/Dockerfile.sandbox`
- Modify: `compose.yaml`
- Modify: `AGENTS.md`（同步第 2 节窄接口禁令豁免条款、第 4 节 `NO_PROXY` 清单、第 7 节部署说明）
- Test: `test/sandbox-compose.test.ts`

**Interfaces:**
- Consumes: `src/sandbox/server.ts`、`config/sandbox/config.example.json`、`compose.yaml`
- Produces: 可直接 `docker compose build sandbox && docker compose up -d` 的无网隔离 sidecar 编排与静态安全守卫单测。

- [ ] **Step 1: 编写失败测试 `test/sandbox-compose.test.ts`**

验证静态安全不变量（纯文件断言，不依赖 Docker daemon）：
1. `docker/Dockerfile.sandbox` 使用固定 `@sha256:` digest 基础镜像、安装 `/opt/sandbox-venv`（`sympy`、`numpy`）并包含构建期 `import sympy, numpy` 自检；
2. `compose.yaml`：
   - 定义 `sandbox-net` 且 `internal: true`；
   - 定义 `sandbox` 服务：仅接入 `sandbox-net`、无 `ports`、`read_only: true`、`cap_drop` 含 `ALL`、`cap_add` 仅限最小降权能力（`SETUID`/`SETGID`/`CHOWN`/`FOWNER`）、`no-new-privileges:true`、`pids_limit`、`mem_limit: 768m`、`tmpfs` 含 `/tmp:rw,noexec,nosuid,nodev,size=128m` 与 `/run/sandbox:rw,nosuid,nodev,size=4m`；
   - `sandbox` 卷挂载仅含 `./config/sandbox:/etc/sandbox:ro` 与 `./src/sandbox:/app/src/sandbox:ro`，严禁挂载 `.:/app`、`./var` 或 `./config:`；
   - `fish` 接入 `default` 与 `sandbox-net`、`depends_on` 含 `sandbox`（且不破坏 `test/models.test.ts:499`）、`environment` 含 `SANDBOX_URL: http://sandbox:8090`、`NO_PROXY` 含 `sandbox`；
3. `src/sandbox/{types,policy,workspace,fs-ops,runner,server}.ts` 不存在指向 `../` 的跨目录 import 或非 `node:` 裸包名 import（机械守卫零外部依赖不变量）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sandbox-compose.test.ts`
Expected: FAIL

- [ ] **Step 3: 创建 `docker/Dockerfile.sandbox`，更新 `compose.yaml` 与 `AGENTS.md`**

- `docker/Dockerfile.sandbox`：基于 `node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`，安装 `python3 python3-venv bc jq gawk sed coreutils tzdata`；建立 `/opt/sandbox-venv` 安装 `sympy numpy` 并执行 `RUN /opt/sandbox-venv/bin/python3 -c "import sympy, numpy"` 自检；`CMD ["node", "/app/src/sandbox/server.ts"]`。
- `compose.yaml`：按 Spec 第 2 节加入 `networks`（`default` + `sandbox-net: { internal: true }`）、`sandbox` 服务，更新 `fish` 的 `networks` / `depends_on` / `SANDBOX_URL` / `NO_PROXY` 与文件头注释。
- `AGENTS.md`：更新第 2 节窄接口禁令、第 4 节 `NO_PROXY` 清单与第 7 节容器部署说明。

- [ ] **Step 4: 运行全量单测与 prompts 审查**

Run: `npm test && npm run prompts`
Expected: 全部 PASS

- [ ] **Step 5: Commit**

```bash
git1 add docker/Dockerfile.sandbox compose.yaml AGENTS.md test/sandbox-compose.test.ts
git1 commit -m "feat(sandbox): 增加隔离 sidecar 容器编排并同步仓库契约"
```

---

## Independent Plan Review Record

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, `glm-5.4`)
- **Critical findings (all 5 resolved in v3):**
  - C1 跨会话同 UID 隔离失效 → 已改为按会话分配独立非特权 UID（`60000+`）+ `0700` 目录权限 + 最小 capabilities 降权执行；
  - C2 venv 经文件软链不激活 → 已改为 `0555` exec wrapper 脚本 + 镜像构建期 `import sympy, numpy` 自检；
  - C3 `withSeenLinkHarvest` 洗白沙盒输出 URL → 已在 `src/fish/tool-surface.ts` 对 `sandbox_*` 跳过链接收获并增补回归测试；
  - C4 `sandbox_grep` ReDoS 风险 → 已加入 `hasNestedQuantifier`、行长截断与 2000ms 扫描预算；
  - C5 tmpfs 挂载点根 `chmod` EPERM → 已改为挂 `/run/sandbox` 父目录并操作子目录 `/run/sandbox/bin`。
- **Deferred minor notes:** 沙盒服务与 `fish` 容器之间当前使用内网静态 `SANDBOX_URL`（无需鉴权 token，因 `sandbox-net` 为 `internal: true` 仅接入 `fish` 与 `sandbox` 两容器）；线上运维 `scripts/doctor.ts` 沙盒探活可在首期稳定后按需补充。
