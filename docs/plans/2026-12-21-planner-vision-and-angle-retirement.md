# 群聊旁听裁判视觉直读、`look` 摘要回写、拍末防硬切与切入护栏实施计划（修订版）

> **For agentic workers:** Follow `writing-plans` inside isolated git worktree `/tmp/yugang-planner-vision` (branch `fix/planner-vision-and-angle-retirement`). Never mutate `/Users/leshi.zhy/yugang` `main` directly.

**Goal:** 在**保留 `angle` 极短选点锚**（保住飞行雪绒歌友会现有高灵气多人插话表现）且**不重叠主鱼入站消息**（保住 `seenSeq` 单调不重复与换页尾巴纯净）的前提下，通过三层协同改造彻底根治“裁判盲猜 + 跨拍失忆 + 拍边界硬切一图一字 + 主鱼盲从错误切入”：
1. **拍末尾静默防硬切（`engage-next.ts`）**：满 `freeSeconds`（60s）准备出拍时，若收集器内最近 8 秒刚收到消息，顺延等 8 秒静默再切拍（硬封顶最多顺延 20 秒防热聊饿死），把“先发图、几秒后补配文”或连发拆句直接留在同一拍内；
2. **Planner 重叠窗视觉记忆（Task 1 已提交 `e4d1496` + Task 2）**：`runCleanSubagent` 支持多模态输入与纯文本兜底自动剥图；主鱼 `look` 成功时把清洗后短摘要写回进程内有界 LRU `imageDigestCache`（仅 `inbound/*`，零 DB 写入）；Planner 展开 `[近期旁听]` / `[本拍新消息]` / `[引用原文]` 的已看图摘要，并对未缓存的 `inbound/*` 附图（预算 3 张 / GIF 2 帧，静态截图优先于 `[近期旁听]` 中的 `.gif` 表情包）原生直读压缩缩略图；
3. **主鱼实看事实纠偏权 + 技能与 9 份 `engage.md` 边界校准（Task 3 + Task 4）**：保留 `angle` 字段，在 `prompt/messages.md:50` 与 `prompt/scenes/group.md:17` 增加“若切入提示与实看到的图片、视频或上文对话事实不符，直接以真实内容为准”；校准 `agents/engage-planner/system.md`、`.agents/skills/persona-crafting/`、`.agents/skills/planner-eval/` 与全部 9 份 `prompt/personas/*/engage.md`（区分有信息量无配文截图与纯无字表情包刷屏）。

---

## Task 1（已完成，提交 `e4d1496`）

- 已完成并提交：`feat(subagent): 支持清洁子代理多模态输入与看图摘要内存缓存`
  - `src/subagents/runner.ts`（`CleanSubagentOptions.task: string | UserMessage` + 纯文本候选自动 `stripImagesFromMessages`）
  - `src/media/image-digest-cache.ts`（有界 500 条 / 120 字 LRU、`isInboundImageRef`、`sanitizeImageDigest` 全角括弧转义）
  - `src/tools/look/tool.ts`、`src/tools/types.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`、`src/app/state.ts`、`src/app/boot.ts`
  - 单测：`test/image-digest-cache.test.ts`、`test/subagent-runner.test.ts`、`test/look-metadata.test.ts`

---

## Task 2: 拍末尾静默防硬切 + Planner 多模态缩略图、摘要展开与 `[引用原文]`

**Files:**
- Modify: `src/channel/engage-next.ts`, `test/engage-free.test.ts`
- Modify: `src/qq/round-images.ts`（导出 `resolveInlineImageRef`）
- Modify: `src/engage-policy/planner-agent.ts`, `src/engage-policy/index.ts`, `src/app/runtime.ts`, `test/engage-policy.test.ts`

