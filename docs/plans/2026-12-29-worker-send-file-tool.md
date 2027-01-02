# Worker 独立直出与通用交付（`send_message` + `send_file` + Markdown 卡片）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将群聊薄 Router 路由给 Worker 的流程彻底与 Speaker 隔离（不再回注 Speaker 当嘴替）：Worker 先用轻量 `send_message` 发一句纯文本开工通知（宿主机械规则 `@` 派活人），干活期间用通用 `send_file` 发送任意沙盒产物（严格小于 6 MiB 的合法图片/动图按媒体发，其余一律按文件发），干完后由宿主把最终 Markdown 结果渲染为图片卡片直发（渲染器不可用/失败降级纯文本），与 `/do` 共享同一套 `direct` 直出管线。

**Architecture:**
1. **出口纵深与 Outbox 透传**：放开 `src/egress/policy.ts` 的 `validateFile` 为通用文件围栏（移除硬编码后缀白名单，严守路径围栏、`browser/` + `meme-inbox/` 双侧禁区、符号链接、普通非空文件与 32 MiB 上限）；修复 `src/app/runtime.ts` 的 `workerHostDeps.enqueueOutbox` 丢失 `file` / `fileName` / `mentions` / `recordTranscript` 的透传缺口。
2. **Worker 两个独立直出工具**：
   - `src/worker/send-file.ts`：通用文件发送工具 `send_file`，锁死当前会话沙盒根，严格小于 `6 MiB` 的合法图片/动图（`.png/.jpg/.jpeg/.gif/.webp` + 16B 魔数）按 `media` 发，其余一切合法文件（≥ 6 MiB 媒体、魔数不匹配伪图、视频/音频、代码、文档、压缩包、无后缀等）按 `file` 发；单轮上限 6 个、幂等去重。
   - `src/worker/send-message.ts`：轻量纯文本通知工具 `send_message`（仅 `deliveryMode === "direct"` 挂载），专用于开工通知与简短进度同步，参数仅收 `text`（≤ 200 字、单轮上限 3 次、经外链白名单与密钥脱敏），由宿主按机械规则自动注入 `mentions: [senderId]` `@` 派活人。
3. **Router → Worker 彻底隔离于 Speaker**：群聊有派活人的 Router → Worker 路径（`req.messages.length > 0`）改为 `deliveryMode: "direct"`，结束时 `handle.settle(..., "none")` 仅释槽记账、**绝不回注 `fish.subagent_result` 给 Speaker**；最终 Markdown 正文经 `host.ts` 的 `renderMarkdownCard` 渲染为图片卡片直发（附机械 `@` 派活人，渲染失败降级纯文本）；无派活人的安静暖场 `handleFreeBrowse`（`req.messages.length === 0`）与私聊主鱼 `dispatch` 仍保持 `inject` 模式不破坏既有交互。

**Tech Stack:** TypeScript (ESM / Node test runner `node --test`), `src/egress/policy.ts`, `src/worker/*`, `src/app/*`, `agents/worker/*`, `prompt/messages/*.jsonc`

**Spec:** 本对话确认的需求契约（2026-12-29）：
- Speaker 与 Worker 完全隔离，Router 路由给 Worker 后不再回注给 Speaker 当嘴替；
- Worker 拥有轻量 `send_message` 工具，Router 路由给 Worker 时先调 `send_message` 发一句纯文本通知开工，宿主按机械规则 `@` 派活人；
- Worker 拥有通用 `send_file` 工具，沙盒内啥都能发，6 MiB 以下的媒体类型文件按媒体发，其他情况一律按文件发；
- Worker 干完活的最终结果按 coding agent 形态由宿主渲染为 Markdown 截图卡片直发（降级纯文本），无需 Speaker 转述。

## Global Constraints

- **媒体/文件分流阈值**：`WORKER_MEDIA_THRESHOLD_BYTES = 6 * 1024 * 1024`（6 MiB）。仅当文件扩展名 ∈ `.png/.jpg/.jpeg/.gif/.webp`、通过 16B 图片魔数校验且 `size < 6 * 1024 * 1024` 时按 `media` 发；其他一切合法文件（含 `size === 6 * 1024 * 1024`、魔数不匹配伪图、视频/音频、代码、文档、压缩包、无后缀）均按 `file` 发。
- **体积与空文件红线**：单文件须满足 `0 < size <= DEFAULT_LIMITS.maxMediaBytes`（32 MiB）；0 字节空文件拒绝发送。
- **沙盒严格隔离与禁区硬封（Fail-closed）**：`send_file` 仅认当前会话 `chatSandboxRoot` 下的普通文件，规范化前导 `./` 后严禁绝对路径、`..`、空字节、符号链接逃逸；词法 + realpath 双侧大小写不敏感拦截 `browser/`、`meme-inbox/`、`memes/`、`personas/`；当 `chatSandboxRoot` 解析失败返回 `undefined` 时严格 fail-closed（不挂载 `send_file`，且 `deliverWorkerProducedMedia` 兜底不执行），**严禁回退到全局 `mediaRoot`**。
- **机械 `@` 派活人与防刷屏**：`send_message` 不接受模型传入 `mentions`，宿主仅在群聊且 `senderId` 为纯数字时机械附加 `mentions: [senderId]`；单条上限 200 字、单轮上限 `WORKER_SEND_MESSAGE_MAX = 3` 条、经 `filterUnverifiedUrls` 与 `redactText` 清洗；`send_file` 单轮上限 `WORKER_SEND_FILE_MAX = 6` 个、同路径幂等去重、跳过 `drawDeliveredPaths`；`ehFiles` 交付前过滤掉已由 `send_file` 发送的规范化路径防止双发。
- **彻底隔离、防静默与 `/do` `recordTranscript` 红线**：`deliveryMode === "direct"`（含群聊 Router → Worker 与 `/do`）所有出站（`send_message`、`send_file`、Markdown 卡片、空结果兜底、失败回执）**绝不传 `recordTranscript: true`**，且 Router → Worker 结束时 `handle.settle({ ..., usage: [] }, "none")` 仅释槽（用量统一由 `workerHostDeps.onUsage` 实时单轨记账，零双记），绝不触发任何 Speaker 回注轮；`direct` 模式遇 `status === "ok"` 但无 `rawText` 且本轮未发任何消息/文件时发一条简短兜底提示，遇 `failed` / `aborted`（非主动取消）或外层异常时必发 `worker_task_failed`（均附机械 `@` 派活人），杜绝静默失败。
- **权限边界**：`read_link` 纯只读内核显式 `sendFileAvailable: false` 且 `deliveryMode: "inject"`（零 `send_message` / `send_file`）；好友白名单仅开 `/chat-draw` 分支 `sendFile: false`、`sendMessage: false`。
- **文案与门禁硬规**：模型可见文案严禁硬编码进 `src/**/*.ts`（全放 `prompt/messages/*.jsonc` 并跑 `npm run prompts` 与 `test/no-embedded-prompts.test.ts`）；严格守住 `spec/architecture.json` LOC 棘轮（`src/egress/policy.ts` ≤ 600、`src/app/rounds.ts` 经抽离净减至显著低于 1782、新文件 ≤ 350）。

