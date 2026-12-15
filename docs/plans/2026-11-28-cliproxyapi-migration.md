# CLIProxyAPI 接入与 OAuth 兼容层退役实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 移除鱼缸自维护的 Antigravity / Gemini Code Assist / Codex OAuth 兼容层，接入 `@earendil-works/pi-ai` 标准协议与纯 API Key 远程生图通道，并在 `compose.yaml` 中加入 `cliproxyapi` sidecar 服务。

**Architecture:** 将所有订阅 OAuth 登录、token 刷新、客户端指纹与私有协议转换全部下沉到 `compose.yaml` 内的独立 `cliproxyapi` sidecar（内网 `http://cliproxyapi:8317`）；鱼缸自身只通过 `@earendil-works/pi-ai` 内置的四大标准协议（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`）和标准 HTTP 图片接口（OpenAI Images API / Gemini Generative Language API）消费静态 API Key。任务按依赖逆序排列（先剪枝 `quota` 与 `draw_remote` 对 `src/auth/` 与 `google-code-assist.ts` 的引用，再改造模型层并删尽旧模块，最后落地容器 sidecar 与模板文档），保证每个 commit 后全量 `npm test` 均绿。

**Tech Stack:** Node.js >= 22 (ESM TypeScript), `@earendil-works/pi-ai` 1.5.2, `@earendil-works/pi-durable` 1.5.2, `node:test`, Docker Compose (`eceasy/cli-proxy-api:v8.1.7`).

**Spec:** 本会话已确认的三项架构裁定（无独立 spec 文件，决策收敛于此）：
1. 彻底清零鱼缸侧 OAuth（删除 `src/auth/`、`src/model/google-code-assist.ts`、`scripts/login.ts`）；`draw_remote` 的 `gemini` 通道改走标准 Gemini API，`gpt` 通道改走标准 OpenAI Images API，四通道统一纯 API Key。
2. `npm run quota` 移除 Antigravity 与 Codex OAuth 查询分支，仅保留 DeepSeek 与 ZAI（订阅额度交由 CLIProxyAPI 侧查看）。
3. CLIProxyAPI 作为独立 sidecar 服务收进 `compose.yaml`（容器内网 `http://cliproxyapi:8317`，不发布宿主端口，数据挂 `./var/cliproxyapi:/data`）。

## Global Constraints

- 运行时零新增 npm 依赖；全部修改在 Node >= 22 + 现有 `@earendil-works/pi-ai` 1.5.2 内完成。
- 遵守 `AGENTS.md` 硬约束：模型可见提示词/工具说明只写 `prompt/` 与 `TOOL.md`；任何模板（`config/*.example.*`、`fish.config.example`、`.env.example`）严禁出现真实密钥；`npm test` 与 `npm run prompts` 必须全绿。
- Git 命令优先使用 `git1`（不可用时回退 `git`）；提交信息遵守 `type(scope): 中文祈使句`，禁止 AI 署名。
- 四个标准协议的 `baseUrl` 规则严格对齐 `harness-config` 与 `@earendil-works/pi-ai` 实现：
  - `openai-completions`: `http://cliproxyapi:8317/v1`（官方缺省 `https://api.openai.com/v1`）
  - `openai-responses`: `http://cliproxyapi:8317/v1`（官方缺省 `https://api.openai.com/v1`）
  - `anthropic-messages`: `http://cliproxyapi:8317`（**不带 `/v1`**；官方缺省 `https://api.anthropic.com`）
  - `google-generative-ai`: `http://cliproxyapi:8317/v1beta`（**必须带 `/v1beta`**；官方缺省 `https://generativelanguage.googleapis.com/v1beta`）
- `DRAW_REMOTE_PROVIDER_IDS` 映射定版：`gpt -> "cliproxyapi-codex"`、`wan -> "qwen-token-plan-cn"`、`qwen -> "qwen-token-plan-cn"`、`gemini -> "cliproxyapi-gemini"`。
- `compose.yaml` 遵循本仓既有容器规范：固定镜像 `@sha256:` digest、零 named volume（数据 bind mount `./var/cliproxyapi:/data`）、`user: "501:501"`、`TZ: Asia/Shanghai`、`NO_PROXY` 包含 `cliproxyapi`。

## Review Focus

1. **所有四大协议缺省 `baseUrl` 必须非空**：`@earendil-works/pi-ai` 在 `anthropic-messages.js` 与 `openai-completions.js:561` 内均直接调用 `model.baseUrl.includes(...)`，空字符串或 `undefined` 会崩溃或导致 `providerProxyHosts` 漏配；`buildProvider` 必须对四大协议统一补齐非空官方默认串，并从 `resolvedBaseUrl` 派生 `providerProxyHosts`（Task 3 测试钉死）。
2. **`google-generative-ai` 禁止注入自定义 `options.fetch`**：`@earendil-works/pi-ai/dist/api/google-generative-ai.js:36-38` 对 `options.fetch && options.fetch !== globalThis.fetch` 直接抛 `Custom fetch is not supported by the Google Generative AI adapter`；`models.ts` 对 `google-generative-ai` 绝不得向 `opts.fetch` 传入 `localProxyFetch`（Task 3 测试钉死）。
3. **旧本机 `config/models.json` 残留 `auth: "oauth"` 或退役 `api`**：无论是否缺 API key，都必须在 `config.ts:buildConfig` 与 `models.ts:buildProvider`（先于 `!config.key` 检查）明确抛含迁移指引的报错，不得静默落回或仅报模糊缺 key（Task 3 测试钉死）。
4. **`draw_remote` `gpt` 改图走 `multipart/form-data` 且经 `proxy-fetch.ts` 不丢 boundary**：`src/media/proxy-fetch.ts` 序列化 `FormData` 时必须取出 `new Response(raw).headers.get("content-type")` 并补填 `multipart/form-data; boundary=...`；单图用 `image`、多图用 `image[]`，参考图超 20MB / 非法 `baseUrl` / 缺或纯空白 API Key 均在 `onSubmitted` 前以 `submitted=false` 拦截（Task 2 loopback + 单测钉死）。
5. **`draw_remote` `gemini` 通道 URL 拼装、协议容错与密钥脱敏**：`baseUrl` 经 `new URL` 校验协议并去尾斜杠、模型名剥前导 `models/` 后 `encodeURIComponent`、头走 `x-goog-api-key`、兼容 `inlineData` 与 `inline_data`；上游错误正文回显 `x-goog-api-key` / `AIza...` / `?key=...` / `ya29...` / 静态 key 时必须被 `cleanUpstreamText` 抹除（Task 2 测试钉死）。
6. **`compose.yaml` 的 `NO_PROXY` 漏写 `cliproxyapi`**：`fish` 容器注入了 `HTTP_PROXY: http://host.docker.internal:7897`，若 `NO_PROXY` 未含 `cliproxyapi`，所有发往 `http://cliproxyapi:8317` 的模型与生图请求都会被误绕至宿主机代理失败（Task 4 结构测试钉死）。

