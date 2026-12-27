/**
 * 离线回放按工具粒度的 mock/real 策略与假成功输出构造（纯函数、零 IO）。
 */

export type ReplayToolMode = "real" | "mock";

export interface ReplayToolPolicy {
  readonly default: ReplayToolMode;
  readonly mock: readonly string[];
  readonly real: readonly string[];
}

export const REPLAY_DEFAULT_REAL_TOOLS: readonly string[] = [
  "say_words",
  "say_media",
  "say_meme",
  "react",
  "read_stream",
  "grep_stream",
  "submit_situation_brief",
];

function normalizeToolList(raw: unknown, field: "mock" | "real"): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`回放工具策略 ${field} 须为字符串数组`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error(`回放工具策略 ${field} 元素须为字符串`);
    }
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}
import { renderPromptMessage } from "../prompt/index.ts";

/** 解析并校验按工具粒度的回放策略；同工具同时出现在 mock 与 real 时立即抛错。 */
export function parseReplayToolPolicy(raw: unknown): ReplayToolPolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("回放工具策略须为 JSON 对象");
  }
  const rec = raw as Record<string, unknown>;
  const def = rec.default ?? "real";
  if (def !== "real" && def !== "mock") {
    throw new Error(`回放工具策略 default 须为 "real" 或 "mock"，收到：${String(def)}`);
  }
  const mock = normalizeToolList(rec.mock, "mock");
  const real = normalizeToolList(rec.real, "real");
  const mockSet = new Set(mock);
  const conflicts = real.filter((name) => mockSet.has(name));
  if (conflicts.length > 0) {
    throw new Error(`回放工具策略存在冲突（同时出现在 mock 与 real）：${conflicts.join(", ")}`);
  }
  return { default: def, mock, real };
}

/** 从 JSON 字符串解析回放工具策略。 */
export function parseReplayToolPolicyJson(json: string): ReplayToolPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`回放工具策略 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return parseReplayToolPolicy(parsed);
}

/** 启动期用已注册工具清单校验策略里出现的每个工具名，拼错立即 fail-fast。 */
export function validateReplayToolPolicyNames(policy: ReplayToolPolicy, knownToolNames: Iterable<string>): void {
  const known = new Set<string>();
  for (const name of knownToolNames) known.add(name);
  const unknown: string[] = [];
  for (const name of [...policy.mock, ...policy.real]) {
    if (!known.has(name) && !unknown.includes(name)) unknown.push(name);
  }
  if (unknown.length > 0) {
    const available = [...known].sort().join(", ") || "(无)";
    throw new Error(`回放工具策略包含未知/未注册工具：${unknown.join(", ")}。当前已注册工具：${available}`);
  }
}

/** 解析单个工具在当前策略下的执行模式。 */
export function resolveToolMode(policy: ReplayToolPolicy, toolName: string): ReplayToolMode {
  if (policy.mock.includes(toolName)) return "mock";
  if (policy.real.includes(toolName)) return "real";
  return policy.default;
}

function argText(args: unknown, ...keys: string[]): string {
  const rec = args as Record<string, unknown> | null | undefined;
  for (const key of keys) {
    const v = rec?.[key];
    if (typeof v === "string" && v.trim().length > 0) return v.replace(/\s+/g, " ").trim().slice(0, 80);
  }
  return "";
}

/** 被拦截工具的假成功结果文本（贴近线上回执格式；绝不外发）。 */
export function mockToolResult(name: string, args: unknown, seq: number): string {
  const job = `mock-job-${seq}`;
  // 回执文案全部走 prompt/messages/subagents.jsonc（replay_mock_*）；多行回执由代码 lines.join("\n") 拼装
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(undefined, key, vars);
  const mock = t("replay_mock_arg_default");
  switch (name) {
    case "dispatch":
    case "dispatch_research":
      return t("replay_mock_research", { arg: argText(args, "query", "question", "topic") || mock, job });
    case "dispatch_draw":
      return t("replay_mock_draw", { arg: argText(args, "prompt") || mock, job });
    case "dispatch_meme_ingest":
      return t("replay_mock_meme_ingest", { job });
    case "dispatch_coding":
      return t("replay_mock_coding", { job });
    case "job_control":
      return [t("replay_mock_job_control_header"), t("replay_mock_job_control_line", { job }), t("replay_mock_job_control_tail")].join("\n");
    case "search":
      return [
        t("replay_mock_search_open", { query: argText(args, "query") || mock }),
        t("replay_mock_search_item_1"),
        t("replay_mock_search_item_2"),
        t("replay_mock_search_close"),
      ].join("\n");
    case "video":
            return [
        t("replay_mock_video_title"),
        t("replay_mock_video_hot_header"),
        t("replay_mock_video_hot_item"),
        t("replay_mock_video_frames_header"),
        t("replay_mock_video_frame_item"),
      ].join("\n");
    case "screenshot_messages": {
      const count = Math.max(1, Number((args as { count?: unknown } | null | undefined)?.count) || 12);
      return t("replay_mock_screenshot", { count: String(count) });
    }
    case "say_voice":
      return t("replay_mock_say_voice");
    case "recall_messages":
            return [
        t("replay_mock_recall_open"),
        t("replay_mock_recall_line_1", { seq: String(seq) }),
        t("replay_mock_recall_line_2", { seq: String(seq + 1) }),
        t("replay_mock_recall_close"),
      ].join("\n");
    case "remind":
      return t("replay_mock_remind", { note: argText(args, "note") || t("replay_mock_remind_note_default"), seq: String(seq) });
    case "look":
      return t("replay_mock_look");
    case "config":
      return t("replay_mock_config");
    default:
      return t("replay_mock_default", { name });
  }
}

/** 构造符合 pi-durable 契约的工具返回结构（禁止返回 `{ content }`）。 */
export function makeMockToolOutput(text: string): { output: [{ type: "text"; text: string }] } {
  return { output: [{ type: "text", text }] };
}