## Review Focus

1. **6 MiB 精确边界与伪图降级**：`6 * 1024 * 1024 - 1` 字节合法 PNG/GIF 走 `media`；`6 * 1024 * 1024` 字节整 PNG/GIF 走 `file`；后缀 `.png` 但内容为纯文本（魔数不匹配）的 100 字节文件降级走 `file` 而非报错（Task 2 `test/worker-send-file.test.ts` 锁定）。
2. **禁区、越界、符号链接、空文件与非法文件名**：`../a.txt`、`/etc/passwd`、`browser/step-01.png`、`BROWSER/x.png`、`meme-inbox/a.gif`、`memes/a.gif`、`personas/a.png`、指向沙盒外或 `browser/` 的符号链接、0 字节文件、> 32 MiB 文件、含 `/` 或 `..` 的 `name` 参数全部被拒且 `deliver` 零调用（Task 1 `test/policy.test.ts` + Task 2 `test/worker-send-file.test.ts` 锁定）。
3. **机械 `@` 派活人与 `send_message` 外链/密钥清洗**：群聊调用 `send_message` 时宿主自动附 `mentions: [senderId]`（无数字 `senderId` 或私聊不附）；超 200 字 / 空文本 / 第 4 次调用被拒；正文里未核验外链被剥离、密钥被脱敏（Task 2 `test/worker-send-message.test.ts` + Task 3 集成测试锁定）。
4. **Speaker 彻底隔离与全链路防重发**：群聊 Router 路由给 Worker 时 `deliveryMode === "direct"`、结束调 `handle.settle(..., "none")` 零 Speaker 回注；`/do` 与 Router → Worker 均绝不传 `recordTranscript: true`；`read_link` 与好友仅聊图不挂载 `send_message`/`send_file`；已由 `send_file` 或 `draw` 发过的图不重复发；`renderMarkdownCard` 成功发图、失败降级纯文本且均附机械 `@` 派活人（Task 3 + Task 4 集成测试锁定）。
5. **出站纵深一致性与 LOC / Prompt 门禁**：`emit.ts` 放行 > 6 MiB `.gif`、`.mp4`、`.py`、无后缀文件走 `adapter.sendFile`，对禁区/越界/0 字节/超 32 MiB 仍 `notSent` 拦截；`runtime.ts` `enqueueOutbox` 完整透传 `file` / `fileName` / `mentions` / `recordTranscript`；`src/egress/policy.ts` ≤ 600、`src/app/rounds.ts` ≤ 1782、`npm run prompts` / `verify:harness` / `npm test` 全绿（Task 1 + Task 5 锁定）。

---

## File Structure

