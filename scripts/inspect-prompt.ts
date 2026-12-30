/**
 * 同源初始会话 Prompt 观测 CLI（零网络、零落盘、不碰活鱼进程）。
 *
 *   npm run prompt:inspect
 *   npm run prompt:inspect -- --matrix [--all-personas]
 *   npm run prompt:inspect -- --kind private --json
 *   npm run prompt:inspect -- --from-db --chat qq:group:123456
 */
import { join } from "node:path";
import { DATA_HOME, PROMPT_ROOT, AGENTS_ROOT } from "../src/paths.ts";
import { engageModeOf } from "../src/channel/engage-mode.ts";
import {
  calibratePromptFromDb,
  defaultMemoryFixture,
  defaultWatchedFixture,
  inspectInitialSessionPrompt,
  inspectPromptMatrix,
  listDbConversations,
  readDbInspectFixtures,
  type DbConversationListResult,
  type InspectChatKind,
  type InspectRoundKind,
  type InspectStage,
  type PromptCalibrationReport,
  type PromptInspectOptions,
  type PromptInspectReport,
  type PromptMatrixRow,
} from "../src/fish/prompt-inspect.ts";
import { isStyleGuardModel, isUncensoredModel, loadFishConfig, type EngagementMode } from "../src/fish-config.ts";
import { MEMORY_SNAPSHOT_SCHEMA } from "../src/store.ts";

const HELP = `用法：npm run prompt:inspect -- [选项]

选项：
  -h, --help                 显示本帮助
  --chat <chatKey>           指定会话键（如 qq:group:10001 或 qq:private:2928390812）
  --kind <group|private|root> 会话类型（默认按 --chat 推断或 group）
  --persona <名>             人格名（默认「默认」）
  --engage <free|legacy>     搭话模式（默认 free）
  --uncensored               启用群聊开放尺度标准（命中 uncensoredModels）
  --style-guard              启用弱模型拐杖（命中 styleGuardModels：anti_cliche + style_guard section）
  --stage <fresh|compacted>  冷启动或换页后（默认 fresh）
  --round <burst|shard|browse|private|custom> 首轮用户消息形态
  --with-profile             强制注入 GroupProfile（群聊 fresh 默认开启）
  --no-profile               关闭 GroupProfile 注入
  --with-watched             注入示例特别关注名单
  --with-memory              注入示例长期记忆（公共层）
  --with-memory-recall       触发真实 recallMemoryHint 并拼入 [记忆参考]
  --no-master                不传 master（测试无主人闸的工具面）
  --from-db                  只读从 fish.db 水合真实数据（需配合 --chat）
  --db <path>                指定只读 fish.db 路径（默认 ${join(DATA_HOME, "fish.db")}）
  --list-chats               只读列出 --db 中所有已登记/已存在的会话
  --calibrate                从 --db 捞回真实落盘 prompt 并与当前代码同源重建校准（需配合 --chat 或 --conv）
  --conv <id>                配合 --calibrate 按数字会话 ID 校准
  --matrix                   输出典型路由矩阵对比表
  --all-personas             配合 --matrix 展开所有人格对比
  --full                     输出完整 System Prompt 与首轮 User Message 全文
  --section <key>            仅展开指定 section 全文
  --json                     输出机器可读 JSON

路径基准：
  DATA_HOME=${DATA_HOME}
  PROMPT_ROOT=${PROMPT_ROOT}
  AGENTS_ROOT=${AGENTS_ROOT}
`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(HELP);
  process.exit(0);
}

