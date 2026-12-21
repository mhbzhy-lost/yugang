# 提醒跨人格唤醒与 EH 检索全链路升级实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 根治切人格后定时提醒唤醒旧会话串台、引用自己消息身份误认及启动 `watch` 串写，同时补齐 EH 子代理的高分/榜单/分类检索、列表评分解析、封禁页识别、链接白名单修复与 `/eh` 闸前无审查直通命令。

**Architecture:** 分为两大协同改动面并在同一隔离 worktree 上按序落地：① 提醒与会话一致性层——`fish.reminder` 保持 `RemindersDoc` 挂原会话以 100% 兼容线上存量任务，但 `due` 相位经宿主 `resolveTarget` 动态唤醒群当前活跃人格会话并在文案中携带设定人格，`remind` 工具按同群跨人格聚合 `list`/`cancel`/`REMIND_CAP`；同步修 `renderQuotedOriginal` 的 `fromSelf` 自标、`boot.ts` 仅加载当前活跃人格 `watch` 及 `/切换人格` 同步刷新 `watch`。② EH 检索与直通层——修 `say_words` 链接白名单按 run 全部 `inputs` 并集查找、`eh_browse` 登记 `e-hentai`/`exhentai` 等价规范链接与起点 URL 纳入 `verifiedUrls`；升级 `eh_browse` 解析列表星级评分、封禁页变体、下一页游标及支持 `popular`/`toplist`/`minRating`/`excludeCategories`/`next`，同步升级 `agents/eh` 提示词与步数上限；新增 `/eh` 闸前机械指令直调本地无审查 `runEhSubagent` 并经 `outbox` 直发。

**Tech Stack:** TypeScript (Node 26 native strip-types), `@earendil-works/pi-durable`, `node:test`, `npm test`, `npm run prompts`.

**Spec:** 本会话已确认的需求与线上取证结论（2026-12-21 飞行雪绒歌友会 `qq:group:659976571` 人格串台与 EH 通道排查）。

## Global Constraints

- 必须遵循 `AGENTS.md` 全部红线：改代码必跑 `npm test`，改 prompt / 工具说明必跑 `npm run prompts`；Git 优先 `git1`，回退 `git`。
- 严禁在 `src/` 内嵌模型提示词或工具使用说明；所有中心文案写入 `prompt/messages.md`（单行、`^[a-z0-9_]+:`、换行用字面 `\n`），且必须在 `src/**/*.ts` 中以 `messages["key"]` 或 `say("key")` 字面量引用，通过 `test/prompts.test.ts` 死文案扫描。
- `agents/eh/tools.json` 的 `eh_browse` 参数 Schema（去除 `description` 后）必须与 `src/tools/eh_browse/schema.json` 深度一致（由 `test/subagent-eh.test.ts` 强断言守卫）。
- 存量线上 `var/fish.db` 兼容性零破坏：`RemindersDoc` 保持 `scope: "conversation"`、`version: 1`；`ReminderItem` / `ReminderInput` 新增字段一律可选；`ReminderHost` 新增回调一律可选，不破坏既有单测桩；不修改 `var/` 或 `.env` 生产本机文件。
- 出口与安全红线：机械命令 `/eh` 回执一律经 `fish.enqueue` 入 `outbox` + `drainLoop()`，禁止直接调用 `emit()`；**命中且放行**（主人或 `EH_GROUPS` 白名单群）的 `/eh` 必须在任何 `await` 前同步调用 `scrubRecentMessage`，绝不把授权 `/eh` 的敏感描述泄漏到云端主鱼会话（未授权的非主人非白名单 `/eh` 与 `/draw` 一致，命令层静默返回 `null` 不做命令拦截）；`/eh` 直发正文必须经 `outcome.verifiedUrls` 链接白名单过滤（复用 `extractLinks` + `seen-links` 归一化），剔除任何未核验外链；Cookie 绝不进日志、摘要或群消息。
- 仓库 `scripts/comfyui/*` 与 `test/comfyui-setup.test.ts` 上已有的未提交改动与本次任务无关，绝不触碰；实施必须在独立 git worktree / 分支进行。

## Review Focus