| 文件 | 变更 | 职责 |
| --- | --- | --- |
| `src/egress/policy.ts` | Modify | `validateFile` 放开通用后缀并拒绝 0 字节文件，保留全部安全围栏（≤ 600 LOC） |
| `src/app/runtime.ts` | Modify | 修复 `workerHostDeps.enqueueOutbox` 透传 `file` / `fileName` / `mentions` / `recordTranscript` 并注入 `sandboxRoot` |
| `src/worker/send-file.ts` | Create | `WORKER_MEDIA_THRESHOLD_BYTES`、`WORKER_SEND_FILE_MAX`、`classifyWorkerFile`、`createWorkerSendFileTool` |
| `src/worker/send-message.ts` | Create | `WORKER_SEND_MESSAGE_MAX`、`WORKER_SEND_MESSAGE_MAX_CHARS`、`createWorkerSendMessageTool`（机械 `@` 派活人 + 外链/脱敏护栏） |
| `agents/worker/tools.json` | Modify | 单源注册 `send_message` 与 `send_file` Schema |
| `agents/worker/system.md` | Modify | 明确直出模式工作流：先 `send_message` 开工通知 → 干活与 `send_file` 发产物 → 最终 Markdown 正文交宿主渲染卡片直发 |
| `prompt/messages/subagents.jsonc` | Modify | 新增 `worker_send_file_*` 与 `worker_send_message_*` 全部工具回执与报错文案 |
| `src/worker/types.ts` | Modify | 新增 `policy.sendFile`、`policy.sendMessage`、`sendFileAvailable`、`deliveredMediaPaths`、`sandboxRoot`、`deliverArtifact`、`sendMessage` 回调类型 |
| `src/worker/policy.ts` | Modify | 解析 `sendFile`（默认跟随沙盒且可禁）与 `sendMessage`（仅 `direct` 模式开启，好友聊图关闭） |
| `src/worker/read-link-kernel.ts` | Modify | 显式传 `sendFileAvailable: false` 保持纯只读 |
| `src/worker/host.ts` | Modify | 构造回合级 `deliverArtifact` / `sendMessage` 回调；`direct` 模式补齐未发 `mediaPaths` 兜底、Markdown 卡片/降级纯文本/失败回执机械 `@` 派活人（绝不传 `recordTranscript: true`） |
| `src/worker/tools.ts` | Modify | `WorkerToolset` 透传 `deliveredMediaPaths` / `deliveredFilePaths` |
| `src/app/worker-wiring.ts` | Modify | 透传 `sandboxRoot`、`deliverArtifact`、`sendMessage` 进 `createProductionWorkerToolset` |
| `src/app/worker-wiring-tools.ts` | Modify | 按 `policy.sendFile` / `policy.sendMessage` 挂载 `send_file` 与 `send_message` |
| `src/app/router-worker-dispatch.ts` | Create | 从 `rounds.ts` 抽离群聊 Router → Worker 派发与收口辅助函数（区分直出派活 vs 暖场回注、提取 `ChannelImage.ref`、异常兜底），确保 `rounds.ts` 净减 LOC 远离 1782 上限 |
| `src/app/rounds.ts` | Modify | 委托 `router-worker-dispatch.ts` 处理群聊 Router `dispatchWorker` / `onWorkerResult`（净减 LOC，严格 ≤ 1782） |
| `src/tools/dispatch/tool.ts` | Modify | 私聊 `dispatch` 透传 `deliveredMediaPaths` 并入 `deliveredFilePaths` 回注防重发 |
| `test/policy.test.ts`、`test/emit-file.test.ts`、`test/outbound-files.test.ts` | Modify | 同步通用文件围栏与 0 字节拦截断言 |
| `test/worker-send-file.test.ts` | Create | `classifyWorkerFile` 与 `createWorkerSendFileTool` 单测 |
| `test/worker-send-message.test.ts` | Create | `createWorkerSendMessageTool` 单测（机械 `@`、字数/次数限流、外链与密钥清洗） |
| `test/worker-direct-isolation.test.ts` | Create | `executeWorkerTurn` `direct` 完整链路（`send_message` + `send_file` + Markdown 卡片/降级 + `recordTranscript` 红线）与 Router 彻底隔离（零 Speaker 回注）端到端测试 |

---

### Task 1: 通用文件出口围栏与 `runtime.ts` `enqueueOutbox` 全字段透传

**Depends on:** `none`

**Files:**
- Modify: `src/egress/policy.ts:325-472`
- Modify: `src/app/runtime.ts:264-286`
- Test: `test/policy.test.ts:242-335`
- Test: `test/emit-file.test.ts:105-150`
- Test: `test/outbound-files.test.ts`

**Interfaces:**
- Produces:
  - `validateFile(rawPath: string, limits: FileFenceLimits): Rejection | null`（任意后缀与无后缀均放行；越界 / `browser/` / `meme-inbox/` / 软链 → `media_outside`；不存在 / 非普通文件 / `size === 0` → `media_missing`；超 `maxMediaBytes` → `media_big`）
  - `workerHostDeps.enqueueOutbox` 完整透传 `{ items, media?, file?, fileName?, mentions?, quote?, quoteId?, at, key }` 及可选 `{ recordTranscript: true }`（未显式传 `true` 时不传）

- [ ] **Step 1: 更新并补充 failing tests（`test/policy.test.ts`、`test/emit-file.test.ts`、`test/outbound-files.test.ts`）**

1. `test/policy.test.ts`：将原 `FILE_EXT` 后缀白名单拒绝用例更新为通用文件围栏用例——断言 `.zip`、`.gif`、`.PNG`、`.mp4`、`.py`、`.sh`、无后缀 `README` 均返回 `null`，0 字节文件返回 `{ code: "media_missing" }`，越界 / `browser/` / `meme-inbox/` / 符号链接 / 超 `maxMediaBytes` 仍按原码拒绝。
2. `test/emit-file.test.ts`：防御纵深用例将 `.exe` 改为 0 字节空文件拦截（`notSent`、`sendFile` 零调用），新增一条验证 `emit` 对 `.gif`、`.mp4`、`.py`、无后缀文件放行并真实调用 `adapter.sendFile`。
3. `test/outbound-files.test.ts`：将针对非白名单后缀被过滤的旧断言更新为 0 字节 / 禁区 / 越界 / 超限被过滤、普通任意文件放行。

- [ ] **Step 2: 运行定向单测确认失败**

Run: `node --test test/policy.test.ts test/emit-file.test.ts test/outbound-files.test.ts`
Expected: FAIL（`validateFile` 仍拦截非 `FILE_EXT` 后缀并放行 0 字节文件）

- [ ] **Step 3: 最小化实现 `src/egress/policy.ts` 与 `src/app/runtime.ts`**

