# 鱼缸多平台抽象与微信（iLink）平等适配器设计文档

**日期**：2026-12-08（已吸收独立计划审查修订）  
**状态**：评审修订完成，待确认执行  
**适用仓库**：`/Users/mhbzhy/yugang`

---

## 1. 背景与目标

当前鱼缸（`yugang`）深度绑定在 QQ / OneBot v11 协议上（`src/qq/onebot.ts` 与 `src/app/runtime.ts` 硬编码 `qq:group:<number>`、`Number()` 剥号、`onebot.send*`）。本次改造实现三项核心目标：

1. **平台无关输入输出抽象**：将消息地址、入站归一化、鉴权源检查、门外规则闸、10 秒静默合并、自由拍、宵禁、上下文渲染（`[m:id]`）、出站投递、能力声明、主人闸与记忆主体从 QQ 硬编码中剥离。
2. **地位平等的 Adapter 架构**：QQ（OneBot v11）与微信（官方 iLink / ClawBot）实现同一套 `ChannelAdapter` 接口，经 `AdapterRegistry` 注册，**原生支持同时在线并发服务**（也可单开任一平台）。
3. **微信官方 iLink 接入与未来可扩展性**：接入腾讯官方 iLink / ClawBot HTTP 长轮询协议（合法、零封号、Mac mini ARM64 原生直跑），在微信适配器内部再隔离 `WeChatTransport` 接口并预留群聊路由扩展点——未来官方放开群聊或切换其他微信传输端时，鱼缸核心与 QQ 适配器零改动。

### 非目标（Non-Goals）

- 不引入任何第三方重型机器人框架（如 Wechaty / Koishi / NoneBot）；保持零重依赖、Node 原生 `fetch` / `WebSocket` 风格。
- 不破坏现有 SQLite（`var/fish.db`）中已存的 `qq:group:<id>` / `qq:private:<id>` 会话键、记忆键、视频缓存目录与原话簿路径（零存量数据迁移停机）。
- 不接入高风控的非官方逆向协议（Web 协议、已停服的 Gewechat / WeChatFerry、Windows 内存 Hook）；本次仅实现官方 `IlinkTransport`。
- 新闻播报（`news.targetGroup`）与周报本期仍保持 QQ 群专属，不做跨平台群播报（YAGNI，待微信群聊可用后再扩展）。

---

## 2. 调研结论摘要（选型依据）

基于 2026-12-08 对微信生态及 `@tencent-weixin/openclaw-weixin@2.4.10` 官方 SDK 源码的核验：

- **官方 iLink / ClawBot API** 是当前唯一合法、零封号、无需 Windows/模拟器的路线：
  - 端点：`https://ilinkai.weixin.qq.com`（业务 API）与 `https://novac2c.cdn.weixin.qq.com/c2c`（媒体 CDN）。
  - 鉴权：扫码登录（`POST /ilink/bot/getbotqrcode` → `GET /ilink/bot/getqrcodeuidstatus`，无 Auth header）获取 `bot_token`；业务 POST 带 `AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`iLink-App-Id: bot`、`iLink-App-ClientVersion: 0.3.0`、`X-WECHAT-UIN`。
  - 收发：`POST /ilink/bot/getupdates`（35s 长轮询 + 持久化 `get_updates_buf` 游标）与 `POST /ilink/bot/sendmessage`（携带单次有效、响应滚动续签的 `context_token`）。
  - 媒体：下载走 AES-128-ECB + PKCS7 解密（兼容 16B raw base64 与 32-char hex base64 双格式密钥）；出站上传走三步（`getuploadurl` → CDN 直传取响应头 `x-encrypted-param` → `sendmessage`）。
  - 关键边界：
    1. 所有 uint64 ID（`message_id` / `msg_id` / `svr_id` / `create_time_ms`）在 JSON 中为 **string**，不可转 `number`。
    2. `errcode === -14` 为 token 失效信号，须清有效态、进入 1 小时冷却暂停轮询（避免高频轰炸接口）并提示重新扫码。
    3. 截至 v2.4.10 仅支持单聊（`chat_type: "single"`）；当适配器声明 `capabilities.groupChat === false` 时，任何意外的群聊入站须在 `normalizeInbound` 显式丢弃并留日志（fail closed），且忽略 `WECHAT_GROUPS`。
    4. 微信全生态无消息级 `react`（表情回应），微信适配器声明 `capabilities.react = false`。

---

## 3. 核心架构设计

### 3.1 统一地址模型：`ChatAddress`

所有平台会话唯一标识统一采用三段式字符串 `chatKey`：

```
<platform>:<kind>:<id>
```

- `platform`: `"qq" | "wechat"`
- `kind`: `"group" | "private"`
- `id`: `string`（非空，且**禁止包含 `#` 与 `:`**，防止破坏人格后缀剥离 `lastIndexOf("#")` 与三段式解析；QQ 为纯数字串，微信为 `ilink_user_id` 字符串）
- 人格后缀保持既有约定：`<chatKey>#<persona>`，所有消费者必须先经 `baseChatKey()` 剥离后缀后再解析 `ChatAddress`。

