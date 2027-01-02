# 表情包前置预判候选注入、语用卡片打标与同图识别 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为主鱼建立「前置单跳快模型预判 + `< 2ms` 本地候选召回 + 语用卡片入站注入 + `say_meme` 编号直发」的表情包主动召回闭环，升级入库打标为「画面+配字｜发图语用」卡片，并在入站图片标签上通过「SHA-256 + `sharp` 64-bit dHash」双层指纹精准识别群友复读鱼刚发出的同图。

**Architecture:**
1. **前置预判与候选注入（`src/media/meme-suggest.ts` + `RuntimeModule.enrichRound`）**：扩展 `RuntimeModule.enrichRound` 支持 `conversationId` 与并发执行；新增 `meme-suggest` 运行时模块（群聊 `burst` / `shard` 轮生效），在 `say_meme` 冷却期外与记忆召回并行运行：将入站消息清洗脱敏后用关思考的快模型（`worker` 候选链，外层 `1000ms` 总预算 + 自定义 `classifyError` 不污染共享熔断器，fail-open）翻译为最多 3 个反应检索词，再用纯内存词面打分（不调远端 embedding）捞出最多 3 张去重候选图整桶写入按群 LRU 候选缓存，以「短编号 + 完整 `caption`」（单换行无空行）注入入站尾段，并登记进换页剥离与防伪标签表；`say_meme` 优先支持按候选编号（如 `m1` / `[m1]`）零盲抽直发，未命中编号则无缝回退原关键词检索。
2. **语用卡片打标规范（`src/media/meme-store.ts` + `agents/meme-ingest/` + `src/tools/meme_add/` + `scripts/memes.ts`）**：将 `MEME_CAPTION_MAX` 放宽至 80 码点，同步更新 `meme_add` / `agents/meme-ingest/system.md` / `agents/meme-ingest/tools.json` / `src/tools/dispatch_meme_ingest/messages.json` 要求 `caption` 写明「画面与图上原字｜发图语用」，并在 `scripts/memes.ts` 提供 `audit` / `--audit` 子命令盘点老图描述质量。
3. **同图识别（`src/media/image-fingerprint.ts` + `src/egress/ledger.ts` + `src/qq/round-images.ts` + `src/channel/model-input.ts`）**：新增双层图像指纹模块（SHA-256 精确匹配 + `sharp` 经 `rotate().flatten(白底).removeAlpha().grayscale().resize(9,8)` 的 64-bit dHash 汉明距离 ≤ 5，纯色首帧跳过 dHash，`sharp.cache(false)`）；`ledger.ts` 统一 `String(conversationId)` 维护最近 20 张 / 60 分钟内的出站图指纹（`say_meme` 与 `say_media` 发出成功后就地 `await` 记录，`say_media` 取 `target.real`）；入站侧直接在 `src/qq/round-images.ts` 对已通过围栏校验的本轮图片真实路径算指纹（带短 TTL 路径缓存）并比对 `matchRecentSentImage`，产出 `sameSentByRef` 统一喂给内联与非内联（纯文本 / `/关看图`）、引用与合集渲染入口（QQ 与微信全平台通用），`caption` 中 `[` / `]` 全角化防标签闭合逃逸。

**Tech Stack:** TypeScript (ESM, Node >= 22.13), `node:test`, `node:crypto`, `sharp` (`^0.35.5`), `@earendil-works/pi-ai` (`streamSimple`), `runWithModelFallback`。

**Spec:** 本对话确认的设计共识（2026-12-24）：方案 3（前置单跳快模型预判 + 本地检索 + 语用卡片入站注入 + ID 直发）+ 语用卡片打标规范升级 + 双层指纹同图识别。

## Global Constraints

