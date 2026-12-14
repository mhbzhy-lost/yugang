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
  defaultMemoryFixture,
  defaultWatchedFixture,
  inspectInitialSessionPrompt,
  inspectPromptMatrix,
  readDbInspectFixtures,
  type InspectChatKind,
  type InspectRoundKind,
  type InspectStage,
  type PromptInspectOptions,
  type PromptInspectReport,
  type PromptMatrixRow,
} from "../src/fish/prompt-inspect.ts";
import type { EngagementMode } from "../src/fish-config.ts";
import type { ProviderKind } from "../src/fish/scene-text.ts";

const HELP = `用法：npm run prompt:inspect -- [选项]

选项：
  -h, --help                 显示本帮助
  --chat <chatKey>           指定会话键（如 qq:group:10001 或 qq:private:2928390812）
  --kind <group|private|root> 会话类型（默认按 --chat 推断或 group）
  --persona <名>             人格名（默认「默认」）
  --engage <free|legacy>     搭话模式（默认 free）
  --provider-kind <cloud|local> 模型通道类型（默认 cloud）
  --stage <fresh|compacted>  冷启动或换页后（默认 fresh）
  --round <burst|shard|browse|private|custom> 首轮用户消息形态
  --with-profile             强制注入 GroupProfile（群聊 fresh 默认开启）
  --no-profile               关闭 GroupProfile 注入
  --with-watched             注入示例特别关注名单
  --with-memory              注入示例长期记忆（公共层）
  --with-memory-recall       触发真实 recallMemoryHint 并拼入 [记忆参考]
  --no-master                不传 master（测试无主人闸的工具面）
  --from-db                  只读从 var/fish.db 水合真实数据（需配合 --chat）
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
const noMaster = hasFlag("--no-master");
const withProfile = hasFlag("--with-profile");
const noProfile = hasFlag("--no-profile");
const withWatched = hasFlag("--with-watched");
const withMemory = hasFlag("--with-memory");
const withMemoryRecall = hasFlag("--with-memory-recall");

const rawChat = valueOf("--chat");
const rawKind = valueOf("--kind") as InspectChatKind | undefined;
const rawPersona = valueOf("--persona");
const rawEngage = valueOf("--engage") as EngagementMode | undefined;
const rawProviderKind = valueOf("--provider-kind") as ProviderKind | undefined;
const rawStage = valueOf("--stage") as InspectStage | undefined;
const rawRound = valueOf("--round") as InspectRoundKind | undefined;

if (rawKind && !["group", "private", "root"].includes(rawKind)) {
  console.error(`无效的 --kind：${rawKind}（仅支持 group | private | root）`);
  process.exit(1);
}
if (rawEngage && !["free", "legacy"].includes(rawEngage)) {
  console.error(`无效的 --engage：${rawEngage}（仅支持 free | legacy）`);
  process.exit(1);
}
if (rawProviderKind && !["cloud", "local"].includes(rawProviderKind)) {
  console.error(`无效的 --provider-kind：${rawProviderKind}（仅支持 cloud | local）`);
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
    "P0".padStart(3),
    "P1".padStart(3),
    "  告警",
  ].join(" ");
  lines.push(header);
  lines.push("-".repeat(100));
  for (const r of rows) {
    lines.push(
      [
        r.label.padEnd(28),
        String(r.totalChars).padStart(7),
        String(r.approxTokens).padStart(6),
        String(r.leadingChars).padStart(5),
        String(r.sectionCount).padStart(4),
        String(r.eagerTools).padStart(5),
        String(r.p0Count).padStart(3),
        String(r.p1Count).padStart(3),
        `  ${r.diagnosticCodes.join(", ") || "无"}`,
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
    `路由：kind=${route.kind} chatKey=${route.chatKey ?? "(root)"} persona=${route.effectivePersona} engage=${route.engageMode} providerKind=${route.providerKind} stage=${route.stage} round=${route.round} master=${route.hasMaster ? "on" : "off"}`,
  );
  lines.push(
    `汇总：systemPrompt=${collapsed.totalChars} 字（约 ${collapsed.approxTokens} tokens），前导 content=${collapsed.leadingContent.chars} 字（${collapsed.leadingContent.sharePct}%），sections=${collapsed.sections.length} 段`,
  );
  lines.push(
    `工具：eager=${tools.eager.length} 个（${tools.eagerTotalChars} 字），deferred=${tools.deferred.length} 个，masterOnly=${tools.masterOnlyTools.length} 个，disabled=${tools.disabledPackages.join(",") || "无"}`,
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
  ...(rawProviderKind ? { providerKind: rawProviderKind } : {}),
  ...(rawStage ? { stage: rawStage } : {}),
  ...(rawRound ? { round: rawRound } : {}),
  ...(noMaster ? { master: null } : {}),
  ...(noProfile ? { groupProfile: null } : {}),
  ...(withWatched ? { watched: defaultWatchedFixture() } : {}),
  ...(withMemory ? { memoryPublic: defaultMemoryFixture() } : {}),
  ...(withMemoryRecall ? { withMemoryRecall: true } : {}),
};

if (fromDb && rawChat) {
  const dbPath = join(DATA_HOME, "fish.db");
  const fixtures = readDbInspectFixtures(dbPath, rawChat, rawPersona);
  for (const w of fixtures.warnings) {
    console.error(`[prompt:inspect] 提示：${w}`);
  }
  if (!rawPersona) opts.persona = fixtures.persona;
  if (fixtures.memoryPublic) opts.memoryPublic = fixtures.memoryPublic;
  if (fixtures.memoryPrivate) opts.memoryPrivate = fixtures.memoryPrivate;
  if (fixtures.watched.length > 0) opts.watched = fixtures.watched;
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
