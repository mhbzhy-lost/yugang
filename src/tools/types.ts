/**
 * 工具包共享类型：TOOL.md manifest、动态词表上下文与工具包工厂合同。
 *
 * TOOL.md 的解析实现在 ./manifest.ts；T3–T5 的工具包 factory 与 T6 的 loader 都从这里取类型。
 * 合同要点：一个工具包 = src/tools/<name>/ 下的 TOOL.md + tool.ts；factory 只消费 manifest 的
 * Schema，不得再写第二份运行时参数定义；依赖不齐（无主人、无出口限额）时 factory 返回 undefined，
 * 由 loader 跳过，不进入 agent.tools / manifests。
 */
import type { Models } from "@earendil-works/pi-ai";
import type { AnyTask, ConversationId, ToolRegistration } from "@earendil-works/pi-durable";
import type { PromptSet } from "../prompt/index.ts";
import type { MasterMap } from "../channel/address.ts";
import type { AdapterCapabilities } from "../channel/types.ts";
import type { DrawRemoteConfig } from "../fish-config.ts";
import type { AsrClient } from "../asr.ts";
import type { runDrawRemote } from "../media/draw-remote/index.ts";
import type { SlangLookupResult, SlangQueryInput } from "../slang/types.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { WorkerHostDeps } from "../worker/types.ts";
import type { DispatchDrawExtraDeps } from "../subagents/draw/dispatch-tool.ts";
import type { DispatchResearchExtraDeps } from "../subagents/research/dispatch-tool.ts";
import type { DispatchEhExtraDeps } from "../subagents/eh/dispatch-tool.ts";
import type { DispatchMemeIngestExtraDeps } from "../subagents/meme-ingest/dispatch-tool.ts";
import type { DispatchCodingExtraDeps } from "../subagents/coding/dispatch-tool.ts";
import type { SubagentModelRef } from "../subagents/types.ts";

/** TOOL.md Schema 里受控的动态枚举扩展键；x-yugang-* 是保留命名空间，其它键一律拒绝。 */
export const ENUM_FROM_KEY = "x-yugang-enum-from";

/** 目前唯一受控的动态词表键：prompt/meme-tags.md 的一级情绪词。 */
export type EnumFromContextKey = "memeTags";

/**
 * 轮类型（搭话 next，决策 7 + 外部计划 E4）：answer = 既有必答 / 私聊 / legacy 轮
 * （语义不变）；ambient = open 窗的 shard 轮（free_pass 消息每拍合并提交，非必答）；
 * injection = 开窗瞬间的积压注入轮（背景板语义）；worker = 后台作业轮（弹药逛轮，
 * 独立 worker 会话，say_* 机械拒绝，模型只经 ammo_submit 提交结构化候选）；
 * subagent_result = 异步子代理结果回注轮（src/app/async-jobs.ts：会话空闲后才提交，userId 必空，
 * 主人专属工具一律 fail closed；按 injection 级登记 round-guard）。
 * legacy 轮全部 answer。
 */
export type RoundKind = "ambient" | "injection" | "answer" | "worker" | "subagent_result";

/** 在途异步任务的只读快照（job_control 的 list 输出；brief 已清洗，不含伪造宿主标签）。 */
export interface AsyncJobInfo {
  jobId: string;
  kind: string;
  brief: string;
  startedAt: number;
  status: "running" | "delivering" | "done" | "failed" | "aborted";
}

/**
 * 异步任务控制面（src/app/async-jobs.ts 的协调器实现；工具侧只消费这个窄接口）：
 * 全部按 chatKey 严格隔离——工具只能看到 / 取消本会话的任务，拿不到他群 jobId 也没用。
 */
export interface AsyncJobControl {
  listForChat(chatKey: string): readonly AsyncJobInfo[];
  /** 取消本会话的在途任务；jobId 不属于该会话或已结束返回 false。 */
  cancel(chatKey: string, jobId: string): boolean;
}

/**
 * triggerOf 的值：本轮触发消息 + 轮类型 + quoteMsgId 窗口。
 * shard / injection 轮没有锚点消息（无 messageId），quoteIds = 本轮注入窗口的消息 id
 * （[m:…] 锚点），是 T4 quoteMsgId 的合法目标集合；随轮 settle 一并清除。
 */
