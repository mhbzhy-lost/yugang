# Phase 2 实施计划：视频音轨识别（B 站视频 + QQ 群视频）

> 对应设计方案：`docs/plans/2026-12-18-video-audio-asr-design.md`  
> 目标分支：在独立 git worktree（分支 `feat/video-audio-asr`）内按任务分 commit 实施，验收通过后合入 `main`。

---

## 任务总览与依赖拓扑

```
Task 1 (video 热配置 + 四处同步前半)  ──┐
Task 2 (asr.ts 单次 timeoutMs 覆盖)    ──┼──► Task 4 (src/media/video-audio.ts + 单测) ──► Task 5 (video 工具集成 + 宿主接线 + 文案 + 测试)
Task 3 (video-download B 站安全下载)   ──┘
```

- **Wave A（可并行或串行，文件完全不重叠）**：
  - Task 1：`src/fish-config.ts`、`fish.config.example`、`src/tools/config/TOOL.md`、`test/fish-config-schema.test.ts`
  - Task 2：`src/asr.ts`、`test/asr.test.ts`
  - Task 3：`src/media/video-download.ts`、`test/video-download.test.ts`
- **Wave B（依赖 Wave A）**：
  - Task 4：`src/media/video-audio.ts`、`test/video-audio.test.ts`、`tsconfig.json`
- **Wave C（依赖 Wave B）**：
  - Task 5：`src/fish/types.ts`、`src/tools/types.ts`、`src/fish/tool-surface.ts`、`src/app/boot.ts`、`src/tools/video/messages.json`、`src/tools/video/TOOL.md`、`src/tools/video/tool.ts`、`test/video-share.test.ts`

---

## Task 1：新增 `video.audioEnabled` / `video.audioMaxSeconds` 热配置（AGENTS.md §4 四处同步前半）

**涉及文件**
- 修改：`src/fish-config.ts`
- 修改：`fish.config.example`
- 修改：`src/tools/config/TOOL.md`
- 修改：`test/fish-config-schema.test.ts`

**实施步骤**
1. **RED**：在 `test/fish-config-schema.test.ts` 的 `video` 配置校验测试中新增断言：
   - 缺省值 `video.audioEnabled === true`、`video.audioMaxSeconds === 180`；
   - 合法值 `audioEnabled: false`、`audioMaxSeconds: 15`、`audioMaxSeconds: 300` 通过校验并可经点路径 `video.audioEnabled` / `video.audioMaxSeconds` 局部更新且保留同块其它字段；
   - 非法值 `audioEnabled: "yes"`、`audioMaxSeconds: 14`、`audioMaxSeconds: 301`、`audioMaxSeconds: 60.5`、`audioMaxSeconds: NaN` 告警并回退默认值（单字段全非法时整块拒绝）。
2. **GREEN**：
   - `src/fish-config.ts`：
     - 导出常量 `VIDEO_AUDIO_MAX_SECONDS_MIN = 15`、`VIDEO_AUDIO_MAX_SECONDS_MAX = 300`；
     - `VideoConfig` 新增 `audioEnabled: boolean`、`audioMaxSeconds: number`；
     - `VIDEO_DEFAULTS` 增加 `audioEnabled: true`、`audioMaxSeconds: 180`；
     - `checkVideoBlock` 新增 `audioEnabled`（布尔校验）与 `audioMaxSeconds`（整数范围 `15–300`，同 `checkAsrBlock` 严格拒绝小数，非整数告警回默认）；
     - `FISH_CONFIG_FIELDS` 更新 `video`（四键）与 `asr`（注明 `asr.enabled` 同时管控入站语音与视频音轨转写）的描述。
   - `fish.config.example`：在 `video` 块增加 `"audioEnabled": true`、`"audioMaxSeconds": 180`，同步更新 `_video` 与 `_asr` 注释。
   - `src/tools/config/TOOL.md`：同步白名单表的 `video` 行与 `asr` 行说明。
3. **验证与提交**：
   - 运行 `node --test test/fish-config-schema.test.ts`、`npm run typecheck`、`npm run prompts`。
   - Commit：`feat(config): 新增视频音轨识别热配置字段`

