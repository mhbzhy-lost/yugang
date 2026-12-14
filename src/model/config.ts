/**
 * 模型配置与凭据都是本机文件（gitignore，不进 git），模板进仓库。
 *
 * 两件事分开：
 *   config/models.json           provider 地址、角色（main / vision / vision_fallback / image）、模型清单、兼容值；
 *                                可选 models.byGroup 按群覆盖会话级角色（未覆盖的角色 / 未列进的会话一律回落全局）；
 *                                模板是 config/models.example.json（进仓库），首次使用 cp 一份再改
 *   config/auth.json             只有 API key —— gitignore，由 `npm run creds` 写，权限 0600
 *
 * 模型选择只有一个入口：config/models.json 的 models 角色表。没有环境变量、没有启动参数，
 * 鱼自己（read / config）也能看到并修改；改完用 restart 工具生效。
 */
import { parseChatAddress } from "../channel/address.ts";
import { MODELS_CONFIG_PATH } from "../paths.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type SupportedProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export const SUPPORTED_PROVIDER_APIS: readonly SupportedProviderApi[] = Object.freeze([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

export const DEFAULT_BASE_URLS: Readonly<Record<SupportedProviderApi, string>> = Object.freeze({
  "openai-completions": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com",
  "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
});

export function isSupportedProviderApi(value: unknown): value is SupportedProviderApi {
  return typeof value === "string" && (SUPPORTED_PROVIDER_APIS as readonly string[]).includes(value);
}

export interface ProviderModelConfig {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  compat?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, unknown>;
}

export interface ProviderSseTimeoutConfig {
  /** 等待 SSE 首个实际内容事件超时（秒，1–600）；省略走全局默认 25s。 */
  firstEventSeconds?: number;
  /** 收到首包后任意两事件间隔超时（秒，1–600）；省略走全局默认 5s。 */
  chunkIdleSeconds?: number;
}

export interface ProviderConfig {
  /** 标准协议：openai-completions（默认）/ openai-responses / anthropic-messages / google-generative-ai。 */
  api?: string;
  baseUrl?: string;
  compat?: Record<string, unknown>;
  /** provider 级代理：配了它就这一个 provider 的全部请求走代理，其它 provider 仍直连。 */
  proxy?: string;
  /** provider 级分阶段 SSE 无响应超时覆盖（适合本地长 prefill 模型）；省略走全局默认 25s / 5s。 */
  sseTimeout?: ProviderSseTimeoutConfig;
  models: ProviderModelConfig[];
}

export type ModelRole = "main" | "vision" | "image" | "wan_image" | "vision_fallback" | "embedding" | "drawer" | "browser";

export type FallbackModelRole = "main" | "vision" | "drawer" | "browser";

export const FALLBACK_ROLES: readonly FallbackModelRole[] = Object.freeze(["main", "vision", "drawer", "browser"]);

export interface RoleRef {
  provider: string;
  model: string;
}

export type FallbacksFile = Partial<Record<FallbackModelRole, RoleRef[]>>;

export type GroupFallbacksOverrideFile = Partial<Record<FallbackModelRole, RoleRef[] | null>>;

export interface EmbeddingRoleRef extends RoleRef {
  dimensions?: number; // 64–2048，缺省 512
}

/** models.byGroup 里允许出现的角色（文件形状）：会话级角色都可按群覆盖；embedding 全局独占，写进来直接拒启。 */
export type GroupModelRole = "main" | "vision" | "vision_fallback" | "drawer" | "browser" | "image" | "wan_image";

/** models.byGroup[群键] 的文件形状：全部可选，只写要覆盖的角色；vision_fallback / wan_image / fallbacks.* 可写 null 显式禁用。 */
export interface GroupModelsOverrideFile {
  main?: RoleRef;
  vision?: RoleRef;
  vision_fallback?: RoleRef | null;
  drawer?: RoleRef;
  browser?: RoleRef;
  image?: RoleRef;
  wan_image?: RoleRef | null;
  fallbacks?: GroupFallbacksOverrideFile;
}

export interface ModelsFile {
  models?: Partial<Record<ModelRole, RoleRef>> & {
    embedding?: EmbeddingRoleRef;
    fallbacks?: FallbacksFile;
    /** 按群覆盖（群键 → 角色覆盖）；键：QQ 群用裸数字群号，其他平台 `<platform>:<id>`。 */
    byGroup?: Record<string, GroupModelsOverrideFile>;
  };
  providers: Record<string, ProviderConfig>;
}

