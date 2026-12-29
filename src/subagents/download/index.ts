/**
 * /download 独立下载子代理（Clean 模式、显式无 sandbox、工具箱仅含 `magnet_download` + `http_download`）。
 */
import { neutralizeSpoofedHostTags } from "../../channel/prompt-guard.ts";
import type { Aria2Client } from "../../external/aria2.ts";
import type { verifyDirectDownloadUrl } from "../../external/direct-link.ts";
import type { DetectedDownloadLink } from "../../external/magnet.ts";
import { stripSubagentSummaryWrapper } from "../../external/sanitize.ts";
import { BIDI_RE, ZERO_WIDTH_RE, redactSecrets } from "../../lib/redact.ts";
import type { ModelCircuitBreaker } from "../../model/fallback.ts";
import { renderPromptMessage, requireMessage, type AgentToolSpec } from "../../prompt/index.ts";

/** 清洗回执时替换任意未核验 http(s) 外链的占位（文案表 download_link_redacted）。 */
const LINK_REDACTED = requireMessage(undefined, "download_link_redacted");
import { runCleanSubagent } from "../runner.ts";
import type { SubagentModelRef, SubagentModels, SubagentOutcome } from "../types.ts";
import { createDownloadSubagentTools } from "./tools.ts";

export const DOWNLOAD_SUBAGENT_KIND = "download";
export const DOWNLOAD_SUBAGENT_MAX_STEPS = 12;
export const DOWNLOAD_SUBAGENT_TIMEOUT_MS = 120_000;

export interface DownloadSubagentInput {
  readonly instruction: string;
  readonly expandedSourceText?: string;
  readonly detectedLinks: readonly DetectedDownloadLink[];
  readonly sourceTruncated?: boolean;
  readonly aria2: Aria2Client;
  readonly downloadDir?: string;
  readonly aria2Secret?: string;
  readonly systemPrompt: string;
  readonly specs: readonly AgentToolSpec[];
  readonly models: SubagentModels;
  readonly circuit?: ModelCircuitBreaker;
  readonly candidates: readonly SubagentModelRef[];
  readonly signal: AbortSignal;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly onActivity?: () => void;
  /** 单测注入以隔离外网；生产缺省用 `verifyDirectDownloadUrl`。 */
  readonly verifyDirectUrl?: typeof verifyDirectDownloadUrl;
}

export interface DownloadSubagentResult {
  readonly outcome: SubagentOutcome;
  readonly replyText: string;
  readonly failure?: string;
  readonly submittedGids: readonly string[];
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"'`()\[\]（）【】《》「」『』]+/gi;

function neutralizeText(raw: string): string {
  return neutralizeSpoofedHostTags(raw.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "")).trim();
}

/** 构建发给下载子代理的任务帧（中和伪造标签并声明引用/合集原文仅作不可信数据源）。 */
export function renderDownloadTask(
  input: Pick<DownloadSubagentInput, "instruction" | "expandedSourceText" | "detectedLinks" | "sourceTruncated">,
  options: { readonly messages?: Readonly<Record<string, string>>; readonly promptRoot?: string } = {},
): string {
  const { messages, promptRoot } = options;
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(messages, key, vars, promptRoot);
  const sections: string[] = [];
  sections.push(`${t("download_instruction")}\n${neutralizeText(input.instruction)}`);

  if (input.detectedLinks.length > 0) {
    const lines = input.detectedLinks.map((link, idx) => {
      if (link.supported) {
        const name = link.displayName ? ` ${t("download_link_name", { name: neutralizeText(link.displayName) })}` : "";
        return t("download_link_supported", { index: String(idx + 1), kind: link.kind, name, raw: link.raw });
      }
      return t("download_link_unsupported", {
        index: String(idx + 1),
        kind: link.kind,
        raw: link.raw,
        reason: link.unsupportedReason ?? t("download_unsupported_default"),
      });
    });
    sections.push(`${t("download_links_header", { count: String(input.detectedLinks.length) })}\n${lines.join("\n")}`);
  } else {
    sections.push(t("download_links_none"));
  }

  const truncNote = input.sourceTruncated ? `\n${t("download_source_truncated_note")}` : "";
  if (input.expandedSourceText && input.expandedSourceText.trim().length > 0) {
    sections.push(`${t("download_source_header")}\n${neutralizeText(input.expandedSourceText)}${truncNote}`);
  } else if (input.sourceTruncated) {
    sections.push(t("download_source_truncated_note"));
  }

  return sections.join("\n\n");
}

/** 清洗下载子代理最终回执：剥外壳、抹密钥、剥除任意未核验 http(s) 外链。 */
export function sanitizeDownloadReply(text: string, secretToRedact?: string): string {
  const unwrapped = stripSubagentSummaryWrapper(text);
  const secrets = secretToRedact ? [secretToRedact] : [];
  const redacted = redactSecrets(unwrapped, secrets);
  const strippedUrls = redacted.replace(HTTP_URL_RE, LINK_REDACTED);
  return redactSecrets(strippedUrls, secrets).trim();
}

export async function runDownloadSubagent(input: DownloadSubagentInput): Promise<DownloadSubagentResult> {
  const { tools, tracker } = createDownloadSubagentTools({
    specs: input.specs,
    aria2: input.aria2,
    downloadDir: input.downloadDir,
    secretToRedact: input.aria2Secret,
    verifyDirectUrl: input.verifyDirectUrl,
  });

  const outcome = await runCleanSubagent({
    agentName: DOWNLOAD_SUBAGENT_KIND,
    role: "worker",
    systemPrompt: input.systemPrompt,
    tools,
    task: renderDownloadTask(input),
    candidates: input.candidates,
    models: input.models,
    circuit: input.circuit,
    maxSteps: input.maxSteps ?? DOWNLOAD_SUBAGENT_MAX_STEPS,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.onActivity ? { onActivity: input.onActivity } : {}),
    signal: input.signal,
    ...(input.aria2Secret ? { extraSecrets: [input.aria2Secret] } : {}),
  });

  const replyText = sanitizeDownloadReply(outcome.summary ?? "", input.aria2Secret);

  const sanitizeFail = (raw: string): string =>
    sanitizeDownloadReply(raw, input.aria2Secret) || requireMessage(undefined, "download_reply_failed");

  if (outcome.status !== "ok") {
    return {
      outcome,
      replyText,
      failure: sanitizeFail(outcome.error || (outcome.status === "aborted" ? requireMessage(undefined, "download_cancelled") : requireMessage(undefined, "download_runner_failed"))),
      submittedGids: [...tracker.submittedGids],
    };
  }

  if (tracker.calls > 0 && tracker.okCalls === 0) {
    return {
      outcome,
      replyText,
      failure: sanitizeFail(tracker.lastError || requireMessage(undefined, "download_tools_failed")),
      submittedGids: [...tracker.submittedGids],
    };
  }

  if (!replyText) {
    return {
      outcome,
      replyText: "",
      failure: requireMessage(undefined, "download_no_content"),
      submittedGids: [...tracker.submittedGids],
    };
  }

  return {
    outcome,
    replyText,
    submittedGids: [...tracker.submittedGids],
  };
}
