/**
 * 同源初始会话 Prompt 观测 · 端到端校准。
 *
 * 从 fish.db 只读捞回真实落盘 prompt（db.ts），用 DB 真实状态走同源重建（inspect.ts），
 * 逐 section 与工具集做精确 diff，产出 match / drift 判定与 firstDiff 定位。
 */
import { isPrivateChatKey } from "../../channel/address.ts";
import { isStyleGuardModel, isUncensoredModel, type EngagementMode } from "../../fish-config.ts";
import { MEMORY_SNAPSHOT_SCHEMA } from "../../store.ts";
import { extractDurablePromptFromDb, readDbInspectFixtures } from "./db.ts";
import { inspectInitialSessionPrompt, sha256Short } from "./inspect.ts";
import type {
  CalibrationSectionDiff,
  InspectChatKind,
  InspectStage,
  PromptCalibrationOptions,
  PromptCalibrationReport,
} from "./types.ts";

function truncateLine(line: string, max = 120): string {
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

function findFirstLineDiff(
  dbText: string,
  reconstructedText: string,
): { line: number; dbLine: string; reconstructedLine: string } | undefined {
  const dbLines = dbText.split("\n");
  const recLines = reconstructedText.split("\n");
  const maxLen = Math.max(dbLines.length, recLines.length);
  for (let i = 0; i < maxLen; i++) {
    const a = dbLines[i] ?? "";
    const b = recLines[i] ?? "";
    if (a !== b) {
      return {
        line: i + 1,
        dbLine: truncateLine(a),
        reconstructedLine: truncateLine(b),
      };
    }
  }
  return undefined;
}

/**
 * 端到端校准：从 fish.db 只读捞回真实落盘 prompt，并用 DB 真实状态走同源重建，逐 section 与工具集做精确 diff。
 */
export async function calibratePromptFromDb(
  options: PromptCalibrationOptions,
): Promise<PromptCalibrationReport> {
  const notes: string[] = [];
  const selector = {
    ...(options.chatKey ? { chatKey: options.chatKey } : {}),
    ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    ...(options.persona ? { persona: options.persona } : {}),
  };

  const extracted = extractDurablePromptFromDb(options.dbPath, selector);
  notes.push(...extracted.warnings);

  if (!extracted.found) {
    return {
      status: "conversation_not_found",
      dbPath: options.dbPath,
      selector,
      db: extracted,
      notes,
    };
  }

  if (!extracted.current || !extracted.baseline || extracted.systemEntryCount === 0) {
    notes.push("目标会话当前页不存在 pi.system entry，无法提取落盘头部 prompt。");
    return {
      status: "no_system_entry",
      dbPath: options.dbPath,
      selector,
      db: extracted,
      notes,
    };
  }

  const fixtures = readDbInspectFixtures(
    options.dbPath,
    extracted.chatKey ?? "",
    extracted.persona,
    extracted.conversationId,
  );
  for (const w of fixtures.warnings) {
    if (!notes.includes(w)) notes.push(w);
  }

  if (extracted.hasLegacyGroupProfileEntry) {
    notes.push("DB 当前页包含旧版遗留 fish.group-profile entry（已迁为 group_profile section）。");
  }

  let kind: InspectChatKind;
  if (extracted.chatKey) {
    kind = isPrivateChatKey(extracted.chatKey) ? "private" : "group";
  } else {
    kind = "root";
    notes.push("fish.chats 中未查到该 conversationId 对应的 chatKey，按 root 会话重建。");
  }

  const stage: InspectStage = extracted.headMarkerKind ? "compacted" : "fresh";

  let uncensored: boolean;
  if (options.uncensored !== undefined) {
    uncensored = options.uncensored;
  } else if (fixtures.agentModel?.provider && options.uncensoredModels && options.uncensoredModels.length > 0) {
    uncensored = isUncensoredModel(
      options.uncensoredModels,
      fixtures.agentModel.provider,
      fixtures.agentModel.modelId,
    );
    notes.push(
      `由 DB AgentDoc(${fixtures.agentModel.provider}/${fixtures.agentModel.modelId}) 与 uncensoredModels 推断 conduct=${uncensored ? "uncensored" : "standard"}。`,
    );
  } else {
    uncensored = false;
  }

  let styleGuard: boolean;
  if (options.styleGuard !== undefined) {
    styleGuard = options.styleGuard;
  } else if (fixtures.agentModel?.provider && options.styleGuardModels && options.styleGuardModels.length > 0) {
    styleGuard = isStyleGuardModel(
      options.styleGuardModels,
      fixtures.agentModel.provider,
      fixtures.agentModel.modelId,
    );
  } else {
    styleGuard = false;
  }

  let engageMode: EngagementMode;
  if (options.engageMode) {
    engageMode = options.engageMode;
  } else {
    engageMode = kind === "group" ? "free" : "legacy";
    if (kind === "group") {
      notes.push("未显式指定 --engage，默认假设 engageMode=free。");
    }
  }

  let memorySnapshotOpt: { schema: number; text: string } | null = null;
  if (fixtures.memorySnapshot) {
    if (fixtures.memorySnapshot.schema === MEMORY_SNAPSHOT_SCHEMA) {
      memorySnapshotOpt = {
        schema: fixtures.memorySnapshot.schema,
        text: fixtures.memorySnapshot.text,
      };
    } else {
      notes.push(
        `DB MemorySnapshotDoc schema=${fixtures.memorySnapshot.schema} 与当前代码 MEMORY_SNAPSHOT_SCHEMA=${MEMORY_SNAPSHOT_SCHEMA} 不一致，重建时按空快照处理。`,
      );
    }
  }

  const reconstructed = await inspectInitialSessionPrompt({
    ...(extracted.chatKey ? { chatKey: extracted.chatKey } : {}),
    kind,
    persona: extracted.persona ?? fixtures.persona,
    engageMode,
    uncensored,
    styleGuard,
    stage,
    ...(options.master !== undefined ? { master: options.master } : {}),
    ...(options.promptRoot ? { promptRoot: options.promptRoot } : {}),
    ...(options.includeRemind !== undefined ? { includeRemind: options.includeRemind } : {}),
    groupProfileText: fixtures.groupProfileText ?? null,
    memorySnapshot: memorySnapshotOpt,
    watched: fixtures.watched,
  });

  const dbCurrent = extracted.current;
  const dbBaseline = extracted.baseline;
  const recCollapsed = reconstructed.collapsed;

  const systemPromptExactMatch = dbCurrent.systemPrompt === recCollapsed.systemPrompt;
  const totalCharsDelta = recCollapsed.totalChars - dbCurrent.totalChars;
  const leadingContentDelta = recCollapsed.leadingContent.chars - dbCurrent.leadingContent.chars;

  const dbSectionKeys = dbCurrent.sections.map((s) => s.key);
  const recSectionKeys = recCollapsed.sections.map((s) => s.key);
  const sectionOrderMatch =
    dbSectionKeys.length === recSectionKeys.length &&
    dbSectionKeys.every((k, i) => k === recSectionKeys[i]);

  const dbSectionMap = new Map(dbCurrent.sections.map((s) => [s.key, s]));
  const recSectionMap = new Map(recCollapsed.sections.map((s) => [s.key, s]));

  const mergedKeys: string[] = [];
  for (const k of dbSectionKeys) {
    if (!mergedKeys.includes(k)) mergedKeys.push(k);
  }
  for (const k of recSectionKeys) {
    if (!mergedKeys.includes(k)) mergedKeys.push(k);
  }

  const sectionsDiff: CalibrationSectionDiff[] = mergedKeys.map((key) => {
    const dbSec = dbSectionMap.get(key);
    const recSec = recSectionMap.get(key);

    if (dbSec && !recSec) {
      return {
        key,
        status: "only_in_db",
        dbChars: dbSec.chars,
        reconstructedChars: 0,
        charsDelta: -dbSec.chars,
        dbHash: dbSec.sha256,
        reconstructedHash: null,
        dbTagged: dbSec.tagged,
        reconstructedTagged: null,
      };
    }
    if (!dbSec && recSec) {
      return {
        key,
        status: "added_in_code",
        dbChars: 0,
        reconstructedChars: recSec.chars,
        charsDelta: recSec.chars,
        dbHash: null,
        reconstructedHash: sha256Short(recSec.text),
        dbTagged: null,
        reconstructedTagged: recSec.tagged,
      };
    }

    const recHash = sha256Short(recSec!.text);
    const isSame = dbSec!.text === recSec!.text && dbSec!.tagged === recSec!.tagged;
    const firstDiff = isSame ? undefined : findFirstLineDiff(dbSec!.text, recSec!.text);

    return {
      key,
      status: isSame ? "match" : "changed",
      dbChars: dbSec!.chars,
      reconstructedChars: recSec!.chars,
      charsDelta: recSec!.chars - dbSec!.chars,
      dbHash: dbSec!.sha256,
      reconstructedHash: recHash,
      dbTagged: dbSec!.tagged,
      reconstructedTagged: recSec!.tagged,
      ...(firstDiff ? { firstDiff } : {}),
    };
  });

  const baselineDbTools = dbBaseline.tools.names;
  const currentDbTools = dbCurrent.tools.names;
  const reconstructedTools = reconstructed.tools.eager.map((t) => t.name);

  const baselineSet = new Set(baselineDbTools);
  const reconstructedSet = new Set(reconstructedTools);

  const addedInCode = reconstructedTools.filter((name) => !baselineSet.has(name));
  const removedInCode = baselineDbTools.filter((name) => !reconstructedSet.has(name));
  const dynamicallyLoadedInSession = currentDbTools.filter((name) => !baselineSet.has(name));

  const status =
    systemPromptExactMatch && addedInCode.length === 0 && removedInCode.length === 0
      ? "match"
      : "drift";

  return {
    status,
    dbPath: options.dbPath,
    selector,
    db: extracted,
    reconstructed,
    diff: {
      systemPromptExactMatch,
      totalCharsDelta,
      leadingContentDelta,
      sectionOrderMatch,
      sections: sectionsDiff,
      tools: {
        baselineDbTools,
        currentDbTools,
        reconstructedTools,
        addedInCode,
        removedInCode,
        dynamicallyLoadedInSession,
      },
    },
    notes,
  };
}