export interface RoundTrigger {
  messageId?: number | string;
  mentionsBot: boolean;
  /** 本轮触发是否是回复某条消息：是则强制引用以保持回复链可读性。 */
  reply?: boolean;
  /** 触发者 id：QQ 为协议原样的 number，跨平台为 string（身份闸比较时统一 String() 化）。 */
  userId?: string | number;
  /** 缺省 = answer（legacy 轮全部 answer）。 */
  kind?: RoundKind;
  /** 本轮注入窗口的消息 id 集合（[m:…] 锚点里的数字）；T4 消费。 */
  quoteIds?: ReadonlySet<string>;
  /**
   * worker 轮（弹药逛轮，外部计划 E4）的作业上下文：runKey = 作业幂等键（date + slot，
   * jobKeyOf），maxPicks = 本轮入库上限（ammo.maxPicksPerRun，作业起时定格），
   * ttlHours = 弹药存活时长（ammo.ttlHours）。ammo_submit 只在携带它的轮里可用。
   */
  workerRun?: { runKey: string; maxPicks: number; ttlHours: number };
  /**
   * 主人私聊手动逛轮的窄口上下文（与 workerRun 同形，已停用、兼容保留）：只在主人私聊的普通 answer 轮由
   * 宿主钉上（身份与 chatKey 双重机械核对 config.master）；runKey = 该条私聊 messageId
   * 稳定派生（缺失时宿主时间戳，同一条消息的轮内重试共用一键 → 上限按消息计），
   * maxPicks/ttlHours 每轮从 ammo 配置现读。ammo_submit 放行前还会二次机械核对当前
   * 会话确为主人私聊（chatKeyOf + master）；群聊、陌生私聊、无此上下文的轮一律 fail closed。
   * 【2026-11-04 模型输入计划 T3】宿主已不再钉这个字段（manual ammo 接线已摘除）。
   */
  manualAmmoRun?: { runKey: string; maxPicks: number; ttlHours: number };
  /**
   * 视频浏览授权（2026-11-04 模型输入计划 T3）：只在 open 空窗的零新增主动轮
   * （「主动交流机会」模板）由宿主钉上——browseWindow = 本窗稳定 windowId（engage-next
   * 派生，同窗恒定、关窗作废），browseTopic = 本窗随机选定的 topic（VIDEO_TOPICS 枚举，
   * 历史触发字段兼容保留：2026-11-25 起 bili_search 按模型自由关键词检索，不再消费它）。
   * ambient shard、injection 有消息轮、answer 轮与私聊轮一律不携带；
   * 工具侧已不做轮型授权（2026-11-05），这两个字段只作宿主记账与历史兼容，
   * 不得按群 open 相位自行推断授权。
   */
  browseWindow?: string;
  browseTopic?: string;
}

/** loadToolManifests 的动态上下文；词表为空时对应属性退化为普通字符串（与现行为一致）。 */
export interface ManifestLoadContext {
  readonly memeTags: readonly string[];
}

