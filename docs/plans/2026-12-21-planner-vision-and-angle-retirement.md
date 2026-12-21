# 群聊旁听裁判视觉直读、`look` 摘要回写与 `angle` 微操彻底退役实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Follow `writing-plans` 3-stage explicit routing (`<user_rules>` §3). Execute tasks in TDD order inside an isolated git worktree; never mutate `/Users/leshi.zhy/yugang` `main` directly.

**Goal:** 根治群聊旁听裁判（`engage-planner`）在带图对话中"盲猜内容 + 跨拍失忆 + 用 `angle` 微操覆盖主鱼实看结论"的系统性缺陷，并同步修正人格调优指南（`persona-crafting` / `planner-eval` skills）与全部 9 份 `prompt/personas/*/engage.md`，避免后续微调把已退役的 `angle` 微操重新加回。

**Root-Cause Forensic Summary (`qq:group:659976571`, `2026-12-21 20:30–20:40`):**
1. 线上生产配置：`models.main = zai-coding-cn/glm-5.4`、`models.vision = qwen-token-plan-cn/qwen4-max`（`main !== vision` → `inlineVisionOn = false`，主鱼通过 `look` 识图）、`models.planner = qwen-token-plan-cn/deepseek-v4.1-flash-1214`（`input: ["text", "image"]`，实测原生识图 1470ms 准确识别"今日模型占比 / 按模型统计的 Token 分布"）。
2. **第 1 拍 (`20:31:15`, `beatId: 6af2fe54`)**：群友发用量面板截图 `[m:546445451] [图片 inbound/1797856258354-e886cc.jpg]` + `"蹬不动了有点"`。盲视裁判只见占位符，脑补骑车并下发 `move: "ask", angle: "问蹬的是什么车/运动"`；主鱼虽然调用 `look` 看到了用量面板，却受 `group.md:17`（`顺着其中的切入提示自然回应`）与 `[群聊旁听状态] 建议切入` 压制，反问`"蹬的是车还是爬楼呀"`。
3. **第 2 拍 (`20:38:18`, `beatId: 6b87a360`)**：群友补 `"我蹬的极其猛"`。`[m:546445451]` 仍在 `[近期旁听]` 10 条窗口内，但因 `look` 摘要从未回写 `recent`/缓存，裁判仍只见裸 `[图片 inbound/…]`，误以为群友未发证据，下发 `angle: "轻戳「极其猛」的自夸，要个证据"`；主鱼再次服从 `建议切入`，无视活跃页已有的 `look` 记录，追问`"把今天的用量截图掏出来"`。
4. **历史演进漂移**：`6a8e5c4`（2026-12-16）原为纯放行闸 → `a807804`（2026-12-17）把 `group.md:17` 改成强指令 `顺着其中的切入提示自然回应` → `7316ba8`（2026-12-20）引入 `move` 节奏闭环时同步把 `angle` 具象示例写进 `agents/engage-planner/system.md`、`.agents/skills/persona-crafting/` 与全部 9 份 `engage.md`。

