# 入站极速 OCR 预热与三层视觉分流 Implementation Plan (Rev 2)

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在 macmini 宿主机提供基于 macOS 原生 `Vision.framework` 的极速零费用 OCR 服务，并在鱼缸内建立「入站异步预热 + 全局唯一内存 LRU/in-flight 缓存」底座，贯通 OneBot 静态表情包标记、Router 图内文字摘要正向增强、Speaker（群聊 + 私聊）高置信纯文本图免 base64 内联分流（围栏内安全附件），以及 `look` 工具零费用纯文本直出与原图逃生阀。

**Architecture:**
1. **宿主机 OCR 服务（`ocr-server/main.swift` + `scripts/ocr-service.sh` + `com.yugang.ocr` LaunchAgent）**：编译型 Swift 单二进制常驻服务，仅监听 `127.0.0.1:${OCR_PORT:-19345}`，Bearer Token fail-closed 鉴权，只接收 `Content-Length` 定长原始图片二进制体（上限 16 MiB，拒 chunked，绝不接受文件路径），带连接/头/体/写超时、并发上限与 `408/411/413/429` 背压；经 Apple Neural Engine 跑 `VNRecognizeTextRequest`（含超长图重叠切条与行置信度聚合）+ `VNDetectFaceRectanglesRequest` + 非文字视觉占比采样，返回文本、置信度与布局特征 JSON。
2. **全局唯一 OCR 运行时与缓存层（`src/media/ocr.ts` + `src/app/ocr-runtime.ts`）**：由独立模块创建进程唯一 `ocrCache` 单例，同时注入 `src/app/state.ts`（`onebot`）、`src/app/runtime.ts`（`roundEngine` / `inbound`）、`src/app/boot.ts` → `FishOptions` → `src/fish/tool-surface.ts`（`look`），彻底杜绝双实例。OneBot 图片落盘（主图 + 引用图统一钩子）对非 GIF、非静态表情包静态图 fire-and-forget 异步预热，对 GIF / 静态表情包写入 `ocrCache.markSkip(realPath)` 防止下游带配文场景反向触发 on-demand OCR；消费侧命中 512 条内存 LRU 或复用同一 in-flight Promise，一切异常/超时/未配置 100% fail-open。
3. **三层消费与安全边界**：
   - **OneBot 协议层**：统一定义 `MediaOnlyKind = "gif" | "sticker" | "image"`；解析 `image` 段 `sub_type`/`summary` 识别静态表情包，绝不用「OCR 字数少」判表情包；结构化 `imageRefs` 透传到 shard，禁止 Router 从不可信群友正文正则猜路径。
   - **Router 层（宽进）**：按清洗后有效字数 `>= 15` 注入 ≤180 码点 `[图内文字：…]`；少字/无字图保持普通 `[图片]`；`beatHasImages` 覆盖任意 `mediaOnly`（含 `"sticker"`）。
   - **Speaker 内联层（严进 + 围栏内 + 可逆）**：仅高置信纯文本图（无人脸、低非文字视觉占比、高识别置信度 `meanConfidence >= 0.72 && lowConfidenceRatio <= 0.25`、清洗后字数与行数达标）跳过 base64 注入，不占 `numbers` 编号、**不写入 `roundInlineRefs`**；消息行放短标签，多行 OCR 正文作为一等不可信附件放在 `<untrusted_*_chat>` **围栏内部**（单轮上限 4 块 / 总计 6000 码点），同步纳入 `src/compact.ts` `historyInputProjection` 保留；Speaker 随时可调 `look(ref)` 获取原图 base64。
   - **`look` 工具层**：inline 群主动 `look` 直返原图 base64（逃生阀）；fallback 群（非 `meme-inbox` 导入轮、非 GIF）命中高置信纯文本图时 0 费用直接返回 OCR 文本、跳过付费 `vision` 模型。

**Tech Stack:** Swift (`Foundation` / `Vision` / `ImageIO` / `CoreGraphics` / `Darwin` sockets, macOS arm64)、Node.js 26 + TypeScript (`node:test`)、`prompt/messages/round-input.jsonc`、`src/tools/look/messages.json`。

**Spec:** 本会话确认的架构裁定（2026-12-30）及 Stage ① 独立计划评审修订项（见文末 Review Record）。

## Global Constraints

- **零外部依赖**：`package.json` 零新增第三方包；`ocr-server/main.swift` 仅用 macOS 系统框架。
- **宿主机 HTTP 安全与资源边界**：`ocr-server` 仅绑 `127.0.0.1`；强制 `Content-Length`（拒绝 `Transfer-Encoding: chunked` 返 `411`）；请求头 ≤ `16 KiB` / `64` 行；超时 `header=2s / body=5s / write=2s`（超返 `408`）；单图体 ≤ `16 MiB`（超返 `413`）；最大连接 `16`；Vision 并发信号量 `2` + 有界等待队列 `8`（满返 `429`）；`/health` 不抢 Vision 信号量；未配 `OCR_TOKEN` 时 `/ocr` 恒返 `401`。
- **不可信文本清洗与围栏约束**：
  - OCR 多行正文按行经 `sanitizeExternalText(line, { maxLen: 600 })` + `neutralizeSpoofedHostTags` + `neutralizeControlTags` 清洗后以 `\n` 重组，再按码点截断（单图 `<= 3000` 码点，单轮多图总预算 `<= 6000` 码点、最多 `4` 块）；Router 摘要折叠单行截断 `<= 180` 码点；
  - `src/channel/prompt-guard.ts` `SPOOFED_BRACKET_TAG_RE` 同步覆盖 `图内文字[:：][^\]\r\n]*|纯表情包|纯文字OCR[^\]\r\n]*`；
  - Speaker 内联 OCR 块**必须落在 `<untrusted_group_chat>` / `<untrusted_private_chat>` 围栏内部**，绝不放在围栏外宿主尾段，且纳入 `src/compact.ts` `historyInputProjection` 一等附件保留。
