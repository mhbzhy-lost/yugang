# 统一 ASR 底座与 QQ 语音自动转写设计文档

**日期**：2026-12-17
**状态**：已通过阶段①独立计划评审并修订
**范围**：本期（Phase 1）交付统一 ASR 底座与 QQ 入站语音自动转写全链路；B 站 / QQ 视频音轨识别（Phase 2）复用本底座 `AsrClient.transcribeAudio()`，不在本期修改 `src/tools/video/` 与 `scripts/video-frames.py`。

---

## 1. 目标与背景

目前鱼缸全仓没有任何语音识别（ASR）能力：
- QQ 入站 `seg.type === "record"` 在 `src/qq/onebot.ts` 的 `parseEvent()` 中被完全忽略，纯语音消息被同步丢弃，带字/引用/合集里的语音段直接丢失。
- B 站 / QQ 视频目前仅抽取画面帧交视觉模型描述，无音轨识别。
- 微信侧已有平台服务端转写先例（`ChannelMessage.voiceTranscript` 与 `[语音] <文字>`），平台无关层（`prompt-guard`、`lore`、`slang/prematch`）已对 `[语音]` 占位符放行。

本期目标：
1. 建立与平台解耦的统一 ASR 底座（`models.asr` 配置角色 + `src/asr.ts`），首选适配 Token Plan 的 `qwen-audio-3.0-asr-flash`（OpenAI 兼容 `/chat/completions` + `input_audio` Base64 Data URI），天然兼容所有支持同等协议的百炼 / DashScope / 兼容端点，并预留 `maxSeconds` / `maxChars` 供后续视频音轨识别复用。
2. 接入 QQ（OneBot v11 / NapCat）群聊与私聊入站语音自动转写：收到 `record` 段后经 NapCat `get_record` 取回并转写为 `[语音] <文字>`，同步填入 `voiceTranscript`，对 `engage-planner`、主鱼、原话簿（`chatlog`）、长期记忆、引用回复与合并转发透明生效。

---

## 2. 架构与关键决策

### 2.1 模型与凭据配置：`models.asr`（全局独占）

遵循 AGENTS.md 第 4 节“模型选择唯一入口”：不新增任何模型选择环境变量，在 `config/models.json` 的 `models` 中新增全局独占可选角色 `asr`（与 `embedding` 同级）：

```json
{
  "models": {
    "asr": {
      "provider": "qwen-token-plan-cn",
      "model": "qwen-audio-3.0-asr-flash",
      "language": "zh",
      "enableItn": true
    }
  }
}
```

规则与约束：
- **可选与显式禁用**：`models.asr` 省略或写 `null` 均表示未配置（不阻断启动，入站语音自动降级为 `[语音]`）。`ModelsFile["models"]` 的基础映射类型显式改为 `Partial<Record<Exclude<ModelRole, "planner" | "asr">, RoleRef>>`，与 `asr?: AsrRoleRef | null` 交叉零冲突。
- **provider 校验**：与 `embedding` 一致，调用 `validateProviderConfigShape(provider, providerId, { requireModels: false })`——不要求把纯 ASR 模型写进对话 `models[]` 数组；但 `provider` 必须存在于 `providers` 且有非空 `baseUrl`；透传可选 `proxy`。
- **可选扩展字段**：
  - `language?: string`：可选语种提示（trim 后 1..16 非空白字符；省略时由模型自动语种识别，兼容中英日混读）。
  - `enableItn?: boolean`：是否开启逆文本标准化，默认 `true`，并透传至上游请求体 `asr_options.enable_itn`。
- **凭据安全**：从 `config/auth.json` 读取 `auth[provider]` 的 `{ type: "api_key", key }`；缺失时 `apiKey = ""` 不阻断启动（启动打一条不含明文的告警日志），`voiceAsrEnabled` 判定需 `Boolean(modelSelection.asr?.apiKey)`，缺 key 时入站直接跳过拉取与下载（零网络浪费）；直接调用 `AsrClient.transcribeAudio()` 抛 `AsrUnavailableError("no_key")`。严禁在日志、错误或配置回执中吐明文。
- **全局独占**：`models.byGroup` 禁止写 `asr`（与 `embedding` 同口径，写进来启动报错并指引写到 `models.asr`）。
- **`config` 工具展示**：`models_list` / `read` 中以只读方式展示 `asr=<provider>/<model>`（或 `asr=off` / `asr=(未配置)`），`models_switch` / `models_clear` / `models_disable` 保持只管 `GROUP_ROLES`。