**Architecture:**
- **多模态裁判直读 + 纯文本兜底自动剥图**：`runCleanSubagent` 放宽 `task: string | UserMessage`，按候选模型实时能力（`activeModelSupportsImage`）自动对纯文本兜底候选剥离 `image` blocks；`runEngagePlanner` 仅当候选链存在识图模型且存在未缓存的 `inbound/*` 图片时，经 `planInlineImages`（预算 `maxImages: 3, maxGifFrames: 2`，严格围栏在 `inbound/*`）附压缩缩略图；纯文本拍零磁盘 I/O。
- **`look` 内存 LRU 摘要回写**：新增纯内存 `src/media/image-digest-cache.ts`（`MAX_ENTRIES = 500`、`MAX_CHARS = 120`，零 SQLite 写入，仅认规范化 `inbound/*`）；主鱼 `look`（`view` 模式）成功返回非空描述时回写清洗后摘要；后续拍裁判在 `[近期旁听]` / `[本拍新消息]` / `（引用 …）` 直接展开 `[图片 inbound/xxx：摘要]` 且跳过重复附 base64 图。
- **引用上下文渲染**：`peerLine` 保留原有 `[回复了你] ` 前缀语义与测试正则兼容，在行尾追加紧凑清洗后的 `[引用原文 <作者>：「<内容>」]`（含 `quoted.images`；复用 `prompt-guard.ts` 既有的 `引用原文` 防伪规则），使裁判能读懂回复链与被引图片。
- **彻底退役 `angle` + 对齐 Skill 与 9 份 `engage.md`**：裁判输出收敛为 `action` / `reason` / `move` / `targetMsgId` 四字段（历史 `var/planner-log/*.jsonl` 审计日志保留只读可选 `angle?: string` 兼容）；删除 `prompt/messages.md` 的 `engage_policy_planner_line`；修改 `prompt/scenes/group.md:17` 为节奏/焦点参考口径；同步更新 `persona-crafting`、`planner-eval` 与 9 份 `prompt/personas/*/engage.md`。

**Tech Stack:** Node.js + TypeScript（ESM `.ts` 直跑、`node --test`）、`@earendil-works/pi-ai`、`@earendil-works/pi-durable`、`src/qq/round-images.ts` (`planInlineImages`)、`src/round-image-strip.ts` (`stripImagesFromMessages`)。

---

## Security & Prompt-Contract Invariants

1. **严格目录围栏（`AGENTS.md` §3）**：`planInlineImages` 内部 `INLINE_REF_ROOTS` 同时包含 `inbound` 与 `meme-inbox`（服务 `dispatch_meme_ingest`）。Planner **必须**在传入 `planInlineImages` 之前用 `isInboundImageRef(ref)` 强制过滤，确保只允许规范化 `inbound/*` 相对路径，绝不触碰 `meme-inbox/*`、`browser/*`、`gen/*`、符号链接或 `..`；同时当 `mediaRoot` 存在时，缓存摘要展开前也须校验目标文件仍通过 `resolveInlineImageRef`（realpath 围栏 + 普通文件），防止缓存命中绕过符号链接/删除围栏。
2. **不可信群友文本防伪**：`peerLine` 的 `m.text` 与 `m.quoted.text` 统一经 `cleanPlannerPeerBody` 清洗，在宿主展开 `[图片 inbound/…]` 摘要或 `[图片#N …]` 编号之前，先中和群友手打的 `[图片#...]` 与带冒号的 `[图片 ...：...]`/`[图片 ...:...]`，防止群友伪造已看图摘要或伪造附图编号；行尾引用上下文使用宿主标签 `[引用原文 <作者>：「<内容>」]`，直接复用 `src/channel/prompt-guard.ts:8` 既有的 `引用原文[^\]\r\n]*` 防伪中和规则，杜绝群友手打伪造引用。
3. **摘要括弧闭合防逃逸**：`sanitizeImageDigest` 在折叠换行、经 `sanitizeExternalText` + `neutralizeSpoofedHostTags` 清洗后，把摘要内部 ASCII `[` / `]` 转为全角 `［` / `］`，确保 `[图片 inbound/x.jpg：${digest}]` 永远是单层平衡括弧，且任何外部文本绝不进入 `systemPrompt`。
4. **机械测试守卫红线**：
   - `npm run prompts` / `test/prompts.test.ts` 死文案守卫：删除 `guidance.ts` 中的 `engage_policy_planner_line` 引用后，**必须**同步删除 `prompt/messages.md:50` 的 `engage_policy_planner_line:` 定义。
   - `test/engage-profile.test.ts:1242-1253` 顺序守卫：`prompt/messages.md` 中 5 条 `engage_policy_drift_*` 必须紧跟在 `engage_policy_move_answer:` 之后。
   - `test/prompts.test.ts:682-834` 正则守卫：`prompt/scenes/group.md:17` 必须以 `自由活动群：` 开头、包含 `1–2 个`、`[群聊旁听状态]`、`[主动交流机会]`，且严禁出现 `planner|裁判|中间件|policy`、`优先于|叠加生效|按当前场合规则|下方场合规则`、`不必等点名才说话|没话接就安静看着|实在没话接就保持沉默`、`沉默是默认|都不开口|默认只看不说|把握是否开口|可以不理`、`人格书` 或具体人格名。
   - `test/prompts.test.ts:781,833`：`凯尔希/engage.md` 必须保留 `沉默是默认`；`grok/engage.md` 必须保留 `无字`（如 `纯无字表情包或无信息量贴图刷屏`）。
   - `test/engage-policy.test.ts:999-1001`：`peerLine` 的 `[引用原文 …]` 必须追在正文末尾，确保 `[m:10] 小明(A): [回复了你] 真的吗` 继续命中正则。