---

### Task 1: 精简 `quota` 模块，移除 Antigravity / Codex OAuth 查询分支

**Depends on:** `none`

**Files:**
- Modify: `src/model/quota.ts`
- Modify: `scripts/quota.ts`
- Test: `test/quota.test.ts`

**Interfaces:**
- Consumes: `readCredentialFile`, `ModelsFile`, `ProviderConfig`, `ModelRole` from `src/model/config.ts`; `createProxyFetch` from `src/media/proxy-fetch.ts`.
- Produces: `QuotaKind = "deepseek" | "zai"`, `QuotaStatus = "ok" | "unsupported" | "unconfigured" | "error"`, `queryQuotas(options?: QuotaQueryOptions): Promise<QuotaReport>`, `formatQuotaReport(report: QuotaReport): string`, `redactSecrets(text: string, secrets: string[]): string`（不再导出或依赖任何 OAuth/CodeAssist 符号，供 `src/model/probe.ts` 与 `scripts/quota.ts` 继续消费）。

- [ ] **Step 1: 更新 `test/quota.test.ts` 为纯 API Key 契约（先红）**

移除原 Antigravity / Codex OAuth 查询、刷新锁与 `--no-refresh` 用例；新增/调整断言覆盖：
- `deepseek` 与 `zai-coding-cn` 正常查询、代理透传、脱敏、角色标注与 CLI `--json` 退出码；
- 配置了 `cliproxyapi-codex` / `cliproxyapi-gemini` / `google-antigravity` / `openai-codex` 时，`queryQuotas()` 返回 `status: "unsupported"`（不发任何网络请求，提示订阅额度交由 CLIProxyAPI 侧查看）；
- `auth.json` 中残留 `{ type: "oauth", ... }` 条目或缺失条目时，对 `deepseek` / `zai-coding-cn` 统一返回 `status: "unconfigured"` 与一致文案（`"未配置 API key（config/auth.json 缺该 provider 的有效 key）"`，保证 Task 3 收窄 `readCredentialFile` 返回 `undefined` 后测试仍绿）；
- `redactSecrets` 仍抹除 `Bearer` / `sk-` / 已知密钥。

- [ ] **Step 2: 运行 `test/quota.test.ts` 确认新断言失败**

Run: `node --test test/quota.test.ts`
Expected: FAIL（当前 `quota.ts` 仍把 `google-antigravity` / `openai-codex` 识别为 OAuth 查询器而非 `unsupported`）。

- [ ] **Step 3: 精简 `src/model/quota.ts` 与 `scripts/quota.ts`**

在 `src/model/quota.ts` 中：
- 删除对 `../auth/credentials.ts`、`../auth/google.ts`、`../auth/openai.ts` 与 `./google-code-assist.ts` 的全部导入；
- 收窄 `QuotaKind = "deepseek" | "zai"`、`QuotaStatus = "ok" | "unsupported" | "unconfigured" | "error"`；移除 `STATUS_TEXT.expired`、`QuotaProviderReport` 上仅 OAuth 使用的 `currentTier` / `paidTier` / `projectId` / `accountId` / `credits` / `refreshed` 字段、`QuotaTier` 接口与 `QuotaQueryOptions.noRefresh`；
- `detectKind` 仅识别 `deepseek` 与 `zai`；其余一律返回 `undefined`（`queryProvider` 返回 `status: "unsupported"`，`message: "暂无公开额度查询接口（订阅制渠道请在 CLIProxyAPI 侧查看）"`）；
- 删除 `queryAntigravity`、`queryCodex`、`queryOAuthProvider`、`refreshIfNeeded`、`isExpired`、`foldAntigravityBuckets`、`accountIdFromJwt`、`parseCodexWindow`、`parseTier`、`parseQuotaInfo`；
- `collectSecrets` 仅收集 `api_key` 的 `key`；`queryProvider` 读取 `readCredentialFile` 后，若无有效非空 `api_key`（含缺失、空白或历史 `oauth`），统一返回 `status: "unconfigured"`、`message: "未配置 API key（config/auth.json 缺该 provider 的有效 key）"`，否则调用 `queryDeepSeek` 或 `queryZai`。

在 `scripts/quota.ts` 中：
- 移除 `--no-refresh` 参数解析与帮助文案；更新支持列表为 `deepseek / zai-coding-cn`。

- [ ] **Step 4: 运行全量测试验证通过**

