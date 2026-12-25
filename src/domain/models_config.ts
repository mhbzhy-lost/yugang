import { isValidQqId } from "./session_key.ts";

export interface ModelRef {
  provider: string;
  model: string;
}

export interface ProviderConfig {
  baseUrl: string;
  api?: string;
  proxy?: string;
}

export type ModelRole =
  | "main"
  | "vision"
  | "vision_fallback"
  | "drawer"
  | "browser"
  | "subagent"
  | "wan_image"
  | "image"
  | "embedding"
  | "asr";

export interface ModelsSection {
  main: ModelRef;
  vision?: ModelRef;
  vision_fallback?: ModelRef;
  drawer?: ModelRef;
  browser?: ModelRef;
  subagent?: ModelRef;
  wan_image?: ModelRef;
  image?: ModelRef;
  embedding?: ModelRef;
  asr?: ModelRef;
  fallbacks?: Partial<Record<ModelRole, ModelRef[]>>;
  byGroup?: Record<string, Partial<Record<ModelRole, ModelRef>>>;
}

export interface ModelsConfig {
  models: ModelsSection;
  providers: Record<string, ProviderConfig>;
}

export interface ParsedEnv {
  onebotWsUrl: string;
  onebotToken: string;
  masterQq: string;
  groups: string[] | null;
  protocolQq: string;
  qqEnabled: boolean;
  isContainer: boolean;
  comfyuiUrl?: string;
  localDrawLlmUrl?: string;
  rendererUrl?: string;
  rendererToken?: string;
  browserServerUrl?: string;
  browserServerToken?: string;
  browserProxy?: string;
}

export interface EnvValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  parsed: ParsedEnv;
}

const KNOWN_ROLES = new Set(
  "main,vision,vision_fallback,drawer,browser,subagent,wan_image,image,embedding,asr".split(","),
);
const FORBIDDEN_BY_GROUP = new Set(["embedding", "asr"]);
const OTHER_PLATFORM_RE = /^(?!qq:)[a-z0-9_-]+:[^\s:]+$/;
const DELETED_ENV_KEYS = ["COOLDOWN_MS", "DAILY_QUOTA", "QUIET_HOURS"];
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isStrictComfyUrl(rawUrl: string): boolean {
  if (rawUrl.includes("?") || rawUrl.includes("#")) return false;
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === "http:" &&
      u.hostname === "127.0.0.1" &&
      u.username === "" &&
      u.password === "" &&
      u.pathname === "/" &&
      u.search === "" &&
      u.hash === ""
    );
  } catch {
    return false;
  }
}

