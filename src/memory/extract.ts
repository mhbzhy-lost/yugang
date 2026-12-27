/**
 * 压缩期的记忆抽取器：用便宜模型从「结构化原始群聊转录」抽候选，机械对账成 patch。
 *
 * 对账四分类（T11 + 2026-11-05 时效性核对）：模型输出 candidates 数组，每条
 * {action: ADD|SUPERSEDE|EXPIRE, type: fact|profile|lore|card, subject, factId?
 * (SUPERSEDE/EXPIRE 必填), text?, quote?(EXPIRE 必填，逐字入站原文), signal[], confidence}；
 * SKIP 由模型报进 skipped 计数，不产出。SUPERSEDE 的 subject 不采信模型——由 known
 * 附带的 factId→subject 映射机械解析（解析不到就弃）。signal 两类（命中 people 名单 /
 * 与现有 fact 冲突）由代码机械重算，模型标注只作教学不作数据。confidence 只认
 * high/medium/low，缺失或未知值弃该条；low 在正常轮机械丢弃（复查轮放宽保留）。
 *
 * 安全边界：
 *   - transcript 由 compact.ts 的 renderMemoryTranscript 产生，只含
 *     fish.inbound / fish.eval / fish.outbound 白名单；宿主拼装的 user content 不在这里，
 *     包括尾部的 [记忆参考] 轮内动态召回段（记忆渲染不得再被抽成记忆）；
 *     剖面摘要一路由 stripHostRecallTail 剥离同一段，换页尾巴由 historyInputProjection 白名单排除；
 *   - 模型输出全部当不可信数据：先机械解析 JSON（ExtractOutcome 三态：ok / empty /
 *     parse_failed——解析失败单独上报，不静默归零、不计零提取），再逐条 sanitize 过滤
 *     字段、主体、敏感模式与控制字符，最后按本次允许主体做第二道白名单过滤；
 *   - 失败只记录固定错误与错误类型，不打印 transcript、模型原文或任何可能含隐私的内容；
 *   - known（已知记忆）只存在于一次不可持久化的内部模型请求中，不写入
 *     conversation、pi.user 或 handoff，不能被主模型当作用户原话。
 */
import type { Models } from "@earendil-works/pi-ai/models";
import { localDay } from "../records/usage.ts";
import { buildCandidateChain, runWithModelFallback, type ModelCircuitBreaker } from "../model/fallback.ts";
import { renderTemplate, type PromptSet } from "../prompt/index.ts";
import { knownCardsHeader, knownLoreHeader } from "./known.ts";
import {
  FACT_TEXT_CHARS,
  MEMORY_CAPS,
  MEMORY_EXPIRE_PER_PAGE,
  MEMORY_EXPIRE_QUOTE_CHARS,
  MEMORY_FACT_INJECTION_RES,
  MEMORY_INJECTION_RES,
  sanitizeMemoryText,
  type ExtractSignals,
  type FactSource,
  type MemoryPatch,
} from "./index.ts";

export interface ExtractOptions {
  models: Models;
  model: { provider: string; modelId: string };
  fallbacks?: readonly { provider: string; modelId: string }[];
  circuit?: ModelCircuitBreaker;
  prompts: PromptSet;
  signal?: AbortSignal;
}

