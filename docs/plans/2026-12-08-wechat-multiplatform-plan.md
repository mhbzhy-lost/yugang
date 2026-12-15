# 鱼缸多平台抽象与微信（iLink）平等适配器实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将鱼缸输入输出与身份路由抽象为平台无关核心层，为 QQ（OneBot v11）与微信（官方 iLink / ClawBot）建立地位平等且可同时并发服务的 `ChannelAdapter`，同时完整保留现有 QQ 行为、存储键与守卫测试不变量。

**Architecture:** 在 `src/channel/` 建立平台无关的地址模型（`ChatAddress`）、真超集消息类型（`ChannelMessage`）、能力声明（`AdapterCapabilities`）、适配器接口（`ChannelAdapter`）、多适配器注册表（`AdapterRegistry`）以及上提后的门闸/防抖/自由拍/渲染层；在 `src/adapters/qq/` 与 `src/adapters/wechat/` 分别实现平等适配器（微信内部再解耦 `WeChatTransport` 与 `IlinkTransport`），经 `src/app/adapters.ts` 与 `src/app/runtime.ts` 统一注册与并行调度。

**Tech Stack:** TypeScript (ESM, Node.js 原生 `fetch` / `WebSocket` / `node:crypto` / `node:test`), `@earendil-works/pi-durable`, SQLite (`var/fish.db`).

**Spec:** `docs/plans/2026-12-08-wechat-multiplatform-spec.md`

---

## Global Constraints

- 改代码必须跑 `npm test`（全量单测，不依赖网络与真实 key）与 `npx tsc --noEmit`（Task 1 引入最小 `tsconfig.json` 后生效）；改 prompt 或工具说明必须跑 `npm run prompts`。
- Git 优先使用 `git1`，不可用时回退 `git`；提交格式 `type(scope): 中文祈使句`，禁止 AI 署名。
- 所有运行时路径唯一派生自 `src/paths.ts`，禁止在 `src/` 或 `scripts/` 中各自拼相对路径。
- `src/index.ts` 必须通过 `test/index-registration.test.ts`（≤120 行、零控制流/函数/Map/Set、6 个 `app.use` stage 顺序逐字不变）。
- `src/harness.ts` 必须通过 `test/harness-assembly.test.ts`（≤100 行、仅 `openFish` 一函数、12 个 `.install(...)` 顺序不变）。
- `src/commands/index.ts` 权限闸拦截顺序（`非主人 /评 → /draw 白名单 → 非主人静默 → 主人专属命令`）不得调换。
- 唯一主动出口为 `say_words` / `say_media` / `say_meme` / `say_voice`（`callers: ["model"]`）；宿主直发统一走 `fish.outbox` 两阶段发送（`queued → sending`，崩在 `sending` 不重发），禁止任何工具直接 `emit()`。
- 密钥零泄露：微信 `botToken` 存入 `config/auth.json`（`0600`，已在 `fs-shared.ts` 硬封禁）；`var/wechat` 同样追加进 `fs-shared.ts` 硬封禁清单并同步 `read`/`grep` `TOOL.md`；新增环境变量必须同步 `.env.example`。
- 存量兼容：既有 `qq:group:<id>` / `qq:private:<id>` 会话键、记忆键、视频目录名（裸 `<groupId>`）与原话簿键零变更。

## Review Focus

1. **人格后缀与合法 ID 边界**：带人格后缀的 `chatKey`（如 `qq:group:123#鲸鱼娘`、`wechat:private:wxid_abc#爱莉希雅`）必须先剥离 `#persona` 再解析，且 `id` 含 `#`/`:` 时 `parseChatAddress` 返回 `undefined`，防止 `NaN` 或后缀注入（Task 1 & Task 4 测试覆盖）。
2. **单平台故障隔离与双平台并发**：QQ 断连或微信返回 `errcode: -14`（1h 冷却内 `fetch` 零调用）时，另一平台必须继续正常收发与 `drain`，且 `notSent: true` 的确定未送出错误由 `drain` 丢弃队首而不阻塞 10 分钟（Task 4、Task 6 & Task 7 测试覆盖）。
3. **微信 `context_token` 跨调用串行链**：单次 `sendText` 多气泡以及 `emit` 拆分的 `sendText → sendImage` 两次独立适配器调用之间，前一次响应返回的新 `context_token` 必须持久化并立即用于下一次请求（Task 5 & Task 6 测试覆盖）。
4. **跨平台主人闸与入站防静默丢弃**：`isAuthorizedChatSource` 放行已启用平台合法会话并拒绝 `groupChat === false` 的 `wechat:group:`（fail closed + 留日志）；QQ 主人号不能冒充微信私聊主人，9 个主人工具 + `/draw` + `fs-shared` 全链路统一走 `MasterMap`（Task 2、Task 3 & Task 4 测试覆盖）。
5. **无 `react` 能力显式拒绝与微信记忆主体对齐**：微信会话调 `react` 返回 `platform_unsupported_react` tool error 而非抛 `TypeError`；微信私聊记忆抽取（`compact.ts`）与召回（`runtime.ts`）统一落 `wechat:<userId>`（Task 3 & Task 7 测试覆盖）。