export interface FishModelConfig {
  providerId: string;
  modelId: string;
  baseUrl: string;
  /** provider 的标准 api 形状。 */
  api: SupportedProviderApi;
  models: ProviderModelConfig[];
  /** 只在内存里用；不要打印、不要写文件、不要进 prompt。 */
  key: string;
  keySource: string;
  /** 配置文件本身的位置，方便排查。 */
  configSource: string;
  /** 凭据文件（config/auth.json）位置：qwen-tts 与 searchKey 等附属模块同源读取。 */
  credentialsPath: string;
  /** provider 级代理；空 = 直连。只影响这个 provider 的域名。 */
  proxy?: string;
  /** provider 级分阶段 SSE 无响应超时（毫秒）；省略走全局默认 25s / 5s。 */
  sseTimeout?: { firstEventTimeoutMs?: number; chunkIdleTimeoutMs?: number };
}

/** 与 fish-config 的 ThinkingLevel 结构一致（就地声明避开循环 import）。 */
export type ResolvedThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 从低到高的候选顺序：true 取第一个可用的。 */
const THINKING_ASC: readonly ResolvedThinking[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

function modelEntry(config: FishModelConfig): ProviderModelConfig | undefined {
  return config.models.find((m) => m.id === config.modelId);
}

/** 判断模型配置是否支持图片输入（四大标准协议且声明 input 含 "image"）。 */
export function modelSupportsImage(config: FishModelConfig): boolean {
  if (!isSupportedProviderApi(config.api)) return false;
  return modelEntry(config)?.input?.includes("image") ?? false;
}

/**
 * 思考两态 → 具体档位。provider 差异全部交给模型自带的 thinkingLevelMap。
 *
 *   false → "off"（发什么字段由 SDK 按 thinkingFormat / 协议决定）
 *   true  → 该模型 thinkingLevelMap 里**最低的非 null 档**；没配映射时回落 low
 */
export function resolveThinking(thinking: boolean, config: FishModelConfig): ResolvedThinking {
  if (!thinking) return "off";
  const map = modelEntry(config)?.thinkingLevelMap;
  if (map) {
    for (const level of THINKING_ASC) {
      if (typeof map[level] === "string") return level;
    }
  }
  return "low";
}

/**
 * thinking=false 时该模型能不能真关思考；不能则返回告警文案。
 */
export function thinkingOffWarning(config: FishModelConfig): string | undefined {
  const md = modelEntry(config);
  if (!md?.reasoning) return undefined;
  const label = `${config.providerId}/${config.modelId}`;
  const off = md.thinkingLevelMap?.["off"];

  if (config.api !== "openai-completions") {
    return off === null ? `${label} 声明不支持关思考（thinkingLevelMap.off=null），thinking=false 对它无效` : undefined;
  }

  const compat = md.compat ?? {};
  const fmt = compat["thinkingFormat"];
  const offText = JSON.stringify(off) ?? "缺失";

  if (fmt === "zai" || fmt === "qwen" || fmt === "qwen-chat-template" || fmt === "together") return undefined;
  if (fmt === "deepseek" || fmt === "openrouter" || fmt === "string-thinking") {
    return off === null ? `${label} 声明不支持关思考（thinkingLevelMap.off=null），thinking=false 对它无效` : undefined;
  }
  if (fmt === "ant-ling") return `${label} 的 ant-ling 通道 off 时不发字段，thinking=false 关不掉`;
  if (fmt === "chat-template") return undefined;

  if (compat["supportsReasoningEffort"] !== true) {
    return `${label} 未声明 supportsReasoningEffort，off 无字段可发；能不能关取决于服务端默认`;
  }
  if (typeof off !== "string") {
    return `${label} 的 thinkingLevelMap.off 不是字符串（当前 ${offText}），SDK 将不发 reasoning_effort，` +
      `服务端按默认档跑——thinking=false 实际关不掉，请把 off 映射成该 API 接受的关闭值`;
  }
  return undefined;
}

export interface EmbeddingModelConfig {
  provider: string;
  modelId: string;
  baseUrl: string;
  /** 从 auth.json 的 `{ type: "api_key", key }` 读取 `.key`；缺失凭据时为空串，不阻断启动；只驻留内存，绝不打印。 */
  apiKey: string;
  dimensions: number;
  proxy?: string;
}

export interface FishModelsSelection {
  /** 主对话模型；必填。 */
  main: FishModelConfig;
  /** 看图 / 看视频的模型；省略时与 main 完全相同。 */
  vision: FishModelConfig;
  /** 看图兜底模型：主视觉 failed/filtered 时再试一轮；省略 = 无兜底（不隐式兜底）。 */
  visionFallback?: FishModelConfig;
  /** 本地 draw 工具的云端专职画图 Agent（models.drawer）；省略时与 main 完全相同。 */
  drawer: FishModelConfig;
  /** 隔离浏览器子代理（models.browser）；省略时与 main 完全相同。 */
  browser: FishModelConfig;
  /** 角色级有序兜底链（已按顺序去重并剔除与各自当前主角色相同的项）。 */
  fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]>;
  /**
   * 远程生图角色（兼容保留，2026-11-25 起运行时不再消费）：画图模型与通道已收归 fish.config.json 的 drawRemote 热配置，
   * draw_remote 按 drawRemote.provider 直接读 providers 里的端点与代理。保留解析只为旧 models.json 不拒启、ping 仍可展示。
   */
  image?: { provider: string; modelId: string; proxy?: string };
  /** 百炼 Token Plan Wan 通道（models.wan_image）：wan_gif（视频转 GIF）消费；省略 = wan_gif 不可用。 */
  wanImage?: { provider: string; modelId: string; apiKey: string; baseUrl: string; proxy?: string };
  /** 向量检索模型（models.embedding）：热梗百科（slang）可选消费；省略或无 key 时降级为词面/FTS5 检索。 */
  embedding?: EmbeddingModelConfig;
  /** 按群覆盖（models.byGroup）；缺省或空对象时不挂该字段，保持旧的 FishModelsSelection 形状。 */
  byGroup?: Record<string, GroupModelsOverride>;
}

