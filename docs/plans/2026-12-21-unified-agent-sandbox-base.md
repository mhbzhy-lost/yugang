# 统一 Agent 五件套沙盒基座实施计划

> **For agentic workers:** Implement this plan task-by-task in order (Task 3 and Task 4 have disjoint files and may run in parallel once Task 2 passes). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a dependent task before its prerequisite task's tests pass.

**Goal:** 裁撤独立的 `sandbox` 子代理（`dispatch_sandbox`）、全部 7 个 `sandbox_*` 工具包及 4 个废弃宿主磁盘工具包，将「`read` / `write` / `edit` / `grep` / `bash` 标准五件套 + 独立无网受限沙盒路径 + 宿主无感媒体过桥」统一为主鱼（群聊与私聊）及全部 5 个 Clean 子代理（`research` / `eh` / `draw` / `meme-ingest` / `news`）的默认基座能力。

**Architecture:** 物理执行继续 100% 落在无网只读的 `yugang-sandbox` sidecar 容器内，绝不在 `fish` 进程开放宿主 shell 或宿主仓库读写。主鱼按 `pi-durable` 会话绑定持久沙盒命名空间 `conv:<conversationId>`（1h TTL，私聊 `/new` 主动销毁）；所有 `runCleanSubagent` 多轮子代理在运行器基座层自动挂载同源五件套、分配一次性任务沙盒 `job:<agentName>:<runId>`（`news` 为 `run:news:<runId>`）并在 `finally` 调新增的 `POST /session/destroy` 立即杀进程删目录归还 UID。跨容器二进制文件传输对模型完全隐藏：`write` / `edit` / `bash` 自动将本轮附图与文本中引用的合法 `MEDIA_ROOT` 相对路径按双侧硬封禁懒同步进当前沙盒；主鱼 `say_media` / `look` 与子代理结算自动从沙盒提取成品落盘 `MEDIA_ROOT/sandbox/`，彻底消除 `import` / `export` 工具与自定义参数。

**Tech Stack:** TypeScript (Node >= 22.13 native TS, `node:test`, `node:http`), `@earendil-works/pi-durable@1.7.0`, `@earendil-works/pi-ai@1.7.0`, Docker Compose `yugang-sandbox` sidecar (`rbash` + Linux UID isolation).

**Spec:** 本会话架构对齐定稿结论（完整需求约束与边界已固化于下方 Global Constraints 与 Review Focus）。

## Global Constraints

- **物理隔离零退让**：五件套（`read` / `write` / `edit` / `grep` / `bash`）100% 经 HTTP 发往无网 `yugang-sandbox` sidecar 执行，严禁在 `fish` 容器进程内 `spawn` shell 或读写宿主仓库文件；3 个非通用多轮组件（拍前单步裁判 `engage-planner`、含同名网页 `read` 动作的嵌套 Chromium 驱动 `browser`、本机小模型单工具翻译器 `local-draw`）不挂文件五件套，`browser` 抓包直接写入父级 `research` 的专属沙盒。
- **纯粹标准五件套签名**：不保留任何 `sandbox_*` 工具，也不在 `bash` 上暴露 `imports` / `exports` / `files` 参数：`read({ path, startLine?, endLine? })`、`write({ path, content })`、`edit({ path, oldText, newText, replaceAll? })`、`grep({ pattern, path?, isRegex?, maxMatches? })`、`bash({ command, timeoutSeconds? })`。
- **外链防洗白与双遍脱敏红线**：`read` / `write` / `edit` / `grep` / `bash` 必须全部纳入 `src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest`，子代理基座五件套 `verifiedUrls` 恒为空；所有沙盒文本输出必经 `sanitizeSandboxOutput` + 双遍 `redactSecrets`。
- **工具面与包总数精确收敛**：删除 12 个旧包（7 个 `sandbox_*` + `dispatch_sandbox` + 旧宿主 `read`/`write`/`grep`/`tree`）、重建 5 个标准包后，`src/tools/loader.ts` 全仓精确 **34 包**（主鱼默认注册 **20** + 按需 `screenshot_messages` **1** + `SUBAGENT_INTERNAL_TOOL_PACKAGES` **13**）；`SUBAGENT_DISPATCH_TOOL_PACKAGES` 精确 **3 个**（`dispatch_draw` / `dispatch_research` / `dispatch_meme_ingest`）；`GROUP_ONLY_TOOL_NAMES` 精确 **4 个**（`remind` / `watch` / `dispatch_research` / `screenshot_messages`），群聊默认可见 **19**（配截图 **20**）、私聊可见 **17**。
- **画图工作流零触碰**：严禁修改 `src/tools/draw/**`（54 份工作流 JSON、后端与角色词表），仅在 `src/subagents/draw/index.ts` 向 `runCleanSubagent` 透传 `sandbox` 基座配置。
- **路径、Git 与验证门禁**：路径唯一派生自 `src/paths.ts`；Git 优先使用 `git1`（不可用回退 `git`）；提交信息遵守 `type(scope): 中文祈使句`（≤50 字、无句号、无 AI 署名）；完成验收必须同时通过 `npm test`、`npm run typecheck`、`npm run prompts`（`inspectPromptMatrix` P0 = 0）。

## Review Focus

以下 5 类隐蔽失效模式最容易在实施中引入安全缺口或静默回归，每条均绑定到对应任务的显式单测：

