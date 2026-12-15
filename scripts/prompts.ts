/**
 * 审查用：把项目里所有会进入模型上下文的文字列出来。
 *
 *   npm run prompts
 *
 * 说明文字分三处：prompt/ 下的 system/persona/message 文件（纯 Markdown），agents/<name>/ 下的
 * 独立子 Agent（两个画图 Agent 的 system.md / retry.md / tool.json 与浏览器子代理的 system.md / tools.json；
 * 另有 agents/draw-model-guides.md 底模专属使用指南，注入两个画图 Agent 的底模目录），以及每个工具包的
 * src/tools/<name>/（TOOL.md 摘要与使用指南 + schema.json + messages.json 工具专属文案，
 * 唯一模型侧来源）。本脚本三处都列，并按 loader 的真实注册结果标出 eager/deferred；工具文案
 * 按归属分别列出（中心 prompt/messages.md 与各工具的 messages.json，后者已由 loader 合并
 * 进全局 messages 视图）。
 * 只读仓库文件，不读 .env、不读凭据。
 */
import { AGENTS_ROOT, PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { auditAgents, auditPrompts, loadPrompts } from "../src/prompt/index.ts";
import { DEFAULT_LIMITS } from "../src/egress/policy.ts";
import { loadToolSurface } from "../src/tools/index.ts";
import { makeReminderTask } from "../src/tools/remind/task.ts";
import { renderToolCatalog } from "../src/tools/catalog.ts";
import { sceneTextOf } from "../src/fish/scene-text.ts";
import { inspectPromptMatrix } from "../src/fish/prompt-inspect.ts";

const repoRoot = REPO_ROOT;
const root = PROMPT_ROOT;
const prompts = loadPrompts(root);
// 中心层条数：loadToolSurface 会把各工具的 tool-messages 就地合并进 prompts.messages，
// 合并后再数就分不出归属了，先记下
const centerMessageCount = Object.keys(prompts.messages).length;

console.log("== prompt 文件（system / persona / message）\n");
for (const file of auditPrompts(root)) {
  console.log(`  ${file.file.padEnd(20)} ${String(file.bytes).padStart(5)}B  sha256:${file.sha256}`);
}

console.log("\n== 独立 Agent（agents/）\n");
for (const file of auditAgents(AGENTS_ROOT)) {
  console.log(`  ${file.file.padEnd(34)} ${String(file.bytes).padStart(5)}B  sha256:${file.sha256}`);
}

const guideKeys = Object.keys(prompts.drawModelGuides);
console.log(`\n== 底模专属使用指南（agents/draw-model-guides.md，缩进附在两个画图 Agent 底模目录对应条目下方；共 ${guideKeys.length} 个底模）\n`);
if (guideKeys.length === 0) console.log("  （无）");
for (const key of guideKeys) {
  console.log(`  ## ${key}`);
  for (const line of prompts.drawModelGuides[key]!.split("\n")) console.log(`    ${line}`);
}

// 用一份「依赖全配」的 deps 跑真实 loader：主人工具也会注册（本脚本只读不写，不连 QQ）。
// 生产上没配 MASTER_QQ 时，主人专属工具不进 agent.tools / agent.deferred / tool_catalog。
const mediaRoot = mkdtempSync(join(tmpdir(), "yg-prompts-"));
const surface = await loadToolSurface({
  prompts,
  mediaRoot,
  limits: { ...DEFAULT_LIMITS, mediaRoot },
  react: () => {},
  master: "0",
  // remind 工具的底座任务（宿主没传就不注册；审查视图要看到它）
  reminderTask: makeReminderTask({ messages: () => ({}), drain: async () => {}, log: () => {} }),
  // 异步任务控制面（宿主没传 job_control 就不注册；审查视图要看到它）
  asyncJobs: { listForChat: () => [], cancel: () => false },
  // 异步任务协调器（宿主没传 6 个 dispatch_* 就不注册；审查脚本只读不派单，给一个拖底抛错的桩即可）
  asyncJobCoordinator: { enqueue: () => {
    throw new Error("prompts 审查脚本不派单");
  } },
});

console.log(`\n== 工具包 ${surface.manifests.length} 个（src/tools/<name>/ 的 TOOL.md + schema.json + messages.json + tool.ts，loader 实际注册结果）\n`);
for (const manifest of surface.manifests) {
  const registration = surface.tools.find((tool) => tool.name === manifest.name);
  const status = registration?.deferred === true ? "deferred" : "eager";
  const sha256 = createHash("sha256").update(readFileSync(manifest.path, "utf8")).digest("hex").slice(0, 12);
  const properties = Object.keys(manifest.parameters.properties ?? {});
  const required = manifest.parameters.required ?? [];
  const params = properties.length === 0
    ? "（无参数）"
    : `[${properties.map((p) => (required.includes(p) ? p : `${p}?`)).join(", ")}]`;
  const guideLines = manifest.guide.split("\n").length;
  const messageKeys = Object.keys(manifest.messages);
  console.log(`  ${manifest.name}  ${status.padEnd(8)} sha256:${sha256}  指南 ${guideLines} 行  文案 ${messageKeys.length} key`);
  console.log(`    路径：${relative(repoRoot, manifest.path)}`);
  console.log(`    摘要：${manifest.description}`);
  console.log(`    参数：${params}`);
  console.log(
    messageKeys.length === 0
      ? "    文案：（无 messages.json，文案走中心 prompt/messages.md）"
      : `    文案（messages.json）：${messageKeys.join(", ")}`,
  );
}
const deferredNames = surface.tools.filter((t) => t.deferred === true).map((t) => t.name);
console.log(`\n  eager：${surface.tools.filter((t) => t.deferred !== true).map((t) => t.name).join(", ")}`);
console.log(`  deferred（${deferredNames.length} 个，先 tool_search 加载、下一次请求起可调用）：${deferredNames.join(", ")}`);
console.log("  注：生产未配 MASTER_QQ 时，主人专属工具不进任何工具面。");

console.log("\n== runtime section（prompt/runtime.md，人格无关的运行时协议）\n");
for (const paragraph of prompts.runtime.split("\n\n")) console.log(`  ${paragraph.replaceAll("\n", "\n  ")}\n`);

console.log("== tool_catalog section（每次请求注入的已启用工具目录）\n");
for (const line of renderToolCatalog(surface.manifests, prompts.messages).split("\n")) console.log(`  ${line}`);

const totalMessages = Object.keys(prompts.messages).length;
console.log(
  `\n== 工具文案：中心 ${centerMessageCount} 条（prompt/messages.md）+ 工具块 ${totalMessages - centerMessageCount} 条 = 合并视图 ${totalMessages} 条\n`,
);
console.log("  中心（宿主/共享层，prompt/messages.md）前 6 条：");
for (const [code, text] of Object.entries(prompts.messages).slice(0, 6)) {
  console.log(`    ${code.padEnd(16)} ${text}`);
}
console.log("  …（其余见 prompt/messages.md）");
console.log("  工具专属（各自 messages.json，loader 合并时撞车会报错）：");
for (const manifest of surface.manifests) {
  const keys = Object.keys(manifest.messages);
  if (keys.length === 0) continue;
  console.log(`    ${manifest.name.padEnd(12)} ${keys.length} key`);
}

const defaultLore = prompts.personaLore?.length ? `，[lore ${prompts.personaLore.length} 条]` : "";
console.log(`\n== 人格 ${prompts.persona.length} 字${defaultLore}，来自 prompt/personas/默认/persona.md\n`);
console.log(`${prompts.persona.split("\n").slice(0, 3).join("\n")}\n…`);

console.log(`\n== 人格书 ${Object.keys(prompts.personas).length} 本（prompt/personas/<名>/persona.md）\n`);
for (const [name, book] of Object.entries(prompts.personas)) {
  const opener = book.opener ? "，[开场白 ✓]" : "";
  const lore = book.lore?.length ? `，[lore ${book.lore.length} 条]` : "";
  console.log(`  ${name}: ${book.body.length} 字${opener}${lore}，首行「${book.body.split("\n")[0]}」`);
}

const SCENE_KINDS = ["group", "private"] as const;
const SCENE_LABEL = { group: "群聊", private: "私聊" } as const;
console.log("\n== 场合规则（prompt/scenes/，人格无关；按会话 chatKey 的 kind 注入 scene section，拼在人格之后）\n");
for (const kind of SCENE_KINDS) {
  // 群聊按 free 搭话群展示（保留自由活动段）；其余会话由 scene-text.ts 裁掉该段
  const text = kind === "group" ? sceneTextOf(prompts.scenes.group, undefined, "free") : prompts.scenes.private;
  console.log(`  -- scenes/${kind}.md（${prompts.scenes[kind].length} 字）\n`);
  for (const paragraph of text.split("\n\n")) console.log(`  ${paragraph.replaceAll("\n", "\n  ")}\n`);
}
console.log("\n== 群聊道德标准（prompt/conduct/，人格无关；仅群聊会话注入 system 末尾 conduct section，两份互斥按冷启配置 uncensoredModels 判定）\n");
console.log(`  -- conduct/group-standard.md（${prompts.conduct.groupStandard.length} 字，群聊默认道德标准，注入 conduct section）\n`);
for (const paragraph of prompts.conduct.groupStandard.split("\n\n")) console.log(`  ${paragraph.replaceAll("\n", "\n  ")}\n`);
console.log(`  -- conduct/group-uncensored.md（${prompts.conduct.groupUncensored.length} 字，群聊开放尺度标准，命中 uncensoredModels 时注入 conduct section）\n`);
for (const paragraph of prompts.conduct.groupUncensored.split("\n\n")) console.log(`  ${paragraph.replaceAll("\n", "\n  ")}\n`);

type SceneOverlays = Partial<Record<(typeof SCENE_KINDS)[number], string>>;
const books: [string, string, SceneOverlays][] = [
  ["默认", prompts.persona, prompts.personaScenes],
  ...Object.entries(prompts.personas).map(([name, book]): [string, string, SceneOverlays] => [name, book.body, book.scenes ?? {}]),
];
console.log("== 两套拼接：runtime + persona + scene，人格自己的场合补丁（personas/<名>/<kind>.md）接在通用规则之后\n");
for (const [name, body, overlays] of books) {
  for (const kind of SCENE_KINDS) {
    const overlay = overlays[kind];
    const parts = `runtime ${prompts.runtime.length} + persona ${body.length} + scene ${prompts.scenes[kind].length}`;
    console.log(`  ${name.padEnd(10)}${SCENE_LABEL[kind]}  ${parts}${overlay ? ` + 补丁 ${overlay.length}` : "  （无补丁）"}`);
    if (overlay) for (const paragraph of overlay.split("\n\n")) console.log(`      ${paragraph.replaceAll("\n", "\n      ")}`);
  }
}

console.log("\n== pi-durable 注入的 prompt\n");
console.log("  compaction: 已禁用（默认会注入一段库自带的总结提示词）");
console.log("  system prompt: 全部 section 来自本项目扩展（runtime / persona / scene / tool_catalog / ops / people / group_profile / memory / watched / conduct）");

console.log("\n== 同源初始会话 Prompt 路由矩阵与诊断门禁（openFish + pi-durable 实测）\n");
const matrix = await inspectPromptMatrix({ promptRoot: root, agentsRoot: AGENTS_ROOT });
console.log(
  [
    "  " + "路由".padEnd(28),
    "总字数".padStart(7),
    "~Tok".padStart(6),
    "前导".padStart(5),
    "段数".padStart(4),
    "Eager".padStart(5),
    "P0".padStart(3),
    "P1".padStart(3),
    "  告警",
  ].join(" "),
);
console.log("  " + "-".repeat(98));
for (const r of matrix) {
  console.log(
    [
      "  " + r.label.padEnd(28),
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
const p0Rows = matrix.filter((r) => r.p0Count > 0);
if (p0Rows.length > 0) {
  console.error(`\n✗ 检测到 P0 初始会话 Prompt 诊断告警：`);
  for (const r of p0Rows) {
    console.error(`  - [${r.label}] P0=${r.p0Count} (${r.diagnosticCodes.join(", ")})`);
  }
  process.exitCode = 1;
}

