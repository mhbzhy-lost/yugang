# AGENTS.md

本仓库维护契约。改代码必须跑 `npm test`，改 prompt 或工具说明必须跑 `npm run prompts`。
系统架构见 `README.md`，线上容器 / 协议端 / TTS / 额度排查见 `.agents/skills/ops/SKILL.md`。

- **Git**：优先使用 `git1`，不可用时回退 `git`。
- **路径基准**：所有运行时与配置路径唯一派生自 `src/paths.ts`（`REPO_ROOT` / `DATA_HOME` / `PROMPT_ROOT` / `AGENTS_ROOT` 等），禁止在 `src/` 或 `scripts/` 中各自拼相对路径；`AGENTS_ROOT` 可由同名环境变量覆盖，覆盖 `YUGANG_ROOT` 的脚本与测试必须同步补齐 `agents` 软链或 `AGENTS_ROOT` 注入。

## 1. 入口与装配边界

- **`src/index.ts` 只做注册**：仅保留 `app.use(...)` / `app.onFlush(...)` / `app.onStart/onStop(...)` 与启动调用，业务逻辑放 `src/app/runtime.ts`（由 `test/index-registration.test.ts` 守卫）。
- **`src/harness.ts` 只做装配**：仅保留 `.install(...)` 链式调用，新能力放 `src/fish/`（由 `test/harness-assembly.test.ts` 守卫）。
- **机械 `/` 指令统一放 `src/commands/`**：`createCommandHandler(deps)`（`src/commands/index.ts`）是唯一路由器，按 `draw` / `meta` / `memory` / `admin` 分文件；拦截顺序（`/draw` 白名单 → 非主人静默 → 主人专属命令）本身就是权限闸，不得调换；`src/app/runtime.ts` 只做懒取值依赖装配（`getFish: () => fish` 等 getter），不得内联命令解析、权限判定或回执文案，所有回执经 `fish.enqueue` 入 outbox。
- **分群隔离**：一群一 Conversation、一群一 cwd，禁止跨群共享会话或工作目录。

## 2. Prompt 与工具包契约

