/**
 * 模型配置与凭据都是本机文件（gitignore，不进 git），模板进仓库。
 *
 * 两件事分开：
 *   config/models.json           provider 地址、角色（main / vision / vision_fallback / image / wan_image / drawer / browser
 *                                + 子代理 worker / news / research / eh / sandbox / repo + 可选群聊策略裁判 planner + 全局独占 ASR asr）、模型清单、兼容值；
 *                                可选 models.fallbacks 角色级有序兜底链、models.byGroup 按会话覆盖角色（群键 = QQ 裸群号 / 其他平台 <platform>:<id>，私聊统一用 "private"；
 *                                未覆盖的角色 / 未列进的会话一律回落全局）；
 *                                模板是 config/models.example.json（进仓库），首次使用 cp 一份再改
 *   config/auth.json             只有 API key —— gitignore，由 `npm run creds` 写，权限 0600
 *
 * 模型选择只有一个入口：config/models.json 的 models 角色表。没有环境变量、没有启动参数，
 * 鱼自己（read / config）也能看到并修改；改完用 config 的 restart 动作生效。
 */
import { parseChatAddress } from "../channel/address.ts";
import { MODELS_CONFIG_PATH } from "../paths.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SubagentModelRef } from "../subagents/types.ts";
import {
  FALLBACK_ROLES,
  isSupportedProviderApi,
  validateAsrOptions,
  validateAuthCredentialEntry,
  validateEmbeddingDimensions,
  validateFallbacksShape,
  validateModelsRootShape,
  validateProviderConfigShape,
  validateRoleRefShape,
  validateSseTimeoutShape,
  type FallbackModelRole,
  type ProviderConfig,
  type ProviderModelConfig,
  type RoleRef,
  type SupportedProviderApi,
} from "./config-schema.ts";

// 结构形状词汇（标准协议表、provider / 角色引用类型、兜底角色表）已下沉到 config-schema.ts；这里原位再导出，既有导入路径不变。
export { FALLBACK_ROLES, isSupportedProviderApi, SUPPORTED_PROVIDER_APIS } from "./config-schema.ts";
export type { FallbackModelRole, ProviderConfig, ProviderModelConfig, ProviderSseTimeoutConfig, RoleRef, SupportedProviderApi } from "./config-schema.ts";

export const DEFAULT_BASE_URLS: Readonly<Record<SupportedProviderApi, string>> = Object.freeze({
  "openai-completions": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com",
  "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
});

/**
 * 对话角色全集（文件形状 models.<role> 的合法键）：main / vision / image / wan_image / vision_fallback / embedding / drawer / browser
 * + 子代理细粒度角色 worker / news / research / eh / sandbox / repo（Spec §3.1，可选，缺省与 main 同一对象）
 * + 全局独占的语音转写通道 asr（可选，不经对话模型通用循环）。
 */
export type ModelRole =
  | "main"
  | "vision"
  | "image"
  | "wan_image"
  | "vision_fallback"
  | "embedding"
  | "drawer"
  | "browser"
  | SubagentDialogueRole
  | "planner"
  | "asr";

/** 子代理细粒度对话角色（models.json 可选键；全部缺省回退 main，支持 fallbacks.* 与 byGroup[g].* 覆盖）。coding 为 `/coding` 直通助手专用。 */
export type SubagentDialogueRole = "worker" | "news" | "research" | "eh" | "sandbox" | "repo" | "coding";

export const SUBAGENT_DIALOGUE_ROLE_IDS: readonly SubagentDialogueRole[] = Object.freeze(["worker", "news", "research", "eh", "sandbox", "repo", "coding"]);

/** 子代理运行器可请求的模型角色：既有 drawer + 7 个细粒度角色；main / browser 只作回落跳板不单独派发。 */
export type SubagentModelRole = "worker" | "news" | "drawer" | "research" | "eh" | "sandbox" | "repo" | "coding";

export const SUBAGENT_MODEL_ROLES: readonly SubagentModelRole[] = Object.freeze(["worker", "news", "drawer", "research", "eh", "sandbox", "repo", "coding"]);

