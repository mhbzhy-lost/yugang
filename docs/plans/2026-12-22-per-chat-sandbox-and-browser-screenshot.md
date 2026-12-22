# 一会话一沙盒（Landlock 内核隔离）与浏览器截图入沙盒实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将除全局静态资产（`var/media/{memes,meme-inbox,personas}`）、宿主头像缓存（`var/avatars`）与入站视频元数据（`var/inbound-video`）外的所有会话期临时静态数据与全部 Agent 沙盒工作区统一收敛至「一会话一持久沙盒树 `var/sandbox/<chatDir>/`」，以 Linux Landlock LSM（含 ABI v6 信号/抽象套接字作用域隔离）实现非特权内核级分群/私聊隔离、彻底删除跨容器二进制导入/导出/收获搬运层，并为 `browser` 子代理新增第 10 个动作 `screenshot` 直落当前会话沙盒。

**Architecture:** `fish` 与 `yugang-sandbox` 均以非特权 `user: "501:501"`（`cap_drop: [ALL]`，卸除全部 5 项 `SETUID/SETGID/CHOWN/FOWNER/DAC_OVERRIDE` 特权）共享绑定挂载 `./var/sandbox`（`fish` 内 `/data/sandbox`，`sandbox` 内 `/sandbox`）。按 `baseChatKey`（剥离 `#persona`，同群切人格共享同一会话媒体与工作区）确定性双射出 `<chatDir>`（QQ 纯数字 ID 为 `qq_group_<id>` / `qq_private_<id>`，其余平台如微信为 `<platform>_<kind>_h<sha256_32>` 防 APFS 大小写折叠与转义碰撞；无会话归属的定时新闻任务用 `_system_news_<sha256_16>`）。同会话内所有生产者与 Agent（入站 `inbound/`、生图 `gen/`、语音 `voice/`、消息截图与卡片 `screenshots/`、EH 画廊 `eh/`、浏览器抓包与新增截图 `browser/<runId>/step-NN.{txt,md,png}`、以及 `coding` / `research` / `eh` 五件套 `cwd`）共享同一根目录 `var/sandbox/<chatDir>/`，所有相对路径基准 100% 一致、零 HTTP 二进制搬运。跨会话隔离双保险：`fish` 侧工具与出口按 `conversationId → baseChatKey` 定死在 `chatSandboxRoot`（禁软链、`O_NOFOLLOW`）；`yugang-sandbox` 侧 `/fs/*` 按 `scopeDir` 围栏，`/exec`（`bash` 去 `--restricted` 以支持 `cd` 与重定向，保留只读白名单 `PATH=/run/sandbox/bin`）在 Linux 容器内强制经静态编译的 `/usr/local/bin/landlock-exec` 套 Landlock LSM 规则集——实测 OrbStack VirtioFS 忽略跨 UID `chown/chmod`，而 Landlock（实测 ABI v10）在内核 VFS 层对 `/sandbox` 父目录及其它 `<otherChatDir>` 直接返回 `EACCES (errno 13)`，并通过 ABI v6 `LANDLOCK_SCOPE_SIGNAL | LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET` 阻断同 UID 跨会话 `kill(-1)` 信号攻击。

**Tech Stack:** Node.js ≥22.13 (native TypeScript execution, `node:test`, `node:assert/strict`), Linux Landlock LSM (`landlock_create_ruleset` / `landlock_add_rule` / `landlock_restrict_self`, static C binary in `docker/Dockerfile.sandbox`), `agent-browser@0.45.1` (`screenshot` CLI), Docker Compose (`compose.yaml`, OrbStack VirtioFS).

**Spec:** 本会话与用户拍板定稿的统一架构规格（2026-12-22）：
1. 全局长期静态资产与敏感状态物理不挂进 `yugang-sandbox`：`var/media/{memes,meme-inbox,personas}`、`assets/draw-cards/`、`var/avatars/`、`var/inbound-video/`、`var/fish.db`、`var/slang.db`、`var/chatlog*`、`var/usage/`、`var/planner-log/`、`var/browser-profiles/`、`var/cliproxyapi/`、`var/wechat/`、`.env`、`config/auth.json`；
2. 每个聊天会话（`baseChatKey`）分配独立持久沙盒根 `var/sandbox/<chatDir>/`：同会话所有临时静态数据与所有 Agent 共享此根、跨 Agent 零拷贝互读互写；不同群及群与私聊之间由 `fish` 路径围栏 + `yugang-sandbox` Landlock LSM 内核级硬隔离；
3. 删除跨容器二进制搬运层（`autoStageMediaForSandbox`、`exportSandboxFileToMedia`、`harvestSubagentSandboxArtifacts`、`SANDBOX_REF_PREFIX`、`/fs/read-binary`、`/fs/write-binary`、`/session/destroy`、64 槽动态 UID 池与 root 特权）；
4. `browser` 子代理新增第 10 个动作 `screenshot`（支持视口、`--full`、`@ref` / `selector`），`BrowserSandboxSink` 本地直写 `browser/<runId>/step-NN.png` 到当前会话沙盒，`say_media` / `look` / `coding` / `research` 放开读取与发送本会话 `browser/` 产物；
5. 统一 7 天 GC 清扫 `var/sandbox/*`（含回收空目录）、`var/avatars/`、`var/inbound-video/`（>24h JSON）与旧全局 `var/media/{inbound,gen,voice,browser,eh,screenshots,sandbox}`，对升级前近 7 天旧路径提供只读兜底（绝不回退旧 `var/media/browser/` 与 `meme-inbox/`）。