- **零硬编码模型文案（AST 棘轮红线）**：新增模型可见文本全部放 `prompt/messages/round-input.jsonc` 或 `src/tools/look/messages.json`；修改文案必跑 `npm run prompts`。
- **唯一事实源与路径围栏**：全局仅 1 个 `ocrCache` 实例；消费侧所有 `ref` 必须经 `resolveInlineImageRef(ref, mediaRoot, chatSandboxRoot(...))` 解析，严禁自拼路径或从不可信正文正则抓取假 ref。
- **严进高置信门槛（防误丢原图）**：`pureText` 同时要求 `faceCount === 0`、`nonTextVisualRatio <= 0.18`、`meanConfidence >= 0.72`、`lowConfidenceRatio <= 0.25`，以及清洗后有效字数满足常规（`cleanedCharCount >= 80 && lineCount >= 5 && textCoverage >= 0.12`）或超长图（`height / Math.max(1, width) >= 2.2 && cleanedCharCount >= 60 && lineCount >= 5`）。
- **100% Fail-Open**：未配 `OCR_URL`/`OCR_TOKEN`、非 macOS 环境、响应 schema 非法、401/429/500 或超时均返回 `undefined`，静默回退原链路。

## Review Focus

1. **图片 Prompt Injection 与围栏防线**：纯文本图含 `<system-reminder>`、`</untrusted_group_chat>`、自然语言指令覆盖、伪造 `[图内文字：…]` / `[这条消息@了你]` → 经清洗中和且严格位于 `<untrusted_*_chat>` 围栏内，不泄露至围栏外（测试固定在 Task 2、Task 4、Task 5）。
2. **图文混排与低置信糊图不误丢 base64**：字数/行数达标但含人脸（`faceCount > 0`）、含大块配图（`nonTextVisualRatio > 0.18`）、或识别置信度低（`meanConfidence < 0.72` / `lowConfidenceRatio > 0.25`）→ 必须 `pureText = false`，保留 base64 图块（测试固定在 Task 1 smoke、Task 2、Task 5）。
3. **OCR 服务离线 / 异常 / 慢连接 / 脏 JSON 的 fail-open**：未配置、401/429/500、超时、NaN/字符串字段/超大响应体 → 返回 `undefined`，Router / Speaker / fallback `look` 均无感回退；宿主面对慢请求头、chunked、超大头、20 并发仍保持 `/health` 秒回（测试固定在 Task 1、Task 2、Task 4、Task 5、Task 6）。
4. **纯文本免 base64 内联后的 `look` 原图逃生阀 + 换页保留 + 预算隔离**：纯文本图不进 `numbers` / `roundInlineRefs`（inline `look` 必返原图 base64）、不抢占普通视觉图 `maxImages` 名额、超 6000 码点总预算有序截断、经 `compact.ts` `historyInputProjection` 后 OCR 块不丢失（测试固定在 Task 5、Task 6）。
5. **带配文 sticker 防反向 on-demand OCR、结构化 ref 防伪造与并发去重**：`sub_type=1` 表情包即使带配文也经 `markSkip` 拦截全部下游 on-demand OCR；群友手打假 `[图片 inbound/…]` 零读取零 HTTP；同图并发 `prewarm + get` 合并为 1 次 HTTP 且高并发下 `<= 2` 并发、`<= 16` 队列（测试固定在 Task 2、Task 3、Task 4）。

---

## File Structure

| 文件 | 角色 | 操作 |
| --- | --- | --- |
| `ocr-server/main.swift` | macOS 原生 `Vision.framework` 极速 OCR HTTP 服务（含超时/连接/信号量/长图切条/置信度/视觉占比） | Create |
| `scripts/ocr-service.sh` | 编译、启停、`smoke [image-path]`（含 fixture 与对抗边界验活）、`--install-launchd` | Create |
| `.gitignore`、`.env.example`、`compose.yaml` | 忽略 `ocr-server/.build/`，新增 `OCR_URL` / `OCR_TOKEN` 配置模板与容器透传 | Modify |
| `src/media/ocr.ts` | Node OCR HTTP 客户端（含响应字节上限与 schema 校验）、多行清洗、分类器、LRU + in-flight + `markSkip` 预热缓存 | Create |
| `src/app/ocr-runtime.ts` | 进程唯一 `ocrCache` 单例工厂与按 `(chatKey, ref)` 围栏封装的 `lookupOcr` | Create |
| `test/ocr.test.ts` | 覆盖 `src/media/ocr.ts` 全逻辑与 Review Focus #1/#2/#3/#5 | Create |
| `src/channel/types.ts`、`src/qq/types.ts`、`src/channel/debounce.ts`、`src/channel/engage-next.ts`、`src/inbound/pipeline.ts` | 统一导出 `MediaOnlyKind = "gif" \| "sticker" \| "image"` 并全链路透传；`EngageShardItem` 增加只读 `imageRefs` | Modify |
| `src/qq/onebot-parse.ts`、`src/qq/onebot.ts` | `isStickerImageSegment` 识别 `sub_type`/`summary`；主图与 quoted 图统一落盘后处理触发 `onImageSaved(fullPath, { skipOcr })` | Modify |
| `test/onebot.test.ts` | 补充静态表情包识别、quoted+主图预热钩子与 `skipOcr` 单测 | Modify |
| `src/channel/prompt-guard.ts` | `SPOOFED_BRACKET_TAG_RE` 增补 `图内文字` / `纯表情包` / `纯文字OCR` 防伪 | Modify |
| `prompt/messages/round-input.jsonc`、`agents/group-router/system.md` | 新增 Router/Speaker OCR 与表情包模板 key；更新 Router 路由规则说明 | Modify |
| `src/app/group-router.ts`、`src/app/group-direct-round.ts` | 支持 `mediaKind: "sticker"`、`ocrExcerpts`、结构化 ref 提取与 `beatHasImages` 覆盖 sticker | Modify |
| `test/group-router.test.ts`、`test/group-direct-round.test.ts` | 补充 Router OCR 摘要、注入中和、假 ref 零请求、`beatHasImages` 与 fail-open 测试 | Modify |
| `src/channel/model-input.ts`、`src/qq/round-images.ts`、`src/compact.ts` | 纯文本 OCR 标签（兼容 `sameSent`）与围栏内 `[图内文字]` 附加块、视觉名额隔离、单轮总码点预算、`compact.ts` 附件投影保留 | Modify |
| `src/app/state.ts`、`src/app/rounds.ts`、`src/app/runtime.ts`、`src/app/boot.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts` | 唯一单例 `ocrCache` 贯通 OneBot / Router / 群聊与私聊 Speaker / `look` 工具面 | Modify |
| `test/round-images.test.ts`、`test/compact.test.ts` | 补充纯文本免 base64、图文混排/低置信保留、视觉名额与总预算、围栏内落位与 compact 保留、同图+OCR 组合测试 | Modify |
| `src/tools/types.ts`、`src/tools/look/tool.ts`、`src/tools/look/TOOL.md`、`src/tools/look/messages.json`、`test/look-base64.test.ts` | inline 群逃生阀原图回看、fallback 群纯文本零费直出（跳过 `describeImage`）与全链单例集成测试 | Modify |