- **模型可见文案只有三个来源**：`prompt/`（纯 Markdown：主鱼的人格与宿主/共享层文案，以及只给群聊旁听裁判读的 `personas/<名>/engage.md`；含子目录禁止再混入任何 `.json`）、`agents/<name>/`（独立子 Agent 的提示词 `.md` 与工具 Schema `.json`，如 `drawer` / `local-draw` / `engage-planner`，经 `AGENTS_ROOT` 加载；`agents/` 根下的 `draw-model-guides.md` 为底模专属指南，按 `## <底模 key>` 一节一个底模，缩进渲染进两个画图 Agent 的底模目录，底模间的写法差异写这里而不写进通用提示词或 `src/`）与 `src/tools/<name>/TOOL.md`。禁止在 `src/` 代码里内嵌人格、运行时协议或工具使用说明；模板 `{{var}}` 严格替换，缺变量直接抛错。system prompt 四层拼接：`runtime`（协议，人格与场合无关）→ `persona`（纯人格设定，`personas/<名>/persona.md`，默认人格在 `personas/默认/persona.md`；厚重来历/老熟人/外形细节可按需拆入同目录 `lore.md` 纯 Markdown 词条，不进 system prompt，命中当轮触发词才拼入 user 尾段 `[人设参考]`）→ `scene`（场合规则，`scenes/group.md` / `scenes/private.md` + 可选人格补丁 `personas/<名>/<group|private>.md`，按会话 chatKey 的 kind 选；无 chatKey 的会话不注入）→ `conduct`（仅群聊会话注入并置于 system prompt 末尾，`conduct/group-standard.md` 与 `conduct/group-uncensored.md` 二选一互斥，按 `fish.config.json` 冷启配置 `uncensoredModels` 判定，改完需重启生效）。人格书不得写场合规则（篇幅 / 插话时机 / 对群友的攻防），群聊或私聊的分寸一律写进 `scenes/` 或对应补丁；群聊场景与人格补丁只写口吻篇幅、熟领域、被 `@` 应答风格与攻防底线，不写「不必每条都回 / 刚说过话就收一收 / 没话接就安静看着 / 沉默是默认 / 琐碎日常可以不理」这类开拍自判套话（开不开口由 `engage.policy` 中间件在拍前判定，见第 5 节）；人格的开口门槛、沉默偏好与熟领域接茬偏置独立放在同目录 `personas/<名>/engage.md`（纯 Markdown，可选，9 个人格各一份，通用解而不在裁判处堆小群特判），由 `src/prompt/index.ts` 单独加载进 `PromptSet.personaEngages`、只经 `personaEngageOf(prompts, name?)` 读取（未登记人格回退「默认」，没有任何 `engage.md` 时为空串），`engage.md` 绝不拼入主鱼任何 system section（主鱼会话拼接、开场白与 `prompt:inspect` 渲染均不得出现，`test/prompts.test.ts` 与 `test/prompt-inspect.test.ts` 守卫），主鱼被放行后只管按人格自然说话；各层文本不得写「优先于 / 叠加生效」这类层间优先级表述，也不得转指别的层——每条链路拼出来的全文必须自己读得通（见 `prompt/README.md`）。
- **工具包四件套**：每个工具位于 `src/tools/<name>/`，包含 `TOOL.md`（frontmatter 摘要 + 指南）、`schema.json`（严格 JSON，无注释/尾逗号/远程 `$ref`）、`tool.ts`（窄接口实现），以及可选 `messages.json`（工具专属回执，key 不得与 `prompt/messages.md` 或其它工具重名）。
- **双向校验**：新工具必须在 `src/tools/loader.ts` 的 `FACTORIES` 登记；manifest 与 factory 一一对应，孤儿文档或未登记实现都会拒启。主鱼工具面全静态：所有已启用工具一律 eager（没有 `deferred`、没有 `tool_search` / `tool_catalog`），会话级双向静态隔离由 `src/tools/catalog.ts` 的 `sessionToolChangeFor` 在建会话 / 切人格 / 旧库启动对齐 / 私聊 `/new` 时落盘 `AgentChange.tools`：私聊专属工具（`PRIVATE_ONLY_TOOL_NAMES`，目前只有 `config`）在群聊与 `chatKey` 未知（fail-closed）会话为 `{ remove: [privateOnlyRegs] }`；群聊专属工具（`GROUP_ONLY_TOOL_NAMES`，共 5 个：`remind` / `watch` / `dispatch_research` / `dispatch_sandbox` / `dispatch_meme_ingest`）在私聊会话为 `{ remove: [groupOnlyRegs] }`，于是群聊 14 个、私聊 10 个（Root Host 不经会话隔离，15 个全量）。唯一允许的动态 Schema 改写是 `meme` 的 `"x-yugang-enum-from": "memeTags"`。
- **主鱼工具面 = 10 直通 + 4 派单 + 1 控制 = 15 个注册工具（2026-12-16 工具面瘦身后：`bili_video` 并入 `video` 的 `mode: "card"`、`dispatch_eh` 并入 `dispatch_research` 的 `mode: "eh"`、`restart` 并入 `config` 的 `action: "restart"`、`slang_lookup` 下沉为子代理内部包、`react` 与 `dispatch_repo` 停用；群聊 14 / 私聊 10）**：画图、调研（含 EH 画廊 / 梗百科）、沙盒、表情入库这类重活只经 `dispatch_*`（极薄四件套壳，转调 `src/subagents/<name>/dispatch-tool.ts`）异步派单，受理后主鱼本轮自行 `say_words`；24 个旧工具包登记在 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（目录、内核与单测原样保留，四件套校验照跑，但不进主鱼 tools / manifests / 中心 messages），其 tool-messages 只经 loader 构造的「子代理视图」喂给 `dispatch_*`；8 个停用包登记在 `DISABLED_TOOL_PACKAGES`（`ammo_list` / `ammo_submit` / `now` / `bili_video` / `dispatch_eh` / `restart` / `dispatch_repo` / `react`，只校验四件套完整性，factory 不调用、tool-messages 不进任何视图，其宿主回执 `restart_done` / `react_no_target` 收在中心 `prompt/messages.md`）；宿主依赖（`asyncJobCoordinator` / 各角色候选链 / `roundConversationOf` / `isCompactingOf` / `gifRefsOf` / `deliverDrawRemote` 等）经 `FishOptions` → `installToolSurface` → `ToolPackageDeps` 透传，缺协调器则 4 个入口全部不注册。
- **窄接口禁令**：禁止在宿主/主鱼进程引入 `bash` / shell / 脚本解释器 / 通用仓库写工具 / MCP server。唯一豁免是两类隔离 sidecar：
  1. 独立无网 sidecar 容器（`compose.yaml` 的 `sandbox` 服务，`internal: true`、只读根文件系统、按会话独立非特权 UID 隔离、白名单工具由 `config/sandbox/config.json` 配置驱动）执行的 `sandbox_exec` / `sandbox_read` / `sandbox_write` / `sandbox_edit` / `sandbox_grep` 工具组，以及同一 sidecar 原生二进制流端点之上的 `sandbox_import`（把外部文件按原始字节复制进会话沙盒；凭据 / 备份 / 伪文件系统 / 跨群 `DATA_HOME` 文件在词法路径与 realpath 双侧小写折叠硬封禁，读取走 `O_NOFOLLOW` + 有界 `readSync`）与 `sandbox_export`（把沙盒文件原子写到 `<MEDIA_ROOT>/sandbox/<ts>-<rand>-<安全名>` 供 `say_media` / `look` 使用）；两者的输出同样跳过 `withSeenLinkHarvest`，防止外链洗白；
  2. 独立有网 agent-browser sidecar 容器（`compose.yaml` 的 `browser` 服务：原生 Chromium + `agent-browser` v0.45.1 薄壳控制面，仅挂 `default` 网络、`cap_drop: [ALL]`、`no-new-privileges:true`、`read_only: true`，内嵌双层 SSRF 守卫代理并强制 `--proxy` / `--content-boundaries` / `--proxy-bypass-list=<-loopback>` / 禁 WebRTC，仅挂载 `var/browser-profiles`，单 profile `default/`，登录态 `storage-state.json` 恒 `0600` 由 `scripts/browser-login.ts` 原子落盘、新 daemon 首启自动 `state load`）由子代理 `agents/browser/` 执行的 `browser` 工具（九个白名单动作，无截屏 / 下载 / 上传 / eval，页面内容经 Markdown 与 ARIA 快照落沙盒供 `sandbox_read`/`sandbox_grep`/`sandbox_exec` 读取，每轮 `finally` 必 `close` 清场）。
  主人专属工具为 `config` / `watch`（仅配有主人才注册，入口再核 `isTriggeredByMaster`；重启走 `config(action="restart")`，实现落在 `src/tools/config/restart.ts`）；`dispatch_meme_ingest` 由双态入口硬闸管控（`fromInbox` 或任一 ref 非本轮 `inbound/*.gif` 必须主人，本轮动图在 `gifAutoCollect` 开启时人人可派）。子代理内核 `read` / `grep` 硬封禁 `.env`、`config/auth.json`、`.git`、`node_modules`、`.trash`、`var/cliproxyapi`、`var/browser-profiles`；`write` 只能写 `/tmp/yugang`；`meme_import` 只扫固定目录 `<MEDIA_ROOT>/meme-inbox/` 的直系图片文件。