const hasFlag = (flag: string): boolean => args.includes(flag);
const valueOf = (flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const json = hasFlag("--json");
const matrixMode = hasFlag("--matrix");
const allPersonas = hasFlag("--all-personas");
const full = hasFlag("--full");
const sectionFilter = valueOf("--section");
const fromDb = hasFlag("--from-db");
const listChats = hasFlag("--list-chats");
const calibrate = hasFlag("--calibrate");
const noMaster = hasFlag("--no-master");
const withProfile = hasFlag("--with-profile");
const noProfile = hasFlag("--no-profile");
const withWatched = hasFlag("--with-watched");
const withMemory = hasFlag("--with-memory");
const withMemoryRecall = hasFlag("--with-memory-recall");
const uncensored = hasFlag("--uncensored");
const styleGuard = hasFlag("--style-guard");

const rawDb = valueOf("--db");
const dbPath = rawDb ?? join(DATA_HOME, "fish.db");
const rawConv = valueOf("--conv");
const rawChat = valueOf("--chat");
const rawKind = valueOf("--kind") as InspectChatKind | undefined;
const rawPersona = valueOf("--persona");
const rawEngage = valueOf("--engage") as EngagementMode | undefined;
const rawStage = valueOf("--stage") as InspectStage | undefined;
const rawRound = valueOf("--round") as InspectRoundKind | undefined;

let convId: number | undefined;
if (rawConv !== undefined) {
  const parsed = Number(rawConv);
  if (!Number.isInteger(parsed) || parsed < 0) {
    console.error(`无效的 --conv：${rawConv}（必须是非负整数）`);
    process.exit(1);
  }
  convId = parsed;
}

if (rawKind && !["group", "private", "root"].includes(rawKind)) {
  console.error(`无效的 --kind：${rawKind}（仅支持 group | private | root）`);
  process.exit(1);
}
if (rawEngage && !["free", "legacy"].includes(rawEngage)) {
  console.error(`无效的 --engage：${rawEngage}（仅支持 free | legacy）`);
  process.exit(1);
}
if (rawStage && !["fresh", "compacted"].includes(rawStage)) {
  console.error(`无效的 --stage：${rawStage}（仅支持 fresh | compacted）`);
  process.exit(1);
}
if (rawRound && !["burst", "shard", "browse", "private", "custom"].includes(rawRound)) {
  console.error(`无效的 --round：${rawRound}（仅支持 burst | shard | browse | private | custom）`);
  process.exit(1);
}
if (withProfile && noProfile) {
  console.error("--with-profile 与 --no-profile 不能同时使用");
  process.exit(1);
}
if (fromDb && !rawChat) {
  console.error("--from-db 需要配合 --chat <chatKey> 使用");
  process.exit(1);
}
if (calibrate && !rawChat && convId === undefined) {
  console.error("--calibrate 需要配合 --chat <chatKey> 或 --conv <id> 使用");
  process.exit(1);
}

function formatMatrixTable(rows: readonly PromptMatrixRow[]): string {
  const lines: string[] = [];
  lines.push("=== 初始会话 Prompt 路由矩阵对比 ===");
  lines.push("");
  const header = [
    "路由".padEnd(28),
    "总字数".padStart(7),
    "~Tok".padStart(6),
    "前导".padStart(5),
    "段数".padStart(4),
    "Eager".padStart(5),
    "Def".padStart(3),
    "P0".padStart(3),
    "P1".padStart(3),
    "  告警",
  ].join(" ");
  lines.push(header);
  lines.push("-".repeat(100));
  for (const r of rows) {
    const privateOnly = r.privateOnlyTools.length > 0 ? `私聊专属:${r.privateOnlyTools.join(",")}` : "";
    lines.push(
      [
        r.label.padEnd(28),
        String(r.totalChars).padStart(7),
        String(r.approxTokens).padStart(6),
        String(r.leadingChars).padStart(5),
        String(r.sectionCount).padStart(4),
        String(r.eagerTools).padStart(5),
        String(r.deferredTools).padStart(3),
        String(r.p0Count).padStart(3),
        String(r.p1Count).padStart(3),
        `  ${[privateOnly, ...r.diagnosticCodes].filter(Boolean).join(", ") || "无"}`,
      ].join(" "),
    );
  }
  return lines.join("\n");
}

function formatSingleReport(report: PromptInspectReport): string {
  const lines: string[] = [];
  const { route, rawMessages, collapsed, tools, userMessage, diagnostics } = report;

  lines.push("=== 同源初始会话 Prompt 观测报告 ===");
  lines.push(
    `路由：kind=${route.kind} chatKey=${route.chatKey ?? "(root)"} persona=${route.effectivePersona} engage=${route.engageMode} conduct=${route.uncensored ? "uncensored" : "standard"} stage=${route.stage} round=${route.round} master=${route.hasMaster ? "on" : "off"}`,
  );
  lines.push(
    `汇总：systemPrompt=${collapsed.totalChars} 字（约 ${collapsed.approxTokens} tokens），前导 content=${collapsed.leadingContent.chars} 字（${collapsed.leadingContent.sharePct}%），sections=${collapsed.sections.length} 段`,
  );
  lines.push(
    `工具：eager=${tools.eager.length} 个（${tools.eagerTotalChars} 字），deferred=${tools.deferred.length} 个（全静态 eager 下必须为 0），privateOnly=${tools.privateOnlyTools.length} 个（${tools.privateOnlyTools.join(",") || "无"}），subagentInternal=${tools.subagentInternalPackages.length} 个（经 dispatch_* 间接触达）`,
  );
  lines.push(`首轮 User：round=${userMessage.round}，${userMessage.chars} 字`);

  lines.push("");
  lines.push("--- 原始送模消息序列 (rawMessages) ---");
  for (const m of rawMessages) {
    const kindTag = m.entryKind ? ` [${m.entryKind}]` : "";
    const secTag = m.sectionKeys.length > 0 ? ` sections=[${m.sectionKeys.join(",")}]` : "";
    const toolTag = m.toolsAddedNames.length > 0 ? ` toolsAdded=${m.toolsAddedNames.length}` : "";
    lines.push(`  #${m.index} ${m.role}${kindTag} chars=${m.contentChars}${secTag}${toolTag}`);
  }

  lines.push("");
  lines.push("--- Collapsed System 分段占比 ---");
  if (collapsed.leadingContent.chars > 0) {
    lines.push(
      `  (leading content / GroupProfile)  ${String(collapsed.leadingContent.chars).padStart(6)} 字  (${String(collapsed.leadingContent.sharePct).padStart(5)}%)`,
    );
  }
  for (const s of collapsed.sections) {
    const tagMark = s.tagged ? `<${s.key}>` : "(untagged)";
    lines.push(
      `  ${s.key.padEnd(16)} ${String(s.chars).padStart(6)} 字  (${String(s.sharePct).padStart(5)}%)  ${tagMark}`,
    );
  }

  lines.push("");
  lines.push("--- 结构与缓存诊断 (diagnostics) ---");
  if (diagnostics.length === 0) {
    lines.push("  无告警");
  } else {
    for (const d of diagnostics) {
      lines.push(`  [${d.severity}] ${d.code}: ${d.message}`);
    }
  }

  if (sectionFilter) {
    const target = collapsed.sections.find((s) => s.key === sectionFilter);
    lines.push("");
    lines.push(`--- Section 全文: ${sectionFilter} ---`);
    if (target) {
      lines.push(target.text);
    } else {
      lines.push(`（未找到 section "${sectionFilter}"，可用：${collapsed.sections.map((s) => s.key).join(", ")}）`);
    }
  }

  if (full) {
    lines.push("");
    lines.push("--- 完整 System Prompt ---");
    lines.push(collapsed.systemPrompt);
    lines.push("");
    lines.push("--- 首轮 User Message ---");
    lines.push(userMessage.text);
  }

  return lines.join("\n");
}

function formatChatList(res: DbConversationListResult): string {
  const lines: string[] = [];
  lines.push(`=== DB 会话清单（只读）：${res.dbPath} ===`);
  if (!res.found) {
    lines.push("未找到数据库文件。");
  }
  for (const w of res.warnings) {
    lines.push(`提示：${w}`);
  }
  if (res.conversations.length === 0) {
    lines.push("（无会话记录）");
    return lines.join("\n");
  }
  lines.push("");
  lines.push(
    [
      "ID".padStart(4),
      "类型".padEnd(8),
      "映射键".padEnd(32),
      "Entries".padStart(7),
      "Sys".padStart(4),
      "Head".padStart(5),
      "  模型",
    ].join(" "),
  );
  lines.push("-".repeat(92));
  for (const c of res.conversations) {
    const modelStr = c.agentModel ? `${c.agentModel.provider}/${c.agentModel.modelId}` : "-";
    lines.push(
      [
        String(c.conversationId).padStart(4),
        c.kind.padEnd(8),
        (c.mappingKey ?? "(unmapped)").padEnd(32),
        String(c.entryCount).padStart(7),
        String(c.systemEntryCount).padStart(4),
        (c.hasHeadMarker ? "yes" : "no").padStart(5),
        `  ${modelStr}`,
      ].join(" "),
    );
  }
  return lines.join("\n");
}

function formatCalibrationReport(report: PromptCalibrationReport): string {
  const lines: string[] = [];
  lines.push(`=== DB 真实 Prompt 校准报告（只读）===`);
  lines.push(`状态：${report.status}  DB：${report.dbPath}`);
  if (report.db) {
    lines.push(
      `会话：convId=${report.db.conversationId ?? "-"} chatKey=${report.db.chatKey ?? "(unmapped)"} persona=${report.db.persona ?? "-"} entries=${report.db.entryCount} sysEntries=${report.db.systemEntryCount} head=${report.db.headMarkerKind ?? "none"}`,
    );
  }

  if (report.status === "conversation_not_found" || report.status === "no_system_entry") {
    if (report.notes.length > 0) {
      lines.push("");
      lines.push("--- 说明 (notes) ---");
      for (const n of report.notes) lines.push(`  - ${n}`);
    }
    return lines.join("\n");
  }

  const dbCur = report.db!.current!;
  const rec = report.reconstructed!;
  const diff = report.diff!;

  lines.push(
    `DB 落盘态：total=${dbCur.totalChars} 字（~${dbCur.approxTokens} tok），leading=${dbCur.leadingContent.chars} 字，sections=${dbCur.sections.length} 段`,
  );
  lines.push(
    `同源重建态：total=${rec.collapsed.totalChars} 字（~${rec.collapsed.approxTokens} tok），leading=${rec.collapsed.leadingContent.chars} 字，sections=${rec.collapsed.sections.length} 段`,
  );
  lines.push(
    `比对结果：exactMatch=${diff.systemPromptExactMatch} totalDelta=${diff.totalCharsDelta >= 0 ? "+" : ""}${diff.totalCharsDelta} leadingDelta=${diff.leadingContentDelta >= 0 ? "+" : ""}${diff.leadingContentDelta} sectionOrderMatch=${diff.sectionOrderMatch}`,
  );

  lines.push("");
  lines.push("--- 逐 Section Diff ---");
  lines.push(
    [
      "Section".padEnd(18),
      "状态".padEnd(14),
      "DB字数".padStart(7),
      "重建字数".padStart(8),
      "差值".padStart(7),
      "  Hash (DB -> 重建)",
    ].join(" "),
  );
  lines.push("-".repeat(92));
  for (const s of diff.sections) {
    const deltaStr = `${s.charsDelta >= 0 ? "+" : ""}${s.charsDelta}`;
    lines.push(
      [
        s.key.padEnd(18),
        s.status.padEnd(14),
        String(s.dbChars).padStart(7),
        String(s.reconstructedChars).padStart(8),
        deltaStr.padStart(7),
        `  ${s.dbHash ?? "-"} -> ${s.reconstructedHash ?? "-"}`,
      ].join(" "),
    );
    if (s.firstDiff) {
      lines.push(`    首处差异 L${s.firstDiff.line}:`);
      lines.push(`      DB  : ${s.firstDiff.dbLine}`);
      lines.push(`      重建: ${s.firstDiff.reconstructedLine}`);
    }
  }

  lines.push("");
  lines.push("--- 工具集 Diff ---");
  lines.push(`  DB baseline (${diff.tools.baselineDbTools.length}): ${diff.tools.baselineDbTools.join(", ") || "无"}`);
  lines.push(`  同源重建 (${diff.tools.reconstructedTools.length}): ${diff.tools.reconstructedTools.join(", ") || "无"}`);
  lines.push(`  代码新增 (addedInCode): ${diff.tools.addedInCode.join(", ") || "无"}`);
  lines.push(`  代码移除 (removedInCode): ${diff.tools.removedInCode.join(", ") || "无"}`);
  lines.push(
    `  会话内动态加载 (dynamicallyLoadedInSession): ${diff.tools.dynamicallyLoadedInSession.join(", ") || "无"}`,
  );

  if (report.notes.length > 0) {
    lines.push("");
    lines.push("--- 说明 (notes) ---");
    for (const n of report.notes) lines.push(`  - ${n}`);
  }

  if (sectionFilter) {
    const dbSec = dbCur.sections.find((s) => s.key === sectionFilter);
    const recSec = rec.collapsed.sections.find((s) => s.key === sectionFilter);
    lines.push("");
    lines.push(`--- Section 对比全文: ${sectionFilter} ---`);
    lines.push("[DB 落盘]");
    lines.push(dbSec ? dbSec.text : "（DB 中无此 section）");
    lines.push("");
    lines.push("[同源重建]");
    lines.push(recSec ? recSec.text : "（重建中无此 section）");
  }

  if (full) {
    lines.push("");
    lines.push("--- DB 落盘完整 System Prompt ---");
    lines.push(dbCur.systemPrompt);
    lines.push("");
    lines.push("--- 同源重建完整 System Prompt ---");
    lines.push(rec.collapsed.systemPrompt);
  }

  return lines.join("\n");
}

if (listChats) {
  const res = listDbConversations(dbPath);
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(formatChatList(res));
  }
  process.exit(0);
}