export function validateEnv(env: Record<string, string | undefined>): EnvValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const k of DELETED_ENV_KEYS) {
    if (env[k] !== undefined) warnings.push(`环境变量 ${k} 已移除，写了不生效`);
  }
  const onebotWsUrl = (env.ONEBOT_WS_URL ?? "").trim();
  const masterQq = (env.MASTER_QQ ?? "").trim();
  const protocolQq = (env.PROTOCOL_QQ ?? "").trim();
  if (!onebotWsUrl) errors.push("缺少必填环境变量 ONEBOT_WS_URL");
  if (env.ONEBOT_TOKEN === undefined) errors.push("缺少必填环境变量 ONEBOT_TOKEN");
  if (!masterQq) errors.push("缺少必填环境变量 MASTER_QQ");
  if (!protocolQq) errors.push("缺少必填环境变量 PROTOCOL_QQ");

  let groups: string[] | null = null;
  if (env.GROUPS === undefined) errors.push("缺少必填环境变量 GROUPS");
  else {
    const t = env.GROUPS.trim();
    groups = t
      ? t
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  }

  const parsed: ParsedEnv = {
    onebotWsUrl,
    onebotToken: env.ONEBOT_TOKEN ?? "",
    masterQq,
    groups,
    protocolQq,
    qqEnabled: (env.QQ_ENABLED ?? "").trim().toLowerCase() !== "false",
    isContainer: env.YUGANG_CONTAINER === "1",
  };
  const comfy = (env.COMFYUI_URL ?? "").trim();
  if (comfy) {
    if (isStrictComfyUrl(comfy)) parsed.comfyuiUrl = comfy;
    else
      warnings.push(
        "COMFYUI_URL 仅接受 http://127.0.0.1[:port]（无 user/pass/path/query/hash），已忽略",
      );
  }
  const localDrawLlm = (env.LOCAL_DRAW_LLM_URL ?? "").trim();
  if (localDrawLlm) parsed.localDrawLlmUrl = localDrawLlm;
  const rUrl = (env.RENDERER_URL ?? "").trim();
  const rTok = (env.RENDERER_TOKEN ?? "").trim();
  if (rUrl && rTok) {
    parsed.rendererUrl = rUrl;
    parsed.rendererToken = rTok;
  } else if (rUrl || rTok) warnings.push("RENDERER_URL 与 RENDERER_TOKEN 缺一，按未配置处理");
  const bUrl = (env.BROWSER_SERVER_URL ?? "").trim();
  const bTok = (env.BROWSER_SERVER_TOKEN ?? "").trim();
  const bProxy = (env.BROWSER_PROXY ?? "").trim();
  if (bUrl && bTok) {
    parsed.browserServerUrl = bUrl;
    parsed.browserServerToken = bTok;
  } else if (bUrl || bTok) {
    warnings.push("BROWSER_SERVER_URL 与 BROWSER_SERVER_TOKEN 缺一，按未配置处理");
  }
  if (bProxy) parsed.browserProxy = bProxy;
  return { ok: errors.length === 0, errors, warnings, parsed };
}

function checkRef(
  raw: unknown,
  where: string,
  providers: Record<string, ProviderConfig>,
): ModelRef {
  if (!isObj(raw)) throw new Error(`${where} 必须是 {provider, model} 对象`);
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!provider || !model) throw new Error(`${where} 的 provider 和 model 必须成对非空`);
  if (!Object.hasOwn(providers, provider)) {
    throw new Error(`${where} 的 provider 不在 providers 里：${provider}`);
  }
  return { provider, model };
}

const PROTOCOL_ALIASES: Record<string, string> = {
  anthropic: "anthropic-messages",
  google: "google-generative-ai",
};
const VALID_PROTOCOLS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

function checkBaseUrl(id: string, baseUrl: string, api?: string): void {
  const n = baseUrl.replace(/\/+$/, "");
  if ((api === "openai-completions" || api === "openai-responses") && !n.endsWith("/v1")) {
    throw new Error(`providers.${id}.baseUrl (${api}) 必须以 /v1 结尾`);
  }
  if (api === "anthropic-messages" && n.endsWith("/v1")) {
    throw new Error(`providers.${id}.baseUrl (${api}) 不能带 /v1`);
  }
  if (api === "google-generative-ai" && !n.endsWith("/v1beta")) {
    throw new Error(`providers.${id}.baseUrl (${api}) 必须以 /v1beta 结尾`);
  }
}

