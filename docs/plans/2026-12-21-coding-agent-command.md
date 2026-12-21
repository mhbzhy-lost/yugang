# `/coding` 闸前直通 Coding Agent Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在统一五件套沙盒基座之上，提供不经过主鱼人格与 `say_*` JSON 束缚的 `/coding` 闸前直通命令，以 Pi 风格极简 Coding Harness（7 工具面 + 原生视觉/产图桥接 + 多轮会话 + 动态表情状态灯 + 首段流式早发 + `yugang-renderer` Markdown 长图卡片）高质量解答群友与主人的专业技术与数理问题。

**Architecture:** `src/commands/coding.ts` 在 `src/commands/index.ts` 白名单槽位（`②e`，非主人静默闸之前）拦截 `/coding`，同步 `scrubRecentMessage` 与主鱼彻底物理隔离；会话状态由进程内 `CodingSessionStore` 按 `chatKey` 维护轻量多轮 `Message[]` 与单调递增 `sandboxEpoch`（`coding:<chatKey>:<epoch>`，闲置 30 分钟自动开新帖或 `/coding new` 重置并销毁旧沙盒）。推理循环 `src/coding/runner.ts` 直接基于 `@earendil-works/pi-ai` `streamSimple`，固定挂载共享五件套（`createBaseSandboxTools`）+ `search` + `browser`（共 7 工具；纯文本模型时动态补第 8 工具 `look`，视觉模型则将本轮及引用附图直传原生 `ImageContent`），流式截取首段纯文本结论早发，并将完整 GFM Markdown（含沙盒产图 `![...](plot.png)` 自动 `readBinary` 转 `data:image/...;base64` 内嵌）交由 `renderer-server` 新增的 `POST /render/markdown` 渲染为 680px 2× DPR PNG 卡片经 `fish.enqueue` 出站。

**Tech Stack:** TypeScript (Node.js >= 22.13, native ESM), `@earendil-works/pi-ai`, `@earendil-works/pi-schema`, `yugang-sandbox` sidecar, `yugang-renderer` headless Chromium CDP sidecar (zero npm dependencies).

**Spec:** 本会话已敲定的 `/coding` 规格契约与仓库 `AGENTS.md`（基于统一五件套沙盒基座 `5cac26b`）。

## Global Constraints

- **零外部新依赖**：`package.json` 不新增任何 npm 包；`renderer-server/` 严格保持零 npm 依赖（仅 `node:` 内置模块），CSP 严格保持 `default-src 'none'; img-src data:; style-src 'unsafe-inline'`，渲染端绝不发起任何外网请求。
- **权限与主鱼隔离红线**：`/coding` 置于 `src/commands/index.ts` 槽位 `②e`（在 `③ 非主人其余一律静默` 之前）；主人任意平台/群聊/私聊可用，非主人仅 **QQ 平台** `.env GROUPS` 白名单群聊可用（`platformOfChatKey(msg.chatKey) === "qq" && isGroupChatKey(msg.chatKey) && codingGroups.has(groupOfChatKey(msg.chatKey))`，微信群同 ID 与私聊非主人一律静默返回 `null`）；命中必须在首个 `await`（`conversationFor`）前同步依次调用 `scrubRecentMessage` 与原子 `tryAcquireCodingLock(chatKey)`（`finally` 释放），回执 `fish.enqueue` 绝不传 `recordTranscript: true`，问答绝不进入主鱼上下文或长期记忆；不设 `/coding stop`，仅支持 `/coding new`（别名 `/coding reset`）。
- **模型角色与思考档位**：`config/models.json` 新增可选对话角色 `coding`（支持 `models.coding`、`models.fallbacks.coding`、`models.byGroup[g].coding`，未配置时沿 `SUBAGENT_ROLE_FALLBACK_CHAIN` 自动回退目标会话 `main` + `fallbacks.main`，接入共享 `ModelCircuitBreaker` 与 `recordSubagentUsage`）；不改 `RoleRef` 结构、不引入 thinking 解耦，推理固定 `reasoning: "low"`。
- **受控配置四处必同步**：新增 `fish.config.json` 热配置块 `coding: { enabled: true, cooldownSeconds: 30, idleResetMinutes: 30, defaultTheme: "dark" }`，必须同步更新 `src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example` 及宿主透传链路。
- **模型可见文案与出口红线**：模型提示词与工具说明统一放在 `agents/coding/{system.md,tools.json}`，机械回执文案放在 `prompt/messages.md`，禁止在 `src/` 硬编码提示词或回执；一切出站消息（首段早发文字、Markdown 渲染卡片、降级纯文本、重置/忙/冷却提示）统一经 `fish.enqueue` + `drainLoop` 入 outbox；纯文本出站必须经 `sanitizeExternalText` 与 `verifiedUrls` 外链过滤；严禁触碰 `src/tools/draw/**`。