1. `src/egress/policy.ts`：`validateFencedFile` 参数 `opts` 改为 `{ exts?: ReadonlySet<string>; checkMagic?: boolean; rejectEmpty?: boolean }`，仅在 `opts.exts` 存在时检后缀，`opts.rejectEmpty && st.size === 0` 返回 `{ code: "media_missing" }`；`validateFile` 改调 `validateFencedFile(rawPath, limits, { rejectEmpty: true })`（总行数严格 ≤ 600）。
2. `src/app/runtime.ts`：`workerHostDeps.enqueueOutbox` 补齐提取并透传 `file`（`string`）、`fileName`（`string`）、`mentions`（合法非空 `string[]`）、`recordTranscript`（仅 `=== true` 时传 `{ recordTranscript: true }`，否则省略）。

- [ ] **Step 4: 运行定向单测与类型检查确认通过**

Run: `node --test test/policy.test.ts test/emit-file.test.ts test/outbound-files.test.ts && npm run typecheck`
Expected: PASS（`wc -l src/egress/policy.ts` ≤ 600）

- [ ] **Step 5: Commit**

```bash
git1 add src/egress/policy.ts src/app/runtime.ts test/policy.test.ts test/emit-file.test.ts test/outbound-files.test.ts
git1 commit -m "feat(egress): 放开通用文件围栏并补齐工作器出站透传"
```

---

### Task 2: 新建 `send_file` 与 `send_message` 工具模块及 Schema / Prompt

**Depends on:** `Task 1`

**Files:**
- Create: `src/worker/send-file.ts`
- Create: `src/worker/send-message.ts`
- Modify: `agents/worker/tools.json`
- Modify: `agents/worker/system.md`
- Modify: `prompt/messages/subagents.jsonc`
- Test: `test/worker-send-file.test.ts`（Create）
- Test: `test/worker-send-message.test.ts`（Create）

**Interfaces:**
- Consumes:
  - `DEFAULT_LIMITS`, `validateMedia` from `src/egress/policy.ts`
  - `fenceReadablePath` from `src/tools/fs-shared.ts`
  - `filterUnverifiedUrls` from `src/worker/url-filter.ts`
  - `redactText` from `src/external/sanitize.ts`
  - `renderPromptMessage` from `src/prompt/index.ts`
  - `workerToolSpec` from `src/worker/specs.ts`
- Produces:
  - `src/worker/send-file.ts`:
    - `WORKER_MEDIA_THRESHOLD_BYTES = 6 * 1024 * 1024`
    - `WORKER_SEND_FILE_MAX = 6`
    - `WorkerFileClassification` & `classifyWorkerFile(opts: { sandboxDir: string; relPath: string; displayName?: string; maxFileBytes?: number; mediaThresholdBytes?: number }): WorkerFileClassification`
    - `WorkerArtifactDelivery = { readonly mode: "media" | "file"; readonly relPath: string; readonly fileName: string; readonly key: string }`
    - `createWorkerSendFileTool(opts): SubagentTool`
  - `src/worker/send-message.ts`:
    - `WORKER_SEND_MESSAGE_MAX = 3`
    - `WORKER_SEND_MESSAGE_MAX_CHARS = 200`
    - `WorkerDirectMessageDelivery = { readonly text: string; readonly mentions?: readonly string[]; readonly key: string }`
    - `createWorkerSendMessageTool(opts: { jobId: string; isGroup: boolean; senderId?: string; specs: readonly AgentToolSpec[]; messages: Record<string, string>; verifiedUrls: ReadonlySet<string>; extraSecrets?: readonly string[]; deliver: (item: WorkerDirectMessageDelivery) => Promise<void> | void; maxMessagesPerTurn?: number; maxChars?: number }): SubagentTool`

- [ ] **Step 1: 新增 `agents/worker/tools.json` Schema、`prompt/messages/subagents.jsonc` 文案与 `agents/worker/system.md` 指引**

1. `agents/worker/tools.json` 追加两个工具 Schema：
   - `send_message`：向当前会话发送一句简短纯文本通知（如开工接手通知或进度同步，≤ 200 字）；宿主会自动按机械规则 `@` 派活人，正文无需手写 `@昵称`；最终完整 Markdown 结论请直接作为最后回复正文输出，不要塞进 `send_message`。参数：`{ text: string }`（`required: ["text"]`, `additionalProperties: false`）。
   - `send_file`：直接向当前会话发送当前会话沙盒内的产物文件；严格小于 6 MiB 的合法图片/动图（PNG/JPEG/GIF/WebP）自动按媒体发送，其他所有文件（≥ 6 MiB 大图/动图、视频、音频、文档、代码、压缩包、无后缀文件等）自动按文件发送。参数：`{ path: string, name?: string }`（`required: ["path"]`, `additionalProperties: false`）。
