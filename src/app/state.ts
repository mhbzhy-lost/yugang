/**
 * 进程级共享运行时状态与基础配置底座。
 *
 * 收口跨模块共享的配置快照、多平台适配器注册表、出站补发（drainLoop）、
 * 会话索引、流水缓存与 Fish 实例引用，避免业务子系统与核心引擎之间互相 import 成环。
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import {
  AVATARS_MEDIA_ROOT,
  AUTH_PATH,
  CHATLOG_DIR,
  DATA_HOME,
  EVENTS_DIR,
  INBOUND_VIDEO_ROOT,
  MEDIA_ROOT,
  PROMPT_ROOT,
  RECALL_TOMBSTONES_DIR, REPO_ROOT,
  SANDBOX_ROOT, SCREENSHOTS_MEDIA_ROOT,
  WORKSPACE_ROOT,
} from "../paths.ts";
import { createEventLog } from "../records/events.ts";
import { createRecallTombstones } from "../records/recall-tombstones.ts";
import { assertModelExists, addFishProvider, createFishModels } from "../model/models.ts";
import {
  FALLBACK_ROLES,
  SUBAGENT_DIALOGUE_ROLE_IDS,
  loadFishModels,
  modelSupportsImage,
  resolveGroupModels, resolveThinking,
  thinkingOffWarning,
  type FishModelConfig,
  type ResolvedGroupModels,
} from "../model/config.ts";
import { createModelCircuitBreaker, type ModelCircuitBreaker } from "../model/fallback.ts";
import { speakerCandidatesOf } from "../model/speaker-chain.ts";
import { cleanupStaleVideoTemps } from "../tools/video/tool.ts";
import { isLookDisabled } from "../tools/look/tool.ts";
import { scrubRecentMessageFromMaps } from "../commands/draw.ts";
import type { Fish } from "../harness.ts";
import { createGroupMemberMetaCache } from "../qq/group-member-meta.ts";
import { OneBot } from "../qq/onebot.ts";
import { resolveReplayLoopbackAssetOrigin } from "../qq/inbound-media.ts";
import {
  baseChatKey,
  formatChatKey,
  isGroupChatKey,
  isMasterPrivateChat,
  isMasterUser,
  isMasterUserOn,
  normalizeMasters,
  parseChatAddress,
  platformOfChatKey,
  type MasterMap,
  type PlatformId,
} from "../channel/address.ts";
import { orderByArrival, type ChannelMessage } from "../channel/types.ts";
import { buildAdapterRegistry } from "./adapters.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import { createWeChatAdapter } from "../adapters/wechat/index.ts";
import { createIlinkTransport } from "../adapters/wechat/ilink-transport.ts";
import { IlinkClient } from "../adapters/wechat/ilink-client.ts";
import { IlinkStateStore } from "../adapters/wechat/ilink-state.ts";
import { pickVoice } from "../qq/voice-route.ts";
import type { GroupsByPlatform } from "../channel/gate.ts";
import { engageGroupsIncludes } from "../channel/engage-next.ts";
import type { RecentChatMessage } from "../channel/debounce.ts";
import { replaceWatched, type WatchedMap } from "../qq/watch-state.ts";
import type { CompactResult } from "../compact.ts";
import { mergeVoiceHotFix, type TtsConfig } from "../tts.ts";
import { createChatlog } from "../records/chatlog.ts";
import { createUsageLedger } from "../records/usage.ts";
import { createConfigLoader } from "../fish-config.ts";
import type { RenderQqScreenshot } from "../screenshot/index.ts";
import { createScreenshotGroupNameCache } from "../screenshot/group-name.ts";
import { createScreenshotServiceFromEnv } from "./screenshot-wiring.ts";
import { AsrUnavailableError, createAsrClient, type AsrClient } from "../asr.ts";
import { createInFlightTracker } from "../round-guard.ts";
import { createCompactQueue, createSentStore } from "./runtime-helpers.ts";

// 每条入站消息的原始文本（卡片渲染 / pos: / neg: 直通段剥离之前取）：记忆 entry 只存群友原话，
// 不把 card_bilibili / forward_collapsed 等宿主文案写进 fish.inbound。WeakMap 键是消息对象，
// flush 时按 anchor 取回，消息对象丢弃后条目自动回收。
export const rawMemoryText = new WeakMap<ChannelMessage, string>();

/**
 * 记忆用原始文本：去掉 [卡片#N] 占位与全部 pos: / neg: 直通段，只留普通群友原话，再折叠单行、
 * 清不可见字符并中和宿主标签（跨平台兜底，F-1ab1f4f36736）。实现收在 src/compact.ts，与读取侧
 * renderMemoryTranscriptFromView 的旧库残留保底共用同一份纯函数；这里保留原导出路径，
 * pipeline / rounds / runtime 的注入面不变。
 */
export { memoryTextOf } from "../compact.ts";

// chatKey → 昵称 → QQ 号：memory scope 要把背景里最近发言的人映射成 subject。
// 每条入站消息（含被闸挡掉的）都登记，登记得越全，映射越准。
export const nameToQq = new Map<string, Map<string, string>>();

// 日志一行一个时间戳：gate 判定与发送记录以前没有时间，排查只能靠原话簿对齐
{
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const rawLog = console.log.bind(console);
  const rawError = console.error.bind(console);
  console.log = (...args: unknown[]) => rawLog(`[${stamp()}]`, ...args);
  console.error = (...args: unknown[]) => rawError(`[${stamp()}]`, ...args);
}

export const ctx = BACKGROUND_CONTEXT;

// 可热更新的行为配置：fish.config.json > .env > 内置默认
export const fishConfig = createConfigLoader();