## Review Focus

1. **渲染端 XSS 与外链图片出网越界（归属 Task 1 `test/renderer-markdown.test.ts`）**：Markdown 原文含 `<script>`、`<img onerror=...>`、`[x](javascript:...)` 或外链图 `![](https://evil.example/a.png)` 时，HTML 生成器必须全量转义原文 HTML、拒绝非 `data:image/(png|jpeg|webp|gif);base64,` 图片源（降级为纯文本标注）、拒绝危险协议链接，确保零脚本执行与零网络请求。
2. **沙盒产图路径穿越与伪造魔数洗白（归属 Task 4 `test/coding-runner.test.ts`）**：Markdown 引用 `![](../secret.png)`、`![](browser/a.png)`、`![](meme-inbox/a.png)` 或内容为文本的 `![](fake.png)` 时，`extractInlineSandboxImages` 必须拦截越界与禁区前缀、仅从当前 `coding` 沙盒 `readBinary` 读取并用 `sniffImageMagic` 校验真实图片魔数，不合法一律丢弃且不在宿主磁盘留残留文件。
3. **流式首段早发误切代码块与幻觉外链洗白（归属 Task 4 `test/coding-runner.test.ts`）**：首段若包含未闭合围栏代码块 ```` ``` ```` 或超长单段时不触发半截早发；单次 `/coding` 最多触发 1 次首段早发；早发文本与无渲染器降级文本必须经 `sanitizeExternalText` 清洗并剥除未经 `search`/`browser` 核验或用户原消息未出现的第三方 URL。
4. **多轮历史裁剪拆断 `toolCall`/`toolResult` 配对与重置沙盒竞态（归属 Task 3 `test/coding-session-store.test.ts`）**：`CodingSessionStore` 超字符预算裁剪时必须按完整轮（从 `user` 消息到下一条 `user` 消息前）整轮移除，绝不留下孤儿 `toolResult`；`/coding new` 与闲置过期重置必须递增 `sandboxEpoch` 切换全新 `scopeKey`，防止异步 `destroySandboxScope` 误删新开轮次写入的文件。
5. **闸前权限越界、主鱼上下文污染与并发单飞重入（归属 Task 5 `test/coding-command.test.ts`）**：私聊非主人与非白名单群发送 `/coding`（含引用 `@鱼 /coding` 与带图 `[图片 ...] /coding`）必须静默 `null`；白名单命中必须在首个 `await` 前同步执行 `scrubRecentMessage` 与 `inFlight.add(chatKey)`，并发第二条返回 `coding_in_flight` 且不污染在途会话历史。

---

### Task 1: `renderer-server/` Markdown 卡片渲染路由（`POST /render/markdown`）与宿主客户端

**Depends on:** `none`

**Files:**
- Create: `renderer-server/markdown-template.mjs`
- Modify: `renderer-server/cdp.mjs`
- Modify: `renderer-server/server.mjs`
- Create: `src/screenshot/markdown-client.ts`
- Test: `test/renderer-markdown.test.ts`

**Interfaces:**
- Produces:
  - `renderer-server/markdown-template.mjs`:
    - `export const MARKDOWN_RENDER_WIDTH_CSS = 680;`
    - `export const MARKDOWN_MAX_RENDER_HEIGHT = 10_000;`
    - `export function validateMarkdownPayload(raw): ValidatedMarkdownPayload`（校验 `markdown: string` 非空且 `<= 120_000` 字符；可选 `title <= 80`、`subtitle <= 120`、`footer <= 120`、`theme: "light" | "dark"` 默认 `"dark"`；可选 `images: Record<string, string>` 最多 8 项，每项 key 为规范化相对路径、value 严格匹配 `/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/` 且长度 `<= 8_500_000`，非法抛带 `isPayloadError` 标记的 `PayloadValidationError`）
    - `export function renderMarkdownCardHtml(payload: ValidatedMarkdownPayload): string`（零依赖 GFM 子集转 HTML：标题 `h1..h6`、围栏代码块含语言标签与关键字/字符串/注释/数字正则 token 着色、行内代码、GFM 对齐表格、引用块、有序/无序/任务列表、分割线、粗斜体/删除线、`images[src]` 或合法 `data:image/` 内嵌图、其余外链图/链接仅作转义文本展示；内置亮暗双主题样式与严格 CSP `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`）
  - `renderer-server/cdp.mjs`:
    - `renderHtmlToPngViaCdp(html, opts?: { executablePath?: string, width?: number, maxHeight?: number, signal?: AbortSignal, maxTimeoutMs?: number })`（`width` 缺省 `RENDER_WIDTH_CSS = 440`，`maxHeight` 缺省 `MAX_RENDER_HEIGHT = 8000`）
  - `renderer-server/server.mjs`:
    - 支持 `POST /render/markdown`（与 `/render/qq-messages` 共用 Bearer 鉴权、`maxBodyBytes` 与同一个 `acquireSlot()` 单飞有界队列，传 `width: MARKDOWN_RENDER_WIDTH_CSS, maxHeight: MARKDOWN_MAX_RENDER_HEIGHT`）
  - `src/screenshot/markdown-client.ts`:
    - `export interface MarkdownRenderPayload { markdown: string; title?: string; subtitle?: string; footer?: string; theme?: "light" | "dark"; images?: Readonly<Record<string, string>>; }`
    - `export async function renderMarkdownPng(payload: MarkdownRenderPayload, deps: RendererClientDeps, signal?: AbortSignal): Promise<RenderedPng>`（请求 `POST ${rendererUrl}/render/markdown`，默认超时 `25_000`ms，校验 `image/png` 与 PNG 魔数，复用 `SCREENSHOTS_MEDIA_ROOT/<ts>-<rand>.png` 原子落盘与清理）

- [ ] **Step 1: 在 `test/renderer-markdown.test.ts` 编写失败单测（含 Review Focus #1）**

覆盖：
1. `validateMarkdownPayload` 拒绝空 `markdown`、超长 `markdown`、非 `data:image/...;base64,` 的 `images` 值、`> 8` 张图片；
2. `renderMarkdownCardHtml` 正确渲染标题、围栏代码块（含 HTML 特殊字符 `<>&"` 不坏且带代码高亮 `<span>`）、GFM 表格、嵌套列表与 `images["plot.png"]` 内嵌 `<img>`；
3. **Review Focus #1**：输入含 `<script>alert(1)</script>`、`<img src=x onerror=alert(1)>`、`[xss](javascript:alert(1))`、`![ leak ](https://evil.example/p.png)` 时，输出 HTML 不含可执行标签、无 `javascript:` href、无外链 `<img src="https://...">`，且含严格 CSP meta；
4. `createRendererServer` 的 `POST /render/markdown` 验证 401 未授权、400 非法 payload、429 与 `/render/qq-messages` 共享单飞队列上限、200 返回 PNG 且透传 `width: 680, maxHeight: 10000`；
5. `renderMarkdownPng` 校验 PNG 魔数、原子落盘 `screenshots/<ts>-<hex>.png` 并正确识别 `X-Yugang-Truncated: 1`。