/** models.byGroup 的单群覆盖（已解析）：字段缺席 = 未覆盖（回落全局）。 */
export interface GroupModelsOverride {
  main?: FishModelConfig;
  vision?: FishModelConfig;
  /** undefined = 未覆盖（回落全局）；null = 显式禁用该群兜底。 */
  visionFallback?: FishModelConfig | null;
  drawer?: FishModelConfig;
  browser?: FishModelConfig;
  /** undefined = 未覆盖（回落全局）；null 或 [] = 显式禁用该群对应角色的兜底。 */
  fallbacks?: Partial<Record<FallbackModelRole, readonly FishModelConfig[] | null>>;
  image?: { provider: string; modelId: string; proxy?: string };
  /** undefined = 未覆盖（回落全局）；null = 显式禁用该群 wan_gif。 */
  wanImage?: FishModelsSelection["wanImage"] | null;
}

/** 某个会话最终生效的全角色表：群覆盖命中优先，否则全局；可选角色缺席即禁用。 */
export interface ResolvedGroupModels {
  main: FishModelConfig;
  vision: FishModelConfig;
  visionFallback?: FishModelConfig;
  drawer: FishModelConfig;
  browser: FishModelConfig;
  fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]>;
  image?: FishModelsSelection["image"];
  wanImage?: FishModelsSelection["wanImage"];
}

export interface LoadOptions {
  /** 默认 ./config/models.json。 */
  modelsPath?: string;
  /** 默认和 models.json 同目录的 auth.json。 */
  credentialsPath?: string;
}

export interface ProviderLoadOptions extends LoadOptions {
  /** 缺省取该 provider 的第一个模型（运维脚本只关心 provider 与凭据）。 */
  modelId?: string;
}

const ROLES: readonly ModelRole[] = ["main", "vision", "image", "wan_image", "vision_fallback", "embedding", "drawer", "browser"];

function defaultModelsPath(): string {
  return MODELS_CONFIG_PATH;
}

function defaultAuthPath(configSource: string): string {
  return join(dirname(configSource), "auth.json");
}

function readModelsFile(path: string): { file: ModelsFile; configSource: string } {
  const configSource = resolve(path);
  if (!existsSync(configSource)) {
    throw new Error(`找不到模型配置：${configSource}（先 cp 一份 config/models.example.json）`);
  }
  const file = JSON.parse(readFileSync(configSource, "utf8")) as ModelsFile;
  if (!file || typeof file !== "object") throw new Error("models.json 不是对象");
  if (!file.providers || typeof file.providers !== "object") throw new Error("models.json 缺少 providers");
  return { file, configSource };
}

function roleRef(roles: Partial<Record<ModelRole, RoleRef>>, role: ModelRole): RoleRef {
  const ref = roles[role];
  if (!ref || !ref.provider || !ref.model) throw new Error(`models.${role} 必须同时写 provider 和 model`);
  return ref;
}

/**
 * 读角色表（运行时唯一入口）。
 * 严格：旧 default 键、未知角色、缺失 provider、退役 auth/api 都直接报错，不做静默默认。
 */
