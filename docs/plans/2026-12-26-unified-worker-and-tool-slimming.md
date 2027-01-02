# 主鱼工具面瘦身、全能一次性二级 Worker 与命令精简实施计划（v2 · 已吸收 Carbon 审查与定案）

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将主鱼工具面从 15 工具（~17.7k 字）压减至 7–8 轻量工具（≤6.5k 字，含唯一派单口 `dispatch`），将 6 个割裂二级子代理收拢为**全一次性（One-Shot）全能二级 Worker**（复用 `TOOL.md` 两层结构 + 仅 3 份真跨工具领域 SOP `meme`/`eh`/`download` + 唯一 `read_guide` + 黑盒 `browser_browse`/`generate_image`），并完成命令面精简（`/do` 取代 `/coding`、保留 `/download` 与 `/eh`、砍 `/开看图`/`/关看图`/`/记忆`/`/coding new`、优化 `/人格` 模糊/序号切换）。

**Architecture:** 显式架构严格保持两级——「主鱼（社交前脑）+ 全能一次性二级 Worker（后台手脚）」，无显式三级编排层、无多轮历史状态机（彻底移除 `CodingSessionStore` 与跨轮 `epoch`，接续依赖引用消息 + 同群持久化 `<chatDir>/` 沙盒文件）。Worker 工具列表在单次运行内保持静态且在回合入口冻结 `currentDate` 以 100% 命中前缀缓存；高噪声网页浏览与 ComfyUI/远程画图闭环封装为黑盒工具（内部延续各自 `browser` / `drawer` 角色与重型规范）；好友私聊 `/chat-draw` 保留 10s 本地无审查极速直通分支不走云端 Worker。

**Tech Stack:** TypeScript (Node.js v26 native TS / ESM)、`@earendil-works/pi-ai`、`@earendil-works/pi-durable`、node:test、existing `sandbox` / `browser` / `renderer` / `aria2` sidecars。