- [ ] **Step 2: 运行单测确认红灯失败**

Run: `node --test test/renderer-markdown.test.ts`
Expected: FAIL（`markdown-template.mjs` 与 `markdown-client.ts` 尚不存在）

- [ ] **Step 3: 实现 `renderer-server/markdown-template.mjs`、扩展 `cdp.mjs` / `server.mjs` 并实现 `src/screenshot/markdown-client.ts`**

关键细节：
- `cdp.mjs` 的 `clampRenderHeight(measuredHeight, maxHeight = MAX_RENDER_HEIGHT)` 与 `buildCaptureScreenshotParams(height, width = RENDER_WIDTH_CSS)` 参数化，`server.mjs` 默认 `renderHtmlToPng` 将 `width` / `maxHeight` 透传给 `renderHtmlToPngViaCdp`，确保既有 `test/renderer-*.test.ts` / `test/screenshot-*.test.ts` 100% 兼容；
- 代码高亮采用单遍组合正则 tokenizer（注释 / 字符串 / 数字 / 常见语言关键字互不二次替换，每段先 `escapeHtml` 再包 `<span class="tok-...">`，避免高亮器自身引入 HTML 注入）。

- [ ] **Step 4: 运行渲染与既有截图单测确认全绿**

Run: `node --test test/renderer-markdown.test.ts test/renderer-server.test.ts test/renderer-compose.test.ts test/screenshot-tool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add renderer-server/ src/screenshot/markdown-client.ts test/renderer-markdown.test.ts
git1 commit -m "feat(renderer): 新增 /render/markdown 代码卡片渲染路由与客户端"
```

---

### Task 2: `models.coding` 可选角色扩展与 `fish.config.json` `coding` 热配置四处同步

**Depends on:** `none`

**Files:**
- Modify: `src/model/config-schema.ts`
- Modify: `src/model/config.ts`
- Modify: `src/fish-config.ts`
- Modify: `src/tools/config/schema.json`
- Modify: `src/tools/config/TOOL.md`
- Modify: `fish.config.example`
- Test: `test/coding-config.test.ts`