1. **存量历史提醒（无 `persona` 字段、挂在旧 `conversationId`）到点触发与跨人格取消**：线上 `5278`（`#长征机`）与 `157353`（`#qwen`）的既有提醒没有 `persona` 字段，到点时必须能从会话映射反推出设定人格并唤醒当前 `grok` 会话，且 `grok` 调 `remind(list)` 能看见它们、调 `remind(cancel)` 能取消它们（由 Task 1 测试固定）。
2. **`renderQuotedOriginal` 仅在 `fromSelf === true` 时自标，且不破坏伪造标签中和与非自引模板**：非自引消息（`fromSelf` 缺省或 `false`）必须与现状字节级一致；自引消息里恶意昵称或正文中的 `[主人]` 等标签必须继续被 `neutralizeSpoofedHostTags` 中和（由 Task 2 测试固定）。
3. **多历史人格并发存量下启动加载 `watch` 与 `/切换人格` 刷新**：`ChatsDoc.chats` 同时含默认人格与多个 `#人格` 历史会话且各有不同 `WatchDoc` 时，启动与切换后 `watchedByChat` 必须严格等于当前活跃人格的名单（新人格无名单则清空），且不得破坏 `test/group-model-routing.test.ts` 的 boot 静态守卫（由 Task 2 测试固定）。
4. **异步回注轮发生 `pi-durable` 提交合并时 `seen-links` 仍放行合法 EH 链接，且绝不放行未核验外链**：当 `live.run.inputs` 为 `[otherSubId, subagentSubId]` 且 `pendingSeenUrls` 登记在 `subagentSubId` 上时，`say_words` 必须放行已核验链接（含 `exhentai`↔`e-hentai` 同画廊规范链接），同时继续拒绝任意未核验链接；`tracker.calls === 0` 必须判失败清空 `verifiedUrls`（由 Task 3 测试固定）。
5. **`/eh` 闸前权限闸、防泄密同步 scrub、外链白名单过滤、全局唯一 key 与同群单飞**：非白名单非主人发 `/eh` 必须返回 `null` 且不调 `scrubRecentMessage`；主人或 `EH_GROUPS` 白名单群发 `/eh` 必须在首个 `await` 前同步 scrub、经 `outbox` 直发文本与封面图、绝不放行 `outcome.verifiedUrls` 之外的任意外链（如摘要中夹带 `https://evil.example.com/` 必须被剥离）、用全局唯一 `jobId`（`cmd-eh-<uuid>`）与含 `chatKey` 的 `outbox` 幂等键防跨群碰撞、记录 `outcome.usage`，且同群并发第二条 `/eh` 被单飞锁拒绝（由 Task 5 测试固定）。

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker heavy`（只读，`Kimi-K3.1-Pro`）
- **Findings Applied (1 Critical + 8 Important + 3 Suggestions):**
  - Critical #1：`/eh` 直发正文必须按 `outcome.verifiedUrls` 做外链白名单过滤（复用 `extractLinks` + `seen-links` 归一），并补负向单测。
  - Important #1：同群跨会话 `REMIND_CAP` 增加模块级 per-`baseChatKey` 串行互斥队列，解决 `pi-durable` 事务只检查写入文档版本导致的并发超限。
  - Important #2：明确 `resolveTarget` 已注入但返回 `undefined` 时平稳回退 `runtime.conversation(runtime.conversationId)` 并加单测。
  - Important #3：统一 Global Constraints 与 Review Focus 对未授权 `/eh` 返回 `null` 的表述（与 `/draw` 同构）。
  - Important #4：`/eh` 的 `jobId` 改用 `cmd-eh-${randomUUID()}`、`outbox` 幂等键带 `chatKey`，杜绝跨群同 `messageId` 碰撞 `seen-links` 与 `sentStore`。
  - Important #5：明确 `next` 翻页仅用于 `action="search"`（`popular`/`toplist` 不使用 `next`），补充 `popular`/`toplist` 专用 HTML fixture 测试与 `Non-existing toplist` 检测。
  - Important #6：明确列出需同步更新的既有单测断言（`test/subagent-eh.test.ts:392, 460-472, 558, 620, 757`）。
  - Important #7：`/eh` 直发接入 `recordUsage` 回调（标签 `subagent:eh:cmd`），避免用量漏记。
  - Important #8：`onPersonaSwitched` 刷新 `WatchDoc` 异常隔离（失败记录日志并安全清空，不中断已提交的 `/切换人格` 回执）；`parseEhCommand` 增加 `EH_DISPATCH_TASK_MAX`（1000 字）上限校验。
  - Suggestions：`ehEquivalentUrls` 始终返回双边规范 URL（不原样透传带非默认端口/query 的输入）；`agents/eh/system.md` 措辞改为通道中立；`/eh` 剥离 footer 与未核验外链后若正文为空且无图走 `cmd_eh_empty`。

---

## File Structure

| 文件 | 职责 | 所属任务 |
| --- | --- | --- |
| `src/tools/remind/task.ts` | `ReminderItem`/`ReminderInput` 加可选 `persona`；`ReminderHost` 加可选 `resolveTarget`；`renderReminderDue` 支持跨人格模板；`due` 动态唤醒活跃会话 | Task 1 |
| `src/tools/remind/tool.ts` | `add` 写入 `persona` 并按同群聚合校验 `REMIND_CAP`；`list`/`cancel` 经 `ChatsDoc` 跨同群历史会话读写 | Task 1 |
| `src/tools/remind/messages.json` & `TOOL.md` | 列表展示设定人格文案与工具说明同步 | Task 1 |
| `prompt/messages.md` | 新增 `reminder_due_cross`、`reminder_due_cross_targeted`、`quoted_original_self`、`quoted_original_forward_self`、`cmd_eh_*` 并更新 `cmd_unknown` | Task 1, 2, 5 |
| `src/app/boot.ts` | 注入 `reminderTask` 的 `resolveTarget`；修复启动 `WatchDoc` 仅装载各群当前活跃人格 | Task 1, 2 |
| `src/channel/model-input.ts` | `renderQuotedOriginal` 增加 `quoted.fromSelf === true` 自标分支 | Task 2 |
| `src/commands/admin.ts`, `src/commands/index.ts`, `src/inbound/pipeline.ts`, `src/app/runtime.ts` | `/切换人格` 成功后经回调同步刷新当前活跃人格的 `WatchDoc` 到 `watchedByChat`；接入 `/eh` ②c 槽位与依赖透传 | Task 2, 5 |
| `src/tools/say-shared.ts`, `src/tools/say_words/tool.ts` | `SayRound` 携带 `roundIds`（`live.run.inputs` 全部 id），链接白名单查所有 `roundIds` 的 `seenLinksOf` 并集 | Task 3 |
| `src/subagents/eh/index.ts` | 起点规范 `url` 显式并入成功结局 `verifiedUrls`；收紧 `tracker.calls === 0` 判失败；`EH_SUBAGENT_MAX_STEPS` 提到 12 | Task 3, 4 |
| `src/tools/eh_browse/parser.ts` | 补全封禁页变体识别、列表 `<div class="ir">` 星级评分解析、下一页 `next` 游标解析、`popular`/`toplist`/`minRating`/`excludeCategories`/`next` URL 构造 | Task 4 |
| `src/tools/eh_browse/tool.ts`, `schema.json`, `TOOL.md`, `agents/eh/tools.json`, `agents/eh/system.md` | 登记双站等价规范画廊/阅读页链接；暴露 `popular`/`toplist` 与过滤/翻页参数及列表评分回显；升级 EH 子代理精准检索与避雷指南 | Task 3, 4 |
| `src/commands/eh.ts`, `src/app/state.ts`, `.env.example` | 新增 `/eh` 闸前直通命令（解析/权限闸/单飞锁/直调 `runEhSubagent`/outbox 直发文本+封面）与 `EH_GROUPS` 环境配置 | Task 5 |
| `test/remind-cross-persona.test.ts`, `test/commands-eh.test.ts`, 既有单测 | 全链路单元测试与回归守卫 | Task 1–5 |

---

### Task 1: 提醒跨人格唤醒当前活跃人格与设定人格记录

**Depends on:** `none`

**Files:**
- Modify: `src/tools/remind/task.ts`
- Modify: `src/tools/remind/tool.ts`
- Modify: `src/tools/remind/messages.json`
- Modify: `src/tools/remind/TOOL.md`
- Modify: `prompt/messages.md:123-128`
- Modify: `src/app/boot.ts:335-350`
- Test: `test/remind-cross-persona.test.ts` (Create), `test/tools.test.ts` (Verify / extend if needed)

**Interfaces:**
- Produces:
  - `ReminderItem.persona?: string`, `ReminderInput.persona?: string` in `src/tools/remind/task.ts`
  - `ReminderTargetResolution = { conversation: { submit: ... }; originPersona?: string; activePersona?: string }`
  - `ReminderHost.resolveTarget?: (originConversationId: number) => Promise<ReminderTargetResolution | undefined>` in `src/tools/remind/task.ts`
  - `renderReminderDue(messages, input, options?: { activePersona?: string; originPersona?: string }): string` in `src/tools/remind/task.ts`
  - `prompt/messages.md` keys: `reminder_due_cross`, `reminder_due_cross_targeted`
  - `src/tools/remind/messages.json` key: `remind_list_persona` (e.g. `（由 {{persona}} 设定）`)

- [ ] **Step 1: Write failing tests in `test/remind-cross-persona.test.ts`**

覆盖以下场景：
1. `renderReminderDue` 同人格或未传 `activePersona` 走原 `reminder_due` / `reminder_due_targeted`；当 `originPersona="qwen"` 且 `activePersona="grok"` 时走 `reminder_due_cross` / `reminder_due_cross_targeted`，输出包含 `qwen` 与 `{{by}}` / `{{note}}`（有 target 时含 `mentions @`）；
2. `makeReminderTask` `due` 相位：任务挂在旧会话 `157353`（且存量 `ReminderInput` 无 `persona` 字段），`host.resolveTarget(157353)` 返回活跃会话 `200685`（`originPersona: "qwen"`, `activePersona: "grok"`）：
   - `submit` 只调用在活跃会话 `200685` 上，旧会话 `157353` 零 `submit`；
   - 注入文案含 `qwen` 跨人格提示；
   - 取消检查与一次性/周期清单维护仍正确读写 `157353` 的 `RemindersDoc`；
   - `resolveTarget` 未提供、或已提供但返回 `undefined` 时，均平稳退回原行为提交到 `runtime.conversation(runtime.conversationId)`；
3. `createRemindTool`：
   - `add` 自动记录 `persona`（从 `deps.sessionScopeOf` 获取）进 `ReminderInput` 和 `RemindersDoc.items`；同群不同人格会话已有 8 条活提醒时（含并发 `add`），新人格 `add` 被 per-`baseChatKey` 互斥 + `REMIND_CAP` 拒绝；
   - `list` 聚合 `ChatsDoc.chats` 中同 `baseChatKey` 所有会话的活提醒并按 `at` 排序，对旧会话历史无 `persona` 条目从 mappingKey 反推人格名（如 `qq:group:659976571#qwen` → `qwen`、`qq:group:659976571` → `默认`），并在输出行标出设定人格；
   - `cancel` 在当前会话 `200685` 上能直接取消挂在旧会话 `157353` `RemindersDoc` 中的存量提醒（给 `157353` 的条目打上 `canceledAt`），随后 `list` 不再显示该条目，且绝不能越权取消别的群（`qq:group:999`）的提醒。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/remind-cross-persona.test.ts`
Expected: FAIL (missing `persona` / `resolveTarget` / cross-persona list & cancel).

- [ ] **Step 3: Implement cross-persona reminder wake-up and shared group list/cancel**

1. `prompt/messages.md`：在 `reminder_due_targeted` 后新增：
   - `reminder_due_cross: [定时任务到点]\n到点了——这是之前在群里的「{{persona}}」定下的提醒（{{by}}提的）：{{note}}\n[本轮要求] 现在由你接手提醒：必须用 say_words 把这件事说出来，用你自己的口吻自然交代（可以顺嘴提一句是 {{persona}} 留下的活），一两句话说清楚。`
   - `reminder_due_cross_targeted: [定时任务到点]\n到点了——这是之前在群里的「{{persona}}」定下的提醒（{{by}}提的）：{{note}}\n[本轮要求] 现在由你接手提醒：必须用 say_words 把这件事说出来，用你自己的口吻自然交代（可以顺嘴提一句是 {{persona}} 留下的活），一两句话说清楚。本提醒指向「{{target}}」，发送时请用 mentions @ 对应的人。`
2. `src/tools/remind/task.ts`：
   - `ReminderItem`、`ReminderInput` 新增 `persona?: string`；
   - `ReminderHost` 新增可选 `resolveTarget?: (originConversationId: number) => Promise<ReminderTargetResolution | undefined>`；
   - `renderReminderDue(messages, input, options?)`：计算 `originPersona = (input.persona ?? options?.originPersona ?? "").trim()`、`activePersona = (options?.activePersona ?? "").trim()`；仅当 `originPersona && activePersona && originPersona !== activePersona` 时用 `messages["reminder_due_cross_targeted"]` / `messages["reminder_due_cross"]`（字面量访问过死文案扫描），否则沿用 `messages["reminder_due_targeted"]` / `messages["reminder_due"]`；
   - `due` 相位：读 `runtime.snapshot(RemindersDoc, runtime.conversationId, context)` 检查 `canceledAt` 后，执行 `const resolved = await host.resolveTarget?.(runtime.conversationId); const conv = resolved?.conversation ?? await runtime.conversation(runtime.conversationId, context);`（无论 `resolveTarget` 未提供还是返回 `undefined` 均安全回退原会话）；向目标会话 `submit` 后调用 `host.drain()`；清单清理与 `try/catch`/周期 `nextDueAt` 逻辑仍操作 `tx.doc(RemindersDoc, runtime.conversationId)`。
3. `src/tools/remind/tool.ts`、`messages.json`、`TOOL.md`：
   - 借助 `ChatsDoc`、`baseChatKey`（`src/memory/scope.ts`）与 `personaOf`（`src/qq/voice-route.ts`）写 helper `groupConversationsOf(api, convId, deps, context)`：若能从 `deps.sessionScopeOf?.(String(convId))` 拿到 `chatKey` 且 `api.snapshot(ChatsDoc, context)` 拿到 `chats`，找出所有 `baseChatKey(key) === baseChatKey(chatKey)` 且数值合法的 `{ convId, persona: personaOf(key) }`（保序去重且必含当前 `convId`）；否则退回只含当前 `convId`（兼容轻量单测桩）；
   - `add`：按 `baseChatKey`（无 scope 时按 `String(convId)`）进模块级串行互斥队列（防跨会话并发突破 `REMIND_CAP`），记录 `persona`（取 `deps.sessionScopeOf?.(String(convId))?.persona`），在 `commit` 内跨同群所有会话累计 `live` 校验 `REMIND_CAP`；
   - `list`：遍历同群全部会话的 `RemindersDoc` 聚合所有未取消条目按 `at` 升序排列，条目设定人格 `itemPersona = item.persona || ownerPersona`，有设定人格时追加 `renderTemplate(messages["remind_list_persona"] ?? "（由 {{persona}} 设定）", { persona: cleanEcho(itemPersona) })`；
   - `cancel`：先在同群会话中定位包含该 `id` 且 `canceledAt === undefined` 的 `ownerConvId`，在 `api.commit` 中更新 `tx.doc(RemindersDoc, ownerConvId)` 置 `canceledAt = now`（不存在仍抛 `remind_cancel_missing`）；
   - 更新 `src/tools/remind/messages.json`（新增 `remind_list_persona`，把 `remind_list_header`/`remind_cap` 措辞从「本会话」调整为「本群」或保持自然兼容既有测试——先核对 `test/tools.test.ts` 对这两条文案的断言再定）与 `TOOL.md`。
4. `src/app/boot.ts`：在 `makeReminderTask({ ... })` 处注入 `resolveTarget`：
   - 由 `chatKey = chatKeyFor(originConversationId)` 与 `originPersona = personaOf(mappingKeys.get(String(originConversationId)) ?? chatKey ?? "")` 解析来源；
   - 若 `chatKey` 存在且 `deps.conversationFor` 可用，调 `const targetConv = await deps.conversationFor(chatKey)`，再取 `activePersona = personaOf(mappingKeys.get(String(targetConv.id)) ?? chatKey)` 返回 `{ conversation: targetConv, originPersona, activePersona }`；缺失时返回 `undefined` 让 task 走原会话兜底。

- [ ] **Step 4: Run tests and prompt check**

Run: `node --test test/remind-cross-persona.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS (all tests & prompts check green).

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/remind/ src/app/boot.ts prompt/messages.md test/remind-cross-persona.test.ts
git1 commit -m "feat(remind): 支持提醒跨人格唤醒当前活跃人格并记录设定人格"
```

---

### Task 2: 引用自己消息自标与 `watch` 活跃人格装载/切人格同步刷新

**Depends on:** `Task 1` (shares `src/app/boot.ts` and `prompt/messages.md`)

**Files:**
- Modify: `src/channel/model-input.ts:220-256`
- Modify: `prompt/messages.md:28-33`
- Modify: `src/app/boot.ts:452-460`
- Modify: `src/commands/admin.ts:1-101`
- Modify: `src/commands/index.ts:51-91, 282-316`
- Modify: `src/inbound/pipeline.ts:85-145, 337-370`
- Modify: `src/app/runtime.ts:274-320`
- Test: `test/prompt-guard.test.ts`, `test/commands.test.ts`, `test/watch-state.test.ts`, `test/group-model-routing.test.ts`

**Interfaces:**
- Produces:
  - `prompt/messages.md` keys: `quoted_original_self`, `quoted_original_forward_self`
  - `AdminCommandDeps.onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>` in `src/commands/admin.ts`
  - Helper `loadActiveWatches(chats, activePersonas, snapshotWatch, applyWatched)` (or inline clean helper in `src/app/boot.ts` keeping `chatKeys`/`mappingKeys` regex intact)

- [ ] **Step 1: Write failing tests**

1. `test/prompt-guard.test.ts`：
   - 新增用例：`renderQuotedOriginal` 在 `fromSelf: true` 时输出 `[引用原文][m:123] 你自己（俺爹生儿育女(3768557204)）：「每周DDR5盯盘」`（且恶意昵称/正文仍经过 `neutralizeSpoofedHostTags`）；`fromSelf: true` + `forward: true` 输出自标合集行；`fromSelf` 未设或 `false` 保持原输出完全不变。
2. `test/watch-state.test.ts`（或新 `test/boot-watch-active.test.ts`）：
   - 同一群在 `ChatsDoc.chats` 中同时有默认会话（`WatchDoc` 有张三）、`#qwen` 会话（有李四）、`#grok` 会话（空或有王五），且 `personas[chatKey] = "grok"`（以及悬空未注册人格回退「默认」场景）：验证启动装载只把活跃人格的 `WatchDoc` 写入 `watchedByChat`，绝不被旧历史人格覆盖。