/** 主体格式：`qq:<号>`、`wechat:<ilink 用户 id>`（多平台：与会话键 id 同口径，不含空白 / `#` / `:`，与 formatSubjectId 对齐）或受控长度的 `name:` 昵称。 */
const SUBJECT_RE = /^(qq:\d{4,12}|wechat:[^\s:#]{1,64}|name:[^\s:]{1,20})$/;
const FACT_ID_RE = /^f-[a-z0-9]{12,}$/;
const FACT_SOURCES: readonly FactSource[] = ["stated", "observed", "reported"];
const LORE_KINDS = ["word", "meme", "rule"] as const;
const CANDIDATE_ACTIONS = ["ADD", "SUPERSEDE", "EXPIRE"] as const;
const CANDIDATE_TYPES = ["fact", "profile", "lore", "card"] as const;
/** confidence 枚举（终审 #3 加严）：缺失或不认识的值整条丢弃，不再默认放行。 */
const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;

/**
 * 抽取结果三态（T11）：ok = 产出非空 patch；empty = 模型成功响应但没有值得记的
 * （零提取，计入连续计数）；parse_failed = 输出不是可解析的候选 JSON（单独上报，
 * 不计零提取——旧版会把未知形状归一成空 patch，把解析失败误判成零提取）。
 */
export type ExtractOutcome =
  | { status: "ok"; patch: MemoryPatch; signals: ExtractSignals; skipped: number }
  | { status: "empty"; skipped: number }
  | { status: "parse_failed"; reason: "no_json" | "bad_json" | "bad_shape" };

/** 可落库的两态（parse_failed 之外）：savePendingMemories 的载荷，ok 时进待审、empty 只推进计数。 */
export type ExtractSaved = Exclude<ExtractOutcome, { status: "parse_failed" }>;

export async function extractMemories(
  options: ExtractOptions,
  input: {
    transcript: string;
    known: string;
    subjects: readonly { subject: string; name: string }[];
    inboundTexts: readonly string[];
  },
): Promise<ExtractOutcome> {
  const prompt = renderTemplate(options.prompts.memoryExtract, {
    transcript: input.transcript,
    known: input.known,
    subjects: input.subjects.map((entry) => entry.subject).join("\n"),
    today: localDay(Date.now()),
  });
  const candidates = buildCandidateChain(options.model, options.fallbacks ?? []);
  const { value: text } = await runWithModelFallback(
    { role: "main", candidates, circuit: options.circuit, signal: options.signal, label: "memory-extract" },
    async (ref) => {
      const model = options.models.getModel(ref.provider, ref.modelId);
      if (!model) throw new Error(`找不到记忆抽取用的模型：${ref.provider}/${ref.modelId}`);
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000);
      const stream = options.models.streamSimple(model, { messages: [{ role: "user", content: prompt }] }, { signal, cacheRetention: "none" });
      const message = await stream.result();
      // 网关拦截/断流只回来一条 error 消息（content 为空）：翻成异常走抽取失败通道，
      // 不算 parse_failed（那是「模型回了但输出不可解析」），也不算零提取
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        const detail = message.errorMessage ? `: ${message.errorMessage}` : "";
        const err = new Error(`extract_${message.stopReason}${detail}`);
        if (message.stopReason === "aborted") err.name = "AbortError";
        throw err;
      }
      return message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
    },
  );

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { status: "parse_failed", reason: "no_json" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    console.error("[鱼缸] 记忆抽取失败", error instanceof Error ? error.constructor.name : typeof error);
    return { status: "parse_failed", reason: "bad_json" };
  }

  const result = reconcileCandidates(parsed, input);
  if (result === undefined) return { status: "parse_failed", reason: "bad_shape" };
  const { patch, skipped, signals } = result;
  // 非空判定必须覆盖全部通道：只数 people/lore/cards 会把「纯 supersede」和「纯 expire」
  // 的产出误判成 zero-extract（旧 bug 的同类，2026-11-05 审阅 A1）
  const total =
    (patch.people?.length ?? 0) +
    (patch.lore?.length ?? 0) +
    (patch.cards?.length ?? 0) +
    (patch.supersede?.length ?? 0) +
    (patch.expire?.length ?? 0);
  if (total === 0) return { status: "empty", skipped };
  return { status: "ok", patch, signals, skipped };
}

/** known 文本行的机械解析结果：已知人物名单 + factId→subject 映射。 */
interface KnownIndex {
  people: Set<string>;
  idToSubject: Map<string, string>;
}

/**
 * 解析 known（已知事实）的结构：主体行「subject 昵称/昵称」开一个人物段，
 * 事实行「f-id YYYY-MM 事实文本」归属最近的主体行。SUPERSEDE 的 factId→subject
 * 机械解析与 people 信号（命中名单）都从这里来；与 harness 的 knownMemory 装配同格式。
 */
function indexKnown(known: string): KnownIndex {
  const people = new Set<string>();
  const idToSubject = new Map<string, string>();
  let current: string | undefined;
  for (const line of known.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === knownLoreHeader() || trimmed === knownCardsHeader()) break;
    const first = trimmed.split(/\s+/)[0] ?? "";
    if (FACT_ID_RE.test(first)) {
      if (current !== undefined) idToSubject.set(first, current);
    } else if (SUBJECT_RE.test(first)) {
      current = first;
      people.add(first);
    }
  }
  return { people, idToSubject };
}

/** 对账中间产物：候选 sanitize 后合并的 patch、SKIP 计数与机械信号。 */
interface Reconciled {
  patch: MemoryPatch;
  skipped: number;
  signals: ExtractSignals;
}

