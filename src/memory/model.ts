/**
 * 长期记忆的数据模型、上限与渲染。
 *
 * 记忆存成 session 级 keyed document family（见 store.ts）：公共层 fish.memory
 * （key=人格名，默认人格为「默认」，见 memory-scope.ts 的 memoryKeyOf）与私有层
 * fish.memory.private（key=人格名@chatKey，仅该人格在来源会话可见）。纯新记忆（ADD）
 * 只经待审库 fish.memory.pending 审批入库（/记忆 指令与 scripts/memory.ts）；已批准
 * 记忆的更新（SUPERSEDE / loreUpdates）与淘汰（EXPIRE）经机械校验与事务内重验后自动
 * 按所在层生效（公共层文本更新须先在事务外过 AI 脱敏，失败 fail closed）。
 * 渲染冷热分层（2026-12-03）：头部稳定块（feedback）经会话级 MemorySnapshotDoc → system
 * section "memory" 注入，整页冻结、仅在建会话与 compact 换页后刷新；轮内动态块
 * （people/lore/cards）按 RoundScope 现算，作为 [记忆参考] 尾段拼入当轮 user content。
 *
 * 安全边界（改动 section 或 transcript 白名单前必读）：
 *   - 头部稳定记忆只经 system section 注入；轮内 [记忆参考] 尾段在记忆抽取
 *     （renderMemoryTranscriptFromView）、剖面摘要（stripHostRecallTail）与换页尾巴
 *     （historyInputProjection）三重排除，绝不回流成记忆；
 *   - 抽取只读结构化原始 entry 的 data：fish.inbound 的 data.text / data.items、
 *     fish.engage_tick 的 data.items（自由拍的群友原话）与 fish.outbound 的 data.items，
 *     绝不读 entry.model（宿主拼装正文，含 [记忆参考] / <system-reminder> 等宿主尾段）；
 *     必须继续排除 pi.system、fish.worker_round、fish.subagent_result、宿主任务文案和工具结果，
 *     以及无 data.items 的纯定时 / 主动浏览 fish.engage_tick，否则自我污染闭环会复活；
 *   - renderMemory 只读，不写回任何字段（不写 lastUsedAt，不改 hits）；
 *   - 评价 fact（kind="feedback"）只由审批链机器装配（MemoryPatch.feedback 通道），
 *     抽取器不产（sanitizePatch 结构性忽略模型输出里的 feedback 键）；渲染加权置顶
 *     但不豁免任何上限，渲染期同样零写入；
 *   - applyPatch 必须深拷贝输入，不得原地改写 doc 或调用方状态；
 *   - 上限在 MEMORY_CAPS 里机械执行，任何 patch 施加后都不超上限。
 */
import { randomBytes } from "node:crypto";

export type FactSource = "stated" | "observed" | "reported";

export interface MemoryFact {
  id: string;
  subject: string;
  text: string;
  at: number;
  /** 失效时间：被 supersede 取代、或被 EXPIRE 判为过时后置位；有效事实没有这个字段。 */
  invalidAt?: number;
  /** 审计链：取代它的那条新 fact 的 id（supersede 生效时由 applyPatch 回填）。
   *  EXPIRE 是「没有替代品的失效」，**不写**这个字段。 */
  supersededBy?: string;
  /** EXPIRE 的审计证据：触发失效的那句逐字原文（≤60 字）；不参与渲染。 */
  expiredReason?: string;
  source: FactSource;
  /** reported 来源的转述人 subject。 */
  by?: string;
  /** 来源会话 chatKey：批准路径由宿主注入（待审条目的 originChatKey），不由模型决定。 */
  fromChat?: string;
  hits: number;
}

export interface MemoryPerson {
  subject: string;
  names: string[];
  facts: MemoryFact[];
  style?: string;
  catchphrases: string[];
  updatedAt: number;
}

export interface MemoryCard {
  id: string;
  at: number;
  text: string;
  importance: number;
  keys: string[];
  subjects: string[];
}

export interface MemoryLore {
  id: string;
  keys: string[];
  text: string;
  kind: "word" | "meme" | "rule";
  at: number;
  hits: number;
}

export interface MemoryState {
  version: 1;
  people: Record<string, MemoryPerson>;
  lore: MemoryLore[];
  cards: MemoryCard[];
  lastExtractAt?: number;
  // 旧库可能残留已废弃的 zeroStreak / feedback 字段，读取时自动忽略、落库时不再透传
}