**Interfaces:**
- Produces:
  - `SubagentDialogueRole` / `SubagentModelRole` / `FallbackModelRole` 包含 `"coding"`；`SUBAGENT_ROLE_FALLBACK_CHAIN.coding = fallbackHops("main")`
  - `CodingConfig`: `{ enabled: boolean; cooldownSeconds: number; idleResetMinutes: number; defaultTheme: "light" | "dark" }`
  - `DEFAULT_CODING_CONFIG`: `{ enabled: true, cooldownSeconds: 30, idleResetMinutes: 30, defaultTheme: "dark" }`
  - `FishConfig.coding: CodingConfig`（`FISH_CONFIG_FIELDS` 注册 `{ name: "coding", effect: "hot", check: checkCodingBlock }`）

- [ ] **Step 1: 在 `test/coding-config.test.ts` 编写失败单测**

覆盖：
1. `config/models.json` 未配 `models.coding` 时，`resolveSubagentModelChain` 对 `"coding"` 自动回落到该会话生效的 `main` + `fallbacks.main`；显式配置 `models.coding`、`fallbacks.coding` 与 `byGroup[g].coding` 时按优先级解析并去重；
2. `fish.config.json` 缺省加载 `DEFAULT_CODING_CONFIG`；热修改 `coding.cooldownSeconds`（合法范围 `0..600`）、`coding.idleResetMinutes`（合法范围 `5..240`）、`coding.defaultTheme`（`"light" | "dark"`）生效，越界值、未知子键或疑似 API key 凭据串被 `checkCodingBlock` 拒绝；
3. `src/tools/config/schema.json`（角色与兜底枚举纳入 `"coding"`）、`src/tools/config/TOOL.md`（同步角色数量与 `coding` 字段白名单）与 `fish.config.example` 均完整对齐，并补 `config` 工具级 schema/执行测试。

- [ ] **Step 2: 运行单测确认红灯失败**

Run: `node --test test/coding-config.test.ts`
Expected: FAIL

- [ ] **Step 3: 在 `src/model/{config-schema,config}.ts`、`src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example` 完成实现**

严格对照 `screenshot: ScreenshotConfig` 的校验风格实现 `checkCodingBlock`（校验未知键、类型、整数区间，并对字符串值跑凭据扫描）。

- [ ] **Step 4: 运行配置与模型配置测试确认通过**

Run: `node --test test/coding-config.test.ts test/fish-config-schema.test.ts test/config-models.test.ts test/model-config-schema.test.ts test/config-tool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/model/config-schema.ts src/model/config.ts src/fish-config.ts src/tools/config/schema.json src/tools/config/TOOL.md fish.config.example test/coding-config.test.ts
git1 commit -m "feat(config): 新增 coding 模型角色回落链与热配置字段"
```

---

### Task 3: `agents/coding/` 极简提示词包、回执文案与 `CodingSessionStore` 多轮会话管理

**Depends on:** `Task 2`

