# 一会话一沙盒（Landlock 内核隔离）与浏览器截图入沙盒实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将除全局静态资产（`var/media/{memes,meme-inbox,personas}`）与宿主头像缓存（`var/avatars`）外的所有会话期临时静态数据与全部 Agent 沙盒工作区统一收敛至「一会话一持久沙盒树 `var/sandbox/<chatDir>/`」，以 Linux Landlock LSM 实现非特权内核级分群/私聊隔离、彻底删除跨容器二进制导入/导出/收获搬运层，并为 `browser` 子代理新增第 10 个动作 `screenshot` 直落当前会话沙盒。

**Architecture:** `fish` 与 `yugang-sandbox` 均以非特权 `user: "501:501"`（`cap_drop: [ALL]`，卸除全部 5 项 `SETUID/SETGID/CHOWN/FOWNER/DAC_OVERRIDE` 特权）共享绑定挂载 `./var/sandbox`（`fish` 内 `/data/sandbox`，`sandbox` 内 `/sandbox`）。按 `baseChatKey`（剥离 `#persona`，同群切人格共享同一会话媒体与工作区）确定性双射出 `<chatDir>`（QQ 纯数字 ID 为 `qq_group_<id>` / `qq_private_<id>`，其余平台如微信为 `<platform>_<kind>_h<sha256_32>` 防 APFS 大小写折叠与转义碰撞；无会话归属的定时新闻任务用 `_system_news_<sha256_16>`）。同会话内所有生产者与 Agent（入站 `inbound/`、生图 `gen/`、语音 `voice/`、消息截图与卡片 `screenshots/`、EH 画廊 `eh/`、浏览器抓包与新增截图 `browser/<runId>/step-NN.{txt,md,png}`、以及 `coding` / `research` / `eh` 五件套 `cwd`）共享同一根目录 `var/sandbox/<chatDir>/`，所有相对路径基准 100% 一致、零 HTTP 二进制搬运。跨会话隔离双保险：`fish` 侧工具与出口按 `conversationId → baseChatKey` 定死在 `chatSandboxRoot`（禁软链、`O_NOFOLLOW`）；`yugang-sandbox` 侧 `/fs/*` 按 `scopeDir` 围栏，`/exec`（`bash` 去 `--restricted` 以支持 `cd` 与重定向，保留只读白名单 `PATH=/run/sandbox/bin`）在 Linux 容器内强制经静态编译的 `/usr/local/bin/landlock-exec` 套 Landlock LSM 规则集——实测 OrbStack VirtioFS 忽略跨 UID `chown/chmod`，而 Landlock 在内核 VFS 层对 `/sandbox` 父目录及其它 `<otherChatDir>` 直接返回 `EACCES (errno 13)`。

**Tech Stack:** Node.js ≥22.13 (native TypeScript execution, `node:test`, `node:assert/strict`), Linux Landlock LSM (`landlock_create_ruleset` / `landlock_add_rule` / `landlock_restrict_self`, C multi-stage binary in `docker/Dockerfile.sandbox`), `agent-browser@0.45.1` (`screenshot` CLI), Docker Compose (`compose.yaml`, OrbStack VirtioFS).

**Spec:** 本会话与用户拍板定稿的统一架构规格（2026-12-22）：
1. 全局长期静态资产与敏感状态物理不挂进 `yugang-sandbox`：`var/media/{memes,meme-inbox,personas}`、`assets/draw-cards/`、`var/avatars/`、`var/fish.db`、`var/slang.db`、`var/chatlog*`、`var/usage/`、`var/planner-log/`、`var/browser-profiles/`、`var/cliproxyapi/`、`var/wechat/`、`.env`、`config/auth.json`；
2. 每个聊天会话（`baseChatKey`）分配独立持久沙盒根 `var/sandbox/<chatDir>/`：同会话所有临时静态数据与所有 Agent 共享此根、跨 Agent 零拷贝互读互写；不同群及群与私聊之间由 `fish` 路径围栏 + `yugang-sandbox` Landlock LSM 内核级硬隔离；
3. 删除跨容器二进制搬运层（`autoStageMediaForSandbox`、`exportSandboxFileToMedia`、`harvestSubagentSandboxArtifacts`、`SANDBOX_REF_PREFIX`、`/fs/read-binary`、`/fs/write-binary`、`/session/destroy`、64 槽动态 UID 池与 root 特权）；
4. `browser` 子代理新增第 10 个动作 `screenshot`（支持视口、`--full`、`@ref` / `selector`），`BrowserSandboxSink` 本地直写 `browser/<runId>/step-NN.png` 到当前会话沙盒，`say_media` / `look` / `coding` / `research` 放开读取与发送本会话 `browser/` 产物；
5. 统一 7 天 GC 清扫 `var/sandbox/*`（含回收空目录）、`var/avatars/` 与旧全局 `var/media/{inbound,gen,voice,browser,eh,screenshots,sandbox}`，对升级前近 7 天旧路径提供只读兜底（绝不回退旧 `var/media/browser/` 与 `meme-inbox/`）。