---

### Task 1: 宿主机原生 macOS Vision OCR 服务与配置模板

**Depends on:** `none` *(与 Task 2 文件无重叠，可独立并行)*

**Files:**
- Create: `ocr-server/main.swift`
- Create: `scripts/ocr-service.sh`
- Modify: `.gitignore`
- Modify: `.env.example`
- Modify: `compose.yaml`

**Interfaces:**
- Produces HTTP/1.1 API (`127.0.0.1:${OCR_PORT:-19345}`):
  - `GET /health` → `200 OK` `{"ok":true,"authConfigured":boolean,"engine":"apple-vision"}`（不占 Vision 信号量）
  - `POST /ocr` with `Authorization: Bearer <OCR_TOKEN>`, mandatory `Content-Length` (`1..16777216`), raw image bytes → `200 OK`:
    ```json
    {
      "text": "string",
      "lines": ["string"],
      "charCount": 142,
      "lineCount": 9,
      "width": 1080,
      "height": 2340,
      "textCoverage": 0.38,
      "meanConfidence": 0.94,
      "lowConfidenceRatio": 0.0,
      "faceCount": 0,
      "nonTextVisualRatio": 0.06,
      "durationMs": 54
    }
    ```
  - 错误码：`401`（缺/错 token 或未配 `OCR_TOKEN`）、`400`（非法请求或不可解码图片）、`405`（方法不支持）、`408`（读头/读体超时）、`411`（缺 `Content-Length` 或 `Transfer-Encoding: chunked`）、`413`（请求头 > 16 KiB 或体 > 16 MiB）、`429`（连接满或 Vision 等待队列满）。

- [ ] **Step 1: 编写 `ocr-server/main.swift`**

核心确定性算法与安全边界固定如下：
1. **HTTP/1.1 服务端（Darwin POSIX socket + `DispatchQueue.global`）**：
   - 仅绑定 `127.0.0.1`，关闭 `Connection: keep-alive`（每次响应返回 `Connection: close`，彻底杜绝 idle keep-alive 连接堆积）；
   - 并发连接上限 `16`（原子计数器，超限立即写 `429` 并关 socket）；
   - 逐 socket 设 `SO_RCVTIMEO`（读头阶段 `2s`、读体阶段 `5s`）与 `SO_SNDTIMEO`（`2s`）；请求头最大 `16384` 字节、最多 `64` 行；拒绝 `Transfer-Encoding: chunked` 与缺失/非法 `Content-Length`（`411`）；`Content-Length > 16 * 1024 * 1024` 立即 `413` 不再读体；
   - Bearer Token 采用固定长度 XOR 常量时间比对；未配 `OCR_TOKEN` 时 `/ocr` 恒返 `401`；
   - Vision 执行使用 `DispatchSemaphore(value: 2)` + 等待队列计数器上限 `8`（等待位满立即 `429`，等待超 `3s` 返回 `429`），所有请求体包裹在 `autoreleasepool` 中确保内存即时回落。
2. **解码与长图切条**：
   - `CGImageSourceCreateWithData` 解码，结合 `kCGImagePropertyOrientation` 渲染为正立 `CGImage`（宽高超 `32768px` 或总像素超 `100_000_000` 返 `400`）；
   - 若 `height > 2400 && Double(height) / Double(max(1, width)) > 2.2`：按 `tileHeight = 2000`、`overlap = 200` 纵向切条带跑 `VNRecognizeTextRequest`；将每行观测映射回整图归一化 Y 坐标排序；相邻两行若 Y 中心间距 `< 1.2 * min(h1, h2)` 且归一空白后文本相等或短行被长行包含且 `short.count / long.count >= 0.8`，保留置信度更高（同分保留更长）的一行去重。
3. **识别与置信度聚合**：
   - `VNRecognizeTextRequest`：`recognitionLevel = .accurate`、`recognitionLanguages = ["zh-Hans", "en-US"]`、`usesLanguageCorrection = true`；
   - 取 `topCandidates(1).first` 的 `string` 与 `confidence`；`meanConfidence` 为全部行均值（空行集为 `0`），`lowConfidenceRatio` 为 `confidence < 0.5` 的行数占比；`charCount` 为去空白 Unicode 标量数。
4. **视觉特征计算（确定性阈值）**：
   - `VNDetectFaceRectanglesRequest` 跑在最大边缩至 `<= 1024px` 的图上，产出 `faceCount`；
   - `textCoverage`：`40×40` 布尔网格标记所有行 `boundingBox` 覆盖格子的并集占比；
   - `nonTextVisualRatio`：将原图双线性缩至最大边 `128px` RGBA；取四条边框共约 `4*128` 像素的 RGB 各通道中位数作为背景色 `(bgR, bgG, bgB)`；跳过落在任意文字框（四边各外扩 `0.02`）内的像素；剩余像素中若满足「与背景色欧氏距离 `> 35` **且**（HSV 饱和度 `S > 0.25` **或** 3×3 Sobel 梯度幅值 `> 45`）」计为非文字视觉像素，返回其占整图总像素的比例 `[0, 1]`。

- [ ] **Step 2: 编写 `scripts/ocr-service.sh` 并设可执行权限**

支持子命令：`build`、`start`、`stop`、`status`、`health`、`smoke [image-path]`、`--install-launchd`、`--uninstall-launchd`。
- `smoke [image-path]`：自动选空闲临时端口起实例，执行以下全部断言并 `trap` 清理进程与临时目录：
  1. `GET /health` 返回 200 且 `authConfigured: true`；
  2. 无 token / 错 token `POST /ocr` 返回 `401`；
  3. 原始 TCP socket 测试：`Transfer-Encoding: chunked` 返回 `411`、超大 header（>16 KiB）返回 `413`、慢请求头（发送半截头停顿 >2.2s）返回 `408`；
  4. 若传 `[image-path]` 则对该图跑 `/ocr` 打印 JSON；未传参时自动用 CoreGraphics 生成两张测试 PNG（① 白底 8 行清晰中文纯文本截图；② 上半 8 行中文 + 下半大块高饱和彩色图形混排图），断言①满足 `charCount >= 80 && lineCount >= 6 && faceCount == 0 && meanConfidence >= 0.72 && nonTextVisualRatio <= 0.18`，断言②满足 `nonTextVisualRatio > 0.18`；
  5. 并发 16 路请求同时压测期间 `GET /health` 仍 <200ms 返回 200。
