/**
 * models.json / auth.json 的**结构形状**校验（pi-schema 声明式）。
 *
 * 分工：这里只管形状 —— 类型 / 必填 / 取值范围 / 未知键；领域规则（provider 存在性、群键合法性、
 * vision_fallback × fallbacks.vision 互斥、embedding 禁写 byGroup、同引用去重）仍留在 config.ts。
 *
 * 三条不变量：
 *  - 惰性：根形状只认 providers 是表、models 若存在是对象；provider 条目只在被角色引用时才校验，
 *    历史遗留 / 未引用的 provider 再破也不影响启动。
 *  - 扩展对象一律 open：$schema / headers 等扩展键不拒收；provider 可选键写 null 等同省略（沿用 `??` 默认值语义）。
 *  - 既有中文错因原样保留：oauth 退役迁移提示、不支持的 api、sseTimeout 的 1..600 与未知键、角色引用必须成对；
 *    只有 pi-schema 兜住的结构性错误统一走「结构不合法：<点路径>: <原因>」。
 */
import {
  arr,
  bool,
  compile,
  int,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type ValidationError,
} from "@earendil-works/pi-schema";

export type SupportedProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai"
  | "google-vertex";

export const SUPPORTED_PROVIDER_APIS: readonly SupportedProviderApi[] = Object.freeze([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
]);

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
  /** 标准协议：openai-completions（默认）/ openai-responses / anthropic-messages / google-generative-ai / google-vertex。 */
  api?: string;
  baseUrl?: string;
  compat?: Record<string, unknown>;
  /** google-vertex 专属：GCP 项目 ID；省略或 null 时回落 GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT 环境变量。 */
  project?: string | null;
  /** google-vertex 专属：Vertex 区域（如 global / us-central1）；省略或 null 时回落 GOOGLE_CLOUD_LOCATION 环境变量。 */
  location?: string | null;
  /** provider 级代理：配了它就这一个 provider 的全部请求走代理，其它 provider 仍直连。 */
  proxy?: string;
  /** provider 级分阶段 SSE 无响应超时覆盖（适合本地长 prefill 模型）；省略走全局默认 25s / 5s。 */
  sseTimeout?: ProviderSseTimeoutConfig;
  models: ProviderModelConfig[];
}

/** 角色引用：provider 与 model 必须成对非空。 */
export interface RoleRef {
  provider: string;
  model: string;
  /** 可选思考强度（与 pi-ai ModelThinkingLevel 同一档位表）；缺省或 null 等同省略。 */
  thinking?: RoleThinkingLevel;
  /** 可选采样温度（0..2 有限数值）；缺省或 null 等同省略。 */
  temperature?: number | null;
}

/** 角色级思考强度白名单（与 @earendil-works/pi-ai MODEL_THINKING_LEVELS 同序）。 */
export const ROLE_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const);
export type RoleThinkingLevel = (typeof ROLE_THINKING_LEVELS)[number];

/**
 * 角色级兜底链可配置的角色（models.fallbacks.* 与 byGroup[g].fallbacks.*）：
 * 对话角色 main / vision / drawer / browser + 子代理细粒度角色 worker / news / eh / router。
 * 已退役角色（planner / coding / research / sandbox / repo / speaker / image）见 DEPRECATED_MODEL_ROLES，存量残留宽容忽略。
 */
export type FallbackModelRole =
  | "main"
  | "vision"
  | "drawer"
  | "browser"
  | "worker"
  | "news"
  | "eh"
  | "router";

export const FALLBACK_ROLES: readonly FallbackModelRole[] = Object.freeze([
  "main",
  "vision",
  "drawer",
  "browser",
  "worker",
  "news",
  "eh",
  "router",
]);

/**
 * 已退役的模型角色：存量 config/models.json 里残留的 models.<role> / models.fallbacks.<role> /
 * models.byGroup[g].<role> / models.byGroup[g].fallbacks.<role> 一律宽容忽略（跳过不抛错），
 * 且不再允许经 config 工具写入（活跃角色表里已无这些键）。
 */
