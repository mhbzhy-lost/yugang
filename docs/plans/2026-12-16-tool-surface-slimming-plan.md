# 主鱼静态工具面瘦身（群聊 20 → 14 / 私聊 21 → 10）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在不引入 `deferred` / `tool_search`、不破坏 KV 前缀缓存的前提下，通过合并 `bili_video → video`、`dispatch_eh → dispatch_research`、`restart → config`，将 `slang_lookup` 下沉为子代理内部包、停用 `dispatch_repo` 与 `react`，并在 `sessionToolChangeFor` 增加 `GROUP_ONLY_TOOL_NAMES` 双向隔离，将主鱼工具面收敛为 **15 个注册工具（群聊 14 个 / 私聊 10 个）**。

**Architecture:** 五项改造均复用现有静态工具面与子代理/内核抽象：`video` 复调 `buildBiliVideoReport` 支持 `mode: "card"`；`dispatch_research` 薄分流复用 `executeEhDispatch` + `agents/eh/`；`slang_lookup` 迁入 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 仍服务 `dispatch_research` 内部；`config` 复调 `scheduleMasterRestart` 支持 `action: "restart"`；`dispatch_repo` 与 `react` 归入 `DISABLED_TOOL_PACKAGES`；`src/tools/catalog.ts` 新增 `GROUP_ONLY_TOOL_NAMES` 让 `sessionToolChangeFor` 在私聊静态剔除 5 个群聊专属工具、在群聊/未知会话静态剔除 `config`，`src/fish/prompt-inspect.ts` 对称更新路由诊断。

**Tech Stack:** TypeScript (`node --test`, `npm run typecheck`), `@earendil-works/pi-durable`, `npm run prompts` 契约审查、`npm run itbed:smoke`。