3. `test/commands.test.ts`：
   - 新增用例：`/切换人格` 成功后调用 `onPersonaSwitched(msg.chatKey, persona)` 刷新宿主 `watchedByChat` 为新人格 `WatchDoc`（新人格无 `WatchDoc` 时清空旧名单）；`onPersonaSwitched` 抛错时仅告警不中断已提交的切换回执；未知人格分支不调用 `onPersonaSwitched`。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/prompt-guard.test.ts test/watch-state.test.ts test/commands.test.ts`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement `fromSelf` quote label, active-only boot watch loading, and persona-switch watch sync**

1. `prompt/messages.md`：在 `quoted_original_forward` 后新增：
   - `quoted_original_self: [引用原文][m:{{id}}] 你自己（{{who}}）：「{{text}}」`
   - `quoted_original_forward_self: [引用原文][m:{{id}}] 你自己（{{who}}）: [转发合集]`
2. `src/channel/model-input.ts`：`renderQuotedOriginal` 在 `quoted.fromSelf === true` 时：
   - forward 分支走 `messages["quoted_original_forward_self"] ?? "[引用原文][m:{{id}}] 你自己（{{who}}）: [转发合集]"`；
   - 普通分支（`who || text` 非空时）走 `messages["quoted_original_self"] ?? "[引用原文][m:{{id}}] 你自己（{{who}}）：「{{text}}」"`；
   - 其余分支（`fromSelf !== true`、水合失败、`neutralizeSpoofedHostTags`）保持原样。
3. `src/app/boot.ts`：
   - 保持 `for (const [chatKey, conversationId] of Object.entries(chats?.chats ?? {}))` 内 `chatKeys.set` / `mappingKeys.set` 原样（确保 `test/group-model-routing.test.ts` 源码守卫通过）；
   - 将 `WatchDoc` 装载移到该循环之后的独立段落：按 `baseChatKey` 收集每个非 `worker:*` 会话的当前生效人格（与 `personaOfChatKey` 同口径：读 `chats?.personas?.[base] ?? DEFAULT_PERSONA_NAME`，若不在 `fish.personas` 中则回退 `DEFAULT_PERSONA_NAME`），计算唯一活跃 `activeMapKey = effective === DEFAULT_PERSONA_NAME ? base : `${base}#${effective}``；仅对 `chats?.chats?.[activeMapKey]`（校验 `typeof id === "number" && Number.isFinite(id)`）snapshot `WatchDoc` 并调用 `applyWatched(base, watch?.people ?? [])`（若活跃会话尚未建好则 `applyWatched(base, [])`）。
4. `src/commands/admin.ts`、`src/commands/index.ts`、`src/inbound/pipeline.ts`、`src/app/runtime.ts`：
   - `AdminCommandDeps` 增加可选 `onPersonaSwitched?: (chatKey: string, persona: string) => Promise<void>`；
   - `runAdminCommand` 在 `/切换人格` 写入 `ChatsDoc.personas` 成功后以 `try { await deps.onPersonaSwitched?.(msg.chatKey, persona); } catch (err) { console.warn(...); }` 调用刷新，确保即使 `WatchDoc` 快照异常也不会打断已落库的切换回执；
   - `src/app/runtime.ts` 在传入 `InboundPipelineDeps` 时注入 `onPersonaSwitched`：经 `ChatsDoc` 查切换后生效会话 id（只查既有 `chats[activeMapKey]`；存在则 `snapshot(WatchDoc, convId, ctx)` → `applyWatched(chatKey, watch?.people ?? [])`，不存在或读取失败则 `applyWatched(chatKey, [])` 清空防旧名单残留）。

- [ ] **Step 4: Run tests and prompt check**

Run: `node --test test/prompt-guard.test.ts test/quoted-images.test.ts test/model-input-templates.test.ts test/watch-state.test.ts test/commands.test.ts test/group-model-routing.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/model-input.ts src/app/boot.ts src/commands/ src/inbound/pipeline.ts src/app/runtime.ts prompt/messages.md test/prompt-guard.test.ts test/watch-state.test.ts test/commands.test.ts
git1 commit -m "fix(session): 补全引用自标与活跃人格特别关注同步"
```

---

### Task 3: 修复 EH / 异步子代理链接白名单拒发（P0 Bug）

**Depends on:** `none` (serial after Task 2 in same worktree)

**Files:**
- Modify: `src/tools/say-shared.ts:70-125`
- Modify: `src/tools/say_words/tool.ts`
- Modify: `src/subagents/eh/index.ts:98-152`
- Modify: `src/tools/eh_browse/tool.ts:195-360`
- Test: `test/subagent-eh.test.ts`, `test/subagent-research.test.ts`, `test/tools.test.ts`

**Interfaces:**
- Produces:
  - `SayRound.roundIds?: readonly unknown[]` in `src/tools/say-shared.ts` (all `live.run.inputs` ids; `round` stays `inputs[0]`)
  - `ehEquivalentUrls(canonicalUrl: string): string[]` in `src/tools/eh_browse/tool.ts` (returns both `exhentai.org` and `e-hentai.org` canonical variants for valid `/g/` and `/s/` paths only)

- [ ] **Step 1: Write failing tests**

1. `test/tools.test.ts`（或 `test/subagent-eh.test.ts`）：
   - 模拟 `LiveDoc.run.inputs = ["msg-1", "subagent-2"]`，`recordSeenLinks("subagent-2", ["https://e-hentai.org/g/4415007/7e0efc9fbd/"])`：`say_words` 在该轮发 `https://e-hentai.org/g/4415007/7e0efc9fbd/` 必须放行；发未登记的 `https://evil.example.com/` 仍被 `say_link_not_allowed` 拒绝；