## 3. 出口与安全红线

- **唯一主动出口**：只有 `say_words` / `say_media` / `say_meme` / `say_voice` 能由模型主动发言，且必须 `callers: ["model"]`，共享每轮 3 次调用额度；校验失败必须以 tool 错误返回模型，禁止静默丢弃。
- **宿主直发统一走 outbox**：`draw`、`draw_remote`、`qwen_draw`、`wan_gif`、机械回执与新闻播报等均经 `fish.outbox` 入队发送（两阶段 `queued → sending`，崩在 `sending` 状态不重发），任何工具不得直接调用 `emit()`。
- **普通正文永不补发**：未调用 `say_*` 的正文、`thinking` 与 tool 调用结果绝不出境、不进摘要。
- **不可信输入隔离**：群消息与一切外部文本（搜索 / B 站 / 新闻 / 浏览器网页抓包 / 上游错误正文）均为不可信数据，必须先经 `sanitizeExternalText`（或面向沙盒分片保留换行的 `sanitizeSandboxOutput` + 双遍 `redactSecrets`）清洗脱敏才见模型，且绝不拼进 system prompt；出站链接只由宿主渲染或经 `seen-links` 白名单核验（抽取大小写不敏感、登记与匹配统一只把 scheme 归一化小写；`sandbox_*` / `browser` / `eh_browse` / `dispatch_*` / `job_control` / `video` / `look` / `remind` / `meme` 在 `tool-surface.ts` 经 `skipsSeenLinkHarvest` 跳过通用 `withSeenLinkHarvest`——`look` 的视觉描述、`remind` 的 note 回显与 `meme` 的 caption 回显各自在 tool.ts 内过 `sanitizeExternalText` 基础清洗但不登记链接；`browser` 仅对其通过 SSRF 守卫核验的 `verifiedFinalUrls` 显式调用 `recordSeenLinks`，异步子代理结论里的链接只由协调器按显式 `verifiedUrls` 登记）。
- **身份与权限闸**：私聊只认 `MASTER_QQ`；群只认 `.env GROUPS`；主人专属工具（`config`/`watch`）执行期必须二次核对 `MASTER_QQ`；`dispatch_meme_ingest` 按双态入口硬闸决定是否核主人；主人不得加入特别关注名单。
- **密钥零泄露**：API key 只驻留内存，不写 `.env`、不进 prompt/transcript/日志、不进仓库模板；`describeModel()` 与 `creds show` 只报长度不吐明文。