export function loadFishModels(options: LoadOptions = {}): FishModelsSelection {
  const { file, configSource } = readModelsFile(options.modelsPath ?? defaultModelsPath());
  if ("default" in file) {
    throw new Error("config/models.json 的 default 已废弃：改成 models.main（可选 models.vision / models.vision_fallback / models.image / models.drawer / models.browser）");
  }
  const roles = file.models;
  if (!roles || typeof roles !== "object") throw new Error("config/models.json 缺少 models（至少要写 models.main）");
  for (const key of Object.keys(roles)) {
    if (key !== "byGroup" && key !== "fallbacks" && !ROLES.includes(key as ModelRole)) {
      throw new Error(`models 里不认识的角色：${key}`);
    }
  }

  const mainRef = roleRef(roles, "main");
  const credentialsPath = options.credentialsPath ?? defaultAuthPath(configSource);

  // 同一 {provider, model} 只建一份 FishModelConfig：全局角色之间、全局与 byGroup 之间都共用同一对象。
  const builtByRef = new Map<string, FishModelConfig>();
  const shared = (where: string, ref: RoleRef): FishModelConfig => {
    const cacheKey = `${ref.provider}\0${ref.model}`;
    const hit = builtByRef.get(cacheKey);
    if (hit) return hit;
    const built = buildConfig(file.providers, configSource, credentialsPath, where, ref);
    builtByRef.set(cacheKey, built);
    return built;
  };
  const main = shared("models.main", mainRef);

  const visionRef = roles.vision ?? mainRef;
  const vision = visionRef.provider === mainRef.provider && visionRef.model === mainRef.model
    ? main
    : shared("models.vision", visionRef);

  let visionFallback: FishModelConfig | undefined;
  if (roles.vision_fallback) {
    const fallbackRef = roleRef(roles, "vision_fallback");
    visionFallback = fallbackRef.provider === mainRef.provider && fallbackRef.model === mainRef.model
      ? main
      : fallbackRef.provider === visionRef.provider && fallbackRef.model === visionRef.model
        ? vision
        : shared("models.vision_fallback", fallbackRef);
  }

  const drawerRef = roles.drawer ?? mainRef;
  const drawer = sameRef(drawerRef, mainRef)
    ? main
    : sameRef(drawerRef, visionRef)
      ? vision
      : visionFallback && sameRef(drawerRef, roleRef(roles, "vision_fallback"))
        ? visionFallback
        : shared("models.drawer", drawerRef);

  const browserRef = roles.browser ?? mainRef;
  const browser = sameRef(browserRef, mainRef)
    ? main
    : sameRef(browserRef, visionRef)
      ? vision
      : visionFallback && sameRef(browserRef, roleRef(roles, "vision_fallback"))
        ? visionFallback
        : sameRef(browserRef, drawerRef)
          ? drawer
          : shared("models.browser", browserRef);

  let wanImage: FishModelsSelection["wanImage"];
  if (roles.wan_image) wanImage = buildWanImage(file.providers, credentialsPath, "models.wan_image", roleRef(roles, "wan_image"));

  let image: FishModelsSelection["image"];
  if (roles.image) image = buildImage(file.providers, "models.image", roleRef(roles, "image"));

  let embedding: FishModelsSelection["embedding"];
  if (roles.embedding) {
    const embRef = roleRef(roles, "embedding") as EmbeddingRoleRef;
    const embProvider = file.providers[embRef.provider];
    if (!embProvider) throw new Error(`models.embedding 的 provider 不在 providers 里：${embRef.provider}`);
    const baseUrl = typeof embProvider.baseUrl === "string" ? embProvider.baseUrl.trim() : "";
    if (!baseUrl) throw new Error(`models.embedding 的 provider「${embRef.provider}」缺少 baseUrl`);
    const dimensions = embRef.dimensions === undefined ? 512 : embRef.dimensions;
    if (!Number.isInteger(dimensions) || dimensions < 64 || dimensions > 2048) {
      throw new Error(`models.embedding.dimensions 必须为 64..2048 的整数（收到 ${String(embRef.dimensions)}）`);
    }
    const stored = readCredentialFile(credentialsPath, embRef.provider);
    const apiKey = stored?.type === "api_key" ? stored.key : "";
    embedding = {
      provider: embRef.provider,
      modelId: embRef.model,
      baseUrl,
      apiKey,
      dimensions,
      ...(embProvider.proxy ? { proxy: embProvider.proxy } : {}),
    };
  }

  const rawGlobalFallbacks = (roles as { fallbacks?: unknown }).fallbacks;
  const parsedGlobalFallbacks = rawGlobalFallbacks === undefined
    ? undefined
    : parseFallbacksBlock(rawGlobalFallbacks, "models.fallbacks", shared, { allowNull: false, rejectEmptyObject: false });
  if (roles.vision_fallback !== undefined && parsedGlobalFallbacks?.vision !== undefined) {
    throw new Error("models.vision_fallback 与 models.fallbacks.vision 不能同时配置（请统一使用其中一种写法）");
  }
  const fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]> = {
    main: dedupeFallbackChain(main, parsedGlobalFallbacks?.main ?? []),
    vision: dedupeFallbackChain(vision, parsedGlobalFallbacks?.vision ?? (visionFallback ? [visionFallback] : [])),
    drawer: dedupeFallbackChain(drawer, parsedGlobalFallbacks?.drawer ?? []),
    browser: dedupeFallbackChain(browser, parsedGlobalFallbacks?.browser ?? []),
  };
  const resolvedVisionFallback = fallbacks.vision[0];

  const byGroup = roles.byGroup === undefined ? undefined : loadByGroup(roles.byGroup, file.providers, credentialsPath, shared);

  return {
    main,
    vision,
    ...(resolvedVisionFallback ? { visionFallback: resolvedVisionFallback } : {}),
    drawer,
    browser,
    fallbacks,
    ...(image ? { image } : {}),
    ...(wanImage ? { wanImage } : {}),
    ...(embedding ? { embedding } : {}),
    ...(byGroup ? { byGroup } : {}),
  };
}