## Stage ① Plan Review Record

- **Reviewer:** `swarm carbon` (`plan-reviewer-w3` / `gemini-4-carbon-high`, board `#10`, read-only)
- **Outcome:** 5 Critical (`C1`–`C5`), 5 Important (`I6`–`I10`), 3 Suggestion (`S11`–`S13`) — **all 13 findings absorbed inline below; 0 unresolved**.

## Global Constraints

- 严禁修改 `src/index.ts`、`src/harness.ts`、`src/tools/draw/**`（纯生图内核已通过 `mediaRoot` 入参注入，仅在调用方如 `commands/draw.ts` / `subagents/draw` 传 `chatSandboxRoot`）。
- `src/sandbox/` 服务端模块保持零第三方依赖、零跨目录 import（`test/sandbox-compose.test.ts:66` 守卫）。
- Git 优先 `git1`（不可用时回退 `git`），显式 `git add <files>`（严禁 `git add -A`），提交格式 `type(scope): 中文祈使句`（≤50 字、无结尾句号、严禁任何 `Co-Authored-By` 或 AI 署名）。
- 每完成一个 Task 必须保持 `npm run typecheck`（涉及工具/文案加跑 `npm run prompts && npm run prompt:inspect -- --matrix --all-personas`）与受影响单测 100% 全绿；不留中间态断链提交。
- `yugang-sandbox` 严禁挂载仓库根、`.env`、`./config`、`var/fish.db`、`var/media`、`var/inbound-video`、`var/browser-profiles`、`var/cliproxyapi`、`var/wechat`；Linux 容器环境下 Landlock 初始化或规则加载失败必须 fail-closed（退出码 126，绝不裸跑 `bash`）。
- 单测隔离防污染真仓 `var/sandbox/`（`S12`）：未显式传 `sandboxRoot` 时，`effectiveSandboxRoot(sandboxRoot, mediaRoot)` 在 `resolve(mediaRoot) === MEDIA_ROOT` 时回退 `SANDBOX_ROOT`，在测试传入临时 `mediaRoot` 时自动派生 `join(resolve(mediaRoot), ".chat-sandbox")`。
- 升级平滑过渡：`look`、`say_media`、`emit`、`planRoundImages`、`engagePolicy`、`dispatch_draw`、`dispatch_coding` 在本会话 `chatSandboxRoot` 未命中且路径首段属于非禁区历史临时目录（`inbound` / `gen` / `voice` / `screenshots` / `eh`）时，允许只读回退旧全局 `MEDIA_ROOT`（禁软链；绝不回退旧 `MEDIA_ROOT/browser/` 与 `meme-inbox/`）。

## Review Focus

1. **APFS 大小写不敏感与特殊字符 `chatKey` 碰撞 / 越界**：`wechat:private:Wx_A` vs `wechat:private:wx_a`、`a_b` vs `a-b`、含 `/` 或 `..` 或空/未知 `chatKey` 必须 fail-closed 不回退共享根 → Task 1 `test/chat-sandbox.test.ts`。
2. **OrbStack VirtioFS 跨会话 `python3` 越权、同 UID `kill(-1)` 信号隔离、`>/dev/null` `TRUNCATE` 与 1h TTL 不误删持久沙盒** → Task 1 `docker/landlock-exec.c`、`docker/Dockerfile.sandbox`、`compose.yaml`、`test/sandbox-compose.test.ts`、`test/sandbox-runner.test.ts`、`test/sandbox-fs.test.ts`。
3. **`agent-browser screenshot` 参数注入、大文件 OOM 防护、纯文本兜底剥图与非公网/围栏域名像素泄露** → Task 2 `test/browser-agent-runner.test.ts` & `test/browser-agent.test.ts`。
4. **删除 `harvestSubagentSandboxArtifacts` 后 `research` / `eh` 产图与 `browser` 截图回注主鱼的可见性，且排除 `inbound/*` 与 `.md`/`.txt`/`.json` 抓包分片** → Task 3 `test/subagent-runner.test.ts` & `test/subagent-research.test.ts`。
5. **全链路（主鱼内联看图、旁听裁判、`dispatch_draw`、微信入站、双根出站 `media/voice/file`）按会话沙盒根隔离，放开本会话 `browser/<runId>/step-NN.png` 但仍硬拦 `meme-inbox/` 与旧全局 `var/media/browser/`** → Task 4 `test/say-media-sandbox.test.ts`、`test/browser-screenshot-send.test.ts`、`test/look-base64.test.ts`。