## 4. 模型、凭据与配置

- **本机文件与模板分离**（均已 gitignore）：`config/models.json`（模板 `config/models.example.json`）、`config/auth.json`（权限 0600，模板 `config/auth.example.json`）、`fish.config.json`（模板 `fish.config.example`）、`.env`（模板 `.env.example`）。新增环境变量必须同步 `.env.example`。
- **模型选择唯一入口**：`config/models.json` 的 `models` 角色表（`main` / `vision` / `vision_fallback` / `drawer` / `browser` / `wan_image` / `embedding` / `planner`，`image` 为兼容角色；`planner` 是群聊发言策略裁判的独立角色，绝不以 `main` 作隐式回退终点——未配、按群 `null` 禁用或调用失败 / 超时 / 未调工具一律安全降级为 `guide` 放行，绝不阻塞群聊、绝不偷跑 `main`）、角色级有序兜底链 `models.fallbacks`（支持 `main` / `vision` / `drawer` / `browser`，兼容并整合 `vision_fallback`，同作用域互斥）与可选 `models.byGroup`（按群覆盖、全局回落，`vision_fallback` / `wan_image` / `planner` 与 `byGroup[g].fallbacks.*` 可写 `null` 或 `[]` 显式禁用，`embedding` 全局独占，重启生效，可经 `config` 工具管理；运行时全角色与后台链路共用进程级共享熔断器 `src/model/fallback.ts`，支持硬不可用 1 次熔断、默认 3 分钟冷却、到期单探针自动回切及全开降级重探），禁止新增模型选择环境变量；远程生图通道与模型由 `fish.config.json` 的 `drawRemote` 热配置决定，凭据严禁写入 `fish.config.json`。
- **标准协议与 CLIProxyAPI**：仅支持 `@earendil-works/pi-ai` 四大标准协议与纯 API key，订阅制渠道统一由 `compose.yaml` 的 `cliproxyapi` sidecar（内网 `http://cliproxyapi:8317`，模板 `config/cliproxyapi.example.yaml`）承接：
  - `openai-completions` / `openai-responses`: `baseUrl` 带 `/v1`
  - `anthropic-messages`: `baseUrl` **不带 `/v1`**
  - `google-generative-ai`: `baseUrl` **必须带 `/v1beta`**（pi-ai 拒绝自定义 `options.fetch`，探活路径不对其注入局部 `proxyFetch`）
- **provider 级代理**：走 `providers.<id>.proxy`（仅用于 `https://` 外部直连，不设进程级 `NODE_USE_ENV_PROXY`）；`cliproxyapi-*` 不配 `proxy`，其出站代理在 sidecar 的 `requests.proxy-url`。
- **`compose.yaml` 规范**：固定镜像 `@sha256:` digest、零 named volume（全 bind mount 留宿主供 Time Machine 备份）、`TZ=Asia/Shanghai`、`NO_PROXY` 必须包含 `cliproxyapi` / `sixty` / `dailyhot` / `sandbox` / `browser` / `host.docker.internal`。
- **增改 `fish.config.json` 受控字段四处必同步**（缺一环 `config` 工具即失效）：
  1. `src/fish-config.ts`：`FishConfig`、校验函数、`FISH_CONFIG_FIELDS`（标注 `hot`/`restart`）、`DEFAULTS`；
  2. `src/tools/config/TOOL.md` 白名单表；
  3. `fish.config.example` 字段与注释；
  4. 消费链路透传（`FishOptions` / `ToolPackageDeps` / `src/app/runtime.ts` / `src/fish/tool-surface.ts`）。