export const DEPRECATED_MODEL_ROLES: readonly string[] = Object.freeze([
  "planner",
  "coding",
  "research",
  "sandbox",
  "repo",
  "speaker",
  "image",
]);

/** 根形状校验只保证 providers 是表、models 若存在是对象；provider 条目惰性校验。 */
export interface ModelsFileShape {
  providers: Record<string, unknown>;
  models?: Record<string, unknown>;
}

/** sseTimeout 换算后的毫秒值（两项都省略时整个字段缺席）。 */
export interface SseTimeoutMs {
  firstEventTimeoutMs?: number;
  chunkIdleTimeoutMs?: number;
}

const SSE_TIMEOUT_MIN_SECONDS = 1;
const SSE_TIMEOUT_MAX_SECONDS = 600;
const EMBEDDING_MIN_DIMENSIONS = 64;
const EMBEDDING_MAX_DIMENSIONS = 2048;

/** 非空白字符串：至少一个非空白字符（auth.json 里纯空白 key 视作未配置）。 */
const NonBlankString = str({ minLength: 1, pattern: "\\S" });

const RoleRefSchema = obj({ provider: NonBlankString, model: NonBlankString }, { open: true });

const ProviderModelConfigSchema = obj(
  {
    id: NonBlankString,
    name: opt(str()),
    reasoning: opt(bool()),
    input: opt(arr(oneOf(["text", "image"]))),
    // 只拦类型错位（写成字符串 / 数组写反），不逼四项齐全：四项齐全是 pi-ai 自带模型表的要求
    cost: opt(obj({ input: opt(num()), output: opt(num()), cacheRead: opt(num()), cacheWrite: opt(num()) }, { open: true })),
    contextWindow: opt(int()),
    maxTokens: opt(int()),
    compat: opt(map(unknown())),
    samplingParams: opt(map(unknown())),
    thinkingLevelMap: opt(map(unknown())),
  },
  { open: true },
);

/** provider 可选键写 null 等同省略；sseTimeout 由 validateSseTimeoutShape 独占（既有中文错因），这里不重复声明。 */
const ProviderConfigFields = {
  api: opt(nullable(str())),
  baseUrl: opt(nullable(str())),
  compat: opt(nullable(map(unknown()))),
  proxy: opt(nullable(str())),
  project: opt(nullable(NonBlankString)),
  location: opt(nullable(NonBlankString)),
};

const ProviderConfigSchema = obj({ ...ProviderConfigFields, models: arr(ProviderModelConfigSchema) }, { open: true });
const ProviderConfigWithoutModelsSchema = obj(
  { ...ProviderConfigFields, models: opt(nullable(arr(ProviderModelConfigSchema))) },
  { open: true },
);

const SseTimeoutSchema = obj({
  firstEventSeconds: opt(num({ minimum: SSE_TIMEOUT_MIN_SECONDS, maximum: SSE_TIMEOUT_MAX_SECONDS })),
  chunkIdleSeconds: opt(num({ minimum: SSE_TIMEOUT_MIN_SECONDS, maximum: SSE_TIMEOUT_MAX_SECONDS })),
});

const EmbeddingDimensionsSchema = int({ minimum: EMBEDDING_MIN_DIMENSIONS, maximum: EMBEDDING_MAX_DIMENSIONS });

const AuthCredentialEntrySchema = union([NonBlankString, obj({ key: NonBlankString }, { open: true })]);

const ModelsRootSchema = obj({ providers: map(unknown()), models: opt(obj({}, { open: true })) }, { open: true });

