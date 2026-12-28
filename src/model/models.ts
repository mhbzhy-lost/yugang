/**
 * 把 model-config 里的 provider 条目变成一个 pi-ai Models。
 *
 * 仅接入 @earendil-works/pi-ai 原生四大标准协议（openai-completions / openai-responses /
 * anthropic-messages / google-generative-ai），静态 API key 经闭包注入，不写 process.env。
 */
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { createProxyFetch, registerScopedProxy } from "../media/proxy-fetch.ts";
import {
  DEFAULT_BASE_URLS,
  isSupportedProviderApi,
  SUPPORTED_PROVIDER_APIS,
  type FishModelConfig,
  type SupportedProviderApi,
} from "./config.ts";

/** 分阶段 SSE 无响应超时：首包等待 25s（含建连与 prefill），收到首个实际内容事件后任意两事件间隔 15s 无响应即视为挂死并掐断。 */
export const MODEL_FIRST_EVENT_TIMEOUT_MS = 25_000;
export const MODEL_CHUNK_IDLE_TIMEOUT_MS = 15_000;

export interface SseIdleTimeoutOptions {
  firstEventTimeoutMs?: number;
  chunkIdleTimeoutMs?: number;
}

export interface BuildFishModelsOptions {
  /** 是否将 provider.proxy 写入全局 scopedProxies 表（默认 true；探活路径传 false 以避免污染全局表）。 */
  registerGlobalProxy?: boolean;
  /** 可选覆盖分阶段 SSE 无响应超时（缺省读 provider 配置，再回落全局首包 25s、流中空闲 15s）。 */
  sseTimeout?: SseIdleTimeoutOptions;
}

/**
 * 一次模型流出的时序观测。只挂在模块级 WeakMap 上，绝不写进 AssistantMessage：
 * 消息对象会原样进 transcript / 摘要 / 用量账本，多出任何属性都会污染持久化与缓存键。
 */
export interface StreamTiming {
  /**
   * 首个内容事件（text_start / thinking_start / toolcall_start / *_delta 等）到达时距流开启的毫秒数。
   * 没有见过任何内容事件（例如首包超时直接构造错误消息）时为 undefined，绝不伪造 0。
   */
  readonly ttftMs?: number;
  /** 从流开启到最终消息（done / 内层 error / 超时 / 底层异常）产出的总毫秒数，四处出口都会写入。 */
  readonly totalMs: number;
}

const streamTimings = new WeakMap<AssistantMessage, StreamTiming>();

/** 读取某条最终 AssistantMessage 的流时序；不是经 wrapStreamWithIdleTimeout 产出的消息返回 undefined。 */
export function getStreamTiming(message: AssistantMessage): StreamTiming | undefined {
  return streamTimings.get(message);
}

