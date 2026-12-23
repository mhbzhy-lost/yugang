# 好友私聊白名单（热配置）与全场景 `/help` 实施计划

> **Goal:** 在 `fish.config.json` 新增热加载的 `privateWhitelist`（好友私聊白名单），为非主人白名单好友提供独立私聊会话（复用 `byGroup.private` 模型路由、独立沙盒、四层不参与长期记忆）、去主人化的 `prompt/scenes/private-friend.md` 场景模板、严格静态 8 工具面、受限 `/new` 与人格查切命令，以及按场景动态展示可用功能的 `/help` 机械命令。
>
> **Architecture:**
> - **配置层**：`fish.config.json` 新增 `privateWhitelist: string[]`（QQ 号字符串数组，兼容多平台扩展或纯账号 ID 数组；`effect: "hot"` 随 mtime 热加载，零重启生效）。
> - **门闸层**：`createGate` 新增可选动态判定 `isWhitelistedPrivate?: (platform, id) => boolean`；`src/inbound/pipeline.ts` 传入闭包现读 `state.fishConfig().config.privateWhitelist`；私聊分支先判主人（`reason: "private"`），再判白名单（`reason: "friend_private"`，绝不提权），其余继续 `stranger_private`。
> - **场景与运维隔离层**：新增 `prompt/scenes/private-friend.md`（沿用 `private.md` 的篇幅、括号 RP 与尺度，抹掉主人称谓与表情库管理说明），由 `loadPrompts` 加载为 `PromptSet.privateFriendScene`；`makeFishExtension` 注入 `isMasterPrivateOf(chatKey)`，仅主人私聊注入 `scenes/private.md` + `ops`，好友私聊注入 `scenes/private-friend.md`（仍叠加 `personas/<名>/private.md`、绝不注入 `ops`）。
> - **工具面三态静态隔离**：`sessionToolChangeFor(registered, chatKey, { isMasterPrivate })` 从两态升级为三态：
>   1. 群聊 / 未知键：剔除 `PRIVATE_ONLY_TOOL_NAMES`（`config`）；
>   2. 主人私聊：剔除 `GROUP_ONLY_TOOL_NAMES`（`remind`, `dispatch_research`, `screenshot_messages`），留 13 个；
>   3. 好友私聊：静态白名单只留 8 个（`say_words`, `say_meme`, `say_voice`, `say_media`, `react`, `look`, `video`, `recall_messages`），剔除其余全部（含 `config`、`dispatch_*`、`job_control` 及群聊专属工具）。
> - **命令层**：在 `src/commands/index.ts` 的非主人总闸（`③ if (!isMaster) return null`）之前增加两个受控槽位：
>   1. **`/help`（新增 `src/commands/help.ts`）**：仅对主人、白名单好友私聊、白名单群聊放行（陌生私聊与非白名单群聊静默 `null`），按当前场景与实际群/用户开关渲染可用命令与聊天能力，文案键收在 `prompt/messages.md`；
>   2. **好友私聊自控槽位（②f）**：仅当 `isPrivateChatKey(chatKey) && isFriendPrivate()` 时放行 `/new`、`/查询可用人格`、`/切换人格 <名>`（含 `/人格` 简写查询/切换），复用拆出的受限纯函数，绝不落入 `runAdminCommand` 全量入口。
>
> **Tech Stack:** TypeScript (Node native test runner), `pi-durable`, `fish.config.json` mtime hot-reload, `prompt/` Markdown loader & guard suite.

## Global Constraints

1. **零提权**：白名单好友私聊绝不满足 `isMasterUser` / `isTriggeredByMaster`，绝不注入 `ops.md`，绝不暴露 `config` / `dispatch_*` / `job_control` / `/admin` 运维命令。
2. **模型路由复用**：好友私聊 `chatKey = qq:private:<id>` 天然由 `groupOverrideKeyOf` 映射到 `byGroup.private`，不新增独立模型分组。
3. **记忆与沙盒隔离不变**：私聊继续按 `isPrivateChatKey` 四层 fail-closed 不读不写长期记忆，并独占 `./var/sandbox/qq_private_<id>/`。
4. **热加载生效**：改线上 `~/yugang/fish.config.json` 的 `privateWhitelist` 下一秒即生效，无需重启；同时支持主人通过 `config` 工具读写。
5. **契约守卫全绿**：改完后必须通过 `npm run prompts`、`npm run typecheck` 与 `npm test`。