const RoleRefValidator = compile(RoleRefSchema);
const ProviderConfigValidator = compile(ProviderConfigSchema);
const ProviderConfigWithoutModelsValidator = compile(ProviderConfigWithoutModelsSchema);
const SseTimeoutValidator = compile(SseTimeoutSchema);
const EmbeddingDimensionsValidator = compile(EmbeddingDimensionsSchema);
const AuthCredentialEntryValidator = compile(AuthCredentialEntrySchema);
const ModelsRootValidator = compile(ModelsRootSchema);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON Pointer → 可读点路径：`/models/1/id` → `models[1].id`，根 → `(根)`。 */
function pointerToLabel(pointer: string): string {
  if (pointer === "") return "(根)";
  const labels = pointer.slice(1).split("/").map((segment) => {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (/^(?:0|[1-9]\d*)$/.test(key)) return `[${key}]`;
    return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `["${key}"]`;
  });
  return labels.join("").replace(/^\./, "");
}

/** JSON Pointer 最后一段解转义为原始键名（`/a~1b` → `a/b`）：additionalProperties 的 path 就是 `/<未知键>`，报错要原样显示键名而不是点路径格式化。 */
function pointerKeyOf(pointer: string): string {
  return pointer.slice(pointer.lastIndexOf("/") + 1).replace(/~1/g, "/").replace(/~0/g, "~");
}

function describeErrors(errors: readonly ValidationError[]): string {
  return errors.map((error) => `${pointerToLabel(error.path)}: ${error.message}`).join("；");
}

/**
 * models.json 根形状：必须是对象、不含已退役的 default 键、providers 是表、models 若存在是对象。
 * 不碰 provider 条目内容（惰性），也允许没有顶层 models 的文件供 loadProviderConfig 消费。
 */
export function validateModelsRootShape(raw: unknown, filePath: string): asserts raw is ModelsFileShape {
  if (!isPlainRecord(raw)) throw new Error(`models.json 不是对象（${filePath}）`);
  if ("default" in raw) {
    throw new Error("config/models.json 的 default 已废弃：改成 models.main（可选 models.vision / models.vision_fallback / models.drawer / models.browser，以及子代理角色 models.worker / news / eh / router）");
  }
  const errors = ModelsRootValidator.errors(raw);
  const providers = errors.find((error) => error.path === "/providers");
  if (providers?.keyword === "required") throw new Error(`models.json 缺少 providers（${filePath}）`);
  if (providers) throw new Error(`models.json 的 providers 必须是对象（provider 名 → 配置；${filePath}）：${providers.message}`);
  if (errors.some((error) => error.path === "/models")) throw new Error("config/models.json 的 models 必须是对象（至少要写 models.main）");
  if (errors.length > 0) throw new Error(`models.json 结构不合法（${filePath}）：${describeErrors(errors)}`);
}

/**
 * 角色引用必须是 `{ provider, model }` 成对非空串；label 是调用方的点路径（如 `models.byGroup["123"].main`），
 * note 可追加括号备注。对象保持 open（如 embedding 的 dimensions 原样保留），返回的就是原对象。
 */
export function validateRoleRefShape(raw: unknown, label: string, note?: string): RoleRef {
  if (!RoleRefValidator.check(raw)) throw new Error(`${label} 必须同时写 provider 和 model${note ? `（${note}）` : ""}`);
  const thinking = (raw as { thinking?: unknown }).thinking;
  if (thinking !== undefined && thinking !== null && !(ROLE_THINKING_LEVELS as readonly unknown[]).includes(thinking)) {
    throw new Error(
      `${label}.thinking 必须是 ${ROLE_THINKING_LEVELS.join(" / ")} 之一（收到 ${JSON.stringify(thinking)}）`,
    );
  }
  const temperature = (raw as { temperature?: unknown }).temperature;
  if (temperature !== undefined && temperature !== null) {
    if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new Error(`${label}.temperature 必须是 0..2 的有限数值（收到 ${String(temperature)}）`);
    }
  }
  return raw;
}

/**
 * provider 级 sseTimeout：closed 对象，只认 firstEventSeconds / chunkIdleSeconds ∈ 1..600，返回换算后的毫秒值。
 * 三类错因沿用既有中文文案：非对象 / 不支持的键 / 越界或非有限数值。
 */