### Implementation & TDD Checklist
1. **`src/channel/engage-next.ts`**：
   - 导出 `FREE_BEAT_SETTLE_MS = 8_000`、`FREE_BEAT_MAX_SETTLE_DELAY_MS = 20_000`；`EngageNextDeps` 增加可选 `settleMs?: number`、`maxSettleDelayMs?: number`。
   - `GroupPhase` 记录 `lastCollectAt?: number`（在 `collectShard` 内用状态机 `now()` 写入，严禁读 `message.at`；在 `flushShard` 清空 `shard.messages` 与 `dropShard` 时清零）。
   - `tick()` 中当 `at - state.lastBeatAt >= baseFreeMs` 且 `(state.shard?.messages.length ?? 0) > 0` 且不忙/不让行/非宵禁：
     - `settleMs = deps.settleMs ?? Math.min(FREE_BEAT_SETTLE_MS, Math.floor(baseFreeMs / 3))`；
     - `maxDelayMs = deps.maxSettleDelayMs ?? Math.min(FREE_BEAT_MAX_SETTLE_DELAY_MS, baseFreeMs)`；
     - 若 `at - lastCollectAt < settleMs` 且 `at - (state.lastBeatAt + baseFreeMs) < maxDelayMs`，则本 tick 顺延不切拍（不推进 `state.lastBeatAt`），直到静默满 `settleMs` 或顺延触达 `maxDelayMs` 硬上限。
   - `test/engage-free.test.ts` 新增用例：拍边界前 2 秒发图 + 5 秒后补字合并进同一拍；持续每 3 秒发消息在 `60s + 20s` 硬上限准时出拍不饿死；既有全量用例零回归。
2. **Planner 视觉直读 + 摘要展开 + `[引用原文]`**：
   - `src/qq/round-images.ts` 导出 `resolveInlineImageRef`。
   - `src/engage-policy/planner-agent.ts`：
     - `peerLine` 内 `m.text` 与 `m.quoted.text` 统一走 `cleanPlannerPeerBody`（`cleanPeerText` + 中和群友手打 `[图片#` → `［图片#` 与带 `:`/`：` 的 `[图片 ...]` → `［图片 ...］`）；
     - 行尾追加闭合标签 `[引用原文] ${who}：「${quotedBody}」`（对齐 `prompt/messages.md:30`，无嵌套方括号，内部 `「`/`」` 转 `『`/`』` 并折叠换行，自动补齐 `m.quoted.images` 中的 `inbound/*` ref；保留 `[m:10] 小明(A): [回复了你] 真的吗` 正则兼容）；
     - 展开 `[图片 ${ref}]` 缓存摘要前校验 `isInboundImageRef(ref)`（若传 `mediaRoot` 同步校验 `resolveInlineImageRef(ref, mediaRoot) !== null`），`imageDigestOf?.(ref)` 包裹 `try/catch`；
     - 未缓存 `inbound/*` 附图按优先级收集：`items` 正文 → `items` `quoted` → `recentPeers`（由新到旧，且静态图 `.png/.jpg/.jpeg/.webp` 优先于 `.gif` 表情包），严禁放 `meme-inbox/*` 进 `planInlineImages`；
     - 仅当 `options.mediaRoot && uncachedRefs.length > 0 && modelChain` 存在 `activeModelSupportsImage` 候选时，在 `try/catch` + 独立准备超时（`Math.min(5_000, Math.max(500, Math.floor(timeoutMs / 2)))` 合并 `options.signal`）内调 `planInlineImages`（`limits: { maxImages: 3, maxGifFrames: 2 }`），失败安全降级为纯文本任务。
   - `src/engage-policy/index.ts` & `src/app/runtime.ts`：透传 `mediaRoot: state.config.mediaRoot` 与 `imageDigestOf: (ref) => state.imageDigestCache.get(ref)`。
   - Commit：`feat(engage): 支持裁判看图摘要回写、引用展开与拍末尾静默防硬切`

---

## Task 3: 保留 `angle` + 主鱼实看事实纠偏护栏 + 裁判媒体可见规则校准