**向后兼容保证**：现有 QQ 数据中的 `qq:group:123456`、`qq:private:10001` 完全符合该格式，无需任何数据库迁移。

### 3.2 平台无关消息与能力模型

- `ChannelMessage`（居住在 `src/channel/types.ts`）定义为现有 `IncomingMessage`（`src/qq/onebot.ts:64-104`）的**真超集**：
  - 完整保留 `mentions`、`arrivalSeq`、`atOthers`、`atOtherNames`、`images`（含 `ref`）、`videos`（含 `ref`）、`videoSegments`、`imageSegments`、`replyIds`、`forward`、`quoted`、`cards`、`mediaOnly` 等既有字段，确保 `round-images.ts`、`debounce.ts`、`commands/index.ts`、`look/tool.ts` 零字段丢失；
  - 将 `userId` / `groupId` / `messageId` 统一为 `string`（`src/qq/onebot.ts` 的 `IncomingMessage` 收敛为兼容别名或经 `toChannelMessage` 转换）；
  - 新增 `platform: PlatformId`、`kind: ChatKind`、`voiceTranscript?: string`。
- **微信入站图片闭环**：`IlinkTransport` 解密下载图片后，按内容哈希命名为 `wechat-<sha256前16>.<ext>`（严格后缀白名单，绝不信任外部文件名）落盘到 `MEDIA_ROOT/inbound/`，同时填 `images[].ref`（相对 `MEDIA_ROOT` 路径）并在正文注入 `[图片 <ref>]` 占位（与 `onebot.ts` `downloadImage` 同口径），使 `round-images.ts` 与 `look` 工具原生可见。

**平台能力声明（`AdapterCapabilities`）**（与实际实现的 `send*` 方法严格一一对应）：

```ts
export interface AdapterCapabilities {
  groupChat: boolean;      // QQ: true; WeChat iLink: false
  privateChat: boolean;    // QQ: true; WeChat iLink: true
  react: boolean;          // QQ: true; WeChat: false
  quote: boolean;          // QQ: true; WeChat iLink: false
  mention: boolean;        // QQ: true; WeChat iLink: false
  image: boolean;          // QQ: true; WeChat: true
  voice: boolean;          // QQ: true; WeChat: true（经 iLink filetype=3 上传）
  video: boolean;          // QQ: false（当前无 sendVideo，出站 media 仅图片语义）; WeChat: false
  groupMembers: boolean;   // QQ: true; WeChat iLink: false
  poke: boolean;           // QQ: true; WeChat: false
  forward: boolean;        // QQ: true; WeChat: false
}
```

能力差异处理原则（严格遵守 AGENTS.md「拒绝不静默丢弃」）：
- `FishOptions.capabilitiesOf` 经 `src/fish/tool-surface.ts` 透传给工具面。
- `react` 工具在目标会话 `capabilitiesOf?.(convId)?.react === false` 时，立即返回 `messages["platform_unsupported_react"]` 作为 tool error，绝不调用 `options.react`、绝不抛未捕获 `TypeError`。
- `say_words` 中的 `quote` / `mentions`：目标适配器不支持时按平台能力降级裸发（保留正文与媒体）。

### 3.3 平等的 `ChannelAdapter` 与 `AdapterRegistry`

- `ChannelAdapter`（`src/channel/adapter.ts`）定义统一的生命周期（`start` / `stop` / `isConnected` / `selfId`）、入站订阅（`onMessage` / `onSent` / `onPoke`）、出站投递（`sendText` / `sendImage` / `sendVoice?` / `react?`）与群信息扩展（`groupInfo?` / `groupMembers?` / `resolveVideoUrl?`）。
- `ChannelSendFailure` 保留 `sentIds?: string[]`（部分发送成功记账）与 `notSent?: boolean`（确定未送出如未连接/token 失效，供 `drain.ts:128` 丢弃队首而非卡死 10 分钟）。
- `AdapterRegistry`（`src/channel/registry.ts`）：按 `platform` 注册任意数量平等适配器；`startAll()` 用 `Promise.allSettled` 保证单平台启动异常不阻塞另一平台；`stopAll()` 逆序清理；`forChatKey(chatKey)` 先经 `baseChatKey()` 剥离人格后缀再路由。
- `src/app/adapters.ts`：抽离纯装配函数 `buildAdapterRegistry({ qq?, wechatTransportFactory? })`，供生产 `runtime.ts` 与并发集成测试共用注入缝。