---

### Task 1: 建立平台无关地址、真超集消息、能力与适配器注册表核心契约

**Depends on:** `none`

**Files:**
- Create: `tsconfig.json`（最小类型检查配置：`noEmit: true`、`module: "nodenext"`、`moduleResolution: "nodenext"`、`allowImportingTsExtensions: true`、`target: "esnext"`、`skipLibCheck: true`）
- Modify: `package.json`（新增 `"typecheck": "tsc --noEmit"`）
- Create: `src/channel/address.ts`
- Create: `src/channel/types.ts`
- Create: `src/channel/adapter.ts`
- Create: `src/channel/registry.ts`
- Test: `test/channel-core.test.ts`

**Interfaces:**
- Consumes: none
- Produces:
  - `src/channel/address.ts`:
    - `export type PlatformId = "qq" | "wechat"`
    - `export type ChatKind = "group" | "private"`
    - `export interface ChatAddress { platform: PlatformId; kind: ChatKind; id: string; chatKey: string }`
    - `export type MasterMap = Partial<Record<PlatformId, string>>`
    - `export function baseChatKey(key: string): string`
    - `export function formatChatKey(platform: PlatformId, kind: ChatKind, id: string): string`
    - `export function parseChatAddress(key: string): ChatAddress | undefined`（先剥 `#persona`，校验 `id` 非空且不含 `#` 与 `:`）
    - `export function isGroupChatKey(key: string): boolean`
    - `export function isPrivateChatKey(key: string): boolean`
    - `export function formatSubjectId(platform: PlatformId, userId: string | number): string`
    - `export function normalizeMasters(input?: MasterMap | string): MasterMap`（兼容旧单 `master` 字符串映射为 `{ qq: master }`）
    - `export function hasAnyMaster(masters?: MasterMap | string): boolean`
    - `export function isMasterUser(masters: MasterMap | string | undefined, platform: PlatformId, userId: string | number): boolean`
    - `export function isMasterPrivateChat(masters: MasterMap | string | undefined, chatKey: string): boolean`
  - `src/channel/types.ts`:
    - `export interface ChannelMessage`：**现有 `IncomingMessage`（`src/qq/onebot.ts:64-104`）的真超集**——完整保留 `mentions`、`arrivalSeq`、`atOthers`、`atOtherNames`、`images`（含 `{ ref?: string; url?: string; index?: number; isGif?: boolean }`）、`videos`、`videoSegments`、`imageSegments`、`replyIds: string[]`、`forward`、`quoted`、`cards`、`mediaOnly` 等字段；将 `userId` / `groupId` / `messageId` 统一为 `string`（辅助函数兼容 `string | number`）；新增 `platform: PlatformId`、`kind: ChatKind`、`voiceTranscript?: string`。
    - `export function orderByArrival<T extends { arrivalSeq?: number; at?: number }>(list: readonly T[]): T[]`（从 `src/qq/onebot.ts` 上提，避免核心层反向依赖 `src/qq/`）
    - `export interface AdapterCapabilities`（`groupChat`, `privateChat`, `react`, `quote`, `mention`, `image`, `voice`, `video`, `groupMembers`, `poke`, `forward`）
    - `export interface OutboundSendOptions { quote?: string; mentions?: readonly string[] }`
    - `export interface ChannelSendFailure extends Error { sentIds?: string[]; notSent?: boolean }`
  - `src/channel/adapter.ts`:
    - `export interface ChannelAdapter`（含 `onPoke?(handler: (event: { chatKey: string; userId: string; targetId: string }) => void): () => void`）
  - `src/channel/registry.ts`:
    - `export class AdapterRegistry`（`register`, `get`, `forChatKey`, `list`, `onMessage`, `onSent`, `onPoke`, `startAll`, `stopAll`）

- [ ] **Step 1: 编写失败单测 `test/channel-core.test.ts`**

覆盖以下断言：
- `parseChatAddress("qq:group:123456")` / `parseChatAddress("qq:group:123456#鲸鱼娘")` / `parseChatAddress("wechat:private:wxid_abc_01#爱莉希雅")` / `parseChatAddress("wechat:group:123@chatroom")` 正确解析。
- `parseChatAddress("wechat:private:a#b#c")` / `parseChatAddress("wechat:private:a:b")` / `parseChatAddress("worker:news")` / `parseChatAddress("invalid")` 返回 `undefined`。
- `isMasterPrivateChat({ qq: "1001", wechat: "wx_master" }, "qq:private:1001#默认")` → `true`；`isMasterPrivateChat({ qq: "1001", wechat: "wx_master" }, "wechat:private:1001")` → `false`；`normalizeMasters("1001")` 兼容旧字符串。
- `AdapterRegistry`：注册 `qq` + `wechat` mock adapter，验证重复注册抛错、`forChatKey("wechat:private:u1#默认")` 命中 `wechat`、`onMessage` 汇流双平台、`startAll()` 单平台失败不阻塞另一平台、`stopAll()` 逆序停机。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/channel-core.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 新增 `tsconfig.json`、`package.json` `typecheck` 脚本，并实现 `src/channel/{address,types,adapter,registry}.ts`**

