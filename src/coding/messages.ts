/**
 * `/coding` 直通命令的机械回执：文案唯一来源是 prompt/messages.md，这里只做类型化取键与 `{{var}}` 严格替换。
 * `src/commands/coding.ts` 与运行器不得在 src/ 里硬编码任何回执文案。
 */
import { renderTemplate } from "../prompt/index.ts";

export const CODING_MESSAGE_KEYS = Object.freeze([
  "coding_disabled",
  "coding_usage_hint",
  "coding_in_flight",
  "coding_cooldown",
  "coding_reset_done",
  "coding_failed",
  "coding_empty",
  "coding_reason_timeout",
  "coding_reason_max_steps",
  "coding_reason_aborted",
  "coding_reason_model_missing",
  "coding_reason_unknown",
] as const);

export type CodingMessageKey = (typeof CODING_MESSAGE_KEYS)[number];

/** `coding_failed` 的原因短句键（{{reason}} 只能取这几条，不外泄上游错误文本）。 */
export type CodingReasonKey = "coding_reason_timeout" | "coding_reason_max_steps" | "coding_reason_aborted" | "coding_reason_model_missing" | "coding_reason_unknown";

/** 各回执允许的模板变量（缺变量直接抛错，避免半渲染的回执偷偷上线）。 */
export type CodingMessageVars =
  | { readonly key: "coding_cooldown"; readonly vars: { seconds: string } }
  | { readonly key: "coding_failed"; readonly vars: { reason: string } }
  | { readonly key: CodingReasonKey; readonly vars?: Record<never, never> }
  | { readonly key: Exclude<CodingMessageKey, "coding_cooldown" | "coding_failed" | CodingReasonKey>; readonly vars?: Record<never, never> };

type Messages = Readonly<Record<string, string>>;

function take(messages: Messages, key: CodingMessageKey): string {
  // 逐键显式引用：test/prompts.test.ts 的死文案守卫据此认定 7 个 coding_* 键均有消费方
  switch (key) {
    case "coding_disabled":
      return messages["coding_disabled"];
    case "coding_usage_hint":
      return messages["coding_usage_hint"];
    case "coding_in_flight":
      return messages["coding_in_flight"];
    case "coding_cooldown":
      return messages["coding_cooldown"];
    case "coding_reset_done":
      return messages["coding_reset_done"];
    case "coding_failed":
      return messages["coding_failed"];
    case "coding_empty":
      return messages["coding_empty"];
    case "coding_reason_timeout":
      return messages["coding_reason_timeout"];
    case "coding_reason_max_steps":
      return messages["coding_reason_max_steps"];
    case "coding_reason_aborted":
      return messages["coding_reason_aborted"];
    case "coding_reason_model_missing":
      return messages["coding_reason_model_missing"];
    case "coding_reason_unknown":
      return messages["coding_reason_unknown"];
    default:
      throw new Error(`未知的 /coding 回执键：${String(key)}`);
  }
}

/** 取一条 `/coding` 回执并替换模板变量；文案缺失视为配置损坏直接抛错。 */
export function codingReceipt(messages: Messages, spec: CodingMessageVars): string {
  const template = take(messages, spec.key);
  if (typeof template !== "string" || template.length === 0) {
    throw new Error(`prompt/messages.md 缺少 /coding 回执：${spec.key}`);
  }
  return renderTemplate(template, (spec.vars ?? {}) as Record<string, string>);
}
