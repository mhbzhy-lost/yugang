/**
 * 同源初始会话 Prompt 观测模块（兼容 barrel）。
 *
 * 实现已按职责拆入 `./prompt-inspect/`：
 *   types.ts     常量与全部 type / interface（子模块共享数据契约，内部常量不外泄）
 *   fixtures.ts  ~token 估算与默认 GroupProfile / 特别关注 / 记忆夹具
 *   inspect.ts   捕获型 openFish 同源重建初始会话 prompt 与 P0/P1/P2 诊断
 *   db.ts        fish.db 只读：夹具水合 / 会话列表 / 真实落盘 prompt 提取
 *   calibrate.ts DB ↔ 代码重建逐 section 与工具集精确 diff
 *   matrix.ts    典型路由矩阵一键扫描
 *
 * 原路径 `src/fish/prompt-inspect.ts` 对全部既有导出符号零破坏重导（scripts/prompts.ts、
 * scripts/inspect-prompt.ts、src/prompt/lore-report.ts 零改 import）；子模块内部 helper 不经此处外泄，
 * 导出清单由 test/prompt-inspect.test.ts 锁定。观测机制：严格复用真实 `openFish()` + `MemoryStorage` +
 * 捕获型 `Models`，在 `streamSimple` 入口截获 `pi-durable` 传给模型的原始 `{ messages }` 后立刻返回
 * 最小空 `stop` `AssistantMessage`（零网络、零落盘、不碰活鱼进程），详见 inspect.ts。
 */
export { GROUP_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES } from "../tools/catalog.ts";

export type {
  CalibrationSectionDiff, CollapsedSectionInfo, DbConversationListResult, DbConversationSummary, DbInspectFixtures,
  DiagnosticSeverity, DurablePromptExtractResult, DurablePromptSectionInfo, DurablePromptToolInfo, DurablePromptView,
  InspectChatKind, InspectRoundKind, InspectStage, PromptCalibrationOptions, PromptCalibrationReport,
  PromptInspectDiagnostic, PromptInspectOptions, PromptInspectReport, PromptMatrixRow, RawMessageSummary, RatioEntry,
} from "./prompt-inspect/types.ts";

export {
  defaultGroupProfileFixture,
  defaultMemoryFixture,
  defaultWatchedFixture,
  estimateApproxTokens,
} from "./prompt-inspect/fixtures.ts";

export { buildDiagnostics, inspectInitialSessionPrompt } from "./prompt-inspect/inspect.ts";

export {
  extractDurablePromptFromDb,
  listDbConversations,
  readDbInspectFixtures,
} from "./prompt-inspect/db.ts";

export { calibratePromptFromDb } from "./prompt-inspect/calibrate.ts";

export { inspectPromptMatrix } from "./prompt-inspect/matrix.ts";
