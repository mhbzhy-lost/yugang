/**
 * 对指定 provider/model 发一次最小真实请求，供命令行 ping 与主人私聊的 config models_probe 共用。
 * 只读模型配置与凭据，不写角色表；错误文本先抹除内存中持有的凭据，再允许进入工具结果或日志。
 */
import { loadProviderConfig, type FishModelConfig } from "./config.ts";
import { assertModelExists, createFishModels, providerProxyHosts } from "./models.ts";
import { redactSecrets } from "./quota.ts";
import { createProxyFetch } from "../media/proxy-fetch.ts";
import { loadPromptText } from "../prompt/index.ts";

export interface ModelProbeResult {
  provider: string;
  model: string;
  elapsedMs: number;
  stopReason: string;
  text: string;
  usage: { input: number; output: number; cost: number };
}

export interface ModelProbeOptions {
  modelsPath?: string;
  credentialsPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function safeError(error: unknown, config: FishModelConfig): string {
  const text = error instanceof Error ? error.message : String(error);
  const secrets = config.key ? [config.key] : [];
  return redactSecrets(text, secrets).slice(0, 500);
}

export async function probeModelConfig(config: FishModelConfig, options: ModelProbeOptions = {}): Promise<ModelProbeResult> {
  const models = createFishModels(config, { registerGlobalProxy: false });
  assertModelExists(models, config.providerId, config.modelId);
  const model = models.getModel(config.providerId, config.modelId)!;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 25_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const started = Date.now();
  try {
    return await withProbeProxy(config, async () => {
      const message = await models.streamSimple(model, {
        messages: [{ role: "user", content: loadPromptText("frames/model-probe.md") }],
      }, { signal }).result();
      const text = message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("")
        .trim();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage ?? message.rawStopReason ?? message.stopReason);
      }
      if (!text) throw new Error("模型没有返回文本");
      return {
        provider: config.providerId,
        model: config.modelId,
        elapsedMs: Date.now() - started,
        stopReason: message.stopReason,
        text: text.slice(0, 60),
        usage: { input: message.usage.input, output: message.usage.output, cost: message.usage.cost.total },
      };
    });
  } catch (error) {
    throw new Error(safeError(error, config));
  }
}

/**
 * 探活期的临时 provider 代理路由。
 *
 * `google-generative-ai` 适配器只认 globalThis.fetch（注入自定义 options.fetch 会直接抛
 * "Custom fetch is not supported"），而正常运行期依赖的 registerScopedProxy 写入的全局表没有注销接口。
 * 探活以 registerGlobalProxy=false 构建 Models，带 proxy 的 google provider 若不临时接管 globalThis.fetch
 * 就会直连目标主机而假阴性。这里按主机登记路由、引用计数安装包装器、finally 原样恢复 globalThis.fetch：
 * 并发探活共享同一条包装器，最后一个结束才卸载，零残留。
 */
const probeProxyRoutes = new Map<string, typeof fetch>();
let probeProxyDepth = 0;
let probeProxyOriginalFetch: typeof fetch | undefined;

function requestHost(input: unknown): string | undefined {
  try {
    if (typeof input === "string") return new URL(input).hostname.toLowerCase();
    if (input instanceof URL) return input.hostname.toLowerCase();
    if (input && typeof (input as { url?: unknown }).url === "string") {
      return new URL((input as { url: string }).url).hostname.toLowerCase();
    }
  } catch {
    // 解析不了的主机当作不匹配，交给原 fetch
  }
  return undefined;
}

async function withProbeProxy<T>(config: FishModelConfig, run: () => Promise<T>): Promise<T> {
  // 非 google 协议已由 buildProvider 注入局部 fetch，这里只兜 google 适配器；
  // google-vertex 接受自定义 options.fetch（@google/genai buildHttpOptions），故走局部注入，不需全局接管
  if (config.api !== "google-generative-ai" || !config.proxy) return run();
  const hosts = providerProxyHosts(config);
  const proxyFetch = hosts.length > 0 ? createProxyFetch(config.proxy) : undefined;
  if (!proxyFetch) return run();

  const added: string[] = [];
  for (const host of hosts) {
    if (!probeProxyRoutes.has(host)) {
      probeProxyRoutes.set(host, proxyFetch);
      added.push(host);
    }
  }
  if (probeProxyDepth === 0) {
    probeProxyOriginalFetch = globalThis.fetch;
    const original = probeProxyOriginalFetch;
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
      const host = requestHost(input);
      const proxied = host ? probeProxyRoutes.get(host) : undefined;
      return proxied ? proxied(input as string, init) : original(input as string, init);
    }) as typeof fetch;
  }
  probeProxyDepth += 1;
  try {
    return await run();
  } finally {
    probeProxyDepth -= 1;
    for (const host of added) probeProxyRoutes.delete(host);
    if (probeProxyDepth === 0) {
      globalThis.fetch = probeProxyOriginalFetch!;
      probeProxyOriginalFetch = undefined;
    }
  }
}

export async function probeFishModel(provider: string, model: string, options: ModelProbeOptions = {}): Promise<ModelProbeResult> {
  const config = loadProviderConfig(provider, {
    modelId: model,
    ...(options.modelsPath ? { modelsPath: options.modelsPath } : {}),
    ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
  });
  return probeModelConfig(config, options);
}