/**
 * 按 provider 名读一份配置：给运维脚本与 models_probe 的真实连通性探测用。
 * 不要用它替代运行时的角色选择——正常对话只走 loadFishModels 的角色表。
 */
export function loadProviderConfig(providerId: string, options: ProviderLoadOptions = {}): FishModelConfig {
  const { file, configSource } = readModelsFile(options.modelsPath ?? defaultModelsPath());
  const provider = file.providers[providerId];
  if (!provider) throw new Error(`models.json 里没有 provider：${providerId}`);
  if (!Array.isArray(provider.models)) {
    throw new Error(`models.json 的 provider「${providerId}」缺少 models 数组`);
  }
  const modelId = options.modelId ?? provider.models[0]?.id ?? "";
  const credentialsPath = options.credentialsPath ?? defaultAuthPath(configSource);
  return buildConfig(file.providers, configSource, credentialsPath, undefined, { provider: providerId, model: modelId });
}

/** wan_image 角色解析（全局与 byGroup 共用）：provider 必须存在、auth.json 必须有 api_key、剥掉 /compatible-mode/v1 后缀、保留 provider 代理。 */
function buildWanImage(
  providers: Record<string, ProviderConfig>,
  credentialsPath: string,
  where: string,
  ref: RoleRef,
): NonNullable<FishModelsSelection["wanImage"]> {
  const provider = providers[ref.provider];
  if (!provider) throw new Error(`${where} 的 provider 不在 providers 里：${ref.provider}`);
  const stored = readCredentialFile(credentialsPath, ref.provider);
  const apiKey = stored?.type === "api_key" ? stored.key : undefined;
  if (!apiKey) throw new Error(`${where} 没有可用 API key：${credentialsPath}`);
  const baseUrl = (provider.baseUrl ?? "").replace(/\/compatible-mode\/v1\/?$/, "");
  return { provider: ref.provider, modelId: ref.model, apiKey, baseUrl, ...(provider.proxy ? { proxy: provider.proxy } : {}) };
}

/** image 角色解析（全局与 byGroup 共用，兼容保留）：只校验 provider 存在并保留其代理。 */
function buildImage(
  providers: Record<string, ProviderConfig>,
  where: string,
  ref: RoleRef,
): NonNullable<FishModelsSelection["image"]> {
  const provider = providers[ref.provider];
  if (!provider) throw new Error(`${where} 的 provider 不在 providers 里：${ref.provider}`);
  return { provider: ref.provider, modelId: ref.model, ...(provider.proxy ? { proxy: provider.proxy } : {}) };
}

const QQ_GROUP_KEY = /^\d+$/;
export const GROUP_ROLES: readonly GroupModelRole[] = ["main", "vision", "vision_fallback", "drawer", "browser", "image", "wan_image"];

/** byGroup 群键校验：QQ 群用裸数字群号，其他平台 `<platform>:<id>`（与 parseChatAddress 合法平台表同源）；直接贴 chatKey 或带 #人格 后缀一律拒启并指路。 */
export function assertGroupKey(key: string): void {
  if (QQ_GROUP_KEY.test(key)) return;
  const sep = key.indexOf(":");
  if (sep > 0 && !/\s/.test(key)) {
    const prefix = key.slice(0, sep);
    const id = key.slice(sep + 1);
    if (prefix === "qq") {
      throw new Error(`models.byGroup 的群键「${key}」不合法：QQ 群请直接用裸数字群号（如 "123456"）`);
    }
    if (!id.includes(":") && !id.includes("#") && parseChatAddress(`${prefix}:group:${id}`) !== undefined) {
      return;
    }
  }
  throw new Error(
    `models.byGroup 的群键「${key}」不合法：QQ 群用裸数字群号（如 "123456"），其他平台用 <platform>:<id>（如 "wechat:room1"）；不要写 chatKey、未注册平台或 #人格 后缀`,
  );
}