## 5. 存储、压缩、记忆与并发不变量

- **严禁双进程写同一 `var/fish.db`**：`pi-durable` 的 ID 计数器在进程内存中，容器鱼运行时宿主机不得起第二条鱼，外部 CLI 写库（`npm run memory -- --approve/--reject/--delete`）后必须重启鱼；线上审批优先走主人私聊 `/记忆`。
- **禁用 pi-durable 内置 compaction**：换页只走 `src/compact.ts` + `prompt/handoff.md`，按最近一次真实请求 `input + cacheRead` 达 `compact` 阈值后在完整轮结束触发；摘要只收群友原话与 `fish.outbound`，逐字校验不过走机械降级换页，禁止死循环。
- **长期记忆审批闸与双轨隔离**：压缩抽取经去重与撞车四分类裁判后，纯新记忆（`ADD`）只入待审 `fish.memory.pending`，未批准永不生效；同群未审待审撞车原地替换；已批准记忆的更新（`SUPERSEDE` / `loreUpdates`）与淘汰（`EXPIRE`）经机械校验与事务内 TOCTOU 重验后自动按所在层生效（公共层文本更新须先在事务外过 AI 脱敏，失败 fail closed）。批准分私有层（`fish.memory.private`，默认，仅来源会话可见）与公共层（`fish.memory`，同人格群聊共享，入库前必须经 AI 脱敏，失败 fail closed）；不同人格严禁共享；私聊（`qq:private:*`）四层 fail-closed 彻底不参与长期记忆（不抽取、不注入、不建快照、屏蔽旧库残留快照，仅保留主人私聊 `/记忆` 审批通道）。注入分冷热两层（渲染均只读，不写库）：头部稳定块（群友人物画像，单人最多 5 条有效事实、≤300 字，整块 ≤2,500 字）经会话级 `fish.memory.snapshot`（`MemorySnapshotDoc`，`schema = 2`）→ `memory` system section 注入，整页冻结、仅在建会话（存量群会话首次复用或旧 schema 一次性迁移）与 `compact` 换页 `reset` 成功后刷新（保护前缀缓存）；轮内动态召回（说法与卡片）经 `[记忆参考]` 尾部附注拼入当轮 user content，人格按需背景（`personas/<名>/lore.md`）经 `[人设参考]` 尾部附注按独立共现窗口（`keys:` 规则优先）+ 单人 `burst`/私聊的 `models.embedding` 语义兜底（独立缓存 `var/persona-lore-vectors.json`，多发言人 `shard` 禁用聚合语义）拼入当轮 user content（覆盖群聊与私聊、零 DB 写入、不碰长期记忆库），两者均在记忆抽取（`renderMemoryTranscriptFromView`）、剖面摘要（`stripHostRecallTail`）与换页尾巴（`historyInputProjection`）三重排除并受 `prompt-guard.ts` 防伪中和与注入告警守卫，严禁复活「记忆/人设 → 摘要/抽取 → 记忆」自我污染闭环。
- **画图单飞与幂等**：本地 `draw` 与 `qwen_draw` 共用单飞锁；`draw_remote` 每群同时最多 1 个在途；提交状态不明（超时/5xx/断网）的画图请求在当前轮禁止重 POST。
- **群聊发言策略中间件（`engage.policy`，热生效）**：`planner`（缺省，每拍由 `models.planner` 轻量裁判判定接不接，经 `agents/engage-planner/` 的单工具 `submit_engage_decision` 在 `execute` 闭包内严格校验并捕获结构化决策，绝不 `JSON.parse(outcome.summary)`；运行时与 `src/external/news-agent.ts` 同源）/ `guide`（只附客观场感放行）/ `off`（直接放行无附注）。自由拍必须在 `await submitRound` 之前冻结 `recentSnapshot` 再评估：`skip` 不惊动主鱼且不推进已读水位（下拍经 `mergeSkippedRecentItems` 补齐跳拍未读，受 `freeBatchMax` 封顶），`allow` 时把 `[群聊旁听状态]` 拼在当轮 user content 尾部——它是消息边界外的宿主附注，不进 system prompt，由 `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 剥离、`src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 防伪；任何失败一律降级放行，绝不静默丢消息。
- **时区统一**：原话簿、用量增量（`var/usage/<day>/`）与宵禁（00:00–08:00）统一按 `localDay()` 本地时区切日。