if (calibrate) {
  const report = await calibratePromptFromDb({
    dbPath,
    ...(rawChat ? { chatKey: rawChat } : {}),
    ...(convId !== undefined ? { conversationId: convId } : {}),
    ...(rawPersona ? { persona: rawPersona } : {}),
    ...(rawEngage ? { engageMode: rawEngage } : {}),
    ...(uncensored
      ? { uncensored: true }
      : { uncensoredModels: loadFishConfig().config.uncensoredModels }),
    ...(styleGuard
      ? { styleGuard: true }
      : { styleGuardModels: loadFishConfig().config.styleGuardModels }),
    ...(noMaster ? { master: null } : {}),
    promptRoot: PROMPT_ROOT,
  });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCalibrationReport(report));
  }
  process.exit(0);
}

if (matrixMode) {
  const rows = await inspectPromptMatrix({
    allPersonas,
    promptRoot: PROMPT_ROOT,
    ...(noMaster ? { master: null } : {}),
  });
  if (json) {
    console.log(
      JSON.stringify(
        rows.map(({ report: _report, ...summary }) => summary),
        null,
        2,
      ),
    );
  } else {
    console.log(formatMatrixTable(rows));
  }
  process.exit(0);
}

const opts: PromptInspectOptions = {
  promptRoot: PROMPT_ROOT,
  ...(rawChat ? { chatKey: rawChat } : {}),
  ...(rawKind ? { kind: rawKind } : {}),
  ...(rawPersona ? { persona: rawPersona } : {}),
  ...(rawEngage ? { engageMode: rawEngage } : {}),
  ...(uncensored ? { uncensored: true } : {}),
  ...(styleGuard ? { styleGuard: true } : {}),
  ...(rawStage ? { stage: rawStage } : {}),
  ...(rawRound ? { round: rawRound } : {}),
  ...(noMaster ? { master: null } : {}),
  ...(noProfile ? { groupProfile: null } : {}),
  ...(withWatched ? { watched: defaultWatchedFixture() } : {}),
  ...(withMemory ? { memoryPublic: defaultMemoryFixture() } : {}),
  ...(withMemoryRecall ? { withMemoryRecall: true } : {}),
};

