/**
 * 标准五件套（read / write / edit / grep / bash）共享层 + 沙盒操作纯内核 execSandboxOpKernel。
 *
 * 一会话一持久沙盒树改造后：
 *  - fish 与 yugang-sandbox 共享绑定挂载 `./var/sandbox/<chatDir>/`，同会话所有临时静态数据与 Agent 零拷贝互读互写；
 *  - 彻底删除跨容器二进制搬运（autoStageMediaForSandbox / isBlockedImportPath* / resolveImportSource）与销毁/导出兼容壳。
 */
import { isAbsolute } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { chatSandboxDirOf } from "../channel/chat-sandbox.ts";
import { createSandboxClient, SandboxClientError, type SandboxClient } from "../sandbox/client.ts";
import type { KernelTextOutput } from "./kernel-scope.ts";
import type { ToolPackageDeps } from "./types.ts";
import { renderTemplate, requireMessage } from "../prompt/index.ts";

/** 标准五件套工具名（= src/tools/<name>/ 包名 = 内核 op 名）。 */
export const BASE_SANDBOX_TOOL_NAMES = Object.freeze(["read", "write", "edit", "grep", "bash"] as const);
export type BaseSandboxToolName = (typeof BASE_SANDBOX_TOOL_NAMES)[number];

/** 优先使用注入的测试桩 sandboxClient；否则按 sandboxUrl 创建 HTTP 客户端；均缺失返回 undefined。 */
export function resolveSandboxClient(deps: ToolPackageDeps): SandboxClient | undefined {
  if (deps.sandboxClient) return deps.sandboxClient;
  const url = deps.sandboxUrl?.trim();
  if (!url) return undefined;
  return createSandboxClient({ baseUrl: url });
}

/** 根据 conversationId 解析当前会话沙盒作用域目录名 `<chatDir>`；未知/非法键返回 undefined（fail-closed）。 */
export function resolveMainScopeDir(
  deps: Pick<ToolPackageDeps, "chatKeyOf" | "sessionScopeOf">,
  conversationId: ConversationId | string,
): string | undefined {
  const convKey = String(conversationId);
  const chatKey = deps.chatKeyOf?.(convKey) ?? deps.sessionScopeOf?.(convKey)?.chatKey;
  return chatSandboxDirOf(chatKey);
}

/** 去首尾空白、可选的方括号包裹与可选的「图片 / 图片#N」前缀（`[图片#1 inbound/xxx.jpg]` → `inbound/xxx.jpg`）。 */
export function normalizeImportSource(raw: string): string {
  let source = raw.trim();
  const wrapped = /^\[(.*)\]$/s.exec(source);
  if (wrapped) source = wrapped[1]!.trim();
  return source.replace(/^图片(?:#\d+)?\s+/, "").trim();
}

/** 沙盒相对路径的结构校验（导出 / 产物内嵌共用）：绝对路径、`..`、`.`、反斜杠、NUL、空段一律拒绝。 */
export function validateExportPath(raw: string): string {
  const path = typeof raw === "string" ? raw.trim() : "";
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.endsWith("/") ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment === ".")
  ) {
    throw new Error("sandbox_export_path");
  }
  return segments.join("/");
}

// =====================================================================================
// args 静态类型与纯内核：五件套（read / write / edit / grep / bash）
// =====================================================================================

export interface SandboxReadArgs { path: string; startLine?: number; endLine?: number }
export interface SandboxWriteArgs { path: string; content: string }
export interface SandboxEditArgs { path: string; oldText: string; newText: string; replaceAll?: boolean }
export interface SandboxBashArgs { command: string; timeoutSeconds?: number }
export interface SandboxGrepArgs { pattern: string; path?: string; isRegex?: boolean; maxMatches?: number }

export type SandboxOp = "read" | "write" | "edit" | "bash" | "grep";

export interface SandboxOpArgs {
  read: SandboxReadArgs;
  write: SandboxWriteArgs;
  edit: SandboxEditArgs;
  bash: SandboxBashArgs;
  grep: SandboxGrepArgs;
}

export interface SandboxKernelInput<Op extends SandboxOp> {
  args: SandboxOpArgs[Op];
  /** 沙盒作用域目录名 `<chatDir>` 或 `_system_<kind>_<hash>`；为空时 fail-closed 报 <op>_unavailable。 */
  scopeDir: string | undefined;
  /** 沙盒客户端；undefined = 服务不可用（抛 <op>_unavailable）。 */
  client: SandboxClient | undefined;
  /** 工具回执文案（deps.prompts.messages，已并入 TOOL.md 的 messages.json）。 */
  messages: Record<string, string>;
  signal?: AbortSignal;
}