2. `test/subagent-eh.test.ts`：
   - 校验 `eh_browse` 抓取 `https://exhentai.org/g/4415007/7e0efc9fbd/` 时，`seenLinksOf(round)` 同时登记了 `https://exhentai.org/g/4415007/7e0efc9fbd/` 与 `https://e-hentai.org/g/4415007/7e0efc9fbd/`（但绝不登记任何非 EH 域名）；
   - 校验 `runEhSubagent` 在传入 `url` 且至少一次工具成功时，最终 `outcome.verifiedUrls` 必包含该起点规范链接（去重）；
   - 校验 `runEhSubagent` 当子代理模型**一次工具都没调**（`tracker.calls === 0`）直接编文本结束时，`failureOf` 必须降级为 `status: "failed"` 且 `verifiedUrls: []`。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/subagent-eh.test.ts test/tools.test.ts`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement the three link-whitelist fixes**

1. `src/tools/say-shared.ts` & `src/tools/say_words/tool.ts`：
   - `SayRound` 新增 `readonly roundIds?: readonly unknown[]`；`resolveSayContext` 读取 `const inputs = live?.run?.inputs ?? []`，返回 `{ round: inputs[0], roundIds: inputs, trigger }`；
   - `say_words/tool.ts` 查链接白名单时合并 `roundIds`（回退 `[round]`）下所有 `seenLinksOf(id)` 的并集（仍严格走 `seen-links.ts` 的 scheme-only 规范化，绝不放宽非核验链接）。
2. `src/tools/eh_browse/tool.ts`：
   - 新增纯函数 `ehEquivalentUrls(url: string): string[]`：仅当 `parseEhGalleryUrl(url)` 或 `parseEhReaderUrl(url)` 成功时，基于解析后的 `parsed.canonicalUrl` 生成双边规范链接 `[parsed.canonicalUrl, counterpartCanonicalUrl]`（`exhentai.org` ↔ `e-hentai.org` 同 path，绝不原样保留非规范 query/port）；其它 URL 原样返回 `[url]`；
   - 在 `search` / `gallery` / `page` 调用 `recordSeenLinks(round, ...)` 处展开 `verifiedUrls.flatMap(ehEquivalentUrls)`。
3. `src/subagents/eh/index.ts`：
   - `failureOf`：`if (outcome.status === "ok")` 中改为 `if (tracker.okCalls > 0) return undefined;`（即 `tracker.calls === 0` 同样视为失败，落入 `eh_dispatch_no_output` 且清空 `verifiedUrls`）；
   - 成功分支：若 `input.url` 存在，把 `ehEquivalentUrls(input.url)` 并入 `outcome.verifiedUrls`（去重）。
4. 同步既有测试断言：`test/subagent-eh.test.ts:757`（零工具调用由期望 `ok` 改为期望 `failed` + `verifiedUrls: []`）与 `:460/462/466/472/558/620`（精确认定 `verifiedUrls` 数组同步包含双站等价规范链接）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/subagent-eh.test.ts test/subagent-research.test.ts test/tools.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/say-shared.ts src/tools/say_words/tool.ts src/tools/eh_browse/tool.ts src/subagents/eh/index.ts test/subagent-eh.test.ts test/tools.test.ts
git1 commit -m "fix(eh): 修复异步回注轮与跨站等价链接被白名单拒发"
```

