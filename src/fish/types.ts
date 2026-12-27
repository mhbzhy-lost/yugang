/**
 * 鱼的公共类型（2026-11-05 从 harness.ts 拆出）。
 *
 * `harness.ts` 继续 re-export 这些名字，外部 importer 不用改。
 */
import { baseChatKey } from "../channel/address.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import type { GeminiSearchConfig } from "../external/x-search.ts";
import type {
  AgentChange,
  AnyTask,
  Conversation,
  ConversationId,
  Extension,
  Harness,
  Storage,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { EgressLimits } from "../egress/policy.ts";
import type { EngagementMode, DrawRemoteConfig } from "../fish-config.ts";
import type { AsrClient } from "../asr.ts";
import type { PromptSet } from "../prompt/index.ts";
import type { OutboundPayload } from "../tools/say-shared.ts";
import type { RoundTrigger, ToolPackageDeps } from "../tools/types.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import type { runDrawRemote } from "../media/draw-remote/index.ts";
import type { CompactResult, GroupPagePolicy } from "../compact.ts";
import type { MemoryApprovalPreparation, MemoryCommand, PendingMemoryEntry } from "../memory/index.ts";
import type { RoundScope } from "../memory/scope.ts";
import type { TtsConfig } from "../tts.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { FishModelConfig, SubagentModelRole } from "../model/config.ts";

/** emit 的返回值：实际发出的 QQ 消息 id 列表（群文本/图片逐条；void = 无可记录 id，如私聊发送）。 */
export type SentMessageIds = (number | string)[];

/** 人格名的「默认」哨兵：默认人格的会话键不带后缀，也不另外选扩展。 */
export const DEFAULT_PERSONA = "默认";
/** 单次模型运行最多进行的工具轮数，防止模型在工具结果上无限自循环。 */
export const AGENT_MAX_TURNS = 16;

export interface GroupProfile {
  groupId: string;
  count: number;
  /** 该群所在平台的主人号（多平台：由宿主按会话平台从 MasterMap 取）。 */
  master: string;
  members: { nickname: string; userId: string }[];
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface FishOptions {
  storage: Storage;
  models?: Models;
  model: ModelRef;
  /** 思考档位；缺省 off。最低可用思考档是 low（deepseek 的 minimal 不支持）。 */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /**
   * 会话 → 该会话生效的主模型与思考档位（config/models.json 的 models.byGroup，重启生效、严禁热切）。
   * 入参是剥掉 #人格 后缀的原始 chatKey；返回值里没覆盖的字段（如 thinkingLevel 缺省）逐项回落全局。
   * 缺省 = 所有会话都用 model / thinkingLevel。
   */
  modelForChat?: (chatKey: string) => { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] };
  /** prompt 目录：人格、工具说明、工具文案。 */
  promptRoot: string;
  /** 媒体白名单根目录（发图只能发这里面的）。 */
  mediaRoot: string;
  /** 按会话持久沙盒根目录（`<sandboxRoot>/<chatDir>/`）；缺省由 effectiveSandboxRoot(sandboxRoot, mediaRoot) 派生。 */
  sandboxRoot?: string;
  /** danbooru.csv 路径；给了才能查 Danbooru 角色 / 作品 / 画师名。 */
  tagsCsv?: string;
  /** DeepSeek Search API 的 key；给了才有联网搜索能力。 */
  searchKey?: string;
  /** x_search 拉推文（FxTwitter / Syndication / grounding 解跳转）用的 7897 代理地址；未传时默认由 resolveXSearchProxy() 自动适配。 */
  xSearchProxy?: string;
  /** x_search 关键词分支的 Gemini Google Search 通道；缺了关键词分支报 x_search_noconfig。 */
  geminiSearch?: GeminiSearchConfig;
  /** SauceNAO 以图反查凭据（auth.json 的 `saucenao.key`）；EH 子代理 `saucenao` 工具用，未配置即无以图反查能力。 */
  sauceNaoKey?: string;
  /** 百炼 Token Plan Wan 通道（models.wan_image）：apiKey 只在内存中使用；wan_gif（视频转 GIF）消费，远程静态生图已收归 draw_remote。 */
  wanImage?: {
    apiKey: string;
    baseUrl: string;
    model: string;
    proxy?: string;
  };
  /** conversationId → 该会话生效的 Wan 通道（models.byGroup 的 wan_image）；给了就盖过静态 wanImage，返回 undefined = 该群禁用 wan_gif。 */
  wanImageOf?: (conversationId: string) => FishOptions["wanImage"];
  /**
   * 远程生图热配置（fish.config.json 的 drawRemote，热加载）：通道、各通道模型与总开关。传函数每次现取，
   * draw_remote 在入口与提交前各读一次。模型与通道不再从 models.json 的 models.image 选。
   */
  drawRemote?: () => DrawRemoteConfig;
  /** 统一 ASR 客户端（models.asr 全局独占角色，state.ts 单例）；video 音轨转写消费，缺省 = 音轨分支整体跳过（零 playurl / 零下载 / 零 ASR 请求）。 */
  asrClient?: AsrClient;
  /** 视频音轨转写热配置（fish.config.json 的 asr.enabled × video.audioEnabled / video.audioMaxSeconds，热加载）：传函数每次现取；缺省按开启 + 180s。 */
  videoAsrConfig?: () => { enabled: boolean; maxSeconds: number };
  /** 出站配速热配置（fish.config.json 的 sendPacingSeconds，热加载）：传函数每次现取；drain 据此放宽 sending 队首的中断判定窗口
 *  （首条全局配速 + 板块间跨度 + 15s 余量），避免本该慢发的多板块播报在发送途中被误当中断丢弃。缺省按 0。 */
  sendPacingSeconds?: () => number;
  /** 远程生图适配器（gpt / wan / qwen / gemini 四通道）；缺省用 runDrawRemote 本体，测试注入桩。 */
  drawRemoteRun?: typeof runDrawRemote;
  /** 远程生图异步完成后的宿主投递回调：逐条写入 fish.outbound + outbox 并立即冲刷。 */
  deliverDrawRemote?: (conversationId: ConversationId, payloads: readonly OutboundPayload[]) => Promise<void>;
  /** 进程停机时用于中止在途异步 draw_remote 后台任务的取消信号。 */
  drawRemoteSignal?: AbortSignal;
  /** config/models.json 路径；config 工具写回 models 角色表时用。 */
  modelsPath?: string;
  /** ComfyUI 环回隧道地址；给了才有本地画图。 */
  comfyUrl?: string;
  /** 主人 QQ（旧形态）：fs/config 自改工具的身份闸，等价于 masters: { qq }。 */
  master?: string;
  /** 各平台主人账号（多平台）：主人专属工具按会话平台取主人号； masters 与 master 都缺省则不注册这些工具。 */
  masters?: import("../channel/address.ts").MasterMap;
  /** 会话的平台能力声明（registry.capabilitiesOf 透传到工具面）：能力为 false 的调用显式拒绝。 */
  capabilitiesOf?: (conversationId: string) => import("../channel/types.ts").AdapterCapabilities | undefined;
  /** submissionId → 本轮触发消息（轮类型 + quoteIds 窗口）；把回复引用绑在轮上，防串线。 */
  triggerOf?: (roundId: unknown) => RoundTrigger | undefined;
  /** QQ 附件读取窄接口，执行前绑定会话与轮级授权。 */
  downloadVideo?: import("../tools/types.ts").ToolPackageDeps["downloadVideo"];
  /** conversationId → 原始 chatKey（不带人格后缀）：config 工具判定「主人私聊轮」用。 */
  chatKeyOf?: (conversationId: string) => string | undefined;
  /** conversationId → 当前人格的鱼昵称与真实 self QQ，供换页历史统一消息行使用。 */
  selfOf?: (conversationId: string) => { nickname: string; userId: string };
  /**
   * fish.reminder 任务定义（宿主用 makeReminderTask 造好传入）：同一个对象进
   * registry（Harness 能跑）与 remind 工具的 deps（add 时建任务）。缺省 = 无定时任务能力。
   */
  reminderTask?: AnyTask;
  /**
   * 主模型直读图（vision==main 且通道在白名单且未 /关看图）的宿主事实，每轮现算。
   * 为 true 时 inline 附图生效、look 把压缩图块直接附在工具结果里；缺省 = 恒按 fallback（look 转述）。
   * 入参为该轮会话的原始 chatKey（按群比对该会话生效的 vision 与 main）。
   */
  inlineVisionOn?: (chatKey?: string) => boolean;
  /** 本轮已 inline 附图的 ref；noteRoundToolImage 为兼容保留的轻量 no-op（图片随活跃页常驻至换页清理，纯文本切入前全页剥图）。 */
  roundInlineRefsOf?: ToolPackageDeps["roundInlineRefsOf"];
  noteRoundToolImage?: ToolPackageDeps["noteRoundToolImage"];
  /**
   * 会话 → 当前群成员名单：say_* 主动 @ 的目标校验（`/关注` 机械命令的名单校验由宿主 runtime 直接注入命令路由，
   * 不再经工具面）。群号必须由宿主自己从映射键解析，不能采信模型给的号码。
   */
  groupMembersOf?: (conversationId: string) => Promise<{ nickname: string; userId: string }[]>;
  /** 表情包跨轮冷却（毫秒）；传函数则每次现取，改配置立即生效。 */
  memeCooldownMs?: number | (() => number);
  /** 表情包语义召回兜底客户端（models.embedding）；缺失或失败时自动降级词面匹配。 */
  memeEmbedder?: ToolPackageDeps["memeEmbedder"];
  /** 按会话解析前置表情包预判器写入的候选编号（如 m1 / [m1]），供 say_meme 零盲抽直发。 */
  resolveSuggestedMeme?: ToolPackageDeps["resolveSuggestedMeme"];
  /** 长期记忆轮内语义召回客户端（models.embedding）；缺失或失败时自动降级纯规则召回。 */
  memoryEmbedder?: import("../slang/embed.ts").EmbeddingClient;
  /** 长期记忆向量缓存文件路径；缺省走 src/paths.ts 的 MEMORY_VECTORS_PATH。 */
  memoryVectorsPath?: string;
  /** GIF 自动收图豁免开关（fish.config.json 的 gifAutoCollect，热加载）；传函数每次现取。 */
  gifAutoCollect?: () => boolean;
  /** 本地画图总开关（fish.config.json 的 drawEnabled，热加载，资源闸）；传函数每次现取，缺省视为开。 */
  drawEnabled?: () => boolean;
  /** 本地画图后端标识（fish.config.json 的 drawBackend，热加载，仅 /draw 与 /draw-direct）；传函数每次现取，缺省为默认后端。 */
  drawBackend?: () => string;
  /** 主鱼 draw 工具使用的 ComfyUI workflow 管线（fish.config.json 的 drawMainBackend，热加载）；传函数每次现取，缺省 anima3.8b-wan。 */
  drawMainBackend?: () => string;
  /** 群聊开放尺度标准命中的主模型列表（fish.config.json 的 uncensoredModels，冷启配置，需重启生效）；缺省 []。 */
  uncensoredModels?: () => readonly string[];
  /** 单次工具调用超时（秒），缺省 30。 */
  toolTimeoutSeconds?: number;
  /** 个别工具的单独超时（秒）：只放宽指定工具，其余仍按 toolTimeoutSeconds。 */
  toolTimeoutOverrides?: Record<string, number>;
  /**
   * 已注册工具 execute 的极薄包装钩子（离线回放 / 测试注入用）：在超时、链接登记与 secrets 收割包装之外，
   * 对每个**已注册**工具的 execute 套一层。只包装 execute，不改变工具清单、Schema 与会话级静态隔离；
   * 缺省不包装。不得用它把子代理内部包挂回主鱼工具面（清单仍由 loader 与 sessionToolChangeFor 决定）。
   */
  wrapToolExecute?: (toolName: string, execute: ToolRegistration["execute"]) => ToolRegistration["execute"];
  /** 按会话取 TTS 配置（人格相关）；返回 undefined 表示这个会话没有语音能力。 */
  ttsOf?: (conversationId: string) => TtsConfig | undefined;
  /** 聊图极速模式按会话开关与依赖（透传至 dispatch_draw）。 */
  chatDrawEnabledOf?: ToolPackageDeps["chatDrawEnabledOf"];
  personaOfChat?: ToolPackageDeps["personaOfChat"];
  localDrawLlmUrl?: ToolPackageDeps["localDrawLlmUrl"];
  chatDrawTimeoutMs?: ToolPackageDeps["chatDrawTimeoutMs"];
  /** 搭话模式现取（热）：runtime 的「自由活动群」小节仅 free（GROUPS 群）注入；缺省 = legacy（裁掉）。 */
  engagementOf?: (chatKey: string) => EngagementMode;
  /** 热梗百科总开关（fish.config.json 的 slang.enabled，热加载）；缺省视为开启。 */
  slangEnabled?: ToolPackageDeps["slangEnabled"];
  /** 热梗百科结构化检索实现；缺失时执行期报 slang_unavailable（工具本身恒注册）。 */
  slangLookup?: ToolPackageDeps["slangLookup"];
  /** slang_lookup 未闭环时的只读观察回调（异常隔离）。 */
  onSlangLookupGap?: ToolPackageDeps["onSlangLookupGap"];
  /** search 成功返回非空结果后的通用只读观察回调（异常隔离）。 */
  onSearchSuccess?: ToolPackageDeps["onSearchSuccess"];
  /** 独立无网受限沙盒 sidecar 服务地址（SANDBOX_URL）；缺省时五件套 read / write / edit / grep / bash 执行期报 unavailable。 */
  sandboxUrl?: string;
  /** 测试注入用：替代默认 HTTP SandboxClient。 */
  sandboxClient?: ToolPackageDeps["sandboxClient"];
  /** 隔离浏览器子代理模型（models.browser）；省略时与 main 相同。 */
  browserModel?: ModelRef;
  /** conversationId → 该会话生效的浏览器子代理模型（models.byGroup）；给了就盖过静态 browserModel。 */
  browserModelOf?: (conversationId: string) => ModelRef;
  /** 隔离浏览器 Playwright sidecar 服务地址（BROWSER_SERVER_URL）；缺省时 browser 执行期报 browser_unavailable。 */
  browserServerUrl?: string;
  /** 隔离浏览器 sidecar Bearer 鉴权密钥（BROWSER_SERVER_TOKEN，仅驻留内存）。 */
  browserServerToken?: string;
  /** 测试注入用：替代默认 HTTP BrowserClient。 */
  browserClient?: ToolPackageDeps["browserClient"];
  /** 隔离浏览器子代理总开关（fish.config.json 的 browserEnabled，热加载）。 */
  browserEnabled?: ToolPackageDeps["browserEnabled"];
  /** 隔离浏览器单次调用最大动作步数（fish.config.json 的 browserMaxSteps，热加载）。 */
  browserMaxSteps?: ToolPackageDeps["browserMaxSteps"];
  /** 隔离浏览器单轮最多调用次数（fish.config.json 的 browserMaxPerRound，热加载）。 */
  browserMaxPerRound?: ToolPackageDeps["browserMaxPerRound"];
  /** conversationId → 当前会话所属原始 chatKey 与生效人格名。 */
  sessionScopeOf?: ToolPackageDeps["sessionScopeOf"];
  /** 异步任务控制面（src/app/async-jobs.ts 协调器）：注入后 job_control 才进工具面，按 chatKey 隔离查/取消在途任务。 */
  asyncJobs?: ToolPackageDeps["asyncJobs"];

  /* ─────────────────────────────────────────────────────────────────────────────
   * 异步派单入口（dispatch_*）的宿主依赖（Wave 4 Task 12）：类型同 ToolPackageDeps，installToolSurface 原样透传；
   * 协调器缺了 4 个 dispatch_* 都不注册，其余缺项在执行期机械拒绝。各角色候选链不单独透传，
   * 由 subagentChainOf（下方）在装配期按角色派生。
   * ───────────────────────────────────────────────────────────────────────────── */
  /** 异步任务协调器：与 job_control 的 asyncJobs 同源，生产传同一个 AsyncJobCoordinator。 */
  asyncJobCoordinator?: ToolPackageDeps["asyncJobCoordinator"];
  /** dispatch_draw 成功直发出口（deliverDrawRemote 同款，生产传同一实现）。 */
  deliverOutbound?: ToolPackageDeps["deliverOutbound"];
  /** chatKey → 当前最新活跃会话数值 id（画师直发时现解析，/切换人格 后成品落新会话）；生产传 sessions.conversationFor(chatKey).id。 */
  activeConversationIdOf?: ToolPackageDeps["activeConversationIdOf"];
  /** roundId → 本轮真实附过的 inbound GIF 引用（dispatch_meme_ingest 非主人路径凭据）。 */
  gifRefsOf?: ToolPackageDeps["gifRefsOf"];
  /** 表情入库子代理（Meme Manager）的候选链解析器（宿主经 subagentChainOf 现解析 worker 角色）。 */
  memeChainOf?: ToolPackageDeps["memeChainOf"];
  /** roundId → 本轮真实附过且已过围栏的 inbound/* 图与 GIF 引用（planInlineImages.verifiedRefs，随轮登记、轮 finally 清理）。 */
  roundMediaRefsOf?: ToolPackageDeps["roundMediaRefsOf"];
  /** roundId → 本轮被引用消息原话（派单宿主上下文信封来源，随轮登记、轮 finally 清理）。 */
  roundQuotedTextOf?: ToolPackageDeps["roundQuotedTextOf"];
  /** chatKey → 末尾 limit 条最近原话（按 baseChatKey 取桶，已清洗；零 DB 读取）。 */
  recentMessagesOf?: ToolPackageDeps["recentMessagesOf"];
  /** 历史消息回溯（2026-12-22）：原话簿与撤回墓碑根目录常驻注入；recall_messages 执行期缺原话簿根即 fail-closed。 */
  chatlogRoot?: ToolPackageDeps["chatlogRoot"];
  recallTombstonesRoot?: ToolPackageDeps["recallTombstonesRoot"];
  /** 本轮 recall_messages 命中的历史消息 id 登记与读取（screenshot_messages 的锚点白名单凭据）；按轮存活。 */
  noteRecalledMessageIds?: ToolPackageDeps["noteRecalledMessageIds"];
  recalledMessageIdsOf?: ToolPackageDeps["recalledMessageIdsOf"];
  /** 本群近期流水里出现过的消息 id（screenshot_messages 锚点白名单凭据）；宿主直接读内存流水，无需轮级中转。 */
  recentMessageIdsOf?: ToolPackageDeps["recentMessageIdsOf"];
  /** 消息截图服务（2026-12-19 Phase 2）：宿主按 RENDERER_URL 构造 createQqScreenshotService 注入；缺省 screenshot_messages 不注册。 */
  renderQqScreenshot?: ToolPackageDeps["renderQqScreenshot"];
  /** 懒取值 `screenshot` 热配置（fish.config.json）。 */
  screenshotConfig?: ToolPackageDeps["screenshotConfig"];
  /** 会话 → 顶栏群名（可选，截图顶栏）。 */
  groupNameOf?: ToolPackageDeps["groupNameOf"];
  /** 各异步子代理任务收尾观察回调（日志 / 审计），异常不影响收尾。 */
  onDrawJobSettled?: ToolPackageDeps["onDrawJobSettled"];
  onResearchJobSettled?: ToolPackageDeps["onResearchJobSettled"];
  onEhJobSettled?: ToolPackageDeps["onEhJobSettled"];
  onMemeIngestJobSettled?: ToolPackageDeps["onMemeIngestJobSettled"];
  /** dispatch_coding 任务收尾观察回调（日志 / 审计），异常不影响收尾。 */
  onCodingJobSettled?: ToolPackageDeps["onCodingJobSettled"];
  /** 统一全能一次性 Worker 宿主依赖（主鱼 dispatch 与人类 /do 共享）。 */
  workerHost?: ToolPackageDeps["workerHost"];
  /** EH 白名单群集合（fail-closed 判定策略用）。 */
  ehGroups?: ToolPackageDeps["ehGroups"];
  /** 与闸前直通 `/coding` 共享的 coding 宿主依赖（同一 CodingSessionStore 与单飞锁表）：dispatch_coding 的执行前提，缺省机械拒绝。 */
  codingHost?: ToolPackageDeps["codingHost"];
  /** dispatch_coding 专家直发出站（宿主经 createCodingOutboundDeliver 构造，绝不写主鱼 transcript）。 */
  deliverCodingOutbound?: ToolPackageDeps["deliverCodingOutbound"];
  /** dispatch_coding 看门狗宽限（毫秒；测试注入，生产缺省 ASYNC_JOB_FORCE_RELEASE_GRACE_MS）。 */
  codingLockGraceMs?: ToolPackageDeps["codingLockGraceMs"];
  /** 本轮 say_* 的 execute 被进入时回调；宿主按 submission 计数，识别零出口轮。
   *  带 summary 的调用只在 say_* 校验通过并成功 enqueueOutbound 之后发出（极简出站摘要，单条截断 120 字），宿主只记摘要不再计数。 */
  onSayCall?: (roundId: unknown, summary?: string) => void;
  /** submit_situation_brief 校验通过后的宿主回调：写入本轮交棒槽（handoff / ignore 都触发，校验失败不触发）。 */
  onSituationBrief?: NonNullable<ToolPackageDeps["onSituationBrief"]>;
  /** 群聊只读流翻阅/检索回调与本轮合法消息 id 查询（供 read_stream / grep_stream / submit_situation_brief）。 */
  readGroupStream?: ToolPackageDeps["readGroupStream"];
  grepGroupStream?: ToolPackageDeps["grepGroupStream"];
  streamMsgIdsOf?: ToolPackageDeps["streamMsgIdsOf"];
  /** 重耗时工具 execute 入口的宿主回调：本轮第一次调用时发「正在执行」机械提示；config 的 restart 会 await 返回的 Promise。 */
  onLongWork?: (tool: string, submissionId: unknown) => void | Promise<void>;
  /** draw 阶段进度机械提示（不过模型）：sketch=初采样完成、refine=二阶精修、detail=细节收尾；宿主经 outbox 立即发出。 */
  onDrawStage?: (roundId: unknown, stage: "sketch" | "refine" | "detail") => void;
  /** 工具入队 outbox 成功后的宿主回调：立即异步 drain 该会话（draw / qwen_draw 出图即发，不等轮末）。 */
  onOutboundEnqueued?: ToolPackageDeps["onOutboundEnqueued"];
  /** fish.drain 的会话过滤谓词（宿主做平台故障隔离）：返回 false 的会话不冲刷、队列原地留着；缺省 = 全部可冲。 */
  drainableOf?: (conversationId: ConversationId) => boolean;
  /** submissionId → 本轮触发消息自带的 pos: / neg: 直通段；仅 draw 消费，轮结束失效。 */
  bypassOf?: (roundId: unknown) => BypassPayload | undefined;
  /** 每个群的工作目录根；实际 cwd 是 <workspaceRoot>/<groupKey>。 */
  workspaceRoot: string;
  limits?: Partial<Omit<EgressLimits, "mediaRoot">>;
  /** 共享模型熔断器（进程级单实例，由宿主注入；缺省不启用熔断记账）。 */
  modelCircuit?: ModelCircuitBreaker;
  /** 上下文压缩：攒到阈值就 reset + handoff。不给就不压。 */
  compact?: {
    model?: ModelRef;
    /** 记忆抽取用的模型；缺省与 handoff 同一个。 */
    memoryModel?: ModelRef;
    maxTokens?: number;
    /** 群聊按事件流读取条数直接起新页（零摘要）；返回 undefined 的会话照旧按 maxTokens 摘要换页。 */
    groupPagePolicy?: (conversationId: ConversationId) => GroupPagePolicy | undefined;
    /** 现取的 token 阈值（热更新 / 按会话用）：换页检查时带入该会话 id，改配置后下一轮压缩就按新值判断。 */
    limits?: (conversationId?: ConversationId) => { maxTokens: number };
    /** 按会话现取换页（剖面生成）与记忆抽取用的模型（models.byGroup）；未覆盖返回 undefined 以回落 model / memoryModel。 */
    modelOf?: (conversationId: ConversationId) => ModelRef | undefined;
    /** 按会话现取换页/抽取/冲突裁判的兜底模型链（models.fallbacks.main）。 */
    fallbacksOf?: (conversationId: ConversationId) => readonly ModelRef[];
    /** 全局公共层脱敏的兜底模型链。 */
    publicizeFallbacks?: readonly ModelRef[];
  };
  /** look 的视觉描述模型；缺省用主模型。 */
  visionModel?: ModelRef;
  /** look / video 视觉描述的兜底模型（models.vision_fallback）；省略 = 无兜底。 */
  visionFallbackModel?: ModelRef;
  /** 全局有序视觉兜底链。 */
  visionFallbacks?: readonly ModelRef[];
  /** draw 工具的云端专职画图 Agent（models.drawer）；省略时与 main 相同。 */
  drawerModel?: ModelRef;
  /** 全局有序画图规划兜底链。 */
  drawerFallbacks?: readonly ModelRef[];
  /** conversationId → 该会话生效的视觉描述模型（models.byGroup）；给了就盖过静态 visionModel。 */
  visionModelOf?: (conversationId: string) => ModelRef;
  /** conversationId → 该会话生效的视觉兜底模型；返回 undefined = 该群显式禁用兜底（绝不回落静态值）。 */
  visionFallbackModelOf?: (conversationId: string) => ModelRef | undefined;
  /** conversationId → 该会话生效的有序视觉兜底链（[] = 显式禁用）。 */
  visionFallbacksOf?: (conversationId: string) => readonly ModelRef[];
  /** conversationId → 该会话生效的云端画图 Agent 模型（models.byGroup）；给了就盖过静态 drawerModel。 */
  drawerModelOf?: (conversationId: string) => ModelRef;
  /** conversationId → 该会话生效的有序画图规划兜底链。 */
  drawerFallbacksOf?: (conversationId: string) => readonly ModelRef[];
  /** 全局有序浏览器子代理兜底链。 */
  browserFallbacks?: readonly ModelRef[];
  /** conversationId → 该会话生效的有序浏览器子代理兜底链。 */
  browserFallbacksOf?: (conversationId: string) => readonly ModelRef[];
  /**
   * conversationId → 该会话生效的某个子代理角色的完整有序候选链（FishModelConfig，带凭据与 provider 级代理；
   * Spec §3.1 缺省回落链 + fallbacks.*，保序去重）。子代理运行器统一经 deps.models.streamSimple 按链调用，与主鱼共享 modelCircuit。
   */
  subagentChainOf?: (conversationId: string, role: SubagentModelRole) => readonly FishModelConfig[];
  emit: (conversationId: ConversationId, payload: OutboundPayload) => void | SentMessageIds | Promise<void | SentMessageIds>;
  /** 贴表情回应，只带表情编号；目标消息由本轮触发绑定（不取会话级 lastMessageId）；messageId 平台无关字符串。 */
  react: (conversationId: ConversationId, emoji: string, messageId?: number | string) => void | Promise<void>;
  now?: () => number;
  /** 测试专用：config(action=restart) 落 restart.notice.json 的目录（缺省 DATA_HOME），单测注入临时目录隔离仓库 var/。 */
  restartDataDir?: string;
}

/**
 * 按 chatKey 解析某个会话生效的主模型与思考档位（models.byGroup）：modelForChat 没覆盖的字段逐项回落全局，
 * 所以全局换模型 / 换思考档对未配置的群照样生效。入参可带 #人格 后缀（查表前先剥离）。
 */
export function resolveChatModel(
  options: Pick<FishOptions, "model" | "thinkingLevel" | "modelForChat">,
  chatKey: string,
): { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] } {
  const resolved = options.modelForChat?.(baseChatKey(chatKey));
  const thinkingLevel = resolved?.thinkingLevel ?? options.thinkingLevel;
  return { model: resolved?.model ?? options.model, ...(thinkingLevel ? { thinkingLevel } : {}) };
}

