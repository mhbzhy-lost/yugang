/**
 * 画师子代理的内部工具表（Spec §2.2 / Plan Wave 2 Task 6）：把主鱼原先的 5 个生图 / 词表工具收拢为
 * Clean 子代理可调用的 `SubagentTool`，轮级机械状态一律以 jobId 为键：
 *  - `tags`：角色 / 画风 / Danbooru 词表——复用 `src/tools/tags` 的 `createTagsTool`，零第二份逻辑；
 *  - `draw` / `qwen_draw` / `wan_gif`：复用 Wave 1 Task 4 抽出的纯内核 `execLocalDrawKernel` /
 *    `execQwenDrawKernel` / `execWanGifKernel`，scope = `{ conversationId, scopeKey: jobId, round: jobId }`：
 *    `draw_uncertain` 禁重 POST 按 jobId 生效，本地 `draw` / `qwen_draw` 仍共享 engine.ts 的 `runExclusive` 单飞锁；
 *  - `draw_remote`：子代理内同步执行（没有「受理 / 后台」两段），复用 `runDrawRemote` 与同一套参考图安全围栏口径；
 *  - 出图一律经宿主注入的 `deliverOutbound`（`deliverDrawRemote` 同款：fish.outbound + outbox 直发），
 *    绝不经子代理的嘴、也不触发主鱼的 `onLongWork` / `onOutboundEnqueued`。
 *
 * 轮级快照：主鱼原轮在派单返回后即收尾（`bypassOf` / `triggerOf` 随之清空），所以派单入口必须同步快照
 * `bypassOf(round)` 与 `triggerOf(round)`，这里把它们钉成任务期常量透传给内核（内核以 jobId 作 round 调用回调）。
 *
 * 本文件零写库、零 LiveDoc；内核入口闸、参数校验、参考图围栏与错误文案全部沿用既有实现。
 */
