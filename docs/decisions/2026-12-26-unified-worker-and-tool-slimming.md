# 主鱼工具面瘦身、全能一次性二级 Worker 与命令精简（2026-12-26）

## 背景与目标

原主鱼默认暴露 15 个工具（群聊 14 / 私聊 13，工具声明与 Schema 总字数约 17.7k 字），后台同时存在 6 个割裂的专职子代理与带跨轮历史的 `CodingSessionStore`。这带来三类问题：

1. 主鱼上下文头部过重，模型需要在多个 `dispatch_*` 与 `job_control` 之间手工分流；
2. 跨人/跨权限多轮历史存在串读风险，且维护 `epoch` 状态机复杂度高；
3. `/coding`、`/开看图`、`/关看图`、`/记忆` 等旧机械命令与后台能力重叠，`/人格` 仅支持严格空格精确名匹配。

## 决策

1. **显式两级、全一次性（One-Shot）架构**：
   - 主鱼仅保留 7–8 个轻量静态 eager 工具（群聊：`say_words`、`say_meme`、`say_media`、`react`、`look`、`video`、`dispatch` + 条件 `say_voice`；主人私聊另加 `config`），群聊工具文档总量压至 ≤6,500 字。
   - 后台统一为单一全能一次性二级 Worker（`src/worker/`），彻底删除 `CodingSessionStore` 与跨轮 `epoch`。
   - Worker 入口冻结 `currentDate`，多步循环内 `systemPrompt` 与 `tools` 声明字节级稳定。
   - 模型候选链独立按 `coding → research → worker → main` 解析，**不修改** `SUBAGENT_ROLE_FALLBACK_CHAIN.worker`（保留给轻量 `meme-suggest`）。
2. **两层文档复用与轻门禁**：
   - `read_guide` 直接复用 `agents/{meme-ingest,eh,download}/system.md`（`meme` 附带 `prompt/meme-tags.md`）以及已授权工具包的 `TOOL.md` 正文。
   - `eh_browse`、`magnet_download` / `http_download` 与 `meme_*` 写操作保留轻门禁，引导先读对应领域 SOP。
3. **安全与隔离不变量**：
   - `src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest` 显式豁免 `"dispatch"`，防止 `action: "list"` 回显未核验 URL 洗白进 `seen-links`。
   - `browser_browse` 强制传入 `blockedUrl: isEhDomainUrl`，`verifiedUrls` 仅收集 `search` / `bili_search` / `x_search` / `browser_browse` 显式核验的非 EH http(s) URL。
   - `download` 仅主人且已配 aria2 时开放，`aria2Secret` 自动并入 `extraSecrets` 脱敏。
   - `generate_image` 单回合固定 `drawScopeId`，经 `isDrawScopeUncertain` 机械锁死同回合二次 POST。
   - 好友白名单私聊在 `/chat-draw` 开启时于 `dispatch` 入口走本地 `runChatDrawFastPath`，绝不触达云端 Worker。
4. **命令面精简**：
   - 以一次性 `/do` 取代 `/coding`（保留 `/download`、`/eh`、`/draw`、`/draw-direct`、`/截图`、`/avscan`、`/meta`、`/help`、`/关注`、`/new`、`/压缩`、`/chat-draw`）。
   - 移除 `/开看图`、`/关看图`、`/记忆` 路由（保留后台长期记忆抽取/审批/注入内核）与 `/查询可用人格`。
   - 升级 `/人格` 支持无空格、序号 `1..N`、大小写不敏感与唯一前缀/子串匹配。
   - `src/commands/index.ts` 与 `src/app/runtime.ts` 净行数只降不升（守住裁判 `loc-ratchet`）。