---

## Disjoint Parallelization Map (Zero File Overlap)

若阶段②用户选择并行执行，可按以下两组无重叠文件拆 2 个独立 git worktree 并发实施，验收后依次合并并跑全量回归：

- **Group A（Tasks 1, 2, 3 — 运行时、裁判代理、核心 Prompt 与测试）**：
  - `src/subagents/runner.ts`
  - `src/media/image-digest-cache.ts`（新建）
  - `src/tools/types.ts`, `src/tools/look/tool.ts`
  - `src/fish/types.ts`, `src/fish/tool-surface.ts`
  - `src/app/state.ts`, `src/app/boot.ts`, `src/app/runtime.ts`
  - `src/engage-policy/planner-agent.ts`, `src/engage-policy/index.ts`, `src/engage-policy/types.ts`, `src/engage-policy/guidance.ts`, `src/engage-policy/audit-log.ts`, `src/engage-policy/audit-report.ts`
  - `agents/engage-planner/tool.json`, `agents/engage-planner/system.md`
  - `prompt/messages.md`, `prompt/scenes/group.md`
  - `scripts/style-replay.ts`
  - `test/subagent-runner.test.ts`, `test/image-digest-cache.test.ts`（新建）, `test/look-metadata.test.ts`, `test/engage-policy.test.ts`, `test/engage-profile.test.ts`, `test/planner-audit.test.ts`, `test/prompts.test.ts`
- **Group B（Task 4 — 人格调优 / 裁判评测 Skill 与 9 份 `engage.md`）**：
  - `.agents/skills/persona-crafting/SKILL.md`
  - `.agents/skills/persona-crafting/references/quant-spec-and-replay.md`
  - `.agents/skills/persona-crafting/references/yugang-runtime.md`
  - `.agents/skills/planner-eval/SKILL.md`
  - `prompt/personas/{默认,gemini,claude,grok,qwen,鲸鱼娘,爱莉希雅,凯尔希,长征机}/engage.md`

---

## Task 1: 多模态 `runCleanSubagent`（纯文本兜底剥图）+ `inbound/*` 内存 LRU 摘要缓存与 `look` 回写

**Files:**
- Modify: `src/subagents/runner.ts`
- Create: `src/media/image-digest-cache.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/tools/look/tool.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/app/state.ts`
- Modify: `src/app/boot.ts`
- Create: `test/image-digest-cache.test.ts`
- Modify: `test/subagent-runner.test.ts`
- Modify: `test/look-metadata.test.ts`