## Review Focus

1. **陌生人私聊防穿透**：未在 `privateWhitelist` 内的非主人发普通消息或 `/help`、`/new`、`/人格`，必须一律 `stranger_private` / 静默 `null`（Task 2、Task 5 覆盖单测）。
2. **好友私聊防误注 `ops` 与防越权工具**：好友私聊会话的 system prompt 不得含 `ops.md` 片段或「只有你和主人两个人」，且 `AgentDoc.tools` 必须精确只有 8 个允许工具；重启启动对齐（`startup.ts`）和 `/new` 重置后仍保持 8 工具（Task 3、Task 4 覆盖单测）。
3. **热配置动态切换**：运行时动态将某 QQ 加入或移出 `privateWhitelist`，`gate` 与命令路由器的放行结果必须立即随之变化（无构造期冻结缓存）（Task 1、Task 2 覆盖单测）。
4. **命令槽位顺序红线**：`src/commands/index.ts` 原有拦截顺序（`/draw` → `/截图` → `/eh` → `/avscan` → `/coding` → 非主人静默 → 主人命令）不得破坏；`/help` 与好友私聊 `/new`/`/人格` 槽位绝不能绕过非白名单群/陌生人拦截，也绝不能让好友触达 `/压缩`、`/关看图`、`/记忆` 等主人命令（Task 5 覆盖单测）。
5. **全仓隐含 `isPrivateChatKey === 主人` 检查**：核验 `extension.ts`、`catalog.ts`、`admin.ts`、`prompt-inspect` 四处均改为显式区分 `isMasterPrivate` 与好友私聊（Task 3、Task 4 覆盖单测）。

## File Structure

- `src/fish-config.ts`, `fish.config.example`, `src/tools/config/TOOL.md`, `src/tools/config/schema.json` — 新增热加载字段 `privateWhitelist` 及校验/文档。
- `src/channel/gate.ts`, `src/inbound/pipeline.ts` — `createGate` 接入动态 `isWhitelistedPrivate` 判定与 `"friend_private"` 放行原因。
- `prompt/scenes/private-friend.md`, `src/prompt/index.ts`, `src/fish/extension.ts`, `src/fish/extensions.ts`, `src/fish/prompt-inspect/inspect.ts` — 加载好友私聊场景模板，区分主人私聊与好友私聊的 `scene` 和 `ops` 注入。
- `src/tools/catalog.ts`, `src/fish/group.ts`, `src/fish/startup.ts`, `src/fish/build.ts`, `src/fish/types.ts`, `src/commands/admin.ts` — 三态静态工具面隔离（好友私聊严格 8 工具）与启动对齐/`/new` 一致性。
- `src/commands/help.ts` (new), `src/commands/index.ts`, `src/commands/admin.ts`, `src/app/runtime.ts`, `prompt/messages.md` — 新增按场景分档的 `/help` 与好友私聊受限 `/new` / 人格查切槽位。
- `test/` — 补齐 `fish-config-schema`、`gate`、`static-tool-surface`、`prompts`/`scene`、`commands` 单测。

---

## Tasks