1. **透明入站媒体懒同步的路径穿越与禁区洗白**（归属 Task 2）：`write` / `edit` / `bash` 自动提取媒体引用时，必须永远按非特权档（`privileged = false`）执行 `isBlockedImportPathWithRoots`（词法 + `realpath` 双侧小写折叠）与 `O_NOFOLLOW | O_NONBLOCK` 有界读取——绝对路径、`..`、`browser/*`、`meme-inbox/*`、`.env*`、`config/auth.json*`、`var/fish.db`、`/tmp/yugang/*` 及指向 `MEDIA_ROOT` 外的软链一律静默跳过不导入，且绝不向模型泄露宿主机文件存在与否。
2. **`say_media` / `look` 沙盒兜底被伪造文件头绕过或残留脏文件**（归属 Task 3）：`say_media("fake.png")` 或 `look("fake.png")` 从当前会话沙盒拉回字节落盘 `<MEDIA_ROOT>/sandbox/<ts>-<6hex>-fake.png` 后，必须继续走完原 `validateOutbound` / `readLookImage` 魔数与大小校验；一旦校验失败（如文本冒充 PNG 触发 `media_magic` / `look_type`），必须在抛错前 `rmSync` 删除刚落盘的 `sandbox/...` 文件，且 `browser/...` / `meme-inbox/...` 形态入参必须在触达沙盒前直接按原错误码拒绝。
3. **一次性子代理沙盒泄漏 UID 槽位、残留逃逸进程或在途误删**（归属 Task 1 & Task 4）：sidecar `POST /session/destroy` 对 `activeCount > 0` 的运行中会话返回 `409 session_busy`，对空闲会话必须先 `killProcessesByUid(uid)` 再 `rmSync` 目录最后归还 UID，对未知 `sessionId` 幂等返回 `{ sessionId, destroyed: false }`；`runCleanSubagent`（无论 `ok` / `failed` / `aborted` / 抛错）以及 `news` 源料预写半途失败分支必须在 `finally` 调 `destroy` 回收。
4. **沙盒文件或 `bash` 输出中的 URL 洗白进出站白名单**（归属 Task 2 & Task 5）：主鱼调用 `read` / `grep` / `bash` 读到含 `https://evil.example/x` 的内容后，紧接着 `say_words` 发送该链接必须被 `unseen_link` 拦截；子代理在五件套中读到的任何 URL 不得出现在 `SubagentOutcome.verifiedUrls`。
5. **全仓工具包计数、子代理 `tools.json` 重复声明与 Prompt 门禁漂移**（归属 Task 4 & Task 5 & Task 6）：`agents/{research,eh,news,draw,meme-ingest}/tools.json` 不得残留任何 `sandbox_*` 或与五件套重名的声明；当测试未注入 `sandboxClient` 且无 `sandboxUrl` 时，`runCleanSubagent` 自动裁剪不可用的五件套（保持离线降级与纯领域单测兼容），注入后则稳定挂载 `[...domainTools, "read", "write", "edit", "grep", "bash"]`；`npm run prompts` P0 告警数必须为 0。

---

## File Structure & Parallelization Map

### 新增文件
- `src/tools/bash/{TOOL.md,schema.json,messages.json,tool.ts}`：主鱼与子代理共用的标准受限 `bash` 工具包（Task 2）
- `src/tools/edit/{TOOL.md,schema.json,messages.json,tool.ts}`：标准沙盒文件精确编辑工具包（Task 2）
- `src/subagents/sandbox-base.ts`：从五件套 manifest 单一真源加载声明、构建 `SubagentTool[]`、结算前自动提取子代理沙盒成品文件与 `finally` 销毁 helper（Task 4）

### 重写文件（原路径由旧宿主磁盘包切换为纯沙盒 sidecar 包）
- `src/tools/read/{TOOL.md,schema.json,messages.json,tool.ts}`（Task 2）
- `src/tools/write/{TOOL.md,schema.json,messages.json,tool.ts}`（Task 2）
- `src/tools/grep/{TOOL.md,schema.json,messages.json,tool.ts}`（Task 2）

### 删除文件与目录
- `src/tools/{tree,sandbox_read,sandbox_write,sandbox_edit,sandbox_grep,sandbox_exec,sandbox_import,sandbox_export,dispatch_sandbox}/`（共 9 个目录整删，连同重写前的 3 个旧宿主包共消除 12 个旧包，Task 2 & Task 5）
- `agents/sandbox/`、`src/subagents/sandbox/`、`test/subagent-sandbox.test.ts`（独立沙盒工程师子代理整套删除，Task 5）

### 主要修改文件
- Sidecar 与配置：`src/sandbox/{types,workspace,server,client}.ts`、`config/sandbox/config.example.json`（Task 1）
- 沙盒共享内核与围栏：`src/tools/sandbox-shared.ts`、`src/tools/fs-shared.ts`（Task 2）
- 主鱼透明出站与 `/new` 清理：`src/tools/say_media/{tool.ts,TOOL.md}`、`src/tools/look/{tool.ts,TOOL.md}`、`src/commands/admin.ts`、`src/app/runtime.ts`（Task 3）
- 子代理基座与 5 个活跃子代理：`src/subagents/{types,runner}.ts`、`src/subagents/research/{tools,index,dispatch-tool}.ts`、`src/subagents/eh/{tools,index}.ts`、`src/subagents/draw/index.ts`、`src/subagents/meme-ingest/index.ts`、`src/external/{news-agent,news-sandbox}.ts`、`agents/{research,eh,news}/{tools.json,system.md}`、`agents/draw/system.md`（Task 4）
- 注册装配与文案门禁：`src/tools/{loader,catalog,types}.ts`、`src/fish/{tool-surface,types}.ts`、`src/app/boot.ts`、`src/tools/browser/{tool.ts,TOOL.md}`、`prompt/{runtime.md,README.md,scenes/group.md}`、`src/fish/prompt-inspect/{inspect,types}.ts`、`scripts/{prompts,real-model-smoke}.ts`、`AGENTS.md` 及对应 `test/*.test.ts`（Task 5 & Task 6）

### 依赖与并行拓扑
- `Task 1` → `Task 2` → **可并行组：`Task 3` ∥ `Task 4`**（文件完全不重叠）→ `Task 5` → `Task 6`

---

### Task 1: Sidecar 会话主动销毁端点 `POST /session/destroy`、`/bin/ls` 白名单与 64 槽扩容

**Depends on:** `none`

**Files:**
- Modify: `src/sandbox/types.ts`
- Modify: `src/sandbox/workspace.ts`
- Modify: `src/sandbox/server.ts`
- Modify: `src/sandbox/client.ts`
- Modify: `config/sandbox/config.example.json`
- Test: `test/sandbox-client.test.ts`, `test/sandbox-policy.test.ts`

**Interfaces:**
- Produces:
  - `SandboxDestroyRequest { readonly sessionId: string }` & `SandboxDestroyResult { readonly sessionId: string; readonly destroyed: boolean }` in `src/sandbox/types.ts`
  - `WorkspaceManager.destroySession(sessionId: string): boolean` in `src/sandbox/workspace.ts` (throws `SandboxFsError("session_busy", ...)` when `entry.activeCount > 0`)
  - `POST /session/destroy` in `src/sandbox/server.ts` (200 `{ sessionId, destroyed }`, 409 `{ error: "session_busy" }`, 400 bad `sessionId`, 403 local origin)
  - `SandboxClient.destroy?(req: SandboxDestroyRequest, signal?: AbortSignal): Promise<SandboxDestroyResult>` in `src/sandbox/client.ts`