/**
 * 三分类对账（不依赖模型自觉的机械部分）：
 *   - 顶层形状不合格（不是对象 / candidates 不是数组）→ undefined（parse_failed）；
 *   - 每条候选逐个 sanitize：action 只认 ADD/SUPERSEDE，type 只认 fact/profile/lore/card，
 *     任一字段不合格就弃该条（不影响其它条）；
 *   - SUPERSEDE 仅允许 type=fact（终审 #3：profile/lore/card 一律丢弃，不降级成 ADD）；
 *   - SUPERSEDE：factId 必须在 known 的 id→subject 映射里命中，subject 以机械解析为准，
 *     模型写的 subject 不采信；未命中就弃（没命中 known 里的 id 就不写）；
 *   - confidence 只认 high/medium/low，缺失或未知值弃该条；low 正常轮机械丢弃
 *     （复查轮放宽保留——复查正是为零提取兜底）；
 *   - signal 机械重算：people = 候选主体命中已知人物名单（card 看任一 subject），
 *     conflict = SUPERSEDE 有效解析；模型标注的 signal 不采信。
 */
export function reconcileCandidates(
  raw: unknown,
  input: {
    known: string;
    subjects: readonly { subject: string; name: string }[];
    /** EXPIRE 的证据域：本页**入站原文**（fish.inbound.data.text）。刻意不含鱼自己的
     *  outbound 与主人评价——否则鱼可以拿自己的推测自证「这条事实过期了」。 */
    inboundTexts: readonly string[];
  },
): Reconciled | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const rawCandidates = source["candidates"];
  if (!Array.isArray(rawCandidates)) return undefined;
  const skippedRaw = source["skipped"];
  const skipped = typeof skippedRaw === "number" && Number.isFinite(skippedRaw) ? Math.max(0, Math.min(99, Math.floor(skippedRaw))) : 0;

  const known = indexKnown(input.known);
  const allowed = allowedSubjects(input);
  const peopleBySubject = new Map<string, AccPerson>();
  const lore: NonNullable<MemoryPatch["lore"]> = [];
  const cards: NonNullable<MemoryPatch["cards"]> = [];
  const supersede: NonNullable<MemoryPatch["supersede"]> = [];
  const expire: NonNullable<MemoryPatch["expire"]> = [];
  const signals: ExtractSignals = { people: 0, conflict: 0, expired: 0 };
  const supersededIds = new Set<string>();
  // EXPIRE 去重（D3）：同一 factId 同页只收一次；一条 quote 只支持一个 factId。
  const expiredIds = new Set<string>();
  const usedQuotes = new Set<string>();

  for (const item of rawCandidates) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as Record<string, unknown>;
    const action = candidate["action"];
    const type = candidate["type"];
    if (typeof action !== "string" || !CANDIDATE_ACTIONS.includes(action as (typeof CANDIDATE_ACTIONS)[number])) continue;
    if (typeof type !== "string" || !CANDIDATE_TYPES.includes(type as (typeof CANDIDATE_TYPES)[number])) continue;
    const confidence = candidate["confidence"];
    // confidence 加严（终审 #3）：只认枚举值，缺失/未知值弃该条；low 机械丢弃
    if (typeof confidence !== "string" || !CONFIDENCE_LEVELS.includes(confidence as (typeof CONFIDENCE_LEVELS)[number])) continue;
    if (confidence === "low") continue;
    // SUPERSEDE / EXPIRE 只允许 type=fact：profile/lore/card 没有可被取代/失效的 id，
    // 越权标注一律丢弃、不降级成 ADD
    if ((action === "SUPERSEDE" || action === "EXPIRE") && type !== "fact") continue;

    // EXPIRE（时效性淘汰）：只认 factId + 逐字 quote，不造事实、不进 people 累加器
    if (action === "EXPIRE") {
      // 防误杀（D3）：过时判定比「记新的」危险得多，复查轮也不放宽 confidence
      if (confidence !== "high") continue;
      const entry = readExpire(candidate, known, input.inboundTexts ?? []);
      if (!entry) continue;
      if (expiredIds.has(entry.id) || usedQuotes.has(entry.quote)) continue;
      expiredIds.add(entry.id);
      usedQuotes.add(entry.quote);
      if (entry.signalPeople) signals.people += 1;
      expire.push(entry.patchEntry);
      continue;
    }

    if (type === "fact") {
      const fact = readFact(candidate, action, known);
      if (!fact) continue;
      if (fact.signalPeople) signals.people += 1;
      if (action === "SUPERSEDE") {
        signals.conflict += 1;
        if (!supersededIds.has(fact.factId)) {
          supersededIds.add(fact.factId);
          supersede.push({ subject: fact.person.subject, ids: [fact.factId] });
        }
      }
      const person = personOf(peopleBySubject, fact.person.subject);
      person.facts.push(fact.fact);
      continue;
    }
    if (type === "profile") {
      const person = readProfile(candidate);
      if (!person) continue;
      const existing = personOf(peopleBySubject, person.subject);
      if (person.names !== undefined) existing.names = [...(existing.names ?? []), ...person.names];
      if (person.style !== undefined && person.style.length > 0) existing.style = person.style;
      if (person.catchphrases !== undefined) {
        existing.catchphrases = [...(existing.catchphrases ?? []), ...person.catchphrases];
      }
      continue;
    }
    if (type === "lore") {
      const item2 = readLore(candidate);
      if (item2) lore.push(item2);
      continue;
    }
    const card = readCard(candidate);
    if (card) {
      cards.push(card);
      if (card.subjects.some((subject) => known.people.has(subject))) signals.people += 1;
    }
  }

  const people: NonNullable<MemoryPatch["people"]> = [...peopleBySubject.values()]
    .filter((person) => person.facts.length + person.names.length + (person.style !== undefined ? 1 : 0) + person.catchphrases.length > 0)
    .map((person) => ({
      subject: person.subject,
      ...(person.names.length > 0 ? { names: person.names } : {}),
      ...(person.facts.length > 0 ? { facts: person.facts } : {}),
      ...(person.style !== undefined ? { style: person.style } : {}),
      ...(person.catchphrases.length > 0 ? { catchphrases: person.catchphrases } : {}),
    }));
  // 「有替代优先」（D6）：整批解析完再过滤，不依赖候选在 JSON 里的先后顺序
  const expireFinal = expire.filter((entry) => !supersededIds.has(entry.id)).slice(0, MEMORY_EXPIRE_PER_PAGE);
  signals.expired = expireFinal.length;
  const patch = restrictSubjects({ people, lore, cards, supersede, expire: expireFinal }, allowed);
  return { patch, skipped, signals };
}