## Global Constraints

- 严禁修改 `src/index.ts`、`src/harness.ts`、`src/tools/draw/**`（纯生图内核已通过 `mediaRoot` 入参注入，仅在调用方传 `chatSandboxRoot`）。
- Git 优先 `git1`（不可用时回退 `git`），显式 `git add <files>`（严禁 `git add -A`），提交格式 `type(scope): 中文祈使句`（≤50 字、无结尾句号、严禁任何 `Co-Authored-By` 或 AI 署名）。
- 每完成一个 Task 必须保持 `npm run typecheck`（涉及工具/文案加跑 `npm run prompts && npm run prompt:inspect -- --matrix --all-personas`）与受影响单测 100% 全绿；不留中间态断链提交。
- `yugang-sandbox` 严禁挂载仓库根、`.env`、`./config`、`var/fish.db`、`var/media`、`var/browser-profiles`、`var/cliproxyapi`、`var/wechat`；Linux 容器环境下 Landlock 初始化或规则加载失败必须 fail-closed（退出码 126，绝不裸跑 `bash`）。
- 升级平滑过渡：`look`、`say_media`、`emit`、`planRoundImages`、`engagePolicy` 在本会话 `chatSandboxRoot` 未命中且路径首段属于非禁区历史临时目录（`inbound` / `gen` / `voice` / `screenshots` / `eh`）时，允许只读回退旧全局 `MEDIA_ROOT`（禁软链；绝不回退旧 `MEDIA_ROOT/browser/` 与 `meme-inbox/`）。

## Review Focus

1. **APFS 大小写不敏感与特殊字符 `chatKey` 碰撞 / 越界**：`wechat:private:Wx_A` vs `wechat:private:wx_a`、`a_b` vs `a-b`、含 `/` 或 `..` 或空/未知 `chatKey` 必须 fail-closed 不回退共享根 → Task 1 `test/chat-sandbox.test.ts`。
2. **OrbStack VirtioFS 跨会话 `python3` 越权读取与多内核 Landlock ABI（v1..v5+）兼容**：未按内核实际 ABI 版本动态掩码 `HANDLED_ACCESS_FS` 会在旧内核报 `EINVAL`，必须按查询到的 ABI 版本精确掩码并在 `Dockerfile.sandbox` 构建期探针与 `test/sandbox-runner.test.ts` 验证 → Task 1。
3. **`agent-browser screenshot` 参数注入与非公网/围栏域名像素泄露**：`selector` 以 `-` 开头注入 CLI flag、`full: true` 与 `ref`/`selector` 混传不得重置 `sessionAlive` 冲掉登录态、跳转至 `file:`/`chrome:`/`127.0.0.1` 或命中 `blockedUrl`（如 EH 域名）时绝不落盘截图 → Task 2 `test/browser-agent-runner.test.ts` & `test/browser-agent.test.ts`。
4. **删除 `harvestSubagentSandboxArtifacts` 后 `research` / `eh` 产图与 `browser` 截图回注主鱼的可见性与伪造路径防护**：总结里提到的本会话真实存在且过魔数/后缀核验的沙盒相对路径自动收入 `outcome.mediaPaths`/`filePaths` 触发 `subagent_result_files_hint`，不存在或越界的词条不误标、不泄露他群文件 → Task 3 `test/subagent-runner.test.ts` & `test/subagent-research.test.ts`。
5. **放开本会话 `browser/<runId>/step-NN.png` 后对 `meme-inbox/`、旧全局 `var/media/browser/` 及跨群沙盒文件的隔离**：本会话 `browser/<runId>/step-01.png` 可看可发，但 `meme-inbox/` 仍禁 `say_media` 直发且 `look` 仍限主人导入轮，旧 `var/media/browser/` 绝不被兼容回退读取，A 群 `look`/`say_media` 绝不可读 B 群或主人私聊 `inbound/` → Task 4 `test/say-media-sandbox.test.ts`、`test/browser-screenshot-send.test.ts`、`test/look-base64.test.ts`。

---

## File Structure