/**
 * Spec §3.1 缺省回落链（不含角色自身；自身模型在前，未配置时跳过直接下探，main 恒为终点）：
 *   news / coding → 目标群 main；research → browser → worker → main；eh / sandbox / repo / worker / drawer → worker/main。
 */
/** 缺省回落跳板角色：main / browser / worker 等对话角色，planner 绝不作跳板。 */
type FallbackHopRole = Exclude<FallbackModelRole, "planner">;

const fallbackHops = (...hops: FallbackHopRole[]): readonly FallbackHopRole[] => Object.freeze(hops);

export const SUBAGENT_ROLE_FALLBACK_CHAIN: Readonly<Record<SubagentModelRole, readonly FallbackHopRole[]>> = Object.freeze({
  worker: fallbackHops("main"),
  news: fallbackHops("main"),
  drawer: fallbackHops("main"),
  research: fallbackHops("browser", "worker", "main"),
  eh: fallbackHops("worker", "main"),
  sandbox: fallbackHops("worker", "main"),
  repo: fallbackHops("worker", "main"),
  coding: fallbackHops("main"),
});

export type FallbacksFile = Partial<Record<FallbackModelRole, RoleRef[]>>;

export type GroupFallbacksOverrideFile = Partial<Record<FallbackModelRole, RoleRef[] | null>>;

export interface EmbeddingRoleRef extends RoleRef {
  dimensions?: number; // 64–2048，缺省 512
}

/** models.asr 角色引用：RoleRef 之上带可选语种提示与逆文本标准化开关（形状校验见 validateAsrOptions）。 */
export interface AsrRoleRef extends RoleRef {
  language?: string; // trim 后 1..16 个字符；省略交给模型自动语种识别
  enableItn?: boolean; // 缺省 true
}

/**
 * 语音转写通道（models.asr，全局独占）：统一 ASR 底座按 baseUrl + apiKey 直连 OpenAI 兼容 /chat/completions，
 * 与 pi-ai 的四大标准协议 provider 体系无关（不要求 models 数组）；省略或缺 key 时语音转写 fail closed，绝不影响对话主链路。
 */
export interface AsrModelConfig {
  provider: string;
  modelId: string;
  baseUrl: string;
  /** 从 auth.json 的 `{ type: "api_key", key }` 读取；缺失凭据时为空串，不阻断启动，运行时据此 fail closed；只驻留内存，绝不打印。 */
  apiKey: string;
  proxy?: string;
  /** 语种提示（models.asr.language）；省略时交给模型自动语种识别。 */
  language?: string;
  /** 是否开启逆文本标准化（models.asr.enableItn，缺省 true），透传至上游请求体 asr_options.enable_itn。 */
  enableItn: boolean;
}

/** models.byGroup 里允许出现的角色（文件形状）：会话级角色都可按群 / 私聊覆盖；embedding / asr 全局独占，写进来直接拒启。 */
export type GroupModelRole = "main" | "vision" | "vision_fallback" | "drawer" | "browser" | "image" | "wan_image" | SubagentDialogueRole | "planner";

/** models.byGroup[会话键] 的文件形状：全部可选，只写要覆盖的角色；vision_fallback / wan_image / planner / fallbacks.* 可写 null 显式禁用。 */
export interface GroupModelsOverrideFile {
  main?: RoleRef;
  vision?: RoleRef;
  vision_fallback?: RoleRef | null;
  drawer?: RoleRef;
  browser?: RoleRef;
  image?: RoleRef;
  wan_image?: RoleRef | null;
  worker?: RoleRef;
  news?: RoleRef;
  research?: RoleRef;
  eh?: RoleRef;
  sandbox?: RoleRef;
  repo?: RoleRef;
  /** 群聊策略裁判：null = 该群显式禁用（不回落全局 planner，也不误跑 fallbacks.planner）。 */
  planner?: RoleRef | null;
  fallbacks?: GroupFallbacksOverrideFile;
}