/** 对账期的人物累积器：facts / profile 字段按 subject 累加，拼 patch 时再剔空段。 */
interface AccPerson {
  subject: string;
  names: string[];
  facts: { text: string; source: FactSource; by?: string; supersedes?: string }[];
  style?: string;
  catchphrases: string[];
}

/** Map 里没有就建空人物骨架，facts / profile 字段随后累加。 */
function personOf(map: Map<string, AccPerson>, subject: string): AccPerson {
  let person = map.get(subject);
  if (!person) {
    person = { subject, names: [], facts: [], catchphrases: [] };
    map.set(subject, person);
  }
  return person;
}

/**
 * EXPIRE 候选：只要 factId + 逐字 quote + 机械解析出的 subject。
 * 证据闸（D2）：quote 先过与 safeShort 同款的过滤（限长/控制字符/隐私/注入），再要求它是
 * **本页入站原文集合**里某一条的 substring——扁平 transcript 里含鱼自己的发言，不能当证据域。
 */
function readExpire(
  candidate: Record<string, unknown>,
  known: KnownIndex,
  inboundTexts: readonly string[],
): { id: string; quote: string; signalPeople: boolean; patchEntry: { subject: string; id: string; quote: string } } | undefined {
  const rawId = candidate["factId"];
  if (typeof rawId !== "string" || !FACT_ID_RE.test(rawId.trim())) return undefined;
  const id = rawId.trim();
  const subject = known.idToSubject.get(id);
  if (subject === undefined) return undefined;
  const quote = safeShort(candidate["quote"], MEMORY_EXPIRE_QUOTE_CHARS);
  if (quote === undefined || quote.length < 4) return undefined;
  if (!inboundTexts.some((text) => text.includes(quote))) return undefined;
  return { id, quote, signalPeople: known.people.has(subject), patchEntry: { subject, id, quote } };
}