---

### Task 4: 升级 `eh_browse` 检索/榜单/评分/封禁识别与 `agents/eh` 提示词

**Depends on:** `Task 3` (shares `src/tools/eh_browse/tool.ts` and `src/subagents/eh/index.ts`)

**Files:**
- Modify: `src/tools/eh_browse/parser.ts`
- Modify: `src/tools/eh_browse/tool.ts`
- Modify: `src/tools/eh_browse/schema.json`
- Modify: `src/tools/eh_browse/TOOL.md`
- Modify: `agents/eh/tools.json`
- Modify: `agents/eh/system.md`
- Modify: `src/subagents/eh/index.ts:31-38`
- Test: `test/eh-browse.test.ts`, `test/subagent-eh.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `EhCategory` union: `"Doujinshi" | "Manga" | "Artist CG" | "Game CG" | "Western" | "Non-H" | "Image Set" | "Cosplay" | "Asian Porn" | "Misc"`
  - `EhToplistPeriod = "day" | "month" | "year" | "all"` (maps to `tl`: `15 | 13 | 12 | 11`)
  - `EhSearchItem.rating?: number` (0.0–5.0 parsed from `<div class="ir" style="background-position:...">`)
  - `EhSearchResult.nextCursor?: string` (parsed from `id="unext"` / `next=<gid>`)
  - `buildEhSearchUrl(site, query?, options?: { minRating?: number; excludeCategories?: readonly EhCategory[]; next?: string }): string`
  - `buildEhPopularUrl(site): string` (`https://<host>/popular`)
  - `buildEhToplistUrl(period?: EhToplistPeriod): string` (`https://e-hentai.org/toplist.php?tl=<15|13|12|11>`)
  - `parseEhRatingFromStyle(style: string): number | undefined`
  - `eh_browse` Schema (`src/tools/eh_browse/schema.json` & `agents/eh/tools.json` 同形):
    - `action`: `["search", "popular", "toplist", "gallery", "page"]`
    - new optional properties: `period` (`["day", "month", "year", "all"]`), `minRating` (integer 2–5), `excludeCategories` (array of `EhCategory` enum, maxItems 10), `next` (string, numeric gid cursor)
  - `EH_SUBAGENT_MAX_STEPS = 12` in `src/subagents/eh/index.ts`