---

## Task 2：`src/asr.ts` 支持单次调用 `timeoutMs` 覆盖

**涉及文件**
- 修改：`src/asr.ts`
- 修改：`test/asr.test.ts`

**实施步骤**
1. **RED**：在 `test/asr.test.ts` 新增测试用例：
   - `AsrTranscribeInput.timeoutMs` 覆盖客户端默认 `timeoutMs`（例如客户端默认 5000ms、单次传 `timeoutMs: 60` 时按单次超时抛 `AsrUnavailableError("timeout")`；传非法值如 `0` / `-1` / `NaN` 回落客户端默认；超过 `60_000` 时被夹到 `60_000`）；
   - 不传 `timeoutMs` 时保持客户端原有默认超时行为不变。
2. **GREEN**：
   - `src/asr.ts`：
     - 导出 `MAX_REQUEST_TIMEOUT_MS = 60_000`；单次 `input.timeoutMs` 沿用 `positiveNumberOr(input.timeoutMs, timeoutMs)` 并以 `Math.min(MAX_REQUEST_TIMEOUT_MS, ...)` 封顶（与 `createAsrClient` 保持同一语义，无 `MIN_REQUEST_TIMEOUT_MS` 冲突，单测可直接用 `timeoutMs: 60` 验证覆盖）；
     - `AsrTranscribeInput` 新增可选字段 `timeoutMs?: number`；
     - `requestTranscription` 接收当次 `reqTimeoutMs` 并用于 `setTimeout` 与超时错误文案。
3. **验证与提交**：
   - 运行 `node --test test/asr.test.ts`、`npm run typecheck`。
   - Commit：`feat(asr): 支持单次转写调用指定请求超时`

---

## Task 3：`src/media/video-download.ts` 抽出共享安全核心并支持 B 站音轨安全下载

**涉及文件**
- 修改：`src/media/video-download.ts`
- 修改：`test/video-download.test.ts`

**实施步骤**
1. **RED**：在 `test/video-download.test.ts` 新增针对 B 站音轨下载的用例：
   - `isAllowedBiliAudioHost`：放行 `upos-sz-mirrorcos.bilivideo.com`、`cn-zj.bilivideo.cn`、`cdn.bilivideo.net`、`upos-hz-mirrorakam.akamaized.net`、`i0.hdslb.com`；拒绝 `evil-bilivideo.com`、`127.0.0.1`、`bilibili.com.evil.com`、`example.com`；
   - `downloadBiliAudioToFile`：
     - 拒绝 `http://`（仅允许 `https:`）、拒绝非 443 端口（如 `:4480` / `:8080`）、拒绝带用户名/密码、拒绝解析到私网/回环/CGNAT/`::ffff:` IP；
     - 正常 `200` 落盘（验证发送了 `user-agent` 与 `referer: https://www.bilibili.com/`，且重定向 ≤3 跳每跳重验）；
     - 传 `rangeEnd` 时发送 `Range: bytes=0-<rangeEnd>` 并接受 `206` 与 `200`（显式测试 `200` 整轨在 `maxBytes` 内成功、`200` 整轨超 `maxBytes` 触发 `video_too_large`）；收到 `416` 时抛出可区分的 `bili_audio_range_not_satisfiable` 错误；
     - 返回 `{ statusCode: number; bytesWritten: number }` 供调用方判断是否命中了 `206` 前缀（便于前缀解码失败时回退无 Range 整轨）；
     - 超过 `maxBytes`（无论 `Content-Length` 预检还是流式累计）立即中断并抛 `video_too_large`；
     - 外部 `AbortSignal` 取消时原样传播取消错误且不遗留不完整文件。