/** fact 候选：ADD 看模型给的 subject（仍要过格式），SUPERSEDE 只信 factId→subject 机械解析。 */
function readFact(
  candidate: Record<string, unknown>,
  action: string,
  known: KnownIndex,
): { person: { subject: string }; fact: { text: string; source: FactSource; by?: string; supersedes?: string }; factId: string; signalPeople: boolean } | undefined {
  const text = safeShort(candidate["text"], FACT_TEXT_CHARS, MEMORY_FACT_INJECTION_RES);
  if (text === undefined) return undefined;
  const factSource = candidate["source"];
  if (typeof factSource !== "string" || !FACT_SOURCES.includes(factSource as FactSource)) return undefined;
  const by = candidate["by"];
  let fact: { text: string; source: FactSource; by?: string };
  if (by !== undefined) {
    if (factSource !== "reported") return undefined;
    if (typeof by !== "string" || !SUBJECT_RE.test(by.trim())) return undefined;
    fact = { text, source: factSource as FactSource, by: by.trim() };
  } else {
    if (factSource === "reported") return undefined;
    fact = { text, source: factSource as FactSource };
  }

  let subject: string;
  if (action === "SUPERSEDE") {
    const factId = candidate["factId"];
    if (typeof factId !== "string" || !FACT_ID_RE.test(factId.trim())) return undefined;
    // subject 机械解析：known 附带的 id→subject 映射说了算，模型写的 subject 不采信
    const resolved = known.idToSubject.get(factId.trim());
    if (resolved === undefined) return undefined;
    subject = resolved;
    const trimmedId = factId.trim();
    return { person: { subject }, fact: { ...fact, supersedes: trimmedId }, factId: trimmedId, signalPeople: known.people.has(subject) };
  }
  const rawSubject = candidate["subject"];
  if (typeof rawSubject !== "string" || !SUBJECT_RE.test(rawSubject.trim())) return undefined;
  subject = rawSubject.trim();
  return { person: { subject }, fact, factId: "", signalPeople: known.people.has(subject) };
}

/** profile 候选（names / style / catchphrases）：与旧 readPerson 的字段过滤同款。 */
function readProfile(candidate: Record<string, unknown>): { subject: string; names?: string[]; style?: string; catchphrases?: string[] } | undefined {
  const rawSubject = candidate["subject"];
  if (typeof rawSubject !== "string" || !SUBJECT_RE.test(rawSubject.trim())) return undefined;
  const subject = rawSubject.trim();
  const names = asArray(candidate["names"])
    .map((value) => safeShort(value, 20))
    .filter((value): value is string => value !== undefined)
    .slice(0, MEMORY_CAPS.namesPerPerson);
  const styleRaw = candidate["style"];
  const style = styleRaw === undefined ? undefined : safeShort(styleRaw, MEMORY_CAPS.styleChars);
  const catchphrases = asArray(candidate["catchphrases"])
    .map((value) => safeShort(value, MEMORY_CAPS.catchphraseChars))
    .filter((value): value is string => value !== undefined)
    .slice(0, MEMORY_CAPS.catchphrasesPerPerson);
  if (names.length === 0 && style === undefined && catchphrases.length === 0) return undefined;
  return { subject, ...(names.length > 0 ? { names } : {}), ...(style !== undefined ? { style } : {}), ...(catchphrases.length > 0 ? { catchphrases } : {}) };
}

/**
 * lore / card 的 keys 召回停用词：高频单字代词、虚词与日常泛词（去空白、转小写后**精确**匹配）。
 * 这类词几乎在任何一句发言里都会出现，当 key 等于没有辨识度，只会把无关发言整段召回来。
 * 机械过滤只作用于 keys（fact 正文与 names / style / catchphrases 不受影响），且是精确匹配——
 * 「乆」「赢」这类单字特殊梗不在表内，照常保留。
 */
const STOP_RECALL_KEYS: ReadonlySet<string> = new Set([
  "我", "你", "他", "她", "它", "咱", "俺", "谁", "啥", "哪", "这", "那", "的", "了", "吗", "呢", "吧", "啊", "呀", "哦", "嗯", "哈", "呃", "额",
  "是", "有", "在", "不", "没", "也", "都", "就", "还", "和", "与", "给", "把", "被", "让", "说", "看", "去", "来", "做", "好", "行", "对",
  "是的", "不是", "什么", "怎么", "为什么", "哈哈", "哈哈哈",
]);

/** key 是否命中召回停用词（去空白、转小写后精确匹配）。 */
export function isStopRecallKey(key: string): boolean {
  return STOP_RECALL_KEYS.has(key.replace(/\s+/gu, "").toLowerCase());
}