2. `prompt/messages/subagents.jsonc` 的 `worker_receipts` 分组追加单行文案：
   - `worker_send_file_sent_media`: `"已按媒体直接发送到当前会话：{{path}}（{{size}}）"`
   - `worker_send_file_sent_file`: `"已按文件直接发送到当前会话：{{path}}（文件名：{{name}}，{{size}}）"`
   - `worker_send_file_dup`: `"该文件本轮已发送，未重复发送：{{path}}"`
   - `worker_send_file_already_drawn`: `"该图片已由画图工具直接发送，未重复发送：{{path}}"`
   - `worker_send_file_limit`: `"本轮最多直接发送 {{max}} 个文件，已达上限。"`
   - `worker_send_file_err_bad_path`: `"路径不合法（须为当前会话沙盒内的相对路径）：{{path}}"`
   - `worker_send_file_err_forbidden_dir`: `"该目录属于禁止外发禁区（browser / meme-inbox / memes / personas）：{{path}}"`
   - `worker_send_file_err_outside`: `"路径越界或包含符号链接，已拦截：{{path}}"`
   - `worker_send_file_err_missing`: `"文件不存在或不是普通文件：{{path}}"`
   - `worker_send_file_err_empty`: `"文件为空（0 字节），无法发送：{{path}}"`
   - `worker_send_file_err_too_large`: `"文件超过大小上限（{{detail}}），无法发送：{{path}}"`
   - `worker_send_file_err_bad_name`: `"展示文件名不合法（禁止路径分隔符、.. 或控制字符，且不超过 120 字）：{{detail}}"`
   - `worker_send_file_err_send_failed`: `"文件发送失败：{{error}}"`
   - `worker_send_message_sent`: `"通知消息已发送。"`
   - `worker_send_message_empty`: `"消息正文为空，未发送。"`
   - `worker_send_message_too_long`: `"通知消息超过 {{max}} 字上限，请精简；长篇最终结果请直接作为最终正文输出由宿主渲染为卡片。"`
   - `worker_send_message_limit`: `"本轮最多发送 {{max}} 条通知消息，已达上限。"`
   - `worker_send_message_failed`: `"通知消息发送失败：{{error}}"`
   - `worker_task_empty`: `"任务已执行结束，但未产出可发送的结论或文件。"`
3. `agents/worker/system.md` 更新执行与交付规则：
   - 若工具表包含 `send_message`（直出模式）：开工第一步必须先调用 `send_message` 发一句简短纯文本通知对方已接手开始干活（宿主会自动 `@` 派活人，正文不要手写 `@昵称`）；完成后直接输出最终 Markdown 结果正文，宿主会自动渲染为图片卡片直发（不要把长结论放进 `send_message`）。
   - 沙盒内产出的任何需交付给会话的成品（图片/动图/视频/文档/代码/压缩包等），调用 `send_file` 直接发送（< 6 MiB 合法图片/动图按媒体发，其余一律按文件发）；仅发送最终成品，不要发送 `_frame0.png` 等调试中间图；`generate_image` 与 `eh_browse` 导出的成品由宿主自动发群，无需再调 `send_file`。

- [ ] **Step 2: 编写 failing tests `test/worker-send-file.test.ts` 与 `test/worker-send-message.test.ts`**

1. `test/worker-send-file.test.ts`：覆盖 Review Focus 第 1、2、3 项（`mediaThreshold - 1` 走 `media`、`mediaThreshold` 整走 `file`、默认常量等于 `6 * 1024 * 1024`、伪 `.png` 降级 `file`、`.mp4`/`.py`/`.pdf`/无后缀走 `file` 与自定义 `name`、前导 `./` 规范化、所有禁区与越界与软链与空文件与超限与非法 `name` 拒绝且 `deliver` 零调用、重复调用去重、`drawDeliveredPaths` 跳过、第 7 次上限拦截）。
2. `test/worker-send-message.test.ts`：覆盖 Review Focus 第 3 项（群聊数字 `senderId` 机械附 `mentions: [senderId]`、私聊或非数字 `senderId` 不附 `mentions`、空文本/空白被拒、> 200 字被拒、连续发 3 条成功第 4 条被限流拦截、正文未核验外链被 `filterUnverifiedUrls` 清除、密钥被 `redactText` 脱敏、下游 `deliver` 抛错返回 `isError: true`）。

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test test/worker-send-file.test.ts test/worker-send-message.test.ts`
Expected: FAIL（两模块尚不存在）

- [ ] **Step 4: 实现 `src/worker/send-file.ts` 与 `src/worker/send-message.ts`**

- `src/worker/send-file.ts`：按 Interfaces 精确实现路径规范化（去前导 `./`）、词法+realpath 双侧禁区（`browser`/`meme-inbox`/`memes`/`personas`）、`fenceReadablePath` 软链防护、`statSync` 非空与上限检查、`size < mediaThresholdBytes && validateMedia === null` 分流、单轮上限与幂等去重；全部文案经 `renderPromptMessage`。
- `src/worker/send-message.ts`：按 Interfaces 精确实现文本清洗（先 `redactText` 再 `filterUnverifiedUrls` 再 trim）、字数检查（`Array.from(text).length > maxChars`）、单轮上限、群聊纯数字 `senderId` 机械拼 `mentions: [senderId]`；全部文案经 `renderPromptMessage`。

- [ ] **Step 5: 运行测试与 prompt / literal-guard 校验确认通过**

Run: `node --test test/worker-send-file.test.ts test/worker-send-message.test.ts test/no-embedded-prompts.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git1 add src/worker/send-file.ts src/worker/send-message.ts agents/worker/tools.json agents/worker/system.md prompt/messages/subagents.jsonc test/worker-send-file.test.ts test/worker-send-message.test.ts
git1 commit -m "feat(worker): 新增通用 send_file 与直出 send_message 工具"
```

---

### Task 3: 接入 Worker 权限、宿主直出管线与全工具装配

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/worker/types.ts`
- Modify: `src/worker/policy.ts`
- Modify: `src/worker/read-link-kernel.ts`
- Modify: `src/worker/tools.ts`
- Modify: `src/worker/host.ts`
- Modify: `src/app/worker-wiring.ts`
- Modify: `src/app/worker-wiring-tools.ts`
- Modify: `src/app/runtime.ts:255-275`
- Modify: `src/tools/dispatch/tool.ts:245-265`
- Test: `test/worker-direct-isolation.test.ts`（Create）；同步更新既有 `resolveWorkerPolicy` 整对象断言单测（若存在）