- [ ] **Step 1: 在 `test/sandbox-client.test.ts` 与 `test/sandbox-policy.test.ts` 编写失败单测（含 Review Focus #3）**

新增以下断言：
1. 调用 `client.write({ sessionId, path: "a.txt", content: "hi" })` 后工作区目录存在且占用 UID 槽位；调用 `await client.destroy!({ sessionId })` 返回 `{ sessionId, destroyed: true }`，目录被物理删除且 UID 槽位归还（在 `maxSessions: 1` 下可立即分配给新 `sessionId`）；
2. 对不存在或已销毁的 `sessionId` 再次调用 `client.destroy!({ sessionId })` 幂等返回 `{ sessionId, destroyed: false }`；
3. 当会话 `markActive(sessionId)` 处于运行态时请求 `POST /session/destroy` 返回 HTTP `409`（`SandboxClientError` `remoteCode === "session_busy"`），且目录不被误删；
4. `config/sandbox/config.example.json` 包含 `"ls": "/bin/ls"` 且 `limits.maxSessions === 64`，`parseSandboxPolicy` 校验通过。

- [ ] **Step 2: 运行测试确认红灯失败**

Run: `node --test test/sandbox-client.test.ts test/sandbox-policy.test.ts`
Expected: FAIL（`client.destroy` 未定义 / 404 `not_found` / `maxSessions` 仍为 16）

- [ ] **Step 3: 实现 `WorkspaceManager.destroySession`、`POST /session/destroy`、`SandboxClient.destroy` 与示例配置升级**

关键细节：
- `SandboxFsErrorCode` 新增 `"session_busy"`；
- `WorkspaceManager.destroySession(sessionId)` 先 `validateSessionId(sessionId)`，未命中 `this.sessions` 返回 `false`；若 `entry.activeCount > 0` 抛 `new SandboxFsError("session_busy", "会话仍有运行中的命令，暂不可销毁")`；否则调用现有 `this.deleteSession(id, entry)`（内含 `killProcessesByUid(entry.uid)` → `rmSync` → 归还并排序 `freeUids`）并返回 `true`；
- `server.ts` 将 `"/session/destroy"` 加入非 POST 的 `405` 列表，POST 分支读取 JSON body、校验 `sessionId`、调 `manager.destroySession(sessionId)`，`SandboxFsError("session_busy")` 映射为 `409 { error: "session_busy", message: err.message }`；同时在 `/fs/write-binary` 与 `/fs/read-binary` 读写区间包 `manager.markActive(sessionId)` / `finally { manager.markIdle(sessionId); }`，防止在途二进制流传输被并发 `destroy` 误删；
- `SandboxClient` 接口将 `destroy?` 声明为可选方法（兼容存量测试手写 mock 桩），`createSandboxClient` 实现 `destroy(req, signal)` 走 `postJson("/session/destroy", req, 10_000, signal, false)`；
- `config/sandbox/config.example.json` 在 `tools` 增补 `"ls": "/bin/ls"`，`limits.maxSessions` 改为 `64`。

- [ ] **Step 4: 运行沙盒侧单测确认全绿**

Run: `node --test test/sandbox-client.test.ts test/sandbox-policy.test.ts test/sandbox-fs-ops.test.ts test/sandbox-runner.test.ts test/sandbox-compose.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/sandbox/ config/sandbox/config.example.json test/sandbox-client.test.ts test/sandbox-policy.test.ts
git1 commit -m "feat(sandbox): 增加会话主动销毁端点并扩充默认隔离槽位"
```

---

### Task 2: 重构 `sandbox-shared.ts`（命名空间、透明懒同步、产物提取）并建立标准五件套工具包

**Depends on:** `Task 1`

**Files:**
- Modify: `src/tools/fs-shared.ts`
- Modify: `src/tools/sandbox-shared.ts`
- Delete: `src/tools/tree/`
- Rewrite: `src/tools/read/{TOOL.md,schema.json,messages.json,tool.ts}`
- Rewrite: `src/tools/write/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/edit/{TOOL.md,schema.json,messages.json,tool.ts}`
- Rewrite: `src/tools/grep/{TOOL.md,schema.json,messages.json,tool.ts}`
- Create: `src/tools/bash/{TOOL.md,schema.json,messages.json,tool.ts}`
- Modify: `src/tools/loader.ts` (临时先让新五件套与旧 `sandbox_*` 共存或在本任务保持 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 兼容，注意 `messages.json` key 使用 `read_*` / `write_*` / `edit_*` / `grep_*` / `bash_*` 与旧 `sandbox_*` 零撞车；`tree` 从 `FACTORIES` 与 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 移除)
- Test: `test/fs-shared.test.ts`, `test/sandbox-tool.test.ts`, `test/platform-isolation-fixes.test.ts`, `test/channel-core-coupling.test.ts`

**Interfaces:**
- Produces in `src/tools/sandbox-shared.ts`:
  - `export const BASE_SANDBOX_TOOL_NAMES = Object.freeze(["read", "write", "edit", "grep", "bash"] as const);`
  - `export type BaseSandboxToolName = (typeof BASE_SANDBOX_TOOL_NAMES)[number];`
  - `export function mainSandboxScopeOf(conversationId: ConversationId | string): string` → `` `conv:${String(conversationId)}` ``
  - `export function subagentSandboxScopeOf(agentName: string, runId: string): string` → `` `job:${agentName}:${runId}` ``
  - `export function extractReferencedMediaPaths(text: string): string[]`（只抽 `\b(?:inbound|gen|eh|screenshots)\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\b` 去重保序）
  - `export function autoStageMediaForSandbox(options: { client: SandboxClient; scopeKey: string; mediaRoot: string; texts?: readonly string[]; extraRefs?: readonly string[]; staged?: Set<string>; signal?: AbortSignal }): Promise<string[]>`
  - `export function exportSandboxFileToMedia(options: { client: SandboxClient; scopeKey: string; sandboxPath: string; mediaRoot: string; signal?: AbortSignal }): Promise<{ relMediaPath: string; bytes: number } | undefined>`
  - `export function destroySandboxScope(client: SandboxClient | undefined, scopeKey: string, signal?: AbortSignal): Promise<boolean>`（同步清理该 `scopeKey` 在进程内的懒同步已传缓存 `stagedBySession`）
  - `export interface SandboxBashArgs { command: string; timeoutSeconds?: number }`（`execSandboxOpKernel` 支持 `"bash"` 别名及原 `"exec"` 兼容直到 Task 5 删除旧包）