### 2.2 热配置：`fish.config.json` 的 `asr` 块

为了支持主人私聊随时热关/热开语音识别或调时长上限，在 `fish.config.json` 新增受控热配置对象 `asr`（严格履行 AGENTS.md 四处必同步）：

```json
{
  "asr": {
    "enabled": true,
    "maxSeconds": 60
  }
}
```

- `enabled`：布尔，缺省 `true`（与 `models.asr` 及有效 `apiKey` 共同构成门控）。
- `maxSeconds`：整数 `5..300`，缺省 `60`（单条语音允许识别的最大秒数，超出严格拒收 `too_long`）。
- **凭据防呆**：对象内若出现 `apiKey` / `key` / `token` / `access` / `refresh` / `secret` 等凭据键（不区分大小写），整块拒绝、不落盘（同 `drawRemote` / `slang`）。
- **热生效**：修改后下一条入站语音立即生效，无需重启。

### 2.3 统一 ASR 底座：`src/asr.ts`

设计面向任意音频字节流的窄接口，同时服务本期 QQ 语音与后续 B 站/QQ 视频音轨：

```ts
export type AsrAudioFormat = "wav" | "mp3" | "m4a" | "ogg" | "flac" | "aac";

export interface AsrTranscribeInput {
  bytes: Uint8Array;
  /** 可选格式提示（魔数识别优先，魔数无法识别时仅作辅助）。 */
  formatHint?: string;
  /** 允许识别的最大时长（秒），默认 60；超出严格拒绝（reason: "too_long"）。 */
  maxSeconds?: number;
  /** 清洗后的最大输出码点数，默认 500（视频音轨调用方可传入更大值如 4000）。 */
  maxChars?: number;
  /** 覆盖默认语种提示。 */
  language?: string;
}

export interface AsrTranscribeResult {
  text: string;
  empty: boolean;
  format: AsrAudioFormat;
  durationSeconds?: number;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}
```

> **安全红线**：遵循 AGENTS.md 第 3 节“一切外部不可信文本绝不拼进 system prompt”，ASR 接口**不接受**外部 `contextPrompt` 注入 `system` role，请求仅发送单条 `user` `input_audio` 消息。

核心流程：
1. **魔数识别与音频规范化（`normalizeAudioForAsr`）**：
   - 魔数检测：`RIFF....WAVE`（`wav`）、`ID3` / MPEG sync `0xFF 0xE0`（`mp3`）、`OggS`（`ogg`）、`fLaC`（`flac`）、ISO BMFF `ftyp`（`m4a`）、`#!AMR`（`amr`）、`#!SILK_V3` / `\x02#!SILK_V3`（`silk`）。
   - **字节硬上限**：输入原始音频超 `12 MiB` 直接抛 `AsrUnavailableError("too_large")`；准备 Base64 编码的规范化音频超 `7 MiB`（≈9.3 MiB Base64，安全低于 10 MiB 网关上限）直接拒绝或压缩。
   - **原生 SILK 快速失败**：若魔数为 `silk`（表示协议端未转码），直接抛 `AsrUnavailableError("unsupported_format")`，绝不挂起。
   - **严格时长校验（无绕过、不静默截断）**：
     - 标准 `wav`（体积 ≤ `7 MiB`）：先用纯 JS `wavDurationSeconds` 解析 `fmt`/`data` 计算时长；若能解出且 `<= maxSeconds` 直接零转码透传；若 `> maxSeconds` 立即抛 `AsrUnavailableError("too_long")`；若畸形算不出时长则走 `ffprobe`/转码校验。
     - `mp3`（体积 ≤ `7 MiB`）：先调用隔离 `ffprobe` 探测精确时长；若 `<= maxSeconds` 直接零转码透传；若 `> maxSeconds` 立即抛 `too_long`；若 `ffprobe` 无法解析出有效时长（如裸流），转入 `ffmpeg` 转 WAV 路径以实测输出 WAV 时长（杜绝时长绕过）。
     - 其余格式（`amr` / `ogg` / `m4a` / `flac` / `aac` / 超体积 `wav`）：先用隔离 `ffprobe` 检查时长（明确超 `maxSeconds` 直接抛 `too_long`），再调用隔离 `ffmpeg` 转为 16kHz 单声道 16-bit PCM WAV（**不使用 `-t` 静默截断**，使用 `-fs 20M` 防止磁盘写爆），转码完成后用 `wavDurationSeconds` 再次核验输出时长，超 `maxSeconds` 抛 `too_long`；若 WAV 体积超 `7 MiB` 再转 64kbps MP3（仍超 `7 MiB` 抛 `too_large`）。
   - **FFmpeg / FFprobe 安全隔离**：
     - 全部通过 `spawnCapture` 传参数组（禁用 shell），受合并后的 `AbortSignal` 与超时（15s）控制；
     - 强制传入 `-protocol_whitelist file,pipe`，对容器格式传入 `-enable_drefs 0 -use_absolute_path 0`（对齐 `scripts/video-frames.py:47-49`，禁止音频文件内嵌外部 URL/本地路径引用或 HLS 播放列表）；
     - 独立 `mkdtempSync(join(tmpdir(), "yg-asr-"))` 目录，在 `finally` 块强制 `rmSync(tmp, { recursive: true, force: true })`。