**Interfaces:**
- Consumes: `createWorkerSendFileTool`, `WorkerArtifactDelivery` from `src/worker/send-file.ts`; `createWorkerSendMessageTool`, `WorkerDirectMessageDelivery` from `src/worker/send-message.ts`; `deliverWorkerProducedMedia` from `src/worker/media-delivery.ts`
- Produces:
  - `WorkerCapabilityPolicy.sendFile: boolean`、`WorkerCapabilityPolicy.sendMessage: boolean`
  - `WorkerPolicyInput.sendFileAvailable?: boolean`、`WorkerPolicyInput.sendMessageAvailable?: boolean`
  - `ExecuteWorkerTurnInput.sendFileAvailable?: boolean`、`ExecuteWorkerTurnResult.deliveredMediaPaths: readonly string[]`
  - `WorkerHostDeps.sandboxRoot?: string`

- [ ] **Step 1: 编写 failing integration test `test/worker-direct-isolation.test.ts`（宿主 `direct` 管线与权限隔离部分）**

覆盖：
1. `resolveWorkerPolicy`：群聊 / 主人私聊默认 `sendFile: true`，仅当 `sendMessageAvailable: true` 时 `sendMessage: true`；`sendFileAvailable: false` 时 `sendFile: false`；好友白名单仅开 `chatDrawEnabled` 时 `sendFile: false` 且 `sendMessage: false`。
2. `executeReadLinkAsync`：传入真实 `hostDeps` 时确认工具表不含 `send_file` 与 `send_message`。
3. `executeWorkerTurn`（`deliveryMode: "direct"`, `kind: "group"`, `senderId: "2928390812"`）：
   - Worker 依次调用 `send_message({ text: "收到，马上做鹈鹕蹬自行车" })` → `send_file({ path: "gen/pelican.gif" })` → `send_file({ path: "work/script.py", name: "pelican.py" })` → 输出 Markdown 最终文本；
   - 断言 `enqueueOutbox` 按序收到：① 纯文本通知带 `mentions: ["2928390812"]`、② `media: "gen/pelican.gif"`、③ `file: "work/script.py", fileName: "pelican.py"`、④ `renderMarkdownCard` 产出的图片卡片带 `mentions: ["2928390812"]`；
   - 断言上述所有出站项均**不含** `recordTranscript: true`；
   - 断言 `renderMarkdownCard` 返回 `undefined` 或抛错时降级纯文本直发且带 `mentions: ["2928390812"]`；
   - 断言 Worker 失败时直发 `worker_task_failed` 且带 `mentions: ["2928390812"]`；
   - 断言 `status === "ok"` 且 `rawText` 为空且未发过消息/文件时发 `worker_task_empty` 兜底（若已发过文件或消息则不发空卡片）；
   - 断言若 `mediaPaths` 含工具未手动 `send_file` 的截图（如 `screenshot_messages`）由 `direct` 模式兜底发群，而已被 `send_file`（无论按 `media` 还是 `file` 模式）或 `draw` 发过的路径不重复发；
   - 断言 `ehFiles` 中已被 `send_file` 发出的路径不经 `deliverEhFiles` 重复发送；
   - 断言 `chatSandboxRoot` 解析失败返回 `undefined` 时严格 fail-closed（不挂载 `send_file`，不回退全局 `mediaRoot`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/worker-direct-isolation.test.ts`
Expected: FAIL

- [ ] **Step 3: 最小化接入权限、宿主与装配**

1. `src/worker/types.ts` & `src/worker/policy.ts`：
   - 新增 `sendFile` / `sendMessage` 权限字段、`sendFileAvailable` / `sendMessageAvailable` 输入字段、`deliveredMediaPaths` 返回字段、`WorkerHostDeps.sandboxRoot` 及 `buildToolset` 的 `deliverArtifact` / `sendMessage` 回调参数。
   - `resolveWorkerPolicy`：好友仅聊图分支 `sendFile: false, sendMessage: false`；其余分支 `sendFile: input.sendFileAvailable !== false`，`sendMessage: input.sendMessageAvailable === true`。
2. `src/worker/read-link-kernel.ts`：传 `sendFileAvailable: false`。
3. `src/worker/host.ts`：
   - 调用 `resolveWorkerPolicy` 时传 `sendFileAvailable: input.sendFileAvailable`、`sendMessageAvailable: input.deliveryMode === "direct"`。
   - 构造 `deliverArtifact` 与 `sendMessage` 回调经 `deps.enqueueOutbox` 直发：`direct` 模式不传 `recordTranscript`（绝不为 `true`），`inject` 模式 `send_file` 传 `recordTranscript: true`。
   - `ehFiles` 交付前先过滤掉已在 `built.deliveredFilePaths` 中规范化匹配的相对路径（防 `eh_browse` + `send_file` 双发），仅对未发过的走 `deliverEhFiles`。
   - `direct` 模式任务结束时：
     - 若 `sandboxDir = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot ?? ""), input.chatKey)` 存在，用 `deliverWorkerProducedMedia` 兜底发送尚未发出的 `mediaPaths`（去重集合为 `new Set([...drawDeliveredPaths, ...deliveredMediaPaths, ...deliveredFilePaths])`，`sandboxDir` 缺失时严格跳过、绝不回退全局 `mediaRoot`）；
     - 计算群聊机械 `mentions`：`input.kind === "group" && input.senderId && /^\d+$/.test(input.senderId) ? [input.senderId] : undefined`；
     - Markdown 卡片 / 降级纯文本 / `worker_task_failed` 均附带该 `mentions`（且绝不传 `recordTranscript: true`）；当 `runRes.status === "ok"` 且 `rawText.trim()` 为空且本轮 `deliveredMediaPaths.size === 0 && deliveredFilePaths.size === 0 && sentMessageCount === 0` 时，直发 `worker_task_empty` 兜底防静默；当 `runRes.status !== "ok"`（含 `aborted` 或无 `error`）时统一以 `runRes.error || runRes.status` 直发 `worker_task_failed` 防静默。
   - 归并 `deliveredMediaPaths` 与 `deliveredFilePaths` 到返回值。
4. `src/worker/tools.ts`、`src/app/worker-wiring.ts`、`src/app/worker-wiring-tools.ts`、`src/app/runtime.ts`、`src/tools/dispatch/tool.ts`：
   - `runtime.ts` 注入 `sandboxRoot: state.config.sandboxRoot`。
   - `worker-wiring.ts` 透传 `sandboxRoot`、`mediaRoot`、`extraSecrets`、`deliverArtifact`、`sendMessage` 及 `deliveredMediaPaths` / `deliveredFilePaths`。
   - `src/worker/tools.ts` 的 `BuildWorkerToolsetInput` 支持注入共享 `verifiedUrls?: Set<string>`、`deliveredMediaPaths?: Set<string>`、`deliveredFilePaths?: Set<string>`（与已有 `drawDeliveredPaths` 一致），供 `worker-wiring-tools.ts` 在构造 `send_message` / `send_file` 工具时共享同一份实时集合。
   - `worker-wiring-tools.ts`：仅当 `policy.sendFile && deps.deliverArtifact` 且 `chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, effectiveMediaRoot), input.chatKey)` 返回非空 `sandboxDir` 时挂载 `createWorkerSendFileTool`（缺失 `sandboxDir` 严格 fail-closed 不挂载、绝不回退 `effectiveMediaRoot`）；按 `policy.sendMessage && deps.sendMessage` 挂载 `createWorkerSendMessageTool`（共享同一份 `verifiedUrls`，初始预置 `extractLinks(input.task)`，并透传 `extraSecrets`）。
   - `dispatch/tool.ts` 将 `outcome.deliveredMediaPaths` 并入 `drawDeliveredPaths`（与已有“已直接发图”语义对齐）并保持 `deliveredFilePaths: outcome.deliveredFilePaths`（不把图片误标成文件）。

- [ ] **Step 4: 运行受影响单测与类型检查确认通过**

Run: `node --test test/worker-direct-isolation.test.ts test/worker-*.test.ts test/commands-worker*.test.ts test/read-link*.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/worker/ src/app/worker-wiring*.ts src/app/runtime.ts src/tools/dispatch/tool.ts test/worker-direct-isolation.test.ts test/worker-*.test.ts
git1 commit -m "feat(worker): 接入直出通知、通用文件发送与卡片交付管线"
```

---

### Task 4: 群聊 Router → Worker 彻底脱离 Speaker（抽离 `router-worker-dispatch.ts` + 改走 `direct` + `settle("none")`）

**Depends on:** `Task 3`

**Files:**
- Create: `src/app/router-worker-dispatch.ts`
- Modify: `src/app/rounds.ts:1495-1595`
- Modify: `test/worker-direct-isolation.test.ts`（追加 Router → Worker 隔离验收用例）
- Modify: 受影响的既有 Router/rounds 单测（如 `test/group-direct-round.test.ts` 中若断言旧的 `inject` 回注行为）

**Interfaces:**
- Consumes: `executeWorkerTurn` (`deliveryMode: "direct"`), `AsyncJobHandle.settle(outcome, "none")`
- Produces:
  - `createRouterWorkerHandlers(deps)` in `src/app/router-worker-dispatch.ts`，返回 `{ dispatchWorker, onWorkerResult }`
  - 群聊 Router 派活（`req.messages.length > 0`）走 `deliveryMode: "direct"`，结束调 `handle.settle({ ..., usage: [] }, "none")`，Speaker 零回注；
  - 群聊安静主动暖场 `handleFreeBrowse`（`req.messages.length === 0`）保持 `deliveryMode: "inject"` 回注 Speaker 闲聊。

- [ ] **Step 1: 在 `test/worker-direct-isolation.test.ts` 追加 Router → Worker 零 Speaker 回注与异常防静默 failing tests**

测试要点：
- 模拟群聊 Router 判 `worker`（有派活人 `origin` 且消息带 `ChannelImage[]`），验证 `executeWorkerTurn` 收到 `deliveryMode: "direct"`、`senderId` 为派活人 QQ 号、`roundMediaRefs` 正确映射 `ChannelImage.ref`；
- 验证结束后 `handle.settle` 被以 `usage: []` 与 `"none"` 调用（不向 Speaker 队列入队任何 `fish.subagent_result`）；
- 验证 `dispatchWorker` 提前抛异常时 `onWorkerResult` 经 `enqueueOutbox` 直发 `worker_task_failed`（附机械 `@` 派活人、无 `recordTranscript: true`）并仍 `settle(..., "none")` 释槽；
- 验证群聊安静主动暖场（`messages: []`）仍保持 `deliveryMode: "inject"` 并回注 Speaker。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/worker-direct-isolation.test.ts`
Expected: FAIL