**Files:**
- Modify: `prompt/messages.md`（仅更新第 50 行 `engage_policy_planner_line:`，保持 `drift_*` 紧跟 `move_answer` 顺序）
- Modify: `prompt/scenes/group.md`（更新第 17 行，严守 `test/prompts.test.ts` 全部 10 条正则红线）
- Modify: `agents/engage-planner/system.md`
- Modify: `test/engage-policy.test.ts`, `test/prompts.test.ts`

### Implementation Checklist
- **保留 `angle`**：`agents/engage-planner/tool.json`、`planner-agent.ts`、`types.ts`、`guidance.ts`、`index.ts`、`audit-log.ts`、`audit-report.ts`、`scripts/style-replay.ts` 均保留 `angle`！
- `prompt/messages.md:50`：
  `engage_policy_planner_line: 建议切入：{{angle}}（可参考结合眼前群聊自然接话，不须强行逐条回；若与你实看到的图片、视频或上文对话事实不符，直接以真实内容为准）`
- `prompt/scenes/group.md:17`：
  `自由活动群：这一批里若没有 @ 或直接回复你的消息，分清话题后只挑最值得接的 1–2 个自然回应；若尾部附有 \`[群聊旁听状态]\` 或出现 \`[主动交流机会]\`，可顺着其中的切入提示自然回应，但若切入提示与你实看到的图片、视频或上文脉络不符，直接以真实内容为准。`
- `agents/engage-planner/system.md`：
  - `## 你会看到什么` 说明 `[引用原文]`、`[图片#N inbound/…]` + `[本拍附图]` 缩略图与 `[图片 inbound/…：…]` 已看图摘要；
  - `## 判断原则` 媒体规则明确区分“可见的 `[图片#N …]` 缩略图与 `[图片 inbound/…：…]` 摘要（报错、用量面板、聊天记录等有信息量无配文截图可正常判 `reply`；纯无字表情包/贴图刷屏保持 `no_reply`）”与“不可见的未附图裸 `[图片 …]`、`[视频 …]`、转发合集与外部链接正文（严禁替内容脑补，视频/链接 + 评论时 `angle` 只写开放切入）”。
- Commit：`fix(prompt): 校准裁判媒体可见规则并赋予主鱼实看事实纠偏权`

---

## Task 4: 校准人格调优 / 裁判评测 Skill 与全部 9 份 `prompt/personas/*/engage.md`

**Files:**
- Modify: `.agents/skills/persona-crafting/SKILL.md`, `.agents/skills/persona-crafting/references/quant-spec-and-replay.md`, `.agents/skills/persona-crafting/references/yugang-runtime.md`, `.agents/skills/planner-eval/SKILL.md`
- Modify: `prompt/personas/{默认,gemini,claude,grok,qwen,鲸鱼娘,爱莉希雅,凯尔希,长征机}/engage.md`

### Implementation Checklist
- `persona-crafting` skill（含 `yugang-runtime.md` 新增 **Pitfall #7**）：明确 `angle` 是 4–15 字极短选点锚（绝不替主鱼写台词，绝不对未看清的视频/外链/未附图编造事实）；严禁把“纯无字刷图跳过”写成一刀切跳过一切无配文截图，必须豁免报错/面板/聊天记录等有实质信息量的截图。
- `planner-eval/SKILL.md`：更新裁判可见面（缩略图 + `look` 摘要 + `[引用原文]`）与 `engage-next` 8s/20s 尾静默防硬切机制。
- 9 份 `prompt/personas/*/engage.md`：YAML frontmatter 一字不动；保留各人格短切入锚点风格，同步校准“纯无字表情包/无信息量贴图刷屏（有实质信息量的截图除外）”与“未见实内容的视频/外链只给开放切入”；确保 `grok/engage.md` 保留 `无字`、`凯尔希/engage.md` 保留 `沉默是默认`。
- Commit：`docs(persona): 校准人格调优指南与九份开口策略的看图及切入边界`

---

## Final Verification Gate

```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
npm test
```
完成后按 `<user_rules>` §3 显式调用 `ask_question` 请用户选择 **阶段③代码验收 Reviewer**（`pi-worker heavy` / `swarm carbon` / `swarm claude opus 5.5`）。