// 会话 id → 映射键（chatKey 或 chatKey#人格）。chatKeys 存的是剥离人格的 base 键
// （emit 要解析数字 id），人格相关的配置（音色）必须走这张表，否则重启后
// 人格身份丢失 → personaOf 回退「默认」→ 拿默认音色开口（长征机用爱莉声音说话）
export const mappingKeys = new Map<string, string>();

/** 进程停机时用于中止在途异步 draw_remote 后台任务的控制器（在 drainOnStop 第一行触发）。 */
export const drawRemoteAbort = new AbortController();

let fishInstance: Fish | undefined;

export function setFish(instance: Fish): void {
  fishInstance = instance;
}

export function hasFish(): boolean {
  return fishInstance !== undefined;
}

export function getFish(): Fish {
  if (!fishInstance) {
    throw new Error("Fish runtime 尚未初始化，请先调用 bootRuntime()");
  }
  return fishInstance;
}

/**
 * 重耗时工具的「正在执行」文案（prompt/messages.md 的 working_*）：逐个显式取，
 * key 拼错只会拿到空文案不发，不报错。
 */
export function workingTextOf(tool: string): string {
  const fish = getFish();
  switch (tool) {
    case "video": return fish.prompts.messages["working_video"] ?? "";
    case "draw": return fish.prompts.messages["working_draw"] ?? "";
    case "draw_fast": return fish.prompts.messages["working_draw_fast"] ?? "";
    case "draw_interaction": return fish.prompts.messages["working_draw_interaction"] ?? "";
    case "qwen_draw": return fish.prompts.messages["working_qwen_draw"] ?? "";
    case "meme_import": return fish.prompts.messages["working_meme_import"] ?? "";
    case "meme_add": return fish.prompts.messages["working_meme_add"] ?? "";
    case "restart": return fish.prompts.messages["working_restart"] ?? "";
    default: return "";
  }
}

/** draw 阶段进度机械提示文案（直接用字面量键，供死文案静态扫描精确追踪）。 */
export function drawStageTextOf(stage: string): string {
  const messages = getFish().prompts.messages;
  if (stage === "refine") return messages["draw_stage_refine"] ?? "";
  if (stage === "detail") return messages["draw_stage_detail"] ?? "";
  return messages["draw_stage_sketch"] ?? "";
}

/** 按 provider 名从主模型凭据文件（config/auth.json）现读 API key；读不到返回 undefined，不抛错。 */
export function readAuthKey(provider: string): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(modelSelection.main.credentialsPath, "utf8")) as Record<string, { key?: unknown }>;
    const key = auth[provider]?.key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * chatKey（可能带人格后缀）→ 该会话的语音配置。
 * 只有 fish.config 的 voices 里明确配了这个人格，才有语音能力——没有兜底。
 * 兜底就是串音：任何没配音色的人格都会去用默认音色（长征机用爱莉声音开口）。
 * 云端 qwen-tts 的 Bearer key 在这里现读 auth.json 注入内存态，不写进 fish.config.json。
 */
export function voiceConfigFor(chatKey: string): TtsConfig | undefined {
  const cfg = fishConfig().config;
  const voice = pickVoice(cfg.voices, chatKey);
  if (!voice) return undefined;
  if (voice.engine !== "qwen-tts") return voice;
  const apiKey = readAuthKey(voice.provider ?? "qwen-token-plan-cn");
  // qwen-tts 热修正：全局 voiceHotFix 打底，单音色 voices.<人格>.hotFix 同词覆盖；两边都空就不挂 hotFix 键
  const hotFix = mergeVoiceHotFix(cfg.voiceHotFix, voice.hotFix);
  return { ...voice, ...(apiKey ? { apiKey } : {}), ...(hotFix ? { hotFix } : {}) };
}

// 特别关注：chatKey（不含人格后缀）→ userId → 备注。随机门用它提高被关注者的概率，
// 进模型前用它在那个人说话的那一行打标记，主动 @ 的身份闸也读它。
// 启动时从文档装载，watch 工具变更后即时**整份替换**（增量合并会让 remove 撤不掉）。
export const watchedByChat = new Map<string, WatchedMap>();
export function applyWatched(chatKey: string, people: { userId: string; name?: string; note: string }[]): void {
  // 主人不入特别关注名单（F9，双保险第二层）：watch add 已拒，装载/变更时再滤一次，
  // 旧文档里的脏数据也拦在镜像外。过滤后为空的群照常删 key（整份替换语义不变）。
  const platform = platformOfChatKey(chatKey);
  const kept = people.filter((p) => !isMasterUserOn(masters, platform, p.userId));
  // 空名单会直接删 key：否则「这个群有特别关注」永远为真
  replaceWatched(watchedByChat, baseChatKey(chatKey), kept);
}

// 运行时数据目录：唯一解析点在 src/paths.ts（YUGANG_ROOT / YUGANG_HOME 优先，否则按文件位置推）。
// 这里只做落盘与一行启动日志：路径一漂，这行就是最先对不上的地方。
export const HOME = DATA_HOME;
mkdirSync(HOME, { recursive: true });
console.log(`[鱼缸] 数据目录 ${HOME}（仓库根 ${REPO_ROOT}）`);

cleanupStaleVideoTemps(); // 清掉上次被打断的抽帧临时目录（正常路径在 finally 里删）

export const modelSelection = loadFishModels();

/** 统一 ASR 客户端（models.asr 全局独占角色；未配置角色则 undefined = 语音不转写）。缺凭据时仍构造，
 *  但 voiceAsrEnabled 恒为 false、客户端自身也 no_key 零请求。供 onebot 消费并预留给 Phase 2 的 video 音轨。 */
export const asrClient: AsrClient | undefined = modelSelection.asr
  ? createAsrClient(modelSelection.asr, {
      onUsage: (event) => {
        console.log(`[鱼缸] ASR ${event.provider}/${event.modelId} ${event.format} ${event.latencyMs}ms tokens=${event.totalTokens}`);
      },
    })
  : undefined;