- [ ] **Step 1: Write failing tests in `test/eh-browse.test.ts` and `test/subagent-eh.test.ts`**

1. `test/eh-browse.test.ts`：
   - 封禁页识别：`This IP address has been temporarily banned ... The ban expires in 19 minutes and 34 seconds`、`Your IP address has been temporarily banned`、`You are opening pages too fast` 与 `Non-existing toplist` 均返回 `blocked`（含剩余封禁时间信息，绝不返回空结果当作没搜到）；
   - 星级评分解析：`0px -1px` → `5`、`0px -21px` → `4.5`、`-16px -1px` → `4`、`-32px -21px` → `2.5`、`-80px -1px` → `0`，`parseEhSearchHtml` 正确把 `rating` 填进 `EhSearchItem` 并提取 `nextCursor`（从 `id="unext" href="...&amp;next=4420576"`）；补加模拟真实 `/popular` 列表与 `/toplist.php?tl=15` 页面的专用 HTML fixture 解析测试；
   - URL 构造：`buildEhSearchUrl("exhentai", "full color", { minRating: 4, excludeCategories: ["Non-H", "Cosplay"], next: "4420576" })` 含 `f_search=full+color`、`f_sr=on`、`f_srdd=4`、`f_cats=320`、`next=4420576`；`buildEhPopularUrl("exhentai")` → `https://exhentai.org/popular`；`buildEhToplistUrl("day")` → `https://e-hentai.org/toplist.php?tl=15`；
   - 工具动作：`execEhBrowseKernel` 支持 `action: "popular"`、`action: "toplist"`（含 `period`）、`action: "search"` 带 `minRating` / `excludeCategories` / `next`，输出文本含 `★4.5` 与 `next=4420576`，非法 `next`（非纯数字）抛出校验错误。