function dedupeFallbackChain(primary: FishModelConfig, chain: readonly FishModelConfig[]): readonly FishModelConfig[] {
  const seen = new Set<string>([`${primary.providerId}\0${primary.modelId}`]);
  const out: FishModelConfig[] = [];
  for (const item of chain) {
    const key = `${item.providerId}\0${item.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseFallbacksBlock<TAllowNull extends boolean>(
  raw: unknown,
  where: string,
  shared: (where: string, ref: RoleRef) => FishModelConfig,
  opts: { allowNull: TAllowNull; rejectEmptyObject: boolean },
): Partial<Record<FallbackModelRole, TAllowNull extends true ? readonly FishModelConfig[] | null : readonly FishModelConfig[]>> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${where} 必须是对象（角色 → 兜底模型数组）`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (opts.rejectEmptyObject && entries.length === 0) {
    throw new Error(`${where} 不能为空对象（至少配置一个角色或删除 fallbacks）`);
  }
  const result: Partial<Record<FallbackModelRole, readonly FishModelConfig[] | null>> = {};
  for (const [role, value] of entries) {
    if (!(FALLBACK_ROLES as readonly string[]).includes(role)) {
      throw new Error(`${where} 不支持角色「${role}」（仅支持 ${FALLBACK_ROLES.join(" / ")}）`);
    }
    const typedRole = role as FallbackModelRole;
    if (value === null) {
      if (!opts.allowNull) {
        throw new Error(`${where}.${role} 不能为 null（全局兜底链请写数组，如 []）`);
      }
      result[typedRole] = null;
      continue;
    }
    if (!Array.isArray(value)) {
      throw new Error(`${where}.${role} 必须是模型引用数组`);
    }
    const list: FishModelConfig[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i] as RoleRef | null | undefined;
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.provider !== "string" || !item.provider || typeof item.model !== "string" || !item.model) {
        throw new Error(`${where}.${role}[${i}] 必须同时写 provider 和 model`);
      }
      list.push(shared(`${where}.${role}[${i}]`, item));
    }
    result[typedRole] = list;
  }
  return result as Partial<Record<FallbackModelRole, TAllowNull extends true ? readonly FishModelConfig[] | null : readonly FishModelConfig[]>>;
}

/**
 * 解析 models.byGroup：逐群逐角色严格校验，任何一处不合法直接拒启（与全局角色表同款口径，不做静默剔除）。
 * embedding 是全进程共享的向量索引，不能按群分化，写进来直接报错。
 */
function loadByGroup(
  raw: unknown,
  providers: Record<string, ProviderConfig>,
  credentialsPath: string,
  shared: (where: string, ref: RoleRef) => FishModelConfig,
): Record<string, GroupModelsOverride> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("models.byGroup 必须是对象（群键 → 角色覆盖）");
  }
  const byGroup: Record<string, GroupModelsOverride> = {};
  for (const [groupKey, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    assertGroupKey(groupKey);
    const where = `models.byGroup["${groupKey}"]`;
    if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`${where} 必须是对象（只写要覆盖的角色）`);
    }
    const entry = rawEntry as Record<string, unknown>;
    const entryRoles = Object.keys(entry);
    if (entryRoles.length === 0) {
      throw new Error(`${where} 不能为空对象（至少覆盖一个角色）`);
    }
    for (const role of entryRoles) {
      if (role === "embedding") {
        throw new Error(
          `${where} 里的 embedding 是全局独占角色：向量索引（表情包 / 记忆 / 热梗百科）全进程共享同一份，不能按群覆盖，请只写在 models.embedding`,
        );
      }
      if (role !== "fallbacks" && !(GROUP_ROLES as readonly string[]).includes(role)) {
        throw new Error(`${where} 里不认识的角色：${role}`);
      }
    }

    const refOf = (role: GroupModelRole): RoleRef => {
      const value = entry[role];
      const ref = value as RoleRef;
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof ref.provider !== "string" || !ref.provider || typeof ref.model !== "string" || !ref.model) {
        throw new Error(`${where}.${role} 必须同时写 provider 和 model（该角色不接受 null；只有 vision_fallback / wan_image 可写 null 显式禁用）`);
      }
      return ref;
    };

    const override: GroupModelsOverride = {};
    if (entry.main !== undefined) override.main = shared(`${where}.main`, refOf("main"));
    if (entry.vision !== undefined) override.vision = shared(`${where}.vision`, refOf("vision"));
    if (entry.vision_fallback !== undefined) {
      override.visionFallback = entry.vision_fallback === null ? null : shared(`${where}.vision_fallback`, refOf("vision_fallback"));
    }
    if (entry.drawer !== undefined) override.drawer = shared(`${where}.drawer`, refOf("drawer"));
    if (entry.browser !== undefined) override.browser = shared(`${where}.browser`, refOf("browser"));
    if (entry.fallbacks !== undefined) {
      override.fallbacks = parseFallbacksBlock(entry.fallbacks, `${where}.fallbacks`, shared, { allowNull: true, rejectEmptyObject: true });
    }
    if (entry.vision_fallback !== undefined && override.fallbacks?.vision !== undefined) {
      throw new Error(`${where}.vision_fallback 与 ${where}.fallbacks.vision 不能同时配置（请统一使用其中一种写法）`);
    }
    if (entry.image !== undefined) override.image = buildImage(providers, `${where}.image`, refOf("image"));
    if (entry.wan_image !== undefined) {
      override.wanImage = entry.wan_image === null ? null : buildWanImage(providers, credentialsPath, `${where}.wan_image`, refOf("wan_image"));
    }
    byGroup[groupKey] = override;
  }
  return Object.keys(byGroup).length > 0 ? byGroup : undefined;
}