- **Git**：优先使用 `git1`，不可用时回退 `git`；提交信息遵守 `type(scope): 中文祈使句`（≤ 50 字、无结尾句号、无 AI 署名）。
- **验证红线**：改代码必跑 `npm test` 与 `npm run typecheck`；改 prompt / `TOOL.md` / `prompt/messages.md` 必跑 `npm run prompts`。
- **模型可见文案零内嵌与死文案扫描**：前置预判提示词放 `prompt/meme-suggest.md`（并加入 `src/prompt/index.ts` `auditPrompts` 白名单），注入模板与入站同图注记放 `prompt/messages.md`，源码中一律用字面量 `messages["key"]` 读取（满足 `test/prompts.test.ts` 死文案静态扫描），严禁在 `src/` 硬编码提示词或模板文案。
- **不可信输入隔离与防伪**：群消息进入预判器前必须剥离 `[图片 …]`/`[视频 …]` 机械占位并经 `sanitizeExternalText` 清洗截断，且仅放 `user` message 绝不拼进 `systemPrompt`；`[手头备选表情包` 必须加入 `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 与 `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE`。
- **共享熔断器保护与分群隔离**：预判器 `1000ms` 超时信号建在 `runWithModelFallback` 外层并通过自定义 `classifyError` 将本地预算超时判为 `{ failover: false, tripWeight: "none", kind: "aborted" }`，绝不污染进程级 `modelCircuit`；`conversationId` 缺失时 fail-closed 返回 `undefined`；`ledger.ts` 与 `MemeSuggestCache` 统一 `String(conversationId)` 严格分群隔离；`say_meme` 冷却期内零 LLM 调用。
- **装配边界与安全红线**：**禁止修改 `src/harness.ts`**（受 `test/harness-assembly.test.ts` 守卫），`resolveSuggestedMeme` 经 `src/fish/types.ts` → `src/fish/tool-surface.ts` → `src/tools/types.ts` 透传；`say_meme` 编号直发仍须完整经过 `inMemeInbox`、`validateOutbound`、`chargeSayRound` 与冷却复核；零新 npm 依赖。

## Review Focus

1. **冷却期、熔断隔离与跨群隔离**：处于 `say_meme` 冷却期时预判器绝不发起 LLM 请求；1000ms 预算超时绝不调用 `circuit.recordFailure`；群 A 的 `[m1]` 绝不能在群 B 被命中；`conversationId` 缺失时返回 `undefined`。
2. **前置预判脏输出、空文本与防伪剥离**：清洗后无有效文字（纯发图轮）零 LLM 调用；快模型返回 `NONE`/乱码/围栏安全降级；`[手头备选表情包` 在 `compact.ts` 换页时被完整剥离且群友手打同名标签被 `prompt-guard.ts` 中和。
3. **透明底 RGBA 图、纯色首帧 GIF 与标签方括号逃逸**：RGBA 透明 PNG/WebP 转 JPEG 后 dHash 汉明距离 ≤ 5 仍判同图；纯黑/纯白图跳过 dHash 仅走 SHA-256；损坏图 fail-open；同图 `caption` 含 `[无语]` 时转为全角 `［无语］` 不提前闭合 `[图片#N ...]`；`inline === false` 纯文本模式也能看到同图注记。
4. **`say_meme` 编号解析与关键词兼容**：传 `m1` / `[m1]` / `M1` 命中本群缓存直发；传过期/不存在的 `m9` 或关键词平滑回退 `pickMemeMatch`；缓存条目文件逃逸或缺失仍被出口校验拒绝；`say_media` 经 `target.real` 正确记录沙盒出图指纹。
5. **提示词、子代理 Schema 与静态检查一致性**：`MEME_CAPTION_MAX = 80` 在 `meme-store.ts`、`meme_add/tool.ts`、`agents/meme-ingest/tools.json`、`dispatch_meme_ingest/messages.json`、`test/subagent-meme-ingest.test.ts` 全部同步；`npm run prompts`、`test/prompts.test.ts`、`test/tools.test.ts`、`test/harness-assembly.test.ts` 全绿。

---

## File Structure

| 文件 | 变更 | 职责 |
| --- | --- | --- |
| `src/media/image-fingerprint.ts` | Create | 双层图像指纹计算（`sha256` + `sharp` 白底去 Alpha 64-bit `dhash`、纯色帧保护、`sharp.cache(false)`、带 mtime/size 校验的文件路径缓存）、`hammingDistance64`、`isSameImage` |
| `src/egress/ledger.ts` | Modify | 统一 `String(conversationId)` 键值；扩展按群 `recentSentImages`（上限 20 条、窗口 60 分钟）与 `recordSentImage` / `matchRecentSentImage` |
| `prompt/messages.md` | Modify | 新增 `meme_suggest_header`、`meme_suggest_item`、`image_same_as_sent_tag`、`image_same_as_sent_tag_plain`、`image_gif_same_as_sent_tag`、`image_gif_same_as_sent_tag_plain`、`image_plain_same_as_sent_tag`、`image_plain_same_as_sent_tag_plain` |
| `src/channel/model-input.ts` | Modify | `imageTagOf` / `gifTagOf` / 新增 `plainImageTagOf` 支持附加 `sameAsSent` 注记（`caption` 净化并全角化 `[` / `]`），全部使用字面量 `messages["key"]` |
| `src/qq/round-images.ts` | Modify | 对围栏放行的本轮图片路径批量算指纹并比对 `matchRecentSentImage` 产出 `sameSentByRef`，统一应用于内联、非内联（纯文本 `/关看图`）与合集图标签渲染 |
| `src/channel/debounce.ts` | Modify | `withContext` / `rewriteInlineImageTags` 透传可选 `sameSentByRef` |
| `src/qq/round-input.ts` | Modify | `renderOpenQuotedText` 支持可选 `sameSentByRef` 注记 |
| `src/tools/say_meme/tool.ts` | Modify | 优先解析候选编号直发（仍走全部安全/冷却/出口闸）；发出成功后就地 `await` 记录出站图指纹 |
| `src/tools/say_media/tool.ts` | Modify | 发出图片成功后就地 `await` 对 `target.real` 计算并记录出站图指纹（`memes/*` 顺带填 `caption`） |
| `src/app/rounds.ts` | Modify | 传入 `conversationId` 给图片规划（同图比对）与 `enrichRound`（burst 与 shard 轮） |
| `src/inbound/pipeline.ts` | Modify | 私聊路径传入 `conversationId` 给图片规划以启用同图识别 |
| `src/media/meme-store.ts` | Modify | `MEME_CAPTION_MAX` 60 → 80 |
| `src/tools/meme_add/tool.ts` | Modify | 改用 `MEME_CAPTION_MAX` 替换硬编码 60 |
| `src/tools/meme_add/TOOL.md` & `schema.json` | Modify | 更新打标规范：要求 `caption` 含「画面与图上原字｜发图语用」（1–80 字） |
| `agents/meme-ingest/system.md` & `tools.json` | Modify | 同步更新 `meme_add` / `meme_update` 的 `caption` 1–80 字与语用卡片规范 |
| `src/tools/dispatch_meme_ingest/messages.json` | Modify | `dispatch_meme_ingest_add_caption` 报错文案同步改为 1–80 字 |
| `scripts/memes.ts` | Modify | 新增 `audit` / `--audit [--limit N] [--json]` 只读巡检子命令 |
| `prompt/meme-suggest.md` | Create | 前置单跳表情包反应预判器用户消息模板（`{{moods}}` / `{{messages}}`） |
| `src/prompt/index.ts` | Modify | 加载 `meme-suggest.md` 并加入 `auditPrompts` 白名单 |
| `src/compact.ts` | Modify | `HOST_TAIL_STRIP_PREFIXES` 加入 `"[手头备选表情包"` |
| `src/channel/prompt-guard.ts` | Modify | `SPOOFED_BRACKET_TAG_RE` 与 `spoofed_control_frame` 拦截 `手头备选表情包[^\]\r\n]*` |
| `src/media/meme-suggest.ts` | Create | `MemeSuggestCache`（LRU 200 桶、整桶覆盖）、`parseSuggestQueries`、纯内存 `< 2ms` `selectMemeCandidates`、`createMemeSuggestEnricher` |
| `src/app/module.ts` | Modify | `RoundEnrichInput` 新增可选 `conversationId?: string`；`runEnrichRound` 改为 `Promise.all` 并发执行并保持注册顺序 |
| `src/fish/types.ts`、`src/fish/tool-surface.ts`、`src/tools/types.ts` | Modify | 透传可选 `resolveSuggestedMeme?: (convId: string, token: string) => MemeEntry \| undefined`（不动 `src/harness.ts`） |
| `src/tools/say_meme/TOOL.md` & `schema.json` | Modify | 说明 `meme` 参数同时支持备选编号（如 `m1`）或关键词 |
| `src/app/runtime.ts` | Modify | 注册 `meme-suggest` `RuntimeModule`（用 `subagentRefsOfChain(resolveSubagentModelChain(state.modelsForChat(chatKey), "worker"))` 与热读 `memeCooldownMs` 函数） |
| `test/image-fingerprint.test.ts` | Create | 指纹计算（含 RGBA 透明图转 JPEG、纯色帧、损坏字节）、`ledger` 同图匹配与过期、标签渲染（含方括号全角化、非内联模式）单测 |
| `test/meme-suggest.test.ts` | Create | 冷却短路、1000ms 超时不熔断、空文本短路、跨群隔离、换页剥离与防伪、本地召回、`runEnrichRound` 并发与 `say_meme` 编号直发单测 |
| `test/subagent-meme-ingest.test.ts` | Modify | 同步更新 L471 caption 长度上限断言（81 字被拒、75/80 字通过） |

---

### Task 1: 双层图像指纹与按群出站指纹台账（`image-fingerprint` + `ledger`）

**Depends on:** `none` *(与 Task 3、Task 4 无文件冲突，可并行)*

**Files:**
- Create: `src/media/image-fingerprint.ts`
- Modify: `src/egress/ledger.ts:1-82`
- Test: `test/image-fingerprint.test.ts`

**Interfaces:**
- Consumes: `sharp` (`^0.35.5`), `node:crypto`, `node:fs/promises`
- Produces:
  - `src/media/image-fingerprint.ts`:
    - `export interface ImageFingerprint { sha256: string; dhash?: string }`
    - `export async function computeImageFingerprint(input: Buffer | string): Promise<ImageFingerprint | undefined>`
    - `export async function computeImageFingerprintCached(filePath: string): Promise<ImageFingerprint | undefined>`（按 `filePath + mtimeMs + size` 键入短 TTL / 有界内存缓存，上限 256 条）
    - `export function hammingDistance64(aHex: string, bHex: string): number`（入口校验 `/^[0-9a-f]{16}$/i`，非法返回 `64`）
    - `export function isSameImage(a: ImageFingerprint | undefined, b: ImageFingerprint | undefined, maxHamming?: number): boolean`（默认 `maxHamming = 5`）
  - `src/egress/ledger.ts`:
    - `ledgerOf` 内部统一 `const key = String(conversationId)`
    - `export interface SentImageRecord { file: string; caption?: string; fingerprint: ImageFingerprint; at: number; source: "meme" | "media" }`
    - `export function recordSentImage(conversationId: string | number, record: SentImageRecord, keep?: number): void`（默认 `keep = 20`）
    - `export function matchRecentSentImage(conversationId: string | number, fp: ImageFingerprint | undefined, now?: number, windowMs?: number): SentImageRecord | undefined`（默认 `windowMs = 60 * 60_000`）

- [ ] **Step 1: Write the failing test**

创建 `test/image-fingerprint.test.ts`，覆盖：
1. 同一张 PNG Buffer 算出的 `sha256` 相同，`isSameImage` 返回 `true`；
2. 用 `sharp` 生成一张带图案的 **4 通道 RGBA 透明底 PNG**，再将其转成无透明通道的有损 JPEG（quality 60）并缩放 80%：`sha256` 不同但 `dhash` 汉明距离 ≤ 5，`isSameImage` 返回 `true`；
3. 两张明显不同的图案，`isSameImage` 返回 `false`；
4. 纯黑 / 纯白图片（灰度方差 `< 16`）：`computeImageFingerprint` 返回有效 `sha256` 但 `dhash` 为 `undefined`，两张不同纯色图不误判为同图；
5. 非法/损坏字节：`computeImageFingerprint` 返回 `undefined` 不抛错；`hammingDistance64("", "0000000000000000")` 不抛 `SyntaxError` 返回 `64`；
6. `recordSentImage` 与 `matchRecentSentImage`：数字与字符串 `conversationId` 归一命中、不跨群命中、超 60 分钟窗口失效、超 20 条淘汰最旧项。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/image-fingerprint.test.ts`
Expected: FAIL（`src/media/image-fingerprint.ts` 尚不存在）。

- [ ] **Step 3: Implement `src/media/image-fingerprint.ts` and extend `src/egress/ledger.ts`**

1. 在 `src/media/image-fingerprint.ts` 顶层调用 `sharp.cache(false)`；dHash 管线为：
   `sharp(buf, { pages: 1, limitInputPixels: 25_000_000 }).rotate().flatten({ background: { r: 255, g: 255, b: 255 } }).removeAlpha().grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer()`，校验 `raw.length === 72`，计算 72 像素方差（`< 16` 跳过 `dhash`），64-bit `BigInt` 经 `.toString(16).padStart(16, "0")` 转定长 hex；`sharp` 异常时静默保留 `sha256`；实现 `computeImageFingerprintCached`（`stat` 取 `mtimeMs` 与 `size`，上限 256 项）。
2. 在 `src/egress/ledger.ts` 统一 `ledgerOf` 键值为 `String(conversationId)`，新增 `recentSentImages?: SentImageRecord[]` 及 `recordSentImage` / `matchRecentSentImage`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/image-fingerprint.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/media/image-fingerprint.ts src/egress/ledger.ts test/image-fingerprint.test.ts
git1 commit -m "feat(media): 增加双层图像指纹与按群出站指纹台账"
```

---

### Task 2: 同图识别端到端接线（出站就地记指纹 + `round-images` 统一比对与标签注记）

**Depends on:** `Task 1`

**Files:**
- Modify: `prompt/messages.md`
- Modify: `src/channel/model-input.ts`
- Modify: `src/qq/round-images.ts`
- Modify: `src/channel/debounce.ts`
- Modify: `src/qq/round-input.ts`
- Modify: `src/tools/say_meme/tool.ts`
- Modify: `src/tools/say_media/tool.ts`
- Modify: `src/app/rounds.ts`
- Modify: `src/inbound/pipeline.ts`
- Test: `test/image-fingerprint.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `computeImageFingerprint`、`computeImageFingerprintCached`、`recordSentImage`、`matchRecentSentImage`
- Produces:
  - `prompt/messages.md` 新增 6 个模板键（与 `messages.md:195` 的 `·动图{{frames}}帧` 口径一致）：
    - `image_same_as_sent_tag: [图片#{{n}} {{ref}} ·与你刚才发的同图：「{{caption}}」]`
    - `image_same_as_sent_tag_plain: [图片#{{n}} {{ref}} ·与你刚才发的同图]`
    - `image_gif_same_as_sent_tag: [图片#{{n}} {{ref}} ·动图{{frames}}帧 ·与你刚才发的同图：「{{caption}}」]`
    - `image_gif_same_as_sent_tag_plain: [图片#{{n}} {{ref}} ·动图{{frames}}帧 ·与你刚才发的同图]`
    - `image_plain_same_as_sent_tag: [图片 {{ref}} ·与你刚才发的同图：「{{caption}}」]`
    - `image_plain_same_as_sent_tag_plain: [图片 {{ref}} ·与你刚才发的同图]`
  - `src/channel/model-input.ts`：
    - `export interface SameAsSentMeta { caption?: string }`
    - `imageTagOf(n, ref, messages, sameAsSent?)`、`gifTagOf(n, ref, frames, messages, sameAsSent?)`、`plainImageTagOf(ref, messages, sameAsSent?)`（全部字面量读取 `messages["..."]`，渲染 `caption` 前净化并将 `[` / `]` 转为全角 `［` / `］`）
  - `src/qq/round-images.ts`：`planRoundImages` / `planPrivateRoundImages`（及内部 `rewriteRoundForwardImages`）接受可选 `matchSameSent?: (realPath: string) => Promise<SameAsSentMeta | undefined>`，对本轮围栏放行的全部图片路径（无论 `inline` 为 `true` 或 `false`）统一产出 `sameSentByRef: ReadonlyMap<string, SameAsSentMeta>` 并注入所有标签替换点。

- [ ] **Step 1: Write the failing test**

在 `test/image-fingerprint.test.ts` 追加测试：
1. `imageTagOf` / `gifTagOf` / `plainImageTagOf` 未传 `sameAsSent` 保持原输出；传 `{ caption: "熊猫头[无语]捂脸" }` 时渲染为带全角 `［无语］` 的同图标签，不被 `hasCommentaryText` 的 `/\[图片[^\]]*\]/g` 误留尾巴；传 `{}` 渲染无冒号版；
2. 调用 `planRoundImages`（分别测 `inline: true` 多模态与 `inline: false` 纯文本模式）：预先对测试图片写入 `recordSentImage`，验证渲染出的本轮文本包含 `·与你刚才发的同图`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/image-fingerprint.test.ts`
Expected: FAIL（`plainImageTagOf` 不存在或 `messages.md` 缺键）。

- [ ] **Step 3: Wire outbound recording and unified `round-images` matching**

1. 在 `prompt/messages.md` 紧邻 `image_tag` / `image_gif_tag` 处添加上述 6 个模板键。
2. 在 `src/channel/model-input.ts` 扩展 `imageTagOf` / `gifTagOf` 并新增 `plainImageTagOf`（使用字面量 `messages["..."]` 读取；对 `caption` 净化并替换 `[`→`［`、`]`→`］`）；同步在 `renderQuotedOriginal` 支持可选 `sameSentByRef`。
3. 在 `src/qq/round-images.ts`、`src/channel/debounce.ts`（`withContext` / `rewriteInlineImageTags`）与 `src/qq/round-input.ts`（`renderOpenQuotedText`）打通 `sameSentByRef`：在 `round-images.ts` 对围栏校验通过的真实文件路径调用 `computeImageFingerprintCached` + `matchRecentSentImage`，同时覆盖内联、非内联（裸 `[图片 inbound/…]`）、引用与合集图。
4. 在 `src/tools/say_meme/tool.ts`（用 `join(limits.mediaRoot, media)` + `matched.entry.caption`）与 `src/tools/say_media/tool.ts`（用双根解析后的 `target.real`；若发送的是 `memes/<relFile>` 则顺带查 `caption`）的 `enqueueOutbound` 成功后，使用 `try { await ... } catch {}` **就地 `await`** 记录出站指纹 `recordSentImage`。
5. 在 `src/app/rounds.ts` 与 `src/inbound/pipeline.ts` 调用图片规划时传入基于 `String(conv.id)` 的 `matchSameSent` 回调。

- [ ] **Step 4: Run tests & prompt check**

Run: `node --test test/image-fingerprint.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add prompt/messages.md src/channel/model-input.ts src/qq/round-images.ts src/channel/debounce.ts src/qq/round-input.ts src/tools/say_meme/tool.ts src/tools/say_media/tool.ts src/app/rounds.ts src/inbound/pipeline.ts test/image-fingerprint.test.ts
git1 commit -m "feat(inbound): 接入全链路同图指纹识别与入站标签注记"
```

---

### Task 3: 语用卡片打标规范升级与老图巡检脚本

**Depends on:** `none` *(与 Task 1、Task 2、Task 4 无文件冲突，可并行)*

**Files:**
- Modify: `src/media/meme-store.ts:200-210`
- Modify: `src/tools/meme_add/tool.ts:85-100`
- Modify: `src/tools/meme_add/TOOL.md`
- Modify: `src/tools/meme_add/schema.json`
- Modify: `agents/meme-ingest/system.md`
- Modify: `agents/meme-ingest/tools.json`
- Modify: `src/tools/dispatch_meme_ingest/messages.json`
- Modify: `scripts/memes.ts`
- Modify: `test/subagent-meme-ingest.test.ts`

**Interfaces:**
- Consumes: `loadMemeIndex`, `MEME_CAPTION_MAX` (`src/media/meme-store.ts`)
- Produces:
  - `MEME_CAPTION_MAX = 80`（`src/media/meme-store.ts`，并由 `src/tools/meme_add/tool.ts` 复用）
  - `scripts/memes.ts` 新增 `audit` / `--audit [--limit N] [--json]` 只读子命令

- [ ] **Step 1: Write / update the failing test**

在 `test/subagent-meme-ingest.test.ts`（L471 附近）更新 caption 上限测试：断言 75 字的「画面+配字｜语用」描述合法通过，81 字触发 `dispatch_meme_ingest_add_caption` 报错。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-meme-ingest.test.ts`
Expected: FAIL（当前 `MEME_CAPTION_MAX = 60` 拒绝 75 字描述）。

- [ ] **Step 3: Update caption ceiling, all ingest schemas/prompts, and `scripts/memes.ts audit`**

1. 将 `src/media/meme-store.ts` 的 `MEME_CAPTION_MAX` 从 `60` 调整为 `80`；`src/tools/meme_add/tool.ts:90` 改用 `MEME_CAPTION_MAX` 替代硬编码 `60`。
2. 同步更新 `src/tools/meme_add/TOOL.md`、`src/tools/meme_add/schema.json`、`agents/meme-ingest/system.md`、`agents/meme-ingest/tools.json`（`meme_add` 与 `meme_update` 的 `caption` 说明）与 `src/tools/dispatch_meme_ingest/messages.json:31`（`dispatch_meme_ingest_add_caption`）：明确要求 `caption` 为 1–80 字，按「`画面与图上原字｜发图语用（谁对谁、什么语气）`」写。
3. 在 `scripts/memes.ts` 增加只读 `audit` / `--audit [--limit N] [--json]` 子命令并更新帮助提示，统计总张数及短描述（< 12 字）或缺少 `｜`/`|` 语用分隔的存量条目。

- [ ] **Step 4: Run tests & prompt check**

Run: `node --test test/subagent-meme-ingest.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/media/meme-store.ts src/tools/meme_add/ agents/meme-ingest/ src/tools/dispatch_meme_ingest/messages.json scripts/memes.ts test/subagent-meme-ingest.test.ts
git1 commit -m "feat(meme): 升级表情包语用卡片打标规范并增加存量巡检命令"
```

---

### Task 4: 前置单跳表情包预判器与 `< 2ms` 本地候选召回模块

**Depends on:** `none` *(与 Task 1-3 无文件冲突，Task 5 统一接线)*

**Files:**
- Create: `prompt/meme-suggest.md`
- Modify: `prompt/messages.md`
- Modify: `src/prompt/index.ts`
- Modify: `src/compact.ts`
- Modify: `src/channel/prompt-guard.ts`
- Create: `src/media/meme-suggest.ts`
- Test: `test/meme-suggest.test.ts`

**Interfaces:**
- Consumes:
  - `loadMemeIndex`, `MemeEntry` (`src/media/meme-store.ts`)
  - `ledgerOf`, `recentMemeFiles` (`src/egress/ledger.ts`)
  - `runWithModelFallback` (`src/model/fallback.ts`)
  - `sanitizeExternalText` (`src/channel/prompt-guard.ts`)
  - `renderTemplate` (`src/prompt/index.ts`)
- Produces (`src/media/meme-suggest.ts`):
  - `export interface SuggestedMeme { id: string; entry: MemeEntry }`（`id` 为 `m1` / `m2` / `m3`）
  - `export class MemeSuggestCache`：`set(convId, items, now)`（LRU 上限 200 桶，每次非空覆盖整桶）、`resolve(convId, token, now)`（支持 `m1` / `[m1]` / `M1`，默认 TTL 10 分钟，按 `String(convId)` 严格隔离）、`clear(convId)`
  - `export function parseSuggestQueries(raw: string, primaryMoods: readonly string[], maxQueries?: number): string[]`
  - `export function selectMemeCandidates(opts: { entries: readonly MemeEntry[]; queries: readonly string[]; primaryMoods: readonly string[]; recentFiles?: readonly string[]; limit?: number; random?: () => number }): SuggestedMeme[]`（纯内存词面筛选，零 embedding，最多 3 张）
  - `export function createMemeSuggestEnricher(deps: MemeSuggestDeps): (input: RoundEnrichInput) => Promise<string | undefined>`

- [ ] **Step 1: Write the failing test**

创建 `test/meme-suggest.test.ts`，覆盖：
1. `parseSuggestQueries`：正常多行解析、`NONE` 返回空数组、带 Markdown 围栏/空行/重复行安全清洗、截断最多 3 条；
2. `selectMemeCandidates`：按一级情绪池过滤 + 自由词加分、跨 query 去重、近期已发降权、空库返回空数组；
3. `MemeSuggestCache`：支持 `m1` / `[m1]` / `M1` 命中、整桶覆盖清掉旧 `m3`、跨 `convId` 隔离、超 TTL 失效、超 200 桶淘汰最旧桶；
4. `createMemeSuggestEnricher`：
   - `conversationId` 缺失时 fail-closed 返回 `undefined` 且零 LLM 调用；
   - `texts` 仅含 `[图片 inbound/a.png]` 等占位清洗后为空时零 LLM 调用；
   - 处于 `say_meme` 冷却期内直接返回 `undefined` 且零 LLM 调用；
   - 快模型超时（模拟慢响应 > `timeoutMs`）时 fail-open 返回 `undefined`，**且共享 `ModelCircuit` 失败计数保持 0（不被熔断）**；
   - 快模型正常返回 2 条 query 时，命中本地图库写入缓存，返回以 `[手头备选表情包` 开头、内部仅单换行无空行、含 `[m1]` 与完整 `caption` 的注入文本；
5. `compact.ts` 的 `stripHostRecallTail` 能完整剥离 `[手头备选表情包` 尾段；`prompt-guard.ts` 的 `neutralizeSpoofedHostTags` 能中和群友伪造的 `[手头备选表情包…]`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/meme-suggest.test.ts`
Expected: FAIL（`src/media/meme-suggest.ts` 尚不存在）。

- [ ] **Step 3: Create `prompt/meme-suggest.md`, update guards/prompts, and implement `src/media/meme-suggest.ts`**

1. 新建 `prompt/meme-suggest.md`（仅作 `user` message 模板渲染，绝不拼进 `systemPrompt`）：含 `{{moods}}` 与 `{{messages}}`，指示快模型仅在语境自然适合表情包回应时输出 1–3 行「`一级情绪词 自由词`」，否则只输出 `NONE`。
2. 在 `prompt/messages.md` 新增：
   - `meme_suggest_header: [手头备选表情包（仅作参考，不贴切就不用；想发可直接把编号如 m1 填给 say_meme）]`
   - `meme_suggest_item: - [{{id}}] {{caption}}`
3. 在 `src/prompt/index.ts` 加载 `meme-suggest.md` 并将其加入 `auditPrompts` 白名单数组。
4. 在 `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 加入 `"[手头备选表情包"`；在 `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 与 `spoofed_control_frame` 补充 `手头备选表情包[^\]\r\n]*`。
5. 实现 `src/media/meme-suggest.ts`：
   - 校验 `input.conversationId` 存在 → 检查冷却（调用热读 `memeCooldownMs()` 与 `ledgerOf(convId).lastMemeAt`）→ 剥离 `[图片 …]` / `[视频 …]` 机械占位并用 `sanitizeExternalText` 清洗截断最近 5 条消息，无有效文字则短路；
   - 外层构造 `timeoutSignal = AbortSignal.timeout(timeoutMs)`（默认 `1000`），传给 `runWithModelFallback({ ..., signal: mergedSignal, classifyError })`，凡 `timeoutSignal.aborted` 触发的错误一律判 `{ failover: false, tripWeight: "none", kind: "aborted" }`，保护共享 `modelCircuit`；`streamSimple` 传 `{ maxTokens: 60, signal: mergedSignal }`（不传 thinking），用量记 `system:meme-suggest`；
   - 本地 `selectMemeCandidates` 纯内存打分（零 embedding），命中后整桶写入 `MemeSuggestCache`，用字面量 `messages["meme_suggest_header"]` / `messages["meme_suggest_item"]` 以 `\n`（无空行）拼装返回。

- [ ] **Step 4: Run tests & prompt check**

Run: `node --test test/meme-suggest.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add prompt/meme-suggest.md prompt/messages.md src/prompt/index.ts src/compact.ts src/channel/prompt-guard.ts src/media/meme-suggest.ts test/meme-suggest.test.ts
git1 commit -m "feat(meme): 实现前置单跳表情包预判与本地快速候选召回"
```

---

### Task 5: `enrichRound` 并发化、`say_meme` 编号直发与 Runtime 装配收口

**Depends on:** `Task 2`, `Task 4`

**Files:**
- Modify: `src/app/module.ts:12-108`
- Modify: `src/app/rounds.ts`（burst 与 shard 轮向 `enrichRound` 传入 `conversationId: String(conv.id)`）
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/tools/say_meme/tool.ts`
- Modify: `src/tools/say_meme/TOOL.md`
- Modify: `src/tools/say_meme/schema.json`
- Modify: `src/app/runtime.ts`
- Test: `test/meme-suggest.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `MemeSuggestCache`、`createMemeSuggestEnricher`
- Produces:
  - `RoundEnrichInput.conversationId?: string`（`src/app/module.ts`）
  - `ToolPackageDeps.resolveSuggestedMeme?: (convId: string, token: string) => MemeEntry | undefined`（经 `FishOptions` → `installToolSurface` → `ToolPackageDeps` 透传，**不改动 `src/harness.ts`**）

- [ ] **Step 1: Write the failing test**

在 `test/meme-suggest.test.ts` 追加集成测试：
1. `createRuntimeRegistry().runEnrichRound` 并发执行 2 个耗时 50ms 的模块，总耗时 < 90ms 且输出仍按注册顺序排列，单模块抛错不影响另一模块；
2. `createSayMemeTool` 注入 `resolveSuggestedMeme` 后：
   - 传 `meme: "m1"` 或 `meme: "[m1]"` 直接命中缓存条目发出，不调用 `embedder`；
   - 传未命中编号 `m9` 或关键词 `"无语 捂脸"` 回退原 `pickMemeMatch`；
   - 缓存条目指向的 `file` 带 `../` 逃逸或文件不存在仍被 `inMemeInbox` / `validateOutbound` 拒绝；
   - 冷却期内传 `m1` 仍被冷却闸拒绝。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/meme-suggest.test.ts`
Expected: FAIL（`say_meme` 尚未接入 `resolveSuggestedMeme` 或 `runEnrichRound` 仍串行）。

- [ ] **Step 3: Wire `runEnrichRound`, `say_meme` ID fast-path, and runtime registration**

1. 在 `src/app/module.ts` 的 `RoundEnrichInput` 新增可选 `conversationId?: string`，将 `runEnrichRound` 改为 `Promise.all` 并发执行所有含 `enrichRound` 的模块并按注册顺序收集非空结果（单模块 catch 告警隔离）。
2. 在 `src/app/rounds.ts` 的 burst 与 shard 轮调用 `enrichRound(...)` 时补传 `conversationId: String(conv.id)`。
3. 在 `src/fish/types.ts`、`src/fish/tool-surface.ts` 与 `src/tools/types.ts` 透传可选 `resolveSuggestedMeme`（不动 `src/harness.ts`）。
4. 在 `src/tools/say_meme/tool.ts` 的 `pickMemeMatch` 之前，若 `deps.resolveSuggestedMeme?.(convId, args.meme)` 命中，则直接以该 `MemeEntry` 进入后续完整的 `inMemeInbox` / 冷却复核 / `validateOutbound` / `chargeSayRound` / `enqueueOutbound` / `recordMemeSent` / `recordSentImage` 流程；未命中则走原 `pickMemeMatch`。
5. 更新 `src/tools/say_meme/TOOL.md` 与 `schema.json` 说明支持直接填备选编号（如 `m1`）或关键词。
6. 在 `src/app/runtime.ts` 注册 `meme-suggest` `RuntimeModule`：候选链用 `subagentRefsOfChain(resolveSubagentModelChain(state.modelsForChat(chatKey), "worker"))`，冷却传热读函数 `() => Math.round(state.fishConfig().config.memeCooldownMinutes * 60_000)`，共享 `MemeSuggestCache` 并经 `fishOptions` 贡献 `resolveSuggestedMeme`。

- [ ] **Step 4: Run full verification suite**

Run: `npm run prompts && npm run typecheck && npm test`
Expected: ALL PASS（含 `test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/tools.test.ts`、`test/prompts.test.ts`、`test/subagent-meme-ingest.test.ts`、`test/image-fingerprint.test.ts`、`test/meme-suggest.test.ts`）。

- [ ] **Step 5: Commit**

```bash
git1 add src/app/module.ts src/app/rounds.ts src/fish/types.ts src/fish/tool-surface.ts src/tools/types.ts src/tools/say_meme/ src/app/runtime.ts test/meme-suggest.test.ts
git1 commit -m "feat(meme): 接入候选编号直发与并发轮前预判模块"
```

---

## Plan Review Record

- **Self-Review (2026-12-24)**: 已核对全局约束、5 项 Review Focus 与任务文件边界。
- **Stage ① Independent Plan Review (2026-12-24, `plan-reviewer` / Gemini Carbon High)**: 发现 5 Critical / 5 Suggestion / 3 Minor，已全部采纳并修订入本计划：
  - C1：改为在 `src/qq/round-images.ts` 对围栏放行的真实图片路径统一算指纹并产出 `sameSentByRef`，同时覆盖内联、非内联（纯文本 `/关看图`）、引用、合集与微信入站图；
  - C2：`sharp` 补 `rotate().flatten(白底).removeAlpha()` 解决 RGBA 透明图 2 通道错乱，加 `sharp.cache(false)` 与 hex 校验；
  - C3：预判器 `1000ms` 超时放 `runWithModelFallback` 外层并配自定义 `classifyError`，杜绝击穿共享 `modelCircuit`；
  - C4：`[手头备选表情包` 加入 `compact.ts` `HOST_TAIL_STRIP_PREFIXES` 与 `prompt-guard.ts` `SPOOFED_BRACKET_TAG_RE`；
  - C5：Task 3 同步覆盖 `agents/meme-ingest/tools.json`、`dispatch_meme_ingest/messages.json`、`meme_add/tool.ts` 与 `test/subagent-meme-ingest.test.ts`；
  - S1–S5 / M1–M3：补齐 `auditPrompts` 白名单、字面量 `messages["key"]` 规避死文案检查、不动 `src/harness.ts`、`subagentRefsOfChain` 真实调用、`sanitizeExternalText` 清洗与空文本短路、同图 `caption` 方括号全角化、`say_media` `target.real` 就地 `await`、`ledger` 字符串归一、热读冷却函数、LRU 200 桶覆盖与 `scripts/memes.ts` CLI 兼容。
- **Unresolved Findings**: 无。