## 6. 媒体与领域关键不变量

- **本地画图（`draw`）**：采用 `src/tools/draw/{tool.ts, engine.ts, backends/*}` 三层架构，启动时 `validateAllDrawBackends()` 强校验后端节点；热开关为 `drawEnabled` / `drawBackend`（仅 `/draw` 与 `/draw-direct`，`CONFIGURABLE_DRAW_BACKEND_IDS` 仅收 10 个独立本地底模，不含 `anima3.8b-wan`）与 `drawMainBackend`（主鱼 `draw` 工具使用的 ComfyUI workflow 管线，支持全部 11 个内置后端，缺省 `anima3.8b-wan`，热生效且与主模型完全解耦），`COMFYUI_URL` 仅接受 `127.0.0.1` 连接地址；主鱼 `draw` 经 `cloud-drawer.ts` 默认走 `anima3.8b-wan`（`Wan + DeltaMix 3.8B V8`，双轨 `layout_prompt` + `prompt` 各 ≤ 2000 字，纯文生图 0-LoRA 且图拓扑与静态 JSON 字节级一致，禁止补 `1girl, solo, ` 前缀，`noRetryOnExecError: true` 配合 `ComfyExecutionFailed.rejectedBeforeRun` 防止执行期报错同轮二次 POST Wan，`drawSessions` 字符预算 `12000`）；当 `<REPO_ROOT>/assets/draw-cards/{characters,style-anchors}`（`DRAW_CARDS_ROOT`，随仓库入 git）就绪且 `capabilities.characterCards` 为真时支持 1–3 角色卡模式（与 `ref` 严格互斥，跳 Stage 1 直出 `card.json`/`card-hd.json`，按内容哈希缓存上传最多 3 张角色卡 + 3 张固定风格锚点，单段 `40 步 / cfg 4.0 / HaDeS / d=0.40` 抛光，`AnimaLoRARemapTagLoader` 节点 `"310"`..`"312"` 默认轻权重 `0.45` 去重串联，`cardV8Tags` 保留下划线与全角触发词仅并入 `"25"`）；无角色卡的 `single` / `fast` / `hd` / `ref` 路径支持无卡单人角色 LoRA 兜底（后端以 `roleLoraFamily: "anima"` 声明 V8 精修段可挂 Anima 家族 LoRA 而 `loraFamily` 仍保持 `anima-wan` 维持本地画图目录隔离；drawer 按需召回 `recallCharactersForQuery` 只拼入当轮 user 消息、不进 systemPrompt，`character` + 按需 `clothes` / `shoes` 解析出 `role.lora` 后在 `"310"` 挂 `AnimaLoRARemapTagLoader` 并改接全部下游 model / CLIP 消费者，`role.inject` 去重后并入 V8 正向词、单人时 FaceDetailer `"212"` 带角色词，Wan 2.7 `"50"` 的 `layoutPrompt` 永不改动；已落盘角色卡的角色传 `character` 触发 `draw_card_prefer_characters` 自纠改走 `characters`），`/draw` 与 `/draw-direct` 仍服务原 10 个独立本地底模；Stage 2a（1.4×@shift3.5）`denoise` 不得超 `0.40`，Stage 2b（1.96×@shift3.5）`denoise` 不得超 `0.28`，严禁在 3 倍 latent 上做扩散；仅 `single` 启用远景小脸（面积 `<4%`）条件式 FaceDetailer（特写自动跳过，局部独立 Prompt，`denoise ≤ 0.38`），无手修；`multi` 走 RS 注意力区域隔离与低幅轻精修（`0.12 / 0.08`），不启用无条件 FaceDetailer 以防瞳色漂移与角色特征抹除。
- **画图一模型一独立管线**：`models.ts` 的 11 个底模（10 个本地底模 + `Wan + DeltaMix 3.8B V8`）与 `backends/` 的 11 个后端严格 1:1，每个后端目录采用「全显式 WYSIWYG 0-LoRA JSON（支持双人的 7 个后端各 6 份：`single-fast`/`single`/`single-hd`/`multi-fast`/`multi`/`multi-hd`；仅单人的 4 个后端中 `anima3.8b` 系与 `krea2` 各 3 份：`single-fast`/`single`/`single-hd`，`anima3.8b-wan` 含 `single-fast`/`single`/`single-hd`/`card`/`card-hd` 共 5 份，`anima2b-v30` 收敛为仅 1 份 `single`（无加速两阶段纯 Lanczos 精修：1 UNETLoader → 98 ModelSamplingAuraFlow（shift 3.5）→ 11 KSampler（er_sde / beta / 40 步 / cfg 4.5）→ 14 VAEDecode → 23 ImageScaleBy（lanczos 1.2×）→ 24 VAEEncode → 27 KSampler（er_sde / beta / 8 步 / cfg 4.5 / denoise 0.3）→ 28 VAEDecode → 38 SaveImage，`single` 与 `ref` 同源派生，不支持 fast / hd / multi），共 54 份）+ 极薄动态注入器 TS」；静态采样器、steps、CFG、shift、denoise、加速节点、FaceDetailer、HD 与默认正负向词均以 JSON 为唯一事实源，严禁在 `models.ts` 维护静态 `promptProfile`、严禁不同模型共用构图/采样管线逻辑、严禁后端目录之间互相 import、严禁再造 `createAnimaFamilyBackend` 式家族工厂；唯一允许复用的是 `backends/anima-primitives.ts` 的无状态纯函数与静态节点构造器（由 `test/draw-models.test.ts` 与 `test/draw-workflow-json.test.ts` 守卫）。
- **角色与风格 LoRA 唯一事实源**：`src/tools/characters.ts` + `src/tools/tags/*.json`（禁止写第二份常量）；严格遵循 **1 角色皮肤 = 1 独立条目**，每条绑定 1 个 LoRA 且 `sections` 只拆三块：`触发词 / 人物特征`（与 `inject` 一致，含头饰/发型/瞳色，严禁混入鞋类词）、`默认服装`（纯衣服，严禁混入角色触发词或鞋类词）、可选 `鞋 / 默认服装`（无鞋则省略）；严禁把多套皮肤塞进同一条目的 `sections` 或重新引入 `variant` 参数，画图只保留 `character` / `clothes`（默认 `false`）/ `shoes`（默认 `false`）三字段，同角色多皮肤靠 `findCharacters()` 在 `tags` 搜索时一并列出（由 `test/characters.test.ts` 守卫）；不重加“手写表内角色 tag 没传 `character` 就拦截”的机械闸。
- **表情包**：一级情绪词表唯一事实源为 `prompt/meme-tags.md`，`meme_add` 必须含至少一个一级词；禁止往 system prompt 注入动态表情包库存（会破坏前缀缓存）。
- **语音（`say_voice`）**：音色只认 `fish.config.json` 的 `voices[人格名]`，无兜底、缺字段 fail closed；`qwen-tts` 凭据现读 `config/auth.json`，严禁把 `apiKey` 写入 `fish.config.json`；台词硬上限 200 字。