**Files:**
- Create: `agents/coding/system.md`
- Create: `agents/coding/tools.json`
- Modify: `src/prompt/index.ts`
- Modify: `prompt/messages.md`
- Create: `src/coding/session-store.ts`
- Test: `test/coding-session-store.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `agents/coding/system.md`（模板变量：`{{modelLabel}}`、`{{currentDate}}`、`{{visionNote}}`）：Pi 风格 ~25 行极简技术/编程助手 System Prompt（客观严谨、实证优先；调用工具前不输出寒暄过渡语；最终回答首段用 1~3 句纯文本直接给出核心结论，空一行再展开代码/表格/推导；`search` 仅查最新外部事实，`browser` 仅在用户给出明确 URL 或 `search` 摘要缺失关键原文时调用；沙盒内生成的图片以相对路径 `![说明](plot.png)` 写入 Markdown）
  - `agents/coding/tools.json`：声明 `search`、`browser`、`look` 三个非基座工具的描述与参数 Schema（五件套由 `createBaseSandboxTools` 单一真源注入，不在 `tools.json` 重复抄写）
  - `prompt/messages.md` 新增键：`coding_disabled`、`coding_usage_hint`、`coding_in_flight`、`coding_cooldown`、`coding_reset_done`、`coding_failed`、`coding_empty`
  - `src/coding/session-store.ts`:
    - `export function codingSandboxScopeOf(chatKey: string, epoch: number): string`（返回 `"coding:${chatKey}:${epoch}"`）
    - `export interface CodingSessionSnapshot { readonly chatKey: string; readonly epoch: number; readonly scopeKey: string; readonly messages: readonly Message[]; readonly turnCount: number; readonly expiredReset: boolean; }`
    - `export class CodingSessionStore`（构造接收 `{ maxChars?: number; maxSessions?: number; now?: () => number; onDestroyScope?: (scopeKey: string) => void }`；默认 `maxChars = 96_000`、`maxSessions = 64`；内部维护独立于 LRU 表之外的单调递增 `nextEpoch` 保证淘汰后永不复用旧 `scopeKey`；提供 `prepareTurn(chatKey: string, idleResetMs: number): CodingSessionSnapshot`（标记该会话 `active` 免被 LRU 淘汰）、`commitTurn(chatKey: string, epoch: number, appended: readonly Message[]): void`、`releaseTurn(chatKey: string, epoch: number): void`（`finally` 必调，释放 `active` 标记）、`reset(chatKey: string): { hadHistory: boolean; destroyedScopeKey?: string }`、`size(): number`）

- [ ] **Step 1: 在 `test/coding-session-store.test.ts` 与 `test/prompts.test.ts` 编写失败单测（含 Review Focus #4）**

覆盖：
1. `loadAgentBundle(AGENTS_ROOT, "coding")` 成功加载 `system.md` 与 `tools.json`（3 个非基座工具声明），`src/prompt/index.ts` 的 `AGENT_FILES` 与 `test/prompts.test.ts` 的 `AGENT_DIRS` 同步登记 `"coding"`；`prompt/messages.md` 含全部 7 个 `coding_*` 回执键；
2. 连续多轮 `prepareTurn` + `commitTurn` + `releaseTurn` 保留同一 `epoch` 与 `scopeKey`；闲置超过 `idleResetMs` 后下次 `prepareTurn` 返回 `expiredReset: true`、空 `messages`、递增 `epoch`，并异步回调 `onDestroyScope(oldScopeKey)`；
3. **Review Focus #4**：
   - 包含 `user → assistant(toolCall) → toolResult → assistant(final)` 的多轮历史在超出 `maxChars` 裁剪时，按完整轮（从 `user` 起算）整轮淘汰最旧轮次，裁剪后首条恒为 `role === "user"` 且不存在任何孤儿 `toolResult`；
   - `reset(chatKey)` 递增全局 `nextEpoch` 并触发 `onDestroyScope(oldScopeKey)`；若旧轮次晚到的 `commitTurn(chatKey, oldEpoch, ...)` 尝试写回，因 `epoch` 不匹配被直接丢弃；
   - `maxSessions: 1` 下两路 `active` 会话并发时 LRU 跳过 `active` 不淘汰在途会话；空闲会话被淘汰后重建相同 `chatKey` 时获得新 `epoch` 绝不与旧 `scopeKey` 碰撞。

- [ ] **Step 2: 运行单测确认红灯失败**

Run: `node --test test/coding-session-store.test.ts test/prompts.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/coding/{system.md,tools.json}`、`prompt/messages.md`、`src/prompt/index.ts` 与 `src/coding/session-store.ts`**

确保 `agents/coding/system.md` 不出现任何主鱼工具名（`say_*`）或旧 `sandbox_*` 工具名，通过 `test/prompts.test.ts` 全部静态契约检查。

- [ ] **Step 4: 运行单测与 `npm run prompts` 确认通过**

Run: `node --test test/coding-session-store.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS，`npm run prompts` 退出码 0

- [ ] **Step 5: Commit**

```bash
git1 add agents/coding/ prompt/messages.md src/prompt/index.ts src/coding/session-store.ts test/coding-session-store.test.ts test/prompts.test.ts
git1 commit -m "feat(coding): 新增 coding 提示词包与多轮会话沙盒生命周期管理"
```

---

### Task 4: `/coding` 核心推理运行器（7 工具装配、原生视觉/动态 `look` 桥接、流式首段早发与沙盒产图内嵌）

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Create: `src/coding/tools.ts`
- Create: `src/coding/runner.ts`
- Test: `test/coding-runner.test.ts`