export function validateModelsConfig(raw: unknown): ModelsConfig {
  if (!isObj(raw) || !isObj(raw.models)) {
    throw new Error("config/models.json 缺少 models（至少要写 models.main）");
  }
  if (!isObj(raw.providers)) throw new Error("config/models.json 缺少 providers");

  const providers: Record<string, ProviderConfig> = {};
  for (const [id, e] of Object.entries(raw.providers)) {
    if (!isObj(e) || typeof e.baseUrl !== "string" || !e.baseUrl.trim()) {
      throw new Error(`providers.${id} 缺少有效的 baseUrl`);
    }
    const baseUrl = e.baseUrl.trim();
    const rawApi = typeof e.api === "string" ? e.api.trim() : undefined;
    const api = rawApi ? (PROTOCOL_ALIASES[rawApi] ?? rawApi) : undefined;
    if (api && !VALID_PROTOCOLS.has(api)) {
      throw new Error(`providers.${id}.api 不支持：${rawApi}`);
    }
    checkBaseUrl(id, baseUrl, api);
    const p: ProviderConfig = { baseUrl };
    if (api) p.api = api;
    if (typeof e.proxy === "string" && e.proxy.trim()) p.proxy = e.proxy.trim();
    providers[id] = p;
  }

  const mRaw = raw.models;
  for (const k of Object.keys(mRaw)) {
    if (!KNOWN_ROLES.has(k) && k !== "fallbacks" && k !== "byGroup") {
      throw new Error(`models 里不认识的角色：${k}`);
    }
  }
  if (mRaw.main === undefined || mRaw.main === null) {
    throw new Error("config/models.json 缺少 models（至少要写 models.main）");
  }
  const models: ModelsSection = { main: checkRef(mRaw.main, "models.main", providers) };
  for (const k of KNOWN_ROLES) {
    if (k === "main" || mRaw[k] === undefined || mRaw[k] === null) continue;
    models[k as Exclude<ModelRole, "main">] = checkRef(mRaw[k], `models.${k}`, providers);
  }
  if (mRaw.fallbacks !== undefined && mRaw.fallbacks !== null) {
    if (!isObj(mRaw.fallbacks)) throw new Error("models.fallbacks 必须是对象");
    const fallbacks: Partial<Record<ModelRole, ModelRef[]>> = {};
    for (const [rk, list] of Object.entries(mRaw.fallbacks)) {
      if (!KNOWN_ROLES.has(rk)) throw new Error(`models 里不认识的角色：${rk}`);
      if (!Array.isArray(list)) throw new Error(`models.fallbacks.${rk} 必须是数组`);
      fallbacks[rk as ModelRole] = list.map((it, i) =>
        checkRef(it, `models.fallbacks.${rk}[${i}]`, providers),
      );
    }
    models.fallbacks = fallbacks;
  }
  if (models.vision_fallback !== undefined && models.fallbacks?.vision !== undefined) {
    throw new Error("models.vision_fallback 与 models.fallbacks.vision 不能同时配置");
  }
  if (mRaw.byGroup !== undefined && mRaw.byGroup !== null) {
    if (!isObj(mRaw.byGroup)) throw new Error("models.byGroup 必须是对象");
    const byGroup: Record<string, Partial<Record<ModelRole, ModelRef>>> = {};
    for (const [gk, e] of Object.entries(mRaw.byGroup)) {
      if (
        gk.toLowerCase().startsWith("wechat:") ||
        !(gk === "private" || isValidQqId(gk) || OTHER_PLATFORM_RE.test(gk))
      ) {
        throw new Error(`models.byGroup 的群键「${gk}」不合法：QQ 群请直接用裸数字群号`);
      }
      if (!isObj(e) || Object.keys(e).length === 0) {
        throw new Error(`models.byGroup.${gk} 必须是非空对象`);
      }
      const ov: Partial<Record<ModelRole, ModelRef>> = {};
      for (const [rk, v] of Object.entries(e)) {
        if (!KNOWN_ROLES.has(rk)) throw new Error(`models 里不认识的角色：${rk}`);
        if (FORBIDDEN_BY_GROUP.has(rk)) {
          throw new Error(`models.byGroup.${gk} 不允许配置 ${rk}`);
        }
        if (v !== null) ov[rk as ModelRole] = checkRef(v, `models.byGroup.${gk}.${rk}`, providers);
      }
      byGroup[gk] = ov;
    }
    models.byGroup = byGroup;
  }
  return { models, providers };
}

export function validateAuthConfig(
  authRaw: unknown,
  modelsConfig: ModelsConfig,
  authPath: string,
): Record<string, string> {
  const keys: Record<string, string> = {};
  const obj = isObj(authRaw) ? authRaw : {};
  for (const pid of Object.keys(modelsConfig.providers)) {
    const e = obj[pid];
    keys[pid] = isObj(e) && e.type === "api_key" && typeof e.key === "string" ? e.key.trim() : "";
  }
  const wan = modelsConfig.models.wan_image;
  if (wan !== undefined && (keys[wan.provider] ?? "") === "") {
    throw new Error(`models.wan_image 没有可用 API key：${authPath}`);
  }
  return keys;
}