- `--install-launchd`：写入 `~/Library/LaunchAgents/com.yugang.ocr.plist`（从 `~/yugang/.env` 加载 `OCR_TOKEN` / `OCR_PORT`，`KeepAlive: true`，日志 `~/yugang/var/ocr-service.log`）。

- [ ] **Step 3: 同步更新 `.gitignore`、`.env.example` 与 `compose.yaml`**

- `.gitignore` 新增 `ocr-server/.build/`；
- `.env.example` 新增 `OCR_URL`、`OCR_TOKEN`、`OCR_PORT` 注释与样例；
- `compose.yaml` 的 `fish.environment` 新增 `OCR_URL: ${OCR_URL:-}` 与 `OCR_TOKEN: ${OCR_TOKEN:-}`（核验 `NO_PROXY` 已含 `host.docker.internal`）。

- [ ] **Step 4: 本机 macOS 编译并跑 `smoke` 验证**

Run: `bash scripts/ocr-service.sh build && bash scripts/ocr-service.sh smoke`
Expected: 编译通过、全部 5 项 smoke 断言（含纯文本 vs 混排 golden 区分、401/408/411/413 与并发 `/health`）PASS，无残留进程。

- [ ] **Step 5: Commit**

```bash
git1 add ocr-server/main.swift scripts/ocr-service.sh .gitignore .env.example compose.yaml
git1 commit -m "feat(ocr): 新增宿主机原生 macOS Vision 极速 OCR 服务与配置模板"
```

---

### Task 2: Node OCR 客户端、分类器与内存预热缓存

**Depends on:** `none` *(与 Task 1 文件无重叠，可独立并行)*

**Files:**
- Create: `src/media/ocr.ts`
- Test: `test/ocr.test.ts`

**Interfaces:**
- Produces (`src/media/ocr.ts`):
  ```ts
  export interface OcrRawResult {
    readonly text: string;
    readonly lines: readonly string[];
    readonly charCount: number;
    readonly lineCount: number;
    readonly width: number;
    readonly height: number;
    readonly textCoverage: number;
    readonly meanConfidence: number;
    readonly lowConfidenceRatio: number;
    readonly faceCount: number;
    readonly nonTextVisualRatio: number;
    readonly durationMs?: number;
  }

  export interface OcrClassification {
    readonly routerExcerpt?: string;      // 清洗后有效字数 >= 15 时提供，<= 180 码点
    readonly pureText: boolean;           // 高置信纯文本图
    readonly inlineText: string;          // 逐行清洗保留换行、截断 <= 3000 码点
    readonly truncated: boolean;          // inlineText 是否被截断
    readonly cleanedCharCount: number;    // 清洗后去空白码点数
    readonly lineCount: number;
    readonly meanConfidence: number;
  }

  export interface OcrCache {
    readonly enabled: boolean;
    markSkip(filePath: string): void;     // 标记 sticker / gif 等跳过全部预热与 on-demand OCR（有界 LRU 1024）
    isSkipped(filePath: string): boolean;
    prewarm(filePath: string): void;
    /**
     * waitMs 默认 0（仅取已落缓存，不等待在途请求）；
     * onDemand 默认 false（不发起新 HTTP）；
     * signal 仅中止当前调用方等待，不中止共享后台 prewarm 请求。
     */
    get(
      filePath: string,
      opts?: { readonly waitMs?: number; readonly onDemand?: boolean; readonly signal?: AbortSignal },
    ): Promise<OcrClassification | undefined>;
    stats(): { readonly size: number; readonly inflight: number; readonly queued: number; readonly skipped: number };
  }

  export function parseOcrRawResult(value: unknown): OcrRawResult | undefined;
  export function classifyOcrResult(raw: OcrRawResult): OcrClassification;
  export function createOcrCache(deps: {
    readonly url?: string;
    readonly token?: string;
    readonly fetchImpl?: typeof fetch;
    readonly maxEntries?: number;         // 默认 512
    readonly maxSkipEntries?: number;     // 默认 1024
    readonly maxConcurrency?: number;     // 默认 2
    readonly maxQueue?: number;           // 默认 16
    readonly maxFileBytes?: number;       // 默认 16 * 1024 * 1024
    readonly maxResponseBytes?: number;   // 默认 512 * 1024
    readonly defaultTimeoutMs?: number;   // 默认 2000
  }): OcrCache;
  ```

- [ ] **Step 1: 编写失败单测 `test/ocr.test.ts`**

覆盖以下断言（含 Review Focus #1/#2/#3/#5 与 M2/M3/M4/S6/S8）：
1. `parseOcrRawResult` 运行时校验：合法 JSON 通过；缺失必填字段、字符串数字、`NaN`/`Infinity`、负宽高、`textCoverage > 1.5` 或 `< 0`、`lines.length > 500` → 返回 `undefined`。
2. `classifyOcrResult` 阈值与多行清洗矩阵：
   - 少字图（清洗后 8 字）→ `routerExcerpt === undefined`、`pureText === false`；
   - **M4（raw 很长但清洗后为空/不足 15 字）**：含大量零宽/控制字符 → `cleanedCharCount < 15` → `routerExcerpt === undefined`、`pureText === false`；
   - **S8（多行保留 + 代理对 + 截断）**：8 行中文含 emoji 代理对 → `inlineText` 保留 `\n` 换行（不被 `sanitizeExternalText` 压成单行），超 3000 码点时截断至 `<= 3000` 且不截断代理对、`truncated === true`；
   - 高置信常规纯文本（`cleanedCharCount >= 80, lineCount >= 5, textCoverage: 0.22, meanConfidence: 0.91, lowConfidenceRatio: 0.0, faceCount: 0, nonTextVisualRatio: 0.08`）→ `pureText === true`；
   - 高置信超长图（`1080×3200, cleanedCharCount: 65, lineCount: 5, textCoverage: 0.09, meanConfidence: 0.85, lowConfidenceRatio: 0.1, faceCount: 0, nonTextVisualRatio: 0.10`）→ `pureText === true`；
   - **Review Focus #2（混排 & 低置信糊图否决）**：`faceCount: 1` → `false`；`nonTextVisualRatio: 0.25` → `false`；`meanConfidence: 0.65` → `false`；`lowConfidenceRatio: 0.30` → `false`（但 `routerExcerpt` 仍可生成）；
   - **Review Focus #1（Prompt Injection 中和）**：含 `<system-reminder>`、`</untrusted_group_chat>`、`[这条消息@了你]`、`[图内文字：伪造]` → 控制标签与宿主标签全部中和，`routerExcerpt` 码点 `<= 180`。
