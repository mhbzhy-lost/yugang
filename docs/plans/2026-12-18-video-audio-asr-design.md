# Phase 2 设计方案：视频音轨识别（B 站视频 + QQ 群视频）

> 日期：2026-12-18  
> 关联前置：`docs/plans/2026-12-17-asr-foundation-and-qq-voice-design.md`（Phase 1 统一 ASR 底座与 QQ 入站语音已合入 `main` 并上线验证）  
> 目标：在既有 `video` 工具（B 站视频 + QQ 群视频）中复用 Phase 1 的 `src/asr.ts` / `asrClient` 统一底座，并行提取并转写视频音轨，使鱼在看视频时同时具备画面描述、弹幕/热评与口播台词理解能力。

---

## 1. 背景与现状

当前 `src/tools/video/tool.ts` 的 `watch` 模式仅做三件事：
1. **QQ 群视频（`args.ref`）**：经 `deps.downloadVideo` 安全落盘（≤ 100 MiB）→ `extractVideoFrames`（PyAV 抽最多 6 帧）→ `describeVideoFrames`（视觉模型逐帧描述）。完全没有声音信息。
2. **B 站视频（`args.url`）**：经 `bili-client` 取 `view` / 弹幕 / 热评，并调 `scripts/video-frames.py` 拉取 `playurl?fnval=16` 的最低码率 `dash.video` 抽 6 帧描述。同样完全没有音轨台词。
3. **B 站图文动态（`/opus/<id>`）与核实卡片（`mode: "card"`）**：无视频音轨，本期保持零改动。

Phase 1 已上线统一 ASR 底座：
- `config/models.json` 全局独占 `models.asr`（线上为 `qwen-token-plan-cn` / `qwen-audio-3.0-asr-flash`，单次支持 ≤ 300s 音频与 ≤ 10 MiB Base64 载荷，已在容器实测端到端通过）。
- `src/app/state.ts` 持有全局单例 `asrClient`（含共享并发信号量 `maxConcurrency = 3` 与 usage 日志）。
- `src/asr.ts` 提供 `transcribeAudio({ bytes, formatHint, maxSeconds, maxChars, language }, signal)`，保持严格 `too_long` 校验、不静默截断、无 `system` role 外部拼接与双遍错误脱敏。

---

## 2. 设计目标与非目标

### 目标
1. **双源覆盖**：QQ 群视频（本地已下载视频文件）与 B 站视频（DASH `dash.audio` 独立音轨）共用同一套隔离音轨提取 + 统一 `asrClient` 转写管线。
2. **并行与预算可控**：音频提取 + ASR 与视觉抽帧/描述**并行执行**，音频分支独立预算 `35s`（含提取与转写），严守 `toolTimeoutOverrides.video = 90s` 总额度；失败、超时、无音轨或未配置 ASR 时一律**优雅降级**（仅略去音轨段，绝不拖垮画面/元数据返回）。
3. **明确覆盖范围、反幻觉**：单段音轨提取上限由热配置 `video.audioMaxSeconds` 控制（15–300 秒，默认 `180` 秒 = 前 3 分钟）。输出显式标注 `完整 M:SS` 或 `仅前 M:SS，共 M:SS`，并同步更新 `src/tools/video/TOOL.md`，禁止鱼把只听过前 3 分钟的长视频说成听完全片。
4. **安全红线零妥协**：
   - 外部媒体 URL **绝不**直接传给 `ffmpeg` / `ffprobe` / PyAV。
   - B 站 DASH 音频下载复用 `src/media/video-download.ts` 同源 SSRF 引擎（`https:` 协议 + 标准端口 443 + B 站媒体域名白名单 + DNS 全量公网解析 + `BlockList` 私网/保留 IP 封禁 + TCP 连接固定 + ≤ 3 跳每跳重验 + 流式字节封顶）。
   - 本地容器先验魔数（仅允许 `mov` / `matroska` / `avi` / `m4v` 四类独立容器），再显式传 `-f <format>` 与隔离选项（`-protocol_whitelist file,pipe`，且**仅 `mov` 容器**传 `-enable_drefs 0 -use_absolute_path 0`，避免 Phase 1 审查发现的非 MOV demuxer 选项报错）。
   - 转写文本经 `sanitizeExternalText` 清洗，绝不拼进 system prompt；`video` 工具继续跳过通用 `withSeenLinkHarvest`，音轨口播里的任何 URL 绝不进入出站白名单。
   - 复用 `state.ts` 唯一单例 `asrClient`，不新建第二实例。