Run: `node --test test/quota.test.ts && npm test`
Expected: PASS（`test/quota.test.ts` 及全仓测试全绿）。

- [ ] **Step 5: 提交 Task 1**

```bash
git1 add src/model/quota.ts scripts/quota.ts test/quota.test.ts
git1 commit -m "refactor(quota): 移除 Antigravity 与 Codex 的 OAuth 额度查询"
```

---

### Task 2: 将 `draw_remote` 的 `gpt` 与 `gemini` 通道切至标准 API 与纯 API Key（含代理 `FormData` 修复）

**Depends on:** `Task 1`（共享 `npm test` 基线，无重叠文件，按序提交保证每步可回滚）

**Files:**
- Modify: `src/media/proxy-fetch.ts`
- Modify: `src/media/gpt-image.ts`
- Modify: `src/media/draw-remote/index.ts`
- Modify: `src/media/draw-remote/gpt.ts`
- Modify: `src/media/draw-remote/gemini.ts`
- Modify: `src/media/draw-remote/types.ts`
- Modify: `src/media/draw-remote/redact.ts`
- Test: `test/draw-remote-media.test.ts`

**Interfaces:**
- Consumes: `readCredentialFile`, `ModelsFile`, `ProviderConfig` from `src/model/config.ts`; `createProxyFetch` from `src/media/proxy-fetch.ts`; `sanitizeExternalText` from `src/external/sanitize.ts`.
- Produces:
  - `src/media/proxy-fetch.ts`: `createProxyFetch` 转发 `FormData` 请求体时保留 `new Response(raw).headers.get("content-type")` 里的 `multipart/form-data; boundary=...`（当调用方未显式设置 `content-type` 时自动补填）。
  - `src/media/gpt-image.ts`:
    - `export interface GptImageInput { mimeType: string; bytes: Buffer }`
    - `export interface GptImageRequest { baseUrl: string; apiKey: string; prompt: string; params?: Record<string, unknown>; images?: readonly GptImageInput[]; mediaRoot: string; timeoutMs?: number; signal?: AbortSignal; onStage?: (event: { stage: "prepare" | "post" | "parse"; ms: number; status?: number; urls?: number }) => void; fetchImpl?: typeof fetch; proxy?: string; onSubmitted?: () => void }`
    - `export async function generateGptImages(request: GptImageRequest): Promise<string[]>`
    - 保留导出 `REMOTE_JSON_MAX_BYTES`, `REMOTE_IMAGE_MAX_BYTES`, `REMOTE_REF_TOTAL_MAX_BYTES`, `readResponseBytes`, `readErrorText`, `extensionOf`（供 `wan.ts` 与 `gemini.ts` 复用）。
  - `src/media/draw-remote/gemini.ts`:
    - `export interface GeminiImageRequest { baseUrl: string; apiKey: string; model: string; prompt: string; images?: readonly DrawRemoteReferenceImage[]; aspectRatio?: DrawRemoteAspectRatio; mediaRoot: string; onSubmitted?: () => void; timeoutMs?: number; signal?: AbortSignal; onStage?: (event: DrawRemoteStageEvent) => void; fetchImpl?: typeof fetch; proxy?: string }`
    - `export async function generateGeminiImage(request: GeminiImageRequest): Promise<string[]>`
    - `export async function runGeminiChannel(request: DrawRemoteChannelRequest): Promise<string[]>`
  - `src/media/draw-remote/index.ts`:
    - `export const DRAW_REMOTE_PROVIDER_IDS = Object.freeze({ gpt: "cliproxyapi-codex", wan: "qwen-token-plan-cn", qwen: "qwen-token-plan-cn", gemini: "cliproxyapi-gemini" })`
    - 保持 `preflightDrawRemote`, `runDrawRemote`, `validateDrawRemoteInput`, `MAX_REFERENCE_IMAGES_BY_PROVIDER` 签名不变。

- [ ] **Step 1: 重写 `test/draw-remote-media.test.ts` 中 `gpt` / `gemini` / `preflight` 与 `proxy-fetch FormData` 测试（先红）**

保留现有 `proxy-fetch`、`wan` / `qwen` 通道测试；新增/替换以下断言：
- **`proxy-fetch` 代理 `FormData` 保活 boundary（loopback）**：启动本地 HTTP 代理与上游回显服务，经 `createProxyFetch(proxyUrl)` 发送 `FormData`（不手设 `content-type`），断言上游收到的 `content-type` 含 `multipart/form-data; boundary=...` 且能完整还原字段与二进制附件。
- **`DRAW_REMOTE_PROVIDER_IDS` 与 `preflightDrawRemote`**：
  - `gpt` 查 `cliproxyapi-codex`，`gemini` 查 `cliproxyapi-gemini`；
  - 四通道统一用 `new URL` 校验 `baseUrl`（仅允许 `http:`/`https:`，拒绝 `http://bad url` 等畸形串），且要求 `auth.json` 存在 `trim()` 非空的 `api_key`（字符串或 `{ key }`）；缺 `baseUrl` / 非法 `baseUrl` / 缺 key / 空白 key / 仅有 `{ type: "oauth" }` / 损坏 `auth.json` 时均抛 `DrawRemoteError(provider, "unconfigured", ..., false)` 且不泄宿主机绝对路径。