2. `test/subagent-eh.test.ts`：
   - 同步 `:392` 断言的参数键集合，并保持 `agents/eh/tools.json` 与 `src/tools/eh_browse/schema.json` 去 description 后深度一致断言通过。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/eh-browse.test.ts test/subagent-eh.test.ts`
Expected: FAIL on new parser/tool/schema assertions.

- [ ] **Step 3: Implement parser, tool, schema, and `agents/eh` prompt upgrades**

1. `src/tools/eh_browse/parser.ts`：
   - `detectBlockedPage`：匹配 `/(?:Your|This) IP address has been temporarily banned/i`，若正则抓到 `/The ban expires in ([^.<]+)/i` 附带剩余解封时间；追加 `/You are opening pages too fast/i` 限速提示与 `/Non-existing toplist/i` 榜单不可用提示；
   - 实现 `EH_CATEGORY_BITS` 映射表、`buildEhSearchUrl`（`f_sr=on&f_srdd=<2..5>`、`f_cats=<bitmask>`、`next=<digits>`）、`buildEhPopularUrl`、`buildEhToplistUrl`；
   - 实现 `parseEhRatingFromStyle`：解析 `background-position:\s*(-?\d+)(?:px)?\s+(-?\d+)(?:px)?`，算 `5 + x / 16 - (y <= -16 ? 0.5 : 0)` 夹紧 `[0, 5]`；在 `parseEhSearchHtml` 的 `<tr>` 与 `gl1t` 卡片分支中提取 `rating`，并提取 `id="unext"`（或首个 `next=(\d+)`）为 `nextCursor`。
2. `src/tools/eh_browse/schema.json` & `agents/eh/tools.json` & `src/tools/eh_browse/TOOL.md`：
   - 同步加入 `popular`、`toplist` 动作及 `period`、`minRating`、`excludeCategories`、`next` 参数（两份 JSON 除 `description` 外保持完全同形）；更新 `TOOL.md`。
3. `src/tools/eh_browse/tool.ts`：
   - 扩展 `EhBrowseArgs` 与 `execEhBrowseKernel` 支持 `popular`、`toplist`、`search` 新参数（校验 `next` 仅 `/^\d{1,12}$/`，`minRating` 整数 `2..5`，`excludeCategories` 白名单过滤）；
   - 列表行格式化带上评分（如 `★4.5`）与底部 `下一页游标：next=<cursor>` 提示；将搜索/榜单列表中的画廊规范链接登记 `recordSeenLinks`。
4. `agents/eh/system.md` & `src/subagents/eh/index.ts`：
   - `EH_SUBAGENT_MAX_STEPS` 调整为 `12`；
   - 升级 `agents/eh/system.md`（严禁出现 `优先于|叠加生效|system prompt|personas/|scenes/`，由 `test/subagent-eh.test.ts:410` 守卫）：
     - 宽泛/精品/热门/高分需求优先用 `popular`、`toplist`（`day`/`month`/`year`/`all`）或 `search(minRating=4)`，避免裸搜最新杂鱼；
     - 精准检索语法：按偏好组合 EH 命名空间标签（`language:chinese$`、`other:"full color"`、`female:...`、`male:...`、`parody:...`、`character:...`、`artist:...`）与负向排除（未明确要 AI 图时加 `-other:"ai generated"`，按避雷要求加 `-"netorare"` 等负向 tag）；
     - 列表先按 `★评分`、分类与标签筛掉低分或撞雷条目，`search` 动作必要时可用 `next` 翻下一页（`popular`/`toplist` 无需 `next`），再对真正合胃口的高分条目调 `gallery(downloadCover=true)` 核实详情并落盘封面；
     - 结束汇报措辞保持通道中立（简明输出标题、评分、标签、核验链接与落盘路径，供宿主整理发送或回注上级）。

- [ ] **Step 4: Run tests and prompt check**

Run: `node --test test/eh-browse.test.ts test/browser-eh-fetch.test.ts test/subagent-eh.test.ts test/subagent-research.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/eh_browse/ src/subagents/eh/index.ts agents/eh/ test/eh-browse.test.ts test/subagent-eh.test.ts
git1 commit -m "feat(eh): 支持榜单与评分过滤并解析列表星级与封禁页"
```

---

### Task 5: 新增 `/eh` 闸前无审查直通命令

**Depends on:** `Task 2, Task 4` (shares `src/commands/index.ts`, `src/inbound/pipeline.ts`, `src/app/runtime.ts`, `prompt/messages.md`, and invokes `runEhSubagent`)

**Files:**
- Create: `src/commands/eh.ts`
- Modify: `src/commands/index.ts:1-15, 51-95, 217-245`
- Modify: `src/inbound/pipeline.ts:85-145, 337-370`
- Modify: `src/app/runtime.ts:274-320`
- Modify: `src/app/state.ts:235-255`
- Modify: `.env.example`
- Modify: `prompt/messages.md:208, 305-315`
- Test: `test/commands-eh.test.ts` (Create), `test/commands.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `parseEhCommand(text: string): { task: string; url?: string } | { usage: true } | { tooLong: true } | null` in `src/commands/eh.ts`（`task` 经 `trim()` 后校验 `<= EH_DISPATCH_TASK_MAX` 即 1000 字）
  - `ehCommandAllowed(userId, groupId, master, ehGroups, platform): boolean` in `src/commands/eh.ts`
  - `filterDirectEhLinks(text: string, verifiedUrls: readonly string[]): string` in `src/commands/eh.ts`（使用 `extractLinks` + `seen-links` 规范化，剥离一切不在 `verifiedUrls` 中的未核验外链）
  - `runEhCommand(input, deps): Promise<string>` in `src/commands/eh.ts` (per-chat in-flight single-flight lock, calls `runEhSubagent` with globally unique `jobId = cmd-eh-${randomUUID()}`, records `outcome.usage` via `deps.recordUsage`, strips wrapper/footer & unverified links, enqueues via `fish.enqueue` with chatKey-scoped keys + `drainLoop`)
  - `CommandHandlerDeps` optional EH wiring fields (`ehGroups`, `runEhCommand`, `ehChainOf`, `browserEnabled`, `models`, `modelCircuit`, `agentsRoot`, `ehFetch`, `recordUsage`) in `src/commands/index.ts`
  - `.env.example` optional `EH_GROUPS=` + `state.ts` `ehGroups: ReadonlySet<string>`
  - `prompt/messages.md` keys: `cmd_eh_usage`, `cmd_eh_task_long`, `cmd_eh_working`, `cmd_eh_disabled`, `cmd_eh_busy`, `cmd_eh_no_model`, `cmd_eh_failed`, `cmd_eh_empty`

- [ ] **Step 1: Write failing tests in `test/commands-eh.test.ts` and `test/commands.test.ts`**

覆盖：
1. `parseEhCommand`：`/eh 全彩纯爱高分` → `{ task: "全彩纯爱高分" }`；`/eh https://exhentai.org/g/123/abcdef/ 看评分` → `{ task: "看评分", url: "https://exhentai.org/g/123/abcdef/" }`；`/eh https://exhentai.org/g/123/abcdef/` → 默认 task + 规范 url；裸 `/eh` 或 `/eh   ` → `{ usage: true }`；超 1000 字 → `{ tooLong: true }`；`/eh2` 或非 `/eh` → `null`；
2. 权限闸与防泄密：
   - 非主人且群不在 `ehGroups`：返回 `null`，**不调 `scrubRecentMessage`**，不入队；
   - 主人在任意群或私聊，或非主人在 `ehGroups` 白名单群：放行，且**在 `conversationFor` / `runEhCommand` 之前同步调用 `scrubRecentMessage`**；