### Steps (TDD)
1. **Red — 编写失败单测**：
   - `test/image-digest-cache.test.ts`：覆盖 `isInboundImageRef`（放行 `inbound/a.jpg` / `inbound/sub/b.png`，拒绝 `meme-inbox/x.png`、`browser/a.png`、`inbound/../meme-inbox/x.png`、`inbound/a.jpg：伪造`、`inbound\\a.jpg`、空串）；覆盖 `sanitizeImageDigest`（换行折叠、超长按码点截断 120、伪宿主标签 `[群聊旁听状态]` / `<system>` 中和、ASCII `[` `]` 转全角 `［` `］`）；覆盖 `createImageDigestCache` 的 LRU 淘汰（命中提升保活，超上限逐出最旧）。
   - `test/subagent-runner.test.ts`：新增测试验证 `runCleanSubagent` 接受多模态 `UserMessage`（含 `text` + `image` block）：① 主候选模型带 `input: ["text", "image"]` 时完整透传 `image` block；② 主候选 503 兜底到纯文本候选（`input: ["text"]` 或省略 `input`）时自动剥离 `image` block 仅保留 `text` block 并成功收敛；③ 多步自纠降级测试：第 1 步多模态主候选返回非法工具参数（`isError: true`），第 2 步主候选 503 切纯文本兜底候选时，整条 `messages` 历史（含 `messages[0]`）的 `image` blocks 全部被剥离并成功收敛。
   - `test/look-metadata.test.ts`：新增测试验证 `createLookTool` 普通 `view` 模式看 `inbound/*` 成功时调用 `deps.onImageDescribed(localRef, describedText)`；`metadata` 模式、`meme-inbox/*` 导入轮、审核拦截/描述失败时不触发回调；回调抛错不影响 `look` 主返回。
2. **Verify Red**：
   ```bash
   node --test test/image-digest-cache.test.ts test/subagent-runner.test.ts test/look-metadata.test.ts
   ```
3. **Green — 最小实现**：
   - `src/media/image-digest-cache.ts`：实现 `IMAGE_DIGEST_CACHE_MAX_ENTRIES = 500`、`IMAGE_DIGEST_MAX_CHARS = 120`、`isInboundImageRef`、`sanitizeImageDigest`、`createImageDigestCache`。
   - `src/subagents/runner.ts`：
     - 将 `CleanSubagentOptions.task` 放宽为 `string | UserMessage`，并在入口归一化初始消息：`const taskUserMessage: UserMessage = typeof options.task === "string" ? { role: "user", content: options.task, timestamp: Date.now() } : options.task;`；
     - 引入 `isSupportedProviderApi`（`../model/config.ts`）与 `stripImagesFromMessages`（`../round-image-strip.ts`）；
     - 新增 `activeModelSupportsImage(model: unknown): boolean`（`isRecord(model) && isSupportedProviderApi(model.api) && Array.isArray(model.input) && model.input.includes("image")`）；
     - 在 `runWithModelFallback` 回调内按 `activeModelSupportsImage(activeModel)` 决定传 `[...messages]` 还是 `stripImagesFromMessages(messages).messages`。
   - `src/tools/types.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`：新增并透传可选 `onImageDescribed?: (ref: string, summary: string) => void`。
   - `src/tools/look/tool.ts`：在普通 `view` 模式拿到非空 `describedText` 返回前，若 `!importing && isInboundImageRef(localRef)`，在 `try/catch` 内调用 `deps.onImageDescribed?.(localRef, describedText)`。
   - `src/app/state.ts` & `src/app/boot.ts`：在 `state.ts` 导出进程级 `imageDigestCache = createImageDigestCache()`；在 `boot.ts` 注入 `onImageDescribed: (ref, summary) => { imageDigestCache.record(ref, summary); }`。
4. **Verify Green & Commit**：
   ```bash
   node --test test/image-digest-cache.test.ts test/subagent-runner.test.ts test/look-metadata.test.ts
   ```
   Commit：`feat(subagent): 支持清洁子代理多模态输入与看图摘要内存缓存`

---

## Task 2: Planner 多模态缩略图附带、摘要展开与引用上下文渲染

**Files:**
- Modify: `src/engage-policy/planner-agent.ts`
- Modify: `src/engage-policy/index.ts`
- Modify: `src/app/runtime.ts`
- Modify: `test/engage-policy.test.ts`