export interface LoreUpdateOp {
  id: string;
  keys: string[];
  text: string;
}

export interface MemoryPatchPerson {
  subject: string;
  names?: string[];
  facts?: MemoryPatchFact[];
  style?: string;
  catchphrases?: string[];
}

/** patch 里的一条人物事实；at 可选——迁移/晋升时携带原始入库时间戳，applyPatch 优先沿用。 */
export interface MemoryPatchFact {
  text: string;
  source: FactSource;
  by?: string;
  supersedes?: string;
  at?: number;
}

/** patch 里的一条说法；at 语义同 MemoryPatchFact.at。 */
export interface MemoryPatchLore {
  keys: string[];
  text: string;
  kind: "word" | "meme" | "rule";
  at?: number;
}

/** patch 里的一张卡片；at 语义同 MemoryPatchFact.at。 */
export interface MemoryPatchCard {
  text: string;
  importance: number;
  keys: string[];
  subjects: string[];
  at?: number;
}

export interface MemoryPatch {
  people?: MemoryPatchPerson[];
  lore?: MemoryPatchLore[];
  /** 按已有 lore.id 精准更新（合并 keys、覆盖 text、hits+1）；由去重/矛盾裁判产出。 */
  loreUpdates?: LoreUpdateOp[];
  cards?: MemoryPatchCard[];
  supersede?: { subject: string; ids: string[] }[];
  /** 时效性淘汰（EXPIRE）：命中同 subject 的有效 fact 就置 invalidAt，不新增事实、不写 supersededBy。 */
  expire?: { subject: string; id: string; quote: string }[];
}

/** EXPIRE 的机械上限：单页最多淘汰几条（reconcile 与 apply 两层都按它截断）。 */
export const MEMORY_EXPIRE_PER_PAGE = 5;
/** EXPIRE 的 quote 长度上限（码点）：证据原文超过它就不认，防模型塞整段。 */
export const MEMORY_EXPIRE_QUOTE_CHARS = 60;

/**
 * 硬上限：写死在代码里，机械执行。
 * renderChars 是单次 section 渲染总长；dynamicRenderChars 是轮内动态召回正文总长；
 * knownChars 是喂给抽取器的已知记忆输入上限。
 */
export const MEMORY_CAPS: {
  people: number;
  factsPerPerson: number;
  textPerPerson: number;
  namesPerPerson: number;
  styleChars: number;
  catchphrasesPerPerson: number;
  catchphraseChars: number;
  lore: number;
  loreKeys: number;
  loreKeyChars: number;
  loreTextChars: number;
  cards: number;
  cardKeys: number;
  cardSubjects: number;
  cardTextChars: number;
  renderChars: number;
  knownChars: number;
  /** 头部稳定记忆（群友人物画像）渲染总预算，含标题行；按完整行从尾裁剪。 */
  stableRenderChars: number;
  /** 头部稳定记忆单人最多保留几条有效事实（按 at 降序）。 */
  stableFactsPerPerson: number;
  /** 头部稳定记忆单人渲染字符上限（超限按整段从尾丢弃，仅剩首段时按码点安全截断）。 */
  stableCharsPerPerson: number;
  /** 轮内动态召回（[记忆参考]）正文总预算，不含标题；按完整行从后往前裁。 */
  dynamicRenderChars: number;
} = {
  people: 12,
  factsPerPerson: 8,
  textPerPerson: 320,
  namesPerPerson: 5,
  styleChars: 120,
  catchphrasesPerPerson: 8,
  catchphraseChars: 24,
  lore: 40,
  loreKeys: 5,
  loreKeyChars: 10,
  loreTextChars: 60,
  cards: 60,
  cardKeys: 5,
  cardSubjects: 8,
  cardTextChars: 80,
  renderChars: 900,
  knownChars: 8000,
  stableRenderChars: 2500,
  stableFactsPerPerson: 5,
  stableCharsPerPerson: 300,
  dynamicRenderChars: 600,
};

/** 单条 fact 文本上限（抽取提示词同值：facts 每条一句话）。 */
export const FACT_TEXT_CHARS = 40;

/**
 * 待审条目携带的抽取信号（T11）：两类机械可得项的计数——代码从 known 与候选
 * 本身机械重算，不采信模型输出里的 signal 标注；只进待审列表展示，不参与 apply。
 */