按 Interfaces 签名实现纯函数与类，确认 `npx tsc --noEmit` 在当前仓库基线通过（若存量文件有严格模式历史告警，在 `tsconfig.json` 保持与 Node strip-types 一致的严格度，确保零误报且能捕获类型漂移）。

- [ ] **Step 4: 运行测试与类型检查确认通过**

Run: `node --test test/channel-core.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add tsconfig.json package.json src/channel/address.ts src/channel/types.ts src/channel/adapter.ts src/channel/registry.ts test/channel-core.test.ts
git1 commit -m "feat(channel): 增加平台无关地址模型适配器注册表与类型检查"
```

---

### Task 2: 将门闸、防抖、自由拍、宵禁与消息渲染上提到平台无关层

**Depends on:** `Task 1`

**Files:**
- Create: `src/channel/curfew.ts`
- Create: `src/channel/gate.ts`
- Create: `src/channel/debounce.ts`
- Create: `src/channel/engage-mode.ts`
- Create: `src/channel/engage-next.ts`
- Create: `src/channel/model-input.ts`
- Modify: `src/qq/round-input.ts`（`masterOf: (userId: string | number)` 兼容字符串 ID）
- Modify: `src/qq/onebot.ts`（`orderByArrival` 改从 `src/channel/types.ts` re-export，`IncomingMessage` 与 `ChannelMessage` 对齐）
- Modify: `src/qq/curfew.ts`, `src/qq/gate.ts`, `src/qq/debounce.ts`, `src/qq/engage-mode.ts`, `src/qq/engage-next.ts`, `src/qq/model-input.ts`（改为薄 re-export，保留既有导入路径）
- Test: `test/channel-pipeline.test.ts`

**Interfaces:**
- Consumes: `src/channel/address.ts`, `src/channel/types.ts`
- Produces:
  - `src/channel/gate.ts`: `createGate(options: { masters: MasterMap; groupsByPlatform: Partial<Record<PlatformId, readonly string[]>> } | { master: string; groups: readonly string[] })`（私聊按 `isMasterUser`；群聊按 `parseChatAddress` 取 `(platform, id)` 匹配 `groupsByPlatform[platform]`）
  - `src/channel/debounce.ts`: `RecentChatMessage.userId`、`BurstMessage.userId`、`PendingBurst.userId`、`burstKey`、`pending`、`drop` 全部支持 `string | number` 并内部归一化为 `string`；所有 `startsWith("qq:group:")` 替换为 `isGroupChatKey(chatKey)`；使用 `src/channel/types.ts` 的 `orderByArrival`（零反向依赖 `src/qq/`）。
  - `src/channel/engage-mode.ts` & `src/channel/engage-next.ts`: `EngageShardItem.userId: string | number`；`engageGroupsIncludes(chatKey, groupsByPlatform | groups)` 统一经 `parseChatAddress` 解析，消除两份独立 `/^qq:group:(\d+)/` 正则。
  - `src/channel/model-input.ts`: 平台无关 `renderMessageList` / `MessageTable`（`userId: string | number`）。

- [ ] **Step 1: 编写失败单测 `test/channel-pipeline.test.ts`**