export function validateSseTimeoutShape(raw: unknown, providerId: string): SseTimeoutMs | undefined {
  if (raw === undefined) return undefined;
  if (!SseTimeoutValidator.check(raw)) {
    const first = SseTimeoutValidator.errors(raw)[0];
    if (first.path === "") {
      throw new Error(`provider「${providerId}」的 sseTimeout 必须是对象（支持 firstEventSeconds / chunkIdleSeconds）`);
    }
    if (first.keyword === "additionalProperties") {
      throw new Error(`provider「${providerId}」的 sseTimeout 包含不支持的键「${pointerKeyOf(first.path)}」（仅支持 firstEventSeconds / chunkIdleSeconds）`);
    }
    const field = pointerToLabel(first.path);
    throw new Error(
      `provider「${providerId}」的 sseTimeout.${field} 必须是 ${SSE_TIMEOUT_MIN_SECONDS}..${SSE_TIMEOUT_MAX_SECONDS} 的有限数值（收到 ${String((raw as Record<string, unknown>)[field])}）`,
    );
  }
  const firstEventTimeoutMs = raw.firstEventSeconds === undefined ? undefined : Math.round(raw.firstEventSeconds * 1000);
  const chunkIdleTimeoutMs = raw.chunkIdleSeconds === undefined ? undefined : Math.round(raw.chunkIdleSeconds * 1000);
  if (firstEventTimeoutMs === undefined && chunkIdleTimeoutMs === undefined) return undefined;
  return {
    ...(firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs } : {}),
    ...(chunkIdleTimeoutMs !== undefined ? { chunkIdleTimeoutMs } : {}),
  };
}

/** embedding 维度：64..2048 的整数（label 形如 `models.embedding.dimensions`）。 */
export function validateEmbeddingDimensions(raw: unknown, label: string): number {
  if (!EmbeddingDimensionsValidator.check(raw)) throw new Error(`${label} 必须为 ${EMBEDDING_MIN_DIMENSIONS}..${EMBEDDING_MAX_DIMENSIONS} 的整数（收到 ${String(raw)}）`);
  return raw;
}

/** models.asr.language 长度上界（trim 后按码点计）：语种提示只需一个短标签（zh / Chinese / 中英日），不收长句。 */
export const ASR_LANGUAGE_MAX_LENGTH = 16;

/** models.asr 的可选扩展键（解析结果）：两项都省略时为空对象。 */
export interface AsrOptions {
  language?: string;
  enableItn?: boolean;
}

/**
 * models.asr 的可选扩展键（where 形如 `models.asr`）：
 *  - language：可选语种提示，trim 后 1..ASR_LANGUAGE_MAX_LENGTH 个字符；省略 / null 交给模型自动语种识别。
 *  - enableItn：可选布尔（是否开启逆文本标准化）；省略 / null 由运行时取缺省（开）。
 * 对象保持 open，provider / model 成对非空由 validateRoleRefShape 另行校验；可选键写 null 等同省略（与 provider 可选键同口径）。
 */
export function validateAsrOptions(raw: unknown, where: string): AsrOptions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: AsrOptions = {};
  const language = record.language;
  if (language !== undefined && language !== null) {
    const trimmed = typeof language === "string" ? language.trim() : undefined;
    if (trimmed === undefined || trimmed.length < 1 || Array.from(trimmed).length > ASR_LANGUAGE_MAX_LENGTH) {
      throw new Error(`${where}.language 必须是 1..${ASR_LANGUAGE_MAX_LENGTH} 个非空白字符（收到 ${JSON.stringify(language)}）`);
    }
    out.language = trimmed;
  }
  const enableItn = record.enableItn;
  if (enableItn !== undefined && enableItn !== null) {
    if (typeof enableItn !== "boolean") throw new Error(`${where}.enableItn 必须是布尔（收到 ${JSON.stringify(enableItn)}）`);
    out.enableItn = enableItn;
  }
  return out;
}