export interface Fish {
  harness: Harness;
  models: Models;
  prompts: PromptSet;
  /** 实际的 harness settings，便于审查（compaction 必须为 false；extensions 钉住默认人格；afterFailedRun 必须 continue 防队列搁浅）。 */
  settings: { compaction: { enabled: boolean }; extensions: readonly Extension[]; restartLimit: number; afterFailedRun: "continue" };
  /** 注册的人格名单：["默认", ...人格书文件名]。 */
  personas: string[];
  /** 有人格书 frontmatter 开场白的人格：名 → opener 文本；宿主切换成功后机械补发，不进模型。 */
  openers: Record<string, string>;
  toolNames: string[];
  /** 压缩一次上下文；没到阈值就什么都不做。 */
  compact(conversation: Conversation, force?: boolean): Promise<CompactResult>;
  /** 待审记忆一览（全局单视图）：按人格分组，组内最旧在前；不含没注册人格的残留 doc。 */
  pendingMemories(): Promise<{ persona: string; entries: PendingMemoryEntry[] }[]>;
  /** 同意父条目或一个子项：公共必须携带内存公共化准备；私有并入来源会话。 */
  approveMemory(id: string, track: "公共" | "私有", preparation?: MemoryApprovalPreparation): Promise<
    { status: "ok"; track: "公共" | "私有"; persona: string; originChatKey: string; digest: string; remaining: number }
      | { status: "missing" | "no_origin" | "changed" | "expire_mismatch" | "supersede_mismatch" | "publicize_required" }
  >;
  /** 拒绝待审：单条 id 或 "all"（全部人格的全部待审）；返回删掉的条数。 */
  rejectMemory(id: string | "all"): Promise<number>;
  /** /记忆 指令的机械回复（闸前通道，不进模型）：群内只回引导语，私聊里执行列表/同意/拒绝/删除。 */
  memoryCommandReply(chatKey: string, command: MemoryCommand, preparation?: MemoryApprovalPreparation): Promise<string>;
  /** 取（或创建）某个群在指定人格下的会话；映射持久化，重启后还是同一个会话。未注册人格回退默认。 */
  group(groupKey: string, profile?: GroupProfile, persona?: string): Promise<Conversation>;
  /** 切换指定会话当前模型与思考档位（带进程内幂等缓存，同目标跳过无谓 commit）。 */
  setConversationModel(
    conversationId: ConversationId,
    change: { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] | null },
  ): Promise<void>;
  /**
   * 会话级工具面（与建会话 / 启动对齐同一口径）：私聊返回 null（全量含 config），群聊 / worker / 未知 chatKey
   * fail-closed 返回 `{ remove: [configReg] }`。私聊 `/new` 重置时经 configure 重写。
   */
  sessionToolChangeFor(chatKey: string | undefined): AgentChange["tools"];
  /**
   * 轮内动态记忆召回（[记忆参考]）：按本轮在场人物与正文现算，只读不写库；宿主拼在当轮
   * user content 尾部。无 memoryKey（worker:* 会话）或无命中返回 undefined。
   */
  recallMemoryHint(
    conversationId: ConversationId,
    scope: RoundScope,
    options?: { mode?: "answer" | "ambient"; awaitWarm?: boolean; bypassCooldown?: boolean },
  ): Promise<string | undefined>;
  /** 把 outbox 里排队的消息发出去；返回实际发了几条。队首卡在 sending 的会话会被跳过（不重发）。 */
  drain(extra?: readonly ConversationId[]): Promise<number>;
  /** 不经模型直接往 outbox 里排队一条（宿主侧机械回复专用，同样走唯一出口）；recordTranscript=true 时同事务写入 fish.outbound。 */
  enqueue(conversationId: ConversationId, payload: OutboundPayload, options?: { recordTranscript?: boolean }): Promise<void>;
  close(): Promise<void>;
  /** 装配进各工具包的生产依赖（与 installToolSurface 同一份）；统一 Worker 宿主据此复用检索 / EH / 表情 / 画图内核，零第二份实现。 */
  readonly toolDeps?: import("../tools/types.ts").ToolPackageDeps;
}