覆盖以下断言：
- `gate` 微信私聊：主人（`wechat:private:wx_master`）放行 `"private"`；陌生人（`wechat:private:wx_stranger`）拒掉 `"stranger_private"`；QQ 主人号发到微信私聊拒掉。
- `gate` 微信预留群聊：`wechat:group:room1@chatroom` 在 `groupsByPlatform.wechat` 内且 `mentionsBot: true` 放行 `"mentioned"`，不在白名单拒掉 `"group_not_allowed"`。
- `debounce` 对字符串 `userId`（`"wxid_abc"`）与 `wechat:group:room1@chatroom` 正确聚合 10 秒静默窗口并生成 `PendingBurst`。
- `engage-mode` / `engage-next` 正确识别 `qq:group:123` 与 `wechat:group:room1@chatroom`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/channel-pipeline.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/channel/{curfew,gate,debounce,engage-mode,engage-next,model-input}.ts`，更新 `src/qq/round-input.ts` 及薄 re-export**

确认 `src/channel/` 下零 `../qq/` 导入（严格单向依赖）。

- [ ] **Step 4: 运行新旧单测与类型检查**

Run: `npm run typecheck && node --test test/channel-pipeline.test.ts test/gate.test.ts test/debounce.test.ts test/qq.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/channel/ src/qq/ test/channel-pipeline.test.ts
git1 commit -m "refactor(channel): 上提门闸防抖与渲染层为平台无关模块"
```

---

### Task 3: 参数化核心业务层的 QQ 硬编码（主人闸、工具面、记忆主体、视频与配置）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/memory/scope.ts`（`buildShardRecallScope(items, cleanText, platform = "qq")`）
- Modify: `src/compact.ts`（导入 `src/channel/model-input.ts`；第 903 行按 `data.chatKey` 派生平台：`qq` 保持现有数字+`name:` 兜底，`wechat` 产出 `wechat:${userId}`）
- Modify: `src/commands/index.ts`, `src/commands/draw.ts`, `src/commands/memory.ts`
- Modify: `src/tools/fs-shared.ts`（`assertTriggeredByMaster` 改走 `MasterMap` + `chatKeyOf`；封禁清单追加 `join("var", "wechat")`）
- Modify: `src/tools/read/TOOL.md`, `src/tools/grep/TOOL.md`（同步列出 `var/wechat` 封禁）
- Modify: `src/tools/watch/tool.ts`, `src/tools/write/tool.ts`, `src/tools/tree/tool.ts`, `src/tools/config/tool.ts`, `src/tools/grep/tool.ts`, `src/tools/restart/tool.ts`, `src/tools/read/tool.ts`, `src/tools/meme_import/tool.ts`, `src/tools/meme_add/tool.ts`, `src/tools/look/tool.ts`, `src/tools/ammo_submit/tool.ts`
- Modify: `src/tools/say-shared.ts`, `src/tools/react/tool.ts`, `src/tools/types.ts`
- Modify: `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/fish/memory-admin.ts`
- Modify: `src/media/inbound-video.ts`（`qq:group:<id>` 保持裸 `<id>` 目录兼容，其他平台使用 `${platform}_${sanitizedId}`）
- Modify: `src/external/news-job.ts`, `src/external/news-broadcast.ts`, `src/fish-config.ts`, `scripts/memory.ts`
- Modify: `prompt/messages.md`（新增 `platform_unsupported_react` 文案键）
- Test: `test/channel-core-coupling.test.ts`

**Interfaces:**
- Consumes: `src/channel/address.ts`, `src/channel/types.ts`
- Produces:
  - `FishOptions` & `ToolPackageDeps`:
    - `masters?: MasterMap`（兼容旧 `master?: string`，`tool-surface.ts` 显式透传 `masters` 与 `capabilitiesOf`）
    - `capabilitiesOf?: (conversationId: string) => AdapterCapabilities | undefined`
    - `RoundTrigger.userId?: string | number`
  - 9 个主人工具注册闸统一改为 `if (!hasAnyMaster(deps.masters ?? deps.master)) return undefined`；执行期身份校验统一经 `isMasterUser(masters, platformOf(chatKey), trigger.userId)` / `isMasterPrivateChat(masters, chatKey)`。
  - `src/tools/react/tool.ts`：执行期先检 `deps.capabilitiesOf?.(conversationId)?.react === false`，为假时返回 `messages["platform_unsupported_react"]` 错误结果，不调 `options.react`。
  - `src/tools/say-shared.ts`：`mentions` 以 `groupMembersOf(conversationId)` 成员 `userId: string` 集合校验，去掉 `/^\d+$/` 硬限；`quoteId` 统一字符串化。
  - `src/commands/memory.ts`、`src/fish/memory-admin.ts`、`scripts/memory.ts` 替换 `startsWith("qq:group:")`/`"qq:private:"` 为 `isGroupChatKey`/`isPrivateChatKey`。
  - `news.targetGroup` 本期保持纯数字 QQ 群号语义；`news-job.ts` 改用 `parseChatAddress(chatKey)?.id` 替代 `slice("qq:group:".length)`。

- [ ] **Step 1: 编写失败单测 `test/channel-core-coupling.test.ts`**

覆盖以下断言：
- **记忆主体对齐**：`buildShardRecallScope(items, text, "wechat")` 产出 `wechat:wx_u1`；`renderMemoryTranscriptFromView` 对 `wechat:private:wx_u1` 产出 `wechat:wx_u1`（不落 `name:昵称`），对 `qq:group:42` 保留既有数字/`name:` 行为。
- **能力显式拒绝**：`react` 工具在 `capabilitiesOf` 返回 `{ react: false }` 时返回含 `platform_unsupported_react` 文案的错误且不调用 `options.react`（无 `TypeError`）。
- **多平台主人闸全链路**：
  - 仅配 `masters: { wechat: "wx_master" }`（`MASTER_QQ` 为空）时，`write`/`restart`/`config`/`read`/`watch` 全部正常注册；
  - `config` / `write` / `restart` 对 `wechat:private:wx_master` 放行，对「QQ 主人号在微信会话」与「微信群聊」拒绝；
  - `drawCommandAllowed` 对微信主人放行、非主人拒绝；
  - `read`/`grep`/`tree` 对 `var/wechat/state.json` 返回 locked 拒绝。
