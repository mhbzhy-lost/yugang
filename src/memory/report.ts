/**
 * 长期记忆召回效果只读观测与离线近似回放报表（严格只读，零网络请求）。
 *
 * - 全程仅经 `openFishDbReadOnly`（`readOnly: true`）打开库，绝不写入或触发 WAL；
 * - 切日统一走本地时区 `localDay()`，与 `src/slang/report.ts` 保持同一口径；
 * - 离线回放基于 `fish.inbound` 持久化的锚点用户与原话做单锚点纯规则对比（`approximate: true`），
 *   不复现线上多 speaker 背景桶与语义向量；线上动态召回已切纯向量模式（需 embedder 与向量缓存），
 *   离线零网络请求无法复现，故此处显式保留 legacy 规则近似（selectRuleDynamicMemory），
 *   仅用于低成本量化冷却去重与预算收益。
 */
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { formatSubjectId, isPrivateChatKey, platformOfChatKey } from "../channel/address.ts";
import { dbHasTables, openFishDbReadOnly, querySessionDocs, queryWindowEntries } from "../records/fish-db-readonly.ts";
import { localDay } from "../records/usage.ts";
import type { ChatsState } from "../store.ts";
import { DEFAULT_MEMORY_COOLDOWN_TURNS, MemoryRecallCooldown } from "./cooldown.ts";
import { mergeMemoryStates } from "./merge.ts";
import {
  MEMORY_CAPS,
  MEMORY_ENGAGE_KIND,
  MEMORY_INBOUND_KIND,
  type MemoryInbound,
  type MemoryState,
} from "./model.ts";
import { MEMORY_RECALL_PREFIX, renderDynamicSelectionWithKeys, selectRuleDynamicMemory } from "./render.ts";
import { baseChatKeyOf, buildSemanticRecallQuery, memoryKeyOf, privateMemoryKeyOf, type RoundScope } from "./scope.ts";
import { buildCardEmbedText, buildLoreEmbedText, memoryContentKey } from "./vectors.ts";

export const MEMORY_REPORT_DEFAULT_DAYS = 3;
export const MEMORY_REPORT_MAX_DAYS = 30;
const ANSWER_NEAR_CAP_CHARS = 540;
const AMBIENT_NEAR_CAP_CHARS = 310;

export interface MemoryReportOptions {
  fishDbPath: string;
  vectorsPath?: string;
  messages: Record<string, string>;
  /** 窗口天数：1–30 的整数，默认 3（含今天）。 */
  days?: number;
  /** 报表基准时刻（默认 Date.now()，单测可注入）。 */
  now?: number;
  /** 离线回放使用的冷却窗口轮数（默认 4）。 */
  cooldownTurns?: number;
}

export interface MemorySectionHitStats {
  rounds: number;
  lines: number;
}

export interface MemoryObservedStats {
  totalRounds: number;
  answerRounds: number;
  ambientRounds: number;
  recalledRounds: number;
  recallRate: number;
  avgChars: number;
  maxChars: number;
  nearCapRounds: number;
  totalInjectedLines: number;
  adjacentDuplicateLines: number;
  sections: {
    lore: MemorySectionHitStats;
    cards: MemorySectionHitStats;
  };
  topInjectedLines: { line: string; count: number }[];
}

export interface MemoryLibraryStats {
  publicPersonas: number;
  privateDocs: number;
  people: number;
  lore: number;
  cards: number;
  vectors: {
    fileExists: boolean;
    modelId?: string;
    totalCachedItems: number;
    loreCovered: number;
    loreTotal: number;
    cardCovered: number;
    cardTotal: number;
    legacyPersonKeys: number;
  };
}

export interface MemoryReplayGroupStats {
  recalledRounds: number;
  totalChars: number;
}

export interface MemoryReplayStats {
  /** 明确标明为单锚点纯规则近似估算（不含线上多 speaker 背景桶与向量补位）。 */
  approximate: true;
  cooldownTurns: number;
  totalRounds: number;
  withoutCooldown: MemoryReplayGroupStats;
  withCooldown: MemoryReplayGroupStats;
  cooldownSkippedRounds: number;
  savedChars: number;
  tailTrimmedRounds: number;
}