- **`gpt` 通道（标准 OpenAI Images API）**：
  - 无参考图：`POST ${baseUrl}/images/generations`，头带 `authorization: Bearer <key>` + `content-type: application/json`，无 `chatgpt-account-id` / `originator` / `x-codex-image-turn-id`，请求体 JSON 为 `{ model, prompt }`（不编造 `size`/`quality`/`background`），解析 `data[].b64_json` 落盘 `gen/*.<ext>`；
  - 带参考图：`POST ${baseUrl}/images/edits`，头带 `authorization: Bearer <key>` 且**不手工设 `content-type: application/json`**，请求体为 `FormData`（含 `model`、`prompt`，1 张图字段名为 `image`、多张图字段名为 `image[]`，文件名扩展名支持 `png`/`jpg`/`webp`/`gif`，忽略 `rest` 中 `undefined`/`null`）；
  - 参考图总大小超 20MB 抛 `bad_ref` (`submitted=false`)；HTTP 4xx 抛 `failed` (`submitted=false`)、5xx/超时抛 `failed` (`submitted=true`)；错误消息包含清洗后的上游细节且剥除内部错误码前缀、经 `cleanUpstreamText` 抹除 API Key；损坏 `auth.json` 返回 `unconfigured` 不泄路径；取消围栏不落盘。
- **`gemini` 通道（标准 Gemini Generative Language API）**：
  - `POST ${baseUrl}/models/${encodeURIComponent(model)}:generateContent`（`baseUrl` 尾斜杠剥除不拼双斜杠，模型名前导 `models/` 先剥除，特殊字符正确转义）；
  - 头带 `content-type: application/json` + `x-goog-api-key: <key>`，无 `authorization` / `user-agent` 伪装头；
  - 请求体为标准 `{ contents: [{ role: "user", parts: [...inlineData, { text }] }], generationConfig: { responseModalities: ["IMAGE", "TEXT"], ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) } }`，**无 `project` / `userAgent` / `requestId` / 外层 `request` 信封**；
  - 解析 `candidates[0].content.parts[]` 同时兼容 `inlineData` 与 `inline_data`（以及直接 `candidates` 与 `response.candidates`），落盘 `gen/*.<ext>`；空图时区分上游明确拒答（`blockReason` / `finishReason` / `text` → `submitted=false`）与异常空包（`submitted=true`）；
  - HTTP 4xx (`submitted=false`) / 5xx & 超时 (`submitted=true`)、上游错误回显 `x-goog-api-key` / `AIza...` / `?key=...` / `ya29...` / 静态 key 全部脱敏、小图 (<1024B) 拒落盘、在 `onSubmitted` 前中止原样抛 `AbortError` 且不调用 `onSubmitted`。

- [ ] **Step 2: 运行 `test/draw-remote-media.test.ts` 确认失败**

Run: `node --test test/draw-remote-media.test.ts`
Expected: FAIL（`proxy-fetch` 丢 `FormData` `content-type`、`gpt` 仍走 Codex OAuth 私有端点、`gemini` 仍走 `v1internal` OAuth）。

- [ ] **Step 3: 改造 `proxy-fetch.ts`、`gpt-image.ts` 与 `src/media/draw-remote/{index,gpt,gemini,types,redact}.ts`**

- `src/media/proxy-fetch.ts`：
  - 修改 `resolveBody` 返回 `Promise<{ body?: Buffer; contentType?: string }>`：当 `raw instanceof FormData` 时，用 `const res = new Response(raw); const contentType = res.headers.get("content-type") ?? undefined; const body = Buffer.from(await res.arrayBuffer()); return { body, contentType };`；
  - 在构建转发头时，若 `!headers.has("content-type") && resolved.contentType`，则 `headers.set("content-type", resolved.contentType)`。
- `src/media/gpt-image.ts`：
  - 删除 `fileCredentialStore`、`refreshTokens` 导入与 OAuth 刷新块；移除 `chatgpt.com/backend-api/codex/...` 与 `ORIGINATOR`；
  - `generateGptImages` 接收 `{ baseUrl, apiKey, prompt, params, images, mediaRoot, timeoutMs, signal, onStage, fetchImpl, proxy, onSubmitted }`；
  - 在 `onSubmitted` 之前用 `new URL` 校验 `baseUrl`（仅允许 `http:`/`https:`）并规范化 `base = baseUrl.trim().replace(/\/+$/, "")`，校验 `apiKey.trim()` 非空；
  - 无 `images`：`POST ${base}/images/generations`，JSON 体 `{ ...(model ? { model } : {}), prompt, ...rest }`，头 `{ authorization: "Bearer " + apiKey, "content-type": "application/json", accept: "application/json" }`；
  - 有 `images`：`POST ${base}/images/edits`，构造 `FormData`：append `prompt`、可选 `model` 及 `rest` 中非 `undefined`/`null` 的标量字段，再按 `images.length === 1 ? "image" : "image[]"` 逐张 append `new Blob([new Uint8Array(img.bytes)], { type: img.mimeType })`（文件名按 `extensionOf(img.bytes)` 派生 `ref-0.png`/`jpg`/`webp`/`gif`），头 `{ authorization: "Bearer " + apiKey, accept: "application/json" }`（不设 `content-type`）；
  - HTTP 错误时读取 `readErrorText` 并将包含 `apiKey` 的原文在 `gpt-image.ts` 内先做脱敏，抛携带 `status` 的清晰错误（供 `gpt.ts` 二次 `cleanUpstreamText` 映射）；保留 `readResponseBytes` / `readErrorText` / `extensionOf` / `REMOTE_*_MAX_BYTES`、取消围栏与失败回滚逻辑。
- `src/media/draw-remote/gpt.ts`：
  - 删除 `fileCredentialStore` 导入；用 `try/catch` 包裹 `readCredentialFile(request.authPath, request.providerId)`，校验 `api_key` 且 `key.trim()` 非空，并用 `new URL` 校验 `request.baseUrl`（`http:`/`https:`），失败均抛 `DrawRemoteError("gpt", "unconfigured", ..., false)` 且不泄路径；
  - 直接将 `request.images` 透传给 `generateGptImages`，不再拼 data URL；
  - 捕获错误时对齐 `wan.ts` / `gemini.ts`：剥除 `gpt_image_http_<status>` 前缀、映射内部码（`gpt_image_empty` / `gpt_image_too_small` / `gpt_image_response_too_large`），用 `cleanUpstreamText(detail, collectSecrets({ key }))` 拼入可读错误摘要。