export interface ModelsFile {
  // asr 与 planner 同样独立于基础映射（可写 null = 未配置），所以基础映射要 Exclude 它们，否则 `asr: null` 会撞上交叉类型报错
  models?: Partial<Record<Exclude<ModelRole, "planner" | "asr">, RoleRef>> & {
    /** 群聊策略裁判（可选）：省略或全局 null 均表示未配，策略中间件自动降级 guide，绝不回退 main。 */
    planner?: RoleRef | null;
    /** 语音转写通道（可选，全局独占）：省略或 null 均表示未配，语音转写 fail closed。 */
    asr?: AsrRoleRef | null;
    embedding?: EmbeddingRoleRef;
    fallbacks?: FallbacksFile;
    /**
     * 按会话覆盖（会话键 → 角色覆盖）；键：QQ 群用裸数字群号，其他平台 `<platform>:<id>`，
     * 私聊（qq:private:* / wechat:private:*，含带 #人格 后缀的会话）统一用精确小写 "private"。
     */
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
  /** 子代理细粒度角色（models.worker / news / research / eh / sandbox / repo，Spec §3.1）；省略时与 main 完全相同。 */
  worker: FishModelConfig;
  news: FishModelConfig;
  research: FishModelConfig;
  eh: FishModelConfig;
  sandbox: FishModelConfig;
  repo: FishModelConfig;
  /** `/coding` 直通助手（models.coding，可选）：省略时与 main 完全相同。 */
  coding: FishModelConfig;
  /** 群聊策略裁判（models.planner，可选）：省略或全局 null 时为 undefined，绝不走回退 main 的通用循环。 */
  planner?: FishModelConfig;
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
  /** 语音转写通道（models.asr，可选、全局独占）：QQ 语音自动转写消费；省略或无 key 时语音转写 fail closed。 */
  asr?: AsrModelConfig;
  /** 按会话覆盖（models.byGroup，含 "private" 私聊条目）；缺省或空对象时不挂该字段，保持旧的 FishModelsSelection 形状。 */
  byGroup?: Record<string, GroupModelsOverride>;
}

/** models.byGroup 的单会话覆盖（已解析；群或 "private" 私聊条目）：字段缺席 = 未覆盖（回落全局）。 */
export interface GroupModelsOverride {
  main?: FishModelConfig;
  vision?: FishModelConfig;
  /** undefined = 未覆盖（回落全局）；null = 显式禁用该会话兜底。 */
  visionFallback?: FishModelConfig | null;
  drawer?: FishModelConfig;
  browser?: FishModelConfig;
  /** 子代理细粒度角色（Spec §3.1）：undefined = 未覆盖（回落全局）。 */
  worker?: FishModelConfig;
  news?: FishModelConfig;
  research?: FishModelConfig;
  eh?: FishModelConfig;
  sandbox?: FishModelConfig;
  repo?: FishModelConfig;
  coding?: FishModelConfig;
  /** undefined = 未覆盖（回落全局）；null = 该群显式禁用裁判。 */
  planner?: FishModelConfig | null;
  /** undefined = 未覆盖（回落全局）；null 或 [] = 显式禁用该会话对应角色的兜底。 */
  fallbacks?: Partial<Record<FallbackModelRole, readonly FishModelConfig[] | null>>;
  image?: { provider: string; modelId: string; proxy?: string };
  /** undefined = 未覆盖（回落全局）；null = 显式禁用该会话 wan_gif。 */
  wanImage?: FishModelsSelection["wanImage"] | null;
}

/** 某个会话最终生效的全角色表：会话覆盖（群 / 私聊）命中优先，否则全局；可选角色缺席即禁用。 */
export interface ResolvedGroupModels {
  main: FishModelConfig;
  vision: FishModelConfig;
  visionFallback?: FishModelConfig;
  drawer: FishModelConfig;
  browser: FishModelConfig;
  /** 子代理细粒度角色（会话覆盖命中优先，否则全局；全局也未配置时与 main 同一对象）。 */
  worker: FishModelConfig;
  news: FishModelConfig;
  research: FishModelConfig;
  eh: FishModelConfig;
  sandbox: FishModelConfig;
  repo: FishModelConfig;
  coding: FishModelConfig;
  /** 群聊策略裁判：会话覆盖命中优先，否则全局；两者皆缺席（含显式 null）即 undefined。 */
  planner?: FishModelConfig;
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

/** 模型角色表单一事实源（按序列出）：加载校验与额度报告的角色绑定都以此为准，新增角色不必再抄一份。 */
export const MODEL_ROLES: readonly ModelRole[] = [
  "main", "vision", "image", "wan_image", "vision_fallback", "embedding", "drawer", "browser",
  ...SUBAGENT_DIALOGUE_ROLE_IDS,
  "planner",
  "asr",
];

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
  const file: unknown = JSON.parse(readFileSync(configSource, "utf8"));
  // 根形状在这里校验；provider 条目惰性校验 —— 被角色引用时才过 validateProviderConfigShape
  validateModelsRootShape(file, configSource);
  return { file: file as ModelsFile, configSource };
}

/** models 角色表的文件形状（models.<role>）：planner / asr 可写 null（全局显式未配置），其余角色写 null 等同省略。 */
type ModelsRolesFile = Partial<Record<Exclude<ModelRole, "planner" | "asr">, RoleRef>> & { planner?: RoleRef | null; asr?: AsrRoleRef | null };

/** 读必填对话角色的引用；planner / asr 走独立分支（允许 null），不经这里。 */
function roleRef(roles: ModelsRolesFile, role: Exclude<ModelRole, "planner" | "asr">): RoleRef {
  return validateRoleRefShape(roles[role], `models.${role}`);
}

/**
 * 读角色表（运行时唯一入口）。
 * 严格：旧 default 键、未知角色、缺失 provider、退役 auth/api 都直接报错，不做静默默认。
 */
export function loadFishModels(options: LoadOptions = {}): FishModelsSelection {
  const { file, configSource } = readModelsFile(options.modelsPath ?? defaultModelsPath());
  const roles = file.models;
  if (!roles || typeof roles !== "object") throw new Error("config/models.json 缺少 models（至少要写 models.main）");
  for (const key of Object.keys(roles)) {
    if (key !== "byGroup" && key !== "fallbacks" && !MODEL_ROLES.includes(key as ModelRole)) {
      throw new Error(`models 里不认识的角色：${key}`);
    }
  }
  // 全局角色引用写了就必须是完整的 { provider, model }；可选角色写 null 等同省略（与下方 `?? mainRef` 回落一致）
  for (const role of MODEL_ROLES) {
    const value = roles[role];
    if (value === undefined || value === null) continue;
    validateRoleRefShape(value, `models.${role}`);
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

  // 子代理细粒度角色（worker / news / research / eh / sandbox / repo / coding）：可选，缺省回退 main；
  // shared() 按 {provider, model} 复用同一对象，所以与 main / drawer / browser 同款的配置天然共享实例
  const subagentRoles = {} as Record<SubagentDialogueRole, FishModelConfig>;
  for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
    subagentRoles[role] = shared(`models.${role}`, roles[role] ?? mainRef);
  }

  // 群聊策略裁判（models.planner）：独立可选角色，省略或全局 null 均为 undefined，绝不进上面回退 main 的通用循环
  const plannerRef = roles.planner;
  const planner = plannerRef ? shared("models.planner", plannerRef) : undefined;

  let wanImage: FishModelsSelection["wanImage"];
  if (roles.wan_image) wanImage = buildWanImage(file.providers, credentialsPath, "models.wan_image", roleRef(roles, "wan_image"));

  let image: FishModelsSelection["image"];
  if (roles.image) image = buildImage(file.providers, "models.image", roleRef(roles, "image"));

  let embedding: FishModelsSelection["embedding"];
  if (roles.embedding) {
    const embRef = roleRef(roles, "embedding") as EmbeddingRoleRef;
    const embProvider = file.providers[embRef.provider];
    if (!embProvider) throw new Error(`models.embedding 的 provider 不在 providers 里：${embRef.provider}`);
    // 与对话角色同款结构校验（不要求 models 数组）：非字符串 baseUrl / proxy 在这里落回中文错因，不漏成运行时 TypeError
    validateProviderConfigShape(embProvider, embRef.provider, { requireModels: false });
    const baseUrl = typeof embProvider.baseUrl === "string" ? embProvider.baseUrl.trim() : "";
    if (!baseUrl) throw new Error(`models.embedding 的 provider「${embRef.provider}」缺少 baseUrl`);
    const dimensions = embRef.dimensions === undefined ? 512 : validateEmbeddingDimensions(embRef.dimensions, "models.embedding.dimensions");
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

  // 语音转写通道（models.asr）：全局独占可选角色，省略或 null 均为 undefined；不要求 provider.models 数组（ASR 走独立直连，不经 pi-ai provider 体系）
  let asr: FishModelsSelection["asr"];
  if (roles.asr) {
    const asrRef = roles.asr;
    const opts = validateAsrOptions(asrRef, "models.asr");
    const asrProvider = file.providers[asrRef.provider];
    if (!asrProvider) throw new Error(`models.asr 的 provider 不在 providers 里：${asrRef.provider}`);
    validateProviderConfigShape(asrProvider, asrRef.provider, { requireModels: false });
    const baseUrl = typeof asrProvider.baseUrl === "string" ? asrProvider.baseUrl.trim() : "";
    if (!baseUrl) throw new Error(`models.asr 的 provider「${asrRef.provider}」缺少 baseUrl`);
    const stored = readCredentialFile(credentialsPath, asrRef.provider);
    const apiKey = stored?.type === "api_key" ? stored.key : "";
    asr = {
      provider: asrRef.provider,
      modelId: asrRef.model,
      baseUrl,
      apiKey,
      ...(asrProvider.proxy ? { proxy: asrProvider.proxy } : {}),
      ...(opts.language !== undefined ? { language: opts.language } : {}),
      enableItn: opts.enableItn ?? true,
    };
  }

  const rawGlobalFallbacks = (roles as { fallbacks?: unknown }).fallbacks;
  const parsedGlobalFallbacks = rawGlobalFallbacks === undefined
    ? undefined
    : parseFallbacksBlock(rawGlobalFallbacks, "models.fallbacks", shared, { allowNull: false, rejectEmptyObject: false });
  // vision_fallback: null 等同省略，不算与 fallbacks.vision 同作用域并配
  if (roles.vision_fallback != null && parsedGlobalFallbacks?.vision !== undefined) {
    throw new Error("models.vision_fallback 与 models.fallbacks.vision 不能同时配置（请统一使用其中一种写法）");
  }
  const fallbacks = {} as Record<FallbackModelRole, readonly FishModelConfig[]>;
  fallbacks.main = dedupeFallbackChain(main, parsedGlobalFallbacks?.main ?? []);
  fallbacks.vision = dedupeFallbackChain(vision, parsedGlobalFallbacks?.vision ?? (visionFallback ? [visionFallback] : []));
  fallbacks.drawer = dedupeFallbackChain(drawer, parsedGlobalFallbacks?.drawer ?? []);
  fallbacks.browser = dedupeFallbackChain(browser, parsedGlobalFallbacks?.browser ?? []);
  for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
    fallbacks[role] = dedupeFallbackChain(subagentRoles[role], parsedGlobalFallbacks?.[role] ?? []);
  }
  // planner 主选缺席时兜底链原样保留（只供有主选的群按序拼接），候选链解析在主选缺席时恒返回空
  fallbacks.planner = planner ? dedupeFallbackChain(planner, parsedGlobalFallbacks?.planner ?? []) : dedupeWithin(parsedGlobalFallbacks?.planner ?? []);
  const resolvedVisionFallback = fallbacks.vision[0];

  const byGroup = roles.byGroup === undefined ? undefined : loadByGroup(roles.byGroup, file.providers, credentialsPath, shared);

  return {
    main,
    vision,
    ...(resolvedVisionFallback ? { visionFallback: resolvedVisionFallback } : {}),
    drawer,
    browser,
    ...subagentRoles,
    ...(planner ? { planner } : {}),
    fallbacks,
    ...(image ? { image } : {}),
    ...(wanImage ? { wanImage } : {}),
    ...(embedding ? { embedding } : {}),
    ...(asr ? { asr } : {}),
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
  validateProviderConfigShape(provider, providerId);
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
  // 不要求 models 数组（wan 通道只认 baseUrl / proxy），但结构必须合法：数字 baseUrl 不能漏到下面 .replace 炸 TypeError
  validateProviderConfigShape(provider, ref.provider, { requireModels: false });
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
  validateProviderConfigShape(provider, ref.provider, { requireModels: false });
  return { provider: ref.provider, modelId: ref.model, ...(provider.proxy ? { proxy: provider.proxy } : {}) };
}

const QQ_GROUP_KEY = /^\d+$/;
export const GROUP_ROLES: readonly GroupModelRole[] = [
  "main", "vision", "vision_fallback", "drawer", "browser", "image", "wan_image",
  ...SUBAGENT_DIALOGUE_ROLE_IDS,
  "planner",
];

/** models.byGroup 的私聊覆盖键：所有平台的主人私聊会话（qq:private:* / wechat:private:*，含带 #人格 后缀）共用这一条；精确小写，不是平台名。 */
export const PRIVATE_OVERRIDE_KEY = "private";

/**
 * byGroup 会话键校验：QQ 群用裸数字群号，其他平台 `<platform>:<id>`（与 parseChatAddress 合法平台表同源），私聊用精确小写 "private"；
 * 直接贴 chatKey 或带 #人格 后缀一律拒启并指路。
 */
export function assertGroupKey(key: string): void {
  if (key === PRIVATE_OVERRIDE_KEY) return;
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
    `models.byGroup 的群键「${key}」不合法：QQ 群用裸数字群号（如 "123456"），其他平台用 <platform>:<id>（如 "wechat:room1"），私聊用 "private"；不要写 chatKey、未注册平台或 #人格 后缀`,
  );
}

function dedupeFallbackChain(primary: FishModelConfig, chain: readonly FishModelConfig[]): readonly FishModelConfig[] {
  const seen = new Set<string>([`${primary.providerId}\0${primary.modelId}`]);
  return dedupeWithin(chain, seen);
}

/** 链内按 {provider, model} 保序去重；可选传入已占用的键集合（主选）一并剔除。 */
function dedupeWithin(chain: readonly FishModelConfig[], preoccupied?: ReadonlySet<string>): readonly FishModelConfig[] {
  const seen = new Set<string>(preoccupied);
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
  const shape = validateFallbacksShape(raw, { ...opts, label: where });
  const result: Partial<Record<FallbackModelRole, readonly FishModelConfig[] | null>> = {};
  for (const role of FALLBACK_ROLES) {
    const value = shape[role];
    if (value === undefined) continue;
    result[role] = value === null ? null : value.map((ref, i) => shared(`${where}.${role}[${i}]`, ref));
  }
  return result as Partial<Record<FallbackModelRole, TAllowNull extends true ? readonly FishModelConfig[] | null : readonly FishModelConfig[]>>;
}

/**
 * 解析 models.byGroup：逐会话（群或 "private" 私聊）逐角色严格校验，任何一处不合法直接拒启（与全局角色表同款口径，不做静默剔除）。
 * embedding 是全进程共享的向量索引，不能按会话分化，写进来直接报错。
 */
function loadByGroup(
  raw: unknown,
  providers: Record<string, ProviderConfig>,
  credentialsPath: string,
  shared: (where: string, ref: RoleRef) => FishModelConfig,
): Record<string, GroupModelsOverride> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("models.byGroup 必须是对象（会话键 → 角色覆盖）");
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
          `${where} 里的 embedding 是全局独占角色：向量索引（表情包 / 记忆 / 热梗百科）全进程共享同一份，不能按群 / 私聊覆盖，请只写在 models.embedding`,
        );
      }
      if (role === "asr") {
        throw new Error(
          `${where} 里的 asr 是全局独占角色：语音转写通道（baseUrl / key / 语种提示）全进程共享同一份，不能按群 / 私聊覆盖，请仅写在 models.asr`,
        );
      }
      if (role !== "fallbacks" && !(GROUP_ROLES as readonly string[]).includes(role)) {
        throw new Error(`${where} 里不认识的角色：${role}`);
      }
    }

    const refOf = (role: GroupModelRole): RoleRef =>
      validateRoleRefShape(entry[role], `${where}.${role}`, "该角色不接受 null；只有 vision_fallback / wan_image / planner 可写 null 显式禁用");

    const override: GroupModelsOverride = {};
    if (entry.main !== undefined) override.main = shared(`${where}.main`, refOf("main"));
    if (entry.vision !== undefined) override.vision = shared(`${where}.vision`, refOf("vision"));
    if (entry.vision_fallback !== undefined) {
      override.visionFallback = entry.vision_fallback === null ? null : shared(`${where}.vision_fallback`, refOf("vision_fallback"));
    }
    if (entry.drawer !== undefined) override.drawer = shared(`${where}.drawer`, refOf("drawer"));
    if (entry.browser !== undefined) override.browser = shared(`${where}.browser`, refOf("browser"));
    for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
      if (entry[role] !== undefined) override[role] = shared(`${where}.${role}`, refOf(role));
    }
    // planner：undefined = 未覆盖（回落全局）；null = 该群显式禁用裁判（不回落全局，也不误跑 fallbacks.planner）
    if (entry.planner !== undefined) {
      override.planner = entry.planner === null ? null : shared(`${where}.planner`, refOf("planner"));
    }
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