**Interfaces:**
- Consumes: `createBaseSandboxTools` (`src/subagents/sandbox-base.ts`), `execSearchKernel` (`src/tools/search/tool.ts` — 扩展或新增类型化包装显式返回 `SearchSuccess.sources` 对应的 `verifiedUrls`), `runBrowserSubagent` / `createBrowserSandboxSink` (`src/browser/`，传入 `browserClient: BrowserClient` 并归并 `result.usage`), `describeImage` (`src/media/describe.ts` — 描述文本须经 `sanitizeExternalText(text, { maxLen: 2000 })` 清洗且不登记 URL), `shrinkForModelAsync` (`src/media/shrink-image.ts`), `sniffImageMagic` (`src/media/image-ops.ts`), `runWithModelFallback` (`src/model/fallback.ts`), `modelSupportsImage` (`src/model/config.ts`)
- Produces:
  - `export type CodingPhase = "thinking" | "tooling" | "rendering" | "done" | "error";`
  - `export interface CodingQuotedInput { readonly sender?: string; readonly text?: string; readonly images?: readonly string[]; }`
  - `export interface RunCodingTurnInput { readonly chatKey: string; readonly scopeKey: string; readonly prompt: string; readonly ownImages?: readonly string[]; readonly quoted?: CodingQuotedInput; readonly history: readonly Message[]; readonly candidates: readonly SubagentModelRef[]; readonly models: SubagentModels & { readonly supportsImage?: (ref: SubagentModelRef) => boolean }; readonly prompts: PromptSet; readonly agentsRoot?: string; readonly mediaRoot: string; readonly sandboxClient?: SandboxClient; readonly browserEnabled?: boolean; readonly browserClient?: BrowserClient; readonly browserChain?: readonly SubagentModelRef[]; readonly visionModel?: SubagentModelRef; readonly visionFallbacks?: readonly SubagentModelRef[]; readonly searchKey?: string; readonly geminiSearch?: GeminiSearchConfig; readonly xSearchProxy?: string; readonly modelCircuit?: ModelCircuitBreaker; readonly extraSecrets?: readonly string[]; readonly now?: () => number; readonly signal?: AbortSignal; readonly onPhase?: (phase: CodingPhase) => void | Promise<void>; readonly onLeadParagraph?: (leadText: string) => void | Promise<void>; }`
  - `export interface RunCodingTurnResult { readonly status: "ok" | "failed" | "aborted"; readonly fullMarkdown: string; readonly sanitizedPlainText: string; readonly leadSentText?: string; readonly shouldRenderCard: boolean; readonly inlineImages: Readonly<Record<string, string>>; readonly verifiedUrls: readonly string[]; readonly appendedMessages: readonly Message[]; readonly activeModel?: SubagentModelRef; readonly usage: readonly SubagentUsageEntry[]; readonly steps: number; readonly error?: string; }`
  - `export async function runCodingTurn(input: RunCodingTurnInput): Promise<RunCodingTurnResult>`
  - `export function shouldRenderMarkdownCard(markdown: string, hasInlineImages: boolean): boolean`（含围栏代码块 ```` ``` ````、GFM 表格行、内嵌沙盒图片、标题/多级列表，或字数 `> 320` 时返回 `true`；简短纯文本回答返回 `false`）
  - `export async function extractInlineSandboxImages(markdown: string, client: SandboxClient | undefined, scopeKey: string, signal?: AbortSignal): Promise<Record<string, string>>`（去重最多 8 张、单张原始字节 ≤ 4 MiB、累计原始字节 ≤ 8 MiB，超限静默丢弃）

- [ ] **Step 1: 在 `test/coding-runner.test.ts` 编写失败单测（含 Review Focus #2 / #3）**

覆盖：
1. **工具面精确性**：当前候选模型 `supportsImage === true` 时，送模 `tools` 精确为 **7 个**（`read`, `write`, `edit`, `grep`, `bash`, `search`, `browser`），当条与引用附图经围栏 + 压图后直接作为 `ImageContent` 拼进 `UserMessage.content`；当 `supportsImage === false` 时，送模 `tools` 自动补挂第 8 个 `look` 工具并在 user 帧附合法 `inbound/*` 引用路径，且 `look` 读沙盒图生成的临时文件在 `finally` 被 `rmSync` 清理；
2. **`browser` 沙盒落点**：调用 `browser` 工具时，`createBrowserSandboxSink` 写入当前 `scopeKey`（`coding:<chatKey>:<epoch>`），且 `verifiedFinalUrls` 合入 `result.verifiedUrls`；
3. **Review Focus #2（沙盒产图路径围栏与魔数核验）**：Markdown 含 `![正弦波](plot.png)`、`![偷渡](../etc/passwd.png)`、`![禁区](browser/snap.png)`、`![收件箱](meme-inbox/x.png)`、`![伪造](fake.png)`（内容为 `"not an image"`）时，`extractInlineSandboxImages` 仅对 `plot.png` 与 `fake.png` 调 `client.readBinary`，且仅 `plot.png`（真实 PNG 魔数）生成 `data:image/png;base64,...`，其余全部被静默忽略；
4. **Review Focus #3（流式首段早发与外链防洗白）**：
   - 流式输出 `"核心结论：该死锁由锁顺序反转引起。详情见 https://hallucinated.example/bug 与 https://verified.example/doc\n\n\`\`\`rust\nfn main() {}\n\`\`\`"`（其中仅 `verified.example` 在 `search` 返回的 `verifiedUrls` 中）时，`onLeadParagraph` 在收到 `\n\n` 时立即触发 **1 次**，早发文本保留已核验链接并中和未核验幻觉链接；
   - 若首段一上来就是 ```` ```python\nprint(1)\n\nprint(2)\n``` ````（未闭合代码块内的 `\n\n`），**绝不**触发半截早发；
   - 简短两句话纯文本（`< 320` 字、无代码块/表格/图片）返回 `shouldRenderCard: false`，含代码块/表格/产图或长文返回 `shouldRenderCard: true`；
5. 多轮历史衔接：`result.appendedMessages` 完整保留本轮 `user` + 中间 `assistant(toolCall)` + `toolResult` + 最终 `assistant`，可直接交给 `CodingSessionStore.commitTurn`。

- [ ] **Step 2: 运行单测确认红灯失败**

Run: `node --test test/coding-runner.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/coding/tools.ts` 与 `src/coding/runner.ts`**

关键细节：
- 最大工具步数 `CODING_MAX_STEPS = 12`，单轮总超时 `CODING_TIMEOUT_MS = 180_000`；
- 候选链熔断严格复用 `runWithModelFallback`（含 `selectCandidates` / `recordSuccess` / `recordFailure` / `releaseProbe`），一旦已执行过任意工具则禁止 failover 重试；每次候选 attempt 均按当前模型的 `supportsImage` 重新构建 `tools` 与 `UserMessage.content`（支持 `vision → text` 与 `text → vision` 异构兜底）；
- 纯文本出站（首段早发与无渲染器降级纯文本）使用**保留换行与缩进、足够大 `maxLen`（如 12_000）**的清洗包装（剔除 bidi / 零宽 / 控制字符与密钥，不折叠代码块换行与缩进），再执行 `verifiedUrls` 白名单过滤（仅放行用户原始输入自带的 URL 与本轮 `search` / `browser` 显式返回的 `verifiedUrls`）。

- [ ] **Step 4: 运行单测确认通过**

Run: `node --test test/coding-runner.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/coding/tools.ts src/coding/runner.ts test/coding-runner.test.ts
git1 commit -m "feat(coding): 实现 7 工具推理运行器、流式首段早发与产图桥接"
```

---

### Task 5: `/coding` 闸前命令处理器、唯一路由器接线与动态表情状态灯

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `src/commands/coding.ts`
- Modify: `src/commands/index.ts`
- Modify: `src/inbound/pipeline.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/app/runtime.ts`
- Test: `test/coding-command.test.ts`

**Interfaces:**
- Produces:
  - `src/commands/coding.ts`:
    - `export function isCodingCommandText(text: string): boolean`
    - `export function parseCodingCommand(text: string): { kind: "ask"; prompt: string } | { kind: "reset" } | { kind: "empty" } | null`（识别 `/coding`、`/coding new`、`/coding reset`，兼容前置 `[图片 ...]` 占位符与引用自动前缀 `@昵称 /coding ...`；不支持 `stop`）
    - `export function codingCommandAllowed(msg: ChannelMessage, master: string | MasterMap, codingGroups?: ReadonlySet<string>): boolean`（主人任意会话 `true`；非主人仅 `platformOfChatKey(msg.chatKey) === "qq" && isGroupChatKey(msg.chatKey)` 且群号命中 `codingGroups` 为 `true`，微信群同 ID 与私聊非主人一律 `false`）
    - `export const CODING_STATUS_EMOJIS = Object.freeze({ thinking: "托腮", tooling: "闪电", rendering: "茶", done: "OK", error: "晕" })`（全部经 `resolveQqEmojiInput` 解析标准 ID，平台无 `react` 能力或调用失败时静默忽略）
    - `export async function runCodingCommand(input: CodingCommandInput, deps: CodingCommandDeps): Promise<string>`
  - `src/commands/index.ts`:
    - 槽位 `②e /coding`（紧随 `②d /avscan` 后、`③ 非主人其余一律静默` 前）：未命中权限静默 `null`；命中权限后在首个 `await` 前**同步依次**执行 `deps.scrubRecentMessage(...)` 与原子 `tryAcquireCodingLock(msg.chatKey)`（若已被占用直接 `await conversationFor` 后回 `coding_in_flight`），再 `await deps.conversationFor(msg.chatKey)` 并执行 `runCodingCommand`（`finally` 释放锁）；所有 `fish.enqueue` 严禁传 `recordTranscript: true`

- [ ] **Step 1: 在 `test/coding-command.test.ts` 编写失败单测（含 Review Focus #5）**

覆盖：
1. **Review Focus #5（权限、隔离与单飞）**：
   - 主人在私聊与任意群可用；QQ 白名单群友在 `GROUPS` 群内可用（含 `@鱼 /coding 看看` 与 `[图片: inbound/a.png] /coding 分析报错`）；**微信群与 QQ 白名单群同 ID**、非白名单 QQ 群与私聊非主人一律返回 `null`（不调模型、不剔 recent、不发回执）；
   - 使用 deferred `conversationFor` 验证严格顺序 `scrub → acquire → conversationFor`；同一 `chatKey` 第一条 `/coding` 在 `conversationFor` 未 resolve 时，第二条 `/coding`（或 `/coding new`）立即判忙并经 `fish.enqueue` 回 `coding_in_flight`，不破坏在途 `CodingSessionStore`；
2. 子命令与边界：
   - `/coding new` / `/coding reset` 清空当前 `chatKey` 历史、触发 `destroySandboxScope` 并回 `coding_reset_done`（不扣冷却）；
   - 裸 `/coding` 无正文但有引用消息或附图时正常放行分析；既无正文又无引用/附图时回 `coding_usage_hint`（不扣冷却）；
   - 非主人受 `coding.cooldownSeconds` 冷却约束（主人豁免；执行失败回滚冷却）；`coding.enabled === false` 时回 `coding_disabled`；
3. 双段出站与降级：
   - 长代码块回答：表情状态灯依次切 `托腮(212) → 闪电(54) → 茶(171) → OK(124)`，流式首段以 `cmd-coding-...-lead` 经 `fish.enqueue` 早发，完整 Markdown 经 `renderMarkdownPng` 渲染后以 `OutboundPayload.media = "screenshots/..."`（键 `cmd-coding-...-card`）入队；
   - 简短纯文本回答（`shouldRenderCard === false`）：若首段未早发则直接发纯文本（键 `cmd-coding-...-text`），若首段已覆盖全文则不重复发第二条，零多余渲染请求；
   - `RENDERER_URL` 未配置或 `renderMarkdownPng` 抛出除外部 abort 外的任意 `ScreenshotRenderError`（401/413/429/503/timeout/非 PNG）时：优雅降级为经 `fish.enqueue` 发送保留换行与缩进的清洗纯文本（若首段已发则只补发剩余正文，不丢回答），表情状态灯仍正常收口。

- [ ] **Step 2: 运行单测确认红灯失败**

Run: `node --test test/coding-command.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/commands/coding.ts` 并完成 `index.ts`、`inbound/pipeline.ts`、`app/boot.ts`、`app/runtime.ts` 端到端装配**

严格遵守 `AGENTS.md` §1 架构边界：
- `src/index.ts` 与 `src/harness.ts` **一行不改**；
- `src/app/runtime.ts` 只传懒取值 getter（`codingGroups: state.config.groups`、`codingConfig: () => state.fishConfig().config.coding`、`codingChainOf: (chatKey) => ...`、`renderMarkdownCard`、`reactToMessage`），不在 `runtime.ts` 写任何命令解析或权限逻辑。

- [ ] **Step 4: 运行命令测试与入口装配守卫测试确认通过**

Run: `node --test test/coding-command.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/channel-core-coupling.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/commands/coding.ts src/commands/index.ts src/inbound/pipeline.ts src/app/boot.ts src/app/runtime.ts test/coding-command.test.ts
git1 commit -m "feat(commands): 接入 /coding 闸前直通命令、状态灯与卡片出站"
```

---

### Task 6: 文档契约同步与全仓三大门禁验收

**Depends on:** `Task 5`

**Files:**
- Modify: `AGENTS.md`
- Modify: `README.md`
- Modify: `config/models.example.json`

**Interfaces:**
- Produces: 与最新实现完全一致的仓库契约文档，以及 `npm run prompts`、`npm run typecheck`、`npm test` 全绿闭环。

- [ ] **Step 1: 更新 `AGENTS.md`、`README.md` 与 `config/models.example.json`**

同步补充：
1. `AGENTS.md` §1 机械 `/` 指令槽位顺序（含 `②e /coding`）、§2 `agents/coding/` 独立提示词包与 `renderer` `POST /render/markdown` 端点、§4 `models.coding` 可选角色与 `fish.config.json` `coding` 热配置块；
2. `README.md` 命令说明与架构概览补充 `/coding`；
3. `config/models.example.json` 展示可选 `"coding"` 角色示例（与 `main` 同 provider/model，便于开箱参考）。

- [ ] **Step 2: 运行全仓三大门禁完整验收**

Run: `npm run prompts && npm run typecheck && npm test`
Expected:
- `npm run prompts` 退出码 `0`（主鱼工具面不变：20 eager / 34 包，所有路由 `P0 = 0`；`agents/coding` 审计通过）；
- `npm run typecheck` 退出码 `0`；
- `npm test` 新增与修改的全部单测 100% PASS（零新增失败）。

- [ ] **Step 3: Commit**

```bash
git1 add AGENTS.md README.md config/models.example.json
git1 commit -m "docs(coding): 同步 /coding 命令、模型角色与渲染路由文档契约"
```