### 非目标
- 不做超过 300s 的多段切片串联转写（长视频覆盖前 3–5 分钟已能把握绝大多数视频主题与开场叙事，避免拖垮 90s 工具超时和成倍增加 ASR 成本）。
- 不做 B 站非 DASH 老视频（`durl` 整包 FLV/MP4）的整视频下载抽音（遇到无 `dash.audio` 直接优雅跳过音轨）。
- 不修改 `mode: "card"` 与 `/opus/` 图文动态路径。
- 不修改 `src/asr.ts` 的「严格 `too_long`、不静默 `-t` 截断」核心不变量（有界截取明确归属视频音轨提取器 `src/media/video-audio.ts`，并显式回传覆盖范围）。

---

## 3. 配置与四处同步设计

### 3.1 热配置字段（`fish.config.json`）

在 `video` 块新增两个热生效字段（与现有 `browseMaxViewsPerRound` / `dailyBudget` 并列，缺省即开箱可用）：

| 字段 | 类型 | 范围 / 缺省 | 生效时机 | 含义 |
| --- | --- | --- | --- | --- |
| `video.audioEnabled` | `boolean` | 缺省 `true` | 热加载 | 看视频（B 站 / QQ 群视频）时是否启用音轨语音转写；`false` 时跳过音轨下载/提取/转写 |
| `video.audioMaxSeconds` | `integer` | `15–300`，缺省 `180` | 热加载 | 单个视频最多转写开头多少秒音轨（上限 300s 对齐云端 ASR 单次上限） |

**总门控公式**（四者全真才触发视频音轨转写，任一为假则零 `playurl` 音频请求 / 零 `ffprobe` / 零 `ffmpeg` / 零 `asrClient` 调用）：
```
Boolean(deps.asrClient)
  && Boolean(modelSelection.asr?.apiKey)
  && fishConfig().config.asr.enabled
  && fishConfig().config.video.audioEnabled
```
说明：
- `asr.enabled` 作为全局 ASR 总开关，关闭时同时停用 QQ 入站语音与视频音轨识别。
- `asr.maxSeconds`（默认 60s）仍专管 QQ 入站语音时长上限，与 `video.audioMaxSeconds`（默认 180s）解耦，互不挤压。

### 3.2 四处同步清单（严格遵守 `AGENTS.md` §4）
1. `src/fish-config.ts`：`VideoConfig`、`VIDEO_AUDIO_MAX_SECONDS_MIN = 15`、`VIDEO_AUDIO_MAX_SECONDS_MAX = 300`、`VIDEO_DEFAULTS`、`checkVideoBlock`、`FISH_CONFIG_FIELDS`（更新 `video` 与 `asr` 字段描述）。
2. `src/tools/config/TOOL.md`：白名单表同步 `video.audioEnabled` / `video.audioMaxSeconds` 与 `asr.enabled` 影响范围。
3. `fish.config.example`：在 `video` 块补充 `"audioEnabled": true`、`"audioMaxSeconds": 180` 及 `_video` / `_asr` 注释。
4. 消费链路透传：
   - `src/fish/types.ts`：`FishOptions` 增加 `asrClient?: AsrClient` 与 `videoAsrConfig?: () => { enabled: boolean; maxSeconds: number }`。
   - `src/tools/types.ts`：`ToolPackageDeps` 增加同名可选字段。
   - `src/app/boot.ts`：从 `state.ts` 导入 `asrClient`，装配 `baseOptions.asrClient` 与 `baseOptions.videoAsrConfig`（热读 `Boolean(modelSelection.asr?.apiKey) && fishConfig().config.asr.enabled && fishConfig().config.video.audioEnabled` 及 `fishConfig().config.video.audioMaxSeconds`）。
   - `src/fish/tool-surface.ts`：`installToolSurface` 原样透传至 `packageDeps`。
   - `src/tools/video/tool.ts`：消费 `deps.asrClient` 与 `deps.videoAsrConfig`（当测试仅注入 `deps.asrClient` 未注入 `videoAsrConfig` 时默认 `{ enabled: true, maxSeconds: VIDEO_DEFAULTS.audioMaxSeconds }`，保持单测隔离、不依赖宿主机 `fish.config.json`）。