- Produces tool factories:
  - `createReadTool` (`src/tools/read/tool.ts`), `createWriteTool` (`src/tools/write/tool.ts`), `createEditTool` (`src/tools/edit/tool.ts`), `createGrepTool` (`src/tools/grep/tool.ts`), `createBashTool` (`src/tools/bash/tool.ts`) — 全部始终返回 `ToolRegistration`（不依赖 `master` 才注册，群聊与私聊同权），以 `mainSandboxScopeOf(api.conversationId)` 作为 `scopeKey`。

- [ ] **Step 1: 在 `test/sandbox-tool.test.ts` 与 `test/fs-shared.test.ts` 编写五件套与 Review Focus #1 失败单测**

覆盖断言：
1. 五件套 `createReadTool` / `createWriteTool` / `createEditTool` / `createGrepTool` / `createBashTool` 无需配置 `master` 即可注册，参数 Schema 纯净（`bash` 仅 `{ command, timeoutSeconds? }`，`additionalProperties: false`）；
2. `mainSandboxScopeOf("42")` 与 `subagentSandboxScopeOf("research", "job-1")` 派生的 `sandboxSessionIdOf` 均为 32 位小写十六进制且彼此不同，亦不等于裸 `"42"`；
3. **透明懒同步正向**：`mediaRoot/inbound/pic.png` 存在时，调用 `bash({ command: "python3 -c 'open(\"inbound/pic.png\", \"rb\")'" })` 或先 `write({ path: "job.py", content: "p = 'inbound/pic.png'" })`（以及本轮 `roundMediaRefsOf` 含 `"inbound/round.png"` 时首次调 `bash`），宿主自动通过 `writeBinary` 按同名相对路径 `inbound/pic.png`、`inbound/round.png` 推入当前会话沙盒，同会话二次调用不重复上传；
4. **Review Focus #1 封禁测试**：命令或本轮引用里出现 `/etc/passwd`、`../.env`、`inbound/../../config/auth.json`、`browser/shot.png`、`meme-inbox/a.png`、`var/fish.db`、`/tmp/yugang/draft.txt` 或指向 `mediaRoot` 外的软链 `inbound/link.png` 时，`autoStageMediaForSandbox` 零 `writeBinary` 调用、不抛宿主路径错误、`bash` 正常继续执行；
5. `destroySandboxScope` 调用 `client.destroy` 并清空该会话的内存 `staged` 记账，销毁后再次引用同一 `inbound/pic.png` 会重新 `writeBinary`。

- [ ] **Step 2: 运行测试确认红灯失败**

Run: `node --test test/fs-shared.test.ts test/sandbox-tool.test.ts`
Expected: FAIL（新导出符号与 `src/tools/bash`、`src/tools/edit` 尚不存在，旧 `createReadTool` 仍走宿主磁盘）

- [ ] **Step 3: 清理 `fs-shared.ts` 宿主读写死代码，实现 `sandbox-shared.ts` 新内核与标准五件套包**