export interface ExtractSignals {
  /** 「命中 people 名单」：候选主体在已知记忆（公共+当前私有合并）的人物名单里。 */
  people: number;
  /** 「与现有 fact 冲突」：SUPERSEDE 候选且 factId 在已知事实里机械解析成功。
   *  只数 SUPERSEDE——EXPIRE 是「过时」不是「冲突」，单独计 expired。 */
  conflict: number;
  /** 「判为过时」：EXPIRE 候选且 factId/quote 机械校验通过。 */
  expired: number;
}

/** 渲染段预算：群里的说法 ≤200，单人 ≤240，卡片 ≤240，主人评价 ≤300。 */
/** 结构化入站 entry：记忆抽取只读它，不读宿主拼装的 user content。 */
export interface MemoryInbound {
  chatKey: string;
  userId: string;
  nickname: string;
  text: string;
  /** 本轮带入的全部群友原话（多条消息 / 未读前情），逐条结构化；缺省时回退顶层单条 text。 */
  items?: MemoryInboundItem[];
}

/** 结构化入站条目里的一条群友原话（顶层字段保持向后兼容，items 承载多说话人）。 */
export interface MemoryInboundItem {
  userId: string;
  nickname: string;
  text: string;
  at?: number;
}

export const MEMORY_INBOUND_KIND = "fish.inbound";
export const MEMORY_ENGAGE_KIND = "fish.engage_tick";

export function emptyMemory(): MemoryState {
  return { version: 1, people: {}, lore: [], cards: [] };
}

/** id 一律代码生成：模型提供的 id 一律不采信。 */
export function newId(prefix: "f" | "l" | "c" | "p"): string {
  return `${prefix}-${randomBytes(9).toString("hex")}`;
}

/** 待审条目 id：p- + 18 位十六进制（72 位随机），跨人格不撞；批准时全局队列内唯一定位。 */
export function newPendingId(): string {
  return newId("p");
}

/** bidi/零宽/BOM 不可见格式字符（与 external/sanitize.ts 的 BIDI_RE+ZERO_WIDTH_RE 同口径）：
 *  肉眼不可见、能改变视觉顺序，常被用来夹带关键词或伪装注入。 */
const INVISIBLE_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

/** 抽取（safeShort）/存储（cleanText）/渲染（sectionSafe）三层统一先移除不可见字符，再过各自既有过滤。 */
export function stripInvisible(value: string): string {
  return value.replace(INVISIBLE_RE, "");
}

export function cleanText(value: string): string {
  return stripInvisible(value).replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

/**
 * 末尾独立的括号时间注记：`（2026-11）` / `(2026-11)` / `（2026-11-12）`，可带首现 / 自述 /
 * 起 / 提及等后缀。只匹配文本**末尾**（锚定 `$`），正文开头或中间的日期、数字不受影响。
 */
const TRAILING_TIME_ANCHOR_RE = /\s*[（(]\s*\d{4}-\d{2}(?:-\d{2})?(?:\s*(?:首现|自述|起|提及))?\s*[）)]\s*$/u;

/**
 * 去重用归一化：先剥掉末尾的括号时间注记（同一句话带不带「（2026-11）」「（2026-11 首现）」
 * 都是同一条，渲染层自己会补月份锚点），再去空白与标点、忽略大小写。循环剥离是为了叠写
 * 「（2026-11）（2026-11）」也能归一；只动末尾，`2026-11 在医院` / `5090` 原样保留。
 */
export function normalizeText(value: string): string {
  let text = value.trim();
  while (TRAILING_TIME_ANCHOR_RE.test(text)) text = text.replace(TRAILING_TIME_ANCHOR_RE, "");
  return text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
}

/** lore 的身份是归一化后的完整 key 集合（排序后拼接，顺序无关）。 */
export function loreSignature(keys: readonly string[]): string {
  return [...keys].map(normalizeText).sort().join("\u0001");
}

export function personTextTotal(person: MemoryPerson): number {
  return person.facts.reduce((sum, fact) => sum + fact.text.length, 0);
}

/**
 * 施加一个（已 sanitize 的）patch，返回全新 state。fromChat 是来源会话 chatKey，
 * 由审批路径注入（待审条目的 originChatKey），写进本 patch 新建的每条 fact——
 * 来源不由模型决定。顺序：先 supersede 失效，再合并 people / lore / cards，
 * 回填 supersededBy 审计链，最后按上限淘汰。
 */