/**
 * byGroup 的会话键：群与 engage.byGroup 同口径（QQ 群用裸群号，其他平台 `<platform>:<id>`）；
 * 任何平台的私聊（qq:private:* / wechat:private:*，含 #人格 后缀）统一映射到 "private"；非法键 / worker 会话返回 undefined。
 */
export function modelsGroupOverrideKey(chatKey: string): string | undefined {
  const address = parseChatAddress(chatKey);
  if (address === undefined) return undefined;
  if (address.kind === "private") return PRIVATE_OVERRIDE_KEY;
  return address.platform === "qq" ? address.id : `${address.platform}:${address.id}`;
}

/** 可选角色合并：群条目写 null = 该群显式禁用（绝不被全局值顶回来）；省略才回落全局。 */
function optionalRole<T>(value: T | null | undefined, fallback: T | undefined): T | undefined {
  return value === null ? undefined : (value ?? fallback);
}

/**
 * 某个会话最终生效的全角色表：会话覆盖（群 / "private" 私聊）命中优先，没覆盖的角色与没列进 byGroup 的会话（worker / 未配置群 / 未配置私聊）回落全局。
 * chatKey 可带 #人格 后缀（先剥离再查表）；不给 chatKey 恒为全局。
 */
export function resolveGroupModels(
  selection: Pick<FishModelsSelection, "main" | "vision" | "visionFallback" | "drawer" | "browser" | "image" | "wanImage" | "byGroup"> & {
    fallbacks?: Partial<Record<FallbackModelRole, readonly FishModelConfig[]>>;
  } & Partial<Record<SubagentDialogueRole, FishModelConfig>> & { planner?: FishModelConfig },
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
  // 子代理角色：会话覆盖优先，否则全局；全局也未配置（与全局 main 同一对象，或调用方传的是旧形状）时跟随**该会话** main
  // （Spec §3.1「news → 目标群 main」：只覆盖了 main 的群，其子代理缺省链也落到该群 main，而不是全局 main）
  const subagent = {} as Record<SubagentDialogueRole, FishModelConfig>;
  for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
    const global = selection[role];
    const configured = global !== undefined && global !== selection.main;
    subagent[role] = override?.[role] ?? (configured ? global : main);
  }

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

  const fallbacks = {} as Record<FallbackModelRole, readonly FishModelConfig[]>;
  fallbacks.main = resolveRoleFallback("main", main);
  fallbacks.vision = resolveRoleFallback("vision", vision);
  fallbacks.drawer = resolveRoleFallback("drawer", drawer);
  fallbacks.browser = resolveRoleFallback("browser", browser);
  for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
    fallbacks[role] = resolveRoleFallback(role, subagent[role]);
  }
  // planner：会话覆盖（含 null 显式禁用）优先，否则全局；两者皆缺席即 undefined，绝不回落 main
  const planner = optionalRole(override?.planner, selection.planner);
  fallbacks.planner = planner ? resolveRoleFallback("planner", planner) : [];

  return {
    main,
    vision,
    visionFallback: fallbacks.vision[0],
    drawer,
    browser,
    ...subagent,
    ...(planner ? { planner } : {}),
    fallbacks,
    image: optionalRole(override?.image, selection.image),
    wanImage: optionalRole(override?.wanImage, selection.wanImage),
  };
}