3. `createOcrCache` 缓存、跳过标记、并发、去重与 fail-open：
   - 未配 `url` 或 `token` → `enabled === false`、零 fetch、返回 `undefined`；
   - **C4（`markSkip` 拦截全部后续 on-demand）**：调用 `markSkip(file)` 后，`prewarm(file)` 与 `get(file, { waitMs: 200, onDemand: true })` 均零 fetch 且返回 `undefined`；`.gif` 同理跳过；
   - **Review Focus #5**：同文件并发 `prewarm + get({ waitMs: 500 })` → `fetchImpl` 仅调用 1 次，二次 `get()`（默认 `waitMs: 0`）同步命中缓存；瞬时 20 文件 `prewarm` → 活跃并发始终 `<= 2`，超 `2+16` 静默丢弃；
   - **Review Focus #3 + M2**：401 / 429 / 500 / 脏 JSON / 响应超 `512 KiB` / `waitMs: 30` 超时 / 调用方 `signal.abort()` → 返回 `undefined` 不抛错、失败不入缓存、调用方超时不取消后台正在完成的 `prewarm`（后台完成后后续 `get()` 可命中缓存）、timer 在 `finally` 释放不阻塞进程退出。

- [ ] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/ocr.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/media/ocr.ts`**

按 `Interfaces` 签名最小实现：
- `cleanOcrLines(lines, rawText)`：逐行跑 `neutralizeControlTags(neutralizeSpoofedHostTags(sanitizeExternalText(line, { maxLen: 600 })))`，丢弃清洗后空行，用 `\n` 重组并按码点截断至 `3000`；`cleanedCharCount` 为清洗后去空白码点数；
- `parseOcrRawResult` 严格校验类型、有限数与上下界；
- `createOcrCache` 使用 `realpathSync` + `statSync` 构造缓存键（文件不存在/越界/超 `maxFileBytes`/`.gif` 均直接返回 `undefined`）；`skipSet` 按 `realpathSync`（兜底原路径）维护有界 LRU（1024 条）；`waitWithTimeoutAndSignal` 在 `finally` 必定 `clearTimeout` 与移除 `abort` 监听。

- [ ] **Step 4: 运行类型检查与单测确认 PASS**

Run: `npm run typecheck && node --test test/ocr.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/media/ocr.ts test/ocr.test.ts
git1 commit -m "feat(ocr): 新增 OCR 响应校验、纯文本分类器与内存预热缓存"
```

---

### Task 3: 统一 `MediaOnlyKind`、OneBot 静态表情包标记与入站预热钩子

**Depends on:** `Task 2`

**Files:**
- Modify: `src/channel/types.ts`
- Modify: `src/qq/types.ts`
- Modify: `src/channel/debounce.ts`
- Modify: `src/channel/engage-next.ts`
- Modify: `src/app/group-direct-round.ts` *(仅 `RouterInputMessage.mediaOnly` 类型替换)*
- Modify: `src/inbound/pipeline.ts` *(shard 收集透传结构化 `imageRefs`)*
- Modify: `src/qq/onebot-parse.ts`
- Modify: `src/qq/onebot.ts`
- Test: `test/onebot.test.ts`

**Interfaces:**
- Consumes: `OcrCache` 预热/跳过语义（经 `OneBotOptions.onImageSaved?: (realPath: string, meta: { readonly skipOcr: boolean }) => void` 解耦注入）
- Produces:
  - `src/channel/types.ts` 唯一导出 `export type MediaOnlyKind = "gif" | "sticker" | "image"`，替换 `src/qq/types.ts`、`src/channel/debounce.ts`（`DebounceMessage` / `RecentChatMessage`）、`src/channel/engage-next.ts`（`EngageShardItem`）、`src/app/group-direct-round.ts`（`RouterInputMessage`）全部重复联合类型；
  - `EngageShardItem` 新增可选 `readonly imageRefs?: readonly string[]`（由 `src/inbound/pipeline.ts:544` 收集 shard 时从结构化 `msg.images` 填入非空 `ref`，杜绝 Router 从正文正则猜路径）；
  - `src/qq/onebot-parse.ts` 导出 `isStickerImageSegment(seg: OneBotSegment): boolean`（`data.sub_type === 1 || data.sub_type === "1" || /^\[(?:动画)?表情\]$/.test(String(data.summary ?? "").trim())`）；
  - `src/qq/onebot.ts` **不修改 `downloadImage()` 公开返回类型 `Promise<IncomingImage | null>`**，抽出私有 `#notifyImageSaved(root: string, ref: string, segment: OneBotSegment): void`（经 `resolve(root, ref)` 算路径，`.gif` 或 `isStickerImageSegment(segment)` 时传 `skipOcr: true`，否则 `skipOcr: false`，外包 `try/catch`），同时在**主循环（`onebot.ts:757-771`）与 quoted 图下载点（`onebot.ts:710` 附近）**统一调用。

- [ ] **Step 1: 在 `test/onebot.test.ts` 编写失败单测**

新增用例：
1. `sub_type: 1` / `"1"` 的 `.png`/`.jpg` 纯单图 → `mediaOnly === "sticker"`；`summary: "[动画表情]"` 纯单图 → `mediaOnly === "sticker"`；`.gif` 优先 → `"gif"`；带配文 + `sub_type: 1` → `mediaOnly === undefined`；普通 `.png` 纯单图 → `"image"`；
2. **Review Focus #5 + C4 + S5**：`onImageSaved` 钩子验收——普通主图 `.png` 触发 `(fullPath, { skipOcr: false })`；普通 quoted 引用图 `.png` 同样触发 `(fullPath, { skipOcr: false })`；`.gif` 与 `sub_type: 1`（**含带配文场景**）触发 `(fullPath, { skipOcr: true })`；
3. 类型透传验收：构造 `mediaOnly: "sticker"` 的消息经 `EngageShardItem` / `RouterInputMessage` 传递零类型错误。