/** 严格 JSON 解析并通过校验的工具参数 Schema（对象参数）。 */
export interface ToolParametersSchema {
  readonly type: "object";
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/** 一份解析完成的 TOOL.md；name = 目录名 = 注册名。 */
export interface ToolManifest {
  readonly name: string;
  /** 顶部 frontmatter 摘要；注册用完整 description 由 toolFullDescription() 拼出。 */
  readonly description: string;
  /** 元数据块之后的正文使用指南（非空），注册时拼进 description。 */
  readonly guide: string;
  /** ---tool-schema 块解析出的 parameters；动态 enum 已由 loader 按 context 解析。 */
  readonly parameters: ToolParametersSchema;
  /** ---tool-messages 块解析出的工具专属回执文案（可含 {{var}}）；无块时为空表。 */
  readonly messages: Readonly<Record<string, string>>;
  /** TOOL.md 的路径；诊断与审查用。 */
  readonly path: string;
}

/** search 成功返回非空结果时的通用事件载荷。 */
export interface SearchSuccessEvent {
  conversationId: ConversationId;
  round: unknown;
  query: string;
  results: readonly { title: string; url: string; brief: string }[];
}

/** slang_lookup 出现知识缺口时的只读观察事件载荷。 */
export interface SlangLookupGapEvent {
  conversationId: ConversationId;
  round: unknown;
  input: SlangQueryInput;
  result: SlangLookupResult;
}

/** 所有工具包共享的运行时依赖：现有 ToolDeps 与出口 say_* 和 react 依赖的并集，字段语义不变。 */
export interface ToolPackageDeps {
  /** prompt 集合：共享 messages、memeTags 是唯一文案来源。 */
  prompts: PromptSet;
  /** 媒体根目录：全局静态资产（memes / personas / meme-inbox）与升级期只读兜底。 */
  mediaRoot: string;
  /** 按会话持久沙盒根目录（`<sandboxRoot>/<chatDir>/`）；缺省由 effectiveSandboxRoot(sandboxRoot, mediaRoot) 派生。 */
  sandboxRoot?: string;
  /** danbooru.csv 路径；给了才能查 Danbooru 角色 / 作品 / 画师名。 */
  tagsCsv?: string;
  /** 出口限额；say_* 必需，缺省时出口 factory 返回 undefined。 */
  limits?: import("../egress/policy.ts").EgressLimits;
  now?: () => number;
  /** 模型池：look / video 用独立请求把图描述成文字，图片不进主会话。 */
  models?: Models;
  /** 共享模型熔断器（可选；缺省按单次无状态调用）。 */
  modelCircuit?: ModelCircuitBreaker;
  /** 视觉描述模型；省略时与 main 相同。 */
  visionModel?: { provider: string; modelId: string };
  /** 视觉描述的兜底模型；省略 = 无兜底（describeImage 行为不变）。 */
  visionFallbackModel?: { provider: string; modelId: string };
  /** 全局有序视觉兜底链。 */
  visionFallbacks?: readonly { provider: string; modelId: string }[];
  /** conversationId → 该会话生效的视觉描述模型（models.byGroup）；给了就盖过静态 visionModel。 */
  visionModelOf?: (conversationId: string) => { provider: string; modelId: string };
  /** conversationId → 该会话生效的视觉兜底模型；返回 undefined = 该群显式禁用兜底（绝不回落静态值）。 */
  visionFallbackModelOf?: (conversationId: string) => { provider: string; modelId: string } | undefined;
  /** conversationId → 该会话生效的有序视觉兜底链。 */
  visionFallbacksOf?: (conversationId: string) => readonly { provider: string; modelId: string }[];
  /** draw 工具的云端专职画图 Agent；省略时与 main 相同。 */
  drawerModel?: { provider: string; modelId: string };
  /** 全局有序画图规划兜底链。 */
  drawerFallbacks?: readonly { provider: string; modelId: string }[];
  /** conversationId → 该会话生效的云端画图 Agent 模型（models.byGroup）；给了就盖过静态 drawerModel。 */
  drawerModelOf?: (conversationId: string) => { provider: string; modelId: string };
  /** conversationId → 该会话生效的有序画图规划兜底链。 */
  drawerFallbacksOf?: (conversationId: string) => readonly { provider: string; modelId: string }[];
  /** DeepSeek Search API 的 key；有才具备联网搜索能力。 */
  searchKey?: string;
  /** x_search 拉 FxTwitter 推文详情用的代理地址；未传时默认由 resolveXSearchProxy() 自动适配（容器 → host.docker.internal:7897，宿主 → 127.0.0.1:7897）。 */
  xSearchProxy?: string;
  /** x_search 关键词分支的 Gemini Google Search 通道（resolveGeminiSearchConfig 现读 models.json + auth.json）；缺了关键词分支报 x_search_noconfig。 */
  geminiSearch?: import("../external/x-search.ts").GeminiSearchConfig;
  /** SauceNAO 以图反查凭据（auth.json 的 `saucenao.key`，resolveSauceNaoKey 现读）；EH 子代理 `saucenao` 工具消费，缺了按 isError 回未配置。 */
  sauceNaoKey?: string;
  /** search 成功返回非空结果后的通用只读观察回调（异常隔离，不影响工具主返回）。 */
  onSearchSuccess?: (event: SearchSuccessEvent) => void;
  /** 主人 QQ（旧形态）：主人专属工具的身份闸；等价于 masters: { qq }。缺省且无 masters 时这些 factory 返回 undefined。 */
  master?: string;
  /** 各平台主人账号（多平台形态）：执行期按会话平台取主人号（isMasterUser），QQ 主人号在微信会话不算主人。 */
  masters?: MasterMap;
  /** 会话的平台能力声明（经 registry 的 capabilitiesOf 透传）：能力为 false 的会话显式拒绝，不调宿主实现（如微信会话内的 react 贴表情）。 */
  capabilitiesOf?: (conversationId: string) => AdapterCapabilities | undefined;
  /** config/models.json 路径；config 工具写回 models 角色表时用。 */
  modelsPath?: string;
  /** conversationId → 原始 chatKey（不带人格后缀）；config 工具用它判定「会话为主人私聊」，缺省时 fail closed。 */
  chatKeyOf?: (conversationId: string) => string | undefined;
  /** 会话 → 群成员名单；say_* 用它校验主动 @ 的目标真的在群里。 */
  groupMembersOf?: (conversationId: string) => Promise<{ nickname: string; userId: string }[]>;
  /** 百炼 Token Plan Wan 通道（models.wan_image）：密钥只在内存中使用；wan_gif（视频转 GIF）消费，远程静态生图已收归 draw_remote。 */
  wanImage?: {
    apiKey: string;
    baseUrl: string;
    model: string;
    proxy?: string;
  };
  /** conversationId → 该会话生效的 Wan 通道（models.byGroup 的 wan_image）；给了就盖过静态 wanImage，返回 undefined = 该群禁用 wan_gif。 */
  wanImageOf?: (conversationId: string) => ToolPackageDeps["wanImage"];
  /**
   * 远程生图热配置（fish.config.json 的 drawRemote，热加载）：通道、各通道模型与总开关。传函数每次现取，
   * 工具在入口与提交前各读一次；缺省按 DRAW_REMOTE_DEFAULTS。
   */
  drawRemote?: () => DrawRemoteConfig;
  /** 远程生图适配器（gpt / wan / qwen / gemini 四通道）；缺省用 runDrawRemote 本体，测试注入桩。 */
  drawRemoteRun?: typeof runDrawRemote;
  /** 远程生图同步预检（校验输入与配置/凭据存在性，不发网络请求）；缺省用 preflightDrawRemote，测试可注入桩。 */
  drawRemotePreflight?: typeof import("../media/draw-remote/index.ts").preflightDrawRemote;
  /** 远程生图异步完成后的宿主投递回调：经 outbox 唯一出口直发并记入 fish.outbound transcript。 */
  deliverDrawRemote?: (conversationId: ConversationId, payloads: readonly import("./say-shared.ts").OutboundPayload[]) => Promise<void>;
  /** 进程停机时中止在途异步 draw_remote 任务的取消信号。 */
  drawRemoteSignal?: AbortSignal;
  /** 后台异步 draw_remote 整体硬超时（毫秒，缺省 660s；仅供测试缩短等待）。 */
  drawRemoteJobTimeoutMs?: number;
  /** 异步 draw_remote 后台任务收敛时的观察回调（测试用于确定性等待，不改变业务行为）。 */
  onDrawRemoteSettled?: (event: { conversationId: string; status: "ok" | "failed" | "aborted"; files?: string[]; error?: unknown }) => void;
  /** ComfyUI 环回隧道地址；给了才有本地画图。 */
  comfyUrl?: string;
  /** submissionId → 本轮触发消息（轮类型 + quoteIds 窗口）；出口工具的引用绑定与各工具身份闸同源。 */
  triggerOf?: (roundId: unknown) => RoundTrigger | undefined;
  /** QQ 视频只经宿主校验当前会话/轮次的已见附件后下载；不接受任意 URL 或路径。 */
  downloadVideo?: (conversationId: string, roundId: string, ref: string, directory: string, signal?: AbortSignal) => Promise<{ file: string; name: string }>;
  /** 统一 ASR 客户端（models.asr 全局独占角色，state.ts 单例）；video 音轨转写消费，缺省 = 音轨分支整体跳过（零 playurl / 零下载 / 零 ASR 请求）。 */
  asrClient?: AsrClient;
  /** 视频音轨转写热配置（fish.config.json 的 asr.enabled × video.audioEnabled / video.audioMaxSeconds，热加载）：传函数每次现取；缺省按开启 + 180s。 */
  videoAsrConfig?: () => { enabled: boolean; maxSeconds: number };
  /** submissionId → 本轮触发消息自带的 pos: / neg: 直通段；仅 draw 在单飞锁内经 buildDrawGraph 注入，绝不进入画师写的 layout_prompt / prompt。 */
  bypassOf?: (roundId: unknown) => BypassPayload | undefined;
  /** 贴表情实现（src/app/emit.ts 的 createReact）：react 工具包必需，缺省时 createReactTool 返回 undefined、工具面不注册。 */
  react?: (conversationId: ConversationId, emoji: string, messageId?: number | string) => void | Promise<void>;
  /** 出口工具主动 @ 用的群成员名单（宿主从当前群现拉）；与 groupMembersOf 同源，字段名保持原样。 */
  membersOf?: (conversationId: string) => Promise<{ nickname: string; userId: string }[]>;
  /** 语音合成配置（按会话现取：一个会话一个人格，音色跟着人格走）。 */
  ttsOf?: (conversationId: string) => import("../tts.ts").TtsConfig | undefined;
  /** 语音合成实现；测试可注入桩，线上用 synthesizeToMedia。signal 是工具超时/宿主取消的合并信号（可选，桩可忽略）。 */
  ttsSynthesize?: (config: import("../tts.ts").TtsConfig, text: string, mediaRoot: string, signal?: AbortSignal) => Promise<{ ref: string; bytes: Buffer }>;
  /** 本轮出口工具的 execute 被进入时回调（成败都算一次）；宿主据此识别「零出口轮」。
   *  带 summary 的调用只在 say_* 校验通过并成功 enqueueOutbound 之后发出（经 noteSayEnqueued），被拒 / 取消 / 入队失败绝不带摘要。 */
  onSayCall?: (roundId: unknown, summary?: string) => void;
  /**
   * submit_situation_brief 校验通过后的宿主回调：把《情境简报》写入本轮交棒槽（submissionId = LiveDoc 的 run.inputs[0]）。
   * handoff 与 ignore 都会触发；校验失败绝不调用。
   */
  onSituationBrief?: (submissionId: unknown, brief: import("@yugang/context").SituationBrief) => void;
  /** 群聊只读流翻阅回调（按轮绑定，每轮共享预算与检索窗口）。 */
  readGroupStream?: (
    roundId: string,
    args: { fromSeq?: number; limit?: number },
  ) => { ok: true; text: string } | { ok: false; code: "unavailable" | "budget_exceeded" } | { ok: false; code: "out_of_range"; minSeq: number; maxSeq: number };
  /** 群聊只读流检索回调（按轮绑定，每轮共享预算与检索窗口）。 */
  grepGroupStream?: (
    roundId: string,
    args: { query: string; limit?: number },
  ) => { ok: true; text: string } | { ok: false; code: "unavailable" | "budget_exceeded" };
  /** 本轮流工具返回过的群友真实消息 id 集合（供 submit_situation_brief 并入合法引用白名单）。 */
  streamMsgIdsOf?: (roundId: string) => ReadonlySet<string> | undefined;
  /**
   * 重耗时工具（video/draw/draw_remote/meme_import/meme_add/restart）execute 入口的宿主回调：
   * 传本轮轮标识（LiveDoc 的 run.inputs[0]，拿不到就不调），宿主按「submissionId × 工具名」
   * 去重后经 outbox 发「正在执行」机械提示（文案 prompt/messages.md 的 working_*）。
   * config(action=restart) 会 await 返回的 Promise，保证提示在进程退出前先入队并冲一次 outbox。
   */
  onLongWork?: (tool: string, submissionId: unknown) => void | Promise<void>;
  /** 测试专用：接管 config(action=restart) 的延迟退出（生产缺省走 process.exit）；单测注入无副作用桩，不真退进程。 */
  onRestartExit?: (code: number) => void;
  /** 测试专用：config(action=restart) 落 restart.notice.json 的目录（缺省 DATA_HOME）；单测注入 mkdtemp 临时目录，绝不触碰仓库 var/。 */
  restartDataDir?: string;
  /** draw 阶段进度机械提示（不过模型）：sketch / refine / detail 节点回调，
   *  宿主经 outbox 发拟人文案（prompt/messages.md 的 draw_stage_*），幂等键 stage:draw:<round>:<stage>；
   *  缺省时不发（ws 不可用/测试环境），不影响出图。 */
  onDrawStage?: (roundId: unknown, stage: "sketch" | "refine" | "detail") => void;
  /**
   * 工具已把出站消息写入 outbox（enqueueOutbound 成功）后的宿主回调：宿主应立刻异步冲一次该会话的 drain，
   * 不等模型下一轮/onFlush。fire-and-forget：实现内部自行 catch，返回值不被 await；缺省时沿用轮末冲刷。
   */
  onOutboundEnqueued?: (conversationId: ConversationId) => void;
  /** 表情包跨轮冷却（毫秒）；给函数是每次现取。 */
  memeCooldownMs?: number | (() => number);
  /** 表情包语义召回兜底客户端（models.embedding）；缺失或失败时自动降级词面匹配。 */
  memeEmbedder?: import("../slang/embed.ts").EmbeddingClient;
  /** 按会话解析前置表情包预判器写入的候选编号（如 m1 / [m1]），供 say_meme 零盲抽直发。 */
  resolveSuggestedMeme?: (convId: string, token: string) => import("../media/meme-store.ts").MemeEntry | undefined;