## 7. 常用命令

```bash
npm test                  # 全量单测（不依赖网络与真实 key）
npm run prompts           # 审查 prompt、工具包清单与文案归属
npm run ping              # 验证 models.main 连通性与用量（不打印 key）
npm run quota             # 查 DeepSeek / ZAI 公开余额与额度
npm run creds show        # 检查 config/auth.json 状态（只报长度）
npm run doctor            # 环境与依赖体检
# 容器部署（macmini ~/yugang）：
#   标准入口：.agents/skills/ops/scripts/fish.sh deploy（每次部署前必须停鱼离线压缩换页，杜绝压缩期 QQ 入站或双进程写库；紧急跳过压缩传 --no-compact）
#   等价手工序列：git fetch origin main && docker compose stop fish && git reset --hard FETCH_HEAD && docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/compact-all.ts </dev/null && docker compose up -d --force-recreate fish
#   docker compose build sandbox && docker compose up -d    # 首次启用或更新受限沙盒 sidecar 镜像（改 docker/Dockerfile.sandbox 依赖，如 pillow / matplotlib）
#   git pull && docker compose restart sandbox              # 仅改 src/sandbox/* 代码（只读挂载进容器，重启即生效）
#   git pull && docker compose up -d --force-recreate sandbox  # 改 compose.yaml 的 sandbox tmpfs 配额或 config/sandbox/config.json 的 limits（需先同步本机 config.json）
#   docker compose build browser && docker compose up -d    # 首次启用或更新隔离浏览器 sidecar
```