关键细节：
- `src/tools/fs-shared.ts` 删除 `execRepoFsKernel`、`RepoFs*Args`、`resolveInside`、`withinSand`、`ensureSandRoot`、`resolveReadable`、`snapshotTrigger` 等仅旧宿主 `read/write/grep/tree` 使用的代码；完整保留 `SAND_ROOT`、`isBlockedRepoPath`、`fenceReadablePath`、`LinkFenceResult`、`hasAnyMasterConfigured`、`isTriggeredByMaster`、`assertTriggeredByMaster`、`isMasterPrivateConversation`、`mastersOf`、`MasterGateDeps`、`SnapshotApi`；
- `autoStageMediaForSandbox` 内部提取候选路径（`extraRefs` 经 `normalizeImportSource` 清洗后仍须匹配 `/^(?:inbound|gen|eh|screenshots)\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/`，再并上 `texts` 的 `extractReferencedMediaPaths`），逐个走非特权 `resolveImportSource(ref, mediaRoot, false)` + `readBoundedRegularFile(realPath, MAX_SANDBOX_IMPORT_BYTES)` + `client.writeBinary({ sessionId, path: ref, data }, signal)`；任何 `SandboxImportError` 静默忽略（不中断主流程），每 `sessionId` 最多缓存 16 个已传路径（进程级 Map 超过 256 个会话按 FIFO 淘汰防内存增长）；
- `exportSandboxFileToMedia`：支持剥除可选 `"sandbox:"` 前缀，校验相对路径合法且首段不是 `"browser"` 或 `"meme-inbox"`、文件名匹配 `SAFE_EXPORT_NAME_RE`，调 `client.readBinary({ sessionId, path }, signal)`；若远端返回 `SandboxClientError` 且 `remoteCode === "not_found"`（或消息含文件不存在）则返回 `undefined`；否则原子落盘 `<mediaRoot>/sandbox/${Date.now()}-${randomBytes(3).toString("hex")}-${safeBasename}` 并返回 `{ relMediaPath: "sandbox/...", bytes }`；
- 五件套 `TOOL.md` 均写清中文说明与受限无网工作区语义（`bash/TOOL.md` 注明只支持白名单命令 `python3`/`jq`/`bc`/`awk`/`sed`/`ls` 等、不支持 `cd` 与 shell `>` 重定向，多行脚本先 `write` 再 `bash`，群聊附图 `inbound/...` 可在脚本中按原路径直接打开，生成的图片直接传沙盒相对路径给 `say_media` 即可发送）；回执 key 字面量一一对应各自的 `messages.json`（`read_unavailable` / `bash_unavailable` 等）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/fs-shared.test.ts test/sandbox-tool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/ test/fs-shared.test.ts test/sandbox-tool.test.ts
git1 commit -m "feat(tools): 建立沙盒标准五件套与无感入站媒体懒同步内核"
```

---

### Task 3: `say_media`、`look` 透明沙盒文件兜底与私聊 `/new` 沙盒联动销毁

**Depends on:** `Task 2` *(可与 `Task 4` 并行)*

**Files:**
- Modify: `src/tools/say_media/tool.ts`
- Modify: `src/tools/say_media/TOOL.md`
- Modify: `src/tools/look/tool.ts`
- Modify: `src/tools/look/TOOL.md`
- Modify: `src/commands/admin.ts`
- Modify: `src/app/runtime.ts`
- Test: `test/say-media-sandbox.test.ts` (新建聚焦单测文件，避免与其他测试冲突)

**Interfaces:**
- Consumes from Task 2: `mainSandboxScopeOf`, `exportSandboxFileToMedia`, `destroySandboxScope`, `resolveSandboxClient` from `src/tools/sandbox-shared.ts`
- Produces:
  - `say_media({ media })` 与 `look({ ref })` 支持直传当前主鱼会话沙盒内的图片相对路径（如 `"gacha_dist.png"`、`"out/chart.png"` 或 `"sandbox:chart.png"`）
  - `AdminCommandDeps.onConversationReset?: (convId: ConversationId) => Promise<void> | void` in `src/commands/admin.ts`

- [ ] **Step 1: 新建 `test/say-media-sandbox.test.ts` 编写失败单测（含 Review Focus #2）**

覆盖断言：
1. 沙盒工作区 `mainSandboxScopeOf(convId)` 内存在合法 1×1 PNG 文件 `charts/gacha.png`（`MEDIA_ROOT` 下不存在）时，调用 `say_media({ media: "charts/gacha.png" })` 自动从沙盒拉取落盘 `MEDIA_ROOT/sandbox/<ts>-<hex>-gacha.png` 并成功入队 `outbox`；
2. 同一沙盒内存在合法 PNG `plot.png` 时，调用 `look({ ref: "plot.png" })`（以及 `mode: "metadata"`）成功读取并走完视觉描述 / PNG 元数据解析；
3. **Review Focus #2 禁区与伪造魔数清理**：
   - `say_media({ media: "browser/leak.png" })` 与 `say_media({ media: "meme-inbox/raw.png" })` 直接抛 `say_media_browser` / `say_media_inbox`，绝不调用 `sandboxClient.readBinary`；
   - 沙盒内写入纯文本文件 `"not an image"` 命名为 `fake.png`，调用 `say_media({ media: "fake.png" })` 抛 `media_magic`（调用 `look({ ref: "fake.png" })` 抛 `look_type`），且 `<MEDIA_ROOT>/sandbox/` 目录下**零残留文件**；
   - 沙盒与 `MEDIA_ROOT` 均不存在 `ghost.png` 时，照常抛原 `media_missing` / `look_missing`；
4. 私聊主人执行 `/new` 重置会话时，触发 `onConversationReset(conv.id)` 并调用 `sandboxClient.destroy` 销毁 `mainSandboxScopeOf(conv.id)` 对应的沙盒会话；沙盒不可达时 `/new` 仍正常成功返回 `cmd_new_ok`。

- [ ] **Step 2: 运行测试确认红灯失败**

Run: `node --test test/say-media-sandbox.test.ts`
Expected: FAIL（`say_media` 报 `media_missing`、`/new` 未触发 `destroy`）

- [ ] **Step 3: 实现 `say_media`、`look` 沙盒兜底与 `/new` 联动销毁**

关键细节：
- 在 `src/tools/say_media/tool.ts`：先剥除可选 `"sandbox:"` 前缀得到 `normalizedMedia`，再执行原有的 `inMemeInbox` 与 `inBrowserMedia` 硬拦截（防止 `"sandbox:browser/..."` 或 `"sandbox:meme-inbox/..."` 绕过原错误码）；随后检查 `existsSync(resolve(limits.mediaRoot, normalizedMedia))`；若本地不存在（或显式带了 `"sandbox:"` 前缀）且 `resolveSandboxClient(deps)` 可用，则调 `exportSandboxFileToMedia({ client, scopeKey: mainSandboxScopeOf(api.conversationId), sandboxPath: normalizedMedia, mediaRoot: limits.mediaRoot, signal: context?.abortSignal })`；若返回 `{ relMediaPath }`，令 `effectiveMedia = relMediaPath`，后续在 `validateOutbound` 或 `assertMentions` / `chargeSayRound` 任一步抛错时，在 `catch` 中 `rmSync(resolve(limits.mediaRoot, relMediaPath), { force: true })` 清理临时导出文件后再重抛！
- 在 `src/tools/look/tool.ts`：先剥除可选 `"sandbox:"` 前缀再执行 `inBrowserMedia` 与 `!inInbox` 校验；若显式带 `"sandbox:"` 或本地 `fenceReadablePath(root, full)` 为 `missing`，同样调 `exportSandboxFileToMedia` 拿到临时文件，并在 `look` 的 `finally` 中**无论成功还是失败一律 `rmSync` 删除该临时导出文件**（`look` 只返回文字描述或同步元数据，不向 `outbox` 交付文件，绝不在 `MEDIA_ROOT/sandbox/` 留下孤儿文件）；
- 更新 `say_media/TOOL.md` 与 `look/TOOL.md` 一句话说明支持直接传当前沙盒内生成的图片相对路径；
- `src/commands/admin.ts` 在 `/new` 完成 `conv.reset` 与 `configure` 后 `try { await deps.onConversationReset?.(conv.id); } catch {}`；`src/app/runtime.ts` 在 `createCommandHandler` 注入 `onConversationReset: (convId) => destroySandboxScope(newsSandboxClient(), mainSandboxScopeOf(convId))`（注意 `newsSandboxClient` 是工厂函数，必须调用 `newsSandboxClient()` 取得实例）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/say-media-sandbox.test.ts test/tools.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/say_media/ src/tools/look/ src/commands/admin.ts src/app/runtime.ts test/say-media-sandbox.test.ts
git1 commit -m "feat(media): 支持出口与看图直读会话沙盒并在私聊重置时销毁"
```

---

### Task 4: `runCleanSubagent` 统一五件套基座注入、产物回收与 5 个活跃子代理迁移

**Depends on:** `Task 2` *(可与 `Task 3` 并行)*