if (modelSelection.asr && !modelSelection.asr.apiKey) {
  console.warn("[鱼缸] ⚠ models.asr 缺少凭据，入站语音识别将跳过并降级为占位");
}

export const config = {
  onebotUrl: process.env.ONEBOT_WS_URL ?? "ws://127.0.0.1:3001",
  onebotToken: process.env.ONEBOT_TOKEN,
  // 模型与凭据：只认 config/models.json 的 models 角色表 + 同目录 auth.json，见 src/model/config.ts
  modelConfig: modelSelection.main,
  mediaRoot: MEDIA_ROOT,
  sandboxRoot: SANDBOX_ROOT,
  promptRoot: PROMPT_ROOT,
  workspaceRoot: WORKSPACE_ROOT,
  /** QQ 主人（旧形态，周报等 QQ 专属链路仍直接读它）；多平台主人映射见下方 masters。 */
  master: process.env.MASTER_QQ ?? "",
  /** QQ 群白名单（旧形态 GROUPS）；按平台的群名单见下方 groupsByPlatform。 */
  groups: (process.env.GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  bypassGroups: (process.env.BYPASS_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  drawGroups: (process.env.DRAW_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ehGroups: new Set((process.env.EH_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
  // 周报群：每周日 21 点把这一周的群画像发到这个群（留空 = 不发）
  weeklyGroupId: process.env.WEEKLY_GROUP_ID ?? "",
  /** 平台开关：QQ 默认开（显式 false 才关）；微信默认关，开之前先 npm run wechat login。 */
  qqEnabled: process.env.QQ_ENABLED !== "false",
  wechatEnabled: process.env.WECHAT_ENABLED === "true",
  /** 微信主人（ilink 用户 id，登录成功时命令行打印）。 */
  masterWechat: process.env.MASTER_WECHAT ?? "",
  /** 微信群白名单（本期微信无群聊能力，仅预留）。 */
  wechatGroups: (process.env.WECHAT_GROUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  wechatApiBase: process.env.WECHAT_API_BASE ?? "https://ilinkai.weixin.qq.com",
  wechatCdnBase: process.env.WECHAT_CDN_BASE ?? "https://novac2c.cdn.weixin.qq.com/c2c",
};
/** 各平台主人账号：QQ（MASTER_QQ）与微信（MASTER_WECHAT）同住一张映射，按平台隔离；
 *  平台关闭（QQ_ENABLED=false / 微信未启用）时该平台的主人不登记——否则会空跑 QQ 的逛轮 / 新闻 / 周报，
 *  还会把「没设主人」的启动告警掩盖掉（masters.qq 恒非空）。 */
export const masters: MasterMap = normalizeMasters({
  ...(config.qqEnabled ? { qq: config.master } : {}),
  ...(config.wechatEnabled ? { wechat: config.masterWechat } : {}),
});
/** 各平台群白名单：QQ 沿用 GROUPS（空 = 所有 QQ 群）；微信仅在启用时登记（本期无群聊能力）。
 *  平台关闭时同样不登记：engage 群表 / 搭话闸随之收敛，不会给已关闭的平台维护相位。 */
export const groupsByPlatform: GroupsByPlatform = {
  ...(config.qqEnabled ? { qq: config.groups } : {}),
  ...(config.wechatEnabled ? { wechat: config.wechatGroups } : {}),
};
/** 可搭话（GROUPS 白名单内）的 QQ 群号：空名单 = 没有（与 engageGroupsIncludes 同语义）。 */
export const qqGroupAllowed = (groupId: number | string): boolean => {
  const allowed = groupsByPlatform.qq ?? [];
  return allowed.length === 0 || allowed.includes(String(groupId));
};
/** 可搭话群的全量会话键（各平台 platform:group:<id>）：engage 状态机的群表。 */
export const engageChatKeys = (): string[] => {
  const keys: string[] = [];
  for (const [platform, groups] of Object.entries(groupsByPlatform)) {
    for (const group of groups ?? []) keys.push(formatChatKey(platform as PlatformId, "group", group));
  }
  return keys;
};
mkdirSync(config.mediaRoot, { recursive: true });
mkdirSync(config.sandboxRoot, { recursive: true });

export const models = createFishModels(modelSelection.main);

// 思考开关的机械体检：thinking=false 但该模型根本关不掉时明确告警。
// 不告警的后果是「以为关了其实按服务端最高档跑」，回复慢而且查不出来。
if (resolveThinking(fishConfig().config.thinking, modelSelection.main) === "off") {
  const warn = thinkingOffWarning(modelSelection.main);
  if (warn) console.warn(`[鱼缸] ⚠ 思考关不掉：${warn}`);
}
// 视觉模型可能是另一个 provider（例如主体走 codex 订阅、识图仍用 glm）：
// 把它也挂进同一个 Models，否则 getModel 拿不到 → 看图直接判「服务不稳」
if (modelSelection.vision.providerId !== modelSelection.main.providerId) {
  addFishProvider(models, modelSelection.vision);
  console.log(`[鱼缸] 视觉模型 provider 已挂载：${modelSelection.vision.providerId}/${modelSelection.vision.modelId}`);
}
// 视觉兜底同理：主视觉失败/被内容审核拒时换它再试一轮；不配就没有兜底
if (modelSelection.visionFallback
  && modelSelection.visionFallback.providerId !== modelSelection.main.providerId
  && modelSelection.visionFallback.providerId !== modelSelection.vision.providerId) {
  addFishProvider(models, modelSelection.visionFallback);
  console.log(`[鱼缸] 视觉兜底 provider 已挂载：${modelSelection.visionFallback.providerId}/${modelSelection.visionFallback.modelId}`);
}
// 云端专职画图 Agent（models.drawer，缺省回退 main）同理；启动即核对模型确实在池里，缺了直接拒启
const { providerId: drawerProviderId } = modelSelection.drawer;
if (drawerProviderId !== modelSelection.main.providerId
  && drawerProviderId !== modelSelection.vision.providerId
  && drawerProviderId !== modelSelection.visionFallback?.providerId) {
  addFishProvider(models, modelSelection.drawer);
  console.log(`[鱼缸] 画图规划 provider 已挂载：${drawerProviderId}/${modelSelection.drawer.modelId}`);
}
export const drawerModel = { provider: modelSelection.drawer.providerId, modelId: modelSelection.drawer.modelId };
assertModelExists(models, drawerModel.provider, drawerModel.modelId);
// 隔离浏览器子代理（models.browser，缺省回退 main）同理；启动即核对模型确实在池里，缺了直接拒启
const { providerId: browserProviderId } = modelSelection.browser;
if (browserProviderId !== modelSelection.main.providerId
  && browserProviderId !== modelSelection.vision.providerId
  && browserProviderId !== modelSelection.visionFallback?.providerId
  && browserProviderId !== drawerProviderId) {
  addFishProvider(models, modelSelection.browser);
  console.log(`[鱼缸] 浏览器子代理 provider 已挂载：${browserProviderId}/${modelSelection.browser.modelId}`);
}
export const browserModel = { provider: modelSelection.browser.providerId, modelId: modelSelection.browser.modelId };
assertModelExists(models, browserModel.provider, browserModel.modelId);
export const mainModel = { provider: modelSelection.main.providerId, modelId: modelSelection.main.modelId };
export const visionModel = { provider: modelSelection.vision.providerId, modelId: modelSelection.vision.modelId };
export const visionFallbackModel = modelSelection.visionFallback
  ? { provider: modelSelection.visionFallback.providerId, modelId: modelSelection.visionFallback.modelId }
  : undefined;

// 分群 / 私聊覆盖与全部兜底链（models.byGroup / models.fallbacks，重启生效、严禁热切）：
// 各处引用的不同 provider 同样挂进同一个 Models 池，每个角色与兜底启动即核对模型确实在池里（缺了直接拒启）；
// 未列入的群 / 未配置私聊覆盖的私聊 / worker 会话一律回落全局（私聊命中 byGroup["private"]，键由 modelsGroupOverrideKey 派生）。
const registeredProviders = new Set(
  [modelSelection.main, modelSelection.vision, modelSelection.visionFallback, modelSelection.drawer, modelSelection.browser]
    .filter((cfg): cfg is FishModelConfig => cfg !== undefined)
    .map((cfg) => cfg.providerId),
);
const ensureFallbackRegistered = (cfg: FishModelConfig | null | undefined, label: string): void => {
  if (!cfg) return;
  if (!registeredProviders.has(cfg.providerId)) {
    registeredProviders.add(cfg.providerId);
    addFishProvider(models, cfg);
    console.log(`[鱼缸] ${label} provider 已挂载：${cfg.providerId}/${cfg.modelId}`);
  }
  assertModelExists(models, cfg.providerId, cfg.modelId);
};
// 子代理细粒度角色（worker / news / research / eh / sandbox / repo）：与 drawer / browser 同款待遇——
// 未配置时与 main 同一对象（provider 已在池里，零动作）；配了独立 provider 则挂进池并核对模型
for (const role of SUBAGENT_DIALOGUE_ROLE_IDS) {
  ensureFallbackRegistered(modelSelection[role], `子代理角色(${role})`);
}
for (const role of FALLBACK_ROLES) {
  const list = modelSelection.fallbacks[role];
  for (const cfg of list) {
    ensureFallbackRegistered(cfg, `全局兜底(${role})`);
  }
  if (list.length > 0) {
    console.log(`[鱼缸] 全局兜底链 ${role}: ${list.map((c) => `${c.providerId}/${c.modelId}`).join(" -> ")}`);
  }
}
for (const [groupKey, entry] of Object.entries(modelSelection.byGroup ?? {})) {
  for (const cfg of [entry.main, entry.vision, entry.visionFallback, entry.drawer, entry.browser, ...SUBAGENT_DIALOGUE_ROLE_IDS.map((role) => entry[role])]) {
    ensureFallbackRegistered(cfg, `分群模型(${groupKey})`);
  }
  for (const role of FALLBACK_ROLES) {
    for (const cfg of entry.fallbacks?.[role] ?? []) {
      ensureFallbackRegistered(cfg, `分群兜底(${groupKey}.${role})`);
    }
  }
  // 只覆盖 main 的群也要过思考开关体检：解析结果为 off 但该群模型关不掉时明确告警
  if (entry.main && resolveThinking(fishConfig().config.thinking, entry.main) === "off") {
    const warn = thinkingOffWarning(entry.main);
    if (warn) console.warn(`[鱼缸] ⚠ byGroup[${groupKey}] 思考关不掉：${warn}`);
  }
}

/** 进程级共享模型熔断器：所有角色、会话与后台链路共用同一健康状态。 */
export const modelCircuit: ModelCircuitBreaker = createModelCircuitBreaker();

/** 在途轮次按会话的活跃模型栈（每轮唯一 symbol token）：支持并发 @ 轮按各自 token 释放而不互相误删。 */
const activeModelByChat = new Map<string, Array<{ token: symbol; config: FishModelConfig }>>();

export function pushActiveMainForChat(chatKey: string, config: FishModelConfig): symbol {
  const key = baseChatKey(chatKey);
  const token = Symbol("active-main");
  const stack = activeModelByChat.get(key) ?? [];
  stack.push({ token, config });
  activeModelByChat.set(key, stack);
  return token;
}

export function popActiveMainForChat(chatKey: string, token: symbol): void {
  const key = baseChatKey(chatKey);
  const stack = activeModelByChat.get(key);
  if (!stack) return;
  const idx = stack.findIndex((item) => item.token === token);
  if (idx >= 0) stack.splice(idx, 1);
  if (stack.length === 0) activeModelByChat.delete(key);
}

/** 返回某会话的主对话有序候选链（主模型在前，已去重）。 */
export function mainChainForChat(chatKey?: string): readonly FishModelConfig[] {
  const resolved = modelsForChat(chatKey);
  const seen = new Set<string>([`${resolved.main.providerId}\0${resolved.main.modelId}`]);
  const chain: FishModelConfig[] = [resolved.main];
  for (const fb of resolved.fallbacks.main) {
    const key = `${fb.providerId}\0${fb.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chain.push(fb);
  }
  return chain;
}

/** 返回某会话当前实际生效的主对话模型（优先在途轮活跃模型栈顶，否则按共享熔断器只读 peekActive）。 */
export function effectiveMainForChat(chatKey?: string): FishModelConfig {
  if (chatKey !== undefined) {
    const stack = activeModelByChat.get(baseChatKey(chatKey));
    const top = stack?.[stack.length - 1];
    if (top) return top.config;
  }
  const chain = mainChainForChat(chatKey);
  const wrapped = chain.map((cfg) => ({ provider: cfg.providerId, modelId: cfg.modelId, config: cfg }));
  return modelCircuit.peekActive(wrapped)?.config ?? chain[0]!;
}

/**
 * 某会话生效的全角色表（models.byGroup 命中优先，否则全局 models.<role>）：chatKey 可带 #人格 后缀；
 * 私聊（qq:private:* / wechat:private:*，含 #人格 后缀）统一命中 byGroup["private"]，worker / 未列入 byGroup 的会话恒为全局。
 * 渲染只读、不写库，宿主各消费点统一从这里现解析。
 */
export function modelsForChat(chatKey?: string): ResolvedGroupModels {
  return resolveGroupModels(modelSelection, chatKey);
}
export const speakerCandidatesForChat = (chatKey: string): ReturnType<typeof speakerCandidatesOf> => speakerCandidatesOf(modelsForChat(chatKey));

/** 搭话判定的唯一入口（next-only，2026-11 起）：该会话是否为 GROUPS 白名单群。
 *  gate / 状态机 / runtime 裁剪 / in-flight 登记全部走这里，不许各自判断；
 *  私聊与 worker 会话恒 false（不登记在途，runtime 的窗口协议小节照旧裁掉）。 */
export function engageNextOf(chatKey: string): boolean {
  return engageGroupsIncludes(groupsByPlatform, chatKey);
}

// inline 直读开关：单轨主模型的原生识图能力——该会话 main 支持图片输入且未 /关看图，且当前实际活跃模型同样支持图片输入；
// 与 models.vision 是否同模型无关（vision 只服务 look / 抽帧等旁路，不再反向锁住入站附图直读）。
export const inlineVisionOn = (chatKey?: string): boolean => {
  const resolved = modelsForChat(chatKey);
  if (isLookDisabled()) return false;
  if (!modelSupportsImage(resolved.main)) return false;
  return modelSupportsImage(effectiveMainForChat(chatKey));
};

/** 会话来源是否在安全域内：按平台解析会话键——私聊只认该平台主人、群只认该平台名单；
 *  平台能力不覆盖的会话类型（如微信群聊）显式拒绝并留痕（fail closed）；非法键恒 false。
 *  导出供多平台并发集成测试直接求值（对隔离环境里装配的真实注册表判定），生产调用点仍只在 normalizeInbound。 */
export function isAuthorizedChatSource(chatKey: string, userId: number | string, groupId?: number | string): boolean {
  const address = parseChatAddress(chatKey);
  if (address === undefined) return false;
  const adapter = registry.forChatKey(chatKey);
  if (adapter !== undefined) {
    const supported = address.kind === "group" ? adapter.capabilities.groupChat : adapter.capabilities.privateChat;
    if (!supported) {
      console.warn(`[鱼缸] ${address.platform} 不支持${address.kind === "group" ? "群聊" : "私聊"}，已拒绝入站 ${chatKey}`);
      return false;
    }
  }
  if (address.kind === "private") {
    if (String(userId) !== address.id) return false;
    if (isMasterPrivateChat(masters, chatKey)) return true;
    return address.platform === "qq" && fishConfig().config.privateWhitelist.includes(address.id);
  }
  const allowed = groupsByPlatform[address.platform];
  return allowed !== undefined && (allowed.length === 0 || allowed.includes(address.id) || allowed.includes(String(groupId ?? "")));
}

/** QQ 协议客户端：协议侧专属的宿主职责（入站图片下载许可、视频登记簿、合集缓存、配速、重连补发）
 *  仍由宿主直接持有；跨平台的收发一律经下方 registry（src/app/adapters.ts）路由，不再直调 onebot.send*。 */
/** 群 notice 事件流水（群数据采集 Phase 1）：白名单非空才过滤；写入失败只记日志，绝不影响入站链路。 */
const eventLog = createEventLog(EVENTS_DIR, config.groups.length > 0 ? new Set(config.groups) : undefined);
/** 消息撤回墓碑账本（recall_messages）：与原话簿同目录结构、只追加；写入失败只记日志，绝不影响入站链路。 */
const recallTombstones = createRecallTombstones(RECALL_TOMBSTONES_DIR);

export const onebot = new OneBot(config.onebotUrl, config.onebotToken, config.mediaRoot, {
  // 离线回放专用：仅 YUGANG_REPLAY=1 且非容器、onebotUrl 为 ws://127.0.0.1:<port> 时放行 faux 环回图源；生产恒 undefined
  replayAssetOrigin: resolveReplayLoopbackAssetOrigin(config.onebotUrl),
  sandboxRoot: config.sandboxRoot,
  videoRoot: INBOUND_VIDEO_ROOT,
  videoGroupAllowed: (groupId) => qqGroupAllowed(groupId),
  // 群数据采集（Phase 1）：12 类群 notice 先于既有链路落流水（旁路：回调抛错只记日志，不阻断视频转消息与回戳）
  onGroupNotice: (event) => {
    eventLog.append(event);
    // 群成员角色 / 专属头衔缓存原地增量更新（Task 5）：头衔 / 管理员任免 / 退群；未缓存的群与空 userId 由缓存层自行忽略
    groupMemberMeta.applyNotice(event);
    // 群名变更即时刷新截图顶栏群名缓存：新名经清洗才写，空名 / 兜底假名让缓存失效（下次截图重新懒取）
    if (event.kind === "group_name") {
      const chatKey = formatChatKey("qq", "group", event.groupId);
      if (!screenshotGroupNames.remember(chatKey, event.nameNew)) screenshotGroupNames.invalidate(chatKey);
    }
    // 撤回墓碑（recall_messages 回溯时剔除已撤回原话）：白名单口径与入站授权 / 媒体下载一致
    if (event.kind === "group_recall" && qqGroupAllowed(event.groupId) && event.messageId) {
      recallTombstones.append({
        at: event.at,
        chat: formatChatKey("qq", "group", event.groupId),
        msgId: event.messageId,
        ...(event.userId ? { userId: event.userId } : {}),
        ...(event.operatorId ? { operatorId: event.operatorId } : {}),
      });
      // 同步剔除轮引擎内存里的该消息（recent / recentBySender / 跳拍待补齐队列），防跳拍暂存后被撤回的原话回流模型
      scrubRecalledMessage(formatChatKey("qq", "group", event.groupId), event.messageId);
    }
  },
  // 私聊撤回墓碑：认主人与私聊白名单好友（非白名单私聊本就不入原话簿）
  onFriendRecall: (event) => {
    const uid = String(event.userId ?? "");
    if (!isMasterUser(masters, "qq", uid) && !fishConfig().config.privateWhitelist.includes(uid)) return;
    recallTombstones.append({
      at: event.at,
      chat: formatChatKey("qq", "private", event.userId),
      msgId: event.messageId,
      userId: event.userId,
    });
    scrubRecalledMessage(formatChatKey("qq", "private", event.userId), event.messageId);
  },
  // 入站图片只在安全域内下载（与 isAuthorizedChatSource 同口径，但这是协议帧层：认 QQ 群 / 主人 / 私聊白名单好友）
  shouldDownloadMedia: (frame) => {
    if (frame.message_type === "group") return qqGroupAllowed(frame.group_id ?? "");
    if (frame.message_type === "private") {
      const uid = String(frame.user_id ?? "");
      return isMasterUser(masters, "qq", uid) || fishConfig().config.privateWhitelist.includes(uid);
    }
    return false;
  },
  onReconnect: () => {
    void drainLoop().catch(() => {});
    // 重连后立刻重预热群成员角色 / 头衔缓存（断线期间的头衔 / 任免变动靠群通知补不回来）；非阻塞、失败由缓存层吞掉
    void groupMemberMeta.prewarm(config.groups);
  },
  // 出站配速下沉到 onebot 发送层（终验 #3）：每条物理消息实际发送前按会话等待，
  // 热读取 fishConfig（改配置下一拍生效）；0 = 关闭
  pacingSeconds: () => fishConfig().config.sendPacingSeconds,
  // 入站语音转写：热读 fish.config.asr.enabled，缺 models.asr 凭据时恒 false（零 get_record / 零下载 / 零 ASR 请求）
  voiceAsrEnabled: () => Boolean(modelSelection.asr?.apiKey) && fishConfig().config.asr.enabled !== false,
  transcribeVoice: asrClient
    ? async (audio, signal) => {
        try {
          const result = await asrClient.transcribeAudio({ ...audio, maxSeconds: fishConfig().config.asr.maxSeconds }, signal);
          return { ok: true as const, text: result.text, empty: result.empty };
        } catch (error) {
          if (error instanceof AsrUnavailableError) return { ok: false as const, reason: error.reason };
          // 其它异常（含预算取消）：不透出任何上游文本，只报类别，由 onebot 降级 [语音]
          return { ok: false as const, reason: error instanceof Error && error.name === "AbortError" ? "timeout" : "error" };
        }
      }
    : undefined,
});

/** 群成员角色 / 专属头衔缓存（Task 5）：给每条群聊入站消息补齐 `[群主]` / `[管理员]` / `[头衔:…]` 所需事实。
 *  拉取经 `onebot.groupMembersFull(groupId, signal)`（get_group_member_list, no_cache），热命中同步返回、冷缓存单飞、失败负缓存冷却；
 *  群通知（title / group_admin / group_decrease）在上方 onGroupNotice 里原地增量更新；`connectAdapters`（协议端连上后，经 runtime
 *  的 `prewarmGroupMemberMeta`）与上方 `onReconnect` 预热 `.env GROUPS` 白名单群。
 *  闭包只在运行时调用，所以这里能引用上方 onebot（与 screenshotGroupNames 同模式）。 */
export const groupMemberMeta = createGroupMemberMetaCache({
  fetchMembers: (groupId, signal) => onebot.groupMembersFull(groupId, signal),
});

// ── QQ 消息截图（2026-12-19 Phase 2）：无网渲染 sidecar（yugang-renderer）客户端 ──
// 按 .env 的 RENDERER_URL / RENDERER_TOKEN 构造；URL 或 TOKEN 任一未配置即 undefined（/截图 回未配置提示、screenshot_messages 不注册，
// 绝不半配置启动；渲染端缺令牌时只健康检查、渲染请求一律 401，宿主不得在缺令牌时构造服务白跑）。同一个实例同时注入机械 /截图（pipeline → createCommandHandler）与主鱼 screenshot_messages（openFish），
// 群级单飞锁在 src/screenshot 模块级共享；maxMessages 每次截图现读热配置（/截图 的条数封顶就靠它）。
export const qqScreenshotService: RenderQqScreenshot | undefined = createScreenshotServiceFromEnv(process.env, {
  onebot,
  screenshotsRoot: SCREENSHOTS_MEDIA_ROOT,
  screenshotsRootOf: (groupId) => {
    const root = chatSandboxRoot(config.sandboxRoot, formatChatKey("qq", "group", groupId));
    return root ? join(root, "screenshots") : SCREENSHOTS_MEDIA_ROOT;
  },
  avatarsRoot: AVATARS_MEDIA_ROOT,
  maxMessages: () => fishConfig().config.screenshot.maxMessages,
});

// ── 多平台适配器注册表（src/app/adapters.ts 装配）：入站汇流、出站按会话键路由，QQ 只是其中一个平台 ──
/** 微信登录态与适配器装配：botToken 只在 auth.json → 内存，这里绝不打印；未登录 / 未启用时返回 undefined（该平台不注册，其他平台照常）。 */
function buildWeChatAdapter(): ReturnType<typeof createWeChatAdapter> | undefined {
  if (!config.wechatEnabled) return undefined;
  const auth = new IlinkStateStore({ authPath: AUTH_PATH }).loadAuth();
  if (!auth) {
    console.error("[鱼缸] WECHAT_ENABLED 开着但微信没登录：npm run wechat login（该平台不启用，其他平台照常）");
    return undefined;
  }
  const client = new IlinkClient({
    apiBase: auth.apiBase || config.wechatApiBase,
    cdnBase: config.wechatCdnBase,
    botToken: auth.botToken,
  });
  const transport = createIlinkTransport({
    client,
    mediaRoot: config.mediaRoot,
    sandboxRoot: config.sandboxRoot,
    selfId: auth.ilinkBotId,
    // 入站图片只在安全域内下载（与 QQ shouldDownloadMedia 同口径）：微信只有主人私聊是安全域
    downloadImageAllowed: (chatKey) => isMasterPrivateChat(masters, chatKey),
  });
  // 语音：iLink 需 SILK 编码器，仓库没有 → 传输层不暴露 sendVoice，适配器把 voice 收敛为 false（模型不会被白耗语音额度）
  return createWeChatAdapter(transport);
}

export const registry: AdapterRegistry = buildAdapterRegistry({
  ...(config.qqEnabled ? { qq: { client: onebot } } : {}),
  ...(config.wechatEnabled ? { wechatTransportFactory: () => buildWeChatAdapter() } : {}),
});

/** 截图顶栏群名（可选）：按群懒取一次 `get_group_info` 并进程内缓存（缓存逻辑在 src/screenshot/group-name.ts：按 baseChatKey 归一，
 *  `群${groupId}` 兜底假群名与空名不缓存）；同步签名只能返回已缓存值——首次未命中返回 undefined（顶栏省略群名或由取材层从消息
 *  自带的 group_name 补）并后台补齐，失败静默。群名是平台外部文本：先过 sanitizeExternalText（≤64 字），只进严格转义的渲染模板，
 *  绝不进模型上下文（与 sessions.profileFor 不采信群名的口径不冲突——那是进模型的群档案）。 */
const screenshotGroupNames = createScreenshotGroupNameCache();

export function groupNameOf(chatKey: string): string | undefined {
  const cached = screenshotGroupNames.get(chatKey);
  if (cached !== undefined) return cached;
  if (!isGroupChatKey(chatKey)) return undefined;
  const adapter = registry.forChatKey(chatKey);
  if (!adapter?.groupInfo) return undefined;
  void adapter
    .groupInfo(chatKey)
    .then((info) => {
      screenshotGroupNames.remember(chatKey, info?.name);
    })
    .catch(() => {});
  return undefined;
}

export function platformConnected(platform: PlatformId): boolean {
  return registry.get(platform)?.isConnected() ?? false;
}

/** 任一已注册平台在线即算可服务（替代旧的单平台 onebotReady）。 */
export function anyAdapterConnected(): boolean {
  return registry.list().some((adapter) => adapter.isConnected());
}

/** 某会话能否补发：所属平台适配器已连接才发；平台没注册 / 未连接一律留在队列（不丢也不卡死其他会话）。 */
export function conversationDrainable(conversationId: number): boolean {
  const chatKey = chatKeys.get(String(conversationId));
  if (chatKey === undefined) return anyAdapterConnected();
  return registry.forChatKey(chatKey)?.isConnected() ?? false;
}

// 戳一戳是协议层机械互动：只认 GROUPS 白名单群，不进模型、不进 outbox；回戳经该会话所属适配器发出。
registry.onPoke(({ chatKey, userId }) => {
  if (!engageNextOf(chatKey)) return;
  void registry.forChatKey(chatKey)?.sendPoke?.(chatKey, userId).catch((error: unknown) => {
    console.error(`[鱼缸] 回戳失败 ${chatKey}/${userId}`, error instanceof Error ? error.message : error);
  });
});

export const chatlog = createChatlog(CHATLOG_DIR);
export const usage = createUsageLedger(join(HOME, "usage"));

// 幂等表：崩溃重放时不重复发同一句（损坏安全回退、原子落盘、内存封顶 5000）
export const sentStore = createSentStore(join(HOME, "sent.json"), 5000);

// conversationId → 所在会话（剥离人格），用来做引用和贴表情
export const chatKeys = new Map<string, string>();
// 换页（自动 / 手动 `/压缩`）按会话串行排班：队列非空期间不允许新提交，被@只回机械忙碌语
export const compactQueue = createCompactQueue<CompactResult>();

// ── 携话 next（开窗两态）的轮级互斥（决策 8 + shard 修订）─────────────────
export const inFlight = createInFlightTracker();

// 会话忙（换页 / next 在途轮）的判定：起新提交与起换页前都要先看它。
export function conversationBusy(id: string | number): boolean {
  const key = String(id);
  return compactQueue.isCompacting(key) || inFlight.isBusy(key);
}

export function hasAmbientInFlight(id: string | number): boolean {
  return inFlight.hasAmbient(id);
}

/** @ 轮等待在途 ambient（shard）/ injection 轮清零：上限 timeoutMs，超时返回 false（转 busy_reply）。 */
export function waitAmbientClear(id: string | number, timeoutMs: number): Promise<boolean> {
  return inFlight.waitAmbientClear(id, timeoutMs);
}

export const conversations = new Map<string, Conversation>();
export const conversationLoading = new Map<string, Promise<Conversation>>();

// 群内存流水（inbound 写、rounds 读，集中于此切断双向耦合）
export const recent = new Map<string, RecentChatMessage[]>();
export const recentBySender = new Map<string, RecentChatMessage[]>();

/**
 * 撤回同步清理回调（审查 F-c2306b40cad5）：`group_recall` / `onFriendRecall` 写完墓碑后触发，由 runtime 在装配轮引擎时
 * 接到 `RoundEngine.scrubRecalledMessage`（state 不能反向 import runtime，故经此注册器解耦；未装配时静默跳过）。
 */
let recallScrubHook: ((chatKey: string, messageId: string | number) => void) | undefined;
export function setRecallScrubHook(hook: ((chatKey: string, messageId: string | number) => void) | undefined): void {
  recallScrubHook = hook;
}
function scrubRecalledMessage(chatKey: string, messageId: string | number): void {
  try {
    recallScrubHook?.(chatKey, messageId);
  } catch (error) {
    console.warn(`[鱼缸] 撤回同步清理失败 ${chatKey}`, error instanceof Error ? error.message : String(error));
  }
}

/**
 * 本群近期流水里出现过的消息 id（含群友引用过的 `quoted.id`）：screenshot_messages 锚点白名单的第二层凭据
 * （第一层是本轮 [m:…] 注入窗口 trigger.quoteIds，第三层是本轮经 recall_messages 查出的历史消息）。
 * 按 baseChatKey 取桶（与 createRecentMessagesOf 同口径）；每次现算、零缓存，空桶 / 未知群返回空集。
 */
export function recentMessageIdsOf(chatKey: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const m of recent.get(baseChatKey(chatKey)) ?? []) {
    if (m.messageId !== undefined && m.messageId !== null && String(m.messageId) !== "") ids.add(String(m.messageId));
    const quotedId = m.quoted?.id;
    if (quotedId !== undefined && quotedId !== null && String(quotedId) !== "") ids.add(String(quotedId));
  }
  return ids;
}
const SENDER_HISTORY_CAP = 20;
const SENDER_HISTORY_MAX_KEYS = 2000;

/** 流水 key：群 chatKey + 发送者，中间用 NUL 分隔（chatKey 里不含 NUL）。 */
export function senderHistoryKey(chatKey: string, userId: number | string): string {
  return `${chatKey}\0${userId}`;
}

export function rememberBySender(chatKey: string, userId: number | string, line: RecentChatMessage): void {
  const key = senderHistoryKey(chatKey, userId);
  const lines = orderByArrival([...(recentBySender.get(key) ?? []), line]);
  if (lines.length > SENDER_HISTORY_CAP) lines.splice(0, lines.length - SENDER_HISTORY_CAP);
  recentBySender.delete(key);
  recentBySender.set(key, lines);
  if (recentBySender.size > SENDER_HISTORY_MAX_KEYS) {
    const oldest = recentBySender.keys().next();
    if (!oldest.done) recentBySender.delete(oldest.value);
  }
}

export function scrubRecentMessage(
  chatKey: string,
  userId: number | string,
  messageId?: string | number,
  arrivalSeq?: number,
): void {
  scrubRecentMessageFromMaps(recent, recentBySender, chatKey, senderHistoryKey(chatKey, userId), messageId, arrivalSeq);
}

// 流水上限：固定 30。
export const recentCap = () => 30;

// 启动先把上次没发出去的消息补发掉
export async function drainLoop(): Promise<void> {
  try {
    // 平台故障隔离：fish.drain 经 drainableOf 谓词（openFish 时注入 conversationDrainable）只冲在线平台的
    // 会话，掉线平台的队列原地留着（不在它重连前丢弃）。不能改成 fish.drain(ids)：extra 是与 ChatsDoc.chats
    // 的并集而非白名单，掉线平台的队列照样会被冲掉、在 emit 的 notSent:true 下永久丢消息。
    // 有平台掉线且没有任何可补发的会话时连 outbox 快照都不碰。
    const offline = registry.list().some((adapter) => !adapter.isConnected());
    if (offline && drainableConversationIds().length === 0) return;
    const fish = getFish();
    const sent = await fish.drain();
    if (sent > 0) console.log(`[鱼缸] 补发 ${sent} 条`);
  } catch (error) {
    console.error("[鱼缸] 补发失败", error instanceof Error ? error.message : error);
  }
}

/** 在线平台所属会话 id（chatKeys 里没登记的会话不算：没发过东西就没东西要补）。 */
export function drainableConversationIds(): number[] {
  const ids: number[] = [];
  for (const conversationId of chatKeys.keys()) {
    const id = Number(conversationId);
    if (Number.isFinite(id) && conversationDrainable(id)) ids.push(id);
  }
  return ids;
}