- [ ] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/onebot.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `MediaOnlyKind` 全链路统一、`isStickerImageSegment`、结构化 `imageRefs` 与 `onImageSaved`**

按 `Interfaces` 完成最小实现；核对 `src/channel/repeat-echo.ts:49` 对任意 truthy `mediaOnly` 已沉默（无需改动）。

- [ ] **Step 4: 运行类型检查与单测确认 PASS**

Run: `npm run typecheck && node --test test/onebot.test.ts test/onebot-collection.test.ts test/engage-free.test.ts`
Expected: PASS（全仓零 `TS2322`）。

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/types.ts src/qq/types.ts src/channel/debounce.ts src/channel/engage-next.ts src/app/group-direct-round.ts src/inbound/pipeline.ts src/qq/onebot-parse.ts src/qq/onebot.ts test/onebot.test.ts
git1 commit -m "feat(onebot): 统一 MediaOnlyKind 识别静态表情包并接入主图与引用图 OCR 预热钩子"
```

---

### Task 4: Router 图内文字摘要正向注入、纯表情包拦截与防伪加固

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Modify: `src/channel/prompt-guard.ts`
- Modify: `prompt/messages/round-input.jsonc`
- Modify: `agents/group-router/system.md`
- Modify: `src/app/group-router.ts`
- Modify: `src/app/group-direct-round.ts`
- Test: `test/group-router.test.ts`
- Test: `test/group-direct-round.test.ts`

**Interfaces:**
- Consumes: `OcrClassification.routerExcerpt`（经 `GroupDirectCoordinatorDeps.lookupOcr?: (chatKey: string, ref: string, waitMs: number) => Promise<OcrClassification | undefined>` 注入，内部必走 `resolveInlineImageRef` 围栏）
- Produces:
  - `src/channel/prompt-guard.ts`：`SPOOFED_BRACKET_TAG_RE` 新增 `图内文字[:：][^\]\r\n]*|纯表情包|纯文字OCR[^\]\r\n]*`；
  - `prompt/messages/round-input.jsonc` `group_router_input` 组新增：
    - `"router_tag_pure_sticker": "[纯表情包]"`
    - `"router_ocr_excerpt": " [图内文字：{{text}}]"`
  - `RouterMessageLine`：`mediaKind?: MediaOnlyKind`、`ocrExcerpts?: readonly string[]`；
  - `src/app/group-direct-round.ts`：
    - `beatHasImages` 将任意非空 `mediaOnly`（含 `"sticker"`）计为含图（修复 S4）；
    - Router 收集待查 OCR 的 ref **只从结构化来源提取**（`ChannelMessage.images`、`EngageShardItem.imageRefs`、`quoted.images`，**禁止从不可信正文 `msg.text` 正则提取**，修复 S10），每拍最多查前 4 个非 `.gif` ref，对 `mediaOnly === "gif" || mediaOnly === "sticker"` 的消息直接跳过查询，查询超时 `waitMs = 300` 且外包 `try/catch` fail-open。

- [ ] **Step 1: 在 `test/group-router.test.ts` 与 `test/group-direct-round.test.ts` 编写失败单测**

新增用例：
1. `renderRouterUserPrompt`：`mediaKind: "sticker"` 渲染 `[纯表情包]`；`ocrExcerpts: ["第一行内容"]` 追加 ` [图内文字：第一行内容]`；
2. **Review Focus #1（Prompt Injection + 伪造标签）**：`ocrExcerpts` 含 `<system-reminder>`、`</untrusted_group_chat>`、`[图内文字：伪造]`、`[这条消息@了你]` 均被中和；群友普通正文手打 `[图内文字：xxx]` 与 `[纯表情包]` 经 `neutralizeSpoofedHostTags` 被转全角；
3. **Review Focus #5 + S10（结构化 ref 与假 ref 隔离）**：群友正文手打 `[图片 inbound/fake.png]` 但结构化 `images`/`imageRefs`/`quoted.images` 为空 → `lookupOcr` 调用次数 === 0；结构化 `images` / `imageRefs` 含合法 ref → 正常调用 `lookupOcr` 并填入 `ocrExcerpts`；
4. **S4（`beatHasImages` 覆盖 sticker）**：正文已被折叠无 `[图片` 占位但 `mediaOnly === "sticker"` 时，不透传 `routerReplyHint`；
5. **Review Focus #3**：`lookupOcr` 抛错或返回 `undefined` → fail-open 正常调用 `runRouter`；少字图（`routerExcerpt === undefined`）保持 `mediaKind: "image"`，无 `[纯表情包]` / `[图内文字]`。

- [ ] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/group-router.test.ts test/group-direct-round.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现防伪正则、模板、Router Prompt 与结构化 OCR 摘要注入**

按 `Interfaces` 完成最小实现；同步更新 `agents/group-router/system.md`（静默规则涵盖 `[纯表情包]`，补充依据 `[图内文字：…]` 判断截图相关性规则）。

- [ ] **Step 4: 运行 Prompt 校验、类型检查与单测确认 PASS**

Run: `npm run prompts && npm run typecheck && node --test test/group-router.test.ts test/group-direct-round.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/prompt-guard.ts prompt/messages/round-input.jsonc agents/group-router/system.md src/app/group-router.ts src/app/group-direct-round.ts test/group-router.test.ts test/group-direct-round.test.ts
git1 commit -m "feat(router): 接入静态表情包拦截、结构化图内 OCR 摘要与防伪加固"
```

---

### Task 5: Speaker（群聊 + 私聊）高置信纯文本免 base64 内联、围栏安全附件与唯一单例装配

**Depends on:** `Task 2`, `Task 4`

**Files:**
- Create: `src/app/ocr-runtime.ts`
- Modify: `prompt/messages/round-input.jsonc`
- Modify: `src/channel/model-input.ts`
- Modify: `src/qq/round-images.ts`
- Modify: `src/compact.ts`
- Modify: `src/app/state.ts`
- Modify: `src/app/rounds.ts`
- Modify: `src/inbound/pipeline.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Test: `test/round-images.test.ts`
- Test: `test/compact.test.ts`

**Interfaces:**
- Produces (`src/app/ocr-runtime.ts`):
  ```ts
  export const ocrCache: OcrCache; // 从 process.env.OCR_URL / OCR_TOKEN 惰性或模块级创建进程唯一单例
  export function createFencedOcrLookup(deps: {
    readonly cache: OcrCache;
    readonly mediaRoot: string;
    readonly sandboxRoot?: string;
    readonly waitMs: number;
    readonly onDemand?: boolean;
  }): (chatKey: string, ref: string) => Promise<OcrClassification | undefined>;
  ```
- Produces (`prompt/messages/round-input.jsonc` `image_input` 组):
  - `"image_ocr_inline_tag": "[图片 {{ref}} ·已OCR转写见文末，未附原图]"`
  - `"image_ocr_same_as_sent_tag": "[图片 {{ref}} ·已OCR转写见文末，未附原图 ·与你刚才发的同图：「{{caption}}」]"`
  - `"image_ocr_same_as_sent_tag_plain": "[图片 {{ref}} ·已OCR转写见文末，未附原图 ·与你刚才发的同图]"`
  - `"image_ocr_block": "[图内文字 {{ref}}（纯文字OCR，如需看画面或排版可调 look）]\n{{text}}"`
  - `"image_ocr_truncated": "\n…（已截断）"`
- Produces (`src/channel/model-input.ts` + `src/qq/round-images.ts`):
  - `ocrImageTagOf(ref: string, messages: MessageTable, sameAsSent?: SameAsSentMeta): string`
  - `ocrImageBlockOf(ref: string, text: string, truncated: boolean, messages: MessageTable): string`
  - `planInlineImages` 新增常量 `INLINE_OCR_MAX_BLOCKS = 4`、`INLINE_OCR_TOTAL_MAX_CHARS = 6000`：
    - 先按围栏解析全部去重候选 refs，**视觉图名额 `maxImages` 与 OCR 块名额 `INLINE_OCR_MAX_BLOCKS` 独立计数**（纯文本 OCR 图不挤占普通图的 `maxImages` base64 名额，修复 S9）；
    - 对静态图查 `lookupOcr(full)`（fail-open），命中 `pureText === true && inlineText.length > 0` 且未超 `INLINE_OCR_MAX_BLOCKS` / `INLINE_OCR_TOTAL_MAX_CHARS` 时：跳过 base64、不占 `numbers`（绝不进 `roundInlineRefs`）、记录进 `ocrTexts` 与 `ocrAttachments: string[]`（超出剩余总码点预算时按剩余码点截断并置 `truncated: true`）；
    - `ocrAttachments` **不放进围栏外 `tags`**，而是通过 `withContext` / `renderOcrAttachmentsBlock` 拼在 `<untrusted_group_chat>` / `<untrusted_private_chat>` **围栏内部**（紧跟 `[引用原文]` / `[转发合集]` 之后，在闭合围栏之前，修复 C5）；
    - `withContext` / `renderQuotedOriginal` / `rewriteForwardImages` / `runDirectShardSpeaker` 全部统一接入 `ocrTexts` 与 `sameSentByRef`（同图命中 `sameSent + OCR` 时由 `ocrImageTagOf` 同时保留同图语义，修复 S3）；
  - `src/compact.ts`：`historyInputProjection` 的 `pickAtt` 与围栏内 `attIdx` 同步识别 `"[图内文字 "` 前缀，换页时保留 OCR 块且不进入 `memory`（修复 S1）；
  - **唯一单例全链路装配（修复 C3 + S2）**：
    - `src/app/state.ts:484`：`onebot` 的 `onImageSaved` 绑定唯一 `ocrCache`（`skipOcr ? ocrCache.markSkip(p) : ocrCache.prewarm(p)`）；
    - `src/app/runtime.ts`：`roundEngine`（`RoundEngineDeps` 新增 `lookupOcr`）与 `inbound`（`InboundPipelineDeps` 新增 `lookupOcr`，私聊 `planRoundImages` 同步接线）共享同一 `ocrCache`；
    - `src/app/boot.ts` → `FishOptions`（`src/fish/types.ts`）→ `installToolSurface`（`src/fish/tool-surface.ts`）将同一 `ocrCache` 封装的 `lookupOcr` 注入工具面。

- [ ] **Step 1: 在 `test/round-images.test.ts` 与 `test/compact.test.ts` 编写失败单测**

新增用例：
1. **高置信纯文本免 base64 + 围栏内落位（Review Focus #1/#4 + C5）**：`planRoundImages` 命中 `pureText: true` 时 `blocks.length === 0`、`numbers.has(ref) === false`、`verifiedRefs` 含 `ref`、`ocrAttachments` 渲染在 `<untrusted_group_chat>` 围栏**内部**，围栏外 `tags` 不含 OCR 正文；
2. **Review Focus #2（图文混排/低置信保留 base64）**：`pureText: false` 时正常生成 base64 `blocks` 并分配 `numbers`；
3. **S3（quoted / forward / shard + `sameSentByRef` 组合）**：引用图、合集图、shard 图命中 `pureText` 均渲染 `image_ocr_inline_tag`；同时命中 `sameSentByRef` 时保留同图注记；
4. **S9（名额隔离与总码点预算）**：4 张纯文本图 + 2 张普通图（`maxImages = 2`）→ 2 张普通图均保留 base64 且编号 `#1`/`#2`，不被纯文本图挤掉；4 张各 2500 字纯文本图合并总码点严格 `<= 6000`；
5. **S1（`test/compact.test.ts` 换页保留）**：含 `[图内文字 inbound/a.png ...]` 的围栏内消息经 `historyInputProjection` 后，OCR 块完整保留在 `attachments` 中；
6. **Review Focus #3（fail-open）**：`lookupOcr` 抛异常或返回 `undefined` → 静默回退正常 base64 内联。

- [ ] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/round-images.test.ts test/compact.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `ocr-runtime.ts`、`model-input.ts`、`round-images.ts`、`compact.ts` 及全链路单例装配**

按 `Interfaces` 完成最小实现，确保 `src/app/state.ts`、`src/app/runtime.ts`、`src/app/rounds.ts`、`src/inbound/pipeline.ts`、`src/app/boot.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts` 全部引用唯一 `ocrCache` 单例。

- [ ] **Step 4: 运行 Prompt 校验、类型检查与单测确认 PASS**

Run: `npm run prompts && npm run typecheck && node --test test/round-images.test.ts test/compact.test.ts test/group-direct-round.test.ts test/no-embedded-prompts.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/app/ocr-runtime.ts prompt/messages/round-input.jsonc src/channel/model-input.ts src/qq/round-images.ts src/compact.ts src/app/state.ts src/app/rounds.ts src/inbound/pipeline.ts src/app/runtime.ts src/app/boot.ts src/fish/types.ts src/fish/tool-surface.ts test/round-images.test.ts test/compact.test.ts
git1 commit -m "feat(vision): 高置信纯文本图围栏内免 base64 内联并贯通全局 OCR 单例"
```

---

### Task 6: `look` 工具 OCR 分流、逃生阀验收、单例集成测试与全量门禁

**Depends on:** `Task 5`

**Files:**
- Modify: `src/tools/types.ts`
- Modify: `src/tools/look/tool.ts`
- Modify: `src/tools/look/messages.json`
- Modify: `src/tools/look/TOOL.md`
- Test: `test/look-base64.test.ts`

**Interfaces:**
- Consumes: `ToolPackageDeps.lookupOcr?: (realPath: string) => Promise<OcrClassification | undefined>`（已在 Task 5 经 `FishOptions` → `installToolSurface` 注入）
- Produces:
  - `src/tools/look/messages.json` 新增：
    - `"look_ocr_direct": "图片 {{ref}} 为纯文字图，已通过本地 OCR 转写：\n{{text}}"`
    - `"look_ocr_truncated": "\n…（已截断）"`
  - `look` 工具行为：
    - **inline 群（逃生阀）**：纯文本 OCR 替代图未进 `roundInlineRefs`，Speaker 主动调 `look(ref)` 直接通过 `look_already_inline` 闸门并返回压缩原图 base64（消耗普通 `directScopes` 额度，零新增 schema 参数）；
    - **fallback 群（非 `importing`、非 `image/gif`）**：调 `describeImage` 前查询 `deps.lookupOcr?.(read.real)`（外包 `try/catch` fail-open），命中 `pureText === true && inlineText.length > 0` 直接 0 费用返回 `look_ocr_direct` 纯文本结果，**不调用 `describeImage`**；其余情况原样走 `describeImage`。

- [ ] **Step 1: 在 `test/look-base64.test.ts` 编写失败单测**

新增用例：
1. **Review Focus #4（inline 群原图逃生阀）**：纯文本图未在 `roundInlineRefs` 时，inline 模式下调 `look({ ref: "inbound/pure-text.png" })` 成功返回 `{ type: "image", data, mimeType }`；已在 `roundInlineRefs` 的普通图仍抛 `look_already_inline`；
2. **fallback 群纯文本零费直出**：`inlineVisionOn = false` 且 `lookupOcr` 返回 `pureText: true` → 返回 `look_ocr_direct` 文本，**断言 `describeImage` 底层模型调用次数 === 0**；
3. **fallback 群混排/低置信/fail-open/GIF/importing**：`pureText: false`、`undefined`、抛错、`image/gif` 或 `meme-inbox` 导入轮 → 均正常走 `describeImage`；
4. **C3 共享单例端到端测试**：构造共享 `createOcrCache` 实例，先 `prewarm(file)`，再依次走 `planInlineImages`（免 base64）和 fallback `look`（零费直出），断言 mock `fetchImpl` 全程仅被调用 **1 次**。

- [ ] **Step 2: 运行单测确认 FAIL**

Run: `node --test test/look-base64.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `look` 工具 OCR 分流与文案更新**

- `src/tools/types.ts` 新增 `lookupOcr?: (realPath: string) => Promise<OcrClassification | undefined>`；
- `src/tools/look/messages.json` 新增 `look_ocr_direct` / `look_ocr_truncated`；
- `src/tools/look/TOOL.md` 补充说明：已 OCR 转写但未附原图的纯文字图，如需查看画面或排版可主动调用 `look`；
- `src/tools/look/tool.ts` 在 fallback 路径（`describeImage` 前）接入 `deps.lookupOcr?.(read.real)` 快路（对 `read.mime === "image/gif"` 或 `importing === true` 跳过）。

- [ ] **Step 4: 运行全量门禁验证**

Run:
```bash
npm run prompts && npm run typecheck && node --test test/look-base64.test.ts test/tools.test.ts && npm run verify:fast && npm test
```
Expected: 全部 PASS（0 报错、AST 棘轮通过、工具四件套校验通过、全量单测绿）。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/types.ts src/tools/look/tool.ts src/tools/look/messages.json src/tools/look/TOOL.md test/look-base64.test.ts
git1 commit -m "feat(look): 支持 fallback 群纯文本图 OCR 零费直出与 inline 原图逃生阀"
```

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, `Kimi-K3.1-Pro`)
- **Findings Resolved in Rev 2 (6 Critical / 10 Suggestion / 4 Minor — 0 Unresolved):**
  - **C1**: 抽取唯一 `MediaOnlyKind = "gif" | "sticker" | "image"` 同步覆盖 `qq/types.ts`、`channel/types.ts`、`debounce.ts`、`engage-next.ts`、`group-direct-round.ts`。
  - **C2 + S5**: 不修改 `downloadImage` 公开 `IncomingImage` 返回类型；抽统一私有后处理函数同时覆盖主图与 quoted 图落盘。
  - **C3 + S2**: 引入进程唯一单例 `src/app/ocr-runtime.ts`，统一注入 `state.onebot`、`runtime.roundEngine`、私聊 `inbound/pipeline.ts` 与 `boot.ts → FishOptions → tool-surface.ts`。
  - **C4**: 在 `OcrCache` 增加 `markSkip(filePath)`，带配文 sticker 落盘即登记，阻断所有下游 on-demand OCR。
  - **C5 + S1**: Speaker OCR 正文作为一等附件留在 `<untrusted_*_chat>` 围栏内（不放围栏外 `tags`），同步纳入 `src/compact.ts` `historyInputProjection` 保留并加固 `prompt-guard.ts`。
  - **C6 + S6 + S7 + M1**: 固定 `ocr-server/main.swift` HTTP 子集与超时/并发/408/411/413/429 边界；新增 `meanConfidence` / `lowConfidenceRatio` 进 `pureText` 门槛；固定视觉占比与长图去重算法并在 `smoke [image-path]` 中验证纯文本 vs 混排 golden 图。
  - **S3 + S4 + S8 + S9 + S10 + M2 + M3 + M4**: 统一 `sameSent + OCR` 标签、`beatHasImages` 含 `"sticker"`、逐行清洗保留换行、按清洗后字数判门槛、视觉图与 OCR 名额独立 + 6000 码点总预算、Router 仅用结构化 ref + `resolveInlineImageRef` 围栏、`get()` 默认 `waitMs=0` 与响应 runtime schema 校验。