2. **GREEN**：
   - 在 `src/media/video-download.ts` 中抽取内部共享原语 `openPinnedMediaStream(raw, policy, caller, deps)`：
     - `policy`: `{ allowedProtocols, isAllowedHost, timeoutMs, headers?, acceptedStatuses }`；
     - `resolvePinnedMediaHop` 统一完成协议/凭据/标准端口/域名白名单/DNS 全量解析/`BlockList` 校验与 IPv4 优先选择；
     - `downloadQqVideo` 与 `downloadQqMediaBytes` 转为调用 `openPinnedMediaStream`（保持全部原错误码与行为 100% 不变）；
     - 导出 `ALLOWED_BILI_AUDIO_DOMAINS`、`isAllowedBiliAudioHost(host)`、`isAllowedBiliAudioUrl(raw)`、`BiliAudioDownloadOptions`、`downloadBiliAudioToFile(raw, file, options, caller, deps)`（失败/中止时清理已创建的半截目标文件，避免临时目录残留或重试用 `flags: "wx"` 撞 `EEXIST`）。
3. **验证与提交**：
   - 运行 `node --test test/video-download.test.ts`、`npm run typecheck`。
   - Commit：`feat(media): 复用 DNS 固定安全内核支持 B 站音轨下载`

---

## Task 4：新增 `BiliClient.playurlAudio` 与统一视频音轨提取转写模块 `src/media/video-audio.ts`

**涉及文件**
- 修改：`src/external/bili-client.ts`（新增 `"playurl"` 端点与 `playurlAudio(bvid, cid, signal)` 类型化方法）
- 新建：`src/media/video-audio.ts`（严守 `tsconfig.json` strict 闭包，不导入 `src/fish-config.ts` 或 `src/external/bili-client.ts`，区间常量 `15–300` / 缺省 `180` 本地自包含）
- 新建：`test/video-audio.test.ts`
- 修改：`tsconfig.json`（纳入 `src/media/video-audio.ts` 与 `test/video-audio.test.ts`）

**实施步骤**
1. **`src/external/bili-client.ts` 扩展**：
   - `BiliEndpoint` 新增 `"playurl"`，`endpointUrl("playurl", { bvid, cid })` 返回 `${API_ROOT}/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&fnval=16`；
   - 导出类型 `BiliPlayurlAudioTrack = { baseUrl: string; backupUrls: string[]; bandwidth: number }` 与 `BiliPlayurlAudioResult = { tracks: BiliPlayurlAudioTrack[]; timelengthMs?: number }`；
   - `BiliClient` 接口与实现新增 `playurlAudio(bvid: string, cid: string, signal?: AbortSignal): Promise<BiliPlayurlAudioResult>`，走共享 `send()`（统一记入 `video.dailyBudget`、带 `buvid3`、同端点冷却与 `-412/-352` 熔断），无 `dash.audio` 返回 `{ tracks: [] }`。同步补齐仓库内 mock `BiliClient` 对象的 `playurlAudio` 桩方法。