- **视频目录兼容**：`InboundVideoStore` 对 `qq:group:12345` 仍写 `<dir>/12345`，对 `wechat:group:room_1` 写 `<dir>/wechat_room_1`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/channel-core-coupling.test.ts`
Expected: FAIL

- [ ] **Step 3: 逐文件实施平台参数化与 `tool-surface.ts` 透传**

确保 `prompt/messages.md` 增加 `platform_unsupported_react` 且在 `src/tools/react/tool.ts` 中以 `messages["platform_unsupported_react"]` 字面量消费（满足 `test/prompts.test.ts` 死文案扫描）；同步更新 `src/tools/read/TOOL.md` 与 `src/tools/grep/TOOL.md` 的封禁列表。

- [ ] **Step 4: 运行全量测试、类型检查与 prompt 审查**

Run: `npm run typecheck && npm test && npm run prompts`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/memory/scope.ts src/compact.ts src/commands/ src/tools/ src/fish/ src/media/inbound-video.ts src/external/ src/fish-config.ts scripts/memory.ts prompt/messages.md test/channel-core-coupling.test.ts
git1 commit -m "refactor(core): 解除主人闸记忆主体工具面与媒体模块的QQ硬编码"
```

---

### Task 4: 实现平等 QQ Adapter 并将 `runtime.ts` 切换至 `AdapterRegistry`

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Create: `src/adapters/qq/index.ts`
- Create: `src/app/adapters.ts`（纯装配函数 `buildAdapterRegistry`，解耦 env 与可测试注入缝）
- Modify: `src/app/runtime.ts`
- Modify: `src/index.ts`（仅将 `connectOnebot` / `closeOnebot` 更新为 `connectAdapters` / `closeAdapters`，严格遵守 `test/index-registration.test.ts`）
- Test: `test/qq-adapter.test.ts`

**Interfaces:**
- Consumes: `src/qq/onebot.ts`（`OneBot`, `IncomingMessage`, `OneBotSendFailure`）, `src/channel/*`
- Produces:
  - `src/adapters/qq/index.ts`:
    - `export const QQ_CAPABILITIES: AdapterCapabilities`（`video: false`，其余 QQ 支持项为 `true`）
    - `export function toChannelMessage(msg: IncomingMessage): ChannelMessage`
    - `export function createQqAdapter(client: OneBot): ChannelAdapter`（`onPoke` 映射 `{ chatKey, userId: String(ev.userId), targetId: String(client.selfId) }`；透传 `onSent` 逐条置位与 `notSent` 标记；承接 QQ `shouldDownloadMedia`）
  - `src/app/adapters.ts`:
    - `export function buildAdapterRegistry(opts: AdapterAssemblyOptions): AdapterRegistry`
  - `src/app/runtime.ts`:
    - `export const connectAdapters: LifecycleHook`、`export const closeAdapters: LifecycleHook`
    - 全面清理 `runtime.ts` 中的 QQ 硬编码：
      - `isAuthorizedChatSource`（原 321-329）改用 `parseChatAddress` + `groupsByPlatform` + `isMasterUser`；若目标适配器 `capabilities.groupChat === false` 且入站为 `kind === "group"`，显式拒绝并记录日志（fail closed）；
      - `emit`（原 776-846）与 `react`（原 847-853）完全经 `registry.forChatKey(chatKey)` 调度，彻底删除 `qq:group:` / `qq:private:` `if/else` 与 `onebot.send*` 直调；
      - `groupWindowStage`（原 2291）与 `privateChatStage`（原 2337）改用 `isGroupChatKey`；
      - 全部 12 处 `config.master`（watch 过滤、`GroupProfile.master`、`bypassAllowed`、私聊 `[主人]` 标注、`openFish` `masters` 等）与私聊记忆召回（原 2356-2359 `formatSubjectId(platform, userId)`）、群自由拍 `buildShardRecallScope(..., platform)`（原 1612）、`selfOf`、`profileFor`、`groupMembersOf`、`capabilitiesOf` 统一经 `registry` + `masters` 路由；周报（原 1976/1980）显式标注仅 QQ。

- [ ] **Step 1: 编写失败单测 `test/qq-adapter.test.ts`**