const BASH_MAX_COMMAND_BYTES = 32_768;
const BASH_DEFAULT_TIMEOUT_MS = 10_000;
const BASH_MAX_TIMEOUT_SECONDS = 20;

/** 按容器返回的稳定英文 code（或 HTTP 状态 / 客户端 kind）映射宿主侧可见的失败原因；原英文 message 作为中性附注。 */
export function sandboxErrorReason(err: SandboxClientError, messages: Record<string, string>): string {
  const code = err.remoteCode;
  let text: string;
  if (code !== undefined && Object.hasOwn(SBX_ERROR_KEYS, code)) {
    text = requireMessage(messages, SBX_ERROR_KEYS[code]);
  } else if (code !== undefined) {
    text = renderTemplate(requireMessage(messages, "sbx_err_unknown_code"), { code });
  } else if (err.kind === "unavailable") {
    text = requireMessage(messages, "sbx_err_unreachable");
  } else if (err.kind === "http_error" && err.status !== undefined) {
    text = renderTemplate(requireMessage(messages, "sbx_err_http"), { status: String(err.status) });
  } else {
    return err.message; // 客户端侧本地错误（非法 JSON 等）：直接透出客户端英文 message
  }
  return err.message.length > 0 ? `${text}：${err.message}` : text;
}

const SBX_ERROR_KEYS: Readonly<Record<string, string>> = {
  bad_path: "sbx_err_bad_path",
  not_found: "sbx_err_not_found",
  symlink_blocked: "sbx_err_symlink_blocked",
  is_directory: "sbx_err_is_directory",
  not_regular_file: "sbx_err_not_regular_file",
  binary_file: "sbx_err_binary_file",
  quota_exceeded: "sbx_err_quota_exceeded",
  size_exceeded: "sbx_err_size_exceeded",
  payload_too_large: "sbx_err_payload_too_large",
  edit_not_found: "sbx_err_edit_not_found",
  edit_ambiguous: "sbx_err_edit_ambiguous",
  invalid_regex: "sbx_err_invalid_regex",
  access_denied: "sbx_err_access_denied",
  unauthorized: "sbx_err_unauthorized",
  forbidden_local_origin: "sbx_err_forbidden_local_origin",
  session_busy: "sbx_err_session_busy",
  bad_scope: "sbx_err_bad_scope",
  bad_request: "sbx_err_bad_request",
  bad_json: "sbx_err_bad_json",
  method_not_allowed: "sbx_err_method_not_allowed",
  internal_error: "sbx_err_internal",
};

/**
 * 沙盒纯内核：参数校验（失败不触达 sidecar）→ 调 sidecar → 错误映射与回执渲染。
 */