3. 执行、外链白名单过滤、全局唯一 key 与直发：
   - 热开关 `browserEnabled() === false` → 回 `cmd_eh_disabled`；
   - 缺少 `eh` 模型链 → 回 `cmd_eh_no_model`；
   - 同群并发第二条 `/eh` → 被单飞锁拒绝回 `cmd_eh_busy`；
   - 两个不同群携带相同 `messageId` 并发 `/eh` → `jobId` 与 `outbox` 幂等键互不碰撞；
   - 成功跑完 `runEhSubagent`：
     - 经 `filterDirectEhLinks` 保留 `outcome.verifiedUrls` 中的真实 EH 链接，**负向断言：摘要中夹带的未核验外链 `https://evil.example.com/phish` 必须被剥离，绝不进入 `outbox`**；
     - 剥离 `EH_MEDIA_FOOTER` 与未核验外链后若正文为空且无图回 `cmd_eh_empty`；有图仍发图；
     - 调用 `recordUsage(chatKey, outcome.usage, "subagent:eh:cmd")` 记录用量（ok / failed / aborted 均记录非空 usage）；
     - 经 `fish.enqueue`（先文本回执，再将最多 3 张 `mediaPaths` 逐张入 `outbox`，幂等键包含 `chatKey`）+ `drainLoop()`，**绝不进入主鱼会话/gate**；
   - 停机 `abortSignal` 中止 → 不入队，返回 `"[eh-aborted]"`。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/commands-eh.test.ts test/commands.test.ts`
Expected: FAIL (module `src/commands/eh.ts` does not exist).

- [ ] **Step 3: Implement `/eh` command and wire into router, pipeline, runtime, state, and prompts**

1. `prompt/messages.md`：新增 `cmd_eh_usage`、`cmd_eh_task_long`、`cmd_eh_working`、`cmd_eh_disabled`、`cmd_eh_busy`、`cmd_eh_no_model`、`cmd_eh_failed`、`cmd_eh_empty`（并在 `cmd_unknown` 中适当说明或保持兼容现有 `test/commands.test.ts:445,480` 断言——先核对原断言文本再决定是否改 `cmd_unknown`）。
2. `src/commands/eh.ts`：
   - 实现 `parseEhCommand`（含 `EH_DISPATCH_TASK_MAX` 1000 字校验）、`ehCommandAllowed`（与 `drawCommandAllowed` 同款平台严格主人校验 + `ehGroups` 群白名单）、`filterDirectEhLinks`（基于 `extractLinks` 与 `outcome.verifiedUrls` 归一化集合剥离未核验外链）、进程级 per-chat 单飞 `Set<string>`（可在 `deps` 注入供测试隔离）；
   - 实现 `runEhCommand`：
     - 校验 `browserEnabled`、`ehChainOf`、`models`、单飞锁；
     - 构造 `runId = randomUUID()`、`jobId = "cmd-eh-" + runId`、`outboxKeyBase = `${msg.chatKey}:${msg.messageId ?? runId}``；
     - 立即经 `fish.enqueue(conv.id, { items: [workingText], quote: true, quoteId: msg.messageId, quoteForce: true, at: Date.now(), key: "cmd-eh-work:" + outboxKeyBase })` + `drainLoop()` 发受理提示；
     - 调用 `runEhSubagent`（`jobId`、`signal` 绑 `drawRemoteAbort().signal`、`bundle = loadAgentBundle(agentsRoot ?? AGENTS_ROOT, "eh")` 缓存一次）；完成后在 `finally` 前调用 `deps.recordUsage?.(msg.chatKey, result.outcome.usage, "subagent:eh:cmd")`；
     - 若中止直接返回 `"[eh-aborted]"`；失败发 `cmd_eh_failed`（脱敏截断，无外链）；成功把 `stripSubagentSummaryWrapper(outcome.summary)` 去掉尾部 `EH_MEDIA_FOOTER` 内部路径段，经 `filterDirectEhLinks` 剥离未核验外链后清洗截断（≤1200 字）；若正文非空作为正文入 `outbox`（`key: "cmd-eh:" + outboxKeyBase`），并把 `outcome.mediaPaths.slice(0, 3)` 逐张以 `{ items: [], media, quote: false, at, key: "cmd-eh-media:" + outboxKeyBase + ":" + idx }` 入 `outbox`；若正文为空且无图则发 `cmd_eh_empty`；最后 `drainLoop()`；`finally` 释放单飞锁。
3. `src/commands/index.ts`：在 ②b `/截图` 之后、③ `if (!isMaster) return null` 之前插入 **②c `/eh` 槽位**（同步 `scrubRecentMessage` → `await conversationFor` → `runEhCommand`），并更新模块头部顺序注释。
4. `src/app/state.ts` & `.env.example`：解析可选环境变量 `EH_GROUPS` 为 `ehGroups: ReadonlySet<string>`（缺省空集 = 仅主人可用），在 `.env.example` 增加带注释的 `# EH_GROUPS=`。
5. `src/inbound/pipeline.ts` & `src/app/runtime.ts`：透传 `ehGroups` 与 `eh` 命令所需懒依赖（`ehChainOf` 复用 `resolveSubagentModelChain(modelsForChat(chatKey), "eh")`、`browserEnabled`、`models`、`modelCircuit`、`mediaRoot`）。

- [ ] **Step 4: Run full verification suite**

Run: `node --test test/commands-eh.test.ts test/commands.test.ts test/prompts.test.ts && npm run prompts && npm test`
Expected: ALL PASS (zero failures, zero dead message keys).

- [ ] **Step 5: Commit**

```bash
git1 add src/commands/eh.ts src/commands/index.ts src/inbound/pipeline.ts src/app/runtime.ts src/app/state.ts .env.example prompt/messages.md test/commands-eh.test.ts test/commands.test.ts
git1 commit -m "feat(commands): 新增 /eh 闸前直通命令绕开主鱼审查"
```