### Task 1: `fish.config.json` 热加载字段 `privateWhitelist`
- **Files:** `src/fish-config.ts`, `fish.config.example`, `src/tools/config/TOOL.md`, `src/tools/config/schema.json`, `test/fish-config-schema.test.ts`
- **Steps:**
  1. 在 `test/fish-config-schema.test.ts` 补失败用例：合法 QQ 号数组热加载通过、非法元素逐项告警剔除、全非法拒绝保留旧值、默认空数组。
  2. 在 `src/fish-config.ts` 新增 `privateWhitelist: readonly string[]`（`DEFAULTS` 默认 `[]`），实现 `checkPrivateWhitelist`（复用 QQ 号正则 `^[1-9][0-9]{0,23}$`，去重），在 `FISH_CONFIG_FIELDS` 注册 `{ name: "privateWhitelist", effect: "hot", check: checkPrivateWhitelist }`。
  3. 同步更新 `fish.config.example`、`src/tools/config/TOOL.md` 白名单表与 `src/tools/config/schema.json`。
  4. 跑 `node --test test/fish-config-schema.test.ts` 验证转绿。

### Task 2: `gate` 与 `inbound/pipeline` 动态放行白名单好友私聊
- **Files:** `src/channel/gate.ts`, `src/inbound/pipeline.ts`, `test/gate.test.ts`, `test/channel-pipeline.test.ts`
- **Steps:**
  1. 在 `test/gate.test.ts` 与 `test/channel-pipeline.test.ts` 补失败用例：白名单内非主人私聊返回 `{ enter: true, reason: "friend_private" }`；运行时动态从白名单移除后立即变回 `stranger_private`；主人私聊仍为 `reason: "private"`。
  2. 在 `src/channel/gate.ts` 扩展 `GateReason` 加入 `"friend_private"`，`AnyGateOptions` 增加可选 `isWhitelistedPrivate?: (platform: PlatformId, userId: string) => boolean`，在 `address.kind === "private"` 分支先判 `isMasterUser` 再判 `isWhitelistedPrivate`。
  3. 在 `src/inbound/pipeline.ts` 的 `createGate` 调用处注入动态闭包现读 `state.fishConfig().config.privateWhitelist`（目前按 `platform === "qq"` 匹配账号 ID），确保 `"friend_private"` 走与 `"private"` 相同的直答私聊轮而不进群自由拍/planner。
  4. 跑 `node --test test/gate.test.ts test/channel-pipeline.test.ts` 验证转绿。

### Task 3: 好友私聊场景模板 `private-friend.md` 与 `ops` 隔离
- **Files:** `prompt/scenes/private-friend.md` (new), `src/prompt/index.ts`, `src/fish/extension.ts`, `src/fish/extensions.ts`, `src/fish/prompt-inspect/inspect.ts`, `test/prompts.test.ts`, `test/scene.test.ts`, `test/prompt-inspect.test.ts`
- **Steps:**
  1. 创建 `prompt/scenes/private-friend.md`：复制 `prompt/scenes/private.md` 内容，将「只有你和主人两个人」「主人」等称谓替换为熟人/好友私聊表述，删除 `## 表情库` 中 `dispatch_meme_ingest` / `fromInbox` 管理段（保留 `say_meme` 轻松发表情包），保留篇幅、括号动作 RP、尺度与私密边界。
  2. 在 `src/prompt/index.ts` 的 `loadPrompts` / `PromptSet` 加载 `scenes/private-friend.md`（`privateFriendScene`）并纳入 `auditPrompts` 审计清单。
  3. 在 `src/fish/extensions.ts` 与 `src/fish/extension.ts` 传入 `isMasterPrivateOf?: (chatKey: string) => boolean`（基于 `FishOptions.masters` + `parseChatAddress`）：
     - `section("scene")`：私聊时若为 `isMasterPrivate` 用 `prompts.scenes.private`，否则用 `prompts.privateFriendScene`（同样按需叠加 `personas/<名>/private.md`）；
     - `section("ops")`：严格收紧为 `hasMaster && isMasterPrivate`，好友私聊绝不注入 `ops.md`。
  4. 同步更新 `src/fish/prompt-inspect/inspect.ts` 与 `test/prompts.test.ts` / `test/scene.test.ts` / `test/prompt-inspect.test.ts` 守卫用例并验证转绿。