---

## File Structure

- **Task 1（会话沙盒路径、容器去特权与 Landlock 内核隔离）**：`src/paths.ts`、`src/channel/chat-sandbox.ts`（新建）、`src/tools/types.ts`、`src/fish/types.ts`、`docker/landlock-exec.c`（新建）、`docker/Dockerfile.sandbox`、`compose.yaml`、`config/sandbox/config.example.json`、`src/sandbox/{types,policy,workspace,fs-ops,runner,server,client}.ts`。
- **Task 2（浏览器 `screenshot` 与本地直写沙盒）**：`browser-server/agent-browser-runner.mjs`、`src/browser/{client,sandbox-sink,agent}.ts`、`agents/browser/{tools.json,system.md}`、`src/tools/browser/{TOOL.md,tool.ts}`。
- **Task 3（拆除跨容器搬运与打通子代理零拷贝）**：`src/sandbox/{types,policy,fs-ops,server,client}.ts`、`src/tools/sandbox-shared.ts`、`src/tools/{read,write,edit,grep,bash}/tool.ts`、`src/subagents/{types,sandbox-base,runner}.ts`、`src/subagents/{research,eh}/{index,tools,dispatch-tool}.ts`、`src/commands/eh.ts`、`src/coding/{host,runner,tools,session-store}.ts`、`src/subagents/coding/dispatch-tool.ts`、`src/external/{news-agent,news-sandbox}.ts`、`agents/{research,coding}/system.md`。
- **Task 4（全链路媒体切入按会话沙盒根 + 双根出站 + 统一 7 天 GC 与契约同步）**：`src/fish/{types,base,tool-surface,extensions,group}.ts`、`src/app/{state,boot,runtime,runtime-helpers,rounds,emit,async-jobs,screenshot-wiring}.ts`、`src/inbound/pipeline.ts`、`src/qq/{onebot,round-images}.ts`、`src/adapters/wechat/ilink-transport.ts`、`src/engage-policy/{index,planner-agent}.ts`、`src/screenshot/{index,client,markdown-client}.ts`、`src/commands/{index,draw,screenshot,eh,avscan,meta,admin}.ts`、`src/subagents/{draw,meme-ingest}/{index,tools,dispatch-tool}.ts`、`src/tools/{say_media,look,say_voice,qwen_draw,wan_gif,draw_remote,eh_browse,meme_add}/tool.ts`、`src/tools/{say_media,look}/TOOL.md`、`src/tools/say_media/messages.json`、`src/tools/say-shared.ts`、`src/tools/sandbox-shared.ts`、`src/egress/policy.ts`、`src/records/weekly.ts`、`AGENTS.md`、`README.md`。

---

### Task 1: 会话沙盒路径双射映射、`yugang-sandbox` 去特权改造与 Landlock 内核隔离

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts`
- Create: `src/channel/chat-sandbox.ts`
- Modify: `src/tools/types.ts`, `src/fish/types.ts`（提前声明可选 `sandboxRoot?: string`）
- Create: `docker/landlock-exec.c`
- Modify: `docker/Dockerfile.sandbox`, `compose.yaml`, `config/sandbox/config.example.json`
- Modify: `src/sandbox/types.ts`, `src/sandbox/policy.ts`, `src/sandbox/workspace.ts`, `src/sandbox/fs-ops.ts`, `src/sandbox/runner.ts`, `src/sandbox/server.ts`, `src/sandbox/client.ts`
- Test: `test/chat-sandbox.test.ts` (Create), `test/sandbox-compose.test.ts`, `test/sandbox-policy.test.ts`, `test/sandbox-fs.test.ts`, `test/sandbox-fs-ops.test.ts`, `test/sandbox-runner.test.ts`, `test/sandbox-client.test.ts`

**Interfaces:**
- Produces in `src/paths.ts`:
  - `export const SANDBOX_ROOT = resolve(process.env.SANDBOX_ROOT ?? join(DATA_HOME, "sandbox"))`
  - `export const AVATARS_MEDIA_ROOT = resolve(process.env.AVATARS_MEDIA_ROOT ?? join(DATA_HOME, "avatars"))`
  - `export const INBOUND_VIDEO_ROOT = resolve(process.env.INBOUND_VIDEO_ROOT ?? join(DATA_HOME, "inbound-video"))`
  - 保留 `BROWSER_MEDIA_ROOT` 导出供旧围栏/7 天清扫与 `test/browser-config.test.ts` 兼容。
- Produces in `src/channel/chat-sandbox.ts`:
  - `export const SCOPE_DIR_PATTERN = /^(?:(?:qq|wechat)_(?:group|private)_[a-z0-9]{1,48}|_system_[a-z0-9_-]{1,48})$/`
  - `export const LEGACY_FALLBACK_MEDIA_DIRS: ReadonlySet<string> = new Set(["inbound", "gen", "voice", "screenshots", "eh"])`
  - `export function effectiveSandboxRoot(sandboxRoot: string | undefined, mediaRoot: string): string`（`sandboxRoot ?? (resolve(mediaRoot) === MEDIA_ROOT ? SANDBOX_ROOT : join(resolve(mediaRoot), ".chat-sandbox"))`）
  - `export function chatSandboxDirOf(chatKey: string | undefined): string | undefined`（经 `parseChatAddress` 剥 `#persona`；QQ 纯数字 `^[1-9][0-9]{0,23}$` → `${platform}_${kind}_${id}`；其余合法 ID → `${platform}_${kind}_h${sha256(id).slice(0, 32)}`；非法/空返回 `undefined`）
  - `export function systemSandboxDirOf(kind: string, runId: string): string`（`_system_${safeKind}_${sha256(runId).slice(0, 16)}`）
  - `export function chatSandboxRoot(sandboxRoot: string, chatKey: string | undefined): string | undefined`
  - `export function resolveChatOrLegacyReadable(opts: { chatRoot: string; legacyMediaRoot?: string; relPath: string }): { ok: true; root: string; full: string; real: string; fromLegacy: boolean } | { ok: false; reason: "missing" | "link" | "outside" }`（优先 `fenceReadablePath(chatRoot, join(chatRoot, relPath))`；仅当 `missing` 且 `legacyMediaRoot` 存在且首段小写属于 `LEGACY_FALLBACK_MEDIA_DIRS` 时只读回退 `fenceReadablePath(legacyMediaRoot, join(legacyMediaRoot, relPath))`，绝不回退 `browser/` / `meme-inbox/` / `memes/` / `personas/`）