if (fromDb && rawChat) {
  const fixtures = readDbInspectFixtures(dbPath, rawChat, rawPersona);
  for (const w of fixtures.warnings) {
    console.error(`[prompt:inspect] 提示：${w}`);
  }
  if (!rawPersona) opts.persona = fixtures.persona;
  if (!noProfile && !withProfile) {
    opts.groupProfileText = fixtures.groupProfileText ?? null;
  }
  if (fixtures.memorySnapshot && fixtures.memorySnapshot.schema === MEMORY_SNAPSHOT_SCHEMA) {
    opts.memorySnapshot = {
      schema: fixtures.memorySnapshot.schema,
      text: fixtures.memorySnapshot.text,
    };
  }
  if (fixtures.memoryPublic) opts.memoryPublic = fixtures.memoryPublic;
  if (fixtures.memoryPrivate) opts.memoryPrivate = fixtures.memoryPrivate;
  if (fixtures.watched.length > 0) opts.watched = fixtures.watched;
  if (!uncensored && fixtures.agentModel?.provider) {
    const { config } = loadFishConfig();
    if (isUncensoredModel(config.uncensoredModels, fixtures.agentModel.provider, fixtures.agentModel.modelId)) {
      opts.uncensored = true;
    }
  }
  if (!styleGuard && fixtures.agentModel?.provider) {
    const { config } = loadFishConfig();
    if (isStyleGuardModel(config.styleGuardModels, fixtures.agentModel.provider, fixtures.agentModel.modelId)) {
      opts.styleGuard = true;
    }
  }
  if (!rawEngage) {
    const parseGroups = (raw: string | undefined): string[] =>
      (raw ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    opts.engageMode = engageModeOf(rawChat, {
      qq: parseGroups(process.env.GROUPS),
      wechat: parseGroups(process.env.WECHAT_GROUPS),
    });
  }
}

const report = await inspectInitialSessionPrompt(opts);
if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatSingleReport(report));
}