2. **协议调用（OpenAI 兼容 `chat/completions`）**：
   - URL：`baseUrl.replace(/\/+$/, "")`，若不以 `/chat/completions` 结尾则追加 `/chat/completions`。
   - Body：
     ```json
     {
       "model": "<config.modelId>",
       "messages": [
         {
           "role": "user",
           "content": [
             {
               "type": "input_audio",
               "input_audio": {
                 "data": "data:audio/<mime>;base64,<base64>",
                 "format": "<format>"
               }
             }
           ]
         }
       ],
       "stream": false,
       "asr_options": {
         "enable_itn": true
       }
     }
     ```
     `asr_options.enable_itn` 严格取自 `config.enableItn`（支持 `false`）；若指定 `language`（入参优先、配置兜底）则写入 `asr_options.language`。
   - 代理：`config.proxy` 非空时复用 `createProxyFetch(config.proxy)`（同 `src/slang/embed.ts`）。
   - 超时与封顶：单次请求默认超时 `20_000ms`（与外部 `AbortSignal` 合并），响应体经 `readBodyCapped(res, 2 * 1024 * 1024, { signal })` 封顶读取。
   - 并发信号量：客户端内部限制最大并发 `3`（可注入），排队期间响应 `AbortSignal` 立即退出。
   - 错误脱敏：所有错误响应体经过 `redactSecrets` → `sanitizeExternalText` → `redactSecrets` 双遍清洗，绝不泄露 `apiKey`。
3. **输出清洗**：
   - 从 `choices[0].message.content` 提取文本（兼容纯字符串与 `{ type: "text", text }[]` 数组形态）。
   - 经 `sanitizeExternalText(raw, { maxLen: maxChars })` 去除控制符、零宽/bidi 字符并按码点截断；结果再 `.replace(/\s+/g, " ").trim()`，空串标记 `empty: true`。

### 2.4 QQ 入站语音全链路改造

#### A. 同步解析（`src/qq/onebot.ts` `parseEvent` + `src/qq/types.ts`）
- `IncomingMessage` 新增两个可选字段：
  - `recordSegments?: OneBotSegment[]`（临时字段，异步水合后清空，同 `videoSegments`）
  - `voiceTranscript?: string`（与 `ChannelMessage.voiceTranscript` 对齐，`toChannelMessage` 通过 `...rest` 无损透传）
- `parseEvent` 增加 `seg.type === "record"` 分支：
  - `text += \` [语音#${recordSegments.length}] \``；
  - `recordSegments.push(seg)`。
- 纯语音消息包含 `[语音#0]`，不会在 `parseEvent` 末尾被当成空消息丢弃，也不会被 `mediaOnlyOf` 误判为纯图片/GIF。