function readLore(candidate: Record<string, unknown>): NonNullable<MemoryPatch["lore"]>[number] | undefined {
  // 停用词在截断前过滤：不让「我」这种零辨识度词占掉 keys 名额；过滤后清空即整条丢弃
  const keys = asArray(candidate["keys"])
    .map((value) => safeShort(value, MEMORY_CAPS.loreKeyChars))
    .filter((value): value is string => value !== undefined)
    .filter((key) => !isStopRecallKey(key))
    .slice(0, MEMORY_CAPS.loreKeys);
  if (keys.length === 0) return undefined;
  const text = safeShort(candidate["text"], MEMORY_CAPS.loreTextChars);
  if (text === undefined) return undefined;
  const kind = candidate["kind"];
  if (typeof kind !== "string" || !LORE_KINDS.includes(kind as (typeof LORE_KINDS)[number])) return undefined;
  return { keys, text, kind: kind as (typeof LORE_KINDS)[number] };
}

function readCard(candidate: Record<string, unknown>): NonNullable<MemoryPatch["cards"]>[number] | undefined {
  const text = safeShort(candidate["text"], MEMORY_CAPS.cardTextChars);
  if (text === undefined) return undefined;
  const keys = asArray(candidate["keys"])
    .map((value) => safeShort(value, 10))
    .filter((value): value is string => value !== undefined)
    .filter((key) => !isStopRecallKey(key))
    .slice(0, MEMORY_CAPS.cardKeys);
  if (keys.length === 0) return undefined;
  const subjects = asArray(candidate["subjects"])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => SUBJECT_RE.test(value))
    .slice(0, MEMORY_CAPS.cardSubjects);
  const importance = candidate["importance"];
  if (typeof importance !== "number" || !Number.isFinite(importance)) return undefined;
  return { text, importance: Math.min(5, Math.max(1, Math.round(importance))), keys, subjects };
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 通用短文本过滤：先移除 bidi/零宽/BOM 不可见字符，再 trim、限长、拒绝换行/控制字符、
 * `<>` 标记、明显注入与隐私模式（长度与模式匹配都作用于移除后的可见文本，防夹带绕过）。
 * 不合格返回 undefined（该条丢弃）。
 */
function safeShort(value: unknown, max: number, extraInjections: readonly RegExp[] = MEMORY_INJECTION_RES): string | undefined {
  return sanitizeMemoryText(value, max, extraInjections);
}

/** 允许主体集合：本次 subjects（结构化入站 + 已知人物）与 known 文本行首的主体。 */
function allowedSubjects(input: { known: string; subjects: readonly { subject: string; name: string }[] }): Set<string> {
  const allowed = new Set<string>();
  for (const entry of input.subjects) {
    if (SUBJECT_RE.test(entry.subject)) allowed.add(entry.subject);
  }
  for (const line of input.known.split(/\r?\n/)) {
    const first = line.trim().split(/\s+/)[0] ?? "";
    if (SUBJECT_RE.test(first)) allowed.add(first);
  }
  return allowed;
}

/**
 * 第二道主体白名单：候选解析只验格式，这里把主体限制到本次允许集合，
 * 防止模型用对话正文里提到的陌生 QQ 号把事实归给第三人。返回值不含 feedback
 * 通道（抽取器不产评价 fact，评价只走审批链机器装配）。
 */
function restrictSubjects(patch: MemoryPatch, allowed: ReadonlySet<string>): MemoryPatch {
  const people = (patch.people ?? [])
    .filter((person) => allowed.has(person.subject))
    .map((person) => ({
      ...person,
      facts: (person.facts ?? []).filter((fact) => fact.by === undefined || allowed.has(fact.by)),
    }));
  const boundSupersedeIds = new Set<string>();
  for (const person of people) {
    for (const fact of person.facts ?? []) {
      if (fact.supersedes) boundSupersedeIds.add(fact.supersedes);
    }
  }
  const lore = patch.lore ?? [];
  const cards = (patch.cards ?? []).map((card) => ({ ...card, subjects: card.subjects.filter((subject) => allowed.has(subject)) }));
  // 剔除失去绑定替代 fact 的孤立 supersede，防止无替代/无 quote 的静默失效
  const supersede = (patch.supersede ?? [])
    .filter((entry) => allowed.has(entry.subject))
    .map((entry) => ({ ...entry, ids: entry.ids.filter((id) => boundSupersedeIds.has(id)) }))
    .filter((entry) => entry.ids.length > 0);
  // 新字段必须显式带上：这个函数是「重建 patch」，漏一个字段就等于整条通道失效
  const expire = (patch.expire ?? []).filter((entry) => allowed.has(entry.subject));
  return { people, lore, cards, supersede, expire };
}