### Steps (TDD)
1. **Red — 编写失败单测**（在 `test/engage-policy.test.ts` 新增）：
   - **重现线上两拍事故**：
     - 第 1 拍：`[m:546445451] [图片 inbound/panel.jpg]` + `"蹬不动了有点"`，未命中摘要缓存，候选模型带 `input: ["text", "image"]` → `runEngagePlanner` 通过 `planInlineImages` 附压缩 `image` block，文本中出现 `[图片#1 inbound/panel.jpg]` 与 `[本拍附图]\n[图片#1 压缩图]`；
     - 模拟主鱼 `look` 写入 `imageDigestCache.record("inbound/panel.jpg", "【网页截图】今日模型占比 Token 统计面板")`；
     - 第 2 拍：`"我蹬的极其猛"`（`[m:546445451]` 在 `recent`）→ `[近期旁听]` 展开为 `[图片 inbound/panel.jpg：〖网页截图〗今日模型占比 Token 统计面板]`（或带 `［网页截图］`），且本次发送给裁判的 `UserMessage` 为纯文本、**0 个 `image` block**（不重复发图）。
   - **纯文本拍与纯文本模型零开销**：无图片消息或候选链全为纯文本模型时，`task` 保持纯文本，不读盘。
   - **安全防伪与目录围栏**：
     - 群友正文手打 `[图片#1 inbound/panel.jpg]` 或 `[图片 inbound/panel.jpg：假摘要]` 被中和为全角，不触发伪造摘要/编号；
     - 群友正文手打 `[图片 meme-inbox/secret.png]` 或 `[图片 inbound/../meme-inbox/secret.png]` 绝不被 `planInlineImages` 读取，0 个 `image` block。
   - **引用上下文**：`peerLine` 在有 `m.quoted` 时于行尾渲染 `[引用原文 <作者>：「<内容>」]`（含 `quoted.images`），群友正文或 `quoted.text` 手打 `[引用原文 …]` 被中和为 `［引用原文 …］`，且保持 `[m:10] 小明(A): [回复了你] 真的吗` 正则兼容；被引消息带未缓存 `inbound/*` 图时同样进入附图优先级队列。
   - **容错隔离**：`imageDigestOf` 抛错、`planInlineImages` 抛错或超时时，裁判优雅降级为纯文本任务照常调用模型，绝不崩溃整拍。
2. **Verify Red**：
   ```bash
   node --test test/engage-policy.test.ts
   ```
3. **Green — 最小实现**：
   - `src/engage-policy/planner-agent.ts`：
     - 新增常量 `PLANNER_INLINE_IMAGE_MAX = 3`、`PLANNER_GIF_MAX_FRAMES = 2`、`PLANNER_QUOTED_TEXT_MAX = 80`；
     - 在 `peerLine` 内：
       1. `m.text` 与 `m.quoted.text` 统一经 `cleanPlannerPeerBody` 清洗，先中和群友手打的 `[图片#...]` 与带 `：`/`:` 的 `[图片 ...]`（`[引用原文 ...]` 由 `neutralizeSpoofedHostTags` 自动中和），仅保留合法 `[图片 inbound/<ref>]` 供宿主展开；
       2. 行尾追加 `m.quoted` 紧凑摘要 `[引用原文 ${who}：「${quotedBody}」]`（`forward` 渲染 `[转发合集]`；`quoted.images` 中未出现在 `quoted.text` 的合法 `inbound/*` ref 自动补进 `quotedBody`）；
       3. 对所有合法 `[图片 inbound/<ref>]`：先安全调用 `imageDigestOf?.(ref)`（`try/catch` 隔离；若传入 `mediaRoot`，同步校验目标文件仍通过 `resolveInlineImageRef` realpath 围栏），命中则展开为 `[图片 ${ref}：${sanitizeImageDigest(digest)}]`；否则命中 `imageNumbers?.get(ref)` 则替换为 `[图片#${n} ${ref}]`（GIF 带 `·GIF${frames}f`）。
     - 在 `runEngagePlanner` 内：
       1. 按优先级收集未命中有效 `imageDigestOf` 且通过 `isInboundImageRef` 的 `inbound/*` refs：`items` 正文 → `items` `quoted` → `recentPeers`（由新到旧）；
       2. 仅当 `options.mediaRoot && uncachedRefs.length > 0 && modelChain` 存在 `activeModelSupportsImage` 候选时，在 `try/catch` + 独立准备超时（如 `Math.min(5_000, timeoutMs / 2)` 合并 `options.signal`）内调用 `planInlineImages`（`limits: { maxImages: 3, maxGifFrames: 2 }`），任何异常/超时安全回退为空附图；
       3. 若 `plan.blocks.length > 0`，渲染带 `imageNumbers` / `gifFrames` / `imageTags`（尾部 `[本拍附图]`）的 `taskText`，以多模态 `UserMessage` 交给 `runCleanSubagent`；否则以纯字符串 `task` 调用。
   - `src/engage-policy/index.ts` & `src/app/runtime.ts`：在 `EngagePolicyDeps` 增加可选 `mediaRoot?: string` 与 `imageDigestOf?: (ref: string) => string | undefined`，在 `runtime.ts` 接入 `state.config.mediaRoot` 与 `(ref) => state.imageDigestCache.get(ref)`。