/**
 * 群聊策略裁判（models.planner）在某会话生效的有序候选链：[planner 主选, ...fallbacks.planner]，按 {provider, modelId} 保序去重。
 * - 目标群 byGroup[g].planner 显式 null，或全局未配 / 全局 null：恒返回空数组，**绝不追加 main 作隐式兜底终点**，
 *   也不在主选禁用时误跑 fallbacks.planner（调用方据此自动降级 guide，不偷跑 main）；
 * - 仅当主选存在时才按序拼接生效的 fallbacks.planner（含 byGroup[g].fallbacks.planner 覆盖 / null / [] 禁用）。
 */
export function resolvePlannerModelChain(selection: FishModelsSelection, chatKey?: string): readonly SubagentModelRef[] {
  const resolved = resolveGroupModels(selection, chatKey);
  const primary = resolved.planner;
  if (!primary) return [];
  const out: SubagentModelRef[] = [{ provider: primary.providerId, modelId: primary.modelId }];
  const seen = new Set<string>([`${primary.providerId}\0${primary.modelId}`]);
  for (const cfg of resolved.fallbacks.planner) {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: cfg.providerId, modelId: cfg.modelId });
  }
  return out;
}

/**
 * 子代理某个角色在该会话生效的有序候选链（Spec §3.1 缺省回落 + 显式 fallbacks，保序去重）：
 *   chain = [角色自身, ...fallbacks.<角色>, 下一跳模型, ...fallbacks.<下一跳>, ..., main, ...fallbacks.main]
 * - 未配置的角色与 main 是同一对象：整跳跳过（不把自己的模型顶到链首），直接沿缺省链下探，所以「只配 worker」时 eh 以 worker 起步；
 * - main 恒为终点自己收尾（含该会话 fallbacks.main）；与既有 drawerFallbacksOf / browserFallbacksOf 互不影响，这是子代理运行器专用的链。
 */