**Spec:** [2026-12-16-tool-surface-slimming-design.md](file:///Users/mhbzhy/yugang/docs/plans/2026-12-16-tool-surface-slimming-design.md)

## Global Constraints

- 改代码必跑 `npm test` 与 `npm run typecheck`，改 prompt 或工具文档（`TOOL.md` / `schema.json` / `messages.json` / `prompt/*.md`）必跑 `npm run prompts`（`AGENTS.md`）。
- 不删任何工具目录：`bili_video`、`dispatch_eh`、`restart`、`dispatch_repo`、`react` 加入 `DISABLED_TOOL_PACKAGES`（共 8 个）；`slang_lookup` 加入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（共 24 个）；47 包目录总数不变，且活跃工具 `messages.json` 的 key 严禁与 `prompt/messages.md` 或其它活跃工具重名。
- 严格维护既有安全红线：`video` 核实模式不登记 `viewed`、不绕过 `say_words` 分享闸；`dispatch_research` 拒绝以 `mode: "general"` 传入 EH 域名链接、EH 路径保持 `eh_browse` 独立 Cookie 内存隔离；`config(action="restart")` 保留私聊 + 主人双硬闸；未知/worker 会话 fail-closed 仍剔除 `config`。
- 实施必须在独立 git worktree/分支进行，严禁触碰主工作区未提交文件；Git commit 格式 `type(scope): 中文祈使句`，不含 AI 署名。

## Review Focus

1. **EH 链接绕道普通浏览器（安全边界）**：调用 `dispatch_research({ task: "...", urls: ["https://e-hentai.org/g/123/abc/"], mode: "general" })` 或传非 `/g/` `/s/` 的 `exhentai.org` 路径时，绝不能穿透进普通 `browser` 侧车；前者必须拒绝提示走 `eh` 模式，后者必须被 `canonicalEhUrl` 围栏拒绝 → 由 Task 2 测试钉住。
2. **`video` 核实模式不得伪造「已看过」记录**：调用 `video({ url: "BV1GJ411x7h7", mode: "card", withComments: true })` 或仅传 `withComments: true`（隐式 card 模式）成功返回卡片后，`viewedVideoOf` 仍必须为空、不消耗 `browseMaxViewsPerRound`，且 `ref` 与 `card`/`withComments` 混传或 `mode: "watch"` 显式带 `withComments: true` 必须明确报错不静默吞参 → 由 Task 1 测试钉住。
3. **私聊静态工具面收敛与旧库重启对齐**：私聊（含带人格后缀私聊、跨平台私聊、私聊 `/new`、重启旧库对齐）`AgentDoc.tools` 必须确定性落盘 `{ remove: ["dispatch_meme_ingest", "dispatch_research", "dispatch_sandbox", "remind", "watch"] }`（恰好剩 10 个工具，含 `config` 与 `dispatch_draw`），绝不泄露 5 个群聊专属工具；群聊与未知/worker 会话保持 fail-closed `{ remove: ["config"] }`（群聊恰好 14 个工具，含 `watch`，不含 `slang_lookup` 与 `react`）→ 由 Task 3 与 Task 4 测试钉住。
4. **`slang_lookup` 下沉不伤 `dispatch_research` 内部能力与 `[梗参考]` 预匹配**：`slang_lookup` 进 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 后，主鱼工具面与中心 `prompts.messages` 不再含 `slang_lookup`，但 `dispatch_research` 仍经 `subagentDeps` 拿到 `slang_lookup` 的文案并能内部查梗，`slangModule` 自动预匹配注入不受影响 → 由 Task 3 与 `test/subagent-research.test.ts` / `test/slang*.test.ts` 钉住。
5. **`prompt-inspect` 矩阵诊断与 `config(action="restart")` 双闸**：`src/fish/prompt-inspect.ts` 按 `kind` 精确区分私聊剔除 `GROUP_ONLY_TOOL_NAMES` 与群聊剔除 `PRIVATE_ONLY_TOOL_NAMES`，新增私聊泄露 `GROUP_ONLY_TOOL_NAMES` 的 P0 门禁；`config(action="restart")` 群聊/非主人拒、主人私聊触发 `onLongWork("restart", round)`（`working_restart` 存活无死文案）并写 `restart.notice.json` → 由 Task 3 与 Task 4 测试钉住。

---

### Task 1: `bili_video` 并入 `video`

**Depends on:** `none`

**Files:**
- Modify: `src/tools/video/schema.json`
- Modify: `src/tools/video/TOOL.md`
- Modify: `src/tools/video/messages.json`
- Modify: `src/tools/video/tool.ts`
- Modify: `src/tools/loader.ts`（`DISABLED_TOOL_PACKAGES` 加入 `"bili_video"`）
- Test: `test/video-share.test.ts`

**Interfaces:**
- Consumes: `buildBiliVideoReport`（`src/tools/bili_video/tool.ts`）、`getBiliClient`（`src/external/bili-client.ts`）
- Produces:
  - `video` 工具支持 `{ url?: string; ref?: string; mode?: "watch" | "card"; withComments?: boolean; withDanmaku?: boolean }`
  - `DISABLED_TOOL_PACKAGES` 包含 `"bili_video"`

- [ ] **Step 1: Write the failing tests**

在 `test/video-share.test.ts` 中新增 `video` `card` 核实模式用例：
1. `video({ url: "BV1GJ411x7h7", mode: "card", withComments: true, withDanmaku: true })` 与 `video({ url: "https://www.bilibili.com/video/BV1GJ411x7h7", withComments: true })`（隐式 `card`）均返回卡片报告（含 UP 评级/热评/弹幕），且 **不调用 `recordViewedVideo`（`viewedVideoOf(round)` 为 `undefined`）、不计入 `browseMaxViewsPerRound`、且在已看满 `browseMaxViewsPerRound` 时仍允许调用 `card` 模式**；
2. `video({ ref: "qqvideo:abc", mode: "card" })` 与 `video({ ref: "qqvideo:abc", withComments: true })` 返回明确错误（命中 `video_card_bili_only` 文案而非泛化 `video_failed`）；
3. `video({ url: "BV1GJ411x7h7", mode: "watch", withComments: true })` 返回明确错误（命中 `video_card_options_need_card` 文案而非 `video_failed`）；
4. `video({ url: "https://www.bilibili.com/opus/123456", mode: "card" })` 或非 BV 链接返回明确错误（命中 `video_card_invalid` 文案而非 `video_failed`）；
5. 断言 `DISABLED_TOOL_PACKAGES.has("bili_video") === true`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/video-share.test.ts`
Expected: FAIL（`video` 尚未支持 `mode` / `withComments` / `withDanmaku`，且 `bili_video` 未在 `DISABLED_TOOL_PACKAGES`）。

- [ ] **Step 3: Implement `video` card mode and disable `bili_video`**

1. 更新 `src/tools/video/schema.json`：按规格 §2.1 增加 `mode`（`["watch", "card"]`）、`withComments`（boolean）、`withDanmaku`（boolean），保留 `additionalProperties: false`。
2. 更新 `src/tools/video/messages.json`：新增 `video_card_bili_only`、`video_card_options_need_card`、`video_card_invalid`（零重名）。
3. 更新 `src/tools/video/TOOL.md`：说明 `mode: "watch"`（缺省，抽帧视觉描述并计入已看）与 `mode: "card"`（快速查 B 站视频卡片/UP 评级/可选热评与高能弹幕，不抽帧、不算看过，分享前仍需用 `watch` 模式看过）；移除旧 `bili_video` 工具名引用。
4. 更新 `src/tools/video/tool.ts`：
   - 扩展 `VideoArgs` 类型；
   - 在 `browseMaxViewsPerRound` 检查前先算出 `isCardMode`，并将额度闸收窄为 `if (!isCardMode && round !== undefined && viewedResourceCount(round) >= maxViews)`（防止看满后误拦 `card` 模式）；
   - 将三条参数互斥/合法性校验（`video_card_options_need_card`、`video_card_bili_only`、`video_card_invalid`）放在 **`try` 块外部**与 `video_source_choice` / `video_invalid` 同位，确保不会被 `catch` 的 `videoErrorText` 吞成泛化文案 `video_failed`；
   - 在 `isCardMode` 分支复用现有短链展开 + BV 号提取拿到规范 `bvid`（非 BV 报 `video_card_invalid`，同样不落入 `video_failed`），按真实签名调用 `buildBiliVideoReport(client, { bvid, withComments: args.withComments === true, withDanmaku: args.withDanmaku === true }, signal)`，网络/预算/风控运行期异常统一经 `videoErrorText` 转译；不碰 `viewedResourceCount` / `recordViewedVideo`。
5. 更新 `src/tools/loader.ts`：`DISABLED_TOOL_PACKAGES` 新增 `"bili_video"`，同步注释。

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `node --test test/video-share.test.ts && npm run typecheck`
Expected: `test/video-share.test.ts` 全绿，`npm run typecheck` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add src/tools/video/schema.json src/tools/video/TOOL.md src/tools/video/messages.json src/tools/video/tool.ts src/tools/loader.ts test/video-share.test.ts
git commit -m "refactor(video): 合并 bili_video 卡片核实模式进 video 工具"
```

---

### Task 2: `dispatch_eh` 并入 `dispatch_research`（薄分流）

**Depends on:** `Task 1`

**Files:**
- Modify: `src/subagents/eh/dispatch-tool.ts`（抽出并导出 `isEhDomainUrl`、`executeEhDispatch`）
- Modify: `src/subagents/research/dispatch-tool.ts`（增加 `mode` 与 EH 分流、复用 `executeEhDispatch`）
- Modify: `src/tools/dispatch_research/schema.json`
- Modify: `src/tools/dispatch_research/TOOL.md`
- Modify: `src/tools/dispatch_research/messages.json`
- Modify: `src/tools/loader.ts`（`dispatch_eh` 从 `SUBAGENT_DISPATCH_TOOL_PACKAGES` 移至 `DISABLED_TOOL_PACKAGES`）
- Test: `test/subagent-research.test.ts`

**Interfaces:**
- Consumes: `runEhSubagent`、`parseEhGalleryUrl`、`parseEhReaderUrl`、`loadAgentBundle(agentsRoot, "eh")`、`DispatchEhExtraDeps`（`ehChainOf` / `onEhJobSettled`）
- Produces:
  - `export function isEhDomainUrl(raw: unknown): boolean`（`src/subagents/eh/dispatch-tool.ts`）
  - `export async function executeEhDispatch(...)`（`src/subagents/eh/dispatch-tool.ts`）
  - `DispatchResearchArgs`: `{ task: string; urls?: string[]; mode?: "general" | "eh" }`
  - `DispatchResearchExtraDeps` 扩展 `ehChainOf` / `onEhJobSettled`
  - `SUBAGENT_DISPATCH_TOOL_PACKAGES` 移除 `"dispatch_eh"`，`DISABLED_TOOL_PACKAGES` 加入 `"dispatch_eh"`

- [ ] **Step 1: Write the failing tests**

在 `test/subagent-research.test.ts` 新增 EH 分流测试组：
1. `dispatch_research({ task: "找本子", mode: "eh" })` → 走 EH 路径（校验 `browserEnabled` 热闸、使用 `ehChainOf`、以 `kind: "eh"` 入队、产出含 `mediaPaths` 回注并回调 `onEhJobSettled`）；另补一条 EH 子代理运行期硬超时回注测试，断言收到 `research_eh_timeout` 中文文案而不是裸 key `"eh_dispatch_timeout"`；
2. `dispatch_research({ task: "看看这个画廊", urls: ["https://e-hentai.org/g/12345/abcdef0123/"] })`（未传 `mode`）→ 自动识别 EH 域名并走 EH 路径；
3. `dispatch_research({ task: "看看", urls: ["https://e-hentai.org/g/12345/abcdef0123/"], mode: "general" })` → 拒绝（命中 `research_eh_mode_required`），绝不进入普通浏览器通道；
4. `dispatch_research({ task: "看看", urls: ["https://e-hentai.org/tag/foo"], mode: "eh" })` 与多于 1 条 URL（含混入非 EH URL）→ 均被围栏拒绝（命中 `research_eh_url_bad`），不占槽；
5. `dispatch_research({ task: "a".repeat(1001), mode: "eh" })` → 拒绝（命中 `research_eh_task_long` 且文案明确提示「1000 字以内」）；
6. 普通 `dispatch_research({ task: "查新闻", urls: ["https://example.com"] })` 行为不变；
7. 断言 `DISABLED_TOOL_PACKAGES.has("dispatch_eh") === true` 且 `!SUBAGENT_DISPATCH_TOOL_PACKAGES.has("dispatch_eh")`（既有 `test/subagent-eh.test.ts` 零改动保持全绿）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-research.test.ts`
Expected: FAIL（`dispatch_research` 尚未支持 `mode: "eh"` / 自动分流，`dispatch_eh` 未移入 `DISABLED_TOOL_PACKAGES`）。

- [ ] **Step 3: Implement EH routing inside `dispatch_research` and disable `dispatch_eh`**

1. 修改 `src/subagents/eh/dispatch-tool.ts`：
   - 导出 `isEhDomainUrl(raw: unknown): boolean`（去首尾空白与方括号，经 `new URL` 复用 `src/tools/eh_browse/eh-http.ts` 的 `EH_HOST_RULES_HTML` 匹配主机规则，保持单一事实源）；
   - 将 `createDispatchEhTool` 内部执行体抽为可复用的 `executeEhDispatch(args, api, context, deps, bundle, say)`，由 `createDispatchEhTool` 直接委托（保留薄壳，既有 `test/subagent-eh.test.ts` 零改动全绿）。
2. 更新 `src/tools/dispatch_research/schema.json`：新增 `mode?: "general" | "eh"`，保留 `additionalProperties: false`。
3. 更新 `src/tools/dispatch_research/messages.json`：新增全部 11 个 EH 键（`research_eh_mode_required`、`research_eh_url_bad`、`research_eh_disabled`、`research_eh_no_model`、`research_eh_inflight`、`research_eh_group_busy`、`research_eh_stopped`、`research_eh_timeout`、`research_eh_no_output`、`research_eh_accepted`、`research_eh_task_long`，其中 `research_eh_task_long` 写「1000 字以内」，零 key 冲突）。
4. 更新 `src/tools/dispatch_research/TOOL.md`：说明普通调研与 EH 画廊/检索均走本入口，并注明 `mode: "eh"` 任务描述上限 1000 字。
5. 修改 `src/subagents/research/dispatch-tool.ts`：
   - 扩展 `DispatchResearchArgs` 与 `DispatchResearchExtraDeps`；
   - 工厂期同时加载 `research` 与 `eh` 两个 bundle；
   - **在 `validateBrowserUrl` 逐条规范化之前**完成 `mode` 判定 + `isEhDomainUrl` 围栏（`mode === "general"` + EH 域名硬拒绝；EH 分支校验 `urls` 0–1 条后转交 `executeEhDispatch`）；
   - 构造完整 11 键的 `mappedMessages`（把 `eh_dispatch_<k>` 全部映射到 `research_eh_<k>`，含 `timeout` / `no_output` / `task` 等），同时传入 `mappedDeps = { ...deps, prompts: { ...deps.prompts, messages: mappedMessages } }` 与 `ehSay`，确保 `runEhSubagent` 内部 `failureOf` 运行期读取不退化为裸 key。
6. 更新 `src/tools/loader.ts`：`"dispatch_eh"` 从 `SUBAGENT_DISPATCH_TOOL_PACKAGES` 移至 `DISABLED_TOOL_PACKAGES`。

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `node --test test/subagent-research.test.ts test/subagent-eh.test.ts test/eh-browse.test.ts && npm run typecheck`
Expected: 三个测试文件全绿，`npm run typecheck` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add src/subagents/eh/dispatch-tool.ts src/subagents/research/dispatch-tool.ts src/tools/dispatch_research/schema.json src/tools/dispatch_research/TOOL.md src/tools/dispatch_research/messages.json src/tools/loader.ts test/subagent-research.test.ts
git commit -m "refactor(research): 将 dispatch_eh 薄分流并入 dispatch_research"
```

---

### Task 3: `restart` 并入 `config`、`slang_lookup` 下沉、停用 `dispatch_repo` / `react` 与 `GROUP_ONLY_TOOL_NAMES` 双向隔离

**Depends on:** `Task 2`

**Files:**
- Create: `src/tools/config/restart.ts`（承载 `scheduleMasterRestart`，避免活跃包反向 import 停用包）
- Modify: `src/tools/restart/tool.ts`（薄委托 `../config/restart.ts`）
- Delete: `src/tools/restart/messages.json`（将 `restart_done` 迁入 `prompt/messages.md`，避免 47 包全量合并撞车）
- Modify: `src/tools/react/messages.json`（移除已迁入 `prompt/messages.md` 的 `react_no_target`）
- Modify: `prompt/messages.md`（吸收 `restart_done` 与 `react_no_target`，更新第 103 行注释）
- Modify: `src/tools/config/schema.json`、`src/tools/config/TOOL.md`、`src/tools/config/messages.json`、`src/tools/config/tool.ts`
- Modify: `src/tools/catalog.ts`、`src/tools/loader.ts`、`src/tools/types.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`
- Modify: `src/fish/prompt-inspect.ts`（同步 `GROUP_ONLY_TOOL_NAMES` 与私聊路由诊断门禁，`buildDiagnostics` 新增可选 `groupOnlyTools?` 参数）
- Test: `test/channel-core-coupling.test.ts`、`test/static-tool-surface.test.ts`、`test/prompt-inspect.test.ts`

**Interfaces:**
- Consumes: `isPrivateChatKey`（`src/channel/address.ts`）
- Produces:
  - `export async function scheduleMasterRestart(deps: ToolPackageDeps, api: ..., context: unknown): Promise<string>`（`src/tools/config/restart.ts`，支持 `deps.onRestartExit` 测试钩子）
  - `config` 支持 `action: "restart"`（私聊 + 主人双闸，0 新增参数）
  - `MASTER_ONLY_TOOL_NAMES = new Set(["config", "watch"])`
  - `PRIVATE_ONLY_TOOL_NAMES = new Set(["config"])`
  - `GROUP_ONLY_TOOL_NAMES = new Set(["remind", "watch", "dispatch_research", "dispatch_sandbox", "dispatch_meme_ingest"])`
  - `sessionToolChangeFor`：私聊返回 `{ remove: groupOnlyRegs }`（按名排序），非私聊/未知键 fail-closed 返回 `{ remove: privateOnlyRegs }`（按名排序）
  - `SUBAGENT_INTERNAL_TOOL_PACKAGES` 新增 `"slang_lookup"`（24 个）
  - `DISABLED_TOOL_PACKAGES` 新增 `"restart"`、`"dispatch_repo"`、`"react"`（8 个）；`SUBAGENT_DISPATCH_TOOL_PACKAGES` 移除 `"dispatch_repo"`（4 个）
  - `src/fish/tool-surface.ts:180` 核心工具硬校验列表移除 `"react"`（保留 4 个 `say_*`）
  - `prompt/messages.md` 接管 `restart_done` 与 `react_no_target`
  - `src/fish/prompt-inspect.ts` 导出 `GROUP_ONLY_TOOL_NAMES` 并按会话 `kind` 对称校核 `deferred` 与泄露门禁

- [ ] **Step 1: Write the failing tests**

1. 在 `test/channel-core-coupling.test.ts` 新增 `config(action="restart")` 双闸与落盘测试：
   - 群聊会话调 `config({ action: "restart" })` 被私聊闸拒绝；
   - 非主人调被主人闸拒绝；
   - 主人私聊调用触发 `onLongWork("restart", round)`、落盘 `restart.notice.json` 并返回 `"ok: restarting"`（传 `onRestartExit` 无副作用桩避免真退出），同时断言中心 `prompts.messages["restart_done"]` 存活且不退化；
   - 断言 `DISABLED_TOOL_PACKAGES.has("restart") === true`、`DISABLED_TOOL_PACKAGES.has("dispatch_repo") === true`、`DISABLED_TOOL_PACKAGES.has("react") === true`、`SUBAGENT_INTERNAL_TOOL_PACKAGES.has("slang_lookup") === true`。
2. 在 `test/static-tool-surface.test.ts` 更新并扩展双向静态隔离断言：
   - `assertGroupToolNames` 的 `required` 列表移除 `react` / `slang_lookup` / `dispatch_eh` / `dispatch_repo`；
   - `PRIVATE_ONLY_TOOL_NAMES` = `new Set(["config"])`，`GROUP_ONLY_TOOL_NAMES` = 5 个群聊专属工具；
   - `sessionToolChangeFor`：私聊（含人格后缀、跨平台）返回按名排序的 `{ remove: groupOnlyRegs }`（5 个）；群聊 / worker / 未知键 fail-closed 返回 `{ remove: [configReg] }`；
   - 新建私聊、带人格私聊、私聊 `/new`：`AgentDoc.tools` 落盘 `{ remove: ["dispatch_meme_ingest", "dispatch_research", "dispatch_sandbox", "remind", "watch"] }`，投影恰为 10 个工具（`say_words`、`say_media`、`say_meme`、`say_voice`、`look`、`meme`、`video`、`dispatch_draw`、`job_control`、`config`）；
   - 新建群聊、切人格群聊、旧库重启对齐：`AgentDoc.tools` 落盘 `{ remove: ["config"] }`，投影恰为 14 个工具（含 `watch`、`video`、`dispatch_research`，不含 `config`、`restart`、`bili_video`、`dispatch_eh`、`dispatch_repo`、`slang_lookup`、`react`）；旧库私聊重启后同样自动收敛为 10 个工具；
3. 在 `test/prompt-inspect.test.ts` 确认私聊路由诊断 `deferred.length === 0`、无 P0 误报，私聊不含任何 `GROUP_ONLY_TOOL_NAMES`，且直接向 `buildDiagnostics` 注入私聊泄露的群聊工具会触发 P0。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/channel-core-coupling.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts`
Expected: FAIL（`config` 无 `restart` action、`GROUP_ONLY_TOOL_NAMES` 未定义、`sessionToolChangeFor` 私聊仍返 `null`）。

- [ ] **Step 3: Implement `config.restart`, migrate host messages, move `slang_lookup` to internal, disable `restart` / `dispatch_repo` / `react`, add `GROUP_ONLY_TOOL_NAMES`, and update `prompt-inspect.ts`**

1. **`src/tools/config/restart.ts` & `src/tools/restart/tool.ts`**：新建 `src/tools/config/restart.ts` 导出 `scheduleMasterRestart(deps, api, context)`（支持 `deps.onRestartExit` 可选钩子，缺省 `(code) => process.exit(code)`）；`src/tools/restart/tool.ts` 改为委托它。
2. **`prompt/messages.md` & 停用包 `messages.json` 清理**：
   - 将 `restart_done: 重启完成，配置已生效。` 与 `react_no_target: 这一轮没有可贴表情的目标消息，没贴上` 迁入 `prompt/messages.md`；
   - 删除 `src/tools/restart/messages.json`（`messages.json` 为可选文件）；
   - 从 `src/tools/react/messages.json` 移除 `react_no_target`（保留其余 5 键）；
   - 同步更新 `prompt/messages.md:103` 注释（`working_restart` 由 `config(action="restart")` 触发）。
3. **`src/tools/config/{schema.json,TOOL.md,messages.json,tool.ts}`**：
   - `schema.json` `action` 枚举追加 `"restart"`（0 新增属性）；
   - `tool.ts` 在私聊 + 主人双闸之后处理 `args.action === "restart"` 调用 `scheduleMasterRestart`；
   - `TOOL.md` 与 `messages.json`（`config_restart_reminder`）同步文案。
4. **`src/tools/types.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`**：
   - 新增可选测试钩子 `onRestartExit?: (code: number) => void`，并同步注释（`src/tools/types.ts:255-258`、`src/fish/types.ts:102,223`）；
   - **`src/fish/tool-surface.ts:180`**：核心工具硬校验列表移除 `"react"`，仅保留 `["say_words", "say_media", "say_meme", "say_voice"]`。
5. **`src/tools/catalog.ts`**：
   - `MASTER_ONLY_TOOL_NAMES = new Set(["config", "watch"])`；
   - 保持 `PRIVATE_ONLY_TOOL_NAMES = new Set(["config"])`；
   - 新增并导出 `GROUP_ONLY_TOOL_NAMES = new Set(["remind", "watch", "dispatch_research", "dispatch_sandbox", "dispatch_meme_ingest"])`；
   - `sessionToolChangeFor` 按规格 §2.5 实现双向静态剔除并按 `a.name.localeCompare(b.name)` 排序，同步文件顶部注释。
6. **`src/tools/loader.ts`**：
   - `SUBAGENT_INTERNAL_TOOL_PACKAGES` 新增 `"slang_lookup"`（24 个）；
   - `DISABLED_TOOL_PACKAGES` 新增 `"restart"`、`"dispatch_repo"`、`"react"`（8 个）；
   - `SUBAGENT_DISPATCH_TOOL_PACKAGES` 移除 `"dispatch_repo"`（4 个）；
   - 同步顶部注释（15 主鱼 = 10 直通 + 4 派单 + 1 控制；24 内部；8 停用）。
7. **`src/fish/prompt-inspect.ts`**：导入并 re-export `GROUP_ONLY_TOOL_NAMES`；按 `kind` 精确过滤 `deferred` 残留，`buildDiagnostics` 新增可选参数 `groupOnlyTools?: readonly string[]` 并实现私聊泄露 `GROUP_ONLY_TOOL_NAMES` 的 P0 诊断门禁。

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `node --test test/channel-core-coupling.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/subagent-research.test.ts && npm run typecheck`
Expected: 四个测试文件全绿，`npm run typecheck` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add prompt/messages.md src/tools/config/ src/tools/restart/ src/tools/react/messages.json src/tools/catalog.ts src/tools/loader.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/fish/prompt-inspect.ts test/channel-core-coupling.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts
git commit -m "refactor(tools): 并入 config.restart、下沉 slang_lookup、停用 react 与 dispatch_repo 并实现双向隔离"
```

---

### Task 4: Prompt、文档、全仓测试守卫同步与整体验证

**Depends on:** `Task 3`

**Files:**
- Modify: `prompt/runtime.md:5,9,11`、`prompt/ops.md:1-7`、`prompt/README.md:21,54`（以及排查清理 `prompt/scenes/`、`prompt/personas/` 中残留的 `react` 工具调用指引）
- Modify: `AGENTS.md`（同步主鱼工具面口径：10 直通 + 4 派单 + 1 控制 = 15，群聊 14 / 私聊 10，24 子代理内部包，8 停用包）
- Modify: `README.md`（同步工具清单与 `video` / `slang_lookup` / `react` 口径）
- Modify: `test/tools.test.ts`、`test/prompts.test.ts`、`test/slang-lookup.test.ts`、`test/slang-runtime.test.ts`、`test/async-subagents-e2e.test.ts`、`test/compact.test.ts`、`scripts/prompts.ts`、`scripts/real-model-smoke.ts`

**Interfaces:**
- Consumes: Task 1–3 产出的 15 注册工具面（群聊 14 / 私聊 10）、24 子代理内部包与 8 停用包

- [ ] **Step 1: Update prompts, docs, scripts, and remaining test assertions**

1. `prompt/runtime.md:5,9,11`：去掉 `react` 贴表情表述、去掉独立「翻 EH」「看自己的代码」与主鱼直调 `slang_lookup` 的指引，明确遇到不懂的网络黑话/梗图直接派 `dispatch_research` 核实（内部会查梗百科+联网），EH 画廊/检索归入 `dispatch_research`；同步清理 `prompt/scenes/`、`prompt/personas/` 中残留的 `react` 工具调用表述；同步 `prompt/README.md:21`（「`config` / `restart`」→「`config`」）与 `:54`（「私聊全量」→「私聊静态剔除群聊专属工具」）。
2. `prompt/ops.md`：重启改为 `config` 的 `restart` action，删除第 7 行已过时的 `write`/`read`/`grep` 与仓库读写表述。
3. `AGENTS.md`、`README.md`：更新主鱼工具面口径（10 直通 + 4 派单 + 1 控制 = 15；群聊 14 / 私聊 10；`PRIVATE_ONLY_TOOL_NAMES = [config]`、`GROUP_ONLY_TOOL_NAMES` = 5 个群聊专属工具；`SUBAGENT_INTERNAL_TOOL_PACKAGES` = 24 个；`DISABLED_TOOL_PACKAGES` = 8 个）。
4. 逐条同步测试与脚本断言：
   - `test/tools.test.ts`：`:185` `names.length === 10 + 4 + 1`、`SUBAGENT_INTERNAL_TOOL_PACKAGES` 24 包（含 `slang_lookup`）、`:194` `manifests.size === internal.length + names.length + 8`（且 `mergeToolMessages(manifests, prompts.messages)` 全量 47 包零冲突）、`:198-260` 重写为 4 个 `dispatch_*` 与含 `mode` 的新 `dispatch_research` Schema；
   - `test/prompts.test.ts:108`：核心工具循环数组移除 `"react"`；
   - `test/slang-lookup.test.ts:80` 改为断言 root 主鱼会话不含 `slang_lookup` 并新增 `exposeSubagentInternalTools: true` 子代理视图断言；`:516` 移除 `runtimeMd` 匹配 `/slang_lookup/` 的旧断言；
   - `test/slang-runtime.test.ts:181,236`：两处 `openFish` 补传 `exposeSubagentInternalTools: true` 以继续测子代理视图中的 `slang_lookup` 行为；
   - `test/async-subagents-e2e.test.ts`：清理对已停用 `dispatch_repo` 在主鱼工具面的 E2E 断言（保留 `subagent-repo.test.ts` 内核测试）；
   - `test/compact.test.ts:58`：将 `fauxToolCall("react", …)` 改为存活工具（如 `meme` / `look`）；
   - `scripts/prompts.ts:66,95`：同步 4 个 `dispatch_*` 与群聊/私聊双向静态隔离注释；
   - `scripts/real-model-smoke.ts`：`:536-565` R1 机械阻断靶子从 `restart` 改为群聊可见的主人工具 `watch`（并同步 `:1003-1017` `selfcheck` 的 `watch-guard-configure` 与 `tool-surface-reset`），同步清理 `:610-617` S2 `react` 依赖与 `:720-750` S8/S9 旧 `restart` 断言，以及 `:890-935` 主人工具与工具面清单。

- [ ] **Step 2: Run full verification suite**

Run:
1. `npm run typecheck`
2. `npm run prompts`（确认全部路由 P0=0、P1=0，群聊 Eager=14、私聊 Eager=10、Def=0）
3. `node scripts/verify-free-mode.ts`
4. `node scripts/verify-memory-expire.ts`
5. `npm run itbed:smoke`
6. `npm test`（核实零新增失败，所有工具面/prompt/subagent/video/config/static-tool-surface/slang 测试全绿）
Expected: 1–5 退出码 0；`npm test` 除本机已知预存项外零新增失败。

- [ ] **Step 3: Commit**

```bash
git add prompt/ AGENTS.md README.md test/ scripts/
git commit -m "docs(tools): 同步精简后的 14/10 双向静态工具面提示词、文档与测试守卫"
```

---

## Independent Plan Review Record

- **Reviewer**：`pi-worker heavy`（`zai-coding-cn / glm-5.4`，`thinking: max`，独立只读任务 `82d407d7-e768-4a91-947f-66c5f4ba4404`）
- **核验与收口摘要**：
  - **Critical（5/5 已全部吸收并经源码核验）**：
    - `C1` `src/fish/tool-surface.ts:180` 核心工具硬校验移去 `"react"`（Task 3 Step 3.4）。
    - `C2` `restart_done` 迁入 `prompt/messages.md` 并删 `src/tools/restart/messages.json`（兼顾 `test/tools.test.ts:195` 全量 47 包碰撞校验，Task 3 Step 3.2）。
    - `C3` `dispatch_research` 补全全部 11 键映射（含 `research_eh_timeout`）并经 `mappedDeps` 透传给 `runEhSubagent` 供 `failureOf` 运行期读取 + 补硬超时断言（Task 2 Step 1 & 3）。
    - `C4` 明确 `test/slang-lookup.test.ts:80,516` 与 `test/slang-runtime.test.ts:181,236` 改造口径（Task 4 Step 1.4）。
    - `C5` 明确 `test/prompts.test.ts:108` 移除 `"react"`（Task 4 Step 1.4）。
  - **Suggestion（12/12 已全部吸收）**：
    - `S1` `test/static-tool-surface.test.ts:88-89` 移除 4 个退场工具；`S2` `test/tools.test.ts:185,194,198-260` 逐项同步；`S3` `scripts/real-model-smoke.ts` R1 机械阻断改用 `watch` 并同步 S2/S8/S9/selfcheck；`S4` 修正 `buildBiliVideoReport(client, { bvid, ... }, signal)` 签名；`S5` `browseMaxViewsPerRound` 跳过 `isCardMode`；`S6` `video` card 校验置于 `try` 外免被 `videoErrorText` 吞掉；`S7` 保留 `createDispatchEhTool` 薄壳与既有 `test/subagent-eh.test.ts` 零改动；`S8` `research_eh_task_long` 明确「1000 字以内」；`S9` EH 分流置于 `validateBrowserUrl` 之前；`S10` `buildDiagnostics` 新增 `groupOnlyTools?` 可选参数；`S11` 同步散落注释/文档；`S12` `react_no_target` 迁入 `prompt/messages.md` 并从 `src/tools/react/messages.json` 移除该键。
  - **Minor（8/8 已全部吸收）**：修正规格中 `/new` 与建会话文件引用（M1）及 `FishOptions.react` 必需字段表述（M2）；`isEhDomainUrl` 复用 `EH_HOST_RULES_HTML`（M3）；`scheduleMasterRestart` 落位 `src/tools/config/restart.ts`（M4）；`test/compact.test.ts:58` 换存活工具（M5）；`test/channel-core-coupling.test.ts` 承载 `config(action="restart")` 双闸测试（M6/M8）；清理 `prompt/ops.md:7` 死文案（M7）。