#### B. 每会话入站串行水合与端到端超时预算（防跨轮乱序）
- **解决跨轮乱序**：在 `OneBot.#onFrame` 中完成同步 `parseEvent` 与 `arrivalSeq` 分配后，将后续异步水合与 `for (const h of this.#handlers) h(parsed)` 投递放入**按 `parsed.chatKey` 分桶的串行 Promise 尾链**（`#chatHydrationQueue = new Map<string, Promise<void>>()`）：
  - 同一群 / 同一私聊内，若慢语音（`arrivalSeq = 1`）先到、快文字（`arrivalSeq = 2`）后到，第 2 条帧在水合链上等待第 1 条完成（或超时降级）后再按原序投递给下游，彻底杜绝跨轮乱序；
  - 不同群 / 私聊互不阻塞；
  - 每条消息的水合均包裹错误兜底并在 `finally` 释放空尾链，单条异常绝不影响后续帧。
- **端到端总预算超时**：单条语音识别受统一总预算 `VOICE_TRANSCRIBE_BUDGET_MS = 15_000`（`AbortSignal.timeout(15_000)`）约束，透传给 `get_record`、安全 URL 下载、转码与上游 ASR 调用；其中 `get_record(wav)` 单次上限 `6_000ms`，失败且总预算未耗尽时再试 `get_record(mp3)`（上限 `6_000ms`），确保单条语音绝不长时间阻塞同会话水合链。

#### C. 音频安全拉取（SSRF 防护）与缓存去重
- `OneBotOptions` 新增可选注入：
  ```ts
  transcribeVoice?: (audio: { bytes: Uint8Array; formatHint?: string }, signal?: AbortSignal) => Promise<{ ok: true; text: string; empty: boolean } | { ok: false; reason: string }>;
  voiceAsrEnabled?: () => boolean;
  downloadRecordUrl?: (url: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array | null>;
  ```
- **安全门控**：
  - 将 `const allowMedia = this.#shouldDownloadMedia?.(frame) ?? true;` 上提至 `#onFrame` 中 `forwardIds` 循环之前，统一覆盖直发合集、引用回复、主消息图片与语音。
  - 未通过 `allowMedia` 或 `!voiceAsrEnabled?.()` 或未注入 `transcribeVoice` 时：零 `get_record` 调用、零 URL 下载、零 ASR 调用，直接替换 `[语音#i]` 为 `[语音]`。
- **SSRF 防护（复用 `src/media/video-download.ts` 安全边界）**：
  - 在 `src/media/video-download.ts` 抽出并导出共享函数 `downloadQqMediaBytes(raw, maxBytes, signal)`，复用现有的 `ALLOWED_QQ_VIDEO_DOMAINS`（`qq.com` / `qq.com.cn` / `qpic.cn` / `gtimg.com`）域名白名单 + `lookup(..., { all: true })` DNS 校验 + `BlockList` 拦截全部私网/环回/保留 IPv4 & IPv6 + IP 直连防 DNS 重绑定 + 最多 3 跳每跳重验 + 流式字节封顶。
  - `#fetchRecordAudio(seg, budgetSignal)` 流程：
    1. 优先调 `this.call("get_record", { file, out_format: "wav" }, stepSignal)` → 失败回退 `out_format: "mp3"`；
    2. 提取 `data.base64`（先按字符长度预检 `Math.ceil(b64.length * 3 / 4) <= 12 MiB` 防 OOM）→ 否则若 `data.url` 为 `http:`/`https:` 走 `downloadQqMediaBytes`；
    3. 失败回退 `seg.data.url`（同样走 `downloadQqMediaBytes`）；
    4. **严禁读取 `data.file` 本地路径**，防止协议层路径遍历。
- **TTL + In-Flight 双重缓存**：
  - `#voiceTranscriptCache`（TTL 30 分钟，上限 200 条）缓存已成功转写的非空文本；
  - `#voiceTranscriptInFlight`（`Map<string, Promise<string | null>>`）合并同一 `cacheKey`（`file || url`）的并发在途请求，完成后在 `finally` 清理。
  - 同一语音刚发出瞬间被群友引用回复时，零重复 `get_record` / ASR 调用！