**Files:**
- Create: `src/subagents/sandbox-base.ts`
- Modify: `src/subagents/types.ts`
- Modify: `src/subagents/runner.ts`
- Modify: `src/subagents/research/tools.ts`, `src/subagents/research/index.ts`, `src/subagents/research/dispatch-tool.ts`, `agents/research/tools.json`, `agents/research/system.md`
- Modify: `src/subagents/eh/tools.ts`, `src/subagents/eh/index.ts`, `agents/eh/tools.json`, `agents/eh/system.md`
- Modify: `src/external/news-agent.ts`, `src/external/news-sandbox.ts`, `agents/news/tools.json`, `agents/news/system.md`
- Modify: `src/subagents/draw/index.ts`, `agents/draw/system.md`
- Modify: `src/subagents/meme-ingest/index.ts`
- Test: `test/subagent-runner.test.ts`, `test/subagent-research.test.ts`, `test/subagent-eh.test.ts`, `test/subagent-draw.test.ts`, `test/subagent-meme-ingest.test.ts`, `test/news-agent.test.ts`, `test/news-runtime-module.test.ts`, `test/agent-bundle-and-kernels.test.ts`

**Interfaces:**
- Consumes from Task 2: `BASE_SANDBOX_TOOL_NAMES`, `subagentSandboxScopeOf`, `autoStageMediaForSandbox`, `exportSandboxFileToMedia`, `destroySandboxScope`, `execSandboxOpKernel`, `resolveSandboxClient`
- Produces:
  - `CleanSubagentSandboxOptions` in `src/subagents/types.ts`:
    ```ts
    export interface CleanSubagentSandboxOptions {
      readonly client?: SandboxClient;
      /** 缺省 subagentSandboxScopeOf(agentName, randomUUID())。 */
      readonly scopeKey?: string;
      readonly mediaRoot?: string;
      /** 任务帧附带的初始合法媒体相对路径（如 inbound/*、eh/*），在首次 write/edit/bash 时懒同步。 */
      readonly initialMediaRefs?: readonly string[];
      /** 默认 true：runCleanSubagent 退出时 finally 自动 destroySandboxScope（使用独立 5s 超时 signal，不复用已 aborted 的 runSignal，遇 409 session_busy 退避 250ms 重试 1 次）。 */
      readonly destroyOnExit?: boolean;
      /** 默认 false：仅对需要回注/交付沙盒成品的子代理（eh / research）开启结算前自动产物收获，draw / meme-ingest / news 不开启，避免无消费方孤儿文件落盘。 */
      readonly harvestArtifacts?: boolean;
    }
    ```
  - `SubagentOutcome.filePaths?: readonly string[]`（存放子代理沙盒自动收获的非图片可出站文件如 `sandbox/<ts>-<hex>-pack.zip`）
  - 5 个 `agents/{research,eh,news,draw,meme-ingest}/tools.json` 仅保留各自的领域区分工具，零 `sandbox_*` 声明。

- [ ] **Step 1: 在 `test/subagent-runner.test.ts` 及各子代理测试中编写失败单测（含 Review Focus #3 / #4 / #5）**

覆盖断言：
1. `runCleanSubagent` 传入 `sandbox: { client }` 时，送模 `tools` 自动追加 `["read", "write", "edit", "grep", "bash"]`（Schema 来自 `src/tools/{read,write,edit,grep,bash}/` 单一真源），执行结束后（无论正常返回、`max_steps_exceeded` 还是 `AbortSignal` 取消）必定调用 `client.destroy({ sessionId })`；未传 `sandbox.client` 时不追加这 5 个工具（零破坏离线单测）；领域工具若与五件套重名直接抛错；
2. 子代理在 `bash` 中写出图片 `chart.png` 或压缩包 `pack.zip` 并在总结文本提及该文件名时，`runCleanSubagent` 在销毁沙盒前自动提取落盘至 `<mediaRoot>/sandbox/`，图片记入 `outcome.mediaPaths`（伪造魔数图片不记入并清理）、白名单文档/压缩包记入 `outcome.filePaths`，且 `outcome.verifiedUrls` 绝不混入沙盒内出现的 URL；
3. `agents/research/tools.json` 精确声明 5 个领域工具（`search`/`x_search`/`bili_search`/`browser`/`slang_lookup`），`browser` 的 `BrowserSandboxSink` 落盘到**本次 `research` 任务自己的 `scopeKey`**（不再写主鱼 `conversationId`），`research` 通过基座 `read`/`grep` 读取分片并在任务结束销毁该沙盒；
4. `agents/eh/tools.json` 精确声明 3 个领域工具（`eh_browse`/`search`/`saucenao`）；有 `sandboxClient` 时完整挂载 `3 + 5 = 8` 个工具，引用图/抓取图 `eh/*` 经 `write` + `bash`（`python3 pack.py`）生成 `pack.zip` 并在总结提及后自动收获进 `EhSubagentResult.filePaths`，任务结束销毁本次 `job:eh:<jobId>` 沙盒；
5. `agents/news/tools.json` 精确声明 2 个领域工具（`search`/`submit_news_digest`）；沙盒可用时宿主预写 `news/index.md` 到 `run:news:<uuid>`，模型用基座 `read`/`grep` 翻阅交稿后 `finally` 销毁沙盒；预写中途报错时同样调 `destroy` 清理半成品并平滑降级为无五件套的内联清单模式；
6. `runDrawSubagent` 与 `runMemeIngestSubagent` 在 `deps.sandboxClient` 存在时同样获得独立沙盒五件套并在结束时自动 `destroy`。

- [ ] **Step 2: 运行子代理测试确认红灯失败**

Run: `node --test test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/news-agent.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/subagents/sandbox-base.ts`、接入 `runCleanSubagent` 并迁移 5 个子代理**