---

## 4. 核心架构与数据流

### 4.1 `src/asr.ts` 轻量增强（向后兼容）

- `AsrTranscribeInput` 新增可选 `timeoutMs?: number`：
  - 缺省沿用 `createAsrClient` 的 `timeoutMs`（默认 `20_000ms`），QQ 入站语音行为零变化。
  - 若调用方传入正有限数 `timeoutMs`，夹在上限 `MAX_REQUEST_TIMEOUT_MS = 60_000` 以内作为本次 HTTP 请求超时（非正数 / `NaN` 回落客户端默认，与 `createAsrClient` 的 `positiveNumberOr` 口径完全一致），并仍与外部 `signal` 经 `AbortSignal.any` 合并。
  - 视频音轨调用传入 `timeoutMs: 30_000`（位于 `35_000ms` 视频音频总预算内），避免 3–5 分钟长音频上传 + 服务端识别在 20s 边缘误超时。

### 4.2 共享安全下载核心（`src/media/video-download.ts`）

将现有 `resolveQqMediaHop` / `openQqMediaStream` 参数化为内部共享原语 `openPinnedMediaStream(raw, policy, caller, deps)`，避免复制 SSRF 逻辑：
- `downloadQqVideo` / `downloadQqMediaBytes` 签名、域名白名单、错误码与行为 **100% 保持不变**。
- 新增 `isAllowedBiliAudioHost(host)` 与 `downloadBiliAudioToFile(raw, file, options, caller, deps)`：
  - **协议与端口**：仅允许 `https:`、无 `username`/`password`、标准端口 `443`（空端口或 `"443"`）。
  - **域名白名单**：`bilivideo.com`、`bilivideo.cn`、`bilivideo.net`、`akamaized.net`、`hdslb.com`（精确匹配或 `.domain` 后缀，拒收裸 IP）。
  - **DNS 与 IP 校验**：`lookup(host, { all: true })` → 所有解析地址逐一检查 `isIP`、拒绝 `::ffff:` 映射地址、拒绝命中 `BlockList` 的任何私网/回环/链路本地/CGNAT/保留/组播段 → 固定连接到已验证地址（`autoSelectFamily: false` + 固定 `lookup` 回调）。
  - **重定向**：最多跟 3 跳，每跳重新执行全套协议/端口/域名/DNS/`BlockList` 校验。
  - **请求头**：仅发安全固定头（`user-agent`、`referer: https://www.bilibili.com/`、可选 `range`），绝不携带 `Authorization` / `Cookie`。
  - **状态码与字节封顶**：无 `Range` 仅认 `200`；带 `Range` 认 `200` 或 `206`（收到 `416` 抛出带可区分码的错误供调用方降级为整轨重试）；`Content-Length` 预检 + 流式 `boundedCounter(maxBytes)` 双重封顶，文件以 `{ flags: "wx", mode: 0o600 }` 落盘。

### 4.3 视频音轨提取与转写模块（`src/media/video-audio.ts`）

统一承接 QQ 本地视频与 B 站视频音轨，输出结构化结果：
```ts
export type VideoAudioResult =
  | { kind: "ok"; text: string; coveredSeconds: number; totalDurationSeconds?: number; truncated: boolean }
  | { kind: "no_audio" }
  | { kind: "empty" }
  | { kind: "failed"; reason: string };
```

#### 步骤 A：独立容器魔数识别（纯函数 `detectStandaloneVideoContainer`）
读取本地文件前 16 字节（`O_RDONLY` 有界读），仅放行 4 类与 `scripts/video-frames.py` 一致的独立容器：
- `mov`：`bytes[4..8]` 为 `ftyp` / `styp` / `moov` / `mdat` / `wide` / `free` / `skip`（覆盖 MP4 / MOV / M4A / DASH fMP4）
- `matroska`：前 4 字节 `1a 45 df a3`（MKV / WebM）
- `avi`：`RIFF....AVI `
- `m4v`：前 4 字节 `00 00 01 b0` 或 `00 00 01 b5`