2. **核心契约与导出符号（`src/media/video-audio.ts`）**：
   - 常量：`VIDEO_AUDIO_MAX_CHARS = 2400`、`VIDEO_AUDIO_BUDGET_MS = 35_000`、`VIDEO_ASR_REQUEST_TIMEOUT_MS = 30_000`、`BILI_AUDIO_MAX_BYTES = 16 * 1024 * 1024`、`VIDEO_AUDIO_FFMPEG_FS_LIMIT = "6M"`；
   - 纯函数：
     - `detectStandaloneVideoContainer(header: Uint8Array): "mov" | "matroska" | "avi" | "m4v" | null`
     - `buildVideoAudioProbeArgs(inputPath: string, format: StandaloneVideoContainer): string[]`（仅 `mov` 附 `-enable_drefs 0 -use_absolute_path 0`，全部附 `-f <format> -protocol_whitelist file,pipe`）
     - `buildVideoAudioExtractArgs(inputPath: string, outputPath: string, format: StandaloneVideoContainer, maxSeconds: number): string[]`（`-vn -sn -dn -map 0:a:0 -t <extractSeconds> -ac 1 -ar 16000 -acodec libmp3lame -b:a 64k -fs 6M`）
     - `computeVideoAudioClipPlan(requestedMaxSeconds: number): { extractSeconds: number; asrMaxSeconds: number }`（`extractSeconds = Math.min(clamp(floor, 15, 300), 298)`、`asrMaxSeconds = Math.min(300, extractSeconds + 2)`）
     - `pickBiliAudioCandidates(tracks: readonly BiliPlayurlAudioTrack[]): { url: string; bandwidth: number }[]`（按 `bandwidth` 升序，合并 `baseUrl` 与 `backupUrls` 去重，仅保留 `isAllowedBiliAudioUrl` 合法候选）
     - `computeBiliAudioRangeEnd(bandwidth: number, durationSeconds: number | undefined, extractSeconds: number): number | undefined`
   - 编排入口：`transcribeVideoAudio(source, tmpDir, asrClient, options, signal): Promise<VideoAudioResult>`
     - `source`: `{ kind: "local"; file: string; durationSeconds?: number } | { kind: "bilibili"; bvid: string; cid: string; durationSeconds?: number }`
     - `options`: `{ maxSeconds?: number; fetchPlayurlAudio?: (bvid: string, cid: string, signal?: AbortSignal) => Promise<BiliPlayurlAudioResult>; downloadBiliAudioImpl?: ...; probeImpl?: ...; extractImpl?: ... }`
     - 行为不变量：
       - 本地路径先读前 16 字节检查容器魔数，非法容器直接 `{ kind: "failed", reason: "unsupported_container" }`；
       - 无音轨 → `{ kind: "no_audio" }`；
       - 提取后立即校验 `0 < mp3.byteLength <= MAX_INLINE_AUDIO_BYTES`，清理临时音频文件（`finally`）；
       - B 站路径经 `fetchPlayurlAudio` 取音轨（缺回调直接 `{ kind: "failed", reason: "playurl_unavailable" }`），无 `tracks` → `{ kind: "no_audio" }`；候选最多试 2 个（每次尝试用独立文件名 `bili-audio-<idx>.m4a` 并在 `finally` 删除）；Range 遇 `416` 或 `206` 前缀提取失败时回退无 Range 整轨（仍封顶 16 MiB）重试一次；
       - 覆盖范围口径：`sourceDuration = positive(knownDuration) ?? positive(probedDuration)`，`truncated = sourceDuration !== undefined && sourceDuration > extractSeconds + 0.5`，`coveredSeconds = min(positive(res.durationSeconds) ?? sourceCovered, sourceDuration ?? Infinity, extractSeconds)`；
       - 调用 `asrClient.transcribeAudio({ bytes, formatHint: "mp3", maxSeconds: asrMaxSeconds, maxChars: VIDEO_AUDIO_MAX_CHARS, timeoutMs: VIDEO_ASR_REQUEST_TIMEOUT_MS }, signal)`；
       - 返回正文防御性过 `sanitizeExternalText(..., { maxLen: VIDEO_AUDIO_MAX_CHARS })`；
       - 仅当外部 `signal?.aborted` 时抛出 `AbortError`，其它所有非取消错误归并返回 `{ kind: "failed", reason }`（绝不吐 URL / apiKey）。
3. **RED → GREEN 单测（`test/video-audio.test.ts`）**：
   - 容器魔数识别（MP4 `ftyp` / MKV / AVI / M4V / 伪装 HLS `#EXTM3U` 拒绝）；
   - `buildVideoAudioProbeArgs` / `buildVideoAudioExtractArgs` 参数断言（`mov` 含 `-enable_drefs 0 -use_absolute_path 0`，`matroska`/`avi`/`m4v` 绝不传 MOV 私有选项，全部含 `-f <format>` 与 `-protocol_whitelist file,pipe`）；
   - `computeVideoAudioClipPlan` 边界（15 / 180 / 299 / 300 / 越界值）及 `truncated` 精确边界（180s/182s 与 298s/300s 均不误判）；
   - 模拟严格 `asrClient` 场景：`probeDurationImpl` 返回 `180.07s` / `298.07s` 时搭配 `asrMaxSeconds` `182` / `300` 不触发 `src/asr.ts` 的 `too_long`；
   - `pickBiliAudioCandidates` 排序、去重、过滤非法域名/非 443 端口/`http:`；
   - `computeBiliAudioRangeEnd` 短视频不带 Range、长视频带合理 Range；
   - 本地视频：正常有声（含 `truncated=false` 与长视频 `truncated=true`）、静音无音轨 `no_audio`、ASR 返回空 `empty`、ASR 抛错 `failed`、非法容器零调用 `probe`/`extract`、外部取消 `AbortError` 上抛；
   - B 站视频：正常 `fetchPlayurlAudio` → 下载 → 提取 → 转写；首候选失败自动切 `backupUrl`；`Range` 遇 `416` 或 `206` 前缀解码失败自动回退无 Range 整轨重试；无音轨返回 `no_audio`；全部候选不合法不发起下载；
   - **真实本机 `ffmpeg` / `ffprobe` 冒烟测试**（检测本机存在 `ffmpeg` & `ffprobe` 时自动运行，无外网）：用 `ffmpeg` 生成 2 秒带正弦音轨 MP4、2 秒静音无音轨 MP4、2 秒 MKV 带音轨、以及 `-movflags frag_keyframe+empty_moov` 截断尾部字节的 fMP4，真实走完本地提取链路，验证 MKV 不报 MOV 选项错、无音轨直接 `no_audio`、有音轨及截断 fMP4 产出合法 MP3 且临时文件清零。