覆盖以下断言：
- `toChannelMessage` 逐字段无损转换 OneBot `IncomingMessage`（含 `quoted`、`forward`、`cards`、`replyIds`、`arrivalSeq`、`mentions`、`images[].ref`、`videos`、`mediaOnly`，且 `userId`/`groupId`/`messageId` 为 `string`）。
- `createQqAdapter(mockOnebot)`：`sendText` / `sendImage` / `sendVoice` / `react` / `groupInfo` / `groupMembers` 正确委托；`onSent` 逐条触发；`onPoke` 正确填 `targetId`；OneBot 未连接时抛带 `notSent: true` 的 `ChannelSendFailure`；部分失败保留 `sentIds: string[]`。
- 带 `#鲸鱼娘` 后缀的 `chatKey` 经 `AdapterRegistry.forChatKey()` 正确路由且不产生 `NaN`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/qq-adapter.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/adapters/qq/index.ts`、`src/app/adapters.ts`，并改造 `src/app/runtime.ts` 与 `src/index.ts`**

保持 `sentStore.mark(payload.key)` 位于真实发送之后、`onSent` 逐条置位、`src/index.ts` ≤120 行且 6 个 `app.use` stage 名称顺序不变。

- [ ] **Step 4: 运行类型检查与全量测试**

Run: `npm run typecheck && npm test`
Expected: 全部 PASS（含 `test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/onebot.test.ts`、`test/qq-adapter.test.ts`）

- [ ] **Step 5: 提交**

```bash
git1 add src/adapters/qq/index.ts src/app/adapters.ts src/app/runtime.ts src/index.ts test/qq-adapter.test.ts
git1 commit -m "refactor(qq): 下沉QQ协议为平等ChannelAdapter并接入注册表"
```

---

### Task 5: 实现微信 iLink 协议加密、持久化状态与纯 Fetch 客户端

**Depends on:** `Task 1`（*与 Task 2/3/4 文件无重叠*）

**Files:**
- Modify: `src/paths.ts`（新增 `WECHAT_STATE_DIR`、`WECHAT_CURSOR_PATH`；复用既有 `AUTH_PATH` 指向 `config/auth.json`）
- Create: `src/adapters/wechat/ilink-crypto.ts`
- Create: `src/adapters/wechat/ilink-state.ts`
- Create: `src/adapters/wechat/ilink-client.ts`
- Test: `test/wechat-ilink-client.test.ts`

**Interfaces:**
- Consumes: `src/paths.ts`, Node 内置 `node:crypto`、`fetch`
- Produces:
  - `src/adapters/wechat/ilink-crypto.ts`:
    - `export function decodeIlinkAesKey(encoded: string): Buffer`（兼容 16B raw base64 与 32-char hex base64）
    - `export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer`
    - `export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer`
    - `export function generateWechatUin(): string`
    - `export function signUploadFileKey(fileKey: string, timestampMs: number): string`
  - `src/adapters/wechat/ilink-state.ts`:
    - `export interface IlinkAuthRecord { botToken: string; ilinkBotId: string; ilinkUserId: string; apiBase: string; updatedAt: number }`
    - `export interface IlinkCursorState { getUpdatesBuf: string; contextTokens: Record<string, string> }`
    - `export class IlinkStateStore`（`loadAuth` / `saveAuth` / `clearAuth` 读写 `config/auth.json` 的 `"wechat"` 字段，保持 `0600` 权限且不破坏其他 provider 凭据；`loadState` / `saveUpdatesBuf` / `getContextToken` / `setContextToken` / `clearContextToken` 读写 `var/wechat/state.json`）
  - `src/adapters/wechat/ilink-client.ts`:
    - `export class IlinkTokenInvalidError extends Error`（`errcode === -14` 时抛出）
    - `export class IlinkClient`（可注入自定义 `fetch`，零外网单测）：`getBotQrcode`、`getQrcodeStatus`、`getUpdates`、`sendMessage`、`getUploadUrl`、`uploadCdn`、`downloadMedia`、`getTypingTicket`、`sendTyping`

- [ ] **Step 1: 编写失败单测 `test/wechat-ilink-client.test.ts`**

覆盖以下断言（全离线 mock `fetch`）：
- `decodeIlinkAesKey` 正确解 16B raw base64 与 32-char hex base64；`encryptAesEcb` / `decryptAesEcb` 往返一致。
- `IlinkStateStore` 写入 `auth.json` 时保留既有其他 provider key 且权限为 `0o600`；`contextTokens` 与 `getUpdatesBuf` 重启不丢。
- `IlinkClient.getUpdates` 带完整协议头，遇 `errcode: -14` 抛 `IlinkTokenInvalidError`；`getBotQrcode` / `getQrcodeStatus` 不带 `Authorization` header。
- `IlinkClient.sendMessage` 透传 `context_token`、以 `string` 返回 uint64 `server_msg_id` 与新 `context_token`。
- `IlinkClient.uploadCdn` + `downloadMedia` 验证三步上传与 AES 解密下载。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/wechat-ilink-client.test.ts`
Expected: FAIL

- [ ] **Step 3: 更新 `src/paths.ts` 并实现 `ilink-crypto.ts`、`ilink-state.ts`、`ilink-client.ts`**

所有 uint64 字段均保持 `string`；任何错误日志绝不拼接 `botToken`。

- [ ] **Step 4: 运行测试与类型检查**

Run: `npm run typecheck && node --test test/wechat-ilink-client.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/paths.ts src/adapters/wechat/ilink-crypto.ts src/adapters/wechat/ilink-state.ts src/adapters/wechat/ilink-client.ts test/wechat-ilink-client.test.ts
git1 commit -m "feat(wechat): 实现iLink协议加密状态存储与HTTP客户端"
```

---

### Task 6: 实现微信 `WeChatTransport` / `WeChatAdapter`、登录 CLI 与运行时双平台接入