/**
 * fallbacks 块（角色 → 兜底模型数组）：角色白名单用 FALLBACK_ROLES，条目走 validateRoleRefShape。
 * allowNull 决定 `<role>: null`（显式禁用）是否合法；rejectEmptyObject 决定 `{}` 是否拒收（byGroup 里空对象视为误配）。
 */
export function validateFallbacksShape(
  raw: unknown,
  opts: { allowNull: boolean; rejectEmptyObject: boolean; label: string },
): Partial<Record<FallbackModelRole, RoleRef[] | null>> {
  const { allowNull, rejectEmptyObject, label } = opts;
  if (!isPlainRecord(raw)) throw new Error(`${label} 必须是对象（角色 → 兜底模型数组）`);
  const roles = Object.keys(raw);
  if (rejectEmptyObject && roles.length === 0) throw new Error(`${label} 不能为空对象（至少配置一个角色或删除 fallbacks）`);
  const result: Partial<Record<FallbackModelRole, RoleRef[] | null>> = {};
  for (const role of roles) {
    // 向后兼容存量线上配置：全局与分群 fallbacks 里的已退役角色残留宽容忽略不抛错
    if ((DEPRECATED_MODEL_ROLES as readonly string[]).includes(role)) continue;
    if (!(FALLBACK_ROLES as readonly string[]).includes(role)) {
      throw new Error(`${label} 不支持角色「${role}」（仅支持 ${FALLBACK_ROLES.join(" / ")}）`);
    }
    const value = raw[role];
    if (value === null) {
      if (!allowNull) throw new Error(`${label}.${role} 不能为 null（全局兜底链请写数组，如 []）`);
      result[role as FallbackModelRole] = null;
      continue;
    }
    if (!Array.isArray(value)) throw new Error(`${label}.${role} 必须是模型引用数组`);
    result[role as FallbackModelRole] = value.map((item, index) => validateRoleRefShape(item, `${label}.${role}[${index}]`));
  }
  return result;
}

/**
 * 被角色引用到的 provider 条目：先置保留 `auth: "oauth"` 退役错因与非标准 api 的 CLIProxyAPI 迁移提示，
 * 再用 pi-schema 校验 ProviderConfig 结构。requireModels（默认 true）时 models 必须是数组；
 * 返回归一后的标准 api（缺省 openai-completions），调用方不必再判一次。
 */
export function validateProviderConfigShape(raw: unknown, providerId: string, opts: { requireModels?: boolean } = {}): SupportedProviderApi {
  const where = `models.json 的 provider「${providerId}」`;
  if (!isPlainRecord(raw)) throw new Error(`${where}必须是对象`);
  if (raw["auth"] === "oauth") throw new Error(`provider「${providerId}」的 auth: "oauth" 已退役，请改用 CLIProxyAPI + API key`);
  const api = raw["api"] ?? "openai-completions";
  if (!isSupportedProviderApi(api)) {
    throw new Error(
      `provider「${providerId}」使用了不支持的 api「${api}」（支持 ${SUPPORTED_PROVIDER_APIS.join(" / ")}；旧 OAuth 通道请改走 CLIProxyAPI）`,
    );
  }
  const requireModels = opts.requireModels ?? true;
  if (requireModels && (raw["models"] === undefined || raw["models"] === null)) throw new Error(`${where}缺少 models 数组`);
  const errors = (requireModels ? ProviderConfigValidator : ProviderConfigWithoutModelsValidator).errors(raw);
  if (errors.length > 0) throw new Error(`${where}结构不合法：${describeErrors(errors)}`);
  return api;
}

/**
 * auth.json 的单个 provider 条目：非空字符串或 `{ key }`（对象 open，`type: "api_key"` 等键随意）取出 key；
 * `{ type: "oauth" }` 残留与空白 / 畸形条目一律返回 undefined（视作未配置，不阻断启动）。
 */
export function validateAuthCredentialEntry(raw: unknown): string | undefined {
  if (isPlainRecord(raw) && raw["type"] === "oauth") return undefined;
  if (!AuthCredentialEntryValidator.check(raw)) return undefined;
  return typeof raw === "string" ? raw : raw.key;
}