  /** GIF 自动收图豁免开关（fish.config.json 的 gifAutoCollect，热加载）：true 才允许 meme_add 在非主人轮收 inbound/ 动图。 */
  gifAutoCollect?: () => boolean;
  /** 本地画图总开关（fish.config.json 的 drawEnabled，热加载，资源闸）：false 时 draw 入口即拒、提交前再复核；缺省视为开。 */
  drawEnabled?: () => boolean;
  /** 本地画图后端标识（fish.config.json 的 drawBackend，热加载，仅 /draw 与 /draw-direct）；缺省为 DEFAULT_DRAW_BACKEND。 */
  drawBackend?: () => string;
  /** 主鱼 draw 工具使用的 ComfyUI workflow 管线（fish.config.json 的 drawMainBackend，热加载）；缺省为 anima3.8b-wan。 */
  drawMainBackend?: () => string;
  /** 测试注入用：覆盖内置 draw 后端注册表。 */
  drawBackends?: ReadonlyMap<string, import("./draw/backends/types.ts").DrawBackend>;
  /** 测试注入用：替代共享执行引擎 execGraph。 */
  drawExec?: typeof import("./draw/engine.ts").execGraph;
  /** 测试注入用：替代参考图上传 uploadRefImage。 */
  drawUploadRef?: typeof import("./draw/engine.ts").uploadRefImage;
  /** 测试注入用：覆盖角色卡静态资产根目录（缺省 DRAW_CARDS_ROOT）。 */
  drawCardsRoot?: string;
  /** 测试注入用：替代静态参考图缓存上传 uploadStaticRefImage。 */
  drawUploadStaticRef?: typeof import("./draw/engine.ts").uploadStaticRefImage;
  /** fish.reminder 任务定义（宿主装配时注入）：remind 工具 add 时建任务用；缺省不注册该工具。 */
  reminderTask?: AnyTask;
  /**
   * 主模型直读图的宿主事实（该会话生效的 vision==main 且白名单且未 /关看图）：look 与 meme_import 消费；缺省 = fallback。
   * 入参为该会话的原始 chatKey（models.byGroup 按群比对生效的 main 与 vision），缺省即全局。
   */
  inlineVisionOn?: (chatKey?: string) => boolean;
  /** 本轮已 inline 附上主模型上下文的图片 ref（按轮登记）；主模型直读模式下 look 据此拒掉重复看图。 */
  roundInlineRefsOf?: (round: unknown) => ReadonlySet<string> | undefined;
  /** look 直返图块后回报 toolCallId（按轮登记）：轮末按它精确剥离 tool-result 里的 image block。 */
  noteRoundToolImage?: (round: unknown, toolCallId: string) => void;
  /** 热梗百科总开关（fish.config.json 的 slang.enabled，热加载）；缺省视为开启。 */
  slangEnabled?: () => boolean;
  /** 热梗百科结构化检索实现；缺失时执行期报 slang_unavailable（工具本身恒注册）。 */
  slangLookup?: (input: SlangQueryInput, signal?: AbortSignal) => Promise<SlangLookupResult>;
  /** slang_lookup 未闭环（none/low 或桥接未命中）时的只读观察回调（异常隔离）。 */
  onSlangLookupGap?: (event: SlangLookupGapEvent) => void;
  /** 独立无网受限沙盒 sidecar 服务地址（如 http://sandbox:8090）；缺省时 sandbox_* 执行期报 unavailable。 */
  sandboxUrl?: string;
  /** 测试注入用：替代默认 HTTP SandboxClient。 */
  sandboxClient?: import("../sandbox/client.ts").SandboxClient;
  /** 隔离浏览器子代理模型（models.browser）；省略时与 main 相同。 */
  browserModel?: { provider: string; modelId: string };
  /** 全局有序浏览器子代理兜底链。 */
  browserFallbacks?: readonly { provider: string; modelId: string }[];
  /** conversationId → 该会话生效的浏览器子代理模型（models.byGroup）；给了就盖过静态 browserModel。 */
  browserModelOf?: (conversationId: string) => { provider: string; modelId: string };
  /** conversationId → 该会话生效的有序浏览器子代理兜底链。 */
  browserFallbacksOf?: (conversationId: string) => readonly { provider: string; modelId: string }[];
  /** 隔离浏览器 Playwright sidecar 服务地址（BROWSER_SERVER_URL）；缺省时 browser 执行期报 browser_unavailable。 */
  browserServerUrl?: string;
  /** 隔离浏览器 sidecar Bearer 鉴权密钥（BROWSER_SERVER_TOKEN，仅驻留内存）。 */
  browserServerToken?: string;
  /** 测试注入用：替代默认 HTTP BrowserClient。 */
  /** 隔离浏览器 sidecar 的宿主客户端（src/browser/client.ts）；缺省按 browserServerUrl + browserServerToken 现建 HTTP 客户端。 */
  browserClient?: import("../browser/client.ts").BrowserClient;
  /**
   * eh_browse 的受控 HTTPS 抓取实现（src/tools/eh_browse/eh-http.ts）；缺省用 ehHttpFetch 本体
   * （读 BROWSER_PROFILES_ROOT 单 profile 登录态、代理按 resolveXSearchProxy 模式），测试注入桩。
   */
  ehFetch?: import("./eh_browse/eh-http.ts").EhHttpFetch;
  /** 隔离浏览器子代理总开关（fish.config.json 的 browserEnabled，热加载）；false 时执行期报 browser_disabled。 */
  browserEnabled?: () => boolean;
  /** 隔离浏览器单次调用最大动作步数（fish.config.json 的 browserMaxSteps，热加载）。 */
  browserMaxSteps?: () => number;
  /** 隔离浏览器单轮最多调用次数（fish.config.json 的 browserMaxPerRound，热加载）。 */
  browserMaxPerRound?: () => number;
  /** conversationId → 当前会话所属原始 chatKey 与生效人格名（用于浏览器 profile 与审计隔离）。 */
  sessionScopeOf?: (conversationId: string) => { chatKey: string; persona: string } | undefined;
  /** 异步任务控制面（job_control 工具的注册前提：缺了就不注册，工具面里没有它）。 */
  asyncJobs?: AsyncJobControl;