- `src/media/draw-remote/gemini.ts`：
  - 删除 `fileCredentialStore`、`refreshGoogleTokens`、`ANTIGRAVITY_BASE_URL`、`antigravityUserAgent`、`discoverProject` 导入与 OAuth 刷新 / 401 重刷逻辑；
  - `generateGeminiImage` 接收 `{ baseUrl, apiKey, model, prompt, images, aspectRatio, mediaRoot, ... }`；在 `onSubmitted` 之前完成 `new URL` 校验、`apiKey.trim()` 校验与 `merged.throwIfAborted()`；
  - 剥除模型名前导 `models/` 后拼 `POST ${base}/models/${encodeURIComponent(normalizedModel)}:generateContent`，头 `{ "content-type": "application/json", "x-goog-api-key": request.apiKey }`，标准 `GenerateContentRequest` 体；
  - 解析 `parts[]` 兼容 `part.inlineData ?? part.inline_data`；
  - `runGeminiChannel` 用 `try/catch` 读 `readCredentialFile` 并校验 `key.trim()` 与 `baseUrl`，缺失/损坏均抛 `unconfigured` (`submitted=false`)；保留 `submitted` 判定、响应校验、小图拒绝、脱敏与原子落盘。
- `src/media/draw-remote/index.ts`：
  - 更新 `DRAW_REMOTE_PROVIDER_IDS` 为 `{ gpt: "cliproxyapi-codex", wan: "qwen-token-plan-cn", qwen: "qwen-token-plan-cn", gemini: "cliproxyapi-gemini" }`；
  - 提取公共 `isValidHttpUrl(raw)`（基于 `new URL` 且协议为 `http:`/`https:`），`preflightDrawRemote` 四通道统一校验 `baseUrl`（`wan`/`qwen` 保留剥 `/compatible-mode/v1`）与 `auth.json` 的非空白 `api_key`；
  - `channel` 去掉 `userAgent` 透传；清理顶部 OAuth 注释。