export async function execSandboxOpKernel<Op extends SandboxOp>(op: Op, input: SandboxKernelInput<Op>): Promise<KernelTextOutput> {
  const { args, scopeDir, messages, signal } = input;
  const client = input.client;
  if (!client || !scopeDir) {
    throw new Error(requireMessage(messages, `${op}_unavailable`));
  }

  try {
    switch (op) {
      case "read": {
        const a = args as SandboxReadArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(requireMessage(messages, "read_path"));
        }
        if (
          (a.startLine !== undefined && (!Number.isInteger(a.startLine) || a.startLine < 1)) ||
          (a.endLine !== undefined && (!Number.isInteger(a.endLine) || a.endLine < 1))
        ) {
          throw new Error(requireMessage(messages, "read_range"));
        }
        const res = await client.read(
          {
            scopeDir,
            path,
            ...(a.startLine !== undefined ? { startLine: a.startLine } : {}),
            ...(a.endLine !== undefined ? { endLine: a.endLine } : {}),
          },
          signal,
        );
        const header = renderTemplate(requireMessage(messages, "sbx_read_result_head"), { path: res.path, start: String(res.startLine), end: String(res.endLine), total: String(res.totalLines), truncated: res.truncated ? " truncated" : "" });
        return { output: [{ type: "text", text: `${header}\n${res.content}` }] };
      }
      case "write": {
        const a = args as SandboxWriteArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(requireMessage(messages, "write_path"));
        }
        if (typeof a.content !== "string") {
          throw new Error(requireMessage(messages, "write_content"));
        }
        const res = await client.write({ scopeDir, path, content: a.content }, signal);
        return { output: [{ type: "text", text: renderTemplate(requireMessage(messages, "sbx_write_result"), { path: res.path, bytes: String(res.bytes) }) }] };
      }
      case "edit": {
        const a = args as SandboxEditArgs;
        const path = typeof a.path === "string" ? a.path.trim() : "";
        if (path.length === 0) {
          throw new Error(requireMessage(messages, "edit_path"));
        }
        if (typeof a.oldText !== "string" || a.oldText.length === 0 || typeof a.newText !== "string") {
          throw new Error(requireMessage(messages, "edit_args"));
        }
        const res = await client.edit(
          {
            scopeDir,
            path,
            oldText: a.oldText,
            newText: a.newText,
            ...(a.replaceAll !== undefined ? { replaceAll: a.replaceAll } : {}),
          },
          signal,
        );
        return {
          output: [{ type: "text", text: renderTemplate(requireMessage(messages, "sbx_edit_result"), { path: res.path, replacements: String(res.replacements), bytes: String(res.bytes) }) }],
        };
      }
      case "bash": {
        const a = args as SandboxBashArgs;
        const command = typeof a.command === "string" ? a.command.trim() : "";
        if (command.length === 0 || Buffer.byteLength(command, "utf8") > BASH_MAX_COMMAND_BYTES) {
          throw new Error(requireMessage(messages, "bash_command"));
        }

        let timeoutMs = BASH_DEFAULT_TIMEOUT_MS;
        if (a.timeoutSeconds !== undefined) {
          if (
            typeof a.timeoutSeconds !== "number" ||
            !Number.isInteger(a.timeoutSeconds) ||
            a.timeoutSeconds < 1 ||
            a.timeoutSeconds > BASH_MAX_TIMEOUT_SECONDS
          ) {
            throw new Error(requireMessage(messages, "bash_timeout"));
          }
          timeoutMs = a.timeoutSeconds * 1000;
        }

        const res = await client.exec({ scopeDir, command, timeoutMs }, signal);
        const header = [
          `exitCode=${res.exitCode ?? "null"}`,
          `durationMs=${res.durationMs}`,
          ...(res.timedOut ? ["timedOut=true"] : []),
          ...(res.truncated ? ["truncated=true"] : []),
          ...(res.allowedTools.length > 0 ? [`tools=${res.allowedTools.join(",")}`] : []),
        ].join(" ");
        const parts = [`${requireMessage(messages, "sbx_exec_output_head")} ${header}`];
        if (res.stdout.length > 0) parts.push(`stdout:\n${res.stdout}`);
        if (res.stderr.length > 0) parts.push(`stderr:\n${res.stderr}`);
        if (res.stdout.length === 0 && res.stderr.length === 0) parts.push(requireMessage(messages, "sbx_exec_no_output"));
        return { output: [{ type: "text", text: parts.join("\n") }] };
      }
      case "grep": {
        const a = args as SandboxGrepArgs;
        const pattern = typeof a.pattern === "string" ? a.pattern : "";
        if (pattern.length === 0 || pattern.length > 200) {
          throw new Error(requireMessage(messages, "grep_pattern"));
        }
        const res = await client.grep(
          {
            scopeDir,
            pattern,
            ...(a.path !== undefined ? { path: a.path } : {}),
            ...(a.isRegex !== undefined ? { isRegex: a.isRegex } : {}),
            ...(a.maxMatches !== undefined ? { maxMatches: a.maxMatches } : {}),
          },
          signal,
        );
        if (res.matches.length === 0) {
          return { output: [{ type: "text", text: requireMessage(messages, "sbx_grep_no_match") }] };
        }
        const lines = res.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
        if (res.truncated) lines.push(requireMessage(messages, "sbx_grep_truncated"));
        return { output: [{ type: "text", text: `${requireMessage(messages, "sbx_grep_result_head")}\n${lines.join("\n")}` }] };
      }
    }
  } catch (err) {
    if (err instanceof SandboxClientError) {
      if (err.kind === "unavailable") {
        throw new Error(requireMessage(messages, `${op}_unavailable`));
      }
      if (err.kind === "busy" || err.remoteCode === "sandbox_busy" || err.status === 429) {
        throw new Error(op === "bash" ? requireMessage(messages, "bash_busy") : requireMessage(messages, "sbx_busy"));
      }
      const reason = sandboxErrorReason(err, messages);
      throw new Error(`${requireMessage(messages, `${op}_failed`)}（${reason}）`);
    }
    throw err;
  }
  throw new Error(renderTemplate(requireMessage(messages, "sbx_unsupported_op"), { op }));
}