  /* ─────────────────────────────────────────────────────────────────────────────
   * 异步派单入口（dispatch_*）的宿主依赖（Wave 4 Task 12 接线）。
   * 类型直接借用各派单内核的 *ExtraDeps（import type，运行时零依赖），这里不写第二份定义：
   *  - asyncJobCoordinator 是 4 个 dispatch_* 的注册前提（与 job_control 的 asyncJobs 同源，生产传同一个协调器）；
   *  - 其余全部可选，缺项由派单内核在执行期机械拒绝（不猜、不静默降级）。
   * ───────────────────────────────────────────────────────────────────────────── */
  /** 异步任务协调器：受理 / 占槽 / 停机闸；没注入则 4 个 dispatch_* 都不注册。 */
  asyncJobCoordinator?: DispatchDrawExtraDeps["asyncJobCoordinator"];
  /** dispatch_draw 成功直发出口（deliverDrawRemote 同款）。 */
  deliverOutbound?: DispatchDrawExtraDeps["deliverOutbound"];
  /** chatKey → 当前最新活跃会话的数值 ConversationId（画师直发时现解析：生图期间 /切换人格 后成品落当前会话而非旧冷会话）。 */
  activeConversationIdOf?: (chatKey: string) => Promise<ConversationId | undefined>;
  /** conversationId → 该会话生效的各子代理角色有序候选链（已去重；宿主经 subagentChainOf 现解析）。 */
  drawerChainOf?: DispatchDrawExtraDeps["drawerChainOf"];
  researchChainOf?: DispatchResearchExtraDeps["researchChainOf"];
  ehChainOf?: DispatchEhExtraDeps["ehChainOf"];
  /** 调研子代理的任务期内核选项（代理 / 本群视频去重表读写口等）。 */
  researchKernelOptions?: DispatchResearchExtraDeps["researchKernelOptions"];
  /** roundId → 本轮真实附过的 inbound GIF 引用（dispatch_meme_ingest 非主人路径的「本轮」机械凭据）。 */
  gifRefsOf?: DispatchMemeIngestExtraDeps["gifRefsOf"];
  /**
   * 表情入库子代理（Meme Manager）的候选链解析器：宿主经 `subagentChainOf(conv, "worker")` 按会话现解析
   * （FishModelConfig → SubagentModelRef 保序去重）；缺省由子代理执行期机械拒绝，绝不以 main 作隐式回退。
   */
  memeChainOf?: (conversationId: string) => readonly SubagentModelRef[];
  /**
   * roundId → 本轮真实附过且已过 `resolveInlineImageRef` 围栏的 `inbound/*` 图与 GIF 引用
   * （`planInlineImages().verifiedRefs`，与 inline 开关 / 编号限额 / 解码成败无关；随轮登记、轮 finally 清理）：
   * dispatch_meme_ingest 群友路径与 dispatch_coding 附图凭据「本轮」的机械凭据，手打穿越 / 非本轮引用一律不在此列；
   * 私聊轮同样登记（主人私聊派 dispatch_coding 看本轮附图）。
   */
  roundMediaRefsOf?: (roundId: unknown) => readonly string[] | undefined;
  /**
   * roundId → 本轮被引用消息的原话（`<昵称>: <正文>` 逐行，随轮登记、轮 finally 清理）：派单宿主上下文信封的「本轮引用消息」来源，
   * 只作子代理参考文本（经 src/subagents/context-envelope.ts 清洗截断），不进 system prompt、不登记链接。
   */
  roundQuotedTextOf?: (roundId: unknown) => string | undefined;
  /**
   * chatKey → 末尾 limit 条最近原话（按 baseChatKey 取 recent 桶，`${nickname || userId || "群友"}: ${text}`，
   * 逐行过 `sanitizeExternalText({ maxLen: 300 })`；群聊 / 私聊通用，零 DB 读取）：Meme Manager 判断「梗的用法」的只读语境。
   */
  recentMessagesOf?: (chatKey: string, limit?: number) => readonly string[];
  /** 原话簿根目录（records/chatlog 的日分区目录）：recall_messages 的注册不受它取舍，执行期缺省即 fail-closed。 */
  chatlogRoot?: string;
  /** 撤回墓碑根目录（records/recall-tombstones）：回溯与截图锚点都据此剔除已撤回消息；缺省不剔除墓碑。 */
  recallTombstonesRoot?: string;
  /** 把本轮 recall_messages 命中的历史消息 id 登记到所属轮（roundId 即本轮提交号）；screenshot_messages 的锚点白名单凭据。 */
  noteRecalledMessageIds?: (roundId: unknown, ids: readonly string[]) => void;
  /** 读取某轮已登记的历史消息 id；没登记过的轮为 undefined。 */
  recalledMessageIdsOf?: (roundId: unknown) => ReadonlySet<string> | undefined;
  /** 本群近期流水里出现过的消息 id（含被引用的 quoted.id）：screenshot_messages 锚点白名单的第二层凭据，按会话 chatKey 取。 */
  recentMessageIdsOf?: (chatKey: string) => ReadonlySet<string>;
  /** 消息截图服务（2026-12-19 Phase 2）：screenshot_messages 的注册前提，缺省不注册；与机械 /截图 共用同一实例（群级单飞锁）。 */
  renderQqScreenshot?: (req: import("../screenshot/index.ts").ScreenshotRequest, signal?: AbortSignal) => Promise<import("../screenshot/index.ts").ScreenshotResult>;
  /** 懒取值 `screenshot` 热配置（enabled / maxMessages / cooldownSeconds / defaultTheme）。 */
  screenshotConfig?: () => import("../fish-config.ts").ScreenshotConfig;
  /** 会话 → 顶栏群名（可选）。 */
  groupNameOf?: (chatKey: string) => string | undefined;
  /** 测试注入：替换 `screenshot_messages` 与机械 `/截图` 共享的群级冷却表（缺省模块级共享实例，src/screenshot/cooldown.ts）。 */
  screenshotCooldown?: import("../screenshot/cooldown.ts").ScreenshotCooldown;
  /** 各异步子代理任务收尾观察回调（日志 / 审计），异常不影响收尾。 */
  onDrawJobSettled?: DispatchDrawExtraDeps["onDrawJobSettled"];
  onResearchJobSettled?: DispatchResearchExtraDeps["onResearchJobSettled"];
  onEhJobSettled?: DispatchEhExtraDeps["onEhJobSettled"];
  onMemeIngestJobSettled?: DispatchMemeIngestExtraDeps["onMemeIngestJobSettled"];
  onCodingJobSettled?: DispatchCodingExtraDeps["onCodingJobSettled"];
  /** 统一全能一次性 Worker 宿主依赖（主鱼 dispatch 与人类 /do 共享）。 */
  workerHost?: WorkerHostDeps;
  /** EH 白名单群集合（fail-closed 判定策略用）。 */
  ehGroups?: ReadonlySet<string>;
  /** 与闸前直通 `/coding` 共享的 coding 宿主依赖（同一 CodingSessionStore 与单飞锁表）：dispatch_coding 的执行前提，缺省机械拒绝。 */
  codingHost?: DispatchCodingExtraDeps["codingHost"];
  /** dispatch_coding 专家直发出站（宿主经 createCodingOutboundDeliver 构造，绝不写主鱼 transcript）；缺省机械拒绝。 */
  deliverCodingOutbound?: DispatchCodingExtraDeps["deliverCodingOutbound"];
  /** dispatch_coding 看门狗宽限（毫秒）：abort 后协程仍未收口即失效 epoch 并释放共享锁；缺省 ASYNC_JOB_FORCE_RELEASE_GRACE_MS。 */
  codingLockGraceMs?: DispatchCodingExtraDeps["codingLockGraceMs"];
  /** agents/ 根目录（派单内核装配子代理 bundle 用）；缺省 AGENTS_ROOT（src/paths.ts）。 */
  agentsRoot?: string;
  /** 聊图极速模式按会话开关与依赖（透传至 dispatch_draw）。 */
  chatDrawEnabledOf?: DispatchDrawExtraDeps["chatDrawEnabledOf"];
  personaOfChat?: DispatchDrawExtraDeps["personaOfChat"];
  localDrawLlmUrl?: DispatchDrawExtraDeps["localDrawLlmUrl"];
  chatDrawTimeoutMs?: DispatchDrawExtraDeps["chatDrawTimeoutMs"];
}

/** 工具包工厂：manifest + 依赖 → 注册对象；依赖不齐时返回 undefined，由 loader 跳过。 */
export type ToolPackageFactory = (
  manifest: ToolManifest,
  deps: ToolPackageDeps,
) => ToolRegistration | undefined | Promise<ToolRegistration | undefined>;
