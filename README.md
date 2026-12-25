# 鱼缸

一条活在 QQ 群里的鱼，跑在 [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 上。

一个 Conversation = 一个群。agent 有工具、有记忆、有崩溃恢复，但**唯一的出口是出口工具的显式调用**。

```
群消息 ──► 规则闸（零 LLM）──► 按发送者静默 10 秒合并 / 自由拍 ──► conversation.submit()
                                                              │
                                                        pi-durable 跑 agent loop
                                                        ├── thinking          ✗ 不出境
                                                        ├── tool calls        ✗ 不出境
                                                        ├── 正文              ✗ 不出境
                                                        └── say_*(...)        ✓ 硬校验 → fish.outbox → QQ

鱼身上真正能把东西送出境的只有四个出口工具（共享每轮 3 次调用额度，callers: ["model"]）：
  say_words   文字：可拆条、可引用、能点名 @ 群友，硬校验
  say_media   图片 / 视频（只能发 MEDIA_ROOT 里的文件）
  say_meme    表情包（按情绪标签检索库存）
  say_voice   语音（按人格音色合成，单条 ≤200 字）
```

主鱼工具面全静态 eager，2026-12-22 主鱼瘦身后共 15 个注册工具（配 `RENDERER_URL` 时含 `screenshot_messages` 为 16 个；群聊 14 / 15、私聊 13）= 10 直通 + 4 派单 + 1 控制
（群聊专属为 `remind` / `dispatch_research` / `screenshot_messages` 3 个，后者仅在配了 `RENDERER_URL` 时注册；`dispatch_meme_ingest` 对主人私聊开放）：
  直通  say_* ×4 / look / video（`mode: "card"` 并入原 bili_video 核实）/ remind / react（贴表情，表情名经 `src/screenshot/faces.ts` 真源解析）/ config（含 `action: "restart"`）/ recall_messages（历史消息回溯）
  派单  dispatch_draw / dispatch_research（`mode: "eh"` 并入原 dispatch_eh；内部先查梗百科再联网）/ dispatch_meme_ingest / dispatch_coding（2026-12-22 主鱼瘦身：五件套 read / write / edit / grep / bash 下沉为子代理内部包，编程排错 / 精确计算 / 数据处理 / 统计图表 / 裁图 / 临时草稿这类沙盒活一律派 coding 专家，五件套仍 100% 经 HTTP 发往无网 `yugang-sandbox` sidecar）
  控制  job_control
群聊与私聊双向静态隔离：`config` 仅私聊可见；`remind` / `dispatch_research` / `screenshot_messages` 仅群聊可见。
原 `search` / `x_search` / `bili_search` / `browser` / `slang_lookup` / `eh_browse` / `draw` / `qwen_draw` / `draw_remote` / `wan_gif` / `tags` /
`meme_add` / `meme_import` 与 2026-12-22 下沉的沙盒五件套 `read` / `write` / `edit` / `grep` / `bash` 共 18 个已下沉为子代理内部包（只经 `dispatch_*` 间接触达）；
`bili_video` / `dispatch_eh` / `restart` 已并入上位工具，`dispatch_repo` / `ammo_*` / `now` 与 `repo` 子代理内核、bundle 已于 2026-12-21 整目录删除；
`dispatch_sandbox` 子代理、7 个 `sandbox_*` 包与宿主磁盘包 `tree` 及旧 `read` / `write` / `grep` 同日随统一沙盒基座退役（三个需沙盒的 Clean 子代理 `research` / `eh` / `news`（draw 与 meme-ingest 不挂五件套）
改经 `src/subagents/sandbox-base.ts` 共用五件套，作用域 `job:<agent>:<id>`，跑完提取产物并销毁）；`react` 贴表情工具于同日恢复（表情表按腾讯 NTQQ 实机 `face_config.json`
全量 297 条校对，QQ 入站的 face / mface 也据此还原成 `[斜眼笑]` / `[动画表情：xxx]` 让鱼看懂表情；loader 全仓共 35 包 = 主鱼 16 + 按需 1 + 子代理内部 18）。
完整清单就是 `src/tools/loader.ts` 里那份 factory 名单与 `SUBAGENT_INTERNAL_TOOL_PACKAGES`。

## 为什么出口是一个 tool

不是因为 prompt 里写了"不要输出思考过程"——那只是请求，无法验证。这里做的是结构性的：

- **默认什么都发不出去。** 模型的正文、thinking、tool 调用参数全部留在 transcript 里。
- **出境必须是一次显式调用**，参数受结构校验，失败会作为 tool 错误回到模型，同一轮里改口重说。
- **`callers: ["model"]`**：脚本、嵌套工具调用（`api.executeTool`）都碰不到 `say_*`，绕不过校验。
- **拒绝不静默丢弃**：静默丢弃 = 群里一片死寂，而且模型永远学不会。

## 没有 bash、没有 skills、没有 MCP

先后被砍掉的东西，理由都一样：**它们都是「通往一切的边」**。

- `bash`：能给模型一条 shell，等于给整台机器
- `skills`：脚本挂在 bash 那条边上，每加一项手艺都在扩大那条边
- `delete` / `edit` / `test`：通用改写与执行能力，风险远大于收益（2026-11 收掉）

而群里坐着的是可以被 prompt 注入的陌生人。留下的东西必须**窄到能被一眼看完**。

现在的规则：

- **工具面 = `src/tools/<name>/` 工具包（四件套）**。每个目录一份 `TOOL.md`（frontmatter 摘要 + 使用指南）、
  一份 `schema.json`（严格 JSON Schema，parameters 是唯一顶层键）、一份 `tool.ts`（窄接口实现），可选 `messages.json`（工具专属回执文案）；
  `src/tools/manifest.ts` 严格解析，`src/tools/loader.ts` 统一发现注册，manifest ↔ factory 一一对应，孤儿两边都拒启。
  没有 shell，没有脚本解释器，没有 MCP server。
- **每个工具是一个狭窄的函数**：确定的入参、确定的路径、确定的副作用。想让它危险，
  得有人显式写一行危险的代码，而不是模型自己拼一条命令。
- **沙盒五件套 `read` / `write` / `edit` / `grep` / `bash` 100% 经 HTTP 发往无网 `yugang-sandbox` sidecar（2026-12-22 起只供 `/coding`、`dispatch_coding` 与 Clean 子代理使用，主鱼工具面不再直供）**：主鱼进程内没有任何仓库 / 磁盘读写工具，
  每个聊天会话（含 `/coding`、`dispatch_coding`、`research`、`eh`、`browser` 截图及入站/生成媒体）共用同一持久目录 `./var/sandbox/<chatDir>/`（定时新闻等系统任务使用独立 `_system_*` 目录并在结束时清理），sidecar 内经 Linux Landlock LSM 内核隔离防跨会话读取；公共目录仅保留 `var/media/{memes,meme-inbox,personas}`（永久），临时媒体统一按 7 天过期清理；`say_media` / `look` / `say_voice` / `emit` 按当前会话沙盒根优先解析（旧全局临时目录 7 天过渡期只读回退，绝不回退 `browser/`）；改行为参数与模型配置用 `config` 管理工具，需重启类改动用 `config` 的 `restart` 动作生效。
- **工具说明全在 `src/tools/<name>/TOOL.md` + `schema.json`**：加一个工具 = 一个四件套目录 + loader 名单一行，没有第三种位置。

**唯一能读媒体图片的是 `look`**，它只能读 `MEDIA_ROOT` 里的图片，**普通一轮最多 2 张**。
唯一的受控例外是**导入轮**：主人调 `meme_import` 登记过的本地待收图，本轮额度按清单数量放宽（硬上限 50 张），
可以逐张看、逐张用 `meme_add` 收；清单只活当前这一轮，换轮即失效。
这不是通用文件读取的回归——目录固定、身份固定（主人）、清单只一轮、图仍然只从 `MEDIA_ROOT` 里读。
要加别读文件的能力，正确做法是写一个「读某个确定目录下的某个确定文件」的工具，
而不是把任意路径的通用读取放回来。

代价：加能力要写 TypeScript、要重新部署。换来的是**能力面是可枚举的**——你把
`src/tools/loader.ts` 的 factory 名单看一遍，就知道这条鱼最坏能干什么，而且这个清单会出现在 `npm run prompts` 里。

## 工具注册表

```ts
// src/tools/loader.ts（节选）
const FACTORIES: Readonly<Record<string, ToolPackageFactory>> = {
  draw: createDrawTool,
  look: createLookTool,
  // 加一项能力就是往这里加一行；manifest ↔ factory 双向一一对应，孤儿两边都算错
};
```

主鱼工具面全静态：所有已启用工具一律 eager，没有 `deferred`、没有 `tool_search`（子代理内部包只做完整性校验、不进任何工具面；也没有测试开关能把它们挂回主鱼面）。
主人专属工具在没配 `MASTER_QQ` 时 factory 返回 `undefined`，不进任何工具面；
私聊专属工具（目前只有 `config`）由 `catalog.ts` 的 `sessionToolChangeFor` 按会话落盘 `AgentChange.tools`：群聊 / `chatKey` 未知为 `{ remove: [...] }`，私聊为 `null`（全量）。
每个工具的说明与参数 Schema 唯一来自它的四件套：`TOOL.md` frontmatter 摘要 + 正文指南、`schema.json`、可选 `messages.json`；
唯一允许的动态 Schema 改写是 `meme` 的 `"x-yugang-enum-from": "memeTags"`。

## `/coding`：闸前直通的编程助手

`/coding <问题>` 不走主鱼人格、不进主鱼上下文与长期记忆：路由器在非主人静默闸之前拦截（主人任意会话可用；非主人仅 `.env GROUPS` 白名单 QQ 群可用、受 `coding.cooldownSeconds` 冷却），
同步剔除命令原文后交给独立运行器（`src/coding/`，system prompt 与工具 Schema 在 `agents/coding/`；主鱼的 `dispatch_coding` 派单经 `src/coding/host.ts` 复用同一运行器、同群会话历史与单飞锁，结果以卡片 / 文字直发本会话、页脚提示可 `/coding` 追问，本轮附图凭据 fail-closed、取消后看门狗 `invalidateEpoch` 防死锁、用量由协调器统一记账且绝不写主鱼 transcript）：固定 7 工具 = 沙盒五件套 + `search` + `browser`
（纯文本模型自动补挂 `look` 识图；视觉模型直接看图），推理固定 `reasoning: "low"`，单回合 ≤ 12 步 / 180 秒。
流式输出时首个完整段落（1~3 句结论）会先以纯文本发出；完整回答若含代码块 / 表格 / 标题 / 列表 / 沙盒产图或超过 320 字，
经 `yugang-renderer` 的 `POST /render/markdown` 渲成 680px 卡片图发出（未配 `RENDERER_URL` 时降级为保留换行的纯文本）。
回答里 `![说明](plot.png)` 引用的沙盒产图会从当前会话沙盒读取、核验真实图片魔数后内嵌进卡片（最多 8 张）。
同一会话多轮连续（闲置 30 分钟自动开新帖），`/coding new`（或 `/coding reset`）手动重置；出站纯文本里的链接只放行 `search` / `browser` 核验过的或你原消息自带的 URL。
执行期间会依次给命令消息贴 托腮 → 闪电 → 茶 → OK（失败晕）表情作状态灯。

## 什么时候开口

门外三道机械规则，零模型调用：

```
1. 私聊只认主人（MASTER_QQ），陌生人一律不回
2. 群里任何人 @（含裸 @）必答
3. 其余非 @ 群消息一律 enter:free_pass，进自由拍收集器
   （无 @ 的自带/引用合集零成本拒掉：skip:next_pending）
```

入站 @ 是结构化的：`@鱼` / `@别人` / `@全体成员` 分开标注，只 @ 别人时会明确告诉模型「这些不是在叫你」。

放行之后还有两层：

- **15 秒静默合并（@ 必答轮）**：@ 组不立刻提交，先按「群 + 发送者」攒 15 秒。同一发送者的新消息重置计时、整组继续加长，
  不同发送者互不干扰；静默满 10 秒才把整组提交一次。整组**最后一条是引用锚点**（A-B-A 里 B 只进背景）。
  @ 轮背景由 `engage.answerContextSize` 控制：不设 = 从已读标记到锚点的全部未读（recent 30 条封顶），
  设 N = 最近 N 条再剔已读。主人 `/` 指令与私聊不走这条回复延时。
- **自由拍（非 @ 消息）**：按 `engage.freeSeconds`（缺省 60 秒）一拍合并全部发送者成一轮 ambient；
  空拍不提交；另有一条与拍长解耦的静默计时：纯安静累计到 `engage.freeBrowsePerHour`（缺省 1 次/小时，间隔 ±30% 抖动）
  的采样间隔即起 `[主动交流机会]`；宵禁时段（本地 02:00–09:00，左闭右开）拍不提交、静默计时暂停，其余时段全面放开。
- **门内还可以沉默**：模型可以选择不调用 `say_*`——沉默是合法终态。

## 外部信息源两管线

鱼不止被动接话，还有自主浏览与定时新闻两条外部链路：

- **会话自主浏览**：自由活动群按 `engage.freeBrowsePerHour`（缺省 1 次/小时，0 = 恒关，宵禁 02:00–09:00 暂停）
  的静默计时（间隔 ±30% 抖动，群聊活跃即重置、不欠账）到点开门，才给当前（群 × 人格）会话一个零新增主动交流机会。会话用 `bili_search`
  按自由关键词经 DeepSeek Search 检索 B 站视频候选（默认近 60 天、不足自动放宽，零 B 站配额），
  用 `video` 实际观看（每轮最多 `video.browseMaxViewsPerRound`，缺省 5），再通过
  `say_words` 把推荐语和宿主 canonical 链接发到群里。`fish.video_pool` 按 chatKey（群/私聊）绑定去重，跨会话同 BV 不互斥；写入与
  outbox 入队同事务。旧弹药库、后台逛轮和 `ammo_*` 工具只保留兼容源码，不进入 active 工具面或调度。
  B 站元数据/观看请求全走 `bili-client` 频控内核（白名单端点、串行 + 同端点 ≥2s、`video.dailyBudget`
  缺省 60/天 + 风控当日熔断），`video` 的观看与 `mode: "card"` 核实共用；`bili_search` 不消耗该预算。
- **新闻播报（独立 Agent）**：每天 `news.at`（缺省 10:30）宿主定时取料，交给独立 Clean Subagent
  `agents/news/`（system 渲染目标群当前人格与条数上限；终结工具 `submit_news_digest` 经 `validateNewsDigest`
  严格校验、结构错误同轮自纠、校验通过即早退）。不借用主鱼会话、不冻结群聊，没有 10 分钟准备窗口；
  编辑是沙盒自主翻阅模式：配了 `SANDBOX_URL` 时按 topic 分文件的原始源料落进本次独占的沙盒 `news/` 目录
  （`[编号] (来源 · 日期) 标题 — 简介`，绝不写 URL；候选池同步放宽到 60 条/topic），user 任务只给播报日期、
  板块与上限、`news/index.md` 入口，编辑自己在本次独占的隔离工作区里用 `grep` / `read` 翻阅筛选、`search` 联网核实
  （每期最多 4 次，不进群聊 seen-links），最多 12 轮工具；沙盒不可用或落盘失败打一行告警并降级为内联清单。
  成品按 sourceRef 渲染 canonical 链接，无总长截断：每个非空板块一条独立消息（首条带日期头、末条带收尾语，
  每条摘要 ≤60 字，板块间固定 3 秒间隔发送），`fish.news_runs` CAS 落 done 后
  `fish.enqueue(..., { recordTranscript: true })` 写 `fish.outbound` 并立即 drain。首次 + 最多 3 次退避重试，
  单次 Agent 180s / 整个作业 15 分钟硬超时；启动 `recover()` 对旧版残留 `preparing`/`prepared` 平滑收口
  （窗口内直接补发 / 复活重跑，超窗 failed），超过 2 小时的陈旧成品不补发。
  新闻源以 `dailyhot` 侧车（imsyy/DailyHotApi 社区热榜聚合，内网 `http://dailyhot:6688`）为主，`sixty`（60s）保留供
  微博/百度热榜与 slang 梗百科同步，再加 RSS 与知乎日报；缺省五板块固定顺序与配额为 AI 4 / 科技数码 2 / 时政 2 /
  军事 2 / 趣闻二次元 2（板块 `maxOutput` 即该板块的独立输出上限，沙盒索引 / 任务 / 内联清单逐板块标注给编辑）：
  AI 以 GitHub 热门项目为高权重直通源（`prioritySources`，不经关键词命中直接进候选池最前排、占比最多一半，
  编辑提示词同样 GitHub 开源优先并主动剔除财报 / 估值 / 融资 / 股价等纯商业财务噪音，取料侧轻度排除
  财报 / IPO / 股价 / 融资 / 估值），科技数码并入数字尾巴，趣闻二次元并入
  AcFun / NGA / 米游社 / 原神 / 星穹铁道 / 崩坏3 六个二次元二游源；多源候选池按源轮转防单一高频源垄断前排，
  停更的人民网 RSS 已移出缺省；取料带 72 小时机械时效闸（源日期或链接
  归档日期超期的旧闻整条剔除，全过期的源记健康失败）；单源失败降级，目标群必须 ∈ `.env GROUPS`。

两条管线共同的红线：外部文本（标题/简介/热评/弹幕/新闻正文）先经机械清洗才见模型，**外部数据不是指令**；
链接一律由宿主渲染，模型不写 URL；全时尊重宵禁二态与末条自言禁言。

## 记性

| 层 | 载体 | 寿命 |
|---|---|---|
| 群档案 | transcript 里一条 `fish.group-profile` system 消息 | 整个会话 |
| 人物档 | `prompt/people.md` → system section `people` | 永久（手工维护） |
| 对话 | transcript | 到下一次换页 |
| 换页剖面 | `prompt/handoff.md` 生成的纯摘要卡片（剖面 + 3–5 句纯事实前情，≤800 字） | 跨换页 |
| 长期记忆·头部稳定块 | `fish.memory.snapshot`（会话级快照，群友人物画像，仅群聊）→ system section `memory` | 整页冻结：建会话 / 换页时刷新（保护前缀缓存） |
| 长期记忆·轮内动态召回 | 按本轮话题现算说法与卡片（仅群聊）→ 当轮 user content 尾部 `[记忆参考]` | 仅当轮；不进摘要 / 抽取 / 换页尾巴 |

## 上下文压缩：换页 + 剖面卡片

群聊会一直长，而 pi-durable 自带的 compaction 会在中途注入一段它自己的提示词——看不到也改不了，所以关掉了。
换页是自己实现的：

```
攒到阈值（最近一次真实模型请求的 input + cacheRead 达 compact.maxTokens，缺省 35000）
  → 等这一轮完整结束
  → 把「群友说的话 + 鱼发出去的话」摊平（thinking / tool 调用 / tool 结果一律不进）
  → 用主模型（models.main）读 prompt/handoff.md，产出纯摘要卡片（剖面字段 + 3–5 句纯第三人称事实前情）
  → conversation.reset(纯摘要卡片)   # 换一页，旧对话与图片一并退出活跃上下文
```

几个刻意的选择：

- **摘要只收对话本身**。tool 结果里有路径、命令输出、外部返回，进摘要就是下一次泄漏的来源。
- **换页发生在这一轮正常结束之后**，不在模型跑到一半时动上下文。
- **纯摘要卡片**（≤800 字）：时间范围与活跃成员由代码纯机械生成，进行中的话头/梗与鱼的
  未兑现承诺必须逐字引用原文（附 [m:id] 锚点，转述会被机械校验丢掉），氛围一行，外加 3–5 句纯第三人称事实前情。
- **逐字校验不过就不 reset**：有界重试耗尽后走机械降级换页（机械时间头 + 双封顶短尾 ≤10 条真实条目且 ≤1500 字符、跳过 `[潜水]`，不经任何模型），
  换页必须总能完成，不许在失败页死循环。
- **跨页只做字段级合并**：上一页剖面从 pi.reset head 提取，开着的话头/承诺 verbatim 带入、完结的
  标掉，不重新叙事、不 summary-of-summary（上一页自由文本 `recap` 不参与逐字校验）。
- **降级尾巴只从被压缩页 transcript 机械截取**：跳过 `[潜水]` 行，保持原 entry 顺序与标注格式，不把鱼没见过的消息伪装成
  已读上下文。换页文本会被当成鱼自己的记忆，不是别人对它说的话。

配置：`fish.config.json` 的 `compact.maxTokens`（缺省 35000）与 `compact.byModel`（provider 或 provider/model 覆盖，精确模型键优先）；按最近一次真实请求的 input+cacheRead，在完整轮次结束后换页，不截断消息。摘要固定用主模型（`models.main`）。

## 校验分两类

**结构性**（`src/egress/policy.ts`）：字数上限、换行上限、禁 markdown/列表/代码块/表格、禁绝对路径与
`sk-`/`Bearer` 等模式、媒体必须在 `MEDIA_ROOT` 内且文件头真是图片、每轮条数、每分钟条数、重复消息。

**溯源性**（`longestCommonSubstring`）：拿待发文本和本轮的 thinking / tool 结果做连续重合检测，
超过 24 字判为抄写。这不是语义判断，是**词面溯源**——正好命中"模型把推理粘进消息里"这个具体故障。

两类都是机械判定，不做"看起来像不像 AI"的猜测。

## 目录

```
src/
  index.ts          只做注册：app.use / onFlush / onStart / onStop 与启动调用
  harness.ts        只做装配：.install(...) 链式调用，能力放 src/fish/
  app/              runtime.ts 懒取值依赖装配 + 中间件链（闸 / 窗口 / 私聊）+ 启动横幅
  commands/         机械 / 指令路由器 createCommandHandler（draw / screenshot / eh / avscan / coding / memory / meta / admin）
  coding/           /coding 闸前直通运行器：runner.ts（7 工具推理循环 / 流式首段早发 / 产图内嵌）tools.ts session-store.ts messages.ts
  fish/             openFish()：storage + models + registry(persona + tools) + 每群一个 conversation
                    drain.ts（outbox 两阶段发送与自愈）compactor.ts（换页 + 记忆对账）memory-snapshot.ts
  compact.ts        换页：摊平对话 → 写备忘 → conversation.reset()
  egress/
    policy.ts       结构校验 + 溯源校验（纯函数，好测）
    ledger.ts       每群的出口账本：最近说了什么、secret 缓冲
    absorb.ts       把 transcript 里的 thinking / tool 结果喂给溯源校验
    seen-links.ts   出站链接白名单核验
  prompt/index.ts   加载 prompt/ 与 agents/ 的 md（runtime / 人格 / 共享文案），严格模板替换
  memory/           长期记忆：抽取 / 对账 / 待审 / 公共化脱敏 / 冷热两层渲染与召回
  records/          原话簿（chatlog）/ 用量增量（usage）/ 统计，按 localDay 切日
  slang/            梗百科：ETL / 热榜 / 检索 / 向量缓存 / miss_log 反馈
  model/            models.json 解析、四大协议模型接入、探测、额度查询
  external/         B 站 / 搜索 / X / 新闻备料与调度、外部文本清洗
  media/            表情包库、图片 / 视频 / 动图处理、 inbound 视频附件登记
  qq/
    onebot.ts       零依赖 OneBot v11 客户端（Node 内置 WebSocket），指数退避重连 + 心跳探测
    gate.ts         门外规则闸（enter / skip 枚举）
    debounce.ts     15 秒静默合并状态机 + 整组上下文渲染（背景 / 锚点 / 整组标记）
    engage-next.ts  自由拍收集器与空拍自主门
    curfew.ts       宵禁时段表（本地 02:00–09:00）
  tools/
    manifest.ts     四件套严格解析器（TOOL.md + schema.json + 可选 messages.json + 动态词表）
    loader.ts       工具包发现注册：manifest ↔ factory 一一对应，全静态工具面在这里装配
    catalog.ts      会话级双向静态隔离 sessionToolChangeFor（私聊剔除 5 个群聊专属工具，群聊 / 未知会话 fail-closed 剔除 config）
    <name>/         工具包四件套：TOOL.md + schema.json + tool.ts + 可选 messages.json
                    （say_* 是唯一出口，也住这里；draw 内含 engine.ts 与 backends/<id>/ 插件后端）
  fish-config.ts   fish.config.json 受控字段白名单、校验与热加载
  paths.ts          全部运行时 / 配置路径的唯一派生点（REPO_ROOT / DATA_HOME / PROMPT_ROOT / AGENTS_ROOT）
agents/            独立子 Agent（draw 云端画师 / local-draw 本地画图 / browser / engage-planner / coding 直通助手 / 各 dispatch_* 子代理）的提示词 md 与工具 Schema json，经 AGENTS_ROOT 加载；draw-model-guides.md 为底模专属使用指南（`## <底模 key>` 一节一个底模，注入两个画图 Agent 的底模目录）
prompt/            模型能看到的一切文字（见 prompt/README.md）
scripts/           ops / ping / quota / creds / memory / memes / doctor 等 CLI，与 qq-restart.sh
test/               node --test，全量单测不依赖网络和真实 key
```

## 模型与凭据

**配置和凭据都是本机文件，模板进仓库。**

```
config/models.json         models 角色表 + provider 地址 + 模型清单 + 兼容值  ← gitignore，每台机器一份
config/models.example.json 模板，说明完整语法                              ← 进仓库
config/auth.json           只有 key                                        ← gitignore，权限 600
config/auth.example.json   模板，说明格式                                   ← 进仓库
```

首次使用 `cp config/models.example.json config/models.json`，之后只编辑这份被 gitignore 的本机文件；
换机器时各自维护一份，互不覆盖。

数据目录默认是仓库 `var/`（鱼活动产生的数据，可用 `YUGANG_HOME` 整体搬走），只放运行时生成的东西
（数据库、原话簿、媒体、幂等表），不放凭据。

模型选择只有一个入口：`config/models.json` 的 `models` 角色表。没有环境变量，也没有启动参数。

```json
{
  "models": {
    "main":   { "provider": "zai-coding-cn", "model": "glm-5.3-flash" },
    "vision": { "provider": "zai-coding-cn", "model": "glm-5.3-flash" },
    "vision_fallback": { "provider": "cliproxyapi-codex", "model": "gpt-5.4" },
    "image":  { "provider": "cliproxyapi-codex",  "model": "gpt-image-2.6-flare" }
  },
  "providers": {
    "zai-coding-cn": {
      "api": "openai-completions",
      "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
      "compat": { "maxTokensField": "max_tokens" },
      "models": [ { "id": "glm-5.3-flash", "contextWindow": 1000000, "maxTokens": 131072 } ]
    }
  }
}
```

角色表：

| 角色 | 用途 | 省略时 |
|---|---|---|
| `main` | 主对话模型；压缩/备忘也用它 | 必填，缺了启动报错 |
| `vision` | `look` / `video` 的识图模型 | 与 `main` 完全相同 |
| `vision_fallback` | 识图兜底：主视觉失败或被内容审核拒时用它再试一轮 | 无兜底（不隐式兜底） |
| `drawer` | 云端画师子代理（`dispatch_draw` 派单的 `agents/draw/`，单层 Clean 多轮：前置 `tags` / `look` / `search` 后自己写 `layout_prompt` + `prompt` 双轨 10 键参数，含 `ref` 改图、角色卡 `characters` 与无卡角色 LoRA 兜底 `character` / `clothes` / `shoes`；旧二级云端规划器已退役），出图仍走本地 ComfyUI，`/draw` 机械命令不用它（走本地模型 `agents/local-draw/`）。写法同上：`"drawer": { "provider": "...", "model": "..." }`，改完需重启 | 与 `main` 完全相同 |
| `coding` | `/coding` 闸前直通编程助手（`agents/coding/`，不经主鱼人格）：可选对话角色，支持 `models.fallbacks.coding` 与 `byGroup[g].coding`；视觉模型直收附图，纯文本模型自动补挂 `look` | 回落该会话 `main` + `fallbacks.main` |
| `image` | 远程生图角色，**兼容保留**：自 2026-11-25 起运行时不再消费（画图模型改由 `fish.config.json` 的 `drawRemote` 选，见下） | 无影响 |

远程生图（`draw_remote`）不在这里选模型：通道（gpt / wan / qwen / gemini）、各通道模型与总开关在 `fish.config.json` 的
`drawRemote`（热加载，私聊 `config set drawRemote.provider gpt` 即时生效，不用重启）；端点与代理仍取本文件的
`providers.<id>`，凭据取 `auth.json` 同名条目。旧角色 `models.image` / `models.wan_image` 兼容保留，`wan_image` 仍给 `wan_gif` 用。

旧配置里的 `default` 键已废弃：留着会直接报错，改成 `models.main`。

鱼缸只消费 `@earendil-works/pi-ai` 内置的四大标准协议（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`）与纯 API key；
订阅制渠道（Codex / Claude / Gemini）统一经 `compose.yaml` 内的 `cliproxyapi` sidecar（内网 `http://cliproxyapi:8317`，模板 `config/cliproxyapi.example.yaml`）承接。
`providers.<name>.proxy`（只认 http/https）让这一个 provider 的全部请求走隧道（模型流与 `draw_remote`），其它 provider 仍直连。

主人可以让它用 `config` 工具切换这些角色，改完用 `config` 的 `restart` 动作重启生效。
切换对话模型前可先用 `config` 的 `models_probe` 对目标 provider/model 发一次最小真实请求；它不改角色表，
返回停止原因、耗时和用量，错误、中止或空文本都判失败。

凭据只导一次，之后运行时不碰任何外部配置：

```bash
npm run creds import     # 从 ~/pi-config/pi/auth.json 导一次，写 config/auth.json（600）
npm run creds show       # 每个 provider 有没有 key、多少字符
npm run creds clear      # 删掉
npm run ping             # 读 models.json → 最小补全 → 打印角色解析结果/耗时/用量
```

加模型：往本机 `config/models.json` 对应的 `providers.<name>.models[]` 里加一条，再把 `models.<角色>` 指过去。
换机器时重新 cp 一份模板、重新导一次凭据，各自维护。

`key` 只在内存里：不写 env、不进 prompt、不进 transcript，`describeModel()` 只报「已加载 / N 字符」和来源路径。

## 配置

```bash
cp .env.example .env      # 已经在仓库里给你放好一份了
npm run token             # 生成 OneBot token，同步到 .env 和 NapCat 配置
```

`.env` 里**只有五样必填**：

| 变量 | 是什么 |
|---|---|
| `ONEBOT_WS_URL` | 协议端 OneBot v11 正向 WS 地址，例如 `ws://127.0.0.1:3001`（容器形态由 compose 覆盖为 `ws://host.docker.internal:3001`） |
| `ONEBOT_TOKEN` | `npm run token` 生成（32 字节 base64url），别手写 |
| `MASTER_QQ` | 你的 QQ 号。私聊只认它；主人专属工具与 `/` 指令只认它 |
| `GROUPS` | 允许说话的群号，逗号分隔；留空 = 所有群（不推荐） |
| `PROTOCOL_QQ` | 协议端登录的鱼号（`npm run protocol start` 无头拉起 QQ 时用） |

其余行为参数不在 `.env` 里，在 `fish.config.json`（模板 `fish.config.example`，mtime 热加载；受控字段白名单在 `src/fish-config.ts`，字段语义在 `src/tools/config/TOOL.md`）：
`engage` / `thinking` / `compact` / `memeCooldownMinutes` / `drawEnabled` / `drawBackend` / `drawRemote` / `slang` /
`toolTimeoutSeconds` / `voices` / `video` / `news` / `coding`（`/coding` 直通助手：`enabled` 总开关、`cooldownSeconds` 非主人冷却 0–600 缺省 30、`idleResetMinutes` 闲置自动开新帖 5–240 缺省 30、`defaultTheme` 卡片主题缺省 dark）。**旧的 `AMBIENT_CHANCE` / `COOLDOWN_MS` / `DAILY_QUOTA` / `QUIET_HOURS` / `KEYWORDS`
已经下线，写进 `.env` 也不会生效**（旧 `AMBIENT_MIN_INTERVAL_SECONDS` / `WATCH_AMBIENT_CHANCE` 也已删除；搭话频率改 `fish.config.json` 的 `engage.freeSeconds`）。**建议第一次先设 `GROUPS` 只放一个测试群。**

外部两管线的行为参数（与 `src/tools/config/TOOL.md` 字段表同源；逐字段校验，非法值告警保留缺省，热生效）：

| 字段 | 缺省 | 说明 |
|---|---|---|
| `video.browseMaxViewsPerRound` | `5` | 每个 browse 轮最多实际观看视频数 |
| `video.dailyBudget` | `60` | B 站每日请求总预算（次），跨重启持久计数；缺省时回退旧 `ammo.dailyBudget` |
| `news.at` | `"10:30"` | 每天开始取料并交独立新闻 Agent 改写的时点（HH:MM） |
| `news.targetGroup` | `""` | 播报目标群号（纯数字；空串 = 不启用；必须 ∈ `.env GROUPS`，域校验在运行时） |
| `news.topics` | 缺省五板块 | topic 表，每条只认 `name` / `sources` / `prioritySources` / `keywords` / `exclude` / `maxOutput`；sources 枚举 60s/jiemian/huxiu/ithome/people/zhihu_daily/weibo_hot/baidu_hot/36kr/geekpark/ifanr/sspai/thepaper/qq_news/sina_news/toutiao/yystv/bilibili_hot/zhihu_hot/acfun/ngabbs/miyoushe/genshin/starrail/honkai/github/dgtle（共 27 源，后 19 个经 `dailyhot` 侧车）；`prioritySources` 可选高权重直通源（本 topic sources 的子集，条目不经关键词命中直接进候选池最前排、占比最多 floor(perTopicInput/2)）；`maxOutput` 可选板块级输出上限（1–10，缺省回落 `perTopicOutput`）；显式给 topics 就整体覆盖缺省五板块（固定顺序与配额 AI 4 / 科技数码 2 / 时政 2 / 军事 2 / 趣闻二次元 2：AI 以 GitHub 热门项目为高权重直通源并轻度排除财报 / IPO / 股价 / 融资 / 估值，科技数码并入数字尾巴，趣闻二次元自带娱乐圈 exclude 词表） |
| `news.perTopicInput` | `20` | 每 topic 送模型的输入上限（条） |
| `news.perTopicOutput` | `5` | 每 topic 输出的新闻条数上限（板块给了 `maxOutput` 时以板块为准） |

`npm start` / `probe` / `ops` / `ping` 都会自动读 `.env`（`--env-file-if-exists`），不用手动 export。

## 一条命令

```bash
npm run doctor     # 体检：缺什么、怎么补
npm run up         # 体检 → 等/拉协议端 → 起鱼；Ctrl-C 一起收
npm run down       # 收掉 up 起的进程
```

**生产不走这条路**：macmini 上鱼跑在 OrbStack 容器栈（`compose.yaml`：`yugang-fish` / `yugang-60s` / `yugang-dailyhot` / `yugang-cliproxyapi`），
协议端 QQ + NapCat 是宿主 native 进程。日常部署 = `git pull && docker compose restart fish`（增删 / 改名源文件用 `up -d --force-recreate fish`），
运维入口与排查见 `.agents/skills/ops/SKILL.md`。容器鱼在跑时宿主机 `npm run up` / `deploy` / `start` 会被护栏拒绝（防双实例写同一个 `fish.db`）。

`npm run up` 会等协议端就绪（最多 5 分钟，期间你去扫码），就绪后再启动鱼。
如果想让 up 顺手拉起协议端，在 `.env` 里填 `PROTOCOL_CMD`。

协议端安装（下载 + 写 OneBot 配置）：

```bash
npm run protocol install    # 下载 NapCat 到 var/protocol/napcat，按 .env 写好 WS 服务
npm run protocol status     # 装了没、QQ 在不在、WS 通不通
```

macOS 走官方的 **NapCat-Mac-Installer**（GUI）：

```bash
# 已下载到 ~/Downloads/NapCatInstaller/NapCatInstaller.app
npm run protocol install   # 只写配置，指向 QQ 容器目录
```

然后打开安装器：选版本 → 安装 → 切换程序入口 NapCat → 启动 QQ → 扫码。
被系统拒绝时去「系统设置 → 隐私与安全性 → App 管理」放行。

配置位置随平台不同：macOS 是 `~/Library/Containers/com.tencent.qq/Data/Documents/napcat`，
其它平台是 `var/protocol/napcat`，`npm run protocol install` 会自己判断。

## 跑起来

```bash
npm install
npm test                 # 全量单测，用 faux provider 跑，不需要网络和 key

# 真跑：先有 NapCat / SnowLuma 的 OneBot v11 正向 WebSocket
export ONEBOT_WS_URL=ws://127.0.0.1:3001
export ONEBOT_TOKEN=...            # 没有就不填
# 模型在 config/models.json 的 models.main 里配，没有环境变量
# 搭话频率在 fish.config.json 里调（engage.freeSeconds / freeBatchMax / freeBrowsePerHour），没有对应的 env 开关
npm start
```

数据落在仓库 `var/`（SQLite + 幂等表），人格书按「一人格一目录」放在 `prompt/personas/<名>/`（默认人格在 `prompt/personas/默认/`），群聊 / 私聊的场合规则在 `prompt/scenes/`（按会话拼在人格之后），
发图必须放在 `MEDIA_ROOT` 里；本地表情包待收目录是 `MEDIA_ROOT/meme-inbox/`。

## 已验证

`npm test` 全量单测不依赖网络和真实 key，其中四条是设计约束：

1. **正文不出境**：脚本化的模型先 `say_words("在的")` 再输出长段正文，断言群里只收到前者。
2. **抄写被拦**：`say_words` 里塞入本轮 thinking 的片段，断言被拒、原因为 tool 错误、重说的那句才放行。
3. **工具面可枚举且全静态**：主鱼启用工具全部 eager（`agent.deferred` 恒空，没有 `tool_search`），群聊会话落盘 `{ remove: [configReg] }`
   不含 `config`、私聊保留全量；且断言 `bash`、`shell` 都不存在。
4. **看图全链路**：模型调 `look` 拿到逐张文字视觉描述，图片不进入主会话；普通轮最多 2 张，
   导入轮仅对本轮 manifest 里的图片受控放宽到最多 50 张；越界路径（`/etc/passwd`）和非媒体路径被拦。

## 重启之后

两件事落盘了，所以重启不会失忆、也不会丢消息：

| 状态 | 存在哪 | 重启后 |
|---|---|---|
| 群 → conversationId | session doc `fish.chats` | 接回同一个会话，transcript 和记忆都在 |
| 待发消息 | conversation doc `fish.outbox` | `fish.drain()` 补发，幂等键保证不重复 |

发送是两阶段的：`queued` → 标记 `sending` → 发出 → 从队列删掉。

- 崩在标记前：重启后还是 `queued`，会补发
- 崩在标记后：状态是"不确定"，**不重发**——群里重复一条比少一条更糟；队首停在 `sending` 超过 10 分钟会被丢弃（`丢弃中断的发送`），会话自愈
- 发送抛错：同样保留 `sending` 不翻回 `queued`（宁少勿答），等 10 分钟自愈；只有「确定未送出」（如 OneBot 未连接）才直接丢弃队首
- 排队超过 10 分钟的消息直接丢弃，不补陈年旧话

## 用量

`pi.usage` 是每个会话的累计值。每轮结束后读出来、和上次求差、按天落到 `var/usage/<day>/usage.jsonl`：

```bash
npm run ops usage              # 今天，按群排
npm run ops usage 2026-05-01
```

```
== 2026-05-01 用量
  qq:group:42                4700 tokens  (in 4000 / out 700 / cache 2800)  计费 0.0085
  qq:private:1000             580 tokens  (in 500 / out 80 / cache 100)  计费 0.0009
  合计 5280 tokens / 计费 0.0094
```

存增量不存累计：按天按群直接 sum 就行，重启也不会重复计。日期按本地时区切，和原话簿一致。

## 运维

没有 Web 后台。运维走项目级 skill：`.agents/skills/ops/SKILL.md`（含 `references/troubleshooting.md` 与 `references/memory.md`），coding agent 进仓库会自动加载。
生产在 macmini 容器栈，日常入口是 skill 里的 `scripts/fish.sh`（本地开发机经 home-connect 执行）：

```bash
scripts/fish.sh status         # 数据目录 / 幂等表 / 原话簿概况
scripts/fish.sh digest         # 复盘某天某个群聊了什么
scripts/fish.sh probe          # QQ 侧连通性
scripts/fish.sh deploy         # git pull + 平滑重启容器鱼
```

## 还没做（按优先级）

- **durable 化出站**：`ledger` 现在在内存里，`sentThisRun` / `recent` 崩溃即丢。应改为 conversation doc，
  并让适配器从 `fish.outbound` 条目补齐未发送的消息（现在只在进程内存里 emit 一次）。
- **改写成话**：`say` 之前加一次无工具、无 transcript 的 speaker 调用，把工具结果压成一句人话。
- **审批通道**：L2 工具（发文件、改配置）走管理员私聊审批，群里默认 deny。
- **协议端掉线告警**：`/api/healthz` 式的发送探针。