function buildTimeoutErrorMessage(model: Model<Api>, stage: "first_event" | "idle", ms: number): AssistantMessage {
  const sec = ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
  const errorMessage = stage === "first_event"
    ? `SSE 首包无响应超时（${sec}）`
    : `SSE 流中断/无响应超时（${sec}）`;
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * 为任意协议的 AssistantMessageEventStream 包一层分阶段 SSE 无响应超时：
 * - 等待首包阶段用 firstEventTimeoutMs（默认 25s）；
 * - 收到任意事件后切换为 chunkIdleTimeoutMs（默认 15s），每收到新事件即重置；
 * - 超时后立即 abort 合并 signal 掐断底层连接，并主动结束代理流，防止底层忽略 abort 造成会话永久挂死。
 * 不碰 options.fetch，天然兼容拒绝自定义 fetch 的 google-generative-ai 适配器。
 */
export function wrapStreamWithIdleTimeout(
  model: Model<Api>,
  openStream: (signal: AbortSignal) => AssistantMessageEventStream,
  upstreamSignal?: AbortSignal,
  timeoutOpts: SseIdleTimeoutOptions = {},
): AssistantMessageEventStream {
  const firstMs = timeoutOpts.firstEventTimeoutMs ?? MODEL_FIRST_EVENT_TIMEOUT_MS;
  const idleMs = timeoutOpts.chunkIdleTimeoutMs ?? MODEL_CHUNK_IDLE_TIMEOUT_MS;
  const proxy = createAssistantMessageEventStream();
  const idleCtrl = new AbortController();
  const combinedSignal = upstreamSignal ? AbortSignal.any([upstreamSignal, idleCtrl.signal]) : idleCtrl.signal;
  // TTFT 埋点：以流开启为起点，首个内容事件到达时落 ttftMs；时序对象按引用共享，先登记后补值也能被读到。
  const startedAt = Date.now();
  const timing: { ttftMs?: number; totalMs?: number } = {};
  const recordTiming = (message: AssistantMessage) => {
    timing.totalMs = Math.max(0, Date.now() - startedAt);
    streamTimings.set(message, timing);
  };
  const markFirstContentEvent = () => {
    if (timing.ttftMs === undefined) timing.ttftMs = Date.now() - startedAt;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let receivedAny = false;
  let finished = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const finishWithTimeout = (stage: "first_event" | "idle", ms: number) => {
    if (finished) return;
    finished = true;
    clearTimer();
    const msg = buildTimeoutErrorMessage(model, stage, ms);
    recordTiming(msg);
    console.warn(`[fish] ${model.provider}/${model.id} ${msg.errorMessage}`);
    idleCtrl.abort(new Error(msg.errorMessage));
    proxy.push({ type: "error", reason: "error", error: msg });
    proxy.end(msg);
  };

  const arm = (stage: "first_event" | "idle", ms: number) => {
    clearTimer();
    if (finished || ms <= 0) return;
    timer = setTimeout(() => finishWithTimeout(stage, ms), ms);
    timer.unref?.();
  };

  arm("first_event", firstMs);

  let inner: AssistantMessageEventStream;
  try {
    inner = openStream(combinedSignal);
  } catch (err) {
    clearTimer();
    throw err;
  }

  void (async () => {
    try {
      for await (const event of inner) {
        if (finished) break;
        if (event.type === "done" || event.type === "error") {
          finished = true;
          clearTimer();
          recordTiming(event.type === "done" ? event.message : event.error);
          proxy.push(event);
          proxy.end();
          return;
        }
        if (event.type !== "start") {
          // start 只是流头（partial 消息），任何协议内容的首个事件才算首包到达
          markFirstContentEvent();
          receivedAny = true;
          arm("idle", idleMs);
        }
        proxy.push(event);
      }
      if (!finished) {
        finished = true;
        clearTimer();
        proxy.end();
      }
    } catch (err) {
      if (!finished) {
        finished = true;
        clearTimer();
        const reason = err instanceof Error ? err.message : String(err);
        const msg: AssistantMessage = {
          ...buildTimeoutErrorMessage(model, receivedAny ? "idle" : "first_event", receivedAny ? idleMs : firstMs),
          stopReason: upstreamSignal?.aborted ? "aborted" : "error",
          errorMessage: reason,
        };
        recordTiming(msg);
        proxy.push({ type: "error", reason: upstreamSignal?.aborted ? "aborted" : "error", error: msg });
        proxy.end(msg);
      }
    }
  })();

  return proxy;
}

/** 把一份 provider 配置挂到已有的 Models 上（主模型与视觉模型可能是不同 provider）。 */
export function addFishProvider(models: Models, config: FishModelConfig, options: BuildFishModelsOptions = {}): Models {
  models.setProvider(buildProvider(config, options));
  return models;
}

export function createFishModels(config: FishModelConfig, options: BuildFishModelsOptions = {}): Models {
  const models = createModels();
  models.setProvider(buildProvider(config, options));
  return models;
}

/** 协议安全守卫：调用方未显式传 temperature 时允许注入；anthropic-messages 与 openai-responses 开启 thinking/reasoning 时拒绝 temperature（防 400），openai-completions（如 qwen3.8-flash 低思考高温度）与 google-generative-ai 放行。 */
export function shouldInjectTemperature(
  opts?: { readonly temperature?: number; readonly reasoning?: unknown },
  api?: string,
): boolean {
  if (opts?.temperature !== undefined) return false;
  const reasoning = opts?.reasoning;
  const thinkingOn = reasoning !== undefined && reasoning !== "off" && reasoning !== "none" && reasoning !== false;
  if (thinkingOn && (api === "anthropic-messages" || api === "openai-responses")) {
    return false;
  }
  return true;
}

/**
 * 会话级温度作用域包装：返回一个薄 Models 视图，仅在 `shouldInjectTemperature(opts, model.api)` 通过且
 * `temperatureOf(model, opts)` 返回有限数值时注入 `temperature`；绝不修改底层 `models` 或全局 provider 闭包。
 */
export function withScopedTemperature(
  models: Models,
  temperatureOf: (model: { readonly provider: string; readonly id: string }, opts?: { readonly sessionId?: string }) => number | undefined,
): Models {
  const patchOpts = <T extends { temperature?: number; reasoning?: unknown; sessionId?: string } | undefined>(
    model: Model<Api>,
    opts: T,
  ): T => {
    if (!shouldInjectTemperature(opts, model.api)) return opts;
    const temp = temperatureOf(model, opts);
    if (typeof temp !== "number" || !Number.isFinite(temp)) return opts;
    // anthropic-messages 的 temperature 合法区间 [0, 1]，越界直接 HTTP 400：夹紧而非拒绝
    const temperature = model.api === "anthropic-messages" ? Math.min(1, Math.max(0, temp)) : temp;
    return { ...(opts ?? {}), temperature } as T;
  };
  return Object.create(models, {
    stream: {
      value: (model: Model<Api>, context: Parameters<Models["stream"]>[1], opts?: Parameters<Models["stream"]>[2]) =>
        models.stream(model, context, patchOpts(model, opts)),
      enumerable: true,
    },
    streamSimple: {
      value: (model: Model<Api>, context: Parameters<Models["streamSimple"]>[1], opts?: Parameters<Models["streamSimple"]>[2]) =>
        models.streamSimple(model, context, patchOpts(model, opts)),
      enumerable: true,
    },
  }) as Models;
}

function adapterFor(api: SupportedProviderApi) {
  switch (api) {
    case "openai-completions": return openAICompletionsApi();
    case "openai-responses": return openAIResponsesApi();
    case "anthropic-messages": return anthropicMessagesApi();
    case "google-generative-ai": return googleGenerativeAIApi();
  }
}

function resolveBaseUrl(config: Pick<FishModelConfig, "api" | "baseUrl">): string {
  const trimmed = config.baseUrl?.trim();
  if (trimmed) return trimmed;
  return isSupportedProviderApi(config.api) ? DEFAULT_BASE_URLS[config.api] : "";
}

function buildProvider(config: FishModelConfig, options: BuildFishModelsOptions = {}) {
  // 先校验协议再校验 key：避免旧配置残留退役 api 且无 key 时报出模糊的缺 key 错误
  if (!isSupportedProviderApi(config.api)) {
    throw new Error(
      `不支持的 provider api：${String(config.api)}（支持 ${SUPPORTED_PROVIDER_APIS.join(" / ")}；旧 OAuth 通道请改走 CLIProxyAPI）`,
    );
  }
  if (!config.key) {
    throw new Error(`没有拿到 ${config.providerId} 的 key：${config.keySource}`);
  }

  const resolvedBaseUrl = resolveBaseUrl(config);
  const registerGlobalProxy = options.registerGlobalProxy ?? true;
  let localProxyFetch: typeof fetch | undefined;

  // provider 级代理：正常运行期写全局 scopedProxies；探活等隔离路径仅注入局部 fetch。
  if (config.proxy) {
    const proxyFetch = createProxyFetch(config.proxy);
    if (proxyFetch) {
      if (registerGlobalProxy) registerScopedProxy(providerProxyHosts(config), proxyFetch);
      else localProxyFetch = proxyFetch;
    } else {
      console.warn(`[fish] invalid proxy for provider ${config.providerId}`);
    }
  }

  const provider = createProvider({
    id: config.providerId,
    name: config.providerId,
    baseUrl: resolvedBaseUrl,
    auth: {
      apiKey: {
        name: `${config.providerId} key`,
        // 只在这里出现，不进 env、不进日志、不进 prompt
        resolve: async () => ({ auth: { apiKey: config.key }, source: config.keySource }),
      },
    },
    models: config.models.map((model) => ({
      ...model,
      api: config.api,
      provider: config.providerId,
      baseUrl: resolvedBaseUrl,
    })),
    api: adapterFor(config.api),
  });

  // @earendil-works/pi-ai 的 google-generative-ai 适配器明确拒绝非 globalThis.fetch 的自定义 options.fetch
  // （会直接抛 Custom fetch is not supported），因此这里绝不向其注入 localProxyFetch；
  // 正常运行期走 registerScopedProxy 包装后的 globalThis.fetch。
  const injectLocalFetch = Boolean(localProxyFetch) && config.api !== "google-generative-ai";

  const applyDefaults = <T extends { fetch?: typeof fetch; signal?: AbortSignal } | undefined>(
    opts: T,
    signal: AbortSignal,
  ): T =>
    ({
      ...(opts ?? {}),
      ...(injectLocalFetch && opts?.fetch === undefined ? { fetch: localProxyFetch } : {}),
      signal,
    }) as T;

  const resolvedSseTimeout: SseIdleTimeoutOptions = {
    ...(config.sseTimeout ?? {}),
    ...(options.sseTimeout ?? {}),
  };

  return {
    ...provider,
    stream: (model, context, opts) =>
      wrapStreamWithIdleTimeout(
        model,
        (signal) => provider.stream(model, context, applyDefaults(opts, signal)),
        opts?.signal,
        resolvedSseTimeout,
      ),
    streamSimple: (model, context, opts) =>
      wrapStreamWithIdleTimeout(
        model,
        (signal) => provider.streamSimple(model, context, applyDefaults(opts, signal)),
        opts?.signal,
        resolvedSseTimeout,
      ),
  };
}

/** 一个 provider 需要过代理的主机：从有效 baseUrl（含各协议官方缺省串）解析 hostname。 */
export function providerProxyHosts(config: FishModelConfig): string[] {
  const effective = resolveBaseUrl(config);
  if (!effective) return [];
  try {
    return [new URL(effective).hostname.toLowerCase()];
  } catch {
    return [];
  }
}

/** 校验：provider 里真的有这个模型，否则给出可用清单（不含凭据）。 */
export function assertModelExists(models: Models, providerId: string, modelId: string): void {
  const found = models.getModel(providerId, modelId);
  if (found) return;
  const available = models
    .getModels(providerId)
    .map((m) => m.id)
    .join(", ");
  throw new Error(`没有模型 ${providerId}/${modelId}；可用：${available || "(空)"}`);
}