### 3.4 微信适配器内部分层（`WeChatTransport`）与密钥存储

`src/adapters/wechat/` 内部拆为两层：
- `transport.ts`：`WeChatTransport` 抽象接口。
- `ilink-crypto.ts`：AES-128-ECB + PKCS7 加解密、双格式 `aes_key` 解析、`X-WECHAT-UIN` 生成、`md5(filekey + ts)` 签名。
- `ilink-state.ts`：
  - **凭据（密钥零泄露）**：微信 `botToken` 与账号元信息存入既有 **`config/auth.json`** 的 `"wechat"` 键（天然满足 `0600` 权限、已 gitignore、已在 `src/tools/fs-shared.ts:25` 硬封禁、且可被 `npm run creds show` 统一脱敏展示）；
  - **非敏感运行态**：`get_updates_buf` 游标与 `context_token` 缓存存于 `var/wechat/state.json`，且**同样将 `var/wechat` 追加进 `src/tools/fs-shared.ts` 硬封禁清单**与 `read`/`grep` `TOOL.md` 说明，纵深防御杜绝泄露。
- `ilink-client.ts`：纯原生 `fetch` 客户端（可注入 `fetch` 供离线单测）。
- `ilink-transport.ts`：长轮询（35s 超时、连续 ≥3 次失败 30s 退避、`-14` 清有效态 + 1h 冷却）、按 `to_user_id` 串行链式刷新 `context_token`（跨 `sendText` → `sendImage` → `sendVoice` 连续调用持久生效）、入站图片解密哈希落盘与 `[图片 <ref>]` 注入。
- `index.ts`：`WeChatAdapter` 实现 `ChannelAdapter`。

### 3.5 多平台身份、权限、记忆与配置

1. **环境变量（`.env` / `.env.example`）**：
   - QQ 侧（全量兼容）：`QQ_ENABLED`（缺省当 `ONEBOT_WS_URL` 非空为 `true`；容器 `compose.yaml` 强制注入了 `ONEBOT_WS_URL`，纯微信容器需显式设 `QQ_ENABLED=false`）、`ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`MASTER_QQ`、`GROUPS`、`PROTOCOL_QQ`、`BYPASS_GROUPS`、`DRAW_GROUPS`。
   - 微信侧（新增）：`WECHAT_ENABLED`（缺省 `false`）、`MASTER_WECHAT`、`WECHAT_GROUPS`（预留，`groupChat === false` 时忽略）、`WECHAT_API_BASE`、`WECHAT_CDN_BASE`。
   - `scripts/doctor.ts`、`scripts/up.ts` 与 `runtime.ts` `printBanner` 按已启用平台分支体检并输出各平台连接态。
2. **多平台主人闸（全链路统一）**：
   - `MasterMap = Partial<Record<PlatformId, string>>` + `hasAnyMaster(masters)` / `isMasterUser(masters, platform, userId)` / `isMasterPrivateChat(masters, chatKey)`。
   - 统一覆盖：`runtime.ts`（`isAuthorizedChatSource`、`bypassAllowed`、watch 过滤、`withContext` `[主人]` 标注、`GroupProfile.master`）、`gate.ts`、`commands/index.ts`、`commands/draw.ts`、`fs-shared.ts`（`assertTriggeredByMaster`）、9 个主人工具注册闸（`watch`/`write`/`tree`/`config`/`grep`/`restart`/`read`/`meme_import`/`meme_add`）+ `look` + `ammo_submit`、`fish/tool-surface.ts`。
3. **长期记忆与主体对齐（已确认策略）**：
   - 会话与私有记忆按 `platform:kind:id` 严格隔离；公共记忆按人格跨平台共享。
   - 主体 `subject` 三处同步对齐：
     1. `src/memory/scope.ts` `buildShardRecallScope(items, cleanText, platform)`；
     2. `src/app/runtime.ts:2356-2359` 私聊召回用 `formatSubjectId(platform, userId)`；
     3. `src/compact.ts:903` 抽取按 `data.chatKey` 派生平台（`qq` 保留现有数字+`name:` 兜底，`wechat` 固定 `wechat:${userId}`）。
4. **守卫测试与静态类型检查**：
   - `src/index.ts` 保持 ≤120 行、零控制流、6 个 `app.use` stage 名称与顺序不变；`src/harness.ts` 保持 ≤100 行、12 个 `.install(...)` 顺序不变。
   - 仓库当前无 `tsconfig.json`，新增最小类型检查脚本（`npm run typecheck` / `npx tsc --noEmit`）防止 `string | number` ID 漂移静默漏网。