4. **验证与提交**：
   - 运行 `node --test test/video-audio.test.ts`、`npm run typecheck`。
   - Commit：`feat(media): 新增 B 站 playurl 音轨端点与统一视频音轨提取模块`

---

## Task 5：宿主接线、`video` 工具并行集成、文案更新与回归测试

**涉及文件**
- 修改：`src/fish/types.ts`
- 修改：`src/tools/types.ts`
- 修改：`src/fish/tool-surface.ts`
- 修改：`src/app/boot.ts`
- 修改：`src/tools/video/messages.json`
- 修改：`src/tools/video/TOOL.md`
- 修改：`src/tools/video/tool.ts`
- 修改：`test/video-share.test.ts`

**实施步骤**
1. **宿主与工具面接线（AGENTS.md §4 四处同步后半）**：
   - `src/fish/types.ts`：`FishOptions` 新增 `asrClient?: AsrClient` 与 `videoAsrConfig?: () => { enabled: boolean; maxSeconds: number }`；
   - `src/tools/types.ts`：`ToolPackageDeps` 新增同名字段；
   - `src/fish/tool-surface.ts`：`installToolSurface` 透传 `asrClient` 与 `videoAsrConfig` 到 `packageDeps`；
   - `src/app/boot.ts`：从 `state.ts` 导入 `asrClient`，注入 `baseOptions.asrClient`（仅当存在）与 `baseOptions.videoAsrConfig: () => ({ enabled: Boolean(modelSelection.asr?.apiKey) && fishConfig().config.asr.enabled && fishConfig().config.video.audioEnabled, maxSeconds: fishConfig().config.video.audioMaxSeconds })`。
2. **文案与工具说明**：
   - `src/tools/video/messages.json` 新增 4 个 key：
     - `video_qq_header_with_audio`
     - `video_audio_header`
     - `video_audio_scope_full`
     - `video_audio_scope_partial`
   - `src/tools/video/TOOL.md` 更新工具能力说明与边界（有音轨转写时诚实区分完整/截取范围；无音轨或未开启时照实说）。
