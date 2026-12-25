import type { Logger } from "../domain/ports.ts";
import type { DrawRemoteProviderId } from "../domain/ports_ext.ts";
import { HttpBrowserSidecarClient } from "./browser_sidecar.ts";
import { HttpComfyUiClient } from "./comfyui_client.ts";
import { FileMemeStore } from "./file_meme_store.ts";
import { FileReminderStore } from "./file_reminder_store.ts";
import { FileSlangStore } from "./file_slang_store.ts";
import { FileWatchlistStore } from "./file_watchlist_store.ts";
import {
  DEFAULT_DAILYHOT_BASE_URL,
  DEFAULT_SIXTY_BASE_URL,
  HttpHotlistClient,
} from "./http_hotlist_client.ts";
import { HttpRemoteDrawClient, type RemoteDrawProviderConfig } from "./http_remote_draw_client.ts";
import { DEFAULT_SANDBOX_BASE_URL, HttpSandboxClient } from "./http_sandbox_client.ts";
import { HttpAsrClient, HttpTtsClient } from "./http_voice_client.ts";
import { HttpRendererClient } from "./renderer_sidecar.ts";

export interface ProdAdapters {
  readonly reminderStore: FileReminderStore;
  readonly watchlistStore: FileWatchlistStore;
  readonly memeStore: FileMemeStore;
  readonly slangStore: FileSlangStore;
  readonly hotlistClient: HttpHotlistClient;
  readonly asrClient: HttpAsrClient | null;
  readonly ttsClient: HttpTtsClient | null;
  readonly remoteDrawClient: HttpRemoteDrawClient | null;
  readonly sandboxClient: HttpSandboxClient;
  readonly rendererClient: HttpRendererClient | null;
  readonly browserClient: HttpBrowserSidecarClient | null;
  readonly comfyUiClient: HttpComfyUiClient | null;
}

export interface CreateProdAdaptersOptions {
  readonly dataDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  readonly fetchImpl?: typeof fetch;
}

function readEnv(env: Readonly<Record<string, string | undefined>>, ...keys: string[]): string {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return "";
}

function safeCreate<T>(label: string, logger: Logger, factory: () => T): T | null {
  try {
    return factory();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`适配器 ${label} 初始化降级：${msg}`);
    return null;
  }
}

function buildRemoteDrawProviders(
  env: Readonly<Record<string, string | undefined>>,
): Partial<Record<DrawRemoteProviderId, RemoteDrawProviderConfig>> {
  const providers: Partial<Record<DrawRemoteProviderId, RemoteDrawProviderConfig>> = {};
  const specs: readonly { id: DrawRemoteProviderId; urlKey: string; keyEnv: string }[] = [
    { id: "gpt", urlKey: "OPENAI_DRAW_URL", keyEnv: "OPENAI_API_KEY" },
    { id: "gemini", urlKey: "GEMINI_DRAW_URL", keyEnv: "GEMINI_API_KEY" },
    { id: "wan", urlKey: "WAN_DRAW_URL", keyEnv: "DASHSCOPE_API_KEY" },
    { id: "qwen", urlKey: "QWEN_DRAW_URL", keyEnv: "DASHSCOPE_API_KEY" },
  ];
  for (const spec of specs) {
    const url = readEnv(env, spec.urlKey);
    if (!url) continue;
    const apiKey = readEnv(env, spec.keyEnv);
    providers[spec.id] = apiKey ? { url, apiKey } : { url };
  }
  return providers;
}

export function createProdAdapters(opts: CreateProdAdaptersOptions): ProdAdapters {
  const { dataDir, env, logger, fetchImpl } = opts;
  const baseFetch = fetchImpl ? { fetchImpl } : {};

  const reminderStore = new FileReminderStore(dataDir);
  const watchlistStore = new FileWatchlistStore(dataDir);
  const memeStore = new FileMemeStore(dataDir);
  const slangStore = new FileSlangStore(dataDir);

  const hotlistClient = new HttpHotlistClient({
    sixtyBaseUrl: readEnv(env, "SIXTY_URL") || DEFAULT_SIXTY_BASE_URL,
    dailyhotBaseUrl: readEnv(env, "DAILYHOT_URL") || DEFAULT_DAILYHOT_BASE_URL,
    ...baseFetch,
  });

  const asrUrl = readEnv(env, "ASR_URL", "ASR_BASE_URL");
  const asrClient = asrUrl
    ? safeCreate("asr", logger, () => {
        const apiKey = readEnv(env, "ASR_API_KEY");
        const model = readEnv(env, "ASR_MODEL");
        return new HttpAsrClient({
          baseUrl: asrUrl,
          ...(apiKey ? { apiKey } : {}),
          ...(model ? { model } : {}),
          ...baseFetch,
        });
      })
    : null;

  const gptSovitsUrl = readEnv(env, "GPT_SOVITS_URL");
  const qwenTtsUrl = readEnv(env, "QWEN_TTS_URL");
  const ttsClient =
    gptSovitsUrl || qwenTtsUrl
      ? safeCreate("tts", logger, () => {
          const apiKey = readEnv(env, "TTS_API_KEY");
          return new HttpTtsClient({
            ...(gptSovitsUrl ? { gptSovitsUrl } : {}),
            ...(qwenTtsUrl ? { qwenTtsUrl } : {}),
            ...(apiKey ? { apiKey } : {}),
            ...baseFetch,
          });
        })
      : null;

  const drawProviders = buildRemoteDrawProviders(env);
  const remoteDrawClient =
    Object.keys(drawProviders).length > 0
      ? safeCreate(
          "remote_draw",
          logger,
          () => new HttpRemoteDrawClient({ providers: drawProviders, ...baseFetch }),
        )
      : null;

  const sandboxToken = readEnv(env, "SANDBOX_TOKEN");
  const sandboxClient = new HttpSandboxClient({
    baseUrl: readEnv(env, "SANDBOX_URL") || DEFAULT_SANDBOX_BASE_URL,
    ...(sandboxToken ? { token: sandboxToken } : {}),
    ...baseFetch,
  });

  const rendererUrl = readEnv(env, "RENDERER_URL");
  const rendererClient = rendererUrl
    ? safeCreate("renderer", logger, () => {
        const token = readEnv(env, "RENDERER_TOKEN");
        return new HttpRendererClient({
          baseUrl: rendererUrl,
          ...(token ? { token } : {}),
          ...baseFetch,
        });
      })
    : null;

  const browserUrl = readEnv(env, "BROWSER_SERVER_URL");
  const browserClient = browserUrl
    ? safeCreate("browser", logger, () => {
        const token = readEnv(env, "BROWSER_SERVER_TOKEN");
        return new HttpBrowserSidecarClient({
          baseUrl: browserUrl,
          ...(token ? { token } : {}),
          ...baseFetch,
        });
      })
    : null;

  const comfyUiUrl = readEnv(env, "COMFYUI_URL");
  const comfyUiClient = comfyUiUrl
    ? safeCreate(
        "comfyui",
        logger,
        () => new HttpComfyUiClient({ baseUrl: comfyUiUrl, ...baseFetch }),
      )
    : null;

  return {
    reminderStore,
    watchlistStore,
    memeStore,
    slangStore,
    hotlistClient,
    asrClient,
    ttsClient,
    remoteDrawClient,
    sandboxClient,
    rendererClient,
    browserClient,
    comfyUiClient,
  };
}