**Spec:** 对话定案（2026-12-26）、Carbon 独立审查反馈（Swarm `#25`）与 [AGENTS.md](file:///Users/leshi.zhy/yugang/AGENTS.md)。

## Global Constraints

- **显式两级、全一次性（One-Shot）**：主鱼 `dispatch` 与人类 `/do` 每次均以空白历史（`history: []`）启动，彻底消除跨人/跨权限历史串读与 `epoch` 竞态；接续靠引用消息（含图片）+ `<chatDir>/` 持久化沙盒文件。
- **所有路径唯一派生自 `src/paths.ts`**：`AGENTS_ROOT` / `PROMPT_ROOT` / `DATA_HOME` / `REPO_ROOT`。
- **模型可见文案三来源红线**：`prompt/` 仅纯 Markdown（禁 `.json`）；`agents/worker/` 允许 `system.md` + `tools.json`（存放非 `src/tools/` 内部工具 Schema，符合 `AGENTS.md §2`）；3 份跨工具领域 SOP 直接复用并精炼 `agents/{meme-ingest,eh,download}/system.md`，不造平行重复文档；`src/` 严禁内嵌提示词或工具说明；改动后必过 `npm run prompts`（含 `src/prompt/index.ts`、`scripts/prompts.ts`、`scripts/referee/slots/04-prompts.ts` 与死文案扫描）。
- **安全与隔离不变量零退化**：
  - `src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest` 必须显式包含 `name === "dispatch"`（防止 `action: "list"` 回显未核验 URL 洗白进 `seen-links`）；
  - `sandbox` sidecar 保持零出网 + Landlock 锁死 `<chatDir>/`；
  - `verifiedUrls` 白名单只收 `search` / `bili_search` / `x_search` / `browser_browse` 显式核验的非 EH http(s) URL；`blackbox-browser.ts` 强制传入 `blockedUrl: isEhDomainUrl`，`tools.ts` 全局过滤 `!isEhDomainUrl`，绝不从沙盒、`eh_browse`、`magnet_download` / `http_download` 采集外链；
  - 细粒度权限策略 `WorkerCapabilityPolicy`：
    - `download` 仅 `isMaster === true && aria2Configured === true`，`aria2Secret` 自动并入 `extraSecrets`，单回合提交上限 10；
    - `meme` 拆分为 `memeRead`、`memeAdd`（非主人受本轮冻结 `allowedMediaRefs` 交集约束）与 `memeMasterManage`（`meme_remove` / `meme_inbox_scan` 仅主人）；
    - `eh` 由宿主注入的 `ehGroups` + `isMaster` 判定；
    - 好友私聊 `chatDrawFastOnly === true` 时在 `dispatch` 入口直接走原 10s 本地无审查 `runChatDrawFastPath`（同步 `await` GPU 串行保护，绝不走云端 Worker）；
  - 画图防重红线：单回合内固定唯一 `drawScopeId` 透传给画图内核，并经 `isDrawScopeUncertain(conversationId, drawScopeId)` 机械拦截二次 POST；
  - 直通 `/do`、`/eh`、`/download` 所有回执经 `fish.enqueue` 出站、**绝不**传 `recordTranscript: true`；
  - 命令拦截顺序严格保持 `/draw` → `/截图` → `/eh` → `/avscan` → `/do` → `/help` → `/chat-draw` → 好友私聊自控 → 非主人静默 → 主人命令（含 `/download`、`/draw-direct`、`/meta`、`/关注`、`/人格`、`/new`、`/压缩`），`/do` 首个 `await` 前同步依次 `scrubRecentMessage` + 原子抢锁；
  - 模型角色防撞名：保持 `SUBAGENT_ROLE_FALLBACK_CHAIN.worker` 专供轻量 `meme-suggest` 不动；全能 Worker 独立按 `coding → research → worker → main` 解析候选链；黑盒 `generate_image` 用 `drawer`、`browser_browse` 用 `browser`。
- **裁判底盘 L0 红线（`evolve-referee`）**：
  - `src/commands/index.ts`（现 618/621 LOC）与 `src/app/runtime.ts`（现 549/600 LOC）严禁突破 `loc-ratchet`，新增接线逻辑必须下沉至独立模块（`src/commands/worker.ts`、`src/app/worker-wiring.ts`），使两文件净行数只降不升；
  - 绝不删除既有 `test/*.test.ts` 文件，绝不减少任意既有测试文件的 `assert*(` 总数（防 `assertion-delta-drop` / `test-file-deleted` L0 失败）；
  - 涉及 `protected_globs`（`test/tools.test.ts`、`AGENTS.md`）按 `evolve-referee` 流程显式传 `YUGANG_ALLOW_PROTECTED_EDIT=1` 验收并在提交说明登记原因。
- **线上与本地测试边界**：不动线上配置与部署；后续全部离线回放验证使用 `qwen-token-plan-cn/qwen3.8-flash`。

## Review Focus

1. **`dispatch(action="list")` 外链防洗白**：主鱼 `dispatch({ task: "查 https://evil.example/x" })` 后调用 `dispatch({ action: "list" })`，因 `skipsSeenLinkHarvest` 豁免 `"dispatch"`，回执中 `job.brief` 里的未核验 URL 绝不进入本轮 `seen-links`。（测试钉死在 **Task 4**）
2. **细粒度权限与好友私聊 `/chat-draw` 隔离**：非主人群友诱导调 `magnet_download` / `meme_remove` / `meme_inbox_scan` / 越界 `meme_add` / 非白名单 `eh_browse` 全部在工具面裁剪 + 执行层二次拒绝；好友私聊仅在 `/chat-draw` 开启时走本地 `runChatDrawFastPath`，绝不触达云端 Worker。（测试钉死在 **Task 1**、**Task 2**、**Task 4**）
3. **跨工具组合防外链洗白 + 密钥脱敏 + 画图禁重**：同回合串联 `search` + `eh_browse` + `browser_browse` + `http_download` + `bash` + `generate_image`，验证 `browser_browse` 拒访 EH 域、`verifiedUrls` 只留 `search` 非 EH URL、`aria2Secret` 零泄露、首调 `generate_image` 超时/5xx 后同回合二调凭固定 `drawScopeId` + `isDrawScopeUncertain` 硬拒二次 POST。（测试钉死在 **Task 2**、**Task 3**）
4. **脱离 `pi-durable` 的内核执行与完整交付通道**：在无 `ToolExecutionApi` / 无 `LiveDoc` 的异步 Worker 与 `/do` 中，串联 `recall_messages → screenshot_messages`、`remind` 建任务、`eh_browse(pack)` 直发加密 zip（`filePaths` + `filePasswords`）、沙盒图表渲染 Markdown 卡片、以及自主画图缩略图回注（`drawDeliveredPaths`）全部正常闭环。（测试钉死在 **Task 2**、**Task 3**、**Task 4**）
5. **单飞锁零自锁、缓存字节稳定与 `/人格` 模糊切换**：`/do` 入口同步抢锁后透传 `lockAcquired: true` 绝不自锁，abort 看门狗超时必释锁；Worker 多步循环内 `systemPrompt`（含冻结 `currentDate`）与 `tools` 声明字节级一致；`/人格` 支持无空格/序号/大小写不敏感/唯一前缀子串匹配与歧义提示。（测试钉死在 **Task 3**、**Task 5**、**Task 6**）

---

## File Structure

### 新增文件
- `agents/worker/system.md` — 全能一次性 Worker 主系统提示词（≤2,000 字，含 3 行领域 SOP 索引与组合/安全规范，支持 `{{currentDate}}` 冻结）
- `agents/worker/tools.json` — 非工具包内部工具 Schema（`read_guide`、`browser_browse`、`generate_image`、`saucenao`、`meme_search`/`list`/`inbox_scan`/`update`/`remove`、`magnet_download`、`http_download`）
- `src/worker/types.ts` — 统一类型契约（`WorkerCapabilityPolicy`、`WorkerGuideTopic`、`WorkerDeliveryMode`、`WorkerRunInput`、`WorkerRunResult`、`WorkerHostDeps`）
- `src/worker/policy.ts` — 细粒度权限策略解析 `resolveWorkerPolicy`（含 `ehGroups`、`allowedMediaRefs`、`memeMasterManage`、`download`、`chatDrawFastOnly`）
- `src/worker/guides.ts` — 统一按需文档读取 `createReadGuideTool`（3 份跨工具领域 SOP 复用 `agents/{meme-ingest,eh,download}/system.md` + 任意已授权工具 `TOOL.md` 正文 `guide`）
- `src/worker/kernels.ts` — 脱离 `ToolExecutionApi` 的薄内核适配：`execRemindKernel`、`execRecallKernel`、`execScreenshotKernel`（共享回合级 `recalledMessageIds: Set<string>` 与冻结 `triggerSnapshot`）
- `src/worker/blackbox-browser.ts` — `browser_browse` 黑盒封装（强制 `blockedUrl: isEhDomainUrl`）
- `src/worker/blackbox-draw.ts` — `generate_image` 黑盒封装（固定 `drawScopeId` + `isDrawScopeUncertain` 机械禁重 + `drawDeliveredPaths` 标记）
- `src/worker/tools.ts` — 静态工具装配（只送 `frontmatter.description` + `schema.json`）、`read_guide` 轻门禁、`verifiedUrls` 来源与 `!isEhDomainUrl` 隔离、`VideoPoolDoc` 快照去重与 `slang_lookup → search` 反哺闭环
- `src/worker/runner.ts` — 全一次性缓存稳定运行器（无 `history`、冻结 `currentDate`、`coding → research → worker → main` 候选链、首段早发、未核验外链过滤与 `aria2Secret` 脱敏）
- `src/worker/host.ts` — 双入口共享执行宿主（`lockAcquired` 令牌防自锁、abort 强释锁看门狗、卡片/纯文本/`deliverEhJobFiles` 直发与异步回注）
- `src/app/worker-wiring.ts` — 独立装配模块（从 `src/app/runtime.ts` 抽离，守住 `runtime.ts` 600 LOC 棘轮）
- `src/tools/dispatch/{TOOL.md,schema.json,tool.ts}` — 主鱼唯一派单与管控工具（`action: "run" | "list" | "cancel"` + 好友私聊 `/chat-draw` 极速直通分支）
- `src/commands/worker.ts` — 人类直通 `/do` 命令处理器（全一次性、同步抢锁、零 `recordTranscript`）
- `docs/decisions/2026-12-26-unified-worker-and-tool-slimming.md` — 架构决策文档（ADR）

### 修改文件
- `src/tools/draw/tool.ts` — 导出 `isDrawScopeUncertain(conversationId, scopeId)` 供黑盒防重机械锁定
- `src/tools/remind/tool.ts`、`src/tools/recall_messages/tool.ts`、`src/tools/screenshot_messages/tool.ts` — 抽离核心执行函数供 `src/worker/kernels.ts` 复用（原 `tool.ts` 保留四件套合规校验）
- `src/fish/tool-surface.ts` — `skipsSeenLinkHarvest` 加入 `name === "dispatch"`；接线 `workerHost` / `ehGroups`
- `src/tools/types.ts`、`src/fish/types.ts`、`src/app/boot.ts`、`src/inbound/pipeline.ts` — 注入 `workerHost` 与 `ehGroups` 契约，清理 `toolTimeoutOverrides` 旧键
- `src/app/async-jobs.ts` — 用 `outcome.drawDeliveredPaths` 替代硬编码 `job.kind === "draw"`，并将 `worker` 单群并发槽设为 2（避免 1 秒 `remind`/`recall` 被长任务阻塞）
- `src/tools/loader.ts`、`src/tools/catalog.ts` — 注册 `dispatch`，将 `remind`/`screenshot_messages`/`recall_messages` 移入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`，移除旧 5 个薄派单/管控包，保留空 `GROUP_ONLY_TOOL_NAMES` 导出
- `src/tools/{video,look,say_words,say_voice}/TOOL.md` — 压缩冗余 `guide`，群聊工具总字数 ≤6,500 字
- `src/prompt/index.ts`、`scripts/prompts.ts`、`scripts/referee/slots/04-prompts.ts` — 纳入 `agents/worker/{system.md,tools.json}` 校验
- `prompt/runtime.md`、`prompt/scenes/{group,private}.md`、`prompt/messages.md` — 更新 `dispatch` 与 `/do` / `/人格` 文案，清理旧 `dispatch_*` / `job_control` / `/开看图` / `/关看图` / `/记忆` / `/coding` 孤儿文案
- `src/commands/admin.ts`、`src/commands/help.ts`、`src/commands/index.ts` — 删 `/开看图`、`/关看图`、`/记忆`、`/coding`（连同 `src/coding/session-store.ts`），接入 `/do`，升级 `/人格` 支持无空格/序号/大小写不敏感/唯一前缀子串匹配（`index.ts` 净行数只减不增！）
- `src/app/runtime.ts`、`src/app/replay-tool-policy.ts`、`src/fish/prompt-inspect/inspect.ts`、`scripts/itbed/chatlog-replay.ts`、`scripts/itbed/scenarios-real/chat-draw*.json` — 对齐新工具面与 `/人格` 命令
- `test/{tools,prompts,prompt-inspect,coding-command,commands,commands-eh,dispatch-*}.test.ts` + 新增 `test/worker-*.test.ts`（严守不删测试文件、不降断言总数）

---

### Task 1: 权限策略、按需文档读取 `read_guide` 与 Prompt 校验接线

**Depends on:** `none`

**Files:**
- Create: `src/worker/types.ts`
- Create: `src/worker/policy.ts`
- Create: `src/worker/guides.ts`
- Create: `agents/worker/system.md`
- Create: `agents/worker/tools.json`
- Modify: `src/prompt/index.ts`（`AGENT_FILES` 加入 `worker`）
- Modify: `scripts/prompts.ts` & `scripts/referee/slots/04-prompts.ts`（如需同步目录清单）
- Test: `test/worker-policy-guides.test.ts`

**Interfaces:**
- Consumes: `AGENTS_ROOT` / `PROMPT_ROOT` (`src/paths.ts`), `loadToolManifests` (`src/tools/manifest.ts`), `loadAgentBundle` / `renderTemplate` (`src/prompt/index.ts`)
- Produces:
  - `export type WorkerGuideTopic = "meme" | "eh" | "download" | string;` (`src/worker/types.ts`)
  - `export interface WorkerCapabilityPolicy { readonly sandbox: boolean; readonly web: boolean; readonly download: boolean; readonly draw: boolean; readonly chatDrawFastOnly: boolean; readonly eh: boolean; readonly memeRead: boolean; readonly memeAdd: boolean; readonly memeMasterManage: boolean; readonly allowedMediaRefs: ReadonlySet<string>; readonly remind: boolean; readonly screenshot: boolean; readonly recall: boolean; }` (`src/worker/types.ts`)
  - `export function resolveWorkerPolicy(input: WorkerPolicyInput): WorkerCapabilityPolicy | undefined` (`src/worker/policy.ts`)
  - `export function createReadGuideTool(opts: ReadGuideToolOptions): SubagentTool` (`src/worker/guides.ts`)

- [ ] **Step 1: Write the failing test in `test/worker-policy-guides.test.ts`**

```ts
test("resolveWorkerPolicy enforces fine-grained download, meme master/mediaRef, ehGroups, and friend-private chatDrawFastOnly", () => {
  const friendOff = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: false, aria2Configured: true });
  assert.equal(friendOff, undefined);
  const friendOn = resolveWorkerPolicy({ kind: "private", isMaster: false, isFriendPrivate: true, chatDrawEnabled: true, aria2Configured: true });
  assert.equal(friendOn?.chatDrawFastOnly, true);
  assert.equal(friendOn?.sandbox, false);
  assert.equal(friendOn?.download, false);

  const member = resolveWorkerPolicy({
    kind: "group", groupId: "10001", isMaster: false, ehGroups: new Set(["99999"]),
    gifAutoCollect: true, roundMediaRefs: ["inbound/a.gif"], aria2Configured: true,
  });
  assert.equal(member?.download, false);
  assert.equal(member?.eh, false);
  assert.equal(member?.memeMasterManage, false);
  assert.equal(member?.memeAdd, true);
  assert.deepEqual([...member!.allowedMediaRefs], ["inbound/a.gif"]);
});