关键细节：
- `src/subagents/sandbox-base.ts` 模块级惰性缓存一次 `loadToolManifests` 中 `BASE_SANDBOX_TOOL_NAMES` 的 5 个 `AgentToolSpec` + 合并后的五件套默认 `messages`（这样即便单测传入极简 `deps.prompts.messages = {}` 也能拿到五件套的完整回执文案）；
- `harvestSubagentSandboxArtifacts` 仅在本轮调用过 `write` / `edit` / `bash` 且 `mediaRoot` 存在、`status === "ok"` 时运行：从 `rawSummary` 提取候选相对文件名（排除 `eh/`、`inbound/`、`gen/`、`sandbox/`、`screenshots/`、`browser/`、`meme-inbox/` 开头），最多尝试 4 个；图片后缀用 `sniffImageMagic` 核验魔数匹配后缀才入 `mediaPaths`（不匹配立刻 `rmSync`），其余匹配 `FILE_EXT`（`.zip`/`.cbz`/`.pdf`/`.txt` 等）入 `filePaths`，并把总结里的裸沙盒路径替换为导出的 `sandbox/<outName>`（使宿主回注主鱼或 `/eh` 清洗逻辑无缝衔接）；
- `research`：`probeResearchChannels` 的「至少一条调研通道可用」判定只看 `search || xSearch || biliSearch || browser || slang`（避免仅配了 `SANDBOX_URL` 却没有任何联网/百科通道时放行空调研）；`createBrowserSandboxSink` 改为传本次任务的 `researchScopeKey`；
- `eh`：删除 `EH_SANDBOX_NAMESPACE_SUFFIX` 与 `ehSandboxConversationIdOf`，`EH_SUBAGENT_TOOL_NAMES` 收敛为 `["eh_browse", "search", "saucenao"]`；`runEhSubagent` 合并 `outcome.filePaths` 进 `EhSubagentResult.filePaths`；更新 `agents/eh/system.md` 第 77–96 行沙盒章节为标准 `read`/`write`/`edit`/`grep`/`bash`（无需手动导入导出，脚本直读 `eh/...` / `inbound/...`，生成的 `.zip` 在结论写出文件名即由宿主自动收集发送）；
- `news`：`NEWS_AGENT_TOOL_NAMES` 收敛为 `["search", "submit_news_digest"]`；`buildNewsSandboxTask` 与 `agents/news/system.md` 中的 `sandbox_read` / `sandbox_grep` 全部改为 `read` / `grep`；
- `draw` 与 `meme-ingest`：各自 `index.ts` 向 `runCleanSubagent` 传入 `sandbox: { client: resolveSandboxClient(input.deps), scopeKey: subagentSandboxScopeOf("<name>", input.jobId), mediaRoot: input.deps.mediaRoot, initialMediaRefs: input.refs }`。

- [ ] **Step 4: 运行全部子代理与新闻测试确认通过**

Run: `node --test test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/subagent-draw.test.ts test/subagent-meme-ingest.test.ts test/news-agent.test.ts test/news-runtime-module.test.ts test/agent-bundle-and-kernels.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/subagents/ src/external/ agents/ test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/subagent-draw.test.ts test/subagent-meme-ingest.test.ts test/news-agent.test.ts test/agent-bundle-and-kernels.test.ts
git1 commit -m "refactor(subagents): 下沉五件套沙盒为子代理统一基座并清理重复声明"
```

---

### Task 5: 物理删除 `sandbox` 子代理、7 个 `sandbox_*` 包与 `dispatch_sandbox`，收口 34 包工具面

**Depends on:** `Task 3`, `Task 4`

**Files:**
- Delete: `src/tools/{sandbox_read,sandbox_write,sandbox_edit,sandbox_grep,sandbox_exec,sandbox_import,sandbox_export,dispatch_sandbox}/`
- Delete: `agents/sandbox/`, `src/subagents/sandbox/`, `test/subagent-sandbox.test.ts`
- Modify: `src/tools/sandbox-shared.ts` (移除过渡期保留的 `"import"` / `"export"` / `"exec"` 旧分支与死代码)
- Modify: `src/tools/loader.ts`
- Modify: `src/tools/catalog.ts`
- Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/boot.ts`, `src/subagents/dispatch-common.ts`
- Modify: `src/tools/browser/tool.ts`, `src/tools/browser/TOOL.md`
- Test: `test/tools.test.ts`, `test/static-tool-surface.test.ts`, `test/sandbox-tool.test.ts`, `test/browser-tool.test.ts`, `test/browser-sandbox-sink.test.ts`

**Interfaces:**
- Produces:
  - `FACTORIES` in `src/tools/loader.ts`: 精确 **34 个工具包**；`SUBAGENT_INTERNAL_TOOL_PACKAGES` 精确 **13 个**；`SUBAGENT_DISPATCH_TOOL_PACKAGES` 精确 **3 个**（`dispatch_draw` / `dispatch_research` / `dispatch_meme_ingest`）
  - `GROUP_ONLY_TOOL_NAMES` in `src/tools/catalog.ts`: 精确 **4 个**（`remind` / `watch` / `dispatch_research` / `screenshot_messages`）
  - `skipsSeenLinkHarvest` in `src/fish/tool-surface.ts`: 覆盖 `read` / `write` / `edit` / `grep` / `bash`（替代 `name.startsWith("sandbox_")`）

- [ ] **Step 1: 更新 `test/tools.test.ts`、`test/static-tool-surface.test.ts` 与 `test/sandbox-tool.test.ts` 断言（含 Review Focus #4 / #5）**

锁定新工具面数字与防洗白红线：
1. `test/tools.test.ts`：全仓 manifest 精确 **34 个**；`SUBAGENT_INTERNAL_TOOL_PACKAGES` 精确 **13 个**；默认 Root Host 注册 **20 个**（注入 `renderQqScreenshot` 后 **21 个**）；不含任何 `sandbox_*`、`dispatch_sandbox` 或 `tree`；
2. `test/static-tool-surface.test.ts`：群聊工具面精确 **19 个**（配截图 **20 个**），私聊工具面精确 **17 个**；`read` / `write` / `edit` / `grep` / `bash` 同时出现在群聊与私聊工具面中；
3. **Review Focus #4 单测**：对主鱼 `read`、`grep`、`bash` 分别套 `wrapSurfaceTool` 执行返回含 `https://untrusted.example/secret` 的文本后，该轮 `seenLinksOf(round)` 仍为空集。

- [ ] **Step 2: 运行测试确认红灯失败**

Run: `node --test test/tools.test.ts test/static-tool-surface.test.ts test/sandbox-tool.test.ts`
Expected: FAIL（旧包仍在目录中，工具数量为 40/41 而非 34）

- [ ] **Step 3: 整目录删除 8 个沙盒旧包与 `sandbox` 子代理，更新 `loader.ts`、`catalog.ts`、`tool-surface.ts`、`boot.ts`、`browser/tool.ts`**