- Produces in `src/sandbox/policy.ts`（零跨目录 import，自持同源 `SCOPE_DIR_PATTERN` 字面量）：
  - `export const SCOPE_DIR_PATTERN = /^(?:(?:qq|wechat)_(?:group|private)_[a-z0-9]{1,48}|_system_[a-z0-9_-]{1,48})$/`
  - `export function validateScopeDir(raw: unknown): string`（Task 1–2 过渡期兼容接受旧 `[a-z0-9]{16,64}` 并在 Task 3 移除）
- Produces in `docker/landlock-exec.c`:
  - `/usr/local/bin/landlock-exec <chatDir> <execTmpDir> -- <cmd> [args...]` 与 `/usr/local/bin/landlock-exec --probe`

- [ ] **Step 1: Write the failing tests**
  - Create `test/chat-sandbox.test.ts`：
    1. `chatSandboxDirOf` QQ 群/私聊/带 `#persona` 后缀双射、微信大小写防碰撞（`Wx_A` ≠ `wx_a` 且全小写命中 `SCOPE_DIR_PATTERN`）、非法键返回 `undefined`；
    2. 断言 `policy.SCOPE_DIR_PATTERN.source === chatSandbox.SCOPE_DIR_PATTERN.source`；
    3. `effectiveSandboxRoot` 生产与测试临时 `mediaRoot` 隔离；
    4. `resolveChatOrLegacyReadable` 优先本会话、7 天非禁区回退、硬拒 `browser/` / `meme-inbox/` / `memes/` / `personas/` 与符号链接。
  - Update `test/sandbox-compose.test.ts`、`test/sandbox-policy.test.ts`、`test/sandbox-fs.test.ts`、`test/sandbox-runner.test.ts`：
    - `compose.yaml` `sandbox` 服务为 `user: "501:501"`、`cap_drop: [ALL]`、零 `cap_add`、挂载 `./var/sandbox:/sandbox`、`SANDBOX_WORK_ROOT: /sandbox`、`/tmp` 含 `uid=501,gid=501,mode=0700`、`/run/sandbox` 含 `uid=501,gid=501,mode=0755`；
    - `Dockerfile.sandbox` 多阶段含 `gcc -static -O2 -Wall -Werror` 编译 `landlock-exec.c`、`USER 501:501` 与 `--probe` 自检；
    - `WorkspaceManager.cleanupExpired()` / `evictOldestIdle()` 仅清内存 Map，**绝不 `rmSync(entry.dir)`**；
    - `execInSandbox` 不传 `--restricted`（支持 `cd` 与 `>`），注入 `TMPDIR` / `MPLCONFIGDIR` / `XDG_CACHE_HOME` 指向单次 `execTmpDir` 并在 `finally` 清理，配置 `landlockBin` 时命令行前缀为 `[landlockBin, ws.dir, execTmpDir, "--", bashPath, "--noprofile", "--norc", "-c", command]`。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/chat-sandbox.test.ts test/sandbox-compose.test.ts test/sandbox-policy.test.ts test/sandbox-runner.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `chat-sandbox.ts`, `landlock-exec.c`, Docker/Compose & `src/sandbox/*`**
  - 实现 `src/paths.ts`、`src/channel/chat-sandbox.ts`、`src/tools/types.ts`、`src/fish/types.ts`。
  - 实现 `docker/landlock-exec.c`（`C3` 全部 4 点）：
    - `#if !defined(__x86_64__) && !defined(__aarch64__) #error "Unsupported architecture" #endif`；
    - 查询 `abi = syscall(444, NULL, 0, 1)`，`< 1` 即 `exit(126)`；
    - FS 掩码按 ABI 动态累加至 v5（v1 `(1ULL<<13)-1`、v2 `REFER 1ULL<<13`、v3 `TRUNCATE 1ULL<<14`、v5 `IOCTL_DEV 1ULL<<15`），每条规则均 `&= handled_access_fs`；
    - `abi >= 6` 使用 24 字节 `landlock_ruleset_attr` 置 `scoped = (1ULL<<0) | (1ULL<<1)`（`LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL`）阻断同 UID `kill(-1)`，`< 6` 使用 8 字节结构；
    - 系统只读目录（`/usr`、`/lib`、`/lib64`、`/bin`、`/sbin`、`/etc`、`/opt`、`/run/sandbox/bin`）跟随软链 `open(p, O_PATH | O_CLOEXEC)` 遇 `ENOENT` 跳过；字符设备（`/dev/null`、`/dev/zero`、`/dev/urandom`）仅授文件位 `(READ_FILE | WRITE_FILE | TRUNCATE) & handled_access_fs`（零目录位）；`<chatDir>` 与 `<execTmpDir>` 经 `realpath` 核验后 `open(..., O_PATH | O_CLOEXEC | O_DIRECTORY)` 授 `ALL_FS & handled_access_fs`；`execv` 前关闭全部 FD 并 `prctl(PR_SET_NO_NEW_PRIVS, 1)` + `landlock_restrict_self`，任一失败 `exit(126)`；支持 `--probe` 供构建期自检。
  - 更新 `docker/Dockerfile.sandbox`（`builder` 装 `gcc libc6-dev linux-libc-dev` 静态编译，`runtime` 建 `501:501` 用户拷贝二进制并 `USER 501:501`）、`compose.yaml`、`config/sandbox/config.example.json`。
  - 更新 `src/sandbox/{types,policy,workspace,fs-ops,runner,server,client}.ts`（上调配额范围、删 UID 池与 `rmSync(entry.dir)`、去 `--restricted`、接 `landlock-exec` 与 `execTmpDir`）。