- **会话沙盒路径与 Landlock 内核隔离（Task 1）**：`src/paths.ts`、`src/channel/chat-sandbox.ts`（新建）、`docker/landlock-exec.c`（新建）、`docker/Dockerfile.sandbox`、`compose.yaml`、`config/sandbox/config.example.json`、`src/sandbox/{types,policy,workspace,fs-ops,runner,server,client}.ts`。
- **浏览器 `screenshot` 与本地直写沙盒（Task 2）**：`browser-server/agent-browser-runner.mjs`、`src/browser/{client,sandbox-sink,agent}.ts`、`agents/browser/{tools.json,system.md}`、`src/tools/browser/{TOOL.md,tool.ts}`。
- **拆除跨容器搬运与打通子代理零拷贝（Task 3）**：`src/tools/sandbox-shared.ts`、`src/tools/{read,write,edit,grep,bash}/tool.ts`、`src/subagents/{types,sandbox-base,runner}.ts`、`src/subagents/{research,eh}/{index,tools,dispatch-tool}.ts`、`src/commands/eh.ts`、`src/coding/{host,runner,tools,session-store}.ts`、`src/subagents/coding/dispatch-tool.ts`、`src/external/{news-agent,news-sandbox}.ts`、`agents/{research,coding}/system.md`。
- **全链路媒体切入按会话沙盒根 + 统一 7 天 GC（Task 4）**：`src/qq/{onebot,round-images}.ts`、`src/adapters/wechat/ilink-transport.ts`、`src/engage-policy/{index,planner-agent}.ts`、`src/screenshot/{index,client,markdown-client}.ts`、`src/app/{screenshot-wiring,emit,async-jobs,state,boot,runtime,runtime-helpers}.ts`、`src/commands/{index,draw,screenshot,eh,avscan,meta,admin}.ts`、`src/subagents/{draw,meme-ingest}/{index,tools,dispatch-tool}.ts`、`src/tools/{say_media,look,say_voice,draw,qwen_draw,wan_gif,draw_remote,eh_browse,meme_add}/tool.ts`、`src/tools/{say_media,look}/TOOL.md`、`src/tools/say-shared.ts`、`src/egress/policy.ts`、`src/records/weekly.ts`、`AGENTS.md`、`README.md`。

---

### Task 1: 会话沙盒路径双射映射、`yugang-sandbox` 去特权改造与 Landlock 内核隔离

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts`
- Create: `src/channel/chat-sandbox.ts`
- Create: `docker/landlock-exec.c`
- Modify: `docker/Dockerfile.sandbox`
- Modify: `compose.yaml`
- Modify: `config/sandbox/config.example.json`
- Modify: `src/sandbox/types.ts`, `src/sandbox/policy.ts`, `src/sandbox/workspace.ts`, `src/sandbox/fs-ops.ts`, `src/sandbox/runner.ts`, `src/sandbox/server.ts`, `src/sandbox/client.ts`
- Test: `test/chat-sandbox.test.ts` (Create), `test/sandbox-policy.test.ts`, `test/sandbox-workspace.test.ts`, `test/sandbox-runner.test.ts`, `test/sandbox-server.test.ts`

**Interfaces:**
- Produces in `src/paths.ts`:
  - `export const SANDBOX_ROOT = resolve(process.env.SANDBOX_ROOT ?? join(DATA_HOME, "sandbox"))`
  - `export const AVATARS_MEDIA_ROOT = resolve(process.env.AVATARS_MEDIA_ROOT ?? join(DATA_HOME, "avatars"))`
- Produces in `src/channel/chat-sandbox.ts`:
  - `export const SCOPE_DIR_PATTERN = /^(?:(?:qq|wechat)_(?:group|private)_[a-z0-9]{1,48}|_system_[a-z0-9_-]{1,48})$/`
  - `export const LEGACY_FALLBACK_MEDIA_DIRS: ReadonlySet<string> = new Set(["inbound", "gen", "voice", "screenshots", "eh"])`
  - `export function chatSandboxDirOf(chatKey: string | undefined): string | undefined`（先经 `parseChatAddress` 剥 `#persona`；QQ 纯数字 `^[1-9][0-9]{0,23}$` → `${platform}_${kind}_${id}`；其余合法 ID → `${platform}_${kind}_h${sha256(id).slice(0, 32)}`；非法/空返回 `undefined`）
  - `export function systemSandboxDirOf(kind: string, runId: string): string`（`_system_${safeKind}_${sha256(runId).slice(0, 16)}`）
  - `export function chatSandboxRoot(sandboxRoot: string, chatKey: string | undefined): string | undefined`
  - `export function resolveChatOrLegacyReadable(opts: { chatRoot: string; legacyMediaRoot?: string; relPath: string }): { ok: true; root: string; full: string; real: string; fromLegacy: boolean } | { ok: false; reason: "missing" | "link" | "outside" }`（优先 `fenceReadablePath(chatRoot, join(chatRoot, relPath))`；仅当 `missing` 且 `legacyMediaRoot` 存在且首段小写属于 `LEGACY_FALLBACK_MEDIA_DIRS` 时只读回退 `fenceReadablePath(legacyMediaRoot, join(legacyMediaRoot, relPath))`，绝不回退 `browser/` / `meme-inbox/` / `memes/` / `personas/`）