**Depends on:** `Task 4`, `Task 5`

**Files:**
- Create: `src/adapters/wechat/transport.ts`
- Create: `src/adapters/wechat/ilink-transport.ts`
- Create: `src/adapters/wechat/index.ts`
- Create: `scripts/wechat-login.ts`
- Modify: `package.json`（新增 `"wechat": "node --env-file-if-exists=.env scripts/wechat-login.ts"`）
- Modify: `.env.example`（补充 `QQ_ENABLED`（注明容器需显式 `false` 才关 QQ）、`WECHAT_ENABLED`、`MASTER_WECHAT`、`WECHAT_GROUPS`、`WECHAT_API_BASE`、`WECHAT_CDN_BASE`）
- Modify: `src/app/adapters.ts`, `src/app/runtime.ts`（注册 `WeChatAdapter`、注入 `masters`/`groupsByPlatform`、`printBanner` 输出各平台连接态）
- Modify: `scripts/doctor.ts`, `scripts/up.ts`（按 `QQ_ENABLED` / `WECHAT_ENABLED` 分支体检，不再硬性要求 `ONEBOT_WS_URL`/`MASTER_QQ`）
- Test: `test/wechat-adapter.test.ts`

**Interfaces:**
- Consumes: `src/channel/*`, `src/adapters/wechat/ilink-{crypto,state,client}.ts`
- Produces:
  - `src/adapters/wechat/transport.ts`: `export interface WeChatTransport`
  - `src/adapters/wechat/ilink-transport.ts`: `export function createIlinkTransport(options: IlinkTransportOptions): WeChatTransport`（支持注入 `now`/`sleep` 供单测毫秒级验证退避与 1h 冷却）
  - `src/adapters/wechat/index.ts`:
    - `export const WECHAT_ILINK_CAPABILITIES: AdapterCapabilities`（`groupChat: false, privateChat: true, react: false, quote: false, mention: false, image: true, voice: true, video: false, groupMembers: false, poke: false, forward: false`）
    - `export function createWeChatAdapter(transport: WeChatTransport, capabilities?: Partial<AdapterCapabilities>): ChannelAdapter`

- [ ] **Step 1: 编写失败单测 `test/wechat-adapter.test.ts`**

覆盖以下断言：
- **入站与媒体安全**：
  - 单聊文本（`message_id: "90071992547409931"`）→ `chatKey: "wechat:private:wx_u1"`、无精度丢失、缓存 `context_token`。
  - 入站图片 → 解密落盘至 `MEDIA_ROOT/inbound/wechat-<sha256前16>.<ext>`（无路径穿越、忽略外部恶意文件名）、填 `images[].ref` 并在正文注入 `[图片 <ref>]`。
  - 入站语音带 ASR `text` → 填充 `voiceTranscript` 并合入可见文本。
  - 预留群聊入站（带 `group_id: "room_99"`）→ 映射为 `wechat:group:room_99`，但在 `groupChat: false` 下由入站层 fail closed 拒绝且不建会话。
- **`context_token` 跨调用串行链**：
  - 单次 `sendText(addr, ["第一条", "第二条"])` 依次携带 `ctx_1` → `ctx_2`；
  - 紧接着调用 `sendImage(addr, imgPath)` 必须携带上一步 `sendText` 返回的 `ctx_3`（验证跨 `sendText` → `sendImage` 持久衔接）；
  - 第 2 条失败时抛出带 `sentIds: [firstId]` 的 `ChannelSendFailure`。
- **`-14` 冷却与退避**：
  - 长轮询收到 `IlinkTokenInvalidError` → 标记 `isConnected() === false`，注入时钟推进 `< 1h` 期间 `fetch` 调用计数为 `0`；期间 `sendText` 抛 `notSent: true` 的 `ChannelSendFailure`。
  - 连续 3 次网络错误触发 30s 退避（注入 `sleep` 断言参数）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/wechat-adapter.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `transport.ts`、`ilink-transport.ts`、`index.ts`、`scripts/wechat-login.ts`，更新 `.env.example`、`package.json`、`src/app/{adapters,runtime}.ts`、`scripts/{doctor,up}.ts`**

`scripts/wechat-login.ts` 登录成功前校验 `ilinkUserId` 不含 `#`/`:`，`status` 只报已登录状态与 `tokenLength` 不打印明文 token。

- [ ] **Step 4: 运行类型检查与全量测试**

Run: `npm run typecheck && npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/adapters/wechat/ scripts/wechat-login.ts scripts/doctor.ts scripts/up.ts package.json .env.example src/app/adapters.ts src/app/runtime.ts test/wechat-adapter.test.ts
git1 commit -m "feat(wechat): 实现微信iLink平等适配器并接入双平台运行时"
```

---

### Task 7: Prompt 平台中性化微调与 QQ+微信并发集成验收测试

**Depends on:** `Task 6`