- [ ] **Step 3: 创建 `src/app/router-worker-dispatch.ts` 并精简 `src/app/rounds.ts`（确保 `rounds.ts` 净减 LOC 显著低于 1782）**

1. 新建 `src/app/router-worker-dispatch.ts`（≤ 150 LOC），实现 `createRouterWorkerHandlers(deps)`：
   - `dispatchWorker(req)`：
     - `const isDirectRouterTask = req.messages.length > 0;`
     - 从 `req.messages` 提取 `roundMediaRefs`：映射 `(img) => (typeof img === "string" ? img : img.ref)` 并去重过滤空串；
     - `executeWorkerTurn` 传 `deliveryMode: isDirectRouterTask ? "direct" : "inject"`；
     - `isDirectRouterTask === true`：开工通知、产物、Markdown 卡片与失败回执已由 `host.ts` 的 `direct` 管线发出，直接返回 `{ status, summary: "", verifiedUrls: outcome.verifiedUrls, mediaPaths: [], ...(outcome.error ? { error: outcome.error } : {}) }`；
     - `isDirectRouterTask === false`（`freeBrowse` 暖场）：当 `sandboxDir = chatSandboxRoot(config.sandboxRoot, req.chatKey)` 存在时跑 `deliverWorkerProducedMedia`（去重 `new Set([...outcome.drawDeliveredPaths, ...outcome.deliveredMediaPaths, ...outcome.deliveredFilePaths])`）并返回 `summary` 供 Speaker 闲聊。
   - `onWorkerResult(chatKey, result, originMessages)`：
     - 取出并删除 `routerWorkerHandles.get(chatKey)`；
     - 当 `originMessages.length > 0`（群聊 Router 派活直出模式）：若 `result.status === "failed"` 且本次是在 `executeWorkerTurn` 之外提前异常（可由 `result.error` 标明未出站或捕获外层错误），补发一条 `worker_task_failed`（附机械 `@` 派活人、绝不传 `recordTranscript: true`）；调用 `await handle.settle({ ..., usage: [] }, "none")` 仅释放槽位，**绝不触发 Speaker 回注**；
     - 当 `originMessages.length === 0`（`freeBrowse` 暖场）：维持原有 `handle.settle({ ..., usage: [] })` 回注给 Speaker。