import { extname, resolve, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { renderTemplate, type AgentToolSpec } from "../../prompt/index.ts";
import { DRAW_REMOTE_DEFAULTS, type DrawRemoteConfig, type DrawRemoteProvider } from "../../fish-config.ts";
import {
  assertAspectRatioSupported,
  DrawRemoteError,
  MAX_REFERENCE_IMAGES_BY_PROVIDER,
  preflightDrawRemote,
  runDrawRemote,
  type DrawRemoteAspectRatio,
  type DrawRemoteReferenceImage,
} from "../../media/draw-remote/index.ts";
import { cleanUpstreamText } from "../../media/draw-remote/redact.ts";
import { readBoundedFile, sniffImageMagic } from "../../media/image-ops.ts";
import { MODELS_CONFIG_PATH } from "../../paths.ts";
import type { BypassPayload } from "../../channel/types.ts";
import { fenceReadablePath } from "../../tools/fs-shared.ts";
import { isQuoteForced, type OutboundPayload } from "../../tools/say-shared.ts";
import { execLocalDrawKernel } from "../../tools/draw/tool.ts";
import { execQwenDrawKernel } from "../../tools/qwen_draw/tool.ts";
import { execWanGifKernel } from "../../tools/wan_gif/tool.ts";
import { createTagsTool } from "../../tools/tags/tool.ts";
import type { RoundTrigger, ToolManifest, ToolPackageDeps } from "../../tools/types.ts";
import type { SubagentTool, SubagentToolContext, SubagentToolResult } from "../types.ts";

// ───────────────────────── 模式 / 通道 / 工具名 ─────────────────────────

/** 派单模式（Spec §2.2 `mode` 枚举）：auto 由画师按任务选通道，其余钉死单条通道。 */
export type DrawDispatchMode = "auto" | "local" | "remote" | "qwen" | "gif";
export const DRAW_DISPATCH_MODES: readonly DrawDispatchMode[] = Object.freeze(["auto", "local", "remote", "qwen", "gif"]);

/** 比例白名单：本地 draw（规划器）/ qwen_draw / draw_remote 三处支持集的并集；各通道工具内仍各自收窄校验。 */
export const DRAW_DISPATCH_ASPECT_RATIOS: readonly string[] = Object.freeze(["1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "9:19.5"]);

/** 画师内部工具名（与 agents/draw/tools.json 的声明顺序一致：tags 永远在最前）。 */
export const DRAW_SUBAGENT_TOOL_NAMES = ["tags", "draw", "qwen_draw", "draw_remote", "wan_gif"] as const;
export type DrawSubagentToolName = (typeof DRAW_SUBAGENT_TOOL_NAMES)[number];

const TOOL_OF_MODE: Readonly<Record<Exclude<DrawDispatchMode, "auto">, DrawSubagentToolName>> = Object.freeze({
  local: "draw",
  qwen: "qwen_draw",
  remote: "draw_remote",
  gif: "wan_gif",
});

const CHANNEL_OF_TOOL: Readonly<Partial<Record<DrawSubagentToolName, "local" | "qwen" | "remote" | "gif">>> = Object.freeze({
  draw: "local",
  qwen_draw: "qwen",
  draw_remote: "remote",
  wan_gif: "gif",
});

/** 远程通道不可用的机械原因：disabled / stopped（停机信号）/ 同步预检的 DrawRemoteError.code。 */
export type DrawRemoteUnavailableReason = DrawRemoteError["code"] | "stopped";

export interface DrawChannelAvailability {
  readonly local: boolean;
  readonly qwen: boolean;
  readonly remote: boolean;
  readonly gif: boolean;
  /** 远程通道当前热配置（供同步预检与执行期取通道 / 模型）。 */
  readonly remoteConfig: DrawRemoteConfig;
  /** 远程通道不可用的机械原因（disabled / stopped / unconfigured / prompt / bad_ref / failed），可用时缺省。 */
  readonly remoteReason?: DrawRemoteUnavailableReason;
}

/**
 * 同步探测四条通道是否可用（零网络）：本地 draw / qwen_draw 共用 drawEnabled 热开关 + COMFYUI_URL；
 * 远程按 drawRemote 热配置总开关 + 停机信号 + 同步预检（models.json / auth.json）；gif 看 models.wan_image（byGroup 现解析）。
 */
export function probeDrawChannels(deps: ToolPackageDeps, conversationId: string): DrawChannelAvailability {
  const local = (deps.drawEnabled?.() ?? true) !== false && Boolean(deps.comfyUrl);
  const remoteConfig = deps.drawRemote?.() ?? DRAW_REMOTE_DEFAULTS;
  let remote = remoteConfig.enabled !== false;
  let remoteReason: DrawRemoteUnavailableReason | undefined = remote ? undefined : "disabled";
  if (remote && deps.drawRemoteSignal?.aborted) {
    remote = false;
    remoteReason = "stopped";
  }
  if (remote) {
    try {
      (deps.drawRemotePreflight ?? preflightDrawRemote)({
        provider: remoteConfig.provider,
        prompt: "probe",
        imagesCount: 0,
        modelsPath: deps.modelsPath ?? MODELS_CONFIG_PATH,
      });
    } catch (error) {
      remote = false;
      remoteReason = error instanceof DrawRemoteError ? error.code : "unconfigured";
    }
  }
  const gif = Boolean(deps.wanImageOf ? deps.wanImageOf(conversationId) : deps.wanImage);
  return {
    local,
    qwen: local,
    remote,
    ...(remoteReason !== undefined ? { remoteReason } : {}),
    remoteConfig,
    gif,
  };
}

/** 某模式下面师能看到的工具：显式模式 = tags + 该通道工具；auto = tags + 全部可用通道工具（保持声明顺序）。 */
export function drawToolNamesForMode(mode: DrawDispatchMode, availability: DrawChannelAvailability): readonly DrawSubagentToolName[] {
  if (mode !== "auto") return ["tags", TOOL_OF_MODE[mode]];
  return DRAW_SUBAGENT_TOOL_NAMES.filter((name) => {
    if (name === "tags") return true;
    const channel = CHANNEL_OF_TOOL[name];
    return channel !== undefined && availability[channel];
  });
}

// ───────────────────────── 轮级快照 / 出口 / 跟踪 ─────────────────────────

/** 派单入口同步快照的轮级状态：主鱼原轮收尾后回调即清空，任务期只认这份只读副本。 */
export interface DrawRoundSnapshot {
  readonly bypass: BypassPayload | undefined;
  readonly trigger: RoundTrigger | undefined;
}

/** 成功直发出口（`deliverDrawRemote` 同款：写 fish.outbound + outbox 并冲刷）。 */
export type DrawDeliverOutbound = (
  conversationId: ConversationId,
  payloads: readonly OutboundPayload[],
) => Promise<void>;

/** 任务期交付跟踪：直发了哪些作品、最近一次工具错误文本、在途生图数。 */
export interface DrawDeliveryTracker {
  /** 已成功经 deliverOutbound 入队的作品（`gen/…` 相对路径，按入队顺序）。 */
  readonly delivered: readonly string[];
  /** 最近一次生图工具抛给画师的错误文本（已是模型侧回执文案；回注前仍要清洗）。 */
  lastError?: string;
  /** 正在执行的生图工具数（>0 表示占着 ComfyUI 单飞锁或在等远程）。 */
  readonly inflight: number;
}

class Tracker implements DrawDeliveryTracker {
  readonly delivered: string[] = [];
  lastError: string | undefined;
  inflight = 0;
}

export interface DrawSubagentToolInput {
  readonly deps: ToolPackageDeps;
  /** 装配包里声明的工具（agents/draw/tools.json），只取本模式可见的那些。 */
  readonly specs: readonly AgentToolSpec[];
  readonly conversationId: string;
  /** 直发出口用的 pi-durable 会话 id；缺省由 conversationId 原样 cast。 */
  readonly deliverConversationId?: ConversationId;
  /** 出图时现解析当前活跃会话的数值 id（生图期间 /切换人格 后成品落新会话）；返回 undefined 则退回 deliverConversationId。 */
  readonly resolveDeliverConversationId?: () => Promise<ConversationId | undefined>;
  /** 异步任务 id：作内核 scopeKey 与 round，`draw_uncertain` 等轮级状态按它隔离。 */
  readonly jobId: string;
  readonly snapshot: DrawRoundSnapshot;
  readonly deliverOutbound: DrawDeliverOutbound;
  /** 本模式可见的工具名（`drawToolNamesForMode`）；缺省按 specs 全量。 */
  readonly visibleTools?: readonly DrawSubagentToolName[];
}

const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
/** gemini 的参考图走 inline 载荷：原始字节合计上限（给约 20MB 的 inline 上限留余量）。 */
const TOTAL_REFERENCE_BYTES: Readonly<Partial<Record<DrawRemoteProvider, number>>> = { gemini: 15 * 1024 * 1024 };
/** 真实魔数 → MIME（bmp / tiff / heic 不收：远程通道不认，这里也不替它转码）。 */
const MIME_BY_MAGIC: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/** 后缀 → MIME：与魔数对不上（改过扩展名的文件）按 bad_ref 拒，不信扩展名也不只信扩展名。 */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** 各通道认的参考图类型（wan2.7-image 与 gemini 不收 gif）。 */
const REFERENCE_MIME: Readonly<Record<DrawRemoteProvider, readonly string[]>> = {
  gpt: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  wan: ["image/png", "image/jpeg", "image/webp"],
  qwen: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  gemini: ["image/png", "image/jpeg", "image/webp"],
};
/** draw_remote 错误 → 模型侧回执 key（与 src/tools/draw_remote 的文案口径一致，不另写文案）。 */
const REMOTE_ERROR_MESSAGE_KEY: Readonly<Record<DrawRemoteError["code"], string>> = {
  disabled: "draw_remote_disabled",
  unconfigured: "draw_remote_unconfigured",
  prompt: "draw_remote_prompt",
  bad_ref: "draw_remote_bad_ref",
  failed: "draw_remote_unconfigured",
};
const GEN_REF_RE = /^(gen\/\S+)/;

/** 任务级机械护栏（如 draw_remote 同一 jobId 只受理一次）：落为 isError 观测但不计入失败回注文案（真正的失败原因另有其人）。 */
class DrawGuardError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOutput(text: string, mediaPaths?: readonly string[]): SubagentToolResult {
  return { text, ...(mediaPaths && mediaPaths.length > 0 ? { mediaPaths } : {}) };
}

/** 远程参考图回执（与 createDrawRemoteTool 同款：点名是哪一张用不了）。 */
function remoteBadRef(deps: ToolPackageDeps, ref: string): Error {
  return new Error(renderTemplate(deps.prompts.messages["draw_remote_bad_ref"] ?? "draw_remote_bad_ref", { ref }));
}

/**
 * 远程参考图安全围栏（与 `createDrawRemoteTool` 同口径，全部在真正提交之前，任何一张不过整批拒）：
 * 路径只在媒体目录内、不跟随符号链接、按真实字节魔数定类型且与后缀一致、通道认这个类型、单张与聚合体积、张数。
 * 返回的 bytes 只在内存里交给适配器。
 */
function prepareRemoteReferences(
  deps: ToolPackageDeps,
  provider: DrawRemoteProvider,
  rawImages: readonly unknown[],
): DrawRemoteReferenceImage[] {
  const badRef = (ref: string): Error => remoteBadRef(deps, ref);
  const root = resolve(deps.mediaRoot);
  const refs = rawImages.map((raw) => (typeof raw === "string" ? raw.trim().replace(/^\[|\]$/g, "") : ""));
  const maxImages = MAX_REFERENCE_IMAGES_BY_PROVIDER[provider];
  if (refs.length > maxImages) throw badRef(refs[maxImages] ?? "");
  const accepted = REFERENCE_MIME[provider];
  const totalLimit = TOTAL_REFERENCE_BYTES[provider];
  const images: DrawRemoteReferenceImage[] = [];
  let total = 0;
  for (const ref of refs) {
    const full = resolve(root, ref);
    const fence = ref && full !== root && full.startsWith(root + sep) ? fenceReadablePath(root, full) : undefined;
    if (!fence?.ok) throw badRef(ref);
    const bytes = readBoundedFile(fence.real, MAX_REFERENCE_BYTES);
    if (!bytes || bytes.length === 0) throw badRef(ref);
    const magic = sniffImageMagic(bytes.subarray(0, 16));
    const mime = magic ? MIME_BY_MAGIC[magic.ext] : undefined;
    if (!mime || mime !== MIME_BY_EXT[extname(full).toLowerCase()] || !accepted.includes(mime)) throw badRef(ref);
    total += bytes.length;
    if (totalLimit !== undefined && total > totalLimit) throw badRef(ref);
    images.push({ mimeType: mime, bytes });
  }
  return images;
}

/**
 * 直发用的会话 id：出图时先问现解析回调（生图期间 /切换人格 后成品要落当前活跃会话），拿不到再退回派单入口显式透传的
 * pi-durable `ConversationId`（brand 过的 number，`fish.enqueue` 只认它）；两者都没有时退回原样 cast（仅供直调单测的假 deliverOutbound）。
 * 解析回调自身抛错不吞：会话解析失败说明 chatKey 已失效，让 deliver 走派单时会话并由宿主出口自行处理。
 */
async function conversationIdOf(value: string, explicit?: ConversationId, resolve?: () => Promise<ConversationId | undefined>): Promise<ConversationId> {
  if (resolve) {
    try {
      const active = await resolve();
      if (active !== undefined) return active;
    } catch {
      // 退回派单时会话
    }
  }
  return explicit ?? (value as unknown as ConversationId);
}

/**
 * `draw_remote` 同步执行（子代理内没有「受理即返回」）：入口闸 → 同任务只受理一次 → 热读配置 → 参考图围栏 → 同步预检
 * → runDrawRemote → 逐张经 deliverOutbound 直发。失败一律抛模型侧回执文案（上游正文经 cleanUpstreamText 脱敏后才见画师）。
 * 「同任务只受理一次」沿用原工具的单轮语义：同步校验失败（比例 / 参考图 / 未配置）不锁，可修正后重试；
 * 一旦受理（校验全过、即将 POST）本 jobId 内再调即回 draw_remote_used，杜绝双发。
 */
async function execDrawRemoteInSubagent(
  args: Record<string, unknown>,
  input: DrawSubagentToolInput,
  tracker: Tracker,
  signal: AbortSignal | undefined,
  remoteAccepted: { value: boolean },
): Promise<SubagentToolResult> {
  const { deps, conversationId, jobId, snapshot, deliverOutbound } = input;
  const messages = deps.prompts.messages;
  const say = (key: string, vars: Record<string, string> = {}): string => renderTemplate(messages[key] ?? key, vars);
  const config = deps.drawRemote?.() ?? DRAW_REMOTE_DEFAULTS;
  if (config.enabled === false) throw new Error(say("draw_remote_disabled"));
  if (deps.drawRemoteSignal?.aborted) throw new Error(say("draw_remote_disabled"));
  const provider = config.provider;
  const model = config.models[provider] || DRAW_REMOTE_DEFAULTS.models[provider];
  if (remoteAccepted.value) throw new DrawGuardError(say("draw_remote_used"));
  const rawPrompt = typeof args.prompt === "string" ? args.prompt : "";
  const images = prepareRemoteReferences(deps, provider, Array.isArray(args.images) ? args.images : []);
  const aspectRatio = args.aspect_ratio;
  if (aspectRatio !== undefined) {
    if (typeof aspectRatio !== "string") throw new Error(say("draw_remote_bad_ratio", { provider, aspect_ratio: String(aspectRatio) }));
    try {
      assertAspectRatioSupported(provider, aspectRatio as DrawRemoteAspectRatio);
    } catch {
      throw new Error(say("draw_remote_bad_ratio", { provider, aspect_ratio: aspectRatio }));
    }
  }
  const modelsPath = deps.modelsPath ?? MODELS_CONFIG_PATH;
  let cleanedPrompt: string;
  try {
    cleanedPrompt = (deps.drawRemotePreflight ?? preflightDrawRemote)({
      provider,
      prompt: rawPrompt,
      imagesCount: images.length,
      ...(aspectRatio !== undefined ? { aspectRatio: aspectRatio as DrawRemoteAspectRatio } : {}),
      modelsPath,
    });
  } catch (error) {
    // 与原工具同步预检的回执映射同款：bad_ref 模板只带 {{ref}}，单独渲染
    if (error instanceof DrawRemoteError) {
      if (error.code === "bad_ref") throw remoteBadRef(deps, `${images.length} 张`);
      throw new Error(say(REMOTE_ERROR_MESSAGE_KEY[error.code], { reason: error.message, provider }));
    }
    throw error;
  }
  signal?.throwIfAborted();
  // 同步校验全过：从此刻起本 jobId 内不再受理第二次远程生图
  remoteAccepted.value = true;

  tracker.inflight += 1;
  try {
    const result = await (deps.drawRemoteRun ?? runDrawRemote)({
      provider,
      model,
      prompt: cleanedPrompt,
      ...(images.length > 0 ? { images } : {}),
      ...(aspectRatio !== undefined ? { aspectRatio: aspectRatio as DrawRemoteAspectRatio } : {}),
      mediaRoot: deps.mediaRoot,
      modelsPath,
      signal,
      onSubmitted: () => {
        // 提交前复核热开关：关闭则抛、不置 submitted（可重试）
        if ((deps.drawRemote?.() ?? DRAW_REMOTE_DEFAULTS).enabled === false) {
          throw new DrawRemoteError(provider, "disabled", "draw_remote 已被热关闭（drawRemote.enabled=false），请求未发出", false);
        }
      },
    });
    signal?.throwIfAborted();
    const files = result.files.filter((file) => typeof file === "string" && file.length > 0);
    if (files.length === 0) throw new Error("draw_remote_empty");
    for (const file of files) {
      const payload: OutboundPayload = {
        items: [],
        media: `gen/${file}`,
        quote: false,
        ...(snapshot.trigger?.messageId !== undefined ? { quoteId: snapshot.trigger.messageId } : {}),
        ...(snapshot.trigger ? { quoteForce: isQuoteForced(snapshot.trigger) } : {}),
        at: Date.now(),
        key: `${conversationId}:draw_remote:${jobId}:${file}`,
      };
      await deliverOutbound(await conversationIdOf(conversationId, input.deliverConversationId, input.resolveDeliverConversationId), [payload]);
      tracker.delivered.push(`gen/${file}`);
    }
    return textOutput(files.map((file) => `gen/${file}`).join("\n"), files.map((file) => `gen/${file}`));
  } catch (error) {
    // 与原工具后台路径同款：只透传已脱敏的 error.message（绝不传整个 error / cause 链），空文案退化为未配置回执
    if (error instanceof DrawRemoteError) {
      throw new Error(cleanUpstreamText(error.message, [], 300) || say(REMOTE_ERROR_MESSAGE_KEY[error.code], { reason: "", provider }));
    }
    if (error instanceof Error && error.message === "draw_remote_empty") {
      throw new Error(say(REMOTE_ERROR_MESSAGE_KEY.unconfigured, { reason: "draw_remote_empty", provider }));
    }
    throw new Error(cleanUpstreamText(error instanceof Error ? error.message : String(error), [], 300));
  } finally {
    tracker.inflight -= 1;
  }
}

/** 内核结果（KernelTextOutput）→ 子代理观测：从回执开头提取 `gen/…` 作 mediaPaths。 */
function kernelResult(result: { output: { type: "text"; text: string }[] }): SubagentToolResult {
  const textValue = result.output.map((block) => block.text).join("\n");
  const media = GEN_REF_RE.exec(textValue)?.[1];
  return textOutput(textValue, media ? [media] : undefined);
}

/**
 * 组装画师内部工具表：只装 `visibleTools`（缺省 specs 全量）里的工具，共享同一份任务期 deps（钉死快照）与交付跟踪。
 * 任何工具抛错都由运行器落为 isError 观测；这里额外把错误文本记进 tracker.lastError（失败回注的唯一文案来源）。
 */
export function createDrawSubagentTools(input: DrawSubagentToolInput): { tools: readonly SubagentTool[]; tracker: DrawDeliveryTracker } {
  const { deps, specs, conversationId, jobId, snapshot, deliverOutbound } = input;
  const tracker = new Tracker();
  const visible = new Set<string>(input.visibleTools ?? specs.map((spec) => spec.name));
  const specOf = new Map(specs.map((spec) => [spec.name, spec] as const));

  // 任务期 deps：bypassOf / triggerOf 钉成快照（内核以 jobId 调用，参数一律忽略）；机械回执与二次冲刷一律摘掉
  const jobDeps: ToolPackageDeps = {
    ...deps,
    bypassOf: () => snapshot.bypass,
    triggerOf: () => snapshot.trigger,
    onLongWork: undefined,
    onOutboundEnqueued: undefined,
  };
  const scope = { conversationId, scopeKey: jobId, round: jobId } as const;
  const send = async (payload: OutboundPayload): Promise<void> => {
    try {
      await deliverOutbound(await conversationIdOf(conversationId, input.deliverConversationId, input.resolveDeliverConversationId), [payload]);
    } catch (error) {
      tracker.lastError = `deliver_failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    }
    if (payload.media) tracker.delivered.push(payload.media);
  };
  /**
   * 生图工具统一包装：在途计数 + 错误落账。工具失败不向上抛，而是机械落为 isError 观测（运行器与直调方同一契约），
   * 错误文本记进 tracker.lastError 作失败回注的唯一文案来源。交付成功即终结早退：本次调用真的把作品发了出去
   * （deliverOutbound 成功且记入 tracker.delivered）才带 `stop: true`，运行器回填观测后截断同轮剩余调用并以 ok 收口，
   * 不再多发一轮收尾 LLM。
   */
  const tracked = async (kind: "remote" | "local", fn: () => Promise<SubagentToolResult>, ctx: SubagentToolContext): Promise<SubagentToolResult> => {
    if (kind === "local") tracker.inflight += 1;
    const deliveredBefore = tracker.delivered.length;
    try {
      const res = await fn();
      // 校验失败 / 内核报错走下面的 catch（isError 绝不早退，画师照常修正重试）；tags 等非交付工具不经过这里
      return res.isError !== true && tracker.delivered.length > deliveredBefore ? { ...res, stop: true } : res;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!(error instanceof DrawGuardError)) tracker.lastError = text;
      return { text, isError: true };
    } finally {
      if (kind === "local") tracker.inflight -= 1;
    }
  };
  const argsOf = (args: Record<string, unknown>): Record<string, unknown> => (isRecord(args) ? args : {});
  const remoteAccepted = { value: false };

  const tagsRegistration = (() => {
    const spec = specOf.get("tags");
    if (!spec) return undefined;
    const manifest: ToolManifest = {
      name: spec.name,
      description: spec.description,
      guide: "",
      parameters: spec.parameters as ToolManifest["parameters"],
      messages: {},
      path: "",
    };
    return createTagsTool(manifest, jobDeps);
  })();

  const tools: SubagentTool[] = [];
  const add = (name: DrawSubagentToolName, spec: AgentToolSpec, execute: SubagentTool["execute"]): void => {
    if (!visible.has(name)) return;
    tools.push({ name, description: spec.description, parameters: spec.parameters, execute });
  };
  const spec = (name: DrawSubagentToolName): AgentToolSpec => specOf.get(name) ?? { name, description: name, parameters: { type: "object" } };

  add("tags", spec("tags"), async (args) => {
    if (!tagsRegistration) return { text: "tags_unavailable", isError: true };
    // tags 的 execute 不读 api / context（纯词表查询），这里直接调用其注册体；它从不 park，返回的必是带 output 的结果
    const result = await tagsRegistration.execute(argsOf(args) as never, undefined as never, undefined as never);
    if (!("output" in result) || result.output === undefined) return { text: "tags_unavailable", isError: true };
    return kernelResult({ output: result.output as { type: "text"; text: string }[] });
  });
  add("draw", spec("draw"), (args, ctx) =>
    tracked("local", () => execLocalDrawKernel({ args: argsOf(args) as never, scope, deps: jobDeps, send, signal: ctx.signal }).then(kernelResult), ctx));
  add("qwen_draw", spec("qwen_draw"), (args, ctx) =>
    tracked("local", () => execQwenDrawKernel({ args: argsOf(args) as never, scope, deps: jobDeps, send, signal: ctx.signal }).then(kernelResult), ctx));
  add("draw_remote", spec("draw_remote"), (args, ctx) =>
    tracked("remote", () => execDrawRemoteInSubagent(argsOf(args), { ...input, deps: jobDeps }, tracker, ctx.signal, remoteAccepted), ctx));
  add("wan_gif", spec("wan_gif"), (args, ctx) =>
    tracked("local", () => execWanGifKernel({ args: argsOf(args) as never, scope, deps: jobDeps, send, signal: ctx.signal }).then(kernelResult), ctx));

  return { tools, tracker };
}