- **主消息、引用回复与合并转发全覆盖**：
  - **主消息**：最多转写前 `2` 个 `record` 段，成功非空替换 `[语音#i]` → `[语音] ${text}` 并写入 `parsed.voiceTranscript = transcripts.join(" ")`；失败/静音/超限降级 `[语音]`；清空 `recordSegments`。
  - **引用回复（`quoted`）**：在 `quotedMessage` 中提取首个 `record` 段，受 `allowMedia && isVoiceAsrActive()` 门控调用同一缓存转写；结果拼装顺序为 `[cardToken, quotedVoiceToken, quotedText].filter(Boolean).join(" ")`，其中 `quotedVoiceToken` 对转写文本限制 ≤ 200 码点并始终保留 `[语音]` 前缀，`quotedText` 保持原有 200 字截断。
  - **合并转发（`forward`）**：`#expandForward(id, msg, allowVoice)` 显式接收 `allowVoice: boolean`，对 `seg.type === "record"` 最多转写前 `2` 条（与 `subImages < 2` 对称），超出或关闭时写 `[语音]`，不再退化为 `[不支持的消息]`。三处调用点全部接线：`#onFrame` 直发合集（`allowMedia && active`）、`#onFrame` 引用合集（`allowMedia && active`）、`expandForwardAttachmentById`（默认 `active`，支持显式入参）。

#### D. 下游全链路与防注入不变量
- **防提示词注入**：
  - `src/asr.ts` 输出先过 `sanitizeExternalText`；
  - 进入 `msg.text` / `quoted.text` / `forward.children[].text` 后，在 `src/channel/model-input.ts`（`158-163`、`229`、`260`）统一再过 `neutralizeSpoofedHostTags` + `detectPromptInjection`；
  - `[语音]` 已在 `src/channel/prompt-guard.ts:17` 合法占位白名单中，不会被误中和。
- **命令闸防误触**：转写文本始终带有 `[语音] ` 前缀，不会误触发 `/restart` / `/draw` 等 `/` 机械指令。
- **全链路透明可见**：`normalizeInbound` 中原话簿（`chatlog`）、长期记忆（`rawMemoryText`）、背景流水（`recent`）、`engage-planner` 与主鱼模型输入全部自动看见 `[语音] <转写文本>`。

### 2.5 Phase 2（后续视频音轨）预留契约

本期不修改 `src/tools/video/` 或 `scripts/video-frames.py`，但以下接口已为 Phase 2 就绪：
- `AsrClient.transcribeAudio({ bytes, formatHint, maxSeconds, maxChars, language })` 可直接接收视频抽取出来的音频流（M4A / MP3 / WAV），支持传入更大 `maxChars`（如 4000）与分段调用。
- `modelSelection.asr` 与 `asrClient` 位于 `src/app/state.ts` 顶层，后续直接经 `ToolPackageDeps` 透传给 `video` 工具即可。

---

## 3. 安全与稳定性红线

1. **凭据零泄露**：`apiKey` 仅驻留 `AsrModelConfig` 内存，不写 `fish.config.json`、不进 prompt/log/transcript；所有上游错误经 `redactSecrets` + `sanitizeExternalText` 双遍清洗；缺 key 时 `voiceAsrEnabled` 直接为 `false`，零网络请求。
2. **SSRF 与路径遍历双防线**：忽略 `get_record` 返回的本地路径 `data.file`；所有 QQ 音频 URL 下载强制走 `downloadQqMediaBytes`（QQ 域名白名单 + DNS 校验 + 私网/保留 IP 封禁 + IP 固定直连）；`ffmpeg`/`ffprobe` 强制 `-protocol_whitelist file,pipe -enable_drefs 0 -use_absolute_path 0`。
3. **绝不把外部文本拼进 `system` prompt**：ASR 请求不传 `system` 消息。
4. **严格时序与有界耗时**：同 `chatKey` 入站水合串行消除跨轮乱序，单条语音硬上限 `15s` 总预算，失败/超长/原生 SILK 统一安全降级为 `[语音]`。
5. **未授权零调用**：非白名单群、非主人私聊的语音消息在 `allowMedia` 闸前拦截，不调 `get_record`、不消耗 ASR 额度。
6. **临时文件零泄漏**：`ffmpeg` 归一化临时目录在 `finally` 块强制清理。