/** byGroup 的群键（与 engage.byGroup 同口径）：QQ 群用裸群号，其他平台 `<platform>:<id>`；私聊 / 非法键 / worker 会话返回 undefined。 */
export function modelsGroupOverrideKey(chatKey: string): string | undefined {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.kind !== "group") return undefined;
  return address.platform === "qq" ? address.id : `${address.platform}:${address.id}`;
}

/** 可选角色合并：群条目写 null = 该群显式禁用（绝不被全局值顶回来）；省略才回落全局。 */
function optionalRole<T>(value: T | null | undefined, fallback: T | undefined): T | undefined {
  return value === null ? undefined : (value ?? fallback);
}

/**
 * 某个会话最终生效的全角色表：群覆盖命中优先，没覆盖的角色与没列进 byGroup 的会话（私聊 / worker / 未配置群）回落全局。
 * chatKey 可带 #人格 后缀（先剥离再查表）。
 */
export function resolveGroupModels(
  selection: Pick<FishModelsSelection, "main" | "vision" | "visionFallback" | "drawer" | "browser" | "image" | "wanImage" | "byGroup"> & {
    fallbacks?: Partial<Record<FallbackModelRole, readonly FishModelConfig[]>>;
  },
  chatKey?: string,
): ResolvedGroupModels {
  const groupKey = chatKey === undefined ? undefined : modelsGroupOverrideKey(chatKey);
  const override = groupKey !== undefined && selection.byGroup && Object.hasOwn(selection.byGroup, groupKey)
    ? selection.byGroup[groupKey]
    : undefined;
  const main = override?.main ?? selection.main;
  const vision = override?.vision ?? selection.vision;
  const drawer = override?.drawer ?? selection.drawer;
  const browser = override?.browser ?? selection.browser;

  const globalFallbacks = selection.fallbacks;
  const resolveRoleFallback = (role: FallbackModelRole, primary: FishModelConfig): readonly FishModelConfig[] => {
    const groupOverride = override?.fallbacks?.[role];
    let rawChain: readonly FishModelConfig[];
    if (role === "vision") {
      if (groupOverride !== undefined) {
        rawChain = groupOverride ?? [];
      } else if (override?.visionFallback !== undefined) {
        rawChain = override.visionFallback === null ? [] : [override.visionFallback];
      } else {
        rawChain = globalFallbacks?.vision ?? (selection.visionFallback ? [selection.visionFallback] : []);
      }
    } else {
      rawChain = groupOverride === undefined ? (globalFallbacks?.[role] ?? []) : (groupOverride ?? []);
    }
    return dedupeFallbackChain(primary, rawChain);
  };

  const fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]> = {
    main: resolveRoleFallback("main", main),
    vision: resolveRoleFallback("vision", vision),
    drawer: resolveRoleFallback("drawer", drawer),
    browser: resolveRoleFallback("browser", browser),
  };

  return {
    main,
    vision,
    visionFallback: fallbacks.vision[0],
    drawer,
    browser,
    fallbacks,
    image: optionalRole(override?.image, selection.image),
    wanImage: optionalRole(override?.wanImage, selection.wanImage),
  };
}

function sameRef(a: RoleRef, b: RoleRef): boolean {
  return a.provider === b.provider && a.model === b.model;
}