4. **Verify Green & Commit**：
   ```bash
   node --test test/engage-policy.test.ts
   ```
   Commit：`feat(engage-policy): 为群聊裁判接入多模态看图、摘要展开与引用上下文`

---

## Task 3: 彻底退役 `angle` + `group.md` / `agents/engage-planner/*` / 审计与回放对齐

**Files:**
- Modify: `agents/engage-planner/tool.json`
- Modify: `agents/engage-planner/system.md`
- Modify: `src/engage-policy/planner-agent.ts`
- Modify: `src/engage-policy/types.ts`
- Modify: `src/engage-policy/guidance.ts`
- Modify: `src/engage-policy/index.ts`
- Modify: `src/engage-policy/audit-report.ts`（保留历史 `angle` 只读展示，补充 `move` 展示）
- Modify: `prompt/messages.md`（删除第 50 行 `engage_policy_planner_line:`，严守 `drift_*` 紧跟 `move_answer` 顺序）
- Modify: `prompt/scenes/group.md`（更新第 17 行）
- Modify: `scripts/style-replay.ts`
- Modify: `test/engage-policy.test.ts`, `test/engage-profile.test.ts`, `test/planner-audit.test.ts`, `test/prompts.test.ts`

### Steps (TDD)
1. **Red — 更新并补充测试断言**：
   - `test/engage-policy.test.ts`：
     - `loadEngagePlannerBundle` 断言 `tool.json` 参数键严格为 `["action", "move", "reason", "targetMsgId"]`（不含 `angle`）；
     - `validateEngageDecision` 传入 `{ action: "reply", reason: "r", angle: "旧字段" }` 返回 `{ ok: false, reason: "未知字段 angle" }`；
     - `renderPlannerGuidance` 移除 `angle` 入参，验证 `move` + `targetMsgId` + `extraLines` + `dense`/`solo` 正常渲染，不再输出 `建议切入：`；
     - 更新 `agents/engage-planner/system.md` 守卫测试：校验提交规则为 `参数只有 \`action\`、\`reason\`、\`move\`、\`targetMsgId\``，校验新的媒体可见边界（可见 `[图片#N …]` 缩略图与 `[图片 inbound/…：…]` 摘要，不可见裸占位符/视频/合集/外链正文，禁止脑补，区分有信息量截图与纯无字表情包刷屏）。
   - `test/engage-profile.test.ts`（第 714、716、727、892 行）：移除 `renderPlannerGuidance` 调用中的旧 `angle` 入参，更新对应行号/断言描述。
   - `test/planner-audit.test.ts`：保留一条历史 JSONL 含 `angle` 字段的只读兼容用例，确认 `formatPlannerCases` 仍能解析旧记录，且新决策记录不含 `angle`。
   - `test/prompts.test.ts`：确认 `prompt/scenes/group.md:17` 不再包含 `顺着其中的切入提示自然回应`，且全部 10 条正则守卫与死文案守卫通过。