3. **`src/tools/video/tool.ts` 并行编排**：
   - `createVideoTool` 的 `options` 扩展为 `{ fetch?: typeof fetch; client?: BiliClient; transcribeAudio?: typeof transcribeVideoAudio; extractFrames?: typeof extractVideoFrames; describeFrames?: typeof describeVideoFrames }`（向后兼容，缺省使用真实实现，便于 QQ 视频并行路径的确定性单测）；
   - 新增内部辅助 `startVideoAudioTask(source, tmp, callerSignal)`：
     - 检查 `deps.asrClient` 与 `videoAsrConfig()`（未传 `videoAsrConfig` 时默认 `{ enabled: true, maxSeconds: VIDEO_DEFAULTS.audioMaxSeconds }`），未启用直接返回 `{ promise: Promise.resolve(undefined), cancel: () => {} }`；
     - 启用时创建独立 `audioAbort = new AbortController()` + `AbortSignal.timeout(VIDEO_AUDIO_BUDGET_MS)` 与 `callerSignal` 合并；
     - 调用 `transcribeAudioImpl(source, tmp, deps.asrClient, { maxSeconds, fetchPlayurlAudio: (bvid, cid, sig) => client.playurlAudio(bvid, cid, sig) }, audioSignal)`，并立即给返回的 Promise 挂上内部 `.catch` 防止视觉分支提前抛错时触发 `unhandledRejection`；
     - 仅在 `callerSignal?.aborted` 时上抛 `AbortError`，其它失败/预算超时打一行脱敏 `console.warn` 并返回 `undefined`；
   - **QQ 群视频分支**：下载完成后并发运行视觉链（`extractVideoFrames` → `describeVideoFrames`）与 `audioTask.promise`，`finally` 中调用 `audioTask.cancel()`；拿到有效音轨结果时以 `data.durationSeconds` 统一校准总时长与 `truncated` 口径，渲染 `video_qq_header_with_audio` + `video_audio_header` + 文本，否则维持原 `video_qq_header`；
   - **B 站 `watch` 分支**：`client.view(bv)` 拿到 `cid` 后立刻启动 `audioTask`，与 `fetchDanmaku` → 抽帧/视觉描述 + `hotReplies` 并行，`finally` 中调用 `audioTask.cancel()`；拿到有效音轨结果时在 `framesText` 与 `comments` 之间插入 `video_audio_header` + 文本；
   - `mode: "card"` 与 `/opus/<id>` 保持零触碰。
4. **RED → GREEN 测试（`test/video-share.test.ts`）**：
   - B 站 `watch` 模式接入音轨：
     - 完整短片（`完整 1:42`）正确插入 `音轨转写（完整 1:42）：` 章节；
     - 长视频（`仅前 3:00，共 12:30`）显式标出截断范围；
     - 音轨文本中的外部 URL（如 `https://evil.example/phish`）经过清洗且**绝不进入 `seen-links` 白名单**（仅 canonical `biliVideoUrl` 入白名单）；
     - 音轨识别失败或超时（`audioTask` 失败）时优雅降级，仍正常返回标题/弹幕/画面/热评并登记 `viewed`；
     - 外部 `context.abortSignal` 取消时 `AbortError` 原样上抛；
     - `videoAsrConfig().enabled === false` 或未注入 `deps.asrClient` 时零调用 `transcribeAudio`；
     - `mode: "card"` 与 `/opus/` 不触发 `transcribeAudio`。
   - QQ 群视频分支接入音轨：
     - 有音轨转写时标题切为 `video_qq_header_with_audio` 并输出音轨段；
     - 无音轨 / 降级时仍保持原 `video_qq_header`（「只有关键画面，没有声音或完整台词」）；
     - 视觉帧失败抛 `video_no_frames` 时触发 `audioTask` 的取消信号（不泄漏后台任务）。
5. **验证与提交**：
   - 运行 `node --test test/video-share.test.ts`、`node --test test/prompts.test.ts`、`node --test test/tools.test.ts`、`node --test test/static-tool-surface.test.ts`、`npm run prompts`、`npm run typecheck`。
   - 运行全量相关测试与 `npm test`（核对无任何新增失败）。
   - Commit：`feat(video): 接入 B 站与 QQ 群视频音轨并行转写`

---

## 全局验收清单

1. `npm run typecheck` 零错误退出（含新纳入的 `src/media/video-audio.ts` 与 `test/video-audio.test.ts`）。
2. `npm run prompts` 零错误退出（含 `src/tools/video/TOOL.md`、`src/tools/video/messages.json`、`src/tools/config/TOOL.md` 校验与 dead-copy 守卫）。
3. `node --test test/fish-config-schema.test.ts test/asr.test.ts test/video-download.test.ts test/video-audio.test.ts test/video-share.test.ts test/prompts.test.ts test/tools.test.ts test/static-tool-surface.test.ts` 全量通过。
4. `npm test` 除 `main` 既有已知无关用例外零新增失败。
5. Stage ③ 整分支 `code-review` 独立审查（`code_review_inventory` → Detector → Verifier → `render_report`）通过，全部已证实的高/中危发现修复并复验。