2. 在 `src/app/rounds.ts` 中用 `const routerWorkerHandlers = createRouterWorkerHandlers(...)` 替换原 `1495-1595` 行的内联实现，核查 `wc -l src/app/rounds.ts` 显著低于 1782。

- [ ] **Step 4: 运行受影响单测与类型检查确认通过**

Run: `node --test test/worker-direct-isolation.test.ts test/group-direct-round.test.ts test/group-router*.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/app/router-worker-dispatch.ts src/app/rounds.ts test/worker-direct-isolation.test.ts
git1 commit -m "feat(router): 群聊路由工作器改直出模式并与发言层彻底隔离"
```

---

### Task 5: 全量校验与门禁验收

**Depends on:** `Task 4`

**Files:**
- Modify: 仅当门禁或既有单测暴露联动问题时做最小修复（如同步 `AGENTS.md` 若有契约描述需要更新）

- [ ] **Step 1: 跑 prompt 校验、AST 棘轮与架构/LOC 裁判**

Run: `npm run prompts && npm run verify:fast && npm run verify:harness`
Expected: 全部 exit 0，无 LOC 超限、无内嵌文案、无 schema/prompt 缺失。

- [ ] **Step 2: 跑全量单测**

Run: `npm test`
Expected: 全量单测 PASS（0 失败）。

- [ ] **Step 3: 检查 `git1 status` 与 `git1 diff --stat`**

确认仅包含计划内改动，无残留临时文件或未追踪草稿干扰。

---

## Stage ① 计划审查记录

- **Reviewer**：`pi-worker heavy`（`Kimi-K3.1-Pro`, `thinking=max`, `readOnly=true`, task `a872fdd2-1fbd-4958-a288-6621d5399419`）
- **已采纳并修订入计划的发现**：
  1. 修正 `fenceReadablePath` 导入源为 `src/tools/fs-shared.ts`；
  2. 明确 `chatSandboxRoot` 解析缺失时严格 fail-closed（不挂载 `send_file`，兜底发图不回退全局 `mediaRoot`）；
  3. 补齐 `direct` 模式防静默闭环（`rawText` 空且无任何出站发 `worker_task_empty`、`aborted`/`failed`/外层异常发 `worker_task_failed` 并机械 `@` 派活人）；
  4. 补齐 `ehFiles` 交付前对 `deliveredFilePaths` 的去重，及 `deliverWorkerProducedMedia` 对 `drawDeliveredPaths ∪ deliveredMediaPaths ∪ deliveredFilePaths` 的完整闭合去重；
  5. 抽离 `src/app/router-worker-dispatch.ts` 使 `src/app/rounds.ts` 净减 LOC 远离 1782 上限；
  6. 明确 `ChannelMessage.images` 为 `ChannelImage[]` 需映射 `.ref`；
  7. 保持私聊 `dispatch` 回注中 `deliveredMediaPaths` 与 `deliveredFilePaths` 语义分离（不把图片误标成文件），并保持 `rounds.ts` 的 `settle(..., "none")` 传 `usage: []` 避免与 `workerHostDeps.onUsage` 重复记账。
- **记录为已知边界 / 延期的项**：
  1. 超过 6 MiB 的超大 Markdown 卡片经 QQ 适配器转 `sendFileGroup` 时会丢失 `@`（QQ 文件上传协议固有约束，不阻断送达，正常卡片远小于 6 MiB）；
  2. 既有私聊 `dispatch` 工具中 `host.onUsage` 与 `settle(outcome.usage)` 的历史双记问题属本需求之外的存量问题，不在本计划中顺带改动；
  3. `direct` 模式开工通知由 `send_message` 工具与 `agents/worker/system.md` 显式驱动，暂不叠加强制机械固定首句，避免模型调 `send_message` 时发重复两条开工通知。