2. **Green — 实施退役修改**：
   - `agents/engage-planner/tool.json`：删除 `angle` 属性，更新 `description`。
   - `agents/engage-planner/system.md`：更新 `## 你会看到什么`、`## 判断原则` 媒体可见边界条目、`## 提交规则`（彻底移除 `angle`）。
   - `src/engage-policy/planner-agent.ts`、`types.ts`、`guidance.ts`、`index.ts`：移除 `angle` 与 `PLANNER_ANGLE_MAX`（保留 `cleanPlannerLine`）。
   - `prompt/messages.md`：删除 `engage_policy_planner_line:` 行，更新对应注释。
   - `prompt/scenes/group.md:17`：改为：
     `自由活动群：这一批里若没有 @ 或直接回复你的消息，分清话题后只挑最值得接的 1–2 个自然回应；若尾部附有 \`[群聊旁听状态]\`，可参考其中的说话方式倾向与重点消息，具体回应什么以你看到的聊天上下文和媒体内容为准；出现 \`[主动交流机会]\` 时可按兴致自然开启或延续话题。`
   - `scripts/style-replay.ts`：将第 473 行与第 659 行的 `angle=...` 改为 `target=${d.targetMsgId ? `[m:${d.targetMsgId}]` : "—"}`。
3. **Verify Green & Commit**：
   ```bash
   node --test test/engage-policy.test.ts test/planner-audit.test.ts test/engage-profile.test.ts test/prompts.test.ts
   npm run prompts
   ```
   Commit：`refactor(engage-policy): 彻底退役裁判 angle 微操并校准群聊旁听引导`

---

## Task 4: 同步更新人格调优 / 裁判评测 Skill 与全部 9 份 `prompt/personas/*/engage.md`

**Files:**
- Modify: `.agents/skills/persona-crafting/SKILL.md`
- Modify: `.agents/skills/persona-crafting/references/quant-spec-and-replay.md`
- Modify: `.agents/skills/persona-crafting/references/yugang-runtime.md`
- Modify: `.agents/skills/planner-eval/SKILL.md`
- Modify: `prompt/personas/默认/engage.md`
- Modify: `prompt/personas/gemini/engage.md`
- Modify: `prompt/personas/claude/engage.md`
- Modify: `prompt/personas/grok/engage.md`
- Modify: `prompt/personas/qwen/engage.md`
- Modify: `prompt/personas/鲸鱼娘/engage.md`
- Modify: `prompt/personas/爱莉希雅/engage.md`
- Modify: `prompt/personas/凯尔希/engage.md`
- Modify: `prompt/personas/长征机/engage.md`

### Steps
1. **更新 `.agents/skills/persona-crafting/` 与 `.agents/skills/planner-eval/`**：
   - `persona-crafting/SKILL.md`：更新文件职责表与 Step 3 `编写 engage.md` 指南——明确 `engage.md` 只写开口门槛、沉默偏好、熟领域加分项、`move` 动作选型倾向与软退场偏好；**严禁在 `engage.md` 里写具体回复台词、切入提纲或已退役的 `angle`**；明确区分"纯无字表情包/贴图刷屏（跳过）"与"无配文但有实质信息量的截图如报错、面板、聊天记录（正常接茬）"。
   - `persona-crafting/references/quant-spec-and-replay.md`：更新架构流转与字段说明（裁判输出 `action / reason / move / targetMsgId`，无 `angle`）。
   - `persona-crafting/references/yugang-runtime.md`：更新文件表并新增 **Pitfall #7**（禁止在 `engage.md` 中重新引入 `angle` 内容微操，禁止把无配文截图与纯无字表情包刷屏一刀切）。
   - `planner-eval/SKILL.md`：更新裁判输入可见面（支持压缩缩略图、`look` 摘要展开、引用上下文）与输出字段（`action / reason / move / targetMsgId`，兼容历史日志旧 `angle`）。
