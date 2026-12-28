/**
 * 子代理回注帧与发起人标签（零 I/O 纯函数，从 async-jobs.ts 拆出以守 LOC 棘轮）：
 *  - renderSubagentResultFrame：subagent_result_frame / failed / draw_delivered 三态帧 + 双态文件附注 + 发起人行；
 *  - sanitizeJobBrief：在途任务简述清洗；
 *  - requesterLabelOf：派单侧构造「[主人] 昵称(QQ号)」/「昵称(QQ号)」/「自主探索」发起人事实。
 * 文案全部来自 prompt/messages/*.jsonc，缺 key 直接抛错。
 */
import type { SubagentOutcome } from "../subagents/types.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { renderTemplate, requireMessage } from "../prompt/index.ts";
import { stripSandboxPrefix } from "../subagents/eh/outbound-files.ts";

/** 在途任务简述上限（码点）。 */
export const ASYNC_JOB_BRIEF_MAX = 60;

function renderResultFilesHint(template: string | undefined, missing: string, filePaths: readonly string[], messages: Readonly<Record<string, string>>): string {
  if (!template) throw new Error(`prompt/messages.md 缺少文案：${missing}`);
  return renderTemplate(template, { files: [...new Set(filePaths)].map((ref) => `- ${ref}`).join("\n") }).replaceAll("\\n", "\n");
}

/**
 * 回注帧：prompt/messages.md 的 subagent_result_frame / subagent_result_failed_frame / subagent_draw_delivered_frame，缺文案直接抛错。
 * 成功帧（非自主画图）尾部附双态文件附注：宿主已直发的 `deliveredFilePaths` 用 subagent_result_files_delivered_hint（展示文件名），
 * 仍未发出的 `filePaths`（剔除已直发的）用 subagent_result_files_hint；失败帧 / 自主画图帧不附。
 */
export function renderSubagentResultFrame(
  input: {
    status: SubagentOutcome["status"];
    brief: string;
    summary: string;
    kind?: string;
    filePaths?: readonly string[];
    deliveredFilePaths?: readonly string[];
    drawDeliveredPaths?: readonly string[];
    requester?: string;
    requesterUserId?: string;
  },
  messages: Readonly<Record<string, string>>,
): string {
  const isDrawDelivered = input.kind === "draw" || (input.drawDeliveredPaths?.length ?? 0) > 0;
  const template =
    input.status !== "ok"
      ? messages["subagent_result_failed_frame"]
      : isDrawDelivered
        ? messages["subagent_draw_delivered_frame"]
        : messages["subagent_result_frame"];
  const missing =
    input.status !== "ok"
      ? "subagent_result_failed_frame"
      : isDrawDelivered
        ? "subagent_draw_delivered_frame"
        : "subagent_result_frame";
  if (!template) throw new Error(`prompt/messages.md 缺少文案：${missing}`);
  let frame = renderTemplate(template, { brief: input.brief, summary: input.summary }).replaceAll("\\n", "\n");
  // 发起人：有 requester 才插（旧调用方未传时帧不变）；行尾按需附 @ 提示（纯数字账号才附）。
  // 标签由 requesterLabelOf 在派单侧清洗（昵称截断 + 中和伪造宿主标签），这里只收敛空白。
  const requesterName = input.requester ? sanitizeExternalText(input.requester, { maxLen: REQUESTER_LABEL_MAX }) : "";
  if (requesterName) {
    const userId = input.requesterUserId && /^\d{5,12}$/.test(input.requesterUserId) ? input.requesterUserId : undefined;
    const line =
      renderTemplate(requireMessage(messages, "subagent_result_requester_line"), { requester: requesterName })
      + (userId ? renderTemplate(messages["subagent_result_requester_mention"] ?? "", { userId }) : "");
    const nl = frame.indexOf("\n");
    frame = nl >= 0 ? `${frame.slice(0, nl + 1)}${line}\n${frame.slice(nl + 1)}` : `${frame}\n${line}`;
  }
  if (input.status !== "ok") return frame;
  let out = frame;
  const delivered = [...new Set(input.deliveredFilePaths ?? [])];
  if (delivered.length > 0) {
    out += renderResultFilesHint(
      messages["subagent_result_files_delivered_hint"],
      "subagent_result_files_delivered_hint",
      delivered.map((ref) => stripSandboxPrefix(ref)),
      messages,
    );
  }
  const deliveredSet = new Set(delivered);
  const undelivered = [...new Set(input.filePaths ?? [])].filter((ref) => !deliveredSet.has(ref));
  if (undelivered.length > 0) out += renderResultFilesHint(messages["subagent_result_files_hint"], "subagent_result_files_hint", undelivered, messages);
  return out;
}

/** 简述清洗：外部文本清洗截断（60 码点）+ 中和伪造的宿主方括号 / XML 标签。 */
export function sanitizeJobBrief(raw: string): string {
  return neutralizeSpoofedHostTags(sanitizeExternalText(raw, { maxLen: ASYNC_JOB_BRIEF_MAX }));
}

/** 发起人昵称上限（码点）。 */
const REQUESTER_NICKNAME_MAX = 30;
/** 发起人标签上限（码点）：[主人] 前缀 + 昵称 + (账号)。 */
export const REQUESTER_LABEL_MAX = 80;

/**
 * 派单侧构造回注发起人事实：昵称先截断 + 中和伪造宿主标签（群友不能借昵称伪造 [主人] 等标签），
 * 主人由宿主判定后加 [主人] 前缀；账号只认纯数字（QQ 号），非数字平台不附 @ 提示。
 * 无 origin（自主探索）→ 文案表 subagent_requester_self_explore，无账号。
 */
export function requesterLabelOf(
  origin: { readonly nickname: string; readonly userId: string } | undefined,
  isMaster: boolean,
  messages: Readonly<Record<string, string>>,
): { requester: string; requesterUserId?: string } {
  if (!origin) return { requester: requireMessage(messages, "subagent_requester_self_explore") };
  const nickname = neutralizeSpoofedHostTags(sanitizeExternalText(origin.nickname, { maxLen: REQUESTER_NICKNAME_MAX }));
  const tag = isMaster ? requireMessage(messages, "subagent_requester_master_tag") : "";
  const requester = nickname
    ? renderTemplate(requireMessage(messages, "subagent_requester_format"), { tag, nickname, userId: origin.userId })
    : renderTemplate(requireMessage(messages, "subagent_requester_format_no_nick"), { tag, userId: origin.userId });
  const requesterUserId = /^\d+$/.test(origin.userId) ? origin.userId : undefined;
  return { requester, ...(requesterUserId !== undefined ? { requesterUserId } : {}) };
}
