/**
 * 同源初始会话 Prompt 观测 · fish.db 只读层。
 *
 * 继续复用 `src/records/fish-db-readonly.ts` 的只读打开与查询内核：水合夹具（ChatsDoc / MemoryDoc /
 * MemoryPrivateDoc / WatchDoc / GroupProfileDoc / MemorySnapshotDoc / AgentDoc）、列出会话摘要、
 * 重放 entries 表提取真实落盘的 baseline / current 两份头部 prompt 视图。绝不对 fish.db 执行任何写入。
 */
import { existsSync } from "node:fs";
import type { Message, Tool } from "@earendil-works/pi-ai/types";
import {
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import { isPrivateChatKey } from "../../channel/address.ts";
import { DEFAULT_PERSONA } from "../../harness.ts";
import type { MemoryState } from "../../memory/index.ts";
import { baseChatKeyOf, memoryKeyOf, privateMemoryKeyOf } from "../../memory/scope.ts";
import {
  dbHasTables,
  openFishDbReadOnly,
  queryAllConversationDocs,
  queryConversationDoc,
  querySessionDocs,
} from "../../records/fish-db-readonly.ts";
import type { ChatsState, WatchedPerson } from "../../store.ts";
import { estimateApproxTokens } from "./fixtures.ts";
import { pct, sha256Short, textFromContent } from "./inspect.ts";
import type {
  DbConversationListResult,
  DbConversationSummary,
  DbInspectFixtures,
  DurablePromptExtractResult,
  DurablePromptSectionInfo,
  DurablePromptToolInfo,
  DurablePromptView,
} from "./types.ts";

function reverseChatsMapping(
  chats: ChatsState | undefined,
): Map<number, { mappingKey: string; chatKey: string; persona: string }> {
  const map = new Map<number, { mappingKey: string; chatKey: string; persona: string }>();
  if (!chats?.chats) return map;
  for (const [mappingKey, id] of Object.entries(chats.chats)) {
    if (typeof id !== "number") continue;
    if (mappingKey.startsWith("worker:")) {
      map.set(id, { mappingKey, chatKey: mappingKey, persona: DEFAULT_PERSONA });
      continue;
    }
    const chatKey = baseChatKeyOf(mappingKey);
    const persona = memoryKeyOf(mappingKey);
    map.set(id, { mappingKey, chatKey, persona });
  }
  return map;
}

/**
 * 只读读取 var/fish.db（DatabaseSync { readOnly: true }），提取 ChatsDoc / MemoryDoc /
 * MemoryPrivateDoc / WatchDoc / GroupProfileDoc / MemorySnapshotDoc / AgentDoc，
 * 供 inspectInitialSessionPrompt 灌入 MemoryStorage。绝不对 fish.db 执行任何写入。
 */
export function readDbInspectFixtures(
  dbPath: string,
  chatKey: string,
  personaOverride?: string,
  conversationIdOverride?: number,
): DbInspectFixtures {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return {
      found: false,
      dbPath,
      chatKey,
      persona: personaOverride ?? DEFAULT_PERSONA,
      watched: [],
      warnings,
    };
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    if (!dbHasTables(db, ["documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 文档表：${dbPath}`);
      return {
        found: true,
        dbPath,
        chatKey,
        persona: personaOverride ?? DEFAULT_PERSONA,
        watched: [],
        warnings,
      };
    }

    const chatsRows = querySessionDocs(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const persona = personaOverride ?? (chatKey ? chats?.personas?.[chatKey] : undefined) ?? DEFAULT_PERSONA;
    const mappingKey = chatKey
      ? persona === DEFAULT_PERSONA
        ? chatKey
        : `${chatKey}#${persona}`
      : "";
    const conversationId =
      typeof conversationIdOverride === "number"
        ? conversationIdOverride
        : mappingKey
          ? chats?.chats?.[mappingKey]
          : undefined;

    const pubRows = querySessionDocs(db, "fish.memory", 1);
    const memoryPublic = pubRows.find((r) => r.key === persona)?.value as MemoryState | undefined;

    const privRows = querySessionDocs(db, "fish.memory.private", 1);
    const privKey = chatKey ? privateMemoryKeyOf(persona, chatKey) : "";
    const memoryPrivate = privKey
      ? (privRows.find((r) => r.key === privKey)?.value as MemoryState | undefined)
      : undefined;

    let watched: WatchedPerson[] = [];
    let groupProfileText: string | undefined;
    let memorySnapshot: DbInspectFixtures["memorySnapshot"];
    let agentModel: DbInspectFixtures["agentModel"];
    let agentExtensions: string[] | undefined;

    if (typeof conversationId === "number") {
      const watchDoc = queryConversationDoc(db, "fish.watch", conversationId) as { people?: WatchedPerson[] } | undefined;
      if (watchDoc) {
        watched = watchDoc.people ?? [];
      }
      const profileDoc = queryConversationDoc(db, "fish.group.profile", conversationId) as
        | { text?: string }
        | undefined;
      if (profileDoc?.text) groupProfileText = profileDoc.text;
      const snapDoc = queryConversationDoc(db, "fish.memory.snapshot", conversationId) as
        | {
            schema?: unknown;
            text?: unknown;
            sourceUpdatedAt?: unknown;
            refreshedAt?: unknown;
          }
        | undefined;
      if (snapDoc) {
        memorySnapshot = {
          schema: typeof snapDoc.schema === "number" ? snapDoc.schema : 0,
          text: typeof snapDoc.text === "string" ? snapDoc.text : "",
          ...(typeof snapDoc.sourceUpdatedAt === "number" ? { sourceUpdatedAt: snapDoc.sourceUpdatedAt } : {}),
          ...(typeof snapDoc.refreshedAt === "number" ? { refreshedAt: snapDoc.refreshedAt } : {}),
        };
      }
      const agentDoc = queryConversationDoc(db, "pi.agent", conversationId) as
        | {
            model?: { provider?: unknown; modelId?: unknown };
            extensions?: unknown;
          }
        | undefined;
      if (agentDoc) {
        if (
          agentDoc.model &&
          typeof agentDoc.model.provider === "string" &&
          typeof agentDoc.model.modelId === "string"
        ) {
          agentModel = { provider: agentDoc.model.provider, modelId: agentDoc.model.modelId };
        }
        if (Array.isArray(agentDoc.extensions)) {
          agentExtensions = agentDoc.extensions.filter((x): x is string => typeof x === "string");
        }
      }
    } else if (mappingKey) {
      warnings.push(`fish.chats 中未找到映射键 ${mappingKey}（将以空 watch 列表继续）`);
    }

    return {
      found: true,
      dbPath,
      chatKey,
      persona,
      ...(typeof conversationId === "number" ? { conversationId } : {}),
      ...(chats ? { chats } : {}),
      ...(groupProfileText ? { groupProfileText } : {}),
      ...(memorySnapshot ? { memorySnapshot } : {}),
      ...(agentModel ? { agentModel } : {}),
      ...(agentExtensions ? { agentExtensions } : {}),
      ...(memoryPublic ? { memoryPublic } : {}),
      ...(memoryPrivate ? { memoryPrivate } : {}),
      watched,
      warnings,
    };
  } finally {
    db.close();
  }
}

/**
 * 只读列出 fish.db 中所有已登记/已存在的会话摘要。
 */
export function listDbConversations(dbPath: string): DbConversationListResult {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return { found: false, dbPath, conversations: [], warnings };
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    if (!dbHasTables(db, ["conversations", "entries", "documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 核心表：${dbPath}`);
      return { found: true, dbPath, conversations: [], warnings };
    }

    const chatsRows = querySessionDocs(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const chatByConvId = reverseChatsMapping(chats);

    const convRows = db.prepare("SELECT id FROM conversations ORDER BY id ASC").all() as { id: number }[];
    const entryStatsRows = db
      .prepare(
        `SELECT
           conversation_id,
           COUNT(*) AS entry_count,
           SUM(CASE WHEN json_extract(record, '$.kind') = 'pi.system' THEN 1 ELSE 0 END) AS system_entry_count,
           MAX(CASE WHEN json_extract(record, '$.kind') = 'pi.system'
                    THEN COALESCE(json_extract(record, '$.timestamp'), json_extract(record, '$.model[0].timestamp'))
                    ELSE NULL END) AS latest_system_ts,
           MAX(CASE WHEN head IS NOT NULL THEN 1 ELSE 0 END) AS has_head_marker
         FROM entries
         GROUP BY conversation_id`,
      )
      .all() as {
      conversation_id: number;
      entry_count: number;
      system_entry_count: number;
      latest_system_ts: number | null;
      has_head_marker: number;
    }[];

    const entryStats = new Map<
      number,
      {
        entryCount: number;
        systemEntryCount: number;
        latestSystemTimestamp?: number;
        hasHeadMarker: boolean;
      }
    >();
    for (const row of entryStatsRows) {
      entryStats.set(row.conversation_id, {
        entryCount: Number(row.entry_count ?? 0),
        systemEntryCount: Number(row.system_entry_count ?? 0),
        ...(typeof row.latest_system_ts === "number" ? { latestSystemTimestamp: row.latest_system_ts } : {}),
        hasHeadMarker: Number(row.has_head_marker ?? 0) > 0,
      });
    }

    const agentRows = queryAllConversationDocs(db, "pi.agent");

    const agentModelByConvId = new Map<number, { provider: string; modelId: string }>();
    for (const row of agentRows) {
      const parsed = row.value as { model?: { provider?: unknown; modelId?: unknown } };
      if (
        parsed.model &&
        typeof parsed.model.provider === "string" &&
        typeof parsed.model.modelId === "string"
      ) {
        agentModelByConvId.set(row.ownerId, {
          provider: parsed.model.provider,
          modelId: parsed.model.modelId,
        });
      }
    }

    const allIds = new Set<number>();
    for (const r of convRows) allIds.add(r.id);
    for (const id of entryStats.keys()) allIds.add(id);
    for (const id of chatByConvId.keys()) allIds.add(id);

    const sortedIds = [...allIds].sort((a, b) => a - b);
    const conversations: DbConversationSummary[] = sortedIds.map((conversationId) => {
      const mapping = chatByConvId.get(conversationId);
      const stats = entryStats.get(conversationId) ?? {
        entryCount: 0,
        systemEntryCount: 0,
        hasHeadMarker: false,
      };
      const agentModel = agentModelByConvId.get(conversationId);

      let kind: DbConversationSummary["kind"] = "unknown";
      if (mapping) {
        if (mapping.mappingKey.startsWith("worker:")) {
          kind = "worker";
        } else {
          kind = isPrivateChatKey(mapping.chatKey) ? "private" : "group";
        }
      }

      return {
        conversationId,
        ...(mapping
          ? {
              mappingKey: mapping.mappingKey,
              chatKey: mapping.chatKey,
              persona: mapping.persona,
            }
          : {}),
        kind,
        entryCount: stats.entryCount,
        systemEntryCount: stats.systemEntryCount,
        ...(stats.latestSystemTimestamp !== undefined
          ? { latestSystemTimestamp: stats.latestSystemTimestamp }
          : {}),
        hasHeadMarker: stats.hasHeadMarker,
        ...(agentModel ? { agentModel } : {}),
      };
    });

    return { found: true, dbPath, conversations, warnings };
  } finally {
    db.close();
  }
}

interface DurableEntryRecord {
  id: number;
  kind?: string;
  head?: number;
  timestamp?: number;
  model?: Message[];
  edits?: {
    target: number;
    action: "omit" | "replace";
    messages?: Message[];
  }[];
}

const DURABLE_EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);

function durableContribute(
  entry: DurableEntryRecord,
  edit: { target: number; action: "omit" | "replace"; messages?: Message[] } | undefined,
): Message[] {
  if (edit?.action === "omit") return [];
  const contributed = edit?.action === "replace" ? (edit.messages ?? []) : (entry.model ?? []);
  return contributed.filter(
    (msg) =>
      msg.role !== "assistant" ||
      !DURABLE_EXCLUDED_STOP_REASONS.has((msg as { stopReason?: string }).stopReason ?? ""),
  );
}

function durableCarriesSystemMessage(entry: DurableEntryRecord): boolean {
  const isSystem = (m: Message) => m.role === "system";
  return (
    (entry.model?.some(isSystem) ?? false) ||
    (entry.edits?.some((edit) => edit.action === "replace" && (edit.messages?.some(isSystem) ?? false)) ?? false)
  );
}

function durableFindBaseline(
  head: DurableEntryRecord | undefined,
  entries: readonly DurableEntryRecord[],
): Message | null | undefined {
  for (const entry of entries) {
    if (head !== undefined && entry.id <= head.id) continue;
    if (entry.kind === "pi.system") {
      return entry.model?.find((m) => m.role === "system") ?? null;
    }
    if (head === undefined && durableCarriesSystemMessage(entry)) {
      return null;
    }
  }
  return undefined;
}

function durableLeadWithSystem(
  messages: readonly Message[],
  baseline: Message | null | undefined,
): Message[] {
  const index = messages.findIndex((m) => m.role === "system");
  if (index <= 0) return [...messages];
  const system = messages[index]!;
  if (system !== baseline && messages.slice(0, index).some((m) => m.role !== "user")) {
    return [...messages];
  }
  return [system, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

function replayDurableEntries(
  headEntry: DurableEntryRecord | undefined,
  range: readonly DurableEntryRecord[],
): { active: DurableEntryRecord[]; messages: Message[] } {
  const edits = new Map<number, { target: number; action: "omit" | "replace"; messages?: Message[] }>();
  for (const entry of range) {
    for (const edit of entry.edits ?? []) {
      edits.set(edit.target, edit);
    }
  }
  const active =
    headEntry === undefined
      ? [...range]
      : [headEntry, ...range.filter((e) => e.head === undefined)];
  const flatMessages = active.flatMap((entry) => durableContribute(entry, edits.get(entry.id)));
  const baseline = durableFindBaseline(headEntry, active);
  const messages = durableLeadWithSystem(flatMessages, baseline);
  return { active, messages };
}

function buildDurablePromptView(messages: readonly Message[], timestamp?: number): DurablePromptView {
  const systemPrompt = getCurrentSystemPrompt(messages);
  const currentSys = getCurrentSystemMessage(messages);
  const totalChars = systemPrompt.length;
  const approxTokens = estimateApproxTokens(systemPrompt);
  const leadingText = currentSys ? textFromContent(currentSys.content) : "";
  const leadingChars = leadingText.length;

  const sections: DurablePromptSectionInfo[] = [];
  if (currentSys?.sections) {
    for (const [key, val] of Object.entries(currentSys.sections)) {
      if (typeof val !== "string") continue;
      const tagged = systemPrompt.includes(`<${key}>`) && systemPrompt.includes(`</${key}>`);
      sections.push({
        key,
        chars: val.length,
        sharePct: pct(val.length, totalChars),
        tagged,
        sha256: sha256Short(val),
        text: val,
      });
    }
  }

  const toolsRaw: Tool[] = getCurrentTools(messages);
  const items: DurablePromptToolInfo[] = toolsRaw.map((tool) => {
    const descriptionChars = (tool.description ?? "").length;
    const schemaChars = JSON.stringify(tool.parameters ?? {}).length;
    return {
      name: tool.name,
      descriptionChars,
      schemaChars,
      totalChars: tool.name.length + descriptionChars + schemaChars,
    };
  });
  const toolsTotalChars = items.reduce((sum, t) => sum + t.totalChars, 0);

  return {
    systemPrompt,
    totalChars,
    approxTokens,
    leadingContent: {
      text: leadingText,
      chars: leadingChars,
      sharePct: pct(leadingChars, totalChars),
    },
    sections,
    tools: {
      names: items.map((t) => t.name),
      items,
      totalChars: toolsTotalChars,
    },
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/**
 * 只读从 fish.db 的 entries 表重放当前页上下文，提取 baseline 与 current 两份真实落盘头部 prompt 视图。
 */
export function extractDurablePromptFromDb(
  dbPath: string,
  selector: { chatKey?: string; conversationId?: number; persona?: string },
): DurablePromptExtractResult {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return {
      found: false,
      dbPath,
      entryCount: 0,
      systemEntryCount: 0,
      headMarkerKind: null,
      hasLegacyGroupProfileEntry: false,
      warnings,
    };
  }

  const db = openFishDbReadOnly(dbPath);
  try {
    if (!dbHasTables(db, ["conversations", "entries", "documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 核心表：${dbPath}`);
      return {
        found: false,
        dbPath,
        entryCount: 0,
        systemEntryCount: 0,
        headMarkerKind: null,
        hasLegacyGroupProfileEntry: false,
        warnings,
      };
    }

    const chatsRows = querySessionDocs(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const chatByConvId = reverseChatsMapping(chats);

    let conversationId = selector.conversationId;
    let chatKey = selector.chatKey;
    let persona = selector.persona;
    let mappingKey: string | undefined;

    if (typeof conversationId === "number") {
      const mapped = chatByConvId.get(conversationId);
      if (mapped) {
        mappingKey = mapped.mappingKey;
        if (!chatKey) chatKey = mapped.chatKey;
        if (!persona) persona = mapped.persona;
      }
      const convExists = db
        .prepare("SELECT 1 AS ok FROM conversations WHERE id = ? LIMIT 1")
        .get(conversationId) as { ok: number } | undefined;
      const entryExists = db
        .prepare("SELECT 1 AS ok FROM entries WHERE conversation_id = ? LIMIT 1")
        .get(conversationId) as { ok: number } | undefined;
      if (!convExists && !entryExists) {
        warnings.push(`数据库中未找到会话 ID：${conversationId}`);
        return {
          found: false,
          dbPath,
          conversationId,
          ...(chatKey ? { chatKey } : {}),
          ...(persona ? { persona } : {}),
          ...(mappingKey ? { mappingKey } : {}),
          entryCount: 0,
          systemEntryCount: 0,
          headMarkerKind: null,
          hasLegacyGroupProfileEntry: false,
          warnings,
        };
      }
    } else if (chatKey) {
      persona = persona ?? chats?.personas?.[chatKey] ?? DEFAULT_PERSONA;
      mappingKey = persona === DEFAULT_PERSONA ? chatKey : `${chatKey}#${persona}`;
      conversationId = chats?.chats?.[mappingKey];
      if (typeof conversationId !== "number") {
        warnings.push(`fish.chats 中未找到映射键：${mappingKey}`);
        return {
          found: false,
          dbPath,
          chatKey,
          persona,
          mappingKey,
          entryCount: 0,
          systemEntryCount: 0,
          headMarkerKind: null,
          hasLegacyGroupProfileEntry: false,
          warnings,
        };
      }
    } else {
      warnings.push("必须提供 chatKey 或 conversationId 之一");
      return {
        found: false,
        dbPath,
        entryCount: 0,
        systemEntryCount: 0,
        headMarkerKind: null,
        hasLegacyGroupProfileEntry: false,
        warnings,
      };
    }

    const headRow = db
      .prepare(
        `SELECT id, head, record
         FROM entries
         WHERE conversation_id = ? AND head IS NOT NULL
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(conversationId) as { id: number; head: number; record: string } | undefined;

    const headEntry: DurableEntryRecord | undefined = headRow
      ? (JSON.parse(headRow.record) as DurableEntryRecord)
      : undefined;

    const rangeRows = (
      headEntry && typeof headEntry.head === "number"
        ? db
            .prepare(
              `SELECT id, head, record
               FROM entries
               WHERE conversation_id = ? AND id >= ?
               ORDER BY id ASC`,
            )
            .all(conversationId, headEntry.head)
        : db
            .prepare(
              `SELECT id, head, record
               FROM entries
               WHERE conversation_id = ?
               ORDER BY id ASC`,
            )
            .all(conversationId)
    ) as { id: number; head: number | null; record: string }[];

    const range: DurableEntryRecord[] = rangeRows.map((row) => JSON.parse(row.record) as DurableEntryRecord);
    const { active, messages: currentMessages } = replayDurableEntries(headEntry, range);

    const systemEntries = active.filter((e) => e.kind === "pi.system");
    const systemEntryCount = systemEntries.length;
    const headMarkerKind = headEntry?.kind ?? null;
    const hasLegacyGroupProfileEntry = active.some((e) => e.kind === "fish.group-profile");

    let firstUserPreview: DurablePromptExtractResult["firstUserPreview"];
    for (const entry of active) {
      if (entry.kind === "pi.user") {
        const userMsg = entry.model?.find((m) => m.role === "user");
        const text = userMsg ? textFromContent((userMsg as { content?: unknown }).content) : "";
        firstUserPreview = {
          chars: text.length,
          hasRoundTimeHint: text.startsWith("[当前时间"),
        };
        break;
      }
    }

    if (systemEntryCount === 0) {
      return {
        found: true,
        dbPath,
        conversationId,
        ...(chatKey ? { chatKey } : {}),
        ...(persona ? { persona } : {}),
        ...(mappingKey ? { mappingKey } : {}),
        entryCount: active.length,
        systemEntryCount: 0,
        headMarkerKind,
        hasLegacyGroupProfileEntry,
        ...(firstUserPreview ? { firstUserPreview } : {}),
        warnings,
      };
    }

    const firstSystemAfterHead =
      active.find((e) => (headEntry === undefined || e.id > headEntry.id) && e.kind === "pi.system") ??
      systemEntries[0]!;
    const latestSystemEntry = systemEntries[systemEntries.length - 1]!;

    const baselineRange = range.filter((e) => e.id <= firstSystemAfterHead.id);
    const { messages: baselineMessages } = replayDurableEntries(headEntry, baselineRange);

    const tsOf = (entry: DurableEntryRecord): number | undefined => {
      if (typeof entry.timestamp === "number") return entry.timestamp;
      const m = entry.model?.[0] as { timestamp?: unknown } | undefined;
      return typeof m?.timestamp === "number" ? m.timestamp : undefined;
    };

    const baseline = buildDurablePromptView(baselineMessages, tsOf(firstSystemAfterHead));
    const current = buildDurablePromptView(currentMessages, tsOf(latestSystemEntry));

    return {
      found: true,
      dbPath,
      conversationId,
      ...(chatKey ? { chatKey } : {}),
      ...(persona ? { persona } : {}),
      ...(mappingKey ? { mappingKey } : {}),
      entryCount: active.length,
      systemEntryCount,
      headMarkerKind,
      hasLegacyGroupProfileEntry,
      ...(firstUserPreview ? { firstUserPreview } : {}),
      baseline,
      current,
      warnings,
    };
  } finally {
    db.close();
  }
}