- `src/media/draw-remote/types.ts` & `redact.ts`：
  - `DrawRemoteChannelRequest` 移除 `userAgent?: string`；清理 `types.ts` 中全部 OAuth 过时注释；
  - `redact.ts` 保留 `SECRET_FIELDS` 纵深防御，新增脱敏模式：`x-goog-api-key\s*[:=]\s*[^\s,;"]+`、`AIza[A-Za-z0-9_-]{20,}`、`([?&]key=)[^\s&"']+` 与 `ya29\.[A-Za-z0-9._-]{10,}`。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test test/draw-remote-media.test.ts test/draw-remote.test.ts test/draw-remote-config.test.ts && npm test`
Expected: PASS（全量测试通过）。

- [ ] **Step 5: 提交 Task 2**

```bash
git1 add src/media/proxy-fetch.ts src/media/gpt-image.ts src/media/draw-remote/ test/draw-remote-media.test.ts
git1 commit -m "refactor(draw-remote): 切至标准 OpenAI/Gemini 图片 API 并移除 OAuth"
```

---

### Task 3: 接入 `pi-ai` 标准协议并彻底删除 OAuth 与 Antigravity/Codex 兼容层

**Depends on:** `Task 1`, `Task 2`（前两步已解除所有外部模块对 `src/auth/` 与 `src/model/google-code-assist.ts` 的引用）

**Files:**
- Modify: `src/model/config.ts`
- Modify: `src/model/models.ts`
- Modify: `src/model/probe.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/extensions.ts`
- Modify: `src/fish-config.ts`
- Modify: `src/tools/config/TOOL.md`
- Modify: `scripts/ping.ts`
- Modify: `scripts/creds.ts`
- Modify: `package.json`
- Modify: `config/models.example.json`
- Modify: `config/auth.example.json`
- Delete: `src/model/google-code-assist.ts`
- Delete: `src/auth/credentials.ts`
- Delete: `src/auth/google.ts`
- Delete: `src/auth/openai.ts`
- Delete: `scripts/login.ts`
- Delete: `test/antigravity-adapt.test.ts`
- Delete: `test/auth-credentials.test.ts`
- Test: `test/models.test.ts`, `test/compact.test.ts`

**Interfaces:**
- Consumes: `openAICompletionsApi` / `openAIResponsesApi` / `anthropicMessagesApi` / `googleGenerativeAIApi` from `@earendil-works/pi-ai/api/*.lazy`; `createModels`, `createProvider` from `@earendil-works/pi-ai/models`; `redactSecrets` from `src/model/quota.ts`.
- Produces:
  - `src/model/config.ts`:
    - `export type SupportedProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai"`
    - `export const SUPPORTED_PROVIDER_APIS: readonly SupportedProviderApi[]`
    - `export const DEFAULT_BASE_URLS: Readonly<Record<SupportedProviderApi, string>>`（四项全部非空）
    - `ProviderConfig`: `{ api?: string; baseUrl?: string; compat?: Record<string, unknown>; proxy?: string; models: ProviderModelConfig[] }`（移除 `auth` / `transport` / `userAgent` / `oauthClient`）
    - `FishModelConfig`: `api: SupportedProviderApi`；移除 `authMode` / `oauth` / `userAgent` / `transport` / `oauthClient`；**保留 `credentialsPath`**（供 `runtime.ts` 的 `qwen-tts` 与 `searchKey` 继续使用，仅更新注释）
    - `FishModelsSelection`: 移除 `transport`
    - `readCredentialFile(path: string, providerId: string): { type: "api_key"; key?: string } | undefined`
  - `src/model/models.ts`:
    - `createFishModels(config, options)` / `addFishProvider(models, config, options)` 支持四大标准 `SupportedProviderApi`；先验 `api` 再验 `key`；缺失 `baseUrl` 时统一按 `DEFAULT_BASE_URLS[config.api]` 补齐；`providerProxyHosts(config)` 从 `resolvedBaseUrl` 派生；`google-generative-ai` 绝不向 `opts.fetch` 注入自定义 `localProxyFetch`。

- [ ] **Step 1: 更新 `test/models.test.ts` 与 `test/compact.test.ts`（先红）**

在 `test/models.test.ts` 中：
- 移除针对 `antigravity-code-assist` / `openai-codex-responses` / `oauth` / `transport: "sse"` 的旧测试；
- 新增以下测试：
  1. 四种标准 `api`（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`）均可经 `createFishModels` 成功装配并注册对应 `model.api`；
  2. 四种协议省略 `baseUrl` 时，生成的 `model.baseUrl` 均为非空官方默认串（`https://api.openai.com/v1` / `https://api.anthropic.com` / `https://generativelanguage.googleapis.com/v1beta`），且 `providerProxyHosts` 返回对应官方主机名；
  3. 配置 `auth: "oauth"` 或退役/未知 `api`（`antigravity-code-assist` / `google-code-assist` / `openai-codex-responses` / 未知字符串）时——**即使同时缺少 API key**——在 `loadModelsFromFile` / `createFishModels` 均直接抛包含迁移指引的错误（而非模糊缺 key）；
  4. `google-generative-ai` 在 `registerGlobalProxy: false` 且带 `proxy` 时，调用 `createFishModels` / `provider.streamSimple` 不触发 `Custom fetch is not supported by the Google Generative AI adapter` 同步抛错（不向 `googleGenerativeAIApi` 传自定义 `opts.fetch`）；
  5. `probeModelConfig` 对 `openai-completions` / `openai-responses` / `anthropic-messages` 隔离局部 `proxyFetch`（不污染全局 `scopedProxies`）且 `safeError` 抹除 `config.key` 与引号形式密钥；
  6. `readCredentialFile` 忽略 `{ type: "oauth", ... }` 返回 `undefined`，损坏 JSON 不泄原文；
  7. `thinkingOffWarning` 对非 `openai-completions` reasoning 模型显式配置 `thinkingLevelMap.off === null` 时仍给出提示。
- 在 `test/compact.test.ts` 中：将默认 `byModel` 断言从 `google-antigravity` 更新为 `cliproxyapi-claude`（`90_000`）。

- [ ] **Step 2: 运行 `test/models.test.ts` 与 `test/compact.test.ts` 确认失败**

Run: `node --test test/models.test.ts test/compact.test.ts`
Expected: FAIL（新协议未接入、旧 `auth: "oauth"` / 退役 `api` 未在 `buildConfig` 拒绝、默认 `compact.byModel` 仍为 `google-antigravity`）。

- [ ] **Step 3: 改造模型层、运行时白名单与运维脚本，删除全部 OAuth / CodeAssist 文件**

- `src/model/config.ts`：
  - 导出 `SupportedProviderApi`、`SUPPORTED_PROVIDER_APIS`、`isSupportedProviderApi` 与 `DEFAULT_BASE_URLS`（四项均非空）；
  - 移除 `ProviderConfig` 的 `auth` / `transport` / `userAgent` / `oauthClient` 字段定义；在 `buildConfig` 中显式校验：
    - 若 `(provider as { auth?: unknown }).auth === "oauth"`，直接抛 `provider「${ref.provider}」的 auth: "oauth" 已退役，请改用 CLIProxyAPI + API key`；
    - 校验 `const api = provider.api ?? "openai-completions"` 必须满足 `isSupportedProviderApi(api)`，否则直接抛 `provider「${ref.provider}」使用了不支持的 api「${api}」（支持 openai-completions / openai-responses / anthropic-messages / google-generative-ai；旧 OAuth 通道请改走 CLIProxyAPI）`；
  - 从 `FishModelConfig` / `FishModelsSelection` 移除 `authMode`、`oauth`、`userAgent`、`transport`、`oauthClient`，将 `FishModelConfig.api` 收窄为 `SupportedProviderApi`，**保留 `credentialsPath`** 并更新其注释；
  - `readCredentialFile` 仅返回 `{ type: "api_key", key }`（遇到 `type === "oauth"` 或无非空字符串 `key` 返回 `undefined`）；
  - `withCompat` 仅在 `api === "openai-completions"` 时注入默认 `maxTokensField: "max_tokens"`，其余三种标准协议仅合并显式声明的 `provider.compat` 与 `model.compat`（无则省略 `compat`）；
  - `thinkingOffWarning` 保留原有 `openai-completions` 检查，并补充：若任意协议 reasoning 模型显式设置 `thinkingLevelMap?.off === null`，同样返回告警；
  - `describeModel` 仅输出 `key` 加载长度或 `"缺失"`，去掉 `auth` 字段与 OAuth 有效期分支。
- `src/model/models.ts`：
  - 导入 `openAICompletionsApi`、`openAIResponsesApi`、`anthropicMessagesApi`、`googleGenerativeAIApi`；
  - 删除 `google-code-assist`、`openai-codex-responses`、`src/auth/*` 导入；
  - `createFishModels` 直接调用 `createModels()`（无 `fileCredentialStore`）；
  - `buildProvider` **先校验 `isSupportedProviderApi(config.api)`，再校验 `config.key`**（避免直接构造 `FishModelConfig` 时退役 `api` 无 key 被吞成缺 key 错误）；
  - 确定 `resolvedBaseUrl = config.baseUrl?.trim() || DEFAULT_BASE_URLS[config.api]`，挂到 `provider` 与每个 `model` 上；`providerProxyHosts(config)` 从 `resolvedBaseUrl` 解析 `hostname`；
  - 保留 `localProxyFetch` 包装（当 `registerGlobalProxy: false` 时隔离探活），但**对 `config.api === "google-generative-ai"` 显式跳过 `opts.fetch` 注入**（并加注释说明 `@earendil-works/pi-ai` 的 Google Generative AI 适配器不支持自定义 `options.fetch`，探活若需代理走全局 `scopedProxies`）；移除 `transport` 注入。
- `src/model/probe.ts`：
  - `safeError` 仅收集 `config.key`；`streamSimple` 去掉 `transport` 参数。
- `src/app/runtime.ts`、`src/fish/types.ts`、`src/fish/extensions.ts`：
  - `src/app/runtime.ts`：`INLINE_IMAGE_APIS` 更新为 `new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"])`；移除 `selection.transport` 与 `streamTransport` 传递；
  - `src/fish/types.ts` 与 `src/fish/extensions.ts`：清理已死的可选 `streamTransport` 字段与透传分支。
- `src/fish-config.ts` & `src/tools/config/TOOL.md`：
  - `DEFAULTS.compact.byModel` 改为 `{ "cliproxyapi-claude": 90_000 }`；同步更新 `src/tools/config/TOOL.md` 的说明文本。
- `scripts/ping.ts`：移除 `transport` 打印行。
- `scripts/creds.ts`：
  - 移除对 `../src/auth/credentials.ts` 的导入；
  - `show` / `import` 同时兼容字符串简写（`"local"`）与 `{ key }` 对象，并对 `null`/非对象做防护；
  - 原子写使用含 `process.pid` + 随机后缀的同目录 `.tmp`，写入后显式 `chmodSync(tmp, 0o600)` 再 `renameSync`；`clear` 直接 `unlinkSync`。
- `package.json`：删除 `"login"` 脚本行。
- `config/models.example.json` & `config/auth.example.json`：
  - 移除 `openai-codex` 与 `google-antigravity`；新增 `cliproxyapi-codex`（`api: "openai-responses"`, `baseUrl: "http://cliproxyapi:8317/v1"`）、`cliproxyapi-claude`（`api: "anthropic-messages"`, `baseUrl: "http://cliproxyapi:8317"`）、`cliproxyapi-gemini`（`api: "google-generative-ai"`, `baseUrl: "http://cliproxyapi:8317/v1beta"`）；逐项核对这些示例模型的 `reasoning` 与 `thinkingLevelMap` 字段，确保默认 `thinking: false` 与 CLIProxyAPI 兼容不 400；`models.vision_fallback` 与 `models.image` 改指 `cliproxyapi-codex`；
  - `config/auth.example.json` 补充 `cliproxyapi-codex` / `cliproxyapi-claude` / `cliproxyapi-gemini` 的占位说明（本地无鉴权时填 `"local"`）。
- 删除文件：`src/model/google-code-assist.ts`、`src/auth/credentials.ts`、`src/auth/google.ts`、`src/auth/openai.ts`、`scripts/login.ts`、`test/antigravity-adapt.test.ts`、`test/auth-credentials.test.ts`。

- [ ] **Step 4: 检查全仓无残留失效引用并跑全量测试**

Run: `git1 grep -nE "src/auth|google-code-assist|antigravity-code-assist|openai-codex-responses|scripts/login|streamTransport" -- src scripts config package.json`（若无匹配，命令退出码为 1，输出必须为空；`git1` 不可用时换 `git grep`）
Expected: 输出完全为空。

Run: `npm test && npm run prompts`
Expected: PASS（全量测试与 prompt 审查全部通过）。

- [ ] **Step 5: 提交 Task 3**

```bash
git1 add -A src/ scripts/ package.json config/models.example.json config/auth.example.json test/
git1 commit -m "refactor(model): 接入 pi-ai 标准协议并移除自维护 OAuth 兼容层"
```

---

### Task 4: 在 `compose.yaml` 加入 `cliproxyapi` sidecar 并更新模板与运维文档

**Depends on:** `Task 3`

**Files:**
- Modify: `compose.yaml`
- Create: `config/cliproxyapi.example.yaml`
- Modify: `fish.config.example`
- Modify: `.env.example`
- Modify: `AGENTS.md`
- Modify: `README.md`
- Modify: `.agents/skills/ops/SKILL.md`
- Test: `test/models.test.ts`（追加 `compose.yaml` 与 `config/cliproxyapi.example.yaml` 结构兜底断言）

**Interfaces:**
- Consumes: Task 3 已更新的 `config/models.example.json`（其中 `cliproxyapi-codex` / `cliproxyapi-claude` / `cliproxyapi-gemini` 指向 `http://cliproxyapi:8317...`）。
- Produces:
  - `compose.yaml` 中的 `cliproxyapi` sidecar 服务：
    - `image: eceasy/cli-proxy-api@sha256:fd49f56bfcfbfc424709e501f4f8c9ff6e28ff8d8d039eb75d28850201511879`（`v8.1.7` 多架构 OCI index，含 `linux/arm64` 与 `linux/amd64`）
    - `container_name: yugang-cliproxyapi`
    - `restart: unless-stopped`
    - `user: "501:501"`
    - `command: ["./CLIProxyAPI", "-config", "/data/config.yaml"]`
    - `environment: { HOME: /data, TZ: Asia/Shanghai }`
    - `volumes: ["./var/cliproxyapi:/data"]`
    - 不发布宿主机端口（容器内网 `http://cliproxyapi:8317`，避免与宿主机 8317 冲突）
  - `fish` 服务：`depends_on` 加入 `cliproxyapi`；`NO_PROXY` 加入 `cliproxyapi`。
  - `config/cliproxyapi.example.yaml`：v8 最小模板（`config-version: 8`、`server.host: "0.0.0.0"`、`server.port: 8317`、`requests.proxy-url: "http://host.docker.internal:7897"`、`oauth.auth-dir: "/data/auth"`，注释说明如何设 `access.api-keys` 及通过 `docker compose exec -it cliproxyapi ./CLIProxyAPI -config /data/config.yaml -no-browser -codex-login / -antigravity-login / -claude-login` 登录）。

- [ ] **Step 1: 在 `test/models.test.ts` 新增 `compose.yaml` 与 `cliproxyapi.example.yaml` 结构兜底测试（先红）**

新增测试断言：
- `compose.yaml` 声明 `cliproxyapi` 服务，镜像使用固定 `@sha256:` digest（不用 `:latest`），挂载 `./var/cliproxyapi:/data`，未暴露宿主机 `8317:8317`，`fish` 的 `depends_on` 包含 `cliproxyapi`，且 `NO_PROXY` 包含 `cliproxyapi`；
- `config/cliproxyapi.example.yaml` 存在、包含 `config-version: 8`、`host: "0.0.0.0"`、`port: 8317`、`auth-dir: "/data/auth"`，且不含真实密钥字面量；
- `config/models.example.json` 中 `cliproxyapi-codex` (`openai-responses`, `http://cliproxyapi:8317/v1`)、`cliproxyapi-claude` (`anthropic-messages`, `http://cliproxyapi:8317` 不带 `/v1`)、`cliproxyapi-gemini` (`google-generative-ai`, `http://cliproxyapi:8317/v1beta` 必须带 `/v1beta`) 全部符合协议与 `baseUrl` 规则，且任一 provider 均不含 `auth: "oauth"` / `oauthClient` / `userAgent` / `transport`。

- [ ] **Step 2: 运行 `test/models.test.ts` 确认新结构测试失败**

Run: `node --test test/models.test.ts`
Expected: FAIL（`compose.yaml` 尚未添加 `cliproxyapi`，`config/cliproxyapi.example.yaml` 尚不存在）。

- [ ] **Step 3: 编写 `config/cliproxyapi.example.yaml`、更新 `compose.yaml` 及配套模板与运维文档**

- `config/cliproxyapi.example.yaml`：写入 v8 最小配置模板与首次启用/无头登录注释（`mkdir -p var/cliproxyapi/auth && cp config/cliproxyapi.example.yaml var/cliproxyapi/config.yaml`）。
- `compose.yaml`：新增 `cliproxyapi` sidecar 服务，更新顶部服务清单注释、`fish.depends_on` 与 `fish.environment.NO_PROXY`。
- `fish.config.example`：`compact.byModel` 示例改为 `{ "cliproxyapi-claude": 90000 }`。
- `.env.example`：清理 OAuth/SSE 过时注释。
- `AGENTS.md`：更新第 3 节 `INLINE_IMAGE_APIS`、第 5 节 `compact.byModel`、第 6 节模型与凭据（移除 Antigravity/Codex OAuth、`oauthClient`、`userAgent`、`transport: "sse"`、`npm run login`，补充 CLIProxyAPI sidecar 与四大标准协议 `baseUrl` 规则及 `draw_remote` 新 provider 映射）。
- `README.md` 与 `.agents/skills/ops/SKILL.md`：同步移除 `npm run login`、Antigravity UA / OAuth 排障段落，更新 `npm run quota` 支持范围（DeepSeek / ZAI）与 `cliproxyapi` sidecar 运维/登录指引。

- [ ] **Step 4: 运行全量验证**

Run: `npm test && npm run prompts`
Expected: PASS（全仓测试与 prompt 审查全绿）。

- [ ] **Step 5: 提交 Task 4**

```bash
git1 add compose.yaml config/cliproxyapi.example.yaml fish.config.example .env.example AGENTS.md README.md .agents/skills/ops/SKILL.md test/models.test.ts
git1 commit -m "chore(compose): 引入 cliproxyapi sidecar 并更新配置模板与文档"
```

---

## Independent Plan Review Record (Stage ①)

- **Reviewer 1 (`swarm carbon`, `review-draw`, board #6)**: 完成 `draw_remote` / `gpt-image` / `proxy-fetch` 审查。检出 1 项 Critical（`proxy-fetch.ts` 序列化 `FormData` 丢失 `content-type` boundary）、4 项 Suggestion、2 项 Minor，已全部折入 Task 2。
- **Reviewer 2 (`swarm carbon`, `review-model`, board #7)**: 完成 `model/` / `quota` / `runtime` / `pi-ai` 适配审查。检出 3 项 Critical（`google-generative-ai` 禁自定义 `options.fetch`、退役 `api` 与 `!config.key` 检查顺序、`openai-completions` 空 `baseUrl` 风险）、3 项 Suggestion、3 项 Minor，已全部折入 Task 1 与 Task 3。
- **Reviewer 3 (`review-ops`)**: 遇上游瞬态错误卡顿后已终止，其负责的 `scripts/itbed/launch.ts`、`scripts/doctor.ts`、`scripts/probe.ts`、`scripts/up.ts`、`scripts/prompts.ts` 与 `src/media/proxy-fetch.ts` 已由主代理直接源码核验（零 OAuth/Antigravity/Codex 硬编码残留）。