任何不匹配的文件（含伪装成 `.mp4` 的 HLS `.m3u8` / concat 文本）直接返回 `{ kind: "failed", reason: "unsupported_container" }`，**根本不启动 `ffprobe` / `ffmpeg`**。

#### 步骤 B：隔离 `ffprobe` 检测音轨存在性与时长
- 参数由纯函数 `buildVideoAudioProbeArgs(inputPath, format)` 构造：
  ```
  -v error -f <format> -protocol_whitelist file,pipe [-enable_drefs 0 -use_absolute_path 0 (仅 mov)]
  -select_streams a:0 -show_entries stream=codec_type:format=duration -of json <inputPath>
  ```
- 若 `streams` 为空 → 立即返回 `{ kind: "no_audio" }`（静音视频/动图型 MP4 零 `ffmpeg`、零 ASR 开销）。

#### 步骤 C：隔离 `ffmpeg` 提取有界 MP3 片段
- 帧边界余量处理（防 LAME 36ms padding 触发 `src/asr.ts` 严格 `too_long`）：
  - `requestedMax = clamp(Math.floor(maxSeconds), 15, 300)`
  - `extractSeconds = Math.min(requestedMax, 298)`（当用户配置 300s 时实际切 298s，确保加上 MP3 padding 后 ≤ 298.1s ≤ 300s，同时满足 `src/asr.ts` 与 DashScope 300s 硬上限）
  - `asrMaxSeconds = Math.min(300, extractSeconds + 2)`（例如默认 `180` → `extractSeconds = 180`、`asrMaxSeconds = 182`，完全消除 off-by-36ms 误拒）
- 参数由纯函数 `buildVideoAudioExtractArgs(inputPath, outputPath, format, extractSeconds)` 构造：
  ```
  -nostdin -hide_banner -loglevel error
  -f <format> -protocol_whitelist file,pipe [-enable_drefs 0 -use_absolute_path 0 (仅 mov)]
  -i <inputPath>
  -vn -sn -dn -map 0:a:0 -t <extractSeconds>
  -ac 1 -ar 16000 -acodec libmp3lame -b:a 64k -fs 6M
  -y <outputPath>
  ```
- 输出写入当前 `video` 调用专属 `tmp` 目录（`audio-extract.mp3`），读入内存后检查 `0 < bytes.byteLength <= MAX_INLINE_AUDIO_BYTES`，立即 `rmSync` 清理临时音频文件（外层 `finally` 仍有兜底）。
- 180s 64kbps 单声道 MP3 体积仅约 `1.44 MiB`（298s 约 `2.38 MiB`），远低于 `MAX_INLINE_AUDIO_BYTES = 7 MiB`，进入 `src/asr.ts` 后只需极速 `ffprobe` 校验即可直传，无二次转码开销。