function buildConfig(
  providers: Record<string, ProviderConfig>,
  configSource: string,
  credentialsPath: string,
  /** 报错定位用（如 `models.main` / `models.byGroup["123"].main`）；运维脚本按 provider 构建时不给。 */
  where: string | undefined,
  ref: RoleRef,
): FishModelConfig {
  const provider = providers[ref.provider];
  if (!provider) {
    throw new Error(`${where ?? "provider"} 的 provider 不在 providers 里：${ref.provider}`);
  }
  const modelId = ref.model;
  if (!modelId) throw new Error(`${where ?? ref.provider} 缺少 model`);

  if ((provider as { auth?: unknown }).auth === "oauth") {
    throw new Error(`provider「${ref.provider}」的 auth: "oauth" 已退役，请改用 CLIProxyAPI + API key`);
  }
  const rawApi = provider.api ?? "openai-completions";
  if (!isSupportedProviderApi(rawApi)) {
    throw new Error(
      `provider「${ref.provider}」使用了不支持的 api「${rawApi}」（支持 ${SUPPORTED_PROVIDER_APIS.join(" / ")}；旧 OAuth 通道请改走 CLIProxyAPI）`,
    );
  }

  const stored = readCredentialFile(credentialsPath, ref.provider);
  const key = stored?.type === "api_key" ? stored.key : undefined;
  const sseTimeout = parseProviderSseTimeout(provider.sseTimeout, ref.provider);

  return {
    providerId: ref.provider,
    modelId,
    baseUrl: provider.baseUrl ?? "",
    api: rawApi,
    models: withCompat(provider.models, rawApi, provider.compat),
    key: key ?? "",
    keySource: credentialsPath,
    configSource,
    credentialsPath,
    ...(provider.proxy ? { proxy: provider.proxy } : {}),
    ...(sseTimeout ? { sseTimeout } : {}),
  };
}

const SSE_TIMEOUT_MIN_SECONDS = 1;
const SSE_TIMEOUT_MAX_SECONDS = 600;
const SSE_TIMEOUT_KEYS = new Set(["firstEventSeconds", "chunkIdleSeconds"]);

function parseProviderSseTimeout(
  raw: unknown,
  providerId: string,
): { firstEventTimeoutMs?: number; chunkIdleTimeoutMs?: number } | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`provider「${providerId}」的 sseTimeout 必须是对象（支持 firstEventSeconds / chunkIdleSeconds）`);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!SSE_TIMEOUT_KEYS.has(k)) {
      throw new Error(`provider「${providerId}」的 sseTimeout 包含不支持的键「${k}」（仅支持 firstEventSeconds / chunkIdleSeconds）`);
    }
  }
  const readSec = (field: "firstEventSeconds" | "chunkIdleSeconds"): number | undefined => {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val) || val < SSE_TIMEOUT_MIN_SECONDS || val > SSE_TIMEOUT_MAX_SECONDS) {
      throw new Error(
        `provider「${providerId}」的 sseTimeout.${field} 必须是 ${SSE_TIMEOUT_MIN_SECONDS}..${SSE_TIMEOUT_MAX_SECONDS} 的有限数值（收到 ${String(val)}）`,
      );
    }
    return Math.round(val * 1000);
  };
  const firstEventTimeoutMs = readSec("firstEventSeconds");
  const chunkIdleTimeoutMs = readSec("chunkIdleSeconds");
  if (firstEventTimeoutMs === undefined && chunkIdleTimeoutMs === undefined) return undefined;
  return {
    ...(firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs } : {}),
    ...(chunkIdleTimeoutMs !== undefined ? { chunkIdleTimeoutMs } : {}),
  };
}

export type StoredCredential = { type: "api_key"; key: string };

/** auth.json 的一个 provider 条目：仅认非空字符串或 `{ key }`，残留 `{ type: "oauth" }` 忽略返回 undefined。 */
export function readCredentialFile(path: string, providerId: string): StoredCredential | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`凭据文件 JSON 损坏（${path}）`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const entry = (parsed as Record<string, unknown>)[providerId];
  if (typeof entry === "string") {
    return entry.trim() ? { type: "api_key", key: entry } : undefined;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const rec = entry as Record<string, unknown>;
  if (rec["type"] === "oauth") return undefined;
  if (typeof rec["key"] === "string" && rec["key"].trim()) {
    return { type: "api_key", key: rec["key"] };
  }
  return undefined;
}

/** provider 级 compat 兜底：仅 openai-completions 注入默认 maxTokensField，其余协议只合并显式声明项。 */
function withCompat(
  models: ProviderModelConfig[],
  api: SupportedProviderApi,
  providerCompat?: Record<string, unknown>,
): ProviderModelConfig[] {
  if (api === "openai-completions") {
    const base = { maxTokensField: "max_tokens", ...(providerCompat ?? {}) };
    return models.map((model) => ({ ...model, compat: { ...base, ...model.compat } }));
  }
  return models.map((model) => {
    if (!providerCompat && !model.compat) return { ...model };
    return { ...model, compat: { ...(providerCompat ?? {}), ...(model.compat ?? {}) } };
  });
}

/** 打印用：不含任何 key 内容。 */
export function describeModel(config: FishModelConfig): Record<string, string | number> {
  return {
    provider: config.providerId,
    model: config.modelId,
    baseUrl: config.baseUrl || DEFAULT_BASE_URLS[config.api],
    key: config.key ? `已加载 / ${config.key.length} 字符` : "缺失",
    api: config.api,
    keySource: config.keySource,
    models: config.models.map((m) => m.id).join(", "),
    config: config.configSource,
  };
}