**Files:**
- Modify: `prompt/group-profile.md`（平台中性措辞，保留变量名）
- Modify: `prompt/runtime.md`（最小中性化，严格保留 `test/prompts.test.ts:528-537` 断言锚点 `/主人的话.*同一套标准/`、`/群里.*不汇报过程/`、`^自由活动群：`）
- Modify: `prompt/memory-extract.md`（主体标识说明补充平台前缀语义）
- Create: `test/multiplatform-concurrent.test.ts`

**Interfaces:**
- Consumes: `src/channel/*`, `src/adapters/qq/index.ts`, `src/adapters/wechat/index.ts`, `src/app/adapters.ts`, `src/harness.ts`（`openFish`）
- Produces: 端到端离线多平台并发集成测试（基于 faux provider，零网络、零真实 key）

- [ ] **Step 1: 编写端到端并发集成测试 `test/multiplatform-concurrent.test.ts`**

覆盖以下核心验收场景（单进程同时挂载 `QQAdapter` + `WeChatAdapter` + `openFish`，按 `test/slang-runtime.test.ts` 先例隔离临时目录）：
1. **双平台同时并发服务**：QQ 群消息与微信主人私聊并发到达，断言微信入站通过 `isAuthorizedChatSource` 写入 `recent` 且打出 `gate` 日志；两路各自独立完成模型 `say_words` → `outbox` → `drain` → 各自适配器出站，互不串线。
2. **会话与私有记忆隔离 + 公共记忆共享 + 主体对齐**：`qq:group:42` 与 `wechat:private:wx_master` 独立 `conversationId` 与私有记忆键；公共记忆跨平台共享；微信私聊抽取出的 `wechat:wx_master` 主体在下一轮私聊召回命中。
3. **单平台故障隔离**：同一 registry 内模拟微信 `-14`（`notSent: true`），验证 `drain` 丢弃微信队首不卡死，且同一时刻 QQ 群收发完全正常。
4. **能力降级**：微信会话内模型先调用 `react` 收到 `platform_unsupported_react` tool error（无未捕获异常），随后改调 `say_words` 正常回复。

- [ ] **Step 2: 运行并发集成测试与 Prompt 守卫测试，按需微调 `prompt/`**

Run: `node --test test/multiplatform-concurrent.test.ts test/prompts.test.ts`
Expected: PASS

- [ ] **Step 3: 运行全量验证（类型检查 + 全量单测 + prompt 审查）**

Run: `npm run typecheck && npm test && npm run prompts`
Expected: 全部 PASS，零失败、零孤儿文档/工具告警。

- [ ] **Step 4: 提交**

```bash
git1 add prompt/ test/multiplatform-concurrent.test.ts
git1 commit -m "test(channel): 补充QQ与微信并发服务集成测试并中性化提示词"
```

---

## 执行波次与并行性说明

- **串行主干**：`Task 1 → Task 2 → Task 3 → Task 4`（按顺序完成平台无关核心抽象与 QQ Adapter 平迁，每步均有 `typecheck` + 全量回归测试）。
- **可并行分支**：`Task 5`（微信 iLink 加密/状态/客户端）仅依赖 `Task 1`，与 `Task 2–4` 文件无重叠；如选并行模式可在 `Task 1` 完成后单独开 worktree 并行实施，但因核心任务间强耦合（`Task 1→2→3→4→6→7`），**推荐串行执行**以零合并冲突稳步推进。

## 独立计划审查记录（Stage ①）

- **Reviewer**：`pi-worker heavy`（`glm-5.4`, `thinking: max`, `readOnly: true`, taskId `c988ae5b-fb0f-48e7-ad58-d30bc759546c`）
- **结果**：发现 6 Critical（C1–C6）、8 Suggestion（S1–S8）、8 Minor（M1–M8），**全部已吸收修订入 Spec 与 Plan**，无未决阻塞项。
  - C1（`isAuthorizedChatSource` 静默丢弃微信入站）→ 纳入 Task 4 & Task 7 断言；
  - C2（微信私聊记忆抽取 `compact.ts:903` 与召回 `runtime.ts:2356` 主体错位）→ 纳入 Task 3 & Task 4 & Task 7；
  - C3（`ChannelMessage` 真超集 + 微信图片哈希落盘与 `[图片 <ref>]` 占位）→ 纳入 Task 1 & Task 6；
  - C4（`fs-shared` / `commands/draw` / 9 工具注册闸 / `tool-surface.ts` 透传 `masters` & `capabilitiesOf`）→ 纳入 Task 3；
  - C5（微信 `botToken` 改存 `config/auth.json` + `var/wechat` 追加 `fs-shared` 封禁与 TOOL.md）→ 纳入 Task 3 & Task 5；
  - C6（引入最小 `tsconfig.json` 与 `npm run typecheck`）→ 纳入 Global Constraints & Task 1–7；
  - S1–S8 与 M1–M8 均已逐条落入对应 Task 范围与测试断言（`news.targetGroup` 明确本期保持 QQ 专属，避免过度设计）。