export function resolveSubagentModelChain(resolved: ResolvedGroupModels, role: SubagentModelRole): readonly FishModelConfig[] {
  const out: FishModelConfig[] = [];
  const seen = new Set<string>();
  const push = (cfg: FishModelConfig): void => {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cfg);
  };
  for (const hop of [role, ...SUBAGENT_ROLE_FALLBACK_CHAIN[role]] as const) {
    // resolved.fallbacks.<hop> 是剔除自身后的显式兜底项，所以该跳自身模型要自己前置
    const own = resolved[hop];
    // 旧形状的 resolved（缺该角色键）整跳跳过，不得把 undefined 顶进链
    if (own === undefined) continue;
    // 未配置的中间跳（与 main 同一对象）整跳跳过；main 作为终点永远收尾
    if (hop !== "main" && own === resolved.main) continue;
    push(own);
    for (const cfg of resolved.fallbacks?.[hop] ?? []) push(cfg);
  }
  return out;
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

  // oauth 退役 / 非标准 api 的迁移错因与 pi-schema 结构校验都在 schema 模块；返回值即归一后的标准 api
  const api = validateProviderConfigShape(provider, ref.provider);

  const stored = readCredentialFile(credentialsPath, ref.provider);
  const key = stored?.type === "api_key" ? stored.key : undefined;
  const sseTimeout = validateSseTimeoutShape(provider.sseTimeout, ref.provider);

  return {
    providerId: ref.provider,
    modelId,
    baseUrl: provider.baseUrl ?? "",
    api,
    models: withCompat(provider.models, api, provider.compat),
    key: key ?? "",
    keySource: credentialsPath,
    configSource,
    credentialsPath,
    ...(provider.proxy ? { proxy: provider.proxy } : {}),
    ...(sseTimeout ? { sseTimeout } : {}),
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
  const key = validateAuthCredentialEntry((parsed as Record<string, unknown>)[providerId]);
  return key === undefined ? undefined : { type: "api_key", key };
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