- [ ] **Step 4: Run tests & typecheck to verify they pass**
  - Run: `set -euo pipefail && node --test test/chat-sandbox.test.ts test/sandbox-compose.test.ts test/sandbox-policy.test.ts test/sandbox-fs.test.ts test/sandbox-fs-ops.test.ts test/sandbox-runner.test.ts test/sandbox-client.test.ts && npm run typecheck`
  - Expected: PASS, exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/paths.ts src/channel/chat-sandbox.ts src/tools/types.ts src/fish/types.ts docker/landlock-exec.c docker/Dockerfile.sandbox compose.yaml config/sandbox/config.example.json src/sandbox/ test/chat-sandbox.test.ts test/sandbox-compose.test.ts test/sandbox-policy.test.ts test/sandbox-fs.test.ts test/sandbox-fs-ops.test.ts test/sandbox-runner.test.ts test/sandbox-client.test.ts
  git1 commit -m "feat(sandbox): 重构一会话一沙盒与 Landlock 内核隔离"
  ```

---

### Task 2: `browser` 子代理新增 `screenshot` 动作并改 `BrowserSandboxSink` 本地直写会话沙盒

**Depends on:** `Task 1`

**Files:**
- Modify: `browser-server/agent-browser-runner.mjs`
- Modify: `src/browser/client.ts`, `src/browser/sandbox-sink.ts`, `src/browser/agent.ts`
- Modify: `agents/browser/tools.json`, `agents/browser/system.md`
- Modify: `src/tools/browser/TOOL.md`, `src/tools/browser/tool.ts`
- Test: `test/browser-agent-runner.test.ts`, `test/browser-sandbox-sink.test.ts`, `test/browser-agent.test.ts`, `test/browser-tool.test.ts`

**Interfaces:**
- Produces in `browser-server/agent-browser-runner.mjs`:
  - `ALLOWED_ACTIONS` 扩展为 10 个动作（新增 `"screenshot"`）；
  - `screenshot` 入参 `{ ref?: string, selector?: string, full?: boolean }`：pre-CLI 校验（`full === true` 与 `ref`/`selector` 互斥、`selector` 走 `assertSafePositional`、失败不置 `sessionAlive = false`）；执行前后均 `cli(["get", "url"])` + `assertPublicHttpUrl`；`mkdtempSync` 落 `/tmp/ab-shot-*` 并 `finally rmSync`；以 `openSync(outPath, O_RDONLY | O_NOFOLLOW)` + `fstatSync(fd).size <= MAX_SCREENSHOT_BYTES`（`8 * 1024 * 1024`）先验大小再读字节验 PNG 魔数，返回 `{ ok: true, action: "screenshot", step, finalUrl, title, contentKind: "screenshot", imageBase64, imageBytes, mimeType: "image/png" }`。
- Produces in `src/browser/client.ts`:
  - `MAX_RESPONSE_TEXT_BYTES = 16 * 1024 * 1024`；`BrowserContentKind = "snapshot" | "markdown" | "screenshot"`；成功分支含 `imageBase64?` / `imageBytes?` / `mimeType?`。
- Produces in `src/browser/sandbox-sink.ts`:
  - `CreateBrowserSandboxSinkOptions` 支持本地目录 `sandboxDir?: string`（过渡期兼容旧 `sandboxClient` 可选入参）；
  - 新增 `saveScreenshot(step, meta, pngBytes)`：无软链逐级建目录 + 原子写直落 `<sandboxDir>/browser/<safeRunId>/step-NN.png`（验 PNG 魔数与 ≤ 8 MiB），记入 `stepChunks` / `index.json`。

- [ ] **Step 1: Write the failing tests**
  - Update `test/browser-agent-runner.test.ts`：视口、`--full`、`@ref`/`selector` 三种 CLI 组装；前导 `-` 与 `full+ref` 混传 pre-CLI 被拒且不重置 `sessionAlive`；非公网 `finalUrl` 拦死；超 8 MiB（`fstatSync` 预检）或假 PNG 被拒且清理临时目录。
  - Update `test/browser-sandbox-sink.test.ts`：本地直写 `browser/<runId>/step-NN.{txt,md,png}` 与 `index.json`、拒软链与假 PNG。
  - Update `test/browser-agent.test.ts`：`screenshot` 落盘回显 `browser/<runId>/step-NN.png`；命中 `blockedUrl` 不落盘；`imageBase64` 绝不进入 `BrowserAuditStep` / `index.json` / `api.details()`；多模态模型附压缩 `ImageContent` 自检，切纯文本 `fallbackModelRefs` 前自动剥离历史 `ImageContent`。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `screenshot` action, direct-disk `BrowserSandboxSink`, agent self-check & 10-action prompts**
  - 实现 `browser-server/agent-browser-runner.mjs`、`src/browser/{client,sandbox-sink,agent}.ts`。
  - 更新 `src/tools/browser/tool.ts`（传入 `sandboxDir: chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), deps.chatKeyOf?.(String(api.conversationId)))`）、`agents/browser/{tools.json,system.md}`（10 动作，移除「本工具不截图」）、`src/tools/browser/TOOL.md`。

- [ ] **Step 4: Run tests, prompts & typecheck to verify they pass**
  - Run: `set -euo pipefail && npm run prompts && node --test test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts test/browser-config.test.ts && npm run typecheck`
  - Expected: PASS, exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add browser-server/agent-browser-runner.mjs src/browser/ agents/browser/ src/tools/browser/ test/browser-agent-runner.test.ts test/browser-sandbox-sink.test.ts test/browser-agent.test.ts test/browser-tool.test.ts
  git1 commit -m "feat(browser): 新增网页截图动作并直写当前会话沙盒"
  ```

