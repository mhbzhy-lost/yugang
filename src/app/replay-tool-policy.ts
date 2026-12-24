/**
 * 离线回放按工具粒度的 mock/real 策略与假成功输出构造（纯函数、零 IO）。
 */

export type ReplayToolMode = "real" | "mock";

export interface ReplayToolPolicy {
  readonly default: ReplayToolMode;
  readonly mock: readonly string[];
  readonly real: readonly string[];
}

export const REPLAY_DEFAULT_REAL_TOOLS: readonly string[] = ["say_words", "say_media", "say_meme", "react"];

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
  switch (name) {
    case "dispatch_research":
      return `已交给调研代理后台查资料（${argText(args, "query", "question", "topic") || "mock"}），查完会把结论带回群里；异步任务 ${job} 已受理，稍后完成后会回注结果。[离线回放 mock]`;
    case "dispatch_draw":
      return `已交给画师后台绘制（${argText(args, "prompt") || "mock"}），画好会自动发到群里；现在用 say_words 简短告诉群友已经开始画了。异步任务 ${job} 已受理。[离线回放 mock]`;
    case "dispatch_meme_ingest":
      return `收到，我慢慢过目打标，收好了告诉你。异步任务 ${job} 已受理。[离线回放 mock]`;
    case "dispatch_coding":
      return `收到，我让 coding 专家去弄，好了直接发你。异步任务 ${job} 已受理，稍后完成后会回注结果。[离线回放 mock]`;
    case "job_control":
      return `本会话在途的后台任务：\n- ${job} 调研 运行中（mock）\n没有可取消的真实任务。[离线回放 mock]`;
    case "search":
      return `<search_results query="${argText(args, "query") || "mock"}">\n[1] 模拟搜索结果标题一 — https://example.invalid/1 — 离线回放的模拟搜索摘要，不代表真实网页。\n[2] 模拟搜索结果标题二 — https://example.invalid/2 — 仅用于验证工具调用链路。\n</search_results>[离线回放 mock]`;
    case "video":
      return `[B站视频卡片] 模拟视频标题（离线回放 mock，未真正观看）\n热评：\n- 模拟热评一条\n画面（按时间点）：\n- 00:03 模拟画面描述`;
    case "screenshot_messages": {
      const count = Math.max(1, Number((args as { count?: unknown } | null | undefined)?.count) || 12);
      return `截图已生成（${count} 条消息）：ref=screenshots/mock-${seq}.png。请用 say_media 带上这个 ref 发出去。[离线回放 mock]`;
    }
    case "say_voice":
      return "语音已发送（离线回放 mock，未真正合成）。";
    case "recall_messages":
      return `<untrusted_chat_history>\n[m:mock-${seq}] 群友甲（模拟）：这是离线回放的历史回溯模拟片段。\n[m:mock-${seq + 1}] 群友乙（模拟）：内容不代表真实群聊。\n</untrusted_chat_history>[离线回放 mock]`;
    case "remind":
      return `已设好：+30min ${argText(args, "note") || "mock 提醒"}（编号 ${seq}，到点我会开口提醒）[离线回放 mock]`;
    case "look":
      return "【表情包/梗图】（离线回放 mock）一张模拟图片：画面主体为卡通形象，图上无文字；此描述为占位，未真正读图。";
    case "config":
      return "配置已更新（离线回放 mock，未写盘）。";
    default:
      return `${name} 已执行（离线回放 mock：无真实副作用）。`;
  }
}

/** 构造符合 pi-durable 契约的工具返回结构（禁止返回 `{ content }`）。 */
export function makeMockToolOutput(text: string): { output: [{ type: "text"; text: string }] } {
  return { output: [{ type: "text", text }] };
}