关键细节：
- 整目录删除 `src/tools/sandbox_*/`、`src/tools/dispatch_sandbox/`、`agents/sandbox/`、`src/subagents/sandbox/`、`test/subagent-sandbox.test.ts`；
- `src/tools/loader.ts` 把 `bash`、`edit`、`grep`、`read`、`write` 作为主鱼活跃工具注册（移出 `SUBAGENT_INTERNAL_TOOL_PACKAGES`）；
- `src/fish/tool-surface.ts`、`src/fish/types.ts`、`src/tools/types.ts`、`src/app/boot.ts` 移除 `sandboxChainOf` 与 `onSandboxJobSettled`（`src/model/config.ts` 中的 `"sandbox"` 字段与 `"repo"` 一样保留配置解析兼容，防止存量本机 `config/models.json` 写了 `models.sandbox` 拒启）；
- `src/tools/browser/tool.ts`（内部包单测入口）的 `createBrowserSandboxSink` 改传 `mainSandboxScopeOf(api.conversationId)`，`TOOL.md` 中 `sandbox_read`/`sandbox_grep` 更新为 `read`/`grep`。

- [ ] **Step 4: 运行工具面与浏览器测试确认通过**

Run: `node --test test/tools.test.ts test/static-tool-surface.test.ts test/sandbox-tool.test.ts test/browser-tool.test.ts test/browser-sandbox-sink.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add -A src/tools/ src/subagents/ src/fish/ src/app/boot.ts agents/ test/tools.test.ts test/static-tool-surface.test.ts test/sandbox-tool.test.ts test/browser-tool.test.ts test/subagent-sandbox.test.ts
git1 commit -m "refactor(tools): 裁撤独立沙盒子代理与 sandbox_* 工具包并统一主鱼五件套"
```

---

### Task 6: 同步主鱼 Prompt、审查/冒烟脚本、`AGENTS.md` 并通过全量门禁

**Depends on:** `Task 5`

**Files:**
- Modify: `prompt/scenes/group.md`
- Modify: `prompt/runtime.md`
- Modify: `prompt/README.md`
- Modify: `src/fish/prompt-inspect/inspect.ts`, `src/fish/prompt-inspect/types.ts`
- Modify: `scripts/prompts.ts`
- Modify: `scripts/real-model-smoke.ts`
- Modify: `AGENTS.md`
- Modify: `test/prompts.test.ts`, `test/prompt-inspect.test.ts`, `test/slang-lookup.test.ts`, `test/fixtures/model-input-templates.md`

**Interfaces:**
- Consumes: Tasks 1–5 完整落地后的 34 包工具面与 8 个 `agents/` 子目录（`browser`、`draw`、`eh`、`engage-planner`、`local-draw`、`meme-ingest`、`news`、`research`）
- Produces: `npm test`、`npm run typecheck`、`npm run prompts` 全绿闭环与最新 `AGENTS.md` 维护契约。

- [ ] **Step 1: 更新 `test/prompts.test.ts`、`test/prompt-inspect.test.ts` 与 `test/slang-lookup.test.ts` 守卫预期**

关键更新点：
1. `test/prompts.test.ts`：`AGENT_FILES` 移除 `"sandbox/system.md"` / `"sandbox/tools.json"`，`AGENT_DIRS` 移除 `"sandbox"`（9 → 8 个子目录），并断言任何 prompt 或 `agents/*/system.md` 中不再残留 `dispatch_sandbox` 或 `sandbox_read` / `sandbox_write` / `sandbox_exec` / `sandbox_import` / `sandbox_export` 旧工具名；
2. `test/prompt-inspect.test.ts`：私聊工具面数量从 `12` 更新为 `17`、群聊工具面从 `15`（或 `16`）更新为 `19`（或 `20`），断言群聊与私聊均包含 `read` / `write` / `edit` / `grep` / `bash` 且不含 `dispatch_sandbox`。

- [ ] **Step 2: 运行 Prompt 相关测试确认红灯失败**

Run: `node --test test/prompts.test.ts test/prompt-inspect.test.ts`
Expected: FAIL（`prompt/scenes/group.md` 仍引用 `dispatch_sandbox`、测试旧断言未对齐）

- [ ] **Step 3: 更新 `prompt/`、`scripts/`、`src/fish/prompt-inspect/` 与 `AGENTS.md`**

关键细节：
- `prompt/scenes/group.md:19` 删除「写代码、算数据、制图这类要跑沙盒的活派 `dispatch_sandbox`；」，保留 `dispatch_research` 与 `dispatch_meme_ingest` 分工；
- `prompt/runtime.md` 在工具与处理段简明补充一句：需要精确计算、处理数据、画统计图表、裁切处理图片或记临时草稿时，直接在当前会话自带的隔离工作区里用 `read` / `write` / `edit` / `grep` / `bash` 完成（生成的图片直接传给 `say_media` 发送；同一报错最多改两次，修不好如实说明，不要死磕）；
- `prompt/README.md`、`src/fish/prompt-inspect/{inspect,types}.ts`、`scripts/prompts.ts` 同步更新群聊专属工具说明（4 个）与工具包计数注释；
- `scripts/real-model-smoke.ts`：移除 `resolveReadable` / `SAND_ROOT` / `onSandboxJobSettled` / `dispatch_sandbox` 依赖，将 `s5` 阶段更新为主鱼在自身沙盒内直接调用 `write` 写 `notes.txt` + `read` 读回核对并通过 `say_words` 回复；
- `AGENTS.md` 同步更新 §2 工具包总账（34 包 = 主鱼 20 + 按需 1 + 子代理内部 13；群聊 19/20、私聊 17）、统一五件套沙盒基座架构（主鱼 `conv:<id>` + 5 个 Clean 子代理 `job:<agent>:<id>` + `POST /session/destroy` + 无感媒体桥接）及 `compose.yaml` `sandbox` 服务说明。

- [ ] **Step 4: 执行全仓三大门禁完整验收**

Run: `npm run prompts && npm run typecheck && npm test`
Expected:
- `npm run prompts` 退出码 0，34 个包（主鱼 eager 20 个），`inspectPromptMatrix` 所有路由 `P0 = 0`；
- `npm run typecheck` 退出码 0，零 TS 类型错误；
- `npm test` 全部测试文件 100% PASS，0 failed。

- [ ] **Step 5: Commit**

```bash
git1 add prompt/ src/fish/prompt-inspect/ scripts/ AGENTS.md test/
git1 commit -m "docs(prompts): 同步五件套沙盒基座提示词与架构契约"
```