test("createReadGuideTool reads 3 domain SOPs (reusing agents/{meme-ingest,eh,download}/system.md) and TOOL.md guide bodies fail-closed", async () => {
  // 未授权 topic 返回 { isError: true, text: "guide_not_allowed" }
  // 授权 "meme" 返回含 meme-tags 词表的 SOP；授权 "remind" 返回 src/tools/remind/TOOL.md 的 guide 正文
  // agents/worker/system.md 不含 draw-model-guides 或 meme-tags 冗余内容，字数 <= 2000
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/worker-policy-guides.test.ts`
Expected: FAIL with module not found `../src/worker/policy.ts`

- [ ] **Step 3: Implement `src/worker/{types,policy,guides}.ts`, `agents/worker/{system.md,tools.json}` and wire `src/prompt/index.ts`**

- `agents/worker/system.md` 严格 ≤2,000 字：含 `{{currentDate}}`、组合工作流、安全红线与 3 行领域 SOP 索引（`meme` / `eh` / `download`）+ `read_guide` 提示；`agents/worker/tools.json` 存放全部非工具包内部 Schema（含 `read_guide`、`browser_browse`、`generate_image` 等）。
- `createReadGuideTool` 统一读取：① `"meme"` / `"eh"` / `"download"` 直接加载现有 `agents/{meme-ingest,eh,download}/system.md`（`"meme"` 附带 `prompt/meme-tags.md`）；② 任意已授权工具名直接读取对应 `ToolManifest.guide` 正文；记录 `loadedGuides: Set<string>`。

- [ ] **Step 4: Run test & prompt check**

Run: `node --test test/worker-policy-guides.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/worker/types.ts src/worker/policy.ts src/worker/guides.ts agents/worker/ src/prompt/index.ts scripts/prompts.ts scripts/referee/slots/04-prompts.ts test/worker-policy-guides.test.ts
git1 commit -m "feat(worker): 新增细粒度权限策略与复用双层文档的按需指南工具"
```

---

### Task 2: 无 `ToolExecutionApi` 内核抽离、黑盒工具（`browser_browse` / `generate_image`）与工具集装配

**Depends on:** `Task 1`

**Files:**
- Modify: `src/tools/draw/tool.ts`（导出 `isDrawScopeUncertain(conversationId, scopeId)`）
- Modify: `src/tools/remind/tool.ts`、`src/tools/recall_messages/tool.ts`、`src/tools/screenshot_messages/tool.ts`（导出脱离 `ToolExecutionApi` 的内核函数）
- Create: `src/worker/kernels.ts`
- Create: `src/worker/blackbox-browser.ts`
- Create: `src/worker/blackbox-draw.ts`
- Create: `src/worker/tools.ts`
- Test: `test/worker-tools.test.ts`

**Interfaces:**
- Consumes: `WorkerCapabilityPolicy`, `createReadGuideTool` (`Task 1`); `createBaseSandboxTools` (`src/subagents/sandbox-base.ts`); `runDrawSubagent` (`src/subagents/draw/index.ts`); `createDownloadSubagentTools` (`src/subagents/download/tools.ts`); `createResearchSubagentTools` (`src/subagents/research/tools.ts`); `createEhSubagentTools` (`src/subagents/eh/tools.ts`); `createMemeManagerTools` (`src/subagents/meme-ingest/tools.ts`)
- Produces:
  - `export function isDrawScopeUncertain(conversationId: string, scopeId: string): boolean` (`src/tools/draw/tool.ts`)
  - `export function buildWorkerToolset(input: BuildWorkerToolsetInput): WorkerToolset`（产出 `{ tools, loadedGuides, verifiedUrls, mediaPaths, drawDeliveredPaths, ehFiles, ehPasswords }`）(`src/worker/tools.ts`)

- [ ] **Step 1: Write the failing test in `test/worker-tools.test.ts`**

覆盖 Review Focus #2、#3、#4：
```ts
test("buildWorkerToolset strips unauthorized tools and enforces meme_add allowedMediaRefs & read_guide gate", async () => {
  // 非主人不含 magnet_download/http_download/meme_remove/meme_inbox_scan/eh_browse；
  // meme_add 传入不在 allowedMediaRefs 的图片被硬拒；
  // 未调 read_guide("eh"|"meme"|"download") 直接调对应领域工具返回引导错误
});

test("blackbox generate_image pins single drawScopeId per turn and hard-blocks retry when isDrawScopeUncertain is true", async () => {
  // 首调触发 ComfyUI onSubmitted 后超时 -> isDrawScopeUncertain(convId, drawScopeId) === true
  // 同回合二调 generate_image 直接返回 draw_uncertain_no_retry，底层 POST 严格 === 1
});

test("blackbox browser_browse blocks EH domains and verifiedUrls rejects EH/download/sandbox URLs", async () => {
  // browser_browse 传入 https://e-hentai.org/g/1/2 被 blockedUrl: isEhDomainUrl 拦截
  // 同回合 search + eh_browse + http_download + bash -> verifiedUrls 仅含 search 返回的非 EH URL
});

test("decoupled kernels execute recall_messages -> screenshot_messages and remind without ToolExecutionApi or LiveDoc", async () => {
  // 共享回合级 recalledMessageIds Set，先 recall 拿到 msgId 后 screenshot_messages 使用该 anchor 校验通过
  // execRemindKernel 通过注入的 snapshot/commit 创建定时任务成功
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/worker-tools.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/tools/draw/tool.ts` export, decoupled kernels in `src/worker/kernels.ts`, blackboxes & `src/worker/tools.ts`**

- `buildWorkerToolset` 挂工具时只把 **`manifest.description`（一句话摘要）+ `schema.json`** 暴露给模型（不拼厚 `guide`），跨步零变更；
- 保留 `VideoPoolDoc` 快照喂给 `bili_search` 去重，并在同一 `(conversationId, round: jobId)` 上接线 `onSlangLookupGap` 与 `onSearchSuccess` 保持梗百科缺口反哺闭环；
- 收集 `eh_browse(action="pack")` 产出的 `ehFiles` / `ehPasswords` 与 `generate_image` 产出的 `drawDeliveredPaths` 供宿主交付层使用。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/worker-tools.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/tool.ts src/tools/remind/tool.ts src/tools/recall_messages/tool.ts src/tools/screenshot_messages/tool.ts src/worker/kernels.ts src/worker/blackbox-browser.ts src/worker/blackbox-draw.ts src/worker/tools.ts test/worker-tools.test.ts
git1 commit -m "feat(worker): 抽离无状态内核并实现黑盒工具与防洗白工具装配"
```

---

### Task 3: 全一次性全能运行器、共享宿主与宿主类型桩接线

**Depends on:** `Task 2`

**Files:**
- Create: `src/worker/runner.ts`
- Create: `src/worker/host.ts`
- Create: `src/app/worker-wiring.ts`
- Modify: `src/tools/types.ts`、`src/fish/types.ts`、`src/app/boot.ts`、`src/inbound/pipeline.ts`（注入 `workerHost` 与 `ehGroups` 类型桩）
- Modify: `src/app/async-jobs.ts`（`drawDeliveredPaths` 替代 `job.kind === "draw"` 硬判断；`worker` 单群并发槽设为 2）
- Test: `test/worker-runner-host.test.ts`

**Interfaces:**
- Consumes: `buildWorkerToolset` (`Task 2`); `runWithModelFallback` (`src/model/fallback.ts`); `sanitizeSubagentSummary` (`src/external/sanitize.ts`); `deliverEhJobFiles` (`src/subagents/eh/outbound-files.ts`); `renderMarkdownCard` (`src/app/screenshot-wiring.ts`)
- Produces:
  - `export function runWorkerTurn(input: WorkerRunInput): Promise<WorkerRunResult>` (`src/worker/runner.ts`)
  - `export function tryAcquireWorkerLock(chatKey: string, inFlight?: Set<string>): boolean` / `releaseWorkerLock` (`src/worker/host.ts`)
  - `export function executeWorkerTurn(input: ExecuteWorkerTurnInput, deps: WorkerHostDeps): Promise<ExecuteWorkerTurnResult>` (`src/worker/host.ts`)
  - `export function createWorkerHostDeps(wiring: WorkerWiringInput): WorkerHostDeps` (`src/app/worker-wiring.ts`)

- [ ] **Step 1: Write the failing test in `test/worker-runner-host.test.ts`**

覆盖 Review Focus #3、#4、#5：
```ts
test("runWorkerTurn runs one-shot (no history), freezes currentDate, keeps systemPrompt & tools byte-identical across steps, and redacts aria2Secret", async () => {
  // 验证每步传给 streamSimple 的 systemPrompt 与 tools JSON 完全一致；
  // 即使跨零点 clock 推进，currentDate 保持入口冻结值；
  // 工具执行后上游报错严禁 failover；aria2Secret 在摘要与错误中零残留
});

test("executeWorkerTurn honors lockAcquired token (no self-deadlock), releases lock on abort watchdog, and delivers cards / EH zip / drawDeliveredPaths", async () => {
  // 1) 调用方已抢锁传 lockAcquired: true 时正常执行绝不判 busy；未传时内部抢锁，并发二调判 busy
  // 2) direct 模式直发首段/Markdown卡片/纯文本/EH压缩包，绝不传 recordTranscript: true
  // 3) inject 模式返回 <untrusted_subagent_result> + verifiedUrls + mediaPaths + drawDeliveredPaths（并在有内嵌沙盒图表时直发卡片）
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/worker-runner-host.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/worker/runner.ts`, `src/worker/host.ts`, `src/app/worker-wiring.ts` and update types/boot/async-jobs**

- 全能 Worker 模型候选链按 `coding → research → worker → main` 解析，**不修改** `SUBAGENT_ROLE_FALLBACK_CHAIN.worker`（保住 `meme-suggest` 轻量快速预判）。
- `src/app/async-jobs.ts` 改为读取 `outcome.drawDeliveredPaths` 决定缩略图回注与 `subagent_draw_delivered_frame` 渲染，不再硬编码 `job.kind === "draw"`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/worker-runner-host.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/worker/runner.ts src/worker/host.ts src/app/worker-wiring.ts src/tools/types.ts src/fish/types.ts src/app/boot.ts src/inbound/pipeline.ts src/app/async-jobs.ts test/worker-runner-host.test.ts
git1 commit -m "feat(worker): 实现一次性缓存稳定运行器、共享宿主与异步回注接线"
```

---

### Task 4: 主鱼唯一统一派单工具 `dispatch` 与 `skipsSeenLinkHarvest` 守卫

**Depends on:** `Task 3`

**Files:**
- Create: `src/tools/dispatch/TOOL.md`
- Create: `src/tools/dispatch/schema.json`
- Create: `src/tools/dispatch/tool.ts`
- Modify: `src/fish/tool-surface.ts:42-45`（`skipsSeenLinkHarvest` 加入 `name === "dispatch"`）
- Test: `test/dispatch-unified.test.ts`

**Interfaces:**
- Consumes: `resolveWorkerPolicy` (`Task 1`), `executeWorkerTurn`, `WorkerHostDeps` (`Task 3`), `runChatDrawFastPath` (`src/subagents/draw/dispatch-tool.ts`), `AsyncJobCoordinator` (`src/app/async-jobs.ts`)
- Produces:
  - `export function createDispatchTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration | undefined` (`src/tools/dispatch/tool.ts`)

- [ ] **Step 1: Write the failing test in `test/dispatch-unified.test.ts`**

覆盖 Review Focus #1、#2、#4：
```ts
test("skipsSeenLinkHarvest excludes 'dispatch' so action=list never launders untrusted job.brief URLs into seen-links", async () => {
  // dispatch({ task: "查 https://evil.example/phish" }) -> dispatch({ action: "list" })
  // assert seenLinks.has("https://evil.example/phish") === false
});

test("dispatch routes friend-private chatDrawFastOnly to local runChatDrawFastPath without invoking cloud worker", async () => {
  // assert runChatDrawFastPath called === 1, executeWorkerTurn called === 0
});

test("dispatch snapshots trigger, roundMediaRefs, and VideoPoolDoc synchronously before async worker enqueue and isolates list/cancel by session", async () => {
  // 验证 action=run|list|cancel 跨会话隔离与冻结上下文透传
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/dispatch-unified.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/tools/dispatch/{TOOL.md,schema.json,tool.ts}` and update `src/fish/tool-surface.ts`**

- `src/tools/dispatch/TOOL.md` 严格 ≤900 字：主鱼只需传自然语言 `task`（或 `action: "list" | "cancel"` + `jobId`），禁止替后台拆解工具步骤。
- 好友私聊且 `chatDrawFastOnly === true` 时同步 `await` 原 `runChatDrawFastPath` 保持 10s 本地生图与 GPU 串行保护；其余合法场景同步冻结 `triggerSnapshot`、`roundMediaRefs`、`VideoPoolDoc` 后入队 `AsyncJobCoordinator`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/dispatch-unified.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/dispatch/ src/fish/tool-surface.ts test/dispatch-unified.test.ts
git1 commit -m "feat(tools): 新增主鱼统一派单工具 dispatch 并补齐外链防洗白豁免"
```

---

### Task 5: 命令面精简（`/do` 取代 `/coding`、保留 `/download` & `/eh`、砍 3 类旧命令、优化 `/人格`）

**Depends on:** `Task 4`

**Files:**
- Create: `src/commands/worker.ts`（`/do` 直通处理，全一次性、无 `/coding new`）
- Create: `src/commands/persona-match.ts`（`/人格` 智能匹配：允许无空格、序号 `1..N`、大小写不敏感、唯一前缀/子串匹配、歧义候选提示）
- Modify: `src/commands/admin.ts`（接入 `persona-match.ts`，删除 `/开看图`、`/关看图`、`/查询可用人格`）
- Modify: `src/commands/index.ts`（接入 `/do`，移除 `/coding` 与 `/记忆` 路由，保留 `/download`、`/eh`、`/draw`、`/draw-direct`、`/截图`、`/avscan`、`/meta`、`/help`、`/关注`、`/chat-draw`、`/new`、`/压缩`、`/人格`；**净行数严格 ≤618 LOC**）
- Modify: `src/commands/help.ts`（按最新命令表动态渲染）
- Modify: `src/app/runtime.ts`（改调 `createWorkerHostDeps`，移除废弃的 `lookDisabled` 开关与旧 4 派单装配；**净行数严格 ≤549 LOC**）
- Delete: `src/coding/session-store.ts`（全一次性后彻底移除多轮历史状态机；若 `src/coding/` 其余共享工具已被 `src/worker/` 替代，一并清理无引用残骸）
- Modify: `scripts/itbed/chatlog-replay.ts:1039`（改为 `/人格 ${args.persona}`）
- Test: `test/commands-worker-and-persona.test.ts`

**Interfaces:**
- Consumes: `executeWorkerTurn`, `tryAcquireWorkerLock`, `releaseWorkerLock` (`Task 3`); `resolveWorkerPolicy` (`Task 1`)
- Produces:
  - `export function resolvePersonaQuery(query: string, personas: readonly string[]): PersonaMatchResult` (`src/commands/persona-match.ts`)
  - `export function parseDoCommand(text: string, quotedUserId?: string, mentions?: readonly ChannelMention[], mentionsBot?: boolean): ParsedDoCommand | null` (`src/commands/worker.ts`)
  - `export function runDoCommand(input: DoCommandInput, deps: WorkerCommandDeps): Promise<string>` (`src/commands/worker.ts`)

- [ ] **Step 1: Write the failing test in `test/commands-worker-and-persona.test.ts`**

覆盖 Review Focus #5 与全部命令变更：
```ts
test("resolvePersonaQuery supports no-space, index 1..N, case-insensitive, unique prefix/substring, and ambiguity listing", () => {
  const list = ["默认", "爱莉希雅", "昔涟", "claude", "gemini", "grok"];
  assert.deepEqual(resolvePersonaQuery("3", list), { kind: "match", persona: "昔涟" });
  assert.deepEqual(resolvePersonaQuery("Claude", list), { kind: "match", persona: "claude" });
  assert.deepEqual(resolvePersonaQuery("爱莉", list), { kind: "match", persona: "爱莉希雅" });
  assert.deepEqual(resolvePersonaQuery("不存在", list), { kind: "none" });
});

test("command router replaces /coding with one-shot /do, drops /开看图 /关看图 /记忆, and keeps /download /eh /关注 /人格", async () => {
  // 验证 /do 同步 scrub + tryAcquireWorkerLock + lockAcquired: true 零自锁、零 recordTranscript
  // 验证 /人格昔涟（无空格）与 /人格 2 均可直接切换；/人格 列出带编号清单
  // 验证 /开看图、/关看图、/记忆、/coding new 不再命中旧处理器；/download 与 /eh 仍照常工作
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/commands-worker-and-persona.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/commands/worker.ts`, `src/commands/persona-match.ts` and update `admin.ts`, `help.ts`, `index.ts`, `runtime.ts`**

- 核对 `wc -l src/commands/index.ts src/app/runtime.ts` 确保净行数只降不升（严守 `loc-ratchet`）。
- 仅移除 `/记忆` 机械命令入口与路由，**完整保留**后台长期记忆自动抽取、审批与注入内核。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/commands-worker-and-persona.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/download-command.test.ts test/commands-eh.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/commands/ src/app/runtime.ts src/coding/ scripts/itbed/chatlog-replay.ts test/commands-worker-and-persona.test.ts
git1 commit -m "refactor(commands): 接入一次性 /do、精简旧命令并升级 /人格 智能切换"
```

---

### Task 6: 主鱼工具面瘦身（15 → 7–8 工具 ≤6.5k 字）与文案/守卫测试同步

**Depends on:** `Task 5`

**Files:**
- Modify: `src/tools/loader.ts`、`src/tools/catalog.ts`
- Modify: `src/tools/{video,look,say_words,say_voice}/TOOL.md`
- Delete: `src/tools/{dispatch_coding,dispatch_research,dispatch_draw,dispatch_meme_ingest,job_control}/`（加入 `DELETED_TOOL_PACKAGES`）
- Modify: `prompt/runtime.md`、`prompt/scenes/{group,private}.md`、`prompt/messages.md`
- Modify: `src/app/boot.ts`（清理 `toolTimeoutOverrides` 已删工具键）、`src/app/replay-tool-policy.ts`、`src/fish/prompt-inspect/inspect.ts`
- Modify: `scripts/itbed/scenarios-real/chat-draw*.json`
- Modify: `test/{tools,prompts,prompt-inspect,coding-command,commands,dispatch-*}.test.ts`（**严禁删除任何测试文件，严禁使任何既有测试文件 `assert*(` 总数下降**）

**Interfaces:**
- Consumes: `createDispatchTool` (`Task 4`)
- Produces:
  - 主鱼活跃工具面（全静态 eager）：
    - 群聊（7–8 个，总字数 ≤6,500）：`say_words`、`say_meme`、`say_media`、`react`、`look`、`video`、`dispatch` + 条件 `say_voice`
    - 主人私聊（8–9 个）：同上 + `config`
    - 好友白名单私聊（7–8 个）：`say_words`、`say_meme`、`say_media`、`react`、`look`、`video`、`dispatch`（仅 `/chat-draw` 开启时走本地快通道）+ 条件 `say_voice`
  - 下沉至 `SUBAGENT_INTERNAL_TOOL_PACKAGES`：`remind`、`screenshot_messages`、`recall_messages`
  - `GROUP_ONLY_TOOL_NAMES` 保留空集合导出以守住 `src/fish/prompt-inspect.ts` barrel 契约

- [ ] **Step 1: Update assertions in `test/tools.test.ts` and `test/prompt-inspect.test.ts` (keeping `assert*(` count ≥ merge-base)**

- 断言群聊默认工具精确为 7 个（无 TTS）或 8 个（含 `say_voice`），工具声明+Schema 总字数 `<= 6500`；主人私聊多 `config`，好友私聊剔除 `config` 且保留 `dispatch`。

- [ ] **Step 2: Run guard tests to verify RED before slimming**

Run: `node --test test/tools.test.ts test/prompt-inspect.test.ts test/prompts.test.ts`
Expected: FAIL

- [ ] **Step 3: Apply slimming to `loader.ts`, `catalog.ts`, `TOOL.md` guides, `prompt/*.md`, `boot.ts`, `replay-tool-policy.ts`, `inspect.ts`, `scripts/itbed/scenarios-real/chat-draw*.json`, and update legacy `test/*.test.ts` in place**

- 压缩 `video`（≤750 字）、`say_voice`（≤700 字）、`say_words`（≤800 字）、`look`（≤650 字），不删参数契约与防复述/外链红线；
- 清理 `prompt/messages.md` 全部因删除旧 5 包与 3 命令产生的孤儿 key，补齐 `/do` 与 `/人格` 文案。

- [ ] **Step 4: Run prompt check, guard tests, and `prompt:inspect`**

Run: `npm run prompts && node --test test/tools.test.ts test/prompt-inspect.test.ts test/prompts.test.ts && npm run prompt:inspect -- --matrix --all-personas`
Expected: ALL PASS；群聊工具数 7–8、工具总字数 ≤6,500、0 诊断告警

- [ ] **Step 5: Commit**

```bash
git1 add src/ prompt/ scripts/itbed/ test/
git1 commit -m "refactor(tools): 收拢主鱼工具面至 8 工具并同步提示词与测试守卫"
```

---

### Task 7: 组合任务 E2E 回归、裁判门禁全量验收、本地 `qwen3.8-flash` 回放与 ADR

**Depends on:** `Task 6`

**Files:**
- Create: `test/worker-combo-e2e.test.ts`
- Create: `docs/decisions/2026-12-26-unified-worker-and-tool-slimming.md`
- Modify: `AGENTS.md`（更新地图表与 §1/§2 口径，严格 ≤12 KB）
- Modify: `prompt/README.md`

**Interfaces:**
- Consumes: 全部 Task 1–6 交付接口
- Produces: 全量验证绿灯证据、新工具面下 `qwen3.8-flash` 31 拍回放对照与架构决策文档

- [ ] **Step 1: Write end-to-end combo workflow test in `test/worker-combo-e2e.test.ts`**

- 覆盖两类组合场景：① 群聊主鱼 `dispatch` 串联 `search → bash 作图 → generate_image`，验证回注 `<untrusted_subagent_result>` + 仅含 `search` 的 `verifiedUrls` + 卡片/图片交付；② 主人 `/do` 串联 `search → read_guide("download") → http_download`，验证 `aria2Secret` 零泄露、直链不进 `verifiedUrls`、零 `recordTranscript`。

- [ ] **Step 2: Run full test, typecheck, and referee gates**

Run:
```bash
npm run prompts && npm run typecheck && npm test && YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:fast && YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:harness && YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:gate
```
Expected: ALL PASS（0 errors，LOC 棘轮与断言数棘轮全绿）

- [ ] **Step 3: Run isolated `qwen-token-plan-cn/qwen3.8-flash` 31-beat mixed multimedia replay on new slimmed tool surface**

- 验证主鱼头部从 ~10.5k 降到 ~5.5k tokens 后，`昔涟` 在 `qwen3.8-flash` 上的开口率、字数、工具调用准确度与缓存命中率无退化（不改线上配置、不部署）。

- [ ] **Step 4: Write ADR & update `AGENTS.md` / `prompt/README.md`, re-verify and commit**

```bash
git1 add test/worker-combo-e2e.test.ts docs/decisions/2026-12-26-unified-worker-and-tool-slimming.md AGENTS.md prompt/README.md
git1 commit -m "docs(arch): 补齐组合回归测试、新工具面验证与架构决策文档"
```

---

## Plan Review Resolution (Stage ①)

- **Reviewer:** `worker-plan-rev` (`Gemini Carbon (High)` / `gemini-4-carbon-high`，独立只读审查，Swarm `#25`)
- **All 12 Findings Resolved in v2:**
  - `Critical #1`（`skipsSeenLinkHarvest` 漏 `"dispatch"`）→ 已加入 Global Constraints、Review Focus #1 与 Task 4。
  - `Critical #2`（跨人历史串读 / 好友私聊 `/chat-draw` 快通道 / `meme`&`eh` 细粒度闸 / `browser_browse` 禁 EH 域）→ 全一次性根治历史串读；`resolveWorkerPolicy` 细化全部字段；好友私聊保留 `runChatDrawFastPath`；`blackbox-browser.ts` 强制 `blockedUrl: isEhDomainUrl`。
  - `Critical #3`（`remind`/`recall_messages`/`screenshot_messages` 脱离 `ToolExecutionApi` 与 `LiveDoc`）→ Task 2 新增 `src/worker/kernels.ts` 抽离无状态内核并共享回合级 `recalledMessageIds`。
  - `Critical #4`（双锁自锁 / 交付断层 / `job.kind` 硬编码 / 单群并发）→ `lockAcquired` 令牌防自锁；保留卡片、`deliverEhJobFiles` 与 `drawDeliveredPaths` 标记；`worker` 单群槽位 2。
  - `Critical #5`（`draw_uncertain` 二次 POST 穿透）→ Task 2 固定 `drawScopeId` + 导出 `isDrawScopeUncertain` 机械锁定。
  - `Critical #6`（`scripts/check-prompts.ts` 不存在 / `agents/worker/tools.json` / 旧文案与 `boot.ts` 遗漏）→ 已更正为 `src/prompt/index.ts` + `scripts/prompts.ts` + `04-prompts.ts`，允许 `agents/worker/tools.json`，并将全部 `prompt/*.md`、`boot.ts`、`replay-tool-policy.ts`、`itbed` 纳入 Task 6。
  - `Critical #7`（裁判 L0 `protected-zone-edit` / `assertion-delta-drop` / `loc-ratchet`）→ 写入 Global Constraints，新增 `src/app/worker-wiring.ts` 与 `src/commands/persona-match.ts` 确保 `index.ts` / `runtime.ts` 净行数只降不升，严禁删测试文件或降断言数。
  - `Suggestion #8`（`worker` 角色与 `meme-suggest` 撞名 + `currentDate` 冻结）→ 全能 Worker 独立走 `coding → research → worker → main`，入口冻结 `currentDate`。
  - `Suggestion #9`（Task 4/5 隐式耦合）→ 类型桩下沉至 Task 3，Task 4 → Task 5 改为串行。
  - `Suggestion #10`（`VideoPoolDoc` 去重与 `slang_lookup → search` 反哺）→ 纳入 Task 2 与 Task 4。
  - `Minor #11` & `#12`（`/help` 与 `/do` 文案、技能计数一致、`GROUP_ONLY_TOOL_NAMES` 保留导出）→ 全部收口至 Task 1、Task 5、Task 6。

## Parallelization Analysis (for Execution Handoff)

- 本计划涉及核心工具注册表、类型契约、命令路由器与裁判棘轮，经 Stage ① 审查后已将全部隐式耦合拉直为 **严格串行依赖链（`Task 1 → Task 2 → Task 3 → Task 4 → Task 5 → Task 6 → Task 7`）**。
- 建议采用 **串行执行**（在独立 `git worktree` / feature 分支上逐 Task 跑完 TDD 绿灯再进下一 Task），杜绝共享类型与断言棘轮冲突。