- Produces in `src/sandbox/policy.ts` & `src/sandbox/server.ts`:
  - `export function validateScopeDir(raw: unknown): string`（校验 `SCOPE_DIR_PATTERN`；Task 1–2 过渡期兼容接受旧 `[a-z0-9]{16,64}` 并在 Task 3 移除）
  - `docker/landlock-exec.c`: `/usr/local/bin/landlock-exec <chatDir> <execTmpDir> -- <cmd> [args...]`

- [ ] **Step 1: Write the failing tests**
  - Create `test/chat-sandbox.test.ts` covering:
    1. `chatSandboxDirOf("qq:group:659976571") === "qq_group_659976571"`，`chatSandboxDirOf("qq:group:659976571#鲸鱼娘") === "qq_group_659976571"`，`chatSandboxDirOf("qq:private:2928390812") === "qq_private_2928390812"`；
    2. APFS 大小写折叠防碰撞：`chatSandboxDirOf("wechat:private:Wx_A") !== chatSandboxDirOf("wechat:private:wx_a")` 且二者均全小写命中 `SCOPE_DIR_PATTERN`；非法键（`""`、`"bad"`、`"qq:group:../x"`、`"qq:group:0"`）返回 `undefined`；
    3. `resolveChatOrLegacyReadable`：本会话命中不触碰 legacy；本会话缺席且首段为 `inbound` / `gen` 时只读回退 legacy；首段为 `browser` / `meme-inbox` / `memes` / `personas` 绝不回退 legacy；符号链接一律 `reason: "link"`。
  - Update `test/sandbox-workspace.test.ts`, `test/sandbox-runner.test.ts`, `test/sandbox-server.test.ts` to assert:
    - `WorkspaceManager` 不再分配 UID / `chown`，支持 `scopeDir`；
    - `execInSandbox` 不传 `--restricted`（允许 `cd` 与 `>` 重定向），每次 exec 创建并清理独立 `/tmp` `TMPDIR`；注入 `landlockBin` 时命令行前缀为 `[landlockBin, ws.dir, execTmpDir, "--", bashPath, "--noprofile", "--norc", "-c", command]`；
    - `compose.yaml` 的 `sandbox` 服务为 `user: "501:501"`、`cap_drop: [ALL]`、零 `cap_add`、挂载 `./var/sandbox:/sandbox`、`SANDBOX_WORK_ROOT: /sandbox`。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/chat-sandbox.test.ts test/sandbox-runner.test.ts test/sandbox-workspace.test.ts`
  - Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `chat-sandbox.ts`, assertions fail on `--restricted` / `scopeDir`).

- [ ] **Step 3: Implement `chat-sandbox.ts`, `landlock-exec.c`, Docker/Compose & `src/sandbox/*` cleanup**
  - 实现 `src/paths.ts` 与 `src/channel/chat-sandbox.ts`。
  - 实现 `docker/landlock-exec.c`：使用 Linux 通用 syscall 号 `444` (`landlock_create_ruleset`)、`445` (`landlock_add_rule`)、`446` (`landlock_restrict_self`)，启动先查内核 ABI 版本（`flags = 1`），按 ABI 版本表（v1 `0x1fff`、v2 `+0x2000`、v3 `+0x4000`）动态掩码 `handled_access_fs`；`RO_DIR` 放行 `/usr`、`/lib`、`/lib64`、`/bin`、`/sbin`、`/etc`、`/opt`、`/run/sandbox/bin`（存在才加），`RW_FILE` 放行 `/dev/null`、`/dev/zero`、`/dev/urandom`，完整 `ALL_FS` 仅放行 `argv[1]`（`<chatDir>`）与 `argv[2]`（`<execTmpDir>`）；调 `prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)` + `landlock_restrict_self`，任何一步失败立即 `exit(126)`。
  - 更新 `docker/Dockerfile.sandbox`（多阶段 `gcc -O2 -Wall -Werror` 编译并只拷贝 `/usr/local/bin/landlock-exec` 到最终镜像，以 `USER 501:501` 跑构建期 Landlock smoke check）与 `compose.yaml`、`config/sandbox/config.example.json`（`maxWorkspaceBytes: 268435456`、`maxWorkspaceFiles: 2048`）。
  - 精简 `src/sandbox/{policy,workspace,runner,server,client}.ts`：移除 UID 池、`chownSync`、`killProcessesByUid`、`rbash` `--restricted`；支持 `scopeDir`（过渡期兼容旧 `sessionId` 字段以免 Task 1–2 中间态断链，Task 3 彻底移除旧二进制/销毁路由与 `sessionId` 别名）；Linux 下存在 `/usr/local/bin/landlock-exec` 时自动启用（`YUGANG_CONTAINER === "1"` 时缺失直接 fail-closed 拒启）。

- [ ] **Step 4: Run tests & typecheck to verify they pass**
  - Run: `set -euo pipefail && node --test test/chat-sandbox.test.ts test/sandbox-policy.test.ts test/sandbox-workspace.test.ts test/sandbox-runner.test.ts test/sandbox-server.test.ts && npm run typecheck`
  - Expected: PASS, `tsc --noEmit` exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/paths.ts src/channel/chat-sandbox.ts docker/landlock-exec.c docker/Dockerfile.sandbox compose.yaml config/sandbox/config.example.json src/sandbox/types.ts src/sandbox/policy.ts src/sandbox/workspace.ts src/sandbox/fs-ops.ts src/sandbox/runner.ts src/sandbox/server.ts src/sandbox/client.ts test/chat-sandbox.test.ts test/sandbox-policy.test.ts test/sandbox-workspace.test.ts test/sandbox-runner.test.ts test/sandbox-server.test.ts
  git1 commit -m "feat(sandbox): 重构一会话一沙盒与 Landlock 内核隔离"
  ```

---

### Task 2: `browser` 子代理新增 `screenshot` 动作并改 `BrowserSandboxSink` 本地直写会话沙盒

**Depends on:** `Task 1`

**Files:**
- Modify: `browser-server/agent-browser-runner.mjs`
- Modify: `src/browser/client.ts`
- Modify: `src/browser/sandbox-sink.ts`
- Modify: `src/browser/agent.ts`
- Modify: `agents/browser/tools.json`, `agents/browser/system.md`
- Modify: `src/tools/browser/TOOL.md`, `src/tools/browser/tool.ts`
- Test: `test/browser-agent-runner.test.ts`, `test/browser-sandbox-sink.test.ts`, `test/browser-agent.test.ts`, `test/browser-tool.test.ts`

**Interfaces:**
- Produces in `browser-server/agent-browser-runner.mjs`:
  - `ALLOWED_ACTIONS` 扩展为 10 个动作（新增 `"screenshot"`）；
  - `screenshot` 入参 `{ ref?: string, selector?: string, full?: boolean }`：pre-CLI 校验（`full === true` 与 `ref`/`selector` 互斥、`selector` 走 `assertSafePositional` 禁前导 `-`、失败绝不置 `sessionAlive = false`）；执行前与执行后均 `cli(["get", "url"])` + `assertPublicHttpUrl`；`mkdtempSync` 落 `/tmp/ab-shot-*` 并 `finally rmSync`；`MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024` + PNG 魔数 `\x89PNG\r\n\x1a\n` 校验；返回 `{ ok: true, action: "screenshot", step, finalUrl, title, contentKind: "screenshot", imageBase64, imageBytes, mimeType: "image/png" }`。
- Produces in `src/browser/client.ts`:
  - `MAX_RESPONSE_TEXT_BYTES = 16 * 1024 * 1024`
  - `export type BrowserContentKind = "snapshot" | "markdown" | "screenshot"`
  - `BrowserActionResult` 成功分支增加 `readonly imageBase64?: string; readonly imageBytes?: number; readonly mimeType?: "image/png"`。
- Produces in `src/browser/sandbox-sink.ts`:
  - `CreateBrowserSandboxSinkOptions` 改为直接接收本地会话沙盒根 `sandboxDir?: string`（过渡期兼容旧 `sandboxClient` 可选入参，Task 3 全部切为 `sandboxDir`）；
  - `BrowserSandboxSink` 新增 `saveScreenshot(step: number, meta: BrowserStepCaptureMeta, pngBytes: Buffer): Promise<{ files: string[]; warning?: string }>`：以无软链逐级建目录 + 原子写直落 `<sandboxDir>/browser/<safeRunId>/step-NN.png`，校验 PNG 魔数与 ≤ 8 MiB，记录进 `stepChunks` / `index.json`。

- [ ] **Step 1: Write the failing tests**
  - Update `test/browser-agent-runner.test.ts`：覆盖 `screenshot` 视口、`--full`、`@ref` / `selector` 三种 CLI 组装；前导 `-` `selector` 与 `full + ref` 混传在 pre-CLI 被拒且不重置 `sessionAlive`；非公网 `finalUrl` 被拦截不回传字节；超 8 MiB 或非 PNG 魔数被拒且临时目录被清理。
  - Update `test/browser-sandbox-sink.test.ts`：覆盖本地直写 `browser/<runId>/step-NN.txt/.md/.png` 与 `index.json`、符号链接父目录被拒、超限/假 PNG 被拒。
  - Update `test/browser-agent.test.ts`：覆盖 `screenshot` 成功落盘并在 `llmObs` 回显 `browser/<runId>/step-NN.png`；命中 `blockedUrl`（如 EH 域名）时不落盘截图直接阻断；多模态 `models.browser` 收到压缩 `ImageContent` 自检块、纯文本模型仅收文本。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts`
  - Expected: FAIL (`不支持的浏览器动作：screenshot` / `saveScreenshot` undefined).

- [ ] **Step 3: Implement `screenshot` action, direct-disk `BrowserSandboxSink`, agent self-check & prompts**
  - 按 Interfaces 实现 `browser-server/agent-browser-runner.mjs`、`src/browser/client.ts`、`src/browser/sandbox-sink.ts`、`src/browser/agent.ts`。
  - 更新 `agents/browser/tools.json`（新增 `screenshot` Schema）、`agents/browser/system.md`（说明何时用 `screenshot` 及输出路径 `browser/<runId>/step-NN.png`，移除「本工具不截图」）、`src/tools/browser/TOOL.md` 与 `src/tools/browser/tool.ts`。

- [ ] **Step 4: Run tests, prompts & typecheck to verify they pass**
  - Run: `set -euo pipefail && npm run prompts && node --test test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts test/browser-config.test.ts && npm run typecheck`
  - Expected: PASS, exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add browser-server/agent-browser-runner.mjs src/browser/client.ts src/browser/sandbox-sink.ts src/browser/agent.ts agents/browser/tools.json agents/browser/system.md src/tools/browser/TOOL.md src/tools/browser/tool.ts test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts
  git1 commit -m "feat(browser): 新增网页截图动作并直写当前会话沙盒"
  ```

---

### Task 3: 拆除跨容器二进制搬运与 `harvestArtifacts`，打通 `coding` / `research` / `eh` / `news` 同会话零拷贝共享

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/sandbox/policy.ts`, `src/sandbox/server.ts`, `src/sandbox/client.ts`, `src/sandbox/fs-ops.ts`, `src/sandbox/types.ts`（彻底删除 `/fs/write-binary`、`/fs/read-binary`、`/session/destroy` 与过渡期 `sessionId` 别名）
- Modify: `src/tools/sandbox-shared.ts`, `src/tools/{read,write,edit,grep,bash}/tool.ts`
- Modify: `src/subagents/{types,sandbox-base,runner}.ts`
- Modify: `src/subagents/research/{index,tools,dispatch-tool}.ts`, `src/subagents/eh/{index,tools}.ts`, `src/commands/eh.ts`
- Modify: `src/coding/{host,runner,tools,session-store}.ts`, `src/subagents/coding/dispatch-tool.ts`
- Modify: `src/external/{news-agent,news-sandbox}.ts`
- Modify: `agents/research/system.md`, `agents/coding/system.md`
- Test: `test/sandbox-tool.test.ts`, `test/subagent-runner.test.ts`, `test/subagent-research.test.ts`, `test/coding-runner.test.ts`

**Interfaces:**
- Produces in `src/tools/sandbox-shared.ts`:
  - 删除 `autoStageMediaForSandbox`、`exportSandboxFileToMedia`、`destroySandboxScope`、`isBlockedImportPath*`、`resolveImportSource`、`SANDBOX_REF_PREFIX`、`splitSandboxRef`、`mainSandboxScopeOf`、`subagentSandboxScopeOf`、`sandboxSessionIdOf`；
  - 仅保留 `BASE_SANDBOX_TOOL_NAMES`、`resolveSandboxClient(deps)`、`execSandboxOpKernel(op, input)`（入参 `scopeDir: string`，由调用方经 `chatSandboxDirOf(chatKey)` 或 `systemSandboxDirOf` 提供）。
- Produces in `src/subagents/sandbox-base.ts`:
  - 删除 `harvestSubagentSandboxArtifacts`、`HARVEST_EXCLUDED_PREFIXES`、`UNAVAILABLE_ARTIFACT_MARK`、`BaseSandboxTracker.mutated`；
  - 新增只读 `export function collectReferencedSandboxArtifacts(chatSandboxRoot: string, summary: string): { mediaPaths: string[]; filePaths: string[] }`：扫描 `summary` 中提到的相对路径，对本会话 `chatSandboxRoot` 内真实存在（`fenceReadablePath` 拒软链/越界）且图片过 `sniffImageMagic`、非图在 `FILE_EXT` 的文件收入 `mediaPaths` / `filePaths`（不拷贝、不改写 `summary`、不误标不存在词条）。
- Produces in `src/coding/runner.ts`:
  - `export function extractInlineSandboxImages(markdown: string, chatSandboxRoot: string | undefined): Record<string, string>`：直接从本地 `chatSandboxRoot` 经 `fenceReadablePath` + `sniffImageMagic` 转 data URL（放开 `browser/<runId>/step-NN.png`，不再经 HTTP `readBinary`）。

- [ ] **Step 1: Write the failing tests**
  - Update `test/sandbox-tool.test.ts`：验证五件套工具按 `chatKeyOf → chatSandboxDirOf` 解析 `scopeDir`，未知 `chatKey` fail-closed；验证已无 `exportSandboxFileToMedia` / `autoStageMediaForSandbox` 依赖。
  - Update `test/subagent-runner.test.ts` & `test/subagent-research.test.ts`：验证 `research` 调 `browser` 截得 `browser/<runId>/step-02.png` 并在总结里点名后，`collectReferencedSandboxArtifacts` 将其收入 `outcome.mediaPaths`（不拷贝不改路径），不存在的文件名或 `../other` 越界路径被静默忽略；`research` 结束后不再销毁会话沙盒。
  - Update `test/coding-runner.test.ts`：验证 `extractInlineSandboxImages` 与纯文本 `look` 直接从本地 `chatSandboxRoot` 读取 `plot.png` 与 `browser/<runId>/step-02.png`，拒绝 `../other` 与软链；`dispatch_coding` `refs` 接受本会话 `chatSandboxRoot` 内任意合法图片。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/coding-runner.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Remove cross-container binary glue & wire `coding`/`research`/`eh`/`news` to per-chat sandbox**
  - 清理 `src/sandbox/*`（删除 `/fs/write-binary`、`/fs/read-binary`、`/session/destroy` 与 `sessionId` 过渡别名）与 `src/tools/sandbox-shared.ts`。
  - 改造 `src/subagents/{sandbox-base,runner,research/*,eh/*}`、`src/commands/eh.ts`、`src/coding/*`、`src/subagents/coding/dispatch-tool.ts`、`src/external/{news-agent,news-sandbox}.ts`（`news` 结束时 `rmSync` 自己的 `_system_news_*` 目录）。
  - 更新 `agents/research/system.md`（说明 `browser` 截图与沙盒产图均可直接把相对路径写进结论交回主鱼）与 `agents/coding/system.md`。

- [ ] **Step 4: Run tests, prompts & typecheck to verify they pass**
  - Run: `set -euo pipefail && npm run prompts && node --test test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/coding-runner.test.ts test/sandbox-server.test.ts && npm run typecheck`
  - Expected: PASS, exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/sandbox/ src/tools/sandbox-shared.ts src/tools/read/tool.ts src/tools/write/tool.ts src/tools/edit/tool.ts src/tools/grep/tool.ts src/tools/bash/tool.ts src/subagents/ src/commands/eh.ts src/coding/ src/external/news-agent.ts src/external/news-sandbox.ts agents/research/system.md agents/coding/system.md test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/coding-runner.test.ts
  git1 commit -m "refactor(sandbox): 拆除跨容器搬运层并打通同会话子代理零拷贝共享"
  ```

---

### Task 4: 全链路媒体切入按会话沙盒根 + 统一 7 天 GC 与文档契约同步

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/qq/onebot.ts`, `src/qq/round-images.ts`, `src/adapters/wechat/ilink-transport.ts`, `src/engage-policy/index.ts`, `src/engage-policy/planner-agent.ts`
- Modify: `src/screenshot/index.ts`, `src/screenshot/client.ts`, `src/screenshot/markdown-client.ts`, `src/app/screenshot-wiring.ts`
- Modify: `src/commands/{index,draw,screenshot,eh,avscan,meta,admin}.ts`
- Modify: `src/subagents/draw/{index,tools,dispatch-tool}.ts`, `src/subagents/meme-ingest/{index,tools,dispatch-tool}.ts`
- Modify: `src/tools/{say_media,look,say_voice,qwen_draw,wan_gif,draw_remote,eh_browse,meme_add}/tool.ts`, `src/tools/{say_media,look}/TOOL.md`, `src/tools/say-shared.ts`
- Modify: `src/egress/policy.ts`, `src/app/{emit,async-jobs,state,boot,runtime,runtime-helpers}.ts`, `src/records/weekly.ts`, `src/fish/{base,types,extensions,tool-surface}.ts`
- Modify: `AGENTS.md`, `README.md`
- Test: `test/say-media-sandbox.test.ts`, `test/browser-screenshot-send.test.ts`, `test/look-base64.test.ts`, `test/screenshot-tool.test.ts`, `test/chatlog-v2.test.ts`

**Interfaces:**
- `FishOptions` / `ToolPackageDeps` / `EmitDeps` 新增 `sandboxRoot: string`（默认 `SANDBOX_ROOT`），保留 `mediaRoot: string`（全局资产根 `MEDIA_ROOT`，供 `memes/`、`meme-inbox/`、`personas/` 与 7 天只读 legacy 兜底）。
- `cleanupExpiredMedia(opts: { sandboxRoot: string; avatarsRoot: string; legacyMediaRoot?: string; ttlMs: number; now?: number }): Promise<number>`（保留旧双参数重载兼容既有单测）：清扫 `sandboxRoot` 下所有 `<chatDir>` 过期普通文件并回收空目录、清扫 `avatarsRoot` 过期头像、清扫 `legacyMediaRoot` 下 `["inbound","gen","voice","browser","eh","screenshots","sandbox"]` 过期文件（绝不触碰 `memes/`、`meme-inbox/`、`personas/`）。
- `say_media` / `look` / `emit`：
  - `memes/` 与 `personas/` 走全局 `mediaRoot`；`meme-inbox/` 仅限主人导入轮 `look` 与 `meme_add`，`say_media` 恒回 `say_media_inbox`；
  - 其余路径（含本会话 `browser/<runId>/step-NN.png`）走 `resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot, relPath })`——彻底隔离跨群与群/私聊，并放开本会话 `browser/` 截图看图与发送，绝不回退旧全局 `var/media/browser/`。

- [ ] **Step 1: Write the failing tests**
  - Update `test/say-media-sandbox.test.ts`、`test/browser-screenshot-send.test.ts`、`test/look-base64.test.ts`：
    1. 本会话 `browser/<runId>/step-01.png` 经 `look` 与 `say_media` 正常放行；
    2. 群 A 的 `look` / `say_media` 无法读取群 B 或主人私聊沙盒中的 `inbound/secret.png`；
    3. `meme-inbox/` 仍被 `say_media` 拒绝（`say_media_inbox`），旧全局 `var/media/browser/` 绝不被兼容回退读取，`browserScreenshotSend` 退役配置告警测试继续通过；
    4. `cleanupExpiredMedia` 清扫多个 `<chatDir>` 与 `avatars/` 下 >7 天文件并删空目录，不碰 `memes/` / `meme-inbox/` / `personas/`。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/say-media-sandbox.test.ts test/browser-screenshot-send.test.ts test/look-base64.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Wire all producers, egress, look, meme-ingest, GC & update `AGENTS.md` / `README.md`**
  - 入站 `onebot.ts`（L669、L721 传 `chatSandboxRoot(sandboxRoot, parsed.chatKey)`）与 `ilink-transport.ts` 写入 `<chatRoot>/inbound/`；`round-images.ts` 与 `engage-policy` 读取本会话 `chatRoot`（带 7 天 legacy 只读兜底）。
  - 生图调用方（`commands/draw.ts`、`subagents/draw`、`qwen_draw`、`wan_gif`、`draw_remote`，不碰 `src/tools/draw/**`）、`say_voice`、`screenshot`（移除 200 张上限）、`coding/host.ts` Markdown 卡片、`eh_browse` / `commands/eh.ts`、`avscan` / `meta` 全部传入 `chatSandboxRoot`。
  - `meme_add` / `meme-ingest` 从本会话 `chatRoot` 读群图或从全局 `mediaRoot` 读 `meme-inbox/`，写入全局 `mediaRoot/memes/`；`admin.ts` 保留全局 `mediaRoot/personas/`。
  - `emit.ts`、`say_media`、`look` 切换按会话 `chatRoot` 解析（放开本会话 `browser/`，移除 `onConversationReset` 沙盒销毁）；更新 `runtime-helpers.ts`、`weekly.ts`、`AGENTS.md`、`README.md`。

- [ ] **Step 4: Run full gate verification**
  - Run:
    ```bash
    set -euo pipefail
    npm run prompts
    npm run prompt:inspect -- --matrix --all-personas > /dev/null
    npm run typecheck
    npm test
    ```
  - Expected: `prompts` / `prompt:inspect` / `typecheck` exit 0；全仓 `npm test` 除基线预存的 `src/tools/draw/**` 隔离区 3 条像素表断言外 0 失败。

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/ agents/ AGENTS.md README.md test/
  git1 commit -m "feat(sandbox): 全链路媒体切入按会话沙盒根并统一过期清理"
  ```