2. **逐一更新全部 9 份 `prompt/personas/*/engage.md`**：
   - **YAML frontmatter 一字不动**；
   - 删除所有 `切入角度` / `切入只点极短落脚点` / `angle` 指导语句，聚焦于 `reply`/`no_reply` 门槛、`move` 五选一倾向与软退场节奏；
   - 修正 `纯无字刷图` / `无配文表情包` 措辞，豁免有实质信息量的截图（报错面板、用量统计、聊天记录等）；
   - 确保 `prompt/personas/grok/engage.md` 保留 `无字` 子串（如 `纯无字表情包或无信息量贴图刷屏`），`prompt/personas/凯尔希/engage.md` 保留 `沉默是默认`；
   - 确保 9 份 `engage.md` 均不含 `{{`、不含越层引用、且任意长度 ≥ 4 的行不与主鱼 system prompt 重合。
3. **Verify Green & Commit**：
   ```bash
   npm run prompts
   npm run prompt:inspect -- --matrix --all-personas
   npm run typecheck
   npm test
   ```
   Commit：`docs(persona): 同步更新人格调优指南与九份开口策略以移除切入微操`

---

## Final Verification Gate (Before Stage ③ Code Review)

```bash
node --test test/subagent-runner.test.ts test/image-digest-cache.test.ts test/look-metadata.test.ts
node --test test/engage-policy.test.ts test/planner-audit.test.ts test/engage-profile.test.ts test/prompts.test.ts
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
npm test
```
全部通过后，按 `<user_rules>` §3 显式调用 `ask_question` 请用户选择 **阶段③验收 Reviewer**（`pi-worker heavy` / `swarm carbon` / `swarm claude opus 5.5`），并经 `code-review` 插件建账切片完成独立代码审查。

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, taskId `9ee1afd1-ae41-4bd0-8401-e615458145b6`, model `qoder-org-pool/Kimi-K3.1-Pro`)
- **Verified Findings Folded Into Plan:**
  1. **[Critical] 缓存摘要命中绕过 realpath 围栏**：在 `mediaRoot` 存在时，缓存摘要展开前同步校验 `resolveInlineImageRef` realpath 围栏与普通文件约束，防止文件被删除或替换为符号链接后仍展开旧摘要。
  2. **[Critical] 引用上下文防伪边界**：行尾引用改用 `[引用原文 <作者>：「<内容>」]`（直接复用 `src/channel/prompt-guard.ts:8` 既有的 `引用原文[^\]\r\n]*` 防伪中和规则），且 `m.text` 与 `m.quoted.text` 统一走 `cleanPlannerPeerBody`。
  3. **[Important] `runCleanSubagent` 初始 `UserMessage` 归一化与多步自纠降级测试**：显式写明 `task: string | UserMessage` 归一化并在 `test/subagent-runner.test.ts` 补齐两步自纠切纯文本兜底的剥图回归用例。
  4. **[Important] 图片准备与 `imageDigestOf` 异常/超时隔离**：`imageDigestOf` 包裹 `try/catch`，`planInlineImages` 包裹 `try/catch` + 独立准备超时护栏，失败优雅降级为纯文本任务。
  5. **[Important] 遗漏测试文件清单修正**：将 `test/engage-profile.test.ts`（第 714、716、727、892 行含旧 `angle` 断言）补入 Group A 与 Task 3 修改清单，移除不存在的 `test/style-replay.test.ts`。
  6. **[Confirmed Clean]** Group A / Group B 文件清单零重叠、外部摘要不进 `systemPrompt`、历史 `angle` 审计只读兼容设计均核验通过。