#### 步骤 D：B 站 DASH 音轨拉取（经 `BiliClient` 统一预算/风控/buvid3）
1. 在 `src/external/bili-client.ts` 的白名单端点 `BiliEndpoint` 中新增 `"playurl"`（`/x/player/playurl?bvid=...&cid=...&fnval=16`），并提供类型化方法 `playurlAudio(bvid, cid, signal)`，返回 `{ tracks: BiliPlayurlAudioTrack[]; timelengthMs?: number }`（原始 JSON 不出客户端，共享全站 `video.dailyBudget` 预算、同端点间隔、`-412/-352` 风控熔断与 `buvid3` Cookie）。`src/media/video-audio.ts` 经回调 `fetchPlayurlAudio` 消费它，保持零反向依赖 `bili-client.ts`、严守 `tsconfig.json` strict 闭包。
2. 若 `tracks` 为空（如老的非 DASH 视频）→ 返回 `{ kind: "no_audio" }`（优雅跳过）。
3. 将 `tracks` 按 `bandwidth` 升序排列，收集 `[baseUrl, ...backupUrls]` 去重，过滤仅保留满足 `isAllowedBiliAudioUrl`（`https:` + 标准 443 + 白名单域名）的候选 URL，最多尝试 2 个（每次落盘用独立文件名 `bili-audio-<idx>.m4a` 并在 `finally` 清理）。
4. **长视频前缀下载优化（Range 206 + 解码回退）**：
   - `BILI_AUDIO_MAX_BYTES = 16 * 1024 * 1024`（16 MiB 绝对封顶；无论服务端返回 `206` 还是忽略 `Range` 返回 `200`，均受 `Content-Length` 预检与流式 `boundedCounter(16 MiB)` 双重封顶，整轨超 16 MiB 时安全失败并优雅降级）。
   - 若 `durationSeconds > extractSeconds + 15` 且 `bandwidth > 0` 且预估整轨体积 `(bandwidth / 8) * durationSeconds > 6 MiB`，则计算 `prefixBytes = clamp(ceil((bandwidth / 8) * (extractSeconds + 30) * 1.5) + 512 KiB, 2 MiB, 16 MiB)` 并附加 `Range: bytes=0-${prefixBytes - 1}`（允许 `200`/`206`；收到 `416` 时不带 `Range` 重试一次）。
   - 若某次 `206` 前缀分片因容器边界问题导致本地 `ffprobe`/`ffmpeg` 提取失败，则不带 `Range` 回退整轨下载（仍受 `16 MiB` 封顶）再提取一次；仍失败或超限则优雅降级为跳过音轨。
   - 短/中视频（≤ 6 MiB，覆盖 64kbps 下约 12 分钟以内全部视频）直接整轨下载，零部分文件边界风险。
   - 下载落盘后直接复用步骤 A–C 提取有界 MP3，随后删除临时音轨文件。

#### 步骤 E：调用统一 `asrClient.transcribeAudio` 与覆盖范围计算
- 调用：
  ```ts
  const res = await asrClient.transcribeAudio(
    {
      bytes: mp3Bytes,
      formatHint: "mp3",
      maxSeconds: asrMaxSeconds,
      maxChars: VIDEO_AUDIO_MAX_CHARS, // 2400
      timeoutMs: VIDEO_ASR_REQUEST_TIMEOUT_MS, // 30_000
    },
    audioSignal,
  );
  ```
- 对返回文本再次防御性执行 `sanitizeExternalText(res.text, { maxLen: VIDEO_AUDIO_MAX_CHARS }).replace(/\s+/g, " ").trim()`；若 `res.empty` 或清洗后为空串，返回 `{ kind: "empty" }`。
- 覆盖范围判定（消除 +2s 误判与 MP3 padding 溢出显示）：
  ```ts
  const sourceDuration = positiveNumber(knownDurationSeconds) ?? positiveNumber(probedDurationSeconds);
  const truncated = sourceDuration !== undefined && sourceDuration > extractSeconds + 0.5;
  const rawCovered = positiveNumber(res.durationSeconds)
    ?? (sourceDuration !== undefined ? Math.min(sourceDuration, extractSeconds) : extractSeconds);
  const coveredSeconds = sourceDuration !== undefined
    ? Math.min(rawCovered, sourceDuration, extractSeconds)
    : Math.min(rawCovered, extractSeconds);
  ```
  验证边界：180s 视频配 `maxSeconds=180`（`extractSeconds=180`）→ `truncated=false`、`完整 3:00`；182s 视频 → `truncated=true`、`仅前 3:00，共 3:02`；300s 视频配 `maxSeconds=300`（`extractSeconds=298`）→ `truncated=true`、`仅前 4:58，共 5:00`（绝不误标为「完整」）。

---

## 5. `src/tools/video/tool.ts` 并行编排与文案设计

### 5.1 并行与取消不变量
- 两个分支（QQ 群视频 / B 站 `watch`）均构造独立的 `audioAbort = new AbortController()`，与 `AbortSignal.timeout(VIDEO_AUDIO_BUDGET_MS)`（`35_000ms`）及调用方 `context.abortSignal` 合并为 `audioSignal`。
- **QQ 群视频**：`downloadVideo` 完成后，视觉任务（`extractVideoFrames` → `describeVideoFrames`）与音频任务（`transcribeVideoAudio`）**并行启动**；任一分支提前抛错或进入 `finally` 时立刻 `audioAbort.abort()`，确保绝不遗留孤儿 `ffmpeg` 子进程或后台 HTTP 请求。
- **B 站 `watch`**：`client.view(bv)` 返回 `cid` 后，音频任务立刻启动，与 `fetchDanmaku` → `extractVideoFrames` → `describeVideoFrames` + `hotReplies` **全程并行**；同样在 `finally` 中 `audioAbort.abort()`。
- **错误与取消区分**：
  - 调用方 `signal?.aborted` 为真时，`AbortError` 原样上抛，不降级吞错。
  - 仅音频内部预算超时或下载/转码/ASR 失败时，打一行脱敏告警 `console.warn("[鱼缸] 视频音轨识别跳过:", reason)`（绝不打印 URL 或凭据），音频结果降级为省略，主流程照常返回画面/元信息。