export interface MemoryReport {
  generatedAt: number;
  days: number;
  window: { fromDay: string; toDay: string; sinceMs: number };
  paths: { fishDb: string; vectors?: string };
  observed: MemoryObservedStats;
  library: MemoryLibraryStats;
  replay: MemoryReplayStats;
}

function clampDays(days: number | undefined): number {
  const n = days === undefined ? MEMORY_REPORT_DEFAULT_DAYS : Math.floor(days);
  if (!Number.isFinite(n) || n < 1 || n > MEMORY_REPORT_MAX_DAYS) {
    throw new Error(`days 必须为 1–${MEMORY_REPORT_MAX_DAYS} 的整数，收到：${String(days)}`);
  }
  return n;
}

function buildDayWindow(nowMs: number, days: number): { fromDay: string; toDay: string; sinceMs: number; daySet: Set<string> } {
  const toDay = localDay(nowMs);
  const [y, m, d] = toDay.split("-").map(Number);
  const startDate = new Date(y!, m! - 1, d! - (days - 1), 0, 0, 0, 0);
  const daySet = new Set<string>();
  for (let i = 0; i < days; i++) {
    const dt = new Date(y!, m! - 1, d! - (days - 1) + i);
    daySet.add(localDay(dt.getTime()));
  }
  return {
    fromDay: localDay(startDate.getTime()),
    toDay,
    sinceMs: startDate.getTime(),
    daySet,
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

function extractRecallBlock(userText: string): string | undefined {
  const lines = userText.split("\n");
  const fenceClose = lines.findIndex((line) => /^<\/untrusted_(?:group|private)_chat>$/.test(line.trim()));
  const start = lines.indexOf("> 消息起始");
  const end = start >= 0 ? lines.indexOf("> 消息结束", start + 1) : -1;
  const searchRegion =
    fenceClose >= 0
      ? lines.slice(fenceClose + 1).join("\n")
      : start >= 0 && end > start
        ? lines.slice(end + 1).join("\n")
        : userText;
  for (const part of searchRegion.split(/\n\s*\n/)) {
    const trimmed = part.trim();
    if (trimmed.startsWith(MEMORY_RECALL_PREFIX)) return trimmed;
  }
  return undefined;
}

interface ParsedEntryRow {
  conversationId: number;
  kind: string;
  at: number;
  userText: string;
  inbound?: MemoryInbound;
}

function readWindowEntries(db: DatabaseSync, sinceMs: number, daySet: Set<string>): ParsedEntryRow[] {
  if (!dbHasTables(db, ["entries"])) return [];
  const rows = queryWindowEntries(db, sinceMs);

  const out: ParsedEntryRow[] = [];
  for (const row of rows) {
    let parsed: { kind?: unknown; model?: unknown; data?: unknown };
    try {
      parsed = JSON.parse(row.record) as { kind?: unknown; model?: unknown; data?: unknown };
    } catch {
      continue;
    }
    const kind = typeof parsed.kind === "string" ? parsed.kind : "";
    if (kind !== "pi.user" && kind !== MEMORY_INBOUND_KIND && kind !== MEMORY_ENGAGE_KIND) continue;
    if (!Array.isArray(parsed.model) || parsed.model.length === 0) continue;
    const first = parsed.model[0] as { role?: unknown; content?: unknown; timestamp?: unknown };
    if (!first || first.role !== "user") continue;
    const at = typeof first.timestamp === "number" ? first.timestamp : sinceMs;
    if (!daySet.has(localDay(at))) continue;
    const userText = extractText(first.content);
    const inbound =
      kind === MEMORY_INBOUND_KIND && parsed.data && typeof parsed.data === "object"
        ? (parsed.data as MemoryInbound)
        : undefined;
    out.push({ conversationId: row.conversationId, kind, at, userText, inbound });
  }
  return out;
}

function readVectorsFile(vectorsPath: string | undefined): {
  fileExists: boolean;
  modelId?: string;
  validItems: Set<string>;
  totalCachedItems: number;
  legacyPersonKeys: number;
} {
  if (!vectorsPath || !existsSync(vectorsPath)) {
    return { fileExists: false, validItems: new Set(), totalCachedItems: 0, legacyPersonKeys: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
      version?: unknown;
      modelId?: unknown;
      dimensions?: unknown;
      items?: unknown;
    };
    const rawItems = parsed?.items && typeof parsed.items === "object" ? (parsed.items as Record<string, unknown>) : {};
    const rawKeys = Object.keys(rawItems);
    const legacyPersonKeys = rawKeys.filter((k) => k.startsWith("person:")).length;
    const validItems = new Set<string>();
    const dims = typeof parsed?.dimensions === "number" && Number.isInteger(parsed.dimensions) && parsed.dimensions > 0
      ? parsed.dimensions
      : 0;
    if (parsed?.version === 1 && dims > 0) {
      for (const [k, v] of Object.entries(rawItems)) {
        if (k.startsWith("person:")) continue;
        if (Array.isArray(v) && v.length === dims && v.every((n) => typeof n === "number" && Number.isFinite(n))) {
          validItems.add(k);
        }
      }
    }
    return {
      fileExists: true,
      ...(typeof parsed?.modelId === "string" ? { modelId: parsed.modelId } : {}),
      validItems,
      totalCachedItems: rawKeys.length,
      legacyPersonKeys,
    };
  } catch {
    return { fileExists: true, validItems: new Set(), totalCachedItems: 0, legacyPersonKeys: 0 };
  }
}

/**
 * 离线回放专用的 legacy 规则近似召回（零网络请求）。
 *
 * 线上 `recallDynamicMemoryHint` 已切纯向量模式（无 embedder / 向量未就绪即静默 undefined），
 * 离线报表无 embedder 可用，故显式走 `selectRuleDynamicMemory` 规则近似，
 * 仅用于量化同页冷却去重与 ambient 预算收益，绝不代表线上召回口径。
 */
/** 召回正文长度（不含 header）：去标签化后召回渲染为单行 `header + 条目；条目`，按行切分会把正文算成 0。 */
function recallBodyChars(hint: string | undefined, header: string): number {
  if (!hint) return 0;
  if (header.length > 0 && hint.startsWith(header)) return hint.slice(header.length).length;
  return hint.split("\n").slice(1).join("\n").length;
}

function replayRuleMemoryHint(
  state: MemoryState,
  scope: RoundScope,
  messages: Record<string, string>,
  cooldown?: MemoryRecallCooldown,
): string | undefined {
  const currentTurn = cooldown ? cooldown.nextTurn() : 0;
  const isCooling = cooldown ? (key: string) => cooldown.isCooling(key, currentTurn) : undefined;
  const selection = selectRuleDynamicMemory(state, scope, isCooling ? { isCooling } : undefined);
  const rendered = renderDynamicSelectionWithKeys(selection, messages, MEMORY_CAPS.dynamicRenderChars);
  if (!rendered) return undefined;
  if (cooldown) cooldown.markEmitted(rendered.emittedKeys, currentTurn);
  return rendered.text;
}

export async function buildMemoryReport(options: MemoryReportOptions): Promise<MemoryReport> {
  const days = clampDays(options.days);
  const nowMs = options.now ?? Date.now();
  const cooldownTurns = options.cooldownTurns ?? DEFAULT_MEMORY_COOLDOWN_TURNS;
  const win = buildDayWindow(nowMs, days);

  const db = openFishDbReadOnly(options.fishDbPath);
  let entries: ParsedEntryRow[];
  let chatsDoc: ChatsState | undefined;
  let pubDocs: { key: string; value: MemoryState }[];
  let privDocs: { key: string; value: MemoryState }[];
  try {
    entries = readWindowEntries(db, win.sinceMs, win.daySet);
    chatsDoc = querySessionDocs(db, "fish.chats", 0)[0]?.value as ChatsState | undefined;
    pubDocs = querySessionDocs(db, "fish.memory", 1) as { key: string; value: MemoryState }[];
    privDocs = querySessionDocs(db, "fish.memory.private", 1) as { key: string; value: MemoryState }[];
  } finally {
    db.close();
  }

  // 1. 线上观测统计
  const loreHeader = (options.messages["memory_lore_header"] ?? "").trim();
  const cardsHeader = (options.messages["memory_cards_header"] ?? "").trim();

  let answerRounds = 0;
  let ambientRounds = 0;
  let recalledRounds = 0;
  let totalRecallChars = 0;
  let maxChars = 0;
  let nearCapRounds = 0;
  let totalInjectedLines = 0;
  let adjacentDuplicateLines = 0;
  const sections = {
    lore: { rounds: 0, lines: 0 },
    cards: { rounds: 0, lines: 0 },
  };
  const lineCounts = new Map<string, number>();
  const prevLinesByConv = new Map<number, Set<string>>();

  // 预先解析 ChatsDoc：排除 worker:* 与私聊（qq:private:* / wechat:private:* 等），
  // 两者不参与长期记忆，既不计入 observed 命中率也不参与 replay 回放。
  const excludedConvIds = new Set<number>();
  const convMeta = new Map<number, { memoryKey: string; chatKey: string }>();
  for (const [mappingKey, convId] of Object.entries(chatsDoc?.chats ?? {})) {
    if (typeof convId !== "number") continue;
    const chatKey = baseChatKeyOf(mappingKey);
    if (mappingKey.startsWith("worker:") || isPrivateChatKey(chatKey)) {
      excludedConvIds.add(convId);
      continue;
    }
    convMeta.set(convId, {
      memoryKey: memoryKeyOf(mappingKey),
      chatKey,
    });
  }

  for (const entry of entries) {
    if (excludedConvIds.has(entry.conversationId)) continue;
    const isAmbient = entry.kind === MEMORY_ENGAGE_KIND;
    if (isAmbient) ambientRounds += 1;
    else answerRounds += 1;

    const block = extractRecallBlock(entry.userText);
    if (!block) {
      prevLinesByConv.delete(entry.conversationId);
      continue;
    }

    recalledRounds += 1;
    const bodyLines = block.split("\n").slice(1);
    const bodyLen = bodyLines.join("\n").length;
    totalRecallChars += bodyLen;
    if (bodyLen > maxChars) maxChars = bodyLen;
    if (bodyLen >= (isAmbient ? AMBIENT_NEAR_CAP_CHARS : ANSWER_NEAR_CAP_CHARS)) {
      nearCapRounds += 1;
    }

    type SecKey = keyof typeof sections;
    let activeSec: SecKey | undefined;
    const hitSecs = new Set<SecKey>();
    const currentLines = new Set<string>();
    const prevLines = prevLinesByConv.get(entry.conversationId);

    for (const rawLine of bodyLines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (loreHeader && line === loreHeader) { activeSec = "lore"; continue; }
      if (cardsHeader && line === cardsHeader) { activeSec = "cards"; continue; }
      if (!line.startsWith("- ")) { activeSec = undefined; continue; }

      totalInjectedLines += 1;
      currentLines.add(line);
      lineCounts.set(line, (lineCounts.get(line) ?? 0) + 1);
      if (prevLines?.has(line)) adjacentDuplicateLines += 1;
      if (activeSec) {
        sections[activeSec].lines += 1;
        hitSecs.add(activeSec);
      }
    }
    for (const sec of hitSecs) sections[sec].rounds += 1;
    prevLinesByConv.set(entry.conversationId, currentLines);
  }

  const totalRounds = answerRounds + ambientRounds;
  const topInjectedLines = [...lineCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([line, count]) => ({ line, count }));

  // 2. 记忆库与向量缓存健康度
  const pubMap = new Map<string, MemoryState>(pubDocs.map((d) => [d.key, d.value]));
  const privMap = new Map<string, MemoryState>(privDocs.map((d) => [d.key, d.value]));
  const allDocs = [...pubDocs.map((d) => d.value), ...privDocs.map((d) => d.value)];
  const loreContentKeys = new Set<string>();
  const cardContentKeys = new Set<string>();
  let totalPeople = 0;
  let totalLore = 0;
  let totalCards = 0;
  for (const doc of allDocs) {
    totalPeople += Object.keys(doc.people ?? {}).length;
    totalLore += (doc.lore ?? []).length;
    totalCards += (doc.cards ?? []).length;
    for (const item of doc.lore ?? []) {
      const t = buildLoreEmbedText(item);
      if (t) loreContentKeys.add(memoryContentKey("lore", t));
    }
    for (const card of doc.cards ?? []) {
      const t = buildCardEmbedText(card);
      if (t) cardContentKeys.add(memoryContentKey("card", t));
    }
  }

  const vecFile = readVectorsFile(options.vectorsPath);
  let loreCovered = 0;
  for (const key of loreContentKeys) {
    if (vecFile.validItems.has(key)) loreCovered += 1;
  }
  let cardCovered = 0;
  for (const key of cardContentKeys) {
    if (vecFile.validItems.has(key)) cardCovered += 1;
  }

  // 3. 离线单锚点规则 + 冷却近似回放（零网络请求，复用上方已排除 worker/私聊的 convMeta）
  const cooldownByConv = new Map<number, MemoryRecallCooldown>();
  let replayRounds = 0;
  let withoutRounds = 0;
  let withoutChars = 0;
  let withRounds = 0;
  let withChars = 0;
  let cooldownSkippedRounds = 0;
  let tailTrimmedRounds = 0;

  for (const entry of entries) {
    if (!entry.inbound) continue;
    const meta = convMeta.get(entry.conversationId);
    if (!meta) continue;
    const pub = pubMap.get(meta.memoryKey);
    const priv = privMap.get(privateMemoryKeyOf(meta.memoryKey, meta.chatKey));
    if (!pub && !priv) continue;
    const merged = mergeMemoryStates(pub, priv);
    const platform = platformOfChatKey(meta.chatKey) ?? "qq";
    const scope = {
      speakers: [{ subject: formatSubjectId(platform, entry.inbound.userId), name: entry.inbound.nickname }],
      text: entry.inbound.text,
      semanticText: buildSemanticRecallQuery([entry.inbound.text]),
    };

    replayRounds += 1;
    const rawHint = replayRuleMemoryHint(merged, scope, options.messages);
    const rawBodyLen = recallBodyChars(rawHint, options.messages["memory_recall_header"] ?? "");
    if (rawHint) {
      withoutRounds += 1;
      withoutChars += rawBodyLen;
      if (rawBodyLen >= ANSWER_NEAR_CAP_CHARS) tailTrimmedRounds += 1;
    }

    let cd = cooldownByConv.get(entry.conversationId);
    if (!cd) {
      cd = new MemoryRecallCooldown(cooldownTurns);
      cooldownByConv.set(entry.conversationId, cd);
    }
    const cooledHint = replayRuleMemoryHint(merged, scope, options.messages, cd);
    const cooledBodyLen = recallBodyChars(cooledHint, options.messages["memory_recall_header"] ?? "");
    if (cooledHint) {
      withRounds += 1;
      withChars += cooledBodyLen;
    } else if (rawHint) {
      cooldownSkippedRounds += 1;
    }
  }

  return {
    generatedAt: nowMs,
    days,
    window: { fromDay: win.fromDay, toDay: win.toDay, sinceMs: win.sinceMs },
    paths: {
      fishDb: options.fishDbPath,
      ...(options.vectorsPath ? { vectors: options.vectorsPath } : {}),
    },
    observed: {
      totalRounds,
      answerRounds,
      ambientRounds,
      recalledRounds,
      recallRate: totalRounds > 0 ? recalledRounds / totalRounds : 0,
      avgChars: recalledRounds > 0 ? Math.round(totalRecallChars / recalledRounds) : 0,
      maxChars,
      nearCapRounds,
      totalInjectedLines,
      adjacentDuplicateLines,
      sections,
      topInjectedLines,
    },
    library: {
      publicPersonas: pubDocs.length,
      privateDocs: privDocs.length,
      people: totalPeople,
      lore: totalLore,
      cards: totalCards,
      vectors: {
        fileExists: vecFile.fileExists,
        ...(vecFile.modelId ? { modelId: vecFile.modelId } : {}),
        totalCachedItems: vecFile.totalCachedItems,
        loreCovered,
        loreTotal: loreContentKeys.size,
        cardCovered,
        cardTotal: cardContentKeys.size,
        legacyPersonKeys: vecFile.legacyPersonKeys,
      },
    },
    replay: {
      approximate: true,
      cooldownTurns,
      totalRounds: replayRounds,
      withoutCooldown: { recalledRounds: withoutRounds, totalChars: withoutChars },
      withCooldown: { recalledRounds: withRounds, totalChars: withChars },
      cooldownSkippedRounds,
      savedChars: Math.max(0, withoutChars - withChars),
      tailTrimmedRounds,
    },
  };
}

function pct(num: number, den: number): string {
  if (den <= 0) return "0.0%";
  return `${((num / den) * 100).toFixed(1)}%`;
}

export function formatMemoryReport(report: MemoryReport): string {
  const { observed, library, replay } = report;
  const lines: string[] = [
    `# 长期记忆召回观测报表（${report.window.fromDay} ~ ${report.window.toDay}，近 ${report.days} 天）`,
    "",
    "## 1. 线上已注入观测（fish.db 只读）",
    `- 总轮次：${observed.totalRounds}（answer=${observed.answerRounds}，ambient=${observed.ambientRounds}）`,
    `- 命中 ${MEMORY_RECALL_PREFIX}：${observed.recalledRounds} 轮（${pct(observed.recalledRounds, observed.totalRounds)}）`,
    `- 注入字数：均值 ${observed.avgChars} 字 / 最大 ${observed.maxChars} 字 / 近预算上限 ${observed.nearCapRounds} 轮`,
    `- 相邻轮次重复行：${observed.adjacentDuplicateLines} / ${observed.totalInjectedLines}（${pct(observed.adjacentDuplicateLines, observed.totalInjectedLines)}）`,
    `- 子块命中：说法 ${observed.sections.lore.rounds} 轮(${observed.sections.lore.lines}行) | 卡片 ${observed.sections.cards.rounds} 轮(${observed.sections.cards.lines}行)`,
  ];
  if (observed.topInjectedLines.length > 0) {
    lines.push("- 高频注入条目（Top 10）：");
    for (const item of observed.topInjectedLines) {
      lines.push(`  - ×${item.count}  ${item.line}`);
    }
  }

  lines.push(
    "",
    "## 2. 记忆库与向量缓存健康度",
    `- 文档分布：公共人格 ${library.publicPersonas} 份 / 私有会话 ${library.privateDocs} 份`,
    `- 条目总量：人物 ${library.people} / 说法 ${library.lore} / 卡片 ${library.cards}`,
    `- 向量缓存：${library.vectors.fileExists ? `已加载（model=${library.vectors.modelId ?? "未知"}，共 ${library.vectors.totalCachedItems} 键）` : "未生成"}`,
    `  - lore 覆盖：${library.vectors.loreCovered}/${library.vectors.loreTotal}（${pct(library.vectors.loreCovered, library.vectors.loreTotal)}）`,
    `  - card 覆盖：${library.vectors.cardCovered}/${library.vectors.cardTotal}（${pct(library.vectors.cardCovered, library.vectors.cardTotal)}）`,
    `  - 遗留 person: 键：${library.vectors.legacyPersonKeys}`,
    "",
    `## 3. 离线纯规则近似回放（单锚点，不含向量补位，冷却=${replay.cooldownTurns} 轮）`,
    `- 可回放入站轮次：${replay.totalRounds}`,
    `- 无冷却：命中 ${replay.withoutCooldown.recalledRounds} 轮，总计 ${replay.withoutCooldown.totalChars} 字（近上限 ${replay.tailTrimmedRounds} 轮）`,
    `- 启用冷却：命中 ${replay.withCooldown.recalledRounds} 轮，总计 ${replay.withCooldown.totalChars} 字`,
    `- 冷却净收益：跳过整轮 ${replay.cooldownSkippedRounds} 次，节省 ${replay.savedChars} 字（${pct(replay.savedChars, replay.withoutCooldown.totalChars)}）`,
  );
  return lines.join("\n");
}