### Task 4: 三态静态工具面隔离（好友私聊严格 8 工具）
- **Files:** `src/tools/catalog.ts`, `src/fish/group.ts`, `src/fish/startup.ts`, `src/fish/build.ts`, `src/fish/types.ts`, `src/commands/admin.ts`, `test/static-tool-surface.test.ts`, `test/startup.test.ts`
- **Steps:**
  1. 在 `test/static-tool-surface.test.ts` 与 `test/startup.test.ts` 补失败用例：好友私聊会话经 `sessionToolChangeFor` 精确剔除除 8 个白名单工具（`say_words`, `say_meme`, `say_voice`, `say_media`, `react`, `look`, `video`, `recall_messages`）外的全部注册工具；启动对齐 `isAgentConfigAligned` 能识别并修正旧配置。
  2. 在 `src/tools/catalog.ts` 声明 `FRIEND_PRIVATE_ALLOWED_TOOL_NAMES`（上述 8 个工具），为 `sessionToolChangeFor(registered, chatKey, options?)` 增加 `isMasterPrivate?: boolean`（缺省向后兼容按现逻辑，明确传 `false` 且为私聊时按好友私聊剔除全部不在允许集内的工具）。
  3. 在 `src/fish/group.ts`、`src/fish/startup.ts`、`src/fish/build.ts`、`src/commands/admin.ts`（`/new`）四处调用点统一基于 `masters` 计算 `isMasterPrivate` 并透传。
  4. 跑 `node --test test/static-tool-surface.test.ts test/startup.test.ts test/tools.test.ts` 验证转绿。

### Task 5: 好友私聊 `/new` & 人格查切，以及全场景动态 `/help` 命令
- **Files:** `src/commands/help.ts` (new), `src/commands/admin.ts`, `src/commands/index.ts`, `src/app/runtime.ts`, `prompt/messages.md`, `test/commands.test.ts`
- **Steps:**
  1. 在 `prompt/messages.md` 新增 `/help` 分场景文案模板键（`help_master_private`、`help_friend_private`、`help_group` 及可选功能行片段），确保零硬编码长文案。
  2. 在 `src/commands/help.ts` 实现 `isHelpCommand(text)`（匹配 `/help` / `/帮助`）与 `renderHelpText(ctx)`：
     - 主人私聊：展示全部命令与运维能力；
     - 好友白名单私聊：展示 `/help`、`/new`、`/人格`（查询/切换）及可用聊天能力（文字/语音/表情包/识图/看视频/历史回溯）；
     - 白名单群聊：按该群实际白名单状态动态列出 `/draw`、`/截图`、`/eh`、`/avscan`、`/coding` 与 `@`/自由聊能力（主人触发时附一行主人专属命令）；
     - 陌生私聊 / 非白名单群聊：静默返回 `null`。
  3. 从 `src/commands/admin.ts` 抽出受限自控处理函数（仅处理 `/new`、`/查询可用人格`、`/切换人格 <名>` 及简写 `/人格` / `/人格 <名>`），确保绝不包含 `/压缩`、`/关看图`、`/开看图` 等主人命令。
  4. 在 `src/commands/index.ts` 的非主人静默总闸前接入 `/help` 与好友私聊自控槽位（经 `deps.isFriendPrivate(chatKey)` 现读热配置），在 `src/app/runtime.ts` 装配依赖。
  5. 在 `test/commands.test.ts` 补齐三场景 `/help`、陌生人静默、好友私聊 `/new` + `/人格` 查切、好友私聊试图调 `/压缩` / `/记忆` / `/coding` 静默的完整测试，跑通全量 `npm run prompts && npm run typecheck && npm test`。

### Task 6: 线上配置热更新与验收
- 经用户确认后：
  1. 分别提交 Gemini 人格校准（commit 1）与本计划实现（commit 2）；
  2. 推送并执行标准 `fish.sh deploy`（含停鱼全量换页，刷新存量会话）；
  3. 在 macmini `~/yugang/fish.config.json` 原子写入 `"privateWhitelist": ["994273476", "965303982"]`（`mistCK` 与 `专家`）并验证 `loadFishConfig()` 零告警生效。