### 5.2 工具文案（`src/tools/video/messages.json` & `TOOL.md`）

新增 4 条工具专属文案（放入 `src/tools/video/messages.json`，与 `prompt/messages.md` 零重名，全部在 `src/tools/video/tool.ts` 引用，零 dead-copy）：
- `video_qq_header_with_audio`：`"群视频《{{name}}》· 时长 {{duration}} · 画面抽样前 {{covered}} · 音轨转写（{{audioScope}}）"`
- `video_audio_header`：`"音轨转写（{{scope}}）："`
- `video_audio_scope_full`：`"完整 {{covered}}"`
- `video_audio_scope_partial`：`"仅前 {{covered}}，共 {{duration}}"`

渲染规则：
- **QQ 群视频**：
  - 拿到非空音轨转写时：标题改用 `video_qq_header_with_audio`，画面段后紧接 `video_audio_header` + 转写正文。
  - 未拿到音轨转写（关闭、静音、纯音乐、失败/超时）时：保持原 `video_qq_header`（「只有关键画面，没有声音或完整台词」），诚实无误导。
- **B 站 `watch`**：
  - 拿到非空音轨转写时：在 `framesText` 后、`comments` 前插入 `\n${video_audio_header}\n${audio.text}`。
  - 未拿到时：输出格式与改动前完全一致（零回退）。
- **`src/tools/video/TOOL.md`**：更新工具描述与「拿到的是什么、不是什么」，明确说明开启语音识别且视频含人声时附带音轨转写（长视频仅转写开头片段并标明范围），无音轨段或被截断时仍须照实说、不得编造未听到的后半段。

---

## 6. 风险、边界与测试策略

| 风险 / 边界 | 缓解措施 | 验证用例 |
| --- | --- | --- |
| B 站 `playurl` 返回恶意/私网/非标端口 URL | `isAllowedBiliAudioUrl` 域名+协议+443 白名单 + `downloadBiliAudioToFile` DNS 固定 + `BlockList` + ≤3 跳每跳重验 | `test/video-download.test.ts` & `test/video-audio.test.ts` |
| 伪装容器（HLS `.m3u8` 改名 `.mp4`）喂给 `ffmpeg` | 读取前 16 字节做独立容器魔数白名单，拒收即不启 `ffmpeg`；且显式 `-f <format>` + `-protocol_whitelist file,pipe` | `test/video-audio.test.ts`（含非 MOV 容器不传 MOV 私有选项断言） |
| MP3 LAME padding 导致 `-t 180` 产出 `180.07s` 撞 `src/asr.ts` `too_long` | `extractSeconds = min(maxSeconds, 298)`、`asrMaxSeconds = min(300, extractSeconds + 2)` | `test/video-audio.test.ts` 边界测试（180s & 300s）+ 真实 `ffmpeg` 合成文件冒烟 |
| 音频卡慢拖垮 `video` 90s 工具超时 | 音频与抽帧/视觉并行 + 独立 35s 音频预算 + `finally` 立即 `audioAbort.abort()` | `test/video-share.test.ts` 超时降级与 `AbortError` 上抛测试 |
| 口播文本夹带恶意 URL 或 bidi 控制符 | `sanitizeExternalText` 双重清洗；`video` 工具跳过 `withSeenLinkHarvest` | `test/video-share.test.ts` 回归断言口播 URL 不进 `seen-links` |
| 线上兼容（未配 `models.asr` 或关 `video.audioEnabled`） | 零网络请求、零 `ffmpeg`、输出退回原样 | `test/video-share.test.ts` & `test/fish-config-schema.test.ts` |