---

### Task 3: 拆除跨容器二进制搬运与 `harvestArtifacts`，打通 `coding` / `research` / `eh` / `news` 同会话零拷贝共享

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/sandbox/{types,policy,fs-ops,server,client}.ts`（删除 `/fs/write-binary`、`/fs/read-binary`、`/session/destroy` 与 `sessionId` 过渡别名）
- Modify: `src/tools/sandbox-shared.ts`, `src/tools/{read,write,edit,grep,bash}/tool.ts`
- Modify: `src/subagents/{types,sandbox-base,runner}.ts`
- Modify: `src/subagents/research/{index,tools,dispatch-tool}.ts`, `src/subagents/eh/{index,tools}.ts`, `src/commands/eh.ts`
- Modify: `src/coding/{host,runner,tools,session-store}.ts`, `src/subagents/coding/dispatch-tool.ts`
- Modify: `src/external/{news-agent,news-sandbox}.ts`
- Modify: `agents/research/system.md`, `agents/coding/system.md`
- Test: `test/sandbox-tool.test.ts`, `test/subagent-runner.test.ts`, `test/subagent-research.test.ts`, `test/subagent-eh.test.ts`, `test/coding-runner.test.ts`, `test/dispatch-coding.test.ts`

**Interfaces:**
- `src/tools/sandbox-shared.ts`：删除 `autoStageMediaForSandbox`、`isBlockedImportPath*`、`resolveImportSource`；保留纯路径形状校验 `validateExportPath` / `normalizeImportSource`（供 `coding/` 与 `eh/tools.ts`）；`execSandboxOpKernel(op, input)` 接收 `scopeDir: string`；为防 Task 3 中间提交断链（`C4c`），暂留 `exportSandboxFileToMedia`（本地 no-op 返回 `undefined`）、`destroySandboxScope`（返回 `true`）、`splitSandboxRef`、`mainSandboxScopeOf` 四个薄兼容壳，并在 Task 4 全部调用方迁完后一并删除。
- `src/subagents/sandbox-base.ts`：删除 `harvestSubagentSandboxArtifacts` / `HARVEST_EXCLUDED_PREFIXES` / `UNAVAILABLE_ARTIFACT_MARK` / `BaseSandboxTracker.mutated`；新增只读 `export function collectReferencedSandboxArtifacts(chatSandboxRoot: string, summary: string): { mediaPaths: string[]; filePaths: string[] }`（`lstatSync` 禁软链 + `realpathSync` 锁在 `chatSandboxRoot` 内，显式排除 `inbound/*` 与 `.` 开头隐藏段；仅魔数合法图片入 `mediaPaths`，仅 `.zip`/`.cbz`/`.tar`/`.gz`/`.tgz`/`.pdf`/`.csv` 交付包入 `filePaths`，`.md`/`.txt`/`.json` 不入清单）。
- `src/coding/runner.ts`：`extractInlineSandboxImages(markdown, chatSandboxRoot)` 本地直读（放开 `browser/<runId>/step-NN.png`）；`CodingSessionStore` 删除 `onDestroyScope`（`/coding new` 仅清 `Message[]` 与递增 `epoch`）；`dispatch_coding` `refs` 放宽为本会话 `chatSandboxRoot`（+ 7 天 legacy `inbound/|gen/`）内合法非软链图片。

- [ ] **Step 1: Write the failing tests**
  - Update `test/sandbox-tool.test.ts`、`test/subagent-runner.test.ts`、`test/subagent-research.test.ts`、`test/subagent-eh.test.ts`、`test/coding-runner.test.ts`、`test/dispatch-coding.test.ts`：覆盖 `scopeDir` 解析、未知 `chatKey` fail-closed、`collectReferencedSandboxArtifacts` 收 `browser/<runId>/step-02.png` 与 `.zip` 并排除 `inbound/*` 和 `.md`/`.json`、`coding` 本地直读内嵌图与 `dispatch_coding` `refs` 放开本会话图片、`/coding new` 不删沙盒文件。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/coding-runner.test.ts test/dispatch-coding.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Remove cross-container binary endpoints/glue & wire `coding`/`research`/`eh`/`news`**
  - 清理 `src/sandbox/*` 二进制与销毁端点；更新 `src/tools/sandbox-shared.ts` 与五件套 `tool.ts`。
  - 改造 `src/subagents/{sandbox-base,runner,research/*,eh/*}`、`src/commands/eh.ts`、`src/coding/*`、`src/subagents/coding/dispatch-tool.ts`、`src/external/{news-agent,news-sandbox}.ts`（`news` 结束时本地 `rmSync` 自己的 `_system_news_*` 目录）；更新 `agents/{research,coding}/system.md`。

- [ ] **Step 4: Run tests, prompts & typecheck to verify they pass**
  - Run: `set -euo pipefail && npm run prompts && node --test test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/coding-runner.test.ts test/dispatch-coding.test.ts test/sandbox-client.test.ts && npm run typecheck`
  - Expected: PASS, exit 0.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/sandbox/ src/tools/sandbox-shared.ts src/tools/read/tool.ts src/tools/write/tool.ts src/tools/edit/tool.ts src/tools/grep/tool.ts src/tools/bash/tool.ts src/subagents/ src/commands/eh.ts src/coding/ src/external/news-agent.ts src/external/news-sandbox.ts agents/research/system.md agents/coding/system.md test/sandbox-tool.test.ts test/subagent-runner.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/coding-runner.test.ts test/dispatch-coding.test.ts
  git1 commit -m "refactor(sandbox): 拆除跨容器搬运层并打通同会话子代理零拷贝共享"
  ```

---

### Task 4: 全链路媒体切入按会话沙盒根 + 双根出站 + 统一 7 天 GC 与契约同步

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/fish/{types,base,tool-surface,extensions,group}.ts`
- Modify: `src/app/{state,boot,runtime,runtime-helpers,rounds,emit,async-jobs,screenshot-wiring}.ts`, `src/inbound/pipeline.ts`
- Modify: `src/qq/{onebot,round-images}.ts`, `src/adapters/wechat/ilink-transport.ts`, `src/engage-policy/{index,planner-agent}.ts`
- Modify: `src/screenshot/{index,client,markdown-client}.ts`
- Modify: `src/commands/{index,draw,screenshot,eh,avscan,meta,admin}.ts`
- Modify: `src/subagents/draw/{index,tools,dispatch-tool}.ts`, `src/subagents/meme-ingest/{index,tools,dispatch-tool}.ts`
- Modify: `src/tools/{say_media,look,say_voice,qwen_draw,wan_gif,draw_remote,eh_browse,meme_add}/tool.ts`, `src/tools/{say_media,look}/TOOL.md`, `src/tools/say_media/messages.json`, `src/tools/say-shared.ts`, `src/tools/sandbox-shared.ts`
- Modify: `src/egress/policy.ts`, `src/records/weekly.ts`, `AGENTS.md`, `README.md`
- Test: `test/say-media-sandbox.test.ts`, `test/browser-screenshot-send.test.ts`, `test/look-base64.test.ts`, `test/screenshot-tool.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- 彻底删除 `src/tools/sandbox-shared.ts` 中 Task 3 遗留的 4 个兼容壳与 `runtime.ts` / `pipeline.ts` 中的 `onConversationReset` 沙盒销毁钩子。
- 双根出站解析器 `resolveOutboundTarget({ sandboxRoot, mediaRoot, chatKey, relPath })`（供 `say_media`、`say_voice`、`commands/eh.ts` 与 `emit.ts` 共用，覆盖 `media` / `voice` / `file`）：`memes/*` 与 `personas/*` 走全局 `mediaRoot`；`meme-inbox/*` 硬拒；其余走 `resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: mediaRoot, relPath })` 并将命中根传入 `validateOutbound` / `validateFile`。
- `cleanupExpiredMedia`（兼容既有双参数签名）统一清扫：`sandboxRoot` 下所有 `<chatDir>` 过期普通文件（>7d）与空子目录、`avatarsRoot`（>7d）、`inboundVideoRoot`（>24h JSON）、`legacyMediaRoot/{inbound,gen,voice,browser,eh,screenshots,sandbox}`（>7d，绝不碰 `memes/`、`meme-inbox/`、`personas/`）。

- [ ] **Step 1: Write the failing tests**
  - Update `test/say-media-sandbox.test.ts`、`test/browser-screenshot-send.test.ts`、`test/look-base64.test.ts`：
    1. 本会话 `browser/<runId>/step-01.png` 经 `look` 与 `say_media` 正常放行；
    2. 群 A 的 `look` / `say_media` / `emit` 无法读取群 B 或主人私聊沙盒中的 `inbound/secret.png`；
    3. `meme-inbox/` 仍被 `say_media` 拒（`say_media_inbox`），旧全局 `var/media/browser/` 绝不被兼容回退读取，`browserScreenshotSend` 退役告警继续通过；
    4. `cleanupExpiredMedia` 清扫多会话 `<chatDir>`、空目录、`avatars/`、`inbound-video/` 及旧临时目录，绝不碰 `memes/` / `meme-inbox/` / `personas/`。

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `node --test test/say-media-sandbox.test.ts test/browser-screenshot-send.test.ts test/look-base64.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Wire all 7 call-site groups, dual-root egress, unified GC & sync `AGENTS.md` / `README.md`**
  - 装配层：`src/fish/{types,base,tool-surface,extensions,group}.ts`、`src/app/{state,boot,runtime}.ts`、`src/inbound/pipeline.ts` 贯通 `sandboxRoot`（`effectiveSandboxRoot`），`group.ts` 会话 `cwd` 切至 `chatSandboxRoot`。
  - 入站与识图：`onebot.ts`（L264 改 `InboundVideoStore(INBOUND_VIDEO_ROOT)`，L693/L745/L1560 写 `chatRoot/inbound/`）、`ilink-transport.ts` 写 `chatRoot/inbound/`、`rounds.ts`（L1123/L1360）+ `round-images.ts` 与 `engage-policy/{index,planner-agent}.ts` 按 `chatKey` 经 `resolveChatOrLegacyReadable` 读图。
  - 生产者：`subagents/draw/{dispatch-tool,tools,index}.ts`、`async-jobs.ts`（`loadDeliveredDrawImageBlocks` 接 `chatKey`）、`commands/{index,draw,screenshot,eh,avscan,meta,admin}.ts`（`commands/draw.ts` 写 `chatRoot/gen/`，读 `imageRefs` 传命中根给 `planLocalDraw`，**绝不改 `src/tools/draw/**`**；`admin.ts` 保留全局 `mediaRoot/personas/`）、`screenshot/{index,client,markdown-client}.ts` + `screenshot-wiring.ts` + `coding/host.ts`（`screenshotsRootOf(groupId)` 与 `renderMarkdownCard(payload, chatKey, signal)`，移除 200 张上限）、`tools/{say_voice,qwen_draw,wan_gif,draw_remote,eh_browse,meme_add}/tool.ts`、`subagents/meme-ingest/*`。
  - 出口与看图：`emit.ts`、`egress/policy.ts`、`say_media`、`look`、`say-shared.ts` 切双根解析；删除 `src/tools/say_media/messages.json` 中的死键 `say_media_browser` 并同步 `say_media/TOOL.md` 与 `look/TOOL.md`；更新 `runtime-helpers.ts`、`weekly.ts`、`AGENTS.md`、`README.md`。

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
